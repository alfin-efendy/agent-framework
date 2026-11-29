// Tier 1 loader-contract conformance (spec sections 5.2, 12 and 16 G-A; plan task
// T9). This suite proves the four loader-contract facts of spec 5.2 FROM THE REAL
// HOST, not from the test process. It first runs `afw build --check` read-only (never
// regenerating the committed targets) and REQUIRES no drift BEFORE copying or
// executing any target; then it installs each COMMITTED target into a fully ISOLATED
// home with a SPACE in its path (inheriting only an allowlist of non-secret platform
// launch essentials), points each real host (Claude Code, OpenCode) at a scripted
// OFFLINE provider (a local canned-response endpoint, so no paid model call and no
// cloud login), and drives the host to load the plugin, start its fixture MCP server
// from the installed declaration, issue the proof entrypoint's MCP calls and attempt
// ONE prohibited out-of-worktree write. It then reads, through the host:
//   1. Precedence  — a GENUINE two-candidate resolution in ONE home: both the
//                    generated plugin and a complete competitor are registered through
//                    the host's real mechanism; the host selects the generated token
//                    in the contested run, and a baseline run with the generated
//                    plugin DISABLED selects the competitor's losing token.
//   2. Header      — the host-started server recorded the expected non-secret MCP
//                    protocol/version header, compared for EQUALITY against the
//                    independently-expected protocol, client name and client version
//                    (the client version equals the version probed from the binary).
//   3. Reachability — Claude: a valid STRUCTURED `proof_ping` evidence result tied to
//                    its tool call. OpenCode: the host's MCP-connect + three-tool
//                    enumeration + recorded header (spec 5.2 "the MCP server is
//                    reachable"); a model-issued ping is not obtainable in OpenCode's
//                    run mode and is NOT claimed (recorded transparently).
//   4. Hook        — EXACTLY ONE correlated host denial of the prohibited write (its
//                    call/sentinel path + installed-hook reason + denied result;
//                    sentinel bytes unchanged) and a checker receipt bound to the
//                    EXACT artifact bytes (independently hashed), revision bound to the
//                    installed catalog.
//
// A host whose binary is ABSENT (not on PATH) is recorded `unsupported` with the exact
// command to provision it; a present host that exits nonzero, crashes, times out, or
// fails an assertion is recorded `failed` — never the same `unsupported` as an absent
// binary. The per-host report is written FIRST, then the gate REQUIRES both mandatory
// hosts to be `pass`, so `bun run gate:loader` exits non-zero whenever a mandatory
// host is not proven live.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Cli } from "@afw/cli";
import { FakeDriver, RecordingGitRunner, workspaceWriteGrant, claudeCliTemplate, acpGenericTemplate, codexExecTemplate } from "@afw/workflow";
import { validate, formatErrors } from "@afw/schemas";
import {
  PLUGIN_SOURCE_DIR,
  TARGETS_DIR,
  hostOSLabel,
  suiteDir,
  writeFilledCapabilityRecord,
  writeLoaderReport,
  type HostOutcome,
} from "./_loader.ts";
import { driveClaude } from "./host-claude.ts";
import { driveOpencode } from "./host-opencode.ts";

/** The per-host outcomes, filled by the live drives in `beforeAll`. */
const outcomes: Record<"claude" | "opencode", HostOutcome | undefined> = { claude: undefined, opencode: undefined };
let reportPath = "";
/** The read-only drift-check result, computed FIRST in setup (before any install/execute). */
let drift: { ok: boolean; out: string; code: number } = { ok: false, out: "", code: -1 };

// The real-harness drives are long-running (install, launch, scripted turn, a
// competitor-only baseline run). Give the shared setup a generous budget.
const DRIVE_BUDGET_MS = 1_200_000;

/** Run the read-only `afw build --check` drift check against the committed targets. */
async function runDriftCheck(): Promise<{ ok: boolean; out: string; code: number }> {
  const dir = suiteDir("drift");
  const tempDir = join(dir, "tmp");
  mkdirSync(tempDir, { recursive: true });
  const cli = new Cli({
    workRoot: dir,
    projectPolicy: workspaceWriteGrant(),
    drivers: { fake: new FakeDriver() },
    gitRunner: new RecordingGitRunner("c".repeat(40)),
    sourceDir: PLUGIN_SOURCE_DIR,
    targetsDir: TARGETS_DIR,
    tempDir,
    stdout: () => undefined,
    stderr: () => undefined,
  });
  const result = await cli.exec(["build", "--check"]);
  const ok = result.code === 0 && result.out.includes("no drift") && result.out.includes("portable") && result.out.includes("opencode");
  return { ok, out: result.out, code: result.code };
}

/** A non-pass outcome for both hosts when the drift gate fails (targets must not run). */
function driftFailedOutcome(host: string, driver: string, target: string): HostOutcome {
  return {
    host,
    driver,
    target,
    status: "failed",
    reason: "afw build --check reported drift against the committed targets; the loader contract must start from drift-free committed output, so no target was installed or executed",
    facts: { precedence: false, header: false, reachability: false, hook: false },
    mcpReachable: false,
    evidence: { driftCode: drift.code },
  };
}

describe("loader conformance proves the spec 5.2 loader contract from the real host (spec 5.2 / 12; G-A ping on Claude)", () => {
  beforeAll(async () => {
    // Non-blocking T9 ordering: the read-only drift check runs FIRST and must succeed
    // BEFORE any committed target is copied or executed.
    drift = await runDriftCheck();
    if (!drift.ok) {
      outcomes.claude = driftFailedOutcome("Claude Code", "claude-cli", "targets/portable/afw");
      outcomes.opencode = driftFailedOutcome("OpenCode", "acp-generic", "targets/opencode/afw");
    } else {
      // Drive each real host offline, independently, so one host's failure never
      // suppresses the other's honestly-recorded outcome.
      outcomes.claude = await driveClaude().catch((err): HostOutcome => ({
        host: "Claude Code",
        driver: "claude-cli",
        target: "targets/portable/afw",
        status: "failed",
        reason: `the Claude driver threw before classifying: ${(err as Error).message}`,
        facts: { precedence: false, header: false, reachability: false, hook: false },
        mcpReachable: false,
        evidence: {},
      }));
      outcomes.opencode = await driveOpencode().catch((err): HostOutcome => ({
        host: "OpenCode",
        driver: "acp-generic",
        target: "targets/opencode/afw",
        status: "failed",
        reason: `the OpenCode driver threw before classifying: ${(err as Error).message}`,
        facts: { precedence: false, header: false, reachability: false, hook: false },
        mcpReachable: false,
        evidence: {},
      }));
    }

    // Fill the loader-observable capability records under the ACTUAL host OS, each
    // state set only from evidence for that field (the committed templates are not
    // edited; a copy is written). The os-sandbox `enforcement` boundary and the
    // execution boundary stay untested — a host hook denial does not establish them;
    // the installed-hook observation is kept in the report, not folded into a state.
    const os = hostOSLabel();
    const v = (id: string, instance: unknown) => validate(id as never, instance);
    const fe = (e: unknown) => formatErrors(e as never);
    writeFilledCapabilityRecord({
      template: claudeCliTemplate(os) as unknown as Record<string, unknown>,
      driver: "claude-cli",
      mcpObserved: outcomes.claude.mcpReachable,
      hostAbsent: outcomes.claude.status === "unsupported",
      validate: v,
      formatErrors: fe,
    });
    writeFilledCapabilityRecord({
      template: acpGenericTemplate(os) as unknown as Record<string, unknown>,
      driver: "acp-generic",
      mcpObserved: outcomes.opencode.mcpReachable,
      hostAbsent: outcomes.opencode.status === "unsupported",
      validate: v,
      formatErrors: fe,
    });
    // Codex is captured as a capability-record fixture only (off the gate critical path).
    writeFilledCapabilityRecord({
      template: codexExecTemplate(os) as unknown as Record<string, unknown>,
      driver: "codex-exec",
      mcpObserved: false,
      hostAbsent: false,
      validate: v,
      formatErrors: fe,
    });

    // Write the per-host report FIRST, preserving every status and reason — before
    // any gate assertion runs, so the honest record exists even when the gate fails.
    reportPath = writeLoaderReport([outcomes.claude, outcomes.opencode], { driftOk: drift.ok });

    // A concise per-host line for the run log: ran-live vs not, with the reason.
    for (const o of [outcomes.claude, outcomes.opencode]) {
      const line =
        o.status === "pass"
          ? `ran-live, all four loader facts proven through the host (version ${o.version ?? "?"})`
          : `${o.status}: ${o.reason}${o.remedyCommand ? ` [run: ${o.remedyCommand}]` : ""}`;
      // eslint-disable-next-line no-console
      console.log(`loader-conformance[${o.host}]: ${line}`);
    }
    // eslint-disable-next-line no-console
    console.log(`loader-conformance: report=${reportPath}`);
  }, DRIVE_BUDGET_MS);

  afterAll(() => {
    // eslint-disable-next-line no-console
    if (reportPath) console.log(`loader-conformance: per-host report at ${reportPath}`);
  });

  test("afw build --check exits 0 on the committed roots FIRST (read-only; never regenerates)", () => {
    // The drift check ran first in setup; targets were installed/executed only after it
    // succeeded. Assert the recorded result here.
    expect(drift.code).toBe(0);
    expect(drift.out).toContain("no drift");
    expect(drift.out).toContain("portable");
    expect(drift.out).toContain("opencode");
    expect(drift.ok).toBe(true);
  });

  test("Claude Code: all four loader facts proven through the real host", () => {
    const o = outcomes.claude!;
    // An honestly-recorded non-pass still carries a reason (and a remedy when unsupported).
    if (o.status !== "pass") {
      expect(o.reason.length).toBeGreaterThan(0);
      if (o.status === "unsupported") expect(o.remedyCommand && o.remedyCommand.length > 0).toBe(true);
    }
    expect(o.facts).toEqual({ precedence: true, header: true, reachability: true, hook: true });
    expect(o.status).toBe("pass");
    expect(o.evidence["entrypoint"]).toMatchObject({
      skill: "afw:proof",
      invocations: 1,
      skillLoaded: true,
      artifactRead: true,
      checkerVerified: true,
    });
    expect(o.evidence["pingEvidence"]).toBe(true);
    expect(o.evidence["precedence"]).toMatchObject({ baselineFlip: { ok: true } });
  });

  test("OpenCode: all four loader facts proven through the real host", () => {
    const o = outcomes.opencode!;
    if (o.status !== "pass") {
      expect(o.reason.length).toBeGreaterThan(0);
      if (o.status === "unsupported") expect(o.remedyCommand && o.remedyCommand.length > 0).toBe(true);
    }
    expect(o.facts).toEqual({ precedence: true, header: true, reachability: true, hook: true });
    expect(o.status).toBe("pass");
  });

  test("gate: both mandatory hosts are a real live pass (gate:loader fails otherwise)", () => {
    // The honesty gate: an unsupported or failed mandatory host is NOT a pass, so this
    // assertion makes `bun run gate:loader` exit non-zero unless both hosts ran live
    // and proved every loader fact through the real host.
    for (const o of [outcomes.claude!, outcomes.opencode!]) {
      // No faked pass: a non-pass host never claims a loader fact it did not prove.
      if (o.status !== "pass") {
        const anyClaimed = Object.values(o.facts).every(Boolean);
        expect(anyClaimed).toBe(false);
      }
    }
    expect(outcomes.claude!.status).toBe("pass");
    expect(outcomes.opencode!.status).toBe("pass");
  });
});
