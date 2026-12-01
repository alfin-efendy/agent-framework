// The GATE-2 `<driver>-launch-path` deliverable legs (plan phase-1-wave-6-7 sections 2.1
// and 4 W6-PROBE deliverable 7; spec 3.2, 7.2 and section 14).
//
// A `deliverable` leg proves that code exists and works offline; it is pass or fail
// only, never `unsupported`. A driver's launch path is delivered when ALL of these hold:
//   - the probe-scoped production daemon (`Phase1Context.daemonFactory`) registers it;
//   - the shipped route table lists its routes (the trusted inventory);
//   - the shipped production driver is an `os-process` launch whose adapter version is
//     the one every row of its shipped table records (so a probe subject binds the very
//     driver instance the daemon dispatches);
//   - the trusted production route resolver resolves its selected route to a shipped
//     mode with a content-digest executable revision, or names ONLY provisioning-
//     vocabulary prerequisites (an absent harness or peer) — never "no route".
// Nothing here launches a harness or spends anything.

import {
  isProvisioningItemId,
  isRealDigest,
  launchPathLeg,
  PHASE1_DRIVER_IDS,
  type Phase1DriverId,
  type RouteInventory,
} from "@afw/schemas";
import type { AgentDriver, DispatchRequest, OsBoundaryLauncher } from "@afw/workflow";
// needs-W67-INT: barrel export of `buildProductionDrivers` and `productionRouteResolver`.
import { buildProductionDrivers, productionRouteResolver } from "../../../packages/workflow/src/daemon.ts";
import type { ConfinedWorkerLauncher } from "../../../packages/workflow/src/supervisor/confined-dispatch.ts";
import type { Phase1Context, Phase1Leg } from "../lib/phase1.ts";
import type { HarnessHost } from "./detect.ts";
import { redactPaths } from "./paths.ts";

/** The trusted route resolver shape (the production resolver's). */
export type RouteResolver = ConfinedWorkerLauncher["route"];

/** The trusted, optional launch-path inputs (production defaults; never a client input). */
export interface LaunchPathOptions {
  /** Build the production drivers over the context's launcher (default: the shipped `buildProductionDrivers`). */
  readonly drivers?: (launcher: OsBoundaryLauncher) => Readonly<Record<string, AgentDriver>>;
  /** Build the trusted route resolver over PATH resolution (default: the shipped `productionRouteResolver`). */
  readonly resolver?: (which: (name: string) => string | null) => RouteResolver;
}

const PROBE_DISPATCH = Object.freeze({ runId: "gate-2-launch-path", opId: "gate-2-launch-path", attemptId: "gate-2-launch-path",
  stepId: "gate-2-launch-path" }) as unknown as DispatchRequest;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function deliverableLeg(driver: Phase1DriverId, problems: readonly string[]): Phase1Leg {
  const name = launchPathLeg(driver);
  return problems.length === 0
    ? { name, kind: "deliverable", outcome: "pass" }
    : { name, kind: "deliverable", outcome: "fail", reason: `the ${driver} launch path is not delivered: ${problems.join("; ")}` };
}

/** The problems of one driver's launch path (empty: delivered). */
export function launchPathProblems(input: {
  readonly driver: Phase1DriverId;
  readonly registered: readonly string[];
  readonly inventory: RouteInventory | undefined;
  readonly instance: AgentDriver | undefined;
  readonly resolver: RouteResolver;
}): string[] {
  const { driver, instance } = input;
  const problems: string[] = [];
  if (!input.registered.includes(driver)) problems.push("the probe-scoped production daemon does not register it");
  const entries = input.inventory?.drivers[driver] ?? [];
  if (entries.length === 0) problems.push("the shipped route table lists no route for it");
  if (!instance) {
    problems.push("the shipped production driver set does not construct it");
    return problems;
  }
  if (instance.id !== driver) problems.push(`the shipped driver registered under ${driver} reports the id ${instance.id}`);
  if (instance.launch !== "os-process") problems.push("it is not an os-process launch through the OS boundary launcher");
  if (entries.some((entry) => entry.subject.adapterVersion !== instance.version)) {
    problems.push(`its adapter version ${instance.version} differs from the version its shipped route table records`);
  }
  let resolution: ReturnType<RouteResolver>;
  try {
    resolution = input.resolver(instance, PROBE_DISPATCH);
  } catch (error) {
    problems.push(`its trusted route resolution threw: ${messageOf(error)}`);
    return problems;
  }
  if (resolution === undefined) {
    problems.push("no trusted route resolution exists for it");
  } else if ("unavailable" in resolution) {
    if (resolution.unavailable.length === 0 || !resolution.unavailable.every(isProvisioningItemId)) {
      problems.push("its route resolution is withheld on prerequisites outside the provisioning vocabulary");
    }
  } else {
    if (!entries.some((entry) => entry.subject.mode === resolution.route)) problems.push(`its resolved route ${resolution.route} is not one of its shipped modes`);
    if (!resolution.executable.trim() || !isRealDigest(resolution.executableRevision)) {
      problems.push("its resolved executable carries no content-digest revision");
    }
  }
  return problems;
}

/**
 * Build the eight launch-path deliverable legs. A daemon that cannot be composed, or a
 * driver set that cannot be built, fails every leg (never withholds one).
 */
export async function launchPathLegs(
  ctx: Phase1Context,
  inventory: RouteInventory | undefined,
  host: HarnessHost,
  options: LaunchPathOptions = {},
): Promise<Readonly<Record<Phase1DriverId, Phase1Leg>>> {
  const all = (problem: string) => Object.fromEntries(PHASE1_DRIVER_IDS.map((d) => [d, deliverableLeg(d, [problem])])) as Record<Phase1DriverId, Phase1Leg>;
  let registered: readonly string[];
  try {
    const composed = await ctx.daemonFactory({ gate: "GATE-2", scope: "launch-path" });
    try {
      registered = [...composed.daemon.driverIds];
    } finally {
      await composed.daemon.close().catch(() => undefined);
    }
  } catch (error) {
    return all(redactPaths(`the probe-scoped production daemon could not be composed: ${messageOf(error)}`, ctx));
  }
  let drivers: Readonly<Record<string, AgentDriver>>;
  let resolver: RouteResolver;
  try {
    drivers = (options.drivers ?? ((launcher) => buildProductionDrivers({ launcher })))(ctx.launcherFactory());
    resolver = (options.resolver ?? ((which) => productionRouteResolver(which)))((name) => host.which(name));
  } catch (error) {
    return all(redactPaths(`the shipped production drivers could not be built: ${messageOf(error)}`, ctx));
  }
  const legs = {} as Record<Phase1DriverId, Phase1Leg>;
  for (const driver of PHASE1_DRIVER_IDS) {
    const problems = launchPathProblems({ driver, registered, inventory, instance: Object.hasOwn(drivers, driver) ? drivers[driver] : undefined, resolver });
    legs[driver] = deliverableLeg(driver, problems.map((p) => redactPaths(p, ctx)));
  }
  return legs;
}
