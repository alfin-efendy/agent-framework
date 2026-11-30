// AUTO-GENERATED from packages/schemas/schemas/capability-record.schema.json
// by src/generate-types.ts. Do not edit by hand.
// Run `bun run generate` to regenerate; `bun run check:types` fails on drift.

/**
 * Validates a capability record: one record per (driver, adapter version, model, host OS, policy). Probed, never filled from documentation (section 12). Phase 1 extends it with per-dimension witnesses (a nonempty witness is required for every observed dimension, so a provenance string can never attach observed to a feature the probe did not exercise), a cross-run control-denial dimension on the observed boundary (section 7.2), and a reference to the linked probe report (section 12.1).
 */
export type CapabilityRecord = {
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
witnesses?: Witnesses
probeReportRef?: ProbeReportRef
}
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
/**
 * What the boundary probe observed, bound to the launcher-owned bootstrap (section 12.2).
 */
witness: string
crossRunControlDenial: CrossRunControlDenial
}
export type State = ("observed" | "unsupported" | "auth-required" | "untested")

/**
 * The executor write-denial receipt: the probe wrote a controlled file outside the worktree and the boundary denied it (section 12.2).
 */
export interface ProbeReceipt {
/**
 * Which required probe produced the receipt (section 12.2).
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
 * The denied-egress receipt: the probe attempted a prohibited network call and the egress policy denied it (section 12.2).
 */
export interface ProbeReceipt1 {
/**
 * Which required probe produced the receipt (section 12.2).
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
 * Cross-run control-denial receipts from the real two-worker probe (section 7.2).
 */
export interface CrossRunControlDenial {
ownWorktreeAccess: PositiveControl
peerWorktree: DeniedWithControl
runStore: DeniedWithControl1
peerControl: DeniedWithControl2
}
/**
 * Own-worktree access succeeds for the worker identity (section 7.2).
 */
export interface PositiveControl {
probe: string
/**
 * The same live target succeeded under its own authorized identity, so the denial is not a dead destination (section 7.2).
 */
allowed: true
digest: string
}
/**
 * A peer worktree checkout is denied, with its positive control.
 */
export interface DeniedWithControl {
denial: ControlReceipt
positiveControl: PositiveControl1
}
export interface ControlReceipt {
probe: string
/**
 * The cross-run control was denied to the peer identity.
 */
denied: true
digest: string
}
export interface PositiveControl1 {
probe: string
/**
 * The same live target succeeded under its own authorized identity, so the denial is not a dead destination (section 7.2).
 */
allowed: true
digest: string
}
/**
 * Run-store reads are denied, with their positive control.
 */
export interface DeniedWithControl1 {
denial: ControlReceipt
positiveControl: PositiveControl1
}
/**
 * Peer status/result/stop control is denied, with a successful stop by a separately held authorized operation as the positive control (section 7.2).
 */
export interface DeniedWithControl2 {
denial: ControlReceipt
positiveControl: PositiveControl1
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
/**
 * Per-dimension witnesses; a witness for a dimension is required when that dimension's state is observed (section 12.2).
 */
export interface Witnesses {
structuredOutput?: WitnessEntry
effortLevels?: WitnessEntry
usageAccounting?: WitnessEntry
cancellation?: WitnessEntry
sessionResume?: WitnessEntry
mcpInjectionScope?: WitnessEntry
enforcement?: WitnessEntry
executionBoundary?: WitnessEntry
credentialSource?: WitnessEntry
billingPrincipal?: WitnessEntry
}
export interface WitnessEntry {
/**
 * What the probe observed for this dimension.
 */
witness: string
/**
 * The weaker observation or failed control that would not establish the claimed value (section 12.2).
 */
failureOutcome: string
}
/**
 * Reference to the linked probe report (section 12.1); required when the execution boundary is observed.
 */
export interface ProbeReportRef {
probeId: string
/**
 * Evidence digest of the referenced probe report.
 */
digest: string
}
