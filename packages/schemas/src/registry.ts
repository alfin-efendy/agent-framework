// The canonical public schema lookup: the single key -> filename mapping of
// spec section 4. Every surface (CI, the static checks, the Phase 2 compiler,
// and consumer tests) uses the short-stem key exactly as spelled here.

import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import type { ValidateFunction } from "ajv";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The one canonical mapping from a schema's short-stem lookup key to its file.
 * `plugin`, `pack`, `playbook`, `starter`, `hooks` and `mcp` map to
 * `<key>.afw.schema.json`; the remaining nine map to `<key>.schema.json`.
 */
export const SCHEMA_FILES = {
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
} as const satisfies Record<string, string>;

/** The canonical short-stem lookup key for a schema (e.g. `plugin`). */
export type SchemaKey = keyof typeof SCHEMA_FILES;

/** Every valid lookup key, in the canonical order. */
export const SCHEMA_KEYS = Object.keys(SCHEMA_FILES) as SchemaKey[];

/** Absolute path to the directory holding the committed schema files. */
export const SCHEMAS_DIR = join(import.meta.dir, "..", "schemas");

/** Resolve the absolute path of a schema file by its lookup key. */
export function schemaPath(key: SchemaKey): string {
  return join(SCHEMAS_DIR, SCHEMA_FILES[key]);
}

/** Read and parse a committed schema file by its lookup key. */
export function loadSchema(key: SchemaKey): Record<string, unknown> {
  return JSON.parse(readFileSync(schemaPath(key), "utf8")) as Record<string, unknown>;
}

function isSchemaKey(value: string): value is SchemaKey {
  return Object.prototype.hasOwnProperty.call(SCHEMA_FILES, value);
}

/** Throw a clear error for an unknown key rather than returning undefined. */
export function assertSchemaKey(value: string): SchemaKey {
  if (!isSchemaKey(value)) {
    throw new Error(
      `Unknown schema key "${value}". Known keys: ${SCHEMA_KEYS.join(", ")}.`,
    );
  }
  return value;
}

let ajvSingleton: Ajv2020 | undefined;

/**
 * The AJV options every validation uses. Strict mode is on, so unknown keywords
 * are rejected; every object schema declares `unevaluatedProperties: false`, so
 * unevaluated (unknown) properties are rejected too. Exported through
 * `createConfiguredAjv` so tests exercise the production configuration rather
 * than a hand-built instance that could drift from it.
 */
const AJV_OPTIONS = {
  strict: true,
  allErrors: true,
  allowUnionTypes: true,
} as const;

/** A fresh AJV instance with the production options and formats, no schemas added. */
export function createConfiguredAjv(): Ajv2020 {
  const ajv = new Ajv2020({ ...AJV_OPTIONS });
  addFormats(ajv);
  return ajv;
}

/**
 * Build the single AJV instance used for all validation, registering every
 * committed schema under its filename id.
 */
function buildAjv(): Ajv2020 {
  const ajv = createConfiguredAjv();
  for (const key of SCHEMA_KEYS) {
    ajv.addSchema(loadSchema(key), SCHEMA_FILES[key]);
  }
  return ajv;
}

function getAjv(): Ajv2020 {
  if (ajvSingleton === undefined) {
    ajvSingleton = buildAjv();
  }
  return ajvSingleton;
}

/** Get the compiled validate function for a schema key. */
export function getValidator(key: SchemaKey): ValidateFunction {
  const ajv = getAjv();
  const fn = ajv.getSchema(SCHEMA_FILES[key]);
  if (fn === undefined) {
    throw new Error(`Schema "${key}" (${SCHEMA_FILES[key]}) is not registered.`);
  }
  return fn as ValidateFunction;
}
