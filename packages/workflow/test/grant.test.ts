// Grant algebra (spec 7.6, 6.1): the grant type, intersection, the per-permission
// enforcement minima (`none < tool-policy < os-sandbox`) with the strongest-
// required rule, and the canonicalisation that feeds the replay input hash. All
// pure and deterministic; the shapes agree with `grant.schema.json`, checked at the
// wave-1 gate.

import { describe, expect, test } from "bun:test";
import {
  intersectPair,
  intersectGrants,
  raisesAbove,
  readOnlyGrant,
  workspaceWriteGrant,
  strongestEnforcement,
  enforcementAtLeast,
  strongestRequiredEnforcement,
  enforcementMeetsAll,
  canonicalEnforcement,
  canonicalGrant,
  grantCanonicalString,
  PERMISSION_DIMENSIONS,
  type Grant,
  type EnforcementMinima,
} from "../src/index.ts";

const FULL: Grant = { level: "full", tools: { allow: [], deny: [] }, network: "on" };

describe("intersection narrows privilege (spec 7.6)", () => {
  test("level, network, allow and deny all narrow, never widen", () => {
    const a: Grant = { level: "full", tools: { allow: ["x", "y"], deny: ["z"] }, network: "on" };
    const b: Grant = { level: "workspace-write", tools: { allow: ["y"], deny: ["w"] }, network: "broker-only" };
    const r = intersectPair(a, b);
    expect(r.level).toBe("workspace-write");
    expect(r.network).toBe("broker-only");
    expect(r.tools.allow).toEqual(["y"]); // only a family both allow and neither denies
    expect(r.tools.deny).toEqual(["w", "z"]); // union of denies, sorted
  });

  test("raisesAbove rejects a widening request fail-closed", () => {
    expect(raisesAbove(FULL, readOnlyGrant())).toBe(true);
    expect(raisesAbove(readOnlyGrant(), FULL)).toBe(false);
  });
});

describe("enforcement ranking (none < tool-policy < os-sandbox)", () => {
  test("strongestEnforcement takes the higher rank", () => {
    expect(strongestEnforcement("none", "tool-policy")).toBe("tool-policy");
    expect(strongestEnforcement("tool-policy", "os-sandbox")).toBe("os-sandbox");
    expect(strongestEnforcement("os-sandbox", "tool-policy")).toBe("os-sandbox");
  });

  test("enforcementAtLeast: a tool-policy denial cannot attest to OS enforcement", () => {
    expect(enforcementAtLeast("tool-policy", "os-sandbox")).toBe(false);
    expect(enforcementAtLeast("os-sandbox", "tool-policy")).toBe(true);
    expect(enforcementAtLeast("os-sandbox", "os-sandbox")).toBe(true);
    expect(enforcementAtLeast("none", "none")).toBe(true);
  });
});

describe("strongest-required enforcement minima (spec 7.6)", () => {
  test("per dimension, the requirement ratchets UP across inputs", () => {
    const required = strongestRequiredEnforcement([
      { filesystem: "tool-policy", network: "none" },
      { filesystem: "os-sandbox", tool: "tool-policy" },
    ]);
    expect(required).toEqual({ filesystem: "os-sandbox", tool: "tool-policy" });
  });

  test("absent and `none` entries impose no requirement; all-empty yields undefined", () => {
    expect(strongestRequiredEnforcement([undefined, { network: "none" }])).toBeUndefined();
    expect(strongestRequiredEnforcement([])).toBeUndefined();
  });

  test("enforcementMeetsAll: an absent observation fails a required dimension", () => {
    const required: EnforcementMinima = { filesystem: "os-sandbox" };
    expect(enforcementMeetsAll({ filesystem: "tool-policy" }, required)).toBe(false);
    expect(enforcementMeetsAll({ filesystem: "os-sandbox" }, required)).toBe(true);
    expect(enforcementMeetsAll(undefined, required)).toBe(false);
    expect(enforcementMeetsAll(undefined, undefined)).toBe(true);
  });
});

describe("intersection ratchets enforcement UP while narrowing privilege", () => {
  test("the required minimum is the strongest input, the privilege the weakest", () => {
    const a: Grant = {
      level: "full", tools: { allow: [], deny: [] }, network: "on",
      enforcement: { filesystem: "tool-policy" },
    };
    const b: Grant = {
      level: "workspace-write", tools: { allow: [], deny: [] }, network: "broker-only",
      enforcement: { filesystem: "os-sandbox", network: "tool-policy" },
    };
    const r = intersectPair(a, b);
    expect(r.level).toBe("workspace-write"); // privilege narrows down
    expect(r.enforcement).toEqual({ filesystem: "os-sandbox", network: "tool-policy" }); // requirement up
  });

  test("intersecting grants without enforcement leaves it absent", () => {
    const r = intersectGrants([readOnlyGrant(), workspaceWriteGrant()]);
    expect(r.enforcement).toBeUndefined();
  });
});

describe("canonicalisation for the replay hash (spec 6.1)", () => {
  test("canonicalEnforcement fills every dimension, defaulting to none", () => {
    expect(canonicalEnforcement(undefined)).toEqual({
      delegation: "none", filesystem: "none", network: "none", tool: "none", write: "none",
    });
    expect(canonicalEnforcement({ tool: "tool-policy" })).toEqual({
      delegation: "none", filesystem: "none", network: "none", tool: "tool-policy", write: "none",
    });
  });

  test("equal grants canonicalize identically regardless of tool order or duplicates", () => {
    const g1: Grant = {
      level: "workspace-write",
      tools: { allow: ["b", "a", "a"], deny: ["z"] },
      network: "broker-only",
      enforcement: { filesystem: "os-sandbox" },
    };
    const g2: Grant = {
      level: "workspace-write",
      tools: { allow: ["a", "b"], deny: ["z"] },
      network: "broker-only",
      enforcement: { filesystem: "os-sandbox" },
    };
    expect(grantCanonicalString(g1)).toBe(grantCanonicalString(g2));
    expect(canonicalGrant(g1).tools.allow).toEqual(["a", "b"]);
  });

  test("a different enforcement minimum changes the canonical string", () => {
    const base: Grant = { level: "read-only", tools: { allow: [], deny: [] }, network: "off" };
    const withFs: Grant = { ...base, enforcement: { filesystem: "os-sandbox" } };
    expect(grantCanonicalString(base)).not.toBe(grantCanonicalString(withFs));
  });

  test("the public schema and runtime agree on every enforcement permission", () => {
    expect([...PERMISSION_DIMENSIONS]).toEqual(["delegation", "filesystem", "network", "tool", "write"]);
  });
});
