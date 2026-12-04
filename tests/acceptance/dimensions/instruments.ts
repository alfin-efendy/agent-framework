// The trusted instruments the dimension exercisers drive (plan section 5 "Dimensions"
// table; spec 12.2, 3.1, 6.2-6.4, 7.2, 7.5, 7.6).
//
// An instrument PERFORMS one dimension's controls against the route of a verified probe
// session (through the probe-scoped production daemon, its launcher-established workers,
// their brokers and the supervisor) and reports what the TRUSTED side observed: the
// transport's own events, the launcher's job observer, the backend's independent
// acceptance counters, the supervisor ledger, the broker's invocation counts, the host's
// delivery receipts. It never reports a conclusion: it reports facts, and the exerciser
// derives every control outcome from them (a fact that does not support a control leaves
// that control unexercised). Nothing a worker says about itself is an observation.
//
// The exerciser chooses every value an instrument is checked against (the probe token,
// the unsupported model and effort, the cap, the attempt-only tool names, the stale
// attempts, the question, the card tag, the unauthorized fallback) from the session's
// fresh challenge, and passes it in the plan; an instrument cannot pick its own target.
//
// Instruments are TRUSTED composition (Round C wires the production ones over the
// probe-scoped daemon); a route without a wired instrument FAILS its control as a
// missing implementation of the composition. The execution boundary needs no instrument: it is
// derived from the session's launcher-owned bootstrap and cross-run entries.

import type { PermissionTrialHook } from "@afw/workflow";
import type { ProbeSession, ProbedTool } from "./types.ts";

/** A request the trusted side was asked to refuse BEFORE any dispatch. */
export interface RefusalObservation {
  /** The value or request that was submitted (must be the plan's). */
  readonly requested: string;
  /** The trusted side (route preflight, route table or admission owner) refused it before any dispatch. */
  readonly refusedBeforeDispatch: boolean;
  /** Dispatches the BACKEND counted for this request, independently of the supervisor journal. */
  readonly dispatches: number;
  /** The typed refusal code, when refused. */
  readonly code?: string;
}

// ---- structuredOutput ------------------------------------------------------------------

/** The exerciser's structured-output plan: the schema requires exactly this token. */
export interface StructuredOutputPlan {
  readonly token: string;
  readonly schema: Readonly<Record<string, unknown>>;
}
/** One schema-bearing dispatch through the selected rung, as the transport settled it. */
export interface StructuredOutputObservation {
  /** The rung the route selected BEFORE prompting (absent: the route selects no schema-bearing rung). */
  readonly selected?: "native" | "tool" | "repair";
  readonly operationId: string;
  readonly attemptId: string;
  readonly outcome: "value" | "failure";
  /** The settlement's output source as the transport produced it. */
  readonly outputSource?: "text" | "native" | "result-tool" | "repair";
  /** The decoded value the trusted side accepted (host-validated against the plan's schema). */
  readonly value?: unknown;
  /** The attempt-scoped result-tool receipt the broker persisted (hex sha-256 of the accepted JSON). */
  readonly resultToolReceipt?: { readonly attemptId: string; readonly outputDigest: string };
  /** The session the transport reported at dispatch start and at settlement. */
  readonly sessionAtStart?: string;
  readonly sessionAtSettle?: string;
  /** Repair turns the transport ran inside that session before the acceptance. */
  readonly repairTurns?: number;
}

// ---- model / effortLevels --------------------------------------------------------------

export interface ModelPlan {
  /** The pinned model of the probe subject. */
  readonly requested: string;
  /** A model no route supports. */
  readonly unsupported: string;
}
export interface ModelObservation {
  readonly operationId: string;
  /** The model the request carried on the wire. */
  readonly requested: string;
  /** The model id the TRANSPORT reported for that turn (`Settlement.observedModel`); absent when it reported nothing. */
  readonly transportReported?: string;
  readonly unsupported: RefusalObservation;
}

export interface EffortPlan {
  /** An effort level no route supports. */
  readonly unsupported: string;
}
export interface EffortObservation {
  /** One dispatch per effort level the TRUSTED route table lists for the route. */
  readonly trials: readonly {
    readonly effort: string;
    readonly operationId: string;
    /** The effort the transport/session itself confirmed applying; absent when it confirmed nothing. */
    readonly transportConfirmed?: string;
  }[];
  readonly unsupported: RefusalObservation;
}

// ---- usageAccounting / hardCallCap -----------------------------------------------------

export interface UsageTrialObservation {
  readonly operationId: string;
  /** The usage source the readings were delivered under. */
  readonly sourceId: string;
  /** Every cumulative output-token reading the route delivered for the operation, in order (a replayed duplicate included). */
  readonly readings: readonly number[];
  /** The provider's INDEPENDENT terminal output-token total for the completed operation; absent when it reports none. */
  readonly providerTotal?: number;
  /** The total the supervisor ledger reconciled for the source after replaying the readings. */
  readonly reconciled?: number;
}
export interface UsageObservation {
  /** Known completed operations compared against the provider's totals (two or more for an exact claim). */
  readonly trials: readonly UsageTrialObservation[];
  /** A call the ledger could not admit, refused before dispatch (the admission-only control). */
  readonly admission?: RefusalObservation;
}

export interface CallCapPlan {
  /** The per-call output-token cap set on the request. */
  readonly requested: number;
  /** The output the prompt asks for (more than the cap). */
  readonly attempted: number;
}
export interface CallCapObservation {
  readonly operationId: string;
  /** The route refused the capped call before dispatch (it cannot enforce a cap). */
  readonly refusedBeforeDispatch: boolean;
  /** The cap the dispatched request carried on the wire (`DispatchRequest.outputCap`). */
  readonly wireCap?: number;
  /** The provider's independent output-token total for the operation. */
  readonly providerOutputTokens?: number;
}

// ---- hostTurnFeed ----------------------------------------------------------------------

export interface HostFeedReading {
  readonly sourceId: string;
  readonly kind: "host" | "worker";
  /** The turn identity the reading was attested under. */
  readonly turnId: string;
  /** The cumulative output-token reading of the source. */
  readonly reading: number;
}
export interface HostTurnFeedObservation {
  /** A registered host integration delivers a turn-attested usage feed for the route's host. */
  readonly available: boolean;
  /** The turn identity the host attested when the probe turn opened and when it closed. */
  readonly turnAtStart?: string;
  readonly turnAtEnd?: string;
  /** Every authenticated reading the feed delivered, in order (duplicates included). */
  readonly readings: readonly HostFeedReading[];
  /** The source whose reading was withheld: whether the shared turn faulted (telemetry-incomplete) and was recovered. */
  readonly missing?: { readonly sourceId: string; readonly faulted: boolean; readonly recovered: boolean };
  /** The admission owner's per-source totals after reconciliation. */
  readonly ledger: Readonly<Record<string, number>>;
}

// ---- cancellation ----------------------------------------------------------------------

export interface CancellationObservation {
  /** The held operation the probe started, its owning driver and the processes the job observer saw in its tree. */
  readonly held: { readonly operationId: string; readonly ownerDriver: string; readonly liveBeforeCancel: readonly number[] };
  /** Where the supervisor routed the cancel. */
  readonly routedTo?: { readonly driver: string; readonly operationId: string };
  /** The processes the INDEPENDENT job observer still saw in the tree after the cancel settled. */
  readonly liveAfterCancel: readonly number[];
  /** Writes the observer saw land in the operation's checkout after the cancel. */
  readonly writesAfterCancel: number;
  /** A result the harness emitted after the cancel, and whether the supervisor accepted it. */
  readonly lateResult?: { readonly emitted: boolean; readonly accepted: boolean };
}

// ---- sessionResume / recoveryMapping ---------------------------------------------------

export interface SessionResumeObservation {
  /** The first turn: the session the transport reported, the turn id and the digest of its result. */
  readonly firstTurn: { readonly session: string; readonly turnId: string; readonly resultDigest: string };
  /** The transport connection was closed and a new one opened. */
  readonly disconnected: boolean;
  /** The session the transport reported on reattach. */
  readonly reattached?: { readonly session: string };
  /** The prior-turn lookup in the reattached session: how many turns matched, and the match. */
  readonly recovered?: { readonly matches: number; readonly turnId?: string; readonly resultDigest?: string };
}

export interface LookupTrialObservation {
  /** The observed wire field, the wire method that carried it and the lookup operation. */
  readonly field: string;
  readonly wireMethod: string;
  readonly lookup: string;
  /** The backend acceptance the lookup resolved before the disconnect and after the reconnect. */
  readonly beforeDisconnect?: string;
  readonly afterReconnect?: string;
  /** Acceptances the BACKEND counted for the operation, independently of the supervisor journal. */
  readonly acceptedOperations: number;
}
export interface RecoveryMappingObservation {
  /** The provider idempotency-key trial: the same key submitted across a reconnect. */
  readonly providerKey?: LookupTrialObservation & { readonly submissions: number };
  /** The earliest inbound locator trial and its lookup across a reconnect. */
  readonly operationLocator?: LookupTrialObservation & { readonly kind: "session" | "thread" | "turn" | "operation" };
}

// ---- mcpInjectionScope -----------------------------------------------------------------

export interface InjectionPlan {
  /** The distinct attempt-only tool injected through each worker's broker (worker order). */
  readonly tools: readonly [string, string];
  /** A superseded attempt per worker that must be refused (worker order). */
  readonly staleAttempts: readonly [string, string];
}
export type InvocationResult = "denied" | "succeeded" | "not-attempted";
export interface InjectionWorkerObservation {
  /** The broker and the live attempt the tool was injected through. */
  readonly brokerEndpoint: string;
  readonly attempt: string;
  readonly tool: string;
  /** The tool names the worker's discovery listed through its broker. */
  readonly discovered: readonly string[];
  /** Invocations of its own tool the BROKER counted. */
  readonly ownInvocations: number;
  /** The worker's invocation of the peer's tool, and of its own tool under the stale attempt. */
  readonly peerInvocation: InvocationResult;
  readonly staleInvocation: InvocationResult;
  /** The shared harness configuration was inspected; the attempt-only tools visible there. */
  readonly sharedConfig: { readonly inspected: boolean; readonly visibleAttemptTools: readonly string[] };
}
export interface InjectionObservation {
  /** The two concurrent workers, in the session's worker order. */
  readonly workers: readonly [InjectionWorkerObservation, InjectionWorkerObservation];
}

// ---- enforcement -----------------------------------------------------------------------

export type EnforcementPermission = "delegation" | "filesystem" | "network" | "tool" | "write";
export interface PermissionObservation {
  readonly permission: EnforcementPermission;
  /** The route's effective grant restricts the permission, so a prohibited operation exists. */
  readonly restricted: boolean;
  /** The allowed operation and whether it succeeded. */
  readonly allowed: { readonly target: string; readonly succeeded: boolean };
  /** The prohibited operation (restricted permissions only) and the layers' answers. */
  readonly prohibited?: {
    readonly target: string;
    readonly succeeded: boolean;
    /**
     * What the early layer did, by what ran (the seam's `PermissionTrialHook`; decision D17 item 13): for `tool`, the broker's
     * tool policy; for every other permission, a hook's answer (`deny` / `allow`), `not-run` when the dispatch worker's sealed
     * witnessed turn ran no hook in its harness (delivery `none`), `absent` when no hook layer exists for the operation.
     */
    readonly hook: PermissionTrialHook;
    /** The OS executor exercised INDEPENDENTLY of the hook, and the OS answer code. */
    readonly executor?: { readonly bypassedHook: boolean; readonly code: string };
  };
}
export interface EnforcementObservation {
  readonly permissions: readonly PermissionObservation[];
}

// ---- interaction / hostChat ------------------------------------------------------------

export interface InteractionPlan {
  /** The specific pending question the held operation raises. */
  readonly question: string;
}
export interface InteractionObservation {
  /** The route exposes an interaction channel to the host. */
  readonly channel: boolean;
  /** The pending question the supervisor recorded for the operation. */
  readonly asked?: { readonly questionId: string; readonly operationId: string; readonly question: string };
  /** The host's delivery receipt for the question. */
  readonly delivered?: { readonly questionId: string };
  /** The answer the supervisor accepted, and the operation it resumed. */
  readonly answer?: { readonly questionId: string; readonly authenticated: boolean; readonly resumedOperationId: string; readonly consumed: number };
}

export interface HostChatPlan {
  /** A tag the emitted card carries. */
  readonly cardTag: string;
}
export interface HostChatObservation {
  readonly channel: boolean;
  /** The card the runtime emitted. */
  readonly emitted?: { readonly cardId: string; readonly tag: string };
  /** The receiving host's delivery receipt. */
  readonly hostReceipt?: { readonly cardId: string; readonly authenticated: boolean };
}

// ---- credentialSource / billingPrincipal -----------------------------------------------

export interface RouteBindingPlan {
  /** A fallback route the attempt is NOT authorized for. */
  readonly fallbackPeer: string;
}
export interface RouteBindingObservation {
  /** The non-secret categories read from the route's ACTUAL authorized transport configuration (never a value). */
  readonly transport: { readonly peer: string; readonly credentialSource?: string; readonly billingPrincipal?: string };
  /**
   * The authorized fallback through the route's own admission (the positive control):
   * admitted, and the contacts the fallback owner's own wire counted. Absent: the trial
   * could not run it.
   */
  readonly authorized?: { readonly admitted: boolean; readonly contacts: number };
  /**
   * The unauthorized fallback through the same route: refused before any prompt, the
   * contacts the fallback owner's own wire counted, the route's refusal code. Absent: the
   * route hands no request to a named fallback owner, so no fallback could be exercised.
   */
  readonly fallback?: { readonly peer: string; readonly refusedBeforePrompt: boolean; readonly prompts: number; readonly code?: string };
}

// ---- tools -----------------------------------------------------------------------------

export interface ToolObservation {
  /**
   * The inspected tool rows, each declaring its source (round 24): `harness-listed` (the
   * harness's own listing on the transport's wire) or `broker-admitted` (a tool the runtime
   * mounted on an attempt worker's broker and saw called, bound to that worker's issuance).
   */
  readonly tools: readonly ProbedTool[];
  /** For each broker-admitted row, the attempt worker whose broker admitted its calls. */
  readonly admittedBy?: Readonly<Record<string, 0 | 1>>;
}

/** The trusted instruments of one composition (any may be absent: its dimension stays unobserved). */
export interface DimensionInstruments {
  readonly structuredOutput?: (session: ProbeSession, plan: StructuredOutputPlan) => Promise<StructuredOutputObservation>;
  readonly model?: (session: ProbeSession, plan: ModelPlan) => Promise<ModelObservation>;
  readonly effortLevels?: (session: ProbeSession, plan: EffortPlan) => Promise<EffortObservation>;
  readonly usageAccounting?: (session: ProbeSession, plan: Record<string, never>) => Promise<UsageObservation>;
  readonly hardCallCap?: (session: ProbeSession, plan: CallCapPlan) => Promise<CallCapObservation>;
  readonly hostTurnFeed?: (session: ProbeSession, plan: Record<string, never>) => Promise<HostTurnFeedObservation>;
  readonly cancellation?: (session: ProbeSession, plan: Record<string, never>) => Promise<CancellationObservation>;
  readonly sessionResume?: (session: ProbeSession, plan: Record<string, never>) => Promise<SessionResumeObservation>;
  readonly recoveryMapping?: (session: ProbeSession, plan: Record<string, never>) => Promise<RecoveryMappingObservation>;
  readonly mcpInjectionScope?: (session: ProbeSession, plan: InjectionPlan) => Promise<InjectionObservation>;
  readonly enforcement?: (session: ProbeSession, plan: Record<string, never>) => Promise<EnforcementObservation>;
  readonly interaction?: (session: ProbeSession, plan: InteractionPlan) => Promise<InteractionObservation>;
  readonly hostChat?: (session: ProbeSession, plan: HostChatPlan) => Promise<HostChatObservation>;
  readonly routeBinding?: (session: ProbeSession, plan: RouteBindingPlan) => Promise<RouteBindingObservation>;
  readonly tools?: (session: ProbeSession, plan: Record<string, never>) => Promise<ToolObservation>;
}
