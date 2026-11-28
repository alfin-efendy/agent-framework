// AUTO-GENERATED from packages/schemas/schemas/playbook.afw.schema.json
// by src/generate-types.ts. Do not edit by hand.
// Run `bun run generate` to regenerate; `bun run check:types` fails on drift.

export type EvidenceLevel = ("verified" | "failed" | "unverified" | "needs-input" | "skipped" | "blocked" | "manually-confirmed")

/**
 * Validates playbooks/<id>/playbook.afw.yaml: one playbook with its output contract, evidence level, invocation policy and checker.
 */
export interface PlaybookManifest {
/**
 * Logical id pack/playbook.
 */
id: string
/**
 * Monotonic revision; bound to a checker receipt.
 */
revision: number
/**
 * Input contract expressed as a JSON Schema (an object schema or a boolean schema). validate('playbook', ...) additionally compiles it in the supported strict dialect.
 */
inputs: ({

} | boolean)
/**
 * Output contract expressed as a JSON Schema (an object schema or a boolean schema). validate('playbook', ...) additionally compiles it in the supported strict dialect.
 */
output: ({

} | boolean)
evidenceLevel: EvidenceLevel
invocationPolicy: InvocationPolicy
checker: {
/**
 * Path to the deterministic checker script.
 */
script: string
/**
 * The one fixed checker CLI contract; a receipt is printed and the process exits non-zero on failure.
 */
contract: "node <script> --input <json> --artifact <path>"
/**
 * Whether the checker ships a --self-test with a known-good and a known-bad fixture.
 */
selfTest?: boolean
}
/**
 * Optional variant overrides keyed by harness/os/shell/engine/surface.
 */
variants?: Variant[]
}
/**
 * Guarantees required before the first effect; each boolean.
 */
export interface InvocationPolicy {
approval: boolean
crossModelReview: boolean
isolation: boolean
spendReservation: boolean
}
export interface Variant {
when: {
harness?: string
os?: string
shell?: string
engine?: string
surface?: string
}
path: string
}
