import * as path from "node:path";
import { defaultOsBoundaryLauncher, type ConfinedProcess, OsBoundaryLauncher } from "../boundary/os-launcher.ts";
import { readWorkerFrames } from "./native-wire.ts";
import { NativeWireError, object, type Frame } from "./native-driver.ts";
import { deliveryFailure } from "./dispatch-policy.ts";
import { withConfinedArgv } from "./confined-settings.ts";
import type { DispatchRequest, DriverContext } from "./types.ts";
import type { ResultToolDescriptor } from "../structured/result-tool.ts";
import { piRouteMode, type PiMode } from "./pi-rpc.ts";
import { COPILOT_ROUTES } from "./copilot.ts";
import type { WorkerToolConnection } from "./tool-process.ts";

type Launch = Pick<OsBoundaryLauncher, "open" | "requirePiBroker">;
type Mode = PiMode | "copilot";

function checkSettings(model: unknown, effort: unknown, req: DispatchRequest) {
  if ((model !== undefined && model !== req.model) || (effort !== undefined && effort !== req.effort)) {
    throw new NativeWireError("setting-receipt-conflict");
  }
}

/** Keep reading while discovery, durable checkpointing and the pending turn are in progress. */
async function connection(child: ConfinedProcess, mode: Mode, req: DispatchRequest, ctx: DriverContext,
  signal: AbortSignal): Promise<WorkerToolConnection> {
  const configured = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<void>();
  const encoder = new TextEncoder();
  let session: string | undefined;
  let text: string | undefined;
  // The model the worker transport itself reported (session start, configuration
  // state or turn message metadata); the first report wins.
  let model: string | undefined;
  const observe = (value: unknown) => { if (model === undefined && typeof value === "string" && value) model = value; };
  let terminal = false;
  let sent = false;
  let promptAccepted = false;
  let exited = false;
  let cancelling: Promise<void> | undefined;
  const writes = new Map<string, string>();
  const changes = new Set<string>();
  const cancel = () => { cancelling ??= child.cancel(); void cancelling.catch(() => { }); };
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  const send = (frame: Frame) => {
    const payload = JSON.stringify(frame) + "\n";
    if (deliveryFailure(req, ctx, payload)) throw new NativeWireError("credential-bearing-input");
    return child.stdin.write(encoder.encode(payload));
  };

  function checkpoint(id: unknown, wireMethod: string, field: string) {
    if (typeof id !== "string" || !id.trim() || (session && session !== id)) throw new Error("Invalid worker session");
    if (ctx.redactor?.admitArgs(id).kind !== "admitted") throw new Error("Invalid worker session");
    if (!session) ctx.onBackendHandle?.({ kind: "session", value: id, wireMethod, field, lookup: "unavailable" });
    session = id;
  }

  const read = async () => {
    for await (const frame of readWorkerFrames(child)) {
      const data = object(frame.data);
      const tool = mode === "copilot" ? data : frame;
      if (tool && typeof tool.toolCallId === "string") {
        const start = frame.type === "tool_execution_start" || frame.type === "tool.execution_start";
        const args = object(tool.args ?? tool.arguments);
        const target = args?.path ?? args?.file_path;
        if (start && ["write", "edit", "create"].includes(String(tool.toolName)) && typeof target === "string") {
          const relative = path.relative(req.worktree.path, path.resolve(req.worktree.path, target));
          if (relative && !path.isAbsolute(relative) && relative.split(path.sep)[0] !== ".." &&
            ctx.redactor?.admitArgs(relative).kind === "admitted") writes.set(tool.toolCallId, relative.split(path.sep).join("/"));
        }
        if (frame.type === "tool_execution_end" || frame.type === "tool.execution_complete") {
          const file = writes.get(tool.toolCallId);
          if (file && (mode === "copilot" ? tool.success === true : tool.isError === false)) changes.add(file);
          writes.delete(tool.toolCallId);
        }
      }
      if (mode === "copilot") {
        if (frame.type === "session.start") {
          checkpoint(data?.sessionId, "session.start", "data.sessionId");
          observe(data?.selectedModel);
          checkSettings(data?.selectedModel, data?.reasoningEffort, req);
        }
        if (frame.type === "session.error") throw new Error("Worker turn failed");
        if (frame.type === "assistant.message") {
          observe(data?.model);
          checkSettings(data?.model, undefined, req);
          if (!sent || terminal || typeof data?.content !== "string") throw new Error("Invalid assistant message");
          text = data.content;
        }
        if (frame.type === "result") {
          if (!sent || terminal || frame.exitCode !== 0) throw new Error("Worker turn failed");
          terminal = true;
        }
        continue;
      }
      if (frame.type === "session" && mode === "json") checkpoint(frame.id, "pi --mode json", "id");
      if (frame.type === "response") {
        if (frame.success !== true) throw new Error("Worker request failed");
        if (frame.command === "get_state" && frame.id === "config") {
          checkpoint(data?.sessionId, "get_state", "data.sessionId");
          const stateModel = object(data?.model)?.id;
          observe(stateModel);
          if (stateModel !== req.model || data?.thinkingLevel !== req.effort) throw new NativeWireError("setting-receipt-conflict");
          configured.resolve();
        } else if (frame.command === "prompt" && frame.id === req.attemptId && sent) promptAccepted = true;
      }
      if (frame.type === "message_end") {
        const msg = object(frame.message);
        if (msg?.role !== "assistant") continue;
        if (!sent || terminal || msg.stopReason === "error" || msg.stopReason === "aborted" || !Array.isArray(msg.content)) {
          throw new Error("Worker turn failed");
        }
        observe(msg.model);
        checkSettings(msg.model, undefined, req);
        text = msg.content.map(object).filter(x => x?.type === "text").map(x => {
          if (typeof x?.text !== "string") throw new Error("Invalid assistant content");
          return x.text;
        }).join("");
      }
      if (frame.type === "agent_settled") {
        if (!sent || frame.aborted !== false || terminal || (mode === "rpc" && !promptAccepted)) throw new Error("Worker turn failed");
        terminal = true;
        settled.resolve();
      }
    }
    if (!terminal) throw new Error("Missing terminal output");
  };
  const reading = read();
  // Wake either pending negotiation on premature EOF or failure.
  void reading.catch(() => { cancel(); });
  const close = async () => {
    signal.removeEventListener("abort", cancel);
    if (!exited) cancel();
    await cancelling;
  };
  try {
    if (mode === "rpc") {
      await send({ id: "config", type: "get_state" });
      await Promise.race([configured.promise, reading]);
    }
    return {
      discover: async mount => await Promise.race([mount.waitListed?.(signal) ?? false, reading.then(() => false)]),
      async prompt() {
        signal.throwIfAborted();
        sent = true;
        if (mode === "rpc") {
          await send({ id: req.attemptId, type: "prompt", message: req.prompt });
          await Promise.race([settled.promise, reading]);
        } else await child.stdin.write(encoder.encode(req.prompt));
        await child.stdin.end();
        const [code] = await Promise.all([child.exited, reading]);
        exited = true;
        if (code !== 0 || !terminal || (req.schema === undefined && text === undefined)) throw new Error("Incomplete worker turn");
        return {
          text: text ?? "", ...(session ? { sessionId: session } : {}), ...(changes.size ? { reportedChanges: [...changes] } : {}),
          ...(model !== undefined ? { model } : {}),
        };
      },
      close,
    };
  } catch (err) { await close(); throw err; }
}

export class PiWire {
  readonly launch = "os-process" as const;
  readonly routeIdentity;
  constructor(readonly mode: PiMode = "rpc", private readonly launcher: Launch = defaultOsBoundaryLauncher(),
    categories?: { credentialSource: string; billingPrincipal: string }) {
    this.routeIdentity = categories ? { peer: piRouteMode(mode), ...categories } : undefined;
  }

  async connect(args: readonly string[], descriptor: ResultToolDescriptor | undefined, req: DispatchRequest,
    ctx: DriverContext, signal: AbortSignal) {
    if (descriptor?.endpoint) this.launcher.requirePiBroker(req, descriptor.endpoint);
    // A confined launch also carries the route's tabled setting, after every argument of its own (`confined-settings.ts`).
    const argv = withConfinedArgv({ launch: piRouteMode(this.mode), executable: "pi" },
      [...args, ...(this.mode === "json" ? ["-p"] : []), ...(descriptor ? [] : ["--no-mcp"])], req);
    if (deliveryFailure(req, ctx, argv)) throw new NativeWireError("credential-bearing-input");
    return connection(await this.launcher.open(req, "pi", argv, piRouteMode(this.mode), descriptor ? "result-tool" : "text"), this.mode, req, ctx, signal);
  }
}

export class CopilotWire {
  readonly launch = "os-process" as const;
  constructor(private readonly launcher: Pick<OsBoundaryLauncher, "open"> = defaultOsBoundaryLauncher()) { }

  async connect(args: readonly string[], descriptor: ResultToolDescriptor | undefined, req: DispatchRequest,
    ctx: DriverContext, signal: AbortSignal) {
    // Pipe the prompt only after this worker has listed its assigned MCP endpoint.
    const own = [...args.slice(2)];
    if (descriptor) {
      if (!descriptor.endpoint || descriptor.endpoint !== req.confinement?.egress.allow[0]) throw new Error("Unassigned worker endpoint");
      own.push("--additional-mcp-config", JSON.stringify({
        mcpServers: {
          afw: {
            type: "http",
            url: "http://" + descriptor.endpoint + "/", tools: [descriptor.name], disableToolCache: true, deferTools: "never"
          }
        }
      }));
    }
    // A confined launch also carries the route's tabled setting, after every argument of its own (`confined-settings.ts`).
    const mode = COPILOT_ROUTES[0]!.mode;
    const argv = withConfinedArgv({ launch: mode, executable: "copilot" }, own, req);
    if (deliveryFailure(req, ctx, argv)) throw new NativeWireError("credential-bearing-input");
    return connection(await this.launcher.open(req, "copilot", argv, mode, descriptor ? "result-tool" : "text"), "copilot", req, ctx, signal);
  }
}

export class RealPiTransport extends PiWire {
  constructor(mode: PiMode = "rpc", launcher = defaultOsBoundaryLauncher(), categories?: { credentialSource: string; billingPrincipal: string }) {
    super(mode, {
      open: OsBoundaryLauncher.prototype.open.bind(launcher),
      requirePiBroker: OsBoundaryLauncher.prototype.requirePiBroker.bind(launcher)
    }, categories);
  }
}

export class RealCopilotTransport extends CopilotWire {
  constructor(launcher = defaultOsBoundaryLauncher()) { super({ open: OsBoundaryLauncher.prototype.open.bind(launcher) }); }
}
