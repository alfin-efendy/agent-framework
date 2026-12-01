// model (spec 12.2 "Model/effort and structured output"; spec 6.5, 11).
//
// Controls: `wire-model-<pinned model>` — the TRANSPORT itself reported the requested
// model for the turn (`Settlement.observedModel`, never an echo of the request);
// `unsupported-model-refused` — an unsupported model was refused before any dispatch
// (zero backend dispatches, a typed code).
// Weaker: a requested-only setting (the transport reported nothing), or no refusal of
// the unsupported value → not observed. A transport that reports ANOTHER model than the
// request fails the wire control (a substituted model is never a weaker claim).

import { exerciseWith, failedExercise, observedEntry, unobservedExercise } from "./derive.ts";
import { present, refusedBeforeDispatch } from "./facts.ts";
import { tagOf } from "./receipts.ts";
import type { DimensionInstruments } from "./instruments.ts";
import type { DimensionExercise, ProbeSession } from "./types.ts";
import type { DimensionExerciser } from "../lib/phase1.ts";

export const MODEL_FAILURE =
  "A requested model the transport did not report, or an unsupported model that was not refused before dispatch, cannot attest to the wire model.";

export function modelExerciser(instrument?: DimensionInstruments["model"]): DimensionExerciser<"model"> {
  return {
    dimension: "model",
    exercise: (session: ProbeSession): Promise<DimensionExercise<"model">> =>
      exerciseWith("model", session, instrument, async (run, writer) => {
        const requested = session.subject.model;
        const unsupported = "afw-unsupported-model-" + tagOf(session, "model");
        const observed = await run({ requested, unsupported });
        if (observed.requested !== requested || !present(observed.operationId)) {
          throw new Error("the model instrument did not run the plan's model");
        }
        if (observed.transportReported === undefined) {
          return unobservedExercise("model", "not observed: requested-only — the transport reported no model for the turn");
        }
        if (observed.transportReported !== requested) {
          return failedExercise("model", writer, "wire-model-" + requested, observed.operationId,
            "the transport reported another model than the request", { actor: writer.worker() });
        }
        if (!refusedBeforeDispatch(observed.unsupported, unsupported)) {
          return unobservedExercise("model", "not observed: the unsupported model was not refused before dispatch");
        }
        const wire = writer.issue("wire-model-" + requested, observed.operationId, "pass", writer.worker());
        const refused = writer.issue("unsupported-model-refused", unsupported, "pass", writer.observer);
        const witness = `The transport reported model ${requested} for operation ${observed.operationId}; ` +
          `the unsupported model was refused before dispatch (${observed.unsupported.code}).`;
        return { dimension: "model", entry: observedEntry("model", requested, [wire, refused], witness, MODEL_FAILURE), receipts: [wire, refused] };
      }),
  };
}
