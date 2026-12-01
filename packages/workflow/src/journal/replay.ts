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
//
// The budget cursor is RUN-BOUND (spec 6.4, 6.6). A shared turn journal interleaves
// the observations of sibling runs and children; the cursor for run R yields only the
// observations attributed to R, in R's own recorded order, so another run's read or
// admission can neither satisfy nor displace R's next event, however the runs' timers
// interleaved. R's own history is a sequence of recorded executions: the original one,
// then each resume's live suffix after its cached-to-live transition. The cursor skips
// admissions of superseded ops and follows the path the latest resume took, so an
// unchanged resume after a revision or an approved replacement replays its whole
// prefix. Its admission matcher only MATCHES a recorded decision, reports what it
// skipped, and reports any other request as an explicit miss for the caller.

import type { JournalRecord } from "@afw/schemas";
import { isDeepStrictEqual } from "node:util";
import type { BudgetLedger } from "../budget/ledger.ts";
import { BudgetRefusalError } from "../budget/errors.ts";
import type { AdmissionDecision, AdmissionRequest } from "../contracts/admission.ts";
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

type Observation = Row<"budget-observation">["observation"];

/** How a tape's unbound (legacy) reads are attributed: to its opening run, or to no run. */
export type UnboundReads = "opener" | "none";

/**
 * The run a read observation names, when its producer recorded one. The published
 * observation schema does not yet carry the reading run, so every durable read today
 * is a legacy (unbound) read and `budgetAttribution` decides its run conservatively.
 */
function recordedReader(event: Observation): string | undefined {
  if (event.kind !== "read") return undefined;
  const reader = (event as { readonly runId?: unknown }).runId;
  return typeof reader === "string" && reader.trim() ? reader : undefined;
}

/**
 * Attribute each budget observation to the run that recorded it (spec 6.4, 6.6). A
 * reservation, refusal or release names its run; a worker debit or recovery names the
 * run of its operation. A host-stream reading, a telemetry fault and a cached-to-live
 * transition belong to the whole turn, not to any run. A read belongs to the run it
 * names. A legacy tape names no reading run at all: with `unboundReads: "opener"` its
 * unbound reads are attributed to the tape's opening run only, so they never satisfy a
 * sibling's or a child's read; with `"none"` (a shared tape) they belong to no run.
 * Once any read on the tape names its run, an unbound read is ambiguous and belongs to
 * no run, so it can satisfy nobody's read.
 */
function budgetAttribution(records: readonly JournalRecord[], unboundReads: UnboundReads): (event: Observation) => string | undefined {
  if (unboundReads !== "opener" && unboundReads !== "none") throw new Error("Unknown unbound-read attribution");
  const header = records[0];
  const opener = header?.kind === "run-open" && isTagged(header) ? header.runId : undefined;
  const bindsReads = budgetObservationsInOrder(records).some(event => recordedReader(event) !== undefined);
  const legacyReader = bindsReads || unboundReads === "none" ? undefined : opener;
  return event => {
    switch (event.kind) {
      case "reservation":
      case "admission-refused":
      case "release":
      case "debit":
      case "telemetry-recovered":
        return event.runId;
      case "read":
        return recordedReader(event) ?? legacyReader;
      default:
        return undefined;
    }
  };
}

/**
 * The budget observations attributed to one run, in that run's recorded order (spec
 * 6.4). Another run's reads, admissions, releases and debits are excluded, as are the
 * turn-wide host readings, telemetry faults and cached-to-live transitions, so the
 * sequence is independent of how sibling and child observations interleaved with it.
 */
export function budgetObservationsOf(records: readonly JournalRecord[], runId: string,
  options: { readonly unboundReads?: UnboundReads } = {}): readonly Observation[] {
  if (typeof runId !== "string" || !runId.trim()) throw new Error("Missing budget run identity");
  const attribute = budgetAttribution(records, options.unboundReads ?? "opener");
  return budgetObservationsInOrder(records).flatMap(event => attribute(event) === runId ? [structuredClone(event)] : []);
}

/** W4 supplies one owner across the run tree and the authoritative live turn ledger.
 * Its read decision must reflect the receiver's current grant, including for cached writers. */
export interface BudgetReplayOwner {
  readonly ledger: BudgetLedger;
  readonly generation: string;
  readonly current: readonly CurrentCall[];
  /**
   * The CURRENT op of each call whose worker result the cached prefix reproduces. When
   * the dispatch and settle records live in the SAME journal as the budget observations
   * (the unified tagged journal of the offline tests), this is derived from the
   * strict-prefix plan. The supervisor instead keeps its dispatch/settle records in the
   * (legacy) run journal and the ordered budget observations in a separate tagged budget
   * journal, so it supplies the current op ids it resolved from its own replay cache.
   * Only a reservation of one of these ops can be matched.
   */
  readonly cachedOps?: ReadonlySet<string>;
  /**
   * The bound run's ops that are no longer the current op of their call: an earlier
   * generation after a revision, or a writer an approved replacement superseded. Their
   * recorded reservations and refusals are SKIPPED, never matched and never treated as
   * the end of the cached prefix. An op cannot be both cached and superseded.
   */
  readonly supersededOps?: ReadonlySet<string>;
  /**
   * The run this cursor replays. Defaults to the journal's opening run. Only the
   * observations attributed to this run (see `budgetObservationsOf`) feed the cursor,
   * and only this run's requests are matched; `ownsRun` must also hold for it. The
   * journal's own dispatch, settle and publication records belong to its opening run,
   * so cached results are released only to that run.
   */
  readonly runId?: string;
  /** How unbound (legacy) reads are attributed; defaults to `"opener"`. Use `"none"` on a shared tape. */
  readonly unboundReads?: UnboundReads;
  /**
   * Whether a cached-to-live transition was recorded by this run's own earlier resume.
   * Defaults to: every transition belongs to the opening run, whose cursor is the only
   * one that records them. Each such transition starts a later recorded execution.
   */
  ownsGeneration?(generation: string | undefined): boolean;
  /** Authorizes the journal and the bound run; it may hold a whole run tree or turn. */
  ownsRun(runId: string): boolean;
  authorizeRead(call: Readonly<Omit<ReusedCall, "value">>): boolean;
}

/** One tape entry a match passed over, and why it could not be the bound run's next event. */
export interface BudgetSkip {
  readonly order: number;
  /**
   * `superseded`: the bound run's admission for an op its run journal superseded.
   * `foreign`: another run's read or admission. `unattributed`: an unbound read on a
   * shared tape. `abandoned`: the bound run's entry on an earlier execution path that a
   * later resume left at this point.
   */
  readonly reason: "superseded" | "foreign" | "unattributed" | "abandoned";
}

/**
 * The outcome of matching one admission request against the bound run's recorded
 * executions (spec 6.4). A match returns the RECORDED decision, an admission or a
 * refusal, consumes that logical position and lists every entry it passed over. A miss
 * records nothing, admits nothing and ends the cached prefix: `not-recorded` (no such
 * entry at this position or at the start of any later recorded execution), `ambiguous`
 * (more than one later execution starts with it) or `ended` (an earlier miss or the live
 * handoff already ended the prefix). After a miss the caller admits live, under a
 * distinct operation id, any call whose result it does not reuse.
 */
export type RecordedAdmission =
  | { readonly kind: "match"; readonly decision: AdmissionDecision; readonly order: number; readonly skipped: readonly BudgetSkip[] }
  | { readonly kind: "miss"; readonly reason: "not-recorded" | "ambiguous" | "ended" };

type ScriptVisible = Extract<Observation, { kind: "read" | "admission-refused" | "reservation" }>;
type ReplayEvent = ScriptVisible | { kind: "result"; call: ReusedCall };

/** One entry of the bound run's recorded executions. */
interface WalkEntry {
  readonly event: ReplayEvent;
  /** The shared turn order; absent for a cached result of the unified journal. */
  readonly order?: number;
  /** An admission of an op the run journal superseded: skipped, never matched. */
  readonly superseded: boolean;
}

/** One script-visible tape entry, as the bound run sees it. */
interface TapeEntry {
  readonly order: number;
  readonly owner: "own" | "foreign" | "unattributed";
  readonly superseded: boolean;
}

type Position = { readonly execution: number; readonly index: number };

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
  const runId = owner.runId ?? header.runId;
  if (typeof runId !== "string" || !runId.trim() || !owner.ownsRun(runId)) throw new Error("Run outside replay owner");
  // The tagged journal's attempts (dispatch, settle, publication) belong to its opening run.
  const opener = runId === header.runId;
  const reusable = opener ? planReplay(records, owner.current).reusable : [];
  const unreleasedPublications = new Set(opener ? records.flatMap(row =>
    isTagged(row) && row.kind === "publication" ? [row.attemptId] : []) : []);
  const hits = new Map(reusable.map(call => [call.attemptId, call]));
  const cachedOps = owner.cachedOps ?? new Set(reusable.map(call => call.opId));
  const supersededOps = owner.supersededOps ?? new Set<string>();
  for (const op of supersededOps) if (cachedOps.has(op)) throw new Error("An operation cannot be both cached and superseded");
  const attribute = budgetAttribution(records, owner.unboundReads ?? "opener");
  const ownsGeneration = (generation: string | undefined) => owner.ownsGeneration ? owner.ownsGeneration(generation) : opener;

  // The bound run's recorded executions: the original one, then each resumed
  // execution's live suffix after its own cached-to-live transition. Run-bound: another
  // run's read, reservation or refusal never enters them, so it can neither satisfy nor
  // displace this run's next event. Its debits stay in the ledger exactly once and are
  // reflected only through the values this run actually read.
  const executions: WalkEntry[][] = [[]];
  const tape: TapeEntry[] = [];
  for (const row of records) {
    if (!isTagged(row)) continue;
    if (opener && row.kind === "dispatch" && !hits.has(row.attemptId)) break;
    if (opener && row.kind === "settle") {
      const call = hits.get(row.attemptId);
      if (call) executions.at(-1)!.push({ event: { kind: "result", call: structuredClone(call) }, superseded: false });
    }
    if (row.kind !== "budget-observation") continue;
    const event = row.observation;
    if (event.kind === "cached-to-live") {
      if (ownsGeneration(event.generation)) executions.push([]);
      continue;
    }
    if (event.kind !== "read" && event.kind !== "reservation" && event.kind !== "admission-refused") continue;
    const recorder = attribute(event);
    const superseded = event.kind !== "read" && recorder === runId && supersededOps.has(event.opId);
    tape.push({ order: event.order, owner: recorder === runId ? "own" : recorder === undefined ? "unattributed" : "foreign", superseded });
    if (recorder === runId) executions.at(-1)!.push({ event: structuredClone(event), order: event.order, superseded });
  }

  let at: Position = { execution: 0, index: 0 };
  let lastOrder = -1;
  let live = false;
  // A miss ends the cached prefix: no later request can match, every later read is live.
  let ended = false;
  const skipSuperseded = (execution: number, index: number): number => {
    while (executions[execution]![index]?.superseded) index++;
    return index;
  };
  /**
   * Find the bound run's next event satisfying `matches`: at the current position (past
   * any superseded admissions), or else at the start of exactly one later recorded
   * execution, which is where an earlier resume left the path it replayed.
   */
  function locate(matches: (event: ReplayEvent) => boolean): Position | "not-recorded" | "ambiguous" | "ended" {
    if (live || ended) return "ended";
    const index = skipSuperseded(at.execution, at.index);
    const here = executions[at.execution]![index];
    if (here && matches(here.event)) return { execution: at.execution, index };
    const later: Position[] = [];
    for (let execution = at.execution + 1; execution < executions.length; execution++) {
      const first = skipSuperseded(execution, 0);
      const candidate = executions[execution]![first];
      if (candidate && matches(candidate.event)) later.push({ execution, index: first });
    }
    return later.length === 1 ? later[0]! : later.length > 1 ? "ambiguous" : "not-recorded";
  }
  /** Consume the entry at `found`, reporting every script-visible tape entry passed over. */
  function consume(found: Position): BudgetSkip[] {
    const { order } = executions[found.execution]![found.index]!;
    at = { execution: found.execution, index: found.index + 1 };
    if (order === undefined) return [];
    const skipped = tape.filter(entry => entry.order > lastOrder && entry.order < order).map((entry): BudgetSkip => ({
      order: entry.order,
      reason: entry.owner === "own" ? (entry.superseded ? "superseded" : "abandoned") : entry.owner,
    }));
    lastOrder = order;
    return skipped;
  }
  function handoff(): void {
    if (live) return;
    ended = true;
    if (unreleasedPublications.size) throw new Error("Invalidated published writers require explicit resolution");
    ledger.cachedToLive(owner.generation);
    live = true;
  }
  function read(metric: "spent" | "remaining"): number {
    const found = locate(event => event.kind === "read" && event.metric === metric);
    if (typeof found === "object") {
      const event = executions[found.execution]![found.index]!.event as Extract<ScriptVisible, { kind: "read" }>;
      consume(found);
      if ("fault" in event && event.fault) throw new Error(event.fault);
      return event.value ?? Infinity;
    }
    handoff();
    // A read past the cached prefix is the replayed run's OWN live read: it names the run
    // in its durable observation (the one read rule), so a later replay matches it to
    // exactly this run and never to a sibling or child on the shared tape.
    return ledger[metric](runId);
  }
  /**
   * Match a request against this run's next recorded admission decision: the same run,
   * the same logical position (operation id), the same route and the same requested
   * cap, for a current op (a reservation) or any op this run was refused for. It never
   * consults or writes the ledger, so it can never admit anything.
   */
  function matchAdmission(req: AdmissionRequest): RecordedAdmission {
    if (req.runId !== runId) throw new Error("Run outside replay owner");
    const found = locate(event => {
      if (event.kind !== "reservation" && event.kind !== "admission-refused") return false;
      if (event.kind === "reservation" && !cachedOps.has(event.opId)) return false;
      return event.runId === runId && event.opId === req.opId && event.route === req.route &&
        (event.kind === "reservation" ? event.amount : event.outputTokenCap ?? null) === (req.outputTokenCap ?? null);
    });
    if (typeof found !== "object") {
      ended = true;
      return { kind: "miss", reason: found };
    }
    const event = executions[found.execution]![found.index]!.event as Extract<ScriptVisible, { kind: "reservation" | "admission-refused" }>;
    const skipped = consume(found);
    const decision: AdmissionDecision = event.kind === "reservation"
      ? { admitted: true, reservation: event.amount }
      : { admitted: false, reason: event.reason };
    return { kind: "match", decision, order: event.order, skipped };
  }
  return {
    spent: () => read("spent"),
    remaining: () => read("remaining"),
    matchAdmission,
    /**
     * The compatible match-or-live path: a match returns the recorded reservation or
     * rethrows the recorded refusal; a miss hands off and admits the request LIVE on
     * the ledger. A caller that must not admit from a replay uses `matchAdmission`.
     */
    requireAdmission(req: AdmissionRequest): number | null {
      const recorded = matchAdmission(req);
      if (recorded.kind === "match") {
        if (!recorded.decision.admitted) throw new BudgetRefusalError(recorded.decision.reason);
        return recorded.decision.reservation;
      }
      handoff();
      return ledger.requireAdmission(req);
    },
    releaseResult(attemptId: string): ReusedCall | undefined {
      const found = locate(event => event.kind === "result" && event.call.attemptId === attemptId);
      if (typeof found === "object") {
        const event = executions[found.execution]![found.index]!.event as Extract<ReplayEvent, { kind: "result" }>;
        const { value: _value, ...binding } = event.call;
        if (!owner.authorizeRead(binding)) throw new Error("grant-denied");
        consume(found);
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
