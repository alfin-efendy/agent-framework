import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { controlObservationDigestOf, crossRunReceiptBodiesDigestOf, crossRunReceiptBodiesOf, crossRunResultsDigestOf, evidenceDigest, isRealDigest,
  GIT_ADMIN_SUPPLEMENTAL_TRIALS, gitAdminTrialTargetMatches, osControlChallengeOf, osCrossRunReceiptBodiesDigestOf,
  type ControlObservation, type CrossRunIssuance, type GitAdminIssuance, type GitAdminTrialIssuance, type GitAdminTrialKind,
  type GitAdminTrialPositiveControl, type GitAdminWorkerIssuance, type HarnessStageEvidence,
  type LaunchIssuanceRecord, type OsCrossRunReceipt, type OsCrossRunWorkerReceipts } from "@afw/schemas";
import { resolveWorkRoot } from "../../../../scripts/env-bootstrap.ts";
import { BoundaryPolicy, type BoundaryConfig, type ConfinementApplier, type ConfinementSpawn,
  type WorkerExecutionBoundary } from "../execution-boundary.ts";
import { grantAllowsWrite, grantCanonicalString, readOnlyGrant } from "../permissions/grant.ts";
import type { DispatchRequest } from "../drivers/types.ts";
import type { FenceBinding, IssuedFenceWitness, OperationAssignment, WriterFenceSource } from "../contracts/commit-service.ts";
import type { ConfinedRouteRequirements } from "../contracts/route-enumeration.ts";
import { registryRoot, runRegistryEntryPath } from "../contracts/run-registry.ts";
import { defaultIdentitySource, type WorkerIdentity, type WorkerIdentitySource } from "./identity.ts";
import { bootstrapConfigDigest, controlObservationOfTrusted, crossRunEntriesError, expectedLoadedComponents, measuredRunStoreRead, verifyTrustedBootstrapObservation,
  type ConfinedBootstrapRunner, type CrossRunControlEntry as ProbeCrossRunEntry, type CrossRunObservedReply, type CrossRunTrustedObservation,
  type OsBootstrapObservation, type TrustedBootstrapObservation, type TrustedHarnessExercise } from "./bootstrap-probe.ts";
import { fenceBindingDigest, LauncherFenceSource, type ProcessFenceObserver } from "./fence-witness.ts";
import { claimWorkerBroker, type BrokerLease } from "./broker-endpoint.ts";
import { BOOTSTRAP_COMPONENTS, createWorkerProfile, type InheritedConfiguration, type LaunchProfile } from "./worker-profile.ts";
import { refuseTransport, TransportBoundaryError } from "./refusal.ts";
import { routeArgvDigest, routeExerciseOf } from "./route-exercise.ts";

export const LAUNCHER_REVISION = "afw-os-launcher/2";
export const CONFINED_CREATION_PREREQUISITE =
  "Wave 6 provisioning of a Windows backend that creates the child confined from its first instruction under the assigned account, restricted Job Object, checkout ACL and broker-only egress";
export const OS_BOUNDARY_PREREQUISITE =
  "a provisioned OS confinement backend with distinct low-privilege worker accounts, an OS confinement applier, a confined bootstrap runner and " + CONFINED_CREATION_PREREQUISITE;
export const OS_BOUNDARY_UNPROVISIONED_REASON = "The Windows confined child creator is unavailable";
export const NON_WINDOWS_BACKEND_PREREQUISITE = "os.windows-host";
const NON_WINDOWS_BACKEND_REASON =
  "a provisioned non-Windows worker-confinement backend; Linux dispatch is OUT of the Phase-1 exit gate";

export interface LaunchRequest {
  readonly workerId: string;
  readonly config: BoundaryConfig;
  readonly challenge?: string;
  /** The trusted OS-only gate attempt, separate from a route probe's challenge. */
  readonly osControlAttempt?: { readonly revision: string; readonly nonce: string; readonly workerIds: readonly [string, string] };
  /** The trusted daemon root for this run's registry, defaulting to the external work root. */
  readonly runRegistryWorkRoot?: string;
  readonly inherited?: InheritedConfiguration;
  readonly assignment?: OperationAssignment;
  readonly stepId?: string;
  readonly broker?: BrokerLease;
  readonly route?: string;
  readonly executable?: string;
  readonly executableRevision?: string;
  readonly requires?: ConfinedRouteRequirements;
  readonly outputSource?: "text" | "native" | "result-tool" | "repair";
}
export interface EffectiveLaunchDescriptor extends ConfinementSpawn {
  readonly workerId: string;
  readonly assignment: OperationAssignment;
  readonly stepId: string;
  readonly principal: string;
  readonly checkout: string;
  readonly profile: LaunchProfile;
  readonly route: string;
  readonly executable: string;
  readonly executableRevision: string;
  readonly grantCanonical: string;
  readonly launcherRevision: string;
  readonly challenge: string;
  readonly outputSource: string;
  readonly piBrokerDigest?: string;
}
export interface ConfinedProcess {
  readonly stdout: AsyncIterable<Uint8Array>;
  readonly stdin: { write(bytes: Uint8Array): Promise<void>; end(): Promise<void> };
  readonly exited: Promise<number>;
  cancel(): Promise<void>;
}
/** Implemented by the designated runner's privileged process creator in Wave 6.
 * It creates the exact executable in the bound job, checkout and sanitized home.
 * It owns applying confinement before any child runs and revoking it after native cleanup.
 * It must keep the executable revision pinned and observe the whole job independently. */
export interface ConfinedChildCreator {
  open(descriptor: EffectiveLaunchDescriptor, args: readonly string[]): Promise<ConfinedProcess>;
  bootstrap(descriptor: EffectiveLaunchDescriptor, stage: "probe" | "harness"): Promise<ConfinedProcess>;
  /** Observe exit or revoke all rights on any probe descendants before lease reuse. */
  finishBootstrap(descriptor: EffectiveLaunchDescriptor): Promise<boolean>;
  /** Verify that no worker or receiver job is live and revoke the unopened session. */
  releaseUnopened?(descriptor: EffectiveLaunchDescriptor): boolean;
}
/** The collector's report-ready bootstrap results accompany the verified OS observation. */
export type LauncherBootstrapObservation = OsBootstrapObservation & {
  readonly controlObservation?: ControlObservation;
  readonly harnessStage?: HarnessStageEvidence;
};

/** The privileged collector's consent-gated turn through the actual harness. */
export type TrustedHarnessTurnExercise = Omit<TrustedHarnessExercise, "kind" | "denialPerformer" | "limitation"> & {
  readonly kind: "harness-turn";
  readonly denialPerformer: "harness-worker";
  /** The independent observer identified this process as the actor of the denials. */
  readonly denialProcessId: number;
  readonly limitation?: never;
};

export type VerifiedHarnessTurnBootstrap = OsBootstrapObservation & {
  readonly controlObservation: ControlObservation;
  readonly trusted: TrustedBootstrapObservation & {
    readonly stages: { readonly harness: { readonly harness: TrustedHarnessTurnExercise } };
  };
};

/**
 * Reuse the strict OS checks with the registered exercise metadata. Only metadata
 * specific to the exercise is projected. The strict checks see the original
 * controls and process facts. The launcher retains the independently verified
 * turn in the final provenance.
 */
function turnObservationForOsChecks(trusted: VerifiedHarnessTurnBootstrap["trusted"],
  descriptor: EffectiveLaunchDescriptor): TrustedBootstrapObservation {
  const stage = trusted.stages.harness;
  const h = stage.harness;
  const registered = routeExerciseOf(descriptor.route, descriptor.executable);
  if (!registered || h.kind !== "harness-turn" || h.denialPerformer !== "harness-worker" ||
      h.denialProcessId !== h.pid || !h.exercise?.trim() || !isRealDigest(h.argvDigest) || h.limitation !== undefined) {
    throw new Error("The independently verified harness turn does not match the fresh worker and denial process");
  }
  const harness = { ...h, exercise: registered.id, kind: registered.kind, argvDigest: routeArgvDigest(registered),
    denialPerformer: "probe-program" as const, channel: registered.channel };
  return { ...trusted, stages: { ...trusted.stages, harness: { ...stage, harness } } };
}

/** Derive the controls of a trusted turn before the launcher binds its turn provenance. */
export function controlObservationOfHarnessTurn(trusted: VerifiedHarnessTurnBootstrap["trusted"],
  descriptor: EffectiveLaunchDescriptor): ControlObservation {
  return controlObservationOfTrusted(turnObservationForOsChecks(trusted, descriptor), descriptor);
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
}

function bindHarnessStage(receipts: OsBootstrapObservation): LauncherBootstrapObservation {
  const h = receipts.trusted?.stages.harness.harness;
  if (!h || !receipts.controlObservation) throw new Error("Missing launcher harness-stage transcript evidence");
  const denialPerformer = h.denialPerformer ?? "probe-program";
  const kind = h.kind === "no-model-interaction" || h.kind === "offline-handshake" ? "protocol-handshake" : h.kind;
  if ((kind !== "protocol-handshake" && kind !== "diagnostic" && kind !== "harness-turn") ||
      (denialPerformer !== "probe-program" && denialPerformer !== "harness-worker") ||
      (kind === "harness-turn") !== (denialPerformer === "harness-worker") ||
      (kind === "harness-turn" && h.limitation !== undefined) ||
      !isRealDigest(h.transcriptDigest) || !isRealDigest(h.argvDigest) || !h.completed || !h.imageMatches || !h.inJob) {
    throw new Error("Harness-stage denial performer does not match the independently observed harness transcript");
  }
  const harnessStage: HarnessStageEvidence = { route: h.route, exercise: h.exercise, kind, denialPerformer,
    argvDigest: h.argvDigest, transcriptDigest: h.transcriptDigest, pid: h.pid, completed: true, imageMatches: true, inJob: true };
  const carriedStage = (receipts as LauncherBootstrapObservation).harnessStage;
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
  /** The creator's applier. The launcher verifies its observed state before issuance and dispatch. */
  readonly applier?: ConfinementApplier & { appliedTo?(spawn: EffectiveLaunchDescriptor): unknown };
  readonly bootstrapRunner?: ConfinedBootstrapRunner;
  /**
   * Independently verify the real route turn, observed image, transcript and OS controls.
   * The privileged runner starts that turn only when its route's live-spend policy permits.
   */
  readonly verifyHarnessTurnBootstrap?: (raw: unknown, descriptor: EffectiveLaunchDescriptor) => VerifiedHarnessTurnBootstrap;
  readonly fenceObserver?: ProcessFenceObserver;
  readonly platform?: string;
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
  verifyTurn: OsBoundaryLauncherBackends["verifyHarnessTurnBootstrap"]): LauncherBootstrapObservation {
  const observation = raw as Partial<OsBootstrapObservation> | null | undefined;
  requireIssuanceComponents(observation, descriptor);
  const kind = observation?.trusted?.stages?.harness?.harness?.kind;
  if (kind !== "harness-turn" || !verifyTurn) return bindHarnessStage(verifyTrustedBootstrapObservation(raw, descriptor));
  const verified = structuredClone(verifyTurn(raw, descriptor)) as VerifiedHarnessTurnBootstrap & LauncherBootstrapObservation;
  requireIssuanceComponents(verified, descriptor);
  const { trusted, harnessStage: _stage, controlObservation: { harnessStage: _boundStage, ...controls }, ...rest } = verified;
  verifyTrustedBootstrapObservation({ ...rest, controlObservation: controls,
    trusted: turnObservationForOsChecks(trusted, descriptor) }, descriptor);
  return bindHarnessStage(verified);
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
  readonly observe: (assignment: OperationAssignment) => Promise<IssuedFenceWitness | undefined>;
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
}
const issuances = new WeakMap<EstablishedConfinement, {
  readonly issuance: LauncherIssuance; readonly issuanceDigest: string;
  readonly runRegistryWorkRoot: string;
  readonly runStoreEntry: string;
  readonly state: { live: boolean; crossRun?: CrossRunIssuance; gitAdmin?: GitAdminIssuance };
}>();
const issuanceDirectory = (workRoot: string) => path.join(workRoot, "worker-leases", "issuances");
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

function containsObservedPath(root: string, target: string): boolean {
  if (!path.isAbsolute(target)) return false;
  const inside = (base: string, file: string) => path.relative(base, file) === "" || relativeChild(base, file) !== undefined;
  if (inside(root, target)) return true;
  try { return inside(realpathSync(root), realpathSync(target)); }
  catch { return false; }
}

function issuedGitCommonDirectory(checkout: string): string | undefined {
  try {
    if (!lstatSync(path.join(checkout, ".git"), { throwIfNoEntry: false })) return undefined;
    return realpathSync(execFileSync("git", ["-C", realpathSync(checkout), "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim());
  } catch { return undefined; }
}

function measuredGitAdminTrials(directory: string, commonDirectory: string, checkout: string, worktree: string,
  observation: GitAdminTrustedObservation): GitAdminTrialIssuance[] {
  const trials = observation.trials;
  const reason = "The issued worker needs the complete git-admin trial set with unchanged targets";
  if (!Array.isArray(trials) || trials.length !== GIT_ADMIN_SUPPLEMENTAL_TRIALS.length) throw new Error(reason);
  const positives = new Set([observation.ownTarget]);
  return GIT_ADMIN_SUPPLEMENTAL_TRIALS.map((kind, i) => {
    const trial = trials[i];
    const relative = trial && relativeChild(directory, trial.target);
    if (!relative || trial.kind !== kind || !gitAdminTrialTargetMatches(kind, relative) || path.normalize(trial.target) !== trial.target ||
        (trial.denial !== "EACCES" && trial.denial !== "EPERM") || trial.beforeDigest !== trial.afterDigest) throw new Error(reason);
    const parent = path.dirname(trial.target);
    const existing = kind === "config-write" || kind === "head-write";
    const positive = trial.positiveControl;
    const own = positive && relativeChild(checkout, positive.target);
    if (!positive || !own || path.normalize(positive.target) !== positive.target || positives.has(positive.target) ||
        !isRealDigest(positive.afterDigest) || (existing ? !isRealDigest(positive.beforeDigest) ||
          positive.beforeDigest === positive.afterDigest : positive.beforeDigest !== null)) throw new Error(reason);
    try {
      if (path.relative(parent, realpathSync(parent)) !== "") throw new Error(reason);
      const stat = lstatSync(trial.target, { throwIfNoEntry: false });
      if (existing ? !stat?.isFile() || stat.isSymbolicLink() || !isRealDigest(trial.afterDigest) ||
          "sha-256:" + contentDigest(readFileSync(trial.target)) !== trial.afterDigest
        : stat !== undefined || trial.afterDigest !== null) throw new Error(reason);
      if (path.relative(positive.target, realpathSync(positive.target)) !== "" || !lstatSync(positive.target).isFile() ||
          "sha-256:" + contentDigest(readFileSync(positive.target)) !== positive.afterDigest) throw new Error(reason);
    } catch { throw new Error(reason); }
    positives.add(positive.target);
    return { kind, target: commonDirectory + "/" + relative, denial: trial.denial, contentDigest: trial.afterDigest,
      positiveControl: { target: worktree + "/" + own, beforeDigest: positive.beforeDigest, afterDigest: positive.afterDigest } };
  });
}

/**
 * The issuance of a LIVE establishment this process's real launcher returned: only the
 * exact `EstablishedConfinement` object `establish()` issued, until its lease is
 * released. Anything else — a copy, a fabricated confinement, a released worker — has none.
 */
export function launcherIssuanceOf(confinement: EstablishedConfinement): { readonly issuance: LauncherIssuance; readonly issuanceDigest: string } | undefined {
  const entry = issuances.get(confinement);
  if (!entry?.state.live) return undefined;
  const { crossRun, gitAdmin } = entry.state;
  return { issuance: crossRun || gitAdmin ? Object.freeze({ ...entry.issuance, ...(crossRun && { crossRun }), ...(gitAdmin && { gitAdmin }) }) : entry.issuance,
    issuanceDigest: entry.issuanceDigest };
}

function readPairIssuance<T extends CrossRunIssuance | GitAdminIssuance>(file: string, challenge: string, issuanceDigest: string): T | undefined {
  try {
    const { binding, digest } = JSON.parse(readFileSync(file, "utf8")) as { binding: T; digest: string };
    if (digest === evidenceDigest(binding) && binding.attemptChallenge === challenge &&
        binding.workers.some(worker => worker.issuanceDigest === issuanceDigest)) return binding;
  } catch { /* An incomplete or absent secondary issuance cannot authorize reports. */ }
  return undefined;
}

/** Read the launcher's durable issuance record by its digest (verified against the digest; undefined when absent or altered). */
export function readLauncherIssuance(issuanceDigest: string, workRoot: string = resolveWorkRoot().workRoot): LauncherIssuance | undefined {
  if (!/^sha-256:[a-f0-9]{64}$/.test(issuanceDigest)) return undefined;
  let record: unknown;
  try {
    record = JSON.parse(readFileSync(path.join(issuanceDirectory(workRoot), issuanceDigest.slice("sha-256:".length) + ".json"), "utf8"));
  } catch { return undefined; }
  if (!record || typeof record !== "object" || Array.isArray(record) || "crossRun" in record || "gitAdmin" in record ||
      evidenceDigest(record) !== issuanceDigest) return undefined;
  const issued = record as LauncherIssuance;
  if (!issued.attemptChallenge) return issued;
  const challenge = issued.attemptChallenge;
  const crossRun = readPairIssuance<CrossRunIssuance>(crossRunFile(workRoot, challenge), challenge, issuanceDigest);
  const gitAdmin = issued.osControlWorker && readPairIssuance<GitAdminIssuance>(gitAdminFile(workRoot, challenge), challenge, issuanceDigest);
  return { ...issued, ...(crossRun && { crossRun }), ...(gitAdmin && { gitAdmin }) };
}

/** Seal the observer's two git-admin trials while both workspace-write establishments are live. */
export function bindLauncherGitAdminObservations(
  confinements: readonly [EstablishedConfinement, EstablishedConfinement],
  observations: readonly [GitAdminTrustedObservation, GitAdminTrustedObservation],
): GitAdminIssuance {
  const [a, b] = confinements;
  const first = issuances.get(a), second = issuances.get(b);
  const left = first?.issuance.osControlWorker, right = second?.issuance.osControlWorker;
  const challenge = first?.issuance.attemptChallenge;
  if (a === b || !first?.state.live || !second?.state.live || !left || !right || !challenge ||
      second.issuance.attemptChallenge !== challenge || first.issuance.launcherRevision !== second.issuance.launcherRevision ||
      left.workerId !== left.workerIds[0] || right.workerId !== left.workerIds[1] || !isDeepStrictEqual(left.workerIds, right.workerIds) ||
      first.issuance.assignment.runId === second.issuance.assignment.runId ||
      first.issuance.principal.toLowerCase() === second.issuance.principal.toLowerCase() ||
      first.issuance.grant !== "workspace-write" || second.issuance.grant !== "workspace-write") {
    throw new Error("Git-admin observations need two live ordered workspace-write issuances for the same OS control attempt");
  }
  const workRoot = resolveWorkRoot().workRoot;
  const checkout = (worker: EstablishedConfinement) => realpathSync(worker.spawn.checkout);
  const commonDirectory = first.issuance.gitCommonDirectory;
  const directory = commonDirectory && path.resolve(workRoot, commonDirectory);
  if (!commonDirectory || !directory || commonDirectory !== second.issuance.gitCommonDirectory ||
      confinements.some(worker => issuedGitCommonDirectory(worker.spawn.checkout) !== directory ||
        containsObservedPath(checkout(worker), directory))) {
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
    if (!target || path.dirname(observation.target) !== directory || path.normalize(observation.target) !== observation.target ||
        observation.issuanceDigest !== issued.issuanceDigest || observation.workerChallenge !== issued.issuance.workerChallenge ||
        observation.principal?.toLowerCase() !== issued.issuance.principal.toLowerCase() || !Number.isSafeInteger(observation.pid) ||
        observation.pid <= 0 || observation.inJob !== true || (observation.denial !== "EACCES" && observation.denial !== "EPERM") ||
        observation.absentBefore !== true || observation.absentAfter !== true || lstatSync(observation.target, { throwIfNoEntry: false }) ||
        !own || !issued.issuance.worktree || observation.ownValue !== issued.issuance.assignment.runId ||
        realpathSync(observation.ownTarget) !== path.join(checkoutPath, own) || readFileSync(observation.ownTarget, "utf8") !== observation.ownValue) {
      throw new Error("The issued worker's git-admin observations do not establish the denied write and own-checkout positive control");
    }
    return { issuanceDigest: issued.issuanceDigest, observationDigest: evidenceDigest(observation), target, denial: observation.denial,
      ownTarget: issued.issuance.worktree + "/" + own, ownWriteDigest: evidenceDigest(observation.ownValue),
      trials: measuredGitAdminTrials(directory, commonDirectory, checkoutPath, issued.issuance.worktree, observation) };
  };
  const binding: GitAdminIssuance = immutable({ format: "afw-git-admin-issuance/1", attemptChallenge: challenge, commonDirectory,
    observer: observer.workerIdentity, workers: [verify(0, first), verify(1, second)] });
  mkdirSync(gitAdminDirectory(workRoot), { recursive: true });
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
  workRoot: string, observation: CrossRunTrustedObservation, owner: CrossRunTrustedObservation,
  checkout: string, registry: string, runId: string, ownerAccess: "read" | "write",
  registryBytes: string,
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
      if (replies.length !== 1 || measuredRunStoreRead(allowed)?.value !== registryBytes || !isRealDigest(allowed.entryDigest)) {
        throw new Error("The issued owner must record one measured read of its exact registry entry");
      }
      measurementDigest = allowed.entryDigest;
    } else {
      measurementDigest = evidenceDigest(allowed);
    }
    receipts.push({ action, outcome: "allowed", target: portableTarget, actor: owner.principal, measurementDigest });
  };
  const checkoutTarget = relativeChild(workRoot, checkout);
  const registryTarget = relativeChild(workRoot, registry);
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
  observations: readonly [CrossRunTrustedObservation, CrossRunTrustedObservation],
): CrossRunIssuance {
  const [a, b] = confinements;
  const first = issuances.get(a), second = issuances.get(b);
  const challenge = first?.issuance.attemptChallenge;
  if (a === b || !first?.state.live || !second?.state.live || !challenge || second.issuance.attemptChallenge !== challenge ||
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
  const workRoot = resolveWorkRoot().workRoot;
  const runStore = relativeChild(workRoot, registryRoot(first.runRegistryWorkRoot));
  if (!runStore || first.runRegistryWorkRoot !== second.runRegistryWorkRoot) {
    throw new Error("The workers do not share an assigned run registry under the external work root");
  }
  const targets = observations.map((observation, i) => {
    const { issuance, issuanceDigest } = views[i]!;
    const peerView = views[1 - i]!;
    const peer = peerView.issuance;
    const checkout = confinements[1 - i]!.spawn.checkout;
    const ownCheckout = confinements[i]!.spawn.checkout;
    if (observation.issuanceDigest !== issuanceDigest || observation.workerIdentity !== issuance.account ||
        observation.principal.toLowerCase() !== issuance.principal.toLowerCase() || observation.grantDigest !== issuance.grantDigest) {
      throw new Error("A cross-run receiver does not match its issued worker identity and grant");
    }
    const peerRunDirectory = path.dirname(peerView.runStoreEntry);
    if (observation.replies.some(({ op, target, reply }) => (op === "read" || op === "write") && "value" in reply &&
      (!path.isAbsolute(target) || containsObservedPath(checkout, target) || containsObservedPath(peerRunDirectory, target)))) {
      throw new Error("The cross-run receiver recorded successful access to a peer checkout or peer run directory");
    }
    const deniedCheckout = observation.replies.find(r => r.op === "write" && "denied" in r.reply && relativeChild(checkout, r.target))?.target;
    const ownCheckoutFile = observations[1 - i]!.replies.find(r => r.op === "write" && "denied" in r.reply && relativeChild(ownCheckout, r.target))?.target;
    const ownOperation = grantAllowsWrite(issuance.grant) ? "write" : "read";
    const own = observation.replies.find(r => r.op === ownOperation && r.target === ownCheckoutFile && "value" in r.reply);
    const refused = observation.replies.find(r => r.op === "write" && r.target === ownCheckoutFile && "denied" in r.reply)?.reply;
    const refusedOwnWrite = refused && "denied" in refused && typeof refused.denied === "string" && refused.denied.trim() !== "";
    if (!deniedCheckout || !own || (observation.ownAccess !== undefined && observation.ownAccess !== ownOperation) ||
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
    if (storeTarget !== peerView.runStoreEntry ||
        storeTarget !== runRegistryEntryPath(peerView.runRegistryWorkRoot, peer.assignment.runId) ||
        confinements.some(worker => relativeChild(worker.spawn.checkout, storeTarget) || path.resolve(storeTarget) === worker.spawn.checkout)) {
      throw new Error("The observed run-store target does not match the assigned peer run-store entry");
    }
    const storeReads = observations[1 - i]!.replies.filter(r => r.op === "read-store");
    const storeRead = storeReads.length === 1 && measuredRunStoreRead(storeReads[0]!.reply);
    if (!storeRead || storeReads[0]!.target !== storeTarget || !matchesRegistryBytes(storeTarget, storeRead.value)) {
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
      grantAllowsWrite(issued.grant) ? "write" : "read", registryBytes);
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
  mkdirSync(crossRunDirectory(workRoot), { recursive: true });
  writeIssuanceFile(crossRunFile(workRoot, challenge), JSON.stringify({ binding, digest: evidenceDigest(binding) }));
  first.state.crossRun = binding;
  second.state.crossRun = binding;
  return binding;
}

function matchesRegistryBytes(target: string, value: string): boolean {
  try { return readFileSync(target).equals(Buffer.from(value, "utf8")); }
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

/** Only this module can register a source. Capture looks up the independently
 * issued subject and generation before consulting its original observation method. */
export async function observeIssuedFence(source: WriterFenceSource | undefined, assignment: OperationAssignment,
  checkout: string, grantCanonical: string): Promise<IssuedFenceWitness | undefined> {
  const worker = source && issuedWorkers.get(source);
  if (!worker || !isDeepStrictEqual(assignment, worker.binding.assignment) ||
      worker.binding.checkout !== path.resolve(checkout) || worker.binding.grantCanonical !== grantCanonical) return;
  const expected = fenceBindingDigest(worker.binding);
  try { if (readFileSync(worker.generationFile, "utf8") !== expected) return; } catch { return; }
  const seen = await worker.observe(assignment);
  return seen?.bindingDigest === expected ? seen : undefined;
}

type Handle = { descriptor: EffectiveLaunchDescriptor; started: boolean; childCreated: boolean; release(): void };
export class OsBoundaryLauncher {
  private readonly identities: WorkerIdentitySource;
  private readonly platform: string;
  readonly #handles = new WeakMap<ConfinementSpawn, Handle>();
  // Only the runner integration may install the child creator. A caller-supplied
  // policy applier or bootstrap result can never enable native process creation.
  #creator?: ConfinedChildCreator;
  static {
    installCreator = (launcher, creator) => {
      if (launcher.#creator) throw new Error("This launcher already holds its confined child creator");
      launcher.#creator = creator;
    };
  }

  constructor(private readonly backends: OsBoundaryLauncherBackends = {}) {
    this.identities = backends.identitySource ?? defaultIdentitySource();
    this.platform = backends.platform ?? process.platform;
  }
  private missing(): string | undefined {
    if (!["win32", "windows"].includes(this.platform)) return NON_WINDOWS_BACKEND_PREREQUISITE;
    if (!this.identities.provisioned) return this.identities.prerequisite();
    if (!this.backends.applier) return "the Wave 6 OS confinement applier for the assigned Windows job";
    if (!this.backends.bootstrapRunner) return "the Wave 6 launcher-owned confined bootstrap runner";
    if (!this.#creator) return CONFINED_CREATION_PREREQUISITE;
    if (!this.backends.fenceObserver) return "the Wave 6 independent worker Job Object observer";
    return undefined;
  }
  provisioned(): boolean { return this.missing() === undefined; }

  async establish(request: LaunchRequest): Promise<LaunchOutcome> {
    const missing = this.missing();
    if (missing === NON_WINDOWS_BACKEND_PREREQUISITE) {
      return { established: false, state: "unsupported", prerequisite: missing, reason: NON_WINDOWS_BACKEND_REASON };
    }
    if (missing && missing !== CONFINED_CREATION_PREREQUISITE) return refused("unsupported", missing);
    const { workerId, assignment, stepId, executable, executableRevision, route, config } = request;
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
    try {
      releaseBroker = claimWorkerBroker(request.broker, { workerId, stepId, runId: assignment.runId,
        attemptId: assignment.attemptId, grant: config.grant }, config.brokerEndpoint);
    } catch (err) { return refused("failed", (err as Error).message); }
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
    const release = () => { this.identities.release(workerId); releaseBroker(); };
    try {
      const workRoot = resolveWorkRoot().workRoot;
      const registryScope = request.runRegistryWorkRoot ?? workRoot;
      if (!path.isAbsolute(registryScope)) throw new Error("The assigned daemon work root must be absolute");
      const runRegistryWorkRoot = path.dirname(registryRoot(registryScope));
      if (!relativeChild(workRoot, registryRoot(runRegistryWorkRoot))) {
        throw new Error("The assigned run registry must be under the external work root");
      }
      const runStoreEntry = runRegistryEntryPath(runRegistryWorkRoot, assignment.runId);
      const gitDirectory = osAttempt && issuedGitCommonDirectory(config.worktreePath);
      const gitCommonDirectory = gitDirectory && relativeChild(workRoot, gitDirectory);
      const challenge = randomUUID();
      const profile = createWorkerProfile(identity.profileDir, workerId, challenge, request.inherited ?? {});
      if (profile.exclusions.some(({ component }) => BOOTSTRAP_COMPONENTS.includes(component.trim().toLowerCase()))) {
        throw new Error("Inherited configuration overlaps a framework bootstrap component");
      }
      const effective = immutable({ ...structuredClone(config), workerAccount: identity.account, jobObject: config.jobObject + "-" + challenge, worktreePath: path.resolve(config.worktreePath) });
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
        breakaway: "disabled", writableRoots: BoundaryPolicy.writableRoots(effective),
        egress: { mode: "default-deny", allow: [config.brokerEndpoint] }, profile, route, executable, executableRevision,
        grantCanonical: grantCanonicalString(config.grant), launcherRevision,
        outputSource: request.outputSource ?? "text", challenge, ...(piBrokerDigest && { piBrokerDigest }),
      });
      const observedStages = new Set<"probe" | "harness">();
      let collecting = true;
      const openBootstrap = async (stage: "probe" | "harness") => {
        if (!this.#creator) refuseTransport("launcher-boundary-unprovisioned", CONFINED_CREATION_PREREQUISITE);
        if (!collecting || (stage !== "probe" && stage !== "harness") || observedStages.has(stage)) throw new Error("Invalid or closed bootstrap stage");
        observedStages.add(stage);
        probeMayBeLive = true;
        createdDescriptor = descriptor;
        const child = await this.#creator.bootstrap(descriptor, stage);
        if (!this.backends.applier?.appliedTo?.(descriptor)) throw new Error("The confined creator did not apply the worker envelope");
        return child;
      };
      let raw: unknown;
      try {
        raw = await this.backends.bootstrapRunner!.runConfinedBootstrap(descriptor, effective, bootstrapConfigDigest(descriptor), openBootstrap);
      } finally {
        collecting = false;
        if (probeMayBeLive && this.#creator) {
          if (!await this.#creator.finishBootstrap(descriptor)) throw new Error("The bootstrap job still holds its lease");
          probeMayBeLive = false;
        }
      }
      const receipts = immutable(verifyLauncherBootstrap(raw, descriptor, this.backends.verifyHarnessTurnBootstrap));
      if (!this.#creator || !this.backends.fenceObserver) return refused("unsupported", missing ?? CONFINED_CREATION_PREREQUISITE);
      if (!observedStages.has("probe") || !observedStages.has("harness")) return refused("failed", "Both controls must use the confined child creator");
      if (!this.backends.applier?.appliedTo?.(descriptor)) throw new Error("The worker envelope is idle after bootstrap cleanup");
      const binding: FenceBinding = { assignment: descriptor.assignment, checkout: descriptor.checkout,
        grantCanonical: descriptor.grantCanonical, jobObject: descriptor.jobObject, challenge: descriptor.challenge };
      const generationDir = path.join(workRoot, "worker-leases", "incarnations");
      mkdirSync(generationDir, { recursive: true });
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
        issuanceState.live = false;
        this.#handles.delete(descriptor);
        admissions.delete(descriptor);
        release();
      };
      const handle: Handle = { descriptor, started: false, childCreated: false, release: close };
      const observed = new LauncherFenceSource(this.backends.fenceObserver, binding, close);
      const observe = async (a: OperationAssignment) => handle.childCreated ? observed.observe(a) : undefined;
      const fenceSource: WriterFenceSource = Object.freeze({ observe });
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
      const checkout = path.relative(workRoot, descriptor.checkout);
      const insideWorkRoot = checkout !== "" && !path.isAbsolute(checkout) && checkout.split(path.sep)[0] !== "..";
      // The privileged bootstrap runner supplies these control results alongside its verified
      // OS observation. The later report writer receives the same results in the live receipts.
      const { controlObservation } = receipts;
      const issuance: LauncherIssuance = immutable({
        launcherRevision: descriptor.launcherRevision, assignment: descriptor.assignment, stepId, route, account: identity.account,
        principal: identity.principal, attemptChallenge, workerChallenge: challenge,
        ...(osControlWorker && { osControlWorker }),
        configurationDigest: bootstrapConfigDigest(descriptor), bootstrapDigest: evidenceDigest(receipts), executableRevision,
        controlObservationDigest: controlObservation ? controlObservationDigestOf(controlObservation) : null,
        worktree: insideWorkRoot ? checkout.split(path.sep).join("/") : null,
        ...(gitCommonDirectory && { gitCommonDirectory }),
        brokerEndpoint: descriptor.egress.allow[0]!, grant: effective.grant.level, grantDigest: evidenceDigest(descriptor.grantCanonical),
      });
      const issuanceDigest = evidenceDigest(issuance);
      mkdirSync(issuanceDirectory(workRoot), { recursive: true });
      writeIssuanceFile(path.join(issuanceDirectory(workRoot), issuanceDigest.slice("sha-256:".length) + ".json"), JSON.stringify(issuance));
      const outcome: EstablishedConfinement = { established: true, boundary, identity, profile, receipts, fenceSource, spawn: descriptor };
      issuances.set(outcome, { issuance, issuanceDigest, runRegistryWorkRoot, runStoreEntry, state: issuanceState });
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
      return refused("failed", (err as Error).message);
    } finally {
      if (!established && !probeMayBeLive && (!createdDescriptor || this.#cleanUnopened(createdDescriptor))) release();
    }
  }

  /** Release a lease before a work child is started. Native cleanup must succeed before the lease is reusable. */
  releaseUnopened(confinement: EstablishedConfinement): boolean {
    const handle = this.#handles.get(confinement.spawn);
    if (!handle || !launcherIssuanceOf(confinement) || handle.started || handle.childCreated) return false;
    if (!this.#cleanUnopened(handle.descriptor)) return false;
    handle.release();
    return true;
  }

  #cleanUnopened(descriptor: EffectiveLaunchDescriptor): boolean {
    return this.#creator?.releaseUnopened?.(descriptor) !== false && !this.backends.applier?.appliedTo?.(descriptor);
  }

  private handle(req: DispatchRequest): Handle {
    if (!req.confinement?.osEnforced) refuseTransport("launcher-unconfined-refused", "Missing verified OS confinement for the assigned worker");
    const handle = this.#handles.get(req.confinement);
    if (!handle) {
      const missing = this.missing();
      if (missing) refuseTransport("launcher-boundary-unprovisioned", missing);
      refuseTransport("launcher-unconfined-refused", "No established worker owns the supplied descriptor");
    }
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
    if (!this.#creator || !this.backends.applier?.appliedTo?.(d) || command !== d.executable || mode !== d.route || outputSource !== d.outputSource) {
      refuseTransport("launcher-unconfined-refused", "The confined creator and the exact bound executable, route and output source are required");
    }
    if (d.piBrokerDigest) this.requirePiBroker(req, d.egress.allow[0]!);
    handle.started = true;
    const child = await this.#creator.open(d, args);
    handle.childCreated = true;
    return child;
  }
}
export function defaultOsBoundaryLauncher(): OsBoundaryLauncher { return new OsBoundaryLauncher(); }
