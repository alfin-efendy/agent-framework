// AUTO-GENERATED from packages/schemas/schemas/transcript.schema.json
// by src/generate-types.ts. Do not edit by hand.
// Run `bun run generate` to regenerate; `bun run check:types` fails on drift.

export type CategoryCount = (number | "unknown")

/**
 * Validates a normalized transcript. The raw transcript is stored beside the normalized form.
 */
export interface Transcript {
runId: string
callId: string
driver: string
model: string
effort: string
events: Event[]
usage: Usage
provenance: {
/**
 * Path to the raw transcript stored beside the normalized form.
 */
rawTranscriptPath: string
}
}
export interface Event {
type: ("prompt" | "tool-call" | "tool-result" | "assistant" | "usage" | "settlement")
/**
 * Optional ordering timestamp.
 */
at?: string
/**
 * Event-type specific payload.
 */
payload?: {

}
}
export interface Usage {
outputTokens: number
/**
 * Per-category output-token counts (reasoning, cache, etc.); an explicit empty object when none are broken out. A category whose count could not be established is the explicit string unknown, never an absent key (missing coverage is unknown, not absence).
 */
categories: {
[k: string]: CategoryCount
}
}
