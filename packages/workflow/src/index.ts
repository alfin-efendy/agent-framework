// @afw/workflow public surface (spec section 9, "The minimal workflow runtime
// slice"). The real architecture, narrowed: the driver seam, the QuickJS-NG
// WebAssembly sandbox, the append-only journal with strict-prefix replay, the
// grant/permission model with the Windows worker execution boundary, the
// worktree manager, the structured-output ladder, the progress card, the run
// supervisor and its MCP handlers, parent-bound child credentials, and the
// library entrypoint.

// Production driver contracts and adapters.
export {
  ClaudeCliDriver,
  buildClaudeArgs,
  CLAUDE_WIRE_METHOD,
  CLAUDE_SESSION_LOOKUP,
  CodexExecDriver,
  buildCodexArgs,
  CODEX_WIRE_METHOD,
  CODEX_THREAD_LOOKUP,
  AgyCliDriver,
  buildAgyArgs,
  agyAuthRequired,
  AGY_WIRE_METHOD,
  AGY_SESSION_LOOKUP,
  AGY_CONSUMER_AUTH_REASON,
  AcpDriverBase,
  AcpGenericDriver,
  AcpPermissionBroker,
  OpenCodeDriver,
  OPENCODE_ROUTES,
  HermesDriver,
  HERMES_ROUTES,
  PiRpcDriver,
  buildPiArgs,
  piAcpUnsupported,
  PI_ACP_UNSUPPORTED_REASON,
  CopilotDriver,
  buildCopilotArgs,
} from "./drivers/index.ts";
export type {
  AgentDriver,
  DriverContext,
  DispatchRequest,
  Settlement,
  SettlementOutcome,
  SideEffect,
  CancelResult,
  OutputSource,
  InteractionPolicy,
  AttemptBinding,
  ResultToolReceipt,
  CheckerReceipt,
  WorktreeBinding,
  ClaudeTransport,
  ClaudeReply,
  CodexTransport,
  CodexReply,
  CodexMode,
  AgyTransport,
  AgyReply,
  AgyAuth,
  AcpTransport,
  AcpResultMount,
  AcpPromptReply,
  AcpStructuredMode,
  AcpRoute,
  AcpDriverOptions,
  AcpConfigWant,
  AcpConfigOffer,
  AcpConfigResult,
  AcpPromptHooks,
  PermissionAction,
  AcpPermissionOption,
  AcpPermissionRequest,
  PermissionDecision,
  AcpPermissionBrokerOptions,
  OpenCodeRouteName,
  OpenCodeDriverOptions,
  HermesRouteName,
  HermesDriverOptions,
  PiTransport,
  PiReply,
  PiMode,
  CopilotTransport,
  CopilotReply,
} from "./drivers/index.ts";
// The route metering capability a driver declares by contract (spec 4.3, 6.3).
export type { MeteredRoute, RouteUsageReading } from "./drivers/types.ts";
export { driverRouteName } from "./drivers/types.ts";
export type { RouteLookupRequest, WriterOutputSource } from "./drivers/types.ts";

// Capability records (every production template is aggregated in capability.ts —
// the single place the barrel sources templates — plus the in-process `fake`).
export {
  claudeCliTemplate,
  codexExecTemplate,
  agyCliTemplate,
  acpGenericTemplate,
  opencodeTemplate,
  hermesTemplate,
  piRpcTemplate,
  copilotTemplate,
  fakeTemplate,
  capabilityTemplates,
  EXECUTION_BOUNDARY_DEFERRAL,
  CONFINEMENT_UNIMPLEMENTED_REASON,
  ACP_TRANSPORT_UNIMPLEMENTED_REASON,
} from "./capability.ts";

// Sandbox.
export { runSandbox, loadQuickJS } from "./sandbox/engine.ts";
export type {
  SandboxHost,
  SandboxOptions,
  SandboxRunResult,
  AgentCall,
  WorkflowCall,
  AgentReply,
} from "./sandbox/engine.ts";
export { SANDBOX_PRELUDE } from "./sandbox/prelude.ts";

// Structured output.
export {
  selectRung, settleText, settleNativeTerminal, runRepairRung, hasAuthorSchema, repairAttemptId, extractJsonValue,
  parseStreamJson,
  decodeNativeTerminal,
  decodeNativeStructuredOutput,
  decodeNativeResultText,
} from "./structured/native.ts";
export type { StreamEvent, NativeDecode, RungSelection, RungSettlement, StructuredOutputRung } from "./structured/native.ts";
export {
  RESULT_TOOL_NAME,
  ResultToolSession,
  envelopeSchema, settleResultToolRung,
} from "./structured/result-tool.ts";
export type {
  ResultToolDescriptor,
  ResultEnvelope,
  SubmitResult,
} from "./structured/result-tool.ts";
export {
  assertAuthorSchemaValid,
  validateAgainstAuthorSchema,
  checkAuthorSchemaWellFormed,
  adaptToPortableDialect,
  InvalidAuthorSchemaError,
} from "./structured/author-schema.ts";
export type {
  AuthorValidationResult,
  WellFormedResult,
  PortableSchemaResult,
} from "./structured/author-schema.ts";

// Journal.
export { Journal, InjectedFault, recordsOfKind } from "./journal/journal.ts";

// Permissions.
export {
  intersectGrants,
  intersectPair,
  raisesAbove,
  minLevel,
  minNetwork,
  levelAtLeast,
  grantAllowsWrite,
  readOnlyGrant,
  workspaceWriteGrant,
  PERMISSION_DIMENSIONS,
  strongestEnforcement,
  enforcementAtLeast,
  strongestRequiredEnforcement,
  enforcementMeetsAll,
  canonicalEnforcement,
  canonicalGrant,
  grantCanonicalString,
} from "./permissions/grant.ts";
export type {
  Grant,
  GrantLevel,
  NetworkMode,
  ToolRestriction,
  EnforcementLevel,
  PermissionDimension,
  EnforcementMinima,
  CanonicalGrant,
} from "./permissions/grant.ts";
export { parseProjectPolicy, readProjectPolicy } from "./permissions/policy.ts";

// Execution boundary.
export {
  BoundaryPolicy,
  WindowsJobObjectBoundary,
  BoundaryUnavailableError,
} from "./execution-boundary.ts";
export type {
  WorkerExecutionBoundary,
  BoundaryConfig,
  BoundaryEstablishment,
  WriteDecision,
  EgressDecision,
  ProbeReceipt,
  BrokeredCallback,
  ConfinementSpawn,
  ConfinementApplier,
} from "./execution-boundary.ts";

// The Phase-1 worker-confinement layer (W3-B): the real OS execution-boundary
// launcher, per-worker effective identity, per-worker broker endpoint, the
// launcher-owned bootstrap + cross-run control-denial probe, the trusted fence
// witness, and the verified worker profile.
export * from "./boundary/index.ts";
export { controlDirectoryIdentity, controlFileIdentityFromHandle, inspectControlFile } from "./boundary/os-launcher.ts";
export type { ControlFileIdentity, LauncherCrossRunObservation, LauncherCrossRunObservedReply, RunStoreAccessTargets } from "./boundary/os-launcher.ts";

// Worktree.
export { WorktreeManager } from "./worktree.ts";
export type { CheckoutWriteObserver, GitRunner, GitResult, CreateWorktreeOptions, CreatedWorktree } from "./worktree.ts";

// Progress.
export { renderDurableProgressCard, renderProgressCard } from "./progress.ts";
export type { DurableProgressState, ProgressInput, ProgressTaskInput, ProgressAction } from "./progress.ts";

// Credentials.
export {
  CredentialRegistry,
  mintRunCapability,
  mintChildCredential,
  digestToken,
  digestsEqual,
} from "./supervisor/credentials.ts";
export type { RunCapability, ChildCredential } from "./supervisor/credentials.ts";

// Precedence.
export { resolveModelEffort } from "./supervisor/precedence.ts";
export type {
  Profile,
  PrecedenceRule,
  PrecedenceInputs,
  ResolvedModelEffort,
  ResolvedField,
} from "./supervisor/precedence.ts";

// Supervisor + MCP handlers.
export {
  Supervisor,
  ControlError,
  defaultConcurrencyCap,
} from "./supervisor/supervisor.ts";
export type {
  SupervisorOptions,
  RunRequest,
  RunResult,
  RunStatus,
  DispatchTiming,
  CallProfile,
} from "./supervisor/supervisor.ts";
export { createSupervisorRegistration } from "./supervisor/mcp-handlers.ts";

// Library.
export { WorkflowRuntime, run } from "./library.ts";
export type { RunHandle, LibraryRunOptions } from "./library.ts";

// Runtime contracts and their validating adapters.
export {
  receiveIpcRequest,
  mergeRequestFromIpc,
  mergeReplyFromOutcome,
  MODEL_FAMILIES,
  isModelFamily,
  CROSS_MODEL_STAMP_FIELDS,
  UNKNOWN_FAMILY_STAMP,
  CROSS_MODEL_REFUSAL_PREFIX,
  CROSS_MODEL_REFUSALS,
  crossModelRefusalMessage,
  admitCrossModelPair,
  observeCrossModelReply,
  routeEntriesFromAcpRoutes,
  checkRouteList,
  ROUTE_NAME_PATTERN,
  probeHandoffDigest,
  bindProbeAttemptDispatch,
  launcherIssuedSpawn,
  isVerifiedProbeAttempt,
  verifyProbeAttempt,
  probeLaunchBindingOf,
  probeWorkerPair,
  bindLauncherCrossRunObservations,
  bindLauncherGitAdminObservations,
  awaitLauncherCrossRunSeal,
  awaitLauncherGitAdminSeal,
  controlObservationOfHarnessTurn,
  createTrustedRegistryRoot,
  probeRunController,
  readOnlyLaunchAssignment,
  launcherIssuanceOf,
  createHarnessTurnPolicy,
  deriveSealedHarnessStage,
  gate3StepHarnessError,
  HARNESS_TURN_MAXIMUM_ATTEMPTS,
  readLauncherControlObservation,
  readLauncherIssuance,
  RunRegistry,
  MAX_NESTING_DEPTH,
  PER_TREE_AGENT_CAP,
  MAX_GROUP_ITEMS,
  RECOVERY_UNAVAILABLE,
  hasOperationRecovery,
  hasProviderKey,
  matchesBackendHandle,
  RUN_REGISTRY_DIRNAME,
  RUN_REGISTRY_ENTRY_FILENAME,
  GC_PROTECTED_LIFECYCLES,
  isGcProtected,
  runDir,
  runRegistryEntryPath,
} from "./contracts/index.ts";
export type {
  BackendHandle,
  BackendHandleKind,
  OperationBinding, DispatchRecovery, OperationLookup, OperationLookupResult,
  RecoveryMapping,
  DispatchContext,
  McpBrokerTransport,
  BrokeredCallbackKind,
  BrokeredToolDescriptor,
  BrokeredMount,
  HarnessTurnPolicy,
  HarnessTurnDetection,
  RunHarnessTurnPolicy,
  BrokerAuthority,
  JournalWriter,
  JournalReader,
  JournalEntry,
  GroupOutcome,
  AdmissionAuthority, BudgetAuthority,
  AdmissionRequest,
  AdmissionDecision,
  AdmissionRefusal,
  BudgetMode,
  BudgetObservation, BudgetOperation, CapOverrun, AdmissionOptions, AdmissionStore, SourceReading,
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
  ModelFamily,
  ModelFamilyResolver,
  CrossModelStamp,
  CrossModelRefusal,
  CrossModelAdmission,
  CrossModelObservation,
  RouteEntry,
  RouteEnumerator,
  RouteSubjectBase,
  ConfinedRouteRequirements,
  CrossRunTrustedObservation,
  GitAdminTrustedObservation,
  GitAdminTrialObservation,
  CrossRunControlEntry,
  ProbeAttemptRequest, ProbeAttemptWorker, ProbeAttemptLifecycle, ProbeAttempt, ProbeAttemptOutcome, ProbeSessionFactory,
  ProbeHandoffVerdict, IssuanceView, IssuanceOf, LauncherIssuance,
  CreationTokenHookReport, InspectCreationToken,
  TrustedHarnessTurnExercise, TrustedProbeProgramHarnessExercise, VerifiedHarnessTurnBootstrap,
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
  RunLifecycle,
  RunRegistryEntry,
  RunRegistryReader,
  RunRegistryWriter,
} from "./contracts/index.ts";

// Real, process-backed transports (production; not exercised by offline tests).
export { RealGitRunner, RealClaudeTransport, TransportBoundaryError } from "./transports.ts";

export { WorkerBroker, JournalAdmissionStore, SharedAdmissionAuthority, replayBudgetObservations } from "./contracts/index.ts";
export { BrokerAttemptCredentials, brokerObserverBelongsTo, confirmProbeDispatch, observeIssuedFenceResult, verifiesProbeConfirmation } from "./contracts/index.ts";
export type { BrokerAttemptCredential, BrokerRefusalLedger, BrokerRefusalObserver, BrokerToolObserver, InstanceIssuanceView, ProbeConfirmation,
  IssuedFenceResult, UnopenedRelease, WorkerJobObserver, WorkerJobProcess, WorkerJobProcesses } from "./contracts/index.ts";
export { prepareOperationRecovery, lookupRecordedOperation, readOperationLookup } from "./drivers/operation-recovery.ts";

// --- Wave 2 runtime core ------------------------------------------------------

// Budget ledger: the two contracts, atomic tree/turn admission, ordered observations.
export {
  BudgetLedger,
  standaloneLedger,
  workflowCompatibleLedger,
  RunTopology,
  MemoryAdmissionStore,
  BudgetRefusalError,
} from "./budget/index.ts";
export type {
  BudgetReport,
  LedgerConfig,
  WorkflowLedgerConfig,
  MemoryAdmissionStoreInit,
  ObservedTurnFeed,
} from "./budget/index.ts";

// IPC: the authenticated same-user local control channel + run-registry wiring.
export {
  FrameDecoder,
  attachRegisteredRun,
  localUser,
  serveFramedRequest,
  createInProcessServer,
  createOsLocalTransport,
} from "./ipc/index.ts";
export type {
  IpcFrame,
  ServerAuthenticator,
  RequestLink,
  InProcessServer,
  InProcessServerConfig,
  InProcessClientOptions,
  OsLocalTransport,
  OsLocalTransportConfig,
  OsLocalConnectOptions,
  SessionResolver,
  VerifiedLocalPeer,
  BoundHumanVerifier,
} from "./ipc/index.ts";

// Supervisor-owned commit service + trusted-side writer verification.
export { SupervisorCommitService } from "./commit-service.ts";
export { TrustedWriterVerification } from "./writer-verification.ts";
export {
  ProcessCheckerRunner,
  evidenceDigest,
  passResult,
  failResult,
  unverifiedResult,
} from "./checker-runner.ts";
export type {
  CheckerRunner,
  CheckerInvocation, ImmutableCandidateView,
  CheckerResult,
  CheckerResolution,
  ProcessCheckerOptions,
} from "./checker-runner.ts";

// Journal logical identities + strict-prefix replay + crash recovery.
export {
  logicalCallIdentity,
  childPath,
  effectIdentity,
  assignGroupPositions,
  orderBySequence,
} from "./journal/identities.ts";
export type {
  GroupPosition,
  LogicalPosition,
  SequenceEntry,
} from "./journal/identities.ts";
export {
  planReplay,
  budgetObservationsInOrder,
  replayBudget,
  recoverWrittenEffect,
} from "./journal/replay.ts";
export type {
  CurrentCall,
  ReusedCall,
  ReplayPlan,
  BudgetReplayOwner,
  EffectRecovery,
  RecoveryContext,
} from "./journal/replay.ts";

export { RealPiTransport, RealCopilotTransport } from "./drivers/tool-wire.ts";
export { RealAgyTransport, RealCodexTransport } from "./drivers/native-wire.ts";

// --- Wave 4 surfaces (W4-INT composes them; feature tasks own the sources) -----
//
// The detached supervisor's control surface, the full MCP family, routing and the
// production composition root. These are the symbols the daemon wires together;
// the detached creation surface (`createDetachedRun` / `createDetachedChild`), the
// host-integration ceiling (`registerHostIntegration` / `resolveHostCeiling`) and
// the Answer/Approve decision operations live on the exported `Supervisor` class.

// Scheduler: concurrency floor/ceiling + per-run and per-tree agent caps (spec 6.6).
export { Scheduler, computeConcurrency, AgentCapExceeded, SchedulerAborted } from "./supervisor/scheduler.ts";
export type { AgentCapScope, SchedulerOptions } from "./supervisor/scheduler.ts";

// The cross-run admission owner keyed by the shared turn identity (spec 6.2/6.6).
export { AdmissionOwner } from "./supervisor/admission-owner.ts";
export type { StandaloneTurn, WorkflowCompatibleTurn, TurnConfig } from "./supervisor/admission-owner.ts";

// Persisted needs-input / approval decisions and the authenticated human authority (spec 9.3).
export { PendingDecisions } from "./supervisor/needs-input.ts";
export type { DecisionOutcome, DecisionRefusal, ResolveResult, AnswerValidator, SuspendInput } from "./supervisor/needs-input.ts";
export { DecisionAuthority } from "./supervisor/approval.ts";
export type { AnswerRequest, GateAction, DecisionResult, VerifyRunCapability } from "./supervisor/approval.ts";

// The run-registry writer + terminal-status → lifecycle mapping (spec 8.1).
export { RegistryWriter, lifecycleOf } from "./supervisor/registry-writer.ts";
export type { RunTerminalStatus } from "./supervisor/registry-writer.ts";

// The authenticated IPC control server a detached client reaches the supervisor through (spec 8.1/8.3/8.4).
export { SupervisorIpcServer } from "./supervisor/ipc-server.ts";

// The full always-on `workflow` MCP family (spec 8.3), mounted through the registration contract.
export {
  createSupervisorMcpFamily,
  WORKFLOW_GUIDE_CATALOG,
  WORKFLOW_GUIDE_TOPICS,
  WORKFLOW_GUIDE_DEFAULT_TOPIC,
  workflowGuideBytes,
} from "./supervisor/mcp-handlers.ts";

// Routing precedence split + conflict (spec 6.5).
export { resolveRouting, RoutingConflictError } from "./supervisor/precedence.ts";
export type { ResolvedRouting } from "./supervisor/precedence.ts";

// The production composition root: the detached daemon (spec 8.1/8.4).
export { createWorkflowDaemon, PRODUCTION_DRIVER_IDS } from "./daemon.ts";
export type { WorkflowDaemon, WorkflowDaemonOptions } from "./daemon.ts";

// --- Phase-1 Round C: the trusted composition surface of the gate wiring -------------
// Trusted composition only (the gate's wiring and the `afw daemon` entry); none of
// these is reachable from a client route, and no test double is exported. The Windows
// confinement composition (`boundary/windows/index.ts`) is deliberately NOT re-exported
// here: the wiring and the daemon entry import it directly, so the bun:ffi binding never
// becomes part of this barrel's import graph.

// The shipped route tables and the route enumerator over them (spec 3.2, 12.2).
export {
  CLAUDE_CLI_ROUTES,
  CODEX_EXEC_ROUTES,
  AGY_CLI_ROUTES,
  PI_RPC_ROUTES,
  COPILOT_ROUTES,
  ACP_GENERIC_PEER_ROUTES,
  ACP_GENERIC_ONLY_PEERS,
  ACP_FALLBACK_PEERS,
  piRouteMode,
  selectedRouteRowOf,
  driverRouteEnumerator,
  driverRouteTables,
  listDriverRoutes,
} from "./drivers/index.ts";
export type { DriverRouteRow } from "./drivers/index.ts";

// The trusted routing configuration and the concrete model-family resolver (spec 11).
export {
  ROUTING_LABEL_PATTERN,
  isRoutingLabel,
  OBSERVED_MODEL_PATTERN,
  isObservedModelId,
  TrustedModelFamilyResolver,
  createModelFamilyResolver,
} from "./routing/index.ts";
export type { TrustedRouteLabel, TrustedModelRouting } from "./routing/index.ts";

// The probe-scoped production daemon, its attempt-bound probe sessions and the
// production route resolution (plan phase-1-wave-6-7 section 1.1 item 8).
export {
  createProbeScopedDaemon,
  buildProductionDrivers,
  productionRouteDriver,
  productionRouteLaunches,
  productionRouteResolver,
  executableRevisionOf,
  committedPinnedModels,
  ACP_PEER_EXECUTABLES,
} from "./daemon.ts";
export type { ProductionAcpPeers, ProductionRouteLaunch } from "./daemon.ts";
export { createProbeSessionFactory, probeRunControlChannel, SUPERVISOR_GRANT } from "./supervisor/probe-session.ts";
export { osControlRunControlChannel, type ControlledRun } from "./supervisor/run-control.ts";
export { PROBE_CALL_SCHEMA, probeInjectionToolNames } from "./supervisor/probe-session.ts";
export { probeBrokerRefusals, probeOperationDispatcher, probeOperationObserver, probeUsageLedger, probeWorkerBrokers } from "./supervisor/probe-operations.ts";
export type { ProbeSessionFactoryOptions } from "./supervisor/probe-session.ts";
export { productionDriverContext, releaseConfinedWorker, runRegistryIncarnation } from "./supervisor/confined-dispatch.ts";
export type {
  ConfinedWorkerLauncher,
  ConfinedRoute,
  ConfinedRouteUnavailable,
  ConfinedRouteEvidence,
  ConfinedRelease,
} from "./supervisor/confined-dispatch.ts";
export type { SupervisorMcpFamilyOptions } from "./supervisor/mcp-handlers.ts";

// The review receipt verified against the runtime's own journal, and the merge journal view.
export { JournalReviewVerifier } from "./supervisor/review-receipt.ts";
export { MergeJournalView } from "./commit-service.ts";

// The launcher-owned route exercises and their judges (the bootstrap's harness stage).
export {
  routeExerciseOf,
  routeArgvDigest,
  exercisedRoutes,
  routeExercises,
  exerciseCoverageError,
  diagnosticAccepted,
  httpListeningUrl,
  httpHandshakeAccepted,
} from "./boundary/route-exercise.ts";
export type { RouteExercise, RouteExerciseKind, RouteExerciseChannel, RouteExerciseStep } from "./boundary/route-exercise.ts";
export type { ReadReceipt } from "./execution-boundary.ts";

// --- Phase-1 Round C W67-INSTR: the trusted measurement sources of the GATE-2 instruments ---
// Trusted composition only: the readers over the shipped adapters' own wire record, the
// broker counts, the configuration inspection, the host integration registry and the
// fallback admission trial, the fail-closed absence vocabulary and the exact seams other
// owners supply (none is a test double).
export * from "./instruments/index.ts";
