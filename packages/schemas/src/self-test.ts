// Per-schema self-test: for every schema, the known-good fixture must validate
// and the known-bad fixture must fail. This runs before the validator is relied
// on anywhere (spec section 4; program design tier 0). Run with
// `bun run src/self-test.ts --self-test`.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SCHEMA_KEYS, type SchemaKey } from "./registry.ts";
import { validate, formatErrors } from "./validate.ts";

/** Absolute path to the per-schema fixtures directory. */
export const FIXTURES_DIR = join(import.meta.dir, "..", "test-fixtures");

/** Path to a schema's good or bad fixture. */
export function fixturePath(key: SchemaKey, which: "good" | "bad"): string {
  return join(FIXTURES_DIR, key, `${which}.json`);
}

/** Read and parse a schema's good or bad fixture. */
export function loadFixture(key: SchemaKey, which: "good" | "bad"): unknown {
  return JSON.parse(readFileSync(fixturePath(key, which), "utf8"));
}

/** Outcome of one schema's self-test. */
export interface SelfTestEntry {
  key: SchemaKey;
  ok: boolean;
  detail: string;
}

/** Result of the full self-test across every schema. */
export interface SelfTestResult {
  ok: boolean;
  entries: SelfTestEntry[];
}

/** Run the known-good / known-bad self-test for one schema. */
export function selfTestOne(key: SchemaKey): SelfTestEntry {
  const good = validate(key, loadFixture(key, "good"));
  if (!good.ok) {
    return { key, ok: false, detail: `good fixture rejected: ${formatErrors(good.errors)}` };
  }
  const bad = validate(key, loadFixture(key, "bad"));
  if (bad.ok) {
    return { key, ok: false, detail: "bad fixture was accepted but must fail" };
  }
  return { key, ok: true, detail: "good validates, bad fails" };
}

/** Run the self-test for every schema. */
export function runSelfTest(): SelfTestResult {
  const entries = SCHEMA_KEYS.map(selfTestOne);
  return { ok: entries.every((e) => e.ok), entries };
}

if (import.meta.main) {
  const result = runSelfTest();
  for (const entry of result.entries) {
    const mark = entry.ok ? "ok" : "FAIL";
    console.log(`[${mark}] ${entry.key}: ${entry.detail}`);
  }
  if (!result.ok) {
    console.error("Schema self-test failed.");
    process.exit(1);
  }
  console.log(`Schema self-test passed for ${result.entries.length} schema(s).`);
}
