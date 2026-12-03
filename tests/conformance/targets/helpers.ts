// Shared helpers for the committed-targets integration suite (spec sections 5, 12).
//
// This suite is the single place where the REAL committed install roots under
// `targets/` are exercised. It never regenerates them: the targets are generated
// once, by T13, through the public `afw build` command and committed. The suite
// starts from the committed output after a read-only `afw build --check` drift
// check (drift-check.test.ts), then proves the loader-contract pieces, the four
// catalog readers and the shipped checker over that committed output.
//
// Every writable path resolves UNDER the external work root (via the env
// contract, which fails closed when AFW_WORK_ROOT is unset); no test writes the
// committed `targets/`, and no machine-specific path is baked in.

import type { SpawnSyncReturns } from "node:child_process";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { repoRoot, resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";

/** The resolved repository root (physical path). */
export const REPO_ROOT = repoRoot();

/** The hand-authored proof plugin source the committed targets are generated from. */
export const PLUGIN_SOURCE_DIR = join(REPO_ROOT, "plugins", "afw");

/** The committed `targets/` root (the output of the public `afw build`). */
export const TARGETS_DIR = join(REPO_ROOT, "targets");

/** The fixture MCP server launch entry (spec section 7), for resolving the MCP SDK. */
export const SERVER_ENTRY = join(REPO_ROOT, "servers", "afw", "src", "server.ts");

/** A committed install root: the emitter id and the absolute `<target>/afw` path. */
export interface CommittedTarget {
  readonly id: string;
  readonly root: string;
}

/** The two Phase 0 committed install roots, in sorted order. */
export const COMMITTED_TARGETS: readonly CommittedTarget[] = [
  { id: "opencode", root: join(TARGETS_DIR, "opencode", "afw") },
  { id: "portable", root: join(TARGETS_DIR, "portable", "afw") },
];

/** The committed catalog path inside a target root. */
export function catalogPathOf(target: CommittedTarget): string {
  return join(target.root, "catalog.json");
}

/**
 * A fresh private directory for this suite UNDER the external work root (house
 * rule: each suite writes under its own work-root subdirectory). Derived from
 * AFW_WORK_ROOT, never a machine-specific path.
 */
export function suiteDir(label: string): string {
  const { workRoot } = resolveWorkRoot();
  const base = join(workRoot, "suites", "targets-conformance");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, `${label}-`));
}

/** The environment a child stdio launch inherits (work root, cache, PATH), plus overrides. */
export function childEnv(overrides: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of [
    "AFW_WORK_ROOT",
    "BUN_INSTALL_CACHE_DIR",
    "PATH",
    "Path",
    "SystemDrive",
    "SystemRoot",
    "windir",
    "TEMP",
    "TMP",
    "TMPDIR",
  ]) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return { ...env, ...overrides };
}

/** Resolve a declared working directory (`.` or a relative path) under the root. */
function resolveCwd(root: string, cwd: unknown): string {
  return typeof cwd === "string" && cwd.length > 0 && cwd !== "." ? join(root, cwd) : root;
}

/**
 * The committed launch declaration for a target, read from the target's OWN
 * shipped declaration (never reconstructed): the portable root from `.mcp.json`,
 * the opencode root from the plugin registration its `index.ts` exports. The
 * working directory resolves to the committed install root.
 */
export async function launchDeclarationOf(target: CommittedTarget): Promise<LaunchDeclaration> {
  if (target.id === "portable") {
    const mcp = JSON.parse(readFileSync(join(target.root, ".mcp.json"), "utf8")) as {
      mcpServers: Record<string, { command: string; args: string[]; cwd?: string }>;
    };
    const server = mcp.mcpServers[Object.keys(mcp.mcpServers)[0]!]!;
    return { command: server.command, args: server.args, cwd: resolveCwd(target.root, server.cwd) };
  }
  // opencode: the registration callback the host loads declares the local server.
  const mod = (await import(pathToFileURL(join(target.root, "index.ts")).href)) as {
    registration: { mcp: Record<string, { command: string[]; cwd?: string }> };
  };
  const server = mod.registration.mcp[Object.keys(mod.registration.mcp)[0]!]!;
  const [command, ...args] = server.command;
  return { command: command!, args, cwd: resolveCwd(target.root, server.cwd) };
}

/** Options for one MCP request: how long the client waits for its answer. */
export interface McpRequestOptions {
  /** The wait before the client fails the request naming its timeout (the client's own default is 60 s). */
  readonly timeout?: number;
}

/**
 * The wait this suite gives one MCP request (the server launch and handshake, a tool
 * listing or a tool call), well under the client's own 60 s default so a test's budget
 * can sit above every wait it incurs. The slowest whole MCP test measured across the
 * suite (launch, handshake and every request together) took 2 694 ms (WSL2 ext4 beside a
 * second full run and 16 CPU-bound processes; Windows at most 2 484 ms, a cold first
 * launch); one request's wait is over five times that.
 */
export const MCP_REQUEST_MS = 15_000;

/** The minimal MCP client surface this suite drives (the request options are optional). */
export interface McpClientLike {
  connect(transport: unknown, options?: McpRequestOptions): Promise<void>;
  listTools(params?: Record<string, unknown>, options?: McpRequestOptions): Promise<{ tools: { name: string }[] }>;
  callTool(
    req: {
      name: string;
      arguments: Record<string, unknown>;
    },
    resultSchema?: unknown,
    options?: McpRequestOptions,
  ): Promise<{ structuredContent: unknown; isError?: boolean }>;
  close(): Promise<void>;
}

/**
 * Why a synchronously spawned child was stopped before it ended on its own — by its own
 * timeout, by a signal, or because it never started — or undefined when it ran to an
 * exit status (zero or not; the caller judges that). A child stopped by its own timeout
 * is named as such, never parsed as the cut-short output it left.
 */
export function childStopped(label: string, result: SpawnSyncReturns<string | Buffer>, timeoutMs: number): string | undefined {
  const error = result.error as NodeJS.ErrnoException | undefined;
  if (error?.code === "ETIMEDOUT") return `${label} did not finish within its own ${timeoutMs} ms timeout`;
  if (result.signal) return `${label} was stopped by ${result.signal} before it finished`;
  if (error) return `${label} could not run: ${error.message}`;
  return undefined;
}

interface McpClientModule {
  Client: new (info: { name: string; version: string }) => McpClientLike;
}
interface StdioTransportModule {
  StdioClientTransport: new (opts: Record<string, unknown>) => unknown;
}

// The Model Context Protocol SDK is an implementation detail of the fixture
// server (servers/afw). It is resolved from the server package's own module
// context — not re-declared as a dependency here — so this suite talks to the
// same SDK the committed server launches under, over a real stdio transport.
let sdkCache: { Client: McpClientModule["Client"]; Stdio: StdioTransportModule["StdioClientTransport"] } | undefined;
async function loadMcpClient(): Promise<NonNullable<typeof sdkCache>> {
  if (sdkCache) return sdkCache;
  const requireFromServer = createRequire(SERVER_ENTRY);
  const clientPath = requireFromServer.resolve("@modelcontextprotocol/sdk/client/index.js");
  const stdioPath = requireFromServer.resolve("@modelcontextprotocol/sdk/client/stdio.js");
  const clientMod = (await import(pathToFileURL(clientPath).href)) as McpClientModule;
  const stdioMod = (await import(pathToFileURL(stdioPath).href)) as StdioTransportModule;
  sdkCache = { Client: clientMod.Client, Stdio: stdioMod.StdioClientTransport };
  return sdkCache;
}

/** A committed per-target MCP launch declaration: command, args and working dir. */
export interface LaunchDeclaration {
  /** The declared launch command (e.g. `bun`). */
  readonly command: string;
  /** The declared launch arguments (e.g. `["mcp/server.mjs"]`). */
  readonly args: readonly string[];
  /** The absolute working directory the server is launched from (the install root). */
  readonly cwd: string;
}

/**
 * Launch the committed fixture MCP server over a REAL stdio child and connect an
 * MCP client, using the per-target MCP declaration's OWN command, arguments and
 * working directory — the committed, self-contained `mcp/server.mjs` the public
 * build packages (deps bundled), launched from the committed install root. The
 * catalog is bound through the environment (never shell text).
 *
 * The declared command is `bun`; it is resolved to the running Bun executable
 * (`process.execPath`, the same runtime the declaration names) so the launch is
 * robust across platforms where a bare `bun` is not on the child's PATH. T11
 * exercises the identical launch through installed harnesses.
 */
export async function connectStdioServer(opts: {
  /** The catalog `proof_catalog` reads (a committed target's catalog.json). */
  catalogPath: string;
  /** The committed launch declaration (command, args, cwd) for this target. */
  launch: LaunchDeclaration;
  /** The client name/version sent in the non-secret initialization header. */
  clientInfo?: { name: string; version: string };
  /** Options for the launch-and-handshake request (absent: the client's own 60 s default). */
  requestOptions?: McpRequestOptions;
}): Promise<{ client: McpClientLike; recordPath: string; close: () => Promise<void> }> {
  const { Client, Stdio } = await loadMcpClient();
  const recordPath = join(suiteDir("mcp"), "header.json");
  // The declared runtime is `bun`; launch the running Bun executable so a bare
  // `bun` that is not on the child PATH cannot make the launch flaky on Windows.
  const command = opts.launch.command === "bun" ? process.execPath : opts.launch.command;
  const transport = new Stdio({
    command,
    args: [...opts.launch.args],
    cwd: opts.launch.cwd,
    env: childEnv({ AFW_CATALOG_PATH: opts.catalogPath, AFW_HEADER_RECORD_PATH: recordPath }),
    stderr: "pipe",
  });
  const client = new Client(opts.clientInfo ?? { name: "afw-targets-host", version: "1.0.0" });
  await client.connect(transport, opts.requestOptions);
  return { client, recordPath, close: () => client.close() };
}
