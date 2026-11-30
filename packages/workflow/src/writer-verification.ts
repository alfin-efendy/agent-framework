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
import type { JournalRecord } from "@afw/schemas";
import { isDeepStrictEqual } from "node:util";
import { gitBytes, treeEntries } from "./candidate-tree.ts";
import type {
  CandidateCapture, CommitReceipt, OperationAssignment, VerificationVerdict, WriterVerification,
} from "./contracts/commit-service.ts";
import type { Journal } from "./journal/journal.ts";
import { candidateFullDiff, checkCandidateIntegrity, scopeViolations } from "./journal/verified-object.ts";
import type { CheckerResult, CheckerRunner, ImmutableCandidateView } from "./checker-runner.ts";

/** The denial payload of a non-passing verdict (the schema's JSON evidence shape). */
type Denial = Extract<VerificationVerdict, { verdict: "scope-denied" | "checker-failed" | "unverified" }>["denial"];
type Evidence = Denial["evidence"];

/** The canonical digest used across the durable records (matches the journal sequence check). */
function digest(value: unknown): string {
  return "sha-256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function immutableView(repository: string, revision: string): ImmutableCandidateView {
  const files = treeEntries(repository, revision);
  return Object.freeze({
    paths: Object.freeze([...files.keys()]),
    read(name: string): Uint8Array {
      const entry = files.get(name);
      if (!entry) throw new Error("Artifact is absent from the immutable tree");
      return new Uint8Array(gitBytes(repository, ["cat-file", "blob", entry.oid]));
    },
  });
}

/** The concrete trusted writer verification. */
export class TrustedWriterVerification implements WriterVerification {
  constructor(private readonly repository: string, private readonly checker: CheckerRunner) {}

  async verify(request: OperationAssignment, requested: CandidateCapture,
    checkpoint: Journal): Promise<VerificationVerdict> {
    const rows = checkpoint.readAll().filter(row => "format" in row && "attemptId" in row && "runId" in row &&
      "opId" in row && row.runId === request.runId && row.opId === request.opId && row.attemptId === request.attemptId);
    const dispatch = rows.find((row): row is Extract<JournalRecord, { kind: "dispatch"; format: string }> => row.kind === "dispatch" && "format" in row);
    const assignment = dispatch?.assignment;
    const candidate = rows.find(row => row.kind === "candidate");
    if (!assignment || !isDeepStrictEqual(assignment, request) || !candidate || candidate.candidateId !== requested.candidateId ||
        rows.some(r => r.kind === "revocation" || r.kind === "verification-denied")) throw new Error("No eligible candidate checkpoint");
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

    const payloadJson = JSON.stringify(candidate.payload.value);
    const payloadDigest = "sha-256:" + createHash("sha256").update(payloadJson).digest("hex");
    if (payloadDigest !== candidate.payload.digest) throw new Error("Checkpoint payload digest differs");
    const fullDiff = candidateFullDiff(this.repository, assignment.expectedBase, candidate.candidateId);
    if ("sha-256:" + createHash("sha256").update(fullDiff).digest("hex") !== candidate.fullDiffDigest) {
      throw new Error("Checker diff differs from its checkpoint");
    }
    const invocation = {
      checker: assignment.checker, deadlineAt: assignment.deadlineAt, runId: assignment.runId,
      artifactView: immutableView(this.repository, candidate.candidateId),
      baseView: immutableView(this.repository, assignment.expectedBase),
      permittedPaths: Object.freeze(assignment.permitted.map(entry => entry.path)),
      payloadJson, get payload(): unknown { return JSON.parse(payloadJson); },
      fullDiffDigest: candidate.fullDiffDigest, get fullDiff() { return new Uint8Array(fullDiff); },
    };
    let result: CheckerResult;
    try {
      result = await this.checker.run(Object.freeze(invocation));
    } catch {
      const evidence = { reason: "checker-execution-failed" };
      result = { outcome: "unverified", evidence, evidenceDigest: digest(evidence) };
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
      scopeDigest: digest(assignment.permitted), fullDiffDigest: candidate.fullDiffDigest, payloadDigest,
      checker: assignment.checker,
      checkerOutcome: { outcome: "pass", exitCode: 0, evidence: result.evidence as Evidence, evidenceDigest: result.evidenceDigest },
    };
    return { verdict: "pass", receipt };
  }
}
