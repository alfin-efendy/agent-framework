// Subject 5.D — Pipelines (spec section 5).
//
// F16 and F37 verify the stage arguments and independent (non-barrier) progress.
// F17 and F18 distinguish a thrown stage (a TYPED per-item error marker) from an
// ordinary null value passing through to the next stage.

import { defineFixture, type Fixture } from "./_fixture.ts";
import { assert, assertEqual, assertStrictEqual } from "./_assert.ts";
import { dispatches, journalOf, runFake, settles, type Ref } from "../_harness.ts";
import { engineGroupOutcomes, makeSupervisor, WRITE, type GroupOutcome } from "../_support.ts";
import { FakeDriver } from "../../../../packages/workflow/src/drivers/fake.ts";
import type { AgentDriver, CancelResult, DispatchRequest, DriverContext, Settlement } from "@afw/workflow";

// Stage 1 is pure; stage 2 DISPATCHES a real call whose prompt encodes exactly the
// (prev.s, original, index) it received, so the per-stage threading is RECORDED in the
// journal dispatches — not merely returned.
const F16_SCRIPT =
  "async function run(){ return await pipeline([10, 20], [" +
  " function(prev, orig, i){ return { orig: orig, i: i, s: 1 }; }," +
  " function(prev, orig, i){ return agent('s2:' + prev.s + ':' + orig + ':' + i); }" +
  " ]); }";
// Bad: stage 2 ignores `prev`/`i`, so the recorded prompt is missing the threaded fields.
const F16_BAD =
  "async function run(){ return await pipeline([10, 20], [" +
  " function(prev, orig){ return { orig: orig, s: 1 }; }," +
  " function(prev, orig){ return agent('s2:' + orig); }" +
  " ]); }";

/** The engine's per-stage outcome records as sorted `kind:item:stage:outcome` keys. */
function outcomeKeys(outcomes: readonly GroupOutcome[]): string[] {
  return outcomes.map((o) => `${o.kind}:${o.index}:${o.stage ?? "-"}:${o.outcome}`).sort();
}

/** A supervised run plus the shipped engine's per-item, per-stage outcome records for the same script. */
type StageRef = Ref & { readonly stageOutcomes: string[] };

async function withStages(label: string, script: string): Promise<StageRef> {
  const ref = await runFake(label, script);
  return { ...ref, stageOutcomes: outcomeKeys((await engineGroupOutcomes(script)).outcomes) };
}

const F16_STAGES = ["pipeline:0:0:value", "pipeline:0:1:value", "pipeline:1:0:value", "pipeline:1:1:value"];
const F17_STAGES = ["pipeline:0:0:value", "pipeline:0:1:value", "pipeline:1:0:failed"];

/** The stage-2 dispatch prompts in recorded order (the threaded (prev.s, orig, index)). */
const f16Prompts = (r: Ref): string[] => dispatches(r).map((d) => d.prompt).filter((p) => p.startsWith("s2:")).sort();

export const f16: Fixture = defineFixture<StageRef>({
  id: "F16",
  subject: "5.D",
  title: "each stage sees (prev, original, index); the stage-2 dispatch RECORDS the threaded values per item",
  guarantee: (r) => JSON.stringify(f16Prompts(r)) === JSON.stringify(["s2:1:10:0", "s2:1:20:1"]) &&
    JSON.stringify(r.stageOutcomes) === JSON.stringify(F16_STAGES),
  good: () => withStages("f16-good", F16_SCRIPT),
  bad: () => withStages("f16-bad", F16_BAD),
  expected: ([good]) => {
    const ds = dispatches(good!);
    const ss = settles(good!);
    // The stage-2 DISPATCHES record each item's threaded (prev.s, original, index). Because
    // prev.s is 1 for every item, stage 1's recorded outcome (its pure `{s:1}` return) is
    // proven to have threaded into stage 2 — stage 1 makes no agent call, so its only
    // recorded trace is the `:1:` it contributes to each stage-2 prompt.
    assertEqual(f16Prompts(good!), ["s2:1:10:0", "s2:1:20:1"], "F16 each item's stage 2 dispatched with its own (prev.s, original, index) — recorded in the journal");
    assertEqual(ds.map((d) => d.prompt).sort(), ["s2:1:10:0", "s2:1:20:1"], "F16 only the two stage-2 calls dispatched; the pure stage 1 records no dispatch of its own");
    // Each stage-2 SETTLE is bound to its dispatch and records the threaded result value —
    // so the stage-1 → stage-2 threading is observed in the recorded settlements, not only
    // in the returned value.
    const settleFor = (prompt: string) => {
      const dispatch = ds.find((d) => d.prompt === prompt);
      return ss.find((s) => s.opId === dispatch?.opId);
    };
    assertEqual(settleFor("s2:1:10:0")?.value, "fake:s2:1:10:0", "F16 item 0's stage-2 settle records its threaded result");
    assertEqual(settleFor("s2:1:20:1")?.value, "fake:s2:1:20:1", "F16 item 1's stage-2 settle records its threaded result");
    assertEqual(good!.result.value, ["fake:s2:1:10:0", "fake:s2:1:20:1"], "F16 each threaded dispatch result returns in item order");
    // The runtime's per-item, per-stage outcome RECORDS, including the PURE first stage.
    assertEqual(good!.stageOutcomes, F16_STAGES, "F16 every item records both stage outcomes, including the pure first stage");
  },
});

// Stage 2 DISPATCHES, so the thrown item's skip is RECORDED as an ABSENT stage-2
// dispatch: the surviving item dispatches exactly once, the thrown item not at all.
const F17_SCRIPT =
  "async function run(){ return await pipeline([1, 2], [" +
  " function(prev, orig, i){ if (i === 1) { throw new Error('boom'); } return prev * 10; }," +
  " function(prev){ return agent('add:' + prev); }" +
  " ]); }";
// Bad: no stage throws, so BOTH items dispatch stage 2 (item 1 is not a skip/marker).
const F17_BAD =
  "async function run(){ return await pipeline([1, 2], [" +
  " function(prev){ return prev * 10; }," +
  " function(prev){ return agent('add:' + prev); }" +
  " ]); }";

const f17AddPrompts = (r: Ref): string[] => dispatches(r).map((d) => d.prompt).filter((p) => p.startsWith("add:"));

export const f17: Fixture = defineFixture<StageRef>({
  id: "F17",
  subject: "5.D",
  title: "a stage that throws skips only that item's remaining stages (its stage 2 never dispatches), leaving a TYPED error marker; the sibling completes",
  guarantee: (r) => {
    const out = r.result.value as [unknown, { __afwPipelineError?: boolean }] | undefined;
    return Array.isArray(out) && out[0] === "fake:add:10" && out[1]?.__afwPipelineError === true && f17AddPrompts(r).length === 1 &&
      JSON.stringify(r.stageOutcomes) === JSON.stringify(F17_STAGES);
  },
  good: () => withStages("f17-good", F17_SCRIPT),
  bad: () => withStages("f17-bad", F17_BAD),
  expected: ([good]) => {
    const out = good!.result.value as [string, { __afwPipelineError: boolean; item: number; stage: number }];
    const ds = dispatches(good!);
    const ss = settles(good!);
    assertEqual(out[0], "fake:add:10", "F17 item 0 completes s1→s2 and dispatched its stage-2 call");
    assert(out[1].__afwPipelineError === true, "F17 the thrown item is a typed error marker, not null");
    assertEqual(out[1].stage, 0, "F17 the error marker records the stage that threw");
    assertEqual(out[1].item, 1, "F17 the error marker records which item was skipped");
    // The skip is RECORDED as an ABSENT stage-2 dispatch: exactly ONE downstream dispatch
    // (the surviving item's), and NONE for the thrown item.
    assertEqual(ds.length, 1, "F17 exactly one stage-2 call dispatched overall (the thrown item's later stage is recorded as absent)");
    assertEqual(f17AddPrompts(good!), ["add:10"], "F17 only the surviving item's stage 2 dispatched (the thrown item's is recorded as absent)");
    // The sole dispatch's settle is bound to it and records the surviving item's real result.
    const settle = ss.find((s) => s.opId === ds[0]?.opId);
    assertEqual(settle?.value, "fake:add:10", "F17 the surviving item's stage-2 settle records its real result");
    // The runtime's stage RECORDS: item 1's first stage is recorded FAILED and its later stage
    // has NO record (the skip), while item 0 records both stages.
    assertEqual(good!.stageOutcomes, F17_STAGES, "F17 the thrown stage is recorded failed and the skipped later stage has no record; the sibling records both stages");
  },
});

// The null-consuming second stage DISPATCHES a real agent call whose prompt encodes
// whether it received a genuine null — so the null passing through reaches a real
// downstream dispatch (not merely a pure return observed in the result).
const F18_SCRIPT =
  "async function run(){ return await pipeline([1], [" +
  " function(){ return null; }," +
  " function(prev){ return agent('consume:' + (prev === null ? 'null' : 'value')); }" +
  " ]); }";
// Bad: stage 1 throws, so the item is a skip/error marker — the null-consuming stage
// never runs, so NO `consume:` call is ever dispatched.
const F18_BAD =
  "async function run(){ return await pipeline([1], [" +
  " function(){ throw new Error('x'); }," +
  " function(prev){ return agent('consume:' + (prev === null ? 'null' : 'value')); }" +
  " ]); }";

const f18Consumed = (r: Ref): boolean => dispatches(r).some((d) => d.prompt === "consume:null");

export const f18: Fixture = defineFixture<Ref>({
  id: "F18",
  subject: "5.D",
  title: "a stage returning an ordinary null passes null THROUGH to the next stage, which DISPATCHES on it (not a skip)",
  guarantee: (r) =>
    f18Consumed(r) && Array.isArray(r.result.value) && (r.result.value as unknown[])[0] === "fake:consume:null",
  good: () => runFake("f18-good", F18_SCRIPT),
  bad: () => runFake("f18-bad", F18_BAD),
  expected: async ([good]) => {
    const ds = dispatches(good!);
    const ss = settles(good!);
    // The null-consuming stage genuinely DISPATCHED, and its recorded prompt proves it
    // received a real null: the script's `prev === null` branch produced `consume:null`
    // (not `consume:value`), so a regression that dropped the null through would record a
    // different prompt here.
    assert(f18Consumed(good!), "F18 the next stage dispatched a real call that observed a genuine null (prompt 'consume:null')");
    assertEqual(ds.map((d) => d.prompt), ["consume:null"], "F18 exactly one call dispatched, and its recorded prompt proves the stage received a genuine null");
    // The settle is bound to that dispatch and records the result threaded back out.
    const settle = ss.find((s) => s.opId === ds[0]?.opId);
    assertEqual(settle?.value, "fake:consume:null", "F18 the null-consuming stage's settle records its dispatched result");
    assertEqual(good!.result.value, ["fake:consume:null"], "F18 the null-consuming stage's dispatched result threads back out");
    // A thrown first stage leaves a skip/error marker, so the consumer never dispatches.
    const thrown = await runFake("f18-thrown", F18_BAD);
    assert(!dispatches(thrown).some((d) => d.prompt.startsWith("consume:")), "F18 a thrown stage skips the item, so the null-consumer never dispatches");
  },
});

/**
 * An EXPLICIT-barrier driver: item x is held in stage 1 (`x-s1`) until item y's stage
 * 2 (`y-s2`) has settled, then released — so the stage overlap is deterministic (never
 * a wall-clock race). Values are fixed per prompt.
 */
class OverlapDriver implements AgentDriver {
  readonly id = "fake";
  readonly version = "0.0.0";
  readonly launch = "in-process" as const;
  private readonly inner = new FakeDriver({});
  private readonly yDone: { promise: Promise<void>; resolve: () => void };
  constructor() {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => { resolve = r; });
    this.yDone = { promise, resolve };
  }
  capability(ctx: DriverContext): ReturnType<FakeDriver["capability"]> {
    return this.inner.capability(ctx);
  }
  async dispatch(req: DispatchRequest): Promise<Settlement> {
    const value = ({ "x-s1": "x1", "x-s2": "x2", "y-s1": "y1", "y-s2": "y2" } as Record<string, string>)[req.prompt] ?? `fake:${req.prompt}`;
    if (req.prompt === "x-s1") await this.yDone.promise; // held in stage 1 until y finishes stage 2
    const settlement: Settlement = { opId: req.opId, outcome: "value", value, usage: { driver: "fake" }, sideEffect: "none", outputSource: "repair", raw: { prompt: req.prompt } };
    if (req.prompt === "y-s2") this.yDone.resolve();
    return settlement;
  }
  async cancel(opId: string): Promise<CancelResult> {
    return { opId, cancelled: "best-effort" };
  }
}

/**
 * The SERIAL control for F37's bad reference: y's stage 1 is held until x finishes stage
 * 2, so the two items run strictly one-after-another (no overlap). The result is a COMPLETE
 * two-item `["x2","y2"]` — identical in shape to the good reference — so the ONLY thing that
 * distinguishes it is the settlement ORDER (x-s1 settles before y-s2, the opposite of
 * overlap). This isolates F37's ordering assertion from any result-shape difference.
 */
class SerialDriver implements AgentDriver {
  readonly id = "fake";
  readonly version = "0.0.0";
  readonly launch = "in-process" as const;
  private readonly inner = new FakeDriver({});
  private readonly xDone: { promise: Promise<void>; resolve: () => void };
  constructor() {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => { resolve = r; });
    this.xDone = { promise, resolve };
  }
  capability(ctx: DriverContext): ReturnType<FakeDriver["capability"]> {
    return this.inner.capability(ctx);
  }
  async dispatch(req: DispatchRequest): Promise<Settlement> {
    const value = ({ "x-s1": "x1", "x-s2": "x2", "y-s1": "y1", "y-s2": "y2" } as Record<string, string>)[req.prompt] ?? `fake:${req.prompt}`;
    if (req.prompt === "y-s1") await this.xDone.promise; // y cannot start stage 1 until x finishes stage 2
    const settlement: Settlement = { opId: req.opId, outcome: "value", value, usage: { driver: "fake" }, sideEffect: "none", outputSource: "repair", raw: { prompt: req.prompt } };
    if (req.prompt === "x-s2") this.xDone.resolve();
    return settlement;
  }
  async cancel(opId: string): Promise<CancelResult> {
    return { opId, cancelled: "best-effort" };
  }
}

const F37_PROGRAM = "async function run(){ return await pipeline(['x', 'y'], [ function(prev){ return agent(prev + '-s1'); }, function(prev, orig){ return agent(orig + '-s2'); } ]); }";

async function runOverlap(label: string, script: string, driver: AgentDriver = new OverlapDriver()): Promise<Ref> {
  const { supervisor, workRoot } = makeSupervisor(label, { fake: driver }, { maxConcurrency: 4 });
  const result = await supervisor.run({ script, scriptId: label, args: null, driverId: "fake", callerGrant: WRITE }, WRITE);
  return { result, harness: { supervisor, driver: new FakeDriver({}), workRoot }, records: journalOf(workRoot, result.runId) };
}

/** The settlement order of the call whose dispatch prompt matches `prompt`. */
function settleOrderOfPrompt(ref: Ref, prompt: string): number {
  const dispatch = dispatches(ref).find((d) => d.prompt === prompt);
  const settle = settles(ref).find((s) => s.opId === dispatch?.opId);
  return settle?.settlementOrder ?? -1;
}

export const f37: Fixture = defineFixture<Ref>({
  id: "F37",
  subject: "5.D",
  title: "holding one item in s1 does not block another item's s2 — stage overlap / independence (explicit barrier)",
  // Both items complete AND y's stage 2 settled while x was still held in stage 1.
  guarantee: (r) =>
    r.result.status === "completed" &&
    JSON.stringify(r.result.value) === JSON.stringify(["x2", "y2"]) &&
    settleOrderOfPrompt(r, "y-s2") >= 0 &&
    settleOrderOfPrompt(r, "y-s2") < settleOrderOfPrompt(r, "x-s1"),
  good: () => runOverlap("f37-good", F37_PROGRAM),
  // Bad: the SAME two-item/two-stage pipeline run strictly serially (y's stage 1 waits for
  // x's stage 2). The result is the identical COMPLETE `["x2","y2"]`, so the row is rejected
  // ONLY because the settlement order shows no overlap (y-s2 does NOT settle before x-s1).
  bad: () => runOverlap("f37-bad", F37_PROGRAM, new SerialDriver()),
  expected: ([good]) => {
    assertEqual(good!.result.value, ["x2", "y2"], "F37 both items complete");
    assert(
      settleOrderOfPrompt(good!, "y-s2") < settleOrderOfPrompt(good!, "x-s1"),
      "F37 y-s2 settled before x-s1 (y threaded s1→s2 while x was held in s1 — overlap)",
    );
    assertStrictEqual(dispatches(good!).length, 4, "F37 all four stage calls dispatched (x-s1, x-s2, y-s1, y-s2)");
  },
});
