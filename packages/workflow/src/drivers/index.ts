// Public driver contracts, production adapters and argument builders.
// The capability module aggregates their route templates.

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


// --- Native-rung drivers (W3-D1) -------------------------------------------------

export {
  ClaudeCliDriver,
  buildClaudeArgs,
  CLAUDE_WIRE_METHOD,
  CLAUDE_SESSION_LOOKUP,
  CLAUDE_CLI_ROUTES,
} from "./claude-cli.ts";
export type { ClaudeTransport, ClaudeReply } from "./claude-cli.ts";

export {
  CodexExecDriver,
  buildCodexArgs,
  CODEX_WIRE_METHOD,
  CODEX_THREAD_LOOKUP,
  CODEX_EXEC_ROUTES,
} from "./codex-exec.ts";
export type { CodexTransport, CodexReply, CodexMode } from "./codex-exec.ts";

export {
  AgyCliDriver,
  buildAgyArgs,
  agyAuthRequired,
  AGY_WIRE_METHOD,
  AGY_SESSION_LOOKUP,
  AGY_CONSUMER_AUTH_REASON,
  AGY_CLI_ROUTES,
} from "./agy-cli.ts";
export type { AgyTransport, AgyReply, AgyAuth } from "./agy-cli.ts";

// --- ACP-primary drivers (W3-D2) -------------------------------------------------

export {
  AcpDriverBase,
  AcpGenericDriver,
  AcpPermissionBroker,
  RESULT_TOOL_NAME,
  ACP_GENERIC_PEER_ROUTES,
  ACP_GENERIC_ONLY_PEERS,
  ACP_FALLBACK_PEERS,
} from "./acp-generic.ts";
export type {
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
} from "./acp-generic.ts";

export {
  OpenCodeDriver,
  OPENCODE_ROUTES,
} from "./opencode.ts";
export type { OpenCodeRouteName, OpenCodeDriverOptions } from "./opencode.ts";

export {
  HermesDriver,
  HERMES_ROUTES,
} from "./hermes.ts";
export type { HermesRouteName, HermesDriverOptions } from "./hermes.ts";

// --- Result-tool drivers (W3-D3) -------------------------------------------------

export {
  PiRpcDriver,
  buildPiArgs,
  piAcpUnsupported,
  PI_ACP_UNSUPPORTED_REASON,
  PI_RPC_ROUTES,
  piRouteMode,
} from "./pi-rpc.ts";
export type { PiTransport, PiReply, PiMode } from "./pi-rpc.ts";

export {
  CopilotDriver,
  buildCopilotArgs,
  COPILOT_ROUTES,
} from "./copilot.ts";
export type { CopilotTransport, CopilotReply } from "./copilot.ts";

// --- Shipped route tables and the GATE-2 route enumerator (W6-XMV) ---------------

export { DRIVER_ADAPTER_VERSION, routeEntriesFromRows, routeRowOfMode, selectedRouteRowOf } from "./route-table.ts";
export type { DriverRouteRow, SelectedRouteRowAdapter } from "./route-table.ts";
export { driverRouteEnumerator, driverRouteTables, listDriverRoutes } from "./route-enumerator.ts";
export type { WriterOutputSource } from "./dispatch-policy.ts";

// --- The harness's own permission layer for a confined worker (decision D2 / D17 item 7) ---

export {
  NO_SETTING_REASONS,
  confinedLaunchAdditions,
  confinedSettingOf,
  confinedSettings,
  hasVerifiedConfinement,
  withConfinedArgv,
} from "./confined-settings.ts";
export type {
  ArgvSetting,
  ConfigSetting,
  ConfinedAdditions,
  ConfinedConfigEntry,
  ConfinedLaunch,
  ConfinedRouteKey,
  ConfinedSetting,
  ConfinedSettingKind,
  DocumentationBasis,
  HarnessLayer,
  NoSetting,
  NoSettingReason,
  SessionSetting,
} from "./confined-settings.ts";
