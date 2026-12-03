// The GATE-3 writer SCENE, shared by the real legs and the rehearsal (a production module: no
// rehearsal dependency): a real git repository at the fixture base, a supervisor work root,
// the scene's persisted spec (`scene.json`, so every process of a scene composes the same
// thing), the CLI bound to a daemon's control server, and readers of the run and commit
// journals. Which daemon composes a scene is the caller's: the production writer scene
// (real-hosts.ts) or the rehearsal's recording writers (rehearsal/scene.ts).

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import * as path from "node:path";
import { Cli } from "@afw/cli";
import { workspaceWriteGrant, type Grant, type WorkflowDaemon } from "@afw/workflow";
import type { JournalRecord } from "@afw/schemas";
import { HermeticGitRunner } from "../lib/git.ts";
import { BASE_FILES } from "./fixtures/scoped.ts";
import { initSceneRepo } from "./scene-git.ts";

/** The grant a scene's project policy, host ceiling and control sessions carry. */
export const WRITER_GRANT: Grant = workspaceWriteGrant();

/** A scene, persisted as `scene.json` so every process of it composes the same thing. */
export interface SceneSpec {
  readonly label: string;
  /** The scene root (absolute, under the external work root). */
  readonly dir: string;
  readonly repo: string;
  /** The supervisor work root of the scene. */
  readonly workRoot: string;
  /** The durable dispatch log every recording writer of the scene appends to. */
  readonly dispatchLog: string;
  /** The base commit every writer's assignment starts from. */
  readonly base: string;
}

/** A scene directory's fixed prefix (`mkdtemp` appends six characters). */
const SCENE_DIR_PREFIX = "s-";
/** The scene's repository and supervisor work root directory names. */
const SCENE_REPO_DIR = "r";
const SCENE_WORK_DIR = "w";

/**
 * Git refuses a `GIT_DIR` longer than PATH_MAX - 40 characters (`'$GIT_DIR' too big`): 220 on
 * Windows (PATH_MAX 260), 4056 on POSIX. `git worktree add` exports the NEW checkout's `.git`
 * as GIT_DIR to the child that populates it, so a writer checkout's path is what must fit.
 */
export const GIT_DIR_LIMIT = process.platform === "win32" ? 220 : 4056;
/** The longest file path git writes: 4095 (POSIX PATH_MAX; Git for Windows with core.longpaths). */
export const GIT_PATH_LIMIT = 4095;
/** SQLite (unix VFS) refuses a rollback-journal pathname longer than 512 characters (measured; the run locks). */
export const SQLITE_PATH_LIMIT = 512;

/**
 * The deepest paths of a scene, each against its own limit (room for a five-digit run counter):
 * the GIT_DIR `git worktree add` exports for a writer checkout the supervisor cuts under its work
 * root (`<work>/worktrees/<run id>/writer-<24 hex>/.git`), the deepest file git writes in the
 * repository (a late quarantine ref's reflog lock, `.git/logs/refs/afw/quarantine/late/<64 hex>.lock`)
 * and the deepest run-lock database with its rollback journal, an operation's commit journal lock
 * (`<work>/runs/<run id>/commits/<op id>/run.lock.sqlite-journal`).
 */
export function sceneGitDepths(scene: { readonly repo: string; readonly workRoot: string }):
    { readonly gitDir: number; readonly file: number; readonly sqlite: number } {
  return {
    gitDir: path.join(scene.workRoot, "worktrees", "run-99999", `writer-${"0".repeat(24)}`, ".git").length,
    file: path.join(scene.repo, ".git", "logs", "refs", "afw", "quarantine", "late", `${"0".repeat(64)}.lock`).length,
    sqlite: path.join(scene.workRoot, "runs", "run-99999", "commits", "run-99999-call-999", "run.lock.sqlite-journal").length,
  };
}

/** How many characters a scene root may still grow before the first of its limits (negative: over). */
export function sceneDepthSlack(root: string): number {
  const { gitDir, file, sqlite } = sceneGitDepths(scenePathsUnder(root));
  return Math.min(GIT_DIR_LIMIT - gitDir, GIT_PATH_LIMIT - file, SQLITE_PATH_LIMIT - sqlite);
}

/** The repository and work root paths a scene created under `root` gets (the six `mkdtemp` characters included). */
export function scenePathsUnder(root: string): { readonly repo: string; readonly workRoot: string } {
  const dir = path.join(root, SCENE_DIR_PREFIX + "XXXXXX");
  return { repo: path.join(dir, SCENE_REPO_DIR), workRoot: path.join(dir, SCENE_WORK_DIR) };
}

/** Why git cannot work in a scene created under `root` (undefined when it can). No path is named. */
export function sceneDepthError(root: string): string | undefined {
  const { gitDir, file, sqlite } = sceneGitDepths(scenePathsUnder(root));
  if (gitDir > GIT_DIR_LIMIT) {
    return `the scene is too deep for git under this work root: a writer checkout's git directory would be ${gitDir} characters, ` +
      `over git's ${GIT_DIR_LIMIT}-character GIT_DIR limit on this platform (use a shorter AFW_WORK_ROOT)`;
  }
  if (file > GIT_PATH_LIMIT) {
    return `the scene is too deep for git under this work root: its deepest git file would be ${file} characters, ` +
      `over the ${GIT_PATH_LIMIT}-character path limit (use a shorter AFW_WORK_ROOT)`;
  }
  if (sqlite > SQLITE_PATH_LIMIT) {
    return `the scene is too deep under this work root: a run-lock database's journal would be ${sqlite} characters, ` +
      `over SQLite's ${SQLITE_PATH_LIMIT}-character pathname limit (use a shorter AFW_WORK_ROOT)`;
  }
  return undefined;
}

/** Create a fresh scene under `root` (a real repository at the fixture base). */
export function createScene(root: string, label: string): SceneSpec {
  // Refuse, with a named reason and before any git runs, a scene git cannot work in.
  const tooDeep = sceneDepthError(root);
  if (tooDeep) throw new Error(tooDeep);
  mkdirSync(root, { recursive: true });
  // Short, fixed-length names (the label lives in scene.json): a scene's deepest git paths stay
  // as shallow as possible under a long work root.
  const dir = mkdtempSync(path.join(root, SCENE_DIR_PREFIX));
  const repo = path.join(dir, SCENE_REPO_DIR);
  const workRoot = path.join(dir, SCENE_WORK_DIR);
  mkdirSync(workRoot, { recursive: true });
  const base = initSceneRepo(repo, dir, BASE_FILES);
  const scene: SceneSpec = { label, dir, repo, workRoot, dispatchLog: path.join(dir, "dispatches.jsonl"), base };
  writeFileSync(path.join(dir, "scene.json"), JSON.stringify(scene, null, 2) + "\n", "utf8");
  return scene;
}

/** Load a scene a parent process created. */
export function loadScene(dir: string): SceneSpec {
  return JSON.parse(readFileSync(path.join(dir, "scene.json"), "utf8")) as SceneSpec;
}

/** A composed scene: the production daemon over the scene, and a CLI bound to it. */
export interface ComposedScene {
  readonly scene: SceneSpec;
  readonly daemon: WorkflowDaemon;
  /** An `afw` CLI wired to this daemon's control server with a writer session. */
  cli(capabilities: Readonly<Record<string, string>>): Cli;
  close(): Promise<void>;
}

/** A control session the receiver binds to a writer ceiling (the trusted composition supplies it). */
export function writerSession(grant: Grant = WRITER_GRANT) {
  return { currentGrant: () => ({ grant, expiresAt: Date.now() + 15 * 60 * 1000 }) };
}

/**
 * An `afw` CLI wired to a daemon's control server with a writer session (the control
 * verbs `resume` and `merge` of existing runs; the capability arrives out of band).
 */
export function sceneCli(scene: SceneSpec, daemon: WorkflowDaemon, gitRunner: HermeticGitRunner,
  capabilities: Readonly<Record<string, string>>): Cli {
  return new Cli({
    workRoot: scene.workRoot, repoDir: scene.repo, projectPolicy: WRITER_GRANT, drivers: {}, gitRunner,
    dialer: {
      dialCreate: async () => { throw new Error("the GATE-3 CLI drives existing runs only"); },
      dialRun: async () => {
        const client = daemon.openControlClient({ session: writerSession() });
        await client.connect();
        return client;
      },
    },
    capabilityProvider: (runId) => capabilities[runId],
    stdout: () => {}, stderr: () => {},
  });
}

/** Read a JSONL journal file (empty when absent). */
export function readJournal(file: string): Array<JournalRecord & Record<string, unknown>> {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as JournalRecord & Record<string, unknown>);
}

/** The tagged commit journal of one writer operation. */
export function commitJournalFile(scene: Pick<SceneSpec, "workRoot">, runId: string, opId: string): string {
  return path.join(scene.workRoot, "runs", runId, "commits", opId, "journal.jsonl");
}

/** The legacy run journal of a run. */
export function runJournalFile(scene: Pick<SceneSpec, "workRoot">, runId: string): string {
  return path.join(scene.workRoot, "runs", runId, "journal.jsonl");
}

/** The durable writer assignment of an operation (from its commit journal's dispatch row). */
export function assignmentOf(scene: Pick<SceneSpec, "workRoot">, runId: string, opId: string):
    { readonly runId: string; readonly opId: string; readonly attemptId: string; readonly runIncarnation?: string;
      readonly branch: string; readonly expectedBase: string; readonly permitted: ReadonlyArray<{ path: string }>;
      readonly checker: { id: string; revision: number; digest: string }; readonly checkout: string } | undefined {
  const dispatch = readJournal(commitJournalFile(scene, runId, opId)).find((row) => row.kind === "dispatch" && "format" in row) as
    { assignment?: { runId: string; opId: string; attemptId: string; runIncarnation?: string; branch: string; expectedBase: string;
      permitted: Array<{ path: string }>; checker: { id: string; revision: number; digest: string } };
      worktree?: { path: string } } | undefined;
  if (!dispatch?.assignment) return undefined;
  return { ...dispatch.assignment, checkout: dispatch.worktree?.path ?? "" };
}

/** A private directory inside the scene for trusted test-side git scratch state. */
export function sceneScratch(scene: Pick<SceneSpec, "dir">, label: string): string {
  const dir = path.join(scene.dir, "scratch", label);
  mkdirSync(dir, { recursive: true });
  return dir;
}
