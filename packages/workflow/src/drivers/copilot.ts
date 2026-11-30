// The `copilot` driver (spec section 3.2 row 7, 3.1).
//
// Drives Copilot CLI over `copilot -p --output-format json` (primary) with the
// named `copilot --acp` fallback over the `acp-generic` driver. Structured output
// uses the **run/step/attempt-scoped result tool** injected over **native MCP**:
// the runtime registers the one-shot result tool as an MCP server on the worker's
// own allow-listed broker endpoint, confirms it is callable with a non-consuming
// `tools/list` probe that is authoritative (an absent tool fails the attempt, it
// never scrapes assistant text), and settles on the single accepted submission
// with a persisted receipt. A schema-less call settles as plain text with
// `outputSource: "text"` — no schema flag, no result tool, no receipt.
//
// Model and effort travel on the wire as `--model` and `--effort` on the actual
// invocation (section 3.2). When the mode cannot confirm a requested setting the
// driver refuses with `setting-unsupported` **before** sending a prompt.
//
// The `--acp` fallback is a **named concrete route** over the `acp-generic` driver.
// To keep this driver decoupled from its wave-mate, the fallback peer is supplied
// as an injected `AgentDriver` (wired at composition); it never switches credential
// route or widens the grant, so the fallback is verified simply by its being the
// declared fallback before it starts (spec 3.2).
//
// Recovery (section 3.1): Copilot CLI's JSON mode supplies no provider idempotency
// key and no operation locator the probe has demonstrated, so the capability
// template leaves every recovery dimension untested; the driver never claims a
// durable backend handle it has not observed.
//
// The Copilot wire is driven through a transport seam so the unit tests exercise
// the contract offline and deterministically with a scripted/recording transport;
// the real `copilot` process is exercised only by the Windows capability probe
// (GATE-2).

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

/** Copilot's reply over the JSON mode: a result-tool submission or plain assistant text. */
export type CopilotReply =
  | { readonly kind: "result-tool"; readonly envelope: ResultEnvelope; readonly sessionId?: string }
  | { readonly kind: "text"; readonly text: string; readonly sessionId?: string };

/** The seam through which the driver drives `copilot -p --output-format json`. */
export interface CopilotTransport {
  /**
   * Whether this transport performs a REAL OS process launch (`os-process`) or is a
   * scripted/in-process stand-in (`scripted`). The driver reports `in-process` only
   * for a `scripted` transport; any other value (including an omitted one) is treated
   * as a real launch, so a real spawner can never be mistaken for a scripted one.
   */
  readonly launch?: "os-process" | "scripted";
  /** Whether the primary JSON route is reachable; `false` triggers the `--acp` fallback. */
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
  ): Promise<CopilotReply>;
}

/** Build the argv for one Copilot dispatch (`-p`, JSON output, `--model`, `--effort`). */
export function buildCopilotArgs(req: DispatchRequest): string[] {
  return ["-p", req.prompt, "--output-format", "json", "--model", req.model, "--effort", req.effort];
}

/** Refuse a setting the mode cannot apply and confirm, before any prompt (section 3.2). */
function settingUnsupported(req: DispatchRequest, transport: CopilotTransport): ErrorEnvelope | undefined {
  if (transport.acceptedEfforts && !transport.acceptedEfforts.includes(req.effort)) {
    return makeErrorEnvelope({
      code: "setting-unsupported",
      message: `the copilot route cannot apply and confirm effort "${req.effort}"`,
      remediation: "request an effort the route advertises, or select another route",
      retriable: false,
    });
  }
  if (transport.acceptedModels && !transport.acceptedModels.includes(req.model)) {
    return makeErrorEnvelope({
      code: "setting-unsupported",
      message: `the copilot route cannot apply and confirm model "${req.model}"`,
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
    usage: { driver: "copilot", route },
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
        raw: { driver: "copilot", route },
      };
    }
    return { ...base, outcome: "value", value: rung.value, raw: { driver: "copilot", route } };
  }
  return { ...base, outcome: "failure", failure: rung.failure, raw: { driver: "copilot", route, failure: true } };
}

/** The `copilot` driver: result-tool over native MCP, with the `--acp` fallback. */
export class CopilotDriver implements AgentDriver {
  readonly id = "copilot";
  readonly version = "0.0.0";
  /** Real OS launch unless the primary transport is explicitly scripted. */
  readonly launch: "os-process" | "in-process";
  private readonly primary: CopilotTransport;
  private readonly fallback?: AgentDriver;

  /**
   * @param primary the `copilot -p --output-format json` transport.
   * @param fallback the injected `acp-generic` driver for the `copilot --acp` route.
   */
  constructor(primary: CopilotTransport, fallback?: AgentDriver) {
    this.primary = primary;
    if (fallback !== undefined) this.fallback = fallback;
    this.launch = primary.launch === "scripted" ? "in-process" : "os-process";
  }

  async capability(ctx: DriverContext): Promise<CapabilityRecord> {
    return copilotTemplate(ctx.hostOS, ctx.model);
  }

  async dispatch(req: DispatchRequest, ctx?: DriverContext): Promise<Settlement> {
    // The primary JSON route unless it is unreachable, in which case the named
    // `copilot --acp` fallback over the injected acp-generic driver. The fallback
    // runs the SAME request (same grant, same credential), a named concrete route,
    // so it never widens authority (spec 3.2).
    if (this.primary.available === false) {
      if (!this.fallback) {
        return this.failure(
          req,
          makeErrorEnvelope({
            code: "route-unavailable",
            message: "the copilot JSON route is unreachable and no --acp fallback peer is configured",
            remediation: "configure the copilot --acp fallback peer, or make the JSON route reachable",
            retriable: true,
          }),
          "copilot -p --output-format json",
        );
      }
      return this.fallback.dispatch(req, ctx);
    }

    const route = "copilot -p --output-format json";
    // Model/effort apply to every call; refuse an unconfirmable setting before any prompt.
    const bad = settingUnsupported(req, this.primary);
    if (bad) return this.failure(req, bad, route);

    return req.schema !== undefined
      ? this.resultToolRoute(req, ctx, route)
      : this.textRoute(req, route);
  }

  /** The result-tool rung over native MCP: inject, probe callability, submit, settle. */
  private async resultToolRoute(
    req: DispatchRequest,
    ctx: DriverContext | undefined,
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
      const args = buildCopilotArgs(req);
      // Non-consuming native-MCP callability probe: the LIVE list is authoritative.
      const listed = await this.primary.toolsList(req);
      const callable = session.probeCallable(listed);
      let nativeSessionId: string | undefined;
      if (callable) {
        const reply = await this.primary.run(args, descriptor, req);
        nativeSessionId = reply.sessionId;
        // Brokered: the agent submitted through the broker during `run`. Non-brokered:
        // submit the returned envelope here. Text is never submitted, so it settles as
        // a missing-submission failure, never a text success.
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
  private async textRoute(req: DispatchRequest, route: string): Promise<Settlement> {
    const args = buildCopilotArgs(req);
    const reply = await this.primary.run(args, undefined, req);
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
      usage: { driver: "copilot", route },
      sideEffect: "none",
      outputSource,
      raw: { driver: "copilot", route, failure: true },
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
 * The `copilot` capability record template (structured output: `tool` — the
 * terminating result tool). Every `state` is `untested`: nothing is `observed`
 * from documentation. The real states — and the observed `executionBoundary` —
 * are filled by the reproducible capability probe on the Windows runner (GATE-2),
 * never here. W3-INT aggregates this template into `capability.ts`.
 */
export function copilotTemplate(hostOS = "windows", model = "default"): CapabilityRecord {
  const record: CapabilityRecord = {
    driver: "copilot",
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
    credentialSource: "bring-your-own Copilot subscription login, supplied in the harness home",
    billingPrincipal: "the Copilot subscription that owns the login",
    states: untestedStates(),
  };
  const result = validate("capability-record", record);
  if (!result.ok) {
    throw new Error(`capability record template for copilot is invalid: ${formatErrors(result.errors)}`);
  }
  return record;
}

/**
 * A scripted/recording Copilot transport for offline tests. It records the argv and
 * whether the result tool was injected, answers the native-MCP callability probe,
 * and returns a scripted reply (or lets a broker-aware reply submit through the
 * broker). The driver counts as in-process because no real process is launched.
 */
export class ScriptedCopilotTransport implements CopilotTransport {
  readonly launch = "scripted" as const;
  readonly available: boolean;
  readonly acceptedEfforts?: readonly string[];
  readonly acceptedModels?: readonly string[];
  /** One entry per `run` call: the argv and whether the result tool was injected. */
  readonly calls: { args: string[]; injected: boolean; prompt: string }[] = [];
  /** One entry per non-consuming `tools/list` probe. */
  readonly probes: string[] = [];
  private readonly toolPresent: boolean;
  private readonly replyFor: (req: DispatchRequest) => CopilotReply | Promise<CopilotReply>;

  constructor(opts: {
    available?: boolean;
    acceptedEfforts?: readonly string[];
    acceptedModels?: readonly string[];
    /** Whether the live native-MCP `tools/list` probe reports the tool (default true). */
    toolPresent?: boolean;
    reply: (req: DispatchRequest) => CopilotReply | Promise<CopilotReply>;
  }) {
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
  ): Promise<CopilotReply> {
    this.calls.push({ args: [...args], injected: descriptor !== undefined, prompt: req.prompt });
    return await this.replyFor(req);
  }
}
