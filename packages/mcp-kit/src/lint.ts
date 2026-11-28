// The portable schema-dialect lint (spec section 6, "Schema-dialect lint").
//
// `lintToolName` and `lintInputSchema` are the programmatic surface; a server
// built on the kit lints its contracts at registration time (see `contract.ts`).
// This module is also the `lint` CLI: `bun run -F @afw/mcp-kit lint [paths...]`
// lints the clean example contracts (or the paths given) and exits non-zero on
// any non-portable keyword or illegal tool name, so the check is part of the
// CI gate.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  PORTABLE_KEYWORDS,
  PORTABLE_TYPES,
  TOOL_NAME_PATTERN,
} from "./dialect.ts";

/** A single lint violation, located by a JSON-pointer-ish path. */
export interface LintViolation {
  /** Where in the schema or contract the violation sits (e.g. `#/properties/x`). */
  readonly path: string;
  /** The offending keyword or token, when the violation names one. */
  readonly token?: string;
  /** A human-readable explanation. */
  readonly message: string;
}

/** Validate a tool name against the portable charset. */
export function lintToolName(name: string): LintViolation[] {
  if (!TOOL_NAME_PATTERN.test(name)) {
    return [
      {
        path: "#/name",
        token: name,
        message:
          `tool name "${name}" is not in the portable charset ` +
          `(${TOOL_NAME_PATTERN.source}): a leading lower-case letter then ` +
          `lower-case letters, digits or underscores`,
      },
    ];
  }
  return [];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

/**
 * Validate the *value* of one portable keyword against Draft 2020-12's shape
 * rules for that keyword. The allow-list in `lintSchema` only decides whether a
 * keyword may appear; this decides whether its value is well-formed, so a
 * keyword like `required` spelled with a string (`"path"`) instead of an array
 * of names is rejected here rather than reaching an MCP consumer that enforces
 * the standard. Sub-schema positions (`properties`, `items`,
 * `additionalProperties`) are validated by recursion in `lintSchema`, not here.
 */
function lintKeywordValue(
  keyword: string,
  value: unknown,
  path: string,
): LintViolation[] {
  const at = `${path}/${keyword}`;
  const bad = (message: string): LintViolation[] => [{ path: at, token: keyword, message }];

  switch (keyword) {
    case "$schema":
    case "description":
    case "title":
    case "format":
      return typeof value === "string" ? [] : bad(`"${keyword}" must be a string`);
    case "pattern":
      if (typeof value !== "string") return bad('"pattern" must be a string');
      try {
        // A non-portable harness may compile this; an invalid regex is a defect.
        new RegExp(value);
      } catch {
        return bad(`"pattern" is not a valid regular expression: ${value}`);
      }
      return [];
    case "minLength":
    case "maxLength":
    case "minItems":
    case "maxItems":
      return isInteger(value) && value >= 0
        ? []
        : bad(`"${keyword}" must be a non-negative integer`);
    case "minimum":
    case "maximum":
      return typeof value === "number" && Number.isFinite(value)
        ? []
        : bad(`"${keyword}" must be a number`);
    case "enum":
      if (!Array.isArray(value)) return bad('"enum" must be an array of values');
      return value.length === 0 ? bad('"enum" must not be empty') : [];
    case "examples":
      return Array.isArray(value) ? [] : bad('"examples" must be an array');
    case "required": {
      if (!Array.isArray(value)) return bad('"required" must be an array of property names');
      const violations: LintViolation[] = [];
      const seen = new Set<string>();
      value.forEach((entry, index) => {
        if (typeof entry !== "string") {
          violations.push({ path: `${at}/${index}`, token: keyword, message: '"required" entries must be strings' });
        } else if (seen.has(entry)) {
          violations.push({ path: `${at}/${index}`, token: keyword, message: `"required" lists "${entry}" more than once` });
        } else {
          seen.add(entry);
        }
      });
      return violations;
    }
    case "properties":
      return isPlainObject(value) ? [] : bad('"properties" must be an object of sub-schemas');
    case "additionalProperties":
      return typeof value === "boolean" || isPlainObject(value)
        ? []
        : bad('"additionalProperties" must be a boolean or an object schema');
    // `type`, `const` and `default` carry no additional portable value check
    // here: `type` is validated by the dedicated block below, and `const` and
    // `default` accept any JSON value. The sub-schema positions `items`,
    // `properties` values and an object-valued `additionalProperties` are
    // validated structurally by recursion in `lintSchema`.
    default:
      return [];
  }
}

/**
 * Recursively lint one schema node for non-portable keywords and type names.
 * `path` is the location of this node for diagnostics.
 */
export function lintSchema(schema: unknown, path = "#"): LintViolation[] {
  const violations: LintViolation[] = [];

  // A boolean sub-schema (`true`/`false`) is legal JSON Schema but not part of
  // the portable dialect, which describes concrete object/array/scalar shapes.
  if (typeof schema === "boolean") {
    violations.push({
      path,
      message: `boolean schema (${schema}) is not portable; use an explicit object schema`,
    });
    return violations;
  }
  if (!isPlainObject(schema)) {
    violations.push({
      path,
      message: "schema node must be an object",
    });
    return violations;
  }

  for (const keyword of Object.keys(schema)) {
    if (!PORTABLE_KEYWORDS.has(keyword)) {
      violations.push({
        path,
        token: keyword,
        message: `non-portable keyword "${keyword}"`,
      });
      continue;
    }
    // The keyword is allowed; its value must also be well-formed for the dialect.
    violations.push(...lintKeywordValue(keyword, schema[keyword], path));
  }

  // `type`, when present and portable, must name a single primitive type (not a
  // union array, which harness validators treat inconsistently).
  const type = schema["type"];
  if (type !== undefined) {
    if (typeof type !== "string") {
      violations.push({
        path: `${path}/type`,
        message: "type must be a single primitive type name, not a list",
      });
    } else if (!PORTABLE_TYPES.has(type)) {
      violations.push({
        path: `${path}/type`,
        token: type,
        message: `non-portable type "${type}"`,
      });
    }
  }

  // Recurse into the portable sub-schema positions.
  const properties = schema["properties"];
  if (isPlainObject(properties)) {
    for (const [key, sub] of Object.entries(properties)) {
      violations.push(...lintSchema(sub, `${path}/properties/${key}`));
    }
  }
  const items = schema["items"];
  if (items !== undefined) {
    violations.push(...lintSchema(items, `${path}/items`));
  }
  const additional = schema["additionalProperties"];
  if (isPlainObject(additional)) {
    violations.push(...lintSchema(additional, `${path}/additionalProperties`));
  }

  return violations;
}

/**
 * Lint a tool's root input schema: it must be a portable object schema
 * (`type: "object"`), plus the recursive keyword/type checks.
 */
export function lintInputSchema(schema: unknown, path = "#"): LintViolation[] {
  const violations = lintSchema(schema, path);
  if (isPlainObject(schema) && schema["type"] !== "object") {
    violations.push({
      path: `${path}/type`,
      message: 'a tool input schema must be an object schema (type: "object")',
    });
  }
  return violations;
}

/** The shape the lint CLI reads from a contract file (only the linted fields). */
interface LintableContract {
  readonly name?: unknown;
  readonly inputSchema?: unknown;
}

/** Lint a parsed contract: its name charset and its input schema dialect. */
export function lintContract(contract: LintableContract): LintViolation[] {
  const violations: LintViolation[] = [];
  if (typeof contract.name === "string") {
    violations.push(...lintToolName(contract.name));
  } else {
    violations.push({ path: "#/name", message: "contract is missing a string name" });
  }
  if (contract.inputSchema === undefined) {
    violations.push({ path: "#/inputSchema", message: "contract is missing inputSchema" });
  } else {
    violations.push(...lintInputSchema(contract.inputSchema, "#/inputSchema"));
  }
  return violations;
}

/** Resolve the default lint corpus: the committed clean example contracts. */
export function defaultLintDir(): string {
  return join(import.meta.dir, "..", "test-fixtures", "clean");
}

function collectJsonFiles(target: string): string[] {
  const stat = statSync(target);
  if (stat.isDirectory()) {
    return readdirSync(target)
      .filter((f) => f.endsWith(".json"))
      .sort()
      .map((f) => join(target, f));
  }
  return [target];
}

/**
 * The `lint` CLI entry point. Lints every contract file under the given paths
 * (or the default clean corpus), printing violations. Returns the process exit
 * code: 0 when clean, 1 on any violation or read error.
 */
export function main(argv: readonly string[]): number {
  const targets = argv.length > 0 ? [...argv] : [defaultLintDir()];
  let files: string[] = [];
  for (const target of targets) {
    try {
      files.push(...collectJsonFiles(target));
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      process.stderr.write(`mcp-kit lint: cannot read "${target}": ${detail}\n`);
      return 1;
    }
  }

  let total = 0;
  for (const file of files) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      process.stderr.write(`mcp-kit lint: ${file}: invalid JSON: ${detail}\n`);
      total += 1;
      continue;
    }
    const violations = lintContract(parsed as LintableContract);
    for (const v of violations) {
      process.stderr.write(`mcp-kit lint: ${file}: ${v.path}: ${v.message}\n`);
    }
    total += violations.length;
  }

  if (total > 0) {
    process.stderr.write(`mcp-kit lint: ${total} violation(s) across ${files.length} file(s)\n`);
    return 1;
  }
  process.stdout.write(`mcp-kit lint: ${files.length} contract(s) portable; no violations\n`);
  return 0;
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}
