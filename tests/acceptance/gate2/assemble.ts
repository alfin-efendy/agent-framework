// GATE-2 probe-report assembly, mechanical record derivation and registry assembly
// (plan phase-1-wave-6-7 sections 2.4, 4 W6-PROBE deliverables 4 and 5, and 5; spec
// sections 12.1-12.3).
//
//   - `unavailableReport`: a route with missing prerequisites names them EXACTLY
//     (canonical order) with the exact reason `formatPrerequisiteReason`;
//   - `failedReport`: a failed control (or a declared item found missing, or evidence
//     the engine could not verify) keeps its `failedControl` receipt and its reason;
//   - `assembleExercised`: the exercised report from the injected exercisers' output, its
//     launch binding from the verified production attempt, and its evidence digest;
//   - `deriveCapabilityRecord`: THE record derivation (rule 2.4). States, values,
//     witnesses and the report link are COPIED from the report; it is the only place in
//     the engine that names the observed state;
//   - `assembleRegistry`: the harness-tools registry rows are exactly the tools of the
//     exercised reports, each with the report's subject and provenance.

import { evidenceDigest } from "@afw/schemas";
import type {
  CapabilityRecord,
  HarnessToolsRegistry,
  Phase1DriverId,
  Phase1Pins,
  ProbeLaunchBinding,
  ProbeReceipt,
  ProbeReport,
  ProbeSubject,
  ProvisioningItemId,
  RouteEntry,
} from "@afw/schemas";
import {
  formatPrerequisiteReason,
  inspectedTools,
  pinKeyOf,
  prerequisiteStateOf,
  routeSubject,
  PROBE_DIMENSIONS,
  type DimensionExercise,
  type ProbeDimension,
  type RecoveryMappingExercise,
  type ToolInspection,
} from "../lib/phase1.ts";

type Exercised = Extract<ProbeReport, { outcome: "exercised" }>;
type Unavailable = Extract<ProbeReport, { outcome: "unavailable" }>;
type Failed = Extract<ProbeReport, { outcome: "failed" }>;

/** The subject placeholder for an unfilled pin slot (an unavailable route only; never exercised). */
export const UNPINNED = "unpinned";
/** The engine's own authority for receipts it makes before a production attempt exists. */
export const GATE2_ENGINE_IDENTITY = "afw-gate2-engine";

/** The probe id of a route: unique per driver route. */
export function probeIdOf(driver: Phase1DriverId, route: string): string {
  return `gate-2/${driver}/${route}`;
}

/**
 * The concrete probe subject of a route (plan section 5): the table-owned fields from
 * the shipped row, the model from the harness model pin, the version from the harness
 * pin, the host OS from the runner and the policy from the probe policy label. An
 * unfilled pin is the placeholder `unpinned` (the route is then unavailable on its
 * `*-pinned` item and never exercised).
 */
export function gate2Subject(driver: Phase1DriverId, entry: RouteEntry, pins: Phase1Pins, hostOS: string, policy: string): ProbeSubject {
  const key = pinKeyOf(driver, entry.route);
  if (!key) throw new Error(`driver ${driver} route ${entry.route} has no pin slot`);
  return routeSubject(entry, {
    model: pins.models[key] ?? UNPINNED,
    harnessVersion: pins.harnesses[key] ?? UNPINNED,
    hostOS,
    policy,
  });
}

function withDigest<T extends object>(payload: T): T & { evidenceDigest: string } {
  return { ...payload, evidenceDigest: evidenceDigest(payload) };
}

/** The unavailable report of a route with missing prerequisites (exact, canonical, with the exact reason). */
export function unavailableReport(probeId: string, revision: string, subject: ProbeSubject, missing: readonly ProvisioningItemId[]): Unavailable {
  if (missing.length === 0) throw new Error("an unavailable report must name its missing prerequisites");
  return withDigest({
    probeId, revision, subject, outcome: "unavailable" as const,
    prerequisite: { state: prerequisiteStateOf(missing), reason: formatPrerequisiteReason(missing) },
  });
}

/** The failed report of a route: the failed control's receipt and a one-line reason. */
export function failedReport(probeId: string, revision: string, subject: ProbeSubject, failedControl: ProbeReceipt, reason: string): Failed {
  if (failedControl.outcome !== "fail") throw new Error("a failed report's control receipt must record the failure");
  return withDigest({
    probeId, revision, subject, outcome: "failed" as const, failedControl, reason: reason.trim() || "a control failed",
  });
}

/** The authority, configuration and challenge a receipt the engine makes is bound to. */
export interface ReceiptBinding {
  readonly workerIdentity: string;
  readonly grantDigest: string;
  readonly configurationDigest: string;
  readonly challenge: string;
}

/** The engine's binding before a production attempt exists (derived from the request; no worker authority). */
export function engineBinding(input: { readonly probeId: string; readonly revision: string; readonly subject: ProbeSubject;
  readonly challenge: string; readonly controls: readonly string[] }): ReceiptBinding {
  return {
    workerIdentity: GATE2_ENGINE_IDENTITY,
    grantDigest: evidenceDigest({ authority: GATE2_ENGINE_IDENTITY, grant: "detection-only" }),
    configurationDigest: evidenceDigest({ format: "afw-gate2-request/1", probeId: input.probeId, revision: input.revision,
      subject: input.subject, controls: [...input.controls].sort() }),
    challenge: input.challenge,
  };
}

/** A failing receipt the engine makes itself (an engine-observed failure, bound to the route's challenge). */
export function engineFailure(binding: ReceiptBinding, id: string, action: string, target: string): ProbeReceipt {
  return {
    id, action, workerIdentity: binding.workerIdentity, grantDigest: binding.grantDigest, target, outcome: "fail",
    configurationDigest: binding.configurationDigest, challenge: binding.challenge,
  };
}

/** What the exercisers of one route yielded. */
export interface RouteExercise {
  readonly dimensions: readonly DimensionExercise[];
  readonly recovery: RecoveryMappingExercise;
  readonly tools: ToolInspection;
}

/** The outcome of assembling an exercised report: the report, or the failure that replaces it. */
export type ExercisedAssembly =
  | { readonly ok: true; readonly report: Exercised }
  | { readonly ok: false; readonly failedControl?: ProbeReceipt; readonly reason: string };

function single<T>(values: readonly (T | undefined)[], name: string): { value?: T; error?: string } {
  const present = values.filter((v): v is T => v !== undefined);
  if (present.length === 0) return {};
  const first = evidenceDigest(present[0]);
  if (present.some((v) => evidenceDigest(v) !== first)) return { error: `the exercisers supplied conflicting ${name}` };
  return { value: present[0]! };
}

/**
 * Assemble the exercised report of one route from its exercisers' output. FAILS
 * (never laundered) on: a dimension missing or supplied twice, a dimension entry under
 * another key, a repeated receipt id, any failed control (the report becomes `failed`
 * with that receipt), conflicting trial evidence, or no inspected tool.
 */
/**
 * The dimensions GATE-2 instruments on EVERY route: all fifteen probe-report dimensions
 * (plan W6-DIM: one trusted exerciser per dimension; the execution boundary is derived from
 * the launcher-owned facts, every other dimension needs its trusted instrument).
 */
export const GATE2_INSTRUMENTED_DIMENSIONS: readonly ProbeDimension[] = PROBE_DIMENSIONS;

/** The probe-report states of a dimension that carries no observation (schema `$defs.unobserved`). */
const UNOBSERVED_STATES: ReadonlySet<string> = new Set(["untested", "auth-required", "unsupported"]);

/**
 * Why a route's dimensions do not make it exercised (undefined when every instrumented
 * dimension carries an observation from the composed instrument set). An exercised route
 * needs an observation — the claimed or the weaker value — for every instrumented
 * dimension; anything else fails closed and names the exact dimension ids:
 * - `untested`: the composed instrument set produced no observation for it, which is a
 *   MISSING IMPLEMENTATION (spec section 14: a failure, never `unsupported`);
 * - `auth-required` / `unsupported`: the dimension needs a runner prerequisite, named.
 */
export function unobservedDimensionsError(dimensions: Partial<Exercised["dimensions"]> | undefined): string | undefined {
  const missingImplementation: string[] = [];
  const missingPrerequisite: string[] = [];
  for (const dimension of GATE2_INSTRUMENTED_DIMENSIONS) {
    const entry = dimensions?.[dimension] as { readonly state?: string; readonly failureOutcome?: string; readonly prerequisite?: string;
      readonly witness?: unknown; readonly controls?: unknown } | undefined;
    // An observation is recognised by its shape (no unobserved state, a witness and its
    // controls); rule 2.4 keeps the observed state's name inside the record derivation.
    if (entry?.state !== undefined && !UNOBSERVED_STATES.has(entry.state) && typeof entry.witness === "string" && entry.witness.trim() !== "" &&
        Array.isArray(entry.controls) && entry.controls.length > 0) continue;
    if (entry?.state === "auth-required" || entry?.state === "unsupported") {
      missingPrerequisite.push(`${dimension} (${entry.state}: ${entry.prerequisite ?? "no prerequisite named"})`);
    } else {
      missingImplementation.push(`${dimension} (${entry?.failureOutcome ?? "no dimension entry"})`);
    }
  }
  const ids = [...missingImplementation, ...missingPrerequisite].map((detail) => detail.slice(0, detail.indexOf(" (")));
  if (ids.length === 0) return undefined;
  return [
    `the route is not exercised: ${ids.length} instrumented dimension(s) have no observation from the composed instrument set: ${ids.join(", ")}`,
    ...(missingImplementation.length > 0 ? [`missing implementation (no trusted instrument observation): ${missingImplementation.join("; ")}`] : []),
    ...(missingPrerequisite.length > 0 ? [`missing runner prerequisite: ${missingPrerequisite.join("; ")}`] : []),
  ].join(" — ");
}

export function assembleExercised(input: {
  readonly probeId: string;
  readonly revision: string;
  readonly subject: ProbeSubject;
  readonly launch: ProbeLaunchBinding;
  readonly exercise: RouteExercise;
}): ExercisedAssembly {
  const { exercise } = input;
  const byDimension = new Map<ProbeDimension, DimensionExercise>();
  for (const item of exercise.dimensions) {
    if (!(PROBE_DIMENSIONS as readonly string[]).includes(item.dimension)) {
      return { ok: false, reason: `an exerciser reported the unknown dimension ${String(item.dimension)}` };
    }
    if (byDimension.has(item.dimension)) return { ok: false, reason: `the dimension ${item.dimension} was exercised twice` };
    byDimension.set(item.dimension, item);
  }
  const missing = PROBE_DIMENSIONS.filter((d) => !byDimension.has(d));
  if (missing.length > 0) return { ok: false, reason: `no exerciser result for the dimension(s) ${missing.join(", ")}` };
  const receipts: ProbeReceipt[] = [
    ...PROBE_DIMENSIONS.flatMap((d) => byDimension.get(d)!.receipts),
    ...exercise.recovery.receipts,
    ...exercise.tools.receipts,
  ];
  const ids = new Set<string>();
  for (const receipt of receipts) {
    if (ids.has(receipt.id)) return { ok: false, reason: `the receipt id ${receipt.id} was issued twice` };
    ids.add(receipt.id);
  }
  const failedControl = receipts.find((r) => r.outcome === "fail");
  if (failedControl) return { ok: false, failedControl, reason: `the control ${failedControl.action} failed` };
  const items = PROBE_DIMENSIONS.map((d) => byDimension.get(d)!);
  const bootstrap = single(items.map((i) => i.bootstrap), "bootstrap observations");
  const callCapTrial = single(items.map((i) => i.callCapTrial), "call-cap trials");
  const injectionWorkers = single(items.map((i) => i.injectionWorkers), "injection workers");
  const accountingTrials = single(items.map((i) => i.accountingTrials), "accounting trials");
  const conflict = [bootstrap, callCapTrial, injectionWorkers, accountingTrials].find((s) => s.error);
  if (conflict?.error) return { ok: false, reason: conflict.error };
  // THE inspection guard: a reason-bearing empty inspection is NOT exercisable (never an exercised tool list).
  let tools: Exercised["tools"];
  try {
    tools = inspectedTools(exercise.tools);
  } catch (error) {
    return { ok: false, reason: `the route is not exercisable: ${(error as Error).message}` };
  }
  // An observation counts for THIS route only: every receipt a dimension carries binds the
  // session's challenge and configuration digest (an observation made for another route,
  // or replayed from one, is refused here with its dimension named).
  for (const item of items) {
    if (item.receipts.some((r) => r.challenge !== input.launch.attemptChallenge || r.configurationDigest !== input.launch.configurationDigest)) {
      return { ok: false, reason: `the ${item.dimension} observation is not bound to this route's launch (an observation for another route)` };
    }
  }
  const dimensions = Object.fromEntries(PROBE_DIMENSIONS.map((d) => [d, byDimension.get(d)!.entry])) as unknown as Exercised["dimensions"];
  const unobserved = unobservedDimensionsError(dimensions);
  if (unobserved) return { ok: false, reason: unobserved };
  const report = withDigest({
    probeId: input.probeId,
    revision: input.revision,
    subject: input.subject,
    outcome: "exercised" as const,
    dimensions,
    recoveryMapping: exercise.recovery.recoveryMapping,
    tools,
    receipts,
    launch: input.launch,
    ...(bootstrap.value !== undefined ? { bootstrap: bootstrap.value } : {}),
    ...(callCapTrial.value !== undefined ? { callCapTrial: callCapTrial.value } : {}),
    ...(injectionWorkers.value !== undefined ? { injectionWorkers: injectionWorkers.value } : {}),
    ...(accountingTrials.value !== undefined ? { accountingTrials: accountingTrials.value } : {}),
  }) as Exercised;
  return { ok: true, report };
}

// ---- THE record derivation (rule 2.4) ------------------------------------------------

/**
 * The provisional values a record carries for a dimension that was NOT observed. The
 * schema requires a value for every core field; these are the weakest values and never
 * a claim (the dimension's state is not observed, so no consumer may rely on them).
 */
const PROVISIONAL = Object.freeze({
  structuredOutput: "repair",
  effortLevels: [] as string[],
  usageAccounting: "estimated",
  cancellation: "best-effort",
  sessionResume: false,
  mcpInjectionScope: "shared-config",
  enforcement: { write: "none" },
  credentialSource: "unknown",
  billingPrincipal: "unknown",
});

/** The record fields whose value is a dimension value (optional booleans are omitted unless observed). */
const VALUE_DIMENSIONS = [
  "structuredOutput", "effortLevels", "usageAccounting", "cancellation", "sessionResume", "mcpInjectionScope",
  "enforcement", "credentialSource", "billingPrincipal",
] as const;
const OPTIONAL_DIMENSIONS = ["interaction", "hostChat", "hostTurnFeed", "hardCallCap"] as const;

/**
 * Derive the capability record of a probe report MECHANICALLY (plan rule 2.4): the
 * subject fields, every dimension's state, the value and witness of every observed
 * dimension, and the report link (`probeReportRef`: id, digest, revision) are copied.
 * An unavailable report's states are its prerequisite state. A failed report has no
 * record. Nothing is authored separately.
 */
export function deriveCapabilityRecord(report: ProbeReport): CapabilityRecord | undefined {
  if (report.outcome === "failed") return undefined;
  const { subject } = report;
  const base = {
    driver: subject.driver, adapterVersion: subject.adapterVersion, model: subject.model, hostOS: subject.hostOS,
    policy: subject.policy, harness: subject.harness, mode: subject.mode, harnessVersion: subject.harnessVersion,
    probeReportRef: { probeId: report.probeId, digest: report.evidenceDigest, revision: report.revision },
  };
  if (report.outcome === "unavailable") {
    const state = report.prerequisite.state;
    return {
      ...base,
      ...structuredClone(PROVISIONAL),
      executionBoundary: { state },
      states: Object.fromEntries(PROBE_DIMENSIONS.map((d) => [d, state])) as unknown as CapabilityRecord["states"],
    } as CapabilityRecord;
  }
  const record: Record<string, unknown> = { ...base, ...structuredClone(PROVISIONAL) };
  const states: Record<string, string> = {};
  const witnesses: Record<string, { witness: string; failureOutcome: string }> = {};
  for (const dimension of PROBE_DIMENSIONS) {
    const entry = report.dimensions[dimension];
    states[dimension] = entry.state;
    if (entry.state !== "observed") continue;
    witnesses[dimension] = { witness: entry.witness, failureOutcome: entry.failureOutcome };
    if (dimension === "model") record.model = structuredClone(entry.value);
    else if (dimension === "executionBoundary") record.executionBoundary = structuredClone(entry.value);
    else if ((VALUE_DIMENSIONS as readonly string[]).includes(dimension) || (OPTIONAL_DIMENSIONS as readonly string[]).includes(dimension)) {
      record[dimension] = structuredClone(entry.value);
    }
  }
  const boundary = report.dimensions.executionBoundary;
  if (boundary.state !== "observed") record.executionBoundary = { state: boundary.state };
  record.states = states;
  if (Object.keys(witnesses).length > 0) record.witnesses = witnesses;
  return record as unknown as CapabilityRecord;
}

// ---- The harness-tools registry (spec 12.3) ---------------------------------------------

/**
 * The registry rows: exactly the tools of the EXERCISED reports, each with its report's
 * subject and provenance (probe id, revision, digest). Unavailable and failed reports
 * contribute zero rows (an absent host has zero rows; a failed probe is never evidence).
 */
export function assembleRegistry(reports: readonly ProbeReport[]): HarnessToolsRegistry {
  const rows: HarnessToolsRegistry["rows"] = [];
  for (const report of reports) {
    if (report.outcome !== "exercised") continue;
    const provenance = { probe: report.probeId, revision: report.revision, digest: report.evidenceDigest };
    for (const tool of report.tools) rows.push({ ...structuredClone(tool), subject: structuredClone(report.subject), provenance });
  }
  return { rows };
}
