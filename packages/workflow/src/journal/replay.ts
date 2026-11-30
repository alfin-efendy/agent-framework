// The strict-prefix replay engine (spec section 6.1) and the local crash-recovery
// decision for a written effect (spec section 7.3, fixture F41). Both are pure
// functions over the validated journal records: they import no git and no runtime,
// so they are deterministic and offline-testable. `sequence.ts` has already proven
// the prefix consistent on read; this engine decides *reuse* and *recovery*.
//
// Replay compares logical positions and resolved input identities in the recorded
// logical dispatch sequence. The first changed position, changed input identity, or
// ineligible cache entry ends reuse for the ENTIRE suffix — including otherwise
// unchanged readers and child calls. A previously committed writer in an
// invalidated suffix blocks dependent work for explicit resolution. Matching
// concurrent results are released in their recorded settlement order.

import type { JournalRecord } from "@afw/schemas";
import { replayBudgetObservations } from "../contracts/budget-authority.ts";
import type { CommitReceipt, PublishedCandidate } from "../contracts/commit-service.ts";

type Tagged = Extract<JournalRecord, { format: "afw-journal/phase-1" }>;
type Row<K> = Extract<Tagged, { kind: K }>;

function isTagged(row: JournalRecord): row is Tagged {
  return "format" in row;
}

/** One current-execution call's resolved identity, compared against the recorded dispatch. */
export interface CurrentCall {
  /** The logical call identity (from `identities.ts`). */
  readonly callIdentity: string;
  /** The reusable input identity (from `input-digest.ts`). */
  readonly inputDigest: string;
  readonly driver: string;
  readonly driverVersion: string;
  /** The worktree base the current execution would cut from. */
  readonly worktreeBase: string;
}

/** A recorded result the current execution may reuse from the cached prefix. */
export interface ReusedCall {
  readonly callIdentity: string;
  readonly opId: string;
  readonly attemptId: string;
  /** The recorded settlement order (the order the result became visible to the script). */
  readonly settlementOrder: number;
  /** Present for a settled success; absent when the recorded op was a writer awaiting reconciliation. */
  readonly value?: unknown;
  /** Whether the recorded op carried a writer assignment. */
  readonly writer: boolean;
}

/** The outcome of planning strict-prefix reuse for a (possibly revised) current execution. */
export interface ReplayPlan {
  /** The reusable settled results, in recorded settlement order. */
  readonly reusable: readonly ReusedCall[];
  /** The first recorded position whose cache entry is ineligible; reuse stops here. */
  readonly firstDivergenceCallIdentity?: string;
  /** Committed writers (publication durable) in the invalidated suffix: dependent work blocks. */
  readonly blockedOps: readonly string[];
  /** The reusable call identities in recorded settlement order. */
  readonly settlementOrder: readonly string[];
}

interface RecordedDispatch {
  readonly dispatch: Row<"dispatch">;
  settle?: Row<"settle">;
  committed: boolean;
}

/** Index the tagged journal by its recorded dispatches, settlements and publications. */
function indexAttempts(records: readonly JournalRecord[]): Map<string, RecordedDispatch> {
  const byCall = new Map<string, RecordedDispatch>();
  const byAttempt = new Map<string, RecordedDispatch>();
  for (const row of records) {
    if (!isTagged(row) || row.kind !== "dispatch") continue;
    const entry: RecordedDispatch = { dispatch: row, committed: false };
    byCall.set(row.callIdentity, entry);
    byAttempt.set(row.attemptId, entry);
  }
  for (const row of records) {
    if (!isTagged(row)) continue;
    if (row.kind === "settle") {
      const entry = byAttempt.get(row.attemptId);
      if (entry) entry.settle = row;
    } else if (row.kind === "publication") {
      const entry = byAttempt.get(row.attemptId);
      if (entry) entry.committed = true;
    }
  }
  return byCall;
}

/** True only for a settlement that produced a cacheable success value. */
function isCacheableSuccess(settle: Row<"settle"> | undefined): boolean {
  return !!settle && "value" in settle && settle.sideEffect !== "pending" && settle.sideEffect !== "denied";
}

/**
 * Plan strict-prefix reuse. Walks the recorded dispatches in admission order and
 * reuses each as long as the current execution presents the same logical position
 * and an identical input identity (driver, version and worktree base included).
 * The first mismatch ends reuse for the whole suffix; committed writers stranded
 * in that suffix are reported as blocked.
 */
export function planReplay(records: readonly JournalRecord[], current: readonly CurrentCall[]): ReplayPlan {
  const indexed = indexAttempts(records);
  const recorded = [...indexed.values()].sort((left, right) => left.dispatch.admissionOrder - right.dispatch.admissionOrder);
  const currentByCall = new Map(current.map(call => [call.callIdentity, call]));

  const reusable: ReusedCall[] = [];
  let firstDivergenceCallIdentity: string | undefined;
  let diverged = false;
  const blockedOps: string[] = [];

  for (const entry of recorded) {
    const { dispatch } = entry;
    if (diverged) {
      if (entry.committed) blockedOps.push(dispatch.opId);
      continue;
    }
    const cur = currentByCall.get(dispatch.callIdentity);
    const eligible = !!cur &&
      cur.inputDigest === dispatch.inputDigest &&
      cur.driver === dispatch.driver &&
      cur.driverVersion === dispatch.driverVersion &&
      cur.worktreeBase === dispatch.worktree.baseCommit &&
      isCacheableSuccess(entry.settle);
    if (!eligible) {
      diverged = true;
      firstDivergenceCallIdentity = dispatch.callIdentity;
      if (entry.committed) blockedOps.push(dispatch.opId);
      continue;
    }
    const settle = entry.settle!;
    reusable.push({
      callIdentity: dispatch.callIdentity,
      opId: dispatch.opId,
      attemptId: dispatch.attemptId,
      settlementOrder: settle.settlementOrder,
      value: (settle as { value: unknown }).value,
      writer: !!dispatch.assignment,
    });
  }

  reusable.sort((left, right) => left.settlementOrder - right.settlementOrder);
  return {
    reusable,
    ...(firstDivergenceCallIdentity !== undefined ? { firstDivergenceCallIdentity } : {}),
    blockedOps,
    settlementOrder: reusable.map(call => call.callIdentity),
  };
}

/** The ordered budget observations recorded in the journal, in their recorded order. */
export function budgetObservationsInOrder(records: readonly JournalRecord[]): readonly Row<"budget-observation">["observation"][] {
  return records.flatMap(row => isTagged(row) && row.kind === "budget-observation" ? [row.observation] : []);
}

/**
 * Feed the recorded budget observations through a fresh ledger to reproduce the
 * accounting state at the end of the cached prefix. Throws on an out-of-order or
 * inconsistent observation stream, exactly as the owner would on append — so a
 * script that branched on `spent()`/`remaining()` reproduces the branch and the
 * live ledger applies only to new work (fixtures F30, F44).
 */
export function replayBudget(records: readonly JournalRecord[]): { spent: number; reserved: number; outstandingSources: readonly string[] } {
  const header = records[0];
  if (!header || header.kind !== "run-open" || !isTagged(header) || !header.budget) {
    throw new Error("The journal has no budget ledger binding to replay");
  }
  return replayBudgetObservations(header.budget.mode, header.budget.total, budgetObservationsInOrder(records));
}

/** The local crash-recovery decision for one writer attempt (spec 7.3, fixture F41). */
export type EffectRecovery =
  | { readonly action: "done"; readonly receipt: CommitReceipt; readonly publication: PublishedCandidate; readonly backendHandle?: Row<"handle-checkpoint">["backendHandle"] }
  | { readonly action: "promote"; readonly receipt: CommitReceipt }
  | { readonly action: "verify"; readonly candidate: Omit<Row<"candidate">, "kind" | "format"> }
  | { readonly action: "block"; readonly reason: string };

/** The attempt binding a recovery decision is made for. */
export interface AttemptBinding {
  readonly runId: string;
  readonly opId: string;
  readonly attemptId: string;
}

/** Options for `recoverWrittenEffect`: the current ref tip (for the unexpected-tip cuts) and the clock. */
export interface RecoveryContext {
  /** Resolve the current tip of the assigned branch; omit for a journal-only decision. */
  readonly refTip?: (branch: string) => string | undefined;
  readonly now?: number;
}

function stripTag<K extends Tagged["kind"]>(row: Row<K>): Omit<Row<K>, "kind" | "format"> {
  const { kind: _kind, format: _format, ...body } = row;
  return body as Omit<Row<K>, "kind" | "format">;
}

/**
 * Decide the required local recovery for a writer attempt from durable state
 * alone (optionally consulting the live ref tip). This is the F41 cut table: no
 * trustworthy candidate blocks; a candidate without a passing receipt must be
 * re-verified; a passing receipt permits one conditional promotion; a durable
 * publication reconciles as done; an unexpected tip, mismatched evidence or
 * unreceipted ref advance blocks with zero merge entries.
 *
 * A failing checker can never produce a `receipt` (the schema forbids a non-pass
 * outcome), a missing publication can never yield `done`, and a candidate that
 * does not match its receipt is caught by `sequence.ts` on read — so none of
 * those states can reach a `done` decision here (fixtures F47, F48, F49).
 */
export function recoverWrittenEffect(
  records: readonly JournalRecord[],
  binding: AttemptBinding,
  context: RecoveryContext = {},
): EffectRecovery {
  const now = context.now ?? Date.now();
  const mine = (row: JournalRecord): row is Tagged =>
    isTagged(row) && "attemptId" in row && (row as { runId: string; opId: string; attemptId: string }).runId === binding.runId &&
    (row as { opId: string }).opId === binding.opId && (row as { attemptId: string }).attemptId === binding.attemptId;

  const dispatch = records.find((row): row is Row<"dispatch"> => mine(row) && row.kind === "dispatch");
  if (!dispatch || !dispatch.assignment) return { action: "block", reason: "the attempt has no durable writer assignment" };
  const assignment = dispatch.assignment;

  const candidate = records.find((row): row is Row<"candidate"> => mine(row) && row.kind === "candidate");
  const receipt = records.find((row): row is Row<"receipt"> => mine(row) && row.kind === "receipt");
  const publication = records.find((row): row is Row<"publication"> => mine(row) && row.kind === "publication");
  const revoked = records.some(row => mine(row) && row.kind === "revocation");
  const handle = records.find((row): row is Row<"handle-checkpoint"> => mine(row) && row.kind === "handle-checkpoint");

  // A durable publication plus its exact passing receipt reconciles as done.
  if (publication && receipt) {
    return {
      action: "done",
      receipt: stripTag(receipt),
      publication: stripTag(publication),
      ...(handle ? { backendHandle: handle.backendHandle } : {}),
    };
  }

  if (revoked && !receipt) return { action: "block", reason: "the attempt was revoked before a passing receipt" };

  const tip = context.refTip?.(assignment.branch);

  if (receipt) {
    // A passing receipt is durable but no publication record exists yet.
    if (now >= dispatch.deadlineAt) return { action: "block", reason: "the operation deadline expired before promotion" };
    if (tip !== undefined && tip !== assignment.expectedBase && tip !== receipt.candidateId) {
      return { action: "block", reason: "the assigned ref advanced to an unexpected tip" };
    }
    return { action: "promote", receipt: stripTag(receipt) };
  }

  if (candidate) {
    if (tip !== undefined && tip !== assignment.expectedBase) {
      return { action: "block", reason: "the assigned ref advanced before a passing receipt" };
    }
    // A candidate without a receipt must be re-verified on the immutable id.
    return { action: "verify", candidate: stripTag(candidate) };
  }

  if (tip !== undefined && tip !== assignment.expectedBase) {
    return { action: "block", reason: "the assigned ref advanced with no trustworthy candidate" };
  }
  return { action: "block", reason: "no trustworthy candidate or payload checkpoint" };
}
