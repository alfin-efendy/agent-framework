// The fixture MCP server, built on the MCP kit (spec section 7).
//
// This is the minimal endpoint that proves `@afw/mcp-kit` end to end over a real
// MCP transport. It declares the three proof tools through the kit's contract
// registry (so the tool list, the computed annotations and the mandatory server
// instructions all come from one declaration), records the non-secret MCP header a
// host sends during initialization, and exposes a mount point through which the
// workflow runtime (T7) mounts its `workflow_run`/`workflow_status` supervisor
// handlers — via the typed registration/mounting contract published by
// `@afw/schemas`, so the server and the runtime never depend on each other.
//
// Security boundaries this server holds to, each tested:
//   - Initialization only proceeds when the header is accepted AND persisted;
//     a refusal or write failure returns a value-free protocol error (the client
//     cannot proceed) and establishes no session.
//   - A mounted supervisor handler reaches `invoke` only through a mount that was
//     EXACT (the complete key set), ATOMIC (both validators compiled before the
//     live map changes) and with a compiled input-schema validator, and only ever
//     runs after its arguments validate. Its caller evidence comes from the
//     connection's authenticated control-channel context — never from the MCP
//     header, the tool arguments or the record — so a credentialless call is
//     refused fail-closed by the real handler.
//   - Every built-in call validates against its advertised schema, and every
//     mounted outcome is validated (including the non-blank remediation of a
//     failure) before serialization; an invalid result or a thrown handler becomes
//     a value-free internal failure envelope.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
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
import type {
  SupervisorHandlerName,
  SupervisorMcpHandler,
  LegacySupervisorMcpMountPoint,
  LegacySupervisorMcpRegistration,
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

/** The two supervisor handler names the runtime mounts (spec section 9.4). */
const SUPERVISOR_HANDLER_NAMES: readonly SupervisorHandlerName[] = [
  "workflow_run",
  "workflow_status",
];

/** A compiled JSON Schema validator over tool arguments. */
type ArgumentValidator = (input: unknown) => { valid: boolean; errorMessage?: string };

/** A mounted supervisor handler with its already-compiled argument validator. */
interface MountedEntry {
  readonly handler: SupervisorMcpHandler;
  readonly validate: ArgumentValidator;
}

/**
 * The authenticated control-channel context a connection is bound to. It carries
 * the scoped caller evidence (a run capability or a parent-bound child credential)
 * that the trusted control channel established out of band — never from the MCP
 * header, the tool arguments or any record. A connection without a context (for
 * example a plain stdio launch) presents no evidence, so a supervisor call over it
 * is refused fail-closed by the real handler.
 */
export interface ControlChannelContext {
  /** The scoped caller evidence for supervisor calls on this connection, if any. */
  readonly callerEvidence?: string;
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

/**
 * The fixture server. One instance owns a kit contract registry (the three proof
 * tools), the mounted supervisor handlers, the header recorder and one MCP
 * `Server`. It is a `LegacySupervisorMcpMountPoint`: the runtime calls `mount` with its
 * registration before the server is connected, and the mounted handlers then
 * appear in the tool list and route through the same dispatch.
 */
export class AfwServer implements LegacySupervisorMcpMountPoint {
  private readonly registry = new ContractRegistry();
  private readonly mounted = new Map<SupervisorHandlerName, MountedEntry>();
  private readonly validator = new AjvJsonSchemaValidator();
  private readonly proofValidators = new Map<string, ArgumentValidator>();
  private readonly options: AfwServerOptions;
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
  mountPoint(): LegacySupervisorMcpMountPoint {
    return { mount: (registration) => this.mount(registration) };
  }

  /**
   * Mount the workflow runtime's supervisor MCP handlers. The registration must
   * carry EXACTLY the `workflow_run`/`workflow_status` pair (no missing, extra or
   * mis-keyed handler), each a well-formed descriptor (matching name, non-empty
   * title and description, a callable `invoke`, a portable object input schema that
   * compiles). Every check — including compiling both input-schema validators —
   * runs BEFORE the live map changes, and the pair is published together, so a
   * rejected mount leaves the prior tool list and dispatch behavior intact and no
   * half-mounted handler is ever callable. Mounting is only allowed before connect.
   */
  mount(registration: LegacySupervisorMcpRegistration): void {
    if (this.connected) {
      throw new Error("supervisor handlers must be mounted before the server is connected");
    }
    if (Object.hasOwn(registration, "childRunCreation")) throw new Error("legacy mount accepts only the child-creation and status pair");
    const handlers = (registration as { handlers?: unknown }).handlers;
    if (!handlers || typeof handlers !== "object" || Array.isArray(handlers)) {
      throw new Error("registration.handlers must be an object of supervisor handlers");
    }
    // Exact key set: no missing and no extra keys.
    const keys = Object.keys(handlers as Record<string, unknown>).sort();
    const expected = [...SUPERVISOR_HANDLER_NAMES].sort();
    if (keys.length !== expected.length || !expected.every((n, i) => keys[i] === n)) {
      throw new Error(
        `registration must carry exactly {${expected.join(", ")}}, but has {${keys.join(", ")}}`,
      );
    }

    // Validate every descriptor and COMPILE both validators before any live change.
    const prepared: [SupervisorHandlerName, MountedEntry][] = [];
    for (const name of SUPERVISOR_HANDLER_NAMES) {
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

    // Publish the validated pair together. No check runs here, so the live map
    // never observes a partial mount.
    for (const [name, entry] of prepared) this.mounted.set(name, entry);
  }

  /** True when a supervisor handler of this name is mounted. */
  hasHandler(name: string): boolean {
    return this.mounted.has(name as SupervisorHandlerName);
  }

  /** The full MCP tool list: the proof tools, then any mounted supervisor handlers. */
  toolList(): Tool[] {
    const proof: Tool[] = this.registry.definitions().map((d) => ({
      name: d.name,
      title: d.title,
      description: d.description,
      inputSchema: d.inputSchema,
      annotations: d.annotations,
    }));
    const supervisor: Tool[] = [...this.mounted.values()].map(({ handler: h }) => ({
      name: h.name,
      title: h.title,
      description: h.description,
      inputSchema: h.inputSchema as Tool["inputSchema"],
      // A control handler is not a read-only proof tool; mark it open-world write.
      annotations: computeAnnotations(h.title, ["write", "network"]),
    }));
    return [...proof, ...supervisor];
  }

  /**
   * The mandatory, non-empty server instructions. Built from the kit registry (the
   * outcome contract plus the proof tools) and extended with a line per mounted
   * supervisor handler, so the instructions always describe the live tool surface.
   */
  instructions(): string {
    const base = this.registry.instructions();
    if (this.mounted.size === 0) return base;
    const lines = [...this.mounted.values()].map(
      ({ handler: h }) => `- ${h.name} (${h.title}): ${h.description} [supervisor control handler]`,
    );
    return `${base}\n\nSupervisor control handlers (mounted by the workflow runtime):\n${lines.join("\n")}`;
  }

  /**
   * Dispatch one tool call to its handler and return the kit outcome. A built-in
   * proof tool has its arguments validated against its advertised schema (after
   * alias handling) and then runs; a mounted supervisor handler has its arguments
   * validated against the compiled input schema and is then invoked with the
   * connection's scoped caller evidence. An unknown tool returns a failure outcome.
   */
  async callTool(
    name: string,
    rawArgs: Record<string, unknown>,
    context: ControlChannelContext = {},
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
    const entry = this.mounted.get(name as SupervisorHandlerName);
    if (entry) {
      return this.runSupervisorHandler(entry, rawArgs, context);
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

  private async runSupervisorHandler(
    entry: MountedEntry,
    rawArgs: Record<string, unknown>,
    context: ControlChannelContext,
  ): Promise<Outcome> {
    // Always validate arguments against the compiled schema; a handler never runs
    // without validation.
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
    let outcome: unknown;
    try {
      const result = await entry.handler.invoke({
        name: entry.handler.name,
        args: rawArgs,
        // The scoped caller evidence comes from the authenticated control channel,
        // never from the header, the arguments or the record. Absent evidence is
        // passed through as absent, so the real handler refuses fail-closed.
        ...(context.callerEvidence !== undefined
          ? { callerEvidence: context.callerEvidence }
          : {}),
      });
      outcome = result?.outcome;
    } catch {
      return internalFailure();
    }
    // Validate the mounted outcome before it is serialized; convert anything that
    // is not a valid outcome (or a failure with a blank remediation) into a
    // value-free internal failure envelope.
    if (!isValidOutcome(outcome)) {
      return internalFailure();
    }
    return outcome;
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
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: this.toolList() }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;
      // A thrown dispatch must still become a validated failure result, never a
      // raw protocol error, so wrap the whole dispatch.
      try {
        const outcome = await this.callTool(name, args ?? {}, context);
        return toCallToolResult(outcome);
      } catch {
        return toCallToolResult(internalFailure());
      }
    });
    return server;
  }

  /**
   * Connect the server over `transport`, bound to an authenticated control-channel
   * `context` (its scoped caller evidence, if any). The transport is wrapped so the
   * non-secret header the host sends during initialization is recorded and GATES
   * the handshake: initialization proceeds only when the header is accepted and its
   * record persisted; otherwise a value-free protocol error is returned and no
   * session is established. After this call, `mount` is rejected.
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
