// Offline structural self-tests for the acceptance runner (spec section 16; plan
// task T11).
//
// This is a discoverable `bun:test` file INSIDE `tests/acceptance/`. Its purpose is
// twofold:
//   1. it proves the runner's structural invariants offline (the five gate modules
//      form a valid registry — exactly one per id G-A..G-E — the Phase-1 registry
//      holds exactly GATE-2 and GATE-3 and is reachable only over a composition the
//      trusted wiring minted, and the aggregate / outcome helpers behave), with NO
//      harness and NO model call (the checks that build a genuine composition need
//      only the work root, which every gate and CI run sets); and
//   2. it is the concrete demonstration that the paid acceptance suite stays OUT of
//      a bare `bun test`: `bunfig.toml`'s `pathIgnorePatterns` excludes
//      `tests/acceptance/**`, so a bare `bun test` never discovers this file (or any
//      gate), while the dedicated runner reaches the gates by EXPLICIT import. The
//      five gates themselves are driven only by `tests/acceptance/run.ts`, never by
//      `bun test` discovery.

import { describe, expect, mock, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as path from "node:path";
import {
  GateRegistryError, PHASE1_REGISTRY, isPhase1AcceptanceId, oneLineReason, parseOnly, phase1GateRunners, report, validatePhase1Registry,
  validateRegistry, type AcceptanceRun,
} from "./run.ts";
import {
  aggregate, confinedWorkerUnsupported, CONFINED_WORKER_UNSUPPORTED, gateResult, pass, fail, unsupported, GATE_IDS, PHASE1_ACCEPTANCE_IDS,
  type GateModule,
} from "./lib/types.ts";
import {
  HARNESS_WORKER_DENIALS, NOT_YET_LIVE, OS_CONTROL_RELEASE_RETRY_MS, harnessWorkerDenialsLive, PENDING_INSTRUMENT_SEAMS, PHASE1_RACE_CHILD_ENTRY, releaseOsControlWorker, PHASE1_RACE_REVISION_ENV, createPhase1Composition, instrumentSetProblem,
  isTrustedComposition, opencodeFreeModelReachable, operatorHarnessProvisioning, productionInstrumentSources, type Phase1Composition,
  CHECKOUT_SOURCES, DERIVED_NOT_YET_LIVE, HARNESS_TURN_ASK_CAPABILITY, HARNESS_TURN_ROUTE_CONDITIONS_CAPABILITY, HARNESS_TURN_RUNNER_ASK_CAPABILITY,
  STATIC_NOT_YET_LIVE, TURN_SOURCE_FACTS, denialAuditReport, harnessTurnAskLive, harnessTurnOptionOf, harnessTurnRouteConditionsLive, notYetLiveOf,
  pinnedTurnSettings, pinnedTurnSettingsOf, turnSourceFactsOf, type TurnSourceFacts,
  WORKER_PLUGIN_ID, committedTargetDigests, productionHookIdentity, workerPluginRoot,
  GATE2_NOT_THIS_INVOCATION, HARNESS_TURN_OPERATOR_CONDITION_CAPABILITY, PHASE1_RACE_GATE2_DIGEST_ENV, gate2SummaryHandoffDigest, handedGate2Summary,
  phase1RaceChildEnvironment,
  HARNESS_TURN_PROCESS_RECORDS_CAPABILITY, SHOWN_ONLY_ON_A_PROVISIONED_RUNNER, harnessTurnVerifierProblem,
} from "./lib/phase1-wiring.ts";
import { TURN_READBACK_SCOPE } from "../../packages/workflow/src/boundary/windows/turn-observer.ts";
import { createHarnessTurnVerifier, isObserverBoundHarnessTurnVerifier } from "../../packages/workflow/src/boundary/windows/turn-verifier.ts";
import { TURN_EXCHANGES_SHOWN_ONLY_ON_A_PROVISIONED_RUNNER } from "../../packages/workflow/src/boundary/route-exercise.ts";
import { PRODUCTION_INSTRUMENT_SOURCES, createProductionInstruments } from "./dimensions/production-instruments.ts";
import {
  AdmissionOwner, HARNESS_TURN_MAXIMUM_ATTEMPTS, HostIntegrationRegistry, SEAM_OWNERS, brokerObserverBelongsTo, createHarnessTurnPolicy,
  createProbeSessionFactory, isInstrumentSourceUnavailable,
  listDriverRoutes, probeBrokerRefusals, probeOperationDispatcher, probeOperationObserver, probeUsageLedger, probeWorkerBrokers, type ProbeAttempt,
} from "@afw/workflow";
import { OsBoundaryLauncher } from "../../packages/workflow/src/boundary/os-launcher.ts";
import { osExecutorProbe } from "../../packages/workflow/src/boundary/windows/index.ts";
import { ConfinedRecordingDriver, OFFLINE_ROUTE, confinedLauncher, silentBrokerEndpoint } from "../../packages/workflow/test/_confined-doubles.ts";
import { HARNESS_TURN_ROUTE_CONDITIONS, launchChallengeOf, type ProbeSubject } from "@afw/schemas";
import { resolvedRepoRoot, resolvedWorkRoot } from "./lib/env.ts";
import { readGitSourceState, sourceProblem } from "../gate/lib/run-gate-phase1.ts";
import gA from "./gates/g-a-install.ts";
import gB from "./gates/g-b-cross-driver.ts";
import gC from "./gates/g-c-worktree.ts";
import gD from "./gates/g-d-authority.ts";
import gE from "./gates/g-e-replay.ts";

const MODULES: GateModule[] = [gA, gB, gC, gD, gE];

// The budget of a test that spawns a fresh interpreter on a gate entry (each loads the whole Phase-1 module graph
// before refusing). Measured on the designated Windows runner: 1.6 s to 2.2 s alone, 2.4 s to 3.2 s beside sixteen busy
// processes, and once 5.0 s as the fourth suite of a sequential run (over bun's 5 s default). At least three times
// the slowest.
const SPAWN_TEST_MS = 30_000;
// The budget of the hook-identity test (it reads committed generated files from git, a few times): about 1 s alone on the
// designated Windows runner; at least three times the slowest.
const HOOK_IDENTITY_TEST_MS = 15_000;
// The budget of the hook-refusal test (the boundary's observer on scratch files, through the identity gate and into one
// attempt's preparation): about 0.01 s alone on the designated Windows runner; at least ten times the slowest and never
// below 30 s.
const HOOK_REFUSAL_TEST_MS = 30_000;
// The budget of the race-child digest test (two race child processes, each composing its own production wiring before it
// refuses the handed summary): about 1.5 s alone on the designated Windows runner; at least ten times the slowest plain run
// and never below 30 s.
const RACE_CHILD_TEST_MS = 30_000;
/** The final path of a file (links resolved), as the kernel names a mapped image. */
const realpathNative = (file: string): string => (require("node:fs") as typeof import("node:fs")).realpathSync.native(file);

describe("the acceptance runner's gate registry is structurally sound", () => {
  test("the five gate modules form exactly one module per id G-A..G-E", () => {
    expect(() => validateRegistry(MODULES)).not.toThrow();
    expect(MODULES.map((m) => m.id).sort()).toEqual([...GATE_IDS]);
  });

  test("a missing gate id fails closed", () => {
    expect(() => validateRegistry(MODULES.slice(0, 4))).toThrow(GateRegistryError);
  });

  test("a duplicate gate id fails closed", () => {
    expect(() => validateRegistry([...MODULES, gA])).toThrow(GateRegistryError);
  });

  test("--only parses the scoped id (G-A and GA forms)", () => {
    expect(parseOnly(["--only", "G-A"])).toBe("G-A");
    expect(parseOnly(["--only=GB"])).toBe("G-B");
    expect(parseOnly([])).toBeUndefined();
    expect(() => parseOnly(["--only", "G-Z"])).toThrow(GateRegistryError);
  });
});

describe("the outcome aggregate is fail > unsupported > pass", () => {
  test("aggregate picks the worst outcome", () => {
    expect(aggregate([pass("a", "ok"), pass("b", "ok")])).toBe("pass");
    expect(aggregate([pass("a", "ok"), unsupported("b", "missing", "no harness")])).toBe("unsupported");
    expect(aggregate([unsupported("a", "missing", "no harness"), fail("b", "broke")])).toBe("fail");
  });

  test("gateResult carries a reason only when not passing", () => {
    expect(gateResult("G-A", "t", [pass("a", "ok")]).reason).toBeUndefined();
    expect(gateResult("G-A", "t", [unsupported("a", "x", "y")]).reason).toContain("unsupported");
    expect(gateResult("G-A", "t", [fail("a", "x")]).reason).toContain("failed");
  });
});

describe("every confined-worker leg is an honest unsupported-unimplemented (no provisioned-pass path)", () => {
  test("the confinement reason is the exact unimplemented-in-Phase-0 string", () => {
    expect(CONFINED_WORKER_UNSUPPORTED).toBe(
      "real OS confinement is not implemented in Phase 0 (interface defined; the Windows " +
        "Job Object + restricted-account launcher that owns process creation, and its " +
        "provisioning, are deferred)",
    );
  });
  test("confinedWorkerUnsupported builds an `unsupported` leg carrying that exact reason", () => {
    const leg = confinedWorkerUnsupported("real-lane", "the confined real-worker lane would prove X");
    expect(leg.outcome).toBe("unsupported");
    expect(leg.reason).toBe(CONFINED_WORKER_UNSUPPORTED);
    expect(leg.detail).toContain("would prove");
  });
  test("a gate whose only non-pass legs are confined-worker legs aggregates to `unsupported`, never `pass` or `fail`", () => {
    const g = gateResult("G-C", "t", [pass("policy", "ok"), confinedWorkerUnsupported("live-os", "deferred")]);
    expect(g.outcome).toBe("unsupported");
    expect(g.reason).toContain("unsupported");
  });
});

// A failed OFFLINE denial-policy check must NEVER be concealed behind an `unsupported`
// (confined-worker deferral) or `pass` summary (review acceptance-r3 #6): the runner
// propagates it to exit 1. This test runs only where the work root is set (the gate /
// acceptance verify always sets `AFW_WORK_ROOT`), since `report` prints the resolved
// work root. It goes RED without the run.ts exit propagation (a concealed policy failure
// would exit 3/0 instead of 1).
describe("a failed offline denial-policy check drives exit 1 (never concealed)", () => {
  const hasWorkRoot = Boolean(process.env.AFW_WORK_ROOT);
  const summary = (boundaryPolicyVerified: boolean): AcceptanceRun["probeSummary"] => ({
    boundaryPolicyVerified,
    boundaryReason: "real OS confinement is unimplemented in Phase 0",
    claude: "present (test)",
    opencode: "present (test)",
  });
  // All five gates pass, but the probe's offline policy check FAILED → exit 1.
  const allPass: AcceptanceRun = {
    results: GATE_IDS.map((id) => gateResult(id, "t", [pass("leg", "ok")])),
    selected: [...GATE_IDS],
    probeSummary: summary(false),
  };
  // All five gates pass, the probe policy check held, and a confined-worker leg is the
  // only non-pass → honest exit 3, NOT masked into exit 1 by the policy path.
  const passWithUnsupported: AcceptanceRun = {
    results: GATE_IDS.map((id) => gateResult(id, "t", [pass("leg", "ok"), confinedWorkerUnsupported("live-os", "deferred")])),
    selected: [...GATE_IDS],
    probeSummary: summary(true),
  };

  test.if(hasWorkRoot)("a failed offline policy check forces exit 1 even when every gate passes", () => {
    expect(report(allPass)).toBe(1);
  });
  test.if(hasWorkRoot)("a held offline policy check with only confined-worker unsupported legs stays exit 3", () => {
    expect(report(passWithUnsupported)).toBe(3);
  });
});

// ---- The Phase-1 registry (plan phase-1-wave-6-7 section 8) ----------------------------
//
// `--only GATE-2` / `--only GATE-3` reach their assemblers ONLY through the trusted
// Phase-1 registry of `run.ts`, over a composition minted by `lib/phase1-wiring.ts`.
// These checks need no harness, no provisioning and no model: they prove the registry's
// shape, that a forged composition is refused by every entry point, and (where the work
// root is set, as in every gate and CI run) that a genuine composition is accepted, keeps
// GATE-3 out of the project repository and fails closed on the seams no unit exposes yet.

describe("the Phase-1 registry is structurally sound", () => {
  test("it holds exactly one module per Phase-1 id, each carrying its own id", () => {
    expect(() => validatePhase1Registry(PHASE1_REGISTRY as unknown as Record<string, { readonly id: string }>)).not.toThrow();
    expect(Object.keys(PHASE1_REGISTRY).sort()).toEqual([...PHASE1_ACCEPTANCE_IDS]);
    for (const id of PHASE1_ACCEPTANCE_IDS) expect(PHASE1_REGISTRY[id].id).toBe(id);
    expect(Object.isFrozen(PHASE1_REGISTRY)).toBe(true);
  });

  test("a missing, extra, mis-identified or doubly registered Phase-1 module fails closed", () => {
    const g2 = PHASE1_REGISTRY["GATE-2"];
    const g3 = PHASE1_REGISTRY["GATE-3"];
    expect(() => validatePhase1Registry({ "GATE-2": g2 })).toThrow(GateRegistryError);
    expect(() => validatePhase1Registry({ "GATE-2": g2, "GATE-3": g3, "GATE-1": { id: "GATE-1" } })).toThrow(GateRegistryError);
    expect(() => validatePhase1Registry({ "GATE-2": g2, "GATE-3": { id: "GATE-2" } })).toThrow(GateRegistryError);
    expect(() => validatePhase1Registry({ "GATE-2": g2, "GATE-3": g2 })).toThrow(GateRegistryError);
  });

  test("--only parses the Phase-1 ids; GATE-1 and unknown ids are usage errors", () => {
    expect(parseOnly(["--only", "GATE-2"])).toBe("GATE-2");
    expect(parseOnly(["--only=gate-3"])).toBe("GATE-3");
    expect(isPhase1AcceptanceId(parseOnly(["--only", "GATE-2"]))).toBe(true);
    expect(isPhase1AcceptanceId(parseOnly(["--only", "G-A"]))).toBe(false);
    expect(() => parseOnly(["--only", "GATE-1"])).toThrow(GateRegistryError);
    expect(() => parseOnly(["--only", "GATE-4"])).toThrow(GateRegistryError);
  });

  test("each gate module exposes nothing but the module the registry holds", async () => {
    const g2 = await import("./gates/gate-2-probes.ts");
    const g3 = await import("./gates/gate-3-cross-harness.ts");
    expect(Object.keys(g2)).toEqual(["default"]);
    expect(Object.keys(g3)).toEqual(["default"]);
    expect(g2.default).toBe(PHASE1_REGISTRY["GATE-2"]);
    expect(g3.default).toBe(PHASE1_REGISTRY["GATE-3"]);
    expect(Object.isFrozen(g2.default) && Object.isFrozen(g3.default)).toBe(true);
  });
});

describe("a Phase-1 assembler is reachable only through a composition the trusted wiring minted", () => {
  // A structurally complete look-alike: every field a caller could hand in, none of it minted.
  const forged = {
    revision: "0".repeat(40), repoRoot: ".", workRoot: ".", trusted: {}, context: {}, gate2Options: {}, gate3Seams: {},
    inventoryConformance: async () => ({}), inventoryInputs: async () => ({}), bindGate2Summary: () => undefined,
  } as unknown as Phase1Composition;

  test("the wiring does not recognise a look-alike composition", () => {
    expect(isTrustedComposition(forged)).toBe(false);
    expect(isTrustedComposition({ ...forged })).toBe(false);
    expect(isTrustedComposition(undefined)).toBe(false);
  });

  test("every module entry point refuses it", async () => {
    expect(() => PHASE1_REGISTRY["GATE-2"].providers(forged)).toThrow(/trusted Phase-1 wiring/);
    expect(() => PHASE1_REGISTRY["GATE-3"].providers(forged)).toThrow(/trusted Phase-1 wiring/);
    await expect(PHASE1_REGISTRY["GATE-2"].run(forged)).rejects.toThrow(/trusted Phase-1 wiring/);
    await expect(PHASE1_REGISTRY["GATE-2"].summary(forged)).rejects.toThrow(/trusted Phase-1 wiring/);
    await expect(PHASE1_REGISTRY["GATE-3"].run(forged, {} as never)).rejects.toThrow(/trusted Phase-1 wiring/);
  });

  test("the gate runners built over it refuse to run either gate", async () => {
    const runners = phase1GateRunners(forged);
    await expect(runners.runGate2()).rejects.toThrow(/trusted Phase-1 wiring/);
    await expect(runners.runGate3({} as never)).rejects.toThrow(/trusted Phase-1 wiring/);
  });

  test("a caller-supplied revision is refused: the composition binds the clean HEAD itself (no stale or foreign mint)", () => {
    // The reviewers' laundering attempt: minting a branded composition for the parent revision.
    expect(() => createPhase1Composition({ repoRoot: ".", workRoot: ".", revision: "f".repeat(40) } as never)).toThrow(/caller-supplied revision/);
  });
});

describe("the production instrument set and detectors (no work root needed)", () => {
  const instrumentKeys = [
    "structuredOutput", "model", "effortLevels", "usageAccounting", "hardCallCap", "hostTurnFeed", "cancellation", "sessionResume",
    "recoveryMapping", "mcpInjectionScope", "enforcement", "interaction", "hostChat", "routeBinding", "tools",
  ];

  test("the composed set is the COMPLETE production set over the trusted sources, never an empty one", () => {
    const sources = productionInstrumentSources({} as never);
    // The delivered seams are the owners' production functions, passed through unchanged; the
    // host registry is frozen; nothing is pending any more.
    expect(Object.keys(sources).sort()).toEqual(["brokerRefusals", "dispatcher", "hostIntegrations", "osExecutor", "processObserver", "usageLedger",
      "workerBrokers"]);
    expect(sources.dispatcher).toBe(probeOperationDispatcher);
    expect(sources.processObserver).toBe(probeOperationObserver);
    expect(sources.workerBrokers).toBe(probeWorkerBrokers);
    expect(sources.usageLedger).toBe(probeUsageLedger);
    expect(sources.brokerRefusals).toBe(probeBrokerRefusals);
    expect(typeof sources.osExecutor?.trials).toBe("function");
    expect(Object.isFrozen(sources)).toBe(true);
    expect(sources.hostIntegrations).toBeInstanceOf(HostIntegrationRegistry);
    expect(() => sources.hostIntegrations!.register({ kind: "chat", host: "selftest" } as never)).toThrow(/frozen/);
    expect([...PENDING_INSTRUMENT_SEAMS]).toEqual([]);
    // The refusal ledger's owner is the supervisor (the orchestrator's single-ledger decision:
    // the contract's WorkerBroker ledger read through BrokerRefusalObserver, per attempt).
    expect(SEAM_OWNERS.brokerRefusals.owner).toBe("W6-WIRE-C");
    for (const seam of PENDING_INSTRUMENT_SEAMS) expect(Object.hasOwn(sources, seam)).toBe(false);
    // Every seam is either supplied or pending — none is silently dropped.
    expect([...Object.keys(sources), ...PENDING_INSTRUMENT_SEAMS].sort()).toEqual(Object.keys(SEAM_OWNERS).sort());
    const set = createProductionInstruments(sources);
    expect(Object.keys(set).sort()).toEqual([...instrumentKeys].sort());
    expect(Object.keys(PRODUCTION_INSTRUMENT_SOURCES).sort()).toEqual([...instrumentKeys].sort());
    expect(instrumentSetProblem(set)).toBeUndefined();
    expect(instrumentSetProblem({})).toMatch(/incomplete/);
    const { model: _model, ...withoutModel } = set as Record<string, unknown>;
    expect(instrumentSetProblem(withoutModel)).toMatch(/missing: model/);
  });

  test("for an attempt no probe session factory opened every seam fails closed; a paid control without consent names the prerequisite", async () => {
    const set = createProductionInstruments(productionInstrumentSources({} as never)) as unknown as Record<string, (session: unknown, plan: unknown) => Promise<unknown>>;
    // A paid route from the trusted route table (so the consent rule applies).
    const driverId = "claude-cli";
    const route = listDriverRoutes(driverId).find((entry) => entry.requires.paid)!.route;
    // `attempt` is a look-alike the factory never opened: the attempt-keyed seams return nothing for it.
    const sessionOf = (liveSpend: boolean) => ({ liveSpend, driverId, route, attempt: {}, workers: [{}, {}],
      subject: { driver: driverId, mode: route, model: "selftest-model" } });
    const rejection = async (promise: Promise<unknown>) => promise.then(() => undefined, (error: unknown) => error);
    const ATTEMPT_KEYED = ["dispatcher", "processObserver", "workerBrokers", "usageLedger", "brokerRefusals"];
    const seamed = instrumentKeys.filter((key) =>
      PRODUCTION_INSTRUMENT_SOURCES[key as keyof typeof PRODUCTION_INSTRUMENT_SOURCES].seams.some((seam) => ATTEMPT_KEYED.includes(seam)));
    expect(seamed.sort()).toEqual(["cancellation", "effortLevels", "hardCallCap", "mcpInjectionScope", "model", "recoveryMapping",
      "sessionResume", "structuredOutput", "tools", "usageAccounting"]);
    for (const key of [...seamed, "enforcement"]) {
      const row = PRODUCTION_INSTRUMENT_SOURCES[key as keyof typeof PRODUCTION_INSTRUMENT_SOURCES];
      if (row.paid) {
        const withoutConsent = await rejection(set[key]!(sessionOf(false), {}));
        expect({ key, isSourceAbsence: isInstrumentSourceUnavailable(withoutConsent) }).toEqual({ key, isSourceAbsence: true });
        expect((withoutConsent as { absence: unknown }).absence).toMatchObject({ kind: "prerequisite", prerequisites: ["operator.live-spend-consent"] });
      }
      const withConsent = await rejection(set[key]!(sessionOf(true), {}));
      if (key === "enforcement") {
        // The OS executor probe refuses an attempt that is not live: an instrument failure, never a fact.
        expect({ key, isSourceAbsence: isInstrumentSourceUnavailable(withConsent) }).toEqual({ key, isSourceAbsence: false });
        expect(String((withConsent as Error)?.message)).toMatch(/live probe attempt/);
        continue;
      }
      // The attempt-keyed seam answers nothing for a foreign attempt: the missing implementation
      // naming W6-WIRE-C's seam (never a pass, never "unobserved").
      expect({ key, isSourceAbsence: isInstrumentSourceUnavailable(withConsent) }).toEqual({ key, isSourceAbsence: true });
      const absence = (withConsent as { absence: { kind: string; owner: string } }).absence;
      expect({ key, kind: absence.kind, owner: absence.owner }).toEqual({ key, kind: "implementation", owner: "W6-WIRE-C" });
    }
  });

  test("operator harness provisioning is detected from the declared harnesses' own items", () => {
    const report = (present: boolean) => ({ checks: (["installed", "version-pinned", "model-pinned", "auth"] as const)
      .map((item) => ({ id: `harness.claude.${item}`, present })) }) as never;
    expect(operatorHarnessProvisioning({ items: [], harnesses: [] }, report(true))).toBe(false);
    expect(operatorHarnessProvisioning({ items: [], harnesses: ["claude"] } as never, report(true))).toBe(true);
    expect(operatorHarnessProvisioning({ items: [], harnesses: ["claude"] } as never, report(false))).toBe(false);
    expect(operatorHarnessProvisioning({ items: [], harnesses: ["claude", "codex"] } as never, report(true))).toBe(false);
  });

  // The OS control workers' release goes through the launcher's AWAITABLE, typed release
  // (round 23): only `released` (or `started` with the issued fence witness) returns a lease;
  // `pending` is retried within the budget and stays held after it; `unknown` is never released.
  test("an OS control worker's lease returns only on a released (or fenced) result; pending and unknown stay held", async () => {
    const party = { runId: "os-control-selftest", confinement: { spawn: { assignment: {}, checkout: "x", grantCanonical: "{}" } } } as never;
    const scripted = (...states: object[]) => {
      let calls = 0;
      return { launcher: { releaseUnopened: async () => states[Math.min(calls++, states.length - 1)] } as never, calls: () => calls };
    };
    expect(await releaseOsControlWorker(scripted({ state: "released" }).launcher, party)).toEqual({ outcome: "released" });
    // Pending (the census lock busy) is retried; a later released result returns the lease.
    const retried = scripted({ state: "pending", reason: "registry-busy" }, { state: "released" });
    expect(await releaseOsControlWorker(retried.launcher, party, 10 * OS_CONTROL_RELEASE_RETRY_MS)).toEqual({ outcome: "released" });
    expect(retried.calls()).toBe(2);
    // Pending past the budget stays held, naming the launcher's reason.
    const stuck = scripted({ state: "pending", reason: "native-cleanup-pending" });
    const held = await releaseOsControlWorker(stuck.launcher, party, 2 * OS_CONTROL_RELEASE_RETRY_MS);
    expect(held).toMatchObject({ outcome: "held" });
    expect((held as { reason: string }).reason).toContain("native-cleanup-pending");
    expect(stuck.calls()).toBeGreaterThan(1);
    // Unknown is never released.
    expect(await releaseOsControlWorker(scripted({ state: "unknown" }).launcher, party)).toMatchObject({ outcome: "held" });
    // A launcher that throws is a held lease, never a release.
    const throwing = { releaseUnopened: async () => { throw new Error("Windows error 5"); } } as never;
    expect(await releaseOsControlWorker(throwing, party)).toMatchObject({ outcome: "held" });
  });

  // XC24-F7: one overall deadline covers the release, its retries and the fence wait; a null or
  // malformed result is held with a named reason instead of throwing; a started worker returns
  // its lease only on the contract's typed fence result reading `fenced`.
  const RELEASE_DEADLINE_TEST_MS = 15_000;
  test("a release or fence that never settles, a null or malformed result, and a pending fence all leave the lease held", async () => {
    const party = { runId: "os-control-selftest", confinement: { spawn: { assignment: {}, checkout: "x", grantCanonical: "{}" } } } as never;
    const budget = 4 * OS_CONTROL_RELEASE_RETRY_MS;
    const releasing = (result: unknown) => ({ releaseUnopened: async () => result }) as never;
    const reasonOf = (release: unknown) => (release as { reason?: string }).reason ?? "";
    // A null or malformed release result: held, named, never thrown.
    const nullResult = await releaseOsControlWorker(releasing(null), party, budget);
    expect(nullResult).toMatchObject({ outcome: "held" });
    expect(reasonOf(nullResult)).toContain("no recognisable release result (null)");
    expect(reasonOf(await releaseOsControlWorker(releasing({ status: "released" }), party, budget))).toContain("no recognisable release result");
    // A release that never settles: held at the deadline (never a hang).
    const started = Date.now();
    const hanging = await releaseOsControlWorker({ releaseUnopened: () => new Promise(() => undefined) } as never, party, budget);
    expect(hanging).toMatchObject({ outcome: "held" });
    expect(reasonOf(hanging)).toContain("did not settle within");
    expect(Date.now() - started).toBeLessThan(budget + 2_000);
    // A started worker: fenced only on the typed fence result reading `fenced`.
    const fenced = async () => ({ state: "fenced", witness: { bindingDigest: "sha-256:" + "0".repeat(64) } });
    expect(await releaseOsControlWorker(releasing({ state: "started" }), party, budget, fenced as never)).toEqual({ outcome: "fenced" });
    // A pending fence (the creator's release timed out) is retried, never fenced, and held at the deadline.
    let observations = 0;
    const pendingFence = async () => { observations++; return { state: "pending", reason: "creator-release-timeout" }; };
    const timedOut = await releaseOsControlWorker(releasing({ state: "started" }), party, budget, pendingFence as never);
    expect(timedOut).toMatchObject({ outcome: "held" });
    expect(reasonOf(timedOut)).toContain("creator-release-timeout");
    expect(observations).toBeGreaterThan(1);
    // A pending fence that later reads fenced returns the lease.
    let reads = 0;
    const laterFenced = async () => (++reads < 2 ? { state: "pending", reason: "creator-release-timeout" }
      : { state: "fenced", witness: { bindingDigest: "sha-256:" + "0".repeat(64) } });
    expect(await releaseOsControlWorker(releasing({ state: "started" }), party, budget, laterFenced as never)).toEqual({ outcome: "fenced" });
    // A fence that never settles, a null fence result and a fenced result without its witness: held.
    expect(reasonOf(await releaseOsControlWorker(releasing({ state: "started" }), party, budget, (() => new Promise(() => undefined)) as never)))
      .toContain("did not settle within");
    expect(reasonOf(await releaseOsControlWorker(releasing({ state: "started" }), party, budget, (async () => null) as never)))
      .toContain("no recognisable result");
    expect(reasonOf(await releaseOsControlWorker(releasing({ state: "started" }), party, budget, (async () => ({ state: "fenced" })) as never)))
      .toContain("no recognisable result");
    // The stock fence reader on a worker it never issued is pending (fence-unavailable): held.
    expect(reasonOf(await releaseOsControlWorker(releasing({ state: "started" }), party, budget))).toContain("fence-unavailable");
    // RC-9: its injected deadlines run out on purpose four times (about 1 s each): 3.76 s
    // measured on every run on both hosts, over bun's 5 s default; at least three times that.
  }, RELEASE_DEADLINE_TEST_MS);

  // XC24-F6: the runbook's two blocks are exactly the exported entries, entry for entry: the "not
  // yet live" block is the static entries, the "derived" block every entry the owners' sources
  // decide; NOT_YET_LIVE is the static entries plus each derived entry this checkout's sources do
  // not yet make live (Round D, second wave: correct before and after the owners' changes).
  test("the runbook's not-yet-live blocks are exactly the static and the derived entries, and NOT_YET_LIVE follows the sources", async () => {
    const { readFileSync } = await import("node:fs");
    const text = readFileSync(path.join(resolvedRepoRoot(), "docs", "phase-1-gate-runbook.md"), "utf8");
    const entriesOf = (marker: string) => {
      const block = new RegExp(`<!-- ${marker}:begin -->\\n([\\s\\S]*?)\\n\\s*<!-- ${marker}:end -->`).exec(text);
      expect({ marker, found: block !== null }).toEqual({ marker, found: true });
      return block![1]!.split(/\n\s*- /).map((entry) => entry.replace(/^\s*- /, "").replace(/\s+/g, " ").trim()).filter(Boolean);
    };
    const line = (entry: { capability: string; owner: string; liveWhen: string }) => `**${entry.capability}** (${entry.owner}): live when ${entry.liveWhen}.`;
    expect(entriesOf("not-yet-live")).toEqual(STATIC_NOT_YET_LIVE.map(line));
    expect(entriesOf("not-yet-live-derived")).toEqual(DERIVED_NOT_YET_LIVE.map(line));
    expect(NOT_YET_LIVE).toEqual(notYetLiveOf(TURN_SOURCE_FACTS));
    expect(NOT_YET_LIVE.map(line)).toEqual([...STATIC_NOT_YET_LIVE, ...DERIVED_NOT_YET_LIVE.filter((entry) => !entry.live(TURN_SOURCE_FACTS))].map(line));
    expect(NOT_YET_LIVE.length).toBeGreaterThan(0);
    // Review finding INT-03 (decision D17 item 13): until the fixes of both reviews have landed and been re-reviewed, the
    // list says the witnessed turn is not yet a condition an operator can meet on every route, and no runbook sentence
    // says it is.
    expect(NOT_YET_LIVE.map((entry) => entry.capability)).toContain(HARNESS_TURN_OPERATOR_CONDITION_CAPABILITY);
    expect(text.replace(/\s+/g, " ")).not.toMatch(/(?<!not yet )(?<!turn as )a condition an operator can meet/);
    // Review finding TR2-04 (decision D19 item 7): no sentence promises the stronger witness before a real harness has shown
    // it. This guard is a phrase check, honest about its reach: it refuses the unconditional wordings that made that promise
    // (a turn that simply "runs", a hook leg that "says" `none`, a write that "is stopped by the operating system", legs that
    // "would rest" on it, a hook "expected to stop" it) in the runbook and in every listed entry, and requires each sentence
    // that names what the sealed hook leg reads to carry its condition ("if"/"only if"). It cannot judge a prediction phrased
    // in other words.
    const corpus = [text, ...STATIC_NOT_YET_LIVE.map((entry) => entry.liveWhen), ...DERIVED_NOT_YET_LIVE.map((entry) => entry.liveWhen)]
      .map((part) => part.replace(/\s+/g, " "));
    const promises = [/\b(?:every |the )?asked turn runs\b/i, /\bturn runs with the hook leg\b/i, /\bhook leg says\b/i,
      /\bwrite (?:of a turn )?is stopped by the operating system\b/i, /\bwould rest on the operating-system denials\b/i, /\bexpected to stop that write\b/i];
    for (const promise of promises) expect({ promise: String(promise), found: corpus.some((part) => promise.test(part)) }).toEqual({ promise: String(promise), found: false });
    const readings = corpus.flatMap((part) => part.split(/(?<=[.;])\s+/)).filter((sentence) => /sealed hook leg reads/.test(sentence));
    expect(readings.length).toBeGreaterThan(0);
    for (const sentence of readings) expect({ sentence, conditional: /\b(?:if|only if)\b/i.test(sentence) }).toEqual({ sentence, conditional: true });
    for (const entry of [...NOT_YET_LIVE, ...STATIC_NOT_YET_LIVE, ...DERIVED_NOT_YET_LIVE]) expect(Object.isFrozen(entry)).toBe(true);
    // What became live is no longer listed.
    expect(NOT_YET_LIVE.some((entry) => /refusal ledger|process (tree|listing)/i.test(entry.capability))).toBe(false);
    // Decision D18: until the boundary's next round lands, the turn job's membership from the process records is listed, and
    // the runbook names the process subcategories and the command-line policy only as what the item will need — never as
    // detected or required today.
    expect(NOT_YET_LIVE.map((entry) => entry.capability)).toContain(HARNESS_TURN_PROCESS_RECORDS_CAPABILITY);
    // Review finding TR2-05: both current outcomes of a member that exits before it is opened are stated — retried as
    // incomplete with no denial naming it, disqualified at once as unattributed when a target denial names it.
    const d18 = STATIC_NOT_YET_LIVE.find((entry) => entry.capability === HARNESS_TURN_PROCESS_RECORDS_CAPABILITY)!.liveWhen;
    expect(d18).toContain("the attempt is incomplete and retried");
    expect(d18).toContain("the establishment is disqualified at once as unattributed");
    const paragraphs = text.split(/\n\s*\n/).map((paragraph) => paragraph.replace(/\s+/g, " "));
    const naming = paragraphs.filter((paragraph) => /Process Creation|Process Termination|command line into its process-creation record/.test(paragraph));
    expect(naming.length).toBe(1);
    expect(naming[0]).toContain("is NOT detected or required today");
  });

  // Decision D17 items 1 and 14 (review findings TR-B02 and TR-A01): the runbook states the boundary's own constants — what
  // the leak readback compares and what it leaves to the audited success records, and everything no offline run can show,
  // the boundary's three route-specific exchanges first — entry for entry, so neither can drift from the code.
  test("the runbook's readback scope and its list of what only a provisioned runner shows are the boundary's own constants", async () => {
    const { readFileSync } = await import("node:fs");
    const text = readFileSync(path.join(resolvedRepoRoot(), "docs", "phase-1-gate-runbook.md"), "utf8");
    const entriesOf = (marker: string) => {
      const block = new RegExp(`<!-- ${marker}:begin -->\\n([\\s\\S]*?)\\n\\s*<!-- ${marker}:end -->`).exec(text);
      expect({ marker, found: block !== null }).toEqual({ marker, found: true });
      return block![1]!.split(/\n\s*- /).map((entry) => entry.replace(/^\s*- /, "").replace(/\s+/g, " ").trim()).filter(Boolean);
    };
    expect(entriesOf("turn-readback-compared")).toEqual([...TURN_READBACK_SCOPE.compared]);
    expect(entriesOf("turn-readback-audit-only")).toEqual([...TURN_READBACK_SCOPE.auditOnly]);
    expect(text.replace(/\s+/g, " ")).toContain(TURN_READBACK_SCOPE.auditOnlyBasis);
    expect(entriesOf("provisioned-runner-only")).toEqual([...SHOWN_ONLY_ON_A_PROVISIONED_RUNNER]);
    expect(SHOWN_ONLY_ON_A_PROVISIONED_RUNNER.slice(0, TURN_EXCHANGES_SHOWN_ONLY_ON_A_PROVISIONED_RUNNER.length))
      .toEqual([...TURN_EXCHANGES_SHOWN_ONLY_ON_A_PROVISIONED_RUNNER]);
    expect(Object.isFrozen(SHOWN_ONLY_ON_A_PROVISIONED_RUNNER)).toBe(true);
  });

  // Decision D17 item 11 (the integrated review's flagged item 3): only the boundary's own observer-bound verifier binds a
  // record's hook delivery to what its observer was handed, so the composition refuses a launcher whose verifier is anything
  // else. The brand is the boundary's (`isObserverBoundHarnessTurnVerifier`); a function of the same signature — a pass-through,
  // or one that merely delegates to a minted verifier — is never one.
  test("the composition's verifier check accepts only the boundary's observer-bound verifier and refuses a pass-through", () => {
    const minted = createHarnessTurnVerifier({});
    const passThrough = (raw: unknown) => raw as never;
    const delegating = (raw: unknown, descriptor: never) => minted(raw, descriptor);
    expect(isObserverBoundHarnessTurnVerifier(minted)).toBe(true);
    expect(harnessTurnVerifierProblem(new OsBoundaryLauncher({ verifyHarnessTurnBootstrap: minted }))).toBeUndefined();
    for (const [label, verifier] of [["a pass-through", passThrough], ["a function delegating to a minted verifier", delegating]] as const) {
      expect({ label, branded: isObserverBoundHarnessTurnVerifier(verifier) }).toEqual({ label, branded: false });
      expect({ label, problem: harnessTurnVerifierProblem(new OsBoundaryLauncher({ verifyHarnessTurnBootstrap: verifier as never })) })
        .toEqual({ label, problem: "its harness-turn verifier is not the boundary's observer-bound verifier (a pass-through or foreign function)" });
    }
    expect(harnessTurnVerifierProblem(new OsBoundaryLauncher({}))).toBe("it carries no harness-turn verifier");
    expect(harnessTurnVerifierProblem(undefined)).toBe("it carries no harness-turn verifier");
  });

  // RC-1: harness-worker denials are live only when all four facts hold; any one missing keeps
  // the gap (the composition-derived check below enforces the list against the real facts).
  test("harness-worker denials are live only with the launcher's verifier, a harness-turn exercise, its accepted kind and the composed turn", () => {
    const all = { launcherHasHarnessTurnVerifier: true, routeExerciseKinds: ["protocol-handshake", "harness-turn"], harnessTurnKindAccepted: true,
      compositionWiresTurn: true };
    expect(harnessWorkerDenialsLive(all)).toBe(true);
    expect(harnessWorkerDenialsLive({ ...all, launcherHasHarnessTurnVerifier: false })).toBe(false);
    expect(harnessWorkerDenialsLive({ ...all, routeExerciseKinds: ["protocol-handshake", "diagnostic"] })).toBe(false);
    expect(harnessWorkerDenialsLive({ ...all, harnessTurnKindAccepted: false })).toBe(false);
    expect(harnessWorkerDenialsLive({ ...all, compositionWiresTurn: false })).toBe(false);
    // Round D built the path: the missing-implementation entry is in neither list.
    expect([...NOT_YET_LIVE, ...STATIC_NOT_YET_LIVE, ...DERIVED_NOT_YET_LIVE].map((entry) => entry.capability)).not.toContain(HARNESS_WORKER_DENIALS);
  });

  // Round D, second wave (decision D13): who asks for a turn, and whether the boundary answers only
  // an ask, are read from the OWNERS' sources. The same rules decide the list in every state —
  // today's stack (the contract only), after GATE-2's helper and the supervisor's forwarding, after
  // the boundary's runner honours the ask, and after its route conditions — with no edit to the list.
  test("the derived entries follow the owners' sources in every state: the ask, the runner's answer and the route conditions", () => {
    const LAUNCHER = "packages/workflow/src/boundary/os-launcher.ts";
    const HANDOFF = "packages/workflow/src/contracts/probe-handoff.ts";
    const SUPERVISOR = "packages/workflow/src/supervisor/probe-session.ts";
    const RUNNER = "packages/workflow/src/boundary/windows/bootstrap-runner.ts";
    const ENGINE = "tests/acceptance/gate2/session.ts";
    const contract = {
      [LAUNCHER]: "export interface ConfinedLaunchRequest {\n  readonly harnessTurn?: \"request\";\n}\nconst x = { harnessTurnRequested: true };",
      [HANDOFF]: "export interface ProbeAttemptRequest {\n  readonly harnessTurn?: \"request\";\n}",
    };
    const reader = (files: Readonly<Record<string, string>>) => ({
      read: (relative: string) => files[relative],
      // The reader honours the wiring's `recursive` argument exactly as the checkout's lister does.
      list: (directory: string, recursive: boolean) => Object.keys(files).filter((file) => file.startsWith(directory + "/"))
        .map((file) => file.slice(directory.length + 1)).filter((file) => recursive || !file.includes("/")),
    });
    const capabilities = (facts: TurnSourceFacts) => notYetLiveOf(facts).map((entry) => entry.capability);
    const states: readonly [string, Readonly<Record<string, string>>, readonly string[]][] = [
      ["nothing of round 29", {}, [HARNESS_TURN_ASK_CAPABILITY, HARNESS_TURN_RUNNER_ASK_CAPABILITY, HARNESS_TURN_ROUTE_CONDITIONS_CAPABILITY]],
      ["the round-29 contract only (the stack today)", contract,
        [HARNESS_TURN_ASK_CAPABILITY, HARNESS_TURN_RUNNER_ASK_CAPABILITY, HARNESS_TURN_ROUTE_CONDITIONS_CAPABILITY]],
      ["GATE-2's helper without the supervisor's forwarding", { ...contract,
        [ENGINE]: "export const HARNESS_TURN_WORKER = 0;\nexport function requestHarnessTurn() {}" },
        [HARNESS_TURN_ASK_CAPABILITY, HARNESS_TURN_RUNNER_ASK_CAPABILITY, HARNESS_TURN_ROUTE_CONDITIONS_CAPABILITY]],
      ["the supervisor's forwarding without GATE-2's helper", { ...contract, [SUPERVISOR]: "launch({ harnessTurn: request.harnessTurn })" },
        [HARNESS_TURN_ASK_CAPABILITY, HARNESS_TURN_RUNNER_ASK_CAPABILITY, HARNESS_TURN_ROUTE_CONDITIONS_CAPABILITY]],
      ["GATE-2's helper and the supervisor's forwarding", { ...contract,
        [ENGINE]: "export const HARNESS_TURN_WORKER = 0;\nexport function requestHarnessTurn() {}", [SUPERVISOR]: "launch({ harnessTurn: request.harnessTurn })" },
        [HARNESS_TURN_RUNNER_ASK_CAPABILITY, HARNESS_TURN_ROUTE_CONDITIONS_CAPABILITY]],
      ["the ask without the contract's field", {
        [ENGINE]: "export const HARNESS_TURN_WORKER = 0;\nexport function requestHarnessTurn() {}", [SUPERVISOR]: "launch({ harnessTurn: request.harnessTurn })" },
        [HARNESS_TURN_ASK_CAPABILITY, HARNESS_TURN_RUNNER_ASK_CAPABILITY, HARNESS_TURN_ROUTE_CONDITIONS_CAPABILITY]],
      ["the ask, and the runner honouring it", { ...contract,
        [ENGINE]: "export const HARNESS_TURN_WORKER = 0;\nexport function requestHarnessTurn() {}", [SUPERVISOR]: "launch({ harnessTurn: request.harnessTurn })",
        [RUNNER]: "if (this.#turn && turn && spawn.harnessTurnRequested === true) {}" },
        [HARNESS_TURN_ROUTE_CONDITIONS_CAPABILITY]],
      ["everything, the three route conditions included", { ...contract,
        [ENGINE]: "export const HARNESS_TURN_WORKER = 0;\nexport function requestHarnessTurn() {}", [SUPERVISOR]: "launch({ harnessTurn: request.harnessTurn })",
        [RUNNER]: "if (this.#turn && turn && spawn.harnessTurnRequested === true) {}",
        "packages/workflow/src/boundary/windows/turn-conditions.ts": HARNESS_TURN_ROUTE_CONDITIONS.map((c) => `"${c}"`).join(",") }, []],
      ["two of the three route conditions", { ...contract,
        [ENGINE]: "export const HARNESS_TURN_WORKER = 0;\nexport function requestHarnessTurn() {}", [SUPERVISOR]: "launch({ harnessTurn: request.harnessTurn })",
        [RUNNER]: "if (spawn.harnessTurnRequested === true) {}",
        "packages/workflow/src/boundary/windows/turn-conditions.ts": "\"harness-sandbox-precedes-os\", \"tool-execution-not-local\"" },
        [HARNESS_TURN_ROUTE_CONDITIONS_CAPABILITY]],
    ];
    for (const [state, files, listed] of states) {
      const facts = turnSourceFactsOf(reader(files));
      expect({ state, listed: capabilities(facts) }).toEqual({ state, listed: [...STATIC_NOT_YET_LIVE.map((entry) => entry.capability), ...listed] });
    }
    // A selftest module of the engine never counts as the engine's helper.
    expect(harnessTurnAskLive(turnSourceFactsOf(reader({ ...contract, [SUPERVISOR]: "harnessTurn",
      "tests/acceptance/gate2/selftest/rehearsal.ts": "export const HARNESS_TURN_WORKER = 0;\nexport function requestHarnessTurn() {}" })))).toBe(false);
    expect(harnessTurnRouteConditionsLive({ ...turnSourceFactsOf(reader({})), routeConditionsReported: [...HARNESS_TURN_ROUTE_CONDITIONS] })).toBe(true);
  });

  // Round D: the composition's turn policy is the contract's reference constructor over an
  // INJECTED declaration and an INJECTED detection of this run (round 29: the constructor takes the
  // detection itself; no test sets consent in the environment).
  test("the run's turn policy: no audit names os.denial-audit; consent needs the declaration, this run's detection and a cap; the cap counts every paid start", () => {
    const consent = "operator.live-spend-consent";
    const paid = { route: "app-server", executable: "codex" } as never;
    const other = { route: "stream-json", executable: "claude" } as never;
    const free = { route: "opencode-free-model", executable: "opencode" } as never;
    const unregistered = { route: "afw-test-only:stdio", executable: "afw-turn-stand-in" } as never;
    const declared = (cap?: number) => ({ items: [consent], harnesses: [], ...(cap === undefined ? {} : { harnessTurnCap: cap }) }) as never;
    const detected = { liveSpend: true, denialAudit: true };
    // Audit absent: the audit item, for the paid and the free route alike (no turn is started).
    for (const route of [paid, free]) {
      expect(createHarnessTurnPolicy(declared(4), { ...detected, denialAudit: false }).begin(route))
        .toMatchObject({ permitted: false, prerequisite: "os.denial-audit" });
    }
    // Consent declared and detected, but no cap: withheld on the consent item (consent alone permits no turn).
    expect(createHarnessTurnPolicy(declared(), detected).begin(paid))
      .toMatchObject({ permitted: false, prerequisite: consent, reason: expect.stringContaining("no harness-turn cap declared") });
    // Declared-only consent (this run did not detect it) permits nothing paid; a detected consent the operator did not declare neither.
    const declaredOnly = createHarnessTurnPolicy(declared(4), { ...detected, liveSpend: false });
    for (const route of [paid, other]) expect(declaredOnly.begin(route)).toMatchObject({ permitted: false, prerequisite: consent });
    expect(declaredOnly.paidTurnsStarted).toBe(0);
    expect(createHarnessTurnPolicy({ items: [], harnesses: [], harnessTurnCap: 4 } as never, detected).begin(paid))
      .toMatchObject({ permitted: false, prerequisite: consent });
    // The cap is reached mid-run: a paid start and its retry (the runner asks the policy again for every attempt, and a
    // retry counts like a first turn) use a cap of two, so the next route's turn is refused, and so is the first route's
    // third attempt; the free route needs neither consent nor cap, before and after, and never counts against the cap;
    // a route with no registered turn is refused without counting at all.
    const policy = createHarnessTurnPolicy(declared(2), detected);
    expect(policy.begin(free)).toEqual({ permitted: true });
    expect(policy.begin(paid)).toEqual({ permitted: true });
    expect(policy.begin(paid)).toEqual({ permitted: true });
    expect(policy.begin(free)).toEqual({ permitted: true });
    expect(policy.begin(unregistered)).toMatchObject({ permitted: false, prerequisite: "probe.harness-turn" });
    expect(policy.begin(other)).toMatchObject({ permitted: false, prerequisite: consent, reason: expect.stringContaining("cap reached") });
    expect(policy.begin(paid)).toMatchObject({ permitted: false, prerequisite: consent, reason: expect.stringContaining("cap reached") });
    expect(policy.begin(free)).toEqual({ permitted: true });
    expect({ paid: policy.paidTurnsStarted, all: policy.turnsStarted }).toEqual({ paid: 2, all: 5 });
    // The free route under no consent at all: permitted (audit present), and it never needs a cap.
    expect(createHarnessTurnPolicy({ items: [], harnesses: [] } as never, { liveSpend: false, denialAudit: true }).begin(free)).toEqual({ permitted: true });
  });

  test("the pinned turn settings come from the committed pins: the shipped template, the contract's pinned attempt limit, a plain effort, each route's pinned model", async () => {
    const { readFileSync } = await import("node:fs");
    const committed = JSON.parse(readFileSync(path.join(resolvedRepoRoot(), "scripts", "pins.json"), "utf8"));
    const turn = pinnedTurnSettingsOf(committed);
    expect(turn).toEqual({ promptTemplate: committed.harnessTurn.promptTemplate, promptTemplateDigest: committed.harnessTurn.promptTemplateDigest,
      effort: committed.harnessTurn.effort, maximumAttempts: HARNESS_TURN_MAXIMUM_ATTEMPTS });
    expect(Object.isFrozen(turn)).toBe(true);
    const bend = (change: (slot: Record<string, unknown>) => void) => {
      const pins = structuredClone(committed);
      change(pins.harnessTurn);
      return () => pinnedTurnSettingsOf(pins);
    };
    expect(() => pinnedTurnSettingsOf({ ...committed, harnessTurn: undefined })).toThrow(/no harnessTurn settings/);
    expect(bend((slot) => { slot.promptTemplate = "afw-harness-turn/0"; })).toThrow(/shipped template/);
    expect(bend((slot) => { slot.promptTemplateDigest = "sha-256:" + "0".repeat(64); })).toThrow(/shipped template/);
    expect(bend((slot) => { slot.maximumAttempts = HARNESS_TURN_MAXIMUM_ATTEMPTS - 1; })).toThrow(/attempt limit/);
    expect(bend((slot) => { slot.effort = "low; rm"; })).toThrow(/plain setting/);
    // Every shipped launch resolves to exactly its pin-key harness's model; an unpinned model, an unknown launch or executable is undefined.
    const { HARNESS_IDS } = await import("@afw/schemas");
    const { productionRouteLaunches } = await import("@afw/workflow");
    const pinned = { harnesses: {}, models: Object.fromEntries(HARNESS_IDS.map((h) => [h, `${h}-pinned-model`])) } as never;
    const settings = pinnedTurnSettings(pinned, turn);
    for (const launch of productionRouteLaunches()) {
      expect({ launch: launch.launch, settings: settings({ route: launch.launch, executable: launch.executable }) })
        .toEqual({ launch: launch.launch, settings: { model: `${launch.harness}-pinned-model`, effort: turn.effort } });
    }
    expect(settings({ route: "claude-agent-acp", executable: path.join("bin", "claude-agent-acp.exe") })).toEqual({ model: "claude-pinned-model", effort: turn.effort });
    expect(settings({ route: "stream-json", executable: "agy" })).toEqual({ model: "agy-pinned-model", effort: turn.effort });
    expect(settings({ route: "stream-json", executable: "not-a-harness" })).toBeUndefined();
    expect(settings({ route: "afw-test-only:stdio", executable: "afw-turn-stand-in" })).toBeUndefined();
    const unpinned = pinnedTurnSettings({ harnesses: {}, models: { claude: null, codex: "codex-pinned-model" } } as never, turn);
    expect(unpinned({ route: "stream-json", executable: "claude" })).toBeUndefined();
    expect(unpinned({ route: "app-server", executable: "codex" })).toEqual({ model: "codex-pinned-model", effort: turn.effort });
  });

  // Round D: the boundary receives the turn only with the NATIVE audit reader, only when the
  // audit item is detected, and never in a race child process; a test double is refused by name
  // by this wiring and again by the boundary's own composition.
  test("the boundary receives the turn only when os.denial-audit is present, only with the native reader; a double is refused", async () => {
    const policy = createHarnessTurnPolicy({ items: [], harnesses: [] } as never, { liveSpend: false, denialAudit: true });
    const settings = (() => undefined) as never;
    const hookIdentity = (() => undefined) as never;
    const double = { policy: () => ({ fileSystem: { success: true, failure: true }, filteringPlatformConnection: { success: false, failure: true } }),
      auditTargets: () => () => {}, read: () => [] };
    const never = () => { throw new Error("the audit source must not be consulted"); };
    const present = { id: "os.denial-audit", present: true } as const;
    const missing = { id: "os.denial-audit", present: false, reason: "the effective audit policy cannot be read", remediation: "operator step" } as const;
    expect(harnessTurnOptionOf({ policy, settings, hookIdentity, audit: missing, source: never, raceChild: false })).toBeUndefined();
    expect(harnessTurnOptionOf({ policy, settings, hookIdentity, audit: present, source: never, raceChild: true })).toBeUndefined();
    expect(() => harnessTurnOptionOf({ policy, settings, hookIdentity, audit: present, source: () => double, raceChild: false })).toThrow(/must be the native one/);
    // The boundary's own composition refuses the double as well (its brand check), before any turn could run.
    const { composeWindowsBoundary } = await import("../../packages/workflow/src/boundary/windows/composition.ts");
    const scratch = path.join(process.env.AFW_WORK_ROOT ?? path.join(resolvedRepoRoot(), ".no-work-root"), "tmp", "w67int-turn-compose");
    expect(() => composeWindowsBoundary({ platform: "win32", workRoot: scratch, harnessTurn: { policy, settings, audit: double } },
      { api: () => { throw new Error("the Windows API must not be loaded"); }, probe: () => { throw new Error("no detection"); } })).toThrow(/must be the native one/);
    // The capture row of the turn-only item mirrors the detection (with its remediation when missing).
    expect(denialAuditReport(present)).toEqual({ checks: [{ id: "os.denial-audit", present: true }] });
    expect(denialAuditReport(missing)).toEqual({ checks: [{ id: "os.denial-audit", present: false, remediation: "operator step" }] });
    if (process.platform === "win32") {
      // On Windows the native reader is constructible without any grant: the option carries it, the policy and the settings unchanged.
      const { nativeDenialAudit, isNativeDenialAudit } = await import("../../packages/workflow/src/boundary/windows/turn-audit.ts");
      const option = harnessTurnOptionOf({ policy, settings, hookIdentity, audit: present, source: nativeDenialAudit, raceChild: false })!;
      expect(isNativeDenialAudit(option.audit)).toBe(true);
      expect(option.policy).toBe(policy);
      expect(option.settings).toBe(settings);
      expect(option.hookIdentity).toBe(hookIdentity);
      expect(Object.isFrozen(option)).toBe(true);
    }
  });

  // Decisions D12 and D14: the hook leg's identity comes only from the WORKER's own install — the generated root's
  // adapter (subprocess) or module (in-process) in the worker's harness home at the framework's own install layout,
  // pinned to the COMMITTED generated root at this revision, and for a subprocess hook the runtime its command names on
  // the worker's PATH. Whatever part is not established gives no identity — and with no identity the asked turn is still
  // started, with the delivery `none` (decision D15; the next test) — while an identity is produced only for the
  // registry's own delivery.
  test("the hook identity comes only from the worker's own install, pinned to the committed generated root", async () => {
    const { mkdirSync, mkdtempSync, writeFileSync, rmSync, readFileSync } = await import("node:fs");
    const { createHash } = await import("node:crypto");
    const { execFileSync } = await import("node:child_process");
    const { harnessTurnHookDelivery, harnessTurnOf } = await import("../../packages/workflow/src/boundary/route-exercise.ts");
    const repoRoot = resolvedRepoRoot();
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
    const committedBytes = (target: string, relative: string) =>
      execFileSync("git", ["show", `${head}:targets/${target}/afw/${relative}`], { cwd: repoRoot, stdio: ["ignore", "pipe", "ignore"] });
    const sha = (bytes: Uint8Array) => "sha-256:" + createHash("sha256").update(bytes).digest("hex");
    const base = path.join(process.env.AFW_WORK_ROOT ?? path.join(repoRoot, ".no-work-root"), "tmp");
    mkdirSync(base, { recursive: true });
    const scratch = mkdtempSync(path.join(base, "w67int-hook-identity-"));
    try {
      // A worker profile laid out exactly as the launcher creates one (only the variables the identity reads).
      const profileOf = (name: string) => {
        const directory = path.join(scratch, "homes", "workers", name);
        const environment = { HOME: directory, HERMES_HOME: path.join(directory, "hermes") };
        mkdirSync(environment.HERMES_HOME, { recursive: true });
        return { directory, environment } as never as { directory: string; environment: Record<string, string> };
      };
      // The hook runtime on an explicit PATH: a stand-in file named as the runtime (its bytes are what the digest covers).
      const bin = path.join(scratch, "bin");
      mkdirSync(bin, { recursive: true });
      const runtimeFile = path.join(bin, process.platform === "win32" ? "node.exe" : "node");
      writeFileSync(runtimeFile, "a stand-in runtime image", { mode: 0o755 });
      const environment = { PATH: bin, PATHEXT: process.env.PATHEXT ?? ".EXE" };
      const identity = productionHookIdentity({ repoRoot, revision: head, environment });
      const hermes = { route: "hermes-acp", executable: "hermes" };
      const hermesTurn = harnessTurnOf(hermes.route, hermes.executable)!;
      const delivery = harnessTurnHookDelivery(hermesTurn)!;
      expect(delivery).toMatchObject({ delivery: "subprocess", target: "hermes", runtime: "node", adapter: "hooks/deny-outside-worktree.mjs" });
      const committed = committedBytes("hermes", "hooks/deny-outside-worktree.mjs");
      // Absent: the worker's home carries no install of the generated root (a fresh home, as every worker's is today).
      const fresh = profileOf("fresh");
      expect(identity({ ...hermes, profile: fresh } as never, delivery)).toBeUndefined();
      // Supplied: the generated root installed at the framework's own layout in the worker's home.
      const installed = profileOf("installed");
      const adapter = path.join(installed.environment.HERMES_HOME!, "plugins", WORKER_PLUGIN_ID, "hooks", "deny-outside-worktree.mjs");
      mkdirSync(path.dirname(adapter), { recursive: true });
      writeFileSync(adapter, committed);
      const supplied = identity({ ...hermes, profile: installed } as never, delivery);
      expect(supplied).toEqual({ delivery: "subprocess", runtimeImage: realpathNative(runtimeFile), runtimeDigest: sha(readFileSync(runtimeFile)),
        adapter, adapterDigest: sha(committed), pluginRoot: path.join(installed.environment.HERMES_HOME!, "plugins", WORKER_PLUGIN_ID) });
      expect(Object.isFrozen(supplied)).toBe(true);
      // The adapter pin is the COMMITTED root's, never the installed bytes: an edited install keeps the committed pin (the boundary then refuses it).
      const edited = profileOf("edited");
      const editedAdapter = path.join(edited.environment.HERMES_HOME!, "plugins", WORKER_PLUGIN_ID, "hooks", "deny-outside-worktree.mjs");
      mkdirSync(path.dirname(editedAdapter), { recursive: true });
      writeFileSync(editedAdapter, "an edited adapter");
      expect(identity({ ...hermes, profile: edited } as never, delivery)).toMatchObject({ adapter: editedAdapter, adapterDigest: sha(committed) });
      // No runtime on the worker's PATH: no identity.
      expect(productionHookIdentity({ repoRoot, revision: head, environment: { PATH: path.join(scratch, "no-such-bin") } })(
        { ...hermes, profile: installed } as never, delivery)).toBeUndefined();
      // A worker's harness home outside its own profile (a genuine install there included): no identity.
      const elsewhere = path.join(scratch, "elsewhere");
      const outsideAdapter = path.join(elsewhere, "plugins", WORKER_PLUGIN_ID, "hooks", "deny-outside-worktree.mjs");
      mkdirSync(path.dirname(outsideAdapter), { recursive: true });
      writeFileSync(outsideAdapter, committed);
      expect(identity({ ...hermes, profile: { ...installed, environment: { ...installed.environment, HERMES_HOME: elsewhere } } } as never,
        delivery)).toBeUndefined();
      // An install that is a directory, not a regular file: no identity.
      const directoryInstall = profileOf("directory");
      mkdirSync(path.join(directoryInstall.environment.HERMES_HOME!, "plugins", WORKER_PLUGIN_ID, "hooks", "deny-outside-worktree.mjs"), { recursive: true });
      expect(identity({ ...hermes, profile: directoryInstall } as never, delivery)).toBeUndefined();
      // A delivery that is not the registry's own for the route: never an identity (another delivery, target or adapter).
      const opencodeDelivery = harnessTurnHookDelivery(harnessTurnOf("opencode-acp", "opencode")!)!;
      expect(opencodeDelivery).toMatchObject({ delivery: "in-process" });
      for (const other of [opencodeDelivery, { ...delivery, target: "portable" }, { ...delivery, adapter: "hooks/another.mjs" }]) {
        expect(identity({ ...hermes, profile: installed } as never, other as never)).toBeUndefined();
      }
      // The harnesses whose plugin their own installer or loader places: never an identity, whatever the worker's home holds.
      for (const route of [{ route: "stream-json", executable: "claude" }, { route: "app-server", executable: "codex" }, { route: "opencode-acp", executable: "opencode" },
        { route: "pi --mode rpc", executable: "pi" }, { route: "copilot -p --output-format json", executable: "copilot" }, { route: "stream-json", executable: "agy" }]) {
        const routeDelivery = harnessTurnHookDelivery(harnessTurnOf(route.route, route.executable)!)!;
        expect({ route, identity: identity({ ...route, profile: installed } as never, routeDelivery) }).toEqual({ route, identity: undefined });
      }
      // Cursor's local plugin directory under the worker's home (the framework's Cursor install layout).
      const cursor = { route: "cursor-agent-acp", executable: "cursor-agent" };
      const cursorDelivery = harnessTurnHookDelivery(harnessTurnOf(cursor.route, cursor.executable)!)!;
      expect(identity({ ...cursor, profile: installed } as never, cursorDelivery)).toBeUndefined();
      const cursorAdapter = path.join(installed.directory, ".cursor", "plugins", "local", WORKER_PLUGIN_ID, ...(cursorDelivery as { adapter: string }).adapter.split("/"));
      mkdirSync(path.dirname(cursorAdapter), { recursive: true });
      writeFileSync(cursorAdapter, committedBytes("portable", (cursorDelivery as { adapter: string }).adapter));
      expect(identity({ ...cursor, profile: installed } as never, cursorDelivery))
        .toMatchObject({ delivery: "subprocess", adapter: cursorAdapter, adapterDigest: sha(committedBytes("portable", (cursorDelivery as { adapter: string }).adapter)) });
      // The committed digests come from git at the revision: an unknown file or a path that climbs is no digest.
      const digests = committedTargetDigests(repoRoot, head);
      expect(digests("hermes", "hooks/deny-outside-worktree.mjs")).toBe(sha(committed));
      for (const [target, relative] of [["hermes", "hooks/no-such-file.mjs"], ["hermes", "../portable/afw/afw-hook.mjs"], ["../x", "y"]] as const) {
        expect(digests(target, relative)).toBeUndefined();
      }
      // The layout is the framework installers' only: Hermes and Cursor; nothing for the others.
      expect(workerPluginRoot("hermes", installed)).toBe(path.join(installed.environment.HERMES_HOME!, "plugins", WORKER_PLUGIN_ID));
      for (const pin of ["claude", "codex", "agy", "copilot", "opencode", "pi"]) expect(workerPluginRoot(pin, installed)).toBeUndefined();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, HOOK_IDENTITY_TEST_MS);

  // The boundary decides an asked turn's hook leg before anything is spent (decisions D14 and D15). A SUPPLIED identity
  // naming another delivery than the registry's, or whose files are not at their pins, makes the turn unavailable on the
  // route's installed item: no turn is begun and the policy is never asked. NO identity (every route today: no worker
  // home carries the generated root) does NOT stop the turn: the observer goes on to prepare the attempt with the delivery
  // `none` (the boundary's own suite drives such a turn end to end with a stand-in harness and an audit double). Here the attempt's audit-entry step is refused on purpose, so the run stops there, still before the
  // policy, and its outcome names the audit item — never the installed item.
  test("a supplied hook identity off its delivery or pins is refused before any turn; no identity lets the turn proceed to its attempt", async () => {
    const { mkdirSync, mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const { createHarnessTurnObserver } = await import("../../packages/workflow/src/boundary/windows/turn-observer.ts");
    const { harnessTurnOf } = await import("../../packages/workflow/src/boundary/route-exercise.ts");
    const base = path.join(process.env.AFW_WORK_ROOT ?? path.join(resolvedRepoRoot(), ".no-work-root"), "tmp");
    mkdirSync(base, { recursive: true });
    const scratch = mkdtempSync(path.join(base, "w67int-hook-refusal-"));
    try {
      const turn = harnessTurnOf("hermes-acp", "hermes")!;
      const checkout = path.join(scratch, "checkout");
      mkdirSync(checkout, { recursive: true });
      const file = (name: string, text: string) => { const target = path.join(scratch, name); writeFileSync(target, text); return target; };
      let begun = 0;
      const policy = { begin: () => { begun++; return { permitted: true as const }; } };
      const sufficient = { fileSystem: { success: true, failure: true }, filteringPlatformConnection: { success: false, failure: true } };
      const audit = { policy: () => sufficient, auditTargets: () => () => {}, read: () => [] };
      const ctx = (hook: unknown) => ({
        descriptor: { route: "hermes-acp", executable: "hermes", checkout, egress: { allow: ["127.0.0.1:41000"] } },
        turn, settings: { model: "provider/model", effort: "low" }, brokerMount: async () => { throw new Error("never mounted"); },
        policy, audit, sentinel: path.join(scratch, "sentinel"), destination: { host: "127.0.0.1", port: 41001, address: "127.0.0.1:41001" },
        hook, hookItem: "harness.hermes.installed", hookComponent: "afw-hook@test", relative: (target: string) => target,
      }) as never;
      const observer = createHarnessTurnObserver();
      const runtime = file("runtime", "runtime bytes"), adapter = file("adapter.mjs", "adapter bytes");
      const sha = (text: string) => "sha-256:" + (new Bun.CryptoHasher("sha256").update(text).digest("hex"));
      const cases: readonly [string, unknown][] = [
        ["another delivery than the registry's", { delivery: "in-process", module: adapter, moduleDigest: sha("adapter bytes") }],
        ["an installed adapter off its pin", { delivery: "subprocess", runtimeImage: runtime, runtimeDigest: sha("runtime bytes"), adapter,
          adapterDigest: sha("the committed adapter") }],
        ["a runtime off its pin", { delivery: "subprocess", runtimeImage: runtime, runtimeDigest: sha("another runtime"), adapter,
          adapterDigest: sha("adapter bytes") }],
      ];
      for (const [label, hook] of cases) {
        const result = await observer.run(ctx(hook));
        expect({ label, kind: result.kind, attempts: result.attempts, outcome: (result as { outcome?: { state: string; item?: string } }).outcome })
          .toMatchObject({ label, kind: "weaker", attempts: 0, outcome: { state: "unavailable", item: "harness.hermes.installed" } });
      }
      expect(begun).toBe(0);
      // No identity: past the identity gate into the attempt (its consultation file is prepared, then its audit entries are refused).
      const outside = path.join(scratch, "outside");
      mkdirSync(outside, { recursive: true });
      let consultationsPrepared = 0;
      const api = { currentUserSid: () => "S-1-5-21-1000000001-2000000002-3000000003-1001",
        setProtectedDacl: () => { consultationsPrepared++; } };
      const refusingAudit = { ...audit, auditTargets: () => { throw new Error("the audit entries are refused here on purpose"); } };
      const unidentified = await observer.run({ ...(ctx(undefined) as object),
        descriptor: { route: "hermes-acp", executable: "hermes", checkout, egress: { allow: ["127.0.0.1:41000"] }, challenge: "w67int-no-identity",
          writableRoots: [checkout], principal: "S-1-5-21-1000000001-2000000002-3000000003-1002", stepId: "step",
          assignment: { runId: "run", opId: "op", attemptId: "attempt" } },
        sentinel: path.join(outside, "sentinel"), api, audit: refusingAudit } as never);
      expect({ kind: unidentified.kind, attempts: unidentified.attempts, outcome: (unidentified as { outcome?: { state: string; item?: string } }).outcome })
        .toMatchObject({ kind: "weaker", attempts: 0, outcome: { state: "unavailable", item: "os.denial-audit" } });
      expect(consultationsPrepared).toBeGreaterThan(0);
      expect(begun).toBe(0);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, HOOK_REFUSAL_TEST_MS);

  // Round 32 (decision D17 item 10): a race child re-reads the GATE-2 summary from disk in another process, where no
  // process-local binding exists; it uses that summary only when its digest is the one the parent handed over.
  test("a race child uses a re-read GATE-2 summary only when its digest is the one the parent handed over", () => {
    const minted = { revision: "a".repeat(40), drivers: {}, registry: { tag: "minted" }, declaration: { items: [], harnesses: [] } } as never;
    const handed = gate2SummaryHandoffDigest(minted);
    expect(handed).toMatch(/^sha-256:[a-f0-9]{64}$/);
    const reread = () => JSON.parse(JSON.stringify(minted));
    expect(handedGate2Summary(reread, handed)).toEqual(reread());
    // Another invocation's summary on disk, another digest, no digest, a malformed one, an unreadable file: nothing.
    expect(handedGate2Summary(() => ({ ...reread(), registry: { tag: "another invocation" } }), handed)).toBeUndefined();
    expect(handedGate2Summary(reread, "sha-256:" + "1".repeat(64))).toBeUndefined();
    expect(handedGate2Summary(reread, undefined)).toBeUndefined();
    expect(handedGate2Summary(reread, "not-a-digest")).toBeUndefined();
    expect(handedGate2Summary(() => { throw new Error("no summary on disk"); }, handed)).toBeUndefined();
    // The digest is the summary's JSON form: the in-memory object and its written-and-parsed copy agree.
    expect(gate2SummaryHandoffDigest(reread())).toBe(handed);
    // What the production race children receive: the revision, and the digest only while the parent has one bound.
    const env = phase1RaceChildEnvironment("a".repeat(40), handed);
    expect({ revision: env[PHASE1_RACE_REVISION_ENV], digest: env[PHASE1_RACE_GATE2_DIGEST_ENV] }).toEqual({ revision: "a".repeat(40), digest: handed });
    expect(Object.hasOwn(phase1RaceChildEnvironment("a".repeat(40), undefined), PHASE1_RACE_GATE2_DIGEST_ENV)).toBe(false);
  });

  test("free-model reachability is a live catalog check that is false without the harness (nothing spawned)", () => {
    expect(opencodeFreeModelReachable({ workRoot: ".", pinnedModel: null, which: () => null })).toBe(false);
  });

  test("a structural refusal prints one line: the reason only, no stack and no machine path", () => {
    const error = new Error("the checkout is dirty at C:/somewhere/repo/x.ts\n    at frame (C:/somewhere/repo/a.ts:1:1)");
    const line = oneLineReason(error, { repoRoot: "C:/somewhere/repo", workRoot: "D:/work" });
    expect(line).toBe("the checkout is dirty at <repo>/x.ts");
    expect(oneLineReason(new Error("held in D:/work/suites"), { workRoot: "D:/work" })).toBe("held in <AFW_WORK_ROOT>/suites");
  });

  test("bun run gate prints a usage refusal as one line and exits 2 (no stack)", async () => {
    const child = Bun.spawn([process.execPath, path.join(resolvedRepoRoot(), "scripts", "gate.ts"), "--phase", "7"],
      { stdout: "pipe", stderr: "pipe", env: { ...process.env } });
    const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(code).toBe(2);
    expect(err).toContain("gate: usage error:");
    expect(err).not.toMatch(/\n\s+at /);
  }, SPAWN_TEST_MS);

  test("bun run gate prints a structural refusal as ONE line with exit 2: no stack, no absolute checkout path", async () => {
    const repoRoot = resolvedRepoRoot();
    const child = Bun.spawn([process.execPath, path.join(repoRoot, "scripts", "gate.ts")], {
      stdout: "pipe", stderr: "pipe", env: { ...process.env, AFW_WORK_ROOT: path.join(repoRoot, "no-such-work-root") },
    });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code).toBe(2);
    expect(out).toBe("");
    expect(err.trimEnd().split("\n")).toHaveLength(1);
    expect(err).toStartWith("gate: ");
    expect(err).toContain("<repo>");
    for (const variant of [repoRoot, repoRoot.replace(/\\/g, "/")]) expect(err).not.toContain(variant);
  }, SPAWN_TEST_MS);
});

describe("a genuine composition (work root set, clean HEAD)", () => {
  const hasWorkRoot = Boolean(process.env.AFW_WORK_ROOT);
  // A composition is minted only for a CLEAN checkout at HEAD: in a dirty development tree
  // these checks are skipped (every gate and CI run uses a clean checkout).
  const clean = (() => {
    try { return sourceProblem(readGitSourceState(resolvedRepoRoot())) === undefined; } catch { return false; }
  })();
  const ready = hasWorkRoot && clean;
  const compose = (): Phase1Composition => createPhase1Composition({ repoRoot: resolvedRepoRoot(), workRoot: resolvedWorkRoot() });
  // The budget of a test that reads the composition's provisioning capture (the native `os.*`
  // detection walks the work root's registry and issuance store; the harness detection asks each
  // installed harness for its version, and the free-model catalog check lists the installed
  // OpenCode's models under its own 30 s spawn limit — about 11 s each on the designated runner).
  // Measured on that runner from fresh work roots: 12.8 s to 15.9 s inside a full run, 20 s to
  // 30.0 s as a single test (one run exceeded the former 30 s budget), 18.0 s to 26.2 s beside a
  // second full run, 29.5 s to 35.4 s beside sixteen busy processes. Above the catalog check's own
  // limit plus the version probes, and more than three times the slowest measurement.
  const CAPTURE_TEST_MS = 120_000;
  // The budget of the composed-seam test (it opens and closes two probe attempts over the
  // confined launcher fixture, spawning each worker once): 0.44 s to 0.50 s measured on the
  // shared Windows runner from fresh work roots when it opened one attempt, 3.4 s inside a full
  // run with two, 8.3 s inside a full run beside sixteen busy processes; at least three times
  // the slowest.
  const SEAM_TEST_MS = 30_000;

  // RC-1 and Round D: the list is derived against the truth, not trusted. The composition's facts
  // are read from the composed launcher (its harness-turn verifier backend), BOTH of the boundary's
  // registries (`registeredExerciseKinds()`: the model-free exercises and the harness turns), the
  // bootstrap observer and the composition's own turn wiring: while they do not allow
  // harness-worker denials at all the list MUST name that gap, and once they do it must not. The
  // owners' facts (the contract's ask, GATE-2's helper, the supervisor's forwarding, the runner's
  // answer, the route conditions) are re-read here from this checkout's sources, independently of
  // the wiring's own reader, and the list must hold exactly the derived entries they leave unmet.
  test.if(ready)("NOT_YET_LIVE names exactly what of the witnessed harness turn this checkout cannot produce yet", async () => {
    const composition = compose();
    const { existsSync, readFileSync, readdirSync } = await import("node:fs");
    const { registeredExerciseKinds } = await import("../../packages/workflow/src/boundary/route-exercise.ts");
    const { canonicalExerciseKind } = await import("../../packages/workflow/src/boundary/bootstrap-probe.ts");
    const backends = (composition.boundary.launcher as unknown as { backends?: Record<string, unknown> }).backends ?? {};
    const turn = composition.harnessTurn;
    const facts = {
      launcherHasHarnessTurnVerifier: typeof backends["verifyHarnessTurnBootstrap"] === "function",
      routeExerciseKinds: [...registeredExerciseKinds()],
      harnessTurnKindAccepted: canonicalExerciseKind("harness-turn") !== undefined,
      compositionWiresTurn: Object.isFrozen(turn) && typeof turn.policy?.begin === "function" && typeof turn.settings === "function" &&
        turn.composed === (turn.audit.present === true && (process.env[PHASE1_RACE_REVISION_ENV] ?? "").trim() === ""),
    };
    expect({ facts, gap: NOT_YET_LIVE.some((entry) => entry.capability === HARNESS_WORKER_DENIALS) })
      .toEqual({ facts, gap: !harnessWorkerDenialsLive(facts) });
    // Round D: the path exists (the two registries carry the harness-turn kind beside the model-free kinds).
    expect(facts.routeExerciseKinds).toEqual(expect.arrayContaining(["protocol-handshake", "diagnostic", "harness-turn"]));
    expect(harnessWorkerDenialsLive(facts)).toBe(true);
    // The owners' facts, read here by this test's own scan of the sources.
    const root = resolvedRepoRoot();
    const source = (...parts: string[]) => { const file = path.join(root, ...parts); return existsSync(file) ? readFileSync(file, "utf8") : ""; };
    const sources = (recursive: boolean, ...parts: string[]) => (readdirSync(path.join(root, ...parts), { recursive }) as string[])
      .filter((file) => file.endsWith(".ts")).map((file) => readFileSync(path.join(root, ...parts, file), "utf8")).join("\n");
    const launcher = source("packages", "workflow", "src", "boundary", "os-launcher.ts");
    const engine = sources(false, "tests", "acceptance", "gate2");
    const boundary = sources(true, "packages", "workflow", "src", "boundary");
    const owners: TurnSourceFacts = {
      contractCarriesAsk: launcher.includes('harnessTurn?: "request"') && launcher.includes("harnessTurnRequested") &&
        source("packages", "workflow", "src", "contracts", "probe-handoff.ts").includes('harnessTurn?: "request"'),
      gate2AsksForReportWorker: engine.includes("requestHarnessTurn") && engine.includes("HARNESS_TURN_WORKER"),
      supervisorForwardsAsk: source("packages", "workflow", "src", "supervisor", "probe-session.ts").includes("harnessTurn"),
      runnerHonoursAsk: source("packages", "workflow", "src", "boundary", "windows", "bootstrap-runner.ts").includes("harnessTurnRequested"),
      routeConditionsReported: HARNESS_TURN_ROUTE_CONDITIONS.filter((condition) =>
        boundary.includes(`"${condition}"`) || boundary.includes("HARNESS_TURN_ROUTE_CONDITIONS")),
    };
    expect(TURN_SOURCE_FACTS).toEqual(owners);
    expect(turnSourceFactsOf(CHECKOUT_SOURCES)).toEqual(owners);
    // Round 29 is in this tree: the contract carries the ask (the other owners' facts are whatever this checkout holds).
    expect(owners.contractCarriesAsk).toBe(true);
    const unmet = DERIVED_NOT_YET_LIVE.filter((entry) => !entry.live(owners)).map((entry) => entry.capability);
    expect(NOT_YET_LIVE.map((entry) => entry.capability)).toEqual([...STATIC_NOT_YET_LIVE.map((entry) => entry.capability), ...unmet]);
    expect({ owners, ask: unmet.includes(HARNESS_TURN_ASK_CAPABILITY), runner: unmet.includes(HARNESS_TURN_RUNNER_ASK_CAPABILITY),
      conditions: unmet.includes(HARNESS_TURN_ROUTE_CONDITIONS_CAPABILITY) }).toEqual({ owners,
      ask: !(owners.contractCarriesAsk && owners.gate2AsksForReportWorker && owners.supervisorForwardsAsk), runner: !owners.runnerHonoursAsk,
      conditions: !HARNESS_TURN_ROUTE_CONDITIONS.every((condition) => owners.routeConditionsReported.includes(condition)) });
  }, CAPTURE_TEST_MS);

  // Decision D17 item 11: the production composition's launcher carries the boundary's own observer-bound verifier (the
  // composition refuses any other: `harnessTurnVerifierProblem`, pinned against a pass-through above).
  test.if(ready)("its launcher's harness-turn verifier is the boundary's own observer-bound verifier", () => {
    const composition = compose();
    const backends = (composition.boundary.launcher as unknown as { backends?: Record<string, unknown> }).backends ?? {};
    expect(isObserverBoundHarnessTurnVerifier(backends["verifyHarnessTurnBootstrap"])).toBe(true);
    expect(harnessTurnVerifierProblem(composition.boundary.launcher)).toBeUndefined();
  }, CAPTURE_TEST_MS);

  // Review finding TR2-06 (decision D19 item 7): the composition's OWN call of its verifier guard is pinned. The boundary's
  // predicate is made to answer false through Bun's module mock (it updates the live bindings of every importer, the
  // wiring's included) while the REAL `createPhase1Composition` runs: the named refusal must follow, after exactly one call
  // of the predicate, with the launcher's own minted verifier. The healthy composition, with the predicate restored, is the
  // positive control.
  test.if(ready)("the composition itself calls its verifier guard: a predicate answering false makes the real composition refuse its launcher by name", async () => {
    const verifierModule = "../../packages/workflow/src/boundary/windows/turn-verifier.ts";
    const original = { ...(await import(verifierModule)) } as typeof import("../../packages/workflow/src/boundary/windows/turn-verifier.ts");
    const asked: unknown[] = [];
    mock.module(verifierModule, () => ({ ...original, isObserverBoundHarnessTurnVerifier: (verifier: unknown) => { asked.push(verifier); return false; } }));
    try {
      expect(() => compose()).toThrow("the Phase-1 composition refuses its launcher: its harness-turn verifier is not the boundary's " +
        "observer-bound verifier (a pass-through or foreign function)");
      expect(asked.length).toBe(1);
      expect(original.isObserverBoundHarnessTurnVerifier(asked[0])).toBe(true);
    } finally {
      mock.module(verifierModule, () => original);
    }
    const healthy = compose();
    const backends = (healthy.boundary.launcher as unknown as { backends?: Record<string, unknown> }).backends ?? {};
    expect(isObserverBoundHarnessTurnVerifier(backends["verifyHarnessTurnBootstrap"])).toBe(true);
    expect(harnessTurnVerifierProblem(healthy.boundary.launcher)).toBeUndefined();
  }, CAPTURE_TEST_MS);

  // Round D: one detection of the turn-only item decides the turn wiring AND the capture's row; the
  // wiring is frozen; on a runner without the audit item the boundary received no turn and the
  // run's policy names that item for every route.
  test.if(ready)("its turn wiring is frozen and agrees with its one provisioning capture", async () => {
    const composition = compose();
    const turn = composition.harnessTurn;
    expect(Object.isFrozen(turn)).toBe(true);
    expect(Object.isFrozen(turn.policy)).toBe(true);
    expect(Object.isFrozen(turn.audit)).toBe(true);
    expect(() => { (turn as { composed: boolean }).composed = true; }).toThrow(TypeError);
    expect(() => { (turn.policy as { begin: unknown }).begin = () => ({ permitted: true }); }).toThrow(TypeError);
    // The composition's hook identity reads the worker's own install: a fresh worker home (as every worker's is) gives none.
    expect(() => { (turn as { hookIdentity: unknown }).hookIdentity = () => ({ delivery: "subprocess" }); }).toThrow(TypeError);
    const { harnessTurnHookDelivery, harnessTurnOf } = await import("../../packages/workflow/src/boundary/route-exercise.ts");
    const freshHome = path.join(composition.workRoot, "homes", "workers", "w67int-fresh-home-check");
    expect(turn.hookIdentity({ route: "hermes-acp", executable: "hermes",
      profile: { directory: freshHome, environment: { HOME: freshHome, HERMES_HOME: path.join(freshHome, "hermes") } } } as never,
      harnessTurnHookDelivery(harnessTurnOf("hermes-acp", "hermes")!)!)).toBeUndefined();
    const present = turn.audit.present === true;
    expect(composition.trusted.provisioningSnapshot(composition.revision).snapshot.detection.find((row) => row.id === "os.denial-audit"))
      .toEqual({ id: "os.denial-audit", present });
    expect(composition.context.provisioning.checks.find((check) => check.id === "os.denial-audit")?.present).toBe(present);
    expect(turn.composed).toBe(present);
    if (!present) {
      expect(typeof turn.audit.reason).toBe("string");
      expect(turn.audit.remediation).toMatch(/never changes audit policy/);
      for (const descriptor of [{ route: "opencode-free-model", executable: "opencode" }, { route: "stream-json", executable: "claude" }]) {
        expect(turn.policy.begin(descriptor as never)).toMatchObject({ permitted: false, prerequisite: "os.denial-audit" });
      }
    }
    // The settings are the committed pins' at this revision (no pinned model: undefined, never a guess).
    const { readPhase1PinsAtRevision } = await import("./lib/phase1.ts");
    const pins = readPhase1PinsAtRevision(composition.repoRoot, composition.revision);
    const claude = turn.settings({ route: "stream-json", executable: "claude" });
    expect(claude).toEqual(pins.models.claude ? { model: pins.models.claude, effort: expect.any(String) } : undefined);
  }, CAPTURE_TEST_MS);

  test.if(ready)("binds the clean HEAD it read itself and is not stale", () => {
    const composition = compose();
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: resolvedRepoRoot(), encoding: "utf8" }).trim();
    expect(composition.revision).toBe(head);
    expect(composition.stale()).toBeUndefined();
  });

  test.if(ready)("its trusted data is deep-frozen: a mutated row never reaches a later trusted read", () => {
    const composition = compose();
    const first = composition.trusted.provisioningSnapshot(composition.revision);
    const row = first.snapshot.detection[0]!;
    const original = row.present;
    (row as { present: boolean }).present = !original; // a copy: the caller may scribble on it
    expect(composition.trusted.provisioningSnapshot(composition.revision).snapshot.detection[0]!.present).toBe(original);
    const tuple = composition.trusted.runnerTuple(composition.revision);
    expect(() => { (tuple.pins.harnesses as Record<string, unknown>)["claude"] = "x"; }).toThrow();
    expect(() => { (composition.context.declaration.harnesses as string[]).push("claude"); }).toThrow();
  }, 120_000);

  test.if(ready)("its exercisers drive the production instruments: a missing measurement source FAILS the control, never unobserved", async () => {
    const composition = compose();
    const actor = (name: string) => ({ workerIdentity: name, grantDigest: "sha-256:" + "0".repeat(64) });
    const route = listDriverRoutes("claude-cli").find((entry) => entry.requires.paid)!.route;
    const session = {
      workers: [actor("worker-a"), actor("worker-b")], observer: actor("observer"), liveSpend: true, attempt: {},
      driverId: "claude-cli", route,
      receiptId: (action: string) => "selftest/" + action, challenge: "selftest-challenge", configurationDigest: "sha-256:" + "1".repeat(64),
      subject: { driver: "claude-cli", mode: route, model: "selftest-model" },
    } as never;
    const exercise = await composition.context.exercisers!.dimensions.model.exercise(session);
    // The absent dispatcher seam is a FAILED control naming its owner and seam; an empty
    // instrument set would instead read "no trusted model instrument is wired" with no control.
    expect(exercise.receipts.map((receipt) => [receipt.outcome, receipt.target])).toEqual([["fail", "model/missing-implementation"]]);
    expect(JSON.stringify(exercise)).toContain(SEAM_OWNERS.dispatcher.owner);
    expect(JSON.stringify(exercise.entry)).not.toContain("instrument is wired");
  });

  // The wired seams, reached through the FROZEN composition, answer for an attempt a production
  // probe session factory opened (here over W6-WIRE-C's confined launcher fixture with the real
  // factory and an admission owner, since this runner cannot establish through the real
  // backends), by object identity: a clone or spread of that attempt and the closed attempt get
  // nothing. The refusal ledger is LIVE with the stock probe broker endpoint (it forwards the
  // contract's observer); W6-WIRE-C's silent endpoint keeps the fail-closed path. The OS
  // executor probe consults the composition's OWN launcher and refuses an attempt another
  // launcher instance issued.
  test.if(ready)("its wired seams answer for the attempt a probe session factory opened, never for a clone or a closed attempt", async () => {
    const composition = compose();
    const sources = composition.instrumentSources;
    expect(Object.isFrozen(sources)).toBe(true);
    for (const seam of PENDING_INSTRUMENT_SEAMS) expect(Object.hasOwn(sources, seam)).toBe(false);
    const { mkdirSync, mkdtempSync } = await import("node:fs");
    const { randomUUID } = await import("node:crypto");
    const scratch = path.join(composition.workRoot, "suites");
    mkdirSync(scratch, { recursive: true });
    const fixture = confinedLauncher({ accounts: 2, syntheticAccounts: 2 });
    const driver = new ConfinedRecordingDriver(fixture.launcher, { "say ok": { value: "ok" } }, { id: "opencode" });
    const subject: ProbeSubject = { driver: "opencode", harness: "opencode", mode: OFFLINE_ROUTE, adapterVersion: "1.0.0", model: "m",
      harnessVersion: "v", hostOS: "windows", policy: "probe-default" };
    const open = async (brokerEndpoint?: typeof silentBrokerEndpoint): Promise<{ readonly attempt: ProbeAttempt; readonly challenge: string }> => {
      const nonce = `nonce-w67int-seams-${randomUUID()}`;
      const challenge = launchChallengeOf("rev", subject, nonce);
      const factory = createProbeSessionFactory({ launcher: fixture.launcher, drivers: { opencode: driver }, route: fixture.seam().route,
        workRoot: mkdtempSync(path.join(scratch, "w67int-seams-")), hostOS: process.platform === "win32" ? "windows" : "linux",
        admission: new AdmissionOwner(), ...(brokerEndpoint ? { brokerEndpoint } : {}) });
      const outcome = await factory.openProbeAttempt({ probeId: `gate-2/opencode/${OFFLINE_ROUTE}`, driverId: "opencode", route: OFFLINE_ROUTE,
        subject, revision: "rev", nonce, challenge, controls: ["executorWrite"] });
      if (!outcome.opened) throw new Error(`the probe attempt did not open: ${outcome.reason}`);
      return { attempt: outcome.attempt, challenge };
    };
    // Close an attempt (each worker opened once, so the launcher witnesses its job's end).
    const close = async (attempt: ProbeAttempt) => {
      for (const index of [0, 1] as const) {
        const spawn = attempt.workers[index].confinement.spawn;
        const request = { opId: spawn.assignment.opId, runId: spawn.assignment.runId, attemptId: spawn.assignment.attemptId, stepId: spawn.stepId,
          worktree: { path: spawn.checkout, owner: spawn.assignment.runId, baseCommit: spawn.assignment.expectedBase },
          grant: JSON.parse(spawn.grantCanonical), confinement: spawn } as never;
        const child = await OsBoundaryLauncher.prototype.open.call(fixture.launcher, request, spawn.executable, [], spawn.route, "text");
        await child.exited;
      }
      expect(await attempt.lifecycle.close()).toMatchObject({ released: true });
    };
    // The probe session the GATE-2 engine hands the exercisers: the attempt's own challenge.
    const actor = (name: string) => ({ workerIdentity: name, grantDigest: "sha-256:" + "0".repeat(64) });
    const sessionOf = (attempt: ProbeAttempt, challenge: string) => ({
      attempt, workers: attempt.workers, observer: actor("observer"), liveSpend: true, driverId: "opencode", route: OFFLINE_ROUTE,
      receiptId: (action: string) => "selftest/" + action, challenge, configurationDigest: "sha-256:" + "1".repeat(64),
      subject: { driver: "opencode", mode: OFFLINE_ROUTE, model: "m", harness: "opencode" },
    }) as never;

    // ---- The stock composition: the probe session's default broker endpoint ----
    const { attempt, challenge } = await open();
    const clone = { ...attempt } as ProbeAttempt;
    // The original attempt: every attempt-keyed seam returns the production object.
    expect(sources.dispatcher!(attempt)).toBeDefined();
    expect(sources.processObserver!(attempt)).toBeDefined();
    expect(sources.workerBrokers!(attempt)).toHaveLength(2);
    expect(sources.usageLedger!(attempt)).toBeDefined();
    // The refusal ledger is LIVE: both workers' observers, each bound to its own worker's run and
    // attempt; an observer's provenance cannot be claimed for a foreign broker object.
    const observers = sources.brokerRefusals!(attempt);
    expect(observers).toHaveLength(2);
    for (const index of [0, 1] as const) {
      expect(observers![index].attempt.runId).toBe(attempt.workers[index].runId);
      expect(observers![index].attempt.attemptId).toBe(attempt.workers[index].attemptId);
      expect(observers![index].read("no-such-tool")).toEqual({ unmounted: 0, foreignAttempt: 0, foreignWorker: 0 });
      expect(brokerObserverBelongsTo(observers![index], {})).toBe(false);
    }
    // The composed injection-scope exerciser no longer reports a missing implementation: with
    // every seam defined it runs, and over this fixture its first probe operation is refused by
    // the fixture launcher's open (the recording driver's launch does not match the fresh
    // worker the dispatcher issued), so it records exactly ONE failed control as an
    // instrument failure — never a fabricated observation.
    const injection = await composition.context.exercisers!.dimensions.mcpInjectionScope.exercise(sessionOf(attempt, challenge));
    expect(injection.receipts.map((receipt) => [receipt.outcome, receipt.target])).toEqual([["fail", "mcpInjectionScope/instrument-failed"]]);
    expect(injection.entry.state).toBe("untested");
    expect(JSON.stringify(injection)).not.toContain("missing implementation");
    // A clone of it: nothing (the seams look the attempt up by object identity).
    expect(sources.dispatcher!(clone)).toBeUndefined();
    expect(sources.processObserver!(clone)).toBeUndefined();
    expect(sources.workerBrokers!(clone)).toBeUndefined();
    expect(sources.usageLedger!(clone)).toBeUndefined();
    expect(sources.brokerRefusals!(clone)).toBeUndefined();
    // The OS executor probe is bound to the COMPOSED launcher: it consults that launcher's own
    // issuance accessor for the attempt's dispatch worker and refuses an attempt another launcher
    // instance (the fixture's) issued, while the probe over the issuing launcher reads trials.
    await expect(sources.osExecutor!.trials(attempt)).rejects.toThrow(/issued by this launcher|live establishment/);
    // The sources' executor probe consults exactly the launcher the sources are built over (a
    // launcher constructed for this test records the consultation; the composition builds them
    // over its own launcher, the one `launcherFactory` hands every leg).
    const consulted: unknown[] = [];
    const recording = { issuanceOf: (confinement: unknown) => { consulted.push(confinement); return undefined; },
      readIssuance: () => undefined, readControlObservation: () => undefined };
    await expect(productionInstrumentSources(recording as never).osExecutor!.trials(attempt)).rejects.toThrow(/issued by this launcher/);
    expect(consulted).toEqual([attempt.workers[0].confinement]);
    expect(composition.context.launcherFactory()).toBe(composition.boundary.launcher);
    // RC-7: the composed launcher instance is frozen — a shadow of its accessors throws and has
    // no effect, so the composed probe can never be made to accept another launcher's attempt.
    const composed = composition.boundary.launcher as unknown as Record<string, unknown>;
    expect(Object.isFrozen(composed)).toBe(true);
    for (const accessor of ["issuanceOf", "readIssuance", "readControlObservation"]) {
      const before = composed[accessor];
      expect(() => { composed[accessor] = () => ({ issuanceDigest: "forged", issuance: {} }); }).toThrow(TypeError);
      expect(composed[accessor]).toBe(before);
      expect(Object.hasOwn(composed, accessor)).toBe(false);
    }
    await expect(sources.osExecutor!.trials(attempt)).rejects.toThrow(/issued by this launcher|live establishment/);
    if (process.platform === "win32") expect((await osExecutorProbe(fixture.launcher).trials(attempt)).length).toBeGreaterThan(0);
    await close(attempt);
    // The closed attempt: nothing, and the OS executor probe refuses it.
    expect(sources.dispatcher!(attempt)).toBeUndefined();
    expect(sources.processObserver!(attempt)).toBeUndefined();
    expect(sources.workerBrokers!(attempt)).toBeUndefined();
    expect(sources.usageLedger!(attempt)).toBeUndefined();
    expect(sources.brokerRefusals!(attempt)).toBeUndefined();
    await expect(sources.osExecutor!.trials(attempt)).rejects.toThrow(/live probe attempt/);

    // ---- A broker endpoint that drops the observer (W6-WIRE-C's silent fixture): fail closed ----
    const silent = await open(silentBrokerEndpoint);
    expect(sources.brokerRefusals!(silent.attempt)).toBeUndefined();
    const stopped = await composition.context.exercisers!.dimensions.mcpInjectionScope.exercise(sessionOf(silent.attempt, silent.challenge));
    expect(stopped.receipts.map((receipt) => [receipt.outcome, receipt.target])).toEqual([["fail", "mcpInjectionScope/missing-implementation"]]);
    expect(JSON.stringify(stopped)).toContain(SEAM_OWNERS.brokerRefusals.owner);
    expect(JSON.stringify(stopped)).toContain("probeBrokerRefusals");
    await close(silent.attempt);
  }, SEAM_TEST_MS);

  test.if(ready)("its instruments read the composed FROZEN host registry: no channel is a fact, never a missing implementation", async () => {
    const composition = compose();
    const session = { subject: { harness: "claude", driver: "claude-cli", mode: "stream", model: "selftest-model" }, challenge: "selftest" } as never;
    // An empty frozen registry is the definite fact "no host channel" (without one the
    // instrument would throw the W67-INT missing implementation).
    await expect(composition.instruments.hostChat!(session, { cardTag: "selftest" } as never)).resolves.toEqual({ channel: false });
    const unfrozen = createProductionInstruments({ hostIntegrations: new HostIntegrationRegistry() });
    const absent = await unfrozen.hostChat!(session, { cardTag: "selftest" } as never).then(() => undefined, (error: unknown) => error);
    expect(isInstrumentSourceUnavailable(absent) && (absent as { absence: { owner: string } }).absence.owner).toBe("W67-INT");
  });

  test.if(ready)("its seams, callbacks and exercisers cannot be replaced after minting", () => {
    const composition = compose();
    const forged = async () => { throw new Error("a substituted double"); };
    expect(() => { (composition.trusted as { provisioningSnapshot: unknown }).provisioningSnapshot = forged; }).toThrow(TypeError);
    expect(() => { (composition.gate3Seams as { confinement: unknown }).confinement = forged; }).toThrow(TypeError);
    expect(() => { (composition.gate2Options as { crossRunControls: unknown }).crossRunControls = forged; }).toThrow(TypeError);
    expect(() => { (composition.context as { daemonFactory: unknown }).daemonFactory = forged; }).toThrow(TypeError);
    expect(() => { (composition.context.exercisers!.dimensions as { model: unknown }).model = forged; }).toThrow(TypeError);
    expect(() => { (composition.instruments as { model: unknown }).model = forged; }).toThrow(TypeError);
    expect(composition.gate3Seams.confinement).not.toBe(forged);
  });

  test.if(ready)("is trusted, and the registry assembles every provider of both gates over it", () => {
    const composition = compose();
    expect(isTrustedComposition(composition)).toBe(true);
    const g2 = PHASE1_REGISTRY["GATE-2"].providers(composition);
    const g3 = PHASE1_REGISTRY["GATE-3"].providers(composition);
    // GATE-2: eight launch paths, runner-provisioning, the probe legs, the registry and the inventory.
    expect(g2.map((p) => p.name).filter((name) => name.endsWith("-launch-path"))).toHaveLength(8);
    expect(g2.map((p) => p.name)).toEqual(expect.arrayContaining(["runner-provisioning", "probe:", "registry", "inventory"]));
    expect(g2.every((p) => p.gate === "GATE-2")).toBe(true);
    // GATE-3: W6-X's legs, both rehearsals and the three detached-client legs.
    expect(g3.map((p) => p.name)).toEqual(expect.arrayContaining([
      "narrowed-grant-receiver", "narrowed-grant-os-denial", "git-admin-denied", "cross-run-denials", "writers-two-harnesses",
      "negative-writers", "interrupt-race-resumers", "exact-two-commit-merge", "cross-model-live", "same-family-rejected-live",
      "commit-service-rehearsal", "cross-model-rehearsal", "detached-client-cli", "detached-client-mcp", "detached-client-library",
    ]));
    expect(g3.every((p) => p.gate === "GATE-3")).toBe(true);
    // The context carries the trusted runner tuple's policy, and ONE launcher serves everything.
    expect(composition.context.policy).toBe(composition.trusted.runnerTuple(composition.revision).policy);
    expect(composition.context.launcherFactory()).toBe(composition.boundary.launcher);
  });

  test.if(ready)("binds its provisioning snapshot to its own revision only", () => {
    const composition = compose();
    expect(() => composition.trusted.provisioningSnapshot("f".repeat(40))).toThrow(/bound to/);
  });

  // The composition's daemon scope registry roots come from the launcher-owned trusted creator,
  // never a plain mkdir: read NATIVELY (an independent descriptor read through the platform's
  // own access-control API, by SID), each is protected (no inherited entry), owned by the runner
  // account, and its only entries allow SYSTEM, Administrators and the runner account — before
  // any establishment.
  test.if(ready && process.platform === "win32")("its daemon scope registry roots carry the trusted native layout before any establishment", async () => {
    const composition = compose();
    const { readdirSync, statSync } = await import("node:fs");
    const scope = `layout-${process.pid}-${Date.now()}`;
    const { daemon } = await composition.context.daemonFactory({ gate: "GATE-2", scope });
    try {
      const daemons = path.join(composition.workRoot, "suites", "gate-2", composition.revision, "daemons");
      const created = readdirSync(daemons).filter((name) => name.startsWith(`${scope}-`));
      expect(created).toHaveLength(1);
      const root = path.join(daemons, created[0]!, "runs");
      expect(statSync(root).isDirectory()).toBe(true);
      const script = [
        "$acl = [System.IO.FileSystemAclExtensions]::GetAccessControl([System.IO.DirectoryInfo]::new($env:AFW_LAYOUT_TARGET))",
        "$sid = [System.Security.Principal.SecurityIdentifier]",
        "'owner=' + $acl.GetOwner($sid).Value",
        "'protected=' + $acl.AreAccessRulesProtected",
        "'runner=' + [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
        "foreach ($r in $acl.GetAccessRules($true, $true, $sid)) { 'rule=' + $r.IdentityReference.Value + '|' + $r.AccessControlType + '|' + $r.IsInherited }",
      ].join("; ");
      const read = Bun.spawnSync(["pwsh", "-NoProfile", "-NonInteractive", "-Command", script],
        { env: { ...process.env, AFW_LAYOUT_TARGET: root }, stdout: "pipe", stderr: "pipe" });
      expect(read.exitCode).toBe(0);
      const lines = new TextDecoder().decode(read.stdout).split(/\r?\n/).filter(Boolean);
      const value = (key: string) => lines.find((line) => line.startsWith(`${key}=`))?.slice(key.length + 1);
      const runner = value("runner")!;
      expect(runner).toMatch(/^S-1-5-21-/);
      expect(value("protected")).toBe("True");
      expect(value("owner")).toBe(runner);
      const rules = lines.filter((line) => line.startsWith("rule=")).map((line) => line.slice(5).split("|"));
      expect(rules.length).toBeGreaterThan(0);
      for (const [identity, type, inherited] of rules) {
        expect({ identity, type, inherited }).toMatchObject({ type: "Allow", inherited: "False" });
        expect(["S-1-5-18", "S-1-5-32-544", runner]).toContain(identity!);
      }
      expect(new Set(rules.map(([identity]) => identity))).toEqual(new Set(["S-1-5-18", "S-1-5-32-544", runner]));
    } finally {
      await daemon.close();
    }
  }, CAPTURE_TEST_MS);

  test.if(ready)("never composes a GATE-3 daemon outside a scratch scene repository", async () => {
    const composition = compose();
    await expect(composition.context.daemonFactory({ gate: "GATE-3", scope: "no-scene" })).rejects.toThrow(/scratch scene repository/);
    await expect(composition.context.daemonFactory({
      gate: "GATE-3", scope: "project", options: { repoDir: composition.repoRoot, workRoot: path.join(composition.workRoot, "tmp") },
    })).rejects.toThrow(/physically inside the GATE-3 scenes directory/);
    // A sibling of `scenes/` under the same GATE-3 evidence directory is refused too, and so
    // is a directory inside `scenes/` that is a junction to somewhere else.
    const { mkdirSync, mkdtempSync, rmSync, symlinkSync } = await import("node:fs");
    const gate3 = path.join(composition.workRoot, "suites", "gate-3", composition.revision);
    const sibling = path.join(gate3, "not-scenes");
    const scenes = path.join(gate3, "scenes");
    mkdirSync(sibling, { recursive: true });
    mkdirSync(scenes, { recursive: true });
    // Never assume a pre-existing `tmp` (a fresh runner starts from an empty work root).
    const scratch = path.join(composition.workRoot, "tmp");
    mkdirSync(scratch, { recursive: true });
    const outside = mkdtempSync(path.join(scratch, "afw-escape-"));
    const link = path.join(scenes, `escape-${process.pid}`);
    try {
      await expect(composition.context.daemonFactory({
        gate: "GATE-3", scope: "sibling", options: { repoDir: sibling, workRoot: sibling },
      })).rejects.toThrow(/physically inside the GATE-3 scenes directory/);
      symlinkSync(outside, link, "junction");
      await expect(composition.context.daemonFactory({
        gate: "GATE-3", scope: "junction", options: { repoDir: link, workRoot: link },
      })).rejects.toThrow(/physically inside the GATE-3 scenes directory/);
    } finally {
      rmSync(link, { recursive: false, force: true });
      rmSync(outside, { recursive: true, force: true });
      rmSync(sibling, { recursive: true, force: true });
    }
  });

  // The live seams are COMPOSED (the supervisor's probe run control, the boundary's receivers,
  // the launcher's seals, the git-admin seal, the production race children). On a runner
  // without the provisioned OS envelope every one of them refuses before measuring, sealing
  // or recording anything, and none accepts a stand-in.
  test.if(ready)("the GATE-2 cross-run controls refuse an attempt the composition's probe session factory did not open", async () => {
    const composition = compose();
    // A look-alike attempt with two workers (a rehearsal or substituted attempt) has no supervisor run control.
    await expect(composition.gate2Options.crossRunControls!({ workers: [{}, {}], runStore: "runs" } as never))
      .rejects.toThrow(/no supervisor-side run control/);
  });

  test.if(ready)("the confinement seam runs only the two OS-only legs, each bound to this revision's OS control attempt", async () => {
    const composition = compose();
    const confinement = composition.gate3Seams.confinement!;
    const attempt = { revision: composition.revision, nonce: "self-test", workerIds: ["self-test-a", "self-test-b"] as const };
    await expect(confinement(composition.context, "narrowed-grant-os-denial", undefined, attempt)).rejects.toThrow(/only the two OS-only legs/);
    await expect(confinement(composition.context, "git-admin-denied", undefined)).rejects.toThrow(/OS control attempt bound to this revision/);
    await expect(confinement(composition.context, "git-admin-denied", undefined, { ...attempt, revision: "f".repeat(40) }))
      .rejects.toThrow(/OS control attempt bound to this revision/);
  });

  // Both OS-only legs are COMPOSED (cross-run-denials: the OS control attempt's own run control,
  // the receivers with the registry controls and the launcher's cross-run seal; git-admin-denied:
  // the git-admin seal). Without the provisioned OS envelope each refuses naming the missing
  // items, and creates nothing.
  for (const leg of ["cross-run-denials", "git-admin-denied"] as const) {
    test.if(ready)(`${leg} refuses without the provisioned OS envelope, naming the missing items, and creates nothing`, async () => {
      const composition = compose();
      const { existsSync, readdirSync } = await import("node:fs");
      const scenes = path.join(composition.workRoot, "suites", "gate-3", composition.revision, "scenes");
      const listing = () => existsSync(scenes) ? readdirSync(scenes).filter((name) => name.startsWith("os-control-")).sort() : [];
      const before = listing();
      const attempt = { revision: composition.revision, nonce: "self-test", workerIds: ["self-test-a", "self-test-b"] as const };
      if (composition.boundary.launcher.provisioned()) return; // a provisioned runner establishes for real; this is the unprovisioned refusal
      const refusal = composition.gate3Seams.confinement!(composition.context, leg, undefined, attempt);
      await expect(refusal).rejects.toThrow(/provisioned OS envelope is missing/);
      await refusal.catch((error: Error) => expect(error.message).not.toContain("needs-W6-WIRE-C"));
      // No scene, repository or worker was created, and no seal or record was produced.
      expect(listing()).toEqual(before);
    }, CAPTURE_TEST_MS);
  }

  // The OS control attempt's run control is built only over the two LIVE launcher
  // establishments of ONE attempt whose runs are entries of the given daemon scope's registry.
  // This runner cannot establish a live confinement, so the negatives here use non-live
  // parties: a probe attempt's two workers (as the probe session hands them out) and a foreign
  // scope are refused at construction. The live-issuance negatives (two workers of different
  // attempts, the same worker twice, a run outside the scope) are W6-WIRE-C's
  // (packages/workflow/test/wire-c-probe.test.ts).
  test("the OS control run control refuses a probe attempt's workers and a foreign scope at construction", async () => {
    const { osControlRunControlChannel } = await import("@afw/workflow");
    const probeWorkers = [
      { confinement: { spawn: {}, receipts: {} }, runId: "probe-run-a" },
      { confinement: { spawn: {}, receipts: {} }, runId: "probe-run-b" },
    ] as never;
    expect(() => osControlRunControlChannel(probeWorkers, path.join(resolvedRepoRoot(), "no-such-scope"))).toThrow(/no live launcher issuance/);
    const foreign = path.join(path.parse(resolvedRepoRoot()).root, "foreign-scope");
    expect(() => osControlRunControlChannel(probeWorkers, foreign)).toThrow();
    expect(() => osControlRunControlChannel([probeWorkers[0]] as never, foreign)).toThrow(/exactly two runs/);
  });

  test.if(ready)("the race seam is a minted PRODUCTION race child running the wiring's own entry, never the rehearsal child", async () => {
    const composition = compose();
    const { productionRaceRefusal, productionRaceChildren, rehearsalRaceChildren, REHEARSAL_RACE_CHILD } = await import("./gate3/race.ts");
    const race = composition.gate3Seams.race!;
    expect(productionRaceRefusal(race)).toBeUndefined();
    expect(race.entry).toBe(PHASE1_RACE_CHILD_ENTRY);
    expect(productionRaceRefusal(rehearsalRaceChildren())).toMatch(/refuses a rehearsal race child/);
    expect(() => productionRaceChildren({ entry: REHEARSAL_RACE_CHILD })).toThrow(/never a production race child/);
  });

  test.if(ready)("the race child entry refuses any revision but the clean HEAD (exit 2, nothing composed)", async () => {
    const child = Bun.spawn([process.execPath, PHASE1_RACE_CHILD_ENTRY], {
      stdin: "pipe", stdout: "pipe", stderr: "pipe",
      env: { ...process.env, [PHASE1_RACE_REVISION_ENV]: "0".repeat(40) },
    });
    child.stdin.end();
    const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(code).toBe(2);
    expect(err).toContain("phase1 race child:");
  }, SPAWN_TEST_MS);

  // Round 32 (decision D17 item 10; review finding TR-F03): every production path that selects on a GATE-2 summary is bound
  // to this gate invocation. The composition keeps the binding of the summary OBJECT its GATE-2 run returned (`mintGate2`,
  // over the contract's `runGate2ForInvocation`); the GATE-3 module binds route evidence and hands the contract that binding
  // only for that object, refusing anything else before any provider runs, and the race children receive the digest of
  // the summary it bound. (The contract's own refusal under a binding, over a verifiable summary, is pinned in
  // tests/gate/run-gate-phase1.test.ts.)
  test.if(ready)("the composition binds only the GATE-2 summary this invocation minted: an earlier run's, a copy, a re-read and a changed one are refused before any GATE-3 provider runs and hand a race child nothing", async () => {
    const composition = compose();
    const summaryOf = (tag: string) => ({ revision: composition.revision, evidenceRoot: `gate-2/${composition.revision}`, drivers: {},
      registry: { tag }, registryPath: "registry.json", provisioning: {}, declaration: { items: [], harnesses: [] }, routeInventory: {} }) as never;
    const gate2Run = (summary: unknown) => async () => ({ result: { id: "GATE-2", outcome: "unsupported", evidenceLevel: "local-verified", legs: [] },
      summary }) as never;
    const refusedEverywhere = async (label: string, summary: unknown) => {
      expect({ label, bind: (() => { try { composition.bindGate2Summary(summary as never); return "bound"; } catch (error) { return (error as Error).message; } })() })
        .toEqual({ label, bind: GATE2_NOT_THIS_INVOCATION });
      expect({ label, handoff: composition.gate2Handoff() }).toEqual({ label, handoff: undefined });
      expect(() => composition.gate2Invocation(summary as never)).toThrow(GATE2_NOT_THIS_INVOCATION);
      // The GATE-3 module refuses at its first step, before any provider (or daemon, or paid work) runs.
      await expect(PHASE1_REGISTRY["GATE-3"].run(composition, summary as never)).rejects.toThrow(GATE2_NOT_THIS_INVOCATION);
      expect({ label, handoff: composition.gate2Handoff() }).toEqual({ label, handoff: undefined });
    };
    // Nothing minted yet.
    await refusedEverywhere("a summary before any GATE-2 run", summaryOf("unminted"));
    // An earlier invocation's run, then this invocation's.
    const earlier = summaryOf("earlier");
    expect((await composition.mintGate2(gate2Run(earlier))).summary).toBe(earlier);
    const current = summaryOf("current");
    expect((await composition.mintGate2(gate2Run(current))).summary).toBe(current);
    composition.bindGate2Summary(current);
    expect(composition.gate2Handoff()).toBe(gate2SummaryHandoffDigest(current));
    expect(phase1RaceChildEnvironment(composition.revision, composition.gate2Handoff())[PHASE1_RACE_GATE2_DIGEST_ENV])
      .toBe(gate2SummaryHandoffDigest(current));
    expect(typeof composition.gate2Invocation(current)).toBe("object");
    await refusedEverywhere("an earlier run's same-revision summary", earlier);
    composition.bindGate2Summary(current);
    await refusedEverywhere("a copy of this invocation's summary", structuredClone(current));
    composition.bindGate2Summary(current);
    await refusedEverywhere("this invocation's summary as re-read from its JSON file", JSON.parse(JSON.stringify(current)));
    // A summary changed in place after minting.
    const changed = summaryOf("changed") as { registry: { tag: string } };
    await composition.mintGate2(gate2Run(changed));
    changed.registry.tag = "changed after minting";
    await refusedEverywhere("a summary changed after minting", changed);
    // Only a race child binds a handed summary: the parent never binds a re-read through that path.
    expect(() => composition.bindHandedGate2Summary(() => JSON.parse(JSON.stringify(current)), gate2SummaryHandoffDigest(current)))
      .toThrow(/only a race child/);
    expect(composition.gate2Handoff()).toBeUndefined();
  }, CAPTURE_TEST_MS);

  // Across the race's process boundary the binding cannot travel; the digest of the summary the parent minted and bound
  // does (`AFW_PHASE1_GATE2_SUMMARY_DIGEST`). A child given another digest, or none, binds no route evidence.
  test.if(ready)("a race child given another GATE-2 summary digest, or none, binds no route evidence and says why", async () => {
    const head = readGitSourceState(resolvedRepoRoot()).head!;
    const spawnChild = async (digest: string | undefined) => {
      const env: Record<string, string | undefined> = { ...process.env, [PHASE1_RACE_REVISION_ENV]: head };
      if (digest === undefined) delete env[PHASE1_RACE_GATE2_DIGEST_ENV];
      else env[PHASE1_RACE_GATE2_DIGEST_ENV] = digest;
      const child = Bun.spawn([process.execPath, PHASE1_RACE_CHILD_ENTRY], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env });
      child.stdin.end();
      const [, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      return err;
    };
    expect(await spawnChild("sha-256:" + "1".repeat(64)))
      .toContain("phase1 race child: the GATE-2 summary on disk is not the one the parent minted and bound (no route evidence is bound)");
    expect(await spawnChild(undefined)).toContain("phase1 race child: no GATE-2 summary digest was handed over (no route evidence is bound)");
  }, RACE_CHILD_TEST_MS);

  test.if(ready)("the live OS-denial control binds to the launcher's own observation reader (none for an unknown issuance)", async () => {
    const composition = compose();
    const { NEEDS_CONTROL_OBSERVATION, realOsDenialHost, runOsDenialControl } = await import("./gate3/os-denial.ts");
    const observationOf = composition.gate3Seams.controlObservationOf;
    expect(typeof observationOf).toBe("function");
    // No durable issuance carries this digest, so no observation body can be returned for it.
    expect(observationOf!("sha-256:" + "0".repeat(64))).toBeUndefined();
    expect(observationOf!("not-a-digest")).toBeUndefined();
    // With the seam composed the control no longer stops on its missing piece: it proceeds to
    // compose the confined daemon (refused here, so nothing is dispatched).
    const route = { driver: "claude-cli", route: "stream", subject: { mode: "stream" } } as never;
    let composed = 0;
    const host = realOsDenialHost({ ...composition.context, daemonFactory: async () => { composed++; throw new Error("never composed"); } },
      route, observationOf);
    const outcome = runOsDenialControl(host);
    await expect(outcome).rejects.toThrow("never composed");
    await outcome.catch((error: Error) => expect(error.message).not.toContain(NEEDS_CONTROL_OBSERVATION));
    expect(composed).toBe(1);
  }, CAPTURE_TEST_MS);
});

describe("the operator's trusted model table (shared by the daemon entry and the gate wiring)", () => {
  const hasWorkRoot = Boolean(process.env.AFW_WORK_ROOT);
  test.if(hasWorkRoot)("absent is empty; a known family is read; a malformed table or an unknown family fails closed", async () => {
    const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
    const { readOperatorModelTable, operatorModelTablePath, MODEL_TABLE_FORMAT } = await import("../../packages/cli/src/cli.ts");
    const base = path.join(resolvedWorkRoot(), "tmp");
    mkdirSync(base, { recursive: true });
    const root = mkdtempSync(path.join(base, "afw-model-table-"));
    try {
      expect(readOperatorModelTable(root)).toEqual({});
      mkdirSync(path.dirname(operatorModelTablePath(root)), { recursive: true });
      const write = (value: unknown) => writeFileSync(operatorModelTablePath(root), JSON.stringify(value));
      write({ format: MODEL_TABLE_FORMAT, models: { "model-a": "anthropic", "model-b": "openai" } });
      expect(readOperatorModelTable(root)).toEqual({ "model-a": "anthropic", "model-b": "openai" });
      write({ format: MODEL_TABLE_FORMAT, models: { "model-a": "no-such-family" } });
      expect(() => readOperatorModelTable(root)).toThrow(/unknown family/);
      write({ format: MODEL_TABLE_FORMAT, models: {}, extra: true });
      expect(() => readOperatorModelTable(root)).toThrow(/must be/);
      write({ models: { "model-a": "anthropic" } });
      expect(() => readOperatorModelTable(root)).toThrow(/must be/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.if(hasWorkRoot)("the generic ACP peer: absent is none; a configured fallback peer is read; anything else fails closed", async () => {
    const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
    const { readOperatorAcpGenericPeer, operatorAcpGenericPeerPath, ACP_GENERIC_PEER_FORMAT } = await import("../../packages/cli/src/cli.ts");
    const { FALLBACK_ACP_PEERS } = await import("../../packages/cli/src/acp-transport.ts");
    const base = path.join(resolvedWorkRoot(), "tmp");
    mkdirSync(base, { recursive: true });
    const root = mkdtempSync(path.join(base, "afw-acp-peer-"));
    try {
      expect(readOperatorAcpGenericPeer(root)).toBeUndefined();
      mkdirSync(path.dirname(operatorAcpGenericPeerPath(root)), { recursive: true });
      const write = (value: unknown) => writeFileSync(operatorAcpGenericPeerPath(root), JSON.stringify(value));
      const known = Object.keys(FALLBACK_ACP_PEERS)[0]!;
      write({ format: ACP_GENERIC_PEER_FORMAT, peer: known });
      expect(readOperatorAcpGenericPeer(root)).toBe(known as never);
      write({ format: ACP_GENERIC_PEER_FORMAT, peer: "no-such-peer" });
      expect(() => readOperatorAcpGenericPeer(root)).toThrow();
      write({ peer: known });
      expect(() => readOperatorAcpGenericPeer(root)).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the Phase-1 import graph stays clear of offline fixtures, doubles and rehearsals", () => {
  const roots = [
    "tests/acceptance/run.ts", "scripts/gate.ts", "tests/acceptance/lib/phase1-wiring.ts", "tests/acceptance/gates/gate-2-probes.ts",
    "tests/acceptance/gates/gate-3-cross-harness.ts", "tests/acceptance/lib/phase1-race-child.ts", "packages/cli/src/cli.ts",
  ];
  const rehearsal = (file: string) => file.startsWith("tests/acceptance/gate3/rehearsal/");
  // No production GATE-3 module reaches a rehearsal module any more (the shared scene and
  // hermetic-git helpers live in `gate3/scene.ts` and `gate3/scene-git.ts`): the ratchet is
  // empty, and ANY flagged edge fails this test.
  const KNOWN_REHEARSAL_HELPER_EDGES: string[] = [];

  test("the walker follows static runtime edges only and names fixture modules", async () => {
    const { isFixtureModule, staticSpecifiers } = await import("./lib/import-graph.ts");
    const source = [
      `// a comment naming tests/acceptance/** must not hide the imports below`,
      `import a from "./a.ts";`, `import type { B } from "./b.ts";`, `export { c } from "./c.ts";`, `export type { D } from "./d.ts";`,
      `import "./e.ts";`, `const f = await import("./f.ts");`, `// import g from "./g.ts";`, `/* import h from "./h.ts"; */`,
      `const s = 'import x from "./x.ts"';`, `const r = require("./r.ts");`, `export const used = [a, s, f, r];`,
    ].join("\n");
    expect(staticSpecifiers(source)).toEqual(["./a.ts", "./c.ts", "./e.ts"]);
    // Workspace packages resolve through their own `exports` (conditional entries included).
    const { walkImportGraph } = await import("./lib/import-graph.ts");
    expect(walkImportGraph(resolvedRepoRoot(), ["tests/gate/attestation.test.ts"], () => true))
      .toContainEqual({ from: "tests/gate/attestation.test.ts", to: "packages/schemas/src/index.ts" });
    for (const file of ["packages/workflow/test/_boundary-doubles.ts", "tests/acceptance/lib/offline-provider.ts", "a/fake.ts", "a/stub-x.ts",
      "tests/acceptance/gate2/selftest/rehearsal.ts", "tests/acceptance/gate3/rehearsal/host.ts", "a/double.ts"]) {
      expect(isFixtureModule(file)).toBe(true);
    }
    for (const file of ["tests/acceptance/lib/phase1-wiring.ts", "packages/workflow/src/daemon.ts"]) expect(isFixtureModule(file)).toBe(false);
  });

  test("no offline fixture, double, stub or rehearsal module is reachable outside the explicit boundaries", async () => {
    const { isFixtureModule, walkImportGraph } = await import("./lib/import-graph.ts");
    const edges = walkImportGraph(resolvedRepoRoot(), roots, (edge) => rehearsal(edge.to));
    expect(edges.length).toBeGreaterThan(100);
    // The Phase-0 gates (and their offline fixtures and capability probe) load only on the
    // Phase-0 path; the GATE-1 fixture table only behind the runner's explicit dynamic
    // GATE-1 boundary (`import("../conformance/runtime/run.ts")` in `run.ts`).
    expect(edges.filter((edge) => edge.to.startsWith("tests/acceptance/gates/g-") || edge.to === "tests/acceptance/probe-capabilities.ts")).toEqual([]);
    expect(edges.filter((edge) => edge.to.startsWith("tests/conformance/"))).toEqual([]);
    // W6-X's rehearsal legs (`gate3/providers.ts`) are the one boundary allowed to reach the
    // rehearsal modules; the rehearsal race child is reachable only through them.
    const flagged = edges.filter((edge) => isFixtureModule(edge.to) && !(edge.from === "tests/acceptance/gate3/providers.ts" && rehearsal(edge.to)));
    expect([...new Set(flagged.map((edge) => `${edge.from} -> ${edge.to}`))].sort()).toEqual(KNOWN_REHEARSAL_HELPER_EDGES);
  });
});
