// Effect-receipt verification against a disposable REAL git repository (review
// runtime-r3 #3 / #9, acceptance-r3 #3 / #4). The SAME verifier runs at settlement
// (the origin) and at resume (a FRESH supervisor process), through RealGitRunner — so
// the supervisor's OWN git verification runs end to end, not a double that answers
// "commit" for any id. It proves:
//   - R6: a fresh-process resume REOPENS + validates the journaled worktree binding and
//     does NOT recreate the branch via `git worktree add -b` (real git would refuse an
//     existing branch); it reaches receipt verification and reconciles AS DONE.
//   - R3: a receipt whose IDs stay valid but whose ASSIGNED BRANCH, COMMIT or committed
//     ARTIFACT DIGEST is tampered BLOCKS with zero re-dispatch — each tamper separately.
//
// These tests drive real `git`, exactly as the replay recorder and G-E already do.

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import {
  FakeDriver,
  Journal,
  RealGitRunner,
  Supervisor,
  recordsOfKind,
  workspaceWriteGrant,
  type AgentDriver,
  type CancelResult,
  type CheckerReceipt,
  type DispatchRequest,
  type DriverContext,
  type Settlement,
} from "../src/index.ts";

const HOST_OS = process.platform === "win32" ? "windows" : "linux";
const ARTIFACT = "effect-artifact.txt";
/** No trailing newline, so execa's stripFinalNewline on `cat-file -p` cannot change the bytes. */
const ARTIFACT_BYTES = "alpha\nbeta\ngamma";
const GIT_EMAIL = ["afw-ev", "localhost"].join("@");

function suitesRoot(): string {
  const base = process.env["AFW_WORK_ROOT"]
    ? path.join(process.env["AFW_WORK_ROOT"], "suites")
    : path.join(os.tmpdir(), "afw-suites");
  mkdirSync(base, { recursive: true });
  return base;
}

function freshWorkRoot(label: string): string {
  return mkdtempSync(path.join(suitesRoot(), `ev-${label}-`));
}

function git(args: readonly string[], cwd: string): { stdout: string; code: number } {
  const r = spawnSync("git", ["-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "afw-ev",
      GIT_AUTHOR_EMAIL: GIT_EMAIL,
      GIT_COMMITTER_NAME: "afw-ev",
      GIT_COMMITTER_EMAIL: GIT_EMAIL,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  return { stdout: (r.stdout ?? "").trim(), code: r.status ?? 1 };
}

/** Initialise a real repo with one commit, so a worktree can be cut from HEAD. */
function initRepo(workRoot: string): string {
  const repoDir = path.join(workRoot, "repo");
  mkdirSync(repoDir, { recursive: true });
  git(["init", "-b", "main"], repoDir);
  writeFileSync(path.join(repoDir, "seed.txt"), "seed", "utf8");
  git(["add", "-A"], repoDir);
  git(["commit", "-m", "seed"], repoDir);
  return repoDir;
}

/**
 * An in-process worker that commits a controlled artifact as a REAL git commit on the
 * worktree's ASSIGNED branch (the branch the supervisor cut), returning evidence bound
 * to that real effect: the assigned branch, the real commit sha, a durable backend
 * handle, the committed artifact path, and a checker digest over the EXACT bytes.
 */
class CommittingDriver implements AgentDriver {
  readonly id = "fake";
  readonly version = "0.0.0";
  readonly launch = "in-process" as const;
  constructor(private readonly counterPath: string) {}
  async capability(ctx: DriverContext): ReturnType<FakeDriver["capability"]> {
    return new FakeDriver({}).capability(ctx);
  }
  async dispatch(req: DispatchRequest): Promise<Settlement> {
    writeFileSync(this.counterPath, `${readIfPresent(this.counterPath)}${req.opId}\n`, "utf8");
    if (req.prompt !== "effect") {
      return { opId: req.opId, outcome: "value", value: "A", usage: {}, sideEffect: "none", outputSource: "repair", raw: {} };
    }
    const wt = req.worktree.path;
    writeFileSync(path.join(wt, ARTIFACT), ARTIFACT_BYTES, "utf8");
    git(["add", "-A"], wt);
    git(["commit", "-m", "effect"], wt);
    const branch = git(["rev-parse", "--abbrev-ref", "HEAD"], wt).stdout;
    const commit = git(["rev-parse", "HEAD"], wt).stdout;
    const checkerReceipt: CheckerReceipt = {
      outcome: "pass",
      evidenceLevel: "verified",
      revision: 1,
      digest: "sha-256:" + createHash("sha256").update(ARTIFACT_BYTES, "utf8").digest("hex"),
    };
    return {
      opId: req.opId,
      outcome: "value",
      value: "B",
      usage: {},
      sideEffect: "written",
      outputSource: "repair",
      branch,
      commit,
      checkerReceipt,
      backendHandle: `backend-${commit.slice(0, 12)}`,
      artifactPath: ARTIFACT,
      raw: {},
    };
  }
  async cancel(opId: string): Promise<CancelResult> {
    return { opId, cancelled: "best-effort" };
  }
}

function readIfPresent(p: string): string {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return "";
  }
}

const EFFECT_SCRIPT =
  "async function run(){ const a = await agent('first'); const b = await agent('effect'); return [a,b]; }";

interface Staged {
  workRoot: string;
  repoDir: string;
  runId: string;
  token: string;
  receiptPath: string;
}

/** Run an origin to the after-receipt fault point over a REAL git repo; leave a durable receipt. */
async function stageInterrupted(label: string): Promise<Staged> {
  const workRoot = freshWorkRoot(label);
  const repoDir = initRepo(workRoot);
  const runId = "run-ev";
  const originDriver = new CommittingDriver(path.join(workRoot, "origin-counter.log"));
  const supervisor = new Supervisor({
    workRoot,
    drivers: { fake: originDriver },
    gitRunner: new RealGitRunner(),
    repoDir,
    hostOS: HOST_OS,
  });
  const interrupted = await supervisor.run(
    {
      script: EFFECT_SCRIPT,
      scriptId: "effecting",
      args: null,
      driverId: "fake",
      callerGrant: workspaceWriteGrant(),
      runId,
      faultOnEffect: { callIdentity: "call-1", when: "after-receipt" },
    },
    workspaceWriteGrant(),
  );
  expect(interrupted.status).toBe("interrupted");
  const receiptPath = path.join(workRoot, "runs", runId, "receipts", `${runId}-call-1.json`);
  return { workRoot, repoDir, runId, token: interrupted.capabilityToken, receiptPath };
}

/** A FRESH supervisor process over the same durable state, using real git. */
function freshResumer(staged: Staged): { supervisor: Supervisor; driver: CommittingDriver } {
  const driver = new CommittingDriver(path.join(staged.workRoot, "resume-counter.log"));
  const supervisor = new Supervisor({
    workRoot: staged.workRoot,
    drivers: { fake: driver },
    gitRunner: new RealGitRunner(),
    repoDir: staged.repoDir,
    hostOS: HOST_OS,
  });
  return { supervisor, driver };
}

function resumeDispatchCount(staged: Staged): number {
  return readIfPresent(path.join(staged.workRoot, "resume-counter.log"))
    .split("\n")
    .filter((l) => l.trim().length > 0).length;
}

describe("effect-receipt verification against a disposable REAL git repo", () => {
  test("R6 + R3 positive: a fresh-process resume REOPENS the worktree (no branch recreate) and reconciles AS DONE with zero re-dispatch", async () => {
    const staged = await stageInterrupted("positive");
    const { supervisor } = freshResumer(staged);
    const result = await supervisor.resume(staged.runId, staged.token, workspaceWriteGrant());
    expect(result.status).toBe("completed");
    expect(result.value).toEqual(["A", "B"]);
    const reconciles = recordsOfKind(
      new Journal(path.join(staged.workRoot, "runs", staged.runId, "journal.jsonl")).readAll(),
      "reconcile",
    );
    expect(reconciles[0]?.resolution).toBe("done");
    expect(resumeDispatchCount(staged)).toBe(0);
  });

  /** Tamper one field of the durable receipt, then resume; expect BLOCKED + zero dispatch. */
  async function expectTamperBlocks(
    label: string,
    tamper: (r: Record<string, unknown>) => void,
  ): Promise<void> {
    const staged = await stageInterrupted(label);
    const receipt = JSON.parse(readFileSync(staged.receiptPath, "utf8")) as Record<string, unknown>;
    tamper(receipt);
    writeFileSync(staged.receiptPath, JSON.stringify(receipt));
    const { supervisor } = freshResumer(staged);
    const result = await supervisor.resume(staged.runId, staged.token, workspaceWriteGrant());
    expect(result.status).toBe("blocked");
    expect(result.blockedOps).toContain(`${staged.runId}-call-1`);
    const reconciles = recordsOfKind(
      new Journal(path.join(staged.workRoot, "runs", staged.runId, "journal.jsonl")).readAll(),
      "reconcile",
    );
    expect(reconciles[0]?.resolution).toBe("blocked");
    expect(resumeDispatchCount(staged)).toBe(0);
  }

  test("R3 negative: a WRONG op id BLOCKS with zero re-dispatch", async () => {
    await expectTamperBlocks("wrong-op-id", (r) => {
      r["opId"] = "run-ev-call-999";
    });
  });

  test("R3 negative: an UNRELATED branch (valid ids, real commit) BLOCKS with zero re-dispatch", async () => {
    await expectTamperBlocks("unrelated-branch", (r) => {
      r["branch"] = "refs/heads/not-the-assigned-branch";
    });
  });

  test("R3 negative: an UNRELATED / absent commit BLOCKS with zero re-dispatch", async () => {
    await expectTamperBlocks("unrelated-commit", (r) => {
      // A well-formed but unrelated sha the assigned branch does not point at.
      r["commit"] = "0".repeat(40);
    });
  });

  test("R3 negative: a WRONG committed-artifact digest BLOCKS with zero re-dispatch", async () => {
    await expectTamperBlocks("wrong-digest", (r) => {
      const checker = r["checkerReceipt"] as Record<string, unknown>;
      checker["digest"] = "sha-256:" + "0".repeat(64); // does not match the committed bytes
    });
  });
});
