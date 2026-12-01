// @afw/server public surface (spec section 7, "The fixture MCP server").
//
// The minimal MCP endpoint built on `@afw/mcp-kit`: the three proof tools
// (`proof_ping`, `proof_fail`, `proof_catalog`), the non-secret MCP header record,
// the controlled loopback probe, and the mount point through which the workflow
// runtime mounts its supervisor handlers via the registration/mounting contract
// published by `@afw/schemas`.

// The server and its construction.
export {
  AfwServer,
  createAfwServer,
  SERVER_INFO,
  WORKFLOW_FAMILY,
  type AfwServerOptions,
  type ControlChannelContext,
  type CreationAuthority,
} from "./app.ts";

// The launch entry (also this package's `bin`).
export { main, optionsFromEnv } from "./server.ts";

// The three proof tool contracts and the ping sentinel.
export {
  PROOF_CONTRACTS,
  PROOF_TOOL_NAMES,
  PROOF_PING_SENTINEL,
  proofPingContract,
  proofFailContract,
  proofCatalogContract,
} from "./tools.ts";

// The catalog reader used by `proof_catalog`.
export {
  readCatalogBytes,
  catalogOutcome,
  CATALOG_INLINE_BUDGET,
  CATALOG_PREVIEW_CHARS,
  type CatalogBytes,
} from "./catalog.ts";

// The non-secret MCP header record: policy, extraction and the work-root writer.
export {
  looksLikeCredential,
  extractHeader,
  evaluateHeader,
  recordMcpHeader,
  defaultHeaderRecordPath,
  type McpHeader,
  type ObservedHeader,
  type HeaderRecord,
  type RefusedHeaderValue,
  type RecordOptions,
} from "./header-record.ts";

// The initialization-gating transport wrapper.
export {
  observeInitialize,
  type InitializeObserver,
  type InitializeVerdict,
} from "./header-transport.ts";

// The controlled reachable loopback endpoint (G-C network probe).
export { startLoopbackProbe, LOOPBACK_MARKER, type LoopbackProbe } from "./loopback.ts";

// The registration/mounting + progress-notification contract, re-exported from
// `@afw/schemas` so a consumer of the server imports the mount types from one
// place. The full five-tool family (`SupervisorMcpRegistration` + the distinct
// `childRunCreation`) is the Phase-1 contract the server mounts; the legacy pair
// types remain re-exported for callers that still reference them.
export { createSupervisorMcpMountPoint } from "@afw/schemas";
export type {
  SupervisorHandlerName,
  SupervisorHandlerRequest,
  SupervisorHandlerResult,
  SupervisorMcpHandler,
  SupervisorMcpRegistration,
  SupervisorMcpMountPoint,
  SupervisorProgressNotification,
  SupervisorProgressSink,
  LegacySupervisorMcpRegistration,
  LegacySupervisorMcpMountPoint,
} from "@afw/schemas";
