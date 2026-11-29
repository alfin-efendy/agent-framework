// G-E — an interrupted run replays with one owner and exactly one dispatch of each
// operation (spec section 16, G-E; section 9.5; plan task T11; review acceptance-r3
// #1..#5).
//
// Deterministic lane (R12 hold-at-fault + R6 real git): the ORIGIN runs in its OWN
// process, cuts its worktree from a DISPOSABLE REAL git repository, and HOLDS GENUINELY
// LIVE inside the durable settlement fault point — the hold-at-fault seam blocks the
// supervisor at exactly the append after call-0's settle fsync and before call-1's
// dispatch, so the supervisor never writes an interrupted report. The parent
// FORCE-TERMINATES the still-live origin, REQUIRES confirmed kill delivery (no
// accept-any-exit), and THEN verifies the durable journal is the exact crash state
// (call-0 settled, NO call-1 dispatch, NO second settle) BEFORE resuming. TWO
// INDEPENDENT resume PROCESSES (RealGitRunner, each reading the owner token from durable
// state) race the same run/journal/lock: exactly ONE acquires the lock (the loser is
// `run-locked`, explicit zero dispatch); the first call returns from cache; the second
// is dispatched EXACTLY ONCE. A fresh-process resume genuinely REOPENS the journaled
// worktree (real git refuses recreating the branch), so the git double can no longer
// hide a reopen failure (review acceptance-r3 #3).
//
// Stale-lock lane (R5): an owner that HELD the run lock then died leaves a stale lock
// with a dead pid. TWO fresh resumers race to reclaim it; the atomic reclaim yields
// EXACTLY ONE dispatching owner (the loser is `run-locked`), never two.
//
// Crash-after-effect lane (R6 real-git supervisor + R3 + R4): a deterministic worker
// COMMITS a controlled change as a REAL git commit in the supervisor's REAL linked
// worktree and runs the installed checker on THAT artifact. The supervisor's OWN receipt
// verifier runs REAL git (not the double), so the dispatched op/branch/commit/bytes are
// bound. A crash AFTER the receipt fsync reconciles AS DONE with no re-dispatch, and a
// SECOND resume rebuilds the cached value from the durable reconcile record with ZERO
// re-dispatch (R4). A crash BEFORE the fsync leaves the op BLOCKED. A present-but-
// MISMATCHED receipt (a tampered checker digest over the same op ids) BLOCKS with zero
// re-dispatch (R3).
//
// LIVE: the once-through real end-to-end lane (a real harness worker through a restricted
// OS-confined boundary) is UNCONDITIONALLY an honest unsupported-unimplemented on ANY
// host — real OS confinement is deferred, so a confined worker is never launched.

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import {
  FakeDriver,
  Journal,
  Supervisor,
  recordsOfKind,
  workspaceWriteGrant,
  type AgentDriver,
  type CancelResult,
  type CheckerReceipt,
  type DispatchRequest,
  type DriverContext,
  type Settlement,
} from "@afw/workflow";
import type { CapabilityRecord, JournalRecord } from "@afw/schemas";
import { childEnv, freshDir, minimalHostEnv, resolvedRepoRoot, suiteRoot } from "../lib/env.ts";
import { GIT_AUTHOR, HermeticGitRunner, initDisposableRepo } from "../lib/git.ts";
import { confinedWorkerUnsupported, gateResult, pass, fail, type GateContext, type GateResult, type Leg } from "../lib/types.ts";

const SUITE_ID = "g-e";
const EFFECT_BYTES = "alpha\nbeta\ngamma\n";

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

/** The origin's crash marker: the durable run id + status ONLY (never the token). */
interface OriginMarker {
  readonly status?: string;
  readonly runId?: string;
}

/** The outcome one resume PROCESS prints as a single JSON line. */
interface ResumeOutcome {
  readonly role: string;
  readonly status: string;
  readonly value?: unknown;
  readonly dispatched: string[];
  readonly rejectedCode?: string | null;
  readonly error?: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Wait for the origin to SIGNAL (write the marker) that it reached the durable first
 * settlement and is HOLDING LIVE at the fault point. Resolves with the parsed marker,
 * or undefined if the origin exits before signalling (an abnormal end the caller reports
 * as a failure). The marker NEVER carries the capability token (review acceptance-r3 #1).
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
    }, 100);
  });
}

/**
 * Force-terminate a STILL-LIVE process and CONFIRM its termination AND the platform
 * forced-exit result (await the exit event and inspect the exit signal/code). Returns
 * `{ confirmed, forced }`: `confirmed` only when the process is observed gone within the
 * window (a kill whose delivery cannot be confirmed is a FAIL, never a timeout-pass), and
 * `forced` when the platform reported a forced termination — SIGKILL on POSIX, or a
 * non-zero/!==0 exit on Windows (where a SIGKILL surfaces as a forced process exit rather
 * than a signal). An ordinary clean exit (code 0, no signal) is NOT a forced kill.
 */
function confirmKill(child: ReturnType<typeof spawn>, timeoutMs: number): Promise<{ confirmed: boolean; forced: boolean }> {
  return new Promise<{ confirmed: boolean; forced: boolean }>((resolve) => {
    let done = false;
    const finish = (confirmed: boolean, forced: boolean): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ confirmed, forced });
    };
    child.on("exit", (code, signal) => {
      // A forced kill: SIGKILL (POSIX) or a non-clean exit (Windows TerminateProcess
      // surfaces as a non-zero / null exit code with no clean 0). A clean `code === 0 &&
      // signal === null` would mean the process finished on its own — not force-killed.
      const forced = signal === "SIGKILL" || (signal === null ? code !== 0 : true);
      finish(true, forced);
    });
    const timer = setTimeout(() => finish(false, false), timeoutMs);
    try {
      child.kill("SIGKILL");
    } catch {
      /* may already be terminating; the exit listener resolves if so */
    }
  });
}

/** Spawn one resume PROCESS and collect the single JSON outcome line it prints. */
function spawnResume(
  resumeScript: string,
  args: { workRoot: string; counter: string; runId: string; barrierDir: string; role: string; holdMs: number; repoDir: string },
  env: Record<string, string>,
  cwd: string,
): Promise<ResumeOutcome> {
  return new Promise<ResumeOutcome>((resolve) => {
    const child = spawn(
      process.execPath,
      [resumeScript, args.workRoot, args.counter, args.runId, args.barrierDir, args.role, String(args.holdMs), args.repoDir],
      { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
    );
    let out = "";
    child.stdout?.on("data", (d) => (out += d));
    const done = (fallback: ResumeOutcome): void => {
      const lines = out.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          resolve(JSON.parse(lines[i]!) as ResumeOutcome);
          return;
        } catch {
          /* not JSON; keep scanning */
        }
      }
      resolve(fallback);
    };
    child.on("close", () => done({ role: args.role, status: "error", dispatched: [], error: `no JSON (out: ${out.slice(0, 200)})` }));
    child.on("error", (e) => resolve({ role: args.role, status: "error", dispatched: [], error: String(e) }));
  });
}

/** Wait until BOTH resume processes have signalled readiness (so they contend tightly). */
async function waitBothReady(barrierDir: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path.join(barrierDir, "ready-a")) && existsSync(path.join(barrierDir, "ready-b"))) return true;
    await sleep(20);
  }
  return false;
}

/** An allowlisted env + work-root-private cwd for ALL subprocesses (review acceptance-r3 env). */
function subprocessEnv(privateDir: string): Record<string, string> {
  return minimalHostEnv(privateDir, {
    ...(process.env.AFW_WORK_ROOT ? { AFW_WORK_ROOT: process.env.AFW_WORK_ROOT } : {}),
    ...(process.env.AFW_FORBIDDEN_NAMES_FILE ? { AFW_FORBIDDEN_NAMES_FILE: process.env.AFW_FORBIDDEN_NAMES_FILE } : {}),
    ...(process.env.BUN_INSTALL_CACHE_DIR ? { BUN_INSTALL_CACHE_DIR: process.env.BUN_INSTALL_CACHE_DIR } : {}),
  });
}

/** The durable journal crash-state check: call-0 settled, call-1 NOT dispatched, no 2nd settle. */
function isSpecCrashState(workRoot: string, runId: string): { ok: boolean; detail: string } {
  const records = journalOf(workRoot, runId);
  const dispatches = recordsOfKind(records, "dispatch");
  const settles = recordsOfKind(records, "settle");
  const reconciles = recordsOfKind(records, "reconcile");
  const dispatchedCall1 = dispatches.some((d) => (d as { callIdentity?: string }).callIdentity === "call-1");
  const settledCall0 = settles.length === 1;
  const ok = settledCall0 && !dispatchedCall1 && reconciles.length === 0;
  return {
    ok,
    detail: `dispatches=${dispatches.length}, settles=${settles.length}, dispatchedCall1=${dispatchedCall1}, reconciles=${reconciles.length}`,
  };
}

/** The deterministic replay lane (R12 hold-at-fault + R6 real git). */
async function deterministicLane(): Promise<Leg> {
  const workRoot = freshDir(SUITE_ID, "deterministic");
  const runId = "ge-det";
  const originCounter = path.join(workRoot, "dispatch-origin.log");
  const racerACounter = path.join(workRoot, "dispatch-racer-a.log");
  const racerBCounter = path.join(workRoot, "dispatch-racer-b.log");
  const markerPath = path.join(workRoot, "origin-crash.json");
  const barrierDir = path.join(workRoot, "barrier");
  mkdirSync(barrierDir, { recursive: true });

  // A DISPOSABLE REAL git repo the origin + resumers cut worktrees from (review
  // acceptance-r3 #6). All generated git state lives under the external work root.
  const parentGit = new HermeticGitRunner(path.join(workRoot, "git-private-parent"));
  const { repoDir } = await initDisposableRepo(path.join(workRoot, "repo"), parentGit);

  const repoRoot = resolvedRepoRoot();
  const originScript = path.join(repoRoot, "tests", "acceptance", "gates", "_g-e-origin.ts");
  const resumeScript = path.join(repoRoot, "tests", "acceptance", "gates", "_g-e-resume.ts");

  const privateDir = freshDir(SUITE_ID, "det-cwd");
  const subEnv = subprocessEnv(privateDir);

  // 1. Run the origin in its OWN process; it holds GENUINELY LIVE inside the durable
  //    settlement fault point and signals via the marker (status `holding`, no token).
  const child = spawn(process.execPath, [originScript, workRoot, originCounter, runId, markerPath, repoDir], {
    cwd: privateDir,
    env: subEnv,
    windowsHide: true,
    stdio: "ignore",
  });
  const marker = await waitForMarker(markerPath, child, 60_000);
  if (!marker || marker.status !== "holding" || marker.runId !== runId) {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
    return fail("deterministic", `the origin process did not reach the durable fault point and HOLD LIVE (marker=${marker ? JSON.stringify(marker) : "none"})`);
  }

  // 2. FORCE-TERMINATE the still-live origin; REQUIRE confirmed kill delivery AND the
  //    platform forced-exit result (no accept-any-exit, review acceptance-r3 #1).
  const kill = await confirmKill(child, 10_000);
  if (!kill.confirmed || !kill.forced) {
    return fail("deterministic", `the still-live origin was not force-terminated with a confirmed forced exit (confirmed=${kill.confirmed}, forced=${kill.forced})`);
  }

  // 3. BEFORE resuming, verify the durable journal is the EXACT spec crash state:
  //    call-0 settled, call-1 NOT dispatched, no second settlement/reconcile.
  const crash = isSpecCrashState(workRoot, runId);
  const originDispatched = dispatchedOpIds(originCounter);
  const originFirstOnly = originDispatched.length === 1 && originDispatched[0]!.endsWith("call-0");
  if (!crash.ok || !originFirstOnly) {
    return fail("deterministic", `the durable journal was not the spec crash state before resume (crash: ${crash.detail}; originDispatched=${JSON.stringify(originDispatched)})`);
  }

  // 4. Race TWO INDEPENDENT resume PROCESSES on the SAME run/journal/lock (real git).
  const HOLD_MS = 1500;
  const resA = spawnResume(resumeScript, { workRoot, counter: racerACounter, runId, barrierDir, role: "a", holdMs: HOLD_MS, repoDir }, subEnv, privateDir);
  const resB = spawnResume(resumeScript, { workRoot, counter: racerBCounter, runId, barrierDir, role: "b", holdMs: HOLD_MS, repoDir }, subEnv, privateDir);
  await waitBothReady(barrierDir, 30_000);
  writeFileSync(path.join(barrierDir, "go"), "go\n", "utf8");
  const [aOut, bOut] = await Promise.all([resA, resB]);

  const completed = [aOut, bOut].filter((o) => o.status === "completed");
  const rejected = [aOut, bOut].filter((o) => o.status === "rejected");
  const winner = completed[0];
  const loser = rejected[0];
  const oneOwner = completed.length === 1 && rejected.length === 1 && loser?.rejectedCode === "run-locked";
  const winnerDispatched = winner?.dispatched ?? [];
  const loserDispatched = loser?.dispatched ?? [];
  const winnerSecondOnly = winnerDispatched.length === 1 && winnerDispatched[0]!.endsWith("call-1");
  const loserZero = loserDispatched.length === 0;
  const resultOk = winner !== undefined && JSON.stringify(winner.value) === JSON.stringify(["fake:one", "fake:two"]);
  const exactlyOnceEach =
    JSON.stringify([...originDispatched, ...winnerDispatched, ...loserDispatched].sort()) ===
    JSON.stringify([`${runId}-call-0`, `${runId}-call-1`]);

  if (oneOwner && winnerSecondOnly && loserZero && resultOk && exactlyOnceEach) {
    return pass(
      "deterministic",
      "the origin HELD GENUINELY LIVE inside the durable settlement fault point (hold-at-fault seam; no interrupted " +
        "report written) and was FORCE-TERMINATED with a CONFIRMED forced exit; the durable journal was the exact " +
        "crash state (call-0 settled, call-1 not dispatched) BEFORE resume; two INDEPENDENT resume PROCESSES raced over " +
        "a DISPOSABLE REAL git repo (each reopened the journaled worktree via real git) — one acquired the lock (the " +
        "loser run-locked, explicit ZERO dispatches), the first call returned from cache, the second was dispatched " +
        "exactly once, and the final result is the expected one",
    );
  }
  return fail(
    "deterministic",
    `the deterministic replay lane failed (oneOwner=${oneOwner}, originFirstOnly=${originFirstOnly}, winnerSecondOnly=${winnerSecondOnly}, ` +
      `loserZero=${loserZero}, resultOk=${resultOk}, exactlyOnceEach=${exactlyOnceEach}; a=${JSON.stringify(aOut)}; b=${JSON.stringify(bOut)})`,
  );
}

/** A guaranteed-dead pid: spawn a trivial process and return its pid after it exits. */
function deadPid(): number {
  const r = spawnSync(process.execPath, ["--version"], { stdio: "ignore", windowsHide: true });
  return typeof r.pid === "number" ? r.pid : 1;
}

/**
 * The stale-lock lane (review acceptance-r3 #5): an owner that HELD the run lock then
 * died leaves a stale lock with a DEAD pid. Two fresh resumers race to reclaim it; the
 * atomic reclaim must yield EXACTLY ONE dispatching owner (the loser run-locked), never
 * two. An in-process origin produces the interrupted run; the stale lock is then seeded
 * with a confirmed-dead pid, exactly as a lock-holding owner's death would leave it.
 */
async function staleLockLane(): Promise<Leg> {
  const workRoot = freshDir(SUITE_ID, "stale-lock");
  const runId = "ge-stale";
  const barrierDir = path.join(workRoot, "barrier");
  mkdirSync(barrierDir, { recursive: true });

  const git = new HermeticGitRunner(path.join(workRoot, "git-private-origin"));
  const { repoDir } = await initDisposableRepo(path.join(workRoot, "repo"), git);

  // In-process interrupted run: crash at the durable settlement point (throwing fault),
  // leaving call-0 settled, call-1 undispatched, and durable state (request + owner token).
  const originCounter = path.join(workRoot, "dispatch-origin.log");
  const origin = new Supervisor({
    workRoot,
    repoDir,
    drivers: { fake: new FakeDriver({ counterPath: originCounter, responses: { one: { kind: "value", value: "fake:one" }, two: { kind: "value", value: "fake:two" } } }) },
    gitRunner: git,
    hostOS: process.platform === "win32" ? "windows" : "linux",
  });
  const script = `export default async function(){ const a = await agent('one'); const b = await agent('two'); return [a, b]; }`;
  const interrupted = await origin.run(
    { script, scriptId: "ge-stale", args: null, driverId: "fake", callerGrant: workspaceWriteGrant(), requestedGrant: workspaceWriteGrant(), runId, faultAfterSettleFlush: 1 },
    workspaceWriteGrant(),
  );
  if (interrupted.status !== "interrupted") {
    return fail("stale-lock", `the in-process origin did not interrupt at the settlement fault point (status ${interrupted.status})`);
  }

  // Seed the STALE lock exactly as a dead lock-holding owner would leave it: the run's
  // `run.lock` carrying a CONFIRMED-DEAD pid.
  const lockPath = path.join(workRoot, "runs", runId, "run.lock");
  writeFileSync(lockPath, JSON.stringify({ runId, pid: deadPid(), at: Date.now() }), "utf8");

  const repoRoot = resolvedRepoRoot();
  const resumeScript = path.join(repoRoot, "tests", "acceptance", "gates", "_g-e-resume.ts");
  const privateDir = freshDir(SUITE_ID, "stale-cwd");
  const subEnv = subprocessEnv(privateDir);

  const HOLD_MS = 1500;
  const racerACounter = path.join(workRoot, "dispatch-racer-a.log");
  const racerBCounter = path.join(workRoot, "dispatch-racer-b.log");
  const resA = spawnResume(resumeScript, { workRoot, counter: racerACounter, runId, barrierDir, role: "a", holdMs: HOLD_MS, repoDir }, subEnv, privateDir);
  const resB = spawnResume(resumeScript, { workRoot, counter: racerBCounter, runId, barrierDir, role: "b", holdMs: HOLD_MS, repoDir }, subEnv, privateDir);
  await waitBothReady(barrierDir, 30_000);
  writeFileSync(path.join(barrierDir, "go"), "go\n", "utf8");
  const [aOut, bOut] = await Promise.all([resA, resB]);

  const completed = [aOut, bOut].filter((o) => o.status === "completed");
  const rejected = [aOut, bOut].filter((o) => o.status === "rejected");
  const winner = completed[0];
  const loser = rejected[0];
  const oneOwner = completed.length === 1 && rejected.length === 1 && loser?.rejectedCode === "run-locked";
  const winnerSecondOnly = (winner?.dispatched ?? []).length === 1 && (winner?.dispatched ?? [])[0]!.endsWith("call-1");
  const loserZero = (loser?.dispatched ?? []).length === 0;
  const resultOk = winner !== undefined && JSON.stringify(winner.value) === JSON.stringify(["fake:one", "fake:two"]);

  if (oneOwner && winnerSecondOnly && loserZero && resultOk) {
    return pass(
      "stale-lock",
      "a stale run lock carrying a CONFIRMED-DEAD owner pid was raced by two fresh resumers; the atomic stale-lock " +
        "reclaim yielded EXACTLY ONE dispatching owner (the loser run-locked, explicit ZERO dispatches), the second " +
        "call was dispatched exactly once, and the result is the expected one — never two owners of one run",
    );
  }
  return fail(
    "stale-lock",
    `the stale-lock reclaim did not yield exactly one owner (oneOwner=${oneOwner}, winnerSecondOnly=${winnerSecondOnly}, loserZero=${loserZero}, resultOk=${resultOk}; a=${JSON.stringify(aOut)}; b=${JSON.stringify(bOut)})`,
  );
}

/**
 * A worker that COMMITS a controlled change as a REAL git commit in the supervisor's
 * REAL linked worktree (cut by `git worktree add -b` from the disposable repo) and runs
 * the INSTALLED checker over that exact artifact. The side-effecting settlement carries
 * evidence bound to a real effect: the worktree's branch, a REAL git commit sha (never a
 * SHA-256 of the artifact bytes), a durable backend handle derived from it, and the
 * worktree-relative artifact path so the supervisor re-derives the artifact digest from
 * the COMMITTED bytes. It counts dispatches to a file so a resume can be shown to
 * re-dispatch ZERO times. The checker input is left UNTRACKED so the worktree stays
 * dirty and is PRESERVED across resumes (never force-removed), letting a second resume
 * re-verify the receipt (R4).
 */
class CommittingDriver implements AgentDriver {
  readonly id = "fake";
  readonly version = "0.0.0";
  readonly launch = "in-process" as const;
  constructor(
    private readonly git: HermeticGitRunner,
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
    // B-effect: the worktree is ALREADY a real linked worktree the supervisor cut; write
    // the controlled artifact + checker input, run the checker, and COMMIT the artifact
    // (only the artifact, so the checker input stays untracked and the worktree dirty).
    const wt = req.worktree.path;
    const artifactPath = path.join(wt, "effect-artifact.txt");
    writeFileSync(artifactPath, EFFECT_BYTES, "utf8");
    const inputPath = path.join(wt, "effect-result.json");
    writeFileSync(inputPath, JSON.stringify({ lines: countLines(EFFECT_BYTES) }), "utf8");
    // The checker runs in the work-root-private worktree with an allowlisted env (no
    // process.env / repo-root inheritance; review acceptance-r3 env), reading absolute paths.
    const run = spawnSync("node", [this.checkerPath, "--input", inputPath, "--artifact", artifactPath], { encoding: "utf8", windowsHide: true, cwd: wt, env: childEnv() });
    const receipt = JSON.parse((run.stdout ?? "").trim()) as CheckerReceipt;
    await this.git.run(["add", "effect-artifact.txt"], wt);
    await this.git.run(["-c", `user.name=${GIT_AUTHOR.name}`, "-c", `user.email=${GIT_AUTHOR.email}`, "commit", "--no-gpg-sign", "-m", "afw ge effect"], wt);
    const commit = (await this.git.run(["rev-parse", "HEAD"], wt)).stdout.trim();
    const branch = (await this.git.run(["rev-parse", "--abbrev-ref", "HEAD"], wt)).stdout.trim();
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
      artifactPath: "effect-artifact.txt",
      raw: {},
    };
  }

  async cancel(opId: string): Promise<CancelResult> {
    return { opId, cancelled: "best-effort" };
  }
}

/** The persisted operation-bound receipt shape. */
interface PersistedReceipt {
  readonly opId: string;
  readonly callIdentity: string;
  readonly branch: string;
  readonly commit: string;
  readonly backendHandle: string;
  readonly checkerReceipt: CheckerReceipt;
  readonly value?: unknown;
  readonly artifactPath?: string;
}

/** One disposable REAL-git effect environment (its own work root, repo, runner). */
async function effectEnv(label: string): Promise<{ root: string; repoDir: string; git: HermeticGitRunner }> {
  const root = freshDir(SUITE_ID, label);
  const git = new HermeticGitRunner(path.join(root, "git-private"));
  const { repoDir } = await initDisposableRepo(path.join(root, "repo"), git);
  return { root, repoDir, git };
}

function committingSupervisor(workRoot: string, repoDir: string, git: HermeticGitRunner, checkerPath: string, counterPath: string): Supervisor {
  return new Supervisor({
    workRoot,
    repoDir,
    drivers: { fake: new CommittingDriver(git, checkerPath, counterPath) },
    gitRunner: git,
    hostOS: process.platform === "win32" ? "windows" : "linux",
  });
}

/** The crash-after-effect reconcile case (R6 real-git supervisor + R3 mismatch + R4 resume-twice). */
async function crashAfterEffectLane(ctx: GateContext): Promise<Leg> {
  const checkerPath = path.join(ctx.repoRoot, "targets", "portable", "afw", "packs", "proof", "line-count", "check.mjs");
  const script = `export default async function(){ const a = await agent('A'); const b = await agent('B-effect'); return [a, b]; }`;
  const referenceDigest = "sha-256:" + createHash("sha256").update(EFFECT_BYTES).digest("hex");

  // (i) crash AFTER the receipt fsync — reconciles AS DONE, verified INDEPENDENTLY
  // against the real git commit, with no re-dispatch; a SECOND resume re-proves zero
  // re-dispatch from the durable reconcile record (R4).
  const after = await effectEnv("effect-after");
  const afterOriginCounter = path.join(after.root, "dispatch-origin.log");
  const afterOrigin = committingSupervisor(after.root, after.repoDir, after.git, checkerPath, afterOriginCounter);
  const afterInterrupted = await afterOrigin.run(
    { script, scriptId: "ge-after", args: null, driverId: "fake", callerGrant: workspaceWriteGrant(), requestedGrant: workspaceWriteGrant(), runId: "ge-after", faultOnEffect: { callIdentity: "call-1", when: "after-receipt" } },
    workspaceWriteGrant(),
  );
  // VERIFY the durable receipt's evidence INDEPENDENTLY through REAL git before trusting
  // it: the commit is a real git commit, the branch points at it, the artifact is in the
  // commit tree, and the checker digest + backend handle bind to it.
  const effectWorktree = path.join(after.root, "worktrees", "ge-after", "main");
  const expectedBranch = "afw/ge-after/main";
  const receiptPath = path.join(after.root, "runs", "ge-after", "receipts", "ge-after-call-1.json");
  const persisted = existsSync(receiptPath) ? (JSON.parse(readFileSync(receiptPath, "utf8")) as PersistedReceipt) : undefined;
  let evidenceVerified = false;
  if (persisted) {
    const commitType = (await after.git.run(["cat-file", "-t", persisted.commit], effectWorktree)).stdout.trim();
    const branchCommit = (await after.git.run(["rev-parse", persisted.branch], effectWorktree)).stdout.trim();
    const treeFiles = (await after.git.run(["ls-tree", "--name-only", persisted.commit], effectWorktree)).stdout;
    const committedBlob = (await after.git.run(["cat-file", "-p", `${persisted.commit}:effect-artifact.txt`], effectWorktree)).stdout;
    evidenceVerified =
      persisted.callIdentity === "call-1" &&
      commitType === "commit" &&
      /^[0-9a-f]{40}$/.test(persisted.commit) &&
      persisted.branch === expectedBranch &&
      branchCommit === persisted.commit &&
      treeFiles.includes("effect-artifact.txt") &&
      committedBlob === EFFECT_BYTES &&
      persisted.backendHandle === `backend-${persisted.commit.slice(0, 16)}` &&
      persisted.checkerReceipt.outcome === "pass" &&
      persisted.checkerReceipt.evidenceLevel === "verified" &&
      persisted.checkerReceipt.digest === referenceDigest;
  }

  const afterResumeCounter = path.join(after.root, "dispatch-resume.log");
  const afterResult = await committingSupervisor(after.root, after.repoDir, after.git, checkerPath, afterResumeCounter).resume("ge-after", afterInterrupted.capabilityToken, workspaceWriteGrant());
  const afterReconcile = recordsOfKind(journalOf(after.root, "ge-after"), "reconcile")[0]?.resolution;
  const afterDoneOnce =
    afterInterrupted.status === "interrupted" &&
    afterResult.status === "completed" &&
    JSON.stringify(afterResult.value) === JSON.stringify(["A", "B"]) &&
    afterReconcile === "done" &&
    dispatchedOpIds(afterResumeCounter).length === 0 &&
    evidenceVerified;

  // R4: a SECOND resume (fresh supervisor) rebuilds the cached value from the durable
  // reconcile record + re-verified receipt with ZERO re-dispatch and the SAME value.
  const afterResume2Counter = path.join(after.root, "dispatch-resume-2.log");
  const afterResult2 = await committingSupervisor(after.root, after.repoDir, after.git, checkerPath, afterResume2Counter).resume("ge-after", afterInterrupted.capabilityToken, workspaceWriteGrant());
  const afterDoneTwice =
    afterResult2.status === "completed" &&
    JSON.stringify(afterResult2.value) === JSON.stringify(["A", "B"]) &&
    dispatchedOpIds(afterResume2Counter).length === 0;

  // (ii) crash BEFORE the receipt fsync — left BLOCKED (missing durable evidence),
  // never re-dispatched.
  const before = await effectEnv("effect-before");
  const beforeOriginCounter = path.join(before.root, "dispatch-origin.log");
  const beforeOrigin = committingSupervisor(before.root, before.repoDir, before.git, checkerPath, beforeOriginCounter);
  const beforeInterrupted = await beforeOrigin.run(
    { script, scriptId: "ge-before", args: null, driverId: "fake", callerGrant: workspaceWriteGrant(), requestedGrant: workspaceWriteGrant(), runId: "ge-before", faultOnEffect: { callIdentity: "call-1", when: "before-receipt" } },
    workspaceWriteGrant(),
  );
  const beforeResumeCounter = path.join(before.root, "dispatch-resume.log");
  const beforeResult = await committingSupervisor(before.root, before.repoDir, before.git, checkerPath, beforeResumeCounter).resume("ge-before", beforeInterrupted.capabilityToken, workspaceWriteGrant());
  const beforeReconcile = recordsOfKind(journalOf(before.root, "ge-before"), "reconcile")[0]?.resolution;
  const beforeReceiptAbsent = !existsSync(path.join(before.root, "runs", "ge-before", "receipts", "ge-before-call-1.json"));
  const beforeBlocked =
    beforeResult.status === "blocked" &&
    beforeResult.blockedOps.some((id) => id.endsWith("call-1")) &&
    beforeReconcile === "blocked" &&
    beforeReceiptAbsent &&
    dispatchedOpIds(beforeResumeCounter).length === 0;

  // (iii) present-but-MISMATCHED receipt BLOCKS (R3): crash AFTER the receipt fsync, then
  // TAMPER the persisted receipt's checker digest (op ids kept valid). On resume the
  // supervisor's REAL-git verifier re-derives the committed bytes' digest, finds the
  // mismatch, and BLOCKS the op with zero re-dispatch — never reconciled from unverified
  // evidence.
  const mismatch = await effectEnv("effect-mismatch");
  const mismatchOriginCounter = path.join(mismatch.root, "dispatch-origin.log");
  const mismatchOrigin = committingSupervisor(mismatch.root, mismatch.repoDir, mismatch.git, checkerPath, mismatchOriginCounter);
  const mismatchInterrupted = await mismatchOrigin.run(
    { script, scriptId: "ge-mismatch", args: null, driverId: "fake", callerGrant: workspaceWriteGrant(), requestedGrant: workspaceWriteGrant(), runId: "ge-mismatch", faultOnEffect: { callIdentity: "call-1", when: "after-receipt" } },
    workspaceWriteGrant(),
  );
  const mismatchReceiptPath = path.join(mismatch.root, "runs", "ge-mismatch", "receipts", "ge-mismatch-call-1.json");
  let tampered = false;
  if (existsSync(mismatchReceiptPath)) {
    const r = JSON.parse(readFileSync(mismatchReceiptPath, "utf8")) as PersistedReceipt & { checkerReceipt: CheckerReceipt };
    // Keep op id / call identity / branch / commit VALID; corrupt ONLY the checker digest,
    // so the committed-bytes binding is what rejects it.
    const corrupted: CheckerReceipt = { ...r.checkerReceipt, digest: "sha-256:" + "0".repeat(64) };
    writeFileSync(mismatchReceiptPath, JSON.stringify({ ...r, checkerReceipt: corrupted }), "utf8");
    tampered = true;
  }
  const mismatchResumeCounter = path.join(mismatch.root, "dispatch-resume.log");
  const mismatchResult = await committingSupervisor(mismatch.root, mismatch.repoDir, mismatch.git, checkerPath, mismatchResumeCounter).resume("ge-mismatch", mismatchInterrupted.capabilityToken, workspaceWriteGrant());
  const mismatchReconcile = recordsOfKind(journalOf(mismatch.root, "ge-mismatch"), "reconcile")[0]?.resolution;
  const mismatchBlocked =
    tampered &&
    mismatchResult.status === "blocked" &&
    mismatchResult.blockedOps.some((id) => id.endsWith("call-1")) &&
    mismatchReconcile === "blocked" &&
    dispatchedOpIds(mismatchResumeCounter).length === 0;

  if (afterDoneOnce && afterDoneTwice && beforeBlocked && mismatchBlocked) {
    return pass(
      "crash-after-effect",
      "the worker made a REAL git commit of a controlled artifact in the supervisor's REAL linked worktree and ran the " +
        "installed checker on it; the supervisor's OWN receipt verifier ran REAL git. A crash AFTER the receipt fsync " +
        "reconciled AS DONE (branch, real commit, committed bytes and checker digest/backend handle verified " +
        "INDEPENDENTLY through git) with zero re-dispatch, and a SECOND resume re-proved zero re-dispatch from the " +
        "durable reconcile record (R4). A crash BEFORE the fsync left the op BLOCKED (no receipt). A present-but-" +
        "MISMATCHED receipt (tampered checker digest, op ids valid) BLOCKED with zero re-dispatch (R3)",
    );
  }
  return fail(
    "crash-after-effect",
    `the crash-after-effect lane failed (afterDoneOnce=${afterDoneOnce}, afterDoneTwice=${afterDoneTwice}, evidenceVerified=${evidenceVerified}, ` +
      `afterReconcile=${afterReconcile}, beforeBlocked=${beforeBlocked}, beforeReconcile=${beforeReconcile}, mismatchBlocked=${mismatchBlocked}, mismatchReconcile=${mismatchReconcile})`,
  );
}

/**
 * The real end-to-end lane (a confined-worker leg): UNCONDITIONALLY an honest
 * unsupported-unimplemented on ANY host — a real harness worker through the restricted
 * OS boundary does not exist to be run. The replay invariants ARE proven above: the
 * deterministic lane across a REAL process death (two independent resume processes over a
 * disposable real git repo), the stale-lock exactly-one-owner case, and the
 * crash-after-effect lane across a REAL git-committed effect with independent git
 * verification, a second-resume zero-re-dispatch proof and a mismatched-receipt-BLOCKS case.
 */
function realLaneLeg(): Leg {
  return confinedWorkerUnsupported(
    "real-lane",
    "the once-through real end-to-end replay lane (a real harness worker through a restricted OS-confined boundary, " +
      "with driver-boundary dispatch counts and unchanged native session ids across resume) would be proven here by a " +
      "real confined worker; it is unsupported-unimplemented. The replay invariants are proven above deterministically " +
      "(across a REAL process death, two independent resume processes over a disposable real git repo), by the " +
      "stale-lock exactly-one-owner case, and across a REAL git-committed effect",
  );
}

const gate = {
  id: "G-E" as const,
  title: "interrupted run replays with one owner and exactly one dispatch of each operation",
  async run(ctx: GateContext): Promise<GateResult> {
    suiteRoot(SUITE_ID);
    const legs: Leg[] = [];
    legs.push(await deterministicLane());
    legs.push(await staleLockLane());
    legs.push(await crashAfterEffectLane(ctx));
    legs.push(realLaneLeg());
    return gateResult("G-E", gate.title, legs);
  },
};

export default gate;
