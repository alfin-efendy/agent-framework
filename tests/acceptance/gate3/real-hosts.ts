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
import { gateEvidenceDir, pinKeyOf, type Phase1Context, type RouteOutcome } from "../lib/phase1.ts";
import { HermeticGitRunner } from "../lib/git.ts";
import { gate3CommitServiceFactory } from "./cutting.ts";
import { PRODUCER_LABEL, REVIEWER_LABEL, type CrossModelHost, type CrossModelVariant } from "./cross-model.ts";
import { gate3CheckerRunner } from "./fixtures/scoped.ts";
import type { CrossModelPair } from "./plan.ts";
import { createScene, readJournal, sceneCli, WRITER_GRANT, type SceneSpec } from "./rehearsal/scene.ts";
import type { SequenceHost } from "./sequence.ts";

/** Where the real scenes live: `<work root>/suites/gate-3/<revision>/scenes`. */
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

/** The production sequence host over the selected writer pair. */
export function realSequenceHost(ctx: Phase1Context, pair: readonly [RouteOutcome, RouteOutcome], race?: SequenceHost["race"]): SequenceHost {
  const harness = (r: RouteOutcome) => pinKeyOf(r.driver, r.route) ?? r.subject.harness;
  return {
    source: "production",
    revision: ctx.revision,
    routes: [{ driver: pair[0].driver, harness: harness(pair[0]) }, { driver: pair[1].driver, harness: harness(pair[1]) }],
    newScene: (label) => createScene(scenesRoot(ctx), label),
    async compose(scene, options = {}) {
      const checker = gate3CheckerRunner();
      const gitRunner = new HermeticGitRunner(path.join(scene.dir, "runner-git"));
      const { daemon } = await ctx.daemonFactory({
        gate: "GATE-3", scope: `writers-${scene.label}`,
        options: {
          workRoot: scene.workRoot, repoDir: scene.repo, gitRunner, projectPolicy: WRITER_GRANT, checkerRunner: checker,
          // The in-process cut is the journal's interrupted path (a real process cut is the race runner's).
          commitServiceFactory: gate3CommitServiceFactory({ checker, ...(options.cut ? { cut: { ...options.cut, action: "fault" as const } } : {}) }),
        },
      });
      return { scene, daemon, cli: (caps) => sceneCli(scene, daemon, gitRunner, caps), close: () => daemon.close() };
    },
    dispatches: (scene, writer) => journalDispatches(scene, (row) => row["prompt"] === writer.prompt),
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
          projectPolicy: WRITER_GRANT, modelFamilies: resolver },
      });
      return { daemon, resolver, workRoot: scene.workRoot, producerDriver: plan.producer.driver, reviewerDriver: plan.reviewer.driver,
        close: () => daemon.close() };
    },
  };
}
