// AUTO-GENERATED from packages/schemas/schemas/capability-record.schema.json
// by src/generate-types.ts. Do not edit by hand.
// Run `bun run generate` to regenerate; `bun run check:types` fails on drift.

/**
 * The worker execution boundary: a fully observed gated boundary, or an explicit unknown when it has not been probed (missing coverage is unknown, not absence).
 */
export type ExecutionBoundary = (ObservedBoundary | UnknownBoundary)
export type ObservedBoundary = {
/**
 * The separate low-privilege local account the worker runs under.
 */
workerAccount: string
/**
 * The restricted Windows Job Object the worker is spawned into.
 */
jobObject: string
/**
 * The effective grant the boundary was observed under; it decides whether any root is writable.
 */
effectiveGrant: ("read-only" | "workspace-write" | "full")
/**
 * Grant-conditioned writable roots: none under read-only, exactly the bound worktree under a write-enabling grant.
 */
writableRoots: string[]
egressPolicy: {
/**
 * Default-deny outbound.
 */
mode: "default-deny"
/**
 * The single allow-listed loopback broker endpoint (localhost/127.0.0.1/[::1] plus a port) holding the authenticated provider connection.
 */
brokerEndpoint: string
}
/**
 * Brokered callbacks: the agent() callback and the scoped result tool, distinct from the provider connection.
 */
permittedCallbacks: ("agent" | "result-tool")[]
executorReceipt: ProbeReceipt
egressReceipt: ProbeReceipt1
}
export type State = ("observed" | "unsupported" | "auth-required" | "untested")

/**
 * Validates a capability record: one record per (driver, adapter version, model, host OS, policy). Probed, never filled from documentation (section 9.2).
 */
export interface CapabilityRecord {
driver: string
adapterVersion: string
model: string
/**
 * Host operating system the record was probed on, e.g. windows or linux.
 */
hostOS: string
/**
 * Policy label the record was probed under.
 */
policy: string
structuredOutput: ("native" | "tool" | "repair")
effortLevels: string[]
usageAccounting: ("exact" | "admission-only" | "estimated")
cancellation: ("confirmed" | "best-effort")
sessionResume: boolean
mcpInjectionScope: ("per-run" | "shared-config")
/**
 * Per-permission enforcement level.
 */
enforcement: {
[k: string]: "os-sandbox" | "tool-policy" | "none"
}
executionBoundary: ExecutionBoundary
/**
 * Where the provider credential comes from; never its value.
 */
credentialSource: string
billingPrincipal: string
states: States
}
/**
 * The executor write-denial receipt: the probe wrote a controlled file outside the worktree and the boundary denied it (section 9.2).
 */
export interface ProbeReceipt {
/**
 * Which required probe produced the receipt (section 9.2).
 */
probe: ("execution-boundary" | "network-denial")
/**
 * The probe's prohibited action was denied; a receipt only exists for a denial.
 */
denied: true
/**
 * Durable receipt reference: a digest or handle for the persisted receipt, not its bytes.
 */
digest: string
}
/**
 * The denied-egress receipt: the probe attempted a prohibited network call and the egress policy denied it (section 9.2).
 */
export interface ProbeReceipt1 {
/**
 * Which required probe produced the receipt (section 9.2).
 */
probe: ("execution-boundary" | "network-denial")
/**
 * The probe's prohibited action was denied; a receipt only exists for a denial.
 */
denied: true
/**
 * Durable receipt reference: a digest or handle for the persisted receipt, not its bytes.
 */
digest: string
}
export interface UnknownBoundary {
/**
 * An execution boundary that has not been observed carries only its non-observed state; it asserts no capability value.
 */
state: ("unsupported" | "auth-required" | "untested")
}
/**
 * A state per probed field; nothing is observed from documentation, untested until probed.
 */
export interface States {
structuredOutput: State
effortLevels: State
usageAccounting: State
cancellation: State
sessionResume: State
mcpInjectionScope: State
enforcement: State
executionBoundary: State
credentialSource: State
billingPrincipal: State
}
