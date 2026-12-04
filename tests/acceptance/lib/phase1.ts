// The Phase-1 acceptance contract (plan phase-1-wave-6-7 sections 2, 3, 5, 6, 7; spec
// sections 12, 14, 15, 15.4, 16.3).
//
// Round A publishes this module so the Round-B tasks (GATE-2 engine and dimensions,
// GATE-3, the detached proof, the Phase-1 gate runner, the GATE-1 evidence) compose
// against ONE set of shapes and never import each other. Round C wires the concrete
// modules together through these types.
//
// What lives here:
//   - the leg/gate result shapes and `aggregatePhase1` (fail > unsupported > pass; a
//     missing required leg, or a rehearsal/self-test offered as a required real leg,
//     FAILS), plus `normalizeLeg`, which reclassifies an `unsupported` that is not a
//     real leg with in-vocabulary prerequisites — or that names a declared item — as
//     a failure, so "honest unsupported" can never hide a code gap;
//   - the provisioning vocabulary, the declaration loader and the pin slots (re-exported
//     from `@afw/schemas`, the one source the schema and the runtime also use);
//   - the GATE-2 summary shapes, the dimension-exerciser interface and the probe session
//     an exerciser runs in;
//   - the leg-provider and context shapes, and the injected gate runners W7 receives;
//   - the inventory classes and tag convention, the evidence layout and the list of
//     offline acceptance self-test files.
//
// Verification reads evidence through the injected readers. Test doubles never live here.

import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import * as path from "node:path";
import {
  aggregateOutcome,
  canonicalJson,
  declaredRegressions,
  PHASE1_DRIVER_IDS,
  probeLegOf,
  formatPrerequisiteReason,
  HARNESS_IDS,
  isProvisioningItemId,
  isCanonicalPrerequisiteList,
  isOsOnlyConfinementLeg,
  osControlChallengeOf,
  canonicalPrerequisites,
  LEG_KINDS,
  REQUIRED_LEGS,
  REQUIRED_REAL_LEGS,
  RUNNER_PROVISIONING_ITEMS,
  isApplicablePrerequisite,
  detectedMissing,
  checkRouteList,
  parsePhase1Pins,
  pinChecks,
  provisioningSnapshotOf,
  verifyBoundProvisioningSnapshot,
  routeInventoryDigest,
  gate3EvidenceContextOf,
  gate3EvidenceErrors,
  gate3PrerequisiteAdmissible,
  gate3SelectionPrerequisites,
  gate3TurnSpendWithheld,
  gate3TurnWithholdingError,
  gate3TurnWithholdingReason,
  HARNESS_TURN_PREREQUISITE,
  harnessTurnOutcomeOf,
  harnessTurnSpentAttemptsOf,
  evidenceDigest,
  hasHarnessWorkerDenials,
  isGate3DerivedPrerequisite,
  requiresHarnessTurn,
  verifyRouteEvidence,
  gate3LegArtifactError,
  exercisedSubjectError,
  type Gate3Artifacts,
  type Gate3EvidenceContext,
  type LaunchIssuanceReader,
  type RouteRequirements,
  type InventoryItemName,
  type LegEvidence,
  type LegKind,
  type LegOutcome,
  type Phase1DriverId,
  type Phase1GateId,
  type Phase1Pins,
  type Phase1RunnerTuple,
  type ProvisioningCheck,
  type ProvisioningDeclaration,
  type ProvisioningItemId,
  type ProvisioningReport,
  type ProvisioningSnapshot,
  type RevisionBoundProvisioning,
  type RouteEnumerator,
  type RouteInventory,
} from "@afw/schemas";
import type {
  CapabilityRecord,
  CodexInstallRunReader,
  HarnessToolsRegistry,
  LegArtifactVerifiers,
  PhaseCommit,
  Phase1FixtureEvidence,
  Phase1Gate,
  ProbeReceipt,
  ProbeReport,
  ProbeSubject,
  ProbeLaunchBinding,
  ProducerBackfill,
  ReviewVerifier,
} from "@afw/schemas";
import { isVerifiedProbeAttempt, probeLaunchBindingOf } from "@afw/workflow";
import type {
  AgentDriver,
  CrossRunControlEntry,
  DriverContext,
  ModelFamilyResolver,
  OsBoundaryLauncher,
  ProbeAttempt,
  ProbeAttemptWorker,
  ProbeSessionFactory,
  WorkflowDaemon,
  WorkflowDaemonOptions,
} from "@afw/workflow";

// ---- Re-exported vocabulary (one source: @afw/schemas) --------------------------

export {
  PHASE1_GATE_IDS,
  LEG_KINDS,
  LEG_OUTCOMES,
  PHASE1_DRIVER_IDS,
  HARNESS_IDS,
  DRIVER_HARNESS,
  PROVISIONING_ITEM_IDS,
  RUNNER_PROVISIONING_ITEMS,
  ROUTE_PROVISIONING_ITEMS,
  OPERATOR_PROVISIONING_ITEMS,
  DISTINCT_MODEL_FAMILIES,
  HARNESS_TURN_PREREQUISITE,
  hasHarnessWorkerDenials,
  requiresHarnessTurn,
  gate3SelectionPrerequisites,
  routeProvisioningItemOf,
  requiredActions,
  harnessItems,
  isProvisioningItemId,
  canonicalPrerequisites,
  prerequisiteStateOf,
  formatPrerequisiteReason,
  EMPTY_PROVISIONING_DECLARATION,
  provisioningDeclarationPath,
  parseProvisioningDeclaration,
  readProvisioningDeclaration,
  declaredItems,
  mergeProvisioningReports,
  classifyProvisioning,
  PHASE1_INVENTORY_ITEMS,
  MUST_DELIVER_INVENTORY,
  inventoryTag,
  inventoryTagsOf,
  fixtureLeg,
  launchPathLeg,
  probeLeg,
  RUNNER_PROVISIONING_LEG,
  REGISTRY_LEG,
  INVENTORY_LEG,
  REQUIRED_REAL_LEGS,
  GATE3_REHEARSAL_LEGS,
  REQUIRED_LEGS,
  deriveDriverState,
  aggregateOutcome,
  ROUTE_NAME_PATTERN,
  checkRouteList,
  routeSubject,
  routeHarness,
  declaredRegressions,
  probeLegOf,
  probeLegAdmissible,
  isAbsenceItem,
  PREREQUISITE_APPLICABILITY,
  isApplicablePrerequisite,
  SNAPSHOT_REQUIRED_ITEMS,
  provisioningSnapshotOf,
  provisioningSnapshotError,
  verifyBoundProvisioningSnapshot,
  detectedMissing,
  runnerProvisioningLegOf,
  parsePhase1Pins,
  pinChecks,
  ACP_PEER_HARNESS,
  pinKeyOf,
  routePinChecks,
  routeInventoryOf,
  routeInventoryDigest,
  REQUIRED_LEG_EVIDENCE,
  OS_ONLY_CONFINEMENT_LEGS,
  isOsOnlyConfinementLeg,
  osConfinementControlsOf,
  GIT_ADMIN_SUPPLEMENTAL_TRIALS,
  osCrossRunReceiptBodiesDigestOf,
  gate3ArtifactPrefix,
  isGate3ArtifactPath,
  CODEX_DECISION_FORMAT,
  parseCodexPortableDecision,
  codexDecisionRefOf,
  verifyDriverInventoryEvidence,
  verifyLegEvidence,
  verifyCodexPortableDecision,
  gate2ExercisedError,
  weakerObservationReceiptMatchesDimension,
  reportRouteInventory,
  mintReviewReceipt,
  parseReviewReceipt,
  REVIEW_REJECTIONS,
  reviewDecision,
  PRODUCED_BY_FAMILY_TRAILER,
  parseProducerBackfill,
  trailerFamiliesOf,
  producerFamiliesFromTrailers,
  PRODUCER_BACKFILL_FORMAT,
  routeRequiredItems,
  routeMissingItems,
  gate3EvidenceContextOf,
  gate3SelectionOf,
  gate3PrerequisiteAdmissible,
  gate3EvidenceErrors,
  launchChallengeOf,
  CODEX_CONFORMANCE_FORMAT,
  CODEX_PORTABLE_INSTALL_ROUTE,
  isRealDigest,
  parseCodexPortableConformance,
  phase1GateExit,
  THIRD_FAMILY_UNAVAILABLE,
  validateGateReportCandidate,
  probeConfigurationDigestOf,
  exercisedSubjectError,
} from "@afw/schemas";
export type {
  RouteEntry,
  RouteEnumerator,
  RouteSubjectBase,
  LegRecord,
  ProbeLegRoute,
  PrerequisiteClass,
  DetectedItem,
  ProvisioningSnapshot,
  RevisionBoundProvisioning,
  ConfinementRecord,
  OsControlConfinementRecord,
  OsCrossRunReceiptSeal,
  GitAdminIssuance,
  GitAdminTrialIssuance,
  GitAdminTrialPositiveControl,
  GitAdminTrialKind,
  OsOnlyConfinementLeg,
  Phase1Pins,
  RouteInventory,
  ProbeRouteEvidence,
  ConfinementEvidence,
  ArtifactEvidence,
  LegEvidence,
  LegEvidenceRequirement,
  LegArtifactVerifier,
  LegArtifactVerifiers,
  CodexPortableDecision,
  CodexDecisionRef,
  Gate2EvidenceBundle,
  ReviewReceipt,
  ReviewVerification,
  ReviewVerifier,
  ReviewRejection,
  ReviewDecision,
  AcceptedReviewRecord,
  PhaseCommit,
  ProducerBackfill,
  RouteRequirements,
  Gate3ExercisedRoute,
  Gate3EvidenceContext,
  Gate3Selection,
  EvidencedLeg,
  LaunchWorkerBinding,
  ProbeLaunchBinding,
  LaunchIssuanceRecord,
  IssuedCreationToken,
  WindowsCreationTokenFacts,
  OsControlWorkerBinding,
  LaunchIssuanceReader,
  CodexPortableConformance,
  CodexInstallRunReader,
  CodexInstallRunReceipt,
  Phase1RunnerTuple,
  Phase1CandidateEvidence,
  Phase1ReviewStage,
  Phase1GateExit,
  Gate3Artifacts,
} from "@afw/schemas";
export {
  verifyProbeAttempt, isVerifiedProbeAttempt, probeHandoffDigest, launcherIssuedSpawn, probeLaunchBindingOf, launcherIssuanceOf,
  awaitLauncherCrossRunSeal, awaitLauncherGitAdminSeal, createTrustedRegistryRoot,
  readLauncherControlObservation, readLauncherIssuance, bindLauncherCrossRunObservations, bindLauncherGitAdminObservations, controlObservationOfHarnessTurn,
} from "@afw/workflow";
export type {
  GitAdminTrustedObservation,
  ProbeAttemptRequest, ProbeAttempt, ProbeAttemptOutcome, ProbeAttemptLifecycle, ProbeSessionFactory, ProbeHandoffVerdict,
  IssuanceView, IssuanceOf, LauncherIssuance,
} from "@afw/workflow";
export type {
  Phase1GateId,
  LegKind,
  LegOutcome,
  Phase1DriverId,
  HarnessId,
  ProvisioningItemId,
  ProvisioningDeclaration,
  ProvisioningCheck,
  ProvisioningReport,
  ProvisioningClassification,
  InventoryItemName,
  RequiredRealLeg,
} from "@afw/schemas";

/**
 * The inventory classes (spec 16.3): `MUST_DELIVER` items are implemented AND
 * offline-validated deliverables; `CONDITIONAL = ["codex-native"]` is built only if
 * the pinned Codex rejects the portable route (else `not-applicable` with evidence);
 * `DEFERRED = ["gemini", "kimi", "skills"]` are harnesses Phase 1 does not provision.
 * Tests attribute themselves to an item with the tag `[inventory:<item>]`.
 */
export {
  MUST_DELIVER_INVENTORY as MUST_DELIVER,
  CONDITIONAL_INVENTORY as CONDITIONAL,
  DEFERRED_INVENTORY as DEFERRED,
} from "@afw/schemas";

// ---- Legs and gate results --------------------------------------------------------

/** One independently reported unit of evidence inside a Phase-1 gate (the report's leg shape). */
export interface Phase1Leg {
  /** A short, stable name, unique within its gate (`^[a-z0-9][a-z0-9:/._-]*$`). */
  readonly name: string;
  readonly kind: LegKind;
  readonly outcome: LegOutcome;
  /** A one-line human reason for a fail or unsupported outcome. */
  readonly reason?: string;
  /** The missing provisioning items (vocabulary ids, canonical order). Never on a pass. */
  readonly prerequisites?: readonly ProvisioningItemId[];
  /** Typed, verifiable evidence; required on every passing required real GATE-3 leg (`REQUIRED_LEG_EVIDENCE`). */
  readonly evidence?: readonly LegEvidence[];
}

/** The result of one Phase-1 gate (the report's gate shape). */
export interface Phase1GateResult {
  readonly id: Phase1GateId;
  readonly outcome: LegOutcome;
  readonly evidenceLevel: "local-verified" | "remote-verified";
  readonly legs: readonly Phase1Leg[];
  /** Present when the gate is not `pass`. */
  readonly reason?: string;
}

const LEG_NAME = /^[a-z0-9][a-z0-9:/._-]*$/;

function failLeg(name: string, kind: LegKind, reason: string, prerequisites?: readonly ProvisioningItemId[]): Phase1Leg {
  return { name, kind, outcome: "fail", reason, ...(prerequisites && prerequisites.length > 0 ? { prerequisites } : {}) };
}

/**
 * Normalize one leg against the leg rules (plan sections 2.1-2.3). Fail-closed:
 *   - only a `real` leg may be `unsupported`, and only with at least one prerequisite,
 *     every one in the closed vocabulary — otherwise the leg FAILS;
 *   - an `unsupported` naming a DECLARED item is a regression and FAILS;
 *   - a `pass` carrying prerequisites is incoherent and FAILS;
 *   - prerequisites are put in canonical order; an unsupported leg without a reason
 *     gets the exact formatted prerequisite reason.
 * A malformed name or kind is a programming error and throws.
 */
export function normalizeLeg(leg: Phase1Leg, declaration?: ProvisioningDeclaration): Phase1Leg {
  if (!LEG_NAME.test(leg.name)) throw new TypeError(`invalid leg name: ${JSON.stringify(leg.name)}`);
  if (!(LEG_KINDS as readonly string[]).includes(leg.kind)) throw new TypeError(`invalid leg kind for ${leg.name}: ${String(leg.kind)}`);
  const raw = leg.prerequisites ?? [];
  const inVocabulary = raw.every(isProvisioningItemId);
  const ids = inVocabulary ? canonicalPrerequisites(raw) : [];
  if (leg.outcome === "pass") {
    if (raw.length > 0) return failLeg(leg.name, leg.kind, "a passing leg named missing prerequisites");
    return { name: leg.name, kind: leg.kind, outcome: "pass", ...(leg.evidence && leg.evidence.length > 0 ? { evidence: leg.evidence } : {}) };
  }
  if (leg.outcome === "fail") {
    const reason = (leg.reason?.trim() || "failed") + (inVocabulary ? "" : " (with prerequisites outside the provisioning vocabulary)");
    return failLeg(leg.name, leg.kind, reason, ids);
  }
  if (leg.outcome !== "unsupported") throw new TypeError(`invalid leg outcome for ${leg.name}: ${String(leg.outcome)}`);
  if (leg.kind !== "real") return failLeg(leg.name, leg.kind, `a ${leg.kind} leg cannot be withheld; only a real leg may be unsupported`);
  if (raw.length === 0 || !inVocabulary) {
    return failLeg(leg.name, leg.kind, "an unsupported reason outside the provisioning vocabulary is a failure" + (leg.reason ? `: ${leg.reason}` : ""));
  }
  if (declaration) {
    // The same regression rule the probe-leg rule (`probeLegOf`) applies.
    const regressions = declaredRegressions(ids, declaration);
    if (regressions.length > 0) return failLeg(leg.name, leg.kind, `declared item(s) missing (regression): ${regressions.join(", ")}`, ids);
  }
  return { name: leg.name, kind: "real", outcome: "unsupported", reason: leg.reason?.trim() || formatPrerequisiteReason(ids), prerequisites: ids };
}

function normalizeGateLeg(leg: Phase1Leg, declaration?: ProvisioningDeclaration, verifiedGate3?: Gate3EvidenceContext): Phase1Leg {
  if (leg.outcome === "unsupported" && verifiedGate3) {
    const problem = gate3TurnWithholdingError(leg.name, leg.prerequisites ?? [], verifiedGate3);
    if (problem) return failLeg(leg.name, leg.kind, problem);
    if (declaration && gate3TurnSpendWithheld(leg.name, verifiedGate3)) {
      declaration = { ...declaration, items: declaration.items.filter(item => item !== "operator.live-spend-consent") };
    }
  }
  return normalizeLeg(leg, declaration);
}

function summarize(legs: readonly Phase1Leg[]): string | undefined {
  const failed = legs.filter((l) => l.outcome === "fail");
  if (failed.length > 0) return `failed leg(s): ${failed.map((l) => `${l.name} (${l.reason ?? "failed"})`).join("; ")}`;
  const withheld = legs.filter((l) => l.outcome === "unsupported");
  if (withheld.length > 0) return `unsupported leg(s): ${withheld.map((l) => `${l.name} (${(l.prerequisites ?? []).join(", ")})`).join("; ")}`;
  return undefined;
}

/**
 * Build a gate result from its legs. Every leg is normalized; a leg reported twice
 * fails; every required leg of the gate (`REQUIRED_LEGS[id]`) must be present with its
 * required kind — a missing one is added as a FAIL, and a rehearsal/self-test/
 * deliverable offered under a required real name is replaced by a FAIL (it never
 * satisfies the real leg). GATE-1 is never withheld: its `unsupported` legs fail. A
 * leg withheld on an item not APPLICABLE to it (`isApplicablePrerequisite`; a probe
 * leg's route comes from `context.routeOf`; a GATE-3 leg is also scoped to its required
 * selection, `gate3PrerequisiteAdmissible`, when `context.gate3` is given) fails, and
 * with a snapshot so does one withheld on an item detection did not find missing.
 * A verified GATE-3 context supplies its own snapshot and declaration. Conflicting
 * inputs fail. A passing required real GATE-3 leg must satisfy THE GATE-3 evidence rule
 * (`gate3EvidenceErrors`, the same one the report check applies) against
 * `context.gate3`, the VERIFIED exercised GATE-2 routes and the declaration
 * (`gate3EvidenceContextFromSummary`); without it no real GATE-3 pass stands.
 * The outcome is fail > unsupported > pass.
 */
export function aggregatePhase1(
  id: Phase1GateId,
  legs: readonly Phase1Leg[],
  declaration?: ProvisioningDeclaration,
  context?: {
    readonly snapshot?: ProvisioningSnapshot;
    readonly routeOf?: (legName: string) => { readonly driver: string; readonly route: string; readonly subjectHarness: string } | undefined;
    readonly gate3?: Gate3EvidenceContext;
    readonly gate3Artifacts?: Gate3Artifacts;
  },
): Phase1GateResult {
  const out: Phase1Leg[] = [];
  const index = new Map<string, number>();
  const verification = id === "GATE-3" && context?.gate3 ? gate3Verified.get(context.gate3) : undefined;
  const verified = verification === "invalid" ? undefined : verification;
  const provisioningConflict = verified && (
    (context?.snapshot && canonicalJson(context.snapshot) !== canonicalJson(verified.snapshot)) ||
    (declaration && canonicalJson(declaration) !== canonicalJson(verified.snapshot.declaration))
  );
  const contextProblem = verification === "invalid" ? "the GATE-2 summary disagrees with its trusted evidence or provisioning"
    : provisioningConflict ? "the supplied provisioning disagrees with the verified GATE-2 snapshot" : undefined;
  const evidenceContext = verified?.context ?? context?.gate3;
  const snapshot = verified?.snapshot ?? context?.snapshot;
  const missing = snapshot ? new Set<string>(detectedMissing(snapshot)) : undefined;
  for (const leg of legs) {
    const operator = verified?.snapshot.declaration ?? declaration;
    const capped = verified && gate3TurnSpendWithheld(leg.name, verified.context);
    let normalized = normalizeGateLeg(leg, operator, verified?.context);
    if (leg.name.startsWith("inventory-conformance:")) {
      normalized = failLeg(leg.name, leg.kind, "the inventory conformance binding belongs in inventoryConformanceDigest");
    }
    if (normalized.outcome === "unsupported") {
      const route = context?.routeOf?.(normalized.name);
      const ids = normalized.prerequisites ?? [];
      const inapplicable = ids.filter((item) => isGate3DerivedPrerequisite(item) && !verified || (id === "GATE-3" && evidenceContext
        ? !gate3PrerequisiteAdmissible(normalized.name, item, evidenceContext)
        : !isApplicablePrerequisite(id, normalized.name, item, route)));
      const undetected = missing ? ids.filter((item) => !isGate3DerivedPrerequisite(item) &&
        !(capped && item === "operator.live-spend-consent") && !missing.has(item)) : [];
      if (inapplicable.length > 0) normalized = failLeg(normalized.name, normalized.kind, `withheld on item(s) not applicable to this leg: ${inapplicable.join(", ")}`);
      else if (undetected.length > 0) normalized = failLeg(normalized.name, normalized.kind, `withheld on item(s) detection did not find missing: ${undetected.join(", ")}`);
      else if (ids.some(isGate3DerivedPrerequisite)) {
        const base = formatPrerequisiteReason(ids);
        const reason = verified ? gate3TurnWithholdingReason(normalized.name, ids, verified.context) : base;
        if (normalized.reason === base) normalized = { ...normalized, reason };
        else if (normalized.reason !== reason) normalized = failLeg(normalized.name, normalized.kind, "the derived prerequisite reason is not exact");
      }
    }
    const at = index.get(normalized.name);
    if (at !== undefined) {
      out[at] = failLeg(normalized.name, out[at]!.kind, "the leg was reported more than once");
      continue;
    }
    index.set(normalized.name, out.length);
    out.push(normalized);
  }
  for (const required of REQUIRED_LEGS[id]) {
    const at = index.get(required.name);
    if (at === undefined) {
      index.set(required.name, out.length);
      out.push(failLeg(required.name, required.kind, `the required ${required.kind} leg is missing`));
      continue;
    }
    const leg = out[at]!;
    if (leg.kind !== required.kind) {
      out[at] = failLeg(required.name, required.kind, `a ${leg.kind} leg was offered where a ${required.kind} leg is required`);
    } else if (contextProblem && leg.kind === "real" && leg.outcome !== "fail") {
      out[at] = failLeg(leg.name, leg.kind, contextProblem);
    }
  }
  if (id === "GATE-3") {
    // THE GATE-3 evidence rule, one implementation with the report check.
    const errors = gate3EvidenceErrors(out, evidenceContext);
    const probes = verified?.probes ?? new Map<string, ProbeReport>();
    for (const [i, leg] of out.entries()) {
      const requiresVerifiedContext = leg.kind === "real" && leg.outcome === "pass" &&
        (REQUIRED_REAL_LEGS as readonly string[]).includes(leg.name);
      const osUnavailable = leg.outcome === "pass" && isOsOnlyConfinementLeg(leg.name) &&
        RUNNER_PROVISIONING_ITEMS.some(id => missing?.has(id));
      const needsConsent = leg.outcome === "pass" && requiresHarnessTurn(leg.name) && missing?.has("operator.live-spend-consent");
      const problem = errors.get(leg.name) ?? (osUnavailable ? leg.name + " requires the provisioned OS envelope" : undefined) ??
        (needsConsent ? leg.name + " requires operator.live-spend-consent" : undefined) ??
        (requiresVerifiedContext && !verified
        ? "the real pass has no verified GATE-2 evidence context"
        : evidenceContext && gate3LegArtifactError(
        leg, evidenceContext.revision, probes, context?.gate3Artifacts, verified?.issuanceOf,
      ));
      if (problem) out[i] = failLeg(leg.name, leg.kind, problem);
    }
  }
  if (id === "GATE-1") {
    for (const [i, leg] of out.entries()) {
      if (leg.outcome === "unsupported") out[i] = failLeg(leg.name, leg.kind, "GATE-1 is never withheld: missing fixture evidence fails it", leg.prerequisites);
    }
  }
  const outcome = aggregateOutcome(out.map((l) => l.outcome));
  const reason = summarize(out);
  return { id, outcome, evidenceLevel: "local-verified", legs: out, ...(outcome !== "pass" && reason ? { reason } : {}) };
}

/**
 * The GATE-2 probe legs of a summary: one real `probe:<driver>/<route>` leg per route,
 * every driver in report order, each built by THE probe-leg rule (`probeLegOf`) with
 * the operator declaration and the route's evidence verification result. The GATE-2
 * engine builds its legs with it; the gate runner re-derives them with it and
 * compares; the report check admits only legs it can yield.
 */
export function probeLegsOf(
  summary: Pick<Gate2Summary, "drivers">,
  snapshot: ProvisioningSnapshot,
  evidenceOk: (route: RouteOutcome) => boolean,
): Phase1Leg[] {
  return PHASE1_DRIVER_IDS.flatMap((driver) => summary.drivers[driver].routes.map((route) => probeLegOf(route, snapshot, evidenceOk(route))));
}

interface VerifiedGate3Summary {
  readonly context: Gate3EvidenceContext;
  readonly snapshot: ProvisioningSnapshot;
  readonly probes: ReadonlyMap<string, ProbeReport>;
  readonly issuanceOf: LaunchIssuanceReader;
  readonly policy: Phase1RunnerTuple["policy"];
  readonly summaryDigest: string;
}
const gate3Verified = new WeakMap<Gate3EvidenceContext, VerifiedGate3Summary | "invalid">();
const gate3BySummary = new WeakMap<Gate2SummaryInput, VerifiedGate3Summary>();
type Gate2SummaryInput = Pick<Gate2Summary, "revision" | "drivers" | "provisioning" | "declaration">;

declare const gate2InvocationBrand: unique symbol;
export type Gate2InvocationBinding = { readonly [gate2InvocationBrand]: true };
const invocationSummaries = new WeakMap<Gate2InvocationBinding, { readonly summary: Gate2SummaryInput; readonly digest: string }>();

/** The composition runs GATE-2 here and passes its invocation binding to the live GATE-3 evaluator. */
export async function runGate2ForInvocation(run: () => Promise<Gate2Run>): Promise<Gate2Run & { readonly invocation: Gate2InvocationBinding }> {
  const result = await run();
  const invocation = Object.freeze({}) as Gate2InvocationBinding;
  invocationSummaries.set(invocation, { summary: result.summary, digest: gate2SummaryDigest(result.summary) });
  return { ...result, invocation };
}

function gate2SummaryDigest(summary: Gate2SummaryInput): string {
  const { revision, drivers, provisioning, declaration } = summary;
  return evidenceDigest({ revision, drivers, provisioning, declaration });
}

/** Compare a GATE-2 summary with the independent inputs before using it or publishing a candidate. */
export function verifyGate2SummaryProvisioning(summary: Pick<Gate2Summary, "revision" | "provisioning" | "declaration">,
  trusted: RevisionBoundProvisioning): ProvisioningSnapshot {
  return verifyBoundProvisioningSnapshot(summary.revision, trusted, provisioningSnapshotOf(summary.provisioning, summary.declaration));
}

/**
 * Check every summary link against the runner's route inventory and bound
 * provisioning snapshot before making any exercised routes available to GATE-3.
 * An inconsistent summary supplies no exercised selection.
 */
export function gate3EvidenceContextFromSummary(
  summary: Gate2SummaryInput,
  issuanceOf: LaunchIssuanceReader,
  runner: Phase1RunnerTuple,
  inventory: RouteInventory,
  trustedSnapshot: RevisionBoundProvisioning,
  invocation?: Gate2InvocationBinding,
): Gate3EvidenceContext {
  const verified: RouteOutcome[] = [];
  const probes = new Map<string, ProbeReport>();
  const ids = new Set<string>();
  const launches = new Set<string>();
  try {
    if (invocation !== undefined) {
      const expected = invocationSummaries.get(invocation);
      if (expected?.summary !== summary || expected.digest !== gate2SummaryDigest(summary)) {
        throw new Error("the GATE-2 summary was not minted in this gate invocation");
      }
    }
    if (runner?.revision !== summary.revision || runner.hostOS !== "windows" || inventory?.revision !== summary.revision) {
      throw new Error("unverified runner or route inventory");
    }
    const snapshot = verifyGate2SummaryProvisioning(summary, trustedSnapshot);
    const detected = new Map(snapshot.detection.map(item => [item.id, item.present]));
    if (pinChecks(runner.pins).some(pin => detected.get(pin.id) !== pin.present)) throw new Error("provisioning differs from runner pins");
    const drivers = Object.fromEntries(PHASE1_DRIVER_IDS.map(driver => {
      checkRouteList(driver, inventory.drivers[driver]);
      return [driver, checkRouteList(driver, summary.drivers[driver].routes)];
    })) as RouteInventory["drivers"];
    if (routeInventoryDigest({ revision: summary.revision, drivers }) !== routeInventoryDigest(inventory)) {
      throw new Error("the summary differs from the trusted route inventory");
    }
    for (const driver of PHASE1_DRIVER_IDS) {
      for (const route of summary.drivers[driver].routes) {
        const probe = verifyRouteEvidence(route, summary.revision, route.report, route.record, issuanceOf);
        if (ids.has(probe.probeId) || route.driver !== driver || probe.subject.driver !== driver) throw new Error("invalid route link");
        ids.add(probe.probeId);
        const prerequisites = route.prerequisites;
        if (prerequisites && !isCanonicalPrerequisiteList(prerequisites)) throw new Error("route prerequisites are not canonical");
        if (probe.outcome !== "unavailable" && prerequisites?.some(item => detected.get(item) !== false)) {
          throw new Error("route names a prerequisite detection did not find missing");
        }
        if (probe.outcome === "failed") continue;
        const leg = probeLegOf(route, snapshot, true);
        if (leg.outcome === "fail") throw new Error(leg.reason);
        if (probe.outcome === "unavailable") continue;
        if (exercisedSubjectError(probe.subject, driver, route.route, runner.pins, runner.policy)) {
          throw new Error("exercised route differs from the runner tuple");
        }
        const launch = probe.launch!;
        for (const token of [launch.attemptChallenge, ...launch.workers.map(worker => worker.issuanceDigest)]) {
          if (launches.has(token)) throw new Error("reused launcher issuance or challenge");
          launches.add(token);
        }
        verified.push(route);
        probes.set(probe.probeId, structuredClone(probe));
      }
    }
    const context = gate3EvidenceContextOf({ revision: summary.revision, declaration: snapshot.declaration, detection: snapshot.detection, routes: verified,
      harnessWorkerDenials: probeId => hasHarnessWorkerDenials(probes.get(probeId)),
      turnOutcome: probeId => harnessTurnOutcomeOf(probes.get(probeId)),
      turnSpentAttempts: probeId => harnessTurnSpentAttemptsOf(probes.get(probeId)),
      ...(runner.modelFamilies ? { modelFamilies: runner.modelFamilies } : {}) });
    const verification = { context: structuredClone(context), snapshot, probes, issuanceOf, policy: runner.policy,
      summaryDigest: gate2SummaryDigest(summary) };
    gate3Verified.set(context, verification);
    gate3BySummary.set(summary, verification);
    return context;
  } catch {
    const context = gate3EvidenceContextOf({ revision: summary.revision, declaration: summary.declaration, routes: [] });
    gate3Verified.set(context, "invalid");
    gate3BySummary.delete(summary);
    return context;
  }
}

/** Convert a gate result to the report's gate object (copies arrays; throws on an empty leg list). */
export function toReportGate(result: Phase1GateResult): Phase1Gate {
  if (result.legs.length === 0) throw new Error(`${result.id} has no legs`);
  const legs = result.legs.map((leg) => ({
    name: leg.name, kind: leg.kind, outcome: leg.outcome,
    ...(leg.reason !== undefined ? { reason: leg.reason } : {}),
    ...(leg.prerequisites && leg.prerequisites.length > 0 ? { prerequisites: [...leg.prerequisites] } : {}),
    ...(leg.evidence && leg.evidence.length > 0 ? { evidence: leg.evidence.map((e) => structuredClone(e)) } : {}),
  }));
  return {
    id: result.id, outcome: result.outcome, evidenceLevel: result.evidenceLevel,
    ...(result.reason !== undefined ? { reason: result.reason } : {}),
    legs,
  } as Phase1Gate;
}

// ---- Provisioning: pins, live-spend consent (plan section 1.1 item 2, 2.2) ----------

/** Read the pin slots from the repository's `scripts/pins.json` (`parsePhase1Pins`/`pinChecks` are re-exported above). */
export function readPhase1Pins(repoRoot: string): Phase1Pins {
  return parsePhase1Pins(JSON.parse(readFileSync(path.join(repoRoot, "scripts", "pins.json"), "utf8")));
}

/** Read the committed pin values for the revision being assembled or finalized. */
export function readPhase1PinsAtRevision(repoRoot: string, revision: string): Phase1Pins {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)) throw new Error("pin lookup needs a complete Git revision");
  const raw = execFileSync("git", ["show", `${revision}:scripts/pins.json`], { cwd: repoRoot, encoding: "utf8" });
  return parsePhase1Pins(JSON.parse(raw));
}

/** The environment flag that grants live (paid) spend; defaults to NOT granted. */
export const LIVE_SPEND_ENV = "AFW_ACCEPTANCE_LIVE_MODELS";

/** Live spend is granted only by an explicit `AFW_ACCEPTANCE_LIVE_MODELS=1`. */
export function liveSpendGranted(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return env[LIVE_SPEND_ENV] === "1";
}

/** The `operator.live-spend-consent` check for the current flag. */
export function liveSpendCheck(granted: boolean): ProvisioningCheck {
  return { id: "operator.live-spend-consent", present: granted,
    ...(granted ? {} : { remediation: `set ${LIVE_SPEND_ENV}=1 to consent to the paid probes for this run` }) };
}

// ---- Evidence layout (plan section 2.5) -----------------------------------------------

/** The printable work-root token; reports print it, never the real path. */
export const WORK_ROOT_TOKEN = "<AFW_WORK_ROOT>";

/** The evidence directory of a gate for a revision, relative to the work root (POSIX form). */
export function gateEvidenceDir(gate: "gate-2" | "gate-3", revision: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(revision)) throw new Error(`unsafe revision for an evidence path: ${revision}`);
  return `suites/${gate}/${revision}`;
}
/** The gate runner's evidence directory, relative to the work root. */
export const GATE_RUNNER_EVIDENCE_DIR = "suites/gate";

/** A printable path: `<AFW_WORK_ROOT>/<relative>`. */
export function printableEvidencePath(relative: string): string {
  return `${WORK_ROOT_TOKEN}/${relative.replace(/\\/g, "/").replace(/^\/+/, "")}`;
}

/** Replace every occurrence of the physical work root in a message with the token. */
export function redactWorkRoot(text: string, workRoot: string): string {
  if (!workRoot) return text;
  const variants = new Set([workRoot, workRoot.replace(/\\/g, "/"), workRoot.replace(/\//g, "\\")]);
  let out = text;
  for (const variant of variants) out = out.split(variant).join(WORK_ROOT_TOKEN);
  return out;
}

// ---- GATE-2 shapes (plan section 5) ---------------------------------------------------

/** One probed route of a driver, linked to its probe report (and record, when derivable). */
export interface RouteOutcome {
  readonly driver: Phase1DriverId;
  /** The route name from the driver's shipped route table (`^[a-z0-9][a-z0-9._-]*$`). */
  readonly route: string;
  /** Whether this is the driver's primary route (exactly one per driver; listed first). */
  readonly primary: boolean;
  readonly subject: ProbeSubject;
  /** The trusted requirements from the shipped route table (`RouteEntry.requires`). */
  readonly requires: RouteRequirements;
  readonly probeId: string;
  readonly revision: string;
  /** The probe report's evidenceDigest. */
  readonly digest: string;
  readonly outcome: "exercised" | "unavailable" | "failed";
  /** The missing items, canonical order: required for `unavailable`; may list a declared-missing item on `failed`. */
  readonly prerequisites?: readonly ProvisioningItemId[];
  /** The probe report itself. An unavailable report's reason is `formatPrerequisiteReason(prerequisites)`. */
  readonly report: ProbeReport;
  /** The record derived mechanically from the report (absent for a failed report). */
  readonly record?: CapabilityRecord;
  /** The report's path relative to `Gate2Summary.evidenceRoot`. */
  readonly reportPath: string;
  /** The record's path relative to `Gate2Summary.evidenceRoot`, when a record exists. */
  readonly recordPath?: string;
}

/** One driver's GATE-2 summary: its launch-path deliverable and every route of its shipped table. */
export interface DriverSummary {
  readonly driver: Phase1DriverId;
  /** The outcome of the driver's launch-path deliverable leg is `pass`. */
  readonly delivered: boolean;
  /** Every primary and named-fallback route, shipped-table order, primary first. */
  readonly routes: readonly RouteOutcome[];
}

/** The GATE-2 summary W7 builds the driver inventory and evidence bundle from, and GATE-3 selects routes from. */
export interface Gate2Summary {
  readonly revision: string;
  /** `gateEvidenceDir("gate-2", revision)`: relative to the work root. */
  readonly evidenceRoot: string;
  readonly drivers: Readonly<Record<Phase1DriverId, DriverSummary>>;
  /** The harness-tools registry assembled from the exercised reports (zero rows when none). */
  readonly registry: HarnessToolsRegistry;
  /** The registry's path relative to `evidenceRoot`. */
  readonly registryPath: string;
  /** The merged provisioning detection the routes were classified against. */
  readonly provisioning: ProvisioningReport;
  /** The operator declaration the routes were classified against (bound into the report's snapshot). */
  readonly declaration: ProvisioningDeclaration;
  /** The trusted route inventory the rows were enumerated from (its digest is bound into the report). */
  readonly routeInventory: RouteInventory;
}

/** The result of running GATE-2: the gate result plus its summary. */
export interface Gate2Run {
  readonly result: Phase1GateResult;
  readonly summary: Gate2Summary;
}

// ---- Dimension exercisers (plan sections 4 W6-DIM and 5) ------------------------------

type ExercisedReport = Extract<ProbeReport, { outcome: "exercised" }>;
/** The fifteen probe-report dimensions (spec 12.2), keyed exactly as the probe report. */
export type ProbeDimension = keyof ExercisedReport["dimensions"];
/** The fifteen dimension keys, in the probe report's schema order. */
export const PROBE_DIMENSIONS = [
  "structuredOutput", "effortLevels", "usageAccounting", "cancellation", "sessionResume", "mcpInjectionScope",
  "enforcement", "executionBoundary", "credentialSource", "billingPrincipal", "model", "interaction", "hostChat",
  "hostTurnFeed", "hardCallCap",
] as const satisfies readonly ProbeDimension[];

/** A confined live worker of a probe session (one of the two cross-run workers): the handoff's worker shape. */
export type ProbeWorker = ProbeAttemptWorker;

/** The observer (supervisor) authority that seeds sentinels and makes observer receipts. */
export interface ProbeObserver {
  readonly workerIdentity: string;
  readonly grantDigest: string;
}

/**
 * The per-route session an exerciser runs in: one concrete route through the
 * probe-scoped PRODUCTION daemon, seeded from ONE verified production attempt
 * (`probeSessionFromAttempt`). Every receipt an exerciser emits binds this session's
 * `challenge` and `configurationDigest`, and its id comes from `receiptId`.
 */
export interface ProbeSession {
  /** The verified production attempt this session was built from (`verifyProbeAttempt`). */
  readonly attempt: ProbeAttempt;
  readonly driverId: Phase1DriverId;
  readonly route: string;
  readonly subject: ProbeSubject;
  readonly probeId: string;
  readonly revision: string;
  /** The fresh per-route challenge every receipt binds (the request's derived `launchChallengeOf`). */
  readonly challenge: string;
  /** The effective configuration digest every receipt binds. */
  readonly configurationDigest: string;
  /** The launch binding the exercised probe report carries (`probeReport.launch`, `probeLaunchBindingOf`). */
  readonly launch: ProbeLaunchBinding;
  readonly liveSpend: boolean;
  readonly signal: AbortSignal;
  /** The probe-scoped production daemon the route runs through. */
  readonly daemon: WorkflowDaemon;
  /** The route's concrete driver instance (as registered in the daemon). */
  readonly driver: AgentDriver;
  /** The production dispatch context for the route (broker, backend-handle callback, fallback authorization). */
  readonly driverContext: DriverContext;
  readonly observer: ProbeObserver;
  /** The run store the cross-run controls target, relative to the work root. */
  readonly runStore: string;
  /** The two live confined workers; absent when the route could not be established (then no exerciser runs). */
  readonly workers?: readonly [ProbeWorker, ProbeWorker];
  /** The two-worker cross-run control-denial entries (spec 7.2). */
  readonly crossRun?: readonly CrossRunControlEntry[];
  /** A receipt id unique within this route's report. */
  receiptId(action: string): string;
}

/**
 * Build the probe session from ONE verified production attempt. Every attempt-owned
 * field (route, subject, revision, challenge, configuration digest, launch binding,
 * driver, context, observer, run store, workers) is copied from the attempt, so the
 * session cannot diverge from what production handed off; an attempt
 * `verifyProbeAttempt` did not accept, or a revision other than the request's, throws.
 */
export function probeSessionFromAttempt(attempt: ProbeAttempt, extras: {
  readonly revision: string;
  readonly liveSpend: boolean;
  readonly signal: AbortSignal;
  readonly daemon: WorkflowDaemon;
  readonly crossRun?: readonly CrossRunControlEntry[];
  receiptId(action: string): string;
}): ProbeSession {
  if (!isVerifiedProbeAttempt(attempt)) throw new Error("a probe session needs a verified production attempt (verifyProbeAttempt)");
  const { request } = attempt;
  const launch = probeLaunchBindingOf(attempt);
  if (extras.revision !== request.revision) throw new Error("a probe session must run at its attempt request's revision");
  return {
    attempt,
    driverId: request.driverId, route: request.route, subject: request.subject, probeId: request.probeId,
    revision: request.revision, challenge: request.challenge, configurationDigest: launch.configurationDigest, launch,
    liveSpend: extras.liveSpend, signal: extras.signal, daemon: extras.daemon,
    driver: attempt.driver, driverContext: attempt.driverContext, observer: attempt.observer, runStore: attempt.runStore,
    workers: attempt.workers, ...(extras.crossRun ? { crossRun: extras.crossRun } : {}),
    receiptId: (action) => extras.receiptId(action),
  };
}

/** What one dimension exerciser yields: the dimension entry, its receipts and any trial evidence. */
export interface DimensionExercise<D extends ProbeDimension = ProbeDimension> {
  readonly dimension: D;
  /** The probe-report entry: `observed` (with the controls `requiredActions()` expects) or unobserved. */
  readonly entry: ExercisedReport["dimensions"][D];
  /** Every receipt the entry's controls reference (a failed control has outcome `fail`). */
  readonly receipts: readonly ProbeReceipt[];
  readonly bootstrap?: ExercisedReport["bootstrap"];
  readonly callCapTrial?: ExercisedReport["callCapTrial"];
  readonly injectionWorkers?: ExercisedReport["injectionWorkers"];
  readonly accountingTrials?: ExercisedReport["accountingTrials"];
}

/**
 * One exerciser per dimension. It emits EXACTLY the control action names
 * `requiredActions()` expects, claims the stronger value only when the full control
 * set ran, and otherwise reports the weaker value or leaves the dimension unobserved.
 */
export interface DimensionExerciser<D extends ProbeDimension = ProbeDimension> {
  readonly dimension: D;
  exercise(session: ProbeSession): Promise<DimensionExercise<D>>;
}

/** The recovery-mapping trials (spec 3.1): the mapping plus the lookup-trial receipts. */
export interface RecoveryMappingExercise {
  readonly recoveryMapping: ExercisedReport["recoveryMapping"];
  readonly receipts: readonly ProbeReceipt[];
}
export interface RecoveryMappingExerciser {
  exercise(session: ProbeSession): Promise<RecoveryMappingExercise>;
}

/** Each tool carries its inspection source. A broker-admitted row uses the issued worker's
 * receipt (including broker endpoint and attempt id) and its protected admitted-call count. */
export type ToolInspection = {
  readonly receipts: readonly ProbeReceipt[];
} & ({ readonly tools: ExercisedReport["tools"]; readonly reason?: never }
  | { readonly tools: readonly []; readonly reason: string });

/** GATE-2 may serialize an exercised route only after a nonempty inspection. */
export function inspectedTools(inspection: ToolInspection): ExercisedReport["tools"] {
  const [first, ...rest] = inspection.tools;
  if (first === undefined) throw new Error(inspection.reason?.trim() || "no tool was inspected on an exercised route");
  return [first, ...rest];
}
export interface ToolInspector {
  inspect(session: ProbeSession): Promise<ToolInspection>;
}

/** The complete exerciser set a GATE-2 route runs: all fifteen dimensions, recovery mapping and tool inspection. */
export interface ExerciserSet {
  readonly dimensions: { readonly [D in ProbeDimension]: DimensionExerciser<D> };
  readonly recoveryMapping: RecoveryMappingExerciser;
  readonly tools: ToolInspector;
}

// ---- Leg providers and the Phase-1 context ------------------------------------------

/** What a daemon factory is asked for: a probe- or gate-scoped production daemon. */
export interface Phase1DaemonRequest {
  readonly gate: "GATE-2" | "GATE-3";
  /** A short scope label; the factory places state under the gate's evidence directory. */
  readonly scope: string;
  /** Extra TRUSTED daemon options (e.g. the operator commit-service seam); never reachable from a client route. */
  readonly options?: Partial<WorkflowDaemonOptions>;
}
/**
 * What a daemon factory returns: the probe/gate-scoped production daemon AND its
 * operator-only, attempt-bound probe session factory (W6-WIRE/W6-OSB implement it;
 * W6-PROBE/W6-DIM consume only verified attempts from it).
 */
export interface Phase1Daemon {
  readonly daemon: WorkflowDaemon;
  readonly probes: ProbeSessionFactory;
}
/** Builds a production daemon and its probe factory (Round C injects the real launcher and backends). */
export type Phase1DaemonFactory = (request: Phase1DaemonRequest) => Promise<Phase1Daemon>;
/** Builds the production OS boundary launcher (Round C injects the Windows backends). */
export type Phase1LauncherFactory = () => OsBoundaryLauncher;

/** Everything a leg provider receives. Concretes are injected; nothing here is a test double. */
export interface Phase1Context {
  /** The physical external work root (never printed: use `redactWorkRoot`/`printableEvidencePath`). */
  readonly workRoot: string;
  readonly repoRoot: string;
  /** The clean HEAD revision every evidence artifact binds. */
  readonly revision: string;
  readonly hostOS: string;
  /** The probe policy copied from the trusted runner tuple by composition. */
  readonly policy: string;
  /** The merged detection report (OS items, harness items, pins, operator items). */
  readonly provisioning: ProvisioningReport;
  /** The operator declaration (`<AFW_WORK_ROOT>/runner/provisioning.json`). */
  readonly declaration: ProvisioningDeclaration;
  /** `liveSpendGranted()`: paid probes run only when true. */
  readonly liveSpend: boolean;
  readonly pins: Phase1Pins;
  readonly daemonFactory: Phase1DaemonFactory;
  readonly launcherFactory: Phase1LauncherFactory;
  /**
   * The route enumerator over the drivers' shipped route tables. Required by GATE-2,
   * which enumerates every row through it (each list passed through `checkRouteList`);
   * when it is absent every GATE-2 route leg fails — it is never treated as zero routes.
   */
  readonly routes?: RouteEnumerator;
  /** The trusted model-family resolver (cross-model legs). */
  readonly modelFamilies?: ModelFamilyResolver;
  /** The GATE-2 exercisers. */
  readonly exercisers?: ExerciserSet;
  /** The GATE-2 summary (GATE-3 selects two exercised writer routes on distinct harnesses from it). */
  readonly gate2?: Gate2Summary;
  readonly signal?: AbortSignal;
}

/** Resolve the only policy a probe subject can carry, before any probe is launched. */
export function phase1ProbePolicy(context: Pick<Phase1Context, "policy">, runner: Pick<Phase1RunnerTuple, "policy">,
  requested?: string): string {
  if (!context.policy?.trim() || context.policy !== runner.policy || (requested !== undefined && requested !== context.policy)) {
    throw new Error("probe policy differs from the designated runner");
  }
  return context.policy;
}

/**
 * A provider of one or more legs of one gate, all of one kind. `name` is the leg
 * name, or the common prefix of the legs it yields (for example `probe:`).
 */
export interface LegProvider {
  readonly gate: Phase1GateId;
  readonly kind: LegKind;
  readonly name: string;
  provide(ctx: Phase1Context): Promise<readonly Phase1Leg[]>;
}

/**
 * Run the providers of one gate and collect their normalized legs. A provider that
 * throws, yields nothing, or yields a leg of another kind produces a FAILING leg —
 * never an `unsupported` one. Error text is redacted of the physical work root.
 */
export async function collectLegs(gate: Phase1GateId, providers: readonly LegProvider[], ctx: Phase1Context): Promise<Phase1Leg[]> {
  const legs: Phase1Leg[] = [];
  let verifiedGate3: Gate3EvidenceContext | undefined;
  if (gate === "GATE-3" && ctx.gate2) {
    const verified = gate3BySummary.get(ctx.gate2);
    if (verified && verified.context.revision === ctx.revision && verified.policy === ctx.policy &&
        verified.summaryDigest === gate2SummaryDigest(ctx.gate2) &&
        canonicalJson(verified.snapshot) === canonicalJson(provisioningSnapshotOf(ctx.provisioning, ctx.declaration))) {
      verifiedGate3 = verified.context;
    }
  }
  for (const provider of providers.filter((p) => p.gate === gate)) {
    const fallbackName = LEG_NAME.test(provider.name) ? provider.name.replace(/[:/]+$/, "") || "provider" : "provider";
    let yielded: readonly Phase1Leg[];
    try {
      yielded = await provider.provide(ctx);
    } catch (error) {
      const message = redactWorkRoot(error instanceof Error ? error.message : String(error), ctx.workRoot);
      legs.push(failLeg(fallbackName, provider.kind, `the leg provider threw: ${message}`));
      continue;
    }
    if (yielded.length === 0) {
      legs.push(failLeg(fallbackName, provider.kind, "the leg provider yielded no leg"));
      continue;
    }
    for (const leg of yielded) {
      if (leg.kind !== provider.kind) {
        legs.push(failLeg(leg.name, provider.kind, `a ${leg.kind} leg came from a ${provider.kind} provider`));
        continue;
      }
      const normalized = normalizeGateLeg(leg, ctx.declaration, verifiedGate3);
      legs.push(normalized.reason ? { ...normalized, reason: redactWorkRoot(normalized.reason, ctx.workRoot) } : normalized);
    }
  }
  return legs;
}

// ---- The injected gate runners (plan section 7 W7-GATE) --------------------------------

/** The Linux GATE-1 evidence as loaded: found (raw, to be verified by the runner) or missing (fails GATE-1). */
export type LinuxEvidenceSource =
  | { readonly found: false; readonly reason: string }
  | { readonly found: true; readonly raw: unknown };

/** The `[inventory:<item>]` tagged test tally for one inventory item. */
export interface InventoryTally {
  readonly passed: number;
  readonly failed: number;
}

/**
 * The runners W7's `executePhase1Gate` receives by injection, so it is fully
 * unit-testable with synthetic results:
 *   - `runGate1`: run the fixture table on this host and return its fixture evidence
 *     (`run.ts --evidence-out` shape; Windows on the designated runner);
 *   - `runGate2`: the GATE-2 result and summary;
 *   - `runGate3`: the GATE-3 result, selecting routes from the GATE-2 summary;
 *   - `loadLinuxEvidence`: the Linux fixture evidence of the same revision, from the
 *     `--linux-evidence` source (missing evidence fails GATE-1, never `unsupported`);
 *   - `runInventoryConformance`: the tagged test tally per inventory item;
 *   - `trusted`: the trusted inputs candidate assembly and finalize verify against.
 */
export interface GateRunners {
  runGate1(): Promise<Phase1FixtureEvidence>;
  runGate2(): Promise<Gate2Run>;
  runGate3(gate2: Gate2Summary): Promise<Phase1GateResult>;
  loadLinuxEvidence(source: string | undefined): Promise<LinuxEvidenceSource>;
  runInventoryConformance(): Promise<Readonly<Record<InventoryItemName, InventoryTally>>>;
  readonly trusted: TrustedGateInputs;
}

/**
 * The trusted inputs the gate runner verifies the candidate against — at assembly AND
 * at finalize — never inputs the candidate or the review file supplies:
 *   - `routeInventory(revision)`: the trusted route enumerator's inventory at the
 *     revision, the EXPECTED GATE-2 rows (`verifyDriverInventoryEvidence`);
 *   - `provisioningSnapshot(revision)`: the same independently detected inputs for
 *     GATE-2, GATE-3, candidate assembly and finalize;
 *   - `launcherIssuance`: the launcher's durable issuance records every exercised route's
 *     launch binding is checked against (`verifyDriverInventoryEvidence`, `verifyLegEvidence`);
 *   - `codexPortableDecision()`: the bundled pinned-version portable-route decision and its
 *     conformance result, when codex-native is exempted (`verifyCodexPortableDecision`);
 *   - `reviewVerifier` + `modelFamilies`: the review receipt check against the runtime's
 *     own record and the observed-model family (`reviewDecision`);
 *   - `legArtifactVerifiers`: the per-mechanism GATE-3 artifact verifiers (`verifyLegEvidence`).
 *     OS-only verifiers receive the launcher-issued pair in artifact order, after the
 *     shared check binds their revision and the challenge derived from the artifact's attempt nonce;
 *   - `producerCommits()`: the phase-range commits and the attested backfill the
 *     producer family set is derived from (`producerFamiliesFromTrailers`).
 */
export interface TrustedGateInputs {
  routeInventory(revision: string): RouteInventory;
  /** Resolve the single capture of independent detection and operator declaration for this revision. */
  provisioningSnapshot(revision: string): RevisionBoundProvisioning;
  /** Resolve the designated Windows tuple and central pin values at the supplied revision. */
  runnerTuple(revision: string): Phase1RunnerTuple;
  /** The bundled codex decision and the conformance result it rests on, when codex-native is exempted. */
  codexPortableDecision(): Promise<{ readonly decision: unknown; readonly conformance: unknown } | undefined>;
  readonly codexInstallRun: CodexInstallRunReader;
  /** The launcher's durable issuance records (`readLauncherIssuance`), for the launch bindings. */
  readonly launcherIssuance: LaunchIssuanceReader;
  readonly reviewVerifier: ReviewVerifier;
  readonly modelFamilies: ModelFamilyResolver;
  readonly legArtifactVerifiers: LegArtifactVerifiers;
  producerCommits(): Promise<{ readonly range: string; readonly commits: readonly PhaseCommit[]; readonly backfill: readonly ProducerBackfill[] }>;
}

// ---- Offline acceptance self-tests (plan section 2.6) -----------------------------------

/**
 * The offline acceptance self-test files, run on both platforms (hosted CI included)
 * with `bun test --path-ignore-patterns='**\/node_modules/**' ./<file>` — the flag
 * replaces `bunfig.toml`'s ignore list, which keeps the paid suite out of a bare
 * `bun test`.
 */
export const ACCEPTANCE_SELFTEST_FILES = [
  "tests/acceptance/offline-selftest.test.ts",
  "tests/acceptance/gate2-selftest.test.ts",
  "tests/acceptance/dimensions-selftest.test.ts",
  "tests/acceptance/gate3-selftest.test.ts",
  "tests/acceptance/detached-selftest.test.ts",
] as const;

/** The `bun` arguments that run the given acceptance self-test files. */
export function acceptanceSelftestArgs(files: readonly string[] = ACCEPTANCE_SELFTEST_FILES): string[] {
  return ["test", "--path-ignore-patterns=**/node_modules/**", ...files.map((file) => "./" + file.replace(/^\.\//, ""))];
}
