// Subject 5.E — Independent limits (spec section 5).
//
// F10 pins the concurrency cap against INDEPENDENT expected values (not the runtime's
// own default function) at the synthetic CPU floor and ceiling, proves that exactly the
// cap dispatches simultaneously while the excess QUEUES and every queued call runs, and
// drives the supervisor's DEFAULT (uninjected) cap at the host's real CPU count against
// the oracle. F19 drives the LITERAL 1,000 and 1,001 guest agent() requests through the
// default supervisor (the 1,001st refused before dispatch). F20 drives the LITERAL 4,096/4,097 PURE (no-agent)
// members in BOTH parallel and pipeline, proving the item limit is independent of the
// agent cap (no agent dispatched).

import * as os from "node:os";
import { defineFixture, type Fixture } from "./_fixture.ts";
import { assert, assertEqual, assertStrictEqual } from "./_assert.ts";
import { journalOf, makeFakeHarness, recordsOfKind, runFake } from "../_harness.ts";
import { BarrierDriver, freshWorkRoot, gitDouble, HOST_OS, tick, WRITE, type RunResult } from "../_support.ts";
import { AgentCapExceeded, computeConcurrency, defaultConcurrencyCap, MAX_GROUP_ITEMS, PER_TREE_AGENT_CAP, Scheduler, Supervisor } from "@afw/workflow";

// The independent expected caps for `max(1, min(16, CPUs - 2))`, pinned by hand (NOT
// computed from the runtime, so a changed default moves the runtime but not this oracle).
const EXPECTED_CONCURRENCY: ReadonlyArray<readonly [number, number]> = [
  [1, 1], [2, 1], [3, 1], [4, 2], [6, 4], [10, 8], [18, 16], [128, 16],
];

interface BarrierEvidence {
  readonly maxActive: number;
  readonly cap: number;
  readonly fanout: number;
  readonly total: number;
  readonly simultaneousAtBarrier: number;
  readonly value: unknown;
}

/**
 * The independent restatement of `max(1, min(16, CPUs - 2))` used for the host's REAL CPU
 * count (written here by hand, not imported from the runtime).
 */
function oracleCap(cpus: number): number {
  if (cpus <= 3) return 1;
  if (cpus >= 18) return 16;
  return cpus - 2;
}

/** The CPU count the production supervisor reads when no cap is injected. */
function hostCpus(): number {
  try {
    return os.cpus().length || 4;
  } catch {
    return 4;
  }
}

/**
 * Hold a `fanout`-member parallel group at a barrier. With `cap` the supervisor receives
 * an explicit cap; with `cap === undefined` NO cap is injected, so the supervisor derives
 * its DEFAULT cap through its production path from the host's CPU count.
 */
async function runBarrier(label: string, fanout: number, cap: number | undefined, expectedCap = cap ?? 0): Promise<BarrierEvidence> {
  const thunks = Array.from({ length: fanout }, (_, i) => `()=>agent('j${i}')`).join(",");
  const script = `async function run(){ return await parallel([${thunks}]); }`;
  const workRoot = freshWorkRoot(label);
  const driver = new BarrierDriver();
  const supervisor = new Supervisor({
    workRoot, drivers: { fake: driver }, gitRunner: gitDouble(), hostOS: HOST_OS,
    ...(cap !== undefined ? { maxConcurrency: cap } : {}),
  });
  const runP: Promise<RunResult> = supervisor.run(
    { script, scriptId: label, args: null, driverId: "fake", callerGrant: WRITE },
    WRITE,
  );
  await driver.waitForActive(expectedCap);
  // Let any over-admitted call reach the barrier too, so an over-cap regression is observed.
  for (let i = 0; i < 20; i++) await tick();
  const simultaneousAtBarrier = driver.active;
  driver.releaseAll();
  const result = await runP;
  return { maxActive: driver.maxActive, cap: expectedCap, fanout, total: driver.total, simultaneousAtBarrier, value: result.value };
}

export const f10: Fixture = defineFixture<BarrierEvidence>({
  id: "F10",
  subject: "5.E",
  title: "the concurrency cap bounds SIMULTANEOUS dispatch at a fixed cap; excess queues and all run; the CPU floor/ceiling match independent pinned oracles",
  // A fixed, explicit cap of 3: exactly three dispatches are held simultaneously.
  guarantee: (e) => e.maxActive === 3 && e.cap === 3,
  good: () => runBarrier("f10-good", 7, 3),
  // Bad: a cap as wide as the fan-out admits EVERY call at once (no queueing) — peak 7.
  bad: () => runBarrier("f10-bad", 7, 7),
  expected: async ([good]) => {
    assertStrictEqual(good!.simultaneousAtBarrier, 3, "F10 exactly the cap (3) is held simultaneously at the barrier");
    assertStrictEqual(good!.total, 7, "F10 every queued call eventually ran (none dropped)");
    assertEqual(good!.value, Array.from({ length: 7 }, (_, i) => `fake:j${i}`), "F10 slots stay in input order regardless of the cap");
    // The CPU-derived cap matches INDEPENDENT hand-pinned oracles at the floor and ceiling,
    // through BOTH the scheduler helper and the supervisor's production derivation function.
    for (const [cpus, expected] of EXPECTED_CONCURRENCY) {
      assertStrictEqual(computeConcurrency(cpus), expected, `F10 scheduler concurrency at ${cpus} CPUs is the pinned ${expected}`);
      assertStrictEqual(defaultConcurrencyCap(cpus), expected, `F10 the supervisor's production cap at ${cpus} CPUs is the pinned ${expected}`);
    }
    // Feed synthetic CPU counts THROUGH the production derivation function to obtain the
    // cap, then observe ACTUAL simultaneous dispatch bounded by that derived cap with the
    // excess queued — at the small-host floor, a mid value and the ceiling. This ties the
    // CPU count to real queueing, not merely to the function's return value.
    for (const [cpus, fanout] of [[1, 3], [3, 3], [4, 5], [6, 7], [18, 20]] as const) {
      const cap = defaultConcurrencyCap(cpus);
      const ev = await runBarrier(`f10-cpus-${cpus}`, fanout, cap);
      assertStrictEqual(ev.simultaneousAtBarrier, cap, `F10 at ${cpus} CPUs exactly the derived cap (${cap}) dispatch simultaneously`);
      assertStrictEqual(ev.maxActive, cap, `F10 at ${cpus} CPUs peak concurrency never exceeds the derived cap (${cap})`);
      assertStrictEqual(ev.total, fanout, `F10 at ${cpus} CPUs every excess call queued and eventually ran (none dropped)`);
    }
    // The DEFAULT wiring: NO cap is injected, so the supervisor derives its cap through its
    // own production path from the host's actual CPU count. The observed peak must equal the
    // independent oracle for that count, with the excess queued and every call run. (Pinned
    // SYNTHETIC CPU counts on this default path need a CPU-count seam on the supervisor; the
    // production code reads the host count directly, so only the real count is reachable.)
    const cpus = hostCpus();
    const hostCap = oracleCap(cpus);
    const fanout = hostCap + 2;
    const defaulted = await runBarrier(`f10-default-${cpus}`, fanout, undefined, hostCap);
    assertStrictEqual(defaulted.simultaneousAtBarrier, hostCap, `F10 with no injected cap, ${cpus} host CPUs hold exactly the oracle cap (${hostCap}) simultaneously`);
    assertStrictEqual(defaulted.maxActive, hostCap, `F10 with no injected cap, peak concurrency at ${cpus} host CPUs never exceeds the oracle cap (${hostCap})`);
    assertStrictEqual(defaulted.total, fanout, "F10 with no injected cap, every excess call queued and eventually ran (none dropped)");
    assertEqual(defaulted.value, Array.from({ length: fanout }, (_, i) => `fake:j${i}`), "F10 with no injected cap, slots stay in input order");
  },
});

// --- F19 (the literal per-tree agent cap: 1,000 admitted, the 1,001st refused) -----
//
// The LITERAL guest counts through the real DEFAULT supervisor (no injected scheduler,
// no injected tree id, no preloaded admissions): the guest script issues `count` actual
// sequential `agent()` requests and records, per call, whether it was admitted or which
// error it threw. The 1,000-call run admits every call; the 1,001-call run admits
// exactly the first 1,000 and refuses the 1,001st (index 1000) before dispatch with the
// explicit cap error. Measured on the Windows runner: one 1,001-call run takes about
// 11 s (the journal append is linear), well inside the per-row budget (`ROW_BUDGET_MS` in
// `fixtures.test.ts`, `ROW_TIMEOUT_MS` in `run.ts`); the two runs are
// memoized so the bun:test self-test sweep reuses them instead of re-running them.

interface AgentCapEvidence {
  /** The literal number of guest agent() requests the script issued. */
  readonly requested: number;
  /** Calls the guest observed as admitted (each returned its value). */
  readonly admitted: number;
  /** The guest-observed refusals: [call index, error message]. */
  readonly refused: ReadonlyArray<readonly [number, string]>;
  /** Driver dispatches (the fake driver's own counter). */
  readonly dispatched: number;
  /** Journal `dispatch` records the run wrote. */
  readonly journalDispatch: number;
  /** Journal `settle` records the run wrote. */
  readonly journalSettle: number;
  /** The journaled prompt of the last dispatched call. */
  readonly lastDispatchedPrompt: string | undefined;
  /** Whether any journal dispatch carries the 1,001st prompt (`a1000`). */
  readonly overCapDispatched: boolean;
  readonly status: string;
  /** Wall-clock time of the run, for the measured-budget record. */
  readonly elapsedMs: number;
}

const F19_SCRIPT = (count: number): string =>
  "async function run(){ let admitted = 0; const refused = [];" +
  ` for (let i = 0; i < ${count}; i++) {` +
  "  try { const v = await agent('a' + i); if (v === 'fake:a' + i) { admitted++; } }" +
  "  catch (e) { refused.push([i, String(e && e.message || e)]); } }" +
  " return { admitted: admitted, refused: refused }; }";

async function runLiteral(label: string, count: number): Promise<AgentCapEvidence> {
  // The DEFAULT supervisor: no scheduler / tree id / cap override reaches the run.
  const harness = makeFakeHarness(label);
  const started = performance.now();
  const result = await harness.supervisor.run(
    { script: F19_SCRIPT(count), scriptId: label, args: null, driverId: "fake", callerGrant: WRITE },
    WRITE,
  );
  const elapsedMs = Math.round(performance.now() - started);
  const records = journalOf(harness.workRoot, result.runId);
  const dispatchRecords = recordsOfKind(records, "dispatch");
  const value = (result.value ?? { admitted: -1, refused: [] }) as { admitted: number; refused: [number, string][] };
  return {
    requested: count,
    admitted: value.admitted,
    refused: value.refused,
    dispatched: harness.driver.dispatchCount(),
    journalDispatch: dispatchRecords.length,
    journalSettle: recordsOfKind(records, "settle").length,
    lastDispatchedPrompt: dispatchRecords[dispatchRecords.length - 1]?.prompt,
    overCapDispatched: dispatchRecords.some((d) => d.prompt === "a1000"),
    status: result.status,
    elapsedMs,
  };
}

let f19Over: Promise<AgentCapEvidence> | undefined;
let f19At: Promise<AgentCapEvidence> | undefined;
const literal1001 = () => (f19Over ??= runLiteral("f19-1001", 1001));
const literal1000 = () => (f19At ??= runLiteral("f19-1000", 1000));

/** The 1,001st (index 1000) and ONLY it is refused, before dispatch, with the explicit cap error. */
function capHolds(e: AgentCapEvidence): boolean {
  return e.status === "completed" && e.requested === 1001 && e.admitted === 1000 &&
    e.refused.length === 1 && e.refused[0]![0] === 1000 && /agent-count cap of 1000/.test(e.refused[0]![1]) &&
    e.dispatched === 1000 && e.journalDispatch === 1000 && e.journalSettle === 1000 && !e.overCapDispatched;
}

export const f19: Fixture = defineFixture<AgentCapEvidence>({
  id: "F19",
  subject: "5.E",
  title: "the LITERAL guest counts through the real default supervisor: 1,000 actual agent() requests all admit and dispatch; in a 1,001-request run the 1,001st is refused before dispatch with the explicit 1,000 agent-count cap error and no dispatch is written for it",
  guarantee: capHolds,
  good: literal1001,
  // Bad (measured, the spec's own pair): the literal 1,000-request run. Every call admits,
  // nothing is refused — so the "1,001st refused" guarantee rejects it.
  bad: literal1000,
  expected: async ([good]) => {
    assertStrictEqual(PER_TREE_AGENT_CAP, 1000, "F19 the per-tree agent cap is pinned at 1,000");
    const e = good!;
    assertStrictEqual(e.status, "completed", "F19 the 1,001-request run completes (the refusal is a catchable guest error)");
    assertStrictEqual(e.admitted, 1000, "F19 exactly the first 1,000 guest requests admitted and returned their real values");
    assertEqual(e.refused.map(([i]) => i), [1000], "F19 exactly the 1,001st request (index 1000) is refused");
    assert(/agent-count cap of 1000/.test(e.refused[0]![1]), `F19 the refusal is the explicit 1,000 agent-count cap error, got ${JSON.stringify(e.refused[0]![1])}`);
    assertStrictEqual(e.dispatched, 1000, "F19 the driver dispatched exactly 1,000 calls (none for the refused request)");
    assertStrictEqual(e.journalDispatch, 1000, "F19 exactly 1,000 dispatch records are journaled");
    assertStrictEqual(e.journalSettle, 1000, "F19 exactly 1,000 settle records are journaled");
    assertStrictEqual(e.lastDispatchedPrompt, "a999", "F19 the last journaled dispatch is the 1,000th request");
    assert(!e.overCapDispatched, "F19 no dispatch is written for the 1,001st request");
    assert(e.elapsedMs < 45_000, `F19 the literal 1,001-request run fits the row budget (measured ${e.elapsedMs} ms)`);

    // The literal 1,000-request run: every call admits and dispatches (the 1,000th included).
    const at = await literal1000();
    assertStrictEqual(at.status, "completed", "F19 the 1,000-request run completes");
    assertStrictEqual(at.admitted, 1000, "F19 all 1,000 guest requests admit (the 1,000th is inside the cap)");
    assertEqual(at.refused, [], "F19 the 1,000-request run refuses nothing");
    assertStrictEqual(at.dispatched, 1000, "F19 the 1,000-request run dispatches all 1,000 calls");
    assertStrictEqual(at.journalDispatch, 1000, "F19 the 1,000-request run journals 1,000 dispatches");

    // The TYPED refusal through the admission authority the supervisor delegates to: at the
    // default cap the 1,001st admission throws AgentCapExceeded ("tree", 1,000) and the
    // tree count never advances past 1,000.
    const scheduler = new Scheduler({ maxConcurrency: 4 });
    for (let i = 0; i < 1000; i++) scheduler.admitAgent({ runId: "root", treeId: "root" });
    let refusal: unknown;
    try { scheduler.admitAgent({ runId: "root", treeId: "root" }); } catch (error) { refusal = error; }
    assert(refusal instanceof AgentCapExceeded, "F19 the 1,001st admission throws the typed AgentCapExceeded");
    assertStrictEqual((refusal as AgentCapExceeded).code, "agent-cap-exceeded", "F19 the typed refusal carries the agent-cap-exceeded code");
    assertStrictEqual((refusal as AgentCapExceeded).scope, "tree", "F19 the refusal names the tree cap");
    assertStrictEqual((refusal as AgentCapExceeded).cap, 1000, "F19 the refusal reports the pinned 1,000 cap");
    assertStrictEqual(scheduler.treeCount("root"), 1000, "F19 the tree count never advances past 1,000 on the refusal");
  },
});

// --- F20 (the literal pure-item limit: 4,096 accepted, 4,097 rejected, in BOTH groups) ---

interface ItemLimitEvidence {
  readonly status: string;
  readonly length: number | undefined;
  readonly dispatchCount: number;
  readonly limitConstant: number;
}

async function runPure(label: string, kind: "parallel" | "pipeline", count: number): Promise<ItemLimitEvidence> {
  const script =
    kind === "pipeline"
      ? `async function run(){ const items = Array.from({ length: ${count} }, function(_, i){ return i; }); const out = await pipeline(items, [ function(p){ return p; } ]); return out.length; }`
      : `async function run(){ const thunks = Array.from({ length: ${count} }, function(_, i){ return function(){ return i; }; }); const out = await parallel(thunks); return out.length; }`;
  const r = await runFake(label, script);
  return { status: r.result.status, length: r.result.value as number | undefined, dispatchCount: r.harness.driver.dispatchCount(), limitConstant: MAX_GROUP_ITEMS };
}

export const f20: Fixture = defineFixture<ItemLimitEvidence>({
  id: "F20",
  subject: "5.E",
  title: "the pure-item limit is the pinned 4,096: 4,096 pure members accepted with zero agent dispatch; the 4,097th rejected — in BOTH parallel and pipeline",
  guarantee: (e) => e.limitConstant === 4096 && e.status === "completed" && e.length === 4096 && e.dispatchCount === 0,
  good: () => runPure("f20-pipeline-ok", "pipeline", 4096),
  // Bad: one member beyond the limit is rejected (still no agent dispatched).
  bad: () => runPure("f20-pipeline-over", "pipeline", 4097),
  expected: async () => {
    assertStrictEqual(MAX_GROUP_ITEMS, 4096, "F20 the pure-item limit is pinned at 4,096");
    for (const kind of ["parallel", "pipeline"] as const) {
      const ok = await runPure(`f20-${kind}-ok`, kind, 4096);
      assertStrictEqual(ok.status, "completed", `F20 ${kind}: 4,096 pure members are accepted`);
      assertStrictEqual(ok.length, 4096, `F20 ${kind}: all 4,096 members run`);
      assertStrictEqual(ok.dispatchCount, 0, `F20 ${kind}: no agent is dispatched for the pure batch`);
      const over = await runPure(`f20-${kind}-over`, kind, 4097);
      assertStrictEqual(over.status, "failed", `F20 ${kind}: the 4,097th member is rejected`);
      assertStrictEqual(over.dispatchCount, 0, `F20 ${kind}: the over-limit batch dispatches no agent`);
    }
  },
});
