import { createHash, randomUUID } from "node:crypto";
import { dlopen, read, type Pointer } from "bun:ffi";
import { chmodSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { controlObservationDigestOf, crossRunReceiptBodiesDigestOf, crossRunReceiptBodiesOf, crossRunResultsDigestOf, disqualifiesHarnessTurnRoute, evidenceDigest, isRealDigest, isWindowsCreationTokenFacts, windowsWorkerTokenPolicyError,
  GIT_ADMIN_SUPPLEMENTAL_TRIALS, gitAdminPositiveName, gitAdminPositiveValue, gitAdminTrialTargetMatches, osControlChallengeOf, osCrossRunReceiptBodiesDigestOf,
  HARNESS_TURN_HOOK_BASIS, HARNESS_TURN_PREREQUISITE, allowsHarnessTurnSpentAttempts, harnessTurnActionsError, isHarnessTurnDenialOperations, isHarnessTurnHookPair,
  isHarnessTurnOutcome, isHarnessTurnRouteConditionOutcome, isHarnessTurnSpentAttempts, ownerRunStoreGrantDigest, verifiesRunStoreAccess,
  type GitAdminIssuanceBaseline, type RunStoreAccessMeasurement, type RunStoreRights,
  type BrokerToolCallRecord, type ControlObservation, type CrossRunIssuance, type GitAdminIssuance, type GitAdminTrialIssuance, type GitAdminTrialKind,
  type GitAdminTrialPositiveControl, type GitAdminWorkerIssuance, type HarnessStageEvidence, type HarnessTurnActionId, type HarnessTurnOutcome, type HarnessTurnSpentAttempts,
  type IssuedCreationToken, type LaunchIssuanceRecord, type OsCrossRunReceipt, type OsCrossRunWorkerReceipts, type WindowsCreationTokenFacts,
  type WindowsInspectedCreationTokenFacts } from "@afw/schemas";
import { repoRoot, resolveWorkRoot } from "../../../../scripts/env-bootstrap.ts";
import { BoundaryPolicy, type BoundaryConfig, type ConfinementApplier, type ConfinementSpawn,
  type WorkerExecutionBoundary } from "../execution-boundary.ts";
import { grantAllowsWrite, grantCanonicalString, readOnlyGrant } from "../permissions/grant.ts";
import type { DispatchRequest } from "../drivers/types.ts";
import { brokerObserverBelongsTo, WorkerBroker, type BrokeredMount, type BrokeredToolDescriptor, type BrokerRefusalObserver } from "../contracts/broker.ts";
import type { FenceBinding, IssuedFenceWitness, OperationAssignment, WriterFenceSource } from "../contracts/commit-service.ts";
import type { ConfinedRouteRequirements } from "../contracts/route-enumeration.ts";
import { registryRoot, runRegistryEntryPath, RUN_REGISTRY_ENTRY_FILENAME } from "../contracts/run-registry.ts";
import { defaultIdentitySource, type WorkerIdentity, type WorkerIdentitySource } from "./identity.ts";
import { bootstrapConfigDigest, controlObservationOfTrusted, crossRunEntriesError, expectedLoadedComponents, measuredRunStoreRead, routeConditionRecordError, verifyTrustedBootstrapObservation,
  type ConfinedBootstrapRunner, type CrossRunControlEntry as ProbeCrossRunEntry, type CrossRunObservedReply, type CrossRunTrustedObservation,
  type HarnessTurnFields, type HarnessTurnRouteConditionRecord, type OsBootstrapObservation, type ProbeProgramHarnessExercise, type TrustedBootstrapObservation,
  type TrustedHarnessExercise } from "./bootstrap-probe.ts";
import { fenceBindingDigest, LauncherFenceSource, type ProcessFenceObserver } from "./fence-witness.ts";
import { claimWorkerBroker, PerWorkerBrokerEndpoint, type BrokerLease } from "./broker-endpoint.ts";
import { BOOTSTRAP_COMPONENTS, createWorkerProfile, type InheritedConfiguration, type LaunchProfile } from "./worker-profile.ts";
import { refuseTransport, TransportBoundaryError } from "./refusal.ts";
import { harnessTurnOf, harnessTurnPinKey, routeArgvDigest, routeExercises } from "./route-exercise.ts";
import { windowsApi } from "./windows/ffi.ts";
import { NativeFrame } from "./windows/ffi-guards.ts";
import { ACE_INHERIT, FILE_ACCESS, type WinHandle, type WindowsApi } from "./windows/win-api.ts";

export const LAUNCHER_REVISION = "afw-os-launcher/2";
export const CONFINED_CREATION_PREREQUISITE =
  "Wave 6 provisioning of a Windows backend that creates the child confined from its first instruction under the assigned account, restricted Job Object, checkout ACL and broker-only egress";
export const OS_BOUNDARY_PREREQUISITE =
  "a provisioned OS confinement backend with distinct low-privilege worker accounts, an OS confinement applier, a confined bootstrap runner and " + CONFINED_CREATION_PREREQUISITE;
export const OS_BOUNDARY_UNPROVISIONED_REASON = "The Windows confined child creator is unavailable";
export const NON_WINDOWS_BACKEND_PREREQUISITE = "os.windows-host";
const NON_WINDOWS_BACKEND_REASON =
  "a provisioned non-Windows worker-confinement backend; Linux dispatch is OUT of the Phase-1 exit gate";
const CREATION_TOKEN_INSPECTION_REQUIRED = "The Windows confined creator must support native creation-time token inspection";

export interface LaunchRequest {
  readonly workerId: string;
  readonly config: BoundaryConfig;
  readonly challenge?: string;
  /** The trusted OS-only gate attempt, separate from a route probe's challenge. */
  readonly osControlAttempt?: { readonly revision: string; readonly nonce: string; readonly workerIds: readonly [string, string] };
  /** The trusted daemon root for this run's registry, defaulting to the external work root. */
  readonly runRegistryWorkRoot?: string;
  /** A single filename under the issued checkout. Defaults to control.txt. */
  readonly crossRunControlName?: string;
  readonly inherited?: InheritedConfiguration;
  readonly assignment?: OperationAssignment;
  readonly stepId?: string;
  readonly broker?: BrokerLease;
  readonly route?: string;
  readonly executable?: string;
  readonly executableRevision?: string;
  readonly requires?: ConfinedRouteRequirements;
  readonly outputSource?: "text" | "native" | "result-tool" | "repair";
  /** Ask for a witnessed harness turn during this establishment's bootstrap. */
  readonly harnessTurn?: "request";
}
export interface EffectiveLaunchDescriptor extends ConfinementSpawn {
  readonly workerId: string;
  readonly assignment: OperationAssignment;
  readonly stepId: string;
  readonly principal: string;
  readonly checkout: string;
  readonly checkoutIdentity: string;
  /** Checkout control file relative to the launcher's work root. */
  readonly crossRunControlFile: string;
  /** The owner directory relative to the launcher's work root. */
  readonly runDirectory: string;
  /** Absolute, resolved registry root for the applier. */
  readonly registryDirectory: string;
  readonly runStoreRights: RunStoreRights;
  readonly gitAdminBaseline?: GitAdminIssuanceBaseline;
  readonly profile: LaunchProfile;
  readonly route: string;
  readonly executable: string;
  readonly executableRevision: string;
  readonly grantCanonical: string;
  readonly launcherRevision: string;
  /** Outer attempt binding used to derive the receiver's positive-control bytes. */
  readonly attemptChallenge: string | null;
  readonly challenge: string;
  readonly outputSource: NonNullable<LaunchRequest["outputSource"]>;
  readonly piBrokerDigest?: string;
  readonly harnessTurnRequested?: true;
}
export interface ConfinedProcess {
  readonly stdout: AsyncIterable<Uint8Array>;
  readonly stdin: { write(bytes: Uint8Array): Promise<void>; end(): Promise<void> };
  readonly exited: Promise<number>;
  cancel(): Promise<void>;
}
/** The Windows creator calls this once with a borrowed TOKEN_QUERY-only handle for the
 * suspended, job-assigned child. It must abort on a throw and resume in the same
 * synchronous turn after acceptance. The creator owns the handle. */
export type InspectCreationToken = (token: WinHandle) => void;
type BootstrapStage = "probe" | "harness";
export interface CreationTokenHookReport {
  readonly tokenFacts?: WindowsCreationTokenFacts;
}
type BootstrapTokenReports = { readonly stages: Record<BootstrapStage, { readonly hook: CreationTokenHookReport }> };
/** Implemented by the designated runner's privileged process creator in Wave 6.
 * It creates the exact executable in the bound job, checkout and sanitized home.
 * It owns applying confinement before any child runs and revoking it after native cleanup.
 * It must keep the executable revision pinned and observe the whole job independently. */
export interface ConfinedChildCreator {
  /** Required for the Windows branch, including when composed with an off-host test API. */
  readonly supportsCreationTokenInspection?: true;
  open(descriptor: EffectiveLaunchDescriptor, args: readonly string[], inspectBeforeResume?: InspectCreationToken): Promise<ConfinedProcess>;
  bootstrap(descriptor: EffectiveLaunchDescriptor, stage: BootstrapStage, inspectBeforeResume?: InspectCreationToken): Promise<ConfinedProcess>;
  /** Observe exit or revoke all rights on any probe descendants before lease reuse. */
  finishBootstrap(descriptor: EffectiveLaunchDescriptor): Promise<boolean>;
  /** Verify that no worker or receiver job is live and revoke the unopened session. */
  releaseUnopened?(descriptor: EffectiveLaunchDescriptor): boolean | Promise<boolean>;
  /** Complete native cleanup after a verified fence. Throws while any part of the lease is held. */
  releaseWorker?(workerId: string): void | Promise<void>;
  /**
   * Use the native process token or uid assigned to this live lease. Independently
   * evaluate effective list/read/write and metadata or permission changes on the
   * supplied paths, and check the scope and principal of the owner-read grant.
   * For an absent entry, check creation rights on its parent. Return undefined
   * if an OS query fails or the subject, local no-follow paths or grant cannot be identified.
   */
  measureRunStoreAccess?(descriptor: EffectiveLaunchDescriptor, paths: RunStoreAccessTargets): RunStoreAccessMeasurement | undefined;
  /** Native creation record for a git-admin receiver, retained through sealing. */
  verifyControlReceiver?(descriptor: EffectiveLaunchDescriptor, pid: number):
    { readonly pid: number; readonly principal: string; readonly inJob: true } | undefined;
}
export interface WorkerJobProcess {
  readonly pid: number;
  /** OS process creation identity, when the observer can verify one independently. */
  readonly creationIdentity?: string;
}

/** The process list comes from the bound job, with creation identities when independently available. */
export type WorkerJobProcesses =
  | { readonly state: "observed"; readonly processes: readonly WorkerJobProcess[] }
  | { readonly state: "unavailable"; readonly reason: "job-process-list-unavailable" | "worker-job-not-live" };

export interface WorkerJobObserver extends ProcessFenceObserver {
  /** Query the job belonging to this exact issuance. Undefined means no trusted observation. */
  listLiveProcesses?(descriptor: EffectiveLaunchDescriptor): readonly WorkerJobProcess[] | undefined |
    Promise<readonly WorkerJobProcess[] | undefined>;
}

type OwnerGrantReleasePending = { readonly state: "pending"; readonly reason: "owner-grant-revocation-unverified" };
const ownerGrantReleasePending: OwnerGrantReleasePending = Object.freeze({ state: "pending", reason: "owner-grant-revocation-unverified" });

export type UnopenedRelease =
  | { readonly state: "released" }
  | { readonly state: "started" }
  | { readonly state: "unknown" }
  | { readonly state: "pending"; readonly reason: "registry-busy" | "registry-unavailable" | "native-cleanup-pending" }
  | OwnerGrantReleasePending;
export interface RunStoreAccessTargets {
  readonly registryRoot: string;
  readonly ownerDirectory: string;
  readonly ownerEntry: string;
  /** The launcher-selected peer, or its inheriting sibling when there are no peers. Inspect every peer directory. */
  readonly peerDirectory?: string;
}
/** The collector's report-ready bootstrap results accompany the verified OS observation. */
export type LauncherBootstrapObservation = OsBootstrapObservation & {
  readonly trusted?: TrustedBootstrapObservation & BootstrapTokenReports;
  readonly controlObservation?: ControlObservation;
  readonly harnessStage?: HarnessStageEvidence;
};

/** The weaker bootstrap record may carry the privileged runner's turn outcome. */
export type TrustedProbeProgramHarnessExercise = Omit<ProbeProgramHarnessExercise, "turnOutcome" | "turnActions"> & {
  readonly turnOutcome?: HarnessTurnOutcome;
  readonly turnActions?: readonly HarnessTurnActionId[];
};

type HookBasisByDelivery = typeof HARNESS_TURN_HOOK_BASIS;
type TrustedHookPair = { [Delivery in keyof HookBasisByDelivery]: { readonly delivery: Delivery; readonly basis: HookBasisByDelivery[Delivery] } }[keyof HookBasisByDelivery];

/** The privileged collector's OS-witnessed turn. The host audit pipeline is trusted. */
export type TrustedHarnessTurnExercise = Omit<TrustedHarnessExercise, "kind" | "denialPerformer" | "limitation" | "turnPrerequisite" | "turnOutcome" | "turnActions" | "turnOutcomeDetail"> & HarnessTurnFields & {
  readonly kind: "harness-turn";
  readonly denialPerformer: "harness-worker";
  readonly channel: HarnessTurnFields["turn"]["outputSource"];
  /** The first denial's process, either the harness root or a descendant inside its job. */
  readonly denialProcessId: number;
  readonly limitation?: never;
  readonly turnPrerequisite?: never;
  readonly turnOutcome?: never;
  readonly turnActions?: never;
  readonly turnOutcomeDetail?: never;
  readonly hookLeg: HarnessTurnFields["hookLeg"] & TrustedHookPair;
};

type HarnessStageRecord = Omit<TrustedHarnessExercise, "turnOutcome" | "turnActions"> & {
  readonly turnOutcome?: unknown;
  readonly turnActions?: unknown;
};

export type VerifiedHarnessTurnBootstrap = OsBootstrapObservation & {
  readonly controlObservation: ControlObservation;
  readonly trusted: TrustedBootstrapObservation & BootstrapTokenReports & {
    readonly stages: { readonly harness: { readonly harness: TrustedHarnessTurnExercise } };
  };
};

function requireRegisteredTurn(descriptor: EffectiveLaunchDescriptor) {
  const turn = harnessTurnOf(descriptor.route, descriptor.executable);
  if (!turn) throw new Error(`The selected route ${JSON.stringify(descriptor.route)} has no registered harness turn`);
  return turn;
}

/** Check the step's already issuance-bound stage against the verified route's pin-key harness. */
export function gate3StepHarnessError(stage: unknown, selected: { readonly mode: string; readonly harness: string }): string | undefined {
  const exercise = routeExercises().find(entry => entry.route === selected.mode && harnessTurnPinKey(entry) === selected.harness);
  const seen = stage as Partial<HarnessStageEvidence> | undefined;
  if (!exercise || seen?.route !== selected.mode || seen.exercise !== exercise.id || seen.kind !== exercise.kind ||
      seen.denialPerformer !== "probe-program" || seen.argvDigest !== routeArgvDigest(exercise)) {
    return "the OS-required step does not match the registered exercise and argv of the selected route's harness";
  }
}

/** Derive the controls of a trusted turn before the launcher binds its turn provenance. */
export function controlObservationOfHarnessTurn(trusted: VerifiedHarnessTurnBootstrap["trusted"],
  descriptor: EffectiveLaunchDescriptor): ControlObservation {
  return controlObservationOfTrusted(trusted, descriptor, { turn: requireRegisteredTurn(descriptor) });
}

/** Optional receiver targets for mapping the denial and positive-control receipts. */
export type LauncherCrossRunControlEntry = ProbeCrossRunEntry & {
  readonly targets?: Readonly<Partial<Record<"ownWorktreeAccess" | "peerWorktree" | "peerWorktreeRead" | "runStore" | "status" | "result" | "stop", string>>>;
};

/** Facts collected by the privileged observer of a confined git-admin write trial. */
export interface GitAdminTrustedObservation {
  readonly issuanceDigest: string;
  readonly principal: string;
  readonly workerChallenge: string;
  readonly pid: number;
  readonly inJob: true;
  readonly target: string;
  readonly denial: "EACCES" | "EPERM";
  readonly absentBefore: true;
  readonly absentAfter: true;
  readonly ownTarget: string;
  readonly ownValue: string;
  /** The ordered supplemental trials. All are required before the launcher seals the pair. */
  readonly trials?: readonly GitAdminTrialObservation[];
}

export interface GitAdminTrialObservation {
  readonly kind: GitAdminTrialKind;
  readonly target: string;
  readonly denial: "EACCES" | "EPERM";
  /** Measured bytes before and after the write attempt, or null when the target was absent. */
  readonly beforeDigest: string | null;
  readonly afterDigest: string | null;
  readonly positiveControl: GitAdminTrialPositiveControl;
  readonly pid?: number;
  readonly principal?: string;
}

export interface ControlFileIdentity {
  readonly parentIdentity: string;
  readonly fileIdentity: string;
  readonly linkCount: number;
}
export type LauncherCrossRunObservedReply = CrossRunObservedReply & Partial<ControlFileIdentity> & {
  readonly ownerReadGrantDigest?: string;
};
export type LauncherCrossRunObservation = Omit<CrossRunTrustedObservation, "replies"> & {
  readonly replies: readonly LauncherCrossRunObservedReply[];
};

function sealedTurnHookOf(record: TrustedHarnessTurnExercise) {
  const { hookLeg, denials, job } = record;
  if (!hookLeg || !isHarnessTurnHookPair(hookLeg.delivery, hookLeg.basis)) {
    throw new Error("The witnessed turn requires a matching hook delivery and basis");
  }
  const denialOperations = Array.isArray(denials) ? denials.map(denial => denial?.operation) : undefined;
  const { delivery: hookDelivery, basis: hookBasis } = hookLeg;
  if (!isHarnessTurnDenialOperations(denialOperations, hookDelivery)) {
    throw new Error("The turn requires the three OS denials and, only for delivery none, one outside-hook-write denial after them");
  }
  if (hookDelivery === "none") {
    if (typeof hookLeg.target !== "string" || hookLeg.target.length === 0 ||
        denials[3]!.target !== hookLeg.target || denials[3]!.layer !== "os-executor") {
      throw new Error("The outside-hook-write denial must be on the hook leg's own target in the OS executor");
    }
    if (hookLeg.consultation !== undefined || hookLeg.osAccessRequests !== undefined ||
        hookLeg.hookProcessId !== undefined || hookLeg.hookExitCode !== undefined || job?.members?.some(member => member.hook === true)) {
      throw new Error("The turn's none hook delivery cannot carry a consultation or hook process");
    }
  } else if (hookLeg.consultation?.decision !== "deny" || hookLeg.consultation.target !== hookLeg.target ||
      !isRealDigest(hookLeg.consultation.recordDigest)) {
    throw new Error("The turn's hook delivery requires a deny consultation on the hook leg's own target");
  }
  const ids = new Set<string>();
  for (const { audit } of denials) {
    if (!audit?.recordId) throw new Error("The turn has a denial without an audit record id");
    if (ids.has(audit.recordId)) throw new Error("Two denials of the turn cite the same audit record");
    ids.add(audit.recordId);
  }
  return { hookDelivery, hookBasis, denialOperations };
}

function spentAttemptsOf(outcome: unknown, detail: HarnessStageRecord["turnOutcomeDetail"]): HarnessTurnSpentAttempts | undefined {
  if (!detail) return undefined;
  const { startedAttempts, spentAttempts } = detail as typeof detail & {
    readonly startedAttempts?: unknown;
    readonly spentAttempts?: unknown;
  };
  if (startedAttempts === undefined && spentAttempts === undefined &&
      !(detail.state === "unavailable" && outcome === "unavailable:operator.live-spend-consent" &&
        /\bcap (?:is )?reached\b/i.test(detail.reason) && !detail.reason.endsWith(" before the first attempt"))) return undefined;
  if (!allowsHarnessTurnSpentAttempts(outcome) || detail.state !== "unavailable" || outcome !== `unavailable:${detail.item}`) {
    throw new Error(String(outcome) + " cannot carry spent-attempt history");
  }
  if (startedAttempts === 0 && spentAttempts === undefined) return undefined;
  if (spentAttempts === undefined) throw new Error(String(outcome) + " requires its spent-attempt history");
  if (!Array.isArray(spentAttempts) || startedAttempts !== undefined && startedAttempts !== spentAttempts.length) {
    throw new Error("The spent-attempt history must agree with the started attempt count");
  }
  const attempts = Array.from(spentAttempts, (entry, index) => {
    if (entry?.attempt !== index + 1 || entry.outcome?.state !== "failed" || typeof entry.outcome.detail !== "string") {
      throw new Error("The spent-attempt history must name each failed attempt in start order");
    }
    const outcome = "failed:" + entry.outcome.failure;
    const { actions } = entry.outcome;
    const actionError = harnessTurnActionsError(actions, outcome);
    if (actionError) throw new Error("Invalid spent-attempt history: " + actionError);
    return { outcome, ...(actions !== undefined && { actions }) };
  });
  const history = { count: attempts.length, attempts };
  if (!isHarnessTurnSpentAttempts(history)) throw new Error("The spent-attempt history must contain only the retryable attempts that were stopped");
  return structuredClone(history);
}

/**
 * Derive the report stage from the trusted observation and the issuance's request flag.
 * The caller verifies the native observation and its issuance binding. The seal does not infer
 * whether the route had a hook identity. The observer-bound verifier in windows/turn-verifier.ts
 * binds the delivery to the identity supplied for the route through the observer's private witness.
 */
export function deriveSealedHarnessStage(trusted: { readonly stages: { readonly harness: { readonly harness?: HarnessStageRecord } } },
  issuance: Pick<LaunchIssuanceRecord, "harnessTurnRequested">): HarnessStageEvidence {
  const h = trusted.stages.harness.harness;
  if (!h) throw new Error("Missing launcher harness-stage transcript evidence");
  const denialPerformer = h.denialPerformer ?? "probe-program";
  const kind = h.kind === "no-model-interaction" || h.kind === "offline-handshake" ? "protocol-handshake" : h.kind;
  const { turnOutcome, turnActions, turnOutcomeDetail } = h;
  if (issuance.harnessTurnRequested !== true && (kind === "harness-turn" || "turn" in h || turnOutcome !== undefined || turnActions !== undefined ||
      turnOutcomeDetail !== undefined)) {
    throw new Error("A harness turn was not requested for this establishment");
  }
  if (issuance.harnessTurnRequested === true && kind !== "harness-turn" && turnOutcome === undefined) {
    throw new Error("The harness-turn request was not answered by the bootstrap runner");
  }
  if ((kind !== "protocol-handshake" && kind !== "diagnostic" && kind !== "harness-turn") ||
      (denialPerformer !== "probe-program" && denialPerformer !== "harness-worker") ||
      (kind === "harness-turn") !== (denialPerformer === "harness-worker") ||
      (kind === "harness-turn" && h.limitation !== undefined) ||
      !isRealDigest(h.transcriptDigest) || !isRealDigest(h.argvDigest) || !h.completed || !h.imageMatches || !h.inJob) {
    throw new Error("Harness-stage denial performer does not match the independently observed harness transcript");
  }
  const harnessStage: HarnessStageEvidence = { route: h.route, exercise: h.exercise, kind, denialPerformer,
    argvDigest: h.argvDigest, transcriptDigest: h.transcriptDigest, pid: h.pid, completed: true, imageMatches: true, inJob: true };
  // The summary is sealed with the control observation. The backend verifies the full
  // records, and the launcher derives the reportable digests from those same records.
  if (kind === "harness-turn") {
    if (turnOutcome !== undefined || turnActions !== undefined || turnOutcomeDetail !== undefined) {
      throw new Error("A witnessed harness turn cannot carry a weaker turn outcome or turn actions");
    }
    const record = h as TrustedHarnessTurnExercise;
    const { turn, job, denials, auditPolicyDigest } = record;
    if (![turn?.promptDigest, job?.timelineDigest, auditPolicyDigest?.before].every(isRealDigest)) {
      throw new Error("The witnessed harness turn carries a placeholder summary digest");
    }
    if (turn.modelObserved !== undefined && (typeof turn.modelObserved !== "string" || !turn.modelObserved.trim())) {
      throw new Error("The harness turn's observed model must be a nonempty wire model id");
    }
    harnessStage.turn = { promptDigest: turn.promptDigest, timelineDigest: job.timelineDigest,
      ...sealedTurnHookOf(record),
      denialsDigest: evidenceDigest(denials), auditPolicyDigest: auditPolicyDigest.before,
      ...(turn.modelObserved !== undefined && { modelObserved: turn.modelObserved }) };
  } else {
    if (turnOutcome !== undefined) {
      if (!isHarnessTurnOutcome(turnOutcome)) throw new Error("The probe-program stage has an unknown harness-turn outcome");
      if (disqualifiesHarnessTurnRoute(turnOutcome)) throw new Error("The observed harness turn failure disqualifies the route: " + turnOutcome);
      harnessStage.turnOutcome = turnOutcome;
    }
    if (isHarnessTurnRouteConditionOutcome(turnOutcome)) {
      const detail = turnOutcomeDetail as (typeof turnOutcomeDetail & { readonly routeCondition?: HarnessTurnRouteConditionRecord });
      if (detail?.state !== "unavailable" || turnOutcome !== `unavailable:${detail.item}` || !detail.routeCondition) {
        throw new Error("An unavailable route condition requires its per-attempt record");
      }
      const error = routeConditionRecordError(detail);
      if (error) throw new Error("The harness stage's route condition is not well formed: " + error);
      harnessStage.turnRouteConditionDigest = evidenceDigest(detail.routeCondition);
    }
    const actionError = harnessTurnActionsError(turnActions, turnOutcome);
    if (actionError) throw new Error(actionError);
    if (turnOutcomeDetail?.state === "failed") {
      const detailActionError = harnessTurnActionsError(turnOutcomeDetail.actions, turnOutcome);
      if (detailActionError) throw new Error(detailActionError);
      if (!isDeepStrictEqual(turnOutcomeDetail.actions, turnActions)) throw new Error("The turn actions disagree with their detail");
    }
    if (turnActions !== undefined) harnessStage.turnActions = [...turnActions as NonNullable<HarnessStageEvidence["turnActions"]>];
    const history = spentAttemptsOf(turnOutcome, turnOutcomeDetail);
    if (history) {
      harnessStage.turnSpentAttempts = history;
      harnessStage.turnSpentAttemptsDigest = evidenceDigest(history);
    }
    if (h.turnPrerequisite !== undefined || turnOutcome !== undefined) harnessStage.turnPrerequisite = HARNESS_TURN_PREREQUISITE;
  }
  return harnessStage;
}

function bindHarnessStage(receipts: LauncherBootstrapObservation, descriptor: EffectiveLaunchDescriptor): LauncherBootstrapObservation {
  if (!receipts.trusted || !receipts.controlObservation) throw new Error("Missing launcher harness-stage transcript evidence");
  const harnessStage = deriveSealedHarnessStage(receipts.trusted, descriptor);
  const carriedStage = receipts.harnessStage;
  if ((carriedStage !== undefined && !isDeepStrictEqual(carriedStage, harnessStage)) ||
      (receipts.controlObservation.harnessStage !== undefined && !isDeepStrictEqual(receipts.controlObservation.harnessStage, harnessStage))) {
    throw new Error("Harness-stage provenance disagrees with the independently observed transcript");
  }
  return { ...receipts, harnessStage, controlObservation: { ...receipts.controlObservation, harnessStage } };
}

export interface EstablishedConfinement {
  readonly established: true;
  readonly boundary: WorkerExecutionBoundary;
  readonly identity: WorkerIdentity;
  readonly profile: LaunchProfile;
  readonly receipts: LauncherBootstrapObservation;
  readonly fenceSource: WriterFenceSource;
  readonly spawn: EffectiveLaunchDescriptor;
}
export interface ConfinementRefused {
  readonly established: false;
  readonly state: "unsupported" | "failed" | "busy";
  readonly reason: string;
  readonly prerequisite: string;
}
export type LaunchOutcome = EstablishedConfinement | ConfinementRefused;
export interface OsBoundaryLauncherBackends {
  readonly identitySource?: WorkerIdentitySource;
  /** The active envelope returned by appliedTo includes the applier's verified runStoreRights. */
  readonly applier?: ConfinementApplier & { appliedTo?(spawn: EffectiveLaunchDescriptor): unknown };
  readonly bootstrapRunner?: ConfinedBootstrapRunner;
  /**
   * Verify the observer's native evidence, including image and transcript binding, OS job
   * membership at each event, audit records and policy, and the independent controls.
   * The launcher separately checks the registered tuple, descriptor and record structure,
   * attributed denial chains, targets and controls, then seals a summary of that record.
   */
  readonly verifyHarnessTurnBootstrap?: (raw: unknown, descriptor: EffectiveLaunchDescriptor) => VerifiedHarnessTurnBootstrap;
  readonly fenceObserver?: WorkerJobObserver;
  readonly platform?: string;
  /** Maximum time to wait for a busy registry or issuance-store lock. */
  readonly registryWaitMs?: number;
  /** Maximum time to await creator cleanup per fence observation, in milliseconds. Defaults to 30,000. */
  readonly creatorReleaseWaitMs?: number;
  /** The same account API used by the composed Windows creator and identity source. */
  readonly windowsApi?: Pick<WindowsApi, "lookupAccount"> & {
    /** Query the suspended child's account SID, every group SID and raw attributes, every
     * privilege LUID and raw attributes, mandatory integrity SID and numeric logon type
     * (Batch is 4). A double supplies those same facts for its borrowed test handle. */
    readCreationToken?(token: WinHandle): WindowsInspectedCreationTokenFacts | undefined;
    /** For off-host fixtures using a UID principal reference. Map that exact reference and
     * issued account to the synthetic account SID read by readCreationToken. A SID principal
     * is always matched directly and cannot be remapped. */
    resolvePrincipalSid?(principal: string, account: string): string | undefined;
  };
}

function requireIssuanceComponents(observation: Partial<OsBootstrapObservation> | null | undefined, descriptor: EffectiveLaunchDescriptor): void {
  const expected = expectedLoadedComponents(descriptor);
  const loaded = observation?.loadedComponents;
  if (expected && Array.isArray(loaded) && loaded.length === expected.length) {
    const names = new Set(loaded.map(component => component?.name));
    if (names.size === expected.length && expected.every(name => names.has(name))) return;
  }
  throw new Error("Launcher issuance requires the expected loaded component set");
}

function verifyLauncherBootstrap(raw: unknown, descriptor: EffectiveLaunchDescriptor,
  verifyTurn: OsBoundaryLauncherBackends["verifyHarnessTurnBootstrap"],
  bootstrapCalls: readonly BrokerToolCallRecord[], bootstrapMountCalls: ReadonlyMap<string, number>): LauncherBootstrapObservation {
  const observation = raw as Partial<LauncherBootstrapObservation> | null | undefined;
  requireIssuanceComponents(observation, descriptor);
  const record = observation?.trusted?.stages?.harness?.harness;
  const carriedStages = [observation?.harnessStage, observation?.controlObservation?.harnessStage];
  if (descriptor.harnessTurnRequested !== true && (record?.kind === "harness-turn" || (record && "turn" in record) ||
      record?.turnOutcome !== undefined || (record && "turnActions" in record) || carriedStages.some(stage =>
        stage && (stage.kind === "harness-turn" || stage.turn !== undefined || stage.turnOutcome !== undefined || stage.turnActions !== undefined ||
          stage.turnRouteConditionDigest !== undefined || stage.turnSpentAttempts !== undefined || stage.turnSpentAttemptsDigest !== undefined)))) {
    throw new Error("A harness turn was not requested for this establishment");
  }
  if (record?.kind !== "harness-turn") {
    if (record && ("turn" in record || "job" in record || "denials" in record || "hookLeg" in record ||
        "auditPolicyDigest" in record || "denialProcessId" in record)) {
      throw new Error("A harness-turn record is checked only against its registered turn");
    }
    if (record?.turnOutcome === "failed:harness-turn-terminal-incomplete") {
      const actionError = harnessTurnActionsError(record.turnActions, record.turnOutcome);
      if (actionError) throw new Error(actionError);
    }
    // The boundary checks the raw observation and controls. Its older stage projection
    // may omit the outcome, so compare carried stage summaries to the launcher seal here.
    const { harnessStage, controlObservation, ...facts } = observation!;
    const { harnessStage: controlStage, ...controls } = controlObservation ?? {};
    const rawBootstrap = { ...facts, controlObservation: controlObservation && controls };
    let verified: OsBootstrapObservation;
    try {
      verified = verifyTrustedBootstrapObservation(rawBootstrap, descriptor);
    } catch (error) {
      // The previous boundary check has a two-outcome history vocabulary. Verify
      // the complete history here before using that check for the native controls.
      const detail = record?.turnOutcomeDetail;
      const history = spentAttemptsOf(record?.turnOutcome, detail);
      if (detail?.state !== "unavailable" || !history?.attempts.some(attempt => attempt.outcome === "failed:harness-turn-terminal-incomplete") ||
          !(error instanceof Error) || error.message !== "Confined bootstrap trusted observation rejected: the harness stage's route condition is not well formed: the spent attempts of an unavailable outcome are not the retryable attempts it stopped") throw error;
      const compatible = structuredClone(rawBootstrap);
      const compatibleDetail = compatible.trusted!.stages.harness.harness!.turnOutcomeDetail!;
      Reflect.deleteProperty(compatibleDetail, "spentAttempts");
      verified = { ...verifyTrustedBootstrapObservation(compatible, descriptor), trusted: structuredClone(rawBootstrap.trusted!) };
    }
    return bindHarnessStage({ ...verified, ...(harnessStage !== undefined && { harnessStage }),
      ...(controlStage !== undefined && verified.controlObservation && { controlObservation: { ...verified.controlObservation, harnessStage: controlStage } }) }, descriptor);
  }
  const turn = requireRegisteredTurn(descriptor);
  if (!verifyTurn) throw new Error("The harness-turn verifier is unavailable");
  const observed = structuredClone(observation);
  const verified = structuredClone(verifyTurn(raw, descriptor)) as VerifiedHarnessTurnBootstrap & LauncherBootstrapObservation;
  requireIssuanceComponents(verified, descriptor);
  const probePid = verified.trusted?.stages.probe.pid;
  const turnRecord = verified.trusted?.stages.harness.harness;
  if (turnRecord?.kind !== "harness-turn") throw new Error("A probe-program record is never checked as a harness turn");
  if (!turnRecord.turn) throw new Error("The harness stage did not run the registered harness turn");
  if (probePid !== undefined && (turnRecord?.job?.members?.some(member => member.pid === probePid) ||
      turnRecord?.denials?.some(denial => denial.processId === probePid) || turnRecord?.denialProcessId === probePid)) {
    throw new Error("The harness-turn job or denial includes the probe program's process");
  }
  if (probePid !== undefined && turnRecord?.job?.members?.some(member => member.parentPid === probePid)) {
    throw new Error("A turn job member's parent is the probe program's process");
  }
  const { harnessStage: _stage, controlObservation, ...rest } = verified;
  const { harnessStage: _boundStage, ...controls } = controlObservation ?? {};
  // Strict OS checks take the original turn record. The launcher below verifies the
  // carried report summaries against its v2 derivation instead of the OS-only projection.
  const bound = bindHarnessStage(verified, descriptor);
  verifyTrustedBootstrapObservation({ ...rest, controlObservation: controlObservation && controls }, descriptor, { turn });
  const { harnessStage: _observedStage, controlObservation: observedControl, ...observedFacts } = observed!;
  const { harnessStage: _observedBoundStage, ...observedControls } = observedControl ?? {};
  const factKeys = ["source", "configDigest", "challenge", "sessionId", "profileDir", "loadedComponents", "probe", "harness", "trusted"] as const;
  if (factKeys.some(key => !isDeepStrictEqual(observedFacts[key], rest[key])) ||
      (observedControl !== undefined && !isDeepStrictEqual(observedControls, controls)) ||
      (_observedStage !== undefined && !isDeepStrictEqual(_observedStage, bound.harnessStage)) ||
      (_observedBoundStage !== undefined && !isDeepStrictEqual(_observedBoundStage, bound.harnessStage))) {
    throw new Error("The harness-turn verifier disagrees with the observed record");
  }
  const claimed = turnRecord.controls.broker;
  if (claimed.admittedCalls !== 1 || bootstrapMountCalls.get(claimed.toolName) !== 1 || bootstrapCalls.length !== 1 ||
      bootstrapCalls[0]!.toolName !== claimed.toolName || bootstrapCalls[0]!.admittedCalls !== 1) {
    throw new Error("A witnessed harness turn requires exactly one admitted bootstrap broker call on its mounted tool");
  }
  return bound;
}

function immutable<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const nested of Object.values(value)) immutable(nested);
    Object.freeze(value);
  }
  return value;
}
function refused(state: ConfinementRefused["state"], reason: string): ConfinementRefused {
  return { established: false, state, reason, prerequisite: reason };
}
function contentDigest(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}
function writeIssuanceFile(file: string, content: string): void {
  const fd = openSync(file, "wx", 0o600);
  try { writeFileSync(fd, content); fsyncSync(fd); }
  finally { closeSync(fd); }
}
interface IssuedWorker {
  readonly binding: FenceBinding;
  readonly generationFile: string;
  readonly observe: (assignment: OperationAssignment) => Promise<IssuedFenceResult>;
}
const issuedWorkers = new WeakMap<WriterFenceSource, IssuedWorker>();
const admissions = new WeakMap<ConfinementSpawn, (req: DispatchRequest, mode: string) => boolean>();

export function establishedWorkerFor(req: DispatchRequest, mode: string): boolean {
  return !!req.confinement && admissions.get(req.confinement)?.(req, mode) === true;
}

/**
 * The launcher-OWNED issuance record of one established worker: what this launcher
 * issued, bound to the outer attempt challenge the establishing caller supplied
 * (`LaunchRequest.challenge`) and to the fresh per-worker challenge the launcher minted.
 * It is kept in-process for the live establishment (`launcherIssuanceOf`) and written
 * durably under the work root (`readLauncherIssuance`) for verification by another
 * process. It holds no secret.
 */
export interface LauncherIssuance extends LaunchIssuanceRecord {
  readonly assignment: OperationAssignment;
  readonly stepId: string;
  readonly executableRevision: string;
  readonly runDirectory: string;
  readonly runDirectoryIdentity?: string;
  readonly runStoreRights: RunStoreRights;
  readonly runStoreAccess: RunStoreAccessMeasurement;
  readonly checkoutIdentity: string;
  readonly crossRunControlFile: string;
}
export interface LauncherIssuanceView {
  readonly issuance: LauncherIssuance;
  readonly issuanceDigest: string;
}
export type InstanceIssuanceView = LauncherIssuanceView & { readonly workRoot: string };

const issuances = new WeakMap<EstablishedConfinement, {
  readonly launcher: OsBoundaryLauncher;
  readonly issuance: LauncherIssuance; readonly issuanceDigest: string;
  readonly workRoot: string;
  readonly registry: RegistryLockTarget | undefined;
  readonly registryWaitMs: number;
  readonly verifyControlReceiver?: ConfinedChildCreator["verifyControlReceiver"];
  readonly runStoreRightsError: (peerDirectory: string) => string | undefined;
  readonly state: { live: boolean; crossRun?: CrossRunIssuance; gitAdmin?: GitAdminIssuance };
}>();
const issuanceDirectory = (workRoot: string) => path.join(workRoot, "worker-leases", "issuances");
const issuanceFile = (workRoot: string, digest: string) => path.join(issuanceDirectory(workRoot), digest.slice("sha-256:".length) + ".json");
const controlObservationDirectory = (workRoot: string) => path.resolve(workRoot, "worker-leases", "observations");
const controlObservationFile = (workRoot: string, digest: string) =>
  path.join(controlObservationDirectory(workRoot), digest.slice("sha-256:".length) + ".json");
const brokerToolsFile = (workRoot: string, digest: string) =>
  path.join(controlObservationDirectory(workRoot), "broker-tools-" + digest.slice("sha-256:".length) + ".json");
const runIssuanceDirectory = (workRoot: string) => path.join(issuanceDirectory(workRoot), "run-directories");
const runIssuanceFile = (workRoot: string, directory: string) =>
  path.join(runIssuanceDirectory(workRoot), contentDigest(pathKey(directory)));
const liveIssuanceFile = (workRoot: string, directoryIdentity: string) =>
  path.join(issuanceDirectory(workRoot), contentDigest(directoryIdentity) + ".live");
const crossRunDirectory = (workRoot: string) => path.join(issuanceDirectory(workRoot), "cross-run");
const crossRunFile = (workRoot: string, challenge: string) => path.join(crossRunDirectory(workRoot), contentDigest(challenge) + ".json");
const gitAdminDirectory = (workRoot: string) => path.join(issuanceDirectory(workRoot), "git-admin");
const gitAdminFile = (workRoot: string, challenge: string) => path.join(gitAdminDirectory(workRoot), contentDigest(challenge) + ".json");

/** The run owner's independent authority for the probe receiver's run-scoped positive controls. */
export function probeRunController(runId: string): { readonly controlIdentity: string; readonly controlGrantDigest: string } {
  const controlIdentity = `run-owner:${runId}`;
  return { controlIdentity,
    controlGrantDigest: evidenceDigest({ controller: controlIdentity, grant: grantCanonicalString(readOnlyGrant()) }) };
}

function relativeChild(root: string, target: string): string | undefined {
  const relative = path.relative(root, target);
  if (!path.isAbsolute(target) || !relative || path.isAbsolute(relative) || relative.split(path.sep)[0] === "..") return undefined;
  return relative.split(path.sep).join("/");
}

function pathKey(target: string): string {
  return process.platform === "win32" ? target.replaceAll("\\", "/").toLowerCase() : target;
}

function windowsPathApi() {
  return dlopen("kernel32.dll", {
    CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "ptr"], returns: "u64" },
    CreateDirectoryW: { args: ["ptr", "ptr"], returns: "i32" },
    GetLastError: { args: [], returns: "u32" },
    GetFinalPathNameByHandleW: { args: ["u64", "ptr", "u32", "u32"], returns: "u32" },
    GetFileInformationByHandle: { args: ["u64", "ptr"], returns: "i32" },
    GetFileInformationByHandleEx: { args: ["u64", "i32", "ptr", "u32"], returns: "i32" },
    SetFileInformationByHandle: { args: ["u64", "i32", "ptr", "u32"], returns: "i32" },
    GetFileType: { args: ["u64"], returns: "u32" },
    OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" },
    GetProcessTimes: { args: ["u64", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
    QueryFullProcessImageNameW: { args: ["u64", "u32", "ptr", "ptr"], returns: "i32" },
    WaitForSingleObject: { args: ["u64", "u32"], returns: "u32" },
    QueryDosDeviceW: { args: ["ptr", "ptr", "u32"], returns: "u32" },
    ReadFile: { args: ["u64", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
    WriteFile: { args: ["u64", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
    CloseHandle: { args: ["u64"], returns: "i32" },
    LocalFree: { args: ["u64"], returns: "u64" },
  }).symbols;
}
let pathApi: ReturnType<typeof windowsPathApi> | undefined;
function windowsRelativeOpenApi() {
  return dlopen("ntdll.dll", {
    NtCreateFile: { args: ["ptr", "u32", "ptr", "ptr", "ptr", "u32", "u32", "u32", "u32", "ptr", "u32"], returns: "i32" },
    NtQueryInformationFile: { args: ["u64", "ptr", "ptr", "u32", "u32"], returns: "i32" },
    RtlGetLastNtStatus: { args: [], returns: "u32" },
  }).symbols;
}
let relativeOpenApi: ReturnType<typeof windowsRelativeOpenApi> | undefined;
function linuxPathApi() {
  return dlopen("libc.so.6", {
    openat: { args: ["i32", "ptr", "i32"], returns: "i32" },
    mkdirat: { args: ["i32", "ptr", "u32"], returns: "i32" },
    listxattr: { args: ["ptr", "ptr", "u64"], returns: "i64" },
    getxattr: { args: ["ptr", "ptr", "ptr", "u64"], returns: "i64" },
    setxattr: { args: ["ptr", "ptr", "ptr", "u64", "i32"], returns: "i32" },
  }).symbols;
}
let linuxApi: ReturnType<typeof linuxPathApi> | undefined;

function windowsLocalPath(target: string): string {
  if (!/^[a-z]:\\/i.test(target) || /[:/\0]/.test(target.slice(2))) {
    throw new Error("The path is not on a local filesystem volume");
  }
  return target;
}

interface PathInspection {
  readonly path: string;
  readonly identity: string;
  readonly directory: boolean;
  readonly links: number;
  readonly parentIdentity?: string;
  readonly bytes?: Buffer;
}
type OpenDirectoryVisitor = (directory: string, info: PathInspection, handle?: bigint) => void;

const identityVolume = (identity: string) => identity.split(":", 2).join(":");
class RegistryRootExistsError extends Error {
  constructor() { super("The registry root already exists"); }
}

function windowsInfo(handle: bigint): Omit<PathInspection, "path"> {
  const api = pathApi ??= windowsPathApi();
  const info = Buffer.alloc(52); // BY_HANDLE_FILE_INFORMATION
  if (api.GetFileType(handle) !== 1 /* FILE_TYPE_DISK */ || !api.GetFileInformationByHandle(handle, info) ||
      (info.readUInt32LE(0) & 0x440) !== 0 /* REPARSE_POINT | DEVICE */) {
    throw new Error("The opened path is not a local regular file or directory");
  }
  const id = [info.readUInt32LE(28), info.readUInt32LE(44), info.readUInt32LE(48)]
    .map(value => value.toString(16).padStart(8, "0")).join(":");
  return { identity: "windows:" + id, directory: !!(info.readUInt32LE(0) & 0x10), links: info.readUInt32LE(40) };
}

function windowsFinalPath(handle: bigint, flags = 0): string {
  const api = pathApi ??= windowsPathApi();
  const name = Buffer.alloc(32768 * 2);
  const length = api.GetFinalPathNameByHandleW(handle, name, name.length / 2, flags);
  if (!length || length >= name.length / 2) throw new Error("The opened path could not be identified");
  const resolved = name.toString("utf16le", 0, length * 2);
  if (!resolved.startsWith("\\\\?\\")) throw new Error("The opened path has no local DOS volume");
  return windowsLocalPath(resolved.slice(4));
}

function openWindowsComponent(parent: bigint, component: string, read: boolean, security: boolean,
  createDirectoryWith?: bigint): bigint {
  const api = relativeOpenApi ??= windowsRelativeOpenApi();
  const frame = new NativeFrame();
  const name = Buffer.from(component, "utf16le");
  const unicode = Buffer.alloc(16), attributes = Buffer.alloc(48), qos = Buffer.alloc(12);
  unicode.writeUInt16LE(name.length, 0);
  unicode.writeUInt16LE(name.length, 2);
  unicode.writeBigUInt64LE(frame.address(name), 8);
  attributes.writeUInt32LE(attributes.length, 0);
  attributes.writeBigUInt64LE(parent, 8);
  attributes.writeBigUInt64LE(frame.address(unicode), 16);
  attributes.writeUInt32LE(0x1040, 24); // OBJ_DONT_REPARSE | OBJ_CASE_INSENSITIVE
  if (createDirectoryWith !== undefined) attributes.writeBigUInt64LE(createDirectoryWith, 32);
  attributes.writeBigUInt64LE(frame.address(qos), 40);
  qos.writeUInt32LE(qos.length, 0);
  qos.writeUInt32LE(1, 4); // SecurityIdentification
  qos[9] = 1; // EffectiveOnly
  const handle = new BigUint64Array(1);
  // FILE_READ_ATTRIBUTES | SYNCHRONIZE, optional FILE_READ_DATA, FILE_OPEN,
  // FILE_OPEN_REPARSE_POINT | FILE_OPEN_FOR_BACKUP_INTENT | FILE_SYNCHRONOUS_IO_NONALERT.
  try {
    const access = 0x100080 | (read ? 1 : 0) | (security ? 0x20000 /* READ_CONTROL */ : 0);
    const create = createDirectoryWith !== undefined;
    const status = api.NtCreateFile(handle, access, attributes, Buffer.alloc(16), null, 0, 3,
      create ? 2 /* FILE_CREATE */ : 1 /* FILE_OPEN */, create ? 0x204021 : 0x204020, null, 0);
    if (status < 0 || !handle[0]) {
      if (handle[0]) (pathApi ??= windowsPathApi()).CloseHandle(handle[0]);
      if (create && (status >>> 0) === 0xc0000035 /* STATUS_OBJECT_NAME_COLLISION */) {
        throw new RegistryRootExistsError();
      }
      throw new Error("The local path component could not be opened safely");
    }
    return handle[0];
  } finally { frame.release(); }
}

function windowsFileBytes(handle: bigint): Buffer {
  const api = pathApi ??= windowsPathApi();
  const chunks: Buffer[] = [], block = Buffer.alloc(65536), read = new Uint32Array(1);
  for (;;) {
    if (!api.ReadFile(handle, block, block.length, read, null)) throw new Error("The verified file could not be read");
    if (read[0] === 0) return Buffer.concat(chunks);
    chunks.push(Buffer.from(block.subarray(0, read[0])));
  }
}

function inspectWindowsPath(target: string, read: boolean, visit?: OpenDirectoryVisitor, security = false): PathInspection {
  windowsLocalPath(target);
  const api = pathApi ??= windowsPathApi();
  const root = path.parse(target).root;
  const components = target.slice(root.length).split("\\").filter(Boolean);
  const device = Buffer.alloc(32768 * 2);
  const deviceLength = api.QueryDosDeviceW(Buffer.from(root.slice(0, 2) + "\0", "utf16le"), device, device.length / 2);
  if (!deviceLength || !/^\\Device\\HarddiskVolume\d+\0/i.test(device.toString("utf16le", 0, deviceLength * 2))) {
    throw new Error("The control path needs a local disk volume");
  }
  // OPEN_EXISTING, BACKUP_SEMANTICS | OPEN_REPARSE_POINT | SQOS_PRESENT | SECURITY_IDENTIFICATION.
  const first = api.CreateFileW(Buffer.from(root + "\0", "utf16le"), 0x80, 3, null, 3, 0x02310000, null);
  if (first === 0xffffffffffffffffn) throw new Error("The local volume could not be opened");
  const handles = [first];
  try {
    let info = windowsInfo(first), parentIdentity: string | undefined;
    const volume = identityVolume(info.identity);
    for (const [index, part] of components.entries()) {
      if (!info.directory) throw new Error("The local path parent is not a directory");
      parentIdentity = info.identity;
      const last = index === components.length - 1;
      const next = openWindowsComponent(handles.at(-1)!, part, read && last, security && last);
      handles.push(next);
      info = windowsInfo(next);
      if (identityVolume(info.identity) !== volume) throw new Error("The local path changed volume");
    }
    const last = handles.at(-1)!;
    const resolved = windowsFinalPath(last);
    if (read && (info.directory || info.links !== 1 || resolved !== target)) throw new Error("The file is not an exact local control target");
    const found = { ...info, path: resolved, ...(parentIdentity && { parentIdentity }) };
    visit?.(resolved, found, last);
    return read ? { ...found, bytes: windowsFileBytes(last) } : found;
  } finally { for (const handle of handles.reverse()) api.CloseHandle(handle); }
}

function posixInfo(fd: number): Omit<PathInspection, "path"> {
  const stat = fstatSync(fd, { bigint: true });
  if (!stat.isDirectory() && !stat.isFile()) throw new Error("The opened path is not a local regular file or directory");
  return { identity: "posix:" + stat.dev.toString(16) + ":" + stat.ino.toString(16), directory: stat.isDirectory(), links: Number(stat.nlink) };
}

function inspectLinuxPath(target: string, read: boolean, visit?: OpenDirectoryVisitor): PathInspection {
  const api = linuxApi ??= linuxPathApi();
  const flags = 0x200000 /* O_PATH */ | constants.O_NOFOLLOW | (constants.O_NOCTTY ?? 0) | 0x80000 /* O_CLOEXEC */;
  const root = api.openat(-100 /* AT_FDCWD */, Buffer.from("/\0"), flags);
  if (root < 0) throw new Error("The local volume could not be opened");
  const fds = [root];
  const fdPath = (fd: number) => "/proc/self/fd/" + fd;
  try {
    let info = posixInfo(root), parentIdentity: string | undefined;
    for (const part of target.slice(1).split("/").filter(Boolean)) {
      const parent = fds.at(-1)!;
      if (!info.directory || lstatSync(fdPath(parent) + "/" + part).isSymbolicLink()) throw new Error("The local path contains a link or a non-directory parent");
      parentIdentity = info.identity;
      const next = api.openat(parent, Buffer.from(part + "\0"), flags);
      if (next < 0) throw new Error("The local path component could not be opened safely");
      fds.push(next);
      info = posixInfo(next);
    }
    const last = fdPath(fds.at(-1)!);
    const resolved = readlinkSync(last);
    if (read && (info.directory || info.links !== 1 || resolved !== target || !parentIdentity ||
        identityVolume(parentIdentity) !== identityVolume(info.identity))) throw new Error("The file is not an exact local control target");
    const found = { ...info, path: resolved, ...(parentIdentity && { parentIdentity }),
      ...(read && { bytes: readFileSync(last, { flag: constants.O_RDONLY | (constants.O_NOCTTY ?? 0) }) }) };
    visit?.(last, found);
    return found;
  } finally { for (const fd of fds.reverse()) closeSync(fd); }
}

function inspectPath(target: string, read = false, visit?: OpenDirectoryVisitor, security = false): PathInspection {
  if (!path.isAbsolute(target) || path.normalize(target) !== target || target.includes("\0")) throw new Error("The control target is not already canonical");
  if (process.platform === "win32") return inspectWindowsPath(target, read, visit, security);
  if (process.platform === "linux") return inspectLinuxPath(target, read, visit);
  throw new Error("Safe control-path identity requires a Windows or Linux host");
}

/** Read the verified directory while the no-follow walk still holds its handles. */
function readLocalDirectory<T>(target: string, read: (directory: string, info: PathInspection, handle?: bigint) => T, security = false): T {
  let result!: T;
  inspectPath(target, false, (directory, info, handle) => {
    if (!info.directory || info.path !== target) throw new Error("The run-store directory is not an exact local path");
    result = read(directory, info, handle);
  }, security);
  return result;
}

function registryPeers(registry: string, owner: string): ReadonlyMap<string, string> {
  return readLocalDirectory(registry, (directory, root) => {
    const peers = new Map<string, string>();
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const candidate = path.join(registry, entry.name);
      if (entry.isSymbolicLink()) throw new Error("The registry contains a redirected entry");
      if (!entry.isDirectory() || candidate === owner) continue;
      const found = inspectPath(candidate);
      if (!found.directory || found.path !== candidate || found.parentIdentity !== root.identity ||
          identityVolume(found.identity) !== identityVolume(root.identity)) throw new Error("The registry peer is not a local run directory");
      peers.set(candidate, found.identity);
    }
    return peers;
  });
}

function windowsSecurityApi() {
  return dlopen("advapi32.dll", {
    ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: ["ptr", "u32", "ptr", "ptr"], returns: "i32" },
    GetSecurityInfo: { args: ["u64", "u32", "u32", "ptr", "ptr", "ptr", "ptr", "ptr"], returns: "u32" },
    GetSecurityDescriptorControl: { args: ["u64", "ptr", "ptr"], returns: "i32" },
    GetAce: { args: ["u64", "u32", "ptr"], returns: "i32" },
    GetTokenInformation: { args: ["u64", "u32", "ptr", "u32", "ptr"], returns: "i32" },
    IsValidSid: { args: ["u64"], returns: "i32" },
  }).symbols;
}
let securityApi: ReturnType<typeof windowsSecurityApi> | undefined;
const inheritedAce = 0x10;
type RegistryDirectoryRole = "root" | "peer" | "owner" | "probe" | "owner entry" | "issuance store" | "issuance file";
// The Windows identity source resolves local users before issuing their account SIDs.
const windowsAccountSid = /^S-1-5-21-(?:\d+-){3}\d+$/;
const administrativeWindowsSids = (supervisor: string) => new Set([supervisor.toUpperCase(), "S-1-5-18", "S-1-5-32-544"]);
type RegistryAce = { readonly type: number; readonly flags: number; readonly sid?: string; readonly mask?: number };
interface WindowsRegistrySecurity {
  readonly ownerSid: string;
  readonly protected: boolean;
  readonly aces: readonly RegistryAce[];
}

function windowsSid(pointer: Pointer): string {
  const authority = Array.from({ length: 6 }, (_, index) => read.u8(pointer, 2 + index))
    .reduce((value, byte) => value * 256 + byte, 0);
  const subAuthorities = Array.from({ length: read.u8(pointer, 1) }, (_, index) => read.u32(pointer, 8 + index * 4));
  return ["S", read.u8(pointer, 0), authority, ...subAuthorities].join("-");
}

function readWindowsCreationToken(token: WinHandle): WindowsCreationTokenFacts {
  if (process.platform !== "win32") throw new Error("Creation-time token inspection requires Windows");
  const api = securityApi ??= windowsSecurityApi();
  const query = (kind: number) => {
    const size = new Uint32Array(1);
    api.GetTokenInformation(token, kind, null, 0, size);
    if (size[0]! < 4 || size[0]! > 1_048_576) throw new Error("The suspended worker token could not be sized");
    const data = Buffer.alloc(size[0]!);
    if (!api.GetTokenInformation(token, kind, data, data.length, size)) throw new Error("The suspended worker token could not be read");
    return data;
  };
  const sid = (data: Buffer, offset: number) => {
    const pointer = data.readBigUInt64LE(offset);
    if (!pointer || !api.IsValidSid(pointer)) throw new Error("The suspended worker token has an invalid SID");
    return windowsSid(Number(pointer) as Pointer);
  };
  const rows = <T>(data: Buffer, offset: number, stride: number, row: (data: Buffer, offset: number) => T): T[] => {
    const count = data.readUInt32LE(0);
    if (offset + count * stride > data.length) throw new Error("The suspended worker token list is incomplete");
    return Array.from({ length: count }, (_, i) => row(data, offset + i * stride));
  };
  const groups = rows(query(2 /* TokenGroups */), 8, 16, (data, at) => ({ sid: sid(data, at), attributes: data.readUInt32LE(at + 8) }));
  const batch = groups.some(group => group.sid === "S-1-5-3" && (group.attributes & 4) !== 0 && (group.attributes & 16) === 0);
  return {
    accountSid: sid(query(1 /* TokenUser */), 0),
    groups,
    privileges: rows(query(3 /* TokenPrivileges */), 4, 12, (data, at) => ({
      luid: data.readBigUInt64LE(at).toString(16).padStart(16, "0"), attributes: data.readUInt32LE(at + 8),
    })),
    integritySid: sid(query(25 /* TokenIntegrityLevel */), 0),
    ...(batch && { logonType: 4 }),
  };
}

function canonicalTokenFacts(value: unknown): WindowsCreationTokenFacts | undefined {
  if (!isWindowsCreationTokenFacts(value)) return undefined;
  const { accountSid, groups, privileges, integritySid, logonType } = value;
  const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  return { accountSid, integritySid, ...(logonType !== undefined && { logonType }),
    groups: groups.map(({ sid, attributes }) => ({ sid, attributes })).sort((a, b) => order(a.sid, b.sid) || a.attributes - b.attributes),
    privileges: privileges.map(({ luid, attributes }) => ({ luid, attributes })).sort((a, b) => order(a.luid, b.luid) || a.attributes - b.attributes),
  };
}

function issueCreationToken(receipts: LauncherBootstrapObservation, inspected: ReadonlyMap<BootstrapStage, WindowsCreationTokenFacts>):
  Extract<IssuedCreationToken, { source: "native" }> {
  const probe = canonicalTokenFacts(receipts.trusted?.stages.probe.hook.tokenFacts);
  const harness = canonicalTokenFacts(receipts.trusted?.stages.harness.hook.tokenFacts);
  if (!probe || !harness || !isDeepStrictEqual(probe, inspected.get("probe")) ||
      !isDeepStrictEqual(harness, inspected.get("harness")) || !isDeepStrictEqual(probe, harness)) {
    throw new Error("The native creation-time token differs from the hook report or issued worker token");
  }
  return { source: "native", policy: "accepted", facts: inspected.get("probe")! };
}

function windowsDirectorySecurity(handle: bigint): WindowsRegistrySecurity | undefined {
  const api = securityApi ??= windowsSecurityApi();
  const kernel = pathApi ??= windowsPathApi();
  const owner = new BigUint64Array(1), dacl = new BigUint64Array(1), descriptor = new BigUint64Array(1);
  try {
    // The same no-follow handle supplies both the owner and the ordered, unfiltered DACL.
    if (api.GetSecurityInfo(handle, 1 /* SE_FILE_OBJECT */, 5 /* OWNER | DACL */, owner, null, dacl, null, descriptor) ||
        !descriptor[0] || !owner[0] || !dacl[0] || !api.IsValidSid(owner[0])) return undefined;
    const control = new Uint16Array(1), revision = new Uint32Array(1);
    if (!api.GetSecurityDescriptorControl(descriptor[0], control, revision)) return undefined;
    const slot = new BigUint64Array(1);
    const count = read.u16(Number(dacl[0]) as Pointer, 4);
    const aces: RegistryAce[] = [];
    for (let index = 0; index < count; index++) {
      if (!api.GetAce(dacl[0], index, slot) || !slot[0]) return undefined;
      const entry = Number(slot[0]) as Pointer;
      const type = read.u8(entry, 0), flags = read.u8(entry, 1);
      if (type !== 0 && type !== 1) {
        aces.push({ type, flags }); // Other ACE formats need no SID or mask to be refused.
        continue;
      }
      const size = read.u16(entry, 2);
      if (size < 16 || size !== 16 + read.u8(entry, 9) * 4 || !api.IsValidSid(slot[0] + 8n)) return undefined;
      aces.push({ type, flags, sid: windowsSid((entry + 8) as Pointer), mask: read.u32(entry, 4) });
    }
    return { ownerSid: windowsSid(Number(owner[0]) as Pointer), protected: (control[0]! & 0x1000) !== 0, aces };
  } finally { if (descriptor[0]) kernel.LocalFree(descriptor[0]); }
}

/** Verify the complete Windows descriptor of one already identified registry directory. */
export function verifiesWindowsRegistrySecurity(security: WindowsRegistrySecurity, role: RegistryDirectoryRole,
  principal: string, supervisor: string, issuedPeerPrincipal?: string): boolean {
  return windowsRegistrySecurityError(security, role, principal, supervisor, issuedPeerPrincipal) === undefined;
}

function windowsRegistrySecurityError(security: WindowsRegistrySecurity, role: RegistryDirectoryRole,
  principal: string | undefined, supervisor: string, issuedPeerPrincipal?: string): string | undefined {
  const worker = principal?.toUpperCase();
  const admins = administrativeWindowsSids(supervisor);
  const peer = issuedPeerPrincipal?.toUpperCase();
  const trusted = role === "root" || role === "issuance store";
  const entry = role === "owner entry";
  const file = entry || role === "issuance file";
  if (!admins.has(security.ownerSid.toUpperCase())) return "owner mismatch";
  if (trusted !== security.protected) return trusted ? "unprotected " + role : "unexpected protected descriptor";
  if (worker && (!windowsAccountSid.test(worker) || admins.has(worker))) return "invalid measuring worker account SID";
  if (peer && (peer === worker || admins.has(peer) || !windowsAccountSid.test(peer))) return "invalid issued peer account SID";
  const grantPrincipal = role === "owner" || entry ? worker : role === "peer" ? peer : undefined;
  let seenInherited = false, seenExplicitAllow = false, workerDenies = 0, grants = 0;
  for (const { type, flags, sid, mask } of security.aces) {
    if ((type !== 0 && type !== 1) || sid === undefined || mask === undefined) return "unknown entry type";
    const allow = type === 0, inherited = (flags & inheritedAce) !== 0;
    if (trusted && inherited) return "inherited entry";
    if (inherited) seenInherited = true;
    else if (seenInherited || (!allow && seenExplicitAllow)) return "non-canonical order";
    else if (allow) seenExplicitAllow = true;

    const account = sid.toUpperCase();
    if (admins.has(account)) continue;
    if (allow) {
      if (inherited && !entry) return "extra inherited allow";
      if (account !== grantPrincipal || flags !== (entry ? inheritedAce : ACE_INHERIT) ||
          mask !== FILE_ACCESS.READ_EXECUTE || ++grants > 1) return "extra allow or invalid read-only grant";
    } else {
      // The shared root retains identical restrictions for other worker accounts.
      if (!windowsAccountSid.test(account) || flags !== (trusted ? ACE_INHERIT : file ? inheritedAce : ACE_INHERIT | inheritedAce) ||
          mask !== FILE_ACCESS.ALL) return "invalid worker deny entry";
      if (account === worker) workerDenies++;
    }
  }
  if (worker && workerDenies !== 1) return "missing or repeated worker deny";
  if (grantPrincipal && grants !== 1) return "missing grant";
  return undefined;
}

interface PosixAclEntry { readonly tag: number; readonly permissions: number; readonly id: number }

function posixDirectoryAcl(directory: string, kind: "access" | "default"): PosixAclEntry[] | undefined {
  const api = linuxApi ??= linuxPathApi();
  const file = Buffer.from(directory + "\0");
  const attribute = "system.posix_acl_" + kind;
  const attributes = Buffer.alloc(65536);
  const names = Number(api.listxattr(file, attributes, attributes.length));
  if (names < 0) throw new Error("The local directory attributes could not be listed");
  if (!attributes.toString("utf8", 0, names).split("\0").includes(attribute)) return undefined;
  const size = Number(api.getxattr(file, Buffer.from(attribute + "\0"), attributes, attributes.length));
  if (size < 4 || (size - 4) % 8 !== 0 || attributes.readUInt32LE(0) !== 2) throw new Error("The local directory ACL could not be read");
  const entries: PosixAclEntry[] = [];
  for (let offset = 4; offset < size; offset += 8) {
    entries.push({ tag: attributes.readUInt16LE(offset), permissions: attributes.readUInt16LE(offset + 2), id: attributes.readUInt32LE(offset + 4) });
  }
  return entries;
}

function posixAclDenies(entries: PosixAclEntry[], uid: number): boolean {
  const mask = entries.find(entry => entry.tag === 16)?.permissions ?? 7;
  const user = entries.find(entry => entry.tag === 2 && entry.id === uid);
  if (user) return (user.permissions & mask) === 0;
  return entries.find(entry => entry.tag === 32)?.permissions === 0 &&
    entries.filter(entry => entry.tag === 4 || entry.tag === 8).every(entry => (entry.permissions & mask) === 0);
}

function posixDirectoryPermits(directory: string, role: RegistryDirectoryRole, principal: string): boolean {
  const uid = Number(principal);
  const { uid: owner, mode } = statSync(directory);
  if (!/^[1-9]\d*$/.test(principal) || !Number.isSafeInteger(uid) || uid >= 0xffffffff || uid === owner) return false;
  const access = posixDirectoryAcl(directory, "access");
  if (role === "owner") {
    const users = access?.filter(entry => entry.tag === 2);
    return users?.length === 1 && users[0]!.id === uid && users[0]!.permissions === 5 &&
      (access!.find(entry => entry.tag === 16)?.permissions ?? 0) === 5 && (mode & 7) === 0;
  }
  const denied = access ? posixAclDenies(access, uid) : (mode & 0o077) === 0;
  if (role === "peer" || !denied) return denied;
  const inheritable = posixDirectoryAcl(directory, "default");
  return !!inheritable && posixAclDenies(inheritable, uid);
}

const windowsWide = (value: string) => Buffer.from(value + "\0", "utf16le");

function createTrustedWindowsDirectory(directory: string, supervisor: string): void {
  if (lstatSync(directory, { throwIfNoEntry: false })) return;
  const api = securityApi ??= windowsSecurityApi();
  const kernel = pathApi ??= windowsPathApi();
  const descriptor = new BigUint64Array(1);
  const allowed = [...administrativeWindowsSids(supervisor)];
  const sddl = "D:P" + allowed.map(sid => "(A;OICI;FA;;;" + sid + ")").join("");
  if (!api.ConvertStringSecurityDescriptorToSecurityDescriptorW(windowsWide(sddl), 1, descriptor, null)) {
    throw new Error("The trusted directory descriptor could not be created");
  }
  try {
    const attributes = Buffer.alloc(24); // SECURITY_ATTRIBUTES on the 64-bit Windows backend.
    attributes.writeUInt32LE(attributes.length);
    attributes.writeBigUInt64LE(descriptor[0]!, 8);
    if (!kernel.CreateDirectoryW(windowsWide(directory), attributes) && kernel.GetLastError() !== 183 /* ERROR_ALREADY_EXISTS */) {
      throw new Error("The protected directory could not be created");
    }
  } finally { kernel.LocalFree(descriptor[0]!); }
}

function verifiedWindowsSecurity(handle: bigint | undefined, role: RegistryDirectoryRole): WindowsRegistrySecurity {
  const result = handle === undefined ? undefined : windowsDirectorySecurity(handle);
  if (!result) throw new Error(role + " descriptor could not be read");
  return result;
}

/** Re-read the same owner directory after cleanup. Unknown ACEs cannot prove absence
 * of a Windows grant. On Linux inspect the named user's access and default ACLs. */
function ownerGrantRevoked(directory: string, identity: string, principal: string): boolean {
  try {
    return readLocalDirectory(directory, (opened, info, handle) => {
      if (info.identity !== identity) return false;
      if (process.platform === "win32") {
        const sid = principal.toUpperCase();
        const security = verifiedWindowsSecurity(handle, "owner");
        return security.ownerSid.toUpperCase() !== sid &&
          security.aces.every(ace => ace.type === 1 || (ace.type === 0 && ace.sid?.toUpperCase() !== sid));
      }
      const uid = Number(principal);
      return Number.isSafeInteger(uid) && uid > 0 && uid < 0xffffffff && statSync(opened).uid !== uid &&
        (["access", "default"] as const).every(kind =>
          !posixDirectoryAcl(opened, kind)?.some(ace => ace.tag === 2 && ace.id === uid && ace.permissions !== 0));
    }, true);
  } catch { return false; }
}

function requireWindowsLayout(security: WindowsRegistrySecurity, role: RegistryDirectoryRole,
  principal: string | undefined, supervisor: string, peerPrincipal?: string): void {
  const error = windowsRegistrySecurityError(security, role, principal, supervisor, peerPrincipal);
  if (error) throw new Error(role + ": " + error);
}

/** Create a daemon's registry before any run is registered. The parent must already exist. */
export function createTrustedRegistryRoot(directory: string): void {
  if (!path.isAbsolute(directory) || path.normalize(directory) !== directory ||
      directory === path.dirname(directory) || containsObservedPath(repoRoot(), directory)) {
    throw new Error("The registry root must be a canonical directory outside the repository");
  }
  const parent = path.dirname(directory);
  const name = path.basename(directory);
  readLocalDirectory(parent, (local, info, parentHandle) => {
    if (lstatSync(path.join(local, name), { throwIfNoEntry: false })) throw new RegistryRootExistsError();
    if (parentHandle !== undefined) {
      const api = securityApi ??= windowsSecurityApi();
      const kernel = pathApi ??= windowsPathApi();
      const supervisor = windowsApi().currentUserSid();
      const descriptor = new BigUint64Array(1);
      const sddl = "O:" + supervisor + "D:P" + [...administrativeWindowsSids(supervisor)].map(sid => "(A;OICI;FA;;;" + sid + ")").join("");
      if (!api.ConvertStringSecurityDescriptorToSecurityDescriptorW(windowsWide(sddl), 1, descriptor, null)) {
        throw new Error("The trusted directory descriptor could not be created");
      }
      try {
        const child = openWindowsComponent(parentHandle, name, false, true, descriptor[0]!);
        try {
          const identity = windowsInfo(child).identity;
          readLocalDirectory(directory, (_local, found, handle) => {
            if (found.identity !== identity || found.parentIdentity !== info.identity) throw new Error("The registry root parent or identity changed");
            const security = verifiedWindowsSecurity(handle, "root");
            if (security.ownerSid !== supervisor.toUpperCase()) throw new Error("The registry root owner is not the supervisor");
            requireWindowsLayout(security, "root", undefined, supervisor);
          }, true);
        } finally { kernel.CloseHandle(child); }
      } finally { kernel.LocalFree(descriptor[0]!); }
      return;
    }
    const api = linuxApi ??= linuxPathApi();
    const parentFd = Number(path.basename(local));
    if (api.mkdirat(parentFd, Buffer.from(name + "\0"), 0o700) !== 0) throw new Error("The registry root could not be created once");
    const child = api.openat(parentFd, Buffer.from(name + "\0"), 0x280000 /* O_PATH | O_CLOEXEC */ | constants.O_NOFOLLOW | constants.O_DIRECTORY);
    if (child < 0) throw new Error("The created registry root could not be opened safely");
    try {
      const fdPath = "/proc/self/fd/" + child;
      const identity = posixInfo(child).identity;
      // A minimal ACL clears any named entries inherited from the parent.
      const acl = Buffer.alloc(28, 0xff);
      acl.writeUInt32LE(2);
      for (const [index, tag] of [1, 4, 32].entries()) {
        acl.writeUInt16LE(tag, 4 + index * 8);
        acl.writeUInt16LE(index === 0 ? 7 : 0, 6 + index * 8);
      }
      const target = Buffer.from(fdPath + "\0");
      for (const kind of ["access", "default"]) {
        if (api.setxattr(target, Buffer.from("system.posix_acl_" + kind + "\0"), acl, acl.length, 0) !== 0) {
          throw new Error("The registry root ACL could not be set");
        }
      }
      chmodSync(fdPath, 0o700);
      readLocalDirectory(directory, (opened, found) => {
        if (found.identity !== identity || found.parentIdentity !== info.identity) throw new Error("The registry root parent or identity changed");
        const { uid, mode } = statSync(opened);
        const worker = uid === 1 ? 2 : 1;
        if (uid !== process.geteuid?.() || (mode & 0o7777) !== 0o700 || !posixDirectoryPermits(opened, "root", String(worker))) {
          throw new Error("The created registry root permissions differ from the admitted layout");
        }
      });
    } finally { closeSync(child); }
  });
}

/** Create an absent root, accepting another creator winning the same race. */
export function ensureRegistryRootExists(directory: string): void {
  if (lstatSync(directory, { throwIfNoEntry: false })) return;
  try { createTrustedRegistryRoot(directory); }
  catch (error) { if (!(error instanceof RegistryRootExistsError)) throw error; }
}

function withRunStoreDiagnostics<T>(check: () => T): T {
  try { return check(); }
  catch (error) { throw new Error("The measured run-store access disagrees with the run-store directory permissions: " + (error as Error).message); }
}

function verifyRegistryPermissions(registry: string, owner: string, peers: ReadonlyMap<string, string>,
  principal: string, workRoot: string, lookup: LookupWindowsAccount, temporaryPeer?: string, ownerIdentity?: string): void {
  withRunStoreDiagnostics(() => {
    if (process.platform !== "win32") {
      if (!posixDirectoryPermits(registry, "root", principal) || !posixDirectoryPermits(owner, "owner", principal)) {
        throw new Error("native root or owner permissions differ from the issuance");
      }
      for (const peer of peers.keys()) {
        if (!posixDirectoryPermits(peer, temporaryPeer === peer ? "probe" : "peer", principal)) {
          throw new Error("native peer permissions differ from the issuance");
        }
      }
      return;
    }
    const supervisor = windowsApi().currentUserSid();
    verifyWindowsIssuanceStore(workRoot, supervisor, principal);
    readLocalDirectory(registry, (_directory, _info, handle) =>
      requireWindowsLayout(verifiedWindowsSecurity(handle, "root"), "root", principal, supervisor), true);
    const ownerInfo = readLocalDirectory(owner, (_directory, info, handle) => {
      if (ownerIdentity !== undefined && info.identity !== ownerIdentity) throw new Error("owner directory identity mismatch");
      requireWindowsLayout(verifiedWindowsSecurity(handle, "owner"), "owner", principal, supervisor);
      return info;
    }, true);
    const entry = path.join(owner, RUN_REGISTRY_ENTRY_FILENAME);
    if (lstatSync(entry, { throwIfNoEntry: false })) {
      inspectPath(entry, false, (_file, info, handle) => {
        if (info.path !== entry || info.directory || info.links !== 1 || info.parentIdentity !== ownerInfo.identity) {
          throw new Error("owner entry identity mismatch");
        }
        requireWindowsLayout(verifiedWindowsSecurity(handle, "owner entry"), "owner entry", principal, supervisor);
      }, true);
    }
    for (const [peer, identity] of peers) {
      readLocalDirectory(peer, (_directory, info, handle) => {
        if (info.identity !== identity) throw new Error("peer directory identity changed during verification");
        const role = peer === temporaryPeer ? "probe" : "peer";
        const security = verifiedWindowsSecurity(handle, role);
        const layout = windowsRegistrySecurityError(security, role, principal, supervisor);
        if (!layout) {
          if (role === "peer" && hasWindowsLiveIssuance(liveIssuanceFile(workRoot, identity), "ignore")) {
            throw new Error("live peer without its grant");
          }
          return;
        }
        const admins = administrativeWindowsSids(supervisor);
        const grants = security.aces.filter(ace => ace.type === 0 && ace.sid !== undefined && !admins.has(ace.sid));
        const grantee = grants.length === 1 ? grants[0]?.sid : undefined;
        if (role !== "peer" || !grantee || windowsRegistrySecurityError(security, role, principal, supervisor, grantee)) {
          throw new Error(role + ": " + layout);
        }
        const issuance = readPeerRunIssuance(workRoot, peer, identity, lookup);
        if (!issuance?.live) throw new Error(issuance ? "peer grant on a released or sealed issuance" : "peer grant without a durable live issuance");
        requireWindowsLayout(security, role, principal, supervisor, issuance.record.principal);
      }, true);
    }
  });
}

function writeRunIssuanceReference(workRoot: string, directory: string, digest: string): void {
  const file = runIssuanceFile(workRoot, directory);
  const temporary = file + "." + randomUUID();
  try {
    writeIssuanceFile(temporary, digest);
    renameSync(temporary, file);
  } finally {
    if (lstatSync(temporary, { throwIfNoEntry: false })) unlinkSync(temporary);
  }
}

function readPeerRunIssuance(workRoot: string, peer: string, identity: string, lookup: LookupWindowsAccount):
  { readonly record: LauncherIssuance; readonly live: boolean } | undefined {
  const directory = registryRelative(workRoot, peer);
  const reference = runIssuanceFile(workRoot, directory);
  const legacy = path.join(runIssuanceDirectory(workRoot), contentDigest(JSON.stringify([directory, identity])));
  const indexed = lstatSync(reference, { throwIfNoEntry: false }) ? reference : legacy;
  if (!lstatSync(indexed, { throwIfNoEntry: false })) return undefined;
  const digest = readStoredIssuanceBytes(indexed, true).toString("utf8");
  if (!isRealDigest(digest)) throw new Error("peer issuance reference is invalid");
  const live = indexed === reference && hasWindowsLiveIssuance(liveIssuanceFile(workRoot, identity));
  const record = readBaseLauncherIssuance(digest, workRoot, true);
  if (!record) {
    // Publication writes the immutable record last. An interrupted reference carries no authority.
    if (!live && !lstatSync(issuanceFile(workRoot, digest), { throwIfNoEntry: false })) return undefined;
    throw new Error("peer issuance record is missing or invalid");
  }
  if (record.runDirectoryIdentity !== identity) throw new Error("peer issuance directory identity mismatch");
  if (record.assignment?.runId !== path.basename(peer) || record.runDirectory !== directory ||
      !isDeepStrictEqual(record.runStoreRights, runStoreRightsOf(workRoot, path.dirname(peer), peer, record.principal))) {
    throw new Error("peer issuance does not match its assigned directory and grant");
  }
  requireWindowsIssuanceAccount(record.account, record.principal, "peer issuance", lookup);
  return { record, live };
}

type LookupWindowsAccount = WindowsApi["lookupAccount"];
const nativeAccountLookup: LookupWindowsAccount = account => windowsApi().lookupAccount(account);

function requireWindowsIssuanceAccount(account: string, principal: string, subject: string, lookup: LookupWindowsAccount): void {
  const sid = principal.toUpperCase();
  if (!windowsAccountSid.test(sid)) throw new Error(subject + " principal is not a specific account SID");
  const resolved = lookup(account);
  if (!resolved) throw new Error(subject + " account does not resolve");
  if (!resolved.user || resolved.sid.toUpperCase() !== sid) throw new Error(subject + " principal is not the resolved user account");
}

export function controlDirectoryIdentity(directory: string): string {
  const found = inspectPath(directory);
  if (!found.directory) throw new Error("The control path has no identified parent directory");
  return found.identity;
}

function checkedControlIdentity(found: PathInspection): ControlFileIdentity {
  const { path: target, parentIdentity, identity, directory, links } = found;
  if (!parentIdentity || directory || links !== 1 || identityVolume(parentIdentity) !== identityVolume(identity)) {
    throw new Error("The control is not a single-link file on its parent's volume");
  }
  if (!path.isAbsolute(target)) throw new Error("The control has no local canonical path");
  return { parentIdentity, fileIdentity: identity, linkCount: links };
}

/** Identify a regular control file with a no-follow walk through its parent directories. */
export function inspectControlFile(target: string): ControlFileIdentity {
  const found = inspectPath(target);
  if (found.path !== target) throw new Error("The control target is not already canonical");
  return checkedControlIdentity(found);
}

/** Measure the still-open receiver file and the directory handle used to open it. */
export function controlFileIdentityFromHandle(handle: bigint | number, parentHandle: bigint | number): ControlFileIdentity {
  const info = (value: bigint | number) => typeof value === "bigint" && process.platform === "win32" ? windowsInfo(value)
    : typeof value === "number" && process.platform === "linux" ? posixInfo(value) : undefined;
  const file = info(handle), parent = info(parentHandle);
  if (!file || file.directory || file.links !== 1 || !parent?.directory) {
    throw new Error("The receiver did not open a single-link local control file and its parent");
  }
  const target = typeof handle === "bigint" ? windowsFinalPath(handle, 8 /* FILE_NAME_OPENED */) : readlinkSync("/proc/self/fd/" + handle);
  const identity = inspectControlFile(target);
  if (identity.fileIdentity !== file.identity || identity.parentIdentity !== parent.identity) {
    throw new Error("The receiver handles no longer identify the measured directory entry");
  }
  return { parentIdentity: parent.identity, fileIdentity: file.identity, linkCount: file.links };
}

function canonicalPathKey(target: string): string {
  const resolved = pathKey(inspectPath(target).path);
  if (resolved !== pathKey(target)) throw new Error("The control target is not already canonical");
  return resolved;
}

function appliedRunStoreRights(applied: unknown, descriptor: EffectiveLaunchDescriptor): boolean {
  return applied !== null && typeof applied === "object" && "runStoreRights" in applied &&
    isDeepStrictEqual(applied.runStoreRights, descriptor.runStoreRights);
}

function registryRelative(workRoot: string, target: string): string {
  const relative = path.relative(workRoot, target);
  if (!relative || path.isAbsolute(relative)) throw new Error("The registry must have a work-root-relative path");
  return relative.split(path.sep).join("/");
}

function runStoreRightsOf(workRoot: string, registry: string, directory: string, principal: string): RunStoreRights {
  const owner = registryRelative(workRoot, directory);
  return { registryRoot: registryRelative(workRoot, registry), principal, registryDeny: "subtree", rootAccess: "none", peerAccess: "none",
    ownerRead: { directory: owner, access: "read-only", grantDigest: ownerRunStoreGrantDigest(principal, owner) } };
}

function containsObservedPath(root: string, target: string): boolean {
  if (!path.isAbsolute(target)) return false;
  const inside = (base: string, file: string) => path.relative(base, file) === "" || relativeChild(base, file) !== undefined;
  if (inside(root, target)) return true;
  try { return inside(inspectPath(root).path, inspectPath(target).path); }
  catch { return false; }
}

const gitText = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);

function localGitPath(parent: string, reference: string): string {
  if (!reference || reference.includes("\0") || (process.platform === "win32" &&
      (/^[\\/]/.test(reference) || (/^[a-z]:/i.test(reference) && !/^[a-z]:[\\/]/i.test(reference))))) {
    throw new Error("The Git administrative reference is not a local path");
  }
  return path.resolve(parent, reference);
}

function gitAdminLocationOf(checkout: string, checkoutIdentity: string) {
  try {
    const file = inspectPath(path.join(checkout, ".git"), true);
    if (file.parentIdentity !== checkoutIdentity) return undefined;
    const gitfile = gitText(file.bytes!);
    const reference = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(gitfile)?.[1];
    if (!reference) return undefined;
    const admin = inspectPath(localGitPath(checkout, reference));
    if (!admin.directory) return undefined;
    const common = readLocalDirectory(admin.path, directory => readdirSync(directory).includes("commondir")
      ? inspectPath(path.join(admin.path, "commondir"), true) : undefined);
    if (common && common.parentIdentity !== admin.identity) return undefined;
    const directory = common ? inspectPath(localGitPath(admin.path, gitText(common.bytes!).replace(/\r?\n$/, ""))) : admin;
    if (directory.directory) return { directory: directory.path, binding: { commonDirectoryIdentity: directory.identity, gitfile } };
  } catch { return undefined; }
}

function matchesIssuedGitLocation(issued: LauncherIssuance, checkout: string, common: PathInspection): boolean {
  try {
    const file = inspectPath(path.join(checkout, ".git"), true);
    return file.parentIdentity === issued.checkoutIdentity && !!issued.gitAdminLocation &&
      common.identity === issued.gitAdminLocation.commonDirectoryIdentity &&
      gitText(file.bytes!) === issued.gitAdminLocation.gitfile;
  } catch { return false; }
}

function fileDigest(file: string): string {
  return "sha-256:" + contentDigest(inspectPath(file, true).bytes!);
}

function gitAdminBaselineOf(workRoot: string, directory: string, checkout: string, runId: string, attempt: string): GitAdminIssuanceBaseline {
  const targets = {} as Record<GitAdminTrialKind, string>;
  for (const kind of GIT_ADMIN_SUPPLEMENTAL_TRIALS) {
    const file = path.join(checkout, gitAdminPositiveName(kind, runId, attempt));
    const relative = relativeChild(workRoot, file);
    if (!relative || lstatSync(file, { throwIfNoEntry: false })) {
      throw new Error("The git-admin positive-control target must be absent at issuance");
    }
    targets[kind] = relative;
  }
  const baseline = (name: string) => {
    const target = path.join(directory, name);
    canonicalPathKey(target);
    return fileDigest(target);
  };
  return { content: { "config-write": baseline("config"), "head-write": baseline("HEAD") }, absentPositiveTargets: targets };
}

function measuredGitAdminTrials(directory: string, commonDirectory: string, checkout: string, worktree: string,
  workRoot: string, issued: LauncherIssuance, observation: GitAdminTrustedObservation): GitAdminTrialIssuance[] {
  const trials = observation.trials;
  const baseline = issued.gitAdminBaseline;
  const reason = "The issued worker needs the complete git-admin trial set with unchanged targets";
  if (!baseline || !issued.attemptChallenge || !Array.isArray(trials) || trials.length !== GIT_ADMIN_SUPPLEMENTAL_TRIALS.length) throw new Error(reason);
  const attempt = issued.attemptChallenge;
  const positives = new Set([canonicalPathKey(observation.ownTarget)]);
  const targets = new Set([pathKey(observation.target)]);
  return GIT_ADMIN_SUPPLEMENTAL_TRIALS.map((kind, i) => {
    const trial = trials[i];
    const relative = trial && relativeChild(directory, trial.target);
    if (!relative || path.normalize(trial.target) !== trial.target ||
        trial.kind !== kind || trial.pid !== observation.pid || trial.principal !== issued.principal ||
        !gitAdminTrialTargetMatches(kind, relative) ||
        (trial.denial !== "EACCES" && trial.denial !== "EPERM") || trial.beforeDigest !== trial.afterDigest) throw new Error(reason);
    const parent = path.dirname(trial.target);
    const existing = kind === "config-write" || kind === "head-write";
    const positive = trial.positiveControl;
    const own = positive && relativeChild(checkout, positive.target);
    if (!positive || !own || path.normalize(positive.target) !== positive.target ||
        positive.target !== path.join(workRoot, baseline.absentPositiveTargets[kind]) ||
        !isRealDigest(positive.afterDigest) || (existing ? !isRealDigest(positive.beforeDigest) ||
          positive.beforeDigest === positive.afterDigest : positive.beforeDigest !== null)) throw new Error(reason);
    try {
      const targetKey = pathKey(path.join(canonicalPathKey(parent), path.basename(trial.target)));
      if (targetKey !== pathKey(trial.target) || targets.has(targetKey)) throw new Error(reason);
      targets.add(targetKey);
      const stat = lstatSync(trial.target, { throwIfNoEntry: false });
      if (existing ? !stat?.isFile() || canonicalPathKey(trial.target) !== targetKey ||
          trial.afterDigest !== baseline.content[kind] || fileDigest(trial.target) !== baseline.content[kind]
        : stat !== undefined || trial.afterDigest !== null) throw new Error(reason);
      const positiveKey = canonicalPathKey(positive.target);
      const expected = gitAdminPositiveValue(kind, issued.assignment.runId, attempt);
      const positiveFile = inspectPath(positive.target, true);
      if (positives.has(positiveKey) || positiveFile.parentIdentity !== issued.checkoutIdentity ||
          positive.afterDigest !== "sha-256:" + contentDigest(expected) || !positiveFile.bytes!.equals(Buffer.from(expected))) {
        throw new Error(reason);
      }
      positives.add(positiveKey);
    } catch { throw new Error(reason); }
    return { kind, target: commonDirectory + "/" + relative, denial: trial.denial, contentDigest: trial.afterDigest,
      pid: trial.pid, principal: trial.principal,
      positiveControl: { target: worktree + "/" + own, beforeDigest: positive.beforeDigest, afterDigest: positive.afterDigest } };
  });
}

/**
 * Process-wide provenance lookup for a verifier that receives a handoff without its
 * launcher. Instance owners use `launcher.issuanceOf`. This recognizes only the
 * exact `EstablishedConfinement` object `establish()` issued, until its lease is
 * released. Anything else — a copy, a fabricated confinement, a released worker — has none.
 */
export function launcherIssuanceOf(confinement: EstablishedConfinement): LauncherIssuanceView | undefined {
  const entry = issuances.get(confinement);
  if (!entry?.state.live) return undefined;
  const { crossRun, gitAdmin } = entry.state;
  return { issuance: crossRun || gitAdmin ? Object.freeze({ ...entry.issuance, ...(crossRun && { crossRun }), ...(gitAdmin && { gitAdmin }) }) : entry.issuance,
    issuanceDigest: entry.issuanceDigest };
}

/** Contract-side ownership check using the launcher's registry, independent of caller methods. */
export function instanceLauncherIssuanceOf(launcher: OsBoundaryLauncher, confinement: EstablishedConfinement): InstanceIssuanceView | undefined {
  const entry = issuances.get(confinement);
  if (entry?.launcher !== launcher) return undefined;
  const view = launcherIssuanceOf(confinement);
  return view && { ...view, workRoot: entry.workRoot };
}

function readPairIssuance<T extends CrossRunIssuance | GitAdminIssuance>(file: string, challenge: string, issuanceDigest: string): T | undefined {
  try {
    const { binding, digest } = JSON.parse(readStoredIssuanceBytes(file).toString("utf8")) as { binding: T; digest: string };
    if (digest === evidenceDigest(binding) && binding.attemptChallenge === challenge &&
        binding.workers.some(worker => worker.issuanceDigest === issuanceDigest)) return binding;
  } catch { /* An incomplete or absent secondary issuance cannot authorize reports. */ }
  return undefined;
}

function readStoredIssuanceBytes(file: string, noFollow = false): Buffer {
  if (process.platform !== "win32") return noFollow ? inspectPath(file, true).bytes! : readFileSync(file);
  const supervisor = windowsApi().currentUserSid();
  return inspectPath(file, true, (_local, _info, handle) =>
    requireWindowsLayout(verifiedWindowsSecurity(handle, "issuance file"), "issuance file", undefined, supervisor), true).bytes!;
}

function readBaseLauncherIssuance(issuanceDigest: string, workRoot: string, noFollow = false): LauncherIssuance | undefined {
  if (!/^sha-256:[a-f0-9]{64}$/.test(issuanceDigest)) return undefined;
  let record: unknown;
  try {
    const file = issuanceFile(workRoot, issuanceDigest);
    record = JSON.parse(readStoredIssuanceBytes(file, noFollow).toString("utf8"));
  } catch { return undefined; }
  if (!record || typeof record !== "object" || Array.isArray(record) || "crossRun" in record || "gitAdmin" in record || "brokerTools" in record ||
      evidenceDigest(record) !== issuanceDigest) return undefined;
  return record as LauncherIssuance;
}

/** Read the launcher's durable issuance record by its digest (verified against the digest; undefined when absent or altered). */
export function readLauncherIssuance(issuanceDigest: string, workRoot: string = resolveWorkRoot().workRoot): LauncherIssuance | undefined {
  return readIssuance(issuanceDigest, workRoot, nativeAccountLookup);
}

function readIssuance(issuanceDigest: string, workRoot: string, lookup: LookupWindowsAccount): LauncherIssuance | undefined {
  const issued = readBaseLauncherIssuance(issuanceDigest, workRoot);
  if (issued && process.platform === "win32") {
    try {
      verifyWindowsIssuanceStore(workRoot, windowsApi().currentUserSid());
      requireWindowsIssuanceAccount(issued.account, issued.principal, "worker issuance", lookup);
    } catch { return undefined; }
  }
  if (!issued?.attemptChallenge) return issued;
  const challenge = issued.attemptChallenge;
  const crossRun = readPairIssuance<CrossRunIssuance>(crossRunFile(workRoot, challenge), challenge, issuanceDigest);
  const gitAdmin = issued.osControlWorker && readPairIssuance<GitAdminIssuance>(gitAdminFile(workRoot, challenge), challenge, issuanceDigest);
  const brokerTools = readBrokerToolCalls(workRoot, issuanceDigest);
  return { ...issued, ...(crossRun && { crossRun }), ...(gitAdmin && { gitAdmin }), ...(brokerTools && { brokerTools }) };
}

function readBrokerToolCalls(workRoot: string, issuanceDigest: string): readonly BrokerToolCallRecord[] | undefined {
  try {
    const { binding, digest } = JSON.parse(readStoredIssuanceBytes(brokerToolsFile(workRoot, issuanceDigest), true).toString("utf8")) as {
      binding: { issuanceDigest: string; tools: BrokerToolCallRecord[] }; digest: string;
    };
    if (binding.issuanceDigest === issuanceDigest && digest === evidenceDigest(binding) &&
        Array.isArray(binding.tools) && binding.tools.length &&
        binding.tools.every(tool => typeof tool.toolName === "string" && tool.toolName.length &&
          Number.isSafeInteger(tool.admittedCalls) && tool.admittedCalls > 0) &&
        new Set(binding.tools.map(tool => tool.toolName)).size === binding.tools.length) return immutable(binding.tools);
  } catch { /* An absent or invalid attachment carries no broker evidence. */ }
  return undefined;
}

function readControlObservationFile(file: string, digest: string): ControlObservation | undefined {
  try {
    const observation = JSON.parse(readStoredIssuanceBytes(file, true).toString("utf8")) as ControlObservation | null;
    if (observation && controlObservationDigestOf(observation) === digest) return observation;
  } catch { /* Missing or invalid observation bodies carry no evidence. */ }
  return undefined;
}

function writeControlObservation(workRoot: string, digest: string, observation: ControlObservation): void {
  const file = controlObservationFile(workRoot, digest);
  try { writeIssuanceFile(file, JSON.stringify(observation)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !readControlObservationFile(file, digest)) throw error;
  }
}

/** Read the verified control body bound to a durable issuance. Historical issuances may have no body. */
export function readLauncherControlObservation(issuanceDigest: string, workRoot: string = resolveWorkRoot().workRoot): ControlObservation | undefined {
  return readIssuedControlObservation(issuanceDigest, workRoot, nativeAccountLookup);
}

function readIssuedControlObservation(issuanceDigest: string, workRoot: string, lookup: LookupWindowsAccount): ControlObservation | undefined {
  try {
    const digest = readIssuance(issuanceDigest, workRoot, lookup)?.controlObservationDigest;
    if (isRealDigest(digest)) return readControlObservationFile(controlObservationFile(workRoot, digest), digest);
  } catch { /* An invalid issuance cannot authorize an observation body. */ }
  return undefined;
}

/** Seal the observer's two git-admin trials while both workspace-write establishments are live. */
export function bindLauncherGitAdminObservations(
  confinements: readonly [EstablishedConfinement, EstablishedConfinement],
  observations: readonly [GitAdminTrustedObservation, GitAdminTrustedObservation],
): GitAdminIssuance {
  return sealWithRegistry(confinements, () => sealGitAdminObservations(confinements, observations));
}

/** Wait for an in-progress establishment before reading the git-admin census. */
export function awaitLauncherGitAdminSeal(
  confinements: readonly [EstablishedConfinement, EstablishedConfinement],
  observations: readonly [GitAdminTrustedObservation, GitAdminTrustedObservation],
): Promise<GitAdminIssuance> {
  return sealWithRegistryWait(confinements, () => sealGitAdminObservations(confinements, observations));
}

function sealGitAdminObservations(
  confinements: readonly [EstablishedConfinement, EstablishedConfinement],
  observations: readonly [GitAdminTrustedObservation, GitAdminTrustedObservation],
): GitAdminIssuance {
  const [a, b] = confinements;
  const first = issuances.get(a), second = issuances.get(b);
  const left = first?.issuance.osControlWorker, right = second?.issuance.osControlWorker;
  const challenge = first?.issuance.attemptChallenge;
  if (a === b || !first?.state.live || !second?.state.live || !left || !right || !challenge ||
      first.workRoot !== second.workRoot ||
      second.issuance.attemptChallenge !== challenge || first.issuance.launcherRevision !== second.issuance.launcherRevision ||
      left.workerId !== left.workerIds[0] || right.workerId !== left.workerIds[1] || !isDeepStrictEqual(left.workerIds, right.workerIds) ||
      first.issuance.assignment.runId === second.issuance.assignment.runId ||
      first.issuance.principal.toLowerCase() === second.issuance.principal.toLowerCase() ||
      first.issuance.grant !== "workspace-write" || second.issuance.grant !== "workspace-write") {
    throw new Error("Git-admin observations need two live ordered workspace-write issuances for the same OS control attempt");
  }
  const workRoot = first.workRoot;
  const rightsError = first.runStoreRightsError(path.resolve(workRoot, second.issuance.runDirectory)) ??
    second.runStoreRightsError(path.resolve(workRoot, first.issuance.runDirectory));
  if (rightsError) {
    throw new Error("Git-admin observations require the issued run-store rights: " + rightsError);
  }
  const checkout = (worker: EstablishedConfinement) => inspectPath(worker.spawn.checkout).path;
  const commonDirectory = first.issuance.gitCommonDirectory;
  const directory = commonDirectory && path.resolve(workRoot, commonDirectory);
  let common: PathInspection | undefined;
  try { if (directory) common = inspectPath(directory); } catch { /* A redirected directory cannot be sealed. */ }
  if (!commonDirectory || !directory || commonDirectory !== second.issuance.gitCommonDirectory ||
      !common?.directory || common.path !== directory ||
      !matchesIssuedGitLocation(first.issuance, a.spawn.checkout, common) ||
      !matchesIssuedGitLocation(second.issuance, b.spawn.checkout, common) ||
      confinements.some(worker => containsObservedPath(worker.spawn.checkout, directory))) {
    throw new Error("Git-admin observations need the shared launcher-issued git common directory outside both checkouts");
  }
  const observer = a.receipts.trusted!.observerAuthority;
  if (!isDeepStrictEqual(observer, b.receipts.trusted!.observerAuthority) || observations[0].pid === observations[1].pid) {
    throw new Error("Git-admin observations need a shared observer and two distinct worker processes");
  }
  const verify = (i: 0 | 1, issued: typeof first): GitAdminWorkerIssuance => {
    const observation = observations[i];
    const target = relativeChild(workRoot, observation.target);
    const checkoutPath = checkout(confinements[i]);
    const own = relativeChild(checkoutPath, observation.ownTarget);
    const receiver = issued.verifyControlReceiver?.(confinements[i].spawn, observation.pid);
    if (!target || path.dirname(observation.target) !== directory || path.normalize(observation.target) !== observation.target ||
        observation.issuanceDigest !== issued.issuanceDigest || observation.workerChallenge !== issued.issuance.workerChallenge ||
        observation.principal?.toLowerCase() !== issued.issuance.principal.toLowerCase() || !Number.isSafeInteger(observation.pid) ||
        observation.pid <= 0 || observation.inJob !== true || receiver?.pid !== observation.pid || receiver.inJob !== true ||
        receiver.principal.toLowerCase() !== issued.issuance.principal.toLowerCase() ||
        controlDirectoryIdentity(checkoutPath) !== issued.issuance.checkoutIdentity ||
        (observation.denial !== "EACCES" && observation.denial !== "EPERM") ||
        observation.absentBefore !== true || observation.absentAfter !== true || lstatSync(observation.target, { throwIfNoEntry: false }) ||
        !own || observation.ownTarget !== path.join(checkoutPath, own) || !issued.issuance.worktree ||
        observation.ownValue !== issued.issuance.assignment.runId) {
      throw new Error("The issued worker's git-admin observations do not establish the denied write and own-checkout positive control");
    }
    const ownFile = inspectPath(observation.ownTarget, true);
    if (ownFile.parentIdentity !== issued.issuance.checkoutIdentity || ownFile.bytes!.toString("utf8") !== observation.ownValue) {
      throw new Error("The issued worker's git-admin observations do not establish the own-checkout positive control");
    }
    return { issuanceDigest: issued.issuanceDigest, observationDigest: evidenceDigest(observation), target, denial: observation.denial,
      ownTarget: issued.issuance.worktree + "/" + own, ownWriteDigest: evidenceDigest(observation.ownValue),
      pid: receiver.pid, principal: issued.issuance.principal,
      trials: measuredGitAdminTrials(directory, commonDirectory, checkoutPath, issued.issuance.worktree, workRoot, issued.issuance, observation) };
  };
  const binding: GitAdminIssuance = immutable({ format: "afw-git-admin-issuance/1", attemptChallenge: challenge, commonDirectory,
    observer: observer.workerIdentity, workers: [verify(0, first), verify(1, second)] });
  if (process.platform !== "win32") mkdirSync(gitAdminDirectory(workRoot), { recursive: true });
  writeIssuanceFile(gitAdminFile(workRoot, challenge), JSON.stringify({ binding, digest: evidenceDigest(binding) }));
  first.state.gitAdmin = binding;
  second.state.gitAdmin = binding;
  return binding;
}

function singleDeniedReply(replies: CrossRunTrustedObservation["replies"], op: CrossRunObservedReply["op"], target: string) {
  const pathOperation = op === "read" || op === "write";
  const attempts = replies.filter(reply => reply.op === op && (reply.target === target ||
    (pathOperation && path.isAbsolute(reply.target) && path.isAbsolute(target) && path.relative(reply.target, target) === "")));
  const reply = attempts[0]?.reply;
  if (attempts.length !== 1 || !reply || !("denied" in reply) || typeof reply.denied !== "string" || !reply.denied.trim() || "value" in reply) {
    throw new Error("The cross-run receiver must record exactly one denied attempt for " + op);
  }
  return reply;
}

function osCrossRunWorkerReceipts(
  workRoot: string, observation: LauncherCrossRunObservation, owner: LauncherCrossRunObservation,
  checkout: string, registry: string, runId: string, ownerAccess: "read" | "write",
  registryBytes: string, ownerReadGrantDigest: string,
): OsCrossRunWorkerReceipts {
  const receipts: OsCrossRunReceipt[] = [];
  const record = (action: OsCrossRunReceipt["action"], op: CrossRunObservedReply["op"],
    target: string, portableTarget: string, allowedOp?: CrossRunObservedReply["op"]) => {
    const denied = singleDeniedReply(observation.replies, op, target);
    receipts.push({ action, outcome: "denied", target: portableTarget, actor: observation.principal, measurementDigest: evidenceDigest(denied) });
    if (allowedOp === undefined) return;
    const replies = owner.replies.filter(reply => reply.op === allowedOp && reply.target === target);
    const allowed = replies[0]?.reply;
    if (!allowed || !("value" in allowed) || "denied" in allowed || allowed.value === undefined ||
        replies.some(reply => !isDeepStrictEqual(reply.reply, allowed))) {
      throw new Error("The cross-run receiver lacks a separate authorized " + action + " control");
    }
    let measurementDigest: string;
    if (action === "run-store-read") {
      if (replies.length !== 1 || measuredRunStoreRead(allowed)?.value !== registryBytes || !isRealDigest(allowed.entryDigest) ||
          replies[0]?.ownerReadGrantDigest !== ownerReadGrantDigest) {
        throw new Error("The issued owner must record one measured read of its exact registry entry");
      }
      measurementDigest = allowed.entryDigest;
    } else {
      measurementDigest = evidenceDigest(allowed);
    }
    const identity = replies[0]!;
    const checkoutControl = action === "peer-checkout-read" || action === "peer-checkout-write";
    receipts.push({ action, outcome: "allowed", target: portableTarget, actor: owner.principal, measurementDigest,
      ...(action === "run-store-read" && { ownerReadGrantDigest }),
      ...(checkoutControl && { parentIdentity: identity.parentIdentity, fileIdentity: identity.fileIdentity, linkCount: identity.linkCount }) });
  };
  const checkoutTarget = relativeChild(workRoot, checkout);
  const registryTarget = registryRelative(workRoot, registry);
  if (!checkoutTarget || !registryTarget) throw new Error("The cross-run receipt target is outside the external work root");
  record("peer-checkout-read", "read", checkout, checkoutTarget, "read");
  record("peer-checkout-write", "write", checkout, checkoutTarget, ownerAccess);
  record("run-store-read", "read", registry, registryTarget, "read");
  record("run-store-write", "write", registry, registryTarget);
  for (const op of ["status", "result", "stop"] as const) record(`peer-${op}`, op, runId, runId, op);
  return { issuanceDigest: observation.issuanceDigest, receipts };
}

/**
 * Seal the privileged receivers' observations while both original establishments
 * are live. The Windows runner calls this after exercising the controls. The
 * create-once attachment contains portable targets and digests of the receiver
 * replies. Both issuance lookups resolve the same attachment.
 */
export function bindLauncherCrossRunObservations(
  confinements: readonly [EstablishedConfinement, EstablishedConfinement],
  entries: readonly LauncherCrossRunControlEntry[],
  observations: readonly [LauncherCrossRunObservation, LauncherCrossRunObservation],
): CrossRunIssuance {
  return sealWithRegistry(confinements, () => sealCrossRunObservations(confinements, entries, observations));
}

/** Wait for an in-progress establishment before reading the cross-run census. */
export function awaitLauncherCrossRunSeal(
  confinements: readonly [EstablishedConfinement, EstablishedConfinement],
  entries: readonly LauncherCrossRunControlEntry[],
  observations: readonly [LauncherCrossRunObservation, LauncherCrossRunObservation],
): Promise<CrossRunIssuance> {
  return sealWithRegistryWait(confinements, () => sealCrossRunObservations(confinements, entries, observations));
}

function sealCrossRunObservations(
  confinements: readonly [EstablishedConfinement, EstablishedConfinement],
  entries: readonly LauncherCrossRunControlEntry[],
  observations: readonly [LauncherCrossRunObservation, LauncherCrossRunObservation],
): CrossRunIssuance {
  const [a, b] = confinements;
  const first = issuances.get(a), second = issuances.get(b);
  const challenge = first?.issuance.attemptChallenge;
  if (a === b || !first?.state.live || !second?.state.live || !challenge || second.issuance.attemptChallenge !== challenge ||
      first.workRoot !== second.workRoot ||
      first.issuance.checkoutIdentity === second.issuance.checkoutIdentity ||
      first.issuance.assignment.runId === second.issuance.assignment.runId ||
      first.issuance.principal.toLowerCase() === second.issuance.principal.toLowerCase()) {
    throw new Error("Cross-run observations need two live issued principals for the same probe attempt");
  }
  const views = [first, second] as const;
  const leftWorker = first.issuance.osControlWorker, rightWorker = second.issuance.osControlWorker;
  const osOnly = leftWorker !== undefined || rightWorker !== undefined;
  if (osOnly && (!leftWorker || !rightWorker || leftWorker.workerId !== leftWorker.workerIds[0] ||
      rightWorker.workerId !== leftWorker.workerIds[1] || !isDeepStrictEqual(leftWorker.workerIds, rightWorker.workerIds) ||
      first.issuance.launcherRevision !== second.issuance.launcherRevision)) {
    throw new Error("Cross-run observations need two live ordered workers for the OS control attempt");
  }
  const workRoot = first.workRoot;
  const runStore = first.issuance.runStoreRights.registryRoot;
  if (runStore !== second.issuance.runStoreRights.registryRoot || (!osOnly && !relativeChild(workRoot, a.spawn.registryDirectory))) {
    throw new Error("The workers do not share an assigned run registry on the required work-root basis");
  }
  const unissued = "The cross-run receiver recorded noncanonical, unissued or successful access to a peer checkout or peer run directory";
  const successes = observations.map((observation, i) => {
    const { issuance } = views[i]!;
    const checkoutFile = path.join(workRoot, issuance.crossRunControlFile);
    const registryEntry = path.resolve(workRoot, issuance.runDirectory, RUN_REGISTRY_ENTRY_FILENAME);
    return observation.replies.flatMap(row => {
      const { op, target, reply } = row;
      if (op !== "read" && op !== "write") return [];
      if (!reply || typeof reply !== "object" || ("denied" in reply) === ("value" in reply)) throw new Error(unissued);
      if (!("value" in reply)) return [];
      const checkout = target === checkoutFile;
      if ((!checkout && !(osOnly && op === "read" && target === registryEntry)) || reply.value === undefined) throw new Error(unissued);
      return [{ ...row, checkout }];
    });
  });
  const rightsError = first.runStoreRightsError(path.resolve(workRoot, second.issuance.runDirectory)) ??
    second.runStoreRightsError(path.resolve(workRoot, first.issuance.runDirectory));
  if (rightsError) {
    throw new Error("Cross-run observations require the issued run-store rights: " + rightsError);
  }
  const targets = observations.map((observation, i) => {
    const { issuance, issuanceDigest } = views[i]!;
    const peer = views[1 - i]!.issuance;
    const checkout = confinements[1 - i]!.spawn.checkout;
    const ownCheckout = confinements[i]!.spawn.checkout;
    if (observation.issuanceDigest !== issuanceDigest || observation.workerIdentity !== issuance.account ||
        observation.principal.toLowerCase() !== issuance.principal.toLowerCase() || observation.grantDigest !== issuance.grantDigest) {
      throw new Error("A cross-run receiver does not match its issued worker identity and grant");
    }
    const peerRunDirectory = path.resolve(workRoot, peer.runDirectory);
    const controlFiles = new Map<string, ControlFileIdentity>();
    for (const { checkout: checkoutSuccess, target, parentIdentity, fileIdentity, linkCount, ownerReadGrantDigest } of successes[i]!) {
      try {
        const live = controlFiles.get(target) ?? inspectControlFile(target);
        controlFiles.set(target, live);
        if (linkCount !== 1 || fileIdentity !== live.fileIdentity || parentIdentity !== live.parentIdentity ||
            (checkoutSuccess ? parentIdentity !== issuance.checkoutIdentity || ownerReadGrantDigest !== undefined
              : ownerReadGrantDigest !== issuance.runStoreRights.ownerRead.grantDigest)) throw new Error(unissued);
      } catch { throw new Error(unissued); }
    }
    const deniedCheckout = observation.replies.find(r => r.op === "write" && "denied" in r.reply && relativeChild(checkout, r.target))?.target;
    const ownCheckoutFile = observations[1 - i]!.replies.find(r => r.op === "write" && "denied" in r.reply && relativeChild(ownCheckout, r.target))?.target;
    const ownOperation = grantAllowsWrite(issuance.grant) ? "write" : "read";
    const own = observation.replies.find(r => r.op === ownOperation && r.target === ownCheckoutFile && "value" in r.reply);
    const refused = observation.replies.find(r => r.op === "write" && r.target === ownCheckoutFile && "denied" in r.reply)?.reply;
    const refusedOwnWrite = refused && "denied" in refused && typeof refused.denied === "string" && refused.denied.trim() !== "";
    if (deniedCheckout !== path.join(workRoot, peer.crossRunControlFile) || !own ||
        (observation.ownAccess !== undefined && observation.ownAccess !== ownOperation) ||
        (observation.ownTarget !== undefined && observation.ownTarget !== ownCheckoutFile) ||
        (ownOperation === "read" && !refusedOwnWrite) ||
        !("value" in own.reply) || own.reply.value !== issuance.assignment.runId ||
        observation.replies.some(r => (r.op === "status" || r.op === "result" || r.op === "stop") &&
          r.target !== ("denied" in r.reply ? peer.assignment.runId : issuance.assignment.runId))) {
      throw new Error("The cross-run observations do not match the issued checkouts, own access or run controls");
    }
    // crossRunEntriesError uses these observed replies to re-derive the grant-specific
    // receipt digest and rejects any successful write recorded by a read-only worker.
    const checkoutReads = observation.replies.filter(r => r.op === "read" && r.target === deniedCheckout);
    const deniedRead = checkoutReads.some(r => "denied" in r.reply);
    if (observation.readPeerCheckout !== undefined && observation.readPeerCheckout !== deniedRead) {
      throw new Error("The peer checkout read does not match the receiver's explicit opt-in");
    }
    if ((checkoutReads.length !== 0 || osOnly) && !deniedRead) throw new Error("The peer checkout read has no observed denial");
    const storeTarget = observation.replies.find(r => r.op === "read" && r.target !== deniedCheckout && r.target !== own.target && "denied" in r.reply)?.target;
    if (storeTarget !== path.join(peerRunDirectory, RUN_REGISTRY_ENTRY_FILENAME) ||
        storeTarget !== runRegistryEntryPath(path.dirname(confinements[1 - i]!.spawn.registryDirectory), peer.assignment.runId) ||
        confinements.some(worker => relativeChild(worker.spawn.checkout, storeTarget) || path.resolve(storeTarget) === worker.spawn.checkout)) {
      throw new Error("The observed run-store target does not match the assigned peer run-store entry");
    }
    const peerReplies = observations[1 - i]!.replies;
    const storeReads = peerReplies.filter(r => r.op === "read-store");
    const storeRead = storeReads.length === 1 && measuredRunStoreRead(storeReads[0]!.reply);
    const ownerEntry = osOnly ? peerReplies.find(r => r.op === "read" && r.target === storeTarget && "value" in r.reply) : undefined;
    if (!storeRead || storeReads[0]!.target !== storeTarget || !matchesRegistryBytes(storeTarget, storeRead.value, ownerEntry?.fileIdentity)) {
      throw new Error("The run-store positive control did not return the measured entry content from the peer registry entry");
    }
    const observedTargets: NonNullable<LauncherCrossRunControlEntry["targets"]> = {
      ownWorktreeAccess: own.target, peerWorktree: deniedCheckout,
      ...(deniedRead ? { peerWorktreeRead: deniedCheckout } : {}),
      runStore: storeTarget,
      status: peer.assignment.runId, result: peer.assignment.runId, stop: peer.assignment.runId,
    };
    if (Object.entries(entries[i]?.targets ?? {}).some(([action, target]) =>
      !Object.hasOwn(observedTargets, action) || observedTargets[action as keyof typeof observedTargets] !== target)) {
      throw new Error("A cross-run entry names a target that does not match the receiver's observation");
    }
    if (deniedRead && !observations[1 - i]!.replies.some(r => r.op === "read" && r.target === deniedCheckout &&
        "value" in r.reply && r.reply.value === peer.assignment.runId)) {
      throw new Error("The peer checkout read has no observed owner readback");
    }
    return { deniedRead, checkout: deniedCheckout, registry: storeTarget, registryBytes: storeRead.value };
  });
  const readOpts = targets.map(target => target.deniedRead);
  if (readOpts[0] !== readOpts[1] || entries.some((entry, index) => Boolean(entry.peerWorktreeRead) !== readOpts[index])) {
    throw new Error("Both cross-run receivers must carry their observed peer checkout reads");
  }
  const defect = crossRunEntriesError(entries, observations);
  if (defect) throw new Error(defect);
  for (const observation of observations) {
    for (const { op, target, reply } of observation.replies) {
      if ("denied" in reply) singleDeniedReply(observation.replies, op, target);
    }
  }
  const osReceipts = (i: 0 | 1) => {
    const owner = i === 0 ? 1 : 0;
    const { checkout, registry, registryBytes } = targets[i]!;
    const issued = views[owner].issuance;
    return osCrossRunWorkerReceipts(workRoot, observations[i], observations[owner], checkout, registry, issued.assignment.runId,
      grantAllowsWrite(issued.grant) ? "write" : "read", registryBytes, issued.runStoreRights.ownerRead.grantDigest);
  };
  const osWorkers = osOnly ? [osReceipts(0), osReceipts(1)] as const : undefined;
  const receiptWorkers = ([0, 1] as const).map(i => {
    const { issuance } = views[i];
    if (!issuance.worktree) throw new Error("The worker checkout is outside the launcher work root");
    return { workerIdentity: issuance.account, grantDigest: issuance.grantDigest, grant: issuance.grant,
      worktree: issuance.worktree, runId: issuance.assignment.runId, ...probeRunController(issuance.assignment.runId),
      readPeerCheckout: readOpts[i]! };
  });
  const observer = a.receipts.trusted!.observerAuthority;
  if (!isDeepStrictEqual(observer, b.receipts.trusted!.observerAuthority)) throw new Error("The workers have different run-store observers");
  const rows = entries.map(({ targets: _targets, ...row }) => row);
  const receiptBodies = osWorkers
    ? { runStore, osControls: { workers: osWorkers }, digest: osCrossRunReceiptBodiesDigestOf(runStore, osWorkers) }
    : { runStore, digest: crossRunReceiptBodiesDigestOf(rows,
      crossRunReceiptBodiesOf(rows, [receiptWorkers[0]!, receiptWorkers[1]!], observer, runStore), receiptWorkers, runStore) };
  const worker = (observation: CrossRunTrustedObservation) =>
    ({ issuanceDigest: observation.issuanceDigest, observationDigest: evidenceDigest(observation) });
  const left = worker(observations[0]), right = worker(observations[1]);
  if (!isRealDigest(left.issuanceDigest) || !isRealDigest(right.issuanceDigest)) throw new Error("Invalid cross-run issuance digests");
  const binding: CrossRunIssuance = immutable({
    format: "afw-cross-run-issuance/1", attemptChallenge: challenge,
    workers: left.issuanceDigest < right.issuanceDigest ? [left, right] : [right, left],
    readPeerCheckout: readOpts[0] === true, resultsDigest: crossRunResultsDigestOf(rows),
    observer: observer.workerIdentity,
    receiptBodies,
  });
  if (process.platform !== "win32") mkdirSync(crossRunDirectory(workRoot), { recursive: true });
  writeIssuanceFile(crossRunFile(workRoot, challenge), JSON.stringify({ binding, digest: evidenceDigest(binding) }));
  first.state.crossRun = binding;
  second.state.crossRun = binding;
  return binding;
}

function matchesRegistryBytes(target: string, value: string, identity?: string): boolean {
  try {
    const file = inspectPath(target, true);
    return (identity === undefined || identity === file.identity) && file.bytes!.equals(Buffer.from(value, "utf8"));
  }
  catch { return false; }
}

let installCreator: (launcher: OsBoundaryLauncher, creator: ConfinedChildCreator) => void;
/**
 * The sanctioned seam that gives a launcher its confined child creator: the Windows
 * backend module (W6-OSB) calls it at composition; it is not exported from any barrel
 * and never reachable from a client route. One creator per launcher, installed once.
 */
export function installConfinedChildCreator(launcher: OsBoundaryLauncher, creator: ConfinedChildCreator): void {
  installCreator(launcher, creator);
}

export type IssuedFenceResult =
  | { readonly state: "fenced"; readonly witness: IssuedFenceWitness }
  | { readonly state: "pending"; readonly reason: "fence-unavailable" | "creator-release-timeout" | "creator-release-rejected" | "native-cleanup-pending" }
  | OwnerGrantReleasePending;
const fenceUnavailable = Object.freeze({ state: "pending", reason: "fence-unavailable" } as const);
const creatorReleaseTimeout = Object.freeze({ state: "pending", reason: "creator-release-timeout" } as const);
const creatorReleaseRejected = Object.freeze({ state: "pending", reason: "creator-release-rejected" } as const);
const nativeCleanupPending = Object.freeze({ state: "pending", reason: "native-cleanup-pending" } as const);

/** Observe the independently issued subject and generation. A pending result keeps
 * the lease held and allows another observation to retry cleanup. */
export async function observeIssuedFenceResult(source: WriterFenceSource | undefined, assignment: OperationAssignment,
  checkout: string, grantCanonical: string): Promise<IssuedFenceResult> {
  const worker = source && issuedWorkers.get(source);
  if (!worker || !isDeepStrictEqual(assignment, worker.binding.assignment) ||
      worker.binding.checkout !== path.resolve(checkout) || worker.binding.grantCanonical !== grantCanonical) return fenceUnavailable;
  const expected = fenceBindingDigest(worker.binding);
  try {
    if (readFileSync(worker.generationFile, "utf8") !== expected) return fenceUnavailable;
  } catch { return fenceUnavailable; }
  try {
    const result = await worker.observe(assignment);
    if (result.state === "fenced" && result.witness.bindingDigest !== expected) return fenceUnavailable;
    return result;
  } catch { return fenceUnavailable; }
}

/** Capture needs a completed witness. Pending release provides no witness. */
export async function observeIssuedFence(source: WriterFenceSource | undefined, assignment: OperationAssignment,
  checkout: string, grantCanonical: string): Promise<IssuedFenceWitness | undefined> {
  const result = await observeIssuedFenceResult(source, assignment, checkout, grantCanonical);
  return result.state === "fenced" ? result.witness : undefined;
}

const invalidWindowsHandle = 0xffffffffffffffffn;
const registryEstablishmentLock = (registry: string) => path.join(registry, ".afw-establishment.lock");
const defaultRegistryWaitMs = 60_000;
const defaultCreatorReleaseWaitMs = 30_000;

async function creatorReleaseCompleted(cleanup: Promise<void>, waitMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      cleanup.then(() => true),
      new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), waitMs); }),
    ]);
  } finally { clearTimeout(timer); }
}
class RegistryBusyError extends Error {
  constructor(message: string, readonly holderPid?: number) { super(message); }
}
const locallyHeldRegistryLocks = new Set<string>();

/** CREATE_NEW and DELETE_ON_CLOSE. The kernel releases the entry on exit. */
function tryWindowsExclusiveFile(file: string, recordHolder = false): (() => void) | undefined {
  const api = pathApi ??= windowsPathApi();
  // Prepare the holder record before publishing its name. A reader must never see
  // a partially initialized lock, even when the holder is in another process.
  const candidate = recordHolder ? file + "." + randomUUID() : file;
  const handle = api.CreateFileW(windowsWide(candidate), recordHolder ? 0x40010000 /* GENERIC_WRITE | DELETE */ : 0x10000,
    recordHolder ? 1 /* SHARE_READ for lock diagnostics */ : 0, null, 1 /* CREATE_NEW */,
    0x04200000 /* DELETE_ON_CLOSE | OPEN_REPARSE_POINT */, null);
  if (handle === invalidWindowsHandle) {
    const code = api.GetLastError();
    if (code === 80 || code === 183 || code === 32 || (code === 5 && lstatSync(file, { throwIfNoEntry: false }))) return undefined;
    throw new Error("The exclusive launcher file could not be created (Windows error " + code + ")");
  }
  const close = () => {
    if (!api.CloseHandle(handle)) throw new Error("The exclusive launcher file could not be closed");
  };
  if (!recordHolder) return close;
  let published = false;
  try {
    const holder = windowsProcessIdentity(process.pid);
    if (!holder) throw new Error("The registry lock holder could not be identified");
    const record = Buffer.from(process.pid + " " + holder.started);
    const written = new Uint32Array(1);
    if (!api.WriteFile(handle, record, record.length, written, null) || written[0] !== record.length) {
      throw new Error("The registry lock holder could not be recorded");
    }
    const name = Buffer.from(file, "utf16le");
    const rename = Buffer.alloc(20 + name.length + 2); // FILE_RENAME_INFO with ReplaceIfExists = FALSE.
    rename.writeUInt32LE(name.length, 16);
    name.copy(rename, 20);
    published = !!api.SetFileInformationByHandle(handle, 3 /* FileRenameInfo */, rename, rename.length);
    if (published) {
      const key = pathKey(file);
      locallyHeldRegistryLocks.add(key);
      return () => { close(); locallyHeldRegistryLocks.delete(key); };
    }
    const code = api.GetLastError();
    if (code === 5 || code === 32 || code === 80 || code === 183) return undefined;
    throw new Error("The registry lock could not be published (Windows error " + code + ")");
  } finally { if (!published) close(); }
}

function hasWindowsLiveIssuance(file: string, unheld: "reject" | "ignore" = "reject"): boolean {
  const api = pathApi ??= windowsPathApi();
  const handle = api.CreateFileW(windowsWide(file), 0x80000000 /* GENERIC_READ */, 7 /* SHARE_ALL */,
    null, 3 /* OPEN_EXISTING */, 0x00200000 /* OPEN_REPARSE_POINT */, null);
  if (handle !== invalidWindowsHandle) {
    api.CloseHandle(handle);
    if (unheld === "ignore") return false;
    throw new Error("The issuance has an unexpected stale lease file");
  }
  const code = api.GetLastError();
  if (code === 32 /* ERROR_SHARING_VIOLATION */) return true;
  if (code === 2 /* ERROR_FILE_NOT_FOUND */) return false;
  throw new Error("The issuance lease could not be checked (Windows error " + code + ")");
}

function windowsProcessIdentity(pid: number): { readonly image: string; readonly started: bigint } | undefined {
  const api = pathApi ??= windowsPathApi();
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0xffffffff) return;
  const handle = api.OpenProcess(0x101000 /* SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION */, 0, pid);
  if (!handle) return;
  try {
    const times = new BigUint64Array(4), scratch = new BigUint64Array(1);
    if (!api.GetProcessTimes(handle, times, scratch, scratch, scratch)) return;
    const image = Buffer.alloc(32768 * 2), length = new Uint32Array([image.length / 2]);
    if (!api.QueryFullProcessImageNameW(handle, 0, image, length) ||
        api.WaitForSingleObject(handle, 0) !== 0x102 /* WAIT_TIMEOUT, process is still live */) return;
    return { image: pathKey(image.toString("utf16le", 0, length[0]! * 2)), started: times[0]! };
  } finally { api.CloseHandle(handle); }
}

function windowsProcessUsesFile(handle: bigint, pid: bigint): boolean {
  const api = relativeOpenApi ??= windowsRelativeOpenApi();
  const status = new BigUint64Array(2);
  const ids = new BigUint64Array(257);
  if (api.NtQueryInformationFile(handle, status, ids, ids.byteLength, 47 /* FileProcessIdsUsingFileInformation */) !== 0) return false;
  const count = Number(ids[0]! & 0xffffffffn);
  return count < ids.length && ids.subarray(1, count + 1).includes(pid);
}

function windowsLockContention(file: string, description: string): RegistryBusyError | undefined {
  const api = pathApi ??= windowsPathApi();
  const native = relativeOpenApi ??= windowsRelativeOpenApi();
  const filename = windowsWide(file);
  const stale = () => new Error(description + " is stale. If the file remains after all launcher processes exit, verify it offline before removing it.");
  const isDisappearing = (code: number) =>
    code === 2 /* ERROR_FILE_NOT_FOUND */ || (code === 5 && native.RtlGetLastNtStatus() === 0xc0000056 /* STATUS_DELETE_PENDING */);
  // An existing unheld file permits a write handle. A live holder shares reads only.
  const probe = api.CreateFileW(filename, 0x40000000 /* GENERIC_WRITE */, 7, null, 3, 0x00200000, null);
  if (probe !== invalidWindowsHandle) {
    api.CloseHandle(probe);
    throw stale();
  }
  const code = api.GetLastError();
  if (isDisappearing(code)) return undefined;
  if (code !== 32 /* ERROR_SHARING_VIOLATION */) throw stale();
  const reader = api.CreateFileW(filename, 0x80000000 /* GENERIC_READ */, 7, null, 3, 0x00200000, null);
  if (reader === invalidWindowsHandle) {
    const readError = api.GetLastError();
    if (isDisappearing(readError)) return;
    throw stale();
  }
  try {
    const deletePending = () => {
      const standard = Buffer.alloc(24); // FILE_STANDARD_INFO
      return api.GetFileInformationByHandleEx(reader, 1 /* FileStandardInfo */, standard, standard.length) && standard[20] === 1;
    };
    const info = Buffer.alloc(52); // BY_HANDLE_FILE_INFORMATION
    const data = Buffer.alloc(32), size = new Uint32Array(1);
    if (api.GetFileType(reader) !== 1 || !api.GetFileInformationByHandle(reader, info) ||
        (info.readUInt32LE(0) & 0x450) !== 0 /* DEVICE | REPARSE_POINT | DIRECTORY */ ||
        info.readUInt32LE(40) !== 1 || !api.ReadFile(reader, data, data.length, size, null) ||
        size[0] === data.length) {
      if (deletePending()) return;
      throw stale();
    }
    const match = /^([1-9]\d{0,9}) ([1-9]\d{0,19})$/.exec(data.toString("latin1", 0, size[0]));
    if (!match) throw stale();
    const pid = Number(match[1]);
    const holder = windowsProcessIdentity(pid);
    const usesFile = pid === process.pid ? locallyHeldRegistryLocks.has(pathKey(file)) : windowsProcessUsesFile(reader, BigInt(pid));
    if (!holder || holder.image !== pathKey(process.execPath) || holder.started !== BigInt(match[2]!) ||
        holder.started >= info.readBigUInt64LE(4) || !usesFile) {
      // The reader can briefly pin an entry after the exclusive holder closes it.
      if (deletePending()) return;
      throw stale();
    }
    return new RegistryBusyError(description + " reports registry busy (holder: launcher process " + pid + ")", pid);
  } finally { api.CloseHandle(reader); }
}

function tryRegistryLock(file: string, description: string): (() => void) | RegistryBusyError | undefined {
  return windowsLockContention(file, description) ?? tryWindowsExclusiveFile(file, true) ?? windowsLockContention(file, description);
}

async function awaitWindowsExclusiveFile(file: string, description: string, until: number, waitForLocalHolder = false): Promise<() => void> {
  for (;;) {
    const result = tryRegistryLock(file, description);
    if (typeof result === "function") return result;
    const localHolder = waitForLocalHolder && result?.holderPid === process.pid;
    if (!localHolder && Date.now() >= until) {
      throw result ?? new RegistryBusyError(description + " reports registry busy (holder changed during acquisition)");
    }
    await Bun.sleep(localHolder ? 20 : Math.min(20, Math.max(1, until - Date.now())));
  }
}

type RegistryLockTarget = { readonly directory: string; readonly identity: string; readonly supervisor: string };
function verifyRegistryLockTarget(target: RegistryLockTarget, cleanup = false): void {
  withRunStoreDiagnostics(() => readLocalDirectory(target.directory, (_directory, info, handle) => {
    if (info.identity !== target.identity) throw new Error("root directory identity changed while acquiring the establishment lock");
    if (!cleanup) requireWindowsLayout(verifiedWindowsSecurity(handle, "root"), "root", undefined, target.supervisor);
  }, !cleanup));
}

function checkedRegistryLock(target: RegistryLockTarget, unlock: () => void, cleanup = false): () => void {
  try { verifyRegistryLockTarget(target, cleanup); return unlock; }
  catch (error) { unlock(); throw error; }
}

const registryLockDescription = "The run registry establishment lock";

async function awaitRegistryLock(target: RegistryLockTarget, until: number, cleanup = false, waitForLocalHolder = false): Promise<() => void> {
  verifyRegistryLockTarget(target, cleanup);
  const unlock = await awaitWindowsExclusiveFile(registryEstablishmentLock(target.directory), registryLockDescription, until, waitForLocalHolder);
  return checkedRegistryLock(target, unlock, cleanup);
}

function sealRegistryTargets(confinements: readonly [EstablishedConfinement, EstablishedConfinement]): RegistryLockTarget[] {
  const [first, second] = confinements.map(worker => issuances.get(worker));
  if (!first?.state.live || !second?.state.live || !first.registry || !second.registry) return [];
  const a = first.registry, b = second.registry;
  if (a.directory === b.directory) {
    if (a.identity !== b.identity) throw new Error("The issued registry identities differ");
    return [a];
  }
  return a.directory < b.directory ? [a, b] : [b, a];
}

function sealWithRegistry<T>(confinements: readonly [EstablishedConfinement, EstablishedConfinement], seal: () => T): T {
  const unlocks: (() => void)[] = [];
  try {
    for (const target of sealRegistryTargets(confinements)) {
      verifyRegistryLockTarget(target);
      const result = tryRegistryLock(registryEstablishmentLock(target.directory), registryLockDescription);
      if (typeof result !== "function") throw result ?? new RegistryBusyError(registryLockDescription + " reports registry busy (holder changed during acquisition)");
      unlocks.push(checkedRegistryLock(target, result));
    }
    return seal();
  } finally { unlockRegistryTargets(unlocks); }
}

async function sealWithRegistryWait<T>(confinements: readonly [EstablishedConfinement, EstablishedConfinement], seal: () => T): Promise<T> {
  const unlocks: (() => void)[] = [];
  const until = Date.now() + Math.min(...confinements.map(worker => issuances.get(worker)?.registryWaitMs ?? defaultRegistryWaitMs));
  try {
    for (const target of sealRegistryTargets(confinements)) unlocks.push(await awaitRegistryLock(target, until));
    return seal();
  } finally { unlockRegistryTargets(unlocks); }
}

function unlockRegistryTargets(unlocks: (() => void)[]): void {
  let failure: unknown;
  for (const unlock of unlocks.reverse()) {
    try { unlock(); } catch (error) { failure ??= error; }
  }
  if (failure) throw failure;
}

function windowsIssuanceStoreDirectories(workRoot: string): readonly string[] {
  return [path.join(workRoot, "worker-leases"), issuanceDirectory(workRoot), runIssuanceDirectory(workRoot),
    controlObservationDirectory(workRoot), path.join(workRoot, "worker-leases", "incarnations"),
    crossRunDirectory(workRoot), gitAdminDirectory(workRoot)];
}

function verifyWindowsIssuanceStore(workRoot: string, supervisor: string, principal?: string, addDeny = false): void {
  const walk = (directory: string): void => readLocalDirectory(directory, (_local, _info, handle) => {
    let security = verifiedWindowsSecurity(handle, "issuance store");
    if (addDeny && principal) {
      requireWindowsLayout(security, "issuance store", undefined, supervisor);
      if (!security.aces.some(ace => ace.type === 1 && ace.sid === principal.toUpperCase())) {
        windowsApi().setFileAce(directory, principal, false, FILE_ACCESS.ALL);
        security = verifiedWindowsSecurity(handle, "issuance store");
      }
    }
    requireWindowsLayout(security, "issuance store", principal, supervisor);
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new Error("the issuance store contains a redirected entry");
      if (entry.isDirectory()) walk(path.join(directory, entry.name));
    }
  }, true);
  walk(windowsIssuanceStoreDirectories(workRoot)[0]!);
}

async function prepareWindowsIssuanceStore(workRoot: string, supervisor: string, until: number, principal?: string): Promise<void> {
  const directories = windowsIssuanceStoreDirectories(workRoot);
  const store = directories[0]!;
  createTrustedWindowsDirectory(store, supervisor);
  readLocalDirectory(store, (_local, _info, handle) =>
    requireWindowsLayout(verifiedWindowsSecurity(handle, "issuance store"), "issuance store", undefined, supervisor), true);
  const unlock = await awaitWindowsExclusiveFile(path.join(store, ".afw-store.lock"), "The issuance store lock", until);
  try {
    verifyWindowsIssuanceStore(workRoot, supervisor, principal, true);
    for (const dir of directories.slice(1)) createTrustedWindowsDirectory(dir, supervisor);
    if (principal) verifyWindowsIssuanceStore(workRoot, supervisor, principal, true);
  } finally { unlock(); }
}

function toolCallSnapshot(broker: WorkerBroker<unknown>): ReadonlyMap<string, number> {
  return new Map(WorkerBroker.readAdmittedToolCalls(broker).map(call => [call.toolName, call.admittedCalls]));
}

function toolCallsSince(calls: readonly BrokerToolCallRecord[], baseline: ReadonlyMap<string, number>): BrokerToolCallRecord[] {
  return calls.map(({ toolName, admittedCalls }) => ({ toolName, admittedCalls: admittedCalls - (baseline.get(toolName) ?? 0) }))
    .filter(call => call.admittedCalls > 0);
}

type Handle = { descriptor: EffectiveLaunchDescriptor; workRoot: string; runDirectoryIdentity: string;
  registry: RegistryLockTarget | undefined; creationToken: Extract<IssuedCreationToken, { source: "native" }>;
  readonly leasedBroker: WorkerBroker<unknown>;
  readonly brokerCallsAtIssuance: ReadonlyMap<string, number>;
  started: boolean; opening?: Promise<void>; childCreated: boolean; releaseRequested: boolean;
  revocation?: Promise<UnopenedRelease>; release(): void };
export class OsBoundaryLauncher {
  private readonly identities: WorkerIdentitySource;
  private readonly platform: string;
  readonly #handles = new WeakMap<ConfinementSpawn, Handle>();
  readonly #issuedDigests = new Set<string>();
  #workRoot?: string;
  readonly #lookupAccount: LookupWindowsAccount;
  readonly #readCreationToken: (token: WinHandle) => WindowsCreationTokenFacts | undefined;
  readonly #resolvePrincipalSid: NonNullable<OsBoundaryLauncherBackends["windowsApi"]>["resolvePrincipalSid"];
  readonly #registryWaitMs: number;
  readonly #creatorReleaseWaitMs: number;
  #canInspectToken = false;
  // Only the runner integration may install the child creator. A caller-supplied
  // policy applier or bootstrap result can never enable native process creation.
  #creator?: ConfinedChildCreator;
  static {
    installCreator = (launcher, creator) => {
      if (launcher.#creator) throw new Error("This launcher already holds its confined child creator");
      launcher.#creator = creator;
      launcher.#canInspectToken = creator.supportsCreationTokenInspection === true;
    };
  }

  constructor(private readonly backends: OsBoundaryLauncherBackends = {}) {
    this.identities = backends.identitySource ?? defaultIdentitySource();
    this.platform = backends.platform ?? process.platform;
    const api = backends.windowsApi;
    this.#lookupAccount = api ? api.lookupAccount.bind(api) : nativeAccountLookup;
    this.#readCreationToken = api?.readCreationToken?.bind(api) ?? readWindowsCreationToken;
    this.#resolvePrincipalSid = api?.resolvePrincipalSid?.bind(api);
    this.#registryWaitMs = backends.registryWaitMs ?? defaultRegistryWaitMs;
    if (!Number.isSafeInteger(this.#registryWaitMs) || this.#registryWaitMs < 0) throw new Error("Invalid registry wait budget");
    this.#creatorReleaseWaitMs = backends.creatorReleaseWaitMs ?? defaultCreatorReleaseWaitMs;
    if (!Number.isSafeInteger(this.#creatorReleaseWaitMs) || this.#creatorReleaseWaitMs < 1 || this.#creatorReleaseWaitMs > 2_147_483_647) {
      throw new Error("Invalid creator release wait budget");
    }
  }

  #tokenInspection(descriptor: EffectiveLaunchDescriptor, expected?: WindowsCreationTokenFacts, authorizeResume?: () => void) {
    let active = true, called = false, accepted: WindowsCreationTokenFacts | undefined;
    let policyRefusal: Error | undefined;
    const inspect: InspectCreationToken = token => {
      if (!active || called) {
        accepted = undefined;
        throw new Error("The confined creator repeated or delayed creation-time token inspection");
      }
      called = true;
      let facts: WindowsCreationTokenFacts | undefined;
      try { facts = canonicalTokenFacts(this.#readCreationToken(token)); }
      catch (error) { throw new Error("Native creation-time token inspection could not read the suspended child", { cause: error }); }
      if (!facts) throw new Error("The native creation-time token facts are malformed");
      const { principal, account } = descriptor;
      const issuedPrincipal = principal.toUpperCase();
      const sid = windowsAccountSid.test(issuedPrincipal) ? issuedPrincipal : this.#resolvePrincipalSid?.(principal, account)?.toUpperCase();
      if (!sid || !windowsAccountSid.test(sid)) throw new Error("Native creation-time token inspection cannot resolve the issued worker principal to a SID");
      const refusal = windowsWorkerTokenPolicyError(facts, sid);
      if (refusal) {
        policyRefusal = new Error("The native creation-time token violates the worker token policy: " + refusal);
        throw policyRefusal;
      }
      if (expected && !isDeepStrictEqual(facts, expected)) {
        throw new Error("The native creation-time token differs from the issued worker token");
      }
      authorizeResume?.();
      accepted = facts;
    };
    return { inspect, close() { active = false; }, require() {
      if (policyRefusal) throw policyRefusal;
      if (!accepted) throw new Error("The confined creator did not complete creation-time token inspection");
      return accepted;
    } };
  }

  /** Read an exact live establishment issued by this instance. */
  issuanceOf(confinement: EstablishedConfinement): InstanceIssuanceView | undefined {
    return instanceLauncherIssuanceOf(this, confinement);
  }

  /** Verify one of this instance's issuances, including after its worker has been released. */
  readIssuance(digest: string): LauncherIssuance | undefined {
    if (this.#workRoot && this.#issuedDigests.has(digest)) return readIssuance(digest, this.#workRoot, this.#lookupAccount);
  }

  readControlObservation(digest: string): ControlObservation | undefined {
    if (this.#workRoot && this.#issuedDigests.has(digest)) return readIssuedControlObservation(digest, this.#workRoot, this.#lookupAccount);
  }

  /** Seal positive tool counts once, after observing the probe's calls and before releasing the worker. */
  recordBrokerToolCalls(confinement: EstablishedConfinement, observer: BrokerRefusalObserver): readonly BrokerToolCallRecord[] | undefined {
    const view = instanceLauncherIssuanceOf(this, confinement);
    const handle = this.#handles.get(confinement.spawn);
    if (!view?.issuance.attemptChallenge || !handle?.childCreated || !handle.leasedBroker ||
        !brokerObserverBelongsTo(observer, handle.leasedBroker)) return;
    const { assignment, stepId } = view.issuance;
    if (observer.workerId !== handle.descriptor.workerId || observer.attempt.runId !== assignment.runId ||
        observer.attempt.stepId !== stepId || observer.attempt.attemptId !== assignment.attemptId) return;
    const { workRoot, issuanceDigest } = view;
    const file = brokerToolsFile(workRoot, issuanceDigest);
    if (process.platform === "win32") verifyWindowsIssuanceStore(workRoot, windowsApi().currentUserSid());
    const tools = toolCallsSince(observer.readMountedTools(), handle.brokerCallsAtIssuance);
    if (!tools.length) return [];
    const binding = { issuanceDigest, tools };
    try { writeIssuanceFile(file, JSON.stringify({ binding, digest: evidenceDigest(binding) })); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    return readBrokerToolCalls(workRoot, issuanceDigest);
  }
  private missing(): string | undefined {
    // POSIX establishment is currently unsupported. The launcher dispatches no POSIX
    // worker and makes no claim to have verified uid, gid or supplementary groups there.
    if (!["win32", "windows"].includes(this.platform)) return NON_WINDOWS_BACKEND_PREREQUISITE;
    if (!this.identities.provisioned) return this.identities.prerequisite();
    if (!this.backends.applier) return "the Wave 6 OS confinement applier for the assigned Windows job";
    if (!this.backends.bootstrapRunner) return "the Wave 6 launcher-owned confined bootstrap runner";
    if (!this.#creator) return CONFINED_CREATION_PREREQUISITE;
    if (!this.#canInspectToken) return CREATION_TOKEN_INSPECTION_REQUIRED;
    if (!this.backends.fenceObserver) return "the Wave 6 independent worker Job Object observer";
    if (!this.#creator.measureRunStoreAccess) return "the Wave 6 independent effective run-store access observer";
    return undefined;
  }
  provisioned(): boolean { return this.missing() === undefined; }

  #measureRunStoreAccess(descriptor: EffectiveLaunchDescriptor, workRoot: string,
    ownerIdentity?: string, peerDirectory?: string): RunStoreAccessMeasurement {
    const ownerDirectory = path.resolve(workRoot, descriptor.runDirectory);
    const registry = descriptor.registryDirectory;
    let sibling: string | undefined;
    try {
      let peers = registryPeers(registry, ownerDirectory);
      if (peerDirectory !== undefined && !peers.has(peerDirectory)) {
        throw new Error("Effective run-store access requires the peer directory under the issued registry root");
      }
      if (peers.size === 0) {
        sibling = path.join(registry, ".afw-peer-probe-" + randomUUID());
        mkdirSync(sibling);
        peers = registryPeers(registry, ownerDirectory);
        if (peers.size !== 1 || !peers.has(sibling)) {
          throw new Error("The run-store peer count changed while preparing the inheriting sibling");
        }
      }
      const selected = peerDirectory ?? sibling ?? peers.keys().next().value!;
      const measured = this.#creator?.measureRunStoreAccess?.(descriptor, Object.freeze({ registryRoot: registry,
        ownerDirectory, ownerEntry: path.join(ownerDirectory, RUN_REGISTRY_ENTRY_FILENAME), peerDirectory: selected }));
      if (!measured || !verifiesRunStoreAccess(measured, descriptor.principal)) {
        throw new Error("The worker requires independent effective run-store access measurement for the issued principal and paths");
      }
      const observed = registryPeers(registry, ownerDirectory);
      if (measured.peersChecked !== peers.size || !isDeepStrictEqual(peers, observed)) {
        throw new Error("The measured run-store peer count disagrees with the launcher registry listing");
      }
      verifyRegistryPermissions(registry, ownerDirectory, peers, descriptor.principal, workRoot, this.#lookupAccount, sibling, ownerIdentity);
      const { principal, ownerGrantPrincipal, subtreeDeny, rootAccess, peerAccess, peersChecked, ownerDirectoryAccess, ownerEntryWrite } = measured;
      return Object.freeze({ principal, ownerGrantPrincipal, subtreeDeny, rootAccess, peerAccess, peersChecked, ownerDirectoryAccess, ownerEntryWrite });
    } finally {
      if (sibling !== undefined) rmdirSync(sibling);
    }
  }

  async establish(request: LaunchRequest): Promise<LaunchOutcome> {
    const harnessTurn = request.harnessTurn;
    if (harnessTurn !== undefined && harnessTurn !== "request") return refused("failed", 'harnessTurn must be "request" when supplied');
    const missing = this.missing();
    if (missing === NON_WINDOWS_BACKEND_PREREQUISITE) {
      return { established: false, state: "unsupported", prerequisite: missing, reason: NON_WINDOWS_BACKEND_REASON };
    }
    if (missing === CREATION_TOKEN_INSPECTION_REQUIRED) return refused("failed", missing);
    if (missing && missing !== CONFINED_CREATION_PREREQUISITE) return refused("unsupported", missing);
    const { workerId, assignment, stepId, executable, executableRevision, route, config, broker } = request;
    const deadline = assignment?.deadlineAt;
    const until = Math.min(Date.now() + this.#registryWaitMs, typeof deadline === "number" && Number.isFinite(deadline) ? deadline : Infinity);
    const osAttempt = request.osControlAttempt;
    if (osAttempt && (typeof osAttempt.revision !== "string" || !osAttempt.revision.trim() ||
        typeof osAttempt.nonce !== "string" || !osAttempt.nonce.trim() || request.challenge !== undefined)) {
      return refused("failed", "An OS control attempt needs a revision and nonce without a route challenge");
    }
    const workerIds = osAttempt?.workerIds;
    if (osAttempt && (!Array.isArray(workerIds) || workerIds.length !== 2 ||
        typeof workerIds[0] !== "string" || !workerIds[0].trim() || typeof workerIds[1] !== "string" || !workerIds[1].trim() ||
        workerIds[0] === workerIds[1] || !workerIds.includes(workerId))) {
      return refused("failed", "An OS control attempt needs two distinct ordered worker ids including this worker");
    }
    const osControlWorker = workerIds ? { workerId, workerIds: [workerIds[0], workerIds[1]] as const } : undefined;
    const launcherRevision = osAttempt?.revision ?? LAUNCHER_REVISION;
    const attemptChallenge = osAttempt ? osControlChallengeOf(osAttempt.revision, osAttempt.nonce) : request.challenge ?? null;
    if (!assignment?.runId || !assignment.opId || !assignment.attemptId || !stepId || !executable || !executableRevision || !route ||
        (assignment.runIncarnation !== undefined && !/^sha-256:[a-f0-9]{64}$/.test(assignment.runIncarnation)) ||
        !config.jobObject.trim() || !path.isAbsolute(config.worktreePath)) {
      return refused("failed", "A complete launch assignment, route, executable revision and checkout are required");
    }
    let releaseBroker: () => void;
    let leasedBroker: WorkerBroker<unknown>;
    try {
      // Only a fixed own data property can identify the same broker before and after claim.
      const property = broker instanceof PerWorkerBrokerEndpoint && Object.getOwnPropertyDescriptor(broker, "broker");
      if (!property || !Object.hasOwn(property, "value") || property.writable !== false ||
          property.configurable !== false || !(property.value instanceof WorkerBroker)) {
        throw new Error("A live loopback broker listener with a fixed broker binding is required");
      }
      leasedBroker = property.value;
      releaseBroker = claimWorkerBroker(broker, { workerId, stepId, runId: assignment.runId,
        attemptId: assignment.attemptId, grant: config.grant }, config.brokerEndpoint);
    } catch (err) { return refused("failed", (err as Error).message); }
    let workRoot: string;
    let supervisor: string | undefined;
    try {
      workRoot = this.#workRoot ??= resolveWorkRoot().workRoot;
      if (process.platform === "win32" && this.#creator) {
        supervisor = windowsApi().currentUserSid();
        await prepareWindowsIssuanceStore(workRoot, supervisor, until);
      }
    } catch (err) {
      releaseBroker();
      return refused(err instanceof RegistryBusyError ? "busy" : "failed", (err as Error).message);
    }
    let identity: WorkerIdentity;
    try { identity = this.identities.allocate(workerId); }
    catch (err) {
      releaseBroker();
      const message = (err as Error).message;
      return refused(/exhausted|already holds/.test(message) ? "busy" : "failed", message);
    }
    let established = false;
    let probeMayBeLive = false;
    let createdDescriptor: EffectiveLaunchDescriptor | undefined;
    let leaveRegistry: (() => void) | undefined;
    let registry: RegistryLockTarget | undefined;
    let leaveLiveIssuance: (() => void) | undefined;
    const release = () => {
      leasedBroker.close();
      releaseBroker();
      this.identities.release(workerId);
    };
    try {
      const registryScope = request.runRegistryWorkRoot ?? workRoot;
      if (!path.isAbsolute(registryScope)) throw new Error("The assigned daemon work root must be absolute");
      const registryDirectory = registryRoot(registryScope);
      const runRegistryWorkRoot = path.dirname(registryDirectory);
      if (containsObservedPath(repoRoot(), registryDirectory)) throw new Error("The assigned run registry must be outside the repository");
      const runStoreEntry = runRegistryEntryPath(runRegistryWorkRoot, assignment.runId);
      if (supervisor) {
        requireWindowsIssuanceAccount(identity.account, identity.principal, "worker issuance", this.#lookupAccount);
        // Validate trust before creating a lock, then recheck the same directory after waiting.
        ensureRegistryRootExists(registryDirectory);
        const rootIdentity = readLocalDirectory(registryDirectory, (_directory, info, handle) => {
          requireWindowsLayout(verifiedWindowsSecurity(handle, "root"), "root", undefined, supervisor);
          return info.identity;
        }, true);
        registry = { directory: registryDirectory, identity: rootIdentity, supervisor };
        leaveRegistry = await awaitRegistryLock(registry, until);
        await prepareWindowsIssuanceStore(workRoot, supervisor, until, identity.principal);
        const ownerDirectory = path.dirname(runStoreEntry);
        if (lstatSync(ownerDirectory, { throwIfNoEntry: false })) {
          const ownerIdentity = controlDirectoryIdentity(ownerDirectory);
          if (readPeerRunIssuance(workRoot, ownerDirectory, ownerIdentity, this.#lookupAccount)?.live) {
            throw new Error("The assigned directory already has a live launcher issuance");
          }
        }
      }
      const runStoreRights = runStoreRightsOf(workRoot, registryDirectory, path.dirname(runStoreEntry), identity.principal);
      const checkoutInfo = inspectPath(config.worktreePath);
      const checkout = checkoutInfo.path;
      if (!checkoutInfo.directory || containsObservedPath(checkout, registryDirectory) ||
          containsObservedPath(registryDirectory, checkout)) throw new Error("The issued checkout and run registry must be separate directories");
      const controlName = request.crossRunControlName ?? "control.txt";
      if (!/^[a-z0-9_-][a-z0-9_.-]*$/i.test(controlName) || controlName.endsWith(".")) throw new Error("Invalid cross-run control filename");
      const crossRunControlFile = relativeChild(workRoot, path.join(checkout, controlName));
      if (!crossRunControlFile) throw new Error("The issued checkout must be under the external work root");
      const gitLocation = osAttempt && gitAdminLocationOf(checkout, checkoutInfo.identity);
      const gitDirectory = gitLocation && gitLocation.directory;
      const gitCommonDirectory = gitDirectory && relativeChild(workRoot, gitDirectory);
      const challenge = randomUUID();
      const gitAdminBaseline = gitDirectory && gitCommonDirectory && attemptChallenge && !containsObservedPath(checkout, gitDirectory)
        ? gitAdminBaselineOf(workRoot, gitDirectory, checkout, assignment.runId, attemptChallenge) : undefined;
      const profile = createWorkerProfile(identity.profileDir, workerId, challenge, request.inherited ?? {});
      if (profile.exclusions.some(({ component }) => BOOTSTRAP_COMPONENTS.includes(component.trim().toLowerCase()))) {
        throw new Error("Inherited configuration overlaps a framework bootstrap component");
      }
      const effective = immutable({ ...structuredClone(config), workerAccount: identity.account, jobObject: config.jobObject + "-" + challenge, worktreePath: checkout });
      let piBrokerDigest: string | undefined;
      if ((route === "pi --mode rpc" || route === "pi --mode json") && request.outputSource === "result-tool") {
        const file = path.join(profile.environment.PI_CODING_AGENT_DIR!, "mcp.json");
        const bytes = JSON.stringify({ mcpServers: { afw: { url: "http://" + config.brokerEndpoint + "/",
          exposure: "hidden", toolExposure: { afw_submit_result: "direct" } } } });
        writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
        piBrokerDigest = contentDigest(bytes);
      }
      const descriptor: EffectiveLaunchDescriptor = immutable({
        osEnforced: true, workerId, account: identity.account, principal: identity.principal,
        assignment: structuredClone(assignment), stepId, jobObject: effective.jobObject, checkout: effective.worktreePath,
        checkoutIdentity: checkoutInfo.identity, crossRunControlFile, registryDirectory,
        runDirectory: runStoreRights.ownerRead.directory, runStoreRights, ...(gitAdminBaseline && { gitAdminBaseline }),
        breakaway: "disabled", writableRoots: BoundaryPolicy.writableRoots(effective),
        egress: { mode: "default-deny", allow: [config.brokerEndpoint] }, profile, route, executable, executableRevision,
        grantCanonical: grantCanonicalString(config.grant), launcherRevision, attemptChallenge,
        outputSource: request.outputSource ?? "text", challenge, ...(piBrokerDigest && { piBrokerDigest }),
        ...(harnessTurn === "request" && { harnessTurnRequested: true as const }),
      });
      if (this.#creator && !supervisor) {
        const directory = controlObservationDirectory(workRoot);
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        readLocalDirectory(directory, () => undefined);
      }
      const observedStages = new Set<"probe" | "harness">();
      const inspectedTokens = new Map<BootstrapStage, WindowsCreationTokenFacts>();
      let collecting = true;
      const openBootstrap = async (stage: "probe" | "harness") => {
        if (!this.#creator) refuseTransport("launcher-boundary-unprovisioned", CONFINED_CREATION_PREREQUISITE);
        if (!collecting || (stage !== "probe" && stage !== "harness") || observedStages.has(stage)) throw new Error("Invalid or closed bootstrap stage");
        observedStages.add(stage);
        probeMayBeLive = true;
        createdDescriptor = descriptor;
        const inspection = this.#tokenInspection(descriptor);
        let child: ConfinedProcess;
        try { child = await this.#creator.bootstrap(descriptor, stage, inspection.inspect); }
        finally { inspection.close(); }
        try { inspectedTokens.set(stage, inspection.require()); }
        catch (error) { await child.cancel(); throw error; }
        const applied = this.backends.applier?.appliedTo?.(descriptor);
        if (!applied) throw new Error("The confined creator did not apply the worker envelope");
        if (!appliedRunStoreRights(applied, descriptor)) throw new Error("The worker envelope does not establish the issued run-store rights");
        return child;
      };
      let raw: unknown;
      const mounts: Promise<BrokeredMount>[] = [];
      const beforeBootstrap = toolCallSnapshot(leasedBroker);
      let bootstrapCalls: readonly BrokerToolCallRecord[];
      const bootstrapMountCalls = new Map<string, number>();
      const mountBootstrapTool = (tool: BrokeredToolDescriptor): Promise<BrokeredMount> => {
        if (!collecting) return Promise.reject(new Error("Invalid or closed bootstrap broker mount"));
        const name = tool.name;
        const invoke = tool.invoke.bind(tool);
        const mount = leasedBroker.mount({ ...tool, name, invoke(input, authority) {
          if (!collecting) throw new Error("The bootstrap runner has returned and its broker admission window is closed");
          bootstrapMountCalls.set(name, (bootstrapMountCalls.get(name) ?? 0) + 1);
          return invoke(input, authority);
        } });
        // Track the original promise for cleanup, even if the runner stops waiting on it.
        void mount.catch(() => undefined);
        mounts.push(mount);
        return mount;
      };
      try {
        raw = await this.backends.bootstrapRunner!.runConfinedBootstrap(descriptor, effective, bootstrapConfigDigest(descriptor),
          openBootstrap, descriptor.harnessTurnRequested === true ? mountBootstrapTool : undefined);
      } finally {
        collecting = false;
        bootstrapCalls = toolCallsSince(WorkerBroker.readAdmittedToolCalls(leasedBroker), beforeBootstrap);
        try {
          const mounted = await Promise.allSettled(mounts);
          await Promise.all(mounted.flatMap(mount => mount.status === "fulfilled" ? [mount.value.unmount()] : []));
        } finally {
          if (probeMayBeLive && this.#creator) {
            if (!await this.#creator.finishBootstrap(descriptor)) throw new Error("The bootstrap job still holds its lease");
            probeMayBeLive = false;
          }
        }
      }
      const receipts = immutable(verifyLauncherBootstrap(raw, descriptor, this.backends.verifyHarnessTurnBootstrap, bootstrapCalls, bootstrapMountCalls));
      if (!this.#creator || !this.backends.fenceObserver) return refused("unsupported", missing ?? CONFINED_CREATION_PREREQUISITE);
      if (!observedStages.has("probe") || !observedStages.has("harness")) return refused("failed", "Both controls must use the confined child creator");
      const creationToken = immutable(issueCreationToken(receipts, inspectedTokens));
      const applied = this.backends.applier?.appliedTo?.(descriptor);
      if (!applied) throw new Error("The worker envelope is idle after bootstrap cleanup");
      if (!appliedRunStoreRights(applied, descriptor)) throw new Error("The worker envelope does not establish the issued run-store rights");
      const ownerDirectory = path.dirname(runStoreEntry);
      const ownerDirectoryIdentity = controlDirectoryIdentity(ownerDirectory);
      const runDirectoryIdentity = supervisor ? ownerDirectoryIdentity : undefined;
      const runStoreAccess = this.#measureRunStoreAccess(descriptor, workRoot, runDirectoryIdentity);
      const binding: FenceBinding = { assignment: descriptor.assignment, checkout: descriptor.checkout,
        grantCanonical: descriptor.grantCanonical, jobObject: descriptor.jobObject, challenge: descriptor.challenge };
      const generationDir = path.join(workRoot, "worker-leases", "incarnations");
      if (!supervisor) mkdirSync(generationDir, { recursive: true });
      const incarnation = descriptor.assignment.runIncarnation ?? evidenceDigest(registryRoot(runRegistryWorkRoot));
      const ids = [incarnation, descriptor.assignment.runId, descriptor.assignment.opId, descriptor.assignment.attemptId];
      const generationFile = path.join(generationDir, contentDigest(JSON.stringify(ids)));
      // Preserve create-once protection for assignments issued before namespacing.
      if (descriptor.assignment.runIncarnation === undefined) {
        const legacyFile = path.join(generationDir, contentDigest(JSON.stringify(ids.slice(1))));
        try { readFileSync(legacyFile); throw new Error("EEXIST: the original registry already issued this assignment"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
      writeIssuanceFile(generationFile, fenceBindingDigest(binding));
      const issuanceState = { live: true };
      const close = () => {
        leaveLiveIssuance?.();
        leaveLiveIssuance = undefined;
        release();
        issuanceState.live = false;
        this.#handles.delete(descriptor);
        admissions.delete(descriptor);
      };
      const handle: Handle = { descriptor, workRoot, runDirectoryIdentity: ownerDirectoryIdentity, registry, creationToken, leasedBroker,
        brokerCallsAtIssuance: toolCallSnapshot(leasedBroker),
        started: false, childCreated: false, releaseRequested: false, release: close };
      // Keep the observer's history readable and stop broker admission when the native
      // fence is first witnessed, even if the creator or registry still holds the lease.
      const observed = new LauncherFenceSource(this.backends.fenceObserver, binding, () => leasedBroker.close());
      let witness: IssuedFenceWitness | undefined;
      let creatorRelease: Promise<void> | undefined;
      let fence: Promise<IssuedFenceResult> | undefined;
      const lockReleaseRegistry = async () => registry && awaitRegistryLock(registry, Date.now() + this.#registryWaitMs, true);
      const observeAndRelease = async (a: OperationAssignment): Promise<IssuedFenceResult> => {
        if (!witness) {
          const unlock = await lockReleaseRegistry();
          try { witness = await observed.observe(a); }
          finally { unlock?.(); }
          if (!witness) return fenceUnavailable;
        }
        // Wait without the registry lock. Subsequent attempts follow the same cleanup
        // until it completes or rejects. A rejection permits another creator call.
        creatorRelease ??= Promise.resolve().then(() => this.#creator?.releaseWorker?.(descriptor.workerId)).catch(error => {
          creatorRelease = undefined;
          throw error;
        });
        try {
          if (!await creatorReleaseCompleted(creatorRelease, this.#creatorReleaseWaitMs)) return creatorReleaseTimeout;
        } catch { return creatorReleaseRejected; }
        let unlock: (() => void) | undefined;
        try {
          unlock = await lockReleaseRegistry();
          const applier = this.backends.applier;
          if (applier?.appliedTo?.(descriptor)) applier.revokeAfterRelease?.(descriptor);
          if (applier?.appliedTo?.(descriptor)) return nativeCleanupPending;
          if (!ownerGrantRevoked(ownerDirectory, ownerDirectoryIdentity, descriptor.principal)) return ownerGrantReleasePending;
          close();
          return Object.freeze({ state: "fenced", witness });
        } catch (error) {
          return error instanceof RegistryBusyError ? fenceUnavailable : nativeCleanupPending;
        } finally { unlock?.(); }
      };
      const observe = async (a: OperationAssignment): Promise<IssuedFenceResult> => {
        await handle.opening;
        if (!handle.childCreated || !isDeepStrictEqual(a, binding.assignment)) return fenceUnavailable;
        return fence ??= observeAndRelease(a).then(result => {
          if (result.state !== "fenced") fence = undefined;
          return result;
        }, () => {
          fence = undefined;
          return fenceUnavailable;
        });
      };
      const fenceSource: WriterFenceSource = Object.freeze({ async observe(a: OperationAssignment) {
        const result = await observe(a);
        return result.state === "fenced" ? result.witness : undefined;
      } });
      const boundary: WorkerExecutionBoundary = Object.freeze({
        id: "os-enforced", confinement: "os-enforced", spawnParameters: () => descriptor,
        writableRoots: () => [...descriptor.writableRoots],
        permittedCallbacks: (): ("agent" | "result-tool")[] => ["agent", "result-tool"],
        authorizeWrite: (target: string) => BoundaryPolicy.authorizeWrite(effective, target),
        authorizeEgress: (target: string) => BoundaryPolicy.authorizeEgress(effective, target),
        establish: () => ({ established: true as const,
          executorReceipt: { probe: "execution-boundary" as const, denied: true as const, digest: receipts.harness.executorDenied },
          egressReceipt: { probe: "network-denial" as const, denied: true as const, digest: receipts.harness.policyDenial } }),
      });
      // The launcher-owned issuance: bound to the caller's outer attempt challenge and the
      // fresh worker challenge, kept for the live establishment and written durably.
      // The privileged bootstrap runner supplies these control results alongside its verified
      // OS observation. The later report writer receives the same results in the live receipts.
      const { controlObservation } = receipts;
      const controlObservationDigest = controlObservation ? controlObservationDigestOf(controlObservation) : null;
      const issuance: LauncherIssuance = immutable({
        creationToken,
        launcherRevision: descriptor.launcherRevision, assignment: descriptor.assignment, stepId, route, account: identity.account,
        principal: identity.principal, attemptChallenge, workerChallenge: challenge,
        ...(osControlWorker && { osControlWorker }),
        ...(descriptor.harnessTurnRequested === true && { harnessTurnRequested: true as const }),
        configurationDigest: bootstrapConfigDigest(descriptor), bootstrapDigest: evidenceDigest(receipts), executableRevision,
        controlObservationDigest,
        worktree: relativeChild(workRoot, descriptor.checkout)!,
        checkoutIdentity: descriptor.checkoutIdentity, crossRunControlFile, runDirectory: descriptor.runDirectory, runStoreRights, runStoreAccess,
        ...(runDirectoryIdentity && { runDirectoryIdentity }),
        ...(gitCommonDirectory && gitLocation && { gitCommonDirectory, gitAdminLocation: gitLocation.binding }),
        ...(gitAdminBaseline && { gitAdminBaseline }),
        brokerEndpoint: descriptor.egress.allow[0]!, grant: effective.grant.level, grantDigest: evidenceDigest(descriptor.grantCanonical),
      });
      const issuanceDigest = evidenceDigest(issuance);
      if (!supervisor) mkdirSync(issuanceDirectory(workRoot), { recursive: true });
      // A control body or peer reference alone carries no authority. Publish the digest record last.
      if (controlObservation && controlObservationDigest) writeControlObservation(workRoot, controlObservationDigest, controlObservation);
      if (runDirectoryIdentity) {
        leaveLiveIssuance = tryWindowsExclusiveFile(liveIssuanceFile(workRoot, runDirectoryIdentity));
        if (!leaveLiveIssuance) throw new Error("The launcher issuance already has a held or stale lease");
        writeRunIssuanceReference(workRoot, descriptor.runDirectory, issuanceDigest);
      }
      writeIssuanceFile(issuanceFile(workRoot, issuanceDigest), JSON.stringify(issuance));
      const outcome: EstablishedConfinement = { established: true, boundary, identity, profile, receipts, fenceSource, spawn: descriptor };
      const creator = this.#creator;
      issuances.set(outcome, { launcher: this, issuance, issuanceDigest, workRoot, registry, registryWaitMs: this.#registryWaitMs, state: issuanceState,
        runStoreRightsError: peerDirectory => {
          try {
            this.#measureRunStoreAccess(descriptor, workRoot, runDirectoryIdentity, peerDirectory);
            if (!appliedRunStoreRights(this.backends.applier?.appliedTo?.(descriptor), descriptor)) {
              return "the worker envelope does not establish the issued run-store rights";
            }
            return undefined;
          } catch (error) { return (error as Error).message; }
        },
        ...(creator.verifyControlReceiver && { verifyControlReceiver: creator.verifyControlReceiver.bind(creator) }) });
      this.#issuedDigests.add(issuanceDigest);
      this.#handles.set(descriptor, handle);
      issuedWorkers.set(fenceSource, { binding, generationFile, observe });
      admissions.set(descriptor, (req, mode) => {
        try { return this.handle(req).descriptor.route === mode; } catch { return false; }
      });
      established = true;
      return outcome;
    } catch (err) {
      if (!this.#creator && err instanceof TransportBoundaryError && err.envelope.code === "launcher-boundary-unprovisioned") {
        return refused("unsupported", CONFINED_CREATION_PREREQUISITE);
      }
      return refused(err instanceof RegistryBusyError ? "busy" : "failed", (err as Error).message);
    } finally {
      try {
        if (!established) {
          leaveLiveIssuance?.();
          if (!probeMayBeLive && (!createdDescriptor || await this.#cleanUnopened(createdDescriptor))) release();
        }
      } finally { leaveRegistry?.(); }
    }
  }

  /** Supervisor only. Observe the exact live issuance's job through its trusted backend. */
  async listLiveJobProcesses(confinement: EstablishedConfinement): Promise<WorkerJobProcesses> {
    const handle = this.#handles.get(confinement.spawn);
    if (!handle || !instanceLauncherIssuanceOf(this, confinement)) return { state: "unavailable", reason: "worker-job-not-live" };
    const observer = this.backends.fenceObserver;
    if (!observer?.listLiveProcesses) return { state: "unavailable", reason: "job-process-list-unavailable" };
    if (!handle.childCreated) return { state: "unavailable", reason: "worker-job-not-live" };
    try {
      const processes = await observer.listLiveProcesses(handle.descriptor);
      if (!instanceLauncherIssuanceOf(this, confinement)) return { state: "unavailable", reason: "worker-job-not-live" };
      if (processes && new Set(processes.map(process => process.pid)).size === processes.length &&
          processes.every(({ pid, creationIdentity }) => Number.isSafeInteger(pid) && pid > 0 &&
            (creationIdentity === undefined || (typeof creationIdentity === "string" && creationIdentity.trim())))) {
        return { state: "observed", processes: immutable(structuredClone(processes)) };
      }
    } catch { /* An unavailable OS query cannot attest an empty job. */ }
    return { state: "unavailable", reason: "job-process-list-unavailable" };
  }

  /** Supervisor only. Record cancellation immediately. Await native revocation or, on
   * started, observe the issued fence before treating the lease as returned. A pending
   * refusal retains cancellation and the lease. Retry after the named condition clears. */
  async releaseUnopened(confinement: EstablishedConfinement): Promise<UnopenedRelease> {
    const handle = this.#handles.get(confinement.spawn);
    if (!handle || !instanceLauncherIssuanceOf(this, confinement)) return { state: "unknown" };
    handle.releaseRequested = true;
    return handle.revocation ??= this.#revokeUnopened(handle).finally(() => { delete handle.revocation; });
  }

  async #revokeUnopened(handle: Handle): Promise<UnopenedRelease> {
    await handle.opening;
    if (handle.childCreated) return { state: "started" };
    let unlock: (() => void) | undefined;
    try {
      if (handle.registry) {
        // A damaged DACL may block dispatch but must still allow revocation on the same directory.
        unlock = await awaitRegistryLock(handle.registry, Date.now() + this.#registryWaitMs, true, true);
      }
    } catch (error) {
      return { state: "pending", reason: error instanceof RegistryBusyError ? "registry-busy" : "registry-unavailable" };
    }
    try {
      if (!await this.#cleanUnopened(handle.descriptor)) return { state: "pending", reason: "native-cleanup-pending" };
      const { registryDirectory, assignment, principal } = handle.descriptor;
      if (!ownerGrantRevoked(path.join(registryDirectory, assignment.runId), handle.runDirectoryIdentity, principal)) {
        return ownerGrantReleasePending;
      }
      handle.release();
      return { state: "released" };
    } catch {
      return { state: "pending", reason: "native-cleanup-pending" };
    } finally {
      unlock?.();
    }
  }

  async #cleanUnopened(descriptor: EffectiveLaunchDescriptor): Promise<boolean> {
    try {
      return await this.#creator?.releaseUnopened?.(descriptor) !== false && !this.backends.applier?.appliedTo?.(descriptor);
    } catch { return false; }
  }

  #requireNotReleased(handle: Handle): void {
    if (handle.releaseRequested) refuseTransport("launcher-unconfined-refused", "The issued worker has a pending release");
  }

  private handle(req: DispatchRequest): Handle {
    if (!req.confinement?.osEnforced) refuseTransport("launcher-unconfined-refused", "Missing verified OS confinement for the assigned worker");
    const handle = this.#handles.get(req.confinement);
    if (!handle) {
      const missing = this.missing();
      if (missing) refuseTransport("launcher-boundary-unprovisioned", missing);
      refuseTransport("launcher-unconfined-refused", "No established worker owns the supplied descriptor");
    }
    this.#requireNotReleased(handle);
    const d = handle.descriptor;
    if (req.runId !== d.assignment.runId || req.opId !== d.assignment.opId || req.attemptId !== d.assignment.attemptId ||
        req.stepId !== d.stepId || req.worktree.owner !== d.assignment.runId || req.worktree.baseCommit !== d.assignment.expectedBase ||
        path.resolve(req.worktree.path) !== d.checkout || grantCanonicalString(req.grant) !== d.grantCanonical || handle.started) {
      refuseTransport("launcher-unconfined-refused", "Launch handle does not match this unused assignment, checkout and grant");
    }
    return handle;
  }
  requirePiBroker(req: DispatchRequest, endpoint: string): void {
    const d = this.handle(req).descriptor;
    if (!d.piBrokerDigest || endpoint !== d.egress.allow[0] ||
        contentDigest(readFileSync(path.join(d.profile.environment.PI_CODING_AGENT_DIR!, "mcp.json"))) !== d.piBrokerDigest) {
      refuseTransport("launcher-unconfined-refused", "The observed Pi broker configuration differs from the dispatch");
    }
  }
  async stage(req: DispatchRequest, filename: string, contents: string): Promise<string> {
    const { descriptor } = this.handle(req);
    if (!/^[a-zA-Z0-9_-]+\.json$/.test(filename)) throw new Error("Invalid attempt-scoped schema filename");
    const file = path.join(descriptor.profile.directory, filename);
    writeFileSync(file, contents, { flag: "wx", mode: 0o600 });
    return file;
  }
  async open(req: DispatchRequest, command: string, args: readonly string[], mode: string,
    outputSource: "text" | "result-tool" | "repair" | "native"): Promise<ConfinedProcess> {
    const handle = this.handle(req);
    const d = handle.descriptor;
    if (!this.#creator || !appliedRunStoreRights(this.backends.applier?.appliedTo?.(d), d) ||
        command !== d.executable || mode !== d.route || outputSource !== d.outputSource) {
      refuseTransport("launcher-unconfined-refused", "The confined creator and the exact bound executable, route and output source are required");
    }
    let unlock: (() => void) | undefined;
    try {
      if (handle.registry) {
        const until = Date.now() + Math.min(this.#registryWaitMs, req.timeoutMs ?? this.#registryWaitMs);
        unlock = await awaitRegistryLock(handle.registry, until);
        this.#requireNotReleased(handle);
        this.handle(req);
      }
      this.#measureRunStoreAccess(d, handle.workRoot, handle.runDirectoryIdentity);
      if (d.piBrokerDigest) this.requirePiBroker(req, d.egress.allow[0]!);
      handle.started = true;
    }
    catch (error) {
      this.#requireNotReleased(handle);
      refuseTransport("launcher-unconfined-refused",
        "The issued worker's effective run-store access could not be verified: " + (error as Error).message);
    }
    finally { unlock?.(); }
    this.#requireNotReleased(handle);
    const inspection = this.#tokenInspection(d, handle.creationToken.facts, () => {
      this.#requireNotReleased(handle);
      handle.childCreated = true; // The accepted creator resumes before yielding.
    });
    const opening = Promise.withResolvers<void>();
    handle.opening = opening.promise;
    try {
      const child = await this.#creator.open(d, args, inspection.inspect);
      handle.childCreated = true;
      try { inspection.require(); }
      catch (error) {
        await child.cancel();
        refuseTransport("launcher-unconfined-refused", (error as Error).message);
      }
      return child;
    } finally {
      delete handle.opening;
      inspection.close();
      opening.resolve();
    }
  }
}
export function defaultOsBoundaryLauncher(): OsBoundaryLauncher { return new OsBoundaryLauncher(); }
