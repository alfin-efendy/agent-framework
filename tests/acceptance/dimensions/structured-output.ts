// structuredOutput (spec 12.2 "Model/effort and structured output"; spec 3.1, 7.5).
//
// Control: `accepted-<rung>` — one schema-bearing dispatch through the rung the route
// selected BEFORE prompting, accepted by the trusted side:
//   native  — a terminal native decode of exactly the plan's token;
//   tool    — a scoped, accepted result-tool submission for THIS attempt whose receipt
//             digest is the accepted value's bytes;
//   repair  — a same-session repair: the session at settlement is the session at start
//             and at least one repair turn ran in it.
// Weaker: a requested rung, a tool advertisement, free text on a tool-required attempt,
// a mismatched receipt or a changed repair session → not observed.

import { createHash } from "node:crypto";
import { exerciseWith, observedEntry } from "./derive.ts";
import { present } from "./facts.ts";
import { routeLabel, tagOf } from "./receipts.ts";
import type { DimensionInstruments, StructuredOutputObservation } from "./instruments.ts";
import type { DimensionExercise, ProbeSession } from "./types.ts";
import type { DimensionExerciser } from "../lib/phase1.ts";

export const STRUCTURED_OUTPUT_FAILURE =
  "A requested rung, a tool advertisement, free text on a tool-required attempt or a changed repair session cannot attest to the structured-output rung.";

/** The value the plan's schema admits: exactly `{ token }`. */
function decodesToken(value: unknown, token: string): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === "token" && (value as { token?: unknown }).token === token;
}

/** The result tool's receipt digest convention: hex sha-256 of the accepted JSON bytes. */
function acceptedBytesDigest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Why the observation does not establish its selected rung (undefined when it does). */
function shortfall(observed: StructuredOutputObservation, token: string): string | undefined {
  if (!present(observed.operationId) || !present(observed.attemptId)) return "the dispatch carries no operation or attempt identity";
  if (observed.outcome !== "value") return "the schema-bearing dispatch did not settle with a value";
  if (!decodesToken(observed.value, token)) return "the settled value is not the decoded probe token (free text or a different value)";
  switch (observed.selected) {
    case "native":
      return observed.outputSource === "native" ? undefined : "the settlement did not come from a terminal native decode";
    case "tool": {
      if (observed.outputSource !== "result-tool") return "the settlement did not come from an accepted result-tool submission";
      const receipt = observed.resultToolReceipt;
      if (!receipt || receipt.attemptId !== observed.attemptId) return "the result-tool receipt is missing or scoped to another attempt";
      return receipt.outputDigest === acceptedBytesDigest(observed.value) ? undefined : "the result-tool receipt does not bind the accepted value";
    }
    case "repair": {
      if (observed.outputSource !== "repair") return "the settlement did not come from a repair turn";
      if (!present(observed.sessionAtStart) || observed.sessionAtStart !== observed.sessionAtSettle) return "the repair changed or lost the session";
      return (observed.repairTurns ?? 0) >= 1 ? undefined : "no repair turn ran in the session";
    }
    default:
      return "the route selected no schema-bearing rung";
  }
}

export function structuredOutputExerciser(instrument?: DimensionInstruments["structuredOutput"]): DimensionExerciser<"structuredOutput"> {
  return {
    dimension: "structuredOutput",
    exercise: (session: ProbeSession): Promise<DimensionExercise<"structuredOutput">> =>
      exerciseWith("structuredOutput", session, instrument, async (run, writer, weaker) => {
        const token = "afw-probe-" + tagOf(session, "structured-output");
        const schema = { type: "object", required: ["token"], additionalProperties: false, properties: { token: { const: token } } };
        const observed = await run({ token, schema });
        const missing = shortfall(observed, token);
        const selected = observed.selected;
        if (missing || selected === undefined) {
          return weaker(missing ?? "the route selected no schema-bearing rung", [], present(observed.operationId) ? observed.operationId : routeLabel(session));
        }
        const accepted = writer.issue("accepted-" + selected, observed.attemptId, "pass", writer.worker());
        const witness = `Attempt ${observed.attemptId} (operation ${observed.operationId}) settled through the ${selected} rung selected before prompting, ` +
          "and the trusted side accepted exactly the probe token.";
        return {
          dimension: "structuredOutput",
          entry: observedEntry("structuredOutput", selected, [accepted], witness, STRUCTURED_OUTPUT_FAILURE),
          receipts: [accepted],
        };
      }),
  };
}
