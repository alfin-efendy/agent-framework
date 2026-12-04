// pipeline() — the independent, non-barrier staged map (spec 4.1). Covers:
// (prev, original, index) threading (F16), a stage that throws leaving a TYPED
// per-item error marker while a sibling completes (F17), an ordinary null passing
// through to the next stage (F18), stage overlap / independence (F37), group phase
// (F38), and the pure-item limit (F20).

import { createRedactor } from "@afw/compaction";
import { describe, expect, test } from "bun:test";
import { runSandbox, type AgentCall, type AgentReply, type SandboxHost } from "../src/sandbox/engine.ts";
import { MAX_GROUP_ITEMS } from "../src/contracts/limits.ts";

interface Response {
  readonly value?: unknown;
  readonly delayMs?: number;
  /** An explicit latch: the call settles only once this promise has resolved. */
  readonly holdUntil?: Promise<unknown>;
  /** Called as the call settles, right after its place in the settle order is recorded. */
  readonly onSettled?: () => void;
}

function makeHost(responses: Record<string, Response> = {}) {
  const dispatched: AgentCall[] = [];
  const settleOrder: string[] = [];
  const host: SandboxHost = {
    redactor: createRedactor(),
    admit() {},

    async dispatch(call: AgentCall): Promise<AgentReply> {
      dispatched.push(call);
      const r = responses[call.prompt];
      if (r?.delayMs) await new Promise<void>((resolve) => setTimeout(resolve, r.delayMs));
      if (r?.holdUntil) await r.holdUntil;
      settleOrder.push(call.prompt);
      r?.onSettled?.();
      return { ok: true, value: r && "value" in r ? r.value : `v:${call.prompt}` };
    },
  };
  return { host, dispatched, settleOrder };
}

describe("pipeline: stage arguments and threading (F16)", () => {
  test("each stage is called with (prev, original, index); each item threads s1 -> s2", async () => {
    const { host } = makeHost();
    const script =
      "async function run(){ return await pipeline([10, 20], [" +
      " function(prev, orig, i){ return { prev: prev, orig: orig, i: i, s: 1 }; }," +
      " function(prev, orig, i){ return { prevS: prev.s, orig: orig, i: i, s: 2 }; }" +
      " ]); }";
    const r = await runSandbox(script, null, host);
    expect(r.failed).toBe(false);
    const out = r.value as Array<{ prevS: number; orig: number; i: number; s: number }>;
    expect(out[0]).toEqual({ prevS: 1, orig: 10, i: 0, s: 2 });
    expect(out[1]).toEqual({ prevS: 1, orig: 20, i: 1, s: 2 });
  });
});

describe("pipeline: thrown stage vs ordinary null (F17, F18)", () => {
  test("F17: a stage that throws skips only that item's remaining stages, leaving a typed error marker; siblings complete", async () => {
    const { host } = makeHost();
    const script =
      "async function run(){ return await pipeline([1, 2], [" +
      " function(prev, orig, i){ if (i === 1) { throw new Error('boom'); } return prev * 10; }," +
      " function(prev){ return prev + 1; }" +
      " ]); }";
    const r = await runSandbox(script, null, host);
    expect(r.failed).toBe(false);
    const out = r.value as [number, { __afwPipelineError: boolean; stage: number }];
    expect(out[0]).toBe(11); // item 0 completes s1 -> s2
    expect(out[1].__afwPipelineError).toBe(true); // item 1 is a typed error marker, NOT null
    expect(out[1].stage).toBe(0); // it threw in stage 0
  });

  test("F18: a stage returning an ordinary null passes null through to the next stage (not a skip)", async () => {
    const { host } = makeHost();
    const script =
      "async function run(){ return await pipeline([1], [" +
      " function(){ return null; }," +
      " function(prev){ return { got: prev, wasNull: prev === null }; }" +
      " ]); }";
    const r = await runSandbox(script, null, host);
    expect(r.failed).toBe(false);
    const out = r.value as Array<{ got: unknown; wasNull: boolean }>;
    expect(out[0]).toEqual({ got: null, wasNull: true });
  });
});

// x is held in stage 1 by an explicit latch that only y's stage-2 settlement opens, so the
// overlap is decided by events the test controls, never by how far y gets within a fixed
// delay (a 40 ms hold lost that race beside a second full test run and 16 CPU-bound
// processes). A pipeline that waits for every item between stages never dispatches y-s2
// while x-s1 is held: the latch then opens at its own limit instead, x-s1 settles first and
// the order assertion fails.
const HOLD_LIMIT_MS = 10_000;
// Above the latch's limit, so such a regression is reported by the order assertion rather
// than by the budget. With the latch, alone, beside a second full `bun test packages` and
// beside it plus 16 CPU-bound processes the test took 16 to 100, 17 to 95 and 20 to 638 ms
// on Windows and 15 to 35, 34 to 35 and 42 to 75 ms on WSL2.
const OVERLAP_TEST_MS = HOLD_LIMIT_MS + 10_000;

describe("pipeline: independence / stage overlap (F37)", () => {
  test("holding one item in s1 does not block another item's s2 (both complete; overlap observed)", async () => {
    const ySettled = Promise.withResolvers<void>();
    let limit: ReturnType<typeof setTimeout> | undefined;
    const opened = Promise.race([
      ySettled.promise,
      new Promise<void>((resolve) => { limit = setTimeout(resolve, HOLD_LIMIT_MS); }),
    ]);
    const { host, settleOrder } = makeHost({
      "x-s1": { value: "x1", holdUntil: opened }, // x is held in stage 1 until y's stage 2 has settled
      "x-s2": { value: "x2", delayMs: 1 },
      "y-s1": { value: "y1", delayMs: 1 },
      "y-s2": { value: "y2", delayMs: 1, onSettled: ySettled.resolve },
    });
    const script =
      "async function run(){ return await pipeline(['x', 'y'], [" +
      " function(prev){ return agent(prev + '-s1'); }," +
      " function(prev, orig){ return agent(orig + '-s2'); }" +
      " ]); }";
    try {
      const r = await runSandbox(script, null, host);
      expect(r.failed).toBe(false);
      expect(r.value).toEqual(["x2", "y2"]); // both items complete
      // y threaded s1 -> s2 while x was still held in s1: y-s2 settled before x-s1.
      expect(settleOrder.indexOf("y-s2")).toBeLessThan(settleOrder.indexOf("x-s1"));
    } finally {
      clearTimeout(limit);
    }
  }, OVERLAP_TEST_MS);
});

describe("pipeline: group phase (F38)", () => {
  test("agent stages inherit the group's declared phase; an undeclared group phase throws before any item", async () => {
    const { host, dispatched } = makeHost({ "a-s1": { value: 1 }, "b-s1": { value: 2 } });
    const script =
      "const meta = { phases: ['Scan'] };" +
      "async function run(){ return await pipeline(['a', 'b'], [ function(prev){ return agent(prev + '-s1'); } ], { phase: 'Scan' }); }";
    const r = await runSandbox(script, null, host);
    expect(r.failed).toBe(false);
    expect(dispatched.length).toBe(2);
    expect(dispatched.every((d) => d.opts["phase"] === "Scan")).toBe(true);

    const bad = makeHost();
    const badScript =
      "const meta = { phases: ['Scan'] };" +
      "async function run(){ return await pipeline(['a'], [ function(prev){ return agent(prev); } ], { phase: 'Nope' }); }";
    const rb = await runSandbox(badScript, null, bad.host);
    expect(rb.failed).toBe(true);
    expect(bad.dispatched.length).toBe(0);
  });
});

describe("pipeline: the pure-item limit (F20)", () => {
  test(`${MAX_GROUP_ITEMS} pure items accepted (no agent); ${MAX_GROUP_ITEMS + 1} rejected`, async () => {
    const ok = makeHost();
    const okScript = `async function run(){ const items = Array.from({ length: ${MAX_GROUP_ITEMS} }, function(_, i){ return i; }); const out = await pipeline(items, [ function(p){ return p; } ]); return out.length; }`;
    const rOk = await runSandbox(okScript, null, ok.host);
    expect(rOk.failed).toBe(false);
    expect(rOk.value).toBe(MAX_GROUP_ITEMS);
    expect(ok.dispatched.length).toBe(0);

    const over = makeHost();
    const overScript = `async function run(){ const items = Array.from({ length: ${MAX_GROUP_ITEMS + 1} }, function(_, i){ return i; }); return await pipeline(items, [ function(p){ return p; } ]); }`;
    const rOver = await runSandbox(overScript, null, over.host);
    expect(rOver.failed).toBe(true);
    expect(rOver.error).toContain("at most");
    expect(over.dispatched.length).toBe(0);
  });
});
