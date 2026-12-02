// The GATE-2 leg providers and the GATE-2 run (plan phase-1-wave-6-7 sections 1.1 item 6,
// 4 W6-PROBE deliverable 7, 5 and 8; spec section 15).
//
// Providers (all of gate GATE-2):
//   - `deliverable` `<driver>-launch-path` ×8;
//   - `real` `runner-provisioning`;
//   - `real` `probe:<driver>/<route>` (one provider yielding one leg per shipped row);
//   - `real` `registry`.
// The required `deliverable` `inventory` leg is produced by the gate runner / Round C and
// is passed to `runGate2` as one more provider; without it the gate FAILS (a missing
// required leg is never silently omitted).
//
// All providers of one set share ONE engine run per context (the evidence is written
// once) and ONE evaluation; every leg comes from the evaluator, never from the engine's
// own classification. A provider whose engine run throws yields a FAILING leg through
// `collectLegs` — never an `unsupported` one, and never zero routes.

import {
  launchPathLeg,
  REGISTRY_LEG,
  RUNNER_PROVISIONING_LEG,
  PHASE1_DRIVER_IDS,
} from "@afw/schemas";
import { readLauncherIssuance } from "@afw/workflow";
import {
  aggregatePhase1,
  collectLegs,
  type Gate2Run,
  type LegProvider,
  type Phase1Context,
  type Phase1GateResult,
  type Phase1Leg,
} from "../lib/phase1.ts";
import { runGate2Engine, type Gate2EngineOptions, type Gate2EngineRun } from "./engine.ts";
import { evaluateGate2, gate2ResultOf, type Gate2Evaluation, type Gate2TrustedInputs } from "./evaluate.ts";

/** One shared GATE-2 run: the engine's output, the trusted inputs and the evaluation. */
export interface Gate2Evaluated {
  readonly run: Gate2EngineRun;
  readonly trusted: Gate2TrustedInputs;
  readonly evaluation: Gate2Evaluation;
}

/** The trusted inputs of a run: the engine's re-enumerated inventory and bound snapshot, the runner tuple, the durable issuance. */
export function trustedInputsOf(ctx: Phase1Context, run: Gate2EngineRun): Gate2TrustedInputs {
  return {
    revision: ctx.revision,
    inventory: run.inventory,
    snapshot: run.snapshot,
    runner: { hostOS: ctx.hostOS, policy: run.policy, pins: ctx.pins },
    issuanceOf: (digest) => readLauncherIssuance(digest, ctx.workRoot),
    launchPaths: run.launchPaths,
  };
}

/** A set of GATE-2 providers plus the shared run they draw from. */
export interface Gate2Providers {
  readonly providers: readonly LegProvider[];
  /** The shared evaluated run of a context (runs the engine on first use). */
  evaluated(ctx: Phase1Context): Promise<Gate2Evaluated>;
}

/** Build the GATE-2 leg providers over one shared engine run per context. */
export function createGate2Providers(options: Gate2EngineOptions): Gate2Providers {
  const runs = new WeakMap<Phase1Context, Promise<Gate2Evaluated>>();
  const evaluated = (ctx: Phase1Context): Promise<Gate2Evaluated> => {
    let pending = runs.get(ctx);
    if (!pending) {
      pending = (async () => {
        const run = await runGate2Engine(ctx, options);
        const trusted = trustedInputsOf(ctx, run);
        return { run, trusted, evaluation: evaluateGate2(run.summary, trusted) };
      })();
      runs.set(ctx, pending);
    }
    return pending;
  };
  const pick = async (ctx: Phase1Context, name: string): Promise<readonly Phase1Leg[]> => {
    const { evaluation } = await evaluated(ctx);
    const leg = evaluation.legs.find((l) => l.name === name);
    if (!leg) throw new Error(`the GATE-2 evaluation derived no ${name} leg`);
    return [leg];
  };
  const providers: LegProvider[] = [
    ...PHASE1_DRIVER_IDS.map((driver): LegProvider => ({
      gate: "GATE-2", kind: "deliverable", name: launchPathLeg(driver), provide: (ctx) => pick(ctx, launchPathLeg(driver)),
    })),
    { gate: "GATE-2", kind: "real", name: RUNNER_PROVISIONING_LEG, provide: (ctx) => pick(ctx, RUNNER_PROVISIONING_LEG) },
    {
      gate: "GATE-2", kind: "real", name: "probe:",
      provide: async (ctx) => (await evaluated(ctx)).evaluation.legs.filter((l) => l.name.startsWith("probe:")),
    },
    { gate: "GATE-2", kind: "real", name: REGISTRY_LEG, provide: (ctx) => pick(ctx, REGISTRY_LEG) },
  ];
  return { providers, evaluated };
}

/** The GATE-2 leg providers (deliverable 7); `options.runner` is the trusted runner tuple. */
export function gate2LegProviders(options: Gate2EngineOptions): readonly LegProvider[] {
  return createGate2Providers(options).providers;
}

/** The GATE-2 run could not form a summary (no shipped inventory, or no complete provisioning snapshot). */
export class Gate2SummaryUnavailable extends Error {
  readonly result: Phase1GateResult;
  constructor(result: Phase1GateResult, cause: string) {
    super(`GATE-2 produced no summary: ${cause}`);
    this.name = "Gate2SummaryUnavailable";
    this.result = result;
  }
}

/**
 * Run GATE-2: collect the legs of the providers (plus the injected providers — the
 * Round-C `inventory` leg) through `collectLegs`, then aggregate with the bound
 * snapshot and the probe-route applicability. Throws `Gate2SummaryUnavailable` (with
 * the failing result) when no summary can be formed.
 */
export async function runGate2(ctx: Phase1Context, input: {
  readonly extraProviders?: readonly LegProvider[];
  readonly options: Gate2EngineOptions;
}): Promise<Gate2Run> {
  const set = createGate2Providers(input.options);
  const legs = await collectLegs("GATE-2", [...set.providers, ...(input.extraProviders ?? [])], ctx);
  let shared: Gate2Evaluated;
  try {
    shared = await set.evaluated(ctx);
  } catch (error) {
    const result = aggregatePhase1("GATE-2", legs, ctx.declaration);
    throw new Gate2SummaryUnavailable(result, error instanceof Error ? error.message : String(error));
  }
  const evaluated = new Set(shared.evaluation.legs.map((l) => l.name));
  const extra = legs.filter((l) => !evaluated.has(l.name));
  const own = legs.filter((l) => evaluated.has(l.name));
  return {
    result: gate2ResultOf({ ...shared.evaluation, legs: own }, shared.trusted, extra),
    summary: shared.run.summary,
  };
}
