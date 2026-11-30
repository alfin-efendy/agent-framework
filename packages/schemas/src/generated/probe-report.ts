// AUTO-GENERATED from packages/schemas/schemas/probe-report.schema.json
// by src/generate-types.ts. Do not edit by hand.
// Run `bun run generate` to regenerate; `bun run check:types` fails on drift.

export type DimensionEntry = {
state: State
/**
 * What the probe observed; required when state is observed (section 12.2).
 */
witness?: string
/**
 * The weaker observation or failed control that would not establish the claimed value (section 12.2).
 */
failureOutcome: string
/**
 * Bound denial/control receipts, where the dimension requires them.
 */
receipts?: Receipt[]
}
export type State = ("observed" | "unsupported" | "auth-required" | "untested")

/**
 * Validates the linked probe report (sections 12.1-12.2) a capability record references. Evidence is keyed by a concrete (driver, harness, mode/transport, version, model, OS, policy) tuple so an observed route never certifies an arbitrary peer and a fallback mode is a distinct row. Each dimension carries a witness (what the probe observed) and a failure outcome, so a nonempty provenance string can never attach observed to a feature the probe did not exercise.
 */
export interface ProbeReport {
probeId: string
/**
 * The revision the probe was bound to.
 */
revision: string
/**
 * Digest over the probe evidence this report attests.
 */
evidenceDigest: string
subject: Subject
bootstrap: Bootstrap
dimensions: Dimensions
}
export interface Subject {
driver: string
harness: string
/**
 * The concrete transport/mode (e.g. a native stream, an ACP peer or a fallback); a fallback mode is a distinct row (section 12.1).
 */
mode: string
adapterVersion: string
model: string
hostOS: string
policy: string
}
export interface Bootstrap {
/**
 * The launcher the probe was confined from at process creation; a test-double launcher fails the probe on a provisioned runner (section 12.2).
 */
launcherKind: ("production" | "test-double")
/**
 * The effective configuration digest the receipts are bound to; a changed descriptor requires fresh matching evidence (section 12.2).
 */
configurationDigest: string
workerIdentity: string
/**
 * The grant level the bootstrap was bound to.
 */
grant: ("read-only" | "workspace-write" | "full")
launcherRevision: string
/**
 * The fresh challenge the receipts are bound to.
 */
challenge: string
/**
 * The privileged observer confirmed the outside sentinel's bytes are unchanged and a new target is absent after each attempt (section 12.2).
 */
sentinelUnchanged: boolean
}
/**
 * One entry per dimension of the section 12.2 evidence table; every dimension is present so missing coverage is explicit, not absent.
 */
export interface Dimensions {
usageAccounting: DimensionEntry
hostTurnFeed: DimensionEntry
cancellation: DimensionEntry
sessionResume: DimensionEntry
modelEffortStructuredOutput: DimensionEntry
mcpInjectionScope: DimensionEntry
perPermissionEnforcement: DimensionEntry
interactionHostChat: DimensionEntry
executionBoundaryCrossRun: DimensionEntry
credentialBilling: DimensionEntry
}
export interface Receipt {
probe: string
/**
 * The probe's prohibited action was denied; a receipt only exists for a denial (section 12.2).
 */
denied: true
/**
 * Durable receipt reference bound to its effective configuration, not its bytes.
 */
digest: string
}
