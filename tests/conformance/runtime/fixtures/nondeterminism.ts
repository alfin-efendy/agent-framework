// Subject 5.H — Nondeterminism (spec section 5).
//
// F8 and F35 check whole-module rejection for direct AND indirect ambient access by
// the static preflight, before any dispatch. F35 additionally proves the rejection
// spans the whole module even when the banned use is reached only AFTER an earlier
// valid agent() call (so the first call never runs), with a safe local array-index
// read as the control that DOES run.

import { defineFixture, type Fixture } from "./_fixture.ts";
import { assert, assertEqual } from "./_assert.ts";
import { runFake, type Ref } from "../_harness.ts";

const rejected = (r: Ref): boolean => r.result.status === "failed" && r.harness.driver.dispatchCount() === 0;

export const f8: Fixture = defineFixture<Ref>({
  id: "F8",
  subject: "5.H",
  title: "banned nondeterminism (direct and indirect) is rejected before any dispatch",
  guarantee: rejected,
  good: () =>
    Promise.all([
      runFake("f8-date", "async function run(){ const t = Date.now(); return await agent('x'); }"),
      runFake("f8-indirect", "async function run(){ const t = (new Date(0)).constructor.now(); return await agent('x'); }"),
      runFake("f8-argless", "async function run(){ const d = new Date(); return await agent('x'); }"),
      runFake("f8-rand", "async function run(){ const r = Math.random(); return await agent('x'); }"),
      runFake("f8-timer", "async function run(){ setTimeout(function(){}, 0); return await agent('x'); }"),
    ]),
  // Bad: new Date(ms) uses NO ambient nondeterminism and completes with one dispatch.
  bad: () => runFake("f8-bad", "async function run(){ const d = new Date(1700000000000); return await agent('x'); }"),
  expected: async ([first]) => {
    assertEqual(first!.result.status, "failed", "F8 a direct Date.now() is rejected");
    const bad = await runFake("f8-ok", "async function run(){ const d = new Date(1700000000000); return await agent('x'); }");
    assert(bad.result.status === "completed", "F8 the control (new Date(ms)) completes");
    assertEqual(bad.harness.driver.dispatchCount(), 1, "F8 the control dispatches exactly once");
  },
});

export const f35: Fixture = defineFixture<Ref>({
  id: "F35",
  subject: "5.H",
  title: "a banned use AFTER a valid agent() call rejects the whole module; the first call never runs (control runs)",
  guarantee: rejected,
  good: () =>
    Promise.all([
      // A direct Date.now() placed AFTER a valid call: the whole module is rejected.
      runFake("f35-direct", "async function run(){ await agent('v'); return Date.now(); }"),
      // Aliasing ambient Math then a computed member read: rejected (aliasing).
      runFake("f35-alias", "async function run(){ await agent('v'); const M = Math; return M['random'](); }"),
    ]),
  // Bad (control): a safe local array-index read after a valid call runs normally.
  bad: () => runFake("f35-control", "async function run(){ await agent('v'); const arr = [1, 2, 3]; return arr[1]; }"),
  expected: async ([direct]) => {
    assertEqual(direct!.result.status, "failed", "F35 a banned use after a call rejects the module");
    assertEqual(direct!.harness.driver.dispatchCount(), 0, "F35 the earlier valid call never runs");
    const control = await runFake("f35-control-run", "async function run(){ await agent('v'); const arr = [1, 2, 3]; return arr[1]; }");
    assert(control.result.status === "completed", "F35 the safe array-index control completes");
    assertEqual(control.result.value, 2, "F35 the control returns the array-index value");
    assertEqual(control.harness.driver.dispatchCount(), 1, "F35 the control dispatches its one valid call");
  },
});
