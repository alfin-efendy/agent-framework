// AUTO-GENERATED from packages/schemas/schemas/error-envelope.schema.json
// by src/generate-types.ts. Do not edit by hand.
// Run `bun run generate` to regenerate; `bun run check:types` fails on drift.

/**
 * The MCP kit error envelope (section 6). Every failure returned by a kit-built server uses it.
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
