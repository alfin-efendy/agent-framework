// @afw/workflow public surface (spec section 9, "The minimal workflow runtime
// slice"). The real architecture, narrowed: the driver seam, the QuickJS-NG
// WebAssembly sandbox, the append-only journal with strict-prefix replay, the
// grant/permission model with the Windows worker execution boundary, the
// worktree manager, the structured-output ladder, the progress card, the run
// supervisor and its MCP handlers, parent-bound child credentials, and the
// library entrypoint.

// Drivers (the eight production drivers + the in-process `fake`, each with its
// scripted/recording transport and `buildXArgs`). RESULT_TOOL_NAME is sourced from
// the structured block below, so it is NOT re-exported here.
export {
  FakeDriver,
  ClaudeCliDriver,
  ScriptedClaudeTransport,
  RecordingClaudeTransport,
  buildClaudeArgs,
  CLAUDE_WIRE_METHOD,
  CLAUDE_SESSION_LOOKUP,
  CodexExecDriver,
  RecordingCodexTransport,
  buildCodexArgs,
  CODEX_WIRE_METHOD,
  CODEX_THREAD_LOOKUP,
  AgyCliDriver,
  RecordingAgyTransport,
  buildAgyArgs,
  agyAuthRequired,
  AGY_WIRE_METHOD,
  AGY_SESSION_LOOKUP,
  AGY_CONSUMER_AUTH_REASON,
  AcpDriverBase,
  AcpGenericDriver,
  AcpPermissionBroker,
  ScriptedAcpTransport,
  RecordingAcpTransport,
  RecordingAcpPermissionTransport,
  OpenCodeDriver,
  RecordingOpenCodeTransport,
  OPENCODE_ROUTES,
  HermesDriver,
  RecordingHermesTransport,
  HERMES_ROUTES,
  PiRpcDriver,
  ScriptedPiTransport,
  buildPiArgs,
  piAcpUnsupported,
  PI_ACP_UNSUPPORTED_REASON,
  CopilotDriver,
  ScriptedCopilotTransport,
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
  FakeDriverConfig,
  FakeResponse,
  ClaudeTransport,
  ClaudeReply,
  CodexTransport,
  CodexReply,
  CodexMode,
  AgyTransport,
  AgyReply,
  AgyAuth,
  AcpTransport,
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
  RecordingAcpTransportOptions,
  RecordingAcpPermissionOptions,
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
  TestDoubleBoundary,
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

// Worktree.
export { WorktreeManager, RecordingGitRunner } from "./worktree.ts";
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
  BrokerAuthority,
  JournalWriter,
  JournalReader,
  JournalEntry,
  AdmissionAuthority,
  AdmissionRequest,
  AdmissionDecision,
  AdmissionRefusal,
  BudgetMode,
  BudgetObservation, BudgetOperation, CapOverrun, AdmissionOptions, AdmissionStore, SourceReading,
  CommitService,
  WriterVerification,
  OperationAssignment,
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
  IpcPresentation, IpcAuthority, IpcRequestChannel, IpcRequestContext,
  AddressableIpcTransport,
  IpcClientTransport,
  IpcServerTransport,
  IpcRequest,
  IpcReply,
  IpcNotification,
  IpcRequestHandler,
  IpcPeerIdentity,
  IpcEndpointInfo,
  RunHandoff,
  PrivateControlChannel,
  RunLifecycle,
  RunRegistryEntry,
  RunRegistryReader,
  RunRegistryWriter,
} from "./contracts/index.ts";

// Real, process-backed transports (production; not exercised by offline tests).
export { RealGitRunner, RealClaudeTransport, TransportBoundaryError } from "./transports.ts";

export { WorkerBroker, JournalAdmissionStore, SharedAdmissionAuthority, replayBudgetObservations } from "./contracts/index.ts";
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
} from "./ipc/index.ts";
export type {
  IpcFrame,
  ServerAuthenticator,
  RequestLink,
  InProcessServer,
  InProcessServerConfig,
  InProcessClientOptions,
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
