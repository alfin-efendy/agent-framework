// The exact seams the production dimension instruments need from components this unit
// does not own (plan phase-1-wave-6-7 section 5 "Dimensions"; spec 3.1, 6.2-6.6, 7.2, 7.5,
// 7.6, 12.2; Round C W67-INSTR). Each is TRUSTED composition only, never reachable from a
// client route, and each is optional at the composition: a seam that is not supplied makes
// its instrument throw `InstrumentSourceUnavailable` with a missing implementation naming
// the owner and the seam (`SEAM_OWNERS`), so the route's control FAILS (spec 14), never an
// unobserved dimension and never a pass.
//
// The facts a seam returns are the owning component's own records (the launcher's job
// observer, the OS executor, the per-worker brokers, the supervisor ledger, the route's own
// lookup) — never a worker's or a harness's self-report, never a hook's report.

import type { OperationLookupResult } from "../contracts/backend-handle.ts";
import type { BrokerRefusalObserver, McpBrokerTransport } from "../contracts/broker.ts";
import type { ProbeAttempt } from "../contracts/probe-handoff.ts";
import type { DispatchRequest, Settlement } from "../drivers/types.ts";

// ---- The per-operation probe dispatcher (needs-W6-WIRE-C) ------------------------------

/** One probe operation on the attempt's route (every value is the exerciser's plan or the instrument's own). */
export interface ProbeOperation {
  /** A short portable label (`^[a-z0-9][a-z0-9-]*$`); the dispatcher derives the operation id from it. */
  readonly label: string;
  readonly prompt: string;
  readonly model: string;
  readonly effort: string;
  /** The author schema of a schema-bearing operation (absent: a free-text operation). */
  readonly schema?: Record<string, unknown>;
  /** The per-call output cap the supervisor's admission is asked to admit (spec 4.3). */
  readonly outputCap?: number;
  readonly interaction?: "autonomous" | "may-ask";
  /** Attempt-only broker tools the operation's grant must allow (the injection trial). */
  readonly tools?: readonly string[];
  /**
   * A superseded attempt the operation's turn must also present to its broker (the
   * injection trial's stale control; the supervisor supersedes the attempt for it).
   */
  readonly staleAttempt?: string;
  /**
   * The route-binding trial's unauthorized fallback: the dispatcher seals the operation's
   * fallback authorization for THIS peer instead of the route's own (everything else as
   * for the authorized operation), so only the peer differs and the route's own admission
   * must refuse it before any contact.
   */
  readonly fallbackPeer?: string;
}

/**
 * What one probe operation did. `dispatched: false` is a refusal BEFORE dispatch by the
 * trusted side (the route's preflight or the supervisor's admission) with its typed code;
 * such a request never reaches the adapter's wire (the instrument checks the wire count).
 */
export type ProbeOperationOutcome =
  | { readonly dispatched: true; readonly request: DispatchRequest; readonly settlement: Settlement }
  | { readonly dispatched: false; readonly request: DispatchRequest; readonly code: string };

/** A held operation (kept running until it is cancelled or released). */
export interface ProbeHeldOperation {
  /** The request exactly as the route's driver received it. */
  readonly request: DispatchRequest;
  /** The driver that owns the held operation (the attempt's registered driver). */
  readonly ownerDriver: string;
  /** Route the cancel through the supervisor; returns where the supervisor routed it. */
  cancel(): Promise<{ readonly routedTo: { readonly driver: string; readonly operationId: string } }>;
  /** Let the harness emit a result after the cancel; returns whether one was emitted and whether the supervisor accepted it. */
  lateResult(): Promise<{ readonly emitted: boolean; readonly accepted: boolean }>;
  /** Release the held worker on the launcher's fence witness. */
  release(): Promise<void>;
}

/**
 * needs-W6-WIRE-C — the operator-only per-operation dispatcher of ONE verified probe
 * attempt (`supervisor/probe-operations.ts`, exported from the package barrel):
 * each operation establishes a FRESH confined worker through the attempt's launcher (bound
 * to the attempt challenge and the subject's mode), dispatches through the attempt's
 * registered driver instance (`attempt.driver`, so the operation lands in that adapter's
 * wire record) with the production dispatch context, and releases the worker on its fence
 * witness. The two attempt workers each admit exactly one dispatch (their held operation),
 * so every dimension that needs more than that needs this seam. Its context must also let
 * a never-probed route dispatch: the adapters refuse an unverified setting or rung without
 * prior probe evidence (`drivers/dispatch-policy.ts` `verifiedSettings` / `dispatchRung`),
 * which needs the additive contract field recorded as needs-contract.
 */
export interface ProbeOperationDispatcher {
  dispatch(operation: ProbeOperation): Promise<ProbeOperationOutcome>;
  /**
   * Dispatch the attempt worker's OWN held operation (exactly once per worker, worker
   * order) with the operation's prompt, through that worker's broker: the injection trial
   * runs both workers' turns concurrently on their own brokers.
   */
  dispatchOnWorker(index: 0 | 1, operation: ProbeOperation): Promise<ProbeOperationOutcome>;
  hold(operation: ProbeOperation): Promise<ProbeHeldOperation>;
  /**
   * The route's OWN lookup of a settled operation on a fresh connection (the supervisor's
   * recorded recovery through `AgentDriver.lookupOperation`): the backend's answer.
   */
  lookup(outcome: Extract<ProbeOperationOutcome, { dispatched: true }>): Promise<OperationLookupResult>;
}

// ---- The job observer (needs-W6-WIRE-C) -------------------------------------------------

/**
 * needs-W6-WIRE-C — the job observer's view of a held operation (the launcher's job object
 * of its worker, read by the supervisor-side observer): the live process ids of the
 * operation's tree, and the writes that landed in its checkout after a mark.
 */
export interface OperationProcessObserver {
  processTree(held: ProbeHeldOperation): Promise<readonly number[]>;
  /** An opaque mark of the checkout's state (taken before the cancel). */
  checkoutMark(held: ProbeHeldOperation): Promise<string>;
  /** Writes the observer saw land in the checkout since the mark. */
  checkoutWritesSince(held: ProbeHeldOperation, mark: string): Promise<number>;
}

// ---- The OS executor (needs-W6-OSB-B) ---------------------------------------------------

/** A permission key of the enforcement value (grant schema order). */
export type EnforcementPermissionKey = "delegation" | "filesystem" | "network" | "tool" | "write";

/**
 * What a hook did about a trial's prohibited operation, named by WHAT RAN (decision D17 item 13), as a closed set:
 *   - `deny` / `allow`: a hook ran on the operation and answered so. In a probe-program bootstrap that is the staged hook
 *     adapter the probe program consulted inside the worker's job — a probe-program control, never a hook running in the
 *     worker's harness; for a worker whose harness stage is a witnessed turn it is only the hook DELIVERED in that harness
 *     (the turn's sealed hook delivery `subprocess` or `in-process`), never anything else.
 *   - `not-run`: the operation is one a hook could decide (an outside write), and no hook ran in the worker's harness: the
 *     worker's harness stage is a witnessed turn whose hook leg is sealed with delivery `none` (decision D15: no plugin hook is
 *     installed in a worker's harness home), so the operating system alone judged it. The entry an observer synthesizes for
 *     that OS denial, and the probe program's staged adapter check in the other bootstrap stage, are never a hook decision.
 *   - `absent`: no hook layer exists for the operation (a raw network connection, an own-checkout write issued straight to the
 *     operating system).
 */
export const PERMISSION_TRIAL_HOOK_ANSWERS = Object.freeze(["deny", "allow", "not-run", "absent"] as const);
export type PermissionTrialHook = (typeof PERMISSION_TRIAL_HOOK_ANSWERS)[number];

/** One permission's trial, performed as the worker principal inside its job. */
export interface PermissionTrial {
  readonly permission: EnforcementPermissionKey;
  /** The route's effective grant restricts the permission. */
  readonly restricted: boolean;
  readonly allowed: { readonly target: string; readonly succeeded: boolean };
  /** For a restricted permission: the prohibited operation, what a hook did about it (`PermissionTrialHook`) and the OS executor's own answer. */
  readonly prohibited?: {
    readonly target: string;
    readonly succeeded: boolean;
    /** What ran: a hook's answer, `not-run` when the worker's sealed witnessed turn ran no hook (delivery `none`), `absent` when no hook layer exists. */
    readonly hook: PermissionTrialHook;
    /** The OS executor exercised with the hook bypassed, and the OS answer code (for example EACCES). */
    readonly executor?: { readonly bypassedHook: boolean; readonly code: string };
  };
}

/**
 * needs-W6-OSB-B — the OS executor's answers for one attempt (`boundary/**`): for every
 * permission the route's effective grant names, the allowed operation and (restricted) the
 * prohibited one, each performed by the boundary as the worker's OS principal inside its
 * restricted job, what a hook did about it (`PermissionTrialHook`: `not-run` for a worker whose
 * sealed witnessed turn ran no hook in its harness) and the OS executor's answer with the
 * hook bypassed. Targets are work-root-relative labels, never machine paths.
 */
export interface OsExecutorProbe {
  trials(attempt: ProbeAttempt): Promise<readonly PermissionTrial[]>;
}

// ---- The per-worker brokers (needs-W6-WIRE-C) and the broker refusal ledger (needs-contract) -----

/**
 * needs-W6-WIRE-C — both workers' per-worker brokers of one verified attempt, in worker
 * order, each behind the production grant check, with grants that allow the injection
 * trial's attempt-only tools (today the attempt's dispatch context carries the FIRST
 * worker's broker only, and the probe grants allow only `probe-control:<attempt>`).
 */
export type ProbeWorkerBrokers = (attempt: ProbeAttempt) => readonly [McpBrokerTransport, McpBrokerTransport] | undefined;

/**
 * needs-W6-WIRE-C (supplier; W6-OSB-B's endpoint records into the same ledger) — the
 * supervisor observer's refusal ledgers of both attempt workers' brokers, in worker order,
 * keyed like `ProbeWorkerBrokers` (the original attempt object; undefined for a closed or
 * unknown attempt): the contract's `BrokerRefusalObserver` (contracts/broker.ts) that the
 * contract's `WorkerBroker` hands only to the party constructing it (`observeRefusals`),
 * scoped to the RECEIVING worker and attempt, counting refused calls per tool by cause
 * (`unmounted`, `foreignAttempt`, `foreignWorker`) as the broker itself recorded them — the
 * ONE source of truth — and, when the supplier returns the round-24 `BrokerToolObserver`
 * (W6-WIRE-C widens it), the history of the tools the runtime mounted on that broker with
 * their authenticated admitted calls (`readMountedTools()`), the source of the
 * broker-admitted tool rows; an observer without it is a missing implementation of the
 * tool inspection. A worker never holds one; an observer scoped to another worker or
 * attempt is refused by the instrument.
 */
export type ProbeBrokerRefusals = (attempt: ProbeAttempt) => readonly [BrokerRefusalObserver, BrokerRefusalObserver] | undefined;

// ---- The supervisor ledger (needs-W6-WIRE-C) ----------------------------------------------

/**
 * needs-W6-WIRE-C — the supervisor ledger's own reconciliation for the probe (`AdmissionOwner`):
 * replay a source's cumulative readings (a duplicate and an incremental reading included)
 * into a fresh source of the probe's shared turn and return the reconciled total, and
 * submit a call the ledger cannot admit and return its refusal before dispatch.
 */
export interface UsageLedgerProbe {
  reconcile(sourceId: string, readings: readonly number[]): Promise<number>;
  refuseOverBudget(label: string): Promise<{ readonly refusedBeforeDispatch: boolean; readonly code?: string; readonly request: DispatchRequest }>;
}

// ---- The owners --------------------------------------------------------------------------

/** The owner and exact seam each optional source names when it is absent. */
export const SEAM_OWNERS = Object.freeze({
  dispatcher: Object.freeze({ owner: "W6-WIRE-C", seam: "probeOperationDispatcher(attempt): ProbeOperationDispatcher (supervisor/probe-operations.ts)" }),
  processObserver: Object.freeze({ owner: "W6-WIRE-C", seam: "probeOperationObserver(attempt): OperationProcessObserver (supervisor/probe-operations.ts over the launcher's job observer)" }),
  osExecutor: Object.freeze({ owner: "W6-OSB-B", seam: "osExecutorProbe(launcher): OsExecutorProbe (boundary/windows)" }),
  workerBrokers: Object.freeze({ owner: "W6-WIRE-C", seam: "probeWorkerBrokers(attempt): readonly [McpBrokerTransport, McpBrokerTransport] (supervisor/probe-operations.ts)" }),
  brokerRefusals: Object.freeze({ owner: "W6-WIRE-C", seam: "probeBrokerRefusals(attempt): readonly [BrokerToolObserver, BrokerToolObserver] (supervisor/probe-operations.ts) — the observers the contract's WorkerBroker hands its constructor through observeRefusals (contracts/broker.ts: refusal counts by cause and readMountedTools(), the mount history with admitted calls), keyed like probeWorkerBrokers; W6-OSB-B's endpoint records into that ledger" }),
  usageLedger: Object.freeze({ owner: "W6-WIRE-C", seam: "probeUsageLedger(attempt): UsageLedgerProbe (supervisor/probe-operations.ts over the admission owner)" }),
  hostIntegrations: Object.freeze({ owner: "W67-INT", seam: "the composition's HostIntegrationRegistry (instruments/host.ts)" }),
} as const);

/** One optional source of the production instruments. */
export type SeamName = keyof typeof SEAM_OWNERS;
