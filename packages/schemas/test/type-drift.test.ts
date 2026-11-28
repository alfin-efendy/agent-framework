import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { checkDrift } from "../src/check-type-drift.ts";
import {
  GENERATED_DIR,
  ROOT_TYPE_NAMES,
  generatedFileName,
} from "../src/generate-types.ts";
import { SCHEMA_KEYS } from "../src/registry.ts";

describe("generated TypeScript types match a fresh generation", () => {
  test("no drift: committed generated types equal a regeneration", async () => {
    const result = await checkDrift();
    const problems = result.entries.filter((e) => e.status !== "ok");
    expect(problems.map((e) => `${e.file}: ${e.status}`)).toEqual([]);
    expect(result.ok).toBe(true);
  });

  test("a generated module is committed for every schema", () => {
    for (const key of SCHEMA_KEYS) {
      const path = join(GENERATED_DIR, generatedFileName(key));
      expect(existsSync(path)).toBe(true);
    }
  });

  test("a root type name is defined for every schema", () => {
    for (const key of SCHEMA_KEYS) {
      expect(ROOT_TYPE_NAMES[key]).toBeTruthy();
    }
    expect(Object.keys(ROOT_TYPE_NAMES).length).toBe(15);
  });
});
