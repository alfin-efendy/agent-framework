// The `pi-rpc` driver (spec section 3.2 row 5, 3.1).
//
// Drives Pi over `pi --mode rpc` (primary) with the named `pi --mode json`
// fallback. Structured output uses the **run/step/attempt-scoped result tool**
// (a terminating tool) injected over **native MCP**: the runtime registers the
// one-shot result tool as an MCP server on the worker's own allow-listed broker
// endpoint, confirms it is callable with a non-consuming `tools/list` probe that
// is authoritative (if the live probe says the tool is absent the attempt fails,
// it never scrapes assistant text), and settles on the single accepted submission
// with a persisted receipt. A schema-less call settles as plain text with
// `outputSource: "text"` — no schema flag, no result tool, no receipt.
//
// Model and effort travel on the wire as `--model` and `--thinking` on startup
// (section 3.2). When the mode cannot confirm a requested setting the driver
// refuses with `setting-unsupported` **before** sending a prompt.
//
// **Pi ACP is honestly unsupported.** Pi exposes no default ACP peer, so there is
// nothing to drive until a concrete peer and mode are configured and probed; the
// driver reports `unsupported` with that exact prerequisite and never fakes it
// (spec section 14, honest-defer).
//
// Recovery (section 3.1): Pi's RPC and JSON modes supply no provider idempotency
// key and no operation locator the probe has demonstrated, so the capability
// template leaves every recovery dimension untested; the driver never claims a
// durable backend handle it has not observed.
//
// The Pi wire is driven through a transport seam so the unit tests exercise the
// contract offline and deterministically with a scripted/recording transport; the
// real `pi` process is exercised only by the Windows capability probe (GATE-2).

import { makeErrorEnvelope, type ErrorEnvelope } from "@afw/mcp-kit";
import { validate, formatErrors, type CapabilityRecord } from "@afw/schemas";
import {
  rungFailure,
  settleText,
  type RungSettlement,
} from "../structured/native.ts";
import {
  RESULT_TOOL_NAME,
  ResultToolSession,
  settleResultToolRung,
  type ResultEnvelope,
  type ResultToolDescriptor,
} from "../structured/result-tool.ts";
import type {
  AgentDriver,
  AttemptBinding,
  CancelResult,
  DispatchRequest,
  DriverContext,
  Settlement,
} from "./types.ts";

/** The concrete Pi route a transport drives: the `rpc` primary or the `json` fallback. */
export type PiMode = "rpc" | "json";

/** Pi's reply over the chosen mode: a result-tool submission or plain assistant text. */
export type PiReply =
  | { readonly kind: "result-tool"; readonly envelope: ResultEnvelope; readonly sessionId?: string }
  | { readonly kind: "text"; readonly text: string; readonly sessionId?: string };

/** The seam through which the driver drives a concrete Pi mode. */
export interface PiTransport {
  /**
   * Whether this transport performs a REAL OS process launch (`os-process`) or is a
   * scripted/in-process stand-in (`scripted`). The driver reports `in-process` only
   * for a `scripted` transport; any other value (including an omitted one) is treated
   * as a real launch, so a real spawner can never be mistaken for a scripted one.
   */
  readonly launch?: "os-process" | "scripted";
  /** Which concrete Pi mode this transport drives (default `rpc`). */
  readonly mode?: PiMode;
  /** Whether this concrete route is reachable; `false` triggers the named fallback. */
  readonly available?: boolean;
  /** The effort levels the mode can apply and confirm; absent means no constraint. */
  readonly acceptedEfforts?: readonly string[];
  /** The models the mode can apply and confirm; absent means no constraint. */
  readonly acceptedModels?: readonly string[];
  /** The non-consuming native-MCP callability probe: the tool names the injected server reports. */
  toolsList(req: DispatchRequest): Promise<string[]>;
  /**
   * Run the invocation with the given argv. `descriptor` carries the result tool to
   * inject over native MCP for a schema-bearing call (absent for a schema-less call).
   */
  run(
    args: readonly string[],
    descriptor: ResultToolDescriptor | undefined,
    req: DispatchRequest,
  ): Promise<PiReply>;
}

/**
 * The single, exact prerequisite the Pi ACP route is UNSUPPORTED until. Pi ships no
 * default ACP peer, so the route is honestly `unsupported` (never faked) until a
 * concrete peer and mode are configured and probed on the Windows runner.
 */
export const PI_ACP_UNSUPPORTED_REASON =
  "the Pi ACP transport is unavailable until a concrete ACP peer and mode are " +
  "configured and probed on the designated Windows runner; Pi exposes no default " +
  "ACP peer, so there is nothing to attempt and the route is reported unsupported " +
  "rather than faked";

/** The honest `unsupported` envelope for the Pi ACP route (spec section 14). */
export function piAcpUnsupported(): ErrorEnvelope {
  return makeErrorEnvelope({
    code: "unsupported",
    message: PI_ACP_UNSUPPORTED_REASON,
    remediation:
      "configure a concrete Pi ACP peer and mode and probe it before selecting the ACP route",
    retriable: false,
  });
}

/** Build the argv for one Pi dispatch on the given mode (`--model` and `--thinking`). */
export function buildPiArgs(req: DispatchRequest, mode: PiMode): string[] {
  return ["--mode", mode, "--model", req.model, "--thinking", req.effort];
}

/** The human-readable name of a concrete Pi route (recorded in diagnostics). */
function routeName(transport: PiTransport): string {
  return `pi --mode ${transport.mode ?? "rpc"}`;
}

/** Refuse a setting the mode cannot apply and confirm, before any prompt (section 3.2). */
function settingUnsupported(req: DispatchRequest, transport: PiTransport): ErrorEnvelope | undefined {
  if (transport.acceptedEfforts && !transport.acceptedEfforts.includes(req.effort)) {
    return makeErrorEnvelope({
      code: "setting-unsupported",
      message: `the pi route cannot apply and confirm effort "${req.effort}"`,
      remediation: "request an effort the route advertises, or select another route",
      retriable: false,
    });
  }
  if (transport.acceptedModels && !transport.acceptedModels.includes(req.model)) {
    return makeErrorEnvelope({
      code: "setting-unsupported",
      message: `the pi route cannot apply and confirm model "${req.model}"`,
      remediation: "request a model the route advertises, or select another route",
      retriable: false,
    });
  }
  return undefined;
}

/** Project a transport-agnostic rung settlement into the driver's full settlement. */
function toSettlement(req: DispatchRequest, rung: RungSettlement, route: string): Settlement {
  const base = {
    opId: req.opId,
    usage: { driver: "pi-rpc", route },
    sideEffect: "none" as const,
    outputSource: rung.outputSource,
    ...(rung.nativeSessionId ? { nativeSessionId: rung.nativeSessionId } : {}),
  };
  if (rung.outcome === "value") {
    if (rung.outputSource === "result-tool") {
      return {
        ...base,
        outcome: "value",
        value: rung.value,
        resultToolReceipt: rung.resultToolReceipt,
        raw: { driver: "pi-rpc", route },
      };
    }
    return { ...base, outcome: "value", value: rung.value, raw: { driver: "pi-rpc", route } };
  }
  return { ...base, outcome: "failure", failure: rung.failure, raw: { driver: "pi-rpc", route, failure: true } };
}

/** The `pi-rpc` driver: result-tool over native MCP, with the `--mode json` fallback. */
export class PiRpcDriver implements AgentDriver {
  readonly id = "pi-rpc";
  readonly version = "0.0.0";
  /** Real OS launch unless the primary transport is explicitly scripted. */
  readonly launch: "os-process" | "in-process";
  private readonly primary: PiTransport;
  private readonly fallback?: PiTransport;

  constructor(primary: PiTransport, fallback?: PiTransport) {
    this.primary = primary;
    if (fallback !== undefined) this.fallback = fallback;
    this.launch = primary.launch === "scripted" ? "in-process" : "os-process";
  }

  async capability(ctx: DriverContext): Promise<CapabilityRecord> {
    return piRpcTemplate(ctx.hostOS, ctx.model);
  }

  async dispatch(req: DispatchRequest, ctx?: DriverContext): Promise<Settlement> {
    // Select the concrete route: the `rpc` primary unless it is unreachable, in which
    // case the named `pi --mode json` fallback. A fallback is a named concrete route
    // for the same driver, credential and grant — it never widens authority — so the
    // selection is verified simply by its being the declared fallback (spec 3.2).
    const transport = this.pick();
    const route = routeName(transport);
    if (transport.available === false) {
      return this.failure(
        req,
        makeErrorEnvelope({
          code: "route-unavailable",
          message: "neither the pi rpc route nor its json fallback is reachable",
          remediation: "ensure the pi CLI is installed and a mode is reachable, then retry",
          retriable: true,
        }),
        route,
      );
    }

    // Model/effort apply to every call; refuse an unconfirmable setting before any prompt.
    const bad = settingUnsupported(req, transport);
    if (bad) return this.failure(req, bad, route);

    return req.schema !== undefined
      ? this.resultToolRoute(req, ctx, transport, route)
      : this.textRoute(req, transport, route);
  }

  /** The honest `unsupported` settlement for the Pi ACP route (never faked). */
  dispatchAcp(req: DispatchRequest): Settlement {
    return this.failure(req, piAcpUnsupported(), "pi acp");
  }

  private pick(): PiTransport {
    if (this.primary.available === false && this.fallback && this.fallback.available !== false) {
      return this.fallback;
    }
    return this.primary;
  }

  /** The result-tool rung over native MCP: inject, probe callability, submit, settle. */
  private async resultToolRoute(
    req: DispatchRequest,
    ctx: DriverContext | undefined,
    transport: PiTransport,
    route: string,
  ): Promise<Settlement> {
    const binding: AttemptBinding = { runId: req.runId, stepId: req.stepId, attemptId: req.attemptId };
    const session = new ResultToolSession(binding, req.schema ?? true);
    const mount = ctx?.broker ? await session.mount(ctx.broker) : undefined;
    try {
      const descriptor: ResultToolDescriptor = {
        ...session.descriptor(),
        ...(mount ? { endpoint: mount.endpoint } : {}),
      };
      const args = buildPiArgs(req, transport.mode ?? "rpc");
      // Non-consuming native-MCP callability probe: the LIVE list is authoritative.
      const listed = await transport.toolsList(req);
      const callable = session.probeCallable(listed);
      let nativeSessionId: string | undefined;
      if (callable) {
        const reply = await transport.run(args, descriptor, req);
        nativeSessionId = reply.sessionId;
        // Brokered: the agent submitted through the broker during `run`, so the
        // session already holds the receipt. Non-brokered: submit the returned
        // envelope here. Text (even text that looks like JSON) is never submitted,
        // so it settles as a missing-submission failure, never a text success.
        if (!mount && reply.kind === "result-tool") session.submit(reply.envelope);
      }
      const rung = settleResultToolRung({
        callable,
        session,
        expected: binding,
        ...(nativeSessionId !== undefined ? { nativeSessionId } : {}),
      });
      return toSettlement(req, rung, route);
    } finally {
      await mount?.unmount();
    }
  }

  /** A schema-less call: the plain-text terminal settlement (`outputSource: "text"`). */
  private async textRoute(
    req: DispatchRequest,
    transport: PiTransport,
    route: string,
  ): Promise<Settlement> {
    const args = buildPiArgs(req, transport.mode ?? "rpc");
    const reply = await transport.run(args, undefined, req);
    if (reply.kind !== "text") {
      return toSettlement(
        req,
        rungFailure(
          "text",
          makeErrorEnvelope({
            code: "native-decode-failed",
            message: "a schema-less call expected a plain-text terminal settlement, not a tool submission",
            remediation: "send a schema-less prompt without injecting the result tool",
            retriable: true,
          }),
        ),
        route,
      );
    }
    return toSettlement(req, settleText(reply.text, reply.sessionId), route);
  }

  private failure(req: DispatchRequest, failure: ErrorEnvelope, route: string): Settlement {
    const outputSource = req.schema !== undefined ? ("result-tool" as const) : ("text" as const);
    return {
      opId: req.opId,
      outcome: "failure",
      failure,
      usage: { driver: "pi-rpc", route },
      sideEffect: "none",
      outputSource,
      raw: { driver: "pi-rpc", route, failure: true },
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
 * The `pi-rpc` capability record template (structured output: `tool` — the
 * terminating result tool). Every `state` is `untested`: nothing is `observed`
 * from documentation. The real states — and the observed `executionBoundary` —
 * are filled by the reproducible capability probe on the Windows runner (GATE-2),
 * never here. W3-INT aggregates this template into `capability.ts`.
 */
export function piRpcTemplate(hostOS = "windows", model = "default"): CapabilityRecord {
  const record: CapabilityRecord = {
    driver: "pi-rpc",
    adapterVersion: "0.0.0",
    model,
    hostOS,
    policy: "phase-1",
    structuredOutput: "tool",
    effortLevels: ["low", "medium", "high"],
    usageAccounting: "admission-only",
    cancellation: "best-effort",
    sessionResume: false,
    mcpInjectionScope: "per-run",
    enforcement: { write: "os-sandbox", network: "os-sandbox" },
    executionBoundary: { state: "untested" } as CapabilityRecord["executionBoundary"],
    credentialSource: "bring-your-own provider API key, supplied in the harness home",
    billingPrincipal: "the provider account billed for the API key",
    states: untestedStates(),
  };
  const result = validate("capability-record", record);
  if (!result.ok) {
    throw new Error(`capability record template for pi-rpc is invalid: ${formatErrors(result.errors)}`);
  }
  return record;
}

/**
 * A scripted/recording Pi transport for offline tests. It records the argv and
 * whether the result tool was injected, answers the native-MCP callability probe,
 * and returns a scripted reply (or lets a broker-aware reply submit through the
 * broker). The driver counts as in-process because no real process is launched.
 */
export class ScriptedPiTransport implements PiTransport {
  readonly launch = "scripted" as const;
  readonly mode: PiMode;
  readonly available: boolean;
  readonly acceptedEfforts?: readonly string[];
  readonly acceptedModels?: readonly string[];
  /** One entry per `run` call: the argv and whether the result tool was injected. */
  readonly calls: { args: string[]; injected: boolean; prompt: string }[] = [];
  /** One entry per non-consuming `tools/list` probe. */
  readonly probes: string[] = [];
  private readonly toolPresent: boolean;
  private readonly replyFor: (req: DispatchRequest) => PiReply | Promise<PiReply>;

  constructor(opts: {
    mode?: PiMode;
    available?: boolean;
    acceptedEfforts?: readonly string[];
    acceptedModels?: readonly string[];
    /** Whether the live native-MCP `tools/list` probe reports the tool (default true). */
    toolPresent?: boolean;
    reply: (req: DispatchRequest) => PiReply | Promise<PiReply>;
  }) {
    this.mode = opts.mode ?? "rpc";
    this.available = opts.available ?? true;
    if (opts.acceptedEfforts !== undefined) this.acceptedEfforts = opts.acceptedEfforts;
    if (opts.acceptedModels !== undefined) this.acceptedModels = opts.acceptedModels;
    this.toolPresent = opts.toolPresent ?? true;
    this.replyFor = opts.reply;
  }

  async toolsList(req: DispatchRequest): Promise<string[]> {
    this.probes.push(`tools/list attempt=${req.attemptId}`);
    return this.toolPresent ? [RESULT_TOOL_NAME] : [];
  }

  async run(
    args: readonly string[],
    descriptor: ResultToolDescriptor | undefined,
    req: DispatchRequest,
  ): Promise<PiReply> {
    this.calls.push({ args: [...args], injected: descriptor !== undefined, prompt: req.prompt });
    return await this.replyFor(req);
  }
}
