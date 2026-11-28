// The structured-output ladder (spec section 9.7): the native terminal decode by
// call shape (structured_output for schema-bearing, result text for schema-less,
// a successful terminal required), the run/step/attempt-scoped result tool with
// an AUTHORITATIVE live callability probe (a contradictory session/new
// advertisement cannot rescue an absent tool), the outer-envelope binding, the
// receipt, rejection of stale/second submissions, a same-session repair, host
// validation, and the G-B failure conditions — including that a receipt-less
// result-tool failure is represented truthfully and REACHES the journal.

import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import {
  parseStreamJson,
  decodeNativeTerminal,
  decodeNativeStructuredOutput,
  decodeNativeResultText,
  ResultToolSession,
  RESULT_TOOL_NAME,
  envelopeSchema,
  assertAuthorSchemaValid,
  validateAgainstAuthorSchema,
  InvalidAuthorSchemaError,
  ClaudeCliDriver,
  ScriptedClaudeTransport,
  AcpGenericDriver,
  ScriptedAcpTransport,
  Journal,
  recordsOfKind,
  readOnlyGrant,
  Supervisor,
  type DispatchRequest,
} from "../src/index.ts";
import { makeHarness, workspaceWriteGrant } from "./helpers.ts";

function dispatchRequest(over: Partial<DispatchRequest> = {}): DispatchRequest {
  return {
    opId: "op-1",
    callIdentity: "call-0",
    runId: "run-1",
    stepId: "call-0",
    attemptId: "op-1-a1",
    prompt: "do it",
    model: "m",
    effort: "medium",
    grant: readOnlyGrant(),
    worktree: { path: "/afw/wt", baseCommit: "c", owner: "run-1" },
    interaction: "autonomous",
    timeoutMs: 1000,
    attachments: [],
    options: {},
    ...over,
  };
}

describe("native terminal decode", () => {
  test("schema-bearing: decodes the terminal `structured_output` field", () => {
    const stream = [
      JSON.stringify({ type: "system", session_id: "s1" }),
      JSON.stringify({ type: "assistant", message: { content: "thinking" } }),
      JSON.stringify({ type: "result", subtype: "success", structured_output: { lines: 3 }, session_id: "s1" }),
    ].join("\n");
    const decode = decodeNativeStructuredOutput(parseStreamJson(stream));
    expect(decode.ok).toBe(true);
    if (decode.ok) {
      expect(decode.value).toEqual({ lines: 3 });
      expect(decode.nativeSessionId).toBe("s1");
    }
  });

  test("schema-bearing: a terminal without `structured_output` is a decode failure", () => {
    // Claude Code leaves structured_output ABSENT when no valid structured output
    // was produced; the schema-bearing decode must not scrape the text result.
    const stream = JSON.stringify({ type: "result", subtype: "success", result: '{"lines":3}' });
    expect(decodeNativeStructuredOutput(parseStreamJson(stream)).ok).toBe(false);
  });

  test("schema-less: decodes the terminal `result` text", () => {
    const stream = JSON.stringify({ type: "result", subtype: "success", result: "plain answer", session_id: "s2" });
    const decode = decodeNativeResultText(parseStreamJson(stream));
    expect(decode.ok).toBe(true);
    if (decode.ok) expect(decode.value).toBe("plain answer");
  });

  test("an errored terminal result is a decode failure on either shape", () => {
    const errored = JSON.stringify({ type: "result", subtype: "error", is_error: true, result: "boom" });
    expect(decodeNativeResultText(parseStreamJson(errored)).ok).toBe(false);
    expect(decodeNativeStructuredOutput(parseStreamJson(errored)).ok).toBe(false);
  });

  test("a stream with no terminal result event is a decode failure", () => {
    const stream = JSON.stringify({ type: "assistant", message: {} });
    expect(decodeNativeTerminal(parseStreamJson(stream), { hasSchema: true }).ok).toBe(false);
    expect(decodeNativeTerminal(parseStreamJson(stream), { hasSchema: false }).ok).toBe(false);
  });
});

describe("result tool", () => {
  const binding = { runId: "run-1", stepId: "call-0", attemptId: "att-1" };
  // A CLOSED author schema: extra properties are rejected (the G-B closed payload).
  const schema = {
    type: "object",
    properties: { lines: { type: "number" } },
    required: ["lines"],
    additionalProperties: false,
  };

  test("injects into session/new with the outer-envelope schema wrapping the author schema", () => {
    const session = new ResultToolSession(binding, schema);
    const descriptor = session.descriptor();
    expect(descriptor.name).toBe(RESULT_TOOL_NAME);
    expect(descriptor.scope).toEqual(binding);
    const envelope = envelopeSchema(schema) as { properties: { result: unknown } };
    expect(envelope.properties.result).toEqual(schema);
  });

  test("the closed author schema rejects an extra property", () => {
    expect(validateAgainstAuthorSchema(schema, { lines: 3 }).ok).toBe(true);
    expect(validateAgainstAuthorSchema(schema, { lines: 3, extra: 1 }).ok).toBe(false);
  });

  test("the non-consuming probe confirms the tool is callable", () => {
    const session = new ResultToolSession(binding, schema);
    expect(session.probeCallable([RESULT_TOOL_NAME])).toBe(true);
    expect(session.probeCallable([])).toBe(false);
  });

  test("accepts a closed payload once and persists a receipt over the output bytes", () => {
    const session = new ResultToolSession(binding, schema);
    const result = session.submit({ ...binding, result: { lines: 7 } });
    expect(result.accepted).toBe(true);
    if (result.accepted) {
      expect(result.result).toEqual({ lines: 7 });
      expect(result.receipt.attemptId).toBe("att-1");
      expect(result.receipt.outputDigest.length).toBe(64);
    }
    expect(session.receipt()).toBeDefined();
  });

  test("rejects a second submission after one was accepted", () => {
    const session = new ResultToolSession(binding, schema);
    session.submit({ ...binding, result: { lines: 1 } });
    const second = session.submit({ ...binding, result: { lines: 2 } });
    expect(second.accepted).toBe(false);
    if (!second.accepted) expect(second.reason).toContain("already accepted");
  });

  test("rejects a stale/superseded attempt (binding mismatch)", () => {
    const session = new ResultToolSession(binding, schema);
    const stale = session.submit({ runId: "run-1", stepId: "call-0", attemptId: "att-OLD", result: { lines: 1 } });
    expect(stale.accepted).toBe(false);
    if (!stale.accepted) expect(stale.reason).toContain("stale");
  });
});

describe("author schema host validation", () => {
  test("an invalid schema is rejected before dispatch; a boolean schema is valid", () => {
    expect(() => assertAuthorSchemaValid({ type: "not-a-type" })).toThrow(InvalidAuthorSchemaError);
    expect(() => assertAuthorSchemaValid({ type: "object" })).not.toThrow();
    expect(() => assertAuthorSchemaValid(true)).not.toThrow();
    expect(() => assertAuthorSchemaValid(false)).not.toThrow();
  });

  test("validation: absent optional property, explicit null, coercible string, refusal", () => {
    expect(validateAgainstAuthorSchema({ type: "object", properties: { a: { type: "number" } } }, {}).ok).toBe(true);
    const nul = validateAgainstAuthorSchema({ type: ["number", "null"] }, null);
    expect(nul.ok).toBe(true);
    expect(nul.value).toBeNull();
    const coerced = validateAgainstAuthorSchema({ type: "number" }, "42");
    expect(coerced.ok).toBe(true);
    expect(coerced.value).toBe(42);
    expect(validateAgainstAuthorSchema({ type: "number" }, "not a number").ok).toBe(false);
  });

  test("a `false` schema admits no value (never silently disables validation)", () => {
    expect(validateAgainstAuthorSchema(false, { anything: true }).ok).toBe(false);
    expect(validateAgainstAuthorSchema(false, null).ok).toBe(false);
  });
});

describe("claude-cli driver (native rung, scripted transport)", () => {
  const schema = { type: "object", properties: { lines: { type: "number" } }, required: ["lines"] };

  test("drives the flags and decodes the terminal `structured_output` for a schema-bearing call", async () => {
    const transport = new ScriptedClaudeTransport(() => ({
      stdout: JSON.stringify({ type: "result", subtype: "success", structured_output: { lines: 5 }, session_id: "s9" }),
      code: 0,
    }));
    const settlement = await new ClaudeCliDriver(transport).dispatch(dispatchRequest({ schema }));
    expect(settlement.outcome).toBe("value");
    expect(settlement.value).toEqual({ lines: 5 });
    expect(settlement.outputSource).toBe("native");
    expect(transport.calls[0]!.args).toContain("--json-schema");
    expect(transport.calls[0]!.args).toContain("stream-json");
  });

  test("decodes the terminal `result` text for a schema-less call (not the structured decoder)", async () => {
    const transport = new ScriptedClaudeTransport(() => ({
      stdout: JSON.stringify({ type: "result", subtype: "success", result: "a plain text answer", session_id: "s9" }),
      code: 0,
    }));
    const settlement = await new ClaudeCliDriver(transport).dispatch(dispatchRequest());
    expect(settlement.outcome).toBe("value");
    expect(settlement.value).toBe("a plain text answer");
    expect(settlement.outputSource).toBe("native");
    expect(transport.calls[0]!.args).not.toContain("--json-schema");
  });

  test("a native structured result that fails host validation settles as a failure", async () => {
    const transport = new ScriptedClaudeTransport(() => ({
      stdout: JSON.stringify({ type: "result", subtype: "success", structured_output: { lines: "oops-not-coercible-word" } }),
      code: 0,
    }));
    const settlement = await new ClaudeCliDriver(transport).dispatch(
      dispatchRequest({ schema: { type: "object", properties: { lines: { type: "number" } }, required: ["lines"] } }),
    );
    expect(settlement.outcome).toBe("failure");
  });

  test("a refusal (errored terminal) settles as a failure (original scripted fixture)", async () => {
    const transport = new ScriptedClaudeTransport(() => ({
      stdout: JSON.stringify({ type: "result", subtype: "error", is_error: true, result: "I cannot comply" }),
      code: 0,
    }));
    const settlement = await new ClaudeCliDriver(transport).dispatch(dispatchRequest({ schema }));
    expect(settlement.outcome).toBe("failure");
  });
});

describe("acp-generic driver (result-tool rung, scripted transport)", () => {
  const schema = { type: "object", properties: { lines: { type: "number" } }, required: ["lines"], additionalProperties: false };

  test("accepts a result-tool submission, records the receipt, and injects the scoped tool", async () => {
    const transport = new ScriptedAcpTransport({
      toolsPresent: true,
      reply: (req) => ({ kind: "result-tool", envelope: { runId: req.runId, stepId: req.stepId, attemptId: req.attemptId, result: { lines: 4 } } }),
    });
    const settlement = await new AcpGenericDriver(transport, "tool").dispatch(dispatchRequest({ schema }));
    expect(settlement.outcome).toBe("value");
    expect(settlement.value).toEqual({ lines: 4 });
    expect(settlement.outputSource).toBe("result-tool");
    expect(settlement.resultToolReceipt?.attemptId).toBe("op-1-a1");
    // Session injection carried the scoped descriptor; the probe preceded the prompt.
    expect(transport.events.some((e) => e.startsWith("session/new injected=afw_submit_result"))).toBe(true);
    expect(transport.events.indexOf("tools/list acp-session-1")).toBeLessThan(
      transport.events.findIndex((e) => e.startsWith("prompt")),
    );
  });

  test("the LIVE probe is authoritative: a contradictory session/new advertisement cannot rescue an absent tool", async () => {
    const transport = new ScriptedAcpTransport({
      sessionAdvertises: true, // session/new claims the tool is present ...
      toolsListed: false, // ... but the live tools/list probe says it is absent
      reply: () => ({ kind: "text", text: "{}" }),
    });
    const settlement = await new AcpGenericDriver(transport, "tool").dispatch(dispatchRequest({ schema }));
    expect(settlement.outcome).toBe("failure");
    expect(settlement.failure?.code).toBe("result-tool-absent");
  });

  test("fails when assistant text that looks like JSON arrives without a result-tool submission", async () => {
    const transport = new ScriptedAcpTransport({ toolsPresent: true, reply: () => ({ kind: "text", text: '{"lines": 9}' }) });
    const settlement = await new AcpGenericDriver(transport, "tool").dispatch(dispatchRequest({ schema }));
    expect(settlement.outcome).toBe("failure");
    expect(settlement.failure?.code).toBe("result-tool-missing-submission");
  });

  test("fails when a stale attempt submits (binding mismatch)", async () => {
    const transport = new ScriptedAcpTransport({
      toolsPresent: true,
      reply: (req) => ({ kind: "result-tool", envelope: { runId: req.runId, stepId: req.stepId, attemptId: "stale-attempt", result: { lines: 1 } } }),
    });
    const settlement = await new AcpGenericDriver(transport, "tool").dispatch(dispatchRequest({ schema }));
    expect(settlement.outcome).toBe("failure");
    expect(settlement.failure?.code).toBe("result-tool-rejected-submission");
  });

  test("a receipt-less result-tool FAILURE is journalable and REACHES the journal truthfully", async () => {
    // Previously an absent-tool failure journaled outputSource=result-tool with NO
    // receipt, which the journal contract rejects. Run it through the supervisor
    // and prove the failure settle is written (as a failure, with the source's
    // required receipt), not dropped.
    const harness = makeHarness("acp-fail");
    const acp = new AcpGenericDriver(
      new ScriptedAcpTransport({ toolsPresent: false, reply: () => ({ kind: "text", text: "{}" }) }),
      "tool",
    );
    const sup = new Supervisor({
      workRoot: harness.workRoot,
      drivers: { acp, fake: harness.driver },
      gitRunner: harness.gitRunner,
      hostOS: "linux",
    });
    const result = await sup.run(
      {
        script: `async function run(){ return await agent('x', { schema: ${JSON.stringify(schema)} }); }`,
        scriptId: "acp-fail",
        args: null,
        driverId: "acp",
        callerGrant: workspaceWriteGrant(),
      },
      workspaceWriteGrant(),
    );
    const records = new Journal(path.join(harness.workRoot, "runs", result.runId, "journal.jsonl")).readAll();
    const settles = recordsOfKind(records, "settle");
    expect(settles.length).toBe(1);
    expect(settles[0]!.failure).toBeDefined();
    expect(settles[0]!.value).toBeUndefined();
    expect(settles[0]!.outputSource).toBe("result-tool");
    expect(settles[0]!.resultToolReceipt).toBeDefined(); // present, so the record validates
  });

  test("the repair rung re-prompts once in the same session on bad output", async () => {
    // First prompt returns un-parseable text; the same-session repair prompt
    // returns strict JSON, which validates.
    const transport = new ScriptedAcpTransport({
      toolsPresent: false,
      reply: (req) =>
        req.attemptId.endsWith("-repair")
          ? { kind: "text", text: '{"lines": 2}' }
          : { kind: "text", text: "sorry, not JSON yet" },
    });
    const settlement = await new AcpGenericDriver(transport, "repair").dispatch(dispatchRequest({ schema }));
    expect(settlement.outcome).toBe("value");
    expect(settlement.value).toEqual({ lines: 2 });
    expect(settlement.outputSource).toBe("repair");
    // Two prompts in one session: the original and the same-session repair.
    expect(transport.events.filter((e) => e.startsWith("prompt")).length).toBe(2);
  });
});
