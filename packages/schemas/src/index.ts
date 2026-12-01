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
export { verifyCapabilityEvidence, verifyHarnessToolsEvidence, evidenceDigest } from "./evidence.ts";
export { compileAuthorValidator } from "./author-validator.ts";
export { validate, formatErrors, type ValidationResult } from "./validate.ts";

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
  CapabilityRecord,
  Catalog,
  HooksManifest,
  McpManifest,
  ProgressCard,
  GateReport,
  Phase0GateReport,
  Phase1GateReport,
  ErrorEnvelope,
  Outcome,
  Grant,
  Budget,
  Approval,
  ProbeReport,
  HarnessToolsRegistry,
} from "./types.ts";
