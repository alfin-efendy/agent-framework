// pinned-knowledge hashes — any pinned snapshot carries its source and a SHA-256
// over line-ending-normalized content.
//
// A pinned snapshot is declared in a `pinned-knowledge.json` manifest holding
// `{ entries: [{ path, source, sha256 }] }` (or a bare array). For each entry the
// snapshot file must exist, declare a non-empty `source`, and hash (over
// LF-normalized content) to the recorded digest. Phase 0 ships no pinned
// snapshots, but the check exists so one cannot be added without its provenance.

import { createHash } from "node:crypto";
import type { Finding, ScanContext, ScanFile } from "../types.ts";
import { textFiles } from "../walk.ts";

export const ID = "pinned-knowledge";
export const TITLE = "pinned snapshots carry a source and a normalized SHA-256";

function normalizedSha256(bytes: Uint8Array): string {
  const hasNul = bytes.includes(0);
  const h = createHash("sha256");
  if (hasNul) {
    h.update(bytes);
  } else {
    const normalized = Buffer.from(bytes).toString("utf8").replace(/\r\n?/g, "\n");
    h.update(normalized, "utf8");
  }
  return h.digest("hex");
}

interface Entry {
  path?: unknown;
  source?: unknown;
  sha256?: unknown;
}

function dirOf(rel: string): string {
  const slash = rel.lastIndexOf("/");
  return slash < 0 ? "" : rel.slice(0, slash);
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

export function run(ctx: ScanContext): Finding[] {
  const findings: Finding[] = [];
  const byRel = new Map<string, ScanFile>();
  for (const f of ctx.files) byRel.set(f.rel, f);

  for (const file of textFiles(ctx)) {
    const base = file.rel.slice(file.rel.lastIndexOf("/") + 1);
    if (base !== "pinned-knowledge.json") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(file.text);
    } catch (e) {
      findings.push({ check: ID, file: file.rel, message: `manifest does not parse: ${(e as Error).message}` });
      continue;
    }
    if (parsed === null || typeof parsed !== "object") {
      findings.push({ check: ID, file: file.rel, message: "manifest is not an object or array" });
      continue;
    }
    const entriesValue = (parsed as { entries?: unknown }).entries;
    const entries: Entry[] = Array.isArray(parsed)
      ? (parsed as Entry[])
      : Array.isArray(entriesValue)
        ? (entriesValue as Entry[])
        : [];
    if (!Array.isArray(parsed) && !Array.isArray(entriesValue)) {
      findings.push({ check: ID, file: file.rel, message: "manifest has no entries array" });
      continue;
    }
    const dir = dirOf(file.rel);
    entries.forEach((entry, i) => {
      const at = `entry ${i}`;
      if (typeof entry.path !== "string" || entry.path.length === 0) {
        findings.push({ check: ID, file: file.rel, message: `${at}: missing path` });
        return;
      }
      if (typeof entry.source !== "string" || entry.source.trim().length === 0) {
        findings.push({ check: ID, file: file.rel, message: `${at} (${entry.path}): missing source` });
      }
      if (typeof entry.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
        findings.push({ check: ID, file: file.rel, message: `${at} (${entry.path}): missing or malformed sha256` });
        return;
      }
      const targetRel = joinRel(dir, entry.path);
      const target = byRel.get(targetRel);
      if (!target) {
        findings.push({ check: ID, file: file.rel, message: `${at}: snapshot not found: ${entry.path}` });
        return;
      }
      const actual = normalizedSha256(target.bytes);
      if (actual !== entry.sha256) {
        findings.push({
          check: ID,
          file: file.rel,
          message: `${at} (${entry.path}): sha256 mismatch (recorded ${entry.sha256.slice(0, 12)}…, actual ${actual.slice(0, 12)}…)`,
        });
      }
    });
  }
  return findings;
}

export function note(ctx: ScanContext): string {
  const n = textFiles(ctx).filter((f) => f.rel.endsWith("pinned-knowledge.json")).length;
  return n === 0 ? "no pinned snapshots" : `${n} pinned-knowledge manifests verified`;
}
