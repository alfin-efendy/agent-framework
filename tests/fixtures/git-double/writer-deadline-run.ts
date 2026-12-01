// End-to-end harness for driving a fenced-capture WRITER past its deadline through the
// REAL supervisor (spec 4.3, 6.6, 7.3 step 2; GATE-1 row F29). It stands up a real
// local git repository and a real supervisor whose writers write into their ASSIGNED
// checkouts, then lets the supervisor's own deadline path revoke, refuse, fence,
// inspect, quarantine and retire — and hand any waiting writer a fresh checkout.
//
// Three recording writer behaviours, keyed by the agent() prompt:
//   - `settle`         writes its files and returns (its process exit is then witnessed);
//   - `best-effort`    writes early files, holds past the deadline, ACKNOWLEDGES only the
//                      cancel request (best-effort), keeps working — writes its late files
//                      inside its checkout — and submits a LATE result claiming a written
//                      effect (a late commit request). Its process exit is witnessed only
//                      when the fixture calls `exit(opId)`;
//   - `witnessed-exit` writes early files, holds past the deadline and CONFIRMS
//                      termination on cancel with a process-exit witness.
//
// The witness is the fence source the supervisor consults (`writerFence`), accepted
// offline through the `commit-scene` spy on `observeIssuedFence`; the live OS-enforced
// fence witness (the Wave-6 launcher's `LauncherFenceSource`) is proven only on the
// Windows runner (GATE-2/GATE-3). No model call, no network — git is a declared tool.

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import {
  Journal,
  Supervisor,
  SupervisorCommitService,
  TrustedWriterVerification,
  fakeTemplate,
  type AgentDriver,
  type CancelResult,
  type DispatchRequest,
  type DriverContext,
  type OperationAssignment,
  type Settlement,
} from "@afw/workflow";
import type { CapabilityRecord, JournalRecord } from "@afw/schemas";
import { FixtureCommitService } from "./commit-scene.ts";
import { SpawnGitRunner, StubChecker, passResult, digest } from "./writer-run.ts";
import { gitDoubleRoot } from "./candidates.ts";

export { HAVE_GIT, WRITER_GRANT, StubChecker, passResult, digest } from "./writer-run.ts";

const COMMITTER = {
  GIT_AUTHOR_NAME: "afw-wd", GIT_AUTHOR_EMAIL: "wd@afw.local",
  GIT_COMMITTER_NAME: "afw-wd", GIT_COMMITTER_EMAIL: "wd@afw.local", GIT_CONFIG_NOSYSTEM: "1",
};

function rawGit(repo: string, args: readonly string[]): string {
  const result = spawnSync("git", ["--no-replace-objects", ...args], {
    cwd: repo, encoding: "utf8", windowsHide: true, env: { ...process.env, ...COMMITTER },
  });
  if ((result.status ?? 1) !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return (result.stdout ?? "").trim();
}

function tryGit(repo: string, args: readonly string[]): string | undefined {
  const result = spawnSync("git", ["--no-replace-objects", ...args], { cwd: repo, encoding: "utf8", windowsHide: true });
  return (result.status ?? 1) === 0 ? (result.stdout ?? "").trim() : undefined;
}

function writeFiles(root: string, files: Record<string, string> | undefined): void {
  for (const [name, content] of Object.entries(files ?? {})) {
    const target = path.join(root, name);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}

/** One scripted deadline-writer behaviour, keyed by the agent() prompt. */
export interface DeadlineWriterBehavior {
  readonly mode: "settle" | "best-effort" | "witnessed-exit";
  /** Files written into the assigned checkout at dispatch (before any deadline). */
  readonly early?: Record<string, string>;
  /** Files a best-effort worker writes inside its checkout AFTER acknowledging cancel. */
  readonly late?: Record<string, string>;
  /** The value the worker returns (advisory; the trusted side derives the real effect). */
  readonly value?: unknown;
  /** A best-effort worker whose exit is ALSO witnessed at cancel (the known-bad control). */
  readonly exitOnCancel?: boolean;
}

/**
 * A recording writer driver (`requiresFencedCapture`, in-process) with deadline
 * behaviours. It never captures, verifies, publishes or merges — the supervisor does.
 */
export class DeadlineWriterDriver implements AgentDriver {
  readonly id = "writer";
  readonly version = "1.0.0";
  readonly launch = "in-process" as const;
  readonly requiresFencedCapture = true;
  /** The op ids whose process exit is witnessed (the fence source reports `terminated`). */
  readonly exited = new Set<string>();
  /** The owning driver's cancel log. */
  readonly cancelled: string[] = [];
  /** The checkout each op was dispatched in (from the request it received). */
  readonly checkouts = new Map<string, string>();
  /** The op ids that submitted a late result after acknowledging cancel. */
  readonly lateSubmitted: string[] = [];
  private readonly prompts = new Map<string, string>();
  private readonly held = new Map<string, (settlement: Settlement) => void>();

  constructor(private readonly behaviors: Record<string, DeadlineWriterBehavior>) {}

  /** The declared cancellation capability of the behaviour an op runs (evidence only). */
  cancellationOf(opId: string): "best-effort" | "confirmed" | undefined {
    const mode = this.behaviors[this.prompts.get(opId) ?? ""]?.mode;
    return mode === "witnessed-exit" ? "confirmed" : mode === "best-effort" ? "best-effort" : undefined;
  }

  /** Witness the op's process exit (the fence source then reports `terminated`). */
  exit(opId: string): void {
    this.exited.add(opId);
  }

  async capability(ctx: DriverContext): Promise<CapabilityRecord> {
    return fakeTemplate(ctx.hostOS, ctx.model);
  }

  dispatch(req: DispatchRequest): Promise<Settlement> {
    const behavior = this.behaviors[req.prompt] ?? { mode: "settle" as const };
    this.prompts.set(req.opId, req.prompt);
    this.checkouts.set(req.opId, req.worktree.path);
    writeFiles(req.worktree.path, behavior.early);
    const value = behavior.value ?? "four";
    if (behavior.mode === "settle") {
      // The worker returns and its process exits: the exit is witnessed.
      this.exited.add(req.opId);
      return Promise.resolve({ opId: req.opId, outcome: "value", value, usage: { driver: this.id },
        sideEffect: "written", outputSource: "text", raw: { writer: true } });
    }
    return new Promise<Settlement>((resolve) => this.held.set(req.opId, resolve));
  }

  async cancel(opId: string): Promise<CancelResult> {
    this.cancelled.push(opId);
    const behavior = this.behaviors[this.prompts.get(opId) ?? ""];
    const resolve = this.held.get(opId);
    const checkout = this.checkouts.get(opId);
    if (behavior?.mode === "witnessed-exit") {
      // Termination is confirmed with a process-exit witness; the process never settles a value.
      this.exited.add(opId);
      resolve?.({ opId, outcome: "failure", usage: { driver: this.id }, sideEffect: "none", outputSource: "text",
        failure: { code: "worker-exited", message: "the worker process exited on cancel",
          remediation: "none", retriable: false },
        raw: { exited: true } });
      return { opId, cancelled: "confirmed" };
    }
    if (behavior?.exitOnCancel) this.exited.add(opId);
    // Best-effort: the request is acknowledged, but the worker keeps working — it writes
    // inside its checkout and then submits a late result claiming a written effect.
    setTimeout(() => {
      if (checkout) writeFiles(checkout, behavior?.late);
      this.lateSubmitted.push(opId);
      resolve?.({ opId, outcome: "value", value: behavior?.value ?? "late", usage: { driver: this.id },
        sideEffect: "written", outputSource: "text", raw: { late: true } });
    }, 25);
    return { opId, cancelled: "best-effort" };
  }
}

export interface DeadlineRun {
  readonly supervisor: Supervisor;
  readonly workRoot: string;
  readonly repo: string;
  readonly base: string;
  readonly driver: DeadlineWriterDriver;
  readonly checker: StubChecker;
  freshSupervisor(): Supervisor;
  /** The tagged commit journal rows of a writer op. */
  commitRows(runId: string, opId: string): JournalRecord[];
  /** The kinds recorded in a writer op's commit journal, in order. */
  commitKinds(runId: string, opId: string): string[];
  /** The legacy run journal rows. */
  runRows(runId: string): JournalRecord[];
  /** The current tip of the run's assigned branch. */
  assignedTip(runId: string, opId?: string): string;
  /** The late-diff quarantine refs (name -> commit). */
  lateQuarantine(): Record<string, string>;
  /** A file's bytes at a revision, or undefined when absent. */
  fileAt(revision: string, file: string): string | undefined;
  /** The paths in a revision's tree. */
  pathsAt(revision: string): string[];
  /** A commit service over a writer op's commit journal, for the explicit §7.3-step-5 merge. */
  mergeService(runId: string, opId: string): SupervisorCommitService;
}

/**
 * Stand up a real repo + supervisor + deadline writer. The supervisor's
 * `commitServiceFactory` builds the REAL commit service (fixture fence + stub checker)
 * and `writerFence` hands the same witness to the deadline lifecycle.
 */
export function makeDeadlineRun(label: string, options: {
  writers: Record<string, DeadlineWriterBehavior>;
  checker?: StubChecker;
  baseFiles?: Record<string, string>;
  credentialSeeds?: readonly string[];
  gitRunner?: SpawnGitRunner;
}): DeadlineRun {
  const dir = mkdtempSync(path.join(gitDoubleRoot(), `wd-${label}-`));
  const repo = path.join(dir, "repo");
  mkdirSync(repo);
  rawGit(repo, ["init", "-b", "main"]);
  rawGit(repo, ["config", "core.autocrlf", "false"]);
  rawGit(repo, ["config", "core.safecrlf", "false"]);
  writeFiles(repo, options.baseFiles ?? { "seed.txt": "seed\n" });
  rawGit(repo, ["add", "-A"]);
  rawGit(repo, ["commit", "-m", "base"]);
  const base = rawGit(repo, ["rev-parse", "HEAD"]);
  const workRoot = path.join(dir, "work");
  mkdirSync(workRoot, { recursive: true });

  const checker = options.checker ?? new StubChecker(() => passResult({ checked: "answer.txt" }));
  const driver = new DeadlineWriterDriver(options.writers);
  const fence = {
    observe: (a: OperationAssignment) => driver.exited.has(a.opId)
      ? { runId: a.runId, opId: a.opId, attemptId: a.attemptId, observation: "terminated" as const,
          evidenceDigest: digest(["process-exit", a.attemptId]) }
      : undefined,
  };
  // Register the fixture fence source with the offline fence spy before any capture.
  void new FixtureCommitService(new Journal(path.join(dir, "fence-registration.jsonl"), repo), repo,
    new TrustedWriterVerification(repo, checker), fence);

  const freshSupervisor = () => new Supervisor({
    workRoot,
    drivers: { writer: driver },
    gitRunner: options.gitRunner ?? new SpawnGitRunner(),
    repoDir: repo,
    hostOS: process.platform === "win32" ? "windows" : "linux",
    maxConcurrency: 4,
    ...(options.credentialSeeds ? { credentialSeeds: options.credentialSeeds } : {}),
    checkerRunner: checker,
    commitServiceFactory: ({ journal, repository }) =>
      new FixtureCommitService(journal, repository, new TrustedWriterVerification(repository, checker), fence),
    writerFence: () => fence,
  });

  const commitJournal = (runId: string, opId: string): Journal =>
    new Journal(path.join(workRoot, "runs", runId, "commits", opId, "journal.jsonl"), repo);

  return {
    supervisor: freshSupervisor(), workRoot, repo, base, driver, checker, freshSupervisor,
    commitRows: (runId, opId) => commitJournal(runId, opId).readAll(),
    commitKinds: (runId, opId) => commitJournal(runId, opId).readAll().map((r) => r.kind),
    runRows: (runId) => new Journal(path.join(workRoot, "runs", runId, "journal.jsonl")).readAll(),
    assignedTip: (runId, opId = `${runId}-call-0`) => {
      const dispatch = commitJournal(runId, opId).readAll().find((row) => row.kind === "dispatch" && "format" in row);
      if (dispatch?.kind !== "dispatch" || !("format" in dispatch) || !dispatch.assignment) return base;
      return rawGit(repo, ["rev-parse", `refs/heads/${dispatch.assignment.branch}`]);
    },
    lateQuarantine: () => Object.fromEntries(
      (tryGit(repo, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/afw/quarantine/late"]) ?? "")
        .split("\n").filter(Boolean).map((line) => line.split(" ") as [string, string])),
    fileAt: (revision, file) => tryGit(repo, ["show", `${revision}:${file}`]),
    pathsAt: (revision) => rawGit(repo, ["ls-tree", "-r", "--name-only", revision]).split("\n").filter(Boolean).sort(),
    mergeService: (runId, opId) =>
      new SupervisorCommitService(commitJournal(runId, opId), repo, new TrustedWriterVerification(repo, checker), undefined),
  };
}

/** A two-writer script: a timed writer, then a waiting successor writer. */
export function deadlineScript(slow: string, timeoutMs: number, successor: string,
  slowScope: ReadonlyArray<{ path: string; kinds: readonly string[] }>,
  successorScope: ReadonlyArray<{ path: string; kinds: readonly string[] }>): string {
  const checker = { id: "check-answer", revision: 1, digest: digest("checker") };
  const slowWrite = { permitted: slowScope, checker };
  const successorWrite = { permitted: successorScope, checker };
  return "async function run(){ " +
    `const a = await agent(${JSON.stringify(slow)}, { write: ${JSON.stringify(slowWrite)}, timeoutMs: ${timeoutMs} }); ` +
    `const b = await agent(${JSON.stringify(successor)}, { write: ${JSON.stringify(successorWrite)} }); ` +
    "return { a: a, b: b }; }";
}
