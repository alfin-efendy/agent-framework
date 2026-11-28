// AUTO-GENERATED from packages/schemas/schemas/pack.afw.schema.json
// by src/generate-types.ts. Do not edit by hand.
// Run `bun run generate` to regenerate; `bun run check:types` fails on drift.

export type HostLegalName = string
export type LogicalId = string

/**
 * Validates packs/<pack>/pack.afw.yaml: a pack of playbooks.
 */
export interface PackManifest {
id: HostLegalName
title: string
/**
 * Logical ids of the playbooks in this pack, each pack/playbook.
 * 
 * @minItems 1
 */
playbooks: [LogicalId, ...(LogicalId)[]]
/**
 * Tool families the pack requires.
 */
requires: string[]
/**
 * Optional role identifiers the pack defines.
 */
roles?: string[]
/**
 * Optional workflow identifiers the pack ships.
 */
workflows?: string[]
}
