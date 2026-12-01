// Subject 5.F — Child workflows (spec section 5).
//
// F21 shares admission, cancellation and accounting across a run tree, proven through
// REAL recording workflow runs: a child created by workflow() shares the parent's
// per-tree agent cap across the WHOLE tree (parent + its children), a parent stop never
// lets queued work start and asks the owning driver to cancel, and the tree-wide shared
// turn budget counts a child's worker debits — so the child's spend exhausts the shared
// turn and the next tree dispatch is refused before dispatch.
// F22 exercises the one-nesting-level rule and that the AUTHENTICATED MCP child-creation
// entry point cannot reset the nesting depth (and leaves no grandchild run-open).

import { existsSync, readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { defineFixture, type Fixture } from "./_fixture.ts";
import { assert, assertEqual, assertStrictEqual } from "./_assert.ts";
import { makeSupervisor, WRITE, BarrierDriver } from "../_support.ts";
import { makeFakeHarness } from "../_harness.ts";
import { FakeDriver } from "../../../../packages/workflow/src/drivers/fake.ts";
import { PER_TREE_AGENT_CAP, Scheduler, createSupervisorRegistration } from "@afw/workflow";

// --- Journal readers (the ACTUAL durable run state) -----------------------------

interface BudgetObs { kind: string; amount?: number; reason?: string; opId?: string }

function budgetObservations(workRoot: string, runId: string): BudgetObs[] {
  const file = path.join(workRoot, "runs", runId, "budget", "journal.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as { kind: string; observation?: BudgetObs })
    .filter((r) => r.kind === "budget-observation" && r.observation).map((r) => r.observation!);
}

function readRunOpen(workRoot: string, runId: string): { parentRunId?: string; childCredentialDigest?: string } | undefined {
  const file = path.join(workRoot, "runs", runId, "journal.jsonl");
  if (!existsSync(file)) return undefined;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as { kind: string; parentRunId?: string; childCredentialDigest?: string };
    if (row.kind === "run-open") return row;
  }
  return undefined;
}

/** The first run under `workRoot` whose run-open binds this parent (the child run). */
function findChildRun(workRoot: string, parentRunId: string): { runId: string; open: { parentRunId?: string; childCredentialDigest?: string } } | undefined {
  const runsDir = path.join(workRoot, "runs");
  if (!existsSync(runsDir)) return undefined;
  for (const runId of readdirSync(runsDir)) {
    const open = readRunOpen(workRoot, runId);
    if (open?.parentRunId === parentRunId) return { runId, open };
  }
  return undefined;
}

interface TreeEvidence {
  // A — the shared per-tree agent cap spans the WHOLE tree (parent + both children)
  readonly capValue: unknown;
  readonly capDispatched: number;
  readonly overCapRefused: boolean;
  readonly productionCap: number;
  // B — the tree-wide shared turn budget (a child's debit counts; exhaustion refuses)
  readonly budgetDispatched: number;
  readonly childDebit: number | undefined;
  readonly budgetRefusal: string | undefined;
  readonly childBoundToParent: boolean;
  // C — a parent stop never lets queued work start and asks the owning driver to cancel
  readonly poolDispatched: number;
  readonly poolMaxActive: number;
  readonly poolQueuedValue: unknown;
  readonly cancellationRequested: boolean;
}

// A — shared per-tree agent cap across parent + two children. At cap 5 the admitted
// agents are p1, p2, child-1's x and y, child-2's x (5); child-2's y is the sixth across
// the SHARED tree and is refused before dispatch (its parallel slot is null).
const A_CHILD = "async function run(){ return await parallel([()=>agent('x'),()=>agent('y')]); }";
const A_PARENT = (child: string) =>
  `async function run(){ await agent('p1'); await agent('p2'); const a = await workflow(${JSON.stringify(child)}, null, {}); const b = await workflow(${JSON.stringify(child)}, null, {}); return [a, b]; }`;

async function sharedCapAcrossTree(perTreeCap: number): Promise<Pick<TreeEvidence, "capValue" | "capDispatched" | "overCapRefused">> {
  const harness = makeFakeHarness("f21-cap");
  const result = await harness.supervisor.run(
    {
      script: A_PARENT(A_CHILD), scriptId: "f21-cap", args: null, driverId: "fake", callerGrant: WRITE,
      scheduler: new Scheduler({ maxConcurrency: 4, perTreeCap }), treeId: "shared",
    },
    WRITE,
  );
  const slots = result.value as unknown[][];
  const child2 = slots?.[1] as unknown[] | undefined;
  return {
    capValue: result.value,
    capDispatched: harness.driver.dispatchCount(),
    // The sixth agent across the shared tree (child-2's second parallel member) is refused.
    overCapRefused: Array.isArray(child2) && child2[1] === null,
  };
}

// B — the tree-wide shared turn budget. The parent worker spends 12, the child worker
// spends 8 (counted against the SAME tree budget of 20), so the child's second call is
// refused budget-exhausted before dispatch.
const B_CHILD = "async function run(){ await agent('c1'); return await agent('c2'); }";
const B_PARENT = `async function run(){ await agent('p'); return await workflow(${JSON.stringify(B_CHILD)}, null, {}); }`;

async function treeWideBudget(): Promise<Pick<TreeEvidence, "budgetDispatched" | "childDebit" | "budgetRefusal" | "childBoundToParent">> {
  const harness = makeFakeHarness("f21-budget", {
    responses: {
      p: { kind: "value", value: "p", outputTokens: 12 },
      c1: { kind: "value", value: "c1", outputTokens: 8 },
      c2: { kind: "value", value: "c2", outputTokens: 1 },
    },
  });
  const parent = await harness.supervisor.run(
    { script: B_PARENT, scriptId: "f21-budget", args: null, driverId: "fake", callerGrant: WRITE, turnIdentity: "f21-tree", budgetTotal: 20 },
    WRITE,
  );
  const obs = budgetObservations(harness.workRoot, parent.runId);
  const child = findChildRun(harness.workRoot, parent.runId);
  // The child's worker debit lands in the PARENT's shared budget journal (tree-wide).
  const childDebit = obs.find((o) => o.kind === "debit" && o.opId !== undefined && !o.opId.startsWith(parent.runId))?.amount;
  const refusal = obs.find((o) => o.kind === "admission-refused")?.reason;
  return {
    budgetDispatched: harness.driver.dispatchCount(),
    childDebit,
    budgetRefusal: refusal,
    childBoundToParent: !!child && child.open.parentRunId === parent.runId && typeof child.open.childCredentialDigest === "string",
  };
}

// C — a parent stop never lets queued work start, and asks the owning driver to cancel.
async function poolAbort(): Promise<Pick<TreeEvidence, "poolDispatched" | "poolMaxActive" | "poolQueuedValue" | "cancellationRequested">> {
  const barrier = new BarrierDriver();
  const { supervisor } = makeSupervisor("f21-abort", { fake: barrier });
  const script = "async function run(){ return await parallel([()=>agent('a'),()=>agent('b'),()=>agent('c')]); }";
  const created = await supervisor.createDetachedRun(
    { script, scriptId: "f21-abort", args: null, driverId: "fake", scheduler: new Scheduler({ maxConcurrency: 2 }), treeId: "abort-tree" },
    WRITE,
    { ceiling: WRITE, deliver: async () => {} },
  );
  await barrier.waitForActive(2); // two agents in flight; the third is queued behind the pool of two
  const active = supervisor.activeOpIds(created.runId);
  await supervisor.stop(created.runId, created.capabilityToken);
  const cancellationRequested = active.length > 0 && active.every((op) => supervisor.cancellationOf(created.runId, op) === "requested");
  barrier.releaseAll();
  const result = await created.completion;
  const slots = result.value as unknown[];
  return {
    poolDispatched: barrier.total, // the queued third agent never entered dispatch
    poolMaxActive: barrier.maxActive,
    poolQueuedValue: Array.isArray(slots) ? slots[2] : undefined,
    cancellationRequested,
  };
}

async function runF21(perTreeCap: number): Promise<TreeEvidence> {
  return {
    ...(await sharedCapAcrossTree(perTreeCap)),
    productionCap: PER_TREE_AGENT_CAP,
    ...(await treeWideBudget()),
    ...(await poolAbort()),
  };
}

export const f21: Fixture = defineFixture<TreeEvidence>({
  id: "F21",
  subject: "5.F",
  title:
    "a workflow() child shares the parent's per-tree agent cap across the whole tree; a stop never starts queued work and cancels the owning driver; a child's worker debit counts against the shared turn budget and exhaustion refuses the next dispatch",
  guarantee: (e) =>
    e.capDispatched === 5 && e.overCapRefused && e.productionCap === 1000 &&
    e.budgetDispatched === 2 && e.childDebit === 8 && e.budgetRefusal === "budget-exhausted" && e.childBoundToParent &&
    e.poolDispatched === 2 && e.poolMaxActive === 2 && e.poolQueuedValue === null && e.cancellationRequested,
  // p1, p2, child-1 x/y and child-2 x are the five admitted across the SHARED tree; the
  // sixth (child-2's second parallel member) is refused before dispatch.
  good: () => runF21(5),
  // Bad: a cap wide enough for all six admits every agent — no shared refusal.
  bad: () => runF21(8),
  expected: async ([good]) => {
    // A — the shared per-tree agent cap spans the whole tree.
    assertEqual(good!.capValue, [["fake:x", "fake:y"], ["fake:x", null]], "F21 the shared tree cap admits p1,p2,child-1 x/y,child-2 x and refuses child-2's sixth agent");
    assertStrictEqual(good!.capDispatched, 5, "F21 exactly the five admitted agents across the shared tree dispatched");
    assert(good!.overCapRefused, "F21 the sixth agent across the shared tree is refused before dispatch (null parallel slot)");
    assertStrictEqual(good!.productionCap, 1000, "F21 the production per-tree agent cap is 1,000");
    // B — the tree-wide shared turn budget counts a child's debit and refuses the next.
    assertStrictEqual(good!.budgetDispatched, 2, "F21 only the parent worker and the child's first worker dispatched (the next is budget-refused)");
    assertStrictEqual(good!.childDebit, 8, "F21 the child's worker debit (8) is charged to the parent's shared tree budget journal");
    assertStrictEqual(good!.budgetRefusal, "budget-exhausted", "F21 the child's next call is refused budget-exhausted against the exhausted shared turn");
    assert(good!.childBoundToParent, "F21 the child's run-open binds the parent run id and the child-credential digest");
    // C — a stop never starts queued work and asks the owning driver to cancel.
    assertStrictEqual(good!.poolDispatched, 2, "F21 the queued third agent never entered dispatch after the stop");
    assertStrictEqual(good!.poolMaxActive, 2, "F21 peak concurrency across the episode never exceeded the pool of two");
    assertStrictEqual(good!.poolQueuedValue, null, "F21 the queued member settled null once the tree stopped");
    assert(good!.cancellationRequested, "F21 the stop asked the owning driver to cancel each in-flight op");
  },
});

// --- F22 ------------------------------------------------------------------------

interface NestingEvidence {
  readonly value: unknown;
}

export const f22: Fixture = defineFixture<NestingEvidence>({
  id: "F22",
  subject: "5.F",
  title: "a child that calls workflow() is rejected (one nesting level); the authenticated MCP child-creation entry point cannot reset the depth and leaves no grandchild run-open",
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
    assertStrictEqual(good!.value, "child-rejected", "F22 a grandchild (nested workflow()) is rejected by the guest depth guard");

    // The AUTHENTICATED MCP child-creation entry point cannot reset the nesting depth,
    // and a refused depth-two creation leaves NO grandchild run-open.
    const { supervisor } = makeSupervisor("f22-depth", { fake: new FakeDriver() });
    const registration = createSupervisorRegistration(supervisor, WRITE);
    const createChild = (callerEvidence: string, scriptId: string) =>
      registration.handlers.workflow_run!.invoke({
        callerEvidence,
        args: { script: "async function run(){ return 1; }", scriptId, driverId: "fake" },
      } as never);

    const parent = await supervisor.run({ script: "async function run(){ return 1; }", scriptId: "p", args: null, driverId: "fake", callerGrant: WRITE }, WRITE);
    const depth1 = supervisor.childCredentialOf(parent.runId)!;
    assertStrictEqual(depth1.depth, 1, "F22 the parent mints a depth-1 child credential");

    // A depth-1 credential creates a child at depth 1 through the MCP entry point.
    const childResult = await createChild(depth1.token, "c");
    const childOutcome = childResult.outcome as { kind: string; value?: { runId?: string; status?: string } };
    assertStrictEqual(childOutcome.kind, "evidence", "F22 the depth-1 credential creates a child through the MCP entry point");
    const childRunId = childOutcome.value!.runId!;
    const depth2 = supervisor.childCredentialOf(childRunId)!;
    assertStrictEqual(depth2.depth, 2, "F22 the child's own credential is depth 2");

    // A depth-2 credential is refused by the MCP entry point and creates no grandchild run.
    const before = (await supervisor.runRegistry().list()).length;
    const refused = await createChild(depth2.token, "gc");
    const refusedOutcome = refused.outcome as { kind: string; error?: { code?: string; message?: string } };
    assertStrictEqual(refusedOutcome.kind, "failure", "F22 the MCP child-creation entry point refuses a depth-2 credential");
    assert(/maximum nesting level/.test(refusedOutcome.error?.message ?? ""), "F22 the refusal is the maximum-nesting-level rejection (the route cannot reset depth)");
    const after = (await supervisor.runRegistry().list()).length;
    assertStrictEqual(after, before, "F22 no grandchild run-open was created (the run inventory is unchanged after the refusal)");

    // The detached/MCP child-creation route also refuses a depth-2 credential.
    let detachedMessage = "";
    try {
      await supervisor.createDetachedChild(depth2.token, { script: "async function run(){ return 4; }", scriptId: "gc2", args: null, driverId: "fake" }, WRITE, async () => {});
    } catch (error) {
      detachedMessage = error instanceof Error ? error.message : String(error);
    }
    assert(/maximum nesting level/.test(detachedMessage), "F22 the detached/MCP child-creation route also refuses a depth-2 credential");
  },
});
