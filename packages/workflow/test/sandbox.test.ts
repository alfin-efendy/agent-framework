// The workflow() script-API sandbox end-to-end (spec sections 4.1–4.3), driven
// through `runSandbox` with an in-memory host that stands in for the injected
// driver, budget ledger and agent-count scheduler. Covers: meta + phase (F1, F14,
// F32, F38-single), agent null-on-failure (F4), pre-dispatch schema rejection
// (F6), static nondeterminism rejection with zero dispatch (F8, F13, F33, F34),
// log (F31), budget surface, the injected admission seam (F19 agent cap), and
// the child workflow() one-nesting-level rule.

import { describe, expect, test } from "bun:test";
import {
  runSandbox,
  type AgentCall,
  type AgentReply,
  type SandboxHost,
  type WorkflowCall,
} from "../src/sandbox/engine.ts";

interface Response {
  readonly value?: unknown;
  readonly fail?: boolean;
  readonly delayMs?: number;
}

interface HostOptions {
  readonly responses?: Record<string, Response>;
  readonly admitCap?: number;
  readonly budget?: { total: number | null; spent: number; remaining: number };
  readonly workflowReply?: (call: WorkflowCall) => AgentReply;
}

function makeHost(options: HostOptions = {}) {
  const dispatched: AgentCall[] = [];
  const logs: (readonly unknown[])[] = [];
  const workflowCalls: WorkflowCall[] = [];
  let admitted = 0;

  const host: SandboxHost = {
    async dispatch(call: AgentCall): Promise<AgentReply> {
      dispatched.push(call);
      const r = options.responses?.[call.prompt];
      if (r?.delayMs) await new Promise<void>((resolve) => setTimeout(resolve, r.delayMs));
      if (r?.fail) return { ok: false };
      return { ok: true, value: r && "value" in r ? r.value : `v:${call.prompt}` };
    },
    admit(call: AgentCall): void {
      admitted += 1;
      if (options.admitCap !== undefined && admitted > options.admitCap) {
        throw new Error(`agent-cap-exceeded: refused call ${call.callIndex} before dispatch`);
      }
    },
    log(args: readonly unknown[]): void {
      logs.push(args);
    },
  };
  if (options.budget) {
    const b = options.budget;
    host.budgetTotal = () => b.total;
    host.budgetSpent = () => b.spent;
    host.budgetRemaining = () => b.remaining;
  }
  if (options.workflowReply) {
    host.workflow = async (call: WorkflowCall): Promise<AgentReply> => {
      workflowCalls.push(call);
      return options.workflowReply!(call);
    };
  }
  return { host, dispatched, logs, workflowCalls };
}

describe("sandbox: meta and phase (F1, F14, F32, F38)", () => {
  test("F1: a pure-literal meta parses with zero dispatch", async () => {
    const { host, dispatched } = makeHost();
    const r = await runSandbox("const meta = { phases: ['Scan'] }; async function run(){ return 42; }", null, host);
    expect(r.failed).toBe(false);
    expect(r.value).toBe(42);
    expect((r.meta as { phases: string[] }).phases).toEqual(["Scan"]);
    expect(dispatched.length).toBe(0);
  });

  test("F32: a declared phase matches and is journalled on the dispatched call", async () => {
    const { host, dispatched } = makeHost();
    const r = await runSandbox(
      "const meta = { phases: ['Scan'] }; async function run(){ return await agent('p', { phase: 'Scan' }); }",
      null,
      host,
    );
    expect(r.failed).toBe(false);
    expect(dispatched.length).toBe(1);
    expect(dispatched[0]!.opts["phase"]).toBe("Scan");
  });

  test("F14: an undeclared phase throws before dispatch (zero dispatch)", async () => {
    const { host, dispatched } = makeHost();
    const r = await runSandbox(
      "const meta = { phases: ['Scan'] }; async function run(){ return await agent('p', { phase: 'Nope' }); }",
      null,
      host,
    );
    expect(r.failed).toBe(true);
    expect(dispatched.length).toBe(0);
  });

  test("F38 (single call): a group-less call with no phase dispatches with no phase option", async () => {
    const { host, dispatched } = makeHost();
    const r = await runSandbox("async function run(){ return await agent('p'); }", null, host);
    expect(r.failed).toBe(false);
    expect(dispatched[0]!.opts["phase"]).toBeUndefined();
  });
});

describe("sandbox: agent outcomes (F4, F6)", () => {
  test("F4: a terminal failure returns null (never throws for a worker failure)", async () => {
    const { host } = makeHost({ responses: { boom: { fail: true } } });
    const r = await runSandbox(
      "async function run(){ const x = await agent('boom'); return x === null ? 'null' : x; }",
      null,
      host,
    );
    expect(r.failed).toBe(false);
    expect(r.value).toBe("null");
  });

  test("F6: an invalid output schema throws before dispatch (no dispatch, invalidSchema)", async () => {
    const { host, dispatched } = makeHost();
    const r = await runSandbox("async function run(){ return await agent('x', { schema: { type: 'not-a-type' } }); }", null, host);
    expect(r.failed).toBe(true);
    expect(r.invalidSchema).toBe(true);
    expect(dispatched.length).toBe(0);
  });

  test("a valid schema dispatches (control for F6)", async () => {
    const { host, dispatched } = makeHost({ responses: { x: { value: { ok: true } } } });
    const r = await runSandbox("async function run(){ return await agent('x', { schema: { type: 'object' } }); }", null, host);
    expect(r.failed).toBe(false);
    expect(dispatched.length).toBe(1);
  });
});

describe("sandbox: static preflight rejects with zero dispatch (F8, F13, F33, F34)", () => {
  const cases: Array<[string, string]> = [
    ["F8 Date.now", "async function run(){ const t = Date.now(); return await agent('x'); }"],
    ["F8 argless new Date", "async function run(){ const d = new Date(); return await agent('x'); }"],
    ["F8 Math.random", "async function run(){ const r = Math.random(); return await agent('x'); }"],
    ["F8 timer", "async function run(){ setTimeout(function(){}, 0); return await agent('x'); }"],
    ["F13 meta function", "const meta = () => ({}); async function run(){ return await agent('x'); }"],
    ["F33 computed meta", "const meta = { phases: ['Sc'+'an'] }; async function run(){ return await agent('x'); }"],
    ["F34 getter meta", "const meta = { get phases(){ return []; } }; async function run(){ return await agent('x'); }"],
  ];
  for (const [label, src] of cases) {
    test(`${label}: rejected before evaluation, zero dispatch`, async () => {
      const { host, dispatched } = makeHost();
      const r = await runSandbox(src, null, host);
      expect(r.failed).toBe(true);
      expect(r.preflightFailed).toBe(true);
      expect(dispatched.length).toBe(0);
    });
  }
});

describe("sandbox: log (F31)", () => {
  test("lines are recorded in call order, verbatim, with no control-flow effect", async () => {
    const { host, logs } = makeHost();
    const r = await runSandbox("async function run(){ log('a', 1); log('b'); return 'done'; }", null, host);
    expect(r.failed).toBe(false);
    expect(r.value).toBe("done");
    expect(r.logs).toEqual([["a", 1], ["b"]]);
    expect(logs).toEqual([["a", 1], ["b"]]);
  });
});

describe("sandbox: budget surface", () => {
  test("budget.total, spent() and remaining() read the injected ledger", async () => {
    const { host } = makeHost({ budget: { total: 20, spent: 5, remaining: 15 } });
    const r = await runSandbox(
      "async function run(){ return { total: budget.total, spent: budget.spent(), remaining: budget.remaining() }; }",
      null,
      host,
    );
    expect(r.value).toEqual({ total: 20, spent: 5, remaining: 15 });
  });

  test("with no budget host, total is null and remaining() is Infinity", async () => {
    const { host } = makeHost();
    const r = await runSandbox(
      "async function run(){ return { total: budget.total, unbounded: budget.remaining() === Infinity }; }",
      null,
      host,
    );
    expect(r.value).toEqual({ total: null, unbounded: true });
  });
});

describe("sandbox: injected admission seam (F19 agent-count cap, F25-style refusal)", () => {
  test("F19: the call past the injected cap is refused before dispatch; no dispatch for it", async () => {
    const { host, dispatched } = makeHost({ admitCap: 1000 });
    const src =
      "async function run(){ let n = 0; try { for (let i = 0; i < 1001; i++) { await agent('p'); n++; } return 'all'; } catch (e) { return n; } }";
    const r = await runSandbox(src, null, host);
    expect(r.failed).toBe(false);
    expect(r.value).toBe(1000); // 1000 admitted and dispatched; the 1001st refused
    expect(dispatched.length).toBe(1000);
  });

  test("a budget-style refusal throws at the agent() call site before dispatch", async () => {
    const { host, dispatched } = makeHost({ admitCap: 1 });
    const src =
      "async function run(){ await agent('p'); try { await agent('q'); return 'no'; } catch (e) { return 'refused'; } }";
    const r = await runSandbox(src, null, host);
    expect(r.value).toBe("refused");
    expect(dispatched.length).toBe(1);
  });
});

describe("sandbox: child workflow() (one nesting level)", () => {
  test("workflow() invokes the child host and returns its value", async () => {
    const { host, workflowCalls } = makeHost({ workflowReply: () => ({ ok: true, value: "child-result" }) });
    const r = await runSandbox("async function run(){ return await workflow('child-src', { a: 1 }); }", null, host);
    expect(r.failed).toBe(false);
    expect(r.value).toBe("child-result");
    expect(workflowCalls.length).toBe(1);
    expect(workflowCalls[0]!.script).toBe("child-src");
    expect(workflowCalls[0]!.args).toEqual({ a: 1 });
  });

  test("a child at the nesting limit cannot call workflow() (zero grandchild)", async () => {
    const { host, workflowCalls } = makeHost({ workflowReply: () => ({ ok: true, value: "x" }) });
    const r = await runSandbox("async function run(){ return await workflow('grandchild'); }", null, host, {
      nestingDepth: 1,
    });
    expect(r.failed).toBe(true);
    expect(workflowCalls.length).toBe(0);
  });
});
