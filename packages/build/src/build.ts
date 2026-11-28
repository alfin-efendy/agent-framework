// `afw build` and `afw build --check`.
//
//   build()      -- validate the source and write every target under `outDir`.
//   buildCheck() -- regenerate into a fresh temp directory and compare, file for
//                   file, against a committed reference tree; report any drift
//                   and never touch the reference.
//
// The library takes explicit paths only: the caller (the `afw` CLI, T7) resolves
// the source, the committed `targets/` and a temp directory under the work root
// and passes them in, so nothing machine-specific is baked in here.

import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { EmitterRegistry } from "./emitter.ts";
import { generate } from "./generate.ts";
import type { GenerateResult } from "./generate.ts";
import { hashTree } from "./fs-util.ts";
import { defaultRegistry } from "./registry.ts";

export interface BuildOptions {
  sourceDir: string;
  outDir: string;
  registry?: EmitterRegistry;
  only?: string[];
}

/** `afw build`: write every target under `outDir`. */
export function build(opts: BuildOptions): GenerateResult {
  return generate(opts);
}

export type DriftKind = "missing" | "extra" | "changed";

export interface Drift {
  /** The target id the drift was found in. */
  target: string;
  /** The POSIX-relative path within the target root. */
  path: string;
  /** missing = in reference not generated; extra = generated not in reference. */
  kind: DriftKind;
}

export interface CheckOptions {
  sourceDir: string;
  /** The committed reference tree (its `<target>/<plugin>` roots are compared). */
  referenceDir: string;
  /** A writable directory under the work root; a fresh subdir is used and removed. */
  tempDir: string;
  registry?: EmitterRegistry;
  only?: string[];
}

export interface CheckResult {
  ok: boolean;
  drift: Drift[];
  /** The target ids that were checked. */
  targets: string[];
}

/** Split a whole-tree relative path into a {target, path} pair for reporting. */
function classifyTreePath(
  fullPath: string,
  prefixes: { prefix: string; target: string }[],
): { target: string; path: string } {
  for (const { prefix, target } of prefixes) {
    if (fullPath === prefix) return { target, path: "" };
    if (fullPath.startsWith(prefix + "/")) {
      return { target, path: fullPath.slice(prefix.length + 1) };
    }
  }
  // A file outside every expected target root (a stale sibling, an obsolete
  // target directory, or stray content): report it under its first segment.
  const slash = fullPath.indexOf("/");
  if (slash === -1) return { target: "(tree)", path: fullPath };
  return { target: fullPath.slice(0, slash), path: fullPath.slice(slash + 1) };
}

/**
 * `afw build --check`: regenerate into a throwaway directory under `tempDir` and
 * compare against `referenceDir`. An unrestricted check compares the complete
 * output and reference trees, so a stale sibling plugin, an obsolete target
 * directory or any stray file is reported as drift. A scoped check (explicit
 * `only`) compares just the selected targets' roots, leaving the rest untouched.
 * Returns `ok: false` with the per-file drift on any difference; the reference is
 * never written.
 */
export function buildCheck(opts: CheckOptions): CheckResult {
  const registry = opts.registry ?? defaultRegistry();
  const scratch = mkdtempSync(join(opts.tempDir, "afw-build-check-"));
  try {
    const generated = generate({
      sourceDir: opts.sourceDir,
      outDir: scratch,
      registry,
      ...(opts.only ? { only: opts.only } : {}),
    });

    const drift: Drift[] = [];
    const targets = generated.targets.map((t) => t.id);
    const scoped = opts.only !== undefined && opts.only.length > 0;

    if (scoped) {
      // Per-target comparison: only the selected target roots are inspected.
      for (const target of generated.targets) {
        const referenceRoot = join(opts.referenceDir, target.id, generated.pluginId);
        diffTrees(hashTree(target.root), hashTree(referenceRoot), (path, kind) =>
          drift.push({ target: target.id, path, kind }),
        );
      }
    } else {
      // Whole-tree comparison: the complete generated tree versus the complete
      // reference tree, so nothing outside the expected roots slips through.
      const prefixes = generated.targets.map((t) => ({
        prefix: `${t.id}/${generated.pluginId}`,
        target: t.id,
      }));
      diffTrees(hashTree(scratch), hashTree(opts.referenceDir), (path, kind) => {
        const { target, path: rel } = classifyTreePath(path, prefixes);
        drift.push({ target, path: rel, kind });
      });
    }

    return { ok: drift.length === 0, drift, targets };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Compare two {path -> hash} trees, reporting missing/extra/changed per path. */
function diffTrees(
  generatedTree: Map<string, string>,
  referenceTree: Map<string, string>,
  report: (path: string, kind: DriftKind) => void,
): void {
  const allPaths = new Set<string>([...generatedTree.keys(), ...referenceTree.keys()]);
  for (const path of [...allPaths].sort()) {
    const gen = generatedTree.get(path);
    const ref = referenceTree.get(path);
    if (gen === undefined) {
      report(path, "missing");
    } else if (ref === undefined) {
      report(path, "extra");
    } else if (gen !== ref) {
      report(path, "changed");
    }
  }
}

/** A one-line-per-drift human summary for a check receipt. */
export function formatDrift(result: CheckResult): string {
  if (result.ok) {
    return `afw build --check: no drift across ${result.targets.length} target(s): ${result.targets.join(", ")}`;
  }
  const lines = result.drift.map((d) => `  ${d.kind} ${d.target}/${d.path}`);
  return [`afw build --check: ${result.drift.length} drift(s):`, ...lines].join("\n");
}
