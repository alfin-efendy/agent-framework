// A static walker over the runtime import graph of local modules (plan phase-1-wave-6-7
// section 8; the integrated review's import-isolation check).
//
// From a set of root modules it follows every STATIC runtime edge as Bun's transpiler scans
// it — `import … from`, `import "…"` and `export … from` (type-only and unused imports are
// erased at runtime and skipped; a dynamic `import()` is an explicit load boundary and is
// not followed) — through
// relative specifiers and the workspace packages (`@afw/<name>`, resolved through each
// package's own `package.json`). Built-in (`node:`, `bun:`) and third-party specifiers are
// leaves. The Phase-1 self-test uses it to prove that no offline fixture, double or
// rehearsal module is reachable from the production gate composition outside the explicit
// boundaries that may reach them.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import * as path from "node:path";

/** One static runtime edge between two local modules (repository-relative, `/`-separated). */
export interface ImportEdge {
  readonly from: string;
  readonly to: string;
}

/** The workspace packages of the repository by name (their package directory). */
function workspacePackages(repoRoot: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const group of ["packages", "servers", "plugins", "tests"]) {
    const dir = path.join(repoRoot, group);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      const manifest = path.join(dir, name, "package.json");
      if (!existsSync(manifest)) continue;
      try {
        const pkg = JSON.parse(readFileSync(manifest, "utf8")) as { name?: string };
        if (pkg.name) map.set(pkg.name, path.join(dir, name));
      } catch { /* not a package */ }
    }
  }
  return map;
}

function resolveFile(candidate: string): string | undefined {
  for (const file of [candidate, candidate + ".ts", candidate + ".js", path.join(candidate, "index.ts")]) {
    if (existsSync(file) && statSync(file).isFile()) return file;
  }
  return undefined;
}

/** Resolve a specifier of `fromFile` to a local module file (undefined: a built-in or third-party leaf). */
function resolveSpecifier(specifier: string, fromFile: string, packages: Map<string, string>): string | undefined {
  if (specifier.startsWith(".")) return resolveFile(path.resolve(path.dirname(fromFile), specifier));
  const match = /^(@[^/]+\/[^/]+|[^@/][^/]*)(\/.*)?$/.exec(specifier);
  const dir = match ? packages.get(match[1]!) : undefined;
  if (!dir) return undefined;
  if (match![2]) return resolveFile(path.join(dir, match![2]!));
  const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as { exports?: unknown; main?: string };
  const entry = exportTarget(pkg.exports) ?? pkg.main ?? "./src/index.ts";
  const file = resolveFile(path.join(dir, entry));
  if (!file) throw new Error(`the workspace package ${match![1]} does not resolve to a module file (${entry})`);
  return file;
}

/** The root export of a package's `exports` field as Bun resolves it (a string, or the `bun`/`import`/`default` condition). */
function exportTarget(exports: unknown): string | undefined {
  const pick = (value: unknown): string | undefined => {
    if (typeof value === "string") return value;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const conditions = value as Record<string, unknown>;
      for (const condition of ["bun", "import", "default"]) {
        const chosen = pick(conditions[condition]);
        if (chosen) return chosen;
      }
    }
    return undefined;
  };
  if (typeof exports === "string") return exports;
  if (exports && typeof exports === "object" && !Array.isArray(exports) && "." in exports) return pick((exports as Record<string, unknown>)["."]);
  return pick(exports);
}

const scanners = { ts: new Bun.Transpiler({ loader: "ts" }), js: new Bun.Transpiler({ loader: "js" }) };

/**
 * The static runtime specifiers of one module's source, as Bun's own transpiler scans them
 * (comments and strings are never mistaken for imports; type-only and unused value imports
 * are elided exactly as at run time; a dynamic `import()` is not a static edge).
 */
export function staticSpecifiers(source: string, file = "module.ts"): string[] {
  const scanner = /\.[cm]?js$/.test(file) ? scanners.js : scanners.ts;
  // A leading shebang line is not part of the module grammar the scanner accepts.
  const body = source.startsWith("#!") ? source.replace(/^#![^\n]*/, "") : source;
  try {
    return scanner.scanImports(body).filter((entry) => entry.kind === "import-statement").map((entry) => entry.path);
  } catch (error) {
    throw new Error(`the import scan of ${file} failed: ${(error as Error).message}`);
  }
}

/**
 * Walk the static runtime graph from `roots` (repository-relative paths). `stop(edge)`
 * returning true records the edge but does not descend into its target (an explicit
 * boundary). Returns every edge reached.
 */
export function walkImportGraph(repoRoot: string, roots: readonly string[], stop: (edge: ImportEdge) => boolean = () => false): ImportEdge[] {
  const packages = workspacePackages(repoRoot);
  const relative = (file: string) => path.relative(repoRoot, file).split(path.sep).join("/");
  const edges: ImportEdge[] = [];
  const seen = new Set<string>();
  const queue = roots.map((root) => path.join(repoRoot, root));
  while (queue.length > 0) {
    const file = queue.shift()!;
    const from = relative(file);
    if (seen.has(from)) continue;
    seen.add(from);
    // A data module (JSON, text) is a leaf: it imports nothing.
    if (!/\.(?:[cm]?[jt]s|tsx)$/.test(file)) continue;
    let source: string;
    try { source = readFileSync(file, "utf8"); } catch { continue; }
    for (const specifier of staticSpecifiers(source, file)) {
      const target = resolveSpecifier(specifier, file, packages);
      if (!target || target.includes(`${path.sep}node_modules${path.sep}`)) continue;
      const edge = { from, to: relative(target) };
      edges.push(edge);
      if (!stop(edge)) queue.push(target);
    }
  }
  return edges;
}

/** Whether a module path names an offline fixture, a double, a stub, a self-test or a rehearsal. */
export function isFixtureModule(modulePath: string): boolean {
  return /(^|[/_.-])(doubles?|fake|stub|offline|selftest|rehearsal)([/_.-]|$)/i.test(modulePath);
}
