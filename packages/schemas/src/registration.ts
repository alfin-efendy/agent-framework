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

import { compileAuthorValidator } from "./author-validator.ts";
import type { PrivateControlChannel } from "./ipc.ts";
import type { Grant, Outcome, ProgressCard } from "./types.ts";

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
  /** The authenticated connection's current reader ceiling. Re-read for every delivery. */
  readonly readerGrant?: () => SupervisorReaderGrant | undefined;
  /** Supplied by the authenticated receiver after verifying the private descriptor. */
  readonly creation?: {
    readonly scope: "top-level" | "child";
    readonly privateReply: PrivateControlChannel;
  } & (
    | { readonly grant: Grant; readonly delegated?: never }
    | { readonly delegated: true; readonly grant?: never }
  );
  /**
   * The progress sink, supplied by the mount only to a handler whose
   * `emitsProgress` is true (`workflow_result { wait }`). Calling it streams a
   * progress notification to the waiting client before the final result.
   */
  readonly onProgress?: SupervisorProgressSink;
}

/** The live authority may be an immutable runtime grant. */
export type SupervisorReaderGrant = Omit<Grant, "tools"> & {
  readonly tools: { readonly allow: readonly string[]; readonly deny: readonly string[] };
};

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

/** The fixture server mounts the original child-creation and status pair. */
export interface LegacySupervisorMcpRegistration {
  readonly handlers: Readonly<Record<"workflow_run" | "workflow_status", SupervisorMcpHandler>>;
  readonly childRunCreation?: never;
}

export interface LegacySupervisorMcpMountPoint {
  mount(registration: LegacySupervisorMcpRegistration): void;
}

const FAMILY = ["workflow_run", "workflow_status", "workflow_result", "workflow_stop", "workflow_guide"] as const;

/** The complete control family and the separately routed child endpoint. */
export interface SupervisorMcpRegistration {
  readonly handlers: Readonly<Record<SupervisorHandlerName, SupervisorMcpHandler>>;
  readonly childRunCreation: SupervisorMcpHandler;
}

export interface SupervisorMcpMountPoint {
  mount(registration: SupervisorMcpRegistration): void;
}

/** Validate a whole family before allowing its owner to publish either route. */
export function createSupervisorMcpMountPoint(
  publish: (registration: SupervisorMcpRegistration) => void,
): SupervisorMcpMountPoint {
  return {
    mount(registration) {
      const family = registration?.handlers;
      if (!family || Object.keys(family).length !== FAMILY.length) throw new Error("incomplete supervisor family");
      function check(handler: SupervisorMcpHandler, name: SupervisorHandlerName, scope?: "top-level" | "child") {
        if (!handler || handler.name !== name || typeof handler.invoke !== "function" ||
            typeof handler.title !== "string" || !handler.title.trim() ||
            typeof handler.description !== "string" || !handler.description.trim() ||
            handler.creationScope !== scope || Boolean(handler.emitsProgress) !== (name === "workflow_result") ||
            (handler.emitsProgress !== undefined && typeof handler.emitsProgress !== "boolean") ||
            typeof handler.inputSchema !== "object" || handler.inputSchema === null || Array.isArray(handler.inputSchema)) {
          throw new Error("invalid supervisor handler " + name);
        }
        const inputSchema = structuredClone(handler.inputSchema);
        const validateArgs = compileAuthorValidator(inputSchema);
        const invoke = handler.invoke;
        return Object.freeze({ ...handler, inputSchema, async invoke(request: SupervisorHandlerRequest) {
          if (request.name !== name || validateArgs(request.args) !== true) throw new Error("invalid supervisor request");
          if (scope && (request.creation?.scope !== scope || typeof request.creation.privateReply?.deliver !== "function")) {
            throw new Error("authenticated private creation route required");
          }
          if (name === "workflow_result" && (request.args as { wait?: unknown } | null)?.wait === true &&
              typeof request.onProgress !== "function") throw new Error("waiting client has no progress channel");
          return invoke(request);
        } });
      }
      const prepared = Object.fromEntries(FAMILY.map(name => {
        if (!Object.hasOwn(family, name)) throw new Error("missing supervisor handler " + name);
        return [name, check(family[name], name, name === "workflow_run" ? "top-level" : undefined)];
      })) as Record<SupervisorHandlerName, SupervisorMcpHandler>;
      const childRunCreation = check(registration.childRunCreation, "workflow_run", "child");
      if (registration.childRunCreation.invoke === family.workflow_run.invoke) throw new Error("child creation requires a distinct handler");
      publish(Object.freeze({ handlers: Object.freeze(prepared), childRunCreation }));
    },
  };
}
