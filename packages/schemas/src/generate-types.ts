// Generate TypeScript types FROM the JSON Schemas. The schemas are the single
// source of truth; these generated files are committed and guarded by the
// type-drift check (src/check-type-drift.ts). Run with `bun run generate`.

import { compile } from "json-schema-to-typescript";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { SCHEMA_KEYS, SCHEMAS_DIR, SCHEMA_FILES, type SchemaKey } from "./registry.ts";

/** Directory holding the generated, committed type files. */
export const GENERATED_DIR = join(import.meta.dir, "generated");

/** The exported root type name for each schema key. */
export const ROOT_TYPE_NAMES = {
  plugin: "PluginManifest",
  pack: "PackManifest",
  playbook: "PlaybookManifest",
  starter: "StarterManifest",
  eval: "EvalCase",
  transcript: "Transcript",
  journal: "JournalRecord",
  "capability-record": "CapabilityRecord",
  catalog: "Catalog",
  hooks: "HooksManifest",
  mcp: "McpManifest",
  progress: "ProgressCard",
  "gate-report": "GateReport",
  "error-envelope": "ErrorEnvelope",
  outcome: "Outcome",
  grant: "Grant",
  budget: "Budget",
  approval: "Approval",
  "probe-report": "ProbeReport",
  "harness-tools-registry": "HarnessToolsRegistry",
} as const satisfies Record<SchemaKey, string>;

/** The generated file name (relative to GENERATED_DIR) for a schema key. */
export function generatedFileName(key: SchemaKey): string {
  return `${key}.ts`;
}

function header(key: SchemaKey): string {
  return [
    `// AUTO-GENERATED from packages/schemas/schemas/${SCHEMA_FILES[key]}`,
    "// by src/generate-types.ts. Do not edit by hand.",
    "// Run `bun run generate` to regenerate; `bun run check:types` fails on drift.",
    "",
    "",
  ].join("\n");
}

/** Compile one schema key to a self-contained TypeScript module string. */
export async function generateOne(key: SchemaKey): Promise<string> {
  const raw = JSON.parse(
    readFileSync(join(SCHEMAS_DIR, SCHEMA_FILES[key]), "utf8"),
  ) as Record<string, unknown>;
  // The meta-schema URI is irrelevant to type generation and the 2020-12
  // keywords json-schema-to-typescript does not model are simply ignored.
  delete raw["$schema"];
  const body = await compile(raw as Parameters<typeof compile>[0], ROOT_TYPE_NAMES[key], {
    bannerComment: "",
    additionalProperties: false,
    format: false,
    declareExternallyReferenced: true,
    enableConstEnums: false,
    // Cross-file $refs (e.g. the canonical error-envelope.schema.json) resolve
    // against the schemas directory, so a single envelope definition is reused
    // rather than hand-copied into each schema.
    cwd: SCHEMAS_DIR + sep,
  });
  return header(key) + body.replace(/[ \t]+$/gm, "");
}

/** Generate every schema's type module, returning file name -> content. */
export async function generateTypeSources(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const key of SCHEMA_KEYS) {
    out[generatedFileName(key)] = await generateOne(key);
  }
  return out;
}

/** Write the generated type modules to GENERATED_DIR. */
export async function writeGeneratedTypes(): Promise<string[]> {
  mkdirSync(GENERATED_DIR, { recursive: true });
  const sources = await generateTypeSources();
  const written: string[] = [];
  for (const [name, content] of Object.entries(sources)) {
    const path = join(GENERATED_DIR, name);
    writeFileSync(path, content);
    written.push(path);
  }
  return written;
}

if (import.meta.main) {
  const written = await writeGeneratedTypes();
  console.log(`Generated ${written.length} type module(s) in ${GENERATED_DIR}`);
}
