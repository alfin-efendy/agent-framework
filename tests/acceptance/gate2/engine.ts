// The GATE-2 orchestration engine (plan phase-1-wave-6-7 sections 4 W6-PROBE and 5;
// spec sections 12, 14 and 15).
//
// One GATE-2 run at the clean HEAD revision:
//   1. ENUMERATE every row from the drivers' shipped route tables through the injected
//      enumerator (`Phase1Context.routes`; each list through `checkRouteList`). Each
//      primary and each named fallback is its own row, so no route can be skipped
//      silently; an absent or invalid enumerator is a failure, never zero routes.
//   2. DETECT: the harness-side items merged with the injected runner (OS) report and
//      bound with the operator declaration into one snapshot.
//   3. Per route (plan section 5): its required items (trusted per-route requirements
//      ∩ independent detection, `routeMissingItems`) decide it —
//        - any missing and one of them DECLARED → a `failed` report (regression);
//        - any missing, none declared → an `unavailable` report naming them exactly;
//        - none missing → the route runs for real through the probe-scoped production
//          daemon (`exerciseRoute`), yielding a verified `exercised` report or a
//          `failed` one.
//   4. DERIVE every record mechanically, assemble the registry from the exercised
//      reports, build the eight launch-path deliverables, the `Gate2Summary`, and write
//      the evidence under `<AFW_WORK_ROOT>/suites/gate-2/<revision>/`.
// The legs are NOT decided here: the evaluator (`evaluateGate2`) re-derives every leg
// from the summary and the trusted inputs through the shared rules.

import { randomBytes } from "node:crypto";
import {
  declaredRegressions,
  launchChallengeOf,
  routeInventoryOf,
  routeMissingItems,
  PHASE1_DRIVER_IDS,
  type Phase1DriverId,
  type ProvisioningItemId,
  type Phase1RunnerTuple,
  type ProvisioningSnapshot,
  type RouteInventory,
} from "@afw/schemas";
import { readLauncherIssuance } from "@afw/workflow";
import { phase1ProbePolicy, type DriverSummary, type Gate2Summary, type Phase1Context, type Phase1Leg, type RouteOutcome } from "../lib/phase1.ts";
import {
  assembleRegistry,
  deriveCapabilityRecord,
  engineBinding,
  engineFailure,
  failedReport,
  gate2Subject,
  probeIdOf,
  unavailableReport,
} from "./assemble.ts";
import { defaultHarnessHost, detectHarnessProvisioning, gate2Provisioning, Gate2InputError, type HarnessHost } from "./detect.ts";
import { gate2EvidenceRoot, recordPathOf, REGISTRY_PATH, reportPathOf, writeGate2Evidence, type RouteDiagnostics } from "./evidence.ts";
import { launchPathLegs, type LaunchPathOptions } from "./launch-path.ts";
import { exerciseRoute, GATE2_PROBE_CONTROLS, type Gate2SessionOptions } from "./session.ts";

/** The trusted engine inputs the composition root supplies (never a client). */
export interface Gate2EngineOptions extends Gate2SessionOptions {
  /**
   * The trusted runner tuple (`TrustedGateInputs.runnerTuple(revision)`). The probe policy
   * every subject carries is `Phase1Context.policy`; it must equal this tuple's policy, or
   * the run is refused structurally before any probe (`phase1ProbePolicy`).
   */
  readonly runner: Pick<Phase1RunnerTuple, "policy">;
  /** The harness-side detection host (default: the runner's PATH and version answers; no credential source). */
  readonly harnessHost?: HarnessHost;
  /** The launch-path deliverable inputs (default: the shipped driver set and route resolver). */
  readonly launchPath?: LaunchPathOptions;
}

/** What one engine run produced: the summary plus the inputs the evaluator re-derives the legs from. */
export interface Gate2EngineRun {
  readonly summary: Gate2Summary;
  /** The bound provisioning snapshot (declaration + independent detection). */
  readonly snapshot: ProvisioningSnapshot;
  /** The trusted route inventory the rows were enumerated from. */
  readonly inventory: RouteInventory;
  /** The eight launch-path deliverable legs. */
  readonly launchPaths: Readonly<Record<Phase1DriverId, Phase1Leg>>;
  /** The probe policy label the subjects carry. */
  readonly policy: string;
  /** The printable evidence root (`<AFW_WORK_ROOT>/suites/gate-2/<revision>`). */
  readonly printableEvidenceRoot: string;
}

/** Enumerate the trusted inventory (throws `Gate2InputError`: an absent or invalid enumerator fails every route). */
export function enumerateGate2Routes(ctx: Pick<Phase1Context, "routes" | "revision">): RouteInventory {
  if (!ctx.routes) throw new Gate2InputError("the route enumerator is absent: every GATE-2 route fails (it is never treated as zero routes)");
  try {
    return routeInventoryOf(ctx.routes, ctx.revision);
  } catch (error) {
    throw new Gate2InputError(`the shipped route tables do not enumerate: ${(error as Error).message}`);
  }
}

/** The probe policy of a run: the context's trusted label, refused structurally when it disagrees with the runner tuple. */
export function gate2ProbePolicy(ctx: Pick<Phase1Context, "policy">, runner: Pick<Phase1RunnerTuple, "policy"> | undefined): string {
  if (!runner) throw new Gate2InputError("the trusted runner tuple is required to bind the probe policy label");
  try {
    return phase1ProbePolicy(ctx, runner);
  } catch (error) {
    throw new Gate2InputError(`the probe policy label is refused: ${(error as Error).message}`);
  }
}

/** Run the GATE-2 engine once and write its evidence. */
export async function runGate2Engine(ctx: Phase1Context, options: Gate2EngineOptions): Promise<Gate2EngineRun> {
  const evidenceRoot = gate2EvidenceRoot(ctx.revision);
  const policy = gate2ProbePolicy(ctx, options?.runner);
  const inventory = enumerateGate2Routes(ctx);
  const host = options.harnessHost ?? defaultHarnessHost();
  const { report: provisioning, snapshot } = gate2Provisioning(ctx.provisioning,
    detectHarnessProvisioning(host, ctx.pins, ctx.liveSpend), ctx.declaration);
  const issuanceOf = (digest: string) => readLauncherIssuance(digest, ctx.workRoot);
  const launchPaths = await launchPathLegs(ctx, inventory, host, options.launchPath);
  const diagnostics: RouteDiagnostics[] = [];
  const drivers = {} as Record<Phase1DriverId, DriverSummary>;
  for (const driver of PHASE1_DRIVER_IDS) {
    const routes: RouteOutcome[] = [];
    for (const entry of inventory.drivers[driver]) {
      const subject = gate2Subject(driver, entry, ctx.pins, ctx.hostOS, policy);
      const probeId = probeIdOf(driver, entry.route);
      const missing: ProvisioningItemId[] = routeMissingItems({ route: entry.route, subject, requires: entry.requires }, snapshot);
      let report;
      let prerequisites: readonly ProvisioningItemId[] | undefined;
      if (missing.length > 0) {
        prerequisites = missing;
        const regressions = declaredRegressions(missing, snapshot.declaration);
        if (regressions.length > 0) {
          // Plan section 5 step 1: a missing DECLARED item is a regression: a failed report.
          const challenge = launchChallengeOf(ctx.revision, subject, randomBytes(16).toString("hex"));
          const binding = engineBinding({ probeId, revision: ctx.revision, subject, challenge, controls: GATE2_PROBE_CONTROLS });
          const reason = `declared item(s) missing (regression): ${regressions.join(", ")}`;
          report = failedReport(probeId, ctx.revision, subject,
            engineFailure(binding, `${driver}.${entry.route}.prerequisite-detection`, "prerequisite-detection", regressions.join(",")), reason);
          diagnostics.push({ driver, route: entry.route, reason });
        } else {
          report = unavailableReport(probeId, ctx.revision, subject, missing);
        }
      } else {
        const result = await exerciseRoute(ctx, { driver, route: entry.route, subject, probeId }, { issuanceOf, policy }, options);
        report = result.report;
        if (result.prerequisites) prerequisites = result.prerequisites;
        if (result.diagnostics) diagnostics.push({ driver, route: entry.route, ...result.diagnostics });
      }
      const record = deriveCapabilityRecord(report);
      routes.push({
        driver, route: entry.route, primary: entry.primary, subject,
        requires: { paid: entry.requires.paid, routeItems: [...entry.requires.routeItems] },
        probeId, revision: ctx.revision, digest: report.evidenceDigest, outcome: report.outcome,
        ...(prerequisites ? { prerequisites: [...prerequisites] } : {}),
        report,
        ...(record ? { record } : {}),
        reportPath: reportPathOf(driver, entry.route),
        ...(record ? { recordPath: recordPathOf(driver, entry.route) } : {}),
      });
    }
    drivers[driver] = { driver, delivered: launchPaths[driver].outcome === "pass", routes };
  }
  const summary: Gate2Summary = {
    revision: ctx.revision,
    evidenceRoot,
    drivers,
    registry: assembleRegistry(PHASE1_DRIVER_IDS.flatMap((d) => drivers[d].routes.map((r) => r.report))),
    registryPath: REGISTRY_PATH,
    provisioning,
    declaration: snapshot.declaration,
    routeInventory: inventory,
  };
  const printableEvidenceRoot = writeGate2Evidence({ workRoot: ctx.workRoot, repoRoot: ctx.repoRoot, summary, snapshot, diagnostics });
  return { summary, snapshot, inventory, launchPaths, policy, printableEvidenceRoot };
}
