// The Phase-1 gate-report assembly (spec 15, 15.4, 16.3; plan phase-1-wave-6-7 section
// 7, W7-GATE deliverable 1).
//
// This module owns the exact output contract of the UNSIGNED Phase-1 candidate (the
// report minus its independent review) and of the evidence bundle the two-pass
// sign-off writes beside it:
//   - GATE-1 from the revision-bound Windows and Linux fixture evidence: each platform
//     leg passes only on evidence of THAT platform at THIS revision whose digest,
//     count and `allPassed` recompute, with exactly one passing row per F1..F49 and
//     both self-test controls; missing or mismatched evidence FAILS its leg (never
//     `unsupported`) and the report then binds an empty artifact for that platform, so
//     the candidate stays a valid, honest failure instead of a structural fault;
//   - the eight-driver inventory DERIVED from the GATE-2 summary's linked routes
//     (`deriveDriverState`: `failed` if any route failed, else `observed` if any was
//     exercised, else the primary route's prerequisite state; never `untested`), with
//     `delivered` read from the driver's launch-path deliverable leg;
//   - the evidence digest over the report minus `evidenceDigest` and
//     `independentVerification` (the formula the contract's report check recomputes);
//   - the evidence bundle: every linked probe report, every derived record, the
//     registry, every referenced GATE-3 artifact, the codex decision and the inventory
//     tally, re-verified at `--finalize` through the `@afw/schemas` verifiers.
// Nothing here decides an outcome on its own: the gate exits through the contract's
// `phase1GateExit` over `validateGateReportCandidate`.

import { execFileSync } from "node:child_process";
import {
  PHASE1_DRIVER_IDS,
  deriveDriverState,
  evidenceDigest,
  fixtureLeg,
  formatPrerequisiteReason,
  isEvidenceDigest,
  isGate3ArtifactPath,
  launchPathLeg,
  type AcceptedReviewRecord,
  type Phase1CandidateEvidence,
  type Phase1DriverId,
  type Phase1DriverOutcome,
  type Phase1DriverRoute,
  type Phase1FixtureEvidence,
  type Phase1Gate,
  type Phase1GateReport,
  type Phase1InventoryItem,
  type ProvisioningSnapshot,
} from "@afw/schemas";
import {
  WORK_ROOT_TOKEN,
  aggregatePhase1,
  type Gate2Summary,
  type LinuxEvidenceSource,
  type Phase1GateResult,
  type Phase1Leg,
  type RouteOutcome,
  type TrustedGateInputs,
} from "../../acceptance/lib/phase1.ts";
import { parseConformanceArtifact, type InventoryConformanceArtifact } from "./inventory.ts";

/** The unsigned Phase-1 candidate: the full report minus its independent review. */
export type Phase1Candidate = Omit<Phase1GateReport, "independentVerification">;

/** A fault that makes a candidate impossible to bind (exit 2, nothing written). */
export class StructuralError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StructuralError";
  }
}

/** A full git commit object id (SHA-1 or SHA-256). */
export function isFullCommitId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value);
}

// ---- GATE-1: the revision-bound fixture evidence -------------------------------------

/** The required fixture ids, F1..F49 (spec 15 GATE-1). */
export const PHASE1_FIXTURE_IDS: readonly string[] = Object.freeze(Array.from({ length: 49 }, (_, i) => `F${i + 1}`));

export type FixturePlatform = "windows" | "linux";
type FixtureResult = Phase1FixtureEvidence["artifact"]["results"][number];

function exactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.keys(value).sort().join("\n") === [...keys].sort().join("\n");
}

/** Exactly one passing result per required id, each with both self-test controls held. */
export function fixtureResultsPass(results: readonly FixtureResult[]): boolean {
  const ids = new Set(results.map((row) => row.id));
  return results.length === PHASE1_FIXTURE_IDS.length && PHASE1_FIXTURE_IDS.every((id) => ids.has(id)) &&
    results.every((row) => row.outcome === "pass" && row.selfTest.acceptedGood && row.selfTest.rejectedBad);
}

function label(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
  return JSON.stringify(text.length > 64 ? `${text.slice(0, 64)}…` : text);
}

/**
 * Why `raw` is not this platform's fixture evidence at this revision (or undefined):
 * the exact shape, the platform, the revision on the summary and the artifact, the
 * recomputed artifact digest, the result count and the derived `allPassed`.
 */
export function fixtureEvidenceProblem(raw: unknown, platform: FixturePlatform, revision: string): string | undefined {
  if (!exactKeys(raw, ["revision", "evidenceDigest", "resultCount", "allPassed", "artifact"])) {
    return "it is not a fixture-evidence object (revision, evidenceDigest, resultCount, allPassed, artifact)";
  }
  const artifact = raw.artifact;
  if (!exactKeys(artifact, ["revision", "platform", "results"])) return "its artifact is not { revision, platform, results }";
  if (artifact.platform !== platform) return `it is ${label(artifact.platform)} evidence, not ${platform}`;
  if (raw.revision !== revision || artifact.revision !== revision) {
    return `it is bound to revision ${label(raw.revision === revision ? artifact.revision : raw.revision)}, not ${revision}`;
  }
  if (!Array.isArray(artifact.results)) return "its results are not an array";
  for (const row of artifact.results as unknown[]) {
    if (!exactKeys(row, ["id", "outcome", "selfTest"]) || typeof row.id !== "string" || row.id === "" ||
        (row.outcome !== "pass" && row.outcome !== "fail" && row.outcome !== "skipped") ||
        !exactKeys(row.selfTest, ["acceptedGood", "rejectedBad"]) ||
        typeof row.selfTest.acceptedGood !== "boolean" || typeof row.selfTest.rejectedBad !== "boolean") {
      return "a result row is not { id, outcome, selfTest: { acceptedGood, rejectedBad } }";
    }
  }
  if (raw.evidenceDigest !== evidenceDigest(artifact)) return "its evidence digest does not recompute over its artifact";
  const results = artifact.results as FixtureResult[];
  if (raw.resultCount !== results.length) return "its result count differs from its artifact";
  if (raw.allPassed !== fixtureResultsPass(results)) return "its allPassed is not derived from its results";
  return undefined;
}

/** The honest record of NO fixture results for a platform at a revision (bound, empty, not passing). */
export function emptyFixtureEvidence(platform: FixturePlatform, revision: string): Phase1FixtureEvidence {
  const artifact = { revision, platform, results: [] };
  return { revision, evidenceDigest: evidenceDigest(artifact), resultCount: 0, allPassed: false, artifact };
}

function failingSummary(results: readonly FixtureResult[]): string {
  const counts = new Map<string, number>();
  for (const row of results) counts.set(row.id, (counts.get(row.id) ?? 0) + 1);
  const missing = PHASE1_FIXTURE_IDS.filter((id) => !counts.has(id));
  const duplicate = [...counts.entries()].filter(([, n]) => n > 1).map(([id]) => id);
  const extra = [...counts.keys()].filter((id) => !PHASE1_FIXTURE_IDS.includes(id));
  const failing = results.filter((row) => PHASE1_FIXTURE_IDS.includes(row.id) &&
    !(row.outcome === "pass" && row.selfTest.acceptedGood && row.selfTest.rejectedBad)).map((row) => row.id);
  const parts = [
    missing.length ? `missing ${missing.join(", ")}` : "",
    duplicate.length ? `duplicate ${duplicate.join(", ")}` : "",
    extra.length ? `extra ${extra.slice(0, 10).join(", ")}${extra.length > 10 ? ", …" : ""}` : "",
    failing.length ? `not passing with both controls ${failing.join(", ")}` : "",
  ].filter(Boolean);
  return parts.join("; ") || "the results do not support GATE-1";
}

/**
 * One GATE-1 platform leg and the evidence the report binds for it. Pass only on
 * verified evidence whose results support GATE-1; anything else FAILS (GATE-1 is
 * never withheld) and, when the evidence itself cannot be bound, the report carries
 * the empty bound artifact for the platform.
 */
export function fixtureLegOf(platform: FixturePlatform, source: LinuxEvidenceSource, revision: string): { leg: Phase1Leg; evidence: Phase1FixtureEvidence } {
  const name = fixtureLeg(platform);
  if (!source.found) {
    return { leg: { name, kind: "real", outcome: "fail", reason: `the ${platform} GATE-1 fixture evidence is missing: ${source.reason}` },
      evidence: emptyFixtureEvidence(platform, revision) };
  }
  const problem = fixtureEvidenceProblem(source.raw, platform, revision);
  if (problem) {
    return { leg: { name, kind: "real", outcome: "fail", reason: `the ${platform} GATE-1 fixture evidence is mismatched: ${problem}` },
      evidence: emptyFixtureEvidence(platform, revision) };
  }
  const evidence = structuredClone(source.raw) as Phase1FixtureEvidence;
  if (!evidence.allPassed) {
    return { leg: { name, kind: "real", outcome: "fail", reason: `the ${platform} fixture results do not support GATE-1: ${failingSummary(evidence.artifact.results)}` }, evidence };
  }
  return { leg: { name, kind: "real", outcome: "pass" }, evidence };
}

/** GATE-1 from both platforms' evidence, aggregated by the contract (`aggregatePhase1`). */
export function gate1Of(windows: LinuxEvidenceSource, linux: LinuxEvidenceSource, revision: string): {
  result: Phase1GateResult; evidence: Phase1Candidate["gate1Evidence"];
} {
  const w = fixtureLegOf("windows", windows, revision);
  const l = fixtureLegOf("linux", linux, revision);
  return { result: aggregatePhase1("GATE-1", [w.leg, l.leg]), evidence: { windows: w.evidence, linux: l.evidence } };
}

// ---- The driver inventory ------------------------------------------------------------

/** The report's route entry for a summary route (the link to its probe report). */
export function reportRouteOf(route: RouteOutcome): Phase1DriverRoute {
  return {
    route: route.route,
    subject: structuredClone(route.subject),
    requires: { paid: route.requires.paid, routeItems: [...route.requires.routeItems] as Phase1DriverRoute["requires"]["routeItems"] },
    probeId: route.probeId,
    revision: route.revision,
    digest: route.digest,
    outcome: route.outcome,
    ...(route.prerequisites && route.prerequisites.length > 0 ? { prerequisites: [...route.prerequisites] as Phase1DriverRoute["prerequisites"] } : {}),
  } as Phase1DriverRoute;
}

/**
 * The eight-driver inventory, derived: the routes are the summary's linked routes in
 * shipped-table order; the probe state is `deriveDriverState` over them (so a driver is
 * never `observed` without an exercised route and never `untested`); the reason of an
 * unsupported/auth-required driver is its PRIMARY route's exact prerequisites;
 * `delivered` is the outcome of its launch-path deliverable leg.
 */
export function driverInventoryOf(summary: Pick<Gate2Summary, "drivers">, gate2Legs: readonly Phase1Leg[]): Phase1Candidate["drivers"] {
  const drivers = {} as Record<Phase1DriverId, Phase1DriverOutcome>;
  for (const driver of PHASE1_DRIVER_IDS) {
    const entry = summary.drivers?.[driver];
    if (!entry || !Array.isArray(entry.routes) || entry.routes.length === 0) {
      throw new StructuralError(`the GATE-2 summary links no route for driver ${driver}`);
    }
    const routes = entry.routes.map(reportRouteOf);
    const state = deriveDriverState(routes);
    const failed = routes.filter((route) => route.outcome === "failed").map((route) => route.route);
    const probe: Phase1DriverOutcome["probe"] = state === "observed"
      ? { state }
      : state === "failed"
        ? { state, reason: `route(s) failed a control: ${failed.join(", ")}` }
        : { state, reason: formatPrerequisiteReason(routes[0]!.prerequisites ?? []) };
    const launch = gate2Legs.find((leg) => leg.name === launchPathLeg(driver));
    drivers[driver] = { delivered: launch?.outcome === "pass", probe, routes: routes as Phase1DriverOutcome["routes"] };
  }
  return drivers;
}

// ---- The candidate and its digest ----------------------------------------------------

/** The evidence digest: over the report minus `evidenceDigest` and `independentVerification`. */
export function candidateDigestOf(report: object): string {
  const { evidenceDigest: _digest, independentVerification: _review, ...evidence } = report as Record<string, unknown>;
  return evidenceDigest(evidence);
}

/** What the candidate is assembled from (every field already derived). */
export interface CandidateParts {
  readonly revision: string;
  readonly host: string;
  readonly pins: Record<string, unknown>;
  readonly provisioning: ProvisioningSnapshot;
  readonly routeInventoryDigest: string;
  /** The digest of the bound conformance artifact (`conformanceDigestOf`). */
  readonly inventoryConformanceDigest: string;
  readonly gates: readonly [Phase1Gate, Phase1Gate, Phase1Gate];
  readonly drivers: Phase1Candidate["drivers"];
  readonly inventory: readonly Phase1InventoryItem[];
  readonly gate1Evidence: Phase1Candidate["gate1Evidence"];
}

/** Assemble the unsigned candidate; `aggregateUnsupported` and the digest are derived. */
export function assembleCandidate(parts: CandidateParts): Phase1Candidate {
  const outcomes = parts.gates.map((gate) => gate.outcome);
  const body = {
    revision: parts.revision,
    host: parts.host,
    workRoot: WORK_ROOT_TOKEN,
    pins: structuredClone(parts.pins),
    phase: "phase-1" as const,
    provisioning: structuredClone(parts.provisioning),
    routeInventoryDigest: parts.routeInventoryDigest,
    inventoryConformanceDigest: parts.inventoryConformanceDigest,
    gates: [...parts.gates] as Phase1Candidate["gates"],
    drivers: parts.drivers,
    inventory: [...parts.inventory] as Phase1Candidate["inventory"],
    gate1Evidence: parts.gate1Evidence,
    aggregateUnsupported: !outcomes.includes("fail") && outcomes.includes("unsupported"),
  };
  return { ...body, evidenceDigest: candidateDigestOf(body) } as Phase1Candidate;
}

/** The signed report: the candidate plus the accepted review record. */
export function signedReportOf(candidate: Phase1Candidate, record: AcceptedReviewRecord): Phase1GateReport {
  return {
    ...structuredClone(candidate),
    independentVerification: {
      reviewerModelFamily: record.reviewerModelFamily,
      observedReviewerIdentity: record.observedReviewerIdentity,
      observedReviewerFamily: record.observedReviewerFamily,
      producerIdentity: record.producerIdentity,
      producerFamilies: [...record.producerFamilies],
      verdict: record.verdict,
      boundRevision: record.boundRevision,
      boundEvidenceDigest: record.boundEvidenceDigest,
      receiptDigest: record.receiptDigest,
    },
  } as Phase1GateReport;
}

/** The committed `scripts/pins.json` at a revision (the report's `pins`; never the working copy). */
export function committedPinsAt(repoRoot: string, revision: string): Record<string, unknown> {
  if (!isFullCommitId(revision)) throw new StructuralError("the pins are read only at a full commit id");
  const text = execFileSync("git", ["show", `${revision}:scripts/pins.json`], {
    cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
  });
  const pins = JSON.parse(text) as unknown;
  if (pins === null || typeof pins !== "object" || Array.isArray(pins)) throw new StructuralError("scripts/pins.json is not an object at the revision");
  return pins as Record<string, unknown>;
}

// ---- The evidence bundle ---------------------------------------------------------------

export const EVIDENCE_BUNDLE_FORMAT = "afw-gate-evidence-bundle/1" as const;
/** The candidate and bundle file names under `suites/gate/<revision>/`. */
export const CANDIDATE_FILE = "candidate.json";
export const EVIDENCE_BUNDLE_FILE = "evidence-bundle.json";

/** Everything finalize re-verifies the candidate against, beside the trusted inputs. */
export interface Phase1EvidenceBundle {
  readonly format: typeof EVIDENCE_BUNDLE_FORMAT;
  /** The candidate this bundle belongs to. */
  readonly revision: string;
  readonly evidenceDigest: string;
  /** Every linked probe report (exercised, unavailable and failed). */
  readonly probeReports: readonly unknown[];
  /** The record derived from each exercised or unavailable report (none for a failed one). */
  readonly records: readonly unknown[];
  readonly registry: unknown;
  /** Every artifact a GATE-3 leg references, by its `suites/gate-3/<revision>/` path. */
  readonly gate3Artifacts: Readonly<Record<string, unknown>>;
  /** The codex-native portable-route decision and its conformance result, when one exists. */
  readonly codex: { readonly decision: unknown; readonly conformance: unknown } | null;
  /** The revision-specific conformance artifact (verified tally, or why the run produced none); its digest is the candidate's `inventoryConformanceDigest`. */
  readonly inventoryConformance: InventoryConformanceArtifact;
}

/** Collect the bundle from the GATE-2 summary and the GATE-3 legs (missing artifacts are omitted; the verifiers fail closed). */
export function evidenceBundleOf(input: {
  readonly revision: string;
  readonly evidenceDigest: string;
  readonly summary: Pick<Gate2Summary, "drivers" | "registry">;
  readonly gate3: Pick<Phase1GateResult, "legs">;
  readonly readArtifact: (relativePath: string) => unknown | undefined;
  readonly codex: { readonly decision: unknown; readonly conformance: unknown } | undefined;
  readonly inventoryConformance: InventoryConformanceArtifact;
}): Phase1EvidenceBundle {
  const probeReports: unknown[] = [];
  const records: unknown[] = [];
  for (const driver of PHASE1_DRIVER_IDS) {
    for (const route of input.summary.drivers[driver]?.routes ?? []) {
      probeReports.push(structuredClone(route.report));
      if (route.record !== undefined) records.push(structuredClone(route.record));
    }
  }
  const gate3Artifacts: Record<string, unknown> = {};
  for (const leg of input.gate3.legs) {
    for (const ref of leg.evidence ?? []) {
      if (ref.kind !== "artifact" || !isGate3ArtifactPath(ref.path, input.revision) || Object.hasOwn(gate3Artifacts, ref.path)) continue;
      const body = input.readArtifact(ref.path);
      if (body !== undefined) gate3Artifacts[ref.path] = structuredClone(body);
    }
  }
  return {
    format: EVIDENCE_BUNDLE_FORMAT,
    revision: input.revision,
    evidenceDigest: input.evidenceDigest,
    probeReports,
    records,
    registry: structuredClone(input.summary.registry),
    gate3Artifacts,
    codex: input.codex ? { decision: structuredClone(input.codex.decision), conformance: structuredClone(input.codex.conformance) } : null,
    inventoryConformance: structuredClone(input.inventoryConformance),
  };
}

/** Parse a bundle strictly (throws `StructuralError` on any defect). */
export function parseEvidenceBundle(raw: unknown): Phase1EvidenceBundle {
  const keys = ["format", "revision", "evidenceDigest", "probeReports", "records", "registry", "gate3Artifacts", "codex", "inventoryConformance"];
  if (!exactKeys(raw, keys) || raw.format !== EVIDENCE_BUNDLE_FORMAT) throw new StructuralError("the evidence bundle is not an afw-gate-evidence-bundle/1 object");
  if (!isFullCommitId(raw.revision) || !isEvidenceDigest(raw.evidenceDigest)) throw new StructuralError("the evidence bundle names no revision or candidate digest");
  if (!Array.isArray(raw.probeReports) || !Array.isArray(raw.records)) throw new StructuralError("the evidence bundle has no probe-report or record list");
  const artifacts = raw.gate3Artifacts;
  if (artifacts === null || typeof artifacts !== "object" || Array.isArray(artifacts) ||
      !Object.keys(artifacts).every((p) => isGate3ArtifactPath(p, raw.revision as string))) {
    throw new StructuralError("the evidence bundle's GATE-3 artifacts are not keyed by suites/gate-3/<revision>/ paths");
  }
  const codex = raw.codex;
  if (codex !== null && !exactKeys(codex, ["decision", "conformance"])) throw new StructuralError("the evidence bundle's codex decision is malformed");
  let inventoryConformance: InventoryConformanceArtifact;
  try {
    inventoryConformance = parseConformanceArtifact(raw.inventoryConformance);
  } catch (error) {
    throw new StructuralError(`the evidence bundle's inventory conformance is malformed: ${(error as Error).message}`);
  }
  if (inventoryConformance.revision !== raw.revision) throw new StructuralError("the evidence bundle's inventory conformance is for another revision");
  return {
    format: EVIDENCE_BUNDLE_FORMAT, revision: raw.revision, evidenceDigest: raw.evidenceDigest,
    probeReports: raw.probeReports, records: raw.records, registry: raw.registry,
    gate3Artifacts: artifacts as Record<string, unknown>,
    codex: codex === null ? null : { decision: (codex as Record<string, unknown>).decision, conformance: (codex as Record<string, unknown>).conformance },
    inventoryConformance,
  };
}

/**
 * The independent evidence a candidate is validated against (assembly AND finalize):
 * the trusted route inventory, runner tuple (passed unchanged, with its family resolver),
 * the ONE revision-bound provisioning snapshot, launcher issuance, mechanism verifiers
 * and install-run reader at the revision, plus the bundled reports, records, registry,
 * artifacts, conformance artifact and codex decision (each re-verified by the contract
 * against digests the candidate binds).
 */
export function candidateEvidenceOf(bundle: Phase1EvidenceBundle, trusted: TrustedGateInputs, revision: string): Phase1CandidateEvidence {
  const artifacts = bundle.gate3Artifacts;
  return {
    routeInventory: trusted.routeInventory(revision),
    runner: trusted.runnerTuple(revision),
    provisioning: trusted.provisioningSnapshot(revision),
    bundle: { probeReports: bundle.probeReports, records: bundle.records, registry: bundle.registry, inventoryConformance: bundle.inventoryConformance },
    launcherIssuance: trusted.launcherIssuance,
    gate3Artifacts: {
      artifact: (relative: string) => (Object.hasOwn(artifacts, relative) ? artifacts[relative] : undefined),
      verifiers: trusted.legArtifactVerifiers,
    },
    ...(bundle.codex ? { codex: { decision: bundle.codex.decision, conformance: bundle.codex.conformance, installRun: trusted.codexInstallRun } } : {}),
  };
}
