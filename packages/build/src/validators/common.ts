// The offline target-validator framework: one validator per emitted install root.
//
// A validator inspects an install root on disk (committed or freshly generated) and
// returns findings; it never runs a host and never writes. It checks the host's
// documented manifest shape and the loader-contract pieces the root must carry, so a
// structural regression in an emitter fails before any live host is involved. The
// live host validators (a host's own validate/doctor command) are separate steps in
// `hosts/` and report `unsupported` when the host is absent.

import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { validate } from "@afw/schemas";
import { isConfinedRelative } from "../paths.ts";

/** One validator finding. */
export interface ValidationFinding {
  readonly severity: "error" | "warning";
  /** The POSIX-relative file inside the root the finding concerns. */
  readonly file: string;
  readonly message: string;
}

/** The result of validating one install root. */
export interface TargetValidation {
  readonly target: string;
  readonly ok: boolean;
  readonly findings: readonly ValidationFinding[];
}

/** A validator for one target id. */
export type TargetValidator = (root: string) => TargetValidation;

/** A small collector the validators share. */
export class Findings {
  readonly list: ValidationFinding[] = [];
  error(file: string, message: string): void {
    this.list.push({ severity: "error", file, message });
  }
  warn(file: string, message: string): void {
    this.list.push({ severity: "warning", file, message });
  }
  check(condition: unknown, file: string, message: string): boolean {
    if (!condition) this.error(file, message);
    return Boolean(condition);
  }
  result(target: string): TargetValidation {
    return { target, ok: !this.list.some((f) => f.severity === "error"), findings: [...this.list] };
  }
}

/** Read and parse a JSON file inside the root, recording a finding on failure. */
export function readJson(root: string, rel: string, f: Findings): Record<string, unknown> | undefined {
  const abs = join(root, rel);
  if (!existsSync(abs)) {
    f.error(rel, "missing");
    return undefined;
  }
  try {
    const value = JSON.parse(readFileSync(abs, "utf8")) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      f.error(rel, "must be a JSON object");
      return undefined;
    }
    return value as Record<string, unknown>;
  } catch (err) {
    f.error(rel, `invalid JSON: ${(err as Error).message}`);
    return undefined;
  }
}

/** Every file under the root, POSIX-relative, sorted (directories walked, links reported). */
export function listFiles(root: string): { files: string[]; links: string[] } {
  const files: string[] = [];
  const links: string[] = [];
  const walk = (dir: string, rel: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      const relPath = rel ? `${rel}/${name}` : name;
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) links.push(relPath);
      else if (st.isDirectory()) walk(abs, relPath);
      else if (st.isFile()) files.push(relPath);
    }
  };
  if (existsSync(root) && statSync(root).isDirectory()) walk(root, "");
  return { files, links };
}

/** True when a manifest path is `./`-relative, confined and names an existing entry. */
export function checkRelativeRef(root: string, ref: unknown, owner: string, label: string, f: Findings, kind: "file" | "dir"): boolean {
  if (typeof ref !== "string" || !ref.startsWith("./")) {
    f.error(owner, `${label} must be a "./"-relative path`);
    return false;
  }
  const rel = posix.normalize(ref.slice(2));
  if (!isConfinedRelative(rel)) {
    f.error(owner, `${label} escapes the install root`);
    return false;
  }
  const abs = join(root, rel);
  const exists = existsSync(abs) && (kind === "dir" ? statSync(abs).isDirectory() : statSync(abs).isFile());
  return f.check(exists, owner, `${label} names a missing ${kind}: ${ref}`);
}

/** A machine-specific absolute path (a drive letter or a home directory) in text. */
const MACHINE_PATH = /(?:^|[\s"'(=])(?:[A-Za-z]:[\\/](?:Users|Documents|home)|\/home\/[a-z]|\/Users\/[A-Za-z])/;

/** Lines that look like a credential assignment (never allowed in an install root). */
const CREDENTIAL_ASSIGNMENT = /(?:api[_-]?key|secret|access[_-]?token|auth[_-]?token|password)\s*[:=]\s*["']?[A-Za-z0-9+/_-]{12,}/i;

/** A credential-shaped environment value. */
export function credentialShaped(value: string): boolean {
  return CREDENTIAL_ASSIGNMENT.test(value) || (/^[A-Za-z0-9+/=_-]{24,}$/.test(value) && /[A-Za-z]/.test(value) && /\d/.test(value));
}

/** The checks every install root shares: catalog, skills, files, links, endings. */
export function checkCommonRoot(root: string, f: Findings): void {
  const { files, links } = listFiles(root);
  f.check(files.length > 0, ".", "the install root is empty or missing");
  for (const link of links) f.error(link, "symbolic links are not allowed in an install root");

  const catalog = readJson(root, "catalog.json", f);
  if (catalog) {
    const verdict = validate("catalog", catalog);
    f.check(verdict.ok, "catalog.json", "does not validate against catalog.schema.json");
  }
  f.check(files.includes("resolve-catalog.mjs"), "resolve-catalog.mjs", "the bundled catalog resolver is missing");

  const skills = files.filter((p) => /^skills\/[^/]+\/SKILL\.md$/.test(p));
  f.check(skills.length > 0, "skills", "no entrypoint skill is shipped");
  for (const skill of skills) checkSkill(root, skill, f);

  for (const rel of files) {
    if (!/\.(?:json|mjs|js|ts|md|yaml|yml|py|toml|txt)$/.test(rel)) continue;
    const text = readFileSync(join(root, rel), "utf8");
    if (text.includes("\r")) f.error(rel, "contains CR bytes (install roots are LF only)");
    if (rel.startsWith("schemas/") || rel === "mcp/server.mjs") continue; // bundled, scanned by the repository checks
    if (MACHINE_PATH.test(text)) f.error(rel, "contains a machine-specific absolute path");
  }
}

/** A skill's front matter: `name` equals its folder, a non-empty `description`. */
export function checkSkill(root: string, rel: string, f: Findings): void {
  const folder = rel.split("/")[1]!;
  const text = readFileSync(join(root, rel), "utf8");
  const match = /^---\n([\s\S]*?)\n---/.exec(text);
  if (!f.check(match, rel, "SKILL.md has no front matter")) return;
  const fields = new Map<string, string>();
  for (const line of match![1]!.split("\n")) {
    const m = /^([A-Za-z_-]+):\s*(.*)$/.exec(line);
    if (m) fields.set(m[1]!, m[2]!.trim());
  }
  f.check(fields.get("name") === folder, rel, `front-matter name must equal the folder name "${folder}"`);
  const description = fields.get("description") ?? "";
  f.check(description.length > 0, rel, "front matter needs a non-empty description");
  f.check(/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(folder) && folder.length <= 64, rel, "skill folder names are 1-64 lowercase kebab-case characters");
}

/** A stdio MCP server entry: a single-token command, confined existing args, no credential. */
export function checkStdioServer(root: string, file: string, id: string, server: Record<string, unknown>, f: Findings, opts: { cwdForm: "dot" | "plugin-root-variable" | "absent" }): void {
  const where = `${file} (${id})`;
  const command = server["command"];
  f.check(typeof command === "string" && command.length > 0 && !/\s/.test(command), where, "the launch command must be a single token");
  const args = server["args"];
  if (f.check(Array.isArray(args) && args.every((a) => typeof a === "string"), where, "args must be an array of strings")) {
    for (const arg of args as string[]) {
      if (arg.startsWith("-")) continue;
      const rel = arg.replace(/^\$\{PLUGIN_ROOT\}\//, "");
      if (!isConfinedRelative(rel)) {
        f.error(where, `launch argument escapes the install root: ${arg}`);
        continue;
      }
      f.check(existsSync(join(root, rel)), where, `launch argument names a missing file: ${arg}`);
    }
  }
  const env = server["env"];
  if (env !== undefined) {
    if (f.check(env && typeof env === "object" && !Array.isArray(env), where, "env must be an object")) {
      for (const [key, value] of Object.entries(env as Record<string, unknown>)) {
        f.check(typeof value === "string" && !credentialShaped(value), where, `env ${key} carries a credential-shaped value`);
      }
    }
  }
  const cwd = server["cwd"];
  if (opts.cwdForm === "dot") f.check(cwd === ".", where, `cwd must be "." (the install root), got ${JSON.stringify(cwd)}`);
  else if (opts.cwdForm === "plugin-root-variable") f.check(cwd === "${PLUGIN_ROOT}", where, "cwd must be the plugin-root variable");
  else f.check(cwd === undefined, where, "cwd must be absent");
}

/** A generated hook adapter exists, imports the shared module, and that module exists. */
export function checkAdapter(root: string, rel: string, sharedModule: string, f: Findings): void {
  const abs = join(root, rel);
  if (!f.check(existsSync(abs) && statSync(abs).isFile(), rel, "the generated hook adapter is missing")) return;
  const text = readFileSync(abs, "utf8");
  f.check(text.includes(sharedModule), rel, `the adapter does not import the shared hook module ${sharedModule}`);
  f.check(/import\s*\{\s*\w+\s+as\s+evaluateHook\s*\}\s*from/.test(text), rel, "the adapter must import the one shared export under the evaluateHook alias");
  f.check(existsSync(join(root, sharedModule)), sharedModule, "the shared hook module is missing");
}

/** Keys of an object outside an allowed (closed) set. */
export function unknownKeys(value: Record<string, unknown>, allowed: readonly string[]): string[] {
  return Object.keys(value).filter((key) => !allowed.includes(key));
}

/** The distinguishable loader token pattern for a target. */
export function tokenPattern(target: string): RegExp {
  return new RegExp(`^afw-loader-${target}-[a-z0-9-]+$`);
}
