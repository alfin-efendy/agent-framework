import { describe, expect, test } from "bun:test";
import { validate } from "../src/validate.ts";
import { SCHEMA_KEYS, createConfiguredAjv } from "../src/registry.ts";
import { loadFixture } from "../src/self-test.ts";

describe("unevaluated properties are rejected for every schema", () => {
  for (const key of SCHEMA_KEYS) {
    test(`${key}: a surplus top-level property is rejected`, () => {
      const good = loadFixture(key, "good") as Record<string, unknown>;
      const withExtra = { ...good, __unexpected__: true };
      const result = validate(key, withExtra);
      expect(result.ok).toBe(false);
      expect(
        result.errors.some((e) => e.keyword === "unevaluatedProperties"),
      ).toBe(true);
    });
  }
});

describe("strict mode rejects unknown keywords in a schema", () => {
  test("the production registry configuration rejects an unknown keyword", () => {
    // Routed through the production AJV configuration (createConfiguredAjv), so
    // this regression would fire if the production strict setting ever changed.
    const ajv = createConfiguredAjv();
    expect(() =>
      ajv.compile({
        type: "object",
        // `notAKeyword` is not a known JSON Schema keyword; strict mode throws.
        notAKeyword: true,
        properties: { a: { type: "string" } },
      } as unknown as Record<string, unknown>),
    ).toThrow();
  });
});
