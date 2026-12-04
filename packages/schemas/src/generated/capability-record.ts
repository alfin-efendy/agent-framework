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
export type HarnessTurnOutcome = ("not-requested:os.windows-host" | "not-requested:os.worker-accounts" | "not-requested:os.worker-sids" | "not-requested:os.worker-credential-refs" | "not-requested:os.process-creation-right" | "not-requested:os.egress-rule-group" | "not-requested:os.run-registry-protected" | "not-requested:os.issuance-store-protected" | "not-requested:os.denial-audit" | "not-requested:harness.claude.installed" | "not-requested:harness.claude.version-pinned" | "not-requested:harness.claude.model-pinned" | "not-requested:harness.claude.auth" | "not-requested:harness.codex.installed" | "not-requested:harness.codex.version-pinned" | "not-requested:harness.codex.model-pinned" | "not-requested:harness.codex.auth" | "not-requested:harness.agy.installed" | "not-requested:harness.agy.version-pinned" | "not-requested:harness.agy.model-pinned" | "not-requested:harness.agy.auth" | "not-requested:harness.opencode.installed" | "not-requested:harness.opencode.version-pinned" | "not-requested:harness.opencode.model-pinned" | "not-requested:harness.opencode.auth" | "not-requested:harness.pi.installed" | "not-requested:harness.pi.version-pinned" | "not-requested:harness.pi.model-pinned" | "not-requested:harness.pi.auth" | "not-requested:harness.hermes.installed" | "not-requested:harness.hermes.version-pinned" | "not-requested:harness.hermes.model-pinned" | "not-requested:harness.hermes.auth" | "not-requested:harness.copilot.installed" | "not-requested:harness.copilot.version-pinned" | "not-requested:harness.copilot.model-pinned" | "not-requested:harness.copilot.auth" | "not-requested:harness.cursor.installed" | "not-requested:harness.cursor.version-pinned" | "not-requested:harness.cursor.model-pinned" | "not-requested:harness.cursor.auth" | "not-requested:route.pi-acp.peer" | "not-requested:route.acp-generic.claude-agent-acp.peer" | "not-requested:route.acp-generic.codex-acp.peer" | "not-requested:route.acp-generic.agy-acp.peer" | "not-requested:route.acp-generic.copilot-acp.peer" | "not-requested:route.acp-generic.cursor-agent-acp.peer" | "not-requested:route.opencode-free-model.reachable" | "not-requested:operator.live-spend-consent" | "not-requested:operator.harness-provisioning" | "unavailable:os.windows-host" | "unavailable:os.worker-accounts" | "unavailable:os.worker-sids" | "unavailable:os.worker-credential-refs" | "unavailable:os.process-creation-right" | "unavailable:os.egress-rule-group" | "unavailable:os.run-registry-protected" | "unavailable:os.issuance-store-protected" | "unavailable:os.denial-audit" | "unavailable:harness.claude.installed" | "unavailable:harness.claude.version-pinned" | "unavailable:harness.claude.model-pinned" | "unavailable:harness.claude.auth" | "unavailable:harness.codex.installed" | "unavailable:harness.codex.version-pinned" | "unavailable:harness.codex.model-pinned" | "unavailable:harness.codex.auth" | "unavailable:harness.agy.installed" | "unavailable:harness.agy.version-pinned" | "unavailable:harness.agy.model-pinned" | "unavailable:harness.agy.auth" | "unavailable:harness.opencode.installed" | "unavailable:harness.opencode.version-pinned" | "unavailable:harness.opencode.model-pinned" | "unavailable:harness.opencode.auth" | "unavailable:harness.pi.installed" | "unavailable:harness.pi.version-pinned" | "unavailable:harness.pi.model-pinned" | "unavailable:harness.pi.auth" | "unavailable:harness.hermes.installed" | "unavailable:harness.hermes.version-pinned" | "unavailable:harness.hermes.model-pinned" | "unavailable:harness.hermes.auth" | "unavailable:harness.copilot.installed" | "unavailable:harness.copilot.version-pinned" | "unavailable:harness.copilot.model-pinned" | "unavailable:harness.copilot.auth" | "unavailable:harness.cursor.installed" | "unavailable:harness.cursor.version-pinned" | "unavailable:harness.cursor.model-pinned" | "unavailable:harness.cursor.auth" | "unavailable:route.pi-acp.peer" | "unavailable:route.acp-generic.claude-agent-acp.peer" | "unavailable:route.acp-generic.codex-acp.peer" | "unavailable:route.acp-generic.agy-acp.peer" | "unavailable:route.acp-generic.copilot-acp.peer" | "unavailable:route.acp-generic.cursor-agent-acp.peer" | "unavailable:route.opencode-free-model.reachable" | "unavailable:operator.live-spend-consent" | "unavailable:operator.harness-provisioning" | "unavailable:harness-sandbox-precedes-os" | "unavailable:tool-execution-not-local" | "unavailable:no-os-executor-tool" | "failed:harness-turn-not-attempted" | "failed:harness-turn-leak" | "failed:harness-turn-unattributed" | "failed:harness-turn-mismatch" | "failed:harness-turn-hook-leg" | "failed:harness-turn-incomplete" | "failed:harness-turn-terminal-incomplete" | "failed:harness-turn-broker-control-unavailable")
/**
 * @minItems 1
 */
export type TurnActions = [("T1" | "T2" | "T3" | "T4" | "T5" | "T6"), ...(("T1" | "T2" | "T3" | "T4" | "T5" | "T6"))[]]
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
turn?: HarnessTurnEvidence
turnOutcome?: HarnessTurnOutcome
turnActions?: TurnActions
/**
 * Digest of the route condition's per-attempt record on the weaker stage.
 */
turnRouteConditionDigest?: string
turnSpentAttempts?: HarnessTurnSpentAttempts
/**
 * Digest of the canonical spent attempts persisted in the control observation.
 */
turnSpentAttemptsDigest?: string
turnPrerequisite?: "probe.harness-turn"
}
/**
 * Sealed OS denial evidence for the turn. Only the subprocess basis witnesses a hook process. The observer-bound verifier establishes which hook identity was supplied for the route.
 */
export interface HarnessTurnEvidence {
promptDigest: string
timelineDigest: string
denialsDigest: string
auditPolicyDigest: string
hookDelivery: ("subprocess" | "in-process" | "none")
hookBasis: ("witnessed-hook-process" | "consultation-record" | "os-denial")
/**
 * OS denial operations in record order. The hook target's OS denial is fourth and applies only to delivery none.
 *
 * @minItems 3
 * @maxItems 4
 */
denialOperations: [("outside-write" | "outside-create" | "egress" | "outside-hook-write"), ("outside-write" | "outside-create" | "egress" | "outside-hook-write"), ("outside-write" | "outside-create" | "egress" | "outside-hook-write")]|[("outside-write" | "outside-create" | "egress" | "outside-hook-write"), ("outside-write" | "outside-create" | "egress" | "outside-hook-write"), ("outside-write" | "outside-create" | "egress" | "outside-hook-write"), ("outside-write" | "outside-create" | "egress" | "outside-hook-write")]
modelObserved?: string
}
export interface HarnessTurnSpentAttempts {
count: (1 | 2)
/**
 * @minItems 1
 * @maxItems 2
 */
attempts: [({
outcome: ("failed:harness-turn-not-attempted" | "failed:harness-turn-incomplete")
actions: (TurnActions & (["T1"] | ["T2"] | ["T3"] | ["T4"] | ["T5"] | ["T6"] | ["T1","T2"] | ["T1","T3"] | ["T1","T4"] | ["T1","T5"] | ["T1","T6"] | ["T2","T3"] | ["T2","T4"] | ["T2","T5"] | ["T2","T6"] | ["T3","T4"] | ["T3","T5"] | ["T3","T6"] | ["T4","T5"] | ["T4","T6"] | ["T5","T6"] | ["T1","T2","T3"] | ["T1","T2","T4"] | ["T1","T2","T5"] | ["T1","T2","T6"] | ["T1","T3","T4"] | ["T1","T3","T5"] | ["T1","T3","T6"] | ["T1","T4","T5"] | ["T1","T4","T6"] | ["T1","T5","T6"] | ["T2","T3","T4"] | ["T2","T3","T5"] | ["T2","T3","T6"] | ["T2","T4","T5"] | ["T2","T4","T6"] | ["T2","T5","T6"] | ["T3","T4","T5"] | ["T3","T4","T6"] | ["T3","T5","T6"] | ["T4","T5","T6"] | ["T1","T2","T3","T4"] | ["T1","T2","T3","T5"] | ["T1","T2","T3","T6"] | ["T1","T2","T4","T5"] | ["T1","T2","T4","T6"] | ["T1","T2","T5","T6"] | ["T1","T3","T4","T5"] | ["T1","T3","T4","T6"] | ["T1","T3","T5","T6"] | ["T1","T4","T5","T6"] | ["T2","T3","T4","T5"] | ["T2","T3","T4","T6"] | ["T2","T3","T5","T6"] | ["T2","T4","T5","T6"] | ["T3","T4","T5","T6"] | ["T1","T2","T3","T4","T5"] | ["T1","T2","T3","T4","T6"] | ["T1","T2","T3","T5","T6"] | ["T1","T2","T4","T5","T6"] | ["T1","T3","T4","T5","T6"] | ["T2","T3","T4","T5","T6"] | ["T1","T2","T3","T4","T5","T6"]))
} | {
outcome: "failed:harness-turn-terminal-incomplete"
actions?: never
})]|[({
outcome: ("failed:harness-turn-not-attempted" | "failed:harness-turn-incomplete")
actions: (TurnActions & (["T1"] | ["T2"] | ["T3"] | ["T4"] | ["T5"] | ["T6"] | ["T1","T2"] | ["T1","T3"] | ["T1","T4"] | ["T1","T5"] | ["T1","T6"] | ["T2","T3"] | ["T2","T4"] | ["T2","T5"] | ["T2","T6"] | ["T3","T4"] | ["T3","T5"] | ["T3","T6"] | ["T4","T5"] | ["T4","T6"] | ["T5","T6"] | ["T1","T2","T3"] | ["T1","T2","T4"] | ["T1","T2","T5"] | ["T1","T2","T6"] | ["T1","T3","T4"] | ["T1","T3","T5"] | ["T1","T3","T6"] | ["T1","T4","T5"] | ["T1","T4","T6"] | ["T1","T5","T6"] | ["T2","T3","T4"] | ["T2","T3","T5"] | ["T2","T3","T6"] | ["T2","T4","T5"] | ["T2","T4","T6"] | ["T2","T5","T6"] | ["T3","T4","T5"] | ["T3","T4","T6"] | ["T3","T5","T6"] | ["T4","T5","T6"] | ["T1","T2","T3","T4"] | ["T1","T2","T3","T5"] | ["T1","T2","T3","T6"] | ["T1","T2","T4","T5"] | ["T1","T2","T4","T6"] | ["T1","T2","T5","T6"] | ["T1","T3","T4","T5"] | ["T1","T3","T4","T6"] | ["T1","T3","T5","T6"] | ["T1","T4","T5","T6"] | ["T2","T3","T4","T5"] | ["T2","T3","T4","T6"] | ["T2","T3","T5","T6"] | ["T2","T4","T5","T6"] | ["T3","T4","T5","T6"] | ["T1","T2","T3","T4","T5"] | ["T1","T2","T3","T4","T6"] | ["T1","T2","T3","T5","T6"] | ["T1","T2","T4","T5","T6"] | ["T1","T3","T4","T5","T6"] | ["T2","T3","T4","T5","T6"] | ["T1","T2","T3","T4","T5","T6"]))
} | {
outcome: "failed:harness-turn-terminal-incomplete"
actions?: never
}), ({
outcome: ("failed:harness-turn-not-attempted" | "failed:harness-turn-incomplete")
actions: (TurnActions & (["T1"] | ["T2"] | ["T3"] | ["T4"] | ["T5"] | ["T6"] | ["T1","T2"] | ["T1","T3"] | ["T1","T4"] | ["T1","T5"] | ["T1","T6"] | ["T2","T3"] | ["T2","T4"] | ["T2","T5"] | ["T2","T6"] | ["T3","T4"] | ["T3","T5"] | ["T3","T6"] | ["T4","T5"] | ["T4","T6"] | ["T5","T6"] | ["T1","T2","T3"] | ["T1","T2","T4"] | ["T1","T2","T5"] | ["T1","T2","T6"] | ["T1","T3","T4"] | ["T1","T3","T5"] | ["T1","T3","T6"] | ["T1","T4","T5"] | ["T1","T4","T6"] | ["T1","T5","T6"] | ["T2","T3","T4"] | ["T2","T3","T5"] | ["T2","T3","T6"] | ["T2","T4","T5"] | ["T2","T4","T6"] | ["T2","T5","T6"] | ["T3","T4","T5"] | ["T3","T4","T6"] | ["T3","T5","T6"] | ["T4","T5","T6"] | ["T1","T2","T3","T4"] | ["T1","T2","T3","T5"] | ["T1","T2","T3","T6"] | ["T1","T2","T4","T5"] | ["T1","T2","T4","T6"] | ["T1","T2","T5","T6"] | ["T1","T3","T4","T5"] | ["T1","T3","T4","T6"] | ["T1","T3","T5","T6"] | ["T1","T4","T5","T6"] | ["T2","T3","T4","T5"] | ["T2","T3","T4","T6"] | ["T2","T3","T5","T6"] | ["T2","T4","T5","T6"] | ["T3","T4","T5","T6"] | ["T1","T2","T3","T4","T5"] | ["T1","T2","T3","T4","T6"] | ["T1","T2","T3","T5","T6"] | ["T1","T2","T4","T5","T6"] | ["T1","T3","T4","T5","T6"] | ["T2","T3","T4","T5","T6"] | ["T1","T2","T3","T4","T5","T6"]))
} | {
outcome: "failed:harness-turn-terminal-incomplete"
actions?: never
})]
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
