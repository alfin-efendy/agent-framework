// @afw/mcp-kit public surface (spec section 6, "The MCP kit core").
//
// One typed contract registry is the single source for MCP tool definitions, the
// error envelope, the outcome taxonomy, summary-first paging, argument aliasing
// and the portable schema-dialect lint. Phase 0 ships this core; the ten tool
// families are later phases. Every schema contract is validated against
// `@afw/schemas` (the error envelope, the outcome taxonomy, the tool surface).

// Declared effects and the annotations computed from them.
export {
  computeAnnotations,
  isEffect,
  normalizeEffects,
  type Effect,
  type ToolAnnotations,
} from "./effects.ts";

// The portable dialect: keyword/type allow-lists and the tool-name charset.
export {
  PORTABLE_KEYWORDS,
  PORTABLE_TYPES,
  TOOL_NAME_PATTERN,
  EFFECTS,
} from "./dialect.ts";

// The portable schema-dialect lint.
export {
  lintToolName,
  lintSchema,
  lintInputSchema,
  lintContract,
  main as runLint,
  defaultLintDir,
  type LintViolation,
} from "./lint.ts";

// The typed contract registry.
export {
  ContractRegistry,
  ContractError,
  toolDefinition,
  lintToolContract,
  type ToolContract,
  type ToolDefinition,
  type ToolInputSchema,
  type OutcomeKind,
} from "./contract.ts";

// The one error envelope.
export {
  makeErrorEnvelope,
  assertErrorEnvelope,
  isErrorEnvelope,
  type ErrorEnvelope,
  type ErrorEnvelopeInput,
} from "./envelope.ts";

// The outcome taxonomy.
export {
  evidenceOutcome,
  untrustedEvidence,
  unknownOutcome,
  administrativeOutcome,
  failureOutcome,
  assertOutcome,
  sha256,
  type EvidenceLevel,
  type EvidenceOptions,
  type AdministrativeOptions,
  type Hash,
  type JsonValue,
} from "./outcome.ts";

// Argument aliasing for common model mistakes.
export {
  applyAliases,
  validateAliases,
  COMMON_ARGUMENT_ALIASES,
  type AliasMap,
} from "./aliasing.ts";

// Summary-first results under a size budget, with a full-result handle + paging.
export {
  ResultStore,
  DEFAULT_MAX_RESULT_BYTES,
  DEFAULT_PAGE_SIZE,
  type SummaryResult,
  type Page,
  type ResultStoreOptions,
} from "./paging.ts";

// Re-export the generated outcome type from @afw/schemas for convenience.
export type { Outcome } from "@afw/schemas";
