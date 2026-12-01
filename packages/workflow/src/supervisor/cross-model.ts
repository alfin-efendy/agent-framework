// The supervisor's cross-model call site (spec 11; plan phase-1-wave-6-7 section 1.1
// item 6 and W6-WIRE deliverable 5). Family evidence comes from TRUSTED routing (the
// injected `ModelFamilyResolver`) before dispatch and from the TRANSPORT-observed model
// after settlement — never from the reply payload or a caller-supplied string.
//
//   - `admitPeerCall`: a call that declares `peer` resolves its own label and the peer
//     label through the resolver BEFORE any dispatch; an unknown family or a
//     same-family pair is refused (`cross-model:<code>`), so a refusal costs zero
//     dispatches.
//   - `stampObservedReply`: after settlement, the family of `Settlement.observedModel`
//     (what the transport itself reported) is resolved and stamped on the delivered
//     reply; a missing, unresolvable or different observed family is a refusal of the
//     cross-model acceptance.
//
// The legacy plain-string pair (`resolveFamilyPair` / `stampFamily`) stays for the
// pre-contract `SupervisorOptions.modelFamilies` seam only; the contract path above is
// used whenever a `ModelFamilyResolver` is configured.

import {
  CROSS_MODEL_STAMP_FIELDS, admitCrossModelPair, crossModelRefusalMessage, observeCrossModelReply,
  type CrossModelObservation, type ModelFamily, type ModelFamilyResolver,
} from "../contracts/model-family.ts";

const STAMP_KEYS: readonly string[] = Object.values(CROSS_MODEL_STAMP_FIELDS);

/** Identity evidence comes from the trusted route, independently of the reply payload (legacy seam). */
export function resolveFamilyPair(
  profile: unknown, peer: unknown, resolve: (profile: string) => string | undefined,
): string {
  const family = typeof profile === "string" && profile ? resolve(profile)?.trim() : undefined;
  const peerFamily = typeof peer === "string" && peer ? resolve(peer)?.trim() : undefined;
  if (!family || !peerFamily) throw new Error(crossModelRefusalMessage("missing-model-family"));
  if (family === peerFamily) throw new Error(crossModelRefusalMessage("same-model-family"));
  return family;
}

/**
 * The pre-dispatch admission of a `peer` call through the trusted resolver. Returns the
 * call's own resolved family; throws `cross-model:missing-model-family` or
 * `cross-model:same-model-family` (zero dispatch) otherwise. A non-string or empty
 * label is an unknown family.
 */
export function admitPeerCall(resolver: ModelFamilyResolver, profile: unknown, peer: unknown): ModelFamily {
  const label = typeof profile === "string" ? profile.trim() : "";
  const peerLabel = typeof peer === "string" ? peer.trim() : "";
  if (!label || !peerLabel) throw new Error(crossModelRefusalMessage("missing-model-family"));
  const admission = admitCrossModelPair(resolver, label, peerLabel);
  if (!admission.admitted) throw new Error(crossModelRefusalMessage(admission.refusal));
  return admission.family;
}

/**
 * Remove every reserved cross-model stamp field from a reply object. Only the
 * supervisor authors these fields, so a worker-supplied one is dropped from EVERY reply
 * the supervisor delivers, stamped or not, cached or live.
 */
export function scrubFamilyStamps(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  if (!STAMP_KEYS.some((key) => Object.hasOwn(value, key))) return value;
  const copy: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  for (const key of STAMP_KEYS) delete copy[key];
  return copy;
}

/** The legacy plain-string stamp (pre-contract seam only). */
export function stampFamily(value: unknown, resolved: string, observed: string | undefined): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return { ...(scrubFamilyStamps(value) as Record<string, unknown>), __resolvedFamily: resolved, __observedFamily: observed?.trim() ?? "" };
}

/**
 * The post-settlement observation: resolve the TRANSPORT-observed model and stamp the
 * delivered reply (any worker-authored stamp is scrubbed first). `observation.refusal`
 * is set when the observed family is unknown or differs from the resolved one — the
 * caller then refuses the cross-model acceptance.
 */
export function stampObservedReply(
  value: unknown, resolver: ModelFamilyResolver, resolvedFamily: ModelFamily, observedModel: string | undefined,
): { readonly value: unknown; readonly observation: CrossModelObservation } {
  const observation = observeCrossModelReply(resolver, resolvedFamily, observedModel);
  if (!value || typeof value !== "object" || Array.isArray(value)) return { value, observation };
  return { value: { ...(scrubFamilyStamps(value) as Record<string, unknown>), ...observation.stamp }, observation };
}
