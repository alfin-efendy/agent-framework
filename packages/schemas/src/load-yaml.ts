// YAML loading for authored formats. Authored files are YAML; the validator
// converts YAML to JSON (plain JS values) and validates in strict mode.

import { readFileSync } from "node:fs";
import { parse } from "yaml";

/** Parse a YAML string into a plain JavaScript value. */
export function parseYaml(text: string): unknown {
  return parse(text);
}

/** Read and parse a YAML file at `path` into a plain JavaScript value. */
export function loadYaml(path: string): unknown {
  return parse(readFileSync(path, "utf8"));
}
