// frontmatter + schema — every `*.afw.yaml` and `*.eval.yaml` validates against
// `@afw/schemas` in strict mode, and every shipped skill carries valid `name` and
// `description` frontmatter.
//
// The schema key comes from the file stem (plugin/pack/playbook/starter/hooks/mcp
// for `*.afw.yaml`, `eval` for `*.eval.yaml`). A parse error, an unrecognized
// stem, or a strict-mode validation failure is a finding. A skill has no JSON
// schema, but its frontmatter must parse and declare a non-empty name and
// description (a host shows both), so a frontmatter-less SKILL.md is a finding.

import { formatErrors, validate } from "@afw/schemas";
import type { Finding, ScanContext } from "../types.ts";
import { authoredFiles } from "../authored.ts";

export const ID = "frontmatter";
export const TITLE = "authored *.afw.yaml / *.eval.yaml and skill frontmatter are valid";

function frontmatterField(data: unknown, key: string): string | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const v = (data as Record<string, unknown>)[key];
  return typeof v === "string" ? v : undefined;
}

export function run(ctx: ScanContext): Finding[] {
  const findings: Finding[] = [];
  for (const af of authoredFiles(ctx)) {
    if (af.kind === "skill") {
      if (af.missingFrontmatter) {
        findings.push({ check: ID, file: af.rel, message: "shipped skill has no YAML frontmatter block" });
        continue;
      }
      if (af.parseError) {
        findings.push({ check: ID, file: af.rel, message: `skill frontmatter does not parse: ${af.parseError}` });
        continue;
      }
      const name = frontmatterField(af.data, "name");
      const description = frontmatterField(af.data, "description");
      if (!name || name.trim().length === 0) {
        findings.push({ check: ID, file: af.rel, message: "skill frontmatter is missing a non-empty name" });
      }
      if (!description || description.trim().length === 0) {
        findings.push({ check: ID, file: af.rel, message: "skill frontmatter is missing a non-empty description" });
      }
      continue;
    }
    if (af.parseError) {
      findings.push({ check: ID, file: af.rel, message: `YAML does not parse: ${af.parseError}` });
      continue;
    }
    if (af.kind === "afw" && af.unknownKey) {
      findings.push({
        check: ID,
        file: af.rel,
        message: "unknown authored format: the stem is not a known schema (plugin/pack/playbook/starter/hooks/mcp)",
      });
      continue;
    }
    if (!af.schemaKey) continue;
    const result = validate(af.schemaKey, af.data);
    if (!result.ok) {
      findings.push({
        check: ID,
        file: af.rel,
        message: `fails the ${af.schemaKey} schema: ${formatErrors(result.errors)}`,
      });
    }
  }
  return findings;
}

export function note(ctx: ScanContext): string {
  const n = authoredFiles(ctx).filter((a) => a.kind !== "skill").length;
  return `${n} authored YAML files validated in strict mode`;
}
