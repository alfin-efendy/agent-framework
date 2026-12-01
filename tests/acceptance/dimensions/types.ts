// Shared shapes of the GATE-2 dimension exercisers (plan phase-1-wave-6-7 section 4
// W6-DIM and section 5; spec section 12.2).
//
// Every type here is derived from the probe-report schema types (`@afw/schemas`) and
// the Phase-1 acceptance contract (`../lib/phase1.ts`), so an exerciser can never
// produce a dimension entry, receipt or trial the report schema does not admit.

import type { ProbeReceipt, ProbeReport } from "@afw/schemas";
import type { DimensionExercise, ProbeDimension, ProbeSession } from "../lib/phase1.ts";

export type { DimensionExercise, ProbeDimension, ProbeSession };

/** The exercised probe-report branch. */
export type ExercisedReport = Extract<ProbeReport, { outcome: "exercised" }>;
/** The dimension entries of an exercised report. */
export type Dimensions = ExercisedReport["dimensions"];
/** One dimension's entry: observed (with controls) or unobserved. */
export type EntryOf<D extends ProbeDimension> = Dimensions[D];
/** The observed branch of one dimension's entry. */
export type ObservedOf<D extends ProbeDimension> = Extract<EntryOf<D>, { state: "observed" }>;
/** The value an observed entry of the dimension carries. */
export type ValueOf<D extends ProbeDimension> = ObservedOf<D>["value"];
/** The unobserved entry shape (shared by every dimension). */
export type Unobserved = Exclude<EntryOf<"model">, { state: "observed" }>;
/** The recovery mapping of an exercised report. */
export type RecoveryMapping = ExercisedReport["recoveryMapping"];
/** One probed tool row of an exercised report. */
export type ProbedTool = ExercisedReport["tools"][number];
/** The production bootstrap of an exercised report. */
export type Bootstrap = NonNullable<ExercisedReport["bootstrap"]>;
/** The observed execution boundary value. */
export type ObservedBoundary = ValueOf<"executionBoundary">;
/** The per-permission enforcement value. */
export type EnforcementValue = ValueOf<"enforcement">;
/** A permission key of the enforcement value. */
export type Permission = keyof EnforcementValue & string;
/** The enforcement layer a permission was observed under. */
export type EnforcementLayer = NonNullable<EnforcementValue[Permission]>;
/** The two-worker injection trial. */
export type InjectionWorkers = NonNullable<ExercisedReport["injectionWorkers"]>;
/** The accounting trials of an exact usage claim. */
export type AccountingTrials = NonNullable<ExercisedReport["accountingTrials"]>;
/** The hard-call-cap trial. */
export type CallCapTrial = NonNullable<ExercisedReport["callCapTrial"]>;
/** One probe receipt. */
export type Receipt = ProbeReceipt;
/** The lookup trial a recovery-mapping receipt carries. */
export type LookupTrial = NonNullable<ProbeReceipt["lookupTrial"]>;

/** The authority a receipt is recorded under. */
export interface Actor {
  readonly workerIdentity: string;
  readonly grantDigest: string;
}

/** The five permission keys the enforcement value admits (grant schema order). */
export const PERMISSIONS = ["delegation", "filesystem", "network", "tool", "write"] as const satisfies readonly Permission[];
