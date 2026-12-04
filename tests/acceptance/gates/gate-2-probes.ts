// GATE-2 — capability probes (spec 15 GATE-2; plan phase-1-wave-6-7 sections 5 and 8).
//
// A THIN assembler over the Round-B leg providers, reached only through the trusted
// Phase-1 registry in `run.ts`:
//   - W6-PROBE's GATE-2 providers (`createGate2Providers` / `runGate2`): the eight
//     `<driver>-launch-path` deliverables, `runner-provisioning`, one real
//     `probe:<driver>/<route>` leg per shipped route and the `registry` leg, all over ONE
//     engine run with the composition's trusted options (the runner tuple, the runner's
//     harness host, the cross-run controls); every attempt is requested with
//     `GATE2_PROBE_CONTROLS` by the engine itself;
//   - W7-GATE's `inventory` deliverable (`inventoryLegProvider`), derived from the same
//     sources the gate runner uses (one shared tagged conformance tally per composition).
// The legs are decided by the GATE-2 evaluator, never here. A composition the trusted
// wiring did not mint is refused. Every run — the whole gate and the summary alone — is
// minted in THIS gate invocation through the composition (`mintGate2`, over the contract's
// `runGate2ForInvocation`; round 32), so GATE-3 accepts exactly the summary object it returns.

import { createGate2Providers, gate2Exit, gate2ResultOf, runGate2, Gate2SummaryUnavailable } from "../gate2/index.ts";
import { inventoryLegProvider } from "../../gate/lib/inventory.ts";
import type { Gate2Run, Gate2Summary, LegProvider, Phase1GateResult } from "../lib/phase1.ts";
import { instrumentSetProblem, isTrustedComposition, type Phase1Composition } from "../lib/phase1-wiring.ts";

/**
 * A composition minted by the trusted wiring, still bound to the clean HEAD it was minted
 * for, whose dimension instrument set is complete (an incomplete set is never assembled:
 * a dimension without its instrument would read as merely unobserved).
 */
function trusted(composition: Phase1Composition): Phase1Composition {
  if (!isTrustedComposition(composition)) throw new Error("GATE-2 runs only over a composition minted by the trusted Phase-1 wiring");
  const stale = composition.stale();
  if (stale) throw new Error(`GATE-2 refuses a composition that no longer binds the checkout: ${stale}`);
  const incomplete = instrumentSetProblem(composition.instruments);
  if (incomplete) throw new Error(`GATE-2 refuses to assemble: ${incomplete}`);
  return composition;
}

/** The GATE-2 module of the Phase-1 registry. */
const gate2Probes = Object.freeze({
  id: "GATE-2" as const,
  title: "capability probes: every shipped route, the launch paths, the registry and the inventory",
  /** Every GATE-2 leg provider of the composition, the inventory leg included. */
  providers(composition: Phase1Composition): readonly LegProvider[] {
    const c = trusted(composition);
    return [...createGate2Providers(c.gate2Options).providers, inventoryLegProvider(() => c.inventoryInputs())];
  },
  /** Run GATE-2 (one engine run plus the inventory leg). Throws `Gate2SummaryUnavailable` when no summary can be formed. */
  async run(composition: Phase1Composition): Promise<Gate2Run> {
    const c = trusted(composition);
    return c.mintGate2(() => runGate2(c.context, { extraProviders: [inventoryLegProvider(() => c.inventoryInputs())], options: c.gate2Options }));
  },
  /** The GATE-2 summary alone (the engine run GATE-3 selects its routes from; no inventory leg), minted in this invocation. */
  async summary(composition: Phase1Composition): Promise<Gate2Summary> {
    const c = trusted(composition);
    const run = await c.mintGate2(async () => {
      const { run: engine, trusted: inputs, evaluation } = await createGate2Providers(c.gate2Options).evaluated(c.context);
      return { result: gate2ResultOf(evaluation, inputs), summary: engine.summary };
    });
    return run.summary;
  },
  /** The standalone exit code of a GATE-2 result (0 pass, 1 fail, 3 withheld on named prerequisites). */
  exit(result: Pick<Phase1GateResult, "outcome">): 0 | 1 | 3 {
    return gate2Exit(result);
  },
  /** The failing result of a run that formed no summary. */
  unavailableResult(error: unknown): Phase1GateResult | undefined {
    return error instanceof Gate2SummaryUnavailable ? error.result : undefined;
  },
});

export type Gate2ProbesModule = typeof gate2Probes;
export default gate2Probes;
