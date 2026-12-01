// Integration proof for the fenced-writer deadline/stop lifecycle (spec 4.3, 6.6,
// 7.3 step 2; GATE-1 row F29) driven through the REAL supervisor timeout path: a
// timed-out writer is revoked under its commit-journal lock, its late result/commit
// request is refused, its effect stays pending until an independent fence witness, its
// late diff is quarantined and its checkout retired, and a waiting writer gets a fresh
// checkout whose verified commit publishes, merges and caches normally.

import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import {
  HAVE_GIT,
  WRITER_GRANT,
  deadlineScript,
  makeDeadlineRun,
  type DeadlineWriterBehavior,
} from "../../../tests/fixtures/git-double/writer-deadline-run.ts";

const SCOPE = [{ path: "answer.txt", kinds: ["add"] }, { path: "partial.txt", kinds: ["add"] }];

function writers(mode: "best-effort" | "witnessed-exit", extra: Partial<DeadlineWriterBehavior> = {}): Record<string, DeadlineWriterBehavior> {
  return {
    slow: { mode, early: { "partial.txt": "partial\n" }, late: { "answer.txt": "late\n" }, value: "late", ...extra },
    successor: { mode: "settle", early: { "answer.txt": "four\n" }, value: "four" },
  };
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 400 && !predicate(); i++) await new Promise((r) => setTimeout(r, 10));
  if (!predicate()) throw new Error(`timed out waiting for ${label}`);
}

async function runDeadline(label: string, mode: "best-effort" | "witnessed-exit", extra: Partial<DeadlineWriterBehavior> = {}) {
  const run = makeDeadlineRun(label, { writers: writers(mode, extra) });
  let token = "";
  const result = await run.supervisor.run({
    script: deadlineScript("slow", 120, "successor", SCOPE, SCOPE), scriptId: label, args: null, driverId: "writer",
    callerGrant: WRITER_GRANT, onCreated: (h) => { token = h.runCapability; },
  }, WRITER_GRANT);
  return { run, result, token, slowOp: `${result.runId}-call-0`, succOp: `${result.runId}-call-1` };
}

test.if(HAVE_GIT)("best-effort writer: revoked at the deadline, late result refused, pending until the exit witness, then quarantined and retired; the successor gets a fresh checkout", async () => {
  const { run, result, token, slowOp, succOp } = await runDeadline("be", "best-effort");
  expect(result.status).toBe("completed");
  expect(result.value).toEqual({ a: null, b: "four" });
  // The late result (a written-effect claim) arrives after revocation and is refused.
  await waitFor(() => run.supervisor.fencedWriterReport(result.runId).lateRefusals.length > 0, "late refusal");
  const late = run.supervisor.fencedWriterReport(result.runId).lateRefusals[0]!;
  expect(late.refused).toBe(true);
  expect(late.claimedEffect).toBe("written");
  expect(run.driver.lateSubmitted).toEqual([slowOp]);
  // Closed under the commit-journal lock; still pending (no witness) — no fence, no inspection.
  expect(run.commitKinds(result.runId, slowOp)).toEqual(["run-open", "dispatch", "revocation", "cancellation-request", "settle"]);
  expect(run.supervisor.cancellationOf(result.runId, slowOp)).toBe("requested");
  const before = run.supervisor.fencedWriterReport(result.runId).attempts.find((a) => a.opId === slowOp)!;
  expect(before.state).toBe("pending");
  const slowCheckout = run.driver.checkouts.get(slowOp)!;
  expect(existsSync(slowCheckout)).toBe(true);
  expect(readFileSync(path.join(slowCheckout, "answer.txt"), "utf8")).toBe("late\n");
  expect(Object.keys(run.lateQuarantine())).toHaveLength(0);
  // Fresh checkout for the successor; its verified commit published (never the late diff).
  expect(run.driver.checkouts.get(succOp)).not.toBe(slowCheckout);
  const tip = run.assignedTip(result.runId);
  expect(tip).not.toBe(run.base);
  expect(run.pathsAt(tip)).toEqual(["answer.txt", "seed.txt"]);
  expect(run.fileAt(tip, "answer.txt")).toBe("four");
  // The process exits; reconciliation fences, quarantines the whole late diff and retires the checkout.
  run.driver.exit(slowOp);
  const [rec] = await run.supervisor.reconcileFencedWriters(result.runId, token);
  expect(rec!.state).toBe("reconciled");
  expect(rec!.effect).toBe("denied");
  expect(rec!.retired).toBe(true);
  expect(existsSync(slowCheckout)).toBe(false);
  expect(run.commitKinds(result.runId, slowOp)).toEqual(
    ["run-open", "dispatch", "revocation", "cancellation-request", "settle", "writer-fenced", "effect-disposition"]);
  const quarantined = Object.values(run.lateQuarantine());
  expect(quarantined).toEqual([rec!.quarantineCommit!]);
  expect(run.fileAt(rec!.quarantineCommit!, "answer.txt")).toBe("late");
  expect(run.fileAt(rec!.quarantineCommit!, "partial.txt")).toBe("partial");
  // The assigned ref holds only the successor's verified commit; merge + cache are normal.
  expect(run.assignedTip(result.runId)).toBe(tip);
  const merge = await run.mergeService(result.runId, succOp).merge({ integrationBase: run.base, destination: "integration", commits: [tip] });
  expect(merge.merged).toBe(true);
  expect(run.pathsAt("integration")).toEqual(["answer.txt", "seed.txt"]);
  const settles = run.runRows(result.runId).filter((r) => r.kind === "settle") as Array<Record<string, unknown>>;
  expect(settles.find((s) => s["opId"] === slowOp)).toMatchObject({ sideEffect: "pending", failure: { code: "deadline-exceeded" } });
  expect(settles.find((s) => s["opId"] === slowOp)!["value"]).toBeUndefined();
  expect(settles.find((s) => s["opId"] === succOp)).toMatchObject({ sideEffect: "written", commit: tip, value: "four" });
}, 30_000);

test.if(HAVE_GIT)("witnessed-exit writer: confirmed termination proceeds to inspection immediately at the deadline", async () => {
  const { run, result, slowOp, succOp } = await runDeadline("wx", "witnessed-exit");
  expect(result.status).toBe("completed");
  expect(result.value).toEqual({ a: null, b: "four" });
  expect(run.supervisor.cancellationOf(result.runId, slowOp)).toBe("confirmed");
  const rec = run.supervisor.fencedWriterReport(result.runId).attempts.find((a) => a.opId === slowOp)!;
  expect(rec.state).toBe("reconciled");
  expect(rec.effect).toBe("denied");
  expect(rec.retired).toBe(true);
  expect(run.commitKinds(result.runId, slowOp)).toEqual(
    ["run-open", "dispatch", "revocation", "cancellation-request", "settle", "writer-fenced", "effect-disposition"]);
  expect(run.fileAt(rec.quarantineCommit!, "partial.txt")).toBe("partial");
  expect(run.driver.checkouts.get(succOp)).not.toBe(run.driver.checkouts.get(slowOp));
  const tip = run.assignedTip(result.runId);
  expect(run.pathsAt(tip)).toEqual(["answer.txt", "seed.txt"]);
}, 30_000);

test.if(HAVE_GIT)("a stop revokes a live writer under the lock; its later result is refused and never published", async () => {
  const run = makeDeadlineRun("stop", { writers: { slow: { mode: "best-effort", early: { "partial.txt": "p\n" }, late: { "answer.txt": "late\n" } } } });
  let token = "";
  let runId = "";
  const completion = run.supervisor.run({
    script: "async function run(){ const a = await agent('slow', { write: { permitted: [{ path: 'answer.txt', kinds: ['add'] }, { path: 'partial.txt', kinds: ['add'] }], checker: { id: 'check-answer', revision: 1, digest: '" +
      "sha-256:" + "0".repeat(64) + "' } } }); return a === null ? 'stopped' : a; }",
    scriptId: "stop", args: null, driverId: "writer", callerGrant: WRITER_GRANT,
    onCreated: (h) => { token = h.runCapability; runId = h.runId; },
  }, WRITER_GRANT);
  await waitFor(() => run.driver.checkouts.size > 0, "dispatch");
  const slowOp = `${runId}-call-0`;
  await run.supervisor.stop(runId, token);
  const result = await completion;
  expect(result.value).toBe("stopped");
  expect(run.commitKinds(runId, slowOp).slice(0, 5)).toEqual(["run-open", "dispatch", "revocation", "cancellation-request", "settle"]);
  expect(run.commitKinds(runId, slowOp)).not.toContain("publication");
  expect(run.assignedTip(runId)).toBe(run.base);
  const refusals = run.supervisor.fencedWriterReport(runId).lateRefusals;
  expect(refusals.length).toBeGreaterThan(0);
  expect(refusals.every((r) => r.refused)).toBe(true);
}, 30_000);
