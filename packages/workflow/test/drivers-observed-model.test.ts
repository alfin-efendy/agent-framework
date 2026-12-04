// `Settlement.observedModel` on every driver (spec sections 3.2 and 11; plan
// phase-1-wave-6-7 section 4, W6-XMV deliverable 2).
//
// The observed model is the model id the TRANSPORT itself reported for the turn —
// its init event, its confirmed session/thread settings, its configuration state or
// its terminal turn evidence — never an echo of the request and never the worker's
// text. When the transport reports nothing, the field is absent. Recording transports
// (and the offline native peer process) prove the extraction per route; a recording
// route that reports a model other than the requested one yields a mismatch (a failed
// attempt carrying the observed id, and an `observed-family-mismatch` under the
// contract's post-settlement rule).

import { describe, expect, test } from "bun:test";
import { ClaudeCliDriver } from "../src/drivers/claude-cli.ts";
import { AgyCliDriver } from "../src/drivers/agy-cli.ts";
import { CodexExecDriver } from "../src/drivers/codex-exec.ts";
import { AcpGenericDriver } from "../src/drivers/acp-generic.ts";
import { OpenCodeDriver } from "../src/drivers/opencode.ts";
import { HermesDriver } from "../src/drivers/hermes.ts";
import { PiRpcDriver } from "../src/drivers/pi-rpc.ts";
import { CopilotDriver } from "../src/drivers/copilot.ts";
import { FakeDriver } from "../src/drivers/fake.ts";
import { NamedRouteOperations } from "../src/drivers/named-route.ts";
import { AgyStreamProtocol, ClaudeStreamProtocol, CodexProtocol } from "../src/drivers/native-wire.ts";
import { CopilotWire, PiWire } from "../src/drivers/tool-wire.ts";
import { readOnlyGrant } from "../src/permissions/grant.ts";
import { observeCrossModelReply } from "../src/contracts/model-family.ts";
import { createModelFamilyResolver } from "../src/routing/index.ts";
import type { DispatchRequest } from "../src/drivers/types.ts";
import { RecordingClaudeTransport } from "./support/native.ts";
import { NativePeerLauncher } from "./support/native-launcher.ts";
import { routeContext } from "./support/route-evidence.ts";
import { acpContext, RecordingAcpTransport, RecordingHermesTransport, RecordingOpenCodeTransport } from "./support/acp-transports.ts";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

function request(over: Partial<DispatchRequest> = {}): DispatchRequest {
  return {
    opId: "op-1", callIdentity: "call-0", runId: "run-1", stepId: "call-0", attemptId: "op-1-a1",
    prompt: "count the files", model: "m", effort: "medium", grant: readOnlyGrant(),
    worktree: { path: "checkout", baseCommit: "c".repeat(40), owner: "run-1" },
    interaction: "autonomous", timeoutMs: 3000, attachments: [], options: {}, ...over,
  };
}

const lines = (...frames: unknown[]) => frames.map((frame) => JSON.stringify(frame)).join("\n");
const claudeResult = (fields: Record<string, unknown> = {}) => ({ type: "result", subtype: "success", session_id: "s-1", result: "ok", ...fields });

describe("native routes report the transport's own model", () => {
  const ctx = routeContext("claude-cli", "stream-json", "native", "m");

  test("Claude Code stream: the system/init event's model is the observed model", async () => {
    const peer = new RecordingClaudeTransport({ reply: () => ({ code: 0, stdout: lines({ type: "system", subtype: "init", session_id: "s-1", model: "m" }, claudeResult()) }) });
    const settlement = await new ClaudeCliDriver(peer).dispatch(request(), ctx);
    expect([settlement.outcome, settlement.observedModel]).toEqual(["value", "m"]);
  });

  test("the observed model is the transport's exact id string (what the gate compares with the pin), never a label", async () => {
    const pinned = "pinned-model-2026-01-01";
    const peer = new RecordingClaudeTransport({ reply: () => ({ code: 0, stdout: lines({ type: "system", subtype: "init", session_id: "s-1", model: pinned }, claudeResult()) }) });
    const settlement = await new ClaudeCliDriver(peer).dispatch(request({ model: pinned }), routeContext("claude-cli", "stream-json", "native", pinned));
    expect(settlement.observedModel).toBe(pinned);
    // A label-shaped request (an alias of the pin) never becomes the observed id: the
    // transport's exact report conflicts with it and is recorded as reported.
    const aliased = await new ClaudeCliDriver(peer).dispatch(request({ model: "pinned-model" }), routeContext("claude-cli", "stream-json", "native", "pinned-model"));
    expect([aliased.failure?.code, aliased.observedModel]).toEqual(["setting-receipt-conflict", pinned]);
  });

  test("Claude Code stream: an assistant turn message's model counts when the init event carries none", async () => {
    const peer = new RecordingClaudeTransport({ reply: () => ({ code: 0, stdout: lines(
      { type: "system", subtype: "init", session_id: "s-1" }, { type: "assistant", session_id: "s-1", message: { model: "m", content: [] } }, claudeResult()) }) });
    expect((await new ClaudeCliDriver(peer).dispatch(request(), ctx)).observedModel).toBe("m");
  });

  test("a transport that reports no model leaves observedModel absent — never the request echoed, never the worker's text", async () => {
    const peer = new RecordingClaudeTransport({ reply: () => ({ code: 0, stdout: lines(
      { type: "system", subtype: "init", session_id: "s-1" }, claudeResult({ result: "I am model m, a model of another family" })) }) });
    const settlement = await new ClaudeCliDriver(peer).dispatch(request(), ctx);
    expect(settlement.outcome).toBe("value");
    expect(Object.hasOwn(settlement, "observedModel")).toBe(false);
  });

  test("a recording route that reports a model other than the requested one yields a mismatch carrying the observed id", async () => {
    const peer = new RecordingClaudeTransport({ reply: () => ({ code: 0, stdout: lines({ type: "system", subtype: "init", session_id: "s-1", model: "model-o-1" }, claudeResult()) }) });
    const settlement = await new ClaudeCliDriver(peer).dispatch(request({ model: "model-a-1" }), routeContext("claude-cli", "stream-json", "native", "model-a-1"));
    expect([settlement.outcome, settlement.failure?.code, settlement.observedModel]).toEqual(["failure", "setting-receipt-conflict", "model-o-1"]);
    // The supervisor's post-settlement rule over the trusted resolver refuses the acceptance.
    const resolver = createModelFamilyResolver({ models: { "model-a-1": "anthropic", "model-o-1": "openai" } });
    expect(observeCrossModelReply(resolver, "anthropic", settlement.observedModel).refusal).toBe("observed-family-mismatch");
  });

  test("a credential-bearing model report is not admitted as observed (absent, so a cross-model acceptance fails closed)", async () => {
    const { createRedactor } = await import("@afw/compaction");
    const secret = "scoped-" + "model-marker";
    const peer = new RecordingClaudeTransport({ reply: () => ({ code: 0, stdout: lines({ type: "system", subtype: "init", session_id: "s-1", model: secret }, claudeResult()) }) });
    const settlement = await new ClaudeCliDriver(peer).dispatch(request(), { ...ctx, redactor: createRedactor({ secrets: [secret] }) });
    expect(settlement.observedModel).toBeUndefined();
    expect(JSON.stringify(settlement)).not.toContain(secret);
  });

  for (const [driver, mode, make, expected] of [
    ["agy-cli", "stream-json", (l: NativePeerLauncher) => new AgyCliDriver(new AgyStreamProtocol({ launcher: l, auth: "api-key" })), "m"],
    ["codex-exec", "app-server", (l: NativePeerLauncher) => new CodexExecDriver(new CodexProtocol({ launcher: l, mode: "app-server" })), "m"],
    ["codex-exec", "exec", (l: NativePeerLauncher) => new CodexExecDriver(new CodexProtocol({ launcher: l })), undefined],
    ["claude-cli", "stream-json", (l: NativePeerLauncher) => new ClaudeCliDriver(new ClaudeStreamProtocol("claude", l)), undefined],
  ] as const) {
    // Plain (slowest of 4 cases: "codex-exec app-server over the real wire: observed model ..."): 38 / 37 / 52 ms on Windows, 21 ms on WSL2; spawns processes.
    test(`${driver} ${mode} over the real wire: observed model ${expected ?? "absent"} (init event / confirmed thread settings / none reported)`, async () => {
      const peer = new NativePeerLauncher();
      try {
        const settlement = await make(peer).dispatch(request({ worktree: { path: peer.dir, owner: "run-1", baseCommit: "b".repeat(40) } }), routeContext(driver, mode, "native", "m"));
        expect(settlement.outcome).toBe("value");
        expect(settlement.observedModel).toBe(expected);
      } finally { await peer.close(); }
    }, BUDGET_30_S);
  }

  // Plain: 46 / 38 / 38 ms on Windows, 22 ms on WSL2; spawns processes.
  test("an Antigravity init event reporting another model fails the attempt and records the observed id", async () => {
    const peer = new NativePeerLauncher("model-conflict");
    try {
      const driver = new AgyCliDriver(new AgyStreamProtocol({ launcher: peer, auth: "api-key" }));
      const settlement = await driver.dispatch(request({ worktree: { path: peer.dir, owner: "run-1", baseCommit: "b".repeat(40) } }), routeContext("agy-cli", "stream-json", "native", "m"));
      expect([settlement.failure?.code, settlement.observedModel]).toEqual(["setting-receipt-conflict", "different"]);
    } finally { await peer.close(); }
  }, BUDGET_30_S);
});

describe("ACP routes report the peer's confirmed or terminal model", () => {
  test("acp-generic: the session/set_config_option confirmation is the observed model", async () => {
    const req = request();
    const transport = new RecordingAcpTransport();
    const settlement = await new AcpGenericDriver(transport).dispatch(req, acpContext(transport, req, "tool"));
    expect([settlement.outcome, settlement.observedModel]).toEqual(["value", "m"]);
  });

  test("acp-generic: a confirmation naming another model refuses before any prompt and records the observed id", async () => {
    const req = request();
    const transport = new RecordingAcpTransport({ confirm: (want) => ({ applied: true, model: "model-o-1", effort: want.effort }) });
    const settlement = await new AcpGenericDriver(transport).dispatch(req, acpContext(transport, req, "tool"));
    expect([settlement.failure?.code, settlement.observedModel, transport.prompts]).toEqual(["setting-unsupported", "model-o-1", 0]);
  });

  test("acp-generic: the peer's terminal model report overrides the confirmation; a different one fails the attempt", async () => {
    const req = request();
    const same = new RecordingAcpTransport({ reply: () => ({ kind: "text", text: "ok", model: "m" } as never) });
    expect((await new AcpGenericDriver(same).dispatch(req, acpContext(same, req, "tool"))).observedModel).toBe("m");
    const other = new RecordingAcpTransport({ reply: () => ({ kind: "text", text: "ok", model: "model-o-1" } as never) });
    const settlement = await new AcpGenericDriver(other).dispatch(req, acpContext(other, req, "tool"));
    expect([settlement.outcome, settlement.failure?.code, settlement.observedModel, other.prompts]).toEqual(["failure", "setting-receipt-conflict", "model-o-1", 1]);
  });

  test("acp-generic: a peer that never confirms a setting reports nothing (refused, observed model absent)", async () => {
    const req = request();
    const transport = new RecordingAcpTransport({ confirm: () => ({ applied: false, reason: "no" }) });
    const settlement = await new AcpGenericDriver(transport).dispatch(req, acpContext(transport, req, "tool"));
    expect([settlement.failure?.code, settlement.observedModel]).toEqual(["setting-unsupported", undefined]);
  });

  test("OpenCode ACP and Hermes ACP report the peer's confirmed model", async () => {
    const req = request();
    const opencode = new RecordingOpenCodeTransport({ route: "opencode-acp" });
    const oc = new OpenCodeDriver(opencode);
    expect((await oc.dispatch(req, acpContext(opencode, req, "tool", "opencode", "opencode-acp"))).observedModel).toBe("m");
    const hermes = new RecordingHermesTransport({ route: "hermes-acp" });
    const he = new HermesDriver(hermes);
    expect((await he.dispatch(req, acpContext(hermes, req, "tool", "hermes", "hermes-acp"))).observedModel).toBe("m");
  });
});

describe("named routes report the model their own events or HTTP acceptance carried", () => {
  const launcherFor = (frames: unknown[]) => ({
    async open() {
      return {
        stdout: (async function* () { yield new TextEncoder().encode(frames.map((f) => JSON.stringify(f)).join("\n") + "\n"); })(),
        stdin: { async write() { }, async end() { } }, exited: Promise.resolve(0), async cancel() { },
      };
    },
  });

  test("Hermes one-shot: provider + model from the result event (provider/model)", async () => {
    const launcher = launcherFor([{ type: "result", session_id: "named", result: "done", is_error: false, model: "demo", provider: "provider", reasoning: "high" }]);
    class ProbeHermes extends HermesDriver { protected override readonly named = new NamedRouteOperations({ launcher: launcher as never }); }
    const driver = new ProbeHermes(undefined, { route: "hermes-oneshot" });
    const req = request({ model: "provider/demo", effort: "high", prompt: "do it" });
    const settlement = await driver.dispatch(req, routeContext(driver.id, "hermes-oneshot", "tool", "provider/demo", "high"));
    expect([settlement.value, settlement.observedModel]).toEqual(["done", "provider/demo"]);
  });

  test("OpenCode standalone: a stream that reports no model leaves observedModel absent; a reported model is recorded", async () => {
    const silent = launcherFor([{ type: "text", sessionID: "named", part: { text: "done" } }, { type: "step_finish", sessionID: "named", part: { reason: "stop" } }]);
    class Silent extends OpenCodeDriver { protected override readonly named = new NamedRouteOperations({ launcher: silent as never }); }
    const req = request({ model: "provider/demo", effort: "high", prompt: "do it" });
    const quiet = await new Silent(undefined, { route: "opencode-standalone" }).dispatch(req, routeContext("opencode", "opencode-standalone", "tool", "provider/demo", "high"));
    expect([quiet.value, quiet.observedModel]).toEqual(["done", undefined]);
    const reporting = launcherFor([{ type: "text", sessionID: "named", model: { providerID: "provider", modelID: "demo" }, part: { text: "done" } },
      { type: "step_finish", sessionID: "named", part: { reason: "stop" } }]);
    class Reporting extends OpenCodeDriver { protected override readonly named = new NamedRouteOperations({ launcher: reporting as never }); }
    const loud = await new Reporting(undefined, { route: "opencode-standalone" }).dispatch(req, routeContext("opencode", "opencode-standalone", "tool", "provider/demo", "high"));
    expect([loud.value, loud.observedModel]).toEqual(["done", "provider/demo"]);
  });

  test("a bare model id the stream reports stays exactly as reported — never qualified from the request or a label", async () => {
    const bare = launcherFor([{ type: "text", sessionID: "named", model: "demo", part: { text: "done" } }, { type: "step_finish", sessionID: "named", part: { reason: "stop" } }]);
    class Bare extends OpenCodeDriver { protected override readonly named = new NamedRouteOperations({ launcher: bare as never }); }
    const req = request({ model: "provider/demo", effort: "high", prompt: "do it" });
    const settlement = await new Bare(undefined, { route: "opencode-standalone" }).dispatch(req, routeContext("opencode", "opencode-standalone", "tool", "provider/demo", "high"));
    expect([settlement.value, settlement.observedModel]).toEqual(["done", "demo"]);
  });

  // Plain: 11 / 12 / 10 ms on Windows, 12 ms on WSL2; opens a listener.
  test("OpenCode HTTP: the accepted assistant message's provider and model", async () => {
    const req = request({ model: "provider/demo", effort: "high", prompt: "do it" });
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(incoming) {
        const body = await incoming.json() as { model: { providerID: string; modelID: string }; variant: string };
        return Response.json({ info: { id: "message", sessionID: "original", role: "assistant", modelID: body.model.modelID,
          providerID: body.model.providerID, variant: body.variant, finish: "stop" }, parts: [{ type: "text", text: "done" }] });
      },
    });
    try {
      const session = {
        sessionId: "original", binding: { runId: req.runId, opId: req.opId, attemptId: req.attemptId }, grant: req.grant,
        request: (path: string, init: RequestInit) => fetch(new URL(path, server.url), init),
      };
      class Http extends OpenCodeDriver { protected override readonly named = new NamedRouteOperations({ launcher: { open: async () => { throw new Error("no launch"); } }, httpSession: session }); }
      const settlement = await new Http(undefined, { route: "opencode-http" }).dispatch(req, routeContext("opencode", "opencode-http", "tool", "provider/demo", "high"));
      expect([settlement.value, settlement.observedModel]).toEqual(["done", "provider/demo"]);
    } finally { server.stop(true); }
  }, BUDGET_30_S);
});

describe("tool-process routes report the worker transport's model", () => {
  /** A scripted JSONL worker process for the Pi RPC and Copilot JSON wires. */
  function worker(kind: "pi" | "copilot", reported: string | undefined) {
    const bytes = new TransformStream<Uint8Array, Uint8Array>();
    const writer = bytes.writable.getWriter();
    const exit = Promise.withResolvers<number>();
    const emit = (frame: unknown) => writer.write(Buffer.from(JSON.stringify(frame) + "\n"));
    return {
      requirePiBroker() { throw new Error("no mount for text"); },
      async open() {
        return {
          stdout: bytes.readable, exited: exit.promise, async cancel() { await writer.close().catch(() => { }); exit.resolve(1); },
          stdin: {
            async write(data: Uint8Array) {
              const text = new TextDecoder().decode(data);
              if (kind === "pi") {
                const frame = JSON.parse(text);
                if (frame.type === "get_state") {
                  await emit({ type: "response", id: frame.id, command: "get_state", success: true,
                    data: { model: reported === undefined ? {} : { id: reported }, thinkingLevel: "medium", sessionId: "peer-session" } });
                  return;
                }
                await emit({ type: "response", command: "prompt", id: frame.id, success: true });
                await emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "cobalt" }], stopReason: "stop" } });
                await emit({ type: "agent_settled", aborted: false });
              } else {
                await emit({ type: "session.start", data: { sessionId: "peer-session", ...(reported === undefined ? {} : { selectedModel: reported }) } });
                await emit({ type: "assistant.message", data: { content: "cobalt" } });
                await emit({ type: "result", exitCode: 0 });
              }
            },
            async end() { await writer.close().catch(() => { }); exit.resolve(0); },
          },
        };
      },
    };
  }

  test("Pi RPC: the get_state configuration's model id", async () => {
    const driver = new PiRpcDriver(new PiWire("rpc", worker("pi", "m") as never));
    const settlement = await driver.dispatch(request(), routeContext(driver.id, "pi --mode rpc", "tool", "m"));
    expect([settlement.value, settlement.observedModel]).toEqual(["cobalt", "m"]);
  });

  test("Copilot JSON: the session.start selected model; absent when the session reports none", async () => {
    const reporting = new CopilotDriver(new CopilotWire(worker("copilot", "m") as never));
    expect((await reporting.dispatch(request(), routeContext(reporting.id, "copilot -p --output-format json", "tool", "m"))).observedModel).toBe("m");
    const silent = new CopilotDriver(new CopilotWire(worker("copilot", undefined) as never));
    const settlement = await silent.dispatch(request(), routeContext(silent.id, "copilot -p --output-format json", "tool", "m"));
    expect([settlement.value, settlement.observedModel]).toEqual(["cobalt", undefined]);
  });

  test("Pi RPC: a configuration naming another model fails the attempt (setting-receipt-conflict)", async () => {
    const driver = new PiRpcDriver(new PiWire("rpc", worker("pi", "model-o-1") as never));
    expect((await driver.dispatch(request(), routeContext(driver.id, "pi --mode rpc", "tool", "m"))).failure?.code).toBe("setting-receipt-conflict");
  });
});

describe("the fake transport and the post-settlement rule", () => {
  test("the fake driver reports only its scripted transport model, never one read from the worker value", async () => {
    const scripted = await new FakeDriver({ defaultResponse: () => ({ kind: "value", value: { model: "model-o-1" }, observedModel: "model-a-1" }) }).dispatch(request());
    expect(scripted.observedModel).toBe("model-a-1");
    const silent = await new FakeDriver({ defaultResponse: () => ({ kind: "value", value: { observedModel: "model-a-1" } }) }).dispatch(request());
    expect(Object.hasOwn(silent, "observedModel")).toBe(false);
    const failed = await new FakeDriver({ defaultResponse: () => ({ kind: "failure", observedModel: "model-a-1" }) }).dispatch(request());
    expect(failed.observedModel).toBe("model-a-1");
  });

  test("a recording driver reporting a model of another family than the resolved one yields observed-family-mismatch", async () => {
    const resolver = createModelFamilyResolver({ models: { "model-a-1": "anthropic", "model-o-1": "openai" }, profiles: { producer: { model: "model-a-1" } } });
    const resolved = resolver.familyOfLabel("producer")!;
    const substituted = await new FakeDriver({ defaultResponse: () => ({ kind: "value", value: "ok", observedModel: "model-o-1" }) }).dispatch(request({ model: "model-a-1" }));
    expect(observeCrossModelReply(resolver, resolved, substituted.observedModel)).toMatchObject({ refusal: "observed-family-mismatch", stamp: { __observedFamily: "openai" } });
    const genuine = await new FakeDriver({ defaultResponse: () => ({ kind: "value", value: "ok", observedModel: "model-a-1" }) }).dispatch(request({ model: "model-a-1" }));
    expect(observeCrossModelReply(resolver, resolved, genuine.observedModel).refusal).toBeUndefined();
  });
});
