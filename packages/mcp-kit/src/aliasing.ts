// Argument aliasing for common model mistakes (spec section 6, "Contract
// registry": the registry emits "argument aliasing for common model mistakes").
//
// Models frequently reach for a near-miss argument name — `file_path` where the
// tool declared `path`, `dir` where it declared `directory`. A contract declares
// an alias map from each likely wrong name to the canonical property, and the
// kit rewrites incoming arguments before validation. An alias never clobbers an
// explicitly supplied canonical value, and aliasing never widens the argument
// surface: every alias target must be a declared property of the input schema.

/** A map from an alias (the wrong name a model might use) to the canonical name. */
export type AliasMap = Readonly<Record<string, string>>;

/**
 * A small library of aliases for mistakes that recur across tools, offered so a
 * contract author can spread the relevant ones into a tool's alias map rather
 * than re-deriving them. The canonical side is the name the kit recommends; a
 * contract only keeps the entries whose canonical name it actually declares.
 */
export const COMMON_ARGUMENT_ALIASES: AliasMap = {
  file_path: "path",
  filepath: "path",
  filename: "path",
  file: "path",
  dir: "directory",
  folder: "directory",
  q: "query",
  search: "query",
  text: "content",
  body: "content",
  url: "uri",
};

/** The declared property names of an input schema, for alias validation. */
function declaredProperties(inputSchema: unknown): Set<string> {
  if (typeof inputSchema !== "object" || inputSchema === null) return new Set();
  const properties = (inputSchema as Record<string, unknown>)["properties"];
  if (typeof properties !== "object" || properties === null) return new Set();
  return new Set(Object.keys(properties as Record<string, unknown>));
}

/**
 * Validate an alias map against an input schema. Returns a list of problems:
 * an alias whose canonical target is not a declared property, or an alias that
 * is itself a declared property (which would shadow a real argument).
 */
export function validateAliases(aliases: AliasMap, inputSchema: unknown): string[] {
  const declared = declaredProperties(inputSchema);
  const problems: string[] = [];
  for (const [alias, canonical] of Object.entries(aliases)) {
    if (!declared.has(canonical)) {
      problems.push(
        `alias "${alias}" points at "${canonical}", which is not a declared property`,
      );
    }
    if (declared.has(alias)) {
      problems.push(
        `alias "${alias}" is itself a declared property; an alias must be a non-property name`,
      );
    }
  }
  return problems;
}

/** True when `key` is an *own* property of `object` (never an inherited one). */
function hasOwn(object: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

/**
 * Set `key` on `result` as a plain, own, enumerable data property. Using
 * `defineProperty` (rather than `result[key] = value`) means a key such as
 * `__proto__` becomes a real own property instead of walking into the prototype
 * machinery, so aliasing can never pollute a prototype or lose a legal argument.
 */
function setOwn(result: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(result, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

/**
 * Rewrite `args` so each aliased key becomes its canonical name. An alias is
 * applied only when the canonical name is absent, so an explicitly supplied
 * canonical value always wins. Returns a new object; `args` is not mutated.
 *
 * All membership tests are *own-property* checks. A legal argument whose name is
 * inherited from `Object.prototype` (for example `toString` or `hasOwnProperty`)
 * is therefore neither mistaken for an alias of an empty map nor blocked from
 * filling a canonical property of that same name.
 */
export function applyAliases(
  aliases: AliasMap,
  args: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  // Copy the canonical (non-alias) keys first so they take precedence.
  for (const key of Object.keys(args)) {
    if (!hasOwn(aliases, key)) {
      setOwn(result, key, args[key]);
    }
  }
  // Then fill each canonical name from its alias, but only when the canonical
  // name was not supplied explicitly above.
  for (const key of Object.keys(args)) {
    if (!hasOwn(aliases, key)) continue;
    const canonical = aliases[key] as string;
    if (!hasOwn(result, canonical)) {
      setOwn(result, canonical, args[key]);
    }
  }
  return result;
}
