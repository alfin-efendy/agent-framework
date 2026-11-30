// @afw/compaction — the credential-redaction boundary (spec 13.1).
//
// Program design section 10 places this boundary BEFORE every framework-owned
// write (compaction raw capture and its fallback/error paths, the journal,
// transcripts, logs, status cards, progress notifications, full-result reads) and
// BEFORE evidence is delivered to any model, cross-model reviewer or host chat.
// Every Wave-2 write site calls redaction through this interface and the concrete
// redactor is injected at composition (W4-INT), so no write site hard-codes it.
//
// W1-COMPACT publishes only the interface and an honest stub; W2-RDC fills it.

import { unimplemented } from "./unimplemented.ts";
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
 * A typed redaction failure. Its message is a safe diagnostic only — it never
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
   * verbatim-input contract means the only success is an unchanged value.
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
   * it fails with `capability-required`; the bytes returned are still only the
   * inspected (credential-free) projection.
   */
  resolve(reference: RawHandle, reader: AuthorizedRawReader): RedactionOutcome<RawBytes>;
}

/**
 * Honest W1-COMPACT stub: every method throws `unimplemented`. Wave 2 (W2-RDC)
 * replaces it with the real boundary; composition (W4-INT) injects that one.
 */
export const unimplementedRedactor: Redactor = {
  admitArgs<T>(_input: T): ArgumentAdmission<T> {
    return unimplemented("Redactor.admitArgs");
  },
  project<T>(_evidence: T, _sink: RedactionSink): RedactionOutcome<T> {
    return unimplemented("Redactor.project");
  },
  resolve(_reference: RawHandle, _reader: AuthorizedRawReader): RedactionOutcome<RawBytes> {
    return unimplemented("Redactor.resolve");
  },
};
