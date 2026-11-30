// AUTO-GENERATED from packages/schemas/schemas/gate-report.schema.json
// by src/generate-types.ts. Do not edit by hand.
// Run `bun run generate` to regenerate; `bun run check:types` fails on drift.

/**
 * Validates gate-report.json (sections 15.4, 16): a phase-discriminated union. The Phase-0 shape (five checks G-A..G-E) is preserved unchanged, and a Phase-1 shape is added requiring exactly GATE-1..GATE-3, the driver inventory (the eight delivery/probe outcomes), the emitter/validator inventory with per-item implementation/offline-validation/live-provisioning status, revision-bound Windows and Linux GATE-1 fixture evidence, the aggregate unsupported exit, and the independent cross-model verification record. The gate runner additionally enforces revision/digest freshness, reviewer independence and the verdict; loosening the schema generically is not permitted.
 */
export type GateReport = ({
/**
 * The commit that passed the gates.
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
independentVerification: IndependentVerification
} & (Phase0 | Phase1))
export type Phase0Check = ({
id: ("G-A" | "G-B" | "G-C" | "G-D" | "G-E")
outcome: ("pass" | "fail" | "unsupported")
evidenceLevel: ("local-verified" | "remote-verified")
/**
 * Why the check is unsupported; required when outcome is unsupported.
 */
reason?: string
} & {
id: ("G-A" | "G-B" | "G-C" | "G-D" | "G-E")
outcome: ("pass" | "fail" | "unsupported")
evidenceLevel: ("local-verified" | "remote-verified")
/**
 * Why the check is unsupported; required when outcome is unsupported.
 */
reason?: string
} & {
id: ("G-A" | "G-B" | "G-C" | "G-D" | "G-E")
outcome: ("pass" | "fail" | "unsupported")
evidenceLevel: ("local-verified" | "remote-verified")
/**
 * Why the check is unsupported; required when outcome is unsupported.
 */
reason?: string
} & {
id: ("G-A" | "G-B" | "G-C" | "G-D" | "G-E")
outcome: ("pass" | "fail" | "unsupported")
evidenceLevel: ("local-verified" | "remote-verified")
/**
 * Why the check is unsupported; required when outcome is unsupported.
 */
reason?: string
} & {
id: ("G-A" | "G-B" | "G-C" | "G-D" | "G-E")
outcome: ("pass" | "fail" | "unsupported")
evidenceLevel: ("local-verified" | "remote-verified")
/**
 * Why the check is unsupported; required when outcome is unsupported.
 */
reason?: string
})
/**
 * The Phase-1 report shape.
 */
export type Phase1 = {
/**
 * The Phase-1 discriminator.
 */
phase: "phase-1"
/**
 * Exactly one result per gate GATE-1..GATE-3 (section 15).
 *
 * @minItems 3
 * @maxItems 3
 */
gates: [Phase1Gate, Phase1Gate, Phase1Gate]
/**
 * The driver inventory: the eight delivery/probe outcomes, each separating the shipped launch path (a deliverable) from the live probe outcome (section 16.3).
 */
drivers: {
"claude-cli": DriverOutcome
"codex-exec": DriverOutcome
"agy-cli": DriverOutcome
opencode: DriverOutcome
"pi-rpc": DriverOutcome
hermes: DriverOutcome
copilot: DriverOutcome
"acp-generic": DriverOutcome
}
/**
 * The emitter/validator inventory carried forward from Phase-0, with per-item implementation/offline-validation/live-provisioning status (section 16.3).
 *
 * @minItems 21
 * @maxItems 21
 */
inventory: [InventoryItem, InventoryItem, InventoryItem, InventoryItem, InventoryItem, InventoryItem, InventoryItem, InventoryItem, InventoryItem, InventoryItem, InventoryItem, InventoryItem, InventoryItem, InventoryItem, InventoryItem, InventoryItem, InventoryItem, InventoryItem, InventoryItem, InventoryItem, InventoryItem]
/**
 * Revision-bound GATE-1 fixture evidence for both platforms; the gate runner rejects a report whose two revisions differ (section 15).
 */
gate1Evidence: {
windows: FixtureEvidence
linux: FixtureEvidence
}
/**
 * Whether the aggregate exit is unsupported (exit 3) for an honestly withheld leg with a named prerequisite (section 15).
 */
aggregateUnsupported: boolean
}
export type Phase1Gate = ({
id: ("GATE-1" | "GATE-2" | "GATE-3")
outcome: ("pass" | "fail" | "unsupported")
evidenceLevel: ("local-verified" | "remote-verified")
/**
 * The named external prerequisite; required when outcome is unsupported (exit 3).
 */
reason?: string
} & {
id: ("GATE-1" | "GATE-2" | "GATE-3")
outcome: ("pass" | "fail" | "unsupported")
evidenceLevel: ("local-verified" | "remote-verified")
/**
 * The named external prerequisite; required when outcome is unsupported (exit 3).
 */
reason?: string
} & {
id: ("GATE-1" | "GATE-2" | "GATE-3")
outcome: ("pass" | "fail" | "unsupported")
evidenceLevel: ("local-verified" | "remote-verified")
/**
 * The named external prerequisite; required when outcome is unsupported (exit 3).
 */
reason?: string
})

export interface IndependentVerification {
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
/**
 * The preserved Phase-0 report shape.
 */
export interface Phase0 {
/**
 * Optional explicit discriminator for the Phase-0 shape; absent in Phase-0 reports.
 */
phase?: "phase-0"
/**
 * Delivered and deferred emitters/validators, checked against the sign-off inventory.
 */
emitters: {
/**
 * Delivered emitters/validators; must enumerate the delivered set (portable, opencode).
 */
delivered: string[]
/**
 * Deferred emitters; must enumerate the deferred set so closure drops nothing silently.
 */
deferred: string[]
}
/**
 * Exactly one result per gate G-A..G-E in a Phase-0 report.
 *
 * @minItems 5
 * @maxItems 5
 */
checks: [Phase0Check, Phase0Check, Phase0Check, Phase0Check, Phase0Check]
}
export interface DriverOutcome {
/**
 * The driver's shipping launch path is delivered (a deliverable, independent of the live probe).
 */
delivered: boolean
probe: {
state: ("observed" | "unsupported" | "auth-required" | "untested")
/**
 * The exact missing prerequisite; required when the probe state is not observed.
 */
reason?: string
}
}
export interface InventoryItem {
name: ("portable" | "opencode" | "hermes" | "hermes-loader" | "hermes-validator" | "hermes-install-scanner" | "antigravity" | "antigravity-loader" | "antigravity-validator" | "pi" | "pi-loader" | "pi-validator" | "codex-native-hook" | "codex-native" | "codex-portable-install" | "cursor-portable-install" | "cursor-generic-acp" | "copilot-cli-portable-install" | "gemini" | "kimi" | "skills")
implemented: boolean
offlineValidated: boolean
liveProvisioning: ("provisioned" | "unprovisioned" | "deferred" | "not-applicable")
}
export interface FixtureEvidence {
revision: string
evidenceDigest: string
/**
 * The number of fixture results (exactly one per id).
 */
resultCount: number
allPassed: boolean
artifact: {
revision: string
platform: ("windows" | "linux")
results: {
id: string
outcome: ("pass" | "fail" | "skipped")
selfTest: {
acceptedGood: boolean
rejectedBad: boolean
}
}[]
}
}
