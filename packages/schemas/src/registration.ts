// The typed registration/mounting contract (spec section 4 and 9.4).
//
// The workflow runtime's supervisor MCP handlers (`workflow_run`,
// `workflow_status`) live in `@afw/workflow`. The fixture server (`@afw/server`)
// mounts them. To keep neither package depending on the other, the shared type
// is published here in `@afw/schemas` and imported by both: `@afw/workflow`
// produces a `SupervisorMcpRegistration`, and `@afw/server` consumes one via a
// `SupervisorMcpMountPoint`.
//
// A handler's arguments are validated against the published JSON Schemas (the
// kit's input dialect) before `invoke` runs, so the mount boundary delivers
// already-validated arguments typed as `unknown`; a handler narrows them. The
// result `outcome` is the generated `Outcome` type validated against
// `outcome.schema.json` (and, for a failure, the kit error envelope).

import type { Outcome } from "./types.ts";

/** The canonical names of the supervisor control handlers exposed over MCP. */
export type SupervisorHandlerName = "workflow_run" | "workflow_status";

/**
 * A request delivered to a supervisor MCP handler. The caller evidence (the
 * run capability, or a parent-bound child credential) is presented separately
 * from the arguments and is never derived from a run id; a request without
 * valid evidence is refused by the runtime (section 9.4). `args` is the value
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
   * endpoint. Absent or invalid evidence is rejected fail-closed.
   */
  readonly callerEvidence?: string;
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
  /** Invoke the handler with a post-validation request, returning a typed result. */
  readonly invoke: (
    request: SupervisorHandlerRequest,
  ) => Promise<SupervisorHandlerResult>;
}

/**
 * The set of supervisor MCP handlers the workflow runtime publishes for a
 * server to mount. Keyed by the required handler names, so a registration
 * carries exactly the `workflow_run`/`workflow_status` pair of section 9.4 —
 * neither an empty set nor two handlers of the same name. `@afw/workflow`
 * returns this; `@afw/server` consumes it.
 */
export interface SupervisorMcpRegistration {
  readonly handlers: {
    readonly [Name in SupervisorHandlerName]: SupervisorMcpHandler;
  };
}

/**
 * A mount point implemented by the fixture server. The server calls `mount`
 * with the runtime's registration to expose the supervisor handlers over MCP,
 * so the MCP route and the CLI route reach the same supervisor with the same
 * authority checks.
 */
export interface SupervisorMcpMountPoint {
  mount(registration: SupervisorMcpRegistration): void;
}
