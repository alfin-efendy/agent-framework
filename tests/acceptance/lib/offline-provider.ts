// A local, scripted OFFLINE model provider for driving the REAL Claude Code host
// without a paid model call or a cloud login (spec sections 9.7, 16; plan task
// T11).
//
// The real `claude` binary is pointed at this loopback endpoint through its own
// provider-endpoint environment contract (the `*_BASE_URL` / `*_API_KEY` keys the
// host reads). The server speaks the host's model-provider HTTP surface (the
// streaming Messages wire) and replays a FIXED, author-controlled sequence of
// assistant turns: plain text, one or more tool calls, or a schema-shaped JSON
// payload for a native structured-output run. No model is invoked, no real network
// is reached (it binds to 127.0.0.1 on an ephemeral port), and no credential is
// used — the API key is a non-secret offline placeholder.
//
// This lets the acceptance suite drive the real host end to end (load the plugin,
// connect the installed MCP server, select a token, deliver the header, attempt a
// prohibited out-of-worktree write the installed hook denies) deterministically,
// so the live loader-contract facts (G-A) and the native structured-output rung
// (G-B) run live on any host where the real binary is present — never a fake pass.

import { createServer, type Server as HttpServer } from "node:http";

/** A non-secret offline placeholder key: no real credential is ever used. */
export const OFFLINE_PROVIDER_KEY = "afw-offline-provider-no-real-credential";

/** One scripted assistant turn the provider replays, in order, per model call. */
export type ScriptedTurn =
  | { readonly kind: "text"; readonly text: string }
  | {
      /** Issue one or more tool calls; the agent loop runs them and calls back. */
      readonly kind: "tool";
      readonly text?: string;
      readonly toolUses: readonly { readonly id: string; readonly name: string; readonly input: unknown }[];
    }
  | {
      /** A final JSON payload (for a `--json-schema` native structured-output run). */
      readonly kind: "json";
      readonly value: unknown;
    };

/** One recorded request the host made to the provider. */
export interface ProviderCall {
  /** 1-based call index. */
  readonly index: number;
  /** The number of messages in the request body. */
  readonly messages: number;
  /** The tool names advertised to the provider in this request. */
  readonly toolNames: string[];
  /** Whether the final message carried a tool_result (the host called back). */
  readonly sawToolResult: boolean;
}

/** A running scripted offline provider. */
export interface OfflineProvider {
  /** The loopback base URL the host's provider endpoint is pointed at. */
  readonly baseUrl: string;
  /** The ephemeral loopback port. */
  readonly port: number;
  /** The recorded provider calls, in order. */
  readonly calls: ProviderCall[];
  /** Stop the endpoint and release the port. */
  close(): Promise<void>;
}

/** Build the streaming body for a text / tool turn (the host's streaming wire). */
function streamTurn(turn: ScriptedTurn): string {
  const events: Record<string, unknown>[] = [
    {
      type: "message_start",
      message: {
        id: "afw-offline-msg",
        type: "message",
        role: "assistant",
        model: "afw-offline",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
  ];
  let index = 0;
  const pushText = (text: string): void => {
    events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
    events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text } });
    events.push({ type: "content_block_stop", index });
    index += 1;
  };

  let stopReason = "end_turn";
  if (turn.kind === "text") {
    pushText(turn.text);
  } else if (turn.kind === "json") {
    // A native structured-output run: under `--json-schema` the host adds a
    // `StructuredOutput` tool the agent CALLS to return its answer; the host
    // validates the call's input against the schema and surfaces it as the
    // terminal `structured_output`. So the turn emits that tool call.
    events.push({
      type: "content_block_start",
      index,
      content_block: { type: "tool_use", id: "afw-structured-output", name: "StructuredOutput", input: {} },
    });
    events.push({
      type: "content_block_delta",
      index,
      delta: { type: "input_json_delta", partial_json: JSON.stringify(turn.value ?? null) },
    });
    events.push({ type: "content_block_stop", index });
    index += 1;
    stopReason = "tool_use";
  } else {
    if (turn.text) pushText(turn.text);
    for (const tu of turn.toolUses) {
      events.push({
        type: "content_block_start",
        index,
        content_block: { type: "tool_use", id: tu.id, name: tu.name, input: {} },
      });
      events.push({
        type: "content_block_delta",
        index,
        delta: { type: "input_json_delta", partial_json: JSON.stringify(tu.input ?? {}) },
      });
      events.push({ type: "content_block_stop", index });
      index += 1;
    }
    stopReason = "tool_use";
  }

  events.push({ type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 1 } });
  events.push({ type: "message_stop" });
  return events.map((e) => `event: ${e["type"]}\ndata: ${JSON.stringify(e)}\n\n`).join("");
}

/**
 * Start the scripted offline provider. `turns` is replayed in order: the Nth model
 * call (POST to the Messages wire) returns `turns[N-1]`, clamped to a final
 * `end_turn` text turn once the script is exhausted, so the agent loop always
 * terminates. The server records each call for wire assertions.
 */
export function startOfflineProvider(turns: readonly ScriptedTurn[]): Promise<OfflineProvider> {
  const calls: ProviderCall[] = [];
  const terminal: ScriptedTurn = { kind: "text", text: "afw-offline-turns-exhausted" };

  const server: HttpServer = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const url = req.url ?? "";
      if (url.includes("count_tokens")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ input_tokens: 1 }));
        return;
      }
      if (!url.includes("/v1/messages")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      let parsed: { messages?: unknown[]; tools?: { name?: string }[] } = {};
      try {
        parsed = JSON.parse(body) as typeof parsed;
      } catch {
        parsed = {};
      }
      const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
      const lastStr = JSON.stringify(messages[messages.length - 1] ?? {});
      const index = calls.length + 1;
      calls.push({
        index,
        messages: messages.length,
        toolNames: Array.isArray(parsed.tools) ? parsed.tools.map((t) => String(t?.name ?? "")) : [],
        sawToolResult: lastStr.includes("tool_result"),
      });
      const turn = turns[index - 1] ?? terminal;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.end(streamTurn(turn));
    });
  });

  return new Promise<OfflineProvider>((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("offline provider did not bind to a TCP port"));
        return;
      }
      const { port } = address;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        port,
        calls,
        close: () =>
          new Promise<void>((resolveClose) => {
            server.close(() => resolveClose());
          }),
      });
    });
  });
}
