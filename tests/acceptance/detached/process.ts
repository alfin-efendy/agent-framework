// Real child processes for the detached-client proof (spec 8.4).
//
// Every creator, second client and the isolated service run as SEPARATE OS processes.
// Bearer material crosses a process boundary only on the inherited private control
// pipe (descriptor 3, the `AFW_CONTROL_FD` convention of `scripts/private-control.ts`):
// the proof writes a private input frame there and acknowledges each private delivery
// with its receipt. Bearer values never appear in argv, in the environment or in a
// log; every captured stdout/stderr stream is kept so the leg can scan it for leaks.

import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import * as path from "node:path";
import type { Duplex } from "node:stream";

/** How a child process ended. */
export interface ChildExit {
  readonly code: number | null;
  readonly signal: string | null;
}

/** The system variables a child needs to resolve and run executables (no credential, no user state). */
const SYSTEM_ENV_KEYS = ["PATH", "Path", "SystemDrive", "SystemRoot", "windir", "ComSpec", "PATHEXT"] as const;

/**
 * The minimal environment every proof child runs with: the isolated work root, a
 * private home and temp under it, and the allow-listed system variables. Nothing else
 * from the invoking environment (no credential, no `AFW_CONTROL_*`, no `GIT_*`).
 */
export function isolatedEnv(workRoot: string, extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  const home = path.join(workRoot, "home");
  const tmp = path.join(workRoot, "tmp");
  mkdirSync(home, { recursive: true });
  mkdirSync(tmp, { recursive: true });
  const env: Record<string, string> = {};
  for (const key of SYSTEM_ENV_KEYS) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return { ...env, HOME: home, USERPROFILE: home, TEMP: tmp, TMP: tmp, TMPDIR: tmp, AFW_WORK_ROOT: workRoot, ...extra };
}

/**
 * One tracked child process with its captured output and private-pipe deliveries.
 *
 * A child counts as ended only once its streams are drained. The OS reports the process
 * gone (`exit`) separately from its stdio pipes reaching end of file (`close`), and the
 * two can arrive in either order: on Windows, when this process's event loop did not run
 * between a child's last write and its exit (a busy or descheduled reader under machine
 * load), Bun dispatches `exit` BEFORE the output already waiting in the pipe. Reading
 * the captured output on `exit` then misses the child's last lines. So `exited`,
 * `waitExit`, `exitStatus` and the "ended before" check of `waitFor` all wait for
 * `close`; only `alive` (is the OS process still running?) follows `exit`.
 */
export class TrackedChild {
  readonly label: string;
  readonly process: ChildProcess;
  /** Values the child delivered on its private pipe (bearer-bearing; in memory only, never logged). */
  readonly received: unknown[] = [];
  /** Resolves once the process ended AND every one of its stdio streams was drained and closed. */
  readonly exited: Promise<ChildExit>;
  private out = "";
  private err = "";
  /** The OS process ended (`exit`); its output may still be in flight. */
  private ended: ChildExit | undefined;
  /** The process ended and its streams were drained (`close`): the captured output is complete. */
  private exit: ChildExit | undefined;
  private readonly lineListeners = new Set<(line: string) => void>();
  private readonly changeListeners = new Set<() => void>();
  private partial = "";

  constructor(label: string, child: ChildProcess) {
    this.label = label;
    this.process = child;
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      this.out += chunk;
      this.partial += chunk;
      for (let nl = this.partial.indexOf("\n"); nl !== -1; nl = this.partial.indexOf("\n")) {
        const line = this.partial.slice(0, nl).replace(/\r$/, "");
        this.partial = this.partial.slice(nl + 1);
        for (const listener of this.lineListeners) listener(line);
      }
      this.changed();
    });
    child.stderr?.on("data", (chunk: string) => {
      this.err += chunk;
      this.changed();
    });
    this.exited = new Promise<ChildExit>((resolve) => {
      let settled = false;
      const done = (exit: ChildExit) => {
        if (settled) return;
        settled = true;
        this.ended ??= exit;
        this.exit = exit;
        this.changed();
        resolve(exit);
      };
      child.once("exit", (code, signal) => {
        this.ended ??= { code, signal };
        this.changed();
      });
      // `close` follows the end of the process and of every stdio stream; the exit status
      // is the one the OS reported on `exit` (the same values `close` carries).
      child.once("close", (code, signal) => done(this.ended ?? { code, signal }));
      child.once("error", () => done({ code: null, signal: "spawn-error" }));
    });
  }

  get pid(): number | undefined {
    return this.process.pid;
  }
  get stdout(): string {
    return this.out;
  }
  get stderr(): string {
    return this.err;
  }
  /** Whether the OS process is still running (its output may be in flight after it ended). */
  get alive(): boolean {
    return this.ended === undefined;
  }
  /** The exit status, once the process ended AND its output was drained (undefined until then). */
  get exitStatus(): ChildExit | undefined {
    return this.exit;
  }

  /** Subscribe to complete stdout lines. */
  onLine(listener: (line: string) => void): () => void {
    this.lineListeners.add(listener);
    return () => this.lineListeners.delete(listener);
  }

  /** Notify waiters that output, deliveries or the exit status changed. */
  changed(): void {
    for (const listener of [...this.changeListeners]) listener();
  }

  /** Wait until `predicate` holds (re-checked on every change), or fail after `timeoutMs`. */
  waitFor(predicate: () => boolean, timeoutMs: number, what: string): Promise<void> {
    if (predicate()) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const check = () => {
        if (predicate()) {
          cleanup();
          resolve();
        } else if (this.exit !== undefined) {
          // The process ended and its output was drained without satisfying the predicate
          // (never judged on `exit` alone: the last lines may still be in the pipe then).
          cleanup();
          if (predicate()) resolve();
          else reject(new Error(`${this.label} exited (${this.exit.code ?? this.exit.signal}) before ${what}`));
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`${this.label}: timed out waiting for ${what}`));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        this.changeListeners.delete(check);
      };
      this.changeListeners.add(check);
    });
  }

  /** Wait for the process to end with its output drained, failing after `timeoutMs`. */
  async waitExit(timeoutMs: number): Promise<ChildExit> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.exited,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(this.ended === undefined
            ? `${this.label}: did not exit within ${timeoutMs}ms`
            : `${this.label}: exited, but its output streams did not close within ${timeoutMs}ms`)), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Kill the process (SIGKILL; TerminateProcess on Windows) and wait until the OS
   * reports it dead and its output is drained (so a scan after the kill sees every byte
   * it wrote). Reports whether it was still alive when the kill was sent.
   */
  async kill(timeoutMs = 10_000): Promise<{ readonly wasAlive: boolean; readonly exit: ChildExit }> {
    const wasAlive = this.alive;
    if (wasAlive) {
      try { this.process.kill("SIGKILL"); } catch { /* already gone */ }
    }
    const exit = await this.waitExit(timeoutMs);
    return { wasAlive, exit };
  }
}

/** Every child a leg starts, so all of them are reaped and all streams are scanned. */
export class ChildPool {
  private readonly children: TrackedChild[] = [];

  track(child: TrackedChild): TrackedChild {
    this.children.push(child);
    return child;
  }

  /** Every captured stream (stdout and stderr of each child). */
  streams(): string[] {
    return this.children.flatMap((child) => [child.stdout, child.stderr]);
  }

  /** Kill every child that is still alive and wait for each to end. */
  async killAll(): Promise<void> {
    await Promise.all(this.children.map((child) => child.kill().catch(() => undefined)));
  }
}

export interface SpawnOptions {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

/** Spawn a child without a private pipe (stdin ignored, stdout/stderr captured). */
export function spawnPlain(pool: ChildPool, label: string, argv: readonly string[], options: SpawnOptions): TrackedChild {
  const [command, ...args] = argv;
  if (!command) throw new Error("no command to spawn");
  const child = spawn(command, args, {
    cwd: options.cwd, env: { ...options.env }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  return pool.track(new TrackedChild(label, child));
}

/**
 * Spawn a child with duplex private control on inherited descriptor 3. `input` (when
 * given) is the private input frame the child reads first; every private delivery is
 * recorded in `received` and acknowledged with its receipt unless `accept` returns
 * false. Stdin stays a pipe (the MCP stdio channel); stdout/stderr are captured.
 */
export function spawnPrivate(
  pool: ChildPool, label: string, argv: readonly string[], options: SpawnOptions,
  input?: Readonly<Record<string, string>>, accept?: (value: unknown) => boolean,
): TrackedChild {
  const [command, ...args] = argv;
  if (!command) throw new Error("no command to spawn");
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: { ...options.env, AFW_CONTROL_FD: "3" },
    stdio: ["pipe", "pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const tracked = pool.track(new TrackedChild(label, child));
  const control = child.stdio[3] as Duplex | null;
  if (!control) throw new Error(`${label}: the private control pipe was not created`);
  control.on("error", () => {});
  control.setEncoding("utf8");
  let buffer = "";
  control.on("data", (chunk: string) => {
    buffer += chunk;
    for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      let message: { receipt?: unknown; value?: unknown };
      try { message = JSON.parse(line) as { receipt?: unknown; value?: unknown }; } catch { continue; }
      if (typeof message.receipt !== "string") continue;
      tracked.received.push(message.value);
      if (accept?.(message.value) !== false) control.write(JSON.stringify({ receipt: message.receipt }) + "\n");
      tracked.changed();
    }
  });
  if (input !== undefined) control.write(JSON.stringify(input) + "\n");
  return tracked;
}

/** The bound on `exitFlushed` waiting for a stream that can no longer complete a write. */
const FLUSH_BOUND_MS = 5_000;

/**
 * End THIS process with `code` only after everything it already wrote to stdout and
 * stderr was handed to the OS. A child entry of the proof prints its observations and
 * then exits; `process.exit` does not wait for a write still pending, so the last
 * observation could be dropped. A stream completes its writes in order, so an empty
 * write's callback runs only once every earlier write on that stream completed. A stream
 * whose reader is gone does not hold the exit: its callback receives the error, and the
 * bound ends the process if a callback never comes (the bound is not the flush).
 */
export function exitFlushed(code: number): void {
  process.exitCode = code;
  const bound = setTimeout(() => process.exit(code), FLUSH_BOUND_MS);
  const flushed = (stream: NodeJS.WriteStream) => new Promise<void>((resolve) => {
    try { stream.write("", () => resolve()); } catch { resolve(); }
  });
  void Promise.all([flushed(process.stdout), flushed(process.stderr)]).then(() => {
    clearTimeout(bound);
    process.exit(code);
  });
}

/** Sleep without holding the event loop open beyond the delay. */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Poll `probe` until it returns a value, or fail after `timeoutMs`. */
export async function poll<T>(probe: () => T | undefined | Promise<T | undefined>, timeoutMs: number, what: string, intervalMs = 25): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(intervalMs);
  }
}
