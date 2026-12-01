// Subject 5.E — Independent limits (spec section 5).
//
// F10 pins the concurrency cap against INDEPENDENT expected values (not the runtime's
// own default function) at the synthetic CPU floor and ceiling, and proves — with a
// fixed, explicit cap — that exactly the cap dispatches simultaneously while the
// excess QUEUES and every queued call eventually runs. F19 drives the LITERAL
// 1,000/1,001 guest agent() requests through the integrated scheduler (the 1,001st
// refused before dispatch). F20 drives the LITERAL 4,096/4,097 PURE (no-agent)
// members in BOTH parallel and pipeline, proving the item limit is independent of the
// agent cap (no agent dispatched).

import { defineFixture, type Fixture } from "./_fixture.ts";
import { assert, assertEqual, assertStrictEqual } from "./_assert.ts";
import { journalOf, makeFakeHarness, recordsOfKind, runFake } from "../_harness.ts";
import { BarrierDriver, freshWorkRoot, gitDouble, HOST_OS, WRITE, type RunResult } from "../_support.ts";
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

async function runBarrier(label: string, fanout: number, cap: number): Promise<BarrierEvidence> {
  const thunks = Array.from({ length: fanout }, (_, i) => `()=>agent('j${i}')`).join(",");
  const script = `async function run(){ return await parallel([${thunks}]); }`;
  const workRoot = freshWorkRoot(label);
  const driver = new BarrierDriver();
  const supervisor = new Supervisor({ workRoot, drivers: { fake: driver }, gitRunner: gitDouble(), hostOS: HOST_OS, maxConcurrency: cap });
  const runP: Promise<RunResult> = supervisor.run(
    { script, scriptId: label, args: null, driverId: "fake", callerGrant: WRITE },
    WRITE,
  );
  await driver.waitForActive(cap);
  const simultaneousAtBarrier = driver.active;
  driver.releaseAll();
  const result = await runP;
  return { maxActive: driver.maxActive, cap, fanout, total: driver.total, simultaneousAtBarrier, value: result.value };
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
  },
});

// --- F19 (the literal per-tree agent cap: 1,000 admitted, the 1,001st refused) -----

interface AgentCapEvidence {
  /** The pinned cap constant the default supervisor uses (PER_TREE_AGENT_CAP). */
  readonly capConstant: number;
  /** The cumulative admitted count across the tree after the boundary run (expected 1,000). */
  readonly treeCountAfter: number;
  /** Driver dispatches the boundary run issued. */
  readonly dispatched: number;
  /** Journal `dispatch` records the boundary run wrote. */
  readonly journalDispatch: number;
  /** Null slots in the boundary run's result (an agent refused BEFORE dispatch). */
  readonly refusedSlots: number;
  /** Non-null slots in the boundary run's result (an agent admitted and dispatched). */
  readonly admittedSlots: number;
  readonly status: string;
}

/**
 * Drive the LITERAL per-tree boundary through the real DEFAULT supervisor, using the
 * DEFAULT per-tree cap (PER_TREE_AGENT_CAP = 1,000). The exact admission authority the
 * supervisor delegates to (`scheduler.admitAgent`) is genuinely advanced to `preload`
 * through that identical method — consuming `preload` of the tree's 1,000-agent budget —
 * and the supervisor then runs a two-agent fan-out SHARING that scheduler. With
 * `preload = 999` the 1,000th agent admits and dispatches while the 1,001st crosses the
 * cap and is refused before dispatch (a null slot, zero dispatch for it). The journal
 * never grows large, so the boundary is exercised end to end without a slow fan-out.
 */
async function runBoundary(label: string, preload: number): Promise<AgentCapEvidence> {
  const harness = makeFakeHarness(label);
  // No perTreeCap override => the DEFAULT PER_TREE_AGENT_CAP (1,000), the production cap.
  const scheduler = new Scheduler({ maxConcurrency: 8 });
  for (let i = 0; i < preload; i++) scheduler.admitAgent({ runId: "root", treeId: "root" });
  const result = await harness.supervisor.run(
    {
      script: "async function run(){ return await parallel([()=>agent('a0'), ()=>agent('a1')]); }",
      scriptId: label, args: null, driverId: "fake", callerGrant: WRITE, scheduler, treeId: "root",
    },
    WRITE,
  );
  const slots = result.value as unknown[];
  return {
    capConstant: PER_TREE_AGENT_CAP,
    treeCountAfter: scheduler.treeCount("root"),
    dispatched: harness.driver.dispatchCount(),
    journalDispatch: recordsOfKind(journalOf(harness.workRoot, result.runId), "dispatch").length,
    refusedSlots: slots.filter((s) => s === null).length,
    admittedSlots: slots.filter((s) => s !== null).length,
    status: result.status,
  };
}

export const f19: Fixture = defineFixture<AgentCapEvidence>({
  id: "F19",
  subject: "5.E",
  title: "the per-tree agent cap is the pinned 1,000: through the real default supervisor the 1,000th agent admits and dispatches and the 1,001st is refused before dispatch (its slot is null, zero dispatch); AgentCapExceeded is the typed refusal and the count never advances past 1,000",
  guarantee: (e) =>
    e.capConstant === 1000 && e.status === "completed" && e.treeCountAfter === 1000 &&
    e.admittedSlots === 1 && e.refusedSlots === 1 && e.dispatched === 1 && e.journalDispatch === 1,
  // The 1,000th admits+dispatches and the 1,001st is refused before dispatch (null slot).
  good: () => runBoundary("f19-boundary", 999),
  // Bad: a genuine UNDER-cap run (the authority advanced only to 998), so BOTH calls admit
  // and dispatch and no slot is refused — a real run, not a fabricated admission observation.
  bad: () => runBoundary("f19-under", 998),
  expected: async ([good]) => {
    assertStrictEqual(PER_TREE_AGENT_CAP, 1000, "F19 the per-tree agent cap is pinned at 1,000");
    // The integrated boundary through the real default supervisor at the default cap.
    assertStrictEqual(good!.treeCountAfter, 1000, "F19 the tree admitted exactly 1,000 agents before refusing");
    assertStrictEqual(good!.admittedSlots, 1, "F19 the 1,000th agent admitted and returned a value");
    assertStrictEqual(good!.refusedSlots, 1, "F19 the 1,001st agent is refused before dispatch (its slot is null)");
    assertStrictEqual(good!.dispatched, 1, "F19 exactly the admitted 1,000th agent dispatched through the supervisor");
    assertStrictEqual(good!.journalDispatch, 1, "F19 exactly one dispatch is journaled (the refused 1,001st wrote none)");
    assertStrictEqual(good!.status, "completed", "F19 the run completes (parallel never rejects on the refusal)");

    // The TYPED refusal, through the exact admission authority the supervisor delegates to:
    // at the default cap the 1,001st admission throws AgentCapExceeded ("tree", 1,000) and
    // the tree count never advances past 1,000.
    const scheduler = new Scheduler({ maxConcurrency: 4 });
    for (let i = 0; i < 1000; i++) scheduler.admitAgent({ runId: "root", treeId: "root" });
    let refusal: unknown;
    try { scheduler.admitAgent({ runId: "root", treeId: "root" }); } catch (error) { refusal = error; }
    assert(refusal instanceof AgentCapExceeded, "F19 the 1,001st admission throws the typed AgentCapExceeded");
    assertStrictEqual((refusal as AgentCapExceeded).code, "agent-cap-exceeded", "F19 the typed refusal carries the agent-cap-exceeded code");
    assertStrictEqual((refusal as AgentCapExceeded).scope, "tree", "F19 the refusal names the tree cap");
    assertStrictEqual((refusal as AgentCapExceeded).cap, 1000, "F19 the refusal reports the pinned 1,000 cap");
    assertStrictEqual(scheduler.treeCount("root"), 1000, "F19 the tree count never advances past 1,000 on the refusal");

    // A representative fan-out proves the supervisor admits AND dispatches every call across
    // a real multi-call run, none dropped (the cap admits a healthy fan-out under the default).
    const harness = makeFakeHarness("f19-fanout");
    const thunks = Array.from({ length: 64 }, (_, i) => `()=>agent('a${i}')`).join(",");
    const fanResult = await harness.supervisor.run(
      { script: `async function run(){ return await parallel([${thunks}]); }`, scriptId: "f19-fanout", args: null, driverId: "fake", callerGrant: WRITE, treeId: "root" },
      WRITE,
    );
    const fanSlots = fanResult.value as unknown[];
    assertStrictEqual(fanResult.status, "completed", "F19 a 64-agent fan-out completes under the default cap");
    assertStrictEqual(fanSlots.filter((s) => s === null).length, 0, "F19 every admitted agent ran (none refused, none dropped)");
    assertStrictEqual(harness.driver.dispatchCount(), 64, "F19 the supervisor dispatched all 64 admitted agents");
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
