// AUTO-GENERATED from packages/schemas/schemas/grant.schema.json
// by src/generate-types.ts. Do not edit by hand.
// Run `bun run generate` to regenerate; `bun run check:types` fails on drift.

export type Minimum = ("none" | "tool-policy" | "os-sandbox")

/**
 * Validates a resolved grant (section 7.6): a level plus the tool allow/deny, the network mode, and the per-permission required-enforcement minima. A grant is never a bare level; the enforcement field is the Phase-1 addition that binds each permission to the strongest required minimum (none < tool-policy < os-sandbox) observed on the selected route.
 */
export interface Grant {
/**
 * The least-privileged level after intersecting caller ceiling, project policy, requested and any parent/step restrictions.
 */
level: ("read-only" | "workspace-write" | "full")
tools: {
/**
 * Intersected tool allows (explicit empty array when none are added).
 */
allow: string[]
/**
 * Unioned tool denies (explicit empty array when none are removed).
 */
deny: string[]
}
/**
 * The least-privileged network mode of the grant (section 7.6).
 */
network: ("off" | "broker-only" | "on")
/**
 * Per-permission required-enforcement minima. Each key names a permission (e.g. write, delegation, network) and maps to the strongest required minimum across the inputs, in the order none < tool-policy < os-sandbox (section 7.6). A tool-policy denial cannot attest to an os-sandbox minimum; the required minimum must be observed on the selected route before dispatch.
 */
enforcement?: {
delegation?: Minimum
filesystem?: Minimum
network?: Minimum
tool?: Minimum
write?: Minimum
}
}
