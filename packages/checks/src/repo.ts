// Repository-root resolution and path containment helpers.
//
// Several checks must anchor to the REPOSITORY (not to whatever scan root they
// are handed): the forbidden-names digest file lives at `<repo>/scripts/…`
// regardless of the sub-path being scanned, and the external plaintext list must
// be proven to sit OUTSIDE the repository before it is read. Both need one
// canonical idea of where the repository is and whether a path is inside it.

import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The repository root, derived from this module's own location
 * (`packages/checks/src/repo.ts` → up three levels), independent of any scan
 * root. Resolved to a physical path when possible so junction/symlink checkouts
 * compare correctly.
 */
export function repoRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return canonical(resolve(here, "..", "..", ".."));
}

/** Resolve a path to its physical form when it exists; otherwise just resolve it. */
export function canonical(p: string): string {
  const resolved = resolve(p);
  try {
    return realpathSync.native(resolved);
  } catch {
    try {
      return realpathSync(resolved);
    } catch {
      return resolved;
    }
  }
}

/** Split an absolute path into whole components (drive letter included on Windows). */
function components(p: string): string[] {
  return resolve(p).split(/[\\/]+/).filter((s) => s.length > 0);
}

/**
 * True when `child` is `parent` or a descendant of it, compared by WHOLE path
 * components (case-insensitively on Windows). This never mistakes a sibling whose
 * name merely begins with the parent's (for example `repo-notes` next to `repo`)
 * for an inside path, which a lexical `startsWith` test does.
 */
export function isInside(parent: string, child: string): boolean {
  const pc = components(canonical(parent));
  const cc = components(canonical(child));
  if (cc.length < pc.length) return false;
  const fold = process.platform === "win32";
  for (let i = 0; i < pc.length; i++) {
    const a = fold ? pc[i]!.toLowerCase() : pc[i]!;
    const b = fold ? cc[i]!.toLowerCase() : cc[i]!;
    if (a !== b) return false;
  }
  return true;
}

/** True when `candidate` resolves to a path inside (or equal to) the repository. */
export function isRepositoryDescendant(candidate: string): boolean {
  return isInside(repoRoot(), candidate);
}
