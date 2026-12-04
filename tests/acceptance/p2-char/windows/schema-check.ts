// A strict validator for the JSON Schema subset the characterization record schema uses:
// type (one or several), const, enum, required, properties, additionalProperties
// (boolean or schema), items, minItems, maxItems, minLength, pattern, minimum and local
// `$ref` into `$defs`. An unknown keyword in the schema is refused, so the schema can
// never silently ask for a check this validator does not perform.

type Schema = Record<string, unknown>;

const KNOWN = new Set([
  "$schema", "$id", "title", "description", "$defs", "$ref", "type", "const", "enum", "required", "properties", "additionalProperties",
  "items", "minItems", "maxItems", "minLength", "pattern", "minimum",
]);

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function matchesType(value: unknown, type: string): boolean {
  const actual = typeOf(value);
  return actual === type || (type === "number" && actual === "integer");
}

/** Validate `value` against `schema`; returns every violation as `<path>: <message>`. */
export function validate(schema: Schema, value: unknown): string[] {
  const errors: string[] = [];
  const root = schema;
  const resolve = (ref: string): Schema => {
    const match = /^#\/\$defs\/([A-Za-z0-9_-]+)$/.exec(ref);
    const target = match ? (root.$defs as Record<string, Schema> | undefined)?.[match[1]!] : undefined;
    if (!target) throw new Error(`unresolvable $ref ${ref}`);
    return target;
  };
  const walk = (node: Schema, data: unknown, path: string): void => {
    for (const key of Object.keys(node)) if (!KNOWN.has(key)) throw new Error(`schema keyword ${key} at ${path} is not supported`);
    if (typeof node.$ref === "string") {
      walk(resolve(node.$ref), data, path);
      return;
    }
    if (node.type !== undefined) {
      const types = Array.isArray(node.type) ? (node.type as string[]) : [node.type as string];
      if (!types.some((type) => matchesType(data, type))) {
        errors.push(`${path}: expected ${types.join(" or ")}, got ${typeOf(data)}`);
        return;
      }
    }
    if ("const" in node && JSON.stringify(node.const) !== JSON.stringify(data)) errors.push(`${path}: expected ${JSON.stringify(node.const)}`);
    if (Array.isArray(node.enum) && !node.enum.some((entry) => JSON.stringify(entry) === JSON.stringify(data))) {
      errors.push(`${path}: ${JSON.stringify(data)} is not one of ${JSON.stringify(node.enum)}`);
    }
    if (typeof data === "string") {
      if (typeof node.minLength === "number" && data.length < node.minLength) errors.push(`${path}: shorter than ${node.minLength}`);
      if (typeof node.pattern === "string" && !new RegExp(node.pattern).test(data)) errors.push(`${path}: does not match ${node.pattern}`);
    }
    if (typeof data === "number" && typeof node.minimum === "number" && data < node.minimum) errors.push(`${path}: below ${node.minimum}`);
    if (Array.isArray(data)) {
      if (typeof node.minItems === "number" && data.length < node.minItems) errors.push(`${path}: fewer than ${node.minItems} items`);
      if (typeof node.maxItems === "number" && data.length > node.maxItems) errors.push(`${path}: more than ${node.maxItems} items`);
      if (node.items && typeof node.items === "object") data.forEach((entry, index) => walk(node.items as Schema, entry, `${path}[${index}]`));
    }
    if (typeOf(data) === "object") {
      const object = data as Record<string, unknown>;
      const properties = (node.properties ?? {}) as Record<string, Schema>;
      for (const key of (node.required ?? []) as string[]) if (!(key in object)) errors.push(`${path}: missing required ${key}`);
      for (const [key, entry] of Object.entries(object)) {
        if (key in properties) walk(properties[key]!, entry, `${path}.${key}`);
        else if (node.additionalProperties === false) errors.push(`${path}: unexpected property ${key}`);
        else if (node.additionalProperties && typeof node.additionalProperties === "object") walk(node.additionalProperties as Schema, entry, `${path}.${key}`);
      }
    }
  };
  walk(schema, value, "$");
  return errors;
}
