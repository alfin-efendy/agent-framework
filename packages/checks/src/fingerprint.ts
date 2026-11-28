// One-way fingerprints for the forbidden-names check.
//
// The check must name no forbidden token in the tree and carry no committed
// plaintext list. It compares SHA-256 fingerprints of the lower-cased token
// instead: `scripts/forbidden-names.sha256` holds one hex digest per line, and
// the plaintext list lives OUTSIDE the repository (at `$AFW_FORBIDDEN_NAMES_FILE`
// or a caller-supplied path).
//
// Generation and matching share ONE token grammar (`TOKEN_RE`): a token is a run
// of lower-case alphanumerics joined by single `-`, `_` or `.` separators. The
// generator rejects any plaintext entry that is not a valid token (so a digest is
// never written for something the scanner could never find), and the scanner
// yields candidates over the same separator set, so a committed digest and a
// candidate token from content always meet on the same ground.

import { createHash } from "node:crypto";

/** A valid forbidden-name token: lower-case alphanumerics joined by `-`, `_` or `.`. */
export const TOKEN_RE = /^[a-z0-9]+(?:[-_.][a-z0-9]+)*$/;

/** True when `token` (already lower-cased) is a valid token under the shared grammar. */
export function isValidToken(token: string): boolean {
  return TOKEN_RE.test(token);
}

/** SHA-256 (hex) of a single lower-cased token. */
export function fingerprint(token: string): string {
  return createHash("sha256").update(token.toLowerCase(), "utf8").digest("hex");
}

export interface PlaintextList {
  /** Valid tokens, de-duplicated, in first-seen order. */
  tokens: string[];
  /** Entries that are not valid tokens under the shared grammar (rejected). */
  invalid: { line: number; value: string }[];
}

/**
 * Parse a plaintext forbidden-names list. One entry per line; blank lines and `#`
 * comment lines are skipped; each entry is trimmed and lower-cased. An entry that
 * is not a valid token under the shared grammar is collected under `invalid`
 * rather than silently turned into an unmatchable digest.
 */
export function parsePlaintextList(text: string): PlaintextList {
  const seen = new Set<string>();
  const tokens: string[] = [];
  const invalid: { line: number; value: string }[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const token = line.toLowerCase();
    if (!isValidToken(token)) {
      invalid.push({ line: i + 1, value: line });
      continue;
    }
    if (seen.has(token)) continue;
    seen.add(token);
    tokens.push(token);
  }
  return { tokens, invalid };
}

/** The valid tokens of a plaintext list (invalid entries dropped). */
export function parsePlaintextTokens(text: string): string[] {
  return parsePlaintextList(text).tokens;
}

/** The set of digests for a list of tokens. */
export function fingerprintsFor(tokens: string[]): Set<string> {
  return new Set(tokens.map(fingerprint));
}

/** Render a digest set as the committed file body: sorted, one per line, LF. */
export function renderFingerprintsFile(tokens: string[]): string {
  const digests = [...fingerprintsFor(tokens)].sort();
  const header =
    "# Forbidden-names fingerprints (SHA-256 of each lower-cased token).\n" +
    "# One-way digests only: the plaintext list is kept OUTSIDE the repository\n" +
    "# (at $AFW_FORBIDDEN_NAMES_FILE). Regenerate with `afw-checks forbidden-generate`.\n";
  return header + digests.map((d) => `${d}\n`).join("");
}

/** Parse a committed fingerprints file body into a digest set. */
export function parseFingerprintsFile(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    if (/^[0-9a-f]{64}$/.test(line)) out.add(line);
  }
  return out;
}

/**
 * Extract candidate tokens from a block of text. Content is lower-cased and split
 * into maximal runs of alphanumerics joined by single `-`, `_` or `.` separators
 * (the same grammar the generator validates against); for each run, every
 * contiguous separator-delimited sub-sequence is yielded, so a token embedded in
 * a longer identifier (for example a forbidden stem inside `<stem>-suffix` or
 * `<stem>_suffix`) is still found, while a bare substring inside an ordinary word
 * is not.
 */
export function* candidateTokens(text: string): Generator<string> {
  const lower = text.toLowerCase();
  const runRe = /[a-z0-9]+(?:[-_.][a-z0-9]+)*/g;
  let m: RegExpExecArray | null;
  while ((m = runRe.exec(lower)) !== null) {
    const parts = m[0].split(/[-_.]/);
    const seps: string[] = [];
    for (let i = 0; i < m[0].length; i++) {
      const ch = m[0][i]!;
      if (ch === "-" || ch === "_" || ch === ".") seps.push(ch);
    }
    for (let i = 0; i < parts.length; i++) {
      let joined = parts[i]!;
      yield joined;
      for (let j = i + 1; j < parts.length; j++) {
        joined += `${seps[j - 1]!}${parts[j]!}`;
        yield joined;
      }
    }
  }
}

/**
 * The first forbidden token (if any) a block of text contains. Returns the
 * fingerprint and the plaintext candidate that matched, so callers can report a
 * location without ever holding the committed plaintext list.
 */
export function findForbidden(
  text: string,
  digests: Set<string>,
): { token: string; digest: string } | undefined {
  if (digests.size === 0) return undefined;
  for (const token of candidateTokens(text)) {
    const digest = fingerprint(token);
    if (digests.has(digest)) return { token, digest };
  }
  return undefined;
}
