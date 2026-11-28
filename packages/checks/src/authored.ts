// Discovery of authored component files for the authored-format checks
// (frontmatter/schema, name=folder, description limits, size budgets).
//
// Authored formats:
//   - `*.afw.yaml`   — a component manifest; its schema key is the dotted stem
//                      before `.afw.yaml` (plugin/pack/playbook/starter/hooks/mcp);
//   - `*.eval.yaml`  — an eval case, validated against the `eval` schema;
//   - a Markdown skill file with YAML frontmatter (`name` / `description`).
//
// Parsing uses the YAML reader re-exported by `@afw/schemas`, so authored files
// are read the same way the validator reads them.

import { parseYaml, SCHEMA_KEYS, type SchemaKey } from "@afw/schemas";
import type { ScanContext, ScanFile } from "./types.ts";
import { textFiles } from "./walk.ts";

const AFW_KEYS = new Set<SchemaKey>(["plugin", "pack", "playbook", "starter", "hooks", "mcp"]);

export interface AuthoredDescription {
  path: string;
  value: string;
}

export interface AuthoredEntrypoint {
  name?: string | undefined;
  path?: string | undefined;
  description?: string | undefined;
}

export interface AuthoredFile {
  file: ScanFile;
  rel: string;
  kind: "afw" | "eval" | "skill";
  /** Immediate parent folder name (empty at the root). */
  folder: string;
  /** Schema lookup key for afw/eval files; undefined for a skill. */
  schemaKey?: SchemaKey | undefined;
  /** `true` when the `*.afw.yaml` stem is not a known schema key. */
  unknownKey?: boolean | undefined;
  /** `true` when the file has no parseable frontmatter at all (skills only). */
  missingFrontmatter?: boolean | undefined;
  /** Parsed data (YAML document, or skill frontmatter object); null on error. */
  data: unknown;
  parseError?: string | undefined;
  /** Declared top-level `name`, if any (skill frontmatter / named manifests). */
  name?: string | undefined;
  /**
   * The schema-defined identifier a host sees: a manifest's `id`
   * (pack/playbook/starter/plugin), or a skill's frontmatter `name`.
   */
  identifier?: string | undefined;
  /** Declared entrypoints (plugin manifests only). */
  entrypoints: AuthoredEntrypoint[];
  /** Every description string found, with a path label. */
  descriptions: AuthoredDescription[];
}

function parentFolder(rel: string): string {
  const parts = rel.split("/");
  return parts.length >= 2 ? parts[parts.length - 2]! : "";
}

function schemaKeyForAfw(rel: string): { key?: SchemaKey; unknown: boolean } {
  const base = rel.slice(rel.lastIndexOf("/") + 1).replace(/\.afw\.yaml$/i, "");
  const stem = base.includes(".") ? base.slice(base.lastIndexOf(".") + 1) : base;
  const lower = stem.toLowerCase() as SchemaKey;
  if (AFW_KEYS.has(lower) && SCHEMA_KEYS.includes(lower)) return { key: lower, unknown: false };
  return { unknown: true };
}

/** Collect description strings from a parsed component, with path labels. */
function collectDescriptions(data: unknown): AuthoredDescription[] {
  const out: AuthoredDescription[] = [];
  if (typeof data !== "object" || data === null) return out;
  const record = data as Record<string, unknown>;
  if (typeof record.description === "string") {
    out.push({ path: "description", value: record.description });
  }
  if (Array.isArray(record.entrypoints)) {
    record.entrypoints.forEach((e, i) => {
      if (e && typeof e === "object" && typeof (e as Record<string, unknown>).description === "string") {
        out.push({ path: `entrypoints[${i}].description`, value: (e as Record<string, unknown>).description as string });
      }
    });
  }
  return out;
}

function topLevelName(data: unknown): string | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const n = (data as Record<string, unknown>).name;
  return typeof n === "string" ? n : undefined;
}

function topLevelId(data: unknown): string | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const id = (data as Record<string, unknown>).id;
  return typeof id === "string" ? id : undefined;
}

/** Collect declared entrypoints (name/path/description) from a plugin manifest. */
function collectEntrypoints(data: unknown): AuthoredEntrypoint[] {
  const out: AuthoredEntrypoint[] = [];
  if (typeof data !== "object" || data === null) return out;
  const eps = (data as Record<string, unknown>).entrypoints;
  if (!Array.isArray(eps)) return out;
  for (const e of eps) {
    if (!e || typeof e !== "object") continue;
    const r = e as Record<string, unknown>;
    out.push({
      name: typeof r.name === "string" ? r.name : undefined,
      path: typeof r.path === "string" ? r.path : undefined,
      description: typeof r.description === "string" ? r.description : undefined,
    });
  }
  return out;
}

/** Parse YAML frontmatter from a Markdown file, returning the object or null. */
function parseFrontmatter(text: string): { data: unknown; error?: string } | undefined {
  if (!text.startsWith("---")) return undefined;
  const end = text.indexOf("\n---", 3);
  if (end < 0) return undefined;
  const block = text.slice(text.indexOf("\n") + 1, end);
  try {
    return { data: parseYaml(block) };
  } catch (e) {
    return { data: null, error: (e as Error).message };
  }
}

function isSkillMarkdown(rel: string): boolean {
  const base = rel.slice(rel.lastIndexOf("/") + 1).toLowerCase();
  return base === "skill.md" || base.endsWith(".skill.md");
}

export function authoredFiles(ctx: ScanContext): AuthoredFile[] {
  const out: AuthoredFile[] = [];
  for (const file of textFiles(ctx)) {
    const rel = file.rel;
    const lower = rel.toLowerCase();
    if (lower.endsWith(".afw.yaml")) {
      const { key, unknown } = schemaKeyForAfw(rel);
      let data: unknown = null;
      let parseError: string | undefined;
      try {
        data = parseYaml(file.text);
      } catch (e) {
        parseError = (e as Error).message;
      }
      out.push({
        file, rel, kind: "afw", folder: parentFolder(rel), schemaKey: key, unknownKey: unknown,
        data, parseError, name: topLevelName(data), identifier: topLevelId(data),
        entrypoints: collectEntrypoints(data), descriptions: collectDescriptions(data),
      });
    } else if (lower.endsWith(".eval.yaml")) {
      let data: unknown = null;
      let parseError: string | undefined;
      try {
        data = parseYaml(file.text);
      } catch (e) {
        parseError = (e as Error).message;
      }
      out.push({
        file, rel, kind: "eval", folder: parentFolder(rel), schemaKey: "eval",
        data, parseError, name: topLevelName(data), identifier: topLevelId(data),
        entrypoints: [], descriptions: collectDescriptions(data),
      });
    } else if (isSkillMarkdown(rel)) {
      const fm = parseFrontmatter(file.text);
      const data = fm?.data ?? null;
      const name = topLevelName(data);
      out.push({
        file, rel, kind: "skill", folder: parentFolder(rel), data, parseError: fm?.error,
        missingFrontmatter: fm === undefined, name, identifier: name,
        entrypoints: [], descriptions: collectDescriptions(data),
      });
    }
  }
  return out;
}
