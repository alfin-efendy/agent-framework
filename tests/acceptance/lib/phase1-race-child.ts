// One supervisor PROCESS of the production interruption race (spec 7.3 F41, cross-process;
// plan phase-1-wave-6-7 section 6 `interrupt-race-resumers`).
//
// The GATE-3 composition mints this module as its production race child
// (`productionRaceChildren({ entry })`): the race driver spawns it for the origin and for
// each of the two resumers. Each process composes its OWN Phase-1 production wiring over the
// same clean revision (handed over in `AFW_PHASE1_REVISION`, never in argv) — its own real
// Windows boundary and launcher, the production drivers, the launcher's own fence — and runs
// the shared race-child protocol (`runRaceChild`) with the production writer scene on the
// request's exact verified route. The verified GATE-2 route evidence of the revision is
// bound from the run's own summary — re-read from disk and accepted only when its digest is
// the one the parent minted and bound in this gate invocation (round 32; decision D17 item 10),
// then each route re-verified against the launcher's durable issuance before it counts;
// without it an evidence-bound route is refused before dispatch.
//
// It refuses to run for any revision other than the clean HEAD of this checkout.

import { readRaceChildRequest, runRaceChild } from "../gate3/race.ts";
import { composeProductionWriterScene } from "../gate3/real-hosts.ts";
import { readGate2Summary } from "../gate2/evidence.ts";
import { readGitSourceState, sourceProblem } from "../../gate/lib/run-gate-phase1.ts";
import { resolvedRepoRoot, resolvedWorkRoot } from "./env.ts";
import { PHASE1_RACE_GATE2_DIGEST_ENV, PHASE1_RACE_REVISION_ENV, createPhase1Composition } from "./phase1-wiring.ts";

const revision = process.env[PHASE1_RACE_REVISION_ENV]?.trim() ?? "";
const repoRoot = resolvedRepoRoot();
const state = readGitSourceState(repoRoot);
const problem = sourceProblem(state) ?? (state.head !== revision ? `the race child was asked for revision ${revision || "(none)"}, not HEAD` : undefined);
if (problem) {
  process.stderr.write(`phase1 race child: ${problem}\n`);
  process.exit(2);
}
// The composition binds the clean HEAD itself (just checked to be the requested revision).
const composition = createPhase1Composition({ repoRoot, workRoot: resolvedWorkRoot() });
if (composition.revision !== revision) {
  process.stderr.write(`phase1 race child: HEAD moved to ${composition.revision} before the composition\n`);
  process.exit(2);
}
try {
  // The summary on disk counts only when its digest is the one the parent minted, verified and bound in this gate
  // invocation (handed over in `AFW_PHASE1_GATE2_SUMMARY_DIGEST`, never in argv).
  composition.bindHandedGate2Summary(() => readGate2Summary(composition.workRoot, revision), process.env[PHASE1_RACE_GATE2_DIGEST_ENV]);
} catch (error) {
  // No route evidence is bound (fail closed downstream: an evidence-bound route is refused before dispatch).
  process.stderr.write(`phase1 race child: ${(error as Error).message}\n`);
}
await runRaceChild(await readRaceChildRequest(), (scene, options) =>
  composeProductionWriterScene(composition.context, [options.route], scene, options.cut ? { cut: options.cut } : {}));
