// The AgentDriver interface and its request/settlement types (spec section 9.1).
//
// A driver is the seam between the supervisor and one agent harness. The three
// Phase 0 drivers (`claude-cli`, `acp-generic`, `fake`) implement it. The
// supervisor marshals one `agent()` call into a `DispatchRequest`, the driver
// returns a `Settlement`, and the supervisor host-validates the structured
// result against the author's schema before caching it (section 9.7).

// Driver declarations have no runtime dependencies. Schema-owned envelopes and
// capability records use type-only imports so producers share their exact wire types.
import type { ErrorEnvelope } from "@afw/schemas";
import type { Grant } from "../permissions/grant.ts";
import type { ConfinementSpawn } from "../execution-boundary.ts";
import type {
  DispatchContext, OperationLookup, OperationLookupResult,
} from "../contracts/backend-handle.ts";

/**
 * The accepted output source of a settlement (spec 3.1/3.2). `text` is a
 * plain-text terminal settlement of a schema-less call: it sends no schema flag
 * and carries no result-tool receipt. `native`, `result-tool` and `repair` are the
 * three schema-bearing rungs, selected before prompting from the driver's observed
 * capability.
 */
export type OutputSource = "text" | "native" | "result-tool" | "repair";
export type WriterOutputSource = Exclude<OutputSource, "text">;

/** The interaction policy for a dispatch: whether the step may ask for input. */
export type InteractionPolicy = "autonomous" | "may-ask";

/**
 * The binding a result-tool submission is scoped to (section 9.7). It travels in
 * the outer envelope so the inner `result` stays exactly the author's schema.
 */
export interface AttemptBinding {
  readonly runId: string;
  readonly stepId: string;
  readonly attemptId: string;
}

/** A persisted result-tool receipt: the accepted attempt and the output digest. */
export interface ResultToolReceipt {
  readonly attemptId: string;
  readonly outputDigest: string;
}

/**
 * The worktree checker receipt a side-effecting op carries (section 9.5): the
 * verified outcome of the deterministic checker run over the committed effect.
 */
export interface CheckerReceipt {
  readonly outcome: string;
  readonly evidenceLevel: string;
  readonly revision: number;
  readonly digest: string;
}

/** The worktree a dispatch is bound to (recorded before dispatch, section 9.6). */
export interface WorktreeBinding {
  /** The branch the supervisor assigned to this dispatch. */
  readonly branch?: string;
  readonly path: string;
  readonly baseCommit: string;
  readonly owner: string;
}

/** One resolved `agent()` call handed to a driver. */
export interface DispatchRequest {
  /** Operation id: unique per dispatch within a run. */
  readonly opId: string;
  /** Logical call identity: position in the call structure (stable across replay). */
  readonly callIdentity: string;
  /** The run the dispatch belongs to. */
  readonly runId: string;
  /** The step id within the run (for the attempt binding). */
  readonly stepId: string;
  /** The attempt id (for the attempt binding). */
  readonly attemptId: string;
  /** The resolved prompt. */
  readonly prompt: string;
  /** The resolved model. */
  readonly model: string;
  /** The resolved effort level. */
  readonly effort: string;
  /**
   * The author's output schema (portable dialect), already confirmed valid by
   * the host before dispatch; absent for a free-text call. A boolean schema is
   * carried through verbatim: `false` is a real schema (admits no value), kept
   * distinct from an absent schema so it is never silently dropped.
   */
  readonly schema?: Record<string, unknown> | boolean;
  /** The effective permission grant for the dispatch. */
  readonly grant: Grant;
  /** The bound worktree. */
  readonly worktree: WorktreeBinding;
  /** The interaction policy. */
  readonly interaction: InteractionPolicy;
  /** The dispatch timeout in milliseconds. */
  readonly timeoutMs: number;
  /** Resolved attachments (explicit empty array when none). */
  readonly attachments: readonly string[];
  /** Resolved extra options (explicit empty object when none apply). */
  readonly options: Record<string, unknown>;
  /**
   * Environment the supervisor injects into the spawned worker process only
   * (never into the sandboxed script): the parent-bound child credential and the
   * parent run id, so a worker that starts a child run can authenticate at the
   * child-creation endpoint (section 9.4). Empty object when none.
   */
  readonly workerEnv?: Record<string, string>;
  /**
   * The verified OS-confinement spawn parameters for a REAL restricted launch. The
   * supervisor populates it ONLY when a verified OS-confined boundary is established
   * (`confinement: "os-enforced"`); it is absent for in-process/scripted transports.
   * A real process launcher refuses to spawn a worker without it (fail closed),
   * so a restricted worker can never be launched unconfined (section 9.6).
   */
  readonly confinement?: ConfinementSpawn;
  /**
   * A pre-assigned provider idempotency key the supervisor recorded BEFORE dispatch
   * (spec 3.1), so a crash during a real generation can reconnect by key. Present
   * only on a route whose recovery mapping proves a provider idempotency-key field;
   * absent otherwise (the supervisor always also allocates a local operation id).
   */
  readonly requestKey?: string;
  /**
   * The admitted per-call output-token cap (spec 4.3) the route must enforce on the
   * wire. Present only when the call's `budget` was admitted against a route that
   * declares it enforces the cap (its reservation is held at the shared-turn ledger);
   * absent for an uncapped call. A route that cannot enforce it never receives one —
   * the cap is refused before dispatch instead.
   */
  readonly outputCap?: number;
}

/** Route discovery can inspect the binding without manufacturing a dispatch. */
export type RouteLookupRequest = Pick<DispatchRequest, "runId" | "opId" | "stepId" | "attemptId"> &
  Partial<DispatchRequest>;

/** Read a named route from an adapter that publishes one, such as OpenCode or Hermes. */
export function driverRouteName(driver: object): string | undefined {
  return "route" in driver && typeof driver.route === "string" && driver.route.length > 0 ? driver.route : undefined;
}

/** The side-effect status a settlement reports. */
export type SideEffect = "none" | "written" | "denied" | "pending";

/** The outcome of a dispatch as the driver resolves it. */
export type SettlementOutcome = "value" | "failure" | "skipped";

/** The settled result of one `agent()` call (section 9.1). */
export interface Settlement {
  readonly opId: string;
  readonly outcome: SettlementOutcome;
  /** The result value for a success: object, string or explicit null. */
  readonly value?: unknown;
  /** The error envelope for a failure or a skip. */
  readonly failure?: ErrorEnvelope;
  /** Usage accounting (explicit empty object when none). */
  readonly usage: Record<string, unknown>;
  /** The native session id, when the harness exposes one. */
  readonly nativeSessionId?: string;
  /** The branch the effect landed on, when one was produced. */
  readonly branch?: string;
  /** The commit the effect landed on, when one was produced. */
  readonly commit?: string;
  /**
   * The checker receipt for a committed worktree effect (`sideEffect: "written"`).
   * The supervisor persists it durably before acknowledging the worker so a
   * crash-after-effect resume can reconcile from it without re-dispatch (9.5).
   */
  readonly checkerReceipt?: CheckerReceipt;
  /** The durable backend handle for a committed effect (persisted before ack). */
  readonly backendHandle?: string;
  /**
   * Required for a written effect. The supervisor checks the digest of the raw
   * committed blob at this repository-relative path at settlement and on resume.
   */
  readonly artifactPath?: string;
  /**
   * The side-effect status the DRIVER claims. Phase 1 treats this as an honest
   * report, NOT authority: the supervisor derives the authoritative effect from the
   * committed diff and the pinned checker (spec 3.1, 7.4), never from this claim.
   */
  readonly sideEffect: SideEffect;
  /**
   * The worktree-relative paths the driver reports it changed (spec 3.1, honest
   * side-effect reporting). Advisory only — the supervisor verifies the real diff.
   * Absent when the driver makes no claim.
   */
  readonly reportedChanges?: readonly string[];
  /** Which structured-output rung produced the accepted value. */
  readonly outputSource: OutputSource;
  /** The result-tool receipt, required when `outputSource` is `result-tool`. */
  readonly resultToolReceipt?: ResultToolReceipt;

  /**
   * The model id the TRANSPORT itself reported for this turn (its init, session or
   * terminal evidence), never an echo of `DispatchRequest.model`. Absent when the
   * transport reported nothing. The supervisor resolves its family through the
   * trusted `ModelFamilyResolver` to stamp the delivered reply and to refuse a
   * cross-model acceptance whose observed family differs (spec section 11).
   */
  readonly observedModel?: string;

  /** The raw driver payload, retained for diagnostics. */
  readonly raw: unknown;
}

/** The result of a cancel request. */
export interface CancelResult {
  readonly opId: string;
  readonly cancelled: "confirmed" | "best-effort" | "unknown";
}

/**
 * Context handed to a driver when it is probed or dispatched. For `capability()`
 * only the probe dimensions (host OS, work root, policy, model) are populated. For
 * `dispatch()` the per-worker brokered callbacks it inherits from `DispatchContext`
 * are also populated: the operation-scoped backend-handle callback, the per-worker
 * MCP broker (result-tool-through-broker, spec 7.2/7.5) and the abort signal. Those
 * are optional on the seam so the three Phase-0 drivers still satisfy the interface.
 */
export interface RouteIdentity {
  readonly peer: string;
  readonly credentialSource: string;
  readonly billingPrincipal: string;
}

export interface FallbackAuthorization extends RouteIdentity, AttemptBinding {
  readonly opId: string;
  readonly launch: "in-process" | "os-process";
  readonly grant: Grant;
}

export interface DriverContext extends DispatchContext {
  readonly harness?: string;
  readonly harnessVersion?: string;
  readonly probeRevision?: string;
  readonly observed?: import("../structured/native.ts").RungSelection;
  readonly redactor?: import("@afw/compaction").Redactor;
  readonly fallbackAuthorization?: FallbackAuthorization;
  /** Set only by the supervisor's probe dispatcher for this issuing launcher, work
   * root, route and setting. Drivers must use verifiesProbeConfirmation before
   * treating it as evidence to admit an otherwise never-probed setting. */
  readonly probeConfirmation?: import("../contracts/probe-handoff.ts").ProbeConfirmation;
  /** The host operating system label (e.g. `windows`, `linux`). */
  readonly hostOS: string;
  /** The work-root path the run state resolves under. */
  readonly workRoot: string;
  /** The policy label the capability record is probed under. */
  readonly policy: string;
  /** The model the record applies to. */
  readonly model: string;
}

/** A capability record, re-exported through the capability module. */
import type { CapabilityRecord } from "@afw/schemas";

/** The route's trusted cumulative output-token reading for one operation (spec 6.3). */
export interface RouteUsageReading {
  readonly opId: string;
  readonly outputTokens: number;
  /** True only for the route's terminal (final) cumulative count for the operation. */
  readonly final: boolean;
}

/**
 * The optional metering capability a driver (route) declares by contract (spec 4.3,
 * 6.3, 6.4). A driver that declares nothing keeps the unmetered, cap-refusing
 * behaviour: its usage-less settlement charges nothing and a per-call cap is refused
 * before dispatch. A metered route's usage-less settlement is telemetry LOSS (the
 * source faults until a verified final reading recovers it), never zero.
 */
export interface MeteredRoute {
  /** The route reports a numeric cumulative `usage.outputTokens` on every terminal settlement. */
  readonly metered?: boolean;
  /** The route enforces the per-call output cap carried on the wire as `DispatchRequest.outputCap`. */
  readonly enforcesOutputCap?: boolean;
  /** Look up the route's trusted cumulative reading for one operation (telemetry recovery, spec 6.3). */
  usageOf?(opId: string): Promise<RouteUsageReading | undefined>;
}

/**
 * The seam between the supervisor and one agent harness. `capability()` is
 * probed, never filled from documentation; `dispatch()` runs one `agent()` call;
 * `cancel()` requests cancellation of an in-flight operation. The optional
 * `MeteredRoute` members declare the route's metering by contract.
 */
export interface AgentDriver extends MeteredRoute {
  readonly requiresFencedCapture?: boolean;
  writerOutputSource?(request: DispatchRequest, ctx?: DriverContext): WriterOutputSource | undefined;
  preflight?(req: DispatchRequest, ctx?: DriverContext): ErrorEnvelope | undefined;
  readonly routeIdentity?: RouteIdentity | undefined;
  /** `claude-cli` | `acp-generic` | `fake`. */
  readonly id: string;
  /** The adapter version, recorded in the dispatch journal. */
  readonly version: string;
  /**
   * Whether `dispatch()` performs a REAL OS worker launch (`os-process`) or runs
   * in-process (`in-process`). A real launch MUST go through a verified OS-confined
   * boundary. A driver MUST declare its launch kind explicitly to be exempt: the
   * supervisor's os-process gate exempts ONLY a driver that EXPLICITLY declares
   * `in-process`. A real launch (`os-process`), any other explicit value, AND an
   * OMITTED launch kind are ALL gated — they may dispatch only when the run's
   * boundary is `os-enforced` (section 9.6, review T11 finding B1 / issue 5). An
   * omitted or unknown kind on a process-backed or host-registered driver is NEVER
   * silently exempted, so a library driver with its own process transport cannot
   * slip past the gate by leaving `launch` unset — it is refused for a real launch
   * rather than run unconfined. In-process conformance fixtures declare
   * `launch: "in-process"` explicitly to opt in to the exemption.
   */
  readonly launch?: "os-process" | "in-process";
  /** Probe the harness and return a capability record (section 9.2). */
  capability(ctx: DriverContext): Promise<CapabilityRecord>;
  /**
   * Dispatch one `agent()` call and return its settlement. The optional
   * per-worker `ctx` carries the operation-scoped backend-handle callback, the MCP
   * broker and the abort signal (spec 3.1, 7.2); it is optional so the three
   * Phase-0 drivers that implement `dispatch(req)` still satisfy the seam and
   * existing callers that pass only `req` keep working. The dispatch-guard is
   * unchanged (see `launch`).
   */
  dispatch(req: DispatchRequest, ctx?: DriverContext): Promise<Settlement>;
  /** Resolve the original acceptance on the recorded route without submitting another operation. */
  lookupOperation?(request: OperationLookup): Promise<OperationLookupResult>;
  /** Request cancellation of an in-flight operation. */
  cancel(opId: string): Promise<CancelResult>;
}
