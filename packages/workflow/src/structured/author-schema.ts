// Host validation of an author's output schema (spec section 9.7).
//
// The structured-output ladder always validates the decoded value **on the
// host** against the author's original schema, whichever rung produced it. Two
// jobs live here:
//   - `assertAuthorSchemaValid` compiles the author's schema in the strict
//     dialect **before** any dispatch; an invalid schema is rejected there, so a
//     dispatch is never issued for it (fixture F6).
//   - `validateAgainstAuthorSchema` validates a decoded value against the
//     author's schema, with a small, explicit coercion pass that mirrors the
//     validation cases of fixture F11 (coercible string, explicit null, absent
//     property, refusal) without silently guessing.
//
import { compileAuthorValidator } from "@afw/schemas";

/** Thrown when an author's output schema is not a valid schema (before dispatch). */
export class InvalidAuthorSchemaError extends Error {
  constructor(detail: string) {
    super(`invalid output schema (rejected before dispatch): ${detail}`);
    this.name = "InvalidAuthorSchemaError";
  }
}

/**
 * Assert that `schema` is a valid JSON Schema in the strict dialect. A boolean
 * schema is valid; an invalid type name, an unknown keyword or an invalid
 * keyword value throws `InvalidAuthorSchemaError`. Called before dispatch, so a
 * dispatch is never issued against an un-compilable schema (F6).
 */
export function assertAuthorSchemaValid(schema: unknown): void {
  if (typeof schema === "boolean") return;
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
    throw new InvalidAuthorSchemaError("a schema must be an object or a boolean");
  }
  try {
    compileAuthorValidator(schema);
  } catch (err) {
    throw new InvalidAuthorSchemaError((err as Error).message);
  }
}

/** The result of host validation against an author schema. */
export interface AuthorValidationResult {
  readonly ok: boolean;
  /** The value after the explicit coercion pass (unchanged when nothing coerced). */
  readonly value: unknown;
  /** One-line error summary when invalid. */
  readonly error?: string;
}

/** Whether `schema` declares a scalar `type` a coercible string could satisfy. */
function scalarType(schema: unknown): "number" | "integer" | "boolean" | undefined {
  if (typeof schema !== "object" || schema === null) return undefined;
  const type = (schema as { type?: unknown }).type;
  if (type === "number" || type === "integer" || type === "boolean") return type;
  return undefined;
}

/**
 * One explicit, non-guessing coercion: a string that cleanly denotes the scalar
 * the schema asks for is coerced (F11 "coercible string"). An explicit `null`,
 * an absent property and a non-coercible string are left untouched for the
 * validator to accept or reject — the host never invents a value.
 */
function coerce(schema: unknown, value: unknown): unknown {
  const target = scalarType(schema);
  if (target === undefined || typeof value !== "string") return value;
  const trimmed = value.trim();
  if (target === "boolean") {
    if (trimmed === "true") return true;
    if (trimmed === "false") return false;
    return value;
  }
  if (trimmed === "" || !/^[+-]?(\d+\.?\d*|\.\d+)$/.test(trimmed)) return value;
  const num = Number(trimmed);
  if (!Number.isFinite(num)) return value;
  if (target === "integer" && !Number.isInteger(num)) return value;
  return num;
}

/**
 * Validate `value` against the author's `schema` on the host. Applies the single
 * explicit coercion above, then validates; the returned `value` is the coerced
 * one (so the caller caches what it validated).
 */
export function validateAgainstAuthorSchema(
  schema: unknown,
  value: unknown,
): AuthorValidationResult {
  const coerced = coerce(schema, value);
  let validateFn: ReturnType<typeof compileAuthorValidator>;
  try {
    validateFn = compileAuthorValidator(schema);
  } catch (err) {
    return { ok: false, value, error: (err as Error).message };
  }
  if (validateFn(coerced) === true) return { ok: true, value: coerced };
  const first = validateFn.errors?.[0];
  const error = first
    ? `${first.instancePath || "/"} ${first.message ?? "is invalid"}`
    : "value does not satisfy the output schema";
  return { ok: false, value: coerced, error };
}

/** The result of the non-throwing well-formedness check. */
export interface WellFormedResult {
  readonly ok: boolean;
  /** One-line reason when the schema is not well formed. */
  readonly error?: string;
}

/**
 * The NON-throwing counterpart to `assertAuthorSchemaValid`: report whether a
 * schema is well formed, for a call site that wants to branch rather than throw
 * (e.g. the sandbox's pre-dispatch check, fixture F6). Same acceptance as the
 * assertion: a boolean schema is well formed; anything AJV cannot compile is not.
 */
export function checkAuthorSchemaWellFormed(schema: unknown): WellFormedResult {
  try {
    assertAuthorSchemaValid(schema);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

// --- Portable-dialect adaptation (spec 3.2, 4.3) -------------------------------
//
// A native schema is supplied only when the provider can express every assertion.
// An unsupported native rung leaves the original schema available for host validation.

/** Leaf keywords copied verbatim into the portable dialect. */
const PORTABLE_LEAF_KEYWORDS: ReadonlySet<string> = new Set([
  "type", "enum", "const", "required",
  "title", "description", "default", "examples",
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf",
  "minLength", "maxLength", "pattern", "format",
  "minItems", "maxItems", "uniqueItems",
  "minProperties", "maxProperties",
  "nullable",
]);

/** Keywords whose value is a single subschema (or, for `items`, a tuple array). */
const PORTABLE_SUBSCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
  "items", "additionalProperties", "contains", "not", "propertyNames",
]);

/** Keywords whose value is a map of property-name to subschema. */
const PORTABLE_MAP_KEYWORDS: ReadonlySet<string> = new Set(["properties"]);

/** Keywords whose value is an array of subschemas. */
const PORTABLE_ARRAY_KEYWORDS: ReadonlySet<string> = new Set([
  "allOf", "anyOf", "oneOf", "prefixItems",
]);

/** An unavailable native dialect carries no schema that a caller could send by mistake. */
export type PortableSchemaResult =
  | { readonly ok: true; readonly schema: Record<string, unknown> | boolean; readonly dropped: readonly string[] }
  | { readonly ok: false; readonly unsupported: readonly string[] };

const ANNOTATIONS = new Set(["$comment", "$id", "$schema", "$defs", "readOnly", "writeOnly", "deprecated"]);

function pointerPart(key: string): string {
  return key.replaceAll("~", "~0").replaceAll("/", "~1");
}

export function adaptToPortableDialect(schema: unknown): PortableSchemaResult {
  if (!checkAuthorSchemaWellFormed(schema).ok) return { ok: false, unsupported: ["/"] };
  const unsupported: string[] = [];
  const dropped: string[] = [];
  const root = schema as Record<string, unknown>;
  // Inline direct local definitions only within the root resource. Nested resource
  // IDs change the base URI. Recursive references need a reference-capable dialect.
  function visit(node: Record<string, unknown> | boolean, path: string, allowLocalRef: boolean): Record<string, unknown> | boolean {
    if (typeof node === "boolean") return node;
    const inRoot = allowLocalRef && (!path || !Object.hasOwn(node, "$id"));
    if (inRoot && Object.keys(node).length === 1 && typeof node.$ref === "string" &&
        /^#\/\$defs\/[A-Za-z0-9_-]+$/.test(node.$ref)) {
      const name = node.$ref.slice("#/$defs/".length);
      const defs = root.$defs as Record<string, Record<string, unknown> | boolean> | undefined;
      if (defs && Object.hasOwn(defs, name)) return visit(defs[name]!, path + "/$ref", false);
    }
    const out: Record<string, unknown> = Object.create(null);
    for (const [key, value] of Object.entries(node)) {
      const pointer = path + "/" + pointerPart(key);
      if (PORTABLE_LEAF_KEYWORDS.has(key)) out[key] = value;
      else if (PORTABLE_MAP_KEYWORDS.has(key)) {
        out[key] = Object.fromEntries(Object.entries(value as Record<string, Record<string, unknown> | boolean>)
          .map(([name, child]) => [name, visit(child, pointer + "/" + pointerPart(name), inRoot)]));
      } else if (PORTABLE_ARRAY_KEYWORDS.has(key)) {
        out[key] = (value as (Record<string, unknown> | boolean)[]).map((child, i) => visit(child, pointer + "/" + i, inRoot));
      } else if (PORTABLE_SUBSCHEMA_KEYWORDS.has(key)) {
        out[key] = visit(value as Record<string, unknown> | boolean, pointer, inRoot);
      } else if (ANNOTATIONS.has(key)) {
        // Used local definitions were inlined. Remaining references refuse the
        // native adaptation, including those nested under negation or oneOf.
        dropped.push(pointer);
      } else {
        unsupported.push(pointer);
      }
    }
    return out;
  }
  const adapted = visit(schema as Record<string, unknown> | boolean, "", true);
  return unsupported.length ? { ok: false, unsupported } : { ok: true, schema: adapted, dropped };
}
