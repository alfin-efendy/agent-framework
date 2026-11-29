// The AgentDriver interface and its request/settlement types (spec section 9.1).
//
// A driver is the seam between the supervisor and one agent harness. The three
// Phase 0 drivers (`claude-cli`, `acp-generic`, `fake`) implement it. The
// supervisor marshals one `agent()` call into a `DispatchRequest`, the driver
// returns a `Settlement`, and the supervisor host-validates the structured
// result against the author's schema before caching it (section 9.7).

import type { ErrorEnvelope } from "@afw/schemas";
import type { Grant } from "../permissions/grant.ts";
import type { ConfinementSpawn } from "../execution-boundary.ts";

/** The accepted structured-output source of a settlement (section 9.7). */
export type OutputSource = "native" | "result-tool" | "repair";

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
   * The worktree-relative path of the committed artifact the checker digested, when
   * the worker names it. When present the supervisor independently re-derives the
   * artifact's digest from the committed bytes (`git cat-file -p <commit>:<path>`) and
   * binds it to the checker digest, so a receipt whose digest does not match the EXACT
   * committed bytes is refused at settlement and blocked at resume (review runtime-r3
   * #3). Absent for a worker that supplies no artifact path; the supervisor then binds
   * the commit object and the assigned branch but not the artifact bytes.
   */
  readonly artifactPath?: string;
  /** The side-effect status. */
  readonly sideEffect: SideEffect;
  /** Which structured-output rung produced the accepted value. */
  readonly outputSource: OutputSource;
  /** The result-tool receipt, required when `outputSource` is `result-tool`. */
  readonly resultToolReceipt?: ResultToolReceipt;
  /** The raw driver payload, retained for diagnostics. */
  readonly raw: unknown;
}

/** The result of a cancel request. */
export interface CancelResult {
  readonly opId: string;
  readonly cancelled: "confirmed" | "best-effort" | "unknown";
}

/** Context handed to a driver when it is probed or dispatched. */
export interface DriverContext {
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

/**
 * The seam between the supervisor and one agent harness. `capability()` is
 * probed, never filled from documentation; `dispatch()` runs one `agent()` call;
 * `cancel()` requests cancellation of an in-flight operation.
 */
export interface AgentDriver {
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
  /** Dispatch one `agent()` call and return its settlement. */
  dispatch(req: DispatchRequest): Promise<Settlement>;
  /** Request cancellation of an in-flight operation. */
  cancel(opId: string): Promise<CancelResult>;
}
