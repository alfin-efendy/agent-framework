// Committed-writer replacement authority (spec 6.1, 9.3; GATE-1 row F12 asserts the
// same through the authenticated CLI). A previously committed fenced writer in a
// strict-prefix-invalidated suffix blocks dependent work; only the authenticated human
// approval of a NEW, distinct replacement operation for the exact revision releases a
// replacement, which runs on its own assignment from the expected base and is verified
// before the dependent reader proceeds. The superseded commit is excluded from the merge.

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";
import { tryAcquireRunLock } from "../src/supervisor/run-lock.ts";
import { replacementDecision, replacementIdentity, type ReplacementIntent } from "../src/supervisor/writer-recovery.ts";
import {
  committedReplacementViolations,
  committedScript,
  replacementRun,
  runCommittedReplacement,
} from "../../../tests/fixtures/git-double/writer-replacement.ts";
import { HAVE_GIT, WRITER_GRANT, StubChecker, failResult, passResult } from "../../../tests/fixtures/git-double/writer-run.ts";

// The bound of each wait for the replaced writer's revocation and late refusal.
const REPLACEMENT_WAIT_MS = 30_000;

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_90_S = 90_000;
const BUDGET_120_S = 120_000;
const BUDGET_180_S = 180_000;

function decide(run: ReturnType<typeof replacementRun>["run"], runId: string, token: string, action: "approve" | "deny") {
  return async (opId: string, revision: string) => {
    const result = run.supervisor.decideGate(action, { runId, opId, revision, humanIdentity: "ada", runCapabilityToken: token });
    return { outcome: result.status === "refused" ? result.code : result.status };
  };
}

// Plain: 9411 / 9829 / 10245 ms on Windows, 646 ms on WSL2; spawns processes.
test.if(HAVE_GIT)("a committed writer blocks; the approved distinct replacement runs once, then the reader sees its verified bytes", async () => {
  const e = await runCommittedReplacement("unit-replace", (run, runId, token) => ({
    resume: (revisedScript) => run.supervisor.resume(runId, token, WRITER_GRANT, { revisedScript }),
    approve: decide(run, runId, token, "approve"),
  }));
  expect(committedReplacementViolations(e)).toEqual([]);
}, BUDGET_120_S);

// Plain: 5388 / 5512 / 5597 ms on Windows, 408 ms on WSL2; spawns processes.
test.if(HAVE_GIT)("an approval bound to a stale revision never authorizes the replacement", async () => {
  const e = await runCommittedReplacement("unit-replace-stale", (run, runId, token) => ({
    resume: (revisedScript) => run.supervisor.resume(runId, token, WRITER_GRANT, { revisedScript }),
    approve: decide(run, runId, token, "approve"),
  }), { approveRevision: "stale" });
  expect(e.approvalOutcome).toBe("stale-revision");
  expect(e.continuationStatus).toBe("blocked");
  expect(e.continuationDelta).toEqual({ prefix: 0, writer: 0, reader: 0 });
  expect(e.mergeSet.length).toBe(1); // only the original (no replacement exists, nothing superseded)
  expect(e.superseded).toEqual([]);
  expect(committedReplacementViolations(e)).not.toEqual([]);
}, 60_000);

// Plain: 5007 / 5066 / 5530 ms on Windows, 384 ms on WSL2; spawns processes.
test.if(HAVE_GIT)("a denied replacement keeps the dependent work blocked with zero dispatch", async () => {
  const { run, sequence } = replacementRun("unit-replace-deny");
  const original = await run.supervisor.run(
    { script: committedScript("writer-v1"), scriptId: "deny", args: null, driverId: "fake", callerGrant: WRITER_GRANT },
    WRITER_GRANT,
  );
  expect(original.status).toBe("completed");
  const { runId, capabilityToken: token } = original;
  const revised = committedScript("writer-v2");
  const first = await run.supervisor.resume(runId, token, WRITER_GRANT, { revisedScript: revised });
  expect(first.status).toBe("blocked");
  const pending = run.supervisor.pendingItemOf(runId)!;
  expect(pending.target.kind).toBe("approval-gate");
  // A repeat resume before any decision stays blocked and raises no second pending item.
  const before = sequence.length;
  const again = await run.supervisor.resume(runId, token, WRITER_GRANT, { revisedScript: revised });
  expect(again.status).toBe("blocked");
  expect(run.supervisor.pendingItemOf(runId)?.opId).toBe(pending.opId);
  const denied = await decide(run, runId, token, "deny")(pending.opId, pending.revision);
  expect(denied.outcome).toBe("denied");
  const after = await run.supervisor.resume(runId, token, WRITER_GRANT, { revisedScript: revised });
  expect(after.status).toBe("blocked");
  expect(sequence.slice(before)).toEqual([]); // zero writer or reader dispatch
  expect(run.driver.dispatched.length).toBe(1); // only the original writer ever ran
  const merge = run.supervisor.verifiedMergeSet(runId, token);
  expect(merge.superseded).toEqual([]); // a denial supersedes nothing
}, 60_000);

test("the durable replacement decision binds the exact op, revision, gate, capability and a human", () => {
  const base = path.join(resolveWorkRoot().workRoot, "suites");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(path.join(base, "replacement-decision-"));
  const file = path.join(dir, "decisions.jsonl");
  const binding = { runId: "run-0001", opId: "run-0001-call-2-rabc", revision: "rev-2", gateId: "replace-writer:abc", capabilityDigest: "cap" };
  const gate = { kind: "approval-gate", gateId: binding.gateId };
  const pending = { kind: "human-decision", format: "afw-journal/phase-1",
    approval: { kind: "pending", runId: binding.runId, opId: binding.opId, revision: binding.revision, target: gate, evidence: {} } };
  const decision = (over: Record<string, unknown>) => ({ kind: "human-decision", format: "afw-journal/phase-1",
    approval: { kind: "decision", decision: "approve", runId: binding.runId, opId: binding.opId, revision: binding.revision,
      humanIdentity: "ada", runCapabilityDigest: "cap", target: gate, ...over } });
  const write = (...rows: unknown[]) => writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");

  expect(replacementDecision(file, binding)).toBe("none"); // absent log
  write(decision({})); // a decision with no raised pending item never authorizes
  expect(replacementDecision(file, binding)).toBe("none");
  write(pending, decision({ revision: "rev-1" })); // a stale revision
  expect(replacementDecision(file, binding)).toBe("none");
  write(pending, decision({ runCapabilityDigest: "other" })); // another run capability
  expect(replacementDecision(file, binding)).toBe("none");
  write(pending, decision({ humanIdentity: " " })); // no human
  expect(replacementDecision(file, binding)).toBe("none");
  write(pending, decision({ target: { kind: "approval-gate", gateId: "replace-writer:other" } })); // another intent
  expect(replacementDecision(file, binding)).toBe("none");
  write(pending, decision({ decision: "deny" }));
  expect(replacementDecision(file, binding)).toBe("denied");
  write(pending, decision({}));
  expect(replacementDecision(file, binding)).toBe("approved");
});

test("a replacement identity is distinct per exact intent and revision", () => {
  const intent: ReplacementIntent = {
    runId: "run-0001", callIdentity: "call-2", supersedes: { opId: "run-0001-call-2", commit: "c".repeat(40) },
    revision: "rev-2", inputsDigest: "d".repeat(64), grant: "g", permitted: [{ path: "answer.txt", kinds: ["add"] }],
    checker: { id: "check", revision: 1, digest: "sha-256:" + "e".repeat(64) }, expectedBase: "b".repeat(40),
  };
  const a = replacementIdentity(intent);
  expect(a.opId).not.toBe(intent.supersedes.opId);
  expect(a.opId.startsWith("run-0001-call-2-r")).toBe(true);
  expect(replacementIdentity({ ...intent, revision: "rev-3" }).opId).not.toBe(a.opId);
  expect(replacementIdentity({ ...intent, inputsDigest: "f".repeat(64) }).gateId).not.toBe(a.gateId);
  expect(replacementIdentity({ ...intent, expectedBase: "a".repeat(40) }).opId).not.toBe(a.opId);
  expect(replacementIdentity(intent)).toEqual(a); // deterministic
});

// Plain: 6826 / 6994 / 7706 ms on Windows, 497 ms on WSL2; spawns processes.
test.if(HAVE_GIT)("a replacement decision on a blocked run is journaled only under the run lock", async () => {
  const { run } = replacementRun("unit-replace-lock");
  const original = await run.supervisor.run(
    { script: committedScript("writer-v1"), scriptId: "lock", args: null, driverId: "fake", callerGrant: WRITER_GRANT },
    WRITER_GRANT,
  );
  const { runId, capabilityToken: token } = original;
  const revised = committedScript("writer-v2");
  expect((await run.supervisor.resume(runId, token, WRITER_GRANT, { revisedScript: revised })).status).toBe("blocked");
  const pending = run.supervisor.pendingItemOf(runId)!;
  const decisions = path.join(run.workRoot, "runs", runId, "decisions.jsonl");
  const before = readFileSync(decisions, "utf8");
  // Another owner holds the run: the decision is refused, nothing is journaled, it stays pending.
  const other = tryAcquireRunLock(path.join(run.workRoot, "runs", runId))!;
  expect(other).toBeDefined();
  try {
    expect(() => run.supervisor.decideGate("approve",
      { runId, opId: pending.opId, revision: pending.revision, humanIdentity: "ada", runCapabilityToken: token })).toThrow();
  } finally {
    other();
  }
  expect(readFileSync(decisions, "utf8")).toBe(before);
  expect(run.supervisor.pendingItemOf(runId)?.opId).toBe(pending.opId);
  // With the run free, the same decision is journaled and the continuation runs once.
  expect(run.supervisor.decideGate("approve",
    { runId, opId: pending.opId, revision: pending.revision, humanIdentity: "ada", runCapabilityToken: token }).status).toBe("approved");
  expect((await run.supervisor.resume(runId, token, WRITER_GRANT, { revisedScript: revised })).status).toBe("completed");
  expect(run.driver.dispatched.length).toBe(2);
}, BUDGET_90_S);

// Plain: 4889 / 6350 / 5128 ms on Windows, 692 ms on WSL2; spawns processes, waits on a timer.
test.if(HAVE_GIT)("a replacement writer that times out is revoked and its late result refused — never published", async () => {
  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 5));
  const { run, sequence } = replacementRun("unit-replace-timeout", { holdReplacement: true });
  const original = await run.supervisor.run(
    { script: committedScript("writer-v1"), scriptId: "timeout", args: null, driverId: "fake", callerGrant: WRITER_GRANT },
    WRITER_GRANT,
  );
  const { runId, capabilityToken: token } = original;
  // The replacement intent carries a step deadline; its durable deadlineAt is that deadline.
  const revised = committedScript("writer-v2", { timeoutMs: 300 });
  expect((await run.supervisor.resume(runId, token, WRITER_GRANT, { revisedScript: revised })).status).toBe("blocked");
  const pending = run.supervisor.pendingItemOf(runId)!;
  expect(run.supervisor.decideGate("approve",
    { runId, opId: pending.opId, revision: pending.revision, humanIdentity: "ada", runCapabilityToken: token }).status).toBe("approved");
  const continuation = run.supervisor.resume(runId, token, WRITER_GRANT, { revisedScript: revised });
  // The held replacement passes its deadline while the dependent reader stays blocked.
  // Each wait is bounded in time: the slower took 1.3 s plain on Windows, past ten times what 400 ticks guaranteed.
  const revokedBy = Date.now() + REPLACEMENT_WAIT_MS;
  while (!run.supervisor.fencedWriterReport(runId).attempts.some((attempt) => attempt.revoked) && Date.now() < revokedBy) await tick();
  run.driver.releaseHeld(); // the replacement's LATE result (claiming a written effect) arrives now
  const result = await continuation;
  const refusedBy = Date.now() + REPLACEMENT_WAIT_MS;
  while (run.supervisor.fencedWriterReport(runId).lateRefusals.length === 0 && Date.now() < refusedBy) await tick();

  expect(result.status).toBe("blocked");
  expect(result.value).toBeUndefined();
  expect(sequence).not.toContain("read:null");
  expect(run.driver.dispatched.length).toBe(2); // the original writer + the replacement, once
  const replacementOpId = pending.opId;
  const report = run.supervisor.fencedWriterReport(runId);
  expect(report.lateRefusals.map((r) => r.opId)).toContain(replacementOpId); // revoke -> refuseLate
  const kinds = readFileSync(path.join(run.workRoot, "runs", runId, "commits", replacementOpId, "journal.jsonl"), "utf8")
    .split("\n").filter((l) => l.trim().length > 0).map((l) => (JSON.parse(l) as { kind: string }).kind);
  expect(kinds).toContain("revocation");
  expect(kinds).not.toContain("receipt");
  expect(kinds).not.toContain("publication");
  const merge = run.supervisor.verifiedMergeSet(runId, token);
  expect(merge.commits).toEqual([]); // the superseded commit stays excluded; the late replacement never published
  expect(merge.superseded.length).toBe(1);
}, BUDGET_90_S);

// Plain: 13294 / 14538 / 13995 ms on Windows, 893 ms on WSL2; spawns processes.
test.if(HAVE_GIT)("each successive approval supersedes the current verified predecessor", async () => {
  const { run } = replacementRun("unit-replace-chain");
  const original = await run.supervisor.run(
    { script: committedScript("writer-v1"), scriptId: "chain", args: null, driverId: "fake", callerGrant: WRITER_GRANT }, WRITER_GRANT);
  const { runId, capabilityToken: token } = original;
  const initial = run.supervisor.verifiedMergeSet(runId, token).commits[0]!;
  const replace = async (version: string) => {
    const revisedScript = committedScript(version);
    expect((await run.supervisor.resume(runId, token, WRITER_GRANT, { revisedScript })).status).toBe("blocked");
    const pending = run.supervisor.pendingItemOf(runId)!;
    expect((await decide(run, runId, token, "approve")(pending.opId, pending.revision)).outcome).toBe("approved");
    expect((await run.supervisor.resume(runId, token, WRITER_GRANT, { revisedScript })).status).toBe("completed");
    return run.supervisor.verifiedMergeSet(runId, token);
  };
  const middle = await replace("writer-v2");
  expect(middle.commits).toHaveLength(1);
  const end = await replace("writer-v3");
  expect(end.commits).toHaveLength(1);
  expect(end.superseded.toSorted()).toEqual([initial, middle.commits[0]!].sort());
  expect(run.git(["show", `${end.commits[0]}:answer.txt`])).toBe("v3");
}, BUDGET_180_S);

// Plain: 6077 / 6413 / 6348 ms on Windows, 395 ms on WSL2; spawns processes.
test.if(HAVE_GIT)("a checker-denied replacement keeps the reader blocked", async () => {
  const checker = new StubChecker(({ payload }) => payload === "v2" ? failResult(1, { reason: "denied" }) : passResult({ checked: true }));
  const { run, sequence } = replacementRun("unit-replace-checker-denied", { checker });
  const original = await run.supervisor.run({ script: committedScript("writer-v1"), scriptId: "denied", args: null,
    driverId: "fake", callerGrant: WRITER_GRANT }, WRITER_GRANT);
  const { runId, capabilityToken: token } = original;
  const revisedScript = committedScript("writer-v2");
  expect((await run.supervisor.resume(runId, token, WRITER_GRANT, { revisedScript })).status).toBe("blocked");
  const pending = run.supervisor.pendingItemOf(runId)!;
  expect((await decide(run, runId, token, "approve")(pending.opId, pending.revision)).outcome).toBe("approved");
  const before = sequence.length;
  expect((await run.supervisor.resume(runId, token, WRITER_GRANT, { revisedScript })).status).toBe("blocked");
  expect(sequence.slice(before)).toEqual(["writer-v2"]);
  expect(run.supervisor.verifiedMergeSet(runId, token).commits).toEqual([]);
}, BUDGET_90_S);
