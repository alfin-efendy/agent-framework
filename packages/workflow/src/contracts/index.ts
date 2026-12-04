// Runtime contracts shared at the package boundary. Wire-facing declarations
// reuse the canonical schema package. OS transports are supplied at composition.

// Fixed limits (sandbox / budget / scheduler agree on these).
export { MAX_NESTING_DEPTH, PER_TREE_AGENT_CAP, MAX_GROUP_ITEMS } from "./limits.ts";

// Durable backend handles, recovery mapping and the dispatch context.
export {
  RECOVERY_UNAVAILABLE,
  hasOperationRecovery,
  hasProviderKey,
  matchesBackendHandle,
} from "./backend-handle.ts";
export type {
  BackendHandle,
  BackendHandleKind,
  OperationBinding, DispatchRecovery, OperationLookup, OperationLookupResult,
  RecoveryMapping,
  DispatchContext,
} from "./backend-handle.ts";

// The per-worker MCP broker transport (result-tool-through-broker).
export type {
  McpBrokerTransport,
  BrokeredCallbackKind,
  BrokeredToolDescriptor,
  BrokeredMount,
  BrokerAuthority,
  BrokerAttemptCredential, BrokerRefusalLedger, BrokerRefusalObserver, BrokerToolObserver,
} from "./broker.ts";
export { createHarnessTurnPolicy, HARNESS_TURN_MAXIMUM_ATTEMPTS, type HarnessTurnDetection, type HarnessTurnPolicy, type RunHarnessTurnPolicy } from "./harness-turn-policy.ts";

// The journal-writer/reader seam.
export type { GroupOutcome, JournalWriter, JournalReader, JournalEntry } from "./journal-writer.ts";

// The cross-run admission authority.
export type {
  AdmissionAuthority, BudgetAuthority,
  AdmissionRequest,
  AdmissionDecision,
  AdmissionRefusal,
  BudgetMode,
  BudgetObservation, BudgetOperation, CapOverrun, AdmissionOptions, AdmissionStore, SourceReading,
} from "./admission.ts";

// The supervisor-owned commit service and writer verification.
export { readOnlyLaunchAssignment } from "./commit-service.ts";
export type {
  CommitService,
  WriterVerification,
  OperationAssignment,
  ReadOnlyLaunchAssignmentInput, MergeJournal,
  PermittedChange,
  ChangeKind,
  CheckerIdentity,
  CandidateCapture, CaptureOutcome, WriterCompletion, WriterFenceWitness, WriterFenceSource,
  VerificationVerdict,
  CommitReceipt,
  CheckerEvidence, ValidatedPayload, PublishedCandidate,
  PublishOutcome,
  MergeRequest,
  MergeOutcome,
  MergeRefusalCode,
} from "./commit-service.ts";

// The cross-model family contract (spec 11): resolver interface, closed vocabulary,
// trusted reply stamp fields, refusal codes and the two shared decision rules.
export {
  MODEL_FAMILIES,
  isModelFamily,
  CROSS_MODEL_STAMP_FIELDS,
  UNKNOWN_FAMILY_STAMP,
  CROSS_MODEL_REFUSAL_PREFIX,
  CROSS_MODEL_REFUSALS,
  crossModelRefusalMessage,
  admitCrossModelPair,
  observeCrossModelReply,
} from "./model-family.ts";
// The attempt-bound probe handoff (production side → exercising side).
export { bindProbeAttemptDispatch, probeHandoffDigest, launcherIssuedSpawn, isVerifiedProbeAttempt, verifyProbeAttempt, probeLaunchBindingOf, probeWorkerPair } from "./probe-handoff.ts";
export { confirmProbeDispatch, verifiesProbeConfirmation } from "./probe-handoff.ts";
// The launcher-owned issuance check (the real launcher's records; finalize reads the durable ones).
export { awaitLauncherCrossRunSeal, awaitLauncherGitAdminSeal, bindLauncherCrossRunObservations, bindLauncherGitAdminObservations,
  controlObservationOfHarnessTurn, createTrustedRegistryRoot, deriveSealedHarnessStage, gate3StepHarnessError,
  launcherIssuanceOf, probeRunController, readLauncherControlObservation, readLauncherIssuance } from "../boundary/os-launcher.ts";
export type { LauncherCrossRunControlEntry as CrossRunControlEntry } from "../boundary/os-launcher.ts";
export type { CreationTokenHookReport, InspectCreationToken, LauncherIssuance, InstanceIssuanceView, IssuedFenceResult, GitAdminTrustedObservation, GitAdminTrialObservation, TrustedHarnessTurnExercise, TrustedProbeProgramHarnessExercise, VerifiedHarnessTurnBootstrap } from "../boundary/os-launcher.ts";
export { observeIssuedFenceResult } from "../boundary/os-launcher.ts";
export type { UnopenedRelease, WorkerJobObserver, WorkerJobProcess, WorkerJobProcesses } from "../boundary/os-launcher.ts";
export type { CrossRunTrustedObservation } from "../boundary/bootstrap-probe.ts";
export type {
  ProbeAttemptRequest, ProbeAttemptWorker, ProbeAttemptLifecycle, ProbeAttempt, ProbeAttemptOutcome, ProbeSessionFactory,
  ProbeHandoffVerdict, IssuanceView, IssuanceOf, ProbeConfirmation,
} from "./probe-handoff.ts";

// GATE-2 route enumeration: the builder from the shipped `AcpRoute` table shape.
export { routeEntriesFromAcpRoutes, checkRouteList, ROUTE_NAME_PATTERN } from "./route-enumeration.ts";
export type { ConfinedRouteRequirements, RouteEntry, RouteEnumerator, RouteSubjectBase } from "./route-enumeration.ts";

export type {
  ModelFamily,
  ModelFamilyResolver,
  CrossModelStamp,
  CrossModelRefusal,
  CrossModelAdmission,
  CrossModelObservation,
} from "./model-family.ts";

// The redaction boundary: the canonical `Redactor` lives in `@afw/compaction`
// (spec §13.1); wave-2 write sites import it directly from there.

// The authenticated local control channel (IPC).
export { receiveIpcRequest, mergeRequestFromIpc, mergeReplyFromOutcome } from "./ipc.ts";
export type {
  IpcMergeParams, IpcMergeReply, IpcMergeRefusalCode,
  IpcPresentation, IpcAuthority, IpcVerification, IpcRequestChannel, IpcRequestContext,
  AddressableIpcTransport,
  IpcClientTransport,
  IpcServerTransport,
  IpcRequest,
  IpcReply,
  IpcNotification,
  IpcRequestHandler,
  IpcPeerIdentity,
  IpcPeerSession,
  IpcEndpointInfo,
  RunHandoff,
  PrivateControlChannel,
  SupervisorHandlerRequest, SupervisorReaderGrant,
} from "./ipc.ts";

// The on-disk run registry.
export {
  RunRegistry,
  RUN_REGISTRY_DIRNAME,
  RUN_REGISTRY_ENTRY_FILENAME,
  GC_PROTECTED_LIFECYCLES,
  isGcProtected,
  runDir,
  runRegistryEntryPath,
} from "./run-registry.ts";
export type {
  RunLifecycle,
  RunRegistryEntry,
  RunRegistryReader,
  RunRegistryWriter,
} from "./run-registry.ts";

export { BrokerAttemptCredentials, brokerObserverBelongsTo, WorkerBroker } from "./broker.ts";
export { JournalAdmissionStore, SharedAdmissionAuthority, replayBudgetObservations } from "./budget-authority.ts";
