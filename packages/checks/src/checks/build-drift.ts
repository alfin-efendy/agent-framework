// afw build --check (drift lane) — no drift between the authored source of truth
// and the committed `targets/` install roots.
//
// Each immediate subdirectory of `targets/` is an install root carrying:
//   - `.build-manifest.sha256`: `<sha256>  <path>` for every generated file under
//     the root (over LF-normalized content for text);
//   - optionally `.build-source.sha256`: `<sha256>  <source-path>` (relative to
//     the scan root) for the AUTHORED source the root was generated from.
// The lane recomputes each target file (hash mismatch, extra file, missing file)
// AND recomputes each recorded source file, so a SOURCE-only change — which
// leaves the target bytes matching their own manifest — is still caught.
//
// This is the self-contained T8 fixture lane. There is no committed `targets/` in
// Phase 0 (it arrives with the integration task, which also wires the public
// `afw build --check` against the committed roots), so over the real tree the
// lane has nothing to verify and `repositoryDriftAvailable` reports that the
// repository-mode coverage is not yet available.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Finding, ScanContext } from "../types.ts";

export const ID = "build-drift";
export const TITLE = "committed targets/ match their build manifest and source (no drift)";

const MANIFEST = ".build-manifest.sha256";
const SOURCE_MANIFEST = ".build-source.sha256";

function normalizedSha256(bytes: Uint8Array): string {
  const hasNul = bytes.includes(0);
  const h = createHash("sha256");
  if (hasNul) h.update(bytes);
  else h.update(Buffer.from(bytes).toString("utf8").replace(/\r\n?/g, "\n"), "utf8");
  return h.digest("hex");
}

function listFiles(root: string, dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) listFiles(root, abs, out);
    else if (entry.isFile()) out.push(abs.slice(root.length + 1).split("\\").join("/"));
  }
}

function parseManifest(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const m = /^([0-9a-f]{64})\s+(.+)$/.exec(line);
    if (m) map.set(m[2]!.trim(), m[1]!);
  }
  return map;
}

/** Target-vs-manifest drift for one install root. */
function checkTargetBytes(rootName: string, rootDir: string): Finding[] {
  const findings: Finding[] = [];
  const manifestPath = join(rootDir, MANIFEST);
  if (!existsSync(manifestPath)) {
    findings.push({
      check: ID,
      file: `targets/${rootName}`,
      message: `install root has no ${MANIFEST}; drift cannot be verified`,
    });
    return findings;
  }
  const recorded = parseManifest(readFileSync(manifestPath, "utf8"));
  const actualFiles: string[] = [];
  listFiles(rootDir, rootDir, actualFiles);
  const actualSet = new Set(actualFiles.filter((f) => f !== MANIFEST && f !== SOURCE_MANIFEST));

  for (const rel of actualSet) {
    if (!recorded.has(rel)) {
      findings.push({ check: ID, file: `targets/${rootName}/${rel}`, message: "file is not in the build manifest (drift)" });
      continue;
    }
    const actual = normalizedSha256(readFileSync(join(rootDir, rel)));
    if (actual !== recorded.get(rel)) {
      findings.push({ check: ID, file: `targets/${rootName}/${rel}`, message: "content differs from the build manifest (drift)" });
    }
  }
  for (const rel of recorded.keys()) {
    if (!actualSet.has(rel)) {
      findings.push({ check: ID, file: `targets/${rootName}/${rel}`, message: "manifest lists a file missing from the install root (drift)" });
    }
  }
  return findings;
}

/** Source-vs-target drift: the authored source must still hash to its record. */
function checkSource(scanRoot: string, rootName: string, rootDir: string): Finding[] {
  const findings: Finding[] = [];
  const sourcePath = join(rootDir, SOURCE_MANIFEST);
  if (!existsSync(sourcePath)) return findings; // optional; absent means source drift is not tracked for this root
  const recorded = parseManifest(readFileSync(sourcePath, "utf8"));
  for (const [rel, digest] of recorded) {
    const abs = join(scanRoot, rel);
    if (!existsSync(abs)) {
      findings.push({ check: ID, file: `targets/${rootName}`, message: `recorded source is missing: ${rel} (source drift)` });
      continue;
    }
    const actual = normalizedSha256(readFileSync(abs));
    if (actual !== digest) {
      findings.push({
        check: ID,
        file: rel,
        message: `authored source has drifted from the generated target "${rootName}"; regenerate with \`afw build\``,
      });
    }
  }
  return findings;
}

/** Whether a scan root actually carries committed targets to verify. */
export function repositoryDriftAvailable(root: string): boolean {
  const targetsDir = join(root, "targets");
  if (!existsSync(targetsDir)) return false;
  try {
    if (!statSync(targetsDir).isDirectory()) return false;
  } catch {
    return false;
  }
  return readdirSync(targetsDir, { withFileTypes: true }).some((e) => e.isDirectory());
}

export function run(ctx: ScanContext): Finding[] {
  if (!repositoryDriftAvailable(ctx.root)) return [];
  const targetsDir = join(ctx.root, "targets");
  const findings: Finding[] = [];
  for (const entry of readdirSync(targetsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const rootDir = join(targetsDir, entry.name);
    findings.push(...checkTargetBytes(entry.name, rootDir));
    findings.push(...checkSource(ctx.root, entry.name, rootDir));
  }
  return findings;
}

export function note(ctx: ScanContext): string {
  return repositoryDriftAvailable(ctx.root)
    ? "committed targets match their build manifest and source"
    : "no committed targets to check (repository-mode drift lane activates with the committed roots)";
}
