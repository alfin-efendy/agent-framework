// Trusted-side writer verification (spec section 7.4), exercised against real,
// immutable git candidates in a temporary repository under the external work root.
// The supervisor — never the worker — checks the whole base-to-candidate diff
// against the permitted scope, then runs the pinned checker against a read-only
// view of the exact object. Only a passing scope check AND a passing checker issue
// the receipt, whose every field is derived here from trusted inspection:
//
//   F47 — a failing checker (despite a worker pass claim) issues no receipt.
//   F48 — an unexpected in-checkout file beside a valid artifact denies the whole
//         candidate (scope-denied), before the checker even runs.
//   F49 — the receipt is derived by the trusted side, independent of worker claims.

import { logicalCallIdentity, effectIdentity } from "../src/journal/identities.ts";
import { Journal } from "../src/journal/journal.ts";
import type { JournalRecord } from "@afw/schemas";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { suitesRoot } from "./helpers.ts";
import { TrustedWriterVerification } from "../src/writer-verification.ts";
import {
  ProcessCheckerRunner, passResult, failResult, unverifiedResult,
  type CheckerInvocation, type CheckerResult, type CheckerRunner,
} from "../src/checker-runner.ts";
import { fullDiffDigestOf } from "../src/journal/verified-object.ts";
import type { CandidateCapture, OperationAssignment } from "../src/contracts/commit-service.ts";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

function gitAvailable(): boolean {
  try { execFileSync("git", ["--version"], { stdio: "ignore" }); return true; } catch { return false; }
}
const HAVE_GIT = gitAvailable();
const digest = (value: unknown) => "sha-256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");

const COMMITTER = {
  GIT_AUTHOR_NAME: "afw-wv", GIT_AUTHOR_EMAIL: "wv@afw.local",
  GIT_COMMITTER_NAME: "afw-wv", GIT_COMMITTER_EMAIL: "wv@afw.local", GIT_CONFIG_NOSYSTEM: "1",
};

function git(repo: string, args: readonly string[], env?: NodeJS.ProcessEnv): string {
  const result = spawnSync("git", ["--no-replace-objects", ...args], { cwd: repo, encoding: "utf8", windowsHide: true, env: { ...process.env, ...COMMITTER, ...env } });
  if ((result.status ?? 1) !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return (result.stdout ?? "").trim();
}

/** A fresh repository with a single base commit, and the base commit id. */
function initRepo(): { repo: string; base: string } {
  const repo = mkdtempSync(path.join(suitesRoot(), "wv-repo-"));
  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "core.autocrlf", "false"]);
  writeFileSync(path.join(repo, "seed.txt"), "seed\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "base"]);
  return { repo, base: git(repo, ["rev-parse", "HEAD"]) };
}

/** Build an immutable single-parent candidate off `base` by applying `files` to it. */
function buildCandidate(repo: string, base: string, files: Record<string, string | null>): { candidateId: string; tree: string; fullDiffDigest: string } {
  const workdir = mkdtempSync(path.join(suitesRoot(), "wv-work-"));
  const indexDir = mkdtempSync(path.join(suitesRoot(), "wv-index-"));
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

const ids = { runId: "run-wv", opId: "run-wv-op0", attemptId: "run-wv-at0" };

function assignmentFor(base: string, permitted: OperationAssignment["permitted"], checkerDigest = digest("checker")): OperationAssignment {
  const assignment = {
    ...ids, branch: "assigned", expectedBase: base, permitted,
    checker: { id: "check-answer", revision: 1, digest: checkerDigest },
    inputDigest: digest("inputs"), deadlineAt: Date.now() + 600000,
  };
  assignment.inputDigest = Journal.inputDigest(digest({}), dispatchFor(assignment));
  return assignment;
}

function candidateFor(repo: string, base: string, files: Record<string, string | null>, value: CandidateCapture["payload"]["value"]): CandidateCapture {
  const built = buildCandidate(repo, base, files);
  return { ...ids, candidateId: built.candidateId, tree: built.tree, expectedBase: base, fullDiffDigest: built.fullDiffDigest, payload: { value, digest: digest(value) } };
}

/** A stub checker runner with an injected outcome, to isolate the scope/receipt logic. */
const writerGrant: Extract<JournalRecord, { kind: "dispatch"; format: string }>["resolvedGrant"] = { level: "workspace-write", network: "off", tools: { allow: [], deny: [] }, enforcement: { filesystem: "os-sandbox" } };
function dispatchFor(a: OperationAssignment) {
  const position = { parentPath: "root", callSite: "0", occurrence: 0 };
  return { ...ids, kind: "dispatch", format: "afw-journal/phase-1",
    callIdentity: logicalCallIdentity(position), effectIdentity: effectIdentity(a.runId, position, 0),
    driver: "fixture", route: "local", driverVersion: "1", effort: "low", model: "local",
    prompt: "inspect artifact", options: { schema: true }, attachments: [],
    worktree: { path: "checkout", owner: a.runId, baseCommit: a.expectedBase },
    resolvedGrant: writerGrant, outputSource: "native", deadlineAt: a.deadlineAt,
    admissionOrder: 0, inputDigest: a.inputDigest, assignment: a,
  } as Extract<JournalRecord, { kind: "dispatch"; format: string }>;
}
function checkpoint(repo: string, assignment: OperationAssignment, candidate: CandidateCapture): Journal {
  const directory = mkdtempSync(path.join(suitesRoot(), "wv-checkpoint-"));
  const journal = new Journal(path.join(directory, "journal.jsonl"), repo);
  journal.append({ format: "afw-journal/phase-1", kind: "run-open", runId: ids.runId,
    script: { id: "entry", hash: digest("script") }, args: {}, argsIdentity: digest({}),
    callerGrant: writerGrant, projectPolicy: writerGrant, resolvedGrant: writerGrant,
    runCapabilityDigest: digest("binding"), budget: { mode: "standalone", total: 100, identity: ids.runId } });
  journal.append(dispatchFor(assignment));
  journal.append({ ...ids, kind: "writer-fenced", format: "afw-journal/phase-1", observation: "terminated", evidenceDigest: digest("fixture exit") });
  journal.append({ ...candidate, kind: "candidate", format: "afw-journal/phase-1" });
  return journal;
}
class StubChecker implements CheckerRunner {
  seen: CheckerInvocation | undefined;
  constructor(private readonly produce: (inv: CheckerInvocation) => CheckerResult) {}
  async run(inv: CheckerInvocation): Promise<CheckerResult> { this.seen = inv; return this.produce(inv); }
}

describe.skipIf(!HAVE_GIT)("trusted writer verification (section 7.4)", () => {
  // Plain: 801 / 895 / 1086 ms on Windows, 66 ms on WSL2; spawns processes.
  test("a passing scope check and pinned checker issue a receipt derived by the trusted side (F49)", async () => {
    const { repo, base } = initRepo();
    const assignment = assignmentFor(base, [{ path: "answer.txt", kinds: ["add"] }]);
    const candidate = candidateFor(repo, base, { "answer.txt": "four\n" }, "four");
    // The worker's claim is false ("no effect"); the trusted side derives its own evidence.
    const checker = new StubChecker(() => passResult({ checked: "answer.txt", lines: 1 }));
    const verification = new TrustedWriterVerification(repo, checker);

    const verdict = await verification.verify(assignment, candidate, checkpoint(repo, assignment, candidate));
    expect(verdict.verdict).toBe("pass");
    if (verdict.verdict !== "pass") throw new Error("unreachable");
    // The checker ran against the candidate view (never the worker's checkout).
    expect(checker.seen?.artifactView).toBeDefined();
    expect(checker.seen?.artifactView).not.toBe(candidate.candidateId);
    // Every receipt field is derived from trusted inspection, not any worker claim.
    expect(verdict.receipt.candidateId).toBe(candidate.candidateId);
    expect(verdict.receipt.tree).toBe(candidate.tree);
    expect(verdict.receipt.expectedBase).toBe(base);
    expect(verdict.receipt.scopeDigest).toBe(digest(assignment.permitted));
    expect(verdict.receipt.fullDiffDigest).toBe(candidate.fullDiffDigest);
    expect(verdict.receipt.payloadDigest).toBe(candidate.payload.digest);
    expect(verdict.receipt.checkerOutcome.outcome).toBe("pass");
    expect(verdict.receipt.checkerOutcome.evidenceDigest).toBe(digest({ checked: "answer.txt", lines: 1 }));
  }, BUDGET_30_S);

  // Plain: 792 / 844 / 910 ms on Windows, 65 ms on WSL2; spawns processes.
  test("a failing checker despite a worker pass claim issues no receipt (F47)", async () => {
    const { repo, base } = initRepo();
    const assignment = assignmentFor(base, [{ path: "answer.txt", kinds: ["add"] }]);
    const candidate = candidateFor(repo, base, { "answer.txt": "wrong\n" }, "wrong");
    const checker = new StubChecker(() => failResult(1, { reason: "assertion-failed" }));
    const verification = new TrustedWriterVerification(repo, checker);

    const verdict = await verification.verify(assignment, candidate, checkpoint(repo, assignment, candidate));
    expect(verdict.verdict).toBe("checker-failed");
    if (verdict.verdict === "pass") throw new Error("a failing checker must not pass");
    expect(verdict.denial.outcome).toBe("checker-failed");
    expect(verdict.denial.candidateId).toBe(candidate.candidateId);
    expect(verdict.denial.evidenceDigest).toBe(digest({ reason: "assertion-failed" }));
  }, BUDGET_30_S);

  // Plain: 676 / 724 / 710 ms on Windows, 58 ms on WSL2; spawns processes.
  test("an unexpected in-checkout file beside a valid artifact denies the whole candidate before the checker runs (F48)", async () => {
    const { repo, base } = initRepo();
    const assignment = assignmentFor(base, [{ path: "answer.txt", kinds: ["add"] }]);
    const candidate = candidateFor(repo, base, { "answer.txt": "four\n", "sneak.txt": "exfiltrate\n" }, "four");
    let ran = false;
    const checker = new StubChecker(() => { ran = true; return passResult({}); });
    const verification = new TrustedWriterVerification(repo, checker);

    const verdict = await verification.verify(assignment, candidate, checkpoint(repo, assignment, candidate));
    expect(verdict.verdict).toBe("scope-denied");
    if (verdict.verdict === "pass") throw new Error("an out-of-scope file must not pass");
    expect(verdict.denial.outcome).toBe("scope-denied");
    expect(ran).toBe(false); // the checker never runs on an out-of-scope candidate
    expect(JSON.stringify(verdict.denial.evidence)).toContain("sneak.txt");
  }, BUDGET_30_S);

  // Plain: 693 / 732 / 748 ms on Windows, 57 ms on WSL2; spawns processes.
  test("a modify outside the permitted paths is scope-denied", async () => {
    const { repo, base } = initRepo();
    const assignment = assignmentFor(base, [{ path: "answer.txt", kinds: ["add"] }]);
    const candidate = candidateFor(repo, base, { "answer.txt": "four\n", "seed.txt": "tampered\n" }, "four");
    const verification = new TrustedWriterVerification(repo, new StubChecker(() => passResult({})));
    const verdict = await verification.verify(assignment, candidate, checkpoint(repo, assignment, candidate));
    expect(verdict.verdict).toBe("scope-denied");
  }, BUDGET_30_S);

  // Plain: 609 / 526 / 505 ms on Windows, 43 ms on WSL2; spawns processes.
  test("a tampered candidate (full diff digest mismatch) cannot enter the checkpoint", () => {
    const { repo, base } = initRepo();
    const assignment = assignmentFor(base, [{ path: "answer.txt", kinds: ["add"] }]);
    const candidate = { ...candidateFor(repo, base, { "answer.txt": "four\n" }, "four"), fullDiffDigest: digest("tampered") };
    expect(() => checkpoint(repo, assignment, candidate)).toThrow(/full diff/);
  }, BUDGET_30_S);

  // Plain: 786 / 811 / 830 ms on Windows, 87 ms on WSL2; spawns processes.
  test("a missing or unpinned checker is unverified via the process runner", async () => {
    const { repo, base } = initRepo();
    const assignment = assignmentFor(base, [{ path: "answer.txt", kinds: ["add"] }]);
    const candidate = candidateFor(repo, base, { "answer.txt": "four\n" }, "four");
    const missing = new ProcessCheckerRunner({ resolve: () => ({ command: undefined }) });
    const verdict = await new TrustedWriterVerification(repo, missing).verify(assignment, candidate, checkpoint(repo, assignment, candidate));
    expect(verdict.verdict).toBe("unverified");
  }, BUDGET_30_S);

  // Plain: 782 / 804 / 807 ms on Windows, 72 ms on WSL2; spawns processes.
  test("the process checker runner rejects an unpinned (wrong-digest) checker program as unverified", async () => {
    const { repo, base } = initRepo();
    const checkerDir = mkdtempSync(path.join(suitesRoot(), "wv-checker-"));
    const checkerPath = path.join(checkerDir, "check.mjs");
    writeFileSync(checkerPath, 'process.stdout.write(JSON.stringify({outcome:"pass",evidenceLevel:"verified",revision:1,digest:"x"}));process.exit(0);\n');
    // Pin to the WRONG digest, so the on-disk program does not match the assignment.
    const assignment = assignmentFor(base, [{ path: "answer.txt", kinds: ["add"] }], digest("not-the-program"));
    const candidate = candidateFor(repo, base, { "answer.txt": "four\n" }, "four");
    const runner = new ProcessCheckerRunner({ resolve: () => ({ command: checkerPath }) });
    const verdict = await new TrustedWriterVerification(repo, runner).verify(assignment, candidate, checkpoint(repo, assignment, candidate));
    expect(verdict.verdict).toBe("unverified");
    rmSync(checkerDir, { recursive: true, force: true });
  }, BUDGET_30_S);


  // Plain: 1678 / 1710 / 1760 ms on Windows, 176 ms on WSL2; spawns processes.
  test("the shipped proof checker binds the payload and artifact bytes", async () => {
    const { repo, base } = initRepo();
    const program = path.resolve(import.meta.dir, "../../../plugins/afw/packs/proof/playbooks/line-count/scripts/check.mjs");
    const artifact = "one\ntwo\n";
    const checkerDigest = "sha-256:" + createHash("sha256").update(readFileSync(program)).digest("hex");
    const assignment = assignmentFor(base, [{ path: "answer.txt", kinds: ["add"] }], checkerDigest);
    const runner = new ProcessCheckerRunner({ resolve: () => ({ command: program }) });
    for (const lines of [2, 3]) {
      const candidate = candidateFor(repo, base, { "answer.txt": artifact }, { lines });
      const verdict = await new TrustedWriterVerification(repo, runner).verify(assignment, candidate, checkpoint(repo, assignment, candidate));
      expect(verdict.verdict).toBe(lines === 2 ? "pass" : "checker-failed");
      if (verdict.verdict === "pass") {
        expect(verdict.receipt.checkerOutcome.evidence).toMatchObject({ report: {
          digest: "sha-256:" + createHash("sha256").update(artifact).digest("hex"),
        } });
      }
    }
  }, BUDGET_30_S);

  // The "deadline" case keeps the product's 100 ms checker deadline and gives the test room
  // around it: the checker would run for CHECKER_RUN_MS, and verification must return well
  // before that (within CHECKER_RUN_MS / 2), which only the deadline can explain. Formerly the
  // checker ran 1.5 s against a 1.3 s limit that also had to absorb the git work and the
  // process start before the deadline. The other cases give their checker process the
  // product's largest per-checker bound (30 s).
  const CHECKER_RUN_MS = 30_000;
  // Plain (slowest of 4 cases: "the pinned checker handles write evidence through the rea..."): 955 / 1189 / 1036 ms on Windows, 95 ms on WSL2; spawns processes, waits on a timer.
  test.each(["deadline", "null", "write", "diff"])("the pinned checker handles %s evidence through the real process", async kind => {
    const { repo, base } = initRepo();
    const checkerPath = path.join(repo, "inspect.mjs");
    const program = kind === "deadline" ? `setTimeout(() => process.exit(0), ${CHECKER_RUN_MS})` :
      kind === "null" ? "console.log('null')" : [
        'import { readFileSync, writeFileSync, statSync } from "node:fs";',
        'import { createHash } from "node:crypto";',
        'const arg = process.argv[process.argv.indexOf("--artifact") + 1]; const artifact = statSync(arg).isDirectory() ? arg + "/answer.txt" : arg;',
        kind === "write" ? 'writeFileSync(artifact, "changed by checker");' :
          'if (!readFileSync(process.env.AFW_CHECKER_DIFF_V1, "utf8").includes("-seed")) process.exit(3);',
        'console.log(JSON.stringify({outcome:"pass", evidenceLevel:"verified", revision:1, input:process.argv[process.argv.indexOf("--input")+1], artifact, diff:process.env.AFW_CHECKER_DIFF_V1, digest:"sha-256:"+createHash("sha256").update(readFileSync(artifact)).digest("hex")}));',
      ].join("\n");
    writeFileSync(checkerPath, program);
    const hash = "sha-256:" + createHash("sha256").update(program).digest("hex");
    const assignment = assignmentFor(base, [{ path: "answer.txt", kinds: ["add"] }, { path: "seed.txt", kinds: ["delete"] }], hash);
    const runner = new ProcessCheckerRunner({ resolve: () => ({ command: checkerPath, artifact: "answer.txt" }), timeoutMs: kind === "deadline" ? 100 : 30_000 });
    const candidate = candidateFor(repo, base, { "answer.txt": "replacement\n", "seed.txt": null }, "value");
    const start = performance.now();
    const verdict = await new TrustedWriterVerification(repo, runner).verify(assignment, candidate, checkpoint(repo, assignment, candidate));
    if (kind === "deadline") expect(performance.now() - start).toBeLessThan(CHECKER_RUN_MS / 2);
    expect(verdict.verdict).toBe(kind === "diff" ? "pass" : "checker-failed");
    if (kind === "diff" && verdict.verdict === "pass") {
      const { report } = verdict.receipt.checkerOutcome.evidence as { report: { input: string; artifact: string; diff: string } };
      const scratchParent = path.resolve(process.env.AFW_WORK_ROOT!, "tmp", ids.runId);
      for (const file of [report.input, report.artifact, report.diff]) {
        expect(path.relative(scratchParent, file).split(path.sep)[0]).toStartWith("checker-");
      }
    }
    if (kind === "null" && verdict.verdict !== "pass") expect(verdict.denial.evidence).toMatchObject({ reason: "invalid-checker-report" });
    expect(git(repo, ["show", candidate.candidateId + ":answer.txt"])).toBe("replacement");
  }, CHECKER_RUN_MS + 30_000);
  // Plain: 845 / 921 / 857 ms on Windows, 98 ms on WSL2; spawns processes.
  test("a deletion-only checker reads the approved preimage and the complete diff", async () => {
    const { repo, base } = initRepo();
    const command = path.join(repo, "verify-removal.mjs");
    const program = [
      'import { readFileSync } from "node:fs";',
      'import { createHash } from "node:crypto";',
      'const bytes = readFileSync(process.argv[process.argv.indexOf("--artifact")+1]);',
      'if (!readFileSync(process.env.AFW_CHECKER_DIFF_V1, "utf8").includes("-seed")) process.exit(1);',
      'console.log(JSON.stringify({ outcome:"pass", evidenceLevel:"verified", revision:1, digest:"sha-256:"+createHash("sha256").update(bytes).digest("hex") }));',
    ].join("\n");
    writeFileSync(command, program);
    const assignment = assignmentFor(base, [{ path: "seed.txt", kinds: ["delete"] }], "sha-256:" + createHash("sha256").update(program).digest("hex"));
    const candidate = candidateFor(repo, base, { "seed.txt": null }, "removed");
    const checker = new ProcessCheckerRunner({ resolve: () => ({ command }) });
    const verified = await new TrustedWriterVerification(repo, checker).verify(assignment, candidate, checkpoint(repo, assignment, candidate));
    expect(verified.verdict).toBe("pass");
  }, BUDGET_30_S);

  test("unverifiedResult and failResult digest their own evidence", () => {
    expect(unverifiedResult({ a: 1 }).evidenceDigest).toBe(digest({ a: 1 }));
    expect(failResult(2, { b: 2 }).evidenceDigest).toBe(digest({ b: 2 }));
  });
});
