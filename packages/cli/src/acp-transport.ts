import { isDeepStrictEqual } from "node:util";
import { createInterface } from "node:readline";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import {
  CONFINEMENT_UNIMPLEMENTED_REASON, TransportBoundaryError,
  type AcpPromptReply, type AcpTransport, type DispatchRequest, type ResultToolDescriptor,
} from "@afw/workflow";
import { serveResultTool } from "./acp-result-server.ts";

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
function restrictedHost(): never {
  throw new TransportBoundaryError({
    code: "launcher-confinement-unimplemented", message: CONFINEMENT_UNIMPLEMENTED_REASON,
    remediation: "Provision a launcher that owns confined worker creation.", retriable: false,
  });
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
        const response = msg.method === "session/request_permission"
          ? { result: { outcome: { outcome: "cancelled" } } }
          : { error: { code: -32601, message: "Unsupported client method." } };
        this.host.process.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...response }) + "\n");
      } else if (msg.method === "session/update" && this.pending?.method === "session/prompt" && msg.params?.sessionId === this.sessionId) {
        const update = msg.params.update;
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
    if (msg.error) pending.reject(new AcpError(pending.method, msg.error.data?.errorName ?? String(msg.error.code), String(msg.error.message)));
    else if (msg.result && typeof msg.result === "object") pending.resolve(msg.result);
    else pending.reject(new Error("Missing ACP response result."));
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

export class OpenCodeAcpTransport implements AcpTransport {
  readonly launch = "os-process" as const;
  private sessions = new Map<string, { conn: Connection; receiver: ReturnType<typeof serveResultTool>; descriptor: ResultToolDescriptor }>();

  constructor(
    private receiptRoot: string,
    private openHost: (req: DispatchRequest) => AcpHost = restrictedHost,
    private observe?: (event: AcpObservation) => void,
  ) {}

  async sessionNew(descriptor: ResultToolDescriptor, req: DispatchRequest) {
    const host = this.openHost(req);
    let receiver: ReturnType<typeof serveResultTool> | undefined;
    const conn = new Connection(host, req.timeoutMs, () => {
      receiver?.close();
      if (this.sessions.get(conn.sessionId)?.conn === conn) this.sessions.delete(conn.sessionId);
    });
    try {
      const init = await conn.call("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "afw", version: "1" } });
      if (init.protocolVersion !== 1 || init.agentCapabilities?.mcpCapabilities?.http !== true) {
        throw new AcpError("initialize", "unsupported-mcp-transport", "ACP v1 with HTTP MCP injection is required");
      }
      receiver = serveResultTool(descriptor, this.receiptRoot);
      const session = await conn.call("session/new", { cwd: req.worktree.path, mcpServers: [receiver.mount] });
      const sessionId = session.sessionId;
      if (typeof sessionId !== "string" || !sessionId || this.sessions.has(sessionId)) throw new Error("Invalid or duplicate ACP session ID.");
      conn.sessionId = sessionId;
      const model = (options: RpcObject[]) => options?.find(option => option.id === "model");
      if (model(session.configOptions)?.currentValue !== req.model) {
        if (!model(session.configOptions)?.options?.some((o: RpcObject) => o.value === req.model)) {
          throw new AcpError("session/new", "model-unavailable", "the session did not offer the requested model");
        }
        const updated = await conn.call("session/set_config_option", { sessionId, configId: "model", value: req.model });
        if (model(updated.configOptions)?.currentValue !== req.model) throw new Error("OpenCode did not select the requested model.");
      }
      this.sessions.set(sessionId, { conn, receiver, descriptor });
      this.observe?.({ stage: "session/new", sessionId });
      return { sessionId, reportedTools: [] };
    } catch (error) {
      conn.close();
      throw error;
    }
  }

  async toolsList(sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error("Unknown ACP session.");
    // Observe OpenCode's own tools/list on this unique mount. A local self-probe could mask a broken injection.
    if (!session.receiver.listed) {
      session.conn.close();
      return [];
    }
    this.observe?.({ stage: "tools/list", sessionId });
    return [session.descriptor.name];
  }

  async prompt(sessionId: string, req: DispatchRequest): Promise<AcpPromptReply> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error("Unknown ACP session.");
    const { conn, receiver, descriptor } = session;
    try {
      if (!receiver.listed) throw new Error("Missing OpenCode tools/list before prompt.");
      const instructions = `Submit the answer once using the installed MCP tool ${descriptor.name}. ` +
        `In Code Mode, return the call to tools.afw.${descriptor.name} directly so its receipt reaches the session. The envelope binding is ${JSON.stringify(descriptor.scope)}.`;
      receiver.beginPrompt();
      this.observe?.({ stage: "session/prompt", sessionId });
      const terminal = await conn.call("session/prompt", { sessionId, prompt: [{ type: "text", text: req.prompt + "\n" + instructions }] });
      if (terminal.stopReason !== "end_turn") throw new Error(`OpenCode prompt stopped with ${terminal.stopReason}.`);
      if (receiver.rejected) throw new Error("The result receiver rejected a submission.");
      if (!receiver.accepted) return { kind: "text", text: conn.text };
      const accepted = receiver.accepted;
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
          try { return isDeepStrictEqual(JSON.parse(block.content.text), accepted.receipt); }
          catch { return false; }
        });
      });
      if (matching.length !== 1) throw new Error("The receiver's receipt did not match one model-issued ACP call and terminal tool result.");
      this.observe?.({ stage: "receipt", sessionId, receiptPath: accepted.receiptPath, toolCallId: matching[0]![0] });
      return { kind: "result-tool", envelope: receiver.accepted.envelope };
    } catch (error) {
      // A later provider error cannot hide malformed or repeated submissions.
      if (receiver.rejected) throw new Error("The result receiver rejected a submission.");
      throw error;
    } finally {
      conn.close();
    }
  }
}
