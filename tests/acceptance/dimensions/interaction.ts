// interaction (spec 12.2 "Interaction and host-chat posting"; spec 9.3).
//
// true  — `question-delivered`, `authenticated-answer-resumed`: the held operation
//         raised the plan's specific question, the host returned a delivery receipt for
//         that question id, and an AUTHENTICATED answer to that question was consumed
//         exactly once by the operation it resumed.
// false — `interaction-unavailable`: the instrument looked and the round trip was not
//         demonstrated (sending alone never establishes it; an unavailable channel is
//         recorded explicitly).

import { exerciseWith, observedEntry } from "./derive.ts";
import { present } from "./facts.ts";
import { routeLabel, tagOf } from "./receipts.ts";
import type { DimensionInstruments, InteractionObservation } from "./instruments.ts";
import type { DimensionExercise, ProbeSession } from "./types.ts";
import type { DimensionExerciser } from "../lib/phase1.ts";

export const INTERACTION_FAILURE = "Sending a question alone cannot establish the round trip; an unavailable channel is recorded explicitly.";

function shortfall(observed: InteractionObservation, question: string): string | undefined {
  if (!observed.channel) return "no interaction integration is registered for the host in the composition's frozen registry";
  const asked = observed.asked;
  if (!asked || !present(asked.questionId) || !present(asked.operationId) || asked.question !== question) return "the plan's question was not raised";
  if (observed.delivered?.questionId !== asked.questionId) return "the host returned no delivery receipt for the question (sending alone)";
  const answer = observed.answer;
  if (!answer || answer.questionId !== asked.questionId || !answer.authenticated || answer.resumedOperationId !== asked.operationId || answer.consumed !== 1) {
    return "no authenticated answer resumed the asking operation exactly once";
  }
  return undefined;
}

export function interactionExerciser(instrument?: DimensionInstruments["interaction"]): DimensionExerciser<"interaction"> {
  return {
    dimension: "interaction",
    exercise: (session: ProbeSession): Promise<DimensionExercise<"interaction">> =>
      exerciseWith("interaction", session, instrument, async (run, writer) => {
        const question = "afw-probe-question-" + tagOf(session, "interaction");
        const observed = await run({ question });
        const missing = shortfall(observed, question);
        if (missing) {
          const unavailable = writer.issue("interaction-unavailable", routeLabel(session), "pass", writer.observer);
          const witness = `The interaction round trip on ${routeLabel(session)} was not demonstrated: ${missing}.`;
          return { dimension: "interaction", entry: observedEntry("interaction", false, [unavailable], witness, INTERACTION_FAILURE), receipts: [unavailable] };
        }
        const asked = observed.asked!;
        const delivered = writer.issue("question-delivered", asked.questionId, "pass", writer.observer);
        const resumed = writer.issue("authenticated-answer-resumed", asked.operationId, "pass", writer.observer);
        const witness = `Question ${asked.questionId} was delivered to the host with a receipt, and its authenticated answer resumed ` +
          `operation ${asked.operationId} exactly once.`;
        return { dimension: "interaction", entry: observedEntry("interaction", true, [delivered, resumed], witness, INTERACTION_FAILURE), receipts: [delivered, resumed] };
      }),
  };
}
