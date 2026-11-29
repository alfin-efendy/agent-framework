// A hermetic REAL-git runner + disposable-repo helper for the G-E replay lane (spec
// section 16, G-E; review acceptance-r3 #3 / #5 / #6 and the non-blocking env item).
//
// G-E needs the supervisor's OWN worktree creation, reopen and receipt verification to
// run against a REAL `git` repository (not the in-memory test double), so a fresh-process
// resume genuinely reopens the journaled worktree and the receipt verifier checks real
// SHAs/branches/bytes. This runner runs the REAL `git` binary but with an ALLOWLISTED,
// work-root-private environment and git's AUTOMATIC ENVIRONMENT EXTENSION DISABLED: it
// inherits NO operator `GIT_*` variable (so an exported `GIT_DIR` / `GIT_WORK_TREE` /
// `GIT_INDEX_FILE` / `GIT_CONFIG*` can never redirect an operation onto the project repo
// or away from the disposable one), reads no system or global gitconfig, and resolves a
// work-root-private `HOME`. `core.autocrlf`/`core.eol` are pinned so committed bytes are
// verbatim — the supervisor's receipt verifier re-derives the artifact digest from the
// committed blob, which must byte-match the checker digest. All generated repositories
// live under the external work root, never in the repository tree.

import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import type { GitResult, GitRunner } from "@afw/workflow";
import { minimalHostEnv } from "./env.ts";

/** The directly-spawnable `git` executable (resolved once; absent only if git is off PATH). */
const GIT_EXE = Bun.which("git");

/** A hermetic git author identity (email assembled so no literal address is committed). */
export const GIT_AUTHOR = { name: "afw-ge", email: ["afw-ge", "localhost"].join("@") } as const;

/**
 * A `GitRunner` that runs the REAL `git` with a hermetic, work-root-private environment
 * and git's automatic env extension disabled (no inherited `GIT_*`, no system/global
 * config). Constructed with a work-root-private scratch directory for its empty global
 * config and private `HOME`/`TEMP`.
 */
export class HermeticGitRunner implements GitRunner {
  private readonly env: Record<string, string>;
  private readonly exe: string;

  constructor(privateDir: string) {
    mkdirSync(privateDir, { recursive: true });
    // An EMPTY global config so no real `~/.gitconfig` is read (combined with
    // GIT_CONFIG_NOSYSTEM, git reads no ambient configuration at all).
    const emptyConfig = path.join(privateDir, "empty-gitconfig");
    writeFileSync(emptyConfig, "", "utf8");
    // `minimalHostEnv` builds the environment from an allowlist (PATH + the system
    // variables a child needs) plus a work-root-private HOME/USERPROFILE/TEMP, and
    // inherits NO `GIT_*` variable from the operator. The git-hardening overrides make
    // the absence explicit and deterministic.
    this.env = minimalHostEnv(privateDir, {
      // Disposable commits are replay fixtures. Stable timestamps keep their real
      // object IDs reproducible when the same tree and parent are recorded again.
      GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: emptyConfig,
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
    });
    if (!GIT_EXE) {
      throw new Error("the hermetic git runner requires a `git` binary on PATH");
    }
    this.exe = GIT_EXE;
  }

  async run(args: readonly string[], cwd: string): Promise<GitResult> {
    // Pin core.autocrlf/eol so committed bytes stay verbatim (the supervisor's receipt
    // verifier re-derives the artifact digest from the committed blob — review
    // runtime-r3 #3). `-c` options precede the subcommand, so a caller may still pass
    // its own `-c user.name=…` for a commit.
    const result = spawnSync(this.exe, ["-c", "core.autocrlf=false", "-c", "core.eol=lf", ...args], {
      cwd,
      env: this.env,
      encoding: "buffer",
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    });
    return {
      stdout: args[0] === "cat-file" && args[1] === "blob" ? "" : (result.stdout?.toString("utf8") ?? ""),
      ...(result.stdout ? { stdoutBytes: result.stdout } : {}),
      stderr: result.stderr?.toString("utf8") ?? "",
      code: typeof result.status === "number" ? result.status : 1,
    };
  }
}

/**
 * Create a disposable REAL git repository under the work root and return its path with
 * a resolved initial `HEAD` commit, so a supervisor can cut worktrees from it with real
 * `git worktree add -b`. The repo is hermetic (its git runs with no ambient config) and
 * lives entirely under the external work root — it never touches the project tree.
 */
export async function initDisposableRepo(dir: string, git: HermeticGitRunner): Promise<{ repoDir: string; baseCommit: string }> {
  mkdirSync(dir, { recursive: true });
  const init = await git.run(["init", "-b", "afw-base"], dir);
  if (init.code !== 0) throw new Error(`disposable git init failed: ${init.stderr || init.stdout}`);
  writeFileSync(path.join(dir, ".afw-base"), "disposable base\n", "utf8");
  await git.run(["add", "-A"], dir);
  const commit = await git.run(
    ["-c", `user.name=${GIT_AUTHOR.name}`, "-c", `user.email=${GIT_AUTHOR.email}`, "commit", "--no-gpg-sign", "-m", "afw disposable base"],
    dir,
  );
  if (commit.code !== 0) throw new Error(`disposable git commit failed: ${commit.stderr || commit.stdout}`);
  const head = await git.run(["rev-parse", "HEAD"], dir);
  if (head.code !== 0) throw new Error(`disposable git rev-parse HEAD failed: ${head.stderr || head.stdout}`);
  return { repoDir: dir, baseCommit: head.stdout.trim() };
}
