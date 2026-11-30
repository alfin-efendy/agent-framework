// The ACP-primary drivers and the ACP permission-request contract (spec 3.2 rows
// 4/6/8, 7.5, 7.6).
//
// An Agent Client Protocol (ACP) client over stdio to a NAMED peer/mode. The
// shared base (`AcpDriverBase`) composes the transport-agnostic WAVE-2 structured
// cores:
//   - the run/step/attempt-scoped **result tool** injected in the `session/new`
//     request's `mcpServers`, confirmed by a non-consuming `tools/list` callability
//     probe that is authoritative, submitted through the outer envelope and settled
//     by `settleResultToolRung` (spec 7.5);
//   - the extract/validate/**repair** rung (`runRepairRung`), one bounded same-session
//     retry on bad output;
//   - **plain-text settlement** (`settleText`) for a schema-less call — it reads the
//     turn's terminal assistant text and NEVER substitutes a result tool with
//     `schema: true` (spec 3.2). A schema-less call settles as `text`; only a
//     schema-bearing call takes the result-tool/repair rung.
//
// Before prompting, every ACP session negotiates model + effort through
// `session/set_config_option` and refuses `setting-unsupported` when the peer cannot
// apply and confirm the request (spec 3.2). While the turn runs, `session/request_permission`
// is answered by the trusted `AcpPermissionBroker` (spec 7.6): it verifies the
// request's session/attempt, action and target against the effective step grant,
// selects the least-privileged agent-offered option authorizing just that action, or
// denies fail-closed, with each pending request on its own finite deadline bounded by
// the step. The shipping transport's unconditional cancellation of permission
// requests is replaced.
//
// The ACP wire is driven through a transport seam so the unit tests exercise the
// contract offline with scripted/recording transports (including a recording ACP
// permission transport); the real peer connection is probed on the Windows runner.

import { createHash } from "node:crypto";
import { makeErrorEnvelope } from "@afw/mcp-kit";
import { validate, formatErrors } from "@afw/schemas";
import type { CapabilityRecord, ErrorEnvelope } from "@afw/schemas";
import {
  hasAuthorSchema,
  runRepairRung,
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
import { grantAllowsWrite, raisesAbove, type Grant } from "../permissions/grant.ts";
import type {
  AgentDriver,
  AttemptBinding,
  CancelResult,
  DispatchRequest,
  DriverContext,
  OutputSource,
  ResultToolReceipt,
  Settlement,
} from "./types.ts";

export { RESULT_TOOL_NAME };

/** The provider's reply to a prompt over ACP. */
export type AcpPromptReply =
  | { readonly kind: "result-tool"; readonly envelope: ResultEnvelope }
  | { readonly kind: "text"; readonly text: string };

/** The model + effort the driver asks the peer to apply before prompting (spec 3.2). */
export interface AcpConfigWant {
  readonly model: string;
  readonly effort: string;
}

/** The categories a peer advertises (discovered before selection, spec 3.2). */
export interface AcpConfigOffer {
  readonly models: readonly string[];
  readonly efforts: readonly string[];
}

/** The peer's response to `session/set_config_option`: the confirmed effective values. */
export type AcpConfigResult =
  | { readonly applied: true; readonly model: string; readonly effort: string }
  | { readonly applied: false; readonly reason: string };

/** Hooks the driver passes into a prompt so the wire can reach the trusted runtime. */
export interface AcpPromptHooks {
  /** The trusted permission broker answering `session/request_permission` (spec 7.6). */
  readonly permissions?: AcpPermissionBroker;
}

/** The ACP transport seam. */
export interface AcpTransport {
  /**
   * Whether this transport performs a REAL OS process launch (`os-process`) or is a
   * scripted/in-process stand-in (`scripted`). The driver reports `in-process` only
   * for a `scripted` transport; any other transport (including one that omits this)
   * is treated as a real launch (review T11 finding B1).
   */
  readonly launch?: "os-process" | "scripted";
  /**
   * `session/new`, injecting the run-scoped result tool in `mcpServers`; returns the
   * session id and the tools the session reports. Implementations also tolerate an
   * `undefined` descriptor, which the driver passes for a schema-less (text) call and
   * for the repair rung — those inject NO result tool (the schema-less fix: no
   * `schema: true` substitution, spec 3.2).
   */
  sessionNew(
    descriptor: ResultToolDescriptor,
    req: DispatchRequest,
  ): Promise<{ sessionId: string; reportedTools: string[] }>;
  /** Non-consuming `tools/list` (or a ping); returns the tool names in the session. */
  toolsList(sessionId: string): Promise<string[]>;
  /** Discover the peer's advertised model and effort categories (spec 3.2). */
  configOffer?(sessionId: string, req: DispatchRequest): Promise<AcpConfigOffer>;
  /** Select model + effort with `session/set_config_option`; return the effective values. */
  setConfigOption?(
    sessionId: string,
    want: AcpConfigWant,
    req: DispatchRequest,
  ): Promise<AcpConfigResult>;
  /** Send the prompt and return the provider's reply. */
  prompt(sessionId: string, req: DispatchRequest, hooks?: AcpPromptHooks): Promise<AcpPromptReply>;
}

/** The structured-output mode the driver runs in (from the capability record). */
export type AcpStructuredMode = "tool" | "repair";

/** A named ACP route (primary or fallback), per the authoritative section 3.2 table. */
export interface AcpRoute {
  /** The route id, e.g. `opencode-acp`, `opencode-standalone`, `hermes-oneshot`. */
  readonly name: string;
  /** The transport family: native ACP, a CLI one-shot/standalone mode, or an HTTP server. */
  readonly kind: "acp" | "cli" | "http";
  /** The concrete wire the route drives, e.g. `opencode acp`, `hermes chat -q --oneshot`. */
  readonly transport: string;
  /** Where the credential for this route comes from (recorded, never stored). */
  readonly credentialRoute: string;
  /** True for the single primary route; the rest are named fallbacks. */
  readonly primary?: boolean;
  /** True for a documented login-free route (the OpenCode free-model route, a distinct route). */
  readonly loginFree?: boolean;
}

/** Construction options shared by every ACP-based driver. */
export interface AcpDriverOptions {
  /** An injectable clock (ms); defaults to `Date.now`. Offline tests supply a fake clock. */
  readonly now?: () => number;
  /**
   * The per-permission-request budget in ms; the request's deadline is
   * `min(now + budget, stepDeadline)`. Absent: each request's deadline is the whole
   * remaining step budget (still finite and bounded by the step, spec 7.6).
   */
  readonly permissionDeadlineMs?: number;
}

// --- Capability-template builder (co-located; aggregated by W3-INT) --------------

interface AcpTemplateOptions {
  readonly driver: string;
  readonly model: string;
  readonly hostOS: string;
  readonly structuredOutput: CapabilityRecord["structuredOutput"];
}

/**
 * The co-located capability-record template builder for an ACP-based driver. Every
 * `state` is `untested` until the GATE-2 probe observes it (spec 9.2); nothing is
 * `observed` from documentation. W3-INT aggregates the per-driver templates each
 * driver file exports.
 */
export function acpCapabilityTemplate(opts: AcpTemplateOptions): CapabilityRecord {
  const record: CapabilityRecord = {
    driver: opts.driver,
    adapterVersion: "0.0.0",
    model: opts.model,
    hostOS: opts.hostOS,
    policy: "phase-0",
    structuredOutput: opts.structuredOutput,
    effortLevels: ["low", "medium", "high"],
    usageAccounting: "admission-only",
    cancellation: "best-effort",
    sessionResume: false,
    mcpInjectionScope: "per-run",
    enforcement: { write: "os-sandbox", network: "os-sandbox" },
    executionBoundary: { state: "untested" } as CapabilityRecord["executionBoundary"],
    credentialSource: "bring-your-own harness login, supplied in the harness home",
    billingPrincipal: "the harness account that owns the provider login",
    states: {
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
    },
  };
  const result = validate("capability-record", record);
  if (!result.ok) {
    throw new Error(
      `capability record template for ${opts.driver} is invalid: ${formatErrors(result.errors)}`,
    );
  }
  return record;
}

/** The `acp-generic` capability record template (structured output: result-tool). */
export function acpGenericTemplate(hostOS = "windows", model = "default"): CapabilityRecord {
  return acpCapabilityTemplate({ driver: "acp-generic", model, hostOS, structuredOutput: "tool" });
}

// --- The ACP permission-request contract (spec 7.6) -----------------------------

/** The kind of action a `session/request_permission` asks to perform. */
export type PermissionAction = "read" | "write" | "network" | "tool";

/** One option the agent offers to authorize a requested action. */
export interface AcpPermissionOption {
  /** The exact offered id the broker returns when it selects this option. */
  readonly optionId: string;
  /** Whether the option authorizes just this turn (`allow-once`), persists, or rejects. */
  readonly kind: "allow-once" | "allow-always" | "reject";
  /** The privilege this option would confer, compared against the step grant. */
  readonly grant: Grant;
}

/** A pending `session/request_permission` the broker must answer. */
export interface AcpPermissionRequest {
  /** The id the request was opened under (tracks its deadline; a late reply is rejected). */
  readonly requestId: string;
  /** The ACP session the request belongs to. */
  readonly sessionId: string;
  /** The attempt the request belongs to. */
  readonly attempt: AttemptBinding;
  /** The action requested. */
  readonly action: PermissionAction;
  /** The target of the action (a path, a tool family, a host). */
  readonly target: string;
  /** The options the agent offers. */
  readonly options: readonly AcpPermissionOption[];
}

/** The broker's decision for a permission request. */
export type PermissionDecision =
  | { readonly decision: "allow"; readonly optionId: string; readonly option: AcpPermissionOption }
  | { readonly decision: "deny"; readonly code: "permission-denied"; readonly reason: string }
  | { readonly decision: "timeout"; readonly code: "permission-timeout"; readonly reason: string };

/** Construction options for the permission broker. */
export interface AcpPermissionBrokerOptions {
  /** The effective step grant every request is checked against. */
  readonly grant: Grant;
  /** The attempt the broker is bound to. */
  readonly attempt: AttemptBinding;
  /** The absolute step deadline (ms); every request's deadline is bounded by it. */
  readonly stepDeadlineAtMs: number;
  /** An injectable clock (ms); defaults to `Date.now`. */
  readonly now?: () => number;
  /** A per-request budget (ms); when absent, the whole remaining step budget is used. */
  readonly perRequestMs?: number;
}

function sameAttempt(a: AttemptBinding, b: AttemptBinding): boolean {
  return a.runId === b.runId && a.stepId === b.stepId && a.attemptId === b.attemptId;
}

const LEVEL_RANK = { "read-only": 0, "workspace-write": 1, full: 2 } as const;
const NETWORK_RANK = { off: 0, "broker-only": 1, on: 2 } as const;

/** Whether a grant authorizes the requested action against its target (spec 7.6). */
function authorizesAction(grant: Grant, action: PermissionAction, target: string): boolean {
  switch (action) {
    case "read":
      return true; // read is the privilege floor
    case "write":
      return grantAllowsWrite(grant.level);
    case "network":
      return grant.network !== "off";
    case "tool":
      return grant.tools.allow.includes(target) && !grant.tools.deny.includes(target);
  }
}

/** The privilege tuple of an option, least-privileged first (spec 7.6). */
function privilegeTuple(option: AcpPermissionOption): readonly number[] {
  return [
    LEVEL_RANK[option.grant.level],
    NETWORK_RANK[option.grant.network],
    option.kind === "allow-always" ? 1 : 0, // a one-shot grant is narrower than a persistent one
    option.grant.tools.allow.length,
  ];
}

/** Order two options by privilege; negative means `a` is less privileged than `b`. */
function comparePrivilege(a: AcpPermissionOption, b: AcpPermissionOption): number {
  const ta = privilegeTuple(a);
  const tb = privilegeTuple(b);
  for (let i = 0; i < ta.length; i += 1) {
    if (ta[i] !== tb[i]) return ta[i]! - tb[i]!;
  }
  return a.optionId < b.optionId ? -1 : a.optionId > b.optionId ? 1 : 0;
}

/**
 * The trusted broker that answers `session/request_permission` (spec 7.6). It
 * replaces the shipping transport's unconditional cancellation: it verifies the
 * request's session/attempt, action and target against the effective step grant,
 * selects the least-privileged agent-offered option authorizing just that action, or
 * denies fail-closed when none matches. Each pending request has its own finite
 * deadline bounded by the step deadline, is removed on settlement, and a late reply
 * is rejected. On expiry the request is cancelled with `permission-timeout`.
 */
export class AcpPermissionBroker {
  readonly #grant: Grant;
  readonly #attempt: AttemptBinding;
  readonly #stepDeadlineAtMs: number;
  readonly #now: () => number;
  readonly #perRequestMs: number | undefined;
  #sessionId: string | undefined;
  readonly #pending = new Map<string, number>(); // requestId -> deadlineAtMs

  constructor(opts: AcpPermissionBrokerOptions) {
    this.#grant = opts.grant;
    this.#attempt = { runId: opts.attempt.runId, stepId: opts.attempt.stepId, attemptId: opts.attempt.attemptId };
    this.#stepDeadlineAtMs = opts.stepDeadlineAtMs;
    this.#now = opts.now ?? (() => Date.now());
    this.#perRequestMs = opts.perRequestMs;
  }

  /** Bind the broker to the ACP session once `session/new` returns its id. */
  bindSession(sessionId: string): void {
    this.#sessionId = sessionId;
  }

  /** Open a pending request; its deadline is finite and bounded by the step deadline. */
  open(requestId: string): number {
    if (this.#pending.has(requestId)) throw new Error(`duplicate permission request id ${requestId}`);
    const now = this.#now();
    const budget = this.#perRequestMs ?? this.#stepDeadlineAtMs - now;
    const deadline = Math.min(now + Math.max(0, budget), this.#stepDeadlineAtMs);
    this.#pending.set(requestId, deadline);
    return deadline;
  }

  /** Resolve a pending request against the step grant; removes it. */
  resolve(request: AcpPermissionRequest): PermissionDecision {
    const deadline = this.#pending.get(request.requestId);
    if (deadline === undefined) {
      return {
        decision: "deny",
        code: "permission-denied",
        reason: `permission reply ${request.requestId} is late or was never opened`,
      };
    }
    this.#pending.delete(request.requestId);
    if (this.#now() > deadline) {
      return {
        decision: "timeout",
        code: "permission-timeout",
        reason: `permission request ${request.requestId} passed its deadline`,
      };
    }
    if (this.#sessionId !== undefined && request.sessionId !== this.#sessionId) {
      return {
        decision: "deny",
        code: "permission-denied",
        reason: "permission request bound to another session",
      };
    }
    if (!sameAttempt(request.attempt, this.#attempt)) {
      return {
        decision: "deny",
        code: "permission-denied",
        reason: "permission request bound to another attempt",
      };
    }
    return this.#select(request);
  }

  /** Cancel every pending request whose deadline has passed (the deadline fired). */
  sweepExpired(): { readonly requestId: string; readonly decision: PermissionDecision }[] {
    const now = this.#now();
    const fired: { requestId: string; decision: PermissionDecision }[] = [];
    for (const [id, deadline] of [...this.#pending]) {
      if (now > deadline) {
        this.#pending.delete(id);
        fired.push({
          requestId: id,
          decision: {
            decision: "timeout",
            code: "permission-timeout",
            reason: `permission request ${id} passed its deadline`,
          },
        });
      }
    }
    return fired;
  }

  /** Fail closed: cancel every still-pending request (cleanup backstop). */
  cancelAllPending(): string[] {
    const ids = [...this.#pending.keys()];
    this.#pending.clear();
    return ids;
  }

  /** The number of requests still pending (zero after settlement/cleanup). */
  pendingCount(): number {
    return this.#pending.size;
  }

  #select(request: AcpPermissionRequest): PermissionDecision {
    const compatible = request.options.filter(
      (option) =>
        option.kind !== "reject" &&
        authorizesAction(option.grant, request.action, request.target) &&
        !raisesAbove(option.grant, this.#grant),
    );
    if (compatible.length === 0) {
      return {
        decision: "deny",
        code: "permission-denied",
        reason: "no offered option authorizes just this action within the step grant",
      };
    }
    const selected = compatible.reduce((best, option) => (comparePrivilege(option, best) < 0 ? option : best));
    return { decision: "allow", optionId: selected.optionId, option: selected };
  }
}

/** An attempt-bound receipt over the failed attempt's error (keeps a failure journalable). */
function failedAttemptReceipt(attemptId: string, failure: ErrorEnvelope): ResultToolReceipt {
  // Not an "accepted output": the settle carries `failure` and no `value`, so the
  // outcome is unambiguous. The receipt binds the attempt id and digests the failure,
  // so a receipt-less result-tool failure is recorded truthfully rather than silently
  // dropped (the journal contract requires a receipt for the result-tool source).
  return {
    attemptId,
    outputDigest: createHash("sha256")
      .update(`failed-attempt|${failure.code}|${failure.message}`, "utf8")
      .digest("hex"),
  };
}

function settingUnsupported(detail: string): ErrorEnvelope {
  return makeErrorEnvelope({
    code: "setting-unsupported",
    message: `the ACP peer could not apply and confirm the requested model/effort: ${detail}`,
    remediation:
      "request a model and effort the peer advertises and confirms via session/set_config_option",
    retriable: false,
  });
}

// --- The shared ACP driver base -------------------------------------------------

/**
 * The shared ACP driver. It sets up the session (injecting the run-scoped result
 * tool for a schema-bearing tool-mode call), negotiates model + effort before
 * prompting, answers `session/request_permission` through the trusted
 * `AcpPermissionBroker`, and settles through the WAVE-2 structured cores. Concrete
 * drivers (`acp-generic`, `opencode`, `hermes`) specialise the id, routes and
 * capability template.
 */
export abstract class AcpDriverBase implements AgentDriver {
  abstract readonly id: string;
  readonly version = "0.0.0";
  /**
   * Real OS launch unless the transport is explicitly scripted. The supervisor uses
   * this to refuse a real dispatch when no verified OS confinement is established.
   */
  readonly launch: "os-process" | "in-process";
  protected readonly transport: AcpTransport;
  protected readonly mode: AcpStructuredMode;
  protected readonly now: () => number;
  protected readonly permissionDeadlineMs: number | undefined;

  constructor(transport: AcpTransport, mode: AcpStructuredMode, opts: AcpDriverOptions = {}) {
    this.transport = transport;
    this.mode = mode;
    this.launch = transport.launch === "scripted" ? "in-process" : "os-process";
    this.now = opts.now ?? (() => Date.now());
    this.permissionDeadlineMs = opts.permissionDeadlineMs;
  }

  abstract capability(ctx: DriverContext): Promise<CapabilityRecord>;

  /** The ordered named routes (primary first) this driver can drive (spec 3.2). */
  abstract routes(): readonly AcpRoute[];

  async dispatch(req: DispatchRequest, ctx?: DriverContext): Promise<Settlement> {
    const binding: AttemptBinding = { runId: req.runId, stepId: req.stepId, attemptId: req.attemptId };
    const schemaBearing = hasAuthorSchema(req.schema);
    // Rung selection mirrors `selectRung` (the OBSERVED-capability verification is the
    // supervisor's; the driver drives its configured, probe-selected rung): a
    // schema-less call ALWAYS settles as plain text — it never injects a result tool
    // with `schema: true` (the schema-less fix, spec 3.2).
    const source: OutputSource = !schemaBearing ? "text" : this.mode === "tool" ? "result-tool" : "repair";

    const useResultTool = schemaBearing && this.mode === "tool";
    const session = useResultTool
      ? new ResultToolSession(binding, req.schema as Record<string, unknown> | boolean)
      : undefined;
    const mount = session && ctx?.broker ? await session.mount(ctx.broker) : undefined;
    const brokered = !!mount;
    const broker = this.permissionBroker(req, binding);
    try {
      const descriptor: ResultToolDescriptor | undefined = session
        ? { ...session.descriptor(), ...(mount ? { endpoint: mount.endpoint } : {}) }
        : undefined;
      // The seam requires a descriptor; the driver passes `undefined` for a tool-less
      // (text/repair) session and every ACP transport tolerates it (no injection).
      const { sessionId } = await this.transport.sessionNew(descriptor as ResultToolDescriptor, req);
      broker.bindSession(sessionId);

      // Negotiate model + effort BEFORE prompting. Refuse `setting-unsupported` with
      // ZERO prompts when the peer cannot apply and confirm the request (spec 3.2).
      const negotiation = await this.negotiate(sessionId, req);
      if (negotiation) return this.failureSettlement(req, negotiation, source, sessionId);

      const hooks: AcpPromptHooks = { permissions: broker };
      let rung: RungSettlement;
      if (!schemaBearing) {
        rung = await this.dispatchText(req, sessionId, hooks);
      } else if (useResultTool) {
        rung = await this.dispatchTool(req, session!, sessionId, brokered, hooks);
      } else {
        rung = await this.dispatchRepair(req, sessionId, hooks);
      }
      return this.finalize(req, rung, brokered);
    } finally {
      await mount?.unmount();
      // Fail closed: cancel any permission request still pending on cleanup.
      broker.sweepExpired();
      broker.cancelAllPending();
    }
  }

  private permissionBroker(req: DispatchRequest, binding: AttemptBinding): AcpPermissionBroker {
    return new AcpPermissionBroker({
      grant: req.grant,
      attempt: binding,
      stepDeadlineAtMs: this.now() + req.timeoutMs,
      now: this.now,
      ...(this.permissionDeadlineMs !== undefined ? { perRequestMs: this.permissionDeadlineMs } : {}),
    });
  }

  private async negotiate(sessionId: string, req: DispatchRequest): Promise<ErrorEnvelope | undefined> {
    if (!this.transport.setConfigOption) return undefined;
    if (this.transport.configOffer) {
      const offer = await this.transport.configOffer(sessionId, req);
      if (!offer.models.includes(req.model) || !offer.efforts.includes(req.effort)) {
        return settingUnsupported(
          `the peer advertises models ${JSON.stringify(offer.models)} and efforts ` +
            `${JSON.stringify(offer.efforts)}, not model '${req.model}' effort '${req.effort}'`,
        );
      }
    }
    const applied = await this.transport.setConfigOption(sessionId, { model: req.model, effort: req.effort }, req);
    if (!applied.applied) return settingUnsupported(applied.reason);
    if (applied.model !== req.model || applied.effort !== req.effort) {
      return settingUnsupported(
        `the peer confirmed model '${applied.model}' effort '${applied.effort}', not the ` +
          `requested model '${req.model}' effort '${req.effort}'`,
      );
    }
    return undefined;
  }

  /** Plain-text settlement for a schema-less call (spec 3.2): no result tool, no receipt. */
  private async dispatchText(
    req: DispatchRequest,
    sessionId: string,
    hooks: AcpPromptHooks,
  ): Promise<RungSettlement> {
    const reply = await this.transport.prompt(sessionId, req, hooks);
    if (reply.kind !== "text") {
      return rungFailure(
        "text",
        makeErrorEnvelope({
          code: "text-settlement-missing",
          message:
            "a schema-less call expected terminal assistant text but the peer submitted a " +
            "result tool; a schema-less call settles as text, never a result tool",
          remediation: "return assistant text for a schema-less call",
          retriable: true,
        }),
        sessionId,
      );
    }
    return settleText(reply.text, sessionId);
  }

  /** The result-tool rung with the authoritative non-consuming callability probe. */
  private async dispatchTool(
    req: DispatchRequest,
    session: ResultToolSession,
    sessionId: string,
    brokered: boolean,
    hooks: AcpPromptHooks,
  ): Promise<RungSettlement> {
    // Non-consuming callability probe: the LIVE `tools/list` is authoritative. When
    // the tool is absent the attempt fails BEFORE any prompt (no text scraping).
    const listed = await this.transport.toolsList(sessionId);
    const callable = session.probeCallable(listed);
    if (!callable) {
      return settleResultToolRung({ callable: false, session, expected: session.binding, nativeSessionId: sessionId });
    }
    const reply = await this.transport.prompt(sessionId, req, hooks);
    // Brokered: the mounted handler already submitted during the prompt. Direct: a
    // result-tool reply carries the submission envelope; assistant text submits
    // nothing (the core settles it as `result-tool-missing-submission`).
    if (!brokered && reply.kind === "result-tool") session.submit(reply.envelope);
    return settleResultToolRung({ callable: true, session, expected: session.binding, nativeSessionId: sessionId });
  }

  /** The extract/validate/repair rung: one bounded same-session retry on bad output. */
  private async dispatchRepair(
    req: DispatchRequest,
    sessionId: string,
    hooks: AcpPromptHooks,
  ): Promise<RungSettlement> {
    return runRepairRung({
      attemptId: req.attemptId,
      sessionId,
      ...(req.schema !== undefined ? { schema: req.schema } : {}),
      prompt: async (attemptId, expectedSession) => {
        const reply = await this.transport.prompt(expectedSession, { ...req, attemptId }, hooks);
        return { sessionId: expectedSession, text: reply.kind === "text" ? reply.text : "" };
      },
    });
  }

  private finalize(req: DispatchRequest, rung: RungSettlement, brokered: boolean): Settlement {
    const nativeSessionId = rung.nativeSessionId;
    if (rung.outcome === "failure") {
      return {
        opId: req.opId,
        outcome: "failure",
        failure: rung.failure,
        usage: { driver: this.id },
        sideEffect: "none",
        outputSource: rung.outputSource,
        ...(nativeSessionId ? { nativeSessionId } : {}),
        // The journal contract requires a receipt whenever `outputSource` is
        // `result-tool`, success OR failure. The cores produce receiptless failures,
        // so a non-brokered result-tool failure carries an attempt-bound
        // failed-attempt receipt (a brokered failure settles through the broker). A
        // repair/text failure needs none.
        ...(rung.outputSource === "result-tool" && !brokered
          ? { resultToolReceipt: failedAttemptReceipt(req.attemptId, rung.failure) }
          : {}),
        raw: { driver: this.id, failure: true },
      };
    }
    const receipt = rung.outputSource === "result-tool" ? rung.resultToolReceipt : undefined;
    return {
      opId: req.opId,
      outcome: "value",
      value: rung.value,
      usage: { driver: this.id },
      sideEffect: "none",
      outputSource: rung.outputSource,
      ...(nativeSessionId ? { nativeSessionId } : {}),
      ...(receipt ? { resultToolReceipt: receipt } : {}),
      raw: { driver: this.id },
    };
  }

  private failureSettlement(
    req: DispatchRequest,
    failure: ErrorEnvelope,
    source: OutputSource,
    sessionId?: string,
  ): Settlement {
    return {
      opId: req.opId,
      outcome: "failure",
      failure,
      usage: { driver: this.id },
      sideEffect: "none",
      outputSource: source,
      ...(sessionId ? { nativeSessionId: sessionId } : {}),
      raw: { driver: this.id, failure: true },
    };
  }

  async cancel(opId: string): Promise<CancelResult> {
    return { opId, cancelled: "best-effort" };
  }
}

/** The `acp-generic` driver: ACP over stdio to a NAMED peer/mode (spec 3.2 row 8). */
export class AcpGenericDriver extends AcpDriverBase {
  readonly id = "acp-generic";
  /** The named peer/mode the generic driver drives. */
  readonly peer: string;

  constructor(
    transport: AcpTransport,
    mode: AcpStructuredMode = "tool",
    opts: AcpDriverOptions & { readonly peer?: string } = {},
  ) {
    super(transport, mode, opts);
    this.peer = opts.peer ?? "acp-peer";
  }

  async capability(ctx: DriverContext): Promise<CapabilityRecord> {
    return acpGenericTemplate(ctx.hostOS, ctx.model);
  }

  routes(): readonly AcpRoute[] {
    return [
      {
        name: this.peer,
        kind: "acp",
        transport: `ACP over stdio to ${this.peer}`,
        credentialRoute: "per agent/peer",
        primary: true,
      },
    ];
  }
}

// --- Co-located offline transports ----------------------------------------------

/** A scripted ACP transport for offline tests (no negotiation; minimal wire). */
export class ScriptedAcpTransport implements AcpTransport {
  /** Scripted: no real process is launched, so the driver counts as in-process. */
  readonly launch = "scripted" as const;
  readonly events: string[] = [];
  /** Tools the live `tools/list` probe reports (authoritative). */
  private readonly toolsListed: boolean;
  /** Tools the `session/new` response advertises (NOT authoritative). */
  private readonly sessionAdvertises: boolean;
  private readonly replyFor: (req: DispatchRequest) => AcpPromptReply;
  private sessionCounter = 0;

  constructor(opts: {
    /** Whether the live `tools/list` probe reports the tool (default = toolsPresent). */
    toolsPresent?: boolean;
    /** Whether `tools/list` reports it; overrides `toolsPresent` when set. */
    toolsListed?: boolean;
    /** Whether `session/new` advertises it; overrides `toolsPresent` when set. */
    sessionAdvertises?: boolean;
    reply: (req: DispatchRequest) => AcpPromptReply;
  }) {
    const base = opts.toolsPresent ?? true;
    this.toolsListed = opts.toolsListed ?? base;
    this.sessionAdvertises = opts.sessionAdvertises ?? base;
    this.replyFor = opts.reply;
  }

  async sessionNew(
    descriptor: ResultToolDescriptor | undefined,
    req: DispatchRequest,
  ): Promise<{ sessionId: string; reportedTools: string[] }> {
    this.sessionCounter += 1;
    this.events.push(
      descriptor
        ? `session/new injected=${descriptor.name} scope=${descriptor.scope.attemptId}`
        : `session/new scope=${req.attemptId}`,
    );
    return {
      sessionId: "acp-session-1",
      reportedTools: descriptor && this.sessionAdvertises ? [descriptor.name] : [],
    };
  }

  async toolsList(sessionId: string): Promise<string[]> {
    this.events.push(`tools/list ${sessionId}`);
    return this.toolsListed ? [RESULT_TOOL_NAME] : [];
  }

  async prompt(sessionId: string, req: DispatchRequest, _hooks?: AcpPromptHooks): Promise<AcpPromptReply> {
    this.events.push(`prompt ${sessionId} attempt=${req.attemptId}`);
    return this.replyFor(req);
  }
}

/** Options for the reusable recording ACP transport. */
export interface RecordingAcpTransportOptions {
  /** The advertised model/effort categories; defaults to exactly the requested pair. */
  readonly offer?: AcpConfigOffer;
  /** An override of the `session/set_config_option` confirmation behaviour. */
  readonly confirm?: (want: AcpConfigWant) => AcpConfigResult;
  /** Whether `tools/list` reports the injected result tool (default true). */
  readonly toolAvailable?: boolean;
  /** The provider's reply once the turn runs (default a short text). */
  readonly reply?: (req: DispatchRequest) => AcpPromptReply;
  /** The ACP session id this transport reports. */
  readonly sessionId?: string;
  /** A label prefix for recorded wire controls (route-specific). */
  readonly controlLabel?: string;
}

/**
 * A recording ACP transport that asserts the actual negotiated controls and prompt
 * count (spec 3.2 "How it is tested"). It implements the negotiation seam so the
 * `setting-unsupported` refusal and the confirmed-control success are exercised
 * offline. Concrete driver files subclass it to record route-specific wire controls.
 */
export class RecordingAcpTransport implements AcpTransport {
  readonly launch = "scripted" as const;
  readonly events: string[] = [];
  /** The actual outbound model/effort controls the driver had the peer apply. */
  readonly wireControls: string[] = [];
  /** The number of prompts sent (zero on a pre-prompt refusal). */
  prompts = 0;
  protected readonly opts: RecordingAcpTransportOptions;

  constructor(opts: RecordingAcpTransportOptions = {}) {
    this.opts = opts;
  }

  protected sessionId(): string {
    return this.opts.sessionId ?? "acp-recording-1";
  }

  protected toolAvailable(): boolean {
    return this.opts.toolAvailable ?? true;
  }

  async sessionNew(
    descriptor: ResultToolDescriptor | undefined,
    req: DispatchRequest,
  ): Promise<{ sessionId: string; reportedTools: string[] }> {
    this.events.push(`session/new${descriptor ? ` injected=${descriptor.name}` : ""} scope=${req.attemptId}`);
    return {
      sessionId: this.sessionId(),
      reportedTools: descriptor && this.toolAvailable() ? [descriptor.name] : [],
    };
  }

  async toolsList(sessionId: string): Promise<string[]> {
    this.events.push(`tools/list ${sessionId}`);
    return this.toolAvailable() ? [RESULT_TOOL_NAME] : [];
  }

  async configOffer(_sessionId: string, req: DispatchRequest): Promise<AcpConfigOffer> {
    return this.opts.offer ?? { models: [req.model], efforts: [req.effort] };
  }

  async setConfigOption(
    _sessionId: string,
    want: AcpConfigWant,
    req: DispatchRequest,
  ): Promise<AcpConfigResult> {
    const result = this.opts.confirm ? this.opts.confirm(want) : this.defaultConfirm(want);
    if (result.applied) this.wireControls.push(this.formatControl(result, req));
    else this.events.push(`set_config_option rejected model=${want.model} effort=${want.effort}`);
    return result;
  }

  protected defaultConfirm(want: AcpConfigWant): AcpConfigResult {
    const offer = this.opts.offer;
    if (offer && (!offer.models.includes(want.model) || !offer.efforts.includes(want.effort))) {
      return { applied: false, reason: `peer does not advertise model '${want.model}' effort '${want.effort}'` };
    }
    return { applied: true, model: want.model, effort: want.effort };
  }

  /** Format one recorded wire control; subclasses override for route-specific encodings. */
  protected formatControl(
    applied: { readonly model: string; readonly effort: string },
    _req: DispatchRequest,
  ): string {
    return `${this.opts.controlLabel ?? "session/set_config_option"} model=${applied.model} effort=${applied.effort}`;
  }

  async prompt(sessionId: string, req: DispatchRequest, _hooks?: AcpPromptHooks): Promise<AcpPromptReply> {
    this.prompts += 1;
    this.events.push(`prompt ${sessionId} attempt=${req.attemptId}`);
    return (this.opts.reply ?? (() => ({ kind: "text" as const, text: "ok" })))(req);
  }
}

/** Options for the recording ACP permission transport. */
export interface RecordingAcpPermissionOptions {
  /** The shared clock (ms) the driver's broker reads. */
  readonly now: () => number;
  /** Advance the shared clock (to fire a held request's deadline). */
  readonly advance: (ms: number) => void;
  /** How far to advance past a held request's deadline (default 10_000 ms). */
  readonly holdAdvanceMs?: number;
  /** The final prompt reply once the permission recording has run (default text). */
  readonly reply?: (req: DispatchRequest) => AcpPromptReply;
}

/**
 * The recording ACP permission transport (spec 7.6). During the prompt it plays the
 * canonical permission recording through the trusted broker it receives in the prompt
 * hooks: a once-only permitted write beside a broader choice, then only an
 * incompatible choice, then one request held past its deadline while another
 * completes. It records the per-request decisions, the intended writes actually
 * executed, and the pending count after cleanup — so a test asserts the selected id or
 * typed refusal, exactly one intended write in the permitted case, zero
 * denied/timed-out executions and zero pending requests after cleanup.
 */
export class RecordingAcpPermissionTransport implements AcpTransport {
  readonly launch = "scripted" as const;
  readonly events: string[] = [];
  readonly decisions: { readonly requestId: string; readonly decision: PermissionDecision }[] = [];
  /** The targets of writes the agent actually executed (only on an allow). */
  readonly executedWrites: string[] = [];
  /** The broker's pending count once the recording has cleaned up (expected 0). */
  pendingAfterCleanup = -1;
  private readonly opts: RecordingAcpPermissionOptions;
  private readonly sid = "acp-perm-session-1";

  constructor(opts: RecordingAcpPermissionOptions) {
    this.opts = opts;
  }

  async sessionNew(
    descriptor: ResultToolDescriptor | undefined,
    req: DispatchRequest,
  ): Promise<{ sessionId: string; reportedTools: string[] }> {
    this.events.push(`session/new${descriptor ? ` injected=${descriptor.name}` : ""} scope=${req.attemptId}`);
    return { sessionId: this.sid, reportedTools: descriptor ? [descriptor.name] : [] };
  }

  async toolsList(sessionId: string): Promise<string[]> {
    this.events.push(`tools/list ${sessionId}`);
    return [];
  }

  async prompt(sessionId: string, req: DispatchRequest, hooks?: AcpPromptHooks): Promise<AcpPromptReply> {
    this.events.push(`prompt ${sessionId} attempt=${req.attemptId}`);
    if (hooks?.permissions) this.playRecording(sessionId, req, hooks.permissions);
    return (this.opts.reply ?? (() => ({ kind: "text" as const, text: "done" })))(req);
  }

  private playRecording(sessionId: string, req: DispatchRequest, broker: AcpPermissionBroker): void {
    const attempt: AttemptBinding = { runId: req.runId, stepId: req.stepId, attemptId: req.attemptId };
    const writeGrant: Grant = { level: "workspace-write", tools: { allow: [], deny: [] }, network: req.grant.network };
    const fullGrant: Grant = { level: "full", tools: { allow: [], deny: [] }, network: req.grant.network };
    const readGrant: Grant = { level: "read-only", tools: { allow: [], deny: [] }, network: "off" };

    // 1. A once-only permitted write BESIDE a broader (persistent) choice.
    broker.open("perm-write");
    this.decide(broker, {
      requestId: "perm-write",
      sessionId,
      attempt,
      action: "write",
      target: "src/out.txt",
      options: [
        { optionId: "allow-write-once", kind: "allow-once", grant: writeGrant },
        { optionId: "allow-write-always", kind: "allow-always", grant: writeGrant },
      ],
    });

    // 2. Only an incompatible choice (it raises above the step grant) — deny.
    broker.open("perm-incompatible");
    this.decide(broker, {
      requestId: "perm-incompatible",
      sessionId,
      attempt,
      action: "write",
      target: "src/out.txt",
      options: [{ optionId: "allow-write-full", kind: "allow-always", grant: fullGrant }],
    });

    // 3. Hold one request past its deadline while another completes.
    broker.open("perm-held"); // opened first, resolved last (it will time out)
    broker.open("perm-read");
    this.decide(broker, {
      requestId: "perm-read",
      sessionId,
      attempt,
      action: "read",
      target: "src/out.txt",
      options: [{ optionId: "allow-read-once", kind: "allow-once", grant: readGrant }],
    });
    this.opts.advance(this.opts.holdAdvanceMs ?? 10_000); // the held request's deadline fires
    for (const fired of broker.sweepExpired()) {
      this.events.push(`permission ${fired.requestId} ${fired.decision.decision}`);
      this.decisions.push(fired);
    }
    this.pendingAfterCleanup = broker.pendingCount();
  }

  private decide(broker: AcpPermissionBroker, request: AcpPermissionRequest): void {
    const decision = broker.resolve(request);
    this.events.push(`permission ${request.requestId} ${decision.decision}`);
    this.decisions.push({ requestId: request.requestId, decision });
    if (decision.decision === "allow" && request.action === "write") {
      this.executedWrites.push(request.target);
    }
  }
}
