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
import { CONFINEMENT_UNIMPLEMENTED_REASON } from "../capability.ts";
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
  /** TEST-ONLY: invoked once at the hold point (before blocking) under faultHoldAtSettleFlush. */
  readonly onFaultHold?: () => void;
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
  /**
   * The worktree-relative committed-artifact path, when the worker named it, so the
   * resume verifier can independently re-derive the artifact digest from the committed
   * bytes (review runtime-r3 #3). This is free-form durable state (not a schema-bound
   * journal record), so it is absent for a worker that supplied no artifact path.
   */
  readonly artifactPath?: string;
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
  /** Redact every run secret from a diagnostic before it is journaled or returned. */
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

/** Strip a `sha-256:` / `sha256:` algorithm prefix from a digest (case-insensitive). */
function normalizeDigest(digest: string): string {
  return digest.replace(/^sha-?256:/i, "").trim().toLowerCase();
}

/** The effect evidence a receipt (or a fresh settlement) carries, for verification. */
interface EffectEvidence {
  readonly opId: string;
  readonly callIdentity: string;
  readonly branch?: string;
  readonly commit?: string;
  readonly backendHandle?: string;
  readonly checkerReceipt?: CheckerReceipt;
  readonly artifactPath?: string;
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
      this.failClosedSetup({
        dir,
        runId,
        entrypoint: request.scriptId,
        driverId: defaultDriver.id,
        resolvedGrant,
        worktree,
        refusal,
      });
    }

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
    // The run's secrets, redacted from every diagnostic/log the run surfaces: the run
    // capability token, the parent-bound child-credential token, and the scoped
    // worker-env values (which carry that credential). No capability token may leak
    // into a workflow diagnostic or into a value the workflow catches and logs.
    const runSecrets = [capability.token, childCredential.token, ...Object.values(workerEnv)];
    const redact = (text: string): string => redactSecrets(text, runSecrets);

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
      redact,
    };
    this.runs.set(runId, state);

    // Build the replay cache from the recorded journal, reconciling pending ops.
    const cache = new Map<string, CachedSettle>();
    const recordedSettlementOrder: string[] = [];
    const blockedOps: string[] = [];
    let settlementCounter = 0;
    if (replay) {
      const outcome = await this.loadReplay(
        runId,
        journal,
        replay,
        cache,
        recordedSettlementOrder,
        worktree.path,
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
    const semaphore = new Semaphore(this.cap());
    const replayGate = new ReplayGate(recordedSettlementOrder);
    let faulted: InjectedFault | undefined;
    // A restricted dispatch refused for want of a verified OS confinement: the run
    // is rejected fail-closed (typed envelope) after the sandbox unwinds, so the
    // refusal surfaces as a hard refusal rather than a soft failed-run result.
    let boundaryRefusal: ControlError | undefined;
    let diverged = !replay; // a fresh run is always "live"

    const host: SandboxHost = {
      redactDiagnostic: redact,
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
            `driver "${driver.id}" requires a real (non-in-process) worker launch (launch: ${declared}) ` +
              `for ${callIdentity}, but ${CONFINEMENT_UNIMPLEMENTED_REASON}; the restricted dispatch is ` +
              "refused rather than launched unconfined. In Phase 0 NO boundary may admit a real worker — " +
              "not even one that claims to be os-enforced — because real OS confinement is unimplemented, " +
              'so only a driver that EXPLICITLY declares `launch: "in-process"` dispatches',
            'declare launch:"in-process" for a genuine in-process driver, or wait for the Windows Job ' +
              "Object + restricted-account launcher that owns process creation (spec section 9.6, task T11)",
          );
          // Record the refusal so the run rejects fail-closed after the sandbox
          // unwinds, and throw now — BEFORE any journal write, semaphore acquire or
          // driver call — so zero workers are launched for this call, regardless of the
          // supplied boundary or applier (review runtime-r3 #1 / finding B1).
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
            // No confinement descriptor travels to any driver in Phase 0: the gate
            // above refuses EVERY non-in-process dispatch before reaching here, and an
            // in-process driver performs no real launch to confine, so a descriptor is
            // never created (nothing is os-enforced — review runtime-r3 #1 / #2). The
            // transport backstop still fail-closes a direct caller with no descriptor.
          };
          const settlement = await driver.dispatch(req);
          const reply = await this.settle(state, settlement, schema, settlementCounter++, settlementOrder, {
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
    const recorded = replay ? this.recordedBinding(replay.records) : undefined;
    // A TRUE resume of THIS run (the recorded binding was cut for THIS run id) REOPENS
    // + VALIDATES the journaled binding INDEPENDENT of the in-memory run map, so a
    // FRESH supervisor process never recreates the branch via `git worktree add -b`
    // (real git refuses an existing branch — review runtime-r3 #9 / acceptance-r3 #3).
    // A re-run replaying ANOTHER run's journal (a different owner) still cuts a fresh
    // worktree with its own branch.
    if (recorded && recorded.owner === runId) {
      await this.worktrees.reopen(recorded);
      return recorded;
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

  /**
   * Fail CLOSED a run whose confinement SETUP raised BEFORE the run state existed
   * (boundary factory / establishment / descriptor creation — review runtime-r3 #2).
   * Writes a FAILED durable report and cleans the bound worktree, then rethrows the
   * typed refusal, so a setup exception leaves no "running" state and no worktree
   * behind, and never reaches the sandbox to become a catchable guest rejection.
   */
  private failClosedSetup(args: {
    dir: string;
    runId: string;
    entrypoint: string;
    driverId: string;
    resolvedGrant: Grant;
    worktree: WorktreeBinding;
    refusal: ControlError;
  }): never {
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
    try {
      writeFileSync(path.join(args.dir, "report.json"), JSON.stringify(report, null, 2));
    } catch {
      /* best-effort: the refusal is thrown regardless */
    }
    void this.worktrees.remove(this.repoDir(), args.worktree.path).catch(() => undefined);
    throw args.refusal;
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
  private async settle(
    state: RunState,
    settlement: Settlement,
    schema: Record<string, unknown> | boolean | undefined,
    settlementOrder: number,
    orderLog: string[],
    ctx: { request: RunRequest; callIdentity: string },
  ): Promise<AgentReply> {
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

      // Side-effecting op: verify the commit BINDINGS (operation id, assigned branch,
      // the Git commit object, the committed-artifact digest), then make the
      // operation-bound receipt and backend handle durable (fsync) BEFORE
      // acknowledging the worker, so a crash-after-effect resume reconciles from the
      // on-disk receipt with no re-dispatch. The fault can be injected on EITHER side
      // of that persistence.
      if (settlement.sideEffect === "written") {
        await this.persistEffectReceipt(state, settlement, value, ctx);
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
   * Verify a committed effect's BINDINGS and fsync its operation-bound receipt +
   * backend handle before acknowledgement. Verification is more than field presence:
   * the receipt must carry the committed-artifact checker digest and name a commit
   * that is a REAL Git commit object (confirmed independently through the git runner),
   * so a worker cannot acknowledge an effect bound to no real commit. Honours a fault
   * on either side of the fsync.
   */
  /**
   * The SINGLE effect-receipt verifier, used at BOTH settlement and resume (review
   * runtime-r3 #3 / acceptance-r3 #4). It compares the receipt to the DISPATCHED
   * operation and re-verifies the committed effect through git, so a present-but-
   * MISMATCHED receipt (wrong op id/call identity, an unrelated branch, an absent or
   * unrelated commit, or a digest that does not match the committed bytes) is refused
   * at settlement and BLOCKED at resume — never reconciled from unverified evidence.
   * It binds:
   *   - the operation id + call identity (the receipt is for THIS dispatch);
   *   - the branch/commit/backend-handle/checker-digest presence;
   *   - the commit as a REAL git commit object (`cat-file -t` → `commit`);
   *   - the ASSIGNED branch to the committed commit (`rev-parse <branch>` ===
   *     `rev-parse <commit>`), so an unrelated branch — or an unrelated well-formed
   *     commit the original branch does not point at — is rejected;
   *   - when the worker named the committed artifact, the EXACT committed bytes to the
   *     checker digest (`cat-file -p <commit>:<path>` re-hashed), so a wrong digest is
   *     rejected. Real git verifies the real SHA/branch/bytes; the offline double
   *     stands in for it.
   */
  private async verifyEffectReceipt(
    worktreePath: string,
    evidence: EffectEvidence,
    expected: { opId: string; callIdentity: string },
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (evidence.opId !== expected.opId || evidence.callIdentity !== expected.callIdentity) {
      return {
        ok: false,
        reason:
          `the receipt op id / call identity (${evidence.opId} / ${evidence.callIdentity}) do not ` +
          `match the dispatched operation (${expected.opId} / ${expected.callIdentity})`,
      };
    }
    const digest = evidence.checkerReceipt?.digest;
    if (
      !evidence.branch ||
      !evidence.commit ||
      !evidence.backendHandle ||
      typeof digest !== "string" ||
      digest.length === 0
    ) {
      return {
        ok: false,
        reason:
          "the receipt is missing the branch / commit / backend-handle / committed-artifact-digest " +
          "evidence the supervisor must bind before acknowledgement",
      };
    }
    // The commit must be a REAL git commit object.
    const objectType = await this.opts.gitRunner.run(["cat-file", "-t", evidence.commit], worktreePath);
    if (objectType.code !== 0 || objectType.stdout.trim() !== "commit") {
      return {
        ok: false,
        reason: `the committed object ${evidence.commit} is not a verifiable git commit object`,
      };
    }
    // The ASSIGNED branch must resolve to the committed commit (binds branch -> commit).
    const branchRev = await this.opts.gitRunner.run(["rev-parse", evidence.branch], worktreePath);
    const commitRev = await this.opts.gitRunner.run(["rev-parse", evidence.commit], worktreePath);
    const branchSha = branchRev.stdout.trim();
    const commitSha = commitRev.stdout.trim();
    if (branchRev.code !== 0 || commitRev.code !== 0 || branchSha.length === 0 || branchSha !== commitSha) {
      return {
        ok: false,
        reason:
          `the assigned branch ${evidence.branch} does not point at the committed commit ${evidence.commit}`,
      };
    }
    // When the worker named the committed artifact, re-derive its digest from the EXACT
    // committed bytes and bind it to the checker digest.
    if (evidence.artifactPath) {
      const content = await this.opts.gitRunner.run(
        ["cat-file", "-p", `${evidence.commit}:${evidence.artifactPath}`],
        worktreePath,
      );
      if (content.code !== 0) {
        return {
          ok: false,
          reason: `the committed artifact ${evidence.artifactPath} is not present in commit ${evidence.commit}`,
        };
      }
      const derived = sha256(content.stdout);
      if (normalizeDigest(digest) !== derived) {
        return {
          ok: false,
          reason: "the committed artifact bytes do not match the checker digest",
        };
      }
    }
    return { ok: true };
  }

  private async persistEffectReceipt(
    state: RunState,
    settlement: Settlement,
    value: unknown,
    ctx: { request: RunRequest; callIdentity: string },
  ): Promise<void> {
    // Verify the effect through the SAME verifier the resume path uses: the receipt
    // must bind to this dispatched operation, name a real git commit object, have its
    // assigned branch point at that commit, and (when the artifact is named) match the
    // EXACT committed bytes. A mismatch is refused fail-closed, never acknowledged
    // (review runtime-r3 #3).
    const evidence: EffectEvidence = {
      opId: settlement.opId,
      callIdentity: ctx.callIdentity,
      ...(settlement.branch ? { branch: settlement.branch } : {}),
      ...(settlement.commit ? { commit: settlement.commit } : {}),
      ...(settlement.backendHandle ? { backendHandle: settlement.backendHandle } : {}),
      ...(settlement.checkerReceipt ? { checkerReceipt: settlement.checkerReceipt } : {}),
      ...(settlement.artifactPath ? { artifactPath: settlement.artifactPath } : {}),
    };
    const verified = await this.verifyEffectReceipt(state.worktree.path, evidence, {
      opId: settlement.opId,
      callIdentity: ctx.callIdentity,
    });
    if (!verified.ok) {
      throw controlError(
        "effect-unverified",
        `the side-effecting op ${settlement.opId} could not be verified before acknowledgement: ` +
          verified.reason,
        "have the worker commit the effect on its assigned branch and return the verified checker " +
          "receipt, backend handle and (when it names one) the committed artifact path",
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
      branch: settlement.branch!,
      commit: settlement.commit!,
      checkerReceipt: settlement.checkerReceipt!,
      backendHandle: settlement.backendHandle!,
      value,
      ...(settlement.artifactPath ? { artifactPath: settlement.artifactPath } : {}),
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
    // Redact EVERY run secret from the failure envelope's diagnostic fields before it
    // reaches the durable journal (review runtime-r3 #8): a driver that RETURNS a
    // failure whose message/remediation interpolated the injected child credential (or
    // any run-scoped worker-env value) must not leak it into the journal. The code and
    // retriable flag are stable identifiers, not free-text diagnostics.
    const redactedFailure: ErrorEnvelope = {
      ...failure,
      message: state.redact(failure.message),
      remediation: state.redact(failure.remediation),
    };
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
      failure: redactedFailure,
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
  private async loadReplay(
    runId: string,
    journal: Journal,
    replay: { records: JournalRecord[] },
    cache: Map<string, CachedSettle>,
    recordedSettlementOrder: string[],
    worktreePath: string,
  ): Promise<{ settlementCounter: number; blockedOps: string[] }> {
    const dispatches = new Map<string, { callIdentity: string; inputsHash: string }>();
    const settled = new Set<string>();
    // Ops a PRIOR resume already reconciled AS DONE (a durable `reconcile` record is on
    // disk). A SECOND resume must rebuild their cached value + settlement order from the
    // SAME durable evidence — never re-dispatch them (review runtime-r3 #4 / acceptance
    // -r3 #2).
    const reconciledDone = new Set<string>();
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
        if (rec.resolution === "done") {
          settled.add(rec.opId);
          reconciledDone.add(rec.opId);
        }
      }
    }

    // Release cached results in recorded settlement order (B6).
    settleEntries.sort((a, b) => a.order - b.order);
    for (const entry of settleEntries) recordedSettlementOrder.push(entry.callIdentity);

    // R4: rebuild the validated result, input identity and settlement order for any op a
    // PRIOR resume already reconciled as done, from DURABLE evidence re-checked by the
    // SAME effect-receipt verifier. So a SECOND (and every later) resume returns the
    // original value with ZERO re-dispatch; if the durable evidence is gone or no longer
    // verifies, the op is BLOCKED rather than silently re-dispatched (which could double
    // a committed effect).
    for (const opId of reconciledDone) {
      const dispatch = dispatches.get(opId);
      if (!dispatch) continue;
      const receipt = readJsonIfPresent<PersistedOpReceipt>(this.receiptPath(runId, opId));
      const verified = receipt
        ? await this.verifyEffectReceipt(worktreePath, receipt, { opId, callIdentity: dispatch.callIdentity })
        : ({ ok: false, reason: "the durable receipt for a previously-reconciled op is absent" } as const);
      if (receipt && verified.ok) {
        cache.set(dispatch.callIdentity, {
          outcome: "value",
          value: receipt.value ?? null,
          inputsHash: dispatch.inputsHash,
        });
        recordedSettlementOrder.push(dispatch.callIdentity);
      } else {
        blockedOps.push(opId);
      }
    }

    // R3: reconcile any dispatched-but-unsettled op from its DURABLE ON-DISK receipt,
    // verified by the SAME verifier the settlement path uses. A receipt is reconciled
    // AS DONE ONLY when it binds to THIS operation and re-verifies against the dispatched
    // op/branch/commit/bytes; a present-but-MISMATCHED receipt (wrong op id/call
    // identity, an unrelated branch, an absent/unrelated commit, or a digest that does
    // not match the committed bytes) is insufficient and the op is left BLOCKED — never
    // reconciled from unverified evidence and never re-dispatched (review runtime-r3 #3).
    for (const [opId, dispatch] of dispatches) {
      if (settled.has(opId)) continue;
      const receipt = readJsonIfPresent<PersistedOpReceipt>(this.receiptPath(runId, opId));
      const verified = receipt
        ? await this.verifyEffectReceipt(worktreePath, receipt, { opId, callIdentity: dispatch.callIdentity })
        : undefined;
      if (receipt && verified && verified.ok) {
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
          reason: receipt
            ? "the durable operation-bound receipt is present but it does not verify against the " +
              `dispatched operation: ${verified && !verified.ok ? verified.reason : "mismatch"}; the op ` +
              "is left blocked rather than reconciled from unverified or mismatched evidence"
            : "the durable operation-bound receipt is absent; the op is left blocked for explicit " +
              "resolution rather than re-dispatched",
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
   * Acquire the run lock exclusively. A lock held by a DEAD process is reclaimed, but
   * the reclaim is ATOMIC with respect to other contenders (review acceptance-r3 #5):
   * two resumers racing to reclaim the SAME dead owner's lock cannot BOTH acquire
   * ownership. The reclaim is serialized by an exclusive `.reclaim` sentinel (only one
   * contender may hold it), and the reclaimer RE-CHECKS under that sentinel that the
   * holder is STILL the same dead process before removing it — so a late contender
   * that already read the dead pid can never remove the fresh live lock a prior
   * reclaimer installed. Two live racers still resolve to exactly one owner.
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
    // Someone holds it. If the holder is dead, reclaim the stale lock — but only one
    // contender at a time may do so, and only while the holder is confirmed dead.
    const holder = readJsonIfPresent<{ pid: number }>(lockPath);
    if (holder && typeof holder.pid === "number" && !isProcessAlive(holder.pid)) {
      const reclaimPath = `${lockPath}.reclaim`;
      let reclaimFd: number | undefined;
      try {
        // Win the EXCLUSIVE reclaim sentinel: if another contender holds it, we do not
        // reclaim (fail closed to `run-locked`) rather than racing the removal.
        reclaimFd = openSync(reclaimPath, "wx");
      } catch {
        reclaimFd = undefined;
      }
      if (reclaimFd !== undefined) {
        try {
          // RE-CHECK under the sentinel: another reclaimer may have already replaced
          // the stale lock with a fresh LIVE one between our read and our sentinel win.
          const stillHolder = readJsonIfPresent<{ pid: number }>(lockPath);
          if (
            stillHolder &&
            typeof stillHolder.pid === "number" &&
            !isProcessAlive(stillHolder.pid)
          ) {
            try {
              rmSync(lockPath, { force: true });
            } catch {
              /* lost the race to reclaim; fall through to run-locked */
            }
            const second = tryOpen();
            if (second !== undefined) return second;
          }
        } finally {
          closeSync(reclaimFd);
          rmSync(reclaimPath, { force: true });
        }
      }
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
