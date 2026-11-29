// G-E origin worker, run as its OWN process so a real process TERMINATION (not an
// in-process throw and not a clean exit) is what the two independent resume PROCESSES
// recover from (spec section 16, G-E; section 9.5; plan task T11; review acceptance-r3
// #1 / #3).
//
// It constructs a supervisor over the given external work root — cutting worktrees from
// a DISPOSABLE REAL git repository through a hermetic real-`git` runner (review
// acceptance-r3 #6), so the origin's worktree is a genuine `git worktree add -b` branch
// that a fresh-process resume must REOPEN rather than recreate — and runs the two-call
// deterministic workflow with the HOLD-AT-FAULT seam (`faultHoldAtSettleFlush: 1`,
// review acceptance-r3 #1): after the first call's settle is fsync'd and BEFORE the
// second dispatch record is written, the next journal append HOLDS the process LIVE
// (blocks, still running) at the durable fault point instead of throwing-and-unwinding.
// `onFaultHold` runs ONCE at that point and signals the parent (a marker carrying ONLY a
// `holding` status + run id — NEVER the capability token; the resumers read the owner
// token from durable state). The supervisor therefore NEVER writes an interrupted report
// and never returns here: the parent's SIGKILL force-terminates a process truly
// mid-flight, exactly as a real supervisor death would leave the durable journal
// "call-0 settled, call-1 NOT dispatched". The resumers recover purely from that journal.
//
// Invoked as:
//   bun gates/_g-e-origin.ts <workRoot> <counterPath> <runId> <markerPath> <repoDir>

import { writeFileSync } from "node:fs";
import * as path from "node:path";
import { FakeDriver, Supervisor, workspaceWriteGrant } from "@afw/workflow";
import { HermeticGitRunner } from "../lib/git.ts";

async function main(): Promise<void> {
  const [workRoot, counterPath, runId, markerPath, repoDir] = process.argv.slice(2);
  if (!workRoot || !counterPath || !runId || !markerPath || !repoDir) {
    process.stderr.write("usage: _g-e-origin.ts <workRoot> <counterPath> <runId> <markerPath> <repoDir>\n");
    process.exit(2);
  }
  const responses = {
    one: { kind: "value" as const, value: "fake:one" },
    two: { kind: "value" as const, value: "fake:two" },
  };
  const driver = new FakeDriver({ counterPath, responses });
  const supervisor = new Supervisor({
    workRoot,
    repoDir,
    drivers: { fake: driver },
    gitRunner: new HermeticGitRunner(path.join(workRoot, "git-private-origin")),
    hostOS: process.platform === "win32" ? "windows" : "linux",
  });
  const script = `export default async function(){ const a = await agent('one'); const b = await agent('two'); return [a, b]; }`;
  // The HOLD fires on the append that would write call-1's dispatch record — after
  // call-0's settle fsync and before any call-1 dispatch — so the FakeDriver never
  // dispatches call-1. `onFaultHold` writes the marker SYNCHRONOUSLY at the hold point,
  // then the supervisor blocks live; this `run` never resolves (the parent SIGKILLs it).
  await supervisor.run(
    {
      script,
      scriptId: "ge-det",
      args: null,
      driverId: "fake",
      callerGrant: workspaceWriteGrant(),
      requestedGrant: workspaceWriteGrant(),
      runId,
      faultHoldAtSettleFlush: 1,
      onFaultHold: () => {
        // SIGNAL the parent with status + run id ONLY (never the capability token — the
        // resumers read the owner token from durable state). The process then HOLDS LIVE
        // inside the supervisor at the durable fault point until the parent force-kills it.
        writeFileSync(markerPath, JSON.stringify({ status: "holding", runId }) + "\n");
      },
    },
    workspaceWriteGrant(),
  );
  // Unreachable: `faultHoldAtSettleFlush` blocks inside the supervisor and this process
  // is force-terminated by the parent while still live.
  process.stderr.write("unreachable: the origin returned from a hold-at-fault run\n");
  process.exit(3);
}

void main();
