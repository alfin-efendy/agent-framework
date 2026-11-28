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
import type { ProgressCard } from "@afw/schemas";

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
}

/**
 * Render a progress card and validate it against `progress.schema.json`. The
 * supervisor calls this; a malformed card is rejected here rather than returned
 * to a caller.
 */
export function renderProgressCard(input: ProgressInput): ProgressCard {
  const card: ProgressCard = {
    runId: input.runId,
    entrypoint: input.entrypoint,
    tasks: input.tasks.map((t) => ({
      harness: t.harness,
      model: t.model,
      effort: t.effort,
      elapsedMs: t.elapsedMs,
      state: t.state,
      currentAction: t.currentAction,
    })),
    stagesRemaining: input.stagesRemaining,
    budget: input.budget,
    worktrees: [...input.worktrees],
    blockedCount: input.blockedCount,
  };
  const result = validate("progress", card);
  if (!result.ok) {
    throw new Error(`refusing to return an invalid progress card: ${formatErrors(result.errors)}`);
  }
  return card;
}
