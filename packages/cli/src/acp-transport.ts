import { resultServerMount, confirmsResultReceipt } from "./acp-result-server.ts";
import { isDeepStrictEqual } from "node:util";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { Readable, Writable } from "node:stream";
import { createInterface } from "node:readline";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import {
  defaultOsBoundaryLauncher, OsBoundaryLauncher,
  type OutputSource, type AcpPromptReply, type AcpPromptHooks, type AcpPermissionRequest, type AcpConfigWant, type AcpConfigResult, type AcpResultMount, type AcpTransport, type DispatchRequest,
} from "@afw/workflow";


export class AcpError extends Error {
  constructor(readonly method: string, readonly kind: string, detail: string) {
    super(`${method}: ${kind} (${detail})`);
  }
}

/** The launch boundary owns process creation. A protocol probe can supply an isolated host. */
export interface AcpHost {
  process: Pick<ChildProcessWithoutNullStreams, "stdin" | "stdout" | "stderr"> & {
    on(event: "error", listener: (error: Error) => void): unknown;
  };
  close(): void;
}
export interface AcpPeer {
  readonly identity: NonNullable<AcpTransport["routeIdentity"]>;
  readonly executable: string;
  readonly args: readonly string[];
  readonly launcher?: OsBoundaryLauncher;
}

async function confinedHost(req: DispatchRequest, source: OutputSource, peer?: AcpPeer): Promise<AcpHost> {
  const launcher = peer?.launcher ?? defaultOsBoundaryLauncher();
  const child = await OsBoundaryLauncher.prototype.open.call(launcher, req, peer?.executable ?? "opencode", peer?.args ?? ["acp"], peer?.identity.peer ?? "opencode-acp", source);
  const stdout = Readable.from(child.stdout);
  const stdin = new Writable({
    write(chunk, _encoding, done) { child.stdin.write(chunk).then(() => done(), done); },
    final(done) { child.stdin.end().then(() => done(), done); },
  });
  const process = Object.assign(new EventEmitter(), { stdin, stdout, stderr: Readable.from([]) });
  stdout.on("error", error => process.emit("error", error));
  void child.exited.catch(error => stdout.destroy(error));
  return { process, close() { stdin.destroy(); stdout.destroy(); void child.cancel().catch(() => { }); } };
}

type RpcObject = Record<string, any>;

/** One outstanding ACP request at a time per child. Agent-to-client requests have a separate ID space. */
class Connection {
  private sequence = 0;
  private pending: undefined | { id: number; method: string; resolve(value: RpcObject): void; reject(error: Error): void };
  private ended?: Error;
  private readonly timer: ReturnType<typeof setTimeout>;
  sessionId = "";
  text = "";
  observedSession = "";
  lastResponseId = "";
  settingsConflict = false;
  /** The model the peer itself reported for the current turn (its last `config_option_update`), if any. */
  turnModel: string | undefined;
  readonly changes = new Set<string>();
  private readonly waiting = new Map<string, { id: string | number; params: RpcObject }>();
  private turn: { req: DispatchRequest; hooks: AcpPromptHooks | undefined } | undefined;
  readonly issued = new Map<string, RpcObject>();
  readonly completed = new Map<string, RpcObject>();

  constructor(private host: AcpHost, timeoutMs: number, private onClose: () => void) {
    this.timer = setTimeout(() => this.close(new AcpError(this.pending?.method ?? "session", "timeout", "dispatch deadline expired")), timeoutMs);
    const child = host.process;
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("line", line => {
      try { this.receive(JSON.parse(line)); }
      catch { this.close(new Error("Malformed OpenCode ACP message.")); }
    });
    lines.on("close", () => this.close(new Error("OpenCode ACP stdout closed.")));
    child.on("error", error => this.close(error));
    child.stdin.on("error", error => this.close(error));
    child.stderr.resume();
  }

  private receive(msg: RpcObject) {
    if (msg.jsonrpc !== "2.0") throw new Error("Invalid JSON-RPC version.");
    if (typeof msg.method === "string") {
      if (msg.id !== undefined) {
        if (msg.method === "session/request_permission") this.permission(msg.id, msg.params ?? {});
        else this.send({ id: msg.id, error: { code: -32601, message: "Unsupported client method." } });
      } else if (msg.method === "session/update" && this.pending?.method === "session/prompt") {
        const sessionId = msg.params?.sessionId;
        if (typeof sessionId !== "string" || !sessionId) throw new Error("Missing session identity.");
        if (!this.observedSession || sessionId !== this.sessionId) this.observedSession = sessionId;
        if (sessionId !== this.sessionId) return;
        const update = msg.params.update;
        if (update.sessionUpdate === "config_option_update" && this.turn) {
          const { req } = this.turn;
          // The peer's own report of the configuration answering this turn (review M3): the
          // model is FORWARDED with the terminal reply, so a contradictory model reaches the
          // driver's typed mismatch check; any other unconfirmed setting refuses the turn.
          const reported = option(update.configOptions, "model")?.currentValue;
          if (typeof reported === "string" && reported) this.turnModel = reported;
          if (option(update.configOptions, "effort")?.currentValue !== req.effort ||
              (typeof reported !== "string" || !reported)) this.settingsConflict = true;
        }
        if (update.toolCallId && update.status === "completed") {
          const initial = this.issued.get(update.toolCallId);
          if ((update.kind ?? initial?.kind) === "edit") {
            for (const location of update.locations ?? initial?.locations ?? []) {
              if (typeof location?.path === "string") this.changes.add(location.path);
            }
          }
        }
        for (const [key, item] of this.waiting) {
          if (item.params.toolCall?.toolCallId === update.toolCallId) {
            this.decide(key, item.id, { ...item.params, toolCall: { ...item.params.toolCall, ...update } });
          }
        }
        if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") this.text += update.content.text;
        if (typeof update.toolCallId === "string" && update.toolCallId) {
          if (update.sessionUpdate === "tool_call") this.issued.set(update.toolCallId, update);
          if (["tool_call", "tool_call_update"].includes(update.sessionUpdate) && update.status === "completed") {
            this.completed.set(update.toolCallId, update);
          }
        }
      }
      return;
    }
    const pending = this.pending;
    if (!pending || msg.id !== pending.id) throw new Error("Unmatched ACP response.");
    this.pending = undefined;
    this.lastResponseId = String(msg.id);
    if (msg.error) pending.reject(new AcpError(pending.method, msg.error.data?.errorName ?? String(msg.error.code), String(msg.error.message)));
    else if (msg.result && typeof msg.result === "object") pending.resolve(msg.result);
    else pending.reject(new Error("Missing ACP response result."));
  }

  private send(message: RpcObject) {
    if (!this.ended) this.host.process.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }

  beginTurn(req: DispatchRequest, hooks?: AcpPromptHooks) {
    this.turn = { req, hooks };
    this.text = ""; this.observedSession = ""; this.settingsConflict = false; this.turnModel = undefined;
    this.issued.clear(); this.completed.clear(); this.changes.clear();
  }

  endTurn() {
    for (const { id } of this.waiting.values()) this.replyPermission(id);
    this.waiting.clear();
    this.turn = undefined;
  }

  notifyCancel() { this.send({ method: "session/cancel", params: { sessionId: this.sessionId } }); }

  private replyPermission(id: string | number, optionId?: string) {
    const outcome = optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" };
    this.send({ id, result: { outcome } });
  }

  private permission(id: string | number, params: RpcObject) {
    const broker = this.turn?.hooks?.permissions;
    if (!broker || params.sessionId !== this.sessionId || this.pending?.method !== "session/prompt") {
      this.replyPermission(id); return;
    }
    const key = JSON.stringify(id);
    broker.open(key, () => { this.waiting.delete(key); this.replyPermission(id); });
    this.waiting.set(key, { id, params });
    this.decide(key, id, params);
  }

  private decide(key: string, id: string | number, params: RpcObject) {
    const broker = this.turn?.hooks?.permissions;
    if (!broker || !this.turn) return;
    const call = params.toolCall ?? {};
    const action = call.kind === "edit" ? "write" : call.kind === "read" ? "read" : call.kind === "fetch" ? "network" : undefined;
    // A pending edit/read may supply its location in a later tool_call_update.
    if ((action === "read" || action === "write") && !call.locations?.length && call.status !== "completed") return;
    const target = action === "network" ? call.rawInput?.url : call.locations?.length === 1 ? call.locations[0]?.path : undefined;
    const { req } = this.turn;
    const options: AcpPermissionRequest["options"] = (Array.isArray(params.options) ? params.options : [])
      .filter((o: RpcObject) => o && typeof o.optionId === "string" && o.optionId && o.kind === "allow_once" && action && typeof target === "string")
      .map((o: RpcObject) => ({
        optionId: o.optionId, kind: "allow-once", grant: {
          level: action === "write" ? "workspace-write" : "read-only", tools: { allow: [], deny: [] }, network: action === "network" ? req.grant.network : "off"
        }
      }));
    const decision = broker.resolve({ requestId: key, sessionId: params.sessionId, attempt: req, action: action ?? "tool", target: target ?? "", options });
    this.waiting.delete(key);
    this.replyPermission(id, decision.decision === "allow" ? decision.optionId : undefined);
  }

  call(method: string, params: RpcObject): Promise<RpcObject> {
    if (this.ended) return Promise.reject(this.ended);
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      if (this.pending) throw new Error("Concurrent requests on one ACP session.");
      this.pending = { id, method, resolve, reject };
      this.host.process.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  close(error = new Error("ACP session closed.")) {
    if (this.ended) return;
    this.endTurn();
    this.ended = error;
    clearTimeout(this.timer);
    this.pending?.reject(error);
    this.onClose();
    this.host.close();
  }
}

export interface AcpObservation {
  stage: "session/new" | "tools/list" | "session/prompt" | "receipt";
  sessionId: string;
  receiptPath?: string;
  toolCallId?: string;
}

function option(options: unknown, dimension: "model" | "effort"): RpcObject | undefined {
  if (!Array.isArray(options)) return;
  const names = dimension === "model" ? ["model"] : ["effort", "thinking", "reasoning", "reasoning_effort", "thought_level"];
  return options.find(o => o && (names.includes(o.id) || names.includes(o.category)));
}

/** The model ids a terminal `session/prompt` reply reports: its `model` and its `_meta.model` extension. */
function terminalModelsOf(terminal: RpcObject): string[] {
  const candidates = [terminal.model, terminal._meta && typeof terminal._meta === "object" ? terminal._meta.model : undefined];
  return candidates.filter((model): model is string => typeof model === "string" && model.trim() !== "");
}

/**
 * The provider's own output-token total of a completed ACP turn, where the protocol carries
 * one: the optional `usage` object of the v1 `session/prompt` result (its `outputTokens`, a
 * non-negative integer). A peer that omits `usage`, sends `null` or a malformed count reports
 * no provider total (undefined), never a guessed or zero one.
 */
export function acpTerminalOutputTokens(terminal: unknown): number | undefined {
  const usage = terminal !== null && typeof terminal === "object" ? (terminal as { usage?: unknown }).usage : undefined;
  if (usage === null || typeof usage !== "object" || Array.isArray(usage)) return undefined;
  const output = (usage as { outputTokens?: unknown }).outputTokens;
  return typeof output === "number" && Number.isSafeInteger(output) && output >= 0 ? output : undefined;
}

/**
 * The stdio reply of one prompt: the transport contract's reply plus the provider's own
 * output-token total when the peer reported one (`acpTerminalOutputTokens`), for the ACP
 * driver to record as the operation's provider usage.
 */
export type AcpStdioPromptReply = AcpPromptReply & { readonly providerOutputTokens?: number };

// The harness's advertised tools: ACP does not report the tools available to a session (no
// `session/new` field and no session update lists them; tool calls show only the tools a
// turn actually used), so this transport does NOT declare `reportsTools` — an empty listing
// would read as "the harness advertised no tools". `sessionNew`'s `reportedTools` stays empty.
export abstract class AcpStdioProtocol implements AcpTransport {
  readonly launch = "os-process" as const;
  readonly route: string;
  get routeIdentity() { return this.peer?.identity; }
  private sessions = new Map<string, { conn: Connection; config: unknown; descriptor: AcpResultMount | undefined }>();

  constructor(
    private receiptRoot: string,
    private observe?: (event: AcpObservation) => void,
    protected readonly peer?: AcpPeer,
  ) { this.route = peer?.identity.peer ?? "opencode-acp"; }

  protected abstract openHost(req: DispatchRequest, source: OutputSource): AcpHost | Promise<AcpHost>;

  async sessionNew(descriptor: AcpResultMount | undefined, req: DispatchRequest, source: OutputSource = descriptor ? "result-tool" : "text", signal?: AbortSignal) {
    const host = await this.openHost(req, source);
    const conn = new Connection(host, req.timeoutMs, () => {
      if (this.sessions.get(conn.sessionId)?.conn === conn) this.sessions.delete(conn.sessionId);
    });
    const abort = () => conn.close();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      signal?.throwIfAborted();
      const init = await conn.call("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "afw", version: "1" } });
      if (init.protocolVersion !== 1 || (descriptor && (!descriptor.endpoint || init.agentCapabilities?.mcpCapabilities?.http !== true))) {
        throw new AcpError("initialize", "unsupported-mcp-transport", "The peer cannot use the assigned worker endpoint.");
      }
      const mcpServers = descriptor ? [resultServerMount(descriptor)] : [];
      const response = await conn.call("session/new", { cwd: req.worktree.path, mcpServers });
      const sessionId = response.sessionId;
      if (typeof sessionId !== "string" || !sessionId || this.sessions.has(sessionId)) throw new Error("Invalid or duplicate ACP session ID.");
      conn.sessionId = sessionId;
      this.sessions.set(sessionId, { conn, config: response.configOptions, descriptor });
      this.observe?.({ stage: "session/new", sessionId });
      return { sessionId, reportedTools: [] };
    } catch (error) { conn.close(); throw error; }
    finally { signal?.removeEventListener("abort", abort); }
  }

  async setConfigOption(sessionId: string, want: AcpConfigWant): Promise<AcpConfigResult> {
    const session = this.sessions.get(sessionId);
    if (!session) return { applied: false, reason: "unknown session" };
    for (const dimension of ["model", "effort"] as const) {
      const current = option(session.config, dimension);
      if (current?.currentValue === want[dimension]) continue;
      const choices = Array.isArray(current?.options) ? current.options.flatMap((o: RpcObject) => o?.options ?? [o]) : [];
      if (!current || !choices.some((o: RpcObject) => o?.value === want[dimension])) return { applied: false, reason: "requested setting was not offered" };
      const response = await session.conn.call("session/set_config_option", { sessionId, configId: current.id, value: want[dimension] });
      session.config = response.configOptions;
    }
    // The ACTUAL confirmed values the peer reports (review M3), never the request echoed:
    // the driver compares them with the request and records the confirmed model.
    const model = option(session.config, "model")?.currentValue;
    const effort = option(session.config, "effort")?.currentValue;
    return typeof model === "string" && model && typeof effort === "string" && effort
      ? { applied: true, model, effort } : { applied: false, reason: "session did not confirm both settings" };
  }

  async toolsList(sessionId: string) {
    const descriptor = this.sessions.get(sessionId)?.descriptor;
    if (!descriptor?.wasListed()) return [];
    this.observe?.({ stage: "tools/list", sessionId });
    return [descriptor.name];
  }

  async cancel(sessionId: string) {
    const conn = this.sessions.get(sessionId)?.conn;
    conn?.notifyCancel();
    conn?.close();
  }
  closeSession(sessionId: string) { this.sessions.get(sessionId)?.conn.close(); }

  async prompt(sessionId: string, req: DispatchRequest, hooks?: AcpPromptHooks): Promise<AcpStdioPromptReply> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error("Unknown ACP session.");
    const { conn, descriptor } = session;
    if (descriptor && !descriptor.wasListed()) throw new Error("Missing authenticated discovery.");
    const text = descriptor ? req.prompt + "\nSubmit the answer once using " + descriptor.name +
      ". The envelope binding is " + JSON.stringify(descriptor.scope) + "." : req.prompt;
    const params = { sessionId, prompt: [{ type: "text", text }] };
    hooks?.inspect?.(params);
    conn.beginTurn(req, hooks);
    try {
      this.observe?.({ stage: "session/prompt", sessionId });
      const terminal = await conn.call("session/prompt", params);
      if (terminal.stopReason !== "end_turn" || conn.settingsConflict) throw new Error("Unconfirmed terminal turn.");
      // The JSON-RPC response belongs to exactly one prompt. Any session identity
      // on its notifications or terminal extension must also agree with that binding.
      if (terminal.sessionId !== undefined && (typeof terminal.sessionId !== "string" || !terminal.sessionId)) throw new Error("Invalid terminal session identity.");
      const observed = conn.observedSession && conn.observedSession !== sessionId ? conn.observedSession : terminal.sessionId ?? conn.observedSession ?? sessionId;
      // The model that answered (reviews M3, RB-R02): every model the peer itself reported for
      // THIS turn — its terminal reply (`model`, or the `_meta.model` extension) and its last
      // `config_option_update` — else the session's confirmed configuration. Any reported model
      // that contradicts the requested one is the one forwarded, so conflicting turn evidence
      // always reaches the driver's typed mismatch check; agreeing evidence is forwarded as is.
      const confirmed = option(session.config, "model")?.currentValue;
      const reported = [...terminalModelsOf(terminal), ...(conn.turnModel !== undefined ? [conn.turnModel] : [])];
      const answering = reported.find((model) => model !== req.model) ?? reported[0] ??
        (typeof confirmed === "string" && confirmed ? confirmed : undefined);
      // The provider's own total of THIS turn, only where the peer's terminal result carries it.
      const providerOutputTokens = acpTerminalOutputTokens(terminal);
      const identity = { sessionId: observed || sessionId, turnId: conn.lastResponseId, reportedChanges: [...conn.changes],
        ...(answering !== undefined ? { model: answering } : {}),
        ...(providerOutputTokens !== undefined ? { providerOutputTokens } : {}) };
      const accepted = descriptor?.accepted();
      if (!descriptor || !accepted) return { kind: "text", text: conn.text, ...identity };
      const matching = [...conn.completed].filter(([id, result]) => {
        const issued = conn.issued.get(id);
        const name = issued?.name ?? issued?.title;
        const metadata = result.rawOutput?.metadata;
        const direct = [descriptor.name, "afw_" + descriptor.name, "mcp__afw__" + descriptor.name].includes(name) &&
          isDeepStrictEqual(issued?.rawInput, accepted.envelope);
        const nested = name === "execute" && metadata?.toolCalls?.some((tool: RpcObject) =>
          tool.tool === "afw." + descriptor.name && tool.status === "completed" &&
          isDeepStrictEqual(tool.input, accepted.envelope));
        if ((!direct && !nested) || metadata?.error === true || metadata?.isError === true) return false;
        return result.content?.some((block: RpcObject) => {
          if (block.type !== "content" || block.content?.type !== "text") return false;
          return confirmsResultReceipt(block.content.text, accepted);
        });
      });
      if (matching.length !== 1) throw new Error("The receiver's receipt did not match one model-issued ACP call and terminal tool result.");
      const callId = matching[0]![0];
      const receiptPath = join(mkdtempSync(join(this.receiptRoot, "acp-")), "receipt.json");
      writeFileSync(receiptPath, JSON.stringify({ ...descriptor.scope, ...accepted.receipt, callId }) + "\n", { flag: "wx", mode: 0o600 });
      this.observe?.({ stage: "receipt", sessionId, receiptPath, toolCallId: callId });
      return { kind: "result-tool", envelope: accepted.envelope, ...identity };
    } finally { conn.endTurn(); }
  }
}

/** The shipping adapter delegates child creation to the established worker launcher. */
export class OpenCodeAcpTransport extends AcpStdioProtocol {
  protected openHost(req: DispatchRequest, source: OutputSource) { return confinedHost(req, source, this.peer); }
}

/**
 * A real ACP peer for any named ACP route (spec 3.2, 7.6): the child is created ONLY by
 * the established worker launcher (`open` admits exactly the issued descriptor, route
 * and executable), and the result tool reaches the model through the per-worker broker
 * endpoint the driver mounts it on (`resultServerMount`), never a per-session mount.
 */
export class ConfinedAcpTransport extends AcpStdioProtocol {
  constructor(receiptRoot: string, peer: AcpPeer, observe?: (event: AcpObservation) => void) {
    super(receiptRoot, observe, peer);
  }
  protected openHost(req: DispatchRequest, source: OutputSource) { return confinedHost(req, source, this.peer); }
}

/** One configured named ACP peer: its route identity, executable name and argv. */
export interface NamedAcpPeer {
  readonly identity: NonNullable<AcpTransport["routeIdentity"]>;
  readonly executable: string;
  readonly args: readonly string[];
}

/** The two shipped primary ACP routes (spec 3.2): `opencode acp` and `hermes acp`. */
export const PRIMARY_ACP_PEERS: Readonly<Record<"opencode" | "hermes", NamedAcpPeer>> = Object.freeze({
  opencode: { identity: { peer: "opencode-acp", credentialSource: "provider keys or supported subscription", billingPrincipal: "provider account" },
    executable: "opencode", args: ["acp"] },
  hermes: { identity: { peer: "hermes-acp", credentialSource: "provider keys", billingPrincipal: "provider account" },
    executable: "hermes", args: ["acp"] },
});

/**
 * The generic client's named peers (spec 3.2), keyed by the shipped peer route names
 * (`ACP_GENERIC_PEER_ROUTES`, matching the pin keys of `ACP_PEER_HARNESS`): the T1
 * harnesses' ACP fallbacks and the Cursor agent (a covered peer with no dedicated driver).
 */
export const FALLBACK_ACP_PEERS: Readonly<Record<"claude-agent-acp" | "codex-acp" | "agy-acp" | "copilot-acp" | "cursor-agent-acp", NamedAcpPeer>> = Object.freeze({
  "claude-agent-acp": { identity: { peer: "claude-agent-acp", credentialSource: "own login or API key", billingPrincipal: "harness account" },
    executable: "claude-agent-acp", args: [] },
  "codex-acp": { identity: { peer: "codex-acp", credentialSource: "own login or API key", billingPrincipal: "harness account" },
    executable: "codex-acp", args: [] },
  "agy-acp": { identity: { peer: "agy-acp", credentialSource: "API key or eligible Enterprise login", billingPrincipal: "harness account" },
    executable: "agy", args: ["acp"] },
  "copilot-acp": { identity: { peer: "copilot-acp", credentialSource: "Copilot subscription", billingPrincipal: "subscription account" },
    executable: "copilot", args: ["--acp"] },
  "cursor-agent-acp": { identity: { peer: "cursor-agent-acp", credentialSource: "own login or API key", billingPrincipal: "harness account" },
    executable: "cursor-agent", args: ["acp"] },
});

/**
 * Build the real ACP peers for every named ACP route, all opening through the SAME
 * trusted launcher the supervisor establishes workers with (the daemon's `acpPeers`
 * option). `generic` names the generic client's peer (a T1 harness's ACP fallback such
 * as `claude-agent-acp`, or any other ACP agent); absent, the generic client keeps its
 * honest per-peer prerequisites (`route.acp-generic.<peer>.peer`). Trusted composition only.
 */
export function buildAcpPeers(options: {
  readonly launcher: OsBoundaryLauncher;
  readonly receiptRoot: string;
  readonly generic?: NamedAcpPeer | keyof typeof FALLBACK_ACP_PEERS;
  readonly observe?: (event: AcpObservation) => void;
}): { readonly opencode: AcpTransport; readonly hermes: AcpTransport; readonly "acp-generic"?: AcpTransport } {
  const peer = (named: NamedAcpPeer) => new ConfinedAcpTransport(options.receiptRoot,
    { identity: { ...named.identity }, executable: named.executable, args: [...named.args], launcher: options.launcher }, options.observe);
  return {
    opencode: peer(PRIMARY_ACP_PEERS.opencode),
    hermes: peer(PRIMARY_ACP_PEERS.hermes),
    ...(options.generic ? { "acp-generic": peer(typeof options.generic === "string" ? FALLBACK_ACP_PEERS[options.generic] : options.generic) } : {}),
  };
}
