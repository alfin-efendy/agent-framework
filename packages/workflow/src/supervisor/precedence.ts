// Model / effort precedence (spec section 9.3, fixture F7; non-blocking item 15.3).
//
// Precedence: explicit option -> selected profile -> inherited host model (when
// the host supplies one) -> configured default profile. An explicitly selected
// profile always wins over host inheritance. The run report states which rule
// applied, per dimension, so a reader can see why a model/effort was chosen.

/** A profile the run may select: a model and/or an effort. */
export interface Profile {
  readonly model?: string;
  readonly effort?: string;
}

/** The rule that supplied a resolved value. */
export type PrecedenceRule = "explicit" | "profile" | "host-inherited" | "default";

/** The inputs to precedence resolution. */
export interface PrecedenceInputs {
  /** The explicit per-call option, if any. */
  readonly explicit?: Profile;
  /** The selected profile, if any. */
  readonly profile?: Profile;
  /** The model/effort inherited from the host, if the host supplies one. */
  readonly hostInherited?: Profile;
  /** The configured default profile (the final fallback). */
  readonly defaultProfile: Profile;
}

/** A resolved value plus the rule that produced it. */
export interface ResolvedField {
  readonly value: string;
  readonly rule: PrecedenceRule;
}

/** The resolved model and effort, each with the rule that applied. */
export interface ResolvedModelEffort {
  readonly model: ResolvedField;
  readonly effort: ResolvedField;
}

function resolveField(
  inputs: PrecedenceInputs,
  pick: (p: Profile) => string | undefined,
  fallback: string,
): ResolvedField {
  const order: { rule: PrecedenceRule; profile: Profile | undefined }[] = [
    { rule: "explicit", profile: inputs.explicit },
    { rule: "profile", profile: inputs.profile },
    { rule: "host-inherited", profile: inputs.hostInherited },
    { rule: "default", profile: inputs.defaultProfile },
  ];
  for (const { rule, profile } of order) {
    const value = profile ? pick(profile) : undefined;
    if (value !== undefined && value.length > 0) {
      return { value, rule };
    }
  }
  return { value: fallback, rule: "default" };
}

/**
 * Resolve the model and effort by the precedence rules, returning each value and
 * the rule that applied. `defaultProfile` is the last resort; `fallbackModel` and
 * `fallbackEffort` guard against a default profile that omits a dimension.
 */
export function resolveModelEffort(
  inputs: PrecedenceInputs,
  fallbackModel = "default",
  fallbackEffort = "medium",
): ResolvedModelEffort {
  return {
    model: resolveField(inputs, (p) => p.model, fallbackModel),
    effort: resolveField(inputs, (p) => p.effort, fallbackEffort),
  };
}
