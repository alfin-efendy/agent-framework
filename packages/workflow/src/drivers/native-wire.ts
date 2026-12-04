import { defaultOsBoundaryLauncher, OsBoundaryLauncher, type ConfinedProcess } from "../boundary/os-launcher.ts";
import type { ConfinementApplier } from "../execution-boundary.ts";
import type { OperationLookup } from "../contracts/backend-handle.ts";
import type { TransportLookupResult } from "./wire-record.ts";
import type { DispatchRequest } from "./types.ts";
import type { AgyAuth } from "./agy-cli.ts";
import { buildCodexArgs, type CodexMode } from "./codex-exec.ts";
import { NativeWireError, object, portableSchema, type ConfirmedTurn, type Frame, type NativeHooks, type NativeReply } from "./native-driver.ts";

type Launcher = Pick<OsBoundaryLauncher, "open" | "stage">;
const encoder = new TextEncoder();

function frame(text: string): Frame {
  try {
    const parsed = object(JSON.parse(text));
    if (parsed) return parsed;
  } catch { /* Framing errors expose no peer bytes. */ }
  throw new NativeWireError();
}

async function* frames(child: ConfinedProcess): AsyncGenerator<Frame> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let partial = "";
  for await (const bytes of child.stdout) {
    try { partial += decoder.decode(bytes, { stream: true }); } catch { throw new NativeWireError(); }
    let next: number;
    while ((next = partial.indexOf("\n")) >= 0) {
      const line = partial.slice(0, next);
      partial = partial.slice(next + 1);
      if (line.trim()) yield frame(line);
    }
  }
  try { partial += decoder.decode(); } catch { throw new NativeWireError(); }
  if (partial.trim()) yield frame(partial);
}

export { frames as readWorkerFrames };

async function useChild<T>(child: ConfinedProcess, signal: AbortSignal | undefined, consume: () => Promise<T>): Promise<T> {
  let cancelling: Promise<void> | undefined;
  const cancel = () => { cancelling ??= child.cancel().catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    if (signal?.aborted) throw new NativeWireError("operation-cancelled");
    return await consume();
  } catch (err) {
    cancel();
    throw err;
  } finally {
    signal?.removeEventListener("abort", cancel);
    await cancelling;
  }
}

class OneShotWire {
  readonly launch = "os-process" as const;
  protected readonly launcher: Launcher;

  constructor(protected readonly command: string, launcher: Launcher, readonly mode: string) {
    this.launcher = launcher;
  }

  commandName() { return this.command; }
  protected input(req: DispatchRequest): string { return req.prompt; }

  async run(args: readonly string[], req: DispatchRequest, hooks?: NativeHooks): Promise<NativeReply> {
    const input = this.input(req);
    hooks?.inspect([args, input]);
    const child = await this.launcher.open(req, this.command, args, this.mode, req.schema === undefined ? "text" : "native");
    return useChild(child, hooks?.signal, async () => {
      if (!hooks) throw new NativeWireError("dispatch-context-required");
      const read = async () => { for await (const value of frames(child)) hooks.onFrame(value); };
      const send = async () => {
        await child.stdin.write(encoder.encode(input));
        // The arguments reached the child at launch and the input is written: the request left.
        hooks.delivered?.([args, input]);
        await child.stdin.end();
      };
      const [, , code] = await Promise.all([read(), send(), child.exited]);
      return { stdout: "", code };
    });
  }
}

export class ClaudeStreamProtocol extends OneShotWire {
  constructor(command: string, launcher: Launcher) {
    super(command, launcher, "stream-json");
  }
}

export class AgyStreamProtocol extends OneShotWire {
  readonly auth?: AgyAuth;
  constructor(options: { launcher: Launcher; auth?: AgyAuth }) {
    super("agy", options.launcher, "stream-json");
    if (options.auth !== undefined) this.auth = options.auth;
  }
  protected override input(req: DispatchRequest): string {
    return JSON.stringify({ event: "user", message: { content: req.prompt } }) + "\n";
  }
}

/** One initialized stdio connection. Requests and notifications share its JSONL reader. */
class AppSession {
  private readonly incoming: AsyncGenerator<Frame>;
  private sequence = 0;
  constructor(private readonly child: ConfinedProcess, private readonly inspect?: (payload: unknown) => void,
    private readonly delivered?: (payload: unknown) => void) { this.incoming = frames(child); }

  private async send(value: Frame): Promise<void> {
    const line = JSON.stringify(value) + "\n";
    this.inspect?.([value, line]);
    await this.child.stdin.write(encoder.encode(line));
    this.delivered?.([value, line]);
  }

  async next(): Promise<Frame> {
    const event = await this.incoming.next();
    if (event.done) throw new NativeWireError();
    return event.value;
  }

  async call(method: string, params: Frame, observe?: (message: Frame) => void): Promise<Frame> {
    const id = ++this.sequence;
    await this.send({ id, method, params });
    for (;;) {
      const message = await this.next();
      if (message.id === id && message.method === undefined) {
        const result = object(message.result);
        if (!result || message.error !== undefined) throw new NativeWireError();
        return result;
      }
      if (message.id !== undefined || typeof message.method !== "string") throw new NativeWireError();
      observe?.(message);
    }
  }

  async initialize(): Promise<void> {
    await this.call("initialize", { clientInfo: { name: "afw", title: "Agent Framework", version: "0.0.0" }, capabilities: {} });
    await this.send({ method: "initialized" });
  }
}

export interface CodexReconnect {
  readonly request: DispatchRequest;
  readonly threadId: string;
  readonly turnId: string;
}

interface CodexOptions {
  mode?: CodexMode;
  resumeThread?: (req: DispatchRequest) => Promise<string | undefined>;
  /** Resolve the recorded assignment and a fresh confined connection to its persisted thread. */
  reconnect?: (lookup: OperationLookup) => Promise<CodexReconnect | undefined>;
}
export class CodexProtocol extends OneShotWire {
  declare readonly mode: CodexMode;
  constructor(private readonly options: CodexOptions & { launcher: Launcher }) {
    super("codex", options.launcher, options.mode ?? "exec");
  }

  async stageSchema(req: DispatchRequest, contents: string) {
    return this.launcher.stage(req, "output-schema.json", contents);
  }

  override async run(args: readonly string[], req: DispatchRequest, hooks?: NativeHooks): Promise<NativeReply> {
    if (this.mode !== "exec") throw new NativeWireError("setting-unsupported");
    return super.run(args, req, hooks);
  }

  async withThread(args: readonly string[], req: DispatchRequest, hooks: NativeHooks, use: ConfirmedTurn): Promise<NativeReply> {
    const schema = req.schema === undefined ? undefined : portableSchema(req);
    const resume = await this.options.resumeThread?.(req);
    const child = await this.launcher.open(req, this.command, args, this.mode, req.schema === undefined ? "text" : "native");
    return useChild(child, hooks.signal, async () => {
      const rpc = new AppSession(child, hooks.inspect, hooks.delivered);
      await rpc.initialize();
      const settings = { model: req.model, cwd: req.worktree.path, config: { model_reasoning_effort: req.effort } };
      const checkpointThread = (id: unknown) => {
        if (typeof id !== "string" || !id.trim() || resume && id !== resume) throw new NativeWireError();
        hooks.onFrame({ type: "thread.started", thread_id: id });
      };
      const thread = await rpc.call(resume ? "thread/resume" : "thread/start", { ...settings, ...(resume ? { threadId: resume } : {}) },
        message => { if (message.method === "thread/started") checkpointThread(object(object(message.params)?.thread)?.id); });
      const threadId = object(thread.thread)?.id;
      checkpointThread(threadId);
      const confirmed = { model: thread.model, effort: thread.reasoningEffort };
      return use(confirmed, async () => {
        let turnId: string | undefined;
        let done = false;
        const accept = (id: unknown) => {
          if (typeof id !== "string" || !id.trim() || turnId && turnId !== id) throw new NativeWireError();
          if (!turnId) {
            turnId = id;
            hooks.onFrame({ type: "turn.started", turn_id: id, thread_id: threadId });
          }
        };
        const observe = (message: Frame) => {
          if (message.id !== undefined) throw new NativeWireError();
          const params = object(message.params);
          if (message.method === "model/rerouted") {
            if (!params || params.threadId !== threadId || params.turnId !== turnId) throw new NativeWireError();
            if (params.toModel !== req.model) throw new NativeWireError("setting-receipt-conflict");
          }
          if (message.method === "thread/settings/updated") {
            const settings = object(params?.threadSettings);
            if (!settings || params?.threadId !== threadId) throw new NativeWireError();
            if (settings.model !== req.model || settings.effort !== req.effort) throw new NativeWireError("setting-receipt-conflict");
          }
          if (message.method === "turn/started" || message.method === "turn/completed" || message.method === "item/completed") {
            if (!params || params.threadId !== threadId) throw new NativeWireError();
            const turn = object(params.turn);
            if (message.method === "turn/started") return accept(turn?.id);
            if (!turnId || done) throw new NativeWireError();
            if (message.method === "turn/completed") {
              if (turn?.id !== turnId || turn.status !== "completed") throw new NativeWireError();
              done = true;
              hooks.onFrame({ type: "turn.completed" });
            } else {
              const item = object(params.item);
              if (params.turnId !== turnId || !item) throw new NativeWireError();
              if (item.type === "agentMessage") hooks.onFrame({ type: "item.completed", item: { ...item, type: "agent_message" } });
              if (item.type === "fileChange" && item.status === "completed") {
                hooks.onFrame({ type: "item.completed", item: { ...item, type: "file_change" } });
              }
            }
          }
        };
        const ack = await rpc.call("turn/start", {
          threadId, model: req.model, effort: req.effort, input: [{ type: "text", text: req.prompt }],
          ...(schema === undefined ? {} : { outputSchema: schema }),
        }, observe);
        accept(object(ack.turn)?.id);
        while (!done) observe(await rpc.next());
        await child.stdin.end();
        return { stdout: "", code: await child.exited, accepted: { model: String(confirmed.model), effort: String(confirmed.effort) } };
      });
    });
  }

  async lookup(query: OperationLookup): Promise<TransportLookupResult> {
    if (this.mode !== "app-server" || !this.options.reconnect) return { status: "ambiguous" };
    const original = await this.options.reconnect(query);
    if (!original) return { status: "missing" };
    const { request, threadId, turnId } = original;
    const threads = query.handles.filter(h => h.kind === "thread");
    const turns = query.handles.filter(h => h.kind === "turn");
    if (request.runId !== query.runId || request.opId !== query.opId || request.attemptId !== query.attemptId ||
        query.handles.length !== 2 || threads.length !== 1 || turns.length !== 1 ||
        threads[0]?.value !== threadId || threads[0].field !== "thread.id" || threads[0].wireMethod !== "codex app-server" ||
        threads[0].lookup !== "thread/read" || turns[0]?.value !== turnId || turns[0].field !== "turn.id" ||
        turns[0].wireMethod !== "turn/start" || turns[0].lookup !== "thread/read") {
      return { status: "ambiguous" };
    }
    // The reconnect is a launch of the same app-server route: the route's own argv (with its confined setting, if any).
    const child = await this.launcher.open(request, this.command, buildCodexArgs(request, "app-server"), this.mode, request.schema === undefined ? "text" : "native");
    try {
      return await useChild(child, AbortSignal.timeout(request.timeoutMs), async () => {
        const rpc = new AppSession(child);
        await rpc.initialize();
        const read = await rpc.call("thread/read", { threadId, includeTurns: true });
        await child.stdin.end();
        const thread = object(read.thread);
        // The lookup ran on this fresh connection; the thread it reported there is the reattached session.
        if (await child.exited !== 0 || thread?.id !== threadId || !Array.isArray(thread.turns)) return { status: "ambiguous", freshConnection: true };
        const matches = thread.turns.filter((turn: unknown) => object(turn)?.id === turnId);
        if (!matches.length) return { status: "missing", freshConnection: true, reattachedSession: threadId };
        const status = object(matches[0])?.status;
        if (matches.length !== 1 || !["inProgress","completed","failed","interrupted"].includes(String(status))) {
          return { status: "ambiguous", freshConnection: true, reattachedSession: threadId };
        }
        return { status:"unique", acceptanceId:turnId, state:status === "inProgress" ? "pending" : "settled", freshConnection: true, reattachedSession: threadId };
      });
    } catch (err) {
      if (err instanceof NativeWireError) return { status: "ambiguous" };
      throw err;
    }
  }
}

/** Invoke the launcher's own assignment checks even when the caller supplies a subclass. */
function ownedLauncher(launcher = defaultOsBoundaryLauncher()): Launcher {
  if (!(launcher instanceof OsBoundaryLauncher)) throw new Error("Native dispatch requires an OS boundary launcher.");
  return {
    open: OsBoundaryLauncher.prototype.open.bind(launcher),
    stage: OsBoundaryLauncher.prototype.stage.bind(launcher),
  };
}

export class RealClaudeTransport extends ClaudeStreamProtocol {
  constructor(command = "claude", options: { launcher?: OsBoundaryLauncher; applier?: ConfinementApplier } = {}) {
    super(command, ownedLauncher(options.launcher));
  }
}

export class RealAgyTransport extends AgyStreamProtocol {
  constructor(options: { launcher?: OsBoundaryLauncher; auth?: AgyAuth } = {}) {
    super({ ...options, launcher: ownedLauncher(options.launcher) });
  }
}

export class RealCodexTransport extends CodexProtocol {
  constructor(options: CodexOptions & { launcher?: OsBoundaryLauncher } = {}) {
    super({ ...options, launcher: ownedLauncher(options.launcher) });
  }
}
