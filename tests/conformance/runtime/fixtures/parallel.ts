// Subject 5.C — Parallel groups (spec section 5).
//
// F5 checks input-order results even under a deliberately different completion
// order. F15 and F36 exercise synchronous and asynchronous member failure while
// the barrier still resolves (never rejects) and preserves slot order.

import { defineFixture, type Fixture } from "./_fixture.ts";
import { assert, assertEqual } from "./_assert.ts";
import { dispatches, runFake, settles, type Ref } from "../_harness.ts";
import { journalOf } from "../_harness.ts";
import { engineGroupOutcomes, GatedDriver, makeSupervisor, WRITE, type GroupOutcome, type RunResult } from "../_support.ts";
import { FakeDriver, type FakeResponse } from "../../../../packages/workflow/src/drivers/fake.ts";
import type { JournalRecord } from "@afw/schemas";

interface GatedRun {
  readonly result: RunResult;
  readonly records: JournalRecord[];
}

/**
 * Run a three-member `parallel` holding all three in flight together, then release
 * them to complete in the controlled order — so slot order cannot be an artefact of
 * serial, in-order execution.
 */
async function runGated(label: string, script: string, entered: readonly string[]): Promise<GatedRun> {
  const responses: Record<string, FakeResponse> = {
    a: { kind: "value", value: "A" },
    c: { kind: "value", value: "C" },
    fail: { kind: "failure" },
  };
  const driver = new GatedDriver(responses, ["c", "a", "fail"]);
  const { supervisor, workRoot } = makeSupervisor(label, { fake: driver }, { maxConcurrency: 3 });
  const runP = supervisor.run(
    { script, scriptId: label, args: null, driverId: "fake", callerGrant: WRITE },
    WRITE,
  );
  await Promise.all(entered.map((p) => driver.waitEntered(p)));
  driver.release();
  const result = await runP;
  return { result, records: journalOf(workRoot, result.runId) };
}

const GOOD5 = "async function run(){ return await parallel([()=>agent('a'),()=>agent('fail'),()=>agent('c')]); }";
const BAD5 = "async function run(){ return await parallel([()=>agent('c'),()=>agent('a'),()=>agent('fail')]); }";

export const f5: Fixture = defineFixture<GatedRun>({
  id: "F5",
  subject: "5.C",
  title: "parallel fills slots in INPUT order under a controlled COMPLETION order; a failing member settles null",
  guarantee: (r) => JSON.stringify(r.result.value) === JSON.stringify(["A", null, "C"]),
  good: () => runGated("f5-good", GOOD5, ["a", "fail", "c"]),
  // Bad: the SAME members in a different INPUT order fill different slots (["C","A",null]).
  bad: () => runGated("f5-bad", BAD5, ["a", "fail", "c"]),
  expected: ([good]) => {
    const rid = good!.result.runId;
    const s = good!.records.filter((r): r is Extract<JournalRecord, { kind: "settle" }> => r.kind === "settle");
    assertEqual(s.length, 3, "F5 has three settlements");
    const byOp = new Map(s.map((x) => [x.opId, x]));
    assertEqual(byOp.get(`${rid}-call-0`)!.value, "A", "F5 slot 0 is A");
    assert(byOp.get(`${rid}-call-1`)!.failure !== undefined, "F5 slot 1 (failing member) records a failure");
    assertEqual(byOp.get(`${rid}-call-1`)!.value, undefined, "F5 the failing member caches no value");
    assertEqual(byOp.get(`${rid}-call-2`)!.value, "C", "F5 slot 2 is C");
    // The completion order (c, a, fail) differs from the input/slot order.
    const settleOrder = s.slice().sort((x, y) => x.settlementOrder - y.settlementOrder).map((x) => x.opId);
    assertEqual(settleOrder, [`${rid}-call-2`, `${rid}-call-0`, `${rid}-call-1`], "F5 completion order differs from slot order");
  },
});

/** The engine's per-member outcome records as sorted `kind:index:stage:outcome` keys. */
function outcomeKeys(outcomes: readonly GroupOutcome[]): string[] {
  return outcomes.map((o) => `${o.kind}:${o.index}:${o.stage ?? "-"}:${o.outcome}`).sort();
}

/** A supervised run plus the shipped engine's per-member outcome records for the same script. */
type GroupRef = Ref & { readonly memberOutcomes: string[] };

async function withOutcomes(label: string, script: string, config: Parameters<typeof runFake>[2] = {}): Promise<GroupRef> {
  const ref = await runFake(label, script, config);
  return { ...ref, memberOutcomes: outcomeKeys((await engineGroupOutcomes(script)).outcomes) };
}

/**
 * `withOutcomes` with the members' completion order held by the test: every member in
 * `completionOrder` enters the gated driver, then they complete strictly in that order — so a
 * "settles after" observation is decided by events, never by one delay outlasting another.
 */
async function withOutcomesGated(label: string, script: string, responses: Record<string, FakeResponse>,
  completionOrder: readonly string[]): Promise<GroupRef> {
  const driver = new GatedDriver(responses, completionOrder);
  const { supervisor, workRoot } = makeSupervisor(label, { fake: driver }, { maxConcurrency: 3 });
  const runP = supervisor.run({ script, scriptId: label, args: null, driverId: "fake", callerGrant: WRITE }, WRITE);
  await Promise.all(completionOrder.map((p) => driver.waitEntered(p)));
  driver.release();
  const result = await runP;
  return {
    result, harness: { supervisor, driver: new FakeDriver({}), workRoot }, records: journalOf(workRoot, result.runId),
    memberOutcomes: outcomeKeys((await engineGroupOutcomes(script)).outcomes),
  };
}

const F15_SCRIPT = "async function run(){ return await parallel([()=>agent('a'), ()=>{ throw new Error('boom'); }]); }";
const F36_SCRIPT = "async function run(){ return await parallel([()=>agent('a'), ()=>Promise.reject(new Error('r')), ()=>agent('c')]); }";

export const f15: Fixture = defineFixture<GroupRef>({
  id: "F15",
  subject: "5.C",
  title: "parallel with a thunk that throws synchronously resolves that slot to null (no dispatch, no settle) while the sibling dispatches; the barrier never rejects; the runtime records the pure member's FAILED outcome and the sibling's value outcome",
  guarantee: (r) =>
    r.result.status === "completed" && Array.isArray(r.result.value) &&
    (r.result.value as unknown[])[0] === "fake:a" && (r.result.value as unknown[])[1] === null &&
    dispatches(r).length === 1 && settles(r).length === 1 &&
    JSON.stringify(r.memberOutcomes) === JSON.stringify(["parallel:0:-:value", "parallel:1:-:failed"]),
  good: () => withOutcomes("f15-good", F15_SCRIPT),
  // Bad: both members are agent calls, so slot 1 is a value, not null (and no failed record).
  bad: () => withOutcomes("f15-bad", "async function run(){ return await parallel([()=>agent('a'), ()=>agent('b')]); }"),
  expected: async ([good]) => {
    assertEqual(good!.result.value, ["fake:a", null], "F15 the throwing thunk's slot is null, slot 0 unaffected");
    // The runtime's per-member outcome RECORDS (the shipped engine's ordered group events):
    // the pure throwing member is recorded FAILED at slot 1, the agent member as a value at slot 0.
    assertEqual(good!.memberOutcomes, ["parallel:0:-:value", "parallel:1:-:failed"], "F15 the pure throwing member's failure is recorded at its slot (not inferred from the null)");
    // The group's RECORDED outcome: the live sibling dispatched AND settled with its real
    // value, while the throwing thunk contributed NEITHER a dispatch NOR a settle (a
    // synchronous thunk failure makes no agent call, so it leaves no journal entry).
    const ds = dispatches(good!);
    const ss = settles(good!);
    assertEqual(ds.map((d) => d.prompt), ["a"], "F15 exactly the live sibling (a) dispatched; the throwing thunk recorded no dispatch");
    assertEqual(ss.length, 1, "F15 exactly one settlement is recorded (the throwing thunk records none)");
    const sibling = ss.find((s) => s.opId === ds[0]!.opId);
    assert(sibling !== undefined, "F15 the sole settlement binds to the live sibling's dispatch");
    assertEqual(sibling!.value, "fake:a", "F15 the live sibling settled with its real value");
    assert(sibling!.failure === undefined, "F15 the live sibling settled as a value, not a failure (the failure belongs to the unrecorded throwing slot)");
    // Position reference: moving the throw to slot 0 moves the null to slot 0 (slot order is tracked).
    const flipped = await runFake("f15-flip", "async function run(){ return await parallel([()=>{ throw new Error('boom'); }, ()=>agent('a')]); }");
    assertEqual(flipped.result.value, [null, "fake:a"], "F15 the null tracks the throwing member's slot, not a fixed position");
    // The flipped run likewise records only the live sibling — the throwing slot leaves no entry.
    assertEqual(dispatches(flipped).map((d) => d.prompt), ["a"], "F15 the flipped run records only the live sibling's dispatch");
    assertEqual(settles(flipped).length, 1, "F15 the flipped run records exactly one settlement (the throwing thunk records none)");
  },
});

export const f36: Fixture = defineFixture<GroupRef>({
  id: "F36",
  subject: "5.C",
  title: "parallel with a rejecting-promise thunk resolves to null; a held sibling proves the barrier is not a race; the runtime records the rejecting member's FAILED outcome and both siblings' value outcomes",
  guarantee: (r) =>
    r.result.status === "completed" && JSON.stringify(r.result.value) === JSON.stringify(["fake:a", null, "fake:c"]) &&
    JSON.stringify(r.memberOutcomes) === JSON.stringify(["parallel:0:-:value", "parallel:1:-:failed", "parallel:2:-:value"]),
  // `c` is held at the driver until `a` has completed, so the held sibling cannot win a race.
  good: () =>
    withOutcomesGated("f36-good", F36_SCRIPT,
      { a: { kind: "value", value: "fake:a" }, c: { kind: "value", value: "fake:c" } }, ["a", "c"]),
  // Bad: all three members are agent calls, so slot 1 is a value, not null.
  bad: () => withOutcomes("f36-bad", "async function run(){ return await parallel([()=>agent('a'), ()=>agent('b'), ()=>agent('c')]); }"),
  expected: ([good]) => {
    assertEqual(good!.result.value, ["fake:a", null, "fake:c"], "F36 the rejecting thunk's slot is null; held sibling still fills its slot");
    assertEqual(good!.memberOutcomes, ["parallel:0:-:value", "parallel:1:-:failed", "parallel:2:-:value"], "F36 the rejecting member's failure is recorded at its slot (not inferred from the null)");
    // The group's RECORDED outcome: exactly the two agent members dispatched AND settled;
    // the rejecting member recorded NO settle value (a rejecting promise makes no agent
    // call, so its slot is null with no journal entry).
    const ds = dispatches(good!);
    const ss = settles(good!);
    assertEqual(ds.map((d) => d.prompt).sort(), ["a", "c"], "F36 only the two agent members dispatched (the rejecting thunk never did)");
    assertEqual(ss.length, 2, "F36 exactly two settlements are recorded (the rejecting thunk records none)");
    // Bind each recorded settle to its member's dispatch (the rejecting thunk makes no
    // agent call, so op ids are not simply the slot indices) and read its real value.
    const settleFor = (prompt: string) => {
      const dispatch = ds.find((d) => d.prompt === prompt);
      return ss.find((s) => s.opId === dispatch?.opId);
    };
    const aSettle = settleFor("a");
    const cSettle = settleFor("c");
    assert(aSettle !== undefined && cSettle !== undefined, "F36 both agent members (a and the held sibling c) recorded a settlement");
    assertEqual(aSettle!.value, "fake:a", "F36 member a settled with its real value");
    assertEqual(cSettle!.value, "fake:c", "F36 the held sibling c settled with its real value (the rejecting member left no settle)");
    assert(aSettle!.failure === undefined && cSettle!.failure === undefined, "F36 neither recorded settle is a failure; the rejecting member recorded no settle value at all");
    // The held sibling settled AFTER a — proving the barrier waited, not raced.
    assert(cSettle!.settlementOrder > aSettle!.settlementOrder && aSettle!.settlementOrder >= 0, "F36 the held sibling (c) settles after a");
  },
});
