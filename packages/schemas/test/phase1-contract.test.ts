// Contract tests for the tightened Phase-1 gate report and its vocabulary (plan
// phase-1-wave-6-7 section 3, deliverables 1, 2 and 5; spec 15.4). Each rule has a
// known-good instance (the committed fixtures) and a known-bad mutation that is
// re-digested so ONLY the targeted rule can reject it. The Phase-0 shape is locked
// byte-for-byte.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  canonicalPrerequisites, classifyProvisioning, declaredItems, decodeIpcFrame, deriveDriverState, encodeIpcFrame,
  evidenceDigest, formatErrors, formatPrerequisiteReason, inventoryTagsOf, IPC_PROTOCOL, isCanonicalPrerequisiteList,
  isIpcMergeParams, isMergeDestination, LEG_KINDS, loadFixture, loadSchema, mergeProvisioningReports, MODEL_FAMILIES,
  MUST_DELIVER_INVENTORY, parseIpcMergeParams, parseIpcMergeReply, parseProvisioningDeclaration, PHASE1_DRIVER_IDS,
  PHASE1_INVENTORY_ITEMS, prerequisiteStateOf, PROVISIONING_ITEM_IDS, readProvisioningDeclaration, REQUIRED_LEGS,
  REQUIRED_REAL_LEGS, validate, validateGateReportCandidate, validateGateReportCandidateShape, verifyDriverInventoryEvidence,
  probeLegOf, probeLegAdmissible, checkRouteList, routeSubject, routeHarness, declaredRegressions, ROUTE_NAME_PATTERN,
  routeRequiredItems, routeMissingItems,
  HARNESS_TURN_FAILURE_REASONS, HARNESS_TURN_ROUTE_CONDITIONS, isHarnessTurnOutcome, RUNNER_PROVISIONING_ITEMS, TURN_PROVISIONING_ITEMS,
  type ProvisioningItemId, type ProbeLegRoute, type ProvisioningSnapshot, type RouteEntry, type LegRecord, type HarnessId,
} from "../src/index.ts";
import passFixture from "../test-fixtures/gate-report/phase1.json";
import unsupportedFixture from "../test-fixtures/gate-report/phase1-unsupported.json";
import { fullBundle } from "./_phase1-evidence.ts";

type Report = Record<string, any>;

const clone = <T>(value: T): T => structuredClone(value);

/** Re-bind the evidence digest and the review to the mutated report. */
function reviewed(report: Report): Report {
  const { independentVerification, evidenceDigest: _previous, ...evidence } = report;
  const digest = evidenceDigest(evidence);
  return { ...report, evidenceDigest: digest, independentVerification: { ...independentVerification, boundEvidenceDigest: digest } };
}
function gate(report: Report, id: string): Report {
  return report.gates.find((g: Report) => g.id === id);
}
function leg(report: Report, id: string, name: string): Report {
  return gate(report, id).legs.find((l: Report) => l.name === name);
}
function errorsOf(report: Report): string {
  const result = validate("gate-report", report);
  return result.ok ? "" : formatErrors(result.errors);
}
/** The mutation is rejected, and (for a semantic rule) for the named reason. */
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

const PASS = passFixture as Report;
const UNSUPPORTED = unsupportedFixture as Report;
const OS_ITEMS: ProvisioningItemId[] = ["os.worker-accounts", "os.worker-sids", "os.worker-credential-refs", "os.process-creation-right", "os.egress-rule-group", "os.run-registry-protected", "os.issuance-store-protected"];

describe("the Phase-0 report shape is preserved byte-for-byte", () => {
  test("the Phase-0 branch, its check and its review definitions are unchanged", () => {
    const schema = loadSchema("gate-report") as { $defs: Record<string, unknown> };
    const defs = schema.$defs;
    // Fingerprint of the definitions as committed before the Phase-1 tightening.
    expect(evidenceDigest({ phase0: defs.phase0, phase0Check: defs.phase0Check, independentVerification: defs.independentVerification }))
      .toBe("sha-256:1a780f9492390c0a6e5e4e8af41f9a42479a1cccdd0bb4a8bb78faceff803415");
  });
  test("Phase-0 reports still validate, with or without the explicit discriminator, with any family string", () => {
    const good = loadFixture("gate-report", "good") as Report;
    expect(validate("gate-report", good).ok).toBe(true);
    expect(validate("gate-report", { ...good, phase: "phase-0" }).ok).toBe(true);
    expect(validate("gate-report", loadFixture("gate-report", "bad")).ok).toBe(false);
  });
  test("a Phase-0 report cannot carry the Phase-1 review shape, and vice versa", () => {
    const good = loadFixture("gate-report", "good") as Report;
    expect(validate("gate-report", { ...good, independentVerification: PASS.independentVerification }).ok).toBe(false);
    rejects(PASS, (r) => { r.independentVerification = clone(good.independentVerification); });
  });
});

describe("the Phase-1 fixtures validate", () => {
  test("the all-pass report and the honest exit-3 exemplar are valid", () => {
    expect(errorsOf(PASS)).toBe("");
    expect(errorsOf(UNSUPPORTED)).toBe("");
    expect(UNSUPPORTED.aggregateUnsupported).toBe(true);
    expect(gate(UNSUPPORTED, "GATE-2").outcome).toBe("unsupported");
    expect(gate(UNSUPPORTED, "GATE-3").outcome).toBe("unsupported");
  });
});

describe("Phase-1 gates are built from kinded legs", () => {
  test("legs are required and non-empty", () => {
    rejects(PASS, (r) => { delete gate(r, "GATE-1").legs; });
    rejects(PASS, (r) => { gate(r, "GATE-1").legs = []; });
  });
  test("a leg kind outside the vocabulary is rejected", () => {
    rejects(PASS, (r) => { leg(r, "GATE-3", "detached-client-cli").kind = "simulated"; });
  });
  test("only a real leg may be unsupported, and only with vocabulary prerequisites", () => {
    rejects(UNSUPPORTED, (r) => { leg(r, "GATE-3", "commit-service-rehearsal").outcome = "unsupported";
      leg(r, "GATE-3", "commit-service-rehearsal").prerequisites = ["os.worker-accounts"]; });
    rejects(UNSUPPORTED, (r) => { delete leg(r, "GATE-3", "git-admin-denied").prerequisites; });
    rejects(UNSUPPORTED, (r) => { leg(r, "GATE-3", "git-admin-denied").prerequisites = ["os.creator-not-implemented"]; });
    rejects(UNSUPPORTED, (r) => { leg(r, "GATE-3", "git-admin-denied").prerequisites = []; });
  });
  test("a passing leg names no prerequisites", () => {
    rejects(PASS, (r) => { leg(r, "GATE-3", "detached-client-cli").prerequisites = ["os.worker-accounts"]; });
  });
  test("prerequisites are in canonical vocabulary order", () => {
    rejects(UNSUPPORTED, (r) => { leg(r, "GATE-3", "git-admin-denied").prerequisites = [...OS_ITEMS].reverse(); }, "canonical order");
  });
  test("a leg name occurs once per gate", () => {
    rejects(PASS, (r) => { gate(r, "GATE-3").legs.push(clone(leg(r, "GATE-3", "cross-model-live"))); }, "repeats a leg name");
  });
  test("every required leg of every gate is present", () => {
    for (const id of ["GATE-1", "GATE-2", "GATE-3"] as const) {
      for (const required of REQUIRED_LEGS[id]) {
        rejects(PASS, (r) => { gate(r, id).legs = gate(r, id).legs.filter((l: Report) => l.name !== required.name); },
          id + " is missing its required " + required.kind + " leg " + required.name);
      }
    }
  });
  test("a rehearsal or self-test offered under a required real name never counts (no rehearsal laundering)", () => {
    for (const kind of ["rehearsal", "self-test", "deliverable"]) {
      rejects(PASS, (r) => { leg(r, "GATE-3", "writers-two-harnesses").kind = kind; },
        "leg writers-two-harnesses is a " + kind + " leg where a real leg is required");
    }
    // The honest exit-3 report cannot be turned into a pass by relabelling its rehearsal.
    rejects(UNSUPPORTED, (r) => {
      const g = gate(r, "GATE-3");
      g.legs = g.legs.filter((l: Report) => l.name !== "exact-two-commit-merge");
      g.legs.push({ name: "exact-two-commit-merge", kind: "rehearsal", outcome: "pass" });
    }, "is a rehearsal leg where a real leg is required");
  });
  test("a gate outcome is the aggregate of its legs", () => {
    rejects(PASS, (r) => { leg(r, "GATE-3", "cross-run-denials").outcome = "fail"; leg(r, "GATE-3", "cross-run-denials").reason = "x"; },
      "GATE-3 outcome is not the aggregate of its legs");
    rejects(UNSUPPORTED, (r) => { gate(r, "GATE-3").outcome = "pass"; delete gate(r, "GATE-3").reason; r.aggregateUnsupported = true; },
      "GATE-3 outcome is not the aggregate of its legs");
    rejects(PASS, (r) => { gate(r, "GATE-2").outcome = "unsupported"; gate(r, "GATE-2").reason = "x"; r.aggregateUnsupported = true; },
      "GATE-2 outcome is not the aggregate of its legs");
  });
  test("GATE-1 is never withheld, and a passing platform leg needs passing fixture evidence", () => {
    // No provisioning item is applicable to a GATE-1 leg, so no item can withhold it.
    rejects(PASS, (r) => {
      Object.assign(leg(r, "GATE-1", "fixtures-linux"), { outcome: "unsupported", prerequisites: ["os.windows-host"] });
      Object.assign(gate(r, "GATE-1"), { outcome: "unsupported", reason: "x" });
      r.aggregateUnsupported = true;
    }, "GATE-1 leg fixtures-linux is withheld on os.windows-host, which is not applicable to it");
  });
});

describe("the driver inventory is linked to probe evidence", () => {
  test("a missing driver entry or missing routes are rejected", () => {
    rejects(PASS, (r) => { delete r.drivers["acp-generic"]; });
    rejects(PASS, (r) => { delete r.drivers["hermes"].routes; });
    rejects(PASS, (r) => { r.drivers["hermes"].routes = []; });
  });
  test("a route entry carries the full link (subject, probe id, revision, digest, outcome)", () => {
    for (const field of ["route", "subject", "probeId", "revision", "digest", "outcome"]) {
      rejects(PASS, (r) => { delete r.drivers["claude-cli"].routes[0][field]; });
    }
    rejects(PASS, (r) => { r.drivers["claude-cli"].routes[0].digest = "sha256-not-a-digest"; });
    rejects(PASS, (r) => { r.drivers["claude-cli"].routes[0].outcome = "observed"; });
  });
  test("an unavailable route names its prerequisites and an exercised one names none", () => {
    rejects(UNSUPPORTED, (r) => { delete r.drivers["agy-cli"].routes[0].prerequisites; });
    rejects(PASS, (r) => { r.drivers["claude-cli"].routes[0].prerequisites = ["os.worker-accounts"]; });
  });
  test("an observed driver without an exercised route is an unlinked probe outcome", () => {
    rejects(UNSUPPORTED, (r) => { r.drivers["agy-cli"].probe = { state: "observed" }; }, "is not the state its routes support");
  });
  test("the probe state is derived from the routes (failed > observed > primary prerequisite)", () => {
    rejects(PASS, (r) => { r.drivers["copilot"].probe = { state: "failed", reason: "x" }; }, "is not the state its routes support");
    rejects(PASS, (r) => { r.drivers["copilot"].probe = { state: "untested" }; }, "is not the state its routes support");
    rejects(PASS, (r) => {
      r.drivers["copilot"].routes[0].outcome = "failed";
      leg(r, "GATE-2", "probe:copilot/json").outcome = "fail";
      leg(r, "GATE-2", "probe:copilot/json").reason = "a control failed";
      gate(r, "GATE-2").outcome = "fail";
    }, "copilot probe state observed is not the state its routes support (failed)");
  });
  test("an unsupported driver names its primary route's exact prerequisites", () => {
    rejects(UNSUPPORTED, (r) => { r.drivers["agy-cli"].probe.reason = "harness not available"; }, "exact prerequisites");
  });
  test("each route links this revision, this driver, a unique route and a unique probe report", () => {
    rejects(PASS, (r) => { r.drivers["claude-cli"].routes[0].subject.driver = "codex-exec"; }, "links a probe report of driver codex-exec");
    rejects(PASS, (r) => { r.drivers["claude-cli"].routes[0].revision = "stale"; }, "links a probe report of another revision");
    rejects(PASS, (r) => { r.drivers["codex-exec"].routes[1].route = "exec"; }, "lists route exec twice");
    rejects(PASS, (r) => { r.drivers["codex-exec"].routes[1].probeId = r.drivers["codex-exec"].routes[0].probeId; }, "is linked twice");
  });
  test("every route has exactly one real probe leg, and no probe leg is orphaned", () => {
    rejects(PASS, (r) => { gate(r, "GATE-2").legs = gate(r, "GATE-2").legs.filter((l: Report) => l.name !== "probe:hermes/acp"); },
      "no real probe leg for hermes/acp");
    rejects(PASS, (r) => { leg(r, "GATE-2", "probe:hermes/acp").kind = "rehearsal"; }, "no real probe leg for hermes/acp");
    rejects(PASS, (r) => { gate(r, "GATE-2").legs.push({ name: "probe:hermes/invented", kind: "real", outcome: "pass" }); }, "links no driver route");
  });
  test("a probe leg cannot launder its route's outcome (the shared probe-leg rule, re-derived from the bound declaration)", () => {
    const RULE = "is not what the probe-leg rule yields";
    rejects(PASS, (r) => { r.drivers["copilot"].routes[0].outcome = "failed"; r.drivers["copilot"].probe = { state: "failed", reason: "x" }; },
      "copilot route json probe leg pass " + RULE + " (fail) for a failed route");
    rejects(UNSUPPORTED, (r) => {
      const l = leg(r, "GATE-2", "probe:agy-cli/stream");
      l.outcome = "pass"; delete l.prerequisites; delete l.reason;
    }, "agy-cli route stream probe leg pass " + RULE + " (unsupported) for a unavailable route");
    rejects(UNSUPPORTED, (r) => { leg(r, "GATE-2", "probe:agy-cli/stream").prerequisites = ["os.worker-accounts"]; }, RULE);
    rejects(UNSUPPORTED, (r) => { leg(r, "GATE-2", "probe:agy-cli/stream").reason = "agy is not installed"; }, RULE);
    // Withholding an exercised route is refused even on a genuinely missing runner item…
    rejects(PASS, (r) => {
      r.provisioning.detection.find((d: Report) => d.id === "os.worker-sids").present = false;
      Object.assign(leg(r, "GATE-2", "probe:claude-cli/stream"), { outcome: "unsupported", prerequisites: ["os.worker-sids"], reason: "missing prerequisites: os.worker-sids" });
      Object.assign(gate(r, "GATE-2"), { outcome: "unsupported", reason: "x" });
      r.aggregateUnsupported = true;
    }, "claude-cli route stream probe leg unsupported " + RULE + " (fail) for a exercised route");
    // …and on one detection never found missing.
    rejects(PASS, (r) => {
      Object.assign(leg(r, "GATE-2", "probe:claude-cli/stream"), { outcome: "unsupported", prerequisites: ["os.worker-sids"], reason: "missing prerequisites: os.worker-sids" });
      Object.assign(gate(r, "GATE-2"), { outcome: "unsupported", reason: "x" });
      r.aggregateUnsupported = true;
    }, "which detection did not find missing");
  });
  test("an absent peer of an undeclared harness passes; covered peers of declared harnesses are withheld", () => {
    // The pi ACP route of the all-pass fixture: pi undeclared, its peer absent → pass.
    expect(leg(PASS, "GATE-2", "probe:pi-rpc/acp")).toEqual({ name: "probe:pi-rpc/acp", kind: "real", outcome: "pass" });
    // Both peers cover declared harnesses. Each independently withholds its own row.
    const peerMissing = (r: Report) => {
      for (const route of r.drivers["acp-generic"].routes) {
        const item = `route.acp-generic.${route.route}.peer`;
        Object.assign(route, { outcome: "unavailable", prerequisites: [item] });
        r.provisioning.detection.find((d: Report) => d.id === item).present = false;
      }
      r.drivers["acp-generic"].probe = { state: "unsupported", reason: "missing prerequisites: route.acp-generic.claude-agent-acp.peer" };
    };
    rejects(PASS, peerMissing, "probe-leg rule yields (unsupported)");
    accepts(PASS, (r) => {
      peerMissing(r);
      for (const peer of ["claude-agent-acp", "codex-acp"] as const) {
        const item = `route.acp-generic.${peer}.peer` as const;
        Object.assign(leg(r, "GATE-2", `probe:acp-generic/${peer}`), { outcome: "unsupported", prerequisites: [item], reason: formatPrerequisiteReason([item]) });
      }
      Object.assign(gate(r, "GATE-2"), { outcome: "unsupported", reason: "x" });
      r.aggregateUnsupported = true;
    });
  });
  test("the delivered flag is the launch-path deliverable leg", () => {
    rejects(PASS, (r) => { r.drivers["pi-rpc"].delivered = false; }, "delivered flag disagrees with its launch-path leg");
  });
  test("GATE-2 cannot pass while a route names a missing runner item", () => {
    rejects(UNSUPPORTED, (r) => {
      const g = gate(r, "GATE-2");
      for (const l of g.legs) { if (l.outcome === "unsupported") { l.outcome = "pass"; delete l.prerequisites; delete l.reason; } }
      g.outcome = "pass"; delete g.reason;
      r.aggregateUnsupported = true;
    }, "is not what the probe-leg rule yields");
    // With the probe legs left withheld, the runner leg alone cannot pass: it is re-derived from the bound detection.
    rejects(UNSUPPORTED, (r) => {
      const l = leg(r, "GATE-2", "runner-provisioning");
      l.outcome = "pass"; delete l.prerequisites; delete l.reason;
    }, "the runner-provisioning leg is not what the bound detection yields (unsupported)");
  });
});

describe("the inventory classes and the inventory leg", () => {
  test("a deferred item reports deferred, a must-deliver item can never be deferred or not-applicable", () => {
    rejects(PASS, (r) => { r.inventory.find((i: Report) => i.name === "gemini").liveProvisioning = "provisioned"; }, "deferred inventory item gemini");
    rejects(PASS, (r) => { r.inventory.find((i: Report) => i.name === "hermes").liveProvisioning = "deferred"; }, "must-deliver inventory item hermes");
    rejects(PASS, (r) => { r.inventory.find((i: Report) => i.name === "pi-loader").liveProvisioning = "not-applicable"; }, "must-deliver inventory item pi-loader");
  });
  test("a must-deliver gap can never pass the inventory leg (a failing leg represents it)", () => {
    for (const name of MUST_DELIVER_INVENTORY) {
      // The codex portable install is also what the codex-native exemption rests on.
      rejects(PASS, (r) => { r.inventory.find((i: Report) => i.name === name).offlineValidated = false; },
        name === "codex-portable-install" ? "rests on an unvalidated portable install" : "the inventory leg passes with a must-deliver gap");
    }
    rejects(PASS, (r) => { Object.assign(r.inventory.find((i: Report) => i.name === "codex-native"), { liveProvisioning: "unprovisioned" }); },
      "must-deliver gap: codex-native");
    accepts(PASS, (r) => {
      r.inventory.find((i: Report) => i.name === "hermes-install-scanner").implemented = false;
      Object.assign(leg(r, "GATE-2", "inventory"), { outcome: "fail", reason: "must-deliver gap: hermes-install-scanner" });
      gate(r, "GATE-2").outcome = "fail";
    });
  });
  test("aggregateUnsupported is derived from the gate outcomes", () => {
    rejects(PASS, (r) => { r.aggregateUnsupported = true; }, "aggregateUnsupported does not match");
    rejects(UNSUPPORTED, (r) => { r.aggregateUnsupported = false; }, "aggregateUnsupported does not match");
  });
  test("the evidence digest still binds the report and the review", () => {
    const report = clone(PASS);
    report.drivers["hermes"].delivered = true;
    report.host = "another-host";
    expect(errorsOf(report)).toContain("gate report digest or reviewed revision does not bind");
  });
});

describe("the Phase-1 review record cannot accept a same-family or unknown-family reviewer", () => {
  test("the reviewer family is outside the producer family set", () => {
    rejects(PASS, (r) => { r.independentVerification.producerFamilies = ["anthropic", "alibaba"]; });
    rejects(PASS, (r) => { Object.assign(r.independentVerification, { reviewerModelFamily: "openai", observedReviewerFamily: "openai" }); });
    rejects(PASS, (r) => { Object.assign(r.independentVerification, { reviewerModelFamily: "anthropic", observedReviewerFamily: "anthropic" }); });
  });
  test("an unknown family is not representable", () => {
    for (const unknown of ["family-reviewer", "Alibaba", "unknown", ""]) {
      rejects(PASS, (r) => { Object.assign(r.independentVerification, { reviewerModelFamily: unknown, observedReviewerFamily: unknown }); });
    }
    rejects(PASS, (r) => { r.independentVerification.producerFamilies = ["anthropic", "made-up"]; });
  });
  test("the declared family must equal the family of the observed identity", () => {
    rejects(PASS, (r) => { r.independentVerification.observedReviewerFamily = "google"; });
  });
  test("observed identity, observed family, producer families and bindings are required", () => {
    for (const field of ["observedReviewerIdentity", "observedReviewerFamily", "producerFamilies", "boundRevision", "verdict", "receiptDigest"]) {
      rejects(PASS, (r) => { delete r.independentVerification[field]; });
    }
    // `reviewed()` re-binds the digest, so the unbound review is checked as-is.
    const unbound = clone(PASS);
    delete unbound.independentVerification.boundEvidenceDigest;
    expect(errorsOf(unbound)).not.toBe("");
    const malformed = clone(PASS);
    malformed.independentVerification.boundEvidenceDigest = "sha256-not-a-digest";
    expect(errorsOf(malformed)).not.toBe("");
    rejects(PASS, (r) => { r.independentVerification.producerFamilies = []; });
    rejects(PASS, (r) => { r.independentVerification.producerFamilies = ["anthropic", "anthropic"]; });
  });
  test("every non-producer family is an acceptable reviewer, every producer family is not", () => {
    for (const family of MODEL_FAMILIES) {
      const producers = ["anthropic", "openai"];
      const mutate = (r: Report) => { Object.assign(r.independentVerification, { reviewerModelFamily: family, observedReviewerFamily: family, producerFamilies: producers }); };
      if (producers.includes(family)) rejects(PASS, mutate);
      else accepts(PASS, mutate);
    }
  });
});

describe("the unsigned candidate (two-pass sign-off)", () => {
  function candidateOf(report: Report): Report {
    const { independentVerification: _review, ...candidate } = clone(report);
    return candidate;
  }
  test("a candidate validates under every rule except the review", () => {
    const { report, candidateEvidence } = fullBundle({ allRoutes: true });
    expect(formatErrors(validateGateReportCandidate(candidateOf(report), candidateEvidence).errors)).toBe("no errors");
    expect(Reflect.apply(validateGateReportCandidate, undefined, [candidateOf(PASS)]).ok).toBe(false);
    const withheld = fullBundle({ base: UNSUPPORTED, allRoutes: true });
    expect(formatErrors(validateGateReportCandidate(candidateOf(withheld.report), withheld.candidateEvidence).errors)).toBe("no errors");
  });
  test("a signed, tampered, Phase-0 or non-object candidate is refused", () => {
    expect(validateGateReportCandidateShape(clone(PASS)).ok).toBe(false);
    const tampered = candidateOf(PASS);
    tampered.drivers["hermes"].delivered = false;
    expect(validateGateReportCandidateShape(tampered).ok).toBe(false);
    const stale = candidateOf(PASS);
    stale.host = "another-host";
    expect(validateGateReportCandidateShape(stale).ok).toBe(false);
    const { independentVerification: _r, ...phase0 } = loadFixture("gate-report", "good") as Report;
    expect(validateGateReportCandidateShape(phase0).ok).toBe(false);
    expect(validateGateReportCandidateShape([]).ok).toBe(false);
  });
});

describe("the vocabulary constants and the schema enums are one source", () => {
  const schema = loadSchema("gate-report") as { $defs: Record<string, any> };
  test("provisioning items, model families, leg kinds, drivers and inventory names agree", () => {
    expect(schema.$defs.provisioningItem.enum).toEqual([...PROVISIONING_ITEM_IDS, "selection.distinct-model-families", "probe.harness-turn"]);
    expect(schema.$defs.modelFamily.enum).toEqual([...MODEL_FAMILIES]);
    expect(schema.$defs.phase1Leg.properties.kind.enum).toEqual([...LEG_KINDS]);
    expect(schema.$defs.phase1.properties.drivers.required).toEqual([...PHASE1_DRIVER_IDS]);
    expect(schema.$defs.inventoryItem.properties.name.enum).toEqual([...PHASE1_INVENTORY_ITEMS]);
    expect(schema.$defs.phase1Verification.allOf.length).toBe(MODEL_FAMILIES.length);
  });
  test("Round D the turn vocabulary is closed and denial auditing is outside runner provisioning", () => {
    const capability = loadSchema("capability-record") as { $defs: Record<string, any> };
    expect(TURN_PROVISIONING_ITEMS).toEqual(["os.denial-audit"]);
    expect(RUNNER_PROVISIONING_ITEMS).not.toContain("os.denial-audit" as never);
    expect(capability.$defs.harnessTurnOutcome.enum).toEqual([
      ...PROVISIONING_ITEM_IDS.map(item => "not-requested:" + item),
      ...PROVISIONING_ITEM_IDS.map(item => "unavailable:" + item),
      ...HARNESS_TURN_ROUTE_CONDITIONS.map(condition => "unavailable:" + condition),
      ...HARNESS_TURN_FAILURE_REASONS.map(reason => "failed:" + reason),
    ]);
    expect(capability.$defs.harnessTurnOutcome.enum.every(isHarnessTurnOutcome)).toBe(true);
    for (const value of ["failed:unknown", "unavailable:some-route", "not-requested:no-os-executor-tool", "unavailable:probe.harness-turn"]) {
      expect(isHarnessTurnOutcome(value)).toBe(false);
    }
    expect(parseProvisioningDeclaration('{"harnessTurnCap":0}').harnessTurnCap).toBe(0);
    expect(() => parseProvisioningDeclaration('{"harnessTurnCap":1.5}')).toThrow("nonnegative whole number");
  });
  test("the Phase-1 required arrays are snapshotted (loosening fails this test)", () => {
    const d = schema.$defs;
    expect(d.phase1.required).toEqual(["phase", "gates", "drivers", "inventory", "gate1Evidence", "aggregateUnsupported", "provisioning", "routeInventoryDigest", "inventoryConformanceDigest"]);
    expect([d.phase1.properties.gates.minItems, d.phase1.properties.gates.maxItems]).toEqual([3, 3]);
    expect([d.phase1.properties.inventory.minItems, d.phase1.properties.inventory.maxItems]).toEqual([21, 21]);
    expect(d.phase1Gate.required).toEqual(["id", "outcome", "evidenceLevel", "legs"]);
    expect(d.phase1Gate.properties.legs.minItems).toBe(1);
    expect(d.phase1Leg.required).toEqual(["name", "kind", "outcome"]);
    expect(d.driverOutcome.required).toEqual(["delivered", "probe", "routes"]);
    expect(d.driverOutcome.properties.routes.minItems).toBe(1);
    expect(d.driverRoute.required).toEqual(["route", "subject", "probeId", "revision", "digest", "outcome", "requires"]);
    expect(d.phase1Verification.required).toEqual([
      "reviewerModelFamily", "observedReviewerIdentity", "observedReviewerFamily", "producerIdentity",
      "producerFamilies", "verdict", "boundRevision", "boundEvidenceDigest", "receiptDigest",
    ]);
    expect(d.provisioningSnapshot.required).toEqual(["declaration", "detection"]);
    expect(d.codexDecisionRef.required).toEqual(["digest", "revision", "codexVersion", "decision", "conformanceDigest"]);
    for (const def of ["phase1Gate", "phase1Leg", "driverOutcome", "driverRoute", "phase1Verification", "inventoryItem", "fixtureEvidence",
      "provisioningSnapshot", "codexDecisionRef"]) {
      expect(d[def].unevaluatedProperties).toBe(false);
    }
  });
  test("the required legs: GATE-1 platform legs, GATE-2 deliverables and real legs, the thirteen GATE-3 real legs", () => {
    expect(REQUIRED_LEGS["GATE-1"].map((l) => l.name)).toEqual(["fixtures-windows", "fixtures-linux"]);
    expect(REQUIRED_LEGS["GATE-2"].filter((l) => l.kind === "deliverable").length).toBe(9);
    expect(REQUIRED_LEGS["GATE-3"].every((l) => l.kind === "real")).toBe(true);
    expect(REQUIRED_REAL_LEGS.length).toBe(13);
    expect(REQUIRED_REAL_LEGS).not.toContain("commit-service-rehearsal" as never);
  });
});

describe("the provisioning vocabulary rules", () => {
  test("a Windows route is withheld when the run registry is the only missing runner item", () => {
    const id = "os.run-registry-protected";
    expect(parseProvisioningDeclaration(JSON.stringify({ items: [id] })).items).toEqual([id]);
    expect(isCanonicalPrerequisiteList(["os.egress-rule-group", id, "operator.live-spend-consent"])).toBe(true);
    expect(isCanonicalPrerequisiteList([id, "os.egress-rule-group"])).toBe(false);
  });
  test("the protected issuance store is a canonical Windows provisioning prerequisite", () => {
    const id = "os.issuance-store-protected";
    expect(parseProvisioningDeclaration(JSON.stringify({ items: [id] })).items).toEqual([id]);
    expect(isCanonicalPrerequisiteList(["os.run-registry-protected", id, "operator.live-spend-consent"])).toBe(true);
    expect(isCanonicalPrerequisiteList([id, "os.run-registry-protected"])).toBe(false);
  });
  test("canonical order, prerequisite state and the exact reason", () => {
    expect(canonicalPrerequisites(["operator.live-spend-consent", "os.worker-sids", "harness.agy.installed"]))
      .toEqual(["os.worker-sids", "harness.agy.installed", "operator.live-spend-consent"]);
    expect(() => canonicalPrerequisites(["os.not-a-thing"])).toThrow();
    expect(isCanonicalPrerequisiteList(["os.worker-sids", "os.worker-accounts"])).toBe(false);
    expect(isCanonicalPrerequisiteList([])).toBe(false);
    expect(prerequisiteStateOf(["harness.agy.auth"])).toBe("auth-required");
    expect(prerequisiteStateOf(["harness.agy.auth", "os.worker-sids"])).toBe("unsupported");
    expect(formatPrerequisiteReason(["os.worker-sids", "os.worker-accounts"])).toBe("missing prerequisites: os.worker-accounts, os.worker-sids");
  });
  test("driver state derivation", () => {
    expect(deriveDriverState([{ outcome: "unavailable", prerequisites: ["harness.agy.auth"] }, { outcome: "unavailable", prerequisites: ["os.worker-sids"] }])).toBe("auth-required");
    expect(deriveDriverState([{ outcome: "unavailable", prerequisites: ["os.worker-sids"] }, { outcome: "exercised" }])).toBe("observed");
    expect(deriveDriverState([{ outcome: "exercised" }, { outcome: "failed" }])).toBe("failed");
    expect(() => deriveDriverState([])).toThrow();
  });
  test("the declaration file: strict parse, harness expansion, fail-closed read", () => {
    const declaration = parseProvisioningDeclaration(JSON.stringify({ items: ["os.worker-sids", "os.windows-host"], harnesses: ["opencode", "claude"] }));
    expect(declaration.items).toEqual(["os.windows-host", "os.worker-sids"]);
    expect(declaration.harnesses).toEqual(["claude", "opencode"]);
    expect(declaredItems(declaration)).toContain("harness.opencode.model-pinned");
    expect(() => parseProvisioningDeclaration(JSON.stringify({ items: ["os.secret"] }))).toThrow("unknown provisioning item");
    expect(declaredItems(parseProvisioningDeclaration(JSON.stringify({ harnesses: ["cursor"] })))).toContain("harness.cursor.model-pinned");
    expect(() => parseProvisioningDeclaration(JSON.stringify({ harnesses: ["unknown-harness"] }))).toThrow("unknown harness");
    expect(() => parseProvisioningDeclaration(JSON.stringify({ items: [], token: "x" }))).toThrow("unknown provisioning declaration key");
    expect(() => parseProvisioningDeclaration(JSON.stringify({ items: ["os.worker-sids", "os.worker-sids"] }))).toThrow("repeats");
    const root = mkdtempSync(path.join(tmpdir(), "afw-provisioning-"));
    try {
      expect(readProvisioningDeclaration(root)).toEqual({ items: [], harnesses: [] });
      mkdirSync(path.join(root, "runner"));
      writeFileSync(path.join(root, "runner", "provisioning.json"), "{ not json");
      expect(() => readProvisioningDeclaration(root)).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  test("classification: all present 0, a declared item missing 1, an undeclared item missing 3", () => {
    const report = mergeProvisioningReports(
      { checks: [{ id: "os.windows-host", present: true }, { id: "os.worker-accounts", present: false }] },
      { checks: [{ id: "harness.claude.installed", present: true }] },
    );
    expect(classifyProvisioning(report, { items: [], harnesses: [] }).exit).toBe(3);
    expect(classifyProvisioning(report, { items: ["os.worker-accounts"], harnesses: [] })).toMatchObject({ exit: 1, regressions: ["os.worker-accounts"] });
    expect(classifyProvisioning({ checks: [{ id: "os.windows-host", present: true }] }, { items: [], harnesses: [] }).exit).toBe(0);
    expect(() => mergeProvisioningReports({ checks: [{ id: "os.windows-host", present: true }] }, { checks: [{ id: "os.windows-host", present: false }] })).toThrow("contradictory");
  });
  test("inventory tags", () => {
    expect(inventoryTagsOf("emits the native root [inventory:hermes] [inventory:hermes-loader] [inventory:bogus]")).toEqual(["hermes", "hermes-loader"]);
  });
});

describe("THE probe-leg rule (probeLegOf) — every branch, with DERIVED missing items", () => {
  const ALL_OS: ProvisioningItemId[] = ["os.windows-host", ...OS_ITEMS];
  const snap = (missing: ProvisioningItemId[], harnesses: HarnessId[] = [], items: ProvisioningItemId[] = []): ProvisioningSnapshot =>
    ({ declaration: { items, harnesses }, detection: PROVISIONING_ITEM_IDS.map((id) => ({ id, present: !missing.includes(id) })) });
  const PAID = { paid: true, routeItems: [] as ProvisioningItemId[] };
  const route = (driver: string, harness: string, outcome: ProbeLegRoute["outcome"], prerequisites?: ProvisioningItemId[],
    requires: ProbeLegRoute["requires"] = PAID, name = "stream"): ProbeLegRoute =>
    ({ route: name, outcome, ...(prerequisites ? { prerequisites } : {}), subject: { driver, harness }, requires });
  const unsupported = (name: string, ids: ProvisioningItemId[]): LegRecord =>
    ({ name, kind: "real", outcome: "unsupported", reason: formatPrerequisiteReason(ids), prerequisites: canonicalPrerequisites(ids) });
  const none = snap([]);

  test("the required items: every runner item, the pin-key harness, route items and consent when paid", () => {
    expect(routeRequiredItems(route("claude-cli", "claude", "exercised"))).toEqual(
      canonicalPrerequisites([...ALL_OS, "harness.claude.installed", "harness.claude.version-pinned", "harness.claude.model-pinned", "harness.claude.auth", "operator.live-spend-consent"]));
    expect(routeRequiredItems(route("opencode", "opencode", "exercised", undefined, { paid: false, routeItems: ["route.opencode-free-model.reachable"] }, "free-model")))
      .not.toContain("operator.live-spend-consent");
    expect(routeMissingItems(route("claude-cli", "claude", "exercised"), snap(["harness.agy.installed", "operator.live-spend-consent"])))
      .toEqual(["operator.live-spend-consent"]);
  });
  test("evidence that did not verify fails, whatever the outcome", () => {
    for (const outcome of ["exercised", "unavailable", "failed"] as const) {
      expect(probeLegOf(route("claude-cli", "claude", outcome, outcome === "unavailable" ? ["harness.claude.model-pinned"] : undefined), none, false))
        .toMatchObject({ name: "probe:claude-cli/stream", kind: "real", outcome: "fail" });
    }
  });
  test("exercised → pass only when no required item is missing: a paid route without consent or an unpinned harness FAILS", () => {
    expect(probeLegOf(route("claude-cli", "claude", "exercised"), none, true)).toEqual({ name: "probe:claude-cli/stream", kind: "real", outcome: "pass" });
    expect(probeLegOf(route("claude-cli", "claude", "exercised"), snap(["operator.live-spend-consent"]), true))
      .toMatchObject({ outcome: "fail", prerequisites: ["operator.live-spend-consent"] });
    expect(probeLegOf(route("claude-cli", "claude", "exercised"), snap(["harness.claude.model-pinned"], ["claude"]), true))
      .toMatchObject({ outcome: "fail", prerequisites: ["harness.claude.model-pinned"] });
    // A missing item the route does not require never touches it.
    expect(probeLegOf(route("claude-cli", "claude", "exercised"), snap(["harness.copilot.auth"]), true).outcome).toBe("pass");
  });
  test("failed → fail (keeping a declared-missing item)", () => {
    expect(probeLegOf(route("claude-cli", "claude", "failed"), snap([], ["claude"]), true)).toMatchObject({ outcome: "fail" });
    expect(probeLegOf(route("claude-cli", "claude", "failed"), snap(["harness.claude.installed"], ["claude"]), true))
      .toMatchObject({ outcome: "fail", prerequisites: ["harness.claude.installed"] });
  });
  test("an unavailable route must name EXACTLY its derived missing items", () => {
    const s = snap(["harness.agy.installed", "harness.agy.model-pinned"]);
    expect(probeLegOf(route("agy-cli", "agy", "unavailable", ["harness.agy.installed"]), s, true).reason).toContain("exactly its derived missing items");
    expect(probeLegOf(route("agy-cli", "agy", "unavailable", ["harness.agy.installed", "harness.agy.model-pinned", "harness.agy.auth"]), s, true).outcome).toBe("fail");
    expect(probeLegOf(route("agy-cli", "agy", "unavailable"), s, true).outcome).toBe("fail");
  });
  test("unavailable on an UNDECLARED, ABSENT harness with no os.* item → pass (honest, non-blocking)", () => {
    const s = snap(["harness.agy.installed", "harness.agy.model-pinned"], ["claude"]);
    expect(probeLegOf(route("agy-cli", "agy", "unavailable", ["harness.agy.installed", "harness.agy.model-pinned"]), s, true))
      .toEqual({ name: "probe:agy-cli/stream", kind: "real", outcome: "pass" });
    expect(probeLegOf(route("pi-rpc", "pi", "unavailable", ["route.pi-acp.peer"], { paid: true, routeItems: ["route.pi-acp.peer"] }, "acp"), snap(["route.pi-acp.peer"]), true).outcome)
      .toBe("pass");
  });
  test("an otherwise-ready UNDECLARED paid route missing only consent (or a pin) is withheld, never a pass", () => {
    expect(probeLegOf(route("copilot", "copilot", "unavailable", ["operator.live-spend-consent"], PAID, "json"), snap(["operator.live-spend-consent"]), true))
      .toEqual(unsupported("probe:copilot/json", ["operator.live-spend-consent"]));
    expect(probeLegOf(route("copilot", "copilot", "unavailable", ["harness.copilot.model-pinned"], PAID, "json"), snap(["harness.copilot.model-pinned"]), true).outcome)
      .toBe("unsupported");
  });
  test("unavailable for an UNDECLARED item on a DECLARED harness → unsupported with exactly its derived items", () => {
    expect(probeLegOf(route("claude-cli", "claude", "unavailable", ["operator.live-spend-consent"]), snap(["operator.live-spend-consent"], ["claude"]), true))
      .toEqual(unsupported("probe:claude-cli/stream", ["operator.live-spend-consent"]));
  });
  test("an os.* item on an otherwise-UNDECLARED harness → unsupported (a runner item always withholds)", () => {
    expect(probeLegOf(route("agy-cli", "agy", "unavailable", ["os.worker-sids", "harness.agy.installed"]), snap(["os.worker-sids", "harness.agy.installed"]), true))
      .toEqual(unsupported("probe:agy-cli/stream", ["os.worker-sids", "harness.agy.installed"]));
  });
  test("a DECLARED item missing is a regression → fail (explicit item, or one implied by a declared harness)", () => {
    expect(probeLegOf(route("agy-cli", "agy", "unavailable", ["os.worker-sids"]), snap(["os.worker-sids"], [], ["os.worker-sids"]), true))
      .toMatchObject({ outcome: "fail", prerequisites: ["os.worker-sids"] });
    const implied = probeLegOf(route("claude-cli", "claude", "unavailable", ["harness.claude.model-pinned"]), snap(["harness.claude.model-pinned"], ["claude"]), true);
    expect(implied).toMatchObject({ outcome: "fail", prerequisites: ["harness.claude.model-pinned"] });
    expect(implied.reason).toContain("regression");
    expect(declaredRegressions(["harness.claude.auth", "os.worker-sids"], { items: [], harnesses: ["claude"] })).toEqual(["harness.claude.auth"]);
  });
  test("an acp-generic peer is governed by its pin-key harness", () => {
    expect(routeHarness("acp-generic", "claude")).toBe("claude");
    expect(routeHarness("acp-generic", "some-acp-agent")).toBeUndefined();
    expect(routeHarness("codex-exec", "anything")).toBe("codex");
    expect(routeHarness("constructor", "constructor")).toBeUndefined();
    const item = "route.acp-generic.claude-agent-acp.peer";
    const peer = { paid: true, routeItems: [item] as ProvisioningItemId[] };
    expect(probeLegOf(route("acp-generic", "claude", "unavailable", [item], peer, "claude-agent-acp"), snap([item], ["claude"]), true).outcome)
      .toBe("unsupported");
  });
  test("a malformed route requirement or driver fails or throws", () => {
    expect(probeLegOf(route("claude-cli", "claude", "exercised", undefined, { paid: true, routeItems: ["route.pi-acp.peer"] }), none, true).reason).toContain("not its driver's");
    expect(() => probeLegOf(route("fake", "x", "exercised"), none, true)).toThrow();
    expect(() => probeLegOf({ ...route("agy-cli", "agy", "exercised"), route: "Bad Route" }, none, true)).toThrow();
  });
  test("probeLegAdmissible admits exactly what the rule yields under the bound snapshot", () => {
    const s = snap(["operator.live-spend-consent"], ["claude"]);
    const r = route("claude-cli", "claude", "unavailable", ["operator.live-spend-consent"]);
    expect(probeLegAdmissible(r, probeLegOf(r, s, true), s)).toBe(true);
    expect(probeLegAdmissible(r, { name: "probe:claude-cli/stream", kind: "real", outcome: "fail", reason: "evidence" }, s)).toBe(true);
    expect(probeLegAdmissible(r, { name: "probe:claude-cli/stream", kind: "real", outcome: "pass" }, s)).toBe(false);
    expect(probeLegAdmissible(r, { ...unsupported("probe:claude-cli/stream", ["operator.live-spend-consent"]), reason: "generic" }, s)).toBe(false);
    const exercised = route("claude-cli", "claude", "exercised");
    expect(probeLegAdmissible(exercised, { name: "probe:claude-cli/stream", kind: "real", outcome: "pass" }, s)).toBe(false);
  });
});

describe("route enumeration (RouteEnumerator / checkRouteList)", () => {
  const ACP = { paid: true, routeItems: [] as ProvisioningItemId[] };
  const entry = (route: string, primary: boolean, driver = "opencode", requires = ACP): RouteEntry =>
    ({ route, primary, subject: { driver: driver as never, harness: "opencode", mode: route, adapterVersion: "1.0.0" }, requires });
  test("a valid list is primary-first, uniquely named, of the requested driver, with valid requirements", () => {
    const list = [entry("opencode-acp", true), entry("opencode-free-model", false, "opencode", { paid: false, routeItems: ["route.opencode-free-model.reachable"] })];
    expect(checkRouteList("opencode", list)).toBe(list);
    expect(routeSubject(list[0]!, { model: "m", harnessVersion: "v", hostOS: "windows", policy: "probe-default" }))
      .toEqual({ driver: "opencode", harness: "opencode", mode: "opencode-acp", adapterVersion: "1.0.0", model: "m", harnessVersion: "v", hostOS: "windows", policy: "probe-default" });
  });
  test("an empty, misordered, duplicated, misnamed, foreign or ill-required list is refused", () => {
    expect(() => checkRouteList("opencode", [])).toThrow("lists no route");
    expect(() => checkRouteList("opencode", [entry("opencode-standalone", false), entry("opencode-acp", true)])).toThrow("primary");
    expect(() => checkRouteList("opencode", [entry("opencode-acp", true), entry("opencode-http", true)])).toThrow("primary");
    expect(() => checkRouteList("opencode", [entry("opencode-acp", true), entry("opencode-acp", false)])).toThrow("twice");
    expect(() => checkRouteList("opencode", [entry("Opencode ACP", true)])).toThrow("route-table name");
    expect(() => checkRouteList("opencode", [entry("opencode-acp", true, "hermes")])).toThrow("subject of driver hermes");
    expect(() => checkRouteList("opencode", [{ ...entry("opencode-acp", true), subject: { driver: "opencode", harness: "", mode: "x", adapterVersion: "1" } }])).toThrow("harness");
    expect(() => checkRouteList("opencode", [{ ...entry("opencode-acp", true), requires: undefined as never }])).toThrow("carries no route requirements");
    expect(() => checkRouteList("opencode", [entry("opencode-acp", true, "opencode", { paid: true, routeItems: ["route.pi-acp.peer"] })])).toThrow("not its driver's");
  });
  test("the route-name pattern is the report schema's", () => {
    const schema = loadSchema("gate-report") as { $defs: { driverRoute: { properties: { route: { pattern: string } } } } };
    expect(ROUTE_NAME_PATTERN.source).toBe(schema.$defs.driverRoute.properties.route.pattern);
  });
});

describe("the IPC merge operation shape", () => {
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  const base = "c".repeat(40);
  const params = { runId: "run-1", commitIds: [a, b], destination: "refs/heads/integration", expectedIntegrationBase: base };
  test("well-formed params are accepted; every malformed variant is refused", () => {
    expect(isIpcMergeParams(params)).toBe(true);
    expect(isIpcMergeParams({ ...params, destination: "integration" })).toBe(true);
    expect(isIpcMergeParams({ ...params, commitIds: ["d".repeat(64)] })).toBe(true);
    for (const bad of [
      { ...params, extra: true },
      { ...params, commitIds: [] },
      { ...params, commitIds: [a, a] },
      { ...params, commitIds: ["abc123"] },
      { ...params, commitIds: [a.toUpperCase()] },
      { ...params, commitIds: [base] },
      { ...params, runId: "../escape" },
      { ...params, destination: "refs/tags/v1" },
      { ...params, destination: "refs/afw/quarantine/x" },
      { ...params, destination: "main..evil" },
      { ...params, destination: "-flag" },
      { ...params, expectedIntegrationBase: "HEAD" },
      { runId: "run-1", commitIds: [a], destination: "main" },
    ]) {
      expect(isIpcMergeParams(bad)).toBe(false);
    }
    expect(() => parseIpcMergeParams({ ...params, commitIds: [] })).toThrow("invalid merge request");
    expect(isMergeDestination("feature/x.y")).toBe(true);
    expect(isMergeDestination("feature/.hidden")).toBe(false);
    expect(isMergeDestination("x.lock")).toBe(false);
  });
  test("a merge frame round-trips; the reply parses or throws", () => {
    const frame = { protocol: IPC_PROTOCOL, id: "m1", op: "merge" as const, params };
    expect(decodeIpcFrame(encodeIpcFrame(frame))).toEqual(frame);
    expect(parseIpcMergeReply({ merged: true, destination: "refs/heads/integration", commit: "e".repeat(40) }).merged).toBe(true);
    expect(parseIpcMergeReply({ merged: false, code: "merge-destination-moved", reason: "moved" })).toEqual({ merged: false, code: "merge-destination-moved", reason: "moved" });
    for (const garbage of [{ merged: false, code: "nope", reason: "x" }, { merged: true, destination: "refs/heads/x" }, { merged: "yes" }, null]) {
      expect(() => parseIpcMergeReply(garbage)).toThrow("unrecognized merge reply");
    }
  });
});
