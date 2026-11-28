// The three proof tool contracts (spec section 7), declared once on the MCP kit.
//
// A fixture server built on `@afw/mcp-kit` proves the kit end to end over a real
// MCP transport. Each tool is declared as a `ToolContract`, so the registry is the
// single source for the MCP tool list, the computed annotations and the mandatory
// server instructions. The handlers (in `app.ts`) turn each call into a kit
// `Outcome` validated against `@afw/schemas`.
//
//   - proof_ping    — returns a sentinel token and a SHA-256 over it as verified
//                     evidence (the evidence path).
//   - proof_fail    — always returns the kit error envelope with a concrete
//                     remediation (the failure path and envelope validation).
//   - proof_catalog — reads a provided catalog.json and returns its exact bytes as
//                     evidence, a fourth catalog reader for the byte-parity check.

import type { ToolContract } from "@afw/mcp-kit";

/**
 * The fixed sentinel token `proof_ping` returns. It is a first-party, non-secret
 * constant; the SHA-256 the tool carries alongside it is computed over this exact
 * string, so a caller can recompute and confirm the evidence end to end.
 */
export const PROOF_PING_SENTINEL = "afw-proof-ping-sentinel";

/** `proof_ping`: the evidence path. Returns the sentinel plus a SHA-256 over it. */
export const proofPingContract: ToolContract = {
  name: "proof_ping",
  title: "Proof ping",
  summary:
    "Return a fixed sentinel token and a SHA-256 over it as verified evidence, proving the kit's evidence path end to end.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  effects: ["read"],
  outcomeKind: "evidence",
};

/**
 * `proof_fail`: the failure path. Always returns the kit error envelope with a
 * concrete, non-empty remediation, proving envelope validation over the wire. Its
 * declared `outcomeKind` describes the intended success shape; the handler never
 * takes that path — it exists to exercise the failure path deterministically.
 */
export const proofFailContract: ToolContract = {
  name: "proof_fail",
  title: "Proof fail",
  summary:
    "Always return the kit error envelope with a concrete remediation, proving the failure path and envelope validation over the wire.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  effects: ["read"],
  outcomeKind: "evidence",
};

/**
 * `proof_catalog`: the fourth catalog reader. Reads the catalog.json selected by
 * the server's trusted installation configuration (never a caller-supplied path)
 * and returns its byte-parity digest and bytes as evidence, so the catalog
 * byte-parity check (spec section 12) has an MCP-served reader alongside the
 * runtime, the bundled script and direct file reading. It takes no arguments, so a
 * caller can never steer it at an arbitrary local file.
 */
export const proofCatalogContract: ToolContract = {
  name: "proof_catalog",
  title: "Proof catalog",
  summary:
    "Return the installed target's configured catalog.json as byte-parity evidence, a fourth catalog reader for the byte-parity check.",
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  effects: ["read"],
  outcomeKind: "evidence",
};

/** The three proof contracts in declaration order. */
export const PROOF_CONTRACTS: readonly ToolContract[] = [
  proofPingContract,
  proofFailContract,
  proofCatalogContract,
];

/** The names of the three proof tools, in declaration order. */
export const PROOF_TOOL_NAMES: readonly string[] = PROOF_CONTRACTS.map((c) => c.name);
