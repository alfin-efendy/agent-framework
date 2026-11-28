// forbidden-names — no forbidden token anywhere in tracked content.
//
// The committed match set is `scripts/forbidden-names.sha256`: one-way SHA-256
// fingerprints of each lower-cased token, carrying NO plaintext name. The
// plaintext list is kept OUTSIDE the repository, at `$AFW_FORBIDDEN_NAMES_FILE`
// or a caller-supplied path. The check:
//   - resolves the committed fingerprints from the REPOSITORY (independent of the
//     sub-path being scanned), or from an explicit caller path;
//   - requires a valid, NON-EMPTY policy for every scan — a scan against zero
//     fingerprints is a failure, not a silent pass;
//   - when a plaintext list is available (and proven to sit OUTSIDE the
//     repository), re-derives the fingerprints from it and asserts the committed
//     file is in sync;
//   - scans every text file, lower-casing and hashing each candidate token, and
//     fails on any fingerprint match;
//   - reports any tracked path the scanner could not read.
//
// The negative self-test generates the offending token at test time under a
// temporary work root and never commits it (see the self-tests).

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Finding, ScanContext } from "../types.ts";
import { textFiles } from "../walk.ts";
import { repoRoot, canonical, isRepositoryDescendant } from "../repo.ts";
import {
  fingerprintsFor,
  findForbidden,
  parseFingerprintsFile,
  parsePlaintextList,
} from "../fingerprint.ts";

export const ID = "forbidden-names";
export const TITLE = "no forbidden token in tracked content (one-way fingerprints)";

function usingDefaultFingerprints(ctx: ScanContext): boolean {
  return ctx.options?.forbiddenFingerprintsPath === undefined;
}

/**
 * The committed fingerprints file. An explicit caller path always wins; otherwise
 * it is resolved from the REPOSITORY root (not from the scan root), so a scan of
 * any sub-path still checks against the repository's real policy.
 */
function fingerprintsPath(ctx: ScanContext): string {
  return (
    ctx.options?.forbiddenFingerprintsPath ??
    join(repoRoot(), "scripts", "forbidden-names.sha256")
  );
}

/**
 * The external plaintext list to sync-check against. An explicitly supplied path
 * always wins. Otherwise `AFW_FORBIDDEN_NAMES_FILE` is consulted only when
 * matching against the DEFAULT committed fingerprints, so a fixture that supplies
 * its own fingerprint set is never second-guessed against the real list.
 */
function plaintextPath(ctx: ScanContext): string | undefined {
  if (ctx.options?.forbiddenPlaintextPath) return ctx.options.forbiddenPlaintextPath;
  if (usingDefaultFingerprints(ctx)) return process.env.AFW_FORBIDDEN_NAMES_FILE?.trim() || undefined;
  return undefined;
}

/** Load the digest match set for a context and validate the policy. */
function loadDigests(ctx: ScanContext): { digests: Set<string>; findings: Finding[] } {
  const findings: Finding[] = [];
  const fpPath = fingerprintsPath(ctx);
  let digests = new Set<string>();
  if (existsSync(fpPath)) {
    digests = parseFingerprintsFile(readFileSync(fpPath, "utf8"));
  } else {
    findings.push({
      check: ID,
      file: usingDefaultFingerprints(ctx) ? "scripts/forbidden-names.sha256" : undefined,
      message: `committed fingerprints file is missing: ${fpPath}`,
    });
  }

  // The external plaintext list, if any, must sit OUTSIDE the repository.
  const plPath = plaintextPath(ctx);
  if (plPath) {
    if (isRepositoryDescendant(plPath)) {
      findings.push({
        check: ID,
        message:
          `the plaintext forbidden-names list must be kept OUTSIDE the repository, ` +
          `but ${canonical(plPath)} resolves inside it`,
      });
    } else if (existsSync(plPath)) {
      const { tokens, invalid } = parsePlaintextList(readFileSync(plPath, "utf8"));
      for (const bad of invalid) {
        findings.push({
          check: ID,
          message:
            `the plaintext list has an unsupported entry at line ${bad.line} ` +
            `(tokens are lower-case alphanumerics joined by -, _ or .)`,
        });
      }
      const fresh = fingerprintsFor(tokens);
      const missing = [...fresh].filter((d) => !digests.has(d)).length;
      const extra = [...digests].filter((d) => !fresh.has(d)).length;
      if (digests.size > 0 && (missing > 0 || extra > 0)) {
        findings.push({
          check: ID,
          file: "scripts/forbidden-names.sha256",
          message:
            `committed fingerprints are out of sync with the plaintext list ` +
            `(${missing} missing, ${extra} extra); regenerate with ` +
            `\`afw-checks forbidden-generate\``,
        });
      }
      // In a fixture context with no committed file, fall back to the derivation.
      if (digests.size === 0) digests = fresh;
    }
  }

  // Every scan requires a valid, non-empty policy; a scan against zero
  // fingerprints verifies nothing and must not pass.
  if (digests.size === 0 && findings.length === 0) {
    findings.push({
      check: ID,
      file: usingDefaultFingerprints(ctx) ? "scripts/forbidden-names.sha256" : undefined,
      message: "forbidden-names policy is empty (no fingerprints to match against)",
    });
  }

  return { digests, findings };
}

export function run(ctx: ScanContext): Finding[] {
  const { digests, findings } = loadDigests(ctx);
  for (const rel of ctx.unreadable ?? []) {
    findings.push({
      check: ID,
      file: rel,
      message: "tracked path could not be read, so its content was not scanned",
    });
  }
  for (const file of textFiles(ctx)) {
    const hit = findForbidden(file.text, digests);
    if (hit) {
      findings.push({
        check: ID,
        file: file.rel,
        message: `a forbidden token (fingerprint ${hit.digest.slice(0, 12)}…) appears in tracked content`,
      });
    }
  }
  return findings;
}

export function note(ctx: ScanContext): string {
  const { digests } = loadDigests(ctx);
  return `${textFiles(ctx).length} files scanned against ${digests.size} fingerprints, no match`;
}
