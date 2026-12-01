// The GATE-3 evaluator (W6-X; plan phase-1-wave-6-7 sections 2 and 6).
//
// The standalone GATE-3 decision is obtained from the CONTRACT's aggregation — never a
// private re-aggregation: the GATE-2 summary is verified through
// `gate3EvidenceContextFromSummary` against the trusted launcher issuance, runner tuple,
// route inventory and provisioning snapshot (an inconsistent summary supplies no
// exercised selection and fails every real leg it would back), and the legs are
// aggregated by `aggregatePhase1("GATE-3", ...)` with that verified context, the trusted
// snapshot and declaration retained in it, and the per-mechanism artifact verifiers.
// W6-X's own mechanism verifiers cannot be replaced by a caller; the detached-client
// verifiers (W6-DETACH) are merged in by Round C.

import type { LegArtifactVerifiers } from "@afw/schemas";
import {
  aggregatePhase1, collectLegs, gate3EvidenceContextFromSummary,
  type Gate2Summary, type Gate3EvidenceContext, type LaunchIssuanceReader, type LegProvider, type Phase1Context, type Phase1GateResult,
  type Phase1Leg, type Phase1RunnerTuple, type ProvisioningSnapshot, type RouteInventory,
} from "../lib/phase1.ts";
import { gate3ArtifactReader } from "./records.ts";
import { W6X_LEG_VERIFIERS } from "./verifiers.ts";

/** The trusted inputs the decision is verified against (never supplied by the legs). */
export interface Gate3TrustedInputs {
  readonly issuanceOf: LaunchIssuanceReader;
  readonly runner: Phase1RunnerTuple;
  readonly inventory: RouteInventory;
  /** The trusted provisioning snapshot (declaration + independent detection). */
  readonly snapshot: ProvisioningSnapshot;
  /** Reads a mechanism artifact by its relative path (default: under the work root). */
  readonly artifact: (relative: string) => unknown | undefined;
  /** The other owners' mechanism verifiers (the detached-client legs); W6-X's always apply. */
  readonly verifiers?: Readonly<Partial<LegArtifactVerifiers>>;
}

export interface Gate3Evaluation {
  readonly result: Phase1GateResult;
  /** The verified GATE-2 evidence context the decision used. */
  readonly context: Gate3EvidenceContext;
}

/** The standalone GATE-3 decision through the contract's verification and aggregation. */
export function evaluateGate3(legs: readonly Phase1Leg[], summary: Gate2Summary, trusted: Gate3TrustedInputs): Gate3Evaluation {
  const context = gate3EvidenceContextFromSummary(summary, trusted.issuanceOf, trusted.runner, trusted.inventory, trusted.snapshot);
  const result = aggregatePhase1("GATE-3", legs, trusted.snapshot.declaration, {
    snapshot: trusted.snapshot,
    gate3: context,
    gate3Artifacts: { artifact: trusted.artifact, verifiers: { ...(trusted.verifiers ?? {}), ...W6X_LEG_VERIFIERS } },
  });
  return { result, context };
}

/**
 * Run the GATE-3 providers and decide (the `GateRunners.runGate3` shape Round C wires):
 * collect every provider's normalized legs, then evaluate them against the summary.
 */
export async function runGate3(ctx: Phase1Context, providers: readonly LegProvider[], summary: Gate2Summary,
  trusted: Omit<Gate3TrustedInputs, "artifact"> & { readonly artifact?: Gate3TrustedInputs["artifact"] }): Promise<Phase1GateResult> {
  const legs = await collectLegs("GATE-3", providers, { ...ctx, gate2: summary });
  return evaluateGate3(legs, summary, { ...trusted, artifact: trusted.artifact ?? gate3ArtifactReader(ctx.workRoot) }).result;
}
