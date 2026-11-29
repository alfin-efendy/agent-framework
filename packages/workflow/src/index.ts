// @afw/workflow public surface (spec section 9, "The minimal workflow runtime
// slice"). The real architecture, narrowed: the driver seam, the QuickJS-NG
// WebAssembly sandbox, the append-only journal with strict-prefix replay, the
// grant/permission model with the Windows worker execution boundary, the
// worktree manager, the structured-output ladder, the progress card, the run
// supervisor and its MCP handlers, parent-bound child credentials, and the
// library entrypoint.

// Drivers.
export {
  FakeDriver,
  ClaudeCliDriver,
  ScriptedClaudeTransport,
  buildClaudeArgs,
  AcpGenericDriver,
  ScriptedAcpTransport,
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
  AcpTransport,
  AcpPromptReply,
  AcpStructuredMode,
} from "./drivers/index.ts";

// Capability records.
export {
  claudeCliTemplate,
  acpGenericTemplate,
  codexExecTemplate,
  fakeTemplate,
  capabilityTemplates,
  observedExecutionBoundary,
  EXECUTION_BOUNDARY_DEFERRAL,
} from "./capability.ts";
export type { ObservedBoundaryOptions } from "./capability.ts";

// Sandbox.
export { runSandbox, loadQuickJS } from "./sandbox/engine.ts";
export type {
  SandboxHost,
  SandboxOptions,
  SandboxRunResult,
  AgentCall,
  AgentReply,
} from "./sandbox/engine.ts";
export { SANDBOX_PRELUDE } from "./sandbox/prelude.ts";

// Structured output.
export {
  parseStreamJson,
  decodeNativeTerminal,
  decodeNativeStructuredOutput,
  decodeNativeResultText,
} from "./structured/native.ts";
export type { StreamEvent, NativeDecode } from "./structured/native.ts";
export {
  RESULT_TOOL_NAME,
  ResultToolSession,
  envelopeSchema,
} from "./structured/result-tool.ts";
export type {
  ResultToolDescriptor,
  ResultEnvelope,
  SubmitResult,
} from "./structured/result-tool.ts";
export {
  assertAuthorSchemaValid,
  validateAgainstAuthorSchema,
  InvalidAuthorSchemaError,
} from "./structured/author-schema.ts";
export type { AuthorValidationResult } from "./structured/author-schema.ts";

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
} from "./permissions/grant.ts";
export type { Grant, GrantLevel, NetworkMode, ToolRestriction } from "./permissions/grant.ts";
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
  ConfinementObservation,
  ConfinementSpawn,
  ConfinementApplier,
} from "./execution-boundary.ts";

// Worktree.
export { WorktreeManager, RecordingGitRunner } from "./worktree.ts";
export type { GitRunner, GitResult, CreateWorktreeOptions, CreatedWorktree } from "./worktree.ts";

// Progress.
export { renderProgressCard } from "./progress.ts";
export type { ProgressInput, ProgressTaskInput, ProgressAction } from "./progress.ts";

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

// Real, process-backed transports (production; not exercised by offline tests).
export { RealGitRunner, RealClaudeTransport, TransportBoundaryError } from "./transports.ts";
