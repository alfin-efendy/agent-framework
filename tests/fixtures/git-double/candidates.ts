// Git test-double glue for the writer-verification fixtures (spec sections 7.3,
// 7.4; GATE-1 rows F47, F48, F49, and F41's local recovery). It stands up a
// disposable local git repository under the external work root, builds immutable
// single-parent CANDIDATE commits off a base, and writes the durable journal
// CHECKPOINT (run-open, dispatch+assignment, writer-fenced, candidate) the trusted
// `TrustedWriterVerification` consumes. git is a declared Phase-1 tool (AGENTS.md),
// run entirely locally — no network, deterministic committer identity.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { Journal, effectIdentity, logicalCallIdentity } from "@afw/workflow";
import type { CandidateCapture, OperationAssignment } from "@afw/workflow";
import type { JournalRecord } from "@afw/schemas";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";

const COMMITTER = {
  GIT_AUTHOR_NAME: "afw-gd",
  GIT_AUTHOR_EMAIL: "gd@afw.local",
  GIT_COMMITTER_NAME: "afw-gd",
  GIT_COMMITTER_EMAIL: "gd@afw.local",
  GIT_CONFIG_NOSYSTEM: "1",
};

/** Whether the git executable (a declared Phase-1 tool) is on PATH. */
export function gitAvailable(): boolean {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** The git-double suite root under the external work root. */
export function gitDoubleRoot(): string {
  const base = path.join(resolveWorkRoot().workRoot, "suites", "conformance-git-double");
  mkdirSync(base, { recursive: true });
  return base;
}

export const digest = (value: unknown): string => "sha-256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");

function git(repo: string, args: readonly string[], env?: NodeJS.ProcessEnv): string {
  const result = execFileSync("git", ["--no-replace-objects", ...args], {
    cwd: repo,
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, ...COMMITTER, ...env },
  });
  return result.trim();
}

/** The full base-to-candidate diff bytes (the exact bytes `fullDiffDigest` covers). */
function candidateFullDiff(repo: string, base: string, commit: string): Buffer {
  return execFileSync(
    "git",
    ["--no-replace-objects", "diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-renames", base, commit, "--"],
    { cwd: repo, windowsHide: true, maxBuffer: 64 * 1024 * 1024 },
  );
}
function fullDiffDigestOf(repo: string, base: string, commit: string): string {
  return "sha-256:" + createHash("sha256").update(candidateFullDiff(repo, base, commit)).digest("hex");
}

/** A fresh repository with a single base commit, and the base commit id. */
export function initRepo(label = "repo"): { repo: string; base: string } {
  const repo = mkdtempSync(path.join(gitDoubleRoot(), `${label}-`));
  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "core.autocrlf", "false"]);
  writeFileSync(path.join(repo, "seed.txt"), "seed\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "base"]);
  return { repo, base: git(repo, ["rev-parse", "HEAD"]) };
}

/** Build an immutable single-parent candidate off `base` by applying `files` to it. */
function buildCandidate(repo: string, base: string, files: Record<string, string | null>): { candidateId: string; tree: string; fullDiffDigest: string } {
  const workdir = mkdtempSync(path.join(gitDoubleRoot(), "work-"));
  const indexDir = mkdtempSync(path.join(gitDoubleRoot(), "index-"));
  const env = { GIT_INDEX_FILE: path.join(indexDir, "index"), GIT_WORK_TREE: workdir };
  try {
    git(repo, ["read-tree", base], env);
    git(repo, ["checkout-index", "-a", "-f"], env);
    for (const [name, content] of Object.entries(files)) {
      if (content === null) rmSync(path.join(workdir, name), { force: true });
      else writeFileSync(path.join(workdir, name), content);
    }
    git(repo, ["add", "-A"], env);
    const tree = git(repo, ["write-tree"], env);
    const candidateId = git(repo, ["commit-tree", tree, "-p", base, "-m", "candidate"], env);
    return { candidateId, tree, fullDiffDigest: fullDiffDigestOf(repo, base, candidateId) };
  } finally {
    rmSync(workdir, { recursive: true, force: true });
    rmSync(indexDir, { recursive: true, force: true });
  }
}

const IDS = { runId: "run-gd", opId: "run-gd-op0", attemptId: "run-gd-at0" } as const;

const WRITER_GRANT = {
  level: "workspace-write",
  network: "off",
  tools: { allow: [], deny: [] },
  enforcement: { filesystem: "os-sandbox" },
} as const;

type Dispatch = Extract<JournalRecord, { kind: "dispatch"; format: string }>;

function dispatchFor(a: OperationAssignment): Dispatch {
  const position = { parentPath: "root", callSite: "0", occurrence: 0 };
  return {
    ...IDS,
    kind: "dispatch",
    format: "afw-journal/phase-1",
    callIdentity: logicalCallIdentity(position),
    effectIdentity: effectIdentity(a.runId, position, 0),
    driver: "fixture",
    route: "local",
    driverVersion: "1",
    effort: "low",
    model: "local",
    prompt: "inspect artifact",
    options: { schema: true },
    attachments: [],
    worktree: { path: "checkout", owner: a.runId, baseCommit: a.expectedBase },
    resolvedGrant: WRITER_GRANT,
    outputSource: "native",
    deadlineAt: a.deadlineAt,
    admissionOrder: 0,
    inputDigest: a.inputDigest,
    assignment: a,
  } as unknown as Dispatch;
}

/** The operation assignment for a writer (permitted paths/kinds + pinned checker). */
export function assignmentFor(
  base: string,
  permitted: OperationAssignment["permitted"],
  checkerDigest = digest("checker"),
): OperationAssignment {
  const assignment = {
    ...IDS,
    branch: "assigned",
    expectedBase: base,
    permitted,
    checker: { id: "check-answer", revision: 1, digest: checkerDigest },
    inputDigest: digest("inputs"),
    deadlineAt: Date.now() + 600_000,
  } as OperationAssignment;
  (assignment as { inputDigest: string }).inputDigest = Journal.inputDigest(digest({}), dispatchFor(assignment));
  return assignment;
}

/** Build the captured candidate (immutable commit + payload) for an assignment. */
export function candidateFor(
  repo: string,
  base: string,
  files: Record<string, string | null>,
  value: CandidateCapture["payload"]["value"],
): CandidateCapture {
  const built = buildCandidate(repo, base, files);
  return { ...IDS, candidateId: built.candidateId, tree: built.tree, expectedBase: base, fullDiffDigest: built.fullDiffDigest, payload: { value, digest: digest(value) } };
}

/** Write the durable journal checkpoint the trusted verification consumes. */
export function checkpoint(repo: string, assignment: OperationAssignment, candidate: CandidateCapture): Journal {
  const directory = mkdtempSync(path.join(gitDoubleRoot(), "checkpoint-"));
  const journal = new Journal(path.join(directory, "journal.jsonl"), repo);
  journal.append({
    format: "afw-journal/phase-1",
    kind: "run-open",
    runId: IDS.runId,
    script: { id: "entry", hash: digest("script") },
    args: {},
    argsIdentity: digest({}),
    callerGrant: WRITER_GRANT,
    projectPolicy: WRITER_GRANT,
    resolvedGrant: WRITER_GRANT,
    runCapabilityDigest: digest("binding"),
    budget: { mode: "standalone", total: 100, identity: IDS.runId },
  });
  journal.append(dispatchFor(assignment));
  journal.append({ ...IDS, kind: "writer-fenced", format: "afw-journal/phase-1", observation: "terminated", evidenceDigest: digest("fixture exit") });
  journal.append({ ...candidate, kind: "candidate", format: "afw-journal/phase-1" });
  return journal;
}

export { IDS };
