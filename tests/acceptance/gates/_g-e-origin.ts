// G-E origin worker, run as its OWN process so a real process TERMINATION (not an
// in-process throw and not a clean exit) is what the two independent resume clients
// recover from (spec section 16, G-E; section 9.5; plan task T11; review T11 issue
// 10).
//
// It constructs a supervisor over the given external work root, runs the two-call
// deterministic workflow, and injects a fault AFTER the first call's settle is
// durably flushed and BEFORE the second dispatch. The supervisor returns the
// `interrupted` result; this process then SIGNALS the parent by writing a marker
// file and PAUSES indefinitely, leaving only durable on-disk state (journal,
// capability digest, request). The parent TERMINATES this process abruptly at the
// pause — so the resumers recover from a real supervisor death, not a cooperative
// exit. The fake driver appends each real dispatch to the counter file passed in
// argv, so the parent can count the origin's dispatches independently of the
// resumers'.
//
// Invoked as: `bun gates/_g-e-origin.ts <workRoot> <counterPath> <runId> <markerPath>`.

import { writeFileSync } from "node:fs";
import { FakeDriver, RecordingGitRunner, Supervisor, workspaceWriteGrant } from "@afw/workflow";

async function main(): Promise<void> {
  const [workRoot, counterPath, runId, markerPath] = process.argv.slice(2);
  if (!workRoot || !counterPath || !runId || !markerPath) {
    process.stderr.write("usage: _g-e-origin.ts <workRoot> <counterPath> <runId> <markerPath>\n");
    process.exit(2);
  }
  const responses = {
    one: { kind: "value" as const, value: "fake:one" },
    two: { kind: "value" as const, value: "fake:two" },
  };
  const driver = new FakeDriver({ counterPath, responses });
  const supervisor = new Supervisor({
    workRoot,
    drivers: { fake: driver },
    gitRunner: new RecordingGitRunner("c".repeat(40)),
    hostOS: process.platform === "win32" ? "windows" : "linux",
  });
  const script = `export default async function(){ const a = await agent('one'); const b = await agent('two'); return [a, b]; }`;
  const result = await supervisor.run(
    {
      script,
      scriptId: "ge-det",
      args: null,
      driverId: "fake",
      callerGrant: workspaceWriteGrant(),
      requestedGrant: workspaceWriteGrant(),
      runId,
      faultAfterSettleFlush: 1,
    },
    workspaceWriteGrant(),
  );
  // The first call's settle is durably flushed and the second dispatch never ran.
  // SIGNAL the parent (the marker carries the durable run id + capability token) and
  // PAUSE: hold at the fault point with only durable on-disk state and wait to be
  // TERMINATED abruptly by the parent (a real process death, review T11 issue 10).
  writeFileSync(markerPath, JSON.stringify({ status: result.status, runId: result.runId, token: result.capabilityToken }) + "\n");
  await new Promise<never>(() => {
    /* hang until the parent kills this process at the fault point */
  });
}

void main();
