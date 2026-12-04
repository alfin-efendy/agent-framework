// The GATE-3 evaluator (W6-X; plan phase-1-wave-6-7 sections 2 and 6).
//
// The standalone GATE-3 decision is obtained from the CONTRACT's aggregation — never a
// private re-aggregation: the GATE-2 summary is verified through
// `gate3EvidenceContextFromSummary` against the trusted launcher issuance, the runner tuple
// (carrying the TRUSTED model-family resolver, so a cross-model pair needs two distinct
// known families), the route inventory and the ONE independent revision-bound provisioning
// snapshot (`TrustedGateInputs.provisioningSnapshot(revision)`; an inconsistent summary
// supplies no exercised selection and fails every real leg it would back), and the legs
// are aggregated by `aggregatePhase1("GATE-3", ...)` with that verified context, the
// trusted snapshot and declaration retained in it, and the per-mechanism artifact
// verifiers. W6-X's own verifiers (bound to the trusted issuance reader) cannot be
// replaced by a caller; the detached-client verifiers (W6-DETACH) are merged in by Round C.
//
// `runGate3` VERIFIES the summary before any route-dependent provider runs and binds the
// verified context to the providers' context (plan.ts), so an unverified row can never
// select a route or start paid work.
//
// The invocation binding (round 32; decisions D17 item 10): `runGate3` is the production
// assembler's entry and accepts ONLY the GATE-2 summary minted in this gate invocation — the
// composition runs GATE-2 through the contract's `runGate2ForInvocation` and hands its opaque
// `Gate2InvocationBinding` here as `invocation`. A coherent same-revision summary of another run,
// even one whose durable issuances the reader still holds, supplies no selection; a call that
// brings no binding fails closed. The standalone verification (`verifiedGate3Context`,
// `evaluateGate3` without `invocation`) still verifies a historical summary as what it is.

import { canonicalJson, type LegArtifactVerifiers } from "@afw/schemas";
import {
  aggregatePhase1, collectLegs, gate3EvidenceContextFromSummary, provisioningSnapshotOf,
  type Gate2InvocationBinding, type Gate2Summary, type Gate3EvidenceContext, type LaunchIssuanceReader, type LegProvider, type Phase1Context,
  type Phase1GateResult, type Phase1Leg, type Phase1RunnerTuple, type RevisionBoundProvisioning, type RouteInventory,
} from "../lib/phase1.ts";
import { bindVerifiedGate3 } from "./plan.ts";
import { gate3ArtifactReader } from "./records.ts";
import { w6xLegVerifiers } from "./verifiers.ts";

/** The trusted inputs the decision is verified against (never supplied by the legs). */
export interface Gate3TrustedInputs {
  readonly issuanceOf: LaunchIssuanceReader;
  readonly runner: Phase1RunnerTuple;
  readonly inventory: RouteInventory;
  /** The independent, revision-bound provisioning snapshot (`TrustedGateInputs.provisioningSnapshot(revision)`). */
  readonly provisioning: RevisionBoundProvisioning;
  /** Reads a mechanism artifact by its relative path (default: under the work root). */
  readonly artifact: (relative: string) => unknown | undefined;
  /**
   * The trusted model-family resolver (built with `createModelFamilyResolver` from trusted
   * configuration, never from args), used when the runner tuple carries none.
   */
  readonly modelFamilies?: NonNullable<Phase1RunnerTuple["modelFamilies"]>;
  /** The other owners' mechanism verifiers (the detached-client legs); W6-X's always apply. */
  readonly verifiers?: Readonly<Partial<LegArtifactVerifiers>>;
  /**
   * The binding of the GATE-2 summary minted in THIS gate invocation (`runGate2ForInvocation`): when given, only
   * that summary verifies. Required by `runGate3`; absent, a summary is verified as what it is (historical).
   */
  readonly invocation?: Gate2InvocationBinding;
}

export interface Gate3Evaluation {
  readonly result: Phase1GateResult;
  /** The verified GATE-2 evidence context the decision used. */
  readonly context: Gate3EvidenceContext;
}

/** The runner tuple with the trusted family resolver attached (its own first). */
function runnerWithFamilies(trusted: Pick<Gate3TrustedInputs, "runner" | "modelFamilies">): Phase1RunnerTuple {
  if (trusted.runner.modelFamilies || !trusted.modelFamilies) return trusted.runner;
  return { ...trusted.runner, modelFamilies: trusted.modelFamilies };
}

/** The verified GATE-2 context of the summary (the contract's verification; with `invocation`, only this invocation's summary). */
export function verifiedGate3Context(summary: Gate2Summary, trusted: Omit<Gate3TrustedInputs, "artifact">): Gate3EvidenceContext {
  return gate3EvidenceContextFromSummary(summary, trusted.issuanceOf, runnerWithFamilies(trusted), trusted.inventory, trusted.provisioning,
    trusted.invocation);
}

/** A binding no GATE-2 run minted: a production call that brings none is verified against it and supplies nothing. */
const NO_INVOCATION = Object.freeze({}) as Gate2InvocationBinding;

/** The standalone GATE-3 decision through the contract's verification and aggregation. */
export function evaluateGate3(legs: readonly Phase1Leg[], summary: Gate2Summary, trusted: Gate3TrustedInputs): Gate3Evaluation {
  const context = verifiedGate3Context(summary, trusted);
  const result = aggregatePhase1("GATE-3", legs, trusted.provisioning.snapshot.declaration, {
    snapshot: trusted.provisioning.snapshot,
    gate3: context,
    gate3Artifacts: { artifact: trusted.artifact, verifiers: { ...(trusted.verifiers ?? {}), ...w6xLegVerifiers({ issuanceOf: trusted.issuanceOf }) } },
  });
  return { result, context };
}

/**
 * Whether the providers' inputs agree with the trusted ones: the context's provisioning
 * and the summary's both bind exactly the trusted snapshot of this revision, and revision
 * and policy match the trusted runner tuple. An inconsistent input selects nothing.
 */
export function gate3InputsConsistent(ctx: Phase1Context, summary: Gate2Summary, trusted: Pick<Gate3TrustedInputs, "runner" | "provisioning">): boolean {
  try {
    const expected = canonicalJson(trusted.provisioning.snapshot);
    return trusted.provisioning.revision === ctx.revision &&
      canonicalJson(provisioningSnapshotOf(ctx.provisioning, ctx.declaration)) === expected &&
      canonicalJson(provisioningSnapshotOf(summary.provisioning, summary.declaration)) === expected &&
      summary.revision === ctx.revision && trusted.runner.revision === ctx.revision && ctx.policy === trusted.runner.policy;
  } catch {
    return false;
  }
}

type RunInputs = Omit<Gate3TrustedInputs, "artifact"> & { readonly artifact?: Gate3TrustedInputs["artifact"] };

function withFamilies(ctx: Phase1Context, trusted: RunInputs): RunInputs {
  const families = trusted.modelFamilies ?? ctx.modelFamilies;
  return families ? { ...trusted, modelFamilies: families } : trusted;
}

/**
 * Verify the summary FIRST, bind the verified context to the providers' context, then
 * collect every provider's normalized legs (no route-dependent provider sees an unverified row).
 * The binding only selects routes for W6-X's providers: the contract's collection reads the
 * verification bound to the same summary object itself (round 31), so nothing bound here can
 * change how a collected leg is judged.
 */
export async function collectGate3Legs(ctx: Phase1Context, providers: readonly LegProvider[], summary: Gate2Summary,
  trusted: RunInputs): Promise<Phase1Leg[]> {
  const inputs = withFamilies(ctx, trusted);
  const providerCtx: Phase1Context = { ...ctx, gate2: summary };
  bindVerifiedGate3(providerCtx, verifiedGate3Context(summary, inputs), gate3InputsConsistent(ctx, summary, inputs));
  return collectLegs("GATE-3", providers, providerCtx);
}

/**
 * Run the GATE-3 providers and decide (the `GateRunners.runGate3` shape Round C wires): the production entry, bound to
 * the GATE-2 summary minted in this invocation (`invocation` is required; a call without one fails closed).
 */
export async function runGate3(ctx: Phase1Context, providers: readonly LegProvider[], summary: Gate2Summary,
  trusted: RunInputs & { readonly invocation: Gate2InvocationBinding }): Promise<Phase1GateResult> {
  const bound: RunInputs = { ...trusted, invocation: trusted.invocation ?? NO_INVOCATION };
  const legs = await collectGate3Legs(ctx, providers, summary, bound);
  const inputs = withFamilies(ctx, bound);
  return evaluateGate3(legs, summary, { ...inputs, artifact: trusted.artifact ?? gate3ArtifactReader(ctx.workRoot) }).result;
}
