// AUTO-GENERATED from packages/schemas/schemas/catalog.schema.json
// by src/generate-types.ts. Do not edit by hand.
// Run `bun run generate` to regenerate; `bun run check:types` fails on drift.

/**
 * Validates the generated catalog emitted into each target so resolution works identically through the runtime, an MCP tool, a bundled script and direct file reading. validate('catalog', ...) additionally rejects two entries that share an id/revision pair.
 */
export interface Catalog {
pluginId?: string
pluginVersion?: string
entries: Entry[]
}
export interface Entry {
/**
 * Logical id pack/playbook (the catalog key with revision).
 */
id: string
revision: number
/**
 * Host-legal name for the entry.
 */
name: string
/**
 * Playbook/variant/checker/workflow resource paths; workflow and variants carry an explicit empty representation when absent.
 */
resources: {
playbook: string
checker: string
/**
 * Workflow resource path, or explicit null when the entry has no workflow resource.
 */
workflow: (string | null)
/**
 * Variant resources, or an explicit empty array when the entry has no variants.
 */
variants: Variant[]
}
/**
 * Required tool families.
 */
requires: string[]
invocationPolicy: {
approval: boolean
crossModelReview: boolean
isolation: boolean
spendReservation: boolean
}
}
export interface Variant {
when: VariantSelector
path: string
}
/**
 * The one closed variant selector keyed by harness/os/shell/engine/surface, shared by authored and generated variants.
 */
export interface VariantSelector {
harness?: string
os?: string
shell?: string
engine?: string
surface?: string
}
