// provenance — shipped examples and fixtures are recorded as original work.
//
// AGENTS.md and the spec require a reviewable provenance record proving that
// every shipped example and fixture is original (nothing vendored from a
// third-party project). A `provenance.afw.json` manifest governs its directory
// subtree: `{ entries: [{ path, origin, note? }] }`, where `origin` must declare
// original work. The check verifies, for every provenance scope:
//   - each entry resolves to a file that exists and declares an allowed origin;
//   - COVERAGE: every shipped file under the scope (down to the next nested
//     manifest) is listed — an unrecorded example or asset is a failure.
//
// This is independent of the licence-header scan: a file can carry a clean
// Apache header and still be an unrecorded third-party asset, which only the
// coverage check catches. Phase 0 ships the provenance for this package's own
// fixtures; a repository-wide record covering every package is integration work.

import type { Finding, ScanContext, ScanFile } from "../types.ts";

export const ID = "provenance";
export const TITLE = "shipped examples and fixtures are recorded original work";

const MANIFEST = "provenance.afw.json";
const ALLOWED_ORIGINS = new Set(["original"]);

interface Entry {
  path?: unknown;
  origin?: unknown;
  note?: unknown;
}

function dirOf(rel: string): string {
  const slash = rel.lastIndexOf("/");
  return slash < 0 ? "" : rel.slice(0, slash);
}

function baseName(rel: string): string {
  return rel.slice(rel.lastIndexOf("/") + 1);
}

function joinRel(dir: string, rel: string): string {
  const parts = (dir ? `${dir}/${rel}` : rel).split("/");
  const out: string[] = [];
  for (const p of parts) {
    if (p === "" || p === ".") continue;
    if (p === "..") out.pop();
    else out.push(p);
  }
  return out.join("/");
}

/** True when `rel` is inside directory `dir` (or `dir` is the root ""). */
function underDir(dir: string, rel: string): boolean {
  if (dir === "") return true;
  return rel === dir || rel.startsWith(`${dir}/`);
}

export function run(ctx: ScanContext): Finding[] {
  const findings: Finding[] = [];
  const manifests = ctx.files.filter((f) => f.text !== null && baseName(f.rel) === MANIFEST);
  if (manifests.length === 0) return findings;

  const manifestDirs = manifests.map((m) => dirOf(m.rel));
  const byRel = new Map<string, ScanFile>();
  for (const f of ctx.files) byRel.set(f.rel, f);

  // The deepest manifest directory governing a file, so nested scopes own their
  // own files and an outer scope never double-requires them.
  function governingDir(rel: string): string | undefined {
    let best: string | undefined;
    for (const d of manifestDirs) {
      if (!underDir(d, rel)) continue;
      if (best === undefined || d.length > best.length) best = d;
    }
    return best;
  }

  for (const manifest of manifests) {
    const scope = dirOf(manifest.rel);
    let parsed: unknown;
    try {
      parsed = JSON.parse(manifest.text!);
    } catch (e) {
      findings.push({ check: ID, file: manifest.rel, message: `provenance record does not parse: ${(e as Error).message}` });
      continue;
    }
    if (parsed === null || typeof parsed !== "object") {
      findings.push({ check: ID, file: manifest.rel, message: "provenance record is not an object" });
      continue;
    }
    const entriesValue = (parsed as { entries?: unknown }).entries;
    if (!Array.isArray(entriesValue)) {
      findings.push({ check: ID, file: manifest.rel, message: "provenance record has no entries array" });
      continue;
    }
    const covered = new Set<string>();
    (entriesValue as Entry[]).forEach((entry, i) => {
      const at = `entry ${i}`;
      if (typeof entry.path !== "string" || entry.path.length === 0) {
        findings.push({ check: ID, file: manifest.rel, message: `${at}: missing path` });
        return;
      }
      const target = joinRel(scope, entry.path);
      covered.add(target);
      if (typeof entry.origin !== "string" || !ALLOWED_ORIGINS.has(entry.origin.toLowerCase())) {
        findings.push({
          check: ID,
          file: manifest.rel,
          message: `${at} (${entry.path}): origin must declare original work, got "${String(entry.origin)}"`,
        });
      }
      if (!byRel.has(target)) {
        findings.push({ check: ID, file: manifest.rel, message: `${at}: recorded file not found: ${entry.path}` });
      }
    });

    // Coverage: every shipped file this manifest governs must be recorded.
    for (const f of ctx.files) {
      if (f.rel === manifest.rel) continue;
      if (baseName(f.rel) === MANIFEST) continue;
      if (!underDir(scope, f.rel)) continue;
      if (governingDir(f.rel) !== scope) continue; // owned by a nested manifest
      if (!covered.has(f.rel)) {
        findings.push({
          check: ID,
          file: f.rel,
          message: `shipped file is not recorded in ${manifest.rel} (provenance coverage gap)`,
        });
      }
    }
  }
  return findings;
}

export function note(ctx: ScanContext): string {
  const n = ctx.files.filter((f) => baseName(f.rel) === MANIFEST).length;
  return n === 0 ? "no provenance records in scope" : `${n} provenance record(s) cover their shipped files`;
}
