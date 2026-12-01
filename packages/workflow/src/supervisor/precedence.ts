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

/** A typed refusal when an explicit harness conflicts with a qualified model (F23, spec 6.5). */
export class RoutingConflictError extends Error {
  readonly code = "routing-conflict";
  constructor(readonly harness: string, readonly qualifier: string) {
    super(
      `the explicit harness "${harness}" conflicts with the model qualifier "${qualifier}"; ` +
        `the routing is refused before dispatch rather than silently resolved`,
    );
    this.name = "RoutingConflictError";
  }
}

/** A resolved route: the selected harness (if any) and the bare model (qualifier stripped). */
export interface ResolvedRouting {
  readonly harness: string | undefined;
  readonly model: string | undefined;
}

/**
 * Split a qualified model (`harness:model`) and reconcile it with an explicit
 * harness selector (spec 6.5, fixtures F23/F24). A separate explicit harness MUST
 * match the qualifier, else the routing is refused with `routing-conflict` before
 * any dispatch. The returned `model` is the bare model (qualifier removed) so the
 * wire controls carry the exact model id.
 */
export function resolveRouting(input: { harness?: string; model?: string }): ResolvedRouting {
  const raw = input.model;
  let qualifier: string | undefined;
  let bareModel = raw;
  if (typeof raw === "string" && raw.includes(":")) {
    const idx = raw.indexOf(":");
    qualifier = raw.slice(0, idx);
    bareModel = raw.slice(idx + 1);
  }
  const harness = input.harness;
  if (harness !== undefined && qualifier !== undefined && harness !== qualifier) {
    throw new RoutingConflictError(harness, qualifier);
  }
  return { harness: harness ?? qualifier, model: bareModel };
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
