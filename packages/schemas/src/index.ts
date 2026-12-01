// @afw/schemas public surface.
//
// Published exports (spec section 4): the strict `validate(schemaId, instance)`
// keyed by the canonical short-stem key, `loadYaml(path)`, the generated
// TypeScript types, and the typed registration/mounting contract. Also exposes
// the single canonical key -> filename mapping and the per-schema self-test.
//
// Packaging decision (T2): the deliverable is the **Bun TypeScript source
// export** from this file, not a transpiled artifact. On a clean Bun checkout a
// consumer imports `@afw/schemas` and runs the `.ts` directly; there is no build
// step to go stale. Coherence rests on two committed, checked invariants rather
// than a built bundle: the generated types under `src/generated/` are committed
// and the drift check (`bun run check:types`, `test/type-drift.test.ts`) fails
// if they differ from a fresh generation, and `package.json`'s `build` is the
// type generation itself. No `.js`/`.d.ts` artifact is required or emitted.

export {
  SCHEMA_FILES,
  SCHEMA_KEYS,
  SCHEMAS_DIR,
  schemaPath,
  loadSchema,
  assertSchemaKey,
  getValidator,
  type SchemaKey,
} from "./registry.ts";

export { BudgetState, PER_TREE_AGENT_CAP, budgetOperationKey, budgetStateError, replayBudgetObservations } from "./budget-state.ts";
export {
  verifyCapabilityEvidence, verifyHarnessToolsEvidence, verifyDriverInventoryEvidence, evidenceDigest, requiredActions,
  gate2ExercisedError, verifyRouteEvidence, gate3LegArtifactError, verifyLegEvidence, verifyCodexPortableDecision, reportRouteInventory,
  type Gate2EvidenceBundle, type Gate3Artifacts, type Phase1CandidateEvidence,
} from "./evidence.ts";
export { canonicalJson, isEvidenceDigest } from "./digest.ts";

// The independent review: trusted receipt, injected verifier, decision, producer families.
export {
  REVIEW_RECEIPT_FORMAT,
  mintReviewReceipt,
  parseReviewReceipt,
  REVIEW_REJECTIONS,
  reviewDecision,
  PRODUCED_BY_FAMILY_TRAILER,
  PRODUCER_BACKFILL_FORMAT,
  parseProducerBackfill,
  trailerFamiliesOf,
  producerFamiliesFromTrailers,
} from "./review.ts";
export type {
  ReviewReceipt,
  ReviewVerification,
  ReviewVerifier,
  ReviewRejection,
  AcceptedReviewRecord,
  ReviewDecision,
  PhaseCommit,
  ProducerBackfill,
} from "./review.ts";
export { compileAuthorValidator } from "./author-validator.ts";
export {
  validate, validateGateReportCandidate, validateGateReportCandidateShape, phase1GateExit, THIRD_FAMILY_UNAVAILABLE, formatErrors,
  type ValidationResult, type Phase1ReviewStage, type Phase1GateExit,
} from "./validate.ts";

// The Phase-1 exit-gate vocabulary (spec 11, 12, 14, 15, 16.3): the closed sets the
// gate report, the legs, the provisioning declaration and the review rely on.
export {
  PHASE1_GATE_IDS,
  LEG_KINDS,
  LEG_OUTCOMES,
  aggregateOutcome,
  PHASE1_DRIVER_IDS,
  HARNESS_IDS,
  DRIVER_HARNESS,
  RUNNER_PROVISIONING_ITEMS,
  HARNESS_ITEM_SUFFIXES,
  ROUTE_PROVISIONING_ITEMS,
  OPERATOR_PROVISIONING_ITEMS,
  PROVISIONING_ITEM_IDS,
  harnessItems,
  isProvisioningItemId,
  canonicalPrerequisites,
  isCanonicalPrerequisiteList,
  prerequisiteStateOf,
  formatPrerequisiteReason,
  EMPTY_PROVISIONING_DECLARATION,
  provisioningDeclarationPath,
  parseProvisioningDeclaration,
  readProvisioningDeclaration,
  declaredItems,
  mergeProvisioningReports,
  classifyProvisioning,
  MODEL_FAMILIES,
  isModelFamily,
  PHASE1_INVENTORY_ITEMS,
  CONDITIONAL_INVENTORY,
  DEFERRED_INVENTORY,
  MUST_DELIVER_INVENTORY,
  inventoryTag,
  inventoryTagsOf,
  fixtureLeg,
  launchPathLeg,
  probeLeg,
  RUNNER_PROVISIONING_LEG,
  REGISTRY_LEG,
  INVENTORY_LEG,
  REQUIRED_REAL_LEGS,
  GATE3_REHEARSAL_LEGS,
  REQUIRED_LEGS,
  deriveDriverState,
  ROUTE_NAME_PATTERN,
  checkRouteList,
  routeSubject,
  routeHarness,
  declaredRegressions,
  probeLegOf,
  probeLegAdmissible,
  isAbsenceItem,
  PREREQUISITE_APPLICABILITY,
  isApplicablePrerequisite,
  SNAPSHOT_REQUIRED_ITEMS,
  provisioningSnapshotOf,
  provisioningSnapshotError,
  detectedMissing,
  runnerProvisioningLegOf,
  parsePhase1Pins,
  pinChecks,
  ACP_PEER_HARNESS,
  pinKeyOf,
  routePinChecks,
  routeProvisioningItemOf,
  exercisedSubjectError,
  routeInventoryOf,
  routeInventoryDigest,
  REQUIRED_LEG_EVIDENCE,
  gate3ArtifactPrefix,
  isGate3ArtifactPath,
  CODEX_DECISION_FORMAT,
  parseCodexPortableDecision,
  codexDecisionRefOf,
  routeRequiredItems,
  routeMissingItems,
  gate3EvidenceContextOf,
  gate3SelectionPrerequisites,
  DISTINCT_MODEL_FAMILIES,
  PROBE_PROGRAM_BOUNDARY_LIMITATION,
  gate3SelectionOf,
  gate3PrerequisiteAdmissible,
  gate3EvidenceErrors,
  launchChallengeOf,
  probeConfigurationDigestOf,
  controlObservationOf,
  controlObservationDigestOf,
  crossRunResultsDigestOf,
  CODEX_CONFORMANCE_FORMAT,
  CODEX_PORTABLE_INSTALL_ROUTE,
  isRealDigest,
  parseCodexPortableConformance,
} from "./phase1-gate.ts";
export type {
  Phase1GateId,
  LegKind,
  LegOutcome,
  Phase1DriverId,
  HarnessId,
  HarnessItemSuffix,
  HarnessProvisioningItem,
  ProvisioningItemId,
  ProvisioningDeclaration,
  ProvisioningCheck,
  ProvisioningReport,
  ProvisioningClassification,
  ModelFamily,
  InventoryItemName,
  RequiredRealLeg,
  RequiredLeg,
  DriverRouteOutcome,
  RouteSubjectBase,
  RouteEntry,
  RouteEnumerator,
  LegRecord,
  ProbeLegRoute,
  PrerequisiteClass,
  DetectedItem,
  ProvisioningSnapshot,
  Phase1Pins,
  Phase1RunnerTuple,
  RouteInventory,
  ProbeRouteEvidence,
  ConfinementEvidence,
  ArtifactEvidence,
  LegEvidence,
  LegEvidenceRequirement,
  LegArtifactVerifier,
  LegArtifactVerifiers,
  CodexPortableDecision,
  CodexDecisionRef,
  RouteRequirements,
  Gate3ExercisedRoute,
  Gate3EvidenceContext,
  Gate3Selection,
  EvidencedLeg,
  LaunchWorkerBinding,
  ProbeLaunchBinding,
  LaunchIssuanceRecord,
  CrossRunIssuance,
  ControlObservation,
  HarnessStageEvidence,
  LaunchIssuanceReader,
  CodexPortableConformance,
  CodexInstallRunReceipt,
  CodexInstallRunReader,
} from "./phase1-gate.ts";

export { loadYaml, parseYaml } from "./load-yaml.ts";

export {
  runSelfTest,
  selfTestOne,
  loadFixture,
  fixturePath,
  FIXTURES_DIR,
  type SelfTestResult,
  type SelfTestEntry,
} from "./self-test.ts";

export { createSupervisorMcpMountPoint } from "./registration.ts";
export type {
  LegacySupervisorMcpRegistration,
  LegacySupervisorMcpMountPoint,
  SupervisorHandlerName,
  SupervisorHandlerRequest,
  SupervisorReaderGrant,
  SupervisorHandlerResult,
  SupervisorMcpHandler,
  SupervisorMcpRegistration,
  SupervisorMcpMountPoint,
  SupervisorProgressNotification,
  SupervisorProgressSink,
} from "./registration.ts";

// The IPC control-channel message shapes and the on-disk run-registry format
// (spec section 8.1), shared by the detached supervisor and its clients.
export { IPC_PROTOCOL, MAX_IPC_PAYLOAD_BYTES, encodeIpcFrame, decodeIpcFrame, parseRegistryEntry, serializeRegistryEntry, isRunId, isIpcGateAction, parseDecisionReply } from "./ipc.ts";
export { IPC_MERGE_REFUSAL_CODES, isObjectId, isMergeDestination, isIpcMergeParams, parseIpcMergeParams, parseIpcMergeReply } from "./ipc.ts";
export type { IpcMergeParams, IpcMergeReply, IpcMergeRefusalCode } from "./ipc.ts";
export type {
  IpcFrame,
  IpcProtocol,
  IpcOperationName,
  IpcRequestEnvelope,
  IpcResponseEnvelope,
  IpcProgressNotification,
  IpcCreationAck,
  IpcCreationHandoff,
  IpcDecision,
  IpcDecisionAction,
  IpcGateAction,
  IpcDecisionReply,
  PrivateControlChannel,
  RunRegistryStatus,
  RunRegistryEntry,
} from "./ipc.ts";

// Generated TypeScript types (schemas are the single source of truth).
export type {
  PluginManifest,
  PackManifest,
  PlaybookManifest,
  StarterManifest,
  EvalCase,
  Transcript,
  JournalRecord,
  GroupOutcome,
  CapabilityRecord,
  Catalog,
  HooksManifest,
  McpManifest,
  ProgressCard,
  GateReport,
  Phase0GateReport,
  Phase1GateReport,
  PhaseGateReport,
  Phase0ReviewedGateReport,
  Phase0ReviewRecord,
  Phase1Gate,
  Phase1GateLeg,
  Phase1DriverOutcome,
  Phase1DriverRoute,
  Phase1InventoryItem,
  Phase1FixtureEvidence,
  Phase1ReviewRecord,
  ProbeSubject,
  ProbeReceipt,
  ErrorEnvelope,
  Outcome,
  Grant,
  Budget,
  Approval,
  ProbeReport,
  HarnessToolsRegistry,
} from "./types.ts";
