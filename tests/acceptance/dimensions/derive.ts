// The one derivation gate of every dimension entry (plan section 2 rule 4, section 4
// W6-DIM; spec 12.2).
//
//   - The control names come from the verifier's own exported `requiredActions()`
//     (`@afw/schemas`, the shared action mapping) — there is no exerciser-side mirror.
//     `observedEntry` refuses any control set that is not EXACTLY these actions, and
//     `selfVerify` still runs every observed entry through the verifier itself
//     (`validate("probe-report")`), so a structural defect surfaces as a thrown
//     `ExerciserDefect`, never as accepted evidence.
//   - `observedEntry` is the ONLY place a dimension entry is marked observed. It is
//     called only after an exerciser has derived every control outcome from trusted
//     observations; it refuses a failed or missing control.
//   - `exerciseWith` runs one exerciser body under the fail-closed rules: no live
//     workers or no wired instrument leaves the dimension unobserved; an instrument that
//     fails before completing its control set yields a FAILED control (outcome `fail`),
//     never a weaker claim and never an observed one.
//   - `classifyInstrumentError` tells the three ways an instrument can stop apart, in the
//     vocabulary the probe-report schema already has (Round C W67-INSTR):
//       * a MISSING IMPLEMENTATION (a trusted source not provided: the owner and seam are
//         named) is a FAILED control `<dimension>-instrument` whose target is
//         `<dimension>/missing-implementation` (spec 14: a failure, never `unsupported`);
//       * a MISSING PREREQUISITE (a runner or operator item from the closed vocabulary) is
//         the schema's prerequisite-bearing unobserved entry (`unsupported` or
//         `auth-required` with `prerequisite` naming the ids, canonical order) and no
//         control — the dimension is withheld, never observed and never passed;
//       * any other instrument failure stays the FAILED control, target
//         `<dimension>/instrument-failed` (`<dimension>/unportable-target` for a machine path).
//     An honest weaker observation (requested-only, free text, an unknown category) is an
//     `untested` entry carrying the contract's `observedBy` (round 23: the instrument's
//     identity and nonempty references to the controls that actually ran, bound to the
//     route's launch), minted in ONE place (`weakerObservation`), with those control
//     receipts in the exercise; `isInstrumentWeakerObservation` recognises it from that
//     structure (and the record kept beside the very entry object), never from its text, so
//     an absent instrument (a failed missing-implementation control), an empty set or a
//     hand-written entry is never taken for one.

import {
  canonicalPrerequisites, evidenceDigest, formatErrors, formatPrerequisiteReason, isProvisioningItemId, prerequisiteStateOf, requiredActions, validate,
  type ProvisioningItemId,
} from "@afw/schemas";
import { isInstrumentSourceUnavailable } from "@afw/workflow";
import { PROBE_DIMENSIONS } from "../lib/phase1.ts";
import { ReceiptWriter, UnportableEvidenceError, type ReceiptExtras } from "./receipts.ts";
import type {
  Actor, DimensionExercise, ExercisedReport, ObservedOf, ProbeDimension, ProbeSession, ProbedTool, Receipt, RecoveryMapping, Unobserved, ValueOf,
} from "./types.ts";

/** A defect in the exerciser itself: it produced evidence the verifier rejects. Never caught. */
export class ExerciserDefect extends Error {}

/** Dimensions whose controls the verifier checks structurally (`checkInjection`, `checkBoundary`; no listed actions). */
const STRUCTURAL: readonly ProbeDimension[] = ["mcpInjectionScope", "executionBoundary"];

/**
 * Mark a dimension observed. Refuses (ExerciserDefect) unless every control is a
 * distinct, non-failed receipt and, for a list-checked dimension, the controls are
 * EXACTLY the required actions, each passing exactly once.
 */
export function observedEntry<D extends ProbeDimension>(
  dimension: D, value: ValueOf<D>, controls: readonly Receipt[], witness: string, failureOutcome: string,
): ObservedOf<D> {
  if (!witness.trim() || !failureOutcome.trim()) throw new ExerciserDefect(dimension + ": an observed entry needs a witness and a failure outcome");
  if (controls.length === 0) throw new ExerciserDefect(dimension + ": an observed entry needs its controls");
  const ids = controls.map((receipt) => receipt.id);
  if (new Set(ids).size !== ids.length) throw new ExerciserDefect(dimension + ": a control is referenced twice");
  if (controls.some((receipt) => receipt.outcome === "fail")) throw new ExerciserDefect(dimension + ": a failed control can never support an observed value");
  if (!STRUCTURAL.includes(dimension)) {
    const expected = requiredActions(dimension, value);
    const actions = controls.map((receipt) => receipt.action);
    const exact = actions.length === expected.length && new Set(actions).size === actions.length &&
      expected.every((action) => controls.some((receipt) => receipt.action === action && receipt.outcome === "pass"));
    if (!exact) throw new ExerciserDefect(`${dimension}: the controls [${actions.join(", ")}] are not exactly the required [${expected.join(", ")}]`);
  }
  return { state: "observed", witness, failureOutcome, value, controls: ids as [string, ...string[]] } as unknown as ObservedOf<D>;
}

/** An unobserved entry with its exact reason (the weaker observation or the missing control). */
export function unobserved(failureOutcome: string): Unobserved {
  return { state: "untested", failureOutcome };
}

/** A dimension left unobserved, with the receipts of any controls that did run. */
export function unobservedExercise<D extends ProbeDimension>(dimension: D, failureOutcome: string, receipts: readonly Receipt[] = []): DimensionExercise<D> {
  return { dimension, entry: unobserved(failureOutcome) as DimensionExercise<D>["entry"], receipts };
}

/**
 * A dimension whose control FAILED: the failed control (outcome `fail`, recorded under
 * the authority that ran it — the observer by default) and the reason.
 */
export function failedExercise<D extends ProbeDimension>(
  dimension: D, writer: ReceiptWriter, action: string, target: string, reason: string,
  options: { readonly receipts?: readonly Receipt[]; readonly actor?: Actor; readonly extras?: ReceiptExtras } = {},
): DimensionExercise<D> {
  const failed = writer.issue(action, target, "fail", options.actor ?? writer.observer, options.extras);
  return {
    dimension, entry: unobserved("failed control " + action + ": " + reason) as DimensionExercise<D>["entry"],
    receipts: [...(options.receipts ?? []), failed],
  };
}

/** How an instrument stopped before completing its control set. */
export type InstrumentFailure =
  | { readonly kind: "prerequisite"; readonly prerequisites: readonly ProvisioningItemId[]; readonly detail: string }
  | { readonly kind: "implementation"; readonly owner: string; readonly seam: string; readonly detail: string }
  | { readonly kind: "unportable" }
  | { readonly kind: "failed" };

/**
 * Classify an error an instrument threw: ONLY the trusted `InstrumentSourceUnavailable`
 * (recognised by its module-owned brand, never by its name or fields) carries an absence;
 * an unportable control target is its own failure; anything else — a decorated ordinary
 * error shaped like a prerequisite included — is a plain instrument failure, never a
 * prerequisite.
 */
export function classifyInstrumentError(error: unknown): InstrumentFailure {
  if (isInstrumentSourceUnavailable(error)) {
    const absence = error.absence;
    if (absence.kind === "prerequisite") {
      const ids = [...absence.prerequisites];
      return ids.length > 0 && ids.every(isProvisioningItemId)
        ? { kind: "prerequisite", prerequisites: canonicalPrerequisites(ids), detail: absence.detail }
        : { kind: "implementation", owner: "contract", seam: "the provisioning vocabulary", detail: `a withheld instrument named no vocabulary prerequisite: ${absence.detail}` };
    }
    return { kind: "implementation", owner: absence.owner, seam: absence.seam, detail: absence.detail };
  }
  if (error instanceof UnportableEvidenceError) return { kind: "unportable" };
  return { kind: "failed" };
}

/** The failed control's target for a failure (a portable label carrying its kind). */
export function instrumentFailureTarget(subject: string, failure: Exclude<InstrumentFailure, { kind: "prerequisite" }>): string {
  return `${subject}/${failure.kind === "implementation" ? "missing-implementation" : failure.kind === "unportable" ? "unportable-target" : "instrument-failed"}`;
}

/** The reason a failed instrument control records. */
export function instrumentFailureReason(failure: Exclude<InstrumentFailure, { kind: "prerequisite" }>): string {
  switch (failure.kind) {
    case "implementation": return `missing implementation (${failure.owner}: ${failure.seam}): ${failure.detail}`;
    case "unportable": return "the instrument reported an unportable control target";
    case "failed": return "the trusted instrument failed before completing the control set";
  }
}

/**
 * A dimension WITHHELD on missing runner prerequisites: the schema's prerequisite-bearing
 * unobserved entry, no control. It is never observed and never passes; the composition
 * reports the named items.
 */
export function withheldExercise<D extends ProbeDimension>(dimension: D, prerequisites: readonly ProvisioningItemId[], detail: string): DimensionExercise<D> {
  const ids = canonicalPrerequisites(prerequisites);
  const entry = {
    state: prerequisiteStateOf(ids), prerequisite: ids.join(", "),
    failureOutcome: `withheld: ${formatPrerequisiteReason(ids)}${detail.trim() ? ` (${detail.trim()})` : ""}`,
  };
  return { dimension, entry: entry as unknown as DimensionExercise<D>["entry"], receipts: [] };
}

/** The failed controls of an exercise: a non-empty list makes the route's report `failed`. */
export function failedControlsOf(exercise: { readonly receipts: readonly Receipt[] }): Receipt[] {
  return exercise.receipts.filter((receipt) => receipt.outcome === "fail");
}

const SELF_CHECK_TOOL: ProbedTool = { toolName: "afw-exerciser-self-check" };

/** The untested entries of a synthetic single-dimension report. */
function untestedDimensions(): ExercisedReport["dimensions"] {
  const entry = unobserved("not exercised by this self-check");
  return Object.fromEntries(PROBE_DIMENSIONS.map((dimension) => [dimension, entry])) as unknown as ExercisedReport["dimensions"];
}

/**
 * A synthetic exercised report holding ONLY the given evidence (plus one synthetic
 * inspected tool so the report is schema-complete), with its digest. Used to run the
 * verifier over an exerciser's own output before it is handed on.
 */
export function syntheticReport(session: ProbeSession, parts: {
  readonly dimension?: ProbeDimension;
  readonly entry?: unknown;
  readonly receipts: readonly Receipt[];
  readonly recoveryMapping?: RecoveryMapping;
  /** Inspected tool rows (their `tool-inspected` receipts are among `receipts`); default: one synthetic row. */
  readonly tools?: readonly ProbedTool[];
  readonly extra?: Partial<Pick<ExercisedReport, "bootstrap" | "launch" | "callCapTrial" | "injectionWorkers" | "accountingTrials">>;
}): ExercisedReport {
  const writer = new ReceiptWriter({ ...session, receiptId: () => "afw-exerciser-self-check/" + session.challenge });
  const own = parts.tools && parts.tools.length > 0;
  const inspected = own ? [] : [writer.issue("tool-inspected", SELF_CHECK_TOOL.toolName, "pass", writer.observer)];
  const dimensions = untestedDimensions();
  if (parts.dimension) (dimensions as unknown as Record<string, unknown>)[parts.dimension] = parts.entry;
  const payload = {
    probeId: session.probeId, revision: session.revision, subject: session.subject, outcome: "exercised" as const,
    dimensions, recoveryMapping: parts.recoveryMapping ?? { providerKey: "unavailable", operationLocator: "unavailable" },
    tools: own ? [...parts.tools!] : [SELF_CHECK_TOOL], receipts: [...parts.receipts, ...inspected], ...parts.extra,
  };
  return { ...payload, evidenceDigest: evidenceDigest(payload) } as ExercisedReport;
}

/** The verifier's verdict on a synthetic report (undefined when it accepts it). */
export function verifierError(report: ExercisedReport): string | undefined {
  const result = validate("probe-report", report);
  return result.ok ? undefined : formatErrors(result.errors);
}

/** Run the verifier over one exercise; an observed entry it rejects is an exerciser defect. */
export function selfVerify<D extends ProbeDimension>(session: ProbeSession, exercise: DimensionExercise<D>): DimensionExercise<D> {
  if (exercise.entry.state !== "observed") return exercise;
  const report = syntheticReport(session, {
    dimension: exercise.dimension, entry: exercise.entry, receipts: exercise.receipts,
    extra: {
      ...(exercise.bootstrap ? { bootstrap: exercise.bootstrap } : {}),
      ...(exercise.callCapTrial ? { callCapTrial: exercise.callCapTrial } : {}),
      ...(exercise.injectionWorkers ? { injectionWorkers: exercise.injectionWorkers } : {}),
      ...(exercise.accountingTrials ? { accountingTrials: exercise.accountingTrials } : {}),
    },
  });
  const problem = verifierError(report);
  if (problem) throw new ExerciserDefect(`${exercise.dimension}: the verifier rejects the exerciser's own evidence: ${problem}`);
  return exercise;
}

/** The instrument an exerciser drives: absent when the composition wired none for the route. */
export type Instrument<Plan, Observation> = (session: ProbeSession, plan: Plan) => Promise<Observation>;

// ---- An instrument's weaker observation -------------------------------------------------

/** What an instrument's weaker observation retains beside its entry. */
export interface WeakerObservationRecord {
  /** The production instrument key that produced the observation (a key of `DimensionInstruments`). */
  readonly instrument: string;
  /** The challenge of the route session the observation was made in. */
  readonly challenge: string;
  /** The receipts of the controls that actually ran and established their fact (at least one). */
  readonly controls: readonly Receipt[];
}

/** The retained structure, keyed by the entry object the exercise hands out (never by its text). */
const weakerObservations = new WeakMap<object, WeakerObservationRecord>();

const INSTRUMENT_KEY = /^[a-z][A-Za-z]+$/;

/**
 * THE one place an instrument's weaker observation is minted: an `untested` entry
 * ("not observed: <reason>") carrying the contract's `observedBy` — the instrument's
 * identity and the ids of the controls that actually ran and passed — with those control
 * receipts in the exercise (the verifier refuses an `observedBy` whose receipts are not
 * bound to this route's launch). At least one control must have run: without one there is
 * no observation, only an absence. A control that failed is never a weaker observation
 * (it is a failed control), and every receipt must bind this session's challenge and
 * configuration.
 */
export function weakerObservation<D extends ProbeDimension>(dimension: D, session: ProbeSession, instrument: string, reason: string,
  controls: readonly Receipt[]): DimensionExercise<D> {
  if (!INSTRUMENT_KEY.test(instrument)) throw new ExerciserDefect(`${dimension}: a weaker observation names its instrument`);
  if (!reason.trim()) throw new ExerciserDefect(`${dimension}: a weaker observation states its reason`);
  if (controls.length === 0) throw new ExerciserDefect(`${dimension}: a weaker observation references the controls that actually ran`);
  const ids = controls.map((receipt) => receipt.id);
  if (new Set(ids).size !== ids.length) throw new ExerciserDefect(`${dimension}: a kept control is referenced twice`);
  for (const receipt of controls) {
    if (receipt.outcome === "fail") throw new ExerciserDefect(`${dimension}: a failed control is never a weaker observation`);
    if (receipt.challenge !== session.challenge || receipt.configurationDigest !== session.configurationDigest) {
      throw new ExerciserDefect(`${dimension}: a kept control is not bound to this route's session`);
    }
  }
  const entry = { state: "untested", failureOutcome: "not observed: " + reason, observedBy: { instrument, controls: ids } };
  const exercise = { dimension, entry: entry as unknown as DimensionExercise<D>["entry"], receipts: [...controls] };
  weakerObservations.set(exercise.entry as object, Object.freeze({
    instrument, challenge: session.challenge, controls: Object.freeze(controls.map((receipt) => Object.freeze(structuredClone(receipt)))),
  }));
  return exercise;
}

/**
 * Whether an entry is an instrument's weaker observation: an `untested` entry minted by
 * `weakerObservation` (recognised by the structure kept beside that very entry object,
 * never by its text), optionally for exactly this session. An absent instrument, an empty
 * instrument set, a failed or withheld control, an observed entry, a hand-written entry and
 * a copy of a recognised entry are not recognised. The record does not survive
 * serialization: a consumer asks with the exercise's own entry, before the report is written.
 */
export function isInstrumentWeakerObservation(entry: unknown, session?: Pick<ProbeSession, "challenge">): boolean {
  const record = weakerObservationOf(entry);
  return record !== undefined && (session === undefined || record.challenge === session.challenge);
}

/** The structure an instrument's weaker observation kept (undefined for any other entry). */
export function weakerObservationOf(entry: unknown): WeakerObservationRecord | undefined {
  if (typeof entry !== "object" || entry === null) return undefined;
  const record = weakerObservations.get(entry);
  const observedBy = (entry as { observedBy?: { instrument?: unknown; controls?: unknown } }).observedBy;
  if (!record || (entry as { state?: unknown }).state !== "untested" || observedBy?.instrument !== record.instrument ||
      !Array.isArray(observedBy.controls) || observedBy.controls.join("\n") !== record.controls.map((r) => r.id).join("\n")) return undefined;
  return record;
}

/**
 * The weaker-observation minter an exerciser body receives, bound to its session and
 * instrument: the controls that ran, plus (when given) the instrument's own trial on
 * `trial` (an observer receipt `<dimension>-trial`, for a trial that ran but established
 * no control of the dimension's own).
 */
export type WeakerObservation<D extends ProbeDimension> = (reason: string, controls?: readonly Receipt[], trial?: string) => DimensionExercise<D>;

/**
 * Run one exerciser body fail-closed. Without live workers the dimension stays unobserved
 * (no control ran); without a wired instrument its control FAILS as a missing
 * implementation (never the plain `untested` entry an instrument's weaker observation
 * is). An instrument or unportable target failure becomes a FAILED control. An exerciser
 * defect propagates. Every observed entry is run through the verifier before it is
 * returned. `weaker` mints the instrument's weaker observation (`weakerObservation`)
 * under `instrumentKey`, the production instrument that produced it.
 */
export async function exerciseWith<D extends ProbeDimension, Plan, Observation>(
  dimension: D, session: ProbeSession, instrument: Instrument<Plan, Observation> | undefined,
  body: (run: (plan: Plan) => Promise<Observation>, writer: ReceiptWriter, weaker: WeakerObservation<D>) => Promise<DimensionExercise<D>>,
  instrumentKey: string = dimension,
): Promise<DimensionExercise<D>> {
  if (!session.workers || session.workers.length !== 2) {
    return unobservedExercise(dimension, "the route has no two established confined workers, so no control ran");
  }
  const writer = new ReceiptWriter(session);
  if (!instrument) {
    // No trusted instrument wired: a missing implementation of the composition, a FAILED
    // control — never the plain `untested` entry an instrument's weaker observation is.
    const failure = { kind: "implementation" as const, owner: "W67-INT", seam: `the trusted ${instrumentKey} instrument (createProductionInstruments in the GATE-2 composition)`,
      detail: `no trusted ${instrumentKey} instrument is wired for this route, so no control ran` };
    return failedExercise(dimension, writer, dimension + "-instrument", instrumentFailureTarget(dimension, failure), instrumentFailureReason(failure));
  }
  let result: DimensionExercise<D>;
  try {
    result = await body((plan) => instrument(session, plan), writer,
      (reason, controls = [], trial) => weakerObservation(dimension, session, instrumentKey, reason,
        trial !== undefined ? [...controls, writer.issue(dimension + "-trial", trial, "pass", writer.observer)] : controls));
  } catch (error) {
    if (error instanceof ExerciserDefect) throw error;
    const failure = classifyInstrumentError(error);
    if (failure.kind === "prerequisite") return withheldExercise(dimension, failure.prerequisites, failure.detail);
    return failedExercise(dimension, writer, dimension + "-instrument", instrumentFailureTarget(dimension, failure), instrumentFailureReason(failure));
  }
  return selfVerify(session, result);
}
