// Subject 5.A — Metadata and phase (spec section 5).
//
// F1 covers metadata without a call. F13, F33 and F34 reject nonliteral metadata
// by the STATIC PREFLIGHT before evaluation (zero dispatch). F14 and F32 cover an
// undeclared and a declared member phase. F38 checks group phase inheritance and
// override, and that an undeclared group phase throws before any member starts.

import { defineFixture, type Fixture } from "./_fixture.ts";
import { assert, assertEqual } from "./_assert.ts";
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

export const f32: Fixture = defineFixture<Ref>({
  id: "F32",
  subject: "5.A",
  title: "agent({phase:'Scan'}) with Scan in meta.phases dispatches; the task line records phase Scan",
  guarantee: (r) =>
    r.result.status === "completed" && dispatches(r).length === 1 && settles(r).length === 1 && phaseOf(r, 0) === "Scan",
  good: () => runFake("f32-good", `${META_SCAN} async function run(){ return await agent('p', { phase: 'Scan' }); }`),
  // Bad: the SAME call with an undeclared phase never dispatches (so "dispatched with phase Scan" fails).
  bad: () => runFake("f32-bad", `${META_SCAN} async function run(){ return await agent('p', { phase: 'Nope' }); }`),
  expected: ([good]) => {
    assertEqual(phaseOf(good!, 0), "Scan", "F32 records the effective phase Scan on the dispatch");
    assertEqual(settles(good!).length, 1, "F32 has exactly one settle");
  },
});

const META_TWO_PHASES = "const meta = { phases: ['Scan','Check'] };";
// Member 0 inherits the group phase 'Scan'; member 1 overrides to 'Check'. Each
// member returns its own index, so slot order is observable independently of phase.
const GROUP_INDEX_RESPONSES = { m0: { kind: "value" as const, value: 0 }, m1: { kind: "value" as const, value: 1 } };

async function runGroupPhase(label: string, script: string): Promise<Ref> {
  const driver = new FakeDriver({ responses: GROUP_INDEX_RESPONSES });
  const { supervisor, workRoot } = makeSupervisor(label, { fake: driver });
  const result = await supervisor.run(
    { script, scriptId: label, args: null, driverId: "fake", callerGrant: WRITE },
    WRITE,
  );
  return { result, harness: { supervisor, driver, workRoot }, records: journalOf(workRoot, result.runId) };
}

export const f38: Fixture = defineFixture<Ref>({
  id: "F38",
  subject: "5.A",
  title: "group phase inheritance/override; an undeclared group phase throws before any member",
  guarantee: (r) => {
    if (r.result.status !== "completed") return false;
    const ds = dispatches(r);
    if (ds.length !== 2) return false;
    const phases = ds
      .slice()
      .sort((a, b) => a.opId.localeCompare(b.opId))
      .map((d) => (d.options as Record<string, unknown>)["phase"]);
    return JSON.stringify(r.result.value) === JSON.stringify([0, 1]) && JSON.stringify(phases) === JSON.stringify(["Scan", "Check"]);
  },
  good: () =>
    runGroupPhase(
      "f38-good",
      `${META_TWO_PHASES} async function run(){ return await parallel([()=>agent('m0'), ()=>agent('m1', { phase: 'Check' })], { phase: 'Scan' }); }`,
    ),
  // Bad: an undeclared group phase throws at group entry, before any member starts.
  bad: () =>
    runGroupPhase(
      "f38-bad",
      `${META_TWO_PHASES} async function run(){ return await parallel([()=>agent('m0'), ()=>agent('m1')], { phase: 'Nope' }); }`,
    ),
  expected: async ([good]) => {
    assertEqual(good!.result.value, [0, 1], "F38 members fill slots in input order");
    // The undeclared group throws before any dispatch (verified as the bad reference,
    // re-asserted here on its side effect: zero dispatch).
    const bad = await runGroupPhase(
      "f38-undeclared",
      `${META_TWO_PHASES} async function run(){ return await parallel([()=>agent('m0'), ()=>agent('m1')], { phase: 'Nope' }); }`,
    );
    assertEqual(dispatches(bad).length, 0, "F38 undeclared group phase writes zero dispatch");
    // A single-stage pipeline with a group phase applies it to each item too.
    const pipe = await runGroupPhase(
      "f38-pipeline",
      `${META_TWO_PHASES} async function run(){ return await pipeline([0,1], [ (prev, orig)=>agent('m'+orig) ], { phase: 'Scan' }); }`,
    );
    assert(pipe.result.status === "completed", "F38 pipeline group phase completes");
    for (const d of dispatches(pipe)) {
      assertEqual((d.options as Record<string, unknown>)["phase"], "Scan", "F38 pipeline items inherit the group phase");
    }
  },
});
