// Trusted project policy (spec section 9.4).
//
// Project policy lives in a repository file, `afw.policy.yaml`, read **once by
// the supervisor at start** and **not writable by workers** (the worker's
// filesystem view is read-only over the repository, section 9.6). It is never
// taken from a caller-supplied argument; a CLI/MCP request may only *narrow* the
// resolved grant, never substitute a different policy or raise it.

import { readFileSync } from "node:fs";
import { formatErrors, parseYaml, validate } from "@afw/schemas";
import type { Grant } from "./grant.ts";

function mapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Fill only omitted shorthand fields, then validate the complete policy as a grant. */
export function parseProjectPolicy(doc: unknown): Grant {
  if (!mapping(doc)) throw new Error("afw.policy.yaml must be a grant mapping");
  const tools = Object.hasOwn(doc, "tools") ? doc.tools : {};
  if (!mapping(tools)) throw new Error("afw.policy.yaml tools must be a mapping");
  const grant: unknown = { network: "broker-only", ...doc, tools: { allow: [], deny: [], ...tools } };
  const result = validate("grant", grant);
  if (!result.ok) throw new Error("Invalid grant in afw.policy.yaml: " + formatErrors(result.errors));
  return grant as Grant;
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
