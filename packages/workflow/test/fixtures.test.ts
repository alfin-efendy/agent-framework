// The twelve normative runtime fixtures of spec section 10, run with the `fake`
// driver — deterministic, offline, on Windows and Linux. Each states its input,
// expected value/error and side effects. Per spec section 10, EACH fixture ships
// a known-good AND a known-bad reference: the bad reference violates THAT
// fixture's specific guarantee, and the self-test proves the guarantee predicate
// accepts the good and rejects the bad — so no assertion is vacuous or already
// contains the answer it claims to establish. Plus a boolean `false` author
// schema (B9) and the sandbox's clock-escape / effectful-meta rejections (B8).

import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { makeHarness, workspaceWriteGrant } from "./helpers.ts";
import { Journal, recordsOfKind, type RunResult } from "../src/index.ts";
import type { JournalRecord } from "@afw/schemas";

function journalOf(workRoot: string, runId: string): JournalRecord[] {
  return new Journal(path.join(workRoot, "runs", runId, "journal.jsonl")).readAll();
}

type Ref = { result: RunResult; harness: ReturnType<typeof makeHarness>; records: JournalRecord[] };

async function run(
  label: string,
  script: string,
  opts: Parameters<typeof makeHarness>[1] = {},
  args: unknown = null,
  supervisorOverrides: Parameters<typeof makeHarness>[2] = {},
): Promise<Ref> {
  const harness = makeHarness(label, opts, supervisorOverrides);
  const result = await harness.supervisor.run(
    { script, scriptId: label, args, driverId: "fake", callerGrant: workspaceWriteGrant() },
    workspaceWriteGrant(),
  );
  return { result, harness, records: journalOf(harness.workRoot, result.runId) };
}

/** The settle records of a ref, ordered by op id suffix (call-0, call-1, ...). */
function settles(ref: Ref) {
  return recordsOfKind(ref.records, "settle");
}

describe("normative runtime fixtures (fake driver): good AND bad reference per fixture", () => {
  test("F1: meta pure literals parsed; phase Scan matches; no dispatch (bad: effectful meta rejected)", async () => {
    const guarantee = (r: Ref) =>
      r.result.status === "completed" &&
      Boolean((r.result.meta as { phases?: string[] })?.phases?.includes("Scan")) &&
      r.harness.driver.dispatchCount() === 0;
    const good = await run("f1-good", "const meta = { phases: ['Scan'] }; async function run(){ return 1; }");
    // Bad reference: a meta that reads the ambient clock is NOT a pure literal and
    // is rejected before the body runs — so the "parsed + no dispatch" guarantee
    // fails for it.
    const bad = await run("f1-bad", "const meta = { phases: ['Scan'], t: Date.now() }; async function run(){ return 1; }");
    expect(guarantee(good)).toBe(true);
    expect(guarantee(bad)).toBe(false);
    expect(good.result.meta).toEqual({ phases: ["Scan"] });
    expect(good.harness.driver.dispatchCount()).toBe(0);
    expect(bad.result.status).toBe("failed");
    expect(bad.harness.driver.dispatchCount()).toBe(0);
  });

  test("F2: agent(p) no schema returns text; one dispatch + one settle (bad: driver failure)", async () => {
    const guarantee = (r: Ref) =>
      settles(r).length === 1 && settles(r)[0]!.value !== undefined && typeof r.result.value === "string";
    const good = await run("f2-good", "async function run(){ return await agent('hello'); }");
    const bad = await run("f2-bad", "async function run(){ return await agent('hello'); }", { responses: { hello: { kind: "failure" } } });
    expect(guarantee(good)).toBe(true);
    expect(guarantee(bad)).toBe(false);
    expect(good.result.value).toBe("fake:hello");
    expect(recordsOfKind(good.records, "dispatch").length).toBe(1);
    expect(settles(good).length).toBe(1);
  });

  test("F3: agent(p,{schema}) valid returns validated object; value only after validation (bad: non-conforming)", async () => {
    const schema = { type: "object", properties: { text: { type: "string" } }, required: ["text"] };
    const guarantee = (r: Ref) => settles(r)[0]!.failure === undefined && settles(r)[0]!.value !== undefined;
    const good = await run("f3-good", `async function run(){ return await agent('hi', { schema: ${JSON.stringify(schema)} }); }`);
    // Bad: the driver returns a value that does NOT satisfy the schema, so it is
    // recorded as a failure and no value is cached.
    const bad = await run("f3-bad", `async function run(){ return await agent('hi', { schema: ${JSON.stringify(schema)} }); }`, { responses: { hi: { kind: "value", value: "not-an-object" } } });
    expect(guarantee(good)).toBe(true);
    expect(guarantee(bad)).toBe(false);
    expect(good.result.value).toEqual({ text: "fake:hi" });
    expect(settles(good)[0]!.value).toEqual({ text: "fake:hi" });
  });

  test("F4: terminal failure returns null; settle.failure recorded; no value cached (bad: a success)", async () => {
    const guarantee = (r: Ref) => settles(r)[0]!.failure !== undefined && settles(r)[0]!.value === undefined;
    const good = await run("f4-good", "async function run(){ const x = await agent('boom'); return x === null ? 'null' : x; }", { responses: { boom: { kind: "failure" } } });
    const bad = await run("f4-bad", "async function run(){ const x = await agent('boom'); return x === null ? 'null' : x; }", { responses: { boom: { kind: "value", value: "ok" } } });
    expect(guarantee(good)).toBe(true);
    expect(guarantee(bad)).toBe(false);
    expect(good.result.value).toBe("null");
  });

  test("F5: parallel fills slots in input order even when b is slowest (bad: reordered thunks)", async () => {
    const responses = {
      a: { kind: "value" as const, value: "A", delayMs: 2 },
      b: { kind: "value" as const, value: "B", delayMs: 30 },
      c: { kind: "value" as const, value: "C", delayMs: 2 },
    };
    const guarantee = (r: Ref) => JSON.stringify(r.result.value) === JSON.stringify(["A", "B", "C"]);
    const good = await run("f5-good", "async function run(){ return await parallel([()=>agent('a'),()=>agent('b'),()=>agent('c')]); }", { responses });
    // Bad reference: the same calls in a different INPUT order produce a different
    // slot ordering, so the input-order guarantee fails (proving the check is real).
    const bad = await run("f5-bad", "async function run(){ return await parallel([()=>agent('c'),()=>agent('a'),()=>agent('b')]); }", { responses });
    expect(guarantee(good)).toBe(true);
    expect(guarantee(bad)).toBe(false);
    // Settlement order differs from input order: b (slowest) settles last.
    const settleOrder = settles(good).slice().sort((x, y) => x.settlementOrder - y.settlementOrder).map((s) => s.opId);
    expect(settleOrder[settleOrder.length - 1]).toBe(`${good.result.runId}-call-1`);
  });

  test("F6: invalid schema throws before dispatch; no dispatch written (bad: a valid schema dispatches)", async () => {
    const guarantee = (r: Ref) => r.result.status === "failed" && r.harness.driver.dispatchCount() === 0;
    const good = await run("f6-good", "async function run(){ return await agent('x', { schema: { type: 'not-a-type' } }); }");
    const bad = await run("f6-bad", "async function run(){ return await agent('x', { schema: { type: 'object' } }); }");
    expect(guarantee(good)).toBe(true);
    expect(guarantee(bad)).toBe(false);
    expect(recordsOfKind(good.records, "dispatch").length).toBe(0);
    expect(bad.harness.driver.dispatchCount()).toBe(1);
  });

  test("F7: precedence — explicit wins (bad: no explicit falls to profile)", async () => {
    const guarantee = (result: RunResult) => {
      const opId = Object.keys(result.precedence)[0]!;
      return result.precedence[opId]!.model.rule === "explicit";
    };
    const harness = makeHarness("f7");
    const explicit = await harness.supervisor.run(
      { script: "async function run(){ return await agent('p', { model: 'exp-m', effort: 'high' }); }", scriptId: "f7-explicit", args: null, driverId: "fake", callerGrant: workspaceWriteGrant(), profile: { model: "prof-m", effort: "low" }, hostInherited: { model: "host-m", effort: "medium" } },
      workspaceWriteGrant(),
    );
    const profiled = await harness.supervisor.run(
      { script: "async function run(){ return await agent('p'); }", scriptId: "f7-profile", args: null, driverId: "fake", callerGrant: workspaceWriteGrant(), profile: { model: "prof-m" }, hostInherited: { model: "host-m" } },
      workspaceWriteGrant(),
    );
    const inherited = await harness.supervisor.run(
      { script: "async function run(){ return await agent('p'); }", scriptId: "f7-host", args: null, driverId: "fake", callerGrant: workspaceWriteGrant(), hostInherited: { model: "host-m" } },
      workspaceWriteGrant(),
    );
    const defaulted = await harness.supervisor.run(
      { script: "async function run(){ return await agent('p'); }", scriptId: "f7-default", args: null, driverId: "fake", callerGrant: workspaceWriteGrant() },
      workspaceWriteGrant(),
    );
    expect(guarantee(explicit)).toBe(true);
    expect(guarantee(profiled)).toBe(false);
    expect(explicit.precedence[Object.keys(explicit.precedence)[0]!]!.model.value).toBe("exp-m");
    expect(profiled.precedence[Object.keys(profiled.precedence)[0]!]!.model.rule).toBe("profile");
    expect(inherited.precedence[Object.keys(inherited.precedence)[0]!]!.model.rule).toBe("host-inherited");
    expect(defaulted.precedence[Object.keys(defaulted.precedence)[0]!]!.model.rule).toBe("default");
  });

  test("F8: nondeterminism rejected before dispatch, incl. INDIRECT clock access (bad: no clock)", async () => {
    const guarantee = (r: Ref) => r.result.status === "failed" && r.harness.driver.dispatchCount() === 0;
    // Direct, indirect (constructor escape), argless Date, timers, crypto: all rejected.
    const directDate = await run("f8-date", "async function run(){ const t = Date.now(); return await agent('x'); }");
    const indirectDate = await run("f8-indirect", "async function run(){ const t = (new Date(0)).constructor.now(); return await agent('x'); }");
    const protoDate = await run("f8-proto", "async function run(){ const t = Date.prototype.constructor.now(); return await agent('x'); }");
    const argless = await run("f8-argless", "async function run(){ const d = new Date(); return await agent('x'); }");
    const rand = await run("f8-rand", "async function run(){ const r = Math.random(); return await agent('x'); }");
    const timer = await run("f8-timer", "async function run(){ setTimeout(function(){}, 0); return await agent('x'); }");
    const crypto = await run("f8-crypto", "async function run(){ crypto.getRandomValues(new Uint8Array(1)); return await agent('x'); }");
    // Bad reference: a script that uses NO ambient nondeterminism completes and
    // dispatches, so the "rejected before dispatch" guarantee fails for it.
    const bad = await run("f8-bad", "async function run(){ const d = new Date(1700000000000); return await agent('x'); }");
    for (const good of [directDate, indirectDate, protoDate, argless, rand, timer, crypto]) {
      expect(guarantee(good)).toBe(true);
    }
    expect(guarantee(bad)).toBe(false);
    expect(bad.harness.driver.dispatchCount()).toBe(1);
  });

  test("F9: args passed verbatim and recorded in run-open (bad: returns something else)", async () => {
    const args = { n: 7, tags: ["a", "b"] };
    const guarantee = (r: Ref) =>
      JSON.stringify(r.result.value) === JSON.stringify(args) &&
      JSON.stringify(recordsOfKind(r.records, "run-open")[0]!.args) === JSON.stringify(args);
    const good = await run("f9-good", "async function run(a){ return a; }", {}, args);
    const bad = await run("f9-bad", "async function run(a){ return { different: true }; }", {}, args);
    expect(guarantee(good)).toBe(true);
    expect(guarantee(bad)).toBe(false);
  });

  test("F10: concurrency cap queues excess; none dropped (bad: a cap wide enough shows no queueing)", async () => {
    const responses = {
      j0: { kind: "value" as const, value: 0, delayMs: 15 },
      j1: { kind: "value" as const, value: 1, delayMs: 15 },
      j2: { kind: "value" as const, value: 2, delayMs: 15 },
      j3: { kind: "value" as const, value: 3, delayMs: 15 },
      j4: { kind: "value" as const, value: 4, delayMs: 15 },
    };
    const script = "async function run(){ return await parallel([()=>agent('j0'),()=>agent('j1'),()=>agent('j2'),()=>agent('j3'),()=>agent('j4')]); }";
    // Dispatch is journalled after acquiring the slot, and settlement before
    // releasing it. Count outstanding calls independently of filesystem latency.
    const guarantee = (r: Ref) => {
      let outstanding = 0;
      let peak = 0;
      for (const row of r.records) {
        if (row.kind === "dispatch") peak = Math.max(peak, ++outstanding);
        if (row.kind === "settle") outstanding--;
      }
      return r.harness.driver.dispatchCount() === 5 && peak === 2 && outstanding === 0;
    };
    const good = await run("f10-good", script, { responses }, null, { maxConcurrency: 2 });
    // Bad reference: with a cap >= the fan-out, every call starts at once, so the
    // two-slot limit is observably exceeded.
    const bad = await run("f10-bad", script, { responses }, null, { maxConcurrency: 5 });
    expect(guarantee(good)).toBe(true);
    expect(guarantee(bad)).toBe(false);
    expect(good.result.value).toEqual([0, 1, 2, 3, 4]);
    expect(bad.harness.driver.dispatchCount()).toBe(5); // none dropped either way
  });

  test("F11: validation cases incl. a genuine driver refusal → no guessed value (bad: the refusal guesses)", async () => {
    const script = `
      async function run(){
        const a = await agent('absent', { schema: { type:'object', properties:{ a:{ type:'number' } } } });
        const b = await agent('nul', { schema: { type:['number','null'] } });
        const c = await agent('coerce', { schema: { type:'number' } });
        const d = await agent('refuse', { schema: { type:'object' } });
        return { a, b, c, d };
      }`;
    const baseResponses = {
      absent: { kind: "value" as const, value: {} },
      nul: { kind: "value" as const, value: null },
      coerce: { kind: "value" as const, value: "42" },
    };
    // Good: the refusal is an ACTUAL driver-boundary refusal (the agent declines,
    // needing input) — not a value the test pre-baked — so `d` stays null and the
    // step settles as a failure with NO cached value.
    const good = await run("f11-good", script, {
      responses: {
        ...baseResponses,
        refuse: { kind: "failure", failure: { code: "needs-input", message: "the step needs input rather than guessing", remediation: "provide the missing input and re-run", retriable: true } },
      },
    });
    // Bad reference: the "refusal" instead GUESSES a value; now `d` is a cached
    // value, violating the no-guess guarantee.
    const bad = await run("f11-bad", script, { responses: { ...baseResponses, refuse: { kind: "value", value: { guessed: true } } } });

    const refusalSettle = (r: Ref) => new Map(settles(r).map((s) => [s.opId, s])).get(`${r.result.runId}-call-3`)!;
    const guarantee = (r: Ref) => refusalSettle(r).failure !== undefined && refusalSettle(r).value === undefined && (r.result.value as { d: unknown }).d === null;
    expect(guarantee(good)).toBe(true);
    expect(guarantee(bad)).toBe(false);
    // The other validation cases on the good reference.
    expect(good.result.value).toEqual({ a: {}, b: null, c: 42, d: null });
    const byOp = new Map(settles(good).map((s) => [s.opId, s]));
    expect(byOp.get(`${good.result.runId}-call-0`)!.value).toEqual({});
    expect(byOp.get(`${good.result.runId}-call-1`)!.value).toBeNull();
    expect(byOp.get(`${good.result.runId}-call-2`)!.value).toBe(42);
    // The refusal reason is the driver's own, preserved (not fabricated by the runtime).
    expect(refusalSettle(good).failure!.code).toBe("needs-input");
  });

  test("F12: replay returns cached results with zero new dispatch (bad: a changed call re-dispatches)", async () => {
    const script = "async function run(){ const a = await agent('one'); const b = await agent('two'); return [a,b]; }";
    const harness = makeHarness("f12");
    const first = await harness.supervisor.run(
      { script, scriptId: "f12", args: null, driverId: "fake", callerGrant: workspaceWriteGrant() },
      workspaceWriteGrant(),
    );
    const records = journalOf(harness.workRoot, first.runId);

    const replayUnchanged = await harness.supervisor.run(
      { script, scriptId: "f12", args: null, driverId: "fake", callerGrant: workspaceWriteGrant(), runId: `${first.runId}-replay` },
      workspaceWriteGrant(),
      { records },
    );
    // Bad reference: a changed prompt diverges and runs live, so a dispatch record
    // IS written (the "zero new dispatch" guarantee fails for it).
    const changed = "async function run(){ const a = await agent('one'); const b = await agent('two-changed'); return [a,b]; }";
    const replayChanged = await harness.supervisor.run(
      { script: changed, scriptId: "f12", args: null, driverId: "fake", callerGrant: workspaceWriteGrant(), runId: `${first.runId}-changed` },
      workspaceWriteGrant(),
      { records },
    );
    const dispatchRecords = (runId: string) => recordsOfKind(journalOf(harness.workRoot, runId), "dispatch").length;
    expect(dispatchRecords(replayUnchanged.runId)).toBe(0);
    expect(dispatchRecords(replayChanged.runId)).toBeGreaterThan(0);
    expect(replayUnchanged.value).toEqual(["fake:one", "fake:two"]);
  });

  test("B9: a boolean `false` author schema admits no value (never silently disabled)", async () => {
    const guarantee = (r: Ref) => settles(r)[0]!.failure !== undefined && settles(r)[0]!.value === undefined && r.result.value === null;
    // Good: schema=false rejects the driver's value → failure settle, null result.
    const good = await run("b9-good", "async function run(){ return await agent('x', { schema: false }); }");
    // Bad reference: schema=true accepts the value → a value is cached, so the
    // "false admits nothing" guarantee fails (proving false is NOT treated as absent).
    const bad = await run("b9-bad", "async function run(){ return await agent('x', { schema: true }); }");
    expect(guarantee(good)).toBe(true);
    expect(guarantee(bad)).toBe(false);
    expect(bad.result.value).not.toBeNull();
  });

  test("B8: an EFFECTFUL meta (not a pure literal) is rejected before dispatch", async () => {
    // A meta whose value is computed by reaching for a host effect (dispatch) is
    // rejected: top-level code runs with no `agent` installed, so the call throws
    // before any effect, and no dispatch is issued.
    const effectful = await run("b8-effectful", "const meta = { phases: [ agent('leak') ] }; async function run(){ return 1; }");
    expect(effectful.result.status).toBe("failed");
    expect(effectful.harness.driver.dispatchCount()).toBe(0);
  });
});
