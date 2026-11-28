// Strict-prefix replay against RECORDED, committed journals (spec sections 9.5,
// 12; plan task T10). The three replay cases are driven from the on-disk journal
// fixtures under `tests/replay/journals/` — not from a journal produced live in
// the same process — so replay is proven against a durable recording independent
// of the writer:
//
//   - zero-repeat-dispatch on resume: a fault after the first settle is durably
//     flushed and before the second dispatch; two racing resumes resolve to one
//     owner; the first call returns from cache (zero re-dispatch) and the second
//     is dispatched exactly once in total.
//   - changed writer / unchanged reader: the unchanged prefix returns cached
//     results with zero new dispatch; the first changed call runs live.
//   - crash-before-settle reconcile (crash-after-effect): the op was dispatched
//     and the effect committed, but no settle was flushed. With the durable
//     operation-bound receipt present it reconciles AS DONE with no re-dispatch;
//     with the receipt absent it is left BLOCKED, never re-dispatched.
//
// Each case carries a known-good and a known-bad reference and a self-test that
// proves (a) the committed good journal is a faithful recording of the current
// runtime, and (b) the known-bad reference is rejected by the same guarantee the
// good reference satisfies — so no assertion is vacuous.

import { describe, expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { resolveWorkRoot } from "../../scripts/env-bootstrap.ts";
import {
  ControlError,
  FakeDriver,
  Journal,
  RecordingGitRunner,
  Supervisor,
  mintRunCapability,
  recordsOfKind,
  workspaceWriteGrant,
  type RunResult,
} from "@afw/workflow";
import type { JournalRecord } from "@afw/schemas";
import {
  FIXED_HEAD,
  FIXED_RUNID,
  WRITER_READER_CHANGED,
  WRITER_READER_RECORDED,
  journalsRoot,
  recordCase,
  tamperDriverVersion,
  toJsonl,
} from "./record-journals.ts";

/**
 * This suite's private work-root subdirectory. Resolved through the validated
 * bootstrap resolver so every staged run, lock, receipt and journal lands UNDER
 * the external work root (never the raw env value, never an OS temp fallback,
 * never inside the repository or on the system drive).
 */
function suiteRoot(): string {
  const base = path.join(resolveWorkRoot().workRoot, "suites", "replay");
  mkdirSync(base, { recursive: true });
  return base;
}

function freshWorkRoot(label: string): string {
  return mkdtempSync(path.join(suiteRoot(), `${label}-`));
}

const CASE_DIR = (...parts: string[]): string => path.join(journalsRoot(), ...parts);

/** Read a committed journal fixture (JSONL) into records. */
function readJournal(file: string): JournalRecord[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as JournalRecord);
}

/**
 * The LIVE fake-driver responses a replayed re-dispatch settles against. They are
 * deliberately DISTINCT from the recorded values for the reader (`read-of-v2` vs the
 * recorded `read-of-v1`), so a re-dispatched reader observes a genuinely NEW value —
 * a cache that wrongly reused the recorded settle would surface the stale value.
 */
const REPLAY_RESPONSES = {
  one: { kind: "value" as const, value: "fake:one" },
  two: { kind: "value" as const, value: "fake:two" },
  "writer-v1": { kind: "value" as const, value: "written-v1" },
  "writer-v2": { kind: "value" as const, value: "written-v2" },
  reader: { kind: "value" as const, value: "read-of-v2" },
};

/** Build one supervisor + counting fake driver over an EXISTING work root (own counter). */
function makeSupervisorOver(workRoot: string, label: string): { supervisor: Supervisor; driver: FakeDriver } {
  const counterPath = path.join(workRoot, `dispatch-counter-${label}.log`);
  const driver = new FakeDriver({ counterPath, responses: REPLAY_RESPONSES });
  const supervisor = new Supervisor({
    workRoot,
    drivers: { fake: driver },
    gitRunner: new RecordingGitRunner(FIXED_HEAD),
    hostOS: process.platform === "win32" ? "windows" : "linux",
  });
  return { supervisor, driver };
}

/** A supervisor + counting fake driver over a FRESH work root. */
function makeReplayHarness(label: string): { supervisor: Supervisor; driver: FakeDriver; workRoot: string } {
  const workRoot = freshWorkRoot(label);
  return { ...makeSupervisorOver(workRoot, label), workRoot };
}

/**
 * Stage a committed fixture into a fresh work-root run directory so `resume` can
 * recover it from durable state: the recorded journal and request are copied
 * verbatim, a run capability is minted FRESH at test time (never committed), and
 * the durable operation-bound receipt — the one the RUNTIME produced at its fault
 * point — is staged only when `withReceipt` is set. Returns the work root and the
 * fresh token, so independent supervisors can be built over the same durable state.
 */
function stageRun(fixtureDir: string, opts: { withReceipt: boolean }): { workRoot: string; token: string } {
  const workRoot = freshWorkRoot("resume");
  const runDir = path.join(workRoot, "runs", FIXED_RUNID);
  mkdirSync(path.join(runDir, "control"), { recursive: true });
  cpSync(path.join(fixtureDir, "journal.jsonl"), path.join(runDir, "journal.jsonl"));
  cpSync(path.join(fixtureDir, "request.json"), path.join(runDir, "request.json"));
  // Mint the capability the same-OS-user control channel authenticates with; its
  // digest is what a fresh supervisor instance verifies on resume.
  const cap = mintRunCapability(FIXED_RUNID);
  writeFileSync(path.join(runDir, "capability.json"), JSON.stringify({ runId: FIXED_RUNID, digest: cap.digest }));
  writeFileSync(path.join(runDir, "control", "owner.token"), JSON.stringify({ token: cap.token }));
  if (opts.withReceipt) {
    mkdirSync(path.join(runDir, "receipts"), { recursive: true });
    cpSync(path.join(fixtureDir, "receipt.json"), path.join(runDir, "receipts", `${FIXED_RUNID}-call-1.json`));
  }
  return { workRoot, token: cap.token };
}

function journalOf(workRoot: string, runId: string): JournalRecord[] {
  return new Journal(path.join(workRoot, "runs", runId, "journal.jsonl")).readAll();
}

describe("strict-prefix replay against recorded journals (fake driver, offline)", () => {
  // ----- Case 1: zero-repeat-dispatch on resume, two INDEPENDENT racing supervisors -----
  //
  // The self-test runs FIRST, so the fixtures are proven faithful recordings (and the
  // bad reference the documented tamper) BEFORE the conformance verdict relies on them.

  test("self-test: the committed zero-repeat fixtures are a faithful recording; the original dispatched only call-0", async () => {
    const fresh = await recordCase("interrupted");
    expect(readFileSync(CASE_DIR("zero-repeat-dispatch", "good", "journal.jsonl"), "utf8")).toBe(toJsonl(fresh.records));
    // The bad reference is exactly the good recording with one documented tamper.
    expect(readFileSync(CASE_DIR("zero-repeat-dispatch", "bad", "journal.jsonl"), "utf8")).toBe(
      toJsonl(tamperDriverVersion(fresh.records)),
    );
    // Observe the ORIGINAL worker's dispatch log at the first flushed settle: it
    // dispatched call-0 exactly once and never reached call-1 (the fault fired on the
    // call-1 dispatch append, after the first settle flushed).
    expect(fresh.dispatchedOpIds).toEqual([`${FIXED_RUNID}-call-0`]);
  });

  interface RaceOutcome {
    owners: number;
    rejected: number;
    rejectionCode: string | undefined;
    winnerStatus: string | undefined;
    winnerValue: unknown;
    winnerDispatched: string[];
  }

  async function raceResumes(variant: "good" | "bad"): Promise<RaceOutcome> {
    const staged = stageRun(CASE_DIR("zero-repeat-dispatch", variant), { withReceipt: false });
    // Two INDEPENDENT supervisor instances (separate in-memory state, own drivers)
    // race the SAME run, journal and filesystem lock, as two `afw` processes would.
    const a = makeSupervisorOver(staged.workRoot, "racer-a");
    const b = makeSupervisorOver(staged.workRoot, "racer-b");
    const results = await Promise.allSettled([
      a.supervisor.resume(FIXED_RUNID, staged.token, workspaceWriteGrant()),
      b.supervisor.resume(FIXED_RUNID, staged.token, workspaceWriteGrant()),
    ]);
    const fulfilled = results.filter((r): r is PromiseFulfilledResult<RunResult> => r.status === "fulfilled");
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    const winnerDriver = results[0]!.status === "fulfilled" ? a.driver : b.driver;
    const reason = rejected[0]?.reason as unknown;
    return {
      owners: fulfilled.length,
      rejected: rejected.length,
      rejectionCode: reason instanceof ControlError ? reason.envelope.code : undefined,
      winnerStatus: fulfilled[0]?.value.status,
      winnerValue: fulfilled[0]?.value.value,
      winnerDispatched: winnerDriver.dispatchedOpIds(),
    };
  }

  // The guarantee: exactly one owner; the loser is rejected with `run-locked`; the
  // winner completes with the expected value; the unchanged first call is NOT
  // re-dispatched and the second is dispatched exactly once. The bad reference (its
  // first dispatch's execution identity tampered) can no longer reuse the cached
  // settle, so the first call IS re-dispatched — the guarantee fails for it.
  const zeroRepeatGuarantee = (o: RaceOutcome): boolean =>
    o.owners === 1 &&
    o.rejected === 1 &&
    o.rejectionCode === "run-locked" &&
    o.winnerStatus === "completed" &&
    JSON.stringify(o.winnerValue) === JSON.stringify(["fake:one", "fake:two"]) &&
    o.winnerDispatched.length === 1 &&
    o.winnerDispatched[0]!.endsWith("call-1") &&
    !o.winnerDispatched.some((id) => id.endsWith("call-0"));

  test("two independent resumes resolve to ONE owner (the loser is run-locked); the winner re-dispatches ONLY the second call; bad re-dispatches the first", async () => {
    const good = await raceResumes("good");
    const bad = await raceResumes("bad");
    expect(zeroRepeatGuarantee(good)).toBe(true);
    expect(zeroRepeatGuarantee(bad)).toBe(false);
    // Single ownership is real on BOTH references: exactly one owner, one loser, and
    // the loser's rejection is specifically `run-locked` (not merely "any rejection").
    expect([good.owners, good.rejected, good.rejectionCode]).toEqual([1, 1, "run-locked"]);
    expect([bad.owners, bad.rejected, bad.rejectionCode]).toEqual([1, 1, "run-locked"]);
    // The bad reference re-dispatches the first call (its tampered prefix diverges).
    expect(bad.winnerDispatched.some((id) => id.endsWith("call-0"))).toBe(true);
    // Exactly-once dispatch ACROSS the interruption: call-0 in the original run,
    // call-1 on the winning resume, and neither operation repeated.
    const original = await recordCase("interrupted");
    expect([...original.dispatchedOpIds, ...good.winnerDispatched].sort()).toEqual([
      `${FIXED_RUNID}-call-0`,
      `${FIXED_RUNID}-call-1`,
    ]);
  });

  // ----- Case 2: changed writer re-runs itself AND the reader; the reader sees the new value -----

  test("self-test: the committed changed-writer fixtures are a faithful recording and the documented tamper", async () => {
    const fresh = await recordCase("full");
    expect(readFileSync(CASE_DIR("changed-writer", "good", "journal.jsonl"), "utf8")).toBe(toJsonl(fresh.records));
    expect(readFileSync(CASE_DIR("changed-writer", "bad", "journal.jsonl"), "utf8")).toBe(
      toJsonl(tamperDriverVersion(fresh.records)),
    );
  });

  async function runReplay(
    variant: "good" | "bad",
    script: string,
    runId: string,
  ): Promise<{ value: unknown; dispatchedOpIds: string[]; status: string }> {
    const harness = makeReplayHarness("changed");
    const records = readJournal(CASE_DIR("changed-writer", variant, "journal.jsonl"));
    const result = await harness.supervisor.run(
      { script, scriptId: "writer-reader", args: null, driverId: "fake", callerGrant: workspaceWriteGrant(), runId },
      workspaceWriteGrant(),
      { records },
    );
    return { value: result.value, dispatchedOpIds: harness.driver.dispatchedOpIds(), status: result.status };
  }

  // The guarantee: changing ONLY the writer diverges the strict prefix at the writer,
  // so BOTH the writer and the (input-identical) reader re-dispatch, and the reader
  // observes the NEW live value (`read-of-v2`), never the stale recorded one
  // (`read-of-v1`). A cache that wrongly reused a post-divergence step with identical
  // inputs would surface `read-of-v1` and fail this.
  const changedGuarantee = (o: { value: unknown; dispatchedOpIds: string[] }): boolean =>
    o.dispatchedOpIds.length === 2 &&
    o.dispatchedOpIds.some((id) => id.endsWith("call-0")) &&
    o.dispatchedOpIds.some((id) => id.endsWith("call-1")) &&
    JSON.stringify(o.value) === JSON.stringify(["written-v2", "read-of-v2"]);

  test("changing only the writer re-dispatches BOTH it and the unchanged reader; the reader observes the new value", async () => {
    const good = await runReplay("good", WRITER_READER_CHANGED, "cw-good");
    expect(changedGuarantee(good)).toBe(true);
    // The reader really observed the NEW live value, not the recorded one.
    expect((good.value as unknown[])[1]).toBe("read-of-v2");

    // Negative control: replaying the SAME good journal with the UNCHANGED script
    // re-dispatches NOTHING (both calls return from cache), so the two dispatches
    // above are attributable to the change — not a broken cache. The guarantee fails.
    const unchanged = await runReplay("good", WRITER_READER_RECORDED, "cw-unchanged");
    expect(changedGuarantee(unchanged)).toBe(false);
    expect(unchanged.dispatchedOpIds.length).toBe(0);
    expect(unchanged.value).toEqual(["written-v1", "read-of-v1"]);

    // Identity binding is real: the bad reference tampers the writer's recorded driver
    // version, so even the UNCHANGED script re-dispatches the writer from it.
    const tampered = await runReplay("bad", WRITER_READER_RECORDED, "cw-bad");
    expect(tampered.dispatchedOpIds.some((id) => id.endsWith("call-0"))).toBe(true);
  });

  // ----- Case 3: crash around receipt persistence, with a REAL committed effect -----

  test("self-test: both crash recordings commit a REAL observable effect; only the after-receipt fault persists an operation-bound receipt", async () => {
    const after = await recordCase("effect-after");
    expect(readFileSync(CASE_DIR("crash-after-effect", "journal.jsonl"), "utf8")).toBe(toJsonl(after.records));
    expect(JSON.parse(readFileSync(CASE_DIR("crash-after-effect", "receipt.json"), "utf8"))).toEqual(after.receipt);
    // The after recording committed a real, observable change and bound its durable
    // receipt to the effecting operation (call-1) and that exact commit.
    expect(after.effect?.observable).toBe(true);
    expect(after.effect?.rawReceipt?.callIdentity).toBe("call-1");
    expect(after.effect?.rawReceipt?.commit).toBe(after.effect?.realCommit);

    const before = await recordCase("effect-before");
    expect(readFileSync(CASE_DIR("crash-after-effect", "before", "journal.jsonl"), "utf8")).toBe(toJsonl(before.records));
    // The before recording ALSO committed a real observable change but — crashing
    // before receipt persistence — produced NO receipt at all.
    expect(before.effect?.observable).toBe(true);
    expect(before.effect?.rawReceipt).toBeUndefined();
    expect(before.receipt).toBeUndefined();
  });

  interface EffectResume {
    status: string;
    value: unknown;
    blockedOps: string[];
    dispatchedOnResume: string[];
    reconcile: string | undefined;
  }

  async function resumeEffect(fault: "before" | "after"): Promise<EffectResume> {
    // Each recording resumes with the receipt state IT produced: present for the
    // after-receipt fault (the flat case dir), absent for the before-receipt fault.
    const fixtureDir = fault === "after" ? CASE_DIR("crash-after-effect") : CASE_DIR("crash-after-effect", "before");
    const staged = stageRun(fixtureDir, { withReceipt: fault === "after" });
    const { supervisor, driver } = makeSupervisorOver(staged.workRoot, "effect");
    const result = await supervisor.resume(FIXED_RUNID, staged.token, workspaceWriteGrant());
    const reconciles = recordsOfKind(journalOf(staged.workRoot, FIXED_RUNID), "reconcile");
    return {
      status: result.status,
      value: result.value,
      blockedOps: result.blockedOps,
      dispatchedOnResume: driver.dispatchedOpIds(),
      reconcile: reconciles[0]?.resolution,
    };
  }

  // The guarantee: the after-receipt recording reconciles AS DONE from the durable
  // operation-bound receipt it produced — no re-dispatch, the run completes with the
  // recorded value. The before-receipt recording produced no receipt, so it cannot
  // reconcile-as-done: it is left BLOCKED, never re-dispatching the committed effect.
  const reconciledDone = (o: EffectResume): boolean =>
    o.status === "completed" &&
    JSON.stringify(o.value) === JSON.stringify(["A", "B"]) &&
    o.reconcile === "done" &&
    o.dispatchedOnResume.length === 0;

  const leftBlocked = (o: EffectResume): boolean =>
    o.status === "blocked" &&
    o.blockedOps.includes(`${FIXED_RUNID}-call-1`) &&
    o.reconcile === "blocked" &&
    o.dispatchedOnResume.length === 0;

  test("the after-receipt fault reconciles as DONE from its own durable receipt; the before-receipt fault is left BLOCKED; neither re-dispatches", async () => {
    const after = await resumeEffect("after");
    const before = await resumeEffect("before");
    // Each predicate accepts exactly its own reference and rejects the other.
    expect(reconciledDone(after)).toBe(true);
    expect(reconciledDone(before)).toBe(false);
    expect(leftBlocked(before)).toBe(true);
    expect(leftBlocked(after)).toBe(false);
    // Neither side ever re-dispatches the side-effecting op (which would double the commit).
    expect(after.dispatchedOnResume.length).toBe(0);
    expect(before.dispatchedOnResume.length).toBe(0);
  });
});
