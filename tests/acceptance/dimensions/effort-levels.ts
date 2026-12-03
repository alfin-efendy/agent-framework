// effortLevels (spec 12.2 "Model/effort and structured output"; spec 6.5).
//
// Controls: `wire-effort-<e>` for each effort level the transport itself CONFIRMED
// applying, and `unsupported-effort-refused` (refused before any dispatch).
// The observed value is exactly the confirmed levels, in trial order; a level the
// transport did not confirm is never claimed. Weaker: no confirmed level, or no refusal
// of the unsupported value → not observed. A transport that confirms ANOTHER level than
// the one requested fails that wire control.

import { exerciseWith, failedExercise, observedEntry } from "./derive.ts";
import { present, refusedBeforeDispatch, unique } from "./facts.ts";
import { routeLabel, tagOf } from "./receipts.ts";
import type { DimensionInstruments } from "./instruments.ts";
import type { DimensionExercise, ProbeSession, Receipt } from "./types.ts";
import type { DimensionExerciser } from "../lib/phase1.ts";

export const EFFORT_FAILURE =
  "A requested effort the transport did not confirm, or an unsupported effort that was not refused before dispatch, cannot attest to an effort level.";

export function effortLevelsExerciser(instrument?: DimensionInstruments["effortLevels"]): DimensionExerciser<"effortLevels"> {
  return {
    dimension: "effortLevels",
    exercise: (session: ProbeSession): Promise<DimensionExercise<"effortLevels">> =>
      exerciseWith("effortLevels", session, instrument, async (run, writer, weaker) => {
        const unsupported = "afw-unsupported-effort-" + tagOf(session, "effort");
        const observed = await run({ unsupported });
        const efforts = observed.trials.map((trial) => trial.effort);
        if (!efforts.every(present) || !unique(efforts) || !observed.trials.every((trial) => present(trial.operationId)) || efforts.includes(unsupported)) {
          throw new Error("the effort instrument reported malformed trials");
        }
        const substituted = observed.trials.find((trial) => trial.transportConfirmed !== undefined && trial.transportConfirmed !== trial.effort);
        if (substituted) {
          return failedExercise("effortLevels", writer, "wire-effort-" + substituted.effort, substituted.operationId,
            "the transport confirmed another effort level than the request", { actor: writer.worker() });
        }
        const confirmed = observed.trials.filter((trial) => trial.transportConfirmed === trial.effort);
        if (confirmed.length === 0) {
          return weaker("requested-only — the transport confirmed no effort level", [], observed.trials.map((t) => t.operationId).filter(present).join(",") || routeLabel(session));
        }
        const wires: Receipt[] = confirmed.map((trial) => writer.issue("wire-effort-" + trial.effort, trial.operationId, "pass", writer.worker()));
        if (!refusedBeforeDispatch(observed.unsupported, unsupported)) return weaker("the unsupported effort was not refused before dispatch", wires);
        const refused = writer.issue("unsupported-effort-refused", unsupported, "pass", writer.observer);
        const levels = confirmed.map((trial) => trial.effort);
        const witness = `The transport confirmed effort level(s) ${levels.join(", ")} on their own operations; ` +
          `the unsupported effort was refused before dispatch (${observed.unsupported.code}).`;
        return {
          dimension: "effortLevels",
          entry: observedEntry("effortLevels", levels, [...wires, refused], witness, EFFORT_FAILURE),
          receipts: [...wires, refused],
        };
      }),
  };
}
