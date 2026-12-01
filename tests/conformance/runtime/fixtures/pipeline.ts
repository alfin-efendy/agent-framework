// Subject 5.D — Pipelines (spec section 5).
//
// F16 and F37 verify the stage arguments and independent (non-barrier) progress.
// F17 and F18 distinguish a thrown stage (a TYPED per-item error marker) from an
// ordinary null value passing through to the next stage.

import { defineFixture, type Fixture } from "./_fixture.ts";
import { assert, assertEqual } from "./_assert.ts";
import { dispatches, runFake, settles, type Ref } from "../_harness.ts";

const F16_SCRIPT =
  "async function run(){ return await pipeline([10, 20], [" +
  " function(prev, orig, i){ return { prev: prev, orig: orig, i: i, s: 1 }; }," +
  " function(prev, orig, i){ return { prevS: prev.s, orig: orig, i: i, s: 2 }; }" +
  " ]); }";
// Bad: stage 2 ignores `prev`/`i`, so the threaded shape is wrong.
const F16_BAD =
  "async function run(){ return await pipeline([10, 20], [" +
  " function(prev, orig){ return { orig: orig, s: 1 }; }," +
  " function(prev, orig){ return { orig: orig }; }" +
  " ]); }";

export const f16: Fixture = defineFixture<Ref>({
  id: "F16",
  subject: "5.D",
  title: "each stage sees (prev, original, index); each item threads s1 → s2 independently",
  guarantee: (r) => {
    const out = r.result.value as Array<{ prevS?: number; orig?: number; i?: number; s?: number }> | undefined;
    return Array.isArray(out) && out[0]?.prevS === 1 && out[0]?.orig === 10 && out[0]?.i === 0 && out[0]?.s === 2;
  },
  good: () => runFake("f16-good", F16_SCRIPT),
  bad: () => runFake("f16-bad", F16_BAD),
  expected: ([good]) => {
    const out = good!.result.value as Array<{ prevS: number; orig: number; i: number; s: number }>;
    assertEqual(out[0], { prevS: 1, orig: 10, i: 0, s: 2 }, "F16 item 0 threads s1→s2 with its original and index");
    assertEqual(out[1], { prevS: 1, orig: 20, i: 1, s: 2 }, "F16 item 1 threads s1→s2 with its original and index");
  },
});

const F17_SCRIPT =
  "async function run(){ return await pipeline([1, 2], [" +
  " function(prev, orig, i){ if (i === 1) { throw new Error('boom'); } return prev * 10; }," +
  " function(prev){ return prev + 1; }" +
  " ]); }";
// Bad: no stage throws, so item 1 is an ordinary number, not a typed error marker.
const F17_BAD =
  "async function run(){ return await pipeline([1, 2], [" +
  " function(prev){ return prev * 10; }," +
  " function(prev){ return prev + 1; }" +
  " ]); }";

export const f17: Fixture = defineFixture<Ref>({
  id: "F17",
  subject: "5.D",
  title: "a stage that throws skips only that item's remaining stages, leaving a TYPED error marker; siblings complete",
  guarantee: (r) => {
    const out = r.result.value as [unknown, { __afwPipelineError?: boolean }] | undefined;
    return Array.isArray(out) && out[0] === 11 && out[1]?.__afwPipelineError === true;
  },
  good: () => runFake("f17-good", F17_SCRIPT),
  bad: () => runFake("f17-bad", F17_BAD),
  expected: ([good]) => {
    const out = good!.result.value as [number, { __afwPipelineError: boolean; stage: number }];
    assertEqual(out[0], 11, "F17 item 0 completes s1→s2 unaffected");
    assert(out[1].__afwPipelineError === true, "F17 the thrown item is a typed error marker, not null");
    assertEqual(out[1].stage, 0, "F17 the error marker records the stage that threw");
  },
});

const F18_SCRIPT =
  "async function run(){ return await pipeline([1], [" +
  " function(){ return null; }," +
  " function(prev){ return { got: prev, wasNull: prev === null }; }" +
  " ]); }";
// Bad: stage 1 throws, so the item is a skip/error marker — null does NOT pass through.
const F18_BAD =
  "async function run(){ return await pipeline([1], [" +
  " function(){ throw new Error('x'); }," +
  " function(prev){ return { got: prev, wasNull: prev === null }; }" +
  " ]); }";

export const f18: Fixture = defineFixture<Ref>({
  id: "F18",
  subject: "5.D",
  title: "a stage returning an ordinary null passes null THROUGH to the next stage (not a skip)",
  guarantee: (r) => {
    const out = r.result.value as Array<{ got?: unknown; wasNull?: boolean }> | undefined;
    return Array.isArray(out) && out[0]?.wasNull === true && out[0]?.got === null;
  },
  good: () => runFake("f18-good", F18_SCRIPT),
  bad: () => runFake("f18-bad", F18_BAD),
  expected: ([good]) => {
    assertEqual(good!.result.value, [{ got: null, wasNull: true }], "F18 null threads through to the next stage");
  },
});

const F37_SCRIPT =
  "async function run(){ return await pipeline(['x', 'y'], [" +
  " function(prev){ return agent(prev + '-s1'); }," +
  " function(prev, orig){ return agent(orig + '-s2'); }" +
  " ]); }";
const F37_RESPONSES = {
  "x-s1": { kind: "value" as const, value: "x1", delayMs: 40 }, // x held in stage 1
  "x-s2": { kind: "value" as const, value: "x2", delayMs: 1 },
  "y-s1": { kind: "value" as const, value: "y1", delayMs: 1 },
  "y-s2": { kind: "value" as const, value: "y2", delayMs: 1 },
};

/** The settlement order of the call whose dispatch prompt matches `prompt`. */
function settleOrderOfPrompt(ref: Ref, prompt: string): number {
  const dispatch = dispatches(ref).find((d) => d.prompt === prompt);
  const settle = settles(ref).find((s) => s.opId === dispatch?.opId);
  return settle?.settlementOrder ?? -1;
}

export const f37: Fixture = defineFixture<Ref>({
  id: "F37",
  subject: "5.D",
  title: "holding one item in s1 does not block another item's s2 — stage overlap / independence",
  guarantee: (r) =>
    r.result.status === "completed" && JSON.stringify(r.result.value) === JSON.stringify(["x2", "y2"]),
  good: () => runFake("f37-good", F37_SCRIPT, { responses: F37_RESPONSES }),
  // Bad: hold BOTH items in s1 so neither item overlaps — but the real proof is the
  // settlement order in `expected`; the guarantee's bad reference is a run whose
  // output is not both items (y alone), i.e. a single-item pipeline.
  bad: () =>
    runFake(
      "f37-bad",
      "async function run(){ return await pipeline(['y'], [ function(prev){ return agent(prev + '-s1'); }, function(prev, orig){ return agent(orig + '-s2'); } ]); }",
      { responses: F37_RESPONSES },
    ),
  expected: ([good]) => {
    assertEqual(good!.result.value, ["x2", "y2"], "F37 both items complete");
    // y threaded s1→s2 while x was still held in s1: y-s2 settled before x-s1.
    assert(
      settleOrderOfPrompt(good!, "y-s2") < settleOrderOfPrompt(good!, "x-s1"),
      "F37 y-s2 settles before x-s1 (stage overlap observed)",
    );
  },
});
