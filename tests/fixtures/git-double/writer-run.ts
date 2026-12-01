// End-to-end harness for driving a fenced-capture WRITER through the real supervisor
// settlement path (spec sections 7.3, 7.4; GATE-1 rows F47, F48, F49). Unlike
// `commit-scene.ts` (which drives the commit service DIRECTLY), this stands up a real
// local git repository, a real supervisor over a `RealGitRunner`-equivalent, and a
// recording writer driver that writes into its assigned checkout during dispatch. The
// supervisor then derives the operation assignment from the `agent(prompt,{write})`
// call, binds it before dispatch, and at settlement drives capture -> trusted verify
// -> publish itself — never trusting the worker's pass / no-effect / scope claim.
//
// The real OS-enforced fence witness is unprovisioned offline, so the supervisor's
// injected `commitServiceFactory` builds the commit service with a deterministic fence
// source accepted through the `commit-scene` spy on `observeIssuedFence`. The live
// OS-enforced witness is proven only on the Windows runner (GATE-2/GATE-3). No model
// call, no network — git is a declared Phase-1 tool (AGENTS.md).

import { createHash } from "node:crypto";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import * as path from "node:path";
import {
  InjectedFault,
  Journal,
  Supervisor,
  SupervisorCommitService,
  TrustedWriterVerification,
  fakeTemplate,
  workspaceWriteGrant,
  type AgentDriver,
  type CancelResult,
  type CommitReceipt,
  type SupervisorOptions,
  type DispatchRequest,
  type DriverContext,
  type GitResult,
  type GitRunner,
  type OperationAssignment,
  type OutputSource,
  type Settlement,
  type SideEffect,
} from "@afw/workflow";
import type { CapabilityRecord, JournalRecord } from "@afw/schemas";
import { FixtureCommitService, StubChecker, passResult } from "./commit-scene.ts";
import { gitDoubleRoot } from "./candidates.ts";

export { StubChecker, passResult } from "./commit-scene.ts";
export { failResult } from "./commit-scene.ts";
export type { CommitReceipt, OperationAssignment } from "@afw/workflow";

export const digest = (value: unknown): string => "sha-256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");

const COMMITTER = {
  GIT_AUTHOR_NAME: "afw-wr", GIT_AUTHOR_EMAIL: "wr@afw.local",
  GIT_COMMITTER_NAME: "afw-wr", GIT_COMMITTER_EMAIL: "wr@afw.local", GIT_CONFIG_NOSYSTEM: "1",
};

export function gitAvailable(): boolean {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
export const HAVE_GIT = gitAvailable();

function rawGit(repo: string, args: readonly string[], env?: NodeJS.ProcessEnv): string {
  const result = spawnSync("git", ["--no-replace-objects", ...args], {
    cwd: repo, encoding: "utf8", windowsHide: true, env: { ...process.env, ...COMMITTER, ...env },
  });
  if ((result.status ?? 1) !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return (result.stdout ?? "").trim();
}

/** A real, process-backed `GitRunner` (spawnSync) for the supervisor's worktree manager. */
export class SpawnGitRunner implements GitRunner {
  async run(args: readonly string[], cwd: string): Promise<GitResult> {
    const result = spawnSync("git", ["--no-replace-objects", ...args], {
      cwd, windowsHide: true, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...COMMITTER },
    });
    const stdoutBytes = result.stdout ?? Buffer.alloc(0);
    return {
      stdout: Buffer.from(stdoutBytes).toString("utf8").replace(/\r?\n$/, ""),
      stderr: Buffer.from(result.stderr ?? Buffer.alloc(0)).toString("utf8").replace(/\r?\n$/, ""),
      stdoutBytes: new Uint8Array(stdoutBytes),
      code: typeof result.status === "number" ? result.status : 1,
    };
  }
}

/** One scripted writer behavior, keyed by the agent() prompt. */
export interface WriterResponse {
  /** Files written into the assigned checkout (null deletes). */
  readonly files: Record<string, string | null>;
  /** The value the worker returns (advisory; the trusted side derives the real effect). */
  readonly value?: unknown;
  /** The side-effect the worker CLAIMS (possibly false — never trusted). */
  readonly sideEffect?: SideEffect;
  readonly outputSource?: OutputSource;
  /**
   * Simulate the SUPERVISOR crashing right after this worker finished writing its
   * checkout and before any trusted capture: the dispatch rejects with the journal's
   * `InjectedFault`, so the run is interrupted with no candidate checkpoint (the first
   * row of the spec 7.3 recovery table).
   */
  readonly crashAfterWrite?: boolean;
  /**
   * Hold the dispatch (files already written) until the fixture calls `releaseHeld()`,
   * then return the settlement LATE — after the step deadline when one is armed.
   */
  readonly hold?: boolean;
  /**
   * Extra worker-authored fields merged into the settlement's `raw` evidence (for example
   * a FORGED pass receipt the worker claims) — never trusted by the supervisor.
   */
  readonly raw?: Record<string, unknown>;
}

/**
 * A recording writer driver (`requiresFencedCapture`, in-process): on dispatch it
 * writes the prompt-keyed files into the ASSIGNED CHECKOUT (`req.worktree.path`) and
 * returns a settlement with a possibly FALSE side-effect / pass claim. It never
 * captures, verifies, publishes or merges — the supervisor does, on the trusted side.
 */
export class RecordingWriterDriver implements AgentDriver {
  readonly id = "writer";
  readonly version = "1.0.0";
  readonly launch = "in-process" as const;
  readonly requiresFencedCapture = true;
  writerOutputSource(req: DispatchRequest): "native" | "result-tool" | "repair" | undefined {
    const source = this.responses[req.prompt]?.outputSource;
    return source === "native" || source === "result-tool" || source === "repair" ? source : undefined;
  }
  readonly dispatched: string[] = [];
  private readonly held: Array<() => void> = [];
  /** Release every held dispatch (each then returns its late settlement). */
  releaseHeld(): void {
    for (const release of this.held.splice(0)) release();
  }
  /** The prompts dispatched, in order (independent of any supervisor journal). */
  readonly prompts: string[] = [];
  /** The assigned checkout each dispatch wrote into, in order. */
  readonly checkouts: string[] = [];
  /** An optional sequence shared with other recording drivers (cross-driver dispatch order). */
  sequence: string[] | undefined;

  constructor(private readonly responses: Record<string, WriterResponse>) {}

  async capability(ctx: DriverContext): Promise<CapabilityRecord> {
    return fakeTemplate(ctx.hostOS, ctx.model);
  }

  async dispatch(req: DispatchRequest): Promise<Settlement> {
    this.dispatched.push(req.opId);
    this.prompts.push(req.prompt);
    this.checkouts.push(req.worktree.path);
    this.sequence?.push(req.prompt);
    const response: WriterResponse = this.responses[req.prompt] ?? { files: {}, value: "four", sideEffect: "none" as const };
    // Write the worker's effect into its own assigned checkout (before it is fenced).
    for (const [name, content] of Object.entries(response.files)) {
      const target = path.join(req.worktree.path, name);
      if (content === null) rmSync(target, { force: true });
      else {
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, content);
      }
    }
    if (response.crashAfterWrite) throw new InjectedFault(`supervisor crash after ${req.opId} wrote its checkout`);
    if (response.hold) await new Promise<void>((resolve) => this.held.push(resolve));
    return {
      opId: req.opId,
      outcome: "value",
      value: response.value ?? "four",
      usage: { driver: this.id },
      sideEffect: response.sideEffect ?? "written",
      outputSource: response.outputSource ?? "text",
      raw: { ...(response.raw ?? {}), writer: true, prompt: req.prompt },
    };
  }

  async cancel(opId: string): Promise<CancelResult> {
    return { opId, cancelled: "best-effort" };
  }
}

/** A deterministic offline fence source: it reports the worker terminated for any assignment. */
function fixtureFence() {
  return {
    observe: (a: OperationAssignment) => ({
      runId: a.runId, opId: a.opId, attemptId: a.attemptId,
      observation: "terminated" as const, evidenceDigest: digest(["fixture-exit", a.attemptId]),
    }),
  };
}

export interface WriterRun {
  readonly supervisor: Supervisor;
  readonly workRoot: string;
  readonly repo: string;
  readonly base: string;
  readonly driver: RecordingWriterDriver;
  readonly checker: StubChecker;
  /** The tagged commit journal for a run's writer op (for asserting receipt/denial/ref). */
  commitJournal(runId: string, opId: string): Journal;
  /** The current tip of the assigned branch (or the base when unmoved). */
  assignedTip(runId: string, opId?: string): string;
  /** The kinds recorded in the writer op's commit journal, in order. */
  commitKinds(runId: string, opId: string): string[];
  /** The quarantine refs retained under a run's repository ("" when none). */
  quarantineRefs(): string;
  /** The run ids present under the work root (for recovering a thrown run's id). */
  runIds(): string[];
  /** A commit service over the durable commit journal, for the explicit §7.3-step-5 merge. */
  mergeService(runId: string, opId: string): SupervisorCommitService;
  /**
   * A FRESH supervisor over the same work root, repository, drivers and checker — the
   * restarted (or a second, racing) supervisor process that resumes from durable state.
   */
  freshSupervisor(): Supervisor;
  /** The legacy run journal records of a run (dispatch / settle / reconcile). */
  runRecords(runId: string): JournalRecord[];
  /** The commits a branch ref has pointed at, newest first (its reflog: creation + every move). */
  refLog(branch: string): string[];
  /** The tree id of a revision. */
  treeOf(revision: string): string;
  /** Run a trusted git command in the repository (test-side setup, e.g. a rogue ref advance). */
  git(args: readonly string[]): string;
}

/**
 * Stand up a real repo + supervisor + recording writer. The injected
 * `commitServiceFactory` builds the REAL `SupervisorCommitService` through the fixture
 * fence spy and the supplied stub checker — so capture/verify/publish run for real
 * against real git objects, only the OS fence witness is stubbed (GATE-2/GATE-3).
 */
export function makeWriterRun(label: string, options: {
  writers: Record<string, WriterResponse>;
  checker?: StubChecker;
  baseFiles?: Record<string, string>;
  /** Additional (non-writer) drivers by id, e.g. a recording reader for the prefix/reader calls. */
  extraDrivers?: Record<string, AgentDriver>;
  maxConcurrency?: number;
  /** A controllable step-deadline timer (spec 4.3), injected for deterministic deadline tests. */
  timer?: NonNullable<SupervisorOptions["timer"]>;
}): WriterRun {
  const dir = mkdtempSync(path.join(gitDoubleRoot(), `wr-${label}-`));
  const repo = path.join(dir, "repo");
  mkdirSync(repo);
  rawGit(repo, ["init", "-b", "main"]);
  rawGit(repo, ["config", "core.autocrlf", "false"]);
  rawGit(repo, ["config", "core.safecrlf", "false"]);
  // Every ref move is logged, so promotions are counted from git itself (never the journal).
  rawGit(repo, ["config", "core.logAllRefUpdates", "always"]);
  for (const [name, bytes] of Object.entries(options.baseFiles ?? { "seed.txt": "seed\n" })) {
    mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    writeFileSync(path.join(repo, name), bytes);
  }
  rawGit(repo, ["add", "-A"]);
  rawGit(repo, ["commit", "-m", "base"]);
  const base = rawGit(repo, ["rev-parse", "HEAD"]);

  const workRoot = path.join(dir, "work");
  mkdirSync(workRoot, { recursive: true });

  const checker = options.checker ?? new StubChecker(() => passResult({ checked: "answer.txt" }));
  const driver = new RecordingWriterDriver(options.writers);

  const newSupervisor = (): Supervisor => new Supervisor({
    workRoot,
    drivers: { ...(options.extraDrivers ?? {}), writer: driver },
    gitRunner: new SpawnGitRunner(),
    repoDir: repo,
    hostOS: process.platform === "win32" ? "windows" : "linux",
    ...(options.timer ? { timer: options.timer } : {}),
    ...(options.maxConcurrency !== undefined ? { maxConcurrency: options.maxConcurrency } : {}),
    checkerRunner: checker,
    commitServiceFactory: ({ journal, repository }) =>
      new FixtureCommitService(journal, repository, new TrustedWriterVerification(repository, checker), fixtureFence()),
  });
  const supervisor = newSupervisor();

  const commitJournal = (runId: string, opId: string): Journal =>
    new Journal(path.join(workRoot, "runs", runId, "commits", opId, "journal.jsonl"), repo);

  return {
    supervisor, workRoot, repo, base, driver, checker,
    commitJournal,
    freshSupervisor: newSupervisor,
    runRecords: (runId) => {
      const file = path.join(workRoot, "runs", runId, "journal.jsonl");
      return readFileSync(file, "utf8").split("\n").filter((l) => l.trim().length > 0).map((l) => JSON.parse(l) as JournalRecord);
    },
    refLog: (branch) => rawGit(repo, ["reflog", "show", "--format=%H", `refs/heads/${branch}`, "--"])
      .split("\n").filter((l) => l.length > 0),
    treeOf: (revision) => rawGit(repo, ["rev-parse", `${revision}^{tree}`]),
    git: (args) => rawGit(repo, args),
    assignedTip: (runId, opId = `${runId}-call-0`) => {
      const dispatch = commitJournal(runId, opId).readAll().find((row) => row.kind === "dispatch" && "format" in row);
      if (dispatch?.kind !== "dispatch" || !("format" in dispatch) || !dispatch.assignment) return base;
      return rawGit(repo, ["rev-parse", `refs/heads/${dispatch.assignment.branch}`]);
    },
    commitKinds: (runId, opId) => commitJournal(runId, opId).readAll().map((r) => r.kind),
    quarantineRefs: () => rawGit(repo, ["for-each-ref", "--format=%(objectname)", "refs/afw/quarantine"]),
    runIds: () => {
      try { return readdirSync(path.join(workRoot, "runs")).filter((n) => /^run-\d+$/.test(n)).sort(); }
      catch { return []; }
    },
    mergeService: (runId, opId) =>
      new SupervisorCommitService(commitJournal(runId, opId), repo, new TrustedWriterVerification(repo, checker), undefined),
  };
}

/** The write-assignment call surface a fenced-capture writer declares (spec 7.3 step 1). */
export function writeScript(
  prompt: string,
  permitted: ReadonlyArray<{ readonly path: string; readonly kinds: readonly string[] }>,
  checkerDigest = digest("checker"),
): string {
  return `async function run(){ return await agent(${JSON.stringify(prompt)}, ${writeOptions(permitted, checkerDigest)}); }`;
}

/** The literal `agent()` options object of a fenced writer call (optionally naming its driver). */
export function writeOptions(
  permitted: ReadonlyArray<{ readonly path: string; readonly kinds: readonly string[] }>,
  checkerDigest = digest("checker"),
  driver?: string,
): string {
  const write = { permitted, checker: { id: "check-answer", revision: 1, digest: checkerDigest } };
  return JSON.stringify({ ...(driver ? { driver } : {}), write });
}

export const WRITER_GRANT = workspaceWriteGrant();

/** The committed artifact's bytes at a ref path (for merged-tree assertions). */
export function show(repo: string, spec: string): string {
  return rawGit(repo, ["show", spec]);
}
export function revList(repo: string, range: string): string[] {
  return rawGit(repo, ["rev-list", range]).split("\n").filter((l) => l.length > 0);
}
