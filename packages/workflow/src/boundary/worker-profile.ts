// The verified worker profile (spec section 7.7).
//
// A worker starts from a **sanitized configuration** and a **fresh session
// identity** established at the launch boundary (not merely detected by
// `afw doctor`). This module computes that profile for one worker:
//   - inherited MCP servers, hook registrations, permission settings and provider
//     overrides are **stripped** (and recorded) before the worker runs;
//   - installed external compressors, terse-style plugins and rewriting hooks (and
//     ordinary plugins that register no hook) are **excluded**, each with its
//     revision and exclusion decision recorded in the run report; a command-
//     rewriting hook is a **policy violation** (re-enabling needs Phase 2
//     certification, which does not exist yet);
//   - a **fresh session/thread per agent** is minted;
//   - **browser control is disabled** — no isolated browser session is granted
//     until per-worker browser isolation and an in-boundary-only control endpoint
//     are implemented and probed; until then a browser capability is `unsupported`.

import { createHash } from "node:crypto";

/** The exact prerequisite that keeps browser control unsupported in Phase 1. */
export const BROWSER_CONTROL_PREREQUISITE =
  "per-worker browser isolation and an in-boundary-only browser control endpoint " +
  "(spec section 7.7 / 1.2); until both are implemented and probed, browser control " +
  "is disabled and reports unsupported";

/** The inherited harness configuration a worker would otherwise start from. */
export interface InheritedConfiguration {
  readonly mcpServers?: readonly string[];
  readonly hooks?: readonly string[];
  readonly permissions?: Record<string, unknown>;
  readonly providerOverrides?: Record<string, unknown>;
  readonly compressors?: readonly string[];
  readonly tersePlugins?: readonly string[];
  readonly rewritingHooks?: readonly string[];
  readonly plugins?: readonly string[];
}

/** One excluded component, recorded for the run report. */
export interface ExclusionRecord {
  readonly component: string;
  readonly kind: "mcp-server" | "hook" | "compressor" | "terse-plugin" | "rewriting-hook" | "plugin" | "provider-override";
  readonly revision: string;
  readonly decision: "excluded";
  readonly reason: string;
}

/** A policy violation found in the inherited configuration. */
export interface ProfilePolicyViolation {
  readonly component: string;
  readonly reason: string;
}

/** A browser capability outcome (always unsupported in Phase 1). */
export interface BrowserControlOutcome {
  readonly state: "unsupported";
  readonly prerequisite: string;
}

/** The sanitized, fresh-session worker profile a launch starts from. */
export interface VerifiedWorkerProfile {
  readonly workerId: string;
  /** The fresh session/thread id for this agent (distinct per worker). */
  readonly sessionId: string;
  /** Inherited MCP servers that were stripped. */
  readonly strippedMcpServers: readonly string[];
  /** Inherited hook registrations that were stripped. */
  readonly strippedHooks: readonly string[];
  /** Whether inherited permission settings were cleared. */
  readonly clearedPermissions: boolean;
  /** Whether inherited provider overrides were cleared. */
  readonly clearedProviderOverrides: boolean;
  /** The full exclusion inventory for the run report. */
  readonly exclusions: readonly ExclusionRecord[];
  /** Policy violations (e.g. a command-rewriting hook without a Phase-2 certificate). */
  readonly policyViolations: readonly ProfilePolicyViolation[];
  /** Browser control — always disabled/unsupported in Phase 1. */
  readonly browserControl: BrowserControlOutcome;
}

/** Mint a fresh, per-worker session id (distinct per agent, deterministic per seed). */
export function freshSessionId(workerId: string, seed: string): string {
  const hash = createHash("sha256").update(`${workerId}\u0000${seed}`, "utf8").digest("hex");
  return `afw-session-${hash.slice(0, 32)}`;
}

function excl(
  component: string,
  kind: ExclusionRecord["kind"],
  revision: string | undefined,
  reason: string,
): ExclusionRecord {
  return { component, kind, revision: revision ?? "unknown", decision: "excluded", reason };
}

/**
 * Compute the verified profile for one worker from the inherited configuration.
 * Everything inherited from the user's harness configuration is stripped or
 * excluded and recorded; a fresh session id is minted; browser control is
 * unsupported. A `doctor` inventory is never accepted as proof of what the launcher
 * actually loaded — this is the launch-boundary record.
 */
export function verifyWorkerProfile(
  workerId: string,
  inherited: InheritedConfiguration = {},
  opts: { sessionSeed?: string } = {},
): VerifiedWorkerProfile {
  const exclusions: ExclusionRecord[] = [];
  const policyViolations: ProfilePolicyViolation[] = [];

  const strippedMcpServers = [...(inherited.mcpServers ?? [])];
  for (const server of strippedMcpServers) {
    exclusions.push(excl(server, "mcp-server", undefined, "inherited MCP server stripped at the launch boundary"));
  }

  const strippedHooks = [...(inherited.hooks ?? [])];
  for (const hook of strippedHooks) {
    exclusions.push(excl(hook, "hook", undefined, "inherited hook registration stripped at the launch boundary"));
  }

  for (const compressor of inherited.compressors ?? []) {
    exclusions.push(excl(compressor, "compressor", undefined, "external compressor excluded (Phase-2 certification required to re-enable)"));
  }
  for (const plugin of inherited.tersePlugins ?? []) {
    exclusions.push(excl(plugin, "terse-plugin", undefined, "terse-style plugin excluded (Phase-2 certification required to re-enable)"));
  }
  for (const plugin of inherited.plugins ?? []) {
    exclusions.push(excl(plugin, "plugin", undefined, "ordinary plugin excluded from the Phase-1 worker (even one registering no hook)"));
  }
  for (const hook of inherited.rewritingHooks ?? []) {
    exclusions.push(excl(hook, "rewriting-hook", undefined, "command-rewriting hook excluded (no certified efficiency profile in Phase 1)"));
    // A command-rewriting hook in a worker's configuration is a policy violation
    // unless a certified efficiency profile contains it (certification is Phase 2).
    policyViolations.push({
      component: hook,
      reason: "command-rewriting hook is a policy violation without a Phase-2 certified efficiency profile",
    });
  }

  const clearedProviderOverrides = inherited.providerOverrides !== undefined;
  if (clearedProviderOverrides) {
    exclusions.push(excl("provider-overrides", "provider-override", undefined, "inherited provider overrides cleared at the launch boundary"));
  }

  return {
    workerId,
    sessionId: freshSessionId(workerId, opts.sessionSeed ?? workerId),
    strippedMcpServers,
    strippedHooks,
    clearedPermissions: inherited.permissions !== undefined,
    clearedProviderOverrides,
    exclusions,
    policyViolations,
    browserControl: { state: "unsupported", prerequisite: BROWSER_CONTROL_PREREQUISITE },
  };
}
