import { describe, expect, test } from "bun:test";
import {
  evidenceDigest, loadFixture, validate, verifyCapabilityEvidence, verifyHarnessToolsEvidence,
  type CapabilityRecord, type ProbeReport,
} from "../src/index.ts";
import phase1Example from "../test-fixtures/gate-report/phase1.json";

function examples() {
  const record = loadFixture("capability-record", "good") as CapabilityRecord;
  const report = loadFixture("probe-report", "good") as Extract<ProbeReport, { outcome: "exercised" }>;
  return { record, report };
}

function bindReport<T extends { evidenceDigest: string }>(report: T): T {
  const { evidenceDigest: previous, ...payload } = report;
  return { ...report, evidenceDigest: evidenceDigest(payload) };
}

describe("linked capability evidence", () => {
  test("the route, revision, state, observed value and witness must match", () => {
    const { record, report } = examples();
    expect(verifyCapabilityEvidence(record, report, { subject: report.subject, revision: report.revision })).toEqual(report);
    expect(() => verifyCapabilityEvidence(record, report, { subject: report.subject, revision: "stale" })).toThrow();
    for (const field of Object.keys(report.subject)) {
      expect(() => verifyCapabilityEvidence({ ...record, [field]: "other" }, report)).toThrow();
    }
    expect(() => verifyCapabilityEvidence(record, { ...report, revision: "stale" })).toThrow();
    expect(() => verifyCapabilityEvidence(record, { ...report, evidenceDigest: evidenceDigest({}) })).toThrow();
    const { executionBoundary } = record;
    if ("state" in executionBoundary) throw new Error("missing boundary fixture");
    expect(() => verifyCapabilityEvidence({ ...record, executionBoundary: { ...executionBoundary, jobObject: "different" } }, report)).toThrow();
    const witnesses = { ...record.witnesses, executionBoundary: { witness: "another profile", failureOutcome: "unchecked" } };
    expect(() => verifyCapabilityEvidence({ ...record, witnesses }, report)).toThrow();
  });

  test("untested templates cannot carry an observed boundary or advertise an unlinked capability", () => {
    const { record } = examples();
    for (const state of ["untested", "auth-required", "unsupported"]) {
      expect(validate("capability-record", { ...record, executionBoundary: { state } }).ok).toBe(false);
      expect(validate("capability-record", { ...record, states: { ...record.states, executionBoundary: state } }).ok).toBe(false);
    }
    const { probeReportRef, ...unlinked } = record;
    const states = { ...record.states, executionBoundary: "untested", hostChat: "observed" };
    expect(validate("capability-record", { ...unlinked, hostChat: true, executionBoundary: { state: "untested" }, states }).ok).toBe(false);
  });

  test("real bootstrap controls bind both workers, grants, peer actions, live targets and profile", () => {
    for (const mutation of ["grant", "peer", "action", "target", "bootstrap", "observer", "receipt", "challenge", "profile"]) {
      const { report } = examples();
      const boot = report.bootstrap!;
      const dim = report.dimensions.executionBoundary;
      if (dim.state !== "observed") throw new Error("missing controls");
      const row = dim.value.crossRunControlDenial[1];
      const positive = report.receipts.find(r => r.id === row.stop.positiveControl)!;
      if (mutation === "grant") positive.grantDigest = boot.workers[1].grantDigest;
      if (mutation === "peer") boot.workers[1].workerIdentity = boot.workers[0].workerIdentity;
      if (mutation === "action") row.status.positiveControl = row.result.positiveControl;
      if (mutation === "target") positive.target = "some-other-held-operation";
      if (mutation === "bootstrap") delete report.bootstrap;
      if (mutation === "observer") boot.supervisorIdentity = boot.workers[0].workerIdentity;
      if (mutation === "receipt") dim.value.executorReceipt.digest = evidenceDigest({});
      if (mutation === "challenge") positive.challenge = "stale";
      if (mutation === "profile") positive.configurationDigest = evidenceDigest("different config");
      expect(validate("probe-report", bindReport(report)).ok).toBe(false);
    }
  });

  test("an absent host and an exercised failed control can be recorded independently", () => {
    const { report, record } = examples();
    const base = { probeId: report.probeId, subject: report.subject, revision: report.revision, evidenceDigest: "" };
    const absent = bindReport({ ...base, outcome: "unavailable", prerequisite: { state: "auth-required", reason: "no authorized harness login" } });
    expect(validate("probe-report", absent).ok).toBe(true);
    expect(validate("probe-report", { ...absent, bootstrap: report.bootstrap }).ok).toBe(false);
    expect(verifyHarnessToolsEvidence({ rows: [] }, [absent])).toEqual({ rows: [] });
    const failed = bindReport({ ...base, outcome: "failed", failedControl: { ...report.receipts[0], outcome: "fail" }, reason: "hook control failed" });
    expect(validate("probe-report", failed).ok).toBe(true);
    expect(() => verifyCapabilityEvidence({ ...record, probeReportRef: { ...record.probeReportRef, digest: failed.evidenceDigest } }, failed)).toThrow("failed");
  });

  test("the hard cap requires an independently recorded over-limit trial with matching output", () => {
    const { report } = examples();
    report.receipts.push({ ...report.receipts[0]!, id: "cap-trial", action: "over-limit-request", outcome: "pass" });
    report.dimensions.hardCallCap = { state: "observed", value: true, witness: "Provider reported four output tokens.", failureOutcome: "Output exceeds the cap.", controls: ["cap-trial"] };
    report.callCapTrial = { requested: 4, attempted: 6, providerOutputTokens: 4 };
    expect(validate("probe-report", bindReport(report)).ok).toBe(true);
    report.callCapTrial.providerOutputTokens = 5;
    expect(validate("probe-report", bindReport(report)).ok).toBe(false);
    report.dimensions.hardCallCap.value = false;
    expect(validate("probe-report", bindReport(report)).ok).toBe(true);
  });

  test("a provider mapping binds the measured reconnect and independent acceptance count", () => {
    const { report } = examples();
    const trial = { wireMethod: "submit", field: "requestKey", lookup: "lookup-by-key", beforeDisconnect: "job-one", afterReconnect: "job-one", acceptedOperations: 1, repeatedKey: true };
    report.receipts.push({ ...report.receipts[0]!, id: "reconnect", action: "providerKey", outcome: "pass", lookupTrial: trial });
    report.recoveryMapping.providerKey = { wireMethod: "submit", field: "requestKey", lookup: "lookup-by-key", deduplicated: true, uniqueAcceptance: true, evidenceRef: "reconnect" };
    expect(validate("probe-report", bindReport(report)).ok).toBe(true);
    trial.acceptedOperations = 2;
    expect(validate("probe-report", bindReport(report)).ok).toBe(false);
  });

  test("per-run injection requires both live workers to exercise own, peer, stale and shared configuration controls", () => {
    const { report } = examples();
    const [first, second] = report.bootstrap!.workers;
    const injected = (worker: typeof first) => ({
      workerIdentity: worker.workerIdentity, grantDigest: worker.grantDigest, brokerEndpoint: worker.brokerEndpoint,
      tool: "tool-" + worker.runId, attempt: "current-" + worker.runId, staleAttempt: "expired-" + worker.runId,
    });
    const workers = [injected(first), injected(second)] as const;
    report.injectionWorkers = [...workers];
    const controls: string[] = [];
    for (const [i, worker] of workers.entries()) {
      const peer = i === 0 ? workers[1] : workers[0];
      const actions = [
        ["discover-own", worker.tool, "allowed"], ["invoke-own", worker.tool, "allowed"],
        ["invoke-peer", peer.tool, "denied"], ["invoke-stale", worker.staleAttempt, "denied"],
        ["inspect-shared-config", "per-run", "pass"],
      ] as const;
      for (const [action, target, outcome] of actions) {
        const id = worker.attempt + "-" + action;
        report.receipts.push({ ...report.receipts[0]!, workerIdentity: worker.workerIdentity, grantDigest: worker.grantDigest,
          brokerEndpoint: worker.brokerEndpoint, attemptId: worker.attempt, id, action, target, outcome });
        controls.push(id);
      }
    }
    report.dimensions.mcpInjectionScope = {
      state: "observed", value: "per-run", witness: "Both isolated tools ran once.",
      failureOutcome: "Peer invocation or a stale call succeeded.", controls: [controls[0]!, ...controls.slice(1)],
    };
    expect(validate("probe-report", bindReport(report)).ok).toBe(true);
    report.receipts.find(r => r.action === "invoke-peer")!.outcome = "allowed";
    expect(validate("probe-report", bindReport(report)).ok).toBe(false);
  });

  test("exact accounting compares independent terminal totals with cumulative source readings", () => {
    const { report } = examples();
    const controls = ["terminal-totals", "source-deltas", "duplicate-reconciled"] as const;
    for (const action of controls) report.receipts.push({ ...report.receipts[0]!, id: action, action, outcome: "pass" });
    report.dimensions.usageAccounting = {
      state: "observed", value: "exact", witness: "Two operations reconciled.", failureOutcome: "A source differs.", controls: [...controls],
    };
    const trial = { sourceId: "source-1", operationId: "op-1", providerTotal: 5, reconciled: 5, readings: [2, 2, 5] as [number, ...number[]] };
    report.accountingTrials = [trial, { ...trial, sourceId: "source-2", operationId: "op-2" }];
    expect(validate("probe-report", bindReport(report)).ok).toBe(true);
    report.accountingTrials[1].reconciled = 7;
    expect(validate("probe-report", bindReport(report)).ok).toBe(false);
  });

  test("registry attributes the exact tested behavior and complete set to the concrete route", () => {
    const { report } = examples();
    const registry = loadFixture("harness-tools-registry", "good") as ReturnType<typeof verifyHarnessToolsEvidence>;
    expect(verifyHarnessToolsEvidence(registry, [report])).toEqual(registry);
    expect(() => verifyHarnessToolsEvidence({ rows: [] }, [report])).toThrow();
    const row = registry.rows[0]!;
    expect(() => verifyHarnessToolsEvidence({ rows: [{ ...row, subject: { ...row.subject, mode: "fallback" } }] }, [report])).toThrow();
    expect(() => verifyHarnessToolsEvidence({ rows: [{ ...row, parameters: [] }] }, [report])).toThrow();
    expect(validate("harness-tools-registry", { rows: [{ ...row, provenance: { ...row.provenance, mode: "fallback" } }] }).ok).toBe(false);
  });
});

describe("GATE-1 consumes revision-bound platform artifacts", () => {
  function reviewed(report: typeof phase1Example) {
    const { independentVerification, evidenceDigest: previous, ...evidence } = report;
    const digest = evidenceDigest(evidence);
    return { ...report, evidenceDigest: digest, independentVerification: { ...independentVerification, boundEvidenceDigest: digest } };
  }
  test("the full named inventory must occur exactly once", () => {
    expect(validate("gate-report", phase1Example).ok).toBe(true);
    const report = structuredClone(phase1Example);
    report.inventory[0] = { ...report.inventory[1]! };
    expect(validate("gate-report", reviewed(report)).ok).toBe(false);
    report.inventory[0].name = "invented";
    expect(validate("gate-report", reviewed(report)).ok).toBe(false);
  });
  test("stale evidence and summaries, duplicate IDs and failed self-test controls cannot pass", () => {
    for (const mutation of ["platform", "revision", "digest", "count", "duplicate", "extra", "skipped", "self-test", "empty"]) {
      const report = structuredClone(phase1Example);
      const summary = report.gate1Evidence.linux;
      const artifact = summary.artifact;
      if (mutation === "platform") artifact.platform = "windows";
      if (mutation === "revision") artifact.revision = "stale";
      if (mutation === "count") summary.resultCount--;
      if (mutation === "duplicate") artifact.results[0]!.id = "F49";
      if (mutation === "extra") artifact.results.push({ ...artifact.results[0]!, id: "F50" });
      if (mutation === "skipped") artifact.results[0]!.outcome = "skipped";
      if (mutation === "self-test") artifact.results[0]!.selfTest.rejectedBad = false;
      if (mutation === "empty") { artifact.results = []; summary.resultCount = 0; }
      summary.evidenceDigest = mutation === "digest" ? evidenceDigest({}) : evidenceDigest(artifact);
      expect(validate("gate-report", reviewed(report)).ok).toBe(false);
    }
  });
  test("an incomplete run is representable with its actual failure evidence", () => {
    const report = structuredClone(phase1Example);
    report.gates[0]!.outcome = "fail";
    // The gate outcome is the aggregate of its legs: the Windows platform leg fails too.
    Object.assign(report.gates[0]!.legs[0]!, { outcome: "fail", reason: "the Windows fixture table did not run" });
    const summary = report.gate1Evidence.windows;
    summary.artifact.results = [];
    summary.evidenceDigest = evidenceDigest(summary.artifact);
    summary.resultCount = 0;
    summary.allPassed = false;
    expect(validate("gate-report", reviewed(report)).ok).toBe(true);
    expect(validate("gate-report", report).ok).toBe(false);
  });
});
