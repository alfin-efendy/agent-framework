import type { Journal } from "../journal/journal.ts";
import type { IpcMergeRefusalCode, JournalRecord } from "@afw/schemas";

type Tagged<K extends JournalRecord["kind"]> = Extract<JournalRecord, { kind: K; format: "afw-journal/phase-1" }>;
type Fields<K extends JournalRecord["kind"]> = Omit<Tagged<K>, "kind" | "format">;

/** The durable journal defines the exact inputs and outputs of each service stage. */
export type OperationAssignment = Readonly<NonNullable<Tagged<"dispatch">["assignment"]>>;
export type ReadOnlyLaunchAssignmentInput = Omit<OperationAssignment, "checker" | "permitted">;

/** A dispatch-only assignment with no writable scope and no publishable checker. */
export function readOnlyLaunchAssignment(input: ReadOnlyLaunchAssignmentInput): OperationAssignment {
  return Object.freeze({
    ...input,
    permitted: [],
    checker: { id: "read-only-operation", revision: 1, digest: "sha-256:" + "0".repeat(64) },
  });
}

/** The locked, read-only view an explicit merge needs from the selected writer journals. */
export interface MergeJournal {
  readonly path: string;
  readAll(): readonly JournalRecord[];
  withOwner<T>(work: (owned: MergeJournal) => Promise<T>): Promise<T>;
}
export type PermittedChange = OperationAssignment["permitted"][number];
export type ChangeKind = PermittedChange["kinds"][number];
export type CheckerIdentity = OperationAssignment["checker"];
export type CandidateCapture = Readonly<Fields<"candidate">>;
export interface WriterFenceWitness {
  readonly runId: string;
  readonly opId: string;
  readonly attemptId: string;
  readonly observation: "terminated" | "fenced";
  readonly evidenceDigest: string;
}

export interface FenceBinding {
  readonly assignment: OperationAssignment;
  readonly checkout: string;
  readonly grantCanonical: string;
  readonly jobObject: string;
  readonly challenge: string;
}
export interface IssuedFenceWitness extends WriterFenceWitness {
  readonly bindingDigest: string;
}

/** Implemented by the trusted launcher in Wave 3. Missing observations keep capture pending. */
export interface WriterFenceSource {
  observe(assignment: OperationAssignment): WriterFenceWitness | undefined | Promise<WriterFenceWitness | undefined>;
}

export interface WriterCompletion {
  readonly reportedEffect?: "written" | "none";
  readonly usage?: Record<string, unknown>;
  readonly nativeSessionId?: string;
  readonly observedModel?: NonNullable<Tagged<"settle">["observedModel"]>;
  readonly resultToolReceipt?: Extract<Tagged<"settle">, { outputSource: "result-tool"; value: unknown }>["resultToolReceipt"];
}

export type CaptureOutcome = CandidateCapture | { readonly state: "pending" | "unchanged" } |
  { readonly state: "denied"; readonly reason: string };

export type ValidatedPayload = CandidateCapture["payload"];
export type CommitReceipt = Readonly<Fields<"receipt">>;
export type CheckerEvidence = CommitReceipt["checkerOutcome"];
export type PublishedCandidate = Readonly<Fields<"publication">>;

export type VerificationVerdict =
  | { readonly verdict: "pass"; readonly receipt: CommitReceipt }
  | { readonly verdict: "scope-denied" | "checker-failed" | "unverified"; readonly denial: Fields<"verification-denied"> };

/** The outcome of a CAS ref promotion (spec 7.3 step 4). */
export type PublishOutcome =
  | { readonly published: true; readonly publication: PublishedCandidate }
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

/**
 * The typed refusal of an explicit merge (the IPC `merge` refusal codes, spec 7.3
 * step 5): an unverified selection, a moved destination, an extra change, a conflict,
 * or insufficient receiver-derived authority.
 */
export type MergeRefusalCode = IpcMergeRefusalCode;

/**
 * The outcome of an explicit merge. A refusal MAY carry its typed `code` (optional so
 * existing producers stay valid); a refusal without one is reported as
 * `merge-unverified` at the IPC surface, never as a merge.
 */
export type MergeOutcome =
  | { readonly merged: true; readonly destination: string; readonly commit: string }
  | { readonly merged: false; readonly reason: string; readonly code?: MergeRefusalCode };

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
    checkpoint: Journal,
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
  captureCandidate(assignment: OperationAssignment, payload: ValidatedPayload, completion?: WriterCompletion): Promise<CaptureOutcome>;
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
