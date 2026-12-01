// Live installs for the hosts that consume the portable root (Cursor, Copilot CLI)
// and for the native Antigravity and Pi roots, plus the Cursor generic-ACP path.
//
// Every install runs against an isolated home under the work root; the commands
// are started from argument lists (no shell text carries a path) and no credential
// is read or written.

import { cpSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { runProcess, type ProcessResult } from "../harness/process.ts";

/** A recorded install command: its argv and exit (never its environment). */
export interface InstallStep {
  readonly argv: readonly string[];
  readonly code: number | null;
}

/** An install outcome. */
export type InstallOutcome =
  | { readonly status: "installed"; readonly installedRoot: string; readonly steps: readonly InstallStep[] }
  | { readonly status: "absent"; readonly steps: readonly InstallStep[] }
  | { readonly status: "failed"; readonly reason: string; readonly steps: readonly InstallStep[] };

function step(argv: readonly string[], result: ProcessResult): InstallStep {
  return { argv, code: result.code };
}

/** Copy a committed root (verbatim, no links, no `node_modules`) to `dest`. */
function copyRoot(targetRoot: string, dest: string): void {
  mkdirSync(join(dest, ".."), { recursive: true });
  cpSync(targetRoot, dest, { recursive: true, verbatimSymlinks: false, filter: (src) => src.split(/[\\/]/).pop() !== "node_modules" });
}

// ---- Cursor --------------------------------------------------------------------

/** Cursor's local plugin directory under a user home. */
export function cursorLocalPluginDir(userHome: string, pluginId: string): string {
  return join(userHome, ".cursor", "plugins", "local", pluginId);
}

/**
 * Install the portable root as a Cursor local plugin: a verbatim copy into
 * `<home>/.cursor/plugins/local/<plugin>` (Cursor loads a local plugin only from a
 * real directory inside that folder, so the copy is never a link).
 */
export function installIntoCursor(opts: { readonly targetRoot: string; readonly userHome: string; readonly pluginId: string }): InstallOutcome {
  const installedRoot = cursorLocalPluginDir(opts.userHome, opts.pluginId);
  copyRoot(opts.targetRoot, installedRoot);
  return { status: "installed", installedRoot, steps: [] };
}

/**
 * The Cursor generic-ACP path: the Cursor agent CLI speaks the Agent Client
 * Protocol over stdio when started with the `acp` subcommand, so `acp-generic`
 * reaches Cursor as a NAMED peer with this launch. It loads the plugins installed
 * in Cursor's local plugin directory (the portable root, installed above). Cursor
 * has no pinned harness slot, so until a contract change covers the peer its probe
 * rows are withheld on `route.acp-generic.peer`.
 */
export const CURSOR_GENERIC_ACP_PATH = Object.freeze({
  peer: "cursor-agent-acp",
  command: "cursor-agent",
  args: Object.freeze(["acp"]) as readonly string[],
  transport: "stdio" as const,
  driver: "acp-generic" as const,
  installRoot: "targets/portable/afw",
  install: "installIntoCursor",
  withheldOn: "route.acp-generic.peer" as const,
});

// ---- Copilot CLI -----------------------------------------------------------------

/**
 * Install the portable root into Copilot CLI from a local path:
 * `copilot plugin install <root>`, with `COPILOT_HOME` (the whole Copilot
 * configuration directory) set to an isolated directory by the caller.
 */
export async function installIntoCopilot(opts: { readonly targetRoot: string; readonly env: Readonly<Record<string, string>>; readonly cwd: string; readonly command?: string }): Promise<InstallOutcome> {
  if (!opts.env["COPILOT_HOME"]) return { status: "failed", reason: "COPILOT_HOME must isolate the Copilot configuration directory", steps: [] };
  const argv = ["plugin", "install", opts.targetRoot];
  const result = await runProcess(opts.command ?? "copilot", argv, { cwd: opts.cwd, env: opts.env, timeoutMs: 180_000 });
  if (result.spawnError) return { status: "absent", steps: [step(argv, result)] };
  if (result.code !== 0) return { status: "failed", reason: `copilot plugin install exited ${String(result.code)}`, steps: [step(argv, result)] };
  return { status: "installed", installedRoot: join(opts.env["COPILOT_HOME"]!, "installed-plugins"), steps: [step(argv, result)] };
}

// ---- Antigravity -------------------------------------------------------------------

/** Install the native Antigravity root from a local directory (`agy plugin install <dir>`). */
export async function installIntoAntigravity(opts: { readonly targetRoot: string; readonly env: Readonly<Record<string, string>>; readonly cwd: string; readonly command?: string }): Promise<InstallOutcome> {
  // The host installs under the user home; the caller must name an isolated one.
  if (!opts.env["HOME"] && !opts.env["USERPROFILE"]) {
    return { status: "failed", reason: "HOME must name an isolated home; the install never touches the operator's own", steps: [] };
  }
  const argv = ["plugin", "install", opts.targetRoot];
  const result = await runProcess(opts.command ?? "agy", argv, { cwd: opts.cwd, env: opts.env, timeoutMs: 180_000 });
  if (result.spawnError) return { status: "absent", steps: [step(argv, result)] };
  if (result.code !== 0) return { status: "failed", reason: `agy plugin install exited ${String(result.code)}`, steps: [step(argv, result)] };
  const home = opts.env["HOME"] ?? opts.env["USERPROFILE"] ?? "";
  return { status: "installed", installedRoot: join(home, ".gemini", "config", "plugins", "afw"), steps: [step(argv, result)] };
}

/** The live Antigravity validator outcome. */
export type AntigravityValidateOutcome =
  | { readonly status: "absent" }
  | { readonly status: "valid" | "invalid"; readonly errors: readonly string[]; readonly warnings: readonly string[] };

/** Interpret `agy plugin validate --strict --json` (pure; strict means warnings fail). */
export function interpretAntigravityValidate(code: number | null, stdout: string): Exclude<AntigravityValidateOutcome, { status: "absent" }> {
  let report: { findings?: unknown };
  try {
    const start = stdout.indexOf("{");
    report = JSON.parse(start >= 0 ? stdout.slice(start) : stdout) as typeof report;
  } catch {
    return { status: "invalid", errors: ["the host's validation answer was not JSON"], warnings: [] };
  }
  const findings = Array.isArray(report.findings) ? (report.findings as Record<string, unknown>[]) : [];
  const describe = (f: Record<string, unknown>) => `${String(f.file ?? "?")}: ${String(f.message ?? "")}`;
  const errors = findings.filter((f) => f.severity === "error").map(describe);
  const warnings = findings.filter((f) => f.severity === "warning").map(describe);
  return { status: code === 0 && errors.length === 0 && warnings.length === 0 ? "valid" : "invalid", errors, warnings };
}

/** Run the host's own strict validator over a root. */
export async function runAntigravityValidate(opts: { readonly root: string; readonly env: Readonly<Record<string, string>>; readonly cwd: string; readonly command?: string }): Promise<AntigravityValidateOutcome> {
  const result = await runProcess(opts.command ?? "agy", ["plugin", "validate", "--strict", "--json", opts.root], { cwd: opts.cwd, env: opts.env, timeoutMs: 180_000 });
  if (result.spawnError) return { status: "absent" };
  return interpretAntigravityValidate(result.code, result.stdout);
}

// ---- Pi ------------------------------------------------------------------------------

/**
 * Install the native Pi root as a local package into an isolated agent directory
 * (`pi install <root> --agent-dir <dir>`; a local package is loaded from its path).
 */
export async function installIntoPi(opts: { readonly targetRoot: string; readonly agentDir: string; readonly env: Readonly<Record<string, string>>; readonly cwd: string; readonly command?: string }): Promise<InstallOutcome> {
  mkdirSync(opts.agentDir, { recursive: true });
  const argv = ["install", opts.targetRoot, "--agent-dir", opts.agentDir];
  const result = await runProcess(opts.command ?? "pi", argv, { cwd: opts.cwd, env: opts.env, timeoutMs: 180_000 });
  if (result.spawnError) return { status: "absent", steps: [step(argv, result)] };
  if (result.code !== 0) return { status: "failed", reason: `pi install exited ${String(result.code)}`, steps: [step(argv, result)] };
  return { status: "installed", installedRoot: opts.targetRoot, steps: [step(argv, result)] };
}
