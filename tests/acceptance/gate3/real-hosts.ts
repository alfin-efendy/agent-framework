// The REAL hosts of the GATE-3 writer sequence and cross-model mechanism (designated
// Windows runner only). They compose the production daemon through the injected
// `Phase1DaemonFactory` (Round C wires the real launcher and the production drivers)
// with the trusted operator options this module supplies: a scratch scene repository
// (never the project repository), the hermetic git runner, the writer project policy,
// the production pinned-checker runner over the fixture checkers and the cutting
// trusted commit-service factory — with NO fence override, so a writer is captured only
// on the launcher's own fence witness. The selected routes come from the verified
// GATE-2 summary (plan.ts). Records are `source: "production"`.

import { existsSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { createModelFamilyResolver } from "../../../packages/workflow/src/routing/index.ts";
import { productionRouteResolver } from "../../../packages/workflow/src/daemon.ts";
import type { WorkflowDaemonOptions } from "@afw/workflow";
import { gateEvidenceDir, pinKeyOf, readLauncherIssuance, type Phase1Context, type RouteOutcome } from "../lib/phase1.ts";
import { HermeticGitRunner } from "../lib/git.ts";
import { gate3CommitServiceFactory } from "./cutting.ts";
import { PRODUCER_LABEL, REVIEWER_LABEL, type CrossModelHost, type CrossModelVariant } from "./cross-model.ts";
import { gate3CheckerRunner } from "./fixtures/scoped.ts";
import type { CrossModelPair } from "./plan.ts";
import { productionRace, type ProductionRaceChildren } from "./race.ts";
import { createScene, readJournal, sceneCli, WRITER_GRANT, type ComposedScene, type SceneSpec } from "./scene.ts";
import type { CutPlan } from "./cutting.ts";
import type { SequenceHost, WriterRoute } from "./sequence.ts";

/** Where the real scenes live: `<work root>/suites/gate-3/<revision>/scenes` (the composition admits GATE-3 daemons only there). */
function scenesRoot(ctx: Phase1Context): string {
  return path.join(ctx.workRoot, ...gateEvidenceDir("gate-3", ctx.revision).split("/"), "scenes");
}

/** Dispatch rows of every run of a scene whose prompt matches (the run journals). */
function journalDispatches(scene: SceneSpec, match: (row: Record<string, unknown>) => boolean): number {
  const runs = path.join(scene.workRoot, "runs");
  if (!existsSync(runs)) return 0;
  return readdirSync(runs).reduce((sum, runId) =>
    sum + readJournal(path.join(runs, runId, "journal.jsonl")).filter((row) => row.kind === "dispatch" && match(row as Record<string, unknown>)).length, 0);
}

/**
 * The launcher's durable issuance digests for one operation: every issuance record under
 * the launcher's work root whose assignment names this run, operation and run-registry
 * incarnation (re-read and digest-checked through `readLauncherIssuance`).
 */
export function issuancesFor(launcherWorkRoot: string, assignment: { readonly runId: string; readonly opId: string; readonly runIncarnation?: string }): string[] {
  const dir = path.join(launcherWorkRoot, "worker-leases", "issuances");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => /^[a-f0-9]{64}.json$/.test(name)).map((name) => `sha-256:${name.slice(0, 64)}`).filter((digest) => {
    const issued = readLauncherIssuance(digest, launcherWorkRoot);
    return issued !== undefined && issued.assignment.runId === assignment.runId && issued.assignment.opId === assignment.opId &&
      issued.assignment.runIncarnation === assignment.runIncarnation;
  }).sort();
}

/** The exact verified route of a selected GATE-2 row: driver, route-table name and mode. */
export function selectedRoute(route: RouteOutcome): { readonly driver: string; readonly route: string; readonly mode: string } {
  return { driver: route.driver, route: route.route, mode: route.subject.mode };
}

/**
 * The trusted route resolver that launches each selected driver on EXACTLY its verified
 * route: the launch mode and table key of the selected GATE-2 row. A driver instance that
 * opens another mode is refused by the launcher's own `open` check (never silently run on
 * its primary route).
 */
export function exactRouteResolver(selected: readonly RouteOutcome[]): NonNullable<WorkflowDaemonOptions["routeResolver"]> {
  const base = productionRouteResolver();
  return (driver, request) => {
    const resolved = base(driver, request);
    const pick = selected.find((route) => route.driver === driver.id);
    if (!pick || !resolved || !("executable" in resolved)) return resolved;
    return { ...resolved, route: pick.subject.mode, tableRoute: pick.route };
  };
}

/**
 * The trusted route resolver that launches each driver on EXACTLY its selected writer route
 * (driver, route-table name, launch mode): the form a race child receives in its request.
 */
export function exactWriterRouteResolver(routes: readonly WriterRoute[]): NonNullable<WorkflowDaemonOptions["routeResolver"]> {
  const base = productionRouteResolver();
  return (driver, request) => {
    const resolved = base(driver, request);
    const pick = routes.find((route) => route.driver === driver.id);
    if (!pick || !resolved || !("executable" in resolved)) return resolved;
    return { ...resolved, route: pick.mode, tableRoute: pick.route };
  };
}

/**
 * Compose the PRODUCTION daemon over a writer scene through the context's daemon factory
 * (the provisioned launcher, the production drivers, the launcher's own fence) with the
 * trusted writer options: the scratch scene repository, the hermetic git runner, the writer
 * policy, the pinned-checker runner and the cutting commit-service factory on exactly the
 * selected routes. The cut is applied as given: an in-process sequence passes a `fault` cut,
 * a production race child the process `exit` cut. A production race child's entry calls
 * this inside `runRaceChild` with its own composition's context.
 */
export async function composeProductionWriterScene(ctx: Phase1Context, routes: readonly WriterRoute[], scene: SceneSpec,
  options: { readonly cut?: CutPlan } = {}): Promise<ComposedScene> {
  const checker = gate3CheckerRunner();
  const gitRunner = new HermeticGitRunner(path.join(scene.dir, "runner-git"));
  const { daemon } = await ctx.daemonFactory({
    gate: "GATE-3", scope: `writers-${scene.label}`,
    options: {
      workRoot: scene.workRoot, repoDir: scene.repo, gitRunner, projectPolicy: WRITER_GRANT, checkerRunner: checker,
      routeResolver: exactWriterRouteResolver(routes),
      commitServiceFactory: gate3CommitServiceFactory({ checker, ...(options.cut ? { cut: options.cut } : {}) }),
    },
  });
  return { scene, daemon, cli: (caps) => sceneCli(scene, daemon, gitRunner, caps), close: () => daemon.close() };
}

/**
 * The production sequence host over the selected writer pair. Its race runs ONLY over
 * production race children (`productionRace` refuses a rehearsal or forged child); without
 * them the race is recorded empty and the race leg fails while the other writer legs stand
 * on their own evidence.
 */
export function realSequenceHost(ctx: Phase1Context, pair: readonly [RouteOutcome, RouteOutcome], children?: ProductionRaceChildren): SequenceHost {
  const harness = (r: RouteOutcome) => pinKeyOf(r.driver, r.route) ?? r.subject.harness;
  const routes: readonly [WriterRoute, WriterRoute] = [{ ...selectedRoute(pair[0]), harness: harness(pair[0]) }, { ...selectedRoute(pair[1]), harness: harness(pair[1]) }];
  const race = children ? productionRace(children) : undefined;
  return {
    source: "production",
    revision: ctx.revision,
    routes,
    newScene: (label) => createScene(scenesRoot(ctx), label),
    // The in-process cut is the journal's interrupted path (a real process cut is the race children's).
    compose: (scene, options = {}) => composeProductionWriterScene(ctx, routes, scene,
      options.cut ? { cut: { ...options.cut, action: "fault" as const } } : {}),
    dispatches: (scene, writer) => journalDispatches(scene, (row) => row["prompt"] === writer.prompt),
    issuances: (_scene, assignment) => issuancesFor(ctx.workRoot, assignment),
    ...(race ? { race } : {}),
  };
}

/**
 * The production cross-model host over the selected different-family pair. Each
 * variant is its own TRUSTED routing configuration (the `producer`/`reviewer` profiles
 * name the selected routes' harnesses, whose pinned models the runner pins fix); the
 * model families of the pinned models come from the injected trusted resolver.
 */
export function realCrossModelHost(ctx: Phase1Context, pair: CrossModelPair): CrossModelHost {
  const harnessOf = (r: RouteOutcome) => pinKeyOf(r.driver, r.route) ?? r.subject.harness;
  const models = Object.fromEntries([[pair.producer.subject.model, pair.producerFamily], [pair.reviewer.subject.model, pair.reviewerFamily]]);
  const scenes: SceneSpec[] = [];
  const plans: Record<CrossModelVariant, { producer: RouteOutcome; reviewer: RouteOutcome }> = {
    pair: { producer: pair.producer, reviewer: pair.reviewer },
    "same-family": { producer: pair.producer, reviewer: pair.producer },
    substituted: { producer: pair.producer, reviewer: pair.reviewer },
  };
  return {
    source: "production", revision: ctx.revision, repoRoot: ctx.repoRoot, substitution: false,
    dispatches: (driver) => scenes.reduce((sum, scene) => sum + journalDispatches(scene, (row) => row["driver"] === driver), 0),
    async compose(which) {
      const plan = plans[which];
      const scene = createScene(scenesRoot(ctx), `cross-model-${which}`);
      scenes.push(scene);
      const resolver = createModelFamilyResolver({
        models: models as never,
        pinnedModels: ctx.pins.models,
        profiles: { [PRODUCER_LABEL]: { harness: harnessOf(plan.producer) }, [REVIEWER_LABEL]: { harness: harnessOf(plan.reviewer) } },
      });
      const { daemon } = await ctx.daemonFactory({
        gate: "GATE-3", scope: scene.label,
        options: { workRoot: scene.workRoot, repoDir: scene.repo, gitRunner: new HermeticGitRunner(path.join(scene.dir, "runner-git")),
          projectPolicy: WRITER_GRANT, modelFamilies: resolver, routeResolver: exactRouteResolver([plan.producer, plan.reviewer]) },
      });
      return { daemon, resolver, workRoot: scene.workRoot, producerDriver: plan.producer.driver, reviewerDriver: plan.reviewer.driver,
        producerRoute: selectedRoute(plan.producer), reviewerRoute: selectedRoute(plan.reviewer),
        issuances: (assignment: { readonly runId: string; readonly opId: string; readonly runIncarnation?: string }) => issuancesFor(ctx.workRoot, assignment),
        close: () => daemon.close() };
    },
  };
}
