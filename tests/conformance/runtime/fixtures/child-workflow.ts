// Subject 5.F — Child workflows (spec section 5).
//
// F21 runs one run per limit: a parent and two workflow() children share a pool of two
// and a stop cancels each active owning driver while the queued sibling never starts;
// the literal 400 + 300 + 300 tree calls admit and call 1,001 is refused; a shared turn
// across separate roots refuses a sibling top-level run's call budget-exhausted.
// F22 exercises the one-nesting-level rule through the guest guard, the authenticated
// CLI child-worker route and the mounted MCP workflow_run endpoint (no grandchild run-open).

import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { defineFixture, type Fixture } from "./_fixture.ts";
import { assert, assertEqual, assertStrictEqual } from "./_assert.ts";
import { HoldDriver, makeSupervisor, RecordingGitRunner, tick, WRITE } from "../_support.ts";
import { journalOf, makeFakeHarness, recordsOfKind } from "../_harness.ts";
import { FakeDriver } from "../../../../packages/workflow/src/drivers/fake.ts";
import { PER_TREE_AGENT_CAP, Scheduler, SupervisorIpcServer, createInProcessServer, createSupervisorMcpFamily } from "@afw/workflow";
import { Cli, type SupervisorDialer } from "@afw/cli";
import { AfwServer } from "@afw/server";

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

// --- F21 (three separate runs, one per limit) --------------------------------------
//
// Pool leg: a parent with two workflow() children fills a shared pool of two (the
// parent's worker and one child's worker are held in flight, each on its OWN recording
// driver) while the sibling child's call queues; stopping the parent asks EACH active
// owning driver to cancel its op (per-driver cancel logs; the run's default driver is
// never asked) and the queued sibling call never dispatches.
// Cap leg: the LITERAL per-tree counts through the default supervisor — 400 parent, 300
// child and 300 sibling-child agent() calls admit (1,000 across the tree) and call 1,001
// is refused before dispatch; both children's run-opens bind the parent and the child
// credential digest.
// Budget leg: one shared turn of 20 across separate ROOTS — a host-turn run (its
// recorded final cumulative reading 5, F28's host 3/5/5), a parent worker (7, F28's
// 4/7/7) and the parent's workflow() child worker (8, F28's 2/8/8) — so a SIBLING
// top-level run's new call is refused `budget-exhausted` with zero dispatch while pool
// slots are free and no stop was issued. (The host's consumption is a recorded host-turn
// run: the supervisor has no probed host-usage feed to attach, spec 6.2.)

interface PoolEvidence {
  readonly stopped: boolean;
  readonly peakInFlight: number;
  readonly queuedAtStop: number;
  readonly parentDispatched: boolean;
  readonly activeChildDispatched: number;
  readonly queuedChildDispatched: boolean;
  readonly parentCancels: number;
  readonly activeChildCancels: number;
  readonly queuedChildCancels: number;
  readonly defaultCancels: number;
  readonly queuedSlot: unknown;
}

interface CapEvidence {
  readonly status: string;
  readonly value: unknown;
  readonly dispatched: number;
  readonly perRun: number[];
  readonly childrenBound: boolean;
  readonly overCapDispatched: boolean;
}

interface BudgetEvidence {
  readonly debits: Array<[string, number]>;
  readonly refusalReason: string | undefined;
  readonly siblingValue: unknown;
  readonly siblingDispatches: number;
  readonly dispatchedPrompts: string[];
  readonly childBound: boolean;
  readonly spent: number | undefined;
  readonly total: number | undefined;
}

interface TreeEvidence {
  readonly productionCap: number;
  readonly pool: PoolEvidence;
  readonly cap: CapEvidence;
  readonly budget: BudgetEvidence;
}

/** A hold driver that also records whether (and how often) it was dispatched. */
function holdOf(id: string): HoldDriver & { dispatches: number } {
  const hold = new HoldDriver(id) as HoldDriver & { dispatches: number };
  hold.dispatches = 0;
  const dispatch = hold.dispatch.bind(hold);
  hold.dispatch = (req) => { hold.dispatches += 1; return dispatch(req); };
  return hold;
}

async function poolLeg(stop: boolean): Promise<PoolEvidence> {
  const parentHold = holdOf("parent-hold");
  const childA = holdOf("child-a-hold");
  const childB = holdOf("child-b-hold");
  const defaultDriver = holdOf("fake");
  const { supervisor } = makeSupervisor("f21-pool", { fake: defaultDriver, "parent-hold": parentHold, "child-a-hold": childA, "child-b-hold": childB });
  const child = (driver: string) =>
    `async function run(){ try { return await agent('${driver}', { driver: '${driver}' }); } catch (e) { return 'refused:' + String(e && e.message || e); } }`;
  const script =
    `async function run(){ return await parallel([()=>agent('parent', { driver: 'parent-hold' }), ` +
    `()=>workflow(${JSON.stringify(child("child-a-hold"))}, null, {}), ()=>workflow(${JSON.stringify(child("child-b-hold"))}, null, {})]); }`;
  // The configured shared pool of two (the per-tree agent cap stays the production default).
  const scheduler = new Scheduler({ maxConcurrency: 2 });
  const created = await supervisor.createDetachedRun(
    { script, scriptId: "f21-pool", args: null, driverId: "fake", scheduler, treeId: "f21-pool-tree" },
    WRITE,
    { ceiling: WRITE, deliver: async () => {} },
  );
  await parentHold.whenDispatched();
  await Promise.race([childA.whenDispatched(), childB.whenDispatched()]);
  for (let i = 0; i < 5000 && scheduler.queueDepth() < 1; i++) await tick();
  const queuedAtStop = scheduler.queueDepth();
  const active = childA.dispatches > 0 ? childA : childB;
  const queued = active === childA ? childB : childA;
  if (stop) await supervisor.stop(created.runId, created.capabilityToken);
  for (const hold of [parentHold, childA, childB, defaultDriver]) hold.releaseWith(`released:${hold.id}`);
  const result = await created.completion;
  const slots = (result.value ?? []) as unknown[];
  return {
    stopped: stop,
    peakInFlight: scheduler.peakInFlight(),
    queuedAtStop,
    parentDispatched: parentHold.dispatches === 1,
    activeChildDispatched: active.dispatches,
    queuedChildDispatched: queued.dispatches > 0,
    parentCancels: parentHold.cancelled.length,
    activeChildCancels: active.cancelled.length,
    queuedChildCancels: queued.cancelled.length,
    defaultCancels: defaultDriver.cancelled.length,
    queuedSlot: slots[queued === childA ? 1 : 2],
  };
}

const CAP_CHILD = (prefix: string) =>
  `async function run(){ let n = 0; for (let i = 0; i < 300; i++) { if ((await agent('${prefix}' + i)) === 'fake:${prefix}' + i) { n++; } } return n; }`;
const CAP_PARENT =
  "async function run(){ let p = 0; for (let i = 0; i < 400; i++) { if ((await agent('p' + i)) === 'fake:p' + i) { p++; } }" +
  ` const child = await workflow(${JSON.stringify(CAP_CHILD("c"))}, null, {});` +
  ` const sibling = await workflow(${JSON.stringify(CAP_CHILD("s"))}, null, {});` +
  " let refused = null; try { await agent('p-1001'); } catch (e) { refused = String(e && e.message || e); }" +
  " return { parent: p, child: child, sibling: sibling, refused: refused }; }";

/** Every run under a work root whose run-open binds `parentRunId`. */
function childRunsOf(workRoot: string, parentRunId: string): Array<{ runId: string; open: { parentRunId?: string; childCredentialDigest?: string } }> {
  const runsDir = path.join(workRoot, "runs");
  if (!existsSync(runsDir)) return [];
  return readdirSync(runsDir).sort().flatMap((runId) => {
    const open = readRunOpen(workRoot, runId);
    return open?.parentRunId === parentRunId ? [{ runId, open }] : [];
  });
}

async function capLeg(): Promise<CapEvidence> {
  const harness = makeFakeHarness("f21-cap");
  const result = await harness.supervisor.run(
    { script: CAP_PARENT, scriptId: "f21-cap", args: null, driverId: "fake", callerGrant: WRITE },
    WRITE,
  );
  const children = childRunsOf(harness.workRoot, result.runId);
  const dispatchesOf = (runId: string) => recordsOfKind(journalOf(harness.workRoot, runId), "dispatch");
  return {
    status: result.status,
    value: result.value,
    dispatched: harness.driver.dispatchCount(),
    perRun: [result.runId, ...children.map((c) => c.runId)].map((id) => dispatchesOf(id).length),
    childrenBound: children.length === 2 && children.every((c) => typeof c.open.childCredentialDigest === "string" && c.open.childCredentialDigest.length > 0),
    overCapDispatched: dispatchesOf(result.runId).some((d) => d.prompt === "p-1001"),
  };
}

async function budgetLeg(): Promise<BudgetEvidence> {
  const prompts: string[] = [];
  const harness = makeFakeHarness("f21-budget", {
    responses: {
      host: { kind: "value", value: "host", outputTokens: 5 },
      "worker-a": { kind: "value", value: "a", outputTokens: 7 },
      "worker-b": { kind: "value", value: "b", outputTokens: 8 },
      sibling: { kind: "value", value: "sibling", outputTokens: 1 },
    },
  }, { maxConcurrency: 4 });
  const fake = harness.driver;
  const dispatch = fake.dispatch.bind(fake);
  fake.dispatch = (req) => { prompts.push(req.prompt); return dispatch(req); };
  const turn = { turnIdentity: "f21-shared-turn", budgetTotal: 20 };
  const host = await harness.supervisor.run(
    { script: "async function run(){ return await agent('host'); }", scriptId: "f21-host", args: null, driverId: "fake", callerGrant: WRITE, ...turn },
    WRITE,
  );
  const parent = await harness.supervisor.run(
    { script: `async function run(){ await agent('worker-a'); return await workflow(${JSON.stringify("async function run(){ return await agent('worker-b'); }")}, null, {}); }`,
      scriptId: "f21-parent", args: null, driverId: "fake", callerGrant: WRITE, ...turn },
    WRITE,
  );
  const sibling = await harness.supervisor.run(
    { script: "async function run(){ try { return await agent('sibling'); } catch (e) { return 'refused:' + String(e && e.message || e); } }",
      scriptId: "f21-sibling", args: null, driverId: "fake", callerGrant: WRITE, ...turn },
    WRITE,
  );
  // The turn's ledger lives in its OWNER's budget journal (the first run of the turn).
  const obs = budgetObservations(harness.workRoot, host.runId);
  const card = harness.supervisor.status(sibling.runId, sibling.capabilityToken).budget as { spent?: number; total?: number } | null;
  const child = childRunsOf(harness.workRoot, parent.runId)[0];
  return {
    debits: obs.filter((o) => o.kind === "debit").map((o) => [o.opId ?? "", o.amount ?? -1]),
    refusalReason: obs.find((o) => o.kind === "admission-refused")?.reason,
    siblingValue: sibling.value,
    siblingDispatches: recordsOfKind(journalOf(harness.workRoot, sibling.runId), "dispatch").length,
    dispatchedPrompts: prompts,
    childBound: child !== undefined && child.open.parentRunId === parent.runId && typeof child.open.childCredentialDigest === "string",
    spent: card?.spent,
    total: card?.total,
  };
}

let f21Cap: Promise<CapEvidence> | undefined;
let f21Budget: Promise<BudgetEvidence> | undefined;

async function runF21(stop: boolean): Promise<TreeEvidence> {
  return {
    productionCap: PER_TREE_AGENT_CAP,
    pool: await poolLeg(stop),
    cap: await (f21Cap ??= capLeg()),
    budget: await (f21Budget ??= budgetLeg()),
  };
}

function poolHolds(p: PoolEvidence): boolean {
  return p.stopped && p.peakInFlight === 2 && p.queuedAtStop === 1 && p.parentDispatched && p.activeChildDispatched === 1 &&
    !p.queuedChildDispatched && p.parentCancels === 1 && p.activeChildCancels === 1 && p.queuedChildCancels === 0 && p.defaultCancels === 0;
}

function capHolds21(c: CapEvidence): boolean {
  const v = c.value as { parent?: number; child?: number; sibling?: number; refused?: string | null } | undefined;
  return c.status === "completed" && v?.parent === 400 && v.child === 300 && v.sibling === 300 &&
    typeof v.refused === "string" && /agent-count cap of 1000/.test(v.refused) &&
    c.dispatched === 1000 && JSON.stringify(c.perRun) === JSON.stringify([400, 300, 300]) && c.childrenBound && !c.overCapDispatched;
}

function budgetHolds(b: BudgetEvidence): boolean {
  return JSON.stringify(b.debits.map(([, amount]) => amount)) === JSON.stringify([5, 7, 8]) &&
    b.refusalReason === "budget-exhausted" && typeof b.siblingValue === "string" && b.siblingValue.includes("budget-exhausted") &&
    b.siblingDispatches === 0 && JSON.stringify(b.dispatchedPrompts) === JSON.stringify(["host", "worker-a", "worker-b"]) &&
    b.childBound && b.spent === 20 && b.total === 20;
}

export const f21: Fixture = defineFixture<TreeEvidence>({
  id: "F21",
  subject: "5.F",
  title:
    "three runs, one per limit: a parent and two workflow() children fill a shared pool of two and a stop cancels EACH active owning driver while the queued sibling call never dispatches; 400 parent + 300 child + 300 sibling-child literal calls admit and call 1,001 is refused; a shared turn of 20 across a host-turn run, a parent worker and its child worker refuses a sibling top-level run's call budget-exhausted with zero dispatch while slots are free and before any stop",
  guarantee: (e) => e.productionCap === 1000 && poolHolds(e.pool) && capHolds21(e.cap) && budgetHolds(e.budget),
  good: () => runF21(true),
  // Bad (measured): the SAME pool tree with no stop — the queued sibling call acquires
  // the freed slot and dispatches (no owning driver is asked to cancel).
  bad: () => runF21(false),
  expected: async ([good]) => {
    const { pool, cap, budget } = good!;
    assertStrictEqual(good!.productionCap, 1000, "F21 the production per-tree agent cap is 1,000");
    // Pool leg.
    assertStrictEqual(pool.peakInFlight, 2, "F21 peak concurrency across the parent and its children is the pool of two");
    assertStrictEqual(pool.queuedAtStop, 1, "F21 the sibling child's call was queued behind the full pool when the parent stopped");
    assert(pool.parentDispatched && pool.activeChildDispatched === 1, "F21 the parent worker and one child worker were in flight on their own drivers");
    assert(!pool.queuedChildDispatched, "F21 the queued sibling call never dispatched after the stop");
    assertStrictEqual(pool.parentCancels, 1, "F21 the parent's owning driver was asked to cancel its op");
    assertStrictEqual(pool.activeChildCancels, 1, "F21 the active child's owning driver was asked to cancel its op");
    assertStrictEqual(pool.queuedChildCancels, 0, "F21 the queued sibling's driver had nothing to cancel");
    assertStrictEqual(pool.defaultCancels, 0, "F21 the run's default driver was never asked to cancel (cancellation reaches the owning driver)");
    assert(typeof pool.queuedSlot === "string" && /refused:/.test(pool.queuedSlot), `F21 the queued sibling call was refused once the tree stopped (got ${JSON.stringify(pool.queuedSlot)})`);
    // Cap leg.
    assertStrictEqual(cap.status, "completed", "F21 the cap run completes");
    assertEqual(cap.perRun, [400, 300, 300], "F21 the parent, child and sibling child dispatched 400, 300 and 300 calls");
    assertStrictEqual(cap.dispatched, 1000, "F21 exactly 1,000 calls dispatched across the tree");
    const v = cap.value as { refused: string };
    assert(/agent-count cap of 1000/.test(v.refused), `F21 call 1,001 is refused with the explicit tree cap error (got ${JSON.stringify(v.refused)})`);
    assert(!cap.overCapDispatched, "F21 call 1,001 wrote no dispatch");
    assert(cap.childrenBound, "F21 both children's run-opens bind the parent run id and the child-credential digest");
    // Budget leg.
    assertEqual(budget.debits.map(([, amount]) => amount), [5, 7, 8], "F21 the shared turn records the host 5, worker A 7 and child worker B 8 once each");
    assertStrictEqual(budget.refusalReason, "budget-exhausted", "F21 the sibling top-level run's call is refused budget-exhausted");
    assert(typeof budget.siblingValue === "string" && budget.siblingValue.includes("budget-exhausted"), "F21 the sibling's guest observes the budget-exhausted refusal");
    assertStrictEqual(budget.siblingDispatches, 0, "F21 the budget refusal writes no dispatch");
    assertEqual(budget.dispatchedPrompts, ["host", "worker-a", "worker-b"], "F21 only the host, parent and child workers reached the driver (after two worker admissions the sibling is refused)");
    assert(budget.childBound, "F21 the budget child's run-open binds the parent and the child-credential digest");
    assertStrictEqual(budget.spent, 20, "F21 the shared turn's spent is 20");
    assertStrictEqual(budget.total, 20, "F21 the shared turn's total is 20");
    // Distinct admission reasons across the three limits.
    const reasons = new Set([/agent-count cap/.test(v.refused) ? "agent-cap" : "?", budget.refusalReason, /refused:/.test(String(pool.queuedSlot)) ? "stopped" : "?"]);
    assertStrictEqual(reasons.size, 3, "F21 the three limits record distinct admission reasons");
  },
});

// --- F22 ------------------------------------------------------------------------
//
// One nesting level, through every child-creation entry point: the guest depth guard
// (a child's own workflow() call is rejected), the authenticated CLI child-worker route
// (`afw run` over IPC presenting AFW_CHILD_CREDENTIAL on the distinct `create-child` op)
// and the MOUNTED MCP `workflow_run` endpoint (the shipped server's mount, schema
// validation and connection-bound caller evidence on a child-creation connection). On
// each authenticated route a depth-1 credential creates a child (the positive control at
// the same receiver) and the child's own depth-2 credential is refused with the
// maximum-nesting-level rejection — no grandchild run-open is written. A credential
// creates a child only while its parent EXECUTES (the orchestrator's active-parent
// decision): the parent holds a live dispatch while the child is created, and the child
// holds its own while its depth-2 credential is refused, so the refusal is the depth rule
// itself, never a terminal parent.

interface NestingEvidence {
  readonly guestValue: unknown;
  readonly cli: { readonly childCreated: boolean; readonly childDepth: number | undefined; readonly refusedCode: number; readonly refusedNesting: boolean; readonly grandchildren: number; readonly inventoryUnchanged: boolean;
    readonly parentLiveAtCreation: boolean; readonly childLiveAtRefusal: boolean };
  readonly mcp: { readonly childCreated: boolean; readonly childDepth: number | undefined; readonly refusedKind: string | undefined; readonly refusedNesting: boolean; readonly grandchildren: number; readonly inventoryUnchanged: boolean;
    readonly parentLiveAtCreation: boolean; readonly childLiveAtRefusal: boolean };
}

const NEST_CHILD = "async function run(){ return 1; }";
/** A run that stays LIVE (its one call is held in flight) until its driver is released. */
const HELD_RUN = "async function run(){ return await agent('hold'); }";

/** Runs under a work root whose run-open binds `parentRunId` (any depth below it). */
function runsBoundTo(workRoot: string, parentRunId: string): string[] {
  return childRunsOf(workRoot, parentRunId).map((c) => c.runId);
}

async function waitForCredential(supervisor: { childCredentialOf(runId: string): { depth: number; token: string } | undefined }, runId: string) {
  for (let i = 0; i < 5000 && !supervisor.childCredentialOf(runId); i++) await tick();
  return supervisor.childCredentialOf(runId);
}

/** The authenticated CLI child-worker route over IPC. */
async function cliNesting(): Promise<NestingEvidence["cli"]> {
  const parentHold = new HoldDriver("hold-parent");
  const childHold = new HoldDriver("fake");
  const { supervisor, workRoot } = makeSupervisor("f22-cli", { fake: childHold, "hold-parent": parentHold });
  // The parent EXECUTES (its call is held in flight) while the child is created.
  const parentRun = supervisor.run({ script: HELD_RUN, scriptId: "p", args: null, driverId: "hold-parent", callerGrant: WRITE }, WRITE);
  await parentHold.whenDispatched();
  const parentRunId = (await supervisor.runRegistry().list()).map((entry) => entry.runId).find((id) => supervisor.activeOpIds(id).length > 0)!;
  const parent = { runId: parentRunId };
  const depth1 = (await waitForCredential(supervisor, parent.runId))!;
  const server = new SupervisorIpcServer(supervisor, WRITE);
  const ipc = createInProcessServer({ authenticate: server.authenticator() });
  await server.listen(ipc);
  const dialer: SupervisorDialer = {
    dialCreate: async () => {
      let resolveHandoff!: (h: { runId: string; runCapability: string }) => void;
      const handoff = new Promise<{ runId: string; runCapability: string }>((resolve) => { resolveHandoff = resolve; });
      const client = ipc.openClient({ privateDescriptor: async (p: { runId: string; runCapability: string }) => resolveHandoff(p) });
      await client.connect();
      return { client, handoff };
    },
    dialRun: async () => { throw new Error("F22 creates children only"); },
  };
  const scriptPath = path.join(workRoot, "child.js");
  writeFileSync(scriptPath, HELD_RUN, "utf8");
  const cliWith = (credential: string, parentRunId: string) => new Cli({
    workRoot, projectPolicy: WRITE, drivers: {}, gitRunner: new RecordingGitRunner("c".repeat(40)), dialer,
    callerChannel: "child-worker", workerEnv: { AFW_CHILD_CREDENTIAL: credential, AFW_PARENT_RUN_ID: parentRunId },
    stdout: () => undefined, stderr: () => undefined,
  });
  const parentLiveAtCreation = supervisor.activeOpIds(parent.runId).length > 0;
  const created = await cliWith(depth1.token, parent.runId).exec(["run", scriptPath, "--driver", "fake"]);
  const childRunId = /run (run-\d+): created/.exec(created.out)?.[1];
  // The child EXECUTES (its own call is held) while its depth-2 credential is presented.
  if (childRunId) await childHold.whenDispatched();
  const depth2 = childRunId ? await waitForCredential(supervisor, childRunId) : undefined;
  const childLiveAtRefusal = childRunId !== undefined && supervisor.activeOpIds(childRunId).length > 0;
  const before = (await supervisor.runRegistry().list()).length;
  const refused = depth2 ? await cliWith(depth2.token, childRunId!).exec(["run", scriptPath, "--driver", "fake"]) : { code: 0, out: "", err: "" };
  const after = (await supervisor.runRegistry().list()).length;
  childHold.releaseWith("child-done");
  parentHold.releaseWith("parent-done");
  await parentRun;
  await ipc.close();
  return {
    childCreated: childRunId !== undefined && runsBoundTo(workRoot, parent.runId).includes(childRunId),
    childDepth: depth2?.depth,
    refusedCode: refused.code,
    refusedNesting: /maximum nesting level/.test(refused.err),
    grandchildren: childRunId ? runsBoundTo(workRoot, childRunId).length : -1,
    inventoryUnchanged: after === before,
    parentLiveAtCreation, childLiveAtRefusal,
  };
}

/** The MOUNTED MCP `workflow_run` endpoint on a child-creation connection. */
async function mcpNesting(): Promise<NestingEvidence["mcp"]> {
  // `claude-cli` is a publicly selectable route id (the test driver id is reserved on the
  // public MCP route); it is backed here by the shipped fake driver.
  const parentHold = new HoldDriver("fake");
  const childHold = new HoldDriver("claude-cli");
  const { supervisor, workRoot } = makeSupervisor("f22-mcp", { fake: parentHold, "claude-cli": childHold });
  // The parent EXECUTES (its call is held in flight) while the child is created.
  const parentRun = supervisor.run({ script: HELD_RUN, scriptId: "p", args: null, driverId: "fake", callerGrant: WRITE }, WRITE);
  await parentHold.whenDispatched();
  const parentRunId = (await supervisor.runRegistry().list()).map((entry) => entry.runId).find((id) => supervisor.activeOpIds(id).length > 0)!;
  const parent = { runId: parentRunId };
  const depth1 = (await waitForCredential(supervisor, parent.runId))!;
  const server = new AfwServer();
  server.mount(createSupervisorMcpFamily(supervisor, WRITE));
  const createChild = (credential: string, scriptId: string) =>
    server.callTool("workflow_run", { script: HELD_RUN, scriptId, driverId: "claude-cli" }, {
      callerEvidence: credential,
      creation: { scope: "child", grant: WRITE as never, privateReply: { deliver: async () => {} } },
    });
  const parentLiveAtCreation = supervisor.activeOpIds(parent.runId).length > 0;
  const created = await createChild(depth1.token, "c") as { kind: string; value?: { runId?: string } };
  const childRunId = created.kind === "evidence" ? created.value?.runId : undefined;
  // The child EXECUTES (its own call is held) while its depth-2 credential is presented.
  if (childRunId) await childHold.whenDispatched();
  const depth2 = childRunId ? await waitForCredential(supervisor, childRunId) : undefined;
  const childLiveAtRefusal = childRunId !== undefined && supervisor.activeOpIds(childRunId).length > 0;
  const before = (await supervisor.runRegistry().list()).length;
  const refused = depth2 ? await createChild(depth2.token, "gc") as { kind: string; error?: { message?: string } } : undefined;
  const after = (await supervisor.runRegistry().list()).length;
  childHold.releaseWith("child-done");
  parentHold.releaseWith("parent-done");
  await parentRun;
  return {
    childCreated: childRunId !== undefined && runsBoundTo(workRoot, parent.runId).includes(childRunId),
    childDepth: depth2?.depth,
    refusedKind: refused?.kind,
    refusedNesting: /maximum nesting level/.test(refused?.error?.message ?? ""),
    grandchildren: childRunId ? runsBoundTo(workRoot, childRunId).length : -1,
    inventoryUnchanged: after === before,
    parentLiveAtCreation, childLiveAtRefusal,
  };
}

async function guestNesting(childScript: string, label: string): Promise<unknown> {
  const { supervisor } = makeSupervisor(label, { fake: new FakeDriver() });
  const parent = `async function run(){ try { return await workflow(${JSON.stringify(childScript)}, null, {}); } catch (e) { return 'child-rejected'; } }`;
  return (await supervisor.run({ script: parent, scriptId: label, args: null, driverId: "fake", callerGrant: WRITE }, WRITE)).value;
}

const GRANDCHILD_ATTEMPT = "async function run(){ return await workflow('async function run(){ return 1; }', null, {}); }";

let f22Routes: Promise<Pick<NestingEvidence, "cli" | "mcp">> | undefined;
const nestingRoutes = () => (f22Routes ??= (async () => ({ cli: await cliNesting(), mcp: await mcpNesting() }))());

function nestingHolds(e: NestingEvidence): boolean {
  return e.guestValue === "child-rejected" &&
    e.cli.childCreated && e.cli.childDepth === 2 && e.cli.refusedCode === 1 && e.cli.refusedNesting && e.cli.grandchildren === 0 && e.cli.inventoryUnchanged &&
    e.cli.parentLiveAtCreation && e.cli.childLiveAtRefusal &&
    e.mcp.childCreated && e.mcp.childDepth === 2 && e.mcp.refusedKind === "failure" && e.mcp.refusedNesting && e.mcp.grandchildren === 0 && e.mcp.inventoryUnchanged &&
    e.mcp.parentLiveAtCreation && e.mcp.childLiveAtRefusal;
}

export const f22: Fixture = defineFixture<NestingEvidence>({
  id: "F22",
  subject: "5.F",
  title: "one nesting level on every route: a child's workflow() is rejected by the guest guard; the authenticated CLI child-worker route and the MOUNTED MCP workflow_run endpoint each create a child from a depth-1 credential and refuse the child's depth-2 credential with the maximum-nesting-level rejection, writing no grandchild run-open",
  guarantee: nestingHolds,
  good: async () => ({ guestValue: await guestNesting(GRANDCHILD_ATTEMPT, "f22-nest"), ...(await nestingRoutes()) }),
  // Bad (measured): a LEAF child (no nested workflow()) succeeds and its value flows up —
  // the guest guard has nothing to reject, so the one-level guarantee is not evidenced.
  bad: async () => ({ guestValue: await guestNesting(NEST_CHILD, "f22-leaf"), ...(await nestingRoutes()) }),
  expected: ([good]) => {
    const e = good!;
    assertStrictEqual(e.guestValue, "child-rejected", "F22 a grandchild (a child's own workflow()) is rejected by the guest depth guard");
    for (const [label, r] of [["authenticated CLI child-worker route", e.cli], ["mounted MCP workflow_run endpoint", e.mcp]] as const) {
      assert(r.parentLiveAtCreation, `F22 the ${label} creates the child while its parent execution is live`);
      assert(r.childCreated, `F22 the ${label} creates a parent-bound child from a depth-1 credential (positive control)`);
      assert(r.childLiveAtRefusal, `F22 the ${label} refuses the depth-2 credential of a LIVE child (the depth rule, not a terminal parent)`);
      assertStrictEqual(r.childDepth, 2, `F22 the child created through the ${label} holds a depth-2 credential`);
      assert(r.refusedNesting, `F22 the ${label} refuses the depth-2 credential with the maximum-nesting-level rejection (the route cannot reset depth)`);
      assertStrictEqual(r.grandchildren, 0, `F22 the ${label} writes no grandchild run-open`);
      assert(r.inventoryUnchanged, `F22 the run inventory is unchanged after the ${label} refusal`);
    }
    assertStrictEqual(e.cli.refusedCode, 1, "F22 the CLI exits non-zero on the refusal");
    assertStrictEqual(e.mcp.refusedKind, "failure", "F22 the mounted MCP endpoint returns a failure outcome on the refusal");
  },
});
