// OFFLINE TEST HELPER — never exported from `../index.ts`.
//
// Assembles one route's probe report from an exerciser set's outputs exactly as the
// GATE-2 engine is specified to (plan section 5 step 3; see `../index.ts`), derives the
// capability record mechanically from it (plan rule 2.4: states, values, witnesses and
// the report link are copied; unobserved values keep the template's provisional ones),
// and builds the registry rows from the exercised tools. The self-test then runs the
// `@afw/schemas` verifiers over the result.

import { evidenceDigest, loadFixture, type CapabilityRecord, type HarnessToolsRegistry, type ProbeReport } from "@afw/schemas";
import { inspectedTools, PROBE_DIMENSIONS, type DimensionExercise, type ExerciserSet, type ProbeDimension, type ProbeSession } from "../../lib/phase1.ts";
import { failedControlsOf } from "../derive.ts";
import type { ExercisedReport, Receipt } from "../types.ts";

export interface RouteRun {
  readonly report: ProbeReport;
  readonly exercises: { readonly [D in ProbeDimension]: DimensionExercise<D> };
  readonly failed: readonly Receipt[];
}

/** Run every member of the set against the session and assemble the route's report. */
export async function exerciseRoute(set: ExerciserSet, session: ProbeSession, replace: Partial<{ [D in ProbeDimension]: DimensionExercise<D> }> = {}): Promise<RouteRun> {
  const exercises = {} as Record<ProbeDimension, DimensionExercise>;
  for (const dimension of PROBE_DIMENSIONS) {
    exercises[dimension] = (replace[dimension] as DimensionExercise | undefined) ?? await set.dimensions[dimension].exercise(session as never);
  }
  const recovery = await set.recoveryMapping.exercise(session);
  const tools = await set.tools.inspect(session);
  const receipts = [...PROBE_DIMENSIONS.flatMap((d) => exercises[d].receipts), ...recovery.receipts, ...tools.receipts];
  const failed = failedControlsOf({ receipts });
  const base = { probeId: session.probeId, revision: session.revision, subject: session.subject };
  if (failed.length > 0) {
    const payload = { ...base, outcome: "failed" as const, failedControl: failed[0]!, reason: "a probe control failed: " + failed[0]!.action };
    return { report: { ...payload, evidenceDigest: evidenceDigest(payload) } as ProbeReport, exercises: exercises as RouteRun["exercises"], failed };
  }
  const pick = <K extends keyof DimensionExercise>(key: K) => PROBE_DIMENSIONS.map((d) => exercises[d][key]).find((v) => v !== undefined);
  const payload = {
    ...base, outcome: "exercised" as const,
    dimensions: Object.fromEntries(PROBE_DIMENSIONS.map((d) => [d, exercises[d].entry])),
    // The contract's assembly guard: an exercised route is serialized only after a nonempty inspection.
    recoveryMapping: recovery.recoveryMapping, tools: inspectedTools(tools), receipts,
    launch: structuredClone(session.launch),
    ...(pick("bootstrap") ? { bootstrap: pick("bootstrap") } : {}),
    ...(pick("callCapTrial") ? { callCapTrial: pick("callCapTrial") } : {}),
    ...(pick("injectionWorkers") ? { injectionWorkers: pick("injectionWorkers") } : {}),
    ...(pick("accountingTrials") ? { accountingTrials: pick("accountingTrials") } : {}),
  };
  return { report: { ...payload, evidenceDigest: evidenceDigest(payload) } as unknown as ProbeReport, exercises: exercises as RouteRun["exercises"], failed };
}

/** Re-digest a report after a deliberate change (so only the SEMANTIC checks can catch the change). */
export function redigest<T extends ProbeReport>(report: T): T {
  const { evidenceDigest: _old, ...payload } = report;
  return { ...payload, evidenceDigest: evidenceDigest(payload) } as T;
}

/** The capability record derived mechanically from an exercised report. */
export function deriveRecord(report: ExercisedReport): CapabilityRecord {
  const record = structuredClone(loadFixture("capability-record", "good")) as Record<string, unknown> & { states: Record<string, string> };
  Object.assign(record, report.subject);
  const witnesses: Record<string, { witness: string; failureOutcome: string }> = {};
  for (const dimension of PROBE_DIMENSIONS) {
    const entry = report.dimensions[dimension];
    record.states[dimension] = entry.state;
    if (entry.state !== "observed") {
      if (dimension === "executionBoundary") record.executionBoundary = { state: entry.state };
      continue;
    }
    record[dimension] = structuredClone(entry.value);
    witnesses[dimension] = { witness: entry.witness, failureOutcome: entry.failureOutcome };
  }
  record.witnesses = witnesses;
  record.probeReportRef = { probeId: report.probeId, revision: report.revision, digest: report.evidenceDigest };
  return record as unknown as CapabilityRecord;
}

/** The registry rows of one exercised report (subject, provenance and each probed tool). */
export function registryOf(report: ExercisedReport): HarnessToolsRegistry {
  const provenance = { probe: report.probeId, revision: report.revision, digest: report.evidenceDigest };
  return { rows: report.tools.map((tool) => ({ subject: structuredClone(report.subject), provenance, ...structuredClone(tool) })) } as HarnessToolsRegistry;
}
