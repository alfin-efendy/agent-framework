// Phase-1 live loader legs (spec 16.3, plan W6-EMIT; run by `bun run gate:loader`).
//
// The read-only `afw build --check` runs FIRST and must report no drift before any
// committed root is installed. Then every Phase-1 live leg runs against the REAL
// host in an isolated home under the work root:
//   - Codex (native root): precedence, header, reachability, hook trust and a real
//     hook denial in one scripted host turn — all through the host, no model call;
//   - Hermes (loader and install scanner), Antigravity, Pi, Cursor, Copilot CLI.
// An absent host is `unsupported` naming exactly one provisioning item
// (`harness.<h>.installed`; Cursor, which has no pinned harness slot,
// `operator.harness-provisioning`) and records no fact — never a pass. A present
// host must pass; a host the operator declared provisioned that is absent is a
// regression; a host that resolves but whose version probe fails is `failed`,
// naming the fact. Every spawn — the version probes first — runs in a scratch
// environment constructed and validated beforehand (isolated homes and explicit
// configuration homes under the work root, one explicit PATH). The Codex
// portable-route decision (obtained from the decision-route registry) runs for the
// pinned version, or is honestly withheld on `harness.codex.version-pinned` while no
// version is pinned; a made decision is accepted only through the runner's
// independent receipt. The per-leg report is written before any assertion.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  declaredItems,
  inventoryTag,
  isProvisioningItemId,
  parsePhase1Pins,
  parseCodexPortableConformance,
  parseCodexPortableDecision,
  readProvisioningDeclaration,
  type InventoryItemName,
} from "@afw/schemas";
import {
  PHASE1_DECISION_ROUTES,
  PHASE1_LIVE_LEGS,
  absentItem,
  applyDeclaration,
  codexInstallRunReader,
  codexPortableExpectationsAt,
  codexPortableRootTreeAt,
  decisionRouteOf,
  type CodexDecisionBroken,
  type CodexDecisionMade,
  type CodexDecisionUnsupported,
  type HostLegResult,
} from "@afw/build";
import { Cli } from "@afw/cli";
import { workspaceWriteGrant } from "@afw/workflow";
import { FakeDriver } from "../../../packages/workflow/src/drivers/fake.ts";
import { RecordingGitRunner } from "../../../packages/workflow/test/support/git-runner.ts";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";
import { PLUGIN_SOURCE_DIR, REPO_ROOT, TARGETS_DIR, suiteDir, suiteRoot } from "./_loader.ts";

const tag = (...items: InventoryItemName[]) => items.map((i) => inventoryTag(i)).join(" ");
const results = new Map<string, HostLegResult>();
let decision: CodexDecisionUnsupported | CodexDecisionBroken | CodexDecisionMade | { status: "error"; reason: string } | undefined;
let declared = new Set<string>();
let drift = { code: -1, out: "", err: "" };
let reportPath = "";
const BUDGET_MS = 1_800_000;
/**
 * The own bound of the one `git rev-parse HEAD` the drive runs: it took at most 290 ms on
 * Windows and 16 ms on WSL2 ext4 beside a second full test run and 16 CPU-bound
 * processes; the bound is far above that and far below the drive's budget.
 */
const GIT_REVISION_MS = 10_000;

/** The repository's HEAD commit; `git` stopped by its own bound is named as such. */
function headRevision(): string {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8", timeout: GIT_REVISION_MS }).trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ETIMEDOUT") {
      throw new Error(`git rev-parse HEAD did not finish within its own ${GIT_REVISION_MS} ms timeout`);
    }
    throw err;
  }
}

describe("Phase-1 live loader legs against the real hosts (absent host: unsupported, never pass)", () => {
  beforeAll(async () => {
    const dir = suiteDir("phase1-drift");
    const tempDir = join(dir, "tmp");
    mkdirSync(tempDir, { recursive: true });
    const cli = new Cli({
      workRoot: dir, projectPolicy: workspaceWriteGrant(), drivers: { fake: new FakeDriver() }, gitRunner: new RecordingGitRunner("c".repeat(40)),
      sourceDir: PLUGIN_SOURCE_DIR, targetsDir: TARGETS_DIR, tempDir, stdout: () => undefined, stderr: () => undefined,
    });
    drift = await cli.exec(["build", "--check"]);
    const { workRoot } = resolveWorkRoot();
    const declaration = readProvisioningDeclaration(workRoot);
    declared = new Set<string>(declaredItems(declaration));
    if (drift.code === 0) {
      for (const leg of PHASE1_LIVE_LEGS) {
        const key = `${leg.host}/${leg.leg}`;
        const scratch = suiteDir(`phase1-${leg.host}-${leg.leg}`);
        const raw = await leg.run({ targetsDir: TARGETS_DIR, scratchDir: scratch }).catch((err: unknown): HostLegResult => ({
          host: leg.host, leg: leg.leg, target: "", status: "failed", reason: `the leg threw: ${(err as Error).message}`, facts: {}, evidence: {},
        }));
        results.set(key, applyDeclaration(raw, declaration));
      }
      const revision = headRevision();
      const pins = parsePhase1Pins(JSON.parse(readFileSync(join(REPO_ROOT, "scripts", "pins.json"), "utf8")));
      const runPortableRoute = decisionRouteOf(PHASE1_DECISION_ROUTES, "codex-portable-install");
      decision = await runPortableRoute({ repoRoot: REPO_ROOT, revision, pins, workRoot, targetRoot: join(TARGETS_DIR, "portable", "afw") })
        .catch((err: unknown) => ({ status: "error" as const, reason: (err as Error).message }));
    }
    const report = {
      suite: "phase1-loader-legs",
      recordedAt: new Date().toISOString(),
      driftCode: drift.code,
      legs: [...results.values()].map((r) => ({ host: r.host, leg: r.leg, detection: r.detection, status: r.status, prerequisites: r.prerequisites, reason: r.reason, version: r.version, facts: r.facts })),
      codexPortableDecision: decision === undefined ? undefined : decision.status === "decided"
        ? { status: "decided", decision: decision.decision.decision, codexVersion: decision.decision.codexVersion, tests: decision.conformance.tests }
        : decision,
    };
    reportPath = join(suiteRoot(), "phase1-loader-report.json");
    writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n", "utf8");
    for (const r of results.values()) {
      // eslint-disable-next-line no-console
      console.log(`phase1-loader[${r.host}/${r.leg}]: ${r.status}${r.reason ? ` — ${r.reason}` : ""}`);
    }
    // eslint-disable-next-line no-console
    console.log(`phase1-loader[codex/portable-decision]: ${decision?.status ?? "not run"}${decision && decision.status !== "decided" ? ` — ${decision.reason}` : ""}`);
  }, BUDGET_MS);

  afterAll(() => {
    // eslint-disable-next-line no-console
    if (reportPath) console.log(`phase1-loader: report at ${reportPath}`);
  });

  test("afw build --check reports no drift before any root is installed", () => {
    expect({ code: drift.code, err: drift.err }).toEqual({ code: 0, err: "" });
    expect(drift.out).toContain("no drift");
  });

  // The expectation follows what the version probe established, and nothing else:
  //   - absent  -> `unsupported` on exactly the leg's one provisioning item, no fact;
  //   - broken  -> `failed`, naming the probe fact, no fact and no step run (only the
  //                probe's evidence), never laundered into `unsupported` or `pass` —
  //                unless the operator declared the host provisioned (a regression);
  //   - present -> `pass` with every fact proven through the host.
  // A leg with no detection (it threw) must pass, so it fails here.
  for (const leg of PHASE1_LIVE_LEGS) {
    const key = `${leg.host}/${leg.leg}`;
    test(`${tag(leg.inventory)} ${key}: a present host passes every fact; a broken host is failed naming its probe fact with nothing installed; an absent host is unsupported on exactly one named item`, () => {
      const result = results.get(key);
      expect(result).toBeDefined();
      const item = absentItem(leg.harness);
      const noFact = Object.values(result!.facts).some(Boolean) === false;
      if (result!.detection === "absent") {
        expect({ key, status: result!.status, prerequisites: result!.prerequisites }).toEqual({ key, status: "unsupported", prerequisites: [item] });
        expect(isProvisioningItemId(item)).toBe(true);
        expect(result!.reason).toContain(`unsupported (${item})`);
        expect(noFact).toBe(true);
        return;
      }
      if (result!.detection === "broken") {
        const fact = result!.evidence["versionProbe"];
        expect(typeof fact === "string" && fact.length > 0).toBe(true);
        expect({ key, status: result!.status, prerequisites: result!.prerequisites, reason: result!.reason, evidence: Object.keys(result!.evidence), version: result!.version })
          .toEqual({ key, status: "failed", prerequisites: undefined, reason: `failed (${item} resolves but is broken): ${String(fact)}`, evidence: ["versionProbe"], version: undefined });
        expect(noFact).toBe(true);
        // A host the operator declared provisioned may not be broken.
        expect({ key, declaredButBroken: declared.has(item) }).toEqual({ key, declaredButBroken: false });
        return;
      }
      expect({ key, detection: result!.detection, status: result!.status, reason: result!.reason }).toEqual({ key, detection: "present", status: "pass", reason: "" });
      expect(Object.values(result!.facts).every(Boolean)).toBe(true);
    });
  }

  test(`${tag("codex-portable-install")} the Codex portable-route decision is made for the pinned version, withheld on a named prerequisite (never not-applicable), or failed naming a broken Codex`, () => {
    expect(decision).toBeDefined();
    if (decision!.status === "error") throw new Error(decision!.reason);
    if (decision!.status === "broken") {
      expect(decision!.fact.length).toBeGreaterThan(0);
      expect(decision!.reason).toBe(`failed (harness.codex.installed resolves but is broken): ${decision!.fact}`);
      expect(declared.has("harness.codex.installed")).toBe(false);
      return;
    }
    if (decision!.status === "unsupported") {
      expect(decision!.prerequisites.length).toBeGreaterThan(0);
      expect(decision!.prerequisites.every(isProvisioningItemId)).toBe(true);
      return;
    }
    const made = decision as CodexDecisionMade;
    expect(parseCodexPortableDecision(made.decision)).toEqual(made.decision);
    expect(parseCodexPortableConformance(made.conformance)).toEqual(made.conformance);
    const reader = codexInstallRunReader({
      workRoot: resolveWorkRoot().workRoot,
      expectedOf: (revision) => codexPortableExpectationsAt(REPO_ROOT, revision),
      rootTreeOf: (revision) => codexPortableRootTreeAt(REPO_ROOT, revision),
    });
    expect(reader(made.conformance.resultDigest)?.runId).toBe(made.record.runId);
  });
});
