// Subject 5.A — Metadata and phase (spec section 5).
//
// F1 covers metadata without a call. F13, F33 and F34 reject nonliteral metadata
// by the STATIC PREFLIGHT before evaluation (zero dispatch). F14 and F32 cover an
// undeclared and a declared member phase. F38 checks group phase inheritance and
// override, and that an undeclared group phase throws before any member starts.

import { defineFixture, type Fixture } from "./_fixture.ts";
import { assert, assertEqual, assertStrictEqual } from "./_assert.ts";
import { dispatches, runFake, settles, type Ref } from "../_harness.ts";
import { makeSupervisor, WRITE } from "../_support.ts";
import { FakeDriver } from "../../../../packages/workflow/src/drivers/fake.ts";
import { journalOf } from "../_harness.ts";

/** The effective phase a dispatch journal record carries (from the call's resolved options). */
function phaseOf(ref: Ref, index: number): unknown {
  return (dispatches(ref)[index]?.options as Record<string, unknown> | undefined)?.["phase"];
}

const META_PURE = "const meta = { phases: ['Scan'] }; async function run(){ return 1; }";
// A meta that reads the ambient clock is not a pure literal; it is rejected before
// the body runs, so "parsed + no dispatch" (F1's guarantee) fails for it.
const META_EFFECTFUL = "const meta = { phases: ['Scan'], t: Date.now() }; async function run(){ return 1; }";

export const f1: Fixture = defineFixture<Ref>({
  id: "F1",
  subject: "5.A",
  title: "pure-literal meta with no call: parsed, phase Scan recognised, zero dispatch",
  guarantee: (r) =>
    r.result.status === "completed" &&
    Boolean((r.result.meta as { phases?: string[] } | undefined)?.phases?.includes("Scan")) &&
    r.harness.driver.dispatchCount() === 0,
  good: () => runFake("f1-good", META_PURE),
  bad: () => runFake("f1-bad", META_EFFECTFUL),
  expected: ([good]) => {
    assertEqual(good!.result.meta, { phases: ["Scan"] }, "F1 meta is the declared literal");
    assertEqual(good!.harness.driver.dispatchCount(), 0, "F1 makes zero dispatch");
  },
});

// F13 / F33 / F34 each place an agent() call that WOULD dispatch if the module were
// evaluated; because the nonliteral meta is rejected by the static preflight BEFORE
// evaluation, no dispatch is ever written. The bad reference is the literal-meta
// variant, which evaluates and dispatches exactly once.
const rejectionPair = (id: string, badMeta: string, title: string): Fixture =>
  defineFixture<Ref>({
    id,
    subject: "5.A",
    title,
    guarantee: (r) => r.result.status === "failed" && r.harness.driver.dispatchCount() === 0,
    good: () => runFake(`${id.toLowerCase()}-good`, `${badMeta} async function run(){ return await agent('x'); }`),
    bad: () =>
      runFake(`${id.toLowerCase()}-bad`, "const meta = { phases: ['Scan'] }; async function run(){ return await agent('x'); }"),
    expected: ([good]) => {
      assertEqual(good!.result.status, "failed", `${id} rejects before evaluation`);
      assertEqual(dispatches(good!).length, 0, `${id} writes no dispatch`);
    },
  });

export const f13: Fixture = (() => {
  // F13 exercises every nonliteral meta FORM (function, arrow, identifier reference).
  const base = rejectionPair("F13", "const meta = () => ({ phases: [] });", "meta as a getter/function/expression is rejected before evaluation");
  return {
    ...base,
    async check() {
      await base.check();
      for (const [label, badMeta] of [
        ["function", "function meta(){ return { phases: [] }; }"],
        ["arrow", "const meta = () => ({ phases: [] });"],
        ["identifier", "const other = { phases: [] }; const meta = other;"],
      ] as const) {
        const r = await runFake(`f13-${label}`, `${badMeta} async function run(){ return await agent('x'); }`);
        assert(r.result.status === "failed", `F13 ${label} meta is rejected`);
        assertEqual(r.harness.driver.dispatchCount(), 0, `F13 ${label} meta writes no dispatch`);
      }
    },
  };
})();

export const f33: Fixture = rejectionPair(
  "F33",
  "const meta = { phases: ['Sc'+'an'] };",
  "computed-literal meta is rejected by the static preflight before evaluation",
);

export const f34: Fixture = rejectionPair(
  "F34",
  "const meta = { get phases(){ return ['Scan']; } };",
  "getter-property meta is rejected by the static preflight before evaluation",
);

const META_SCAN = "const meta = { phases: ['Scan'] };";

export const f14: Fixture = defineFixture<Ref>({
  id: "F14",
  subject: "5.A",
  title: "agent({phase:'Nope'}) with Nope not in meta.phases throws before dispatch",
  guarantee: (r) => r.result.status === "failed" && r.harness.driver.dispatchCount() === 0,
  good: () => runFake("f14-good", `${META_SCAN} async function run(){ return await agent('p', { phase: 'Nope' }); }`),
  bad: () => runFake("f14-bad", `${META_SCAN} async function run(){ return await agent('p', { phase: 'Scan' }); }`),
  expected: ([good]) => assertEqual(dispatches(good!).length, 0, "F14 writes no dispatch for an undeclared phase"),
});

/** A run that captures the effective phase each dispatch carried ON THE WIRE (req.options.phase). */
interface PhaseRun {
  readonly ref: Ref;
  readonly wire: Map<string, unknown>;
}

async function runPhases(label: string, script: string): Promise<PhaseRun> {
  const wire = new Map<string, unknown>();
  const driver = new FakeDriver({
    defaultResponse(req) {
      wire.set(req.prompt, (req.options as Record<string, unknown> | undefined)?.["phase"]);
      const idx = req.prompt === "m0" ? 0 : req.prompt === "m1" ? 1 : null;
      return { kind: "value", value: idx !== null ? idx : `fake:${req.prompt}` };
    },
  });
  const { supervisor, workRoot } = makeSupervisor(label, { fake: driver });
  const result = await supervisor.run(
    { script, scriptId: label, args: null, driverId: "fake", callerGrant: WRITE },
    WRITE,
  );
  return { ref: { result, harness: { supervisor, driver, workRoot }, records: journalOf(workRoot, result.runId) }, wire };
}

export const f32: Fixture = defineFixture<PhaseRun>({
  id: "F32",
  subject: "5.A",
  title: "agent({phase:'Scan'}) with Scan in meta.phases dispatches exactly once; the effective phase Scan is on the journal dispatch task record and the wire, and the run renders a real progress task line bound to that dispatched call",
  guarantee: (r) =>
    r.ref.result.status === "completed" && dispatches(r.ref).length === 1 && settles(r.ref).length === 1 &&
    phaseOf(r.ref, 0) === "Scan" && r.wire.get("p") === "Scan",
  good: () => runPhases("f32-good", `${META_SCAN} async function run(){ return await agent('p', { phase: 'Scan' }); }`),
  // Bad: the SAME call with an undeclared phase never dispatches (so "dispatched with phase Scan" fails).
  bad: () => runPhases("f32-bad", `${META_SCAN} async function run(){ return await agent('p', { phase: 'Nope' }); }`),
  expected: ([good]) => {
    const ref = good!.ref;
    assertStrictEqual(dispatches(ref).length, 1, "F32 dispatches exactly once");
    assertStrictEqual(settles(ref).length, 1, "F32 has exactly one settle");
    // The effective phase Scan is recorded on the journal dispatch task record and reaches the wire.
    const dispatch = dispatches(ref)[0]!;
    assertStrictEqual((dispatch.options as Record<string, unknown>)["phase"], "Scan", "F32 the journal dispatch task record carries the effective phase Scan");
    assertStrictEqual(good!.wire.get("p"), "Scan", "F32 the effective phase Scan reaches the driver on the wire");
    // Render the ACTUAL progress card through the supervisor's own status path (authenticated
    // by the run capability) and read the displayed task line it produced for this run. The
    // line is bound to the dispatched Scan call: its harness and resolved model/effort equal
    // the call's journaled driver/model/effort (the agent-call phase is not a progress-card
    // field per spec 9.8, so phase fidelity stays on the journal task record and the wire).
    const card = ref.harness.supervisor.status(ref.result.runId, ref.result.capabilityToken);
    assertStrictEqual(card.tasks.length, 1, "F32 the run renders exactly one task line");
    const task = card.tasks[0]!;
    assertStrictEqual(task.harness, dispatch.driver, "F32 the rendered task line names the dispatched call's harness");
    assertStrictEqual(task.model, dispatch.model, "F32 the rendered task line's model equals the dispatched call's resolved model");
    assertStrictEqual(task.effort, dispatch.effort, "F32 the rendered task line's effort equals the dispatched call's resolved effort");
    assertStrictEqual(card.runId, ref.result.runId, "F32 the rendered card is this run's");
  },
});

const META_TWO_PHASES = "const meta = { phases: ['Scan','Check'] };";
// Member 0 inherits the group phase 'Scan'; member 1 overrides to 'Check'.
const PARALLEL_GROUP = `${META_TWO_PHASES} async function run(){ return await parallel([()=>agent('m0'), ()=>agent('m1', { phase: 'Check' })], { phase: 'Scan' }); }`;
const PIPELINE_GROUP = `${META_TWO_PHASES} async function run(){ return await pipeline([0,1], [ (prev, orig)=>agent('m'+orig, orig === 1 ? { phase: 'Check' } : {}) ], { phase: 'Scan' }); }`;

/** The journal phases of the two group members in slot order (call-0, call-1). */
function slotPhases(ref: Ref): unknown[] {
  return dispatches(ref)
    .slice()
    .sort((a, b) => a.opId.localeCompare(b.opId))
    .map((d) => (d.options as Record<string, unknown>)["phase"]);
}

export const f38: Fixture = defineFixture<PhaseRun>({
  id: "F38",
  subject: "5.A",
  title: "group phase inheritance/override across parallel AND pipeline (member 0 inherits, member 1 overrides); exactly two dispatches with phases [Scan, Check]; an undeclared group phase throws before any member",
  guarantee: (r) =>
    r.ref.result.status === "completed" &&
    dispatches(r.ref).length === 2 &&
    JSON.stringify(r.ref.result.value) === JSON.stringify([0, 1]) &&
    JSON.stringify(slotPhases(r.ref)) === JSON.stringify(["Scan", "Check"]) &&
    r.wire.get("m0") === "Scan" && r.wire.get("m1") === "Check",
  good: () => runPhases("f38-parallel", PARALLEL_GROUP),
  // Bad: an undeclared parallel group phase throws at group entry, before any member.
  bad: () => runPhases("f38-parallel-bad", `${META_TWO_PHASES} async function run(){ return await parallel([()=>agent('m0'), ()=>agent('m1')], { phase: 'Nope' }); }`),
  expected: async ([parallelRun]) => {
    assertEqual(parallelRun!.ref.result.value, [0, 1], "F38 parallel members fill slots in input order");
    assertEqual(slotPhases(parallelRun!.ref), ["Scan", "Check"], "F38 parallel member 0 inherits Scan, member 1 overrides to Check");
    // The pipeline group: same inherit/override, exactly two dispatches, phases [Scan, Check].
    const pipe = await runPhases("f38-pipeline", PIPELINE_GROUP);
    assertEqual(pipe.ref.result.value, [0, 1], "F38 pipeline items thread to their member indices");
    assertStrictEqual(dispatches(pipe.ref).length, 2, "F38 the pipeline group dispatches exactly two members");
    assertEqual(slotPhases(pipe.ref), ["Scan", "Check"], "F38 pipeline item 0 inherits Scan, item 1 overrides to Check");
    assertStrictEqual(pipe.wire.get("m0"), "Scan", "F38 the pipeline wire phase for item 0 is Scan");
    assertStrictEqual(pipe.wire.get("m1"), "Check", "F38 the pipeline wire phase for item 1 is Check");
    // BOTH invalid group phases throw before any member starts (zero dispatch).
    const badParallel = await runPhases("f38-bad-parallel", `${META_TWO_PHASES} async function run(){ return await parallel([()=>agent('m0'), ()=>agent('m1')], { phase: 'Nope' }); }`);
    assertStrictEqual(badParallel.ref.result.status, "failed", "F38 an undeclared parallel group phase fails the run");
    assertStrictEqual(dispatches(badParallel.ref).length, 0, "F38 an undeclared parallel group phase writes zero dispatch");
    const badPipeline = await runPhases("f38-bad-pipeline", `${META_TWO_PHASES} async function run(){ return await pipeline([0,1], [ (prev, orig)=>agent('m'+orig) ], { phase: 'Nope' }); }`);
    assertStrictEqual(badPipeline.ref.result.status, "failed", "F38 an undeclared pipeline group phase fails the run");
    assertStrictEqual(dispatches(badPipeline.ref).length, 0, "F38 an undeclared pipeline group phase writes zero dispatch");
  },
});
