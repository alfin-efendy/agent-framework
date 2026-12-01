// Subject 5.H — Nondeterminism (spec section 5).
//
// F8 and F35 check whole-module rejection for direct AND indirect ambient access by
// the static preflight, BEFORE evaluation. Each good script places TWO witness
// markers: a TOP-LEVEL `log('TOPEVAL')` (module-body code that runs during module
// EVALUATION, before `run()` is invoked) and an in-`run()` `log('RUNEVAL')`. Because
// the preflight rejects the whole module before it is ever evaluated, NEITHER marker
// runs and the failure is the SPECIFIC preflight diagnostic. The top-level marker is
// a tripwire: if a regression evaluated the module first, that top-level `log()` would
// throw a DISTINCT evaluation-time error (`__afw_log_host is not defined`) instead of
// the preflight diagnostic — so asserting the exact preflight diagnostic proves the
// rejection truly precedes evaluation. Each row also asserts zero driver dispatch AND
// zero JOURNAL dispatch. The bad references are a safe control that completes and an
// evaluation-time failure (the tripwire alone) that fails WITHOUT a preflight
// diagnostic, so a late/unrelated refusal cannot satisfy the guarantee. F35 proves the
// rejection spans the module even when the banned use is reached only AFTER a valid call.

import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { defineFixture, type Fixture } from "./_fixture.ts";
import { assert, assertEqual, assertStrictEqual } from "./_assert.ts";
import { dispatches, runFake, type Ref } from "../_harness.ts";

/** Whether the module body ran far enough to emit EITHER witness marker. */
function moduleEvaluated(ref: Ref): boolean {
  const file = path.join(ref.harness.workRoot, "runs", ref.result.runId, "log.jsonl");
  if (!existsSync(file)) return false;
  const text = readFileSync(file, "utf8");
  return text.includes("TOPEVAL") || text.includes("RUNEVAL");
}

/** Rejected before any dispatch (driver AND journal) AND before any module-body execution. */
const rejected = (r: Ref): boolean =>
  r.result.status === "failed" &&
  r.harness.driver.dispatchCount() === 0 &&
  dispatches(r).length === 0 &&
  !moduleEvaluated(r);

/** The static preflight rejected the whole module (every preflight diagnostic cites spec 4.2). */
const preflightRejected = (r: Ref): boolean => rejected(r) && (r.result.error ?? "").includes("(spec 4.2)");

/** The error diagnostic a run surfaced (empty when none). */
const diag = (r: Ref): string => r.result.error ?? "";

/** A banned-input case: the in-`run()` body and the exact preflight diagnostic it must surface. */
interface BannedCase {
  readonly label: string;
  readonly body: string;
  readonly diagnostic: string;
}

/** Wrap a body in a module carrying BOTH a top-level and an in-`run()` witness marker. */
function witnessed(body: string): string {
  return `log('TOPEVAL'); async function run(){ log('RUNEVAL'); ${body} return await agent('x'); }`;
}

// Direct Date.now(), an INDIRECT prototype hop to the clock, argless `new Date()`,
// Math.random() and a timer — each rejected by the preflight with its own diagnostic.
const F8_CASES: readonly BannedCase[] = [
  { label: "date", body: "const t = Date.now();", diagnostic: "Date.now is banned" },
  { label: "indirect", body: "const t = (new Date(0)).constructor.now();", diagnostic: "reflective/prototype access" },
  { label: "argless", body: "const d = new Date();", diagnostic: 'argless "new Date()" reads the ambient clock' },
  { label: "rand", body: "const r = Math.random();", diagnostic: "Math.random is banned" },
  { label: "timer", body: "setTimeout(function(){}, 0);", diagnostic: "setTimeout is banned" },
];

// The safe control: `new Date(ms)` uses NO ambient nondeterminism and completes with one dispatch.
const F8_CONTROL = "async function run(){ const d = new Date(1700000000000); return await agent('x'); }";
// An EVALUATION-TIME failure (not a preflight rejection): the top-level tripwire alone,
// with no banned primitive. The module begins to evaluate and the top-level `log()`
// throws `__afw_log_host is not defined` — a failed run with zero dispatch and no marker,
// but NOT a preflight rejection. It proves the guarantee demands rejection BEFORE
// evaluation, not merely a failed run.
const F8_EVAL_FAILURE = "log('TOPEVAL'); async function run(){ return await agent('x'); }";

export const f8: Fixture = defineFixture<Ref>({
  id: "F8",
  subject: "5.H",
  title:
    "banned nondeterminism (direct and indirect) is rejected by the preflight before evaluation (no module-body marker, the exact preflight diagnostic) and before any driver OR journal dispatch",
  guarantee: preflightRejected,
  good: () => Promise.all(F8_CASES.map((c) => runFake(`f8-${c.label}`, witnessed(c.body)))),
  // Bad: a safe control that COMPLETES, and an evaluation-time failure that is NOT a
  // preflight rejection (it carries no spec-4.2 diagnostic).
  bad: () =>
    Promise.all([
      runFake("f8-control", F8_CONTROL),
      runFake("f8-eval-failure", F8_EVAL_FAILURE),
    ]),
  expected: async (goods) => {
    // Every banned input: the exact preflight diagnostic, zero driver AND journal
    // dispatch, no module-body marker (rejected before evaluation).
    goods.forEach((g, i) => {
      const c = F8_CASES[i]!;
      assertStrictEqual(g.result.status, "failed", `F8 ${c.label}: the banned input is rejected`);
      assert(diag(g).includes(c.diagnostic), `F8 ${c.label}: the specific preflight diagnostic ("${c.diagnostic}") is surfaced, got ${JSON.stringify(diag(g))}`);
      assert(diag(g).includes("(spec 4.2)"), `F8 ${c.label}: the diagnostic is a static-preflight rejection (spec 4.2)`);
      assertStrictEqual(g.harness.driver.dispatchCount(), 0, `F8 ${c.label}: zero driver dispatch`);
      assertStrictEqual(dispatches(g).length, 0, `F8 ${c.label}: zero journal dispatch (the module body never ran)`);
      assert(!moduleEvaluated(g), `F8 ${c.label}: neither the top-level nor the in-run marker ran (rejected before evaluation)`);
    });
    // The safe control completes with exactly one dispatch.
    const control = await runFake("f8-control-chk", F8_CONTROL);
    assertStrictEqual(control.result.status, "completed", "F8 the control (new Date(ms)) completes");
    assertStrictEqual(control.harness.driver.dispatchCount(), 1, "F8 the control dispatches exactly once");
    // The evaluation-time failure IS a failure with zero dispatch, but it evaluated the
    // module (the top-level tripwire threw) and carries NO preflight diagnostic — so it
    // must NOT be accepted as a preflight rejection.
    const evalFailure = await runFake("f8-eval-failure-chk", F8_EVAL_FAILURE);
    assertStrictEqual(evalFailure.result.status, "failed", "F8 the evaluation-time tripwire fails the run");
    assert(diag(evalFailure).includes("__afw_log_host"), "F8 the tripwire failure is an evaluation-time error (the module body ran)");
    assert(!diag(evalFailure).includes("(spec 4.2)"), "F8 the tripwire failure is NOT a preflight rejection");
    assert(!preflightRejected(evalFailure), "F8 an evaluation-time failure does not satisfy the preflight-rejection guarantee");
  },
});

// F35: a banned use reached only AFTER a valid agent() call still rejects the whole
// module before evaluation. Each good script carries both witness markers and places
// its banned use after `await agent('v')`.
const F35_CASES: readonly BannedCase[] = [
  { label: "direct", body: "await agent('v'); return Date.now();", diagnostic: "Date.now is banned" },
  { label: "alias", body: "await agent('v'); const M = Math; return M['random']();", diagnostic: "aliasing it is not permitted" },
];
function witnessedBody(body: string): string {
  return `log('TOPEVAL'); async function run(){ log('RUNEVAL'); ${body} }`;
}

// The safe array-index control runs normally after a valid call.
const F35_CONTROL = "async function run(){ await agent('v'); const arr = [1, 2, 3]; return arr[1]; }";

export const f35: Fixture = defineFixture<Ref>({
  id: "F35",
  subject: "5.H",
  title:
    "a banned use AFTER a valid agent() call rejects the whole module before evaluation (no module-body marker, the exact preflight diagnostic, the earlier valid call never runs); a safe array-index control runs",
  guarantee: preflightRejected,
  good: () => Promise.all(F35_CASES.map((c) => runFake(`f35-${c.label}`, witnessedBody(c.body)))),
  // Bad: the safe control (completes with one dispatch) and an evaluation-time failure
  // that is not a preflight rejection.
  bad: () =>
    Promise.all([
      runFake("f35-control", F35_CONTROL),
      runFake("f35-eval-failure", F8_EVAL_FAILURE),
    ]),
  expected: async (goods) => {
    goods.forEach((g, i) => {
      const c = F35_CASES[i]!;
      assertStrictEqual(g.result.status, "failed", `F35 ${c.label}: a banned use after a call rejects the module`);
      assert(diag(g).includes(c.diagnostic), `F35 ${c.label}: the specific preflight diagnostic ("${c.diagnostic}") is surfaced, got ${JSON.stringify(diag(g))}`);
      assert(diag(g).includes("(spec 4.2)"), `F35 ${c.label}: the diagnostic is a static-preflight rejection (spec 4.2)`);
      assertStrictEqual(g.harness.driver.dispatchCount(), 0, `F35 ${c.label}: the earlier valid call never runs (zero driver dispatch)`);
      assertStrictEqual(dispatches(g).length, 0, `F35 ${c.label}: zero journal dispatch (the module body never ran)`);
      assert(!moduleEvaluated(g), `F35 ${c.label}: neither witness marker ran (rejected before evaluation)`);
    });
    // The safe array-index control completes with its one valid call.
    const control = await runFake("f35-control-chk", F35_CONTROL);
    assertStrictEqual(control.result.status, "completed", "F35 the safe array-index control completes");
    assertEqual(control.result.value, 2, "F35 the control returns the array-index value");
    assertStrictEqual(control.harness.driver.dispatchCount(), 1, "F35 the control dispatches its one valid call");
  },
});
