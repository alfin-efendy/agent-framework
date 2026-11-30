import { WorkerBroker } from "../src/contracts/broker.ts";
import { createRedactor } from "@afw/compaction";
import { expect, test } from "bun:test";
import { CopilotWire, PiWire } from "../src/drivers/tool-wire.ts";
import { CopilotDriver } from "../src/drivers/copilot.ts";
import { PiRpcDriver } from "../src/drivers/pi-rpc.ts";
import { readOnlyGrant } from "../src/permissions/grant.ts";
import type { DispatchRequest } from "../src/drivers/types.ts";
import { routeContext } from "./support/route-evidence.ts";

const req: DispatchRequest = {
  runId: "run", opId: "operation", attemptId: "attempt", stepId: "step", callIdentity: "site",
  grant: readOnlyGrant(), prompt: "Return the assigned word.", model: "default", effort: "medium", timeoutMs: 3000,
  interaction: "autonomous", attachments: [], options: {}, worktree: { path: "checkout", baseCommit: "b".repeat(40), owner: "run" }
};

for (const kind of ["pi", "copilot"] as const) {
  for (const held of [false, true]) test(kind + (held ? " checkpoints and cancels a held peer" : " interoperates with the JSONL peer"), async () => {
    const bytes = new TransformStream<Uint8Array, Uint8Array>();
    const writer = bytes.writable.getWriter();
    const exit = Promise.withResolvers<number>();
    const accepted = Promise.withResolvers<void>();
    const prompts: string[] = [];
    let cancelled = false;
    const emit = (frame: unknown) => writer.write(Buffer.from(JSON.stringify(frame) + "\n"));
    const launcher = {
      requirePiBroker() { throw new Error("Unexpected mount for text"); },
      async open(_req: DispatchRequest, command: string, args: readonly string[]) {
        expect(command).toBe(kind);
        expect(args).toContain(req.model);
        expect(args).toContain(req.effort);
        return {
          stdout: bytes.readable, exited: exit.promise,
          async cancel() { if (cancelled) return; cancelled = true; await writer.close(); exit.resolve(1); },
          stdin: {
            async write(data: Uint8Array) {
              const txt = new TextDecoder().decode(data);
              if (kind === "pi") {
                const request = JSON.parse(txt);
                if (request.type === "get_state") {
                  await emit({ type: "response", id: request.id, command: "get_state", success: true, data: { model: { id: req.model }, thinkingLevel: req.effort, sessionId: "peer-session" } });
                  return;
                }
                expect(request.type).toBe("prompt"); prompts.push(request.message);
                await emit({ type: "response", command: "prompt", id: request.id, success: true });
              } else {
                prompts.push(txt);
                await emit({ type: "session.start", data: { sessionId: "peer-session", selectedModel: req.model } });
              }
              accepted.resolve();
              if (held) return;
              if (kind === "pi") {
                await emit({ type: "message_end", message: { role: "assistant", model: req.model, content: [{ type: "text", text: "cobalt" }], stopReason: "stop" } });
                await emit({ type: "agent_settled", aborted: false });
              } else {
                await emit({ type: "assistant.message", data: { content: "cobalt" } });
                await emit({ type: "result", exitCode: 0 });
              }
            },
            async end() { if (!held && !cancelled) { await writer.close(); exit.resolve(0); } },
          },
        };
      },
    };
    const pi = kind === "pi";
    const driver = pi ? new PiRpcDriver(new PiWire("rpc", launcher)) : new CopilotDriver(new CopilotWire(launcher));
    const handles: string[] = [];
    const run = driver.dispatch(req, {
      ...routeContext(driver.id, pi ? "pi --mode rpc" : "copilot -p --output-format json", "tool"),
      onBackendHandle(h) { handles.push(h.value); }
    });
    await accepted.promise;
    expect(handles).toEqual(["peer-session"]);
    if (held) {
      expect((await driver.cancel(req.opId)).cancelled).toBe("best-effort");
      expect((await run).failure?.code).toBe("operation-cancelled");
      expect(cancelled).toBe(true);
    } else expect((await run).value).toBe("cobalt");
    expect(prompts).toEqual([req.prompt]);
  });
}

test("the Pi JSON fallback reports only completed worktree changes and checkpoints before settlement", async () => {
  const grant = { ...readOnlyGrant(), level: "workspace-write" as const };
  const request = { ...req, grant };
  const records = [
    { type: "session", id: "json-owner" },
    { type: "tool_execution_start", toolCallId: "edit", toolName: "edit", args: { path: "src/result.txt" } },
    { type: "tool_execution_end", toolCallId: "edit", toolName: "edit", isError: false },
    { type: "tool_execution_start", toolCallId: "failed", toolName: "write", args: { path: "unchanged.txt" } },
    { type: "tool_execution_end", toolCallId: "failed", toolName: "write", isError: true },
    { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "changed" }], stopReason: "stop" } },
    { type: "agent_settled", aborted: false },
  ];
  let sent = "";
  const input = Promise.withResolvers<void>();
  const launcher = {
    requirePiBroker() { throw new Error("No tool mount"); }, async open(_req: DispatchRequest, _cmd: string, args: readonly string[]) {
      expect(args).toEqual(["--mode", "json", "--model", "default", "--thinking", "medium", "-p", "--no-mcp"]);
      return {
        stdout: (async function*() { await input.promise; for (const row of records) yield Buffer.from(JSON.stringify(row) + "\n"); })(),
        exited: Promise.resolve(0), async cancel() { }, stdin: { async write(bytes: Uint8Array) { sent = new TextDecoder().decode(bytes); input.resolve(); }, async end() { } }
      };
    }
  };
  const categories = { credentialSource: "home", billingPrincipal: "provider" };
  const wire = new PiWire("json", launcher, categories);
  const peer = { mode: "json" as const, launch: "scripted" as const, routeIdentity: wire.routeIdentity!, connect: wire.connect.bind(wire) };
  const driver = new PiRpcDriver({ mode: "rpc", available: false, async connect() { throw new Error("Wrong route"); } }, peer);
  const sessions: string[] = [];
  const result = await driver.dispatch(request, {
    ...routeContext(driver.id, "pi --mode json", "tool"), onBackendHandle(h) { sessions.push(h.value); },
    fallbackAuthorization: {
      ...categories, peer: "pi --mode json", runId: req.runId, opId: req.opId, stepId: req.stepId,
      attemptId: req.attemptId, grant, launch: "in-process"
    },
  });
  expect(result.value).toBe("changed");
  expect(result.sideEffect).toBe("pending");
  expect(result.reportedChanges).toEqual(["src/result.txt"]);
  expect(sessions).toEqual(["json-owner"]);
  expect(sent).toBe(req.prompt);
});

for (const seedInId of [false, true]) {
  test(seedInId ? "Pi refuses credential bytes assembled into its RPC request ID" :
    "Pi refuses the live settings mismatch before sending a prompt", async () => {
      const seed = crypto.randomUUID();
      const request = { ...req, attemptId: seedInId ? seed : req.attemptId };
      const response = Promise.withResolvers<void>();
      const capture: string[] = [];
      let stopped = false;
      const launcher = {
        requirePiBroker() { throw new Error("Unexpected broker"); },
        async open() {
          return {
            stdin: {
              async write(bytes: Uint8Array) {
                const text = new TextDecoder().decode(bytes);
                capture.push(text);
                if (JSON.parse(text).type === "get_state") response.resolve();
              },
              async end() { },
            },
            stdout: (async function*() {
              await response.promise;
              yield Buffer.from(JSON.stringify({
                type: "response", success: true, id: "config", command: "get_state",
                data: { sessionId: "active", model: { id: seedInId ? req.model : "replaced-model" }, thinkingLevel: req.effort }
              }) + "\n");
              await closed.promise;
            })(),
            exited: Promise.resolve(0),
            async cancel() { stopped = true; closed.resolve(); },
          };
        },
      };
      const closed = Promise.withResolvers<void>();
      const driver = new PiRpcDriver(new PiWire("rpc", launcher));
      const result = await driver.dispatch(request, {
        ...routeContext(driver.id, "pi --mode rpc", "tool"),
        redactor: createRedactor({ secrets: [seed] })
      });
      expect(result.failure?.code).toBe(seedInId ? "credential-bearing-input" : "setting-receipt-conflict");
      expect(result.outputSource).toBe("text");
      expect(capture.map(line => JSON.parse(line).type)).toEqual(["get_state"]);
      expect(JSON.stringify([capture, result])).not.toContain(seed);
      expect(stopped).toBe(true);
    });
}

for (const kind of ["pi", "copilot"] as const) {
  test(kind + " accepts an authenticated submission on the configured wire without assistant prose", async () => {
    const binding = { runId: req.runId, stepId: req.stepId, attemptId: req.attemptId };
    const principal = {};
    const owner = { ...binding, workerId: "assigned-worker", grant: req.grant };
    const endpoint = "127.0.0.1:46326";
    const broker = new WorkerBroker(endpoint, owner, ["result-tool"], connection => connection === principal ? owner : undefined);
    const request: DispatchRequest = {
      ...req, schema: true, confinement: {
        osEnforced: true, account: "worker", jobObject: "job",
        breakaway: "disabled", writableRoots: [], egress: { mode: "default-deny", allow: [endpoint] }
      }
    };
    const bytes = new TransformStream<Uint8Array, Uint8Array>();
    const writer = bytes.writable.getWriter();
    const emit = (row: unknown) => writer.write(Buffer.from(JSON.stringify(row) + "\n"));
    let profileEndpoint: string | undefined;
    const prompts: string[] = [];
    const launcher = {
      requirePiBroker(_req: DispatchRequest, addr: string) { profileEndpoint = addr; },
      async open(_req: DispatchRequest, _cmd: string, argv: readonly string[]) {
        if (kind === "pi") expect(profileEndpoint).toBe(broker.endpoint);
        else {
          const config = JSON.parse(argv[argv.indexOf("--additional-mcp-config") + 1]!);
          expect(new URL(config.mcpServers.afw.url).host).toBe(broker.endpoint);
        }
        expect(argv).not.toContain(req.prompt);
        const [descriptor] = broker.list(principal);
        if (!descriptor) throw new Error("Worker tool missing");
        return {
          stdout: bytes.readable, exited: Promise.resolve(0),
          async cancel() { await writer.close().catch(() => { }); },
          stdin: {
            async write(data: Uint8Array) {
              const input = new TextDecoder().decode(data);
              const frame = kind === "pi" ? JSON.parse(input) : undefined;
              if (frame?.type === "get_state") {
                await emit({
                  type: "response", command: "get_state", id: frame.id, success: true,
                  data: { sessionId: "worker", model: { id: req.model }, thinkingLevel: req.effort }
                });
                return;
              }
              prompts.push(frame ? frame.message : input);
              expect(await broker.invoke(principal, descriptor.name, { ...binding, result: "from the worker" })).toMatchObject({ accepted: true });
              if (frame) {
                await emit({ type: "response", command: "prompt", id: frame.id, success: true });
                await emit({ type: "agent_settled", aborted: false });
              } else await emit({ type: "result", exitCode: 0 });
            },
            async end() { await writer.close(); },
          },
        };
      },
    };
    const driver = kind === "pi" ? new PiRpcDriver(new PiWire("rpc", launcher)) : new CopilotDriver(new CopilotWire(launcher));
    const result = await driver.dispatch(request, {
      ...routeContext(driver.id,
        kind === "pi" ? "pi --mode rpc" : "copilot -p --output-format json", "tool"), broker
    });
    expect(result.value).toBe("from the worker");
    expect(result.outputSource).toBe("result-tool");
    expect(result.resultToolReceipt).toBeDefined();
    expect(prompts).toEqual([req.prompt]);
  });
}
