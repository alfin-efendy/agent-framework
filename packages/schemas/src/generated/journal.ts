// AUTO-GENERATED from packages/schemas/schemas/journal.schema.json
// by src/generate-types.ts. Do not edit by hand.
// Run `bun run generate` to regenerate; `bun run check:types` fails on drift.

/**
 * Validates one runs/<id>/journal.jsonl record. The closed Phase-0 record variants (run-open, dispatch, settle, reconcile and the reserved scaffold kinds) are preserved and round-trip unchanged. Phase 1 adds records discriminated by a Phase-1 format tag (sections 6.1, 13.3): grant-bearing dispatches, early key/handle checkpoints, candidate/receipt/ref publication, revocation, ordered budget observations and pending/resolved human decisions. A local reconcile: done requires the verified commit and publication receipt, with a provider handle optional.
 */
export type JournalRecord = ({
kind: ("run-open" | "dispatch" | "settle" | "reconcile" | "scaffold-base" | "scaffold-text" | "handle-checkpoint" | "candidate" | "receipt" | "publication" | "revocation" | "budget-observation" | "human-decision")
} & (RunOpen | Dispatch | Settle | Reconcile | ScaffoldBase | ScaffoldText | HandleCheckpoint | Candidate | Receipt | Publication | Revocation | BudgetObservation | HumanDecision))
/**
 * Any JSON value (object, array, string, number, boolean or null).
 */
export type JsonValue = (string | number | boolean | null | JsonValue[] | {
[k: string]: JsonValue
})
export type GrantLevel = ("read-only" | "workspace-write" | "full")
export type Dispatch = {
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
format?: Format
resolvedGrant?: Grant3
/**
 * The effect identity bound to the operation, distinct from the structural call identity (section 13.3).
 */
effectIdentity?: string
}
/**
 * The Phase-1 format tag that discriminates each new record and binds it to the run-open format (section 13.3).
 */
export type Format = "afw-journal/phase-1"
export type Settle = ({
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
 * The accepted structured-output source (section 9.7); recorded for every settle, success or failure.
 */
outputSource: ("native" | "result-tool" | "repair")
/**
 * Settlement order visible to the script.
 */
settlementOrder: number
resultToolReceipt?: ResultToolReceipt
} & Settle1)
export type Settle1 = ({
value: unknown
failure?: never
} | {
value?: never
failure: unknown
})
export type Reconcile = {
kind: "reconcile"
opId: string
/**
 * done when reconciled from a durable operation-bound receipt; blocked when the durable evidence is insufficient.
 */
resolution: ("done" | "blocked")
receipt?: DurableReceipt
/**
 * The durable provider handle, where the route has one; optional for a local checkout-only reconcile, whose local receipt and publication are sufficient evidence (sections 7.3, 13.3).
 */
backendHandle?: string
/**
 * Why the op was left blocked (required when resolution is blocked).
 */
reason?: string
}
/**
 * An early key/handle checkpoint: at least one of a durable backend handle or a pre-assigned provider key (sections 3.1, 13.3).
 */
export type HandleCheckpoint = (HandleCheckpoint1 & {
kind: "handle-checkpoint"
format: Format
opId: string
/**
 * A durable backend handle checkpointed as soon as it exists, before settlement (section 3.1).
 */
backendHandle?: string
/**
 * A pre-assigned, supported provider idempotency key persisted before dispatch (section 3.1).
 */
providerKey?: string
})
export type HandleCheckpoint1 = ({
backendHandle: unknown
} | {
providerKey: unknown
})
export type Receipt = {
kind: "receipt"
format: Format
opId: string
candidateId: string
expectedBase: string
/**
 * Digest of the operation-specific permitted change set (section 7.3 step 3).
 */
scopeDigest: string
/**
 * Digest of the full base-to-candidate diff checked against the permitted paths and kinds (section 7.4).
 */
fullDiffDigest: string
payloadDigest: string
checkerReceipt?: CheckerReceipt
/**
 * Pass issues the receipt used for promotion; fail retains a denial with its evidence and quarantines the candidate (section 7.3).
 */
outcome: ("pass" | "fail")
}
/**
 * A single budget observation body mirroring budget.schema.json's observation kinds (section 6.4).
 */
export type ObservationBody = ((({
value: unknown
unbounded?: never
fault?: never
} | {
unbounded: unknown
value?: never
fault?: never
} | {
fault: unknown
value?: never
unbounded?: never
}) & {
type: "read"
metric: ("spent" | "remaining")
value?: number
unbounded?: true
fault?: ("telemetry-unknown" | "telemetry-incomplete")
}) | {
type: "admission-refused"
reason: ("budget-exhausted" | "telemetry-incomplete" | "telemetry-unknown" | "call-budget-refused")
} | {
type: "cached-to-live"
} | {
type: ("reservation" | "release" | "debit")
amount: number
source?: string
} | {
type: "telemetry-fault"
scope: ("turn" | "source")
detail?: string
})
export type HumanDecision = {
kind: "human-decision"
format: Format
opId: string
/**
 * A persisted pending item, or a resolved decision journaled under the run lock before answering or releasing (section 9.3).
 */
state: ("pending" | "resolved")
/**
 * The exact revision the decision is bound to (section 9.3).
 */
revision: string
target: {
kind: ("needs-input" | "approval-gate")
question?: string
gateId?: string
}
decision?: ("answer" | "approve" | "deny")
/**
 * The trusted interactive human identity bound to the decision (section 9.3).
 */
humanIdentity?: string
/**
 * Digest binding the decision to the run capability, not the capability bytes.
 */
runCapabilityDigest?: string
}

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
 * The full receiver-derived effective grant hashed into the input identity; required on a Phase-1 (format-tagged) grant-bearing dispatch (sections 6.1, 13.3).
 */
export interface Grant3 {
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
 * The attempt-bound result-tool receipt; required when outputSource is result-tool (section 9.7).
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
export interface Candidate {
kind: "candidate"
format: Format
opId: string
/**
 * The immutable single-parent candidate commit id held under the private quarantine reference (section 7.3 step 2).
 */
candidateId: string
/**
 * The expected base the candidate's single parent is bound to.
 */
baseCommit: string
/**
 * Digest of the validated payload durably bound to this operation.
 */
payloadDigest: string
}
/**
 * The ref publication record fsynced before cache publication or acknowledgement (section 7.3 step 4).
 */
export interface Publication {
kind: "publication"
format: Format
opId: string
branch: string
/**
 * The receipt's exact commit id the assigned ref was compare-and-swapped to (section 7.3 step 4).
 */
commit: string
/**
 * The candidate id the publication corresponds to; equals the published commit.
 */
candidateId: string
}
export interface Revocation {
kind: "revocation"
format: Format
opId: string
/**
 * Why the attempt's callbacks, result acceptance and promotion eligibility were revoked and fsynced before returning null (sections 6.6, 4.3).
 */
cause: ("timeout" | "stop" | "superseded")
reason?: string
}
/**
 * An ordered usage/read/refusal/recovery budget observation recorded for replay (section 6.4).
 */
export interface BudgetObservation {
kind: "budget-observation"
format: Format
/**
 * Position in the ordered budget-observation sequence, ordered against settlements and sibling usage (section 6.4).
 */
order: number
/**
 * The operation the observation is associated with, where one applies (a refused call has an observation but no dispatch/settle).
 */
opId?: string
observation: ObservationBody
}
