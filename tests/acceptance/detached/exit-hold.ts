// The exit-time hold for the one-shot CLI creator of the detached-client proof (spec 8.4;
// plan W6-DETACH step 3 "Hand both to a fresh second client, then kill the creator").
//
// `afw run` returns as soon as creation is acknowledged (spec 8.2): it prints the run id,
// closes its control connection and calls `process.exit`. The proof must still kill the
// creator WHILE ALIVE, after the second client has acknowledged the handoff. Loaded with
// Bun's `--preload` into the creator process only, this module parks `process.exit` on a
// blocking read of stdin, which the proof never writes: the verb has done everything it
// does — nothing about creation, the handoff or the connection changes — and the process
// stays alive until the proof's SIGKILL ends it. If stdin closes the exit proceeds.

import { readSync } from "node:fs";

const exit = process.exit.bind(process);
process.exit = ((code?: number) => {
  try { readSync(0, Buffer.alloc(1), 0, 1, null); } catch { /* stdin closed: exit normally */ }
  return exit(code);
}) as typeof process.exit;
