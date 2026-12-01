// Subject 5.H — Nondeterminism (spec section 5).
//
// F8 and F35 check whole-module rejection for direct AND indirect ambient access by
// the static preflight, BEFORE evaluation. Each good script places a `log('EVAL')`
// marker at the top of its body: because the preflight rejects the whole module
// before evaluation, that marker NEVER runs (no `log.jsonl`), proving the rejection
// precedes any module-body execution — alongside a non-empty preflight diagnostic and
// zero journal dispatch. F35 additionally proves the rejection spans the module even
// when the banned use is reached only AFTER an earlier valid agent() call.

import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { defineFixture, type Fixture } from "./_fixture.ts";
import { assert, assertEqual } from "./_assert.ts";
import { runFake, type Ref } from "../_harness.ts";

/** Whether the module body ran far enough to emit its `log('EVAL')` marker. */
function moduleEvaluated(ref: Ref): boolean {
  const file = path.join(ref.harness.workRoot, "runs", ref.result.runId, "log.jsonl");
  return existsSync(file) && readFileSync(file, "utf8").includes("EVAL");
}

/** Rejected before any dispatch AND before any module-body execution. */
const rejected = (r: Ref): boolean =>
  r.result.status === "failed" && r.harness.driver.dispatchCount() === 0 && !moduleEvaluated(r);

export const f8: Fixture = defineFixture<Ref>({
  id: "F8",
  subject: "5.H",
  title: "banned nondeterminism (direct and indirect) is rejected by the preflight before evaluation (no module-body marker) and before any dispatch",
  guarantee: rejected,
  good: () =>
    Promise.all([
      runFake("f8-date", "async function run(){ log('EVAL'); const t = Date.now(); return await agent('x'); }"),
      runFake("f8-indirect", "async function run(){ log('EVAL'); const t = (new Date(0)).constructor.now(); return await agent('x'); }"),
      runFake("f8-argless", "async function run(){ log('EVAL'); const d = new Date(); return await agent('x'); }"),
      runFake("f8-rand", "async function run(){ log('EVAL'); const r = Math.random(); return await agent('x'); }"),
      runFake("f8-timer", "async function run(){ log('EVAL'); setTimeout(function(){}, 0); return await agent('x'); }"),
    ]),
  // Bad: new Date(ms) uses NO ambient nondeterminism and completes with one dispatch.
  bad: () => runFake("f8-bad", "async function run(){ const d = new Date(1700000000000); return await agent('x'); }"),
  expected: async ([first]) => {
    assertEqual(first!.result.status, "failed", "F8 a direct Date.now() is rejected");
    assert((first!.result.error ?? "").length > 0, "F8 a preflight diagnostic is surfaced");
    assert(!moduleEvaluated(first!), "F8 the module body never ran (rejected before evaluation)");
    const bad = await runFake("f8-ok", "async function run(){ const d = new Date(1700000000000); return await agent('x'); }");
    assert(bad.result.status === "completed", "F8 the control (new Date(ms)) completes");
    assertEqual(bad.harness.driver.dispatchCount(), 1, "F8 the control dispatches exactly once");
  },
});

export const f35: Fixture = defineFixture<Ref>({
  id: "F35",
  subject: "5.H",
  title: "a banned use AFTER a valid agent() call rejects the whole module before evaluation (no module-body marker, the first call never runs); a safe array-index control runs",
  guarantee: rejected,
  good: () =>
    Promise.all([
      // A direct Date.now() placed AFTER a valid call: the whole module is rejected.
      runFake("f35-direct", "async function run(){ log('EVAL'); await agent('v'); return Date.now(); }"),
      // Aliasing ambient Math then a computed member read: rejected (aliasing).
      runFake("f35-alias", "async function run(){ log('EVAL'); await agent('v'); const M = Math; return M['random'](); }"),
    ]),
  // Bad (control): a safe local array-index read after a valid call runs normally.
  bad: () => runFake("f35-control", "async function run(){ await agent('v'); const arr = [1, 2, 3]; return arr[1]; }"),
  expected: async ([direct]) => {
    assertEqual(direct!.result.status, "failed", "F35 a banned use after a call rejects the module");
    assert((direct!.result.error ?? "").length > 0, "F35 a preflight diagnostic is surfaced");
    assert(!moduleEvaluated(direct!), "F35 the module body never ran (rejected before evaluation)");
    assertEqual(direct!.harness.driver.dispatchCount(), 0, "F35 the earlier valid call never runs");
    const control = await runFake("f35-control-run", "async function run(){ await agent('v'); const arr = [1, 2, 3]; return arr[1]; }");
    assert(control.result.status === "completed", "F35 the safe array-index control completes");
    assertEqual(control.result.value, 2, "F35 the control returns the array-index value");
    assertEqual(control.harness.driver.dispatchCount(), 1, "F35 the control dispatches its one valid call");
  },
});
