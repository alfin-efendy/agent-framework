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
import { isDeepStrictEqual } from "node:util";
import type { BudgetLedger } from "../budget/ledger.ts";
import { BudgetRefusalError } from "../budget/errors.ts";
import type { AdmissionRequest } from "../contracts/admission.ts";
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
  /** All affected publications, including retries of the same logical operation. */
  readonly blockedPublications: readonly PublishedCandidate[];
  /** The reusable call identities in recorded settlement order. */
  readonly settlementOrder: readonly string[];
}

interface RecordedDispatch {
  readonly dispatch: Row<"dispatch">;
  settle?: Row<"settle">;
  publication?: PublishedCandidate;
}

/** Index the tagged journal by its recorded dispatches, settlements and publications. */
function indexAttempts(records: readonly JournalRecord[]): Map<string, RecordedDispatch> {
  const byAttempt = new Map<string, RecordedDispatch>();
  for (const row of records) {
    if (!isTagged(row) || row.kind !== "dispatch") continue;
    const entry: RecordedDispatch = { dispatch: row };
    byAttempt.set(row.attemptId, entry);
  }
  for (const row of records) {
    if (!isTagged(row)) continue;
    if (row.kind === "settle") {
      const entry = byAttempt.get(row.attemptId);
      if (entry) entry.settle = row;
    } else if (row.kind === "publication") {
      const entry = byAttempt.get(row.attemptId);
      if (entry) entry.publication = stripTag(row);
    }
  }
  return byAttempt;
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
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  for (const { dispatch } of recorded) {
    if (seen.has(dispatch.callIdentity)) ambiguous.add(dispatch.callIdentity);
    seen.add(dispatch.callIdentity);
  }

  const reusable: ReusedCall[] = [];
  let firstDivergenceCallIdentity: string | undefined;
  let diverged = false;
  const blockedPublications: PublishedCandidate[] = [];

  for (const [index, entry] of recorded.entries()) {
    const { dispatch } = entry;
    if (diverged) {
      if (entry.publication) blockedPublications.push(entry.publication);
      continue;
    }
    const cur = current[index];
    const eligible = !!cur && cur.callIdentity === dispatch.callIdentity && !ambiguous.has(cur.callIdentity) &&
      cur.inputDigest === dispatch.inputDigest &&
      cur.driver === dispatch.driver &&
      cur.driverVersion === dispatch.driverVersion &&
      cur.worktreeBase === dispatch.worktree.baseCommit &&
      isCacheableSuccess(entry.settle);
    if (!eligible) {
      diverged = true;
      firstDivergenceCallIdentity = dispatch.callIdentity;
      if (entry.publication) blockedPublications.push(entry.publication);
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

  if (!diverged && current.length > recorded.length) firstDivergenceCallIdentity = current[recorded.length]?.callIdentity;
  reusable.sort((left, right) => left.settlementOrder - right.settlementOrder);
  return {
    reusable,
    ...(firstDivergenceCallIdentity !== undefined ? { firstDivergenceCallIdentity } : {}),
    blockedOps: blockedPublications.map(entry => entry.opId),
    blockedPublications,
    settlementOrder: reusable.map(call => call.callIdentity),
  };
}

/** The ordered budget observations recorded in the journal, in their recorded order. */
export function budgetObservationsInOrder(records: readonly JournalRecord[]): readonly Row<"budget-observation">["observation"][] {
  return records.flatMap(row => isTagged(row) && row.kind === "budget-observation" ? [row.observation] : []);
}

/** W4 supplies one owner across the run tree and the authoritative live turn ledger.
 * Its read decision must reflect the receiver's current grant, including for cached writers. */
export interface BudgetReplayOwner {
  readonly ledger: BudgetLedger;
  readonly generation: string;
  readonly current: readonly CurrentCall[];
  /**
   * The ops whose worker results the cached prefix reproduces. When the dispatch and
   * settle records live in the SAME journal as the budget observations (the unified
   * tagged journal of the offline tests), this is derived from the strict-prefix plan.
   * The supervisor instead keeps its dispatch/settle records in the (legacy) run
   * journal and the ordered budget observations in a separate tagged budget journal,
   * so it supplies the cached op ids it resolved from its own replay cache; the budget
   * cursor then reproduces each recorded reservation and read of a cached op in order
   * and hands off to the live ledger at the first op past that cached prefix.
   */
  readonly cachedOps?: ReadonlySet<string>;
  ownsRun(runId: string): boolean;
  authorizeRead(call: Readonly<Omit<ReusedCall, "value">>): boolean;
}

type Observation = Row<"budget-observation">["observation"];
type ReplayEvent = Extract<Observation, { kind: "read" | "admission-refused" | "reservation" }>
  | { kind: "result"; call: ReusedCall };

export function replayBudget(records: readonly JournalRecord[], owner: BudgetReplayOwner) {
  const header = records[0];
  if (!header || header.kind !== "run-open" || !isTagged(header) || !header.budget) {
    throw new Error("The journal has no budget ledger binding to replay");
  }
  const { mode, identity, total } = header.budget;
  const observations = budgetObservationsInOrder(records);
  replayBudgetObservations(mode, total, observations);
  const ledger = owner.ledger;
  if (!owner.generation?.trim() || !owner.ownsRun(header.runId) || ledger.identity !== identity || ledger.mode !== mode ||
      ledger.total !== total || !isDeepStrictEqual(ledger.observations().slice(0, observations.length), observations)) {
    throw new Error("Replay requires the authoritative ledger containing this journal prefix");
  }
  const plan = planReplay(records, owner.current);
  const unreleasedPublications = new Set(records.flatMap(row =>
    isTagged(row) && row.kind === "publication" ? [row.attemptId] : []));
  const hits = new Map(plan.reusable.map(call => [call.attemptId, call]));
  const cachedOps = owner.cachedOps ?? new Set(plan.reusable.map(call => call.opId));
  const events: ReplayEvent[] = [];
  for (const row of records) {
    if (!isTagged(row)) continue;
    if (row.kind === "dispatch" && !hits.has(row.attemptId)) break;
    if (row.kind === "settle") {
      const call = hits.get(row.attemptId);
      if (call) events.push({ kind: "result", call: structuredClone(call) });
    }
    if (row.kind !== "budget-observation") continue;
    const event = row.observation;
    if (event.kind === "reservation" && owner.ownsRun(event.runId) && !cachedOps.has(event.opId)) break;
    if (event.kind === "read" || ((event.kind === "admission-refused" || event.kind === "reservation") && owner.ownsRun(event.runId))) {
      events.push(structuredClone(event));
    }
  }
  let cursor = 0;
  let live = false;
  function handoff(): void {
    if (live) return;
    cursor = events.length;
    if (unreleasedPublications.size) throw new Error("Invalidated published writers require explicit resolution");
    ledger.cachedToLive(owner.generation);
    live = true;
  }
  function read(metric: "spent" | "remaining"): number {
    const event = events[cursor];
    if (event?.kind === "read" && event.metric === metric) {
      cursor++;
      if ("fault" in event && event.fault) throw new Error(event.fault);
      return event.value ?? Infinity;
    }
    handoff();
    return ledger[metric]();
  }
  return {
    spent: () => read("spent"),
    remaining: () => read("remaining"),
    requireAdmission(req: AdmissionRequest): number | null {
      if (!owner.ownsRun(req.runId)) throw new Error("Run outside replay owner");
      const event = events[cursor];
      if (event && (event.kind === "reservation" || event.kind === "admission-refused") &&
          event.runId === req.runId && event.opId === req.opId && event.route === req.route &&
          (event.kind === "reservation" ? event.amount : event.outputTokenCap ?? null) === (req.outputTokenCap ?? null)) {
        cursor++;
        if (event.kind === "admission-refused") throw new BudgetRefusalError(event.reason);
        return event.amount;
      }
      handoff();
      return ledger.requireAdmission(req);
    },
    releaseResult(attemptId: string): ReusedCall | undefined {
      const event = events[cursor];
      if (event?.kind === "result" && event.call.attemptId === attemptId) {
        const { value: _value, ...binding } = event.call;
        if (!owner.authorizeRead(binding)) throw new Error("grant-denied");
        cursor++;
        unreleasedPublications.delete(attemptId);
        return structuredClone(event.call);
      }
      handoff();
      return undefined;
    },
    handoff,
  };
}

/** The local crash-recovery decision for one writer attempt (spec 7.3, fixture F41). */
export type EffectRecovery =
  | { readonly action: "done"; readonly receipt: CommitReceipt; readonly publication: PublishedCandidate; readonly backendHandle?: Row<"handle-checkpoint">["backendHandle"] }
  | { readonly action: "promote"; readonly receipt: CommitReceipt }
  | { readonly action: "record-publication"; readonly receipt: CommitReceipt }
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

  if (revoked) return { action: "block", reason: "the writer attempt was revoked" };
  const denial = records.find((row): row is Row<"verification-denied"> => mine(row) && row.kind === "verification-denied");
  if (denial) return { action: "block", reason: denial.outcome };

  const tip = context.refTip?.(assignment.branch);

  if (receipt) {
    if (tip === receipt.candidateId) return { action: "record-publication", receipt: stripTag(receipt) };
    if (context.refTip && tip === undefined) return { action: "block", reason: "the assigned ref is missing" };
    // A passing receipt is durable but no publication record exists yet.
    if (now >= dispatch.deadlineAt) return { action: "block", reason: "the operation deadline expired before promotion" };
    if (tip !== undefined && tip !== assignment.expectedBase && tip !== receipt.candidateId) {
      return { action: "block", reason: "the assigned ref advanced to an unexpected tip" };
    }
    return { action: "promote", receipt: stripTag(receipt) };
  }

  if (candidate) {
    if (now >= dispatch.deadlineAt) return { action: "block", reason: "the operation deadline expired before verification" };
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
