// The strict validator. Keyed by the canonical short-stem lookup key
// (e.g. `validate('plugin', instance)`), it validates in strict mode:
// unknown keywords and unevaluated properties are rejected.
//
// Two schemas carry a contract that a single JSON Schema cannot express, so
// `validate()` adds a post-check after structural validation passes:
//   - `playbook`: the authored `inputs` and `output` are themselves JSON
//     Schemas; they are compiled in the supported strict dialect, so an invalid
//     type name, an unknown keyword or an invalid keyword value is rejected,
//     while a valid boolean schema is accepted (spec section 5.1).
//   - `catalog`: entries are keyed by the `id`/`revision` pair, so two entries
//     that share that pair are rejected as an ambiguous lookup key (section 4).

import { createHash } from "node:crypto";
import { budgetStateError } from "./budget-state.ts";
import { candidateSubjectError, phase1ReportError, routeEvidenceError, verifyPhase1CandidateEvidence, type Phase1CandidateEvidence } from "./evidence.ts";
import { disqualifiesHarnessTurnRoute, harnessTurnActionsError, harnessTurnSpentAttemptsError, isHarnessTurnOutcome, type HarnessStageEvidence } from "./phase1-gate.ts";
import type { JournalRecord, Phase1GateReport } from "./types.ts";
import { compileAuthorValidator } from "./author-validator.ts";
import type { ErrorObject } from "ajv";
import { assertSchemaKey, getValidator, type SchemaKey } from "./registry.ts";

/** The result of a validation: `ok`, plus the AJV errors when it failed. */
export interface ValidationResult {
  ok: boolean;
  errors: ErrorObject[];
}

/** Build a synthetic AJV-shaped error for a post-structural contract check. */
function syntheticError(
  keyword: string,
  instancePath: string,
  message: string,
): ErrorObject {
  return {
    keyword,
    instancePath,
    schemaPath: "",
    params: {},
    message,
  };
}

/**
 * Compile one embedded authored schema in the supported strict dialect. A
 * boolean schema (`true`/`false`) is valid and compiles cleanly; an invalid
 * type name, an unknown keyword or an invalid keyword value throws.
 */
function embeddedSchemaError(
  field: string,
  schema: unknown,
): ErrorObject | undefined {
  // Strict Draft 2020-12 so an invalid type name, an unknown keyword or an
  // invalid keyword value is rejected, but without the required-in-properties
  // style lint, which would reject a legitimate author contract that requires a
  // field it validates elsewhere.
  try {
    compileAuthorValidator(schema);
    return undefined;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return syntheticError(
      "embeddedSchema",
      `/${field}`,
      `embedded ${field} is not a valid schema in the strict dialect: ${detail}`,
    );
  }
}

/** Post-check the playbook's embedded input and output contracts. */
function playbookContractErrors(instance: unknown): ErrorObject[] {
  if (typeof instance !== "object" || instance === null) return [];
  const record = instance as Record<string, unknown>;
  const errors: ErrorObject[] = [];
  for (const field of ["inputs", "output"] as const) {
    if (field in record) {
      const err = embeddedSchemaError(field, record[field]);
      if (err) errors.push(err);
    }
  }
  return errors;
}

/** Post-check that catalog entries are unique by their id/revision pair. */
function catalogUniquenessErrors(instance: unknown): ErrorObject[] {
  if (typeof instance !== "object" || instance === null) return [];
  const entries = (instance as Record<string, unknown>).entries;
  if (!Array.isArray(entries)) return [];
  const seen = new Set<string>();
  const errors: ErrorObject[] = [];
  entries.forEach((entry, index) => {
    if (typeof entry !== "object" || entry === null) return;
    const { id, revision } = entry as Record<string, unknown>;
    const key = `${String(id)}@${String(revision)}`;
    if (seen.has(key)) {
      errors.push(
        syntheticError(
          "uniqueEntryKey",
          `/entries/${index}`,
          `duplicate catalog entry for id/revision pair "${key}"; the pair must be unique`,
        ),
      );
    }
    seen.add(key);
  });
  return errors;
}

/** Keep the named refusal when a harness-stage field also fails a structural rule. */
function harnessStageDiagnostics(key: "probe-report" | "capability-record", instance: unknown): ErrorObject[] {
  type Staged = { readonly harnessStage?: Partial<HarnessStageEvidence> };
  const body = instance as null | {
    readonly bootstrap?: Staged;
    readonly dimensions?: { readonly executionBoundary?: { readonly value?: Staged } };
    readonly executionBoundary?: Staged;
  };
  const stages = key === "probe-report"
    ? [[body?.bootstrap?.harnessStage, "/bootstrap/harnessStage"],
      [body?.dimensions?.executionBoundary?.value?.harnessStage, "/dimensions/executionBoundary/value/harnessStage"]] as const
    : [[body?.executionBoundary?.harnessStage, "/executionBoundary/harnessStage"]] as const;
  return stages.flatMap(([stage, instancePath]) => {
    if (!stage) return [];
    const { turnOutcome, turnActions, turnSpentAttempts, turnSpentAttemptsDigest } = stage;
    const error = isHarnessTurnOutcome(turnOutcome) && disqualifiesHarnessTurnRoute(turnOutcome)
      ? "the observed harness turn failure disqualifies the route: " + turnOutcome
      : harnessTurnActionsError(turnActions, turnOutcome) ?? harnessTurnSpentAttemptsError(turnOutcome, turnSpentAttempts, turnSpentAttemptsDigest);
    return error ? [syntheticError("harnessStage", instancePath, error)] : [];
  });
}

/**
 * Validate `instance` against the schema identified by its canonical
 * short-stem key. Example: `validate('plugin', instance)`.
 */
export function validate(schemaId: SchemaKey, instance: unknown): ValidationResult {
  const key = assertSchemaKey(schemaId);
  const validateFn = getValidator(key);
  const structurallyOk = validateFn(instance) as boolean;
  if (!structurallyOk) {
    const named = key === "probe-report" || key === "capability-record" ? harnessStageDiagnostics(key, instance) : [];
    return { ok: false, errors: [...(validateFn.errors ?? []), ...named] };
  }

  let extra: ErrorObject[] = [];
  if (key === "playbook") {
    extra = playbookContractErrors(instance);
  } else if (key === "catalog") {
    extra = catalogUniquenessErrors(instance);
  }
  if (key === "probe-report" || key === "gate-report") {
    const error = key === "probe-report" ? routeEvidenceError(instance) : phase1ReportError(instance);
    if (error) extra.push(syntheticError("evidenceBinding", "", error));
  }
  if (key === "budget") {
    const error = budgetStateError(instance);
    if (error) extra.push(syntheticError("budgetState", "", error));
  }
  if (key === "journal") {
    const row = instance as JournalRecord;
    if ("format" in row && row.kind === "dispatch" && "schema" in row.options) {
      const error = embeddedSchemaError("options/schema", row.options.schema);
      if (error) extra.push(error);
    }
    if ("format" in row && row.kind === "settle" && row.resultToolReceipt) {
      const receipt = row.resultToolReceipt;
      if (row.attemptId !== receipt.attemptId || ("value" in row &&
          receipt.outputDigest !== createHash("sha256").update(JSON.stringify(row.value)).digest("hex"))) {
        extra.push(syntheticError("receiptBinding", "/resultToolReceipt", "receipt differs from the accepted attempt or output"));
      }
    }
    if ("format" in row && row.kind === "reconcile" && row.resolution === "done") {
      const { receipt, publication } = row;
      if ((["runId", "opId", "attemptId"] as const).some(key =>
        row[key] !== receipt[key] || row[key] !== publication[key]) || publication.branch !== receipt.branch || publication.candidateId !== receipt.candidateId) {
        extra.push(syntheticError("publicationBinding", "/publication", "publication and receipt must identify the same assigned candidate and attempt"));
      }
    }
  }
  return { ok: extra.length === 0, errors: extra };
}

/**
 * Validate an UNSIGNED Phase-1 gate-report candidate: the report minus its
 * independent review (the two-pass sign-off writes the candidate first and adds the
 * review at `--finalize`). Every structural and semantic rule of the final report
 * applies, including the recomputed evidence digest; only the review is replaced by
 * a well-formed placeholder bound to the candidate's own revision and digest. A
 * candidate that already carries a review, or is not a Phase-1 report, is refused.
 * This checks the candidate in isolation. Assembly and finalize use
 * `validateGateReportCandidate` to verify the independent evidence.
 */
export function validateGateReportCandidateShape(candidate: unknown): ValidationResult {
  if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
    return { ok: false, errors: [syntheticError("candidate", "", "the gate-report candidate must be a JSON object")] };
  }
  const record = candidate as Record<string, unknown>;
  if ("independentVerification" in record) {
    return { ok: false, errors: [syntheticError("candidate", "/independentVerification", "an unsigned candidate carries no review")] };
  }
  if (record["phase"] !== "phase-1") {
    return { ok: false, errors: [syntheticError("candidate", "/phase", "only a Phase-1 report is signed in two passes")] };
  }
  const placeholder = {
    reviewerModelFamily: "google",
    observedReviewerIdentity: "unsigned-candidate",
    observedReviewerFamily: "google",
    producerIdentity: "unsigned-candidate",
    producerFamilies: ["anthropic"],
    verdict: "fail",
    boundRevision: record["revision"],
    boundEvidenceDigest: record["evidenceDigest"],
    receiptDigest: "sha-256:" + "0".repeat(64),
  };
  const report = { ...record, independentVerification: placeholder };
  const structural = validate("gate-report", report);
  if (!structural.ok) return structural;
  const phase1 = report as unknown as Phase1GateReport;
  try {
    const subjectError = candidateSubjectError(phase1);
    if (subjectError) throw new Error(subjectError);
  } catch (error) {
    return { ok: false, errors: [syntheticError("candidateEvidence", "", (error as Error).message)] };
  }
  return structural;
}

/** Validate an unsigned candidate against the runner's independent evidence on every outcome. */
export function validateGateReportCandidate(candidate: unknown, evidence: Phase1CandidateEvidence): ValidationResult {
  const shape = validateGateReportCandidateShape(candidate);
  if (!shape.ok) return shape;
  try {
    if (!evidence?.routeInventory) throw new Error("the trusted route inventory is required for every candidate");
    verifyPhase1CandidateEvidence(candidate as Omit<Phase1GateReport, "independentVerification">, evidence);
  } catch (error) {
    return { ok: false, errors: [syntheticError("candidateEvidence", "", (error as Error).message)] };
  }
  return shape;
}

export const THIRD_FAMILY_UNAVAILABLE = "review.third-family-unavailable" as const;

export type Phase1ReviewStage =
  | { readonly stage: "initial" }
  | { readonly stage: "finalize"; readonly review: "accepted" | "rejected" | "third-family-unavailable" };

export type Phase1GateExit = { readonly exit: 0 | 1 | 2 | 3; readonly prerequisite?: typeof THIRD_FAMILY_UNAVAILABLE };

/**
 * The gate runner's exit for an unsigned Phase-1 candidate (plan section 7 exit matrix):
 * 2 when the candidate is structurally invalid (`validateGateReportCandidate`); 1 when
 * any gate fails — a correctly reported failure (a failed probe, a regression, a
 * must-deliver gap) is an unsigned FAILURE candidate, never a structural exit; 3 when
 * nothing fails and a gate is withheld, or finalize detects an unavailable independent
 * reviewer. A rejected supplied review fails. An all-pass initial run awaits review.
 */
export function phase1GateExit(candidate: unknown, stage: Phase1ReviewStage, evidence: Phase1CandidateEvidence): Phase1GateExit {
  if (!validateGateReportCandidate(candidate, evidence).ok) return { exit: 2 };
  const outcomes = (candidate as { gates: readonly { outcome: string }[] }).gates.map((gate) => gate.outcome);
  if (outcomes.includes("fail")) return { exit: 1 };
  if (stage.stage === "finalize" && stage.review === "rejected") return { exit: 1 };
  if (stage.stage === "finalize" && stage.review === "third-family-unavailable") {
    return { exit: 3, prerequisite: THIRD_FAMILY_UNAVAILABLE };
  }
  if (outcomes.includes("unsupported")) return { exit: 3 };
  return { exit: stage.stage === "finalize" && stage.review === "accepted" ? 0 : 1 };
}

/** Human-readable one-line summary of validation errors, for diagnostics. */
export function formatErrors(errors: ErrorObject[]): string {
  if (errors.length === 0) return "no errors";
  return errors
    .map((e) => `${e.instancePath || "/"} ${e.message ?? "is invalid"}`)
    .join("; ");
}
