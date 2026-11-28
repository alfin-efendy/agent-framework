// AUTO-GENERATED from packages/schemas/schemas/plugin.afw.schema.json
// by src/generate-types.ts. Do not edit by hand.
// Run `bun run generate` to regenerate; `bun run check:types` fails on drift.

export type Semver = string
/**
 * Lower-case, hyphen-separated name usable as a host-legal skill folder name.
 */
export type HostLegalName = string

/**
 * Validates plugins/afw/plugin.afw.yaml: the hand-authored proof plugin manifest.
 */
export interface PluginManifest {
/**
 * Plugin id; fixed to the framework stem for Phase 0.
 */
id: "afw"
version: Semver
/**
 * @minItems 1
 */
entrypoints: [Entrypoint, ...(Entrypoint)[]]
/**
 * @minItems 1
 */
packs: [PackRef, ...(PackRef)[]]
/**
 * Reference (relative path) to the mcp.afw.yaml declaration.
 */
mcp: string
/**
 * Reference (relative path) to the hooks.afw.yaml declaration.
 */
hooks: string
license: "Apache-2.0"
}
export interface Entrypoint {
name: HostLegalName
/**
 * Path to the entrypoint skill, folder name equal to name.
 */
path: string
/**
 * Entrypoint description; the trigger must sit in the first 60 characters (enforced by the description-limit static check).
 */
description: string
}
export interface PackRef {
id: HostLegalName
/**
 * Whether the pack is enabled without an explicit opt-in.
 */
enabledByDefault: boolean
}
