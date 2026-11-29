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

import { mkdirSync, rmSync } from "node:fs";
import * as path from "node:path";
import type { WorktreeBinding } from "./drivers/types.ts";

/** The result of running one git command. */
export interface GitResult {
  readonly stdout: string;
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

/** A created worktree: its binding plus the branch the manager cut. */
export interface CreatedWorktree {
  readonly binding: WorktreeBinding;
  readonly branch: string;
}

function assertSingleComponent(value: string, label: string): void {
  if (value.length === 0 || /[\\/]/.test(value) || value === "." || value === "..") {
    throw new Error(`${label} must be a single path component, got "${value}"`);
  }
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

    const baseCommit = opts.baseCommit ?? (await this.resolveHead(opts.repoDir));
    const worktreePath = path.join(opts.worktreesRoot, opts.runId, opts.task);
    const branch = `afw/${opts.runId}/${opts.task}`;

    // `-b` creates a NEW branch and fails if it already exists; `-B` would
    // force-move an existing branch, which the manager never does.
    const args = ["worktree", "add", "-b", branch, worktreePath, baseCommit];
    const result = await this.git.run(args, opts.repoDir);
    if (result.code !== 0) {
      throw new Error(
        `git worktree add failed (code ${result.code}): ${result.stderr || result.stdout}`,
      );
    }

    return {
      binding: { path: worktreePath, baseCommit, owner: opts.owner },
      branch,
    };
  }

  private async resolveHead(repoDir: string): Promise<string> {
    const result = await this.git.run(["rev-parse", "HEAD"], repoDir);
    if (result.code !== 0) {
      throw new Error(
        `git rev-parse HEAD failed (code ${result.code}): ${result.stderr || result.stdout}`,
      );
    }
    return result.stdout.trim();
  }

  /**
   * Reopen + VALIDATE a journaled worktree binding on resume, WITHOUT recreating its
   * branch. A fresh supervisor process has no in-memory record of the run, but the
   * worktree the original run cut still exists under the external work root; a resume
   * must reopen that binding rather than call `git worktree add -b <branch>` again,
   * which real git refuses for an already-existing branch (review runtime-r3 #9 /
   * acceptance-r3 #3). Runs the supervisor's OWN git verification over the recorded
   * path so a fresh process confirms the binding it will reconcile against is a real
   * git worktree; throws fail-closed when it is not.
   */
  async reopen(binding: WorktreeBinding): Promise<void> {
    const result = await this.git.run(["rev-parse", "--is-inside-work-tree"], binding.path);
    if (result.code !== 0 || result.stdout.trim() !== "true") {
      throw new Error(
        `the journaled worktree ${binding.path} is not a valid git worktree on resume ` +
          `(code ${result.code}): ${result.stderr || result.stdout}; refusing to recreate its branch`,
      );
    }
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
   * Report whether a worktree is clean (no untracked or modified paths). A dirty
   * worktree is never force-removed; its state is preserved for inspection.
   */
  async isClean(worktreePath: string): Promise<boolean> {
    const result = await this.git.run(["status", "--porcelain"], worktreePath);
    if (result.code !== 0) return false;
    return result.stdout.trim().length === 0;
  }

  /**
   * Remove a worktree ONLY when it is verified clean (and prune its
   * administrative entry). A dirty worktree is left in place rather than
   * force-removed, so uncommitted work is never silently discarded. Returns
   * whether the worktree was removed.
   */
  async remove(repoDir: string, worktreePath: string): Promise<boolean> {
    if (!(await this.isClean(worktreePath))) return false;
    // No `--force`: git refuses to drop a worktree with changes, a second guard.
    const result = await this.git.run(["worktree", "remove", worktreePath], repoDir);
    return result.code === 0;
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
  private readonly head: string;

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
    if (args[0] === "rev-parse" && args.includes("--is-inside-work-tree")) {
      // A fresh-process resume validates the journaled worktree binding without
      // recreating its branch; the double reports it IS a valid worktree.
      return { stdout: "true\n", stderr: "", code: 0 };
    }
    if (args[0] === "rev-parse") {
      return { stdout: `${this.head}\n`, stderr: "", code: 0 };
    }
    if (args[0] === "cat-file" && args[1] === "-t") {
      // `git cat-file -t <object>` reports an object's type. The double answers
      // "commit" for any non-empty object id (so the supervisor's commit-object
      // verification is exercised offline) and fails for an empty/absent id (so a
      // receipt whose commit is missing is rejected). Real git verifies the real SHA.
      const object = args[2];
      if (typeof object === "string" && object.length > 0) {
        return { stdout: "commit\n", stderr: "", code: 0 };
      }
      return { stdout: "", stderr: "fatal: Not a valid object name", code: 128 };
    }
    if (args[0] === "status" && args.includes("--porcelain")) {
      // `cwd` is the worktree; report it dirty when it has been marked so.
      const porcelain = this.dirty.has(path.resolve(cwd)) ? " M file.txt\n" : "";
      return { stdout: porcelain, stderr: "", code: 0 };
    }
    if (args[0] === "worktree" && args[1] === "add") {
      const target = args[4];
      if (typeof target === "string") {
        mkdirSync(target, { recursive: true });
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
