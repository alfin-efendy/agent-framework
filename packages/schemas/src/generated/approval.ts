// AUTO-GENERATED from packages/schemas/schemas/approval.schema.json
// by src/generate-types.ts. Do not edit by hand.
// Run `bun run generate` to regenerate; `bun run check:types` fails on drift.

/**
 * Validates an approval / needs-input record (section 9.3): either a persisted pending item (the awaited approval gate or the needs-input question, with its operation id, evidence and exact revision) or an authenticated human decision bound to the human, run, pending question/gate, operation and exact revision. Run capabilities and human evidence travel on their private control channels; this record carries only non-secret binding digests, never the capability bytes.
 */
export type Approval = ({
kind: ("pending" | "decision")
} & (Pending | Decision))
/**
 * The pending question (needs-input) or policy gate (approval-gate) the record is bound to.
 */
export type Target = ({
kind: "needs-input"
/**
 * The question a worker submitted through its step-bound callback (section 9.3).
 */
question: string
} | {
kind: "approval-gate"
/**
 * The policy approval gate identity that pauses only its gated work (section 9.3).
 */
gateId: string
})
/**
 * Any JSON value.
 */
export type JsonValue = (string | number | boolean | null | JsonValue[] | {
[k: string]: JsonValue
})
export type Decision = {
kind: "decision"
/**
 * answer resolves a needs-input question; approve/deny resolves an approval gate (a denied gate returns null with approval-denied).
 */
decision: ("answer" | "approve" | "deny")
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
target: Target
/**
 * Any JSON value.
 */
answer?: (string | number | boolean | null | JsonValue[] | {
[k: string]: JsonValue
})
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
target: Target
/**
 * The evidence so far, shown on the card (section 9.2).
 */
evidence: (string | number | boolean | null | JsonValue[] | {
[k: string]: JsonValue
})
}
