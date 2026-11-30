// Grant and the grant intersection (spec section 9.6).
//
// A grant is never a bare level: it is a `level` plus a tool allow/deny list and
// a network restriction (the shape validated by `journal.schema.json`'s `grant`).
// At every run-creation route the effective grant is the **intersection** of the
// trusted evidence of the caller's own grant (the caller ceiling), the project
// policy (read once from the trusted on-disk `afw.policy.yaml`) and the requested
// grant. Intersection narrows but never widens: no input can raise the level
// above the most restrictive input, enable a network mode a more restrictive
// input forbids, allow a tool any input denies, or drop a deny any input makes.

import grantSchema from "../../../schemas/schemas/grant.schema.json";
import type { Grant as ResolvedGrant } from "@afw/schemas";

/** The three grant levels, ordered least to most privileged. */
export type GrantLevel = ResolvedGrant["level"];

/** The network restriction of a grant. */
export type NetworkMode = ResolvedGrant["network"];

/** The tool allow/deny restriction of a grant. */
export interface ToolRestriction {
  /** Allowed tool families (explicit empty array when none are added). */
  readonly allow: readonly string[];
  /** Denied tool families (explicit empty array when none are removed). */
  readonly deny: readonly string[];
}

/**
 * The required enforcement minimum for one permission dimension (spec 7.6),
 * ordered least to most demanding: `none < tool-policy < os-sandbox`. A tool-policy
 * denial cannot attest to OS-level enforcement; an `os-sandbox` minimum requires an
 * observed OS boundary on the selected route before dispatch.
 */
export type EnforcementLevel = NonNullable<EnforcementMinima[PermissionDimension]>;

/** The permission dimensions an enforcement minimum is tracked per (spec 7.6). */
export type PermissionDimension = keyof EnforcementMinima;

/**
 * The per-permission enforcement minima of a grant (spec 7.6). Each dimension's
 * value is the STRONGEST required minimum retained across the intersected inputs;
 * an absent dimension means `none` (no enforcement required beyond policy).
 */
export type EnforcementMinima = Readonly<NonNullable<ResolvedGrant["enforcement"]>>;

/**
 * A grant: a level plus the tool and network restrictions of section 9.6, and the
 * optional per-permission enforcement minima of spec 7.6. `enforcement` is OPTIONAL
 * so every Phase-0 grant literal still constructs; when present it agrees with the
 * `enforcement` field of `grant.schema.json` (checked at the wave-1 gate).
 */
export interface Grant {
  readonly level: GrantLevel;
  readonly tools: ToolRestriction;
  readonly network: NetworkMode;
  readonly enforcement?: EnforcementMinima;
}

/** The permission dimensions, in canonical order. */
export const PERMISSION_DIMENSIONS = Object.freeze(
  Object.keys(grantSchema.properties.enforcement.properties).sort() as PermissionDimension[],
);

const LEVEL_RANK: Record<GrantLevel, number> = {
  "read-only": 0,
  "workspace-write": 1,
  full: 2,
};

const NETWORK_RANK: Record<NetworkMode, number> = {
  off: 0,
  "broker-only": 1,
  on: 2,
};

const ENFORCEMENT_RANK: Record<EnforcementLevel, number> = {
  none: 0,
  "tool-policy": 1,
  "os-sandbox": 2,
};

/** Reject unknown permissions at every boundary, including unchecked JSON callers. */
export function assertEnforcementMinima(value: unknown): asserts value is EnforcementMinima | undefined {
  if (value === undefined) return;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid enforcement map");
  for (const [dimension, minimum] of Object.entries(value)) {
    if (!PERMISSION_DIMENSIONS.some(key => key === dimension) ||
        typeof minimum !== "string" || !Object.hasOwn(ENFORCEMENT_RANK, minimum)) {
      throw new Error(`Invalid enforcement minimum for ${dimension}`);
    }
  }
}

/** The STRONGER (higher-ranked) of two enforcement levels (spec 7.6). */
export function strongestEnforcement(a: EnforcementLevel, b: EnforcementLevel): EnforcementLevel {
  return ENFORCEMENT_RANK[a] >= ENFORCEMENT_RANK[b] ? a : b;
}

/**
 * True when `observed` enforcement is at least as strong as the `required`
 * minimum. An absent/`none` requirement is always satisfied; a `tool-policy`
 * observation never satisfies an `os-sandbox` requirement (spec 7.6: a tool denial
 * cannot attest to OS-level enforcement).
 */
export function enforcementAtLeast(
  observed: EnforcementLevel,
  required: EnforcementLevel,
): boolean {
  return ENFORCEMENT_RANK[observed] >= ENFORCEMENT_RANK[required];
}

/**
 * The strongest required enforcement minima across a list of inputs (spec 7.6):
 * per dimension, the maximum required level, so a more demanding input ratchets the
 * requirement UP (the opposite direction from privilege, which intersection narrows
 * down). Returns `undefined` only when no input required any enforcement, so a
 * grant without enforcement needs stays enforcement-free.
 */
export function strongestRequiredEnforcement(
  inputs: readonly (EnforcementMinima | undefined)[],
): EnforcementMinima | undefined {
  const merged: { -readonly [K in PermissionDimension]?: EnforcementLevel } = {};
  let any = false;
  for (const minima of inputs) {
    assertEnforcementMinima(minima);
    if (minima === undefined) continue;
    for (const dim of PERMISSION_DIMENSIONS) {
      const required = minima[dim];
      if (required === undefined || required === "none") continue;
      any = true;
      const current = merged[dim];
      merged[dim] = current === undefined ? required : strongestEnforcement(current, required);
    }
  }
  return any ? merged : undefined;
}

/**
 * True when `observed` enforcement meets EVERY dimension's `required` minimum
 * (spec 7.6). An absent required minima is met trivially; a required dimension with
 * no observation (or a weaker one) fails — an absent observation for a required
 * guarantee refuses dispatch.
 */
export function enforcementMeetsAll(
  observed: EnforcementMinima | undefined,
  required: EnforcementMinima | undefined,
): boolean {
  assertEnforcementMinima(required);
  assertEnforcementMinima(observed);
  if (required === undefined) return true;
  for (const dim of PERMISSION_DIMENSIONS) {
    const need = required[dim];
    if (need === undefined || need === "none") continue;
    const have = observed?.[dim] ?? "none";
    if (!enforcementAtLeast(have, need)) return false;
  }
  return true;
}

/** The more restrictive (lower-ranked) of two grant levels. */
export function minLevel(a: GrantLevel, b: GrantLevel): GrantLevel {
  return LEVEL_RANK[a] <= LEVEL_RANK[b] ? a : b;
}

/** True when `a` is at least as privileged as `b`. */
export function levelAtLeast(a: GrantLevel, b: GrantLevel): boolean {
  return LEVEL_RANK[a] >= LEVEL_RANK[b];
}

/** The more restrictive (lower-ranked) of two network modes. */
export function minNetwork(a: NetworkMode, b: NetworkMode): NetworkMode {
  return NETWORK_RANK[a] <= NETWORK_RANK[b] ? a : b;
}

/** A canonical read-only grant: no network, no tools added. */
export function readOnlyGrant(): Grant {
  return { level: "read-only", tools: { allow: [], deny: [] }, network: "off" };
}

/** A canonical workspace-write grant with broker-only network. */
export function workspaceWriteGrant(): Grant {
  return {
    level: "workspace-write",
    tools: { allow: [], deny: [] },
    network: "broker-only",
  };
}

/** Whether the grant level permits writing to the bound worktree. */
export function grantAllowsWrite(level: GrantLevel): boolean {
  return level !== "read-only";
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

/**
 * Intersect two grants: the result narrows to the more restrictive of each
 * dimension and never widens. The level is the lower rank; the network mode is
 * the lower rank; the deny set is the union of both denies (a deny by either
 * input stands); the allow set is the intersection of both allows, minus any
 * family denied by either input (a family must be allowed by both and denied by
 * neither to survive).
 */
export function intersectPair(a: Grant, b: Grant): Grant {
  const deny = uniqueSorted([...a.tools.deny, ...b.tools.deny]);
  const denySet = new Set(deny);
  const allowCandidates = a.tools.allow.filter((t) => b.tools.allow.includes(t));
  const allow = uniqueSorted(allowCandidates.filter((t) => !denySet.has(t)));
  // Privilege narrows to the weaker input; the REQUIRED enforcement minimum
  // ratchets to the stronger input (spec 7.6), so intersection cannot weaken a
  // required guarantee.
  const enforcement = strongestRequiredEnforcement([a.enforcement, b.enforcement]);
  return {
    level: minLevel(a.level, b.level),
    tools: { allow, deny },
    network: minNetwork(a.network, b.network),
    ...(enforcement !== undefined ? { enforcement } : {}),
  };
}

/**
 * Intersect a non-empty list of grants left to right. The effective grant for a
 * run is `intersect([caller ceiling, project policy, requested])`; a child run's
 * ceiling is `intersect([parent ceiling, project policy, requested])`.
 */
export function intersectGrants(grants: readonly Grant[]): Grant {
  if (grants.length === 0) {
    throw new Error("intersectGrants requires at least one grant");
  }
  const [first, ...rest] = grants;
  return rest.reduce(intersectPair, intersectPair(first!, first!));
}

/**
 * True when `candidate` would RAISE any dimension above `ceiling` — a higher
 * level, a broader network mode, a tool family **outside the ceiling's own
 * allowance** (denied by the ceiling, or not among the families the ceiling
 * allows when it restricts to an explicit set), or a deny the ceiling makes that
 * the candidate drops. A raise is rejected fail-closed at the child-creation
 * endpoint (section 9.4), never clamped: requesting a tool the parent did not
 * itself hold is a widening, so it is refused before dispatch rather than
 * silently intersected down to nothing.
 */
export function raisesAbove(candidate: Grant, ceiling: Grant): boolean {
  if (LEVEL_RANK[candidate.level] > LEVEL_RANK[ceiling.level]) return true;
  if (NETWORK_RANK[candidate.network] > NETWORK_RANK[ceiling.network]) return true;
  const normalized = canonicalGrant(candidate);
  const bound = canonicalGrant(ceiling);
  for (const dimension of PERMISSION_DIMENSIONS) {
    const requested = candidate.enforcement?.[dimension];
    if (requested !== undefined && !enforcementAtLeast(requested, bound.enforcement[dimension])) return true;
  }
  const ceilingAllow = new Set(bound.tools.allow);
  if (normalized.tools.allow.some(tool => !ceilingAllow.has(tool))) return true;
  const candidateDeny = new Set(candidate.tools.deny);
  for (const denied of ceiling.tools.deny) {
    if (!candidateDeny.has(denied)) return true;
  }
  return false;
}

/**
 * The fully-normalized enforcement minima: every dimension present, in canonical
 * order, defaulting an absent dimension to `none`. Two grants that require the same
 * enforcement canonicalize identically regardless of which dimensions were spelled
 * out.
 */
export function canonicalEnforcement(
  enforcement: EnforcementMinima | undefined,
): Record<PermissionDimension, EnforcementLevel> {
  assertEnforcementMinima(enforcement);
  return Object.fromEntries(PERMISSION_DIMENSIONS.map(key => [key, enforcement?.[key] ?? "none"])) as Record<PermissionDimension, EnforcementLevel>;
}

/**
 * The canonical, normalized form of a grant: level, network, sorted+deduped tool
 * allow/deny and the fully-normalized enforcement minima, with a fixed key order.
 * It is the basis of the replay input hash (spec 6.1: "the full receiver-derived
 * effective grant, including normalized tools, network and enforcement minima"), so
 * two semantically-equal grants produce an identical canonical form.
 */
export interface CanonicalGrant {
  readonly level: GrantLevel;
  readonly network: NetworkMode;
  readonly tools: { readonly allow: readonly string[]; readonly deny: readonly string[] };
  readonly enforcement: Record<PermissionDimension, EnforcementLevel>;
}

/** Build the canonical, normalized form of a grant (spec 6.1). */
export function canonicalGrant(grant: Grant): CanonicalGrant {
  return {
    level: grant.level,
    network: grant.network,
    tools: {
      allow: uniqueSorted(grant.tools.allow.filter(tool => !grant.tools.deny.includes(tool))),
      deny: uniqueSorted(grant.tools.deny),
    },
    enforcement: canonicalEnforcement(grant.enforcement),
  };
}

/**
 * A deterministic canonical string for a grant, suitable as a component of the
 * replay input hash (spec 6.1). Equal grants produce equal strings; it never
 * depends on tool ordering, duplicate entries, or which enforcement dimensions were
 * spelled out. The field order is fixed by `canonicalGrant`'s literal.
 */
export function grantCanonicalString(grant: Grant): string {
  return JSON.stringify(canonicalGrant(grant));
}
