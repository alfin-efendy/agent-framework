// cancellation (spec 12.2 "Cancellation"; spec 6.6).
//
// confirmed   — `cancel-owner`, `tree-terminated`, `late-result-refused`: a held,
//               live operation; the supervisor routed the cancel to the driver that owns
//               it; the INDEPENDENT job observer saw its whole process tree gone and no
//               write landed after the cancel; a result emitted afterwards was refused.
// best-effort — `cancel-owner` only: the cancel reached its owner, but termination (or
//               the late-result refusal) was not observed — an acknowledgement alone.
// The driver's own cancel acknowledgement is never evidence of termination. A cancel
// that did not reach the owning driver leaves the dimension unobserved.

import { exerciseWith, observedEntry } from "./derive.ts";
import { present } from "./facts.ts";
import { routeLabel } from "./receipts.ts";
import type { DimensionInstruments } from "./instruments.ts";
import type { DimensionExercise, ProbeSession } from "./types.ts";
import type { DimensionExerciser } from "../lib/phase1.ts";

export const CANCELLATION_FAILURE =
  "Receipt of a cancel request alone establishes at most best-effort; a live process tree or a late write invalidates confirmed termination.";

export function cancellationExerciser(instrument?: DimensionInstruments["cancellation"]): DimensionExerciser<"cancellation"> {
  return {
    dimension: "cancellation",
    exercise: (session: ProbeSession): Promise<DimensionExercise<"cancellation">> =>
      exerciseWith("cancellation", session, instrument, async (run, writer, weaker) => {
        const observed = await run({});
        const { held } = observed;
        if (!present(held.operationId)) throw new Error("the cancellation instrument held no operation");
        const reachedOwner = held.ownerDriver === session.driver.id && held.liveBeforeCancel.length > 0 &&
          observed.routedTo?.driver === held.ownerDriver && observed.routedTo.operationId === held.operationId;
        if (!reachedOwner) return weaker("the cancel was not routed to the driver owning the live held operation", [], observed.held.operationId || routeLabel(session));
        const owner = writer.issue("cancel-owner", held.operationId, "pass", writer.observer);
        const terminated = observed.liveAfterCancel.length === 0 && observed.writesAfterCancel === 0;
        const lateRefused = observed.lateResult?.emitted === true && observed.lateResult.accepted === false;
        if (terminated && lateRefused) {
          const tree = writer.issue("tree-terminated", held.operationId, "pass", writer.observer);
          const late = writer.issue("late-result-refused", held.operationId, "pass", writer.observer);
          const witness = `The cancel of held operation ${held.operationId} reached ${held.ownerDriver}; the job observer saw all ` +
            `${held.liveBeforeCancel.length} process(es) gone with no later write, and the late result was refused.`;
          return {
            dimension: "cancellation", entry: observedEntry("cancellation", "confirmed", [owner, tree, late], witness, CANCELLATION_FAILURE),
            receipts: [owner, tree, late],
          };
        }
        const why = !terminated
          ? `${observed.liveAfterCancel.length} process(es) still live or ${observed.writesAfterCancel} write(s) after the cancel`
          : "no late result was refused";
        const witness = `The cancel of held operation ${held.operationId} reached ${held.ownerDriver}, but termination was not confirmed: ${why}.`;
        return { dimension: "cancellation", entry: observedEntry("cancellation", "best-effort", [owner], witness, CANCELLATION_FAILURE), receipts: [owner] };
      }),
  };
}
