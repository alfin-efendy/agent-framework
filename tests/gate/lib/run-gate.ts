// The exit-gate orchestrator (spec section 16; plan task T12).
//
// `executeGate` runs G-A..G-E in order by REUSING the acceptance runner
// (`runAcceptance`, injected — never a second copy), maps each result to a
// gate-report check, assembles + schema-validates the whole `gate-report.json`
// BEFORE writing (fail closed), consumes an INDEPENDENT cross-model verification
// record (rejecting an absent / same-family / stale / failed review), merges the
// probe/T9/T11 capability records keyed by (driver, version, OS, policy), confirms
// the CI wiring, and returns the per-gate report lines and the process exit code.
//
// The acceptance runner is INJECTED so the unit tests drive synthetic results with
// no real host or model; `scripts/gate.ts` passes the real `runAcceptance`.

import { mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import type { CapabilityRecord, Phase0GateReport } from "@afw/schemas";
import { capabilityTemplates } from "@afw/workflow";
import { GATE_IDS } from "../../acceptance/lib/types.ts";
import type { GateId, GateResult, Outcome } from "../../acceptance/lib/types.ts";
import type { AcceptanceRun } from "../../acceptance/run.ts";
import {
  WORK_ROOT_PLACEHOLDER,
  assembleGateReport,
  checksFromResults,
  computeEvidenceDigest,
  gitRevision,
  hostString,
  readPins,
  validateGateReport,
} from "./report.ts";
import { consumeReview, type ReviewDecision, type ReviewSource } from "./review.ts";
import {
  capabilitySetWithTemplates,
  mergeCapabilityRecords,
} from "./capabilities.ts";
import { CiConfigError, assertWorkflows } from "./ci-config.ts";

/** The injected dependencies `executeGate` runs against. */
export interface GateDeps {
  /** The acceptance runner, reused (never copied). `scripts/gate.ts` passes the real one. */
  readonly runAcceptance: (opts?: { only?: GateId; liveModels?: boolean }) => Promise<AcceptanceRun>;
  /** The repository root (for the revision, the pins and the CI-config assertion). */
  readonly repoRoot: string;
  /** The resolved review source (a `--review <file>` arg or a work-root default). */
  readonly reviewSource: ReviewSource;
  /** Where `gate-report.json` is written on an accepted sign-off. */
  readonly reportPath: string;
  /** The producer identity (the Opus/Claude producer). */
  readonly producerIdentity: string;
  /** The producer's model family (defaults to the anthropic family). */
  readonly producerFamily: string;
  /** The work root to scan for capability records to merge (optional; off => no merge). */
  readonly workRootForMerge?: string;
  /** Where the merged capability set is written (optional). */
  readonly capabilitiesOutPath?: string;
  /** The immutable templates to overlay the merged records onto (default: shipped). */
  readonly templates?: Record<string, CapabilityRecord>;
  /** Skip the CI-wiring assertion (tests that are not exercising it). */
  readonly skipCiAssertion?: boolean;
  /** A write hook (default: real fs, creating parents). Injected by tests. */
  readonly writeFile?: (filePath: string, content: string) => void;
}

/** The outcome of running the gate. */
export interface GateExecution {
  /** The process exit code (0 pass; 1 fail/review-rejected; 3 unsupported; 2 structural). */
  readonly code: number;
  /** The per-gate report lines + the independent-verification line. */
  readonly lines: string[];
  /** The assembled report (present when a structurally valid handoff was supplied). */
  readonly report?: Phase0GateReport;
  /** Whether `gate-report.json` was written (only on an accepted, schema-valid sign-off). */
  readonly reportWritten: boolean;
  /** The review decision (accepted only for an independent, fresh, pass review). */
  readonly reviewDecision: ReviewDecision;
  /** The aggregate checks outcome. */
  readonly checksOutcome: Outcome | "structural";
  /** How many filled capability records were merged (when a merge ran). */
  readonly mergedCapabilityCount?: number;
}

/** Default file writer: create parents, write LF-terminated UTF-8. */
function defaultWriteFile(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

/** A fixed-width outcome tag for aligned per-gate lines. */
function tag(outcome: string): string {
  return outcome.toUpperCase().padEnd(12, " ");
}

/**
 * Run the exit gate. Returns the exit code and the printable lines; never calls
 * `process.exit` (that is `scripts/gate.ts`'s job), so it is unit-testable.
 */
export async function executeGate(deps: GateDeps): Promise<GateExecution> {
  const write = deps.writeFile ?? defaultWriteFile;
  const producerFamily = deps.producerFamily;

  // 1. Confirm the CI wiring has not regressed (both platforms, offline only, no
  //    hosted authenticated acceptance). A regression fails the gate (structural).
  if (!deps.skipCiAssertion) {
    try {
      assertWorkflows(deps.repoRoot);
    } catch (err) {
      if (err instanceof CiConfigError) {
        return {
          code: 2,
          lines: [`afw gate — structural error: CI wiring regressed`, `  ${err.message}`],
          reportWritten: false,
          reviewDecision: { accepted: false, reason: `CI wiring regressed — ${err.message}` },
          checksOutcome: "structural",
        };
      }
      throw err;
    }
  }

  // 2. Run the five gates by REUSING the acceptance runner. A missing / duplicate
  //    gate id throws a GateRegistryError (structural).
  let run: AcceptanceRun;
  try {
    run = await deps.runAcceptance();
  } catch (err) {
    if ((err as Error).name === "GateRegistryError") {
      return {
        code: 2,
        lines: [`afw gate — structural error: ${(err as Error).message}`],
        reportWritten: false,
        reviewDecision: { accepted: false, reason: `structural error — ${(err as Error).message}` },
        checksOutcome: "structural",
      };
    }
    throw err;
  }

  // 3. Map the five results to the schema checks (ordered G-A..G-E, exactly one each).
  let checks;
  try {
    checks = checksFromResults(run.results);
  } catch (err) {
    return {
      code: 2,
      lines: [`afw gate — structural error: ${(err as Error).message}`],
      reportWritten: false,
      reviewDecision: { accepted: false, reason: `structural error — ${(err as Error).message}` },
      checksOutcome: "structural",
    };
  }

  const revision = gitRevision(deps.repoRoot);
  const pins = readPins(deps.repoRoot);
  const host = hostString();
  const { boundaryPolicyVerified } = run.probeSummary;
  const evidenceDigest = computeEvidenceDigest({ revision, host, pins, checks, boundaryPolicyVerified });

  // 4. Consume the independent cross-model verification record (fail closed).
  const reviewDecision = consumeReview(deps.reviewSource, {
    revision,
    evidenceDigest,
    producerFamily,
  });

  // 5. Assemble + schema-validate the report when a structurally valid handoff exists;
  //    refuse to emit an invalid report (fail closed).
  let report: Phase0GateReport | undefined;
  let reportValid = false;
  let schemaError = "";
  if (reviewDecision.record) {
    report = assembleGateReport({
      boundaryPolicyVerified,
      revision,
      host,
      pins,
      checks,
      independentVerification: reviewDecision.record,
    });
    const v = validateGateReport(report);
    reportValid = v.ok;
    if (!v.ok) schemaError = v.errors;
  }

  // 6. Aggregate checks outcome and derive the exit code.
  const anyFail = !boundaryPolicyVerified || checks.some((c) => c.outcome === "fail");
  const anyUnsupported = checks.some((c) => c.outcome === "unsupported");
  const checksOutcome: Outcome = anyFail ? "fail" : anyUnsupported ? "unsupported" : "pass";

  let code: number;
  if (schemaError) {
    code = 2; // a structurally valid handoff that nonetheless fails the schema is refused.
  } else if (anyFail) {
    code = 1;
  } else if (deps.reviewSource.supplied && !reviewDecision.accepted) {
    code = 1; // an actively-supplied but rejected review refuses fail-closed.
  } else if (anyUnsupported) {
    code = 3; // honest non-pass; an absent review here does not force a failure.
  } else if (!reviewDecision.accepted) {
    code = 1; // all five pass but no accepted independent sign-off: refuse.
  } else {
    code = 0; // all five pass AND an independent, fresh, pass review.
  }

  // 7. Write the report ONLY when the gate PASSES (exit 0): all five checks pass AND
  //    an accepted, schema-valid independent sign-off. `revision` in the report is
  //    "the commit that passed the five gates", so a failing / unsupported / rejected
  //    run never emits one (fail closed). At `code === 0` the report is necessarily
  //    present and schema-valid (an accepted review => a structurally valid record;
  //    a schema-invalid report short-circuits to code 2 above).
  let reportWritten = false;
  if (code === 0 && report && reportValid) {
    write(deps.reportPath, `${JSON.stringify(report, null, 2)}\n`);
    reportWritten = true;
  }

  // 8. Merge the probe/T9/T11 capability records (best effort; never fails the gate).
  let mergedCapabilityCount: number | undefined;
  if (deps.workRootForMerge) {
    try {
      const merged = mergeCapabilityRecords([path.join(deps.workRootForMerge, "suites")]);
      const templates = deps.templates ?? capabilityTemplates();
      const set = capabilitySetWithTemplates(templates, merged);
      const outPath =
        deps.capabilitiesOutPath ??
        path.join(deps.workRootForMerge, "suites", "gate", "merged-capabilities.json");
      write(
        outPath,
        `${JSON.stringify(
          {
            keyedBy: ["driver", "harness", "harnessVersion", "mode", "adapterVersion", "model", "hostOS", "policy"],
            totalKeys: Object.keys(set).length,
            filledFromSuites: merged.size,
            set,
          },
          null,
          2,
        )}\n`,
      );
      mergedCapabilityCount = merged.size;
    } catch {
      /* best effort: a merge failure never fails the gate */
    }
  }

  // 9. Build the five-line per-gate report + the independent-verification line.
  const byId = new Map(run.results.map((r) => [r.id, r]));
  const lines: string[] = [];
  lines.push(
    `afw gate — revision ${revision.slice(0, 12)} · host ${host} · work root ${WORK_ROOT_PLACEHOLDER}`,
  );
  lines.push("");
  lines.push(`offline denial-policy check ${boundaryPolicyVerified ? "passed" : "FAILED (exit 1)"}`);
  for (const id of GATE_IDS) {
    const r = byId.get(id) as GateResult;
    const detail = r.outcome === "pass" ? "" : `  — ${r.reason ?? r.outcome}`;
    lines.push(`${id}  ${tag(r.outcome)}${r.title}${detail}`);
  }
  lines.push("");
  lines.push(
    `independent verification: ${reviewDecision.accepted ? "accepted" : "rejected"}: ${reviewDecision.reason}`,
  );
  const counts: Record<Outcome, number> = { pass: 0, fail: 0, unsupported: 0 };
  for (const c of checks) counts[c.outcome] += 1;
  lines.push(
    `summary: ${counts.pass} pass, ${counts.fail} fail, ${counts.unsupported} unsupported of 5 gate(s); ` +
      `report ${reportWritten ? deps.reportPath : "not written (fail-closed)"}; ` +
      `evidence ${evidenceDigest.slice(0, 19)}…; exit ${code}`,
  );

  return {
    code,
    lines,
    ...(report ? { report } : {}),
    reportWritten,
    reviewDecision,
    checksOutcome,
    ...(mergedCapabilityCount !== undefined ? { mergedCapabilityCount } : {}),
  };
}
