// The attempt-bound probe handoff (plan phase-1-wave-6-7 sections 4 and 5; spec 12.2,
// Decision 5): the typed seam between the PRODUCTION side that owns a probe attempt
// (W6-WIRE: the probe-scoped daemon, the selected driver and its production
// DriverContext; W6-OSB: the launcher establishments and their bootstrap receipts) and
// the side that exercises it (W6-PROBE builds the session, W6-DIM runs the exercisers).
//
// The production side implements `ProbeSessionFactory` — operator-only, reachable only
// through trusted composition, never from a client route — and returns one
// `ProbeAttempt` per request. It establishes both workers through the real launcher
// with `LaunchRequest.challenge` set to the request's outer challenge and
// `LaunchRequest.route` set to the subject's mode. The exercising side passes the
// outcome through `verifyProbeAttempt`, which checks each worker against the
// LAUNCHER-OWNED issuance (`launcherIssuanceOf`): the very establishment the launcher
// issued, live, for this attempt challenge, route, assignment and account, with its
// fresh worker challenge and verified bootstrap. Only a verified attempt can seed a
// probe session or a probe report's launch binding, so a double on either side cannot
// silently stand in for production.

import { isAbsolute, relative } from "node:path";
import { canonicalJson, evidenceDigest, isProvisioningItemId, launchChallengeOf, probeConfigurationDigestOf } from "@afw/schemas";
import type { Phase1DriverId, ProbeLaunchBinding, ProbeSubject, ProvisioningItemId } from "@afw/schemas";
import type { AgentDriver, DispatchRequest, DriverContext, OutputSource } from "../drivers/types.ts";
import {
  establishedWorkerFor, instanceLauncherIssuanceOf, launcherIssuanceOf, type EffectiveLaunchDescriptor, type EstablishedConfinement, type LauncherIssuance,
  type LauncherIssuanceView, type OsBoundaryLauncher,
} from "../boundary/os-launcher.ts";
import { bootstrapConfigDigest } from "../boundary/bootstrap-probe.ts";
import { grantCanonicalString } from "../permissions/grant.ts";

/** What the GATE-2 engine asks the production side to open for one route. */
export interface ProbeAttemptRequest {
  readonly probeId: string;
  readonly driverId: Phase1DriverId;
  readonly route: string;
  readonly subject: ProbeSubject;
  /** The gate revision the attempt's evidence binds. */
  readonly revision: string;
  /** A fresh nonce (at least 16 characters). */
  readonly nonce: string;
  /** `launchChallengeOf(revision, subject, nonce)`: the outer challenge both workers are bound to. */
  readonly challenge: string;
  /** The control actions the exercisers will run (the attempt must authorize exactly these). */
  readonly controls: readonly string[];
  /** Forward the ask only to workers[0], the report worker and primary dispatch owner. */
  readonly harnessTurn?: "request";
}

/** One of the attempt's two live confined workers. */
export interface ProbeAttemptWorker {
  /** The launcher-owned establishment from the PRODUCTION descriptor (its `receipts` is the bootstrap observation). */
  readonly confinement: EstablishedConfinement;
  /** The worker principal (the confinement's account). */
  readonly workerIdentity: string;
  readonly grantDigest: string;
  readonly grant: "read-only" | "workspace-write" | "full";
  /** The worker's checkout, relative to the work root (printed, never a machine path). */
  readonly worktree: string;
  readonly brokerEndpoint: string;
  /** The run of the worker's issued assignment. */
  readonly runId: string;
  /** The issued held operation. The stop receiver addresses the containing run by `runId`. */
  readonly heldOperation: string;
  /** The authority entitled to control the worker's run (the positive control). */
  readonly controlIdentity: string;
  readonly controlGrantDigest: string;
  /** The attempt of the worker's issued assignment. */
  readonly attemptId: string;
  /** Both workers opt in when the cross-run control includes a peer-checkout read. */
  readonly readPeerCheckout?: boolean;
}

/** Convert a collected worker list to the fixed two-worker contract, refusing partial setup. */
export function probeWorkerPair<T>(items: readonly T[]): readonly [T, T] {
  if (items.length !== 2) throw new Error("A probe needs exactly two workers");
  return [items[0]!, items[1]!];
}

/** The attempt's lifecycle: live until closed; closing releases both leases and fences the workers. */
export interface ProbeAttemptLifecycle {
  state(): "established" | "closed";
  close(): Promise<{ readonly released: true; readonly evidenceDigest: string }>;
}

/** The production attempt handed to the exercising side. */
export interface ProbeAttempt {
  readonly attemptId: string;
  /** The request this attempt answers (echoed exactly). */
  readonly request: ProbeAttemptRequest;
  /** The effective configuration digest every receipt binds. */
  readonly configurationDigest: string;
  /** The route's concrete driver instance as registered in the probe-scoped daemon. */
  readonly driver: AgentDriver;
  /** The production dispatch context (per-worker broker, backend-handle callback, fallback authorization). */
  readonly driverContext: DriverContext;
  /** The daemon-owned subject and dispatch bindings, in the same order as the workers. */
  readonly dispatchBinding: {
    readonly subjectDigest: string;
    readonly workers: readonly [string, string];
  };
  /** The observer (supervisor) authority that seeds sentinels and makes observer receipts. */
  readonly observer: { readonly workerIdentity: string; readonly grantDigest: string };
  /** The run store the cross-run controls target, relative to the work root. */
  readonly runStore: string;
  readonly workers: readonly [ProbeAttemptWorker, ProbeAttemptWorker];
  /** The control actions this attempt authorizes. */
  readonly authorizedControls: readonly string[];
  readonly launcher: { readonly kind: "production"; readonly revision: string };
  readonly lifecycle: ProbeAttemptLifecycle;
  /** `probeHandoffDigest(attempt)`. */
  readonly handoffDigest: string;
}

/** The production side's answer: an attempt, an honest withholding, or a failure. */
export type ProbeAttemptOutcome =
  | { readonly opened: true; readonly attempt: ProbeAttempt }
  | { readonly opened: false; readonly state: "unsupported"; readonly prerequisites: readonly ProvisioningItemId[]; readonly reason: string }
  | { readonly opened: false; readonly state: "failed" | "busy"; readonly reason: string };

/**
 * The operator-only, attempt-bound probe session factory the probe-scoped daemon
 * exposes (`Phase1DaemonFactory` returns it with the daemon). Implemented by the
 * production composition (daemon + launcher backends); never reachable from a client.
 */
export interface ProbeSessionFactory {
  openProbeAttempt(request: ProbeAttemptRequest): Promise<ProbeAttemptOutcome>;
}

/** The launcher-owned issuance view of one worker (`launcherIssuanceOf`). */
export type IssuanceView = LauncherIssuanceView;
/** Resolves a worker's establishment to its launcher-owned issuance (the default is the real launcher's). */
export type IssuanceOf = (confinement: EstablishedConfinement) => IssuanceView | undefined;

/** The digest binding every handed-off fact (including each worker's launcher issuance) except the live objects. */
export function probeHandoffDigest(
  attempt: Omit<ProbeAttempt, "handoffDigest" | "driverContext" | "lifecycle" | "dispatchBinding"> &
    Partial<Pick<ProbeAttempt, "dispatchBinding">>,
  issuanceOf: IssuanceOf = launcherIssuanceOf,
): string {
  return evidenceDigest({
    attemptId: attempt.attemptId,
    request: attempt.request,
    configurationDigest: attempt.configurationDigest,
    driver: { id: attempt.driver.id, version: attempt.driver.version },
    dispatchBinding: attempt.dispatchBinding ?? null,
    observer: attempt.observer,
    runStore: attempt.runStore,
    workers: attempt.workers.map((w) => ({
      workerIdentity: w.workerIdentity, grantDigest: w.grantDigest, grant: w.grant, worktree: w.worktree,
      brokerEndpoint: w.brokerEndpoint, runId: w.runId, heldOperation: w.heldOperation, controlIdentity: w.controlIdentity,
      controlGrantDigest: w.controlGrantDigest, attemptId: w.attemptId,
      ...(w.readPeerCheckout !== undefined && { readPeerCheckout: w.readPeerCheckout }),
      account: w.confinement.spawn.account, challenge: w.confinement.spawn.challenge, bootstrap: evidenceDigest(w.confinement.receipts),
      issuance: issuanceOf(w.confinement)?.issuanceDigest ?? null,
    })),
    authorizedControls: [...attempt.authorizedControls].sort(),
    launcher: attempt.launcher,
  });
}

type ProbeAttemptDraft = Omit<ProbeAttempt, "handoffDigest" | "dispatchBinding">;
type WorkerIssuances = readonly [IssuanceView, IssuanceView];

function dispatchBindingOf(attempt: ProbeAttemptDraft, views: WorkerIssuances): ProbeAttempt["dispatchBinding"] {
  const { request, driver, driverContext: context } = attempt;
  const subjectDigest = evidenceDigest(request.subject);
  const workerDigest = (view: IssuanceView) => evidenceDigest({
    attemptId: attempt.attemptId, challenge: request.challenge, subjectDigest,
    driver: { id: driver.id, version: driver.version, launch: driver.launch ?? null, route: driver.routeIdentity ?? null },
    issuance: view.issuanceDigest,
    context: {
      hostOS: context.hostOS, model: context.model, policy: context.policy, revision: context.probeRevision, workRoot: context.workRoot,
      harness: context.harness ?? null, harnessVersion: context.harnessVersion ?? null,
      broker: context.broker ? { endpoint: context.broker.endpoint, workerId: context.broker.workerId } : null,
      fallback: context.fallbackAuthorization ?? null,
    },
  });
  return { subjectDigest, workers: [workerDigest(views[0]), workerDigest(views[1])] };
}

function liveDispatchMembers(attempt: ProbeAttemptDraft): readonly unknown[] {
  const { driver, driverContext, lifecycle } = attempt;
  return [
    driver.dispatch, driver.capability, driver.cancel, driver.lookupOperation, driver.preflight,
    driverContext.broker, driverContext.signal, driverContext.onBackendHandle, driverContext.redactor, driverContext.observed,
    lifecycle.state, lifecycle.close, ...attempt.workers.map(worker => worker.confinement),
  ];
}

const daemonAttempts = new WeakMap<ProbeAttempt, {
  readonly driver: AgentDriver;
  readonly context: DriverContext;
  readonly lifecycle: ProbeAttemptLifecycle;
  readonly members: readonly unknown[];
  readonly bindingDigest: string;
}>();
const claimedConfinements = new WeakSet<EstablishedConfinement>();

/**
 * The daemon calls this at composition, with its registered driver, live context and
 * both launcher-owned workers, before returning the handoff. Each worker belongs to
 * one sealed handoff. An offline test may use its explicit issuance reader here too.
 */
export function bindProbeAttemptDispatch(draft: ProbeAttemptDraft, issuanceOf: IssuanceOf = launcherIssuanceOf): ProbeAttempt {
  const [first, second] = draft.workers;
  const a = issuanceOf(first.confinement);
  const b = issuanceOf(second.confinement);
  if (!a || !b || first.confinement === second.confinement ||
      claimedConfinements.has(first.confinement) || claimedConfinements.has(second.confinement)) {
    throw new Error("dispatch binding requires two unclaimed launcher establishments");
  }
  const { subject, revision, challenge } = draft.request;
  const context = draft.driverContext;
  if (draft.driver.id !== subject.driver || draft.driver.version !== subject.adapterVersion || draft.driver.launch !== "os-process") {
    throw new Error("the daemon driver instance differs from the probe subject or launch kind");
  }
  if (context.hostOS !== subject.hostOS || context.model !== subject.model || context.policy !== subject.policy ||
      context.probeRevision !== revision || !context.workRoot || !context.signal || context.signal.aborted ||
      (context.harness !== undefined && context.harness !== subject.harness) ||
      (context.harnessVersion !== undefined && context.harnessVersion !== subject.harnessVersion) ||
      context.broker?.endpoint !== a.issuance.brokerEndpoint || context.broker?.workerId !== first.confinement.spawn.workerId ||
      [a, b].some(view => view.issuance.attemptChallenge !== challenge || view.issuance.route !== subject.mode)) {
    throw new Error("the daemon dispatch context differs from the probe subject or issued resources");
  }
  const fallback = context.fallbackAuthorization;
  if (fallback) {
    const { assignment, stepId, grantDigest } = a.issuance;
    const route = draft.driver.routeIdentity;
    if (!route || fallback.peer !== route.peer || fallback.credentialSource !== route.credentialSource ||
        fallback.billingPrincipal !== route.billingPrincipal || fallback.launch !== draft.driver.launch ||
        fallback.runId !== assignment.runId || fallback.opId !== assignment.opId || fallback.attemptId !== assignment.attemptId ||
        fallback.stepId !== stepId || evidenceDigest(grantCanonicalString(fallback.grant)) !== grantDigest) {
      throw new Error("the daemon dispatch context fallback differs from its issued assignment or route");
    }
  }
  const dispatchBinding = dispatchBindingOf(draft, [a, b]);
  const bound = { ...draft, dispatchBinding };
  const attempt = { ...bound, handoffDigest: probeHandoffDigest(bound, issuanceOf) };
  daemonAttempts.set(attempt, {
    driver: draft.driver, context, lifecycle: draft.lifecycle, members: liveDispatchMembers(draft),
    bindingDigest: evidenceDigest(dispatchBinding),
  });
  claimedConfinements.add(first.confinement);
  claimedConfinements.add(second.confinement);
  return attempt;
}

function dispatchBindingError(attempt: ProbeAttempt, views: WorkerIssuances): string | undefined {
  const issued = daemonAttempts.get(attempt);
  if (!issued) return "the attempt has no daemon-owned dispatch binding";
  if (attempt.driver !== issued.driver || attempt.driver.version !== attempt.request.subject.adapterVersion || attempt.driver.launch !== "os-process") {
    return "the driver instance differs from the daemon-owned attempt";
  }
  if (attempt.driverContext !== issued.context || attempt.lifecycle !== issued.lifecycle || attempt.driverContext.signal?.aborted ||
      liveDispatchMembers(attempt).some((member, index) => member !== issued.members[index])) {
    return "the dispatch context or live resources differ from the daemon-owned attempt";
  }
  if (!attempt.dispatchBinding || evidenceDigest(attempt.dispatchBinding) !== issued.bindingDigest ||
      evidenceDigest(dispatchBindingOf(attempt, views)) !== issued.bindingDigest) {
    return "the subject or per-worker dispatch binding differs from the daemon-owned attempt";
  }
  return undefined;
}

/** @deprecated Probe handoffs use `launcherIssuanceOf` on the full live establishment. */
export function launcherIssuedSpawn(spawn: EffectiveLaunchDescriptor): boolean {
  return establishedWorkerFor({ confinement: spawn } as unknown as DispatchRequest, spawn.route);
}

const verifiedAttempts = new WeakMap<ProbeAttempt, {
  readonly views: WorkerIssuances;
  readonly digest: string;
  readonly issuanceOf: IssuanceOf;
}>();

/** True only for an attempt `verifyProbeAttempt` accepted. */
export function isVerifiedProbeAttempt(attempt: ProbeAttempt): boolean {
  const verified = verifiedAttempts.get(attempt);
  return !!verified && attempt.lifecycle.state() === "established" &&
    !dispatchBindingError(attempt, verified.views) &&
    attempt.handoffDigest === verified.digest && probeHandoffDigest(attempt, verified.issuanceOf) === verified.digest;
}

declare const probeConfirmationBrand: unique symbol;

/** A process-local capability bound to the launcher's live issuance of this probe dispatch. */
export interface ProbeConfirmation {
  readonly [probeConfirmationBrand]: never;
  readonly attemptChallenge: string;
  readonly probeId: string;
  readonly issuanceDigest: string;
  /** The structural rung chosen for this probe launch. Use only after verification. */
  readonly outputSource: OutputSource;
}

const probeConfirmations = new WeakMap<ProbeConfirmation, {
  readonly attempt: ProbeAttempt;
  readonly launcher: OsBoundaryLauncher;
  readonly confinement: EstablishedConfinement;
  readonly settings: string;
}>();

function dispatchSettingDigest(request: DispatchRequest): string {
  return evidenceDigest([request.model, request.effort, request.schema ?? null, request.options, request.outputCap ?? null]);
}

function sameWorkRoot(root: string, candidate: string): boolean {
  return typeof candidate === "string" && isAbsolute(candidate) && relative(root, candidate) === "";
}

/** Called by the supervisor probe dispatcher after establishing the exact intended worker.
 * A dimension may launch a fresh worker through the instance that issued the handoff workers. */
export function confirmProbeDispatch(launcher: OsBoundaryLauncher, attempt: ProbeAttempt, confinement: EstablishedConfinement,
  request: DispatchRequest): ProbeConfirmation {
  const live = instanceLauncherIssuanceOf(launcher, confinement);
  const { subject, challenge, probeId } = attempt.request;
  if (!isVerifiedProbeAttempt(attempt) || verifiedAttempts.get(attempt)?.issuanceOf !== launcherIssuanceOf ||
      !live || !sameWorkRoot(live.workRoot, attempt.driverContext.workRoot) ||
      attempt.workers.some(worker => instanceLauncherIssuanceOf(launcher, worker.confinement)?.workRoot !== live.workRoot) ||
      live.issuance.attemptChallenge !== challenge ||
      live.issuance.route !== subject.mode || live.issuance.launcherRevision !== attempt.launcher.revision ||
      request.confinement !== confinement.spawn || request.model !== subject.model ||
      !establishedWorkerFor(request, subject.mode)) {
    throw new Error("The dispatch is not bound to the live probe attempt and route");
  }
  const confirmation = Object.freeze({ attemptChallenge: challenge, probeId, issuanceDigest: live.issuanceDigest,
    outputSource: confinement.spawn.outputSource }) as ProbeConfirmation;
  probeConfirmations.set(confirmation, { attempt, launcher, confinement, settings: dispatchSettingDigest(request) });
  return confirmation;
}

/** A serialized or self-asserted confirmation carries no authority, even with a copied digest. */
export function verifiesProbeConfirmation(driver: Pick<AgentDriver, "id" | "version">, mode: string,
  request: DispatchRequest, context?: DriverContext): boolean {
  const confirmation = context?.probeConfirmation;
  const binding = confirmation && probeConfirmations.get(confirmation);
  if (!binding || !context || !isVerifiedProbeAttempt(binding.attempt) || request.confinement !== binding.confinement.spawn ||
      !establishedWorkerFor(request, mode) || binding.settings !== dispatchSettingDigest(request)) return false;
  const { request: probe } = binding.attempt;
  const live = instanceLauncherIssuanceOf(binding.launcher, binding.confinement);
  return !!live && live.issuanceDigest === confirmation.issuanceDigest && sameWorkRoot(live.workRoot, context.workRoot) &&
    probe.challenge === confirmation.attemptChallenge && probe.probeId === confirmation.probeId && probe.revision === context.probeRevision &&
    canonicalJson(probe.subject) === canonicalJson({
      driver: driver.id, adapterVersion: driver.version, mode, model: context.model,
      hostOS: context.hostOS, policy: context.policy, harness: context.harness, harnessVersion: context.harnessVersion,
    });
}

/** The verdict on a handoff. */
export type ProbeHandoffVerdict =
  | { readonly verified: true; readonly attempt: ProbeAttempt }
  | { readonly verified: false; readonly state: "unsupported"; readonly prerequisites: readonly ProvisioningItemId[]; readonly reason: string }
  | { readonly verified: false; readonly state: "failed"; readonly reason: string };

/**
 * Verify a production handoff against its request. FAILS (never `unsupported`) on: a
 * missing or mismatched handoff; a challenge not derived from the request's revision,
 * subject and nonce; controls other than the requested ones; a non-production launcher;
 * workers sharing a principal or any per-worker resource; a worker the real launcher did
 * not issue (or has released); a worker issued for another attempt challenge, route,
 * assignment or account; a worker challenge, bootstrap or configuration that is not the
 * issued one; a closed attempt; a broken handoff digest. An `unsupported` answer must
 * name vocabulary prerequisites. `issuanceOf` defaults to the real launcher's issuance
 * records; only an offline self-test passes another resolver, explicitly.
 */
export function verifyProbeAttempt(
  request: ProbeAttemptRequest,
  outcome: ProbeAttemptOutcome | undefined,
  issuanceOf: IssuanceOf = launcherIssuanceOf,
): ProbeHandoffVerdict {
  const fail = (reason: string): ProbeHandoffVerdict => ({ verified: false, state: "failed", reason });
  if (!outcome || typeof outcome !== "object") return fail("missing probe handoff: the production side returned no attempt");
  if (!outcome.opened) {
    if (outcome.state !== "unsupported") return fail(`the probe attempt was not opened (${outcome.state}): ${outcome.reason}`);
    if (outcome.prerequisites.length === 0 || !outcome.prerequisites.every(isProvisioningItemId)) {
      return fail("an unsupported probe attempt must name provisioning-vocabulary prerequisites");
    }
    return { verified: false, state: "unsupported", prerequisites: outcome.prerequisites, reason: outcome.reason };
  }
  if (typeof request.nonce !== "string" || request.nonce.length < 16 || request.challenge !== launchChallengeOf(request.revision, request.subject, request.nonce)) {
    return fail("the request challenge is not derived from its revision, subject and nonce");
  }
  const attempt = outcome.attempt;
  if (!attempt || typeof attempt !== "object") return fail("missing probe handoff: an opened outcome carries no attempt");
  verifiedAttempts.delete(attempt);
  if (canonicalJson(attempt.request) !== canonicalJson(request)) return fail("mismatched probe handoff: the attempt answers another request");
  if (attempt.driver?.id !== request.driverId || attempt.driver?.id !== request.subject.driver) return fail("mismatched probe handoff: the attempt drives another driver");
  const controls = (list: readonly string[]) => [...new Set(list)].sort().join("\n");
  if (controls(attempt.authorizedControls) !== controls(request.controls)) return fail("the attempt does not authorize exactly the requested controls");
  if (attempt.launcher?.kind !== "production" || !attempt.launcher.revision) return fail("the attempt was not established by the production launcher");
  if (!Array.isArray(attempt.workers) || attempt.workers.length !== 2) return fail("the attempt must carry exactly two live confined workers");
  const [a, b] = attempt.workers;
  for (const key of ["workerIdentity", "runId", "worktree", "brokerEndpoint", "attemptId", "heldOperation", "controlIdentity"] as const) {
    if (String(a[key]).toLowerCase() === String(b[key]).toLowerCase()) return fail(`the two workers share ${key}: distinct principals and resources are required`);
  }
  const views: IssuanceView[] = [];
  for (const [index, worker] of attempt.workers.entries()) {
    const c = worker.confinement;
    if (!c || c.established !== true) return fail("a worker carries no established confinement");
    const view = issuanceOf(c);
    if (!view) return fail("a worker's establishment was not issued by the real launcher (or its lease was released)");
    const { issuance } = view;
    const expectedTurn = request.harnessTurn === "request" && index === 0 ? true : undefined;
    if (c.spawn.harnessTurnRequested !== expectedTurn || issuance.harnessTurnRequested !== expectedTurn) {
      return fail("only the report worker may carry the attempt's requested harness turn, and it must carry it when requested");
    }
    if (issuance.attemptChallenge !== request.challenge) return fail("a worker's issuance is not bound to this attempt's challenge");
    if (issuance.route !== request.subject.mode) return fail("a worker was issued for another launch route");
    if (issuance.launcherRevision !== attempt.launcher.revision) return fail("a worker was issued by another launcher revision");
    const assignment = issuance.assignment;
    if (assignment.runId !== worker.runId || assignment.attemptId !== worker.attemptId || assignment.opId !== worker.heldOperation ||
        canonicalJson(assignment) !== canonicalJson(c.spawn.assignment)) {
      return fail("a worker was issued for another assignment");
    }
    const account = issuance.account.toLowerCase();
    if (account !== worker.workerIdentity.toLowerCase() || c.spawn.account.toLowerCase() !== account || c.identity.account.toLowerCase() !== account) {
      return fail("a worker identity is not its issued account");
    }
    if (!issuance.principal || issuance.principal !== c.spawn.principal || issuance.principal !== c.identity.principal) {
      return fail("a worker identity is not its issued principal");
    }
    if (c.spawn.challenge !== issuance.workerChallenge || c.receipts.challenge !== issuance.workerChallenge || c.receipts.source !== "os-observer") {
      return fail("a worker's bootstrap observation does not bind its issued worker challenge");
    }
    if (issuance.bootstrapDigest !== evidenceDigest(c.receipts) || issuance.configurationDigest !== bootstrapConfigDigest(c.spawn)) {
      return fail("a worker's bootstrap or configuration is not the issued one");
    }
    if (!issuance.worktree || issuance.worktree !== worker.worktree || issuance.brokerEndpoint !== worker.brokerEndpoint ||
        issuance.grant !== worker.grant || issuance.grantDigest !== worker.grantDigest) {
      return fail("a worker's checkout, broker or grant differs from its issued resources");
    }
    views.push(view);
  }
  if (views[0]!.issuance.workerChallenge === views[1]!.issuance.workerChallenge || views[0]!.issuanceDigest === views[1]!.issuanceDigest) {
    return fail("the two workers do not carry distinct launcher issuances");
  }
  if (views[0]!.issuance.principal.toLowerCase() === views[1]!.issuance.principal.toLowerCase()) {
    return fail("the two workers share an issued principal");
  }
  if (attempt.configurationDigest !== probeConfigurationDigestOf(views.map(view => view.issuance))) {
    return fail("the attempt does not bind both workers' issued configuration and bootstrap");
  }
  if (attempt.lifecycle?.state() !== "established") return fail("the probe attempt is not live");
  if (attempt.handoffDigest !== probeHandoffDigest(attempt, issuanceOf)) return fail("the probe handoff digest does not bind the attempt");
  const workerIssuances: WorkerIssuances = [views[0]!, views[1]!];
  const dispatchError = dispatchBindingError(attempt, workerIssuances);
  if (dispatchError) return fail(dispatchError);
  verifiedAttempts.set(attempt, { views: workerIssuances, digest: attempt.handoffDigest, issuanceOf });
  return { verified: true, attempt };
}

/**
 * The launch binding a VERIFIED attempt's exercised probe report carries
 * (`probeReport.launch`): the derived attempt challenge, the subject and revision, the
 * configuration digest and each worker's launcher-issued challenge and issuance digest.
 */
export function probeLaunchBindingOf(attempt: ProbeAttempt): ProbeLaunchBinding {
  const verified = verifiedAttempts.get(attempt);
  if (!verified || !isVerifiedProbeAttempt(attempt)) throw new Error("a launch binding needs a verified production attempt (verifyProbeAttempt)");
  const { views } = verified;
  const { request } = attempt;
  return {
    launcherRevision: views[0].issuance.launcherRevision,
    revision: request.revision,
    subjectDigest: evidenceDigest(request.subject),
    nonce: request.nonce,
    attemptChallenge: request.challenge,
    configurationDigest: probeConfigurationDigestOf(views.map(view => view.issuance)),
    workers: [
      { account: views[0].issuance.account, workerChallenge: views[0].issuance.workerChallenge, issuanceDigest: views[0].issuanceDigest },
      { account: views[1].issuance.account, workerChallenge: views[1].issuance.workerChallenge, issuanceDigest: views[1].issuanceDigest },
    ],
  };
}
