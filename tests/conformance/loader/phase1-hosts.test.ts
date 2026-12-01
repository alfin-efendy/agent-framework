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
// regression. The Codex portable-route decision runs for the pinned version, or is
// honestly withheld on `harness.codex.version-pinned` while no version is pinned.
// The per-leg report is written before any assertion.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  inventoryTag,
  isProvisioningItemId,
  parsePhase1Pins,
  parseCodexPortableConformance,
  parseCodexPortableDecision,
  readProvisioningDeclaration,
  type InventoryItemName,
} from "@afw/schemas";
import {
  PHASE1_LIVE_LEGS,
  applyDeclaration,
  codexInstallRunReader,
  codexPortableExpectationsAt,
  runCodexPortableConformance,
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
let decision: CodexDecisionUnsupported | CodexDecisionMade | { status: "error"; reason: string } | undefined;
let drift = { code: -1, out: "", err: "" };
let reportPath = "";
const BUDGET_MS = 1_800_000;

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
    if (drift.code === 0) {
      for (const leg of PHASE1_LIVE_LEGS) {
        const key = `${leg.host}/${leg.leg}`;
        const scratch = suiteDir(`phase1-${leg.host}-${leg.leg}`);
        const raw = await leg.run({ targetsDir: TARGETS_DIR, scratchDir: scratch }).catch((err: unknown): HostLegResult => ({
          host: leg.host, leg: leg.leg, target: "", status: "failed", reason: `the leg threw: ${(err as Error).message}`, facts: {}, evidence: {},
        }));
        results.set(key, applyDeclaration(raw, declaration));
      }
      const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
      const pins = parsePhase1Pins(JSON.parse(readFileSync(join(REPO_ROOT, "scripts", "pins.json"), "utf8")));
      decision = await runCodexPortableConformance({ repoRoot: REPO_ROOT, revision, pins, workRoot, targetRoot: join(TARGETS_DIR, "portable", "afw") })
        .catch((err: unknown) => ({ status: "error" as const, reason: (err as Error).message }));
    }
    const report = {
      suite: "phase1-loader-legs",
      recordedAt: new Date().toISOString(),
      driftCode: drift.code,
      legs: [...results.values()].map((r) => ({ host: r.host, leg: r.leg, status: r.status, prerequisites: r.prerequisites, reason: r.reason, version: r.version, facts: r.facts })),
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

  test(`${tag("hermes", "antigravity", "pi", "codex-native")} afw build --check reports no drift before any root is installed`, () => {
    expect({ code: drift.code, err: drift.err }).toEqual({ code: 0, err: "" });
    expect(drift.out).toContain("no drift");
  });

  for (const leg of PHASE1_LIVE_LEGS) {
    const key = `${leg.host}/${leg.leg}`;
    test(`${tag(leg.inventory)} ${key}: a present host passes every fact; an absent host is unsupported on exactly one named item`, () => {
      const result = results.get(key);
      expect(result).toBeDefined();
      if (result!.status === "unsupported") {
        expect(result!.prerequisites).toHaveLength(1);
        expect(isProvisioningItemId(result!.prerequisites![0])).toBe(true);
        expect(result!.reason).toContain(`unsupported (${result!.prerequisites![0]})`);
        // No fact is ever claimed for an absent host.
        expect(Object.values(result!.facts).some(Boolean)).toBe(false);
        return;
      }
      expect({ key, status: result!.status, reason: result!.reason }).toEqual({ key, status: "pass", reason: "" });
      expect(Object.values(result!.facts).every(Boolean)).toBe(true);
    });
  }

  test(`${tag("codex-portable-install", "codex-native")} the Codex portable-route decision is made for the pinned version, or withheld on a named prerequisite (never not-applicable)`, () => {
    expect(decision).toBeDefined();
    if (decision!.status === "error") throw new Error(decision!.reason);
    if (decision!.status === "unsupported") {
      expect(decision!.prerequisites.length).toBeGreaterThan(0);
      expect(decision!.prerequisites.every(isProvisioningItemId)).toBe(true);
      return;
    }
    const made = decision as CodexDecisionMade;
    expect(parseCodexPortableDecision(made.decision)).toEqual(made.decision);
    expect(parseCodexPortableConformance(made.conformance)).toEqual(made.conformance);
    const reader = codexInstallRunReader(resolveWorkRoot().workRoot, (revision) => codexPortableExpectationsAt(REPO_ROOT, revision));
    expect(reader(made.conformance.resultDigest)?.runId).toBe(made.record.runId);
  });
});
