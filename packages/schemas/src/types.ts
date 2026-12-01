// Public re-export of the generated root types. The schemas are the single
// source of truth; these types are generated into src/generated/ by
// src/generate-types.ts and guarded by the drift check. Only the root type of
// each schema is re-exported here, so the (file-scoped) helper types the
// generator emits can never collide across schemas.

export type { PluginManifest } from "./generated/plugin.ts";
export type { PackManifest } from "./generated/pack.ts";
export type { PlaybookManifest } from "./generated/playbook.ts";
export type { StarterManifest } from "./generated/starter.ts";
export type { EvalCase } from "./generated/eval.ts";
export type { Transcript } from "./generated/transcript.ts";
export type { GroupOutcome, JournalRecord } from "./generated/journal.ts";
export type { CapabilityRecord } from "./generated/capability-record.ts";
export type { Catalog } from "./generated/catalog.ts";
export type { HooksManifest } from "./generated/hooks.ts";
export type { McpManifest } from "./generated/mcp.ts";
export type { ProgressCard } from "./generated/progress.ts";
export type { GateReport } from "./generated/gate-report.ts";
export type { ErrorEnvelope } from "./generated/error-envelope.ts";
export type { Outcome } from "./generated/outcome.ts";
export type { Grant } from "./generated/grant.ts";
export type { Budget } from "./generated/budget.ts";
export type { Approval } from "./generated/approval.ts";
export type { ProbeReport } from "./generated/probe-report.ts";
export type { HarnessToolsRegistry } from "./generated/harness-tools-registry.ts";

import type { GateReport } from "./generated/gate-report.ts";
import type { ProbeReport } from "./generated/probe-report.ts";

type AnyReview = GateReport["independentVerification"];
/** The Phase-1 independent cross-model verification record (receipt-bound, closed families). */
export type Phase1ReviewRecord = Extract<AnyReview, { producerFamilies: unknown }>;
/** The preserved Phase-0 verification record; it can never carry the Phase-1 fields. */
export type Phase0ReviewRecord = Exclude<AnyReview, Phase1ReviewRecord> & {
  readonly producerFamilies?: never;
  readonly observedReviewerFamily?: never;
  readonly receiptDigest?: never;
};
/**
 * The Phase-0 report as the shipped Phase-0 runner assembles it (unchanged, so that
 * runner keeps compiling). It still admits either review shape; new code uses
 * `Phase0ReviewedGateReport`.
 */
export type Phase0GateReport = Extract<GateReport, { checks: unknown }>;
/**
 * The Phase-0 report pinned to the Phase-0 review shape at compile time. The generated
 * root type admits either review on either phase (the schema pins it at runtime).
 */
export type Phase0ReviewedGateReport = Omit<Phase0GateReport, "independentVerification"> & {
  independentVerification: Phase0ReviewRecord;
};
/** The Phase-1 report pinned to the Phase-1 review record at compile time. */
export type Phase1GateReport = Omit<Exclude<GateReport, { checks: unknown }>, "independentVerification"> & {
  independentVerification: Phase1ReviewRecord;
};
/** Either phase, each with its own review shape. */
export type PhaseGateReport = Phase0ReviewedGateReport | Phase1GateReport;

// Named views of the Phase-1 report parts, derived from the root type so no
// file-scoped generated helper name is re-exported.
/** One Phase-1 gate result (GATE-1..GATE-3) as the report carries it. */
export type Phase1Gate = Phase1GateReport["gates"][number];
/** One kinded leg of a Phase-1 gate. */
export type Phase1GateLeg = Phase1Gate["legs"][number];
/** One driver-inventory entry (delivery + derived probe state + linked routes). */
export type Phase1DriverOutcome = Phase1GateReport["drivers"]["claude-cli"];
/** One driver route entry linked to its probe report. */
export type Phase1DriverRoute = Phase1DriverOutcome["routes"][number];
/** One emitter/validator inventory item. */
export type Phase1InventoryItem = Phase1GateReport["inventory"][number];
/** One platform's revision-bound GATE-1 fixture evidence (the `run.ts --evidence-out` object). */
export type Phase1FixtureEvidence = Phase1GateReport["gate1Evidence"]["windows"];
/** The concrete route tuple a probe report is keyed by. */
export type ProbeSubject = ProbeReport["subject"];
/** One bound control receipt of an exercised probe report. */
export type ProbeReceipt = Extract<ProbeReport, { outcome: "exercised" }>["receipts"][number];
