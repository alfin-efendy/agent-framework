// Trusted-side writer verification (spec section 7.4). The supervisor — never the
// worker — inspects the immutable candidate: it checks the entire base-to-candidate
// diff against the operation's permitted paths and kinds (an unexpected in-checkout
// file denies the whole candidate), then runs the pinned checker from trusted
// material against a read-only view of that exact object. Only a passing scope
// check AND a passing checker issue the receipt that section 7.3 promotes. The
// receipt — its scope digest, full-diff digest, payload digest, checker identity
// and checker outcome — is derived here from trusted inspection, independent of any
// worker claim (fixtures F47, F48, F49).

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  CandidateCapture, CommitReceipt, OperationAssignment, VerificationVerdict, WriterVerification,
} from "./contracts/commit-service.ts";
import { checkCandidateIntegrity, scopeViolations } from "./journal/verified-object.ts";
import type { CheckerResult, CheckerRunner } from "./checker-runner.ts";

/** The denial payload of a non-passing verdict (the schema's JSON evidence shape). */
type Denial = Extract<VerificationVerdict, { verdict: "scope-denied" | "checker-failed" | "unverified" }>["denial"];
type Evidence = Denial["evidence"];

/** The canonical digest used across the durable records (matches the journal sequence check). */
function digest(value: unknown): string {
  return "sha-256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function git(repository: string, args: readonly string[], env?: NodeJS.ProcessEnv): void {
  execFileSync("git", ["--no-replace-objects", ...args], {
    cwd: repository, windowsHide: true, stdio: ["ignore", "ignore", "pipe"], ...(env ? { env } : {}),
  });
}

/**
 * Materialise a read-only view of the immutable candidate tree with a private
 * index and work tree, touching neither the repository index nor any live
 * checkout. The caller removes the returned directory.
 */
function materializeCandidateView(repository: string, candidateId: string): { view: string; cleanup: () => void } {
  const view = mkdtempSync(path.join(os.tmpdir(), "afw-candidate-"));
  const indexDir = mkdtempSync(path.join(os.tmpdir(), "afw-index-"));
  const env = { ...process.env, GIT_INDEX_FILE: path.join(indexDir, "index"), GIT_WORK_TREE: view };
  const cleanup = () => {
    rmSync(view, { recursive: true, force: true });
    rmSync(indexDir, { recursive: true, force: true });
  };
  try {
    git(repository, ["read-tree", candidateId], env);
    git(repository, ["checkout-index", "-a", "-f"], env);
  } catch (error) {
    cleanup();
    throw error;
  }
  return { view, cleanup };
}

/** The concrete trusted writer verification. */
export class TrustedWriterVerification implements WriterVerification {
  constructor(private readonly repository: string, private readonly checker: CheckerRunner) {}

  async verify(assignment: OperationAssignment, candidate: CandidateCapture): Promise<VerificationVerdict> {
    const binding = { runId: assignment.runId, opId: assignment.opId, attemptId: assignment.attemptId, candidateId: candidate.candidateId };

    // Reject a candidate whose immutable object does not match its checkpoint.
    try {
      checkCandidateIntegrity(this.repository, candidate);
    } catch (error) {
      const evidence: Evidence = { reason: "candidate-integrity", message: error instanceof Error ? error.message : String(error) };
      return { verdict: "unverified", denial: { ...binding, outcome: "unverified", evidence, evidenceDigest: digest(evidence) } };
    }

    // Whole-diff scope check: any out-of-scope change (an unexpected file included)
    // denies the whole candidate before the checker runs.
    const violations = scopeViolations(this.repository, assignment, candidate);
    if (violations.length > 0) {
      const evidence: Evidence = { reason: "scope-denied", violations: violations.map(v => ({ path: v.path ?? null, kind: v.kind })) };
      return { verdict: "scope-denied", denial: { ...binding, outcome: "scope-denied", evidence, evidenceDigest: digest(evidence) } };
    }

    // Pinned checker against a read-only view of the immutable candidate.
    const { view, cleanup } = materializeCandidateView(this.repository, candidate.candidateId);
    let result: CheckerResult;
    try {
      result = await this.checker.run({
        checker: assignment.checker, artifactView: view, payload: candidate.payload.value, fullDiffDigest: candidate.fullDiffDigest,
      });
    } finally {
      cleanup();
    }

    if (result.outcome !== "pass") {
      const outcome = result.outcome === "unverified" ? "unverified" : "checker-failed";
      return {
        verdict: outcome,
        denial: { ...binding, outcome, evidence: result.evidence as Evidence, evidenceDigest: result.evidenceDigest },
      };
    }

    const receipt: CommitReceipt = {
      runId: assignment.runId, opId: assignment.opId, attemptId: assignment.attemptId,
      branch: assignment.branch, candidateId: candidate.candidateId, tree: candidate.tree, expectedBase: candidate.expectedBase,
      scopeDigest: digest(assignment.permitted), fullDiffDigest: candidate.fullDiffDigest, payloadDigest: candidate.payload.digest,
      checker: assignment.checker,
      checkerOutcome: { outcome: "pass", exitCode: 0, evidence: result.evidence as Evidence, evidenceDigest: result.evidenceDigest },
    };
    return { verdict: "pass", receipt };
  }
}
