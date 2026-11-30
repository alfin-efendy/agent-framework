import { AcpStdioProtocol, type AcpHost, type AcpObservation } from "../../../packages/cli/src/acp-transport.ts";
import type { DispatchRequest } from "@afw/workflow";
import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ResultToolSession, validateAgainstAuthorSchema, type ResultEnvelope, type ResultToolDescriptor } from "@afw/workflow";

/** Isolated free-model probe receiver. The assigned workflow broker owns runtime mounts. */
export function serveResultTool(descriptor: ResultToolDescriptor, receiptRoot: string) {
  const route = "/" + randomUUID();
  const tool = { name: descriptor.name, description: "Submit the result for this attempt exactly once.", inputSchema: descriptor.inputSchema };
  const session = new ResultToolSession(descriptor.scope, true);
  let initialized = false;
  let listed = false;
  let prompting = false;
  let rejected = false;
  let accepted: { receipt: { attemptId: string; outputDigest: string }; envelope: ResultEnvelope; receiptPath: string; callId: string | number } | undefined;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: 1024 * 1024,
    async fetch(request) {
      if (request.headers.get("host") !== server.url.host || new URL(request.url).pathname !== route ||
        request.headers.has("origin")) return new Response(null, { status: 403 });
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const msg = await request.json().catch(() => null) as {
        jsonrpc?: unknown; method?: unknown; id?: unknown; params?: { name?: unknown; arguments?: ResultEnvelope };
      } | null;
      if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return new Response(null, { status: 400 });
      if (msg.id === undefined) return new Response(null, { status: 202 });
      if (typeof msg.id !== "number" && typeof msg.id !== "string") return new Response(null, { status: 400 });
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: msg.id, result });
      const error = (code: number, message: string) => Response.json({ jsonrpc: "2.0", id: msg.id, error: { code, message } });
      if (msg.method === "initialize") {
        initialized = true;
        return reply({ protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "afw", version: "1" } });
      }
      if (!initialized) return error(-32600, "Initialize this MCP mount first.");
      if (msg.method === "ping") return reply({});
      if (msg.method === "tools/list") {
        listed = true;
        return reply({ tools: [tool] });
      }
      if (msg.method !== "tools/call") return error(-32601, "Unknown MCP method.");
      const envelope = msg.params?.arguments;
      if (!envelope || !prompting || !listed || msg.params?.name !== tool.name ||
        !validateAgainstAuthorSchema(tool.inputSchema, envelope).ok) {
        rejected = true;
        return error(-32602, "Unexpected tool, phase or submission schema.");
      }
      const submission = session.submit(envelope);
      if (!submission.accepted) {
        rejected = true;
        return error(-32602, "Stale or duplicate submission.");
      }
      const receiptPath = join(mkdtempSync(join(receiptRoot, "acp-")), "receipt.json");
      writeFileSync(receiptPath, JSON.stringify({ ...descriptor.scope, ...submission.receipt, callId: msg.id }) + "\n", { flag: "wx", mode: 0o600 });
      accepted = { receipt: submission.receipt, envelope, receiptPath, callId: msg.id };
      return reply({ content: [{ type: "text", text: JSON.stringify(submission.receipt) }] });
    },
  });
  return {
    mount: { type: "http", name: "afw", url: new URL(route, server.url).href, headers: [] },
    get listed() { return listed; },
    get rejected() { return rejected; },
    get accepted() { return accepted; },
    beginPrompt() { prompting = true; },
    close() { prompting = false; server.stop(true); },
  };
}

/** The free-model probe and offline byte peers own their isolated diagnostic hosts. */
export class ProbeAcpTransport extends AcpStdioProtocol {
  constructor(root: string, private readonly host: (req: DispatchRequest) => AcpHost, observe?: (event: AcpObservation) => void) { super(root, observe); }
  protected openHost(req: DispatchRequest) { return this.host(req); }
}
