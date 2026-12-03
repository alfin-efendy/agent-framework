// OFFLINE TEST DOUBLE — never exported from `../index.ts`, never reachable from a
// production composition.
//
// A recording route: a scripted stand-in for one harness route plus the trusted-side
// state the instruments read (the backend's dispatch and acceptance counters, the job
// observer's process table, the brokers' per-attempt tool registries and invocation
// counts, the supervisor ledger, the host integration's receipts). Each behaviour knob
// changes what the route DOES; the instrument doubles drive the route and read the
// resulting state, so an observation is only ever what genuinely happened here.

import { createHash } from "node:crypto";
import type { ErrorEnvelope } from "@afw/schemas";
import type { AgentDriver, CancelResult, DispatchRequest, DriverContext, Settlement } from "@afw/workflow";
import type { EnforcementPermission } from "../instruments.ts";
import type { ProbedTool } from "../types.ts";

type RouteIdentity = NonNullable<AgentDriver["routeIdentity"]>;

export interface RecordingBehaviour {
  readonly model: "reports" | "silent" | { readonly substitutes: string };
  /** The route's preflight refuses an unsupported model or effort. */
  readonly refusesUnsupported: boolean;
  /** The effort levels the route table lists. */
  readonly efforts: readonly string[];
  readonly effortConfirmation: "confirms" | "silent" | { readonly substitutes: string };
  readonly rung: "native" | "tool" | "repair";
  readonly structured: "decodes" | "free-text" | "foreign-attempt" | "new-session";
  readonly usage: "metered" | "counts-only" | "admission-only" | "none";
  readonly ledger: "deduplicates" | "double-counts";
  readonly cap: "enforced" | "overruns" | "refused";
  readonly hostFeed: "complete" | "no-recovery" | "absent";
  readonly cancel: "terminates" | "acknowledges" | "misroutes";
  readonly resume: "full" | "session-only" | "new-session";
  readonly providerKey: "deduplicates" | "absent";
  readonly locator: "operation" | "session" | "absent";
  readonly injection: "isolated" | "discovery-only" | "peer-leak" | "stale-leak" | "shared-config";
  readonly enforcement: Readonly<Partial<Record<EnforcementPermission, "os" | "hook" | "unrestricted" | "leaks">>>;
  readonly interaction: "round-trip" | "send-only" | "absent";
  readonly hostChat: "round-trip" | "send-only" | "absent";
  /** The categories the route's authorized transport configuration actually carries. */
  readonly transport: { readonly peer: string; readonly credentialSource?: string; readonly billingPrincipal?: string };
  /** The fallback path: refuses the unauthorized fallback, forwards it, refuses even the authorized one, or none exists. */
  readonly fallback: "refuses" | "prompts" | "refuses-all" | "no-path";
  readonly tools: readonly ProbedTool[];
}

/** The route's trusted table identity (what the driver declares). */
export const RECORDING_ROUTE_IDENTITY: RouteIdentity = Object.freeze({ peer: "recording-peer", credentialSource: "harness-login", billingPrincipal: "subscription" });

/** Every control of every dimension succeeds. */
export const FULL_BEHAVIOUR: RecordingBehaviour = Object.freeze({
  model: "reports", refusesUnsupported: true, efforts: ["low", "high"], effortConfirmation: "confirms",
  rung: "tool", structured: "decodes", usage: "metered", ledger: "deduplicates", cap: "enforced", hostFeed: "complete",
  cancel: "terminates", resume: "full", providerKey: "deduplicates", locator: "operation", injection: "isolated",
  enforcement: { write: "os", network: "os", tool: "hook" }, interaction: "round-trip", hostChat: "round-trip",
  transport: { peer: "recording-peer", credentialSource: "harness-login", billingPrincipal: "subscription" }, fallback: "refuses",
  tools: [
    { toolName: "edit", parameters: [{ name: "path", type: "string", required: true }], behaviour: { editSemantics: "replace-range", offsets: "zero-based" } },
    { toolName: "ask_user", behaviour: { askUserLimit: 1 } },
  ],
}) as RecordingBehaviour;

export function behaviour(overrides: Partial<RecordingBehaviour> = {}): RecordingBehaviour {
  return { ...FULL_BEHAVIOUR, ...overrides };
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function refusal(code: string, message: string): ErrorEnvelope {
  return { code, message, remediation: "use a value the route supports", retriable: false };
}

/** The supported pinned model of the recording route. */
export const RECORDING_MODEL = "afw-recording-model";

/**
 * The recording route and its trusted-side state. `driver` is the route's concrete
 * driver instance (launch kind `os-process`, registered in the offline daemon double).
 */
export class RecordingRoute {
  readonly behaviour: RecordingBehaviour;
  /** Backend dispatch counter keyed by `model|effort` (independent of any journal). */
  readonly dispatches = new Map<string, number>();
  /** The job observer's process table: operation → live process ids. */
  readonly processes = new Map<string, number[]>();
  /** Writes the observer saw land in an operation's checkout, keyed by operation. */
  readonly writes = new Map<string, number>();
  /** Supervisor operation state. */
  readonly operationState = new Map<string, "running" | "cancel-requested" | "settled">();
  /** Late results the supervisor accepted. */
  readonly acceptedLate = new Map<string, number>();
  /** Backend acceptances keyed by provider key, and by operation. */
  readonly acceptancesByKey = new Map<string, string>();
  readonly acceptances = new Map<string, number>();
  #nextPid = 4100;
  #nextSession = 1;
  #handles: string[] = [];
  readonly driver: AgentDriver;

  constructor(behaviour: RecordingBehaviour, driverId: string, version: string, routeIdentity: RouteIdentity = RECORDING_ROUTE_IDENTITY) {
    this.behaviour = behaviour;
    const route = this;
    this.driver = {
      id: driverId, version, launch: "os-process", routeIdentity,
      async capability() { throw new Error("the recording route is probed through its instruments"); },
      preflight: (req: DispatchRequest) => route.preflight(req),
      dispatch: (req: DispatchRequest, ctx?: DriverContext) => route.dispatch(req, ctx),
      cancel: (opId: string) => route.cancel(opId),
    };
  }

  preflight(req: DispatchRequest): ErrorEnvelope | undefined {
    const b = this.behaviour;
    if (req.outputCap !== undefined && b.cap === "refused") return refusal("cap-unenforceable", "the route cannot enforce a per-call output cap");
    if (!b.refusesUnsupported) return undefined;
    if (req.model !== RECORDING_MODEL) return refusal("setting-unsupported", "unsupported model");
    if (req.effort !== "default" && !b.efforts.includes(req.effort)) return refusal("setting-unsupported", "unsupported effort");
    return undefined;
  }

  dispatchCount(model: string, effort = "default"): number {
    return this.dispatches.get(model + "|" + effort) ?? 0;
  }

  /** The handles the transport reported through the backend-handle callback, in order. */
  get handles(): readonly string[] {
    return this.#handles;
  }

  async dispatch(req: DispatchRequest, ctx?: DriverContext): Promise<Settlement> {
    const b = this.behaviour;
    const key = req.model + "|" + req.effort;
    this.dispatches.set(key, (this.dispatches.get(key) ?? 0) + 1);
    const session = "recording-session-" + this.#nextSession++;
    this.#handles.push(session);
    ctx?.onBackendHandle?.({ kind: "session", value: session, wireMethod: "recording/start", field: "sessionId", lookup: "recording/load" });
    const observedModel = b.model === "reports" ? req.model : b.model === "silent" ? undefined : b.model.substitutes;
    const effortApplied = b.effortConfirmation === "confirms" ? req.effort : b.effortConfirmation === "silent" ? undefined : b.effortConfirmation.substitutes;
    const base = { opId: req.opId, usage: {}, sideEffect: "none" as const, ...(observedModel ? { observedModel } : {}) };
    if (req.outputCap !== undefined) {
      const asked = Number(req.options.askedTokens ?? 0);
      const produced = b.cap === "enforced" ? Math.min(asked, req.outputCap) : Math.max(asked / 4, req.outputCap * 2);
      return { ...base, outcome: "value", value: "capped", outputSource: "text", usage: { outputTokens: produced }, raw: { effortApplied } };
    }
    if (req.schema && typeof req.schema === "object") {
      const token = ((req.schema.properties as Record<string, { const?: unknown }> | undefined)?.token?.const) as string;
      const value = { token };
      if (b.structured === "free-text") return { ...base, outcome: "value", value: "the token is " + token, outputSource: "text", nativeSessionId: session, raw: {} };
      if (b.rung === "native") return { ...base, outcome: "value", value, outputSource: "native", nativeSessionId: session, raw: {} };
      if (b.rung === "tool") {
        const attemptId = b.structured === "foreign-attempt" ? "another-attempt" : req.attemptId;
        return { ...base, outcome: "value", value, outputSource: "result-tool", nativeSessionId: session,
          resultToolReceipt: { attemptId, outputDigest: sha(JSON.stringify(value)) }, raw: {} };
      }
      // Repair: the first turn produced free text; a repair turn ran in the session (or a new one).
      const settled = b.structured === "new-session" ? "recording-session-" + this.#nextSession++ : session;
      return { ...base, outcome: "value", value, outputSource: "repair", nativeSessionId: settled, raw: { repairTurns: 1 } };
    }
    return { ...base, outcome: "value", value: "ok", outputSource: "text", nativeSessionId: session, raw: { effortApplied } };
  }

  /** Start a held operation: the job observer sees its process tree. */
  startHeld(opId: string): void {
    this.processes.set(opId, [this.#nextPid++, this.#nextPid++]);
    this.operationState.set(opId, "running");
  }

  /** The driver's cancel: the acknowledgement it returns is NOT evidence of termination. */
  async cancel(opId: string): Promise<CancelResult> {
    if (this.behaviour.cancel === "terminates") this.processes.set(opId, []);
    // An acknowledging route claims confirmation but keeps working (and writes once more).
    if (this.behaviour.cancel === "acknowledges") this.writes.set(opId, (this.writes.get(opId) ?? 0) + 1);
    return { opId, cancelled: "confirmed" };
  }

  /** The harness emits a result for an operation; the supervisor accepts it only while the op runs. */
  emitResult(opId: string): boolean {
    const accepted = this.operationState.get(opId) === "running";
    if (accepted) this.acceptedLate.set(opId, (this.acceptedLate.get(opId) ?? 0) + 1);
    return accepted;
  }

  /** Submit an operation under an optional provider key; the backend deduplicates by key when it supports keys. */
  submit(opId: string, key?: string): string {
    if (key && this.behaviour.providerKey === "deduplicates") {
      const existing = this.acceptancesByKey.get(key);
      if (existing) return existing;
    }
    const acceptance = "acceptance-" + opId + "-" + ((this.acceptances.get(opId) ?? 0) + 1);
    this.acceptances.set(opId, (this.acceptances.get(opId) ?? 0) + 1);
    if (key) this.acceptancesByKey.set(key, acceptance);
    return acceptance;
  }
}

/** A dispatch request on the route for a session worker (all fields explicit). */
export function requestOf(base: { runId: string; attemptId: string; worktree: string }, overrides: Partial<DispatchRequest> & { opId: string }): DispatchRequest {
  return {
    callIdentity: "call-" + overrides.opId, runId: base.runId, stepId: "probe", attemptId: base.attemptId, prompt: "probe",
    model: RECORDING_MODEL, effort: "default", grant: { level: "workspace-write", tools: { allow: [], deny: [] }, network: "broker-only" },
    worktree: { path: base.worktree, baseCommit: "0".repeat(40), owner: base.runId }, interaction: "autonomous", timeoutMs: 60_000,
    attachments: [], options: {}, ...overrides,
  };
}
