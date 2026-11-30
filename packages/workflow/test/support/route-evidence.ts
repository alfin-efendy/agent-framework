import { createRedactor } from "@afw/compaction";
import { evidenceDigest, loadFixture, type CapabilityRecord, type ProbeReport } from "@afw/schemas";
import { resolveWorkRoot } from "../../../../scripts/env-bootstrap.ts";
import type { DriverContext } from "../../src/drivers/types.ts";

/** Offline evidence scoped to the peer exercised by the test. */
export function routeContext(driver: string, mode: string, rung: "tool" | "native" | "repair",
  model = "default", effort = "medium"): DriverContext {
  const report = loadFixture("probe-report", "good") as Extract<ProbeReport, { outcome: "exercised" }>;
  const record = loadFixture("capability-record", "good") as CapabilityRecord;
  const subject = { ...report.subject, driver, harness: driver, mode, model, policy: "phase-1" };
  report.subject = subject;
  Object.assign(record, subject, { structuredOutput: rung, effortLevels: [effort] });
  const witness = { witness: "Offline peer accepted the configured turn.", failureOutcome: "The request must be refused." };
  const controls = ["accepted-" + rung, "wire-effort-" + effort, "unsupported-effort-refused", "wire-model-" + model, "unsupported-model-refused"];
  for (const action of controls) report.receipts.push({ ...report.receipts[0]!, id: action, action, outcome: "pass" });
  report.dimensions.structuredOutput = { state: "observed", value: rung, controls: [controls[0]!], ...witness };
  report.dimensions.effortLevels = { state: "observed", value: [effort], controls: [controls[1]!, controls[2]!], ...witness };
  report.dimensions.model = { state: "observed", value: model, controls: [controls[3]!, controls[4]!], ...witness };
  Object.assign(record.states, { structuredOutput: "observed", effortLevels: "observed", model: "observed" });
  record.witnesses = { ...record.witnesses, structuredOutput: witness, effortLevels: witness, model: witness };
  const { evidenceDigest: previous, ...payload } = report;
  report.evidenceDigest = evidenceDigest(payload);
  record.probeReportRef!.digest = report.evidenceDigest;
  return { ...subject, probeRevision: report.revision, workRoot: resolveWorkRoot().workRoot,
    redactor: createRedactor(), observed: { record, report } };
}
