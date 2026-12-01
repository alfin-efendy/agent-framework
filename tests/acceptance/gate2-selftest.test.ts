// Offline self-tests of the GATE-2 engine (plan phase-1-wave-6-7 sections 2, 4 W6-PROBE
// and 5; spec 12, 14, 15). Run with:
//   bun test '--path-ignore-patterns=**/node_modules/**' ./tests/acceptance/gate2-selftest.test.ts
//
// Everything here is offline and runs on Windows and Linux. The exercised path is a
// REHEARSAL through a real `OsBoundaryLauncher` over test backends (see
// `gate2/selftest/rehearsal.ts`): it proves the engine's session, assembly, derivation and
// registry wiring and NEVER counts as evidence. Each evaluator negative is paired with its
// known-good baseline, so the failure is caused by the mutation alone.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import {
  canonicalJson,
  evidenceDigest,
  harnessItems,
  HARNESS_IDS,
  launchPathLeg,
  PHASE1_DRIVER_IDS,
  pinChecks,
  probeLeg,
  REGISTRY_LEG,
  RUNNER_PROVISIONING_LEG,
  verifyCapabilityEvidence,
  verifyRouteEvidence,
  type Phase1DriverId,
  type ProbeReport,
  type ProvisioningItemId,
  type RouteEnumerator,
} from "@afw/schemas";
import { OsBoundaryLauncher, PooledIdentitySource, readLauncherIssuance } from "@afw/workflow";
import { collectLegs, gateEvidenceDir, type Gate2Summary, type LegProvider, type Phase1Leg } from "./lib/phase1.ts";
import { repoRoot, resolveWorkRoot } from "../../scripts/env-bootstrap.ts";
import { carriesMachinePath } from "./gate2/paths.ts";
import {
  createGate2Providers,
  deriveCapabilityRecord,
  detectHarnessProvisioning,
  enumerateGate2Routes,
  evaluateGate2,
  evidenceOnDiskMatches,
  gate2Exit,
  gate2LegProviders,
  gate2Provisioning,
  gate2ResultOf,
  Gate2InputError,
  Gate2SummaryUnavailable,
  launchPathLegs,
  readGate2Summary,
  runGate2,
  runGate2Engine,
  trustedInputsOf,
  writeGate2Evidence,
  type Gate2EngineOptions,
  type Gate2EngineRun,
  type Gate2TrustedInputs,
} from "./gate2/index.ts";
import {
  cleanupSelftestEvidence,
  cloneSummary,
  committedPins,
  declarationOf,
  fakeHarnessHost,
  pinsWith,
  rebindReport,
  rowOf,
  runnerReport,
  selftestContext,
  TODAY_RUNNER_MISSING,
} from "./gate2/selftest/fixtures.ts";
import {
  cleanupRehearsalDirs,
  COMMITTED_OBSERVER,
  fakeBinary,
  productionDaemonFactory,
  recordingExercisers,
  RehearsalDriver,
  rehearsalDaemonFactory,
  rehearsalDir,
  rehearsalCrossRun,
  rehearsalLauncher,
  type ExerciserScript,
  type RehearsalRoute,
} from "./gate2/selftest/rehearsal.ts";
import { driverRouteEnumerator } from "../../packages/workflow/src/drivers/route-enumerator.ts";

const T = 60_000;
const INVENTORY_STUB: LegProvider = {
  gate: "GATE-2", kind: "deliverable", name: "inventory",
  // The required inventory leg belongs to the gate runner / Round C: stubbed EXPLICITLY here.
  provide: async () => [{ name: "inventory", kind: "deliverable", outcome: "pass" }],
};
/**
 * The rehearsal's ready route: the Codex app-server route, one of the routes the
 * boundary's no-model route-exercise registry covers (the bootstrap of a route without a
 * registered exercise fails closed before any process exists).
 */
const READY = "app-server";
const READY_ROUTE = { driver: "codex-exec" as const, route: READY };
/** The other Codex route: ready too (same requirements), but with no registered exercise. */
const UNREGISTERED = "exec";
const PINNED = { codex: { version: "0.9.1", model: "rehearsal-codex-model" }, pi: { version: "0.4.2", model: "rehearsal-pi-model" } };

afterAll(() => {
  cleanupSelftestEvidence();
  cleanupRehearsalDirs();
});

/**
 * A rehearsal context in which the Codex routes (and, with `withPi`, the Pi routes) are
 * ready to exercise: every runner item present, the harness installed at its pin, its
 * credential source established, both pins filled and live-spend consent granted (the
 * routes are paid; nothing is spent — the drivers are rehearsal doubles).
 */
function rehearsalSetup(options: {
  readonly factory?: "rehearsal" | "rehearsal-shared-grant" | "committed";
  readonly script?: ExerciserScript;
  readonly exercisers?: false;
  readonly declaration?: ReturnType<typeof declarationOf>;
  readonly withPi?: boolean;
  /** The size of the runner's worker-account pool (default 6). */
  readonly accounts?: number;
  /** Compose over a launcher with NO worker accounts (production then withholds every attempt). */
  readonly unprovisionedLauncher?: boolean;
} = {}) {
  const launcher = options.unprovisionedLauncher
    ? new OsBoundaryLauncher({ platform: "win32", identitySource: new PooledIdentitySource([]) })
    : rehearsalLauncher(options.factory === "committed" ? COMMITTED_OBSERVER : undefined, options.accounts);
  const routes: RehearsalRoute[] = [
    { driver: new RehearsalDriver("codex-exec", "0.0.0"), mode: READY, harness: "codex" },
    ...(options.withPi ? [{ driver: new RehearsalDriver("pi-rpc", "0.0.0"), mode: "pi --mode rpc", harness: "pi" }] : []),
  ];
  const scopes: string[] = [];
  const ctx = selftestContext({
    provisioning: runnerReport([]),
    liveSpend: true,
    pins: pinsWith(committedPins(), {
      harnesses: { codex: PINNED.codex.version, ...(options.withPi ? { pi: PINNED.pi.version } : {}) },
      models: { codex: PINNED.codex.model, ...(options.withPi ? { pi: PINNED.pi.model } : {}) },
    }),
    daemonFactory: rehearsalDaemonFactory({ routes, launcher, factory: options.factory ?? "rehearsal", scopes }),
    ...(options.exercisers === false ? {} : { exercisers: recordingExercisers(launcher, options.script) }),
    ...(options.declaration ? { declaration: options.declaration } : {}),
  });
  const host = fakeHarnessHost({
    installed: { codex: PINNED.codex.version, ...(options.withPi ? { pi: PINNED.pi.version } : {}) },
    binaries: { codex: fakeBinary("codex"), ...(options.withPi ? { pi: fakeBinary("pi") } : {}) },
    auth: options.withPi ? ["codex", "pi"] : ["codex"],
  });
  return { ctx, host, scopes, options: { harnessHost: host, crossRunControls: rehearsalCrossRun() } satisfies Gate2EngineOptions };
}

function legOf(legs: readonly Phase1Leg[], name: string): Phase1Leg {
  const leg = legs.find((l) => l.name === name);
  if (!leg) throw new Error(`no leg ${name}`);
  return leg;
}

// ---- Deliverable 1: route enumeration from the shipped tables ---------------------------

describe("route enumeration: every row comes from the shipped route tables", () => {
  test("each primary and each named fallback is its own row, primary first, for all eight drivers", () => {
    const inventory = enumerateGate2Routes({ routes: driverRouteEnumerator, revision: "r-enum" });
    const counts = Object.fromEntries(PHASE1_DRIVER_IDS.map((d) => [d, inventory.drivers[d].length]));
    expect(counts).toEqual({ "claude-cli": 1, "codex-exec": 2, "agy-cli": 1, opencode: 4, "pi-rpc": 3, hermes: 2, copilot: 1, "acp-generic": 4 });
    for (const driver of PHASE1_DRIVER_IDS) expect(inventory.drivers[driver].map((e) => e.primary)).toEqual(inventory.drivers[driver].map((_, i) => i === 0));
    expect(inventory.drivers["pi-rpc"].find((e) => e.route === "acp")?.requires.routeItems).toEqual(["route.pi-acp.peer"]);
    expect(inventory.drivers["acp-generic"].map((e) => e.route)).toEqual(["claude-agent-acp", "codex-acp", "agy-acp", "copilot-acp"]);
  });

  test("an absent enumerator is a failure, never zero routes", () => {
    expect(() => enumerateGate2Routes({ revision: "r-enum" })).toThrow(Gate2InputError);
  });

  test("an enumerator that lists no route for a driver, or a mislabelled row, fails", () => {
    const empty: RouteEnumerator = { listRoutes: (d) => d === "hermes" ? [] : driverRouteEnumerator.listRoutes(d) };
    expect(() => enumerateGate2Routes({ routes: empty, revision: "r-enum" })).toThrow(/lists no route/);
    const foreign: RouteEnumerator = { listRoutes: (d) => d === "copilot" ? driverRouteEnumerator.listRoutes("hermes") : driverRouteEnumerator.listRoutes(d) };
    expect(() => enumerateGate2Routes({ routes: foreign, revision: "r-enum" })).toThrow(/subject of driver/);
  });

  test("a GATE-2 run without an enumerator yields failing legs (never unsupported) and no summary", async () => {
    const { routes: _absent, ...rest } = selftestContext();
    const ctx = rest as typeof rest & { routes?: never };
    let caught: unknown;
    try {
      await runGate2(ctx, { extraProviders: [INVENTORY_STUB], options: { harnessHost: fakeHarnessHost() } });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Gate2SummaryUnavailable);
    const result = (caught as Gate2SummaryUnavailable).result;
    expect(result.outcome).toBe("fail");
    expect(result.legs.some((l) => l.outcome === "unsupported")).toBe(false);
    expect(result.legs.find((l) => l.name === "probe")?.reason).toContain("route enumerator is absent");
  }, T);
});

// ---- Deliverable 2: harness detection merged with the injected runner report ------------

describe("prerequisite detection: harness side + injected runner report + declaration", () => {
  const pins = pinsWith(committedPins(), { harnesses: { codex: "0.9.1" } });

  test("installed needs PATH AND the pinned version; auth needs an established source; pins, routes and consent are detected", () => {
    const host = fakeHarnessHost({
      installed: { claude: pins.harnesses.claude!, codex: "0.9.1", opencode: "9.9.9" },
      auth: ["claude"], acpPeer: true,
    });
    const report = detectHarnessProvisioning(host, pins, false);
    const present = new Map(report.checks.map((c) => [c.id, c.present]));
    expect(present.get("harness.claude.installed")).toBe(true);
    expect(present.get("harness.codex.installed")).toBe(true);
    expect(present.get("harness.opencode.installed")).toBe(false); // a different installed version is the pinned harness absent
    expect(report.checks.find((c) => c.id === "harness.opencode.installed")?.remediation).toContain("not the pinned version");
    expect(present.get("harness.agy.installed")).toBe(false);
    expect(present.get("harness.claude.auth")).toBe(true);
    expect(present.get("harness.codex.auth")).toBe(false);
    expect(present.get("harness.codex.version-pinned")).toBe(true);
    expect(present.get("harness.claude.model-pinned")).toBe(pins.models.claude !== null);
    expect(present.get("route.pi-acp.peer")).toBe(false);
    expect(present.get("route.acp-generic.peer")).toBe(true);
    expect(present.get("route.opencode-free-model.reachable")).toBe(false);
    expect(present.get("operator.live-spend-consent")).toBe(false);
    expect(detectHarnessProvisioning(host, pins, true).checks.find((c) => c.id === "operator.live-spend-consent")?.present).toBe(true);
    // Every harness, route and operator item is covered; no OS item is detected here.
    expect(report.checks.some((c) => c.id.startsWith("os."))).toBe(false);
    expect(report.checks).toHaveLength(HARNESS_IDS.length * 2 + pinChecks(pins).length + 5);
    for (const harness of HARNESS_IDS) {
      if (!Object.hasOwn(pins.harnesses, harness)) continue; // a harness without a pin slot at this revision
      for (const id of harnessItems(harness)) expect(present.has(id)).toBe(true);
    }
    // No remediation names a machine path (the work root or the repository) or a credential source value.
    for (const c of report.checks) {
      expect(carriesMachinePath(c.remediation ?? "", { workRoot: resolveWorkRoot().workRoot, repoRoot: repoRoot() })).toBe(false);
      expect(c.remediation ?? "").not.toContain("AFW_OFFLINE_");
    }
  });

  test("a version that only shares a prefix with the pin is not the pinned harness", () => {
    const host = fakeHarnessHost({ installed: { claude: `${pins.harnesses.claude}0` } });
    expect(detectHarnessProvisioning(host, pins, false).checks.find((c) => c.id === "harness.claude.installed")?.present).toBe(false);
  });

  test("the merged snapshot covers the whole vocabulary; contradictory or incomplete detection THROWS (never unsupported)", () => {
    const harness = detectHarnessProvisioning(fakeHarnessHost(), pins, false);
    const bound = gate2Provisioning(runnerReport(TODAY_RUNNER_MISSING), harness, declarationOf(["claude"]));
    expect(bound.snapshot.declaration.harnesses).toEqual(["claude"]);
    expect(bound.snapshot.detection.filter((d) => !d.present).slice(0, 5).map((d) => d.id)).toEqual([...TODAY_RUNNER_MISSING]);
    const contradictory = { checks: [...runnerReport([]).checks, { id: "harness.claude.installed" as ProvisioningItemId, present: true }] };
    expect(() => gate2Provisioning(contradictory, harness, declarationOf([]))).toThrow(/contradictory/);
    const incomplete = { checks: runnerReport([]).checks.filter((c) => c.id !== "os.worker-sids") };
    expect(() => gate2Provisioning(incomplete, harness, declarationOf([]))).toThrow(/omits os\.worker-sids/);
  });

  test("an engine run over an incomplete runner report fails every leg (a missing detector never surfaces as unsupported)", async () => {
    const ctx = selftestContext({ provisioning: { checks: [] } });
    const set = createGate2Providers({ harnessHost: fakeHarnessHost() });
    const legs = await collectLegs("GATE-2", set.providers, ctx);
    expect(legs.length).toBeGreaterThan(0);
    expect(legs.every((l) => l.outcome === "fail")).toBe(true);
    expect(legs[0]!.reason).toContain("incomplete");
  }, T);
});

// ---- Today's runner: every route unavailable, deliverables pass, GATE-2 unsupported (exit 3) ----

describe("today's runner: os.* missing — every route unavailable, GATE-2 unsupported, exit 3", () => {
  let run: Gate2EngineRun;
  let trusted: Gate2TrustedInputs;
  let gate: Awaited<ReturnType<typeof runGate2>>;
  const scopes: string[] = [];

  beforeAll(async () => {
    const ctx = selftestContext({
      daemonFactory: async (request) => { scopes.push(request.scope); return productionDaemonFactory(request); },
    });
    const host = fakeHarnessHost({
      installed: { claude: committedPins().harnesses.claude!, codex: "0.9.1", opencode: committedPins().harnesses.opencode! },
      binaries: { claude: fakeBinary("claude"), codex: fakeBinary("codex"), opencode: fakeBinary("opencode") },
      auth: ["claude", "codex", "opencode"],
    });
    const set = createGate2Providers({ harnessHost: host });
    const legs = await collectLegs("GATE-2", [...set.providers, INVENTORY_STUB], ctx);
    const shared = await set.evaluated(ctx);
    run = shared.run;
    trusted = shared.trusted;
    const names = new Set(shared.evaluation.legs.map((l) => l.name));
    gate = { summary: run.summary, result: gate2ResultOf({ ...shared.evaluation, legs: legs.filter((l) => names.has(l.name)) }, trusted,
      legs.filter((l) => !names.has(l.name))) };
  }, T);

  test("every shipped route is unavailable, naming the missing os.* items first, then any harness/route/operator items", () => {
    let rows = 0;
    for (const driver of PHASE1_DRIVER_IDS) {
      for (const route of run.summary.drivers[driver].routes) {
        rows++;
        expect(route.outcome).toBe("unavailable");
        expect(route.prerequisites!.slice(0, 5)).toEqual([...TODAY_RUNNER_MISSING]);
        expect(route.prerequisites!.slice(5).some((id) => id.startsWith("os."))).toBe(false);
        expect(route.prerequisites!.slice(5).length).toBeGreaterThan(0);
        expect((route.report as Extract<ProbeReport, { outcome: "unavailable" }>).prerequisite.reason)
          .toBe(`missing prerequisites: ${route.prerequisites!.join(", ")}`);
        expect(route.record?.states.executionBoundary).toBe("unsupported");
      }
    }
    expect(rows).toBe(18);
    expect(scopes).toEqual(["launch-path"]); // no attempt was ever opened: nothing ran, nothing was spent
  });

  test("the eight launch-path deliverables pass; the registry has zero rows and passes; the runner leg is unsupported", () => {
    for (const driver of PHASE1_DRIVER_IDS) {
      expect(legOf(gate.result.legs, launchPathLeg(driver)).outcome).toBe("pass");
      expect(run.summary.drivers[driver].delivered).toBe(true);
    }
    expect(run.summary.registry.rows).toHaveLength(0);
    expect(legOf(gate.result.legs, REGISTRY_LEG).outcome).toBe("pass");
    const runner = legOf(gate.result.legs, RUNNER_PROVISIONING_LEG);
    expect(runner.outcome).toBe("unsupported");
    expect(runner.prerequisites).toEqual([...TODAY_RUNNER_MISSING]);
  });

  test("every probe leg is withheld on exactly its derived items; GATE-2 is unsupported and the exit is 3", () => {
    const probes = gate.result.legs.filter((l) => l.name.startsWith("probe:"));
    expect(probes).toHaveLength(18);
    for (const leg of probes) {
      expect(leg.outcome).toBe("unsupported");
      expect(leg.prerequisites!.slice(0, 5)).toEqual([...TODAY_RUNNER_MISSING]);
    }
    expect(gate.result.outcome).toBe("unsupported");
    expect(gate.result.legs.some((l) => l.outcome === "fail")).toBe(false);
    expect(gate2Exit(gate.result)).toBe(3);
  });

  test("the evidence layout is written under <AFW_WORK_ROOT>/suites/gate-2/<revision>/ and carries no machine path", () => {
    expect(run.printableEvidenceRoot).toBe(`<AFW_WORK_ROOT>/${gateEvidenceDir("gate-2", run.summary.revision)}`);
    const workRoot = resolveWorkRoot().workRoot;
    const root = path.join(workRoot, ...run.summary.evidenceRoot.split("/"));
    for (const file of ["summary.json", "provisioning.json", "route-inventory.json", "registry.json",
      "routes/claude-cli/stream/probe-report.json", "routes/claude-cli/stream/capability-record.json"]) {
      expect(existsSync(path.join(root, ...file.split("/")))).toBe(true);
    }
    expect(canonicalJson(readGate2Summary(workRoot, run.summary.revision))).toBe(canonicalJson(run.summary));
    expect(evidenceOnDiskMatches(workRoot, run.summary)).toBe(true);
    const walk = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
      const full = path.join(dir, name);
      return statSync(full).isDirectory() ? walk(full) : [full];
    });
    const variants = [workRoot, workRoot.replace(/\\/g, "/"), JSON.stringify(workRoot).slice(1, -1)];
    for (const file of walk(root)) {
      const text = readFileSync(file, "utf8");
      expect(text.endsWith("\n") && !text.includes("\r")).toBe(true);
      for (const variant of variants) expect(text.includes(variant)).toBe(false);
    }
    // A tampered artifact no longer matches the summary.
    const target = path.join(root, "routes", "claude-cli", "stream", "probe-report.json");
    writeFileSync(target, readFileSync(target, "utf8").replace("missing prerequisites", "missing prerequisite"));
    expect(evidenceOnDiskMatches(workRoot, run.summary)).toBe(false);
  });

  test("a declared harness that detection finds missing is a regression: failed reports and GATE-2 fails (exit 1)", async () => {
    const ctx = selftestContext({ declaration: declarationOf(["agy"]) });
    const result = await runGate2(ctx, { extraProviders: [INVENTORY_STUB], options: { harnessHost: fakeHarnessHost() } });
    const agy = result.summary.drivers["agy-cli"].routes[0]!;
    expect(agy.outcome).toBe("failed");
    expect(agy.record).toBeUndefined();
    expect((agy.report as Extract<ProbeReport, { outcome: "failed" }>).reason).toContain("declared item(s) missing (regression): harness.agy.");
    expect(legOf(result.result.legs, probeLeg("agy-cli", "stream")).outcome).toBe("fail");
    expect(result.result.outcome).toBe("fail");
    expect(gate2Exit(result.result)).toBe(1);
    // An undeclared absent harness on the same runner stays an honest, non-failing row.
    expect(result.summary.drivers.hermes.routes[0]!.outcome).toBe("unavailable");
  }, T);
});

// ---- Deliverables 3-5: the per-route session, assembly, derivation and registry ----------

describe("the per-route session through the probe-scoped daemon (offline rehearsal, never evidence)", () => {
  let run: Gate2EngineRun;
  let scopes: string[];

  beforeAll(async () => {
    const setup = rehearsalSetup();
    scopes = setup.scopes;
    run = await runGate2Engine(setup.ctx, setup.options);
  }, T);

  test("a ready route runs through the daemon factory, a verified attempt and every exerciser; the pair verifies", () => {
    const row = rowOf(run.summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(row.outcome).toBe("exercised");
    // Both ready Codex routes run through the daemon factory, in shipped-table order.
    expect(scopes).toEqual(["launch-path", `probe-codex-exec-${UNREGISTERED}`, `probe-codex-exec-${READY}`]);
    const report = row.report as Extract<ProbeReport, { outcome: "exercised" }>;
    expect(report.launch?.revision).toBe(run.summary.revision);
    expect(report.bootstrap?.launcherKind).toBe("production");
    // The very @afw/schemas verification the evaluator applies, against the launcher's DURABLE issuance.
    expect(() => verifyRouteEvidence(row, run.summary.revision, row.report, row.record,
      (digest) => readLauncherIssuance(digest, resolveWorkRoot().workRoot))).not.toThrow();
    expect(report.evidenceDigest).toBe(row.digest);
    expect(row.recordPath).toBe(`routes/codex-exec/${READY}/capability-record.json`);
    // The cross-run rows are the entries the engine's `crossRunControls` seam supplied to the session.
    const rows = (report.dimensions.executionBoundary as { value: { crossRunControlDenial: { workerIdentity: string; ownWorktreeAccess: string }[] } })
      .value.crossRunControlDenial;
    expect(rows.map((r) => r.workerIdentity)).toEqual(report.bootstrap!.workers.map((w) => w.workerIdentity));
    for (const r of rows) expect(report.receipts.some((receipt) => receipt.id === r.ownWorktreeAccess && receipt.action === "own-write")).toBe(true);
  });

  test("without the cross-run controls seam the execution boundary is not observed: FAILED, never exercised", async () => {
    const setup = rehearsalSetup();
    const row = rowOf((await runGate2Engine(setup.ctx, { harnessHost: setup.host })).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(row).toMatchObject({ outcome: "failed", report: { reason: expect.stringContaining("no two-worker cross-run controls") } });
  }, T);

  test("the record is DERIVED: states, observed values, witnesses and the report link are copied", () => {
    const row = rowOf(run.summary, READY_ROUTE.driver, READY_ROUTE.route);
    const report = row.report as Extract<ProbeReport, { outcome: "exercised" }>;
    const record = row.record!;
    expect(canonicalJson(record)).toBe(canonicalJson(deriveCapabilityRecord(report)));
    expect(record.probeReportRef).toEqual({ probeId: report.probeId, digest: report.evidenceDigest, revision: report.revision });
    for (const [dimension, entry] of Object.entries(report.dimensions)) expect(record.states[dimension as keyof typeof record.states]).toBe(entry.state);
    expect(record.structuredOutput).toBe("native");
    expect(record.model).toBe(report.subject.model);
    expect(canonicalJson(record.executionBoundary)).toBe(canonicalJson((report.dimensions.executionBoundary as { value: unknown }).value));
    expect(Object.keys(record.witnesses ?? {}).sort()).toEqual(["executionBoundary", "model", "structuredOutput"]);
    expect(() => verifyCapabilityEvidence(record, report)).not.toThrow();
    // Unavailable: the prerequisite state everywhere; failed: no record.
    const claude = rowOf(run.summary, "claude-cli", "stream");
    expect(new Set(Object.values(claude.record!.states))).toEqual(new Set([(claude.report as Extract<ProbeReport, { outcome: "unavailable" }>).prerequisite.state]));
    expect(claude.record!.witnesses).toBeUndefined();
    expect(deriveCapabilityRecord({ ...claude.report, outcome: "failed" } as unknown as ProbeReport)).toBeUndefined();
  });

  test("the registry rows are exactly the exercised report's tools with its subject and provenance", () => {
    const row = rowOf(run.summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(run.summary.registry.rows).toEqual([{ toolName: "afw_submit_result", parameters: [{ name: "value", type: "object", required: true }],
      subject: row.subject, provenance: { probe: row.probeId, revision: row.revision, digest: row.digest } }]);
  });

  test("the record derivation is the ONLY place the engine names the observed state", () => {
    const dir = path.join(import.meta.dir, "gate2");
    const sources = readdirSync(dir).filter((f) => f.endsWith(".ts")).map((f) => readFileSync(path.join(dir, f), "utf8"));
    const count = (text: string) => (text.match(/["'`]observed["'`]/g) ?? []).length;
    const total = sources.reduce((n, text) => n + count(text), 0);
    expect(total).toBeGreaterThan(0);
    expect(total).toBe(count(deriveCapabilityRecord.toString()));
  });

  test("a failed control yields a FAILED report carrying that control's receipt (no record, no registry row)", async () => {
    const setup = rehearsalSetup({ script: { failControl: "structuredOutput" } });
    const failed = rowOf((await runGate2Engine(setup.ctx, setup.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(failed.outcome).toBe("failed");
    const report = failed.report as Extract<ProbeReport, { outcome: "failed" }>;
    expect(report.failedControl).toMatchObject({ action: "accepted-native", outcome: "fail" });
    expect(failed.record).toBeUndefined();
  }, T);

  test("an exerciser that throws, or no exerciser set, is a FAILED report — never unsupported", async () => {
    const throwing = rehearsalSetup({ script: { throwIn: "model" } });
    const thrown = (await runGate2Engine(throwing.ctx, throwing.options)).summary;
    expect(rowOf(thrown, READY_ROUTE.driver, READY_ROUTE.route)).toMatchObject({ outcome: "failed",
      report: { reason: expect.stringContaining("an exerciser failed: the model exerciser could not reach its control") } });
    expect(thrown.registry.rows).toHaveLength(0);
    // Without an exerciser set no attempt is opened at all (no worker, no spend): the route fails up front.
    const none = rehearsalSetup({ exercisers: false });
    const summary = (await runGate2Engine(none.ctx, none.options)).summary;
    expect(rowOf(summary, READY_ROUTE.driver, READY_ROUTE.route)).toMatchObject({ outcome: "failed",
      report: { reason: expect.stringContaining("no GATE-2 exerciser set is injected") } });
    expect(none.scopes).toEqual(["launch-path"]);
  }, T);

  test("production withholding an attempt that detection found ready is a contradiction: FAILED", async () => {
    // Detection says every required item is present; the launcher has no worker account.
    const setup = rehearsalSetup({ unprovisionedLauncher: true });
    const row = rowOf((await runGate2Engine(setup.ctx, setup.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(row).toMatchObject({ outcome: "failed", report: { reason: expect.stringContaining(
      "withheld the attempt on os.worker-accounts although detection found every required item present") } });
  }, T);

  test("each attempt releases its leases: a runner with exactly two worker accounts exercises two routes in turn", async () => {
    const setup = rehearsalSetup({ withPi: true, accounts: 2 });
    const summary = (await runGate2Engine(setup.ctx, setup.options)).summary;
    expect([rowOf(summary, "codex-exec", READY).outcome, rowOf(summary, "pi-rpc", "rpc").outcome]).toEqual(["exercised", "exercised"]);
  }, T);

  test("evidence that does not verify is FAILED, never an exercised row (workers sharing one grant digest)", async () => {
    const setup = rehearsalSetup({ factory: "rehearsal-shared-grant" });
    const row = rowOf((await runGate2Engine(setup.ctx, setup.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(row.outcome).toBe("failed");
    expect((row.report as Extract<ProbeReport, { outcome: "failed" }>).reason).toContain("workers share grantDigest");
  }, T);

  test("through the COMMITTED createProbeScopedDaemon factory (distinct per-worker grants) a ready route is exercised and verifies", async () => {
    const setup = rehearsalSetup({ factory: "committed" });
    const run2 = await runGate2Engine(setup.ctx, setup.options);
    const row = rowOf(run2.summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(row.outcome).toBe("exercised");
    expect(() => verifyRouteEvidence(row, run2.summary.revision, row.report, row.record,
      (digest) => readLauncherIssuance(digest, resolveWorkRoot().workRoot))).not.toThrow();
    const report = row.report as Extract<ProbeReport, { outcome: "exercised" }>;
    expect(new Set(report.bootstrap!.workers.map((w) => w.grantDigest)).size).toBe(2);
    expect(report.bootstrap!.workers.map((w) => w.grant)).toEqual(["workspace-write", "read-only"]);
    expect(legOf(evaluateGate2(run2.summary, trustedInputsOf(setup.ctx, run2)).legs, probeLeg("codex-exec", READY)).outcome).toBe("pass");
    // The committed factory refuses a subject whose route is not the adapter's selected route.
    expect(rowOf(run2.summary, "codex-exec", UNREGISTERED)).toMatchObject({ outcome: "failed",
      report: { reason: expect.stringContaining("does not match the configured codex-exec adapter's selected route") } });
  }, T);

  test("a ready route with no registered no-model exercise fails its bootstrap: FAILED, never unsupported", () => {
    const row = rowOf(run.summary, "codex-exec", UNREGISTERED);
    expect(row.outcome).toBe("failed");
    expect(row.record).toBeUndefined();
    expect((row.report as Extract<ProbeReport, { outcome: "failed" }>).reason).toContain("has no registered no-model exercise");
  });

  test("every ready route with a registered exercise is exercised, across harnesses; each pair verifies and the registry holds each route's tools", async () => {
    const setup = rehearsalSetup({ withPi: true });
    const run2 = await runGate2Engine(setup.ctx, setup.options);
    const exercised = [rowOf(run2.summary, "codex-exec", READY), rowOf(run2.summary, "pi-rpc", "rpc")];
    expect(exercised.map((r) => r.outcome)).toEqual(["exercised", "exercised"]);
    // Ready without a registered exercise: failed; the Pi ACP route stays withheld on its peer.
    expect(rowOf(run2.summary, "pi-rpc", "json").outcome).toBe("failed");
    expect(rowOf(run2.summary, "pi-rpc", "acp")).toMatchObject({ outcome: "unavailable", prerequisites: ["route.pi-acp.peer"] });
    const challenges = new Set(exercised.map((r) => (r.report as Extract<ProbeReport, { outcome: "exercised" }>).launch!.attemptChallenge));
    expect(challenges.size).toBe(2);
    expect(run2.summary.registry.rows.map((r) => r.provenance.probe).sort()).toEqual(exercised.map((r) => r.probeId).sort());
    const evaluation = evaluateGate2(run2.summary, trustedInputsOf(setup.ctx, run2));
    for (const row of exercised) expect(legOf(evaluation.legs, probeLeg(row.driver, row.route)).outcome).toBe("pass");
    expect(legOf(evaluation.legs, REGISTRY_LEG).outcome).toBe("pass");
  }, T);

  test("the evidence writer refuses an artifact that carries a machine path", async () => {
    const run2 = await runGate2Engine(selftestContext(), { harnessHost: fakeHarnessHost() });
    const workRoot = resolveWorkRoot().workRoot;
    const tainted = cloneSummary(run2.summary);
    (tainted as { provisioning: unknown }).provisioning = { checks: [{ id: "os.windows-host", present: false, remediation: `see ${workRoot}` }] };
    expect(() => writeGate2Evidence({ workRoot, summary: tainted, snapshot: run2.snapshot, diagnostics: [] })).toThrow(/machine path/);
  }, T);

  test("exercised evidence carrying a machine path is refused (FAILED), never written", async () => {
    const setup = rehearsalSetup({ script: { tool: resolveWorkRoot().workRoot } });
    const row = rowOf((await runGate2Engine(setup.ctx, setup.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(row.outcome).toBe("failed");
    expect((row.report as Extract<ProbeReport, { outcome: "failed" }>).reason).toContain("machine path");
  }, T);
});

// ---- The evaluator FAILS on every known-bad summary (each against its good baseline) -----

describe("the GATE-2 evaluator rejects every known-bad input", () => {
  let good: Gate2Summary;
  let trusted: Gate2TrustedInputs;

  beforeAll(async () => {
    const setup = rehearsalSetup();
    const run = await runGate2Engine(setup.ctx, setup.options);
    good = run.summary;
    trusted = trustedInputsOf(setup.ctx, run);
  }, T);

  const evaluate = (summary: Gate2Summary, inputs: Gate2TrustedInputs = trusted) => evaluateGate2(summary, inputs);
  const outcomeOf = (summary: Gate2Summary, name: string, inputs?: Gate2TrustedInputs) => legOf(evaluate(summary, inputs).legs, name);
  const FREE = probeLeg("codex-exec", READY);
  const CLAUDE = probeLeg("claude-cli", "stream");

  test("baseline: the good summary verifies every route and passes the legs the negatives target", () => {
    const evaluation = evaluate(good);
    expect(evaluation.summaryProblems).toEqual([]);
    expect(evaluation.routes.every((r) => r.evidenceOk)).toBe(true);
    for (const name of [FREE, CLAUDE, probeLeg("hermes", "hermes-acp"), probeLeg("opencode", "opencode-acp"), probeLeg("agy-cli", "stream"),
      REGISTRY_LEG, RUNNER_PROVISIONING_LEG]) {
      expect(legOf(evaluation.legs, name).outcome).toBe("pass");
    }
    // The only failing leg is the ready Codex route without a registered no-model exercise.
    const result = gate2ResultOf(evaluation, trusted, [{ name: "inventory", kind: "deliverable", outcome: "pass" }]);
    expect(result.legs.filter((l) => l.outcome === "fail").map((l) => l.name)).toEqual([probeLeg("codex-exec", UNREGISTERED)]);
  });

  test("a missing driver fails", () => {
    const bad = cloneSummary(good);
    delete (bad.drivers as Partial<Record<Phase1DriverId, unknown>>).hermes;
    for (const name of [probeLeg("hermes", "hermes-acp"), probeLeg("hermes", "hermes-oneshot")]) {
      expect(outcomeOf(bad, name)).toMatchObject({ outcome: "fail", reason: expect.stringContaining("missing from the GATE-2 summary") });
    }
  });

  test("a missing route fails, and so does a route the shipped table does not list", () => {
    const bad = cloneSummary(good);
    (bad.drivers["codex-exec"] as unknown as { routes: unknown[] }).routes = bad.drivers["codex-exec"].routes.filter((r) => r.route !== "app-server");
    expect(outcomeOf(bad, probeLeg("codex-exec", "app-server"))).toMatchObject({ outcome: "fail", reason: expect.stringContaining("no probe report") });
    // A skipping enumerator's summary checked against the TRUSTED inventory fails the same way.
    const extra = cloneSummary(good);
    (extra.drivers.copilot as unknown as { routes: unknown[] }).routes = [...extra.drivers.copilot.routes, { ...structuredClone(extra.drivers.copilot.routes[0]!), route: "phantom" }];
    expect(outcomeOf(extra, probeLeg("copilot", "phantom"))).toMatchObject({ outcome: "fail", reason: expect.stringContaining("does not") });
  });

  test("an observed dimension without its receipts fails", () => {
    const bad = cloneSummary(good);
    rebindReport(bad, "codex-exec", READY, (report) => {
      const ids: string[] = report.dimensions.model.controls;
      report.receipts = report.receipts.filter((r: { id: string }) => !ids.includes(r.id));
    });
    expect(outcomeOf(bad, FREE)).toMatchObject({ outcome: "fail", reason: expect.stringContaining("missing evidence for model") });
  });

  test("an observed record paired with an unavailable report fails", () => {
    const bad = cloneSummary(good);
    const row = rowOf(bad, "claude-cli", "stream");
    const record = row.record as unknown as Record<string, any>;
    record.states.model = "observed";
    record.witnesses = { model: { witness: "fabricated", failureOutcome: "fabricated" } };
    expect(outcomeOf(bad, CLAUDE)).toMatchObject({ outcome: "fail", reason: expect.stringContaining("claims an exercised capability") });
  });

  test("a record that is not the mechanical derivation of its report fails (rule 2.4)", () => {
    const bad = cloneSummary(good);
    (rowOf(bad, "claude-cli", "stream").record as unknown as Record<string, unknown>).credentialSource = "env:AUTHORED_SEPARATELY";
    expect(outcomeOf(bad, CLAUDE)).toMatchObject({ outcome: "fail", reason: expect.stringContaining("mechanical derivation") });
  });

  test("a subject mismatch fails (row against report, and row against the shipped table and pins)", () => {
    const report = cloneSummary(good);
    rebindReport(report, "codex-exec", READY, (r) => { r.subject = { ...r.subject, model: "another-model" }; });
    expect(outcomeOf(report, FREE)).toMatchObject({ outcome: "fail", reason: expect.stringContaining("subject mismatch") });
    const row = cloneSummary(good);
    (rowOf(row, "claude-cli", "stream") as { subject: object }).subject = { ...rowOf(row, "claude-cli", "stream").subject, mode: "another-mode" };
    expect(outcomeOf(row, CLAUDE)).toMatchObject({ outcome: "fail", reason: expect.stringContaining("subject mode") });
  });

  test("a row whose subject is not the pinned model and version fails, even with a consistent report and record", () => {
    const bad = cloneSummary(good);
    (rowOf(bad, "claude-cli", "stream") as { subject: object }).subject = { ...rowOf(bad, "claude-cli", "stream").subject, harnessVersion: "0.0.0-other" };
    rebindReport(bad, "claude-cli", "stream", (r) => { r.subject = { ...r.subject, harnessVersion: "0.0.0-other" }; });
    expect(outcomeOf(bad, CLAUDE)).toMatchObject({ outcome: "fail", reason: expect.stringContaining("differs from the pins") });
  });

  test("a tampered digest fails (report body changed, or the row's digest changed)", () => {
    const body = cloneSummary(good);
    const receipts = (rowOf(body, "codex-exec", READY).report as unknown as { receipts: { target: string }[] }).receipts;
    receipts[0]!.target = "tampered";
    expect(outcomeOf(body, FREE)).toMatchObject({ outcome: "fail", reason: expect.stringContaining("digest mismatch") });
    const link = cloneSummary(good);
    (rowOf(link, "claude-cli", "stream") as { digest: string }).digest = evidenceDigest("another report");
    expect(outcomeOf(link, CLAUDE)).toMatchObject({ outcome: "fail", reason: expect.stringContaining("digest mismatch") });
  });

  test("an unavailable report on a declared-provisioned item fails (regression)", () => {
    const declaration = declarationOf(["agy"]);
    const inputs = { ...trusted, snapshot: { ...trusted.snapshot, declaration } };
    const bad = cloneSummary(good);
    (bad as { declaration: unknown }).declaration = declaration;
    expect(outcomeOf(bad, probeLeg("agy-cli", "stream"), inputs)).toMatchObject({ outcome: "fail",
      reason: expect.stringContaining("declared item(s) missing (regression)") });
    expect(evaluate(bad, inputs).summaryProblems).toEqual([]); // the summary is consistent: the ROW is the defect
  });

  test("a failed report fails its leg (and is retained, linked, without a record)", async () => {
    const setup = rehearsalSetup({ script: { failControl: "model" } });
    const run = await runGate2Engine(setup.ctx, setup.options);
    const evaluation = evaluateGate2(run.summary, trustedInputsOf(setup.ctx, run));
    expect(evaluation.routes.find((r) => r.route === READY)?.evidenceOk).toBe(true); // correctly linked
    expect(legOf(evaluation.legs, FREE)).toMatchObject({ outcome: "fail", reason: expect.stringContaining("failed a control") });
    expect(legOf(evaluation.legs, REGISTRY_LEG).outcome).toBe("pass");
  }, T);

  test("an empty or generic prerequisite reason fails", () => {
    for (const reason of ["", "missing prerequisites", "unavailable", "missing prerequisites: os.worker-accounts"]) {
      const bad = cloneSummary(good);
      rebindReport(bad, "claude-cli", "stream", (report) => { report.prerequisite.reason = reason; });
      expect(outcomeOf(bad, CLAUDE).outcome).toBe("fail");
    }
    const generic = cloneSummary(good);
    rebindReport(generic, "claude-cli", "stream", (report) => { report.prerequisite.reason = "missing prerequisites"; });
    expect(outcomeOf(generic, CLAUDE).reason).toContain("prerequisite state or reason differs");
  });

  test("a registry row whose provenance matches no exercised report fails the registry leg", () => {
    const bad = cloneSummary(good);
    bad.registry.rows[0]!.provenance.digest = evidenceDigest("another report");
    expect(outcomeOf(bad, REGISTRY_LEG)).toMatchObject({ outcome: "fail", reason: expect.stringContaining("provenance differs") });
    const fabricated = cloneSummary(good);
    const claude = rowOf(fabricated, "claude-cli", "stream");
    fabricated.registry.rows.push({ toolName: "fabricated", subject: claude.subject, provenance: { probe: claude.probeId, revision: claude.revision, digest: claude.digest } });
    expect(outcomeOf(fabricated, REGISTRY_LEG).outcome).toBe("fail");
  });

  test("an unavailable row contradicting the bound snapshot is inconsistent (the item is present, the row names it): FAIL", () => {
    const detection = trusted.snapshot.detection.map((d) => d.id === "harness.claude.installed" ? { ...d, present: true } : d);
    const inputs = { ...trusted, snapshot: { ...trusted.snapshot, detection } };
    const bad = cloneSummary(good);
    (bad as { provisioning: unknown }).provisioning = { checks: bad.provisioning.checks.map((c) =>
      c.id === "harness.claude.installed" ? { id: c.id, present: true } : c) };
    expect(evaluate(bad, inputs).summaryProblems).toEqual([]);
    expect(rowOf(bad, "claude-cli", "stream").prerequisites).toContain("harness.claude.installed");
    const leg = outcomeOf(bad, CLAUDE, inputs);
    expect(leg).toMatchObject({ outcome: "fail", reason: expect.stringContaining("derived missing items") });
  });

  test("an exercised or failed row naming a prerequisite detection did not find missing fails", () => {
    const bad = cloneSummary(good);
    (rowOf(bad, "codex-exec", READY) as { prerequisites?: unknown }).prerequisites = ["harness.codex.auth"];
    expect(outcomeOf(bad, FREE)).toMatchObject({ outcome: "fail", reason: expect.stringContaining("detection did not find missing") });
  });

  test("an exercised row whose required item the bound snapshot marks missing fails", () => {
    const detection = trusted.snapshot.detection.map((d) => d.id === "harness.codex.auth" ? { ...d, present: false } : d);
    const inputs = { ...trusted, snapshot: { ...trusted.snapshot, detection } };
    const bad = cloneSummary(good);
    (bad as { provisioning: unknown }).provisioning = { checks: bad.provisioning.checks.map((c) =>
      c.id === "harness.codex.auth" ? { id: c.id, present: false, remediation: "establish it" } : c) };
    expect(outcomeOf(bad, FREE, inputs)).toMatchObject({ outcome: "fail", reason: expect.stringContaining("exercised although required item") });
  });

  test("a summary whose provisioning disagrees with the bound snapshot fails every real leg", () => {
    const bad = cloneSummary(good);
    (bad as { provisioning: unknown }).provisioning = { checks: bad.provisioning.checks.map((c) =>
      c.id === "operator.live-spend-consent" ? { id: c.id, present: false, remediation: "withdrawn" } : c) };
    const evaluation = evaluate(bad);
    expect(evaluation.summaryProblems.join()).toContain("disagrees with the bound provisioning snapshot");
    for (const leg of evaluation.legs.filter((l) => l.kind === "real")) expect(leg.outcome).toBe("fail");
  });

  test("a delivered flag that disagrees with its launch-path leg fails that deliverable", () => {
    const bad = cloneSummary(good);
    (bad.drivers.copilot as { delivered: boolean }).delivered = false;
    expect(outcomeOf(bad, launchPathLeg("copilot"))).toMatchObject({ outcome: "fail", reason: expect.stringContaining("delivered flag") });
  });
});

// ---- Deliverable 7: the launch-path deliverables and the leg providers -------------------

describe("the launch-path deliverables are pass or fail only, from the shipped composition", () => {
  const inventory = enumerateGate2Routes({ routes: driverRouteEnumerator, revision: "r-launch" });
  const host = fakeHarnessHost();

  test("the production composition delivers all eight launch paths", async () => {
    const legs = await launchPathLegs(selftestContext(), inventory, host);
    for (const driver of PHASE1_DRIVER_IDS) expect(legs[driver]).toEqual({ name: launchPathLeg(driver), kind: "deliverable", outcome: "pass" });
  }, T);

  test("an unregistered driver, a version that differs from the table, no route resolution or an out-of-vocabulary withholding each FAIL", async () => {
    const launcher = rehearsalLauncher();
    const only = selftestContext({ daemonFactory: rehearsalDaemonFactory({
      routes: [{ driver: new RehearsalDriver("codex-exec", "0.0.0"), mode: READY, harness: "codex" }], launcher, factory: "rehearsal" }) });
    const narrowed = { ...only, daemonFactory: async () => only.daemonFactory({ gate: "GATE-2", scope: "probe-only-codex" }) };
    const unregistered = await launchPathLegs(narrowed, inventory, host);
    expect(unregistered["claude-cli"]).toMatchObject({ outcome: "fail", reason: expect.stringContaining("does not register") });
    expect(unregistered["codex-exec"].outcome).toBe("pass");
    const ctx = selftestContext();
    const versioned = await launchPathLegs(ctx, inventory, host, { drivers: () => ({ copilot: new RehearsalDriver("copilot", "9.9.9") }) });
    expect(versioned.copilot).toMatchObject({ outcome: "fail", reason: expect.stringContaining("adapter version 9.9.9") });
    expect(versioned.hermes).toMatchObject({ outcome: "fail", reason: expect.stringContaining("does not construct") });
    const unresolved = await launchPathLegs(ctx, inventory, host, { resolver: () => () => undefined });
    expect(unresolved["codex-exec"]).toMatchObject({ outcome: "fail", reason: expect.stringContaining("no trusted route resolution") });
    const vague = await launchPathLegs(ctx, inventory, host, { resolver: () => () => ({ unavailable: ["not-an-item" as ProvisioningItemId], reason: "x" }) });
    expect(vague["agy-cli"]).toMatchObject({ outcome: "fail", reason: expect.stringContaining("outside the provisioning vocabulary") });
    const broken = await launchPathLegs({ ...ctx, daemonFactory: async () => { throw new Error("no daemon"); } }, inventory, host);
    for (const driver of PHASE1_DRIVER_IDS) expect(broken[driver].outcome).toBe("fail");
  }, T);

  test("the providers: 8 deliverable launch paths, real runner-provisioning, real probe:, real registry — all GATE-2", () => {
    const providers = gate2LegProviders();
    expect(providers.map((p) => [p.gate, p.kind, p.name])).toEqual([
      ...PHASE1_DRIVER_IDS.map((d) => ["GATE-2", "deliverable", launchPathLeg(d)]),
      ["GATE-2", "real", RUNNER_PROVISIONING_LEG],
      ["GATE-2", "real", "probe:"],
      ["GATE-2", "real", REGISTRY_LEG],
    ]);
  });

  test("without the injected inventory leg the gate FAILS (a required leg is never silently omitted)", async () => {
    const result = await runGate2(selftestContext(), { options: { harnessHost: fakeHarnessHost() } });
    expect(result.result.outcome).toBe("fail");
    expect(legOf(result.result.legs, "inventory")).toMatchObject({ outcome: "fail", reason: expect.stringContaining("missing") });
  }, T);

  test("the providers share one engine run per context (the evidence is written once)", async () => {
    const ctx = selftestContext();
    const scopes: string[] = [];
    const counted = { ...ctx, daemonFactory: async (request: Parameters<typeof ctx.daemonFactory>[0]) => { scopes.push(request.scope); return ctx.daemonFactory(request); } };
    const set = createGate2Providers({ harnessHost: fakeHarnessHost() });
    const legs = await collectLegs("GATE-2", set.providers, counted);
    expect(scopes).toEqual(["launch-path"]);
    expect(legs.filter((l) => l.name.startsWith("probe:"))).toHaveLength(18);
    expect(legs.filter((l) => l.kind === "deliverable")).toHaveLength(8);
  }, T);
});
