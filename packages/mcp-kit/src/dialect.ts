// The portable schema dialect (spec section 6, "Schema-dialect lint").
//
// A kit tool's `inputSchema` must stay inside a fixed, conservative subset of
// Draft 2020-12 so the same declaration is understood by every targeted harness,
// whatever JSON Schema implementation it carries. The subset is an explicit
// allow-list: any keyword outside it is non-portable and the lint rejects it.
// Tool names are constrained to the same charset the `mcp.afw` manifest schema
// uses, so a name that round-trips through the kit also validates as a declared
// tool surface in `@afw/schemas`.

/**
 * The keywords a portable input schema may use. Deliberately small: enough to
 * describe object-shaped tool arguments (types, required fields, enums, simple
 * string/number/array bounds and documentation) and nothing that relies on
 * cross-dialect features (`$ref`, `$defs`, the applicators `oneOf`/`anyOf`/
 * `allOf`/`if`, `unevaluatedProperties`, `patternProperties`, `prefixItems`,
 * `dependentSchemas`, …). Anything not listed here is non-portable.
 */
export const PORTABLE_KEYWORDS: ReadonlySet<string> = new Set([
  // Meta / documentation.
  "$schema",
  "title",
  "description",
  "default",
  "examples",
  // Type and value constraints.
  "type",
  "enum",
  "const",
  // Objects.
  "properties",
  "required",
  "additionalProperties",
  // Arrays.
  "items",
  "minItems",
  "maxItems",
  // Strings.
  "minLength",
  "maxLength",
  "pattern",
  "format",
  // Numbers.
  "minimum",
  "maximum",
]);

/**
 * The JSON Schema primitive type names a portable schema may name. A portable
 * schema does not use the union-of-types form (`type: ["string","null"]`), which
 * several harness validators handle inconsistently.
 */
export const PORTABLE_TYPES: ReadonlySet<string> = new Set([
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
  "null",
]);

/**
 * The portable tool-name charset. Lower-case ASCII, digits and underscore, with
 * a leading letter. This is the exact pattern the `mcp.afw` manifest schema
 * enforces for a declared tool name, so the kit and `@afw/schemas` never
 * disagree on what a legal tool name is.
 */
export const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]*$/;

/** The declared effects a tool may carry; annotations are computed from these. */
export const EFFECTS = ["read", "write", "network", "spend"] as const;
