import { describe, expect, test } from "bun:test";
import { validate, formatErrors } from "../src/validate.ts";
import { SCHEMA_KEYS, type SchemaKey } from "../src/registry.ts";
import { loadFixture } from "../src/self-test.ts";
import { parseYaml } from "../src/load-yaml.ts";

describe("validate() accepts good and rejects bad for every schema", () => {
  for (const key of SCHEMA_KEYS) {
    test(`${key}: good fixture validates`, () => {
      const result = validate(key, loadFixture(key, "good"));
      if (!result.ok) {
        throw new Error(`${key} good fixture rejected: ${formatErrors(result.errors)}`);
      }
      expect(result.ok).toBe(true);
      expect(result.errors).toEqual([]);
    });

    test(`${key}: bad fixture fails`, () => {
      const result = validate(key, loadFixture(key, "bad"));
      expect(result.ok).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });
  }
});

describe("consumer-facing lookup uses the one literal spelling", () => {
  // The single literal spelling downstream packages rely on.
  test("validate('plugin', instance)", () => {
    const good = loadFixture("plugin", "good");
    expect(validate("plugin", good).ok).toBe(true);

    const bad = loadFixture("plugin", "bad");
    expect(validate("plugin", bad).ok).toBe(false);
  });
});

describe("validate() rejects an unknown schema key", () => {
  test("throws a clear error", () => {
    // Intentional unknown key; cast to exercise the runtime guard.
    expect(() => validate("not-a-schema" as SchemaKey, {})).toThrow(/Unknown schema key/);
  });
});

describe("YAML authored formats validate after parsing", () => {
  test("a parsed YAML plugin manifest validates", () => {
    const yaml = [
      "id: afw",
      "version: 0.1.0",
      "entrypoints:",
      "  - name: proof",
      "    path: entrypoints/proof",
      "    description: Count the lines in a file and verify the result deterministically.",
      "packs:",
      "  - id: proof",
      "    enabledByDefault: true",
      "mcp: mcp.afw.yaml",
      "hooks: hooks.afw.yaml",
      "license: Apache-2.0",
      "",
    ].join("\n");
    const parsed = parseYaml(yaml);
    expect(validate("plugin", parsed).ok).toBe(true);
  });
});
