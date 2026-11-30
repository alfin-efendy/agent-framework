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
import { createHash } from "node:crypto";
import { evidenceDigest, loadFixture, type CapabilityRecord, type ProbeReport } from "@afw/schemas";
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
import {
  selectRung,
  hasAuthorSchema,
  settleText,
  settleNativeTerminal,
  repairAttemptId,
  extractJsonValue,
  runRepairRung,
  settleResultToolRung,
} from "@afw/workflow";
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

  test("decodes the terminal `result` text for a schema-less call and settles it as text (F2)", async () => {
    const transport = new ScriptedClaudeTransport(() => ({
      stdout: JSON.stringify({ type: "result", subtype: "success", result: "a plain text answer", session_id: "s9" }),
      code: 0,
    }));
    const settlement = await new ClaudeCliDriver(transport).dispatch(dispatchRequest());
    expect(settlement.outcome).toBe("value");
    expect(settlement.value).toBe("a plain text answer");
    // A schema-less call settles as plain text (`outputSource: "text"`), never
    // native — the W3-D1 native driver now composes the wave-2 settlement cores
    // (spec 3.2 "Plain-text settlement"), so it carries no schema flag and no receipt.
    expect(settlement.outputSource).toBe("text");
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

// --- Transport-agnostic rung mechanics and settlement cores (spec 3.2, 7.5) -----
//
// These exercise the cores drivers compose, independent of any transport: rung
// selection from the observed capability BEFORE prompting, plain-text settlement,
// the native and result-tool settlements, and the extract/validate/repair rung —
// with the section-3.2/9.7 honesty invariants proven by construction.

describe("rung selection from observed capability (spec 3.2)", () => {
  function selection(rung: CapabilityRecord["structuredOutput"], state: "observed" | "unsupported" | "untested") {
    const record = loadFixture("capability-record", "good") as CapabilityRecord;
    const report = loadFixture("probe-report", "good") as Extract<ProbeReport, { outcome: "exercised" }>;
    record.structuredOutput = rung;
    record.states.structuredOutput = state;
    const failureOutcome = "No matching terminal result";
    if (state === "observed") {
      const witness = { witness: "Validated the terminal submission", failureOutcome };
      record.witnesses = { ...record.witnesses, structuredOutput: witness };
      report.dimensions.structuredOutput = { state, value: rung, controls: ["output-control"], ...witness };
      report.receipts.push({ ...report.receipts[0]!, id: "output-control", action: "accepted-" + rung, outcome: "pass" });
    } else report.dimensions.structuredOutput = state === "untested" ? { state, failureOutcome } :
      { state, failureOutcome, prerequisite: "Structured output unavailable" };
    const { evidenceDigest: _old, ...payload } = report;
    report.evidenceDigest = evidenceDigest(payload);
    record.probeReportRef!.digest = report.evidenceDigest;
    return { record, report };
  }

  test("only an observed structured route reaches the recording transport on a schema-bearing call", async () => {
    const transport = new ScriptedClaudeTransport(() => ({ stdout: "", code: 0 }));
    const prompt = async (route: ReturnType<typeof selection>, schema?: boolean) => {
      const source = selectRung(route, hasAuthorSchema(schema));
      await transport.run([], dispatchRequest());
      return source;
    };
    for (const state of ["unsupported", "untested"] as const) {
      await expect(prompt(selection("native", state), true)).rejects.toThrow();
    }
    expect(transport.calls).toHaveLength(0);
    for (const [rung, expected] of [["tool", "result-tool"], ["native", "native"], ["repair", "repair"]] as const) {
      expect(await prompt(selection(rung, "observed"), false)).toBe(expected);
    }
    expect(await prompt(selection("tool", "untested"))).toBe("text");
    expect(transport.calls).toHaveLength(4);
  });
});

describe("plain-text settlement (spec 3.2, F2)", () => {
  test("settleText returns a text source string with no receipt", () => {
    const s = settleText("ready", "s1");
    expect(s.outcome).toBe("value");
    if (s.outcome === "value") {
      expect(s.outputSource).toBe("text");
      expect(s.value).toBe("ready");
      expect(s.nativeSessionId).toBe("s1");
      expect("resultToolReceipt" in s).toBe(false);
    }
  });

  test("a schema-less terminal settles as text, not native (F2)", () => {
    const stream = JSON.stringify({ type: "result", subtype: "success", result: "ready", session_id: "s1" });
    const s = settleNativeTerminal(parseStreamJson(stream), undefined);
    expect(s.outcome).toBe("value");
    if (s.outcome === "value") {
      expect(s.outputSource).toBe("text");
      expect(s.value).toBe("ready");
      expect("resultToolReceipt" in s).toBe(false);
    }
  });

  test("a schema-less terminal that never produced a successful result fails as text", () => {
    const stream = JSON.stringify({ type: "assistant", message: {} });
    const s = settleNativeTerminal(parseStreamJson(stream), undefined);
    expect(s.outcome).toBe("failure");
    if (s.outcome === "failure") expect(s.outputSource).toBe("text");
  });
});

describe("native rung settlement (spec 3.2)", () => {
  const schema = { type: "object", properties: { lines: { type: "number" } }, required: ["lines"], additionalProperties: false };

  test("rejects a terminal result from a different session for either call shape", () => {
    const events = [{ type: "system", session_id: "A" }, { type: "result", session_id: "B", subtype: "success",
      result: "ready", structured_output: { lines: 3 } }];
    for (const shape of [undefined, schema]) expect(settleNativeTerminal(events, shape).outcome).toBe("failure");
  });

  test("a valid structured result settles native with a value and NO result-tool receipt", () => {
    const stream = JSON.stringify({ type: "result", subtype: "success", structured_output: { lines: 3 }, session_id: "s1" });
    const s = settleNativeTerminal(parseStreamJson(stream), schema);
    expect(s.outcome).toBe("value");
    if (s.outcome === "value") {
      expect(s.outputSource).toBe("native");
      expect(s.value).toEqual({ lines: 3 });
      expect(s.nativeSessionId).toBe("s1");
      // Honesty: a native success must not carry a result-tool receipt.
      expect("resultToolReceipt" in s).toBe(false);
    }
  });

  test("a terminal without structured_output fails on the native source (never scrapes text)", () => {
    const stream = JSON.stringify({ type: "result", subtype: "success", result: '{"lines":3}' });
    const s = settleNativeTerminal(parseStreamJson(stream), schema);
    expect(s.outcome).toBe("failure");
    if (s.outcome === "failure") expect(s.outputSource).toBe("native");
  });

  test("a non-conforming structured result fails host validation (F46 invalid-structured)", () => {
    const stream = JSON.stringify({ type: "result", subtype: "success", structured_output: {} });
    const s = settleNativeTerminal(parseStreamJson(stream), schema);
    expect(s.outcome).toBe("failure");
    if (s.outcome === "failure") expect(s.failure.code).toBe("result-invalid");
  });

  test("the host coerces a scalar string to the integer schema (F11)", () => {
    const stream = JSON.stringify({ type: "result", subtype: "success", structured_output: "7" });
    const s = settleNativeTerminal(parseStreamJson(stream), { type: "integer" });
    expect(s.outcome).toBe("value");
    if (s.outcome === "value") expect(s.value).toBe(7);
  });
});

describe("result-tool rung settlement (spec 3.2, 7.5; F2, F11, F46)", () => {
  const binding = { runId: "run-1", stepId: "call-0", attemptId: "att-1" };
  const schema = { type: "object", properties: { lines: { type: "number" } }, required: ["lines"], additionalProperties: false };

  test("an accepted submission settles result-tool with the value AND the receipt", () => {
    const session = new ResultToolSession(binding, schema);
    const submission = session.submit({ ...binding, result: { lines: 7 } });
    if (!submission.accepted) throw Error("expected acceptance");
    (submission.result as { lines: number }).lines = 99;
    const other = { ...binding, attemptId: "overlapping" };
    const concurrent = new ResultToolSession(other, schema);
    concurrent.submit({ ...other, result: { lines: 2 } });
    for (const expected of [other, { ...binding, runId: "other" }, { ...binding, stepId: "other" }]) {
      expect(settleResultToolRung({ callable: true, expected, session }).outcome).toBe("failure");
    }
    expect(settleResultToolRung({ callable: true, expected: other, session: concurrent })).toMatchObject({ value: { lines: 2 } });
    const s = settleResultToolRung({ callable: true, expected: binding, session, nativeSessionId: "acp-1" });
    expect(s.outcome).toBe("value");
    if (s.outcome === "value" && s.outputSource === "result-tool") {
      expect(s.value).toEqual({ lines: 7 });
      expect(s.resultToolReceipt.attemptId).toBe("att-1");
      expect(s.resultToolReceipt.outputDigest).toBe(createHash("sha256").update('{"lines":7}').digest("hex"));
      expect(s.nativeSessionId).toBe("acp-1");
    }
  });

  test("an absent tool fails on the result-tool source — a missing receipt is NEVER a text success (F2)", () => {
    const s = settleResultToolRung({ callable: false, session: new ResultToolSession(binding, schema), expected: binding });
    expect(s.outcome).toBe("failure");
    if (s.outcome === "failure") {
      expect(s.outputSource).toBe("result-tool"); // not "text"
      expect(s.failure.code).toBe("result-tool-absent");
    }
  });

  test("assistant text with no submission fails result-tool, never text (F2)", () => {
    const s = settleResultToolRung({ callable: true, session: new ResultToolSession(binding, schema), expected: binding });
    expect(s.outcome).toBe("failure");
    if (s.outcome === "failure") {
      expect(s.outputSource).toBe("result-tool");
      expect(s.failure.code).toBe("result-tool-missing-submission");
    }
  });

  test("a stale/superseded submission is rejected (F3)", () => {
    const session = new ResultToolSession(binding, schema);
    session.submit({ runId: "run-1", stepId: "call-0", attemptId: "att-OLD", result: { lines: 1 } });
    const s = settleResultToolRung({ callable: true, session, expected: binding });
    expect(s.outcome).toBe("failure");
    if (s.outcome === "failure") expect(s.failure.code).toBe("result-tool-rejected-submission");
  });

  test("an invalid inner result fails with result-invalid (F11 required case, F46)", () => {
    const requiredSchema = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false };
    const session = new ResultToolSession(binding, requiredSchema);
    session.submit({ ...binding, result: {} });
    const s = settleResultToolRung({ callable: true, session, expected: binding });
    expect(s.outcome).toBe("failure");
    if (s.outcome === "failure") {
      expect(s.outputSource).toBe("result-tool");
      expect(s.failure.code).toBe("result-invalid");
    }
  });
});

describe("extract/validate/repair rung (spec 3.2, F3)", () => {
  const schema = { type: "object", properties: { lines: { type: "number" } }, required: ["lines"], additionalProperties: false };

  test("extractJsonValue parses whole text or an embedded object, else undefined", () => {
    expect(extractJsonValue('{"lines":1}')).toEqual({ lines: 1 });
    expect(extractJsonValue('here it is: {"lines":1} ok')).toEqual({ lines: 1 });
    expect(extractJsonValue("no json here")).toBeUndefined();
  });

  test("an empty expected and reported session refuses before prompting", async () => {
    let prompts = 0;
    const s = await runRepairRung({ sessionId: "", attemptId: "a", schema,
      prompt: async () => { prompts++; return { sessionId: "", text: '{"lines":2}' }; } });
    expect(s.outcome).toBe("failure");
    expect(prompts).toBe(0);
  });

  test("both rungs persist the same terminal validation code", async () => {
    const request = dispatchRequest({ schema: { type: "object", required: ["answer"] } });
    const native = new ClaudeCliDriver(new ScriptedClaudeTransport(() => ({ code: 0,
      stdout: JSON.stringify({ type: "result", subtype: "success", structured_output: {} }) })));
    const repair = new AcpGenericDriver(new ScriptedAcpTransport({ reply: () => ({ kind: "text", text: "invalid" }) }), "repair");
    for (const driver of [native, repair]) {
      const harness = makeHarness("invalid-output");
      const supervisor = new Supervisor({ workRoot: harness.workRoot, drivers: { worker: driver },
        gitRunner: harness.gitRunner, hostOS: "linux" });
      const result = await supervisor.run({ scriptId: "output", args: null, driverId: "worker",
        script: `async function run() { return await agent('answer', { schema: ${JSON.stringify(request.schema)} }); }`,
        callerGrant: workspaceWriteGrant() }, workspaceWriteGrant());
      const rows = new Journal(path.join(harness.workRoot, "runs", result.runId, "journal.jsonl")).readAll();
      expect(recordsOfKind(rows, "settle")).toMatchObject([{ failure: { code: "result-invalid" }}]);
    }
  });

  test("a first valid reply settles repair with no retry", async () => {
    const calls: string[] = [];
    const s = await runRepairRung({
      attemptId: "a1",
      sessionId: "sess-1",
      schema,
      prompt: async (id) => {
        calls.push(id);
        return { sessionId: "sess-1", text: '{"lines": 5}' };
      },
    });
    expect(s.outcome).toBe("value");
    if (s.outcome === "value") {
      expect(s.outputSource).toBe("repair");
      expect(s.value).toEqual({ lines: 5 });
    }
    expect(calls).toEqual(["a1"]);
  });

  test("one bounded same-session retry uses a distinct attempt id (F3)", async () => {
    const calls: string[] = [];
    const s = await runRepairRung({
      attemptId: "a1",
      sessionId: "sess-1",
      schema,
      prompt: async (id, expectedSession) => {
        expect(expectedSession).toBe("sess-1");
        calls.push(id);
        return id.endsWith("-repair")
          ? { sessionId: "sess-1", text: '{"lines": 2}' }
          : { sessionId: "sess-1", text: "sorry, not JSON yet" };
      },
    });
    expect(s.outcome).toBe("value");
    if (s.outcome === "value") expect(s.outputSource).toBe("repair");
    expect(calls).toEqual(["a1", "a1-repair"]);
    expect(repairAttemptId("a1")).toBe("a1-repair");
  });

  test("a switched session fails with no cached value (F3)", async () => {
    const s = await runRepairRung({
      attemptId: "a1",
      sessionId: "sess-1",
      schema,
      prompt: async (id) =>
        id.endsWith("-repair")
          ? { sessionId: "sess-DIFFERENT", text: '{"lines": 2}' }
          : { sessionId: "sess-1", text: "not json" },
    });
    expect(s.outcome).toBe("failure");
    if (s.outcome === "failure") {
      expect(s.outputSource).toBe("repair");
      expect(s.failure.code).toBe("repair-session-changed");
    }
  });

  test("a second invalid result fails the step (F3)", async () => {
    const s = await runRepairRung({
      attemptId: "a1",
      sessionId: "sess-1",
      schema,
      prompt: async () => ({ sessionId: "sess-1", text: "still not JSON" }),
    });
    expect(s.outcome).toBe("failure");
    if (s.outcome === "failure") expect(s.failure.code).toBe("result-invalid");
  });
});
