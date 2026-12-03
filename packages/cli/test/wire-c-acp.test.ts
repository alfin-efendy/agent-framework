// Review M3 (spec 3.2, 11): the PRODUCTION ACP adapter (`AcpStdioProtocol`) forwards the
// model the peer itself reported for the turn, and returns the ACTUAL confirmed config
// values, so the shipped driver's mismatch checks see a contradiction and settle it as a
// typed failure that records the observed model. Driven over the real protocol framing
// against a scripted peer on in-memory streams (no process is spawned).

import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { AcpGenericDriver, readOnlyGrant, type DispatchRequest } from "@afw/workflow";
import { routeContext } from "../../workflow/test/support/route-evidence.ts";
import { bootstrapEnv } from "../../../scripts/env-bootstrap.ts";
import { acpTerminalOutputTokens, AcpStdioProtocol, type AcpHost, type AcpStdioPromptReply } from "../src/acp-transport.ts";

const MODEL = "requested-model";

interface PeerScript {
  /** The model the session reports at creation. */
  readonly initialModel: string;
  /** The model the peer reports back from `session/set_config_option` (it may ignore the request). */
  readonly confirmModel?: (requested: string) => string;
  /** The model the peer reports in its `config_option_update` during the turn, if any. */
  readonly turnModel?: string;
  /** Fields the peer adds to its terminal `session/prompt` reply (a reported model, if any). */
  readonly terminal?: Record<string, unknown>;
}

const options = (model: string, effort = "low") => [
  { id: "model", category: "model", currentValue: model, options: [{ value: MODEL }, { value: "start-model" }, { value: "other-model" }] },
  { id: "effort", category: "effort", currentValue: effort, options: [{ value: "low" }] },
];

class ScriptedHostTransport extends AcpStdioProtocol {
  /** Every reply the production prompt returned (what the driver receives). */
  readonly replies: AcpStdioPromptReply[] = [];
  constructor(root: string, private readonly host: () => AcpHost) { super(root); }
  protected openHost() { return this.host(); }
  override async prompt(...args: Parameters<AcpStdioProtocol["prompt"]>): Promise<AcpStdioPromptReply> {
    const reply = await super.prompt(...args);
    this.replies.push(reply);
    return reply;
  }
}

async function dispatchAgainst(script: PeerScript) {
  const dir = mkdtempSync(join(bootstrapEnv().dirs.tmp, "acp-m3-"));
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const peer = Object.assign(new EventEmitter(), { stdin, stdout, stderr });
  const lines = createInterface({ input: stdin });
  const host: AcpHost = { process: peer, close() { stdin.end(); stdout.end(); stderr.end(); } };
  const send = (msg: unknown) => stdout.write(JSON.stringify(msg) + "\n");
  const methods: string[] = [];
  const serve = (async () => {
    for await (const line of lines) {
      const rpc = JSON.parse(line);
      if (typeof rpc.method !== "string") continue;
      methods.push(rpc.method);
      const reply = (result: unknown) => send({ jsonrpc: "2.0", id: rpc.id, result });
      if (rpc.method === "initialize") reply({ protocolVersion: 1, agentCapabilities: {} });
      else if (rpc.method === "session/new") reply({ sessionId: "session", configOptions: options(script.initialModel) });
      else if (rpc.method === "session/set_config_option") {
        reply({ configOptions: options(script.confirmModel ? script.confirmModel(rpc.params.value) : rpc.params.value) });
      } else if (rpc.method === "session/prompt") {
        const update = (value: unknown) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "session", update: value } });
        if (script.turnModel) update({ sessionUpdate: "config_option_update", configOptions: options(script.turnModel) });
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } });
        reply({ stopReason: "end_turn", ...(script.terminal ?? {}) });
      }
    }
  })();
  const req: DispatchRequest = {
    runId: "run", stepId: "step", attemptId: "attempt", opId: "op", callIdentity: "op", model: MODEL, effort: "low", prompt: "Answer.",
    worktree: { path: dir, baseCommit: "", owner: "test" }, grant: readOnlyGrant(), interaction: "autonomous",
    timeoutMs: 3000, attachments: [], options: {},
  };
  const transport = new ScriptedHostTransport(dir, () => host);
  try {
    const settlement = await new AcpGenericDriver(transport).dispatch(req, routeContext("acp-generic", "opencode-acp", "tool", MODEL, "low"));
    return { settlement, methods, transport };
  } finally {
    host.close();
    await serve;
  }
}

test("a contradictory model reported during the turn is forwarded: a typed setting-receipt-conflict that records the observed model", async () => {
  const { settlement } = await dispatchAgainst({ initialModel: MODEL, turnModel: "other-model" });
  expect(settlement.outcome).toBe("failure");
  expect(settlement.failure?.code).toBe("setting-receipt-conflict");
  expect(settlement.observedModel).toBe("other-model");
});

test("the authorized control: a turn whose reported model is the confirmed one settles and records it as observed", async () => {
  const { settlement } = await dispatchAgainst({ initialModel: MODEL, turnModel: MODEL });
  expect(settlement).toMatchObject({ outcome: "value", value: "answer", observedModel: MODEL });
  const silent = await dispatchAgainst({ initialModel: MODEL });
  // No update during the turn: the session's confirmed configuration is the observed model.
  expect(silent.settlement).toMatchObject({ outcome: "value", observedModel: MODEL });
});

test("set_config_option returns the ACTUAL confirmed values: a peer that ignores the request is refused before any prompt, with its model observed", async () => {
  const { settlement, methods } = await dispatchAgainst({ initialModel: "start-model", confirmModel: () => "start-model" });
  expect(settlement.outcome).toBe("failure");
  expect(settlement.failure?.code).toBe("setting-unsupported");
  expect(settlement.observedModel).toBe("start-model");
  expect(methods).toContain("session/set_config_option");
  expect(methods).not.toContain("session/prompt");
});

test("RB-R02: a contradictory model reported ONLY in the terminal reply is forwarded and refused as setting-receipt-conflict", async () => {
  for (const terminal of [{ model: "terminal-model" }, { _meta: { model: "terminal-model" } }]) {
    const { settlement } = await dispatchAgainst({ initialModel: MODEL, terminal });
    expect(settlement.outcome).toBe("failure");
    expect(settlement.failure?.code).toBe("setting-receipt-conflict");
    expect(settlement.observedModel).toBe("terminal-model");
  }
  // Conflicting turn evidence (the update agrees, the terminal reply contradicts) is refused too.
  const conflicting = await dispatchAgainst({ initialModel: MODEL, turnModel: MODEL, terminal: { model: "terminal-model" } });
  expect(conflicting.settlement).toMatchObject({ outcome: "failure", observedModel: "terminal-model" });
  expect(conflicting.settlement.failure?.code).toBe("setting-receipt-conflict");
  // The authorized control: a terminal reply naming the confirmed model settles with it observed.
  const agreeing = await dispatchAgainst({ initialModel: MODEL, terminal: { model: MODEL } });
  expect(agreeing.settlement).toMatchObject({ outcome: "value", value: "answer", observedModel: MODEL });
});

test("the provider's own output total is reported only where the peer's terminal result carries the protocol's usage", async () => {
  const reported = await dispatchAgainst({ initialModel: MODEL, terminal: { usage: { totalTokens: 53, inputTokens: 40, outputTokens: 13 } } });
  expect(reported.settlement).toMatchObject({ outcome: "value", value: "answer" });
  expect(reported.transport.replies).toHaveLength(1);
  expect(reported.transport.replies[0]!.providerOutputTokens).toBe(13);
  // No usage, a null usage or a malformed count: no provider total (never a guessed or zero one).
  for (const terminal of [{}, { usage: null }, { usage: { outputTokens: -1 } }, { usage: { outputTokens: "13" } }, { usage: { outputTokens: 1.5 } }, { usage: [13] }]) {
    const silent = await dispatchAgainst({ initialModel: MODEL, terminal });
    expect(silent.transport.replies).toHaveLength(1);
    expect("providerOutputTokens" in silent.transport.replies[0]!).toBe(false);
  }
  expect(acpTerminalOutputTokens({ stopReason: "end_turn", usage: { totalTokens: 0, inputTokens: 0, outputTokens: 0 } })).toBe(0);
  expect(acpTerminalOutputTokens(undefined)).toBeUndefined();
});

test("ACP reports no session tool listing: the stdio transport never declares one (an empty listing is not 'no tools')", async () => {
  const { transport } = await dispatchAgainst({ initialModel: MODEL });
  expect((transport as { readonly reportsTools?: boolean }).reportsTools).toBeUndefined();
});
