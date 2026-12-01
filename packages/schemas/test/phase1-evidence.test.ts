// Contract tests for the evidence-binding rework of the Phase-1 gate contract (the
// cross-model contract review: a LABEL must never stand in for EVIDENCE). Each
// describe block closes one review finding and carries the test that fails on the
// laundering it closes:
//   B1 review independence (trusted receipt + injected verifier + producer trailers)
//   B2 GATE-3 real passes bound to verifiable evidence
//   M1 the trusted route inventory at finalize
//   M2 an exercised GATE-2 route needs an observed boundary and the production bootstrap
//   M3 applicable, detected, undeclared prerequisites under a bound declaration
//   M5 the codex-native exemption decision
//   m1 the ACP peer pin keys; m2 phase-specific review types
import { describe, expect, test } from "bun:test";
import {
  checkRouteList, evidenceDigest, formatErrors, gate2ExercisedError, loadFixture, mintReviewReceipt, parseCodexPortableDecision,
  parseProducerBackfill, pinKeyOf, probeLegOf, producerFamiliesFromTrailers, reportRouteInventory, reviewDecision, routeInventoryDigest,
  routePinChecks, parsePhase1Pins, validate, verifyCodexPortableDecision, verifyDriverInventoryEvidence, verifyLegEvidence,
  PHASE1_DRIVER_IDS, REQUIRED_REAL_LEGS,
  type LegArtifactVerifiers, type ModelFamily, type Phase0ReviewedGateReport, type Phase0ReviewRecord, type Phase1GateReport,
  type Phase1ReviewRecord, type ProbeReport, type ReviewVerification, type RouteInventory,
} from "../src/index.ts";
import passFixture from "../test-fixtures/gate-report/phase1.json";
import unsupportedFixture from "../test-fixtures/gate-report/phase1-unsupported.json";
import receiptFixture from "../test-fixtures/gate-report/phase1-review-receipt.json";
import codexDecisionFixture from "../test-fixtures/gate-report/phase1-codex-decision.json";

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

// ---- B1 -------------------------------------------------------------------------------

describe("B1 review independence: a trusted receipt, an injected verifier, derived producer families", () => {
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

  test("a receipt-bound, verified, third-family pass is accepted and yields exactly the report's review record", () => {
    const decision = decide(receiptFixture, verified(receiptFixture));
    expect(decision.accepted).toBe(true);
    if (decision.accepted) expect(decision.record).toEqual(PASS.independentVerification);
  });
  test("a self-asserted identity is refused even when its family fields match", () => {
    // The family fields agree with each other, but the model resolves to nothing.
    const selfAsserted = mintReviewReceipt({ ...stripReceipt(receiptFixture), observedModel: "self-asserted-reviewer" });
    expect(decide(selfAsserted, verified(selfAsserted))).toMatchObject({ accepted: false, rejection: "review-family-unknown" });
    // The verifier cannot find the reviewing turn in the runtime record.
    expect(decide(receiptFixture, { verified: false, reason: "no journaled settlement" })).toMatchObject({ accepted: false, rejection: "review-unverified" });
    expect(decide(receiptFixture, undefined)).toMatchObject({ accepted: false, rejection: "review-unverified" });
    // The runtime recorded another model than the receipt claims.
    expect(decide(receiptFixture, { ...verified(receiptFixture), observedModel: "openai-model-x" } as ReviewVerification))
      .toMatchObject({ accepted: false, rejection: "review-observation-mismatch" });
    // The model resolves to a different family than the receipt claims.
    const misfamily = mintReviewReceipt({ ...stripReceipt(receiptFixture), observedFamily: "google" });
    expect(decide(misfamily, verified(misfamily))).toMatchObject({ accepted: false, rejection: "review-family-mismatch" });
  });
  test("an omitted producer family cannot widen independence: the set comes from the trailers", () => {
    expect(producers).toEqual(["anthropic", "openai"]);
    const openaiReview = mintReviewReceipt({ ...stripReceipt(receiptFixture), observedModel: "openai-model-x", observedFamily: "openai" });
    expect(decide(openaiReview, verified(openaiReview))).toMatchObject({ accepted: false, rejection: "review-same-family" });
    // A commit with no trailer and no attested backfill makes the set unknown (fail closed).
    expect(() => producerFamiliesFromTrailers([...commits, { commit: commit(3), message: "chore: unattested" }], []))
      .toThrow("the producer set is unknown");
    // The attested backfill covers a pre-trailer commit, and its families join the set.
    const backfill = parseProducerBackfill(JSON.stringify([{ commit: commit(3), families: ["anthropic", "openai"] }]));
    expect(producerFamiliesFromTrailers([{ commit: commit(3), message: "old" }], backfill)).toEqual(["anthropic", "openai"]);
    expect(() => producerFamiliesFromTrailers([{ commit: commit(4), message: "x\n\nProduced-By-Family: made-up\n" }], [])).toThrow("unknown producer family");
    expect(() => parseProducerBackfill(JSON.stringify([{ commit: "abc", families: ["anthropic"] }]))).toThrow();
  });
  test("a stale revision or digest binding and a failed verdict are refused, each with its own code", () => {
    const stale = mintReviewReceipt({ ...stripReceipt(receiptFixture), candidate: { revision: "r0", evidenceDigest: candidate.evidenceDigest } });
    expect(decide(stale, verified(stale))).toMatchObject({ rejection: "review-stale-revision" });
    const other = mintReviewReceipt({ ...stripReceipt(receiptFixture), candidate: { revision: candidate.revision, evidenceDigest: evidenceDigest({ other: true }) } });
    expect(decide(other, verified(other))).toMatchObject({ rejection: "review-stale-digest" });
    const failed = mintReviewReceipt({ ...stripReceipt(receiptFixture), verdict: "fail" });
    expect(decide(failed, verified(failed))).toMatchObject({ rejection: "review-failed-verdict" });
    const tampered = { ...clone(receiptFixture), verdict: "pass", observedModel: "third-family-reviewer-model-02" };
    expect(decide(tampered, verified(tampered))).toMatchObject({ rejection: "review-malformed" });
    expect(decide(undefined, undefined)).toMatchObject({ rejection: "review-absent" });
  });
  test("the report's review record must name its receipt", () => {
    rejects(PASS, (r) => { delete r.independentVerification.receiptDigest; });
  });
});

function stripReceipt(receipt: Report): any {
  const { format: _f, receiptDigest: _d, ...rest } = clone(receipt);
  return rest;
}

// ---- B2 -------------------------------------------------------------------------------

describe("B2 a required real GATE-3 pass is bound to verifiable evidence", () => {
  test("the withheld exemplar with GATE-3 flipped to pass FAILS: no exercised route can back it", () => {
    rejects(UNSUPPORTED, (r) => {
      const g3 = gate(r, "GATE-3");
      for (const l of g3.legs) if (l.outcome === "unsupported") { l.outcome = "pass"; delete l.prerequisites; delete l.reason; }
      g3.outcome = "pass"; delete g3.reason;
    }, "carries no evidence: a real label alone never passes");
    // Copying the all-pass report's evidence does not help: its routes are not exercised here.
    rejects(UNSUPPORTED, (r) => {
      const g3 = gate(r, "GATE-3");
      g3.legs = clone(gate(PASS, "GATE-3").legs);
      g3.outcome = "pass"; delete g3.reason;
    }, "which is not an exercised GATE-2 route of this report");
  });
  test("a real pass without evidence, or a relabelled rehearsal, never counts", () => {
    rejects(PASS, (r) => { delete leg(r, "GATE-3", "writers-two-harnesses").evidence; }, "writers-two-harnesses carries no evidence");
    // A rehearsal relabelled as the real leg: it has no production artifact of the leg's mechanism.
    rejects(PASS, (r) => {
      const g3 = gate(r, "GATE-3");
      g3.legs = g3.legs.filter((l: Report) => l.name !== "exact-two-commit-merge");
      g3.legs.push({ name: "exact-two-commit-merge", kind: "real", outcome: "pass", evidence: clone(leg(r, "GATE-3", "writers-two-harnesses").evidence) });
    }, "exact-two-commit-merge needs its own production artifact");
    rejects(PASS, (r) => { leg(r, "GATE-3", "detached-client-cli").evidence[0].source = "recording"; });
    rejects(PASS, (r) => { leg(r, "GATE-3", "detached-client-cli").evidence[0].path = "suites/gate-3/r0/detached-client-cli.json"; }, "needs its own production artifact");
  });
  test("same-principal confinement evidence is refused", () => {
    rejects(PASS, (r) => { leg(r, "GATE-3", "git-admin-denied").evidence[0].principals = ["afw-worker-a", "AFW-WORKER-A"]; }, "the workers must be distinct principals");
    rejects(PASS, (r) => { leg(r, "GATE-3", "git-admin-denied").evidence = [leg(r, "GATE-3", "git-admin-denied").evidence[1]]; }, "needs a production-bootstrap confinement reference");
  });
  test("writers need two exercised routes on distinct harnesses (one selected pair); cross-model needs distinct models", () => {
    const sameHarness = (r: Report) => {
      const claudePeer = r.drivers["acp-generic"].routes[0];
      return { kind: "probe-route", driver: "acp-generic", route: claudePeer.route, probeId: claudePeer.probeId, digest: claudePeer.digest };
    };
    rejects(PASS, (r) => { leg(r, "GATE-3", "writers-two-harnesses").evidence[2] = sameHarness(r); }, "needs routes on two distinct harnesses");
    rejects(PASS, (r) => {
      const ev = leg(r, "GATE-3", "negative-writers").evidence;
      const opencode = r.drivers.opencode.routes[0];
      ev[2] = { kind: "probe-route", driver: "opencode", route: opencode.route, probeId: opencode.probeId, digest: opencode.digest };
    }, "uses another route pair than the other writer legs");
    rejects(PASS, (r) => { leg(r, "GATE-3", "cross-model-live").evidence[2] = sameHarness(r); }, "needs routes of two distinct models");
    rejects(PASS, (r) => { leg(r, "GATE-3", "writers-two-harnesses").evidence.splice(2, 1); }, "needs exactly two distinct exercised GATE-2 routes");
  });
  test("finalize verifies every reference against the bundled probe report and every artifact through its injected verifier", () => {
    const { probe } = exercisedPair("claude-cli", "stream", "claude");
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
    expect(() => verifyLegEvidence(report as never, bundle, verifiers)).not.toThrow();
    expect(() => verifyLegEvidence(report as never, bundle, { ...verifiers, "git-admin-denied": () => "the observer saw a write" })).toThrow("does not establish the leg");
    const { ["git-admin-denied"]: _omit, ...partial } = verifiers;
    expect(() => verifyLegEvidence(report as never, bundle, partial as LegArtifactVerifiers)).toThrow("has no injected verifier");
    expect(() => verifyLegEvidence(report as never, { ...bundle, artifact: () => ({ mechanism: "git-admin-denied", deniedWrites: 1 }) }, verifiers)).toThrow("digest mismatch");
    const samePrincipal = clone(report);
    samePrincipal.gates[0].legs[0].evidence[0].principals = ["first", "first"];
    expect(() => verifyLegEvidence(samePrincipal as never, bundle, verifiers)).toThrow("principals are not the bootstrap's two workers");
    const otherBoot = clone(report);
    otherBoot.gates[0].legs[0].evidence[0].bootstrapDigest = evidenceDigest({ another: "bootstrap" });
    expect(() => verifyLegEvidence(otherBoot as never, bundle, verifiers)).toThrow("does not bind the route's production bootstrap");
  });
});

// ---- M1 / M2: the GATE-2 bundle at finalize ---------------------------------------------

const probeGood = loadFixture("probe-report", "good") as ProbeReport & Report;
const recordGood = loadFixture("capability-record", "good") as Report;

/** A correctly linked exercised pair (probe report + derived record) for one route, re-digested. */
function exercisedPair(driver: string, route: string, harness: string, mutate?: (probe: Report, record: Report) => void): { probe: ProbeReport; record: Report } {
  const subject = { ...probeGood.subject, driver, harness, mode: route, adapterVersion: "1.0.0" };
  const probe = clone(probeGood) as Report;
  probe.subject = subject;
  probe.revision = "r1";
  probe.probeId = `gate-2/${driver}/${route}`;
  const record = clone(recordGood);
  Object.assign(record, subject);
  mutate?.(probe, record);
  const { evidenceDigest: _old, ...payload } = probe;
  probe.evidenceDigest = evidenceDigest(payload);
  record.probeReportRef = { probeId: probe.probeId, revision: "r1", digest: probe.evidenceDigest };
  return { probe: probe as ProbeReport, record };
}

const BUNDLE_ROUTES: Record<string, [string, string]> = {
  "claude-cli": ["stream", "claude"], "codex-exec": ["exec", "codex"], "agy-cli": ["stream", "agy"], opencode: ["acp", "opencode"],
  "pi-rpc": ["rpc", "pi"], hermes: ["acp", "hermes"], copilot: ["json", "copilot"], "acp-generic": ["claude-agent-acp", "claude"],
};

/** A whole driver inventory where every driver has one exercised route, with its bundle and the trusted inventory. */
function fullBundle(mutateClaude?: (probe: Report, record: Report) => void) {
  const drivers: Record<string, unknown> = {};
  const probeReports: ProbeReport[] = [];
  const records: Report[] = [];
  const rows: unknown[] = [];
  for (const id of PHASE1_DRIVER_IDS) {
    const [route, harness] = BUNDLE_ROUTES[id]!;
    const { probe, record } = exercisedPair(id, route, harness, id === "claude-cli" ? mutateClaude : undefined);
    probeReports.push(probe);
    records.push(record);
    if (probe.outcome === "exercised") {
      for (const tool of probe.tools) rows.push({ ...tool, subject: probe.subject, provenance: { probe: probe.probeId, revision: probe.revision, digest: probe.evidenceDigest } });
    }
    drivers[id] = { delivered: true, probe: { state: "observed" }, routes: [
      { route, subject: probe.subject, probeId: probe.probeId, revision: "r1", digest: probe.evidenceDigest, outcome: probe.outcome }] };
  }
  const report = { revision: "r1", drivers } as Report;
  const expected: RouteInventory = reportRouteInventory(report as never);
  report.routeInventoryDigest = routeInventoryDigest(expected);
  return { report, bundle: { probeReports, records, registry: { rows } }, expected };
}

describe("M1 finalize compares the inventory against the TRUSTED route enumerator first", () => {
  test("a fully linked bundle verifies against the trusted inventory", () => {
    const { report, bundle, expected } = fullBundle();
    expect(verifyDriverInventoryEvidence(report as never, bundle, expected).length).toBe(8);
  });
  test("a coordinated omission of a fallback route, its leg and its artifacts validates as a report but FAILS at finalize", () => {
    const trusted = reportRouteInventory(UNSUPPORTED as never);
    const omitted = clone(UNSUPPORTED);
    omitted.drivers["codex-exec"].routes = omitted.drivers["codex-exec"].routes.filter((r: Report) => r.route !== "app-server");
    gate(omitted, "GATE-2").legs = gate(omitted, "GATE-2").legs.filter((l: Report) => l.name !== "probe:codex-exec/app-server");
    omitted.routeInventoryDigest = routeInventoryDigest(reportRouteInventory(omitted as never));
    const signed = reviewed(omitted);
    expect(errorsOf(signed)).toBe(""); // self-consistent: the report alone cannot see the omission
    const empty = { probeReports: [], records: [], registry: { rows: [] } };
    expect(() => verifyDriverInventoryEvidence(signed as never, empty, trusted)).toThrow("driver codex-exec lists 1 route(s); the shipped table has 2");
  });
  test("a substituted route, a substituted table-owned subject field, another revision or another digest fails", () => {
    const { report, bundle, expected } = fullBundle();
    const renamed = clone(expected) as Report;
    renamed.drivers["hermes"] = [{ ...renamed.drivers["hermes"][0], route: "oneshot", subject: { ...renamed.drivers["hermes"][0].subject, mode: "oneshot" } }];
    expect(() => verifyDriverInventoryEvidence(report as never, bundle, renamed as RouteInventory)).toThrow("the shipped table lists oneshot");
    const remoded = clone(expected) as Report;
    remoded.drivers["copilot"] = [{ ...remoded.drivers["copilot"][0], subject: { ...remoded.drivers["copilot"][0].subject, adapterVersion: "9.9.9" } }];
    expect(() => verifyDriverInventoryEvidence(report as never, bundle, remoded as RouteInventory)).toThrow("subject adapterVersion differs");
    expect(() => verifyDriverInventoryEvidence(report as never, bundle, { ...expected, revision: "r0" })).toThrow("for another revision");
    expect(() => verifyDriverInventoryEvidence({ ...report, routeInventoryDigest: evidenceDigest({}) } as never, bundle, expected)).toThrow("differs from the trusted inventory");
  });
  test("a missing record, an extra record or a registry that omits a tool fails", () => {
    const { report, bundle, expected } = fullBundle();
    expect(() => verifyDriverInventoryEvidence(report as never, { ...bundle, records: bundle.records.slice(1) }, expected)).toThrow("has no capability record");
    expect(() => verifyDriverInventoryEvidence(report as never, { ...bundle, registry: { rows: [] } }, expected)).toThrow();
  });
});

describe("M2 an exercised GATE-2 route needs an observed boundary and the verified production bootstrap", () => {
  test("a re-digested, correctly linked pair with the boundary downgraded and the bootstrap removed is rejected", () => {
    const downgrade = (probe: Report, record: Report) => {
      probe.dimensions.executionBoundary = { state: "untested", failureOutcome: "not exercised" };
      delete probe.bootstrap;
      record.states.executionBoundary = "untested";
      record.executionBoundary = { state: "untested" };
      delete record.witnesses.executionBoundary;
    };
    const { probe, record } = exercisedPair("claude-cli", "stream", "claude", downgrade);
    // The pair itself is valid and linked…
    expect(validate("probe-report", probe).ok).toBe(true);
    expect(validate("capability-record", record).ok).toBe(true);
    // …but it is not GATE-2 exercised evidence.
    expect(gate2ExercisedError(probe)).toContain("observed execution boundary");
    const { report, bundle, expected } = fullBundle(downgrade);
    expect(() => verifyDriverInventoryEvidence(report as never, bundle, expected)).toThrow("needs an observed execution boundary");
  });
  test("an intact exercised pair is GATE-2 evidence", () => {
    const { probe, record } = exercisedPair("claude-cli", "stream", "claude");
    expect(gate2ExercisedError(probe, record as never)).toBeUndefined();
  });
});

// ---- M3 -------------------------------------------------------------------------------

describe("M3 only an applicable, detected, undeclared missing item withholds a leg (bound declaration)", () => {
  test("an unrelated vocabulary id cannot withhold a leg", () => {
    rejects(UNSUPPORTED, (r) => {
      detection(r, "operator.harness-provisioning").present = false;
      const l = leg(r, "GATE-3", "git-admin-denied");
      l.prerequisites = ["operator.harness-provisioning"];
      l.reason = "missing prerequisites: operator.harness-provisioning";
    }, "GATE-3 leg git-admin-denied is withheld on operator.harness-provisioning, which is not applicable to it");
  });
  test("a declared harness with a null pin is a missing item and a regression, never a withholding", () => {
    // Declare claude in today's exemplar: its model pin is null, so its routes FAIL.
    const declareClaude = (r: Report) => { r.provisioning.declaration.harnesses = ["claude"]; };
    rejects(UNSUPPORTED, declareClaude, "probe:claude-cli/stream is withheld on the declared item harness.claude.model-pinned (a regression is a failure)");
    accepts(UNSUPPORTED, (r) => {
      declareClaude(r);
      for (const name of ["probe:claude-cli/stream", "probe:acp-generic/claude-agent-acp"]) {
        const l = leg(r, "GATE-2", name);
        l.outcome = "fail";
        l.reason = "declared item(s) missing (regression): harness.claude.model-pinned";
      }
      gate(r, "GATE-2").outcome = "fail";
      gate(r, "GATE-2").reason = "regression";
      r.aggregateUnsupported = false;
    });
    // The detection must agree with the pinned slots it was derived from.
    rejects(UNSUPPORTED, (r) => { detection(r, "harness.claude.model-pinned").present = true; }, "disagrees with the pinned slot for harness.claude.model-pinned");
  });
  test("an otherwise-ready undeclared PAID route missing only live-spend consent is withheld, never a pass", () => {
    const route = { route: "json", outcome: "unavailable" as const, prerequisites: ["operator.live-spend-consent" as const], subject: { driver: "copilot", harness: "copilot" } };
    expect(probeLegOf(route, { items: [], harnesses: [] }, true))
      .toEqual({ name: "probe:copilot/json", kind: "real", outcome: "unsupported", reason: "missing prerequisites: operator.live-spend-consent", prerequisites: ["operator.live-spend-consent"] });
    const consentMissing = (r: Report) => {
      detection(r, "operator.live-spend-consent").present = false;
      Object.assign(r.drivers.copilot.routes[0], { outcome: "unavailable", prerequisites: ["operator.live-spend-consent"] });
      r.drivers.copilot.probe = { state: "unsupported", reason: "missing prerequisites: operator.live-spend-consent" };
    };
    rejects(PASS, consentMissing, "copilot route json probe leg pass is not what the probe-leg rule yields (unsupported)");
    accepts(PASS, (r) => {
      consentMissing(r);
      Object.assign(leg(r, "GATE-2", "probe:copilot/json"), { outcome: "unsupported", prerequisites: ["operator.live-spend-consent"], reason: "missing prerequisites: operator.live-spend-consent" });
      Object.assign(gate(r, "GATE-2"), { outcome: "unsupported", reason: "consent" });
      // The GATE-3 legs that referenced no copilot route are unaffected.
      r.aggregateUnsupported = true;
    });
  });
  test("the bound snapshot must be complete and its declared items detected", () => {
    rejects(PASS, (r) => { r.provisioning.detection = r.provisioning.detection.filter((d: Report) => d.id !== "harness.pi.model-pinned"); }, "omits harness.pi.model-pinned");
    rejects(PASS, (r) => { r.provisioning.detection.reverse(); }, "canonical vocabulary order");
    rejects(PASS, (r) => { r.provisioning.declaration.harnesses = ["opencode", "claude"]; }, "harness order");
  });
});

// ---- M5 -------------------------------------------------------------------------------

describe("M5 codex-native may be not-applicable only with a verified pinned-version portable-route decision", () => {
  const codex = (r: Report) => r.inventory.find((i: Report) => i.name === "codex-native");
  test("a missing, rejecting, stale or other-version decision is refused in the report", () => {
    rejects(PASS, (r) => { delete codex(r).decision; }, "without a pinned-version portable-route decision");
    rejects(PASS, (r) => { codex(r).decision.decision = "portable-rejected"; }, "a portable-rejected decision cannot exempt codex-native");
    rejects(PASS, (r) => { codex(r).decision.revision = "r0"; }, "stale (another revision)");
    rejects(PASS, (r) => { codex(r).decision.codexVersion = "0.0.1"; }, "not established for the pinned Codex version");
    rejects(PASS, (r) => { r.inventory.find((i: Report) => i.name === "hermes").decision = clone(codex(r).decision); }, "only codex-native carries");
    // A rejecting decision makes codex-native a deliverable: implemented and validated it passes.
    accepts(PASS, (r) => { Object.assign(codex(r), { decision: { ...codex(r).decision, decision: "portable-rejected" }, implemented: true, offlineValidated: true, liveProvisioning: "provisioned" }); });
  });
  test("the bundled decision artifact verifies; a tampered, stale or rejecting artifact fails", () => {
    expect(verifyCodexPortableDecision(codexDecisionFixture, PASS as never).decision).toBe("portable-accepted");
    expect(() => verifyCodexPortableDecision({ ...clone(codexDecisionFixture), codexVersion: "other" }, PASS as never)).toThrow("digest mismatch");
    const restamp = (fields: Report) => {
      const { decisionDigest: _d, ...rest } = { ...clone(codexDecisionFixture), ...fields };
      return { ...rest, decisionDigest: evidenceDigest(rest) };
    };
    expect(() => verifyCodexPortableDecision(restamp({ revision: "r0" }), PASS as never)).toThrow("differs from the inventory reference");
    expect(() => verifyCodexPortableDecision(restamp({ decision: "portable-rejected" }), PASS as never)).toThrow("differs from the inventory reference");
    expect(() => parseCodexPortableDecision({ ...clone(codexDecisionFixture), extra: 1 })).toThrow("malformed");
  });
});

// ---- m1 / m2 --------------------------------------------------------------------------

describe("m1 the ACP peer pin keys", () => {
  const pins = parsePhase1Pins(PASS.pins);
  test("a covered peer uses its harness's pins; an uncovered peer has no pin slot", () => {
    expect(pinKeyOf("acp-generic", "claude-agent-acp")).toBe("claude");
    expect(pinKeyOf("acp-generic", "codex-acp")).toBe("codex");
    expect(pinKeyOf("acp-generic", "some-acp-agent")).toBeUndefined();
    expect(pinKeyOf("hermes", "hermes-oneshot")).toBe("hermes");
    expect(routePinChecks(pins, "acp-generic", "claude-agent-acp").map((c) => c.id)).toEqual(["harness.claude.version-pinned", "harness.claude.model-pinned"]);
    expect(routePinChecks(pins, "acp-generic", "some-acp-agent")).toMatchObject([{ id: "route.acp-generic.peer", present: false }]);
  });
  test("route lists carry the pin-key harness", () => {
    const entry = (driver: string, route: string, harness: string) => ({ route, primary: true, subject: { driver, harness, mode: route, adapterVersion: "1" } });
    expect(() => checkRouteList("acp-generic", [entry("acp-generic", "claude-agent-acp", "claude")])).not.toThrow();
    expect(() => checkRouteList("acp-generic", [entry("acp-generic", "claude-agent-acp", "codex")])).toThrow("must carry harness claude");
    expect(() => checkRouteList("acp-generic", [entry("acp-generic", "some-acp-agent", "claude")])).toThrow("no harness id");
    expect(() => checkRouteList("acp-generic", [entry("acp-generic", "some-acp-agent", "some-acp-agent")])).not.toThrow();
    expect(() => checkRouteList("hermes", [entry("hermes", "hermes-acp", "hermes-cli")])).toThrow("must carry harness hermes");
  });
});

describe("m2 phase-specific review types (compile-time; Phase-0 JSON unchanged)", () => {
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
