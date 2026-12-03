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
// The run-level execution boundary is injected as a `WorkerExecutionBoundary` (the
// in-process policy boundary offline). An `os-process` driver is dispatched ONLY
// through the operator's trusted launcher (`SupervisorOptions.launcher`), which
// establishes one confined worker per attempt (`confined-dispatch.ts`); without it the
// dispatch is refused fail-closed.

import { createRedactor, type Redactor, type RedactionSink, type RedactionOutcome } from "@afw/compaction";
import { isRunId, validate } from "@afw/schemas";
import { MAX_NESTING_DEPTH } from "../contracts/limits.ts";
import { registryRoot, runDir, type RunLifecycle, type RunRegistryReader, type RunRegistryWriter } from "../contracts/run-registry.ts";
import { createRunDirectory, createRunScopedDirectory, ensureTrustedRegistryRoot, RunRegistryRootMissing } from "./registry-root.ts";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  fsyncSync,
  rmSync,
} from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { createHash, randomUUID } from "node:crypto";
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
  grantAllowsWrite,
  intersectGrants,
  raisesAbove,
  readOnlyGrant,
  enforcementMeetsAll,
  assertEnforcementMinima,
  grantCanonicalString,
  type Grant,
  type EnforcementMinima,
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
import { ownsRunLock, tryAcquireRunLock } from "./run-lock.ts";
import { AgentCapExceeded, Scheduler, SchedulerAborted } from "./scheduler.ts";
import { AdmissionOwner } from "./admission-owner.ts";
import { BudgetMetering, routeMetering, type TelemetryReconciliation, type UsageReadingFields } from "./budget-metering.ts";
import { BudgetRefusalError } from "../budget/errors.ts";
import { resolveFamilyPair, scrubFamilyStamps, stampFamily, admitPeerCall, stampObservedReply } from "./cross-model.ts";
import {
  CROSS_MODEL_REFUSAL_PREFIX, CROSS_MODEL_STAMP_FIELDS, type ModelFamilyResolver, type ModelFamily,
} from "../contracts/model-family.ts";
import {
  confinedPreContext, confinedRouteOf, establishConfinedWorker, readOnlyAssignment, runRegistryIncarnation, structuredRungOf,
  type ConfinedAttempt, type ConfinedWorkerLauncher,
} from "./confined-dispatch.ts";
import {
  lookupProviderOperation, prepareProviderRecovery, providerLookupReason, providerRecoveryOf,
  type ProviderLookupOutcome, type ProviderRecoveryPlan, type ProviderRecoveryStatus,
} from "./provider-recovery.ts";
import { admitHostTurnFeed, type HostTurnFeedAdmission } from "./host-turn-feed.ts";
import { durablePendingReplacements, recoveredWriterUsage, runDirectoriesOf } from "./recovery-residuals.ts";
import { recordTurnObservation, reviewReceiptPath } from "./review-receipt.ts";
import type { ReviewReceipt } from "@afw/schemas";
import { WriterDeadlines, type FencedWriterAttemptReport, type LateRefusal, type WriterReconciliation } from "./writer-deadline.ts";
import { BudgetLedger } from "../budget/index.ts";
import { JournalAdmissionStore } from "../contracts/budget-authority.ts";
import { replayBudget, budgetObservationsInOrder, type BudgetReplayOwner } from "../journal/replay.ts";
import type { SourceReading } from "../contracts/admission.ts";
import { PendingDecisions, type Pending } from "./needs-input.ts";
import { DecisionAuthority, type AnswerRequest, type DecisionResult, type GateAction } from "./approval.ts";
import { RegistryWriter, lifecycleOf } from "./registry-writer.ts";
import { verifyEffectReceipt, type VerifiedEffectReceipt } from "../effect-verifier.ts";
import { WorktreeManager, type CreatedWorktree, type CreateWorktreeOptions, type GitRunner } from "../worktree.ts";
import { MergeJournalView, SupervisorCommitService, type ObservedWriterCompletion } from "../commit-service.ts";
import { mergeReplyFromOutcome, type IpcMergeReply } from "../contracts/ipc.ts";
import { TrustedWriterVerification } from "../writer-verification.ts";
import { ProcessCheckerRunner, type CheckerRunner } from "../checker-runner.ts";
import * as writerRecovery from "./writer-recovery.ts";
import { latestExecutionLogs, markLogExecution } from "./log-relay.ts";
import { logicalCallIdentity, effectIdentity, type LogicalPosition } from "../journal/identities.ts";
import type {
  CommitService,
  MergeJournal,
  MergeOutcome,
  MergeRefusalCode,
  OperationAssignment,
  PermittedChange,
  ChangeKind,
  CheckerIdentity,
  ValidatedPayload,
  WriterCompletion,
  WriterFenceSource,
} from "../contracts/commit-service.ts";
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
  DriverContext,
  InteractionPolicy,
  Settlement,
  WorktreeBinding,
} from "../drivers/types.ts";

import { ControlError } from "../contracts/control-error.ts";
export { ControlError };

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

/** Default lifetime of an attested host-integration ceiling (spec 7.6). */
const HOST_CEILING_TTL_MS = 60 * 60 * 1000;

/** The Wave-5 prerequisite named when a call requires a playbook descriptor / pinned checker. */
const PLAYBOOK_DESCRIPTOR_PREREQUISITE =
  "resolve the installed playbook descriptor and its pinned checker before dispatch and bind the " +
  "permitted change scope to the operation; the trusted descriptor registry is the Wave-5 (W5-PAT) " +
  "deliverable and is not provisioned, so a call that requires one is refused fail-closed";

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
  /**
   * The publicly-selectable driver ids (the production set). When set, a client can
   * select only these ids on a public creation route or per-call route; an injected
   * service/test driver registered under a non-public id is reachable only through
   * trusted service configuration. When unset, every registered driver is selectable
   * (direct supervisor use in unit tests). The resolved IMPLEMENTATION behind a public
   * id is the operator's (the recording driver in the offline proof).
   */
  readonly publicDriverIds?: readonly string[];
  /** The default driver id a public creation resolves when the request omits one. */
  readonly defaultDriverId?: string;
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
  /** The run-registry the discovery writer uses (injected for tests; defaults to on-disk). */
  readonly registry?: RunRegistryReader & RunRegistryWriter;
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
  /**
   * Build the trusted-side commit service for a fenced-capture writer settlement
   * (spec 7.3/7.4). Defaults to the real `SupervisorCommitService`; an offline suite
   * injects a deterministic fence/checker variant. See `CommitServiceFactory`.
   */
  readonly commitServiceFactory?: CommitServiceFactory;
  /**
   * The pinned-checker runner the default commit service verifies the immutable
   * candidate through (spec 7.4). Defaults to a `ProcessCheckerRunner` that resolves
   * no checker — so an unconfigured supervisor treats every writer as `unverified`
   * and fails closed, never passing an unchecked effect.
   */
  readonly checkerRunner?: CheckerRunner;
  /**
   * The launcher-issued fence source for a fenced-capture writer attempt (spec 6.6,
   * 7.3 step 2): the independent witness that the attempt's process can no longer
   * write its checkout, consulted (through `observeIssuedFence`) before a timed-out or
   * stopped writer's late diff is inspected, quarantined and its checkout retired. On
   * the Windows runner the Wave-6 launcher supplies its `LauncherFenceSource`; absent,
   * a revoked writer stays pending fail-closed (never inspected, never cleaned up).
   */
  readonly writerFence?: (assignment: OperationAssignment) => WriterFenceSource | undefined;
  /** Trusted profile resolution and transport observation. Absent until a host wires both. */
  readonly modelFamilies?: {
    resolve(profile: string): string | undefined;
    observe(operation: { runId: string; opId: string; driverId: string }): string | undefined;
  };
  /**
   * The operator-only confined launch seam (spec 7.2, Decision 5): the trusted
   * `OsBoundaryLauncher` (with its injected backends), the trusted route resolver and
   * the runner's broker principal resolver. When set, an `os-process` driver is
   * dispatched through a per-attempt confined worker the launcher establishes; absent,
   * every `os-process` dispatch is refused fail-closed (the offline default). Supplied
   * only by trusted composition — never by a client request.
   */
  readonly launcher?: ConfinedWorkerLauncher;
  /**
   * The trusted cross-model family resolver (spec 11). A call that declares `peer`
   * resolves both labels through it before dispatch and its delivered reply is stamped
   * from the transport-observed model. Absent, a `peer` call is refused (unknown family).
   */
  readonly modelFamilyResolver?: ModelFamilyResolver;
  /**
   * The CPU count the default concurrency cap is computed from (`min(16, CPUs-2)`);
   * defaults to the host's reported count. A test seam for synthetic counts (F10).
   */
  readonly cpuCount?: number;
}

/** Schedule a deadline callback after `ms`; returns a cancel function. */
export type DeadlineTimer = (ms: number, callback: () => void) => () => void;

/**
 * Build the trusted-side commit service for one fenced-capture writer settlement
 * (spec 7.3/7.4). The supervisor opens a tagged commit journal bound to the trusted
 * repository and hands it, with the run's writer fence source and the configured
 * pinned-checker runner, to this factory. Production returns the real
 * `SupervisorCommitService`; an offline suite injects one whose deterministic fence
 * witness and checker are accepted through the test-support fence spy (the real
 * OS-enforced witness is proven only on the Windows runner, GATE-2/GATE-3). The seam
 * mirrors the existing `gitRunner` injection — a test double in unit tests, the real
 * service in production — and never lets a test double leak into the production barrel.
 */
export type CommitServiceFactory = (input: {
  /** The writer's tagged commit journal, or for an explicit merge the locked read-only view of the selected journals. */
  readonly journal: Journal | MergeJournal;
  readonly repository: string;
  readonly fenceSource: WriterFenceSource | undefined;
  readonly checkerRunner: CheckerRunner;
}) => CommitService;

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
   * TEST-ONLY pre-dispatch cut (fixtures F30/F44): crash BEFORE the call at this
   * zero-based call index is admitted, so the origin leaves a cached prefix with no
   * reservation for the interrupted branch and resume admits that op exactly once at the
   * cached-to-live boundary. Never persisted, so a resume never re-arms it.
   */
  readonly faultBeforeAdmit?: number;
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
  /**
   * Internal: this run was created on a PUBLIC route (a client-selected creation over
   * IPC). Per-call driver selection is then held to the publicly-selectable set, so a
   * public run cannot reach a service/test driver through a per-call selector. A
   * service-path run (`supervisor.run` directly) is unmarked and unrestricted.
   */
  readonly publicRoute?: boolean;
  /**
   * The shared turn identity this run's token budget is accounted under (spec 6.2/6.6).
   * When set, the run binds to the turn owner's one `BudgetLedger`, so admission + usage
   * are atomic across every run that shares the turn — a sibling cannot admit against an
   * exhausted turn even with a free concurrency slot.
   */
  readonly turnIdentity?: string;
  /** The turn's total token budget (null = unbounded); fixed when the turn first opens. */
  readonly budgetTotal?: number | null;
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
  /**
   * The journaled `log(...)` lines of THIS execution, verbatim (each the call's
   * multi-argument array, already redacted) in call order — the client-facing relay
   * of the run's owned log (spec 5 F31). Present when the script executed.
   */
  readonly logs?: readonly (readonly unknown[])[];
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
  /** The shared turn identity the run's token budget is accounted under (spec 6.2/6.6). */
  readonly turnIdentity?: string;
  /** The turn's total token budget (null = unbounded), fixed when the turn first opened. */
  readonly budgetTotal?: number | null;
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
  /**
   * The fenced-capture writer binding (spec 7.3/7.4), present only when this op is a
   * checkout-only writer whose assignment was bound before dispatch. When set, the
   * side-effect is settled through the trusted commit service (capture -> trusted
   * verify -> publish), never the Phase-0 worker-commits path.
   */
  readonly writer?: WriterBinding;
  /**
   * The cross-model binding of a `peer` call (spec 11): its observed family is decided
   * from the transport-observed model BEFORE the settlement is journaled or any writer
   * effect is captured, and the decision is persisted with it — a refused result is
   * journaled as a failure and never published, cached or released on replay.
   */
  readonly crossModel?: { readonly resolver: ModelFamilyResolver; readonly family: ModelFamily };
}

/** The resolved, pre-dispatch write request for a fenced-capture writer (spec 7.3 step 1). */
interface WriteRequest {
  /** The permitted repository-relative paths and change kinds, resolved by the trusted supervisor. */
  readonly permitted: readonly PermittedChange[];
  /** The pinned checker identity/revision/digest bound before dispatch. */
  readonly checker: CheckerIdentity;
  /** Whether the author's call carried a structured schema (determines the capture output source). */
  readonly schema?: boolean | Record<string, unknown>;
  readonly outputSource: Settlement["outputSource"];
}

/** The durable binding of a fenced-capture writer op to its commit service (spec 7.3). */
interface WriterBinding {
  /** The tagged commit journal, bound to the trusted repository. */
  readonly journal: Journal;
  /** The trusted repository (the git common dir) the candidate is captured and published into. */
  readonly repository: string;
  /** The operation assignment bound before dispatch and protected from the worker. */
  readonly assignment: OperationAssignment;
  /** The run's writer fence source, if established (undefined offline; the test factory supplies its own). */
  readonly fenceSource: WriterFenceSource | undefined;
  /** The capture/settle output source (text for a schema-less writer, native otherwise). */
  readonly outputSource: Settlement["outputSource"];
}

interface CachedSettle {
  readonly outcome: "value" | "failure";
  readonly value?: unknown;
  readonly dispatch: Extract<JournalRecord, { kind: "dispatch" }>;
}

/** The observed state of a run, rendered into status/stop truthfully (B12). */
interface ObservedState {
  phase: "running" | RunStatus;
  readonly startedAt: number;
  endedAt?: number;
  readonly activeOps: Map<string, { driver: AgentDriver; driverId: string; model: string; effort: string; abort?: AbortController;
    phase?: string }>;
  /** The phases the run's calls declared, in first-seen order (the card's plan, spec 9.2). */
  readonly phases?: string[];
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
  /**
   * The run's live secret set (capability + seeds + each live per-attempt child
   * credential, B6): the mutable backing of `redact` and `project`, extended as each
   * attempt credential is minted so worker output is scrubbed of it.
   */
  readonly secrets: string[];
  /** Project worker-authored evidence through a redactor built from the LIVE secret set. */
  readonly project: <T>(value: T, sink: RedactionSink) => RedactionOutcome<T>;
  /** The digests of this run's live (unrevoked) per-attempt child credentials (B6). */
  readonly attemptCredentials: Set<string>;
  /** The shared turn's BudgetLedger this run routes token admission + usage through (#3), if any. */
  readonly ledger: BudgetLedger | undefined;
  /**
   * Live progress subscribers (#8): each authorized waiting `result` registers a sink
   * here, notified with a fresh card when a later phase/question/approval changes the
   * observed state, and unsubscribed on reply/disconnect.
   */
  readonly watchers: Set<(card: ProgressCard) => void>;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function replayInputDigest(input: unknown): string {
  return sha256(JSON.stringify(input, (_key, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
  }));
}

const WRITER_BRANCH_OPTION = "__afwWriterBranch";

/**
 * The durable dispatch-record marker of an operation re-homed into a FRESH checkout
 * after a revoked writer tainted the run's checkout (spec 6.6; plan 1.1 item 8 (ii)):
 * the checkout's directory name, cut by `WriterDeadlines.checkoutFor` next to the run's
 * checkout. A resume binds the recorded dispatch to exactly that fresh checkout (never
 * the tainted one) instead of blocking it, and later work continues there.
 */
const FRESH_CHECKOUT_OPTION = "__afwFreshCheckout";
const FRESH_CHECKOUT_NAME = /^fresh-[0-9]+-[0-9a-f]{8}$/;

/** The refusal-file binding of a call refused for a cap no route can admit (never an input digest). */
const INVALID_CAP_DIGEST = "invalid-output-token-cap";

function writerTask(opId: string): string {
  return "writer-" + sha256(opId).slice(0, 24);
}

function replayOptions(options: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const clean = { ...options };
  delete clean[WRITER_BRANCH_OPTION];
  delete clean[FRESH_CHECKOUT_OPTION];
  return clean;
}

/**
 * A credential child's request with every request-supplied turn field removed (review
 * M2): the child's turn is EXACTLY its live parent's (`parentTreeOf`), and a parent with
 * no turn leaves the child with none — a request can never attach the child to a turn.
 */
function withoutTurn<T extends { readonly turnIdentity?: string; readonly budgetTotal?: number | null }>(request: T): Omit<T, "turnIdentity" | "budgetTotal"> {
  const { turnIdentity: _turn, budgetTotal: _total, ...rest } = request;
  return rest;
}

/** A reply the supervisor delivers without its own stamp: every reserved stamp field is dropped. */
function unstamped(reply: AgentReply): AgentReply {
  return reply.ok ? { ok: true, value: scrubFamilyStamps(reply.value) } : reply;
}

/**
 * The tagged `group-outcome` record of one sandbox group-member completion (plan 1.1
 * item 9), or `undefined` for an event whose position is not a well-formed member of a
 * parallel or pipeline group (nothing is invented for it).
 */
function groupOutcomeRecord(runId: string, execution: string,
  event: { readonly position: LogicalPosition; readonly order: number; readonly outcome: string }): JournalRecord | undefined {
  const position = event.position as LogicalPosition & { readonly group?: { kind?: unknown; index?: unknown; stage?: unknown } };
  const group = position.group;
  const index = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
  if (!group || typeof position.parentPath !== "string" || !position.parentPath || typeof position.callSite !== "string" ||
      !position.callSite || !index(position.occurrence) || !index(event.order) ||
      !["value", "null", "failed", "skipped"].includes(event.outcome) || !index(group.index)) return undefined;
  const member = group.kind === "parallel" ? { kind: "parallel" as const, index: group.index }
    : group.kind === "pipeline" && index(group.stage) ? { kind: "pipeline" as const, index: group.index, stage: group.stage } : undefined;
  if (!member) return undefined;
  return {
    kind: "group-outcome", format: "afw-journal/phase-1", runId, execution, order: event.order,
    outcome: event.outcome as "value" | "null" | "failed",
    position: { parentPath: position.parentPath, callSite: position.callSite, occurrence: position.occurrence, group: member },
  } as JournalRecord;
}

/**
 * The writer rung the route attests for one request (the contract's
 * `AgentDriver.writerOutputSource`, through `structuredRungOf`). On the confined path the
 * supervisor passes the pre-dispatch production context (with the route's operator-
 * supplied probe evidence), so the rung must match the probe evidence; an unconfined
 * in-process route is asked without a context, exactly as before.
 */
const writerOutputRung = structuredRungOf;

/**
 * The canonical `sha-256:`-prefixed digest the commit service and the tagged journal
 * sequence use (it must match `commit-service.ts`/`journal` byte for byte, so a
 * supervisor-built assignment, payload and input identity validate against the same
 * digests the trusted service recomputes). Distinct from `sha256` (raw hex, no prefix).
 */
function commitDigest(value: unknown): string {
  return "sha-256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");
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
  createRunScopedDirectory(path.dirname(filePath));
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
  private readonly budgetOwners = new Map<string, string>();
  /**
   * The worker-usage readings this supervisor has itself issued from an observed
   * settlement (spec 6.3/6.4). The turn ledger's trusted usage adapter authenticates
   * ONLY an object from this set, so no worker-authored payload is ever charged as a
   * cumulative counter — the supervisor reads the token count at settlement, mints the
   * reading, and charges it. Identity-based (a WeakSet), so the object cannot be forged.
   */
  private readonly issuedUsageReadings = new WeakSet<object>();
  /** Per-route output-token metering of live operations (spec 4.3, 6.3; F27, F39). */
  private readonly metering = new BudgetMetering();
  /** The fenced-writer deadline/stop lifecycle (spec 6.6, 7.3 step 2; F29). */
  private readonly writerDeadlines = new WriterDeadlines({
    git: { run: (args, cwd) => this.opts.gitRunner.run(args, cwd) },
    fenceFor: (binding) => binding.fenceSource ?? this.opts.writerFence?.(binding.assignment),
    serviceFor: (binding) => this.commitServiceFor(binding.journal, binding.repository, binding.fenceSource),
    onReconciled: (runId, opId) => {
      const ledger = this.runs.get(runId)?.ledger;
      if (ledger) this.metering.releaseReservation(ledger, opId);
    },
  });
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
  /**
   * The client-facing log relay of each run's LATEST execution (spec 5 F31): the
   * journaled `log(...)` lines in call order, verbatim, read by `result` so a client
   * receives them over the existing authenticated result surface on start and replay.
   */
  private readonly logRelays = new Map<string, unknown[][]>();
  /**
   * Host-integration ceilings attested over the control channel (spec 7.6), each
   * with an expiry so a stale attestation cannot grant authority indefinitely. The
   * ceiling is bound to a connection-authenticated session by the transport; the
   * in-process offline path resolves it from this registration.
   */
  private readonly hostCeilings = new Map<string, { grant: Grant; expiresAt: number }>();
  /**
   * The decision projector of each run whose pending replacement was re-gated without a
   * live run state (a fresh supervisor after a restart, spec 9.3): the receiver's seeded
   * redactor, so the decision is still projected before it is journaled.
   */
  private readonly dormantDecisionRuns = new Map<string, <T>(value: T, sink: RedactionSink) => RedactionOutcome<T>>();
  private readonly registryWriter: RegistryWriter;
  private boundControlAddress?: string;

  constructor(opts: SupervisorOptions) {
    this.opts = opts;
    this.worktrees = new WorktreeManager(opts.gitRunner);
    mkdirSync(path.join(opts.workRoot, "worktrees"), { recursive: true });
    // The run registry is created only through the launcher-owned trusted creator (round 21).
    ensureTrustedRegistryRoot(opts.workRoot);
    this.registryWriter = new RegistryWriter(opts.workRoot, () => this.controlAddress(), opts.registry);
  }

  private controlAddress(): string {
    return this.boundControlAddress ?? this.opts.controlAddress ?? "in-process";
  }

  /** Publish the real endpoint before admitting any detached work. */
  bindControlEndpoint(address: string): void {
    if (this.boundControlAddress || this.runs.size !== 0) throw new Error("control endpoint already in use");
    this.boundControlAddress = address;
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
    // Project the decision record (the pending question, the human answer, the gate
    // target and metadata) through the run's configured redactor BEFORE it is written,
    // so a credential in any of those fields never reaches the decisions log (spec
    // 13.1). The worker-authored question is already redacted at its source; this is
    // the defence-in-depth write-site projection the boundary requires.
    // A decision on a LIVE (running) gated dispatch is journaled under the live run
    // lock (spec 9.3): while the run is executing, the appending process must still own
    // the run's lock, so a decision for in-flight gated work can never be written by a
    // process that no longer owns the run (a stale/handed-off owner writes nothing).
    const state = this.runs.get(runId);
    if (state && state.observed.phase === "running" &&
        !ownsRunLock(state.lockOwner, runDir(this.opts.workRoot, runId))) {
      throw new Error("refusing to journal a human-decision for a live run without its run lock");
    }
    // Project the decision record through the run's redactor and REFUSE on a
    // non-admitted projection — never fall through and write the unredacted record (spec
    // 13.1). A credential-bearing decision/answer leaves ZERO write; a clean one is
    // written scrubbed. A decision write requires the run's redactor.
    // A run with no live state here (a pending replacement re-gated by a fresh supervisor
    // after a restart, spec 9.3) is projected through the receiver's seeded redactor: the
    // decision record carries only the capability DIGEST, never a bearer.
    const project = state?.project ?? this.dormantDecisionRuns.get(runId);
    if (!project) {
      throw new Error("refusing to journal a human-decision without the run's redactor");
    }
    const projected = project(record, "journal");
    if (projected.kind !== "admitted") {
      throw new Error("refusing to journal a human-decision whose projection could not be admitted");
    }
    const checked = validate("journal", projected.value);
    if (!checked.ok) throw new Error("refusing to journal an invalid human-decision record");
    const before = (record as { approval?: { answer?: unknown } }).approval?.answer;
    const after = (projected.value as { approval?: { answer?: unknown } }).approval?.answer;
    if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error("the admitted human answer changed at the write boundary");
    record = projected.value;
    const file = path.join(runDir(this.opts.workRoot, runId), "decisions.jsonl");
    createRunScopedDirectory(path.dirname(file));
    // A decision on a BLOCKED run (a committed-writer replacement awaiting approval,
    // spec 6.1/9.3) is journaled under the run lock as well: it is taken for this append
    // and released after, so a resume that would consume the decision cannot interleave;
    // when another owner holds the run the decision is refused and stays pending.
    let transient: (() => void) | undefined;
    if (!state || state.observed.phase === "blocked") {
      transient = tryAcquireRunLock(runDir(this.opts.workRoot, runId));
      if (!transient) throw new Error("refusing to journal a human-decision while another owner holds the run");
    }
    try {
      const fd = openSync(file, "a");
      try {
        writeFileSync(fd, JSON.stringify(record) + "\n");
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } finally {
      transient?.();
    }
  }

  private repoDir(): string {
    return this.opts.repoDir ?? this.opts.workRoot;
  }

  /**
   * The run's tagged group journal (`runs/<id>/groups/journal.jsonl`): its own tagged run
   * header bound to the run's capability digest, script and resolved grant, then the
   * `group-outcome` records of every execution. It self-locks its own subdirectory, so it
   * never contends with the main run journal.
   */
  private groupJournal(state: RunState, request: RunRequest): Journal {
    const file = path.join(state.dir, "groups", "journal.jsonl");
    createRunScopedDirectory(path.dirname(file));
    const journal = new Journal(file, undefined, undefined, state.redactor);
    if (!existsSync(file)) {
      journal.appendSync({
        kind: "run-open", format: "afw-journal/phase-1", runId: state.runId,
        script: { id: request.scriptId, hash: "sha-256:" + state.revision },
        args: null, argsIdentity: this.taggedDigest(null),
        callerGrant: state.resolvedGrant, projectPolicy: state.resolvedGrant, resolvedGrant: state.resolvedGrant,
        runCapabilityDigest: state.capability.digest,
      } as unknown as JournalRecord);
    }
    return journal;
  }

  /** This supervisor's durable run-registry incarnation (minted once per registry; trusted side only). */
  private runIncarnation(): string {
    this.registryIncarnation ??= runRegistryIncarnation(this.opts.workRoot);
    return this.registryIncarnation;
  }
  private registryIncarnation: string | undefined;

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
    const runsRoot = ensureTrustedRegistryRoot(this.opts.workRoot);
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
      try {
        // Exclusive, non-recursive create: two concurrent supervisors cannot claim the same id,
        // and a registry root removed after it was ensured is refused, never recreated.
        return { runId, dir: this.createRunDirectory(runsRoot, runId, true) };
      } catch (error) {
        if (error instanceof ControlError) throw error;
        /* taken; try the next index */
      }
    }
    throw controlError("run-id-exhausted", "could not allocate a free run id", "clean the runs directory");
  }

  /** A run's directory inside the ensured registry root; a vanished root is the typed `run-registry-root-missing` refusal. */
  private createRunDirectory(root: string, runId: string, exclusive: boolean): string {
    try {
      return createRunDirectory(root, runId, { exclusive });
    } catch (error) {
      if (error instanceof RunRegistryRootMissing) {
        throw controlError("run-registry-root-missing", error.message, "restore the work root's run registry through the supervisor (it is created only by the trusted creator)");
      }
      throw error;
    }
  }

  private cap(): number {
    return this.opts.maxConcurrency ?? defaultConcurrencyCap(this.opts.cpuCount ?? navigatorCpus());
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

  /** Digests accepted for durable capabilities issued before this daemon started. */
  async durableControlDigests(): Promise<ReadonlySet<string>> {
    const digests = new Set<string>();
    for (const row of await this.runRegistry().list()) {
      const digest = readJsonIfPresent<{ digest: string }>(this.capabilityPath(row.runId))?.digest;
      if (typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest)) digests.add(digest);
    }
    return digests;
  }
  /** Remove a pre-existing persisted owner-token bearer (migration; spec 8.1). */
  private purgeLegacyOwnerToken(runId: string): void {
    try {
      rmSync(path.join(runDir(this.opts.workRoot, runId), "control", "owner.token"), { force: true });
    } catch { /* best-effort migration cleanup */ }
  }
  private requestPath(runId: string): string {
    return path.join(runDir(this.opts.workRoot, runId), "request.json");
  }
  private receiptPath(runId: string, opId: string): string {
    return path.join(runDir(this.opts.workRoot, runId), "receipts", `${opId}.json`);
  }

  /**
   * Admit the verbatim creation args against the receiver's known secrets (seeds +
   * live run/child credentials). The only success is an unchanged value; a
   * credential-bearing arg is refused. Run on a public creation BEFORE a run
   * directory is claimed, so a rejected creation leaves no run entry behind (F9/13.1).
   */
  private admitArgs(args: unknown): ReturnType<ReturnType<typeof createRedactor>["admitArgs"]> {
    const known = [...(this.opts.credentialSeeds ?? []), ...this.credentials.liveBearers()];
    return createRedactor({ secrets: known }).admitArgs(args ?? null);
  }

  /**
   * Resolve a STEP's (or child's) effective grant from an optional per-call
   * `permissions` narrowing (spec 9.6 / 7.6). The step grant is
   * `intersect(run grant, narrowing)`: privilege can only narrow and a required
   * enforcement minimum ratchets UP, so a narrowed step can never dispatch with
   * broader authority than the run grant. An absent narrowing returns the run grant
   * unchanged; a malformed one is refused fail-closed before admission.
   */
  private resolveStepGrant(runGrant: Grant, permissions: unknown): Grant {
    if (permissions === undefined || permissions === null) return runGrant;
    if (typeof permissions !== "object" || Array.isArray(permissions)) {
      throw controlError("invalid-step-permissions", "a step's permissions must be an object",
        "supply a narrowing permissions object ({ level?, tools?, network?, enforcement? })");
    }
    const p = permissions as Record<string, unknown>;
    const isLevel = (v: unknown): v is Grant["level"] => v === "read-only" || v === "workspace-write" || v === "full";
    const isNetwork = (v: unknown): v is Grant["network"] => v === "off" || v === "broker-only" || v === "on";
    const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
    if ("level" in p && !isLevel(p["level"])) throw controlError("invalid-step-permissions", "invalid step grant level", "use read-only, workspace-write or full");
    if ("network" in p && !isNetwork(p["network"])) throw controlError("invalid-step-permissions", "invalid step network mode", "use off, broker-only or on");
    const toolsRaw = (p["tools"] ?? {}) as { allow?: unknown; deny?: unknown };
    let enforcement: EnforcementMinima | undefined;
    if ("enforcement" in p) {
      assertEnforcementMinima(p["enforcement"]); // throws on an invalid minima
      enforcement = p["enforcement"] as EnforcementMinima | undefined;
    }
    const narrowing: Grant = {
      level: isLevel(p["level"]) ? p["level"] : runGrant.level,
      tools: {
        allow: "tools" in p ? strings(toolsRaw.allow) : [...runGrant.tools.allow],
        deny: "tools" in p ? strings(toolsRaw.deny) : [...runGrant.tools.deny],
      },
      network: isNetwork(p["network"]) ? p["network"] : runGrant.network,
      ...(enforcement !== undefined ? { enforcement } : {}),
    };
    return intersectGrants([runGrant, narrowing]);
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
    const checked = this.admitArgs(request.args ?? null);
    if (checked.kind !== "admitted") throw controlError("credential-bearing-input", "credential-bearing-input", "supply credential-free args");
    request = { ...request, args: structuredClone(checked.value) };
    let runId: string;
    let dir: string;
    if (request.runId !== undefined) {
      runId = request.runId;
      if (!isRunId(runId)) {
        throw controlError("invalid-run-id", "the run id must be a single path component", "provide a local run id");
      }
      // The run's directory only ever NON-recursively inside the trusted registry root: a root
      // that vanished after it was ensured is a named refusal, never recreated unprotected.
      dir = this.createRunDirectory(ensureTrustedRegistryRoot(this.opts.workRoot), runId, false);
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
    const origin = sameRun ? replay?.records.find((row) => row.kind === "run-open" && !("format" in row)) : undefined;
    if (sameRun && (!origin || origin.kind !== "run-open" || origin.runId !== runId ||
        origin.runCapabilityDigest !== readJsonIfPresent<{ digest: string }>(this.capabilityPath(runId))?.digest ||
        origin.argsIdentity !== sha256(JSON.stringify(request.args ?? null)))) {
      throw controlError("resume-authority-unavailable", "The original run authority could not be verified.", "Inspect the original run journal.");
    }
    const resolvedGrant = intersectGrants([request.callerGrant, policyGrant, requested,
      ...(origin?.kind === "run-open" ? [origin.resolvedGrant] : [])]);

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
      !sameRun && request.capability
        ? request.capability
        : this.capabilityFor(runId, replay !== undefined, request.capability?.token);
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

    // A same-run re-execution (a resume) SUPERSEDES the previous execution's
    // child-creation authority (spec 9.4, plan 1.1 item 9a): its run-level child
    // credential and every still-live per-attempt credential are revoked BEFORE this
    // execution mints its own under the newly resolved grant, so a broader credential
    // minted before a narrowed resume can never create a child that requests a removed
    // tool. Revoked under the run lock, so a refused (locked) resume revokes nothing.
    if (sameRun) this.revokeExecutionCredentials(runId);

    // The run-level child-creation authority (spec 9.4): the depth-bound credential
    // the trusted owner route (`issueChildCredential` / `createChildRun`) resolves. It
    // is NOT injected into any worker environment — each worker instead receives a
    // revocable PER-ATTEMPT credential minted at its dispatch (B6) — so it is never a
    // worker-presentable bearer; its depth is this run's depth + 1 (F22).
    const childCredential = mintChildCredential(runId, resolvedGrant, (request.nestingDepth ?? 0) + 1);
    this.credentials.registerChildCredential(childCredential);
    this.childCredentialsByRun.set(runId, childCredential);
    // The run's LIVE secret set, redacted from every diagnostic/log the run surfaces:
    // the run capability, the run-level child credential, and each live per-attempt
    // child credential (appended as attempts are dispatched, B6). A mutable array so
    // `redact` and `project` scrub a leaked attempt credential too.
    const runSecrets = [capability.token, childCredential.token];
    const redact = (text: string): string => redactSecrets(text, runSecrets);
    // Worker-authored evidence is projected through a redactor built from the LIVE
    // secret set, so a per-attempt credential a worker echoes is scrubbed at every
    // framework-owned write (settlement value, needs-input question, decision, card).
    const project = <T>(value: T, sink: RedactionSink): RedactionOutcome<T> =>
      createRedactor({ secrets: [...(this.opts.credentialSeeds ?? []), ...runSecrets,
        ...this.credentials.liveBearers()] }).project(value, sink);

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
      phases: [],
      blockedOps: [],
      cancellations: new Map(),
    };

    // The scheduler governs the whole run tree (spec 6.6): concurrency + the per-tree
    // agent cap + abort. A child shares its parent's scheduler; a top-level run gets
    // its own, keyed by tree, so stop() can abort the tree.
    const treeId = request.treeId ?? runId;
    const scheduler = request.scheduler ?? this.schedulerFor(treeId);

    // #3: bind this run to the turn owner's SHARED BudgetLedger (spec 6.2/6.6) when a
    // turn is configured, so token-budget admission + usage are atomic across the whole
    // turn. The first run opens the turn (fixing its total); siblings/children join the
    // same ledger, so a sibling is refused against an exhausted turn even with a free
    // concurrency slot.
    let ledger: BudgetLedger | undefined;
    if (request.turnIdentity) {
      ledger = this.openTurnLedger(request, runId, dir, treeId, redactor, resolvedGrant, capability, sameRun);
    }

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
      secrets: runSecrets,
      project,
      attemptCredentials: new Set<string>(),
      ledger,
      watchers: new Set<(card: ProgressCard) => void>(),
    };
    this.runs.set(runId, state);

    if (!sameRun) {
      // Require successful durable discovery publication BEFORE acknowledging creation
      // (spec 8.1): an acknowledged run must be discoverable. A failed initial
      // publication refuses the creation fail-closed rather than running an
      // undiscoverable run; a terminal transition's write stays best-effort.
      try {
        await this.recordLifecycle(state, "running", true);
      } catch (err) {
        const refusal = err instanceof ControlError ? err : controlError(
          "registry-publication-failed",
          `the run's discovery row could not be published before acknowledgement: ${String(err)}`,
          "ensure the run registry is writable before creating a run");
        return await this.failClosedRefusal(state, {}, refusal);
      }
      if (request.onCreated) {
        try {
          await request.onCreated({ runId, runCapability: capability.token });
        } catch (err) {
          const refusal = err instanceof ControlError
            ? err
            : controlError(
                "private-handoff-undelivered",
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
    const completedEffects = new Map<string, string>();
    const blockedOps: string[] = [];
    let settlementCounter = 0;
    if (replay) {
      if (ledger && sameRun) this.restoreMetering(state, ledger, replay.records);
      const outcome = await this.loadReplay(
        runId,
        journal,
        replay,
        cache,
        recordedSettlementOrder,
        assigned, sameRun, completedEffects, redact, state,
      );
      settlementCounter = outcome.settlementCounter;
      blockedOps.push(...outcome.blockedOps);
    }

    // Ordered budget-observation replay (spec 6.4, F30/F44): when a budgeted run resumes,
    // the recorded reads and admissions feed a cursor over the durable tagged budget
    // journal. The cursor reproduces each recorded reservation and read of a cached op in
    // RECORDED order (so the guest sees the same spent/remaining and takes the same
    // admit/throw branch), then hands off to the LIVE ledger at the first op past the
    // cached prefix — so the live ledger's accounting applies only to NEW work and the
    // original debits are never double-charged. The dispatch/settle cache that decides
    // which ops are cached lives in the (legacy) run journal, so the supervisor supplies
    // those cached op ids to the cursor explicitly.
    let budgetReplay: ReturnType<typeof replayBudget> | undefined;
    const historicalCalls = new Set(replay?.records.flatMap((row) => row.kind === "dispatch" && !("format" in row)
      ? [row.callIdentity] : []));
    for (const observation of ledger?.observations() ?? []) {
      if ((observation.kind === "reservation" || observation.kind === "admission-refused") && observation.runId === runId) {
        const callIdentity = observation.opId.slice(runId.length + 1).split("-g-")[0];
        if (callIdentity && /^call-[0-9]+$/.test(callIdentity)) historicalCalls.add(callIdentity);
      }
    }
    if (replay && ledger && request.turnIdentity && this.budgetOwners.get(request.turnIdentity) === runId) {
      const budgetPath = this.budgetJournalPath(dir);
      if (existsSync(budgetPath)) {
        const budgetRecords = new Journal(budgetPath, undefined, undefined, redactor).readAll();
        const observations = budgetObservationsInOrder(budgetRecords);
        if (observations.length > 0) {
          // The run-bound cursor (spec 6.4, 6.6) yields only THIS run's observations, so a
          // sibling's or a child's entries on the shared turn tape can neither satisfy nor
          // displace this run's next event. Legacy reads name no run: on a shared tape they
          // are attributed to no run (every read goes live), on a solo tape to its opener.
          const shared = observations.some((entry) => "runId" in entry && entry.runId !== undefined && entry.runId !== runId);
          const cachedOps = new Set([...cache.values()].map((entry) => entry.dispatch.opId));
          const supersededOps = this.supersededBudgetOps(runId, replay.records, observations, cache, cachedOps);
          const owner: BudgetReplayOwner = {
            ledger, generation: `${runId}-resume-${randomUUID()}`, current: [], runId, cachedOps, supersededOps,
            unboundReads: shared ? "none" : "opener",
            ownsGeneration: (generation) => generation?.startsWith(`${runId}-resume-`) ?? false,
            ownsRun: (id) => this.admissionOwner.ownsRun(request.turnIdentity!, id),
            authorizeRead: () => true,
          };
          budgetReplay = replayBudget(budgetRecords, owner);
        }
      }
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
    const families = this.opts.modelFamilies;
    const familyResolver = this.opts.modelFamilyResolver;
    const resolvedFamilies = new Map<number, string>();
    // The client-facing relay of THIS execution's journaled log lines (spec 5 F31).
    const logRelay: unknown[][] = [];
    const logExecution = randomUUID();
    // The sandbox's ordered group-member outcomes (plan 1.1 item 9): recorded as tagged
    // `group-outcome` journal records of THIS execution in the run's group journal (its own
    // tagged run header; the sequence check keeps each execution's completion order and
    // refuses a repeated member), appended as one checked, fsync'd batch when the sandbox
    // finishes, so a 4,096-member group costs one write, not one per member.
    const groupOutcomes: JournalRecord[] = [];
    const flushGroupOutcomes = (): void => {
      if (groupOutcomes.length === 0) return;
      const rows = groupOutcomes.splice(0);
      try {
        this.groupJournal(state, request).appendAll(rows);
      } catch { /* the group record is evidence of the run, never a reason to fail the run itself */ }
    };
    this.logRelays.set(runId, logRelay);
    markLogExecution(dir, logExecution);

    // The legacy in-process script has no authenticated token meter. Expose
    // only its agent-count admission until the run-tree owner supplies a ledger.
    const host: SandboxHost = {
      redactor,
      admit: (call: AgentCall): void => {
        // TEST-ONLY pre-dispatch cut (F44): crash BEFORE the Nth call is admitted, so the
        // origin leaves a cached prefix with NO reservation for the interrupted branch and
        // resume admits that op exactly once at the cached-to-live boundary. Setting
        // `faulted` routes the unwound run through the interrupted (resumable) path.
        if (!replay && request.faultBeforeAdmit === call.callIndex) {
          faulted = new InjectedFault(`pre-dispatch cut before admitting call ${call.callIndex}`);
          throw faulted;
        }
        // The scheduler enforces the per-tree agent cap across the whole run tree,
        // atomically (spec 6.6, F19/F21); a refusal throws before any dispatch.
        scheduler.admitAgent({ runId, treeId });
        if (call.peer !== undefined || Object.hasOwn(call.opts, "peer")) {
          // Spec 11: both labels resolve through the TRUSTED resolver before any
          // dispatch; an unknown or same-family pair throws here (zero dispatch). The
          // peer is the sandbox-validated label (`call.peer`, equal to `opts.peer`).
          const peer = call.peer ?? call.opts["peer"];
          resolvedFamilies.set(call.callIndex, familyResolver
            ? admitPeerCall(familyResolver, call.opts["profile"], peer)
            : resolveFamilyPair(call.opts["profile"], peer, (profile) => families?.resolve(profile)));
        }
      },
      // #3: expose the SAME shared-turn balance to scripts (the `budget` global reads
      // these). All three are supplied together or none (the sandbox refuses a partial
      // meter); an uncapped turn reports an unbounded remaining.
      ...(ledger ? {
        budgetTotal: () => ledger!.total,
        // On replay the budget cursor reproduces the recorded reads in order; a live run
        // (or any read past the cached-to-live handoff) reads the live ledger directly.
        // Every read the ledger records is bound to THIS run (spec 6.4, 6.6), including a
        // read the cursor hands off to the live ledger, so a later replay matches it to
        // this run and never to a sibling or child on the shared turn tape.
        budgetSpent: () => budgetReplay ? ledger!.readsBoundTo(runId, () => budgetReplay!.spent()) : ledger!.spent(runId),
        budgetRemaining: () => budgetReplay
          ? ledger!.readsBoundTo(runId, () => budgetReplay!.remaining()) : ledger!.remaining(runId),
      } : {}),
      // Connect the inspected log sink to the run's OWNED log (spec 13.1): each `log()`
      // line (already redacted by the sandbox through this run's redactor) is appended
      // to `log.jsonl` in call order, on a live run and on replay re-execution. The
      // sink is best-effort — a log write never fails the run. Each line is also kept
      // on this execution's client relay (verbatim, in call order) and tagged with the
      // execution id on disk, so `result` relays exactly the latest execution's lines
      // to the client on start AND on replay, even from a fresh supervisor (F31).
      log(line) {
        logRelay.push(structuredClone([...line]));
        try {
          const file = path.join(dir, "log.jsonl");
          const fd = openSync(file, "a");
          try { writeFileSync(fd, JSON.stringify({ at: now(), line, execution: logExecution }) + "\n"); fsyncSync(fd); }
          finally { closeSync(fd); }
        } catch { /* the owned-log sink is best-effort */ }
      },
      redactDiagnostic: redact,
      // The sandbox's group outcomes (pure-member failure, stage outcomes) are collected per
      // execution as tagged records and recorded DURABLY when the sandbox finishes.
      groupOutcome(event) {
        const row = groupOutcomeRecord(runId, logExecution, event);
        if (row) groupOutcomes.push(row);
      },
      dispatch: async (call: AgentCall): Promise<AgentReply> => {
        if (runRefusal || blockedOps.length) throw runRefusal ?? new Error("replay blocked");
        const callIdentity = `call-${call.callIndex}`;
        const resolvedFamily = resolvedFamilies.get(call.callIndex);
        const positionalOp = `${runId}-${callIdentity}`;
        const refusalFile = path.join(dir, "budget-refusals", `${callIdentity}.json`);
        const historicalRefusal = replay && readJsonIfPresent<{ opId: string; digest: string }>(refusalFile);
        const opId = sameRun && (historicalCalls.has(callIdentity) || historicalRefusal)
          ? `${positionalOp}-g-${randomUUID()}` : positionalOp;

        // Resolve the driver PER call: an explicit `driver`, else a named
        // `profile`'s driver, else the run default. One run can therefore drive
        // the native and ACP legs of a gate-shaped workflow.
        const callProfileName =
          typeof call.opts["profile"] === "string" ? (call.opts["profile"] as string) : undefined;
        // A named profile that is not declared is REFUSED before dispatch, never
        // silently resolved to the run default: a typo would otherwise run the call on
        // a different harness/model/effort than the author selected (spec 6.5).
        if (callProfileName !== undefined && !(request.profiles && Object.hasOwn(request.profiles, callProfileName))) {
          runRefusal = controlError("unknown-profile",
            redact(`the call ${callIdentity} selected an undeclared profile "${callProfileName}"`),
            "declare the profile in the run's profiles, or select a declared profile");
          throw runRefusal;
        }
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
        // Enforce driver eligibility on the RESOLVED driver for EVERY call on a public
        // route (spec 8.3): a run created on a public route cannot reach a
        // service/test driver through a per-call driver/harness/profile selector. The
        // opaque script args are left untouched — only the resolved driver id is gated.
        if (request.publicRoute && !this.isPublicDriver(driverId)) {
          runRefusal = controlError(
            "driver-ineligible",
            `the driver "${driverId}" selected for ${callIdentity} is not publicly selectable`,
            "select a publicly eligible driver; service/test drivers are reachable only through trusted service configuration",
          );
          throw runRefusal;
        }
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
        // An EXPLICIT `os-process` driver is dispatched through the operator's trusted
        // launcher when one is configured: a per-attempt confined worker is established
        // below, after the durable assignment is bound and before the driver is called
        // (spec 7.2, Decision 5). An omitted or unknown launch kind is never confined —
        // it stays refused.
        const confinedLaunch = launchKind === "os-process" ? this.opts.launcher : undefined;
        if (!exemptInProcess && !confinedLaunch) {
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

        // A call naming a playbook descriptor or a required pinned checker must resolve
        // the INSTALLED descriptor + checker before dispatch and bind the permitted
        // change scope (spec 3.1/7.4, review F40). The trusted descriptor registry is a
        // Wave-5 (W5-PAT) deliverable; until it is provisioned such a call is REFUSED
        // fail-closed (zero dispatch) rather than passing its options straight to the
        // driver — a recording route must never report success for work whose required
        // check never ran.
        const namesPlaybook = typeof call.opts["playbook"] === "string" && (call.opts["playbook"] as string).length > 0;
        if (namesPlaybook || call.opts["requiredChecker"] !== undefined) {
          runRefusal = controlError("playbook-descriptor-unavailable",
            redact(`the call ${callIdentity} requires a playbook descriptor or a pinned checker, which the receiver cannot resolve`),
            PLAYBOOK_DESCRIPTOR_PREREQUISITE);
          throw runRefusal;
        }

        // B5: resolve the STEP's effective grant from an optional per-call
        // `permissions` narrowing, and dispatch with it — never the broader run grant.
        // A step requiring a stronger enforcement minimum than the established boundary
        // ACTUALLY attests is refused before dispatch, so a narrowed step can never
        // dispatch with broader authority (spec 7.6/9.6).
        let stepGrant: Grant;
        try {
          stepGrant = this.resolveStepGrant(resolvedGrant, call.opts["permissions"]);
        } catch (err) {
          if (err instanceof ControlError) { runRefusal = new ControlError(redactEnvelope(err.envelope, redact)); throw runRefusal; }
          throw err;
        }
        // A confined route is dispatched ONLY through a verified `os-enforced`
        // establishment (refused otherwise, below), so it attests OS enforcement.
        const routeEnforcement = observedEnforcement(confinedLaunch ? "os-enforced" : state.boundary.confinement);
        if (!enforcementMeetsAll(routeEnforcement, stepGrant.enforcement)) {
          runRefusal = controlError("enforcement-unmet",
            redact(`the selected route does not meet the step's required enforcement for ${callIdentity}`),
            "select a route whose boundary provides the required OS enforcement, or relax the step's enforcement minimum");
          throw runRefusal;
        }

        // B6: issue a child credential bound to THIS attempt (parent/run/step/attempt/
        // depth + the step's effective grant), injected into this dispatch's worker
        // environment only. It is revoked on settlement/timeout/stop, so a finished,
        // timed-out or sibling worker cannot retain child-creation authority (spec 9.4).
        const attemptId = `${opId}-a1`;
        const attemptCredential = mintChildCredential(runId, stepGrant, state.nestingDepth + 1,
          { stepId: callIdentity, attemptId });
        this.credentials.registerChildCredential(attemptCredential);
        state.attemptCredentials.add(attemptCredential.digest);
        state.secrets.push(attemptCredential.token);
        const workerEnvAttempt = { AFW_CHILD_CREDENTIAL: attemptCredential.token, AFW_PARENT_RUN_ID: runId };
        const revokeAttempt = (): void => {
          this.credentials.revokeChildCredential(attemptCredential.digest);
          state.attemptCredentials.delete(attemptCredential.digest);
        };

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

        // A per-call cap admitted before dispatch (spec 4.3, F39) goes on the wire ONLY to
        // the exact enforcing route it was admitted against; any drift between the admitted
        // route and the resolved driver is refused fail-closed (zero dispatch).
        const requestedCap = call.opts["budget"];
        const outputTokenCap = typeof requestedCap === "number" && Number.isSafeInteger(requestedCap) && requestedCap >= 0
          ? requestedCap : undefined;
        if (Object.hasOwn(call.opts, "budget") && outputTokenCap === undefined) {
          revokeAttempt();
          // Spec 6.4: a pre-dispatch admission refusal is an observation on the turn tape. A
          // cap no route can admit (non-numeric, fractional or negative) is decided by the
          // ledger as the canonical invalid cap 0, so it is recorded like any refusal; a
          // replay before divergence matches that recorded refusal instead of recording again.
          if (!ledger) throw new BudgetRefusalError("call-budget-refused");
          const invalidCap = (id: string) => ({ runId, opId: id, outputTokenCap: 0 });
          const refusedHere = historicalRefusal?.digest === INVALID_CAP_DIGEST;
          if (replay && !diverged && budgetReplay && refusedHere) {
            const recorded = budgetReplay.matchAdmission(invalidCap(historicalRefusal!.opId));
            if (recorded.kind === "match" && !recorded.decision.admitted) throw new BudgetRefusalError(recorded.decision.reason);
          }
          // An invalid cap at a position that recorded none is a changed position: it ends
          // reuse for the suffix. One that recorded the same refusal before keeps the prefix.
          if (replay && !diverged && !refusedHere) {
            diverged = true;
            replayGate.diverge();
          }
          budgetReplay?.handoff();
          try {
            ledger.requireAdmission(invalidCap(opId));
          } catch (error) {
            if (error instanceof BudgetRefusalError) writeDurableJson(refusalFile, { opId, digest: INVALID_CAP_DIGEST });
            throw error;
          }
          // Unreachable: the ledger refuses every cap of 0.
          throw new BudgetRefusalError("call-budget-refused");
        }
        const capRoute = outputTokenCap !== undefined && routeMetering(driver).enforcesOutputCap ? driverId : undefined;
        const admission = (id: string) => ({ runId, opId: id,
          ...(outputTokenCap === undefined ? {} : { outputTokenCap }), ...(capRoute ? { route: capRoute } : {}) });

        let req: DispatchRequest = {
          opId,
          callIdentity,
          runId,
          stepId: callIdentity,
          attemptId: `${opId}-a1`,
          prompt: call.prompt,
          model: resolved.model.value,
          effort: resolved.effort.value,
          ...(schema !== undefined ? { schema } : {}),
          grant: stepGrant,
          worktree: { ...worktree, branch: assigned.branch },
          interaction: request.interaction ?? "autonomous",
          timeoutMs: timeoutMs ?? 60_000,
          attachments: [],
          options: call.opts,
          workerEnv: workerEnvAttempt,
        };
        // A fenced-capture writer (spec 7.3/7.4): resolve and TRUSTED-side clamp the
        // write request (permitted paths/kinds + pinned checker) BEFORE dispatch. A
        // writer whose call declares neither an enforceable scope nor a runnable checker
        // is refused fail-closed here (admission requires both). Pure validation — the
        // assignment is journaled only on a LIVE dispatch (after the replay-cache check),
        // so a cached-replay prefix never opens a commit journal.
        let writeRequest: WriteRequest | undefined;
        if (driver.requiresFencedCapture && stepGrant.level !== "read-only") {
          try {
            writeRequest = this.resolveWriteRequest(call, stepGrant, callIdentity, redact);
            if (schema !== undefined) {
              const selection = writerOutputRung(driver, req, confinedLaunch
                ? confinedPreContext(confinedLaunch, driver, req, {
                    hostOS: this.opts.hostOS ?? (process.platform === "win32" ? "windows" : process.platform), workRoot: this.opts.workRoot,
                  })
                : undefined);
              if (selection === undefined) {
                throw controlError("writer-output-unverified", "The writer route has no verified structured output rung.",
                  "Select a route that attests the structured output rung before dispatch.");
              }
              writeRequest = { ...writeRequest, schema, outputSource: selection };
            }
          } catch (err) {
            if (err instanceof ControlError) { runRefusal = new ControlError(redactEnvelope(err.envelope, redact)); throw runRefusal; }
            throw err;
          }
        }
        // A confined route's preflight receives the TRUSTED pre-dispatch context (review B3):
        // the host, work root, model, the operator's route probe evidence and the run's
        // credential inspector, so a provisioned shipping adapter is judged on its real
        // evidence. A named fallback peer's checks depend on the issued descriptor and its
        // fallback authorization, so it is judged after establishment instead (below); every
        // confined route is preflighted again there with the full production context.
        const refusal = confinedLaunch
          ? (driver.routeIdentity === undefined ? driver.preflight?.(req, {
              ...confinedPreContext(confinedLaunch, driver, req, {
                hostOS: this.opts.hostOS ?? (process.platform === "win32" ? "windows" : process.platform), workRoot: this.opts.workRoot,
              }),
              redactor: state.redactor,
            }) : undefined)
          : driver.preflight?.(req);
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
        // prompt, model, effort, schema, options, driver id/version, the worktree base
        // AND the effective step grant (B7/spec 6.1) — so a result produced under a
        // different (e.g. broader) grant is never reused for a narrower execution.
        const digestInput = {
            prompt: call.prompt,
            model: resolved.model.value,
            effort: resolved.effort.value,
            options: replayOptions(call.opts),
            attachments: req.attachments,
            driver: driver.id,
            driverVersion: driver.version,
            worktreeBase: worktree.baseCommit,
            grant: grantCanonicalString(stepGrant),
            args: request.args,
            position: call.position,
        };
        const inputsHash = replayInputDigest(digestInput);
        const admitLive = (id: string): void => {
          try {
            budgetReplay?.handoff();
            if (ledger) ledger.requireAdmission(admission(id));
          } catch (error) {
            if (error instanceof BudgetRefusalError) writeDurableJson(refusalFile, { opId: id, digest: inputsHash });
            revokeAttempt();
            throw error;
          }
        };

        // Strict-prefix replay: before divergence, a recorded settle whose inputs
        // match returns from cache with ZERO new dispatch, released in RECORDED
        // settlement order (so a parallel race resolves identically on replay).
        if (replay && !diverged) {
          const cached = cache.get(callIdentity);
          const recorded = cached?.dispatch;
          // A peer call's recorded result is reusable ONLY with its durable observed-family
          // decision (spec 11): a recorded refusal replays as a refusal (zero dispatch, the
          // value is never released); an acceptance replays with its recorded stamp, and only
          // for the same resolved family. Without a decision the result is never reused.
          const peerDecision = resolvedFamily && recorded ? this.recordedCrossModel(dir, recorded.opId) : undefined;
          const peerReusable = !resolvedFamily || (peerDecision !== undefined && (peerDecision.refusal !== undefined ||
            peerDecision.stamp[CROSS_MODEL_STAMP_FIELDS.resolvedFamily] === resolvedFamily));
          const matchingResult = peerReusable && cached && recorded?.inputDigest === inputsHash && replayInputDigest({
            ...digestInput, prompt: recorded.prompt, model: recorded.model, effort: recorded.effort,
            options: replayOptions(recorded.options), attachments: recorded.attachments, driver: recorded.driver,
            driverVersion: recorded.driverVersion, worktreeBase: recorded.worktree?.baseCommit,
          }) === recorded.inputDigest;
          // The budget cursor only MATCHES a recorded decision (spec 6.4): it never admits.
          // A recorded refusal replays with zero dispatch; a recorded reservation is the one
          // the cached op already consumed, so nothing new is admitted; a miss ends the
          // cached budget prefix and later reads hand off to the live ledger on their own.
          if (budgetReplay && (matchingResult || historicalRefusal?.digest === inputsHash)) {
            const recordedAdmission = budgetReplay.matchAdmission(admission(matchingResult ? recorded!.opId : historicalRefusal!.opId));
            if (recordedAdmission.kind === "match" && !recordedAdmission.decision.admitted) {
              revokeAttempt();
              throw new BudgetRefusalError(recordedAdmission.decision.reason);
            }
          }
          // A matching recorded result dispatches nothing and so needs no admission: its
          // original reservation and debit stand once on the tape (zero double charge).
          if (matchingResult) {
            await replayGate.release(callIdentity);
            settlementOrder.push(recorded!.opId);
            // A cached replay dispatches no worker, so this attempt's credential is
            // never handed to one; revoke it immediately rather than leave it live.
            revokeAttempt();
            if (resolvedFamily) {
              if (cached.outcome !== "value" || !peerDecision || peerDecision.refusal !== undefined) return { ok: false };
              const reused = scrubFamilyStamps(cached.value);
              return { ok: true, value: reused && typeof reused === "object" && !Array.isArray(reused)
                ? { ...(reused as Record<string, unknown>), ...peerDecision.stamp } : reused };
            }
            return cached.outcome === "value" ? { ok: true, value: scrubFamilyStamps(cached.value) } : { ok: false };
          }
          diverged = true;
          // From the first changed/undispatched call on, nothing further is cached,
          // so the gate must stop waiting on it and release what has registered.
          replayGate.diverge();
        }

        const predecessor = completedEffects.get(callIdentity);
        if (predecessor) {
          // A previously COMMITTED writer in a strict-prefix-invalidated suffix blocks
          // dependent work for explicit resolution (spec 6.1): it is never silently re-run
          // or reused. Only the authenticated human approval of a NEW, distinct replacement
          // operation bound to the revised inputs, grant, scope, checker and expected base
          // (spec 9.3) releases one, on its OWN assignment cut from the expected base (the
          // superseded commit is excluded), verified before any dependent reader proceeds.
          const replacement = writeRequest
            ? await this.authorizeWriterReplacement(state, {
                opId: predecessor, callIdentity, inputsHash, stepGrant, write: writeRequest, base: worktree.baseCommit,
              })
            : undefined;
          if (!replacement || replacement.kind !== "approved") {
            blockedOps.push(predecessor);
            throw replacement?.kind === "pending"
              ? controlError("replacement-approval-required",
                  `the committed writer ${predecessor} is superseded; the replacement ${replacement.opId} awaits authorized approval`,
                  "approve the pending replacement operation for this exact revision, then resume")
              : replacement?.kind === "denied"
                ? controlError("replacement-denied", `the replacement ${replacement.opId} was denied`,
                    "resolve the superseded writer explicitly or start a new run")
                : controlError("replay-diverged", "the completed effect has a different execution identity",
                    "resolve the operation explicitly or start a new run");
          }
          revokeAttempt(); // the superseded attempt's credential never reaches a worker
          try {
            admitLive(replacement.opId);
            const reply = await this.dispatchReplacementWriter(state, {
              request, callIdentity, position: call.position, replacement, supersedes: predecessor, driver,
              req: { ...req, ...(outputTokenCap !== undefined ? { outputCap: outputTokenCap } : {}) }, stepGrant,
              write: writeRequest!, schema, timeoutMs, model: resolved.model.value, effort: resolved.effort.value,
              inputsHash, worktree, scheduler, treeId, timings, createOptions: opts,
              nextPosition: () => {
                settlementOrder.push(replacement.opId);
                return settlementCounter++;
              },
            });
            if (!reply.ok || !writerRecovery.publishedCommitOf(this.commitJournalPath(runId, replacement.opId),
              this.repoDir(), state.redactor)) {
              blockedOps.push(predecessor);
              throw controlError("replacement-unresolved", "The replacement did not publish a verified effect.",
                "Resolve the replacement before proceeding with dependent work.");
            }
            return unstamped(reply);
          } catch (err) {
            if (err instanceof InjectedFault) {
              faulted = err;
              throw err;
            }
            // A failed replacement leaves the committed position unresolved.
            if (!blockedOps.includes(predecessor)) blockedOps.push(predecessor);
            throw err;
          }
        }

        // Policy approval gate (spec 9.3): a call that requires human approval raises a
        // gate bound to THIS live operation + the exact run revision BEFORE any dispatch
        // and suspends until an authenticated human decides. Zero dispatch while pending
        // and on denial; exactly one dispatch on approval. The gate is only raised on a
        // LIVE call (after the replay cache check), so a replayed prefix never re-gates.
        if (call.opts["requireApproval"] === true) {
          const gateId = `${opId}-gate`;
          const raised = this.pendingDecisions.suspend({
            runId, opId, revision: state.revision,
            target: { kind: "approval-gate", gateId },
            evidence: this.safeEvidence(state, { opId, outcome: "failure", usage: {}, sideEffect: "none",
              outputSource: "text", raw: {}, failure: makeErrorEnvelope({ code: "approval-required",
                message: `the call ${callIdentity} requires approval before dispatch`, remediation: "approve or deny the gate", retriable: false }) }),
            capabilityDigest: state.capability.digest,
          });
          // Show the gate on the card when it is RAISED (spec 9.2/9.3), before the
          // decision arrives, and notify any live waiting `result` of it.
          state.observed.pending = this.pendingDecisions.pendingItem(opId);
          this.notifyWatchers(state);
          const outcome = await raised;
          this.refreshPending(state);
          if (outcome.kind !== "approved") {
            // Denied (or stopped): zero dispatch. Settle the call as denied and revoke
            // this attempt's credential (the finally below is not reached on this path).
            const denied = makeErrorEnvelope({ code: "approval-denied", message: "the gated work was denied",
              remediation: "re-request with authority", retriable: false });
            settlementOrder.push(opId);
            this.writeSettleFailure(state, { opId, outcome: "failure", usage: {}, sideEffect: "denied",
              outputSource: "text", raw: {} }, denied, settlementCounter++);
            revokeAttempt();
            return { ok: false };
          }
        }

        // Live dispatch under the concurrency cap (queues when saturated; a queued
        // acquire is refused once the tree is stopped, spec 6.6, F10/F21).
        const queuedAt = now();
        admitLive(opId);
        if (outputTokenCap !== undefined) req = { ...req, outputCap: outputTokenCap };
        const release = await scheduler.acquire(treeId);
        const startedAt = now();
        timings.push({ opId, queuedAt, startedAt });
        let confined: ConfinedAttempt | undefined;
        try {
          if (runRefusal || blockedOps.length) throw runRefusal ?? new Error("replay blocked");
          if (!writeRequest && !assigned.checkoutPresent) {
            checkoutReady ??= this.worktrees.restore(assigned, opts);
            await checkoutReady;
          }
          // Once a revoked writer has tainted the run's checkout, this operation is
          // dispatched in a FRESH checkout of the base (spec 6.6), never the one the
          // closed attempt may still write; an untainted run keeps its checkout.
          const privateWriter = writeRequest ? await this.worktrees.create({
            ...opts, task: writerTask(opId), baseCommit: worktree.baseCommit,
          }) : undefined;
          const checkout = privateWriter?.binding ?? await this.writerDeadlines.checkoutFor(runId, worktree, this.repoDir());
          const branch = privateWriter?.branch ?? assigned.branch;
          // A FRESH checkout cut after a taint is recorded durably in the dispatch record
          // (its directory name), so a resume binds this op to it, never the tainted one.
          const freshCheckout = !privateWriter && checkout.path !== worktree.path &&
            path.dirname(checkout.path) === path.dirname(worktree.path) && FRESH_CHECKOUT_NAME.test(path.basename(checkout.path))
            ? path.basename(checkout.path) : undefined;
          if (scheduler.isAborted(treeId)) {
            if (privateWriter) await this.worktrees.remove(this.repoDir(), checkout.path);
            throw new SchedulerAborted(treeId);
          }
          req = { ...req, worktree: { ...checkout, branch } };
          const dispatchRecord: JournalRecord = {
            kind: "dispatch",
            opId,
            callIdentity,
            driver: driver.id,
            driverVersion: driver.version,
            model: resolved.model.value,
            effort: resolved.effort.value,
            prompt: call.prompt,
            options: { ...replayOptions(call.opts), ...(privateWriter ? { [WRITER_BRANCH_OPTION]: branch } : {}),
              ...(freshCheckout ? { [FRESH_CHECKOUT_OPTION]: freshCheckout } : {}) },
            attachments: [],
            worktree: checkout,
            // The grant-bound strict-prefix input identity (spec 6.1), computed above
            // under THIS dispatch's effective step grant. Persisting it means a resume
            // under a narrowed ceiling reconstructs the recorded identity from disk
            // (loadReplay) instead of recomputing it under the current grant — so a
            // position whose step grant lost a tool diverges (F43/F12), while an
            // unchanged position stays a cache hit.
            inputDigest: inputsHash,
          } as JournalRecord;
          // Written BEFORE dispatch; a fault here stops the op reaching the driver.
          journal.appendSync(dispatchRecord);
          // Bind the live op to its owning route's declared metering and admitted cap, so
          // its settlement is accounted as a charge, a telemetry loss or zero spend (6.3).
          if (ledger) {
            this.bindMetering(state, opId, driver, outputTokenCap ?? null);
            if (writeRequest) this.metering.holdForInspection(opId);
          }

          const nextPosition = () => {
            settlementOrder.push(opId);
            return settlementCounter++;
          };

          // A fenced-capture writer: bind its assignment durably BEFORE dispatch (spec
          // 7.3 step 1) in a tagged commit journal over the trusted repository, so the
          // supervisor — never the worker — owns the permitted scope and pinned checker.
          let writerBinding: WriterBinding | undefined;
          if (writeRequest) {
            writerBinding = this.bindWriterAssignment({
              runId, opId, attemptId: req.attemptId, driver, stepGrant,
              prompt: call.prompt, model: resolved.model.value, effort: resolved.effort.value,
              write: writeRequest, worktree: checkout, branch, repository: this.repoDir(),
              position: call.position, redactor: this.writerRedactor(state), ...(timeoutMs !== undefined ? { timeoutMs } : {}),
            });
          }

          // Confined dispatch (spec 7.2, Decision 5): establish this attempt's worker
          // through the trusted launcher AFTER its durable assignment is bound and
          // BEFORE the driver is called. A refusal is recorded as this op's settled
          // failure and rejects the run fail-closed (zero workers launched).
          let driverContext: DriverContext | undefined;
          if (confinedLaunch) {
            const deadlineAt = writerBinding?.assignment.deadlineAt ?? Date.now() + (timeoutMs ?? 6 * 60 * 60 * 1000);
            const assignment = writerBinding?.assignment ?? readOnlyAssignment({
              runId, opId, attemptId: req.attemptId, branch, base: checkout.baseCommit,
              inputDigest: "sha-256:" + inputsHash, deadlineAt, runIncarnation: this.runIncarnation(),
            });
            const outputSource = writeRequest?.outputSource ?? (schema === undefined ? "text" : writerOutputRung(driver, req) ?? "native");
            const refuseConfined = (envelope: ErrorEnvelope): never => {
              this.writeSettleFailure(state, { opId, outcome: "failure", usage: {}, sideEffect: "none", outputSource: "text", raw: {} },
                envelope, nextPosition());
              runRefusal = new ControlError(redactEnvelope(envelope, redact));
              throw runRefusal;
            };
            // The provider-acceptance recovery plan (spec 3.1, F41) is bound BEFORE the
            // worker is established: with the route's verified probe report the dispatch
            // and any provider key are persisted and every backend handle is checkpointed;
            // an unprobed route records its probe prerequisite (never a pass); evidence
            // that does not verify refuses the dispatch.
            let recoveryPlan: ProviderRecoveryPlan | undefined;
            const selected = confinedRouteOf(confinedLaunch, driver, req);
            if (selected) {
              try {
                recoveryPlan = prepareProviderRecovery({
                  runDir: dir, runId, position: call.position, driver, request: req, route: selected.route, stepGrant, outputSource,
                  deadlineAt, evidence: selected.recovery, redactor: this.writerRedactor(state),
                  capabilityDigest: state.capability.digest, entrypoint: state.entrypoint,
                });
              } catch (err) {
                if (err instanceof ControlError) refuseConfined(err.envelope);
                throw err;
              }
              if (recoveryPlan.kind === "prepared" && recoveryPlan.requestKey !== undefined) {
                req = { ...req, requestKey: recoveryPlan.requestKey };
              }
            }
            const established = await establishConfinedWorker({
              launch: confinedLaunch, driver, request: req, assignment, stepGrant, outputSource,
              runDir: dir, hostOS: this.opts.hostOS ?? (process.platform === "win32" ? "windows" : process.platform),
              workRoot: this.opts.workRoot, redactor: state.redactor,
            });
            if (!established.established) refuseConfined(established.error.envelope);
            const attempt = (established as Extract<typeof established, { established: true }>).attempt;
            confined = attempt;
            // Attach the launcher's verified confinement to the request (the transport's
            // `open` admits only this exact descriptor) and use the returned fence source
            // as the writer's independent witness (replacing the unestablished `undefined`).
            req = { ...req, confinement: attempt.confinement.spawn };
            if (writerBinding) writerBinding = { ...writerBinding, fenceSource: attempt.fenceSource };
            driverContext = attempt.context;
            if (recoveryPlan?.kind === "prepared") {
              // Every locator the driver reports is checkpointed durably on the plan's
              // tagged journal (bound to the route's mapping) before it is acknowledged.
              const plan = recoveryPlan;
              const local = attempt.context.onBackendHandle?.bind(attempt.context);
              driverContext = { ...attempt.context, onBackendHandle: (handle) => { plan.onBackendHandle(handle); local?.(handle); } };
            }
            // The descriptor-dependent checks run against the ESTABLISHED context (review
            // B3): the issued descriptor, the fallback authorization and the route evidence.
            // A refusal here is journaled and the worker is never opened or dispatched.
            const late = driver.preflight?.(req, driverContext);
            if (late) refuseConfined(late);
          }
          if (writerBinding) {
            // Register the live attempt with the deadline/stop lifecycle (spec 6.6, F29).
            this.writerDeadlines.register({ runId, opId, driverId: driver.id, binding: writerBinding,
              checkout: checkout.path, grant: stepGrant });
          }

          const callPhase = typeof call.opts["phase"] === "string" && call.opts["phase"].trim() !== "" ? call.opts["phase"] : undefined;
          if (callPhase && !observed.phases?.includes(callPhase)) observed.phases?.push(callPhase);
          observed.activeOps.set(opId, { driver, driverId: driver.id, model: resolved.model.value, effort: resolved.effort.value,
            ...(confined ? { abort: confined.abort } : {}), ...(callPhase ? { phase: callPhase } : {}) });
          this.notifyWatchers(state);
          observed.lastResolved = { driverId: driver.id, model: resolved.model.value, effort: resolved.effort.value };

          const crossModel = resolvedFamily && familyResolver ? { resolver: familyResolver, family: resolvedFamily as ModelFamily } : undefined;
          const effectCtx: EffectDispatch = { request, callIdentity, opId, branch,
            ...(writerBinding ? { writer: writerBinding } : {}), ...(crossModel ? { crossModel } : {}) };
          if (writerBinding) {
            // A peer writer's reply is stamped (and its family decided) inside the
            // settlement, before any capture; every other writer reply is unstamped.
            const written = await this.dispatchFencedWriter(state, driver, req, timeoutMs, schema, nextPosition, effectCtx, revokeAttempt,
              driverContext);
            return crossModel ? written : unstamped(written);
          }

          // Deadline (spec 6.6, 4.3, F39/F29): race the dispatch against the step
          // deadline. On expiry the CALL resolves to null independently of the
          // worker's effect, the owning driver is asked to cancel, and the late
          // result is ignored (never settled, cached or promoted).
          const raced =
            timeoutMs === undefined
              ? { kind: "settled" as const, settlement: await dispatchWith(driver, req, driverContext) }
              : await this.raceDeadline(driver, req, timeoutMs, driverContext);
          if (raced.kind === "error") throw raced.error;
          if (raced.kind === "timeout") {
            await this.onDeadline(state, driver, req, nextPosition, raced.late);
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
            return unstamped(await this.suspendForQuestion(state, req, settlement, schema, nextPosition));
          }

          const reply = await this.settle(state, settlement, schema, nextPosition, effectCtx);
          // The runtime's observation (and a reviewing turn's receipt) is minted only for a
          // DURABLY accepted turn: a refused peer result never reaches here as `ok`.
          if (reply.ok) this.recordObservation(state, { opId, callIdentity, driver, route: confined?.confinement.spawn.route,
            observedModel: settlement.observedModel, options: call.opts });
          // Spec 11: a peer call's family was decided from the TRANSPORT-observed model and
          // persisted inside the settlement; its delivered value carries that stamp.
          if (crossModel) return reply;
          if (!reply.ok || !resolvedFamily) return unstamped(reply);
          const observedFamily = families?.observe({ runId, opId, driverId });
          return { ok: true, value: stampFamily(reply.value, resolvedFamily, observedFamily) };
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
            // Only an unprovisioned boundary is "unavailable" (a runner prerequisite); a
            // binding the launcher refused (wrong descriptor, route, executable or output)
            // is a `failed` defect and never reported as provisioning (review M7).
            runRefusal = controlError(
              err.envelope.code === "launcher-boundary-unprovisioned" ? "execution-boundary-unavailable" : "execution-boundary-failed",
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
          // Revoke this attempt's child credential on settlement/timeout: a finished or
          // timed-out worker can no longer create children (B6, spec 9.4).
          revokeAttempt();
          // A confined attempt closes its context and observes its issued fence once (a
          // terminated job releases the launcher's identity and broker lease).
          if (confined) void confined.finish();
          if (ledger) this.metering.timedOut(ledger, opId);
          // A revoked writer still pending inspection keeps its capacity until it is
          // fenced and inspected (spec 6.6); every other op returns its slot now.
          if (!this.writerDeadlines.holdSlot(opId, release)) release();
        }
      },
      // Child workflow (spec 4.1, 6.6, F21/F22): one nesting level. The child SHARES
      // this run's scheduler + run tree + admission, so the concurrency pool and the
      // per-tree agent cap are atomic across the tree. The child's sandbox runs at
      // depth 1, so it is denied `workflow()` (the one-nesting-level rule).
      workflow: async (call): Promise<AgentReply> => {
        if (runRefusal || blockedOps.length) throw runRefusal ?? new Error("replay blocked");
        if (state.nestingDepth >= MAX_NESTING_DEPTH) return { ok: false }; // defence in depth
        // B5: resolve the CHILD's effective grant from an optional `permissions`
        // narrowing on the workflow() call, so a child run never inherits broader
        // authority than its narrowed scope (spec 7.6/9.6). An absent narrowing keeps
        // the parent run grant.
        let childGrant: Grant;
        try {
          childGrant = this.resolveStepGrant(resolvedGrant, call.opts["permissions"]);
        } catch (err) {
          if (err instanceof ControlError) { runRefusal = new ControlError(redactEnvelope(err.envelope, redact)); throw runRefusal; }
          throw err;
        }
        const { runId: childRunId } = this.allocateRunDir();
        const childResult = await this.run(
          {
            script: call.script,
            scriptId: `${request.scriptId}#child-${call.callIndex}`,
            args: call.args,
            driverId: request.driverId,
            callerGrant: childGrant,
            requestedGrant: childGrant,
            parentRunId: runId,
            childCredentialDigest: childCredential.digest,
            runId: childRunId,
            scheduler,
            treeId,
            nestingDepth: state.nestingDepth + 1,
            ...(request.interaction ? { interaction: request.interaction } : {}),
            // Carry the resolved routing settings across the child boundary (spec 6.5,
            // review #889): the default profile, the host-inherited model/effort and the
            // named profiles, so a child resolves and RECORDS the same harness/model/
            // effort the author selected rather than falling back to the run default.
            // Carry the resolved routing settings across the child boundary (spec 6.5,
            // review #889): the default profile, the host-inherited model/effort and the
            // named profiles, so a child resolves and RECORDS the same harness/model/
            // effort the author selected rather than falling back to the run default.
            ...(request.profile ? { profile: request.profile } : {}),
            ...(request.hostInherited ? { hostInherited: request.hostInherited } : {}),
            ...(request.profiles ? { profiles: request.profiles } : {}),
            // Join the parent's shared turn (spec 6.6, F21): the child's token admissions
            // and worker debits count against the SAME tree-wide budget ledger, so a
            // child's spend exhausts the shared turn and the next tree dispatch is refused.
            ...(request.turnIdentity ? { turnIdentity: request.turnIdentity, budgetTotal: request.budgetTotal } : {}),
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
      flushGroupOutcomes();
      if (runRefusal) return await this.failClosedRefusal(state, precedence, runRefusal);
      if (err instanceof InjectedFault || faulted) {
        return this.interrupted(state, precedence, settlementOrder, timings);
      }
      throw err;
    }
    flushGroupOutcomes();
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
    this.writeReport(state, { status, precedence, meta,
      ...(status === "completed" ? { value: sandboxResult.value } : {}),
      ...(sandboxResult.error ? { error: redact(sandboxResult.error) } : {}) });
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
      logs: logRelay.map((line) => [...line]),
    };
  }

  /**
   * Record the runtime's own observation of a settled turn (spec 11, 15.4): the
   * TRANSPORT-observed model, the route and the digest of the journaled settle record;
   * for a reviewing turn, mint its review receipt. Best-effort for the run (an
   * observation write never fails a settled call), and a no-op when the transport
   * reported no model.
   */
  private recordObservation(state: RunState, input: {
    opId: string; callIdentity: string; driver: AgentDriver; route: string | undefined;
    observedModel: string | undefined; options: Readonly<Record<string, unknown>>;
  }): void {
    if (typeof input.observedModel !== "string" || input.observedModel.trim() === "") return;
    try {
      recordTurnObservation({
        dir: state.dir, runId: state.runId, opId: input.opId, callIdentity: input.callIdentity,
        driver: input.driver, route: input.route ?? (input.driver.launch === "in-process" ? "in-process" : input.driver.id),
        observedModel: input.observedModel, records: state.journal.readAll(),
        ...(this.opts.modelFamilyResolver ? { resolver: this.opts.modelFamilyResolver } : {}),
      });
    } catch { /* the observation is evidence for later verification; its absence verifies nothing */ }
  }

  /**
   * Durably record the cross-model DECISION (stamp and refusal) of a settled peer call
   * BEFORE its settlement is journaled or its effect captured (spec 11). It is the
   * evidence replay enforces, so it is fail-closed: a decision that cannot be recorded
   * refuses the acceptance (the throw is handled by the caller as a refusal).
   */
  private recordCrossModel(state: RunState, opId: string, observation: { readonly stamp: unknown; readonly refusal?: string }): void {
    writeDurableJson(path.join(state.dir, "cross-model", `${opId}.json`), {
      opId, stamp: observation.stamp, ...(observation.refusal ? { refusal: observation.refusal } : {}),
    });
  }

  /** The recorded cross-model decision of an op, if one is durable and well-formed. */
  private recordedCrossModel(dir: string, opId: string): { readonly stamp: Record<string, unknown>; readonly refusal?: string } | undefined {
    if (!/^[A-Za-z0-9._-]+$/.test(opId)) return undefined;
    const row = readJsonIfPresent<{ opId?: unknown; stamp?: unknown; refusal?: unknown }>(path.join(dir, "cross-model", `${opId}.json`));
    if (!row || row.opId !== opId || !row.stamp || typeof row.stamp !== "object" || Array.isArray(row.stamp)) return undefined;
    if (row.refusal !== undefined && typeof row.refusal !== "string") return undefined;
    return { stamp: row.stamp as Record<string, unknown>, ...(typeof row.refusal === "string" ? { refusal: row.refusal } : {}) };
  }

  /**
   * Decide a peer call's observed family from the TRANSPORT-observed model and persist
   * the decision (spec 11), before anything of the settlement is journaled, cached or
   * published. Returns the stamped value to deliver, or `refused` (the decision could not
   * be made or recorded, or the observed family is unknown or differs).
   */
  private decideCrossModel(state: RunState, opId: string, value: unknown, observedModel: string | undefined,
    binding: NonNullable<EffectDispatch["crossModel"]>): { readonly refused: false; readonly value: unknown } | { readonly refused: true; readonly code: string } {
    const stamped = stampObservedReply(value, binding.resolver, binding.family, observedModel);
    try {
      this.recordCrossModel(state, opId, stamped.observation);
    } catch {
      return { refused: true, code: "observed-family-unrecorded" };
    }
    return stamped.observation.refusal ? { refused: true, code: stamped.observation.refusal } : { refused: false, value: stamped.value };
  }

  /** The settled failure of a peer call whose observed-family decision refused it (spec 11). */
  private crossModelFailure(code: string): ErrorEnvelope {
    return makeErrorEnvelope({ code: "cross-model-refused", message: `the peer result was refused (${CROSS_MODEL_REFUSAL_PREFIX}${code})`,
      remediation: "route the peer call to a model of the declared different family; the refused result is never released", retriable: false });
  }

  /**
   * The review receipt the runtime minted for a reviewing turn (spec 15.4), authenticated
   * by the run capability; `undefined` when the turn minted none (no observed model, no
   * candidate binding, no verdict, or a family the trusted resolver does not know).
   */
  reviewReceiptOf(runId: string, capabilityToken: string, opId: string): ReviewReceipt | undefined {
    if (!this.verifyRunCapability(runId, capabilityToken)) {
      throw controlError("unauthorized", "the run capability is missing or wrong; the review receipt is refused",
        "present the run capability delivered at run creation");
    }
    if (!/^[A-Za-z0-9._-]+$/.test(opId)) return undefined;
    return readJsonIfPresent<ReviewReceipt>(reviewReceiptPath(runDir(this.opts.workRoot, runId), opId));
  }

  /**
   * Revoke every child-creation credential a previous execution of `runId` minted in
   * this supervisor: the run-level child credential and any still-live per-attempt
   * credential (spec 9.4, plan 1.1 item 9a). Idempotent.
   */
  private revokeExecutionCredentials(runId: string): void {
    const previous = this.childCredentialsByRun.get(runId);
    if (previous) {
      this.credentials.revokeChildCredential(previous.digest);
      this.childCredentialsByRun.delete(runId);
    }
    const prior = this.runs.get(runId);
    for (const digest of [...(prior?.attemptCredentials ?? [])]) {
      this.credentials.revokeChildCredential(digest);
      prior!.attemptCredentials.delete(digest);
    }
  }

  /**
   * Mint a fresh capability, or restore the stable one on replay. A resume is
   * authenticated by the PRESENTED capability (verified against the persisted digest):
   * the supervisor restores the in-memory capability only for a resume driven by a
   * caller that already presented a matching token, so it re-registers the same token.
   * The bearer is NEVER recovered from the run id or a persisted token file — knowing
   * the id is not authority (spec 8.1).
   */
  private capabilityFor(runId: string, isReplay: boolean, presentedToken?: string): RunCapability {
    const inMemory = this.runs.get(runId)?.capability;
    if (inMemory) return inMemory;
    if (isReplay && presentedToken) {
      const digest = readJsonIfPresent<{ digest: string }>(this.capabilityPath(runId))?.digest;
      if (digest && digestsEqual(digest, digestToken(presentedToken))) {
        return { runId, token: presentedToken, digest };
      }
    }
    return mintRunCapability(runId);
  }

  /**
   * Persist the capability DIGEST (a verifier, never the bearer) and the run request
   * durably. A fresh supervisor instance authenticates a resume against this digest
   * by VERIFYING the presented capability; it can never reconstruct the bearer from
   * durable state (spec 8.1 — the owner token is no longer persisted).
   */
  private persistRunState(runId: string, request: RunRequest, capability: RunCapability): void {
    writeDurableJson(this.capabilityPath(runId), { runId, digest: capability.digest });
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
      ...(request.turnIdentity ? { turnIdentity: request.turnIdentity } : {}),
      ...(request.budgetTotal !== undefined ? { budgetTotal: request.budgetTotal } : {}),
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

  // --- Shared-turn budget: durable observations + usage charging (spec 6.2-6.4) ---

  /**
   * The tagged budget-observation journal for a run tree's shared turn. It lives in its
   * OWN subdirectory so it holds an independent run lock: budget reads and appends never
   * contend with the (same-dir) main run journal, and a non-recording snapshot still
   * reads after the run released its main lock (the status card after completion).
   */
  private budgetJournalPath(dir: string): string {
    return path.join(dir, "budget", "journal.jsonl");
  }

  /** The digest `checkSequence` validates a tagged header's args identity against. */
  private taggedDigest(value: unknown): string {
    return "sha-256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");
  }

  /**
   * The trusted usage adapter the standalone turn ledger charges through. It
   * authenticates ONLY a reading this supervisor itself minted from an observed
   * settlement (identity-checked against `issuedUsageReadings`), so no worker-authored
   * payload is ever accepted as a cumulative counter (spec 6.3 fail-closed).
   */
  private usageAuthenticator(): (evidence: unknown, identity: string) => SourceReading {
    return (evidence: unknown): SourceReading => {
      if (!evidence || typeof evidence !== "object" || !this.issuedUsageReadings.has(evidence)) {
        throw new Error("Unauthenticated worker usage reading");
      }
      return evidence as SourceReading;
    };
  }

  /**
   * Open (or reuse) the shared-turn `BudgetLedger` for a run, backing it with a durable
   * tagged budget-observation journal so the ordered reads, reservations and debits the
   * script observed survive a crash and replay (spec 6.4, F30/F44). The first run to
   * join the turn opens it and (if absent) writes the tagged budget header; siblings and
   * children reuse the same authority over the same journal.
   */
  private openTurnLedger(
    request: RunRequest, runId: string, dir: string, treeId: string,
    redactor: Redactor, resolvedGrant: Grant, capability: RunCapability, sameRun: boolean,
  ): BudgetLedger {
    const identity = request.turnIdentity!;
    const ownerFile = path.join(dir, "budget-owner.json");
    const savedOwner = readJsonIfPresent<{ identity: string; owner: string }>(ownerFile);
    if ((existsSync(ownerFile) && (!savedOwner || savedOwner.identity !== identity || !isRunId(savedOwner.owner))) ||
        (sameRun && !savedOwner && !existsSync(this.budgetJournalPath(dir)))) {
      throw new Error("The original budget ledger owner could not be verified");
    }
    const owner = this.budgetOwners.get(identity) ?? savedOwner?.owner ?? runId;
    if (savedOwner && savedOwner.owner !== owner) throw new Error("The budget ledger owner changed");
    let ledger: BudgetLedger;
    if (this.admissionOwner.has(identity)) {
      ledger = this.admissionOwner.authorityFor(identity);
    } else {
      const total = request.budgetTotal ?? null;
      const budgetPath = this.budgetJournalPath(runDir(this.opts.workRoot, owner));
      // No lock owner: the budget journal self-locks its own subdirectory per operation,
      // so it never contends with the main run journal and a snapshot reads after the run.
      createRunScopedDirectory(path.dirname(budgetPath));
      const budgetJournal = new Journal(budgetPath, undefined, undefined, redactor);
      if (!existsSync(budgetPath)) {
        if (owner !== runId) throw new Error("The original budget journal is missing");
        budgetJournal.appendSync({
          kind: "run-open", format: "afw-journal/phase-1", runId,
          budget: { mode: "standalone", total, identity },
          args: null, argsIdentity: this.taggedDigest(null),
          script: { id: request.scriptId, hash: "sha-256:" + sha256(request.script) },
          callerGrant: resolvedGrant, projectPolicy: resolvedGrant, resolvedGrant,
          runCapabilityDigest: capability.digest,
        } as unknown as JournalRecord);
      }
      const header = budgetJournal.readAll()[0] as Extract<JournalRecord, { kind: "run-open"; format: string }> | undefined;
      if (header?.kind !== "run-open" || !("format" in header) || header.runId !== owner ||
          header.budget?.identity !== identity || header.budget.total !== total || header.budget.mode !== "standalone") {
        throw new Error("The original budget journal does not match this turn");
      }
      ledger = this.admissionOwner.open({
        mode: "standalone", identity, total,
        store: new JournalAdmissionStore(budgetJournal),
        authenticate: this.usageAuthenticator(),
      });
    }
    this.budgetOwners.set(identity, owner);
    if (!savedOwner) writeDurableJson(ownerFile, { identity, owner });
    if (owner !== runId && !this.admissionOwner.ownsRun(identity, owner)) this.admissionOwner.registerRoot(identity, owner);
    if (request.parentRunId) this.admissionOwner.registerChild(identity, runId, request.parentRunId);
    else this.admissionOwner.registerRoot(identity, runId, treeId);
    return ledger;
  }

  /**
   * Charge an observed settlement's cumulative output-token usage to the shared-turn
   * ledger once (spec 6.3/6.4). The token count is read from the trusted settlement
   * `usage.outputTokens`; a settlement that reports no numeric count charges nothing (a
   * driver with no token meter leaves spend at zero). Only a LIVE dispatch reaches here,
   * so a replayed cached settle never re-charges — the live debit is new work alone.
   */
  private chargeUsage(ledger: BudgetLedger, runId: string, opId: string, usage: Record<string, unknown>): void {
    // Delegated to the per-route metering (spec 6.3, F27/F39): a numeric count is charged
    // once and the unused cap reservation returned; on a route that declared `metered`, a
    // settlement without a valid count is telemetry LOSS (the source faults and admission
    // closes until verified recovery); an unmetered route keeps zero spend, never a fault.
    this.metering.account(ledger, runId, opId, usage, (fields) => this.mintUsageReading(fields));
  }

  private bindMetering(state: RunState, opId: string, driver: AgentDriver, cap: number | null): void {
    const identity = state.ledger!.identity;
    const metered = routeMetering(driver).metered;
    writeDurableJson(path.join(state.dir, "metering", `${opId}.json`), { identity, opId, driver: driver.id,
      driverVersion: driver.version, metered, cap });
    this.metering.bind({ identity, runId: state.runId, opId, driver, metered, cap });
  }

  /**
   * This run's operations that are no longer the current op of their call (spec 6.1,
   * 6.4): an earlier generation after a revision, or a writer an approved replacement
   * superseded. The budget cursor skips their recorded admissions instead of treating
   * them as the end of the cached prefix. An op qualifies only when its call has a cached
   * op, it is not that cached op, and it is not the call's latest recorded admission (a
   * later refusal stays the call's current decision). The ops of a call with no cached op
   * stay as boundaries. A legacy dispatch row maps an op to its call (this also covers a
   * replacement op id); otherwise the positional prefix of the op id names it.
   */
  private supersededBudgetOps(
    runId: string, records: readonly JournalRecord[], observations: ReturnType<typeof budgetObservationsInOrder>,
    cache: ReadonlyMap<string, CachedSettle>, cachedOps: ReadonlySet<string>,
  ): Set<string> {
    const callOf = new Map<string, string>();
    for (const row of records) {
      if (row.kind === "dispatch" && !("format" in row)) callOf.set(row.opId, row.callIdentity);
    }
    const ownOps = new Map(callOf);
    const latest = new Map<string, string>();
    for (const event of observations) {
      if ((event.kind !== "reservation" && event.kind !== "admission-refused") || event.runId !== runId) continue;
      const call = callOf.get(event.opId) ??
        (event.opId.startsWith(`${runId}-`) ? event.opId.slice(runId.length + 1).split("-g-")[0] : undefined);
      if (!call) continue;
      ownOps.set(event.opId, call);
      latest.set(call, event.opId);
    }
    const superseded = new Set<string>();
    for (const [opId, call] of ownOps) {
      if (cachedOps.has(opId) || !cache.has(call) || latest.get(call) === opId) continue;
      superseded.add(opId);
    }
    return superseded;
  }

  private restoreMetering(state: RunState, ledger: BudgetLedger, records: readonly JournalRecord[]): void {
    const observations = ledger.observations();
    const settlements = new Map(records.flatMap((row) => row.kind === "settle" && !("format" in row) ? [[row.opId, row]] : []));
    for (const dispatch of records) {
      if (dispatch.kind !== "dispatch" || "format" in dispatch || !isRunId(dispatch.opId)) continue;
      const saved = readJsonIfPresent<{ identity: string; opId: string; driver: string; driverVersion: string;
        cap: number | null; metered: boolean }>(path.join(state.dir, "metering", `${dispatch.opId}.json`));
      const driver = this.opts.drivers[dispatch.driver];
      if (!saved || saved.identity !== ledger.identity || saved.opId !== dispatch.opId ||
          saved.driver !== dispatch.driver || saved.driverVersion !== dispatch.driverVersion ||
          driver?.version !== dispatch.driverVersion) continue;
      const fault = observations.findLast((event) => (event.kind === "telemetry-fault" || event.kind === "telemetry-recovered") &&
        event.source === dispatch.opId);
      const accounted = observations.some((event) => (event.kind === "debit" || event.kind === "telemetry-recovered") &&
        event.source === dispatch.opId);
      // The saved file can only ADD the metered declaration: the route's own current
      // declaration is re-checked, so lost usage on a metered route is never zero spend.
      const metered = saved.metered === true || routeMetering(driver).metered;
      this.metering.bind({ identity: ledger.identity, runId: state.runId, opId: dispatch.opId, driver, cap: saved.cap,
        metered, accounted, ...(fault?.kind === "telemetry-fault" ? { faultId: fault.faultId } : {}) });
      const settled = settlements.get(dispatch.opId);
      if (settled?.sideEffect === "pending") this.metering.holdForInspection(dispatch.opId);
      if (!fault && !accounted && settled) this.chargeUsage(ledger, state.runId, dispatch.opId, settled.usage);
      if (!fault && !accounted && !settled && metered) this.metering.timedOut(ledger, dispatch.opId);
    }
  }

  /**
   * Mint a supervisor-authenticated usage reading from an observed settlement or from
   * the owning route's trusted meter. Only a reading minted here authenticates at the
   * ledger (`usageAuthenticator`), so no worker-authored count is ever accepted.
   */
  private mintUsageReading(fields: UsageReadingFields): SourceReading {
    const reading: SourceReading = Object.freeze({
      source: fields.source, counter: fields.counter,
      evidenceRef: `${fields.opId}:${fields.counter}${fields.final ? ":final" : ""}`,
      runId: fields.runId, opId: fields.opId, ...(fields.faultId ? { faultId: fields.faultId } : {}),
    });
    this.issuedUsageReadings.add(reading);
    return reading;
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
    ctx?: DriverContext,
  ): Promise<
    | { kind: "settled"; settlement: Settlement }
    | { kind: "error"; error: unknown }
    | { kind: "timeout"; late: Promise<Settlement> }
  > {
    const timer = this.opts.timer ?? realDeadlineTimer;
    const dispatchP = dispatchWith(driver, req, ctx);
    return new Promise((resolve) => {
      let done = false;
      const cancel = timer(timeoutMs, () => {
        if (done) return;
        done = true;
        // The still-running dispatch is handed to the deadline path as a LATE settlement
        // (refused for a writer, accounted for usage only), never as the call's result.
        resolve({ kind: "timeout", late: dispatchP });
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
    late?: Promise<Settlement>,
    revokeCredential?: () => void,
    claimSettle?: () => boolean,
  ): Promise<boolean> {
    // A fenced-capture writer: under its commit-journal run lock, CLOSE the attempt
    // (revocation + owning-driver cancellation request + pending settlement, fsynced)
    // BEFORE the call resolves, so steps 2-4 of section 7.3 can never publish any
    // effect of it; its checkout is tainted and its reservation retained (spec 6.6).
    const writer = this.writerDeadlines.isWriter(req.opId);
    if (writer) {
      const decision = await this.writerDeadlines.revoke(req.opId, "timeout", state.worktree);
      if (!decision.revoked) return false;
      if (state.ledger) this.metering.holdForInspection(req.opId);
    }
    // One legacy settlement per op: a stop-revoked writer whose settlement is already
    // being refused (`refuseRevokedWriter`) owns the op's settle, so the deadline writes
    // none and leaves the call to that path.
    if (claimSettle && !claimSettle()) return false;
    revokeCredential?.();
    const failure = makeErrorEnvelope({
      code: "deadline-exceeded",
      message: `the step deadline of ${req.timeoutMs} ms expired; the call resolves to null`,
      remediation: "increase timeoutMs or inspect the slow worker",
      retriable: true,
    });
    const timedOut: Settlement = {
      opId: req.opId, outcome: "failure", failure, usage: {}, sideEffect: writer ? "pending" : "none",
      outputSource: "text", raw: { deadline: true },
    };
    this.writeSettleFailure(state, timedOut, failure, nextPosition());
    // A metered op's usage is now unknown: fault it until its late final reading
    // arrives (spec 6.3). An unmetered op keeps zero spend and never closes admission.
    if (state.ledger) this.metering.timedOut(state.ledger, req.opId);
    // The still-running dispatch is a LATE settlement: refused for a writer, accounted
    // for usage only — never settled as the call's result, cached or promoted.
    late?.then((settlement) => this.onLateSettlement(state, req.opId, settlement), () => undefined);
    // The cancellation REQUEST is recorded immediately; it reaches the owning driver.
    state.observed.cancellations.set(req.opId, "requested");
    // The cancellation itself is best-effort; a failed RECONCILIATION (a fence or
    // disposition integrity check) is an authority alarm, recorded durably, never dropped.
    void Promise.resolve().then(() => driver.cancel(req.opId)).then((cancel) => {
      if (cancel.cancelled === "confirmed") state.observed.cancellations.set(req.opId, "confirmed");
    }).catch(() => undefined).then(() => writer ? this.writerDeadlines.reconcile(req.opId) : undefined)
      .catch((error: unknown) => this.recordWriterIntegrityFault(state, req.opId, error));
    return true;
  }

  /** The durable integrity-fault record of one writer op under its run directory. */
  private writerIntegrityPath(dir: string, opId: string): string {
    return path.join(dir, "writer-integrity", `${opId}.json`);
  }

  /**
   * A background reconciliation of a revoked writer failed (spec 6.6, 7.3), typically a
   * fence-witness or disposition integrity check. The writer stays pending (its checkout,
   * slot and reservation are retained, nothing is inspected, retired or published); the
   * failure is recorded durably as a typed `writer-integrity-fault` envelope under the
   * run directory and surfaced on the fenced-writer report, also after a restart.
   */
  private recordWriterIntegrityFault(state: RunState, opId: string, error: unknown): void {
    try {
      const failure = redactEnvelope(makeErrorEnvelope({
        code: "writer-integrity-fault",
        message: `the reconciliation of the revoked writer ${opId} failed: ${error instanceof Error ? error.message : String(error)}`,
        remediation: "inspect the writer's commit journal and checkout; the writer stays pending until the fault is resolved",
        retriable: false,
      }), state.redact);
      writeDurableJson(this.writerIntegrityPath(state.dir, opId), { opId, failure });
      this.writerDeadlines.recordIntegrityFault(opId, failure.message);
      this.notifyWatchers(state);
    } catch {
      // The record could not be written: the writer still stays pending (fail closed).
    }
  }

  /**
   * A late settlement of a timed-out (or stopped) op (spec 6.6, 7.3). A writer's late
   * result or commit request is offered to the commit service only to be refused under
   * the run lock, then inspection is retried (it still requires a fence witness). Its
   * usage is accounted (never treated as zero on a metered route); nothing else of it is
   * settled, cached, promoted or merged.
   */
  private async onLateSettlement(state: RunState, opId: string, settlement: Settlement): Promise<void> {
    if (settlement.opId !== opId) return;
    try {
      if (this.writerDeadlines.isWriter(opId)) {
        await this.writerDeadlines.refuseLate(opId, settlement);
        await this.writerDeadlines.reconcile(opId).catch((error: unknown) => this.recordWriterIntegrityFault(state, opId, error));
      }
      if (state.ledger) this.chargeUsage(state.ledger, state.runId, opId, settlement.usage);
    } catch {
      /* late accounting is best-effort; the closed attempt stays refused and pending */
    }
  }

  /**
   * Refuse the settlement of a writer whose attempt a stop revoked before it settled
   * (spec 6.6, 7.3): recorded as a refused late settlement, settled to the script as a
   * failure with the effect pending, never cached or published.
   */
  private async refuseRevokedWriter(
    state: RunState,
    settlement: Settlement,
    nextPosition: () => number,
    writer: WriterBinding,
    claimSettle: () => boolean,
  ): Promise<AgentReply> {
    // The deadline already settled this op (and refuses its late settlement itself).
    if (!claimSettle()) return { ok: false };
    await this.writerDeadlines.refuseLate(writer.assignment.opId, settlement);
    const failure = makeErrorEnvelope({
      code: "attempt-revoked",
      message: "the writer attempt was revoked before it settled; its result is refused and its effect stays pending",
      remediation: "inspect the quarantined checkout once the writer is fenced",
      retriable: true,
    });
    this.writeSettleFailure(state, { ...settlement, opId: writer.assignment.opId, outcome: "failure", sideEffect: "pending" },
      failure, nextPosition());
    if (state.ledger) this.chargeUsage(state.ledger, state.runId, writer.assignment.opId, settlement.usage);
    await this.writerDeadlines.reconcile(writer.assignment.opId);
    return { ok: false };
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
    if (state.ledger && settlement.opId === req.opId) this.chargeUsage(state.ledger, state.runId, settlement.opId, settlement.usage);
    // The worker's needs-input message may carry a credential (its own, a seeded
    // secret, or a capability it observed). Project it through the configured redactor
    // BEFORE it becomes the pending question — which is journaled (the pending/decision
    // records) and rendered on the status card and the waiting notification (spec 13.1).
    const rawQuestion = settlement.failure?.message ?? "the worker needs input";
    const projectedQuestion = state.project(rawQuestion, "status-card");
    const question = projectedQuestion.kind === "admitted" ? projectedQuestion.value : "the worker needs input";
    const evidence = this.safeEvidence(state, settlement);
    const outcomePromise = this.pendingDecisions.suspend({
      runId: state.runId,
      opId: req.opId,
      revision: state.revision,
      target: { kind: "needs-input", question },
      evidence,
      capabilityDigest: state.capability.digest,
      projectAnswer: (answer) => state.project(answer, "journal"),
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
    // Show the pending item on the card WHILE the call is suspended (before awaiting),
    // and notify any live waiting `result` of the transition (#8).
    state.observed.pending = this.pendingDecisions.pendingItem(req.opId);
    this.notifyWatchers(state);
    const outcome = await outcomePromise;
    this.refreshPending(state);
    if (outcome.kind === "answered") {
      const value = outcome.value;
      const record: JournalRecord = {
        kind: "settle", opId: req.opId, value: value as never, usage: {},
        sideEffect: "none", outputSource: settlement.outputSource, settlementOrder: nextPosition(),
      } as JournalRecord;
      state.journal.appendSync(record);
      return { ok: true, value };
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
    this.notifyWatchers(state);
  }

  /**
   * Notify every live progress subscriber for a run with a fresh card (#8): a later
   * phase, question or approval reaches a waiting `result` so it never misses the
   * transition that requires human action. Best-effort — a sink failure never breaks
   * the run — and the card carries the run id so a waiter can check identity.
   */
  private notifyWatchers(state: RunState): void {
    if (state.watchers.size === 0) return;
    let card: ProgressCard;
    try { card = this.renderObserved(state); } catch { return; }
    for (const sink of [...state.watchers]) {
      try { sink(card); } catch { /* a failed sink is dropped by its own unsubscribe */ }
    }
  }

  /** A credential-free projection of a settlement's diagnostic for the pending card. */
  private safeEvidence(state: RunState, settlement: Settlement): unknown {
    const projected = state.project(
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

    if (state.ledger) {
      this.chargeUsage(state.ledger, state.runId, settlement.opId, settlement.usage);
      if (state.ledger.capOverrun({ runId: state.runId, opId: settlement.opId })) {
        const failure = makeErrorEnvelope({ code: "output-cap-overrun", message: "The route exceeded its admitted output cap.",
          remediation: "Select a route that enforces the admitted cap.", retriable: false });
        this.writeSettleFailure(state, settlement, failure, nextPosition());
        return { ok: false };
      }
    }
    if (settlement.outcome === "value") {
      const evidence = state.project(settlement.value ?? null, "journal");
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

      // A peer call's observed family is decided and persisted BEFORE the settlement is
      // journaled (spec 11): a refused result is settled as a failure, so neither replay
      // nor a later reader can ever release it as an accepted value.
      let delivered: unknown = value;
      if (ctx.crossModel) {
        const decision = this.decideCrossModel(state, settlement.opId, value, settlement.observedModel, ctx.crossModel);
        if (decision.refused) {
          this.writeSettleFailure(state, { ...settlement, sideEffect: "none" }, this.crossModelFailure(decision.code), nextPosition());
          return { ok: false };
        }
        delivered = decision.value;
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
      return { ok: true, value: delivered };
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

  // --- Fenced-capture writer settlement (spec 7.3/7.4) -----------------------------

  /** The tagged commit journal for one fenced-capture writer op (separate from the legacy run journal). */
  private commitJournalPath(runId: string, opId: string): string {
    return path.join(runDir(this.opts.workRoot, runId), "commits", opId, "journal.jsonl");
  }

  private writerRedactor(state: RunState): Redactor {
    return createRedactor({ secrets: [...(this.opts.credentialSeeds ?? []), ...state.secrets, ...this.credentials.liveBearers()] });
  }

  /**
   * Build the trusted commit service for a writer settlement. The default is the real
   * `SupervisorCommitService` verifying through the configured pinned-checker runner;
   * an offline suite injects a deterministic fence/checker variant. A test double never
   * reaches this through the production barrel — it is supplied only via the injected
   * `commitServiceFactory`.
   */
  private commitServiceFor(journal: Journal | MergeJournal, repository: string, fenceSource: WriterFenceSource | undefined): CommitService {
    const checkerRunner = this.opts.checkerRunner ?? new ProcessCheckerRunner({ resolve: () => ({ command: undefined }) });
    if (this.opts.commitServiceFactory) return this.opts.commitServiceFactory({ journal, repository, fenceSource, checkerRunner });
    return new SupervisorCommitService(journal, repository, new TrustedWriterVerification(repository, checkerRunner), fenceSource);
  }

  /**
   * Resolve (and TRUSTED-side clamp) the writer's pre-dispatch write request from the
   * author's `agent(prompt, { write: {...} })` call (spec 7.3 step 1, 7.4). A
   * checkout-only writer requires an enforceable operation-specific scope and a
   * runnable pinned checker: a fenced-capture writer whose call declares neither is
   * refused fail-closed BEFORE dispatch. The worker never sets its own scope — the
   * trusted supervisor is the sole author of the permitted paths/kinds and the pinned
   * checker identity, derived from the approved task assignment and bound here. Purely
   * validating (no I/O), so a cached-replay prefix never writes a commit journal.
   */
  private resolveWriteRequest(call: AgentCall, stepGrant: Grant, callIdentity: string, redact: (text: string) => string): WriteRequest {
    const refuse = (message: string): never => {
      throw controlError("writer-assignment-invalid", redact(message),
        "declare the writer's permitted paths/kinds and a pinned checker on the agent() call's `write` option " +
        "within a workspace-write (or broader) grant");
    };
    if (stepGrant.level === "read-only") refuse(`the call ${callIdentity} is a read-only step and cannot bind a write scope`);
    const write = call.opts["write"];
    if (!write || typeof write !== "object" || Array.isArray(write)) {
      refuse(`the fenced-capture writer ${callIdentity} requires a bound write assignment (permitted paths/kinds + pinned checker)`);
    }
    const w = write as Record<string, unknown>;
    const rawPermitted = w["permitted"];
    if (!Array.isArray(rawPermitted) || rawPermitted.length === 0) {
      refuse(`the writer ${callIdentity} must declare at least one permitted change`);
    }
    const KINDS: readonly ChangeKind[] = ["add", "modify", "delete", "rename", "mode", "symlink"];
    const seen = new Set<string>();
    const permitted: PermittedChange[] = [];
    for (const entry of rawPermitted as unknown[]) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) refuse(`the writer ${callIdentity} has a malformed permitted change`);
      const e = entry as Record<string, unknown>;
      const p = e["path"];
      // The trusted supervisor clamps to repository-relative paths only: no absolute,
      // parent-escaping, trailing-slash, or separator/NUL-bearing path may enter scope
      // (the journal schema enforces the same shape; this refuses earlier, fail-closed).
      if (typeof p !== "string" || p.length === 0 || p.startsWith("/") || p.includes("\\") || p.includes(":") ||
          p.includes("\0") || p.endsWith("/") || p.includes("//") ||
          p.split("/").some((c) => c === "" || c === "." || c === "..")) {
        refuse(`the writer ${callIdentity} declared an out-of-tree or unsafe path`);
      }
      if (seen.has(p as string)) refuse(`the writer ${callIdentity} declared a duplicate permitted path`);
      seen.add(p as string);
      const kindsRaw = Array.isArray(e["kinds"]) ? (e["kinds"] as unknown[]) : [];
      if (kindsRaw.length === 0) refuse(`the writer ${callIdentity} declared no change kinds for a path`);
      const kinds = [...new Set(kindsRaw)].filter((k): k is ChangeKind => typeof k === "string" && KINDS.includes(k as ChangeKind));
      if (kinds.length !== new Set(kindsRaw).size || kinds.length === 0) refuse(`the writer ${callIdentity} declared an invalid change kind`);
      permitted.push({ path: p as string, kinds } as PermittedChange);
    }
    const rawChecker = w["checker"];
    if (!rawChecker || typeof rawChecker !== "object" || Array.isArray(rawChecker)) {
      refuse(`the writer ${callIdentity} requires a pinned checker (id, revision, digest)`);
    }
    const c = rawChecker as Record<string, unknown>;
    if (typeof c["id"] !== "string" || (c["id"] as string).length === 0 ||
        typeof c["revision"] !== "number" || !Number.isInteger(c["revision"]) || (c["revision"] as number) < 1 ||
        typeof c["digest"] !== "string" || !/^sha-256:[0-9a-f]{64}$/.test(c["digest"] as string)) {
      refuse(`the writer ${callIdentity} has an invalid pinned checker identity`);
    }
    const checker: CheckerIdentity = { id: c["id"] as string, revision: c["revision"] as number, digest: c["digest"] as string };
    if (!this.opts.checkerRunner?.admitsPin?.(checker, permitted.map((change) => change.path))) {
      refuse(`the writer ${callIdentity} requires a runnable pinned checker`);
    }
    return { permitted, checker, outputSource: "text" };
  }

  /**
   * Bind the writer's assignment durably before dispatch (spec 7.3 step 1): open a
   * tagged commit journal (separate from the legacy run journal) over the trusted
   * repository, write its run-open header and the dispatch that carries the
   * assignment, and return the binding the settlement path drives capture -> verify ->
   * publish through. Each writer op has its own assignment and journal. The worker
   * cannot reach or alter this — only the supervisor writes it.
   */
  private bindWriterAssignment(input: {
    runId: string; opId: string; attemptId: string; driver: AgentDriver; stepGrant: Grant;
    prompt: string; model: string; effort: string; write: WriteRequest;
    worktree: WorktreeBinding; branch: string; repository: string; position: LogicalPosition; redactor: Redactor;
    timeoutMs?: number;
  }): WriterBinding {
    const { runId, opId, attemptId, driver, stepGrant, write, worktree, branch, repository, position } = input;
    const base = worktree.baseCommit;
    // The durable dispatch deadline is the step deadline when the call sets `timeoutMs`
    // (spec 4.3, 6.6): capture, verification and publication must finish before it, and a
    // timeout revocation is recorded only once it has passed. Otherwise a long window.
    const deadlineAt = Date.now() + (input.timeoutMs ?? 6 * 60 * 60 * 1000);
    const outputSource = write.outputSource;
    const commitJournalPath = this.commitJournalPath(runId, opId);
    // The commit journal self-locks its own subdirectory (the SQLite run lock), so the
    // directory must exist before the first append acquires that lock.
    createRunScopedDirectory(path.dirname(commitJournalPath));
    const journal = new Journal(commitJournalPath, repository, undefined, input.redactor);
    const argsIdentity = commitDigest({});
    journal.appendSync({
      format: "afw-journal/phase-1", kind: "run-open", runId,
      script: { id: this.runs.get(runId)?.entrypoint ?? "writer", hash: "sha-256:" + sha256(input.prompt) },
      args: {}, argsIdentity, callerGrant: stepGrant, projectPolicy: stepGrant, resolvedGrant: stepGrant,
      runCapabilityDigest: this.runs.get(runId)?.capability.digest ?? commitDigest(runId),
    } as unknown as JournalRecord);
    const permitted = write.permitted;
    const checker = write.checker;
    // A confined writer's assignment carries the supervisor's durable run-registry
    // incarnation, so the launcher's create-once key never collides with an equal
    // run/op/attempt tuple a recreated registry issues (the unconfined path is unchanged).
    const incarnation = this.opts.launcher ? { runIncarnation: this.runIncarnation() } : {};
    const draft = {
      format: "afw-journal/phase-1", kind: "dispatch", runId, opId, attemptId,
      callIdentity: logicalCallIdentity(position), effectIdentity: effectIdentity(runId, position, 0),
      driver: driver.id, driverVersion: driver.version, route: "local", model: input.model, effort: input.effort, prompt: input.prompt,
      options: write.schema === undefined ? {} : { schema: write.schema }, attachments: [],
      worktree: { path: worktree.path, owner: runId, baseCommit: base }, resolvedGrant: stepGrant,
      outputSource, deadlineAt, admissionOrder: 0, inputDigest: "",
      assignment: { runId, opId, attemptId, branch, expectedBase: base, ...incarnation, permitted, checker, inputDigest: "", deadlineAt },
    };
    const inputDigest = Journal.inputDigest(argsIdentity, draft as never);
    const assignment: OperationAssignment = { runId, opId, attemptId, branch, expectedBase: base, ...incarnation, permitted: [...permitted], checker, inputDigest, deadlineAt };
    const dispatch = { ...draft, inputDigest, assignment } as unknown as JournalRecord;
    journal.appendSync(dispatch);
    // The run's established OS-confinement fence source wires here on the real Windows
    // runner (GATE-2/GATE-3); offline the injected commit-service factory supplies its
    // own deterministic witness, so an unestablished run passes `undefined` and a real
    // (unfenced) service would stay `pending` rather than ever fabricate a fence.
    return { journal, repository, assignment, fenceSource: this.opts.writerFence?.(assignment), outputSource };
  }

  /**
   * Settle a fenced-capture writer through the trusted commit service (spec 7.3/7.4),
   * NEVER trusting the worker's pass / no-effect / scope claim. The supervisor: (1)
   * captures the entire fenced-checkout delta into one immutable single-parent
   * candidate under quarantine (an out-of-scope file denies the whole candidate before
   * the checker runs), (2) applies trusted verification (whole-diff scope check + the
   * pinned checker from trusted material over the immutable candidate; a missing
   * checker is `unverified`, a failing checker leaves the ref at base and no receipt),
   * (3) fsyncs the receipt on pass and CAS-advances the assigned ref from base to the
   * receipt's exact commit id. Any non-pass outcome fails the op CLOSED with no cached
   * success, no ref move and no merge eligibility — a worker claim can never forge a
   * published effect.
   *
   * A timeout or stop races publication under the same commit-journal lock (spec 7.3,
   * 6.6). Once revocation wins, the commit service refuses capture/verification and the
   * journal refuses publication of the closed attempt; a settlement of a revoked attempt
   * is then refused (recorded as a late refusal) and resolves to null, never cached.
   */
  private async dispatchFencedWriter(
    state: RunState, driver: AgentDriver, req: DispatchRequest, timeoutMs: number | undefined,
    schema: Record<string, unknown> | boolean | undefined,
    nextPosition: () => number,
    ctx: EffectDispatch,
    revokeCredential: () => void,
    driverContext?: DriverContext,
  ): Promise<AgentReply> {
    const writer = ctx.writer!;
    const worker = dispatchWith(driver, req, driverContext);
    let timeoutDecision: Promise<boolean> | undefined;
    // Exactly one legacy settlement per op: the deadline path and the revoked-writer
    // refusal race for it (a stop can revoke the attempt before the deadline fires).
    let settleClaimed = false;
    const claimSettle = (): boolean => settleClaimed ? false : (settleClaimed = true);
    const timeOut = () => timeoutDecision ??= this.onDeadline(state, driver, req, nextPosition, worker, revokeCredential, claimSettle);
    const deadline = Promise.withResolvers<AgentReply>();
    const cancelTimer = timeoutMs === undefined ? undefined : (this.opts.timer ?? realDeadlineTimer)(timeoutMs, () => {
      void timeOut().then((revoked) => { if (revoked) deadline.resolve({ ok: false }); }, deadline.reject);
    });
    const work = (async (): Promise<AgentReply> => {
      let settlement: Settlement | undefined;
      try {
        settlement = await worker;
        if (timeoutDecision && await timeoutDecision) return { ok: false };
        if (this.writerDeadlines.isRevoked(ctx.opId)) return this.refuseRevokedWriter(state, settlement, nextPosition, writer, claimSettle);
        return await this.settleFencedWriterSteps(state, settlement, schema, nextPosition, ctx);
      } catch (error) {
        if (error instanceof InjectedFault) throw error;
        if (timeoutDecision || (timeoutMs !== undefined && Date.now() >= writer.assignment.deadlineAt)) {
          if (await timeOut()) return { ok: false };
        }
        if (settlement && this.writerDeadlines.isRevoked(ctx.opId)) return this.refuseRevokedWriter(state, settlement, nextPosition, writer, claimSettle);
        throw error;
      }
    })();
    try {
      return await Promise.race([work, deadline.promise]);
    } finally {
      cancelTimer?.();
    }
  }

  /** The capture -> verify -> publish steps of a fenced-writer settlement (see `settleFencedWriter`). */
  private async settleFencedWriterSteps(
    state: RunState,
    settlement: Settlement,
    schema: Record<string, unknown> | boolean | undefined,
    nextPosition: () => number,
    ctx: EffectDispatch,
  ): Promise<AgentReply> {
    if (settlement.opId !== ctx.opId) {
      throw controlError("effect-unverified", "the worker did not return a settlement for the dispatched writer operation",
        "inspect the operation and its checker evidence before continuing");
    }
    // A writer holds its reservation from bind until its effect is inspected. Once a
    // non-revoked writer has SETTLED, its usage is accounted here, so every terminal
    // outcome returns the unused cap to the shared turn (spec 4.3, 6.6): a failure, a
    // scope or checker denial, an invalid reply or a failed publication releases it as
    // surely as a publication does. Only a still-fenced (pending) capture keeps it.
    let retainReservation = false;
    try {
      return await this.settleFencedWriterEffect(state, settlement, schema, nextPosition, ctx, () => { retainReservation = true; });
    } catch (error) {
      if (!(error instanceof InjectedFault) && !retainReservation && state.ledger) {
        this.metering.releaseReservation(state.ledger, settlement.opId);
      }
      throw error;
    }
  }

  /** The settled writer's capture -> verify -> publish (see `settleFencedWriterSteps`). */
  private async settleFencedWriterEffect(
    state: RunState,
    settlement: Settlement,
    schema: Record<string, unknown> | boolean | undefined,
    nextPosition: () => number,
    ctx: EffectDispatch,
    retainReservation: () => void,
  ): Promise<AgentReply> {
    const writer = ctx.writer!;
    if (state.ledger) {
      this.chargeUsage(state.ledger, state.runId, settlement.opId, settlement.usage);
      if (state.ledger.capOverrun({ runId: state.runId, opId: settlement.opId })) {
        throw controlError("effect-unverified", "The writer exceeded its admitted output cap.",
          "Select a route that enforces the admitted cap.");
      }
    }
    // A worker failure never publishes an effect; settle it as a failure (ref at base).
    if (settlement.outcome !== "value") {
      const failure = settlement.failure ?? makeErrorEnvelope({ code: "driver-failure", message: "the writer reported a failure",
        remediation: "inspect the driver output and retry", retriable: true });
      this.writeSettleFailure(state, settlement, failure, nextPosition());
      if (state.ledger) this.metering.releaseReservation(state.ledger, settlement.opId);
      return { ok: false };
    }

    // Project + validate the worker's claimed value. The value is advisory evidence for
    // the payload; the authoritative effect is derived from the captured checkout.
    const evidence = state.project(settlement.value ?? null, "journal");
    if (evidence.kind !== "admitted") throw controlError("projection-failed", "Unsafe worker evidence", "inspect the step");
    let value: unknown = evidence.value;
    if (schema !== undefined) {
      const validation = validateAgainstAuthorSchema(schema, value);
      if (!validation.ok) {
        throw controlError("effect-unverified", "a written effect returned a value outside the requested schema",
          "inspect the captured candidate and provide validated evidence");
      }
      value = validation.value;
    }
    // A peer writer's observed family is decided and persisted BEFORE its effect is
    // captured (spec 11): a refused writer is settled as a failure with nothing captured,
    // verified or published — the assigned ref and every destination stay unchanged.
    let delivered: unknown = value;
    if (ctx.crossModel) {
      const decision = this.decideCrossModel(state, settlement.opId, value, settlement.observedModel, ctx.crossModel);
      if (decision.refused) {
        this.writeSettleFailure(state, { ...settlement, sideEffect: "none" }, this.crossModelFailure(decision.code), nextPosition());
        if (state.ledger) this.metering.releaseReservation(state.ledger, settlement.opId);
        return { ok: false };
      }
      delivered = decision.value;
    }
    const valueDigest = commitDigest(value);
    const toolReceipt = writer.outputSource === "result-tool" ? settlement.resultToolReceipt : undefined;
    if (settlement.outputSource !== writer.outputSource || (writer.outputSource === "result-tool" &&
        (toolReceipt?.attemptId !== writer.assignment.attemptId || toolReceipt.outputDigest !== valueDigest.slice(8)))) {
      throw controlError("effect-unverified", "The writer reply differs from the admitted output rung or its accepted receipt.",
        "Inspect the writer transport and submission evidence.");
    }
    const payload: ValidatedPayload = { value: value as never, digest: valueDigest, ...(toolReceipt ? { resultToolReceipt: toolReceipt } : {}) };
    const service = this.commitServiceFor(writer.journal, writer.repository, writer.fenceSource);
    const completion: ObservedWriterCompletion = {
      reportedEffect: settlement.sideEffect === "written" ? "written" : "none",
      usage: settlement.usage,
      ...(settlement.nativeSessionId ? { nativeSessionId: settlement.nativeSessionId } : {}),
      ...(settlement.resultToolReceipt ? { resultToolReceipt: settlement.resultToolReceipt } : {}),
      ...(typeof settlement.observedModel === "string" && /\S/.test(settlement.observedModel) ? { observedModel: settlement.observedModel } : {}),
    };

    // Step 2: capture the fenced checkout delta into an immutable quarantined candidate.
    const captured = await service.captureCandidate(writer.assignment, payload, completion);
    if ("state" in captured) {
      if (captured.state === "unchanged") {
        if (state.ledger) this.metering.releaseReservation(state.ledger, settlement.opId);
        // The trusted inspection found no change: settle success with no effect, never
        // a ref move — even if the worker claimed it wrote (F49 clean control).
        const record: JournalRecord = {
          kind: "settle", opId: settlement.opId, value: value as never, usage: settlement.usage,
          sideEffect: "none", outputSource: writer.outputSource, settlementOrder: nextPosition(),
          ...(settlement.nativeSessionId ? { nativeSessionId: settlement.nativeSessionId } : {}),
          ...(toolReceipt ? { resultToolReceipt: toolReceipt } : {}),
        } as JournalRecord;
        state.journal.appendSync(record);
        return { ok: true, value: delivered };
      }
      // A still-fenced (pending) or scope-denied candidate fails the op CLOSED; the ref
      // never left base and nothing is cached. A pending capture keeps its reservation.
      if (captured.state === "pending") retainReservation();
      const reason = captured.state === "pending" ? "the writer is still fenced; no effect could be captured" :
        `the captured candidate was ${"reason" in captured ? captured.reason : captured.state}`;
      throw controlError("effect-unverified", reason, "inspect the quarantined candidate and the assigned scope");
    }

    // Step 3: trusted verification (whole-diff scope + pinned checker). A non-pass
    // verdict leaves a failed/denied candidate, the ref at base and no receipt.
    const verdict = await service.verifyCandidate(writer.assignment, captured);
    if (verdict.verdict !== "pass") {
      throw controlError("effect-unverified", `the writer effect was ${verdict.verdict} by trusted verification`,
        "inspect the candidate's scope and checker evidence; the assigned ref stays at base");
    }

    // Step 4: CAS-advance the assigned ref from base to the receipt's exact commit id.
    let published = await service.publish(verdict.receipt);
    if (!published.published) published = await this.writerDeadlines.recoverAppliedPublication(ctx.opId, verdict.receipt) ?? published;
    if (!published.published) {
      throw controlError("effect-unverified", `the verified candidate could not be published: ${published.reason}`,
        "the assigned ref stays at base; only a verified publication is eligible for a merge");
    }
    if (state.ledger) this.metering.releaseReservation(state.ledger, settlement.opId);

    const record: JournalRecord = {
      kind: "settle", opId: settlement.opId, value: value as never, usage: settlement.usage,
      sideEffect: "written", outputSource: writer.outputSource, settlementOrder: nextPosition(),
      branch: writer.assignment.branch, commit: captured.candidateId,
      ...(settlement.nativeSessionId ? { nativeSessionId: settlement.nativeSessionId } : {}),
      ...(toolReceipt ? { resultToolReceipt: toolReceipt } : {}),
    } as JournalRecord;
    state.journal.appendSync(record);
    return { ok: true, value: delivered };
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
    if (state.ledger) this.chargeUsage(state.ledger, state.runId, settlement.opId, settlement.usage);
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
    completedEffects: Map<string, string>,
    redact: (value: string) => string,
    state: RunState,
  ): Promise<{ settlementCounter: number; blockedOps: string[] }> {
    type Dispatch = Extract<JournalRecord, { kind: "dispatch" }>;
    const dispatches = new Map<string, Dispatch>();
    const settled = new Map<string, Extract<JournalRecord, { kind: "settle" }>>();
    const done = new Map<string, Extract<JournalRecord, { kind: "reconcile" }>>();
    const order = new Map<string, number>();
    const blocked = new Set<string>();
    let settlementCounter = 0;
    // An approved committed-writer replacement (spec 6.1/9.3) carries a DISTINCT op id
    // and its own assignment/checkout; its dispatch is accepted only when a durable
    // replacement record AND the authenticated human approval of its exact gate and
    // revision back it. The op it supersedes leaves the recorded release order.
    const capabilityDigest = readJsonIfPresent<{ digest: string }>(this.capabilityPath(runId))?.digest;
    const replacements = new Map<string, writerRecovery.ReplacementRecord>();
    const assignments = new Map<string, CreatedWorktree>();
    const blockedReasons = new Map<string, string>();
    const freshCheckouts: Array<{ readonly opId: string; readonly binding: WorktreeBinding }> = [];
    for (const record of replay.records) {
      if (record.kind === "dispatch") {
        const positional = `${runId}-${record.callIdentity}`;
        const ordinary = record.opId === positional || (record.opId.startsWith(`${positional}-g-`) &&
          /^[0-9a-f-]{36}$/.test(record.opId.slice(positional.length + 3)));
        const replacement = sameRun && !ordinary && isRunId(record.opId)
          ? writerRecovery.approvedReplacementFor(runDir(this.opts.workRoot, runId), {
              runId, opId: record.opId, callIdentity: record.callIdentity, checkout: record.worktree?.path,
              baseCommit: record.worktree?.baseCommit, owner: record.worktree?.owner, capabilityDigest,
            })
          : undefined;
        if (replacement) replacements.set(record.opId, replacement);
        const recordedBranch = (record.options as Record<string, unknown>)[WRITER_BRANCH_OPTION];
        const task = writerTask(record.opId);
        const privateWriter = recordedBranch === `afw/${runId}/${task}` && record.worktree && {
          branch: recordedBranch, repository: assigned.repository,
          binding: { ...assigned.binding, path: path.join(path.dirname(assigned.binding.path), task) },
        };
        // An op re-homed into a fresh checkout after a taint (spec 6.6) is bound to the
        // checkout its dispatch record names — cut next to the run's checkout from the same
        // base — never to the tainted run checkout; anything else stays blocked below.
        const recordedFresh = (record.options as Record<string, unknown>)[FRESH_CHECKOUT_OPTION];
        const freshCheckout = !privateWriter && typeof recordedFresh === "string" && FRESH_CHECKOUT_NAME.test(recordedFresh) ? {
          branch: assigned.branch, repository: assigned.repository,
          binding: { ...assigned.binding, path: path.join(path.dirname(assigned.binding.path), recordedFresh) },
        } : undefined;
        if (freshCheckout) freshCheckouts.push({ opId: record.opId, binding: freshCheckout.binding });
        const assignment = replacement?.worktree ?? (privateWriter || freshCheckout || assigned);
        assignments.set(record.opId, assignment);
        const binding = assignment.binding;
        if (sameRun && ((!replacement && !ordinary) ||
            !/^call-[0-9]+$/.test(record.callIdentity) || record.worktree?.owner !== runId ||
            record.worktree.path !== binding.path || record.worktree.baseCommit !== binding.baseCommit)) {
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
      } else if (record.kind === "reconcile" && record.resolution === "blocked" && record.reason) {
        blockedReasons.set(record.opId, record.reason);
      }
    }
    for (const [opId, dispatch] of dispatches) {
      if (blocked.has(opId)) continue;
      const schema = (dispatch.options as { schema?: Record<string, unknown> | boolean } | undefined)?.schema;
      let normal = settled.get(opId);
      const prior = done.get(opId);
      // Provider acceptance recovers separately from local publication (spec 6.1, 7.3,
      // F41): a pending op with a provider-recovery plan is looked up READ-ONLY on its
      // recorded route — the original acceptance by key or operation handle, an ambiguous
      // or unprobed route reported as such — and never submitted again. A non-writer op
      // stays blocked on that recorded outcome; a fenced writer's local commit recovery
      // below proceeds independently of it.
      if (sameRun && !normal && !prior) {
        const provider = await lookupProviderOperation({ runDir: runDir(this.opts.workRoot, runId), runId, opId,
          driver: this.opts.drivers[dispatch.driver], redactor: this.writerRedactor(state) });
        if (provider && !existsSync(this.commitJournalPath(runId, opId))) {
          blocked.add(opId);
          if (!blockedReasons.has(opId)) {
            const reason = redact(providerLookupReason(provider));
            journal.appendSync({ kind: "reconcile", opId, resolution: "blocked", reason });
            blockedReasons.set(opId, reason);
          }
          continue;
        }
      }
      // A fenced checkout-only writer reconciles from its tagged commit journal per the
      // spec 7.3 recovery table (never the Phase-0 worker receipt, never a redispatch):
      // a pending op resumes the durable capture -> verify -> publish sequence exactly
      // once; a settled written effect is reused only after its receipt, publication and
      // exact ref are revalidated; anything insufficient or mismatched blocks.
      if (sameRun && !prior) {
        const assignment = assignments.get(opId) ?? assigned;
        const commitPath = this.commitJournalPath(runId, opId);
        if (existsSync(commitPath)) {
          try {
            // The same admission secret set as a live writer's journal (seeds, the run's live
            // secrets and the live bearers), so a restored late inspection admits identically.
            const tagged = new Journal(commitPath, this.repoDir(), undefined, this.writerRedactor(state));
            const rows = tagged.readAll();
            const bound = rows.find((row) => row.kind === "dispatch" && "format" in row);
            const revoked = rows.find((row) => row.kind === "revocation");
            if (revoked?.kind === "revocation" && bound?.kind === "dispatch" && "format" in bound && bound.assignment) {
              if (bound.runId !== runId || bound.opId !== opId || bound.driver !== dispatch.driver ||
                  bound.driverVersion !== dispatch.driverVersion || bound.prompt !== dispatch.prompt ||
                  bound.worktree.path !== assignment.binding.path || bound.worktree.owner !== runId ||
                  bound.worktree.baseCommit !== assignment.binding.baseCommit || bound.assignment.branch !== assignment.branch) {
                throw new Error("The revoked checkout does not match the durable dispatch");
              }
              const writer: WriterBinding = { journal: tagged, repository: this.repoDir(), assignment: bound.assignment,
                fenceSource: this.opts.writerFence?.(bound.assignment), outputSource: bound.outputSource };
              this.writerDeadlines.restoreRevocation({ runId, opId, driverId: bound.driver, binding: writer,
                checkout: bound.worktree.path, grant: bound.resolvedGrant }, revoked.cause, state.worktree,
                () => state.scheduler.restoreHeldSlot());
              const integrity = readJsonIfPresent<{ opId?: unknown; failure?: { message?: unknown } }>(this.writerIntegrityPath(state.dir, opId));
              if (integrity?.opId === opId && typeof integrity.failure?.message === "string") {
                this.writerDeadlines.recordIntegrityFault(opId, integrity.failure.message);
              }
              if (!normal) {
                const position = settlementCounter++;
                const failure = makeErrorEnvelope({ code: revoked.cause === "timeout" ? "deadline-exceeded" : "run-stopped",
                  message: "The writer was revoked before its result was released.", remediation: "Await a verified writer fence.", retriable: true });
                normal = { kind: "settle", opId, usage: {}, failure, sideEffect: "pending", outputSource: writer.outputSource,
                  settlementOrder: position };
                journal.appendSync(normal);
                order.set(opId, position);
              }
            }
          } catch (error) {
            if (error instanceof InjectedFault) throw error;
            blocked.add(opId);
            if (!blockedReasons.has(opId)) {
              const reason = redact(`The writer journal could not restore its ownership: ${String(error)}`);
              journal.appendSync({ kind: "reconcile", opId, resolution: "blocked", reason });
              blockedReasons.set(opId, reason);
            }
            continue;
          }
        }
        if (!existsSync(commitPath) && (this.opts.drivers[dispatch.driver]?.requiresFencedCapture ||
            Object.hasOwn(dispatch.options, WRITER_BRANCH_OPTION))) {
          blocked.add(opId);
          continue;
        }
        if (normal?.sideEffect === "pending" && !this.writerDeadlines.isRevoked(opId)) {
          blocked.add(opId);
          continue;
        }
        const fenced = await this.reconcileFencedOp(runId, opId, dispatch, normal,
          assignment);
        if (fenced.kind === "blocked") {
          blocked.add(opId);
          // One recorded reconciliation outcome: a repeat resume observes it, never re-appends it.
          if (!blockedReasons.has(opId)) {
            const reason = redact(fenced.reason);
            journal.appendSync({ kind: "reconcile", opId, resolution: "blocked", reason });
            blockedReasons.set(opId, reason);
          }
          continue;
        }
        if (fenced.kind === "written") {
          if (!normal) {
            // Settle ONCE: the recovered effect's single legacy settlement (spec 7.3 step 4).
            // Its usage is the writer's last AUTHENTICATED reading for exactly this run and
            // op on the turn tape (the debit its origin charged before capture), never a
            // lost `{}`; with no reading a metered route was already faulted by
            // `restoreMetering` (unknown is never zero spend). The ledger is not charged
            // again: per-source cumulative dedup and the restored metering keep it once.
            const position = settlementCounter++;
            journal.appendSync({
              kind: "settle", opId, value: fenced.value as never,
              usage: recoveredWriterUsage(state.ledger?.observations(), runId, opId), sideEffect: "written",
              outputSource: fenced.outputSource, settlementOrder: position,
              branch: fenced.publication.branch, commit: fenced.publication.candidateId,
              ...(fenced.resultToolReceipt ? { resultToolReceipt: fenced.resultToolReceipt } : {}),
            } as JournalRecord);
            order.set(opId, position);
            // The published effect is accounted: return its unused cap reservation to the
            // shared turn (retained instead while a metered route's usage is unknown).
            if (state.ledger) this.metering.releaseReservation(state.ledger, opId);
          }
          completedEffects.set(dispatch.callIdentity, opId);
          if (this.opts.drivers[dispatch.driver]?.version !== dispatch.driverVersion) blocked.add(opId);
          cache.set(dispatch.callIdentity, { dispatch, outcome: "value", value: fenced.value });
          continue;
        }
      }
      if (normal && !prior && normal.sideEffect !== "written") {
        if (replacements.has(opId)) continue;
        cache.set(dispatch.callIdentity, { dispatch, outcome: normal.failure ? "failure" : "value", value: normal.value });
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
      completedEffects.set(dispatch.callIdentity, opId);
      if (this.opts.drivers[dispatch.driver]?.version !== dispatch.driverVersion) blocked.add(opId);
      cache.set(dispatch.callIdentity, { dispatch, outcome: "value", value: receipt.value });
    }
    for (const [opId] of [...order].sort((a, b) => a[1] - b[1])) {
      const dispatch = dispatches.get(opId);
      if (dispatch && cache.get(dispatch.callIdentity)?.dispatch.opId === opId) recordedSettlementOrder.push(dispatch.callIdentity);
    }
    // Later work resumes in the most recently recorded fresh checkout, never the tainted
    // run checkout it replaced (spec 6.6); a checkout that no longer exists is not reused
    // (the next op then gets a new fresh checkout, still never the tainted one).
    const latestFresh = freshCheckouts.at(-1);
    if (sameRun && latestFresh && existsSync(latestFresh.binding.path)) {
      this.writerDeadlines.restoreFresh(runId, state.worktree, latestFresh.binding);
    }
    return { settlementCounter, blockedOps: [...blocked] };
  }

  // --- Fenced-writer recovery and committed-writer replacement (spec 6.1, 7.3, 9.3) ------

  /**
   * Reconcile one recorded op against its tagged commit journal (spec 7.3, F41). The
   * expectation comes from the legacy run journal and the run's (or the approved
   * replacement's) recorded assignment; the re-verification reruns the SAME pinned
   * checker through the trusted commit service on the immutable candidate id. Returns
   * `legacy` for an op with no commit journal, so the existing path decides it.
   */
  private async reconcileFencedOp(
    runId: string,
    opId: string,
    dispatch: Extract<JournalRecord, { kind: "dispatch" }>,
    settled: Extract<JournalRecord, { kind: "settle" }> | undefined,
    assignment: CreatedWorktree,
  ): Promise<writerRecovery.WriterReconciliation> {
    const repository = this.repoDir();
    const view = settled as writerRecovery.LegacySettleView | undefined;
    return writerRecovery.reconcileFencedWriter({
      journalPath: this.commitJournalPath(runId, opId),
      repository,
      redactor: this.runs.get(runId)?.redactor ?? createRedactor(),
      expected: {
        runId, opId, branch: assignment.branch, base: assignment.binding.baseCommit, checkout: assignment.binding.path,
        prompt: dispatch.prompt, driver: dispatch.driver, driverVersion: dispatch.driverVersion,
      },
      settled: view
        ? {
            sideEffect: view.sideEffect,
            ...(Object.hasOwn(view, "value") ? { value: view.value } : {}),
            ...(view.failure !== undefined ? { failure: view.failure } : {}),
            ...(view.branch !== undefined ? { branch: view.branch } : {}),
            ...(view.commit !== undefined ? { commit: view.commit } : {}),
            ...(view.resultToolReceipt !== undefined ? { resultToolReceipt: view.resultToolReceipt } : {}),
          }
        : undefined,
      verify: (journal, a, candidate) => this.commitServiceFor(journal, repository, undefined).verifyCandidate(a, candidate),
    });
  }

  /**
   * Decide a committed-writer replacement at a diverged position (spec 6.1, 9.3). The
   * NEW operation's identity binds the revised inputs digest, the effective grant, the
   * permitted scope, the pinned checker, the expected base, the superseded op/commit
   * and the exact run revision. A durable authenticated approval of exactly that gate
   * releases it; a denial keeps the position blocked; otherwise the pending replacement
   * item is raised once (journaled, shown on the card) and dependent work stays blocked.
   */
  private async authorizeWriterReplacement(
    state: RunState,
    input: { opId: string; callIdentity: string; inputsHash: string; stepGrant: Grant; write: WriteRequest; base: string },
  ): Promise<
    | ({ kind: "approved"; supersededCommit: string | null; revision: string } & writerRecovery.ReplacementIdentity)
    | { kind: "pending"; opId: string; gateId: string }
    | { kind: "denied"; opId: string }
  > {
    const supersededCommit = writerRecovery.publishedCommitOf(this.commitJournalPath(state.runId, input.opId), this.repoDir(), state.redactor);
    if (!supersededCommit) return { kind: "denied", opId: input.opId };
    const intent: writerRecovery.ReplacementIntent = {
      runId: state.runId, callIdentity: input.callIdentity,
      supersedes: { opId: input.opId, commit: supersededCommit },
      revision: state.revision, inputsDigest: input.inputsHash, grant: grantCanonicalString(input.stepGrant),
      permitted: input.write.permitted, checker: input.write.checker, expectedBase: input.base,
    };
    const identity = writerRecovery.replacementIdentity(intent);
    const decision = writerRecovery.replacementDecision(path.join(state.dir, "decisions.jsonl"), {
      runId: state.runId, opId: identity.opId, revision: state.revision, gateId: identity.gateId,
      capabilityDigest: state.capability.digest,
    });
    if (decision === "approved") return { kind: "approved", ...identity, supersededCommit, revision: state.revision };
    if (decision === "denied") return { kind: "denied", opId: identity.opId };
    // A pending replacement already durable in the decisions log (raised before a
    // restart) is RE-GATED, never raised a second time (spec 9.3; plan 1.1 item 8 (iv)).
    if (!this.pendingDecisions.pendingItem(identity.opId)) this.regateDurableReplacements(state.runId, state.dir, state.capability.digest);
    if (!this.pendingDecisions.pendingItem(identity.opId)) {
      // The pending replacement names the NEW operation intent (spec 9.3), journaled under
      // the live run lock before the run blocks; an authenticated human decides it later.
      const evidence = {
        replaces: input.opId, supersededCommit, replacement: identity.opId, revision: state.revision,
        inputsDigest: input.inputsHash, expectedBase: input.base, grant: intent.grant,
        scope: input.write.permitted.map((p) => ({ path: p.path, kinds: [...p.kinds] })),
        checker: { ...input.write.checker },
      };
      void this.pendingDecisions.suspend({
        runId: state.runId, opId: identity.opId, revision: state.revision,
        target: { kind: "approval-gate", gateId: identity.gateId },
        evidence, capabilityDigest: state.capability.digest,
      }).then(() => this.afterDecision(state.runId));
    }
    state.observed.pending = this.pendingDecisions.pendingFor(state.runId);
    this.notifyWatchers(state);
    return { kind: "pending", opId: identity.opId, gateId: identity.gateId };
  }

  /**
   * Re-gate every undecided pending replacement of one run from its durable decisions log
   * (spec 9.3): each is registered with the run's durable capability digest and NO new
   * row is journaled, so the authenticated human can decide it on this supervisor and a
   * later resume finds it pending instead of raising a duplicate. Returns how many were
   * re-gated now (an item already pending here is left as is).
   */
  private regateDurableReplacements(runId: string, dir: string, capabilityDigest: string | undefined): number {
    if (!capabilityDigest || !/^[a-f0-9]{64}$/.test(capabilityDigest)) return 0;
    let regated = 0;
    for (const pending of durablePendingReplacements(dir, runId)) {
      if (this.pendingDecisions.pendingItem(pending.opId)) continue;
      try {
        void this.pendingDecisions.restore({ pending, capabilityDigest }).then(() => this.afterDecision(runId));
        regated += 1;
      } catch { /* an invalid durable row is never re-gated (fail closed) */ }
    }
    if (regated > 0 && !this.runs.has(runId) && !this.dormantDecisionRuns.has(runId)) {
      const seeded = createRedactor({ secrets: [...(this.opts.credentialSeeds ?? [])] });
      this.dormantDecisionRuns.set(runId, (value, sink) => seeded.project(value, sink));
    }
    return regated;
  }

  /**
   * Reload, at supervisor startup, every pending committed-writer replacement durable in
   * the work root's runs (spec 9.3; plan 1.1 item 8 (iv)): a fresh supervisor re-gates the
   * SAME items (decidable by an authenticated human, then consumed by the next resume)
   * and never raises a duplicate pending row. Trusted composition calls this once at
   * startup (the daemon does); it is idempotent. Returns how many items were re-gated.
   */
  reloadPendingReplacements(): number {
    let total = 0;
    for (const { runId, dir } of runDirectoriesOf(registryRoot(this.opts.workRoot))) {
      const digest = readJsonIfPresent<{ digest: string }>(path.join(dir, "capability.json"))?.digest;
      total += this.regateDurableReplacements(runId, dir, digest);
    }
    return total;
  }

  /**
   * Run an APPROVED replacement writer live, once (spec 6.1, 7.3). It gets a SEPARATE
   * assignment: its own branch and a fresh checkout cut from the expected base (so the
   * superseded commit is never an ancestor of, nor merged with, the replacement), a
   * durable replacement record, its own legacy dispatch under the distinct op id and its
   * own tagged commit journal bound before dispatch. Settlement runs the same trusted
   * capture -> verify -> publish path, so the new commit is verified before the call
   * returns — and so before any dependent reader can proceed.
   */
  private async dispatchReplacementWriter(
    state: RunState,
    ctx: {
      request: RunRequest; callIdentity: string; position: LogicalPosition;
      replacement: { opId: string; gateId: string; intentDigest: string; task: string; supersededCommit: string | null; revision: string };
      supersedes: string; driver: AgentDriver; req: DispatchRequest; stepGrant: Grant; write: WriteRequest;
      schema: Record<string, unknown> | boolean | undefined; timeoutMs: number | undefined;
      model: string; effort: string; inputsHash: string; worktree: WorktreeBinding;
      scheduler: Scheduler; treeId: string; timings: DispatchTiming[]; createOptions: CreateWorktreeOptions;
      nextPosition: () => number;
    },
  ): Promise<AgentReply> {
    const { replacement: r, driver } = ctx;
    if (writerRecovery.readReplacementRecord(state.dir, r.opId)) {
      throw controlError("replacement-unresolved",
        `the approved replacement ${r.opId} already holds a durable assignment without a recorded settlement`,
        "inspect the replacement assignment and resolve it explicitly");
    }
    const created = await this.worktrees.create({ ...ctx.createOptions, task: r.task, baseCommit: ctx.worktree.baseCommit });
    if (created.binding.baseCommit !== ctx.worktree.baseCommit) {
      throw controlError("replacement-unresolved", "the replacement assignment was not cut from the expected base",
        "resolve the replacement assignment explicitly");
    }
    writerRecovery.writeReplacementRecord(state.dir, {
      opId: r.opId, callIdentity: ctx.callIdentity, supersedes: { opId: ctx.supersedes, commit: r.supersededCommit },
      revision: r.revision, gateId: r.gateId, intentDigest: r.intentDigest, worktree: created,
    });
    const attemptId = `${r.opId}-a1`;
    const credential = mintChildCredential(state.runId, ctx.stepGrant, state.nestingDepth + 1,
      { stepId: ctx.callIdentity, attemptId });
    this.credentials.registerChildCredential(credential);
    state.attemptCredentials.add(credential.digest);
    state.secrets.push(credential.token);
    const req: DispatchRequest = {
      ...ctx.req, opId: r.opId, attemptId,
      worktree: { ...created.binding, branch: created.branch },
      workerEnv: { AFW_CHILD_CREDENTIAL: credential.token, AFW_PARENT_RUN_ID: state.runId },
    };
    const queuedAt = now();
    const release = await ctx.scheduler.acquire(ctx.treeId);
    ctx.timings.push({ opId: r.opId, queuedAt, startedAt: now() });
    state.observed.activeOps.set(r.opId, { driver, driverId: driver.id, model: ctx.model, effort: ctx.effort });
    state.observed.lastResolved = { driverId: driver.id, model: ctx.model, effort: ctx.effort };
    try {
      if (ctx.scheduler.isAborted(ctx.treeId)) throw new SchedulerAborted(ctx.treeId);
      if (state.ledger) {
        this.bindMetering(state, r.opId, driver, req.outputCap ?? null);
        this.metering.holdForInspection(r.opId);
      }
      state.journal.appendSync({
        kind: "dispatch", opId: r.opId, callIdentity: ctx.callIdentity, driver: driver.id, driverVersion: driver.version,
        model: ctx.model, effort: ctx.effort, prompt: ctx.req.prompt,
        options: { ...replayOptions(ctx.req.options), [WRITER_BRANCH_OPTION]: created.branch },
        attachments: [], worktree: { path: created.binding.path, baseCommit: created.binding.baseCommit, owner: created.binding.owner },
        inputDigest: ctx.inputsHash,
      } as JournalRecord);
      const writer = this.bindWriterAssignment({
        runId: state.runId, opId: r.opId, attemptId, driver, stepGrant: ctx.stepGrant,
        prompt: ctx.req.prompt, model: ctx.model, effort: ctx.effort, write: ctx.write,
        worktree: created.binding, branch: created.branch, repository: this.repoDir(),
        position: ctx.position, redactor: this.writerRedactor(state), ...(ctx.timeoutMs !== undefined ? { timeoutMs: ctx.timeoutMs } : {}),
      });
      // The replacement attempt joins the same deadline/stop lifecycle as any live writer.
      this.writerDeadlines.register({ runId: state.runId, opId: r.opId, driverId: driver.id, binding: writer,
        checkout: created.binding.path, grant: ctx.stepGrant });
      return await this.dispatchFencedWriter(state, driver, req, ctx.timeoutMs, ctx.schema, ctx.nextPosition, {
        request: ctx.request, callIdentity: ctx.callIdentity, opId: r.opId, branch: created.branch, writer,
      }, () => this.credentials.revokeChildCredential(credential.digest));
    } finally {
      state.observed.activeOps.delete(r.opId);
      this.credentials.revokeChildCredential(credential.digest);
      state.attemptCredentials.delete(credential.digest);
      if (state.ledger) this.metering.timedOut(state.ledger, r.opId);
      if (!this.writerDeadlines.holdSlot(r.opId, release)) release();
    }
  }

  /**
   * The verified merge set of a run (spec 7.3 step 5, 6.1), authenticated by the run
   * capability: every published, passing writer commit whose assigned ref still equals
   * its receipt, EXCLUDING any commit superseded by an approved replacement. Blocked or
   * unproven effects contribute zero merge entries.
   */
  verifiedMergeSet(runId: string, capabilityToken: string): {
    readonly commits: readonly string[]; readonly superseded: readonly string[]; readonly byOp: Readonly<Record<string, string>>;
  } {
    if (!this.verifyRunCapability(runId, capabilityToken)) {
      throw controlError("unauthorized", "the run capability is missing or wrong; the merge set is refused",
        "present the run capability delivered at run creation");
    }
    const digest = readJsonIfPresent<{ digest: string }>(this.capabilityPath(runId))?.digest;
    return writerRecovery.verifiedMergeSet(runDir(this.opts.workRoot, runId), this.repoDir(), digest, this.runs.get(runId)?.redactor);
  }

  /**
   * The explicit merge of exactly the selected verified commit ids (spec 7.3 step 5),
   * authorized by the run capability AND the receiver-derived write authority (the
   * caller's LIVE grant, never a request field). The trusted side:
   *   1. refuses `grant-denied` when that grant does not permit writes or has narrowed
   *      below the run's producing grant;
   *   2. takes the eligible ids ONLY from the run's verified merge set — an id outside it
   *      (unverified, superseded, failed, or merely an ancestor) is `merge-unverified`;
   *      a branch name or later tip can never enlarge the selection;
   *   3. rechecks each selected commit's receipt, base and publication record in its own
   *      writer commit journal, and its assigned ref at exactly the receipted commit;
   *   4. calls `CommitService.merge` over those journals (every selected journal's lock
   *      held), which accumulates the checked diffs on the base, requires the introduced
   *      ancestors to be exactly the selection and publishes by a CONDITIONAL update of
   *      the destination (a moved destination is `merge-destination-moved`).
   * The outcome is recorded durably under the run.
   */
  async merge(
    runId: string,
    capabilityToken: string,
    request: { readonly commitIds: readonly string[]; readonly destination: string; readonly expectedIntegrationBase: string },
    opts: { readonly writerGrant?: Grant } = {},
  ): Promise<IpcMergeReply> {
    if (!this.verifyRunCapability(runId, capabilityToken)) {
      throw controlError("unauthorized", "the run capability is missing or wrong; the merge is refused",
        "present the run capability delivered at run creation");
    }
    const refuse = (code: MergeRefusalCode, reason: string): IpcMergeReply => this.recordMerge(runId, request, { merged: false, code, reason });
    const writer = opts.writerGrant;
    const producer = this.runGrant(runId);
    if (!writer || !grantAllowsWrite(writer.level) || !producer || raisesAbove(producer, writer)) {
      return refuse("grant-denied", "the receiver-derived authority does not permit publishing this run's verified effects");
    }
    const ids = [...request.commitIds];
    if (ids.length === 0 || new Set(ids).size !== ids.length || !ids.every((id) => /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(id))) {
      return refuse("merge-unverified", "the merge selects no exact, unique commit ids");
    }
    const verified = this.verifiedMergeSet(runId, capabilityToken);
    const opOf = new Map(Object.entries(verified.byOp).map(([opId, commit]) => [commit, opId]));
    for (const id of ids) {
      if (!opOf.has(id)) return refuse("merge-unverified", `commit ${id} is not a published, verified writer commit of this run`);
    }
    const repository = this.repoDir();
    const redactor = this.runs.get(runId)?.redactor;
    const journals: Journal[] = [];
    for (const id of ids) {
      const opId = opOf.get(id)!;
      const journal = new Journal(this.commitJournalPath(runId, opId), repository, undefined, redactor);
      let rows: JournalRecord[];
      try { rows = journal.readAll(); } catch { return refuse("merge-unverified", `the commit journal of ${opId} does not verify`); }
      const receipt = rows.find((row) => row.kind === "receipt" && "format" in row && row.candidateId === id) as
        { readonly expectedBase?: string } | undefined;
      const publication = rows.find((row) => row.kind === "publication" && "format" in row && row.candidateId === id);
      if (!receipt || !publication) return refuse("merge-unverified", `commit ${id} has no passing receipt and durable publication`);
      if (receipt.expectedBase !== request.expectedIntegrationBase) {
        return refuse("merge-unverified", `commit ${id} was verified against a different integration base`);
      }
      journals.push(journal);
    }
    const view = new MergeJournalView(journals);
    const service = this.commitServiceFor(view, repository, undefined);
    let outcome: MergeOutcome;
    try {
      outcome = await service.merge({ integrationBase: request.expectedIntegrationBase, destination: request.destination, commits: ids });
    } catch (error) {
      outcome = { merged: false, reason: error instanceof Error ? error.message : "the checked merge could not complete" };
    }
    return this.recordMerge(runId, request, mergeReplyFromOutcome(outcome));
  }

  /** Durably record one explicit merge outcome under the run (evidence; never authority). */
  private recordMerge(
    runId: string,
    request: { readonly commitIds: readonly string[]; readonly destination: string; readonly expectedIntegrationBase: string },
    reply: IpcMergeReply,
  ): IpcMergeReply {
    try {
      const record = { at: Date.now(), commitIds: [...request.commitIds], destination: request.destination,
        expectedIntegrationBase: request.expectedIntegrationBase, reply };
      writeDurableJson(path.join(runDir(this.opts.workRoot, runId), "merges", `${sha256(JSON.stringify(record))}.json`), record);
    } catch { /* the merge outcome stands either way */ }
    return reply;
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
    opts: { readonly revisedScript?: string; readonly readerGrant?: Grant } = {},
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
      // Migration: a run created before owner tokens stopped being persisted may have
      // a `control/owner.token` bearer on disk. Remove it under the lock so no
      // recoverable bearer material survives; the digest verifier is sufficient.
      this.purgeLegacyOwnerToken(runId);
      const journalPath = path.join(dir, "journal.jsonl");
      const records = new Journal(journalPath, undefined, release).readAll();
      const request: RunRequest = {
        // A CLI-selected revised script (F12) replaces the persisted source for the
        // live portion; the recorded journal still gates the strict-prefix replay, so
        // the unchanged prefix is reused and divergence re-dispatches from the first
        // changed call. The resume is authenticated by the PRESENTED capability.
        script: opts.revisedScript ?? persisted.script,
        scriptId: persisted.scriptId,
        args: persisted.args,
        driverId: persisted.driverId,
        callerGrant: persisted.callerGrant,
        capability: { runId, token: capabilityToken, digest: digestToken(capabilityToken) },
        // Carry the resumer's LIVE reader grant as an additional ceiling (#2): the
        // resumed run is intersected down to the resumer's current authority, so a
        // narrowed resumer cannot act beyond what it now holds. Absent a reader grant
        // (no session), the run resumes at its persisted requested grant.
        ...(opts.readerGrant
          ? { requestedGrant: intersectGrants([persisted.requestedGrant ?? persisted.callerGrant, opts.readerGrant]) }
          : persisted.requestedGrant ? { requestedGrant: persisted.requestedGrant } : {}),
        ...(persisted.profile ? { profile: persisted.profile } : {}),
        ...(persisted.hostInherited ? { hostInherited: persisted.hostInherited } : {}),
        ...(persisted.profiles ? { profiles: persisted.profiles } : {}),
        ...(persisted.interaction ? { interaction: persisted.interaction } : {}),
        ...(persisted.parentRunId ? { parentRunId: persisted.parentRunId } : {}),
        ...(persisted.childCredentialDigest ? { childCredentialDigest: persisted.childCredentialDigest } : {}),
        // Restore the shared-turn binding so a budgeted run resumes its ordered budget
        // observations: replay reproduces the recorded reads/admissions in order and the
        // live ledger applies only to new work past the cached-to-live boundary (F30/F44).
        ...(persisted.turnIdentity ? { turnIdentity: persisted.turnIdentity } : {}),
        ...(persisted.budgetTotal !== undefined ? { budgetTotal: persisted.budgetTotal } : {}),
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
  status(runId: string, capabilityToken: string,
    opts: { readonly readerGrant?: Grant; readonly liveReaderGrant?: () => Grant } = {}): ProgressCard {
    if (!this.verifyRunCapability(runId, capabilityToken)) {
      throw controlError(
        "unauthorized",
        "the run capability is missing or wrong; status is refused",
        "present the run capability delivered at run creation",
      );
    }
    // A reader whose LIVE authority has narrowed below the run's producing grant is not
    // served the card (spec 6.1, plan 1.1 item 9b); absent a reader grant the check is a
    // no-op (a trusted in-process caller), exactly as for `result`.
    const reader = opts.liveReaderGrant?.() ?? opts.readerGrant;
    const producer = this.runGrant(runId);
    if (reader && producer && raisesAbove(producer, reader)) {
      throw controlError("reader-grant-insufficient",
        "the run was produced under authority the current reader no longer holds; status is refused",
        "read with a grant at least as broad as the producing run's resolved grant");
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
      budget: report.budget ?? null,
      worktrees: [report.worktree.path],
      blockedCount: report.blockedOps?.length ?? 0,
    });
  }

  private renderObserved(state: RunState): ProgressCard {
    const o = state.observed;
    const elapsed = Math.max(0, Math.round((o.endedAt ?? now()) - o.startedAt));
    // Each active task line carries its call's named phase (plan 1.1 item 9; the progress
    // contract's optional `task.phase`), rendered and validated by `renderProgressCard`.
    const activeTasks = [...o.activeOps.values()].map((op) => ({
      harness: op.driverId,
      model: op.model,
      effort: op.effort,
      elapsedMs: elapsed,
      state: "running",
      ...(op.phase !== undefined ? { phase: op.phase } : {}),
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
    // The run plan (spec 9.2): the phases the run's calls declared, in order; a phase
    // with an in-flight call is active (its in-flight calls are its remaining stages).
    const activePhases = new Map<string, number>();
    for (const op of o.activeOps.values()) if (op.phase) activePhases.set(op.phase, (activePhases.get(op.phase) ?? 0) + 1);
    const plan = o.phases && o.phases.length > 0 ? { phases: o.phases.map((name) => ({
      name, stagesRemaining: activePhases.get(name) ?? 0,
      state: activePhases.has(name) ? "active" as const : o.phase === "running" ? "pending" as const : "done" as const,
    })) } : undefined;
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
      // #3: show the shared-turn budget balance on the card (non-recording snapshot),
      // so the same balance scripts see is visible to a watcher; null for an unbudgeted run.
      budget: state.ledger ? this.budgetReport(state.ledger) : null,
      worktrees: [state.worktree.path],
      blockedCount: o.blockedOps.length,
      ...(pendingItem ? { pendingItem } : {}),
      ...(plan ? { plan } : {}),
    });
  }

  /**
   * Stop a run (spec 6.6, F29), authenticated by the run capability. Cancellation
   * reaches each in-flight op's OWNING driver (not a single default driver) and
   * DISTINGUISHES a request from a confirmation: a request is recorded immediately,
   * a confirmation only when the owning driver reports observed termination. Stopping
   * also aborts the run tree's scheduler, so queued work never starts (F21). A
   * terminal run has nothing to cancel, so `stopped` is false — never an invented true.
   *
   * The run's TERMINAL STATUS after a stop is the script's own outcome, deliberately: the
   * spec defines stop as a cancellation REQUEST routed to the owning drivers (6.6; 8.2
   * `stop`, 8.3 `workflow_stop` "cancellation", 8.4 "`stop` requests cancellation while
   * the promise is pending") and defines no stopped run status. Each cancelled call
   * settles as a terminal failure that returns a genuine `null` to the guest (spec 5.B),
   * so the guest runs to its end and the run reports `completed` with whatever the script
   * returned (typically `value: null`), or `failed` if the script throws. The stop itself
   * is evidenced by this reply (`stopped: true`) and the per-op cancellation outcomes
   * (requested vs confirmed); the IPC `result`, MCP `workflow_result` and library
   * surfaces all read the same terminal report.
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
    // Stop fans out across the WHOLE run tree (spec 6.6): abort the shared scheduler,
    // then every run that shares the tree id — the parent AND its live/suspended
    // children — so a child driver always sees cancellation and a stalled op never
    // blocks the next request.
    const treeRuns = [...this.runs.values()].filter((run) => run.treeId === state.treeId);
    const hadRunningWork = treeRuns.some((run) => run.observed.phase === "running");
    for (const run of treeRuns) run.scheduler.abort(run.treeId);

    // Revoke every live per-attempt child credential across the tree (B6): a stopped
    // worker cannot retain child-creation authority (spec 9.4).
    for (const run of treeRuns) {
      for (const digest of [...run.attemptCredentials]) {
        this.credentials.revokeChildCredential(digest);
        run.attemptCredentials.delete(digest);
      }
    }

    // Settle every SUSPENDED wait across the tree so the awaiting calls unblock rather
    // than hang (a stopped needs-input/approval resolves as denied).
    let settledWaits = 0;
    for (const run of treeRuns) {
      settledWaits += this.pendingDecisions.cancelFor(run.runId);
      this.afterDecision(run.runId);
    }

    // Record each ACTIVE op's cancellation REQUEST immediately, then fan the
    // cancellations out to their OWNING drivers in PARALLEL (never serial-await, so a
    // stalled driver cannot hold up the rest). Confirmation is recorded independently.
    const pending: Array<{ run: RunState; opId: string; result: Promise<{ cancelled: string }> }> = [];
    for (const run of treeRuns) {
      for (const [opId, active] of run.observed.activeOps) {
        run.observed.cancellations.set(opId, "requested");
        // A live fenced writer is first CLOSED under its commit-journal lock (revocation
        // + owning-driver cancellation request, fsynced), so no effect of the stopped
        // attempt can publish (spec 6.6, 7.3); then its owning driver is asked to cancel.
        const closed = this.writerDeadlines.isWriter(opId)
          ? this.writerDeadlines.revoke(opId, "stop", run.worktree).then((outcome) => {
              if (outcome.revoked && run.ledger) this.metering.holdForInspection(opId);
              return outcome.revoked;
            })
          : Promise.resolve(true);
        pending.push({ run, opId, result: closed.then((cancel) => {
          // A confined attempt's dispatch context is aborted with the cancellation request.
          if (cancel) active.abort?.abort();
          return cancel ? active.driver.cancel(opId).catch(() => ({ cancelled: "unknown" })) : { cancelled: "settled" };
        }) });
      }
    }
    const outcomes = await Promise.all(pending.map(async (entry) => ({ ...entry, cancelled: (await entry.result).cancelled })));
    // A stopped writer proceeds to inspection only on an independent fence witness.
    for (const { opId } of outcomes) {
      if (this.writerDeadlines.isRevoked(opId)) await this.writerDeadlines.reconcile(opId).catch(() => undefined);
    }
    let stopped = false;
    for (const { run, opId, cancelled } of outcomes) {
      if (cancelled === "confirmed") { run.observed.cancellations.set(opId, "confirmed"); stopped = true; }
      else if (cancelled === "best-effort") { stopped = true; }
    }
    // A stop that settled a suspended wait or delivered a cancellation is a real stop,
    // even if no driver reported a confirmed/best-effort termination synchronously.
    if (settledWaits > 0 || outcomes.length > 0 || hadRunningWork) stopped = true;
    return { stopped };
  }

  /** The cancellation outcome recorded for an op (request vs confirmation), for tests. */
  cancellationOf(runId: string, opId: string): "requested" | "confirmed" | undefined {
    return this.runs.get(runId)?.observed.cancellations.get(opId);
  }

  /**
   * Verified telemetry recovery for a run's turn (spec 6.3, F27), authenticated by the
   * run capability. For each operation whose usage was lost on a METERED route, the
   * OWNING route's trusted meter is asked for its reading; only its final cumulative
   * count is minted and reconciled (charging the missing delta once). A partial or
   * repeated partial reading is rejected and admission stays closed.
   */
  async reconcileTelemetry(runId: string, capabilityToken: string): Promise<TelemetryReconciliation> {
    if (!this.verifyRunCapability(runId, capabilityToken)) {
      throw controlError("unauthorized", "the run capability is missing or wrong; telemetry reconciliation is refused",
        "present the run capability delivered at run creation");
    }
    const ledger = this.runs.get(runId)?.ledger;
    if (!ledger) return { recovered: [], rejected: [], outstanding: [] };
    return this.metering.reconcile(ledger, (fields) => this.mintUsageReading(fields));
  }

  /**
   * Admit a PROBED host-usage feed for a shared turn (spec 6.2, 12.2; F27), trusted
   * composition only — never a client route. The feed is admitted only with the probe
   * attestation the contract defines (`hostTurnFeed` observed true on the host's verified
   * capability record and probe report) and only for the turn it attests; anything else
   * is refused `host-feed-unattested` with zero effect (no turn opened, no observation).
   * Once admitted, the turn is ONE Workflow-compatible authority: the host's readings
   * authenticate through its feed, every worker reading only as one this supervisor
   * minted from an observed settlement, and runs joining the turn identity share it.
   */
  openHostTurn(admission: HostTurnFeedAdmission): { readonly identity: string; readonly mode: "workflow-compatible";
    readonly probeId: string; readonly reportDigest: string } {
    const verdict = admitHostTurnFeed(admission);
    if (!verdict.admitted) {
      throw controlError("host-feed-unattested", verdict.reason,
        "admit only a host integration whose turn feed a GATE-2 probe observed, for the turn it attests");
    }
    if (this.admissionOwner.has(admission.identity)) {
      throw controlError("host-feed-unattested", "the shared turn is already open under another admission",
        "admit the host feed before any run joins the turn");
    }
    const feed = admission.feed;
    const composed = {
      observeTurn: () => feed.observeTurn(),
      authenticate: (evidence: unknown, identity: string): SourceReading & { readonly turnIdentity: string } =>
        evidence && typeof evidence === "object" && this.issuedUsageReadings.has(evidence)
          ? { ...(evidence as SourceReading), turnIdentity: identity }
          : feed.authenticate(evidence, identity),
    };
    this.admissionOwner.open({ mode: "workflow-compatible", identity: admission.identity, total: admission.total, feed: composed,
      ...(admission.store ? { store: admission.store } : {}) });
    return { identity: admission.identity, mode: "workflow-compatible", probeId: verdict.probeId, reportDigest: verdict.reportDigest };
  }

  /**
   * Charge one host reading to an admitted host turn (spec 6.2, 6.4): authenticated by the
   * turn's attested feed, deduplicated per source. A turn without an admitted feed is
   * refused (`host-feed-unattested`) and nothing is recorded.
   */
  recordHostUsage(identity: string, evidence: unknown): void {
    const ledger = this.admissionOwner.has(identity) ? this.admissionOwner.authorityFor(identity) : undefined;
    if (!ledger || ledger.mode !== "workflow-compatible") {
      throw controlError("host-feed-unattested", "no probed host feed is admitted for this turn",
        "admit the host integration's attested feed for the turn first");
    }
    ledger.charge(evidence);
  }

  /**
   * The provider-recovery plan and the last resume lookup of one operation (spec 3.1,
   * F41), authenticated by the run capability. An unprobed route reports its prerequisite.
   */
  operationRecoveryOf(runId: string, capabilityToken: string, opId: string):
      { readonly plan?: ProviderRecoveryStatus; readonly lookup?: ProviderLookupOutcome } {
    if (!this.verifyRunCapability(runId, capabilityToken)) {
      throw controlError("unauthorized", "the run capability is missing or wrong; the recovery record is refused",
        "present the run capability delivered at run creation");
    }
    return providerRecoveryOf(runDir(this.opts.workRoot, runId), opId);
  }

  /**
   * Reconcile a run's revoked (timed-out or stopped) fenced writers (spec 6.6, 7.3;
   * F29), authenticated by the run capability. Each attempt proceeds to inspection only
   * on an independent fence witness: its whole late diff is quarantined under a private
   * reference, its disposition recorded and its checkout retired. Without a witness it
   * stays pending and fenced.
   */
  async reconcileFencedWriters(runId: string, capabilityToken: string): Promise<WriterReconciliation[]> {
    if (!this.verifyRunCapability(runId, capabilityToken)) {
      throw controlError("unauthorized", "the run capability is missing or wrong; writer reconciliation is refused",
        "present the run capability delivered at run creation");
    }
    return this.writerDeadlines.reconcileRun(runId);
  }

  /** The fenced-writer attempts of a run and their revocation/inspection state (for tests and status). */
  fencedWriterReport(runId: string): { attempts: FencedWriterAttemptReport[]; lateRefusals: readonly LateRefusal[] } {
    return { attempts: this.writerDeadlines.report(runId), lateRefusals: this.writerDeadlines.lateRefusals(runId) };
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
    // Validate the creation params and resolve an omitted driver/script at the
    // receiver (never stringify a missing field), then enforce driver eligibility on
    // the RESOLVED driver BEFORE any run directory is claimed (spec 8.3).
    const resolved = this.resolveCreationParams(request);
    this.assertPublicDriverEligible(resolved.driverId);
    // Admit the verbatim args at the receiver BEFORE claiming a run directory, so a
    // credential-bearing creation leaves zero run entries (spec 13.1).
    if (this.admitArgs(request.args ?? null).kind !== "admitted") {
      throw controlError("credential-bearing-input", "credential-bearing-input", "supply credential-free args");
    }
    const { runId } = this.allocateRunDir();
    const capability = mintRunCapability(runId);
    return this.beginDetached(
      {
        ...request,
        ...resolved,
        runId,
        callerGrant: opts.ceiling,
        requestedGrant: request.requestedGrant ?? opts.ceiling,
        capability,
        publicRoute: true,
      },
      projectPolicy,
      capability,
      opts.deliver,
    );
  }

  /**
   * Validate a public creation's params and resolve an omitted driver/script at the
   * receiver. A missing driver falls back to the configured default; a missing script
   * or script id is refused rather than stringified to `"undefined"` (spec 8.3).
   */
  private resolveCreationParams(
    request: { readonly script?: unknown; readonly scriptId?: unknown; readonly driverId?: unknown },
  ): { script: string; scriptId: string; driverId: string } {
    if (typeof request.script !== "string" || request.script.length === 0) {
      throw controlError("invalid-creation-params", "a run creation requires a workflow script source",
        "supply the workflow script source");
    }
    const driverId =
      typeof request.driverId === "string" && request.driverId.length > 0
        ? request.driverId
        : this.opts.defaultDriverId;
    if (!driverId) {
      throw controlError("invalid-creation-params",
        "a run creation requires a driver id and no service default is configured",
        "select a driver id or configure a service default driver");
    }
    const scriptId =
      typeof request.scriptId === "string" && request.scriptId.length > 0 ? request.scriptId : "workflow";
    return { script: request.script, scriptId, driverId };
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
    const resolved = this.resolveCreationParams(request);
    this.assertPublicDriverEligible(resolved.driverId);
    if (this.admitArgs(request.args ?? null).kind !== "admitted") {
      throw controlError("credential-bearing-input", "credential-bearing-input", "supply credential-free args");
    }
    const tree = this.parentTreeOf(cred);
    const { runId } = this.allocateRunDir();
    const capability = mintRunCapability(runId);
    return this.beginDetached(
      {
        ...withoutTurn(request),
        ...resolved,
        runId,
        callerGrant: cred.ceiling,
        requestedGrant: requested,
        parentRunId: cred.parentRunId,
        childCredentialDigest: cred.digest,
        capability,
        nestingDepth: cred.depth,
        publicRoute: true,
        ...tree,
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
    opts: { readonly wait?: boolean; readonly readerGrant?: Grant; readonly liveReaderGrant?: () => Grant;
      readonly onProgress?: (card: ProgressCard) => void; readonly signal?: AbortSignal } = {},
  ): Promise<{ status: RunStatus | "running"; value?: unknown; error?: string; logs?: readonly (readonly unknown[])[] }> {
    if (!this.verifyRunCapability(runId, capabilityToken)) {
      throw controlError("unauthorized", "the run capability is missing or wrong; result is refused",
        "present the run capability delivered at run creation");
    }
    // The client-facing log relay (spec 5 F31): the latest execution's journaled
    // `log(...)` lines, verbatim and in call order, on this same authenticated surface.
    const relay = (lines?: readonly (readonly unknown[])[]) => {
      const logs = lines ?? this.logRelays.get(runId) ?? latestExecutionLogs(runDir(this.opts.workRoot, runId));
      return logs.length > 0 ? { logs: logs.map((line) => [...line]) } : {};
    };
    // B7 (F43): authorize the read against durable PRODUCING provenance AND the live
    // reader grant. A reader whose current authority has narrowed below the grant the
    // value was produced under cannot retrieve or reuse it, even with a valid
    // capability (spec 6.1); an absent reader grant (no connection session) falls back
    // to the producing grant, so the check is a no-op until a live reader grant is bound.
    const authorizeRead = (producer = this.runGrant(runId)) => {
      const reader = opts.liveReaderGrant?.() ?? opts.readerGrant;
      if (reader && producer && raisesAbove(producer, reader)) {
        throw controlError("reader-grant-insufficient",
          "the value was produced under authority the current reader no longer holds; the read is refused",
          "read with a grant at least as broad as the producing run's resolved grant");
      }
    };
    authorizeRead();
    const completion = this.completions.get(runId);
    if (opts.wait && completion) {
      // Subscribe the waiting reader to LIVE run changes (#8): a later phase/question/
      // approval emits a card whose runId matches this run (identity-checked), and the
      // subscription is removed on reply. The sink only forwards cards for THIS run.
      const live = this.runs.get(runId);
      // Every streamed card is re-authorized against the LIVE reader grant at delivery
      // (review B2): once the reader narrows below the producing grant, notifications
      // are suppressed (the final read is then refused as well).
      const sink = opts.onProgress
        ? (card: ProgressCard) => {
            if (card.runId !== runId) return;
            try { authorizeRead(); } catch { return; }
            opts.onProgress!(card);
          }
        : undefined;
      if (sink && live) live.watchers.add(sink);
      const aborted = Promise.withResolvers<never>();
      const disconnect = () => aborted.reject(new Error("control reader disconnected"));
      opts.signal?.addEventListener("abort", disconnect, { once: true });
      if (opts.signal?.aborted) disconnect();
      try {
        const result = await (opts.signal ? Promise.race([completion, aborted.promise]) : completion);
        authorizeRead(result.resolvedGrant);
        return { status: result.status, ...(result.value !== undefined ? { value: result.value } : {}),
          ...(result.error ? { error: result.error } : {}), ...relay(result.logs) };
      } finally {
        opts.signal?.removeEventListener("abort", disconnect);
        if (sink && live) live.watchers.delete(sink);
      }
    }
    // A non-waiting read returns the durable terminal outcome (value + error, not just
    // status) when the run has settled, so a terminal read survives process death.
    const report = readJsonIfPresent<DurableReport>(path.join(runDir(this.opts.workRoot, runId), "report.json"));
    if (report) {
      authorizeRead(report.resolvedGrant);
      return { status: report.status,
        ...(report.value !== undefined ? { value: report.value } : {}),
        ...(report.error ? { error: report.error } : {}), ...relay() };
    }
    // No terminal report yet. A non-waiting read NEVER hangs: a live run returns a
    // pending snapshot immediately (spec 8.2); only a truly unknown run is refused.
    if (completion || this.runs.has(runId)) {
      return { status: "running" };
    }
    throw controlError("unknown-run", `no run ${runId} is known to this supervisor`, "start the run first");
  }

  /**
   * Authorize one read of a run against the reader's LIVE grant before anything of the
   * run is delivered (spec 6.1; review B2): the run capability is required, and a reader
   * whose current authority has narrowed below the producing grant is refused
   * `reader-grant-insufficient` before the first card is streamed.
   */
  authorizeRead(runId: string, capabilityToken: string, liveReaderGrant: () => Grant): void {
    if (!this.verifyRunCapability(runId, capabilityToken)) {
      throw controlError("unauthorized", "the run capability is missing or wrong; the read is refused",
        "present the run capability delivered at run creation");
    }
    const producer = this.runGrant(runId);
    const reader = liveReaderGrant();
    if (producer && raisesAbove(producer, reader)) {
      throw controlError("reader-grant-insufficient",
        "the run was produced under authority the current reader no longer holds; the read is refused",
        "read with a grant at least as broad as the producing run's resolved grant");
    }
  }

  /**
   * Register a trusted host integration's attested ceiling (spec 7.6). The ceiling is
   * resolved at the receiver from this attestation, never from a request field, and
   * carries an expiry (default one hour; renewed on re-registration) so a stale
   * attestation cannot grant authority indefinitely. The `hostEvidence` is a
   * non-secret reference to the attested principal/session.
   */
  registerHostIntegration(hostEvidence: string, ceiling: Grant, opts: { readonly ttlMs?: number } = {}): void {
    if (!hostEvidence.trim()) throw controlError("invalid-host-evidence", "host evidence must be non-empty",
      "supply the attested host principal/session reference");
    const ttl = opts.ttlMs ?? HOST_CEILING_TTL_MS;
    this.hostCeilings.set(hostEvidence, { grant: ceiling, expiresAt: Date.now() + ttl });
  }

  /**
   * Resolve the receiver-derived ceiling for an attested host integration (spec 7.6),
   * or `undefined` when none is registered or the attestation has expired. The
   * receiver refuses a top-level creation with `grant-evidence-missing` when this is
   * absent (a credential-less request is never a fresh caller).
   */
  resolveHostCeiling(hostEvidence: string | undefined): Grant | undefined {
    return this.hostCeilingBinding(hostEvidence)?.grant;
  }

  /** The connection-bindable host ceiling with its expiry (for the session installer). */
  hostCeilingBinding(hostEvidence: string | undefined): { grant: Grant; expiresAt: number } | undefined {
    if (!hostEvidence) return undefined;
    const binding = this.hostCeilings.get(hostEvidence);
    if (!binding || binding.expiresAt <= Date.now()) return undefined;
    return binding;
  }

  /** The configured default driver id (resolves an omitted `driverId` at the receiver). */
  defaultDriverId(): string | undefined {
    return this.opts.defaultDriverId;
  }

  /**
   * Whether a driver id is publicly selectable (eligible for a client-selected
   * creation or per-call route). When no public set is configured every registered
   * driver is selectable (direct supervisor use in unit tests); the daemon configures
   * the production set, so an injected test/recording driver is reachable only through
   * trusted service configuration under a public id, never a client-selected id.
   */
  isPublicDriver(driverId: string): boolean {
    const allow = this.opts.publicDriverIds;
    return allow === undefined || allow.includes(driverId);
  }

  /**
   * Resolve a client-selected driver id for a PUBLIC creation route, refusing a
   * registered-but-ineligible id (`driver-ineligible`) and an unregistered id
   * (`unknown-driver`) BEFORE any run directory is claimed (spec 8.3).
   */
  private assertPublicDriverEligible(driverId: string): void {
    if (this.isPublicDriver(driverId)) {
      if (!this.opts.drivers[driverId]) {
        throw controlError("unknown-driver", `no driver registered with id "${driverId}"`,
          "select a registered, publicly eligible driver");
      }
      return;
    }
    if (this.opts.drivers[driverId]) {
      throw controlError("driver-ineligible",
        `the driver "${driverId}" is a service-selected driver and cannot be selected on a public route`,
        "select a publicly eligible driver; service/test drivers are reachable only through trusted service configuration");
    }
    throw controlError("unknown-driver", `no driver registered with id "${driverId}"`,
      "select a registered, publicly eligible driver");
  }

  /** Answer a suspended needs-input question (spec 9.3). */
  answerQuestion(req: AnswerRequest): DecisionResult {
    const result = this.decisionAuthority.answer(req);
    if (result.status === "answered") this.afterDecision(req.runId);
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
    this.notifyWatchers(state);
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
    if (state) {
      state.observed.pending = this.pendingDecisions.pendingFor(runId);
      this.notifyWatchers(state);
    }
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

  private async recordLifecycle(state: RunState, lifecycle: RunLifecycle, required = false): Promise<void> {
    try {
      await this.registryWriter.record(state.runId, state.entrypoint, lifecycle, state.lockOwner);
    } catch (err) {
      // The initial creation publication is REQUIRED (an acknowledged run must be
      // discoverable); a later transition's discovery write is best-effort and never
      // fails a run that already did its work (spec 8.1).
      if (required) throw err;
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
    const tree = this.parentTreeOf(cred);
    return this.run(
      {
        ...withoutTurn(request),
        callerGrant: cred.ceiling,
        requestedGrant: requested,
        parentRunId: cred.parentRunId,
        childCredentialDigest: cred.digest,
        // The child runs AT the credential's depth, so ITS child credential is one
        // deeper and the authenticated route cannot reset the nesting depth (F22).
        nestingDepth: cred.depth,
        ...tree,
      },
      projectPolicy,
    );
  }

  /**
   * The run tree a credential-created child JOINS (spec 6.6, plan 1.1 item 9c): the
   * parent's tree id and its shared scheduler — so the concurrency pool, the per-tree
   * agent cap and the tree-wide abort are atomic across the parent and every child it
   * creates through a credential, exactly as for a `workflow()` child — and the
   * parent's shared turn, so the child's token admissions count against the same
   * tree-wide budget. Always the PARENT's values, overriding anything the request
   * carries — the trusted turn fields included, and their ABSENCE included (a parent with
   * no turn yields a child with none, whatever the request supplied).
   *
   * The parent must be an ACTIVE execution (orchestrator decision on review M2; spec 6.6,
   * 7.6): a credential whose parent is unknown to this supervisor, or whose execution has
   * ended (completed, failed, interrupted, blocked or stopped), creates nothing — honouring
   * a terminal parent's credential would create a child after the parent's authority and
   * shared resources ended. Refused with the typed `parent-not-active`.
   */
  private parentTreeOf(cred: ChildCredential): Pick<RunRequest, "treeId" | "scheduler" | "turnIdentity" | "budgetTotal"> {
    const parent = this.runs.get(cred.parentRunId);
    if (!parent) {
      throw controlError("no-child-credential",
        "the child credential's parent run is not live in this supervisor; the child is refused",
        "create the child from the live parent run");
    }
    if (parent.observed.phase !== "running" || parent.observed.endedAt !== undefined || parent.scheduler.isAborted(parent.treeId)) {
      throw controlError("parent-not-active",
        "the child credential's parent execution has ended; a child is created only while its parent runs",
        "create the child from the parent run while it is still executing");
    }
    return {
      treeId: parent.treeId,
      scheduler: parent.scheduler,
      ...(parent.ledger ? { turnIdentity: parent.ledger.identity, budgetTotal: parent.ledger.total } : {}),
    };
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

  private writeReport(
    state: RunState,
    info: { status: RunStatus; precedence: Record<string, ResolvedModelEffort>; meta: unknown;
      value?: unknown; error?: string },
  ): void {
    // Persist the inspected terminal value/error (not just the status), so a terminal
    // read after process death returns the real outcome (spec 8.2). The value is
    // projected through the run's live-secret redactor before it reaches disk.
    let value: unknown;
    if (info.value !== undefined) {
      const projected = state.project(info.value, "full-result");
      value = projected.kind === "admitted" ? projected.value : undefined;
    }
    const report: DurableReport = {
      runId: state.runId,
      status: info.status,
      entrypoint: state.entrypoint,
      driverId: state.defaultDriver.id,
      resolvedGrant: state.resolvedGrant,
      meta: info.meta,
      precedence: info.precedence,
      worktree: state.worktree,
      ...(state.ledger ? { budget: this.budgetReport(state.ledger) } : {}),
      blockedOps: [...state.observed.blockedOps],
      ...(value !== undefined ? { value } : {}),
      ...(info.error ? { error: info.error } : {}),
    };
    writeDurableJson(path.join(state.dir, "report.json"), report);
  }

  private async cleanupWorktree(state: RunState): Promise<void> {
    // Remove the worktree only when it is verified clean (never force-remove dirty).
    if (existsSync(state.worktree.path) && !this.writerDeadlines.isPendingCheckout(state.runId, state.worktree.path)) {
      await this.worktrees.remove(this.repoDir(), state.worktree.path);
    }
    // A settled writer's private checkout is retired only when clean (spec 7.1); one that
    // is not is retained and recorded durably for inspection, never force-removed.
    for (const retained of await this.writerDeadlines.cleanupSettled(state.runId, state.worktree.path)) {
      try {
        writeDurableJson(path.join(state.dir, "retained-checkouts", `${retained.opId}.json`), retained);
      } catch { /* the checkout itself is retained either way */ }
    }
    // Likewise any clean fresh checkout cut after a revoked writer tainted the run's.
    await this.writerDeadlines.cleanupFresh(state.runId, (checkout) => this.worktrees.remove(this.repoDir(), checkout));
  }

  private budgetReport(ledger: BudgetLedger): NonNullable<DurableReport["budget"]> {
    const budget = ledger.snapshot();
    return { ...budget, remaining: budget.total === null ? null : Math.max(0, budget.total - budget.spent) };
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
  readonly budget?: ReturnType<BudgetLedger["snapshot"]> & { readonly remaining: number | null };
  readonly blockedOps?: string[];
  /** The inspected terminal value (completed runs), so a terminal read survives restart. */
  readonly value?: unknown;
  /** The redacted terminal error message, when the run failed. */
  readonly error?: string;
}

/**
 * The enforcement a run's established boundary ACTUALLY attests, by confinement kind
 * (spec 7.6). A real `os-enforced` confinement attests `os-sandbox` per dimension; a
 * `test-double` (policy/adapter) boundary attests at most `tool-policy` — never
 * os-sandbox; an `unprovisioned` boundary attests nothing. A step that requires a
 * stronger minimum than the boundary attests is refused before dispatch.
 */
function observedEnforcement(confinement: "unprovisioned" | "os-enforced" | "test-double"): EnforcementMinima | undefined {
  if (confinement === "os-enforced") return { write: "os-sandbox", network: "os-sandbox" };
  if (confinement === "test-double") return { write: "tool-policy", network: "tool-policy" };
  return undefined;
}

/**
 * Dispatch one request, handing the production `DriverContext` to the driver only on
 * the confined path (an unconfined in-process dispatch keeps the one-argument call).
 */
function dispatchWith(driver: AgentDriver, req: DispatchRequest, ctx: DriverContext | undefined): Promise<Settlement> {
  return ctx ? driver.dispatch(req, ctx) : driver.dispatch(req);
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
