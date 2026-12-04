// Journal and strict-prefix replay (spec section 9.5): zero-repeat-dispatch at a
// fault point after the first settle is durably flushed and before the second
// dispatch, a lock that makes two racing resumes resolve to one owner, the
// changed-writer/unchanged-reader case, the FULL-execution-identity match (a
// driver or worktree-base change can never reuse another execution's result, and
// a parallel race replays in recorded settlement order), and the crash-after-
// effect order where the supervisor — not the test — persists the operation-bound
// receipt before acknowledgement, so resume reconciles from DISK with no
// re-dispatch, interrupted on either side of persistence.

import { FakeDriver, type FakeResponse } from "../src/drivers/fake.ts";
import { RecordingGitRunner } from "./support/git-runner.ts";
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { makeHarness, workspaceWriteGrant, effectHarness, writtenResponse, loadCheckedBlob } from "./helpers.ts";
import {
  Journal,
  Supervisor,
  recordsOfKind,
  type RunRequest,
} from "../src/index.ts";
import type { JournalRecord } from "@afw/schemas";
import { MemoryAdmissionStore, RunTopology, standaloneLedger } from "../src/budget/index.ts";
import {
  logicalCallIdentity, childPath, effectIdentity, assignGroupPositions, orderBySequence,
} from "../src/journal/identities.ts";
import {
  planReplay, budgetObservationsInOrder, replayBudget, recoverWrittenEffect,
  type CurrentCall,
} from "../src/journal/replay.ts";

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

describe("journal and strict-prefix replay", () => {
  test("recovery before the first dispatch reopens the branch cut by the origin", async () => {
    const harness = makeHarness("before-dispatch");
    const first = await harness.supervisor.run({ ...baseRequest(), faultAfterSettleFlush: 0 }, workspaceWriteGrant());
    expect(first.status).toBe("interrupted");
    expect(harness.driver.dispatchCount()).toBe(0);
    const fresh = new Supervisor({ workRoot: harness.workRoot, drivers: { fake: harness.driver }, gitRunner: harness.gitRunner });
    const second = await fresh.resume(first.runId, first.capabilityToken, workspaceWriteGrant());
    expect(second.value).toEqual(["fake:one", "fake:two"]);
    expect(harness.gitRunner.calls.filter(args => args.includes("-b"))).toHaveLength(1);
  });

  test("a caught rejection for an unverified written effect fails the durable run", async () => {
    const harness = makeHarness("caught-effect", {
      responses: { two: { kind: "value", value: "B", sideEffect: "written" } },
    });
    const runId = "run-caught";
    const run = harness.supervisor.run({
      ...baseRequest(runId),
      script: "async function run(){ try { await agent('two'); } catch {} return 'finished'; }",
    }, workspaceWriteGrant());
    await expect(run).rejects.toMatchObject({ envelope: { code: "effect-unverified" } });
    const dir = path.join(harness.workRoot, "runs", runId);
    expect(JSON.parse(readFileSync(path.join(dir, "report.json"), "utf8")).status).toBe("failed");
    expect(recordsOfKind(journalOf(harness.workRoot, runId), "settle")).toBeEmpty();
  });

  async function reconcile(label: string, script = TWO_STEP) {
    const harness = effectHarness(label);
    const interrupted = await harness.supervisor.run({
      ...baseRequest(), script, faultOnEffect: { callIdentity: "call-1", when: "after-receipt" },
    }, workspaceWriteGrant());
    expect(interrupted.status).toBe("interrupted");
    const resume = (supervisor = harness.supervisor) =>
      supervisor.resume(interrupted.runId, interrupted.capabilityToken, workspaceWriteGrant());
    const first = await resume();
    expect(first.status).toBe("completed");
    return { harness, resume, first };
  }

  test("a driver upgrade blocks same-run replay of a reconciled effect before dispatch", async () => {
    const { harness, resume } = await reconcile("driver-upgrade");
    const driver = new FakeDriver({ counterPath: path.join(harness.workRoot, "upgraded-counter.log") });
    const upgraded = new Supervisor({ workRoot: harness.workRoot, gitRunner: harness.gitRunner,
      drivers: { fake: { ...driver, id: driver.id, version: "1.0.0", capability: driver.capability.bind(driver),
        dispatch: driver.dispatch.bind(driver), cancel: driver.cancel.bind(driver) } } });
    expect((await resume(upgraded)).status).toBe("blocked");
    expect(driver.dispatchCount()).toBe(0);
  });

  test("a later edit to the incoming receipt cannot change the first reconciled value", async () => {
    const { harness, resume, first } = await reconcile("immutable-value");
    const incoming = path.join(harness.workRoot, "runs", first.runId, "receipts", first.runId + "-call-1.json");
    const receipt = JSON.parse(readFileSync(incoming, "utf8"));
    writeFileSync(incoming, JSON.stringify({ ...receipt, value: "replacement" }));
    const count = harness.driver.dispatchCount();
    expect((await resume()).value).toEqual(["A", "B"]);
    expect(harness.driver.dispatchCount()).toBe(count);
  });

  test("a dependent call after reconciliation replays in the same order", async () => {
    const { harness, resume, first } = await reconcile("dependent",
      "async function run(){ const a = await agent('one'); const b = await agent('two'); return [a,b,await agent(b)]; }");
    expect(first.value).toEqual(["A", "B", "fake:B"]);
    const count = harness.driver.dispatchCount();
    const second = await resume();
    expect(second.value).toEqual(first.value);
    expect(second.settlementOrder).toEqual(first.settlementOrder);
    expect(harness.driver.dispatchCount()).toBe(count);
  });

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
    // Tamper the recorded execution identity: a DIFFERENT driver version, reflected
    // in the recorded grant-bound input digest (spec 6.1) the way a result cut under
    // driver 9.9.9 would record it. The current execution's driver (fake 0.0.0) no
    // longer matches that recorded identity, so the cached result must not be reused —
    // every call re-dispatches.
    const records = journalOf(harness.workRoot, first.runId).map((r) =>
      r.kind === "dispatch"
        ? ({ ...r, driverVersion: "9.9.9", inputDigest: "9".repeat(64) } as JournalRecord)
        : r,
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
    // different execution and must not be reused. The recorded grant-bound input
    // digest (spec 6.1) binds the base, so a record cut from a different base records
    // a different identity the current execution cannot match.
    const records = journalOf(harness.workRoot, first.runId).map((r) =>
      r.kind === "dispatch"
        ? ({ ...r, worktree: { ...r.worktree, baseCommit: "f".repeat(40) }, inputDigest: "e".repeat(64) } as JournalRecord)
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

  // Above the race hold's own 10 s limit (RACE_HOLD_LIMIT_MS), and at least ten times every plain duration measured.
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
        a: { kind: "value", value: "A" },
        b: { kind: "value", value: "B" },
      },
    });
    // a is held at the driver until the journal has recorded b's settlement, so b settles first
    // by construction rather than by a 2 ms delay beating a 30 ms one across the journal writes
    // between the two dispatches. The hold is released at its own limit if b never settles.
    const RACE_HOLD_LIMIT_MS = 10_000;
    let bOp: string | undefined;
    const dispatch = harness.driver.dispatch.bind(harness.driver);
    harness.driver.dispatch = async (req, ...rest) => {
      if (req.prompt === "b") bOp = req.opId;
      if (req.prompt === "a") {
        const until = Date.now() + RACE_HOLD_LIMIT_MS;
        const bSettled = () => {
          try { return journalOf(harness.workRoot, req.runId).some((row) => row.kind === "settle" && row.opId === bOp); } catch { return false; }
        };
        while (!bSettled() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return dispatch(req, ...rest);
    };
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
  }, 30_000);

  test("crash-after-effect, AFTER receipt persistence: reconcile-as-done from DISK, no re-dispatch", async () => {
    const harness = effectHarness("replay-done");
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
    const harness = effectHarness("replay-double");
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
      two: writtenResponse,
    };
    const freshResumer = (): { supervisor: Supervisor; driver: FakeDriver } => {
      const driver = new FakeDriver({ counterPath: resumeCounter, responses: resumeResponses });
      const supervisor = new Supervisor({
        workRoot: harness.workRoot,
        drivers: { fake: driver },
        gitRunner: loadCheckedBlob(new RecordingGitRunner("c".repeat(40))),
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
    const harness = effectHarness("replay-mismatch");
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
    const harness = effectHarness("replay-blocked");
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

// The standalone logical-identity and strict-prefix replay engine (spec section
// 6.1), exercised as pure functions over hand-built tagged journals — no git, no
// supervisor, so the reuse plan and the F41 crash-recovery decision are
// deterministic and offline.

describe("logical identities (section 6.1)", () => {
  test("a call identity is deterministic and distinguishes positions, groups and occurrences", () => {
    const a = logicalCallIdentity({ parentPath: "root", callSite: "0", occurrence: 0 });
    expect(logicalCallIdentity({ parentPath: "root", callSite: "0", occurrence: 0 })).toBe(a);
    expect(logicalCallIdentity({ parentPath: "root", callSite: "1", occurrence: 0 })).not.toBe(a);
    expect(logicalCallIdentity({ parentPath: "root", callSite: "0", occurrence: 1 })).not.toBe(a);
    const grouped = logicalCallIdentity({ parentPath: "root", callSite: "0", group: { kind: "parallel", index: 2 }, occurrence: 0 });
    expect(grouped).not.toBe(a);
    const pipeline = logicalCallIdentity({ parentPath: "root", callSite: "0", group: { kind: "pipeline", index: 1, stage: 3 }, occurrence: 0 });
    expect(pipeline).toContain("pipeline:1:3");
  });

  test("a one-level child descent and the effect identity bind their position and generation", () => {
    const parent = effectIdentity("run-1", { parentPath: "root", callSite: "0", occurrence: 0 }, 0);
    const descent = childPath(parent, "0", 0);
    const childId = logicalCallIdentity({ parentPath: descent, callSite: "0", occurrence: 0 });
    expect(childId.startsWith("child-")).toBe(true);
    // The descent is deterministic for the same parent, site and occurrence.
    expect(childPath(parent, "0", 0)).toBe(descent);
    expect(childPath(parent, "0", 1)).not.toBe(descent);
    // A new authorization (a distinct generation) yields a distinct effect identity.
    const gen0 = effectIdentity("run-1", { parentPath: "root", callSite: "0", occurrence: 0 }, 0);
    const gen1 = effectIdentity("run-1", { parentPath: "root", callSite: "0", occurrence: 0 }, 1);
    expect(gen0).not.toBe(gen1);
  });

  test("group positions are assigned in input order and a sequence rejects duplicate orders", () => {
    expect(assignGroupPositions(3)).toEqual([0, 1, 2]);
    expect(orderBySequence([{ callIdentity: "b", order: 1 }, { callIdentity: "a", order: 0 }]).map(e => e.callIdentity)).toEqual(["a", "b"]);
    expect(() => orderBySequence([{ callIdentity: "a", order: 0 }, { callIdentity: "b", order: 0 }])).toThrow(/duplicate/);
  });

  test("a bad segment or occurrence is rejected", () => {
    expect(() => logicalCallIdentity({ parentPath: "root", callSite: "a/b", occurrence: 0 })).toThrow();
    expect(() => logicalCallIdentity({ parentPath: "root", callSite: "0", occurrence: -1 })).toThrow();
  });
});

const DIGEST_A = "sha-256:" + "a".repeat(64);
const DIGEST_B = "sha-256:" + "b".repeat(64);
const COMMIT = (c: string) => c.repeat(40);

function dispatchRow(opts: {
  call: string; inputDigest: string; order: number; base?: string; driverVersion?: string; writer?: boolean;
}): JournalRecord {
  const opId = `op-${opts.call}`;
  return {
    kind: "dispatch", format: "afw-journal/phase-1", runId: "run-x", opId, attemptId: `at-${opts.call}`,
    callIdentity: opts.call, effectIdentity: `eff-${opts.call}`, driver: "fake", driverVersion: opts.driverVersion ?? "1",
    route: "local", model: "m", effort: "low", prompt: "p", options: {}, attachments: [],
    worktree: { path: "w", owner: "run-x", baseCommit: opts.base ?? COMMIT("c") }, resolvedGrant: {},
    outputSource: "text", deadlineAt: 0, admissionOrder: opts.order, inputDigest: opts.inputDigest,
    ...(opts.writer ? { assignment: { branch: "assigned" } } : {}),
  } as unknown as JournalRecord;
}
function settleRow(call: string, order: number, value: unknown, sideEffect = "none"): JournalRecord {
  return {
    kind: "settle", format: "afw-journal/phase-1", runId: "run-x", opId: `op-${call}`, attemptId: `at-${call}`,
    outputSource: "text", settlementOrder: order, usage: {}, sideEffect, value,
  } as unknown as JournalRecord;
}
function publicationRow(call: string, candidateId: string): JournalRecord {
  return {
    kind: "publication", format: "afw-journal/phase-1", runId: "run-x", opId: `op-${call}`, attemptId: `at-${call}`,
    branch: "assigned", candidateId,
  } as unknown as JournalRecord;
}
function current(call: string, inputDigest: string, base = COMMIT("c"), driverVersion = "1"): CurrentCall {
  return { callIdentity: call, inputDigest, driver: "fake", driverVersion, worktreeBase: base };
}

describe("strict-prefix replay plan (section 6.1)", () => {
  const records: JournalRecord[] = [
    dispatchRow({ call: "A", inputDigest: DIGEST_A, order: 0 }),
    settleRow("A", 0, "a"),
    dispatchRow({ call: "B", inputDigest: DIGEST_B, order: 1 }),
    settleRow("B", 1, "b"),
  ];

  test("identical inputs reuse the whole prefix in recorded settlement order", () => {
    const plan = planReplay(records, [current("A", DIGEST_A), current("B", DIGEST_B)]);
    expect(plan.firstDivergenceCallIdentity).toBeUndefined();
    expect(plan.settlementOrder).toEqual(["A", "B"]);
    expect(plan.reusable.map(r => r.value)).toEqual(["a", "b"]);
    expect(plan.blockedOps).toEqual([]);
  });

  test.each([
    { calls: [current("B", DIGEST_B), current("A", DIGEST_A)] },
    { calls: [current("insert", DIGEST_A), current("A", DIGEST_A), current("B", DIGEST_B)] },
  ])("reordering or inserting a call invalidates the recorded first position", ({ calls }) => {
    const plan = planReplay(records, calls);
    expect(plan.reusable).toBeEmpty();
    expect(plan.firstDivergenceCallIdentity).toBe("A");
  });

  test("an ambiguous replaced position blocks every published generation", () => {
    const generations = ["initial", "replacement"].flatMap((generation, i) => {
      const ids = { callIdentity: "A", attemptId: "attempt-" + generation, opId: "op-" + generation };
      return [
        { ...dispatchRow({ call: "A", inputDigest: DIGEST_A, order: i, writer: true }), ...ids },
        { ...publicationRow("A", COMMIT(i ? "c" : "d")), ...ids },
        { ...settleRow("A", i, generation, "written"), ...ids },
      ] as JournalRecord[];
    });
    const plan = planReplay(generations, [current("A", DIGEST_A)]);
    expect(plan.reusable).toBeEmpty();
    expect(plan.blockedOps).toEqual(["op-initial", "op-replacement"]);
    const repairs = structuredClone(generations);
    for (const row of repairs) if ("opId" in row) row.opId = "shared-op";
    const blocked = planReplay(repairs, [current("A", DIGEST_A)]).blockedPublications;
    expect(blocked.map(publication => [publication.attemptId, publication.candidateId])).toEqual([
      ["attempt-initial", COMMIT("d")], ["attempt-replacement", COMMIT("c")],
    ]);
  });

  test("a changed later position ends reuse there; the unchanged earlier reader is still reused", () => {
    const plan = planReplay(records, [current("A", DIGEST_A), current("B", "sha-256:" + "9".repeat(64))]);
    expect(plan.firstDivergenceCallIdentity).toBe("B");
    expect(plan.settlementOrder).toEqual(["A"]);
  });

  test("a changed driver version or worktree base ends reuse (never reuse another execution's result)", () => {
    expect(planReplay(records, [current("A", DIGEST_A, COMMIT("c"), "9.9.9")]).firstDivergenceCallIdentity).toBe("A");
    expect(planReplay(records, [current("A", DIGEST_A, COMMIT("f"))]).firstDivergenceCallIdentity).toBe("A");
  });

  test("a changed earlier position invalidates the whole suffix, and a committed writer in it blocks", () => {
    const withWriter: JournalRecord[] = [
      dispatchRow({ call: "A", inputDigest: DIGEST_A, order: 0 }),
      settleRow("A", 0, "a"),
      dispatchRow({ call: "B", inputDigest: DIGEST_B, order: 1, writer: true }),
      settleRow("B", 1, "b", "written"),
      publicationRow("B", COMMIT("d")),
    ];
    const plan = planReplay(withWriter, [current("A", "sha-256:" + "9".repeat(64)), current("B", DIGEST_B)]);
    expect(plan.firstDivergenceCallIdentity).toBe("A");
    expect(plan.reusable).toEqual([]);
    expect(plan.blockedOps).toEqual(["op-B"]); // the committed writer in the invalidated suffix
  });

  test("results release in recorded settlement order, not call order", () => {
    const outOfOrder: JournalRecord[] = [
      dispatchRow({ call: "A", inputDigest: DIGEST_A, order: 0 }),
      dispatchRow({ call: "B", inputDigest: DIGEST_B, order: 1 }),
      settleRow("B", 0, "b"),
      settleRow("A", 1, "a"),
    ];
    const plan = planReplay(outOfOrder, [current("A", DIGEST_A), current("B", DIGEST_B)]);
    expect(plan.settlementOrder).toEqual(["B", "A"]);
  });
});

describe("budget-observation replay ordering (section 6.4)", () => {
  function budgetJournal(observations: JournalRecord[]): JournalRecord[] {
    return [
      { kind: "run-open", format: "afw-journal/phase-1", runId: "run-x", script: { id: "s", hash: DIGEST_A }, args: {},
        argsIdentity: DIGEST_A, callerGrant: {}, projectPolicy: {}, resolvedGrant: {}, runCapabilityDigest: "d",
        budget: { mode: "standalone", total: 100, identity: "run-x" } } as unknown as JournalRecord,
      ...observations,
    ];
  }
  const read = (order: number, metric: string, value: number): JournalRecord =>
    ({ kind: "budget-observation", format: "afw-journal/phase-1", observation: { kind: "read", order, metric, value } }) as unknown as JournalRecord;

  function owner(records: JournalRecord[], current: CurrentCall[] = [], authorizeRead = () => true) {
    const store = new MemoryAdmissionStore({ identity: "run-x", mode: "standalone", total: 100,
      observations: budgetObservationsInOrder(records) });
    return { generation: "resume", ownsRun: (id: string) => id === "run-x", current, authorizeRead,
      ledger: standaloneLedger({ total: 100, topology: new RunTopology("run-x").register("run-x"), store }) };
  }

  test("observations replay in recorded order and reproduce the ledger state", () => {
    const journal = budgetJournal([read(0, "spent", 0), read(1, "remaining", 100)]);
    expect(budgetObservationsInOrder(journal).map(o => o.order)).toEqual([0, 1]);
    const replay = replayBudget(journal, owner(journal));
    expect([replay.spent(), replay.remaining()]).toEqual([0, 100]);
  });

  test("an out-of-order observation stream is rejected on replay", () => {
    const journal = budgetJournal([read(1, "remaining", 100), read(0, "spent", 0)]);
    expect(() => replayBudget(journal, owner([]))).toThrow(/order/);
  });

  test("a journal with no budget binding cannot be budget-replayed", () => {
    const journal: JournalRecord[] = [{ kind: "run-open", format: "afw-journal/phase-1", runId: "run-x", script: { id: "s", hash: DIGEST_A },
      args: {}, argsIdentity: DIGEST_A, callerGrant: {}, projectPolicy: {}, resolvedGrant: {}, runCapabilityDigest: "d" } as unknown as JournalRecord];
    expect(() => replayBudget(journal, owner([]))).toThrow(/budget ledger/);
  });

  test("settlement releases and faulted reads retain their order and obey the current receiver grant", () => {
    const journal = budgetJournal([
      dispatchRow({ call: "A", inputDigest: DIGEST_A, order: 0 }),
      dispatchRow({ call: "B", inputDigest: DIGEST_B, order: 1 }),
      settleRow("B", 0, "second result"),
      { kind: "budget-observation", format: "afw-journal/phase-1",
        observation: { kind: "telemetry-fault", order: 0, source: "host", faultId: "missing" } },
      { kind: "budget-observation", format: "afw-journal/phase-1",
        observation: { kind: "read", order: 1, metric: "remaining", fault: "telemetry-unknown" } },
      settleRow("A", 1, "first result"),
    ]);
    let permitted = false;
    const config = owner(journal, [current("A", DIGEST_A), current("B", DIGEST_B)], () => permitted);
    const replay = replayBudget(journal, config);
    expect(() => replay.releaseResult("at-B")).toThrow("grant-denied");
    permitted = true;
    expect(replay.releaseResult("at-B")?.value).toBe("second result");
    expect(() => replay.remaining()).toThrow("telemetry-unknown");
    expect(replay.releaseResult("at-A")?.value).toBe("first result");
    expect(config.ledger.observations()).toHaveLength(2);
  });

  test("the reservation preceding an invalidated published writer cannot admit replacement work", () => {
    const journal = budgetJournal([
      { kind: "budget-observation", format: "afw-journal/phase-1",
        observation: { kind: "reservation", order: 0, runId: "run-x", treeId: "run-x", opId: "op-W", amount: null } },
      dispatchRow({ call: "W", inputDigest: DIGEST_A, order: 0, writer: true }),
      publicationRow("W", COMMIT("d")), settleRow("W", 0, "original", "written"),
    ]);
    const config = owner(journal, [current("W", DIGEST_B)]);
    const replay = replayBudget(journal, config);
    expect(() => replay.requireAdmission({ runId: "run-x", opId: "op-W" })).toThrow(/resolution/);
    expect(config.ledger.observations()).toHaveLength(1);
  });

  test("a changed budget read before a cached writer also strands that publication", () => {
    const journal = budgetJournal([read(0, "remaining", 100),
      dispatchRow({ call: "W", inputDigest: DIGEST_A, order: 0, writer: true }),
      publicationRow("W", COMMIT("d")), settleRow("W", 0, "written value", "written")]);
    const config = owner(journal, [current("W", DIGEST_A)]);
    const replay = replayBudget(journal, config);
    expect(() => replay.spent()).toThrow(/resolution/);
    expect(() => replay.remaining()).toThrow(/resolution/);
    expect(() => replay.releaseResult("at-W")).toThrow(/resolution/);
    expect(config.ledger.observations()).toHaveLength(1);
  });
});

describe("written-effect crash recovery decision (section 7.3, F41)", () => {
  const base = COMMIT("c");
  const candidateId = COMMIT("d");
  const binding = { runId: "run-x", opId: "op-W", attemptId: "at-W" };
  const deadline = Date.now() + 600_000;

  function writerDispatch(deadlineAt = deadline): JournalRecord {
    return {
      kind: "dispatch", format: "afw-journal/phase-1", ...binding, callIdentity: "W", effectIdentity: "eff-W",
      driver: "fake", driverVersion: "1", route: "local", model: "m", effort: "low", prompt: "p", options: {}, attachments: [],
      worktree: { path: "w", owner: "run-x", baseCommit: base }, resolvedGrant: {}, outputSource: "text",
      deadlineAt, admissionOrder: 0, inputDigest: DIGEST_A,
      assignment: { ...binding, branch: "assigned", expectedBase: base, permitted: [], checker: { id: "c", revision: 1, digest: DIGEST_A }, inputDigest: DIGEST_A, deadlineAt },
    } as unknown as JournalRecord;
  }
  const candidateRow = (): JournalRecord => ({ kind: "candidate", format: "afw-journal/phase-1", ...binding, candidateId, tree: COMMIT("e"), expectedBase: base, fullDiffDigest: DIGEST_A, payload: { value: "v", digest: DIGEST_A } }) as unknown as JournalRecord;
  const receiptRow = (): JournalRecord => ({ kind: "receipt", format: "afw-journal/phase-1", ...binding, branch: "assigned", candidateId, tree: COMMIT("e"), expectedBase: base, scopeDigest: DIGEST_A, fullDiffDigest: DIGEST_A, payloadDigest: DIGEST_A, checker: { id: "c", revision: 1, digest: DIGEST_A }, checkerOutcome: { outcome: "pass", exitCode: 0, evidence: {}, evidenceDigest: DIGEST_A } }) as unknown as JournalRecord;
  const publicationRecord = (): JournalRecord => ({ kind: "publication", format: "afw-journal/phase-1", ...binding, branch: "assigned", candidateId }) as unknown as JournalRecord;
  const revocationRow = (): JournalRecord => ({ kind: "revocation", format: "afw-journal/phase-1", ...binding, cause: "timeout" }) as unknown as JournalRecord;

  test("no trustworthy candidate blocks with zero promotions", () => {
    expect(recoverWrittenEffect([writerDispatch()], binding).action).toBe("block");
  });

  test("a candidate without a passing receipt must be re-verified", () => {
    const decision = recoverWrittenEffect([writerDispatch(), candidateRow()], binding, { refTip: () => base });
    expect(decision.action).toBe("verify");
  });

  test("a durable passing receipt with the ref still at base permits one promotion", () => {
    const decision = recoverWrittenEffect([writerDispatch(), candidateRow(), receiptRow()], binding, { refTip: () => base });
    expect(decision.action).toBe("promote");
    if (decision.action === "promote") expect(decision.receipt.candidateId).toBe(candidateId);
  });

  test("a durable receipt plus publication reconciles as done", () => {
    const decision = recoverWrittenEffect([writerDispatch(), candidateRow(), receiptRow(), publicationRecord()], binding, { refTip: () => candidateId });
    expect(decision.action).toBe("done");
  });

  test("a ref already at the receipted id needs only the missing publication record", () => {
    const decision = recoverWrittenEffect([writerDispatch(), candidateRow(), receiptRow()], binding, { refTip: () => candidateId });
    expect(decision.action).toBe("record-publication");
  });

  test("an unexpected tip, a ref advanced before a receipt, or an expired deadline blocks", () => {
    expect(recoverWrittenEffect([writerDispatch(), candidateRow(), receiptRow()], binding, { refTip: () => COMMIT("9") }).action).toBe("block");
    expect(recoverWrittenEffect([writerDispatch(), candidateRow()], binding, { refTip: () => COMMIT("9") }).action).toBe("block");
    expect(recoverWrittenEffect([writerDispatch(1), candidateRow(), receiptRow()], binding, { refTip: () => base, now: Date.now() }).action).toBe("block");
  });

  test("a revoked attempt without a passing receipt blocks", () => {
    expect(recoverWrittenEffect([writerDispatch(), candidateRow(), revocationRow()], binding, { refTip: () => base }).action).toBe("block");
  });

  test("a done decision is impossible without both a receipt and a publication (F47/F48)", () => {
    // candidate + publication but no receipt can never happen validly, and here never yields done.
    expect(recoverWrittenEffect([writerDispatch(), candidateRow(), publicationRecord()], binding, { refTip: () => candidateId }).action).not.toBe("done");
    // receipt but no publication never yields done either.
    expect(recoverWrittenEffect([writerDispatch(), candidateRow(), receiptRow()], binding, { refTip: () => base }).action).not.toBe("done");
  });
});
