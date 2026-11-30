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
// AJV ships inside `@afw/schemas`; this package resolves it **through** the
// schemas package location (no committed absolute path), reusing the one engine
// the whole tree validates with rather than vendoring a second copy.

import { createRequire } from "node:module";

type AjvInstance = {
  compile: (schema: unknown) => ((data: unknown) => boolean) & {
    errors?: { instancePath?: string; message?: string }[] | null;
  };
};
type AjvCtor = new (opts: Record<string, unknown>) => AjvInstance;

function loadAjv(): { Ajv2020: AjvCtor; addFormats: (ajv: AjvInstance) => void } {
  const reqHere = createRequire(import.meta.url);
  const schemasEntry = reqHere.resolve("@afw/schemas");
  const reqFromSchemas = createRequire(schemasEntry);
  const ajvMod = reqFromSchemas("ajv/dist/2020") as { default?: AjvCtor } & AjvCtor;
  const formatsMod = reqFromSchemas("ajv-formats") as
    | { default?: (ajv: AjvInstance) => void }
    | ((ajv: AjvInstance) => void);
  const Ajv2020 = (ajvMod.default ?? ajvMod) as AjvCtor;
  const addFormats = ((formatsMod as { default?: unknown }).default ??
    formatsMod) as (ajv: AjvInstance) => void;
  return { Ajv2020, addFormats };
}

let ajvSingleton: AjvInstance | undefined;

function ajv(): AjvInstance {
  if (ajvSingleton === undefined) {
    const { Ajv2020, addFormats } = loadAjv();
    const instance = new Ajv2020({
      strict: true,
      strictRequired: false,
      allErrors: true,
      allowUnionTypes: true,
    });
    addFormats(instance);
    ajvSingleton = instance;
  }
  return ajvSingleton;
}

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
    ajv().compile(schema);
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
  const validateFn = ajv().compile(schema);
  const ok = validateFn(coerced) as boolean;
  if (ok) return { ok: true, value: coerced };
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
// At the driver boundary the author's schema is adapted to a PORTABLE DIALECT — a
// conservative JSON-Schema subset the harness native-schema flags accept — and
// passed on the native flag. The adaptation is deliberately lossy-but-safe: it may
// only WEAKEN the provider-side constraint by dropping keywords a harness may not
// support, never tighten it, because the host still validates the decoded value
// against the ORIGINAL author schema (`validateAgainstAuthorSchema`). Every dropped
// keyword is reported so a driver/probe can record what it could not pass on.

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

/** The outcome of adapting an author schema to the portable dialect. */
export interface PortableSchemaResult {
  /** The adapted schema safe to pass on a harness native-schema flag. */
  readonly schema: Record<string, unknown> | boolean;
  /**
   * The JSON-pointer-style paths of keywords dropped as unsupported (e.g.
   * `/properties/x/$ref`). Empty when nothing was dropped.
   */
  readonly dropped: readonly string[];
}

function adaptNode(node: unknown, pointer: string, dropped: string[]): unknown {
  // A boolean schema is portable as-is; a non-object/array leaf is copied verbatim.
  if (typeof node === "boolean") return node;
  if (typeof node !== "object" || node === null || Array.isArray(node)) return node;

  const input = node as Record<string, unknown>;
  const output: Record<string, unknown> = {};
  for (const key of Object.keys(input)) {
    const value = input[key];
    const keyPointer = `${pointer}/${key}`;
    if (PORTABLE_LEAF_KEYWORDS.has(key)) {
      output[key] = value;
    } else if (PORTABLE_MAP_KEYWORDS.has(key)) {
      if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        const mapIn = value as Record<string, unknown>;
        const mapOut: Record<string, unknown> = {};
        for (const prop of Object.keys(mapIn)) {
          mapOut[prop] = adaptNode(mapIn[prop], `${keyPointer}/${prop}`, dropped);
        }
        output[key] = mapOut;
      } else {
        output[key] = value;
      }
    } else if (PORTABLE_ARRAY_KEYWORDS.has(key)) {
      if (Array.isArray(value)) {
        output[key] = value.map((entry, i) => adaptNode(entry, `${keyPointer}/${i}`, dropped));
      } else {
        output[key] = value;
      }
    } else if (PORTABLE_SUBSCHEMA_KEYWORDS.has(key)) {
      if (Array.isArray(value)) {
        // draft-07 tuple `items`: an array of subschemas.
        output[key] = value.map((entry, i) => adaptNode(entry, `${keyPointer}/${i}`, dropped));
      } else {
        output[key] = adaptNode(value, keyPointer, dropped);
      }
    } else {
      // An unsupported keyword ($ref, $defs, if/then/else, patternProperties, …):
      // drop it and record the path. The host re-validates against the original.
      dropped.push(keyPointer);
    }
  }
  return output;
}

/**
 * Adapt an author's output schema to the portable dialect (spec 3.2, 4.3),
 * reporting every dropped keyword. Deterministic and offline: the same input
 * always yields the same adapted schema and the same ordered `dropped` list, so a
 * recording driver can assert exactly what was passed on the native flag.
 */
export function adaptToPortableDialect(schema: unknown): PortableSchemaResult {
  if (typeof schema === "boolean") return { schema, dropped: [] };
  const dropped: string[] = [];
  const adapted = adaptNode(schema, "", dropped);
  if (typeof adapted === "object" && adapted !== null && !Array.isArray(adapted)) {
    return { schema: adapted as Record<string, unknown>, dropped };
  }
  // A non-object, non-boolean author schema is not adaptable to an object dialect;
  // surface it as an empty (accept-all) object so the native flag still receives a
  // valid schema, and record that the whole node was dropped.
  return { schema: {}, dropped: dropped.length > 0 ? dropped : ["/"] };
}
