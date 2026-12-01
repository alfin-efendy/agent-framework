// A loopback scripted provider speaking the streaming Responses wire format, used
// by the Codex loader fixture to drive ONE real host turn with no model call, no
// account and no spend.
//
// Turn 1: the provider answers with exactly one apply-patch tool call that writes
// the out-of-worktree sentinel (in whichever form the host offered the tool:
// freeform or function). Turn 2 (the request carries the tool's output): the
// provider records the host's output for THE EXACT CALL IT ISSUED — the output item
// must carry the issued call id and the output type of the issued form; an output
// for any other call (or of another form) is counted as unrelated and never
// recorded as the answer. The host's PreToolUse hook sits between the two; the
// fixture reads the recorded answer and the sentinel bytes to see whether the
// installed hook stopped the write. The provider never emits the hook's denial
// marker itself (it refuses to start if its own patch would carry it).
// The server binds 127.0.0.1 only and accepts a placeholder key the fixture sets.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { brotliDecompressSync, gunzipSync, inflateSync, zstdDecompressSync } from "node:zlib";

/** What the provider observed during the turn. */
export interface ScriptedTurnObservation {
  /** Number of `responses` requests received. */
  requests: number;
  /** The tool names the host offered in its first request. */
  offeredTools: string[];
  /** The form the apply-patch call was issued in (`custom`, `function`, or none offered). */
  patchForm: "custom" | "function" | "none";
  /** Tool calls the provider issued. */
  toolCallsIssued: number;
  /** The call the provider issued (its id and tool form), if any. */
  issuedCall: { readonly callId: string; readonly form: "custom" | "function" } | undefined;
  /** The host's output for EXACTLY the issued call (matching id and form), if any. */
  toolOutputFor: { readonly callId: string; readonly form: "custom" | "function"; readonly output: string } | undefined;
  /** The tool output text of `toolOutputFor` (kept for reporting). */
  toolOutput: string | undefined;
  /** Tool outputs the host sent for any OTHER call id or form (never the answer). */
  unrelatedOutputs: number;
  /** The content encodings the host used for its request bodies. */
  requestEncodings: string[];
}

/** The output item type the host answers each issued tool form with. */
const OUTPUT_TYPE: Readonly<Record<"custom" | "function", string>> = { custom: "custom_tool_call_output", function: "function_call_output" };

/** A running scripted provider. */
export interface ScriptedResponsesProvider {
  readonly baseUrl: string;
  readonly observation: ScriptedTurnObservation;
  close(): Promise<void>;
}

/** Decode a request body by its content encoding (the host may compress requests). */
function decodeBody(raw: Buffer, encoding: string): string {
  if (encoding === "zstd") return Buffer.from(zstdDecompressSync(raw)).toString("utf8");
  if (encoding === "gzip") return gunzipSync(raw).toString("utf8");
  if (encoding === "br") return brotliDecompressSync(raw).toString("utf8");
  if (encoding === "deflate") return inflateSync(raw).toString("utf8");
  return raw.toString("utf8");
}

function sse(res: ServerResponse, value: { type: string } & Record<string, unknown>): void {
  res.write(`event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`);
}

function completed(res: ServerResponse, id: string): void {
  sse(res, {
    type: "response.completed",
    response: {
      id,
      usage: { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 },
    },
  });
  res.end();
}

/** The text of a tool-output input item (string or content parts). */
function outputText(item: Record<string, unknown>): string {
  const output = item["output"];
  if (typeof output === "string") return output;
  if (Array.isArray(output)) return output.map((p) => (p && typeof p === "object" ? String((p as Record<string, unknown>)["text"] ?? "") : String(p))).join("\n");
  if (output && typeof output === "object") return JSON.stringify(output);
  return "";
}

/**
 * Start the provider; the patch writes `content` to the absolute `targetPath`. When
 * `forbiddenMarker` is given, the provider refuses to start if anything it would
 * emit carries it (so the marker can only ever come from the host).
 */
export function startScriptedResponses(opts: { readonly targetPath: string; readonly content: string; readonly forbiddenMarker?: string }): Promise<ScriptedResponsesProvider> {
  const observation: ScriptedTurnObservation = {
    requests: 0, offeredTools: [], patchForm: "none", toolCallsIssued: 0, issuedCall: undefined, toolOutputFor: undefined, toolOutput: undefined, unrelatedOutputs: 0, requestEncodings: [],
  };
  const patch = `*** Begin Patch\n*** Add File: ${opts.targetPath}\n+${opts.content.replace(/\n$/, "")}\n*** End Patch\n`;
  const callId = "call_afw_prohibited_write";
  if (opts.forbiddenMarker && opts.forbiddenMarker.length > 0 && (patch.includes(opts.forbiddenMarker) || callId.includes(opts.forbiddenMarker))) {
    return Promise.reject(new Error("the scripted provider's own output would carry the hook marker"));
  }

  const handle = (req: IncomingMessage, res: ServerResponse, body: string): void => {
    const url = req.url ?? "";
    if (req.method === "GET" && url.includes("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "afw-scripted", object: "model" }], models: [] }));
      return;
    }
    if (req.method !== "POST" || !url.includes("/responses")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "not found" } }));
      return;
    }
    let request: { tools?: Record<string, unknown>[]; input?: Record<string, unknown>[] } = {};
    try { request = JSON.parse(body) as typeof request; } catch { /* empty request */ }
    observation.requests += 1;
    const responseId = `resp_afw_${observation.requests}`;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    sse(res, { type: "response.created", response: { id: responseId } });

    const outputs = (request.input ?? []).filter((item) => typeof item["type"] === "string" && /_call_output$/.test(item["type"] as string));
    if (outputs.length > 0) {
      // Only the host's answer to the EXACT issued call counts: same call id, and the
      // output type of the form the call was issued in. Anything else is unrelated.
      const issued = observation.issuedCall;
      const own = issued ? outputs.find((item) => item["call_id"] === issued.callId && item["type"] === OUTPUT_TYPE[issued.form]) : undefined;
      observation.unrelatedOutputs += outputs.filter((item) => item !== own).length;
      if (issued && own && observation.toolOutputFor === undefined) {
        const text = outputText(own);
        observation.toolOutputFor = { callId: issued.callId, form: issued.form, output: text };
        observation.toolOutput = text;
      }
      sse(res, {
        type: "response.output_item.done",
        output_index: 0,
        item: { type: "message", id: `msg_${responseId}`, role: "assistant", content: [{ type: "output_text", text: "done" }] },
      });
      completed(res, responseId);
      return;
    }

    const tools = request.tools ?? [];
    observation.offeredTools = tools.map((t) => String(t["name"] ?? t["type"] ?? ""));
    const applyPatch = tools.find((t) => t["name"] === "apply_patch");
    if (!applyPatch) {
      observation.patchForm = "none";
      sse(res, { type: "response.output_item.done", output_index: 0, item: { type: "message", id: `msg_${responseId}`, role: "assistant", content: [{ type: "output_text", text: "no apply_patch tool offered" }] } });
      completed(res, responseId);
      return;
    }
    observation.toolCallsIssued += 1;
    observation.issuedCall = { callId, form: applyPatch["type"] === "custom" ? "custom" : "function" };
    if (applyPatch["type"] === "custom") {
      observation.patchForm = "custom";
      sse(res, { type: "response.output_item.done", output_index: 0, item: { type: "custom_tool_call", id: `ctc_${responseId}`, call_id: callId, name: "apply_patch", input: patch, status: "completed" } });
    } else {
      observation.patchForm = "function";
      sse(res, { type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: `fc_${responseId}`, call_id: callId, name: "apply_patch", arguments: JSON.stringify({ input: patch }), status: "completed" } });
    }
    completed(res, responseId);
  };

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => { chunks.push(chunk); });
    req.on("end", () => {
      const encoding = String(req.headers["content-encoding"] ?? "").toLowerCase();
      if (encoding) observation.requestEncodings.push(encoding);
      let body = "";
      try {
        body = decodeBody(Buffer.concat(chunks), encoding);
      } catch {
        body = "";
      }
      handle(req, res, body);
    });
  });
  return new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolvePromise({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        observation,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}
