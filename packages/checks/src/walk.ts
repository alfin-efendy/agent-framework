// Build a `ScanContext` from a scan root.
//
// Two entry points:
//   - `scanRepo(root)` enumerates the TRACKED paths with Git (`git ls-files`)
//     and additionally walks the generated `targets/` install roots on disk, so
//     the repository-wide aggregate sees every tracked fixture and every
//     generated target. Unreadable tracked paths are recorded, never dropped.
//   - `scan(root)` walks the filesystem directly and is used for a single
//     check's fixture directory (where Git is not involved) and for ad-hoc
//     sub-path scans.
//
// The per-check negative-fixture exceptions are applied in `run.ts` (the
// content-safety checks keep scanning fixtures; the structural checks do not),
// so the walker itself keeps every discovered file.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ScanContext, ScanFile } from "./types.ts";

/** Directory names skipped at any depth by the filesystem walker. */
const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  ".cache",
  ".bun",
  "coverage",
]);

/**
 * Directory names skipped only when they sit directly at the scan root. These
 * mirror the repo-root-anchored work-root sentinels in `.gitignore`, so a nested
 * source directory that happens to share the name is never excluded.
 */
const SKIP_ROOT_DIRS = new Set([
  "work-root",
  ".afw-work",
  "runs",
  "worktrees",
  "homes",
  "targets",
]);

/** File extensions treated as binary (not decoded, not line-scanned). */
const BINARY_EXT = new Set([
  ".wasm",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".ico",
  ".pdf",
  ".zip",
  ".gz",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".mp4",
  ".webp",
]);

/** True when a file name matches an ignored, generated artifact. */
function isIgnoredFile(name: string): boolean {
  if (name.endsWith(".log")) return true;
  if (name.endsWith(".tsbuildinfo")) return true;
  // The plaintext forbidden-names list is deliberately kept out of the tree;
  // never read it as scan content even if a copy is dropped in.
  if (name === "forbidden-names.txt") return true;
  if (name.endsWith(".forbidden-names.txt")) return true;
  if (name === ".DS_Store" || name === "Thumbs.db") return true;
  if (name.endsWith(".swp")) return true;
  return false;
}

function lowerExt(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot).toLowerCase();
}

/** True when the byte buffer looks like binary content (contains a NUL). */
function looksBinary(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, 8000);
  for (let i = 0; i < limit; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

/** Build a `ScanFile` for an absolute path already known to exist, or `null`. */
function readScanFile(root: string, abs: string): ScanFile | null {
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(abs);
  } catch {
    return null;
  }
  const name = abs.slice(abs.replace(/\\/g, "/").lastIndexOf("/") + 1);
  const binary = BINARY_EXT.has(lowerExt(name)) || looksBinary(bytes);
  const rel = abs.slice(root.length + 1).split("\\").join("/");
  return { rel, abs, bytes, text: binary ? null : Buffer.from(bytes).toString("utf8") };
}

interface WalkOptions {
  /** When set, `targets/` is included (used by the build-drift fixture lane). */
  includeTargets?: boolean | undefined;
}

function walkDir(root: string, dir: string, depth: number, opts: WalkOptions, out: ScanFile[]): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const name = entry.name;
    const abs = join(dir, name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(name)) continue;
      if (depth === 0 && SKIP_ROOT_DIRS.has(name)) {
        if (!(name === "targets" && opts.includeTargets)) continue;
      }
      walkDir(root, abs, depth + 1, opts, out);
      continue;
    }
    if (!entry.isFile()) continue;
    if (isIgnoredFile(name)) continue;
    const file = readScanFile(root, abs);
    if (file) out.push(file);
  }
}

/** Walk the on-disk `targets/` install roots under `root` into `out`. */
function walkTargets(root: string, out: ScanFile[], seen: Set<string>): void {
  const targets = join(root, "targets");
  if (!existsSync(targets)) return;
  try {
    if (!statSync(targets).isDirectory()) return;
  } catch {
    return;
  }
  const found: ScanFile[] = [];
  walkDir(root, targets, 1, {}, found);
  for (const f of found) {
    if (seen.has(f.rel)) continue;
    seen.add(f.rel);
    out.push(f);
  }
}

/** Build a `ScanContext` for `root`, walking the filesystem (no Git). */
export function scan(
  root: string,
  opts: { isRepoRoot?: boolean; includeTargets?: boolean } = {},
): ScanContext {
  const files: ScanFile[] = [];
  const isRoot = opts.isRepoRoot ?? false;
  try {
    if (!statSync(root).isDirectory()) {
      return { root, isRepoRoot: isRoot, files };
    }
  } catch {
    return { root, isRepoRoot: isRoot, files };
  }
  walkDir(root, root, 0, { includeTargets: opts.includeTargets }, files);
  return { root, isRepoRoot: isRoot, files };
}

/** Enumerate tracked paths with Git; returns `null` when Git is unavailable. */
function gitTrackedPaths(root: string): string[] | null {
  try {
    const out = execFileSync("git", ["-C", root, "ls-files", "-z"], {
      encoding: "buffer",
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const text = out.toString("utf8");
    return text.split("\0").filter((p) => p.length > 0);
  } catch {
    return null;
  }
}

/**
 * Build a `ScanContext` for the repository root from the TRACKED paths (Git) plus
 * the generated `targets/` roots. When Git is unavailable it falls back to a
 * filesystem walk that includes `targets/`. Unreadable tracked paths are recorded
 * on the context rather than dropped.
 */
export function scanRepo(root: string): ScanContext {
  const tracked = gitTrackedPaths(root);
  if (tracked === null) {
    const ctx = scan(root, { isRepoRoot: true, includeTargets: true });
    ctx.isRepoRoot = true;
    return ctx;
  }
  const files: ScanFile[] = [];
  const seen = new Set<string>();
  const unreadable: string[] = [];
  for (const rel of tracked) {
    if (seen.has(rel)) continue;
    const base = rel.slice(rel.lastIndexOf("/") + 1);
    if (isIgnoredFile(base)) {
      seen.add(rel);
      continue;
    }
    const abs = join(root, rel);
    const file = readScanFile(root, abs);
    if (!file) {
      unreadable.push(rel);
      continue;
    }
    seen.add(rel);
    files.push(file);
  }
  walkTargets(root, files, seen);
  return { root, isRepoRoot: true, files, unreadable: unreadable.length > 0 ? unreadable : undefined };
}

/** A scan file whose `text` is known to be present (not binary). */
export type TextScanFile = ScanFile & { text: string };

/** The text files among a context's files (binaries dropped). */
export function textFiles(ctx: ScanContext): TextScanFile[] {
  return ctx.files.filter((f): f is TextScanFile => f.text !== null);
}
