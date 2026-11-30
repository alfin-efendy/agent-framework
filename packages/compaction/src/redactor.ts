// @afw/compaction — the credential-redaction boundary (spec 13.1).
//
// Program design section 10 places this boundary BEFORE every framework-owned
// write (compaction raw capture and its fallback/error paths, the journal,
// transcripts, logs, status cards, progress notifications, full-result reads) and
// BEFORE evidence is delivered to any model, cross-model reviewer or host chat.
// Every Wave-2 write site calls redaction through the `Redactor` interface and the
// concrete redactor built here is injected at composition (W4-INT), so no write
// site hard-codes it.
//
// The boundary is seeded, not value-storing (BYOK; AGENTS.md "records only where a
// credential comes from, never its value"). The composition supplies the set of
// known credential literals (and optional detectors) to scrub, held in memory for
// matching only and never persisted. The "recoverable original" a handle resolves
// to is therefore already the credential-free admitted bytes, not the raw stream.

import type { RawBytes, RawHandle } from "./types.ts";

/**
 * The framework-owned sinks a redaction is bound for (spec 13.1 enumerates them).
 * The boundary applies to every one of these; the sink lets a concrete redactor
 * select the appropriate projection policy.
 */
export type RedactionSink =
  | "raw-capture"
  | "journal"
  | "transcript"
  | "log"
  | "status-card"
  | "progress-notification"
  | "full-result"
  | "model-delivery"
  | "cross-model-review"
  | "host-chat";

/**
 * A typed redaction failure code. Its message is a safe diagnostic only — it never
 * carries the raw secret (spec 13.1: "Emit only a safe diagnostic.").
 */
export type RedactionErrorCode =
  // Script args carried a credential: refuse the whole input before evaluation,
  // hashing, request capture, run-open or transmission (spec 13.1, fixture F9).
  | "credential-bearing-input"
  // A safe projection could not be produced for the evidence (spec 13.1).
  | "projection-failed"
  // A handle lookup was attempted without the run capability (spec 13.1/13.2).
  | "capability-required";

/** A typed redaction failure carrying only a safe diagnostic. */
export interface RedactionError {
  readonly code: RedactionErrorCode;
  /** Safe diagnostic only; never contains the raw secret. */
  readonly message: string;
}

/**
 * The outcome of a redaction step. Exactly one of:
 *  - `admitted`: a safe, credential-free projection (same type as the input);
 *  - `reference`: an opaque, capability-bound handle to the recoverable original,
 *    returned when a safe inline projection cannot be produced but access is
 *    authorized (spec 13.1);
 *  - `error`: a typed failure. Never the raw secret, in any branch.
 */
export type RedactionOutcome<T> =
  | { readonly kind: "admitted"; readonly value: T }
  | { readonly kind: "reference"; readonly handle: RawHandle }
  | { readonly kind: "error"; readonly error: RedactionError };

export type ArgumentAdmission<T> =
  | { readonly kind: "admitted"; readonly value: T }
  | { readonly kind: "error"; readonly error: { readonly code: "credential-bearing-input"; readonly message: string } };

/** An authenticated read accessor, supplied only by receiver-side composition. */
export interface AuthorizedRawReader {
  open(handle: RawHandle): RawBytes;
}

/**
 * The credential-redaction boundary (spec 13.1). Pure interface: a concrete
 * redactor is injected at composition (W4-INT) and every framework-owned write
 * site and delivery path calls it through this seam.
 */
export interface Redactor {
  /**
   * Admit script args verbatim iff they pass independent credential inspection
   * unchanged (the admitted value is byte-identical to the input); otherwise
   * refuse the whole input with `credential-bearing-input` (spec 13.1, F9). The
   * verbatim-input contract means the only success is an unchanged value. The
   * inspection is deep: a credential anywhere — top-level or in child args —
   * refuses the whole input.
   */
  admitArgs<T>(input: T): ArgumentAdmission<T>;

  /**
   * Build and independently check the credential-free projection of evidence
   * before a framework-owned write or before delivery to a model, cross-model
   * reviewer or host chat (spec 13.1). On failure, returns a typed error or,
   * where authorized, an opaque `reference` — never the raw secret.
   */
  project<T>(evidence: T, sink: RedactionSink): RedactionOutcome<T>;

  /**
   * Resolve an opaque authorized reference to inspected bytes under the current
   * read grant, bound to the run capability (spec 13.1). Without the capability
   * the reader throws and this fails with `capability-required`; the bytes
   * returned are still only the inspected (credential-free) projection.
   */
  resolve(reference: RawHandle, reader: AuthorizedRawReader): RedactionOutcome<RawBytes>;
}

/**
 * How a concrete redactor is seeded (spec 13.1; BYOK). `secrets` is the set of
 * known credential literals to scrub, held in memory for matching only and never
 * persisted; `patterns` are optional additional detectors (each applied globally).
 * `escrow`, when provided, authorizes an opaque reference in place of a typed
 * error when a safe inline projection cannot be produced.
 */
export interface RedactorConfig {
  /** Known credential literals to scrub (empty entries are ignored). */
  readonly secrets?: readonly string[];
  /** Optional additional credential detectors; matched and scrubbed globally. */
  readonly patterns?: readonly RegExp[];
  /** Replacement written in place of a detected secret. Default `"[redacted]"`. */
  readonly placeholder?: string;
  /**
   * Authorizes an opaque reference to the recoverable original when projection
   * cannot produce a safe inline form (spec 13.1). Absent → a typed error.
   */
  readonly escrow?: (evidence: unknown, sink: RedactionSink) => RawHandle;
}

const DEFAULT_PLACEHOLDER = "[redacted]";

interface SecretMatcher {
  readonly empty: boolean;
  contains(value: unknown): boolean;
  scrub(value: unknown): unknown;
}

const encoder = new TextEncoder();

function indexOfSubsequence(haystack: RawBytes, needle: RawBytes, from: number): number {
  if (needle.length === 0 || needle.length > haystack.length) return -1;
  outer: for (let i = from; i + needle.length <= haystack.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

function replaceSubsequence(haystack: RawBytes, needle: RawBytes, replacement: RawBytes): RawBytes {
  let idx = indexOfSubsequence(haystack, needle, 0);
  if (idx < 0) return haystack;
  const parts: RawBytes[] = [];
  let pos = 0;
  while (idx >= 0) {
    parts.push(haystack.subarray(pos, idx), replacement);
    pos = idx + needle.length;
    idx = indexOfSubsequence(haystack, needle, pos);
  }
  parts.push(haystack.subarray(pos));
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Build the matcher from the seeded literals and optional patterns. */
function buildMatcher(config: RedactorConfig): SecretMatcher {
  const placeholder = config.placeholder ?? DEFAULT_PLACEHOLDER;
  const literals = (config.secrets ?? []).filter((s) => s.length > 0);
  const literalBytes = literals.map((s) => encoder.encode(s));
  const placeholderBytes = encoder.encode(placeholder);
  // Normalise patterns to the global flag so scrubbing replaces every occurrence.
  const patterns = (config.patterns ?? []).map(
    (p) => new RegExp(p.source, p.flags.includes("g") ? p.flags : `${p.flags}g`),
  );
  const empty = literals.length === 0 && patterns.length === 0;

  function stringHasSecret(s: string): boolean {
    for (const lit of literals) if (s.includes(lit)) return true;
    for (const p of patterns) {
      p.lastIndex = 0;
      if (p.test(s)) return true;
    }
    return false;
  }

  function scrubStringValue(s: string): string {
    let out = s;
    for (const lit of literals) out = out.split(lit).join(placeholder);
    for (const p of patterns) {
      p.lastIndex = 0;
      out = out.replace(p, placeholder);
    }
    return out;
  }

  function bytesHaveSecret(bytes: RawBytes): boolean {
    for (const lit of literalBytes) if (indexOfSubsequence(bytes, lit, 0) >= 0) return true;
    // Pattern detectors inspect a text decoding (best effort; literals are byte-exact).
    if (patterns.length > 0) {
      const text = new TextDecoder().decode(bytes);
      for (const p of patterns) {
        p.lastIndex = 0;
        if (p.test(text)) return true;
      }
    }
    return false;
  }

  function scrubBytesValue(bytes: RawBytes): RawBytes {
    let out = bytes;
    for (const lit of literalBytes) out = replaceSubsequence(out, lit, placeholderBytes);
    if (patterns.length > 0 && bytesHaveSecret(out)) {
      // Fall back to a text round-trip only when a pattern still matches.
      out = encoder.encode(scrubStringValue(new TextDecoder().decode(out)));
    }
    return out;
  }

  function contains(value: unknown, seen: WeakSet<object>): boolean {
    if (typeof value === "string") return stringHasSecret(value);
    if (value instanceof Uint8Array) return bytesHaveSecret(value);
    if (Array.isArray(value)) {
      if (seen.has(value)) return false;
      seen.add(value);
      return value.some((v) => contains(v, seen));
    }
    if (value !== null && typeof value === "object") {
      if (seen.has(value)) return false;
      seen.add(value);
      for (const [k, v] of Object.entries(value)) {
        if (stringHasSecret(k) || contains(v, seen)) return true;
      }
      return false;
    }
    return false;
  }

  function scrub(value: unknown, seen: WeakSet<object>): unknown {
    if (typeof value === "string") return scrubStringValue(value);
    if (value instanceof Uint8Array) return scrubBytesValue(value);
    if (Array.isArray(value)) {
      if (seen.has(value)) return value;
      seen.add(value);
      return value.map((v) => scrub(v, seen));
    }
    if (value !== null && typeof value === "object") {
      if (seen.has(value)) return value;
      seen.add(value);
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) out[scrubStringValue(k)] = scrub(v, seen);
      return out;
    }
    return value;
  }

  return {
    empty,
    contains: (value) => contains(value, new WeakSet()),
    scrub: (value) => scrub(value, new WeakSet()),
  };
}

/**
 * The concrete credential-redaction boundary (spec 13.1). Seeded from
 * {@link RedactorConfig}; injected at composition (W4-INT). Pure and offline.
 */
export function createRedactor(config: RedactorConfig = {}): Redactor {
  const matcher = buildMatcher(config);
  const escrow = config.escrow;

  return {
    admitArgs<T>(input: T): ArgumentAdmission<T> {
      // Verbatim-input contract: admit only an unchanged value that carries no
      // credential anywhere (deep), else refuse the whole input (spec 13.1, F9).
      if (matcher.contains(input)) {
        return {
          kind: "error",
          error: {
            code: "credential-bearing-input",
            message: "script args carried a credential; the whole input is refused before run-open",
          },
        };
      }
      return { kind: "admitted", value: input };
    },

    project<T>(evidence: T, sink: RedactionSink): RedactionOutcome<T> {
      let scrubbed: unknown;
      try {
        scrubbed = matcher.scrub(evidence);
      } catch {
        return escrow
          ? { kind: "reference", handle: escrow(evidence, sink) }
          : { kind: "error", error: { code: "projection-failed", message: `could not build a credential-free projection for ${sink}` } };
      }
      // Independent re-inspection: the projection must carry no credential (spec 13.1).
      if (matcher.contains(scrubbed)) {
        return escrow
          ? { kind: "reference", handle: escrow(evidence, sink) }
          : { kind: "error", error: { code: "projection-failed", message: `credential-free projection could not be verified for ${sink}` } };
      }
      return { kind: "admitted", value: scrubbed as T };
    },

    resolve(reference: RawHandle, reader: AuthorizedRawReader): RedactionOutcome<RawBytes> {
      let bytes: RawBytes;
      try {
        bytes = reader.open(reference);
      } catch {
        return { kind: "error", error: { code: "capability-required", message: "handle lookup requires the run capability" } };
      }
      // The stored original is already credential-free; re-scrub defensively so a
      // reader can never widen access to a credential (spec 13.1).
      return { kind: "admitted", value: matcher.scrub(bytes) as RawBytes };
    },
  };
}
