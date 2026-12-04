// GATE-3 — cross-harness writers, confinement, detached clients and cross-model identity
// (spec 15 GATE-3; plan phase-1-wave-6-7 sections 6 and 8).
//
// A THIN assembler over the Round-B leg providers, reached only through the trusted
// Phase-1 registry in `run.ts`:
//   - W6-X's providers (`gate3LegProviders`) with the composition's seams over the ONE
//     provisioned launcher (the live confinement controls; the OS-only legs receive the
//     attempt to establish both workers with);
//   - W6-DETACH's three detached-client legs (`DETACHED_CLIENT_LEG_PROVIDERS`);
//   - W6-X's `runGate3`: the GATE-2 summary is verified FIRST against the trusted inputs
//     (the launcher's durable issuance, the runner tuple with the trusted family resolver,
//     the route inventory and the ONE independent provisioning snapshot), then the legs are
//     collected and aggregated by the contract with W6-X's mechanism verifiers and
//     W6-DETACH's (`DETACHED_CLIENT_LEG_ARTIFACT_VERIFIERS`), reading every artifact as JSON
//     at `<AFW_WORK_ROOT>/<path>`;
//   - the invocation binding (round 32): the summary must be the very object this gate
//     invocation's GATE-2 run returned (`mintGate2`), and its binding is handed to `runGate3`.
// A composition the trusted wiring did not mint is refused.

import { gate3LegProviders } from "../gate3/providers.ts";
import { runGate3 } from "../gate3/evaluator.ts";
import { DETACHED_CLIENT_LEG_ARTIFACT_VERIFIERS, DETACHED_CLIENT_LEG_PROVIDERS } from "../detached/index.ts";
import type { Gate2Summary, LegProvider, Phase1GateResult } from "../lib/phase1.ts";
import { gate3ArtifactsOf, isTrustedComposition, type Phase1Composition } from "../lib/phase1-wiring.ts";

/** A composition minted by the trusted wiring and still bound to the clean HEAD it was minted for. */
function trusted(composition: Phase1Composition): Phase1Composition {
  if (!isTrustedComposition(composition)) throw new Error("GATE-3 runs only over a composition minted by the trusted Phase-1 wiring");
  const stale = composition.stale();
  if (stale) throw new Error(`GATE-3 refuses a composition that no longer binds the checkout: ${stale}`);
  return composition;
}

/** The GATE-3 module of the Phase-1 registry. */
const gate3CrossHarness = Object.freeze({
  id: "GATE-3" as const,
  title: "cross-harness writers, confinement, detached clients and cross-model identity",
  /** Every GATE-3 leg provider of the composition (W6-X's, then the detached-client legs). */
  providers(composition: Phase1Composition): readonly LegProvider[] {
    const c = trusted(composition);
    return [...gate3LegProviders(c.gate3Seams), ...DETACHED_CLIENT_LEG_PROVIDERS];
  },
  /** Run GATE-3 over the GATE-2 summary (`GateRunners.runGate3`). */
  async run(composition: Phase1Composition, summary: Gate2Summary): Promise<Phase1GateResult> {
    const c = trusted(composition);
    // Round 32 (decision D17 item 10): only the summary OBJECT this invocation's GATE-2 run returned, unchanged, is
    // bound — refused here, before any provider runs, for an earlier run's summary, a copy or a summary re-read from
    // disk — and its binding goes to `runGate3`, whose contract verification accepts that summary alone.
    c.bindGate2Summary(summary);
    const invocation = c.gate2Invocation(summary);
    const revision = c.revision;
    // The assembler's OWN trusted read of the one provisioning snapshot, bound to the
    // revision it was minted for (never a snapshot the summary or a caller claims).
    const provisioning = c.trusted.provisioningSnapshot(revision);
    if (provisioning.revision !== revision) throw new Error(`the provisioning snapshot is bound to ${provisioning.revision}, not ${revision}`);
    return runGate3(c.context, gate3CrossHarness.providers(c), summary, {
      issuanceOf: c.trusted.launcherIssuance,
      runner: c.trusted.runnerTuple(revision),
      inventory: c.trusted.routeInventory(revision),
      provisioning,
      artifact: gate3ArtifactsOf(c),
      modelFamilies: c.trusted.modelFamilies,
      verifiers: DETACHED_CLIENT_LEG_ARTIFACT_VERIFIERS,
      invocation,
    });
  },
});

export type Gate3CrossHarnessModule = typeof gate3CrossHarness;
export default gate3CrossHarness;
