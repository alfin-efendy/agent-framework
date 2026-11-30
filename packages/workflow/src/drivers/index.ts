// The driver seam and the eight production drivers plus the in-process `fake`
// driver (spec section 3.2). This barrel is owned by W3-INT: it exports every
// driver, each driver's scripted/recording transport, and the per-driver
// `buildXArgs` argv builder. The co-located capability templates are aggregated by
// `../capability.ts` (the single place the workflow barrel sources templates), so
// they are NOT re-exported here to keep exactly one export of each.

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
} from "./types.ts";

export { FakeDriver } from "./fake.ts";
export type { FakeDriverConfig, FakeResponse } from "./fake.ts";

// --- Native-rung drivers (W3-D1) -------------------------------------------------

export {
  ClaudeCliDriver,
  ScriptedClaudeTransport,
  RecordingClaudeTransport,
  buildClaudeArgs,
  CLAUDE_WIRE_METHOD,
  CLAUDE_SESSION_LOOKUP,
} from "./claude-cli.ts";
export type { ClaudeTransport, ClaudeReply } from "./claude-cli.ts";

export {
  CodexExecDriver,
  RecordingCodexTransport,
  buildCodexArgs,
  CODEX_WIRE_METHOD,
  CODEX_THREAD_LOOKUP,
} from "./codex-exec.ts";
export type { CodexTransport, CodexReply, CodexMode } from "./codex-exec.ts";

export {
  AgyCliDriver,
  RecordingAgyTransport,
  buildAgyArgs,
  agyAuthRequired,
  AGY_WIRE_METHOD,
  AGY_SESSION_LOOKUP,
  AGY_CONSUMER_AUTH_REASON,
} from "./agy-cli.ts";
export type { AgyTransport, AgyReply, AgyAuth } from "./agy-cli.ts";

// --- ACP-primary drivers (W3-D2) -------------------------------------------------

export {
  AcpDriverBase,
  AcpGenericDriver,
  AcpPermissionBroker,
  ScriptedAcpTransport,
  RecordingAcpTransport,
  RecordingAcpPermissionTransport,
  RESULT_TOOL_NAME,
} from "./acp-generic.ts";
export type {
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
} from "./acp-generic.ts";

export {
  OpenCodeDriver,
  RecordingOpenCodeTransport,
  OPENCODE_ROUTES,
} from "./opencode.ts";
export type { OpenCodeRouteName, OpenCodeDriverOptions } from "./opencode.ts";

export {
  HermesDriver,
  RecordingHermesTransport,
  HERMES_ROUTES,
} from "./hermes.ts";
export type { HermesRouteName, HermesDriverOptions } from "./hermes.ts";

// --- Result-tool drivers (W3-D3) -------------------------------------------------

export {
  PiRpcDriver,
  ScriptedPiTransport,
  buildPiArgs,
  piAcpUnsupported,
  PI_ACP_UNSUPPORTED_REASON,
} from "./pi-rpc.ts";
export type { PiTransport, PiReply, PiMode } from "./pi-rpc.ts";

export {
  CopilotDriver,
  ScriptedCopilotTransport,
  buildCopilotArgs,
} from "./copilot.ts";
export type { CopilotTransport, CopilotReply } from "./copilot.ts";
