// Journal and strict-prefix replay (spec section 9.5): zero-repeat-dispatch at a
// fault point after the first settle is durably flushed and before the second
// dispatch, a lock that makes two racing resumes resolve to one owner, the
// changed-writer/unchanged-reader case, the FULL-execution-identity match (a
// driver or worktree-base change can never reuse another execution's result, and
// a parallel race replays in recorded settlement order), and the crash-after-
// effect order where the supervisor — not the test — persists the operation-bound
// receipt before acknowledgement, so resume reconciles from DISK with no
// re-dispatch, interrupted on either side of persistence.

import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { makeHarness, workspaceWriteGrant } from "./helpers.ts";
import {
  FakeDriver,
  Journal,
  RecordingGitRunner,
  Supervisor,
  recordsOfKind,
  type FakeResponse,
  type RunRequest,
} from "../src/index.ts";
import type { JournalRecord } from "@afw/schemas";

const HOST_OS = process.platform === "win32" ? "windows" : "linux";

const TWO_STEP =
  "async function run(){ const a = await agent('one'); const b = await agent('two'); return [a,b]; }";

function journalOf(workRoot: string, runId: string): JournalRecord[] {
  return new Journal(path.join(workRoot, "runs", runId, "journal.jsonl")).readAll();
}

function baseRequest(runId?: string): RunRequest {
  return {
    script: TWO_STEP,
    scriptId: "two-step",
    args: null,
    driverId: "fake",
    callerGrant: workspaceWriteGrant(),
    ...(runId ? { runId } : {}),
  };
}

/** The checker receipt + backend handle a committed worktree effect carries. */
const WRITTEN_OP = {
  kind: "value" as const,
  value: "B",
  sideEffect: "written" as const,
  branch: "afw/x",
  commit: "deadbeef",
  checkerReceipt: { outcome: "pass", evidenceLevel: "verified", revision: 1, digest: "d1" },
  backendHandle: "handle-1",
};

describe("journal and strict-prefix replay", () => {
  test("interrupt after first settle, before second dispatch; two racing resumes; one owner; one dispatch each", async () => {
    const harness = makeHarness("replay-interrupt");
    const interrupted = await harness.supervisor.run(
      { ...baseRequest(), faultAfterSettleFlush: 1 },
      workspaceWriteGrant(),
    );
    expect(interrupted.status).toBe("interrupted");
    expect(harness.driver.dispatchCount()).toBe(1);
    const afterCrash = journalOf(harness.workRoot, interrupted.runId);
    expect(recordsOfKind(afterCrash, "dispatch").length).toBe(1);
    expect(recordsOfKind(afterCrash, "settle").length).toBe(1);

    // Two resumes race for the run lock (client-independent: reconstructed from
    // durable state, authenticated by the persisted run capability).
    const token = interrupted.capabilityToken;
    const results = await Promise.allSettled([
      harness.supervisor.resume(interrupted.runId, token, workspaceWriteGrant()),
      harness.supervisor.resume(interrupted.runId, token, workspaceWriteGrant()),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(1);
    expect(String((rejected[0] as PromiseRejectedResult).reason)).toContain("second resume cannot recover");

    const owner = (fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof harness.supervisor.run>>>).value;
    expect(owner.status).toBe("completed");
    expect(owner.value).toEqual(["fake:one", "fake:two"]);
    expect(harness.driver.dispatchCount()).toBe(2);
    const opIds = harness.driver.dispatchedOpIds();
    expect(opIds.filter((o) => o.endsWith("call-0")).length).toBe(1);
    expect(opIds.filter((o) => o.endsWith("call-1")).length).toBe(1);
  });

  test("a run lock held by a DEAD process is reclaimed on resume (recoverable after process death)", async () => {
    const harness = makeHarness("replay-stale-lock");
    const interrupted = await harness.supervisor.run(
      { ...baseRequest(), faultAfterSettleFlush: 1 },
      workspaceWriteGrant(),
    );
    // Simulate a crashed owner: a lock file naming a process that is not alive.
    const lockPath = path.join(harness.workRoot, "runs", interrupted.runId, "run.lock");
    writeFileSync(lockPath, JSON.stringify({ runId: interrupted.runId, pid: 2147483646, at: Date.now() }));
    // Resume reclaims the stale lock and completes rather than deadlocking.
    const resumed = await harness.supervisor.resume(interrupted.runId, interrupted.capabilityToken, workspaceWriteGrant());
    expect(resumed.status).toBe("completed");
    expect(resumed.value).toEqual(["fake:one", "fake:two"]);
  });

  test("stale-owner lock reclaim is ATOMIC: a contender cannot reclaim a dead lock while another holds the reclaim sentinel (review acceptance-r3 #5)", async () => {
    const harness = makeHarness("stale-lock-atomic");
    const interrupted = await harness.supervisor.run(
      { ...baseRequest(), faultAfterSettleFlush: 1 },
      workspaceWriteGrant(),
    );
    // A DEAD owner's lock is present (simulating an owner killed while holding it).
    const lockPath = path.join(harness.workRoot, "runs", interrupted.runId, "run.lock");
    writeFileSync(lockPath, JSON.stringify({ runId: interrupted.runId, pid: 2147483646, at: Date.now() }));
    // Another contender is mid-reclaim: it holds the EXCLUSIVE reclaim sentinel.
    writeFileSync(`${lockPath}.reclaim`, "held-by-another-reclaimer");
    // This resume must NOT remove the dead lock and seize ownership while the sentinel is
    // held — the reclaim is serialized, so it is refused `run-locked`. (Without the atomic
    // reclaim the old code ignores the sentinel, removes the dead lock and completes — so
    // this rejection is RED without the fix.)
    await expect(
      harness.supervisor.resume(interrupted.runId, interrupted.capabilityToken, workspaceWriteGrant()),
    ).rejects.toThrow(/second resume cannot recover/);
  });

  test("resume refuses without the run capability", async () => {
    const harness = makeHarness("replay-auth");
    const interrupted = await harness.supervisor.run(
      { ...baseRequest(), faultAfterSettleFlush: 1 },
      workspaceWriteGrant(),
    );
    await expect(
      harness.supervisor.resume(interrupted.runId, "wrong-token", workspaceWriteGrant()),
    ).rejects.toThrow(/run capability/);
  });

  test("changed writer, unchanged reader: re-runs only from the change", async () => {
    const harness = makeHarness("replay-changed");
    const first = await harness.supervisor.run(baseRequest(), workspaceWriteGrant());
    expect(harness.driver.dispatchCount()).toBe(2);
    const records = journalOf(harness.workRoot, first.runId);

    const changedScript =
      "async function run(){ const a = await agent('one'); const b = await agent('two-changed'); return [a,b]; }";
    const replay = await harness.supervisor.run(
      { ...baseRequest(`${first.runId}-r`), script: changedScript },
      workspaceWriteGrant(),
      { records },
    );
    expect(replay.value).toEqual(["fake:one", "fake:two-changed"]);
    expect(harness.driver.dispatchCount()).toBe(3);
    expect(replay.settlementOrder.length).toBe(2);
  });

  test("a driver-version change cannot reuse another execution's cached result", async () => {
    const harness = makeHarness("replay-driver");
    const first = await harness.supervisor.run(baseRequest(), workspaceWriteGrant());
    expect(harness.driver.dispatchCount()).toBe(2);
    // Tamper the recorded execution identity: a DIFFERENT driver version. The
    // current execution's driver (fake 0.0.0) no longer matches, so the cached
    // result must not be reused — every call re-dispatches.
    const records = journalOf(harness.workRoot, first.runId).map((r) =>
      r.kind === "dispatch" ? ({ ...r, driverVersion: "9.9.9" } as JournalRecord) : r,
    );
    const replay = await harness.supervisor.run(
      { ...baseRequest(`${first.runId}-dv`) },
      workspaceWriteGrant(),
      { records },
    );
    expect(replay.value).toEqual(["fake:one", "fake:two"]);
    // Both calls diverged and re-dispatched (2 more dispatches): nothing cached.
    expect(harness.driver.dispatchCount()).toBe(4);
    expect(recordsOfKind(journalOf(harness.workRoot, replay.runId), "dispatch").length).toBe(2);
  });

  test("a worktree-base change cannot reuse another execution's cached result", async () => {
    const harness = makeHarness("replay-base");
    const first = await harness.supervisor.run(baseRequest(), workspaceWriteGrant());
    expect(harness.driver.dispatchCount()).toBe(2);
    // Tamper the recorded worktree base: a result cut from a different base is a
    // different execution and must not be reused.
    const records = journalOf(harness.workRoot, first.runId).map((r) =>
      r.kind === "dispatch"
        ? ({ ...r, worktree: { ...r.worktree, baseCommit: "f".repeat(40) } } as JournalRecord)
        : r,
    );
    const replay = await harness.supervisor.run(
      { ...baseRequest(`${first.runId}-wb`) },
      workspaceWriteGrant(),
      { records },
    );
    expect(replay.value).toEqual(["fake:one", "fake:two"]);
    expect(harness.driver.dispatchCount()).toBe(4);
  });

  test("a parallel race replays in recorded settlement order (not call order)", async () => {
    const RACE = `
      async function run(){
        let firstSettled = null;
        const mark = (name) => agent(name).then((v) => { if (firstSettled === null) firstSettled = name; return v; });
        const results = await parallel([() => mark('a'), () => mark('b')]);
        return { firstSettled: firstSettled, results: results };
      }`;
    const harness = makeHarness("replay-race", {
      responses: {
        a: { kind: "value", value: "A", delayMs: 30 },
        b: { kind: "value", value: "B", delayMs: 2 },
      },
    });
    const first = await harness.supervisor.run(
      { script: RACE, scriptId: "race", args: null, driverId: "fake", callerGrant: workspaceWriteGrant() },
      workspaceWriteGrant(),
    );
    // b (fastest) settled first on the live run, so it continues the race.
    expect((first.value as { firstSettled: string }).firstSettled).toBe("b");
    const records = journalOf(harness.workRoot, first.runId);

    const replay = await harness.supervisor.run(
      { script: RACE, scriptId: "race", args: null, driverId: "fake", callerGrant: workspaceWriteGrant(), runId: `${first.runId}-replay` },
      workspaceWriteGrant(),
      { records },
    );
    // Zero new dispatch, and the SAME continuation: cached results are released in
    // recorded settlement order, so the race resolves identically (b first).
    expect(recordsOfKind(journalOf(harness.workRoot, replay.runId), "dispatch").length).toBe(0);
    expect((replay.value as { firstSettled: string }).firstSettled).toBe("b");
    expect(replay.value).toEqual(first.value);
  });

  test("crash-after-effect, AFTER receipt persistence: reconcile-as-done from DISK, no re-dispatch", async () => {
    const harness = makeHarness("replay-done", {
      responses: { one: { kind: "value", value: "A" }, two: { ...WRITTEN_OP } },
    });
    // The supervisor commits + verifies + fsyncs the operation-bound receipt
    // BEFORE acknowledging; we crash AFTER that fsync, before the settle flush.
    const interrupted = await harness.supervisor.run(
      { ...baseRequest(), faultOnEffect: { callIdentity: "call-1", when: "after-receipt" } },
      workspaceWriteGrant(),
    );
    expect(interrupted.status).toBe("interrupted");
    const dispatchedBefore = harness.driver.dispatchCount();
    // op2 was dispatched but never settled (its settle flush never happened).
    const crashed = journalOf(harness.workRoot, interrupted.runId);
    expect(recordsOfKind(crashed, "dispatch").length).toBe(2);
    expect(recordsOfKind(crashed, "settle").length).toBe(1); // only op1

    // Resume reconciles op2 from the on-disk receipt the SUPERVISOR persisted —
    // the test supplies no receipt.
    const replay = await harness.supervisor.resume(
      interrupted.runId,
      interrupted.capabilityToken,
      workspaceWriteGrant(),
    );
    expect(replay.status).toBe("completed");
    expect(replay.value).toEqual(["A", "B"]);
    expect(harness.driver.dispatchCount()).toBe(dispatchedBefore); // no re-dispatch
    const reconciles = recordsOfKind(journalOf(harness.workRoot, replay.runId), "reconcile");
    expect(reconciles.length).toBe(1);
    expect(reconciles[0]!.resolution).toBe("done");
  });

  test("a SECOND resume of the same effect journal re-dispatches NOTHING (zero dispatch BOTH times, original value BOTH times) — review runtime-r3 #4", async () => {
    const harness = makeHarness("replay-double", {
      responses: { one: { kind: "value", value: "A" }, two: { ...WRITTEN_OP } },
    });
    const interrupted = await harness.supervisor.run(
      { ...baseRequest(), faultOnEffect: { callIdentity: "call-1", when: "after-receipt" } },
      workspaceWriteGrant(),
    );
    expect(interrupted.status).toBe("interrupted");

    // Two FRESH supervisors over the same work root, resumed in sequence (as two later
    // `afw resume` processes would be). They share ONE resume-dispatch counter, which
    // must stay at ZERO across BOTH resumes.
    const resumeCounter = path.join(harness.workRoot, "resume-counter.log");
    const resumeResponses: Record<string, FakeResponse> = {
      one: { kind: "value", value: "A" },
      two: { ...WRITTEN_OP },
    };
    const freshResumer = (): { supervisor: Supervisor; driver: FakeDriver } => {
      const driver = new FakeDriver({ counterPath: resumeCounter, responses: resumeResponses });
      const supervisor = new Supervisor({
        workRoot: harness.workRoot,
        drivers: { fake: driver },
        gitRunner: new RecordingGitRunner("c".repeat(40)),
        hostOS: HOST_OS,
      });
      return { supervisor, driver };
    };

    const first = freshResumer();
    const firstResult = await first.supervisor.resume(
      interrupted.runId,
      interrupted.capabilityToken,
      workspaceWriteGrant(),
    );
    expect(firstResult.status).toBe("completed");
    expect(firstResult.value).toEqual(["A", "B"]);
    expect(first.driver.dispatchCount()).toBe(0); // first resume: zero re-dispatch

    // The SECOND resume (a fresh supervisor) reads the prior resume's reconcile(done)
    // record and MUST rebuild the cached value from the durable receipt — never
    // re-dispatch the committed effect. Without the fix the op would miss the cache and
    // re-dispatch, so this assertion is RED without it.
    const second = freshResumer();
    const secondResult = await second.supervisor.resume(
      interrupted.runId,
      interrupted.capabilityToken,
      workspaceWriteGrant(),
    );
    expect(secondResult.status).toBe("completed");
    expect(secondResult.value).toEqual(["A", "B"]); // original value on the SECOND resume too
    expect(second.driver.dispatchCount()).toBe(0); // second resume: zero re-dispatch (BOTH times)
  });

  test("a present-but-MISMATCHED durable receipt BLOCKS with zero re-dispatch (bindings are verified, not merely present)", async () => {
    const harness = makeHarness("replay-mismatch", {
      responses: { one: { kind: "value", value: "A" }, two: { ...WRITTEN_OP } },
    });
    // Crash AFTER the receipt fsync so a durable, well-formed receipt exists on disk.
    const interrupted = await harness.supervisor.run(
      { ...baseRequest(), faultOnEffect: { callIdentity: "call-1", when: "after-receipt" } },
      workspaceWriteGrant(),
    );
    expect(interrupted.status).toBe("interrupted");
    const dispatchedBefore = harness.driver.dispatchCount();

    // Tamper the durable on-disk receipt so its OPERATION ID no longer matches the
    // operation it would reconcile — a present-but-mismatched receipt. (A supervisor
    // that only checked field presence would still reconcile it as done; the binding
    // verification must reject it. This assertion is RED without the fix.)
    const receiptPath = path.join(
      harness.workRoot,
      "runs",
      interrupted.runId,
      "receipts",
      `${interrupted.runId}-call-1.json`,
    );
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8")) as Record<string, unknown>;
    receipt["opId"] = `${interrupted.runId}-call-999`; // bind to a DIFFERENT operation
    writeFileSync(receiptPath, JSON.stringify(receipt));

    const replay = await harness.supervisor.resume(
      interrupted.runId,
      interrupted.capabilityToken,
      workspaceWriteGrant(),
    );
    // The mismatched receipt does NOT reconcile as done: the op is left BLOCKED and
    // the side-effecting op is never re-dispatched (which could double the commit).
    expect(replay.status).toBe("blocked");
    expect(replay.blockedOps).toContain(`${interrupted.runId}-call-1`);
    expect(harness.driver.dispatchCount()).toBe(dispatchedBefore);
    const reconciles = recordsOfKind(journalOf(harness.workRoot, replay.runId), "reconcile");
    expect(reconciles.length).toBe(1);
    expect(reconciles[0]!.resolution).toBe("blocked");
  });

  test("crash-after-effect, BEFORE receipt persistence: left blocked, never re-dispatched", async () => {
    const harness = makeHarness("replay-blocked", {
      responses: { one: { kind: "value", value: "A" }, two: { ...WRITTEN_OP } },
    });
    const interrupted = await harness.supervisor.run(
      { ...baseRequest(), faultOnEffect: { callIdentity: "call-1", when: "before-receipt" } },
      workspaceWriteGrant(),
    );
    expect(interrupted.status).toBe("interrupted");
    const dispatchedBefore = harness.driver.dispatchCount();

    const replay = await harness.supervisor.resume(
      interrupted.runId,
      interrupted.capabilityToken,
      workspaceWriteGrant(),
    );
    expect(replay.status).toBe("blocked");
    expect(replay.blockedOps).toContain(`${interrupted.runId}-call-1`);
    expect(harness.driver.dispatchCount()).toBe(dispatchedBefore); // never re-dispatched
    const reconciles = recordsOfKind(journalOf(harness.workRoot, replay.runId), "reconcile");
    expect(reconciles.length).toBe(1);
    expect(reconciles[0]!.resolution).toBe("blocked");
  });
});
