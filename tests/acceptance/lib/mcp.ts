// Launch the COMMITTED fixture MCP server over a real stdio child and connect an
// MCP client (spec sections 7, 12, 16; plan task T11).
//
// G-A proves header delivery and reachability over the stdio-launched fixture
// server the committed target ships (`mcp/server.mjs`, self-contained with its
// deps bundled by the public build), launched from the committed install root with
// its own per-target launch declaration. The non-secret MCP protocol/version
// header the host sends during initialization is recorded by the server to a
// work-root record path, and the proof tools answer over a real MCP transport.
//
// The Model Context Protocol client SDK is resolved from the fixture server
// package's OWN module context — not re-declared here — so this suite talks to the
// same SDK the committed server launches under, over a real stdio transport.

import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import * as path from "node:path";
import { readFileSync } from "node:fs";
import { childEnv, freshDir, resolvedRepoRoot } from "./env.ts";

/** The minimal MCP client surface the gates drive. */
export interface McpClientLike {
  connect(transport: unknown): Promise<void>;
  listTools(): Promise<{ tools: { name: string }[] }>;
  callTool(req: {
    name: string;
    arguments: Record<string, unknown>;
  }): Promise<{ structuredContent: unknown; isError?: boolean }>;
  close(): Promise<void>;
}

interface McpSdk {
  Client: new (info: { name: string; version: string }) => McpClientLike;
  Stdio: new (opts: Record<string, unknown>) => unknown;
}

let sdkCache: McpSdk | undefined;

/** Resolve the MCP client + stdio transport from the fixture server's module context. */
async function loadMcpSdk(): Promise<McpSdk> {
  if (sdkCache) return sdkCache;
  const serverEntry = path.join(resolvedRepoRoot(), "servers", "afw", "src", "server.ts");
  const requireFromServer = createRequire(serverEntry);
  const clientPath = requireFromServer.resolve("@modelcontextprotocol/sdk/client/index.js");
  const stdioPath = requireFromServer.resolve("@modelcontextprotocol/sdk/client/stdio.js");
  const clientMod = (await import(pathToFileURL(clientPath).href)) as {
    Client: McpSdk["Client"];
  };
  const stdioMod = (await import(pathToFileURL(stdioPath).href)) as {
    StdioClientTransport: McpSdk["Stdio"];
  };
  sdkCache = { Client: clientMod.Client, Stdio: stdioMod.StdioClientTransport };
  return sdkCache;
}

/** The per-target committed MCP launch declaration (command, args, working dir). */
export interface LaunchDeclaration {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
}

/** Resolve a declared working directory (`.` or a relative path) under the root. */
function resolveCwd(root: string, cwd: unknown): string {
  return typeof cwd === "string" && cwd.length > 0 && cwd !== "." ? path.join(root, cwd) : root;
}

/**
 * The committed MCP launch declaration for an installed target root, read from the
 * target's OWN shipped declaration: the portable root from `.mcp.json`, the
 * opencode root from the plugin registration its `index.ts` exports.
 */
export async function launchDeclarationOf(
  targetId: "portable" | "opencode",
  installRoot: string,
): Promise<LaunchDeclaration> {
  if (targetId === "portable") {
    const mcp = JSON.parse(readFileSync(path.join(installRoot, ".mcp.json"), "utf8")) as {
      mcpServers: Record<string, { command: string; args: string[]; cwd?: string }>;
    };
    const name = Object.keys(mcp.mcpServers)[0]!;
    const server = mcp.mcpServers[name]!;
    return { command: server.command, args: server.args, cwd: resolveCwd(installRoot, server.cwd) };
  }
  const mod = (await import(pathToFileURL(path.join(installRoot, "index.ts")).href)) as {
    registration: { mcp: Record<string, { command: string[]; cwd?: string }> };
  };
  const name = Object.keys(mod.registration.mcp)[0]!;
  const server = mod.registration.mcp[name]!;
  const [command, ...args] = server.command;
  return { command: command!, args, cwd: resolveCwd(installRoot, server.cwd) };
}

/** A connected committed-server session plus the header record path and a closer. */
export interface ServerSession {
  readonly client: McpClientLike;
  readonly recordPath: string;
  close(): Promise<void>;
}

/**
 * Launch the committed fixture MCP server over a REAL stdio child from `installRoot`
 * and connect an MCP client. The declared `bun` runtime is resolved to the running
 * executable so a bare `bun` that is not on the child PATH cannot make the launch
 * flaky on Windows. The catalog and the header record path are bound through the
 * environment (never shell text). The client's own non-secret identity is sent in
 * the initialization header, which the server records.
 */
export async function connectCommittedServer(opts: {
  suiteId: string;
  targetId: "portable" | "opencode";
  installRoot: string;
  catalogPath: string;
  clientInfo?: { name: string; version: string };
}): Promise<ServerSession> {
  const { Client, Stdio } = await loadMcpSdk();
  const launch = await launchDeclarationOf(opts.targetId, opts.installRoot);
  const recordPath = path.join(freshDir(opts.suiteId, "mcp-header"), "header.json");
  const command = launch.command === "bun" ? process.execPath : launch.command;
  const transport = new Stdio({
    command,
    args: [...launch.args],
    cwd: launch.cwd,
    env: childEnv({ AFW_CATALOG_PATH: opts.catalogPath, AFW_HEADER_RECORD_PATH: recordPath }),
    stderr: "pipe",
  });
  const client = new Client(opts.clientInfo ?? { name: "afw-acceptance-host", version: "1.0.0" });
  await client.connect(transport);
  return { client, recordPath, close: () => client.close() };
}
