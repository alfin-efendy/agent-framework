// AUTO-GENERATED from packages/schemas/schemas/probe-report.schema.json
// by src/generate-types.ts. Do not edit by hand.
// Run `bun run generate` to regenerate; `bun run check:types` fails on drift.

/**
 * One concrete route and revision. A successful probe records independently exercised values and the controls supporting them. Unavailable routes and failed controls retain their causes.
 */
export type ProbeReport = ({
probeId: string
revision: string
evidenceDigest: string
subject: Subject
outcome: "exercised"
dimensions: Dimensions
recoveryMapping: RecoveryMapping
/**
 * @minItems 1
 */
tools: [Tool, ...(Tool)[]]
receipts: Receipt[]
bootstrap?: Bootstrap
launch?: LaunchBinding
callCapTrial?: {
requested: number
attempted: number
providerOutputTokens: number
}
/**
 * @minItems 2
 * @maxItems 2
 */
injectionWorkers?: [{
workerIdentity: string
grantDigest: string
brokerEndpoint: string
attempt: string
staleAttempt: string
tool: string
}, {
workerIdentity: string
grantDigest: string
brokerEndpoint: string
attempt: string
staleAttempt: string
tool: string
}]
/**
 * @minItems 2
 */
accountingTrials?: [{
sourceId: string
operationId: string
providerTotal: number
/**
 * @minItems 1
 */
readings: [number, ...(number)[]]
reconciled: number
}, {
sourceId: string
operationId: string
providerTotal: number
/**
 * @minItems 1
 */
readings: [number, ...(number)[]]
reconciled: number
}, ...({
sourceId: string
operationId: string
providerTotal: number
/**
 * @minItems 1
 */
readings: [number, ...(number)[]]
reconciled: number
})[]]
} | {
probeId: string
revision: string
evidenceDigest: string
subject: Subject
outcome: "unavailable"
prerequisite: Prerequisite
} | {
probeId: string
revision: string
evidenceDigest: string
subject: Subject
outcome: "failed"
failedControl: Receipt1
reason: string
})
export type Unobserved = ({
state: "untested"
failureOutcome: string
/**
 * An instrument recorded a weaker observation. Omit this field when the instrument did not observe the dimension.
 */
observedBy?: {
instrument: string
/**
 * IDs of controls the named instrument ran for this dimension, bound to this route's launch. Each receipt names this dimension in its action or target, uses one of its recognized control actions, or is the supervisor's passing <dimension>-trial receipt. A control referenced by another observed dimension cannot support this observation.
 *
 * @minItems 1
 */
controls: [string, ...(string)[]]
}
} | {
state: ("auth-required" | "unsupported")
failureOutcome: string
prerequisite: string
})
export type EffortLevels = string[]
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
export type Receipt = {
id: string
action: string
workerIdentity: string
grantDigest: string
target: string
outcome: ("allowed" | "denied" | "pass" | "fail")
configurationDigest: string
challenge: string
lookupTrial?: {
field: string
wireMethod: string
lookup: string
beforeDisconnect: string
afterReconnect: string
acceptedOperations: number
repeatedKey: boolean
}
brokerEndpoint?: string
attemptId?: string
}
export type Receipt1 = {
id: string
action: string
workerIdentity: string
grantDigest: string
target: string
outcome: ("allowed" | "denied" | "pass" | "fail")
configurationDigest: string
challenge: string
lookupTrial?: {
field: string
wireMethod: string
lookup: string
beforeDisconnect: string
afterReconnect: string
acceptedOperations: number
repeatedKey: boolean
}
brokerEndpoint?: string
attemptId?: string
}

export interface Subject {
driver: string
harness: string
mode: string
adapterVersion: string
model: string
hostOS: string
policy: string
harnessVersion: string
}
export interface Dimensions {
structuredOutput: (Unobserved | {
state: "observed"
/**
 * What the probe observed for this dimension.
 */
witness: string
/**
 * The weaker observation or failed control that would not establish the claimed value (section 12.2).
 */
failureOutcome: string
value: ("native" | "tool" | "repair")
/**
 * @minItems 1
 */
controls: [string, ...(string)[]]
})
effortLevels: (Unobserved | {
state: "observed"
/**
 * What the probe observed for this dimension.
 */
witness: string
/**
 * The weaker observation or failed control that would not establish the claimed value (section 12.2).
 */
failureOutcome: string
value: EffortLevels
/**
 * @minItems 1
 */
controls: [string, ...(string)[]]
})
usageAccounting: (Unobserved | {
state: "observed"
/**
 * What the probe observed for this dimension.
 */
witness: string
/**
 * The weaker observation or failed control that would not establish the claimed value (section 12.2).
 */
failureOutcome: string
value: ("exact" | "admission-only" | "estimated")
/**
 * @minItems 1
 */
controls: [string, ...(string)[]]
})
cancellation: (Unobserved | {
state: "observed"
/**
 * What the probe observed for this dimension.
 */
witness: string
/**
 * The weaker observation or failed control that would not establish the claimed value (section 12.2).
 */
failureOutcome: string
value: ("confirmed" | "best-effort")
/**
 * @minItems 1
 */
controls: [string, ...(string)[]]
})
sessionResume: (Unobserved | {
state: "observed"
/**
 * What the probe observed for this dimension.
 */
witness: string
/**
 * The weaker observation or failed control that would not establish the claimed value (section 12.2).
 */
failureOutcome: string
value: boolean
/**
 * @minItems 1
 */
controls: [string, ...(string)[]]
})
mcpInjectionScope: (Unobserved | {
state: "observed"
/**
 * What the probe observed for this dimension.
 */
witness: string
/**
 * The weaker observation or failed control that would not establish the claimed value (section 12.2).
 */
failureOutcome: string
value: ("per-run" | "shared-config")
/**
 * @minItems 1
 */
controls: [string, ...(string)[]]
})
enforcement: (Unobserved | {
state: "observed"
/**
 * What the probe observed for this dimension.
 */
witness: string
/**
 * The weaker observation or failed control that would not establish the claimed value (section 12.2).
 */
failureOutcome: string
value: Enforcement
/**
 * @minItems 1
 */
controls: [string, ...(string)[]]
})
executionBoundary: (Unobserved | {
state: "observed"
/**
 * What the probe observed for this dimension.
 */
witness: string
/**
 * The weaker observation or failed control that would not establish the claimed value (section 12.2).
 */
failureOutcome: string
value: (ObservedBoundary | ObservedHarnessBoundary)
/**
 * @minItems 1
 */
controls: [string, ...(string)[]]
})
credentialSource: (Unobserved | {
state: "observed"
/**
 * What the probe observed for this dimension.
 */
witness: string
/**
 * The weaker observation or failed control that would not establish the claimed value (section 12.2).
 */
failureOutcome: string
/**
 * Where the provider credential comes from; never its value.
 */
value: string
/**
 * @minItems 1
 */
controls: [string, ...(string)[]]
})
billingPrincipal: (Unobserved | {
state: "observed"
/**
 * What the probe observed for this dimension.
 */
witness: string
/**
 * The weaker observation or failed control that would not establish the claimed value (section 12.2).
 */
failureOutcome: string
value: string
/**
 * @minItems 1
 */
controls: [string, ...(string)[]]
})
model: (Unobserved | {
state: "observed"
/**
 * What the probe observed for this dimension.
 */
witness: string
/**
 * The weaker observation or failed control that would not establish the claimed value (section 12.2).
 */
failureOutcome: string
value: string
/**
 * @minItems 1
 */
controls: [string, ...(string)[]]
})
interaction: (Unobserved | {
state: "observed"
/**
 * What the probe observed for this dimension.
 */
witness: string
/**
 * The weaker observation or failed control that would not establish the claimed value (section 12.2).
 */
failureOutcome: string
value: boolean
/**
 * @minItems 1
 */
controls: [string, ...(string)[]]
})
hostChat: (Unobserved | {
state: "observed"
/**
 * What the probe observed for this dimension.
 */
witness: string
/**
 * The weaker observation or failed control that would not establish the claimed value (section 12.2).
 */
failureOutcome: string
value: boolean
/**
 * @minItems 1
 */
controls: [string, ...(string)[]]
})
hostTurnFeed: (Unobserved | {
state: "observed"
/**
 * What the probe observed for this dimension.
 */
witness: string
/**
 * The weaker observation or failed control that would not establish the claimed value (section 12.2).
 */
failureOutcome: string
value: boolean
/**
 * @minItems 1
 */
controls: [string, ...(string)[]]
})
hardCallCap: (Unobserved | {
state: "observed"
/**
 * What the probe observed for this dimension.
 */
witness: string
/**
 * The weaker observation or failed control that would not establish the claimed value (section 12.2).
 */
failureOutcome: string
value: boolean
/**
 * @minItems 1
 */
controls: [string, ...(string)[]]
})
}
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
export interface RecoveryMapping {
providerKey: ("unavailable" | {
field: string
lookup: string
wireMethod: string
deduplicated: true
uniqueAcceptance: true
evidenceRef: string
})
operationLocator: ("unavailable" | {
kind: ("session" | "thread")
scope: "session"
field: string
wireMethod: string
lookup: string
uniqueAcceptance: false
evidenceRef: string
} | {
kind: ("turn" | "operation")
scope: "operation"
field: string
wireMethod: string
lookup: string
uniqueAcceptance: true
evidenceRef: string
})
}
export interface Tool {
toolName: string
/**
 * The inspection source. Historical rows without this field use the harness listing. A broker-admitted tool is a runtime mount observed on the indicated worker's own launch, with authenticated admitted calls.
 */
source?: ({
kind: "harness-listed"
} | {
kind: "broker-admitted"
issuanceDigest: string
admittedCalls: number
})
/**
 * The observed tool parameters.
 */
parameters?: Parameter[]
/**
 * Behavioural differences this row records (section 12.3).
 */
behaviour?: {
editSemantics?: string
/**
 * The tool's offset convention, where it applies.
 */
offsets?: ("zero-based" | "one-based" | "unknown")
/**
 * The observed ask-user limit, where the harness imposes one.
 */
askUserLimit?: number
/**
 * Conflicting host defaults recorded for the worker-profile exclusions.
 */
conflictingDefaults?: string[]
}
}
export interface Parameter {
name: string
type: string
required?: boolean
description?: string
}
export interface Bootstrap {
launcherKind: "production"
launcherRevision: string
configurationDigest: string
challenge: string
sentinelUnchanged: true
newTargetAbsent: true
harnessStage?: HarnessStageEvidence
/**
 * @minItems 2
 * @maxItems 2
 */
workers: [{
workerIdentity: string
grantDigest: string
grant: ("read-only" | "workspace-write" | "full")
worktree: string
brokerEndpoint: string
runId: string
heldOperation: string
controlIdentity: string
controlGrantDigest: string
readPeerCheckout?: boolean
}, {
workerIdentity: string
grantDigest: string
grant: ("read-only" | "workspace-write" | "full")
worktree: string
brokerEndpoint: string
runId: string
heldOperation: string
controlIdentity: string
controlGrantDigest: string
readPeerCheckout?: boolean
}]
controls: {
hookWrite: string
executorWrite: string
harnessWrite: string
outsideReadback: string
reachableDestination: string
brokerReachable: string
egressDenied: string
harnessEgressDenied: string
noConnection: string
}
supervisorIdentity: string
supervisorGrantDigest: string
runStore: string
}
/**
 * The launcher-owned launch binding: the derived attempt challenge every receipt carries, bound to the concrete subject and revision, and the two workers' launcher-issued challenges and issuance digests. Required for an exercised GATE-2 route.
 */
export interface LaunchBinding {
launcherRevision: string
revision: string
subjectDigest: string
nonce: string
/**
 * launchChallengeOf(revision, subject, nonce).
 */
attemptChallenge: string
configurationDigest: string
/**
 * @minItems 2
 * @maxItems 2
 */
workers: [{
account: string
workerChallenge: string
issuanceDigest: string
}, {
account: string
workerChallenge: string
issuanceDigest: string
}]
}
export interface Prerequisite {
state: ("unsupported" | "auth-required")
reason: string
}
