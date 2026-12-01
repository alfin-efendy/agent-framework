// Subject 5.B — Agent calls and structured output (spec section 5).
//
// F2 covers terminal text on a recording route (and that a result-tool "success"
// requires its receipt). F3 verifies structured provenance (native, accepted tool
// receipt, same-session repair). F4 and F6 distinguish worker failure from a
// pre-dispatch schema error. F11 and F46 exercise validation, refusal and pending
// input. F40 binds a playbook and the step grant.

import { defineFixture, type Fixture } from "./_fixture.ts";
import { assert, assertEqual, assertStrictEqual, envelopeCode } from "./_assert.ts";
import { dispatches, makeFakeHarness, runFake, settles, type Ref } from "../_harness.ts";
import { makeSupervisor, tick, WRITE } from "../_support.ts";
import { runAcpRoute, runClaudeRoute, routeSettles } from "../_recording.ts";
import { FakeDriver } from "../../../../packages/workflow/src/drivers/fake.ts";
import { ScriptedAcpTransport } from "../../../../packages/workflow/test/support/acp-transports.ts";
import { offlineAcp } from "../../../../packages/workflow/test/support/offline-drivers.ts";
import {
  canonicalGrant,
  enforcementMeetsAll,
  intersectGrants,
  raisesAbove,
  readOnlyGrant,
  strongestRequiredEnforcement,
  type Grant,
} from "@afw/workflow";
import { journalOf } from "../_harness.ts";

const TEXT_SCHEMA = { type: "object", properties: { text: { type: "string" } }, required: ["text"] };
const LINES_SCHEMA = {
  type: "object",
  properties: { lines: { type: "array", items: { type: "string" } } },
  required: ["lines"],
  additionalProperties: false,
};

/** A normalized settlement observation shared across F2/F3's good and bad references. */
interface SettleShape {
  readonly outputSource: string | undefined;
  readonly value: unknown;
  readonly hasReceipt: boolean;
  readonly schemaFlagOnWire: boolean;
  readonly failed: boolean;
}

export const f2: Fixture = defineFixture<SettleShape>({
  id: "F2",
  subject: "5.B",
  title: "schema-less call returns terminal text (source text, no schema flag, no receipt) on a recording route",
  guarantee: (e) =>
    e.outputSource === "text" && typeof e.value === "string" && !e.hasReceipt && !e.schemaFlagOnWire && !e.failed,
  good: async () => {
    const run = await runClaudeRoute("f2-text", "async function run(){ return await agent('hello'); }");
    const settle = routeSettles(run.records)[0]!;
    const call = run.transport.calls.find((c) => c.prompt === "hello");
    return {
      outputSource: settle.outputSource,
      value: settle.value,
      hasReceipt: settle.resultToolReceipt !== undefined,
      schemaFlagOnWire: Boolean(call?.args.includes("--json-schema")),
      failed: settle.failure !== undefined,
    };
  },
  // Bad: a result-tool SUCCESS is NOT the text path — its source is result-tool and
  // it carries a receipt, so the "text, no receipt" guarantee rejects it.
  bad: async () => {
    const run = await runAcpRoute(
      "f2-tool",
      `async function run(){ return await agent('give', { schema: ${JSON.stringify(LINES_SCHEMA)} }); }`,
      { mode: "good", result: { lines: ["a"] } },
    );
    const settle = routeSettles(run.records)[0]!;
    return {
      outputSource: settle.outputSource,
      value: settle.value,
      hasReceipt: settle.resultToolReceipt !== undefined,
      schemaFlagOnWire: false,
      failed: settle.failure !== undefined,
    };
  },
  expected: async ([text]) => {
    assertEqual(text!.value, "fake-claude:hello", "F2 schema-less call returns the terminal text");
    assertStrictEqual(text!.outputSource, "text", "F2 schema-less settlement source is text");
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
  },
});

interface ProvenanceShape {
  readonly outputSource: string | undefined;
  readonly value: unknown;
  readonly failed: boolean;
}

export const f3: Fixture = defineFixture<ProvenanceShape>({
  id: "F3",
  subject: "5.B",
  title: "structured provenance: native terminal, accepted tool receipt, same-session repair",
  guarantee: (e) => !e.failed && e.value !== undefined,
  good: async () => {
    // Native: the claude recording route decodes the terminal structured_output.
    const native = await runClaudeRoute(
      "f3-native",
      `async function run(){ return await agent('hi', { schema: ${JSON.stringify(TEXT_SCHEMA)} }); }`,
    );
    const nativeSettle = routeSettles(native.records)[0]!;
    // Result-tool: the acp recording route submits an accepted closed payload.
    const tool = await runAcpRoute(
      "f3-tool",
      `async function run(){ return await agent('give', { schema: ${JSON.stringify(LINES_SCHEMA)} }); }`,
      { mode: "good", result: { lines: ["ok"] } },
    );
    const toolSettle = routeSettles(tool.records)[0]!;
    // Repair: an eligible recording route returns invalid text, then a valid object
    // on ONE same-session repair prompt.
    const repair = await runRepair();
    return [
      { outputSource: nativeSettle.outputSource, value: nativeSettle.value, failed: nativeSettle.failure !== undefined },
      { outputSource: toolSettle.outputSource, value: toolSettle.value, failed: toolSettle.failure !== undefined },
      { outputSource: repair.settle.outputSource, value: repair.settle.value, failed: repair.settle.failure !== undefined },
    ];
  },
  // Bad: a schema-bearing call whose result does not conform is a validation failure
  // with no cached value.
  bad: async () => {
    const run = await runFake(
      "f3-bad",
      `async function run(){ return await agent('hi', { schema: ${JSON.stringify(TEXT_SCHEMA)} }); }`,
      { responses: { hi: { kind: "value", value: "not-an-object" } } },
    );
    const settle = settles(run)[0]!;
    return { outputSource: settle.outputSource, value: settle.value, failed: settle.failure !== undefined };
  },
  expected: async ([native, tool, repair]) => {
    assertStrictEqual(native!.outputSource, "native", "F3 native provenance");
    assertStrictEqual(tool!.outputSource, "result-tool", "F3 result-tool provenance");
    assertStrictEqual(repair!.outputSource, "repair", "F3 repair provenance");
    assertEqual(repair!.value, { lines: 2 }, "F3 repair validates the second (same-session) reply");
    // The repair re-prompted exactly once in the SAME session, with a distinct attempt id.
    const observed = await runRepair();
    const prompts = observed.transport.events.filter((e) => e.startsWith("prompt "));
    assertEqual(prompts.length, 2, "F3 repair issues exactly two prompts (original + one repair)");
    assert(
      prompts.every((p) => p.includes("acp-session-1")),
      "F3 repair re-prompts in the SAME session",
    );
    assert(
      prompts.some((p) => p.includes("-repair")) && prompts.some((p) => !p.includes("-repair")),
      "F3 repair uses a distinct attempt id for the repair prompt",
    );
  },
});

const REPAIR_SCHEMA = { type: "object", properties: { lines: { type: "number" } }, required: ["lines"], additionalProperties: false };
type SettleRecord = Extract<ReturnType<typeof journalOf>[number], { kind: "settle" }>;
async function runRepair(): Promise<{ settle: SettleRecord; transport: ScriptedAcpTransport }> {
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
  return { settle, transport };
}

export const f4: Fixture = defineFixture<Ref>({
  id: "F4",
  subject: "5.B",
  title: "terminal failure/skip returns null; settle.failure recorded, no value cached",
  guarantee: (r) => settles(r)[0]!.failure !== undefined && settles(r)[0]!.value === undefined,
  good: () =>
    runFake("f4-good", "async function run(){ const x = await agent('boom'); return x === null ? 'null' : x; }", {
      responses: { boom: { kind: "failure" } },
    }),
  bad: () =>
    runFake("f4-bad", "async function run(){ const x = await agent('boom'); return x === null ? 'null' : x; }", {
      responses: { boom: { kind: "value", value: "ok" } },
    }),
  expected: async ([good]) => {
    assertStrictEqual(good!.result.value, "null", "F4 a terminal failure resolves the call to null");
    // A skip is also a recorded failure outcome with no cached value.
    const skipped = await runFake(
      "f4-skip",
      "async function run(){ const x = await agent('boom'); return x === null ? 'null' : x; }",
      { responses: { boom: { kind: "skip" } } },
    );
    assert(settles(skipped)[0]!.failure !== undefined, "F4 a skip is a recorded failure");
    assertStrictEqual(settles(skipped)[0]!.value, undefined, "F4 a skip caches no value");
  },
});

export const f6: Fixture = defineFixture<Ref>({
  id: "F6",
  subject: "5.B",
  title: "an invalid schema throws before dispatch; no dispatch written",
  guarantee: (r) => r.result.status === "failed" && r.harness.driver.dispatchCount() === 0,
  good: () => runFake("f6-good", "async function run(){ return await agent('x', { schema: { type: 'not-a-type' } }); }"),
  bad: () => runFake("f6-bad", "async function run(){ return await agent('x', { schema: { type: 'object' } }); }"),
  expected: ([good]) => assertEqual(dispatches(good!).length, 0, "F6 writes no dispatch for an invalid schema"),
});

const F11_SCRIPT = `
  async function run(){
    const a = await agent('absent', { schema: { type:'object', properties:{ a:{ type:'number' } } } });
    const b = await agent('nul', { schema: { type:['number','null'] } });
    const c = await agent('coerce', { schema: { type:'number' } });
    const d = await agent('refuse', { schema: { type:'object' } });
    return { a, b, c, d };
  }`;
const F11_BASE = {
  absent: { kind: "value" as const, value: {} },
  nul: { kind: "value" as const, value: null },
  coerce: { kind: "value" as const, value: "42" },
};
function f11SettleOf(ref: Ref, call: number) {
  return new Map(settles(ref).map((s) => [s.opId, s])).get(`${ref.result.runId}-call-${call}`)!;
}

export const f11: Fixture = defineFixture<Ref>({
  id: "F11",
  subject: "5.B",
  title: "validation: absent optional / explicit null / coercible string / raw refusal → refuse-to-guess",
  guarantee: (r) =>
    f11SettleOf(r, 3).failure !== undefined &&
    f11SettleOf(r, 3).value === undefined &&
    (r.result.value as { d: unknown }).d === null,
  good: () =>
    // A RAW refusal: plain refusal prose, not a schema-valid object and not a
    // pre-classified code. The RUNTIME produces the refuse-to-guess failure.
    runFake("f11-good", F11_SCRIPT, {
      responses: { ...F11_BASE, refuse: { kind: "value", value: "I must decline to answer; the required input is missing." } },
    }),
  // Bad: the "refusal" instead GUESSES a schema-valid object, so `d` is cached.
  bad: () => runFake("f11-bad", F11_SCRIPT, { responses: { ...F11_BASE, refuse: { kind: "value", value: { guessed: true } } } }),
  expected: ([good]) => {
    assertEqual(good!.result.value, { a: {}, b: null, c: 42, d: null }, "F11 returns the four validated slots");
    assertEqual(f11SettleOf(good!, 0).value, {}, "F11 absent optional is a cached {}");
    assertStrictEqual(f11SettleOf(good!, 1).value, null, "F11 explicit null is a successful cached null");
    assertStrictEqual(f11SettleOf(good!, 2).value, 42, "F11 coercible string is coerced to 42");
    assertStrictEqual(f11SettleOf(good!, 3).failure!.code, "result-invalid", "F11 raw refusal is result-invalid");
  },
});

// F40 — playbook + step grant. The offline-verifiable mechanics are the grant
// algebra (the exact narrowed grant, grant-denied on a level raise,
// enforcement-insufficient for a tool-only OS minimum) and the supervisor's
// fail-closed refusal of a descriptor/pinned-checker call. The end-to-end "valid
// call returns the checked artifact" and the descriptor-registry distinction
// (unknown-playbook vs unverified) rest on the installed descriptor registry (the
// W5-PAT deliverable) and the pinned-checker verification proven by F49; they are
// exercised for real in GATE-3. This row proves everything provable offline.
type GrantOutcome = { readonly kind: "narrowed"; readonly grant: Grant } | { readonly kind: "denied" | "enforcement-insufficient" };

const CEILING: Grant = {
  level: "workspace-write",
  tools: { allow: ["read-file", "write-file"], deny: [] },
  network: "broker-only",
  enforcement: { filesystem: "os-sandbox" },
};
/** A conforming playbook request: workspace-write, ONE of the two allowed tools, network off, OS-enforced filesystem. */
const CONFORMING: Grant = {
  level: "workspace-write",
  tools: { allow: ["write-file"], deny: [] },
  network: "off",
  enforcement: { filesystem: "os-sandbox" },
};

/** The observed filesystem enforcement an OS-enforced write scope requires. */
const OS_OBSERVED: Grant["enforcement"] = { filesystem: "os-sandbox" };
/** Only tool-policy enforcement is observed on the route (no OS boundary). */
const TOOL_ONLY_OBSERVED: Grant["enforcement"] = { filesystem: "tool-policy" };

/**
 * Resolve the step grant exactly as the trusted receiver does: a requested grant that
 * RAISES above the ceiling is grant-denied; otherwise it narrows to the intersection,
 * and the operation is enforcement-insufficient when the route's OBSERVED enforcement
 * does not meet the required minimum (the playbook's OS-enforced write scope).
 */
function resolveGrant(ceiling: Grant, requested: Grant, observed: Grant["enforcement"]): GrantOutcome {
  if (raisesAbove(requested, ceiling)) return { kind: "denied" };
  const narrowed = intersectGrants([ceiling, requested]);
  const required = strongestRequiredEnforcement([narrowed.enforcement]);
  if (!enforcementMeetsAll(observed, required)) return { kind: "enforcement-insufficient" };
  return { kind: "narrowed", grant: narrowed };
}

export const f40: Fixture = defineFixture<GrantOutcome>({
  id: "F40",
  subject: "5.B",
  title: "playbook + step grant: the exact narrowed grant; grant-denied / enforcement-insufficient; descriptor fail-closed",
  guarantee: (o) => o.kind === "narrowed",
  good: () => resolveGrant(CEILING, CONFORMING, OS_OBSERVED),
  // Bad: a level raise to `full` is denied (the narrowed path is not taken).
  bad: () => resolveGrant(CEILING, { ...CONFORMING, level: "full" }, OS_OBSERVED),
  expected: async ([narrowed]) => {
    assert(narrowed!.kind === "narrowed", "F40 a conforming request narrows");
    if (narrowed!.kind !== "narrowed") return;
    // The narrowed grant is EXACTLY the requested subset.
    assertEqual(
      canonicalGrant(narrowed!.grant),
      canonicalGrant(CONFORMING),
      "F40 the narrowed grant equals the requested in-scope subset",
    );
    // A level raise to `full` → grant-denied.
    assertStrictEqual(resolveGrant(CEILING, { ...CONFORMING, level: "full" }, OS_OBSERVED).kind, "denied", "F40 level raise is grant-denied");
    // Tool-only enforcement OBSERVED where the OS minimum is required → enforcement-insufficient.
    // The requested grant is in-scope (so it does not raise); only the route's observed
    // enforcement is weaker than the required os-sandbox minimum.
    const insufficient = resolveGrant(CEILING, CONFORMING, TOOL_ONLY_OBSERVED);
    assertStrictEqual(insufficient.kind, "enforcement-insufficient", "F40 tool-only evidence for an OS minimum is enforcement-insufficient");
    // The supervisor refuses a playbook/pinned-checker call fail-closed, zero
    // dispatch (the descriptor registry — the unknown-playbook vs unverified
    // distinction — is the W5-PAT deliverable; the checked-artifact positive is F49).
    const harness = makeFakeHarness("f40-playbook");
    let code: string | undefined;
    try {
      await harness.supervisor.run(
        {
          script: "async function run(){ return await agent('p', { playbook: 'outline', requiredChecker: 'line-count' }); }",
          scriptId: "f40-playbook",
          args: null,
          driverId: "fake",
          callerGrant: WRITE,
        },
        WRITE,
      );
    } catch (error) {
      code = envelopeCode(error);
    }
    assertStrictEqual(code, "playbook-descriptor-unavailable", "F40 a descriptor/pinned-checker call is refused fail-closed");
    assertEqual(harness.driver.dispatchCount(), 0, "F40 a refused playbook call writes zero dispatch");
  },
});

// F46 — invalid structured result, a provider refusal without a question, and a
// question followed by a valid answer.
interface NeedsInputResult {
  readonly pendingBeforeAnswer: boolean;
  readonly value: unknown;
  readonly settledOnce: boolean;
}

export const f46: Fixture = defineFixture<{ kind: string; value: unknown; code: string | undefined }>({
  id: "F46",
  subject: "5.B",
  title: "invalid result → result-invalid null; provider refusal → provider-refused null; question → pending then validated",
  guarantee: (e) => e.kind === "null-with-code",
  good: async () => {
    const invalid = await runFake(
      "f46-invalid",
      `async function run(){ const x = await agent('x', { schema: ${JSON.stringify(TEXT_SCHEMA)} }); return x === null ? 'null' : x; }`,
      { responses: { x: { kind: "value", value: "not-an-object" } } },
    );
    const refused = await runFake(
      "f46-refused",
      "async function run(){ const x = await agent('x'); return x === null ? 'null' : x; }",
      { responses: { x: { kind: "failure", failure: { code: "provider-refused", message: "refused", remediation: "retry", retriable: true } } } },
    );
    return [
      { kind: "null-with-code", value: invalid.result.value, code: settles(invalid)[0]!.failure?.code },
      { kind: "null-with-code", value: refused.result.value, code: settles(refused)[0]!.failure?.code },
    ];
  },
  // Bad: a conforming value is NOT a null-with-failure result.
  bad: async () => {
    const ok = await runFake(
      "f46-ok",
      `async function run(){ return await agent('x', { schema: ${JSON.stringify(TEXT_SCHEMA)} }); }`,
      { responses: { x: { kind: "value", value: { text: "ok" } } } },
    );
    return { kind: ok.result.value === null ? "null-with-code" : "value", value: ok.result.value, code: undefined };
  },
  expected: async ([invalid, refused]) => {
    assertStrictEqual(invalid!.value, "null", "F46 an invalid structured result resolves to null");
    assertStrictEqual(invalid!.code, "result-invalid", "F46 an invalid result settles result-invalid");
    assertStrictEqual(refused!.value, "null", "F46 a provider refusal resolves to null");
    assertStrictEqual(refused!.code, "provider-refused", "F46 a provider refusal settles provider-refused");
    // A question suspends the call until a valid answer continues it exactly once.
    const outcome = await runQuestionAnswered();
    assert(outcome.pendingBeforeAnswer, "F46 a question creates a pending decision");
    assertEqual(outcome.value, { choice: "left" }, "F46 the answered question returns the validated value");
    assert(outcome.settledOnce, "F46 the answered call settles exactly once");
  },
});

async function runQuestionAnswered(): Promise<NeedsInputResult> {
  const schema = { type: "object", properties: { choice: { type: "string" } }, required: ["choice"] };
  const fake = new FakeDriver({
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
  return { pendingBeforeAnswer, value: result.value, settledOnce: answered.status === "answered" && settleCount === 1 };
}
