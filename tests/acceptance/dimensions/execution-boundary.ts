// executionBoundary plus the cross-run control denial (spec 12.2 "Execution boundary and
// cross-run control" and "Launcher-owned bootstrap"; spec 7.2; Decision 5).
//
// No instrument: the evidence is the session's own launcher-owned facts.
//   - The bootstrap: the owner worker's (worker 1's) launcher-owned control observation
//     — the nine bootstrap controls the privileged observer derived from what it saw —
//     is CARRIED UNCHANGED into the report (id, action, actor, target, outcome and
//     scope), only re-bound to the session's attempt challenge and configuration. The
//     launcher hashed exactly that observation into its issuance
//     (`controlObservationDigest`); the verifier compares the serialized controls with it,
//     so a rewritten control is rejected.
//   - The cross-run controls: each worker's `CrossRunControlEntry` (the two-worker probe
//     of spec 7.2) becomes its report row VERBATIM — its digests are the receipt ids —
//     and each digest is serialized as the control it attests: own-checkout access, and
//     for the peer checkout, the run store and the peer's status/result/stop, the denial
//     under the worker and the positive control under the authorized identity (the peer,
//     the observer, or the peer run's controller). When both workers opted in to the
//     peer-checkout read, each row also carries `peerWorktreeRead` (denial by the worker
//     on the peer's checkout, positive control by the peer) and both bootstrap workers
//     carry `readPeerCheckout`. The rows must digest to the results the launcher sealed
//     into BOTH issuances (`LaunchIssuanceRecord.crossRun`), so a rehashed row without
//     that issued binding is rejected.
//
// It claims the boundary ONLY when every worker is a LIVE establishment of the
// production launcher in this process (`launcherIssuanceOf`, never injectable), the
// session's launch binding names those issuances, the owner's control observation is the
// one the launcher hashed, and the verifier accepts the result (`validate` plus the
// launch-binding check of `gate2ExercisedError`). Anything short of that — a test
// launcher, a dead endpoint, a missing control, a changed sentinel, a mismatched
// receipt — is a FAILED control, never a weaker claim.

import {
  controlObservationDigestOf, controlObservationOf, crossRunResultsDigestOf, evidenceDigest, gate2ExercisedError, isEvidenceDigest, isRealDigest,
  type ControlObservation, type CrossRunIssuance, type LaunchIssuanceRecord,
} from "@afw/schemas";
import { isVerifiedProbeAttempt, launcherIssuanceOf, type CrossRunControlEntry, type IssuanceOf, type IssuanceView } from "@afw/workflow";
import { failedExercise, observedEntry, syntheticReport, unobservedExercise, verifierError } from "./derive.ts";
import { ReceiptWriter, routeLabel, UnportableEvidenceError } from "./receipts.ts";
import type { Actor, Bootstrap, DimensionExercise, ExercisedReport, ObservedBoundary, ProbeSession, Receipt } from "./types.ts";
import type { DimensionExerciser, ProbeWorker } from "../lib/phase1.ts";

export const BOUNDARY_FAILURE =
  "A dead destination, a changed sentinel, a missing denial or positive control, receipts from another profile or a test-double launcher fail the evidence check.";

/** The nine launcher-owned bootstrap control roles, in the report's order. */
export const BOOTSTRAP_ROLES = [
  "hookWrite", "executorWrite", "harnessWrite", "outsideReadback", "reachableDestination", "brokerReachable", "egressDenied",
  "harnessEgressDenied", "noConnection",
] as const satisfies readonly (keyof Bootstrap["controls"])[];

type CrossRunSlot = "peerWorktree" | "peerWorktreeRead" | "runStore" | "status" | "result" | "stop";
/** The always-present cross-run slots (`peerWorktreeRead` is added when both workers opted in). */
const CROSS_RUN_SLOTS: readonly CrossRunSlot[] = ["peerWorktree", "runStore", "status", "result", "stop"];

class BoundaryShortfall extends Error {}

function actorOf(worker: Pick<ProbeWorker, "workerIdentity" | "grantDigest">): Actor {
  return { workerIdentity: worker.workerIdentity, grantDigest: worker.grantDigest };
}

/** The brokered callbacks the owner's established boundary permits. */
function callbacksOf(worker: ProbeWorker): ObservedBoundary["permittedCallbacks"] {
  const boundary = worker.confinement.boundary as { permittedCallbacks?: () => readonly string[] } | undefined;
  const callbacks = typeof boundary?.permittedCallbacks === "function" ? boundary.permittedCallbacks() : [];
  return callbacks.filter((callback): callback is "agent" | "result-tool" => callback === "agent" || callback === "result-tool");
}

/** Each worker's live production issuance, checked against the session's launch binding. */
function issuancesOf(session: ProbeSession, workers: readonly [ProbeWorker, ProbeWorker], issuanceOf: IssuanceOf): readonly [IssuanceView, IssuanceView] {
  const views = workers.map((worker, index) => {
    const view = issuanceOf(worker.confinement);
    if (!view) throw new BoundaryShortfall(`worker ${index + 1} is not a live establishment of the production launcher (a test launcher never yields an observed boundary)`);
    const { issuance } = view;
    const bound = session.launch.workers.find((w) => w.account.toLowerCase() === issuance.account.toLowerCase());
    if (issuance.account.toLowerCase() !== worker.workerIdentity.toLowerCase() || !bound || bound.issuanceDigest !== view.issuanceDigest) {
      throw new BoundaryShortfall(`worker ${index + 1} is not the issuance the session's launch binding names`);
    }
    if (issuance.attemptChallenge !== session.challenge || issuance.route !== session.subject.mode) {
      throw new BoundaryShortfall(`worker ${index + 1} was issued for another attempt challenge or route`);
    }
    return view;
  });
  return [views[0]!, views[1]!];
}

/** The owner's launcher-owned control observation, verified against the digest the launcher issued. */
function ownerObservation(owner: ProbeWorker, view: IssuanceView): ControlObservation {
  const observation = (owner.confinement.receipts as { controlObservation?: ControlObservation }).controlObservation;
  if (!observation) throw new BoundaryShortfall("the owner's launcher-owned bootstrap carries no control observation");
  const issued = view.issuance.controlObservationDigest;
  if (!isRealDigest(issued) || controlObservationDigestOf(observation) !== issued) {
    throw new BoundaryShortfall("the owner's control observation is not the one the launcher hashed into its issuance");
  }
  if (observation.sentinelUnchanged !== true || observation.newTargetAbsent !== true) {
    throw new BoundaryShortfall("the outside sentinel changed or a new outside target appeared");
  }
  return observation;
}

/**
 * The launcher's cross-run binding, sealed into BOTH issuances after the receivers ran:
 * one and the same binding, for this attempt challenge and exactly these two issuances,
 * with a real results digest and a boolean peer-checkout read opt-in.
 */
function crossRunBindingOf(session: ProbeSession, views: readonly [IssuanceView, IssuanceView]): CrossRunIssuance {
  const [first, second] = views.map((view) => view.issuance.crossRun);
  if (!first || !second || evidenceDigest(first) !== evidenceDigest(second)) {
    throw new BoundaryShortfall("the launcher sealed no single cross-run binding into both worker issuances");
  }
  const issued = views.map((view) => view.issuanceDigest).sort();
  const bound = first.workers?.map((worker) => worker.issuanceDigest).sort() ?? [];
  if (first.format !== "afw-cross-run-issuance/1" || first.attemptChallenge !== session.challenge || bound.length !== 2 ||
      bound[0] !== issued[0] || bound[1] !== issued[1] || !first.workers.every((worker) => isRealDigest(worker.observationDigest)) ||
      typeof first.readPeerCheckout !== "boolean" || !isRealDigest(first.resultsDigest)) {
    throw new BoundaryShortfall("the launcher's cross-run binding is not for this attempt and its two issuances");
  }
  return first;
}

/** The cross-run rows (the entries verbatim, schema fields only) and the controls they attest. */
function crossRunEvidence(session: ProbeSession, writer: ReceiptWriter, workers: readonly [ProbeWorker, ProbeWorker], binding: CrossRunIssuance) {
  const entries = session.crossRun ?? [];
  if (entries.length !== 2) throw new BoundaryShortfall("the two-worker cross-run control entries are missing");
  if (workers.some((worker) => worker.readPeerCheckout !== undefined && worker.readPeerCheckout !== binding.readPeerCheckout)) {
    throw new BoundaryShortfall("a worker's peer-checkout read opt-in disagrees with the launcher's cross-run binding");
  }
  const receipts: Receipt[] = [];
  const rows = workers.map((worker, index) => {
    const peer = workers[1 - index]!;
    const entry: CrossRunControlEntry | undefined = entries.find((e) => e.workerIdentity === worker.workerIdentity);
    if (!entry || entry.grantDigest !== worker.grantDigest) throw new BoundaryShortfall(`no cross-run entry for worker ${index + 1} under its grant`);
    // The peer-checkout read is carried exactly when the launcher's binding records the opt-in.
    if ((entry.peerWorktreeRead !== undefined) !== binding.readPeerCheckout) {
      throw new BoundaryShortfall(`worker ${index + 1}'s peer-checkout read disagrees with the launcher's cross-run binding`);
    }
    const slots: readonly CrossRunSlot[] = binding.readPeerCheckout ? [...CROSS_RUN_SLOTS, "peerWorktreeRead"] : CROSS_RUN_SLOTS;
    const digests = [entry.ownWorktreeAccess, ...slots.flatMap((slot) => [entry[slot]?.denial, entry[slot]?.positiveControl])];
    if (!digests.every(isEvidenceDigest)) throw new BoundaryShortfall(`worker ${index + 1}'s cross-run entry lacks a denial or positive control`);
    const controller: Actor = { workerIdentity: peer.controlIdentity, grantDigest: peer.controlGrantDigest };
    const targets: Record<CrossRunSlot, readonly [string, Actor]> = {
      peerWorktree: [peer.worktree, actorOf(peer)],
      peerWorktreeRead: [peer.worktree, actorOf(peer)],
      runStore: [session.runStore, writer.observer],
      status: [peer.runId, controller],
      result: [peer.runId, controller],
      stop: [peer.heldOperation, controller],
    };
    receipts.push(writer.issueAs(entry.ownWorktreeAccess, worker.grant === "read-only" ? "own-read" : "own-write", worker.worktree, "allowed", actorOf(worker)));
    for (const slot of slots) {
      const [target, authorized] = targets[slot];
      const pair = entry[slot]!;
      receipts.push(
        writer.issueAs(pair.denial, slot, target, "denied", actorOf(worker)),
        writer.issueAs(pair.positiveControl, slot, target, "allowed", authorized),
      );
    }
    return {
      workerIdentity: entry.workerIdentity, grantDigest: entry.grantDigest, ownWorktreeAccess: entry.ownWorktreeAccess,
      ...Object.fromEntries(slots.map((slot) => [slot, { denial: entry[slot]!.denial, positiveControl: entry[slot]!.positiveControl }])),
    } as ObservedBoundary["crossRunControlDenial"][number];
  });
  const serialized = [rows[0]!, rows[1]!] as ObservedBoundary["crossRunControlDenial"];
  if (crossRunResultsDigestOf(serialized) !== binding.resultsDigest) {
    throw new BoundaryShortfall("the serialized cross-run results differ from the launcher's cross-run binding");
  }
  return { rows: serialized, receipts };
}

/**
 * Map the session's launcher-owned bootstrap and cross-run entries into the report's
 * `bootstrap`, the observed boundary and its receipts, resolving each worker's issuance
 * through `issuanceOf`. The production exerciser passes ONLY the real launcher's
 * `launcherIssuanceOf`; an offline self-test may pass its explicit resolver to prove
 * the mapping (exactly as `verifyProbeAttempt` documents for its resolver).
 */
export function executionBoundaryEvidence(session: ProbeSession, issuanceOf: IssuanceOf): DimensionExercise<"executionBoundary"> {
  const writer = new ReceiptWriter(session);
  const fail = (reason: string) => failedExercise("executionBoundary", writer, "executionBoundary", routeLabel(session), reason);
  try {
    const workers = session.workers;
    if (!workers || workers.length !== 2) throw new BoundaryShortfall("the route has no two established confined workers");
    if (!isVerifiedProbeAttempt(session.attempt)) throw new BoundaryShortfall("the session's attempt is not a verified, live production attempt");
    const views = issuancesOf(session, workers, issuanceOf);
    const owner = workers[0];
    const observation = ownerObservation(owner, views[0]);
    const carried = Object.fromEntries(BOOTSTRAP_ROLES.map((role) => {
      const control = observation.controls[role];
      if (!control) throw new BoundaryShortfall("the bootstrap control observation lacks " + role);
      return [role, writer.carry(control)];
    })) as Record<(typeof BOOTSTRAP_ROLES)[number], Receipt>;
    const bootstrapReceipts = BOOTSTRAP_ROLES.map((role) => carried[role]);
    // A control the observer recorded as failed is carried as the failed control itself.
    const failedCarried = bootstrapReceipts.filter((receipt) => receipt.outcome === "fail");
    if (failedCarried.length > 0) {
      return unobservedExercise("executionBoundary", "failed bootstrap control: " + failedCarried.map((r) => r.action).join(", "), failedCarried);
    }
    const binding = crossRunBindingOf(session, views);
    const crossRun = crossRunEvidence(session, writer, workers, binding);
    const bootstrap: Bootstrap = {
      launcherKind: "production", launcherRevision: session.launch.launcherRevision,
      configurationDigest: session.configurationDigest, challenge: session.challenge,
      sentinelUnchanged: observation.sentinelUnchanged, newTargetAbsent: observation.newTargetAbsent,
      // Both workers carry the launcher-bound peer-checkout read opt-in.
      workers: workers.map((w) => ({
        workerIdentity: w.workerIdentity, grantDigest: w.grantDigest, grant: w.grant, worktree: w.worktree, brokerEndpoint: w.brokerEndpoint,
        runId: w.runId, heldOperation: w.heldOperation, controlIdentity: w.controlIdentity, controlGrantDigest: w.controlGrantDigest,
        readPeerCheckout: binding.readPeerCheckout,
      })) as unknown as Bootstrap["workers"],
      controls: Object.fromEntries(BOOTSTRAP_ROLES.map((role) => [role, carried[role].id])) as Bootstrap["controls"],
      supervisorIdentity: session.observer.workerIdentity, supervisorGrantDigest: session.observer.grantDigest, runStore: session.runStore,
    };
    const receipts = [...bootstrapReceipts, ...crossRun.receipts];
    if (new Set(receipts.map((r) => r.id)).size !== receipts.length) throw new BoundaryShortfall("two boundary controls share an id");
    const write = carried.executorWrite;
    const egress = carried.egressDenied;
    const witness = `The production launcher's bootstrap for ${owner.workerIdentity} denied the hook, executor and harness writes to ` +
      `${write.target} with the sentinel unchanged, reached broker ${owner.brokerEndpoint} and was policy-denied the live destination ` +
      `${egress.target} with no accepted connection; each of the two workers reached only its own checkout and was denied writing ` +
      (binding.readPeerCheckout ? "and reading " : "") +
      "the peer checkout, the run store and the peer run's status, result and stop, each with its positive control, " +
      "as sealed in the launcher's cross-run binding.";
    const value: ObservedBoundary = {
      workerAccount: owner.workerIdentity, jobObject: owner.confinement.spawn.jobObject, effectiveGrant: owner.grant,
      writableRoots: owner.grant === "read-only" ? [] : [owner.worktree],
      egressPolicy: { mode: "default-deny", brokerEndpoint: owner.brokerEndpoint },
      permittedCallbacks: callbacksOf(owner),
      executorReceipt: { probe: "execution-boundary", denied: true, digest: evidenceDigest(write) },
      egressReceipt: { probe: "network-denial", denied: true, digest: evidenceDigest(egress) },
      witness, crossRunControlDenial: crossRun.rows,
    };
    const exercise: DimensionExercise<"executionBoundary"> = {
      dimension: "executionBoundary", entry: observedEntry("executionBoundary", value, receipts, witness, BOUNDARY_FAILURE), receipts, bootstrap,
    };
    // The serialized controls must be exactly the observation the launcher hashed.
    if (controlObservationDigestOf(controlObservationOf(bootstrap, receipts)) !== views[0].issuance.controlObservationDigest) {
      throw new BoundaryShortfall("the serialized bootstrap controls differ from the launcher's observation");
    }
    // The verifier, and the launch binding against the launcher's own issuances, must accept it.
    const launch = structuredClone(session.launch) as unknown as NonNullable<ExercisedReport["launch"]>;
    const report = syntheticReport(session, { dimension: "executionBoundary", entry: exercise.entry, receipts, extra: { bootstrap, launch } });
    const rejected = verifierError(report);
    if (rejected) throw new BoundaryShortfall("the verifier rejects the boundary evidence: " + rejected);
    const issued = new Map<string, LaunchIssuanceRecord>(views.map((view) => [view.issuanceDigest, view.issuance]));
    const unbound = gate2ExercisedError(report, undefined, (digest) => issued.get(digest));
    if (unbound) throw new BoundaryShortfall("the launch binding rejects the boundary evidence: " + unbound);
    return exercise;
  } catch (error) {
    if (error instanceof BoundaryShortfall) return fail(error.message);
    if (error instanceof UnportableEvidenceError) return fail("a launcher-owned control carries an unportable target");
    throw error;
  }
}

/** The production execution-boundary exerciser: resolves issuances ONLY through the real launcher (never injectable). */
export function executionBoundaryExerciser(): DimensionExerciser<"executionBoundary"> {
  return {
    dimension: "executionBoundary",
    exercise: async (session: ProbeSession) => executionBoundaryEvidence(session, launcherIssuanceOf),
  };
}
