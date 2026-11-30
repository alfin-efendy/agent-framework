// The `claude-cli` driver (spec section 3.2 row 1, 3.1).
//
// Drives Claude Code over `claude -p --output-format stream-json --verbose`
// (primary) with the named `claude-agent-acp` fallback over the `acp-generic`
// driver. Structured output is **native**: the author schema (adapted to the
// portable dialect at the driver boundary) travels on the `--json-schema` flag and
// the result is decoded from the **terminal settlement message** of the stream,
// never from free assistant text. A schema-less call settles as plain text with
// `outputSource: "text"` — no schema flag, no result tool, no receipt.
//
// The structured-output **rung is selected before prompting** (spec 3.2): the
// driver composes the wave-2 `selectRung` core against the observed capability when
// one is supplied, and settles through `settleNativeTerminal` (which yields
// `native` for a schema-bearing call and `text` for a schema-less call). The host
// always validates the decoded value against the author's original schema.
//
// Model and effort travel on the wire as `--model` and `--effort` on the actual
// invocation (section 3.2). The driver refuses an unconfirmable setting with
// `setting-unsupported` **before** sending a prompt, and fails the attempt on a
// contradictory runtime receipt.
//
// Recovery (section 3.1): the Claude Code stream exposes a durable **session**
// locator (the initial stream event's `session_id`). The driver checkpoints it
// through the operation-scoped backend-handle callback as soon as it is observed —
// after dispatch and before settlement — and resolves the recorded operation
// through `lookupOperation` when the route proves a lookup. The stream supplies no
// provider idempotency key, so the capability template leaves every recovery
// dimension untested; the real states are filled by the Windows probe (GATE-2).
//
// The `claude-agent-acp` fallback is a **named concrete route** over the injected
// `acp-generic` driver (wired at composition). It runs the SAME request — same
// grant, same credential — so it never widens authority; the fallback is verified
// simply by its being the declared fallback before it starts (spec 3.2).
//
// The CLI wire is driven through a transport seam so the unit tests exercise the
// contract offline and deterministically with a scripted/recording transport; the
// real `claude` process is exercised only by the Windows capability probe (GATE-2).

import { makeErrorEnvelope, type ErrorEnvelope } from "@afw/mcp-kit";
import { validate, formatErrors, type CapabilityRecord } from "@afw/schemas";
import {
  hasAuthorSchema,
  parseStreamJson,
  selectRung,
  settleNativeTerminal,
  type RungSelection,
  type RungSettlement,
  type StreamEvent,
} from "../structured/native.ts";
import {
  adaptToPortableDialect,
  InvalidAuthorSchemaError,
} from "../structured/author-schema.ts";
import type {
  BackendHandle,
  OperationLookup,
  OperationLookupResult,
} from "../contracts/backend-handle.ts";
import type {
  AgentDriver,
  CancelResult,
  DispatchRequest,
  DriverContext,
  OutputSource,
  Settlement,
} from "./types.ts";

/** The wire method recorded on a Claude Code durable session handle (spec 3.1). */
export const CLAUDE_WIRE_METHOD = "claude -p --output-format stream-json";
/** The route's session-resume lookup, bound to the durable session handle. */
export const CLAUDE_SESSION_LOOKUP = "claude --resume <session>";

/** The reply a Claude transport returns for one invocation. */
export interface ClaudeReply {
  /** The newline-delimited `stream-json` stdout. */
  readonly stdout: string;
  /** The process exit code (0 = success). */
  readonly code: number;
  /**
   * The effective model/effort the route applied and confirmed from its config,
   * startup or terminal evidence (spec 3.2). When present the driver confirms it
   * against the requested values and fails the attempt on a contradiction.
   */
  readonly accepted?: { readonly model?: string; readonly effort?: string };
}

/** The seam through which the driver runs the `claude` CLI. */
export interface ClaudeTransport {
  /**
   * Whether this transport performs a REAL OS process launch (`os-process`) or is a
   * scripted/in-process stand-in (`scripted`). The driver reports `in-process` only
   * for a `scripted` transport; any other transport (including one that omits this)
   * is treated as a real launch, so a real spawner can never be mistaken for a
   * scripted one (review T11 finding B1).
   */
  readonly launch?: "os-process" | "scripted";
  /** Whether the primary stream route is reachable; `false` triggers the fallback. */
  readonly available?: boolean;
  /** The effort levels the mode can apply and confirm; absent means no constraint. */
  readonly acceptedEfforts?: readonly string[];
  /** The models the mode can apply and confirm; absent means no constraint. */
  readonly acceptedModels?: readonly string[];
  /** Run the CLI with the given argv; return the stream-json stdout and exit code. */
  run(args: readonly string[], req: DispatchRequest): Promise<ClaudeReply>;
  /** Resolve the recorded operation on the durable session locator (spec 3.1). */
  lookup?(request: OperationLookup): Promise<OperationLookupResult>;
}

/** Build the argv for one dispatch (`-p` print mode, stream-json, native schema). */
export function buildClaudeArgs(req: DispatchRequest): string[] {
  const args = [
    "-p",
    req.prompt,
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    req.model,
    "--effort",
    req.effort,
  ];
  // A schema is present whenever the author supplied one (an object OR a boolean
  // JSON Schema); `false` is a real schema that admits no value, distinct from an
  // absent schema, so presence is tested with `!== undefined`, never truthiness.
  if (req.schema !== undefined) {
    const portable = adaptToPortableDialect(req.schema);
    if (!portable.ok) throw new InvalidAuthorSchemaError("schema cannot be expressed by the native dialect");
    args.push("--json-schema", JSON.stringify(portable.schema));
  }
  return args;
}

/** The first value of `field` across the stream (the earliest durable locator). */
function firstFieldValue(events: readonly StreamEvent[], field: string): string | undefined {
  for (const event of events) {
    const value = event[field];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}

/** The model any stream event confirmed (startup/terminal evidence), if present. */
function streamModel(events: readonly StreamEvent[]): string | undefined {
  for (const event of events) {
    const model = event["model"];
    if (typeof model === "string" && model.trim().length > 0) return model;
  }
  return undefined;
}

/** Refuse a setting the mode cannot apply and confirm, before any prompt (section 3.2). */
function settingUnsupported(req: DispatchRequest, transport: ClaudeTransport): ErrorEnvelope | undefined {
  if (transport.acceptedEfforts && !transport.acceptedEfforts.includes(req.effort)) {
    return makeErrorEnvelope({
      code: "setting-unsupported",
      message: `the claude-cli route cannot apply and confirm effort "${req.effort}"`,
      remediation: "request an effort the route advertises, or select another route",
      retriable: false,
    });
  }
  if (transport.acceptedModels && !transport.acceptedModels.includes(req.model)) {
    return makeErrorEnvelope({
      code: "setting-unsupported",
      message: `the claude-cli route cannot apply and confirm model "${req.model}"`,
      remediation: "request a model the route advertises, or select another route",
      retriable: false,
    });
  }
  return undefined;
}

/** Fail the attempt when a runtime receipt contradicts the requested model/effort (section 3.2). */
function settingConflict(req: DispatchRequest, reply: ClaudeReply, events: readonly StreamEvent[]): ErrorEnvelope | undefined {
  const model = reply.accepted?.model ?? streamModel(events);
  if (model !== undefined && model !== req.model) {
    return makeErrorEnvelope({
      code: "setting-receipt-conflict",
      message: `the route applied model "${model}" but "${req.model}" was requested`,
      remediation: "re-run once the route confirms the requested model, or select another route",
      retriable: true,
    });
  }
  const effort = reply.accepted?.effort;
  if (effort !== undefined && effort !== req.effort) {
    return makeErrorEnvelope({
      code: "setting-receipt-conflict",
      message: `the route applied effort "${effort}" but "${req.effort}" was requested`,
      remediation: "re-run once the route confirms the requested effort, or select another route",
      retriable: true,
    });
  }
  return undefined;
}

/** Project a transport-agnostic rung settlement into the driver's full settlement. */
function toSettlement(req: DispatchRequest, rung: RungSettlement, route: string): Settlement {
  const base = {
    opId: req.opId,
    usage: { driver: "claude-cli", route },
    sideEffect: "none" as const,
    outputSource: rung.outputSource,
    ...(rung.nativeSessionId ? { nativeSessionId: rung.nativeSessionId } : {}),
  };
  if (rung.outcome === "value") {
    // A native driver only ever settles `native` or `text` (never a result-tool
    // receipt), so the value branch carries a value and no receipt.
    return { ...base, outcome: "value", value: rung.value, raw: { driver: "claude-cli", route } };
  }
  return { ...base, outcome: "failure", failure: rung.failure, raw: { driver: "claude-cli", route, failure: true } };
}

/** The `claude-cli` driver: native structured output over the stream-json stream. */
export class ClaudeCliDriver implements AgentDriver {
  readonly id = "claude-cli";
  readonly version = "0.0.0";
  /**
   * Real OS launch unless the transport is explicitly scripted. The supervisor uses
   * this to refuse a real dispatch when no verified OS confinement is established.
   */
  readonly launch: "os-process" | "in-process";
  private readonly transport: ClaudeTransport;
  private readonly observed?: RungSelection;
  private readonly fallback?: AgentDriver;

  /**
   * @param transport the `claude -p --output-format stream-json` transport.
   * @param options.observed the observed capability (record + probe report) the
   *   rung is selected from before prompting (spec 3.2); when absent the driver
   *   uses its declared native rung for a schema-bearing call and `text` otherwise.
   * @param options.fallback the injected `acp-generic` driver for the named
   *   `claude-agent-acp` fallback route.
   */
  constructor(
    transport: ClaudeTransport,
    options: { readonly observed?: RungSelection; readonly fallback?: AgentDriver } = {},
  ) {
    this.transport = transport;
    if (options.observed !== undefined) this.observed = options.observed;
    if (options.fallback !== undefined) this.fallback = options.fallback;
    this.launch = transport.launch === "scripted" ? "in-process" : "os-process";
  }

  async capability(ctx: DriverContext): Promise<CapabilityRecord> {
    return claudeCliTemplate(ctx.hostOS, ctx.model);
  }

  /** Resolve the recorded operation on the durable session locator (spec 3.1). */
  async lookupOperation(request: OperationLookup): Promise<OperationLookupResult> {
    if (!this.transport.lookup) return { status: "ambiguous" };
    return this.transport.lookup(request);
  }

  async dispatch(req: DispatchRequest, ctx?: DriverContext): Promise<Settlement> {
    const route = CLAUDE_WIRE_METHOD;
    // The primary stream route unless it is unreachable, in which case the named
    // `claude-agent-acp` fallback over the injected acp-generic driver.
    if (this.transport.available === false) {
      if (!this.fallback) {
        return this.failure(
          req,
          makeErrorEnvelope({
            code: "route-unavailable",
            message: "the claude-cli stream route is unreachable and no claude-agent-acp fallback peer is configured",
            remediation: "configure the claude-agent-acp fallback peer, or make the stream route reachable",
            retriable: true,
          }),
          route,
        );
      }
      return this.fallback.dispatch(req, ctx);
    }

    const hasSchema = hasAuthorSchema(req.schema);
    // Rung selection BEFORE prompting (spec 3.2). With an observed capability the
    // wave-2 `selectRung` core verifies the evidence and maps the observed route;
    // without one the driver uses its declared native rung (schema) or text.
    let source: OutputSource;
    try {
      source = this.observed ? selectRung(this.observed, hasSchema) : hasSchema ? "native" : "text";
    } catch (err) {
      return this.failure(
        req,
        makeErrorEnvelope({
          code: "structured-output-unobserved",
          message: `the structured route is not observed, so no rung can be selected: ${(err as Error).message}`,
          remediation: "probe the route's structured output before a schema-bearing dispatch",
          retriable: false,
        }),
        route,
        hasSchema,
      );
    }
    if (source !== "native" && source !== "text") {
      return this.failure(
        req,
        makeErrorEnvelope({
          code: "route-rung-unexpected",
          message: `the observed capability selected the "${source}" rung, but claude-cli serves the native rung`,
          remediation: "route a non-native rung through its own driver",
          retriable: false,
        }),
        route,
        hasSchema,
      );
    }

    // Build the argv (an unexpressible native schema is refused before dispatch).
    let args: string[];
    try {
      args = buildClaudeArgs(req);
    } catch (err) {
      if (!(err instanceof InvalidAuthorSchemaError)) throw err;
      return this.failure(
        req,
        makeErrorEnvelope({
          code: "unsupported-native-schema",
          message: err.message,
          remediation: "select a route supporting the authored schema",
          retriable: false,
        }),
        route,
        hasSchema,
      );
    }

    // Model/effort apply to every call; refuse an unconfirmable setting before any prompt.
    const bad = settingUnsupported(req, this.transport);
    if (bad) return this.failure(req, bad, route, hasSchema);

    const reply = await this.transport.run(args, req);
    if (reply.code !== 0) {
      return this.failure(
        req,
        makeErrorEnvelope({
          code: "claude-cli-nonzero-exit",
          message: `the claude CLI exited with code ${reply.code}`,
          remediation: "inspect the CLI output and re-run the dispatch",
          retriable: true,
        }),
        route,
        hasSchema,
      );
    }

    const events = parseStreamJson(reply.stdout);
    // Checkpoint the durable session locator as soon as it exists — after dispatch,
    // before settlement (spec 3.1) — so a crash can reconnect to the one operation.
    const sessionId = firstFieldValue(events, "session_id");
    if (ctx?.onBackendHandle && sessionId) {
      const handle: BackendHandle = {
        kind: "session",
        value: sessionId,
        wireMethod: CLAUDE_WIRE_METHOD,
        field: "session_id",
        lookup: CLAUDE_SESSION_LOOKUP,
      };
      ctx.onBackendHandle(handle);
    }

    // A contradictory runtime receipt fails the attempt (spec 3.2).
    const conflict = settingConflict(req, reply, events);
    if (conflict) return this.failure(req, conflict, route, hasSchema);

    // Settle through the wave-2 native core: `native` for a schema-bearing call
    // (terminal `structured_output`, host-validated) or `text` for a schema-less
    // call (terminal `result` text). Free assistant text is never scraped.
    return toSettlement(req, settleNativeTerminal(events, req.schema), route);
  }

  private failure(req: DispatchRequest, failure: ErrorEnvelope, route: string, hasSchema = req.schema !== undefined): Settlement {
    return {
      opId: req.opId,
      outcome: "failure",
      failure,
      usage: { driver: "claude-cli", route },
      sideEffect: "none",
      outputSource: hasSchema ? "native" : "text",
      raw: { driver: "claude-cli", route, failure: true },
    };
  }

  async cancel(opId: string): Promise<CancelResult> {
    return { opId, cancelled: "best-effort" };
  }
}

/** Every capability `state` is `untested` until a probe observes it (section 12.2). */
function untestedStates(): CapabilityRecord["states"] {
  return {
    structuredOutput: "untested",
    effortLevels: "untested",
    usageAccounting: "untested",
    cancellation: "untested",
    sessionResume: "untested",
    mcpInjectionScope: "untested",
    enforcement: "untested",
    executionBoundary: "untested",
    credentialSource: "untested",
    billingPrincipal: "untested",
  };
}

/**
 * The `claude-cli` capability record template (structured output: `native`). Every
 * `state` is `untested`: nothing is `observed` from documentation. The real states
 * — and the observed `executionBoundary` — are filled by the reproducible
 * capability probe on the Windows runner (GATE-2), never here. W3-INT aggregates
 * this template into `capability.ts`.
 */
export function claudeCliTemplate(hostOS = "windows", model = "default"): CapabilityRecord {
  const record: CapabilityRecord = {
    driver: "claude-cli",
    adapterVersion: "0.0.0",
    model,
    hostOS,
    policy: "phase-1",
    structuredOutput: "native",
    effortLevels: ["low", "medium", "high"],
    usageAccounting: "admission-only",
    cancellation: "best-effort",
    sessionResume: false,
    mcpInjectionScope: "per-run",
    enforcement: { write: "os-sandbox", network: "os-sandbox" },
    executionBoundary: { state: "untested" } as CapabilityRecord["executionBoundary"],
    credentialSource: "bring-your-own Claude Code login, supplied in the harness home",
    billingPrincipal: "the Claude Code account that owns the provider login",
    states: untestedStates(),
  };
  const result = validate("capability-record", record);
  if (!result.ok) {
    throw new Error(`capability record template for claude-cli is invalid: ${formatErrors(result.errors)}`);
  }
  return record;
}

/**
 * A scripted transport for offline tests: returns a fixed stream-json stdout. It
 * records each invocation's argv so a test can assert the native flags that were
 * sent. No real process is launched, so the driver counts as in-process.
 */
export class ScriptedClaudeTransport implements ClaudeTransport {
  /** Scripted: no real process is launched, so the driver counts as in-process. */
  readonly launch = "scripted" as const;
  readonly calls: { args: string[]; prompt: string }[] = [];
  private readonly reply: (req: DispatchRequest) => { stdout: string; code: number };

  constructor(reply: (req: DispatchRequest) => { stdout: string; code: number }) {
    this.reply = reply;
  }

  async run(args: readonly string[], req: DispatchRequest): Promise<ClaudeReply> {
    this.calls.push({ args: [...args], prompt: req.prompt });
    return this.reply(req);
  }
}

/**
 * A recording Claude transport for offline tests. It records each invocation's full
 * argv so a test can assert the actual flags, model and effort sent (spec 3.2),
 * declares the efforts/models the mode can apply and confirm (so an unconfirmable
 * setting is refused before any prompt), returns the accepted effective settings for
 * the confirmation check, and resolves the recorded operation on the durable session
 * locator (spec 3.1, F41). No real process is launched.
 */
export class RecordingClaudeTransport implements ClaudeTransport {
  readonly launch = "scripted" as const;
  readonly available: boolean;
  readonly acceptedEfforts?: readonly string[];
  readonly acceptedModels?: readonly string[];
  /** One entry per `run` call: the full argv, the prompt, model and effort. */
  readonly calls: { args: string[]; prompt: string; model: string; effort: string }[] = [];
  private readonly replyFor: (req: DispatchRequest) => ClaudeReply;
  private readonly lookupResult?: OperationLookupResult;

  constructor(opts: {
    available?: boolean;
    acceptedEfforts?: readonly string[];
    acceptedModels?: readonly string[];
    reply: (req: DispatchRequest) => ClaudeReply;
    /** The acceptance the recorded operation resolves to on reconnect (spec 3.1). */
    lookup?: OperationLookupResult;
  }) {
    this.available = opts.available ?? true;
    if (opts.acceptedEfforts !== undefined) this.acceptedEfforts = opts.acceptedEfforts;
    if (opts.acceptedModels !== undefined) this.acceptedModels = opts.acceptedModels;
    this.replyFor = opts.reply;
    if (opts.lookup !== undefined) this.lookupResult = opts.lookup;
  }

  /** True when the last argv carried the named flag with the given value. */
  sentFlag(flag: string, value?: string): boolean {
    const args = this.calls.at(-1)?.args ?? [];
    const index = args.indexOf(flag);
    if (index < 0) return false;
    return value === undefined ? true : args[index + 1] === value;
  }

  async run(args: readonly string[], req: DispatchRequest): Promise<ClaudeReply> {
    this.calls.push({ args: [...args], prompt: req.prompt, model: req.model, effort: req.effort });
    return this.replyFor(req);
  }

  async lookup(_request: OperationLookup): Promise<OperationLookupResult> {
    return this.lookupResult ?? { status: "ambiguous" };
  }
}
