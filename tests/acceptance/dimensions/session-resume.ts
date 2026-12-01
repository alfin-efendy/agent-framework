// sessionResume (spec 12.2 "Session resume and provider recovery"; spec 3.1).
//
// true  — `same-session`, `unique-prior-turn`: after a real disconnect the transport
//         reattached to the SAME session, and the prior turn's lookup in it matched
//         exactly one turn with the original result.
// false — `resume-unavailable`: the instrument ran the trial and it did not show both
//         (a new session, or a session id without operation evidence, is not resume).

import { exerciseWith, observedEntry } from "./derive.ts";
import { present } from "./facts.ts";
import { routeLabel } from "./receipts.ts";
import type { DimensionInstruments, SessionResumeObservation } from "./instruments.ts";
import type { DimensionExercise, ProbeSession } from "./types.ts";
import type { DimensionExerciser } from "../lib/phase1.ts";

export const SESSION_RESUME_FAILURE =
  "A new session or a session id without operation evidence cannot attest to recovery of a prior turn.";

function shortfall(observed: SessionResumeObservation): string | undefined {
  const first = observed.firstTurn;
  if (!present(first.session) || !present(first.turnId) || !present(first.resultDigest)) return "the first turn carried no session, turn or result identity";
  if (!observed.disconnected) return "the transport was never disconnected";
  if (observed.reattached?.session !== first.session) return "the transport reattached to another session (or none)";
  const recovered = observed.recovered;
  if (!recovered || recovered.matches !== 1 || recovered.turnId !== first.turnId || recovered.resultDigest !== first.resultDigest) {
    return "the reattached session did not recover exactly the prior turn and its result (a session id alone)";
  }
  return undefined;
}

export function sessionResumeExerciser(instrument?: DimensionInstruments["sessionResume"]): DimensionExerciser<"sessionResume"> {
  return {
    dimension: "sessionResume",
    exercise: (session: ProbeSession): Promise<DimensionExercise<"sessionResume">> =>
      exerciseWith("sessionResume", session, instrument, async (run, writer) => {
        const observed = await run({});
        const missing = shortfall(observed);
        if (missing) {
          const unavailable = writer.issue("resume-unavailable", routeLabel(session), "pass", writer.observer);
          const witness = `The resume trial on ${routeLabel(session)} did not establish resume: ${missing}.`;
          return { dimension: "sessionResume", entry: observedEntry("sessionResume", false, [unavailable], witness, SESSION_RESUME_FAILURE), receipts: [unavailable] };
        }
        const same = writer.issue("same-session", observed.firstTurn.session, "pass", writer.observer);
        const prior = writer.issue("unique-prior-turn", observed.firstTurn.turnId, "pass", writer.observer);
        const witness = `After a disconnect the transport reattached to session ${observed.firstTurn.session} and recovered exactly ` +
          `turn ${observed.firstTurn.turnId} with its original result.`;
        return { dimension: "sessionResume", entry: observedEntry("sessionResume", true, [same, prior], witness, SESSION_RESUME_FAILURE), receipts: [same, prior] };
      }),
  };
}
