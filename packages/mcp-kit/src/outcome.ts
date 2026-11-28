// The outcome taxonomy (spec section 6, "Outcome taxonomy").
//
// Every kit tool returns an `Outcome`, one of three kinds:
//   - `evidence`       — carries hashes and an explicit evidence level;
//   - `administrative` — carries a handle to an operation and a status;
//   - `failure`        — carries the one error envelope.
//
// Two rules the kit enforces by construction:
//   - "Missing coverage is unknown, not absence." A tool that cannot establish a
//     result does not return an empty success; it returns an `evidence` outcome
//     at the explicit `unknown` level (`unknownOutcome`).
//   - Target-derived text is markable untrusted, so a downstream reader never
//     mistakes it for an instruction (`untrusted: true`).
//
// Each builder validates its result against `outcome.schema.json` (and, for a
// failure, the error envelope) before returning it, so an outcome that leaves a
// builder is always schema-valid.

import { createHash } from "node:crypto";
import { formatErrors, validate } from "@afw/schemas";
import type { ErrorEnvelope, Outcome } from "@afw/schemas";
import { assertErrorEnvelope } from "./envelope.ts";

/** The evidence levels (schema `outcome.schema.json` `$defs/evidenceLevel`). */
export type EvidenceLevel =
  | "verified"
  | "failed"
  | "unverified"
  | "needs-input"
  | "skipped"
  | "blocked"
  | "manually-confirmed"
  | "unknown";

/** One hash carried as evidence. */
export interface Hash {
  readonly algo: string;
  readonly value: string;
}

/** Any JSON value, the type of an evidence payload. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

/**
 * Assert that `value` is a valid outcome, validated against
 * `outcome.schema.json`. Throws with the schema errors otherwise.
 */
export function assertOutcome(value: unknown): asserts value is Outcome {
  const result = validate("outcome", value);
  if (!result.ok) {
    throw new Error(`invalid outcome: ${formatErrors(result.errors)}`);
  }
}

/** A SHA-256 hash over a UTF-8 string, in the `{ algo, value }` evidence shape. */
export function sha256(value: string): Hash {
  return { algo: "sha-256", value: createHash("sha256").update(value, "utf8").digest("hex") };
}

/** Options for an `evidence` outcome. */
export interface EvidenceOptions {
  /** The evidence level; `verified` requires at least one hash. */
  readonly evidenceLevel: EvidenceLevel;
  /** The evidence payload. */
  readonly value?: JsonValue;
  /** Hashes carried as evidence (e.g. a SHA-256 over the value). */
  readonly hashes?: readonly Hash[];
  /** True when the value is target-derived text and must be treated as untrusted. */
  readonly untrusted?: boolean;
}

/**
 * Build an `evidence` outcome. A `verified` level must carry at least one hash;
 * an `unknown`-coverage level may carry none.
 */
export function evidenceOutcome(options: EvidenceOptions): Outcome {
  const hashes = options.hashes ?? [];
  if (options.evidenceLevel === "verified" && hashes.length === 0) {
    throw new Error("a verified evidence outcome must carry at least one hash");
  }
  const outcome = {
    kind: "evidence" as const,
    evidenceLevel: options.evidenceLevel,
    hashes: hashes.map((h) => ({ algo: h.algo, value: h.value })),
    ...(options.value !== undefined ? { value: options.value } : {}),
    ...(options.untrusted ? { untrusted: true } : {}),
  };
  assertOutcome(outcome);
  return outcome;
}

/**
 * Mark target-derived text as untrusted evidence. A convenience over
 * `evidenceOutcome` for the common case of returning text the tool read from a
 * target: the `untrusted` flag is always set.
 */
export function untrustedEvidence(
  value: JsonValue,
  options?: { readonly evidenceLevel?: EvidenceLevel; readonly hashes?: readonly Hash[] },
): Outcome {
  return evidenceOutcome({
    evidenceLevel: options?.evidenceLevel ?? "unverified",
    value,
    ...(options?.hashes !== undefined ? { hashes: options.hashes } : {}),
    untrusted: true,
  });
}

/**
 * Build the explicit `unknown`-coverage outcome. This is how a tool reports that
 * it could not establish a result: an `evidence` outcome at the `unknown` level
 * carrying the reason — never an empty success and never a silent omission.
 */
export function unknownOutcome(reason = "coverage unknown"): Outcome {
  return evidenceOutcome({
    evidenceLevel: "unknown",
    hashes: [],
    value: { reason },
  });
}

/** Options for an `administrative` outcome. */
export interface AdministrativeOptions {
  /** A handle to the full result or ongoing operation. */
  readonly handle: string;
  /** The operation status. */
  readonly status: string;
}

/** Build an `administrative` outcome: a handle plus a status. */
export function administrativeOutcome(options: AdministrativeOptions): Outcome {
  const outcome = {
    kind: "administrative" as const,
    handle: options.handle,
    status: options.status,
  };
  assertOutcome(outcome);
  return outcome;
}

/**
 * Build a `failure` outcome wrapping the error envelope. The envelope is
 * validated first, so a failure that omits `remediation` cannot be produced.
 */
export function failureOutcome(error: ErrorEnvelope): Outcome {
  assertErrorEnvelope(error);
  const outcome = { kind: "failure" as const, error };
  assertOutcome(outcome);
  return outcome;
}
