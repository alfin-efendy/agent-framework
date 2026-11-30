// Author-schema well-formedness, host validation and portable-dialect adaptation
// (spec 3.2, 4.3). The well-formedness check and validation are offline; the
// adaptation is deterministic and lossy-but-safe (it may only weaken the
// provider-side constraint, because the host re-validates against the ORIGINAL
// author schema).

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

describe("portable-dialect adaptation (spec 3.2, 4.3)", () => {
  test("a boolean schema passes through with nothing dropped", () => {
    expect(adaptToPortableDialect(true)).toEqual({ schema: true, dropped: [] });
  });

  test("supported keywords are kept; unsupported keywords are dropped and reported", () => {
    const authored = {
      type: "object",
      properties: {
        name: { type: "string", minLength: 1 },
        ref: { $ref: "#/$defs/thing" },
      },
      required: ["name"],
      $defs: { thing: { type: "string" } },
      unevaluatedProperties: false,
    };
    const { schema, dropped } = adaptToPortableDialect(authored);
    const obj = schema as Record<string, unknown>;
    expect(obj["type"]).toBe("object");
    expect(obj["required"]).toEqual(["name"]);
    expect(obj["$defs"]).toBeUndefined();
    expect(obj["unevaluatedProperties"]).toBeUndefined();
    const props = obj["properties"] as Record<string, unknown>;
    expect(props["name"]).toEqual({ type: "string", minLength: 1 });
    // The nested $ref is dropped and its path recorded.
    expect(props["ref"]).toEqual({});
    expect(dropped).toContain("/properties/ref/$ref");
    expect(dropped).toContain("/$defs");
    expect(dropped).toContain("/unevaluatedProperties");
  });

  test("it recurses into array combinators and items", () => {
    const authored = {
      type: "array",
      items: { type: "object", properties: { a: { const: 1 } }, patternProperties: { "^x": { type: "number" } } },
      anyOf: [{ type: "null" }, { if: {}, then: {} }],
    };
    const { schema, dropped } = adaptToPortableDialect(authored);
    const obj = schema as Record<string, unknown>;
    const items = obj["items"] as Record<string, unknown>;
    expect(items["patternProperties"]).toBeUndefined();
    expect(dropped).toContain("/items/patternProperties");
    expect(dropped).toContain("/anyOf/1/if");
    expect(dropped).toContain("/anyOf/1/then");
  });

  test("it is deterministic: same input, same adapted schema and same dropped order", () => {
    const authored = { type: "object", properties: { a: { $ref: "#/a" } }, if: {}, $id: "x" };
    const first = adaptToPortableDialect(authored);
    const second = adaptToPortableDialect(authored);
    expect(first).toEqual(second);
  });

  test("a non-object, non-boolean schema becomes an accept-all object, whole node dropped", () => {
    expect(adaptToPortableDialect(42 as unknown)).toEqual({ schema: {}, dropped: ["/"] });
  });
});
