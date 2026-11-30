// Author-schema well-formedness, host validation and portable-dialect adaptation
// (spec 3.2, 4.3). The well-formedness check and validation are offline; the
// adaptation preserves all assertions or declines the native rung.

import { describe, expect, test } from "bun:test";
import {
  checkAuthorSchemaWellFormed,
  assertAuthorSchemaValid,
  validateAgainstAuthorSchema,
  adaptToPortableDialect,
} from "../src/index.ts";

describe("well-formedness (spec 3.2; non-throwing counterpart of the assertion)", () => {
  test("a boolean schema and a valid object schema are well formed", () => {
    expect(checkAuthorSchemaWellFormed(true).ok).toBe(true);
    expect(checkAuthorSchemaWellFormed(false).ok).toBe(true);
    expect(checkAuthorSchemaWellFormed({ type: "object", properties: { a: { type: "string" } } }).ok).toBe(true);
  });

  test("an uncompilable schema is reported, not thrown", () => {
    const result = checkAuthorSchemaWellFormed({ type: "not-a-type" });
    expect(result.ok).toBe(false);
    expect(typeof result.error).toBe("string");
    // The throwing assertion still throws on the same input.
    expect(() => assertAuthorSchemaValid({ type: "not-a-type" })).toThrow();
  });
});

describe("host validation is unchanged (regression, spec 3.2 / F11)", () => {
  test("a coercible string satisfies an integer schema", () => {
    const r = validateAgainstAuthorSchema({ type: "integer" }, "7");
    expect(r.ok).toBe(true);
    expect(r.value).toBe(7);
  });
});

describe("isolated synchronous author validation", () => {
  test("async validators fail preflight and cannot admit an invalid output", () => {
    const schema = { $async: true, type: "integer" };
    expect(checkAuthorSchemaWellFormed(schema).ok).toBe(false);
    expect(validateAgainstAuthorSchema(schema, "invalid").ok).toBe(false);
  });

  test("each resource resolves references within its own authored document", () => {
    for (const type of ["string", "integer", "string"]) {
      const schema = { $id: "urn:afw:test", $defs: { local: { type } }, $ref: "#/$defs/local" };
      expect(checkAuthorSchemaWellFormed(schema).ok).toBe(true);
      expect(validateAgainstAuthorSchema(JSON.parse(JSON.stringify(schema)), "abc").ok).toBe(type === "string");
    }
  });
});

describe("portable-dialect adaptation", () => {
  test("portable assertions remain equivalent after dropping unused resources", () => {
    const author = { type: "object", properties: { value: { not: { const: 5 } } },
      required: ["value"], additionalProperties: false, $defs: { unused: { type: "number" } } };
    const result = adaptToPortableDialect(author);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected a portable schema");
    expect(result.dropped).toEqual(["/$defs"]);
    for (const value of [{ value: 4 }, { value: 5 }, { other: 7 }, null]) {
      expect(validateAgainstAuthorSchema(result.schema, value).ok).toBe(validateAgainstAuthorSchema(author, value).ok);
    }
    expect(adaptToPortableDialect(false)).toEqual({ ok: true, schema: false, dropped: [] });
  });

  test("local references preserve both sides of not and oneOf", () => {
    const ref = { $ref: "#/$defs/value" };
    for (const expression of [{ not: ref }, { oneOf: [ref, { const: false }] }]) {
      const original = { $defs: { value: { type: "number" } }, ...expression };
      const native = adaptToPortableDialect(original);
      if (!native.ok) throw new Error("expected a portable local definition");
      for (const value of ["text", null, false, 7]) {
        expect(validateAgainstAuthorSchema(native.schema, value).ok).toBe(validateAgainstAuthorSchema(original, value).ok);
      }
    }
  });

  test("unrepresentable assertions yield no native schema", () => {
    const original = { type: "object", patternProperties: { "^x": { type: "integer" } }, additionalProperties: false };
    expect(validateAgainstAuthorSchema(original, { x: 5 }).ok).toBe(true);
    const result = adaptToPortableDialect(original);
    expect(result.ok).toBe(false);
    expect("schema" in result).toBe(false);
    expect(adaptToPortableDialect(original)).toEqual(result);
    expect(adaptToPortableDialect(42).ok).toBe(false);
  });
});
