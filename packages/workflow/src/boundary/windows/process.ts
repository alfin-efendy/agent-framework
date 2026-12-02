// A confined child as the launcher's `ConfinedProcess`: its stdout as an async
// iterable, its stdin as an awaited writer, its exit code, and `cancel()` which
// terminates the WHOLE restricted job (the process tree cannot break away).
//
// The supervisor's pipe ends are nonblocking, so the pump polls them on a short timer
// instead of blocking the event loop. Standard error is drained and discarded (a
// worker's diagnostics never reach a journal unredacted). Every handle the wrapper owns
// is closed exactly once.

import type { ConfinedProcess } from "../os-launcher.ts";
import type { WindowsApi, WinHandle } from "./win-api.ts";

const POLL_MS = 5;
const CHUNK = 64 * 1024;
/** After the process exits, how long the pump keeps draining stdout held open by a lingering descendant. */
const EXIT_DRAIN_MS = 2_000;

export interface ProcessHandles {
  readonly process: WinHandle;
  readonly pid: number;
  readonly stdin: WinHandle;
  readonly stdout: WinHandle;
  readonly stderr: WinHandle;
  readonly job: WinHandle;
}

export interface ObservedProcess extends ConfinedProcess {
  readonly pid: number;
}

/**
 * `cancel` scope: `job` (the default) terminates the WHOLE restricted job; `process` ends
 * this process only (a route-exercise process sharing a live stage job with the probe).
 */
export interface ConfinedProcessOptions {
  readonly cancel?: "job" | "process";
}

export function confinedProcess(api: WindowsApi, handles: ProcessHandles, onSettled?: (exitCode: number) => void,
  options: ConfinedProcessOptions = {}): ObservedProcess {
  const queue: Uint8Array[] = [];
  let ended = false;
  let failure: Error | undefined;
  let wake: (() => void) | undefined;
  let stdinOpen = true;
  let closed = false;
  let exitAt: number | undefined;
  let exitCode: number | undefined;
  let resolveExit!: (code: number) => void;
  let rejectExit!: (error: Error) => void;
  const exited = new Promise<number>((resolve, reject) => { resolveExit = resolve; rejectExit = reject; });
  exited.catch(() => undefined);

  const notify = () => { const w = wake; wake = undefined; w?.(); };
  const closeOnce = (handle: WinHandle) => { try { api.closeHandle(handle); } catch { /* already closed */ } };
  function finish(code: number | Error): void {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    if (stdinOpen) { stdinOpen = false; closeOnce(handles.stdin); }
    closeOnce(handles.stdout);
    closeOnce(handles.stderr);
    closeOnce(handles.process);
    ended = true;
    if (code instanceof Error) { failure = code; rejectExit(code); }
    else { resolveExit(code); onSettled?.(code); }
    notify();
  }
  function pump(): void {
    if (closed) return;
    try {
      let stdoutEof = false;
      for (let i = 0; i < 16; i++) {
        const chunk = api.readPipe(handles.stdout, CHUNK);
        if (chunk === "eof") { stdoutEof = true; break; }
        if (chunk.length === 0) break;
        queue.push(chunk.slice());
        notify();
      }
      for (let i = 0; i < 16; i++) {
        const chunk = api.readPipe(handles.stderr, CHUNK);
        if (chunk === "eof" || chunk.length === 0) break;
      }
      if (exitCode === undefined) {
        const code = api.exitCode(handles.process);
        if (code !== undefined) { exitCode = code; exitAt = Date.now(); }
      }
      if (exitCode !== undefined && (stdoutEof || Date.now() - exitAt! > EXIT_DRAIN_MS)) finish(exitCode);
    } catch (error) {
      finish(error as Error);
    }
  }
  const timer = setInterval(pump, POLL_MS);

  async function* stdout(): AsyncGenerator<Uint8Array> {
    for (;;) {
      if (queue.length) { yield queue.shift()!; continue; }
      if (ended) {
        if (failure) throw failure;
        return;
      }
      await new Promise<void>((resolve) => { wake = resolve; });
    }
  }

  return {
    pid: handles.pid,
    stdout: stdout(),
    stdin: {
      async write(bytes: Uint8Array) {
        let offset = 0;
        while (offset < bytes.length) {
          if (!stdinOpen || closed) throw new Error("The confined child's input is closed");
          const accepted = api.writePipe(handles.stdin, bytes.subarray(offset));
          if (accepted === "closed") throw new Error("The confined child closed its input");
          offset += accepted;
          if (accepted === 0) await Bun.sleep(POLL_MS);
        }
      },
      async end() {
        if (!stdinOpen) return;
        stdinOpen = false;
        closeOnce(handles.stdin);
      },
    },
    exited,
    async cancel() {
      if (closed) return;
      if (options.cancel === "process") {
        try { api.terminateProcess(handles.process, 1); } catch { /* the process already ended */ }
        return;
      }
      try { api.terminateJob(handles.job, 1); } catch { /* the job already ended */ }
    },
  };
}

/** Read newline-delimited JSON messages from a confined child (the probe protocol). */
export class LineChannel {
  readonly #iterator: AsyncIterator<Uint8Array>;
  readonly #decoder = new TextDecoder();
  #buffer = "";
  constructor(private readonly child: ConfinedProcess) {
    this.#iterator = child.stdout[Symbol.asyncIterator]();
  }
  async send(message: unknown): Promise<void> {
    await this.child.stdin.write(new TextEncoder().encode(JSON.stringify(message) + "\n"));
  }
  async next(timeoutMs: number): Promise<Record<string, unknown>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const newline = this.#buffer.indexOf("\n");
      if (newline >= 0) {
        const line = this.#buffer.slice(0, newline);
        this.#buffer = this.#buffer.slice(newline + 1);
        if (!line.trim()) continue;
        const parsed: unknown = JSON.parse(line);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("The probe sent a malformed message");
        return parsed as Record<string, unknown>;
      }
      if (this.#buffer.length > 1 << 20) throw new Error("The probe message exceeds the size limit");
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("The probe did not answer in time");
      let timer: ReturnType<typeof setTimeout> | undefined;
      const result = await Promise.race([
        this.#iterator.next(),
        new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), remaining); }),
      ]);
      clearTimeout(timer);
      if (result === "timeout") throw new Error("The probe did not answer in time");
      if (result.done) throw new Error("The probe exited before answering");
      this.#buffer += this.#decoder.decode(result.value, { stream: true });
    }
  }
  async call(message: Record<string, unknown>, timeoutMs = 30_000): Promise<Record<string, unknown>> {
    await this.send(message);
    return this.next(timeoutMs);
  }
}

/** Read raw text lines from a confined child (a harness's own output, never parsed here). */
export class LineReader {
  readonly #iterator: AsyncIterator<Uint8Array>;
  readonly #decoder = new TextDecoder();
  #buffer = "";
  #ended = false;
  constructor(child: ConfinedProcess) {
    this.#iterator = child.stdout[Symbol.asyncIterator]();
  }
  /** The next line (without its line ending), `eof` once the output is closed, or `timeout`. */
  async next(timeoutMs: number): Promise<string | "eof" | "timeout"> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    for (;;) {
      const newline = this.#buffer.indexOf("\n");
      if (newline >= 0) {
        const line = this.#buffer.slice(0, newline).replace(/\r$/, "");
        this.#buffer = this.#buffer.slice(newline + 1);
        return line;
      }
      if (this.#ended) {
        if (this.#buffer) { const rest = this.#buffer; this.#buffer = ""; return rest.replace(/\r$/, ""); }
        return "eof";
      }
      if (this.#buffer.length > 1 << 20) throw new Error("The harness output line exceeds the size limit");
      const remaining = deadline - Date.now();
      if (remaining <= 0) return "timeout";
      let timer: ReturnType<typeof setTimeout> | undefined;
      const result = await Promise.race([
        this.#iterator.next(),
        new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), remaining); }),
      ]);
      clearTimeout(timer);
      if (result === "timeout") return "timeout";
      if (result.done) { this.#ended = true; continue; }
      this.#buffer += this.#decoder.decode(result.value, { stream: true });
    }
  }
}
