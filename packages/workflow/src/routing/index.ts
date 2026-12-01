// Trusted routing: the routing-label grammar, the observed-model grammar and the
// concrete model-family resolver (spec sections 6.5 and 11). The composition root
// builds the resolver from trusted configuration and injects it; the workflow barrel
// does not export this module (the integration owner decides its public surface).

export {
  ROUTING_LABEL_PATTERN,
  isRoutingLabel,
  OBSERVED_MODEL_PATTERN,
  isObservedModelId,
} from "./label.ts";
export {
  TrustedModelFamilyResolver,
  createModelFamilyResolver,
} from "./model-family.ts";
export type {
  TrustedRouteLabel,
  TrustedModelRouting,
  ModelFamily,
  ModelFamilyResolver,
} from "./model-family.ts";
