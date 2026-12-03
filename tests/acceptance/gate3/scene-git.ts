// Real git for the GATE-3 writer sequence (spec 7.3, 7.4, 15 GATE-3), shared by the real legs
// and the rehearsal (a production module: no rehearsal dependency).
//
// The sequence inspects every outcome from git itself, independently of the
// supervisor's journal: refs, reflogs (every ref move), commit parents, trees and the
// blobs of a tree. Git runs hermetically: an allow-listed environment with a private
// home, no system or global configuration and no inherited `GIT_*` variable, so an
// operator's exported `GIT_DIR` can never redirect an operation onto another
// repository. Every repository lives under the external work root.

import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { minimalHostEnv } from "../lib/env.ts";

/** The hermetic author identity of trusted test-side commits (the address is assembled). */
const AUTHOR = { name: "afw-gate3", email: ["afw-gate3", "localhost"].join("@") } as const;

const envCache = new Map<string, Record<string, string>>();

/** The hermetic environment for git commands run from `privateDir`'s scene. */
export function hermeticGitEnv(privateDir: string): Record<string, string> {
  const cached = envCache.get(privateDir);
  if (cached) return cached;
  const home = path.join(privateDir, "git-home");
  mkdirSync(home, { recursive: true });
  const emptyConfig = path.join(home, "empty-gitconfig");
  writeFileSync(emptyConfig, "", "utf8");
  const env = minimalHostEnv(home, {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: emptyConfig,
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: AUTHOR.name, GIT_AUTHOR_EMAIL: AUTHOR.email,
    GIT_COMMITTER_NAME: AUTHOR.name, GIT_COMMITTER_EMAIL: AUTHOR.email,
  });
  envCache.set(privateDir, env);
  return env;
}

/** Whether a `git` executable is available (the sequence needs real git). */
export const HAVE_GIT = (() => {
  try {
    return spawnSync("git", ["--version"], { stdio: "ignore", windowsHide: true }).status === 0;
  } catch {
    return false;
  }
})();

/** Run git in `cwd`, returning the trimmed stdout; throws with stderr on a non-zero exit. */
export function git(cwd: string, privateDir: string, args: readonly string[], extraEnv: Record<string, string> = {}): string {
  const result = spawnSync("git", ["--no-replace-objects", "-c", "core.autocrlf=false", "-c", "core.eol=lf", ...args], {
    cwd, encoding: "utf8", windowsHide: true, env: { ...hermeticGitEnv(privateDir), ...extraEnv }, maxBuffer: 64 * 1024 * 1024,
  });
  if ((result.status ?? 1) !== 0) throw new Error(`git ${args[0]} failed: ${(result.stderr ?? "").trim()}`);
  return (result.stdout ?? "").trim();
}

/** Run git and return the exit status without throwing (for an expected refusal). */
export function gitStatus(cwd: string, privateDir: string, args: readonly string[]): number {
  const result = spawnSync("git", ["--no-replace-objects", ...args], {
    cwd, encoding: "utf8", windowsHide: true, env: hermeticGitEnv(privateDir),
  });
  return result.status ?? 1;
}

/** Create a repository with the given base files committed on `main`; returns the base commit. */
export function initSceneRepo(repo: string, privateDir: string, files: Readonly<Record<string, string>>): string {
  mkdirSync(repo, { recursive: true });
  git(repo, privateDir, ["init", "-b", "main"]);
  git(repo, privateDir, ["config", "core.autocrlf", "false"]);
  git(repo, privateDir, ["config", "core.safecrlf", "false"]);
  // The quarantine refs and their reflogs are the deepest files a scene writes; Git for Windows
  // creates paths past 260 characters only with long-path support (ignored elsewhere).
  git(repo, privateDir, ["config", "core.longpaths", "true"]);
  // Every ref move is logged, so promotions are counted from git itself, never the journal.
  git(repo, privateDir, ["config", "core.logAllRefUpdates", "always"]);
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(repo, name);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
  }
  git(repo, privateDir, ["add", "-A"]);
  git(repo, privateDir, ["commit", "--no-gpg-sign", "-m", "gate3 base"]);
  return git(repo, privateDir, ["rev-parse", "HEAD"]);
}

/** The tip of a ref, or "" when it does not exist. */
export function refTip(repo: string, privateDir: string, ref: string): string {
  try {
    return git(repo, privateDir, ["rev-parse", "--verify", "--quiet", ref]);
  } catch {
    return "";
  }
}

/** The number of moves recorded for a branch ref (its reflog length, creation included). */
export function refMoves(repo: string, privateDir: string, branch: string): number {
  try {
    return git(repo, privateDir, ["reflog", "show", "--format=%H", `refs/heads/${branch}`, "--"]).split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}

/** A commit's tree id. */
export function treeOf(repo: string, privateDir: string, revision: string): string {
  return git(repo, privateDir, ["rev-parse", `${revision}^{tree}`]);
}

/** A commit's parent ids, in order. */
export function parentsOf(repo: string, privateDir: string, commit: string): string[] {
  return git(repo, privateDir, ["show", "-s", "--format=%P", commit, "--"]).split(/\s+/).filter(Boolean);
}

/** The commits reachable from `tip` and not from `base`, excluding `tip` itself (sorted). */
export function introducedCommits(repo: string, privateDir: string, base: string, tip: string): string[] {
  return git(repo, privateDir, ["rev-list", `${base}..${tip}`]).split("\n").map((l) => l.trim())
    .filter((l) => l.length > 0 && l !== tip).sort();
}

/** One file of a tree: its repository-relative path and blob id. */
export interface TreeFile {
  readonly path: string;
  readonly blob: string;
}

/** Every file of a tree (recursive), sorted by path. */
export function treeFiles(repo: string, privateDir: string, revision: string): TreeFile[] {
  const out = git(repo, privateDir, ["ls-tree", "-r", "--full-tree", revision]);
  return out.split("\n").filter(Boolean).map((line) => {
    const [meta, name] = line.split("\t") as [string, string];
    return { path: name, blob: meta.split(/\s+/)[2]! };
  }).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** The changed paths between two commits: status letter, path and the new blob. */
export function changedPaths(repo: string, privateDir: string, from: string, to: string): Array<{ status: string; path: string; blob: string }> {
  const out = git(repo, privateDir, ["diff-tree", "-r", "--no-renames", "--no-commit-id", from, to]);
  return out.split("\n").filter(Boolean).map((line) => {
    const [meta, name] = line.split("\t") as [string, string];
    const fields = meta.split(/\s+/);
    return { status: fields[4]!, path: name, blob: fields[3]! };
  }).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * The tree an INDEPENDENT application of the checked diffs to the base yields: start a
 * private index at the base tree and apply each commit's changed blobs (relative to the
 * base). Computed here, never by the commit service, so the merged tree is compared
 * against an expectation the code under test did not produce.
 */
export function appliedDiffTree(repo: string, privateDir: string, base: string, commits: readonly string[], scratch: string): string {
  mkdirSync(scratch, { recursive: true });
  const index = path.join(scratch, `applied-${commits.map((c) => c.slice(0, 8)).join("-")}.idx`);
  const env = { GIT_INDEX_FILE: index };
  git(repo, privateDir, ["read-tree", base], env);
  for (const commit of commits) {
    for (const change of changedPaths(repo, privateDir, base, commit)) {
      if (change.status === "D") git(repo, privateDir, ["update-index", "--force-remove", "--", change.path], env);
      else git(repo, privateDir, ["update-index", "--add", "--cacheinfo", `100644,${change.blob},${change.path}`], env);
    }
  }
  return git(repo, privateDir, ["write-tree"], env);
}

/**
 * A commit made with trusted git directly and never verified by the supervisor: the
 * parent's tree plus one file. It models an unverified change that must never enter a
 * merge (an unreceipted commit, or an extra ancestor built on a verified commit).
 */
export function unverifiedCommit(repo: string, privateDir: string, parent: string, file: string, content: string, scratch: string): string {
  mkdirSync(scratch, { recursive: true });
  const index = path.join(scratch, `unverified-${parent.slice(0, 8)}-${file.replace(/[^a-z0-9]/gi, "_")}.idx`);
  const env = { GIT_INDEX_FILE: index };
  git(repo, privateDir, ["read-tree", parent], env);
  const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], {
    cwd: repo, input: content, encoding: "utf8", windowsHide: true, env: { ...hermeticGitEnv(privateDir), ...env },
  });
  if ((blob.status ?? 1) !== 0) throw new Error(`git hash-object failed: ${blob.stderr}`);
  git(repo, privateDir, ["update-index", "--add", "--cacheinfo", `100644,${blob.stdout.trim()},${file}`], env);
  const tree = git(repo, privateDir, ["write-tree"], env);
  return git(repo, privateDir, ["commit-tree", tree, "-p", parent, "-m", "gate3 unverified change"]);
}
