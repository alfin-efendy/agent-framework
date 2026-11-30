// The supervisor-owned commit service and writer verification seams (spec 7.3, 7.4).
//
// Only the supervisor writes shared git objects, refs or configuration; a worker
// writes files in its own checkout only. The durable commit sequence (capture an
// immutable candidate, verify its full diff and payload, CAS-promote the assigned
// ref to the exact verified commit, record publication, then explicit merge) is
// modelled here as the contract the durability core (W2-DUR) implements and the
// supervisor (W4-SUP) drives. PURE TypeScript: these receipt/assignment shapes are
// defined independently and agree with `journal.schema.json` by shape (the wave-1
// gate checks agreement); nothing here imports the generated schema types.

/** A kind of change permitted for a writer's assignment (spec 7.4). */
export type ChangeKind = "add" | "modify" | "delete" | "rename" | "mode" | "symlink";

/** One permitted repository-relative path and the change kinds allowed on it. */
export interface PermittedChange {
  /** Repository-relative path (never absolute, never machine-specific). */
  readonly path: string;
  /** The change kinds permitted on this path. */
  readonly kinds: readonly ChangeKind[];
}

/** The pinned checker identity bound to an operation before dispatch (spec 7.3). */
export interface CheckerIdentity {
  /** The logical checker id. */
  readonly id: string;
  /** The resolved checker revision. */
  readonly revision: number;
  /** The checker material digest (`sha-256:<64 hex>`). */
  readonly digest: string;
}

/**
 * The pre-dispatch binding the supervisor persists and protects from the worker
 * (spec 7.3 step 1). Each writer has a SEPARATE assignment; a worker cannot set
 * its own scope.
 */
export interface OperationAssignment {
  readonly runId: string;
  readonly opId: string;
  readonly attemptId: string;
  /** The assigned branch and the expected tip/base the candidate descends from. */
  readonly branch: string;
  readonly expectedBase: string;
  /** The permitted change set (paths + kinds); an unlisted change denies all. */
  readonly permitted: readonly PermittedChange[];
  /** The pinned checker, resolved before dispatch. */
  readonly checker: CheckerIdentity;
}

/**
 * An immutable, single-parent candidate captured from the final checkout delta
 * against the expected base, retained under a private quarantine reference (spec
 * 7.3 step 2).
 */
export interface CandidateCapture {
  readonly opId: string;
  /** The candidate commit id (full object id). */
  readonly candidateId: string;
  /** The base the candidate's single parent is. */
  readonly base: string;
  /** The digest of the complete base-to-candidate diff (spec 7.4). */
  readonly fullDiffDigest: string;
  /** The validated worker payload digest bound to this operation. */
  readonly payloadDigest: string;
}

/** The verdict of trusted-side verification of a candidate (spec 7.4). */
export type VerificationVerdict =
  /** Scope check and pinned checker both passed; a receipt may issue. */
  | { readonly verdict: "pass"; readonly receipt: CommitReceipt }
  /** The full diff left the permitted scope (an unexpected file denies all). */
  | { readonly verdict: "scope-denied"; readonly unexpectedPaths: readonly string[] }
  /** The pinned checker failed on the candidate; a failed candidate is retained. */
  | { readonly verdict: "checker-failed"; readonly checkerOutcome: string }
  /** The pinned checker was unavailable at resolution (spec 4.3 `playbook`). */
  | { readonly verdict: "unverified"; readonly reason: string };

/**
 * The supervisor's durable receipt binding, fsync'd on a passing verification
 * (spec 7.3 step 3). It is the only evidence that authorizes a ref promotion.
 */
export interface CommitReceipt {
  readonly runId: string;
  readonly opId: string;
  readonly attemptId: string;
  readonly branch: string;
  readonly expectedBase: string;
  /** The exact verified commit id the ref may be promoted to. */
  readonly commit: string;
  /** The full base-to-candidate diff digest that passed the scope check. */
  readonly fullDiffDigest: string;
  /** The pinned checker that passed, with its digest. */
  readonly checker: CheckerIdentity;
  /** The verified worker payload digest. */
  readonly payloadDigest: string;
}

/** The outcome of a CAS ref promotion (spec 7.3 step 4). */
export type PublishOutcome =
  | { readonly published: true; readonly branch: string; readonly commit: string }
  | { readonly published: false; readonly reason: string };

/** An explicit merge of an authorized set of verified commit ids (spec 7.3 step 5). */
export interface MergeRequest {
  /** The integration base the selected diffs apply to. */
  readonly integrationBase: string;
  /** The destination ref the checked merge is published to. */
  readonly destination: string;
  /** The authorized set of published, passing commit ids (never a branch name). */
  readonly commits: readonly string[];
}

/** The outcome of an explicit merge. */
export type MergeOutcome =
  | { readonly merged: true; readonly destination: string; readonly commit: string }
  | { readonly merged: false; readonly reason: string };

/**
 * Trusted-side writer verification (spec 7.4): check the entire base-to-candidate
 * diff against the operation's permitted paths and kinds (both sides of renames,
 * deletions, new files, modes and link types), then run the pinned checker from
 * trusted material against the immutable candidate in a read-only view. Only a
 * passing scope check AND a passing checker issue a receipt.
 */
export interface WriterVerification {
  verify(
    assignment: OperationAssignment,
    candidate: CandidateCapture,
  ): Promise<VerificationVerdict>;
}

/**
 * The supervisor-owned commit service (spec 7.3). The supervisor holds the run
 * lock and drives this durable sequence for every local operation; a worker can
 * neither capture, verify, promote nor merge its own effect.
 */
export interface CommitService {
  /** Step 1: persist and protect the pre-dispatch assignment. */
  bindAssignment(assignment: OperationAssignment): Promise<void>;
  /** Step 2: capture the immutable candidate from the final checkout delta. */
  captureCandidate(opId: string): Promise<CandidateCapture>;
  /** Step 3: verify the candidate (scope + pinned checker) and fsync a receipt on pass. */
  verifyCandidate(
    assignment: OperationAssignment,
    candidate: CandidateCapture,
  ): Promise<VerificationVerdict>;
  /** Step 4: CAS-promote the assigned ref from the expected base to the receipt's commit. */
  publish(receipt: CommitReceipt): Promise<PublishOutcome>;
  /** Step 5: explicit merge of an authorized set of verified commit ids only. */
  merge(request: MergeRequest): Promise<MergeOutcome>;
}
