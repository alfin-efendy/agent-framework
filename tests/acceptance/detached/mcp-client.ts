// A minimal MCP stdio client for the installed server processes of the detached-client
// proof (spec 8.3, 8.4): newline-delimited JSON-RPC over the child's stdin/stdout.
// Requests may overlap (a waiting `workflow_result` while `workflow_stop` runs);
// progress notifications are collected per progress token.

import type { TrackedChild } from "./process.ts";

interface Pending {
  resolve(message: Record<string, unknown>): void;
  reject(error: Error): void;
}

/** A tool call's outcome as the installed server returned it. */
export interface ToolOutcome {
  /** The success value (`structuredContent.value`), when the call succeeded. */
  readonly value?: unknown;
  /** The failure code (`structuredContent.error.code`), when the call failed. */
  readonly code?: string;
  /** Every content text the server returned (model-visible), for the bearer scan. */
  readonly text: string;
}

export class McpStdioClient {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly progress = new Map<string, Array<Record<string, unknown>>>();

  constructor(private readonly child: TrackedChild) {
    child.onLine((line) => {
      let message: Record<string, unknown>;
      try { message = JSON.parse(line) as Record<string, unknown>; } catch { return; }
      if (typeof message.id === "number" && this.pending.has(message.id)) {
        const entry = this.pending.get(message.id)!;
        this.pending.delete(message.id);
        entry.resolve(message);
      } else if (message.method === "notifications/progress") {
        const params = (message.params ?? {}) as Record<string, unknown>;
        const token = String(params.progressToken);
        const list = this.progress.get(token) ?? [];
        list.push(params);
        this.progress.set(token, list);
        child.changed();
      }
    });
    void child.exited.then(() => {
      for (const entry of this.pending.values()) entry.reject(new Error(`${child.label} closed`));
      this.pending.clear();
    });
  }

  private write(message: Record<string, unknown>): void {
    this.child.process.stdin?.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }

  request(method: string, params: unknown, timeoutMs = 20_000): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.child.label}: ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (message) => { clearTimeout(timer); resolve(message); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      this.write({ id, method, params });
    });
  }

  async initialize(): Promise<void> {
    const reply = await this.request("initialize", {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "afw-detached-proof", version: "1" },
    });
    if (!reply.result) throw new Error(`${this.child.label}: initialize failed`);
    this.write({ method: "notifications/initialized" });
  }

  async listTools(): Promise<string[]> {
    const reply = await this.request("tools/list", {});
    const tools = (reply.result as { tools?: Array<{ name?: unknown }> } | undefined)?.tools;
    if (!Array.isArray(tools)) throw new Error(`${this.child.label}: tools/list failed`);
    return tools.map((tool) => String(tool.name)).sort();
  }

  /** Call a tool; with `progressToken`, the server relays progress notifications for it. */
  async callTool(name: string, args: Record<string, unknown>, progressToken?: string, timeoutMs = 20_000): Promise<ToolOutcome> {
    const reply = await this.request("tools/call", {
      name, arguments: args, ...(progressToken ? { _meta: { progressToken } } : {}),
    }, timeoutMs);
    const result = (reply.result ?? {}) as { structuredContent?: { value?: unknown; error?: { code?: unknown } }; content?: Array<{ text?: unknown }> };
    const text = (result.content ?? []).map((part) => (typeof part.text === "string" ? part.text : "")).join("\n");
    const errorCode = result.structuredContent?.error?.code;
    if (reply.error) return { code: String((reply.error as { code?: unknown }).code ?? "rpc-error"), text: JSON.stringify(reply.error) };
    return typeof errorCode === "string" ? { code: errorCode, text } : { value: result.structuredContent?.value, text };
  }

  /** The progress notifications received for a token so far. */
  progressFor(token: string): ReadonlyArray<Record<string, unknown>> {
    return this.progress.get(token) ?? [];
  }
}
