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

/** Create a fresh scene under `root` (a real repository at the fixture base). */
export function createScene(root: string, label: string): SceneSpec {
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(path.join(root, `${label}-`));
  const repo = path.join(dir, "repo");
  const workRoot = path.join(dir, "work");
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
