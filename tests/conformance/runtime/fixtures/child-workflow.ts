// Subject 5.F — Child workflows (spec section 5).
//
// F21 shares admission, cancellation and accounting across a run tree: a child
// created by workflow() shares the parent's per-tree agent cap (so a fan-out cannot
// exceed the tree quota), and queued work never starts once the tree is stopped.
// F22 exercises the one-nesting-level rule and that the authenticated child-creation
// route cannot reset the nesting depth.

import { defineFixture, type Fixture } from "./_fixture.ts";
import { assert, assertEqual, assertStrictEqual } from "./_assert.ts";
import { makeFakeHarness } from "../_harness.ts";
import { makeSupervisor, WRITE } from "../_support.ts";
import { FakeDriver } from "../../../../packages/workflow/src/drivers/fake.ts";
import { Scheduler, SchedulerAborted } from "@afw/workflow";

const CHILD_SRC = "async function run(){ return await parallel([()=>agent('c1'),()=>agent('c2')]); }";
const parentSrc = () =>
  `async function run(){ await agent('p1'); await agent('p2'); return await workflow(${JSON.stringify(CHILD_SRC)}, null, {}); }`;

interface TreeEvidence {
  readonly childSlot1Null: boolean;
  readonly dispatchCount: number;
}

async function runSharedTree(label: string, perTreeCap: number): Promise<TreeEvidence> {
  const harness = makeFakeHarness(label);
  const result = await harness.supervisor.run(
    {
      script: parentSrc(),
      scriptId: label,
      args: null,
      driverId: "fake",
      callerGrant: WRITE,
      scheduler: new Scheduler({ maxConcurrency: 4, perTreeCap }),
      treeId: "shared",
    },
    WRITE,
  );
  const childSlots = result.value as unknown[];
  return { childSlot1Null: childSlots[1] === null, dispatchCount: harness.driver.dispatchCount() };
}

export const f21: Fixture = defineFixture<TreeEvidence>({
  id: "F21",
  subject: "5.F",
  title: "a workflow() child shares the parent's per-tree agent cap; queued work never starts after the tree stops",
  guarantee: (e) => e.childSlot1Null && e.dispatchCount === 3,
  // p1, p2 and the child's c1 are the three admitted across the SHARED tree; the
  // child's c2 is the 4th and is refused before dispatch (its slot is null).
  good: () => runSharedTree("f21-good", 3),
  // Bad: a cap wide enough for all four admits every agent — no shared refusal.
  bad: () => runSharedTree("f21-bad", 8),
  expected: async ([good]) => {
    assert(good!.childSlot1Null, "F21 the child's over-cap agent is refused across the shared tree");
    assertStrictEqual(good!.dispatchCount, 3, "F21 exactly the three admitted agents in the tree dispatched");

    // Queued work never starts once the tree is stopped (peak concurrency stays at two).
    const scheduler = new Scheduler({ maxConcurrency: 2 });
    const parentSlot = await scheduler.acquire("tree");
    const childSlot = await scheduler.acquire("tree");
    let siblingError: unknown;
    const sibling = scheduler.acquire("tree").catch((err) => {
      siblingError = err;
    });
    await Promise.resolve();
    assertStrictEqual(scheduler.queueDepth(), 1, "F21 the sibling is queued behind the full shared pool");
    scheduler.abort("tree");
    await sibling;
    assert(siblingError instanceof SchedulerAborted, "F21 the queued sibling is refused once the tree is stopped");
    parentSlot();
    childSlot();
    assertStrictEqual(scheduler.peakInFlight(), 2, "F21 peak concurrency across the episode never exceeded the pool of two");
  },
});

// --- F22 ------------------------------------------------------------------------

interface NestingEvidence {
  readonly value: unknown;
}

export const f22: Fixture = defineFixture<NestingEvidence>({
  id: "F22",
  subject: "5.F",
  title: "a child that calls workflow() is rejected (one nesting level); the authenticated child route cannot reset the depth",
  guarantee: (e) => e.value === "child-rejected",
  good: async () => {
    const { supervisor } = makeSupervisor("f22-nest", { fake: new FakeDriver() });
    const grandParentAttempt = "async function run(){ return await workflow('async function run(){ return 1; }', null, {}); }";
    const parent = `async function run(){ try { return await workflow(${JSON.stringify(grandParentAttempt)}, null, {}); } catch (e) { return 'child-rejected'; } }`;
    const result = await supervisor.run({ script: parent, scriptId: "f22-nest", args: null, driverId: "fake", callerGrant: WRITE }, WRITE);
    return { value: result.value };
  },
  // Bad: a LEAF child (no nested workflow()) succeeds and its value flows up (7, not "child-rejected").
  bad: async () => {
    const { supervisor } = makeSupervisor("f22-leaf", { fake: new FakeDriver() });
    const leafChild = "async function run(){ return 7; }";
    const leafParent = `async function run(){ return await workflow(${JSON.stringify(leafChild)}, null, {}); }`;
    const result = await supervisor.run({ script: leafParent, scriptId: "f22-leaf", args: null, driverId: "fake", callerGrant: WRITE }, WRITE);
    return { value: result.value };
  },
  expected: async ([good]) => {
    assertStrictEqual(good!.value, "child-rejected", "F22 a grandchild (nested workflow()) is rejected");
    // The authenticated child-creation route cannot reset the nesting depth.
    const { supervisor } = makeSupervisor("f22-depth", { fake: new FakeDriver() });
    const parent = await supervisor.run({ script: "async function run(){ return 1; }", scriptId: "p", args: null, driverId: "fake", callerGrant: WRITE }, WRITE);
    const depth1 = supervisor.childCredentialOf(parent.runId)!;
    assertStrictEqual(depth1.depth, 1, "F22 the parent mints a depth-1 child credential");
    const child = await supervisor.createChildRun(depth1.token, { script: "async function run(){ return 2; }", scriptId: "c", args: null, driverId: "fake" }, WRITE);
    assertStrictEqual(child.status, "completed", "F22 a depth-1 credential creates a child at depth 1");
    const depth2 = supervisor.childCredentialOf(child.runId)!;
    assertStrictEqual(depth2.depth, 2, "F22 the child's own credential is depth 2");
    let message = "";
    try {
      await supervisor.createChildRun(depth2.token, { script: "async function run(){ return 3; }", scriptId: "gc", args: null, driverId: "fake" }, WRITE);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    assert(/maximum nesting level/.test(message), "F22 the authenticated route refuses a depth-2 credential (cannot reset depth)");
  },
});
