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
//      assigned branch still points at its base. The WHOLE delta is captured,
//      out-of-scope paths included (an unexpected in-checkout file is captured, not
//      skipped), so the scope decision is made on the exact candidate in step 3.
//   3. verifyCandidate — apply section 7.4 to that exact object; on pass fsync a
//      receipt, on failure fsync a denial. An unexpected file denies the whole
//      candidate as `scope-denied` with its candidate id and violating paths; the
//      candidate stays quarantined and is never promoted. A failing checker cannot
//      produce a receipt (the schema forbids a non-pass outcome).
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
import { isDeepStrictEqual } from "node:util";
import { observeIssuedFence } from "./boundary/os-launcher.ts";
import { grantCanonicalString } from "./permissions/grant.ts";
import { captureTree, expectedMergeTree, gitBytes } from "./candidate-tree.ts";
import { compileAuthorValidator, type JournalRecord } from "@afw/schemas";
import type {
  CandidateCapture, CommitReceipt, CommitService, MergeOutcome, MergeRequest,
  OperationAssignment, PublishOutcome, ValidatedPayload, VerificationVerdict, WriterVerification,
  CaptureOutcome, MergeJournal, WriterCompletion, WriterFenceSource,
} from "./contracts/commit-service.ts";
import { Journal } from "./journal/journal.ts";
import { assignedRefTip, fullDiffDigestOf, noChangeEvidenceDigest } from "./journal/verified-object.ts";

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
  return "refs/afw/quarantine/" + digest([assignment.runId, assignment.opId, assignment.attemptId]).slice(8);
}

/** Retention is repairable from a durable checkpoint. Both Git ref conditions are one transaction. */
function retainCheckpoint(repository: string, assignment: OperationAssignment, candidateId: string): void {
  const ref = quarantineRef(assignment);
  const existing = git(repository, ["show-ref", "--verify", "--hash", ref]);
  if (existing.code === 0) {
    if (existing.stdout !== candidateId) throw new Error("Quarantine ref differs from durable checkpoint");
    return;
  }
  const assigned = "refs/heads/" + assignment.branch;
  gitOrThrow(repository, ["check-ref-format", assigned]);
  const command = "verify " + assigned + " " + assignment.expectedBase + "\ncreate " + ref + " " + candidateId + "\n";
  gitBytes(repository, ["update-ref", "--stdin"], process.env, Buffer.from(command));
}

type AttemptRow = Extract<JournalRecord, { attemptId: string; format: string; runId: string }>;
function attemptRows(rows: readonly JournalRecord[], a: OperationAssignment): AttemptRow[] {
  return rows.filter((row): row is AttemptRow => "format" in row && "attemptId" in row &&
    "runId" in row && "opId" in row && row.runId === a.runId && row.opId === a.opId && row.attemptId === a.attemptId);
}
function body<T extends { kind: string; format: string }>({ kind: _kind, format: _format, ...evidence }: T) {
  return evidence;
}

/**
 * A writer completion with the transport-observed model the tagged settlement records.
 * (The contract's `WriterCompletion` does not carry it yet; an operator's own commit
 * service simply ignores it.)
 */
export interface ObservedWriterCompletion extends WriterCompletion {
  readonly observedModel?: string;
}

/**
 * The concrete supervisor-owned commit service. Over one writer's tagged commit journal it
 * runs every stage; over the contract's locked read-only `MergeJournal` (the selected
 * writers' journals, review N2) it runs ONLY the explicit merge — any capture,
 * verification or publication through a merge view is refused, never cast through.
 */
export class SupervisorCommitService implements CommitService {
  constructor(
    private readonly journal: Journal | MergeJournal,
    private readonly repository: string,
    private readonly verification: WriterVerification,
    private readonly launcher?: WriterFenceSource,
  ) {}

  /** The writer's own commit journal; a merge view never captures, verifies or publishes. */
  private writable(): Journal {
    if (!(this.journal instanceof Journal)) throw new Error("A merge journal view can only merge");
    return this.journal;
  }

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

  async captureCandidate(request: OperationAssignment, payload: ValidatedPayload, completion: ObservedWriterCompletion = {}): Promise<CaptureOutcome> {
    return this.writable().withOwner(async journal => {
      const rows = journal.readAll();
      const mine = attemptRows(rows, request);
      const dispatch = mine.find(row => row.kind === "dispatch");
      const assignment = dispatch?.assignment;
      if (!dispatch || !assignment || !isDeepStrictEqual(assignment, request)) throw new Error("The durable assignment differs");
      const binding = { format: FORMAT, runId: assignment.runId, opId: assignment.opId, attemptId: assignment.attemptId };
      const settled = mine.find(row => row.kind === "settle");
      if (settled?.sideEffect === "none") return { state: "unchanged" };
      if (settled?.failure) return { state: "denied", reason: settled.failure.code };
      if (mine.some(row => row.kind === "revocation" || row.kind === "verification-denied")) throw new Error("The attempt is closed");
      const existing = mine.find(row => row.kind === "candidate");
      if (existing) {
        retainCheckpoint(this.repository, assignment, existing.candidateId);
        return body(existing);
      }
      if (Date.now() >= dispatch.deadlineAt) throw new Error("The capture deadline expired");
      const refAtBase = () => {
        if (assignedRefTip(this.repository, assignment.branch) !== assignment.expectedBase) throw new Error("Assigned ref differs from its base");
      };
      refAtBase();
      if (digest(payload.value) !== payload.digest) throw new Error("The validated payload digest differs from its value");
      const value = journal.projectEvidence(payload.value);
      const admitted = { ...payload, value, digest: digest(value) };
      const valid = dispatch.outputSource === "text" ? typeof value === "string" : compileAuthorValidator(dispatch.options.schema)(value);
      if (!valid) throw new Error("Payload fails its admitted output contract");
      const previousFence = mine.find(row => row.kind === "writer-fenced");
      const witness = await observeIssuedFence(this.launcher, structuredClone(assignment), dispatch.worktree.path,
        grantCanonicalString(dispatch.resolvedGrant));
      if (!witness || witness.runId !== assignment.runId || witness.opId !== assignment.opId ||
          witness.attemptId !== assignment.attemptId || !/^sha-256:[0-9a-f]{64}$/.test(witness.evidenceDigest) ||
          (witness.observation !== "terminated" && witness.observation !== "fenced") ||
          (previousFence && (previousFence.evidenceDigest !== witness.evidenceDigest || previousFence.observation !== witness.observation))) {
        return { state: "pending" };
      }
      if (!previousFence) journal.append({ ...binding, kind: "writer-fenced", observation: witness.observation, evidenceDigest: witness.evidenceDigest });
      refAtBase();
      const ref = quarantineRef(assignment);
      if (git(this.repository, ["show-ref", "--verify", "--hash", ref]).code === 0) {
        throw new Error("Quarantine ref has no durable payload checkpoint");
      }
      // Capture the ENTIRE fenced delta (spec 7.3 step 2), out-of-scope paths included:
      // an unexpected in-checkout file becomes part of the one immutable candidate, and
      // step 3 denies that whole candidate as `scope-denied` on its full diff, recording
      // the candidate id and the violating paths (spec 7.4, F48). Only content that can
      // never be a candidate (a nested `.git`, a special file, credential-bearing bytes)
      // is still refused before any candidate exists.
      const treeResult = captureTree(this.repository, dispatch.worktree.path, assignment, journal, true);
      // The transport-observed model rides on the tagged settlement (the contract's
      // optional `observedModel`), so a peer writer's cross-model decision has its
      // observed identity in the journal itself, not only in the decision record.
      const observedModel = typeof completion.observedModel === "string" && /\S/.test(completion.observedModel)
        ? { observedModel: completion.observedModel } : {};
      const settlement = { ...binding, kind: "settle", outputSource: dispatch.outputSource,
        settlementOrder: rows.filter(row => row.kind === "settle").length, usage: completion.usage ?? {}, ...observedModel };
      if ("reason" in treeResult) {
        const code = treeResult.reason;
        journal.append({ ...settlement, sideEffect: "denied", failure: { code, message: "Checkout capture refused",
          remediation: "Review the checkout and the approved assignment", retriable: false } });
        return { state: "denied", reason: code };
      }
      const { tree } = treeResult;
      const base = assignment.expectedBase;
      if (tree === gitOrThrow(this.repository, ["rev-parse", base + "^{tree}"])) {
        const evidenceDigest = noChangeEvidenceDigest(this.repository, assignment, tree);
        if (!mine.some(row => row.kind === "effect-disposition" && row.effect === "none" && row.evidenceDigest === evidenceDigest)) {
          journal.append({ ...binding, kind: "effect-disposition", effect: "none", evidenceDigest });
        }
        journal.append({ ...settlement, sideEffect: "none", value,
          ...(completion.nativeSessionId ? { nativeSessionId: completion.nativeSessionId } : {}),
          ...(completion.resultToolReceipt ? { resultToolReceipt: completion.resultToolReceipt } : {}) });
        return { state: "unchanged" };
      }
      const candidateId = gitOrThrow(this.repository, ["commit-tree", tree, "-p", base, "-m", "afw candidate"], committerEnv());
      refAtBase();
      const candidate = { runId: assignment.runId, opId: assignment.opId, attemptId: assignment.attemptId,
        candidateId, tree, expectedBase: base, fullDiffDigest: fullDiffDigestOf(this.repository, base, candidateId), payload: admitted };
      journal.append({ ...binding, kind: "candidate", ...candidate });
      retainCheckpoint(this.repository, assignment, candidateId);
      return candidate;
    });
  }

  async verifyCandidate(assignment: OperationAssignment, candidate: CandidateCapture): Promise<VerificationVerdict> {
    const checkpoint = (journal: Journal) => {
      const mine = attemptRows(journal.readAll(), assignment);
      if (!isDeepStrictEqual(mine.find(r => r.kind === "dispatch")?.assignment, assignment)) throw new Error("The durable assignment differs");
      const captured = mine.find(row => row.kind === "candidate");
      if (!captured || captured.candidateId !== candidate.candidateId) throw new Error("Missing exact candidate checkpoint");
      if (mine.some(row => row.kind === "revocation")) throw new Error("Attempt was revoked");
      const denial = mine.find(row => row.kind === "verification-denied");
      if (denial) return { recorded: { verdict: denial.outcome, denial: body(denial) } as VerificationVerdict };
      const receipt = mine.find(row => row.kind === "receipt");
      if (receipt) return { recorded: { verdict: "pass", receipt: body(receipt) } as VerificationVerdict };
      if (Date.now() >= assignment.deadlineAt || assignedRefTip(this.repository, assignment.branch) !== assignment.expectedBase) {
        throw new Error("Verification requires a live assignment at its base");
      }
      retainCheckpoint(this.repository, assignment, captured.candidateId);
      return { captured: body(captured) };
    };
    const own = this.writable();
    const initial = await own.withOwner(async journal => checkpoint(journal));
    if (initial.recorded) return initial.recorded;
    const verdict = await this.verification.verify(assignment, initial.captured, own);
    return own.withOwner(async journal => {
      // The checker reads an immutable candidate without holding the close lock.
      // Its result can become durable only if this attempt still owns the ref.
      const current = checkpoint(journal);
      if (current.recorded) return current.recorded;
      if (verdict.verdict === "pass") {
        const evidence = journal.projectEvidence(verdict.receipt.checkerOutcome.evidence);
        const receipt = { ...verdict.receipt, checkerOutcome: { ...verdict.receipt.checkerOutcome, evidence, evidenceDigest: digest(evidence) } };
        journal.append({ kind: "receipt", format: FORMAT, ...receipt });
        return { verdict: "pass", receipt };
      }
      const evidence = journal.projectEvidence(verdict.denial.evidence);
      const failed = { ...verdict.denial, evidence, evidenceDigest: digest(evidence) };
      journal.append({ kind: "verification-denied", format: FORMAT, ...failed });
      return { verdict: verdict.verdict, denial: failed };
    });
  }

  /** Step 4: CAS-promote the assigned ref to the receipt's exact commit id, then fsync the publication. */
  async publish(receipt: CommitReceipt): Promise<PublishOutcome> {
    return this.writable().publish(receipt);
  }

  /** Step 5: an explicit merge of an authorized set of published, passing commit ids only. */
  async merge(request: MergeRequest): Promise<MergeOutcome> {
    try {
      return await this.journal.withOwner(async (journal: { readAll(): readonly JournalRecord[] }) => this.mergeChecked(request, journal.readAll()));
    } catch (error) {
      const reason = error instanceof Error ? error.message : "The checked merge could not complete";
      // A tree that differs from the checked diffs applied to the base is an extra
      // change; overlapping approved changes conflict; anything else stays unverified.
      const code = /differs from the approved changes/.test(reason) ? "merge-extra-change"
        : /overlap/.test(reason) ? "merge-conflict" : "merge-unverified";
      return { merged: false, reason, code };
    }
  }

  private mergeChecked(request: MergeRequest, rows: readonly JournalRecord[]): MergeOutcome {
    const { integrationBase, destination, commits } = request;
    const unverified = (reason: string): MergeOutcome => ({ merged: false, reason, code: "merge-unverified" });
    if (commits.length === 0) return unverified("No verified commit ids were selected for the merge");
    const unique = new Set(commits);
    if (unique.size !== commits.length) return unverified("The selected commit set has duplicates");

    // Recheck each selected commit's receipt, base and publication record.
    for (const commit of commits) {
      const receipt = rows.find((row): row is Extract<JournalRecord, { kind: "receipt"; format: "afw-journal/phase-1" }> =>
        row.kind === "receipt" && "format" in row && row.candidateId === commit);
      const publication = rows.find((row): row is Extract<JournalRecord, { kind: "publication"; format: "afw-journal/phase-1" }> =>
        row.kind === "publication" && "format" in row && row.candidateId === commit);
      if (!receipt) return unverified(`No passing receipt for commit ${commit}`);
      if (!publication) return unverified(`No durable publication for commit ${commit}`);
      // Verified-set membership is re-established UNDER the merge lock (review N2): the
      // assigned ref must still equal the published commit, so a ref moved after the
      // selection was taken can never be merged.
      if (assignedRefTip(this.repository, publication.branch) !== commit) {
        return unverified(`The assigned ref of commit ${commit} no longer equals its publication`);
      }
      if (receipt.expectedBase !== integrationBase) return unverified(`Commit ${commit} was verified against a different base`);
      // The immutable object must still match its receipt (single parent + full diff).
      const identity = git(this.repository, ["show", "-s", "--format=%T %P", commit, "--"]);
      if (identity.code !== 0 || identity.stdout !== `${receipt.tree} ${integrationBase}`) {
        return unverified(`Commit ${commit} is not a single-parent child of the integration base`);
      }
      if (fullDiffDigestOf(this.repository, integrationBase, commit) !== receipt.fullDiffDigest) {
        return unverified(`Commit ${commit} no longer matches its verified diff`);
      }
    }

    // Accumulate the checked diffs onto the integration base with real 3-way merges;
    // any overlap or additional change is a conflict that blocks the merge.
    const header = rows[0];
    if (!header || !("runId" in header)) throw new Error("Missing merge run");
    const expectedTree = expectedMergeTree(this.repository, integrationBase, commits, header.runId);
    const env = committerEnv();
    let accumulator = integrationBase;
    for (const commit of commits) {
      const merge = git(this.repository, ["merge-tree", "--write-tree", `--merge-base=${integrationBase}`, accumulator, commit]);
      if (merge.code !== 0) return { merged: false, reason: `Commit ${commit} conflicts with the accumulated merge`, code: "merge-conflict" };
      const mergedTree = merge.stdout.split("\n")[0]!.trim();
      accumulator = gitOrThrow(this.repository, ["commit-tree", mergedTree, "-p", accumulator, "-m", "afw merge step"], env);
    }
    const mergedTree = gitOrThrow(this.repository, ["rev-parse", `${accumulator}^{tree}`]);

    if (mergedTree !== expectedTree) throw new Error("Merge tree differs from the approved changes");

    // The merge commit's parents are the integration base and exactly the selected commits.
    const parents = ["-p", integrationBase, ...commits.flatMap(commit => ["-p", commit])];
    const mergeCommit = gitOrThrow(this.repository, ["commit-tree", mergedTree, ...parents, "-m", "afw verified merge"], env);

    // Newly introduced ancestors (excluding the integration commit itself) must be
    // exactly the selected verified commits — never more.
    const introduced = gitOrThrow(this.repository, ["rev-list", `${integrationBase}..${mergeCommit}`])
      .split("\n").map(line => line.trim()).filter(line => line.length > 0 && line !== mergeCommit).sort();
    if (!isDeepStrictEqual(introduced, [...commits].sort())) {
      return { merged: false, reason: "The merge would introduce ancestors beyond the selected verified commits", code: "merge-extra-change" };
    }

    // Publish by a conditional destination update: a moved destination blocks it.
    const destRef = destination.startsWith("refs/") ? destination : `refs/heads/${destination}`;
    const current = git(this.repository, ["show-ref", "--verify", "--hash", destRef]);
    const expectedOld = current.code === 0 ? current.stdout : "0".repeat(40);
    if (current.code === 0 && current.stdout !== integrationBase) {
      return { merged: false, reason: "The destination moved from the expected integration base", code: "merge-destination-moved" };
    }
    const update = git(this.repository, ["update-ref", destRef, mergeCommit, expectedOld]);
    if (update.code !== 0) {
      return { merged: false, reason: `The conditional destination update was rejected: ${update.stderr}`, code: "merge-destination-moved" };
    }
    return { merged: true, destination: destRef, commit: mergeCommit };
  }
}

/**
 * A view over the commit journals of the SELECTED writer operations of one run, for the
 * explicit merge (spec 7.3 step 5). Each writer op keeps its own tagged commit journal;
 * the merge checks every selected commit's receipt and publication across them, so
 * `withOwner` takes EVERY selected journal's run lock (in a fixed path order) for the
 * whole check-and-publish, and `readAll` returns their verified rows (the first
 * journal's header first). It is read-only: any write through it is refused.
 */
export class MergeJournalView implements MergeJournal {
  readonly path: string;
  constructor(private readonly journals: readonly Journal[]) {
    if (journals.length === 0) throw new Error("A merge view needs at least one commit journal");
    this.path = journals[0]!.path;
  }

  readAll(): JournalRecord[] {
    return this.journals.flatMap(journal => journal.readAll());
  }

  async withOwner<T>(work: (owned: MergeJournal) => Promise<T>): Promise<T> {
    const ordered = [...this.journals].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    const first = this.journals[0]!;
    const step = async (index: number, owned: Map<Journal, Journal>): Promise<T> => {
      if (index === ordered.length) {
        // Keep the original header first so the merge binds the same run.
        if (owned.get(first) === undefined) throw new Error("Missing the merge view header journal");
        return work(new MergeJournalView(this.journals.map(journal => owned.get(journal)!)));
      }
      const journal = ordered[index]!;
      return journal.withOwner(async scoped => step(index + 1, new Map(owned).set(journal, scoped)));
    };
    return step(0, new Map());
  }
}
