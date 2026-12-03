// The GATE-2 evaluator (plan phase-1-wave-6-7 sections 2, 4 W6-PROBE deliverables 5-7,
// and 5 "GATE-2 outcome"; spec 12.2, 14 and 15).
//
// The evaluator re-derives EVERY GATE-2 leg from a `Gate2Summary` and the TRUSTED inputs
// (the inventory re-enumerated from the shipped route tables, the bound provisioning
// snapshot, the runner tuple and the launcher's durable issuance records); it never
// takes a leg, a state or a classification from the summary itself:
//   - one real `probe:<driver>/<route>` leg per row of the trusted inventory, built by
//     THE probe-leg rule (`probeLegOf`) with the route's evidence result, which is true
//     only when the summary row is the shipped row, its link, report and derived record
//     verify through the @afw/schemas verifiers (`verifyRouteEvidence`, which applies
//     `verifyCapabilityEvidence` and `gate2ExercisedError`), the record is the mechanical
//     derivation of its report, an exercised subject is the runner tuple, EVERY
//     instrumented dimension carries an observation (`unobservedDimensionsError`: the
//     claimed value, or the honest weaker observation recognised by STRUCTURE — an
//     `untested` entry whose `observedBy` references this route's own launch-bound control
//     receipts; otherwise a missing implementation, an invalid (dangling or foreign)
//     weaker observation, or a named runner prerequisite — either way the route fails closed
//     with the exact dimension ids, so the boundary and the bootstrap alone never pass),
//     and no launch challenge or issuance is shared with another route;
//   - a row of the trusted inventory with no summary row (a missing driver or route), and
//     a summary row the shipped tables do not list, each FAIL;
//   - the real `runner-provisioning` leg (`runnerProvisioningLegOf` on the bound snapshot);
//   - the real `registry` leg: the registry equals the tools of the verified exercised
//     reports WITH their declared source (`verifyHarnessToolsEvidence` over the trusted
//     issuance reader, so a broker-admitted row is checked against the count the launcher
//     sealed for its exact route issuance), so a row whose provenance matches no exercised
//     report fails;
//   - the eight `<driver>-launch-path` deliverable legs (and each driver's `delivered`
//     flag must agree with its leg).
// A summary whose provisioning or declaration disagrees with the trusted snapshot (or
// whose revision, evidence root or inventory differ) is INCONSISTENT: every real leg
// fails — an unavailable row contradicting the bound provisioning is never an honest
// unavailable. The gate outcome is `aggregatePhase1` (fail > unsupported > pass) over
// these legs plus the injected `inventory` leg.

import {
  canonicalJson,
  canonicalPrerequisites,
  exercisedSubjectError,
  isCanonicalPrerequisiteList,
  launchPathLeg,
  pinKeyOf,
  probeLeg,
  probeLegOf,
  provisioningSnapshotError,
  provisioningSnapshotOf,
  REGISTRY_LEG,
  routeInventoryDigest,
  RUNNER_PROVISIONING_LEG,
  runnerProvisioningLegOf,
  verifyHarnessToolsEvidence,
  verifyRouteEvidence,
  PHASE1_DRIVER_IDS,
  type LaunchIssuanceReader,
  type Phase1DriverId,
  type Phase1Pins,
  type ProbeReport,
  type ProvisioningSnapshot,
  type RouteEntry,
  type RouteInventory,
} from "@afw/schemas";
import {
  aggregatePhase1,
  type Gate2Summary,
  type Phase1GateResult,
  type Phase1Leg,
  type RouteOutcome,
} from "../lib/phase1.ts";
import { deriveCapabilityRecord, routeBindingOf, unobservedDimensionsError, UNPINNED } from "./assemble.ts";
import { gate2EvidenceRoot, recordPathOf, reportPathOf } from "./evidence.ts";

/** The trusted inputs the evaluator re-derives the legs from (never taken from the summary). */
export interface Gate2TrustedInputs {
  readonly revision: string;
  /** The inventory re-enumerated from the shipped route tables at the revision. */
  readonly inventory: RouteInventory;
  /** The bound provisioning snapshot: the operator declaration and the independent detection. */
  readonly snapshot: ProvisioningSnapshot;
  /** The runner tuple: host OS, probe policy label and the committed pins. */
  readonly runner: { readonly hostOS: string; readonly policy: string; readonly pins: Phase1Pins };
  /** The launcher's durable issuance records, for exercised launch bindings. */
  readonly issuanceOf: LaunchIssuanceReader;
  /** The eight launch-path deliverable legs. */
  readonly launchPaths: Readonly<Partial<Record<Phase1DriverId, Phase1Leg>>>;
}

/** The evidence verdict of one route. */
export interface Gate2RouteVerdict {
  readonly driver: Phase1DriverId;
  readonly route: string;
  readonly evidenceOk: boolean;
  readonly problem?: string;
}

/** The evaluator's output: every leg it derived, each route's verdict and the summary-level problems. */
export interface Gate2Evaluation {
  readonly legs: readonly Phase1Leg[];
  readonly routes: readonly Gate2RouteVerdict[];
  readonly summaryProblems: readonly string[];
  readonly registryProblem?: string;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fail(name: string, kind: Phase1Leg["kind"], reason: string): Phase1Leg {
  return { name, kind, outcome: "fail", reason };
}

/**
 * The summary's SHAPE against the trusted inventory, checked before any leg is derived:
 * exactly the eight driver keys (no unknown driver, none missing), each driver's routes
 * an array of exactly the shipped rows — the same cardinality, every name once, in the
 * shipped order. A duplicate row, a foreign driver or a reordered table is never
 * resolved by picking one row: it makes the whole summary inconsistent.
 */
function summaryShapeProblems(summary: Gate2Summary, inventory: RouteInventory): string[] {
  const problems: string[] = [];
  const drivers = summary?.drivers as Readonly<Record<string, unknown>> | undefined;
  if (!drivers || typeof drivers !== "object" || Array.isArray(drivers)) return ["the summary carries no driver map"];
  for (const key of Object.keys(drivers)) {
    if (!(PHASE1_DRIVER_IDS as readonly string[]).includes(key)) problems.push(`the summary lists the unknown driver ${JSON.stringify(key)}`);
  }
  for (const driver of PHASE1_DRIVER_IDS) {
    if (!Object.hasOwn(drivers, driver)) {
      problems.push(`the driver ${driver} is missing from the GATE-2 summary`);
      continue;
    }
    const listed = drivers[driver] as { driver?: unknown; routes?: unknown } | null;
    if (!listed || listed.driver !== driver || !Array.isArray(listed.routes)) {
      problems.push(`the summary entry for ${driver} is not that driver's route list`);
      continue;
    }
    const names = (listed.routes as readonly { route?: unknown }[]).map((row) => row?.route);
    const shipped = (inventory.drivers[driver] ?? []).map((entry) => entry.route);
    const repeated = names.filter((name, index) => names.indexOf(name) !== index);
    if (repeated.length > 0) problems.push(`the driver ${driver} lists the route(s) ${[...new Set(repeated)].map(String).join(", ")} more than once`);
    if (names.length !== shipped.length || names.some((name, index) => name !== shipped[index])) {
      problems.push(`the driver ${driver} routes (${names.map(String).join(", ")}) are not exactly the shipped table in order (${shipped.join(", ")})`);
    }
  }
  return problems;
}

/** The summary-level consistency problems against the trusted inputs. */
function summaryProblemsOf(summary: Gate2Summary, trusted: Gate2TrustedInputs): string[] {
  const problems: string[] = [...summaryShapeProblems(summary, trusted.inventory)];
  if (summary?.revision !== trusted.revision || trusted.inventory.revision !== trusted.revision) {
    problems.push("the summary, the trusted inventory and the run are not at one revision");
  }
  try {
    if (summary.evidenceRoot !== gate2EvidenceRoot(trusted.revision)) problems.push("the summary's evidence root is not the revision's GATE-2 directory");
  } catch (error) {
    problems.push(messageOf(error));
  }
  const snapshotProblem = provisioningSnapshotError(trusted.snapshot);
  if (snapshotProblem) problems.push(`the trusted provisioning snapshot is unusable: ${snapshotProblem}`);
  try {
    if (canonicalJson(provisioningSnapshotOf(summary.provisioning, summary.declaration)) !== canonicalJson(trusted.snapshot)) {
      problems.push("the summary's provisioning or declaration disagrees with the bound provisioning snapshot");
    }
  } catch (error) {
    problems.push(`the summary's provisioning cannot be bound: ${messageOf(error)}`);
  }
  try {
    if (routeInventoryDigest(summary.routeInventory) !== routeInventoryDigest(trusted.inventory)) {
      problems.push("the summary's route inventory differs from the trusted inventory of the shipped route tables");
    }
  } catch (error) {
    problems.push(`the summary's route inventory is malformed: ${messageOf(error)}`);
  }
  return problems;
}

function sameRequirements(a: RouteOutcome["requires"] | undefined, b: RouteEntry["requires"]): boolean {
  try {
    return !!a && a.paid === b.paid &&
      canonicalPrerequisites(a.routeItems).join() === canonicalPrerequisites(b.routeItems).join();
  } catch {
    return false;
  }
}

/** The problem of one summary row against its shipped row and the trusted inputs (undefined: it verifies). */
function routeProblem(
  driver: Phase1DriverId,
  entry: RouteEntry,
  route: RouteOutcome,
  trusted: Gate2TrustedInputs,
  seen: { readonly probeIds: Set<string>; readonly launches: Set<string> },
): string | undefined {
  try {
    if (route.driver !== driver || route.route !== entry.route) return "the row is not the shipped route it is listed as";
    if (route.primary !== entry.primary) return "the row's primary flag differs from the shipped route table";
    if (!sameRequirements(route.requires, entry.requires)) return "the row's requirements differ from the shipped route table";
    for (const field of ["driver", "harness", "mode", "adapterVersion"] as const) {
      if (route.subject?.[field] !== entry.subject[field]) return `the row's subject ${field} differs from the shipped route table`;
    }
    if (route.subject.hostOS !== trusted.runner.hostOS || route.subject.policy !== trusted.runner.policy) {
      return "the row's subject host OS or policy differs from the runner tuple";
    }
    const key = pinKeyOf(driver, entry.route);
    if (!key) return "the row has no pin slot";
    const model = trusted.runner.pins.models[key] ?? UNPINNED;
    const version = trusted.runner.pins.harnesses[key] ?? UNPINNED;
    if (route.subject.model !== model || route.subject.harnessVersion !== version) return "the row's subject model or harness version differs from the pins";
    if (route.revision !== trusted.revision) return "the row links a report of another revision";
    if (seen.probeIds.has(route.probeId)) return `the probe report ${route.probeId} is linked twice`;
    seen.probeIds.add(route.probeId);
    if (route.reportPath !== reportPathOf(driver, entry.route)) return "the row's report path is not its evidence-layout path";
    if (route.record !== undefined && route.recordPath !== recordPathOf(driver, entry.route)) return "the row's record path is not its evidence-layout path";
    const prerequisites = route.prerequisites;
    if (prerequisites !== undefined && !isCanonicalPrerequisiteList(prerequisites)) return "the row's prerequisites are not canonical vocabulary ids";
    if (route.outcome !== "unavailable" && prerequisites?.some((item) => !trusted.snapshot.detection.some((d) => d.id === item && !d.present))) {
      return "the row names a prerequisite detection did not find missing";
    }
    // THE route-evidence verification (@afw/schemas): body, link, digest, subject,
    // outcome, the exact unavailable reason, the record pair, and for an exercised route
    // the observed boundary, the production bootstrap and the launcher-checked launch.
    const probe: ProbeReport = verifyRouteEvidence(route, trusted.revision, route.report, route.record, trusted.issuanceOf);
    if (route.record !== undefined && canonicalJson(route.record) !== canonicalJson(deriveCapabilityRecord(probe))) {
      return "the capability record is not the mechanical derivation of its probe report";
    }
    if (probe.outcome === "exercised") {
      // An exercised route needs an observation for EVERY instrumented dimension (a route
      // with only the boundary and the bootstrap is a missing implementation, never a pass).
      const unobserved = unobservedDimensionsError(probe.dimensions, routeBindingOf(probe.receipts, probe.launch!));
      if (unobserved) return unobserved;
      const subjectProblem = exercisedSubjectError(probe.subject, driver, entry.route, trusted.runner.pins, trusted.runner.policy);
      if (subjectProblem) return subjectProblem;
      const launch = probe.launch!;
      for (const token of [launch.attemptChallenge, ...launch.workers.map((w) => w.issuanceDigest)]) {
        if (seen.launches.has(token)) return "the exercised route reuses another route's launch challenge or issuance (copied controls)";
        seen.launches.add(token);
      }
    }
    return undefined;
  } catch (error) {
    return messageOf(error);
  }
}

/**
 * Evaluate a GATE-2 summary against the trusted inputs: every leg re-derived (see the
 * module comment). The result carries the derived legs; `gate2ResultOf` aggregates them.
 */
export function evaluateGate2(summary: Gate2Summary, trusted: Gate2TrustedInputs): Gate2Evaluation {
  const summaryProblems = summaryProblemsOf(summary, trusted);
  const inconsistent = summaryProblems.length > 0 ? `the GATE-2 summary is inconsistent: ${summaryProblems.join("; ")}` : undefined;
  const legs: Phase1Leg[] = [];
  const verdicts: Gate2RouteVerdict[] = [];
  const seen = { probeIds: new Set<string>(), launches: new Set<string>() };
  const verifiedReports: ProbeReport[] = [];

  for (const driver of PHASE1_DRIVER_IDS) {
    const name = launchPathLeg(driver);
    const leg = trusted.launchPaths[driver];
    const listed = summary?.drivers?.[driver];
    if (!leg || leg.name !== name || leg.kind !== "deliverable") legs.push(fail(name, "deliverable", "no launch-path deliverable result for the driver"));
    else if (listed && listed.delivered !== (leg.outcome === "pass")) legs.push(fail(name, "deliverable", "the driver's delivered flag disagrees with its launch-path leg"));
    else legs.push(leg);
  }

  legs.push(inconsistent ? fail(RUNNER_PROVISIONING_LEG, "real", inconsistent) : runnerProvisioningLegOf(trusted.snapshot) as Phase1Leg);

  for (const driver of PHASE1_DRIVER_IDS) {
    const entries = trusted.inventory.drivers[driver] ?? [];
    const listed = summary?.drivers?.[driver];
    const rows = Array.isArray(listed?.routes) ? listed.routes : [];
    for (const [index, entry] of entries.entries()) {
      const name = probeLeg(driver, entry.route);
      const route = rows.find((r) => r?.route === entry.route);
      if (!listed || listed.driver !== driver) {
        legs.push(fail(name, "real", `the driver ${driver} is missing from the GATE-2 summary`));
        verdicts.push({ driver, route: entry.route, evidenceOk: false, problem: "missing driver" });
        continue;
      }
      if (!route) {
        legs.push(fail(name, "real", "the shipped route has no probe report in the GATE-2 summary"));
        verdicts.push({ driver, route: entry.route, evidenceOk: false, problem: "missing route" });
        continue;
      }
      const order = rows.indexOf(route) === index ? undefined : "the row is out of shipped-table order";
      const problem = order ?? routeProblem(driver, entry, route, trusted, seen);
      const evidenceOk = problem === undefined && inconsistent === undefined;
      verdicts.push({ driver, route: entry.route, evidenceOk, ...(problem ? { problem } : {}) });
      if (evidenceOk && route.outcome !== "failed") verifiedReports.push(route.report);
      let leg: Phase1Leg;
      try {
        // THE probe-leg rule, with the route's evidence result.
        leg = probeLegOf(route, trusted.snapshot, evidenceOk) as Phase1Leg;
      } catch (error) {
        leg = fail(name, "real", messageOf(error));
      }
      if (!evidenceOk) leg = fail(name, "real", inconsistent ?? `the ${route.outcome} route's evidence did not verify: ${problem}`);
      legs.push(leg);
    }
    for (const row of rows) {
      if (!entries.some((entry) => entry.route === row?.route)) {
        const label = typeof row?.route === "string" && /^[a-z0-9][a-z0-9._-]*$/.test(row.route) ? row.route : "unlisted";
        legs.push(fail(probeLeg(driver, label), "real", "the GATE-2 summary lists a route the shipped route table does not"));
      }
    }
  }

  let registryProblem: string | undefined;
  try {
    // The registry rows must be exactly the tools of the VERIFIED exercised reports.
    verifyHarnessToolsEvidence(summary.registry, verifiedReports, trusted.issuanceOf);
    if (summary.registryPath !== "registry.json") registryProblem = "the registry path is not its evidence-layout path";
  } catch (error) {
    registryProblem = messageOf(error);
  }
  if (inconsistent) registryProblem = inconsistent;
  legs.push(registryProblem ? fail(REGISTRY_LEG, "real", `the harness-tools registry does not verify: ${registryProblem}`)
    : { name: REGISTRY_LEG, kind: "real", outcome: "pass" });

  return { legs, routes: verdicts, summaryProblems, ...(registryProblem ? { registryProblem } : {}) };
}

/** The route context a probe leg name maps to (for `aggregatePhase1` applicability). */
export function probeRouteOf(inventory: RouteInventory): (legName: string) => { driver: string; route: string; subjectHarness: string } | undefined {
  const byLeg = new Map<string, { driver: string; route: string; subjectHarness: string }>();
  for (const driver of PHASE1_DRIVER_IDS) {
    for (const entry of inventory.drivers[driver] ?? []) {
      byLeg.set(probeLeg(driver, entry.route), { driver, route: entry.route, subjectHarness: entry.subject.harness });
    }
  }
  return (legName) => byLeg.get(legName);
}

/**
 * The GATE-2 result: the evaluator's legs plus the injected legs (the Round-C inventory
 * leg), aggregated by `aggregatePhase1` with the bound snapshot (fail > unsupported >
 * pass; a missing required leg fails).
 */
export function gate2ResultOf(evaluation: Gate2Evaluation, trusted: Pick<Gate2TrustedInputs, "snapshot" | "inventory">,
  extra: readonly Phase1Leg[] = []): Phase1GateResult {
  return aggregatePhase1("GATE-2", [...evaluation.legs, ...extra], trusted.snapshot.declaration, {
    snapshot: trusted.snapshot, routeOf: probeRouteOf(trusted.inventory),
  });
}

/** The exit a standalone GATE-2 run reports: pass 0, unsupported 3, fail 1. */
export function gate2Exit(result: Pick<Phase1GateResult, "outcome">): 0 | 1 | 3 {
  return result.outcome === "pass" ? 0 : result.outcome === "unsupported" ? 3 : 1;
}
