// The GATE-3 leg plan (W6-X; plan phase-1-wave-6-7 section 6): from the GATE-2 summary,
// the bound provisioning snapshot and the declaration, which selections are available
// (the writer pair on two distinct declared harnesses, a different-FAMILY producer/
// reviewer pair, a confined route) and the EXACT prerequisites that withhold each leg.
//
// Route selection uses ONLY the GATE-2 routes the contract VERIFIED: `runGate3` (evaluator.ts)
// calls `gate3EvidenceContextFromSummary` against the trusted issuance, runner tuple (with
// its trusted model-family resolver), route inventory and snapshot BEFORE any provider
// runs, and binds that verified context here. A provider asked for legs without a bound,
// consistent context selects nothing, so unverified rows can never start paid work.
// Families come from the verified context's trusted resolution, never from labels.
//
// The prerequisite rule, one per leg, closed vocabulary only, canonical order:
//   - every detected-missing runner item (`os.*`) — no confined leg runs without them;
//   - for a leg whose pass needs live spend (the writer, cross-model and OS-denial legs,
//     round 10), `operator.live-spend-consent` when detection finds it missing;
//   - only while the leg's required selection is unavailable: the detected-missing items
//     of each DECLARED harness (a declared item missing is a regression, which the leg
//     rule turns into a failure), `operator.harness-provisioning` when detected missing
//     and, for a cross-model leg with OpenCode declared, its free-model reachability;
//   - for a cross-model leg whose VERIFIED, family-resolved selection yields no pair of
//     two distinct known families (`gate3SelectionPrerequisites`): the derived
//     `selection.distinct-model-families` when declared routes were exercised (two models
//     of one family are not a pair), or when nothing else withholds the leg;
//   - for a harness-dependent leg (round 10) whose verified routes carry only probe-program
//     denials (no witnessed harness-worker denials): the derived `probe.harness-turn`. The
//     contract REQUIRES it on every withheld harness-dependent leg it derives it for, so it is
//     named whenever the contract derives it — beside every concurrent blocker, whether or not
//     any route passed this runner's probe rule (W67C-005);
//   - for a harness-dependent leg (round 28), the turn provisioning item `os.denial-audit`
//     exactly as the contract derives it from the bound detection (`gate3SelectionPrerequisites`):
//     on each of the seven legs whether or not its selection is available, beside every other
//     blocker — never on the two OS-only legs (the contract derives nothing for them);
//   - for a harness-dependent leg whose selection is withheld by the routes' SEALED turn outcomes
//     (round 28: `unavailable:<item>` or `not-requested:<item>`, a route condition, or a cap
//     refusal `unavailable:operator.live-spend-consent` with consent detected), exactly the items
//     of the contract's verified turn selection, which its derivation carries; a route condition
//     contributes no vocabulary item.
// A selection whose ONLY obstacle is a sealed `failed:` turn outcome on a provisioned, consented
// runner is not withheld: the leg FAILS by that outcome (`gate3LegTurnFailure`, the contract's
// `gate3TurnFailure`), before any dispatch, never `unsupported`.
// Only routes with witnessed harness-worker denials (`harnessWorkerDenials`) are selected.
// Each id is kept only when the contract admits it for the leg
// (`gate3PrerequisiteAdmissible`). An empty list means the leg must RUN.

import { evidenceDigest, gate3TurnFailure, TURN_PROVISIONING_ITEMS, type ConfinementEvidence, type ProbeRouteEvidence } from "@afw/schemas";
import {
  canonicalPrerequisites, detectedMissing, gate3EvidenceContextOf, gate3PrerequisiteAdmissible, gate3SelectionOf, gate3SelectionPrerequisites,
  HARNESS_TURN_PREREQUISITE, harnessItems, PHASE1_DRIVER_IDS, pinKeyOf, probeLegOf, provisioningSnapshotOf, readLauncherIssuance, RUNNER_PROVISIONING_ITEMS,
  type Gate3EvidenceContext, type Phase1Context, type ProvisioningItemId, type ProvisioningSnapshot, type RouteOutcome,
} from "../lib/phase1.ts";

export const WRITER_LEGS = ["writers-two-harnesses", "negative-writers", "interrupt-race-resumers", "exact-two-commit-merge"] as const;
export const CROSS_MODEL_LEGS = ["cross-model-live", "same-family-rejected-live"] as const;
export const CONFINED_LEGS = ["narrowed-grant-os-denial", "git-admin-denied", "cross-run-denials"] as const;
export type WriterLeg = (typeof WRITER_LEGS)[number];
export type CrossModelLeg = (typeof CROSS_MODEL_LEGS)[number];
export type ConfinedLeg = (typeof CONFINED_LEGS)[number];
type PlannedLeg = WriterLeg | CrossModelLeg | ConfinedLeg;

/** The legs whose pass needs live-spend consent (round 10 adds the OS-denial leg). */
const PAID: readonly string[] = [...WRITER_LEGS, ...CROSS_MODEL_LEGS, "narrowed-grant-os-denial"];

/** A cross-model pair: two exercised declared routes whose pinned models resolve to two families. */
export interface CrossModelPair {
  readonly producer: RouteOutcome;
  readonly reviewer: RouteOutcome;
  readonly producerFamily: string;
  readonly reviewerFamily: string;
}

export interface Gate3Plan {
  readonly snapshot: ProvisioningSnapshot;
  readonly context: Gate3EvidenceContext;
  /** Whether a contract-VERIFIED, consistent GATE-2 context was bound before the providers ran. */
  readonly verified: boolean;
  /** The exercised routes of declared harnesses, primary routes first. */
  readonly exercised: readonly RouteOutcome[];
  readonly writerPair?: readonly [RouteOutcome, RouteOutcome];
  readonly crossModelPair?: CrossModelPair;
  readonly confinedRoute?: RouteOutcome;
}

/** The verified GATE-2 context bound to a provider context by `runGate3` (consistent or not). */
const bound = new WeakMap<Phase1Context, { readonly context: Gate3EvidenceContext; readonly consistent: boolean }>();

/** Bind the contract-verified context before the route-dependent providers run (evaluator.ts). */
export function bindVerifiedGate3(ctx: Phase1Context, context: Gate3EvidenceContext, consistent: boolean): void {
  bound.set(ctx, { context, consistent });
}

/** The summary rows the bound verified context admitted as exercised (probe leg passes under the snapshot). */
function verifiedRoutes(ctx: Phase1Context, snapshot: ProvisioningSnapshot, context: Gate3EvidenceContext): RouteOutcome[] {
  if (!ctx.gate2) return [];
  return PHASE1_DRIVER_IDS.flatMap((driver) => ctx.gate2!.drivers[driver]?.routes ?? []).filter((route) => {
    const verified = context.exercised.get(route.probeId);
    if (route.outcome !== "exercised" || !verified || verified.driver !== route.driver || verified.route !== route.route ||
        verified.digest !== route.digest) return false;
    try {
      return probeLegOf(route, snapshot, true).outcome === "pass";
    } catch {
      return false;
    }
  });
}

/** Build the plan (no route is invented: without a bound, consistent verified context nothing is selected). */
export function gate3Plan(ctx: Phase1Context): Gate3Plan {
  const snapshot = provisioningSnapshotOf(ctx.provisioning, ctx.declaration);
  const binding = bound.get(ctx);
  const verified = binding?.consistent === true;
  // Unverified: no route, but the snapshot's own detection, so a detected-missing turn item is still named.
  const context = verified ? binding.context
    : gate3EvidenceContextOf({ revision: ctx.revision, declaration: snapshot.declaration, detection: snapshot.detection, routes: [] });
  const all = verified ? verifiedRoutes(ctx, snapshot, context) : [];
  const harnessOf = (r: RouteOutcome) => pinKeyOf(r.driver, r.route);
  const declared = all.filter((r) => { const h = harnessOf(r); return h !== undefined && snapshot.declaration.harnesses.includes(h); })
    .sort((a, b) => Number(b.primary) - Number(a.primary));
  // A harness-dependent leg is selected only on routes whose harness worker itself performed
  // the denials in a witnessed harness turn (round 10); probe-program routes stay weaker.
  const strong = declared.filter((r) => context.exercised.get(r.probeId)?.harnessWorkerDenials === true);
  let writerPair: Gate3Plan["writerPair"];
  for (const first of strong) {
    const second = strong.find((r) => harnessOf(r) !== harnessOf(first));
    if (second) { writerPair = [first, second]; break; }
  }
  let crossModelPair: CrossModelPair | undefined;
  // The family of a route is the VERIFIED context's trusted resolution (the runner's resolver).
  const family = (r: RouteOutcome) => context.exercised.get(r.probeId)?.family;
  for (const producer of strong) {
    const producerFamily = family(producer);
    if (!producerFamily) continue;
    const reviewer = strong.find((r) => { const f = family(r); return f !== undefined && f !== producerFamily; });
    if (reviewer) { crossModelPair = { producer, reviewer, producerFamily, reviewerFamily: family(reviewer)! }; break; }
  }
  return {
    snapshot, context, verified, exercised: declared,
    ...(writerPair ? { writerPair } : {}),
    ...(crossModelPair ? { crossModelPair } : {}),
    ...(strong[0] ? { confinedRoute: strong[0] } : {}),
  };
}

/** Whether the leg's required selection is available in the plan. */
export function selectionAvailable(leg: PlannedLeg, plan: Gate3Plan): boolean {
  const contract = gate3SelectionOf(plan.context);
  if ((WRITER_LEGS as readonly string[]).includes(leg)) return contract.writerPair && plan.writerPair !== undefined;
  if ((CROSS_MODEL_LEGS as readonly string[]).includes(leg)) return contract.crossModelPair && plan.crossModelPair !== undefined;
  if (leg === "narrowed-grant-os-denial") return contract.confinedRoute && plan.confinedRoute !== undefined;
  return true;
}

/**
 * Round 28: the reason a harness-dependent leg FAILS because its selection's only obstacle is a
 * sealed `failed:` turn outcome on a provisioned, consented runner (the contract's
 * `gate3TurnFailure` over the bound context; the same text its withholding rule reports).
 * Undefined otherwise — always for an unverified plan, whose context holds no route.
 */
export function gate3LegTurnFailure(leg: PlannedLeg, plan: Gate3Plan): string | undefined {
  const failure = gate3TurnFailure(leg, plan.context);
  return failure === undefined ? undefined : `${leg} requires a witnessed harness turn: ${failure}`;
}

/** The exact prerequisites that withhold `leg` (empty: the leg must run). */
export function gate3LegPrerequisites(leg: PlannedLeg, plan: Gate3Plan): ProvisioningItemId[] {
  const missing = new Set<ProvisioningItemId>(detectedMissing(plan.snapshot));
  const ids: ProvisioningItemId[] = RUNNER_PROVISIONING_ITEMS.filter((id) => missing.has(id));
  if (PAID.includes(leg) && missing.has("operator.live-spend-consent")) ids.push("operator.live-spend-consent");
  // The contract's derivation over the bound context (empty for the two OS-only legs). Its turn
  // item is named on every harness-dependent leg, selection or not, beside every other blocker.
  const derived = gate3SelectionPrerequisites(leg, plan.context);
  ids.push(...derived.filter((id) => (TURN_PROVISIONING_ITEMS as readonly string[]).includes(id)));
  if (!selectionAvailable(leg, plan)) {
    for (const harness of plan.snapshot.declaration.harnesses) ids.push(...harnessItems(harness).filter((id) => missing.has(id)));
    if (missing.has("operator.harness-provisioning")) ids.push("operator.harness-provisioning");
    if ((CROSS_MODEL_LEGS as readonly string[]).includes(leg) && plan.snapshot.declaration.harnesses.includes("opencode") &&
        missing.has("route.opencode-free-model.reachable")) ids.push("route.opencode-free-model.reachable");
    // Derived from the verified selection only (never declared, never detected). The model-family
    // item is named when declared routes were exercised or nothing else withholds the leg; the
    // harness turn whenever the contract derives it (its validator requires it on the row); a
    // verified turn selection's own items with it (they need exercised declared routes).
    if (plan.verified) {
      if (plan.exercised.length > 0 || ids.length === 0) ids.push(...derived);
      else if (derived.includes(HARNESS_TURN_PREREQUISITE)) ids.push(HARNESS_TURN_PREREQUISITE);
    }
  }
  return canonicalPrerequisites(ids).filter((id) => gate3PrerequisiteAdmissible(leg, id, plan.context));
}

/** A probe-route reference to an exercised GATE-2 route. */
export function probeRouteEvidence(route: RouteOutcome): ProbeRouteEvidence {
  return { kind: "probe-route", driver: route.driver, route: route.route, probeId: route.probeId, digest: route.digest };
}

/**
 * A confinement reference to an exercised route: its production bootstrap digest and the
 * two distinct principals the launcher's durable issuance records name. Undefined when
 * the report carries no bootstrap or the issuance does not name two principals.
 */
export function confinementEvidence(route: RouteOutcome, workRoot: string): ConfinementEvidence | undefined {
  const report = route.report;
  if (report.outcome !== "exercised" || !report.bootstrap || !report.launch) return undefined;
  const principals = report.launch.workers.map((w) => readLauncherIssuance(w.issuanceDigest, workRoot)?.principal);
  if (principals.some((p) => !p) || principals[0]!.toLowerCase() === principals[1]!.toLowerCase()) return undefined;
  return {
    kind: "confinement", driver: route.driver, route: route.route, probeId: route.probeId, digest: route.digest,
    principals: [principals[0]!, principals[1]!], bootstrapDigest: evidenceDigest(report.bootstrap),
  };
}
