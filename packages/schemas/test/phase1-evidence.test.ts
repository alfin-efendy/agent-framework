// Contract tests for the evidence-binding rework of the Phase-1 gate contract (the
// cross-model contract reviews: a LABEL must never stand in for EVIDENCE). Each block
// carries the test that fails on the laundering it closes:
//   review independence (trusted receipt + injected verifier + producer trailers/backfill)
//   GATE-3 real passes bound to verified, declared, selected evidence (report side)
//   the trusted route inventory at finalize; copied controls under another route/revision
//   an exercised GATE-2 route: observed boundary, production bootstrap, launch binding
//   derived prerequisites (exercised routes too) and selection-scoped GATE-3 withholding
//   the codex-native exemption resting on a verified conformance result
//   a correctly reported failed probe: a failure candidate (exit 1), never structural
//   ACP peer pin keys (own properties) and phase-specific review types
import { describe, expect, test } from "bun:test";
import {
  checkRouteList, evidenceDigest, formatErrors, gate2ExercisedError, gate3EvidenceContextOf, gate3EvidenceErrors, launchChallengeOf, loadFixture, mintReviewReceipt,
  parseCodexPortableDecision, parsePhase1Pins, parseProducerBackfill, phase1GateExit, pinKeyOf, producerFamiliesFromTrailers,
  reportRouteInventory, reviewDecision, routeInventoryDigest, routePinChecks, validate, validateGateReportCandidate,
  verifyCodexPortableDecision, verifyDriverInventoryEvidence, verifyLegEvidence, PHASE1_DRIVER_IDS, REQUIRED_REAL_LEGS,
  type LaunchIssuanceRecord, type LegArtifactVerifiers, type ModelFamily, type Phase0ReviewedGateReport, type Phase0ReviewRecord,
  type Phase1GateReport, type Phase1ReviewRecord, type ProbeReport, type ReviewVerification, type RouteInventory,
} from "../src/index.ts";
import passFixture from "../test-fixtures/gate-report/phase1.json";
import unsupportedFixture from "../test-fixtures/gate-report/phase1-unsupported.json";
import receiptFixture from "../test-fixtures/gate-report/phase1-review-receipt.json";
import codexDecisionFixture from "../test-fixtures/gate-report/phase1-codex-decision.json";
import codexConformanceFixture from "../test-fixtures/gate-report/phase1-codex-conformance.json";

type Report = Record<string, any>;
const clone = <T>(value: T): T => structuredClone(value);
const PASS = passFixture as Report;
const UNSUPPORTED = unsupportedFixture as Report;

function reviewed(report: Report): Report {
  const { independentVerification, evidenceDigest: _previous, ...evidence } = report;
  const digest = evidenceDigest(evidence);
  return { ...report, evidenceDigest: digest, independentVerification: { ...independentVerification, boundEvidenceDigest: digest } };
}
function errorsOf(report: Report): string {
  const result = validate("gate-report", report);
  return result.ok ? "" : formatErrors(result.errors);
}
function rejects(base: Report, mutate: (r: Report) => void, reason?: string): void {
  const report = clone(base);
  mutate(report);
  const errors = errorsOf(reviewed(report));
  expect(errors).not.toBe("");
  if (reason) expect(errors).toContain(reason);
}
function accepts(base: Report, mutate: (r: Report) => void): void {
  const report = clone(base);
  mutate(report);
  expect(errorsOf(reviewed(report))).toBe("");
}
const gate = (r: Report, id: string): Report => r.gates.find((g: Report) => g.id === id);
const leg = (r: Report, id: string, name: string): Report => gate(r, id).legs.find((l: Report) => l.name === name);
const detection = (r: Report, id: string): Report => r.provisioning.detection.find((d: Report) => d.id === id);
const routeOf = (r: Report, driver: string, route: string): Report => r.drivers[driver].routes.find((x: Report) => x.route === route);
const probeRef = (r: Report, driver: string, route: string) => {
  const x = routeOf(r, driver, route);
  return { kind: "probe-route", driver, route, probeId: x.probeId, digest: x.digest };
};

// ---- Review independence --------------------------------------------------------------

describe("review independence: a trusted receipt, an injected verifier, derived producer families", () => {
  const families: Record<string, ModelFamily> = { "third-family-reviewer-model-01": "alibaba", "openai-model-x": "openai" };
  const familyOf = (model: string) => families[model];
  const candidate = { revision: PASS.revision as string, evidenceDigest: PASS.evidenceDigest as string };
  const commit = (n: number) => n.toString(16).padStart(40, "0");
  const commits = [
    { commit: commit(1), message: "feat: one\n\nProduced-By-Family: anthropic\n" },
    { commit: commit(2), message: "fix: two\n\nProduced-By-Family: openai\n" },
  ];
  const producers = producerFamiliesFromTrailers(commits, []);
  const verified = (receipt: Report): ReviewVerification =>
    ({ verified: true, observedModel: receipt.observedModel, verdict: receipt.verdict, candidateDigest: receipt.candidate.evidenceDigest, settleDigest: receipt.settlement.settleDigest });
  const decide = (receipt: unknown, verification: ReviewVerification | undefined, producerFamilies = producers) =>
    reviewDecision({ receipt, verification, candidate, producerFamilies, producerIdentity: "Produced-By-Family trailers over the phase range", familyOfObservedModel: familyOf });
  const strip = (receipt: Report): any => {
    const { format: _f, receiptDigest: _d, ...rest } = clone(receipt);
    return rest;
  };

  test("a receipt-bound, verified, third-family pass is accepted and yields exactly the report's review record", () => {
    const decision = decide(receiptFixture, verified(receiptFixture));
    expect(decision.accepted).toBe(true);
    if (decision.accepted) expect(decision.record).toEqual(PASS.independentVerification);
  });
  test("a self-asserted identity is refused even when its family fields match", () => {
    const selfAsserted = mintReviewReceipt({ ...strip(receiptFixture), observedModel: "self-asserted-reviewer" });
    expect(decide(selfAsserted, verified(selfAsserted))).toMatchObject({ accepted: false, rejection: "review-family-unknown" });
    expect(decide(receiptFixture, { verified: false, reason: "no journaled settlement" })).toMatchObject({ rejection: "review-unverified" });
    expect(decide(receiptFixture, undefined)).toMatchObject({ rejection: "review-unverified" });
    expect(decide(receiptFixture, { ...verified(receiptFixture), observedModel: "openai-model-x" } as ReviewVerification)).toMatchObject({ rejection: "review-observation-mismatch" });
    const misfamily = mintReviewReceipt({ ...strip(receiptFixture), observedFamily: "google" });
    expect(decide(misfamily, verified(misfamily))).toMatchObject({ rejection: "review-family-mismatch" });
  });
  test("an omitted producer family cannot widen independence: the set comes from the trailers and the attested backfill", () => {
    expect(producers).toEqual(["anthropic", "openai"]);
    const openaiReview = mintReviewReceipt({ ...strip(receiptFixture), observedModel: "openai-model-x", observedFamily: "openai" });
    expect(decide(openaiReview, verified(openaiReview))).toMatchObject({ rejection: "review-same-family" });
    expect(() => producerFamiliesFromTrailers([...commits, { commit: commit(3), message: "chore: unattested" }], [])).toThrow("the producer set is unknown");
    // The attested backfill file format (abbreviated ids, basis text) covers pre-trailer commits.
    const file = JSON.stringify({ format: "afw-producer-backfill/1", attestedBy: "orchestrator", attestedOn: "2026-12-02", note: "one-time",
      commits: [{ commit: commit(3).slice(0, 7), families: ["anthropic", "openai"], basis: "wave build and self-fix" }] });
    const backfill = parseProducerBackfill(file);
    expect(backfill).toEqual([{ commit: commit(3).slice(0, 7), families: ["anthropic", "openai"], basis: "wave build and self-fix" }]);
    expect(producerFamiliesFromTrailers([{ commit: commit(3), message: "old" }], backfill)).toEqual(["anthropic", "openai"]);
    const ambiguous = parseProducerBackfill(JSON.stringify([{ commit: "0000000", families: ["anthropic"] }]));
    expect(() => producerFamiliesFromTrailers([{ commit: commit(3), message: "x" }, { commit: commit(4), message: "y" }], ambiguous)).toThrow("ambiguous");
    expect(() => producerFamiliesFromTrailers([{ commit: commit(4), message: "x\n\nProduced-By-Family: made-up\n" }], [])).toThrow("unknown producer family");
    expect(() => parseProducerBackfill(JSON.stringify([{ commit: "abc", families: ["anthropic"] }]))).toThrow();
    expect(() => parseProducerBackfill(JSON.stringify({ format: "afw-producer-backfill/1", attestedBy: "x", attestedOn: "y", commits: [], token: "z" }))).toThrow();
  });
  test("a stale revision or digest binding and a failed verdict are refused, each with its own code", () => {
    const stale = mintReviewReceipt({ ...strip(receiptFixture), candidate: { revision: "r0", evidenceDigest: candidate.evidenceDigest } });
    expect(decide(stale, verified(stale))).toMatchObject({ rejection: "review-stale-revision" });
    const other = mintReviewReceipt({ ...strip(receiptFixture), candidate: { revision: candidate.revision, evidenceDigest: evidenceDigest({ other: true }) } });
    expect(decide(other, verified(other))).toMatchObject({ rejection: "review-stale-digest" });
    const failed = mintReviewReceipt({ ...strip(receiptFixture), verdict: "fail" });
    expect(decide(failed, verified(failed))).toMatchObject({ rejection: "review-failed-verdict" });
    expect(decide({ ...clone(receiptFixture), observedModel: "third-family-reviewer-model-02" }, verified(receiptFixture))).toMatchObject({ rejection: "review-malformed" });
    expect(decide(undefined, undefined)).toMatchObject({ rejection: "review-absent" });
    rejects(PASS, (r) => { delete r.independentVerification.receiptDigest; });
  });
});

// ---- GATE-3: verified, declared, selected evidence (report side) -----------------------

describe("a required real GATE-3 pass is bound to verified, declared, selected evidence", () => {
  test("the withheld exemplar with GATE-3 flipped to pass FAILS: no exercised route can back it", () => {
    rejects(UNSUPPORTED, (r) => {
      const g3 = gate(r, "GATE-3");
      for (const l of g3.legs) if (l.outcome === "unsupported") { l.outcome = "pass"; delete l.prerequisites; delete l.reason; }
      g3.outcome = "pass"; delete g3.reason;
    }, "carries no evidence: a real label alone never passes");
    rejects(UNSUPPORTED, (r) => {
      const g3 = gate(r, "GATE-3");
      g3.legs = clone(gate(PASS, "GATE-3").legs);
      g3.outcome = "pass"; delete g3.reason;
    }, "not a verified exercised GATE-2 route");
  });
  test("a real pass without evidence, a relabelled rehearsal, a recording source or a stale path never counts", () => {
    rejects(PASS, (r) => { delete leg(r, "GATE-3", "writers-two-harnesses").evidence; }, "writers-two-harnesses carries no evidence");
    rejects(PASS, (r) => {
      const g3 = gate(r, "GATE-3");
      g3.legs = g3.legs.filter((l: Report) => l.name !== "exact-two-commit-merge");
      g3.legs.push({ name: "exact-two-commit-merge", kind: "real", outcome: "pass", evidence: clone(leg(r, "GATE-3", "writers-two-harnesses").evidence) });
    }, "exact-two-commit-merge needs its own production artifact");
    rejects(PASS, (r) => { leg(r, "GATE-3", "detached-client-cli").evidence[0].source = "recording"; });
    rejects(PASS, (r) => { leg(r, "GATE-3", "detached-client-cli").evidence[0].path = "suites/gate-3/r0/detached-client-cli.json"; }, "needs its own production artifact");
  });
  test("writer evidence binds to the SELECTED, DECLARED pair: an empty declared list or a third-route confinement fails", () => {
    // An empty declared-harness list: the first GATE-3 leg already fails on its confinement, and
    // THE rule (one implementation) fails the writer pair itself.
    rejects(PASS, (r) => { r.provisioning.declaration.harnesses = []; }, "confinement references a route of an undeclared harness");
    const routes = PHASE1_DRIVER_IDS.flatMap((driver) => PASS.drivers[driver].routes);
    const undeclared = gate3EvidenceContextOf({ revision: PASS.revision, declaration: { items: [], harnesses: [] }, routes } as never);
    const writerLegs = gate(PASS, "GATE-3").legs.filter((l: Report) => l.name === "writers-two-harnesses");
    const emptyStripped = writerLegs.map((l: Report) => ({ ...l, evidence: l.evidence.filter((e: Report) => e.kind !== "confinement") }));
    expect(gate3EvidenceErrors(emptyStripped, undeclared).get("writers-two-harnesses")).toContain("needs routes of DECLARED harnesses");
    expect(gate3EvidenceErrors(writerLegs, undeclared).get("writers-two-harnesses")).toContain("needs routes of DECLARED harnesses");
    rejects(PASS, (r) => {
      const conf = leg(r, "GATE-3", "writers-two-harnesses").evidence[0];
      const third = routeOf(r, "opencode", "acp");
      Object.assign(conf, { driver: "opencode", route: "acp", probeId: third.probeId, digest: third.digest });
    }, "writers-two-harnesses confinement references a route outside the leg's selected pair");
    rejects(PASS, (r) => { leg(r, "GATE-3", "git-admin-denied").evidence[0].principals = ["afw-worker-a", "AFW-WORKER-A"]; }, "the workers must be distinct principals");
    rejects(PASS, (r) => { leg(r, "GATE-3", "git-admin-denied").evidence = [leg(r, "GATE-3", "git-admin-denied").evidence[1]]; }, "needs a production-bootstrap confinement reference");
    rejects(PASS, (r) => { leg(r, "GATE-3", "writers-two-harnesses").evidence[2] = probeRef(r, "acp-generic", "claude-agent-acp"); }, "needs routes on two distinct harnesses");
    rejects(PASS, (r) => { leg(r, "GATE-3", "negative-writers").evidence[2] = probeRef(r, "opencode", "acp"); }, "uses another route pair than the other writer legs");
    rejects(PASS, (r) => { leg(r, "GATE-3", "cross-model-live").evidence[2] = probeRef(r, "acp-generic", "claude-agent-acp"); }, "needs routes of two distinct models");
    rejects(PASS, (r) => { leg(r, "GATE-3", "writers-two-harnesses").evidence.splice(2, 1); }, "needs exactly two distinct exercised GATE-2 routes");
  });
  test("a missing item of an UNUSED harness never withholds a leg whose declared, exercised selection exists", () => {
    rejects(PASS, (r) => {
      detection(r, "harness.copilot.auth").present = false;
      Object.assign(routeOf(r, "copilot", "json"), { outcome: "unavailable", prerequisites: ["harness.copilot.auth"] });
      r.drivers.copilot.probe = { state: "auth-required", reason: "missing prerequisites: harness.copilot.auth" };
      const writer = leg(r, "GATE-3", "writers-two-harnesses");
      Object.assign(writer, { outcome: "unsupported", prerequisites: ["harness.copilot.auth"], reason: "missing prerequisites: harness.copilot.auth" });
      delete writer.evidence;
      Object.assign(gate(r, "GATE-3"), { outcome: "unsupported", reason: "x" });
      r.aggregateUnsupported = true;
    }, "is withheld on harness.copilot.auth, which is not applicable to it (its declared, exercised selection is available)");
  });
});

// ---- The GATE-2 bundle at finalize -------------------------------------------------------

const probeGood = loadFixture("probe-report", "good") as ProbeReport & Report;
const recordGood = loadFixture("capability-record", "good") as Report;

interface Genuine { probe: ProbeReport; record: Report; issuances: Map<string, LaunchIssuanceRecord> }

/**
 * A GENUINE exercised pair for one route: every receipt and the bootstrap carry the
 * attempt challenge derived from (revision, subject, nonce); the boundary receipt digests
 * are re-bound; the launch binding names two launcher issuances (returned as records).
 */
function genuinePair(driver: string, route: string, harness: string, mutate?: (probe: Report, record: Report) => void): Genuine {
  const revision = "r1";
  const subject = { ...probeGood.subject, driver, harness, mode: route, adapterVersion: "1.0.0" };
  const probe = clone(probeGood) as Report;
  probe.subject = subject;
  probe.revision = revision;
  probe.probeId = `gate-2/${driver}/${route}`;
  const nonce = `nonce-${driver}-${route}-0123456789`;
  const challenge = launchChallengeOf(revision, subject, nonce);
  for (const r of probe.receipts) r.challenge = challenge;
  probe.bootstrap.challenge = challenge;
  const byId = new Map(probe.receipts.map((r: Report) => [r.id, r]));
  const boundary = probe.dimensions.executionBoundary.value;
  boundary.executorReceipt.digest = evidenceDigest(byId.get(probe.bootstrap.controls.executorWrite));
  boundary.egressReceipt.digest = evidenceDigest(byId.get(probe.bootstrap.controls.egressDenied));
  const issuances = new Map<string, LaunchIssuanceRecord>();
  const workers = probe.bootstrap.workers.map((w: Report, i: number) => {
    const workerChallenge = `worker-challenge-${driver}-${route}-${i}`;
    const record: LaunchIssuanceRecord = { launcherRevision: probe.bootstrap.launcherRevision, route, account: w.workerIdentity, attemptChallenge: challenge, workerChallenge };
    const issuanceDigest = evidenceDigest({ ...record, issued: [driver, route, i] });
    issuances.set(issuanceDigest, record);
    return { account: w.workerIdentity, workerChallenge, issuanceDigest };
  });
  probe.launch = { launcherRevision: probe.bootstrap.launcherRevision, revision, subjectDigest: evidenceDigest(subject), nonce,
    attemptChallenge: challenge, configurationDigest: probe.bootstrap.configurationDigest, workers };
  const record = clone(recordGood);
  Object.assign(record, subject);
  record.executionBoundary = clone(boundary);
  mutate?.(probe, record);
  const { evidenceDigest: _old, ...payload } = probe;
  probe.evidenceDigest = evidenceDigest(payload);
  record.probeReportRef = { probeId: probe.probeId, revision, digest: probe.evidenceDigest };
  return { probe: probe as ProbeReport, record, issuances };
}

const BUNDLE_ROUTES: Record<string, [string, string, string[]]> = {
  "claude-cli": ["stream", "claude", []], "codex-exec": ["exec", "codex", []], "agy-cli": ["stream", "agy", []], opencode: ["acp", "opencode", []],
  "pi-rpc": ["rpc", "pi", []], hermes: ["acp", "hermes", []], copilot: ["json", "copilot", []], "acp-generic": ["claude-agent-acp", "claude", ["route.acp-generic.peer"]],
};

/** A whole inventory where every driver has one route (exercised unless overridden), with its bundle, trusted inventory and issuance reader. */
function fullBundle(options: { mutate?: Record<string, (probe: Report, record: Report) => void>; failed?: string[] } = {}) {
  const drivers: Record<string, unknown> = {};
  const probeReports: ProbeReport[] = [];
  const records: Report[] = [];
  const rows: unknown[] = [];
  const issuances = new Map<string, LaunchIssuanceRecord>();
  for (const id of PHASE1_DRIVER_IDS) {
    const [route, harness, routeItems] = BUNDLE_ROUTES[id]!;
    const requires = { paid: true, routeItems };
    if (options.failed?.includes(id)) {
      const subject = { ...probeGood.subject, driver: id, harness, mode: route, adapterVersion: "1.0.0" };
      const failedControl = { ...clone(probeGood.receipts[0]!), outcome: "fail" as const };
      const payload = { probeId: `gate-2/${id}/${route}`, revision: "r1", subject, outcome: "failed" as const, failedControl, reason: "the executor write was not denied" };
      const probe = { ...payload, evidenceDigest: evidenceDigest(payload) } as ProbeReport;
      probeReports.push(probe);
      drivers[id] = { delivered: true, probe: { state: "failed", reason: "a control failed" }, routes: [
        { route, subject, requires, probeId: probe.probeId, revision: "r1", digest: probe.evidenceDigest, outcome: "failed" }] };
      continue;
    }
    const { probe, record, issuances: own } = genuinePair(id, route, harness, options.mutate?.[id]);
    for (const [k, v] of own) issuances.set(k, v);
    probeReports.push(probe);
    records.push(record);
    if (probe.outcome === "exercised") {
      for (const tool of probe.tools) rows.push({ ...tool, subject: probe.subject, provenance: { probe: probe.probeId, revision: probe.revision, digest: probe.evidenceDigest } });
    }
    drivers[id] = { delivered: true, probe: { state: "observed" }, routes: [
      { route, subject: probe.subject, requires, probeId: probe.probeId, revision: "r1", digest: probe.evidenceDigest, outcome: probe.outcome }] };
  }
  const report = { revision: "r1", drivers } as Report;
  const expected: RouteInventory = reportRouteInventory(report as never);
  report.routeInventoryDigest = routeInventoryDigest(expected);
  return { report, bundle: { probeReports, records, registry: { rows } }, expected, issuanceOf: (d: string) => issuances.get(d) };
}

describe("finalize compares the inventory against the TRUSTED route enumerator first", () => {
  test("a fully linked, genuinely launched bundle verifies against the trusted inventory and the launcher's issuances", () => {
    const { report, bundle, expected, issuanceOf } = fullBundle();
    expect(verifyDriverInventoryEvidence(report as never, bundle, expected, issuanceOf).length).toBe(8);
  });
  test("a coordinated omission of a fallback route, its leg and its artifacts validates as a report but FAILS at finalize", () => {
    const trusted = reportRouteInventory(UNSUPPORTED as never);
    const omitted = clone(UNSUPPORTED);
    omitted.drivers["codex-exec"].routes = omitted.drivers["codex-exec"].routes.filter((r: Report) => r.route !== "app-server");
    gate(omitted, "GATE-2").legs = gate(omitted, "GATE-2").legs.filter((l: Report) => l.name !== "probe:codex-exec/app-server");
    omitted.routeInventoryDigest = routeInventoryDigest(reportRouteInventory(omitted as never));
    const signed = reviewed(omitted);
    expect(errorsOf(signed)).toBe("");
    const empty = { probeReports: [], records: [], registry: { rows: [] } };
    expect(() => verifyDriverInventoryEvidence(signed as never, empty, trusted, () => undefined)).toThrow("driver codex-exec lists 1 route(s); the shipped table has 2");
  });
  test("a substituted route, subject field, requirement, revision or digest fails", () => {
    const { report, bundle, expected, issuanceOf } = fullBundle();
    const renamed = clone(expected) as Report;
    renamed.drivers["hermes"] = [{ ...renamed.drivers["hermes"][0], route: "oneshot", subject: { ...renamed.drivers["hermes"][0].subject, mode: "oneshot" } }];
    expect(() => verifyDriverInventoryEvidence(report as never, bundle, renamed as RouteInventory, issuanceOf)).toThrow("the shipped table lists oneshot");
    const reversioned = clone(expected) as Report;
    reversioned.drivers["copilot"] = [{ ...reversioned.drivers["copilot"][0], subject: { ...reversioned.drivers["copilot"][0].subject, adapterVersion: "9.9.9" } }];
    expect(() => verifyDriverInventoryEvidence(report as never, bundle, reversioned as RouteInventory, issuanceOf)).toThrow("subject adapterVersion differs");
    const free = clone(expected) as Report;
    free.drivers["copilot"] = [{ ...free.drivers["copilot"][0], requires: { paid: false, routeItems: [] } }];
    expect(() => verifyDriverInventoryEvidence(report as never, bundle, free as RouteInventory, issuanceOf)).toThrow("requirements differ from the shipped table");
    expect(() => verifyDriverInventoryEvidence(report as never, bundle, { ...expected, revision: "r0" }, issuanceOf)).toThrow("for another revision");
    expect(() => verifyDriverInventoryEvidence({ ...report, routeInventoryDigest: evidenceDigest({}) } as never, bundle, expected, issuanceOf)).toThrow("differs from the trusted inventory");
  });
  test("a missing record or a registry that omits a tool fails", () => {
    const { report, bundle, expected, issuanceOf } = fullBundle();
    expect(() => verifyDriverInventoryEvidence(report as never, { ...bundle, records: bundle.records.slice(1) }, expected, issuanceOf)).toThrow("has no capability record");
    expect(() => verifyDriverInventoryEvidence(report as never, { ...bundle, registry: { rows: [] } }, expected, issuanceOf)).toThrow();
  });
});

describe("copied controls: a launch binding ties every control to the concrete subject, revision and fresh challenges", () => {
  test("controls copied unchanged under a different subject/revision with every outer digest recomputed are REJECTED", () => {
    // Every route reuses the recording fixture's UNCHANGED bootstrap and control receipts; the
    // outer subject, revision, launch binding and digests are recomputed for each route.
    const copied = (probe: Report, record: Report) => {
      const fixture = clone(probeGood) as Report;
      probe.receipts = fixture.receipts;
      probe.bootstrap = fixture.bootstrap;
      probe.dimensions = fixture.dimensions;
      probe.launch.configurationDigest = fixture.bootstrap.configurationDigest;
      record.executionBoundary = clone(fixture.dimensions.executionBoundary.value);
    };
    const mutate = Object.fromEntries(PHASE1_DRIVER_IDS.map((id) => [id, copied]));
    const { report, bundle, expected, issuanceOf } = fullBundle({ mutate });
    expect(() => verifyDriverInventoryEvidence(report as never, bundle, expected, issuanceOf)).toThrow("the bootstrap is not bound to the launch");
    // Re-pointing the launch at the copied controls' challenge breaks the derivation instead.
    const repointed = (probe: Report, record: Report) => { copied(probe, record); probe.launch.attemptChallenge = probe.bootstrap.challenge; };
    const second = fullBundle({ mutate: { "claude-cli": repointed } });
    expect(() => verifyDriverInventoryEvidence(second.report as never, second.bundle, second.expected, second.issuanceOf))
      .toThrow("the attempt challenge is not derived from this revision, subject and nonce");
  });
  test("a single copied receipt, a reused challenge, a forged issuance or a launch for another route is rejected", () => {
    const foreignReceipt = (probe: Report) => { probe.receipts[0].challenge = "another-route-challenge"; };
    const a = fullBundle({ mutate: { hermes: foreignReceipt } });
    expect(() => verifyDriverInventoryEvidence(a.report as never, a.bundle, a.expected, a.issuanceOf)).toThrow();
    const b = fullBundle();
    expect(() => verifyDriverInventoryEvidence(b.report as never, b.bundle, b.expected, () => undefined)).toThrow("not the launcher's own issuance");
    const wrongRoute = (d: string) => { const r = b.issuanceOf(d); return r && { ...r, route: "another-mode" }; };
    expect(() => verifyDriverInventoryEvidence(b.report as never, b.bundle, b.expected, wrongRoute)).toThrow("not the launcher's own issuance");
    const unbound = (d: string) => { const r = b.issuanceOf(d); return r && { ...r, attemptChallenge: null }; };
    expect(() => verifyDriverInventoryEvidence(b.report as never, b.bundle, b.expected, unbound)).toThrow("not the launcher's own issuance");
    const sameWorkers = (probe: Report) => { probe.launch.workers[1].workerChallenge = probe.launch.workers[0].workerChallenge; };
    const c = fullBundle({ mutate: { opencode: sameWorkers } });
    expect(() => verifyDriverInventoryEvidence(c.report as never, c.bundle, c.expected, c.issuanceOf)).toThrow("fresh, distinct launcher-issued challenges");
  });
});

describe("an exercised GATE-2 route needs an observed boundary, the production bootstrap and its launch binding", () => {
  test("a re-digested, correctly linked pair with the boundary downgraded and the bootstrap removed is rejected", () => {
    const downgrade = (probe: Report, record: Report) => {
      probe.dimensions.executionBoundary = { state: "untested", failureOutcome: "not exercised" };
      delete probe.bootstrap;
      record.states.executionBoundary = "untested";
      record.executionBoundary = { state: "untested" };
      delete record.witnesses.executionBoundary;
    };
    const { probe, record } = genuinePair("claude-cli", "stream", "claude", downgrade);
    expect(validate("probe-report", probe).ok).toBe(true);
    expect(validate("capability-record", record).ok).toBe(true);
    expect(gate2ExercisedError(probe)).toContain("observed execution boundary");
    const { report, bundle, expected, issuanceOf } = fullBundle({ mutate: { "claude-cli": downgrade } });
    expect(() => verifyDriverInventoryEvidence(report as never, bundle, expected, issuanceOf)).toThrow("needs an observed execution boundary");
  });
  test("a pair without its launch binding is not GATE-2 exercised evidence; an intact pair is", () => {
    const { probe, record, issuances } = genuinePair("claude-cli", "stream", "claude");
    expect(gate2ExercisedError(probe, record as never, (d) => issuances.get(d))).toBeUndefined();
    const unlaunched = genuinePair("claude-cli", "stream", "claude", (p) => { delete p.launch; });
    expect(gate2ExercisedError(unlaunched.probe)).toContain("launch binding");
  });
});

// ---- Derived prerequisites and selection scoping ---------------------------------------

describe("derived prerequisites: exercised routes too, and only applicable detected undeclared items withhold", () => {
  test("an exercised PAID route with live-spend consent missing is a failure, never exercised", () => {
    rejects(PASS, (r) => { detection(r, "operator.live-spend-consent").present = false; },
      "probe leg pass is not what the probe-leg rule yields (fail) for a exercised route");
  });
  test("a DECLARED exercised route with a null model pin is a failure", () => {
    rejects(PASS, (r) => {
      r.pins.models.claude.id = null;
      detection(r, "harness.claude.model-pinned").present = false;
    }, "driver claude-cli route stream probe leg pass is not what the probe-leg rule yields (fail)");
  });
  test("an unavailable route naming an incomplete prerequisite list is rejected", () => {
    rejects(UNSUPPORTED, (r) => {
      const route = routeOf(r, "agy-cli", "stream");
      route.prerequisites = route.prerequisites.filter((id: string) => id !== "operator.live-spend-consent");
    }, "names prerequisites other than its derived missing items");
  });
  test("an unrelated vocabulary id cannot withhold a leg", () => {
    rejects(UNSUPPORTED, (r) => {
      detection(r, "operator.harness-provisioning").present = false;
      Object.assign(leg(r, "GATE-3", "git-admin-denied"), { prerequisites: ["operator.harness-provisioning"], reason: "missing prerequisites: operator.harness-provisioning" });
    }, "GATE-3 leg git-admin-denied is withheld on operator.harness-provisioning, which is not applicable to it");
  });
  test("a declared harness with a null pin is a regression, never a withholding", () => {
    const declareClaude = (r: Report) => { r.provisioning.declaration.harnesses = ["claude"]; };
    rejects(UNSUPPORTED, declareClaude, "probe:claude-cli/stream is withheld on the declared item harness.claude.model-pinned (a regression is a failure)");
    accepts(UNSUPPORTED, (r) => {
      declareClaude(r);
      for (const name of ["probe:claude-cli/stream", "probe:acp-generic/claude-agent-acp"]) {
        Object.assign(leg(r, "GATE-2", name), { outcome: "fail", reason: "declared item(s) missing (regression): harness.claude.model-pinned" });
      }
      Object.assign(gate(r, "GATE-2"), { outcome: "fail", reason: "regression" });
      r.aggregateUnsupported = false;
    });
    rejects(UNSUPPORTED, (r) => { detection(r, "harness.claude.model-pinned").present = true; }, "disagrees with the pinned slot for harness.claude.model-pinned");
  });
  test("the bound snapshot must cover the whole vocabulary in canonical order", () => {
    rejects(PASS, (r) => { r.provisioning.detection = r.provisioning.detection.filter((d: Report) => d.id !== "harness.pi.auth"); }, "omits harness.pi.auth");
    rejects(PASS, (r) => { r.provisioning.detection.reverse(); }, "canonical vocabulary order");
    rejects(PASS, (r) => { r.provisioning.declaration.harnesses = ["opencode", "claude"]; }, "harness order");
  });
});

// ---- The codex-native exemption -----------------------------------------------------------

describe("codex-native may be not-applicable only with a decision resting on a verified conformance result", () => {
  const codex = (r: Report) => r.inventory.find((i: Report) => i.name === "codex-native");
  const restamp = (base: Report, fields: Report, key: "decisionDigest" | "resultDigest") => {
    const merged = { ...clone(base), ...fields };
    delete merged[key];
    return { ...merged, [key]: evidenceDigest(merged) };
  };
  test("a missing, rejecting, stale, other-version or placeholder decision reference is refused in the report", () => {
    rejects(PASS, (r) => { delete codex(r).decision; }, "without a pinned-version portable-route decision");
    rejects(PASS, (r) => { codex(r).decision.decision = "portable-rejected"; }, "a portable-rejected decision cannot exempt codex-native");
    rejects(PASS, (r) => { codex(r).decision.revision = "r0"; }, "stale (another revision)");
    rejects(PASS, (r) => { codex(r).decision.codexVersion = "0.0.1"; }, "not established for the pinned Codex version");
    rejects(PASS, (r) => { codex(r).decision.conformanceDigest = "sha-256:" + "0".repeat(64); }, "placeholder digest instead of a conformance result");
    rejects(PASS, (r) => { r.inventory.find((i: Report) => i.name === "hermes").decision = clone(codex(r).decision); }, "only codex-native carries");
  });
  test("the decision verifies only with its conformance result; a suite that never ran or a placeholder digest is rejected", () => {
    expect(verifyCodexPortableDecision(codexDecisionFixture, PASS as never, codexConformanceFixture).decision).toBe("portable-accepted");
    expect(() => verifyCodexPortableDecision(codexDecisionFixture, PASS as never, undefined)).toThrow("malformed codex portable conformance");
    const neverRan = restamp(codexConformanceFixture as Report, { tests: { passed: 0, failed: 0 } }, "resultDigest");
    const reDecided = restamp(codexDecisionFixture as Report, { evidence: { suite: neverRan.suite, digest: neverRan.resultDigest } }, "decisionDigest");
    const neverRanReport = clone(PASS);
    codex(neverRanReport).decision.digest = reDecided.decisionDigest;
    codex(neverRanReport).decision.conformanceDigest = neverRan.resultDigest;
    expect(() => verifyCodexPortableDecision(reDecided, neverRanReport as never, neverRan)).toThrow("ran and passed every test");
    const zero = restamp(codexDecisionFixture as Report, { evidence: { suite: "codex-portable-install-conformance", digest: "sha-256:" + "0".repeat(64) } }, "decisionDigest");
    expect(() => parseCodexPortableDecision(zero)).toThrow("malformed");
    const otherSuite = restamp(codexConformanceFixture as Report, { suite: "a-suite-that-never-ran" }, "resultDigest");
    expect(() => verifyCodexPortableDecision(codexDecisionFixture, PASS as never, otherSuite)).toThrow("does not rest on the bundled conformance result");
    const staleConformance = restamp(codexConformanceFixture as Report, { revision: "r0" }, "resultDigest");
    expect(() => verifyCodexPortableDecision(codexDecisionFixture, PASS as never, staleConformance)).toThrow();
    expect(() => verifyCodexPortableDecision({ ...clone(codexDecisionFixture), codexVersion: "other" }, PASS as never, codexConformanceFixture)).toThrow("digest mismatch");
  });
});

// ---- A correctly reported failed probe ---------------------------------------------------

describe("a correctly linked failed probe is a failure candidate (exit 1), never a structural exit 2", () => {
  test("a complete failure bundle verifies: the failed probe is retained, with no record and no tool rows", () => {
    const { report, bundle, expected, issuanceOf } = fullBundle({ failed: ["copilot"] });
    expect(verifyDriverInventoryEvidence(report as never, bundle, expected, issuanceOf).length).toBe(8);
  });
  test("the failure candidate validates and the runner exit is 1 (with or without a review)", () => {
    const failure = clone(PASS);
    Object.assign(routeOf(failure, "copilot", "json"), { outcome: "failed" });
    failure.drivers.copilot.probe = { state: "failed", reason: "the executor write was not denied" };
    Object.assign(leg(failure, "GATE-2", "probe:copilot/json"), { outcome: "fail", reason: "the route failed a control (a failed probe report is a failure)" });
    Object.assign(gate(failure, "GATE-2"), { outcome: "fail", reason: "a control failed" });
    const { independentVerification: _r, ...candidate } = reviewed(failure);
    expect(validateGateReportCandidate(candidate).ok).toBe(true);
    expect(phase1GateExit(candidate, false)).toBe(1);
    expect(phase1GateExit(candidate, true)).toBe(1);
  });
  test("the exit matrix: structural 2, withheld 3, all-pass 1 without and 0 with an accepted review", () => {
    const candidateOf = (r: Report) => { const { independentVerification: _x, ...c } = clone(r); return c; };
    expect(phase1GateExit(candidateOf(UNSUPPORTED), false)).toBe(3);
    expect(phase1GateExit(candidateOf(PASS), false)).toBe(1);
    expect(phase1GateExit(candidateOf(PASS), true)).toBe(0);
    const tampered = candidateOf(PASS);
    tampered.host = "another-host";
    expect(phase1GateExit(tampered, true)).toBe(2);
  });
});

// ---- Pins and types ------------------------------------------------------------------------

describe("the ACP peer pin keys use own properties only", () => {
  const pins = parsePhase1Pins(PASS.pins);
  test("a covered peer uses its harness's pins; an unmapped name — even an inherited property name — has no pin slot", () => {
    expect(pinKeyOf("acp-generic", "claude-agent-acp")).toBe("claude");
    expect(pinKeyOf("acp-generic", "codex-acp")).toBe("codex");
    expect(pinKeyOf("acp-generic", "some-acp-agent")).toBeUndefined();
    for (const inherited of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
      expect(pinKeyOf("acp-generic", inherited)).toBeUndefined();
      expect(routePinChecks(pins, "acp-generic", inherited)).toMatchObject([{ id: "route.acp-generic.peer", present: false }]);
    }
    expect(routePinChecks(pins, "acp-generic", "claude-agent-acp").map((c) => c.id)).toEqual(["harness.claude.version-pinned", "harness.claude.model-pinned"]);
  });
  test("route lists carry the pin-key harness; an uncovered peer is not enumerable", () => {
    const peer = { paid: true, routeItems: ["route.acp-generic.peer"] as never };
    const entry = (driver: string, route: string, harness: string, requires: unknown = peer) =>
      ({ route, primary: true, subject: { driver: driver as never, harness, mode: route, adapterVersion: "1" }, requires: requires as never });
    expect(() => checkRouteList("acp-generic", [entry("acp-generic", "claude-agent-acp", "claude")])).not.toThrow();
    expect(() => checkRouteList("acp-generic", [entry("acp-generic", "claude-agent-acp", "codex")])).toThrow("must carry harness claude");
    expect(() => checkRouteList("acp-generic", [entry("acp-generic", "some-acp-agent", "some-acp-agent")])).toThrow("outside the covered peers");
    expect(() => checkRouteList("acp-generic", [entry("acp-generic", "constructor", "claude")])).toThrow("outside the covered peers");
    expect(() => checkRouteList("hermes", [entry("hermes", "hermes-acp", "hermes-cli", { paid: true, routeItems: [] })])).toThrow("must carry harness hermes");
  });
});

describe("phase-specific review types (compile-time; Phase-0 JSON unchanged)", () => {
  test("each phase pins its own review shape", () => {
    // These assignments are checked by `tsc --noEmit` (the workspace typecheck gate).
    function typeChecks(p1: Phase1GateReport, p0: Phase0ReviewedGateReport, r0: Phase0ReviewRecord, r1: Phase1ReviewRecord) {
      // @ts-expect-error a Phase-1 report cannot carry the legacy Phase-0 review
      const legacyOnPhase1: Phase1GateReport = { ...p1, independentVerification: r0 };
      // @ts-expect-error a Phase-0 report cannot carry the Phase-1 review
      const phase1OnPhase0: Phase0ReviewedGateReport = { ...p0, independentVerification: r1 };
      const ok1: Phase1GateReport = { ...p1, independentVerification: r1 };
      const ok0: Phase0ReviewedGateReport = { ...p0, independentVerification: r0 };
      return [legacyOnPhase1, phase1OnPhase0, ok1, ok0];
    }
    expect(typeof typeChecks).toBe("function");
    expect(validate("gate-report", loadFixture("gate-report", "good")).ok).toBe(true);
  });
});

// ---- Finalize: GATE-3 references against genuine probe reports ----------------------------

describe("finalize verifies every GATE-3 reference against its genuine probe report and every artifact through its verifier", () => {
  test("a confinement reference binds the route's production bootstrap and its two workers", () => {
    const { probe, issuances } = genuinePair("claude-cli", "stream", "claude");
    const boot = (probe as Report).bootstrap;
    const artifact = { mechanism: "git-admin-denied", deniedWrites: 2 };
    const report = {
      revision: "r1",
      gates: [{ id: "GATE-3", outcome: "pass", evidenceLevel: "local-verified", legs: [{
        name: "git-admin-denied", kind: "real", outcome: "pass", evidence: [
          { kind: "confinement", driver: "claude-cli", route: "stream", probeId: probe.probeId, digest: probe.evidenceDigest,
            principals: boot.workers.map((w: Report) => w.workerIdentity), bootstrapDigest: evidenceDigest(boot) },
          { kind: "artifact", mechanism: "git-admin-denied", path: "suites/gate-3/r1/git-admin-denied.json", digest: evidenceDigest(artifact), source: "production" },
        ] }] }],
    } as Report;
    const verifiers = Object.fromEntries(REQUIRED_REAL_LEGS.map((name) => [name, () => undefined])) as unknown as LegArtifactVerifiers;
    const bundle = { probeReports: [probe], artifact: (path: string) => (path === "suites/gate-3/r1/git-admin-denied.json" ? artifact : undefined) };
    const issuanceOf = (d: string) => issuances.get(d);
    expect(() => verifyLegEvidence(report as never, bundle, verifiers, issuanceOf)).not.toThrow();
    expect(() => verifyLegEvidence(report as never, bundle, verifiers, () => undefined)).toThrow("not the launcher's own issuance");
    expect(() => verifyLegEvidence(report as never, bundle, { ...verifiers, "git-admin-denied": () => "the observer saw a write" }, issuanceOf)).toThrow("does not establish the leg");
    const { ["git-admin-denied"]: _omit, ...partial } = verifiers;
    expect(() => verifyLegEvidence(report as never, bundle, partial as LegArtifactVerifiers, issuanceOf)).toThrow("has no injected verifier");
    expect(() => verifyLegEvidence(report as never, { ...bundle, artifact: () => ({ mechanism: "git-admin-denied", deniedWrites: 1 }) }, verifiers, issuanceOf)).toThrow("digest mismatch");
    const samePrincipal = clone(report);
    samePrincipal.gates[0].legs[0].evidence[0].principals = ["first", "first"];
    expect(() => verifyLegEvidence(samePrincipal as never, bundle, verifiers, issuanceOf)).toThrow("principals are not the bootstrap's two workers");
  });
});
