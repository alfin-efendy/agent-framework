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
import { workerTokenPolicyNegatives } from "./_worker-token-policy.ts";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";
import {
  checkRouteList, evidenceDigest, formatErrors, formatPrerequisiteReason, gate2ExercisedError, gate3EvidenceContextOf, gate3EvidenceErrors, gate3LegArtifactError, gate3SelectionPrerequisites,
  gate3TurnWithholdingError, hasHarnessWorkerDenials, hasWitnessedHarnessHookProcess, loadFixture, mintReviewReceipt,
  parseCodexPortableDecision, parsePhase1Pins, parseProducerBackfill, phase1GateExit, pinKeyOf, producerFamiliesFromTrailers,
  reportRouteInventory, reviewDecision, routeInventoryDigest, routePinChecks, trailerFamiliesOf, validate, validateGateReportCandidate, validateGateReportCandidateShape,
  verifyCapabilityEvidence, verifyCodexPortableDecision, verifyDriverInventoryEvidence, verifyHarnessToolsEvidence, verifyLegEvidence, PHASE1_DRIVER_IDS, PROBE_PROGRAM_BOUNDARY_LIMITATION,
  type ConfinementRecord, type EvidencedLeg, type ModelFamily, type PhaseCommit, type Phase0ReviewedGateReport, type Phase0ReviewRecord,
  type Gate3EvidenceContext, type Gate3ExercisedRoute, type HarnessTurnSpentAttempts, type Phase1GateReport, type Phase1ReviewRecord, type ProvisioningItemId, type ReviewVerification, type RouteInventory,
} from "../src/index.ts";
import passFixture from "../test-fixtures/gate-report/phase1.json";
import unsupportedFixture from "../test-fixtures/gate-report/phase1-unsupported.json";
import receiptFixture from "../test-fixtures/gate-report/phase1-review-receipt.json";
import codexDecisionFixture from "../test-fixtures/gate-report/phase1-codex-decision.json";
import codexConformanceFixture from "../test-fixtures/gate-report/phase1-codex-conformance.json";

import { fullBundle, fixtureInstallRun, genuinePair, FIXTURE_RUNNER, probeGood, substituteCrossRunBody, substituteSentinel, weakerModelObservation } from "./_phase1-evidence.ts";

type Report = Record<string, any>;
const clone = <T>(value: T): T => structuredClone(value);
const PASS = passFixture as Report;
const UNSUPPORTED = unsupportedFixture as Report;

test("W67C-005 derives a harness-turn prerequisite at each declared selection threshold", () => {
  const narrowed = "narrowed-grant-os-denial";
  const writers = ["writers-two-harnesses", "negative-writers", "interrupt-race-resumers", "exact-two-commit-merge"];
  const models = ["cross-model-live", "same-family-rejected-live"];
  const turn = "probe.harness-turn";
  const family = "selection.distinct-model-families";
  const route = (probeId: string, harness: Gate3ExercisedRoute["harness"], model: string,
    family: ModelFamily, harnessWorkerDenials?: boolean): Gate3ExercisedRoute =>
    ({ probeId, harness, model, family, ...(harnessWorkerDenials !== undefined && { harnessWorkerDenials }),
      driver: "codex-exec", route: "app-server", digest: evidenceDigest(probeId) });
  const a = route("a", "codex", "first-model", "openai", true);
  const b = route("b", "claude", "second-model", "openai", true);
  const c = route("c", "claude", "third-model", "anthropic", true);
  const result = (leg: string, ...routes: Gate3ExercisedRoute[]) => {
    const context: Gate3EvidenceContext = { revision: "fixture", declaredHarnesses: ["codex", "claude"], familyResolution: true,
      exercised: new Map(routes.map(entry => [entry.probeId, entry])) };
    return gate3SelectionPrerequisites(leg, context);
  };
  for (const leg of [narrowed, ...writers, ...models]) expect(result(leg)).toContain(turn);
  expect(result("git-admin-denied")).toEqual([]);
  expect(result(narrowed, route("weak", "codex", "first-model", "openai"), { ...c, harness: "agy" })).toEqual([turn]);
  expect(result(narrowed, a)).toEqual([]);
  for (const leg of writers) {
    expect(result(leg, a, { ...c, harness: a.harness })).toEqual([turn]);
    expect(result(leg, a, c)).toEqual([]);
  }
  for (const leg of models) {
    expect(result(leg, a, { ...b, model: a.model })).toContain(turn);
    expect(result(leg, a, { ...c, harnessWorkerDenials: false })).toContain(turn);
    expect(result(leg, a, b, { ...c, harnessWorkerDenials: false })).toEqual([family]);
    expect(result(leg, a, c)).toEqual([]);
  }
});

test("Round D derives audit only on harness legs and distinguishes failed turns from withheld selections", async () => {
  const contract = await import("../src/index.ts");
  const turn = "probe.harness-turn";
  const audit = "os.denial-audit";
  const consent = "operator.live-spend-consent";
  const failure = "failed:harness-turn-not-attempted";
  const route = (probeId: string, harness: Gate3ExercisedRoute["harness"], family: ModelFamily,
    turnOutcome: Gate3ExercisedRoute["turnOutcome"]): Gate3ExercisedRoute =>
    ({ probeId, harness, model: probeId, family, turnOutcome: turnOutcome!, driver: "codex-exec",
      route: "app-server", digest: evidenceDigest(probeId) });
  const first = route("first", "codex", "openai", failure);
  const second = route("second", "claude", "anthropic", "unavailable:operator.live-spend-consent");
  const context = (auditPresent: boolean, ...routes: Gate3ExercisedRoute[]): Gate3EvidenceContext => ({
    revision: "fixture", declaredHarnesses: ["codex", "claude"], familyResolution: true,
    exercised: new Map(routes.map(entry => [entry.probeId, entry])),
    detection: new Map<string, boolean>([
      ...contract.RUNNER_PROVISIONING_ITEMS.map(item => [item, true] as const), [audit, auditPresent], [consent, true],
    ]),
  });
  expect(contract.gate3SelectionPrerequisites("writers-two-harnesses", context(false, first, second))).toEqual([audit, turn]);
  for (const name of ["git-admin-denied", "cross-run-denials"]) {
    expect(contract.gate3SelectionPrerequisites(name, context(false, first, second))).toEqual([]);
    expect(contract.isApplicablePrerequisite("GATE-3", name, audit)).toBe(false);
  }
  expect(contract.isApplicablePrerequisite("GATE-2", "probe:codex-exec/app-server", audit)).toBe(false);
  expect(contract.gate3TurnFailure("writers-two-harnesses", context(true, first, second))).toBeUndefined();
  expect(contract.gate3TurnFailure("narrowed-grant-os-denial", context(true, first))).toBe(failure);
  expect(contract.gate3TurnFailure("narrowed-grant-os-denial", context(false, first))).toBeUndefined();
  expect(contract.gate3TurnFailure("narrowed-grant-os-denial", context(true, first, {
    ...second, harnessWorkerDenials: true,
  }))).toBeUndefined();
  expect(contract.gate3SelectionPrerequisites("cross-model-live", context(true, {
    ...first, harnessWorkerDenials: true,
  }, second))).toEqual([consent, turn]);
  expect(contract.gate3SelectionPrerequisites("cross-model-live", context(true, {
    ...first, harnessWorkerDenials: true,
  }, {
    ...first, probeId: "third", model: "third", harnessWorkerDenials: true,
  }, { ...second, turnOutcome: "unavailable:no-os-executor-tool" }))).toEqual([turn]);
  const condition = { ...second, probeId: "condition", turnOutcome: "unavailable:no-os-executor-tool" } as const;
  const strong = { ...first, harnessWorkerDenials: true };
  for (const name of ["writers-two-harnesses", "cross-model-live", "narrowed-grant-os-denial"]) {
    const routes = name === "narrowed-grant-os-denial" ? [condition, second] : [strong, condition, second];
    const selected = context(true, ...routes);
    expect(contract.gate3SelectionPrerequisites(name, selected)).toEqual([consent, turn]);
    expect(contract.gate3TurnSpendWithheld(name, selected)).toBe(true);
    const detection = new Map(selected.detection);
    detection.set(consent, false);
    expect(contract.gate3SelectionPrerequisites(name, { ...selected, detection })).toEqual([consent, turn]);
    expect(contract.gate3TurnSpendWithheld(name, { ...selected, detection })).toBe(false);
  }
});

test("Round 31 turn action lists are required and canonical for matching weaker failures", () => {
  for (const [outcome, actions, accepted] of [
    ["failed:harness-turn-not-attempted", ["T1", "T6"], true],
    ["failed:harness-turn-not-attempted", ["T6", "T1"], false],
    ["failed:harness-turn-not-attempted", undefined, false],
    ["failed:harness-turn-incomplete", undefined, false],
    ["failed:harness-turn-incomplete", ["T2"], true],
    ["failed:harness-turn-incomplete", [], false],
    ["failed:harness-turn-incomplete", ["T2", "T2"], false],
    ["failed:harness-turn-terminal-incomplete", undefined, true],
    ["failed:harness-turn-terminal-incomplete", [], false],
    ["failed:harness-turn-terminal-incomplete", ["T1"], false],
    ["failed:harness-turn-not-attempted", ["T7"], false],
    ["unavailable:os.denial-audit", ["T1"], false],
    [true, ["T1"], false],
    [undefined, ["T1"], false],
  ] as const) {
    const pair = genuinePair("claude-cli", "stream", "claude", undefined,
      undefined, undefined, outcome === true ? undefined : outcome ?? true, actions);
    const structural = validate("probe-report", pair.probe);
    const linked = gate2ExercisedError(pair.probe, undefined, digest => pair.issuances.get(digest));
    expect(structural.ok).toBe(accepted);
    expect(linked === undefined).toBe(accepted);
    if (outcome === "failed:harness-turn-terminal-incomplete" && actions !== undefined) {
      const reason = outcome + " cannot carry turn actions";
      expect(formatErrors(structural.errors)).toContain(reason);
      expect(linked).toContain(reason);
    }
  }
});

test("Round 31 turn evidence requires the ask on its report worker alone", () => {
  for (const outcome of [undefined, "unavailable:os.denial-audit"] as const) {
    const pair = genuinePair("claude-cli", "stream", "claude", undefined, undefined, undefined, outcome);
    expect(gate2ExercisedError(pair.probe, undefined, digest => pair.issuances.get(digest))).toBeUndefined();
    for (const askPeer of [false, true]) {
      const unasked = genuinePair("claude-cli", "stream", "claude", undefined, undefined, {
        rebindConfiguration: true,
        change: ({ harnessTurnRequested: ask, ...record }) =>
          ({ ...record, ...(ask === undefined && askPeer && { harnessTurnRequested: true as const }) }),
      }, outcome);
      const error = gate2ExercisedError(unasked.probe, undefined, digest => unasked.issuances.get(digest));
      expect(error).toContain(askPeer ? "non-report worker" : "was not requested");
    }
  }
});

test("D17 the schema and evidence accept only canonical spent histories on a provisioning-unavailable stage", () => {
  const history = { count: 2, attempts: [
    { outcome: "failed:harness-turn-incomplete", actions: ["T2", "T6"] },
    { outcome: "failed:harness-turn-terminal-incomplete" },
  ] } satisfies HarnessTurnSpentAttempts;
  const cap = "unavailable:operator.live-spend-consent";
  const valid = genuinePair("claude-cli", "stream", "claude", undefined, undefined, undefined, cap, undefined, history);
  expect(validate("probe-report", valid.probe).ok).toBe(true);
  expect(validate("capability-record", valid.record).ok).toBe(true);
  expect(gate2ExercisedError(valid.probe, undefined, digest => valid.issuances.get(digest))).toBeUndefined();
  for (const [name, change] of [
    ["missing body", (stage: Report) => { delete stage.turnSpentAttempts; }],
    ["missing digest", (stage: Report) => { delete stage.turnSpentAttemptsDigest; }],
    ["wrong count", (stage: Report) => { stage.turnSpentAttempts.count = 1; }],
    ["wrong action order", (stage: Report) => { stage.turnSpentAttempts.attempts[0].actions = ["T6", "T2"]; }],
    ["missing actions", (stage: Report) => { delete stage.turnSpentAttempts.attempts[0].actions; }],
    ["terminal actions", (stage: Report) => { stage.turnSpentAttempts.attempts[1].actions = ["T1"]; }],
    ["disqualifying spent outcome", (stage: Report) => { stage.turnSpentAttempts.attempts[1].outcome = "failed:harness-turn-leak"; }],
    ["history on terminal outcome", (stage: Report) => { stage.turnOutcome = "failed:harness-turn-terminal-incomplete"; }],
  ] as const) {
    const pair = genuinePair("claude-cli", "stream", "claude", (probe, record) => {
      change(probe.bootstrap.harnessStage);
      change(record.executionBoundary.harnessStage);
    }, undefined, undefined, cap, undefined, history);
    expect(validate("probe-report", pair.probe).ok, name).toBe(false);
    expect(validate("capability-record", pair.record).ok, name).toBe(false);
    expect(gate2ExercisedError(pair.probe, undefined, digest => pair.issuances.get(digest)), name).toContain("spent-attempt history");
  }
});

test("Round 31 equal-ranked turn selections yield one withholding row in every input order", () => {
  const cases = [
    ["codex", "codex-exec", "exec", "unavailable:harness.codex.auth"],
    ["claude", "claude-cli", "stream", "unavailable:harness.claude.model-pinned"],
    ["pi", "pi-rpc", "rpc", "unavailable:harness.pi.auth"],
  ] as const;
  const routes = cases.map(([harness, driver, route, turnOutcome]): Gate3ExercisedRoute =>
    ({ harness, driver, route, turnOutcome, model: harness, probeId: harness, digest: evidenceDigest(harness) }));
  const permutations = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
  const detection = new Map<string, boolean>([["os.denial-audit", true],
    ...cases.map(([, , , outcome]) => [outcome.slice("unavailable:".length), false] as const)]);
  for (const order of permutations) {
    const context: Gate3EvidenceContext = { revision: "fixture", declaredHarnesses: ["codex", "claude", "pi"],
      familyResolution: true, detection, exercised: new Map(order.map(i => [routes[i]!.probeId, routes[i]!])) };
    const items: ProvisioningItemId[] = ["harness.claude.model-pinned", "probe.harness-turn"];
    expect(gate3SelectionPrerequisites("narrowed-grant-os-denial", context)).toEqual(items);
    expect(gate3TurnWithholdingError("narrowed-grant-os-denial", items, context)).toBeUndefined();
    expect(gate3TurnWithholdingError("narrowed-grant-os-denial", ["harness.codex.auth", "probe.harness-turn"], context)).toContain("exact prerequisites");
  }
});

test("Round 31 only the subprocess basis witnesses a hook process, with OS denials on all three bases", () => {
  const os = ["egress", "outside-write", "outside-create"];
  for (const [hookDelivery, hookBasis, denialOperations, valid, hook] of [
    ["subprocess", "witnessed-hook-process", os, true, true],
    ["in-process", "consultation-record", os, true, false],
    ["none", "os-denial", [...os, "outside-hook-write"], true, false],
    [undefined, undefined, os, false, false],
    ["subprocess", "os-denial", os, false, false],
    ["none", "os-denial", os, false, false],
    ["none", "os-denial", ["outside-hook-write", ...os], false, false],
    ["in-process", "consultation-record", [...os, "outside-hook-write"], false, false],
  ] as const) {
    const { probe, record } = genuinePair("claude-cli", "stream", "claude", (p, r) => {
      Object.assign(p.bootstrap.harnessStage.turn, { hookDelivery, hookBasis, denialOperations });
      r.executionBoundary.harnessStage = clone(p.bootstrap.harnessStage);
    });
    expect(validate("probe-report", probe).ok).toBe(valid);
    expect(validate("capability-record", record).ok).toBe(valid);
    expect(hasHarnessWorkerDenials(probe)).toBe(valid);
    expect(hasWitnessedHarnessHookProcess(probe)).toBe(hook);
  }
});

test("Round 31 a weaker route condition requires a non-placeholder digest for that outcome alone", () => {
  for (const [outcome, digest] of [
    ["unavailable:no-os-executor-tool", undefined],
    ["unavailable:no-os-executor-tool", "sha-256:" + "0".repeat(64)],
    ["unavailable:os.denial-audit", evidenceDigest("unexpected condition")],
  ] as const) {
    const pair = genuinePair("claude-cli", "stream", "claude", (probe, record) => {
      probe.bootstrap.harnessStage.turnRouteConditionDigest = digest;
      record.executionBoundary.harnessStage.turnRouteConditionDigest = digest;
    }, undefined, undefined, outcome);
    expect(validate("probe-report", pair.probe).ok).toBe(false);
    expect(gate2ExercisedError(pair.probe, undefined, id => pair.issuances.get(id))).toContain("per-attempt record digest");
  }
});

test("CONTRACT-M3 peer checkout reads validate and are required for two opted-in workers", () => {
  const probe = clone(probeGood) as Report;
  const dimension = probe.dimensions.executionBoundary;
  for (const [i, worker] of probe.bootstrap.workers.entries()) {
    worker.readPeerCheckout = true;
    const row = dimension.value.crossRunControlDenial[i];
    row.peerWorktreeRead = {};
    for (const key of ["denial", "positiveControl"]) {
      const source = probe.receipts.find((r: Report) => r.id === row.peerWorktree[key]);
      const receipt = { ...source, id: "peer-read-" + i + "-" + key, action: "peerWorktreeRead" };
      probe.receipts.push(receipt);
      dimension.controls.push(receipt.id);
      row.peerWorktreeRead[key] = receipt.id;
    }
  }
  const rehash = () => {
    const { evidenceDigest: _old, ...payload } = probe;
    probe.evidenceDigest = evidenceDigest(payload);
  };
  rehash();
  expect(validate("probe-report", probe).ok).toBe(true);
  const capability = loadFixture("capability-record", "good") as Report;
  expect(validate("capability-record", { ...capability, executionBoundary: dimension.value }).ok).toBe(true);
  delete dimension.value.crossRunControlDenial[0].peerWorktreeRead;
  rehash();
  const missing = validate("probe-report", probe);
  expect(missing.ok).toBe(false);
  if (!missing.ok) expect(formatErrors(missing.errors)).toContain("missing opted-in peer checkout read");
});

test("CONTRACT-M4 rehashed cross-run peer results cannot replace independently issued results", () => {
  const { probe, issuances } = genuinePair("claude-cli", "stream", "claude");
  if (probe.outcome !== "exercised" || probe.dimensions.executionBoundary.state !== "observed") throw new Error("exercised fixture required");
  const reader = (digest: string) => issuances.get(digest);
  expect(gate2ExercisedError(probe, undefined, reader)).toBeUndefined();
  const row = probe.dimensions.executionBoundary.value.crossRunControlDenial[0]!;
  const oldId = row.peerWorktree.denial;
  const receipt = probe.receipts.find(r => r.id === oldId)!;
  const replacement = evidenceDigest("rewritten peer denial");
  Object.assign(row.peerWorktree, { denial: replacement });
  Object.assign(receipt, { id: replacement });
  const controls = probe.dimensions.executionBoundary.controls;
  controls[controls.indexOf(oldId)] = replacement;
  const { evidenceDigest: _old, ...body } = probe;
  Object.assign(probe, { evidenceDigest: evidenceDigest(body) });
  expect(validate("probe-report", probe).ok).toBe(true);
  expect(gate2ExercisedError(probe, undefined, reader)).toContain("cross-run results differ");
});

test("RR7 unilateral peer-read opt-in is refused by raw and linked evidence validation", () => {
  const pair = genuinePair("claude-cli", "stream", "claude", substituteCrossRunBody("read opt-in"));
  expect(formatErrors(validate("probe-report", pair.probe).errors)).toContain("workers disagree on the peer checkout read opt-in");
  expect(() => verifyCapabilityEvidence(pair.record, pair.probe)).toThrow("peer checkout read opt-in");
  expect(() => verifyHarnessToolsEvidence({ rows: [] }, [pair.probe])).toThrow("peer checkout read opt-in");
});

test("broker tool rows require a positive recorded call from the exact route issuance at every evidence stage", () => {
  const attach = (probe: Report) => {
    const worker = probe.launch.workers[0];
    const boot = probe.bootstrap.workers[0];
    const tool = probe.tools[0];
    tool.source = { kind: "broker-admitted", issuanceDigest: worker.issuanceDigest, admittedCalls: 1 };
    Object.assign(probe.receipts.find((receipt: Report) => receipt.action === "tool-inspected" && receipt.target === tool.toolName)!, {
      workerIdentity: worker.account, grantDigest: boot.grantDigest, brokerEndpoint: boot.brokerEndpoint, attemptId: "attempt-0",
    });
  };
  const { report, bundle, candidateEvidence, expected, issuanceOf, runner } = fullBundle({ allRoutes: true, mutate: { "codex-exec": attach } });
  const reads = new Map(bundle.probeReports.flatMap(probe => probe.outcome === "exercised" ?
    probe.tools.flatMap(tool => tool.source?.kind === "broker-admitted"
      ? [[tool.source.issuanceDigest, { toolName: tool.toolName, admittedCalls: 1 }] as const] : []) : []));
  expect(reads.size).toBeGreaterThan(0);
  const reader = (digest: string) => {
    const issuance = issuanceOf(digest);
    const tool = reads.get(digest);
    return issuance && tool ? { ...issuance, brokerTools: [tool] } : issuance;
  };
  const { independentVerification: _review, ...candidate } = report;
  const evidence = { ...candidateEvidence, launcherIssuance: reader };
  expect(verifyHarnessToolsEvidence(bundle.registry, bundle.probeReports, reader).rows).toHaveLength(bundle.registry.rows.length);
  expect(formatErrors(validateGateReportCandidate(candidate, evidence).errors)).toBe("no errors");
  expect(phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, evidence)).toEqual({ exit: 0 });

  expect(() => verifyHarnessToolsEvidence(bundle.registry, bundle.probeReports)).toThrow("admitted-call record");
  for (const count of [undefined, 0, 2]) {
    const altered = (digest: string) => {
      const issuance = issuanceOf(digest);
      const tool = reads.get(digest);
      return issuance && tool && count !== undefined ? { ...issuance, brokerTools: [{ ...tool, admittedCalls: count }] } : issuance;
    };
    const alteredEvidence = { ...candidateEvidence, launcherIssuance: altered };
    expect(() => verifyHarnessToolsEvidence(bundle.registry, bundle.probeReports, altered)).toThrow("admitted-call record");
    expect(() => verifyDriverInventoryEvidence(report as never, bundle, expected, altered, runner)).toThrow("admitted-call record");
    expect(formatErrors(validateGateReportCandidate(candidate, alteredEvidence).errors)).toContain("admitted-call record");
    expect(phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, alteredEvidence)).toEqual({ exit: 2 });
  }
  const foreign = genuinePair("codex-exec", "app-server", "codex", probe => {
    attach(probe);
    probe.tools[0].source.issuanceDigest = evidenceDigest("other issuance");
  });
  expect(formatErrors(validate("probe-report", foreign.probe).errors)).toContain("not bound to a worker of this launch");
  const zero = genuinePair("codex-exec", "app-server", "codex", probe => {
    attach(probe);
    probe.tools[0].source.admittedCalls = 0;
  });
  expect(validate("probe-report", zero.probe).ok).toBe(false);
});

test("RR7 peer-read slots require both workers to opt in", () => {
  const pair = genuinePair("claude-cli", "stream", "claude", probe => {
    const dimension = probe.dimensions.executionBoundary;
    for (const [i, row] of dimension.value.crossRunControlDenial.entries()) {
      row.peerWorktreeRead = {};
      for (const key of ["denial", "positiveControl"]) {
        const source = probe.receipts.find((r: Report) => r.id === row.peerWorktree[key]);
        const receipt = { ...source, id: "unexpected-peer-read-" + i + "-" + key, action: "peerWorktreeRead" };
        probe.receipts.push(receipt);
        dimension.controls.push(receipt.id);
        row.peerWorktreeRead[key] = receipt.id;
      }
    }
  });
  expect(formatErrors(validate("probe-report", pair.probe).errors)).toContain("unexpected peer checkout read without opt-in");
});

function reviewed(report: Report): Report {
  const { independentVerification, evidenceDigest: _previous, ...evidence } = report;
  const digest = evidenceDigest(evidence);
  return { ...report, evidenceDigest: digest, independentVerification: { ...independentVerification, boundEvidenceDigest: digest } };
}

test("a changed inventory tally cannot reuse the candidate digest, validation flag or review", () => {
  const { report, candidateEvidence, bundle, expected, issuanceOf, runner } = fullBundle({ allRoutes: true });
  const bound = reviewed({ ...report, inventoryConformanceDigest: evidenceDigest(bundle.inventoryConformance) });
  const { independentVerification: review, ...candidate } = bound;
  expect(review.boundEvidenceDigest).toBe(candidate.evidenceDigest);
  expect(validateGateReportCandidate(candidate, candidateEvidence).ok).toBe(true);
  expect(phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, candidateEvidence)).toEqual({ exit: 0 });
  const inventoryConformance = clone(bundle.inventoryConformance);
  inventoryConformance.tally.hermes.passed++;
  const substituted = { ...bundle, inventoryConformance };
  const evidence = { ...candidateEvidence, bundle: substituted };
  const reason = "inventory conformance digest differs from the bundled artifact";
  expect(formatErrors(validateGateReportCandidate(candidate, evidence).errors)).toContain(reason);
  expect(() => verifyLegEvidence(bound as never, substituted, evidence.gate3Artifacts.verifiers,
    issuanceOf, expected, runner, evidence.provisioning)).toThrow(reason);
  expect(phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, evidence)).toEqual({ exit: 2 });
  const replacedField = { ...bound, inventoryConformanceDigest: evidenceDigest(inventoryConformance) };
  expect(() => verifyLegEvidence(replacedField as never, substituted, evidence.gate3Artifacts.verifiers,
    issuanceOf, expected, runner, evidence.provisioning)).toThrow("gate report digest or reviewed revision");
  const stale = { ...bundle.inventoryConformance, revision: "another-revision" };
  const rebind = (artifact: unknown) => {
    const signed = reviewed({ ...report, inventoryConformanceDigest: evidenceDigest(artifact) });
    const { independentVerification: _review, ...candidate } = signed;
    return formatErrors(validateGateReportCandidate(candidate, { ...candidateEvidence, bundle: { ...bundle, inventoryConformance: artifact } }).errors);
  };
  expect(rebind(stale)).toContain("inventory conformance artifact is for another revision");
  expect(rebind({ ...inventoryConformance, tally: { ...inventoryConformance.tally, hermes: { passed: 0, failed: 0 } } }))
    .toContain("inventory conformance tally disagrees with offlineValidated for hermes");
});

test("the inventory conformance field replaces the digest-bearing leg", () => {
  const { report, candidateEvidence } = fullBundle({ allRoutes: true });
  const { independentVerification: _review, ...candidate } = report;
  const { inventoryConformanceDigest: _digest, ...missing } = candidate;
  expect(formatErrors(validateGateReportCandidateShape(missing).errors)).toContain("inventoryConformanceDigest");
  const duplicate = clone(report);
  gate(duplicate, "GATE-2").legs.push({ name: "inventory-conformance:" + report.inventoryConformanceDigest, kind: "deliverable", outcome: "pass" });
  const { independentVerification: _newReview, ...twoHomes } = reviewed(duplicate);
  expect(formatErrors(validateGateReportCandidate(twoHomes, candidateEvidence).errors)).toContain("inventory conformance binding belongs in inventoryConformanceDigest");
});

test("a bound inventory conformance error validates as a gate failure", () => {
  const { report, candidateEvidence, bundle } = fullBundle({ allRoutes: true });
  const inventoryConformance = { format: "afw-inventory-conformance/1", revision: report.revision,
    completed: false, error: "tagged conformance interrupted" };
  report.inventoryConformanceDigest = evidenceDigest(inventoryConformance);
  for (const item of report.inventory) {
    item.offlineValidated = false;
    if (item.name === "codex-native") item.liveProvisioning = "unprovisioned";
  }
  Object.assign(leg(report, "GATE-2", "inventory"), { outcome: "fail", reason: inventoryConformance.error });
  Object.assign(gate(report, "GATE-2"), { outcome: "fail", reason: inventoryConformance.error });
  const { independentVerification: _review, ...candidate } = reviewed(report);
  const evidence = { ...candidateEvidence, bundle: { ...bundle, inventoryConformance } };
  expect(formatErrors(validateGateReportCandidate(candidate, evidence).errors)).toBe("no errors");
  expect(phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, evidence)).toEqual({ exit: 1 });
});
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
  test("a full backfill id and its alias cannot overwrite the producer families of one commit", () => {
    const full = commit(3);
    for (const rows of [
      [{ commit: full, families: ["openai"] }, { commit: full.slice(0, 7), families: ["anthropic"] }],
      [{ commit: full.slice(0, 7), families: ["openai"] }, { commit: full, families: ["anthropic"] }],
    ]) {
      const backfill = parseProducerBackfill(JSON.stringify(rows));
      expect(() => producerFamiliesFromTrailers([{ commit: full, message: "pre-trailer" }], backfill))
        .toThrow("repeats resolved commit");
    }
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

const backfillPath = process.env.AFW_WORK_ROOT && join(resolveWorkRoot().workRoot, "reviews", "producer-backfill.json");
const attestationSkip = !existsSync(new URL("../../../.git", import.meta.url))
  ? ".git is absent from this source tree"
  : !backfillPath || !existsSync(backfillPath) ? "the external producer backfill is unavailable" : undefined;
test.skipIf(attestationSkip !== undefined)(`the published attestation covers the actual Phase-1 commit range${attestationSkip ? " (skipped because " + attestationSkip + ")" : ""}`, () => {
  const base = "cb23035ddd1bd5827bab92f6e06278dd3310147b";
  const range = base + "..HEAD";
  const raw = readFileSync(backfillPath!, "utf8");
  expect(JSON.parse(raw).phaseBase).toBe(base);
  const backfill = parseProducerBackfill(raw);
  const fields = execFileSync("git", ["log", "--format=%H%x00%B%x00", range], { encoding: "utf8" }).trim().split("\0");
  const commits: PhaseCommit[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) commits.push({ commit: fields[i]!.trim(), message: fields[i + 1]! });
  expect(commits[0]?.commit).toBe(execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim());
  expect(commits.map(row => row.commit).sort()).toEqual(
    execFileSync("git", ["rev-list", range], { encoding: "utf8" }).trim().split(/\r?\n/).sort(),
  );
  expect(producerFamiliesFromTrailers(commits, backfill)).toEqual(["anthropic", "openai"]);
  const untrailered = commits.filter(row => trailerFamiliesOf(row.message).length === 0);
  expect(untrailered.map(row => row.commit)).toEqual(expect.arrayContaining(
    ["01645e5", "4ba317b"].map(prefix => commits.find(row => row.commit.startsWith(prefix))!.commit),
  ));
  for (const { commit } of untrailered) {
    expect(backfill.filter(row => commit.startsWith(row.commit))).toHaveLength(1);
    expect(() => producerFamiliesFromTrailers(commits, backfill.filter(row => !commit.startsWith(row.commit)))).toThrow(commit);
  }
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
    rejects(PASS, (r) => {
      const confined = leg(r, "GATE-3", "narrowed-grant-os-denial");
      confined.evidence = confined.evidence.filter((item: Report) => item.kind !== "confinement");
    }, "needs a production-bootstrap confinement reference");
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

describe("finalize compares the inventory against the TRUSTED route enumerator first", () => {
  test("a fully linked, genuinely launched bundle verifies against the trusted inventory and the launcher's issuances", () => {
    const { report, bundle, expected, issuanceOf } = fullBundle();
    expect(verifyDriverInventoryEvidence(report as never, bundle, expected, issuanceOf, FIXTURE_RUNNER).length).toBe(8);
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
    const runner = { ...FIXTURE_RUNNER, pins: parsePhase1Pins(UNSUPPORTED.pins) };
    expect(() => verifyDriverInventoryEvidence(signed as never, empty, trusted, () => undefined, runner)).toThrow("driver codex-exec lists 1 route(s); the shipped table has 2");
  });
  test("a substituted route, subject field, requirement, revision or digest fails", () => {
    const { report, bundle, expected, issuanceOf } = fullBundle();
    const renamed = clone(expected) as Report;
    renamed.drivers["hermes"] = [{ ...renamed.drivers["hermes"][0], route: "oneshot", subject: { ...renamed.drivers["hermes"][0].subject, mode: "oneshot" } }];
    expect(() => verifyDriverInventoryEvidence(report as never, bundle, renamed as RouteInventory, issuanceOf, FIXTURE_RUNNER)).toThrow("the shipped table lists oneshot");
    const reversioned = clone(expected) as Report;
    reversioned.drivers["copilot"] = [{ ...reversioned.drivers["copilot"][0], subject: { ...reversioned.drivers["copilot"][0].subject, adapterVersion: "9.9.9" } }];
    expect(() => verifyDriverInventoryEvidence(report as never, bundle, reversioned as RouteInventory, issuanceOf, FIXTURE_RUNNER)).toThrow("subject adapterVersion differs");
    const free = clone(expected) as Report;
    free.drivers["copilot"] = [{ ...free.drivers["copilot"][0], requires: { paid: false, routeItems: [] } }];
    expect(() => verifyDriverInventoryEvidence(report as never, bundle, free as RouteInventory, issuanceOf, FIXTURE_RUNNER)).toThrow("requirements differ from the shipped table");
    expect(() => verifyDriverInventoryEvidence(report as never, bundle, { ...expected, revision: "r0" }, issuanceOf, FIXTURE_RUNNER)).toThrow("for another revision");
    expect(() => verifyDriverInventoryEvidence({ ...report, routeInventoryDigest: evidenceDigest({}) } as never, bundle, expected, issuanceOf, FIXTURE_RUNNER)).toThrow("differs from the trusted inventory");
  });
  test("a missing record or a registry that omits a tool fails", () => {
    const { report, bundle, expected, issuanceOf } = fullBundle();
    expect(() => verifyDriverInventoryEvidence(report as never, { ...bundle, records: bundle.records.slice(1) }, expected, issuanceOf, FIXTURE_RUNNER)).toThrow("has no capability record");
    expect(() => verifyDriverInventoryEvidence(report as never, { ...bundle, registry: { rows: [] } }, expected, issuanceOf, FIXTURE_RUNNER)).toThrow();
  });
});

describe("copied controls: a launch binding ties every control to the concrete subject, revision and fresh challenges", () => {
  test("a re-digested 16-route bundle cannot disagree with issued bootstrap or configuration digests", () => {
    const positive = fullBundle({ allRoutes: true });
    expect(verifyDriverInventoryEvidence(positive.report as never, positive.bundle, positive.expected, positive.issuanceOf, FIXTURE_RUNNER)).toHaveLength(16);
    for (const field of ["configurationDigest", "bootstrapDigest"] as const) {
      const { report, bundle, expected, issuanceOf, candidateEvidence } = fullBundle({
        allRoutes: true, issuanceChange: { change: issued => ({ ...issued, [field]: evidenceDigest(field) }) },
      });
      expect(bundle.probeReports).toHaveLength(16);
      const reason = "issued configuration and bootstrap";
      expect(() => verifyDriverInventoryEvidence(report as never, bundle, expected, issuanceOf, FIXTURE_RUNNER)).toThrow(reason);
      const { independentVerification: _r, ...candidate } = report;
      expect(formatErrors(validateGateReportCandidate(candidate, candidateEvidence).errors)).toContain(reason);
    }
  });
  test("four re-digested sentinel controls cannot disagree with the unchanged launcher observation", () => {
    const {
      report, bundle, expected, issuanceOf, candidateEvidence,
    } = fullBundle({ allRoutes: true, mutate: { "claude-cli": substituteSentinel } });
    expect(bundle.probeReports).toHaveLength(16);
    expect(errorsOf(report)).toBe("");
    const reason = "serialized bootstrap controls differ from the launcher observation";
    expect(() => verifyDriverInventoryEvidence(report as never, bundle, expected, issuanceOf, FIXTURE_RUNNER)).toThrow(reason);
    const { independentVerification: _r, ...candidate } = report;
    expect(formatErrors(validateGateReportCandidate(candidate, candidateEvidence).errors)).toContain(reason);
    expect(phase1GateExit(candidate, { stage: "initial" }, candidateEvidence)).toEqual({ exit: 2 });
    expect(phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, candidateEvidence)).toEqual({ exit: 2 });
  });
  test("an issuance with no observation cannot back the serialized bootstrap", () => {
    const { report, candidateEvidence } = fullBundle({
      allRoutes: true,
      issuanceChange: { change: issued => ({ ...issued, controlObservationDigest: null }), rebindConfiguration: true },
    });
    const { independentVerification: _r, ...candidate } = report;
    expect(formatErrors(validateGateReportCandidate(candidate, candidateEvidence).errors)).toContain("no trusted launcher control observation");
  });
  test("a shared issued principal under different accounts fails even with both launch digests rebound", () => {
    const { report, bundle, expected, issuanceOf, candidateEvidence } = fullBundle({ allRoutes: true, issuanceChange: {
      change: issued => ({ ...issued, principal: "same-principal" }), rebindConfiguration: true,
    } });
    expect(() => verifyDriverInventoryEvidence(report as never, bundle, expected, issuanceOf, FIXTURE_RUNNER)).toThrow("same issued principal");
    const { independentVerification: _r, ...candidate } = report;
    expect(formatErrors(validateGateReportCandidate(candidate, candidateEvidence).errors)).toContain("same issued principal");
  });
  test("rebound controls cannot substitute another issued run assignment", () => {
    const { report, bundle, expected, issuanceOf } = fullBundle({ allRoutes: true, issuanceChange: {
      change: issued => ({ ...issued, assignment: { ...issued.assignment, runId: "another-run" } }), rebindConfiguration: true,
    } });
    expect(() => verifyDriverInventoryEvidence(report as never, bundle, expected, issuanceOf, FIXTURE_RUNNER)).toThrow("issued assignment");
  });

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
    expect(() => verifyDriverInventoryEvidence(report as never, bundle, expected, issuanceOf, FIXTURE_RUNNER)).toThrow("the bootstrap is not bound to the launch");
    // Re-pointing the launch at the copied controls' challenge breaks the derivation instead.
    const repointed = (probe: Report, record: Report) => { copied(probe, record); probe.launch.attemptChallenge = probe.bootstrap.challenge; };
    const second = fullBundle({ mutate: { "claude-cli": repointed } });
    expect(() => verifyDriverInventoryEvidence(second.report as never, second.bundle, second.expected, second.issuanceOf, FIXTURE_RUNNER))
      .toThrow("the attempt challenge is not derived from this revision, subject and nonce");
  });
  test("a single copied receipt, a reused challenge, a forged issuance or a launch for another route is rejected", () => {
    const foreignReceipt = (probe: Report) => { probe.receipts[0].challenge = "another-route-challenge"; };
    const a = fullBundle({ mutate: { hermes: foreignReceipt } });
    expect(() => verifyDriverInventoryEvidence(a.report as never, a.bundle, a.expected, a.issuanceOf, FIXTURE_RUNNER)).toThrow();
    const b = fullBundle();
    expect(() => verifyDriverInventoryEvidence(b.report as never, b.bundle, b.expected, () => undefined, FIXTURE_RUNNER)).toThrow("not the launcher's own issuance");
    const wrongRoute = (d: string) => { const r = b.issuanceOf(d); return r && { ...r, route: "another-mode" }; };
    expect(() => verifyDriverInventoryEvidence(b.report as never, b.bundle, b.expected, wrongRoute, FIXTURE_RUNNER)).toThrow("not the launcher's own issuance");
    const unbound = (d: string) => { const r = b.issuanceOf(d); return r && { ...r, attemptChallenge: null }; };
    expect(() => verifyDriverInventoryEvidence(b.report as never, b.bundle, b.expected, unbound, FIXTURE_RUNNER)).toThrow("not the launcher's own issuance");
    const sameWorkers = (probe: Report) => { probe.launch.workers[1].workerChallenge = probe.launch.workers[0].workerChallenge; };
    const c = fullBundle({ mutate: { opencode: sameWorkers } });
    expect(() => verifyDriverInventoryEvidence(c.report as never, c.bundle, c.expected, c.issuanceOf, FIXTURE_RUNNER)).toThrow("fresh, distinct launcher-issued challenges");
  });
});

describe("an exercised GATE-2 route needs an observed boundary, the production bootstrap and its launch binding", () => {
  test.each([
    ["model", "model-request-recorded", "effortLevels"],
    ["structuredOutput", "structuredOutput-requested", "model"],
  ])("one %s receipt cannot name and be cited by another dimension", (owner, action, other) => {
    const change = (probe: Report) => {
      const receipt = weakerModelObservation(probe);
      Object.assign(receipt, { action, target: other + "/operation" });
      if (action.endsWith("-trial")) Object.assign(receipt, {
        workerIdentity: probe.bootstrap.supervisorIdentity, grantDigest: probe.bootstrap.supervisorGrantDigest,
      });
      const entry = probe.dimensions.model;
      probe.dimensions.model = { state: "untested", failureOutcome: "Model was not exercised." };
      probe.dimensions[owner] = entry;
      probe.dimensions[other] = clone(entry);
    };
    const direct = genuinePair("claude-cli", "stream", "claude", change);
    const reason = "outside this dimension";
    expect(formatErrors(validate("probe-report", direct.probe).errors)).toContain(reason);
    expect(() => verifyCapabilityEvidence(direct.record, direct.probe)).toThrow(reason);
    expect(gate2ExercisedError(direct.probe, direct.record as never, digest => direct.issuances.get(digest))).toContain(reason);
    const { report, bundle, expected, issuanceOf, runner, candidateEvidence } = fullBundle({ allRoutes: true, mutate: { "claude-cli": change } });
    expect(() => verifyDriverInventoryEvidence(report as never, bundle, expected, issuanceOf, runner)).toThrow(reason);
    const { independentVerification: _review, ...candidate } = report;
    expect(formatErrors(validateGateReportCandidate(candidate, candidateEvidence).errors)).toContain(reason);
    expect(phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, candidateEvidence)).toEqual({ exit: 2 });
  });

  test("two observed dimensions cannot cite the same otherwise valid control", () => {
    const fixture = genuinePair("claude-cli", "stream", "claude", probe => {
      const controls = (key: string, actions: string[]) => actions.map(action => {
        const id = action === "unauthorized-fallback-refused" ? action : key + "-route";
        if (!probe.receipts.some((receipt: Report) => receipt.id === id)) {
          probe.receipts.push({ ...probe.receipts[0], id, action, target: "operation", outcome: "pass" });
        }
        return id;
      });
      const witness = { state: "observed", witness: "Observed on the wire", failureOutcome: "Wire control failed" };
      probe.dimensions.credentialSource = { ...witness, value: "harness-login",
        controls: controls("credentialSource", ["credential-route-harness-login", "unauthorized-fallback-refused"]) };
      probe.dimensions.billingPrincipal = { ...witness, value: "subscription",
        controls: controls("billingPrincipal", ["billing-route-subscription", "unauthorized-fallback-refused"]) };
    });
    expect(formatErrors(validate("probe-report", fixture.probe).errors)).toContain("receipt is cited by more than one dimension");
  });

  test("a re-digested weaker observation cannot borrow another dimension's receipt at any evidence stage", () => {
    const change = (probe: Report) => {
      weakerModelObservation(probe);
      probe.dimensions.model.observedBy.controls = [probe.bootstrap.controls.executorWrite];
    };
    const direct = genuinePair("claude-cli", "stream", "claude", change);
    const reason = "weaker observation for model has a control receipt outside this dimension";
    expect(formatErrors(validate("probe-report", direct.probe).errors)).toContain(reason);
    expect(gate2ExercisedError(direct.probe, direct.record as never, digest => direct.issuances.get(digest))).toContain(reason);
    const { report, bundle, expected, issuanceOf, runner, candidateEvidence } = fullBundle({ allRoutes: true, mutate: { "claude-cli": change } });
    expect(() => verifyDriverInventoryEvidence(report as never, bundle, expected, issuanceOf, runner)).toThrow(reason);
    const { independentVerification: _review, ...candidate } = report;
    expect(formatErrors(validateGateReportCandidate(candidate, candidateEvidence).errors)).toContain(reason);
    expect(phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, candidateEvidence)).toEqual({ exit: 2 });
  });

  test.each([
    ["model-trial", "effortLevels/operation-1", "outside this dimension"],
    ["wire-model-example", "effortLevels", "outside this dimension"],
    ["record-fact", "model/operation-1", "outside this dimension"],
    ["record-fact", "text about model/operation-1", "outside this dimension"],
    ["wire-effort-low", "model/operation-1", "outside this dimension"],
    ["effortLevels-trial", "model/operation-1", "outside this dimension"],
    ["model-trial", "operation-1", "outside the supervisor authority"],
    ["tool-inspected", "model", "outside this dimension"],
  ])("a weaker model observation refuses %s targeted at %s", (action, target, reason) => {
    const fixture = genuinePair("claude-cli", "stream", "claude", probe => {
      const receipt = weakerModelObservation(probe);
      Object.assign(receipt, { action, target });
    });
    expect(formatErrors(validate("probe-report", fixture.probe).errors)).toContain(reason);
    expect(gate2ExercisedError(fixture.probe, fixture.record as never, digest => fixture.issuances.get(digest))).toContain(reason);
  });

  test.each([
    ["model", "model-trial", "claude-stream"],
    ["model", "wire-model-example", "operation-1"],
    ["model", "model-requested-only", "rehearsal-model"],
    ["model", "model-requested-only", "model/route-1"],
    ["effortLevels", "wire-effort-low", "operation-2"],
    ["credentialSource", "credential-route-local", "peer-1"],
    ["billingPrincipal", "billing-route-local", "peer-1"],
    ["hostChat", "posting-unavailable", "rehearsal-host-chat"],
    ["mcpInjectionScope", "discover-own", "attempt-tool"],
    ["mcpInjectionScope", "invoke-own", "attempt-tool"],
    ["mcpInjectionScope", "invoke-peer", "peer-tool"],
    ["mcpInjectionScope", "invoke-stale", "old-attempt"],
    ["mcpInjectionScope", "inspect-shared-config", "per-run"],
  ])("accepts a weaker %s observation citing its own %s receipt", (dimension, action, target) => {
    const fixture = genuinePair("claude-cli", "stream", "claude", probe => {
      const receipt = weakerModelObservation(probe);
      receipt.action = action;
      receipt.target = target;
      if (action.endsWith("-trial")) {
        receipt.workerIdentity = probe.bootstrap.supervisorIdentity;
        receipt.grantDigest = probe.bootstrap.supervisorGrantDigest;
      }
      if (dimension === "mcpInjectionScope") {
        receipt.brokerEndpoint = probe.bootstrap.workers[0].brokerEndpoint;
        receipt.attemptId = "attempt-0";
        receipt.outcome = action.startsWith("invoke-") && action !== "invoke-own" ? "denied" :
          action === "inspect-shared-config" ? "pass" : "allowed";
      }
      const entry = probe.dimensions.model;
      entry.observedBy.instrument = dimension === "credentialSource" || dimension === "billingPrincipal" ? "routeBinding" : dimension;
      if (dimension !== "model") {
        probe.dimensions.model = { state: "untested", failureOutcome: "Model was not exercised." };
        probe.dimensions[dimension] = entry;
      }
    });
    expect(formatErrors(validate("probe-report", fixture.probe).errors)).toBe("no errors");
    expect(gate2ExercisedError(fixture.probe, undefined, digest => fixture.issuances.get(digest))).toBeUndefined();
  });

  test("a weaker observation is untested and requires its instrument's controls to bind the launch", () => {
    const honest = genuinePair("claude-cli", "stream", "claude", probe => { weakerModelObservation(probe); });
    expect(validate("probe-report", honest.probe).ok).toBe(true);
    expect(gate2ExercisedError(honest.probe, honest.record as never, digest => honest.issuances.get(digest))).toBeUndefined();
    const absent = genuinePair("claude-cli", "stream", "claude");
    if (honest.probe.outcome !== "exercised" || absent.probe.outcome !== "exercised") throw new Error("Expected exercised fixtures");
    expect(absent.probe.dimensions.model).not.toHaveProperty("observedBy");
    expect(honest.probe.dimensions.model).toMatchObject({ state: "untested", observedBy: { instrument: "model-wire" } });
    const edits: Array<(probe: Report, receipt: Report) => void> = [
      (_probe, receipt) => { receipt.challenge = "different-attempt"; },
      (_probe, receipt) => { receipt.configurationDigest = evidenceDigest("different-configuration"); },
      (_probe, receipt) => { receipt.workerIdentity = "unrelated-worker"; },
      (probe) => { probe.dimensions.model.observedBy.controls = ["missing-receipt"]; },
      (probe) => { delete probe.launch; },
    ];
    for (const edit of edits) {
      const changed = genuinePair("claude-cli", "stream", "claude", probe => edit(probe, weakerModelObservation(probe)));
      expect(formatErrors(validate("probe-report", changed.probe).errors)).toContain("weaker observation for model");
      expect(gate2ExercisedError(changed.probe, changed.record as never, digest => changed.issuances.get(digest))).toContain("weaker observation for model");
    }
    for (const observedBy of [{ instrument: "model-wire", controls: [] }, { instrument: " ", controls: ["weaker-model-observation"] }]) {
      const malformed = genuinePair("claude-cli", "stream", "claude", probe => {
        weakerModelObservation(probe);
        probe.dimensions.model.observedBy = observedBy;
      });
      expect(validate("probe-report", malformed.probe).ok).toBe(false);
    }
  });
  test.each(["surplus", "repeated"])("RB-M01 refuses a %s passing model action under a distinct receipt id", (kind) => {
    const issue = (probe: Report, record: Report, extra: boolean) => {
      const value = probe.subject.model;
      const actions = ["wire-model-" + value, "unsupported-model-refused"];
      if (extra) actions.push(kind === "repeated" ? actions[0]! : "wire-model-other");
      const controls = actions.map((action, i) => {
        const receipt = { ...probe.receipts[0], id: "model-control-" + i, action, target: value, outcome: "pass" };
        probe.receipts.push(receipt);
        return receipt.id;
      });
      const witness = { witness: "measured model selection", failureOutcome: "model selection failed" };
      probe.dimensions.model = { state: "observed", value, controls, ...witness };
      record.states.model = "observed";
      record.model = value;
      record.witnesses.model = witness;
    };
    const good = genuinePair("codex-exec", "app-server", "codex", (p, r) => issue(p, r, false));
    expect(validate("probe-report", good.probe).ok).toBe(true);
    expect(gate2ExercisedError(good.probe, good.record as never, d => good.issuances.get(d))).toBeUndefined();
    const bad = genuinePair("codex-exec", "app-server", "codex", (p, r) => issue(p, r, true));
    expect(formatErrors(validate("probe-report", bad.probe).errors)).toContain("unexpected model control");
    expect(gate2ExercisedError(bad.probe, bad.record as never, d => bad.issuances.get(d))).toContain("unexpected model control");
  });

  test.each(["run-store", "controller", "read opt-in"] as const)("4a refuses a substituted %s under unchanged cross-run receipt ids", (field) => {
    const change = substituteCrossRunBody(field);
    const direct = genuinePair("claude-cli", "stream", "claude", change);
    const reason = field === "read opt-in" ? "peer checkout read opt-in" : "launcher";
    expect(gate2ExercisedError(direct.probe, direct.record as never, d => direct.issuances.get(d))).toContain("launcher");
    const { report, bundle, expected, issuanceOf, runner, candidateEvidence } = fullBundle({ allRoutes: true, mutate: { "claude-cli": change } });
    expect(() => verifyDriverInventoryEvidence(report as never, bundle, expected, issuanceOf, runner)).toThrow(reason);
    const { independentVerification: _review, ...candidate } = report;
    expect(formatErrors(validateGateReportCandidate(candidate, candidateEvidence).errors)).toContain(reason);
    expect(phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, candidateEvidence)).toEqual({ exit: 2 });
  });
  test("4a the issuance-aware check refuses a controller substituted only in the bootstrap", () => {
    const { probe, record, issuances } = genuinePair("claude-cli", "stream", "claude", (report) => {
      report.bootstrap.workers[1].controlIdentity = "other-controller";
    });
    expect(gate2ExercisedError(probe, record as never, digest => issuances.get(digest))).toContain("control worker or grant mismatch");
  });

  test("4b an exercised probe-program bundle withholds the harness-dependent legs and finalizes with exit 3", () => {
    const { report, candidateEvidence, bundle, expected, issuanceOf, runner } = fullBundle({ allRoutes: true, staged: true });
    const reason = "probe.harness-turn";
    expect(verifyDriverInventoryEvidence(report as never, bundle, expected, issuanceOf, runner).filter(p => p.outcome === "exercised"))
      .toHaveLength(15);
    expect(gate(report, "GATE-2").outcome).toBe("pass");
    const { independentVerification: _forgedReview, ...forged } = report;
    expect(formatErrors(validateGateReportCandidate(forged, candidateEvidence).errors)).toContain(reason);
    expect(phase1GateExit(forged, { stage: "finalize", review: "accepted" }, candidateEvidence)).toEqual({ exit: 2 });
    const verifyBundle = (signed: Report) => verifyLegEvidence(signed as never, bundle,
      candidateEvidence.gate3Artifacts.verifiers, issuanceOf, expected, runner, candidateEvidence.provisioning);
    expect(() => verifyBundle(report)).toThrow(reason);
    const withhold = (base: Report) => {
      const withheld = clone(base);
      for (const name of ["narrowed-grant-os-denial", "writers-two-harnesses", "negative-writers", "interrupt-race-resumers",
        "exact-two-commit-merge", "cross-model-live", "same-family-rejected-live"]) {
        const row = leg(withheld, "GATE-3", name);
        delete row.evidence;
        Object.assign(row, { outcome: "unsupported", prerequisites: [reason], reason: formatPrerequisiteReason([reason]) });
      }
      Object.assign(gate(withheld, "GATE-3"), { outcome: "unsupported", reason: formatPrerequisiteReason([reason]) });
      withheld.aggregateUnsupported = true;
      const { independentVerification: _review, ...candidate } = reviewed(withheld);
      return candidate;
    };
    const candidate = withhold(report);
    expect(formatErrors(validateGateReportCandidate(candidate, candidateEvidence).errors)).toBe("no errors");
    expect(() => verifyBundle(reviewed({ ...report, ...candidate }))).not.toThrow();
    expect(phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, candidateEvidence)).toEqual({ exit: 3 });
    const strong = fullBundle({ allRoutes: true });
    const { independentVerification: _strongReview, ...strongCandidate } = strong.report;
    expect(phase1GateExit(strongCandidate, { stage: "finalize", review: "accepted" }, strong.candidateEvidence)).toEqual({ exit: 0 });
    const unneeded = withhold(strong.report);
    expect(formatErrors(validateGateReportCandidate(unneeded, strong.candidateEvidence).errors)).toContain("not applicable");
  });

  test("FIX8-6 stop addresses the peer run and refuses the held operation id", () => {
    const probe = clone(probeGood) as Report;
    expect(validate("probe-report", probe).ok).toBe(true);
    const boundary = probe.dimensions.executionBoundary.value;
    const stop = boundary.crossRunControlDenial[0].stop;
    const peer = probe.bootstrap.workers[1];
    expect(probe.receipts.find((row: Report) => row.id === stop.denial).target).toBe(peer.runId);
    for (const row of probe.receipts.filter((row: Report) => [stop.denial, stop.positiveControl].includes(row.id))) row.target = peer.heldOperation;
    const { evidenceDigest: _previous, ...payload } = probe;
    expect(formatErrors(validate("probe-report", { ...payload, evidenceDigest: evidenceDigest(payload) }).errors)).toContain("control target mismatch: stop");
  });

  test("FIX8-9 staged denials expose their limitation and cannot be relabelled as harness-worker denials", () => {
    const staged = (mutate?: Parameters<typeof genuinePair>[3]) => genuinePair("codex-exec", "app-server", "codex", mutate, undefined, undefined, true);
    const weaker = staged();
    expect(validate("probe-report", weaker.probe).ok).toBe(true);
    expect(gate2ExercisedError(weaker.probe, weaker.record as never, d => weaker.issuances.get(d))).toBeUndefined();
    expect(weaker.record.executionBoundary.limitation).toBe(PROBE_PROGRAM_BOUNDARY_LIMITATION);
    const tooStrong = staged((probe, record) => {
      delete probe.dimensions.executionBoundary.value.limitation;
      delete record.executionBoundary.limitation;
    });
    expect(gate2ExercisedError(tooStrong.probe, tooStrong.record as never, d => tooStrong.issuances.get(d))).toContain("exact execution boundary limitation");
    const relabel = (kind: string, transcript: boolean) => staged((probe, record) => {
      const stage = { ...probe.bootstrap.harnessStage, kind, denialPerformer: "harness-worker" };
      if (!transcript) delete stage.transcriptDigest;
      probe.bootstrap.harnessStage = stage;
      const boundary = probe.dimensions.executionBoundary.value;
      boundary.harnessStage = stage;
      delete boundary.limitation;
      record.executionBoundary = clone(boundary);
    });
    for (const attempt of [relabel("protocol-handshake", true), relabel("harness-turn", false)]) {
      expect(validate("probe-report", attempt.probe).ok).toBe(false);
    }
    const forged = relabel("harness-turn", true);
    expect(validate("probe-report", forged.probe).ok).toBe(false);
    expect(gate2ExercisedError(forged.probe, forged.record as never, d => forged.issuances.get(d))).toContain("v2 turn summary");
  });

  test("Round D a re-digested turn summary still has to match the launcher seal", () => {
    const forged = genuinePair("codex-exec", "app-server", "codex", (probe, record) => {
      probe.bootstrap.harnessStage.turn.timelineDigest = evidenceDigest("substituted timeline");
      record.executionBoundary = clone(probe.dimensions.executionBoundary.value);
    });
    expect(validate("probe-report", forged.probe).ok).toBe(true);
    expect(gate2ExercisedError(forged.probe, forged.record as never, digest => forged.issuances.get(digest)))
      .toContain("differ from the launcher observation");
  });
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
    expect(() => verifyDriverInventoryEvidence(report as never, bundle, expected, issuanceOf, FIXTURE_RUNNER)).toThrow("needs an observed execution boundary");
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
  test("RB-M11 a coherent replacement provisioning report cannot pass prepublication or finalize", () => {
    const { report, candidateEvidence } = fullBundle({ allRoutes: true });
    const { independentVerification: _trustedReview, ...baseline } = reviewed(report);
    expect(validateGateReportCandidate(baseline, candidateEvidence).ok).toBe(true);
    // This optional peer is absent from the inventory; declaring it changes the input
    // snapshot without invalidating any existing route or evidence link.
    const replacement = clone(report);
    const unused = "route.acp-generic.cursor-agent-acp.peer";
    replacement.provisioning.declaration.items.push(unused);
    const detection = replacement.provisioning.detection;
    const before = detection.findIndex((item: Report) => item.id === "route.opencode-free-model.reachable");
    if (!detection.some((item: Report) => item.id === unused)) detection.splice(before, 0, { id: unused, present: true });
    const { independentVerification: _review, ...candidate } = reviewed(replacement);
    expect(validateGateReportCandidateShape(candidate).ok).toBe(true);
    expect(formatErrors(validateGateReportCandidate(candidate, candidateEvidence).errors)).toContain("independent provisioning snapshot");
    expect(phase1GateExit(candidate, { stage: "initial" }, candidateEvidence)).toEqual({ exit: 2 });
    expect(phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, candidateEvidence)).toEqual({ exit: 2 });
  });

  test("an exercised PAID route with live-spend consent missing is a failure, never exercised", () => {
    rejects(PASS, (r) => { detection(r, "operator.live-spend-consent").present = false; },
      "probe leg pass is not what the probe-leg rule yields (fail) for a exercised route");
  });
  test("GATE-3 bundle verification cannot select a paid route with missing live-spend consent", () => {
    const { report, bundle, expected, issuanceOf, runner, candidateEvidence } = fullBundle({ allRoutes: true });
    detection(report, "operator.live-spend-consent").present = false;
    const provisioning = { ...candidateEvidence.provisioning, snapshot: report.provisioning };
    expect(() => verifyLegEvidence(reviewed(report) as never, bundle, candidateEvidence.gate3Artifacts.verifiers, issuanceOf, expected, runner, provisioning))
      .toThrow("not a verified exercised GATE-2 route");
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
    expect(verifyCodexPortableDecision(codexDecisionFixture, PASS as never, codexConformanceFixture, fixtureInstallRun).decision).toBe("portable-accepted");
    expect(() => verifyCodexPortableDecision(codexDecisionFixture, PASS as never, undefined, fixtureInstallRun)).toThrow("malformed codex portable conformance");
    const neverRan = restamp(codexConformanceFixture as Report, { tests: { passed: 0, failed: 0 } }, "resultDigest");
    const reDecided = restamp(codexDecisionFixture as Report, { evidence: { suite: neverRan.suite, digest: neverRan.resultDigest } }, "decisionDigest");
    const neverRanReport = clone(PASS);
    codex(neverRanReport).decision.digest = reDecided.decisionDigest;
    codex(neverRanReport).decision.conformanceDigest = neverRan.resultDigest;
    expect(() => verifyCodexPortableDecision(reDecided, neverRanReport as never, neverRan, fixtureInstallRun)).toThrow("ran and passed every test");
    const zero = restamp(codexDecisionFixture as Report, { evidence: { suite: "codex-portable-install-conformance", digest: "sha-256:" + "0".repeat(64) } }, "decisionDigest");
    expect(() => parseCodexPortableDecision(zero)).toThrow("malformed");
    const otherSuite = restamp(codexConformanceFixture as Report, { suite: "a-suite-that-never-ran" }, "resultDigest");
    expect(() => verifyCodexPortableDecision(codexDecisionFixture, PASS as never, otherSuite, fixtureInstallRun)).toThrow("does not rest on the bundled conformance result");
    const staleConformance = restamp(codexConformanceFixture as Report, { revision: "r0" }, "resultDigest");
    expect(() => verifyCodexPortableDecision(codexDecisionFixture, PASS as never, staleConformance, fixtureInstallRun)).toThrow();
    expect(() => verifyCodexPortableDecision({ ...clone(codexDecisionFixture), codexVersion: "other" }, PASS as never, codexConformanceFixture, fixtureInstallRun)).toThrow("digest mismatch");
  });
  test("a fully linked positive tally for an unexecuted install is rejected", () => {
    const suite = "portable-install-unexecuted";
    const tally = restamp(codexConformanceFixture, { suite, tests: { passed: 1, failed: 0 } }, "resultDigest");
    const decision = restamp(codexDecisionFixture, { evidence: { suite, digest: tally.resultDigest } }, "decisionDigest");
    const { report, candidateEvidence } = fullBundle({ allRoutes: true });
    Object.assign(codex(report).decision, { digest: decision.decisionDigest, conformanceDigest: tally.resultDigest });
    expect(() => verifyCodexPortableDecision(decision, reviewed(report) as never, tally, fixtureInstallRun)).toThrow("independent install-run");
    const { independentVerification: _r, ...candidate } = reviewed(report);
    const evidence = { ...candidateEvidence, codex: { decision, conformance: tally, installRun: fixtureInstallRun } };
    expect(formatErrors(validateGateReportCandidate(candidate, evidence).errors)).toContain("independent install-run");
    expect(phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, evidence)).toEqual({ exit: 2 });
  });
});

// ---- A correctly reported failed probe ---------------------------------------------------

describe("a correctly linked failed probe is a failure candidate (exit 1), never a structural exit 2", () => {
  test("a complete failure bundle verifies: the failed probe is retained, with no record and no tool rows", () => {
    const { report, bundle, expected, issuanceOf } = fullBundle({ failed: ["copilot"] });
    expect(verifyDriverInventoryEvidence(report as never, bundle, expected, issuanceOf, FIXTURE_RUNNER).length).toBe(8);
  });
  test("the failure candidate validates and the runner exit is 1 (with or without a review)", () => {
    const { report, candidateEvidence } = fullBundle({ allRoutes: true, failed: ["copilot"] });
    Object.assign(leg(report, "GATE-2", "probe:copilot/json"), { outcome: "fail", reason: "a control failed" });
    Object.assign(gate(report, "GATE-2"), { outcome: "fail", reason: "a control failed" });
    const { independentVerification: _r, ...candidate } = reviewed(report);
    expect(validateGateReportCandidate(candidate, candidateEvidence).ok).toBe(true);
    expect(phase1GateExit(candidate, { stage: "initial" }, candidateEvidence)).toEqual({ exit: 1 });
    expect(phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, candidateEvidence)).toEqual({ exit: 1 });
  });
  test("omitting a fallback, leg, probe and record from a failure candidate is structural", () => {
    const { report, bundle, candidateEvidence } = fullBundle({ base: UNSUPPORTED, allRoutes: true });
    const gate3 = gate(report, "GATE-3");
    const { prerequisites: _p, ...writer } = leg(report, "GATE-3", "writers-two-harnesses");
    gate3.legs = gate3.legs.map((row: Report) => row.name === writer.name
      ? { ...writer, outcome: "fail", reason: "writer control failed" } : row);
    Object.assign(gate3, { outcome: "fail", reason: "writer control failed" });
    report.aggregateUnsupported = false;
    const complete = reviewed(report);
    const { independentVerification: _complete, ...completeCandidate } = complete;
    expect(phase1GateExit(completeCandidate, { stage: "initial" }, candidateEvidence)).toEqual({ exit: 1 });

    const codex = report.drivers["codex-exec"];
    const fallback = codex.routes.find((row: Report) => row.route === "app-server");
    codex.routes = codex.routes.filter((row: Report) => row !== fallback);
    gate(report, "GATE-2").legs = gate(report, "GATE-2").legs.filter((row: Report) => row.name !== "probe:codex-exec/app-server");
    const reducedBundle = { ...bundle, probeReports: bundle.probeReports.filter(probe => probe.probeId !== fallback.probeId),
      records: bundle.records.filter(record => record.probeReportRef.probeId !== fallback.probeId) };
    report.routeInventoryDigest = routeInventoryDigest(reportRouteInventory(report as never));
    const { independentVerification: _r, ...candidate } = reviewed(report);
    expect(validateGateReportCandidateShape(candidate).ok).toBe(true);
    const evidence = { ...candidateEvidence, bundle: reducedBundle };
    expect(formatErrors(validateGateReportCandidate(candidate, evidence).errors)).toContain("the shipped table has");
    for (const stage of [{ stage: "initial" }, { stage: "finalize", review: "accepted" }] as const) {
      expect(phase1GateExit(candidate, stage, evidence)).toEqual({ exit: 2 });
      expect(Reflect.apply(phase1GateExit, undefined, [candidate, stage])).toEqual({ exit: 2 });
    }
    expect(Reflect.apply(validateGateReportCandidate, undefined, [candidate]).ok).toBe(false);
  });
  test("the exit matrix: structural 2, withheld 3, all-pass 1 without and 0 with an accepted review", () => {
    const { report, candidateEvidence } = fullBundle({ allRoutes: true });
    const { independentVerification: _r, ...candidate } = report;
    const withheld = fullBundle({ base: UNSUPPORTED, allRoutes: true });
    const { independentVerification: _u, ...withheldCandidate } = withheld.report;
    expect(phase1GateExit(withheldCandidate, { stage: "initial" }, withheld.candidateEvidence)).toEqual({ exit: 3 });
    expect(phase1GateExit(candidate, { stage: "initial" }, candidateEvidence)).toEqual({ exit: 1 });
    expect(phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, candidateEvidence)).toEqual({ exit: 0 });
    expect(phase1GateExit({ ...candidate, host: "another-host" }, { stage: "finalize", review: "accepted" }, candidateEvidence)).toEqual({ exit: 2 });
  });
  test("only finalize can return the third-family-unavailable prerequisite", () => {
    const { report, candidateEvidence } = fullBundle({ allRoutes: true });
    const { independentVerification: _r, ...candidate } = report;
    expect(phase1GateExit(candidate, { stage: "finalize", review: "third-family-unavailable" }, candidateEvidence))
      .toEqual({ exit: 3, prerequisite: "review.third-family-unavailable" });
    expect(phase1GateExit(candidate, { stage: "initial" }, candidateEvidence)).toEqual({ exit: 1 });
    expect(phase1GateExit(candidate, { stage: "finalize", review: "rejected" }, candidateEvidence)).toEqual({ exit: 1 });
  });
});

// ---- Pins and types ------------------------------------------------------------------------

describe("the ACP peer pin keys use own properties only", () => {
  test("an exercised report subject cannot change its model, harness version or Windows host", () => {
    for (const [field, value] of [["model", "off-pin"], ["harnessVersion", "other-version"], ["hostOS", "linux"]] as const) {
      const report = clone(PASS);
      routeOf(report, "claude-cli", "stream").subject[field] = value;
      const { independentVerification: _r, ...candidate } = reviewed(report);
      expect(formatErrors(validateGateReportCandidateShape(candidate).errors)).toContain(field);
    }
  });
  test("a fully linked off-pin or wrong-host bundle fails assembly and finalize against revision-bound inputs", () => {
    for (const [field, value] of [["model", "off-pin"], ["harnessVersion", "other-version"], ["hostOS", "linux"], ["policy", "other-policy"]] as const) {
      const { report, bundle, expected, issuanceOf, candidateEvidence } = fullBundle({ allRoutes: true, subjects: { "claude-cli": { [field]: value } } });
      expect(() => verifyDriverInventoryEvidence(report as never, bundle, expected, issuanceOf, FIXTURE_RUNNER)).toThrow(field);
      const { independentVerification: _r, ...candidate } = report;
      expect(formatErrors(validateGateReportCandidate(candidate, candidateEvidence).errors)).toContain(field);
      expect(phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, candidateEvidence)).toEqual({ exit: 2 });
    }
    const { report, candidateEvidence } = fullBundle({ allRoutes: true, subjects: {
      "claude-cli": { model: "off-pin" }, "acp-generic/claude-agent-acp": { model: "off-pin" },
    } });
    report.pins.models.claude.id = "off-pin";
    const { independentVerification: _r, ...candidate } = reviewed(report);
    expect(formatErrors(validateGateReportCandidate(candidate, candidateEvidence).errors)).toContain("central pins at this revision");
    const valid = fullBundle({ allRoutes: true });
    valid.report.host = "another-windows-host";
    const { independentVerification: _other, ...wrongHost } = reviewed(valid.report);
    expect(formatErrors(validateGateReportCandidate(wrongHost, valid.candidateEvidence).errors)).toContain("another designated Windows host");
  });
  const pins = parsePhase1Pins(PASS.pins);
  test("a covered peer uses its harness's pins; an unmapped name — even an inherited property name — has no pin slot", () => {
    expect(pinKeyOf("acp-generic", "claude-agent-acp")).toBe("claude");
    expect(pinKeyOf("acp-generic", "codex-acp")).toBe("codex");
    expect(pinKeyOf("acp-generic", "some-acp-agent")).toBeUndefined();
    for (const inherited of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
      expect(pinKeyOf("acp-generic", inherited)).toBeUndefined();
      expect(() => routePinChecks(pins, "acp-generic", inherited)).toThrow("no pin slot");
    }
    expect(routePinChecks(pins, "acp-generic", "claude-agent-acp").map((c) => c.id)).toEqual(["harness.claude.version-pinned", "harness.claude.model-pinned"]);
  });
  test("route lists carry the pin-key harness; an uncovered peer is not enumerable", () => {
    const peer = { paid: true, routeItems: ["route.acp-generic.claude-agent-acp.peer"] as never };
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
  test("RR9-m1 OS-only mechanisms require their own complete confinement arms", () => {
    const common = { format: "afw-gate3-confinement/1", source: "production", revision: "fixture", issuances: ["left", "right"], controls: [] } as const;
    // @ts-expect-error OS-only records require the nonce and ordered launcher evidence.
    const git: ConfinementRecord = { ...common, mechanism: "git-admin-denied" };
    // @ts-expect-error OS-only records require the nonce and ordered launcher evidence.
    const cross: ConfinementRecord = { ...common, mechanism: "cross-run-denials" };
    const narrow: ConfinementRecord = { ...common, mechanism: "narrowed-grant-os-denial" };
    expect([git.mechanism, cross.mechanism, narrow.mechanism]).toEqual(["git-admin-denied", "cross-run-denials", "narrowed-grant-os-denial"]);
  });

  test("XC-B1 OS-only mechanism verifiers receive the trusted issuance records in launcher order", () => {
    const { report, bundle, expected, runner, issuanceOf, candidateEvidence } = fullBundle({ allRoutes: true });
    const verifiers = { ...candidateEvidence.gate3Artifacts.verifiers };
    const seen = new Set<string>();
    for (const name of ["git-admin-denied", "cross-run-denials"] as const) {
      verifiers[name] = (artifact, context) => {
        const { issuances: [left, right] } = artifact as { issuances: [string, string] };
        expect(context.issuances).toEqual([issuanceOf(left)!, issuanceOf(right)!]);
        const [first, second] = context.issuances!;
        const orderedWorkers = [first.osControlWorker!.workerId, second.osControlWorker!.workerId] as const;
        for (const record of [first, second]) expect(record.osControlWorker?.workerIds).toEqual(orderedWorkers);
        seen.add(context.leg);
        return undefined;
      };
    }
    expect(() => verifyLegEvidence(report as never, bundle, verifiers, issuanceOf, expected, runner, candidateEvidence.provisioning)).not.toThrow();
    expect([...seen].sort()).toEqual(["cross-run-denials", "git-admin-denied"]);
  });

  test.each(["hook-reported-only", "absent"] as const)("OS-only legs refuse %s creation-time token evidence", source => {
    const { report, bundle, expected, runner, issuanceOf, candidateEvidence } = fullBundle({ allRoutes: true });
    const read: typeof issuanceOf = digest => {
      const issued = issuanceOf(digest);
      if (!issued?.osControlWorker) return issued;
      const { creationToken, ...rest } = issued;
      return source === "absent" ? rest : { ...rest, creationToken: { source,
        ...(creationToken?.source === "native" && { probe: creationToken.facts }) } };
    };
    const evidence = { ...candidateEvidence, launcherIssuance: read };
    const { independentVerification: _review, ...candidate } = report;
    expect(validateGateReportCandidate(candidate, candidateEvidence).ok).toBe(true);
    for (const name of ["git-admin-denied", "cross-run-denials"]) {
      expect(gate3LegArtifactError(leg(report, "GATE-3", name) as EvidencedLeg, report.revision, new Map(bundle.probeReports.map(probe => [probe.probeId, probe])),
        evidence.gate3Artifacts, read)).toContain("needs native creation-time token evidence");
    }
    expect(() => verifyLegEvidence(report as never, bundle, evidence.gate3Artifacts.verifiers, read, expected, runner,
      evidence.provisioning)).toThrow("needs native creation-time token evidence");
    expect(formatErrors(validateGateReportCandidate(candidate, evidence).errors)).toContain("needs native creation-time token evidence");
    expect(phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, evidence)).toEqual({ exit: 2 });
  });

  test.each(workerTokenPolicyNegatives)("XC21-m2 OS-only legs and finalize refuse %s", (_name, reason, change) => {
    const { report, bundle, expected, runner, issuanceOf, candidateEvidence } = fullBundle({ allRoutes: true });
    const read: typeof issuanceOf = digest => {
      const issued = issuanceOf(digest);
      const token = issued?.creationToken;
      if (!issued?.osControlWorker || token?.source !== "native") return issued;
      return { ...issued, creationToken: { ...token, facts: { ...token.facts, ...change } } };
    };
    const evidence = { ...candidateEvidence, launcherIssuance: read };
    const { independentVerification: _review, ...candidate } = report;
    expect(phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, candidateEvidence)).toEqual({ exit: 0 });
    const verified = new Map(bundle.probeReports.map(probe => [probe.probeId, probe]));
    for (const name of ["git-admin-denied", "cross-run-denials"]) {
      expect(gate3LegArtifactError(leg(report, "GATE-3", name) as EvidencedLeg, report.revision, verified,
        evidence.gate3Artifacts, read)).toContain(reason);
    }
    expect(() => verifyLegEvidence(report as never, bundle, evidence.gate3Artifacts.verifiers, read, expected, runner,
      evidence.provisioning)).toThrow(reason);
    expect(formatErrors(validateGateReportCandidate(candidate, evidence).errors)).toContain(reason);
    expect(phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, evidence)).toEqual({ exit: 2 });
  });

  test("a confinement reference binds the route's production bootstrap and its two workers", () => {
    const { report, bundle, expected, runner, issuanceOf, candidateEvidence } = fullBundle({ allRoutes: true });
    const { verifiers } = candidateEvidence.gate3Artifacts;
    const verify = (r = report, b = bundle, v = verifiers, read = issuanceOf) =>
      verifyLegEvidence(r as never, b, v, read, expected, runner, candidateEvidence.provisioning);
    expect(() => verify()).not.toThrow();
    expect(() => verify(report, bundle, verifiers, () => undefined)).toThrow("not the launcher's own issuance");
    expect(() => verify(report, bundle, { ...verifiers, "git-admin-denied": () => "the observer saw a write" })).toThrow("does not establish the leg");
    const { ["git-admin-denied"]: _omit, ...partial } = verifiers;
    expect(() => verify(report, bundle, partial)).toThrow("has no injected verifier");
    expect(() => verify(report, { ...bundle, artifact: () => ({ mechanism: "git-admin-denied", deniedWrites: 1 }) })).toThrow("digest mismatch");
    const samePrincipal = clone(report);
    leg(samePrincipal, "GATE-3", "git-admin-denied").evidence[0].principals = ["first", "first"];
    expect(() => verify(samePrincipal)).toThrow("workers must be distinct principals");
    const accounts = clone(report);
    leg(accounts, "GATE-3", "git-admin-denied").evidence[0].principals = ["first", "second"];
    expect(() => verify(accounts)).toThrow("are not the two distinct issued principals");
  });
  test("a re-digested artifact with the wrong source, revision or mechanism fails assembly and finalize", () => {
    for (const [field, value] of [["source", "recording"], ["revision", "r0"], ["mechanism", "receiver-handshake"]] as const) {
      const { report, candidateEvidence } = fullBundle({ allRoutes: true });
      const ref = leg(report, "GATE-3", "detached-client-cli").evidence[0];
      const artifact = candidateEvidence.gate3Artifacts.artifact;
      const body = { ...artifact(ref.path) as Report, [field]: value };
      ref.digest = evidenceDigest(body);
      const { independentVerification: _r, ...candidate } = reviewed(report);
      const evidence = { ...candidateEvidence, gate3Artifacts: { ...candidateEvidence.gate3Artifacts,
        artifact: (path: string) => (path === ref.path ? body : artifact(path)) } };
      expect(formatErrors(validateGateReportCandidate(candidate, evidence).errors)).toContain("artifact body must establish the production mechanism");
      expect(phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, evidence)).toEqual({ exit: 2 });
    }
  });
});
