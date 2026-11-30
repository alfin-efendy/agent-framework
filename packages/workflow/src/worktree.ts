// The worktree manager (spec section 9.6).
//
// Creates git worktrees itself with `git worktree add -b` — **never `-B`**, so an
// existing branch is never force-moved — records ownership and the base commit
// **before** dispatch, and verifies at settlement that only paths under the
// worktree changed. Clean worktrees are removed.
//
// Git is driven through an injected `GitRunner`, so the unit tests exercise the
// manager with a **test double** that records the exact argv (asserting `-b`,
// never `-B`) and simulates the tree, keeping the unit offline. The real
// `git`-backed runner is the one used on the Windows acceptance runner (T11).

import { isRunId } from "@afw/schemas";
import { lstatSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import * as path from "node:path";
import type { WorktreeBinding } from "./drivers/types.ts";

export interface CheckoutWriteObserver {
  /** Wave 3 supplies complete write observations for the assigned checkout from its launcher boundary. */
  observedWrites(checkout: string): Promise<readonly string[] | undefined>;
}

/** The result of running one git command. */
export interface GitResult {
  readonly stdout: string;
  /** The unmodified stdout bytes when provided by the runner. */
  readonly stdoutBytes?: Uint8Array;
  readonly stderr: string;
  readonly code: number;
}

/** The seam through which the manager runs git. */
export interface GitRunner {
  run(args: readonly string[], cwd: string): Promise<GitResult>;
}

/** Options for creating a worktree. */
export interface CreateWorktreeOptions {
  /** The run the worktree belongs to. */
  readonly runId: string;
  /** The task slug (a single path component). */
  readonly task: string;
  /** The repository the worktree is cut from. */
  readonly repoDir: string;
  /** The directory worktrees are created under (`%AFW_WORK_ROOT%/worktrees`). */
  readonly worktreesRoot: string;
  /** The owner recorded for the worktree (the run or the worker account). */
  readonly owner: string;
  /** An explicit base commit; resolved from `HEAD` when omitted. */
  readonly baseCommit?: string;
}

/** A created worktree and its assigned branch and Git repository. */
export interface CreatedWorktree {
  readonly binding: WorktreeBinding;
  readonly branch: string;
  readonly repository: string;
}

function assertSingleComponent(value: string, label: string): void {
  if (value.length === 0 || /[\\/]/.test(value) || value === "." || value === "..") {
    throw new Error(`${label} must be a single path component, got "${value}"`);
  }
}

export function isFullCommitId(value: unknown): value is string {
  return typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
}

function samePath(left: string, right: string): boolean {
  if (process.platform !== "win32") return left === right;
  return left.replaceAll("/", "\\").toLowerCase() === right.replaceAll("/", "\\").toLowerCase();
}

function pathPresent(location: string): boolean {
  try {
    lstatSync(location);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function worktreeLocation(opts: CreateWorktreeOptions): { checkout: string; branch: string } {
  if (!isRunId(opts.runId)) throw new Error("runId must be a single path component");
  assertSingleComponent(opts.task, "task");
  const root = path.resolve(opts.worktreesRoot);
  const canonicalRoot = realpathSync(root);
  const expectedRoot = path.join(realpathSync(path.dirname(root)), path.basename(root));
  if (!samePath(canonicalRoot, expectedRoot)) throw new Error("the worktrees root is redirected");
  const runDir = path.join(canonicalRoot, opts.runId);
  if (pathPresent(runDir) && !samePath(realpathSync(runDir), runDir)) {
    throw new Error("the worktree run directory is redirected");
  }
  return { checkout: path.join(runDir, opts.task), branch: `afw/${opts.runId}/${opts.task}` };
}

/** Create and manage git worktrees for a run. */
export class WorktreeManager {
  private readonly git: GitRunner;

  constructor(git: GitRunner) {
    this.git = git;
  }

  /**
   * Create a worktree with `git worktree add -b <branch> <path> <base>`. Records
   * ownership and the base commit in the returned binding. Never uses `-B`.
   */
  async create(opts: CreateWorktreeOptions): Promise<CreatedWorktree> {
    assertSingleComponent(opts.runId, "runId");
    assertSingleComponent(opts.task, "task");
    mkdirSync(opts.worktreesRoot, { recursive: true });
    const { checkout, branch } = worktreeLocation(opts);
    const baseCommit = await this.resolveCommit(opts.repoDir, opts.baseCommit ?? "HEAD");
    const repository = await this.repositoryIdentity(opts.repoDir);
    if (pathPresent(checkout) && !samePath(realpathSync(checkout), checkout)) {
      throw new Error("the worktree checkout is redirected");
    }

    // `-b` creates a NEW branch and fails if it already exists; `-B` would
    // force-move an existing branch, which the manager never does.
    const args = ["worktree", "add", "-b", branch, checkout, baseCommit];
    const result = await this.git.run(args, opts.repoDir);
    if (result.code !== 0) {
      throw new Error(
        `git worktree add failed (code ${result.code}): ${result.stderr || result.stdout}`,
      );
    }

    return {
      binding: { path: checkout, baseCommit, owner: opts.owner },
      branch,
      repository,
    };
  }

  private async resolveCommit(repoDir: string, revision: string): Promise<string> {
    const result = await this.git.run(["rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`], repoDir);
    const commit = result.stdout.trim();
    if (result.code !== 0 || !isFullCommitId(commit)) {
      throw new Error("Git could not resolve the worktree commit");
    }
    return commit;
  }

  /** Resolve the common Git directory shared by a repository and its linked worktrees. */
  async repositoryIdentity(repoDir: string): Promise<string> {
    const common = await this.git.run(["rev-parse", "--path-format=absolute", "--git-common-dir"], repoDir);
    if (common.code !== 0 || !path.isAbsolute(common.stdout.trim())) {
      throw new Error("Git could not resolve the worktree repository");
    }
    return realpathSync(common.stdout.trim());
  }

  /** Validate the recorded binding and use the configured repository to read retained Git objects. */
  async reopen(
    recorded: CreatedWorktree,
    opts: CreateWorktreeOptions,
  ): Promise<{ verificationDir: string; checkoutPresent: boolean }> {
    const { binding } = recorded;
    const { checkout, branch } = worktreeLocation(opts);
    if (binding?.owner !== opts.owner || recorded.branch !== branch ||
        typeof binding.path !== "string" || !samePath(binding.path, checkout)) {
      throw new Error("the recorded worktree does not match the assigned run, checkout path and branch");
    }

    const verificationDir = realpathSync(opts.repoDir);
    const repository = await this.repositoryIdentity(verificationDir);
    if (typeof recorded.repository !== "string" || !samePath(recorded.repository, repository)) {
      throw new Error("the recorded worktree repository changed");
    }
    const ref = `refs/heads/${branch}`;
    const branchTip = await this.git.run(["show-ref", "--hash", "--verify", ref], verificationDir);
    const tip = branchTip.stdout.trim();
    if (branchTip.code !== 0 || !isFullCommitId(tip)) {
      throw new Error("the recorded worktree branch is missing");
    }
    if (!isFullCommitId(binding.baseCommit) ||
        await this.resolveCommit(verificationDir, binding.baseCommit) !== binding.baseCommit ||
        (opts.baseCommit !== undefined && await this.resolveCommit(verificationDir, opts.baseCommit) !== binding.baseCommit) ||
        (await this.git.run(["merge-base", "--is-ancestor", binding.baseCommit, tip], verificationDir)).code !== 0) {
      throw new Error("the assigned branch does not preserve the recorded worktree base");
    }

    const checkoutPresent = pathPresent(checkout);
    if (checkoutPresent) {
      if (!samePath(realpathSync(checkout), checkout)) throw new Error("the recorded checkout path is redirected");
      const top = await this.git.run(["rev-parse", "--show-toplevel"], checkout);
      if (top.code !== 0 || !path.isAbsolute(top.stdout.trim()) ||
          !samePath(realpathSync(top.stdout.trim()), checkout)) {
        throw new Error("the recorded checkout path is not the root of a Git worktree");
      }
      if (!samePath(await this.repositoryIdentity(checkout), repository)) {
        throw new Error("the recorded checkout belongs to a different Git repository");
      }
      const head = await this.git.run(["symbolic-ref", "--quiet", "HEAD"], checkout);
      if (head.code !== 0 || head.stdout.trim() !== ref) {
        throw new Error("the recorded checkout is on a different branch");
      }
    }
    return { verificationDir, checkoutPresent };
  }

  /** Reattach a removed checkout to the retained assigned branch before a live dispatch. */
  async restore(recorded: CreatedWorktree, opts: CreateWorktreeOptions): Promise<void> {
    const { verificationDir, checkoutPresent } = await this.reopen(recorded, opts);
    if (checkoutPresent) return;
    const result = await this.git.run(["worktree", "add", "--", recorded.binding.path, recorded.branch], verificationDir);
    if (result.code !== 0) throw new Error("Git could not reattach the recorded worktree branch");
    await this.reopen(recorded, opts);
  }

  /**
   * Assert every changed path is under the worktree. Returns the offending paths
   * (empty when all writes are confined). Used at settlement so an out-of-worktree
   * write is caught even if a layer below failed open.
   */
  static assertWritesConfined(
    worktreePath: string,
    changedPaths: readonly string[],
  ): string[] {
    const root = path.resolve(worktreePath);
    const rootComponents = root.split(/[\\/]+/).filter(Boolean);
    const offending: string[] = [];
    for (const changed of changedPaths) {
      const abs = path.resolve(changed);
      const comps = abs.split(/[\\/]+/).filter(Boolean);
      if (comps.length < rootComponents.length) {
        offending.push(changed);
        continue;
      }
      const fold = process.platform === "win32";
      let contained = true;
      for (let i = 0; i < rootComponents.length; i++) {
        const a = fold ? rootComponents[i]!.toLowerCase() : rootComponents[i]!;
        const b = fold ? comps[i]!.toLowerCase() : comps[i]!;
        if (a !== b) {
          contained = false;
          break;
        }
      }
      if (!contained) offending.push(changed);
    }
    return offending;
  }

  /**
   * The absolute paths changed in the worktree against its index/HEAD, including
   * ignored, untracked and renamed files (both sides). Driven through the injected git seam to stay offline-testable.
   */
  async changedPaths(worktreePath: string): Promise<string[]> {
    const root = path.resolve(worktreePath);
    const result = await this.git.run(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored"], worktreePath);
    if (result.code !== 0) {
      throw new Error(`git status failed (code ${result.code}): ${result.stderr || result.stdout}`);
    }
    const fields = result.stdout.split("\0");
    const changed: string[] = [];
    for (let i = 0; i < fields.length; i++) {
      const entry = fields[i];
      if (!entry || entry.length < 4) continue;
      const status = entry.slice(0, 2);
      const relative = entry.slice(3);
      // A rename or copy records the original path as the following NUL field.
      if (status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C") {
        const original = fields[++i];
        if (original) changed.push(path.resolve(root, original));
      }
      changed.push(path.resolve(root, relative));
    }
    return changed;
  }

  /** Git supplies a checkout inventory. Confinement also requires independent write observations. */
  async assertSettlementConfined(worktreePath: string, observer?: CheckoutWriteObserver): Promise<{ confined: boolean; offending: string[] }> {
    const inventory = await this.changedPaths(worktreePath);
    const writes = await observer?.observedWrites(worktreePath);
    const offending = WorktreeManager.assertWritesConfined(worktreePath, [...inventory, ...(writes ?? [])]);
    return { confined: writes !== undefined && offending.length === 0, offending };
  }

  /**
   * Report whether a worktree is clean (no untracked or modified paths). A dirty
   * worktree is never force-removed; its state is preserved for inspection.
   */
  async isClean(worktreePath: string): Promise<boolean> {
    if (!pathPresent(worktreePath)) return false;
    const result = await this.git.run(["status", "--porcelain", "--untracked-files=normal", "--ignored"], worktreePath);
    if (result.code !== 0) {
      throw new Error(`git status failed (code ${result.code}): ${result.stderr || result.stdout}`);
    }
    return result.stdout.trim().length === 0;
  }

  /**
   * Remove a worktree ONLY when it is verified clean (and prune its
   * administrative entry). A dirty worktree is left in place rather than
   * force-removed, so uncommitted work is never silently discarded. Returns
   * whether the worktree was removed. Git errors propagate to the caller.
   */
  async remove(repoDir: string, worktreePath: string): Promise<boolean> {
    if (!(await this.isClean(worktreePath))) return false;
    // No `--force`: git refuses to drop a worktree with changes, a second guard.
    const result = await this.git.run(["worktree", "remove", worktreePath], repoDir);
    if (result.code !== 0) {
      throw new Error(`git worktree remove failed (code ${result.code}): ${result.stderr || result.stdout}`);
    }
    return true;
  }
}

/**
 * An in-memory `GitRunner` test double. It answers `rev-parse HEAD` with a fixed
 * commit, simulates `worktree add` by creating the directory, records every argv
 * for assertions, and **fails any command that uses `-B`** (so a test proves the
 * manager never force-moves a branch).
 */
export class RecordingGitRunner implements GitRunner {
  readonly calls: string[][] = [];
  readonly blobs = new Map<string, Uint8Array>();
  private readonly head: string;
  private readonly checkoutRepos = new Map<string, string>();
  private repository: string | undefined;

  constructor(head = "0".repeat(40)) {
    this.head = head;
  }

  /** Worktree paths the test double has been told are dirty (status non-empty). */
  readonly dirty = new Set<string>();

  /** Mark a worktree dirty so `status --porcelain` reports uncommitted changes. */
  markDirty(worktreePath: string): void {
    this.dirty.add(path.resolve(worktreePath));
  }

  async run(args: readonly string[], cwd: string): Promise<GitResult> {
    this.calls.push([...args]);
    if (args.includes("-B")) {
      return { stdout: "", stderr: "refusing -B in the test double", code: 1 };
    }
    if (args[0] === "rev-parse" && args.includes("--git-common-dir")) {
      const repo = this.checkoutRepos.get(cwd) ?? cwd;
      this.repository = repo;
      return { stdout: `${repo}\n`, stderr: "", code: 0 };
    }
    if (args[0] === "rev-parse" && args.includes("--show-toplevel")) {
      // Resume queries the repository first. A fresh double can reopen the
      // directory left by a previous instance using that repository identity.
      if (!this.checkoutRepos.has(cwd)) this.checkoutRepos.set(cwd, this.repository ?? cwd);
      return { stdout: `${cwd}\n`, stderr: "", code: 0 };
    }
    if (args[0] === "rev-parse" || args[0] === "show-ref") {
      return { stdout: `${this.head}\n`, stderr: "", code: 0 };
    }
    if (args[0] === "symbolic-ref" && args.includes("HEAD")) {
      const runId = path.basename(path.dirname(cwd));
      return { stdout: `refs/heads/afw/${runId}/${path.basename(cwd)}\n`, stderr: "", code: 0 };
    }
    if (args[0] === "merge-base" && args[1] === "--is-ancestor") {
      return { stdout: "", stderr: "", code: args[2] === this.head && args[3] === this.head ? 0 : 1 };
    }
    if (args[0] === "cat-file" && args[1] === "blob") {
      const bytes = this.blobs.get(args[2] ?? "");
      return bytes === undefined
        ? { stdout: "", stderr: "the test blob is missing", code: 1 }
        : { stdout: Buffer.from(bytes).toString("utf8"), stdoutBytes: bytes, stderr: "", code: 0 };
    }
    if (args[0] === "status" && args.includes("--porcelain")) {
      // `cwd` is the worktree; report it dirty when it has been marked so.
      const porcelain = this.dirty.has(path.resolve(cwd)) ? " M file.txt\n" : "";
      return { stdout: porcelain, stderr: "", code: 0 };
    }
    if (args[0] === "worktree" && args[1] === "add") {
      const target = args[2] === "-b" ? args[4] : args[3];
      if (typeof target === "string") {
        mkdirSync(target, { recursive: true });
        this.checkoutRepos.set(target, cwd);
      }
      return { stdout: "", stderr: "", code: 0 };
    }
    if (args[0] === "worktree" && args[1] === "remove") {
      const target = args[args.length - 1];
      // Mirror git: refuse to remove a dirty worktree without --force.
      if (typeof target === "string" && this.dirty.has(path.resolve(target))) {
        return { stdout: "", stderr: "worktree is dirty; refusing to remove", code: 1 };
      }
      if (typeof target === "string") {
        rmSync(target, { recursive: true, force: true });
      }
      return { stdout: "", stderr: "", code: 0 };
    }
    return { stdout: "", stderr: "", code: 0 };
  }
}
