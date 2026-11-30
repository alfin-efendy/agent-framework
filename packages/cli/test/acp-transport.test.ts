import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { AcpGenericDriver, readOnlyGrant, RESULT_TOOL_NAME, type DispatchRequest } from "@afw/workflow";
import { bootstrapEnv } from "../../../scripts/env-bootstrap.ts";
import { OpenCodeAcpTransport, type AcpHost, type AcpObservation } from "../src/acp-transport.ts";

const binding = { runId: "run", stepId: "step", attemptId: "attempt" };
const envelope = { ...binding, result: { count: 5 } };
const model = "opencode/example-free";

type Scenario = "valid" | "unlisted" | "text" | "wrong-session" | "wrong-id" | "wrong-receipt" | "stale" | "invalid" | "duplicate";

async function exchange(scenario: Scenario) {
  const dir = mkdtempSync(join(bootstrapEnv().dirs.tmp, "acp-test-"));
  const req: DispatchRequest = {
    ...binding, opId: "op", callIdentity: "op", model, effort: "low", prompt: "Count.",
    worktree: { path: dir, baseCommit: "", owner: "test" }, grant: readOnlyGrant(), interaction: "autonomous",
    timeoutMs: 3000, attachments: [], options: {},
    schema: { type: "object", properties: { count: { type: "integer" } }, required: ["count"], additionalProperties: false },
  };
  const observations: AcpObservation[] = [];
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const peer = Object.assign(new EventEmitter(), { stdin, stdout, stderr });
  const lines = createInterface({ input: stdin });
  let closed = false;
  const host: AcpHost = { process: peer, close() { closed = true; stdin.end(); stdout.end(); stderr.end(); } };
  const transport = new OpenCodeAcpTransport(dir, () => host, e => observations.push(e));
  const requests: string[] = [];
  const serve = async () => {
    let url = "";
    let sequence = 0;
    const mcp = async (method: string, params: unknown) => {
      const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++sequence, method, params }) });
      return await response.json() as Record<string, any>;
    };
    const send = (msg: unknown) => stdout.write(JSON.stringify(msg) + "\n");
    for await (const line of lines) {
      const rpc = JSON.parse(line);
      requests.push(rpc.method);
      const reply = (result: unknown) => send({ jsonrpc: "2.0", id: rpc.id, result });
      if (rpc.method === "initialize") {
        reply({ protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } });
      } else if (rpc.method === "session/new") {
        url = rpc.params.mcpServers[0].url;
        await mcp("initialize", { protocolVersion: "2025-11-25" });
        if (scenario !== "unlisted") {
          const list = await mcp("tools/list", {});
          expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual([RESULT_TOOL_NAME]);
        }
        reply({ sessionId: "session", configOptions: [{ id: "model", currentValue: model }] });
      } else if (rpc.method === "session/prompt") {
        const update = (value: unknown) => send({ jsonrpc: "2.0", method: "session/update",
          params: { sessionId: scenario === "wrong-session" ? "other" : "session", update: value } });
        const submission = scenario === "stale" ? { ...envelope, attemptId: "stale" } :
          scenario === "invalid" ? { ...envelope, result: { count: "bad" } } : envelope;
        update({ sessionUpdate: "tool_call", toolCallId: "call", name: "execute", status: "pending" });
        if (scenario === "text") {
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(envelope) } });
        } else {
          const call = () => mcp("tools/call", { name: RESULT_TOOL_NAME, arguments: submission });
          const response = await call();
          if (scenario === "duplicate") expect((await call()).error).toBeDefined();
          if (response.result) {
            const text = scenario === "wrong-receipt" ? "{}" : response.result.content[0].text;
            update({ sessionUpdate: "tool_call_update", toolCallId: scenario === "wrong-id" ? "other" : "call", status: "completed",
              content: [{ type: "content", content: { type: "text", text } }],
              rawOutput: { metadata: { toolCalls: [{ tool: "afw." + RESULT_TOOL_NAME, status: "completed", input: submission }] } } });
          }
        }
        reply({ stopReason: "end_turn" });
      }
    }
  };
  const peerDone = serve();
  try {
    const settlement = await new AcpGenericDriver(transport).dispatch(req);
    return { settlement, requests, observations };
  } finally {
    await peerDone;
    expect(closed).toBe(true);
  }
}

test("the ACP client joins the terminal host call to an independently persisted MCP receipt", async () => {
  const { settlement, requests, observations } = await exchange("valid");
  expect(requests).toEqual(["initialize", "session/new", "session/prompt"]);
  expect(observations.map(o => o.stage)).toEqual(["session/new", "tools/list", "session/prompt", "receipt"]);
  expect(settlement.value).toEqual(envelope.result);
  const event = observations.at(-1)!;
  expect(event.toolCallId).toBe("call");
  expect(JSON.parse(readFileSync(event.receiptPath!, "utf8"))).toMatchObject({ ...binding, ...settlement.resultToolReceipt });
});

test("the ACP peer must list the injected tool before any prompt", async () => {
  const { settlement, requests } = await exchange("unlisted");
  expect(settlement.failure?.code).toBe("result-tool-absent");
  expect(requests).not.toContain("session/prompt");
});

test("assistant JSON without an MCP submission cannot settle", async () => {
  expect((await exchange("text")).settlement.failure?.code).toBe("result-tool-missing-submission");
});

test.each(["wrong-session", "wrong-id", "wrong-receipt", "stale", "invalid", "duplicate"] as const)(
  "a %s result exchange is rejected", async scenario => { await expect(exchange(scenario)).rejects.toThrow(); });

test("the shipping transport has no unconfined workflow launch", async () => {
  const transport = new OpenCodeAcpTransport(bootstrapEnv().dirs.tmp);
  expect(transport.launch).toBe("os-process");
  await expect(transport.sessionNew({ name: RESULT_TOOL_NAME, scope: binding, inputSchema: {} }, {} as DispatchRequest))
    .rejects.toMatchObject({ envelope: { code: "launcher-confinement-unimplemented" } });
});
