import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { loadFixture, validate } from "@afw/schemas";
import { parseProjectPolicy } from "../src/permissions/policy.ts";
import { enforcementMeetsAll, grantCanonicalString, intersectGrants, raisesAbove, readOnlyGrant } from "../src/permissions/grant.ts";

test("the shipped policy retains every required guarantee through admission, serialization and hashing", () => {
  const fixture = loadFixture("grant", "good");
  expect(validate("grant", fixture).ok).toBe(true);
  const policy = parseProjectPolicy(fixture);
  const grant = intersectGrants([policy, policy]);
  expect(grant.enforcement).toEqual(policy.enforcement);
  expect(enforcementMeetsAll(undefined, { write: "os-sandbox" })).toBe(false);
  expect(enforcementMeetsAll(grant.enforcement, policy.enforcement)).toBe(true);
  const serialized = grantCanonicalString(grant);
  expect(validate("grant", JSON.parse(serialized)).ok).toBe(true);
  const weakened = { ...grant, enforcement: { ...grant.enforcement, write: "none" as const } };
  const digest = (s: string) => createHash("sha256").update(s).digest("hex");
  expect(digest(serialized)).not.toBe(digest(grantCanonicalString(weakened)));
  expect(raisesAbove(weakened, grant)).toBe(true);
  const { enforcement, ...inherited } = grant;
  expect(raisesAbove(inherited, grant)).toBe(false);
  expect(validate("grant", readOnlyGrant()).ok).toBe(true);
  const unknown = { ...policy, enforcement: { unrecognized: "os-sandbox" } };
  expect(validate("grant", unknown).ok).toBe(false);
  expect(() => parseProjectPolicy(unknown)).toThrow();
  for (const malformed of [{ tools: "bad" }, { tools: { allow: [""] } }, { unrecognized: true }]) {
    expect(() => parseProjectPolicy({ level: "read-only", ...malformed })).toThrow();
  }
  expect(() => intersectGrants([unknown as typeof policy])).toThrow();
});

test("singleton intersection, comparison, and hashing apply deny before allow", () => {
  const ceiling = { ...readOnlyGrant(), tools: { allow: ["inspect"], deny: ["edit"] } };
  const redundant = { ...ceiling, tools: { allow: ["inspect", "edit", "inspect"], deny: ["edit"] } };
  expect(intersectGrants([redundant])).toEqual(ceiling);
  expect(raisesAbove(redundant, ceiling)).toBe(false);
  expect(grantCanonicalString(redundant)).toBe(grantCanonicalString(ceiling));
});
