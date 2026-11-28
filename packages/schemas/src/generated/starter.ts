// AUTO-GENERATED from packages/schemas/schemas/starter.afw.schema.json
// by src/generate-types.ts. Do not edit by hand.
// Run `bun run generate` to regenerate; `bun run check:types` fails on drift.

export type HostLegalName = string

/**
 * Validates starter.afw.yaml. Phase 0 ships the schema only; the scaffold generator is Phase 3.
 */
export interface StarterManifest {
id: HostLegalName
/**
 * The project kind this starter scaffolds.
 */
kind: string
/**
 * Monotonic baseline revision of the scaffold.
 */
baselineRevision: number
/**
 * Resolved tool pins: each name to a resolved version and checksum.
 */
toolPins: ToolPin[]
/**
 * Declared model-fillable text slots.
 */
textSlots: TextSlot[]
/**
 * Algorithm used for the pristine-base tree hash (section 9.5 scaffold-base).
 */
treeHashAlgo: ("sha-256" | "sha-512")
}
export interface ToolPin {
name: string
version: string
checksum: string
}
export interface TextSlot {
id: string
description?: string
/**
 * Declared constraints on the slot's model-filled text.
 */
constraints: {

}
}
