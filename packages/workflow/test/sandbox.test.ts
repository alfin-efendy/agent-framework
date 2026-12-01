// The workflow() script-API sandbox end-to-end (spec sections 4.1–4.3), driven
// through `runSandbox` with an in-memory host that stands in for the injected
// driver, budget ledger and agent-count scheduler. Covers: meta + phase (F1, F14,
// F32, F38-single), agent null-on-failure (F4), pre-dispatch schema rejection
// (F6), static nondeterminism rejection with zero dispatch (F8, F13, F33, F34),
// log (F31), budget surface, the injected admission seam (F19 agent cap), and
// the child workflow() one-nesting-level rule.

import { describe, expect, test } from "bun:test";
import { createRedactor } from "@afw/compaction";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { makeHarness, workspaceWriteGrant } from "./helpers.ts";
import { RunTopology, standaloneLedger } from "../src/budget/index.ts";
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
    redactor: createRedactor(),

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

describe("sandbox composition and preflight regressions", () => {
  for (const expression of [
    "const f = () => 1; const alias = f; return alias['name'];",
    "const record = { field: 1 }; const key = {}; return record[key];",
    "const alias = Math; return alias['min'];",
    "return JSON.unknownMember;",
    "const decode = JSON.parse; return decode('1');",
  ]) {
    test(`computed or ambient access is classified before dispatch: ${expression}`, async () => {
      const { host, dispatched } = makeHost();
      const r = await runSandbox(`async function run(){ await agent('probe'); ${expression} }`, null, host);
      expect(r.preflightFailed).toBe(true);
      expect(dispatched).toHaveLength(0);
    });
  }

  test("classified local array and record reads preserve the member values", async () => {
    const { host, dispatched } = makeHost();
    const r = await runSandbox("function run(){ const values=[7]; const index=0; const rec={a:9}; const key='a'; return [values[index], rec[key]]; }", null, host);
    expect(r.value).toEqual([7, 9]);
    expect(dispatched).toHaveLength(0);
  });

  test("an admitted input record and a numeric loop index can be read as data", async () => {
    const { host, dispatched } = makeHost();
    const r = await runSandbox(`function run(){
      const values=args["items"]; let total=0;
      for(let i=0; i<values.length; i++) total+=values[i];
      return total;
    }`, {items:[3,5,7]}, host);
    expect(r.value).toBe(15);
    expect(dispatched).toHaveLength(0);
  });

  for (const source of [
    "const meta = 'Scan';",
    "const meta = { phases:['Scan'] }; meta.phases.push(args.phase);",
    "const meta = { phases:['Scan'] }; const phases=meta.phases; phases.push(args.phase);",
    "let meta = { phases:[] }; meta = { phases:[args.phase] };",
    "const { meta } = args;",
    "const data = args; export { data as meta };",
  ]) {
    test(`metadata is statically bound to one literal declaration: ${source}`, async () => {
      const { host, dispatched } = makeHost();
      const r = await runSandbox(source + " async function run(){ return agent('work'); }", { phase: "Run", meta: {} }, host);
      expect(r.preflightFailed).toBe(true);
      expect(dispatched).toHaveLength(0);
    });
  }

  test("module transformation preserves the bytes of a dispatched prompt", async () => {
    const { host, dispatched } = makeHost();
    const prompt = "example: export const field = 1";
    const r = await runSandbox(`export default async function(){return agent(${JSON.stringify(prompt)});}`, null, host);
    expect(r.failed).toBe(false);
    expect(dispatched.map(d => d.prompt)).toEqual([prompt]);
  });

  test("an explicitly function-valued schema reaches neither admission nor dispatch", async () => {
    const { host, dispatched } = makeHost();
    let admissions = 0;
    host.admit = () => { admissions++; };
    const r = await runSandbox("function run(){ return agent('x', {schema: () => true}); }", null, host);
    expect(r.invalidSchema).toBe(true);
    expect(admissions).toBe(0);
    expect(dispatched).toHaveLength(0);
  });

  test("the real argument boundaries refuse seeded inputs before evaluation and child creation", async () => {
    const seed = crypto.randomUUID();
    const { host, dispatched, workflowCalls } = makeHost({ workflowReply: () => ({ ok:true, value:0 }) });
    host.redactor = createRedactor({ secrets: [seed] });
    const parent = await runSandbox("throw new Error('module evaluated'); function run(){return agent('x');}", { nested:[seed] }, host);
    const child = await runSandbox("async function run(){return workflow('child', {value:args.first+args.last});}", { first: seed.slice(0,12), last: seed.slice(12) }, host);
    for (const result of [parent, child]) {
      expect(result.error).toBe("credential-bearing-input");
      expect(JSON.stringify(result)).not.toContain(seed);
    }
    expect(dispatched).toHaveLength(0);
    expect(workflowCalls).toHaveLength(0);
  });

  test("delivery inspects the exact log line and settled script value", async () => {
    const seed = crypto.randomUUID();
    const { host, logs } = makeHost();
    host.redactor = createRedactor({ secrets: [seed] });
    const result = await runSandbox("function run(){ const text=args.left+args.right; log(text); return {text}; }",
      { left: seed.slice(0,8), right: seed.slice(8) }, host);
    expect(result.failed).toBe(false);
    expect(logs).toEqual([["[redacted]"]]);
    expect(result.value).toEqual({text:"[redacted]"});
    expect(JSON.stringify(result)).not.toContain(seed);
  });

  test("supervisor rejects seeded run args before allocating and projects a marked worker reply before journaling", async () => {
    const seed = crypto.randomUUID();
    const harness = makeHarness("sandbox-credential", {responses:{ work:{ kind:"value", value:"worker " + seed } }},
      {credentialSeeds:[seed]});
    const grant = workspaceWriteGrant();
    const request = { script:"function run(){return agent('work');}", scriptId:"input", driverId:"fake", callerGrant:grant };
    await expect(harness.supervisor.run({...request, args: {secret:seed}, runId:"refused"}, grant)).rejects.toThrow("credential-bearing-input");
    expect(existsSync(join(harness.workRoot,"runs","refused"))).toBe(false);
    expect(harness.driver.dispatchCount()).toBe(0);
    const run = await harness.supervisor.run({...request, args:null}, grant);
    expect(run.value).toBe("worker [redacted]");
    const journal = readFileSync(join(harness.workRoot,"runs",run.runId,"journal.jsonl"),"utf8");
    expect(journal).toContain("worker [redacted]");
    expect(journal).not.toContain(seed);
  });

  test("overlapping groups retain the nearest phase after awaits and unphased nested groups", async () => {
    const { host, dispatched } = makeHost();
    const script = `const meta = {phases:['one','two']};
      async function member(label){ await Promise.resolve(1); return parallel([async () => { await Promise.resolve(2); return agent(label); }]); }
      function run(){ return Promise.all([
        parallel([() => member('first')], {phase:'one'}),
        parallel([() => member('second')], {phase:'two'})]); }`;
    const r = await runSandbox(script, null, host);
    expect(r.failed).toBe(false);
    expect(Object.fromEntries(dispatched.map(call => [call.prompt, call.opts.phase]))).toEqual({ first:"one", second:"two" });
  });

  test("pipeline logical positions survive a reversed sibling completion, including pure and failed stages", async () => {
    async function execute(slow: string){
      const { host, dispatched } = makeHost();
      const release = Promise.withResolvers<void>();
      const dispatch = host.dispatch;
      host.dispatch = async call => {
        const reply = await dispatch(call);
        if (call.prompt === slow) await release.promise;
        return reply;
      };
      host.log = line => { if (line[0] === "final-stage") release.resolve(); };
      const events: Array<{kind?:string; stage?:number; index?:number; outcome:string}> = [];
      host.groupOutcome = event => {
        events.push({...event.position.group, outcome:event.outcome});
      };
      const r = await runSandbox(`async function run(){return pipeline(['a','b'], [
        async (p)=>{ await agent(p); return p; },
        async (p)=>{await Promise.resolve(1); await agent(p+'-again'); return p;},
        (p)=>{log('final-stage'); if(p==='b')throw new Error('stop'); return p;}
      ]);}`, null, host, { nestingDepth:1, parentPath:"child-run" });
      expect(r.failed).toBe(false);
      return { calls:Object.fromEntries(dispatched.map(c=>[c.prompt,c.position])), order:dispatched.map(c=>c.prompt), events };
    }
    const first = await execute("a"), second = await execute("b");
    expect(first.order).not.toEqual(second.order);
    expect(first.calls).toEqual(second.calls);
    expect(first.calls["a-again"]).toMatchObject({parentPath:"child-run",group:{kind:"pipeline",index:0,stage:1},occurrence:0});
    expect(first.calls["a"]!.callSite).not.toBe(first.calls["a-again"]!.callSite);
    expect(first.events.filter(e=>e.stage===2)).toEqual([
      { kind:"pipeline", index:1, stage:2, outcome:"failed" }, { kind:"pipeline", index:0, stage:2, outcome:"value" }
    ]);
  });

  test("a partial ledger refuses dispatch and budget reads", async () => {
    const { host, dispatched } = makeHost();
    host.budgetTotal = () => 4;
    const r = await runSandbox("function run(){ return agent(String(budget.remaining())); }", null, host);
    expect(r.failed).toBe(true);
    expect(dispatched).toHaveLength(0);
  });

  test("a nested invocation requires its parent descent and tracks occurrences at one lexical site", async () => {
    const { host, dispatched } = makeHost();
    const script = "async function run(){for(let i=0;i<2;i++)await agent('same');}";
    const absent = await runSandbox(script, null, host, {nestingDepth:1});
    expect(absent.error).toBe("sandbox-parent-path-required");
    expect(dispatched).toHaveLength(0);
    const nested = await runSandbox(script, null, host, {nestingDepth:1,parentPath:"child-member"});
    expect(nested.failed).toBe(false);
    expect(dispatched.map(c=>c.position.occurrence)).toEqual([0,1]);
    expect(new Set(dispatched.map(c=>c.position.callSite)).size).toBe(1);
    expect(dispatched.every(c=>c.position.parentPath==="child-member")).toBe(true);
  });

  test("dispatch without admission is unavailable before evaluation", async () => {
    let called = 0;
    const absent = { redactor: createRedactor(), dispatch: async () => ({ok:true,value:++called}) };
    const r = await runSandbox("function run(){return agent('unchecked');}", null, absent as unknown as SandboxHost);
    expect(r.error).toBe("sandbox-admission-unavailable");
    expect(called).toBe(0);
  });

  test("real ledger admission is shared across composed sandbox calls at the tree cap", async () => {
    const topology = new RunTopology("tree").register("parent").child("child", "parent");
    const ledger = standaloneLedger({total:null, topology});
    let launched = 0;
    async function run(id: string, count:number) {
      const { host } = makeHost();
      host.admit = call => { ledger.requireAdmission({runId:id, opId:String(call.callIndex)}); };
      host.dispatch = async () => ({ok:true,value:++launched});
      host.budgetTotal = () => ledger.total;
      host.budgetSpent = () => ledger.spent();
      host.budgetRemaining = () => ledger.remaining();
      return runSandbox("async function run(){for(let i=0;i<args;i++){await agent('step');}return true;}", count, host);
    }
    expect((await run("parent", 999)).failed).toBe(false);
    expect((await run("child", 2)).failed).toBe(true);
    expect(launched).toBe(1000);
  });

  test("a throwing optional log recipient cannot suppress a following dispatch", async () => {
    const { host, dispatched } = makeHost();
    host.log = () => { throw new Error("relay unavailable"); };
    const r = await runSandbox("function run(){ log('line'); return agent('x'); }", null, host);
    expect(r.logs).toEqual([["line"]]);
    expect(r.value).toBe("v:x");
    expect(dispatched.map(d => d.prompt)).toEqual(["x"]);
    expect(r.diagnostics).toContain("log-delivery-failed");
  });

  test("a synchronous script failure drains a held child before context disposal", async () => {
    const { host } = makeHost();
    const started = Promise.withResolvers<void>();
    const held = Promise.withResolvers<AgentReply>();
    host.workflow = () => { started.resolve(); return held.promise; };
    const result = runSandbox("function run(){ workflow('child',{}); throw new Error('parent stopped'); }", null, host);
    let finished = false;
    void result.then(() => { finished = true; }, () => { finished = true; });
    await started.promise;
    await Bun.sleep(10);
    const finishedWhileHeld = finished;
    held.resolve({ok:true, value:42});
    expect((await result).error).toBe("parent stopped");
    expect(finishedWhileHeld).toBe(false);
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

  test("an unconfigured budget read returns a typed failure", async () => {
    const { host } = makeHost();
    const r = await runSandbox(
      "async function run(){ return { total: budget.total, unbounded: budget.remaining() === Infinity }; }",
      null,
      host,
    );
    expect(r.error).toBe("sandbox-budget-unavailable");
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
      parentPath: "child-member",
    });
    expect(r.failed).toBe(true);
    expect(workflowCalls.length).toBe(0);
  });
});

describe("sandbox: the cross-model `peer` option (spec 6.1, 11)", () => {
  test("a well-formed peer label is admitted verbatim: carried on the call and in its options (journaled, hashed)", async () => {
    const { host, dispatched } = makeHost();
    const r = await runSandbox(
      "async function run(){ return await agent('p', { profile: 'producer', peer: 'reviewer-label' }); }",
      null,
      host,
    );
    expect(r.failed).toBe(false);
    expect(dispatched.map((call) => [call.peer, call.opts["peer"], call.opts["profile"]])).toEqual([["reviewer-label", "reviewer-label", "producer"]]);
  });

  test("a call that declares no peer carries none", async () => {
    const { host, dispatched } = makeHost();
    await runSandbox("async function run(){ return await agent('p', { profile: 'producer' }); }", null, host);
    expect(dispatched.length).toBe(1);
    expect(Object.hasOwn(dispatched[0]!, "peer")).toBe(false);
  });

  for (const [label, value] of [
    ["an empty label", ""], ["a label with whitespace", "two words"], ["a number", 7], ["an object", { label: "x" }],
    ["null", null], ["a label longer than 128 characters", "x".repeat(129)], ["a well-formed label", "reviewer-label"],
  ] as const) {
    test(`a peer read from data (${label}) is refused before evaluation: zero admission, zero dispatch`, async () => {
      // A peer from data cannot be proven before evaluation, whatever its value; the
      // call-site check (`INVALID_PEER_MESSAGE`) stays behind it as defence in depth.
      let admitted = 0;
      const { host, dispatched } = makeHost();
      const admit = host.admit.bind(host);
      host.admit = (call) => { admitted += 1; admit(call); };
      const r = await runSandbox(
        "async function run(args){ return await agent('p', { profile: 'producer', peer: args.peer }); }",
        { peer: value },
        host,
      );
      expect(r.failed).toBe(true);
      expect(r.preflightFailed).toBe(true);
      expect(r.error).toContain("single string literal label");
      expect([admitted, dispatched.length]).toEqual([0, 0]);
    });
  }

  test("a peer from data reached only after an earlier valid call rejects the whole module: even the first call never dispatches", async () => {
    const { host, dispatched } = makeHost();
    const r = await runSandbox(
      "async function run(args){ await agent('first', { profile: 'a', peer: 'b' }); return await agent('second', { profile: 'a', peer: args.bad }); }",
      { bad: "not a label!" },
      host,
    );
    expect(r.failed).toBe(true);
    expect(r.preflightFailed).toBe(true);
    expect(dispatched).toEqual([]);
  });

  // Each form a peer could arrive through unprovably (GUIDE.md "Writing agent() options"),
  // placed AFTER a valid first call: the module is refused before evaluation, so the first
  // call is never admitted or dispatched.
  for (const [label, options] of [
    ["a wrapped options literal", "({ profile: 'a', peer: 'reviewer' })"],
    ["a wrapped peer literal", "{ profile: 'a', peer: ('reviewer') }"],
    ["a conditional peer literal", "{ profile: 'a', peer: args.x ? 'reviewer' : 'sibling' }"],
    ["a conditional options choice carrying a peer", "args.x ? { profile: 'a', peer: 'reviewer' } : { profile: 'a' }"],
    ["an indirect computed key", "{ profile: 'a', [args.k]: 'reviewer' }"],
    ["a duplicate declaration through a spread", "{ profile: 'a', ...{ peer: 'sibling' }, peer: 'reviewer' }"],
    ["a spread carrying a peer", "{ profile: 'a', ...{ peer: 'reviewer' } }"],
    ["a spread of data carrying a peer", "{ profile: 'a', ...args.extra }"],
    ["options passed by reference", "args.options"],
  ] as const) {
    test(`${label} is refused before evaluation with zero admission and zero dispatch`, async () => {
      let admitted = 0;
      const { host, dispatched } = makeHost();
      const admit = host.admit.bind(host);
      host.admit = (call) => { admitted += 1; admit(call); };
      const r = await runSandbox(
        `async function run(args){ await agent('first', { profile: 'a', peer: 'reviewer' }); return await agent('second', ${options}); }`,
        { x: true, k: "peer", extra: { peer: "reviewer" }, options: { profile: "a", peer: "reviewer" } },
        host,
      );
      expect(r.failed).toBe(true);
      expect(r.preflightFailed).toBe(true);
      expect([admitted, dispatched.length]).toEqual([0, 0]);
    });
  }

  test("the supported forms still run: a conditional choice without a peer and a spread of an inline literal", async () => {
    const { host, dispatched } = makeHost();
    const r = await runSandbox(
      "async function run(args){ await agent('first', args.x ? { profile: 'a' } : { profile: 'b' }); " +
        "return await agent('second', { ...{ timeoutMs: 5 }, profile: 'a', peer: 'reviewer' }); }",
      { x: true },
      host,
    );
    expect(r.failed).toBe(false);
    expect(dispatched.map((call) => [call.prompt, call.opts["profile"], call.peer ?? null])).toEqual([
      ["first", "a", null], ["second", "a", "reviewer"],
    ]);
    expect(dispatched[1]!.opts["timeoutMs"]).toBe(5);
  });
});
