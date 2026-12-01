// Harness process helpers for the install, validator and loader steps.
//
// Every harness command is resolved on the PATH of the environment it runs in. A
// Windows package-manager shim (`.cmd` / `.bat`) cannot be spawned directly, so it
// is launched through `cmd.exe` with every argument quoted; elsewhere the argv is
// passed as an array with no shell. The whole process tree is killed on timeout.
// Nothing here reads or forwards a credential: callers build the child environment
// explicitly (an allowlist plus an isolated home), and the helpers never log it.

import { spawn, spawnSync } from "node:child_process";

/** The result of one harness invocation. */
export interface ProcessResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  /** True when the binary could not be started at all (absent or not executable). */
  readonly spawnError: boolean;
}

/** Options for one harness invocation. */
export interface ProcessOptions {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly stdin?: string;
}

/** The PATH value of an environment (Windows spells it `Path` as often as `PATH`). */
function pathOf(env: Readonly<Record<string, string>>): string | undefined {
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === "PATH") return value;
  }
  return undefined;
}

/**
 * Resolve a harness command on the environment's PATH. Returns the absolute path of
 * the executable or shim, or `undefined` when it is absent (the honest
 * `harness.<h>.installed` prerequisite, never a pass).
 */
export function resolveCommand(command: string, env: Readonly<Record<string, string>>): string | undefined {
  try {
    const path = pathOf(env);
    const found = Bun.which(command, path !== undefined ? { PATH: path } : undefined);
    return found ?? undefined;
  } catch {
    return undefined;
  }
}

/** Quote one argument for a `cmd.exe` command line (spaces, quotes, metacharacters). */
export function quoteForCmd(arg: string): string {
  if (arg.length > 0 && !/[\s"^&|<>()%!]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '""')}"`;
}

/** Whether a resolved executable must be launched through `cmd.exe`. */
function needsCmdShell(resolved: string): boolean {
  return process.platform === "win32" && /\.(cmd|bat)$/i.test(resolved);
}

/** Kill a process tree (best effort): `taskkill /T` on Windows, the group elsewhere. */
function killTree(pid: number | undefined, detached: boolean): void {
  if (pid === undefined) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } else if (detached) {
      process.kill(-pid, "SIGKILL");
    } else {
      process.kill(pid, "SIGKILL");
    }
  } catch {
    // already gone
  }
}

/**
 * Run a harness command to completion, capturing stdout and stderr. An absent
 * command yields `spawnError: true` without launching anything.
 */
export function runProcess(command: string, args: readonly string[], opts: ProcessOptions): Promise<ProcessResult> {
  const resolved = resolveCommand(command, opts.env);
  if (!resolved) {
    return Promise.resolve({ code: null, stdout: "", stderr: `${command}: not found on PATH`, timedOut: false, spawnError: true });
  }
  return new Promise<ProcessResult>((resolvePromise) => {
    const viaCmd = needsCmdShell(resolved);
    const detached = process.platform !== "win32";
    let child;
    try {
      child = viaCmd
        ? spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${[resolved, ...args].map(quoteForCmd).join(" ")}"`], {
            cwd: opts.cwd, env: { ...opts.env }, windowsHide: true, windowsVerbatimArguments: true,
          })
        : spawn(resolved, [...args], { cwd: opts.cwd, env: { ...opts.env }, windowsHide: true, detached });
    } catch (err) {
      resolvePromise({ code: null, stdout: "", stderr: (err as Error).message, timedOut: false, spawnError: true });
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr?.on("data", (chunk: string) => { stderr += chunk; });
    try {
      if (opts.stdin !== undefined) child.stdin?.write(opts.stdin);
      child.stdin?.end();
    } catch {
      // stdin already closed
    }
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid, detached);
    }, opts.timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolvePromise({ code: null, stdout, stderr: `${stderr}\n${err.message}`, timedOut, spawnError: true });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr, timedOut, spawnError: false });
    });
  });
}

/** A long-lived child speaking line-delimited JSON on stdio (an app-server or RPC mode). */
export interface LineChild {
  /** Write one line (a JSON value is serialized). */
  send(value: unknown): void;
  /** Register a handler for each complete stdout line. */
  onLine(handler: (line: string) => void): void;
  /** Collected stderr so far (diagnostics only; never parsed for decisions). */
  stderr(): string;
  /** Kill the child and its tree. */
  close(): void;
  /** Resolves when the child exits. */
  readonly exited: Promise<number | null>;
}

/** Start a line-oriented child; returns `undefined` when the command is absent. */
export function startLineChild(command: string, args: readonly string[], opts: Omit<ProcessOptions, "timeoutMs" | "stdin">): LineChild | undefined {
  const resolved = resolveCommand(command, opts.env);
  if (!resolved) return undefined;
  const viaCmd = needsCmdShell(resolved);
  const detached = process.platform !== "win32";
  const child = viaCmd
    ? spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${[resolved, ...args].map(quoteForCmd).join(" ")}"`], {
        cwd: opts.cwd, env: { ...opts.env }, windowsHide: true, windowsVerbatimArguments: true,
      })
    : spawn(resolved, [...args], { cwd: opts.cwd, env: { ...opts.env }, windowsHide: true, detached });
  const handlers: ((line: string) => void)[] = [];
  let buffer = "";
  let errText = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    buffer += chunk;
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, "");
      buffer = buffer.slice(index + 1);
      if (line.trim().length === 0) continue;
      for (const handler of handlers) handler(line);
    }
  });
  child.stderr?.on("data", (chunk: string) => { errText += chunk; });
  const exited = new Promise<number | null>((resolveExit) => {
    child.on("close", (code) => resolveExit(code));
    child.on("error", () => resolveExit(null));
  });
  return {
    send: (value) => {
      child.stdin?.write((typeof value === "string" ? value : JSON.stringify(value)) + "\n");
    },
    onLine: (handler) => { handlers.push(handler); },
    stderr: () => errText,
    close: () => {
      try { child.stdin?.end(); } catch { /* closed */ }
      killTree(child.pid, detached);
    },
    exited,
  };
}

/** Extract the first `x.y.z` version token from a `--version` output line. */
export function parseVersion(text: string): string | undefined {
  const match = text.match(/(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/);
  return match ? match[1] : undefined;
}
