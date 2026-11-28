// Test helpers for loading the committed clean and failing fixtures.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolContract } from "../src/contract.ts";

/** Absolute path to the fixtures root. */
export const FIXTURES_DIR = join(import.meta.dir, "..", "test-fixtures");

/** Absolute path to the clean contract corpus (also the default lint target). */
export const CLEAN_DIR = join(FIXTURES_DIR, "clean");

/** Absolute path to the failing-fixtures corpus. */
export const FAILING_DIR = join(FIXTURES_DIR, "failing");

/** Read and parse a JSON fixture under a corpus directory. */
export function readFixture(dir: string, file: string): unknown {
  return JSON.parse(readFileSync(join(dir, file), "utf8"));
}

/** List the `.json` files in a corpus directory, sorted. */
export function listFixtures(dir: string): string[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort();
}

/** Load a clean contract fixture as a `ToolContract`. */
export function loadCleanContract(file: string): ToolContract {
  return readFixture(CLEAN_DIR, file) as ToolContract;
}

/** Load every clean contract fixture. */
export function loadCleanContracts(): ToolContract[] {
  return listFixtures(CLEAN_DIR).map((f) => loadCleanContract(f));
}
