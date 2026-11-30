// AUTO-GENERATED from packages/schemas/schemas/harness-tools-registry.schema.json
// by src/generate-types.ts. Do not edit by hand.
// Run `bun run generate` to regenerate; `bun run check:types` fails on drift.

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
toolName: string
harness: string
harnessVersion: string
hostOS: string
mode: string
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
provenance: Provenance
}
export interface Parameter {
name: string
type: string
required?: boolean
description?: string
}
/**
 * The provenance of the row (which probe, harness version, OS, mode); all fields non-empty, else the entry is a failure (section 12.3).
 */
export interface Provenance {
/**
 * Which probe produced the row.
 */
probe: string
harnessVersion: string
hostOS: string
/**
 * The concrete transport/mode the row was observed on.
 */
mode: string
}
