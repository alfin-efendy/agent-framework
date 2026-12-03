// AUTO-GENERATED from packages/schemas/schemas/harness-tools-registry.schema.json
// by src/generate-types.ts. Do not edit by hand.
// Run `bun run generate` to regenerate; `bun run check:types` fails on drift.

/**
 * The inspection source. Historical rows without this field use the harness listing. A broker-admitted tool is a runtime mount observed on the indicated worker's own launch, with authenticated admitted calls.
 */
export type ToolSource = ({
kind: "harness-listed"
} | {
kind: "broker-admitted"
issuanceDigest: string
admittedCalls: number
})

/**
 * Validates the probed harness-tools registry (section 12.3): tool names, parameters and behavioural differences per harness, version, OS and mode (edit semantics, offsets, ask-user limits, conflicting host defaults). Rows are filled by the same probes, never from a fixed table or documentation; each row carries a non-empty provenance field, and an entry with empty provenance is a failure.
 */
export interface HarnessToolsRegistry {
/**
 * Zero rows are permitted for an absent host; tested rows are required for available modes (section 12.2).
 */
rows: Row[]
}
export interface Row {
subject: Subject
provenance: Provenance
toolName: string
source?: ToolSource
/**
 * The observed tool parameters.
 */
parameters?: Parameter[]
/**
 * Behavioural differences this row records (section 12.3).
 */
behaviour?: {
editSemantics?: string
/**
 * The tool's offset convention, where it applies.
 */
offsets?: ("zero-based" | "one-based" | "unknown")
/**
 * The observed ask-user limit, where the harness imposes one.
 */
askUserLimit?: number
/**
 * Conflicting host defaults recorded for the worker-profile exclusions.
 */
conflictingDefaults?: string[]
}
}
export interface Subject {
driver: string
harness: string
mode: string
adapterVersion: string
model: string
hostOS: string
policy: string
harnessVersion: string
}
export interface Provenance {
probe: string
revision: string
digest: string
}
export interface Parameter {
name: string
type: string
required?: boolean
description?: string
}
