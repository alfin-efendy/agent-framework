// The strict validator. Keyed by the canonical short-stem lookup key
// (e.g. `validate('plugin', instance)`), it validates in strict mode:
// unknown keywords and unevaluated properties are rejected.
//
// Two schemas carry a contract that a single JSON Schema cannot express, so
// `validate()` adds a post-check after structural validation passes:
//   - `playbook`: the authored `inputs` and `output` are themselves JSON
//     Schemas; they are compiled in the supported strict dialect, so an invalid
//     type name, an unknown keyword or an invalid keyword value is rejected,
//     while a valid boolean schema is accepted (spec section 5.1).
//   - `catalog`: entries are keyed by the `id`/`revision` pair, so two entries
//     that share that pair are rejected as an ambiguous lookup key (section 4).

import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import type { ErrorObject } from "ajv";
import { assertSchemaKey, getValidator, type SchemaKey } from "./registry.ts";

/** The result of a validation: `ok`, plus the AJV errors when it failed. */
export interface ValidationResult {
  ok: boolean;
  errors: ErrorObject[];
}

/** Build a synthetic AJV-shaped error for a post-structural contract check. */
function syntheticError(
  keyword: string,
  instancePath: string,
  message: string,
): ErrorObject {
  return {
    keyword,
    instancePath,
    schemaPath: "",
    params: {},
    message,
  };
}

/**
 * Compile one embedded authored schema in the supported strict dialect. A
 * boolean schema (`true`/`false`) is valid and compiles cleanly; an invalid
 * type name, an unknown keyword or an invalid keyword value throws.
 */
function embeddedSchemaError(
  field: string,
  schema: unknown,
): ErrorObject | undefined {
  // Strict Draft 2020-12 so an invalid type name, an unknown keyword or an
  // invalid keyword value is rejected, but without the required-in-properties
  // style lint, which would reject a legitimate author contract that requires a
  // field it validates elsewhere.
  const ajv = new Ajv2020({
    strict: true,
    strictRequired: false,
    allErrors: true,
    allowUnionTypes: true,
  });
  addFormats(ajv);
  try {
    ajv.compile(schema as object | boolean);
    return undefined;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return syntheticError(
      "embeddedSchema",
      `/${field}`,
      `embedded ${field} is not a valid schema in the strict dialect: ${detail}`,
    );
  }
}

/** Post-check the playbook's embedded input and output contracts. */
function playbookContractErrors(instance: unknown): ErrorObject[] {
  if (typeof instance !== "object" || instance === null) return [];
  const record = instance as Record<string, unknown>;
  const errors: ErrorObject[] = [];
  for (const field of ["inputs", "output"] as const) {
    if (field in record) {
      const err = embeddedSchemaError(field, record[field]);
      if (err) errors.push(err);
    }
  }
  return errors;
}

/** Post-check that catalog entries are unique by their id/revision pair. */
function catalogUniquenessErrors(instance: unknown): ErrorObject[] {
  if (typeof instance !== "object" || instance === null) return [];
  const entries = (instance as Record<string, unknown>).entries;
  if (!Array.isArray(entries)) return [];
  const seen = new Set<string>();
  const errors: ErrorObject[] = [];
  entries.forEach((entry, index) => {
    if (typeof entry !== "object" || entry === null) return;
    const { id, revision } = entry as Record<string, unknown>;
    const key = `${String(id)}@${String(revision)}`;
    if (seen.has(key)) {
      errors.push(
        syntheticError(
          "uniqueEntryKey",
          `/entries/${index}`,
          `duplicate catalog entry for id/revision pair "${key}"; the pair must be unique`,
        ),
      );
    }
    seen.add(key);
  });
  return errors;
}

/**
 * Validate `instance` against the schema identified by its canonical
 * short-stem key. Example: `validate('plugin', instance)`.
 */
export function validate(schemaId: SchemaKey, instance: unknown): ValidationResult {
  const key = assertSchemaKey(schemaId);
  const validateFn = getValidator(key);
  const structurallyOk = validateFn(instance) as boolean;
  if (!structurallyOk) {
    return { ok: false, errors: validateFn.errors ?? [] };
  }

  let extra: ErrorObject[] = [];
  if (key === "playbook") {
    extra = playbookContractErrors(instance);
  } else if (key === "catalog") {
    extra = catalogUniquenessErrors(instance);
  }
  return { ok: extra.length === 0, errors: extra };
}

/** Human-readable one-line summary of validation errors, for diagnostics. */
export function formatErrors(errors: ErrorObject[]): string {
  if (errors.length === 0) return "no errors";
  return errors
    .map((e) => `${e.instancePath || "/"} ${e.message ?? "is invalid"}`)
    .join("; ");
}
