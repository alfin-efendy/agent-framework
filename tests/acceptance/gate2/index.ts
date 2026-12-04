// The GATE-2 engine's public surface for the Round-C composition (plan phase-1-wave-6-7
// sections 4 W6-PROBE and 8). Round C imports ONLY this module: the leg providers, the
// GATE-2 run, the evaluator and the engine's trusted option seams. No test double is
// reachable from here.

export { runGate2Engine, enumerateGate2Routes, gate2ProbePolicy, type Gate2EngineOptions, type Gate2EngineRun } from "./engine.ts";
export {
  createGate2Providers,
  gate2LegProviders,
  runGate2,
  trustedInputsOf,
  Gate2SummaryUnavailable,
  type Gate2Evaluated,
  type Gate2Providers,
} from "./legs.ts";
export {
  evaluateGate2,
  gate2Exit,
  gate2ResultOf,
  probeRouteOf,
  type Gate2Evaluation,
  type Gate2RouteVerdict,
  type Gate2TrustedInputs,
} from "./evaluate.ts";
export {
  defaultHarnessHost,
  detectHarnessProvisioning,
  gate2Provisioning,
  Gate2InputError,
  HARNESS_EXECUTABLES,
  harnessExecutable,
  type Gate2Provisioning,
  type HarnessHost,
} from "./detect.ts";
export { GATE2_PROBE_CONTROLS, HARNESS_TURN_WORKER, exerciseRoute, requestHarnessTurn, type Gate2SessionOptions, type SessionResult } from "./session.ts";
export {
  assembleExercised,
  assembleRegistry,
  deriveCapabilityRecord,
  failedReport,
  gate2Subject,
  probeIdOf,
  unavailableReport,
  routeBindingOf,
  sealedHarnessStageError,
  unobservedDimensionsError,
  weakerObservationError,
  GATE2_ENGINE_IDENTITY,
  GATE2_INSTRUMENTED_DIMENSIONS,
  UNPINNED,
  type RouteExercise,
  type SealedHarnessStage,
} from "./assemble.ts";
export {
  gate2EvidenceRoot,
  readGate2Summary,
  writeGate2Evidence,
  evidenceOnDiskMatches,
  reportPathOf,
  recordPathOf,
  diagnosticsPathOf,
  REGISTRY_PATH,
  SUMMARY_PATH,
  PROVISIONING_PATH,
  ROUTE_INVENTORY_PATH,
} from "./evidence.ts";
export { launchPathLegs, launchPathProblems, type LaunchPathOptions, type RouteResolver } from "./launch-path.ts";
