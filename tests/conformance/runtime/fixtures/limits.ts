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
import { makeFakeHarness, runFake } from "../_harness.ts";
import { BarrierDriver, freshWorkRoot, gitDouble, HOST_OS, WRITE, type RunResult } from "../_support.ts";
import { AgentCapExceeded, computeConcurrency, MAX_GROUP_ITEMS, PER_TREE_AGENT_CAP, Scheduler, Supervisor } from "@afw/workflow";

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
  expected: ([good]) => {
    assertStrictEqual(good!.simultaneousAtBarrier, 3, "F10 exactly the cap (3) is held simultaneously at the barrier");
    assertStrictEqual(good!.total, 7, "F10 every queued call eventually ran (none dropped)");
    assertEqual(good!.value, Array.from({ length: 7 }, (_, i) => `fake:j${i}`), "F10 slots stay in input order regardless of the cap");
    // The CPU-derived cap matches INDEPENDENT hand-pinned oracles at the floor and ceiling.
    for (const [cpus, expected] of EXPECTED_CONCURRENCY) {
      assertStrictEqual(computeConcurrency(cpus), expected, `F10 concurrency at ${cpus} CPUs is the pinned ${expected}`);
    }
  },
});

// --- F19 (the literal per-tree agent cap: 1,000 admitted, the 1,001st refused) -----

interface AgentCapEvidence {
  readonly admitted: number;
  readonly refusedAtCap: boolean;
  readonly countStableAfterRefusal: boolean;
  readonly capConstant: number;
}

export const f19: Fixture = defineFixture<AgentCapEvidence>({
  id: "F19",
  subject: "5.E",
  title: "the per-tree agent cap is the pinned 1,000: 1,000 admits succeed and the 1,001st is refused before dispatch; the count never advances on refusal",
  // The expected boundary is the pinned literal 1,000 (independent of the runtime constant).
  guarantee: (e) => e.capConstant === 1000 && e.admitted === 1000 && e.refusedAtCap && e.countStableAfterRefusal,
  good: () => {
    const scheduler = new Scheduler({ maxConcurrency: 4 });
    let admitted = 0;
    for (let i = 0; i < 1000; i++) {
      scheduler.admitAgent({ runId: "root", treeId: "root" });
      admitted += 1;
    }
    let refused = false;
    try {
      scheduler.admitAgent({ runId: "root", treeId: "root" });
    } catch (error) {
      refused = error instanceof AgentCapExceeded;
    }
    return { admitted, refusedAtCap: refused, countStableAfterRefusal: scheduler.treeCount("root") === 1000, capConstant: PER_TREE_AGENT_CAP };
  },
  // Bad: an under-cap scheduler admits without refusing (the 1,001st is the trigger).
  bad: () => {
    const scheduler = new Scheduler({ maxConcurrency: 4 });
    scheduler.admitAgent({ runId: "root", treeId: "root" });
    return { admitted: 1000, refusedAtCap: false, countStableAfterRefusal: true, capConstant: PER_TREE_AGENT_CAP };
  },
  expected: async () => {
    assertStrictEqual(PER_TREE_AGENT_CAP, 1000, "F19 the per-tree agent cap is pinned at 1,000");
    // The LITERAL 1,000/1,001 boundary through the real admission authority the supervisor
    // delegates to: exactly 1,000 agents admit across the tree and the 1,001st is refused
    // before dispatch, the count never advancing past 1,000 on the refusal.
    const scheduler = new Scheduler({ maxConcurrency: 4 });
    for (let i = 0; i < 1000; i++) scheduler.admitAgent({ runId: "root", treeId: "root" });
    let refusedAt1001 = false;
    try { scheduler.admitAgent({ runId: "root", treeId: "root" }); } catch (error) { refusedAt1001 = error instanceof AgentCapExceeded; }
    assert(refusedAt1001, "F19 the 1,001st agent across the tree is refused before dispatch (AgentCapExceeded)");
    assertStrictEqual(scheduler.treeCount("root"), 1000, "F19 the tree count never advances past 1,000 on the refusal");

    // The INTEGRATED supervisor WIRES that refusal to a null slot BEFORE dispatch: with a
    // per-tree cap of N, a fan-out of N+1 real agent() calls dispatches exactly N and the
    // (N+1)th slot is null. The mechanism is cap-agnostic, so it is proven at a
    // representative N (the literal 1,000 boundary is established above via the authority);
    // this keeps the end-to-end run fast and deterministic under full-suite load.
    const N = 100;
    const harness = makeFakeHarness("f19-integrated");
    const thunks = Array.from({ length: N + 1 }, (_, i) => `()=>agent('a${i}')`).join(",");
    const result = await harness.supervisor.run(
      {
        script: `async function run(){ return await parallel([${thunks}]); }`, scriptId: "f19-integrated",
        args: null, driverId: "fake", callerGrant: WRITE, scheduler: new Scheduler({ maxConcurrency: 8, perTreeCap: N }), treeId: "root",
      },
      WRITE,
    );
    const slots = result.value as unknown[];
    assertStrictEqual(slots.length, N + 1, "F19 all N+1 slots are present");
    assertStrictEqual(slots.filter((s) => s === null).length, 1, "F19 exactly the (N+1)th agent is refused before dispatch (its slot is null)");
    assertStrictEqual(harness.driver.dispatchCount(), N, "F19 exactly N agents dispatched through the integrated supervisor, none dropped");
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
