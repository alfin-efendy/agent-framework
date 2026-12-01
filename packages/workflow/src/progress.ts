// The portable progress contract (spec section 9.8, non-blocking item 15.5).
//
// The runtime renders progress; harnesses relay it verbatim so no model composes
// status text. Phase 0 ships a `progress.schema.json`-shaped status card
// (entrypoint, run id, one line per task with harness/model/effort/elapsed/state/
// current action, stages remaining, budget `null` in standalone, active
// worktrees, blocked count), rendered by the supervisor and retrievable only
// through `afw status` authenticated by the run capability. The `currentAction`
// uses the closed action vocabulary of `docs/house-style.md` — no tool or product
// names.

import { validate, formatErrors } from "@afw/schemas";
import type { Approval, Budget, ProgressCard } from "@afw/schemas";

export type { ProgressCard };

/** The closed action vocabulary (house style). */
export type ProgressAction =
  | "read file"
  | "edit file"
  | "search content"
  | "run command"
  | "delegate"
  | "ask the user";

/** One task line on the progress card. */
export interface ProgressTaskInput {
  readonly harness: string;
  readonly model: string;
  readonly effort: string;
  readonly elapsedMs: number;
  readonly state: string;
  /** The named phase of the active call, when the call declared one (`task.phase`). */
  readonly phase?: string;
  readonly currentAction: ProgressAction;
}

/** The inputs the supervisor renders a progress card from. */
export interface ProgressInput {
  readonly runId: string;
  readonly entrypoint: string;
  readonly tasks: readonly ProgressTaskInput[];
  readonly stagesRemaining: number;
  /** Budget is `null` in a standalone run. */
  readonly budget: Record<string, unknown> | null;
  readonly worktrees: readonly string[];
  readonly blockedCount: number;
  readonly plan?: ProgressCard["plan"];
  readonly pendingItem?: ProgressCard["pendingItem"];
  readonly standaloneLedger?: ProgressCard["standaloneLedger"];
}

/**
 * Render a progress card and validate it against `progress.schema.json`. The
 * supervisor calls this; a malformed card is rejected here rather than returned
 * to a caller.
 */
export function renderProgressCard(input: ProgressInput): ProgressCard {
  const ledger = input.standaloneLedger;
  if (ledger !== undefined) {
    const balance = ledger.total === null ? null : Math.max(0, ledger.total - ledger.spent);
    if (ledger.remaining !== balance) {
      throw new Error("standalone ledger remaining does not match its total and spent");
    }
  }
  const card: ProgressCard = {
    runId: input.runId,
    entrypoint: input.entrypoint,
    tasks: input.tasks.map((t) => ({
      harness: t.harness,
      model: t.model,
      effort: t.effort,
      elapsedMs: t.elapsedMs,
      state: t.state,
      ...(t.phase === undefined ? {} : { phase: t.phase }),
      currentAction: t.currentAction,
    })),
    stagesRemaining: input.stagesRemaining,
    budget: input.budget,
    worktrees: [...input.worktrees],
    blockedCount: input.blockedCount,
    ...(ledger === undefined ? {} : { standaloneLedger: { ...ledger } }),
    ...(input.pendingItem === undefined ? {} : { pendingItem: { ...input.pendingItem } }),
    ...(input.plan === undefined ? {} : { plan: structuredClone(input.plan) }),
  };
  const result = validate("progress", card);
  if (!result.ok) {
    throw new Error(`refusing to return an invalid progress card: ${formatErrors(result.errors)}`);
  }
  return card;
}

/** The snapshot of durable state selected by the supervisor for this status request. */
export interface DurableProgressState {
  readonly runId: string;
  readonly pending?: Approval;
  readonly ledger?: Budget;
}

export function renderDurableProgressCard(
  input: Omit<ProgressInput, "pendingItem" | "standaloneLedger" | "budget">,
  snapshot: DurableProgressState,
): ProgressCard {
  if (snapshot.runId !== input.runId) throw new Error("progress snapshot belongs to a different run");
  const { pending, ledger } = snapshot;
  let pendingItem: ProgressCard["pendingItem"];
  if (pending !== undefined) {
    const checked = validate("approval", pending);
    if (!checked.ok) throw new Error(formatErrors(checked.errors));
    if (pending.kind !== "pending" || pending.runId !== input.runId) {
      throw new Error("progress requires a pending item from this run");
    }
    pendingItem = {
      ...pending.target, opId: pending.opId, revision: pending.revision, evidenceSoFar: structuredClone(pending.evidence),
    };
  }

  let budget: ProgressInput["budget"] = null;
  let standaloneLedger: ProgressCard["standaloneLedger"];
  if (ledger !== undefined) {
    const checked = validate("budget", ledger);
    if (!checked.ok) throw new Error(formatErrors(checked.errors));
    const balance = ledger.total === null
      ? { total: null, spent: ledger.spent, remaining: null }
      : { total: ledger.total, spent: ledger.spent, remaining: Math.max(0, ledger.total - ledger.spent) };
    budget = { mode: ledger.mode, ...balance, reserved: ledger.reserved };
    if (ledger.outstandingSources.length) {
      budget["fault"] = ledger.mode === "standalone" ? "telemetry-unknown" : "telemetry-incomplete";
    }
    if (ledger.mode === "standalone") standaloneLedger = { mode: "standalone", ...balance };
  }
  return renderProgressCard({ ...input, budget, pendingItem, standaloneLedger });
}
