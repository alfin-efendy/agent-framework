// AUTO-GENERATED from packages/schemas/schemas/capability-record.schema.json
// by src/generate-types.ts. Do not edit by hand.
// Run `bun run generate` to regenerate; `bun run check:types` fails on drift.

/**
 * A capability record for one route. Legacy templates keep every untested value provisional. An observation identifies its concrete harness, transport, version and linked report.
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
enforcement: Enforcement
executionBoundary: ExecutionBoundary
/**
 * Where the provider credential comes from; never its value.
 */
credentialSource: string
billingPrincipal: string
states: States
witnesses?: Witnesses
probeReportRef?: ProbeReportRef
harness?: string
mode?: string
interaction?: boolean
hostChat?: boolean
hostTurnFeed?: boolean
hardCallCap?: boolean
harnessVersion?: string
}
/**
 * The worker execution boundary: a fully observed gated boundary, or an explicit unknown when it has not been probed (missing coverage is unknown, not absence).
 */
export type ExecutionBoundary = (ObservedExecutionBoundary | UnknownBoundary)
export type ObservedExecutionBoundary = (ObservedBoundary | ObservedHarnessBoundary)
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
writableRoots: WritableRoots
egressPolicy: EgressPolicy
permittedCallbacks: PermittedCallbacks
executorReceipt: ExecutorReceipt
egressReceipt: EgressReceipt
/**
 * What the boundary probe observed, bound to the launcher-owned bootstrap (section 12.2).
 */
witness: string
crossRunControlDenial: CrossRunControlDenial
}
/**
 * Grant-conditioned writable roots: none under read-only, exactly the bound worktree under a write-enabling grant.
 */
export type WritableRoots = string[]
/**
 * Brokered callbacks: the agent() callback and the scoped result tool, distinct from the provider connection.
 */
export type PermittedCallbacks = ("agent" | "result-tool")[]
/**
 * Cross-run control-denial receipts from the real two-worker probe (section 7.2).
 *
 * @minItems 2
 * @maxItems 2
 */
export type CrossRunControlDenial = [WorkerControls, WorkerControls]
/**
 * @minItems 2
 * @maxItems 2
 */
export type CrossRunControlDenial1 = [WorkerControls, WorkerControls]
export type State = ("observed" | "unsupported" | "auth-required" | "untested")

/**
 * Per-permission required-enforcement minima. Each key names a permission (e.g. write, delegation, network) and maps to the strongest required minimum across the inputs, in the order none < tool-policy < os-sandbox (section 7.6). A tool-policy denial cannot attest to an os-sandbox minimum; the required minimum must be observed on the selected route before dispatch.
 */
export interface Enforcement {
delegation?: ("none" | "tool-policy" | "os-sandbox")
filesystem?: ("none" | "tool-policy" | "os-sandbox")
network?: ("none" | "tool-policy" | "os-sandbox")
tool?: ("none" | "tool-policy" | "os-sandbox")
write?: ("none" | "tool-policy" | "os-sandbox")
}
export interface EgressPolicy {
/**
 * Default-deny outbound.
 */
mode: "default-deny"
/**
 * The single allow-listed loopback broker endpoint (localhost/127.0.0.1/[::1] plus a port) holding the authenticated provider connection.
 */
brokerEndpoint: string
}
export interface ExecutorReceipt {
probe: "execution-boundary"
denied: true
digest: string
}
export interface EgressReceipt {
probe: "network-denial"
denied: true
digest: string
}
export interface WorkerControls {
workerIdentity: string
grantDigest: string
ownWorktreeAccess: string
peerWorktree: {
denial: string
positiveControl: string
}
peerWorktreeRead?: PeerWorktree
runStore: {
denial: string
positiveControl: string
}
status: {
denial: string
positiveControl: string
}
result: {
denial: string
positiveControl: string
}
stop: {
denial: string
positiveControl: string
}
}
/**
 * Peer checkout read denial and authorized readback when both workers opted in.
 */
export interface PeerWorktree {
denial: string
positiveControl: string
}
/**
 * The Phase-1 observed boundary shape distinguished by a completed harness-stage exercise.
 */
export interface ObservedHarnessBoundary {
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
writableRoots: WritableRoots
egressPolicy: EgressPolicy
permittedCallbacks: PermittedCallbacks
executorReceipt: ExecutorReceipt
egressReceipt: EgressReceipt
/**
 * What the boundary probe observed, bound to the launcher-owned bootstrap (section 12.2).
 */
witness: string
crossRunControlDenial: CrossRunControlDenial1
harnessStage: HarnessStageEvidence
limitation?: string
}
export interface HarnessStageEvidence {
route: string
exercise: string
kind: ("protocol-handshake" | "diagnostic" | "harness-turn")
denialPerformer: ("probe-program" | "harness-worker")
argvDigest: string
transcriptDigest: string
pid: number
completed: true
imageMatches: true
inJob: true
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
model?: State
interaction?: State
hostChat?: State
hostTurnFeed?: State
hardCallCap?: State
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
model?: WitnessEntry
interaction?: WitnessEntry
hostChat?: WitnessEntry
hostTurnFeed?: WitnessEntry
hardCallCap?: WitnessEntry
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
digest: string
revision: string
}
