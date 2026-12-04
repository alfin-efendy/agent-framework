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

import { canonicalJson, evidenceDigest, harnessTurnSpentAttemptsError, weakerObservationReceiptMatchesDimension } from "@afw/schemas";
import type {
  CapabilityRecord,
  HarnessStageEvidence,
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
  canonicalPrerequisites,
  formatPrerequisiteReason,
  inspectedTools,
  isProvisioningItemId,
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

/**
 * The outcome of assembling an exercised report: the report; the PREREQUISITE-ONLY stop
 * (every stop is a valid prerequisite stop: the route is withheld on exactly those
 * canonical ids, never failed); or the failure that replaces it (any failed control or
 * missing implementation, with any prerequisite stops still listed in its reason).
 */
export type ExercisedAssembly =
  | { readonly ok: true; readonly report: Exercised }
  | { readonly ok: false; readonly prerequisites: readonly ProvisioningItemId[]; readonly reason: string; readonly failedControl?: never }
  | { readonly ok: false; readonly failedControl?: ProbeReceipt; readonly reason: string; readonly prerequisites?: never };

/** A dimension's prerequisite stop (`auth-required` / `unsupported`): its canonical ids, or why it is no valid stop. */
export interface PrerequisiteStop {
  readonly dimension: ProbeDimension;
  readonly ids: readonly ProvisioningItemId[];
  /** Set when the entry is not a valid prerequisite stop (no id, an id outside the vocabulary, a state the ids do not yield). */
  readonly invalid?: string;
}

/** The prerequisite stops among a route's dimensions, each validated against the provisioning vocabulary. */
export function prerequisiteStopsOf(dimensions: Partial<Exercised["dimensions"]> | undefined): PrerequisiteStop[] {
  const stops: PrerequisiteStop[] = [];
  for (const dimension of GATE2_INSTRUMENTED_DIMENSIONS) {
    const entry = dimensions?.[dimension] as { readonly state?: string; readonly prerequisite?: unknown } | undefined;
    if (entry?.state !== "auth-required" && entry?.state !== "unsupported") continue;
    const named = typeof entry.prerequisite === "string" ? entry.prerequisite.split(",").map((id) => id.trim()).filter(Boolean) : [];
    const unknown = named.filter((id) => !isProvisioningItemId(id));
    const ids = named.filter(isProvisioningItemId);
    const invalid = named.length === 0 ? "names no prerequisite id"
      : unknown.length > 0 ? `names the unknown prerequisite id(s) ${unknown.join(", ")} (not in the provisioning vocabulary)`
        : entry.state !== prerequisiteStateOf(ids) ? `records the state ${entry.state}, which its prerequisite ids do not yield` : undefined;
    stops.push({ dimension, ids: canonicalPrerequisites(ids), ...(invalid ? { invalid } : {}) });
  }
  return stops;
}

/** The listing a failure reason keeps for the route's valid prerequisite stops ("" when there are none). */
function prerequisiteNoteOf(stops: readonly PrerequisiteStop[]): string {
  const valid = stops.filter((stop) => stop.invalid === undefined);
  return valid.length === 0 ? ""
    : ` — missing runner prerequisite: ${valid.map((stop) => `${stop.dimension} (${stop.ids.join(", ")})`).join("; ")}`;
}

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

/** What a dimension entry is checked against: the route's own receipts and its launch binding. */
export interface RouteBinding {
  readonly receipts: ReadonlyMap<string, ProbeReceipt>;
  readonly launch: { readonly attemptChallenge: string; readonly configurationDigest: string };
}

/** The route binding of a report (or of the receipts and launch an assembly holds). */
export function routeBindingOf(receipts: readonly ProbeReceipt[], launch: RouteBinding["launch"]): RouteBinding {
  return { receipts: new Map(receipts.map((receipt) => [receipt.id, receipt])), launch };
}

/**
 * Why an `untested` entry's `observedBy` is NOT this route's honest weaker observation
 * (undefined when it is). The HONEST WEAKER OBSERVATION (plan section 5: requested-only
 * effort or model, free text, an unknown category, an absent channel) is recognised by its
 * STRUCTURE only: `observedBy` names the instrument and references at least one control,
 * each a receipt THIS route carries, not failed, bound to this route's launch (its attempt
 * challenge and configuration digest) and belonging to THIS dimension by the contract's own
 * predicate (`weakerObservationReceiptMatchesDimension`: the dimension's actions or targets,
 * a trial only as `<dimension>-trial`). A dangling reference, a receipt of another launch and
 * a passing receipt of ANOTHER dimension are refused. (The contract's verifier, which the
 * session and the evaluator also run, adds that no other dimension's observed entry cites the
 * control and that a trial carries the supervisor's authority.) The phrasing is never consulted.
 */
export function weakerObservationError(dimension: ProbeDimension, observedBy: unknown, binding: RouteBinding): string | undefined {
  const value = observedBy as { readonly instrument?: unknown; readonly controls?: unknown } | null;
  if (!value || typeof value !== "object" || typeof value.instrument !== "string" || value.instrument.trim() === "") {
    return "its observedBy names no instrument";
  }
  const controls = value.controls;
  if (!Array.isArray(controls) || controls.length === 0 || controls.some((id) => typeof id !== "string" || id === "") ||
      new Set(controls).size !== controls.length) return "its observedBy references no distinct control";
  for (const id of controls as string[]) {
    const receipt = binding.receipts.get(id);
    if (!receipt) return `its observedBy references the control ${id}, which this route does not carry (dangling)`;
    if (receipt.outcome === "fail") return `its observedBy references the failed control ${id}`;
    if (receipt.challenge !== binding.launch.attemptChallenge || receipt.configurationDigest !== binding.launch.configurationDigest) {
      return `its observedBy control ${id} is bound to another launch`;
    }
    if (!weakerObservationReceiptMatchesDimension(dimension, receipt)) {
      return `its observedBy control ${id} belongs to another dimension (${receipt.action})`;
    }
  }
  return undefined;
}

/**
 * The instrument's failed control that marks a missing implementation (`<dim>-instrument` →
 * `<dim>/missing-implementation`), for a dimension or the recovery mapping.
 */
export function missingImplementationControlOf(dimension: ProbeDimension | "recoveryMapping", receipts: readonly ProbeReceipt[]): ProbeReceipt | undefined {
  return receipts.find((r) => r.outcome === "fail" && r.action === `${dimension}-instrument` && r.target === `${dimension}/missing-implementation`);
}

/**
 * Why a route's dimensions do not make it exercised (undefined when every instrumented
 * dimension carries an observation from the composed instrument set). An exercised route
 * needs an observation for every instrumented dimension: the claimed value (an observed
 * entry with its witness and controls) or the honest weaker observation (an `untested`
 * entry with a valid `observedBy`, see `weakerObservationError`; the weakest honest value).
 * Anything else fails closed and names the exact dimension ids:
 * - a MISSING IMPLEMENTATION: no instrument observation exists at all (an `untested` entry
 *   WITHOUT `observedBy`, a forged witness without controls, no entry), or the instrument's
 *   failed `<dim>/missing-implementation` control (which already fails the route as a failed
 *   control; see `assembleExercised`);
 * - an INVALID WEAKER OBSERVATION: an `observedBy` that is dangling or bound to another launch;
 * - a MISSING PREREQUISITE: `auth-required` / `unsupported` with the prerequisite named,
 *   reported apart.
 */
export function unobservedDimensionsError(dimensions: Partial<Exercised["dimensions"]> | undefined, binding: RouteBinding): string | undefined {
  const { missingImplementation, invalidWeaker, invalidPrerequisite, missingPrerequisite } = dimensionStopsOf(dimensions, binding);
  const ids = [...missingImplementation, ...invalidWeaker, ...invalidPrerequisite, ...missingPrerequisite]
    .map((detail) => detail.slice(0, detail.indexOf(" (")));
  if (ids.length === 0) return undefined;
  return [
    `the route is not exercised: ${ids.length} instrumented dimension(s) have no observation from the composed instrument set: ${ids.join(", ")}`,
    ...(missingImplementation.length > 0 ? [`missing implementation (no trusted instrument observation): ${missingImplementation.join("; ")}`] : []),
    ...(invalidWeaker.length > 0 ? [`invalid weaker observation: ${invalidWeaker.join("; ")}`] : []),
    ...(invalidPrerequisite.length > 0 ? [`invalid prerequisite stop: ${invalidPrerequisite.join("; ")}`] : []),
    ...(missingPrerequisite.length > 0 ? [`missing runner prerequisite: ${missingPrerequisite.join("; ")}`] : []),
  ].join(" — ");
}

/** The dimensions that stop a route, by kind: missing implementations, invalid prerequisite stops and valid prerequisite stops. */
function dimensionStopsOf(dimensions: Partial<Exercised["dimensions"]> | undefined, binding: RouteBinding): {
  readonly missingImplementation: string[]; readonly invalidWeaker: string[]; readonly invalidPrerequisite: string[]; readonly missingPrerequisite: string[];
} {
  const missingImplementation: string[] = [];
  const invalidWeaker: string[] = [];
  const missingPrerequisite: string[] = [];
  const invalidPrerequisite: string[] = [];
  const stops = new Map(prerequisiteStopsOf(dimensions).map((stop) => [stop.dimension, stop]));
  for (const dimension of GATE2_INSTRUMENTED_DIMENSIONS) {
    const entry = dimensions?.[dimension] as { readonly state?: string; readonly failureOutcome?: string; readonly prerequisite?: string;
      readonly witness?: unknown; readonly controls?: unknown; readonly observedBy?: unknown } | undefined;
    // The claimed value is recognised by its shape (no unobserved state, a witness and its
    // controls); rule 2.4 keeps the observed state's name inside the record derivation.
    if (entry?.state !== undefined && !UNOBSERVED_STATES.has(entry.state) && typeof entry.witness === "string" && entry.witness.trim() !== "" &&
        Array.isArray(entry.controls) && entry.controls.length > 0) continue;
    // The honest weaker observation: an `untested` entry WITH a valid `observedBy` (by structure only).
    if (entry?.state === "untested" && entry.observedBy !== undefined) {
      const invalid = weakerObservationError(dimension, entry.observedBy, binding);
      if (invalid === undefined) continue;
      invalidWeaker.push(`${dimension} (${invalid})`);
      continue;
    }
    if (entry?.state === "auth-required" || entry?.state === "unsupported") {
      const stop = stops.get(dimension)!;
      if (stop.invalid) invalidPrerequisite.push(`${dimension} (${stop.invalid})`);
      else missingPrerequisite.push(`${dimension} (${entry.state}: ${stop.ids.join(", ")})`);
    } else {
      missingImplementation.push(`${dimension} (${entry?.failureOutcome ?? "no dimension entry"})`);
    }
  }
  return { missingImplementation, invalidWeaker, invalidPrerequisite, missingPrerequisite };
}

/**
 * What the launcher sealed for one of the attempt's two workers, taken by the session from the
 * worker's establishment (never from an exerciser): its bound harness stage, and whether that
 * establishment ASKED for a harness turn — read from the launcher's own effective descriptor
 * (`harnessTurnRequested`, decision D13), never from GATE-2's intention.
 */
export interface SealedHarnessStage {
  readonly workerIdentity: string;
  readonly stage?: HarnessStageEvidence;
  readonly asked: boolean;
}

/** Whether a sealed stage carries any turn evidence: the stronger stage, a turn summary, an outcome, turn actions or a spent-attempt history. */
const carriesTurnEvidence = (stage: HarnessStageEvidence) =>
  stage.denialPerformer === "harness-worker" || stage.kind === "harness-turn" || stage.turn !== undefined ||
  stage.turnOutcome !== undefined || stage.turnActions !== undefined ||
  stage.turnSpentAttempts !== undefined || stage.turnSpentAttemptsDigest !== undefined;

/** The contract's spent-attempt check on one stage (round 32; undefined for a stage without a history or a digest). */
const spentAttemptsErrorOf = (stage: unknown) => {
  const fields = (typeof stage === "object" && stage !== null ? stage : {}) as
    { readonly turnOutcome?: unknown; readonly turnSpentAttempts?: unknown; readonly turnSpentAttemptsDigest?: unknown };
  return harnessTurnSpentAttemptsError(fields.turnOutcome, fields.turnSpentAttempts, fields.turnSpentAttemptsDigest);
};

/**
 * Why an exercised route's harness stage is not the launcher's sealed one (undefined when it
 * is). Decision D13: GATE-2 asks for the turn once per route per attempt, for the worker whose
 * stage the report uses, so
 *   - exactly one worker of the attempt asked, and the report's execution-boundary worker is it;
 *   - the report carries that worker's stage EXACTLY as sealed, in the bootstrap and in the
 *     boundary value alike;
 *   - the asking worker's stage answers the ask: the stronger stage with its `turn` summary, or
 *     the weaker stage with its `turnOutcome`;
 *   - (contract round 32) the asking worker's spent-attempt history and its digest are carried
 *     together, the digest recomputes, and only an outcome that can follow spent attempts has one
 *     (the contract's `harnessTurnSpentAttemptsError`);
 *   - every worker that did not ask carries the weaker stage with NO turn evidence at all.
 * GATE-2 never derives, re-words or completes a stage or an outcome; whether a stronger stage
 * earns the stronger value is the contract's `checkHarnessStage` against the issuance.
 */
export function sealedHarnessStageError(report: Pick<Exercised, "dimensions" | "bootstrap">,
  sealed: readonly SealedHarnessStage[]): string | undefined {
  // The boundary's claimed value is recognised by its shape (rule 2.4 keeps the observed
  // state's name inside the record derivation): a value naming its worker account.
  const value = (report.dimensions.executionBoundary as { readonly value?: { readonly workerAccount?: unknown; readonly harnessStage?: unknown } }).value;
  const account = value?.workerAccount;
  if (typeof account !== "string") return report.bootstrap?.harnessStage ? "a harness stage is reported without the execution boundary's worker" : undefined;
  const owner = sealed.find((worker) => worker.workerIdentity.toLowerCase() === account.toLowerCase());
  if (!owner) return `the execution boundary's worker ${account} is not one of the attempt's workers`;
  const asking = sealed.filter((worker) => worker.asked).length;
  if (asking !== 1) return `GATE-2 asks for the harness turn for exactly one worker of the attempt, but ${asking} asked`;
  if (!owner.asked) return `the report takes its harness stage from ${account}, a worker that did not ask for the harness turn`;
  if (!owner.stage) return `the launcher sealed no harness stage for the execution boundary's worker ${account}`;
  const carried = [report.bootstrap?.harnessStage, value?.harnessStage];
  // Round 32: on the sealed stage and on each carried copy, the history and its digest travel together and
  // recompute, and only an outcome that can follow spent attempts has one — a report that splits, re-digests or
  // grafts a history is refused by the contract's own sentence before the copies are compared.
  for (const [which, stage] of [["sealed", owner.stage], ["reported", carried[0]], ["reported", carried[1]]] as const) {
    const spent = spentAttemptsErrorOf(stage);
    if (spent) return `the ${which} harness stage of ${account} has no verifiable spent-attempt history: ${spent}`;
  }
  if (carried.some((stage) => stage === undefined || canonicalJson(stage) !== canonicalJson(owner.stage))) {
    return `the reported harness stage is not the one the launcher sealed for ${account}`;
  }
  if (owner.stage.denialPerformer !== "harness-worker" && owner.stage.turnOutcome === undefined) {
    return `GATE-2 asked ${account} for the harness turn, but its sealed stage carries neither a turn summary nor a turn outcome`;
  }
  const unasked = sealed.find((worker) => !worker.asked && worker.stage !== undefined && carriesTurnEvidence(worker.stage));
  if (unasked) return `a harness turn was answered for ${unasked.workerIdentity}, a worker that did not ask (decision D13)`;
  return undefined;
}

export function assembleExercised(input: {
  readonly probeId: string;
  readonly revision: string;
  readonly subject: ProbeSubject;
  readonly launch: ProbeLaunchBinding;
  readonly exercise: RouteExercise;
  /** What the launcher sealed for each of the attempt's workers (see `SealedHarnessStage`). */
  readonly sealed: readonly SealedHarnessStage[];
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
  const dimensions = Object.fromEntries(PROBE_DIMENSIONS.map((d) => [d, byDimension.get(d)!.entry])) as unknown as Exercised["dimensions"];
  // A failure is never downgraded to a prerequisite: it stays the failure, and any valid
  // prerequisite stops are still listed in its reason.
  const note = prerequisiteNoteOf(prerequisiteStopsOf(dimensions));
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
  // EVERY missing implementation (the instrument's failed `<dim>/missing-implementation`
  // control, of each dimension in schema order and then of the recovery mapping) is named, before
  // any other failed control; the first one is the report's failed control and gives the detail.
  const unimplemented: { readonly subject: string; readonly control: ProbeReceipt; readonly detail: string }[] = [];
  for (const dimension of PROBE_DIMENSIONS) {
    const item = byDimension.get(dimension)!;
    const control = missingImplementationControlOf(dimension, item.receipts);
    if (control) unimplemented.push({ subject: dimension, control, detail: (item.entry as { readonly failureOutcome?: string }).failureOutcome ?? "no reason recorded" });
  }
  const recoveryMissing = missingImplementationControlOf("recoveryMapping", exercise.recovery.receipts);
  if (recoveryMissing) unimplemented.push({ subject: "recoveryMapping", control: recoveryMissing, detail: "the recovery mapping's control recoveryMapping-instrument failed" });
  if (unimplemented.length > 0) {
    return { ok: false, failedControl: unimplemented[0]!.control,
      reason: `missing implementation (${unimplemented.map((m) => m.subject).join(", ")}): ${unimplemented[0]!.detail}${note}` };
  }
  const failedControl = receipts.find((r) => r.outcome === "fail");
  if (failedControl) return { ok: false, failedControl, reason: `the control ${failedControl.action} failed${note}` };
  const items = PROBE_DIMENSIONS.map((d) => byDimension.get(d)!);
  const bootstrap = single(items.map((i) => i.bootstrap), "bootstrap observations");
  const callCapTrial = single(items.map((i) => i.callCapTrial), "call-cap trials");
  const injectionWorkers = single(items.map((i) => i.injectionWorkers), "injection workers");
  const accountingTrials = single(items.map((i) => i.accountingTrials), "accounting trials");
  const conflict = [bootstrap, callCapTrial, injectionWorkers, accountingTrials].find((s) => s.error);
  if (conflict?.error) return { ok: false, reason: conflict.error + note };
  // THE inspection guard: a reason-bearing empty inspection is NOT exercisable (never an exercised tool list).
  let tools: Exercised["tools"];
  try {
    tools = inspectedTools(exercise.tools);
  } catch (error) {
    return { ok: false, reason: `the route is not exercisable: ${(error as Error).message}${note}` };
  }
  // An observation counts for THIS route only: every receipt a dimension carries binds the
  // session's challenge and configuration digest (an observation made for another route,
  // or replayed from one, is refused here with its dimension named).
  for (const item of items) {
    if (item.receipts.some((r) => r.challenge !== input.launch.attemptChallenge || r.configurationDigest !== input.launch.configurationDigest)) {
      return { ok: false, reason: `the ${item.dimension} observation is not bound to this route's launch (an observation for another route)${note}` };
    }
  }
  const binding = routeBindingOf(receipts, input.launch);
  const stops = dimensionStopsOf(dimensions, binding);
  const unobserved = unobservedDimensionsError(dimensions, binding);
  if (unobserved && (stops.missingImplementation.length > 0 || stops.invalidWeaker.length > 0 || stops.invalidPrerequisite.length > 0)) {
    return { ok: false, reason: unobserved };
  }
  if (unobserved) {
    // PREREQUISITE-ONLY: the route is withheld on exactly the canonical ids its dimensions name.
    const prerequisites = canonicalPrerequisites(prerequisiteStopsOf(dimensions).flatMap((stop) => stop.ids));
    return { ok: false, prerequisites, reason: `${unobserved}: withheld on ${formatPrerequisiteReason(prerequisites)}` };
  }
  // The harness stage (and with it the route's turn outcome) is the launcher's sealed one.
  const unsealed = sealedHarnessStageError({ dimensions, ...(bootstrap.value !== undefined ? { bootstrap: bootstrap.value } : {}) }, input.sealed);
  if (unsealed) return { ok: false, reason: unsealed + note };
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
