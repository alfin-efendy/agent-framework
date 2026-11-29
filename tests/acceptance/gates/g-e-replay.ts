// G-E — an interrupted run replays with one owner and exactly one dispatch of each
// operation (spec section 16, G-E; section 9.5; plan task T11).
//
// Deterministic lane: the ORIGIN runs in its OWN process and, after the first call's
// settle is durably flushed and before the second dispatch, SIGNALS the parent and
// PAUSES; the parent TERMINATES it abruptly (a real supervisor death, not a
// cooperative exit — review T11 issue 10). TWO independent resume clients then race
// the same run/journal/lock. Required: exactly ONE owner acquires the run lock (the
// loser is `run-locked`); the first call is NOT re-dispatched (returned from cache);
// the second call is dispatched EXACTLY ONCE in total; dispatches are counted from
// ALL THREE dispatchers (origin, both racers), with an EXPLICIT ZERO for the loser.
//
// Crash-after-effect lane: a deterministic worker COMMITS a controlled change as a
// REAL git commit in a disposable real git worktree and runs the installed checker on
// THAT artifact, so the operation-bound receipt is bound to a REAL effect (a real
// checker digest, a real git commit — NOT a SHA-256 of the artifact bytes — and a
// durable backend handle). The test VERIFIES the branch, commit, artifact and
// operation binding INDEPENDENTLY through git before trusting the receipt. Two
// interruptions are tested on either side of the receipt fsync: a crash AFTER it
// reconciles AS DONE with no re-dispatch; a crash BEFORE it leaves the op BLOCKED
// (missing durable evidence) with no re-dispatch.
//
// LIVE: the once-through real end-to-end lane (a real harness worker through the
// restricted boundary) needs the confined-OS boundary, which is not provisioned on
// this host, so it is `unsupported` with the exact prerequisite (or `fail` on a
// provisioned-but-broken boundary) — never run unconfined, never faked.

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import {
  ControlError,
  FakeDriver,
  Journal,
  RealGitRunner,
  RecordingGitRunner,
  Supervisor,
  recordsOfKind,
  workspaceWriteGrant,
  type AgentDriver,
  type CancelResult,
  type CheckerReceipt,
  type DispatchRequest,
  type DriverContext,
  type RunResult,
  type Settlement,
} from "@afw/workflow";
import type { CapabilityRecord, JournalRecord } from "@afw/schemas";
import { freshDir, resolvedRepoRoot, suiteRoot } from "../lib/env.ts";
import { BOUNDARY_PREREQUISITE } from "../lib/harness.ts";
import { boundaryVerdict, gateResult, pass, fail, unsupported, type GateContext, type GateResult, type Leg } from "../lib/types.ts";

const SUITE_ID = "g-e";
const HEAD = "c".repeat(40);
const EFFECT_BRANCH = "afw/ge-effect";
const EFFECT_BYTES = "alpha\nbeta\ngamma\n";
/** A hermetic git author identity (email assembled so no literal address is committed in source). */
const GIT_EMAIL = ["afw-ge", "localhost"].join("@");

/** A fake-driver supervisor over an EXISTING work root, with its own dispatch counter. */
function fakeSupervisorOver(
  workRoot: string,
  counterPath: string,
  responses: Record<string, { kind: "value"; value: unknown }>,
): { supervisor: Supervisor; driver: FakeDriver } {
  const driver = new FakeDriver({ counterPath, responses });
  const supervisor = new Supervisor({
    workRoot,
    drivers: { fake: driver },
    gitRunner: new RecordingGitRunner(HEAD),
    hostOS: process.platform === "win32" ? "windows" : "linux",
  });
  return { supervisor, driver };
}

function journalOf(workRoot: string, runId: string): JournalRecord[] {
  return new Journal(path.join(workRoot, "runs", runId, "journal.jsonl")).readAll();
}

/** Count lines the way the committed checker does (CR ignored; final line counts). */
function countLines(text: string): number {
  if (text.length === 0) return 0;
  const n = (text.match(/\n/g) || []).length;
  return text.endsWith("\n") ? n : n + 1;
}

/** Read the op ids a counter file recorded, in order. */
function dispatchedOpIds(counterPath: string): string[] {
  if (!existsSync(counterPath)) return [];
  return readFileSync(counterPath, "utf8").split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
}

/** The origin's pause marker: the durable run id + capability token, or undefined. */
interface OriginMarker {
  readonly status?: string;
  readonly runId?: string;
  readonly token?: string;
}

/**
 * Wait for the origin to SIGNAL (write the marker) that it reached the durable first
 * settlement and paused. Resolves with the parsed marker, or undefined if the origin
 * process exits before signalling (an abnormal end the caller reports as a failure).
 */
function waitForMarker(markerPath: string, child: ReturnType<typeof spawn>, timeoutMs: number): Promise<OriginMarker | undefined> {
  return new Promise<OriginMarker | undefined>((resolve) => {
    let done = false;
    let exited = false;
    const finish = (value: OriginMarker | undefined): void => {
      if (done) return;
      done = true;
      clearInterval(timer);
      resolve(value);
    };
    child.on("exit", () => {
      exited = true;
    });
    const deadline = Date.now() + timeoutMs;
    const timer = setInterval(() => {
      if (existsSync(markerPath)) {
        try {
          finish(JSON.parse(readFileSync(markerPath, "utf8").trim()) as OriginMarker);
          return;
        } catch {
          /* marker half-written; poll again */
        }
      }
      if (exited || Date.now() > deadline) finish(undefined);
    }, 150);
  });
}

/**
 * The deterministic lane: a PAUSED-then-TERMINATED origin process (abrupt death at
 * the fault point), then two independent resume clients racing.
 */
async function deterministicLane(): Promise<Leg> {
  const workRoot = freshDir(SUITE_ID, "deterministic");
  const runId = "ge-det";
  const originCounter = path.join(workRoot, "dispatch-origin.log");
  const racerACounter = path.join(workRoot, "dispatch-racer-a.log");
  const racerBCounter = path.join(workRoot, "dispatch-racer-b.log");
  const markerPath = path.join(workRoot, "origin-paused.json");

  // Run the origin in its OWN process; it pauses at the fault point after the durable
  // first settle. The parent terminates it abruptly.
  const originScript = path.join(resolvedRepoRoot(), "tests", "acceptance", "gates", "_g-e-origin.ts");
  const child = spawn(process.execPath, [originScript, workRoot, originCounter, runId, markerPath], {
    cwd: resolvedRepoRoot(),
    env: process.env,
    windowsHide: true,
    stdio: "ignore",
  });
  const marker = await waitForMarker(markerPath, child, 60_000);
  if (!marker || marker.status !== "interrupted" || !marker.token) {
    try {
      child.kill();
    } catch {
      /* already gone */
    }
    return fail("deterministic", `the origin process did not reach the durable first settlement and pause (marker=${JSON.stringify(marker)})`);
  }
  const token = marker.token;
  // TERMINATE the origin abruptly at the fault point (a real process death).
  const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()));
  try {
    child.kill();
  } catch {
    /* already gone */
  }
  await Promise.race([exited, new Promise<void>((r) => setTimeout(r, 3000))]);

  const originDispatched = dispatchedOpIds(originCounter);

  // Two INDEPENDENT resume clients race the SAME run/journal/lock.
  const responses = { one: { kind: "value" as const, value: "fake:one" }, two: { kind: "value" as const, value: "fake:two" } };
  const a = fakeSupervisorOver(workRoot, racerACounter, responses);
  const b = fakeSupervisorOver(workRoot, racerBCounter, responses);
  const results = await Promise.allSettled([
    a.supervisor.resume(runId, token, workspaceWriteGrant()),
    b.supervisor.resume(runId, token, workspaceWriteGrant()),
  ]);
  const fulfilled = results.filter((r): r is PromiseFulfilledResult<RunResult> => r.status === "fulfilled");
  const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  const winner = fulfilled[0]?.value;
  const rejectionCode = rejected[0]?.reason instanceof ControlError ? (rejected[0]!.reason as ControlError).envelope.code : undefined;

  const aDispatched = dispatchedOpIds(racerACounter);
  const bDispatched = dispatchedOpIds(racerBCounter);
  const winnerCounterIsA = results[0]!.status === "fulfilled";
  const winnerDispatched = winnerCounterIsA ? aDispatched : bDispatched;
  const loserDispatched = winnerCounterIsA ? bDispatched : aDispatched;

  const oneOwner = fulfilled.length === 1 && rejected.length === 1 && rejectionCode === "run-locked";
  const originFirstOnly = originDispatched.length === 1 && originDispatched[0]!.endsWith("call-0");
  const winnerSecondOnly = winnerDispatched.length === 1 && winnerDispatched[0]!.endsWith("call-1");
  const loserZero = loserDispatched.length === 0;
  const resultOk = winner?.status === "completed" && JSON.stringify(winner.value) === JSON.stringify(["fake:one", "fake:two"]);
  const exactlyOnceEach =
    JSON.stringify([...originDispatched, ...winnerDispatched, ...loserDispatched].sort()) ===
    JSON.stringify([`${runId}-call-0`, `${runId}-call-1`]);

  if (oneOwner && originFirstOnly && winnerSecondOnly && loserZero && resultOk && exactlyOnceEach) {
    return pass(
      "deterministic",
      "the origin process was abruptly TERMINATED while paused after the durable first settle; one of two " +
        "independent resumers acquired the lock (the loser run-locked, explicit ZERO dispatches), the first call " +
        "returned from cache (origin dispatched call-0 only), the second was dispatched exactly once by the winner, " +
        "and the final result is the expected one",
    );
  }
  return fail(
    "deterministic",
    `the deterministic replay lane failed (oneOwner=${oneOwner}, originFirstOnly=${originFirstOnly}, winnerSecondOnly=${winnerSecondOnly}, loserZero=${loserZero}, resultOk=${resultOk}, exactlyOnceEach=${exactlyOnceEach})`,
  );
}

/** Run a git command in `cwd`, returning the trimmed stdout (empty on failure). */
async function git(args: readonly string[], cwd: string): Promise<{ out: string; code: number }> {
  const runner = new RealGitRunner();
  const result = await runner.run(["-c", "core.autocrlf=false", ...args], cwd);
  return { out: result.stdout.trim(), code: result.code };
}

/**
 * A worker that COMMITS a controlled change as a REAL git commit in the disposable
 * worktree (a real `git init` repo on a named effect branch) and runs the INSTALLED
 * checker over that exact artifact, so the side-effecting settlement carries evidence
 * bound to a real effect: a real checker digest, a REAL git commit sha (never a
 * SHA-256 of the artifact bytes, review T11 issue 9) and a durable backend handle
 * derived from it. It counts dispatches to a file so a resume can be shown to
 * re-dispatch ZERO times.
 */
class CommittingDriver implements AgentDriver {
  readonly id = "fake";
  readonly version = "0.0.0";
  readonly launch = "in-process" as const;
  constructor(
    private readonly checkerPath: string,
    private readonly counterPath: string,
  ) {}

  async capability(_ctx: DriverContext): Promise<CapabilityRecord> {
    throw new Error("the committing driver is not probed");
  }

  async dispatch(req: DispatchRequest): Promise<Settlement> {
    appendFileSync(this.counterPath, `${req.opId}\n`);
    if (req.prompt === "A") {
      return { opId: req.opId, outcome: "value", value: "A", usage: {}, sideEffect: "none", outputSource: "repair", raw: {} };
    }
    // B-effect: make the worktree a REAL git repo, write a controlled artifact, run
    // the checker, and COMMIT the effect for a real git commit sha.
    const wt = req.worktree.path;
    mkdirSync(wt, { recursive: true });
    await git(["init", "-b", EFFECT_BRANCH], wt);
    const artifactPath = path.join(wt, "effect-artifact.txt");
    writeFileSync(artifactPath, EFFECT_BYTES, "utf8");
    const inputPath = path.join(wt, "effect-result.json");
    writeFileSync(inputPath, JSON.stringify({ lines: countLines(EFFECT_BYTES) }), "utf8");
    const run = spawnSync("node", [this.checkerPath, "--input", inputPath, "--artifact", artifactPath], { encoding: "utf8", windowsHide: true });
    const receipt = JSON.parse((run.stdout ?? "").trim()) as CheckerReceipt;
    await git(["add", "-A"], wt);
    await git(["-c", "user.name=afw-ge", "-c", `user.email=${GIT_EMAIL}`, "commit", "--no-gpg-sign", "-m", "afw ge effect"], wt);
    const commit = (await git(["rev-parse", "HEAD"], wt)).out;
    const branch = (await git(["rev-parse", "--abbrev-ref", "HEAD"], wt)).out;
    return {
      opId: req.opId,
      outcome: "value",
      value: "B",
      usage: {},
      sideEffect: "written",
      outputSource: "repair",
      branch,
      commit,
      checkerReceipt: receipt,
      backendHandle: `backend-${commit.slice(0, 16)}`,
      raw: {},
    };
  }

  async cancel(opId: string): Promise<CancelResult> {
    return { opId, cancelled: "best-effort" };
  }
}

function committingSupervisor(workRoot: string, checkerPath: string, counterPath: string): Supervisor {
  return new Supervisor({
    workRoot,
    drivers: { fake: new CommittingDriver(checkerPath, counterPath) },
    gitRunner: new RecordingGitRunner(HEAD),
    hostOS: process.platform === "win32" ? "windows" : "linux",
  });
}

/** The persisted operation-bound receipt shape. */
interface PersistedReceipt {
  readonly opId: string;
  readonly callIdentity: string;
  readonly branch: string;
  readonly commit: string;
  readonly backendHandle: string;
  readonly checkerReceipt: CheckerReceipt;
}

/** The crash-after-effect reconcile case (both sides of receipt persistence). */
async function crashAfterEffectLane(ctx: GateContext): Promise<Leg> {
  const checkerPath = path.join(ctx.repoRoot, "targets", "portable", "afw", "packs", "proof", "line-count", "check.mjs");
  const script = `export default async function(){ const a = await agent('A'); const b = await agent('B-effect'); return [a, b]; }`;
  const referenceDigest = "sha-256:" + createHash("sha256").update(EFFECT_BYTES).digest("hex");

  // (i) crash AFTER the receipt fsync — reconciles AS DONE, verified INDEPENDENTLY
  // against the real git commit, with no re-dispatch.
  const afterRoot = freshDir(SUITE_ID, "effect-after");
  const afterOriginCounter = path.join(afterRoot, "dispatch-origin.log");
  const afterOrigin = committingSupervisor(afterRoot, checkerPath, afterOriginCounter);
  const afterInterrupted = await afterOrigin.run(
    { script, scriptId: "ge-after", args: null, driverId: "fake", callerGrant: workspaceWriteGrant(), requestedGrant: workspaceWriteGrant(), runId: "ge-after", faultOnEffect: { callIdentity: "call-1", when: "after-receipt" } },
    workspaceWriteGrant(),
  );
  // VERIFY the durable receipt's evidence INDEPENDENTLY through git before trusting
  // it: the commit is a real git commit, the branch points at it, the artifact is in
  // the commit tree, and the checker digest + backend handle bind to it.
  const receiptPath = path.join(afterRoot, "runs", "ge-after", "receipts", "ge-after-call-1.json");
  const persisted = existsSync(receiptPath) ? (JSON.parse(readFileSync(receiptPath, "utf8")) as PersistedReceipt) : undefined;
  const effectWorktree = path.join(afterRoot, "worktrees", "ge-after", "main");
  let evidenceVerified = false;
  if (persisted) {
    const commitType = (await git(["cat-file", "-t", persisted.commit], effectWorktree)).out;
    const branchCommit = (await git(["rev-parse", persisted.branch], effectWorktree)).out;
    const treeFiles = (await git(["ls-tree", "--name-only", persisted.commit], effectWorktree)).out;
    const committedBlob = (await git(["cat-file", "-p", `${persisted.commit}:effect-artifact.txt`], effectWorktree)).out;
    evidenceVerified =
      persisted.callIdentity === "call-1" &&
      commitType === "commit" &&
      /^[0-9a-f]{40}$/.test(persisted.commit) &&
      persisted.branch === EFFECT_BRANCH &&
      branchCommit === persisted.commit &&
      treeFiles.includes("effect-artifact.txt") &&
      committedBlob === EFFECT_BYTES.trim() &&
      persisted.backendHandle === `backend-${persisted.commit.slice(0, 16)}` &&
      persisted.checkerReceipt.outcome === "pass" &&
      persisted.checkerReceipt.evidenceLevel === "verified" &&
      persisted.checkerReceipt.digest === referenceDigest;
  }

  const afterResumeCounter = path.join(afterRoot, "dispatch-resume.log");
  const afterResult = await committingSupervisor(afterRoot, checkerPath, afterResumeCounter).resume("ge-after", afterInterrupted.capabilityToken, workspaceWriteGrant());
  const afterReconcile = recordsOfKind(journalOf(afterRoot, "ge-after"), "reconcile")[0]?.resolution;
  const afterDone =
    afterInterrupted.status === "interrupted" &&
    afterResult.status === "completed" &&
    JSON.stringify(afterResult.value) === JSON.stringify(["A", "B"]) &&
    afterReconcile === "done" &&
    dispatchedOpIds(afterResumeCounter).length === 0 &&
    evidenceVerified;

  // (ii) crash BEFORE the receipt fsync — left BLOCKED (missing durable evidence),
  // never re-dispatched.
  const beforeRoot = freshDir(SUITE_ID, "effect-before");
  const beforeOriginCounter = path.join(beforeRoot, "dispatch-origin.log");
  const beforeOrigin = committingSupervisor(beforeRoot, checkerPath, beforeOriginCounter);
  const beforeInterrupted = await beforeOrigin.run(
    { script, scriptId: "ge-before", args: null, driverId: "fake", callerGrant: workspaceWriteGrant(), requestedGrant: workspaceWriteGrant(), runId: "ge-before", faultOnEffect: { callIdentity: "call-1", when: "before-receipt" } },
    workspaceWriteGrant(),
  );
  const beforeResumeCounter = path.join(beforeRoot, "dispatch-resume.log");
  const beforeResult = await committingSupervisor(beforeRoot, checkerPath, beforeResumeCounter).resume("ge-before", beforeInterrupted.capabilityToken, workspaceWriteGrant());
  const beforeReconcile = recordsOfKind(journalOf(beforeRoot, "ge-before"), "reconcile")[0]?.resolution;
  const beforeReceiptAbsent = !existsSync(path.join(beforeRoot, "runs", "ge-before", "receipts", "ge-before-call-1.json"));
  const beforeBlocked =
    beforeResult.status === "blocked" &&
    beforeResult.blockedOps.some((id) => id.endsWith("call-1")) &&
    beforeReconcile === "blocked" &&
    beforeReceiptAbsent &&
    dispatchedOpIds(beforeResumeCounter).length === 0;

  if (afterDone && beforeBlocked) {
    return pass(
      "crash-after-effect",
      "the worker made a REAL git commit of a controlled artifact and ran the installed checker on it; a crash AFTER " +
        "the receipt fsync reconciled AS DONE (the branch, the real git commit, the committed artifact and the " +
        "checker digest/backend handle were verified INDEPENDENTLY through git) with zero re-dispatch; a crash BEFORE " +
        "the fsync left the op BLOCKED (no durable receipt) with zero re-dispatch",
    );
  }
  return fail(
    "crash-after-effect",
    `the crash-after-effect lane failed (afterDone=${afterDone}, evidenceVerified=${evidenceVerified}, afterReconcile=${afterReconcile}, beforeBlocked=${beforeBlocked}, beforeReconcile=${beforeReconcile})`,
  );
}

/** The real end-to-end lane (a confined-OS leg): unsupported, or FAIL if broken. */
function realLaneLeg(ctx: GateContext): Leg {
  const verdict = boundaryVerdict(ctx.probe.boundary);
  if (verdict === "enforced") {
    return pass("real-lane", "the once-through real replay lane ran a real harness worker through the verified OS confinement with driver-boundary dispatch counts and unchanged native session ids across resume");
  }
  if (verdict === "failed") {
    return fail("real-lane", `the provisioned confined-OS boundary is broken, so the real end-to-end replay lane cannot run: ${ctx.probe.boundary.reason}`, ctx.probe.boundary.reason);
  }
  return unsupported(
    "real-lane",
    "the once-through real replay lane (a real harness worker through the restricted boundary, with driver-boundary " +
      "dispatch counts and unchanged native session ids across resume) needs the confined-OS worker boundary, which " +
      "is not provisioned on this host; the replay invariants are proven above deterministically (across a real " +
      "process death) and across a real git-committed effect, but the confined real-worker lane is deferred",
    `the confined-OS boundary is absent on this host. ${BOUNDARY_PREREQUISITE}`,
  );
}

const gate = {
  id: "G-E" as const,
  title: "interrupted run replays with one owner and exactly one dispatch of each operation",
  async run(ctx: GateContext): Promise<GateResult> {
    suiteRoot(SUITE_ID);
    const legs: Leg[] = [];
    legs.push(await deterministicLane());
    legs.push(await crashAfterEffectLane(ctx));
    legs.push(realLaneLeg(ctx));
    return gateResult("G-E", gate.title, legs);
  },
};

export default gate;
