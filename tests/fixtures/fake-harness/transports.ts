// Subprocess-backed transports that drive the fake harness command-line programs
// in this directory (spec sections 9.1, 9.7, 12). They implement the driver seams
// published by `@afw/workflow` (`ClaudeTransport`, `AcpTransport`) by spawning the
// fake `claude` and `opencode acp` stand-ins as real child processes — so the
// `claude-cli` and `acp-generic` drivers are exercised end to end over actual
// command-line programs, deterministically and offline, with no model call and no
// network. The real harness connections are proven on the Windows acceptance
// runner (task T11).
//
// Each child is spawned with `bun <cli>` so the `.mjs` programs run identically on
// Windows and Linux. The transports record every call so a fixture can assert the
// exact argv / ACP steps a driver issued.

import { listedTools, submitTool } from "../../../packages/workflow/test/support/acp-transports.ts";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as path from "node:path";
import type {
  AcpPromptReply,
  AcpTransport,
  ClaudeTransport,
  DispatchRequest,
  ResultToolDescriptor,
} from "@afw/workflow";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** The absolute path to a fake harness CLI in this directory. */
export function fakeHarnessPath(file: string): string {
  return path.join(HERE, file);
}

/**
 * The system environment variables a child runtime (`bun`/`node`) needs merely to
 * launch on this host — never a secret. The worker env is built from THIS explicit
 * allow-list plus the run-scoped values the transport passes, NOT from the whole of
 * `process.env`: a secret present in the supervisor/parent environment must not reach
 * the child (review safety non-blocking #2). On Windows the runtime needs a handful
 * of system paths to initialise; on POSIX only a minimal set.
 */
const LAUNCH_ESSENTIAL_ENV: readonly string[] =
  process.platform === "win32"
    ? [
        "SystemRoot",
        "windir",
        "SystemDrive",
        "ComSpec",
        "PATH",
        "PATHEXT",
        "TEMP",
        "TMP",
        "NUMBER_OF_PROCESSORS",
        "PROCESSOR_ARCHITECTURE",
      ]
    : ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR"];

/**
 * Build the child process environment from the explicit launch-essential allow-list
 * plus the caller-supplied run-scoped values (`extra`), so no ambient secret in the
 * parent environment is inherited by the spawned fake harness child.
 */
function childLaunchEnv(extra: Record<string, string>): Record<string, string> {
  const base: Record<string, string> = {};
  for (const key of LAUNCH_ESSENTIAL_ENV) {
    const value = process.env[key];
    if (value !== undefined) base[key] = value;
  }
  return { ...base, ...extra };
}

/**
 * Run a fake CLI under the current runtime binary and capture stdout + exit code
 * (synchronous, deterministic). `process.execPath` is the running `bun` (or Node)
 * executable, spawned directly rather than through a `bun.cmd`/`.bat` wrapper — a
 * `.cmd` target rejects arguments with shell metacharacters such as the `{` in a
 * JSON `--json-schema` value (a Node Windows mitigation), while the real binary
 * takes them verbatim. The `.mjs` programs use only runtime-neutral APIs, so they
 * run identically under either runtime and on Windows and Linux.
 */
function runCli(
  cliPath: string,
  args: readonly string[],
  opts: { cwd?: string; env?: Record<string, string>; input?: string } = {},
): { stdout: string; stderr: string; code: number } {
  const result = spawnSync(process.execPath, [cliPath, ...args], {
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    // Build the child env from an explicit launch-essential allow-list plus the
    // run-scoped values only — never the whole parent `process.env` — so a secret in
    // the supervisor/parent environment does not reach the spawned child.
    env: childLaunchEnv(opts.env ?? {}),
    ...(opts.input !== undefined ? { input: opts.input } : {}),
    encoding: "utf8",
    windowsHide: true,
  });
  return {
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    code: typeof result.status === "number" ? result.status : 1,
  };
}

/** A `ClaudeTransport` that spawns the fake `claude` CLI (`claude.mjs`). */
export class SubprocessClaudeTransport implements ClaudeTransport {
  // Declared `scripted`, the subprocess analog of the in-process ScriptedClaudeTransport:
  // `run()` still spawns a child process, but that child is the deterministic fake `claude`
  // stand-in (no model call, no network, no untrusted model-driven work), so this is not a
  // real restricted worker launch and must not require the OS-confinement boundary. `launch`
  // is consumed only by the supervisor gate; it never alters the real spawn `run()` performs.
  readonly launch = "scripted" as const;
  readonly calls: { args: string[]; prompt: string }[] = [];
  private readonly cliPath: string;
  private readonly scriptPath: string | undefined;

  constructor(opts: { cliPath?: string; scriptPath?: string } = {}) {
    this.cliPath = opts.cliPath ?? fakeHarnessPath("claude.mjs");
    this.scriptPath = opts.scriptPath;
  }

  async run(
    args: readonly string[],
    req: DispatchRequest,
  ): Promise<{ stdout: string; code: number }> {
    this.calls.push({ args: [...args], prompt: req.prompt });
    const env: Record<string, string> = {
      ...(req.workerEnv ?? {}),
      ...(this.scriptPath ? { AFW_FAKE_CLAUDE_SCRIPT: this.scriptPath } : {}),
    };
    const { stdout, code } = runCli(this.cliPath, args, { cwd: req.worktree.path, env, input: req.prompt });
    return { stdout, code };
  }
}

/** The behaviour mode the fake ACP harness runs in (selects good vs each bad reference). */
export type FakeAcpMode =
  | "good"
  | "absent-tool"
  | "text-no-tool"
  | "stale-submission"
  | "broken-injection";

/**
 * An `AcpTransport` that spawns the fake `opencode acp` CLI (`opencode-acp.mjs`).
 *
 * The transport passes the ACTUAL `session/new` result-tool descriptor (its name
 * and run/step/attempt scope) to the fake peer, which installs it as the session's
 * one-shot tool. `tools/list` and `prompt` then depend on what was installed for
 * THAT session and attempt — so a broken injection (the `broken-injection` mode,
 * where the descriptor is deliberately withheld) installs nothing and the attempt
 * fails at the authoritative live probe. The cross-invocation session state lives in
 * a caller-supplied directory under the external work root.
 */
export class SubprocessAcpTransport implements AcpTransport {
  readonly route = "acp-peer";
  // Declared `scripted`, the subprocess analog of the in-process ScriptedAcpTransport:
  // `sessionNew`/`toolsList`/`prompt` still spawn the deterministic fake `opencode acp`
  // stand-in (no model call, no network, no untrusted model-driven work), so this is not a
  // real restricted worker launch and must not require the OS-confinement boundary. `launch`
  // is consumed only by the supervisor gate; it never alters the real spawns the run performs.
  readonly launch = "scripted" as const;
  readonly events: string[] = [];
  private readonly cliPath: string;
  private readonly mode: FakeAcpMode;
  /** The inner result the fake agent submits (defaults to a `{ lines }` payload). */
  private readonly result: unknown;
  /** The directory the fake peer persists per-session installed-tool state under. */
  private readonly stateDir: string;
  /** The exact terminal text a tool-less (schema-less) turn returns, when set. */
  private readonly text: string | undefined;

  constructor(opts: { cliPath?: string; mode?: FakeAcpMode; result?: unknown; stateDir: string; text?: string }) {
    this.cliPath = opts.cliPath ?? fakeHarnessPath("opencode-acp.mjs");
    this.mode = opts.mode ?? "good";
    this.result = opts.result;
    this.stateDir = opts.stateDir;
    this.text = opts.text;
  }

  private env(extra: Record<string, string> = {}): Record<string, string> {
    return { AFW_FAKE_ACP_MODE: this.mode, AFW_FAKE_ACP_STATE_DIR: this.stateDir, ...extra };
  }

  async sessionNew(
    descriptor: ResultToolDescriptor | undefined,
    request: DispatchRequest,
  ): Promise<{ sessionId: string; reportedTools: string[] }> {
    // Pass the ACTUAL injected descriptor to the peer so it installs the one-shot
    // result tool for this session+attempt — UNLESS this run models a broken
    // injection, in which case the descriptor is withheld and nothing is installed.
    const inject =
      !descriptor || this.mode === "broken-injection"
        ? {}
        : {
            AFW_FAKE_ACP_INJECT_TOOL: descriptor.name,
            AFW_FAKE_ACP_ENDPOINT: descriptor.endpoint!,
            AFW_FAKE_ACP_INJECT_RUNID: descriptor.scope.runId,
            AFW_FAKE_ACP_INJECT_STEPID: descriptor.scope.stepId,
            AFW_FAKE_ACP_INJECT_ATTEMPTID: descriptor.scope.attemptId,
          };
    this.events.push(
      `session/new injected=${!descriptor || this.mode === "broken-injection" ? "<none>" : descriptor.name} ` +
        `attempt=${request.attemptId}`,
    );
    const { stdout } = runCli(this.cliPath, ["session-new"], { env: this.env(inject) });
    return JSON.parse(stdout.trim()) as { sessionId: string; reportedTools: string[] };
  }

  async setConfigOption(sessionId:string,want:{model:string;effort:string}) {
    const {stdout}=runCli(this.cliPath,["config",want.model,want.effort],{env:this.env({ AFW_FAKE_ACP_SESSION_ID:sessionId })});
    return JSON.parse(stdout.trim()) as {applied:true;model:string;effort:string};
  }

  async toolsList(sessionId: string): Promise<string[]> {
    this.events.push(`tools/list ${sessionId}`);
    const { stdout } = runCli(this.cliPath, ["tools-list"], {
      env: this.env({ AFW_FAKE_ACP_SESSION_ID: sessionId }),
    });
    const parsed = JSON.parse(stdout.trim()) as { tools: string[]; endpoint?:string };
    return parsed.endpoint ? parsed.tools.filter(name => listedTools(parsed.endpoint!).includes(name)) : [];
  }

  async prompt(sessionId: string, req: DispatchRequest): Promise<AcpPromptReply> {
    this.events.push(`prompt ${sessionId} attempt=${req.attemptId}`);
    // The submission binding is NOT re-supplied here: the peer submits under the
    // scope it actually installed for this session, so the submission depends on the
    // injected tool rather than on values the transport echoes back.
    const env = this.env({
      AFW_FAKE_ACP_SESSION_ID: sessionId,
      AFW_FAKE_ACP_PROMPT: req.prompt,
      ...(this.result !== undefined ? { AFW_FAKE_ACP_RESULT: JSON.stringify(this.result) } : {}),
      ...(this.text !== undefined ? { AFW_FAKE_ACP_TEXT: this.text } : {}),
    });
    const { stdout } = runCli(this.cliPath, ["prompt"], { env });
    const reply = JSON.parse(stdout.trim()) as AcpPromptReply & {endpoint?:string};
    if(reply.kind === "result-tool" && reply.endpoint) await submitTool(reply.endpoint,reply.envelope);
    return reply;
  }
}
