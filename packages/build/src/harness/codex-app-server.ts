// A minimal JSON-RPC client for the Codex app server over stdio.
//
// The install, trust and loader steps read the host's OWN view of an installed
// plugin through this client: `plugin/read` (skills, MCP servers, hooks, the
// manifest keywords that carry the loader token), `hooks/list` (each hook's key,
// current hash and trust status) and `config/value/write` (the hook trust record).
// No model is called and no account is needed for these methods.

import { startLineChild, type LineChild } from "./process.ts";
import { assertHarnessIsolation } from "./scratch-env.ts";

/** A JSON-RPC error returned by the app server. */
export class CodexRpcError extends Error {
  constructor(readonly method: string, readonly detail: unknown) {
    super(`codex app-server ${method} failed: ${JSON.stringify(detail)}`);
  }
}

/** One hook as `hooks/list` reports it (the fields the trust step reads). */
export interface CodexHook {
  readonly key: string;
  readonly eventName: string;
  readonly command?: string;
  readonly matcher?: string | null;
  readonly source: string;
  readonly sourcePath: string;
  readonly pluginId?: string | null;
  readonly enabled: boolean;
  readonly isManaged: boolean;
  readonly currentHash: string;
  readonly trustStatus: "managed" | "untrusted" | "trusted" | "modified";
}

/** The host's view of one installed plugin (`plugin/read`). */
export interface CodexPluginView {
  readonly id: string;
  readonly installed: boolean;
  readonly enabled: boolean;
  readonly keywords: readonly string[];
  readonly skills: readonly string[];
  readonly mcpServers: readonly string[];
  readonly hooks: readonly { readonly key: string; readonly eventName: string }[];
}

/** An open app-server connection. */
export class CodexAppServer {
  #nextId = 1;
  readonly #pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; method: string }>();

  private constructor(private readonly child: LineChild, private readonly timeoutMs: number) {
    child.onLine((line) => {
      let message: { id?: number; result?: unknown; error?: unknown };
      try {
        message = JSON.parse(line) as typeof message;
      } catch {
        return; // not a JSON-RPC frame
      }
      if (typeof message.id !== "number") return; // a notification
      const waiter = this.#pending.get(message.id);
      if (!waiter) return;
      this.#pending.delete(message.id);
      if (message.error !== undefined) waiter.reject(new CodexRpcError(waiter.method, message.error));
      else waiter.resolve(message.result);
    });
    void child.exited.then(() => {
      for (const [id, waiter] of this.#pending) {
        this.#pending.delete(id);
        waiter.reject(new Error(`codex app-server exited before answering ${waiter.method}`));
      }
    });
  }

  /**
   * Start `codex app-server` in `cwd` with `env` and complete the initialize
   * handshake. Returns `undefined` when the command is absent.
   */
  static async open(opts: { command?: string; cwd: string; env: Readonly<Record<string, string>>; timeoutMs?: number; clientName?: string }): Promise<CodexAppServer | undefined> {
    // The client writes host configuration (hook trust); it only ever runs against
    // a PROVEN isolated Codex home (the scratch environment is validated before the
    // server starts; a refusal throws `HarnessIsolationError`).
    const command = opts.command ?? "codex";
    assertHarnessIsolation(opts.env, { harness: "codex", command, cwd: opts.cwd });
    const child = startLineChild(command, ["app-server"], { cwd: opts.cwd, env: opts.env, harness: "codex" });
    if (!child) return undefined;
    const server = new CodexAppServer(child, opts.timeoutMs ?? 60_000);
    try {
      await server.call("initialize", { clientInfo: { name: opts.clientName ?? "afw-build", version: "1.0.0" } });
      child.send({ method: "initialized" });
    } catch (err) {
      server.close();
      throw err;
    }
    return server;
  }

  /** Send one request and await its result (rejects on an RPC error or timeout). */
  call(method: string, params: unknown): Promise<unknown> {
    const id = this.#nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`codex app-server ${method} timed out`));
      }, this.timeoutMs);
      this.#pending.set(id, {
        method,
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.child.send({ id, method, params });
    });
  }

  /** `hooks/list` for one working directory: every hook the host would run there. */
  async listHooks(cwd: string): Promise<CodexHook[]> {
    const result = (await this.call("hooks/list", { cwds: [cwd] })) as { data?: { hooks?: CodexHook[] }[] };
    return (result.data ?? []).flatMap((entry) => entry.hooks ?? []);
  }

  /** `plugin/read` for an installed plugin of a local marketplace. */
  async readPlugin(pluginName: string, marketplacePath: string): Promise<CodexPluginView> {
    const result = (await this.call("plugin/read", { pluginName, marketplacePath })) as {
      plugin?: {
        summary?: { id?: string; installed?: boolean; enabled?: boolean; keywords?: string[] };
        skills?: { name: string }[];
        mcpServers?: string[];
        hooks?: { key: string; eventName: string }[];
      };
    };
    const plugin = result.plugin ?? {};
    return {
      id: plugin.summary?.id ?? "",
      installed: plugin.summary?.installed === true,
      enabled: plugin.summary?.enabled === true,
      keywords: plugin.summary?.keywords ?? [],
      skills: (plugin.skills ?? []).map((s) => s.name),
      mcpServers: plugin.mcpServers ?? [],
      hooks: (plugin.hooks ?? []).map((h) => ({ key: h.key, eventName: h.eventName })),
    };
  }

  /** Upsert one user-config value (`config/value/write`). */
  async writeConfigValue(keyPath: string, value: unknown): Promise<void> {
    const result = (await this.call("config/value/write", { keyPath, value, mergeStrategy: "upsert" })) as { status?: string };
    if (result.status !== "ok") throw new CodexRpcError("config/value/write", result);
  }

  /** The MCP servers the host has connected, with their tool names (`mcpServerStatus/list`). */
  async listMcpServers(): Promise<{ name: string; tools: string[] }[]> {
    const result = (await this.call("mcpServerStatus/list", {})) as { data?: { name?: string; tools?: Record<string, unknown> | { name: string }[] }[] };
    return (result.data ?? []).map((entry) => ({
      name: entry.name ?? "",
      tools: Array.isArray(entry.tools) ? entry.tools.map((t) => t.name) : Object.keys(entry.tools ?? {}),
    }));
  }

  /** Close the connection and kill the server tree. */
  close(): void {
    this.child.close();
  }
}
