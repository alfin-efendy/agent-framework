// The GATE-3 leg providers of W6-X (plan phase-1-wave-6-7 section 6): one provider per
// required real leg W6-X owns, plus the two rehearsal legs. Round C assembles them with
// W6-DETACH's detached-client providers in `gates/gate-3-cross-harness.ts`.
//
//   narrowed-grant-receiver   real; runs today through the production receiver
//   (each harness-dependent leg below FAILS, before any dispatch, when its selection's only
//   obstacle is a sealed `failed:` turn outcome on a provisioned, consented runner; round 28)
//   writers-two-harnesses,    real; withheld (`unsupported`) on the exact prerequisites
//   negative-writers,               of plan.ts, else the writer sequence runs through the
//   interrupt-race-resumers,        production daemon on the selected writer pair
//   exact-two-commit-merge
//   cross-model-live,         real; withheld on the exact prerequisites, else the pattern
//   same-family-rejected-live       runs on the selected different-family pair
//   narrowed-grant-os-denial  real; withheld on the exact prerequisites, else the live
//                                   control (os-denial.ts) runs on the selected verified
//                                   harness-turn route through the production daemon and
//                                   the launcher's own issuance and bound observation
//   git-admin-denied,         real OS-only legs (plan 1.1, RB-N03): withheld only on missing
//   cross-run-denials               os.* items; the launcher-owned probe program observes the
//                                   two live workers independently of any harness, so they
//                                   need NO declared exercised harness route
//   commit-service-rehearsal  rehearsal; never counts toward a real leg
//   cross-model-rehearsal     rehearsal; never counts toward a real leg
//
// A real leg passes only with typed evidence (`REQUIRED_LEG_EVIDENCE`): its own
// production artifact under `suites/gate-3/<revision>/`, the selected routes and a
// production-bootstrap confinement reference. A rehearsal carries no leg evidence and
// is written under `.../rehearsal/` labelled `source: "rehearsal"`.

import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { gate3TurnWithholdingReason, type ControlObservation, type LaunchIssuanceRecord, type LegEvidence, type OsControlConfinementRecord } from "@afw/schemas";
import type { LauncherCrossRunObservation } from "@afw/workflow";
import {
  gateEvidenceDir, isOsOnlyConfinementLeg, readLauncherIssuance,
  type LegProvider, type Phase1Context, type Phase1Leg, type RouteOutcome,
} from "../lib/phase1.ts";
import { HermeticGitRunner } from "../lib/git.ts";
import { rehearsalCrossModelHost, runCrossModel } from "./cross-model.ts";
import {
  CONFINED_LEGS, confinementEvidence, CROSS_MODEL_LEGS, gate3LegPrerequisites, gate3LegTurnFailure, gate3Plan, probeRouteEvidence, WRITER_LEGS,
  type ConfinedLeg, type CrossModelLeg, type Gate3Plan, type WriterLeg,
} from "./plan.ts";
import { realOsDenialHost, runOsDenialControl } from "./os-denial.ts";
import { productionRaceRefusal, type ProductionRaceChildren } from "./race.ts";
import { realCrossModelHost, realSequenceHost } from "./real-hosts.ts";
import { ReceiverRecorder, receiverDaemonOptions, runReceiverChecks } from "./receiver.ts";
import {
  writeProductionArtifact, writeRehearsalArtifact, type CrossModelRecord, type WriterSequenceRecord,
} from "./records.ts";
import { rehearsalSequenceHost } from "./rehearsal/host.ts";
import { createScene } from "./scene.ts";
import { runWriterSequence } from "./sequence.ts";
import {
  crossModelLiveViolations, mergeViolations, negativeWriterViolations, raceViolations, receiverViolations, sameFamilyViolations,
  crossRunObservationError, substitutionViolations, writerPairViolations, writerSequenceViolations, type ConfinementRecord, type OsControlRecord,
  w6xLegVerifiers,
} from "./verifiers.ts";

/**
 * An OS-only outcome: the record plus, for `cross-run-denials`, the launcher's two sealed
 * receiver observations in issuance order (checked in memory, never written).
 */
export interface OsControlOutcome {
  readonly record: OsControlConfinementRecord;
  readonly observations?: readonly [LauncherCrossRunObservation, LauncherCrossRunObservation];
}

/** Seams Round C composes on the provisioned runner (absent: those legs FAIL when they must run). */
export interface Gate3Seams {
  /**
   * The PRODUCTION race children (`race.ts`: `productionRaceChildren({ entry, env })`): child
   * processes of the composition's entry module that compose the REAL daemon and run
   * `runRaceChild` with `composeProductionWriterScene`. A rehearsal race child does not
   * type-check here and is refused at run time (every writer leg fails before any dispatch);
   * absent, the race is recorded empty and only `interrupt-race-resumers` fails.
   */
  readonly race?: ProductionRaceChildren;
  /**
   * The live controls of the two OS-only legs over the provisioned launcher. The providers call
   * it ONLY for `git-admin-denied` and `cross-run-denials`, with no route (the launcher-owned
   * probe program is their harness-independent observer) and the `osControlAttempt` to establish
   * BOTH workers with (`LaunchRequest.osControlAttempt`: the report revision, a fresh attempt
   * nonce and the ORDERED worker-id pair); their record carries that nonce and lists the
   * issuances in that order. The OS-denial leg runs its own live control (os-denial.ts) and
   * never calls this seam; the parameter types are unchanged for the existing compositions.
   */
  readonly confinement?: (ctx: Phase1Context, leg: ConfinedLeg, route: RouteOutcome | undefined,
    osControlAttempt?: { readonly revision: string; readonly nonce: string; readonly workerIds: readonly [string, string] }) =>
    Promise<ConfinementRecord | OsControlOutcome>;
  /**
   * The launcher's control observation bound into a supervisor-admitted worker's issuance: the
   * launcher's own reader, `(digest) => readLauncherControlObservation(digest, workRoot)` (contract
   * round 19; os-denial.ts `NEEDS_CONTROL_OBSERVATION`). The live `narrowed-grant-os-denial`
   * control needs it; absent, that leg fails before any dispatch on a provisioned runner.
   */
  readonly controlObservationOf?: (issuanceDigest: string) => ControlObservation | undefined;
}

const fail = (name: string, kind: Phase1Leg["kind"], reason: string): Phase1Leg => ({ name, kind, outcome: "fail", reason });
const evidenceRoot = (ctx: Phase1Context) => path.join(ctx.workRoot, ...gateEvidenceDir("gate-3", ctx.revision).split("/"));

/** Per-context shared state: one plan, one writer sequence, one cross-model run for all their legs. */
interface Shared {
  readonly plan: Gate3Plan;
  writers?: Promise<WriterSequenceRecord>;
  crossModel?: Promise<CrossModelRecord>;
}
const shared = new WeakMap<Phase1Context, Shared>();
function sharedOf(ctx: Phase1Context): Shared {
  let state = shared.get(ctx);
  if (!state) shared.set(ctx, state = { plan: gate3Plan(ctx) });
  return state;
}

/**
 * A real leg: FAILED by a sealed turn failure that is its selection's only obstacle (round 28),
 * else withheld on its exact prerequisites, otherwise its mechanism runs. Neither of the first
 * two ever dispatches.
 */
function realLeg(name: WriterLeg | CrossModelLeg | ConfinedLeg, run: (ctx: Phase1Context, plan: Gate3Plan) => Promise<Phase1Leg>): LegProvider {
  return {
    gate: "GATE-3", kind: "real", name,
    async provide(ctx) {
      const { plan } = sharedOf(ctx);
      const failure = gate3LegTurnFailure(name, plan);
      if (failure) return [fail(name, "real", failure)];
      const ids = gate3LegPrerequisites(name, plan);
      // Round 32: the contract's reason — for a route withheld by the cap after spent attempts it names the cap, the number
      // of spent attempts and their outcomes, so such a row never reads like a route refused before spending.
      if (ids.length > 0) return [{ name, kind: "real", outcome: "unsupported", reason: gate3TurnWithholdingReason(name, ids, plan.context), prerequisites: ids }];
      return [await run(ctx, plan)];
    },
  };
}

/** Bind a production record to its leg: the leg's own artifact plus its route and confinement references. */
function evidenced(ctx: Phase1Context, name: WriterLeg | CrossModelLeg | ConfinedLeg, record: { source: "production" | "rehearsal"; revision: string },
  routes: readonly RouteOutcome[], confined: RouteOutcome | undefined, problems: readonly string[]): Phase1Leg {
  const artifact = writeProductionArtifact(ctx.workRoot, name, { ...record, mechanism: name });
  if (problems.length > 0) return fail(name, "real", problems.join("; "));
  const confinement = confined ? confinementEvidence(confined, ctx.workRoot) : undefined;
  if (!confinement && !isOsOnlyConfinementLeg(name)) {
    return fail(name, "real", "the selected route carries no production-bootstrap confinement with two distinct issued principals");
  }
  const evidence: LegEvidence[] = [...(confinement ? [confinement] : []), ...routes.map(probeRouteEvidence), artifact];
  return { name, kind: "real", outcome: "pass", evidence };
}

const WRITER_PART: Readonly<Record<WriterLeg, (r: WriterSequenceRecord) => string[]>> = {
  "writers-two-harnesses": writerPairViolations,
  "negative-writers": negativeWriterViolations,
  "interrupt-race-resumers": (r) => raceViolations(r, { crossProcess: true }),
  "exact-two-commit-merge": mergeViolations,
};

function writerLeg(name: WriterLeg, seams: Gate3Seams): LegProvider {
  return realLeg(name, async (ctx, plan) => {
    const pair = plan.writerPair;
    if (!pair) return fail(name, "real", "no two declared harnesses were exercised in GATE-2 although no prerequisite is missing");
    // Without production race children the race leg fails up front (no paid race); a race seam
    // that is not a minted PRODUCTION child is refused by `productionRace` inside the host, so
    // every writer leg fails before any paid dispatch.
    if (name === "interrupt-race-resumers" && seams.race === undefined) return fail(name, "real", productionRaceRefusal(undefined)!);
    const state = sharedOf(ctx);
    state.writers ??= runWriterSequence(realSequenceHost(ctx, pair, seams.race), "writer-sequence");
    const record = await state.writers;
    return evidenced(ctx, name, record, pair, pair[0], WRITER_PART[name](record));
  });
}

function crossModelLeg(name: CrossModelLeg): LegProvider {
  return realLeg(name, async (ctx, plan) => {
    const pair = plan.crossModelPair;
    if (!pair) return fail(name, "real", "no two declared exercised routes of different model families although no prerequisite is missing");
    const state = sharedOf(ctx);
    state.crossModel ??= runCrossModel(realCrossModelHost(ctx, pair), "cross-model");
    const record = await state.crossModel;
    const problems = name === "cross-model-live" ? crossModelLiveViolations(record) : sameFamilyViolations(record);
    return evidenced(ctx, name, record, [pair.producer, pair.reviewer], pair.producer, problems);
  });
}

/**
 * The confined legs. The OS-only legs (the contract's `OS_ONLY_CONFINEMENT_LEGS`) are
 * observed by the launcher-owned probe program with two live workers: they get no route
 * and carry only their own artifact (round 9). The OS-denial leg runs its live control on
 * the selected verified harness-turn route (os-denial.ts).
 */
function confinedLeg(name: ConfinedLeg, seams: Gate3Seams): LegProvider {
  return realLeg(name, async (ctx, plan) => {
    if (!isOsOnlyConfinementLeg(name)) return osDenialLeg(ctx, plan, seams);
    if (!seams.confinement) return fail(name, "real", `the live ${name} controls are not composed over the provisioned launcher`);
    const id = randomUUID();
    const attempt = { revision: ctx.revision, nonce: `gate3-${name}-${id}`, workerIds: [`${name}-worker-a-${id}`, `${name}-worker-b-${id}`] as const };
    const outcome = await seams.confinement(ctx, name, undefined, attempt);
    const record: ConfinementRecord = "record" in outcome ? outcome.record : outcome;
    const observations = "record" in outcome ? outcome.observations : undefined;
    if ((record as Partial<OsControlRecord>).attemptNonce !== attempt.nonce) {
      return fail(name, "real", "the OS control record does not carry this attempt's nonce");
    }
    const issued = record.issuances.map((digest) => readLauncherIssuance(digest, ctx.workRoot));
    const pair = issued.length === 2 && issued.every(Boolean) ? issued as unknown as readonly [LaunchIssuanceRecord, LaunchIssuanceRecord] : undefined;
    const identity = pair && name === "cross-run-denials"
      ? crossRunObservationError(record as OsControlConfinementRecord, pair, observations, ctx.workRoot) : undefined;
    const problem = identity ?? w6xLegVerifiers({ issuanceOf: (digest) => readLauncherIssuance(digest, ctx.workRoot) })[name](record,
      { revision: ctx.revision, leg: name, routes: [], ...(pair ? { issuances: pair } : {}) });
    return evidenced(ctx, name, record, [], undefined, problem ? [problem] : []);
  });
}

/**
 * The live OS-denial control on the selected verified harness-turn route: the production
 * daemon admits the OS-required step on its confined launch and the launcher's bound
 * observation shows the harness worker's write OS-denied; the same step is refused where
 * only a tool-policy observation exists. Without the launcher's observation primitive the
 * leg fails BEFORE any dispatch with the exact missing piece.
 */
async function osDenialLeg(ctx: Phase1Context, plan: Gate3Plan, seams: Gate3Seams): Promise<Phase1Leg> {
  const name = "narrowed-grant-os-denial";
  const route = plan.confinedRoute;
  if (!route) return fail(name, "real", "no declared harness was exercised in GATE-2 although no prerequisite is missing");
  let record;
  try {
    record = await runOsDenialControl(realOsDenialHost(ctx, route, seams.controlObservationOf));
  } catch (error) {
    return fail(name, "real", error instanceof Error ? error.message : String(error));
  }
  const problem = w6xLegVerifiers({ issuanceOf: (digest) => readLauncherIssuance(digest, ctx.workRoot) })[name](record,
    { revision: ctx.revision, leg: name, routes: [route.report] });
  return evidenced(ctx, name, record, [], route, problem ? [problem] : []);
}

/** The receiver leg: always runs (no provisioning prerequisite), through the production receiver. */
const receiverLeg: LegProvider = {
  gate: "GATE-3", kind: "real", name: "narrowed-grant-receiver",
  async provide(ctx) {
    const name = "narrowed-grant-receiver";
    const scene = createScene(path.join(evidenceRoot(ctx), "scenes"), "receiver");
    const recorder = new ReceiverRecorder();
    const { daemon } = await ctx.daemonFactory({
      gate: "GATE-3", scope: name,
      options: { workRoot: scene.workRoot, repoDir: scene.repo, gitRunner: new HermeticGitRunner(path.join(scene.dir, "runner-git")),
        ...receiverDaemonOptions(recorder) },
    });
    let record;
    try {
      record = await runReceiverChecks(daemon, recorder, "production", ctx.revision);
    } finally {
      await daemon.close();
    }
    const artifact = writeProductionArtifact(ctx.workRoot, name, record);
    const problems = receiverViolations(record);
    return [problems.length > 0 ? fail(name, "real", problems.join("; ")) : { name, kind: "real", outcome: "pass", evidence: [artifact] }];
  },
};

/** The commit-service rehearsal: the same sequence with recording writers; never counts. */
const commitServiceRehearsal: LegProvider = {
  gate: "GATE-3", kind: "rehearsal", name: "commit-service-rehearsal",
  async provide(ctx) {
    const name = "commit-service-rehearsal";
    const record = await runWriterSequence(rehearsalSequenceHost(path.join(evidenceRoot(ctx), "rehearsal", "s"), ctx.revision), name);
    writeRehearsalArtifact(ctx.workRoot, name, record as WriterSequenceRecord & { source: "rehearsal" });
    const problems = writerSequenceViolations(record, { crossProcess: true });
    return [problems.length > 0 ? fail(name, "rehearsal", problems.join("; ")) : { name, kind: "rehearsal", outcome: "pass" }];
  },
};

/** The cross-model rehearsal: the pattern through the real supervisor with recording identities; never counts. */
const crossModelRehearsal: LegProvider = {
  gate: "GATE-3", kind: "rehearsal", name: "cross-model-rehearsal",
  async provide(ctx) {
    const name = "cross-model-rehearsal";
    const record = await runCrossModel(rehearsalCrossModelHost(path.join(evidenceRoot(ctx), "rehearsal", "s"), ctx.revision, ctx.repoRoot), name);
    writeRehearsalArtifact(ctx.workRoot, name, record as CrossModelRecord & { source: "rehearsal" });
    const problems = [...crossModelLiveViolations(record), ...sameFamilyViolations(record), ...substitutionViolations(record)];
    return [problems.length > 0 ? fail(name, "rehearsal", problems.join("; ")) : { name, kind: "rehearsal", outcome: "pass" }];
  },
};

/** Every W6-X GATE-3 leg provider (the detached-client legs belong to W6-DETACH). */
export function gate3LegProviders(seams: Gate3Seams = {}): LegProvider[] {
  return [
    receiverLeg,
    ...CONFINED_LEGS.map((name) => confinedLeg(name, seams)),
    ...WRITER_LEGS.map((name) => writerLeg(name, seams)),
    ...CROSS_MODEL_LEGS.map((name) => crossModelLeg(name)),
    commitServiceRehearsal,
    crossModelRehearsal,
  ];
}
