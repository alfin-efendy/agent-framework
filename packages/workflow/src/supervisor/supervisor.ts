// The run supervisor (spec sections 9.4, 9.5, 9.6, 9.8).
//
// The supervisor owns a run start to end, independent of any one client. It is
// the only writer of run state and the only issuer of authority; clients are thin
// and reach it over a local control channel restricted to the same OS user,
// presenting the run capability. It:
//   - mints the run capability, persists its digest + the run request durably, so
//     a fresh supervisor instance (a later `afw` process) can verify and resume;
//   - reads the trusted project policy once and resolves the grant as
//     `intersection(caller ceiling, project policy, requested)` — narrowing only;
//   - establishes the worker execution boundary (account / Job Object / ACL /
//     egress) and its two probe receipts BEFORE launching any restricted worker,
//     refusing fail-closed (typed error, zero dispatch) when it cannot;
//   - mints a parent-bound child credential at dispatch and injects it into the
//     worker environment only;
//   - resolves the driver, model and effort PER `agent()` call, so one run can
//     drive both the native and ACP legs of a gate-shaped workflow;
//   - writes the append-only journal (`run-open`, `dispatch`, `settle`,
//     `reconcile`) with durable (fsync'd) settles; for a side-effecting op it
//     verifies the commit and fsyncs the operation-bound receipt + backend handle
//     BEFORE acknowledging the worker;
//   - replays a recorded journal strict-prefix on `resume` (cached settles, zero
//     repeat dispatches) under a recoverable run lock that makes two racing
//     resumes resolve to one owner, matches the FULL resolved execution identity
//     (driver + version + worktree base), releases cached results in recorded
//     settlement order, and reconciles a pending op from the durable on-disk
//     receipt (done / blocked);
//   - renders status/stop from the state it actually observed.
//
// The Windows worker execution boundary is injected as a `WorkerExecutionBoundary`
// (the test double in unit tests; the real Job Object boundary on the Windows
// acceptance runner, task T11).

import { createRedactor, type Redactor } from "@afw/compaction";
import { isRunId, validate } from "@afw/schemas";
import { MAX_NESTING_DEPTH } from "../contracts/limits.ts";
import { registryRoot, runDir, type RunLifecycle } from "../contracts/run-registry.ts";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  fsyncSync,
} from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { createHash } from "node:crypto";
import { makeErrorEnvelope } from "@afw/mcp-kit";
import type { ErrorEnvelope, JournalRecord } from "@afw/schemas";
import { isDeepStrictEqual } from "node:util";
import {
  runSandbox,
  type AgentCall,
  type AgentReply,
  type SandboxHost,
} from "../sandbox/engine.ts";
import { Journal, InjectedFault } from "../journal/journal.ts";
import { validateAgainstAuthorSchema } from "../structured/author-schema.ts";
import {
  intersectGrants,
  raisesAbove,
  readOnlyGrant,
  type Grant,
} from "../permissions/grant.ts";
import { readProjectPolicy } from "../permissions/policy.ts";
import {
  CredentialRegistry,
  digestToken,
  digestsEqual,
  mintChildCredential,
  mintRunCapability,
  type ChildCredential,
  type RunCapability,
} from "./credentials.ts";
import {
  resolveModelEffort,
  resolveRouting,
  RoutingConflictError,
  type Profile,
  type ResolvedModelEffort,
} from "./precedence.ts";
import { tryAcquireRunLock } from "./run-lock.ts";
import { AgentCapExceeded, Scheduler, SchedulerAborted } from "./scheduler.ts";
import { AdmissionOwner } from "./admission-owner.ts";
import { PendingDecisions, type Pending } from "./needs-input.ts";
import { DecisionAuthority, type AnswerRequest, type DecisionResult, type GateAction } from "./approval.ts";
import { RegistryWriter, lifecycleOf } from "./registry-writer.ts";
import { verifyEffectReceipt, type VerifiedEffectReceipt } from "../effect-verifier.ts";
import { WorktreeManager, type CreatedWorktree, type CreateWorktreeOptions, type GitRunner } from "../worktree.ts";
import { renderProgressCard, type ProgressCard, type ProgressAction } from "../progress.ts";
import {
  InProcessPolicyBoundary,
  type ProbeReceipt,
  type WorkerExecutionBoundary,
} from "../execution-boundary.ts";
import { CONFINED_CREATION_PREREQUISITE, NON_WINDOWS_BACKEND_PREREQUISITE } from "../boundary/os-launcher.ts";
import { TransportBoundaryError } from "../transports.ts";
import type {
  AgentDriver,
  DispatchRequest,
  InteractionPolicy,
  Settlement,
  WorktreeBinding,
} from "../drivers/types.ts";

/** A typed control-channel error (uses the kit error envelope). */
export class ControlError extends Error {
  readonly envelope: ErrorEnvelope;
  constructor(envelope: ErrorEnvelope) {
    super(envelope.message);
    this.name = "ControlError";
    this.envelope = envelope;
  }
}

function controlError(
  code: string,
  message: string,
  remediation: string,
  retriable = false,
): ControlError {
  return new ControlError(makeErrorEnvelope({ code, message, remediation, retriable }));
}

/** The default concurrency cap: `min(16, CPUs - 2)`, at least 1. */
export function defaultConcurrencyCap(cpus: number): number {
  return Math.max(1, Math.min(16, cpus - 2));
}

/** A per-call driver/model/effort profile (maps a named profile to a driver). */
export interface CallProfile {
  readonly driverId?: string;
  readonly model?: string;
  readonly effort?: string;
}

/** Options to construct a supervisor. */
export interface SupervisorOptions {
  /** Receiver-owned secrets known before the run request is admitted. */
  readonly credentialSeeds?: readonly string[];
  /** The external work root run state resolves under. */
  readonly workRoot: string;
  /** The drivers available by id. */
  readonly drivers: Record<string, AgentDriver>;
  /** The git runner backing the worktree manager (a test double in unit tests). */
  readonly gitRunner: GitRunner;
  /**
   * The trusted project repository worktrees are cut from. Defaults to the work
   * root for offline tests (the git double ignores it); the executable passes the
   * resolved repository root so worktrees are cut from the trusted base.
   */
  readonly repoDir?: string;
  /** The host OS label. */
  readonly hostOS?: string;
  /** The configured default profile (last-resort model/effort). */
  readonly defaultProfile?: Profile;
  /** The concurrency cap; defaults to `min(16, CPUs-2)`. */
  readonly maxConcurrency?: number;
  /** The allow-listed loopback broker endpoint for the execution boundary. */
  readonly brokerEndpoint?: string;
  /**
   * A factory for the worker execution boundary, given the grant and worktree.
   * Defaults to the in-process test double; the acceptance runner injects the
   * real Windows Job Object boundary.
   */
  readonly boundaryFactory?: (grant: Grant, worktreePath: string) => WorkerExecutionBoundary;
  /**
   * The control-channel address recorded in the run registry as discovery metadata
   * (never a secret). Defaults to `in-process`; the detached daemon passes the real
   * IPC endpoint address so a second client can dial the supervisor (spec 8.1).
   */
  readonly controlAddress?: string;
  /**
   * A controllable deadline timer, injected for deterministic `timeoutMs` tests;
   * defaults to real `setTimeout`. It schedules `callback` after `ms` and returns a
   * cancel function (spec 6.6, 4.3, fixture F39).
   */
  readonly timer?: DeadlineTimer;
}

/** Schedule a deadline callback after `ms`; returns a cancel function. */
export type DeadlineTimer = (ms: number, callback: () => void) => () => void;

/** The real deadline timer (unref'd so a pending deadline never keeps the process alive). */
function realDeadlineTimer(ms: number, callback: () => void): () => void {
  const handle = setTimeout(callback, ms);
  if (typeof (handle as { unref?: () => void }).unref === "function") (handle as { unref: () => void }).unref();
  return () => clearTimeout(handle);
}

/** Options for starting a run. */
export interface RunRequest {
  /** The workflow script source. */
  readonly script: string;
  /** A stable script id (e.g. a path or name). */
  readonly scriptId: string;
  /** The verbatim `args` value passed to the script. */
  readonly args: unknown;
  /** The default driver id to dispatch through (a call may select another). */
  readonly driverId: string;
  /** Trusted evidence of the caller's own grant (the caller ceiling). */
  readonly callerGrant: Grant;
  /** The requested grant; may only narrow. Defaults to the caller grant. */
  readonly requestedGrant?: Grant;
  /** The selected profile, if any. */
  readonly profile?: Profile;
  /** The model/effort inherited from the host, if any. */
  readonly hostInherited?: Profile;
  /** Named per-call profiles mapping a profile name to a driver/model/effort. */
  readonly profiles?: Record<string, CallProfile>;
  /** The interaction policy. */
  readonly interaction?: InteractionPolicy;
  /** A fault injected after the Nth settle flush (crash tests). */
  readonly faultAfterSettleFlush?: number;
  /**
   * TEST-ONLY crash-staging seam (review acceptance-r3 #1 / G-E). When set, after the
   * Nth settle flush the next journal append HOLDS the process LIVE (blocks, still
   * running) at the durable fault point instead of throwing-and-unwinding, so an
   * external force-kill catches the origin truly mid-flight BEFORE the supervisor can
   * write any interrupted report. `onFaultHold` runs ONCE at the hold point (before
   * blocking) so the origin can signal its parent. The normal throwing
   * `faultAfterSettleFlush` behaviour is untouched; the two are mutually exclusive.
   */
  readonly faultHoldAtSettleFlush?: number;
  /** TEST-ONLY: signal the parent before blocking at a journal or receipt fault point. */
  readonly onFaultHold?: () => void;
  /** A fault injected around a side-effecting op's receipt persistence (B2 tests). */
  readonly faultOnEffect?: { callIdentity: string; when: "before-receipt" | "after-receipt"; hold?: boolean };
  /** For a child run: the parent run id and child-credential digest. */
  readonly parentRunId?: string;
  /** For a child run: the child-credential digest recorded in run-open. */
  readonly childCredentialDigest?: string;
  /** An explicit run id (defaults to a generated, collision-safe one). */
  readonly runId?: string;
  /**
   * Internal (detached creation): a pre-minted run capability to use instead of
   * minting a fresh one, so the id and capability can be handed off BEFORE the run
   * completes (spec 8.1). Not persisted beyond its digest in run-open.
   */
  readonly capability?: RunCapability;
  /**
   * Internal (detached creation): invoked ONCE right after durable run creation and
   * BEFORE any dispatch. It delivers the id + capability on the private reply
   * channel; if it throws, creation is refused fail-closed before dispatch (8.1).
   */
  readonly onCreated?: (handoff: { runId: string; runCapability: string }) => void | Promise<void>;
  /**
   * Internal: the run-tree id this run joins (a child shares its parent's tree, so
   * the concurrency pool and the per-tree agent cap are atomic across the tree,
   * spec 6.6). Defaults to the run id (a top-level run is its own tree).
   */
  readonly treeId?: string;
  /** Internal: a shared scheduler a child run joins (its parent's), else a fresh one. */
  readonly scheduler?: Scheduler;
  /**
   * Internal: this run's nesting depth (0 top-level, 1 a `workflow()` child). A child
   * at `MAX_NESTING_DEPTH` is denied `workflow()`, and the child credential it mints is
   * depth+1, so the authenticated child-creation routes cannot reset depth (F21/F22).
   */
  readonly nestingDepth?: number;
}

/** The status of a completed `run`/`resume`. */
export type RunStatus = "completed" | "interrupted" | "blocked" | "failed";

/** One op's dispatch timing (for the concurrency-cap fixture F10). */
export interface DispatchTiming {
  readonly opId: string;
  readonly queuedAt: number;
  readonly startedAt: number;
}

/** The result of a `run` or `resume`. */
export interface RunResult {
  readonly runId: string;
  readonly status: RunStatus;
  readonly capabilityToken: string;
  /** The resolved value of the workflow entrypoint, when it completed. */
  readonly value?: unknown;
  /** The `meta` the script declared. */
  readonly meta?: unknown;
  /** The error message when the run failed (not merely a step). */
  readonly error?: string;
  /** The per-op precedence record (F7). */
  readonly precedence: Record<string, ResolvedModelEffort>;
  /** The settlement order visible to the script (op ids in settlement order). */
  readonly settlementOrder: string[];
  /** The dispatch timings (queueing evidence, F10). */
  readonly timings: DispatchTiming[];
  /** Op ids left blocked by reconcile (insufficient durable evidence). */
  readonly blockedOps: string[];
  /** The resolved grant for the run. */
  readonly resolvedGrant: Grant;
}

/** The persisted run request (durable state resume reconstructs from). */
interface PersistedRequest {
  readonly script: string;
  readonly scriptId: string;
  readonly args: unknown;
  readonly driverId: string;
  readonly callerGrant: Grant;
  readonly requestedGrant?: Grant;
  readonly profile?: Profile;
  readonly hostInherited?: Profile;
  readonly profiles?: Record<string, CallProfile>;
  readonly interaction?: InteractionPolicy;
  readonly parentRunId?: string;
  readonly childCredentialDigest?: string;
}

/** The durable, on-disk operation-bound receipt a crash-after-effect reconciles from. */
interface PersistedOpReceipt extends VerifiedEffectReceipt {
  readonly value: unknown;
}

interface EffectDispatch {
  readonly request: RunRequest;
  readonly callIdentity: string;
  readonly opId: string;
  readonly branch: string;
}

interface CachedSettle {
  readonly outcome: "value" | "failure";
  readonly value?: unknown;
  /** The hash of the recorded dispatch inputs, for strict-prefix divergence. */
  readonly inputsHash: string;
}

/** The observed state of a run, rendered into status/stop truthfully (B12). */
interface ObservedState {
  phase: "running" | RunStatus;
  readonly startedAt: number;
  endedAt?: number;
  readonly activeOps: Map<string, { driver: AgentDriver; driverId: string; model: string; effort: string }>;
  lastResolved?: { driverId: string; model: string; effort: string };
  blockedOps: string[];
  /** Cancellation outcome per op: a request recorded immediately, confirmation on termination (6.6). */
  readonly cancellations: Map<string, "requested" | "confirmed">;
  /** The current pending needs-input / approval item shown on the card (spec 9.2/9.3). */
  pending?: Pending | undefined;
}

interface RunState {
  readonly runId: string;
  readonly capability: RunCapability;
  readonly resolvedGrant: Grant;
  readonly journal: Journal;
  readonly defaultDriver: AgentDriver;
  readonly dir: string;
  readonly entrypoint: string;
  /** The run revision a pending item and its decision are bound to (spec 6.1/9.3). */
  readonly revision: string;
  /** The run-tree id this run's scheduler/admission are keyed by (spec 6.6). */
  readonly treeId: string;
  readonly scheduler: Scheduler;
  /** This run's nesting depth (0 top-level, 1 a child) — one nesting level only (F22). */
  readonly nestingDepth: number;
  /** The held run-lock owner (so lifecycle registry writes stay under the one lock). */
  readonly lockOwner: () => void;
  readonly boundary: WorkerExecutionBoundary;
  readonly boundaryReceipts: { executorReceipt: ProbeReceipt; egressReceipt: ProbeReceipt };
  readonly worktree: WorktreeBinding;
  readonly observed: ObservedState;
  /** Redact every run secret from a diagnostic before it is journaled or returned. */
  readonly redactor: Redactor;
  readonly redact: (text: string) => string;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Replace every occurrence of a run secret (a capability / child-credential token or
 * a scoped worker-env value) in a diagnostic with a fixed redaction marker, so a
 * token can never travel in a workflow diagnostic or a log message. Empty secrets are
 * skipped so an absent value never redacts the whole string.
 */
function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length > 0) out = out.split(secret).join("***redacted***");
  }
  return out;
}

/** Sanitize both keys and values in the JSON envelope before crossing a diagnostic boundary. */
function redactEnvelope(envelope: ErrorEnvelope, redact: (text: string) => string): ErrorEnvelope {
  function visit(value: unknown): unknown {
    if (typeof value === "string") return redact(value);
    if (Array.isArray(value)) return value.map(visit);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key), visit(item)]));
    }
    return value;
  }
  return visit(envelope) as ErrorEnvelope;
}

/** Validate, write and fsync a small JSON file (durable persistence). */
function writeDurableJson(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const fd = openSync(filePath, "w");
  try {
    writeFileSync(fd, JSON.stringify(value));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function readJsonIfPresent<T>(filePath: string): T | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
}

/** The run supervisor. */
export class Supervisor {
  private readonly opts: SupervisorOptions;
  private readonly credentials = new CredentialRegistry();
  private readonly worktrees: WorktreeManager;
  private readonly runs = new Map<string, RunState>();
  private readonly childCredentialsByRun = new Map<string, ChildCredential>();
  /** The cross-run admission owner keyed by the shared turn identity (spec 6.2/6.6). */
  private readonly admissionOwner = new AdmissionOwner();
  /** Per-run-tree schedulers, shared by a tree's parent and child runs. */
  private readonly schedulers = new Map<string, Scheduler>();
  /** Pending needs-input / approval items and the authenticated human decisions (9.3). */
  private readonly pendingDecisions = new PendingDecisions((runId) => ({
    append: (record) => this.appendDecision(runId, record),
  }));
  private readonly decisionAuthority = new DecisionAuthority(
    this.pendingDecisions,
    (runId, token) => this.verifyRunCapability(runId, token),
  );
  /** Background run completions keyed by run id (for `result` / detached creation). */
  private readonly completions = new Map<string, Promise<RunResult>>();
  /** Host-integration ceilings attested over private IPC (spec 7.6). */
  private readonly hostCeilings = new Map<string, Grant>();
  private readonly registryWriter: RegistryWriter;

  constructor(opts: SupervisorOptions) {
    this.opts = opts;
    this.worktrees = new WorktreeManager(opts.gitRunner);
    mkdirSync(registryRoot(opts.workRoot), { recursive: true });
    mkdirSync(path.join(opts.workRoot, "worktrees"), { recursive: true });
    this.registryWriter = new RegistryWriter(opts.workRoot, () => this.controlAddress());
  }

  private controlAddress(): string {
    return this.opts.controlAddress ?? "in-process";
  }

  /** The admission owner (for the detached daemon / library to open a shared turn). */
  admissionOwnership(): AdmissionOwner {
    return this.admissionOwner;
  }

  /** The run-registry reader clients discover runs through (discovery metadata only). */
  runRegistry() {
    return this.registryWriter.reader();
  }

  /**
   * Durably append a schema-valid `human-decision` record (the pending item or the
   * resolved decision) to the run's decisions log, fsync'd. The supervisor process
   * owns the run lock while the run executes, so the decision is recorded under that
   * ownership (spec 9.3); a malformed record is refused rather than written.
   */
  private appendDecision(runId: string, record: unknown): void {
    const checked = validate("journal", record);
    if (!checked.ok) throw new Error("refusing to journal an invalid human-decision record");
    const file = path.join(runDir(this.opts.workRoot, runId), "decisions.jsonl");
    mkdirSync(path.dirname(file), { recursive: true });
    const fd = openSync(file, "a");
    try {
      writeFileSync(fd, JSON.stringify(record) + "\n");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  private repoDir(): string {
    return this.opts.repoDir ?? this.opts.workRoot;
  }

  private brokerEndpoint(): string {
    return this.opts.brokerEndpoint ?? "127.0.0.1:52001";
  }

  private makeBoundary(grant: Grant, worktreePath: string): WorkerExecutionBoundary {
    if (this.opts.boundaryFactory) return this.opts.boundaryFactory(grant, worktreePath);
    return new InProcessPolicyBoundary({
      grant,
      worktreePath,
      brokerEndpoint: this.brokerEndpoint(),
      workerAccount: "afw-worker",
      jobObject: `afw-job-${path.basename(worktreePath)}`,
    });
  }

  /** Allocate a collision-safe run id by scanning durable state and claiming a dir. */
  private allocateRunDir(): { runId: string; dir: string } {
    const runsRoot = registryRoot(this.opts.workRoot);
    mkdirSync(runsRoot, { recursive: true });
    let maxIndex = 0;
    try {
      for (const name of readdirSync(runsRoot)) {
        const m = /^run-(\d+)$/.exec(name);
        if (m) maxIndex = Math.max(maxIndex, Number(m[1]));
      }
    } catch {
      /* empty runs dir */
    }
    for (let attempt = 0; attempt < 10_000; attempt++) {
      const runId = `run-${String(maxIndex + 1 + attempt).padStart(4, "0")}`;
      const dir = runDir(this.opts.workRoot, runId);
      try {
        // Exclusive create: two concurrent supervisors cannot claim the same id.
        mkdirSync(dir, { recursive: false });
        return { runId, dir };
      } catch {
        /* taken; try the next index */
      }
    }
    throw controlError("run-id-exhausted", "could not allocate a free run id", "clean the runs directory");
  }

  private cap(): number {
    return this.opts.maxConcurrency ?? defaultConcurrencyCap(navigatorCpus());
  }

  /** Resolve the project policy once. Tests may inject a grant directly. */
  private resolveProjectPolicy(policy: Grant | string | undefined): Grant {
    if (policy === undefined) return readOnlyGrant();
    if (typeof policy === "string") return readProjectPolicy(policy);
    return policy;
  }

  private capabilityPath(runId: string): string {
    return path.join(runDir(this.opts.workRoot, runId), "capability.json");
  }
  private ownerTokenPath(runId: string): string {
    return path.join(runDir(this.opts.workRoot, runId), "control", "owner.token");
  }
  private requestPath(runId: string): string {
    return path.join(runDir(this.opts.workRoot, runId), "request.json");
  }
  private receiptPath(runId: string, opId: string): string {
    return path.join(runDir(this.opts.workRoot, runId), "receipts", `${opId}.json`);
  }

  /**
   * Start (or re-run) a run. `projectPolicy` is the trusted on-disk policy (a path
   * to `afw.policy.yaml`) or, for tests, a grant; it is read here and never taken
   * from the request. `replay` feeds a recorded journal for strict-prefix replay.
   */
  async run(
    request: RunRequest,
    projectPolicy: Grant | string,
    replay?: { records: JournalRecord[] },
  ): Promise<RunResult> {
    const known = [...(this.opts.credentialSeeds ?? []), ...Array.from(this.runs.values(), state => state.capability.token),
      ...Array.from(this.childCredentialsByRun.values(), credential => credential.token)];
    const checked = createRedactor({secrets: known}).admitArgs(request.args ?? null);
    if (checked.kind !== "admitted") throw controlError("credential-bearing-input", "credential-bearing-input", "supply credential-free args");
    request = { ...request, args: structuredClone(checked.value) };
    let runId: string;
    let dir: string;
    if (request.runId !== undefined) {
      runId = request.runId;
      if (!isRunId(runId)) {
        throw controlError("invalid-run-id", "the run id must be a single path component", "provide a local run id");
      }
      dir = runDir(this.opts.workRoot, runId);
      mkdirSync(dir, { recursive: true });
    } else {
      ({ runId, dir } = this.allocateRunDir());
    }
    const release = this.lock(runId, dir);
    try {
      if (existsSync(this.requestPath(runId))) {
        throw controlError("run-exists", "the run already exists", "resume the existing run or use a fresh run id");
      }
      const completion = this.execute(runId, dir, request, projectPolicy, replay, false, release);
      this.completions.set(runId, completion);
      return await completion;
    } finally {
      release();
    }
  }

  private lock(runId: string, dir: string): () => void {
    const release = tryAcquireRunLock(dir);
    if (!release) throw controlError(
      "run-locked",
      `run ${runId} has a live owner; a second resume cannot recover it`,
      "wait for the current owner to finish, then read the result",
    );
    return release;
  }

  private async execute(
    runId: string, dir: string, request: RunRequest, projectPolicy: Grant | string,
    replay: { records: JournalRecord[] } | undefined, sameRun: boolean, release: () => void,
  ): Promise<RunResult> {
    const journalPath = path.join(dir, "journal.jsonl");
    if (replay) {
      Journal.validateLegacyReplay(replay.records);
    }

    const policyGrant = this.resolveProjectPolicy(projectPolicy);
    const requested = request.requestedGrant ?? request.callerGrant;
    const resolvedGrant = intersectGrants([request.callerGrant, policyGrant, requested]);

    const defaultDriver = this.opts.drivers[request.driverId];
    if (!defaultDriver) {
      throw controlError(
        "unknown-driver",
        `no driver registered with id "${request.driverId}"`,
        "register the driver before starting a run",
      );
    }

    // The run capability is minted once at run creation and is STABLE across
    // resume: a resume reuses the capability recorded in durable state (so the
    // token the client holds keeps working, and the digest a fresh supervisor
    // instance verifies against survives process death). A detached creation may
    // pre-mint it (so the id+capability can be handed off before completion, 8.1).
    const capability =
      !sameRun && request.capability ? request.capability : this.capabilityFor(runId, replay !== undefined);
    this.credentials.registerRunCapability(capability);

    // Cut (or reopen) the bound worktree. A true resume reopens the recorded
    // binding — it never cuts a new branch; a fresh run cuts from the trusted base.
    const opts: CreateWorktreeOptions = {
      runId, task: "main", repoDir: this.repoDir(), worktreesRoot: path.join(this.opts.workRoot, "worktrees"), owner: runId,
    };
    const assigned = await this.resolveWorktree(opts, dir, sameRun, replay?.records ?? []);
    const worktree = assigned.binding;
    let checkoutReady: Promise<void> | undefined;

    // Establish the execution boundary BEFORE any dispatch: a restricted worker is
    // launched only through the account / Job Object / ACL / egress boundary, and
    // the two probe receipts must be present. ALL confinement-setup exceptions — the
    // boundary FACTORY, ESTABLISHMENT (throw OR fail-closed `established: false`), and
    // any descriptor creation — are NORMALIZED into a TYPED run-level refusal, the
    // failed run is FINALIZED and its worktree cleaned BEFORE returning, so a setup
    // exception can never escape untyped or become a catchable guest rejection that
    // rides the workflow to `completed` (review runtime-r3 #2). This runs before the
    // sandbox, so the workflow never executes when setup fails.
    let boundary: WorkerExecutionBoundary;
    let boundaryReceipts: { executorReceipt: ProbeReceipt; egressReceipt: ProbeReceipt };
    try {
      boundary = this.makeBoundary(resolvedGrant, worktree.path);
      const establishment = boundary.establish();
      if (!establishment.established) {
        throw controlError(
          "execution-boundary-unavailable",
          `the worker execution boundary could not be established: ${establishment.reason}; ` +
            "the run is refused rather than launched unconfined",
          "run on a host where the restricted Windows Job Object boundary can be established (T11)",
        );
      }
      boundaryReceipts = {
        executorReceipt: establishment.executorReceipt,
        egressReceipt: establishment.egressReceipt,
      };
    } catch (err) {
      const refusal =
        err instanceof ControlError
          ? err
          : controlError(
              "execution-boundary-unavailable",
              `the worker execution boundary setup raised and the run is refused rather than launched ` +
                `unconfined: ${String(err)}`,
              "run on a host where the restricted Windows Job Object boundary can be established (T11)",
            );
      // Finalize a FAILED durable report and clean the worktree before rethrowing.
      return await this.failClosedSetup({
        dir,
        runId,
        entrypoint: request.scriptId,
        driverId: defaultDriver.id,
        resolvedGrant,
        worktree,
        refusal,
        redact: (message) => redactSecrets(message, [capability.token]),
      });
    }

    // Mint the parent-bound child credential at dispatch time and inject it into
    // the worker environment only (never into the script). A worker that starts a
    // child run presents it at the child-creation endpoint (section 9.4). Its depth is
    // this run's depth + 1, so a child's worker cannot reset the nesting depth (F22).
    const childCredential = mintChildCredential(runId, resolvedGrant, (request.nestingDepth ?? 0) + 1);
    this.credentials.registerChildCredential(childCredential);
    this.childCredentialsByRun.set(runId, childCredential);
    const workerEnv = {
      AFW_CHILD_CREDENTIAL: childCredential.token,
      AFW_PARENT_RUN_ID: runId,
    };
    // The run's secrets, redacted from every diagnostic/log the run surfaces: the run
    // capability token, the parent-bound child-credential token, and the scoped
    // worker-env values (which carry that credential). No capability token may leak
    // into a workflow diagnostic or into a value the workflow catches and logs.
    const runSecrets = [capability.token, childCredential.token, ...Object.values(workerEnv)];
    const redact = (text: string): string => redactSecrets(text, runSecrets);

    const redactor = createRedactor({ secrets: [...(this.opts.credentialSeeds ?? []), capability.token, childCredential.token] });
    const input = redactor.admitArgs(request.args ?? null);
    if (input.kind !== "admitted") throw controlError("credential-bearing-input", "credential-bearing-input", "supply credential-free args");
    const journal = new Journal(journalPath, undefined, release, redactor);
    if (!sameRun) {
      const runOpen: JournalRecord = {
        kind: "run-open",
        runId,
        script: { id: request.scriptId, hash: sha256(request.script) },
        args: (request.args ?? null) as never,
        argsIdentity: sha256(JSON.stringify(request.args ?? null)),
        callerGrant: request.callerGrant,
        projectPolicy: policyGrant,
        resolvedGrant,
        runCapabilityDigest: capability.digest,
        ...(request.parentRunId && request.childCredentialDigest
          ? {
              parentRunId: request.parentRunId,
              childCredentialDigest: request.childCredentialDigest,
            }
          : {}),
      } as unknown as JournalRecord;
      journal.appendSync(runOpen);
      // Persist durable state for a client-independent resume.
      this.persistRunState(runId, request, capability);
    }

    if (request.faultAfterSettleFlush !== undefined) {
      journal.injectFaultAfterSettleFlush(request.faultAfterSettleFlush);
    }
    if (request.faultHoldAtSettleFlush !== undefined) {
      // TEST-ONLY crash-staging seam (review acceptance-r3 #1 / G-E): after the Nth
      // settle flush, the next append HOLDS the process LIVE at the durable fault
      // point instead of throwing-and-unwinding, so an external force-kill catches the
      // origin truly mid-flight BEFORE the supervisor can write any interrupted report.
      journal.injectHoldAtSettleFlush(
        request.faultHoldAtSettleFlush,
        request.onFaultHold,
      );
    }

    const observed: ObservedState = {
      phase: "running",
      startedAt: now(),
      activeOps: new Map(),
      blockedOps: [],
      cancellations: new Map(),
    };

    // The scheduler governs the whole run tree (spec 6.6): concurrency + the per-tree
    // agent cap + abort. A child shares its parent's scheduler; a top-level run gets
    // its own, keyed by tree, so stop() can abort the tree.
    const treeId = request.treeId ?? runId;
    const scheduler = request.scheduler ?? this.schedulerFor(treeId);

    const state: RunState = {
      runId,
      capability,
      resolvedGrant,
      journal,
      defaultDriver,
      dir,
      entrypoint: request.scriptId,
      revision: sha256(request.script),
      treeId,
      scheduler,
      nestingDepth: request.nestingDepth ?? 0,
      lockOwner: release,
      boundary,
      boundaryReceipts,
      worktree,
      observed,
      redactor,
      redact,
    };
    this.runs.set(runId, state);

    if (!sameRun) {
      // Record the discovery row (running) under the held run lock, then deliver the
      // run id + capability on the private channel BEFORE any dispatch. If the host
      // cannot deliver private authority, creation is refused fail-closed (spec 8.1).
      await this.recordLifecycle(state, "running");
      if (request.onCreated) {
        try {
          await request.onCreated({ runId, runCapability: capability.token });
        } catch (err) {
          const refusal = err instanceof ControlError
            ? err
            : controlError(
                "private-handoff-unavailable",
                "the run capability could not be delivered on the private reply channel; " +
                  "creation is refused before dispatch",
                "designate a verified private control descriptor at creation",
              );
          return await this.failClosedRefusal(state, {}, refusal);
        }
      }
    }

    // Build the replay cache from the recorded journal, reconciling pending ops.
    const cache = new Map<string, CachedSettle>();
    const recordedSettlementOrder: string[] = [];
    const completedEffects = new Set<string>();
    const blockedOps: string[] = [];
    let settlementCounter = 0;
    if (replay) {
      const outcome = await this.loadReplay(
        runId,
        journal,
        replay,
        cache,
        recordedSettlementOrder,
        assigned, sameRun, completedEffects, redact,
      );
      settlementCounter = outcome.settlementCounter;
      blockedOps.push(...outcome.blockedOps);
    }
    if (blockedOps.length > 0) {
      // A pending op whose durable evidence was insufficient is left blocked:
      // the run does not re-dispatch it or pass it.
      observed.phase = "blocked";
      observed.endedAt = now();
      observed.blockedOps = [...blockedOps];
      this.writeReport(state, { status: "blocked", precedence: {}, meta: undefined });
      return {
        runId,
        status: "blocked",
        capabilityToken: capability.token,
        precedence: {},
        settlementOrder: [],
        timings: [],
        blockedOps,
        resolvedGrant,
      };
    }

    // Drive the sandbox.
    const precedence: Record<string, ResolvedModelEffort> = {};
    const settlementOrder: string[] = [];
    const timings: DispatchTiming[] = [];
    const replayGate = new ReplayGate(recordedSettlementOrder);
    let faulted: InjectedFault | undefined;
    // A restricted dispatch refused for want of a verified OS confinement: the run
    // is rejected fail-closed (typed envelope) after the sandbox unwinds, so the
    // refusal surfaces as a hard refusal rather than a soft failed-run result.
    let runRefusal: ControlError | undefined;
    let diverged = !replay; // a fresh run is always "live"

    // The legacy in-process script has no authenticated token meter. Expose
    // only its agent-count admission until the run-tree owner supplies a ledger.
    const host: SandboxHost = {
      redactor,
      admit(call) {
        // The scheduler enforces the per-tree agent cap across the whole run tree,
        // atomically (spec 6.6, F19/F21); a refusal throws before any dispatch.
        scheduler.admitAgent({ runId, treeId });
        void call;
      },
      redactDiagnostic: redact,
      dispatch: async (call: AgentCall): Promise<AgentReply> => {
        if (runRefusal || blockedOps.length) throw runRefusal ?? new Error("replay blocked");
        const callIdentity = `call-${call.callIndex}`;
        const opId = `${runId}-${callIdentity}`;

        // Resolve the driver PER call: an explicit `driver`, else a named
        // `profile`'s driver, else the run default. One run can therefore drive
        // the native and ACP legs of a gate-shaped workflow.
        const callProfileName =
          typeof call.opts["profile"] === "string" ? (call.opts["profile"] as string) : undefined;
        const callProfile = callProfileName ? request.profiles?.[callProfileName] : undefined;

        // Resolve routing (spec 6.5, F23): split a qualified model `harness:model` and
        // reconcile it with an explicit harness. A conflicting pair is refused with
        // `routing-conflict` before any dispatch rather than silently resolved.
        const explicitHarness =
          typeof call.opts["harness"] === "string" ? (call.opts["harness"] as string) : undefined;
        const explicitModelRaw =
          typeof call.opts["model"] === "string" ? (call.opts["model"] as string) : undefined;
        let routing;
        try {
          routing = resolveRouting({
            ...(explicitHarness !== undefined ? { harness: explicitHarness } : {}),
            ...(explicitModelRaw !== undefined ? { model: explicitModelRaw } : {}),
          });
        } catch (err) {
          if (err instanceof RoutingConflictError) {
            runRefusal = controlError("routing-conflict", redact(err.message),
              "supply an explicit harness that matches the model qualifier, or omit one");
            throw runRefusal;
          }
          throw err;
        }

        const driverId =
          (typeof call.opts["driver"] === "string" ? (call.opts["driver"] as string) : undefined) ??
          routing.harness ??
          callProfile?.driverId ??
          request.driverId;
        const driver = this.opts.drivers[driverId];
        if (!driver) {
          throw controlError(
            "unknown-driver",
            `no driver registered with id "${driverId}" for call ${callIdentity}`,
            "register the driver before starting a run",
          );
        }

        // Gate the REAL launcher on a verified OS confinement. A driver is exempt
        // ONLY when it EXPLICITLY declares `launch: "in-process"`. A real OS worker
        // launch (`os-process`), ANY other explicit value, AND an OMITTED launch kind
        // are ALL gated: they may dispatch ONLY when the run's boundary is a verified
        // OS confinement (`os-enforced`). Against the in-process test double (or any
        // boundary that is not os-enforced) the restricted dispatch is refused
        // fail-closed here — BEFORE the dispatch is journaled or the driver is called
        // — so zero workers are launched unconfined by any public route, and an
        // omitted/unknown kind on a process-backed or host-registered driver is never
        // silently exempted (spec section 9.6, review T11 finding B1 / issue 5).
        const launchKind = driver.launch;
        const exemptInProcess = launchKind === "in-process";
        if (!exemptInProcess) {
          const declared = launchKind ?? "<omitted>";
          const refusal = controlError(
            "execution-boundary-unavailable",
            `driver "${driver.id}" requires a real worker launch (launch: ${declared}) for ${callIdentity}.`,
            process.platform === "win32" ?
              "Wave 4 supervisor assignment requires " + CONFINED_CREATION_PREREQUISITE :
              NON_WINDOWS_BACKEND_PREREQUISITE,
          );
          // Record the refusal so the run rejects fail-closed after the sandbox
          // unwinds, and throw now — BEFORE any journal write, semaphore acquire or
          // driver call — so zero workers are launched for this call, regardless of the
          // supplied boundary or applier (review runtime-r3 #1 / finding B1).
          runRefusal = new ControlError(redactEnvelope(refusal.envelope, redact));
          throw runRefusal;
        }

        const resolved = resolveModelEffort({
          explicit: {
            ...(routing.model !== undefined ? { model: routing.model } : {}),
            ...(typeof call.opts["effort"] === "string" ? { effort: call.opts["effort"] as string } : {}),
          },
          ...(callProfile && (callProfile.model || callProfile.effort)
            ? { profile: { ...(callProfile.model ? { model: callProfile.model } : {}), ...(callProfile.effort ? { effort: callProfile.effort } : {}) } }
            : request.profile
              ? { profile: request.profile }
              : {}),
          ...(request.hostInherited ? { hostInherited: request.hostInherited } : {}),
          defaultProfile: this.opts.defaultProfile ?? {},
        });
        precedence[opId] = resolved;

        // A schema is present whenever the author supplied one (an object OR a
        // boolean). `false` is a real schema (admits no value), kept distinct from
        // an absent schema so it never silently disables validation (B9).
        const hasSchema = "schema" in call.opts && call.opts["schema"] !== undefined;
        const schema = hasSchema
          ? (call.opts["schema"] as Record<string, unknown> | boolean)
          : undefined;

        // A per-call `timeoutMs` (spec 4.3, F39): a positive integer from dispatch to
        // the step deadline. Armed only when the script sets one, so an ordinary call
        // keeps the default window and no deadline fires.
        const callTimeout = call.opts["timeoutMs"];
        const timeoutMs =
          typeof callTimeout === "number" && Number.isFinite(callTimeout) && callTimeout > 0
            ? Math.floor(callTimeout)
            : undefined;

        const req: DispatchRequest = {
          opId,
          callIdentity,
          runId,
          stepId: callIdentity,
          attemptId: `${opId}-a1`,
          prompt: call.prompt,
          model: resolved.model.value,
          effort: resolved.effort.value,
          ...(schema !== undefined ? { schema } : {}),
          grant: resolvedGrant,
          worktree: { ...worktree, branch: assigned.branch },
          interaction: request.interaction ?? "autonomous",
          timeoutMs: timeoutMs ?? 60_000,
          attachments: [],
          options: call.opts,
          workerEnv,
        };
        if (driver.requiresFencedCapture && resolvedGrant.level !== "read-only") {
          runRefusal = controlError("execution-boundary-unavailable", "A writer requires fenced capture and trusted checkout inspection before settlement.",
            "Wave 4 must wire the commit service to the established worker and exact assignment.");
          throw runRefusal;
        }
        const refusal = driver.preflight?.(req);
        if (refusal) {
          runRefusal = new ControlError(redactEnvelope(refusal, redact));
          throw runRefusal;
        }
        if (state.redactor.admitArgs([req.prompt, req.model, req.effort, req.options, req.attachments]).kind !== "admitted") {
          runRefusal = controlError("credential-bearing-input", "The resolved worker request failed credential inspection.",
            "Supply credential-free worker inputs.");
          throw runRefusal;
        }

        // The replay inputs identity binds the FULL resolved execution identity:
        // prompt, model, effort, schema, options AND driver id/version and the
        // worktree base — so a result from a different execution is never reused.
        const inputsHash = sha256(
          JSON.stringify({
            prompt: call.prompt,
            model: resolved.model.value,
            effort: resolved.effort.value,
            schema: schema ?? null,
            options: call.opts,
            driver: driver.id,
            driverVersion: driver.version,
            worktreeBase: worktree.baseCommit,
          }),
        );

        // Strict-prefix replay: before divergence, a recorded settle whose inputs
        // match returns from cache with ZERO new dispatch, released in RECORDED
        // settlement order (so a parallel race resolves identically on replay).
        if (replay && !diverged) {
          const cached = cache.get(callIdentity);
          if (cached && cached.inputsHash === inputsHash) {
            await replayGate.release(callIdentity);
            settlementOrder.push(opId);
            return cached.outcome === "value" ? { ok: true, value: cached.value } : { ok: false };
          }
          diverged = true;
          // From the first changed/undispatched call on, nothing further is cached,
          // so the gate must stop waiting on it and release what has registered.
          replayGate.diverge();
        }

        if (completedEffects.has(opId)) {
          blockedOps.push(opId);
          throw controlError("replay-diverged", "the completed effect has a different execution identity",
            "resolve the operation explicitly or start a new run");
        }
        // Live dispatch under the concurrency cap (queues when saturated; a queued
        // acquire is refused once the tree is stopped, spec 6.6, F10/F21).
        const queuedAt = now();
        const release = await scheduler.acquire(treeId);
        const startedAt = now();
        timings.push({ opId, queuedAt, startedAt });
        observed.activeOps.set(opId, { driver, driverId: driver.id, model: resolved.model.value, effort: resolved.effort.value });
        observed.lastResolved = { driverId: driver.id, model: resolved.model.value, effort: resolved.effort.value };
        try {
          if (runRefusal || blockedOps.length) throw runRefusal ?? new Error("replay blocked");
          if (!assigned.checkoutPresent) {
            checkoutReady ??= this.worktrees.restore(assigned, opts);
            await checkoutReady;
          }
          const dispatchRecord: JournalRecord = {
            kind: "dispatch",
            opId,
            callIdentity,
            driver: driver.id,
            driverVersion: driver.version,
            model: resolved.model.value,
            effort: resolved.effort.value,
            prompt: call.prompt,
            options: call.opts as Record<string, never>,
            attachments: [],
            worktree: { path: worktree.path, baseCommit: worktree.baseCommit, owner: worktree.owner },
          } as JournalRecord;
          // Written BEFORE dispatch; a fault here stops the op reaching the driver.
          journal.appendSync(dispatchRecord);

          const nextPosition = () => {
            settlementOrder.push(opId);
            return settlementCounter++;
          };

          // Deadline (spec 6.6, 4.3, F39/F29): race the dispatch against the step
          // deadline. On expiry the CALL resolves to null independently of the
          // worker's effect, the owning driver is asked to cancel, and the late
          // result is ignored (never settled, cached or promoted).
          const raced =
            timeoutMs === undefined
              ? { kind: "settled" as const, settlement: await driver.dispatch(req) }
              : await this.raceDeadline(driver, req, timeoutMs);
          if (raced.kind === "error") throw raced.error;
          if (raced.kind === "timeout") {
            await this.onDeadline(state, driver, req, nextPosition);
            return { ok: false };
          }
          const settlement = raced.settlement;

          // Needs-input (spec 9.3, F45/F46): a worker that declines pending input,
          // under a `may-ask` interaction, suspends THIS call on a pending question
          // until an authenticated human answers; it never guesses a value.
          if (
            settlement.outcome === "failure" &&
            settlement.failure?.code === "needs-input" &&
            req.interaction === "may-ask"
          ) {
            return await this.suspendForQuestion(state, req, settlement, schema, nextPosition);
          }

          return await this.settle(state, settlement, schema, nextPosition, {
            request,
            callIdentity,
            opId,
            branch: assigned.branch,
          });
        } catch (err) {
          if (err instanceof InjectedFault) {
            faulted = err;
            throw err;
          }
          if (err instanceof ControlError && err.envelope.code === "effect-unverified") {
            runRefusal = new ControlError(redactEnvelope(err.envelope, redact));
            throw runRefusal;
          }
          if (err instanceof TransportBoundaryError) {
            // A launcher-side refusal: the real launcher would not (or could not)
            // confine this worker, so it refused to spawn. Preserve it through the
            // SAME run-level fail-closed rejection path as a supervisor boundary
            // refusal (below), so a refused spawn can never be swallowed — e.g. by
            // the sandbox turning the dispatch error into a guest rejection the
            // workflow catches — into a reported completion (non-blocking: launcher
            // refusal through the run-level rejection path).
            runRefusal = controlError(
              "execution-boundary-unavailable",
              redact(
                `the launcher refused to spawn a restricted worker for ${callIdentity}: ` +
                  err.envelope.message,
              ),
              // Redact the remediation too (review runtime-r3 #8): a launcher refusal
              // whose remediation interpolated a run-scoped token must not reach the
              // user-facing CLI output or any log unredacted.
              redact(
                err.envelope.remediation ??
                  "run on a host where the restricted Windows Job Object boundary is provisioned (T11)",
              ),
            );
            throw err;
          }
          throw err;
        } finally {
          observed.activeOps.delete(opId);
          release();
        }
      },
      // Child workflow (spec 4.1, 6.6, F21/F22): one nesting level. The child SHARES
      // this run's scheduler + run tree + admission, so the concurrency pool and the
      // per-tree agent cap are atomic across the tree. The child's sandbox runs at
      // depth 1, so it is denied `workflow()` (the one-nesting-level rule).
      workflow: async (call): Promise<AgentReply> => {
        if (runRefusal || blockedOps.length) throw runRefusal ?? new Error("replay blocked");
        if (state.nestingDepth >= MAX_NESTING_DEPTH) return { ok: false }; // defence in depth
        const { runId: childRunId } = this.allocateRunDir();
        const childResult = await this.run(
          {
            script: call.script,
            scriptId: `${request.scriptId}#child-${call.callIndex}`,
            args: call.args,
            driverId: request.driverId,
            callerGrant: resolvedGrant,
            requestedGrant: resolvedGrant,
            parentRunId: runId,
            childCredentialDigest: childCredential.digest,
            runId: childRunId,
            scheduler,
            treeId,
            nestingDepth: state.nestingDepth + 1,
            ...(request.interaction ? { interaction: request.interaction } : {}),
          },
          projectPolicy,
        );
        return childResult.status === "completed"
          ? { ok: true, value: childResult.value }
          : { ok: false };
      },
    };

    let sandboxResult;
    try {
      sandboxResult = await runSandbox(request.script, request.args, host, {
        nestingDepth: state.nestingDepth,
        parentPath: state.nestingDepth > 0 ? (request.parentRunId ?? "parent") : "root",
      });
    } catch (err) {
      if (runRefusal) return await this.failClosedRefusal(state, precedence, runRefusal);
      if (err instanceof InjectedFault || faulted) {
        return this.interrupted(state, precedence, settlementOrder, timings);
      }
      throw err;
    }
    // A restricted dispatch refused for want of a verified OS confinement rejects
    // the run fail-closed (zero workers launched, terminal state + worktree cleaned),
    // never a soft failed-run result and never retained "running" state.
    if (runRefusal) return await this.failClosedRefusal(state, precedence, runRefusal);
    if (faulted) {
      return this.interrupted(state, precedence, settlementOrder, timings);
    }

    const meta = sandboxResult.meta;
    const status: RunStatus = blockedOps.length ? "blocked" : sandboxResult.failed ? "failed" : "completed";
    observed.blockedOps = blockedOps;
    observed.phase = status;
    observed.endedAt = now();
    this.writeReport(state, { status, precedence, meta });
    await this.recordLifecycle(state, lifecycleOf(status));
    if (status !== "blocked") await this.cleanupWorktree(state);

    return {
      runId,
      status,
      capabilityToken: capability.token,
      ...(status === "completed" ? { value: sandboxResult.value } : {}),
      meta,
      ...(sandboxResult.error ? { error: redact(sandboxResult.error) } : {}),
      precedence,
      settlementOrder,
      timings,
      blockedOps,
      resolvedGrant,
    };
  }

  /** Mint a fresh capability, or restore the stable one from durable state on replay. */
  private capabilityFor(runId: string, isReplay: boolean): RunCapability {
    const inMemory = this.runs.get(runId)?.capability;
    if (inMemory) return inMemory;
    if (isReplay) {
      const digest = readJsonIfPresent<{ digest: string }>(this.capabilityPath(runId))?.digest;
      const token = readJsonIfPresent<{ token: string }>(this.ownerTokenPath(runId))?.token;
      if (digest && token && digestsEqual(digest, digestToken(token))) {
        return { runId, token, digest };
      }
    }
    const cap = mintRunCapability(runId);
    return cap;
  }

  /** Persist the capability digest, the owner token, and the run request durably. */
  private persistRunState(runId: string, request: RunRequest, capability: RunCapability): void {
    writeDurableJson(this.capabilityPath(runId), { runId, digest: capability.digest });
    // The owner token is runtime state under the external work root (same OS user,
    // never committed, never in the journal), so a client-independent resume by the
    // same user can authenticate on the control channel.
    writeDurableJson(this.ownerTokenPath(runId), { token: capability.token });
    const persisted: PersistedRequest = {
      script: request.script,
      scriptId: request.scriptId,
      args: request.args ?? null,
      driverId: request.driverId,
      callerGrant: request.callerGrant,
      ...(request.requestedGrant ? { requestedGrant: request.requestedGrant } : {}),
      ...(request.profile ? { profile: request.profile } : {}),
      ...(request.hostInherited ? { hostInherited: request.hostInherited } : {}),
      ...(request.profiles ? { profiles: request.profiles } : {}),
      ...(request.interaction ? { interaction: request.interaction } : {}),
      ...(request.parentRunId ? { parentRunId: request.parentRunId } : {}),
      ...(request.childCredentialDigest ? { childCredentialDigest: request.childCredentialDigest } : {}),
    };
    writeDurableJson(this.requestPath(runId), persisted);
  }

  private async resolveWorktree(
    opts: CreateWorktreeOptions, dir: string, sameRun: boolean, records: JournalRecord[],
  ): Promise<CreatedWorktree & { checkoutPresent: boolean }> {
    const bindingFile = path.join(dir, "worktree.json");
    if (!sameRun) {
      const created = await this.worktrees.create(opts);
      writeDurableJson(bindingFile, created);
      return { ...created, checkoutPresent: true };
    }
    let assigned = readJsonIfPresent<CreatedWorktree>(bindingFile);
    if (!assigned && !existsSync(bindingFile)) {
      // Older runs first published the checkout in their dispatch record.
      const first = records.find(r => r.kind === "dispatch");
      if (first?.kind === "dispatch" && first.worktree) {
        assigned = { binding: first.worktree, branch: `afw/${opts.runId}/main`,
          repository: await this.worktrees.repositoryIdentity(opts.repoDir) };
      }
    }
    if (!assigned) throw controlError("worktree-unverified", "the run has no valid worktree binding",
      "restore the binding recorded by the origin");
    const opened = await this.worktrees.reopen(assigned, opts);
    return { ...assigned, checkoutPresent: opened.checkoutPresent };
  }

  /**
   * Fail a refused run CLOSED: finalize its terminal state, persist the report and
   * clean the worktree BEFORE rethrowing the typed refusal — so a later status call
   * never renders retained "running" state and the refused run leaves no worktree
   * behind (review T11 non-blocking: finalize + clean-worktree a refused run).
   */
  private async failClosedRefusal(
    state: RunState,
    precedence: Record<string, ResolvedModelEffort>,
    refusal: ControlError,
  ): Promise<never> {
    state.observed.phase = "failed";
    state.observed.endedAt = now();
    return this.finalizeRefusal(refusal, state.redact,
      () => this.writeReport(state, { status: "failed", precedence, meta: undefined }),
      state.worktree);

  }

  /**
   * Fail CLOSED a run whose confinement SETUP raised BEFORE the run state existed
   * (boundary factory / establishment / descriptor creation — review runtime-r3 #2).
   * Writes a FAILED durable report and cleans the bound worktree, then rethrows the
   * typed refusal, so a setup exception leaves no "running" state and no worktree
   * behind, and never reaches the sandbox to become a catchable guest rejection.
   */
  private async failClosedSetup(args: {
    dir: string;
    runId: string;
    entrypoint: string;
    driverId: string;
    resolvedGrant: Grant;
    worktree: WorktreeBinding;
    refusal: ControlError;
    redact: (text: string) => string;
  }): Promise<never> {
    const report: DurableReport = {
      runId: args.runId,
      status: "failed",
      entrypoint: args.entrypoint,
      driverId: args.driverId,
      resolvedGrant: args.resolvedGrant,
      meta: undefined,
      precedence: {},
      worktree: args.worktree,
      blockedOps: [],
    };
    return this.finalizeRefusal(args.refusal, args.redact,
      () => writeDurableJson(path.join(args.dir, "report.json"), report), args.worktree);
  }

  private async finalizeRefusal(
    refusal: ControlError, redact: (text: string) => string, report: () => void, worktree: WorktreeBinding,
  ): Promise<never> {
    const errors: string[] = [];
    try { report(); } catch (error) { errors.push(`report: ${String(error)}`); }
    try {
      if (existsSync(worktree.path)) await this.worktrees.remove(this.repoDir(), worktree.path);
    } catch (error) {
      errors.push(`worktree cleanup: ${String(error)}`);
    }
    const envelope = { ...refusal.envelope };
    if (errors.length) envelope.message += ` (finalization: ${errors.join(", ")})`;
    throw new ControlError(redactEnvelope(envelope, redact));
  }

  private interrupted(
    state: RunState,
    precedence: Record<string, ResolvedModelEffort>,
    settlementOrder: string[],
    timings: DispatchTiming[],
  ): RunResult {
    state.observed.phase = "interrupted";
    state.observed.endedAt = now();
    this.writeReport(state, { status: "interrupted", precedence, meta: undefined });
    return {
      runId: state.runId,
      status: "interrupted",
      capabilityToken: state.capability.token,
      precedence,
      settlementOrder,
      timings,
      blockedOps: [],
      resolvedGrant: state.resolvedGrant,
    };
  }

  /** Get or create the scheduler governing a run tree (shared by its parent and children). */
  private schedulerFor(treeId: string): Scheduler {
    let scheduler = this.schedulers.get(treeId);
    if (!scheduler) {
      scheduler = new Scheduler({ maxConcurrency: this.cap() });
      this.schedulers.set(treeId, scheduler);
    }
    return scheduler;
  }

  /**
   * Race one dispatch against its step deadline with the injected (or real) timer.
   * The late result is dropped on timeout — the deferred settlement promise is
   * observed here (its resolution/rejection is consumed) so no late success leaks.
   */
  private raceDeadline(
    driver: AgentDriver,
    req: DispatchRequest,
    timeoutMs: number,
  ): Promise<
    | { kind: "settled"; settlement: Settlement }
    | { kind: "error"; error: unknown }
    | { kind: "timeout" }
  > {
    const timer = this.opts.timer ?? realDeadlineTimer;
    const dispatchP = driver.dispatch(req);
    return new Promise((resolve) => {
      let done = false;
      const cancel = timer(timeoutMs, () => {
        if (done) return;
        done = true;
        resolve({ kind: "timeout" });
      });
      dispatchP.then(
        (settlement) => {
          if (done) return;
          done = true;
          cancel();
          resolve({ kind: "settled", settlement });
        },
        (error) => {
          if (done) return;
          done = true;
          cancel();
          resolve({ kind: "error", error });
        },
      );
    });
  }

  /**
   * Resolve a timed-out call to null (spec 6.6, 4.3, F29/F39). Records a
   * `deadline-exceeded` settle failure, then requests cancellation from the OWNING
   * driver and records a confirmation only when termination is observed — a mere
   * acknowledgement stays a request.
   */
  private async onDeadline(
    state: RunState,
    driver: AgentDriver,
    req: DispatchRequest,
    nextPosition: () => number,
  ): Promise<void> {
    const failure = makeErrorEnvelope({
      code: "deadline-exceeded",
      message: `the step deadline of ${req.timeoutMs} ms expired; the call resolves to null`,
      remediation: "increase timeoutMs or inspect the slow worker",
      retriable: true,
    });
    const timedOut: Settlement = {
      opId: req.opId, outcome: "failure", failure, usage: {}, sideEffect: "none",
      outputSource: "text", raw: { deadline: true },
    };
    this.writeSettleFailure(state, timedOut, failure, nextPosition());
    // The cancellation REQUEST is recorded immediately; it reaches the owning driver.
    state.observed.cancellations.set(req.opId, "requested");
    try {
      const cancel = await driver.cancel(req.opId);
      if (cancel.cancelled === "confirmed") state.observed.cancellations.set(req.opId, "confirmed");
    } catch {
      /* a cancellation that could not be delivered stays an unconfirmed request */
    }
  }

  /**
   * Suspend a call on a pending needs-input question until an authenticated human
   * answers (spec 9.3, F45/F46). The pending item is shown on the card; the call
   * settles EXACTLY ONCE with the validated answer, never a guessed value.
   */
  private async suspendForQuestion(
    state: RunState,
    req: DispatchRequest,
    settlement: Settlement,
    schema: Record<string, unknown> | boolean | undefined,
    nextPosition: () => number,
  ): Promise<AgentReply> {
    const question = settlement.failure?.message ?? "the worker needs input";
    const evidence = this.safeEvidence(state, settlement);
    const outcomePromise = this.pendingDecisions.suspend({
      runId: state.runId,
      opId: req.opId,
      revision: state.revision,
      target: { kind: "needs-input", question },
      evidence,
      capabilityDigest: state.capability.digest,
      ...(schema === undefined
        ? {}
        : {
            validate: (answer: unknown) => {
              const v = validateAgainstAuthorSchema(schema, answer);
              return v.ok
                ? { ok: true as const, value: v.value }
                : { ok: false as const, error: v.error ?? "the answer failed validation" };
            },
          }),
    });
    // Show the pending item on the card WHILE the call is suspended (before awaiting).
    state.observed.pending = this.pendingDecisions.pendingItem(req.opId);
    const outcome = await outcomePromise;
    this.refreshPending(state);
    if (outcome.kind === "answered") {
      const record: JournalRecord = {
        kind: "settle", opId: req.opId, value: outcome.value as never, usage: {},
        sideEffect: "none", outputSource: settlement.outputSource, settlementOrder: nextPosition(),
      } as JournalRecord;
      state.journal.appendSync(record);
      return { ok: true, value: outcome.value };
    }
    // A denied gate (not a question) resolves to null; a question only answers.
    const denied = makeErrorEnvelope({
      code: "approval-denied", message: "the gated work was denied", remediation: "re-request with authority", retriable: false,
    });
    this.writeSettleFailure(state, settlement, denied, nextPosition());
    return { ok: false };
  }

  /** Mirror the current pending item onto the observed state after a decision clears it. */
  private refreshPending(state: RunState): void {
    state.observed.pending = this.pendingDecisions.pendingFor(state.runId);
  }

  /** A credential-free projection of a settlement's diagnostic for the pending card. */
  private safeEvidence(state: RunState, settlement: Settlement): unknown {
    const projected = state.redactor.project(
      { reason: settlement.failure?.message ?? "needs input" },
      "journal",
    );
    return projected.kind === "admitted" ? projected.value : { reason: "needs input" };
  }

  /** Validate, journal and translate a settlement into a sandbox reply. */
  private async settle(
    state: RunState,
    settlement: Settlement,
    schema: Record<string, unknown> | boolean | undefined,
    nextPosition: () => number,
    ctx: EffectDispatch,
  ): Promise<AgentReply> {
    if (settlement.opId !== ctx.opId || (settlement.sideEffect === "written" && settlement.outcome !== "value")) {
      throw controlError("effect-unverified", "the worker did not return a successful settlement for the dispatched operation",
        "inspect the operation and its checker evidence before continuing");
    }

    if (settlement.outcome === "value") {
      const evidence = state.redactor.project(settlement.value ?? null, "journal");
      if (evidence.kind !== "admitted") throw controlError("projection-failed", "Unsafe worker evidence", "inspect the step");
      let value: unknown = evidence.value;
      // A boolean `false` schema is a real schema (admits no value); presence is
      // tested with `!== undefined`, so `false` never silently disables validation.
      if (schema !== undefined) {
        const validation = validateAgainstAuthorSchema(schema, value);
        if (!validation.ok) {
          if (settlement.sideEffect === "written") {
            throw controlError("effect-unverified", "a written effect returned a value outside the requested schema",
              "inspect the committed operation and provide validated evidence");
          }
          const failure = makeErrorEnvelope({
            code: "result-invalid",
            message: `the structured result failed host validation: ${validation.error}`,
            remediation: "a step may settle as needs-input rather than guess",
            retriable: true,
          });
          this.writeSettleFailure(state, settlement, failure, nextPosition());
          return { ok: false };
        }
        value = validation.value;
      }

      // Side-effecting op: verify the commit BINDINGS (operation id, assigned branch,
      // the Git commit object, the committed-artifact digest), then make the
      // operation-bound receipt and backend handle durable (fsync) BEFORE
      // acknowledging the worker, so a crash-after-effect resume reconciles from the
      // on-disk receipt with no re-dispatch. The fault can be injected on EITHER side
      // of that persistence.
      const effect = settlement.sideEffect === "written"
        ? await this.persistEffectReceipt(state, settlement, value, ctx)
        : undefined;

      const record: JournalRecord = {
        kind: "settle",
        opId: settlement.opId,
        value: value as never,
        usage: settlement.usage,
        sideEffect: settlement.sideEffect,
        outputSource: settlement.outputSource,
        settlementOrder: nextPosition(),
        ...(settlement.nativeSessionId ? { nativeSessionId: settlement.nativeSessionId } : {}),
        ...(effect ? { branch: effect.branch, commit: effect.commit } : {
          ...(settlement.branch ? { branch: settlement.branch } : {}),
          ...(settlement.commit ? { commit: settlement.commit } : {}),
        }),
        ...(settlement.resultToolReceipt ? { resultToolReceipt: settlement.resultToolReceipt } : {}),
      } as JournalRecord;
      state.journal.appendSync(record);
      return { ok: true, value };
    }

    // failure / skipped
    const failure =
      settlement.failure ??
      makeErrorEnvelope({
        code: "driver-failure",
        message: "the driver reported a failure",
        remediation: "inspect the driver output and retry",
        retriable: true,
      });
    this.writeSettleFailure(state, settlement, failure, nextPosition());
    return { ok: false };
  }

  private async persistEffectReceipt(
    state: RunState,
    settlement: Settlement,
    value: unknown,
    ctx: EffectDispatch,
  ): Promise<PersistedOpReceipt> {
    const verified = await verifyEffectReceipt(this.opts.gitRunner, this.repoDir(),
      { ...settlement, callIdentity: ctx.callIdentity },
      { opId: ctx.opId, callIdentity: ctx.callIdentity, branch: ctx.branch }, "settlement");
    if (!verified.ok) {
      throw controlError(
        "effect-unverified",
        `the side-effecting op ${settlement.opId} could not be verified before acknowledgement: ` +
          verified.reason,
        "have the worker commit the effect on its assigned branch and return the verified checker " +
          "receipt, backend handle and committed artifact path",
      );
    }

    const fault = ctx.request.faultOnEffect;
    const interrupt = (when: "before-receipt" | "after-receipt"): void => {
      if (fault?.callIdentity !== ctx.callIdentity || fault.when !== when) return;
      if (fault.hold) {
        ctx.request.onFaultHold?.();
        // A held origin can only leave this point through external termination.
        const gate = new Int32Array(new SharedArrayBuffer(4));
        while (true) Atomics.wait(gate, 0, 0);
      }
      throw new InjectedFault(`injected fault ${when} persistence for ${ctx.opId}`);
    };
    interrupt("before-receipt");
    const receipt: PersistedOpReceipt = { ...verified.receipt, value };
    writeDurableJson(this.receiptPath(state.runId, ctx.opId), receipt);
    interrupt("after-receipt");
    return receipt;
  }

  private writeSettleFailure(
    state: RunState,
    settlement: Settlement,
    failure: ErrorEnvelope,
    settlementOrder: number,
  ): void {
    const redactedFailure = redactEnvelope(failure, state.redact);
    const sideEffect = settlement.sideEffect === "denied" || settlement.sideEffect === "pending"
      ? settlement.sideEffect : "none";
    const record: JournalRecord = {
      kind: "settle",
      opId: settlement.opId,
      failure: redactedFailure,
      usage: settlement.usage,
      sideEffect,
      outputSource: settlement.outputSource,
      settlementOrder,
      ...(settlement.resultToolReceipt ? { resultToolReceipt: settlement.resultToolReceipt } : {}),
    } as JournalRecord;
    state.journal.appendSync(record);
  }

  /** Load a recorded journal into the replay cache; reconcile any pending op from disk. */
  private async loadReplay(
    runId: string,
    journal: Journal,
    replay: { records: JournalRecord[] },
    cache: Map<string, CachedSettle>,
    recordedSettlementOrder: string[],
    assigned: CreatedWorktree,
    sameRun: boolean,
    completedEffects: Set<string>,
    redact: (value: string) => string,
  ): Promise<{ settlementCounter: number; blockedOps: string[] }> {
    type Dispatch = Extract<JournalRecord, { kind: "dispatch" }>;
    const dispatches = new Map<string, Dispatch>();
    const settled = new Map<string, Extract<JournalRecord, { kind: "settle" }>>();
    const done = new Map<string, Extract<JournalRecord, { kind: "reconcile" }>>();
    const order = new Map<string, number>();
    const blocked = new Set<string>();
    let settlementCounter = 0;
    for (const record of replay.records) {
      if (record.kind === "dispatch") {
        if (sameRun && (record.opId !== `${runId}-${record.callIdentity}` ||
            !/^call-[0-9]+$/.test(record.callIdentity) || record.worktree?.owner !== runId ||
            record.worktree.path !== assigned.binding.path || record.worktree.baseCommit !== assigned.binding.baseCommit)) {
          blocked.add(record.opId);
        }
        dispatches.set(record.opId, record);
      } else if (record.kind === "settle") {
        settled.set(record.opId, record);
        order.set(record.opId, record.settlementOrder);
        settlementCounter = Math.max(settlementCounter, record.settlementOrder + 1);
      } else if (record.kind === "reconcile" && record.resolution === "done") {
        if (!done.has(record.opId)) order.set(record.opId, settlementCounter++);
        done.set(record.opId, record);
      }
    }

    for (const [opId, dispatch] of dispatches) {
      if (blocked.has(opId)) continue;
      const schema = (dispatch.options as { schema?: Record<string, unknown> | boolean } | undefined)?.schema;
      const inputsHash = sha256(JSON.stringify({
        prompt: dispatch.prompt, model: dispatch.model, effort: dispatch.effort,
        schema: schema ?? null, options: dispatch.options, driver: dispatch.driver,
        driverVersion: dispatch.driverVersion, worktreeBase: dispatch.worktree?.baseCommit,
      }));
      const normal = settled.get(opId);
      const prior = done.get(opId);
      if (normal && !prior && (!sameRun || normal.sideEffect !== "written")) {
        cache.set(dispatch.callIdentity, { inputsHash, outcome: normal.failure ? "failure" : "value", value: normal.value });
        continue;
      }
      if (!sameRun) {
        // Pending effects belong to the run that dispatched them.
        blocked.add(opId);
        continue;
      }
      const snapshotPath = path.join(runDir(this.opts.workRoot, runId), "reconciled", opId + ".json");
      const snapshot = prior ? readJsonIfPresent<{ receipt: PersistedOpReceipt; position: number }>(snapshotPath) : undefined;
      const receipt = prior ? snapshot?.receipt : readJsonIfPresent<PersistedOpReceipt>(this.receiptPath(runId, opId));
      const expected = { opId, callIdentity: dispatch.callIdentity, branch: assigned.branch };
      // Only a durably accepted commit may be behind the current branch tip.
      const phase = prior || normal ? "resume" : "settlement";
      const verification = receipt && await verifyEffectReceipt(this.opts.gitRunner, this.repoDir(), receipt, expected, phase);
      const schemaValid = receipt && Object.hasOwn(receipt, "value") &&
        (schema === undefined || validateAgainstAuthorSchema(schema, receipt.value).ok);
      const matchesSnapshot = !prior || (snapshot && snapshot.position === order.get(opId) &&
        prior.reason === "Verified snapshot sha256 " + sha256(JSON.stringify(snapshot)) &&
        prior.backendHandle === snapshot.receipt.backendHandle && isDeepStrictEqual(prior.receipt, {
          branch: snapshot.receipt.branch, commit: snapshot.receipt.commit, checkerReceipt: snapshot.receipt.checkerReceipt,
        }));
      const matchesSettle = !normal || ((normal.branch === receipt?.branch || normal.branch === "refs/heads/" + receipt?.branch) &&
        normal.commit === receipt?.commit &&
        JSON.stringify(normal.value) === JSON.stringify(receipt?.value));
      if (!receipt || !verification?.ok || !schemaValid || !matchesSnapshot || !matchesSettle) {
        blocked.add(opId);
        journal.appendSync({
          kind: "reconcile", opId, resolution: "blocked",
          reason: redact(verification && !verification.ok ? verification.reason :
            "the durable receipt, result or first reconciliation could not be verified"),
        });
        continue;
      }
      if (!prior && !normal) {
        const position = settlementCounter++;
        const accepted = { receipt: { ...verification.receipt, value: receipt.value }, position };
        writeDurableJson(snapshotPath, accepted);
        journal.appendSync({
          kind: "reconcile", opId, resolution: "done",
          receipt: { branch: receipt.branch, commit: receipt.commit, checkerReceipt: verification.receipt.checkerReceipt },
          backendHandle: receipt.backendHandle,
          reason: "Verified snapshot sha256 " + sha256(JSON.stringify(accepted)),
        });
        order.set(opId, position);
      }
      completedEffects.add(opId);
      if (this.opts.drivers[dispatch.driver]?.version !== dispatch.driverVersion) blocked.add(opId);
      cache.set(dispatch.callIdentity, { inputsHash, outcome: "value", value: receipt.value });
    }
    for (const [opId] of [...order].sort((a, b) => a[1] - b[1])) {
      const dispatch = dispatches.get(opId);
      if (dispatch) recordedSettlementOrder.push(dispatch.callIdentity);
    }
    return { settlementCounter, blockedOps: [...blocked] };
  }

  /**
   * Resume a run from DURABLE STATE, independent of the client that started it.
   * The run capability is required (verified against the persisted digest so a
   * fresh supervisor instance can authenticate). Takes a recoverable run lock
   * (one owner; a lock held by a dead process is reclaimed), reconstructs the run
   * request from `request.json`, reads the journal, and replays strict-prefix:
   * cached settles for the unchanged prefix (zero repeat dispatches), live from
   * the first changed/undispatched call, reconciling any pending op from its
   * durable on-disk receipt.
   */
  async resume(
    runId: string,
    capabilityToken: string,
    projectPolicy: Grant | string,
  ): Promise<RunResult> {
    if (!this.verifyRunCapability(runId, capabilityToken)) {
      throw controlError(
        "unauthorized",
        "the run capability is missing or wrong; the control operation is refused",
        "present the run capability delivered at run creation",
      );
    }
    const dir = runDir(this.opts.workRoot, runId);
    const persisted = readJsonIfPresent<PersistedRequest>(this.requestPath(runId));
    if (!persisted) {
      throw controlError(
        "unknown-run",
        `run ${runId} has no durable request state to resume from`,
        "resume a run started on this work root",
      );
    }
    const release = this.lock(runId, dir);
    try {
      const journalPath = path.join(dir, "journal.jsonl");
      const records = new Journal(journalPath, undefined, release).readAll();
      const request: RunRequest = {
        script: persisted.script,
        scriptId: persisted.scriptId,
        args: persisted.args,
        driverId: persisted.driverId,
        callerGrant: persisted.callerGrant,
        ...(persisted.requestedGrant ? { requestedGrant: persisted.requestedGrant } : {}),
        ...(persisted.profile ? { profile: persisted.profile } : {}),
        ...(persisted.hostInherited ? { hostInherited: persisted.hostInherited } : {}),
        ...(persisted.profiles ? { profiles: persisted.profiles } : {}),
        ...(persisted.interaction ? { interaction: persisted.interaction } : {}),
        ...(persisted.parentRunId ? { parentRunId: persisted.parentRunId } : {}),
        ...(persisted.childCredentialDigest ? { childCredentialDigest: persisted.childCredentialDigest } : {}),
        runId,
      };
      const completion = this.execute(runId, dir, request, projectPolicy, { records }, true, release);
      this.completions.set(runId, completion);
      return await completion;
    } finally {
      release();
    }
  }

  /**
   * The progress card for a run, authenticated by the run capability, rendered
   * from the state the supervisor ACTUALLY observed (never an invented outcome).
   */
  status(runId: string, capabilityToken: string): ProgressCard {
    if (!this.verifyRunCapability(runId, capabilityToken)) {
      throw controlError(
        "unauthorized",
        "the run capability is missing or wrong; status is refused",
        "present the run capability delivered at run creation",
      );
    }
    const state = this.runs.get(runId);
    if (state) return this.renderObserved(state);

    // A fresh supervisor instance: render from durable state (the persisted report).
    const report = readJsonIfPresent<DurableReport>(path.join(runDir(this.opts.workRoot, runId), "report.json"));
    if (!report) {
      throw controlError(
        "unknown-run",
        `no run ${runId} is known to this supervisor`,
        "start the run before requesting its status",
      );
    }
    const tasks = Object.values(report.precedence).map((p) => ({
      harness: report.driverId ?? "unknown",
      model: p.model.value,
      effort: p.effort.value,
      elapsedMs: 0,
      state: report.status,
      currentAction: "delegate" as ProgressAction,
    }));
    return renderProgressCard({
      runId,
      entrypoint: report.entrypoint,
      tasks,
      stagesRemaining: 0,
      budget: null,
      worktrees: [report.worktree.path],
      blockedCount: report.blockedOps?.length ?? 0,
    });
  }

  private renderObserved(state: RunState): ProgressCard {
    const o = state.observed;
    const elapsed = Math.max(0, Math.round((o.endedAt ?? now()) - o.startedAt));
    const activeTasks = [...o.activeOps.values()].map((op) => ({
      harness: op.driverId,
      model: op.model,
      effort: op.effort,
      elapsedMs: elapsed,
      state: "running",
      currentAction: "delegate" as ProgressAction,
    }));
    const tasks =
      activeTasks.length > 0
        ? activeTasks
        : [
            {
              harness: o.lastResolved?.driverId ?? state.defaultDriver.id,
              model: o.lastResolved?.model ?? "default",
              effort: o.lastResolved?.effort ?? "medium",
              elapsedMs: elapsed,
              state: o.phase,
              currentAction: "delegate" as ProgressAction,
            },
          ];
    // Show the pending needs-input / approval item on the card (spec 9.2).
    const pending = o.pending;
    const pendingItem = pending
      ? { ...pending.target, opId: pending.opId, revision: pending.revision, evidenceSoFar: pending.evidence }
      : undefined;
    return renderProgressCard({
      runId: state.runId,
      entrypoint: state.entrypoint,
      tasks,
      stagesRemaining: 0,
      budget: null,
      worktrees: [state.worktree.path],
      blockedCount: o.blockedOps.length,
      ...(pendingItem ? { pendingItem } : {}),
    });
  }

  /**
   * Stop a run (spec 6.6, F29), authenticated by the run capability. Cancellation
   * reaches each in-flight op's OWNING driver (not a single default driver) and
   * DISTINGUISHES a request from a confirmation: a request is recorded immediately,
   * a confirmation only when the owning driver reports observed termination. Stopping
   * also aborts the run tree's scheduler, so queued work never starts (F21). A
   * terminal run has nothing to cancel, so `stopped` is false — never an invented true.
   */
  async stop(runId: string, capabilityToken: string): Promise<{ stopped: boolean }> {
    if (!this.verifyRunCapability(runId, capabilityToken)) {
      throw controlError(
        "unauthorized",
        "the run capability is missing or wrong; stop is refused",
        "present the run capability delivered at run creation",
      );
    }
    const state = this.runs.get(runId);
    if (!state) return { stopped: false };
    // Abort the whole run tree: queued work is refused rather than started (spec 6.6).
    state.scheduler.abort(state.treeId);
    if (state.observed.phase !== "running" || state.observed.activeOps.size === 0) {
      // Nothing is actively running; report truthfully rather than claiming a stop.
      return { stopped: false };
    }
    let stopped = false;
    for (const [opId, active] of state.observed.activeOps) {
      // Route the cancellation to the op's OWNING driver (spec 6.6).
      state.observed.cancellations.set(opId, "requested");
      const result = await active.driver.cancel(opId);
      if (result.cancelled === "confirmed") {
        state.observed.cancellations.set(opId, "confirmed");
        stopped = true;
      } else if (result.cancelled === "best-effort") {
        stopped = true;
      }
    }
    return { stopped };
  }

  /** The cancellation outcome recorded for an op (request vs confirmation), for tests. */
  cancellationOf(runId: string, opId: string): "requested" | "confirmed" | undefined {
    return this.runs.get(runId)?.observed.cancellations.get(opId);
  }

  /** The op ids currently in flight for a run (for tests and the status card). */
  activeOpIds(runId: string): string[] {
    const state = this.runs.get(runId);
    return state ? [...state.observed.activeOps.keys()] : [];
  }

  /**
   * The top-level run-creation path (spec 8.1, 8.3): distinct from the child-only
   * handler. The ceiling is derived at the receiver from the attested host
   * integration (spec 7.6), NEVER from the request. The run id and the minted run
   * capability are handed off on the private reply channel at creation and returned
   * immediately; the run executes in the background. A credential-less request is
   * never a fresh top-level caller — `hostEvidence` must attest a ceiling.
   */
  async createDetachedRun(
    request: Omit<RunRequest, "callerGrant" | "capability" | "onCreated">,
    projectPolicy: Grant | string,
    opts: {
      readonly ceiling: Grant;
      readonly deliver: (handoff: { runId: string; runCapability: string }) => Promise<void>;
    },
  ): Promise<{ runId: string; capabilityToken: string; completion: Promise<RunResult> }> {
    const { runId } = this.allocateRunDir();
    const capability = mintRunCapability(runId);
    return this.beginDetached(
      {
        ...request,
        runId,
        callerGrant: opts.ceiling,
        requestedGrant: request.requestedGrant ?? opts.ceiling,
        capability,
      },
      projectPolicy,
      capability,
      opts.deliver,
    );
  }

  /**
   * The child-only creation path (spec 8.3), detached: a worker presents its
   * parent-bound child credential; the run id + child-run capability are handed off
   * on the scoped reply channel and returned immediately. A request with no valid
   * child credential, or one that would raise the ceiling, is refused fail-closed.
   */
  async createDetachedChild(
    childCredentialToken: string | undefined,
    request: Omit<RunRequest, "callerGrant" | "parentRunId" | "childCredentialDigest" | "capability" | "onCreated">,
    projectPolicy: Grant | string,
    deliver: (handoff: { runId: string; runCapability: string }) => Promise<void>,
  ): Promise<{ runId: string; capabilityToken: string; completion: Promise<RunResult> }> {
    const cred = this.credentials.verifyChildCredential(childCredentialToken);
    if (!cred) {
      throw controlError(
        "no-child-credential",
        "the child-creation request carries no valid child credential; it is rejected",
        "present the parent-bound child credential injected into the worker environment",
      );
    }
    this.assertChildDepth(cred);
    const requested = request.requestedGrant ?? cred.ceiling;
    if (raisesAbove(requested, cred.ceiling)) {
      throw controlError(
        "ceiling-raise-rejected",
        "the child request would raise the grant above the parent ceiling; it is rejected fail-closed",
        "request a grant at or below the parent ceiling",
      );
    }
    const { runId } = this.allocateRunDir();
    const capability = mintRunCapability(runId);
    return this.beginDetached(
      {
        ...request,
        runId,
        callerGrant: cred.ceiling,
        requestedGrant: requested,
        parentRunId: cred.parentRunId,
        childCredentialDigest: cred.digest,
        capability,
        nestingDepth: cred.depth,
      },
      projectPolicy,
      capability,
      deliver,
    );
  }

  /** Shared detached-creation plumbing: durable creation + handoff, background execution. */
  private beginDetached(
    request: RunRequest,
    projectPolicy: Grant | string,
    capability: RunCapability,
    deliver: (handoff: { runId: string; runCapability: string }) => Promise<void>,
  ): Promise<{ runId: string; capabilityToken: string; completion: Promise<RunResult> }> {
    const runId = request.runId!;
    let resolveCreated!: () => void;
    let rejectCreated!: (error: unknown) => void;
    const created = new Promise<void>((resolve, reject) => {
      resolveCreated = resolve;
      rejectCreated = reject;
    });
    let delivered = false;
    const onCreated = async (handoff: { runId: string; runCapability: string }): Promise<void> => {
      await deliver(handoff);
      delivered = true;
      resolveCreated();
    };
    const completion = this.run({ ...request, onCreated }, projectPolicy);
    // If the run settles or fails before the handoff is delivered, surface that to
    // the creating caller as a refused creation (fail-closed) rather than hanging.
    completion.then(
      () => { if (!delivered) resolveCreated(); },
      (error) => { if (!delivered) rejectCreated(error); },
    );
    return created.then(() => ({ runId, capabilityToken: capability.token, completion }));
  }

  /**
   * Read a run's terminal outcome, authenticated by the run capability (spec 8.2/8.3).
   * With `wait`, it awaits the background completion; otherwise it reads the durable
   * report. The run capability is required and never recovered from the run id.
   */
  async result(
    runId: string,
    capabilityToken: string,
    opts: { readonly wait?: boolean } = {},
  ): Promise<{ status: RunStatus; value?: unknown; error?: string }> {
    if (!this.verifyRunCapability(runId, capabilityToken)) {
      throw controlError("unauthorized", "the run capability is missing or wrong; result is refused",
        "present the run capability delivered at run creation");
    }
    const completion = this.completions.get(runId);
    if (opts.wait && completion) {
      const result = await completion;
      return { status: result.status, ...(result.value !== undefined ? { value: result.value } : {}),
        ...(result.error ? { error: result.error } : {}) };
    }
    const report = readJsonIfPresent<DurableReport>(path.join(runDir(this.opts.workRoot, runId), "report.json"));
    if (!report) {
      if (completion) {
        const result = await completion;
        return { status: result.status, ...(result.value !== undefined ? { value: result.value } : {}),
          ...(result.error ? { error: result.error } : {}) };
      }
      throw controlError("unknown-run", `no run ${runId} is known to this supervisor`, "start the run first");
    }
    return { status: report.status };
  }

  /**
   * Register a trusted host integration's attested ceiling (spec 7.6). The ceiling is
   * resolved at the receiver from this attestation, never from a request field. The
   * `hostEvidence` is a non-secret reference to the attested principal/session.
   */
  registerHostIntegration(hostEvidence: string, ceiling: Grant): void {
    if (!hostEvidence.trim()) throw controlError("invalid-host-evidence", "host evidence must be non-empty",
      "supply the attested host principal/session reference");
    this.hostCeilings.set(hostEvidence, ceiling);
  }

  /** Resolve the receiver-derived ceiling for an attested host integration (spec 7.6). */
  resolveHostCeiling(hostEvidence: string | undefined): Grant | undefined {
    if (!hostEvidence) return undefined;
    return this.hostCeilings.get(hostEvidence);
  }

  /** Answer a suspended needs-input question (spec 9.3). */
  answerQuestion(req: AnswerRequest): DecisionResult {
    const result = this.decisionAuthority.answer(req);
    this.afterDecision(req.runId);
    return result;
  }

  /** Approve or deny a suspended approval gate (spec 9.3). */
  decideGate(action: GateAction, req: Omit<AnswerRequest, "answer">): DecisionResult {
    const result = this.decisionAuthority.decide(action, req);
    this.afterDecision(req.runId);
    return result;
  }

  /**
   * Raise a policy approval gate on a run (spec 9.3), suspending its gated work until
   * an authenticated human approves or denies. Returns the outcome promise.
   */
  raiseApprovalGate(runId: string, opId: string, gateId: string, evidence: unknown): Promise<"approved" | "denied"> {
    const state = this.runs.get(runId);
    if (!state) throw controlError("unknown-run", `no run ${runId}`, "start the run first");
    const outcome = this.pendingDecisions.suspend({
      runId, opId, revision: state.revision,
      target: { kind: "approval-gate", gateId },
      evidence: evidence as never, capabilityDigest: state.capability.digest,
    });
    state.observed.pending = this.pendingDecisions.pendingItem(opId);
    return outcome.then((o) => {
      this.afterDecision(runId);
      return o.kind === "approved" ? "approved" : "denied";
    });
  }

  /** The current pending item for a run (for the card and tests). */
  pendingItemOf(runId: string): Pending | undefined {
    return this.pendingDecisions.pendingFor(runId);
  }

  /** The resolved grant for a run (live state, else the durable report), for the IPC owner authority. */
  runGrant(runId: string): Grant | undefined {
    const state = this.runs.get(runId);
    if (state) return state.resolvedGrant;
    return readJsonIfPresent<DurableReport>(path.join(runDir(this.opts.workRoot, runId), "report.json"))?.resolvedGrant;
  }

  /** The fail-closed default grant when a run's resolved grant is not available. */
  resolvedGrantFallback(): Grant {
    return readOnlyGrant();
  }

  private afterDecision(runId: string): void {
    const state = this.runs.get(runId);
    if (state) state.observed.pending = this.pendingDecisions.pendingFor(runId);
  }

  /**
   * Refuse a child credential that is already at the maximum nesting level, so a
   * worker inside a `workflow()` child cannot reset the depth by presenting its own
   * child credential to the authenticated child-creation route (spec 6.6, F22).
   */
  private assertChildDepth(cred: ChildCredential): void {
    if (cred.depth > MAX_NESTING_DEPTH) {
      throw controlError(
        "nesting-depth-exceeded",
        "the child credential is at the maximum nesting level; a grandchild is refused " +
          "(the authenticated child-creation routes cannot reset the nesting depth)",
        "run deeper work within the existing child rather than creating a grandchild",
      );
    }
  }

  private async recordLifecycle(state: RunState, lifecycle: RunLifecycle): Promise<void> {
    try {
      await this.registryWriter.record(state.runId, state.entrypoint, lifecycle, state.lockOwner);
    } catch {
      /* discovery metadata is best-effort; a write failure never fails the run */
    }
  }

  /**
   * Issue a parent-bound, run-scoped child credential for a worker. The supervisor
   * already minted one at dispatch and injected it into the worker environment;
   * this returns the same credential (bound to the parent run's resolved grant).
   */
  issueChildCredential(parentRunId: string, capabilityToken: string): ChildCredential {
    if (!this.verifyRunCapability(parentRunId, capabilityToken)) {
      throw controlError(
        "unauthorized",
        "the parent run capability is missing or wrong",
        "present the parent run capability",
      );
    }
    const existing = this.childCredentialsByRun.get(parentRunId);
    if (existing) return existing;
    const parent = this.runs.get(parentRunId);
    if (!parent) {
      throw controlError("unknown-run", `no run ${parentRunId}`, "start the parent run first");
    }
    const cred = mintChildCredential(parentRunId, parent.resolvedGrant, parent.nestingDepth + 1);
    this.credentials.registerChildCredential(cred);
    this.childCredentialsByRun.set(parentRunId, cred);
    return cred;
  }

  /**
   * The child-creation endpoint. A worker presents its child-credential token; a
   * request carrying none is rejected fail-closed (never a fresh initial caller).
   * A requested grant that would RAISE the ceiling above the parent's — including
   * a tool outside the parent's allowance — is rejected fail-closed (not clamped);
   * only a narrowing request is honoured.
   */
  async createChildRun(
    childCredentialToken: string | undefined,
    request: Omit<RunRequest, "callerGrant" | "parentRunId" | "childCredentialDigest">,
    projectPolicy: Grant | string,
  ): Promise<RunResult> {
    const cred = this.credentials.verifyChildCredential(childCredentialToken);
    if (!cred) {
      throw controlError(
        "no-child-credential",
        "the child-creation request carries no valid child credential; it is rejected " +
          "(a credential-less worker is never a fresh initial caller)",
        "present the parent-bound child credential injected into the worker environment",
      );
    }
    this.assertChildDepth(cred);
    const requested = request.requestedGrant ?? cred.ceiling;
    if (raisesAbove(requested, cred.ceiling)) {
      throw controlError(
        "ceiling-raise-rejected",
        "the child request would raise the grant above the parent ceiling; it is rejected " +
          "fail-closed, not clamped",
        "request a grant at or below the parent ceiling",
      );
    }
    return this.run(
      {
        ...request,
        callerGrant: cred.ceiling,
        requestedGrant: requested,
        parentRunId: cred.parentRunId,
        childCredentialDigest: cred.digest,
        // The child runs AT the credential's depth, so ITS child credential is one
        // deeper and the authenticated route cannot reset the nesting depth (F22).
        nestingDepth: cred.depth,
      },
      projectPolicy,
    );
  }

  /** The credential registry (for the MCP handlers to share authority checks). */
  credentialRegistry(): CredentialRegistry {
    return this.credentials;
  }

  /**
   * The parent-bound child credential the supervisor minted at dispatch and
   * injected into the worker environment for this run (the value a worker presents
   * at the child-creation endpoint). Not derivable from the run id.
   */
  childCredentialOf(runId: string): ChildCredential | undefined {
    return this.childCredentialsByRun.get(runId);
  }

  /**
   * Verify a run capability, falling back to the digest persisted in durable state
   * so a fresh supervisor instance (a later process) can authenticate a resume or
   * status over the same-user control channel.
   */
  verifyRunCapability(runId: string, token: string | undefined): boolean {
    if (!token) return false;
    if (this.credentials.verifyRunCapability(runId, token)) return true;
    const digest = readJsonIfPresent<{ digest: string }>(this.capabilityPath(runId))?.digest;
    if (!digest) return false;
    return digestsEqual(digest, digestToken(token));
  }

  /** The persisted owner token for a run (same-user control channel retrieval). */
  ownerToken(runId: string): string | undefined {
    return readJsonIfPresent<{ token: string }>(this.ownerTokenPath(runId))?.token;
  }

  private writeReport(
    state: RunState,
    info: { status: RunStatus; precedence: Record<string, ResolvedModelEffort>; meta: unknown },
  ): void {
    const report: DurableReport = {
      runId: state.runId,
      status: info.status,
      entrypoint: state.entrypoint,
      driverId: state.defaultDriver.id,
      resolvedGrant: state.resolvedGrant,
      meta: info.meta,
      precedence: info.precedence,
      worktree: state.worktree,
      blockedOps: [...state.observed.blockedOps],
    };
    writeDurableJson(path.join(state.dir, "report.json"), report);
  }

  private async cleanupWorktree(state: RunState): Promise<void> {
    // Remove the worktree only when it is verified clean (never force-remove dirty).
    if (existsSync(state.worktree.path)) await this.worktrees.remove(this.repoDir(), state.worktree.path);
  }

  /** The bound worktree for a run (for tests / the worktree lane). */
  worktreeOf(runId: string): WorktreeBinding | undefined {
    return this.runs.get(runId)?.worktree;
  }

  /** The execution boundary for a run (for the boundary lane). */
  boundaryOf(runId: string): WorkerExecutionBoundary | undefined {
    return this.runs.get(runId)?.boundary;
  }

  /** The two established boundary probe receipts for a run (restricted-dispatch evidence). */
  boundaryReceiptsOf(runId: string): { executorReceipt: ProbeReceipt; egressReceipt: ProbeReceipt } | undefined {
    return this.runs.get(runId)?.boundaryReceipts;
  }
}

/** The durable report persisted per run (rendered into status after process death). */
interface DurableReport {
  readonly runId: string;
  readonly status: RunStatus;
  readonly entrypoint: string;
  readonly driverId: string;
  readonly resolvedGrant: Grant;
  readonly meta: unknown;
  readonly precedence: Record<string, ResolvedModelEffort>;
  readonly worktree: WorktreeBinding;
  readonly blockedOps?: string[];
}

/** Monotonic millisecond clock (host-side; sandbox clocks are banned). */
function now(): number {
  return Number(process.hrtime.bigint() / 1000n) / 1000;
}

/** The CPU count, guarded for environments that do not report one. */
function navigatorCpus(): number {
  try {
    return os.cpus().length || 4;
  } catch {
    return 4;
  }
}

/**
 * Releases replayed cached results in RECORDED settlement order. Each cached call
 * awaits its turn; the gate advances through the recorded order as each requested
 * call is released, so a parallel workflow whose result depends on which call
 * settled first resolves identically on replay. A call not in the recorded order
 * (e.g. a reconciled op appended at the end) is released as soon as it is reached.
 */
class ReplayGate {
  private readonly order: string[];
  private index = 0;
  private diverged = false;
  private scheduled = false;
  private readonly waiters = new Map<string, () => void>();

  constructor(order: string[]) {
    this.order = order;
  }

  release(callIdentity: string): Promise<void> {
    if (!this.order.includes(callIdentity)) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.waiters.set(callIdentity, resolve);
      this.schedule();
    });
  }

  /** No further cached calls will register; drain what has registered, in order. */
  diverge(): void {
    this.diverged = true;
    this.schedule();
  }

  // Drain is deferred to a microtask so every call that registers synchronously
  // (e.g. a parallel burst) has registered before any is released, and so the
  // call that triggers the drain does not get its continuation scheduled last.
  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.drain();
    });
  }

  private drain(): void {
    while (this.index < this.order.length) {
      const next = this.order[this.index]!;
      const waiter = this.waiters.get(next);
      if (waiter) {
        this.index += 1;
        this.waiters.delete(next);
        waiter();
        continue;
      }
      // An as-yet-unregistered slot: once divergence is known it will never
      // register (it went live), so skip it; otherwise wait for it in order.
      if (this.diverged) {
        this.index += 1;
        continue;
      }
      break;
    }
  }
}
