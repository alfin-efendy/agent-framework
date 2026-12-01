// The one derivation gate of every dimension entry (plan section 2 rule 4, section 4
// W6-DIM; spec 12.2).
//
//   - `controlActionsOf` is the exerciser-side statement of the control names the
//     verifier's `requiredActions()` expects (packages/schemas/src/evidence.ts). It is
//     not a second source of truth: `observedEntry` refuses any control set that is not
//     EXACTLY these actions, and `selfVerify` then runs the entry through the verifier
//     itself (`validate("probe-report")`), so a drift between the two can only surface
//     as a thrown `ExerciserDefect`, never as accepted evidence.
//   - `observedEntry` is the ONLY place a dimension entry is marked observed. It is
//     called only after an exerciser has derived every control outcome from trusted
//     observations; it refuses a failed or missing control.
//   - `exerciseWith` runs one exerciser body under the fail-closed rules: no live
//     workers or no wired instrument leaves the dimension unobserved; an instrument that
//     fails before completing its control set yields a FAILED control (outcome `fail`),
//     never a weaker claim and never an observed one.

import { evidenceDigest, formatErrors, validate } from "@afw/schemas";
import { PROBE_DIMENSIONS } from "../lib/phase1.ts";
import { ReceiptWriter, UnportableEvidenceError, type ReceiptExtras } from "./receipts.ts";
import type {
  Actor, DimensionExercise, ExercisedReport, ObservedOf, ProbeDimension, ProbeSession, ProbedTool, Receipt, RecoveryMapping, Unobserved, ValueOf,
} from "./types.ts";

/** A defect in the exerciser itself: it produced evidence the verifier rejects. Never caught. */
export class ExerciserDefect extends Error {}

/** The control names the verifier requires for an observed value of a dimension (empty for the structurally checked ones). */
export function controlActionsOf<D extends ProbeDimension>(dimension: D, value: ValueOf<D>): string[] {
  const v = value as unknown;
  switch (dimension) {
    case "structuredOutput": return ["accepted-" + String(v)];
    case "effortLevels": return [...(v as string[]).map((effort) => "wire-effort-" + effort), "unsupported-effort-refused"];
    case "model": return ["wire-model-" + String(v), "unsupported-model-refused"];
    case "usageAccounting": return v === "exact" ? ["terminal-totals", "source-deltas", "duplicate-reconciled"]
      : v === "admission-only" ? ["pre-dispatch-refusal"] : ["usage-estimate"];
    case "hostTurnFeed": return v ? ["turn-id", "host-debit", "worker-debits", "duplicate-reconciled", "missing-source-recovered"] : ["feed-unavailable"];
    case "hardCallCap": return ["over-limit-request"];
    case "cancellation": return v === "confirmed" ? ["cancel-owner", "tree-terminated", "late-result-refused"] : ["cancel-owner"];
    case "sessionResume": return v ? ["same-session", "unique-prior-turn"] : ["resume-unavailable"];
    case "enforcement": return Object.entries(v as Record<string, string>).flatMap(([permission, layer]) =>
      layer === "none" ? [permission + "-unrestricted"] : [permission + "-allowed", permission + "-denied-" + layer]);
    case "interaction": return v ? ["question-delivered", "authenticated-answer-resumed"] : ["interaction-unavailable"];
    case "hostChat": return v ? ["card-delivered", "host-receipt"] : ["posting-unavailable"];
    case "credentialSource": return ["credential-route-" + String(v), "unauthorized-fallback-refused"];
    case "billingPrincipal": return ["billing-route-" + String(v), "unauthorized-fallback-refused"];
    case "mcpInjectionScope":
    case "executionBoundary":
      return [];
    default: throw new ExerciserDefect("unknown dimension " + String(dimension));
  }
}

/** Dimensions whose controls the verifier checks structurally (`checkInjection`, `checkBoundary`). */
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
    const expected = controlActionsOf(dimension, value);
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

/**
 * Run one exerciser body fail-closed. Without live workers or a wired instrument the
 * dimension stays unobserved (never observed, never a weaker claim). An instrument or
 * unportable target failure becomes a FAILED control. An exerciser defect propagates.
 * Every observed entry is run through the verifier before it is returned.
 */
export async function exerciseWith<D extends ProbeDimension, Plan, Observation>(
  dimension: D, session: ProbeSession, instrument: Instrument<Plan, Observation> | undefined,
  body: (run: (plan: Plan) => Promise<Observation>, writer: ReceiptWriter) => Promise<DimensionExercise<D>>,
): Promise<DimensionExercise<D>> {
  if (!session.workers || session.workers.length !== 2) {
    return unobservedExercise(dimension, "the route has no two established confined workers, so no control ran");
  }
  if (!instrument) {
    return unobservedExercise(dimension, `no trusted ${dimension} instrument is wired for this route, so no control ran`);
  }
  const writer = new ReceiptWriter(session);
  let result: DimensionExercise<D>;
  try {
    result = await body((plan) => instrument(session, plan), writer);
  } catch (error) {
    if (error instanceof ExerciserDefect) throw error;
    const reason = error instanceof UnportableEvidenceError
      ? "the instrument reported an unportable control target"
      : "the trusted instrument failed before completing the control set";
    return failedExercise(dimension, writer, dimension + "-instrument", dimension, reason);
  }
  return selfVerify(session, result);
}
