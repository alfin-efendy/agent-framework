// The fixture MCP server, built on the MCP kit (spec section 7), carrying the
// always-on `workflow` tool family (spec section 8.3).
//
// This is the shipped endpoint that proves `@afw/mcp-kit` end to end over a real
// MCP transport AND mounts the workflow runtime's five always-on supervisor tools
// (`workflow_run`, `workflow_status`, `workflow_result`, `workflow_stop`,
// `workflow_guide`). It declares the three proof tools through the kit's contract
// registry (so the tool list, the computed annotations and the mandatory server
// instructions all come from one declaration), records the non-secret MCP header a
// host sends during initialization, and exposes a mount point through which the
// workflow runtime (W4-SUP) mounts its handlers — via the typed registration/
// mounting contract published by `@afw/schemas`, so the server and the runtime
// never depend on each other (`@afw/server` does NOT import `@afw/workflow`).
//
// Two mount contracts are supported, detected by the registration shape:
//   - The Phase-1 FULL family (`SupervisorMcpRegistration`, carrying the distinct
//     `childRunCreation` endpoint): the five always-on workflow tools. Run creation
//     is a TWO-NAME mount — a top-level run-creation handler
//     (`handlers.workflow_run`, reached on a connection the trusted control channel
//     authorized for top-level creation) is DISTINCT from the child-only creation
//     handler (`childRunCreation`, reached on a per-worker broker connection
//     authorized for child creation). Both answer the single `workflow_run` tool
//     name; the server routes by the connection's authenticated creation authority.
//     A credential-less request is never a fresh top-level caller — it is refused
//     fail-closed, with no handler invoked. `workflow_result { wait }` streams
//     PROGRESS NOTIFICATIONS, and a public workflow route REJECTS a client-supplied
//     selection of a test driver.
//   - The Phase-0 LEGACY pair (`LegacySupervisorMcpRegistration`): the original
//     child-creation + status pair, authenticated by the connection's scoped caller
//     evidence. This remains so the Phase-0 architecture-proof gate keeps mounting
//     its registration unchanged.
//
// Security boundaries this server holds to, each tested:
//   - Initialization only proceeds when the header is accepted AND persisted;
//     a refusal or write failure returns a value-free protocol error (the client
//     cannot proceed) and establishes no session.
//   - A mounted supervisor handler reaches `invoke` only through a mount that was
//     validated whole, with a compiled, portable input-schema validator, and only
//     ever runs after its arguments validate. Its caller evidence and creation
//     authority come from the connection's authenticated control-channel context —
//     never from the MCP header, the tool arguments or the record — so a
//     credential-less call is refused fail-closed.
//   - Every built-in call validates against its advertised schema, and every
//     mounted outcome (and every progress card) is validated before it is
//     serialized; an invalid result or a thrown handler becomes a value-free
//     internal failure envelope, and an invalid card is dropped.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type ServerNotification,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import {
  ContractRegistry,
  computeAnnotations,
  evidenceOutcome,
  failureOutcome,
  makeErrorEnvelope,
  lintInputSchema,
  sha256,
  assertOutcome,
  assertErrorEnvelope,
  type Outcome,
} from "@afw/mcp-kit";
import { createSupervisorMcpMountPoint, validate } from "@afw/schemas";
import type {
  LegacySupervisorMcpRegistration,
  SupervisorHandlerName,
  SupervisorHandlerRequest,
  SupervisorMcpHandler,
  SupervisorMcpMountPoint,
  SupervisorMcpRegistration,
  SupervisorProgressNotification,
  SupervisorProgressSink,
} from "@afw/schemas";
import { PROOF_CONTRACTS, PROOF_PING_SENTINEL, proofCatalogContract } from "./tools.ts";
import { catalogOutcome } from "./catalog.ts";
import {
  extractHeader,
  recordMcpHeader,
  type HeaderRecord,
  type ObservedHeader,
} from "./header-record.ts";
import { observeInitialize } from "./header-transport.ts";

/** Server identity reported to the host during initialization. */
export const SERVER_INFO = { name: "afw-fixture-server", version: "0.0.0" } as const;

/** The five always-on workflow tools the runtime mounts over MCP (spec section 8.3). */
export const WORKFLOW_FAMILY: readonly SupervisorHandlerName[] = [
  "workflow_run",
  "workflow_status",
  "workflow_result",
  "workflow_stop",
  "workflow_guide",
];

/** The Phase-0 legacy pair (the child-creation + status handlers). */
type LegacyHandlerName = "workflow_run" | "workflow_status";
const LEGACY_HANDLER_NAMES: readonly LegacyHandlerName[] = ["workflow_run", "workflow_status"];

/**
 * The MCP effects declared per workflow tool, driving the computed annotations.
 * Creation and cancellation are writes; status/result/guide are reads.
 */
const WORKFLOW_EFFECTS: Readonly<Record<SupervisorHandlerName, readonly string[]>> = {
  workflow_run: ["write", "network"],
  workflow_status: ["read"],
  workflow_result: ["read"],
  workflow_stop: ["write"],
  workflow_guide: ["read"],
};

/**
 * Reserved test-driver identities that a public MCP route never selects. The
 * `fake` driver is the test driver (spec section 3.1); `test:`/`recording:`
 * qualifiers name a test transport. The test driver is reachable only through
 * trusted service configuration (the detached-client proof), never a client
 * request on a public route (spec section 8.3).
 */
const RESERVED_TEST_DRIVER_IDS: ReadonlySet<string> = new Set(["fake"]);
const RESERVED_TEST_SELECTION_PREFIXES: readonly string[] = ["test:", "recording:"];

/**
 * The argument keys through which a client could steer a run onto a driver,
 * harness or model. A qualified `model` may be `harness:model`, so its harness
 * segment is also checked. A prompt or other free-text field is never scanned, so
 * a prompt that merely mentions a word is not a false positive.
 */
const DRIVER_SELECTION_KEYS: ReadonlySet<string> = new Set(["driver", "harness", "model"]);

/** True when a selector value names a reserved test driver/harness/transport. */
function namesReservedTestDriver(value: string): boolean {
  const v = value.trim().toLowerCase();
  if (v.length === 0) return false;
  if (RESERVED_TEST_DRIVER_IDS.has(v)) return true;
  const harnessSegment = v.includes(":") ? v.slice(0, v.indexOf(":")) : v;
  if (RESERVED_TEST_DRIVER_IDS.has(harnessSegment)) return true;
  return RESERVED_TEST_SELECTION_PREFIXES.some((prefix) => v.startsWith(prefix));
}

/**
 * True when the request arguments attempt, at any nesting depth, to select a
 * reserved test driver through a driver/harness/model field. Only those selector
 * keys are inspected, so free-text fields never trigger a false positive.
 */
function requestsReservedTestDriver(args: unknown): boolean {
  if (Array.isArray(args)) return args.some(requestsReservedTestDriver);
  if (args !== null && typeof args === "object") {
    for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
      if (DRIVER_SELECTION_KEYS.has(key) && typeof value === "string" && namesReservedTestDriver(value)) {
        return true;
      }
      if (requestsReservedTestDriver(value)) return true;
    }
  }
  return false;
}

/** A compiled JSON Schema validator over tool arguments. */
type ArgumentValidator = (input: unknown) => { valid: boolean; errorMessage?: string };

/** A mounted legacy supervisor handler with its already-compiled argument validator. */
interface MountedEntry {
  readonly handler: SupervisorMcpHandler;
  readonly validate: ArgumentValidator;
}

/**
 * The private, per-request progress relay the server builds from the MCP request
 * context (its progress token and the handler's notification sink). It forwards a
 * supervisor progress notification to the waiting client; it is absent when the
 * client did not request progress (no progress token).
 */
type ProgressRelay = (note: SupervisorProgressNotification) => void;

/**
 * The creation authority a trusted control channel binds to a connection. It is
 * NEVER derived from a run id, the MCP header or the tool arguments. The
 * `scope` selects which of the two run-creation handlers the single `workflow_run`
 * tool routes to; the `grant` is the receiver-derived ceiling; the `privateReply`
 * is the authenticated channel the minted run capability is delivered on.
 */
export type CreationAuthority = NonNullable<SupervisorHandlerRequest["creation"]>;

/**
 * The authenticated control-channel context a connection is bound to. It carries
 * the scoped caller evidence (a run capability or a parent-bound child credential)
 * and/or the creation authority that the trusted control channel established out
 * of band — never from the MCP header, the tool arguments or any record. A
 * connection without a context (for example a plain stdio launch) presents no
 * evidence and no creation authority, so run creation is refused fail-closed and a
 * run-scoped call is refused by the real handler.
 */
export interface ControlChannelContext {
  /** The scoped caller evidence for run-scoped supervisor calls on this connection, if any. */
  readonly callerEvidence?: string;
  /** The authority to create runs on this connection (top-level or child), if any. */
  readonly creation?: CreationAuthority;
}

/** Options for an `AfwServer`. */
export interface AfwServerOptions {
  /** The catalog.json `proof_catalog` reads (byte-parity reader); trusted config. */
  readonly catalogPath?: string;
  /** Where the non-secret header record is written; defaults to a work-root path. */
  readonly headerRecordPath?: string;
  /** A short name used to derive the default work-root record path. */
  readonly recordName?: string;
  /** Called with every recorded header (accepted or refused). */
  readonly onHeaderRecord?: (record: HeaderRecord) => void;
  /** Advertise the independently authorized child endpoint in the installed process. */
  readonly exposeChildCreation?: boolean;
}

/** Turn a kit outcome into an MCP tool-call result (failures set `isError`). */
function toCallToolResult(outcome: Outcome): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(outcome) }],
    structuredContent: outcome as unknown as Record<string, unknown>,
    isError: outcome.kind === "failure",
  };
}

/** A value-free internal failure envelope (leaks neither arguments nor a cause). */
function internalFailure(): Outcome {
  return failureOutcome(
    makeErrorEnvelope({
      code: "afw_handler_internal_error",
      message: "the handler did not return a valid outcome",
      remediation:
        "Report this as a server defect; a handler violated the outcome contract or threw.",
      retriable: false,
    }),
  );
}

/** True when `outcome` is a schema-valid outcome (a failure's remediation non-blank). */
function isValidOutcome(outcome: unknown): outcome is Outcome {
  try {
    assertOutcome(outcome);
    if ((outcome as { kind?: unknown }).kind === "failure") {
      assertErrorEnvelope((outcome as { error?: unknown }).error);
    }
    return true;
  } catch {
    return false;
  }
}

/** True when a registration carries the distinct child-creation endpoint (the full family). */
function isFullRegistration(
  registration: SupervisorMcpRegistration | LegacySupervisorMcpRegistration,
): registration is SupervisorMcpRegistration {
  return (
    registration !== null &&
    typeof registration === "object" &&
    Object.hasOwn(registration, "childRunCreation") &&
    (registration as { childRunCreation?: unknown }).childRunCreation != null
  );
}

/**
 * The fixture server. One instance owns a kit contract registry (the three proof
 * tools), the mounted supervisor family (the Phase-1 full family or the Phase-0
 * legacy pair), the header recorder and one MCP `Server`. It is a
 * `SupervisorMcpMountPoint`: the runtime calls `mount` with its registration
 * before the server is connected, and the mounted handlers then appear in the tool
 * list and route through the same dispatch.
 */
export class AfwServer implements SupervisorMcpMountPoint {
  private readonly registry = new ContractRegistry();
  private readonly validator = new AjvJsonSchemaValidator();
  private readonly proofValidators = new Map<string, ArgumentValidator>();
  private readonly options: AfwServerOptions;
  /** The validated/prepared full family, published only after a whole, valid mount. */
  private prepared: SupervisorMcpRegistration | undefined;
  /** A compiled MCP-layer argument validator per advertised full-family schema. */
  private supervisorValidators = new Map<string, ArgumentValidator>();
  /** The shared mount point that validates a whole full family before publishing it. */
  private readonly mountEntry: SupervisorMcpMountPoint = createSupervisorMcpMountPoint(
    (registration) => this.install(registration),
  );
  /** The Phase-0 legacy pair, mounted when a legacy registration is supplied. */
  private readonly legacyMounted = new Map<LegacyHandlerName, MountedEntry>();
  private lastHeaderRecord: HeaderRecord | undefined;
  private connected = false;

  constructor(options: AfwServerOptions = {}) {
    this.options = options;
    this.registry.registerAll(PROOF_CONTRACTS);
    // Precompile a validator per built-in tool so every built-in call is validated
    // against its advertised schema after alias handling.
    for (const def of this.registry.definitions()) {
      this.proofValidators.set(
        def.name,
        this.validator.getValidator(def.inputSchema as never) as ArgumentValidator,
      );
    }
  }

  /** The configured default catalog path, if any. */
  get catalogPath(): string | undefined {
    return this.options.catalogPath;
  }

  /** The most recently recorded header, or undefined before any handshake. */
  get headerRecord(): HeaderRecord | undefined {
    return this.lastHeaderRecord;
  }

  /** A typed mount point handle for the runtime to mount its handlers through. */
  mountPoint(): SupervisorMcpMountPoint {
    return { mount: (registration) => this.mount(registration) };
  }

  /**
   * Mount the workflow runtime's supervisor MCP handlers. The registration shape
   * selects the contract: a registration carrying `childRunCreation` is the
   * Phase-1 full family (validated whole by the `@afw/schemas` mount contract, then
   * each advertised schema linted and compiled here); any other registration is the
   * Phase-0 legacy child-creation + status pair. Every check runs BEFORE the live
   * state changes and the family is published together, so a rejected mount leaves
   * the prior tool list and dispatch behavior intact and no half-mounted handler is
   * ever callable. Mounting is only allowed before connect.
   */
  mount(registration: SupervisorMcpRegistration | LegacySupervisorMcpRegistration): void {
    if (this.connected) {
      throw new Error("supervisor handlers must be mounted before the server is connected");
    }
    if (isFullRegistration(registration)) {
      this.mountEntry.mount(registration);
    } else {
      this.mountLegacy(registration);
    }
  }

  /**
   * The publish callback the schemas mount point calls with the validated,
   * re-wrapped full-family registration. It lints and compiles every advertised
   * schema before touching live state, so a non-portable or non-compiling schema
   * (or a collision with a built-in proof tool) rejects the whole mount atomically.
   */
  private install(registration: SupervisorMcpRegistration): void {
    for (const name of WORKFLOW_FAMILY) {
      if (this.registry.has(name)) {
        throw new Error(`"${name}" collides with a built-in proof tool`);
      }
    }
    const validators = new Map<string, ArgumentValidator>();
    const compile = (handler: SupervisorMcpHandler, key: string): void => {
      const schema = handler.inputSchema;
      const violations = lintInputSchema(schema, `#/handlers/${key}/inputSchema`);
      if (violations.length > 0) {
        const lines = violations.map((v) => `  ${v.path}: ${v.message}`).join("\n");
        throw new Error(`handler "${key}" inputSchema is not portable:\n${lines}`);
      }
      try {
        validators.set(key, this.validator.getValidator(schema as never) as ArgumentValidator);
      } catch (err) {
        throw new Error(`handler "${key}" inputSchema did not compile: ${(err as Error).message}`);
      }
    };
    for (const name of WORKFLOW_FAMILY) compile(registration.handlers[name], name);
    // The child-creation handler shares the `workflow_run` tool name but has its
    // own advertised schema; key its validator apart.
    compile(registration.childRunCreation, "workflow_run@child");

    // Publish atomically. No check runs here, so the live state never observes a
    // partial mount.
    this.prepared = registration;
    this.supervisorValidators = validators;
  }

  /**
   * Mount the Phase-0 legacy child-creation + status pair. The registration must
   * carry EXACTLY the `workflow_run`/`workflow_status` pair (no missing, extra or
   * mis-keyed handler), each a well-formed descriptor whose portable input schema
   * compiles. Every check — including compiling both validators — runs BEFORE the
   * live map changes, so a rejected mount leaves the prior behavior intact.
   */
  private mountLegacy(registration: LegacySupervisorMcpRegistration): void {
    const handlers = (registration as { handlers?: unknown }).handlers;
    if (!handlers || typeof handlers !== "object" || Array.isArray(handlers)) {
      throw new Error("registration.handlers must be an object of supervisor handlers");
    }
    const keys = Object.keys(handlers as Record<string, unknown>).sort();
    const expected = [...LEGACY_HANDLER_NAMES].sort();
    if (keys.length !== expected.length || !expected.every((n, i) => keys[i] === n)) {
      throw new Error(
        `registration must carry exactly {${expected.join(", ")}}, but has {${keys.join(", ")}}`,
      );
    }

    const prepared: [LegacyHandlerName, MountedEntry][] = [];
    for (const name of LEGACY_HANDLER_NAMES) {
      const handler = (handlers as Record<string, SupervisorMcpHandler>)[name];
      if (!handler || typeof handler !== "object") {
        throw new Error(`registration is missing the required "${name}" handler`);
      }
      if (handler.name !== name) {
        throw new Error(`handler for "${name}" declares a mismatched name "${handler.name}"`);
      }
      if (handler.creationScope !== undefined && (name !== "workflow_run" || handler.creationScope !== "child")) {
        throw new Error("legacy run creation is child-only");
      }
      if (typeof handler.title !== "string" || handler.title.trim().length === 0) {
        throw new Error(`handler "${name}" must carry a non-empty title`);
      }
      if (typeof handler.description !== "string" || handler.description.trim().length === 0) {
        throw new Error(`handler "${name}" must carry a non-empty description`);
      }
      if (typeof handler.invoke !== "function") {
        throw new Error(`handler "${name}" must carry a callable invoke`);
      }
      if (this.registry.has(name)) {
        throw new Error(`"${name}" collides with a built-in proof tool`);
      }
      const schema = handler.inputSchema;
      if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
        throw new Error(`handler "${name}" must carry an object input schema (none may be omitted)`);
      }
      const violations = lintInputSchema(schema, `#/handlers/${name}/inputSchema`);
      if (violations.length > 0) {
        const lines = violations.map((v) => `  ${v.path}: ${v.message}`).join("\n");
        throw new Error(`handler "${name}" inputSchema is not portable:\n${lines}`);
      }
      let validate: ArgumentValidator;
      try {
        validate = this.validator.getValidator(schema as never) as ArgumentValidator;
      } catch (err) {
        throw new Error(`handler "${name}" inputSchema did not compile: ${(err as Error).message}`);
      }
      prepared.push([name, { handler, validate }]);
    }

    for (const [name, entry] of prepared) this.legacyMounted.set(name, entry);
  }

  /** True when the named workflow/legacy handler is mounted and callable. */
  hasHandler(name: string): boolean {
    if (this.prepared !== undefined && ((WORKFLOW_FAMILY as readonly string[]).includes(name) ||
        (this.options.exposeChildCreation && name === "workflow_create_child"))) {
      return true;
    }
    return this.legacyMounted.has(name as LegacyHandlerName);
  }

  /** Pick the `workflow_run` handler/schema route a connection is authorized for. */
  private runHandlerFor(context: ControlChannelContext): SupervisorMcpHandler | undefined {
    if (!this.prepared) return undefined;
    return context.creation?.scope === "child"
      ? this.prepared.childRunCreation
      : this.prepared.handlers.workflow_run;
  }

  /**
   * The full MCP tool list for a connection: the proof tools, then the mounted
   * workflow tools. With the full family, the single `workflow_run` tool advertises
   * the schema of the creation route the connection is authorized for (the child
   * schema on a child-creation connection, the top-level schema otherwise). With
   * the legacy pair, the two Phase-0 tools are listed.
   */
  toolList(context: ControlChannelContext = {}): Tool[] {
    const proof: Tool[] = this.registry.definitions().map((d) => ({
      name: d.name,
      title: d.title,
      description: d.description,
      inputSchema: d.inputSchema,
      annotations: d.annotations,
    }));
    if (this.prepared) {
      const prepared = this.prepared;
      const supervisor: Tool[] = WORKFLOW_FAMILY.map((name) => {
        const handler =
          name === "workflow_run" && !this.options.exposeChildCreation
            ? (this.runHandlerFor(context) as SupervisorMcpHandler)
            : prepared.handlers[name];
        return {
          name,
          title: handler.title,
          description: handler.description,
          inputSchema: handler.inputSchema as Tool["inputSchema"],
          annotations: computeAnnotations(handler.title, WORKFLOW_EFFECTS[name]),
        };
      });
      if (this.options.exposeChildCreation) {
        const child = prepared.childRunCreation;
        supervisor.push({
          name: "workflow_create_child", title: child.title, description: child.description,
          inputSchema: child.inputSchema as Tool["inputSchema"],
          annotations: computeAnnotations(child.title, WORKFLOW_EFFECTS.workflow_run),
        });
      }
      return [...proof, ...supervisor];
    }
    if (this.legacyMounted.size > 0) {
      const legacy: Tool[] = [...this.legacyMounted.values()].map(({ handler: h }) => ({
        name: h.name,
        title: h.title,
        description: h.description,
        inputSchema: h.inputSchema as Tool["inputSchema"],
        annotations: computeAnnotations(h.title, ["write", "network"]),
      }));
      return [...proof, ...legacy];
    }
    return proof;
  }

  /**
   * The mandatory, non-empty server instructions. Built from the kit registry (the
   * outcome contract plus the proof tools) and extended with a line per mounted
   * supervisor handler, so the instructions always describe the live tool surface.
   */
  instructions(): string {
    const base = this.registry.instructions();
    const describe = (handlers: SupervisorMcpHandler[]): string => {
      const lines = handlers.map(
        (h) => `- ${h.name} (${h.title}): ${h.description} [supervisor control handler]`,
      );
      return `${base}\n\nSupervisor control handlers (mounted by the workflow runtime):\n${lines.join("\n")}`;
    };
    if (this.prepared) {
      const prepared = this.prepared;
      const handlers = describe(WORKFLOW_FAMILY.map((name) => prepared.handlers[name]));
      return this.options.exposeChildCreation
        ? handlers + "\n- workflow_create_child starts a child run on the authenticated worker route."
        : handlers;
    }
    if (this.legacyMounted.size > 0) {
      return describe([...this.legacyMounted.values()].map(({ handler }) => handler));
    }
    return base;
  }

  /**
   * Dispatch one tool call to its handler and return the kit outcome. A built-in
   * proof tool has its arguments validated against its advertised schema (after
   * alias handling) and then runs; a mounted full-family workflow tool is routed
   * through `runWorkflowTool`; a legacy handler is routed through
   * `runLegacyHandler`. An unknown tool returns a failure outcome.
   */
  async callTool(
    name: string,
    rawArgs: Record<string, unknown>,
    context: ControlChannelContext = {},
    relayProgress?: ProgressRelay,
  ): Promise<Outcome> {
    if (this.registry.has(name)) {
      const args = this.registry.applyAliases(name, rawArgs);
      const check = this.proofValidators.get(name)?.(args);
      if (check && !check.valid) {
        return failureOutcome(
          makeErrorEnvelope({
            code: "afw_invalid_arguments",
            message: `arguments for "${name}" did not validate against its schema`,
            remediation: `Call "${name}" with arguments matching its inputSchema (see tools/list).`,
            retriable: false,
          }),
        );
      }
      return this.runProofTool(name, args);
    }
    if (this.prepared && this.options.exposeChildCreation && name === "workflow_create_child") {
      return this.runWorkflowTool("workflow_run", rawArgs, context, relayProgress, "child");
    }
    if (this.prepared && (WORKFLOW_FAMILY as readonly string[]).includes(name)) {
      if (this.options.exposeChildCreation && name === "workflow_run") {
        return this.runWorkflowTool("workflow_run", rawArgs, context, relayProgress, "top-level");
      }
      return this.runWorkflowTool(name as SupervisorHandlerName, rawArgs, context, relayProgress);
    }
    const legacy = this.legacyMounted.get(name as LegacyHandlerName);
    if (legacy) {
      return this.runLegacyHandler(legacy, rawArgs, context);
    }
    return failureOutcome(
      makeErrorEnvelope({
        code: "afw_unknown_tool",
        message: `no tool named "${name}" is registered on this server`,
        remediation: "Call tools/list to see the available tools, then call a listed tool.",
        retriable: false,
      }),
    );
  }

  private runProofTool(name: string, _args: Record<string, unknown>): Outcome {
    switch (name) {
      case "proof_ping":
        return evidenceOutcome({
          evidenceLevel: "verified",
          value: { token: PROOF_PING_SENTINEL },
          hashes: [sha256(PROOF_PING_SENTINEL)],
        });
      case "proof_fail":
        return failureOutcome(
          makeErrorEnvelope({
            code: "afw_proof_fail",
            message: "proof_fail always fails, to exercise the failure path over the wire",
            remediation:
              "This tool proves the failure path and envelope validation; call proof_ping for a successful evidence outcome.",
            retriable: false,
          }),
        );
      case "proof_catalog":
        // Bound to the catalog selected by trusted installation configuration; the
        // tool takes no path argument, so a caller cannot steer the reader.
        return catalogOutcome(this.catalogPath);
      default:
        return failureOutcome(
          makeErrorEnvelope({
            code: "afw_unhandled_tool",
            message: `the proof tool "${name}" has no handler`,
            remediation: "Report this as a server defect; the contract and handler have drifted.",
            retriable: false,
          }),
        );
    }
  }

  /**
   * Route and invoke one full-family workflow tool. Creation is the two-name mount:
   * `workflow_run` is routed to the top-level or child-creation handler by the
   * connection's authenticated creation authority, and a connection with no
   * creation authority is refused fail-closed (a credential-less request is never
   * a fresh top-level caller). The other four tools route to the family handler
   * with the connection's scoped caller evidence. Arguments are validated against
   * the routed handler's advertised schema, a client-supplied test-driver
   * selection is rejected, and only then is the handler invoked.
   */
  private async runWorkflowTool(
    name: SupervisorHandlerName,
    rawArgs: Record<string, unknown>,
    context: ControlChannelContext,
    relayProgress: ProgressRelay | undefined,
    requiredScope?: CreationAuthority["scope"],
  ): Promise<Outcome> {
    const prepared = this.prepared;
    if (!prepared) {
      return internalFailure();
    }

    let handler: SupervisorMcpHandler;
    let validatorKey: string;
    let creation: CreationAuthority | undefined;
    if (name === "workflow_run") {
      const scope = context.creation?.scope;
      if (scope === undefined || (requiredScope && scope !== requiredScope)) {
        // Fail-closed: run creation requires authenticated creation authority on
        // the control channel. A credential-less MCP request cannot create a run.
        return failureOutcome(
          makeErrorEnvelope({
            code: "afw_unauthorized",
            message: "workflow_run requires an authenticated creation authority on the control channel",
            remediation:
              "Create a run through the trusted control channel (top-level) or the parent-bound child-creation endpoint; a credential-less MCP request is never a fresh top-level caller.",
            retriable: false,
          }),
        );
      }
      handler = this.runHandlerFor(context) as SupervisorMcpHandler;
      validatorKey = scope === "child" ? "workflow_run@child" : "workflow_run";
      creation = context.creation;
    } else {
      handler = prepared.handlers[name];
      validatorKey = name;
    }

    // MCP-layer schema validation against the routed handler's advertised schema.
    const check = this.supervisorValidators.get(validatorKey)?.(rawArgs);
    if (check && !check.valid) {
      return failureOutcome(
        makeErrorEnvelope({
          code: "afw_invalid_arguments",
          message: `arguments for "${name}" did not validate against its schema`,
          remediation: `Call "${name}" with arguments matching its inputSchema (see tools/list).`,
          retriable: false,
        }),
      );
    }

    // Reject a client-supplied test-driver selection on this public route. The
    // test driver is reachable only through trusted service configuration.
    if (requestsReservedTestDriver(rawArgs)) {
      return failureOutcome(
        makeErrorEnvelope({
          code: "afw_test_driver_forbidden",
          message: "a public workflow route cannot select a test driver",
          remediation:
            "Select a production harness/model; the test driver is reachable only through trusted service configuration, never a client request on a public route.",
          retriable: false,
        }),
      );
    }

    const request: SupervisorHandlerRequest = {
      name: name === "workflow_run" ? "workflow_run" : name,
      args: rawArgs,
      ...(context.callerEvidence !== undefined ? { callerEvidence: context.callerEvidence } : {}),
      ...(creation !== undefined ? { creation } : {}),
      ...(handler.emitsProgress ? { onProgress: this.makeProgressSink(relayProgress) } : {}),
    };

    return this.invokeAndValidate(handler, request);
  }

  /**
   * Invoke a mounted legacy handler (Phase-0 behavior): validate the arguments
   * against the compiled schema, then invoke with the connection's scoped caller
   * evidence. A handler never runs without validation, and absent evidence is
   * passed through as absent so the real handler refuses fail-closed.
   */
  private async runLegacyHandler(
    entry: MountedEntry,
    rawArgs: Record<string, unknown>,
    context: ControlChannelContext,
  ): Promise<Outcome> {
    const check = entry.validate(rawArgs);
    if (!check.valid) {
      return failureOutcome(
        makeErrorEnvelope({
          code: "afw_invalid_arguments",
          message: `arguments for "${entry.handler.name}" did not validate against its schema`,
          remediation: `Call "${entry.handler.name}" with arguments matching its inputSchema (see tools/list).`,
          retriable: false,
        }),
      );
    }
    return this.invokeAndValidate(entry.handler, {
      name: entry.handler.name,
      args: rawArgs,
      ...(context.callerEvidence !== undefined ? { callerEvidence: context.callerEvidence } : {}),
    });
  }

  /**
   * Invoke a handler with an already-prepared request and validate its outcome.
   * Anything that is not a valid outcome (or a failure with a blank remediation),
   * and any thrown handler, becomes a value-free internal failure envelope.
   */
  private async invokeAndValidate(
    handler: SupervisorMcpHandler,
    request: SupervisorHandlerRequest,
  ): Promise<Outcome> {
    let outcome: unknown;
    try {
      const result = await handler.invoke(request);
      outcome = result?.outcome;
    } catch {
      return internalFailure();
    }
    if (!isValidOutcome(outcome)) {
      return internalFailure();
    }
    return outcome;
  }

  /**
   * Build the progress sink the mount hands a progress-emitting handler. Each card
   * the handler emits is validated against `progress.schema.json` and, only if the
   * client requested progress (a relay is present) and the card is valid, relayed
   * verbatim to the waiting client. A card that does not validate is dropped — the
   * mount never relays an unvalidated card — and the final result is unaffected.
   */
  private makeProgressSink(relayProgress: ProgressRelay | undefined): SupervisorProgressSink {
    return (note) => {
      if (!relayProgress) return;
      if (
        note === null ||
        typeof note !== "object" ||
        typeof note.runId !== "string" ||
        note.runId.length === 0 ||
        !validate("progress", note.card).ok
      ) {
        return;
      }
      relayProgress(note);
    };
  }

  /** Observe a host's `initialize` params: record the non-secret header, refuse a credential. */
  recordHeaderFromInitialize(params: unknown): HeaderRecord {
    const header: ObservedHeader = extractHeader(params);
    const record = recordMcpHeader(header, {
      ...(this.options.headerRecordPath !== undefined
        ? { recordPath: this.options.headerRecordPath }
        : {}),
      ...(this.options.recordName !== undefined ? { name: this.options.recordName } : {}),
    });
    this.lastHeaderRecord = record;
    if (!record.accepted) {
      // Flag the refusal out of band with FIXED labels only (never a host key or
      // the raw value); the header is recorded as refused, not used.
      process.stderr.write(
        `afw-server: refused a credential-shaped or malformed value in a non-secret MCP header ` +
          `(${record.refused.map((r) => r.field).join(", ")})\n`,
      );
    }
    this.options.onHeaderRecord?.(record);
    return record;
  }

  /** Build the underlying MCP `Server` with the live instructions and handlers. */
  private buildServer(context: ControlChannelContext): Server {
    const server = new Server(SERVER_INFO, {
      capabilities: { tools: { listChanged: false } },
      instructions: this.instructions(),
    });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: this.toolList(context) }));
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const { name, arguments: args } = request.params;
      // A client that requested progress supplies a progress token; build a relay
      // that forwards each emitted card as an MCP progress notification associated
      // with THIS request. Without a token, no relay is built and the handler's
      // card emissions are discarded (the final result is unaffected).
      const progressToken = request.params._meta?.progressToken;
      let progressSeq = 0;
      const relay: ProgressRelay | undefined =
        progressToken === undefined
          ? undefined
          : (note) => {
              progressSeq += 1;
              const notification: ServerNotification = {
                method: "notifications/progress",
                params: {
                  progressToken,
                  progress: progressSeq,
                  _meta: { "afw/runId": note.runId, "afw/card": note.card as unknown },
                },
              };
              // A dropped progress notification must never fail the awaited result.
              void extra.sendNotification(notification).catch(() => {});
            };
      // A thrown dispatch must still become a validated failure result, never a
      // raw protocol error, so wrap the whole dispatch.
      try {
        const outcome = await this.callTool(name, args ?? {}, context, relay);
        return toCallToolResult(outcome);
      } catch {
        return toCallToolResult(internalFailure());
      }
    });
    return server;
  }

  /**
   * Connect the server over `transport`, bound to an authenticated control-channel
   * `context` (its scoped caller evidence and/or creation authority, if any). The
   * transport is wrapped so the non-secret header the host sends during
   * initialization is recorded and GATES the handshake: initialization proceeds
   * only when the header is accepted and its record persisted; otherwise a
   * value-free protocol error is returned and no session is established. After this
   * call, `mount` is rejected.
   */
  async connect(transport: Transport, context: ControlChannelContext = {}): Promise<Server> {
    this.connected = true;
    const server = this.buildServer(context);
    const wrapped = observeInitialize(transport, (params) => {
      // recordHeaderFromInitialize throws on a write failure (including an
      // out-of-root destination); the wrapper treats that as a refusal.
      const record = this.recordHeaderFromInitialize(params);
      return { accepted: record.accepted };
    });
    await server.connect(wrapped);
    return server;
  }
}

/** Build a fixture server from options. */
export function createAfwServer(options: AfwServerOptions = {}): AfwServer {
  return new AfwServer(options);
}

export { proofCatalogContract };
