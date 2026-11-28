// The one error envelope (spec section 6, "Error envelope").
//
// Every failure a kit-built server returns is this envelope, and it is validated
// against `error-envelope.schema.json` published by `@afw/schemas`. The envelope
// requires a `remediation` — a concrete action the caller can take — so a
// response that omits it is rejected here rather than reaching a caller that has
// no idea what to do next.

import { formatErrors, validate } from "@afw/schemas";
import type { ErrorEnvelope } from "@afw/schemas";

export type { ErrorEnvelope };

/** The author-supplied fields of an error envelope. */
export interface ErrorEnvelopeInput {
  /** A stable, machine-readable error code. */
  readonly code: string;
  /** A human-readable description of what went wrong. */
  readonly message: string;
  /** Required: a concrete action the caller can take to recover. */
  readonly remediation: string;
  /** Whether retrying the same call might succeed. */
  readonly retriable: boolean;
  /** Optional structured details. */
  readonly details?: Record<string, unknown>;
}

/**
 * Assert that `value` is a valid error envelope, validated against
 * `error-envelope.schema.json`. Throws with the schema errors otherwise — a
 * failure missing `remediation` (or any required field) is rejected here.
 *
 * The kit additionally requires `remediation` to carry at least one
 * non-whitespace character: a blank or all-whitespace remediation satisfies the
 * schema's `minLength` but still leaves the caller with no concrete action, so
 * it is rejected here (and therefore by `makeErrorEnvelope` and `failureOutcome`,
 * which both route through this assertion). See the shared-schema follow-up noted
 * with this change.
 */
export function assertErrorEnvelope(value: unknown): asserts value is ErrorEnvelope {
  const result = validate("error-envelope", value);
  if (!result.ok) {
    throw new Error(`invalid error envelope: ${formatErrors(result.errors)}`);
  }
  const remediation = (value as { remediation?: unknown }).remediation;
  if (typeof remediation !== "string" || remediation.trim().length === 0) {
    throw new Error(
      "invalid error envelope: remediation must contain at least one non-whitespace character",
    );
  }
}

/** True when `value` validates as an error envelope. */
export function isErrorEnvelope(value: unknown): value is ErrorEnvelope {
  return validate("error-envelope", value).ok;
}

/**
 * Build an error envelope from its fields, validated against the schema before
 * it is returned. Because `remediation` is required both in the type and in the
 * schema, a caller cannot construct a failure that leaves the caller stuck.
 */
export function makeErrorEnvelope(input: ErrorEnvelopeInput): ErrorEnvelope {
  const envelope: ErrorEnvelope = {
    code: input.code,
    message: input.message,
    remediation: input.remediation,
    retriable: input.retriable,
    ...(input.details !== undefined ? { details: input.details } : {}),
  };
  assertErrorEnvelope(envelope);
  return envelope;
}
