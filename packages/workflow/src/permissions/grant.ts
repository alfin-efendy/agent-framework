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

/** The three grant levels, ordered least to most privileged. */
export type GrantLevel = "read-only" | "workspace-write" | "full";

/** The network restriction of a grant. */
export type NetworkMode = "off" | "broker-only" | "on";

/** The tool allow/deny restriction of a grant. */
export interface ToolRestriction {
  /** Allowed tool families (explicit empty array when none are added). */
  readonly allow: readonly string[];
  /** Denied tool families (explicit empty array when none are removed). */
  readonly deny: readonly string[];
}

/** A grant: a level plus the tool and network restrictions of section 9.6. */
export interface Grant {
  readonly level: GrantLevel;
  readonly tools: ToolRestriction;
  readonly network: NetworkMode;
}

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
  return {
    level: minLevel(a.level, b.level),
    tools: { allow, deny },
    network: minNetwork(a.network, b.network),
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
  return grants.reduce((acc, g) => intersectPair(acc, g));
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
  const ceilingDeny = new Set(ceiling.tools.deny);
  const ceilingAllow = new Set(ceiling.tools.allow);
  // When the ceiling restricts tools to an explicit allow-list, a requested
  // family must be within it; when the ceiling adds no explicit families, any
  // explicitly requested family is above the parent's own allowance. Either way
  // a family the ceiling denies is a raise.
  const ceilingRestricts = ceiling.tools.allow.length > 0;
  for (const allowed of candidate.tools.allow) {
    if (ceilingDeny.has(allowed)) return true;
    if (ceilingRestricts && !ceilingAllow.has(allowed)) return true;
    if (!ceilingRestricts) return true;
  }
  const candidateDeny = new Set(candidate.tools.deny);
  for (const denied of ceiling.tools.deny) {
    if (!candidateDeny.has(denied)) return true;
  }
  return false;
}
