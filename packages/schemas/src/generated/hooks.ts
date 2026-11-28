// AUTO-GENERATED from packages/schemas/schemas/hooks.afw.schema.json
// by src/generate-types.ts. Do not edit by hand.
// Run `bun run generate` to regenerate; `bun run check:types` fails on drift.

/**
 * Validates hooks.afw.yaml. Per-host adapter fields are generated, not authored.
 */
export interface HooksManifest {
/**
 * @minItems 1
 */
events: [HookEvent, ...(HookEvent)[]]
}
export interface HookEvent {
event: ("session-start" | "pre-tool" | "post-tool" | "finish-gate" | "subagent-start")
/**
 * Shared-implementation handler id invoked for this event.
 */
handler: string
}
