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
