// The GATE-2 dimension exercisers (plan phase-1-wave-6-7 section 4 W6-DIM, section 5;
// spec 12.2, 3.1, 6.2-6.4, 7.2, 7.5, 7.6, 14).
//
// `createExerciserSet(instruments)` returns the contract's `ExerciserSet`: one
// `DimensionExerciser` per probe-report dimension (fifteen), the recovery-mapping
// trials and the `tool-inspected` evidence that feeds the registry. The GATE-2 engine
// runs every member against each verified probe session (`probeSessionFromAttempt`)
// and assembles the route's report from what they return:
//   - `dimensions[D] = exercise.entry`, every `exercise.receipts` appended, and the
//     trial evidence copied (`bootstrap` from executionBoundary, `callCapTrial` from
//     hardCallCap, `injectionWorkers` from mcpInjectionScope, `accountingTrials` from
//     usageAccounting), `recoveryMapping`, `tools`, and `launch = session.launch`;
//   - any receipt with outcome `fail` (`failedControlsOf`) makes the route's report
//     `failed`, with that receipt as `failedControl`.
// The session's `receiptId(action)` must return a FRESH id on every call (several
// exercisers record the same action, e.g. `unauthorized-fallback-refused`), and the
// session must carry both workers' cross-run entries (`crossRun`).
//
// Test doubles (recording drivers, the offline launcher double) live under
// `./doubles/` and are never exported from here.

import type { ExerciserSet } from "../lib/phase1.ts";
import { cancellationExerciser } from "./cancellation.ts";
import { billingPrincipalExerciser, credentialSourceExerciser } from "./credential-billing.ts";
import { effortLevelsExerciser } from "./effort-levels.ts";
import { enforcementExerciser } from "./enforcement.ts";
import { executionBoundaryExerciser } from "./execution-boundary.ts";
import { hardCallCapExerciser } from "./hard-call-cap.ts";
import { hostChatExerciser } from "./host-chat.ts";
import { hostTurnFeedExerciser } from "./host-turn-feed.ts";
import type { DimensionInstruments } from "./instruments.ts";
import { interactionExerciser } from "./interaction.ts";
import { mcpInjectionScopeExerciser } from "./mcp-injection-scope.ts";
import { modelExerciser } from "./model.ts";
import { recoveryMappingExerciser } from "./recovery-mapping.ts";
import { sessionResumeExerciser } from "./session-resume.ts";
import { structuredOutputExerciser } from "./structured-output.ts";
import { toolInspector } from "./tool-inspection.ts";
import { usageAccountingExerciser } from "./usage-accounting.ts";

/**
 * The complete exerciser set over the composition's trusted instruments. A dimension
 * whose instrument is absent stays unobserved with that exact reason; the execution
 * boundary needs no instrument (it is derived from the session's launcher-owned facts).
 */
export function createExerciserSet(instruments: DimensionInstruments = {}): ExerciserSet {
  return {
    dimensions: {
      structuredOutput: structuredOutputExerciser(instruments.structuredOutput),
      effortLevels: effortLevelsExerciser(instruments.effortLevels),
      usageAccounting: usageAccountingExerciser(instruments.usageAccounting),
      cancellation: cancellationExerciser(instruments.cancellation),
      sessionResume: sessionResumeExerciser(instruments.sessionResume),
      mcpInjectionScope: mcpInjectionScopeExerciser(instruments.mcpInjectionScope),
      enforcement: enforcementExerciser(instruments.enforcement),
      executionBoundary: executionBoundaryExerciser(),
      credentialSource: credentialSourceExerciser(instruments.routeBinding),
      billingPrincipal: billingPrincipalExerciser(instruments.routeBinding),
      model: modelExerciser(instruments.model),
      interaction: interactionExerciser(instruments.interaction),
      hostChat: hostChatExerciser(instruments.hostChat),
      hostTurnFeed: hostTurnFeedExerciser(instruments.hostTurnFeed),
      hardCallCap: hardCallCapExerciser(instruments.hardCallCap),
    },
    recoveryMapping: recoveryMappingExerciser(instruments.recoveryMapping),
    tools: toolInspector(instruments.tools),
  };
}

export { failedControlsOf, ExerciserDefect, isInstrumentWeakerObservation, weakerObservationOf } from "./derive.ts";
export type { WeakerObservationRecord } from "./derive.ts";
export { BOOTSTRAP_ROLES } from "./execution-boundary.ts";
export {
  cancellationExerciser, billingPrincipalExerciser, credentialSourceExerciser, effortLevelsExerciser, enforcementExerciser,
  executionBoundaryExerciser, hardCallCapExerciser, hostChatExerciser, hostTurnFeedExerciser, interactionExerciser,
  mcpInjectionScopeExerciser, modelExerciser, recoveryMappingExerciser, sessionResumeExerciser, structuredOutputExerciser,
  toolInspector, usageAccountingExerciser,
};
export type * from "./instruments.ts";
