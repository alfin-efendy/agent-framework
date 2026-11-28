// AUTO-GENERATED from packages/schemas/schemas/journal.schema.json
// by src/generate-types.ts. Do not edit by hand.
// Run `bun run generate` to regenerate; `bun run check:types` fails on drift.

/**
 * Validates one runs/<id>/journal.jsonl record. Record kinds per spec section 9.5, including the Phase 3 scaffold-base/scaffold-text kinds reserved now so replay ordering stays forward-compatible.
 */
export type JournalRecord = ({
kind: ("run-open" | "dispatch" | "settle" | "reconcile" | "scaffold-base" | "scaffold-text")
} & (RunOpen | Dispatch | Settle | Reconcile | ScaffoldBase | ScaffoldText))
/**
 * Any JSON value (object, array, string, number, boolean or null).
 */
export type JsonValue = (string | number | boolean | null | JsonValue[] | {
[k: string]: JsonValue
})
export type GrantLevel = ("read-only" | "workspace-write" | "full")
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
 * The durable backend handle that must persist before the worker is acknowledged (section 9.5).
 */
backendHandle?: string
/**
 * Why the op was left blocked (required when resolution is blocked).
 */
reason?: string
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
