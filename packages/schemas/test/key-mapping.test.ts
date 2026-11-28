import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { SCHEMA_FILES, SCHEMA_KEYS, schemaPath } from "../src/registry.ts";

// The single canonical key -> filename mapping of spec section 4.
const EXPECTED: Record<string, string> = {
  plugin: "plugin.afw.schema.json",
  pack: "pack.afw.schema.json",
  playbook: "playbook.afw.schema.json",
  starter: "starter.afw.schema.json",
  eval: "eval.schema.json",
  transcript: "transcript.schema.json",
  journal: "journal.schema.json",
  "capability-record": "capability-record.schema.json",
  catalog: "catalog.schema.json",
  hooks: "hooks.afw.schema.json",
  mcp: "mcp.afw.schema.json",
  progress: "progress.schema.json",
  "gate-report": "gate-report.schema.json",
  "error-envelope": "error-envelope.schema.json",
  outcome: "outcome.schema.json",
};

// The six authored-format schemas carry the `.afw.schema.json` suffix.
const AFW_SUFFIX_KEYS = ["plugin", "pack", "playbook", "starter", "hooks", "mcp"];

describe("the published key -> filename mapping", () => {
  test("is exactly the fifteen schemas of spec section 4", () => {
    expect(SCHEMA_KEYS.length).toBe(15);
    expect(new Set(SCHEMA_KEYS).size).toBe(15);
    expect(SCHEMA_FILES).toEqual(EXPECTED);
  });

  test("maps the six authored formats to <key>.afw.schema.json", () => {
    for (const key of AFW_SUFFIX_KEYS) {
      expect(SCHEMA_FILES[key as keyof typeof SCHEMA_FILES]).toBe(`${key}.afw.schema.json`);
    }
  });

  test("maps the remaining nine to <key>.schema.json", () => {
    for (const key of SCHEMA_KEYS) {
      if (AFW_SUFFIX_KEYS.includes(key)) continue;
      expect(SCHEMA_FILES[key]).toBe(`${key}.schema.json`);
    }
  });

  test("every mapped file exists on disk", () => {
    for (const key of SCHEMA_KEYS) {
      expect(existsSync(schemaPath(key))).toBe(true);
    }
  });
});
