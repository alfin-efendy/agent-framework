// The MCP-served catalog reader (spec section 7, `proof_catalog`).
//
// `proof_catalog` is the fourth reader of a target's generated catalog.json,
// alongside the runtime reader, the bundled resolution script and direct file
// reading. Byte-parity across the four readers (spec section 12) rests on this
// reader establishing the file's EXACT bytes, so this module hashes the RAW file
// buffer (not a decoded string) and carries that SHA-256 as the parity digest.
//
// Two contracts this reader holds to:
//   - Lossless text only. The outcome carries the catalog as UTF-8 text, so the
//     raw bytes are returned as verified evidence only when they decode and
//     re-encode to the identical bytes. A file that is not lossless UTF-8 cannot
//     be represented as text byte-for-byte, so it is reported as an actionable
//     failure rather than labelled verified over a lossy decode.
//   - Summary-first and untrusted. Catalog text is target-derived, so it is marked
//     `untrusted`. The outcome is bounded: it always carries the digest, the exact
//     byte length and the configured path (the way to retrieve the exact bytes for
//     parity), plus the full text inline only when the whole outcome fits the
//     inline budget; a larger catalog carries a bounded preview and `truncated`.
//
// A catalog that is absent or unreadable is reported as an explicit
// `unknown`-coverage outcome, never an empty success (the house rule), so a
// missing catalog is distinguishable from an empty one.

import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import {
  evidenceOutcome,
  failureOutcome,
  makeErrorEnvelope,
  unknownOutcome,
  type Hash,
  type JsonValue,
  type Outcome,
} from "@afw/mcp-kit";

/** The inline byte budget for a `proof_catalog` outcome (summary-first). */
export const CATALOG_INLINE_BUDGET = 8 * 1024;

/** The number of leading characters a truncated catalog preview carries. */
export const CATALOG_PREVIEW_CHARS = 512;

/** The exact bytes of a catalog file, its lossless decode and a digest over the bytes. */
export interface CatalogBytes {
  /** The path the bytes were read from. */
  readonly path: string;
  /** The exact file bytes. */
  readonly raw: Buffer;
  /** The number of exact file bytes. */
  readonly byteLength: number;
  /** The lossless UTF-8 decoding of the exact bytes. */
  readonly text: string;
  /** A SHA-256 over the exact RAW bytes (the byte-parity digest). */
  readonly hash: Hash;
}

/** A SHA-256 over raw bytes, in the `{ algo, value }` evidence shape. */
function sha256Bytes(raw: Uint8Array): Hash {
  return { algo: "sha-256", value: createHash("sha256").update(raw).digest("hex") };
}

/**
 * Decode `raw` as UTF-8 losslessly, or throw. The decode is fatal (invalid UTF-8
 * throws rather than being replaced), and the decoded text is re-encoded and
 * compared to the raw bytes, so a decode that silently altered the bytes is
 * rejected. This is what lets the returned text stand in for the exact bytes.
 */
function decodeLosslessUtf8(raw: Buffer): string {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
  const reencoded = Buffer.from(new TextEncoder().encode(text));
  if (!reencoded.equals(raw)) {
    throw new Error("catalog bytes are not a lossless UTF-8 round-trip");
  }
  return text;
}

/**
 * Read a catalog file and return its exact bytes, a lossless UTF-8 decode and a
 * SHA-256 over the RAW bytes. Throws when the path is unreadable or the bytes are
 * not lossless UTF-8; `catalogOutcome` turns each into the appropriate outcome.
 */
export function readCatalogBytes(path: string): CatalogBytes {
  const raw = readFileSync(path);
  const text = decodeLosslessUtf8(raw);
  return { path, raw, byteLength: raw.byteLength, text, hash: sha256Bytes(raw) };
}

/** The byte size of a value once serialized to JSON. */
function serializedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/**
 * The evidence outcome `proof_catalog` returns. The reader is bound to the
 * `path` the trusted installation configuration selected; it never takes a path
 * from the caller. When the path is set and the bytes are lossless UTF-8, the
 * outcome is verified, `untrusted` catalog text, carrying the byte-parity digest,
 * the exact byte length and the path (the retrieval way), plus the full bytes
 * inline when they fit the budget or a bounded preview otherwise. An absent or
 * unreadable path is an explicit `unknown`; a non-UTF-8 catalog is an actionable
 * failure (it cannot be returned byte-for-byte as text).
 */
export function catalogOutcome(path: string | undefined): Outcome {
  if (path === undefined) {
    return unknownOutcome("no catalog is configured for this server");
  }
  let raw: Buffer;
  try {
    raw = readFileSync(path);
  } catch (err) {
    return unknownOutcome(`catalog at ${path} could not be read: ${(err as Error).message}`);
  }
  let text: string;
  try {
    text = decodeLosslessUtf8(raw);
  } catch {
    return failureOutcome(
      makeErrorEnvelope({
        code: "afw_catalog_not_utf8",
        message:
          "the configured catalog is not lossless UTF-8 text and cannot be returned byte-for-byte as verified evidence",
        remediation:
          "Install a UTF-8 catalog.json; a byte-parity reader cannot represent non-UTF-8 bytes as text.",
        retriable: false,
      }),
    );
  }

  const digest = sha256Bytes(raw);
  const byteLength = raw.byteLength;
  const summary = `catalog.json at ${path}: ${byteLength} byte(s), sha-256 ${digest.value}`;

  const base = {
    path,
    encoding: "utf-8",
    byteLength,
    digest: digest.value,
    summary,
  };
  const full: JsonValue = { ...base, truncated: false, bytes: text };

  // Serve the full bytes inline only when the complete outcome fits the budget;
  // otherwise serve a bounded preview and point at the path for exact retrieval.
  const inlineValue: JsonValue = serializedBytes({
    kind: "evidence",
    evidenceLevel: "verified",
    hashes: [digest],
    value: full,
    untrusted: true,
  }) <= CATALOG_INLINE_BUDGET
    ? full
    : { ...base, truncated: true, preview: text.slice(0, CATALOG_PREVIEW_CHARS) };

  return evidenceOutcome({
    evidenceLevel: "verified",
    value: inlineValue,
    hashes: [digest],
    untrusted: true,
  });
}
