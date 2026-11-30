// The two remaining result-tool drivers: `pi-rpc` and `copilot` (spec 3.2 rows 5, 7;
// 3.1). Both run the run/step/attempt-scoped result tool injected over native MCP,
// settle plain text for a schema-less call, apply the wire model/effort controls,
// refuse an unconfirmable setting before any prompt, and defer honestly where a
// route (Pi ACP) is unavailable. Everything here is offline and deterministic over a
// scripted/recording transport, with no model call (contributes to F2, F3, F24, F41).

import { describe, expect, test } from "bun:test";
import { validate, type CapabilityRecord } from "@afw/schemas";
import { WorkerBroker, type BrokerAuthority } from "../src/contracts/broker.ts";
import { readOnlyGrant } from "../src/permissions/grant.ts";
import { RESULT_TOOL_NAME } from "../src/structured/result-tool.ts";
import type {
  AgentDriver,
  CancelResult,
  DispatchRequest,
  DriverContext,
  Settlement,
} from "../src/drivers/types.ts";
import {
  PiRpcDriver,
  ScriptedPiTransport,
  buildPiArgs,
  piAcpUnsupported,
  piRpcTemplate,
  PI_ACP_UNSUPPORTED_REASON,
} from "../src/drivers/pi-rpc.ts";
import {
  CopilotDriver,
  ScriptedCopilotTransport,
  buildCopilotArgs,
  copilotTemplate,
} from "../src/drivers/copilot.ts";

const binding = { runId: "run-1", stepId: "call-0", attemptId: "op-1-a1" };

function dispatchRequest(over: Partial<DispatchRequest> = {}): DispatchRequest {
  return {
    opId: "op-1",
    callIdentity: "call-0",
    runId: binding.runId,
    stepId: binding.stepId,
    attemptId: binding.attemptId,
    prompt: "count the files",
    model: "default",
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

const ctx: DriverContext = { hostOS: "windows", workRoot: "/afw/work", policy: "phase-1", model: "default" };
const INT_SCHEMA = { type: "object", properties: { files: { type: "integer" } }, required: ["files"], additionalProperties: false };
const acceptedEnvelope = (req: DispatchRequest) => ({
  kind: "result-tool" as const,
  envelope: { runId: req.runId, stepId: req.stepId, attemptId: req.attemptId, result: { files: 3 } },
  sessionId: "sess-1",
});

/** A per-worker broker fixture mirroring the real receiver-owned dispatch table. */
function brokerFixture() {
  const connection = {};
  const owner: BrokerAuthority = { ...binding, workerId: "worker-1", grant: readOnlyGrant() };
  const peers = new Map<object, BrokerAuthority>([[connection, owner]]);
  const broker = new WorkerBroker(
    "127.0.0.1:52050",
    owner,
    ["agent", "result-tool", "question"],
    (peer) => peers.get(peer as object),
  );
  return { broker, connection };
}

/** A tiny stub `AgentDriver` to prove the Copilot `--acp` fallback delegates to it. */
class StubFallbackDriver implements AgentDriver {
  readonly id = "acp-generic";
  readonly version = "0.0.0";
  readonly launch = "in-process" as const;
  dispatched = 0;
  async capability(): Promise<CapabilityRecord> {
    return copilotTemplate();
  }
  async dispatch(req: DispatchRequest): Promise<Settlement> {
    this.dispatched += 1;
    return {
      opId: req.opId,
      outcome: "value",
      value: { files: 9 },
      usage: { driver: "acp-generic", route: "copilot --acp" },
      sideEffect: "none",
      outputSource: "result-tool",
      resultToolReceipt: { attemptId: req.attemptId, outputDigest: "deadbeef" },
      raw: { fallback: true },
    };
  }
  async cancel(opId: string): Promise<CancelResult> {
    return { opId, cancelled: "best-effort" };
  }
}

describe("pi-rpc driver", () => {
  test("argv carries --mode, --model and --thinking (section 3.2 wire controls)", () => {
    expect(buildPiArgs(dispatchRequest({ model: "m-x", effort: "high" }), "rpc")).toEqual([
      "--mode", "rpc", "--model", "m-x", "--thinking", "high",
    ]);
    expect(buildPiArgs(dispatchRequest(), "json")[1]).toBe("json");
  });

  test("result-tool rung: accepts one submission, returns the value + receipt, injects the tool", async () => {
    const transport = new ScriptedPiTransport({ reply: acceptedEnvelope });
    const driver = new PiRpcDriver(transport);
    const settlement = await driver.dispatch(dispatchRequest({ schema: INT_SCHEMA }));
    expect(settlement.outcome).toBe("value");
    expect(settlement.value).toEqual({ files: 3 });
    expect(settlement.outputSource).toBe("result-tool");
    expect(settlement.resultToolReceipt?.attemptId).toBe(binding.attemptId);
    expect(settlement.nativeSessionId).toBe("sess-1");
    // One callability probe, one prompt, the result tool injected on the run.
    expect(transport.probes.length).toBe(1);
    expect(transport.calls.length).toBe(1);
    expect(transport.calls[0]!.injected).toBe(true);
    expect(transport.calls[0]!.args).toEqual(["--mode", "rpc", "--model", "default", "--thinking", "medium"]);
  });

  test("result-tool rung over the per-worker broker: the agent submits through the broker", async () => {
    const { broker, connection } = brokerFixture();
    // A broker-aware reply: the agent calls the injected native-MCP result tool
    // through the per-worker broker during `run`, exactly as the real wire does.
    const brokered = new ScriptedPiTransport({
      reply: async (req) => {
        await broker.invoke(connection, RESULT_TOOL_NAME, {
          runId: req.runId, stepId: req.stepId, attemptId: req.attemptId, result: { files: 3 },
        });
        return { kind: "text", text: "submitted via broker", sessionId: "sess-b" };
      },
    });
    const driver = new PiRpcDriver(brokered);
    const settlement = await driver.dispatch(dispatchRequest({ schema: INT_SCHEMA }), { ...ctx, broker });
    expect(settlement.outcome).toBe("value");
    expect(settlement.value).toEqual({ files: 3 });
    expect(settlement.outputSource).toBe("result-tool");
    expect(settlement.resultToolReceipt?.attemptId).toBe(binding.attemptId);
  });

  test("tool absent (authoritative live probe): fails result-tool-absent with ZERO prompts", async () => {
    const transport = new ScriptedPiTransport({ toolPresent: false, reply: acceptedEnvelope });
    const driver = new PiRpcDriver(transport);
    const settlement = await driver.dispatch(dispatchRequest({ schema: INT_SCHEMA }));
    expect(settlement.outcome).toBe("failure");
    expect(settlement.failure?.code).toBe("result-tool-absent");
    expect(transport.probes.length).toBe(1);
    expect(transport.calls.length).toBe(0); // the prompt is never sent
  });

  test("assistant text on a schema call never passes as a text success (missing submission fails)", async () => {
    const transport = new ScriptedPiTransport({ reply: () => ({ kind: "text", text: '{"files":3}' }) });
    const driver = new PiRpcDriver(transport);
    const settlement = await driver.dispatch(dispatchRequest({ schema: INT_SCHEMA }));
    expect(settlement.outcome).toBe("failure");
    expect(settlement.failure?.code).toBe("result-tool-missing-submission");
    expect(settlement.outputSource).toBe("result-tool");
  });

  test("a stale/second submission is rejected, never cached", async () => {
    const transport = new ScriptedPiTransport({
      reply: (req) => ({
        kind: "result-tool",
        envelope: { runId: req.runId, stepId: req.stepId, attemptId: "another-attempt", result: { files: 3 } },
      }),
    });
    const settlement = await new PiRpcDriver(transport).dispatch(dispatchRequest({ schema: INT_SCHEMA }));
    expect(settlement.outcome).toBe("failure");
    expect(settlement.failure?.code).toBe("result-tool-rejected-submission");
    expect(settlement.value).toBeUndefined();
  });

  test("an invalid inner result fails result-invalid", async () => {
    const transport = new ScriptedPiTransport({
      reply: (req) => ({
        kind: "result-tool",
        envelope: { runId: req.runId, stepId: req.stepId, attemptId: req.attemptId, result: { files: "not-an-int" } },
      }),
    });
    const settlement = await new PiRpcDriver(transport).dispatch(dispatchRequest({ schema: INT_SCHEMA }));
    expect(settlement.outcome).toBe("failure");
    expect(settlement.failure?.code).toBe("result-invalid");
  });

  test("schema-less call settles as plain text: no schema flag, no injection, no receipt (F2)", async () => {
    const transport = new ScriptedPiTransport({ reply: () => ({ kind: "text", text: "ready", sessionId: "sess-t" }) });
    const settlement = await new PiRpcDriver(transport).dispatch(dispatchRequest());
    expect(settlement.outcome).toBe("value");
    expect(settlement.value).toBe("ready");
    expect(settlement.outputSource).toBe("text");
    expect(settlement.resultToolReceipt).toBeUndefined();
    expect(settlement.nativeSessionId).toBe("sess-t");
    expect(transport.probes.length).toBe(0); // no callability probe for a schema-less call
    expect(transport.calls[0]!.injected).toBe(false); // the result tool is not injected
  });

  test("an unconfirmable effort is refused with setting-unsupported before any prompt (F24)", async () => {
    const transport = new ScriptedPiTransport({ acceptedEfforts: ["low", "medium"], reply: acceptedEnvelope });
    const driver = new PiRpcDriver(transport);
    const settlement = await driver.dispatch(dispatchRequest({ schema: INT_SCHEMA, effort: "high" }));
    expect(settlement.outcome).toBe("failure");
    expect(settlement.failure?.code).toBe("setting-unsupported");
    expect(transport.probes.length).toBe(0);
    expect(transport.calls.length).toBe(0); // zero prompts on refusal
  });

  test("the named --mode json fallback runs when the rpc primary is unreachable", async () => {
    const primary = new ScriptedPiTransport({ mode: "rpc", available: false, reply: acceptedEnvelope });
    const fallback = new ScriptedPiTransport({ mode: "json", reply: acceptedEnvelope });
    const settlement = await new PiRpcDriver(primary, fallback).dispatch(dispatchRequest({ schema: INT_SCHEMA }));
    expect(settlement.outcome).toBe("value");
    expect(primary.calls.length).toBe(0);
    expect(fallback.calls.length).toBe(1);
    expect(fallback.calls[0]!.args[1]).toBe("json");
    expect((settlement.usage as { route: string }).route).toBe("pi --mode json");
  });

  test("route-unavailable when neither the rpc route nor its fallback is reachable", async () => {
    const primary = new ScriptedPiTransport({ mode: "rpc", available: false, reply: acceptedEnvelope });
    const fallback = new ScriptedPiTransport({ mode: "json", available: false, reply: acceptedEnvelope });
    const settlement = await new PiRpcDriver(primary, fallback).dispatch(dispatchRequest({ schema: INT_SCHEMA }));
    expect(settlement.outcome).toBe("failure");
    expect(settlement.failure?.code).toBe("route-unavailable");
  });

  test("Pi ACP is honestly unsupported with its exact prerequisite, never faked", async () => {
    const envelope = piAcpUnsupported();
    expect(envelope.code).toBe("unsupported");
    expect(envelope.retriable).toBe(false);
    expect(envelope.message).toContain("configured and probed");
    expect(PI_ACP_UNSUPPORTED_REASON).toContain("Windows");
    const settlement = new PiRpcDriver(new ScriptedPiTransport({ reply: acceptedEnvelope }))
      .dispatchAcp(dispatchRequest({ schema: INT_SCHEMA }));
    expect(settlement.outcome).toBe("failure");
    expect(settlement.failure?.code).toBe("unsupported");
    expect(settlement.failure?.message).toBe(PI_ACP_UNSUPPORTED_REASON);
  });

  test("capability() is a valid record: structured output tool, every state untested", async () => {
    const record = await new PiRpcDriver(new ScriptedPiTransport({ reply: acceptedEnvelope })).capability(ctx);
    expect(validate("capability-record", record).ok).toBe(true);
    expect(record.driver).toBe("pi-rpc");
    expect(record.structuredOutput).toBe("tool");
    expect(piRpcTemplate().structuredOutput).toBe("tool");
    for (const state of Object.values(record.states)) expect(state).toBe("untested");
    expect(record.executionBoundary).toEqual({ state: "untested" });
  });
});

describe("copilot driver", () => {
  test("argv carries -p, --output-format json, --model and --effort (section 3.2)", () => {
    expect(buildCopilotArgs(dispatchRequest({ prompt: "p", model: "m-y", effort: "low" }))).toEqual([
      "-p", "p", "--output-format", "json", "--model", "m-y", "--effort", "low",
    ]);
  });

  test("result-tool rung: accepts one submission and returns the value + receipt", async () => {
    const transport = new ScriptedCopilotTransport({ reply: acceptedEnvelope });
    const settlement = await new CopilotDriver(transport).dispatch(dispatchRequest({ schema: INT_SCHEMA }));
    expect(settlement.outcome).toBe("value");
    expect(settlement.value).toEqual({ files: 3 });
    expect(settlement.outputSource).toBe("result-tool");
    expect(settlement.resultToolReceipt?.attemptId).toBe(binding.attemptId);
    expect(transport.calls[0]!.injected).toBe(true);
    expect(transport.calls[0]!.args).toContain("--output-format");
  });

  test("result-tool rung over the per-worker broker", async () => {
    const { broker, connection } = brokerFixture();
    const transport = new ScriptedCopilotTransport({
      reply: async (req) => {
        await broker.invoke(connection, RESULT_TOOL_NAME, {
          runId: req.runId, stepId: req.stepId, attemptId: req.attemptId, result: { files: 3 },
        });
        return { kind: "text", text: "submitted via broker" };
      },
    });
    const settlement = await new CopilotDriver(transport).dispatch(dispatchRequest({ schema: INT_SCHEMA }), { ...ctx, broker });
    expect(settlement.outcome).toBe("value");
    expect(settlement.value).toEqual({ files: 3 });
    expect(settlement.resultToolReceipt?.attemptId).toBe(binding.attemptId);
  });

  test("tool absent: fails result-tool-absent with ZERO prompts", async () => {
    const transport = new ScriptedCopilotTransport({ toolPresent: false, reply: acceptedEnvelope });
    const settlement = await new CopilotDriver(transport).dispatch(dispatchRequest({ schema: INT_SCHEMA }));
    expect(settlement.failure?.code).toBe("result-tool-absent");
    expect(transport.calls.length).toBe(0);
  });

  test("assistant text on a schema call never passes as a text success", async () => {
    const transport = new ScriptedCopilotTransport({ reply: () => ({ kind: "text", text: '{"files":3}' }) });
    const settlement = await new CopilotDriver(transport).dispatch(dispatchRequest({ schema: INT_SCHEMA }));
    expect(settlement.failure?.code).toBe("result-tool-missing-submission");
  });

  test("schema-less call settles as plain text (no injection, no receipt)", async () => {
    const transport = new ScriptedCopilotTransport({ reply: () => ({ kind: "text", text: "ready" }) });
    const settlement = await new CopilotDriver(transport).dispatch(dispatchRequest());
    expect(settlement.value).toBe("ready");
    expect(settlement.outputSource).toBe("text");
    expect(settlement.resultToolReceipt).toBeUndefined();
    expect(transport.calls[0]!.injected).toBe(false);
  });

  test("an unconfirmable effort is refused with setting-unsupported before any prompt", async () => {
    const transport = new ScriptedCopilotTransport({ acceptedEfforts: ["low"], reply: acceptedEnvelope });
    const settlement = await new CopilotDriver(transport).dispatch(dispatchRequest({ schema: INT_SCHEMA, effort: "high" }));
    expect(settlement.failure?.code).toBe("setting-unsupported");
    expect(transport.calls.length).toBe(0);
  });

  test("the named --acp fallback delegates to the injected acp-generic driver", async () => {
    const primary = new ScriptedCopilotTransport({ available: false, reply: acceptedEnvelope });
    const fallback = new StubFallbackDriver();
    const settlement = await new CopilotDriver(primary, fallback).dispatch(dispatchRequest({ schema: INT_SCHEMA }));
    expect(fallback.dispatched).toBe(1);
    expect(settlement.value).toEqual({ files: 9 });
    expect(primary.calls.length).toBe(0);
  });

  test("route-unavailable when the JSON route is down and no --acp fallback is configured", async () => {
    const primary = new ScriptedCopilotTransport({ available: false, reply: acceptedEnvelope });
    const settlement = await new CopilotDriver(primary).dispatch(dispatchRequest({ schema: INT_SCHEMA }));
    expect(settlement.failure?.code).toBe("route-unavailable");
  });

  test("capability() is a valid record: structured output tool, every state untested", async () => {
    const record = await new CopilotDriver(new ScriptedCopilotTransport({ reply: acceptedEnvelope })).capability(ctx);
    expect(validate("capability-record", record).ok).toBe(true);
    expect(record.driver).toBe("copilot");
    expect(record.structuredOutput).toBe("tool");
    for (const state of Object.values(record.states)) expect(state).toBe("untested");
  });
});
