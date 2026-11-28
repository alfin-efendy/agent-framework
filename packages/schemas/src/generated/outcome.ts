// AUTO-GENERATED from packages/schemas/schemas/outcome.schema.json
// by src/generate-types.ts. Do not edit by hand.
// Run `bun run generate` to regenerate; `bun run check:types` fails on drift.

/**
 * The outcome taxonomy (section 6): evidence, administrative or failure. Missing coverage is an explicit unknown, never an empty success. Target-derived text is marked untrusted.
 */
export type Outcome = ({
kind: ("evidence" | "administrative" | "failure")
} & (Evidence | Administrative | Failure))
export type Evidence = {
kind: "evidence"
evidenceLevel: EvidenceLevel
/**
 * Hashes carried as evidence (e.g. a SHA-256 over the value). A verified outcome carries at least one; an unknown-coverage outcome may carry none.
 */
hashes: Hash[]
/**
 * The evidence payload: any JSON value, including a scalar or null.
 */
value?: (string | number | boolean | null | JsonValue[] | {
[k: string]: JsonValue
})
/**
 * True when the value is target-derived text and must be treated as untrusted.
 */
untrusted?: boolean
}
export type EvidenceLevel = ("verified" | "failed" | "unverified" | "needs-input" | "skipped" | "blocked" | "manually-confirmed" | "unknown")
/**
 * Any JSON value (object, array, string, number, boolean or null).
 */
export type JsonValue = (string | number | boolean | null | JsonValue[] | {
[k: string]: JsonValue
})

export interface Hash {
algo: string
value: string
}
export interface Administrative {
kind: "administrative"
/**
 * A handle to the full result or operation.
 */
handle: string
status: string
}
export interface Failure {
kind: "failure"
error: ErrorEnvelope
}
/**
 * The canonical error envelope (one definition, referenced not copied).
 */
export interface ErrorEnvelope {
code: string
message: string
/**
 * Required: a concrete action the caller can take.
 */
remediation: string
retriable: boolean
/**
 * Optional structured details.
 */
details?: {
[k: string]: unknown
}
}
