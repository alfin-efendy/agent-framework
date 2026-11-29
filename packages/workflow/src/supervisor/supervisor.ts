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

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  writeSync,
  fsyncSync,
} from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { createHash } from "node:crypto";
import { makeErrorEnvelope } from "@afw/mcp-kit";
import type { ErrorEnvelope, JournalRecord } from "@afw/schemas";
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
  type Profile,
  type ResolvedModelEffort,
} from "./precedence.ts";
import { WorktreeManager, type GitRunner } from "../worktree.ts";
import { renderProgressCard, type ProgressCard, type ProgressAction } from "../progress.ts";
import {
  TestDoubleBoundary,
  type ProbeReceipt,
  type WorkerExecutionBoundary,
} from "../execution-boundary.ts";
import { TransportBoundaryError } from "../transports.ts";
import type {
  AgentDriver,
  CheckerReceipt,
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
  /** A fault injected around a side-effecting op's receipt persistence (B2 tests). */
  readonly faultOnEffect?: { callIdentity: string; when: "before-receipt" | "after-receipt" };
  /** For a child run: the parent run id and child-credential digest. */
  readonly parentRunId?: string;
  /** For a child run: the child-credential digest recorded in run-open. */
  readonly childCredentialDigest?: string;
  /** An explicit run id (defaults to a generated, collision-safe one). */
  readonly runId?: string;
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
interface PersistedOpReceipt {
  readonly opId: string;
  readonly callIdentity: string;
  readonly branch: string;
  readonly commit: string;
  readonly checkerReceipt: CheckerReceipt;
  readonly backendHandle: string;
  readonly value: unknown;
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
  readonly activeOps: Map<string, { driverId: string; model: string; effort: string }>;
  lastResolved?: { driverId: string; model: string; effort: string };
  blockedOps: string[];
}

interface RunState {
  readonly runId: string;
  readonly capability: RunCapability;
  readonly resolvedGrant: Grant;
  readonly journal: Journal;
  readonly defaultDriver: AgentDriver;
  readonly dir: string;
  readonly entrypoint: string;
  readonly boundary: WorkerExecutionBoundary;
  readonly boundaryReceipts: { executorReceipt: ProbeReceipt; egressReceipt: ProbeReceipt };
  readonly worktree: WorktreeBinding;
  readonly observed: ObservedState;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Validate, write and fsync a small JSON file (durable persistence). */
function writeDurableJson(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const fd = openSync(filePath, "w");
  try {
    writeSync(fd, JSON.stringify(value));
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

  constructor(opts: SupervisorOptions) {
    this.opts = opts;
    this.worktrees = new WorktreeManager(opts.gitRunner);
    mkdirSync(path.join(opts.workRoot, "runs"), { recursive: true });
    mkdirSync(path.join(opts.workRoot, "worktrees"), { recursive: true });
  }

  private repoDir(): string {
    return this.opts.repoDir ?? this.opts.workRoot;
  }

  private brokerEndpoint(): string {
    return this.opts.brokerEndpoint ?? "127.0.0.1:52001";
  }

  private makeBoundary(grant: Grant, worktreePath: string): WorkerExecutionBoundary {
    if (this.opts.boundaryFactory) return this.opts.boundaryFactory(grant, worktreePath);
    return new TestDoubleBoundary({
      grant,
      worktreePath,
      brokerEndpoint: this.brokerEndpoint(),
      workerAccount: "afw-worker",
      jobObject: `afw-job-${path.basename(worktreePath)}`,
    });
  }

  /** Allocate a collision-safe run id by scanning durable state and claiming a dir. */
  private allocateRunDir(): { runId: string; dir: string } {
    const runsRoot = path.join(this.opts.workRoot, "runs");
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
      const dir = path.join(runsRoot, runId);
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
    return path.join(this.opts.workRoot, "runs", runId, "capability.json");
  }
  private ownerTokenPath(runId: string): string {
    return path.join(this.opts.workRoot, "runs", runId, "control", "owner.token");
  }
  private requestPath(runId: string): string {
    return path.join(this.opts.workRoot, "runs", runId, "request.json");
  }
  private receiptPath(runId: string, opId: string): string {
    return path.join(this.opts.workRoot, "runs", runId, "receipts", `${opId}.json`);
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
    let runId: string;
    let dir: string;
    if (request.runId) {
      runId = request.runId;
      dir = path.join(this.opts.workRoot, "runs", runId);
      mkdirSync(dir, { recursive: true });
    } else {
      ({ runId, dir } = this.allocateRunDir());
    }
    const journalPath = path.join(dir, "journal.jsonl");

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
    // instance verifies against survives process death).
    const capability = this.capabilityFor(runId, replay !== undefined);
    this.credentials.registerRunCapability(capability);

    // Cut (or reopen) the bound worktree. A true resume reopens the recorded
    // binding — it never cuts a new branch; a fresh run cuts from the trusted base.
    const worktree = await this.resolveWorktree(runId, replay);
    const boundary = this.makeBoundary(resolvedGrant, worktree.path);

    // Establish the execution boundary BEFORE any dispatch: a restricted worker is
    // launched only through the account / Job Object / ACL / egress boundary, and
    // the two probe receipts must be present. If it cannot be established the run
    // is refused fail-closed (typed error, zero dispatch). The real-OS enforcement
    // is proven on the Windows runner (T11); here the double proves the contract.
    const establishment = boundary.establish();
    if (!establishment.established) {
      throw controlError(
        "execution-boundary-unavailable",
        `the worker execution boundary could not be established: ${establishment.reason}; ` +
          "the run is refused rather than launched unconfined",
        "run on a host where the restricted Windows Job Object boundary can be established (T11)",
      );
    }
    const boundaryReceipts = {
      executorReceipt: establishment.executorReceipt,
      egressReceipt: establishment.egressReceipt,
    };

    const journal = new Journal(journalPath);
    if (!replay) {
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

    const observed: ObservedState = {
      phase: "running",
      startedAt: now(),
      activeOps: new Map(),
      blockedOps: [],
    };

    // Mint the parent-bound child credential at dispatch time and inject it into
    // the worker environment only (never into the script). A worker that starts a
    // child run presents it at the child-creation endpoint (section 9.4).
    const childCredential = mintChildCredential(runId, resolvedGrant);
    this.credentials.registerChildCredential(childCredential);
    this.childCredentialsByRun.set(runId, childCredential);
    const workerEnv = {
      AFW_CHILD_CREDENTIAL: childCredential.token,
      AFW_PARENT_RUN_ID: runId,
    };

    const state: RunState = {
      runId,
      capability,
      resolvedGrant,
      journal,
      defaultDriver,
      dir,
      entrypoint: request.scriptId,
      boundary,
      boundaryReceipts,
      worktree,
      observed,
    };
    this.runs.set(runId, state);

    // Build the replay cache from the recorded journal, reconciling pending ops.
    const cache = new Map<string, CachedSettle>();
    const recordedSettlementOrder: string[] = [];
    const blockedOps: string[] = [];
    let settlementCounter = 0;
    if (replay) {
      const outcome = this.loadReplay(runId, journal, replay, cache, recordedSettlementOrder);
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
    const semaphore = new Semaphore(this.cap());
    const replayGate = new ReplayGate(recordedSettlementOrder);
    let faulted: InjectedFault | undefined;
    // A restricted dispatch refused for want of a verified OS confinement: the run
    // is rejected fail-closed (typed envelope) after the sandbox unwinds, so the
    // refusal surfaces as a hard refusal rather than a soft failed-run result.
    let boundaryRefusal: ControlError | undefined;
    let diverged = !replay; // a fresh run is always "live"

    const host: SandboxHost = {
      dispatch: async (call: AgentCall): Promise<AgentReply> => {
        const callIdentity = `call-${call.callIndex}`;
        const opId = `${runId}-${callIdentity}`;

        // Resolve the driver PER call: an explicit `driver`, else a named
        // `profile`'s driver, else the run default. One run can therefore drive
        // the native and ACP legs of a gate-shaped workflow.
        const callProfileName =
          typeof call.opts["profile"] === "string" ? (call.opts["profile"] as string) : undefined;
        const callProfile = callProfileName ? request.profiles?.[callProfileName] : undefined;
        const driverId =
          (typeof call.opts["driver"] === "string" ? (call.opts["driver"] as string) : undefined) ??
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
        // ONLY when it EXPLICITLY declares an in-process launch; a real OS worker
        // launch (`os-process`) — AND any explicit launch value that is not
        // `in-process` (an unrecognised kind is never silently exempted) — may
        // dispatch ONLY when the run's boundary is a verified OS confinement
        // (`os-enforced`). Against the in-process test double (or any boundary that
        // is not os-enforced) the restricted dispatch is refused fail-closed here —
        // BEFORE the dispatch is journaled or the driver is called — so zero workers
        // are launched unconfined by any public route (spec section 9.6, review T11
        // finding B1). An OMITTED launch keeps the in-process default for the trusted
        // in-process drivers that omit it; an omitted REAL launcher that still
        // reaches a real launcher is refused there (the launcher fails closed), so it
        // cannot run unconfined either.
        const launchKind = driver.launch ?? "in-process";
        if (launchKind !== "in-process" && state.boundary.confinement !== "os-enforced") {
          const refusal = controlError(
            "execution-boundary-unavailable",
            `driver "${driver.id}" declares a real OS worker launch (launch: ${launchKind}) for ` +
              `${callIdentity}, but the run's execution boundary is not a verified OS confinement ` +
              `(confinement: ${state.boundary.confinement}); the restricted dispatch is refused ` +
              "rather than launched unconfined",
            "run on a host where the restricted Windows Job Object boundary is provisioned (T11), " +
              "or inject a verified OS-confined boundary; the test double is for in-process drivers only",
          );
          // Record the refusal so the run rejects fail-closed after the sandbox
          // unwinds, and throw now — BEFORE any journal write, semaphore acquire or
          // driver call — so zero workers are launched for this call.
          boundaryRefusal = refusal;
          throw refusal;
        }

        const resolved = resolveModelEffort({
          explicit: {
            ...(typeof call.opts["model"] === "string" ? { model: call.opts["model"] as string } : {}),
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

        // Live dispatch under the concurrency cap.
        const queuedAt = now();
        const release = await semaphore.acquire();
        const startedAt = now();
        timings.push({ opId, queuedAt, startedAt });
        observed.activeOps.set(opId, { driverId: driver.id, model: resolved.model.value, effort: resolved.effort.value });
        observed.lastResolved = { driverId: driver.id, model: resolved.model.value, effort: resolved.effort.value };
        try {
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
            worktree,
            interaction: request.interaction ?? "autonomous",
            timeoutMs: 60_000,
            attachments: [],
            options: call.opts,
            workerEnv,
            // The verified confinement descriptor travels to the real launcher ONLY
            // when the boundary is a verified OS confinement (the os-process gate
            // above has already refused a real launch against any other boundary).
            ...(state.boundary.confinement === "os-enforced"
              ? { confinement: state.boundary.spawnParameters() }
              : {}),
          };
          const settlement = await driver.dispatch(req);
          const reply = this.settle(state, settlement, schema, settlementCounter++, settlementOrder, {
            request,
            callIdentity,
          });
          return reply;
        } catch (err) {
          if (err instanceof InjectedFault) {
            faulted = err;
            throw err;
          }
          if (err instanceof TransportBoundaryError) {
            // A launcher-side refusal: the real launcher would not (or could not)
            // confine this worker, so it refused to spawn. Preserve it through the
            // SAME run-level fail-closed rejection path as a supervisor boundary
            // refusal (below), so a refused spawn can never be swallowed — e.g. by
            // the sandbox turning the dispatch error into a guest rejection the
            // workflow catches — into a reported completion (non-blocking: launcher
            // refusal through the run-level rejection path).
            boundaryRefusal = controlError(
              "execution-boundary-unavailable",
              `the launcher refused to spawn a restricted worker for ${callIdentity}: ` +
                err.envelope.message,
              err.envelope.remediation ??
                "run on a host where the restricted Windows Job Object boundary is provisioned (T11)",
            );
            throw err;
          }
          throw err;
        } finally {
          observed.activeOps.delete(opId);
          release();
        }
      },
    };

    let sandboxResult;
    try {
      sandboxResult = await runSandbox(request.script, request.args, host);
    } catch (err) {
      if (boundaryRefusal) this.failClosedRefusal(state, precedence, boundaryRefusal);
      if (err instanceof InjectedFault || faulted) {
        return this.interrupted(state, precedence, settlementOrder, timings);
      }
      throw err;
    }
    // A restricted dispatch refused for want of a verified OS confinement rejects
    // the run fail-closed (zero workers launched, terminal state + worktree cleaned),
    // never a soft failed-run result and never retained "running" state.
    if (boundaryRefusal) this.failClosedRefusal(state, precedence, boundaryRefusal);
    if (faulted) {
      return this.interrupted(state, precedence, settlementOrder, timings);
    }

    const meta = sandboxResult.meta;
    const status: RunStatus = sandboxResult.failed ? "failed" : "completed";
    observed.phase = status;
    observed.endedAt = now();
    this.writeReport(state, { status, precedence, meta });
    this.cleanupWorktree(state);

    return {
      runId,
      status,
      capabilityToken: capability.token,
      ...(sandboxResult.failed ? {} : { value: sandboxResult.value }),
      meta,
      ...(sandboxResult.failed ? { error: sandboxResult.error } : {}),
      precedence,
      settlementOrder,
      timings,
      blockedOps: [],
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

  /** Reopen the recorded worktree binding on a true resume; else cut a fresh one. */
  private async resolveWorktree(
    runId: string,
    replay?: { records: JournalRecord[] },
  ): Promise<WorktreeBinding> {
    const existing = this.runs.get(runId);
    if (replay && existing) {
      // A true resume REOPENS the recorded binding — it never cuts a new branch.
      const recorded = this.recordedBinding(replay.records);
      if (recorded) return recorded;
    }
    const created = await this.worktrees.create({
      runId,
      task: "main",
      repoDir: this.repoDir(),
      worktreesRoot: path.join(this.opts.workRoot, "worktrees"),
      owner: runId,
    });
    return created.binding;
  }

  /** The worktree binding recorded in the first dispatch record, if any. */
  private recordedBinding(records: JournalRecord[]): WorktreeBinding | undefined {
    for (const rec of records) {
      if (rec.kind === "dispatch" && rec.worktree) {
        return {
          path: rec.worktree.path,
          baseCommit: rec.worktree.baseCommit,
          owner: rec.worktree.owner,
        };
      }
    }
    return undefined;
  }

  /**
   * Fail a refused run CLOSED: finalize its terminal state, persist the report and
   * clean the worktree BEFORE rethrowing the typed refusal — so a later status call
   * never renders retained "running" state and the refused run leaves no worktree
   * behind (review T11 non-blocking: finalize + clean-worktree a refused run).
   */
  private failClosedRefusal(
    state: RunState,
    precedence: Record<string, ResolvedModelEffort>,
    refusal: ControlError,
  ): never {
    state.observed.phase = "failed";
    state.observed.endedAt = now();
    this.writeReport(state, { status: "failed", precedence, meta: undefined });
    this.cleanupWorktree(state);
    throw refusal;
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

  /** Validate, journal and translate a settlement into a sandbox reply. */
  private settle(
    state: RunState,
    settlement: Settlement,
    schema: Record<string, unknown> | boolean | undefined,
    settlementOrder: number,
    orderLog: string[],
    ctx: { request: RunRequest; callIdentity: string },
  ): AgentReply {
    orderLog.push(settlement.opId);

    if (settlement.outcome === "value") {
      let value: unknown = settlement.value ?? null;
      // A boolean `false` schema is a real schema (admits no value); presence is
      // tested with `!== undefined`, so `false` never silently disables validation.
      if (schema !== undefined) {
        const validation = validateAgainstAuthorSchema(schema, value);
        if (!validation.ok) {
          const failure = makeErrorEnvelope({
            code: "result-invalid",
            message: `the structured result failed host validation: ${validation.error}`,
            remediation: "a step may settle as needs-input rather than guess",
            retriable: true,
          });
          this.writeSettleFailure(state, settlement, failure, settlementOrder);
          return { ok: false };
        }
        value = validation.value;
      }

      // Side-effecting op: verify the commit, then make the operation-bound receipt
      // and backend handle durable (fsync) BEFORE acknowledging the worker, so a
      // crash-after-effect resume reconciles from the on-disk receipt with no
      // re-dispatch. The fault can be injected on EITHER side of that persistence.
      if (settlement.sideEffect === "written") {
        this.persistEffectReceipt(state, settlement, value, ctx);
      }

      const record: JournalRecord = {
        kind: "settle",
        opId: settlement.opId,
        value: value as never,
        usage: settlement.usage,
        sideEffect: settlement.sideEffect,
        outputSource: settlement.outputSource,
        settlementOrder,
        ...(settlement.nativeSessionId ? { nativeSessionId: settlement.nativeSessionId } : {}),
        ...(settlement.branch ? { branch: settlement.branch } : {}),
        ...(settlement.commit ? { commit: settlement.commit } : {}),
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
    this.writeSettleFailure(state, settlement, failure, settlementOrder);
    return { ok: false };
  }

  /**
   * Verify a committed effect and fsync its operation-bound receipt + backend
   * handle before acknowledgement. Honours a B2 fault on either side of the fsync.
   */
  private persistEffectReceipt(
    state: RunState,
    settlement: Settlement,
    value: unknown,
    ctx: { request: RunRequest; callIdentity: string },
  ): void {
    // Verify the effect: a `written` settlement must carry the branch, commit, the
    // worktree checker receipt and a durable backend handle — the evidence the
    // supervisor observed. Missing evidence is not acknowledged.
    if (
      !settlement.branch ||
      !settlement.commit ||
      !settlement.checkerReceipt ||
      !settlement.backendHandle
    ) {
      throw controlError(
        "effect-unverified",
        `the side-effecting op ${settlement.opId} did not carry the branch/commit/checker-receipt/` +
          "backend-handle evidence the supervisor must verify before acknowledgement",
        "have the worker commit the effect and return its checker receipt and backend handle",
      );
    }

    const fault = ctx.request.faultOnEffect;
    const faultHere = fault && fault.callIdentity === ctx.callIdentity;
    if (faultHere && fault!.when === "before-receipt") {
      // Crash BEFORE the receipt is durable: nothing on disk, the op is left
      // blocked on resume (never re-dispatched, which could double the effect).
      throw new InjectedFault(`injected fault before receipt persistence for ${settlement.opId}`);
    }

    const receipt: PersistedOpReceipt = {
      opId: settlement.opId,
      callIdentity: ctx.callIdentity,
      branch: settlement.branch,
      commit: settlement.commit,
      checkerReceipt: settlement.checkerReceipt,
      backendHandle: settlement.backendHandle,
      value,
    };
    writeDurableJson(this.receiptPath(state.runId, settlement.opId), receipt);

    if (faultHere && fault!.when === "after-receipt") {
      // Crash AFTER the receipt fsync but before the settle flush: on resume the
      // receipt is on disk and the op reconciles as done with no re-dispatch.
      throw new InjectedFault(`injected fault after receipt persistence for ${settlement.opId}`);
    }
  }

  private writeSettleFailure(
    state: RunState,
    settlement: Settlement,
    failure: ErrorEnvelope,
    settlementOrder: number,
  ): void {
    // Preserve denial evidence (G-C): a denied (or pending) side-effect status is
    // a real recorded outcome, never flattened to `none`. A `written` failure
    // keeps branch/commit only when both are present (schema contract).
    const sideEffect =
      settlement.sideEffect === "denied" || settlement.sideEffect === "pending"
        ? settlement.sideEffect
        : settlement.sideEffect === "written" && settlement.branch && settlement.commit
          ? "written"
          : "none";
    const record: JournalRecord = {
      kind: "settle",
      opId: settlement.opId,
      failure,
      usage: settlement.usage,
      sideEffect,
      outputSource: settlement.outputSource,
      settlementOrder,
      ...(sideEffect === "written" && settlement.branch ? { branch: settlement.branch } : {}),
      ...(sideEffect === "written" && settlement.commit ? { commit: settlement.commit } : {}),
      ...(settlement.resultToolReceipt ? { resultToolReceipt: settlement.resultToolReceipt } : {}),
    } as JournalRecord;
    state.journal.appendSync(record);
  }

  /** Load a recorded journal into the replay cache; reconcile any pending op from disk. */
  private loadReplay(
    runId: string,
    journal: Journal,
    replay: { records: JournalRecord[] },
    cache: Map<string, CachedSettle>,
    recordedSettlementOrder: string[],
  ): { settlementCounter: number; blockedOps: string[] } {
    const dispatches = new Map<string, { callIdentity: string; inputsHash: string }>();
    const settled = new Set<string>();
    const settleEntries: { opId: string; callIdentity: string; order: number }[] = [];
    let settlementCounter = 0;
    const blockedOps: string[] = [];

    for (const rec of replay.records) {
      if (rec.kind === "dispatch") {
        const inputsHash = sha256(
          JSON.stringify({
            prompt: rec.prompt,
            model: rec.model,
            effort: rec.effort,
            schema:
              rec.options && typeof rec.options === "object" && "schema" in rec.options
                ? (rec.options as Record<string, unknown>)["schema"]
                : null,
            options: rec.options,
            driver: rec.driver,
            driverVersion: rec.driverVersion,
            worktreeBase: rec.worktree?.baseCommit,
          }),
        );
        dispatches.set(rec.opId, { callIdentity: rec.callIdentity, inputsHash });
      } else if (rec.kind === "settle") {
        settled.add(rec.opId);
        settlementCounter = Math.max(settlementCounter, rec.settlementOrder + 1);
        const dispatch = dispatches.get(rec.opId);
        if (dispatch) {
          cache.set(dispatch.callIdentity, {
            outcome: rec.failure ? "failure" : "value",
            value: rec.failure ? undefined : (rec.value as unknown),
            inputsHash: dispatch.inputsHash,
          });
          settleEntries.push({ opId: rec.opId, callIdentity: dispatch.callIdentity, order: rec.settlementOrder });
        }
      } else if (rec.kind === "reconcile") {
        if (rec.resolution === "done") settled.add(rec.opId);
      }
    }

    // Release cached results in recorded settlement order (B6).
    settleEntries.sort((a, b) => a.order - b.order);
    for (const entry of settleEntries) recordedSettlementOrder.push(entry.callIdentity);

    // Reconcile any dispatched-but-unsettled op from its DURABLE ON-DISK receipt.
    for (const [opId, dispatch] of dispatches) {
      if (settled.has(opId)) continue;
      const receipt = readJsonIfPresent<PersistedOpReceipt>(this.receiptPath(runId, opId));
      if (receipt) {
        const reconcileRecord: JournalRecord = {
          kind: "reconcile",
          opId,
          resolution: "done",
          receipt: {
            branch: receipt.branch,
            commit: receipt.commit,
            checkerReceipt: receipt.checkerReceipt,
          },
          backendHandle: receipt.backendHandle,
        } as JournalRecord;
        journal.appendSync(reconcileRecord);
        cache.set(dispatch.callIdentity, {
          outcome: "value",
          value: receipt.value ?? null,
          inputsHash: dispatch.inputsHash,
        });
        recordedSettlementOrder.push(dispatch.callIdentity);
      } else {
        const reconcileRecord: JournalRecord = {
          kind: "reconcile",
          opId,
          resolution: "blocked",
          reason:
            "the durable operation-bound receipt is insufficient; the op is left " +
            "blocked for explicit resolution rather than re-dispatched",
        } as JournalRecord;
        journal.appendSync(reconcileRecord);
        blockedOps.push(opId);
      }
    }
    return { settlementCounter, blockedOps };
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
    const dir = path.join(this.opts.workRoot, "runs", runId);
    const persisted = readJsonIfPresent<PersistedRequest>(this.requestPath(runId));
    if (!persisted) {
      throw controlError(
        "unknown-run",
        `run ${runId} has no durable request state to resume from`,
        "resume a run started on this work root",
      );
    }
    const lockPath = path.join(dir, "run.lock");
    const lockFd = this.acquireRunLock(runId, lockPath);
    try {
      const journalPath = path.join(dir, "journal.jsonl");
      const records = new Journal(journalPath).readAll();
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
      return await this.run(request, projectPolicy, { records });
    } finally {
      closeSync(lockFd);
      rmSync(lockPath, { force: true });
    }
  }

  /**
   * Acquire the run lock exclusively. A lock held by a DEAD process is reclaimed
   * (lock ownership recoverable after process death); two live racers still
   * resolve to exactly one owner.
   */
  private acquireRunLock(runId: string, lockPath: string): number {
    const tryOpen = (): number | undefined => {
      try {
        const fd = openSync(lockPath, "wx");
        writeSync(fd, JSON.stringify({ runId, pid: process.pid, at: Date.now() }));
        fsyncSync(fd);
        return fd;
      } catch {
        return undefined;
      }
    };
    const first = tryOpen();
    if (first !== undefined) return first;
    // Someone holds it. If the holder is dead, reclaim the stale lock once.
    const holder = readJsonIfPresent<{ pid: number }>(lockPath);
    if (holder && typeof holder.pid === "number" && !isProcessAlive(holder.pid)) {
      try {
        rmSync(lockPath, { force: true });
      } catch {
        /* lost the race to reclaim */
      }
      const second = tryOpen();
      if (second !== undefined) return second;
    }
    throw controlError(
      "run-locked",
      `run ${runId} is already owned by another live resumer; a second resume cannot recover it`,
      "wait for the current owner to finish, then read the result",
    );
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
    const report = readJsonIfPresent<DurableReport>(path.join(this.opts.workRoot, "runs", runId, "report.json"));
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
    return renderProgressCard({
      runId: state.runId,
      entrypoint: state.entrypoint,
      tasks,
      stagesRemaining: 0,
      budget: null,
      worktrees: [state.worktree.path],
      blockedCount: o.blockedOps.length,
    });
  }

  /**
   * Stop a run (best-effort cancel), authenticated by the run capability, and
   * report the cancellation outcome actually received. A terminal run has nothing
   * running to cancel, so `stopped` is false — never an invented `true`.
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
    if (state.observed.phase !== "running" || state.observed.activeOps.size === 0) {
      // Nothing is actively running; report truthfully rather than claiming a stop.
      return { stopped: false };
    }
    let stopped = false;
    for (const opId of state.observed.activeOps.keys()) {
      const result = await state.defaultDriver.cancel(opId);
      if (result.cancelled !== "unknown") stopped = true;
    }
    return { stopped };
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
    const cred = mintChildCredential(parentRunId, parent.resolvedGrant);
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
    writeFileSync(path.join(state.dir, "report.json"), JSON.stringify(report, null, 2));
  }

  private cleanupWorktree(state: RunState): void {
    // Remove the worktree only when it is verified clean (never force-remove dirty).
    void this.worktrees.remove(this.repoDir(), state.worktree.path).catch(() => undefined);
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

/** Whether a process id is alive (for stale-lock recovery). */
function isProcessAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // ESRCH: no such process (dead). EPERM: exists but not ours (alive).
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The CPU count, guarded for environments that do not report one. */
function navigatorCpus(): number {
  try {
    return os.cpus().length || 4;
  } catch {
    return 4;
  }
}

/** A simple counting semaphore enforcing the concurrency cap. */
class Semaphore {
  private available: number;
  private readonly waiters: (() => void)[] = [];

  constructor(capacity: number) {
    this.available = Math.max(1, capacity);
  }

  async acquire(): Promise<() => void> {
    if (this.available > 0) {
      this.available -= 1;
      return () => this.release();
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    this.available -= 1;
    return () => this.release();
  }

  private release(): void {
    this.available += 1;
    const next = this.waiters.shift();
    if (next) next();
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
