// AUTO-GENERATED from packages/schemas/schemas/journal.schema.json
// by src/generate-types.ts. Do not edit by hand.
// Run `bun run generate` to regenerate; `bun run check:types` fails on drift.

/**
 * One durable workflow record. The run-open selects the legacy or tagged format for the complete journal.
 */
export type JournalRecord = ({
kind: ("run-open" | "dispatch" | "settle" | "reconcile" | "scaffold-base" | "scaffold-text" | "replay-invocation" | "handle-checkpoint" | "candidate" | "receipt" | "verification-denied" | "publication" | "revocation" | "cancellation-request" | "writer-fenced" | "effect-disposition" | "budget-observation" | "human-decision" | "group-outcome")
} & (RunOpen | RunOpenWithMinima | Dispatch | Settle | Reconcile | ScaffoldBase | ScaffoldText | RunOpen1 | Dispatch1 | ReplayInvocation | ReconcileDone | ReconcileBlocked | HandleCheckpoint | Candidate | Receipt | Denial | Publication | Revocation | CancellationRequest | WriterFenced | EffectDisposition | BudgetObservation | HumanDecision | GroupOutcome))
/**
 * Any JSON value (object, array, string, number, boolean or null).
 */
export type JsonValue = (string | number | boolean | null | JsonValue[] | {
[k: string]: JsonValue
})
export type GrantLevel = ("read-only" | "workspace-write" | "full")
/**
 * Phase-1 run header for the live journal that still uses untagged operation rows. At least one grant must carry Phase-1 enforcement minima.
 */
export type RunOpenWithMinima = (RunOpenWithMinima1 & {
kind: "run-open"
runId: string
script: ScriptIdentity
/**
 * The args passed verbatim to the script, recorded so replay reproduces them (F9).
 */
args: (string | number | boolean | null | JsonValue[] | {
[k: string]: JsonValue
})
/**
 * Hash identity of the args passed to the script.
 */
argsIdentity: string
callerGrant: Grant3
projectPolicy: Grant3
resolvedGrant: Grant3
/**
 * Digest of the minted run capability; cannot be derived from the run id.
 */
runCapabilityDigest: string
/**
 * For a child run: the parent run id bound to the child credential (required together with childCredentialDigest).
 */
parentRunId?: string
/**
 * For a child run: digest of the supervisor-issued, parent-bound child credential (required together with parentRunId).
 */
childCredentialDigest?: string
})
export type RunOpenWithMinima1 = ({
callerGrant?: {
enforcement: unknown
}
} | {
projectPolicy?: {
enforcement: unknown
}
} | {
resolvedGrant?: {
enforcement: unknown
}
})
export type Settle = (LegacySettle | TextSuccess | StructuredSuccess | ToolSuccess | Failure1)
export type LegacySettle = ({
kind: "settle"
opId: string
/**
 * Any JSON value (object, array, string, number, boolean or null).
 */
value?: (string | number | boolean | null | JsonValue[] | {
[k: string]: JsonValue
})
failure?: ErrorEnvelope
usage: {

}
nativeSessionId?: string
branch?: string
commit?: string
sideEffect: ("none" | "written" | "denied" | "pending")
/**
 * The accepted structured-output source (section 9.7); recorded for every settle, success or failure. `text` is the plain-text terminal settlement of a schema-less call (no schema flag, no result-tool receipt), which the legacy (Phase-0) supervisor records truthfully until the Phase-1 supervisor journal (W4-SUP) lands.
 */
outputSource: ("native" | "result-tool" | "repair" | "text")
/**
 * Settlement order visible to the script.
 */
settlementOrder: number
resultToolReceipt?: ResultToolReceipt
} & LegacySettle1)
export type LegacySettle1 = ({
value: unknown
failure?: never
} | {
value?: never
failure: unknown
})
export type TextSuccess = {
failure?: never
resultToolReceipt?: never
kind: "settle"
format: Format
runId: string
opId: string
attemptId: string
outputSource: "text"
/**
 * Settlement order visible to the script.
 */
settlementOrder: number
usage: {

}
sideEffect: ("none" | "written" | "denied" | "pending")
value: string
nativeSessionId?: string
/**
 * The model identity observed on the transport at settlement.
 */
observedModel?: string
branch?: string
commit?: string
}
/**
 * The Phase-1 format tag that discriminates each new record and binds it to the run-open format (section 13.3).
 */
export type Format = "afw-journal/phase-1"
export type StructuredSuccess = {
failure?: never
resultToolReceipt?: never
kind: "settle"
format: Format
runId: string
opId: string
attemptId: string
outputSource: ("native" | "repair")
/**
 * Settlement order visible to the script.
 */
settlementOrder: number
usage: {

}
sideEffect: ("none" | "written" | "denied" | "pending")
value: JsonValue
nativeSessionId?: string
/**
 * The model identity observed on the transport at settlement.
 */
observedModel?: string
branch?: string
commit?: string
}
export type ToolSuccess = {
failure?: never
kind: "settle"
format: Format
runId: string
opId: string
attemptId: string
outputSource: "result-tool"
/**
 * Settlement order visible to the script.
 */
settlementOrder: number
usage: {

}
sideEffect: ("none" | "written" | "denied" | "pending")
value: JsonValue
resultToolReceipt: {
attemptId: string
outputDigest: string
}
nativeSessionId?: string
/**
 * The model identity observed on the transport at settlement.
 */
observedModel?: string
branch?: string
commit?: string
}
export type Failure1 = {
value?: never
resultToolReceipt?: never
kind: "settle"
format: Format
runId: string
opId: string
attemptId: string
outputSource: ("native" | "result-tool" | "repair" | "text")
/**
 * Settlement order visible to the script.
 */
settlementOrder: number
usage: {

}
sideEffect: ("none" | "written" | "denied" | "pending")
failure: ErrorEnvelope1
nativeSessionId?: string
/**
 * The model identity observed on the transport at settlement.
 */
observedModel?: string
branch?: string
commit?: string
}
export type Reconcile = {
kind: "reconcile"
opId: string
/**
 * done when reconciled from a durable operation-bound receipt; blocked when the durable evidence is insufficient.
 */
resolution: ("done" | "blocked")
receipt?: DurableReceipt
/**
 * The durable provider handle required by a legacy completed reconciliation.
 */
backendHandle?: string
/**
 * Why the op was left blocked (required when resolution is blocked).
 */
reason?: string
}
export type Receipt = (CommitReceiptFields & {
kind: "receipt"
format: Format
})
export type Publication = (PublishedCandidateFields & {
kind: "publication"
format: Format
})
export type ReadObservation = ({
kind: "read"
/**
 * Position in the ordered observation sequence visible to the script (section 6.4).
 */
order: number
/**
 * The script-visible read: spent() or remaining().
 */
metric: ("spent" | "remaining")
/**
 * The run whose budget the script read (a durable read is run-bound so replay matches it to the same run).
 */
runId?: string
/**
 * The exact value read.
 */
value?: number
/**
 * For remaining() with no target: the balance is unbounded (Infinity).
 */
unbounded?: true
/**
 * A typed fault instead of a value (section 6.3).
 */
fault?: ("telemetry-unknown" | "telemetry-incomplete")
} & ({
value: unknown
unbounded?: never
fault?: never
} | {
unbounded: unknown
value?: never
fault?: never
metric?: "remaining"
} | {
fault: unknown
value?: never
unbounded?: never
}))
export type AdmissionRefused = {
kind: "admission-refused"
/**
 * Position in the ordered observation sequence visible to the script (section 6.4).
 */
order: number
/**
 * A pre-dispatch admission throw has a refusal observation but no dispatch/settle (sections 6.3, 6.4, 4.3).
 */
reason: ("budget-exhausted" | "telemetry-incomplete" | "telemetry-unknown" | "call-budget-refused" | "aborted" | "agent-cap-exceeded")
treeId: string
runId: string
opId: string
route?: string
outputTokenCap?: number
}
/**
 * Validates an approval / needs-input record (section 9.3): either a persisted pending item (the awaited approval gate or the needs-input question, with its operation id, evidence and exact revision) or an authenticated human decision bound to the human, run, pending question/gate, operation and exact revision. Run capabilities and human evidence travel on their private control channels; this record carries only non-secret binding digests, never the capability bytes.
 */
export type Approval = ((Pending | (Answer | GateDecision)) & {
kind: ("pending" | "decision")
})
/**
 * Any JSON value.
 */
export type JsonValue1 = (string | number | boolean | null | JsonValue1[] | {
[k: string]: JsonValue1
})

export interface RunOpen {
kind: "run-open"
runId: string
script: ScriptIdentity
/**
 * The args passed verbatim to the script, recorded so replay reproduces them (F9).
 */
args: (string | number | boolean | null | JsonValue[] | {
[k: string]: JsonValue
})
/**
 * Hash identity of the args passed to the script.
 */
argsIdentity: string
callerGrant: Grant
projectPolicy: Grant1
resolvedGrant: Grant2
/**
 * Digest of the minted run capability; cannot be derived from the run id.
 */
runCapabilityDigest: string
/**
 * For a child run: the parent run id bound to the child credential (required together with childCredentialDigest).
 */
parentRunId?: string
/**
 * For a child run: digest of the supervisor-issued, parent-bound child credential (required together with parentRunId).
 */
childCredentialDigest?: string
}
export interface ScriptIdentity {
id: string
hash: string
}
/**
 * Trusted evidence of the caller's own grant.
 */
export interface Grant {
level: GrantLevel
tools: {
/**
 * Allowed tool families (explicit empty array when none are added).
 */
allow: string[]
/**
 * Denied tool families (explicit empty array when none are removed).
 */
deny: string[]
}
/**
 * Network restriction of the grant (section 9.6).
 */
network: ("off" | "broker-only" | "on")
}
/**
 * Project policy read once from the trusted on-disk afw.policy.yaml.
 */
export interface Grant1 {
level: GrantLevel
tools: {
/**
 * Allowed tool families (explicit empty array when none are added).
 */
allow: string[]
/**
 * Denied tool families (explicit empty array when none are removed).
 */
deny: string[]
}
/**
 * Network restriction of the grant (section 9.6).
 */
network: ("off" | "broker-only" | "on")
}
/**
 * The effective grant: intersection(caller ceiling, project policy, requested), with its tool and network restrictions preserved.
 */
export interface Grant2 {
level: GrantLevel
tools: {
/**
 * Allowed tool families (explicit empty array when none are added).
 */
allow: string[]
/**
 * Denied tool families (explicit empty array when none are removed).
 */
deny: string[]
}
/**
 * Network restriction of the grant (section 9.6).
 */
network: ("off" | "broker-only" | "on")
}
/**
 * Validates a resolved grant (section 7.6): a level plus the tool allow/deny, the network mode, and the per-permission required-enforcement minima. A grant is never a bare level; the enforcement field is the Phase-1 addition that binds each permission to the strongest required minimum (none < tool-policy < os-sandbox) observed on the selected route.
 */
export interface Grant3 {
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
delegation?: ("none" | "tool-policy" | "os-sandbox")
filesystem?: ("none" | "tool-policy" | "os-sandbox")
network?: ("none" | "tool-policy" | "os-sandbox")
tool?: ("none" | "tool-policy" | "os-sandbox")
write?: ("none" | "tool-policy" | "os-sandbox")
}
}
export interface Dispatch {
kind: "dispatch"
opId: string
/**
 * Logical call identity: position in the call structure.
 */
callIdentity: string
driver: string
driverVersion: string
model: string
effort: string
prompt: string
/**
 * Resolved dispatch options (explicit empty object when none apply).
 */
options: {

}
/**
 * Resolved attachments (explicit empty array when none).
 */
attachments: string[]
worktree: {
path: string
baseCommit: string
/**
 * Recorded worktree ownership, written before dispatch (section 9.6).
 */
owner: string
}
/**
 * The grant-bound strict-prefix input identity computed under the ORIGINAL effective step grant at dispatch time (section 6.1). Persisted so a resume under a narrowed ceiling compares the live hash against the recorded identity rather than recomputing it under the current (narrowed) grant.
 */
inputDigest?: string
}
/**
 * The canonical error envelope for a failure settlement (no separate copy).
 */
export interface ErrorEnvelope {
code: string
message: string
/**
 * Required: a concrete action the caller can take.
 */
remediation: string
retriable: boolean
/**
 * Optional structured details.
 */
details?: {
[k: string]: unknown
}
}
/**
 * The attempt-bound receipt required on result-tool success. Historical failure receipts remain readable.
 */
export interface ResultToolReceipt {
/**
 * The single accepted attempt the result-tool submission was bound to (section 9.7).
 */
attemptId: string
/**
 * SHA-256 over the accepted output bytes.
 */
outputDigest: string
}
/**
 * The MCP kit error envelope (section 6). Every failure returned by a kit-built server uses it.
 */
export interface ErrorEnvelope1 {
code: string
message: string
/**
 * Required: a concrete action the caller can take.
 */
remediation: string
retriable: boolean
/**
 * Optional structured details.
 */
details?: {
[k: string]: unknown
}
}
/**
 * The complete durable receipt; present and complete for done, omitted or insufficient for blocked.
 */
export interface DurableReceipt {
branch: string
commit: string
checkerReceipt: CheckerReceipt
}
export interface CheckerReceipt {
outcome: string
evidenceLevel: string
revision: number
digest: string
}
export interface ScaffoldBase {
kind: "scaffold-base"
runId: string
/**
 * Pristine-base tree hash recorded before any text slot is filled (Phase 3; reserved now).
 */
treeHash: string
treeHashAlgo?: ("sha-256" | "sha-512")
}
export interface ScaffoldText {
kind: "scaffold-text"
runId: string
slots: {
id: string
/**
 * Digest of the accepted text-slot content (Phase 3; reserved now).
 */
digest: string
}[]
}
export interface RunOpen1 {
budget?: BudgetBinding
kind: "run-open"
runId: string
script: {
id: string
hash: string
}
/**
 * Any JSON value (object, array, string, number, boolean or null).
 */
args: (string | number | boolean | null | JsonValue[] | {
[k: string]: JsonValue
})
argsIdentity: string
callerGrant: Grant3
projectPolicy: Grant3
resolvedGrant: Grant3
/**
 * Digest of the minted run capability; cannot be derived from the run id.
 */
runCapabilityDigest: string
/**
 * For a child run: the parent run id bound to the child credential (required together with childCredentialDigest).
 */
parentRunId?: string
/**
 * For a child run: digest of the supervisor-issued, parent-bound child credential (required together with parentRunId).
 */
childCredentialDigest?: string
format: Format
}
export interface BudgetBinding {
/**
 * The budget contract fixed before the first dispatch (section 6.2).
 */
mode: ("workflow-compatible" | "standalone")
/**
 * The output-token target, or null for no target (then remaining() is unbounded).
 */
total: (number | null)
identity: string
}
export interface Dispatch1 {
kind: "dispatch"
opId: string
/**
 * Logical call identity: position in the call structure.
 */
callIdentity: string
driver: string
route: string
driverVersion: string
model: string
effort: string
prompt: string
/**
 * Resolved options, including the original author schema for every structured output mode.
 */
options: {
schema?: (boolean | {
[k: string]: unknown
})
[k: string]: unknown
}
/**
 * Resolved attachments (explicit empty array when none).
 */
attachments: string[]
worktree: {
path: string
baseCommit: string
/**
 * Recorded worktree ownership, written before dispatch (section 9.6).
 */
owner: string
}
format: Format
runId: string
attemptId: string
deadlineAt: number
admissionOrder: number
inputDigest: string
resolvedGrant: Grant3
effectIdentity: string
outputSource: ("native" | "result-tool" | "repair" | "text")
assignment?: Assignment
recovery?: {
mapping: RecoveryMapping
probeId: string
reportDigest: string
route: string
requestKey?: string
}
}
export interface Assignment {
runId: string
opId: string
attemptId: string
branch: string
expectedBase: string
/**
 * The trusted supervisor's durable run-incarnation namespace.
 */
runIncarnation?: string
permitted: PermittedChange[]
checker: Checker
inputDigest: string
deadlineAt: number
}
export interface PermittedChange {
path: string
/**
 * @minItems 1
 */
kinds: [("add" | "modify" | "delete" | "rename" | "mode" | "symlink"), ...(("add" | "modify" | "delete" | "rename" | "mode" | "symlink"))[]]
}
export interface Checker {
id: string
revision: number
digest: string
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
export interface ReplayInvocation {
kind: "replay-invocation"
format: Format
runId: string
previousScriptDigest: string
scriptDigest: string
argsIdentity: string
}
export interface ReconcileDone {
reason?: never
kind: "reconcile"
format: Format
runId: string
opId: string
attemptId: string
resolution: "done"
receipt: CommitReceipt
publication: PublishedCandidate
backendHandle?: BackendHandle
}
export interface CommitReceipt {
runId: string
opId: string
attemptId: string
branch: string
candidateId: string
tree: string
expectedBase: string
scopeDigest: string
fullDiffDigest: string
payloadDigest: string
checker: Checker
checkerOutcome: {
outcome: "pass"
exitCode: 0
evidence: JsonValue
evidenceDigest: string
}
}
export interface PublishedCandidate {
runId: string
opId: string
attemptId: string
branch: string
candidateId: string
}
export interface BackendHandle {
kind: ("session" | "thread" | "turn" | "operation")
value: string
wireMethod: string
field: string
lookup: string
}
export interface ReconcileBlocked {
receipt?: never
backendHandle?: never
kind: "reconcile"
format: Format
runId: string
opId: string
attemptId: string
resolution: "blocked"
reason: string
}
export interface HandleCheckpoint {
kind: "handle-checkpoint"
format: Format
runId: string
opId: string
attemptId: string
backendHandle: BackendHandle
}
export interface Candidate {
kind: "candidate"
format: Format
runId: string
opId: string
attemptId: string
candidateId: string
tree: string
expectedBase: string
fullDiffDigest: string
payload: Payload
}
export interface Payload {
value: JsonValue
resultToolReceipt?: ResultToolReceipt1
digest: string
}
export interface ResultToolReceipt1 {
/**
 * The single accepted attempt the result-tool submission was bound to (section 9.7).
 */
attemptId: string
/**
 * SHA-256 over the accepted output bytes.
 */
outputDigest: string
}
export interface CommitReceiptFields {
runId: string
opId: string
attemptId: string
branch: string
candidateId: string
tree: string
expectedBase: string
scopeDigest: string
fullDiffDigest: string
payloadDigest: string
checker: Checker
checkerOutcome: {
outcome: "pass"
exitCode: 0
evidence: JsonValue
evidenceDigest: string
}
}
export interface Denial {
kind: "verification-denied"
format: Format
runId: string
opId: string
attemptId: string
candidateId: string
outcome: ("scope-denied" | "checker-failed" | "unverified")
evidence: JsonValue
evidenceDigest: string
}
export interface PublishedCandidateFields {
runId: string
opId: string
attemptId: string
branch: string
candidateId: string
}
export interface Revocation {
kind: "revocation"
format: Format
runId: string
opId: string
attemptId: string
cause: ("timeout" | "stop" | "superseded")
reason?: string
}
export interface CancellationRequest {
kind: "cancellation-request"
format: Format
runId: string
opId: string
attemptId: string
driver: string
}
export interface WriterFenced {
kind: "writer-fenced"
format: Format
runId: string
opId: string
attemptId: string
observation: ("terminated" | "fenced")
evidenceDigest: string
}
export interface EffectDisposition {
kind: "effect-disposition"
format: Format
runId: string
opId: string
attemptId: string
effect: ("denied" | "none")
evidenceDigest: string
}
export interface BudgetObservation {
kind: "budget-observation"
format: Format
observation: (ReadObservation | AdmissionRefused | CachedToLive | Reservation | Release | Debit | TelemetryFault | TelemetryRecovered)
opId?: string
}
/**
 * The transition from cached to live accounting; replay applies the live ledger only to new work after it (section 6.4).
 */
export interface CachedToLive {
kind: "cached-to-live"
/**
 * Position in the ordered observation sequence visible to the script (section 6.4).
 */
order: number
generation?: string
}
export interface Reservation {
kind: "reservation"
/**
 * Position in the ordered observation sequence visible to the script (section 6.4).
 */
order: number
treeId: string
runId: string
opId: string
route?: string
amount: (number | null)
}
export interface Release {
kind: "release"
/**
 * Position in the ordered observation sequence visible to the script (section 6.4).
 */
order: number
treeId: string
runId: string
opId: string
amount: number
}
export interface Debit {
kind: "debit"
/**
 * Position in the ordered observation sequence visible to the script (section 6.4).
 */
order: number
source: string
counter: number
amount: number
evidenceRef: string
runId?: string
opId?: string
}
export interface TelemetryFault {
kind: "telemetry-fault"
/**
 * Position in the ordered observation sequence visible to the script (section 6.4).
 */
order: number
source: string
faultId: string
}
export interface TelemetryRecovered {
kind: "telemetry-recovered"
/**
 * Position in the ordered observation sequence visible to the script (section 6.4).
 */
order: number
source: string
counter: number
amount: number
evidenceRef: string
runId?: string
opId?: string
faultId: string
}
export interface HumanDecision {
kind: "human-decision"
format: Format
approval: Approval
}
export interface Pending {
kind: "pending"
runId: string
/**
 * The suspended operation id; repeat delivery of a recorded decision cannot start it twice (section 9.3).
 */
opId: string
/**
 * The exact revision the pending item was raised under (section 6.1).
 */
revision: string
target: (Question | Gate)
/**
 * The evidence so far, shown on the card (section 9.2).
 */
evidence: (string | number | boolean | null | JsonValue1[] | {
[k: string]: JsonValue1
})
}
export interface Question {
kind: "needs-input"
/**
 * The question a worker submitted through its step-bound callback (section 9.3).
 */
question: string
}
export interface Gate {
kind: "approval-gate"
/**
 * The policy approval gate identity that pauses only its gated work (section 9.3).
 */
gateId: string
}
export interface Answer {
kind: "decision"
decision: "answer"
runId: string
opId: string
/**
 * The exact revision the decision is bound to; a stale revision leaves the gate pending (section 9.3).
 */
revision: string
/**
 * The separate trusted interactive human identity bound to this connection; a nonhuman attempt leaves the gate pending (section 9.3).
 */
humanIdentity: string
/**
 * Digest binding the decision to the run capability; not the capability bytes (section 8.1).
 */
runCapabilityDigest: string
target: Question
/**
 * Any JSON value.
 */
answer: (string | number | boolean | null | JsonValue1[] | {
[k: string]: JsonValue1
})
}
export interface GateDecision {
kind: "decision"
decision: ("approve" | "deny")
runId: string
opId: string
/**
 * The exact revision the decision is bound to; a stale revision leaves the gate pending (section 9.3).
 */
revision: string
/**
 * The separate trusted interactive human identity bound to this connection; a nonhuman attempt leaves the gate pending (section 9.3).
 */
humanIdentity: string
/**
 * Digest binding the decision to the run capability; not the capability bytes (section 8.1).
 */
runCapabilityDigest: string
target: Gate
}
export interface GroupOutcome {
kind: "group-outcome"
format: Format
runId: string
/**
 * The run execution that observed this outcome.
 */
execution: string
position: {
parentPath: string
callSite: string
occurrence: number
group: ({
kind: "parallel"
index: number
} | {
kind: "pipeline"
index: number
stage: number
})
}
order: number
outcome: ("value" | "null" | "failed" | "skipped")
}
