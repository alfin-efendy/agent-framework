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
  grant: "grant.schema.json",
  budget: "budget.schema.json",
  approval: "approval.schema.json",
  "probe-report": "probe-report.schema.json",
  "harness-tools-registry": "harness-tools-registry.schema.json",
};

// The six authored-format schemas carry the `.afw.schema.json` suffix.
const AFW_SUFFIX_KEYS = ["plugin", "pack", "playbook", "starter", "hooks", "mcp"];

describe("the published key -> filename mapping", () => {
  test("is exactly the twenty schemas of spec section 4 and section 13.3", () => {
    expect(SCHEMA_KEYS.length).toBe(20);
    expect(new Set(SCHEMA_KEYS).size).toBe(20);
    expect(EXPECTED).toEqual(SCHEMA_FILES);
  });

  test("maps the six authored formats to <key>.afw.schema.json", () => {
    for (const key of AFW_SUFFIX_KEYS) {
      expect<string>(SCHEMA_FILES[key as keyof typeof SCHEMA_FILES]).toBe(`${key}.afw.schema.json`);
    }
  });

  test("maps the remaining runtime schemas to <key>.schema.json", () => {
    for (const key of SCHEMA_KEYS) {
      if (AFW_SUFFIX_KEYS.includes(key)) continue;
      expect<string>(SCHEMA_FILES[key]).toBe(`${key}.schema.json`);
    }
  });

  test("every mapped file exists on disk", () => {
    for (const key of SCHEMA_KEYS) {
      expect(existsSync(schemaPath(key))).toBe(true);
    }
  });
});
