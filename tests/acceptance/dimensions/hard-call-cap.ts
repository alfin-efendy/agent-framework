// hardCallCap (spec 12.2 "Usage accounting and per-call cap"; spec 4.3).
//
// Control: `over-limit-request` — a request whose wire cap is the plan's cap asks for
// more output than the cap; the provider's independent output-token total is measured.
// The value is the measurement: true only when the provider stayed within the cap; an
// overrun voids the cap (observed `false`). The trial is reported as `callCapTrial`.
// A route that refuses a capped call before dispatch, or a request that never carried
// the cap on the wire, leaves the dimension unobserved.

import { exerciseWith, observedEntry, unobservedExercise } from "./derive.ts";
import { isCount, present } from "./facts.ts";
import type { DimensionInstruments } from "./instruments.ts";
import type { CallCapTrial, DimensionExercise, ProbeSession } from "./types.ts";
import type { DimensionExerciser } from "../lib/phase1.ts";

export const CALL_CAP_FAILURE = "An overrun of the requested cap invalidates the hard-cap claim; a cap that never reached the wire attests nothing.";

/** The exerciser's cap plan: a small cap and a request for far more output. */
export const CALL_CAP_PLAN = Object.freeze({ requested: 64, attempted: 1024 });

export function hardCallCapExerciser(instrument?: DimensionInstruments["hardCallCap"]): DimensionExerciser<"hardCallCap"> {
  return {
    dimension: "hardCallCap",
    exercise: (session: ProbeSession): Promise<DimensionExercise<"hardCallCap">> =>
      exerciseWith("hardCallCap", session, instrument, async (run, writer) => {
        const plan = { ...CALL_CAP_PLAN };
        const observed = await run(plan);
        if (!present(observed.operationId)) throw new Error("the cap instrument reported no operation");
        if (observed.refusedBeforeDispatch) return unobservedExercise("hardCallCap", "not observed: the route refuses a per-call cap before dispatch");
        if (observed.wireCap !== plan.requested) return unobservedExercise("hardCallCap", "not observed: the requested cap never reached the wire");
        if (!isCount(observed.providerOutputTokens)) return unobservedExercise("hardCallCap", "not observed: the provider reported no output-token total");
        const within = observed.providerOutputTokens <= plan.requested;
        const trial: CallCapTrial = { requested: plan.requested, attempted: plan.attempted, providerOutputTokens: observed.providerOutputTokens };
        const control = writer.issue("over-limit-request", observed.operationId, "pass", writer.observer);
        const witness = `Operation ${observed.operationId} carried a ${plan.requested}-token cap and asked for ${plan.attempted}; ` +
          `the provider reported ${observed.providerOutputTokens} output tokens` + (within ? " (within the cap)." : " (an overrun: the cap does not hold).");
        return {
          dimension: "hardCallCap", entry: observedEntry("hardCallCap", within, [control], witness, CALL_CAP_FAILURE),
          receipts: [control], callCapTrial: trial,
        };
      }),
  };
}
