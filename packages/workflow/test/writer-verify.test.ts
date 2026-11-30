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

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { suitesRoot } from "./helpers.ts";
import { TrustedWriterVerification } from "../src/writer-verification.ts";
import {
  ProcessCheckerRunner, passResult, failResult, unverifiedResult,
  type CheckerInvocation, type CheckerResult, type CheckerRunner,
} from "../src/checker-runner.ts";
import { fullDiffDigestOf } from "../src/journal/verified-object.ts";
import type { CandidateCapture, OperationAssignment } from "../src/contracts/commit-service.ts";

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
  return {
    ...ids, branch: "assigned", expectedBase: base, permitted,
    checker: { id: "check-answer", revision: 1, digest: checkerDigest },
    inputDigest: digest("inputs"), deadlineAt: Date.now() + 600000,
  };
}

function candidateFor(repo: string, base: string, files: Record<string, string | null>, value: string): CandidateCapture {
  const built = buildCandidate(repo, base, files);
  return { ...ids, candidateId: built.candidateId, tree: built.tree, expectedBase: base, fullDiffDigest: built.fullDiffDigest, payload: { value, digest: digest(value) } };
}

/** A stub checker runner with an injected outcome, to isolate the scope/receipt logic. */
class StubChecker implements CheckerRunner {
  seen: CheckerInvocation | undefined;
  constructor(private readonly produce: (inv: CheckerInvocation) => CheckerResult) {}
  async run(inv: CheckerInvocation): Promise<CheckerResult> { this.seen = inv; return this.produce(inv); }
}

describe.skipIf(!HAVE_GIT)("trusted writer verification (section 7.4)", () => {
  test("a passing scope check and pinned checker issue a receipt derived by the trusted side (F49)", async () => {
    const { repo, base } = initRepo();
    const assignment = assignmentFor(base, [{ path: "answer.txt", kinds: ["add"] }]);
    const candidate = candidateFor(repo, base, { "answer.txt": "four\n" }, "four");
    // The worker's claim is false ("no effect"); the trusted side derives its own evidence.
    const checker = new StubChecker(() => passResult({ checked: "answer.txt", lines: 1 }));
    const verification = new TrustedWriterVerification(repo, checker);

    const verdict = await verification.verify(assignment, candidate);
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
  });

  test("a failing checker despite a worker pass claim issues no receipt (F47)", async () => {
    const { repo, base } = initRepo();
    const assignment = assignmentFor(base, [{ path: "answer.txt", kinds: ["add"] }]);
    const candidate = candidateFor(repo, base, { "answer.txt": "wrong\n" }, "wrong");
    const checker = new StubChecker(() => failResult(1, { reason: "assertion-failed" }));
    const verification = new TrustedWriterVerification(repo, checker);

    const verdict = await verification.verify(assignment, candidate);
    expect(verdict.verdict).toBe("checker-failed");
    if (verdict.verdict === "pass") throw new Error("a failing checker must not pass");
    expect(verdict.denial.outcome).toBe("checker-failed");
    expect(verdict.denial.candidateId).toBe(candidate.candidateId);
    expect(verdict.denial.evidenceDigest).toBe(digest({ reason: "assertion-failed" }));
  });

  test("an unexpected in-checkout file beside a valid artifact denies the whole candidate before the checker runs (F48)", async () => {
    const { repo, base } = initRepo();
    const assignment = assignmentFor(base, [{ path: "answer.txt", kinds: ["add"] }]);
    const candidate = candidateFor(repo, base, { "answer.txt": "four\n", "sneak.txt": "exfiltrate\n" }, "four");
    let ran = false;
    const checker = new StubChecker(() => { ran = true; return passResult({}); });
    const verification = new TrustedWriterVerification(repo, checker);

    const verdict = await verification.verify(assignment, candidate);
    expect(verdict.verdict).toBe("scope-denied");
    if (verdict.verdict === "pass") throw new Error("an out-of-scope file must not pass");
    expect(verdict.denial.outcome).toBe("scope-denied");
    expect(ran).toBe(false); // the checker never runs on an out-of-scope candidate
    expect(JSON.stringify(verdict.denial.evidence)).toContain("sneak.txt");
  });

  test("a modify outside the permitted paths is scope-denied", async () => {
    const { repo, base } = initRepo();
    const assignment = assignmentFor(base, [{ path: "answer.txt", kinds: ["add"] }]);
    const candidate = candidateFor(repo, base, { "answer.txt": "four\n", "seed.txt": "tampered\n" }, "four");
    const verification = new TrustedWriterVerification(repo, new StubChecker(() => passResult({})));
    const verdict = await verification.verify(assignment, candidate);
    expect(verdict.verdict).toBe("scope-denied");
  });

  test("a tampered candidate (full diff digest mismatch) is unverified", async () => {
    const { repo, base } = initRepo();
    const assignment = assignmentFor(base, [{ path: "answer.txt", kinds: ["add"] }]);
    const candidate = { ...candidateFor(repo, base, { "answer.txt": "four\n" }, "four"), fullDiffDigest: digest("tampered") };
    const verification = new TrustedWriterVerification(repo, new StubChecker(() => passResult({})));
    const verdict = await verification.verify(assignment, candidate);
    expect(verdict.verdict).toBe("unverified");
  });

  test("a missing or unpinned checker is unverified via the process runner", async () => {
    const { repo, base } = initRepo();
    const assignment = assignmentFor(base, [{ path: "answer.txt", kinds: ["add"] }]);
    const candidate = candidateFor(repo, base, { "answer.txt": "four\n" }, "four");
    const missing = new ProcessCheckerRunner({ resolve: () => ({ command: undefined }) });
    const verdict = await new TrustedWriterVerification(repo, missing).verify(assignment, candidate);
    expect(verdict.verdict).toBe("unverified");
  });

  test("the process checker runner rejects an unpinned (wrong-digest) checker program as unverified", async () => {
    const { repo, base } = initRepo();
    const checkerDir = mkdtempSync(path.join(suitesRoot(), "wv-checker-"));
    const checkerPath = path.join(checkerDir, "check.mjs");
    writeFileSync(checkerPath, 'process.stdout.write(JSON.stringify({outcome:"pass",evidenceLevel:"verified",revision:1,digest:"x"}));process.exit(0);\n');
    // Pin to the WRONG digest, so the on-disk program does not match the assignment.
    const assignment = assignmentFor(base, [{ path: "answer.txt", kinds: ["add"] }], digest("not-the-program"));
    const candidate = candidateFor(repo, base, { "answer.txt": "four\n" }, "four");
    const runner = new ProcessCheckerRunner({ resolve: () => ({ command: checkerPath }) });
    const verdict = await new TrustedWriterVerification(repo, runner).verify(assignment, candidate);
    expect(verdict.verdict).toBe("unverified");
    rmSync(checkerDir, { recursive: true, force: true });
  });

  test("the process checker runner runs a real pinned checker against the candidate view and passes", async () => {
    const { repo, base } = initRepo();
    const checkerDir = mkdtempSync(path.join(suitesRoot(), "wv-checker-"));
    const checkerPath = path.join(checkerDir, "check.mjs");
    const program = [
      'import { existsSync } from "node:fs";',
      'const args = process.argv.slice(2);',
      'const artifact = args[args.indexOf("--artifact") + 1];',
      'const ok = existsSync(artifact + "/answer.txt");',
      'process.stdout.write(JSON.stringify({ outcome: ok ? "pass" : "fail", evidenceLevel: "verified", revision: 1, digest: "sha-256:" + "0".repeat(64) }));',
      'process.exit(ok ? 0 : 1);',
      "",
    ].join("\n");
    writeFileSync(checkerPath, program);
    const checkerDigest = "sha-256:" + createHash("sha256").update(require("node:fs").readFileSync(checkerPath)).digest("hex");
    const assignment = assignmentFor(base, [{ path: "answer.txt", kinds: ["add"] }], checkerDigest);
    const candidate = candidateFor(repo, base, { "answer.txt": "four\n" }, "four");
    const runner = new ProcessCheckerRunner({ resolve: () => ({ command: checkerPath }) });
    const verdict = await new TrustedWriterVerification(repo, runner).verify(assignment, candidate);
    expect(verdict.verdict).toBe("pass");
    rmSync(checkerDir, { recursive: true, force: true });
  });

  test("unverifiedResult and failResult digest their own evidence", () => {
    expect(unverifiedResult({ a: 1 }).evidenceDigest).toBe(digest({ a: 1 }));
    expect(failResult(2, { b: 2 }).evidenceDigest).toBe(digest({ b: 2 }));
  });
});
