// Subject 5.E — Independent limits (spec section 5).
//
// F10 pins the CPU-derived concurrency cap at its floor and ceiling: exactly the cap
// dispatches simultaneously, the excess QUEUES (none dropped), and every queued call
// eventually runs. F19 counts actual agent() requests: the per-tree cap admits its
// quota and refuses the next before dispatch. F20 counts PURE (no-agent) items,
// proving the item limit is independent of the agent cap (no agent is dispatched).

import { defineFixture, type Fixture } from "./_fixture.ts";
import { assert, assertEqual } from "./_assert.ts";
import { makeFakeHarness, runFake } from "../_harness.ts";
import { BarrierDriver, freshWorkRoot, gitDouble, HOST_OS, WRITE, type RunResult } from "../_support.ts";
import {
  AgentCapExceeded,
  defaultConcurrencyCap,
  MAX_GROUP_ITEMS,
  PER_TREE_AGENT_CAP,
  Scheduler,
  Supervisor,
} from "@afw/workflow";
import * as os from "node:os";

interface BarrierEvidence {
  readonly maxActive: number;
  readonly cap: number;
  readonly fanout: number;
  readonly total: number;
  readonly simultaneousAtBarrier: number;
  readonly value: unknown;
}

async function runBarrier(label: string, fanout: number, cap: number, maxConcurrency?: number): Promise<BarrierEvidence> {
  const thunks = Array.from({ length: fanout }, (_, i) => `()=>agent('j${i}')`).join(",");
  const script = `async function run(){ return await parallel([${thunks}]); }`;
  const workRoot = freshWorkRoot(label);
  const driver = new BarrierDriver();
  const supervisor = new Supervisor({
    workRoot,
    drivers: { fake: driver },
    gitRunner: gitDouble(),
    hostOS: HOST_OS,
    ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
  });
  const runP: Promise<RunResult> = supervisor.run(
    { script, scriptId: label, args: null, driverId: "fake", callerGrant: WRITE },
    WRITE,
  );
  const observeAt = maxConcurrency ?? cap;
  await driver.waitForActive(observeAt);
  const simultaneousAtBarrier = driver.active;
  driver.releaseAll();
  const result = await runP;
  return { maxActive: driver.maxActive, cap, fanout, total: driver.total, simultaneousAtBarrier, value: result.value };
}

export const f10: Fixture = defineFixture<BarrierEvidence>({
  id: "F10",
  subject: "5.E",
  title: "the CPU-derived concurrency cap bounds SIMULTANEOUS dispatch; excess queues and all run",
  guarantee: (e) => e.maxActive === e.cap,
  good: () => {
    const cpus = os.cpus().length || 4;
    const cap = defaultConcurrencyCap(cpus);
    return runBarrier("f10-good", cap + 4, cap);
  },
  // Bad: a cap as wide as the fan-out admits EVERY call at once, so there is no queueing.
  bad: () => {
    const cpus = os.cpus().length || 4;
    const cap = defaultConcurrencyCap(cpus);
    const fanout = cap + 4;
    return runBarrier("f10-bad", fanout, cap, fanout);
  },
  expected: ([good]) => {
    assertEqual(good!.simultaneousAtBarrier, good!.cap, "F10 exactly the cap is held simultaneously at the barrier");
    assertEqual(good!.total, good!.fanout, "F10 every queued call eventually ran (none dropped)");
    assertEqual(
      good!.value,
      Array.from({ length: good!.fanout }, (_, i) => `fake:j${i}`),
      "F10 slots stay in input order regardless of the cap",
    );
  },
});

// F19 — the per-tree agent-count cap. The authoritative cap is 1,000 across a run
// tree (proven directly on the exported Scheduler); the supervisor integration
// proves a call beyond the (injected) cap is refused before dispatch while the rest
// dispatch, none dropped.
interface CapEvidence {
  readonly admitted: number;
  readonly refusedAtCap: boolean;
  readonly countStableAfterRefusal: boolean;
}

export const f19: Fixture = defineFixture<CapEvidence>({
  id: "F19",
  subject: "5.E",
  title: "the per-tree agent cap admits its quota and refuses the next before dispatch; the rest dispatch (none dropped)",
  guarantee: (e) => e.refusedAtCap && e.admitted === PER_TREE_AGENT_CAP && e.countStableAfterRefusal,
  good: () => {
    const scheduler = new Scheduler({ maxConcurrency: 4 });
    let admitted = 0;
    for (let i = 0; i < PER_TREE_AGENT_CAP; i++) {
      scheduler.admitAgent({ runId: "root", treeId: "root" });
      admitted += 1;
    }
    let refused = false;
    try {
      scheduler.admitAgent({ runId: "root", treeId: "root" });
    } catch (error) {
      refused = error instanceof AgentCapExceeded;
    }
    return { admitted, refusedAtCap: refused, countStableAfterRefusal: scheduler.treeCount("root") === PER_TREE_AGENT_CAP };
  },
  // Bad: a fresh, UNDER-cap scheduler admits without refusing (the 1,001st was the trigger).
  bad: () => {
    const scheduler = new Scheduler({ maxConcurrency: 4 });
    scheduler.admitAgent({ runId: "root", treeId: "root" });
    return { admitted: PER_TREE_AGENT_CAP, refusedAtCap: false, countStableAfterRefusal: true };
  },
  expected: async () => {
    // Supervisor integration: with an injected small cap, the over-cap agent call is
    // refused before dispatch (its slot is null) while the rest dispatch, none dropped.
    const harness = makeFakeHarness("f19-sup");
    const script = "async function run(){ return (await parallel([()=>agent('a'),()=>agent('b'),()=>agent('c'),()=>agent('d')])); }";
    const result = await harness.supervisor.run(
      { script, scriptId: "f19-sup", args: null, driverId: "fake", callerGrant: WRITE, scheduler: new Scheduler({ maxConcurrency: 2, perTreeCap: 3 }), treeId: "t" },
      WRITE,
    );
    const slots = result.value as unknown[];
    assertEqual(slots.length, 4, "F19 all four slots are present");
    assertEqual(slots.filter((s) => s === null).length, 1, "F19 the over-cap call is refused (its slot is null)");
    assertEqual(harness.driver.dispatchCount(), 3, "F19 exactly the first three dispatched, none dropped");
  },
});

// F20 — the pure-item limit, independent of the agent cap: MAX_GROUP_ITEMS pure
// (no-agent) items are accepted and dispatch NO agent; one more is rejected.
interface ItemLimitEvidence {
  readonly status: string;
  readonly length: number | undefined;
  readonly dispatchCount: number;
  readonly error: string | undefined;
}

export const f20: Fixture = defineFixture<ItemLimitEvidence>({
  id: "F20",
  subject: "5.E",
  title: "pure (no-agent) items at the limit are accepted with zero agent dispatch; one more is rejected",
  guarantee: (e) => e.status === "completed" && e.length === MAX_GROUP_ITEMS && e.dispatchCount === 0,
  good: async () => {
    const script = `async function run(){ const items = Array.from({ length: ${MAX_GROUP_ITEMS} }, function(_, i){ return i; }); const out = await pipeline(items, [ function(p){ return p; } ]); return out.length; }`;
    const r = await runFake("f20-good", script);
    return { status: r.result.status, length: r.result.value as number, dispatchCount: r.harness.driver.dispatchCount(), error: r.result.error };
  },
  // Bad: one item beyond the limit is rejected (still no agent dispatched).
  bad: async () => {
    const script = `async function run(){ const items = Array.from({ length: ${MAX_GROUP_ITEMS + 1} }, function(_, i){ return i; }); return await pipeline(items, [ function(p){ return p; } ]); }`;
    const r = await runFake("f20-bad", script);
    return { status: r.result.status, length: undefined, dispatchCount: r.harness.driver.dispatchCount(), error: r.result.error };
  },
  expected: async ([good]) => {
    assertEqual(good!.length, MAX_GROUP_ITEMS, `F20 ${MAX_GROUP_ITEMS} pure items are accepted`);
    assertEqual(good!.dispatchCount, 0, "F20 no agent is dispatched for the pure batch");
    const over = `async function run(){ const items = Array.from({ length: ${MAX_GROUP_ITEMS + 1} }, function(_, i){ return i; }); return await pipeline(items, [ function(p){ return p; } ]); }`;
    const r = await runFake("f20-over", over);
    assert(r.result.status === "failed", "F20 one item over the limit is rejected");
    assert((r.result.error ?? "").includes("at most"), "F20 the rejection names the item limit");
    assertEqual(r.harness.driver.dispatchCount(), 0, "F20 the over-limit batch dispatches no agent");
  },
});
