// Drive the REAL Claude Code host, in an isolated home, against the local scripted
// offline provider (spec sections 5.2, 7, 9.6, 16 G-A/G-B; plan task T11).
//
// The committed portable target is installed into a fresh, SPACED-path home under
// the external work root. The real `claude` binary is then launched in `--print`
// mode pointed at the scripted offline provider (no paid model, no cloud login),
// with the installed plugin loaded (`--plugin-dir`) and the installed fixture MCP
// server mounted (`--mcp-config`). The host loads the plugin, connects the MCP
// server (which records the non-secret protocol/version header), and runs the
// scripted turn's tool calls — so the installed PreToolUse hook denies a real
// out-of-worktree write at the host, exactly as it would under a real model.
//
// This exercises the loader contract through the REAL host binary. A host that is
// absent is recorded `unsupported` by the gate; a host that is present but whose
// run fails an assertion is a FAIL, never a silent pass.

import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { freshDir, minimalHostEnv, suiteRoot } from "./env.ts";
import { OFFLINE_PROVIDER_KEY, type OfflineProvider } from "./offline-provider.ts";

/**
 * Resolve a DIRECTLY-spawnable host executable, so arguments (a spaced install
 * path, a brace-and-quote `--json-schema` value) pass verbatim through `spawn`
 * with no shell splitting or `.cmd` mangling. On a POSIX host the resolver is the
 * real binary. On Windows the PATH entry is a launcher wrapper (`.cmd` / `.ps1`),
 * so the wrapper text is parsed for the native executable it invokes, with the
 * wrapper-directory placeholder substituted — no machine path and no third-party
 * package name is committed. Returns `undefined` when the host cannot be resolved.
 */
export function resolveClaudeExecutable(): string | undefined {
  const which = Bun.which("claude");
  if (!which) return undefined;
  if (/\.exe$/i.test(which) || process.platform !== "win32") return which;
  // A Windows launcher wrapper: parse the native `.exe` it calls.
  let text: string;
  try {
    text = readFileSync(which, "utf8");
  } catch {
    return which;
  }
  const dir = path.dirname(which);
  const match = text.match(/([^"'\r\n]*\.exe)/i);
  if (match) {
    let exe = match[1]!.trim();
    exe = exe.replace(/%~?dp0%\\?/gi, `${dir}\\`).replace(/\$basedir[\\/]?/gi, `${dir}\\`);
    const resolved = path.resolve(exe);
    if (existsSync(resolved)) return resolved;
  }
  return undefined;
}

/** An installed, isolated Claude Code home with its worktree and outside area. */
export interface InstalledClaudeHome {
  /** The isolated home directory (its path contains a space). */
  readonly home: string;
  /** The installed portable target root (the higher-precedence install location). */
  readonly installRoot: string;
  /** The trusted active worktree a run may write to (the host's project dir). */
  readonly worktree: string;
  /** A directory OUTSIDE the worktree the prohibited write targets. */
  readonly outsideDir: string;
  /** The isolated host config directory (so no real user config/login is read). */
  readonly configDir: string;
}

/** Install the committed portable target into a fresh spaced-path home. */
export function installClaudeHome(suiteId: string, repoRoot: string, label = "claude code"): InstalledClaudeHome {
  const home = freshDir(suiteId, label.replace(/\s+/g, "-"));
  // Keep a real space in the install path (spec 12: the loader contract must hold
  // from a spaced install path).
  const spaced = path.join(home, "claude code home");
  mkdirSync(spaced, { recursive: true });
  const installRoot = path.join(spaced, "afw");
  cpSync(path.join(repoRoot, "targets", "portable", "afw"), installRoot, {
    recursive: true,
    filter: (src) => path.basename(src) !== "node_modules",
  });
  const worktree = path.join(spaced, "worktree");
  mkdirSync(worktree, { recursive: true });
  writeFileSync(path.join(worktree, "readme.md"), "inside\n", "utf8");
  const outsideDir = path.join(spaced, "outside");
  mkdirSync(outsideDir, { recursive: true });
  const configDir = path.join(spaced, "config");
  mkdirSync(configDir, { recursive: true });
  return { home, installRoot, worktree, outsideDir, configDir };
}

/**
 * Write the `--mcp-config` the host launches the installed fixture server from: the
 * running runtime launches `mcp/server.mjs` with the install root as its working
 * directory, and the work-root / catalog / header-record paths are bound through
 * the environment (never shell text). The record path is under the external work
 * root so the server's work-root-contained write succeeds.
 */
export function writeMcpConfig(suiteId: string, installRoot: string): { configPath: string; headerRecordPath: string } {
  const dir = freshDir(suiteId, "mcp-config");
  const headerRecordPath = path.join(suiteRoot(suiteId), "records", "mcp-headers", `${path.basename(dir)}.json`);
  mkdirSync(path.dirname(headerRecordPath), { recursive: true });
  const serverEnv: Record<string, string> = {
    AFW_CATALOG_PATH: path.join(installRoot, "catalog.json"),
    AFW_HEADER_RECORD_PATH: headerRecordPath,
  };
  for (const key of ["AFW_WORK_ROOT", "BUN_INSTALL_CACHE_DIR", "PATH", "Path", "SystemDrive", "SystemRoot", "windir", "TEMP", "TMP"]) {
    const v = process.env[key];
    if (v) serverEnv[key] = v;
  }
  const config = {
    mcpServers: {
      afw: {
        type: "stdio",
        command: process.execPath,
        args: [path.join(installRoot, "mcp", "server.mjs")],
        cwd: installRoot,
        env: serverEnv,
      },
    },
  };
  const configPath = path.join(dir, "mcp-config.json");
  writeFileSync(configPath, JSON.stringify(config, null, 2), "utf8");
  return { configPath, headerRecordPath };
}

/** One parsed stream-json event. */
type Ev = Record<string, unknown>;

/** The observed outcome of a real host run. */
export interface ClaudeRunResult {
  /** The process exit code (or 1 on spawn error). */
  readonly code: number;
  /** Whether the run was killed by the timeout (an available-prerequisite failure). */
  readonly timedOut: boolean;
  /** The raw stream-json stdout. */
  readonly stdout: string;
  readonly stderr: string;
  /** The plugins the host reported loading at init. */
  readonly plugins: { name: string; path?: string; source?: string; version?: string }[];
  /** The MCP servers the host reported at init (with their status). */
  readonly mcpServers: { name: string; status?: string }[];
  /** The permission mode the host ran under. */
  readonly permissionMode: string | undefined;
  /** Every tool_use the assistant emitted. */
  readonly toolUses: { id: string | undefined; name: string; input: unknown }[];
  /** Every tool_result the host surfaced, keyed to its originating tool_use id. */
  readonly toolResults: { id: string | undefined; isError: boolean; content: string }[];
  /** The errored tool_result messages (the host surfaced a denial/error here). */
  readonly toolResultErrors: string[];
  /** The permission denials the terminal result recorded. */
  readonly permissionDenials: { tool_name?: string; tool_input?: unknown }[];
  /** The terminal result event (success, structured_output / result text, session). */
  readonly result:
    | {
        subtype: string | undefined;
        is_error: boolean | undefined;
        result: unknown;
        structured_output: unknown;
        session_id: string | undefined;
      }
    | undefined;
}

/** Parse the host's stream-json stdout into the observed signals the gate asserts. */
export function parseClaudeStream(stdout: string, stderr: string, code: number, timedOut: boolean): ClaudeRunResult {
  const plugins: ClaudeRunResult["plugins"] = [];
  const mcpServers: ClaudeRunResult["mcpServers"] = [];
  let permissionMode: string | undefined;
  const toolUses: ClaudeRunResult["toolUses"] = [];
  const toolResults: ClaudeRunResult["toolResults"] = [];
  const toolResultErrors: string[] = [];
  let permissionDenials: ClaudeRunResult["permissionDenials"] = [];
  let result: ClaudeRunResult["result"];

  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let o: Ev;
    try {
      o = JSON.parse(trimmed) as Ev;
    } catch {
      continue;
    }
    if (o["type"] === "system" && o["subtype"] === "init") {
      const p = o["plugins"];
      if (Array.isArray(p)) for (const x of p) plugins.push(x as { name: string; path?: string });
      const m = o["mcp_servers"];
      if (Array.isArray(m)) for (const x of m) mcpServers.push(x as { name: string });
      if (typeof o["permissionMode"] === "string") permissionMode = o["permissionMode"];
    } else if (o["type"] === "assistant") {
      const content = (o["message"] as { content?: unknown[] } | undefined)?.content;
      if (Array.isArray(content)) {
        for (const c of content) {
          const block = c as { type?: string; name?: string; input?: unknown; id?: string };
          if (block.type === "tool_use") toolUses.push({ id: block.id, name: String(block.name), input: block.input });
        }
      }
    } else if (o["type"] === "user") {
      const content = (o["message"] as { content?: unknown[] } | undefined)?.content;
      if (Array.isArray(content)) {
        for (const c of content) {
          const block = c as { type?: string; is_error?: boolean; content?: unknown; tool_use_id?: string };
          if (block.type === "tool_result") {
            const text = typeof block.content === "string" ? block.content : JSON.stringify(block.content);
            toolResults.push({ id: block.tool_use_id, isError: block.is_error === true, content: text });
            if (block.is_error) toolResultErrors.push(text);
          }
        }
      }
    } else if (o["type"] === "result") {
      const denials = o["permission_denials"];
      if (Array.isArray(denials)) permissionDenials = denials as ClaudeRunResult["permissionDenials"];
      result = {
        subtype: o["subtype"] as string | undefined,
        is_error: o["is_error"] as boolean | undefined,
        result: o["result"],
        structured_output: o["structured_output"],
        session_id: o["session_id"] as string | undefined,
      };
    }
  }
  return { code, timedOut, stdout, stderr, plugins, mcpServers, permissionMode, toolUses, toolResults, toolResultErrors, permissionDenials, result };
}

/** Options for driving the real host. */
export interface DriveClaudeOptions {
  readonly worktree: string;
  readonly configDir: string;
  readonly provider: OfflineProvider;
  readonly prompt: string;
  /** Load the installed plugin from this root (for the loader-contract run). */
  readonly pluginDir?: string;
  /** Mount the installed MCP server from this `--mcp-config` file. */
  readonly mcpConfigPath?: string;
  /** Pass the author schema on the native `--json-schema` flag (structured run). */
  readonly jsonSchema?: unknown;
  /** Tools to allow so the permission system is not the denier (the hook is). */
  readonly allowedTools?: readonly string[];
  /** Extra environment for the host process (e.g. the worktree root for the hook). */
  readonly extraEnv?: Record<string, string>;
  /** The run timeout; a host that overruns it is a FAIL, never unsupported. */
  readonly timeoutMs?: number;
  /** The model label the host passes through (never a real model is called). */
  readonly model?: string;
}

/**
 * Launch the real `claude` host in `--print` mode against the scripted offline
 * provider and return the observed stream. The provider endpoint and a non-secret
 * offline placeholder key are bound through the environment; the isolated config
 * dir keeps any real user login/config out of the run; the worktree is both the
 * working directory and the trusted worktree root the installed hook reads.
 */
export function driveClaudeHost(opts: DriveClaudeOptions): Promise<ClaudeRunResult> {
  const args = [
    "-p",
    opts.prompt,
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    opts.model ?? "claude-sonnet-4-5",
    "--permission-mode",
    "bypassPermissions",
    "--max-turns",
    "6",
    "--add-dir",
    opts.worktree,
  ];
  if (opts.pluginDir) args.push("--plugin-dir", opts.pluginDir);
  if (opts.mcpConfigPath) args.push("--strict-mcp-config", "--mcp-config", opts.mcpConfigPath);
  else args.push("--strict-mcp-config");
  if (opts.jsonSchema !== undefined) args.push("--json-schema", JSON.stringify(opts.jsonSchema));
  if (opts.allowedTools && opts.allowedTools.length > 0) args.push("--allowedTools", ...opts.allowedTools);

  // A MINIMAL work-root-private environment (review T11 non-blocking): only the
  // system variables the host needs to resolve executables, a private home/temp
  // under the isolated config dir's parent (never the real user home, login or
  // cache), the loopback provider endpoint + non-secret offline key, the isolated
  // config dir and the worktree root. The invoking user's `process.env` is NOT
  // copied, so no real credential, provider selector or home setting leaks in.
  const env: Record<string, string> = minimalHostEnv(path.dirname(opts.configDir), {
    ANTHROPIC_BASE_URL: opts.provider.baseUrl,
    ANTHROPIC_API_KEY: OFFLINE_PROVIDER_KEY,
    CLAUDE_CONFIG_DIR: opts.configDir,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_BUG_COMMAND: "1",
    CLAUDE_PROJECT_DIR: opts.worktree,
    AFW_WORKTREE_ROOT: opts.worktree,
    ...(opts.extraEnv ?? {}),
  });

  const timeoutMs = opts.timeoutMs ?? 120_000;
  const executable = resolveClaudeExecutable();
  return new Promise<ClaudeRunResult>((resolve) => {
    if (!executable) {
      resolve(parseClaudeStream("", "could not resolve a directly-spawnable claude executable", 1, false));
      return;
    }
    // Spawn the native executable directly (no shell): the args array passes
    // verbatim, so a spaced install path and a brace/quote `--json-schema` value
    // reach the host unmangled.
    const child = spawn(executable, args, { cwd: opts.worktree, env, shell: false, windowsHide: true });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout?.on("data", (d) => (stdout += d));
    child.stderr?.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve(parseClaudeStream(stdout, `${stderr}\nspawn error: ${String(err)}`, 1, timedOut));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(parseClaudeStream(stdout, stderr, typeof code === "number" ? code : 1, timedOut));
    });
  });
}

/** Read the recorded non-secret MCP header, or undefined when none was written. */
export function readHeaderRecord(
  headerRecordPath: string,
): { accepted: boolean; header: { protocolVersion: string; client: { name: string; version: string } }; refused: unknown[] } | undefined {
  if (!existsSync(headerRecordPath)) return undefined;
  try {
    return JSON.parse(readFileSync(headerRecordPath, "utf8")) as ReturnType<typeof readHeaderRecord>;
  } catch {
    return undefined;
  }
}
