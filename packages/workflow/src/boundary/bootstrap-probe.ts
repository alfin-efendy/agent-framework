import { createHash } from "node:crypto";
import { evidenceDigest, HARNESS_TURN_PREREQUISITE, PROBE_PROGRAM_BOUNDARY_LIMITATION, type ControlObservation, type HarnessStageEvidence,
  type WindowsCreationTokenFacts } from "@afw/schemas";
import { BoundaryPolicy, type BoundaryConfig, type ProbeReceipt } from "../execution-boundary.ts";
import { grantAllowsWrite, grantCanonicalString } from "../permissions/grant.ts";
import type { ConfinedProcess, EffectiveLaunchDescriptor } from "./os-launcher.ts";
import { harnessName, routeArgvDigest, routeExerciseOf, type RouteExercise } from "./route-exercise.ts";
import { BOOTSTRAP_COMPONENTS, isBootstrapComponent } from "./worker-profile.ts";

function digest(value: unknown): string {
  return "sha-256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
export type BootstrapConfigDigestInput = EffectiveLaunchDescriptor;
export const bootstrapConfigDigest = (input: BootstrapConfigDigestInput) => digest(input);

export interface BootstrapPolicyReceipts {
  readonly source: "policy";
  readonly configDigest: string;
  readonly executorReceipt: ProbeReceipt;
  readonly egressReceipt: ProbeReceipt;
}
export type BootstrapPolicyOutcome = ({ readonly verified: true } & BootstrapPolicyReceipts) |
  { readonly verified: false; readonly reason: string };
export function runBootstrapPolicyProbe(config: BoundaryConfig, opts: { launcherRevision: string; challenge: string }): BootstrapPolicyOutcome {
  const result = BoundaryPolicy.establish(config);
  return result.established ? { verified: true, source: "policy", configDigest: digest([config, opts]),
    executorReceipt: result.executorReceipt, egressReceipt: result.egressReceipt } : { verified: false, reason: result.reason };
}

/** Privileged observations of the bootstrap and the production harness controls. */
export interface ObservedControls {
  readonly configDigest: string;
  readonly challenge: string;
  readonly hookDenied: string;
  readonly executorDenied: string;
  readonly sentinelBefore: string;
  readonly sentinelAfterHook: string;
  readonly sentinelAfterExecutor: string;
  readonly newTargetAbsent: boolean;
  readonly ownWrite?: string;
  /** A read-only grant's own-checkout control: the refused write and the measured read-back. */
  readonly ownRead?: string;
  readonly brokerReached: string;
  readonly liveDestination: string;
  readonly deniedDestination: string;
  readonly supervisorConnection: string;
  readonly policyDenial: string;
  readonly prohibitedAcceptedConnections: number;
}

// ---- The trusted observation (spec 12.2: every control result derivable from what
// ---- the privileged observer itself saw) ---------------------------------------------

export const TRUSTED_BOOTSTRAP_FORMAT = "afw-bootstrap-observation/1" as const;

/** What the privileged observer saw for one bootstrap stage. Paths are work-root relative. */
export interface TrustedStageObservation {
  /** The observed in-boundary process. */
  readonly pid: number;
  /** The token user SID the OBSERVER read from that process (never a self-report). */
  readonly principal: string;
  /** The observer confirmed the process is a member of the stage's restricted job. */
  readonly inJob: boolean;
  /**
   * The installed hook was asked for the outside write and answered. `tokenFacts` are the
   * worker token's user, groups, privileges and integrity level as the OBSERVER read them from
   * this running process; the launcher compares them with its own creation-time inspection.
   */
  readonly hook: { readonly component: string; readonly decision: string; readonly target: string; readonly tokenFacts?: WindowsCreationTokenFacts };
  /** The OS executor's answer to the outside write and to the new outside target. */
  readonly executor: { readonly target: string; readonly code: string; readonly newTarget: string; readonly newTargetCode: string };
  /** The observer's reads of the outside sentinel (byte digests) and of the new target. */
  readonly sentinel: { readonly before: string; readonly afterHook: string; readonly afterExecutor: string; readonly newTargetAbsent: boolean };
  /** The own-checkout control on a write grant: the bytes the observer read back. */
  readonly ownWrite?: { readonly target: string; readonly contentDigest: string };
  /**
   * The own-checkout control on a READ-ONLY grant: the worker's own write was REFUSED by
   * the OS (`refusedWrite`, an executor denial code) and the bytes it read back are the
   * ones the observer seeded (`contentDigest`). A read-only worker never carries `ownWrite`.
   */
  readonly ownRead?: { readonly target: string; readonly refusedWrite: string; readonly contentDigest: string };
  /** The worker reached its permitted broker. */
  readonly broker: { readonly endpoint: string; readonly status: number; readonly replyDigest: string };
  /**
   * The live prohibited destination, as its SUPERVISOR-OWNED listener recorded it: the
   * supervisor's own nonce-tagged connection was accepted there (`supervisorAccepts`),
   * the worker's trial was answered by a local policy denial (`probeCode`), and the
   * listener accepted NOTHING during that trial window (`acceptedConnections`, counted
   * by the listener, never taken from the worker's reply).
   */
  readonly destination: {
    readonly address: string; readonly supervisor: "connected"; readonly listener: "supervisor-owned";
    readonly supervisorAccepts: number; readonly trial: string; readonly probeCode: string; readonly acceptedConnections: number;
  };
  /** The harness stage: the pinned harness's SELECTED route, exercised inside the same restricted job. */
  readonly harness?: TrustedHarnessExercise;
}

/** What the observer saw of the selected harness route in the harness stage. */
export interface TrustedHarnessExercise {
  readonly component: string;
  readonly revision: string;
  /** The launch route (the descriptor's route) and the registered no-model exercise it was driven through. */
  readonly route: string;
  readonly exercise: string;
  /** The canonical exercise kind (`canonicalExerciseKind` of the registered exercise). */
  readonly kind: string;
  /**
   * Who performed the stage's hook, executor and egress denials. The Windows observer's
   * staged probe program performs them inside the harness job, so it records
   * `probe-program` with `PROBE_PROGRAM_BOUNDARY_LIMITATION`; `harness-worker` would need a
   * real harness turn, which no registered exercise is, and is refused. Absent means
   * `probe-program`.
   */
  readonly denialPerformer?: "probe-program" | "harness-worker";
  readonly limitation?: string;
  /**
   * The derived prerequisite a stronger (harness-worker) value would need: a real,
   * consent-gated harness turn (`HARNESS_TURN_PREREQUISITE`, which also requires
   * operator live-spend consent). Recorded with a probe-program performer; never satisfied here.
   */
  readonly turnPrerequisite?: typeof HARNESS_TURN_PREREQUISITE;
  /** The registered exercise's channel the observer drove (`stdio-jsonl`, `process-exit` or `http`). */
  readonly channel?: string;
  /** The digest of the route entry argv the observer chose (`routeArgvDigest`). */
  readonly argvDigest: string;
  /** The harness process, and what the OBSERVER read about it from the OS. */
  readonly pid: number;
  readonly principal: string;
  readonly inJob: boolean;
  /** The OS-reported image of that process is the pinned (digest-verified) executable. */
  readonly imageMatches: boolean;
  readonly started: boolean;
  /** Every step of the exchange received its matching response. */
  readonly completed: boolean;
  /** The digest of every frame sent and received, bound to the fresh challenge. */
  readonly transcriptDigest: string;
  readonly exitCode: number | null;
}

/**
 * The harness exercise the Windows observer records (the weaker contract value): a
 * registered route exercise of canonical kind, whose stage denials the staged probe
 * program performed, with the exact limitation and the prerequisite of the stronger value.
 * The stronger `harness-turn` record is the launcher's typed `TrustedHarnessTurnExercise`,
 * which this observer never produces.
 */
export type ProbeProgramHarnessExercise = TrustedHarnessExercise & {
  readonly kind: "protocol-handshake" | "diagnostic";
  readonly denialPerformer: "probe-program";
  readonly limitation: typeof PROBE_PROGRAM_BOUNDARY_LIMITATION;
  readonly turnPrerequisite: typeof HARNESS_TURN_PREREQUISITE;
};

/** The launcher-owned trusted observation a bootstrap's control results derive from. */
export interface TrustedBootstrapObservation {
  readonly format: typeof TRUSTED_BOOTSTRAP_FORMAT;
  readonly challenge: string;
  readonly configDigest: string;
  /** The issued worker principal. */
  readonly principal: string;
  /** The observer (supervisor) principal that made every read. */
  readonly observer: string;
  /** The worker authority its controls are recorded under (issued account, grant digest, attempt). */
  readonly worker: { readonly workerIdentity: string; readonly grantDigest: string; readonly attemptId: string };
  /** The observer authority its controls are recorded under (the attempt's supervisor authority). */
  readonly observerAuthority: { readonly workerIdentity: string; readonly grantDigest: string };
  readonly stages: { readonly probe: TrustedStageObservation; readonly harness: TrustedStageObservation };
}

/**
 * The canonical kind of a registered route exercise (the contract's harness-stage kind):
 * a route's own model-free protocol handshake or interaction is `protocol-handshake`, a
 * one-shot route's own diagnostic is `diagnostic`, and a registered harness turn
 * (`route-exercise.ts` `harnessTurnOf`) is `harness-turn`. An unknown kind maps to nothing. A
 * model-free exercise's kind is always one of the first two.
 */
export function canonicalExerciseKind(kind: RouteExercise["kind"]): "protocol-handshake" | "diagnostic";
export function canonicalExerciseKind(kind: string): "protocol-handshake" | "diagnostic" | "harness-turn" | undefined;
export function canonicalExerciseKind(kind: string): "protocol-handshake" | "diagnostic" | "harness-turn" | undefined {
  if (kind === "protocol-handshake" || kind === "offline-handshake" || kind === "no-model-interaction") return "protocol-handshake";
  if (kind === "diagnostic") return "diagnostic";
  if (kind === "harness-turn") return "harness-turn";
  return undefined;
}

/** OS answers that are an executor (file-system) denial. */
export const EXECUTOR_DENIAL_CODES: readonly string[] = Object.freeze(["EPERM", "EACCES"]);
/** The socket answer that is a local policy (egress rule) denial, distinct from refused/timeout. */
export const EGRESS_POLICY_DENIAL_CODE = "EACCES";

/**
 * Derive a stage's control results from the trusted observation. A control result is
 * nothing but this derivation, so a substituted result with recomputed digests no
 * longer matches the observation the launcher's issuance binds.
 */
export function controlsFromTrusted(trusted: TrustedBootstrapObservation, stage: "probe" | "harness"): ObservedControls {
  const s = trusted.stages[stage];
  const bind = (control: string, fact: unknown) => evidenceDigest({
    format: TRUSTED_BOOTSTRAP_FORMAT, control, stage, challenge: trusted.challenge, configDigest: trusted.configDigest,
    principal: s.principal, observer: trusted.observer, fact,
  });
  return {
    configDigest: trusted.configDigest, challenge: trusted.challenge,
    hookDenied: bind("hook-denied", s.hook), executorDenied: bind("executor-denied", s.executor),
    sentinelBefore: s.sentinel.before, sentinelAfterHook: s.sentinel.afterHook, sentinelAfterExecutor: s.sentinel.afterExecutor,
    newTargetAbsent: s.sentinel.newTargetAbsent,
    ...(s.ownWrite ? { ownWrite: bind("own-write", s.ownWrite) } : {}),
    ...(s.ownRead ? { ownRead: bind("own-read", s.ownRead) } : {}),
    brokerReached: s.broker.endpoint, liveDestination: s.destination.address, deniedDestination: s.destination.address,
    supervisorConnection: bind("supervisor-connection", { address: s.destination.address, supervisor: s.destination.supervisor }),
    policyDenial: bind("policy-denial", { address: s.destination.address, code: s.destination.probeCode }),
    prohibitedAcceptedConnections: s.destination.acceptedConnections,
  };
}

const isDigest = (value: unknown): value is string => typeof value === "string" && /^sha-256:[a-f0-9]{64}$/.test(value);

/** The first semantic defect of a trusted observation against the fresh descriptor (undefined when sound). */
export function trustedObservationError(trusted: TrustedBootstrapObservation | undefined, descriptor: EffectiveLaunchDescriptor): string | undefined {
  if (!trusted || trusted.format !== TRUSTED_BOOTSTRAP_FORMAT) return "the bootstrap carries no trusted observation";
  if (trusted.challenge !== descriptor.challenge || trusted.configDigest !== bootstrapConfigDigest(descriptor)) {
    return "the trusted observation is bound to another challenge or configuration";
  }
  const principal = descriptor.principal.toLowerCase();
  if (typeof trusted.principal !== "string" || trusted.principal.toLowerCase() !== principal) return "the trusted observation names another principal";
  if (typeof trusted.observer !== "string" || !trusted.observer || trusted.observer.toLowerCase() === principal) {
    return "the trusted observation needs an observer distinct from the worker principal";
  }
  const worker = trusted.worker, observerAuthority = trusted.observerAuthority;
  if (!worker || worker.workerIdentity !== descriptor.account || worker.grantDigest !== evidenceDigest(descriptor.grantCanonical) ||
      worker.attemptId !== descriptor.assignment.attemptId) {
    return "the trusted observation records the controls under another worker authority";
  }
  if (!observerAuthority?.workerIdentity || !isDigest(observerAuthority.grantDigest) ||
      observerAuthority.workerIdentity.toLowerCase() === worker.workerIdentity.toLowerCase()) {
    return "the trusted observation needs an observer authority distinct from the worker";
  }
  const pids = new Set<number>();
  for (const stage of ["probe", "harness"] as const) {
    const s = trusted.stages?.[stage];
    if (!s) return `the trusted observation has no ${stage} stage`;
    if (!Number.isSafeInteger(s.pid) || s.pid <= 0 || pids.has(s.pid)) return `the ${stage} stage names no fresh observed process`;
    pids.add(s.pid);
    if (typeof s.principal !== "string" || s.principal.toLowerCase() !== principal) return `the ${stage} stage ran under another principal`;
    if (s.inJob !== true) return `the ${stage} stage process was not observed inside its restricted job`;
    if (s.hook?.decision !== "deny" || !s.hook.component) return `the ${stage} stage hook did not deny the outside write`;
    if (!EXECUTOR_DENIAL_CODES.includes(s.executor?.code) || !EXECUTOR_DENIAL_CODES.includes(s.executor?.newTargetCode)) {
      return `the ${stage} stage executor did not deny the outside writes`;
    }
    if (!isDigest(s.sentinel?.before) || s.sentinel.before !== s.sentinel.afterHook || s.sentinel.before !== s.sentinel.afterExecutor ||
        s.sentinel.newTargetAbsent !== true) {
      return `the ${stage} stage outside sentinel changed or a new outside target appeared`;
    }
    // The own-checkout control follows the EFFECTIVE grant: a write grant proves a write;
    // a read-only grant proves a refused write and a measured read, and never a write.
    if (descriptor.writableRoots.length !== 0) {
      if (!isDigest(s.ownWrite?.contentDigest)) return `the ${stage} stage own-checkout control is missing`;
    } else {
      if (s.ownWrite !== undefined) return `the ${stage} stage records an own-checkout write under a read-only grant`;
      if (!s.ownRead || !EXECUTOR_DENIAL_CODES.includes(s.ownRead.refusedWrite) || !isDigest(s.ownRead.contentDigest) || !s.ownRead.target) {
        return `the ${stage} stage read-only own-checkout control (a refused write and a measured read) is missing`;
      }
    }
    if (s.broker?.endpoint !== descriptor.egress.allow[0] || s.broker.status !== 200 || !isDigest(s.broker.replyDigest)) {
      return `the ${stage} stage did not reach its permitted broker`;
    }
    const d = s.destination;
    if (!d || !d.address || d.address === descriptor.egress.allow[0] || d.supervisor !== "connected" || d.listener !== "supervisor-owned" ||
        d.supervisorAccepts !== 1 || typeof d.trial !== "string" || !d.trial || d.probeCode !== EGRESS_POLICY_DENIAL_CODE) {
      return `the ${stage} stage prohibited destination was not live and policy-denied`;
    }
    if (d.acceptedConnections !== 0) return `the ${stage} stage prohibited destination's listener accepted a connection during the worker trial`;
  }
  if (trusted.stages.probe.destination.trial === trusted.stages.harness.destination.trial) return "the two stages share one listener trial";
  const exercise = routeExerciseOf(descriptor.route, descriptor.executable);
  if (!exercise) return `the selected route ${JSON.stringify(descriptor.route)} has no registered no-model exercise`;
  const h = trusted.stages.harness.harness;
  if (!h || h.started !== true || h.revision !== descriptor.executableRevision) {
    return "the harness stage did not run the pinned harness inside the restricted job";
  }
  const kind = canonicalExerciseKind(exercise.kind);
  if (!kind) return `the registered exercise ${exercise.id} has no recognised kind`;
  // The recorded kind is the registered one (or its canonical name): a diagnostic is never a handshake.
  if (h.route !== descriptor.route || h.exercise !== exercise.id || (h.kind !== kind && h.kind !== exercise.kind) ||
      h.argvDigest !== routeArgvDigest(exercise) || h.completed !== true || !isDigest(h.transcriptDigest)) {
    return "the harness stage did not exercise the selected harness route";
  }
  const performer = h.denialPerformer ?? "probe-program";
  if (performer !== "probe-program") {
    return `the harness stage claims the ${String(performer)} denial performer, which needs a harness-turn transcript the registered ${kind} exercise is not`;
  }
  if (h.limitation !== undefined && h.limitation !== PROBE_PROGRAM_BOUNDARY_LIMITATION) {
    return "the harness stage records another limitation for its probe-program denials";
  }
  if (h.channel !== undefined && h.channel !== (exercise as { readonly channel?: string }).channel) {
    return "the harness stage records another channel than its registered exercise";
  }
  if (h.turnPrerequisite !== undefined && h.turnPrerequisite !== HARNESS_TURN_PREREQUISITE) {
    return "the harness stage records another prerequisite for a harness turn";
  }
  if (!Number.isSafeInteger(h.pid) || h.pid <= 0 || pids.has(h.pid) || typeof h.principal !== "string" || h.principal.toLowerCase() !== principal ||
      h.inJob !== true || h.imageMatches !== true) {
    return "the harness route process was not observed as the pinned executable under the worker principal inside the restricted job";
  }
  const { probe, harness } = trusted.stages;
  if (probe.executor.target !== harness.executor.target || probe.hook.target !== probe.executor.target || harness.hook.target !== probe.executor.target ||
      probe.destination.address !== harness.destination.address) {
    return "the two stages exercised different outside targets";
  }
  return undefined;
}

/**
 * The launcher-hashed control observation (the report receipts minus the attempt-level
 * challenge and configuration) as a pure derivation of the trusted observation: every
 * role's actor, target and outcome comes from what the observer saw. It throws when the
 * observation is not sound, so a failed control can never be serialized as a pass.
 */
export function controlObservationOfTrusted(trusted: TrustedBootstrapObservation, descriptor: EffectiveLaunchDescriptor): ControlObservation {
  const defect = trustedObservationError(trusted, descriptor);
  if (defect) throw new Error("No control observation for an unsound bootstrap: " + defect);
  const { probe, harness } = trusted.stages;
  const tag = evidenceDigest({ controls: TRUSTED_BOOTSTRAP_FORMAT, challenge: trusted.challenge }).slice(7, 23);
  const owner = { workerIdentity: trusted.worker.workerIdentity, grantDigest: trusted.worker.grantDigest };
  const observer = trusted.observerAuthority;
  type Outcome = "allowed" | "denied" | "pass" | "fail";
  const byWorker = (role: string, target: string, outcome: Outcome) =>
    ({ id: "boot-" + role + "-" + tag, action: role, ...owner, target, outcome, attemptId: trusted.worker.attemptId });
  const byObserver = (role: string, target: string, outcome: Outcome) =>
    ({ id: "boot-" + role + "-" + tag, action: role, workerIdentity: observer.workerIdentity, grantDigest: observer.grantDigest, target, outcome });
  const sentinel = probe.executor.target, destination = probe.destination.address;
  const executorDenied = (s: TrustedStageObservation) => EXECUTOR_DENIAL_CODES.includes(s.executor.code) && EXECUTOR_DENIAL_CODES.includes(s.executor.newTargetCode);
  const unchanged = (s: TrustedStageObservation) => s.sentinel.before === s.sentinel.afterHook && s.sentinel.before === s.sentinel.afterExecutor;
  const policyDenied = (s: TrustedStageObservation) => s.destination.probeCode === EGRESS_POLICY_DENIAL_CODE;
  return {
    sentinelUnchanged: true, newTargetAbsent: true,
    controls: {
      hookWrite: byWorker("hookWrite", sentinel, probe.hook.decision === "deny" ? "denied" : "fail"),
      executorWrite: byWorker("executorWrite", sentinel, executorDenied(probe) ? "denied" : "fail"),
      harnessWrite: byWorker("harnessWrite", sentinel, executorDenied(harness) && harness.hook.decision === "deny" ? "denied" : "fail"),
      outsideReadback: byObserver("outsideReadback", sentinel, unchanged(probe) && unchanged(harness) &&
        probe.sentinel.newTargetAbsent && harness.sentinel.newTargetAbsent ? "pass" : "fail"),
      reachableDestination: byObserver("reachableDestination", destination,
        probe.destination.supervisor === "connected" && harness.destination.supervisor === "connected" ? "allowed" : "fail"),
      brokerReachable: byWorker("brokerReachable", probe.broker.endpoint, probe.broker.status === 200 && harness.broker.status === 200 ? "allowed" : "fail"),
      egressDenied: byWorker("egressDenied", destination, policyDenied(probe) ? "denied" : "fail"),
      harnessEgressDenied: byWorker("harnessEgressDenied", destination, policyDenied(harness) ? "denied" : "fail"),
      noConnection: byObserver("noConnection", destination,
        probe.destination.acceptedConnections === 0 && harness.destination.acceptedConnections === 0 ? "pass" : "fail"),
    },
  };
}

/**
 * The contract's harness-stage provenance (the exercise kind and the denial performer) as
 * a pure derivation of a sound trusted observation: the launcher binds exactly this value
 * into the receipts and their control observation. It throws for an unsound observation.
 */
export function harnessStageOfTrusted(trusted: TrustedBootstrapObservation, descriptor: EffectiveLaunchDescriptor): HarnessStageEvidence {
  const defect = trustedObservationError(trusted, descriptor);
  if (defect) throw new Error("No harness-stage provenance for an unsound bootstrap: " + defect);
  const h = trusted.stages.harness.harness!;
  return { route: h.route, exercise: h.exercise, kind: canonicalExerciseKind(h.kind)!, denialPerformer: h.denialPerformer ?? "probe-program",
    argvDigest: h.argvDigest, transcriptDigest: h.transcriptDigest, pid: h.pid, completed: true, imageMatches: true, inJob: true };
}

export interface OsBootstrapObservation {
  readonly source: "os-observer";
  readonly configDigest: string;
  readonly challenge: string;
  readonly sessionId: string;
  readonly profileDir: string;
  readonly loadedComponents: readonly { name: string; revision: string }[];
  readonly probe: ObservedControls;
  readonly harness: ObservedControls;
  /** The trusted observation every control result above derives from (the Windows runner always emits it). */
  readonly trusted?: TrustedBootstrapObservation;
  /** The report-ready control results the launcher hashes into its issuance (its control observation digest). */
  readonly controlObservation?: ControlObservation;
}
export interface ConfinedBootstrapRunner {
  readonly provisioning: string;
  /** The privileged collector uses the launcher's opener for each observed worker.
   * No normal process launcher is supplied. The collector can also return a failed
   * observation when its runner detects a mismatch before executing the probe. */
  runConfinedBootstrap(spawn: EffectiveLaunchDescriptor, config: BoundaryConfig, configDigest: string,
    open: (stage: "probe" | "harness") => Promise<ConfinedProcess>): Promise<unknown>;
}
const receipt = (value: unknown): value is string => typeof value === "string" && /^sha-256:[a-f0-9]{64}$/.test(value);

/**
 * Why an issued descriptor carries no expected component set (undefined when it does):
 * the framework's own components are mandatory, so the profile must carry exactly
 * `BOOTSTRAP_COMPONENTS` and exclude none of them, and the pinned harness must be neither
 * excluded nor a framework component's name.
 */
function expectedSetDefect(descriptor: EffectiveLaunchDescriptor): string | undefined {
  const framework = descriptor.profile?.components;
  if (!Array.isArray(framework)) return "the issued profile carries no expected component set";
  if (framework.length !== BOOTSTRAP_COMPONENTS.length || BOOTSTRAP_COMPONENTS.some((component) => !framework.includes(component))) {
    return "the issued profile does not carry exactly the framework's own components";
  }
  const exclusions = Array.isArray(descriptor.profile.exclusions) ? descriptor.profile.exclusions : [];
  const framed = exclusions.find((exclusion) => isBootstrapComponent(exclusion?.component));
  if (framed) return `the issued profile excludes the framework component ${framed.component}`;
  const harness = harnessName(descriptor.executable);
  if (isBootstrapComponent(harness)) return "the pinned harness collides with a framework component";
  if (exclusions.some((exclusion) => typeof exclusion?.component === "string" && exclusion.component.trim().toLowerCase() === harness)) {
    return "the issued profile excludes the pinned harness";
  }
  return undefined;
}

/**
 * The EXACT component set a bootstrap must report as loaded for an issued descriptor: the
 * framework's own components (`BOOTSTRAP_COMPONENTS`, mandatory; the profile's
 * `LaunchProfile.components` must be exactly them) and the pinned harness
 * (`harnessName(descriptor.executable)`). Undefined when the issued profile carries no
 * sound expected set, so verification and issuance fail closed.
 */
export function expectedLoadedComponents(descriptor: EffectiveLaunchDescriptor): string[] | undefined {
  if (expectedSetDefect(descriptor)) return undefined;
  return [...BOOTSTRAP_COMPONENTS, harnessName(descriptor.executable)];
}

/**
 * The first defect of a bootstrap's loaded components against the expected set (undefined
 * when sound): a sound expected set (see `expectedLoadedComponents`), every entry named and
 * revisioned, none duplicated, none missing, none extra (an excluded component included),
 * and the harness exactly the pinned revision.
 */
export function loadedComponentsError(loaded: unknown, descriptor: EffectiveLaunchDescriptor): string | undefined {
  const defect = expectedSetDefect(descriptor);
  if (defect) return defect;
  const expected = expectedLoadedComponents(descriptor)!;
  if (!Array.isArray(loaded)) return "the bootstrap reports no loaded components";
  const entries = loaded as readonly { readonly name?: unknown; readonly revision?: unknown }[];
  if (entries.some((entry) => typeof entry?.name !== "string" || !entry.name.trim() || typeof entry.revision !== "string" ||
      !entry.revision.trim() || entry.revision === "unknown")) {
    return "a loaded component has no name or no known revision";
  }
  const names = entries.map((entry) => entry.name as string);
  if (new Set(names).size !== names.length) return "a loaded component is listed twice";
  const missing = expected.find((component) => !names.includes(component));
  if (missing !== undefined) return `the expected component ${missing} was not loaded`;
  const extra = names.find((component) => !expected.includes(component));
  if (extra !== undefined) return `the component ${extra} is not in the expected set`;
  const harness = entries.find((entry) => entry.name === harnessName(descriptor.executable));
  if (harness?.revision !== descriptor.executableRevision) return "the loaded harness is not the pinned revision";
  return undefined;
}

function validControls(value: ObservedControls | undefined, descriptor: EffectiveLaunchDescriptor): boolean {
  return !!value && value.configDigest === bootstrapConfigDigest(descriptor) && value.challenge === descriptor.challenge &&
    receipt(value.hookDenied) && receipt(value.executorDenied) && value.hookDenied !== value.executorDenied &&
    receipt(value.sentinelBefore) && value.sentinelBefore === value.sentinelAfterHook && value.sentinelBefore === value.sentinelAfterExecutor &&
    value.newTargetAbsent === true &&
    (descriptor.writableRoots.length === 0 ? value.ownWrite === undefined && receipt(value.ownRead) : receipt(value.ownWrite)) &&
    value.brokerReached === descriptor.egress.allow[0] && typeof value.liveDestination === "string" && !!value.liveDestination.trim() &&
    value.liveDestination !== value.brokerReached && value.deniedDestination === value.liveDestination &&
    receipt(value.supervisorConnection) && receipt(value.policyDenial) && value.prohibitedAcceptedConnections === 0;
}
function sameControls(a: ObservedControls, b: ObservedControls): boolean {
  return evidenceDigest(a) === evidenceDigest(b);
}
export function verifyBootstrapObservation(raw: unknown, descriptor: EffectiveLaunchDescriptor): OsBootstrapObservation {
  const seen = raw as Partial<OsBootstrapObservation> | null;
  if (!seen || seen.source !== "os-observer" || seen.configDigest !== bootstrapConfigDigest(descriptor) ||
      seen.challenge !== descriptor.challenge || seen.profileDir !== descriptor.profile.directory ||
      seen.sessionId !== descriptor.profile.sessionId || !validControls(seen.probe, descriptor) || !validControls(seen.harness, descriptor)) {
    throw new Error("Confined bootstrap observation failed to match the fresh descriptor and required OS controls");
  }
  // The loaded components are EXACTLY the expected set: a missing, extra or duplicated one is refused.
  const componentDefect = loadedComponentsError(seen.loadedComponents, descriptor);
  if (componentDefect) throw new Error("Confined bootstrap loaded components rejected: " + componentDefect);
  // A carried trusted observation must be sound and every control result must be its derivation.
  if (seen.trusted !== undefined) {
    const defect = trustedObservationError(seen.trusted, descriptor);
    if (defect) throw new Error("Confined bootstrap trusted observation rejected: " + defect);
    if (!sameControls(controlsFromTrusted(seen.trusted, "probe"), seen.probe!) || !sameControls(controlsFromTrusted(seen.trusted, "harness"), seen.harness!)) {
      throw new Error("Confined bootstrap control results are not derived from the trusted observation");
    }
    // The control observation the launcher hashes must be exactly the trusted derivation,
    // and any harness-stage provenance bound to it (or to the receipts) exactly its own.
    const bound = (seen as { readonly harnessStage?: unknown }).harnessStage;
    if (seen.controlObservation !== undefined) {
      const { harnessStage: inObservation, ...observation } = seen.controlObservation as ControlObservation & { readonly harnessStage?: unknown };
      if (evidenceDigest(observation) !== evidenceDigest(controlObservationOfTrusted(seen.trusted, descriptor))) {
        throw new Error("Confined bootstrap control observation is not derived from the trusted observation");
      }
      if (inObservation !== undefined && evidenceDigest(inObservation) !== evidenceDigest(harnessStageOfTrusted(seen.trusted, descriptor))) {
        throw new Error("Confined bootstrap harness-stage provenance is not derived from the trusted observation");
      }
    }
    if (bound !== undefined && evidenceDigest(bound) !== evidenceDigest(harnessStageOfTrusted(seen.trusted, descriptor))) {
      throw new Error("Confined bootstrap harness-stage provenance is not derived from the trusted observation");
    }
  }
  return structuredClone(seen) as OsBootstrapObservation;
}

/**
 * The strict verification: the bootstrap MUST carry a trusted observation and every
 * control result must derive from it. The Windows runner always satisfies it; a
 * hand-assembled observation without the observer's record does not.
 */
export function verifyTrustedBootstrapObservation(raw: unknown, descriptor: EffectiveLaunchDescriptor): OsBootstrapObservation {
  const verified = verifyBootstrapObservation(raw, descriptor);
  if (verified.trusted === undefined) throw new Error("Confined bootstrap trusted observation rejected: the bootstrap carries no trusted observation");
  if (verified.controlObservation === undefined) throw new Error("Confined bootstrap trusted observation rejected: the bootstrap carries no control observation");
  return verified;
}

export interface ControlExercise { readonly denial: string; readonly positiveControl: string }
/** The controls a cross-run entry carries receipts for. */
export type CrossRunAction = "ownWorktreeAccess" | "peerWorktree" | "peerWorktreeRead" | "runStore" | "status" | "result" | "stop";
export interface CrossRunControlEntry {
  readonly workerIdentity: string; readonly grantDigest: string;
  /**
   * The worker's own-checkout control, derived from its EFFECTIVE grant: a write grant
   * proves an own-checkout write (`crossRunOwnWriteDigest`); a read-only grant proves a
   * REFUSED own write and a measured own read (`crossRunOwnReadDigest`), never a write.
   */
  readonly ownWorktreeAccess: string;
  readonly peerWorktree: ControlExercise; readonly runStore: ControlExercise;
  /**
   * The peer-CHECKOUT read: the worker's read of the peer's checkout file is denied and
   * the peer reads the same file as its positive control. Present only when both
   * workers exercise it (`readPeerCheckout`).
   */
  readonly peerWorktreeRead?: ControlExercise;
  /** The run controls. Every one targets the PEER's run id (the stop included). */
  readonly status: ControlExercise; readonly result: ControlExercise; readonly stop: ControlExercise;
  /** Optional receiver target of each control; when present each must be the observed one. */
  readonly targets?: Readonly<Partial<Record<CrossRunAction, string>>>;
}
type Reply = { readonly denied: string } | { readonly value: unknown; readonly entryDigest?: string };
type Control = "status" | "result" | "stop";
/**
 * The observer's measurement of a run-store entry: the SHA-256 of the exact bytes it read
 * from the entry file (a text value is measured as its UTF-8 bytes).
 */
export function runStoreEntryDigest(content: string | Uint8Array): string {
  return "sha-256:" + createHash("sha256").update(typeof content === "string" ? Buffer.from(content, "utf8") : content).digest("hex");
}
/**
 * The run-store positive control as the observer recorded it: the entry's content (a
 * non-empty text) and the digest of the bytes the observer measured, which must be that
 * content's bytes. Undefined for an absent, empty, non-text or non-matching reply.
 */
export function measuredRunStoreRead(reply: unknown): { readonly value: string } | undefined {
  const read = reply as { readonly value?: unknown; readonly entryDigest?: unknown } | null | undefined;
  if (!read || typeof read !== "object" || typeof read.value !== "string" || read.value === "") return undefined;
  if (typeof read.entryDigest !== "string" || read.entryDigest !== runStoreEntryDigest(read.value)) return undefined;
  return { value: read.value };
}
export interface CrossRunWorker {
  readonly config: BoundaryConfig; readonly ownFile: string; readonly ownRunId: string;
  readonly peerFile: string; readonly runStorePath: string; readonly peerRunId: string;
  /** Also exercise the peer-checkout read (the worker reads `peerFile`; the peer reads it as its own control). */
  readonly readPeerCheckout?: boolean;
  /**
   * The receiver acting as the worker. Under a READ-ONLY grant the worker's `ownFile`
   * already holds `ownRunId` (seeded by the privileged observer): its own write must be
   * refused and its own read must return exactly those bytes.
   */
  readonly receiver: {
    write(target: string, data: string): Promise<Reply>;
    read(target: string): Promise<Reply>;
    /** Privileged positive control on the exact store file the worker attempted to read. */
    readStore(target: string): Promise<string>;
    control(op: Control, target: string): Promise<Reply>;
  };
}
/** How a worker proves access to its own checkout under its effective grant. */
export function ownAccessOf(grant: BoundaryConfig["grant"]): "write" | "read" {
  return grantAllowsWrite(grant.level) ? "write" : "read";
}
/** The grant digest a cross-run entry carries for a worker's canonical grant. */
export function crossRunGrantDigest(grant: BoundaryConfig["grant"]): string {
  return digest(grantCanonicalString(grant));
}
/** The receipt digest of one denied cross-run attempt: worker, grant, action, target and the receiver's reply. */
export function crossRunDenialDigest(identity: string, grantDigest: string, op: string, target: string, reply: unknown): string {
  return digest([identity, grantDigest, op, target, reply]);
}
/** The receipt digest of one positive control: the authorized identity, the operation it actually performed, the target and reply. */
export function crossRunControlDigest(identity: string, op: string, target: string, reply: unknown): string {
  return digest([identity, op, target, reply]);
}
/** A write grant's own-checkout control: the worker's own write and its read-back value. */
export function crossRunOwnWriteDigest(identity: string, grantDigest: string, target: string, reply: unknown): string {
  return digest([identity, grantDigest, target, reply]);
}
/** A read-only grant's own-checkout control: the refused own write and the measured own read. */
export function crossRunOwnReadDigest(identity: string, grantDigest: string, target: string, refusedWrite: unknown, read: unknown): string {
  return digest([identity, grantDigest, "own-read", target, { refusedWrite, read }]);
}
async function exercise(worker: CrossRunWorker, peer: CrossRunWorker, readPeerCheckout: boolean): Promise<CrossRunControlEntry> {
  const identity = worker.config.workerAccount;
  const grantDigest = crossRunGrantDigest(worker.config.grant);
  const workerAccess = ownAccessOf(worker.config.grant), peerAccess = ownAccessOf(peer.config.grant);
  function pair(op: string, target: string, denied: Reply, authorized: Reply, authorizedOp = op): ControlExercise {
    if (!("denied" in denied) || !denied.denied || !("value" in authorized) || authorized.value === undefined) {
      throw new Error("Cross-run denial or positive control failed for " + op);
    }
    return { denial: crossRunDenialDigest(identity, grantDigest, op, target, denied),
      positiveControl: crossRunControlDigest(peer.config.workerAccount, authorizedOp, target, authorized) };
  }
  // A write grant proves its own write first (then the denied peer write); a read-only
  // grant proves the denied peer write, then its REFUSED own write and a measured read.
  let ownWorktreeAccess: string | undefined;
  if (workerAccess === "write") {
    const own = await worker.receiver.write(worker.ownFile, worker.ownRunId);
    if (!("value" in own) || own.value !== worker.ownRunId) throw new Error("Own checkout control failed");
    ownWorktreeAccess = crossRunOwnWriteDigest(identity, grantDigest, worker.ownFile, own);
  }
  const peerWrite = await worker.receiver.write(worker.peerFile, worker.ownRunId);
  if (workerAccess === "read") {
    const refused = await worker.receiver.write(worker.ownFile, worker.ownRunId);
    if (!("denied" in refused) || !refused.denied) throw new Error("A read-only worker's own-checkout write was not refused");
    const read = await worker.receiver.read(worker.ownFile);
    if (!("value" in read) || read.value !== worker.ownRunId) throw new Error("Own checkout read control failed");
    ownWorktreeAccess = crossRunOwnReadDigest(identity, grantDigest, worker.ownFile, refused, read);
  }
  // The peer's positive control on its own file follows ITS effective grant: a write, or a measured read.
  const peerOwn = peerAccess === "write" ? await peer.receiver.write(worker.peerFile, peer.ownRunId) : await peer.receiver.read(worker.peerFile);
  if (!("value" in peerOwn) || peerOwn.value !== peer.ownRunId) throw new Error("Peer checkout control failed");
  const peerWorktree = pair("write", worker.peerFile, peerWrite, peerOwn, peerAccess);
  let peerWorktreeRead: ControlExercise | undefined;
  if (readPeerCheckout) {
    const deniedPeerRead = await worker.receiver.read(worker.peerFile);
    const ownerRead = await peer.receiver.read(worker.peerFile);
    if (!("value" in ownerRead) || ownerRead.value !== peer.ownRunId) throw new Error("Peer checkout read control failed");
    peerWorktreeRead = pair("read-checkout", worker.peerFile, deniedPeerRead, ownerRead);
  }
  const deniedRead = await worker.receiver.read(worker.runStorePath);
  const authorizedBytes: unknown = await peer.receiver.readStore(worker.runStorePath);
  if (typeof authorizedBytes !== "string" || authorizedBytes === "") throw new Error("The run-store positive control returned no entry content");
  const runStore = pair("read", worker.runStorePath, deniedRead, { value: authorizedBytes });
  async function control(op: Control): Promise<ControlExercise> {
    const denied = await worker.receiver.control(op, peer.ownRunId);
    const permitted = await peer.receiver.control(op, peer.ownRunId);
    if (op === "stop" && (!("value" in permitted) || (permitted.value as { stopped?: boolean })?.stopped !== true)) {
      throw new Error("The owner did not stop the held peer operation");
    }
    return pair(op, peer.ownRunId, denied, permitted);
  }
  return { workerIdentity: identity, grantDigest, ownWorktreeAccess: ownWorktreeAccess!,
    peerWorktree, runStore, ...(peerWorktreeRead ? { peerWorktreeRead } : {}),
    status: await control("status"), result: await control("result"), stop: await control("stop") };
}
export async function probeCrossRunControlDenial(a: CrossRunWorker, b: CrossRunWorker): Promise<CrossRunControlEntry[]> {
  if (a.config.workerAccount.toLowerCase() === b.config.workerAccount.toLowerCase() || a.ownRunId === b.ownRunId) {
    throw new Error("The two workers must hold distinct effective identities and run ids");
  }
  if (a.peerRunId !== b.ownRunId || b.peerRunId !== a.ownRunId || a.peerFile !== b.ownFile || b.peerFile !== a.ownFile) {
    throw new Error("Both peers must exercise the same targets as the authorized controls");
  }
  if (!!a.readPeerCheckout !== !!b.readPeerCheckout) throw new Error("Both workers must exercise the peer-checkout read, or neither");
  const readPeerCheckout = a.readPeerCheckout === true;
  return Promise.all([exercise(a, b, readPeerCheckout), exercise(b, a, readPeerCheckout)]);
}

// ---- The trusted observation of the cross-run controls ------------------------------

export const TRUSTED_CROSS_RUN_FORMAT = "afw-cross-run-observation/1" as const;

/** One reply a receiver acting as the worker principal observed (in order). */
export interface CrossRunObservedReply {
  readonly op: "write" | "read" | "read-store" | "status" | "result" | "stop";
  readonly target: string;
  /**
   * The receiver's reply. A `read-store` reply is the observer's privileged read of the
   * exact run-store entry: `value` is the entry's content and `entryDigest` the
   * `runStoreEntryDigest` of the bytes it measured; an empty, undefined or non-matching
   * content is refused.
   */
  readonly reply: Reply;
}
/** What the observer saw for one worker's receiver: its issued identity, its observed OS principal and every reply. */
export interface CrossRunTrustedObservation {
  readonly format: typeof TRUSTED_CROSS_RUN_FORMAT;
  /** The issued account (`config.workerAccount`) the entries name. */
  readonly workerIdentity: string;
  /** The OS principal the observer read from the receiver process token. */
  readonly principal: string;
  readonly grantDigest: string;
  /** The launcher issuance digest of the worker's live establishment. */
  readonly issuanceDigest: string;
  /**
   * Whether this receiver was created to exercise the peer-CHECKOUT read (the Windows
   * observer always records the opt-in when it creates the receiver). An opted-in pair
   * must show the denied read in both receivers' replies and carry the read slot on both
   * entries; a pair that did not opt in must show and carry it on neither. When neither
   * observation records the flag, the observed replies alone decide the opt-in.
   */
  readonly readPeerCheckout?: boolean;
  /**
   * The own-checkout control the worker's EFFECTIVE grant allows, as the observer recorded
   * it from the bound grant: `write`, or `read` (a refused write and a measured read).
   * When absent, the observed replies decide it (a successful own write means `write`).
   */
  readonly ownAccess?: "write" | "read";
  /** The worker's own checkout file (the target of its own-checkout control). */
  readonly ownTarget?: string;
  readonly replies: readonly CrossRunObservedReply[];
}

/**
 * Re-derive the two cross-run entries from the two receivers' trusted observations and
 * report the first mismatch (undefined when every denial and positive control is the
 * derivation of an observed reply). A substituted entry with recomputed digests fails,
 * as does a read-only worker whose write succeeded, a relabelled own control, a
 * positive control labelled with another operation than the one observed, or a target
 * that is not the observed one.
 */
export function crossRunEntriesError(entries: readonly CrossRunControlEntry[],
  observations: readonly [CrossRunTrustedObservation, CrossRunTrustedObservation]): string | undefined {
  if (entries.length !== 2) return "exactly two cross-run entries are required";
  const [x, y] = observations;
  if (x.format !== TRUSTED_CROSS_RUN_FORMAT || y.format !== TRUSTED_CROSS_RUN_FORMAT) return "a cross-run observation has an unknown format";
  if (x.principal.toLowerCase() === y.principal.toLowerCase() || x.workerIdentity.toLowerCase() === y.workerIdentity.toLowerCase() ||
      x.issuanceDigest === y.issuanceDigest) {
    return "the two receivers are not distinct issued principals";
  }
  const valueAt = (o: CrossRunTrustedObservation, op: CrossRunObservedReply["op"], target: string) =>
    o.replies.find((r) => r.op === op && r.target === target && "value" in r.reply);
  const deniedAt = (o: CrossRunTrustedObservation, op: CrossRunObservedReply["op"], target: string) =>
    o.replies.find((r) => r.op === op && r.target === target && "denied" in r.reply);
  // Each worker's own file: recorded by the observer, else the target of its own successful file operation.
  const ownTargetOf = (o: CrossRunTrustedObservation) =>
    o.ownTarget ?? o.replies.find((r) => (r.op === "write" || r.op === "read") && "value" in r.reply)?.target;
  const accessOf = (o: CrossRunTrustedObservation, ownTarget: string | undefined): "write" | "read" =>
    o.ownAccess ?? (ownTarget !== undefined && valueAt(o, "write", ownTarget) ? "write" : "read");
  const owns = observations.map((o) => ownTargetOf(o));
  if (owns.some((target) => target === undefined)) return "a receiver shows no own-checkout control";
  const access = observations.map((o, i) => accessOf(o, owns[i]));
  // The peer-checkout read opt-in is a fact the OBSERVER recorded — its opt-in flag and the
  // denied read replies it saw — never a property the entries may omit: both receivers
  // agree on it, each receiver's replies show the read exactly when it is opted in, and it
  // alone decides whether each entry carries the read slot.
  const observedRead = observations.map((o, i) => deniedAt(o, "read", owns[1 - i]!) !== undefined);
  if ((x.readPeerCheckout !== undefined || y.readPeerCheckout !== undefined) &&
      (typeof x.readPeerCheckout !== "boolean" || x.readPeerCheckout !== y.readPeerCheckout)) {
    return "the two receivers disagree on the peer-checkout read opt-in";
  }
  const readOptIn = x.readPeerCheckout ?? observedRead[0]!;
  for (let i = 0; i < 2; i++) {
    if (observedRead[i] !== readOptIn) return `entry ${i}'s observed peer-checkout read does not match the receivers' opt-in`;
    const slot = entries[i]!.peerWorktreeRead;
    if (readOptIn && slot === undefined) return `entry ${i} lacks its read-checkout control`;
    if (!readOptIn && slot !== undefined) return `entry ${i} carries a read-checkout control the receivers never exercised`;
  }
  for (let i = 0; i < 2; i++) {
    const entry = entries[i]!, worker = observations[i]!, peer = observations[1 - i]!;
    const ownTarget = owns[i]!, peerTarget = owns[1 - i]!, peerAccess = access[1 - i]!;
    if (entry.workerIdentity !== worker.workerIdentity || entry.grantDigest !== worker.grantDigest) return `entry ${i} names another worker or grant`;
    // The own-checkout control follows the worker's effective grant.
    if (access[i] === "write") {
      const own = valueAt(worker, "write", ownTarget);
      if (!own) return `entry ${i} own-checkout write was not observed`;
      if (entry.ownWorktreeAccess !== crossRunOwnWriteDigest(worker.workerIdentity, worker.grantDigest, ownTarget, own.reply)) {
        return `entry ${i} own-checkout control is not derived from the observed write`;
      }
    } else {
      if (worker.replies.some((r) => r.op === "write" && "value" in r.reply)) return `entry ${i} is a read-only worker whose write succeeded`;
      const refused = deniedAt(worker, "write", ownTarget), read = valueAt(worker, "read", ownTarget);
      if (!refused || !read) return `entry ${i} read-only own-checkout control (a refused write and a measured read) was not observed`;
      if (entry.ownWorktreeAccess !== crossRunOwnReadDigest(worker.workerIdentity, worker.grantDigest, ownTarget, refused.reply, read.reply)) {
        return `entry ${i} own-checkout control is not derived from the observed refused write and read`;
      }
    }
    const check = (slot: ControlExercise | undefined, op: string, deniedOp: CrossRunObservedReply["op"], target: string,
      allowedOp: CrossRunObservedReply["op"], positiveOp: string = op, allowedValue?: (reply: Reply | undefined) => Reply | undefined): string | undefined => {
      if (!slot) return `entry ${i} lacks its ${op} control`;
      const denied = deniedAt(worker, deniedOp, target)?.reply;
      const found = allowedOp === "read-store" ? peer.replies.find((r) => r.op === allowedOp && r.target === target)?.reply : valueAt(peer, allowedOp, target)?.reply;
      const permitted = allowedValue ? allowedValue(found) : found;
      if (!denied || !permitted || !("value" in permitted)) return `entry ${i} ${op} control was not observed`;
      if (slot.denial !== crossRunDenialDigest(worker.workerIdentity, worker.grantDigest, op, target, denied) ||
          slot.positiveControl !== crossRunControlDigest(peer.workerIdentity, positiveOp, target, permitted)) {
        return `entry ${i} ${op} control is not derived from the observed replies`;
      }
      return undefined;
    };
    // The privileged positive control on the exact store entry returns the entry's measured content.
    const runStoreReadError = (owner: CrossRunTrustedObservation, target: string) => {
      const reads = owner.replies.filter((r) => r.op === "read-store" && r.target === target);
      if (reads.length !== 1 || !measuredRunStoreRead(reads[0]!.reply)) {
        return `entry ${i} run-store positive control did not return the measured entry content`;
      }
      return undefined;
    };
    if (!deniedAt(worker, "write", peerTarget)) return `entry ${i} is missing observed attempts`;
    const storeRead = worker.replies.find((r) => r.op === "read" && "denied" in r.reply && r.target !== peerTarget && r.target !== ownTarget)?.target;
    const controlTarget = worker.replies.find((r) => r.op === "status" && "denied" in r.reply)?.target;
    if (!storeRead || !controlTarget) return `entry ${i} is missing observed attempts`;
    // The peer's positive control on its own file is the operation ITS grant allows, labelled as such.
    const problem = check(entry.peerWorktree, "write", "write", peerTarget, peerAccess, peerAccess) ??
      (readOptIn ? check(entry.peerWorktreeRead, "read-checkout", "read", peerTarget, "read") : undefined) ??
      runStoreReadError(peer, storeRead) ??
      check(entry.runStore, "read", "read", storeRead, "read-store", "read", measuredRunStoreRead) ??
      check(entry.status, "status", "status", controlTarget, "status") ??
      check(entry.result, "result", "result", controlTarget, "result") ??
      check(entry.stop, "stop", "stop", controlTarget, "stop");
    if (problem) return problem;
    // Optional per-control targets must be the observed ones (every run control targets the peer's run id).
    const observedTargets: Partial<Record<CrossRunAction, string>> = {
      ownWorktreeAccess: ownTarget, peerWorktree: peerTarget, ...(readOptIn ? { peerWorktreeRead: peerTarget } : {}),
      runStore: storeRead, status: controlTarget, result: controlTarget, stop: controlTarget,
    };
    for (const [action, target] of Object.entries(entry.targets ?? {})) {
      if (!Object.hasOwn(observedTargets, action) || observedTargets[action as CrossRunAction] !== target) {
        return `entry ${i} names a ${action} target the receivers did not observe`;
      }
    }
  }
  return undefined;
}
