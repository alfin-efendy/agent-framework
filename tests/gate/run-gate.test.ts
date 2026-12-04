// Offline unit tests for the exit-gate orchestrator (spec section 16; plan task
// T12). The acceptance runner is STUBBED with synthetic results — no real host, no
// model, no live boundary — and the report writer is captured in memory.

import { describe, expect, test } from "bun:test";
import { executeGate } from "./lib/run-gate.ts";
import {
  checksFromResults,
  computeEvidenceDigest,
  gitRevision,
  hostString,
  readPins,
} from "./lib/report.ts";
import type { ReviewSource } from "./lib/review.ts";
import { repoRoot } from "../../scripts/env-bootstrap.ts";
import { GATE_IDS, fail, gateResult, pass, unsupported, type GateResult } from "../acceptance/lib/types.ts";
import type { AcceptanceRun } from "../acceptance/run.ts";
import type { Phase0GateReport } from "@afw/schemas";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

const ROOT = repoRoot();

/** A synthetic all-pass set of five gate results. */
function allPass(): GateResult[] {
  return GATE_IDS.map((id) => gateResult(id, `gate ${id}`, [pass("leg", "established")]));
}

/** A synthetic all-unsupported set (this host's honest outcome). */
function allUnsupported(): GateResult[] {
  return GATE_IDS.map((id) =>
    gateResult(id, `gate ${id}`, [unsupported("boundary", "unprovisioned", "no AFW_ACCEPTANCE_BOUNDARY / harness")]),
  );
}

/** Wrap results as the AcceptanceRun the runner would return. */
function stubRun(results: GateResult[]): AcceptanceRun {
  return {
    results,
    selected: [...GATE_IDS],
    probeSummary: { boundaryPolicyVerified: true, boundaryReason: "synthetic", claude: "absent", opencode: "absent" },
  };
}

/** The revision + evidence digest executeGate will compute for the given results. */
function binding(results: GateResult[]): { revision: string; digest: string } {
  const revision = gitRevision(ROOT);
  const pins = readPins(ROOT);
  const host = hostString();
  const checks = checksFromResults(results);
  const digest = computeEvidenceDigest({ revision, host, pins, checks, boundaryPolicyVerified: true });
  return { revision, digest };
}

/** A supplied review source carrying a raw handoff. */
function supplied(raw: unknown): ReviewSource {
  return { supplied: true, path: "review.json", raw };
}

/** An accepted (independent, fresh, pass) review bound to these results. */
function acceptedReview(results: GateResult[]): ReviewSource {
  const { revision, digest } = binding(results);
  return supplied({
    reviewerModelFamily: "gpt-6.2-astra",
    observedReviewerIdentity: "codex-cli reviewer",
    producerIdentity: "claude-opus-4-8",
    verdict: "pass",
    boundRevision: revision,
    boundEvidenceDigest: digest,
  });
}

/** Run executeGate against the real repo (CI assertion passes) with a captured writer. */
async function runGate(results: GateResult[], reviewSource: ReviewSource, runAcceptanceOverride?: () => Promise<AcceptanceRun>) {
  const captured = new Map<string, string>();
  const exec = await executeGate({
    runAcceptance: runAcceptanceOverride ?? (async () => stubRun(results)),
    repoRoot: ROOT,
    reviewSource,
    reportPath: "gate-report.json",
    producerIdentity: "afw producer (Opus/Claude family)",
    producerFamily: "anthropic",
    writeFile: (p, c) => captured.set(p, c),
  });
  return { exec, captured };
}

// Plain: 100 / 101 / 127 ms on Windows, 386 ms on WSL2; spawns processes.
test("a failed offline probe overrides unsupported gates and invalidates previous sign-off evidence", async () => {
  const results = allUnsupported();
  const run = stubRun(results);
  const failed = { ...run, probeSummary: { ...run.probeSummary, boundaryPolicyVerified: false } };
  const { exec } = await runGate(results, { supplied: false }, async () => failed);
  expect(exec.code).toBe(1);
  expect(exec.checksOutcome).toBe("fail");
  expect(exec.lines.join("\n")).toMatch(/offline denial-policy check failed/i);
  const reviewed = await runGate(results, acceptedReview(results), async () => failed);
  expect(reviewed.exec.reviewDecision.accepted).toBe(false);
  expect(reviewed.exec.reportWritten).toBe(false);
}, BUDGET_30_S);

describe("a synthetic all-pass run with an accepted review passes and emits a valid report", () => {
  // Plain: 63 / 64 / 63 ms on Windows, 18 ms on WSL2; spawns processes.
  test("exit 0, schema-valid gate-report.json written, independent verification accepted", async () => {
    const results = allPass();
    const { exec, captured } = await runGate(results, acceptedReview(results));
    expect(exec.code).toBe(0);
    expect(exec.reportWritten).toBe(true);
    expect(exec.reviewDecision.accepted).toBe(true);

    const written = captured.get("gate-report.json");
    expect(written).toBeDefined();
    const report = JSON.parse(written!) as Phase0GateReport;
    expect(report.checks).toHaveLength(5);
    expect(report.checks.every((c) => c.outcome === "pass")).toBe(true);
    expect(report.independentVerification.verdict).toBe("pass");
    expect(report.emitters.delivered).toContain("portable");
    expect(report.emitters.delivered).toContain("opencode");

    // The report passes the gate-report schema (executeGate validated it before writing).
    const { validateGateReport } = await import("./lib/report.ts");
    expect(validateGateReport(report).ok).toBe(true);

    // Five per-gate lines + the independent-verification line are printed.
    for (const id of GATE_IDS) expect(exec.lines.some((l) => l.startsWith(`${id}  `))).toBe(true);
    expect(exec.lines.some((l) => /^independent verification: accepted:/.test(l))).toBe(true);
  }, BUDGET_30_S);
});

describe("a forced single-check failure exits non-zero and marks exactly that line", () => {
  // Plain: 63 / 63 / 62 ms on Windows, 11 ms on WSL2; spawns processes.
  test("G-C failed => exit 1, only the G-C line is FAILED, no report written", async () => {
    const results = allPass();
    results[2] = gateResult("G-C", "gate G-C", [fail("boundary", "a prohibited op was PERMITTED")]);
    const { exec } = await runGate(results, acceptedReview(results));
    expect(exec.code).toBe(1);
    expect(exec.checksOutcome).toBe("fail");
    expect(exec.reportWritten).toBe(false);

    const gcLine = exec.lines.find((l) => l.startsWith("G-C  "));
    expect(gcLine).toMatch(/FAIL/);
    for (const id of ["G-A", "G-B", "G-D", "G-E"]) {
      expect(exec.lines.find((l) => l.startsWith(`${id}  `))).not.toMatch(/FAIL/);
    }
  }, BUDGET_30_S);
});

describe("each independent-verification rejection fails closed with its own message", () => {
  // Plain: 33 / 34 / 33 ms on Windows, 10 ms on WSL2; spawns processes.
  test("ABSENT review (all-pass) => exit 1, refuse, no report", async () => {
    const results = allPass();
    const { exec } = await runGate(results, { supplied: false });
    expect(exec.code).toBe(1);
    expect(exec.reportWritten).toBe(false);
    expect(exec.lines.join("\n")).toMatch(/independent verification: rejected: absent/);
  }, BUDGET_30_S);

  // Plain: 65 / 64 / 63 ms on Windows, 10 ms on WSL2; spawns processes.
  test("SAME model family review => exit 1, refuse", async () => {
    const results = allPass();
    const { revision, digest } = binding(results);
    const review = supplied({
      reviewerModelFamily: "claude-opus-4-8",
      observedReviewerIdentity: "a claude reviewer",
      producerIdentity: "claude-opus-4-8",
      verdict: "pass",
      boundRevision: revision,
      boundEvidenceDigest: digest,
    });
    const { exec } = await runGate(results, review);
    expect(exec.code).toBe(1);
    expect(exec.lines.join("\n")).toMatch(/same model family/);
  }, BUDGET_30_S);

  // Plain: 63 / 66 / 83 ms on Windows, 9 ms on WSL2; spawns processes.
  test("STALE review (revision mismatch) => exit 1, refuse", async () => {
    const results = allPass();
    const { digest } = binding(results);
    const review = supplied({
      reviewerModelFamily: "gpt-6.2-astra",
      observedReviewerIdentity: "codex",
      producerIdentity: "claude-opus",
      verdict: "pass",
      boundRevision: "0000000deadbeef",
      boundEvidenceDigest: digest,
    });
    const { exec } = await runGate(results, review);
    expect(exec.code).toBe(1);
    expect(exec.lines.join("\n")).toMatch(/stale review.*boundRevision/);
  }, BUDGET_30_S);

  // Plain: 62 / 67 / 62 ms on Windows, 9 ms on WSL2; spawns processes.
  test("STALE review (digest mismatch) => exit 1, refuse", async () => {
    const results = allPass();
    const { revision } = binding(results);
    const review = supplied({
      reviewerModelFamily: "gpt-6.2-astra",
      observedReviewerIdentity: "codex",
      producerIdentity: "claude-opus",
      verdict: "pass",
      boundRevision: revision,
      boundEvidenceDigest: "sha256:" + "0".repeat(64),
    });
    const { exec } = await runGate(results, review);
    expect(exec.code).toBe(1);
    expect(exec.lines.join("\n")).toMatch(/stale review.*boundEvidenceDigest/);
  }, BUDGET_30_S);

  // Plain: 61 / 70 / 62 ms on Windows, 8 ms on WSL2; spawns processes.
  test("FAILED verdict review => exit 1, refuse", async () => {
    const results = allPass();
    const { revision, digest } = binding(results);
    const review = supplied({
      reviewerModelFamily: "gpt-6.2-astra",
      observedReviewerIdentity: "codex",
      producerIdentity: "claude-opus",
      verdict: "fail",
      boundRevision: revision,
      boundEvidenceDigest: digest,
    });
    const { exec } = await runGate(results, review);
    expect(exec.code).toBe(1);
    expect(exec.lines.join("\n")).toMatch(/failed verdict/);
  }, BUDGET_30_S);
});

describe("honest non-pass and structural outcomes", () => {
  // Plain: 34 / 33 / 34 ms on Windows, 10 ms on WSL2; spawns processes.
  test("all-unsupported with no review => exit 3 (honest non-pass), no report", async () => {
    const results = allUnsupported();
    const { exec } = await runGate(results, { supplied: false });
    expect(exec.code).toBe(3);
    expect(exec.checksOutcome).toBe("unsupported");
    expect(exec.reportWritten).toBe(false);
  }, BUDGET_30_S);

  // Plain: 34 / 35 / 32 ms on Windows, 8 ms on WSL2; spawns processes.
  test("all-unsupported WITH a supplied-but-bad review => exit 1 (active refuse)", async () => {
    const results = allUnsupported();
    const { exec } = await runGate(results, supplied({ reviewerModelFamily: "claude", observedReviewerIdentity: "x", producerIdentity: "y", verdict: "pass", boundRevision: "z", boundEvidenceDigest: "w" }));
    expect(exec.code).toBe(1);
  }, BUDGET_30_S);

  test("a structural GateRegistryError => exit 2", async () => {
    const throwing = async (): Promise<AcceptanceRun> => {
      const err = new Error("missing gate id(s): G-E");
      err.name = "GateRegistryError";
      throw err;
    };
    const { exec } = await runGate(allPass(), { supplied: false }, throwing);
    expect(exec.code).toBe(2);
    expect(exec.checksOutcome).toBe("structural");
  });

  // Plain: 33 / 33 / 33 ms on Windows, 8 ms on WSL2; spawns processes.
  test("a short result set (missing a gate) => exit 2 (structural)", async () => {
    const short = async (): Promise<AcceptanceRun> => ({
      results: allPass().slice(0, 4),
      selected: [...GATE_IDS],
      probeSummary: { boundaryPolicyVerified: true, boundaryReason: "synthetic", claude: "absent", opencode: "absent" },
    });
    const { exec } = await runGate(allPass(), acceptedReview(allPass()), short);
    expect(exec.code).toBe(2);
  }, BUDGET_30_S);
});
