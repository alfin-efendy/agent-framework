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

import { types } from "node:util";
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
  project<T>(evidence: T, sink: RedactionSink, fallback?: RawHandle): RedactionOutcome<T>;

  /** One complete logical message, including fallback and replay deliveries. */
  deliver(fragments: Iterable<RawBytes> | AsyncIterable<RawBytes>, sink: RedactionSink,
    receive: (bytes: RawBytes) => void | Promise<void>): Promise<RedactionOutcome<RawBytes>>;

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
   * Open the supplied fallback handle under the receiver's current grant. The
   * referenced capture must already exist and contain admitted bytes.
   */
  readonly escrow?: (reference: RawHandle, sink: RedactionSink) => RawBytes;
}

const DEFAULT_PLACEHOLDER = "[redacted]";

interface SecretMatcher {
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
      const copy = value.map((v) => scrub(v, seen));
      seen.delete(value);
      return copy;
    }
    if (value !== null && typeof value === "object") {
      if (seen.has(value)) return value;
      seen.add(value);
      const entries = Object.entries(value).map(([k, v]) => [scrubStringValue(k), scrub(v, seen)] as const);
      if (new Set(entries.map(([k]) => k)).size !== entries.length) throw new Error("ambiguous projection");
      seen.delete(value);
      return Object.fromEntries(entries);
    }
    return value;
  }

  return {
    contains: (value) => contains(value, new WeakSet()),
    scrub: (value) => scrub(value, new WeakSet()),
  };
}

/**
 * The concrete credential-redaction boundary (spec 13.1). Seeded from
 * {@link RedactorConfig}; injected at composition (W4-INT). Pure and offline.
 */
function isData(value: unknown, allowBytes = false, seen = new Set<object>()): boolean {
  if (value === null || typeof value === "boolean" || typeof value === "string") return true;
  if (typeof value === "number") return Number.isFinite(value) && !Object.is(value, -0);
  if (typeof value !== "object" || types.isProxy(value) || seen.has(value)) return false;
  if (value instanceof Uint8Array) return allowBytes;
  const array = Array.isArray(value);
  const proto = Object.getPrototypeOf(value);
  if (array ? proto !== Array.prototype : proto !== null && proto !== Object.prototype) return false;
  seen.add(value);
  const keys = Reflect.ownKeys(value);
  if (array && keys.length !== value.length + 1) return false;
  for (const key of keys) {
    if (array && key === "length") continue;
    if (typeof key !== "string" || (array && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= value.length))) return false;
    const d = Object.getOwnPropertyDescriptor(value, key)!;
    if (!d.enumerable || !("value" in d) || !isData(d.value, allowBytes, seen)) return false;
  }
  seen.delete(value);
  return true;
}

export function createRedactor(config: RedactorConfig = {}): Redactor {
  const matcher = buildMatcher(config);
  const failed = { kind: "error", error: { code: "projection-failed", message: "Credential-free projection could not be verified" } } as const;

  function inspect<T>(value: T): RedactionOutcome<T> {
    try {
      if (!isData(value, true)) return failed;
      const copy = matcher.scrub(value);
      if (!isData(copy, true) || matcher.contains(copy)) return failed;
      return { kind: "admitted", value: (copy instanceof Uint8Array ? new Uint8Array(copy) : copy) as T };
    } catch { return failed; }
  }

  function project<T>(evidence: T, sink: RedactionSink, fallback?: RawHandle): RedactionOutcome<T> {
    const out = inspect(evidence);
    if (out.kind === "admitted") return out;
    // Escrow may look up a reference to a previously admitted capture. It never receives raw evidence.
    try {
      if (config.escrow && fallback && isData(fallback) && typeof fallback.handle === "string" &&
          fallback.handle && !matcher.contains(fallback)) {
        const handle = { handle: fallback.handle };
        const stored = config.escrow(handle, sink);
        if (stored instanceof Uint8Array && !matcher.contains(new Uint8Array(stored))) return { kind: "reference", handle };
      }
    } catch { /* A failed lookup leaves only the safe diagnostic. */ }
    return failed;
  }

  return {
    admitArgs<T>(input: T): ArgumentAdmission<T> {
      try {
        if (isData(input) && !matcher.contains(input)) return { kind: "admitted", value: input };
      } catch { /* Never propagate input exceptions. */ }
      return { kind: "error", error: { code: "credential-bearing-input", message: "Input could not be admitted verbatim" } };
    },
    project,
    async deliver(fragments, sink, receive) {
      let bytes: Uint8Array;
      try {
        const parts: Uint8Array[] = [];
        for await (const part of fragments) parts.push(new Uint8Array(part));
        bytes = Buffer.concat(parts);
      } catch { return failed; }
      const out = project(bytes, sink);
      if (out.kind === "admitted") await receive(out.value);
      return out;
    },
    resolve(reference, reader) {
      try {
        return inspect(new Uint8Array(reader.open(reference)));
      } catch {
        return { kind: "error", error: { code: "capability-required", message: "Handle lookup requires the run capability" } };
      }
    },
  };
}
