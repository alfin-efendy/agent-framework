// usageAccounting (spec 12.2 "Usage accounting and per-call cap"; spec 6.2-6.4).
//
// exact          — `terminal-totals`, `source-deltas`, `duplicate-reconciled`: two or
//                  more known completed operations (distinct sources and operations),
//                  each with cumulative readings whose last value equals the provider's
//                  INDEPENDENT terminal total and the ledger's reconciled total, with a
//                  replayed duplicate and an incremental reading among the trials; the
//                  trials are reported as `accountingTrials`.
// estimated      — `usage-estimate`: counts were observed but not reconciled against
//                  provider totals (at most estimated).
// admission-only — `pre-dispatch-refusal`: no counts, but a call the ledger could not
//                  admit was refused before dispatch.
// Otherwise the dimension stays unobserved.

import { exerciseWith, observedEntry } from "./derive.ts";
import { isCount, present, refusedBeforeDispatch, unique } from "./facts.ts";
import { routeLabel } from "./receipts.ts";
import type { DimensionInstruments, UsageTrialObservation } from "./instruments.ts";
import type { AccountingTrials, DimensionExercise, ProbeSession } from "./types.ts";
import type { DimensionExerciser } from "../lib/phase1.ts";

export const USAGE_FAILURE =
  "Counts without source reconciliation support at most estimated accounting; admission-only requires an observed pre-dispatch refusal.";

/** Cumulative, well-formed readings. */
function cumulative(readings: readonly number[]): boolean {
  return readings.length > 0 && readings.every(isCount) && readings.every((reading, index) => index === 0 || reading >= readings[index - 1]!);
}

/** The trials establish exact accounting (the verifier's reconciliation rule, from the facts). */
function exactTrials(trials: readonly UsageTrialObservation[]): boolean {
  if (trials.length < 2 || !unique(trials.map((t) => t.sourceId)) || !unique(trials.map((t) => t.operationId))) return false;
  if (!trials.every((t) => present(t.sourceId) && present(t.operationId) && cumulative(t.readings))) return false;
  if (!trials.every((t) => isCount(t.providerTotal) && t.readings.at(-1) === t.providerTotal && t.reconciled === t.providerTotal)) return false;
  const pairs = trials.flatMap((t) => t.readings.slice(1).map((reading, index) => [t.readings[index]!, reading] as const));
  return pairs.some(([before, after]) => after === before) && pairs.some(([before, after]) => after > before);
}

export function usageAccountingExerciser(instrument?: DimensionInstruments["usageAccounting"]): DimensionExerciser<"usageAccounting"> {
  return {
    dimension: "usageAccounting",
    exercise: (session: ProbeSession): Promise<DimensionExercise<"usageAccounting">> =>
      exerciseWith("usageAccounting", session, instrument, async (run, writer, weaker) => {
        const observed = await run({});
        const trials = observed.trials;
        const ops = trials.map((t) => t.operationId).join(",") || "none";
        if (exactTrials(trials)) {
          const sources = trials.map((t) => t.sourceId).join(",");
          const duplicated = trials.find((t) => t.readings.some((reading, index) => index > 0 && reading === t.readings[index - 1]))!;
          const controls = [
            writer.issue("terminal-totals", ops, "pass", writer.observer),
            writer.issue("source-deltas", sources, "pass", writer.observer),
            writer.issue("duplicate-reconciled", duplicated.sourceId, "pass", writer.observer),
          ];
          const accountingTrials = trials.map((t) => ({
            sourceId: t.sourceId, operationId: t.operationId, providerTotal: t.providerTotal!, readings: [...t.readings], reconciled: t.reconciled!,
          })) as unknown as AccountingTrials;
          const witness = `Operations ${ops} reconciled exactly to the provider's independent terminal totals per source, ` +
            "including a replayed duplicate and an incremental reading.";
          return {
            dimension: "usageAccounting", entry: observedEntry("usageAccounting", "exact", controls, witness, USAGE_FAILURE),
            receipts: controls, accountingTrials,
          };
        }
        if (trials.some((t) => present(t.operationId) && cumulative(t.readings))) {
          const estimate = writer.issue("usage-estimate", ops, "pass", writer.observer);
          const witness = `Operations ${ops} delivered output-token counts that were not reconciled against independent provider totals.`;
          return { dimension: "usageAccounting", entry: observedEntry("usageAccounting", "estimated", [estimate], witness, USAGE_FAILURE), receipts: [estimate] };
        }
        const admission = observed.admission;
        if (admission && refusedBeforeDispatch(admission, admission.requested) && present(admission.requested)) {
          const refusal = writer.issue("pre-dispatch-refusal", admission.requested, "pass", writer.observer);
          const witness = `No usage counts were delivered; a call the ledger could not admit was refused before dispatch (${admission.code}).`;
          return { dimension: "usageAccounting", entry: observedEntry("usageAccounting", "admission-only", [refusal], witness, USAGE_FAILURE), receipts: [refusal] };
        }
        return weaker("no usage counts and no pre-dispatch refusal were observed", [], trials.map((t) => t.operationId).filter(present).join(",") || routeLabel(session));
      }),
  };
}
