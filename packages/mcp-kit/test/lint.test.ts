import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  lintContract,
  lintInputSchema,
  lintSchema,
  lintToolName,
  main as runLint,
} from "../src/lint.ts";
import {
  CLEAN_DIR,
  FAILING_DIR,
  listFixtures,
  readFixture,
} from "./fixtures.ts";

describe("the portable schema-dialect lint", () => {
  test("every clean contract passes the lint", () => {
    for (const file of listFixtures(CLEAN_DIR)) {
      const contract = readFixture(CLEAN_DIR, file);
      expect(lintContract(contract as Record<string, unknown>)).toEqual([]);
    }
  });

  test("a non-portable keyword is caught", () => {
    const bad = readFixture(FAILING_DIR, "contract-nonportable-keyword.json");
    const violations = lintContract(bad as Record<string, unknown>);
    expect(violations.length).toBeGreaterThan(0);
    expect(violations.some((v) => v.token === "oneOf")).toBe(true);
  });

  test("an illegal tool-name character is caught", () => {
    const bad = readFixture(FAILING_DIR, "contract-illegal-name.json");
    const violations = lintContract(bad as Record<string, unknown>);
    expect(violations.some((v) => v.path === "#/name")).toBe(true);
    expect(lintToolName("Bad-Name").length).toBe(1);
    expect(lintToolName("good_name_1")).toEqual([]);
  });

  test("an allowed keyword with a malformed value is caught (string-valued required)", () => {
    const bad = readFixture(FAILING_DIR, "contract-invalid-required.json");
    const violations = lintContract(bad as Record<string, unknown>);
    expect(violations.some((v) => v.path.endsWith("/required"))).toBe(true);
    // The keyword itself is on the allow-list; it is the value that is wrong.
    expect(
      lintSchema({ type: "object", required: "path" }).some((v) =>
        v.message.includes('"required" must be an array'),
      ),
    ).toBe(true);
    // A duplicate in a well-typed required array is also flagged.
    expect(
      lintSchema({ type: "object", required: ["a", "a"] }).some((v) =>
        v.message.includes("more than once"),
      ),
    ).toBe(true);
    // A non-integer bound is rejected.
    expect(
      lintSchema({ type: "object", properties: { s: { type: "string", minLength: "1" } } }).some(
        (v) => v.message.includes("non-negative integer"),
      ),
    ).toBe(true);
  });

  test("nested non-portable keywords are caught recursively", () => {
    const schema = {
      type: "object",
      properties: {
        nested: {
          type: "object",
          properties: { x: { type: "string" } },
          unevaluatedProperties: false,
        },
      },
    };
    const violations = lintSchema(schema);
    expect(violations.some((v) => v.token === "unevaluatedProperties")).toBe(true);
  });

  test("a non-object root input schema is rejected", () => {
    const violations = lintInputSchema({ type: "string" });
    expect(violations.some((v) => v.message.includes("object schema"))).toBe(true);
  });

  test("a union type list is rejected as non-portable", () => {
    const violations = lintSchema({ type: ["string", "null"] });
    expect(violations.some((v) => v.path.endsWith("/type"))).toBe(true);
  });
});

describe("the lint CLI", () => {
  test("returns 0 over the clean corpus", () => {
    expect(runLint([CLEAN_DIR])).toBe(0);
  });

  test("returns 0 with no arguments (default clean corpus)", () => {
    expect(runLint([])).toBe(0);
  });

  test("returns 1 over a failing contract fixture", () => {
    const file = join(FAILING_DIR, "contract-nonportable-keyword.json");
    expect(runLint([file])).toBe(1);
  });

  test("returns 1 over an illegal-name contract fixture", () => {
    const file = join(FAILING_DIR, "contract-illegal-name.json");
    expect(runLint([file])).toBe(1);
  });

  test("returns 1 over a malformed-keyword-value contract fixture", () => {
    const file = join(FAILING_DIR, "contract-invalid-required.json");
    expect(runLint([file])).toBe(1);
  });
});
