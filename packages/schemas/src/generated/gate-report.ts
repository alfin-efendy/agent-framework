// AUTO-GENERATED from packages/schemas/schemas/gate-report.schema.json
// by src/generate-types.ts. Do not edit by hand.
// Run `bun run generate` to regenerate; `bun run check:types` fails on drift.

/**
 * Validates gate-report.json (sections 15.4, 16): a phase-discriminated union. The Phase-0 shape (five checks G-A..G-E) is preserved unchanged, and a Phase-1 shape is added requiring exactly GATE-1..GATE-3 (each built from kinded legs: only a real leg may be unsupported, and only with provisioning-vocabulary prerequisites), the driver inventory (the eight delivery/probe outcomes, each linked to its route probe reports), the emitter/validator inventory with per-item implementation/offline-validation/live-provisioning status, revision-bound Windows and Linux GATE-1 fixture evidence, the aggregate unsupported exit, and the independent cross-model verification record (closed model-family vocabulary; the reviewer family equals the family resolved from its observed identity and is outside the producer family set). The gate runner additionally enforces revision/digest freshness, the resolver-observed reviewer identity and the verdict; loosening the schema generically is not permitted.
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
/**
 * The independent cross-model verification record; which shape applies is fixed by the report phase (the Phase-0 record is unchanged).
 */
independentVerification: (IndependentVerification | Phase1Verification)
} & (Phase0 | Phase1))
/**
 * The Phase-1 independent cross-model verification record: a reviewer of a known family, verified by the family of its observed identity, outside every producer family (spec 1.1, 15.4; plan 1.1 item 3).
 */
export type Phase1Verification = {
/**
 * The reviewer's declared model family (closed vocabulary; an unknown family is not representable).
 */
reviewerModelFamily: ("anthropic" | "openai" | "google" | "xai" | "meta" | "mistral" | "deepseek" | "moonshot" | "alibaba" | "zhipu" | "minimax")
/**
 * The model id the reviewer's transport itself reported for the review (never a declared label).
 */
observedReviewerIdentity: string
/**
 * The family the trusted resolver assigned to observedReviewerIdentity; must equal reviewerModelFamily.
 */
observedReviewerFamily: ("anthropic" | "openai" | "google" | "xai" | "meta" | "mistral" | "deepseek" | "moonshot" | "alibaba" | "zhipu" | "minimax")
producerIdentity: string
/**
 * Every model family that contributed to the phase range (from the commit trailers); the reviewer family must be outside this set.
 *
 * @minItems 1
 */
producerFamilies: [ModelFamily, ...(ModelFamily)[]]
verdict: ("pass" | "fail")
/**
 * The revision the review is bound to; the gate runner rejects a mismatch (stale).
 */
boundRevision: string
/**
 * The candidate evidence digest the review is bound to; the gate runner rejects a mismatch (stale).
 */
boundEvidenceDigest: string
/**
 * The digest of the trusted review receipt (minted by the runtime that carried the reviewing turn, verified at finalize by the injected review verifier) this record was derived from.
 */
receiptDigest: string
}
/**
 * The closed canonical model-family vocabulary; an unresolvable family is not representable.
 */
export type ModelFamily = ("anthropic" | "openai" | "google" | "xai" | "meta" | "mistral" | "deepseek" | "moonshot" | "alibaba" | "zhipu" | "minimax")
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
provisioning: ProvisioningSnapshot
/**
 * The digest of the table-owned route inventory (route names, order, primary, subject base fields); finalize compares it with the trusted route enumerator at the revision.
 */
routeInventoryDigest: string
/**
 * The evidence digest of the bundled inventory conformance artifact, including its revision and the verified tally or run error.
 */
inventoryConformanceDigest: string
/**
 * The digest over the report minus evidenceDigest and independentVerification; recomputed by the semantic check.
 */
evidenceDigest?: string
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
/**
 * The closed provisioning vocabulary (plan section 2.2); an unsupported reason outside it is a failure.
 */
export type ProvisioningItem = ("os.windows-host" | "os.worker-accounts" | "os.worker-sids" | "os.worker-credential-refs" | "os.process-creation-right" | "os.egress-rule-group" | "os.run-registry-protected" | "os.issuance-store-protected" | "os.denial-audit" | "harness.claude.installed" | "harness.claude.version-pinned" | "harness.claude.model-pinned" | "harness.claude.auth" | "harness.codex.installed" | "harness.codex.version-pinned" | "harness.codex.model-pinned" | "harness.codex.auth" | "harness.agy.installed" | "harness.agy.version-pinned" | "harness.agy.model-pinned" | "harness.agy.auth" | "harness.opencode.installed" | "harness.opencode.version-pinned" | "harness.opencode.model-pinned" | "harness.opencode.auth" | "harness.pi.installed" | "harness.pi.version-pinned" | "harness.pi.model-pinned" | "harness.pi.auth" | "harness.hermes.installed" | "harness.hermes.version-pinned" | "harness.hermes.model-pinned" | "harness.hermes.auth" | "harness.copilot.installed" | "harness.copilot.version-pinned" | "harness.copilot.model-pinned" | "harness.copilot.auth" | "harness.cursor.installed" | "harness.cursor.version-pinned" | "harness.cursor.model-pinned" | "harness.cursor.auth" | "route.pi-acp.peer" | "route.acp-generic.claude-agent-acp.peer" | "route.acp-generic.codex-acp.peer" | "route.acp-generic.agy-acp.peer" | "route.acp-generic.copilot-acp.peer" | "route.acp-generic.cursor-agent-acp.peer" | "route.opencode-free-model.reachable" | "operator.live-spend-consent" | "operator.harness-provisioning" | "selection.distinct-model-families" | "probe.harness-turn")
export type HarnessId = ("claude" | "codex" | "agy" | "opencode" | "pi" | "hermes" | "copilot" | "cursor")
export type Phase1Gate = ({
id: ("GATE-1" | "GATE-2" | "GATE-3")
/**
 * The aggregate of the gate's legs (fail > unsupported > pass); the semantic check recomputes it.
 */
outcome: ("pass" | "fail" | "unsupported")
evidenceLevel: ("local-verified" | "remote-verified")
/**
 * The named external prerequisite; required when outcome is unsupported (exit 3).
 */
reason?: string
/**
 * The gate's legs. Every required leg of the gate occurs exactly once with its required kind; leg names are unique within the gate.
 *
 * @minItems 1
 */
legs: [Phase1Leg, ...(Phase1Leg)[]]
} & {
id: ("GATE-1" | "GATE-2" | "GATE-3")
/**
 * The aggregate of the gate's legs (fail > unsupported > pass); the semantic check recomputes it.
 */
outcome: ("pass" | "fail" | "unsupported")
evidenceLevel: ("local-verified" | "remote-verified")
/**
 * The named external prerequisite; required when outcome is unsupported (exit 3).
 */
reason?: string
/**
 * The gate's legs. Every required leg of the gate occurs exactly once with its required kind; leg names are unique within the gate.
 *
 * @minItems 1
 */
legs: [Phase1Leg, ...(Phase1Leg)[]]
} & {
id: ("GATE-1" | "GATE-2" | "GATE-3")
/**
 * The aggregate of the gate's legs (fail > unsupported > pass); the semantic check recomputes it.
 */
outcome: ("pass" | "fail" | "unsupported")
evidenceLevel: ("local-verified" | "remote-verified")
/**
 * The named external prerequisite; required when outcome is unsupported (exit 3).
 */
reason?: string
/**
 * The gate's legs. Every required leg of the gate occurs exactly once with its required kind; leg names are unique within the gate.
 *
 * @minItems 1
 */
legs: [Phase1Leg, ...(Phase1Leg)[]]
})
export type Phase1Leg = ({
/**
 * A short, stable leg name, unique within its gate.
 */
name: string
/**
 * real: the spec's mechanism on the designated runner; rehearsal: an offline stand-in that never satisfies a real leg; deliverable: code exists and works offline; self-test: the evaluator rejects a known-bad input.
 */
kind: ("real" | "rehearsal" | "deliverable" | "self-test")
outcome: ("pass" | "fail" | "unsupported")
/**
 * A one-line human reason for a fail or unsupported outcome.
 */
reason?: string
/**
 * The missing provisioning items, in canonical vocabulary order; each must be applicable to the leg, detected missing and undeclared.
 *
 * @minItems 1
 */
prerequisites?: [ProvisioningItem, ...(ProvisioningItem)[]]
/**
 * Typed, verifiable evidence references; required for every passing required real GATE-3 leg (REQUIRED_LEG_EVIDENCE).
 *
 * @minItems 1
 */
evidence?: [LegEvidence, ...(LegEvidence)[]]
} & {
/**
 * A short, stable leg name, unique within its gate.
 */
name: string
/**
 * real: the spec's mechanism on the designated runner; rehearsal: an offline stand-in that never satisfies a real leg; deliverable: code exists and works offline; self-test: the evaluator rejects a known-bad input.
 */
kind: ("real" | "rehearsal" | "deliverable" | "self-test")
outcome: ("pass" | "fail" | "unsupported")
/**
 * A one-line human reason for a fail or unsupported outcome.
 */
reason?: string
/**
 * The missing provisioning items, in canonical vocabulary order; each must be applicable to the leg, detected missing and undeclared.
 *
 * @minItems 1
 */
prerequisites?: [ProvisioningItem, ...(ProvisioningItem)[]]
/**
 * Typed, verifiable evidence references; required for every passing required real GATE-3 leg (REQUIRED_LEG_EVIDENCE).
 *
 * @minItems 1
 */
evidence?: [LegEvidence, ...(LegEvidence)[]]
})
export type LegEvidence = ({
kind: "probe-route"
driver: ("claude-cli" | "codex-exec" | "agy-cli" | "opencode" | "pi-rpc" | "hermes" | "copilot" | "acp-generic")
route: string
probeId: string
digest: Sha256Digest
} | {
kind: "confinement"
driver: ("claude-cli" | "codex-exec" | "agy-cli" | "opencode" | "pi-rpc" | "hermes" | "copilot" | "acp-generic")
route: string
probeId: string
digest: Sha256Digest
/**
 * The two distinct worker principals of the production bootstrap.
 *
 * @minItems 2
 * @maxItems 2
 */
principals: [string, string]
bootstrapDigest: Sha256Digest
} | {
kind: "artifact"
mechanism: ("detached-client-cli" | "detached-client-mcp" | "detached-client-library" | "narrowed-grant-receiver" | "narrowed-grant-os-denial" | "writers-two-harnesses" | "git-admin-denied" | "cross-run-denials" | "negative-writers" | "interrupt-race-resumers" | "exact-two-commit-merge" | "cross-model-live" | "same-family-rejected-live")
path: string
digest: Sha256Digest
source: "production"
})
export type Sha256Digest = string
export type DriverRoute = ({
/**
 * The trusted requirements from the shipped route table; with the runner items and the pin-key harness items they define the route's required items, from which its missing items are derived.
 */
requires: {
/**
 * The route spends the operator's paid quota (it needs operator.live-spend-consent).
 */
paid: boolean
/**
 * The route-level items the route needs.
 */
routeItems: ("route.pi-acp.peer" | "route.acp-generic.claude-agent-acp.peer" | "route.acp-generic.codex-acp.peer" | "route.acp-generic.agy-acp.peer" | "route.acp-generic.copilot-acp.peer" | "route.acp-generic.cursor-agent-acp.peer" | "route.opencode-free-model.reachable")[]
}
/**
 * The route name from the driver's shipped route table.
 */
route: string
subject: Subject
probeId: string
/**
 * The linked probe report's revision; equals the report revision.
 */
revision: string
/**
 * The linked probe report's evidenceDigest.
 */
digest: string
/**
 * The linked probe report's outcome.
 */
outcome: ("exercised" | "unavailable" | "failed")
/**
 * The missing provisioning items, in canonical order; required for an unavailable route, absent for an exercised one.
 *
 * @minItems 1
 */
prerequisites?: [ProvisioningItem, ...(ProvisioningItem)[]]
} & {
/**
 * The trusted requirements from the shipped route table; with the runner items and the pin-key harness items they define the route's required items, from which its missing items are derived.
 */
requires: {
/**
 * The route spends the operator's paid quota (it needs operator.live-spend-consent).
 */
paid: boolean
/**
 * The route-level items the route needs.
 */
routeItems: ("route.pi-acp.peer" | "route.acp-generic.claude-agent-acp.peer" | "route.acp-generic.codex-acp.peer" | "route.acp-generic.agy-acp.peer" | "route.acp-generic.copilot-acp.peer" | "route.acp-generic.cursor-agent-acp.peer" | "route.opencode-free-model.reachable")[]
}
/**
 * The route name from the driver's shipped route table.
 */
route: string
subject: Subject
probeId: string
/**
 * The linked probe report's revision; equals the report revision.
 */
revision: string
/**
 * The linked probe report's evidenceDigest.
 */
digest: string
/**
 * The linked probe report's outcome.
 */
outcome: ("exercised" | "unavailable" | "failed")
/**
 * The missing provisioning items, in canonical order; required for an unavailable route, absent for an exercised one.
 *
 * @minItems 1
 */
prerequisites?: [ProvisioningItem, ...(ProvisioningItem)[]]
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
/**
 * The operator declaration and the independent detection snapshot the outcomes were derived from; bound by the evidence digest and re-derived by the semantic check and at finalize.
 */
export interface ProvisioningSnapshot {
/**
 * The operator declaration (runner/provisioning.json): declared items and declared harnesses (each implying its four harness items).
 */
declaration: {
items: ProvisioningItem[]
harnesses: HarnessId[]
harnessTurnCap?: number
}
/**
 * The independent detection, one entry per item, canonical order; covers every runner item, every pin item, live-spend consent and every declared item.
 *
 * @minItems 1
 */
detection: [{
id: ProvisioningItem
present: boolean
}, ...({
id: ProvisioningItem
present: boolean
})[]]
}
export interface DriverOutcome {
/**
 * The driver's shipping launch path is delivered (a deliverable, independent of the live probe); equals the outcome of its GATE-2 launch-path deliverable leg.
 */
delivered: boolean
probe: {
/**
 * Derived from the routes: failed if any route failed, else observed if any route was exercised, else the primary route's prerequisite state.
 */
state: ("observed" | "unsupported" | "auth-required" | "untested" | "failed")
/**
 * The exact missing prerequisite; required when the probe state is not observed.
 */
reason?: string
}
/**
 * One entry per primary and named-fallback route of the shipped route table, in table order (the first entry is the primary route), each linked to its probe report.
 *
 * @minItems 1
 */
routes: [DriverRoute, ...(DriverRoute)[]]
}
/**
 * The linked probe report's subject (its driver equals the inventory key).
 */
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
export interface InventoryItem {
name: ("portable" | "opencode" | "hermes" | "hermes-loader" | "hermes-validator" | "hermes-install-scanner" | "antigravity" | "antigravity-loader" | "antigravity-validator" | "pi" | "pi-loader" | "pi-validator" | "codex-native-hook" | "codex-native" | "codex-portable-install" | "cursor-portable-install" | "cursor-generic-acp" | "copilot-cli-portable-install" | "gemini" | "kimi" | "skills")
implemented: boolean
offlineValidated: boolean
liveProvisioning: ("provisioned" | "unprovisioned" | "deferred" | "not-applicable")
decision?: CodexDecisionRef
}
/**
 * codex-native only: the pinned-version portable-route decision; a not-applicable codex-native requires a portable-accepted decision for this revision and the pinned Codex version.
 */
export interface CodexDecisionRef {
/**
 * The decision artifact's decisionDigest.
 */
digest: string
/**
 * The resultDigest of the conformance result the decision rests on (bundled and verified at finalize).
 */
conformanceDigest: string
revision: string
/**
 * The pinned Codex version the decision was established against.
 */
codexVersion: string
decision: ("portable-accepted" | "portable-rejected")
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
