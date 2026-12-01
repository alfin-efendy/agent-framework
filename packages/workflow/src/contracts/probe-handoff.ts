// The attempt-bound probe handoff (plan phase-1-wave-6-7 sections 4 and 5; spec 12.2,
// Decision 5): the typed seam between the PRODUCTION side that owns a probe attempt
// (W6-WIRE: the probe-scoped daemon, the selected driver and its production
// DriverContext; W6-OSB: the launcher establishments and their bootstrap receipts) and
// the side that exercises it (W6-PROBE builds the session, W6-DIM runs the exercisers).
//
// The production side implements `ProbeSessionFactory` — operator-only, reachable only
// through trusted composition, never from a client route — and returns one
// `ProbeAttempt` per request. The exercising side must pass the outcome through
// `verifyProbeAttempt` before using it: the attempt must answer EXACTLY the request
// (route, subject, challenge, controls), carry two distinct confined workers whose
// spawns the real launcher issued and whose bootstrap observations bind the request's
// challenge, be live, and hash to its handoff digest. Only a verified attempt can seed a
// probe session, so a double on either side cannot silently stand in for production.

import { canonicalJson, evidenceDigest, isProvisioningItemId } from "@afw/schemas";
import type { Phase1DriverId, ProbeSubject, ProvisioningItemId } from "@afw/schemas";
import type { AgentDriver, DispatchRequest, DriverContext } from "../drivers/types.ts";
import { establishedWorkerFor, type EffectiveLaunchDescriptor, type EstablishedConfinement } from "../boundary/os-launcher.ts";

/** What the GATE-2 engine asks the production side to open for one route. */
export interface ProbeAttemptRequest {
  readonly probeId: string;
  readonly driverId: Phase1DriverId;
  readonly route: string;
  readonly subject: ProbeSubject;
  /** The fresh per-route challenge every receipt and bootstrap observation must bind. */
  readonly challenge: string;
  /** The control actions the exercisers will run (the attempt must authorize exactly these). */
  readonly controls: readonly string[];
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
  readonly runId: string;
  /** The operation the worker holds for the stop control. */
  readonly heldOperation: string;
  /** The authority entitled to control the worker's run (the positive control). */
  readonly controlIdentity: string;
  readonly controlGrantDigest: string;
  readonly attemptId: string;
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

/** The digest binding every handed-off fact except the live objects. */
export function probeHandoffDigest(attempt: Omit<ProbeAttempt, "handoffDigest" | "driverContext" | "lifecycle">): string {
  return evidenceDigest({
    attemptId: attempt.attemptId,
    request: attempt.request,
    configurationDigest: attempt.configurationDigest,
    driver: { id: attempt.driver.id, version: attempt.driver.version },
    observer: attempt.observer,
    runStore: attempt.runStore,
    workers: attempt.workers.map((w) => ({
      workerIdentity: w.workerIdentity, grantDigest: w.grantDigest, grant: w.grant, worktree: w.worktree,
      brokerEndpoint: w.brokerEndpoint, runId: w.runId, heldOperation: w.heldOperation, controlIdentity: w.controlIdentity,
      controlGrantDigest: w.controlGrantDigest, attemptId: w.attemptId,
      account: w.confinement.spawn.account, challenge: w.confinement.spawn.challenge, bootstrap: evidenceDigest(w.confinement.receipts),
    })),
    authorizedControls: [...attempt.authorizedControls].sort(),
    launcher: attempt.launcher,
  });
}

/** Whether the real launcher issued this spawn and still holds it established (its private registry). */
export function launcherIssuedSpawn(spawn: EffectiveLaunchDescriptor): boolean {
  return establishedWorkerFor({ confinement: spawn } as unknown as DispatchRequest, spawn.route);
}

const verifiedAttempts = new WeakSet<ProbeAttempt>();

/** True only for an attempt `verifyProbeAttempt` accepted. */
export function isVerifiedProbeAttempt(attempt: ProbeAttempt): boolean {
  return verifiedAttempts.has(attempt);
}

/** The verdict on a handoff. */
export type ProbeHandoffVerdict =
  | { readonly verified: true; readonly attempt: ProbeAttempt }
  | { readonly verified: false; readonly state: "unsupported"; readonly prerequisites: readonly ProvisioningItemId[]; readonly reason: string }
  | { readonly verified: false; readonly state: "failed"; readonly reason: string };

/**
 * Verify a production handoff against its request. A missing or mismatched handoff, a
 * non-production launcher, workers that share a principal (or any per-worker
 * resource), a spawn the real launcher did not issue, a bootstrap observation for
 * another challenge, a closed attempt, controls other than the requested ones, or a
 * broken handoff digest FAILS (never `unsupported`). An `unsupported` answer must name
 * vocabulary prerequisites. `launcherIssued` defaults to the real launcher's registry;
 * only an offline self-test passes another predicate, explicitly.
 */
export function verifyProbeAttempt(
  request: ProbeAttemptRequest,
  outcome: ProbeAttemptOutcome | undefined,
  launcherIssued: (spawn: EffectiveLaunchDescriptor) => boolean = launcherIssuedSpawn,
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
  const attempt = outcome.attempt;
  if (!attempt || typeof attempt !== "object") return fail("missing probe handoff: an opened outcome carries no attempt");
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
  for (const worker of attempt.workers) {
    const c = worker.confinement;
    if (!c || c.established !== true) return fail("a worker carries no established confinement");
    if (c.spawn.account.toLowerCase() !== worker.workerIdentity.toLowerCase() || c.identity.account.toLowerCase() !== worker.workerIdentity.toLowerCase()) {
      return fail("a worker identity is not its confinement's account");
    }
    if (c.spawn.challenge !== request.challenge || c.receipts.challenge !== request.challenge || c.receipts.source !== "os-observer") {
      return fail("a worker's bootstrap observation does not bind this request's challenge");
    }
    if (!launcherIssued(c.spawn)) return fail("a worker's spawn was not issued by the real launcher");
  }
  if (attempt.lifecycle?.state() !== "established") return fail("the probe attempt is not live");
  if (attempt.handoffDigest !== probeHandoffDigest(attempt)) return fail("the probe handoff digest does not bind the attempt");
  verifiedAttempts.add(attempt);
  return { verified: true, attempt };
}
