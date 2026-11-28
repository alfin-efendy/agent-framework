// AUTO-GENERATED from packages/schemas/schemas/gate-report.schema.json
// by src/generate-types.ts. Do not edit by hand.
// Run `bun run generate` to regenerate; `bun run check:types` fails on drift.

export type Check = ({
id: ("G-A" | "G-B" | "G-C" | "G-D" | "G-E")
outcome: ("pass" | "fail" | "unsupported")
evidenceLevel: ("local-verified" | "remote-verified")
/**
 * Why the check is unsupported; required when outcome is unsupported (section 15.6).
 */
reason?: string
} & {
id: ("G-A" | "G-B" | "G-C" | "G-D" | "G-E")
outcome: ("pass" | "fail" | "unsupported")
evidenceLevel: ("local-verified" | "remote-verified")
/**
 * Why the check is unsupported; required when outcome is unsupported (section 15.6).
 */
reason?: string
} & {
id: ("G-A" | "G-B" | "G-C" | "G-D" | "G-E")
outcome: ("pass" | "fail" | "unsupported")
evidenceLevel: ("local-verified" | "remote-verified")
/**
 * Why the check is unsupported; required when outcome is unsupported (section 15.6).
 */
reason?: string
} & {
id: ("G-A" | "G-B" | "G-C" | "G-D" | "G-E")
outcome: ("pass" | "fail" | "unsupported")
evidenceLevel: ("local-verified" | "remote-verified")
/**
 * Why the check is unsupported; required when outcome is unsupported (section 15.6).
 */
reason?: string
} & {
id: ("G-A" | "G-B" | "G-C" | "G-D" | "G-E")
outcome: ("pass" | "fail" | "unsupported")
evidenceLevel: ("local-verified" | "remote-verified")
/**
 * Why the check is unsupported; required when outcome is unsupported (section 15.6).
 */
reason?: string
})

/**
 * Validates gate-report.json (section 16): the exit-gate report with the independent cross-model verification record. The gate runner additionally enforces revision/digest freshness, reviewer independence and the verdict (section 16).
 */
export interface GateReport {
/**
 * The commit that passed the five gates.
 */
revision: string
/**
 * Digest over the gate evidence.
 */
evidenceDigest: string
host: string
/**
 * The external AFW_WORK_ROOT used, as a non-machine-specific placeholder; the gate runner substitutes the real path at runtime (AGENTS.md: no committed machine path).
 */
workRoot: string
/**
 * The pinned versions and model ids used (from scripts/pins.json).
 */
pins: {

}
/**
 * Delivered and deferred emitters/validators (section 17.1), checked against the sign-off inventory.
 */
emitters: {
/**
 * Delivered emitters/validators; must enumerate the section 17.1 delivered set (portable, opencode).
 */
delivered: string[]
/**
 * Deferred emitters; must enumerate the section 17.1 deferred set (hermes, antigravity, pi, gemini, kimi, the conditional native codex emitter and the flat skills inventory) so closure drops nothing silently.
 */
deferred: string[]
}
/**
 * Exactly one result per gate G-A..G-E in a full report.
 * 
 * @minItems 5
 * @maxItems 5
 */
checks: [Check, Check, Check, Check, Check]
independentVerification: {
/**
 * Reviewer model family; the gate runner rejects a review of the producer's own family.
 */
reviewerModelFamily: string
observedReviewerIdentity: string
producerIdentity: string
verdict: ("pass" | "fail")
/**
 * The revision the review is bound to; the gate runner rejects a mismatch (stale).
 */
boundRevision: string
/**
 * The evidence digest the review is bound to; the gate runner rejects a mismatch (stale).
 */
boundEvidenceDigest: string
}
}
