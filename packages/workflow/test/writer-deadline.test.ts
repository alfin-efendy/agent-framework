// Integration proof for the fenced-writer deadline/stop lifecycle (spec 4.3, 6.6,
// 7.3 step 2; GATE-1 row F29) driven through the REAL supervisor timeout path: a
// timed-out writer is revoked under its commit-journal lock, its late result/commit
// request is refused, its effect stays pending until an independent fence witness, its
// late diff is quarantined and its checkout retired, and a waiting writer gets a fresh
// checkout whose verified commit publishes, merges and caches normally.

import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { SpawnGitRunner, writeOptions, writeScript } from "../../../tests/fixtures/git-double/writer-run.ts";
import { Journal } from "../src/journal/journal.ts";
import { tryAcquireRunLock } from "../src/supervisor/run-lock.ts";
import {
  HAVE_GIT,
  WRITER_GRANT,
  StubChecker,
  passResult,
  deadlineScript,
  makeDeadlineRun,
  type DeadlineWriterBehavior,
} from "../../../tests/fixtures/git-double/writer-deadline-run.ts";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_60_S = 60_000;
const BUDGET_90_S = 90_000;
const BUDGET_300_S = 300_000;

const SCOPE = [{ path: "answer.txt", kinds: ["add"] }, { path: "partial.txt", kinds: ["add"] }];

// Plain: 7254 / 6959 / 6763 ms on Windows, 528 ms on WSL2; spawns processes.
test.if(HAVE_GIT)("concurrent writers with overlapping scopes capture and merge only their own files", async () => {
  const run = makeDeadlineRun("parallel-private", { writers: {
    first: { mode: "settle", early: { "answer.txt": "first\n" }, value: "first" },
    second: { mode: "settle", early: { "partial.txt": "second\n" }, value: "second" },
  } });
  const dispatch = run.driver.dispatch.bind(run.driver);
  let arrived = 0;
  const both = Promise.withResolvers<void>();
  run.driver.dispatch = async (request) => {
    const result = await dispatch(request);
    if (++arrived === 2) both.resolve();
    await both.promise;
    return result;
  };
  const options = writeOptions(SCOPE);
  const result = await run.supervisor.run({
    script: `async function run(){ return await parallel([() => agent('first', ${options}), () => agent('second', ${options})]); }`,
    scriptId: "parallel-private", args: null, driverId: "writer", callerGrant: WRITER_GRANT,
  }, WRITER_GRANT);
  const [first, second] = [0, 1].map((index) => `${result.runId}-call-${index}`);
  expect(run.driver.checkouts.get(first!)).not.toBe(run.driver.checkouts.get(second!));
  expect(result.value).toEqual(["first", "second"]);
  const publication = (id: string) => run.commitRows(result.runId, id).find((row) => row.kind === "publication")!;
  const left = publication(first!);
  const right = publication(second!);
  expect(left.branch).not.toBe(right.branch);
  expect(run.pathsAt(left.candidateId)).toEqual(["answer.txt", "seed.txt"]);
  expect(run.pathsAt(right.candidateId)).toEqual(["partial.txt", "seed.txt"]);
  expect(existsSync(run.driver.checkouts.get(first!)!)).toBe(false);
  expect(existsSync(run.driver.checkouts.get(second!)!)).toBe(false);
  const verified = run.supervisor.verifiedMergeSet(result.runId, result.capabilityToken);
  expect(verified.commits.toSorted()).toEqual([left.candidateId, right.candidateId].sort());
  for (const [opId, row, file] of [[first!, left, "answer.txt"], [second!, right, "partial.txt"]] as const) {
    const merged = await run.mergeService(result.runId, opId).merge({ integrationBase: run.base,
      destination: `integration-${opId}`, commits: [row.candidateId] });
    expect(merged.merged).toBe(true);
    expect(run.pathsAt(`integration-${opId}`)).toEqual([file, "seed.txt"]);
  }
}, BUDGET_90_S);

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

// Plain: 1632 / 1447 / 1368 ms on Windows, 282 ms on WSL2; spawns processes, waits on a timer.
test.if(HAVE_GIT)("restart preserves a clean pending writer until a witness permits inspection", async () => {
  const run = makeDeadlineRun("pending-restart", { writers: { slow: { mode: "best-effort" } } });
  const options = writeOptions(SCOPE);
  const first = await run.supervisor.run({
    script: `async function run(){ return await agent('slow', { ...${options}, timeoutMs: 120 }); }`,
    scriptId: "pending-restart", args: null, driverId: "writer", callerGrant: WRITER_GRANT,
  }, WRITER_GRANT);
  const opId = `${first.runId}-call-0`;
  const checkout = run.driver.checkouts.get(opId)!;
  expect(existsSync(checkout)).toBe(true);
  const fresh = run.freshSupervisor();
  const resumed = await fresh.resume(first.runId, first.capabilityToken, WRITER_GRANT);
  expect(resumed.status).toBe("completed");
  expect(resumed.value).toBeNull();
  expect(fresh.fencedWriterReport(first.runId).attempts).toMatchObject([{ opId, checkout, state: "pending" }]);
  expect(existsSync(checkout)).toBe(true);
  await waitFor(() => run.driver.lateSubmitted.includes(opId), "late result");
  run.driver.exit(opId);
  const [inspection] = await fresh.reconcileFencedWriters(first.runId, first.capabilityToken);
  expect(inspection).toMatchObject({ opId, effect: "none", retired: true });
  expect(existsSync(checkout)).toBe(false);
}, 30_000);

// Plain: 5656 / 5357 / 5200 ms on Windows, 519 ms on WSL2; spawns processes, waits on a timer.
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
  const tip = run.assignedTip(result.runId, succOp);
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
  expect(run.assignedTip(result.runId, succOp)).toBe(tip);
  const merge = await run.mergeService(result.runId, succOp).merge({ integrationBase: run.base, destination: "integration", commits: [tip] });
  expect(merge.merged).toBe(true);
  expect(run.pathsAt("integration")).toEqual(["answer.txt", "seed.txt"]);
  const settles = run.runRows(result.runId).filter((r) => r.kind === "settle") as Array<Record<string, unknown>>;
  expect(settles.find((s) => s["opId"] === slowOp)).toMatchObject({ sideEffect: "pending", failure: { code: "deadline-exceeded" } });
  expect(settles.find((s) => s["opId"] === slowOp)!["value"]).toBeUndefined();
  expect(settles.find((s) => s["opId"] === succOp)).toMatchObject({ sideEffect: "written", commit: tip, value: "four" });
  const resumed = await run.freshSupervisor().resume(result.runId, token, WRITER_GRANT);
  expect(resumed.status).toBe("completed");
  expect(resumed.value).toEqual({ a: null, b: "four" });
  expect(run.driver.checkouts.size).toBe(2);
}, BUDGET_60_S);

// Plain: 3616 / 3762 / 3745 ms on Windows, 396 ms on WSL2; spawns processes, waits on a timer.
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
  const tip = run.assignedTip(result.runId, succOp);
  expect(run.pathsAt(tip)).toEqual(["answer.txt", "seed.txt"]);
}, BUDGET_60_S);

// Plain: 1950 / 2158 / 1923 ms on Windows, 324 ms on WSL2; spawns processes, waits on a timer.
test.if(HAVE_GIT)("late inspection refuses a credential marker before writing a Git object", async () => {
  const marker = ["fixture", "private", "marker"].join("-");
  const bytes = marker + "\n";
  const run = makeDeadlineRun("late-admission", { credentialSeeds: [marker], writers: {
    slow: { mode: "best-effort", late: { "answer.txt": bytes } },
  } });
  const result = await run.supervisor.run({
    script: deadlineScript("slow", 120, "successor", SCOPE, SCOPE),
    scriptId: "late-admission", args: null, driverId: "writer", callerGrant: WRITER_GRANT,
  }, WRITER_GRANT);
  const opId = `${result.runId}-call-0`;
  await waitFor(() => run.driver.lateSubmitted.includes(opId), "late result");
  run.driver.exit(opId);
  const [disposition] = await run.supervisor.reconcileFencedWriters(result.runId, result.capabilityToken);
  expect(disposition?.effect).toBe("denied");
  expect(run.lateQuarantine()).toEqual({});
  const oid = createHash("sha1").update(`blob ${Buffer.byteLength(bytes)}\0`).update(bytes).digest("hex");
  expect(spawnSync("git", ["cat-file", "-e", oid], { cwd: run.repo }).status).not.toBe(0);
}, 30_000);

// Plain: 1056 / 961 / 827 ms on Windows, 129 ms on WSL2; spawns processes.
test.if(HAVE_GIT)("a stop revokes a live writer under the lock; its later result is refused and never published", async () => {
  const run = makeDeadlineRun("stop", { writers: { slow: { mode: "best-effort", early: { "partial.txt": "p\n" }, late: { "answer.txt": "late\n" } } } });
  let token = "";
  let runId = "";
  const completion = run.supervisor.run({
    script: `async function run(){ const a = await agent('slow', ${writeOptions(SCOPE)}); return a === null ? 'stopped' : a; }`,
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

// Plain: 1008 / 876 / 769 ms on Windows, 85 ms on WSL2; spawns processes.
test.if(HAVE_GIT)("stop crossing checkout preparation prevents writer dispatch", async () => {
  const entered = Promise.withResolvers<void>();
  const resumePrep = Promise.withResolvers<void>();
  const git = new SpawnGitRunner();
  const execute = git.run.bind(git);
  git.run = async (args, cwd) => {
    if (args[0] === "worktree" && args[1] === "add" && args[3]?.includes("/writer-")) {
      entered.resolve();
      await resumePrep.promise;
    }
    return execute(args, cwd);
  };
  const run = makeDeadlineRun("stop-during-prep", { gitRunner: git, writers: {} });
  const created = Promise.withResolvers<{ runId: string; runCapability: string }>();
  const completion = run.supervisor.run({ script: writeScript("prepare", SCOPE), scriptId: "stop-prep", args: null,
    driverId: "writer", callerGrant: WRITER_GRANT, onCreated: created.resolve }, WRITER_GRANT);
  const { runId, runCapability } = await created.promise;
  await Promise.race([entered.promise, completion]);
  await run.supervisor.stop(runId, runCapability);
  resumePrep.resolve();
  await completion;
  expect(run.driver.checkouts.size).toBe(0);
  expect(run.runRows(runId).some((row) => row.kind === "dispatch")).toBe(false);
}, 30_000);

// Plain: 3303 / 3369 / 3224 ms on Windows, 2246 ms on WSL2; spawns processes.
test.if(HAVE_GIT)("stop surfaces failure to acquire the commit journal lock", async () => {
  const run = makeDeadlineRun("stop-locked", { writers: { hold: { mode: "best-effort" } } });
  const created = Promise.withResolvers<{ runId: string; runCapability: string }>();
  const completion = run.supervisor.run({ script: writeScript("hold", SCOPE), scriptId: "stop-locked", args: null,
    driverId: "writer", callerGrant: WRITER_GRANT, onCreated: created.resolve }, WRITER_GRANT);
  const { runId, runCapability } = await created.promise;
  const opId = `${runId}-call-0`;
  await waitFor(() => run.driver.checkouts.has(opId), "holding writer");
  const release = tryAcquireRunLock(path.join(run.workRoot, "runs", runId, "commits", opId))!;
  try {
    await expect(run.supervisor.stop(runId, runCapability)).rejects.toThrow("live owner");
    expect(run.driver.cancelled).toEqual([]);
  } finally {
    release();
    await run.supervisor.stop(runId, runCapability);
    await completion;
  }
}, BUDGET_60_S);

// Plain: 3761 / 3611 / 2988 ms on Windows, 223 ms on WSL2; spawns processes.
test.if(HAVE_GIT)("stop reconciles an applied CAS before revoking the attempt", async () => {
  const run = makeDeadlineRun("stop-before-publication", { writers: { write: { mode: "settle", early: { "answer.txt": "four\n" } } } });
  const applied = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const original = Journal.prototype.publish;
  let cut = false;
  const spy = spyOn(Journal.prototype, "publish").mockImplementation(async function (this: Journal, receipt) {
    if (cut) return original.call(this, receipt);
    cut = true;
    const result = spawnSync("git", ["update-ref", `refs/heads/${receipt.branch}`, receipt.candidateId, receipt.expectedBase], { cwd: run.repo });
    if (result.status !== 0) throw new Error("Could not stage the publication crash cut");
    applied.resolve();
    await finish.promise;
    return { published: false, reason: "publication append interrupted" };
  });
  try {
    const created = Promise.withResolvers<{ runId: string; runCapability: string }>();
    const completion = run.supervisor.run({ script: writeScript("write", SCOPE), scriptId: "stop-before-publication", args: null,
      driverId: "writer", callerGrant: WRITER_GRANT, onCreated: created.resolve }, WRITER_GRANT);
    const { runId, runCapability } = await created.promise;
    await Promise.race([applied.promise, completion]);
    try {
      await run.supervisor.stop(runId, runCapability);
    } finally {
      finish.resolve();
    }
    expect((await completion).value).toBe("four");
    const kinds = run.commitKinds(runId, `${runId}-call-0`);
    expect(kinds.filter((kind) => kind === "publication")).toHaveLength(1);
    expect(kinds).not.toContain("revocation");
  } finally {
    spy.mockRestore();
  }
}, BUDGET_60_S);

// The writer's own deadline in the next test. The test proves what happens when the
// deadline passes WHILE the checker runs, so the checker must be entered before it passes;
// the checker and the cancellation are then held by the test until the end. A capture after
// the deadline is refused, so the work between binding the assignment and entering the
// checker (dispatch, capture, the whole-diff scope check) must finish inside the deadline.
// Alone, beside a second full `bun test packages` and beside it plus 16 CPU-bound
// processes it took 1.0 to 1.5, 1.4 to 1.7 and 2.8 to 7.8 s on Windows and 0.06 to 0.10,
// 0.07 to 0.15 and 0.17 to 0.25 s on WSL2; the former 1 800 ms deadline passed before the
// checker in all three of the first heaviest Windows runs. The deadline is more than three
// times the slowest; how the product handles it is unchanged.
const CHECKER_DEADLINE_MS = 25_000;
// The work before binding, the deadline itself and the revocation after it: the whole test
// took 27.7 to 27.8, 27.7 to 28.3 and 29.5 to 30.7 s on Windows and 25.3 to 25.5, 25.8 to
// 26.0 and 25.9 to 26.3 s on WSL2 under the same loads; with a 15 s deadline on a busier
// Windows host it took up to 28.9 s, 13.9 s of it outside the deadline.
const CHECKER_DEADLINE_TEST_MS = CHECKER_DEADLINE_MS + 95_000;

// Plain: 27093 / 27133 / 27099 ms on Windows, 25186 ms on WSL2; spawns processes, waits on a timer.
test.if(HAVE_GIT)("the writer deadline covers checker work and returns before cancellation completes", async () => {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<ReturnType<typeof passResult>>();
  const checker = new StubChecker(async () => { entered.resolve(); return finish.promise; });
  const run = makeDeadlineRun("deadline-checker", { checker, writers: { write: { mode: "settle", early: { "answer.txt": "four\n" } } } });
  const cancelled = Promise.withResolvers<void>();
  run.driver.cancel = async (opId) => { await cancelled.promise; return { opId, cancelled: "confirmed" }; };
  const completion = run.supervisor.run({
    script: `async function run(){ return await agent('write', {...${writeOptions(SCOPE)}, timeoutMs: ${CHECKER_DEADLINE_MS}}); }`,
    scriptId: "deadline-checker", args: null, driverId: "writer", callerGrant: WRITER_GRANT,
  }, WRITER_GRANT);
  try {
    expect(await Promise.race([entered.promise.then(() => "checker"), completion.then(() => "completed")])).toBe("checker");
    const result = await completion;
    const opId = `${result.runId}-call-0`;
    expect(result.value).toBeNull();
    expect(run.supervisor.cancellationOf(result.runId, opId)).toBe("requested");
    expect(run.commitKinds(result.runId, opId)).not.toContain("publication");
    expect(run.assignedTip(result.runId)).toBe(run.base);
  } finally {
    finish.resolve(passResult({ checked: true }));
    cancelled.resolve();
  }
}, BUDGET_300_S);
