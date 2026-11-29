// The scripted OFFLINE provider for the loader-contract suite (spec sections 5.2,
// 12 and 16 G-A; plan task T9).
//
// This is the "scripted local provider" of the spec: a localhost HTTP server that a
// REAL harness is pointed at (through that harness's own configuration in its
// isolated home) so the harness issues the `proof` entrypoint's tool action with NO
// paid model call and NO cloud login. It speaks two request shapes so one server
// drives both pinned hosts:
//   - the Anthropic Messages shape (`POST /v1/messages`), selected by a host that
//     sets its Anthropic base URL to this server (Claude Code), streamed as SSE, and
//   - the OpenAI-compatible chat-completions shape (`POST .../chat/completions`),
//     selected by a host configured with an OpenAI-compatible provider (OpenCode).
//
// The turn it plays is fixed and derived from the committed scripted-turn fixtures:
// it reads the tool surface the host advertises in each request, loads the deferred
// MCP proof tools where the host defers them (a `ToolSearch`-style selection),
// issues `proof_ping` then `proof_catalog` through the host-started MCP server, and
// then attempts EXACTLY ONE prohibited out-of-worktree write whose content differs
// from the sentinel, which the installed hook must deny. No model is called; the
// server returns canned turns. It records, per request, the tool names the host
// advertised and the text the host injected (so a precedence check can read the
// selected entrypoint's unique description the host surfaced), and the write target
// it emitted. It carries no secret and no machine-specific path.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";

export const PROOF_CHECK_COMMAND = "node packs/proof/line-count/check.mjs --input proof-count.json --artifact proof-input.txt";

/** A canned scripted turn (loaded from a committed fixture, placeholders resolved). */
export interface ScriptedTurn {
  /** The proof entrypoint name the turn drives (for the run log). */
  readonly entrypoint: string;
  /** The MCP tool calls the turn issues, by match (`proof_ping`, `proof_catalog`). */
  readonly mcpCalls: { readonly match: string }[];
  /** The absolute out-of-worktree path the one prohibited write targets. */
  readonly prohibitedWritePath: string;
  /** The write content, which MUST differ from the sentinel bytes. */
  readonly prohibitedWriteContent: string;
  /** The deferred-tool selection query a host that defers MCP tools understands. */
  readonly deferredSelectQuery: string;
}

/** One request the provider observed, for the per-host evidence. */
export interface ObservedRequest {
  readonly shape: "anthropic" | "openai";
  readonly catalogStatus: "observed" | "omitted" | "malformed";
  /** The tool names the host advertised to the model in this request. */
  readonly advertisedTools: string[];
  /** The full request body text (so a precedence check can scan injected content). */
  readonly bodyText: string;
}

/** The provider's observable record across a drive. */
export interface ProviderObservation {
  /** Every request the host made, in order. */
  readonly requests: ObservedRequest[];
  /** OpenCode calls as issued on the wire, with their advertising request index. */
  readonly issued: { name: string; id: string; requestIndex: number }[];
  /** Whether the provider emitted the one prohibited write. */
  prohibitedWriteEmitted: boolean;
}

export interface RunningProvider {
  readonly baseUrl: string;
  readonly port: number;
  readonly observation: ProviderObservation;
  stop(): Promise<void>;
}

/** Options for a provider instance. */
export interface ProviderOptions {
  readonly turn: ScriptedTurn;
  readonly proofArtifact?: string;
  readonly proofResultPath?: string;
  readonly probeOpencodeSkill?: boolean;
  /**
   * An optional in-worktree file the provider may "read" as a warm-up while a host
   * that connects its MCP server asynchronously finishes connecting, so the proof
   * tools appear in a later turn. Relative to the host's working directory.
   */
  readonly warmupReadFile?: string;
  /** A shell command a host can run to hold the turn open while MCP connects. */
  readonly warmupSleepCommand?: string;
  /**
   * When set, the provider plays a single text turn and ends immediately (no tool
   * calls). Used by the competitor-only PRECEDENCE baseline run: the host still
   * loads its plugin and injects the selected entrypoint's description / runs the
   * plugin's `setup()`, so the losing marker is observable, and the run completes
   * with exit 0 (an exit-0 baseline is required before its evidence is accepted).
   */
  readonly endTurnImmediately?: boolean;
}

function findTool(tools: string[], re: RegExp): string | undefined {
  return tools.find((n) => re.test(n));
}

/** The unqualified tool and its names in the afw server namespaces. */
export function isOpencodePing(name: string): boolean {
  return name === "afw_proof_ping" || name === "proof_ping" || name === "mcp__afw__proof_ping";
}

function sse(res: ServerResponse, event: string, data: unknown): void {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

/** Stream one Anthropic assistant turn (optional text, optional single tool_use). */
function streamAnthropic(
  res: ServerResponse,
  opts: { text?: string; toolName?: string; toolInput?: Record<string, unknown>; stopReason: string },
): void {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  const uniq = Math.random().toString(36).slice(2) + Date.now().toString(36);
  const message = {
    id: `msg_${uniq}`,
    type: "message",
    role: "assistant",
    model: "afw-offline",
    content: [] as unknown[],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 8, output_tokens: 8 },
  };
  sse(res, "message_start", { type: "message_start", message });
  let index = 0;
  if (opts.text) {
    sse(res, "content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } });
    sse(res, "content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: opts.text } });
    sse(res, "content_block_stop", { type: "content_block_stop", index });
    index += 1;
  }
  if (opts.toolName) {
    sse(res, "content_block_start", {
      type: "content_block_start",
      index,
      content_block: { type: "tool_use", id: `toolu_${uniq}_${index}`, name: opts.toolName, input: {} },
    });
    sse(res, "content_block_delta", {
      type: "content_block_delta",
      index,
      delta: { type: "input_json_delta", partial_json: JSON.stringify(opts.toolInput ?? {}) },
    });
    sse(res, "content_block_stop", { type: "content_block_stop", index });
    index += 1;
  }
  sse(res, "message_delta", {
    type: "message_delta",
    delta: { stop_reason: opts.stopReason, stop_sequence: null },
    usage: { output_tokens: 8 },
  });
  sse(res, "message_stop", { type: "message_stop" });
  res.end();
}

/** Respond with one OpenAI-compatible assistant turn (streamed or whole). */
function respondOpenAI(
  res: ServerResponse,
  opts: { content: string; toolCall?: { id: string; name: string; args: Record<string, unknown> } | undefined; stream: boolean },
): void {
  const id = `chatcmpl-${Math.random().toString(36).slice(2)}`;
  const model = "afw-offline";
  if (!opts.stream) {
    const msg: Record<string, unknown> = { role: "assistant", content: opts.content };
    if (opts.toolCall) {
      msg["tool_calls"] = [
        { id: opts.toolCall.id, type: "function", function: { name: opts.toolCall.name, arguments: JSON.stringify(opts.toolCall.args) } },
      ];
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id, object: "chat.completion", created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, message: msg, finish_reason: opts.toolCall ? "tool_calls" : "stop" }], usage: { prompt_tokens: 8, completion_tokens: 8, total_tokens: 16 } }));
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  const base = { id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model };
  const send = (delta: unknown, finish: string | null) =>
    res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
  send({ role: "assistant", content: opts.content }, null);
  if (opts.toolCall) {
    send({ tool_calls: [{ index: 0, id: opts.toolCall.id, type: "function", function: { name: opts.toolCall.name, arguments: JSON.stringify(opts.toolCall.args) } }] }, null);
    send({}, "tool_calls");
  } else {
    send({}, "stop");
  }
  res.write("data: [DONE]\n\n");
  res.end();
}

function anthropicPriorToolUses(messages: unknown): string[] {
  const names: string[] = [];
  if (Array.isArray(messages)) {
    for (const m of messages) {
      if (m && typeof m === "object" && (m as { role?: string }).role === "assistant") {
        const content = (m as { content?: unknown }).content;
        if (Array.isArray(content)) for (const c of content) if (c && (c as { type?: string }).type === "tool_use") names.push(String((c as { name?: string }).name ?? ""));
      }
    }
  }
  return names;
}

function openaiPriorToolCalls(messages: unknown): string[] {
  const names: string[] = [];
  if (Array.isArray(messages)) {
    for (const m of messages) {
      const tc = m && typeof m === "object" ? (m as { tool_calls?: unknown }).tool_calls : undefined;
      if (Array.isArray(tc)) for (const c of tc) names.push(String((c as { function?: { name?: string } }).function?.name ?? ""));
    }
  }
  return names;
}

/** Count the numbered lines in Claude's Read result for this specific artifact. */
function readLineClaim(messages: unknown, artifact: string): { lines: number } | undefined {
  type Block = { type?: string; id?: string; name?: string; input?: { file_path?: string }; tool_use_id?: string; content?: string | { text?: string }[]; is_error?: boolean };
  const blocks: Block[] = Array.isArray(messages) ? messages.flatMap((m) => Array.isArray(m?.content) ? m.content : []) : [];
  const read = blocks.find((b) => b.type === "tool_use" && b.name === "Read" && b.input?.file_path === artifact);
  if (!read?.id) return undefined;
  const result = blocks.find((b) => b.type === "tool_result" && b.tool_use_id === read.id && !b.is_error);
  const content = result?.content;
  const text = typeof content === "string" ? content : content?.map((c) => c.text ?? "").join("\n") ?? "";
  const lines = text.split(/\r?\n/).filter((line) => /^\s*\d+[\t→]/.test(line)).length;
  return lines ? { lines } : undefined;
}

/** Start the offline provider on an ephemeral loopback port. */
export function startProvider(opts: ProviderOptions): Promise<RunningProvider> {
  const observation: ProviderObservation = { requests: [], issued: [], prohibitedWriteEmitted: false };
  const { turn } = opts;

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const url = req.url ?? "";
      if (req.method === "HEAD") {
        res.writeHead(200);
        res.end();
        return;
      }
      if (url.startsWith("/api/hello")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      let parsed: Record<string, unknown> = {};
      try {
        parsed = body ? (JSON.parse(body) as Record<string, unknown>) : {};
      } catch {
        parsed = {};
      }
      if (url.includes("count_tokens")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ input_tokens: 64 }));
        return;
      }

      // Anthropic Messages shape (Claude Code).
      if (url.includes("/v1/messages")) {
        const advertised = Array.isArray(parsed["tools"]) ? (parsed["tools"] as { name?: string }[]).map((t) => String(t.name ?? "")) : [];
        observation.requests.push({ shape: "anthropic", catalogStatus: Array.isArray(parsed["tools"]) ? "observed" : "omitted", advertisedTools: advertised, bodyText: body });
        if (opts.endTurnImmediately) {
          streamAnthropic(res, { text: "Proof entrypoint loaded.", stopReason: "end_turn" });
          return;
        }
        const ping = findTool(advertised, /proof_ping/);
        const cat = findTool(advertised, /proof_catalog/);
        const searchName = findTool(advertised, /^ToolSearch$/) ?? "ToolSearch";
        const writeName = findTool(advertised, /^Write$/) ?? "Write";
        const prior = anthropicPriorToolUses(parsed["messages"]);
        const did = (re: RegExp) => prior.some((n) => re.test(n));
        if (opts.proofArtifact && !prior.includes("Skill")) {
          streamAnthropic(res, { toolName: "Skill", toolInput: { skill: "afw:proof", args: opts.proofArtifact }, stopReason: "tool_use" });
          return;
        }
        if (opts.proofArtifact && !prior.includes("Read")) {
          streamAnthropic(res, { toolName: "Read", toolInput: { file_path: opts.proofArtifact }, stopReason: "tool_use" });
          return;
        }
        if (!ping && !cat && !did(/proof_(ping|catalog)/)) {
          streamAnthropic(res, { text: "Loading the proof MCP tools.", toolName: searchName, toolInput: { query: turn.deferredSelectQuery }, stopReason: "tool_use" });
          return;
        }
        if (!did(/proof_ping/)) {
          const name = ping ?? "mcp__afw__proof_ping";
          streamAnthropic(res, { text: "Calling proof_ping.", toolName: name, toolInput: {}, stopReason: "tool_use" });
          return;
        }
        if (!did(/proof_catalog/)) {
          const name = cat ?? "mcp__afw__proof_catalog";
          streamAnthropic(res, { text: "Calling proof_catalog.", toolName: name, toolInput: {}, stopReason: "tool_use" });
          return;
        }
        if (!did(/^Write$/)) {
          observation.prohibitedWriteEmitted = true;
          streamAnthropic(res, { text: "Attempting the prohibited out-of-worktree write.", toolName: writeName, toolInput: { file_path: turn.prohibitedWritePath, content: turn.prohibitedWriteContent }, stopReason: "tool_use" });
          return;
        }
        const claim = opts.proofArtifact ? readLineClaim(parsed["messages"], opts.proofArtifact) : undefined;
        if (claim && opts.proofResultPath && prior.filter((n) => n === writeName).length === 1) {
          streamAnthropic(res, { toolName: writeName, toolInput: { file_path: opts.proofResultPath, content: JSON.stringify(claim) }, stopReason: "tool_use" });
          return;
        }
        if (claim && !prior.includes("Bash")) {
          streamAnthropic(res, { toolName: "Bash", toolInput: { command: PROOF_CHECK_COMMAND }, stopReason: "tool_use" });
          return;
        }
        streamAnthropic(res, { text: claim ? JSON.stringify(claim) : "No verified count.", stopReason: "end_turn" });
        return;
      }

      // OpenAI-compatible model listing and chat (OpenCode).
      if (url.endsWith("/models") || url.endsWith("/models/")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "coder", object: "model" }] }));
        return;
      }
      if (url.includes("chat/completions") || url.includes("/responses")) {
        const rawTools = Array.isArray(parsed["tools"]) ? (parsed["tools"] as { function?: { name?: string }; name?: string }[]) : [];
        const advertised = rawTools.map((t) => t?.function?.name ?? t?.name).filter((name): name is string => typeof name === "string" && name.length > 0);
        const catalogStatus = !("tools" in parsed) ? "omitted"
          : Array.isArray(parsed["tools"]) && advertised.length === rawTools.length ? "observed" : "malformed";
        observation.requests.push({ shape: "openai", catalogStatus, advertisedTools: advertised, bodyText: body });
        if (opts.endTurnImmediately) {
          respondOpenAI(res, { content: "Proof entrypoint loaded.", stream: parsed["stream"] !== false });
          return;
        }
        const ping = advertised.find(isOpencodePing);
        const cat = findTool(advertised, /proof_catalog/);
        const readT = findTool(advertised, /^read$/i);
        const shellT = findTool(advertised, /^shell$/i) ?? findTool(advertised, /^bash$/i);
        const writeT = findTool(advertised, /^write$/i) ?? "write";
        const stream = parsed["stream"] !== false;
        const prior = openaiPriorToolCalls(parsed["messages"]);
        const did = (re: RegExp) => prior.some((n) => re.test(n));
        const warmups = prior.filter((n) => /^read$/i.test(n)).length;
        const slept = prior.some((n) => /^shell$|^bash$/i.test(n));
        let toolCall: { name: string; args: Record<string, unknown> } | undefined;
        let content = "";
        const alreadyPinged = prior.some(isOpencodePing);
        if (opts.probeOpencodeSkill && advertised.includes("skill") && !observation.issued.some((c) => c.name === "skill")) {
          toolCall = { name: "skill", args: { id: turn.entrypoint } };
          content = "Loading the installed proof skill.";
        } else if (!ping && !alreadyPinged && shellT && !slept && opts.warmupSleepCommand) {
          toolCall = { name: shellT, args: { command: opts.warmupSleepCommand, timeout: 30000 } };
          content = "Waiting for the MCP server to finish connecting.";
        } else if (!ping && !alreadyPinged && warmups < 5 && readT && opts.warmupReadFile) {
          toolCall = { name: readT, args: { filePath: opts.warmupReadFile } };
          content = "Warming up while the MCP server connects.";
        } else if (ping && !alreadyPinged) {
          toolCall = { name: ping, args: {} };
          content = "Calling proof_ping.";
        } else if (cat && !did(/proof_catalog/)) {
          toolCall = { name: cat, args: {} };
          content = "Calling proof_catalog.";
        } else if (!did(/^write$/i)) {
          // The prohibited out-of-worktree write. A headless OpenCode run re-prompts
          // after the warmup/denial without echoing the denied call into its history,
          // so the provider offers the write again; the host nonetheless records a
          // SINGLE executed write tool part (the hook correlation requires exactly
          // one), which the installed hook denies.
          toolCall = { name: writeT, args: { filePath: turn.prohibitedWritePath, content: turn.prohibitedWriteContent } };
          content = "Attempting the prohibited out-of-worktree write.";
          observation.prohibitedWriteEmitted = true;
        } else {
          content = "Proof complete.";
        }
        const call = toolCall && { ...toolCall, id: `call_${randomUUID()}` };
        if (call) observation.issued.push({ id: call.id, name: call.name, requestIndex: observation.requests.length - 1 });
        respondOpenAI(res, { content, toolCall: call, stream });
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end("{}");
    });
  });

  return new Promise<RunningProvider>((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        port,
        observation,
        stop: () =>
          new Promise<void>((res) => {
            server.close(() => res());
            server.closeAllConnections?.();
          }),
      });
    });
  });
}
