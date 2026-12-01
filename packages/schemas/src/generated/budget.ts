// AUTO-GENERATED from packages/schemas/schemas/budget.schema.json
// by src/generate-types.ts. Do not edit by hand.
// Run `bun run generate` to regenerate; `bun run check:types` fails on drift.

/**
 * Validates the budget ledger state and its ordered observations (sections 6.2-6.4). The admission unit is output tokens; cost, context occupancy and provider token categories are tracked separately. The ledger is one of two contracts: Workflow-compatible (a shared turn identity spanning the host loop, siblings and children) or standalone (the runtime owns the ledger for the run tree only).
 */
export type Budget = {
/**
 * The budget contract fixed before the first dispatch (section 6.2).
 */
mode: ("workflow-compatible" | "standalone")
/**
 * Admission is in output tokens (section 6.2).
 */
admissionUnit: "output-tokens"
/**
 * The output-token target, or null for no target (then remaining() is unbounded).
 */
total: (number | null)
/**
 * Accounted output tokens spent so far.
 */
spent: number
/**
 * Still-unspent reserved output tokens, subtracted from the balance for admission (section 6.4).
 */
reserved: number
/**
 * The stable shared turn identity; required in Workflow-compatible mode, where one atomic admission authority spans the host loop, siblings and children (section 6.2).
 */
turnIdentity?: string
/**
 * Per-source usage accounting, deduplicated by source (section 6.2). Each source carries its last authenticated counter so a duplicate reading charges zero.
 */
sources?: Source[]
/**
 * Ordered budget observations (section 6.4): script-visible reads, pre-dispatch admission refusals, the cached-to-live transition, reservations, releases, debits and telemetry faults, all ordered against settlements and sibling usage so replay reproduces the branch with zero double charges.
 */
observations: Observation[]
/**
 * Sources still missing an authenticated reconciliation.
 */
outstandingSources: string[]
}
export type Observation = (ReadObservation | AdmissionRefused | CachedToLive | Reservation | Release | Debit | TelemetryFault | TelemetryRecovered)
export type ReadObservation = ({
kind: "read"
order: Order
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
} & ReadObservation1)
/**
 * Position in the ordered observation sequence visible to the script (section 6.4).
 */
export type Order = number
export type ReadObservation1 = ({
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
})
export type AdmissionRefused = {
kind: "admission-refused"
order: Order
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

export interface Source {
sourceId: string
/**
 * The last authenticated cumulative counter for this source; readings at or below it charge zero (section 6.4).
 */
lastCounter: number
runId?: string
opId?: string
}
/**
 * The transition from cached to live accounting; replay applies the live ledger only to new work after it (section 6.4).
 */
export interface CachedToLive {
kind: "cached-to-live"
order: Order
generation?: string
}
export interface Reservation {
kind: "reservation"
order: Order
treeId: string
runId: string
opId: string
route?: string
amount: (number | null)
}
export interface Release {
kind: "release"
order: Order
treeId: string
runId: string
opId: string
amount: number
}
export interface Debit {
kind: "debit"
order: Order
source: string
counter: number
amount: number
evidenceRef: string
runId?: string
opId?: string
}
export interface TelemetryFault {
kind: "telemetry-fault"
order: Order
source: string
faultId: string
}
export interface TelemetryRecovered {
kind: "telemetry-recovered"
order: Order
source: string
counter: number
amount: number
evidenceRef: string
runId?: string
opId?: string
faultId: string
}
