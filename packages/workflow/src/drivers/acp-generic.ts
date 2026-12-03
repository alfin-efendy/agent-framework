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

import { relativeWorktreePath } from "./worktree-path.ts";
import { confinedNamedRoutes, type NamedRouteOperations, type NamedRouteOptions } from "./named-route.ts";
import { claimWireAuthority, openWireLog, snapshotHandle, type WireLogWriter } from "./wire-record.ts";
import { admittedObservedModel, attestWriterRung, deliveryFailure, dispatchRung, type WriterOutputSource } from "./dispatch-policy.ts";
import type { OperationLookup, OperationLookupResult } from "../contracts/backend-handle.ts";
import type { BrokeredMount } from "../contracts/broker.ts";
import { makeErrorEnvelope } from "@afw/mcp-kit";
import { validate, formatErrors } from "@afw/schemas";
import type { CapabilityRecord, ErrorEnvelope } from "@afw/schemas";
import {
  hasAuthorSchema,
  runRepairRung,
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
export type AcpPromptReply = (
  | { readonly kind: "result-tool"; readonly envelope: ResultEnvelope }
  | { readonly kind: "text"; readonly text: string }) & {
    readonly sessionId: string;
    readonly turnId: string;
    readonly reportedChanges?: readonly string[];
    /**
     * The model id the PEER reported for this turn in its own terminal evidence, when it
     * reports one. It must equal the requested model (a contradictory runtime receipt
     * fails the attempt) and it becomes the settlement's `observedModel`.
     */
    readonly model?: string;
    /**
     * The provider's output-token total of the end turn, where the protocol carries one
     * (absent: none; a missing, null or malformed count is never a zero).
     */
    readonly providerOutputTokens?: number;
  };

export interface AcpResultMount extends ResultToolDescriptor {
  readonly endpoint: string;
  readonly wasListed: () => boolean;
  readonly accepted: () => { envelope: ResultEnvelope; receipt: ResultToolReceipt } | undefined;
}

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
  readonly inspect?: (payload: unknown) => void;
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
  readonly route?: string;
  readonly routeIdentity?: { readonly peer: string; readonly credentialSource: string; readonly billingPrincipal: string } | undefined;
  /**
   * The transport surfaces the harness's own advertised tools in `sessionNew`'s
   * `reportedTools` (the GATE-2 tool inspection reads them from the adapter's wire
   * record). A transport that omits this reports no harness tool listing.
   */
  readonly reportsTools?: boolean;
  closeSession?(sessionId: string): void;
  cancel?(sessionId: string): Promise<void>;
  /**
   * `session/new`, injecting the run-scoped result tool in `mcpServers`; returns the
   * session id and the tools the session reports. Implementations also tolerate an
   * `undefined` descriptor, which the driver passes for a schema-less (text) call and
   * for the repair rung — those inject NO result tool (the schema-less fix: no
   * `schema: true` substitution, spec 3.2).
   */
  sessionNew(
    descriptor: AcpResultMount | undefined,
    req: DispatchRequest,
    source?: OutputSource,
    signal?: AbortSignal,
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
export interface AcpDriverOptions extends NamedRouteOptions {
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
  readonly policy?: string;
  readonly route?: AcpRoute;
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
    policy: opts.policy ?? "phase-0",
    ...(opts.route ? { mode: opts.route.name } : {}),
    structuredOutput: opts.structuredOutput,
    effortLevels: ["low", "medium", "high"],
    usageAccounting: "admission-only",
    cancellation: "best-effort",
    sessionResume: false,
    mcpInjectionScope: "per-run",
    enforcement: { write: "os-sandbox", network: "os-sandbox" },
    executionBoundary: { state: "untested" } as CapabilityRecord["executionBoundary"],
    credentialSource: opts.route?.credentialRoute ?? "configured peer credential source",
    billingPrincipal: opts.route?.loginFree ? "free-model provider quota" : "configured peer billing principal",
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

/**
 * The `acp-generic` capability record template (structured output: result-tool).
 * `acp-generic` is a Phase-0 driver: its template keeps the Phase-0 policy label by
 * default; a Phase-1 caller passes its policy explicitly, and a live driver record
 * always carries its dispatch context's policy.
 */
export function acpGenericTemplate(hostOS = "windows", model = "default", policy = "phase-0"): CapabilityRecord {
  return acpCapabilityTemplate({ driver: "acp-generic", model, hostOS, policy, structuredOutput: "tool" });
}

/**
 * The concrete ACP fallback peers of the T1 harnesses (spec section 3.2), each a named
 * route `acp-generic` drives. The names are the pin keys of `ACP_PEER_HARNESS` in
 * `@afw/schemas` (a covered peer reuses its harness's pins). The first row is the
 * table's primary only for enumeration order; each `AcpGenericDriver` instance drives
 * exactly one named peer.
 */
export const ACP_GENERIC_PEER_ROUTES: readonly AcpRoute[] = Object.freeze([
  Object.freeze({
    name: "claude-agent-acp", kind: "acp", primary: true, credentialRoute: "per agent/peer",
    transport: "claude-agent-acp over ACP stdio (the Claude Code fallback peer)",
  } as const),
  Object.freeze({
    name: "codex-acp", kind: "acp", credentialRoute: "per agent/peer",
    transport: "codex-acp over ACP stdio (the Codex fallback peer)",
  } as const),
  Object.freeze({
    name: "agy-acp", kind: "acp", credentialRoute: "per agent/peer",
    transport: "agy acp over ACP stdio (the Antigravity fallback peer)",
  } as const),
  Object.freeze({
    name: "copilot-acp", kind: "acp", credentialRoute: "per agent/peer",
    transport: "copilot --acp over ACP stdio (the Copilot CLI fallback peer)",
  } as const),
  Object.freeze({
    name: "cursor-agent-acp", kind: "acp", credentialRoute: "per agent/peer",
    transport: "cursor-agent acp over ACP stdio (the Cursor generic ACP peer; Cursor has no dedicated driver)",
  } as const),
]);

/**
 * The covered peers reached ONLY through `acp-generic` (no dedicated Phase-1 driver owns
 * them, so they are no driver's named fallback): the Cursor agent.
 */
export const ACP_GENERIC_ONLY_PEERS: readonly string[] = Object.freeze(["cursor-agent-acp"]);

/** The named ACP fallback peer of each driver that has one (a row name of `ACP_GENERIC_PEER_ROUTES`). */
export const ACP_FALLBACK_PEERS = Object.freeze({
  "claude-cli": "claude-agent-acp",
  "codex-exec": "codex-acp",
  "agy-cli": "agy-acp",
  copilot: "copilot-acp",
} as const);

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
  readonly worktree?: string;
  readonly endpoint?: string | undefined;
  readonly stepDeadlineAtMs: number;
  /** An injectable clock (ms); defaults to `Date.now`. */
  readonly now?: () => number;
  /** A per-request budget (ms); when absent, the whole remaining step budget is used. */
  readonly perRequestMs?: number | undefined;
}

function sameAttempt(a: AttemptBinding, b: AttemptBinding): boolean {
  return a.runId === b.runId && a.stepId === b.stepId && a.attemptId === b.attemptId;
}

const LEVEL_RANK = { "read-only": 0, "workspace-write": 1, full: 2 } as const;
const NETWORK_RANK = { off: 0, "broker-only": 1, on: 2 } as const;

function authorizesAction(grant: Grant, action: PermissionAction, target: string, root?: string, endpoint?: string): boolean {
  switch (action) {
    case "read": return !!relativeWorktreePath(root, target);
    case "write": return grantAllowsWrite(grant.level) && !!relativeWorktreePath(root, target);
    case "network": {
      if (grant.network === "off") return false;
      try {
        const url = new URL(target);
        if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return false;
        return grant.network === "on" || (!!endpoint && url.href === new URL(endpoint.includes("://") ? endpoint : "http://" + endpoint + "/").href);
      } catch { return false; }
    }
    case "tool": return grant.tools.allow.includes(target) && !grant.tools.deny.includes(target);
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
  readonly #worktree: string | undefined;
  readonly #endpoint: string | undefined;
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #attempt: AttemptBinding;
  readonly #stepDeadlineAtMs: number;
  readonly #now: () => number;
  readonly #perRequestMs: number | undefined;
  #sessionId: string | undefined;
  readonly #pending = new Map<string, number>(); // requestId -> deadlineAtMs

  constructor(opts: AcpPermissionBrokerOptions) {
    this.#grant = opts.grant;
    this.#worktree = opts.worktree; this.#endpoint = opts.endpoint;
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
  open(requestId: string, onExpiry?: () => void): number {
    if (this.#pending.has(requestId)) throw new Error(`duplicate permission request id ${requestId}`);
    const now = this.#now();
    const budget = this.#perRequestMs ?? this.#stepDeadlineAtMs - now;
    const deadline = Math.min(now + Math.max(0, budget), this.#stepDeadlineAtMs);
    this.#pending.set(requestId, deadline);
    if (onExpiry) this.#timers.set(requestId, setTimeout(() => {
      this.#timers.delete(requestId);
      this.#pending.delete(requestId);
      onExpiry();
    }, Math.max(0, deadline - now)));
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
    clearTimeout(this.#timers.get(request.requestId));
    this.#timers.delete(request.requestId);
    if (this.#now() >= deadline) {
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
      if (now >= deadline) {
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
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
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
        authorizesAction(option.grant, request.action, request.target, this.#worktree, this.#endpoint) &&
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

/** The ACP family's wire authority (module-private) and each ACP-based adapter's own writer (`./wire-record.ts`). */
const WIRE_AUTHORITY = claimWireAuthority("acp");
const wires = new WeakMap<object, WireLogWriter>();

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
  private readonly active = new Map<string, { controller: AbortController; sessionId?: string }>();
  readonly requiresFencedCapture = true;
  protected readonly named: NamedRouteOperations;
  protected readonly transport: AcpTransport | undefined;
  protected readonly mode: AcpStructuredMode;
  protected readonly now: () => number;
  protected readonly permissionDeadlineMs: number | undefined;

  constructor(transport: AcpTransport | undefined, mode: AcpStructuredMode, opts: AcpDriverOptions = {}) {
    this.transport = transport;
    this.named = confinedNamedRoutes(opts);
    this.mode = mode;
    this.launch = transport?.launch === "scripted" ? "in-process" : "os-process";
    this.now = opts.now ?? (() => Date.now());
    this.permissionDeadlineMs = opts.permissionDeadlineMs;
    // The wire record of this adapter's transport, read against the SELECTED route (a
    // subclass's routes are known only after construction). An ACP session lists the
    // harness's own tools only through `session/new`'s reported tools, and only a transport
    // that declares it surfaces them (`reportsTools`); the `tools/list` probe answers the
    // injected result tool, which is the framework's, never the harness's. A named route
    // (a one-shot child, an authorized HTTP session) reports no listing.
    wires.set(this, openWireLog(WIRE_AUTHORITY, this, () => ({ id: this.id, version: this.version }), () => {
      const route = this.selectedRoute();
      return route.kind === "acp"
        ? { transport: "acp-stdio", providerUsage: true, ...(this.transport?.reportsTools === true ? { toolListing: "session/new" as const } : {}) }
        : { transport: route.name };
    }));
  }

  abstract capability(ctx: DriverContext): Promise<CapabilityRecord>;

  /** The ordered named routes (primary first) this driver can drive (spec 3.2). */
  abstract routes(): readonly AcpRoute[];

  selectedRoute(): AcpRoute { return this.routes()[0]!; }

  get routeIdentity() {
    const identity = this.transport?.routeIdentity;
    if (this.selectedRoute().name !== this.transport?.route || identity?.peer !== this.transport?.route) return undefined;
    return identity;
  }

  protected template(ctx: DriverContext, route: AcpRoute): CapabilityRecord {
    return acpCapabilityTemplate({
      driver: this.id, model: ctx.model, hostOS: ctx.hostOS, policy: ctx.policy,
      structuredOutput: this.mode, route
    });
  }

  preflight(req: DispatchRequest, ctx?: DriverContext): ErrorEnvelope | undefined {
    const route = this.selectedRoute();
    if (route.kind === "acp" ? this.transport?.route !== route.name : this.transport !== undefined) {
      return makeErrorEnvelope({
        code: "route-unavailable", message: "No transport is bound to the selected route.",
        remediation: "Bind the selected peer and transport.", retriable: false
      });
    }
    if (route.kind !== "acp") return this.named.preflight(this, route.name, req, ctx);
  }

  /**
   * The structured-output rung this trusted adapter attests for a schema-bearing writer
   * request before dispatch (spec 7.3, 7.4): `result-tool` in tool mode, `repair` in
   * repair mode, on the native ACP route or an HTTP session; a CLI one-shot route has no
   * verified structured rung (`undefined`). With a dispatch context the rung is checked
   * against the route's probe evidence; the dispatch re-verifies it before prompting.
   */
  writerOutputSource(req: DispatchRequest, ctx?: DriverContext): WriterOutputSource | undefined {
    const route = this.selectedRoute();
    const structural = route.kind === "acp" ? (this.mode === "tool" ? "result-tool" : "repair") : this.named.structuredRung(route.name, this.mode);
    return attestWriterRung(this, route.name, structural, req, ctx);
  }

  async dispatch(req: DispatchRequest, ctx?: DriverContext): Promise<Settlement> {
    const settlement = await this.dispatchOnWire(req, ctx);
    wires.get(this)?.settled(req, settlement);
    return settlement;
  }

  private async dispatchOnWire(req: DispatchRequest, ctx?: DriverContext): Promise<Settlement> {
    const route = this.selectedRoute();
    const wire = wires.get(this);
    let source: OutputSource = !hasAuthorSchema(req.schema) ? "text" : this.mode === "tool" ? "result-tool" : "repair";
    // The model the PEER itself reported (its confirmed configuration, or its terminal
    // turn evidence); never the request echoed and never the worker's text.
    let observedModel: string | undefined;
    const fail = (code: string, message: string, sessionId?: string) => this.failureSettlement(req,
      makeErrorEnvelope({ code, message, remediation: "Verify this attempt's route and worker configuration.", retriable: false }), source, sessionId, observedModel);
    const refused = this.preflight(req, ctx);
    if (refused) {
      wire?.refused(req, refused.code, "preflight");
      return this.failureSettlement(req, refused, source);
    }
    if (route.kind !== "acp") return this.named.dispatch(this, route.name, this.mode, req, ctx, wire);
    const transport = this.transport!;
    // The adapter's own typed refusals before any transport contact.
    const refuse = (code: string, message: string) => { wire?.refused(req, code, "preflight"); return fail(code, message); };
    try {
      const observed = dispatchRung(this, route.name, req, ctx);
      if (observed !== source) return refuse("structured-output-unverified", "Observed rung differs from the selected mode.");
      source = observed;
    } catch { return refuse("structured-output-unverified", "A matching structured output observation is required."); }
    const rejected = deliveryFailure(req, ctx);
    if (rejected) {
      wire?.refused(req, rejected.code, "preflight");
      return this.failureSettlement(req, rejected, source);
    }
    if (source === "result-tool" && !ctx?.broker) return refuse("result-tool-absent", "The worker has no authenticated result broker.");
    if (this.active.has(req.opId)) return refuse("operation-active", "The operation is already active.");
    const owner: { controller: AbortController; sessionId?: string } = { controller: new AbortController() };
    this.active.set(req.opId, owner);
    let mount: BrokeredMount | undefined;
    let accepting = false;
    const changes = new Set<string>();
    const stop = () => { void this.cancel(req.opId).catch(() => { }); };
    const timeout = setTimeout(stop, req.timeoutMs);
    ctx?.signal?.addEventListener("abort", stop, { once: true });
    const check = () => owner.controller.signal.throwIfAborted();
    const inspect = (payload: unknown) => {
      check();
      if (deliveryFailure(req, ctx, payload)) throw new Error("delivery-projection-failed");
    };
    const deadlineAt = this.now() + req.timeoutMs;
    const turn = async (request: DispatchRequest, sessionId: string) => {
      const permissions = new AcpPermissionBroker({
        grant: request.grant, attempt: request, worktree: request.worktree.path,
        endpoint: ctx?.broker?.endpoint, stepDeadlineAtMs: deadlineAt, now: this.now, perRequestMs: this.permissionDeadlineMs
      });
      permissions.bindSession(sessionId);
      try {
        inspect({ prompt: request.prompt, schema: request.schema ?? null, model: request.model, effort: request.effort });
        accepting = true;
        // Every prompt turn of the operation reaches the transport here (a repair retry included).
        wire?.prompt(req);
        if (request.attemptId !== req.attemptId) wire?.repairTurn(req);
        const reply = await transport.prompt(sessionId, request, { permissions, inspect });
        check();
        if (deliveryFailure(req, ctx, [reply.sessionId, reply.turnId])) throw new Error("delivery-projection-failed");
        if (!reply.turnId) throw new Error("Incomplete terminal turn");
        if (reply.model !== undefined) {
          // The peer's own terminal report of the model that answered: recorded as
          // observed, and a value other than the confirmed setting fails the attempt.
          const reported = admittedObservedModel(reply.model, ctx);
          if (reported !== undefined) observedModel = reported;
          if (reply.model !== req.model) throw new Error("setting-receipt-conflict");
        }
        // The provider's total from the accepted end-turn (absent when the protocol carried none).
        wire?.providerUsage(req, reply.providerOutputTokens);
        for (const target of reply.reportedChanges ?? []) {
          const relative = relativeWorktreePath(req.worktree.path, target);
          if (relative) changes.add(relative);
        }
        return reply;
      } finally { accepting = false; permissions.cancelAllPending(); }
    };
    try {
      if (ctx?.signal?.aborted) stop();
      check();
      const binding = { runId: req.runId, stepId: req.stepId, attemptId: req.attemptId };
      const session = source === "result-tool" ? new ResultToolSession(binding, req.schema!) : undefined;
      let descriptor: AcpResultMount | undefined;
      if (session && ctx?.broker) {
        mount = await session.mount(ctx.broker, () => accepting && !owner.controller.signal.aborted);
        const installed = mount;
        descriptor = {
          ...session.descriptor(), endpoint: installed.endpoint, wasListed: () => !!installed.wasListed?.(),
          accepted: () => { const receipt = session.receipt(); return receipt ? { envelope: { ...binding, result: session.result() }, receipt } : undefined; }
        };
      }
      check();
      // The request reaches the transport here: `session/new` opens the peer's session.
      wire?.send(req, { ...(source !== "text" ? { schema: req.schema } : {}) });
      const { sessionId, reportedTools } = await transport.sessionNew(descriptor, req, source, owner.controller.signal);
      if (!sessionId) throw new Error("Missing ACP session");
      owner.sessionId = sessionId;
      if (deliveryFailure(req, ctx, sessionId)) return fail("credential-bearing-input", "The peer returned an unsafe session locator.");
      const sessionHandle = { kind: "session" as const, value: sessionId, wireMethod: "session/new", field: "sessionId", lookup: "session/load" };
      // The opening session as the transport reported it, snapshotted before any callback sees it.
      const recorded = snapshotHandle(sessionHandle);
      ctx?.onBackendHandle?.(sessionHandle);
      wire?.handle(req, recorded);
      // The harness's own advertised tools (only a transport that declares `reportsTools`
      // surfaces them; the framework's injected result tool is never the harness's).
      if (transport.reportsTools === true && Array.isArray(reportedTools) && !deliveryFailure(req, ctx, reportedTools)) {
        wire?.toolListing(req, reportedTools.filter((name) => name !== descriptor?.name), "session/new");
      }
      if (owner.controller.signal.aborted) { await transport.cancel?.(sessionId); check(); }
      const negotiation = await this.negotiate(sessionId, req, ctx);
      observedModel = negotiation.model;
      if (negotiation.failure) {
        // The route's typed refusal of the setting: the session opened, no prompt was sent.
        wire?.refused(req, negotiation.failure.code, "before-prompt");
        return this.failureSettlement(req, negotiation.failure, source, sessionId, observedModel);
      }
      let rung: RungSettlement;
      if (session && descriptor) {
        const listed = await transport.toolsList(sessionId);
        const callable = descriptor.wasListed() && session.probeCallable(listed);
        if (callable) {
          const reply = await turn(req, sessionId);
          if (reply.sessionId !== sessionId) return fail("result-tool-binding-mismatch", "The peer changed sessions.", sessionId);
        }
        rung = settleResultToolRung({ callable, session, expected: binding, nativeSessionId: sessionId });
        // The receipt the broker-invoked result-tool session itself accepted (never the settlement's claim).
        wire?.resultReceipt(req, session.receipt());
      } else if (source === "repair") {
        const turns = new Set<string>();
        rung = await runRepairRung({
          sessionId, attemptId: req.attemptId, schema: req.schema!,
          prompt: async (attemptId, expectedSession) => {
            const prompt = attemptId === req.attemptId ? req.prompt : req.prompt + "\nReturn a corrected JSON value matching the requested schema.";
            const reply = await turn({ ...req, attemptId, prompt }, expectedSession);
            if (turns.has(reply.turnId)) throw new Error("Repeated terminal turn");
            turns.add(reply.turnId);
            return { sessionId: reply.sessionId, text: reply.kind === "text" ? reply.text : "" };
          }
        });
      } else {
        const reply = await turn(req, sessionId);
        if (reply.sessionId !== sessionId || reply.kind !== "text") return fail("text-settlement-missing", "No terminal text for the requested session.", sessionId);
        rung = settleText(reply.text, sessionId);
      }
      check();
      return { ...this.finalize(req, rung, observedModel), ...(changes.size ? { reportedChanges: [...changes], sideEffect: "pending" as const } : {}) };
    } catch (error) {
      if (owner.controller.signal.aborted) return fail("operation-cancelled", "The operation was cancelled.", owner.sessionId);
      if (error instanceof Error && error.message === "delivery-projection-failed") return fail("delivery-projection-failed", "The final payload failed delivery inspection.", owner.sessionId);
      if (error instanceof Error && error.message === "setting-receipt-conflict") {
        return fail("setting-receipt-conflict", "The peer reported a turn model that differs from the confirmed setting.", owner.sessionId);
      }
      if (error && typeof error === "object" && "envelope" in error) throw error;
      return fail("transport-failed", "The selected peer did not complete the requested exchange.", owner.sessionId);
    } finally {
      clearTimeout(timeout);
      ctx?.signal?.removeEventListener("abort", stop);
      if (owner.sessionId && transport.closeSession) {
        transport.closeSession(owner.sessionId);
        // The attempt's peer session is closed.
        wire?.closed(req);
      }
      this.active.delete(req.opId);
      await mount?.unmount();
    }
  }

  /**
   * Negotiate model + effort before prompting (spec 3.2). The peer's
   * `session/set_config_option` response is the transport's own confirmation of the
   * effective model; it is returned as the observed model even when it conflicts with
   * the request (the conflict still refuses the attempt before any prompt).
   */
  private async negotiate(sessionId: string, req: DispatchRequest, ctx?: DriverContext): Promise<{ failure?: ErrorEnvelope; model?: string }> {
    if (!this.transport?.setConfigOption) return { failure: settingUnsupported("missing model/effort control") };
    if (this.transport.configOffer) {
      const offer = await this.transport.configOffer(sessionId, req);
      if (!offer.models.includes(req.model) || !offer.efforts.includes(req.effort)) {
        return { failure: settingUnsupported("the session does not advertise the requested pair") };
      }
    }
    const applied = await this.transport.setConfigOption(sessionId, { model: req.model, effort: req.effort }, req);
    if (!applied.applied) return { failure: settingUnsupported("the peer did not accept both controls") };
    // The peer's own confirmation of the effective pair (recorded even when it conflicts).
    wires.get(this)?.confirmed(req, { model: applied.model, effort: applied.effort }, "set-config-option");
    const model = admittedObservedModel(applied.model, ctx);
    const observed = model !== undefined ? { model } : {};
    if (applied.model !== req.model || applied.effort !== req.effort) {
      return { failure: settingUnsupported("the confirmed setting pair conflicts with the request"), ...observed };
    }
    return observed;
  }

  private finalize(req: DispatchRequest, rung: RungSettlement, observedModel?: string): Settlement {
    const nativeSessionId = rung.nativeSessionId;
    const observed = observedModel !== undefined ? { observedModel } : {};
    if (rung.outcome === "failure") {
      return {
        opId: req.opId,
        outcome: "failure",
        failure: rung.failure,
        usage: { driver: this.id },
        sideEffect: grantAllowsWrite(req.grant.level) ? "pending" : "none",
        outputSource: rung.outputSource,
        ...(nativeSessionId ? { nativeSessionId } : {}),
        ...observed,
        raw: { driver: this.id, failure: true },
      };
    }
    const receipt = rung.outputSource === "result-tool" ? rung.resultToolReceipt : undefined;
    return {
      opId: req.opId,
      outcome: "value",
      value: rung.value,
      usage: { driver: this.id },
      sideEffect: grantAllowsWrite(req.grant.level) ? "pending" : "none",
      outputSource: rung.outputSource,
      ...(nativeSessionId ? { nativeSessionId } : {}),
      ...(receipt ? { resultToolReceipt: receipt } : {}),
      ...observed,
      raw: { driver: this.id },
    };
  }

  private failureSettlement(
    req: DispatchRequest,
    failure: ErrorEnvelope,
    source: OutputSource,
    sessionId?: string,
    observedModel?: string,
  ): Settlement {
    return {
      opId: req.opId,
      outcome: "failure",
      failure,
      usage: { driver: this.id },
      sideEffect: grantAllowsWrite(req.grant.level) ? "pending" : "none",
      outputSource: source,
      ...(sessionId ? { nativeSessionId: sessionId } : {}),
      ...(observedModel !== undefined ? { observedModel } : {}),
      raw: { driver: this.id, failure: true },
    };
  }

  async lookupOperation(query: OperationLookup): Promise<OperationLookupResult> {
    if (query.driver !== this.id || query.driverVersion !== this.version || query.recovery.route !== this.selectedRoute().name ||
      this.selectedRoute().name !== "opencode-http") return { status: "ambiguous" };
    const presented = query.handles.map(snapshotHandle);
    const answer = await this.named.lookup(query);
    // The adapter's own record of the lookup it answered.
    wires.get(this)?.lookup(query, presented, answer);
    return answer.status === "unique"
      ? { status: "unique", acceptanceId: answer.acceptanceId, state: answer.state, ...(answer.result !== undefined ? { result: answer.result } : {}) }
      : { status: answer.status };
  }

  async cancel(opId: string): Promise<CancelResult> {
    const owner = this.active.get(opId);
    if (!owner) return this.named.cancel(opId);
    if (!owner.controller.signal.aborted) {
      owner.controller.abort();
      if (owner.sessionId) await this.transport?.cancel?.(owner.sessionId);
    }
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
    this.peer = opts.peer ?? transport.route ?? "acp-peer";
  }

  async capability(ctx: DriverContext): Promise<CapabilityRecord> {
    return this.template(ctx, this.selectedRoute());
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
