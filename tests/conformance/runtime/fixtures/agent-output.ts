// Subject 5.B — Agent calls and structured output (spec section 5).
//
// F2 covers terminal text on a recording route (and that a result-tool "success"
// requires its receipt). F3 verifies structured provenance (native, accepted tool
// receipt, same-session repair). F4 and F6 distinguish worker failure from a
// pre-dispatch schema error. F11 and F46 exercise validation, refusal and pending
// input. F40 binds a playbook and the step grant.

import { createHash } from "node:crypto";
import { join } from "node:path";
import { defineFixture, type Fixture } from "./_fixture.ts";
import { assert, assertEqual, assertStrictEqual, envelopeCode } from "./_assert.ts";
import { dispatches, makeFakeHarness, runFake, settles, type Ref } from "../_harness.ts";
import { freshWorkRoot, makeSupervisor, tick, WRITE } from "../_support.ts";
import { runAcpRoute, runClaudeRoute, routeSettles, writeClaudeScript } from "../_recording.ts";
import { FakeDriver } from "../../../../packages/workflow/src/drivers/fake.ts";
import { ScriptedAcpTransport, RecordingAcpPermissionTransport, acpContext } from "../../../../packages/workflow/test/support/acp-transports.ts";
import { offlineAcp } from "../../../../packages/workflow/test/support/offline-drivers.ts";
import {
  AcpGenericDriver,
  canonicalGrant,
  readOnlyGrant,
  workspaceWriteGrant,
  type AcpPromptReply,
  type AcpTransport,
  type DispatchRequest,
  type Grant,
} from "@afw/workflow";
import { validate } from "@afw/schemas";
import { journalOf, recordsOfKind } from "../_harness.ts";

const TEXT_SCHEMA = { type: "object", properties: { text: { type: "string" } }, required: ["text"] };
const LINES_SCHEMA = {
  type: "object",
  properties: { lines: { type: "array", items: { type: "string" } } },
  required: ["lines"],
  additionalProperties: false,
};

/** A normalized settlement observation shared across F2/F3's good and bad references. */
interface SettleShape {
  readonly route: string;
  readonly outputSource: string | undefined;
  /** The settled (journaled) value. */
  readonly value: unknown;
  /** The value the GUEST script actually received and returned. */
  readonly guestValue: unknown;
  readonly hasReceipt: boolean;
  /** A schema flag reached the wire (native `--json-schema`). */
  readonly schemaFlagOnWire: boolean;
  /** A result tool was mounted for the attempt (the transport recorded an injected tool). */
  readonly mounted: boolean;
  readonly dispatchCount: number;
  readonly settleCount: number;
  readonly prompts: number;
  readonly failed: boolean;
}

/** The transport recorded a result-tool injection at `session/new` (any tool name but `<none>`). */
function injected(events: readonly string[]): boolean {
  return events.some((e) => /^session\/new injected=(?!<none>)\S+/.test(e));
}

function shapeOf(route: string, records: ReturnType<typeof journalOf>, guestValue: unknown, wire: { schemaFlag: boolean; mounted: boolean; prompts: number }): SettleShape {
  const ss = routeSettles(records);
  const settle = ss[0];
  return {
    route,
    outputSource: settle?.outputSource,
    value: settle?.value,
    guestValue,
    hasReceipt: settle?.resultToolReceipt !== undefined,
    schemaFlagOnWire: wire.schemaFlag,
    mounted: wire.mounted,
    dispatchCount: recordsOfKind(records, "dispatch").length,
    settleCount: ss.length,
    prompts: wire.prompts,
    failed: settle?.failure !== undefined,
  };
}

/** A schema-less terminal-text settlement on the NATIVE (claude) recording route. */
async function f2NativeText(): Promise<SettleShape> {
  const scriptPath = writeClaudeScript("f2-native", { responses: { hello: { text: "ready" } } });
  const run = await runClaudeRoute("f2-text", "async function run(){ return await agent('hello'); }", { scriptPath });
  const calls = run.transport.calls.filter((c) => c.prompt === "hello");
  return shapeOf("native", run.records, run.result.value, {
    schemaFlag: calls.some((c) => c.args.includes("--json-schema")), mounted: false, prompts: calls.length,
  });
}

/** A schema-less terminal-text settlement on the TOOL-MODE (acp) recording route. */
async function f2AcpText(): Promise<SettleShape> {
  const run = await runAcpRoute("f2-acp-text", "async function run(){ return await agent('hello'); }", { text: "ready" });
  return shapeOf("tool", run.records, run.result.value, {
    schemaFlag: false, mounted: injected(run.transport.events), prompts: run.transport.events.filter((e) => e.startsWith("prompt ")).length,
  });
}

/** A schema-less terminal-text settlement on a REPAIR-capable recording route. */
async function f2RepairText(): Promise<SettleShape> {
  const transport = new ScriptedAcpTransport({ toolsPresent: false, reply: () => ({ kind: "text", text: "ready" }) });
  const { supervisor, workRoot } = makeSupervisor("f2-repair-text", { "acp-generic": offlineAcp(transport, "repair") });
  const result = await supervisor.run(
    { script: "async function run(){ return await agent('hello'); }", scriptId: "f2-repair-text", args: null, driverId: "acp-generic", callerGrant: readOnlyGrant() },
    readOnlyGrant(),
  );
  return shapeOf("repair", journalOf(workRoot, result.runId), result.value, {
    schemaFlag: false, mounted: injected(transport.events), prompts: transport.events.filter((e) => e.startsWith("prompt ")).length,
  });
}

/** The schema-less text guarantee: exactly one dispatch, prompt and text settlement of `ready`, no flag, mount or receipt. */
function textHolds(e: SettleShape): boolean {
  return e.outputSource === "text" && e.value === "ready" && e.guestValue === "ready" && !e.hasReceipt &&
    !e.schemaFlagOnWire && !e.mounted && e.dispatchCount === 1 && e.settleCount === 1 && e.prompts === 1 && !e.failed;
}

export const f2: Fixture = defineFixture<SettleShape>({
  id: "F2",
  subject: "5.B",
  title: "a schema-less call returns the exact terminal text `ready` to the guest on EVERY recording route (native, tool-mode, repair): one dispatch, one prompt, one text settlement, no schema flag, no tool mount, no receipt; an explicit boolean schema with no tool submission fails",
  guarantee: textHolds,
  // The schema-less terminal-text settlement holds on all three recording routes.
  good: async () => [await f2NativeText(), await f2AcpText(), await f2RepairText()],
  // Bad: a result-tool SUCCESS is NOT the text path — its source is result-tool, a tool
  // was mounted and it carries a receipt, so the "text, no mount, no receipt" guarantee rejects it.
  bad: async () => {
    const run = await runAcpRoute(
      "f2-tool",
      `async function run(){ return await agent('give', { schema: ${JSON.stringify(LINES_SCHEMA)} }); }`,
      { mode: "good", result: { lines: ["a"] } },
    );
    return shapeOf("tool", run.records, run.result.value, {
      schemaFlag: false, mounted: injected(run.transport.events), prompts: run.transport.events.filter((e) => e.startsWith("prompt ")).length,
    });
  },
  expected: async (goods) => {
    for (const e of goods) {
      assertStrictEqual(e.guestValue, "ready", `F2 (${e.route}) the guest receives the exact terminal text`);
      assertStrictEqual(e.value, "ready", `F2 (${e.route}) the settlement journals the exact terminal text`);
      assertStrictEqual(e.outputSource, "text", `F2 (${e.route}) the schema-less settlement source is text`);
      assertStrictEqual(e.dispatchCount, 1, `F2 (${e.route}) exactly one dispatch is journaled`);
      assertStrictEqual(e.settleCount, 1, `F2 (${e.route}) exactly one settlement is journaled`);
      assertStrictEqual(e.prompts, 1, `F2 (${e.route}) exactly one prompt reached the recording transport`);
      assert(!e.schemaFlagOnWire, `F2 (${e.route}) no schema flag reached the wire`);
      assert(!e.mounted, `F2 (${e.route}) no result tool was mounted for the schema-less attempt`);
      assert(!e.hasReceipt, `F2 (${e.route}) the text settlement carries no receipt`);
    }
    assertEqual(goods.map((e) => e.route), ["native", "tool", "repair"], "F2 covers every recording route");
    // A result-tool SUCCESS must carry its receipt (reject a journal that labels a
    // result-tool success without one).
    const tool = await runAcpRoute(
      "f2-receipt",
      `async function run(){ return await agent('give', { schema: ${JSON.stringify(LINES_SCHEMA)} }); }`,
      { mode: "good", result: { lines: ["x"] } },
    );
    const toolSettle = routeSettles(tool.records)[0]!;
    assertStrictEqual(toolSettle.outputSource, "result-tool", "F2 result-tool success has source result-tool");
    assert(toolSettle.resultToolReceipt !== undefined, "F2 result-tool success carries its receipt");
    // An explicitly supplied boolean `false` schema still selects the structured path
    // (it is never treated as an absent schema) and admits no value.
    const boolFalse = await runFake("f2-bool-false", "async function run(){ return await agent('x', { schema: false }); }");
    assert(settles(boolFalse)[0]!.failure !== undefined, "F2 boolean false schema admits no value");
    assertStrictEqual(boolFalse.result.value, null, "F2 boolean false schema yields null");
    const boolTrue = await runFake("f2-bool-true", "async function run(){ return await agent('x', { schema: true }); }");
    assert(boolTrue.result.value !== null, "F2 boolean true schema selects the structured path and caches a value");
    // The journal contract REQUIRES the receipt for a result-tool success: the real
    // success record validates, but the same record with its receipt stripped is rejected.
    assert(validate("journal", toolSettle).ok, "F2 a result-tool success WITH its receipt is a valid journal record");
    const withoutReceipt = { ...(toolSettle as Record<string, unknown>) };
    delete withoutReceipt["resultToolReceipt"];
    assert(!validate("journal", withoutReceipt).ok, "F2 a result-tool success WITHOUT its receipt is rejected by the journal contract");
    // A tool-mode call whose turn returns assistant text with NO submission fails (never text).
    const noSub = await runAcpRoute(
      "f2-no-sub",
      `async function run(){ const x = await agent('give', { schema: ${JSON.stringify(LINES_SCHEMA)} }); return x === null ? 'null' : x; }`,
      { mode: "text-no-tool", result: { lines: ["x"] } },
    );
    assertStrictEqual(routeSettles(noSub.records)[0]!.failure?.code, "result-tool-missing-submission", "F2 a tool-mode call with no submission fails (never accepts text)");
    assertStrictEqual(noSub.result.value, "null", "F2 the no-submission call caches no value");
    // An EXPLICIT boolean `true` schema selects the structured path, so a tool-mode turn that
    // returns only assistant text (no submission) fails exactly as an object schema does — a
    // boolean true is never treated as a schema-less text call on a tool route.
    const boolTrueNoSub = await runAcpRoute(
      "f2-bool-true-no-sub",
      "async function run(){ const x = await agent('give', { schema: true }); return x === null ? 'null' : x; }",
      { mode: "text-no-tool", result: { lines: ["x"] } },
    );
    assertStrictEqual(routeSettles(boolTrueNoSub.records)[0]!.failure?.code, "result-tool-missing-submission", "F2 an explicit boolean true schema with no tool submission fails (never accepts text)");
    assert(injected(boolTrueNoSub.transport.events), "F2 the explicit boolean schema mounted the result tool on the tool-mode route");
    assertStrictEqual(boolTrueNoSub.result.value, "null", "F2 the boolean-true no-submission call caches no value");
  },
});

interface ProvenanceShape {
  readonly rung: string;
  readonly outputSource: string | undefined;
  readonly value: unknown;
  /** The value the GUEST script actually received and returned. */
  readonly guestValue: unknown;
  readonly failed: boolean;
  /** The rung-specific wire/receipt binding held (schema flag, mounted tool + bound receipt, same-session repair). */
  readonly wireBound: boolean;
}

/** Guest value equals the validated structured value AND the rung's wire binding holds. */
function provenanceHolds(e: ProvenanceShape): boolean {
  return !e.failed && e.value !== undefined && JSON.stringify(e.guestValue) === JSON.stringify(e.value) && e.wireBound;
}

export const f3: Fixture = defineFixture<ProvenanceShape>({
  id: "F3",
  subject: "5.B",
  title: "structured provenance on every rung — native terminal (schema flag on the wire), accepted tool receipt (mounted tool, receipt bound to the exact attempt and payload), same-session repair (two prompts, one session, distinct attempts) — and the guest receives exactly the validated object on each",
  guarantee: provenanceHolds,
  good: async () => {
    // Native: the claude recording route decodes the terminal structured_output.
    const native = await runClaudeRoute(
      "f3-native",
      `async function run(){ return await agent('hi', { schema: ${JSON.stringify(TEXT_SCHEMA)} }); }`,
    );
    const nativeSettle = routeSettles(native.records)[0]!;
    const nativeCall = native.transport.calls.find((c) => c.prompt === "hi");
    // Result-tool: the acp recording route submits an accepted closed payload.
    const tool = await runAcpRoute(
      "f3-tool",
      `async function run(){ return await agent('give', { schema: ${JSON.stringify(LINES_SCHEMA)} }); }`,
      { mode: "good", result: { lines: ["ok"] } },
    );
    const toolSettle = routeSettles(tool.records)[0]!;
    const toolReceipt = toolSettle.resultToolReceipt;
    // Repair: an eligible recording route returns invalid text, then a valid object
    // on ONE same-session repair prompt.
    const repair = await runRepair();
    const prompts = repair.transport.events.filter((e) => e.startsWith("prompt "));
    return [
      { rung: "native", outputSource: nativeSettle.outputSource, value: nativeSettle.value, guestValue: native.result.value, failed: nativeSettle.failure !== undefined,
        wireBound: Boolean(nativeCall?.args.includes("--json-schema")) },
      { rung: "result-tool", outputSource: toolSettle.outputSource, value: toolSettle.value, guestValue: tool.result.value, failed: toolSettle.failure !== undefined,
        wireBound: injected(tool.transport.events) && toolReceipt?.attemptId === `${tool.result.runId}-call-0-a1` &&
          toolReceipt?.outputDigest === createHash("sha256").update(JSON.stringify(toolSettle.value)).digest("hex") },
      { rung: "repair", outputSource: repair.settle.outputSource, value: repair.settle.value, guestValue: repair.guestValue, failed: repair.settle.failure !== undefined,
        wireBound: prompts.length === 2 && prompts.every((p) => p.includes("acp-session-1")) && new Set(prompts.map((p) => p.split("attempt=")[1])).size === 2 },
    ];
  },
  // Bad: a schema-bearing call whose result does not conform is a validation failure
  // with no cached value (the guest receives null).
  bad: async () => {
    const run = await runFake(
      "f3-bad",
      `async function run(){ return await agent('hi', { schema: ${JSON.stringify(TEXT_SCHEMA)} }); }`,
      { responses: { hi: { kind: "value", value: "not-an-object" } } },
    );
    const settle = settles(run)[0]!;
    return { rung: "fake", outputSource: settle.outputSource, value: settle.value, guestValue: run.result.value, failed: settle.failure !== undefined, wireBound: true };
  },
  expected: async ([native, tool, repair]) => {
    assertStrictEqual(native!.outputSource, "native", "F3 native provenance");
    assertStrictEqual(tool!.outputSource, "result-tool", "F3 result-tool provenance");
    assertStrictEqual(repair!.outputSource, "repair", "F3 repair provenance");
    // The REAL decoded guest values on each rung (not merely the provenance label).
    assertEqual(native!.guestValue, { text: "fake-claude:hi" }, "F3 the guest receives the native rung's decoded structured value");
    assertEqual(tool!.guestValue, { lines: ["ok"] }, "F3 the guest receives the accepted submitted payload");
    assertEqual(repair!.guestValue, { lines: 2 }, "F3 the guest receives the validated second (same-session) reply");
    assert(native!.wireBound, "F3 the native rung put the schema flag on the wire");
    assert(tool!.wireBound, "F3 the result-tool rung mounted the tool and its receipt binds the exact attempt and the exact submitted payload");
    assert(repair!.wireBound, "F3 the repair rung re-prompted exactly once in the SAME session with a distinct attempt id");
    // A repair whose reply lands on a SWITCHED session fails the step with no cached value.
    const switched = await runSwitchedRepair();
    assert(switched.failed, "F3 a switched-session repair fails the step");
    assertStrictEqual(switched.value, undefined, "F3 a switched-session repair caches no value");
  },
});

const REPAIR_SCHEMA = { type: "object", properties: { lines: { type: "number" } }, required: ["lines"], additionalProperties: false };

/** A transport whose REPAIR reply lands on a different session id (a session change the driver must reject). */
class SwitchedSessionTransport implements AcpTransport {
  readonly launch = "scripted" as const;
  readonly route = "acp-peer";
  async sessionNew(): Promise<{ sessionId: string; reportedTools: string[] }> {
    return { sessionId: "s1", reportedTools: [] };
  }
  async setConfigOption(_id: string, want: { model: string; effort: string }): Promise<{ applied: true; model: string; effort: string }> {
    return { applied: true, ...want };
  }
  async toolsList(): Promise<string[]> {
    return [];
  }
  async prompt(sessionId: string, req: DispatchRequest): Promise<AcpPromptReply> {
    const repair = req.attemptId.endsWith("-repair");
    return { kind: "text", text: repair ? '{"lines": 2}' : "not JSON yet", sessionId: repair ? "s2-switched" : sessionId, turnId: "1" };
  }
}

async function runSwitchedRepair(): Promise<{ failed: boolean; value: unknown }> {
  const { supervisor, workRoot } = makeSupervisor("f3-switched", { "acp-generic": offlineAcp(new SwitchedSessionTransport(), "repair") });
  const result = await supervisor.run(
    { script: `async function run(){ const x = await agent('x', { schema: ${JSON.stringify(REPAIR_SCHEMA)} }); return x === null ? 'null' : x; }`, scriptId: "f3-switched", args: null, driverId: "acp-generic", callerGrant: readOnlyGrant() },
    readOnlyGrant(),
  );
  const settle = journalOf(workRoot, result.runId).filter((r): r is SettleRecord => r.kind === "settle")[0]!;
  return { failed: settle.failure !== undefined, value: settle.value };
}
type SettleRecord = Extract<ReturnType<typeof journalOf>[number], { kind: "settle" }>;
async function runRepair(): Promise<{ settle: SettleRecord; transport: ScriptedAcpTransport; guestValue: unknown }> {
  const transport = new ScriptedAcpTransport({
    toolsPresent: false,
    reply: (req) => (req.attemptId.endsWith("-repair") ? { kind: "text", text: '{"lines": 2}' } : { kind: "text", text: "not JSON yet" }),
  });
  const { supervisor, workRoot } = makeSupervisor("f3-repair", { "acp-generic": offlineAcp(transport, "repair") });
  const result = await supervisor.run(
    {
      script: `async function run(){ return await agent('x', { schema: ${JSON.stringify(REPAIR_SCHEMA)} }); }`,
      scriptId: "f3-repair",
      args: null,
      driverId: "acp-generic",
      callerGrant: readOnlyGrant(),
    },
    readOnlyGrant(),
  );
  const settle = journalOf(workRoot, result.runId).filter((r): r is SettleRecord => r.kind === "settle")[0]!;
  return { settle, transport, guestValue: result.value };
}

// The script returns the ACTUAL guest value (and whether it is genuinely `null`), so a
// runtime that substituted a string or a cached value could not pass.
const F4_SCRIPT = "async function run(){ const x = await agent('boom'); return { got: x, isNull: x === null }; }";

export const f4: Fixture = defineFixture<Ref>({
  id: "F4",
  subject: "5.B",
  title: "terminal failure/skip returns a genuine null to the guest; settle.failure recorded, no value cached",
  guarantee: (r) =>
    settles(r)[0]!.failure !== undefined && settles(r)[0]!.value === undefined && (r.result.value as { isNull: boolean }).isNull === true,
  good: () => runFake("f4-good", F4_SCRIPT, { responses: { boom: { kind: "failure" } } }),
  bad: () => runFake("f4-bad", F4_SCRIPT, { responses: { boom: { kind: "value", value: "ok" } } }),
  expected: async ([good]) => {
    assertStrictEqual((good!.result.value as { got: unknown }).got, null, "F4 the guest observes a genuine null (not a string) on a terminal failure");
    // A skip is also a recorded failure outcome: the guest observes null and no value is cached.
    const skipped = await runFake("f4-skip", F4_SCRIPT, { responses: { boom: { kind: "skip" } } });
    assert(settles(skipped)[0]!.failure !== undefined, "F4 a skip is a recorded failure");
    assertStrictEqual(settles(skipped)[0]!.value, undefined, "F4 a skip caches no value");
    assertStrictEqual((skipped.result.value as { got: unknown }).got, null, "F4 the guest observes a genuine null on a skip");
  },
});

export const f6: Fixture = defineFixture<Ref>({
  id: "F6",
  subject: "5.B",
  title: "an invalid schema throws before dispatch; no dispatch written",
  guarantee: (r) => r.result.status === "failed" && r.harness.driver.dispatchCount() === 0,
  good: () => runFake("f6-good", "async function run(){ return await agent('x', { schema: { type: 'not-a-type' } }); }"),
  bad: () => runFake("f6-bad", "async function run(){ return await agent('x', { schema: { type: 'object' } }); }"),
  expected: ([good]) => {
    assertEqual(dispatches(good!).length, 0, "F6 writes no dispatch for an invalid schema");
    // The specific invalid-schema diagnostic: the schema is rejected BEFORE dispatch.
    const error = good!.result.error ?? "";
    assert(error.includes("invalid output schema"), `F6 surfaces the invalid-schema diagnostic, got ${JSON.stringify(error)}`);
    assert(error.includes("rejected before dispatch"), "F6 the invalid schema is rejected before dispatch");
  },
});

// Per spec F11: {} to a REQUIRED-answer schema, {} to an OPTIONAL-answer schema, an
// explicit null to a nullable schema, and the scalar string "7" to an integer schema.
const F11_SCRIPT = `
  async function run(){
    const req = await agent('req', { schema: { type:'object', properties:{ answer:{ type:'string' } }, required:['answer'] } });
    const opt = await agent('opt', { schema: { type:'object', properties:{ answer:{ type:'string' } } } });
    const nul = await agent('nul', { schema: { type:['number','null'] } });
    const int = await agent('int', { schema: { type:'integer' } });
    return { req, opt, nul, int };
  }`;
const F11_BASE = {
  req: { kind: "value" as const, value: {} },
  opt: { kind: "value" as const, value: {} },
  nul: { kind: "value" as const, value: null },
  int: { kind: "value" as const, value: "7" },
};
function f11SettleOf(ref: Ref, call: number) {
  return new Map(settles(ref).map((s) => [s.opId, s])).get(`${ref.result.runId}-call-${call}`)!;
}

export const f11: Fixture = defineFixture<Ref>({
  id: "F11",
  subject: "5.B",
  title: "validation: a REQUIRED missing property → result-invalid null; an OPTIONAL missing property → {}; explicit null → success null; the scalar string \"7\" → the integer 7",
  // The required-missing case is the refuse-to-guess: result-invalid with a null slot.
  guarantee: (r) =>
    f11SettleOf(r, 0).failure !== undefined &&
    f11SettleOf(r, 0).value === undefined &&
    (r.result.value as { req: unknown }).req === null,
  good: () => runFake("f11-good", F11_SCRIPT, { responses: F11_BASE }),
  // Bad: the required case GUESSES a schema-valid object, so `req` is cached (no refusal).
  bad: () => runFake("f11-bad", F11_SCRIPT, { responses: { ...F11_BASE, req: { kind: "value", value: { answer: "guessed" } } } }),
  expected: ([good]) => {
    assertEqual(good!.result.value, { req: null, opt: {}, nul: null, int: 7 }, "F11 returns the four validated slots");
    assertStrictEqual(f11SettleOf(good!, 0).failure!.code, "result-invalid", "F11 a required missing property is result-invalid (refuse-to-guess)");
    assertStrictEqual(f11SettleOf(good!, 0).value, undefined, "F11 the required-missing case caches no value");
    assertEqual(f11SettleOf(good!, 1).value, {}, "F11 an absent OPTIONAL property is a cached {}");
    assertStrictEqual(f11SettleOf(good!, 2).value, null, "F11 explicit null is a successful cached null");
    assertStrictEqual(f11SettleOf(good!, 3).value, 7, "F11 the scalar string \"7\" is coerced to the integer 7");
    // None of the validation outcomes (refuse-to-guess, optional {}, nullable null, coercion)
    // is a question: no pending decision is created on the run.
    assertStrictEqual(good!.harness.supervisor.pendingItemOf(good!.result.runId), undefined, "F11 no validation case creates a pending question");
  },
});

// F40 — playbook + step grant. Driven through the REAL receivers: the supervisor's
// receiver-derived step-grant narrowing (`permissions` option) records the EXACT
// narrowed authority on the dispatch; the ACP permission broker (spec 7.6) binds each
// request to the step grant (least-privileged offered id, a fail-closed denial on an
// option that raises above it, and a per-request deadline), observed on a recording
// transport. The playbook descriptor-backed path (valid artifact / unknown-playbook /
// unverified) rests on the installed descriptor registry (the W5-PAT deliverable) and
// the pinned-checker verification proven by F49; the supervisor refuses it fail-closed
// (`playbook-descriptor-unavailable`) and GATE-3 proves the live descriptor binding.

function fakeClock(): { now: () => number; advance: (ms: number) => void } {
  let ms = 0;
  return { now: () => ms, advance: (delta: number) => { ms += delta; } };
}

type AcpDecision = { readonly decision: string; readonly optionId?: string | undefined; readonly code?: string | undefined };
interface AcpPermissionEvidence {
  readonly permWrite: AcpDecision;
  readonly permIncompatible: AcpDecision;
  readonly permRead: AcpDecision;
  readonly permHeld: AcpDecision;
  readonly executedWrites: string[];
  readonly pendingAfterCleanup: number;
}

/** Drive the ACP permission broker (spec 7.6) under a step grant, on a recording transport. */
async function runAcpPermissions(grant: Grant): Promise<AcpPermissionEvidence> {
  const clock = fakeClock();
  const transport = new RecordingAcpPermissionTransport({ now: clock.now, advance: clock.advance });
  const driver = new AcpGenericDriver(transport, "tool", { now: clock.now, permissionDeadlineMs: 1_000 });
  const req = acpPermReq(grant);
  await driver.dispatch(req, acpContext(transport, req, "tool"));
  const decisionOf = (id: string) => transport.decisions.find((d) => d.requestId === id)?.decision as Record<string, unknown> | undefined;
  const d = (id: string) => {
    const dec = decisionOf(id) ?? {};
    return { decision: String(dec["decision"] ?? "none"), optionId: dec["optionId"] as string | undefined, code: dec["code"] as string | undefined };
  };
  return { permWrite: d("perm-write"), permIncompatible: d("perm-incompatible"), permRead: d("perm-read"), permHeld: d("perm-held"), executedWrites: transport.executedWrites, pendingAfterCleanup: transport.pendingAfterCleanup };
}

function acpPermReq(grant: Grant): DispatchRequest {
  return {
    opId: "op-1", callIdentity: "call-0", runId: "run-1", stepId: "call-0", attemptId: "op-1-a1",
    prompt: "do it", model: "m", effort: "medium", grant, worktree: { path: "/afw/wt", baseCommit: "c", owner: "run-1" },
    interaction: "autonomous", timeoutMs: 60_000, attachments: [], options: {},
  } as DispatchRequest;
}

/** The run grant for the narrowing probe: workspace-write allowing exactly two tools. */
const RUN_GRANT: Grant = { level: "workspace-write", tools: { allow: ["read-file", "write-file"], deny: [] }, network: "broker-only" };

/**
 * Run a workflow whose one call narrows its permissions; return the receiver-derived
 * step grant the driver actually SEES (`req.grant`), or the receiver's refusal. The
 * recording driver captures the exact authority the trusted receiver resolved.
 */
async function runNarrowing(scriptPermissions: string): Promise<{ ok: boolean; grant?: Grant | undefined; code?: string | undefined }> {
  const captured: Grant[] = [];
  const driver = new FakeDriver({ defaultResponse: (req) => { captured.push(req.grant as Grant); return { kind: "value", value: "ok" }; } });
  const { supervisor } = makeSupervisor("f40-narrow", { fake: driver });
  try {
    await supervisor.run(
      { script: `async function run(){ return await agent('p', { permissions: ${scriptPermissions} }); }`, scriptId: "f40-narrow", args: null, driverId: "fake", callerGrant: RUN_GRANT },
      RUN_GRANT,
    );
    return captured.length > 0 ? { ok: true, grant: captured[0]! } : { ok: false, code: "no-dispatch" };
  } catch (error) {
    return { ok: false, code: envelopeCode(error) };
  }
}

export const f40: Fixture = defineFixture<AcpPermissionEvidence>({
  id: "F40",
  subject: "5.B",
  title: "step grant + ACP permission requests: the receiver narrows to the exact authority and binds each request to the step grant (least-privileged id, fail-closed denial, per-request deadline); the playbook descriptor path is refused fail-closed",
  guarantee: (e) => e.permWrite.decision === "allow" && e.permWrite.optionId === "allow-write-once",
  // Under a workspace-write step grant the write is permitted with the least-privileged option.
  good: () => runAcpPermissions(workspaceWriteGrant()),
  // Bad: under a READ-ONLY step grant the same write request is denied (binds to the step grant).
  bad: () => runAcpPermissions(readOnlyGrant()),
  expected: async ([ws]) => {
    // The ACP broker (spec 7.6) on the recording transport, under workspace-write.
    assertStrictEqual(ws!.permWrite.decision, "allow", "F40 the ACP broker permits the write under workspace-write");
    assertStrictEqual(ws!.permWrite.optionId, "allow-write-once", "F40 the least-privileged offered option is selected (once, not always)");
    assertStrictEqual(ws!.permIncompatible.decision, "deny", "F40 an option that raises above the step grant is denied");
    assertStrictEqual(ws!.permIncompatible.code, "permission-denied", "F40 the incompatible request fails closed");
    assertStrictEqual(ws!.permRead.decision, "allow", "F40 the compatible read completes in time");
    assertStrictEqual(ws!.permHeld.decision, "timeout", "F40 a request held past its per-request deadline times out");
    assertStrictEqual(ws!.permHeld.code, "permission-timeout", "F40 the held request is a typed timeout");
    assertEqual(ws!.executedWrites, ["src/out.txt"], "F40 exactly the one permitted write executed");
    assertStrictEqual(ws!.pendingAfterCleanup, 0, "F40 no permission request is left pending after cleanup");
    // Binds to the step grant: under read-only the write is denied and nothing executes.
    const ro = await runAcpPermissions(readOnlyGrant());
    assertStrictEqual(ro.permWrite.decision, "deny", "F40 under a read-only step grant the write is denied");
    assertEqual(ro.executedWrites, [], "F40 a denied write executes nothing");
    // Receiver-derived step-grant narrowing: the dispatch records EXACTLY the narrowed authority.
    const narrowed = await runNarrowing(JSON.stringify({ tools: { allow: ["write-file"], deny: [] }, network: "off" }));
    assert(narrowed.ok && narrowed.grant !== undefined, "F40 a conforming narrowing dispatches");
    assertEqual(
      canonicalGrant(narrowed.grant!),
      canonicalGrant({ level: "workspace-write", tools: { allow: ["write-file"], deny: [] }, network: "off" }),
      "F40 the receiver narrows the step grant to exactly the requested subset (one tool, network off)",
    );
    // An OS-enforced step scope the in-process route cannot attest is refused by the
    // receiver (enforcement-unmet) — the real enforcement-insufficient path, with zero dispatch.
    const osScope = await runNarrowing(JSON.stringify({ tools: { allow: ["write-file"], deny: [] }, network: "off", enforcement: { filesystem: "os-sandbox" } }));
    assert(!osScope.ok, "F40 an OS-enforced step scope the route cannot meet is refused");
    assertStrictEqual(osScope.code, "enforcement-unmet", "F40 the receiver refuses enforcement it cannot provide (enforcement-insufficient)");
    // A step narrowing cannot widen the run grant: requesting a tool outside it is dropped.
    const widen = await runNarrowing(JSON.stringify({ tools: { allow: ["execute"], deny: [] } }));
    assert(widen.ok && !(widen.grant!.tools.allow as string[]).includes("execute"), "F40 a step narrowing cannot add a tool the run grant did not hold");
    // A step narrowing cannot RAISE the level above the run grant: requesting `full` under a
    // workspace-write run grant is clamped back to workspace-write (it cannot grant-raise).
    const levelRaise = await runNarrowing(JSON.stringify({ level: "full", tools: { allow: ["write-file"], deny: [] } }));
    assert(levelRaise.ok && levelRaise.grant !== undefined, "F40 a level-raise narrowing still dispatches (clamped, not widened)");
    assertStrictEqual(levelRaise.grant!.level, "workspace-write", "F40 a step narrowing cannot raise the level above the run grant (clamped to workspace-write)");
    // The playbook descriptor-backed path: the INSTALLED descriptor registry (and the pinned
    // checker it resolves) is the Wave-5 (W5-PAT) deliverable and is NOT provisioned in Phase
    // 1, so EVERY descriptor-backed call is refused fail-closed with
    // `playbook-descriptor-unavailable` and ZERO dispatch — a playbook id, an unknown id and a
    // required-checker call alike. The installed-descriptor POSITIVE and the descriptor-specific
    // negatives the spec names (unknown-id→unknown-playbook, missing-checker→unverified) cannot
    // be distinguished until that registry exists; they are DEFERRED to it rather than faked.
    for (const [label, callOpts] of [
      ["installed id", "{ playbook: 'outline', requiredChecker: 'line-count' }"],
      ["unknown id", "{ playbook: 'no-such-playbook' }"],
      ["required checker", "{ requiredChecker: 'line-count' }"],
    ] as const) {
      const playbook = makeFakeHarness(`f40-playbook-${label.replace(/\s+/g, "-")}`);
      let code: string | undefined;
      try {
        await playbook.supervisor.run(
          { script: `async function run(){ return await agent('p', ${callOpts}); }`, scriptId: "f40-playbook", args: null, driverId: "fake", callerGrant: WRITE },
          WRITE,
        );
      } catch (error) {
        code = envelopeCode(error);
      }
      assertStrictEqual(code, "playbook-descriptor-unavailable", `F40 a descriptor/pinned-checker call (${label}) is refused fail-closed (W5-PAT prerequisite)`);
      assertEqual(playbook.driver.dispatchCount(), 0, `F40 a refused playbook call (${label}) writes zero dispatch`);
    }
  },
});

// F46 — invalid structured result, a provider refusal without a question, and a
// question followed by a valid answer.

/** A WRAPPED failure observation: the genuine guest value, whether it is a literal null
 * (distinct from the string "null"), the settle code, and whether a pending decision exists. */
interface F46Failure {
  readonly got: unknown;
  readonly isNull: boolean;
  readonly type: string;
  readonly code: string | undefined;
  readonly pending: boolean;
  /** Journal dispatch records for the call (exactly one: no retry, no redispatch). */
  readonly dispatchCount: number;
  /** Journal settle records for the call (exactly one final settlement). */
  readonly settleCount: number;
  /** Settle records that carry a failure (exactly one: no duplicate failure settlement). */
  readonly failureSettles: number;
  /** Settle records that carry a cached value (zero for a failure). */
  readonly valueSettles: number;
  /** Driver-side dispatches (the fake driver's own counter, independent of the journal). */
  readonly driverDispatches: number;
}

interface NeedsInputResult {
  readonly pendingBeforeAnswer: boolean;
  readonly value: unknown;
  readonly settledOnce: boolean;
  readonly dispatchCount: number;
  readonly settleCount: number;
  /** The transient pending item shown on the authenticated status card before the answer. */
  readonly cardPending: { kind?: string; opId?: string; revision?: string; question?: string } | undefined;
  /** The pending item after the answer (none: the decision is consumed exactly once). */
  readonly pendingAfterAnswer: boolean;
  /** Driver-side dispatches across the question and the answer. */
  readonly driverDispatches: number;
}

// The script returns a WRAPPED value so a literal `null` is distinguished from the
// string "null": `isNull` is true only for a genuine null, and `type` records typeof.
function f46Script(schema?: string): string {
  const call = schema ? `agent('x', { schema: ${schema} })` : "agent('x')";
  return `async function run(){ const x = await ${call}; return { got: x, isNull: x === null, type: typeof x }; }`;
}

async function f46Failure(label: string, schema: string | undefined, config: Parameters<typeof runFake>[2]): Promise<F46Failure> {
  const ref = await runFake(label, f46Script(schema), config);
  const value = ref.result.value as { got: unknown; isNull: boolean; type: string };
  const ss = settles(ref);
  return {
    got: value.got,
    isNull: value.isNull,
    type: value.type,
    code: ss[0]?.failure?.code,
    pending: ref.harness.supervisor.pendingItemOf(ref.result.runId) !== undefined,
    dispatchCount: dispatches(ref).length,
    settleCount: ss.length,
    failureSettles: ss.filter((s) => s.failure !== undefined).length,
    valueSettles: ss.filter((s) => s.value !== undefined).length,
    driverDispatches: ref.harness.driver.dispatchCount(),
  };
}

export const f46: Fixture = defineFixture<F46Failure>({
  id: "F46",
  subject: "5.B",
  title: "invalid result → result-invalid genuine null; provider refusal → provider-refused genuine null; each with exactly one dispatch and exactly one failure settlement and no pending state; a question → pending (shown on the card) then validated with exactly one dispatch and settlement",
  // The verdict requires a GENUINE null (not the string "null"), the right failure code, NO
  // pending state and EXACT settlement counts: one dispatch, one final settlement, which is
  // the single failure settlement (no duplicate failure settlement, no cached value).
  guarantee: (e) =>
    e.isNull === true && e.got === null && (e.code === "result-invalid" || e.code === "provider-refused") && !e.pending &&
    e.dispatchCount === 1 && e.settleCount === 1 && e.failureSettles === 1 && e.valueSettles === 0 && e.driverDispatches === 1,
  good: async () =>
    Promise.all([
      f46Failure("f46-invalid", JSON.stringify(TEXT_SCHEMA), { responses: { x: { kind: "value", value: "not-an-object" } } }),
      f46Failure("f46-refused", undefined, { responses: { x: { kind: "failure", failure: { code: "provider-refused", message: "refused", remediation: "retry", retriable: true } } } }),
    ]),
  // Bad: a conforming value is NOT a null-with-failure result (isNull is false).
  bad: async () => f46Failure("f46-ok", JSON.stringify(TEXT_SCHEMA), { responses: { x: { kind: "value", value: { text: "ok" } } } }),
  expected: async ([invalid, refused]) => {
    // Genuine null (type "object", isNull true) — never the string "null".
    assertStrictEqual(invalid!.got, null, "F46 an invalid structured result resolves to a genuine null");
    assertStrictEqual(invalid!.isNull, true, "F46 the invalid-result null is a literal null, not the string \"null\"");
    assertStrictEqual(invalid!.code, "result-invalid", "F46 an invalid result settles result-invalid");
    assertStrictEqual(invalid!.pending, false, "F46 an invalid result creates NO pending state");
    assertStrictEqual(refused!.got, null, "F46 a provider refusal resolves to a genuine null");
    assertStrictEqual(refused!.isNull, true, "F46 the provider-refused null is a literal null, not the string \"null\"");
    assertStrictEqual(refused!.code, "provider-refused", "F46 a provider refusal settles provider-refused");
    assertStrictEqual(refused!.pending, false, "F46 a provider refusal creates NO pending state");
    // EXACT failure-settlement counts per worker: one dispatch (journal AND driver), one final
    // settlement, which is the single failure settlement, and no cached value.
    for (const [label, e] of [["invalid result", invalid!], ["provider refusal", refused!]] as const) {
      assertStrictEqual(e.dispatchCount, 1, `F46 the ${label} journals exactly one dispatch (no retry)`);
      assertStrictEqual(e.driverDispatches, 1, `F46 the ${label} reaches the driver exactly once`);
      assertStrictEqual(e.settleCount, 1, `F46 the ${label} journals exactly one final settlement`);
      assertStrictEqual(e.failureSettles, 1, `F46 the ${label} records exactly one failure settlement (no duplicate)`);
      assertStrictEqual(e.valueSettles, 0, `F46 the ${label} caches no value`);
    }
    // A question suspends the call until a valid answer continues it exactly once, with no redispatch.
    const outcome = await runQuestionAnswered();
    assert(outcome.pendingBeforeAnswer, "F46 a question creates a pending decision");
    assertStrictEqual(outcome.cardPending?.kind, "needs-input", "F46 the transient pending item is shown on the status card as needs-input");
    assertStrictEqual(outcome.cardPending?.question, "which path?", "F46 the card shows the worker's exact question");
    assert(typeof outcome.cardPending?.opId === "string" && typeof outcome.cardPending?.revision === "string", "F46 the card's pending item names the op and revision");
    assertEqual(outcome.value, { choice: "left" }, "F46 the answered question returns the validated value");
    assertStrictEqual(outcome.dispatchCount, 1, "F46 the question dispatched exactly once (no redispatch on answer)");
    assertStrictEqual(outcome.driverDispatches, 1, "F46 the question reached the driver exactly once (no redispatch on answer)");
    assertStrictEqual(outcome.settleCount, 1, "F46 the answered call settles exactly once");
    assert(outcome.settledOnce, "F46 the question settled exactly once after a valid answer");
    assert(!outcome.pendingAfterAnswer, "F46 the pending decision is consumed by the answer (no lingering pending item)");
  },
});

async function runQuestionAnswered(): Promise<NeedsInputResult> {
  const schema = { type: "object", properties: { choice: { type: "string" } }, required: ["choice"] };
  // The driver's own dispatch counter lives under a fresh suite work root (independent of the journal).
  const counterRoot = freshWorkRoot("f46-question-counter");
  const fake = new FakeDriver({
    counterPath: join(counterRoot, "dispatch-counter.log"),
    responses: { q: { kind: "failure", failure: { code: "needs-input", message: "which path?", remediation: "answer", retriable: true } } },
  });
  const { supervisor, workRoot } = makeSupervisor("f46-question", { fake });
  const { runId, capabilityToken, completion } = await supervisor.createDetachedRun(
    {
      script: `async function run(){ return await agent('q', { schema: ${JSON.stringify(schema)} }); }`,
      scriptId: "f46-question",
      args: null,
      driverId: "fake",
      interaction: "may-ask",
    },
    WRITE,
    { ceiling: WRITE, deliver: async () => {} },
  );
  for (let i = 0; i < 5000 && !supervisor.pendingItemOf(runId); i++) await tick();
  const pending = supervisor.pendingItemOf(runId)!;
  const pendingBeforeAnswer = pending !== undefined;
  // The transient pending evidence on the capability-authenticated status card.
  const cardPending = supervisor.status(runId, capabilityToken).pendingItem as NeedsInputResult["cardPending"];
  const answered = supervisor.answerQuestion({
    runId,
    opId: pending.opId,
    revision: pending.revision,
    humanIdentity: "reviewer",
    runCapabilityToken: capabilityToken,
    answer: { choice: "left" },
  });
  const result = await completion;
  const records = journalOf(workRoot, runId);
  const settleCount = records.filter((r) => r.kind === "settle").length;
  const dispatchCount = records.filter((r) => r.kind === "dispatch").length;
  return {
    pendingBeforeAnswer, value: result.value, settledOnce: answered.status === "answered" && settleCount === 1, dispatchCount, settleCount,
    cardPending, pendingAfterAnswer: supervisor.pendingItemOf(runId) !== undefined, driverDispatches: fake.dispatchCount(),
  };
}
