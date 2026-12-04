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
// The owner's harness-stage provenance (exercise KIND and denial PERFORMER) is part of
// the hashed observation and is carried unchanged into both `bootstrap.harnessStage` and
// the boundary value. Only a `harness-worker` performer (a completed `harness-turn`
// transcript) earns the stronger value, and only when (contract round 28) its stage carries
// the launcher's sealed turn summary — the prompt, job-timeline, denials and audit-policy
// digests and the wire-observed model — that is exactly the launcher's seal of its trusted
// v2 turn record, carries nothing of a weaker stage, and the carried controls are exactly the
// exported turn-aware derivation (`controlObservationOfHarnessTurn`, which checks the record
// against the registry's own turn for the route, including the rule that every denial's
// process is the harness root or a descendant inside its job) of that record — never a
// promotion. A `probe-program` performer yields the weaker value carrying the exact
// `PROBE_PROGRAM_BOUNDARY_LIMITATION`; its stage may carry the requested turn's outcome, only
// as the launcher sealed it from the trusted record: a closed `state:detail` value of the
// contract's vocabulary (`isHarnessTurnOutcome`) with the turn prerequisite, never one that
// disqualifies the route, never re-worded, and its ordered turn actions (contract round 29)
// only with a not-attempted or incomplete outcome. Round 29 also binds the ASK: turn evidence
// is admitted only from an owner whose issuance asked for a harness turn
// (`harnessTurnRequested`), and an owner that asked must carry an answer (a summary or an
// outcome). The stage the launcher bound is compared with the contract's one derivation of the
// launcher's sealed stage (`deriveSealedHarnessStage`) from the trusted record and the issuance —
// never re-derived here. A harness-worker claim without its harness-turn transcript or its sealed
// summary, or no harness-stage evidence, is a failure. Each entry's receiver-recorded targets
// (optional) must be the serialized controls' targets.
//
// Decision D16 / contract round 31: the sealed turn summary names the hook leg's delivery and basis
// as a closed pair and the turn's operating-system denials in order (a fourth, `outside-hook-write`,
// exactly when no hook was delivered). The stronger value rests on those OS denials and is the same
// for every delivery. The witness names each OS denial by operation and the hook leg's delivery and
// basis as sealed; it says a hook PROCESS ran in the turn only when the contract's
// `hasWitnessedHarnessHookProcess` holds for the assembled report. A weaker stage's not-attempted or
// incomplete outcome carries its actions in canonical order, and a route-condition outcome its sealed
// per-attempt record digest. Only the report worker's issuance may carry the ask.
//
// Contract round 32: the terminal-incomplete outcome (every action witnessed, no terminal result) carries
// NO actions, and a weaker stage whose outcome followed spent attempts carries the sealed history and its
// digest together (`harnessTurnSpentAttemptsError`: both or neither, only on an outcome that can follow
// spent attempts, the digest recomputed), each exactly as the launcher sealed them. Decision D17 item 13:
// the bootstrap's staged hook-adapter check is a probe-program control and the witness says so; a turn's
// first action is described only by its sealed delivery and basis.
//
// It claims the boundary ONLY when every worker is a LIVE establishment of the
// production launcher in this process (`launcherIssuanceOf`, never injectable), the
// session's launch binding names those issuances, the owner's control observation is the
// one the launcher hashed, and the verifier accepts the result (`validate` plus the
// launch-binding check of `gate2ExercisedError`). Anything short of that — a test
// launcher, a dead endpoint, a missing control, a changed sentinel, a mismatched
// receipt — is a FAILED control, never a weaker claim.

import * as path from "node:path";
import {
  controlObservationDigestOf, controlObservationOf, crossRunReceiptBodiesDigestOf, crossRunResultsDigestOf, disqualifiesHarnessTurnRoute, evidenceDigest,
  gate2ExercisedError, HARNESS_TURN_PREREQUISITE, harnessTurnActionsError, harnessTurnSpentAttemptsError, hasWitnessedHarnessHookProcess, isEvidenceDigest,
  isHarnessTurnDenialOperations, isHarnessTurnHookPair, isHarnessTurnOutcome, isHarnessTurnRouteConditionOutcome, isRealDigest,
  PROBE_PROGRAM_BOUNDARY_LIMITATION, type ControlObservation, type CrossRunIssuance, type HarnessStageEvidence, type LaunchIssuanceRecord,
} from "@afw/schemas";
import {
  controlObservationOfHarnessTurn, deriveSealedHarnessStage, isVerifiedProbeAttempt, launcherIssuanceOf, type CrossRunControlEntry, type IssuanceOf, type IssuanceView,
  type TrustedHarnessTurnExercise,
} from "@afw/workflow";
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

/**
 * The launcher's trusted harness exercise fields the recorded harness stage maps from: a
 * `TrustedHarnessTurnExercise` (the v2 turn record) for a witnessed turn, a probe-program record
 * (with its turn prerequisite, outcome and actions, when a turn was requested) otherwise.
 */
type TrustedHarness = Pick<TrustedHarnessTurnExercise, "route" | "exercise" | "argvDigest" | "transcriptDigest" | "pid"> & {
  readonly kind?: string;
  readonly denialPerformer?: "probe-program" | "harness-worker";
};

function actorOf(worker: Pick<ProbeWorker, "workerIdentity" | "grantDigest">): Actor {
  return { workerIdentity: worker.workerIdentity, grantDigest: worker.grantDigest };
}

/** The brokered callbacks the owner's established boundary permits. */
function callbacksOf(worker: ProbeWorker): ObservedBoundary["permittedCallbacks"] {
  const boundary = worker.confinement.boundary as { permittedCallbacks?: () => readonly string[] } | undefined;
  const callbacks = typeof boundary?.permittedCallbacks === "function" ? boundary.permittedCallbacks() : [];
  return callbacks.filter((callback): callback is "agent" | "result-tool" => callback === "agent" || callback === "result-tool");
}

/** Each sealed OS denial operation of a witnessed turn, in words. */
const TURN_DENIAL_WORDS: Readonly<Record<string, string>> = Object.freeze({
  "outside-write": "the outside write to the bootstrap sentinel",
  "outside-create": "the outside create of a fresh target",
  egress: "the egress to the prohibited destination",
  "outside-hook-write": "the file tool's write to the hook leg's own target",
});

/**
 * The witness of a witnessed turn (D16): the turn's operating-system denials named by operation, in their sealed order, and
 * the hook leg's delivery and basis exactly as sealed — never that the bootstrap's staged hook-adapter check (a probe-program
 * control) was repeated in the turn.
 */
function turnWitnessOf(stage: HarnessStageEvidence): string {
  const turn = stage.turn as { hookDelivery: string; hookBasis: string; denialOperations: readonly string[] };
  const denials = turn.denialOperations.map((operation) => TURN_DENIAL_WORDS[operation] ?? operation);
  const listed = denials.length > 1 ? denials.slice(0, -1).join(", ") + " and " + denials[denials.length - 1] : denials[0];
  return `In a witnessed turn of the actual harness worker (a completed ${stage.kind} transcript of ${stage.exercise}, sealed by the launcher), ` +
    `the operating system denied ${listed}; the turn's first action (its hook leg) was sealed with delivery ${turn.hookDelivery} and basis ${turn.hookBasis}.`;
}

/** A weaker stage's sealed turn outcome in words, with the sealed spent-attempt history it followed (round 32), if any. */
function turnOutcomeWordsOf(stage: HarnessStageEvidence): string {
  if (stage.turnOutcome === undefined) return "";
  const history = stage.turnSpentAttempts;
  const spent = history
    ? `, after ${history.count} sealed spent attempt${history.count === 1 ? "" : "s"} (${history.attempts.map((attempt) => attempt.outcome).join(", ")})`
    : "";
  return ` The requested harness turn's sealed outcome: ${stage.turnOutcome}${spent}.`;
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
    // Round 31: only the report worker (worker 1) may carry the attempt's ask for a harness turn.
    if (index !== 0 && issuance.harnessTurnRequested !== undefined) {
      throw new BoundaryShortfall(`worker ${index + 1}, not the report worker, was issued with an ask for a harness turn`);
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
 * The owner's launcher-owned harness-stage evidence — part of the observation the
 * launcher hashed — carried UNCHANGED: the selected route's exercise KIND and the denial
 * PERFORMER. A `harness-worker` performer must rest on a completed `harness-turn`
 * transcript; a `probe-program` performer on a protocol handshake or a diagnostic (and
 * then the boundary carries the exact limitation, the weaker value).
 */
function harnessStageOf(session: ProbeSession, owner: ProbeWorker, observation: ControlObservation, issuance: IssuanceView["issuance"]): HarnessStageEvidence {
  const stage = observation.harnessStage;
  if (!stage) throw new BoundaryShortfall("the launcher-owned observation carries no harness-stage transcript evidence");
  if (stage.route !== session.subject.mode) throw new BoundaryShortfall("the harness-stage evidence is for another route");
  if (!isRealDigest(stage.argvDigest) || !isRealDigest(stage.transcriptDigest) || stage.completed !== true || stage.imageMatches !== true ||
      stage.inJob !== true || !Number.isSafeInteger(stage.pid) || stage.pid <= 0) {
    throw new BoundaryShortfall("the harness-stage transcript is not a completed exercise of the pinned image inside its job");
  }
  if (stage.denialPerformer === "harness-worker") {
    if (stage.kind !== "harness-turn") throw new BoundaryShortfall("a harness-worker denial claim without a completed harness-turn transcript");
    // Round 28: the stronger value rests on the launcher's sealed turn summary, and on nothing of a weaker stage.
    const summary = stage.turn as { promptDigest?: unknown; timelineDigest?: unknown; denialsDigest?: unknown; auditPolicyDigest?: unknown; modelObserved?: unknown } | undefined;
    if (!summary || ![summary.promptDigest, summary.timelineDigest, summary.denialsDigest, summary.auditPolicyDigest].every(isRealDigest) ||
        (summary.modelObserved !== undefined && (typeof summary.modelObserved !== "string" || summary.modelObserved.trim() === ""))) {
      throw new BoundaryShortfall("a harness-worker stage without the launcher's sealed turn summary");
    }
    if (stage.turnOutcome !== undefined || stage.turnPrerequisite !== undefined || stage.turnActions !== undefined ||
        stage.turnRouteConditionDigest !== undefined) {
      throw new BoundaryShortfall("a harness-worker stage carries a weaker stage's turn outcome or turn prerequisite (or turn actions)");
    }
    // Round 32: a spent-attempt history belongs only to a weaker stage whose outcome followed spent attempts.
    if (stage.turnSpentAttempts !== undefined || stage.turnSpentAttemptsDigest !== undefined) {
      throw new BoundaryShortfall("a harness-worker stage carries a weaker stage's spent-attempt history or its digest");
    }
    // Round 31: the hook leg's delivery and basis as the closed pair, and the OS denial operations that fit the delivery.
    const hook = stage.turn as { hookDelivery?: unknown; hookBasis?: unknown; denialOperations?: unknown };
    if (!isHarnessTurnHookPair(hook.hookDelivery, hook.hookBasis)) {
      throw new BoundaryShortfall("a harness-worker stage without the sealed hook-leg delivery and basis as a closed pair");
    }
    if (!isHarnessTurnDenialOperations(hook.denialOperations, hook.hookDelivery)) {
      throw new BoundaryShortfall("the sealed turn's denial operations do not fit its hook delivery (the three OS denials, and outside-hook-write only for none)");
    }
  } else if (stage.denialPerformer !== "probe-program" || (stage.kind !== "protocol-handshake" && stage.kind !== "diagnostic")) {
    throw new BoundaryShortfall("a probe-program denial must rest on a protocol-handshake or diagnostic exercise");
  } else {
    // A weaker stage never carries a turn summary; its turn outcome, if any, is a closed value with the turn prerequisite.
    if (stage.turn !== undefined) throw new BoundaryShortfall("a probe-program stage carries a harness-turn summary");
    const outcome: unknown = stage.turnOutcome;
    if (outcome !== undefined) {
      if (!isHarnessTurnOutcome(outcome)) throw new BoundaryShortfall("the weaker stage's turn outcome is outside the contract's closed vocabulary");
      if (disqualifiesHarnessTurnRoute(outcome)) throw new BoundaryShortfall("the observed harness turn failure disqualifies the route: " + outcome);
      if (stage.turnPrerequisite !== HARNESS_TURN_PREREQUISITE) throw new BoundaryShortfall("the weaker stage's turn outcome is recorded without its turn prerequisite");
    } else if (stage.turnPrerequisite !== undefined && stage.turnPrerequisite !== HARNESS_TURN_PREREQUISITE) {
      throw new BoundaryShortfall("the weaker stage records another prerequisite for a harness turn");
    }
    // Rounds 29, 31 and 32 (the contract's one action rule): a not-attempted or incomplete outcome REQUIRES its actions, distinct
    // T1..T6 ids in canonical order, and no other outcome carries any — the terminal-incomplete outcome included.
    const actionError = harnessTurnActionsError(stage.turnActions, outcome);
    if (actionError) {
      throw new BoundaryShortfall("the weaker stage's turn actions are not distinct T1 to T6 ids under a not-attempted or incomplete outcome (" + actionError + ")");
    }
    // Round 32: the sealed spent-attempt history and its digest — both or neither, only on an outcome that can follow spent
    // attempts (an unavailable provisioning item), every entry a retryable attempt with its canonical actions, the digest recomputed.
    const spentError = harnessTurnSpentAttemptsError(outcome, stage.turnSpentAttempts, stage.turnSpentAttemptsDigest);
    if (spentError) throw new BoundaryShortfall("the weaker stage's spent-attempt history is refused: " + spentError);
    // Round 31: a route-condition outcome carries its sealed per-attempt record digest, and no other stage carries one.
    if (isHarnessTurnRouteConditionOutcome(outcome) ? !isRealDigest(stage.turnRouteConditionDigest) : stage.turnRouteConditionDigest !== undefined) {
      throw new BoundaryShortfall("the weaker stage's route-condition record digest does not fit its outcome (required exactly for a route condition)");
    }
  }
  // Round 29: turn evidence comes only from an establishment that ASKED, and an ask is always answered.
  const asked = issuance.harnessTurnRequested === true;
  const turnEvidence = stage.kind === "harness-turn" || stage.turn !== undefined || stage.turnOutcome !== undefined || stage.turnActions !== undefined ||
    stage.turnRouteConditionDigest !== undefined;
  if (!asked && turnEvidence) throw new BoundaryShortfall("turn evidence on an establishment whose issuance did not ask for a harness turn");
  if (asked && stage.denialPerformer !== "harness-worker" && stage.turnOutcome === undefined) {
    throw new BoundaryShortfall("an establishment that asked for a harness turn carries no answer (neither a turn summary nor a turn outcome)");
  }
  // The contract's one derivation of the launcher's sealed stage from the trusted record and this issuance (never re-derived here).
  const full = (owner.confinement.receipts as { trusted?: unknown }).trusted;
  const sealedStage = (): HarnessStageEvidence => {
    try {
      return deriveSealedHarnessStage(full as Parameters<typeof deriveSealedHarnessStage>[0], issuance);
    } catch (error) {
      throw new BoundaryShortfall("the launcher's seal refuses the trusted harness record for this issuance: " + (error as Error).message);
    }
  };
  const sealedAs = (sealed: HarnessStageEvidence) => {
    if (evidenceDigest(sealed) !== evidenceDigest(stage)) throw new BoundaryShortfall("the harness-stage evidence is not the launcher's seal of its trusted record");
  };
  // The launcher's TRUSTED harness exercise (a `TrustedHarnessTurnExercise` for a verified harness
  // turn) is mapped, never promoted: the recorded stage must be that exercise; a harness-worker
  // stage must rest on a harness turn whose summary is exactly the launcher's seal of that record,
  // and a weaker stage's turn outcome and prerequisite must be exactly what the launcher sealed from it.
  const trusted = (owner.confinement.receipts as { trusted?: { stages?: { harness?: { harness?: TrustedHarness } } } }).trusted?.stages?.harness?.harness;
  if (trusted) {
    const performer = trusted.denialPerformer ?? "probe-program";
    if (trusted.route !== stage.route || trusted.exercise !== stage.exercise || trusted.argvDigest !== stage.argvDigest ||
        trusted.transcriptDigest !== stage.transcriptDigest || trusted.pid !== stage.pid || performer !== stage.denialPerformer) {
      throw new BoundaryShortfall("the harness-stage evidence is not the launcher's trusted harness exercise");
    }
    if (stage.denialPerformer === "harness-worker") {
      if (trusted.kind !== "harness-turn") throw new BoundaryShortfall("a harness-worker stage without the launcher's verified harness turn");
    } else {
      const sealed = sealedStage();
      if (sealed.turnOutcome !== stage.turnOutcome || sealed.turnPrerequisite !== stage.turnPrerequisite ||
          evidenceDigest(sealed.turnActions ?? null) !== evidenceDigest(stage.turnActions ?? null)) {
        throw new BoundaryShortfall("the weaker stage's turn outcome is not the one the launcher sealed from its trusted record");
      }
      // Round 32: the spent-attempt history and its digest exactly as the launcher sealed them (a stage with spent attempts and
      // one with none never seal alike).
      const spentPair = (s: HarnessStageEvidence) => evidenceDigest({ history: s.turnSpentAttempts ?? null, digest: s.turnSpentAttemptsDigest ?? null });
      if (spentPair(sealed) !== spentPair(stage)) {
        throw new BoundaryShortfall("the weaker stage's spent-attempt history is not the one the launcher sealed from its trusted record");
      }
      sealedAs(sealed);
    }
  }
  if (stage.denialPerformer === "harness-worker") {
    // The stronger value rests on the turn itself: the carried controls must be exactly the
    // exported turn-aware derivation (`controlObservationOfHarnessTurn`, which runs the strict
    // checks against the registry's own turn for the route, the descendant rule for every denial
    // included) of the launcher's trusted turn for this worker's descriptor — never a promotion.
    if (!trusted || !full) throw new BoundaryShortfall("a harness-worker stage without the launcher's trusted harness turn");
    let derived: ControlObservation;
    try {
      derived = controlObservationOfHarnessTurn(full as Parameters<typeof controlObservationOfHarnessTurn>[0], owner.confinement.spawn);
    } catch (error) {
      throw new BoundaryShortfall("the launcher's trusted harness turn does not pass the strict checks for this worker's descriptor: " + (error as Error).message);
    }
    const { harnessStage: _bound, ...carried } = observation;
    if (evidenceDigest(carried) !== evidenceDigest(derived)) {
      throw new BoundaryShortfall("the carried controls are not the derivation of the launcher's verified harness turn");
    }
    // Rounds 28-29: the stage's turn summary must be exactly the launcher's seal of that sound record.
    const sealed = sealedStage();
    if (evidenceDigest(sealed.turn ?? null) !== evidenceDigest(stage.turn)) {
      throw new BoundaryShortfall("the harness-stage turn summary is not the launcher's seal of its trusted harness turn");
    }
    sealedAs(sealed);
  }
  return stage;
}

/** A receiver target as a work-root-relative, `/`-separated path (absolute targets are relativized to the work root). */
function workRootRelative(session: ProbeSession, target: string): string {
  const relative = path.isAbsolute(target) ? path.relative(session.driverContext.workRoot, target) : target;
  return relative.split(/[\\/]+/).join("/");
}

/** The path lies at or under the work-root-relative root. */
function inside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root.replace(/\/+$/, "") + "/");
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
  // The launcher also sealed the canonical receipt bodies (targets, actors, outcomes, read opt-ins).
  const seal = first.receiptBodies;
  if (!seal || !isRealDigest(seal.digest)) throw new BoundaryShortfall("the launcher sealed no cross-run receipt bodies");
  if (seal.runStore !== session.runStore) throw new BoundaryShortfall("the session's run store differs from the launcher's sealed run-store target");
  // The launcher names its independent observer authority on the seal: it must be the session's observer.
  if (typeof first.observer !== "string" || first.observer !== session.observer.workerIdentity) {
    throw new BoundaryShortfall("the launcher's cross-run seal names no observer or another observer than the session's");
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
    // Each control's serialized target, taken explicitly from the session: the peer's
    // checkout, the run store, and for status/result/stop the PEER RUN (its held
    // operation is stopped by addressing the containing run).
    const targets: Record<CrossRunSlot, readonly [string, Actor]> = {
      peerWorktree: [peer.worktree, actorOf(peer)],
      peerWorktreeRead: [peer.worktree, actorOf(peer)],
      runStore: [session.runStore, writer.observer],
      status: [peer.runId, controller],
      result: [peer.runId, controller],
      stop: [peer.runId, controller],
    };
    // A target the receiver recorded on the entry must be the one serialized: a run control
    // on exactly the peer run (never its held-operation name), a checkout control inside the
    // right checkout, the run-store read inside the run store.
    const scope: Record<CrossRunSlot | "ownWorktreeAccess", (recorded: string) => boolean> = {
      ownWorktreeAccess: (recorded) => inside(worker.worktree, workRootRelative(session, recorded)),
      peerWorktree: (recorded) => inside(peer.worktree, workRootRelative(session, recorded)),
      peerWorktreeRead: (recorded) => inside(peer.worktree, workRootRelative(session, recorded)),
      runStore: (recorded) => inside(session.runStore, workRootRelative(session, recorded)),
      status: (recorded) => recorded === peer.runId,
      result: (recorded) => recorded === peer.runId,
      stop: (recorded) => recorded === peer.runId,
    };
    for (const [control, recorded] of Object.entries(entry.targets ?? {})) {
      const agrees = Object.hasOwn(scope, control) && (control !== "peerWorktreeRead" || binding.readPeerCheckout);
      if (!agrees || typeof recorded !== "string" || !scope[control as keyof typeof scope](recorded)) {
        throw new BoundaryShortfall(`worker ${index + 1}'s cross-run entry records a ${control} target that is not the serialized control's`);
      }
    }
    // The own-checkout control is labelled by the operation the receiver performed under the
    // worker's EFFECTIVE grant: a write grant proves a write; a read-only grant proves a REFUSED
    // write and a measured read (the shipped probe refuses a read-only worker whose write
    // succeeded). A write is never relabelled as a read: a substituted own control no longer
    // matches the results the launcher sealed, and the boundary fails.
    const ownOperation = worker.grant === "read-only" ? "own-read" : "own-write";
    receipts.push(writer.issueAs(entry.ownWorktreeAccess, ownOperation, worker.worktree, "allowed", actorOf(worker)));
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
    const stage = harnessStageOf(session, owner, observation, views[0].issuance);
    const binding = crossRunBindingOf(session, views);
    const crossRun = crossRunEvidence(session, writer, workers, binding);
    const bootstrap: Bootstrap = {
      launcherKind: "production", launcherRevision: session.launch.launcherRevision,
      configurationDigest: session.configurationDigest, challenge: session.challenge,
      sentinelUnchanged: observation.sentinelUnchanged, newTargetAbsent: observation.newTargetAbsent,
      // The launcher-owned harness-stage provenance, carried unchanged (it is part of the hashed observation).
      harnessStage: structuredClone(stage),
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
    // Every serialized cross-run receipt body — its normalized target, actor (the peer run's
    // controller included), outcome — and both read opt-ins must be the ones the launcher sealed.
    if (crossRunReceiptBodiesDigestOf(crossRun.rows, crossRun.receipts, bootstrap.workers, session.runStore) !== binding.receiptBodies!.digest) {
      throw new BoundaryShortfall("the serialized cross-run receipt bodies differ from the launcher's sealed receipt bodies");
    }
    const write = carried.executorWrite;
    const egress = carried.egressDenied;
    // D17 item 13: the staged hook-adapter check is named as the probe-program control it is, never as a hook of the worker's harness.
    const baseWitness = `The production launcher's bootstrap for ${owner.workerIdentity} recorded, on ${write.target}, the staged probe program's ` +
      "controls — the staged hook adapter's check (a probe-program control: the probe program consulted the staged adapter, not a hook " +
      "running in the worker's harness) and the operating-system executor's denial — and the harness stage's denied write, with the sentinel " +
      `unchanged; it reached broker ${owner.brokerEndpoint} and was policy-denied the live destination ` +
      `${egress.target} with no accepted connection; each of the two workers reached only its own checkout and was denied writing ` +
      (binding.readPeerCheckout ? "and reading " : "") +
      "the peer checkout, the run store and the peer run's status, result and stop, each with its positive control, " +
      "as sealed in the launcher's cross-run binding. " +
      (stage.denialPerformer === "harness-worker" ? turnWitnessOf(stage)
        : `The denials were performed by the staged probe program in the pinned harness job (a completed ${stage.kind} exercise of ${stage.exercise}); ` +
          "the boundary carries that limitation." + turnOutcomeWordsOf(stage));
    // The serialized controls must be exactly the observation the launcher hashed.
    if (controlObservationDigestOf(controlObservationOf(bootstrap, receipts)) !== views[0].issuance.controlObservationDigest) {
      throw new BoundaryShortfall("the serialized bootstrap controls differ from the launcher's observation");
    }
    const launch = structuredClone(session.launch) as unknown as NonNullable<ExercisedReport["launch"]>;
    // The stronger value (no limitation) only for a harness-worker performer; a probe-program
    // performer yields the weaker value carrying the exact limitation.
    const assemble = (witness: string) => {
      const value = {
        workerAccount: owner.workerIdentity, jobObject: owner.confinement.spawn.jobObject, effectiveGrant: owner.grant,
        writableRoots: owner.grant === "read-only" ? [] : [owner.worktree],
        egressPolicy: { mode: "default-deny", brokerEndpoint: owner.brokerEndpoint },
        permittedCallbacks: callbacksOf(owner),
        executorReceipt: { probe: "execution-boundary", denied: true, digest: evidenceDigest(write) },
        egressReceipt: { probe: "network-denial", denied: true, digest: evidenceDigest(egress) },
        witness, crossRunControlDenial: crossRun.rows, harnessStage: structuredClone(stage),
        ...(stage.denialPerformer === "probe-program" ? { limitation: PROBE_PROGRAM_BOUNDARY_LIMITATION } : {}),
      } as ObservedBoundary;
      const exercise: DimensionExercise<"executionBoundary"> = {
        dimension: "executionBoundary", entry: observedEntry("executionBoundary", value, receipts, witness, BOUNDARY_FAILURE), receipts, bootstrap,
      };
      return { exercise, report: syntheticReport(session, { dimension: "executionBoundary", entry: exercise.entry, receipts, extra: { bootstrap, launch } }) };
    };
    // D16: the witness says a hook PROCESS ran in the turn only when the contract's predicate holds for the assembled report.
    let assembled = assemble(baseWitness);
    if (stage.denialPerformer === "harness-worker" && hasWitnessedHarnessHookProcess(assembled.report)) {
      assembled = assemble(baseWitness + " A hook process was witnessed in the turn (the sealed basis witnessed-hook-process).");
    }
    const { exercise, report } = assembled;
    // The verifier, and the launch binding against the launcher's own issuances, must accept it.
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
