// The three native-rung drivers: `claude-cli`, `codex-exec` and `agy-cli` (spec
// section 3.2 rows 1-3, 3.1). Each decodes a native structured result from the
// terminal settlement message, settles plain text for a schema-less call, selects
// the rung from the observed capability BEFORE prompting, applies the wire
// model/effort controls (the recording transport asserts the actual flags/model/
// effort sent and confirmed), refuses an unconfirmable setting before any prompt,
// checkpoints the durable backend handle and resolves the recorded operation.
// Everything here is offline and deterministic over a scripted/recording transport,
// with no model call (contributes to F2, F3, F7, F23, F24, F41 at the driver level).

import { describe, expect, test } from "bun:test";
import {
  evidenceDigest,
  loadFixture,
  validate,
  type CapabilityRecord,
  type ProbeReport,
} from "@afw/schemas";
import { FakeDriver } from "../src/drivers/fake.ts";
import { readOnlyGrant } from "../src/permissions/grant.ts";
import type { RungSelection } from "../src/structured/native.ts";
import type { DispatchRequest, DriverContext } from "../src/drivers/types.ts";
import {
  RECOVERY_UNAVAILABLE,
  type BackendHandle,
  type OperationLookup,
} from "../src/contracts/backend-handle.ts";
import {
  ClaudeCliDriver,
  RecordingClaudeTransport,
  ScriptedClaudeTransport,
  buildClaudeArgs,
  claudeCliTemplate,
} from "../src/drivers/claude-cli.ts";
import {
  CodexExecDriver,
  RecordingCodexTransport,
  buildCodexArgs,
  codexExecTemplate,
} from "../src/drivers/codex-exec.ts";
import {
  AgyCliDriver,
  RecordingAgyTransport,
  agyAuthRequired,
  agyCliTemplate,
  buildAgyArgs,
} from "../src/drivers/agy-cli.ts";

const INT_SCHEMA = {
  type: "object",
  properties: { lines: { type: "number" } },
  required: ["lines"],
  additionalProperties: false,
} as const;

const ctx: DriverContext = { hostOS: "windows", workRoot: "/afw/work", policy: "phase-1", model: "m" };

function dispatchRequest(over: Partial<DispatchRequest> = {}): DispatchRequest {
  return {
    opId: "op-1",
    callIdentity: "call-0",
    runId: "run-1",
    stepId: "call-0",
    attemptId: "op-1-a1",
    prompt: "count the files",
    model: "m",
    effort: "medium",
    grant: readOnlyGrant(),
    worktree: { path: "/afw/wt", baseCommit: "c".repeat(40), owner: "run-1" },
    interaction: "autonomous",
    timeoutMs: 1000,
    attachments: [],
    options: {},
    ...over,
  };
}

/** One normalized terminal stream line (`type:"result"`), plus any extra fields. */
function terminal(fields: Record<string, unknown>): string {
  return JSON.stringify({ type: "result", subtype: "success", ...fields });
}

/**
 * An observed capability selection for `selectRung`, built from the good fixtures and
 * overridden to the given structured-output rung and state (the structured.test.ts
 * pattern): the driver selects its rung from this BEFORE prompting.
 */
function selection(
  rung: CapabilityRecord["structuredOutput"],
  state: "observed" | "unsupported" | "untested",
): RungSelection {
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
  } else {
    report.dimensions.structuredOutput =
      state === "untested"
        ? { state, failureOutcome }
        : { state, failureOutcome, prerequisite: "Structured output unavailable" };
  }
  const { evidenceDigest: _old, ...payload } = report;
  report.evidenceDigest = evidenceDigest(payload);
  record.probeReportRef!.digest = report.evidenceDigest;
  return { record, report };
}

/** A minimal takeover request for `lookupOperation` carrying the emitted handles. */
function lookupFor(handles: readonly BackendHandle[]): OperationLookup {
  return {
    runId: "run-1",
    opId: "op-1",
    attemptId: "op-1-a1",
    driver: "x",
    driverVersion: "0.0.0",
    recovery: { probeId: "p", reportDigest: "sha-256:0", route: "r", mapping: RECOVERY_UNAVAILABLE },
    handles,
  };
}

// --- claude-cli (native rung) --------------------------------------------------

describe("claude-cli driver (native rung, recording transport)", () => {
  test("a schema-less call settles as plain text, not native (F2)", async () => {
    const transport = new RecordingClaudeTransport({
      reply: () => ({ stdout: terminal({ result: "ready", session_id: "s1" }), code: 0 }),
    });
    const settlement = await new ClaudeCliDriver(transport).dispatch(dispatchRequest());
    expect(settlement.outcome).toBe("value");
    expect(settlement.value).toBe("ready");
    expect(settlement.outputSource).toBe("text");
    expect(settlement.resultToolReceipt).toBeUndefined();
    expect(transport.sentFlag("--json-schema")).toBe(false); // no schema flag for a schema-less call
    expect(transport.calls.length).toBe(1);
  });

  test("a schema-bearing call decodes the terminal structured_output as native (F3)", async () => {
    const transport = new RecordingClaudeTransport({
      reply: () => ({ stdout: terminal({ structured_output: { lines: 5 }, session_id: "s1" }), code: 0 }),
    });
    const settlement = await new ClaudeCliDriver(transport).dispatch(dispatchRequest({ schema: INT_SCHEMA }));
    expect(settlement.outcome).toBe("value");
    expect(settlement.value).toEqual({ lines: 5 });
    expect(settlement.outputSource).toBe("native");
    expect(settlement.resultToolReceipt).toBeUndefined();
    expect(transport.sentFlag("--json-schema")).toBe(true);
  });

  test("a native result that fails host validation settles as a failure (F3)", async () => {
    const transport = new RecordingClaudeTransport({
      reply: () => ({ stdout: terminal({ structured_output: { lines: "not-a-number-word" } }), code: 0 }),
    });
    const settlement = await new ClaudeCliDriver(transport).dispatch(dispatchRequest({ schema: INT_SCHEMA }));
    expect(settlement.outcome).toBe("failure");
    expect(settlement.failure?.code).toBe("result-invalid");
  });

  test("the rung is selected from the observed capability BEFORE prompting (F2/F3)", async () => {
    // An unobserved structured route refuses a schema-bearing dispatch with ZERO prompts.
    for (const state of ["untested", "unsupported"] as const) {
      const transport = new RecordingClaudeTransport({ reply: () => ({ stdout: "", code: 0 }) });
      const settlement = await new ClaudeCliDriver(transport, { observed: selection("native", state) }).dispatch(
        dispatchRequest({ schema: INT_SCHEMA }),
      );
      expect(settlement.outcome).toBe("failure");
      expect(settlement.failure?.code).toBe("structured-output-unobserved");
      expect(transport.calls.length).toBe(0); // selected before prompting
    }
    // A non-native observed rung is refused: claude-cli serves only the native rung.
    const toolRoute = new RecordingClaudeTransport({ reply: () => ({ stdout: "", code: 0 }) });
    const refused = await new ClaudeCliDriver(toolRoute, { observed: selection("tool", "observed") }).dispatch(
      dispatchRequest({ schema: INT_SCHEMA }),
    );
    expect(refused.failure?.code).toBe("route-rung-unexpected");
    expect(toolRoute.calls.length).toBe(0);
    // An observed native route reaches the transport and settles native.
    const ok = new RecordingClaudeTransport({
      reply: () => ({ stdout: terminal({ structured_output: { lines: 2 }, session_id: "s1" }), code: 0 }),
    });
    const settled = await new ClaudeCliDriver(ok, { observed: selection("native", "observed") }).dispatch(
      dispatchRequest({ schema: INT_SCHEMA }),
    );
    expect(settled.outputSource).toBe("native");
    expect(ok.calls.length).toBe(1);
  });

  test("the recording transport asserts the actual model/effort flags sent (F7, F23, F24)", async () => {
    const transport = new RecordingClaudeTransport({
      reply: () => ({ stdout: terminal({ result: "ok", session_id: "s1" }), code: 0, accepted: { model: "m", effort: "medium" } }),
    });
    await new ClaudeCliDriver(transport).dispatch(dispatchRequest({ model: "m", effort: "medium" }));
    expect(transport.sentFlag("--model", "m")).toBe(true);
    expect(transport.sentFlag("--effort", "medium")).toBe(true);
    expect(transport.calls.at(-1)?.model).toBe("m");
    expect(transport.calls.at(-1)?.effort).toBe("medium");
  });

  test("an unconfirmable effort is refused with setting-unsupported before any prompt (F24)", async () => {
    const transport = new RecordingClaudeTransport({
      acceptedEfforts: ["low", "medium"],
      reply: () => ({ stdout: terminal({ result: "ok" }), code: 0 }),
    });
    const settlement = await new ClaudeCliDriver(transport).dispatch(dispatchRequest({ effort: "high" }));
    expect(settlement.outcome).toBe("failure");
    expect(settlement.failure?.code).toBe("setting-unsupported");
    expect(transport.calls.length).toBe(0); // zero prompts on refusal
  });

  test("a contradictory runtime receipt fails the attempt (F24)", async () => {
    const transport = new RecordingClaudeTransport({
      reply: () => ({ stdout: terminal({ result: "ok", session_id: "s1" }), code: 0, accepted: { model: "other-model" } }),
    });
    const settlement = await new ClaudeCliDriver(transport).dispatch(dispatchRequest({ model: "m" }));
    expect(settlement.outcome).toBe("failure");
    expect(settlement.failure?.code).toBe("setting-receipt-conflict");
  });

  test("emits the durable session handle after dispatch and resolves the recorded operation (F41)", async () => {
    const transport = new RecordingClaudeTransport({
      reply: () => ({ stdout: terminal({ result: "ready", session_id: "sess-F41" }), code: 0 }),
      lookup: { status: "unique", acceptanceId: "accept-1", state: "pending" },
    });
    const handles: BackendHandle[] = [];
    const driver = new ClaudeCliDriver(transport);
    const settlement = await driver.dispatch(dispatchRequest(), { ...ctx, onBackendHandle: (h) => handles.push(h) });
    expect(settlement.outcome).toBe("value");
    expect(handles).toHaveLength(1);
    expect(handles[0]).toMatchObject({ kind: "session", value: "sess-F41", field: "session_id", wireMethod: expect.any(String) });
    expect(await driver.lookupOperation(lookupFor(handles))).toEqual({ status: "unique", acceptanceId: "accept-1", state: "pending" });
  });

  test("the named claude-agent-acp fallback runs when the stream route is unreachable", async () => {
    const primary = new RecordingClaudeTransport({ available: false, reply: () => ({ stdout: "", code: 0 }) });
    const fallback = new FakeDriver();
    const settlement = await new ClaudeCliDriver(primary, { fallback }).dispatch(dispatchRequest({ prompt: "p" }));
    expect(settlement.value).toBe("fake:p");
    expect(primary.calls.length).toBe(0);
  });

  test("buildClaudeArgs carries the native print/stream/model/effort flags", () => {
    const args = buildClaudeArgs(dispatchRequest({ schema: INT_SCHEMA }));
    for (const flag of ["-p", "--output-format", "stream-json", "--verbose", "--json-schema", "--model", "--effort"]) {
      expect(args).toContain(flag);
    }
    expect(buildClaudeArgs(dispatchRequest())).not.toContain("--json-schema");
  });

  test("capability() returns a valid native template with every state untested", async () => {
    const record = await new ClaudeCliDriver(new ScriptedClaudeTransport(() => ({ stdout: "", code: 0 }))).capability(ctx);
    expect(validate("capability-record", record).ok).toBe(true);
    expect(record.driver).toBe("claude-cli");
    expect(record.structuredOutput).toBe("native");
    expect(record.states.structuredOutput).toBe("untested");
    expect(claudeCliTemplate().states.executionBoundary).toBe("untested");
  });
});

// --- codex-exec (native rung) --------------------------------------------------

describe("codex-exec driver (native rung, recording transport)", () => {
  test("a schema-less call settles as plain text (F2)", async () => {
    const transport = new RecordingCodexTransport({
      reply: () => ({ stdout: terminal({ result: "ready", thread_id: "t1" }), code: 0 }),
    });
    const settlement = await new CodexExecDriver(transport).dispatch(dispatchRequest());
    expect(settlement.value).toBe("ready");
    expect(settlement.outputSource).toBe("text");
    expect(settlement.nativeSessionId).toBe("t1"); // the thread is the native session
    expect(transport.sentFlag("--output-schema")).toBe(false);
  });

  test("a schema-bearing call decodes the terminal structured_output as native (F3)", async () => {
    const transport = new RecordingCodexTransport({
      reply: () => ({ stdout: terminal({ structured_output: { lines: 7 }, thread_id: "t1" }), code: 0 }),
    });
    const settlement = await new CodexExecDriver(transport).dispatch(dispatchRequest({ schema: INT_SCHEMA }));
    expect(settlement.value).toEqual({ lines: 7 });
    expect(settlement.outputSource).toBe("native");
    expect(transport.sentFlag("--output-schema")).toBe(true);
  });

  test("model and effort travel as -m and -c model_reasoning_effort= (F7, F23, F24)", async () => {
    const transport = new RecordingCodexTransport({
      reply: () => ({ stdout: terminal({ result: "ok", thread_id: "t1" }), code: 0, accepted: { model: "m", effort: "medium" } }),
    });
    await new CodexExecDriver(transport).dispatch(dispatchRequest({ model: "m", effort: "medium" }));
    expect(transport.sentFlag("-m", "m")).toBe(true);
    expect(transport.sentToken("model_reasoning_effort=medium")).toBe(true);
  });

  test("an unconfirmable effort is refused with setting-unsupported before any prompt (F24)", async () => {
    const transport = new RecordingCodexTransport({
      acceptedEfforts: ["low", "medium"],
      reply: () => ({ stdout: terminal({ result: "ok" }), code: 0 }),
    });
    const settlement = await new CodexExecDriver(transport).dispatch(dispatchRequest({ schema: INT_SCHEMA, effort: "high" }));
    expect(settlement.failure?.code).toBe("setting-unsupported");
    expect(transport.calls.length).toBe(0);
  });

  test("the app-server mode builds the app-server argv", () => {
    const args = buildCodexArgs(dispatchRequest({ schema: INT_SCHEMA }), "app-server");
    expect(args[0]).toBe("app-server");
    expect(args).toContain("--output-schema");
  });

  test("emits the durable thread handle after dispatch and resolves the recorded operation (F41)", async () => {
    const transport = new RecordingCodexTransport({
      reply: () => ({ stdout: terminal({ result: "ready", thread_id: "thread-F41" }), code: 0 }),
      lookup: { status: "unique", acceptanceId: "turn-1", state: "settled" },
    });
    const handles: BackendHandle[] = [];
    const driver = new CodexExecDriver(transport);
    await driver.dispatch(dispatchRequest(), { ...ctx, onBackendHandle: (h) => handles.push(h) });
    expect(handles[0]).toMatchObject({ kind: "thread", value: "thread-F41", field: "thread_id" });
    expect(await driver.lookupOperation(lookupFor(handles))).toEqual({ status: "unique", acceptanceId: "turn-1", state: "settled" });
  });

  test("capability() returns a valid native template (spec 3.1 corrects the Phase-0 tool template)", async () => {
    const record = await new CodexExecDriver(new RecordingCodexTransport({ reply: () => ({ stdout: "", code: 0 }) })).capability(ctx);
    expect(validate("capability-record", record).ok).toBe(true);
    expect(record.driver).toBe("codex-exec");
    expect(record.structuredOutput).toBe("native");
    expect(codexExecTemplate().states.structuredOutput).toBe("untested");
  });
});

// --- agy-cli (native rung, restricted auth) ------------------------------------

describe("agy-cli driver (native rung, recording transport)", () => {
  test("a schema-less call settles as plain text (F2)", async () => {
    const transport = new RecordingAgyTransport({
      reply: () => ({ stdout: terminal({ result: "ready", session_id: "s1" }), code: 0 }),
    });
    const settlement = await new AgyCliDriver(transport).dispatch(dispatchRequest());
    expect(settlement.value).toBe("ready");
    expect(settlement.outputSource).toBe("text");
    expect(transport.sentFlag("--json-schema")).toBe(false);
  });

  test("a schema-bearing call decodes the terminal structured_output as native (F3)", async () => {
    const transport = new RecordingAgyTransport({
      reply: () => ({ stdout: terminal({ structured_output: { lines: 3 }, session_id: "s1" }), code: 0 }),
    });
    const settlement = await new AgyCliDriver(transport).dispatch(dispatchRequest({ schema: INT_SCHEMA }));
    expect(settlement.value).toEqual({ lines: 3 });
    expect(settlement.outputSource).toBe("native");
    expect(transport.sentFlag("--json-schema")).toBe(true);
    expect(transport.sentFlag("--model", "m")).toBe(true);
    expect(transport.sentFlag("--effort", "medium")).toBe(true);
  });

  test("a consumer login is refused with auth-required before any prompt (spec 3.2 row 3)", async () => {
    const transport = new RecordingAgyTransport({ auth: "consumer", reply: () => ({ stdout: terminal({ result: "ok" }), code: 0 }) });
    const settlement = await new AgyCliDriver(transport).dispatch(dispatchRequest({ schema: INT_SCHEMA }));
    expect(settlement.outcome).toBe("failure");
    expect(settlement.failure?.code).toBe("auth-required");
    expect(transport.calls.length).toBe(0); // zero prompts on an ineligible login
    expect(agyAuthRequired().code).toBe("auth-required");
  });

  test("an eligible api-key login proceeds (auth is recorded, never stored)", async () => {
    const transport = new RecordingAgyTransport({ auth: "api-key", reply: () => ({ stdout: terminal({ result: "ready", session_id: "s1" }), code: 0 }) });
    const settlement = await new AgyCliDriver(transport).dispatch(dispatchRequest());
    expect(settlement.outcome).toBe("value");
    expect(transport.calls.length).toBe(1);
  });

  test("an unconfirmable effort is refused with setting-unsupported before any prompt (F24)", async () => {
    const transport = new RecordingAgyTransport({ acceptedEfforts: ["low", "medium"], reply: () => ({ stdout: terminal({ result: "ok" }), code: 0 }) });
    const settlement = await new AgyCliDriver(transport).dispatch(dispatchRequest({ effort: "high" }));
    expect(settlement.failure?.code).toBe("setting-unsupported");
    expect(transport.calls.length).toBe(0);
  });

  test("emits the durable session handle after dispatch and resolves the recorded operation (F41)", async () => {
    const transport = new RecordingAgyTransport({
      reply: () => ({ stdout: terminal({ result: "ready", session_id: "sess-F41" }), code: 0 }),
      lookup: { status: "unique", acceptanceId: "accept-9", state: "pending" },
    });
    const handles: BackendHandle[] = [];
    const driver = new AgyCliDriver(transport);
    await driver.dispatch(dispatchRequest(), { ...ctx, onBackendHandle: (h) => handles.push(h) });
    expect(handles[0]).toMatchObject({ kind: "session", value: "sess-F41", field: "session_id" });
    expect(await driver.lookupOperation(lookupFor(handles))).toEqual({ status: "unique", acceptanceId: "accept-9", state: "pending" });
  });

  test("buildAgyArgs carries the native print/stream/model/effort flags", () => {
    const args = buildAgyArgs(dispatchRequest({ schema: INT_SCHEMA }));
    for (const flag of ["-p", "--output-format", "stream-json", "--json-schema", "--model", "--effort"]) {
      expect(args).toContain(flag);
    }
    expect(buildAgyArgs(dispatchRequest())).not.toContain("--json-schema");
  });

  test("capability() returns a valid native template recording the restricted credential route", async () => {
    const record = await new AgyCliDriver(new RecordingAgyTransport({ reply: () => ({ stdout: "", code: 0 }) })).capability(ctx);
    expect(validate("capability-record", record).ok).toBe(true);
    expect(record.driver).toBe("agy-cli");
    expect(record.structuredOutput).toBe("native");
    expect(record.credentialSource).toContain("auth-required");
    expect(agyCliTemplate().states.structuredOutput).toBe("untested");
  });
});
