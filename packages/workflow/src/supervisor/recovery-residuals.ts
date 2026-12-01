// Recovery residuals of the writer recovery path (spec 6.1, 6.3, 6.4, 7.3, 9.3; plan
// phase-1-wave-6-7 section 1.1 item 8, residuals (iii) and (iv)).
//
//   (iii) A writer recovered at resume settles with its last AUTHENTICATED reading: the
//         debit (or verified recovery) its origin recorded on the turn tape for exactly
//         this run and operation. The reading is never re-derived from a worker claim
//         and never charged a second time.
//   (iv)  A pending committed-writer replacement is a durable `human-decision` pending
//         row in the run's decisions log. A fresh supervisor reloads every such row that
//         has no recorded decision, so it re-gates the SAME item (an authenticated human
//         can decide it after a restart) and never raises a duplicate pending row.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { isRunId } from "@afw/schemas";
import type { BudgetObservation } from "../contracts/admission.ts";
import type { Pending } from "./needs-input.ts";

/**
 * The usage a recovered writer settles with (spec 6.3, 6.4): `{ outputTokens }` of the
 * LAST authenticated reading of its own source for exactly `runId` and `opId` on the
 * turn tape, or `{}` when none was recorded (a metered route is then faulted by the
 * restored metering, never treated as zero spend).
 */
export function recoveredWriterUsage(observations: readonly BudgetObservation[] | undefined, runId: string, opId: string):
    Record<string, unknown> {
  const reading = (observations ?? []).findLast((event): event is Extract<BudgetObservation, { kind: "debit" | "telemetry-recovered" }> =>
    (event.kind === "debit" || event.kind === "telemetry-recovered") && event.source === opId &&
    event.runId === runId && event.opId === opId);
  return reading ? { outputTokens: reading.counter } : {};
}

/** The approval-gate prefix of a committed-writer replacement (see `replacementIdentity`). */
export const REPLACEMENT_GATE_PREFIX = "replace-writer:";

type DecisionRow = {
  readonly kind?: string;
  readonly approval?: {
    readonly kind?: string;
    readonly runId?: string;
    readonly opId?: string;
    readonly revision?: string;
    readonly target?: { readonly kind?: string; readonly gateId?: string };
  };
};

/**
 * The undecided pending replacement items of one run, read from its durable decisions
 * log (spec 9.3): each `human-decision` pending row for a replacement approval gate of
 * this run with no later decision for the same operation, revision and gate. A
 * malformed log yields nothing (fail closed: nothing is re-gated from untrusted rows).
 */
export function durablePendingReplacements(runDirectory: string, runId: string): Pending[] {
  const file = path.join(runDirectory, "decisions.jsonl");
  if (!existsSync(file)) return [];
  let rows: DecisionRow[];
  try {
    rows = readFileSync(file, "utf8").split("\n").filter((line) => line.trim().length > 0).map((line) => JSON.parse(line) as DecisionRow);
  } catch {
    return [];
  }
  const pending = new Map<string, Pending>();
  for (const row of rows) {
    const a = row.approval;
    if (row.kind !== "human-decision" || !a || a.runId !== runId || typeof a.opId !== "string" ||
        a.target?.kind !== "approval-gate" || typeof a.target.gateId !== "string" ||
        !a.target.gateId.startsWith(REPLACEMENT_GATE_PREFIX)) continue;
    const key = JSON.stringify([a.opId, a.revision, a.target.gateId]);
    if (a.kind === "pending") {
      if (!pending.has(key)) pending.set(key, a as unknown as Pending);
    } else if (a.kind === "decision") {
      pending.delete(key);
    }
  }
  return [...pending.values()];
}

/** The run directories under the runs root that may hold durable pending replacements. */
export function runDirectoriesOf(runsRoot: string): Array<{ readonly runId: string; readonly dir: string }> {
  if (!existsSync(runsRoot)) return [];
  try {
    return readdirSync(runsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && isRunId(entry.name))
      .map((entry) => ({ runId: entry.name, dir: path.join(runsRoot, entry.name) }));
  } catch {
    return [];
  }
}
