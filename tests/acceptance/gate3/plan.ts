// The GATE-3 leg plan (W6-X; plan phase-1-wave-6-7 section 6): from the GATE-2 summary,
// the bound provisioning snapshot and the declaration, which selections are available
// (the writer pair on two distinct declared harnesses, a different-FAMILY producer/
// reviewer pair, a confined route) and the EXACT prerequisites that withhold each leg.
//
// The exercised routes are taken exactly as the report check takes them (an exercised
// route whose probe leg passes under the bound snapshot); the final gate decision still
// re-verifies every route through the contract's `gate3EvidenceContextFromSummary`.
//
// The prerequisite rule, one per leg, closed vocabulary only, canonical order:
//   - every detected-missing runner item (`os.*`) — no confined leg runs without them;
//   - for a paid leg (the writer and cross-model legs), `operator.live-spend-consent`
//     when detection finds it missing;
//   - only while the leg's required selection is unavailable: the detected-missing items
//     of each DECLARED harness (a declared item missing is a regression, which the leg
//     rule turns into a failure), `operator.harness-provisioning` when detected missing
//     and, for a cross-model leg with OpenCode declared, its free-model reachability.
// Each id is kept only when the contract admits it for the leg
// (`gate3PrerequisiteAdmissible`). An empty list means the leg must RUN.

import { evidenceDigest, type ConfinementEvidence, type ProbeRouteEvidence } from "@afw/schemas";
import {
  canonicalPrerequisites, detectedMissing, gate3EvidenceContextOf, gate3PrerequisiteAdmissible, gate3SelectionOf, harnessItems,
  PHASE1_DRIVER_IDS, pinKeyOf, probeLegOf, provisioningSnapshotOf, readLauncherIssuance, RUNNER_PROVISIONING_ITEMS,
  type Gate3EvidenceContext, type Phase1Context, type ProvisioningItemId, type ProvisioningSnapshot, type RouteOutcome,
} from "../lib/phase1.ts";

export const WRITER_LEGS = ["writers-two-harnesses", "negative-writers", "interrupt-race-resumers", "exact-two-commit-merge"] as const;
export const CROSS_MODEL_LEGS = ["cross-model-live", "same-family-rejected-live"] as const;
export const CONFINED_LEGS = ["narrowed-grant-os-denial", "git-admin-denied", "cross-run-denials"] as const;
export type WriterLeg = (typeof WRITER_LEGS)[number];
export type CrossModelLeg = (typeof CROSS_MODEL_LEGS)[number];
export type ConfinedLeg = (typeof CONFINED_LEGS)[number];
type PlannedLeg = WriterLeg | CrossModelLeg | ConfinedLeg;

const PAID: readonly string[] = [...WRITER_LEGS, ...CROSS_MODEL_LEGS];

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
  /** The exercised routes of declared harnesses, primary routes first. */
  readonly exercised: readonly RouteOutcome[];
  readonly writerPair?: readonly [RouteOutcome, RouteOutcome];
  readonly crossModelPair?: CrossModelPair;
  readonly confinedRoute?: RouteOutcome;
}

/** The exercised GATE-2 routes the report check would admit (probe leg passes under the snapshot). */
function exercisedRoutes(ctx: Phase1Context, snapshot: ProvisioningSnapshot): RouteOutcome[] {
  if (!ctx.gate2) return [];
  return PHASE1_DRIVER_IDS.flatMap((driver) => ctx.gate2!.drivers[driver]?.routes ?? []).filter((route) => {
    if (route.outcome !== "exercised") return false;
    try {
      return probeLegOf(route, snapshot, true).outcome === "pass";
    } catch {
      return false;
    }
  });
}

/** Build the plan from the context (no route is invented: an absent summary selects nothing). */
export function gate3Plan(ctx: Phase1Context): Gate3Plan {
  const snapshot = provisioningSnapshotOf(ctx.provisioning, ctx.declaration);
  const all = exercisedRoutes(ctx, snapshot);
  const context = gate3EvidenceContextOf({ revision: ctx.revision, declaration: snapshot.declaration, routes: all });
  const harnessOf = (r: RouteOutcome) => pinKeyOf(r.driver, r.route);
  const declared = all.filter((r) => { const h = harnessOf(r); return h !== undefined && snapshot.declaration.harnesses.includes(h); })
    .sort((a, b) => Number(b.primary) - Number(a.primary));
  let writerPair: Gate3Plan["writerPair"];
  for (const first of declared) {
    const second = declared.find((r) => harnessOf(r) !== harnessOf(first));
    if (second) { writerPair = [first, second]; break; }
  }
  let crossModelPair: CrossModelPair | undefined;
  const family = (r: RouteOutcome) => ctx.modelFamilies?.familyOfObservedModel(r.subject.model);
  for (const producer of declared) {
    const producerFamily = family(producer);
    if (!producerFamily) continue;
    const reviewer = declared.find((r) => { const f = family(r); return f !== undefined && f !== producerFamily; });
    if (reviewer) { crossModelPair = { producer, reviewer, producerFamily, reviewerFamily: family(reviewer)! }; break; }
  }
  return {
    snapshot, context, exercised: declared,
    ...(writerPair ? { writerPair } : {}),
    ...(crossModelPair ? { crossModelPair } : {}),
    ...(declared[0] ? { confinedRoute: declared[0] } : {}),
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

/** The exact prerequisites that withhold `leg` (empty: the leg must run). */
export function gate3LegPrerequisites(leg: PlannedLeg, plan: Gate3Plan): ProvisioningItemId[] {
  const missing = new Set<ProvisioningItemId>(detectedMissing(plan.snapshot));
  const ids: ProvisioningItemId[] = RUNNER_PROVISIONING_ITEMS.filter((id) => missing.has(id));
  if (PAID.includes(leg) && missing.has("operator.live-spend-consent")) ids.push("operator.live-spend-consent");
  if (!selectionAvailable(leg, plan)) {
    for (const harness of plan.snapshot.declaration.harnesses) ids.push(...harnessItems(harness).filter((id) => missing.has(id)));
    if (missing.has("operator.harness-provisioning")) ids.push("operator.harness-provisioning");
    if ((CROSS_MODEL_LEGS as readonly string[]).includes(leg) && plan.snapshot.declaration.harnesses.includes("opencode") &&
        missing.has("route.opencode-free-model.reachable")) ids.push("route.opencode-free-model.reachable");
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
