// G-E resume client, run as its OWN process so the two resumers that race the
// interrupted run are INDEPENDENT OS processes contending for the run lock across a
// real process boundary (spec section 16, G-E; section 9.5; plan task T11; review
// acceptance #10).
//
// It reconstructs a supervisor over the given external work root — cutting/reopening
// worktrees from a DISPOSABLE REAL git repository through a hermetic real-`git` runner
// (review acceptance-r3 #6), so a fresh-process resume genuinely REOPENS the journaled
// worktree rather than recreating its branch (real git refuses an existing branch) —
// reads the owner token from DURABLE state (never handed the token by the origin — a
// real resumer authenticates from persisted state), synchronises with its sibling on a
// shared barrier so both attempt `resume` within milliseconds of each other, and
// resumes. The winner holds the run lock across a brief call-1 dispatch delay (`holdMs`)
// so the loser deterministically observes a live-held lock and is `run-locked`. The
// outcome — status, value, the op ids this process dispatched, and any typed rejection
// code — is printed as a single JSON line for the parent to adjudicate.
//
// Invoked as:
//   bun gates/_g-e-resume.ts <workRoot> <counterPath> <runId> <barrierDir> <role> <holdMs> <repoDir>

import { existsSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { ControlError, FakeDriver, Supervisor, workspaceWriteGrant } from "@afw/workflow";
import { HermeticGitRunner } from "../lib/git.ts";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function awaitGo(barrierDir: string, role: string, timeoutMs: number): Promise<boolean> {
  // Signal readiness, then wait for the parent's `go` so both resumers fire together.
  writeFileSync(path.join(barrierDir, `ready-${role}`), "ready\n", "utf8");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path.join(barrierDir, "go"))) return true;
    await sleep(10);
  }
  return false;
}

async function main(): Promise<void> {
  const [workRoot, counterPath, runId, barrierDir, role, holdRaw, repoDir] = process.argv.slice(2);
  if (!workRoot || !counterPath || !runId || !barrierDir || !role || !repoDir) {
    process.stderr.write("usage: _g-e-resume.ts <workRoot> <counterPath> <runId> <barrierDir> <role> <holdMs> <repoDir>\n");
    process.exit(2);
  }
  const holdMs = Number(holdRaw ?? "0") || 0;
  // The winner holds the run lock across a brief call-1 dispatch delay so the loser
  // reliably contends with a live-held lock. Only the lock WINNER reaches dispatch.
  const driver = new FakeDriver({
    counterPath,
    responses: {
      one: { kind: "value", value: "fake:one" },
      two: { kind: "value", value: "fake:two", delayMs: holdMs },
    },
  });
  const supervisor = new Supervisor({
    workRoot,
    repoDir,
    drivers: { fake: driver },
    gitRunner: new HermeticGitRunner(path.join(workRoot, `git-private-resume-${role}`)),
    hostOS: process.platform === "win32" ? "windows" : "linux",
  });

  const token = supervisor.ownerToken(runId);
  const emit = (value: Record<string, unknown>): void => {
    process.stdout.write(JSON.stringify({ role, dispatched: driver.dispatchedOpIds(), ...value }) + "\n");
  };
  if (!token) {
    emit({ status: "error", error: "no durable owner token" });
    process.exit(1);
  }

  const started = await awaitGo(barrierDir, role, 60_000);
  if (!started) {
    emit({ status: "error", error: "barrier go timed out" });
    process.exit(1);
  }

  try {
    const result = await supervisor.resume(runId, token, workspaceWriteGrant());
    emit({ status: result.status, value: result.value ?? null, rejectedCode: null });
  } catch (err) {
    if (err instanceof ControlError) {
      emit({ status: "rejected", rejectedCode: err.envelope.code });
    } else {
      emit({ status: "error", error: String(err) });
    }
  }
}

void main();
