// Path-confinement helpers. Every generated path is derived from authored input
// (handler ids, emitter ids, server launch args, variant paths), so the build
// validates those components and checks that each normalized destination lands
// inside its assigned target root before anything is written. This keeps a
// malicious or mistaken authored string from escaping the target directory.

import { isAbsolute, normalize, relative, resolve, sep } from "node:path";
import { BuildError } from "./errors.ts";

/**
 * Whether `id` is a single, safe path component: non-empty, no path separator
 * (either slash), and not a directory-traversal name (`.` or `..`).
 */
export function isSinglePathComponent(id: string): boolean {
  if (id.length === 0) return false;
  if (id === "." || id === "..") return false;
  if (id.includes("/") || id.includes("\\")) return false;
  if (id.includes("\0")) return false;
  return true;
}

/** Throw a BuildError unless `id` is a single, safe path component. */
export function assertSinglePathComponent(id: string, label: string): void {
  if (!isSinglePathComponent(id)) {
    throw new BuildError(
      "unsafe-path",
      `${label} "${id}" must be a single path component (no separators, not "." or "..")`,
    );
  }
}

/**
 * Whether `rel` is a safe relative path that stays inside its root: not
 * absolute, no Windows drive root, and no `..` segment that would climb out.
 */
export function isConfinedRelative(rel: string): boolean {
  if (rel.length === 0) return false;
  if (isAbsolute(rel)) return false;
  // A leading drive letter (e.g. `C:foo`) is absolute-ish on Windows even when
  // `isAbsolute` is lenient about the backslash; reject it explicitly.
  if (/^[A-Za-z]:/.test(rel)) return false;
  const normalized = normalize(rel);
  if (normalized === ".." || normalized.startsWith(".." + sep) || normalized.startsWith("../")) {
    return false;
  }
  return true;
}

/** Throw a BuildError unless `rel` is a confined relative path. */
export function assertConfinedRelative(rel: string, label: string): void {
  if (!isConfinedRelative(rel)) {
    throw new BuildError(
      "unsafe-path",
      `${label} "${rel}" must be a relative path confined to its root (no absolute path, no "..")`,
    );
  }
}

/**
 * Resolve `relPath` under `root` and confirm the result stays inside `root`.
 * Returns the absolute destination; throws a BuildError when it would escape.
 */
export function resolveWithinRoot(root: string, relPath: string, label: string): string {
  const rootAbs = resolve(root);
  const dest = resolve(rootAbs, relPath);
  const rel = relative(rootAbs, dest);
  if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
    throw new BuildError(
      "unsafe-path",
      `${label} "${relPath}" resolves outside its target root`,
    );
  }
  return dest;
}
