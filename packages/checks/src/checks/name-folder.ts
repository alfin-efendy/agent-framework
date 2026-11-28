// name = folder — a component's declared identifier must equal its folder name.
//
// A skill whose declared `name` differs from its containing folder is skipped by
// hosts, so the mismatch is a hard failure. The rule applies to:
//   - skill Markdown files (frontmatter `name` vs the folder holding the skill);
//   - component manifests carrying a schema-defined `id` (pack/playbook/starter/
//     plugin) vs their folder (the last segment of a logical `pack/playbook` id);
//   - plugin entrypoints, whose `path` folder must equal their `name`.
// A shipped skill with no frontmatter (and so no name at all) is also a failure.

import type { Finding, ScanContext } from "../types.ts";
import { authoredFiles } from "../authored.ts";

export const ID = "name-folder";
export const TITLE = "a component's declared identifier equals its folder";

const FOLDER_NAMED_KEYS = new Set(["pack", "playbook", "starter", "plugin"]);

function lastSegment(id: string): string {
  const slash = id.lastIndexOf("/");
  return slash < 0 ? id : id.slice(slash + 1);
}

function baseName(p: string): string {
  const parts = p.split(/[\\/]/).filter((s) => s.length > 0);
  return parts.length > 0 ? parts[parts.length - 1]! : "";
}

export function run(ctx: ScanContext): Finding[] {
  const findings: Finding[] = [];
  for (const af of authoredFiles(ctx)) {
    if (af.kind === "skill") {
      if (af.missingFrontmatter || af.data === null) {
        findings.push({ check: ID, file: af.rel, message: "shipped skill has no YAML frontmatter (no name/description)" });
        continue;
      }
      if (typeof af.identifier !== "string" || af.identifier.length === 0) {
        findings.push({ check: ID, file: af.rel, message: "shipped skill frontmatter declares no name" });
        continue;
      }
      if (af.folder.length > 0 && af.identifier !== af.folder) {
        findings.push({
          check: ID,
          file: af.rel,
          message: `declared name "${af.identifier}" does not match its folder "${af.folder}"`,
        });
      }
      continue;
    }

    if (af.schemaKey !== undefined && FOLDER_NAMED_KEYS.has(af.schemaKey)) {
      if (typeof af.identifier === "string" && af.identifier.length > 0 && af.folder.length > 0) {
        const expected = lastSegment(af.identifier);
        if (expected !== af.folder) {
          findings.push({
            check: ID,
            file: af.rel,
            message: `declared id "${af.identifier}" does not match its folder "${af.folder}"`,
          });
        }
      }
      // A plugin's entrypoint path folder must equal its declared name.
      if (af.schemaKey === "plugin") {
        for (const ep of af.entrypoints) {
          if (typeof ep.name !== "string" || typeof ep.path !== "string") continue;
          const folder = baseName(ep.path);
          if (folder.length > 0 && folder !== ep.name) {
            findings.push({
              check: ID,
              file: af.rel,
              message: `entrypoint "${ep.name}" is installed at folder "${folder}" (path "${ep.path}"); they must match`,
            });
          }
        }
      }
    }
  }
  return findings;
}

export function note(ctx: ScanContext): string {
  const n = authoredFiles(ctx).filter(
    (a) => a.kind === "skill" || (a.schemaKey && FOLDER_NAMED_KEYS.has(a.schemaKey)),
  ).length;
  return `${n} named components checked against their folders`;
}
