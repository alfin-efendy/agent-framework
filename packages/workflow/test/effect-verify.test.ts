// Exercise the supervisor's written-effect verifier at settlement and resume
// against real Git worktrees and retained commit objects.

import { FakeDriver } from "../src/drivers/fake.ts";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import {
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
import { verifyCommitReceipt } from "../src/effect-verifier.ts";
import { fullDiffDigestOf } from "../src/journal/verified-object.ts";
import type { CommitReceipt } from "../src/contracts/commit-service.ts";
import { freshWorkRoot } from "./helpers.ts";

const HOST_OS = process.platform === "win32" ? "windows" : "linux";
const ARTIFACT = "effect-artifact.txt";
const ARTIFACT_BYTES = "alpha\nbeta\ngamma";
const GIT_EMAIL = ["afw-ev", "localhost"].join("@");

type ChangeReceipt = (
  receipt: Record<string, unknown>,
  repoDir: string,
) => void;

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
  expect(git(["init", "-b", "main"], repoDir).code).toBe(0);
  writeFileSync(path.join(repoDir, "seed.txt"), "seed", "utf8");
  expect(git(["add", "-A"], repoDir).code).toBe(0);
  expect(git(["commit", "-m", "seed"], repoDir).code).toBe(0);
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
  constructor(
    private readonly counterPath: string,
    private readonly bytes: string | Uint8Array = ARTIFACT_BYTES,
    private readonly changeReceipt?: ChangeReceipt,
  ) {}
  async capability(ctx: DriverContext): ReturnType<FakeDriver["capability"]> {
    return new FakeDriver({}).capability(ctx);
  }
  async dispatch(req: DispatchRequest): Promise<Settlement> {
    writeFileSync(this.counterPath, `${readIfPresent(this.counterPath)}${req.opId}\n`, "utf8");
    if (req.prompt !== "effect") {
      return { opId: req.opId, outcome: "value", value: "A", usage: {}, sideEffect: "none", outputSource: "repair", raw: {} };
    }
    const wt = req.worktree.path;
    writeFileSync(path.join(wt, ARTIFACT), this.bytes);
    expect(git(["add", "-A"], wt).code).toBe(0);
    expect(git(["commit", "-m", "effect"], wt).code).toBe(0);
    const branch = git(["rev-parse", "--abbrev-ref", "HEAD"], wt).stdout;
    const commit = git(["rev-parse", "HEAD"], wt).stdout;
    const checkerReceipt: CheckerReceipt = {
      outcome: "pass",
      evidenceLevel: "verified",
      revision: 1,
      digest: "sha-256:" + createHash("sha256").update(this.bytes).digest("hex"),
    };
    const settlement: Settlement = {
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
    this.changeReceipt?.(settlement as unknown as Record<string, unknown>, wt);
    return settlement;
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
  checkoutPath: string;
}

/** Start an effect over a real Git repository and retain the supervisor's durable receipt. */
async function stageEffect(label: string, options: {
  bytes?: string | Uint8Array;
  changeReceipt?: ChangeReceipt;
  interrupt?: false;
} = {}): Promise<Staged> {
  const workRoot = freshWorkRoot(label);
  const repoDir = initRepo(workRoot);
  const runId = "run-ev";
  const originDriver = new CommittingDriver(path.join(workRoot, "origin-counter.log"), options.bytes, options.changeReceipt);
  const supervisor = new Supervisor({
    workRoot,
    drivers: { fake: originDriver },
    gitRunner: new RealGitRunner(),
    repoDir,
    hostOS: HOST_OS,
  });
  const result = await supervisor.run(
    {
      script: EFFECT_SCRIPT,
      scriptId: "effecting",
      args: null,
      driverId: "fake",
      callerGrant: workspaceWriteGrant(),
      runId,
      ...(options.interrupt === false ? {} : {
        faultOnEffect: { callIdentity: "call-1", when: "after-receipt" as const },
      }),
    },
    workspaceWriteGrant(),
  );
  expect(result.status).toBe(options.interrupt === false ? "completed" : "interrupted");
  const receiptPath = path.join(workRoot, "runs", runId, "receipts", `${runId}-call-1.json`);
  const checkoutPath = path.join(workRoot, "worktrees", runId, "main");
  return { workRoot, repoDir, runId, token: result.capabilityToken, receiptPath, checkoutPath };
}

/** An independent supervisor instance over the same durable state. */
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

const unverifiedReceipts: [string, ChangeReceipt][] = [
  ["wrong operation", receipt => { receipt["opId"] = "run-ev-call-999"; }],
  ["branch alias at valid tip", (receipt, repo) => {
    expect(git(["branch", "alias", String(receipt["commit"])], repo).code).toBe(0);
    receipt["branch"] = "alias";
  }],
  ["symbolic branch", receipt => { receipt["branch"] = "HEAD"; }],
  ["existing unrelated branch and commit", (receipt, repo) => {
    const unrelated = git(["commit-tree", `${String(receipt["commit"])}^{tree}`, "-m", "unrelated effect"], repo);
    expect(unrelated.code).toBe(0);
    expect(git(["branch", "other", unrelated.stdout], repo).code).toBe(0);
    receipt["branch"] = "other";
    receipt["commit"] = unrelated.stdout;
  }],
  ["symbolic commit", receipt => { receipt["commit"] = "HEAD"; }],
  ["abbreviated commit", receipt => { receipt["commit"] = String(receipt["commit"]).slice(0, 12); }],
  ["absent artifact identity", receipt => { delete receipt["artifactPath"]; }],
  ["absent artifact path with wrong digest", receipt => {
    delete receipt["artifactPath"];
    (receipt["checkerReceipt"] as Record<string, unknown>)["digest"] = "sha-256:" + "0".repeat(64);
  }],
  ["absent committed artifact", receipt => { receipt["artifactPath"] = "missing.txt"; }],
  ["wrong digest", receipt => {
    const checker = receipt["checkerReceipt"] as Record<string, unknown>;
    checker["digest"] = "sha-256:" + "0".repeat(64);
  }],
  ["failed checker with correct digest", receipt => {
    const checker = receipt["checkerReceipt"] as Record<string, unknown>;
    checker["outcome"] = "fail";
  }],
  ["passing unverified checker", receipt => {
    const checker = receipt["checkerReceipt"] as Record<string, unknown>;
    checker["evidenceLevel"] = "claimed";
  }],
];

describe("effect-receipt verification in a real Git repository", () => {
  // Plain: 1402 / 1462 / 1355 ms on Windows, 151 ms on WSL2; spawns processes.
  test("two fresh supervisors resume the effect across clean checkout removal", async () => {
    const staged = await stageEffect("positive");
    expect(existsSync(staged.checkoutPath)).toBe(true);
    for (let attempt = 0; attempt < 2; attempt++) {
      const { supervisor } = freshResumer(staged);
      const result = await supervisor.resume(staged.runId, staged.token, workspaceWriteGrant());
      expect(result.status).toBe("completed");
      expect(result.value).toEqual(["A", "B"]);
      expect(existsSync(staged.checkoutPath)).toBe(false);
    }
    const reconciles = recordsOfKind(
      new Journal(path.join(staged.workRoot, "runs", staged.runId, "journal.jsonl")).readAll(),
      "reconcile",
    );
    expect(reconciles[0]?.resolution).toBe("done");
    expect(resumeDispatchCount(staged)).toBe(0);
  }, 30_000);

  // Plain: 1027 / 1067 / 1022 ms on Windows, 116 ms on WSL2; spawns processes.
  test("rejects a substituted checkout containing the same branch and commit", async () => {
    const staged = await stageEffect("substitute");
    expect(git(["worktree", "remove", staged.checkoutPath], staged.repoDir).code).toBe(0);
    expect(git(["clone", "--no-hardlinks", "--branch", "afw/run-ev/main", staged.repoDir, staged.checkoutPath], staged.repoDir).code).toBe(0);
    writeFileSync(path.join(staged.checkoutPath, "scratch.txt"), "untracked checkout data\n");
    const { supervisor } = freshResumer(staged);
    await expect(supervisor.resume(staged.runId, staged.token, workspaceWriteGrant()))
      .rejects.toThrow(/different Git repository/);
    expect(resumeDispatchCount(staged)).toBe(0);
  }, 30_000);

  // Plain: 1013 / 1029 / 940 ms on Windows, 111 ms on WSL2; spawns processes.
  test("normal settlement and resume agree on the qualified name of the assigned branch", async () => {
    const staged = await stageEffect("qualified-ref", {
      interrupt: false,
      changeReceipt: receipt => { receipt["branch"] = `refs/heads/${String(receipt["branch"])}`; },
    });
    const { supervisor } = freshResumer(staged);
    const result = await supervisor.resume(staged.runId, staged.token, workspaceWriteGrant());
    expect(result.status).toBe("completed");
    expect(result.value).toEqual(["A", "B"]);
    expect(resumeDispatchCount(staged)).toBe(0);
  }, 30_000);

  const exactArtifacts: [string, string | Uint8Array][] = [
    ["final LF", "alpha\nbeta\ngamma\n"],
    ["binary", Uint8Array.of(0, 255, 128, 13, 10, 195, 40, 10)],
  ];
  // Plain (slowest of 2 cases: "verifies the exact committed bytes at settlement and resu..."): 1120 / 1180 / 1035 ms on Windows, 119 ms on WSL2; spawns processes.
  test.each(exactArtifacts)("verifies the exact committed bytes at settlement and resume for %s", async (label, bytes) => {
    const staged = await stageEffect(label, { bytes });
    const { supervisor } = freshResumer(staged);
    const result = await supervisor.resume(staged.runId, staged.token, workspaceWriteGrant());
    expect(result.status).toBe("completed");
    expect(result.value).toEqual(["A", "B"]);
    expect(resumeDispatchCount(staged)).toBe(0);
  }, 30_000);

  /** Tamper one field of the durable receipt, then resume; expect BLOCKED + zero dispatch. */
  async function expectTamperBlocks(
    label: string,
    tamper: ChangeReceipt,
  ): Promise<void> {
    const staged = await stageEffect(label);
    const receipt = JSON.parse(readFileSync(staged.receiptPath, "utf8")) as Record<string, unknown>;
    tamper(receipt, staged.checkoutPath);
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

  // Plain: 1104 / 895 / 905 ms on Windows, 91 ms on WSL2; spawns processes.
  test.each(unverifiedReceipts)("resume blocks %s with no re-dispatch", expectTamperBlocks, 30_000);

  // Plain (slowest of 12 cases: "settlement refuses existing unrelated branch and commit e..."): 801 / 719 / 678 ms on Windows, 76 ms on WSL2; spawns processes.
  test.each(unverifiedReceipts)("settlement refuses %s even when the script catches the error", async (label, changeReceipt) => {
    const workRoot = freshWorkRoot(label);
    const repoDir = initRepo(workRoot);
    const runDir = path.join(workRoot, "runs", "run-ev");
    const receiptDir = path.join(runDir, "receipts");
    const driver = new CommittingDriver(path.join(workRoot, "origin-counter.log"), ARTIFACT_BYTES, changeReceipt);
    const supervisor = new Supervisor({
      workRoot,
      drivers: { fake: driver },
      gitRunner: new RealGitRunner(),
      repoDir,
      hostOS: HOST_OS,
    });
    await expect(supervisor.run({
      script: "async function run(){ try { return await agent('effect'); } catch { return 'caught'; } }",
      scriptId: "effecting",
      args: null,
      driverId: "fake",
      callerGrant: workspaceWriteGrant(),
      runId: "run-ev",
    }, workspaceWriteGrant())).rejects.toMatchObject({ envelope: { code: "effect-unverified" } });
    const report = JSON.parse(readFileSync(path.join(runDir, "report.json"), "utf8"));
    expect(report.status).toBe("failed");
    const records = new Journal(path.join(runDir, "journal.jsonl")).readAll();
    expect(recordsOfKind(records, "dispatch").map(record => record.opId)).toEqual(["run-ev-call-0"]);
    expect(recordsOfKind(records, "settle").filter(record => Object.hasOwn(record, "value"))).toEqual([]);
    expect(existsSync(path.join(receiptDir, "run-ev-call-0.json"))).toBe(false);
    expect(existsSync(path.join(receiptDir, "run-ev-call-999.json"))).toBe(false);
  }, 30_000);
});

// The trusted-side verification of a supervisor commit receipt (section 7.4): it
// is derived entirely from the repository and the receipt, never from any
// worker-supplied field. It closes the §7.1 gap the Phase-0 settlement path left.
describe("trusted commit-receipt verification (section 7.4)", () => {
  const digestOf = (value: unknown) => "sha-256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");

  async function stageCandidate(label: string): Promise<{ repoDir: string; receipt: CommitReceipt; base: string; candidateId: string }> {
    const workRoot = freshWorkRoot(label);
    const repoDir = initRepo(workRoot);
    const base = git(["rev-parse", "HEAD"], repoDir).stdout;
    const checkout = path.join(workRoot, "assigned-checkout");
    expect(git(["worktree", "add", "-b", "assigned", checkout, base], repoDir).code).toBe(0);
    writeFileSync(path.join(checkout, "answer.txt"), "four\n");
    expect(git(["add", "-A"], checkout).code).toBe(0);
    expect(git(["commit", "-m", "candidate"], checkout).code).toBe(0);
    const candidateId = git(["rev-parse", "assigned"], repoDir).stdout;
    const tree = git(["rev-parse", "assigned^{tree}"], repoDir).stdout;
    const evidence = { checked: "answer.txt" };
    const receipt: CommitReceipt = {
      runId: "run-ev", opId: "run-ev-op0", attemptId: "run-ev-at0", branch: "assigned", candidateId, tree, expectedBase: base,
      scopeDigest: digestOf([{ path: "answer.txt", kinds: ["add"] }]), fullDiffDigest: fullDiffDigestOf(repoDir, base, candidateId),
      payloadDigest: digestOf("four"), checker: { id: "check-answer", revision: 1, digest: digestOf("checker") },
      checkerOutcome: { outcome: "pass", exitCode: 0, evidence, evidenceDigest: digestOf(evidence) },
    };
    return { repoDir, receipt, base, candidateId };
  }

  function git2() { return new RealGitRunner(); }

  // Plain: 849 / 584 / 557 ms on Windows, 49 ms on WSL2; spawns processes.
  test("accepts a published receipt that matches the retained object and the current ref tip", async () => {
    const { repoDir, receipt } = await stageCandidate("receipt-ok");
    expect(await verifyCommitReceipt(git2(), repoDir, receipt, true)).toEqual({ ok: true });
  }, 30_000);

  // Plain: 622 / 579 / 554 ms on Windows, 52 ms on WSL2; spawns processes.
  test("rejects a tampered diff, tree, failing outcome, or evidence digest — each derived, not trusted", async () => {
    const { repoDir, receipt } = await stageCandidate("receipt-tamper");
    const check = async (bad: CommitReceipt) => (await verifyCommitReceipt(git2(), repoDir, bad, true)).ok;
    expect(await check({ ...receipt, fullDiffDigest: digestOf("tampered") })).toBe(false);
    expect(await check({ ...receipt, tree: "0".repeat(40) })).toBe(false);
    expect(await check({ ...receipt, checkerOutcome: { ...receipt.checkerOutcome, outcome: "fail" as never } })).toBe(false);
    expect(await check({ ...receipt, checkerOutcome: { ...receipt.checkerOutcome, evidenceDigest: digestOf("other") } })).toBe(false);
  }, 30_000);

  // Plain: 733 / 679 / 666 ms on Windows, 55 ms on WSL2; spawns processes.
  test("rejects a published receipt whose assigned ref no longer points at the candidate", async () => {
    const { repoDir, receipt, base } = await stageCandidate("receipt-moved");
    expect(git(["update-ref", "refs/heads/assigned", base, receipt.candidateId], repoDir).code).toBe(0);
    expect((await verifyCommitReceipt(git2(), repoDir, receipt, true)).ok).toBe(false);
    // Without the published tip requirement, the retained object still verifies.
    expect(await verifyCommitReceipt(git2(), repoDir, receipt, false)).toEqual({ ok: true });
  }, 30_000);
});
