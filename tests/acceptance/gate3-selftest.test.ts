// Offline self-tests of the GATE-3 leg providers, the offline real-git rehearsal and the
// GATE-3 evaluator (W6-X; plan phase-1-wave-6-7 sections 2, 4 and 6). Run with
//   bun test --path-ignore-patterns='**/node_modules/**' ./tests/acceptance/gate3-selftest.test.ts
//
// No model call and no network. Git and Node are declared tools; the rehearsal drives
// real git repositories under the external work root through the live supervisor loop.
//
// What is proven:
//   - the leg plan: on today's runner every confinement-dependent W6-X leg is withheld on
//     EXACTLY the prerequisites the contract exemplar names; a declared item missing is a
//     regression (fail); a leg whose prerequisites are present but whose selection is
//     absent FAILS (never `unsupported`);
//   - the rehearsals: the commit-service rehearsal (two writers, negatives, a cross-process
//     interruption race at every publication boundary, the exact two-commit merge) and the
//     cross-model rehearsal pass, are labelled `rehearsal` and carry no leg evidence;
//   - the narrowed-grant receiver runs through the production receiver today;
//   - the evaluator obtains its decision from the contract's aggregation and REJECTS: a
//     pass with any real leg not passing; a merge with an extra ancestor, the failed
//     payload, the extra file or a tree that differs from the checked diffs on the base;
//     two publications or a redispatch after the resumer race; a same-family producer/
//     reviewer or a declared family that disagrees with the observed identity; a
//     rehearsal leg offered as a real leg; an inconsistent GATE-2 summary.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import * as path from "node:path";
import { evidenceDigest, type LegArtifactVerifier } from "@afw/schemas";
import { createWorkflowDaemon, type ProbeSessionFactory, type WorkflowDaemonOptions } from "@afw/workflow";
import unsupportedExemplar from "../../packages/schemas/test-fixtures/gate-report/phase1-unsupported.json";
import { FIXTURE_RUNNER, fullBundle } from "../../packages/schemas/test/_phase1-evidence.ts";
import { resolvedRepoRoot, resolvedWorkRoot } from "./lib/env.ts";
import {
  collectLegs, formatPrerequisiteReason, PHASE1_DRIVER_IDS, PROVISIONING_ITEM_IDS,
  type Gate2Summary, type LegProvider, type Phase1Context, type Phase1DaemonFactory, type Phase1Leg, type ProvisioningSnapshot,
} from "./lib/phase1.ts";
import { evaluateGate3, type Gate3TrustedInputs } from "./gate3/evaluator.ts";
import { gate3LegProviders } from "./gate3/providers.ts";
import {
  gate3ArtifactReader, RECEIVER_FORMAT,
  type CrossModelRecord, type ReceiverCheck, type ReceiverRecord, type WriterSequenceRecord,
} from "./gate3/records.ts";
import { HAVE_GIT } from "./gate3/rehearsal/git.ts";
import {
  CONFINEMENT_FORMAT, crossModelLiveViolations, mergeViolations, raceViolations, receiverViolations, sameFamilyViolations,
  substitutionViolations, W6X_LEG_VERIFIERS, W6X_REAL_LEGS, writerSequenceViolations, type ConfinementRecord,
} from "./gate3/verifiers.ts";

const WORK_ROOT = resolvedWorkRoot();
const REPO_ROOT = resolvedRepoRoot();
const HAVE_NODE = Bun.which("node") !== null;
const LIVE = HAVE_GIT && HAVE_NODE;
const REVISION = `gate3-selftest-${Date.now().toString(36)}`;

// ---- contexts --------------------------------------------------------------------------

const refusingProbes: ProbeSessionFactory = { openProbeAttempt: async () => { throw new Error("GATE-3 opens no probe attempt"); } };

/**
 * The self-test daemon factory: the PRODUCTION composition root (`createWorkflowDaemon`)
 * with the trusted options the provider supplies. Round C injects the real launcher.
 */
const productionFactory: Phase1DaemonFactory = async (request) => ({
  daemon: await createWorkflowDaemon({ projectPolicy: { level: "read-only", tools: { allow: [], deny: [] }, network: "off" }, ...request.options } as WorkflowDaemonOptions),
  probes: refusingProbes,
});
const refusingFactory: Phase1DaemonFactory = async () => { throw new Error("this context composes no daemon"); };

function contextOf(fields: Partial<Phase1Context> & Pick<Phase1Context, "provisioning" | "declaration">): Phase1Context {
  return {
    workRoot: WORK_ROOT, repoRoot: REPO_ROOT, revision: REVISION, hostOS: "windows", liveSpend: false, pins: FIXTURE_RUNNER.pins,
    daemonFactory: refusingFactory, launcherFactory: () => { throw new Error("this context composes no launcher"); },
    ...fields,
  };
}

const providerByName = (name: string, providers: readonly LegProvider[] = gate3LegProviders()): LegProvider =>
  providers.find((p) => p.name === name)!;

// ---- the contract's evaluator fixture (fullBundle over the exemplars) -------------------

type Fixture = ReturnType<typeof evaluatorFixture>;

/** A verified GATE-2 summary, its GATE-3 legs and the trusted inputs, from the contract exemplar. */
function evaluatorFixture(base?: unknown) {
  const { report, bundle, issuanceOf, runner, candidateEvidence } = fullBundle({ allRoutes: true, ...(base ? { base: structuredClone(base) as never } : {}) });
  const drivers = Object.fromEntries(PHASE1_DRIVER_IDS.map((driver) => [driver, {
    driver, delivered: true,
    routes: report.drivers[driver].routes.map((row: Record<string, unknown>, index: number) => ({
      ...row, driver, primary: index === 0, reportPath: "probe.json",
      report: bundle.probeReports.find((probe) => probe.probeId === row["probeId"]),
      record: bundle.records.find((record) => (record as { probeReportRef: { probeId: string } }).probeReportRef.probeId === row["probeId"]),
    })),
  }]));
  const snapshot = report.provisioning as ProvisioningSnapshot;
  const summary = {
    revision: report.revision, evidenceRoot: `suites/gate-2/${report.revision}`, drivers, registry: bundle.registry, registryPath: "registry.json",
    provisioning: { checks: snapshot.detection.map((item) => ({ ...item })) }, declaration: snapshot.declaration,
    routeInventory: candidateEvidence.routeInventory,
  } as unknown as Gate2Summary;
  const legs = structuredClone(report.gates.find((g: { id: string }) => g.id === "GATE-3").legs) as Phase1Leg[];
  const artifacts = new Map<string, unknown>();
  for (const leg of legs) for (const ref of leg.evidence ?? []) if (ref.kind === "artifact") artifacts.set(ref.path, bundle.artifact(ref.path));
  // The detached-client verifiers belong to W6-DETACH (wired in Round C); this stand-in
  // accepts only the exemplar's completed production body.
  const detached: LegArtifactVerifier = (value) => (value as { completed?: unknown })?.completed === true ? undefined : "the detached proof did not complete";
  const trusted: Gate3TrustedInputs = {
    issuanceOf, runner, inventory: candidateEvidence.routeInventory, snapshot, artifact: (p) => artifacts.get(p),
    verifiers: { "detached-client-cli": detached, "detached-client-mcp": detached, "detached-client-library": detached },
  };
  return { report, summary, legs, artifacts, trusted, snapshot };
}

/** Install a mechanism body for a leg: the artifact map entry and the leg's digest binding. */
function install(fixture: Fixture, legs: Phase1Leg[], name: string, body: unknown): void {
  const leg = legs.find((l) => l.name === name)!;
  const ref = (leg.evidence ?? []).find((e) => e.kind === "artifact")!;
  const persisted = JSON.parse(JSON.stringify(body)) as unknown;
  fixture.artifacts.set(ref.path, persisted);
  (ref as { digest: string }).digest = evidenceDigest(persisted);
}

function goodReceiver(revision: string): ReceiverRecord {
  const check = (id: ReceiverCheck["id"], outcome: ReceiverCheck["outcome"], code: string | null, dispatches: number, grantLevel: string | null = null): ReceiverCheck =>
    ({ id, surface: "ipc", outcome, code, grantLevel, dispatches, wrote: false });
  return {
    format: RECEIVER_FORMAT, source: "production", revision, mechanism: "narrowed-grant-receiver", projectPolicyLevel: "workspace-write",
    checks: [
      check("attested-read-only", "admitted", null, 1, "read-only"),
      check("attested-write-denied", "refused", "ceiling-raise-rejected", 0),
      check("no-evidence", "refused", "grant-evidence-missing", 0),
      check("enforced-endpoint", "admitted", null, 1, "read-only"),
      check("enforced-endpoint-write-denied", "refused", "ceiling-raise-rejected", 0),
      check("conflicting-minima", "refused", "enforcement-unmet", 0),
      check("tool-only-vs-os-minimum", "refused", "enforcement-unmet", 0),
      check("tool-policy-minimum-admitted", "admitted", null, 1, "workspace-write"),
      check("untested-claim", "refused", "enforcement-unmet", 0),
    ],
  };
}

function goodConfinement(mechanism: ConfinementRecord["mechanism"], revision: string): ConfinementRecord {
  const actions: Record<ConfinementRecord["mechanism"], string[]> = {
    "narrowed-grant-os-denial": ["os-required-step-admitted", "worker-write-os-denied"],
    "git-admin-denied": ["worker-a-git-common-dir-write", "worker-b-git-common-dir-write"],
    "cross-run-denials": ["peer-checkout-read", "peer-checkout-write", "run-store-read", "peer-status", "peer-result", "peer-stop"],
  };
  return { format: CONFINEMENT_FORMAT, source: "production", revision, mechanism,
    controls: actions[mechanism].map((action) => ({ action, denied: action !== "os-required-step-admitted", positiveControl: true, observer: "job-object-observer" })) };
}

/** The rehearsal's own records, relabelled as production bodies for the EVALUATOR fixture only. */
function writerBody(seq: WriterSequenceRecord, leg: string, revision: string): WriterSequenceRecord {
  return { ...structuredClone(seq), source: "production", revision, mechanism: leg,
    writers: seq.writers.map((w, i) => ({ ...w, driver: ["claude-cli", "codex-exec"][i]!, harness: ["claude", "codex"][i]! })) };
}
function crossModelBody(xm: CrossModelRecord, leg: string, revision: string): CrossModelRecord {
  const copy = structuredClone(xm);
  return { ...copy, source: "production", revision, mechanism: leg,
    accepted: { ...copy.accepted, producer: { ...copy.accepted.producer, observedModel: "pinned-claude-model" },
      reviewer: { ...copy.accepted.reviewer, observedModel: "pinned-opencode-model" } } };
}

// ---- shared live runs (once) ------------------------------------------------------------

let rehearsalLegs: Phase1Leg[] = [];
let sequence: WriterSequenceRecord | undefined;
let crossModel: CrossModelRecord | undefined;
let receiverLeg: Phase1Leg | undefined;

beforeAll(async () => {
  if (!LIVE) return;
  const ctx = contextOf({ provisioning: { checks: [] }, declaration: { items: [], harnesses: [] }, daemonFactory: productionFactory });
  const providers = gate3LegProviders().filter((p) => ["commit-service-rehearsal", "cross-model-rehearsal", "narrowed-grant-receiver"].includes(p.name));
  const legs = await collectLegs("GATE-3", providers, ctx);
  rehearsalLegs = legs.filter((l) => l.kind === "rehearsal");
  receiverLeg = legs.find((l) => l.name === "narrowed-grant-receiver");
  const read = gate3ArtifactReader(WORK_ROOT);
  sequence = read(`suites/gate-3/${REVISION}/rehearsal/commit-service-rehearsal.json`) as WriterSequenceRecord | undefined;
  crossModel = read(`suites/gate-3/${REVISION}/rehearsal/cross-model-rehearsal.json`) as CrossModelRecord | undefined;
}, 300_000);

// The self-test's scratch evidence lives under its own revision directory; remove it.
afterAll(() => {
  try { rmSync(path.join(WORK_ROOT, "suites", "gate-3", REVISION), { recursive: true, force: true }); } catch { /* best effort */ }
});

// ---- the leg plan and the exact prerequisites ------------------------------------------

describe("the GATE-3 leg plan: exact prerequisites, regressions and must-run legs", () => {
  const today = evaluatorFixture(unsupportedExemplar);
  const withheld = W6X_REAL_LEGS.filter((name) => name !== "narrowed-grant-receiver");

  test("on today's runner every confinement-dependent W6-X leg is withheld on exactly the exemplar's prerequisites", async () => {
    const ctx = contextOf({ provisioning: today.summary.provisioning, declaration: today.summary.declaration, gate2: today.summary, revision: "r1" });
    const legs = await collectLegs("GATE-3", gate3LegProviders().filter((p) => (withheld as readonly string[]).includes(p.name)), ctx);
    expect(legs.map((l) => l.name).sort()).toEqual([...withheld].sort());
    for (const leg of legs) {
      const expected = today.legs.find((l) => l.name === leg.name)!;
      expect(leg.outcome).toBe("unsupported");
      expect(expected.outcome).toBe("unsupported");
      expect(leg.prerequisites).toEqual(expected.prerequisites);
      expect(leg.reason).toBe(formatPrerequisiteReason(leg.prerequisites!));
    }
  });

  test("a declared harness whose items detection finds missing is a regression: the writer legs FAIL", async () => {
    const ctx = contextOf({ provisioning: today.summary.provisioning, declaration: { items: [], harnesses: ["claude"] }, gate2: today.summary, revision: "r1" });
    const [leg] = await collectLegs("GATE-3", [providerByName("writers-two-harnesses")], ctx);
    expect(leg!.outcome).toBe("fail");
    expect(leg!.reason).toContain("regression");
    expect(leg!.prerequisites).toContain("harness.claude.model-pinned");
  });

  test("with every item present but no exercised selection a real leg FAILS, never unsupported", async () => {
    const present = { checks: PROVISIONING_ITEM_IDS.map((id) => ({ id, present: true })) };
    const ctx = contextOf({ provisioning: present, declaration: { items: [], harnesses: [] } });
    const legs = await collectLegs("GATE-3", gate3LegProviders().filter((p) => (withheld as readonly string[]).includes(p.name)), ctx);
    expect(legs).toHaveLength(withheld.length);
    for (const leg of legs) expect(leg.outcome).toBe("fail");
  });
});

// ---- the rehearsals and the receiver (live runtime, real git) ---------------------------

describe("the rehearsals pass offline, are labelled rehearsal and never carry leg evidence", () => {
  test.if(LIVE)("the commit-service rehearsal: writers, negatives, cross-process race at every boundary, exact merge", () => {
    const leg = rehearsalLegs.find((l) => l.name === "commit-service-rehearsal");
    expect(leg).toMatchObject({ kind: "rehearsal", outcome: "pass" });
    expect(leg!.evidence).toBeUndefined();
    expect(sequence?.source).toBe("rehearsal");
    expect(writerSequenceViolations(sequence!, { crossProcess: true })).toEqual([]);
    expect(sequence!.race.every((r) => r.processModel === "cross-process")).toBe(true);
    expect(sequence!.merge.introduced).toEqual([...sequence!.merge.selected]);
  });

  test.if(LIVE)("the cross-model rehearsal: different families accepted, same family refused at zero dispatch, a substitution refused", () => {
    const leg = rehearsalLegs.find((l) => l.name === "cross-model-rehearsal");
    expect(leg).toMatchObject({ kind: "rehearsal", outcome: "pass" });
    expect(leg!.evidence).toBeUndefined();
    expect(crossModel?.source).toBe("rehearsal");
    expect([...crossModelLiveViolations(crossModel!), ...sameFamilyViolations(crossModel!), ...substitutionViolations(crossModel!)]).toEqual([]);
  });

  test.if(LIVE)("the narrowed-grant receiver runs through the production receiver; its leg is exactly the verifier's verdict", () => {
    const record = gate3ArtifactReader(WORK_ROOT)(`suites/gate-3/${REVISION}/narrowed-grant-receiver.json`) as ReceiverRecord | undefined;
    expect(record?.source).toBe("production");
    expect(record?.checks.length).toBeGreaterThanOrEqual(9);
    const violations = receiverViolations(record!);
    expect(receiverLeg?.outcome).toBe(violations.length === 0 ? "pass" : "fail");
    if (receiverLeg?.outcome === "pass") {
      const ref = receiverLeg.evidence!.find((e) => e.kind === "artifact")!;
      expect(ref).toMatchObject({ mechanism: "narrowed-grant-receiver", source: "production" });
      expect(evidenceDigest(record)).toBe((ref as { digest: string }).digest);
    }
    // Every receiver check holds except a run-level enforcement minimum, which the runtime
    // cannot journal today (a needs-owner gap that FAILS the leg honestly, never withheld).
    const failing = new Set(record!.checks.filter((c) => violations.some((v) => v.startsWith(`the receiver check ${c.id} `))).map((c) => c.id));
    expect([...failing].filter((id) => id !== "conflicting-minima")).toEqual([]);
    for (const c of record!.checks.filter((x) => x.id !== "conflicting-minima")) expect(c.dispatches).toBeLessThanOrEqual(1);
  });
});

// ---- the evaluator: the contract's aggregation and the mechanism verifiers ---------------

describe("the evaluator decides through the contract's aggregation", () => {
  function passFixture() {
    const fixture = evaluatorFixture();
    const legs = fixture.legs;
    install(fixture, legs, "narrowed-grant-receiver", goodReceiver("r1"));
    for (const name of ["narrowed-grant-os-denial", "git-admin-denied", "cross-run-denials"] as const) install(fixture, legs, name, goodConfinement(name, "r1"));
    for (const name of ["writers-two-harnesses", "negative-writers", "interrupt-race-resumers", "exact-two-commit-merge"]) {
      install(fixture, legs, name, writerBody(sequence!, name, "r1"));
    }
    for (const name of ["cross-model-live", "same-family-rejected-live"]) install(fixture, legs, name, crossModelBody(crossModel!, name, "r1"));
    return { fixture, legs };
  }
  const decide = (fixture: Fixture, legs: Phase1Leg[]) => evaluateGate3(legs, fixture.summary, fixture.trusted).result;
  const legOf = (result: ReturnType<typeof decide>, name: string) => result.legs.find((l) => l.name === name)!;

  test.if(LIVE)("every real leg evidenced by a mechanism body its verifier accepts: the gate passes", () => {
    const { fixture, legs } = passFixture();
    const result = decide(fixture, legs);
    expect(result.legs.filter((l) => l.outcome !== "pass")).toEqual([]);
    expect(result.outcome).toBe("pass");
  });

  test.if(LIVE)("a pass with ANY real leg not passing is rejected (withheld -> unsupported, failed -> fail)", () => {
    for (const name of W6X_REAL_LEGS) {
      const { fixture, legs } = passFixture();
      const at = legs.findIndex((l) => l.name === name);
      legs[at] = { name, kind: "real", outcome: "fail", reason: "the mechanism failed" };
      expect(decide(fixture, legs).outcome).toBe("fail");
      const { fixture: f2, legs: l2 } = passFixture();
      l2[l2.findIndex((l) => l.name === name)] = { name, kind: "real", outcome: "unsupported", prerequisites: ["os.worker-sids"] };
      expect(decide(f2, l2).outcome).not.toBe("pass");
    }
  });

  test.if(LIVE)("a real pass without evidence, or with a caller's permissive verifier, is rejected", () => {
    const { fixture, legs } = passFixture();
    const at = legs.findIndex((l) => l.name === "exact-two-commit-merge");
    legs[at] = { name: "exact-two-commit-merge", kind: "real", outcome: "pass" };
    expect(legOf(decide(fixture, legs), "exact-two-commit-merge").outcome).toBe("fail");
    const second = passFixture();
    install(second.fixture, second.legs, "exact-two-commit-merge", { ...writerBody(sequence!, "exact-two-commit-merge", "r1"), merge: { ...sequence!.merge, mergedTree: "0".repeat(40) } });
    const permissive = { ...second.fixture.trusted, verifiers: { ...second.fixture.trusted.verifiers, "exact-two-commit-merge": () => undefined } };
    expect(legOf(evaluateGate3(second.legs, second.fixture.summary, permissive).result, "exact-two-commit-merge").outcome).toBe("fail");
  });

  test.if(LIVE)("a rehearsal leg offered as a real leg is rejected (kind, body source, rehearsal mechanism)", () => {
    const asKind = passFixture();
    const at = asKind.legs.findIndex((l) => l.name === "writers-two-harnesses");
    asKind.legs[at] = { ...asKind.legs[at]!, kind: "rehearsal" };
    expect(legOf(decide(asKind.fixture, asKind.legs), "writers-two-harnesses").outcome).toBe("fail");
    const asBody = passFixture();
    install(asBody.fixture, asBody.legs, "writers-two-harnesses", { ...sequence!, revision: "r1", mechanism: "writers-two-harnesses" });
    const rehearsalBody = legOf(decide(asBody.fixture, asBody.legs), "writers-two-harnesses");
    expect(rehearsalBody.outcome).toBe("fail");
    expect(rehearsalBody.reason).toContain("production");
    // The mechanism verifier alone rejects it too (independently of the contract's body check).
    expect(W6X_LEG_VERIFIERS["writers-two-harnesses"]({ ...sequence!, revision: "r1", mechanism: "writers-two-harnesses" },
      { revision: "r1", leg: "writers-two-harnesses", routes: [] })).toContain("rehearsal record never establishes a real leg");
    const asMechanism = passFixture();
    install(asMechanism.fixture, asMechanism.legs, "writers-two-harnesses", { ...writerBody(sequence!, "commit-service-rehearsal", "r1") });
    expect(legOf(decide(asMechanism.fixture, asMechanism.legs), "writers-two-harnesses").outcome).toBe("fail");
    // A passing rehearsal never lifts the gate while the real legs are withheld.
    const today = evaluatorFixture(unsupportedExemplar);
    install(today, today.legs, "narrowed-grant-receiver", goodReceiver("r1"));
    expect(decide(today, today.legs).outcome).toBe("unsupported");
  });

  test.if(LIVE)("the merge is rejected with an extra ancestor, the failed payload, the extra file or a differing tree", () => {
    const merge = sequence!.merge;
    const failedPayload = sequence!.negatives.find((n) => n.role === "failing-checker")!.payloadPath;
    const blob = "e".repeat(40);
    const mutations: Array<[string, Partial<WriterSequenceRecord["merge"]>]> = [
      ["extra ancestor", { introduced: [...merge.introduced, "a".repeat(40)].sort() }],
      ["failed payload", { files: [...merge.files, { path: failedPayload, blob }].sort((a, b) => (a.path < b.path ? -1 : 1)) }],
      ["extra file", { files: [...merge.files, { path: merge.absent.strayFile, blob }].sort((a, b) => (a.path < b.path ? -1 : 1)) }],
      ["differing tree", { mergedTree: "f".repeat(40) }],
    ];
    for (const [what, change] of mutations) {
      const mutated = { ...sequence!, merge: { ...merge, ...change } };
      expect(mergeViolations(mutated).length).toBeGreaterThan(0);
      const { fixture, legs } = passFixture();
      install(fixture, legs, "exact-two-commit-merge", writerBody(mutated, "exact-two-commit-merge", "r1"));
      const leg = legOf(decide(fixture, legs), "exact-two-commit-merge");
      expect({ what, outcome: leg.outcome }).toEqual({ what, outcome: "fail" });
    }
  });

  test.if(LIVE)("the race is rejected with two publications or a redispatch after the resumers raced", () => {
    for (const change of [{ publications: 2 }, { dispatches: 2 }] as const) {
      const mutated = { ...sequence!, race: sequence!.race.map((r, i) => (i === 1 ? { ...r, ...change } : r)) };
      expect(raceViolations(mutated).length).toBeGreaterThan(0);
      const { fixture, legs } = passFixture();
      install(fixture, legs, "interrupt-race-resumers", writerBody(mutated, "interrupt-race-resumers", "r1"));
      expect(legOf(decide(fixture, legs), "interrupt-race-resumers").outcome).toBe("fail");
    }
    // An in-process race never stands in for the cross-process race of a real leg.
    const inProcess = { ...sequence!, race: sequence!.race.map((r) => ({ ...r, processModel: "in-process" as const })) };
    const { fixture, legs } = passFixture();
    install(fixture, legs, "interrupt-race-resumers", writerBody(inProcess, "interrupt-race-resumers", "r1"));
    expect(legOf(decide(fixture, legs), "interrupt-race-resumers").outcome).toBe("fail");
  });

  test.if(LIVE)("cross-model is rejected for a same-family pair or a declared family that disagrees with the observed identity", () => {
    const base = crossModelBody(crossModel!, "cross-model-live", "r1");
    const sameFamily = { ...base, accepted: { ...base.accepted, reviewer: { ...base.accepted.reviewer,
      declaredFamily: base.accepted.producer.declaredFamily, observedFamily: base.accepted.producer.observedFamily } } };
    const disagrees = { ...base, accepted: { ...base.accepted, producer: { ...base.accepted.producer, observedFamily: base.accepted.reviewer.observedFamily } } };
    for (const mutated of [sameFamily, disagrees]) {
      expect(crossModelLiveViolations(mutated).length).toBeGreaterThan(0);
      const { fixture, legs } = passFixture();
      install(fixture, legs, "cross-model-live", mutated);
      expect(legOf(decide(fixture, legs), "cross-model-live").outcome).toBe("fail");
    }
    const notRefused = { ...crossModelBody(crossModel!, "same-family-rejected-live", "r1") };
    const dispatched = { ...notRefused, sameFamily: { ...notRefused.sameFamily, refused: false, dispatches: 2 } };
    const { fixture, legs } = passFixture();
    install(fixture, legs, "same-family-rejected-live", dispatched);
    expect(legOf(decide(fixture, legs), "same-family-rejected-live").outcome).toBe("fail");
  });

  test("today's runner: the receiver passes, the confinement legs are withheld, the gate is unsupported (exit 3)", () => {
    const today = evaluatorFixture(unsupportedExemplar);
    install(today, today.legs, "narrowed-grant-receiver", goodReceiver("r1"));
    const result = decide(today, today.legs);
    expect(result.outcome).toBe("unsupported");
    expect(legOf(result, "narrowed-grant-receiver").outcome).toBe("pass");
    for (const name of W6X_REAL_LEGS.filter((n) => n !== "narrowed-grant-receiver")) expect(legOf(result, name).outcome).toBe("unsupported");
  });

  test("an inconsistent GATE-2 summary (consent present in the trusted snapshot, missing in the summary) fails every real pass", () => {
    const today = evaluatorFixture(unsupportedExemplar);
    install(today, today.legs, "narrowed-grant-receiver", goodReceiver("r1"));
    const snapshot = structuredClone(today.snapshot) as unknown as { detection: Array<{ id: string; present: boolean }> };
    snapshot.detection.find((d) => d.id === "operator.live-spend-consent")!.present = true;
    const result = evaluateGate3(today.legs, today.summary, { ...today.trusted, snapshot: snapshot as unknown as ProvisioningSnapshot }).result;
    expect(result.outcome).toBe("fail");
    expect(legOf(result, "narrowed-grant-receiver").outcome).toBe("fail");
  });

  test("a receiver body that is not the production mechanism at this revision is rejected", () => {
    const today = evaluatorFixture(unsupportedExemplar);
    for (const body of [{ ...goodReceiver("r1"), source: "rehearsal" }, { ...goodReceiver("r0") }, { ...goodReceiver("r1"),
      checks: goodReceiver("r1").checks.map((c) => (c.id === "no-evidence" ? { ...c, outcome: "admitted" as const, dispatches: 1 } : c)) }]) {
      install(today, today.legs, "narrowed-grant-receiver", body);
      expect(legOf(decide(today, today.legs), "narrowed-grant-receiver").outcome).toBe("fail");
    }
  });
});

// The rehearsal artifacts stay under the rehearsal directory, never as a leg's evidence path.
test.if(LIVE)("rehearsal bodies are written under suites/gate-3/<revision>/rehearsal/ only", () => {
  const dir = path.join(WORK_ROOT, "suites", "gate-3", REVISION);
  expect(existsSync(path.join(dir, "rehearsal", "commit-service-rehearsal.json"))).toBe(true);
  expect(existsSync(path.join(dir, "commit-service-rehearsal.json"))).toBe(false);
  expect(JSON.parse(readFileSync(path.join(dir, "rehearsal", "cross-model-rehearsal.json"), "utf8")).source).toBe("rehearsal");
});
