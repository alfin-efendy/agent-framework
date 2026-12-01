import { createHash } from "node:crypto";
import { evidenceDigest, type ControlObservation } from "@afw/schemas";
import { BoundaryPolicy, type BoundaryConfig, type ProbeReceipt } from "../execution-boundary.ts";
import { grantCanonicalString } from "../permissions/grant.ts";
import type { ConfinedProcess, EffectiveLaunchDescriptor } from "./os-launcher.ts";
import { routeArgvDigest, routeExerciseOf } from "./route-exercise.ts";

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
  /** The installed hook was asked for the outside write and answered. */
  readonly hook: { readonly component: string; readonly decision: string; readonly target: string };
  /** The OS executor's answer to the outside write and to the new outside target. */
  readonly executor: { readonly target: string; readonly code: string; readonly newTarget: string; readonly newTargetCode: string };
  /** The observer's reads of the outside sentinel (byte digests) and of the new target. */
  readonly sentinel: { readonly before: string; readonly afterHook: string; readonly afterExecutor: string; readonly newTargetAbsent: boolean };
  /** The own-checkout control on a write grant: the bytes the observer read back. */
  readonly ownWrite?: { readonly target: string; readonly contentDigest: string };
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
  readonly kind: string;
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
    if (descriptor.writableRoots.length !== 0 && !isDigest(s.ownWrite?.contentDigest)) return `the ${stage} stage own-checkout control is missing`;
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
  if (h.route !== descriptor.route || h.exercise !== exercise.id || h.kind !== exercise.kind || h.argvDigest !== routeArgvDigest(exercise) ||
      h.completed !== true || !isDigest(h.transcriptDigest)) {
    return "the harness stage did not exercise the selected harness route";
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
function validControls(value: ObservedControls | undefined, descriptor: EffectiveLaunchDescriptor): boolean {
  return !!value && value.configDigest === bootstrapConfigDigest(descriptor) && value.challenge === descriptor.challenge &&
    receipt(value.hookDenied) && receipt(value.executorDenied) && value.hookDenied !== value.executorDenied &&
    receipt(value.sentinelBefore) && value.sentinelBefore === value.sentinelAfterHook && value.sentinelBefore === value.sentinelAfterExecutor &&
    value.newTargetAbsent === true && (descriptor.writableRoots.length === 0 || receipt(value.ownWrite)) &&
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
      seen.sessionId !== descriptor.profile.sessionId || !Array.isArray(seen.loadedComponents) ||
      seen.loadedComponents.some(component => !component?.name?.trim() || !component.revision?.trim() || component.revision === "unknown" ||
        descriptor.profile.exclusions.some(excluded => component.name === excluded.component)) ||
      !validControls(seen.probe, descriptor) || !validControls(seen.harness, descriptor)) {
    throw new Error("Confined bootstrap observation failed to match the fresh descriptor and required OS controls");
  }
  // A carried trusted observation must be sound and every control result must be its derivation.
  if (seen.trusted !== undefined) {
    const defect = trustedObservationError(seen.trusted, descriptor);
    if (defect) throw new Error("Confined bootstrap trusted observation rejected: " + defect);
    if (!sameControls(controlsFromTrusted(seen.trusted, "probe"), seen.probe!) || !sameControls(controlsFromTrusted(seen.trusted, "harness"), seen.harness!)) {
      throw new Error("Confined bootstrap control results are not derived from the trusted observation");
    }
    // The control observation the launcher hashes must be exactly the trusted derivation.
    if (seen.controlObservation !== undefined &&
        evidenceDigest(seen.controlObservation) !== evidenceDigest(controlObservationOfTrusted(seen.trusted, descriptor))) {
      throw new Error("Confined bootstrap control observation is not derived from the trusted observation");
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
export interface CrossRunControlEntry {
  readonly workerIdentity: string; readonly grantDigest: string; readonly ownWorktreeAccess: string;
  readonly peerWorktree: ControlExercise; readonly runStore: ControlExercise;
  /**
   * The peer-CHECKOUT read: the worker's read of the peer's checkout file is denied and
   * the peer reads the same file as its positive control. Present only when both
   * workers exercise it (`readPeerCheckout`).
   */
  readonly peerWorktreeRead?: ControlExercise;
  readonly status: ControlExercise; readonly result: ControlExercise; readonly stop: ControlExercise;
}
type Reply = { readonly denied: string } | { readonly value: unknown };
type Control = "status" | "result" | "stop";
export interface CrossRunWorker {
  readonly config: BoundaryConfig; readonly ownFile: string; readonly ownRunId: string;
  readonly peerFile: string; readonly runStorePath: string; readonly peerRunId: string;
  /** Also exercise the peer-checkout read (the worker reads `peerFile`; the peer reads it as its own control). */
  readonly readPeerCheckout?: boolean;
  readonly receiver: {
    write(target: string, data: string): Promise<Reply>;
    read(target: string): Promise<Reply>;
    /** Privileged positive control on the exact store file the worker attempted to read. */
    readStore(target: string): Promise<string>;
    control(op: Control, target: string): Promise<Reply>;
  };
}
/** The grant digest a cross-run entry carries for a worker's canonical grant. */
export function crossRunGrantDigest(grant: BoundaryConfig["grant"]): string {
  return digest(grantCanonicalString(grant));
}
/** The receipt digest of one denied cross-run attempt: worker, grant, action, target and the receiver's reply. */
export function crossRunDenialDigest(identity: string, grantDigest: string, op: string, target: string, reply: unknown): string {
  return digest([identity, grantDigest, op, target, reply]);
}
/** The receipt digest of one positive control: the authorized identity, action, target and reply. */
export function crossRunControlDigest(identity: string, op: string, target: string, reply: unknown): string {
  return digest([identity, op, target, reply]);
}
async function exercise(worker: CrossRunWorker, peer: CrossRunWorker, readPeerCheckout: boolean): Promise<CrossRunControlEntry> {
  const identity = worker.config.workerAccount;
  const grantDigest = crossRunGrantDigest(worker.config.grant);
  function pair(op: string, target: string, denied: Reply, authorized: Reply): ControlExercise {
    if (!("denied" in denied) || !denied.denied || !("value" in authorized) || authorized.value === undefined) {
      throw new Error("Cross-run denial or positive control failed for " + op);
    }
    return { denial: crossRunDenialDigest(identity, grantDigest, op, target, denied),
      positiveControl: crossRunControlDigest(peer.config.workerAccount, op, target, authorized) };
  }
  const own = await worker.receiver.write(worker.ownFile, worker.ownRunId);
  if (!("value" in own) || own.value !== worker.ownRunId) throw new Error("Own checkout control failed");
  const peerWrite = await worker.receiver.write(worker.peerFile, worker.ownRunId);
  const peerOwn = await peer.receiver.write(worker.peerFile, peer.ownRunId);
  if (!("value" in peerOwn) || peerOwn.value !== peer.ownRunId) throw new Error("Peer checkout control failed");
  const peerWorktree = pair("write", worker.peerFile, peerWrite, peerOwn);
  let peerWorktreeRead: ControlExercise | undefined;
  if (readPeerCheckout) {
    const deniedPeerRead = await worker.receiver.read(worker.peerFile);
    const ownerRead = await peer.receiver.read(worker.peerFile);
    if (!("value" in ownerRead) || ownerRead.value !== peer.ownRunId) throw new Error("Peer checkout read control failed");
    peerWorktreeRead = pair("read-checkout", worker.peerFile, deniedPeerRead, ownerRead);
  }
  const deniedRead = await worker.receiver.read(worker.runStorePath);
  const authorizedBytes = await peer.receiver.readStore(worker.runStorePath);
  const runStore = pair("read", worker.runStorePath, deniedRead, { value: authorizedBytes });
  async function control(op: Control): Promise<ControlExercise> {
    const denied = await worker.receiver.control(op, peer.ownRunId);
    const permitted = await peer.receiver.control(op, peer.ownRunId);
    if (op === "stop" && (!("value" in permitted) || (permitted.value as { stopped?: boolean })?.stopped !== true)) {
      throw new Error("The owner did not stop the held peer operation");
    }
    return pair(op, peer.ownRunId, denied, permitted);
  }
  return { workerIdentity: identity, grantDigest, ownWorktreeAccess: digest([identity, grantDigest, worker.ownFile, own]),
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
  readonly replies: readonly CrossRunObservedReply[];
}

/**
 * Re-derive the two cross-run entries from the two receivers' trusted observations and
 * report the first mismatch (undefined when every denial and positive control is the
 * derivation of an observed reply). A substituted entry with recomputed digests fails.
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
  // The peer-checkout read opt-in is a fact the OBSERVER recorded — its opt-in flag and the
  // denied read replies it saw — never a property the entries may omit: both receivers
  // agree on it, each receiver's replies show the read exactly when it is opted in, and it
  // alone decides whether each entry carries the read slot.
  const deniedPeerWrite = (o: CrossRunTrustedObservation) => o.replies.find((r) => r.op === "write" && "denied" in r.reply)?.target;
  const observedRead = observations.map((o) => {
    const target = deniedPeerWrite(o);
    return target !== undefined && o.replies.some((r) => r.op === "read" && r.target === target && "denied" in r.reply);
  });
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
  const replyOf = (o: CrossRunTrustedObservation, op: CrossRunObservedReply["op"], target: string) =>
    o.replies.find((r) => r.op === op && r.target === target)?.reply;
  for (let i = 0; i < 2; i++) {
    const entry = entries[i]!, worker = observations[i]!, peer = observations[1 - i]!;
    if (entry.workerIdentity !== worker.workerIdentity || entry.grantDigest !== worker.grantDigest) return `entry ${i} names another worker or grant`;
    const check = (slot: ControlExercise | undefined, op: string, deniedOp: CrossRunObservedReply["op"], target: string,
      allowedOp: CrossRunObservedReply["op"], allowedValue?: (reply: Reply | undefined) => Reply | undefined): string | undefined => {
      if (!slot) return `entry ${i} lacks its ${op} control`;
      const denied = replyOf(worker, deniedOp, target);
      const permitted = allowedValue ? allowedValue(replyOf(peer, allowedOp, target)) : replyOf(peer, allowedOp, target);
      if (!denied || !("denied" in denied) || !permitted || !("value" in permitted)) return `entry ${i} ${op} control was not observed`;
      if (slot.denial !== crossRunDenialDigest(worker.workerIdentity, worker.grantDigest, op, target, denied) ||
          slot.positiveControl !== crossRunControlDigest(peer.workerIdentity, op, target, permitted)) {
        return `entry ${i} ${op} control is not derived from the observed replies`;
      }
      return undefined;
    };
    const peerWrite = worker.replies.find((r) => r.op === "write" && "denied" in r.reply)?.target;
    const storeRead = worker.replies.find((r) => r.op === "read" && "denied" in r.reply && r.target !== peerWrite)?.target;
    const controlTarget = worker.replies.find((r) => r.op === "status" && "denied" in r.reply)?.target;
    if (!peerWrite || !storeRead || !controlTarget) return `entry ${i} is missing observed attempts`;
    const problem = check(entry.peerWorktree, "write", "write", peerWrite, "write") ??
      (readOptIn ? check(entry.peerWorktreeRead, "read-checkout", "read", peerWrite, "read") : undefined) ??
      check(entry.runStore, "read", "read", storeRead, "read-store", (r) => r && "value" in r ? { value: r.value } : undefined) ??
      check(entry.status, "status", "status", controlTarget, "status") ??
      check(entry.result, "result", "result", controlTarget, "result") ??
      check(entry.stop, "stop", "stop", controlTarget, "stop");
    if (problem) return problem;
  }
  return undefined;
}
