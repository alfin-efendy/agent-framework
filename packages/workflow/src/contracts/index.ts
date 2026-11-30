// The pure runtime seams every later wave composes against (spec section 1 of the
// Phase-1 plan: "Pure runtime seams", published by W1-CONTRACTS).
//
// Everything re-exported here is PURE TypeScript with NO import of the generated
// `@afw/schemas` types, so this task and W1-SCHEMAS build in parallel without
// importing each other. Where a seam's shape must agree with a schema (the journal
// record, the grant, the commit receipt, the IPC messages), it is defined
// independently and the wave-1 gate checks agreement. The concrete implementations
// land in later waves and are injected at the composition root (W4-INT).

// Fixed limits (sandbox / budget / scheduler agree on these).
export { MAX_NESTING_DEPTH, PER_TREE_AGENT_CAP, MAX_GROUP_ITEMS } from "./limits.ts";

// Durable backend handles, recovery mapping and the dispatch context.
export {
  RECOVERY_UNAVAILABLE,
  hasOperationRecovery,
  hasProviderKey,
} from "./backend-handle.ts";
export type {
  BackendHandle,
  BackendHandleKind,
  RecoveryMapping,
  DispatchContext,
} from "./backend-handle.ts";

// The per-worker MCP broker transport (result-tool-through-broker).
export type {
  McpBrokerTransport,
  BrokeredCallbackKind,
  BrokeredToolDescriptor,
  BrokeredMount,
} from "./broker.ts";

// The journal-writer/reader seam.
export type { JournalWriter, JournalReader, JournalEntry } from "./journal-writer.ts";

// The cross-run admission authority.
export type {
  AdmissionAuthority,
  AdmissionRequest,
  AdmissionDecision,
  AdmissionRefusal,
  BudgetMode,
} from "./admission.ts";

// The supervisor-owned commit service and writer verification.
export type {
  CommitService,
  WriterVerification,
  OperationAssignment,
  PermittedChange,
  ChangeKind,
  CheckerIdentity,
  CandidateCapture,
  VerificationVerdict,
  CommitReceipt,
  PublishOutcome,
  MergeRequest,
  MergeOutcome,
} from "./commit-service.ts";

// The redaction boundary: the canonical `Redactor` lives in `@afw/compaction`
// (spec §13.1); wave-2 write sites import it directly from there.

// The authenticated local control channel (IPC).
export type {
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
} from "./ipc.ts";

// The on-disk run registry.
export {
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
