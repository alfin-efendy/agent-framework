// The cross-model family contract (spec section 11; plan phase-1-wave-6-7 section 1.1
// item 3, task W67-CONTRACT deliverable 3).
//
// Cross-model validation requires the producer and the reviewer to be DIFFERENT model
// families, verified by the runtime itself:
//
//   1. Pre-dispatch resolution. A call that declares a cross-model `peer` names two
//      trusted routing LABELS (profiles, route-table entries, pinned models). The
//      supervisor resolves BOTH through the injected `ModelFamilyResolver` before any
//      dispatch. An unknown family or a same-family pair is refused with ZERO
//      dispatches — never compared by spelling.
//   2. Post-settlement observation. The transport itself reports the model that
//      answered (`Settlement.observedModel`). The supervisor resolves that model id to
//      its family, stamps the delivered reply with the fields below and refuses the
//      cross-model acceptance when the observed family is unknown or differs from the
//      resolved one.
//
// The concrete resolver (trusted label/model tables over the closed vocabulary) is
// injected at composition; this file fixes only the interface, the vocabulary, the
// stamp field names, the refusal codes and the two pure decision rules every caller
// (runtime call site, pattern library, gate review) shares.

import { MODEL_FAMILIES, isModelFamily, type ModelFamily } from "@afw/schemas";

export { MODEL_FAMILIES, isModelFamily };
export type { ModelFamily };

/**
 * Resolves trusted labels and transport-observed model ids to the closed canonical
 * family vocabulary. `undefined` means UNKNOWN, which every caller refuses. A
 * resolver never derives a family from a worker's claim or a caller-supplied
 * argument; its tables come from trusted routing configuration only.
 */
export interface ModelFamilyResolver {
  /** The family of a trusted routing label (project profile, route-table entry, pinned model). */
  familyOfLabel(label: string): ModelFamily | undefined;
  /** The family of a model id the transport itself reported for a turn. */
  familyOfObservedModel(modelId: string): ModelFamily | undefined;
}

/**
 * The trusted stamp fields the supervisor adds to a delivered cross-model reply
 * object. A worker cannot author them: the supervisor overwrites any worker-supplied
 * field of the same name.
 */
export const CROSS_MODEL_STAMP_FIELDS = Object.freeze({
  /** The family the trusted resolver assigned to the call's own label (pre-dispatch). */
  resolvedFamily: "__resolvedFamily",
  /** The family of the transport-observed model, or `UNKNOWN_FAMILY_STAMP`. */
  observedFamily: "__observedFamily",
  /** The transport-observed model id, when the transport reported one. */
  observedModel: "__observedModel",
} as const);

/** The `__observedFamily` value when the observed model is absent or unresolvable. */
export const UNKNOWN_FAMILY_STAMP = "" as const;

/** The stamp the supervisor adds to a delivered cross-model reply. */
export interface CrossModelStamp {
  readonly __resolvedFamily: ModelFamily;
  readonly __observedFamily: ModelFamily | typeof UNKNOWN_FAMILY_STAMP;
  readonly __observedModel?: string;
}

/** A pre-dispatch refusal surfaces as an error whose message starts with this prefix. */
export const CROSS_MODEL_REFUSAL_PREFIX = "cross-model:" as const;

/**
 * The cross-model refusal codes:
 *   - `missing-model-family`: a label does not resolve (unknown family) — pre-dispatch;
 *   - `same-model-family`: the two labels resolve to one family — pre-dispatch;
 *   - `observed-family-unknown`: the transport reported no model, or one that does not
 *     resolve — post-settlement;
 *   - `observed-family-mismatch`: the observed family differs from the resolved one —
 *     post-settlement.
 */
export const CROSS_MODEL_REFUSALS = [
  "missing-model-family", "same-model-family", "observed-family-unknown", "observed-family-mismatch",
] as const;
export type CrossModelRefusal = typeof CROSS_MODEL_REFUSALS[number];

/** The error message for a refusal: `cross-model:<code>`. */
export function crossModelRefusalMessage(code: CrossModelRefusal): string {
  return CROSS_MODEL_REFUSAL_PREFIX + code;
}

/** The pre-dispatch decision for a call labelled `label` declaring the peer `peerLabel`. */
export type CrossModelAdmission =
  | { readonly admitted: true; readonly family: ModelFamily; readonly peerFamily: ModelFamily }
  | { readonly admitted: false; readonly refusal: "missing-model-family" | "same-model-family" };

/**
 * The pre-dispatch rule: both labels must resolve to KNOWN families, and the families
 * must differ. Decided before any dispatch, so a refusal costs zero dispatches.
 */
export function admitCrossModelPair(resolver: ModelFamilyResolver, label: string, peerLabel: string): CrossModelAdmission {
  const family = resolver.familyOfLabel(label);
  const peerFamily = resolver.familyOfLabel(peerLabel);
  if (!isModelFamily(family) || !isModelFamily(peerFamily)) return { admitted: false, refusal: "missing-model-family" };
  if (family === peerFamily) return { admitted: false, refusal: "same-model-family" };
  return { admitted: true, family, peerFamily };
}

/** The post-settlement observation: the stamp to deliver, and the refusal if any. */
export interface CrossModelObservation {
  readonly stamp: CrossModelStamp;
  readonly refusal?: "observed-family-unknown" | "observed-family-mismatch";
}

/**
 * The post-settlement rule: resolve the transport-observed model (never the requested
 * one) and compare it with the family resolved before dispatch.
 */
export function observeCrossModelReply(
  resolver: ModelFamilyResolver,
  resolvedFamily: ModelFamily,
  observedModel: string | undefined,
): CrossModelObservation {
  const observed = observedModel === undefined ? undefined : resolver.familyOfObservedModel(observedModel);
  const stamp: CrossModelStamp = {
    __resolvedFamily: resolvedFamily,
    __observedFamily: isModelFamily(observed) ? observed : UNKNOWN_FAMILY_STAMP,
    ...(observedModel !== undefined ? { __observedModel: observedModel } : {}),
  };
  if (!isModelFamily(observed)) return { stamp, refusal: "observed-family-unknown" };
  return observed === resolvedFamily ? { stamp } : { stamp, refusal: "observed-family-mismatch" };
}
