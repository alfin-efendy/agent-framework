// Deterministic filesystem helpers for generation and drift checking: write a
// text file (LF, UTF-8, no BOM) creating parents, hash contents, and walk a
// target tree into a sorted {relativePath -> sha256} map.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

/** SHA-256 of a UTF-8 string, hex. */
export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** SHA-256 of a file's raw bytes, hex. */
export function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * Write a generated text file at `absPath`, creating parent directories. The
 * contents are written verbatim as UTF-8; generated content already uses LF.
 */
export function writeTextFile(absPath: string, contents: string): void {
  mkdirSync(dirname(absPath), { recursive: true });
  writeFileSync(absPath, contents, { encoding: "utf8" });
}

/** A relative path with POSIX separators (so a tree map is OS-independent). */
export function toPosix(p: string): string {
  return sep === "/" ? p : p.split(sep).join("/");
}

/**
 * Walk a directory tree into a sorted map of POSIX-relative path -> sha256 of the
 * file bytes. Missing roots yield an empty map. Used to compare generated output
 * against a reference for the drift check.
 */
export function hashTree(root: string): Map<string, string> {
  const out = new Map<string, string>();
  function walk(dir: string): void {
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      const abs = join(dir, name);
      const st = statSync(abs);
      if (st.isDirectory()) {
        walk(abs);
      } else if (st.isFile()) {
        out.set(toPosix(relative(root, abs)), sha256File(abs));
      }
    }
  }
  try {
    if (statSync(root).isDirectory()) walk(root);
  } catch {
    // Missing root -> empty map.
  }
  // Rebuild sorted so iteration order is deterministic.
  return new Map([...out.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)));
}
