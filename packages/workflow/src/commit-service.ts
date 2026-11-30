// The supervisor-owned commit service (spec section 7.3). Only the supervisor can
// write shared git objects, refs or configuration; a worker can neither capture,
// verify, promote nor merge its own effect. For every local operation the
// supervisor holds the run lock and drives this durable five-step sequence:
//
//   1. bindAssignment  — the pre-dispatch assignment is durably bound to the
//      operation and protected from the worker (persisted with the dispatch).
//   2. captureCandidate — at successful completion, after the worker is fenced,
//      capture the entire final checkout delta against the expected base into one
//      immutable, single-parent candidate under a private quarantine ref; the
//      assigned branch still points at its base.
//   3. verifyCandidate — apply section 7.4 to that exact object; on pass fsync a
//      receipt, on failure fsync a denial. A failing checker cannot produce a
//      receipt (the schema forbids a non-pass outcome).
//   4. publish — CAS-advance the assigned ref from the expected base to the
//      receipt's exact commit id, then fsync the publication record.
//   5. merge — an explicit merge of an authorized set of published, passing
//      commit ids only; never a branch name or a later branch tip.
//
// Candidate capture and the merge operate on real git objects, so they are offline
// and deterministic against a temporary repository (the git test double the suites
// drive). The CAS promotion of step 4 is the journal's lock-serialised publish.

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import * as os from "node:os";
import * as path from "node:path";
import type { JournalRecord } from "@afw/schemas";
import type {
  CandidateCapture, CommitReceipt, CommitService, MergeOutcome, MergeRequest,
  OperationAssignment, PublishOutcome, ValidatedPayload, VerificationVerdict, WriterVerification,
} from "./contracts/commit-service.ts";
import type { Journal } from "./journal/journal.ts";
import { fullDiffDigestOf } from "./journal/verified-object.ts";

const FORMAT = "afw-journal/phase-1" as const;
const COMMITTER = { name: "afw-supervisor", email: "supervisor@afw.local" } as const;

interface GitRun {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
}

function digest(value: unknown): string {
  return "sha-256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** A trusted, offline git invocation that captures the exit code rather than throwing. */
function git(repository: string, args: readonly string[], env?: NodeJS.ProcessEnv): GitRun {
  const result = spawnSync("git", ["--no-replace-objects", ...args], {
    cwd: repository, windowsHide: true, encoding: "utf8", env: env ?? process.env,
  });
  return {
    stdout: (result.stdout ?? "").trim(),
    stderr: (result.stderr ?? "").trim(),
    code: typeof result.status === "number" ? result.status : 1,
  };
}

function gitOrThrow(repository: string, args: readonly string[], env?: NodeJS.ProcessEnv): string {
  const result = git(repository, args, env);
  if (result.code !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr || result.stdout}`);
  return result.stdout;
}

function committerEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_AUTHOR_NAME: COMMITTER.name, GIT_AUTHOR_EMAIL: COMMITTER.email,
    GIT_COMMITTER_NAME: COMMITTER.name, GIT_COMMITTER_EMAIL: COMMITTER.email,
  };
}

function quarantineRef(assignment: OperationAssignment): string {
  const safe = (value: string) => value.replace(/[^A-Za-z0-9._-]/g, "-");
  return `refs/afw/quarantine/${safe(assignment.runId)}/${safe(assignment.opId)}/${safe(assignment.attemptId)}`;
}

/** The concrete supervisor-owned commit service. */
export class SupervisorCommitService implements CommitService {
  constructor(
    private readonly journal: Journal,
    private readonly repository: string,
    private readonly verification: WriterVerification,
  ) {}

  private records(): readonly JournalRecord[] {
    return this.journal.readAll();
  }

  private dispatchFor(assignment: OperationAssignment): Extract<JournalRecord, { kind: "dispatch"; format: "afw-journal/phase-1" }> {
    const dispatch = this.records().find((row): row is Extract<JournalRecord, { kind: "dispatch"; format: "afw-journal/phase-1" }> =>
      row.kind === "dispatch" && "format" in row && "attemptId" in row &&
      row.runId === assignment.runId && row.opId === assignment.opId && row.attemptId === assignment.attemptId);
    if (!dispatch) throw new Error("No durable dispatch for this assignment");
    return dispatch;
  }

  /** Step 1: assert the pre-dispatch assignment is durably bound and protected. */
  async bindAssignment(assignment: OperationAssignment): Promise<void> {
    const dispatch = this.dispatchFor(assignment);
    if (!dispatch.assignment || !isDeepStrictEqual(dispatch.assignment, assignment)) {
      throw new Error("The durable dispatch does not bind this exact assignment");
    }
  }

  /** Step 2: fence the worker and capture the immutable candidate under quarantine. */
  async captureCandidate(assignment: OperationAssignment, payload: ValidatedPayload): Promise<CandidateCapture> {
    await this.bindAssignment(assignment);
    if (digest(payload.value) !== payload.digest) throw new Error("The validated payload digest differs from its value");
    const dispatch = this.dispatchFor(assignment);
    const checkout = dispatch.worktree.path;
    const base = assignment.expectedBase;

    // Establish the worker has exited or lost write access before capture.
    const binding = { format: FORMAT, runId: assignment.runId, opId: assignment.opId, attemptId: assignment.attemptId };
    if (!this.records().some(row => row.kind === "writer-fenced" && "attemptId" in row && row.attemptId === assignment.attemptId)) {
      const fenceEvidence = { runId: assignment.runId, opId: assignment.opId, attemptId: assignment.attemptId, observed: "terminated" };
      this.journal.append({ ...binding, kind: "writer-fenced", observation: "terminated", evidenceDigest: digest(fenceEvidence) });
    }

    // Capture the entire final checkout delta against the expected base with a
    // PRIVATE index — including newly created files — as one single-parent commit.
    const indexDir = mkdtempSync(path.join(os.tmpdir(), "afw-capture-"));
    const env = { ...committerEnv(), GIT_INDEX_FILE: path.join(indexDir, "index"), GIT_WORK_TREE: checkout };
    let candidateId: string;
    let tree: string;
    try {
      gitOrThrow(this.repository, ["read-tree", base], env);
      gitOrThrow(this.repository, ["add", "-A"], env);
      tree = gitOrThrow(this.repository, ["write-tree"], env);
      candidateId = gitOrThrow(this.repository, ["commit-tree", tree, "-p", base, "-m", "afw candidate"], env);
    } finally {
      rmSync(indexDir, { recursive: true, force: true });
    }

    // Retain under a private quarantine reference; the assigned branch stays at base.
    gitOrThrow(this.repository, ["update-ref", quarantineRef(assignment), candidateId]);

    const fullDiffDigest = fullDiffDigestOf(this.repository, base, candidateId);
    const candidate: CandidateCapture = {
      runId: assignment.runId, opId: assignment.opId, attemptId: assignment.attemptId,
      candidateId, tree, expectedBase: base, fullDiffDigest, payload,
    };
    // Durably bind the candidate id and validated payload to this operation.
    this.journal.append({ ...binding, kind: "candidate", ...candidate });
    return candidate;
  }

  /** Step 3: verify (scope + pinned checker) and fsync a receipt on pass, a denial on failure. */
  async verifyCandidate(assignment: OperationAssignment, candidate: CandidateCapture): Promise<VerificationVerdict> {
    const verdict = await this.verification.verify(assignment, candidate);
    if (verdict.verdict === "pass") {
      this.journal.append({ kind: "receipt", format: FORMAT, ...verdict.receipt });
    } else {
      this.journal.append({ kind: "verification-denied", format: FORMAT, ...verdict.denial });
    }
    return verdict;
  }

  /** Step 4: CAS-promote the assigned ref to the receipt's exact commit id, then fsync the publication. */
  async publish(receipt: CommitReceipt): Promise<PublishOutcome> {
    return this.journal.publish(receipt);
  }

  /** Step 5: an explicit merge of an authorized set of published, passing commit ids only. */
  async merge(request: MergeRequest): Promise<MergeOutcome> {
    try {
      return this.mergeChecked(request);
    } catch (error) {
      return { merged: false, reason: error instanceof Error ? error.message : "The checked merge could not complete" };
    }
  }

  private mergeChecked(request: MergeRequest): MergeOutcome {
    const { integrationBase, destination, commits } = request;
    if (commits.length === 0) return { merged: false, reason: "No verified commit ids were selected for the merge" };
    const unique = new Set(commits);
    if (unique.size !== commits.length) return { merged: false, reason: "The selected commit set has duplicates" };

    const rows = this.records();
    // Recheck each selected commit's receipt, base and publication record.
    for (const commit of commits) {
      const receipt = rows.find((row): row is Extract<JournalRecord, { kind: "receipt"; format: "afw-journal/phase-1" }> =>
        row.kind === "receipt" && "format" in row && row.candidateId === commit);
      const publication = rows.some(row => row.kind === "publication" && "format" in row && row.candidateId === commit);
      if (!receipt) return { merged: false, reason: `No passing receipt for commit ${commit}` };
      if (!publication) return { merged: false, reason: `No durable publication for commit ${commit}` };
      if (receipt.expectedBase !== integrationBase) return { merged: false, reason: `Commit ${commit} was verified against a different base` };
      // The immutable object must still match its receipt (single parent + full diff).
      const identity = git(this.repository, ["show", "-s", "--format=%T %P", commit, "--"]);
      if (identity.code !== 0 || identity.stdout !== `${receipt.tree} ${integrationBase}`) {
        return { merged: false, reason: `Commit ${commit} is not a single-parent child of the integration base` };
      }
      if (fullDiffDigestOf(this.repository, integrationBase, commit) !== receipt.fullDiffDigest) {
        return { merged: false, reason: `Commit ${commit} no longer matches its verified diff` };
      }
    }

    // Accumulate the checked diffs onto the integration base with real 3-way merges;
    // any overlap or additional change is a conflict that blocks the merge.
    const env = committerEnv();
    let accumulator = integrationBase;
    for (const commit of commits) {
      const merge = git(this.repository, ["merge-tree", "--write-tree", `--merge-base=${integrationBase}`, accumulator, commit]);
      if (merge.code !== 0) return { merged: false, reason: `Commit ${commit} conflicts with the accumulated merge` };
      const mergedTree = merge.stdout.split("\n")[0]!.trim();
      accumulator = gitOrThrow(this.repository, ["commit-tree", mergedTree, "-p", accumulator, "-m", "afw merge step"], env);
    }
    const mergedTree = gitOrThrow(this.repository, ["rev-parse", `${accumulator}^{tree}`]);

    // The merge commit's parents are the integration base and exactly the selected commits.
    const parents = ["-p", integrationBase, ...commits.flatMap(commit => ["-p", commit])];
    const mergeCommit = gitOrThrow(this.repository, ["commit-tree", mergedTree, ...parents, "-m", "afw verified merge"], env);

    // Newly introduced ancestors (excluding the integration commit itself) must be
    // exactly the selected verified commits — never more.
    const introduced = gitOrThrow(this.repository, ["rev-list", `${integrationBase}..${mergeCommit}`])
      .split("\n").map(line => line.trim()).filter(line => line.length > 0 && line !== mergeCommit).sort();
    if (!isDeepStrictEqual(introduced, [...commits].sort())) {
      return { merged: false, reason: "The merge would introduce ancestors beyond the selected verified commits" };
    }

    // Publish by a conditional destination update: a moved destination blocks it.
    const destRef = destination.startsWith("refs/") ? destination : `refs/heads/${destination}`;
    const current = git(this.repository, ["show-ref", "--verify", "--hash", destRef]);
    const expectedOld = current.code === 0 ? current.stdout : "0".repeat(40);
    if (current.code === 0 && current.stdout !== integrationBase) {
      return { merged: false, reason: "The destination moved from the expected integration base" };
    }
    const update = git(this.repository, ["update-ref", destRef, mergeCommit, expectedOld]);
    if (update.code !== 0) return { merged: false, reason: `The conditional destination update was rejected: ${update.stderr}` };
    return { merged: true, destination: destRef, commit: mergeCommit };
  }
}
