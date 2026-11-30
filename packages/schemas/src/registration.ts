// The typed registration/mounting contract (spec sections 4, 8.3).
//
// The workflow runtime's supervisor MCP handlers (the `workflow` family) live in
// `@afw/workflow`. The fixture server (`@afw/server`) mounts them. To keep
// neither package depending on the other, the shared type is published here in
// `@afw/schemas` and imported by both: `@afw/workflow` produces a
// `SupervisorMcpRegistration`, and `@afw/server` consumes one via a
// `SupervisorMcpMountPoint`.
//
// Phase 1 extends the Phase-0 two-name contract (spec 8.3):
//   - the family grows to the five always-on tools (`workflow_run`,
//     `workflow_status`, `workflow_result`, `workflow_stop`, `workflow_guide`);
//   - a handler can emit **progress notifications** (for `workflow_result
//     { wait }`), which the Phase-0 contract did not express; and
//   - run creation is a **two-name mount**: a top-level run-creation handler on
//     the trusted control channel (`handlers.workflow_run`) is distinct from the
//     child-only creation handler (`childRunCreation`), which a worker reaches by
//     presenting its parent-bound child credential. A credential-less request is
//     never a fresh top-level caller.
//
// A handler's arguments are validated against the published JSON Schemas (the
// kit's input dialect) before `invoke` runs, so the mount boundary delivers
// already-validated arguments typed as `unknown`; a handler narrows them. The
// result `outcome` is the generated `Outcome` type validated against
// `outcome.schema.json` (and, for a failure, the kit error envelope).

import type { Outcome, ProgressCard } from "./types.ts";

/** The canonical names of the five always-on workflow tools exposed over MCP. */
export type SupervisorHandlerName =
  | "workflow_run"
  | "workflow_status"
  | "workflow_result"
  | "workflow_stop"
  | "workflow_guide";

/**
 * A progress notification emitted by a waiting handler (`workflow_result
 * { wait }`). It carries the rendered progress card; the runtime renders it and
 * the mount relays it verbatim to the waiting client over the progress channel.
 */
export interface SupervisorProgressNotification {
  /** The run the progress belongs to. */
  readonly runId: string;
  /** The rendered status card (validated against `progress.schema.json`). */
  readonly card: ProgressCard;
}

/**
 * The sink the mount provides to a progress-emitting handler so it can stream
 * progress notifications before returning the final result. Absent for handlers
 * that do not emit progress.
 */
export type SupervisorProgressSink = (
  note: SupervisorProgressNotification,
) => void;

/**
 * A request delivered to a supervisor MCP handler. The caller evidence (the
 * run capability, or a parent-bound child credential) is presented separately
 * from the arguments and is never derived from a run id; a request without
 * valid evidence is refused by the runtime (section 8.1). `args` is the value
 * already validated against the handler's `inputSchema`, so it is delivered as
 * `unknown` and narrowed by the handler.
 */
export interface SupervisorHandlerRequest {
  /** The handler name being invoked. */
  readonly name: SupervisorHandlerName;
  /** The tool arguments, already validated against the handler's `inputSchema`. */
  readonly args: unknown;
  /**
   * Caller evidence presented over the control channel or the child-creation
   * endpoint. Absent or invalid evidence is rejected fail-closed. This is a
   * non-secret reference; bearer material never travels in argv, logs or
   * model-visible tool content (section 8.1).
   */
  readonly callerEvidence?: string;
  /**
   * The progress sink, supplied by the mount only to a handler whose
   * `emitsProgress` is true (`workflow_result { wait }`). Calling it streams a
   * progress notification to the waiting client before the final result.
   */
  readonly onProgress?: SupervisorProgressSink;
}

/**
 * The result of a supervisor MCP handler. `outcome` is the generated `Outcome`
 * type (evidence / administrative / failure); a failure carries the kit error
 * envelope.
 */
export interface SupervisorHandlerResult {
  readonly outcome: Outcome;
}

/**
 * One supervisor MCP handler produced by the workflow runtime. The server reads
 * these fields to register the tool (name, title, description, input schema)
 * and routes invocations to `invoke`. `invoke` is called by the mount boundary
 * only after the request's `args` have been validated against `inputSchema`, so
 * a heterogeneous set of handlers is safely callable through one signature.
 */
export interface SupervisorMcpHandler {
  /** The handler/tool name. */
  readonly name: SupervisorHandlerName;
  /** Human-readable title for the tool list. */
  readonly title: string;
  /** Mandatory, non-empty description. */
  readonly description: string;
  /**
   * The tool input schema (portable dialect). Typed as unknown here so the
   * contract does not pull in the JSON Schema type; it is validated at runtime.
   */
  readonly inputSchema: unknown;
  /**
   * Whether this handler streams progress notifications. True for
   * `workflow_result` (the `{ wait }` route); the mount then supplies
   * `onProgress` in the request.
   */
  readonly emitsProgress?: boolean;
  /**
   * For a run-creation handler, which creation route it serves: the top-level
   * run-creation path on the trusted control channel, or the child-only path a
   * worker reaches with its parent-bound child credential (section 8.3).
   */
  readonly creationScope?: "top-level" | "child";
  /** Invoke the handler with a post-validation request, returning a typed result. */
  readonly invoke: (
    request: SupervisorHandlerRequest,
  ) => Promise<SupervisorHandlerResult>;
}

/**
 * The set of supervisor MCP handlers the workflow runtime publishes for a
 * server to mount. The always-on family is the five tools of section 8.3.
 * `workflow_run` and `workflow_status` exist from the minimal Phase-0 route and
 * are always present; `workflow_result`, `workflow_stop`, `workflow_guide` and
 * the distinct `childRunCreation` handler are completed in Phase 1 wave 4
 * (W4-SUP / W4-MCP). They are typed optional so the minimal pre-wave-4 route
 * type-checks, but the mount (W4-MCP) asserts the COMPLETE family — all five
 * tools plus the two-name `childRunCreation` — is present at runtime before it
 * exposes the workflow tools, so a short set is rejected there, never silently
 * mounted. `handlers.workflow_run` is the top-level run-creation handler;
 * `childRunCreation` is the distinct child-only creation handler. `@afw/workflow`
 * returns this; `@afw/server` consumes it.
 */
export interface SupervisorMcpRegistration {
  readonly handlers: {
    readonly workflow_run: SupervisorMcpHandler;
    readonly workflow_status: SupervisorMcpHandler;
    readonly workflow_result?: SupervisorMcpHandler;
    readonly workflow_stop?: SupervisorMcpHandler;
    readonly workflow_guide?: SupervisorMcpHandler;
  };
  /**
   * The child-only run-creation handler, distinct from the top-level
   * `handlers.workflow_run`. A worker presents its parent-bound child credential
   * here; this route cannot reset the nesting depth (sections 6.6, 8.3). Added in
   * wave 4 (optional until then); the mount asserts its presence at runtime.
   */
  readonly childRunCreation?: SupervisorMcpHandler;
}

/**
 * A mount point implemented by the fixture server. The server calls `mount`
 * with the runtime's registration to expose the workflow family over MCP, so
 * the MCP route and the CLI route reach the same supervisor with the same
 * authority checks. The returned handle exposes the progress channel used to
 * relay a waiting handler's notifications to its client.
 */
export interface SupervisorMcpMountPoint {
  mount(registration: SupervisorMcpRegistration): void;
}
