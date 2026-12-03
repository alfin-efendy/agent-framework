// The job watcher's own thread (Round D, W1): it blocks on the turn job's completion port and opens
// every new member THE MOMENT the OS reports it, independent of the observer's event loop, so a
// short-lived member cannot exit and lose its process id before the observer holds a handle to it.
// Each handle it opens is process-wide: the observer's thread receives it and holds it. A member it
// cannot open (or whose identifying facts it cannot read) is reported as such: a gap.

import { JOB_MESSAGE } from "./win-api.ts";
import { windowsApi } from "./ffi.ts";

declare const self: { onmessage: ((event: MessageEvent) => void) | null; postMessage(message: unknown): void };

let port: bigint | undefined;
let draining = false;
let stopped = false;

self.onmessage = (event: MessageEvent) => {
  const data = event.data as { port?: string; drain?: true; stop?: true };
  if (data.port !== undefined && port === undefined) { port = BigInt(data.port); void watch(); }
  else if (data.drain) draining = true;
  else if (data.stop) stopped = true;
};

async function watch(): Promise<void> {
  const api = windowsApi();
  while (!stopped) {
    let message;
    try { message = api.nextJobMessage(port!, draining ? 0 : 20); }
    catch (error) { self.postMessage({ fatal: (error as Error).message }); return; }
    if (!message) {
      if (draining) { draining = false; self.postMessage({ drained: true }); }
      await Bun.sleep(0);
      continue;
    }
    const at = new Date().toISOString();
    if (message.message === JOB_MESSAGE.NEW_PROCESS) {
      try {
        const handle = api.openProcessPinned(message.pid);
        try { self.postMessage({ message: message.message, pid: message.pid, at, handle: String(handle), facts: api.pinnedProcessFacts(handle) }); }
        catch (error) { api.closeHandle(handle); self.postMessage({ message: message.message, pid: message.pid, at, error: (error as Error).message }); }
      } catch (error) {
        self.postMessage({ message: message.message, pid: message.pid, at, error: (error as Error).message });
      }
    } else {
      self.postMessage({ message: message.message, pid: message.pid, at });
    }
  }
}
