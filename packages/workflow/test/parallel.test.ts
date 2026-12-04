// parallel() — the input-order barrier that never rejects (spec 4.1). Covers:
// input-order slots with the slowest member last (F5), a synchronously throwing
// thunk (F15), a rejecting-promise thunk with a held sibling (F36), group-phase
// inheritance/override (F38), the pure-item limit (F20), and the item-vs-agent-cap
// split (F19/F20): a pure batch dispatches no agent, while an over-cap agent
// fan-out is bounded by the injected agent cap, not the item limit.

import { createRedactor } from "@afw/compaction";
import { describe, expect, test } from "bun:test";
import { runSandbox, type AgentCall, type AgentReply, type SandboxHost } from "../src/sandbox/engine.ts";
import { MAX_GROUP_ITEMS } from "../src/contracts/limits.ts";

interface Response {
  readonly value?: unknown;
  readonly fail?: boolean;
  readonly delayMs?: number;
  /** An explicit latch: the call settles only once this promise has resolved. */
  readonly holdUntil?: Promise<unknown>;
  /** Called as the call settles, right after its place in the settle order is recorded. */
  readonly onSettled?: () => void;
}

function makeHost(responses: Record<string, Response> = {}, admitCap?: number) {
  const dispatched: AgentCall[] = [];
  const settleOrder: string[] = [];
  let admitted = 0;
  const host: SandboxHost = {
    redactor: createRedactor(),

    async dispatch(call: AgentCall): Promise<AgentReply> {
      dispatched.push(call);
      const r = responses[call.prompt];
      if (r?.delayMs) await new Promise<void>((resolve) => setTimeout(resolve, r.delayMs));
      if (r?.holdUntil) await r.holdUntil;
      settleOrder.push(call.prompt);
      r?.onSettled?.();
      if (r?.fail) return { ok: false };
      return { ok: true, value: r && "value" in r ? r.value : `v:${call.prompt}` };
    },
    admit(call: AgentCall): void {
      admitted += 1;
      if (admitCap !== undefined && admitted > admitCap) {
        throw new Error(`agent-cap-exceeded: ${call.callIndex}`);
      }
    },
  };
  return { host, dispatched, settleOrder };
}

// F5's middle member b is held by an explicit latch that only the settlement of both a and
// c opens, so b settles last by construction rather than by a 40 ms delay racing two 3 ms
// ones. The latch opens at its own limit if a or c never settles; the test then still
// reports through its assertions.
const F5_HOLD_LIMIT_MS = 10_000;
// Above the latch's limit, so a stalled sibling is reported by the assertions, not by the budget.
const F5_TEST_MS = F5_HOLD_LIMIT_MS + 20_000;

describe("parallel: input order and the never-rejecting barrier (F5, F15, F36)", () => {
  test("F5: slots fill in input order even when the middle member settles slowest", async () => {
    const aSettled = Promise.withResolvers<void>();
    const cSettled = Promise.withResolvers<void>();
    let limit: ReturnType<typeof setTimeout> | undefined;
    const opened = Promise.race([
      Promise.all([aSettled.promise, cSettled.promise]),
      new Promise<void>((resolve) => { limit = setTimeout(resolve, F5_HOLD_LIMIT_MS); }),
    ]);
    const { host, settleOrder } = makeHost({
      a: { value: "A", delayMs: 3, onSettled: aSettled.resolve },
      b: { value: "B", holdUntil: opened }, // held until a and c have both settled
      c: { value: "C", delayMs: 3, onSettled: cSettled.resolve },
    });
    try {
      const r = await runSandbox(
        "async function run(){ return await parallel([()=>agent('a'),()=>agent('b'),()=>agent('c')]); }",
        null,
        host,
      );
      expect(r.failed).toBe(false);
      expect(r.value).toEqual(["A", "B", "C"]); // input order
      expect(settleOrder[settleOrder.length - 1]).toBe("b"); // slowest settled last
    } finally {
      clearTimeout(limit);
    }
  }, F5_TEST_MS);

  test("F15: a thunk that throws synchronously resolves its slot to null; the barrier does not reject", async () => {
    const { host } = makeHost({ a: { value: "A" } });
    const r = await runSandbox(
      "async function run(){ return await parallel([()=>agent('a'), ()=>{ throw new Error('boom'); }]); }",
      null,
      host,
    );
    expect(r.failed).toBe(false);
    expect(r.value).toEqual(["A", null]);
  });

  test("F36: a rejecting-promise thunk resolves to null; a held sibling proves the barrier is not a race", async () => {
    const { host } = makeHost({
      a: { value: "A", delayMs: 2 },
      c: { value: "C", delayMs: 30 }, // held until after a settles
    });
    const r = await runSandbox(
      "async function run(){ return await parallel([()=>agent('a'), ()=>Promise.reject(new Error('r')), ()=>agent('c')]); }",
      null,
      host,
    );
    expect(r.failed).toBe(false);
    expect(r.value).toEqual(["A", null, "C"]);
  });
});

describe("parallel: group phase inheritance and override (F38)", () => {
  test("member 0 inherits the group phase; member 1 overrides it; an undeclared group phase throws before any member", async () => {
    const script =
      "const meta = { phases: ['Scan','Check'] };" +
      "async function run(){ return await parallel([()=>agent('m0'), ()=>agent('m1', { phase: 'Check' })], { phase: 'Scan' }); }";
    const { host, dispatched } = makeHost({ m0: { value: 0 }, m1: { value: 1 } });
    const r = await runSandbox(script, null, host);
    expect(r.failed).toBe(false);
    const byPrompt = new Map(dispatched.map((d) => [d.prompt, d.opts["phase"]]));
    expect(byPrompt.get("m0")).toBe("Scan"); // inherited
    expect(byPrompt.get("m1")).toBe("Check"); // overridden
    expect(dispatched.length).toBe(2);

    // The undeclared group phase: zero dispatch, the group throws at entry.
    const bad = makeHost({ m0: { value: 0 }, m1: { value: 1 } });
    const badScript =
      "const meta = { phases: ['Scan','Check'] };" +
      "async function run(){ return await parallel([()=>agent('m0'), ()=>agent('m1')], { phase: 'Nope' }); }";
    const rb = await runSandbox(badScript, null, bad.host);
    expect(rb.failed).toBe(true);
    expect(bad.dispatched.length).toBe(0);
  });
});

describe("parallel: the item limit is independent of the agent cap (F19, F20)", () => {
  test(`F20: ${MAX_GROUP_ITEMS} pure thunks are accepted and dispatch no agent`, async () => {
    const { host, dispatched } = makeHost();
    const script = `async function run(){ const fns = Array.from({ length: ${MAX_GROUP_ITEMS} }, function(){ return function(){ return 1; }; }); const out = await parallel(fns); return out.length; }`;
    const r = await runSandbox(script, null, host);
    expect(r.failed).toBe(false);
    expect(r.value).toBe(MAX_GROUP_ITEMS);
    expect(dispatched.length).toBe(0); // the item limit is proven with no agent dispatched
  });

  test(`F20: ${MAX_GROUP_ITEMS + 1} pure thunks are rejected with an explicit error; no agent dispatched`, async () => {
    const { host, dispatched } = makeHost();
    const script = `async function run(){ const fns = Array.from({ length: ${MAX_GROUP_ITEMS + 1} }, function(){ return function(){ return 1; }; }); return await parallel(fns); }`;
    const r = await runSandbox(script, null, host);
    expect(r.failed).toBe(true);
    expect(r.error).toContain("at most");
    expect(dispatched.length).toBe(0);
  });

  test("F19 split: an agent fan-out above the injected cap is bounded by the agent cap, not the item limit", async () => {
    // 1001 agent thunks (well under the 4096 item limit) but the injected agent
    // cap is 1000: exactly 1000 dispatch, the 1001st is refused (its slot null).
    const { host, dispatched } = makeHost({}, 1000);
    const script =
      "async function run(){ const fns = Array.from({ length: 1001 }, function(){ return function(){ return agent('p'); }; }); const out = await parallel(fns); return out.filter(function(v){ return v === null; }).length; }";
    const r = await runSandbox(script, null, host);
    expect(r.failed).toBe(false);
    expect(dispatched.length).toBe(1000);
    expect(r.value).toBe(1); // one refused slot resolved to null (barrier never rejects)
  });
});
