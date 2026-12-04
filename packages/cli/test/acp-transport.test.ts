import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { AcpGenericDriver, workspaceWriteGrant, readOnlyGrant, RESULT_TOOL_NAME, type DispatchRequest } from "@afw/workflow";
import { PerWorkerBrokerEndpoint } from "../../workflow/src/boundary/broker-endpoint.ts";
import { routeContext } from "../../workflow/test/support/route-evidence.ts";
import { bootstrapEnv } from "../../../scripts/env-bootstrap.ts";
import { ProbeAcpTransport } from "../../../tests/acceptance/lib/acp-probe-receiver.ts";
import { OpenCodeAcpTransport, type AcpHost, type AcpObservation } from "../src/acp-transport.ts";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

const binding = { runId: "run", stepId: "step", attemptId: "attempt" };
const envelope = { ...binding, result: { count: 5 } };
const model = "opencode/example-free";

type Scenario = "valid" | "unlisted" | "text" | "wrong-session" | "wrong-id" | "wrong-receipt" | "stale" | "invalid" | "duplicate";

async function exchange(scenario: Scenario, booleanSchema?: boolean) {
  const dir = mkdtempSync(join(bootstrapEnv().dirs.tmp, "acp-test-"));
  const req: DispatchRequest = {
    ...binding, opId: "op", callIdentity: "op", model, effort: "low", prompt: "Count.",
    worktree: { path: dir, baseCommit: "", owner: "test" }, grant: readOnlyGrant(), interaction: "autonomous",
    timeoutMs: 3000, attachments: [], options: {},
    schema: booleanSchema ?? { type: "object", properties: { count: { type: "integer" } }, required: ["count"], additionalProperties: false },
  };
  const observations: AcpObservation[] = [];
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const peer = Object.assign(new EventEmitter(), { stdin, stdout, stderr });
  const lines = createInterface({ input: stdin });
  const connection = {};
  const owner = { ...binding, workerId: "test-worker", grant: req.grant };
  const broker = new PerWorkerBrokerEndpoint({ authority: owner, callbacks: ["result-tool"] }, peer => peer === connection ? owner : undefined, () => connection);
  let mountedEndpoint = "";
  let closed = false;
  const host: AcpHost = { process: peer, close() { closed = true; stdin.end(); stdout.end(); stderr.end(); } };
  const transport = new ProbeAcpTransport(dir, () => host, e => observations.push(e));
  const requests: string[] = [];
  const serve = async () => {
    let url = "";
    let sequence = 0;
    const mcp = async (method: string, params: unknown) => {
      const response = await fetch(url, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++sequence, method, params })
      });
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
        url = rpc.params.mcpServers[0].url; mountedEndpoint = url;
        await mcp("initialize", { protocolVersion: "2025-11-25" });
        if (scenario !== "unlisted") {
          const list = await mcp("tools/list", {});
          expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual([RESULT_TOOL_NAME]);
        }
        reply({ sessionId: "session", configOptions: [{ id: "model", currentValue: model }, { id: "effort", currentValue: "low" }] });
      } else if (rpc.method === "session/prompt") {
        const update = (value: unknown) => send({
          jsonrpc: "2.0", method: "session/update",
          params: { sessionId: scenario === "wrong-session" ? "other" : "session", update: value }
        });
        const submission = scenario === "stale" ? { ...envelope, attemptId: "stale" } :
          scenario === "invalid" ? { ...envelope, result: { count: "bad" } } : envelope;
        update({ sessionUpdate: "tool_call", toolCallId: "call", name: "execute", status: "pending" });
        if (scenario === "text") {
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(envelope) } });
        } else {
          const call = () => mcp("tools/call", { name: RESULT_TOOL_NAME, arguments: submission });
          const response = await call();
          if (scenario === "duplicate") {
            const second = await call();
            expect(JSON.parse(second.result.content[0].text).accepted).toBe(false);
          }
          if (response.result) {
            const text = scenario === "wrong-receipt" ? "{}" : response.result.content[0].text;
            update({
              sessionUpdate: "tool_call_update", toolCallId: scenario === "wrong-id" ? "other" : "call", status: "completed",
              content: [{ type: "content", content: { type: "text", text } }],
              rawOutput: { metadata: { toolCalls: [{ tool: "afw." + RESULT_TOOL_NAME, status: "completed", input: submission }] } }
            });
          }
        }
        reply({ stopReason: "end_turn" });
      }
    }
  };
  const peerDone = serve();
  try {
    const settlement = await new AcpGenericDriver(transport).dispatch(req, { ...routeContext("acp-generic", "opencode-acp", "tool", model, "low"), broker });
    return { settlement, requests, observations, mountedEndpoint, broker };
  } finally {
    broker.close();
    await peerDone;
    expect(closed).toBe(true);
  }
}

// Plain: 239 / 262 / 310 ms on Windows, 365 ms on WSL2; opens a listener.
test("the ACP client persists the terminal host call matched to the authenticated worker receipt", async () => {
  const { settlement, requests, observations, mountedEndpoint, broker } = await exchange("valid");
  expect(mountedEndpoint).toBe("http://" + broker.endpoint + "/");
  expect(requests).toEqual(["initialize", "session/new", "session/prompt"]);
  expect(observations.map(o => o.stage)).toEqual(["session/new", "tools/list", "session/prompt", "receipt"]);
  expect(settlement.value).toEqual(envelope.result);
  const event = observations.at(-1)!;
  expect(event.toolCallId).toBe("call");
  expect(JSON.parse(readFileSync(event.receiptPath!, "utf8"))).toMatchObject({ ...binding, ...settlement.resultToolReceipt });
}, BUDGET_30_S);

// Plain: 20 / 28 / 25 ms on Windows, 32 ms on WSL2; opens a listener.
test("the ACP peer must list the injected tool before any prompt", async () => {
  const { settlement, requests } = await exchange("unlisted");
  expect(settlement.failure?.code).toBe("result-tool-absent");
  expect(requests).not.toContain("session/prompt");
}, BUDGET_30_S);

// Plain: 18 / 21 / 21 ms on Windows, 33 ms on WSL2; opens a listener.
test("assistant JSON without an MCP submission cannot settle", async () => {
  expect((await exchange("text")).settlement.failure?.code).toBe("result-tool-missing-submission");
}, BUDGET_30_S);

// Plain (slowest of 5 cases: "a invalid exchange fails without an acceptance receipt"): 27 / 33 / 34 ms on Windows, 44 ms on WSL2; opens a listener.
test.each(["wrong-session", "wrong-id", "wrong-receipt", "stale", "invalid"] as const)(
  "a %s exchange fails without an acceptance receipt", async scenario => {
    const { settlement } = await exchange(scenario);
    expect(settlement.outcome).toBe("failure");
    expect(settlement.resultToolReceipt).toBeUndefined();
  }, BUDGET_30_S);

// Plain: 27 / 34 / 33 ms on Windows, 38 ms on WSL2; opens a listener.
test("the worker rejects the second submission and settles the first digest", async () => {
  const { settlement } = await exchange("duplicate");
  expect(settlement.value).toEqual({ count: 5 });
  expect(settlement.resultToolReceipt?.outputDigest).toBe(new Bun.CryptoHasher("sha256").update(JSON.stringify({ count: 5 })).digest("hex"));
}, BUDGET_30_S);

test("the shipping transport has no unconfined workflow launch", async () => {
  const transport = new OpenCodeAcpTransport(bootstrapEnv().dirs.tmp);
  expect(transport.launch).toBe("os-process");
  await expect(transport.sessionNew(undefined, {} as DispatchRequest))
    .rejects.toMatchObject({ envelope: { code: "launcher-unconfined-refused" } });
});

async function textExchange(
  mode: "tool" | "repair", replies: readonly { sessionId: string; text: string }[],
  options: { permission?: boolean; unconfirmed?: boolean; schema?: boolean } = {},
) {
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  const process = Object.assign(new EventEmitter(), { stdin, stdout, stderr });
  const lines = createInterface({ input: stdin });
  const seen: Record<string, any>[] = [];
  const dir = bootstrapEnv().dirs.tmp;
  const transport = new ProbeAcpTransport(dir, () => ({ process, close() { stdin.end(); stdout.end(); stderr.end(); } }));
  const req: DispatchRequest = {
    ...binding, opId: "op", callIdentity: "op", model, effort: "low", prompt: "Read.",
    grant: options.permission ? workspaceWriteGrant() : readOnlyGrant(), worktree: { path: dir, baseCommit: "", owner: "test" },
    interaction: "autonomous", timeoutMs: 1500, attachments: [], options: {},
    ...(options.schema === undefined ? {} : { schema: options.schema })
  };
  let turns = 0;
  const responses = new Map<string, any>();
  const send = (msg: unknown) => stdout.write(JSON.stringify(msg) + "\n");
  const peer = (async () => {
    let promptId: number;
    const finish = () => {
      const turn = replies[turns - 1]!;
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: turn.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: turn.text } } } });
      send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
    };
    for await (const line of lines) {
      const rpc = JSON.parse(line); seen.push(rpc);
      const reply = (result: unknown) => send({ jsonrpc: "2.0", id: rpc.id, result });
      if (rpc.method === "initialize") reply({ protocolVersion: 1, agentCapabilities: {} });
      if (rpc.method === "session/new") reply({
        sessionId: "s", configOptions: [{ id: "model", currentValue: model },
        ...(options.unconfirmed ? [] : [{ id: "effort", currentValue: "high", options: [{ value: "low" }] }])]
      });
      if (rpc.method === "session/set_config_option") reply({ configOptions: [{ id: "model", currentValue: model }, { id: "effort", currentValue: "low" }] });
      if (rpc.method === "session/prompt") {
        ++turns; promptId = rpc.id;
        if (!options.permission) { finish(); continue; }
        for (const [id, target] of [["held", undefined], ["allowed", "notes.txt"], ["denied", "../other"]] as const) {
          send({
            jsonrpc: "2.0", id, method: "session/request_permission", params: {
              sessionId: "s",
              toolCall: { toolCallId: id, kind: "edit", status: "pending", locations: target ? [{ path: target }] : [] },
              options: [{ kind: "allow_once", optionId: "once" }, { kind: "allow_always", optionId: "always" }]
            }
          });
        }
      } else if (rpc.result?.outcome) {
        responses.set(rpc.id, rpc.result.outcome);
        if (rpc.id === "allowed" && rpc.result.outcome.optionId === "once") {
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "tool_call", kind: "edit", status: "completed", toolCallId: "allowed", locations: [{ path: "notes.txt" }] } } });
        }
        if (responses.size === 3) finish();
      }
    }
  })();
  const result = await new AcpGenericDriver(transport, mode, { permissionDeadlineMs: 30 }).dispatch(req, routeContext("acp-generic", "opencode-acp", mode, model, "low"));
  await peer;
  return { result, seen, turns, responses };
}

test("tool-less ACP mounts nothing and confirms effort before sending text", async () => {
  const { result, seen } = await textExchange("tool", [{ sessionId: "s", text: "yes" }]);
  expect(result.value).toBe("yes");
  expect(seen.find(m => m.method === "session/new")?.params.mcpServers).toEqual([]);
  expect(seen.find(m => m.method === "session/set_config_option")?.params).toMatchObject({ sessionId: "s", configId: "effort", value: "low" });
});

test("ACP refuses a missing effort control before sending a prompt", async () => {
  const { result, turns } = await textExchange("tool", [], { unconfirmed: true });
  expect(result.failure?.code).toBe("setting-unsupported");
  expect(turns).toBe(0);
});

test.each([
  ["s", "bad", "s", "1", 2, undefined],
  ["changed", "1", "s", "1", 1, "repair-session-changed"],
  ["s", "bad", "changed", "1", 2, "repair-session-changed"],
  ["s", "bad", "s", "bad again", 2, "result-invalid"],
] as const)("ACP repair observes both terminal replies (%s %s %s %s)", async (first, a, second, b, count, failure) => {
  const { result, turns, seen } = await textExchange("repair", [{ sessionId: first, text: a }, { sessionId: second, text: b }], { schema: true });
  expect(turns).toBe(count);
  expect(seen.filter(m => m.method === "session/new").map(m => m.params.mcpServers)).toEqual([[]]);
  expect(result.failure?.code).toBe(failure);
  if (!failure) expect(result.value).toBe(1);
});

test("permission replies select once, reject a target outside the worktree, and expire a held request", async () => {
  const { result, responses } = await textExchange("tool", [{ sessionId: "s", text: "done" }], { permission: true });
  expect([...responses]).toEqual([["allowed", { outcome: "selected", optionId: "once" }], ["denied", { outcome: "cancelled" }], ["held", { outcome: "cancelled" }]]);
  expect(result.sideEffect).toBe("pending");
  expect(result.reportedChanges).toEqual(["notes.txt"]);
});

// Plain (slowest of 2 cases: "explicit boolean true installs the real broker tool"): 11 / 15 / 13 ms on Windows, 11 ms on WSL2; opens a listener.
test.each([true, false])("explicit boolean %p installs the real broker tool", async schema => {
  const { settlement, requests, mountedEndpoint, broker } = await exchange("valid", schema);
  expect(requests).toContain("session/prompt");
  expect(mountedEndpoint).toBe("http://" + broker.endpoint + "/");
  expect(settlement.outputSource).toBe("result-tool");
  if (schema) {
    expect(settlement.value).toEqual(envelope.result);
    expect(settlement.resultToolReceipt?.attemptId).toBe(binding.attemptId);
  } else {
    expect(settlement.failure?.code).toBe("result-invalid");
    expect(settlement.resultToolReceipt).toBeUndefined();
  }
}, BUDGET_30_S);

test("cancelling during the initialize handshake closes the owned peer", async () => {
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  const process = Object.assign(new EventEmitter(), { stdin, stdout, stderr });
  let observed!: () => void;
  const entered = new Promise<void>(resolve => { observed = resolve; });
  let closed = false;
  const transport = new ProbeAcpTransport(bootstrapEnv().dirs.tmp, () => ({ process, close() { closed = true; stdin.end(); stdout.end(); stderr.end(); } }));
  stdin.once("data", () => observed());
  const req: DispatchRequest = {
    ...binding, opId: "op", callIdentity: "op", model, effort: "low", prompt: "Hello.",
    grant: readOnlyGrant(), worktree: { path: bootstrapEnv().dirs.tmp, baseCommit: "", owner: "test" }, interaction: "autonomous",
    timeoutMs: 700, attachments: [], options: {}
  };
  const driver = new AcpGenericDriver(transport);
  const run = driver.dispatch(req, routeContext(driver.id, "opencode-acp", "tool", model, "low"));
  await entered;
  try {
    await driver.cancel(req.opId);
    expect(closed).toBe(true);
  } finally { stdout.end(); }
  expect((await run).failure?.code).toBe("operation-cancelled");
});
