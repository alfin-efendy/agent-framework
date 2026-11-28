import { describe, expect, test } from "bun:test";
import { runSelfTest, selfTestOne } from "../src/self-test.ts";
import { SCHEMA_KEYS } from "../src/registry.ts";

describe("every schema's known-good / known-bad self-test passes", () => {
  test("the aggregate self-test is green", () => {
    const result = runSelfTest();
    const failing = result.entries.filter((e) => !e.ok);
    expect(failing.map((e) => `${e.key}: ${e.detail}`)).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.entries.length).toBe(15);
  });

  for (const key of SCHEMA_KEYS) {
    test(`${key}: good validates and bad fails`, () => {
      const entry = selfTestOne(key);
      if (!entry.ok) throw new Error(entry.detail);
      expect(entry.ok).toBe(true);
    });
  }
});
