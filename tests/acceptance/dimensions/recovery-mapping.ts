// The recovery-mapping trials (spec 3.1 "Recovery mapping"; spec 12.2 "Session resume
// and provider recovery").
//
// providerKey       — mapped only when the SAME key was submitted across a reconnect
//                     (repeated key), the backend counted exactly one acceptance, and the
//                     key lookup resolved that same acceptance before the disconnect and
//                     after the reconnect. Otherwise `unavailable`.
// operationLocator  — operation scope (`turn`/`operation`, unique acceptance) only when
//                     the operation lookup resolved the same single acceptance across the
//                     reconnect; a `session`/`thread` id that resolves the same session is
//                     recorded at SESSION scope (identity only, never operation recovery);
//                     anything else is `unavailable`.
// Each mapped field carries a receipt (action `providerKey` / `operationLocator`) with
// its lookup trial, which the verifier binds to the mapping.

import {
  classifyInstrumentError, ExerciserDefect, failedControlsOf, instrumentFailureTarget, syntheticReport, verifierError,
} from "./derive.ts";
import { isCount, present } from "./facts.ts";
import { ReceiptWriter } from "./receipts.ts";
import type { DimensionInstruments, LookupTrialObservation } from "./instruments.ts";
import type { ProbeSession, Receipt, RecoveryMapping } from "./types.ts";
import type { RecoveryMappingExercise, RecoveryMappingExerciser } from "../lib/phase1.ts";

const UNAVAILABLE: RecoveryMapping = { providerKey: "unavailable", operationLocator: "unavailable" };

/** The lookup resolved one and the same acceptance before the disconnect and after the reconnect. */
function sameAcceptance(trial: LookupTrialObservation): boolean {
  return present(trial.field) && present(trial.wireMethod) && present(trial.lookup) &&
    present(trial.beforeDisconnect) && trial.beforeDisconnect === trial.afterReconnect && isCount(trial.acceptedOperations);
}

function lookupTrialOf(trial: LookupTrialObservation, repeatedKey: boolean): NonNullable<Receipt["lookupTrial"]> {
  return {
    field: trial.field, wireMethod: trial.wireMethod, lookup: trial.lookup,
    beforeDisconnect: trial.beforeDisconnect!, afterReconnect: trial.afterReconnect!, acceptedOperations: trial.acceptedOperations, repeatedKey,
  };
}

/** Run the verifier over the mapping and its receipts; a mapping it rejects is an exerciser defect. */
function selfVerifyMapping(session: ProbeSession, exercise: RecoveryMappingExercise): RecoveryMappingExercise {
  if (failedControlsOf(exercise).length > 0) return exercise;
  const problem = verifierError(syntheticReport(session, { receipts: exercise.receipts, recoveryMapping: exercise.recoveryMapping }));
  if (problem) throw new ExerciserDefect("recoveryMapping: the verifier rejects the exerciser's own evidence: " + problem);
  return exercise;
}

export function recoveryMappingExerciser(instrument?: DimensionInstruments["recoveryMapping"]): RecoveryMappingExerciser {
  return {
    async exercise(session: ProbeSession): Promise<RecoveryMappingExercise> {
      if (!session.workers || session.workers.length !== 2) return { recoveryMapping: UNAVAILABLE, receipts: [] };
      const writer = new ReceiptWriter(session);
      if (!instrument) {
        // No trusted instrument wired: a FAILED control (missing implementation), never an "unavailable" mapping.
        const target = instrumentFailureTarget("recoveryMapping", { kind: "implementation", owner: "W67-INT", seam: "the trusted recoveryMapping instrument", detail: "none is wired" });
        return { recoveryMapping: UNAVAILABLE, receipts: [writer.issue("recoveryMapping-instrument", target, "fail", writer.observer)] };
      }
      try {
        const observed = await instrument(session, {});
        const receipts: Receipt[] = [];
        let providerKey: RecoveryMapping["providerKey"] = "unavailable";
        let operationLocator: RecoveryMapping["operationLocator"] = "unavailable";
        const key = observed.providerKey;
        if (key && sameAcceptance(key) && key.submissions >= 2 && key.acceptedOperations === 1) {
          const receipt = writer.issue("providerKey", key.field, "pass", writer.observer, { lookupTrial: lookupTrialOf(key, true) });
          receipts.push(receipt);
          providerKey = { field: key.field, lookup: key.lookup, wireMethod: key.wireMethod, deduplicated: true, uniqueAcceptance: true, evidenceRef: receipt.id };
        }
        const locator = observed.operationLocator;
        if (locator && sameAcceptance(locator)) {
          const operationScope = (locator.kind === "turn" || locator.kind === "operation") && locator.acceptedOperations === 1;
          const sessionScope = locator.kind === "session" || locator.kind === "thread";
          if (operationScope || sessionScope) {
            const receipt = writer.issue("operationLocator", locator.field, "pass", writer.observer, { lookupTrial: lookupTrialOf(locator, false) });
            receipts.push(receipt);
            const common = { field: locator.field, wireMethod: locator.wireMethod, lookup: locator.lookup, evidenceRef: receipt.id };
            operationLocator = operationScope
              ? { kind: locator.kind as "turn" | "operation", scope: "operation", uniqueAcceptance: true, ...common }
              : { kind: locator.kind as "session" | "thread", scope: "session", uniqueAcceptance: false, ...common };
          }
        }
        return selfVerifyMapping(session, { recoveryMapping: { providerKey, operationLocator }, receipts });
      } catch (error) {
        if (error instanceof ExerciserDefect) throw error;
        // A missing runner prerequisite withholds the trials (the mapping stays unavailable,
        // no control ran); a missing implementation, an instrument failure or an unportable
        // target is a FAILED control naming its kind, never a weaker mapping.
        const failure = classifyInstrumentError(error);
        if (failure.kind === "prerequisite") return { recoveryMapping: UNAVAILABLE, receipts: [] };
        const failed = writer.issue("recoveryMapping-instrument", instrumentFailureTarget("recoveryMapping", failure), "fail", writer.observer);
        return { recoveryMapping: UNAVAILABLE, receipts: [failed] };
      }
    },
  };
}
