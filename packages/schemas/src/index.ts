// @afw/schemas public surface.
//
// Published exports (spec section 4): the strict `validate(schemaId, instance)`
// keyed by the canonical short-stem key, `loadYaml(path)`, the generated
// TypeScript types, and the typed registration/mounting contract. Also exposes
// the single canonical key -> filename mapping and the per-schema self-test.
//
// Packaging decision (T2): the deliverable is the **Bun TypeScript source
// export** from this file, not a transpiled artifact. On a clean Bun checkout a
// consumer imports `@afw/schemas` and runs the `.ts` directly; there is no build
// step to go stale. Coherence rests on two committed, checked invariants rather
// than a built bundle: the generated types under `src/generated/` are committed
// and the drift check (`bun run check:types`, `test/type-drift.test.ts`) fails
// if they differ from a fresh generation, and `package.json`'s `build` is the
// type generation itself. No `.js`/`.d.ts` artifact is required or emitted.

export {
  SCHEMA_FILES,
  SCHEMA_KEYS,
  SCHEMAS_DIR,
  schemaPath,
  loadSchema,
  assertSchemaKey,
  getValidator,
  type SchemaKey,
} from "./registry.ts";

export { validate, formatErrors, type ValidationResult } from "./validate.ts";

export { loadYaml, parseYaml } from "./load-yaml.ts";

export {
  runSelfTest,
  selfTestOne,
  loadFixture,
  fixturePath,
  FIXTURES_DIR,
  type SelfTestResult,
  type SelfTestEntry,
} from "./self-test.ts";

export type {
  SupervisorHandlerName,
  SupervisorHandlerRequest,
  SupervisorHandlerResult,
  SupervisorMcpHandler,
  SupervisorMcpRegistration,
  SupervisorMcpMountPoint,
} from "./registration.ts";

// Generated TypeScript types (schemas are the single source of truth).
export type {
  PluginManifest,
  PackManifest,
  PlaybookManifest,
  StarterManifest,
  EvalCase,
  Transcript,
  JournalRecord,
  CapabilityRecord,
  Catalog,
  HooksManifest,
  McpManifest,
  ProgressCard,
  GateReport,
  ErrorEnvelope,
  Outcome,
} from "./types.ts";
