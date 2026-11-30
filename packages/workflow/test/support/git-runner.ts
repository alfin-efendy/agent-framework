import { mkdirSync, rmSync } from "node:fs";
import * as path from "node:path";
import type { GitResult, GitRunner } from "../../src/worktree.ts";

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
