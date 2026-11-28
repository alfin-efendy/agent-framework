// Trusted project policy (spec section 9.4).
//
// Project policy lives in a repository file, `afw.policy.yaml`, read **once by
// the supervisor at start** and **not writable by workers** (the worker's
// filesystem view is read-only over the repository, section 9.6). It is never
// taken from a caller-supplied argument; a CLI/MCP request may only *narrow* the
// resolved grant, never substitute a different policy or raise it.

import { readFileSync } from "node:fs";
import { parseYaml } from "@afw/schemas";
import type { Grant, GrantLevel, NetworkMode } from "./grant.ts";

const LEVELS: readonly GrantLevel[] = ["read-only", "workspace-write", "full"];
const NETWORK_MODES: readonly NetworkMode[] = ["off", "broker-only", "on"];

function asStringArray(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
    throw new Error(`afw.policy.yaml: ${field} must be an array of strings`);
  }
  return value as string[];
}

/** Parse an already-read policy document into a validated `Grant`. */
export function parseProjectPolicy(doc: unknown): Grant {
  if (typeof doc !== "object" || doc === null) {
    throw new Error("afw.policy.yaml must be a mapping with a grant");
  }
  const record = doc as Record<string, unknown>;
  const level = record["level"];
  if (typeof level !== "string" || !LEVELS.includes(level as GrantLevel)) {
    throw new Error(
      `afw.policy.yaml: level must be one of ${LEVELS.join(", ")}`,
    );
  }
  const network = record["network"] ?? "broker-only";
  if (typeof network !== "string" || !NETWORK_MODES.includes(network as NetworkMode)) {
    throw new Error(
      `afw.policy.yaml: network must be one of ${NETWORK_MODES.join(", ")}`,
    );
  }
  const toolsRaw = (record["tools"] ?? {}) as Record<string, unknown>;
  return {
    level: level as GrantLevel,
    tools: {
      allow: asStringArray(toolsRaw["allow"], "tools.allow"),
      deny: asStringArray(toolsRaw["deny"], "tools.deny"),
    },
    network: network as NetworkMode,
  };
}

/**
 * Read and parse the trusted on-disk project policy. The supervisor calls this
 * once at run start; the returned grant is the project-policy input to the grant
 * intersection. A missing or malformed file fails closed.
 */
export function readProjectPolicy(policyPath: string): Grant {
  let text: string;
  try {
    text = readFileSync(policyPath, "utf8");
  } catch (err) {
    throw new Error(
      `project policy file ${policyPath} could not be read (${
        (err as Error).message
      }); the supervisor fails closed without a trusted policy`,
    );
  }
  return parseProjectPolicy(parseYaml(text));
}
