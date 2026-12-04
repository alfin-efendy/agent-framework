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
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  ACP_PEER_HARNESS,
  canonicalPrerequisites,
  canonicalJson,
  evidenceDigest,
  harnessItems,
  harnessTurnOutcomeOf,
  harnessTurnSpentAttemptsOf,
  hasHarnessWorkerDenials,
  hasWitnessedHarnessHookProcess,
  HARNESS_IDS,
  launchPathLeg,
  PHASE1_DRIVER_IDS,
  pinChecks,
  PROBE_PROGRAM_BOUNDARY_LIMITATION,
  probeLeg,
  REGISTRY_LEG,
  ROUTE_PROVISIONING_ITEMS,
  routeProvisioningItemOf,
  RUNNER_PROVISIONING_ITEMS,
  RUNNER_PROVISIONING_LEG,
  verifyCapabilityEvidence,
  verifyRouteEvidence,
  type HarnessId,
  type Phase1DriverId,
  type ProbeReport,
  type ProvisioningItemId,
  type RouteEnumerator,
} from "@afw/schemas";
import { HostIntegrationRegistry, launcherIssuanceOf, OsBoundaryLauncher, PerWorkerBrokerEndpoint, PooledIdentitySource, readLauncherIssuance, workspaceWriteGrant,
  type AgentDriver, type EstablishedConfinement, type OperationAssignment } from "@afw/workflow";
import {
  collectLegs, gateEvidenceDir, PROBE_DIMENSIONS, type DimensionExercise, type ExerciserSet, type Gate2Summary, type LegProvider, type Phase1Leg, type ProbeDimension,
  type ProbeSession, type RouteOutcome,
} from "./lib/phase1.ts";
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
  harnessExecutable,
  HARNESS_TURN_WORKER,
  launchPathLegs,
  readGate2Summary,
  requestHarnessTurn,
  routeBindingOf,
  runGate2,
  runGate2Engine,
  sealedHarnessStageError,
  trustedInputsOf,
  unobservedDimensionsError,
  weakerObservationError,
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
  SELFTEST_POLICY,
  SELFTEST_RUNNER,
  TODAY_RUNNER_MISSING,
} from "./gate2/selftest/fixtures.ts";
import {
  cleanupRehearsalDirs,
  enterRehearsalWorkRoot,
  COMMITTED_OBSERVER,
  fakeBinary,
  NATIVE_ACCOUNT_LIMIT_VARIABLE,
  productionDaemonFactory,
  provisionRegistryRoot,
  recordingExercisers,
  RehearsalDriver,
  rehearsalDaemonFactory,
  rehearsalCrossRun,
  rehearsalDir,
  rehearsalExecutable,
  rehearsalLauncher,
  rehearsalNativeAccounts,
  RehearsalNativeAccountLimitInvalid,
  RehearsalNativeAccountShortage,
  recordLaunchRequests,
  releaseStepOf,
  REHEARSAL_BROKER_TOOL,
  REHEARSAL_NATIVE_ACCOUNTS,
  REHEARSAL_REVISION,
  REHEARSAL_TURN_OUTCOME,
  type TurnDefect,
  type TurnHookDelivery,
  type TurnRig,
  type ComponentDefect,
  type ExerciserScript,
  type AclDefect,
  type MeasureDefect,
  type RecordedLaunch,
  type RecordedStoreRead,
  type RightsDefect,
  type RehearsalRoute,
  type TokenDefect,
  type TokenRig,
} from "./gate2/selftest/rehearsal.ts";
import { driverRouteEnumerator } from "../../packages/workflow/src/drivers/route-enumerator.ts";
import { routeExerciseOf } from "../../packages/workflow/src/boundary/route-exercise.ts";
import { registryRoot, RunRegistry } from "../../packages/workflow/src/contracts/run-registry.ts";
// The repository's native Windows API: the account lookup the trusted durable reader uses.
import { windowsApi } from "../../packages/workflow/src/boundary/windows/ffi.ts";
import { createExerciserSet } from "./dimensions/index.ts";
// The REAL production instruments (W67-INSTR) and, for the seams only a live runtime supplies,
// W67-INSTR's offline doubles: the shipped Codex adapter on a scripted transport and the
// dispatcher over the session's own registered adapter.
import { createProductionInstruments } from "./dimensions/production-instruments.ts";
import { offlineCodexAppServer, offlineDispatcher } from "./dimensions/doubles/production-sources.ts";

const T = 60_000;
/** A real-shaped digest of a label (for hand-assembled known-bad evidence only). */
const sha256 = (label: string) => "sha-256:" + createHash("sha256").update(label).digest("hex");
const INVENTORY_STUB: LegProvider = {
  gate: "GATE-2", kind: "deliverable", name: "inventory",
  // The required inventory leg belongs to the gate runner / Round C: stubbed EXPLICITLY here.
  provide: async () => [{ name: "inventory", kind: "deliverable", outcome: "pass" }],
};
/** The trusted engine options of a run without exercisable routes. */
const OFFLINE: Gate2EngineOptions = { runner: SELFTEST_RUNNER, harnessHost: fakeHarnessHost() };
const INVENTORY = enumerateGate2Routes({ routes: driverRouteEnumerator, revision: "r-selftest" });
const SHIPPED_ROWS = PHASE1_DRIVER_IDS.reduce((n, d) => n + INVENTORY.drivers[d].length, 0);
const ACP_PEERS = Object.keys(ACP_PEER_HARNESS);

/** The rehearsal's main ready route (a registered protocol-handshake exercise). */
const READY = "app-server";
const READY_ROUTE = { driver: "codex-exec" as const, route: READY };
/** Every route of the default rehearsal setup that is ready to exercise (shipped-table order). */
const DEFAULT_READY: readonly { driver: Phase1DriverId; route: string }[] = [
  { driver: "codex-exec", route: "exec" }, { driver: "codex-exec", route: "app-server" },
  { driver: "opencode", route: "opencode-acp" }, { driver: "opencode", route: "opencode-standalone" },
  { driver: "opencode", route: "opencode-http" }, { driver: "opencode", route: "opencode-free-model" },
];
/** The rehearsal pins: every harness version and model slot filled. */
const REHEARSAL_VERSIONS: Readonly<Record<HarnessId, string>> = Object.fromEntries(HARNESS_IDS.map((h, i) => [h, `1.0.${i + 1}`])) as Record<HarnessId, string>;

// The whole suite runs under a fresh work root whose launcher issuance store is protected
// before any establishment (the configured work root's store is never touched).
let leaveRehearsalWorkRoot: (() => void) | undefined;
beforeAll(() => { leaveRehearsalWorkRoot = enterRehearsalWorkRoot(); });

// Removing the fresh work root (every rehearsal session's scratch, under protected access
// lists) takes longer than a hook's default budget on Windows: the hook states its own.
afterAll(() => {
  cleanupSelftestEvidence();
  cleanupRehearsalDirs();
  leaveRehearsalWorkRoot?.();
}, T);

/** One rehearsal driver per Phase-1 driver (its primary route is what the committed factory's resolver selects; Codex selects app-server). */
function rehearsalRoutes(codexDriver?: AgentDriver): RehearsalRoute[] {
  return PHASE1_DRIVER_IDS.map((driver) => {
    const entry = driver === "codex-exec" ? INVENTORY.drivers[driver].find((e) => e.route === READY)! : INVENTORY.drivers[driver][0]!;
    const instance = driver === "codex-exec" && codexDriver ? codexDriver : new RehearsalDriver(driver, entry.subject.adapterVersion);
    return { driver: instance, mode: entry.subject.mode, harness: entry.subject.harness };
  });
}

/**
 * A rehearsal context in which every route of the listed harnesses is ready to exercise
 * (every runner item present, the harness installed at its pin, its credential source
 * established, both pins filled, live-spend consent granted, the OpenCode free-model
 * provider reachable when OpenCode is listed) and the listed named ACP peers configured.
 * Nothing is spent: the drivers are rehearsal doubles.
 */
function rehearsalSetup(options: {
  readonly harnesses?: readonly HarnessId[];
  readonly peers?: readonly string[];
  readonly factory?: "rehearsal" | "rehearsal-shared-grant" | "committed";
  readonly script?: ExerciserScript;
  readonly exercisers?: false;
  readonly declaration?: ReturnType<typeof declarationOf>;
  /** The size of the runner's worker-account pool (default 6). */
  readonly accounts?: number;
  /** Compose over a launcher with NO worker accounts (production then withholds every attempt). */
  readonly unprovisionedLauncher?: boolean;
  /** Launch every route through this executable (no registered exercise matches it). */
  readonly executable?: string;
  /** The rehearsal probe factory's handoff names this run store instead of the daemon scope's registry. */
  readonly handoffRunStore?: string;
  /** The rehearsal probe factory forwards the attempt's ask to the peer instead of the report worker (known-bad). */
  readonly askPeer?: true;
  /** The rehearsal bootstrap reports this known-bad loaded-component set. */
  readonly componentDefect?: ComponentDefect;
  /** The rehearsal applier reports these known-bad run-store rights. */
  readonly rightsDefect?: RightsDefect;
  /** The rehearsal creator's run-store access observer is absent or reports a known-bad measurement. */
  readonly measureDefect?: MeasureDefect;
  /** The rehearsal applier writes these known-bad native registry entries. */
  readonly aclDefect?: AclDefect;
  /** The rehearsal creator's creation-token inspection is absent or yields known-bad facts. */
  readonly tokenDefect?: TokenRig;
  /** Each worker is issued another pool account's principal. */
  readonly principalDefect?: "foreign";
  /** What the rehearsal runner reports for each route's harness turn (default: `REHEARSAL_TURN_OUTCOME`). */
  readonly turn?: TurnRig;
  /** The rehearsal runner answers every establishment, asked or not (known-bad; decision D13). */
  readonly answerUnasked?: true;
  /** How a witnessed turn's first action was judged (default `none`; decision D15). */
  readonly hookDelivery?: TurnHookDelivery;
  /** A known-bad turn record the launcher must refuse. */
  readonly turnDefect?: TurnDefect;
  /** The Codex route's driver: a shipped adapter over an offline transport instead of the rehearsal driver. */
  readonly codexDriver?: AgentDriver;
  /** The exerciser set the context injects (default: the rehearsal's recording exercisers). */
  readonly exerciserSet?: (launcher: OsBoundaryLauncher) => ExerciserSet;
} = {}) {
  const harnesses = options.harnesses ?? ["codex", "opencode"];
  const launcher = options.unprovisionedLauncher
    ? new OsBoundaryLauncher({ platform: "win32", identitySource: new PooledIdentitySource([]) })
    : rehearsalLauncher(options.factory === "committed" ? COMMITTED_OBSERVER : undefined, options.accounts, {
      ...(options.componentDefect ? { componentDefect: options.componentDefect } : {}),
      ...(options.rightsDefect ? { rightsDefect: options.rightsDefect } : {}),
      ...(options.measureDefect ? { measureDefect: options.measureDefect } : {}),
      ...(options.aclDefect ? { aclDefect: options.aclDefect } : {}),
      ...(options.tokenDefect ? { tokenDefect: options.tokenDefect } : {}),
      ...(options.principalDefect ? { principalDefect: options.principalDefect } : {}),
      ...(options.turn ? { turn: options.turn } : {}),
      ...(options.answerUnasked ? { answerUnasked: options.answerUnasked } : {}),
      ...(options.hookDelivery ? { hookDelivery: options.hookDelivery } : {}),
      ...(options.turnDefect ? { turnDefect: options.turnDefect } : {}) });
  const launches = recordLaunchRequests(launcher);
  const scopes: string[] = [];
  const fill = Object.fromEntries(harnesses.map((h) => [h, REHEARSAL_VERSIONS[h]]));
  const ctx = selftestContext({
    provisioning: runnerReport([]),
    liveSpend: true,
    pins: pinsWith(committedPins(), { harnesses: fill, models: Object.fromEntries(harnesses.map((h) => [h, `rehearsal-${h}-model`])) }),
    daemonFactory: rehearsalDaemonFactory({ routes: rehearsalRoutes(options.codexDriver), launcher, factory: options.factory ?? "rehearsal", scopes,
      ...(options.executable ? { executable: options.executable } : {}), ...(options.handoffRunStore ? { handoffRunStore: options.handoffRunStore } : {}),
      ...(options.askPeer ? { askPeer: options.askPeer } : {}) }),
    ...(options.exercisers === false ? {} : { exercisers: options.exerciserSet?.(launcher) ?? recordingExercisers(launcher, options.script) }),
    ...(options.declaration ? { declaration: options.declaration } : {}),
  });
  const binaries = Object.fromEntries(harnesses.map((h) => [h, fakeBinary(harnessExecutable(h))]));
  const host = fakeHarnessHost({ installed: fill, binaries, auth: harnesses, freeModel: harnesses.includes("opencode"),
    acpPeers: options.peers ?? [] });
  const storeReads: RecordedStoreRead[] = [];
  const engine: Gate2EngineOptions = { runner: SELFTEST_RUNNER, harnessHost: host, crossRunControls: rehearsalCrossRun({ storeReads }) };
  return { ctx, host, scopes, launches, storeReads, options: engine };
}

/** The recorded probe launches of one rehearsal run, by attempt (each worker id ends with its side, `-a` or `-b`). */
function attemptsOf(launches: readonly RecordedLaunch[]): RecordedLaunch[][] {
  const byAttempt = new Map<string, RecordedLaunch[]>();
  for (const launch of launches.filter((l) => l.workerId.startsWith("afw-probe-"))) {
    const attempt = launch.workerId.slice(0, -2);
    byAttempt.set(attempt, [...(byAttempt.get(attempt) ?? []), launch]);
  }
  return [...byAttempt.values()];
}

/** A run registry printed relative to the external work root (how the handoff and the seal name it). */
function portableRunStore(daemonWorkRoot: string): string {
  return path.relative(resolveWorkRoot().workRoot, registryRoot(daemonWorkRoot)).split(path.sep).join("/");
}

function legOf(legs: readonly Phase1Leg[], name: string): Phase1Leg {
  const leg = legs.find((l) => l.name === name);
  if (!leg) throw new Error(`no leg ${name}`);
  return leg;
}
const reasonOf = (row: RouteOutcome) => (row.report as Extract<ProbeReport, { outcome: "failed" }>).reason;

/**
 * The dimensions the REAL production exerciser set observes on the Codex app-server route
 * offline: every one whose trusted source is the per-operation dispatcher or the
 * composition's frozen host integration registry.
 */
const REAL_SET_DIMENSIONS = ["structuredOutput", "effortLevels", "sessionResume", "credentialSource", "billingPrincipal", "model",
  "interaction", "hostChat", "hostTurnFeed", "hardCallCap"] as const satisfies readonly ProbeDimension[];

/** The real instruments' weaker observations on that route: the instrument and the actions of the controls that ran. */
const REAL_WEAKER = {
  structuredOutput: { instrument: "structuredOutput", actions: ["structuredOutput-trial"] },
  credentialSource: { instrument: "routeBinding", actions: ["credentialSource-trial"] },
  billingPrincipal: { instrument: "routeBinding", actions: ["billingPrincipal-trial"] },
  model: { instrument: "model", actions: ["wire-model-rehearsal-codex-model"] },
  hardCallCap: { instrument: "hardCallCap", actions: ["hardCallCap-trial"] },
} as const;

/**
 * A rehearsal context whose Codex route runs the REAL production exerciser set
 * (`createExerciserSet(createProductionInstruments(sources))`, W67-INSTR) for
 * `REAL_SET_DIMENSIONS` and for the recovery mapping, over the SHIPPED Codex adapter on an
 * offline scripted app-server transport. The sources: the per-operation dispatcher is
 * W67-INSTR's offline dispatcher over the session's own registered adapter (the live
 * dispatcher needs a real harness), and the host integrations are the composition's own
 * frozen, empty registry. The dimensions whose trusted sources are other owners' LIVE seams
 * (the job observer, the per-worker brokers, the OS executor, the supervisor ledger), the
 * execution boundary and the tool inspection come from the rehearsal. `alter` rewrites one
 * real exercise before the engine sees it (a negative). Nothing here is evidence.
 */
function realProductionSetup(alter?: (dimension: ProbeDimension, exercise: DimensionExercise,
  seen: ReadonlyMap<ProbeDimension, DimensionExercise>) => DimensionExercise) {
  const { driver } = offlineCodexAppServer();
  const sessions = new Map<unknown, ProbeSession>();
  const real = createExerciserSet(createProductionInstruments({
    dispatcher: (attempt) => {
      const session = sessions.get(attempt);
      return session ? offlineDispatcher(session as never, { rung: "native" }) : undefined;
    },
    hostIntegrations: new HostIntegrationRegistry().freeze(),
  }));
  return rehearsalSetup({ harnesses: ["codex"], codexDriver: driver, exerciserSet: (launcher) => {
    const rehearsal = recordingExercisers(launcher);
    const dimensions: Record<string, unknown> = { ...rehearsal.dimensions };
    // The real exercises of the current session, in schema order (what a rewrite may cite).
    const seen = new Map<ProbeDimension, DimensionExercise>();
    for (const dimension of REAL_SET_DIMENSIONS) {
      const exerciser = real.dimensions[dimension];
      dimensions[dimension] = { dimension, exercise: async (session: ProbeSession) => {
        if (sessions.get(session.attempt) !== session) seen.clear();
        sessions.set(session.attempt, session);
        const exercise = await exerciser.exercise(session as never) as DimensionExercise;
        const result = alter ? alter(dimension, exercise, seen) : exercise;
        seen.set(dimension, result);
        return result;
      } };
    }
    const recoveryMapping = { exercise: (session: ProbeSession) => {
      sessions.set(session.attempt, session);
      return real.recoveryMapping.exercise(session as never);
    } };
    return { ...rehearsal, dimensions, recoveryMapping } as unknown as ExerciserSet;
  } });
}
const exercisedOf = (row: RouteOutcome) => row.report as Extract<ProbeReport, { outcome: "exercised" }>;
const routeItemsOf = (row: RouteOutcome) => (row.prerequisites ?? []).filter((id) => id.startsWith("route."));

// ---- Deliverable 1: route enumeration from the shipped tables ---------------------------

describe("route enumeration: every row comes from the shipped route tables", () => {
  test("each primary and each named fallback is its own row, primary first; each ACP peer requires only its own item", () => {
    const counts = Object.fromEntries(PHASE1_DRIVER_IDS.filter((d) => d !== "acp-generic").map((d) => [d, INVENTORY.drivers[d].length]));
    expect(counts).toEqual({ "claude-cli": 1, "codex-exec": 2, "agy-cli": 1, opencode: 4, "pi-rpc": 3, hermes: 2, copilot: 1 });
    for (const driver of PHASE1_DRIVER_IDS) expect(INVENTORY.drivers[driver].map((e) => e.primary)).toEqual(INVENTORY.drivers[driver].map((_, i) => i === 0));
    expect(INVENTORY.drivers["pi-rpc"].find((e) => e.route === "acp")?.requires.routeItems).toEqual(["route.pi-acp.peer"]);
    // Every covered named peer is its own acp-generic row with its own per-peer prerequisite.
    expect(INVENTORY.drivers["acp-generic"].map((e) => e.route)).toEqual(ACP_PEERS);
    for (const entry of INVENTORY.drivers["acp-generic"]) {
      expect(entry.requires.routeItems).toEqual([`route.acp-generic.${entry.route}.peer` as ProvisioningItemId]);
      expect(entry.requires.routeItems).toEqual([routeProvisioningItemOf("acp-generic", entry.route)!]);
    }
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
      await runGate2(ctx, { extraProviders: [INVENTORY_STUB], options: OFFLINE });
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

// ---- The probe policy label (trusted runner tuple) ------------------------------------

describe("the probe policy label comes from the context and must equal the trusted runner tuple", () => {
  test("every subject carries the context's label", async () => {
    const run = await runGate2Engine(selftestContext(), OFFLINE);
    for (const driver of PHASE1_DRIVER_IDS) for (const row of run.summary.drivers[driver].routes) expect(row.subject.policy).toBe(SELFTEST_POLICY);
    expect(run.policy).toBe(SELFTEST_POLICY);
  }, T);

  test("a label that disagrees with the runner tuple, a blank label or no runner tuple is refused structurally — no leg is ever withheld", async () => {
    await expect(runGate2Engine(selftestContext(), { ...OFFLINE, runner: { policy: "another-policy" } })).rejects.toThrow(Gate2InputError);
    await expect(runGate2Engine(selftestContext({ policy: " " }), { ...OFFLINE, runner: { policy: " " } })).rejects.toThrow(/probe policy/);
    await expect(runGate2Engine(selftestContext(), { harnessHost: fakeHarnessHost() } as unknown as Gate2EngineOptions)).rejects.toThrow(/runner tuple/);
    const legs = await collectLegs("GATE-2", createGate2Providers({ ...OFFLINE, runner: { policy: "another-policy" } }).providers, selftestContext());
    expect(legs.length).toBeGreaterThan(0);
    expect(legs.every((l) => l.outcome === "fail" && (l.reason ?? "").includes("probe policy"))).toBe(true);
  }, T);
});

// ---- Deliverable 2: harness detection merged with the injected runner report ------------

describe("prerequisite detection: harness side + injected runner report + declaration", () => {
  const pins = pinsWith(committedPins(), { harnesses: { codex: "0.9.1" } });

  test("installed needs PATH AND the pinned version; auth needs an established source; pins, per-peer routes and consent are detected", () => {
    const host = fakeHarnessHost({
      installed: { claude: pins.harnesses.claude!, codex: "0.9.1", opencode: "9.9.9" },
      auth: ["claude"], acpPeers: ["claude-agent-acp"],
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
    // One item per named ACP peer: only the configured peer is present.
    for (const peer of ACP_PEERS) expect(present.get(`route.acp-generic.${peer}.peer` as ProvisioningItemId)).toBe(peer === "claude-agent-acp");
    expect(present.has("route.acp-generic.peer" as ProvisioningItemId)).toBe(false);
    expect(present.get("route.opencode-free-model.reachable")).toBe(false);
    expect(present.get("operator.live-spend-consent")).toBe(false);
    expect(detectHarnessProvisioning(host, pins, true).checks.find((c) => c.id === "operator.live-spend-consent")?.present).toBe(true);
    // Every harness, route and operator item is covered; no OS item is detected here.
    expect(report.checks.some((c) => c.id.startsWith("os."))).toBe(false);
    expect(report.checks).toHaveLength(HARNESS_IDS.length * 2 + pinChecks(pins).length + ROUTE_PROVISIONING_ITEMS.length + 2);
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
    expect(bound.snapshot.detection.filter((d) => !d.present).slice(0, TODAY_RUNNER_MISSING.length).map((d) => d.id)).toEqual([...TODAY_RUNNER_MISSING]);
    const contradictory = { checks: [...runnerReport([]).checks, { id: "harness.claude.installed" as ProvisioningItemId, present: true }] };
    expect(() => gate2Provisioning(contradictory, harness, declarationOf([]))).toThrow(/contradictory/);
    const incomplete = { checks: runnerReport([]).checks.filter((c) => c.id !== "os.worker-sids") };
    expect(() => gate2Provisioning(incomplete, harness, declarationOf([]))).toThrow(/omits os\.worker-sids/);
  });

  test("an engine run over an incomplete runner report fails every leg (a missing detector never surfaces as unsupported)", async () => {
    const ctx = selftestContext({ provisioning: { checks: [] } });
    const legs = await collectLegs("GATE-2", createGate2Providers(OFFLINE).providers, ctx);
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
    const set = createGate2Providers({ runner: SELFTEST_RUNNER, harnessHost: host });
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
        expect(route.prerequisites!.slice(0, TODAY_RUNNER_MISSING.length)).toEqual([...TODAY_RUNNER_MISSING]);
        expect(route.prerequisites!.slice(TODAY_RUNNER_MISSING.length).some((id) => id.startsWith("os."))).toBe(false);
        expect(route.prerequisites!.slice(TODAY_RUNNER_MISSING.length).length).toBeGreaterThan(0);
        expect((route.report as Extract<ProbeReport, { outcome: "unavailable" }>).prerequisite.reason)
          .toBe(`missing prerequisites: ${route.prerequisites!.join(", ")}`);
        expect(route.record?.states.executionBoundary).toBe("unsupported");
      }
    }
    expect(rows).toBe(SHIPPED_ROWS);
    // Each named ACP peer row is withheld on its OWN peer item only.
    for (const row of run.summary.drivers["acp-generic"].routes) {
      expect(routeItemsOf(row)).toEqual([routeProvisioningItemOf("acp-generic", row.route)!]);
    }
    expect(scopes).toEqual(["launch-path"]); // no attempt was ever opened: nothing ran, nothing was spent
  });

  test("a runner whose run registry is not protected withholds every route on that item too, in vocabulary order", async () => {
    const missing = RUNNER_PROVISIONING_ITEMS.filter((id) => id !== "os.windows-host");
    expect(missing).toContain("os.run-registry-protected");
    const ctx = selftestContext({ provisioning: runnerReport(missing) });
    const summary = (await runGate2Engine(ctx, OFFLINE)).summary;
    for (const driver of PHASE1_DRIVER_IDS) {
      for (const route of summary.drivers[driver].routes) {
        expect(route.outcome).toBe("unavailable");
        expect(route.prerequisites!.slice(0, missing.length)).toEqual([...missing]);
      }
    }
  }, T);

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
    expect(probes).toHaveLength(SHIPPED_ROWS);
    for (const leg of probes) {
      expect(leg.outcome).toBe("unsupported");
      expect(leg.prerequisites!.slice(0, TODAY_RUNNER_MISSING.length)).toEqual([...TODAY_RUNNER_MISSING]);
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
    const result = await runGate2(ctx, { extraProviders: [INVENTORY_STUB], options: OFFLINE });
    const agy = result.summary.drivers["agy-cli"].routes[0]!;
    expect(agy.outcome).toBe("failed");
    expect(agy.record).toBeUndefined();
    expect(reasonOf(agy)).toContain("declared item(s) missing (regression): harness.agy.");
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

  test("every ready route (Codex x2, OpenCode x4) runs through the daemon factory, a verified attempt and every exerciser; each pair verifies", () => {
    expect(scopes).toEqual(["launch-path", ...DEFAULT_READY.map((r) => `probe-${r.driver}-${r.route}`)]);
    for (const ready of DEFAULT_READY) {
      const row = rowOf(run.summary, ready.driver, ready.route);
      expect(row.outcome).toBe("exercised");
      const report = exercisedOf(row);
      expect(report.launch?.revision).toBe(run.summary.revision);
      expect(report.bootstrap?.launcherKind).toBe("production");
      expect(report.evidenceDigest).toBe(row.digest);
      // The very @afw/schemas verification the evaluator applies, against the launcher's DURABLE issuance.
      expect(() => verifyRouteEvidence(row, run.summary.revision, row.report, row.record,
        (digest) => readLauncherIssuance(digest, resolveWorkRoot().workRoot))).not.toThrow();
      expect(row.recordPath).toBe(`routes/${ready.driver}/${ready.route}/capability-record.json`);
    }
    // The cross-run rows are the entries the engine's `crossRunControls` seam supplied to the session.
    const report = exercisedOf(rowOf(run.summary, READY_ROUTE.driver, READY_ROUTE.route));
    const rows = (report.dimensions.executionBoundary as { value: { crossRunControlDenial: { workerIdentity: string; ownWorktreeAccess: string }[] } })
      .value.crossRunControlDenial;
    expect(rows.map((r) => r.workerIdentity)).toEqual(report.bootstrap!.workers.map((w) => w.workerIdentity));
    for (const r of rows) expect(report.receipts.some((receipt) => receipt.id === r.ownWorktreeAccess && receipt.action === "own-write")).toBe(true);
  });

  test("the harness stage records the registered exercise's KIND and the probe-program PERFORMER, with the exact boundary limitation", () => {
    for (const ready of DEFAULT_READY) {
      const row = rowOf(run.summary, ready.driver, ready.route);
      const report = exercisedOf(row);
      const exercise = routeExerciseOf(row.subject.mode, rehearsalExecutable(row.subject.mode, row.subject.harness))!;
      const stage = report.bootstrap!.harnessStage!;
      expect(stage).toMatchObject({ route: row.subject.mode, exercise: exercise.id, kind: exercise.kind, denialPerformer: "probe-program" });
      expect(["protocol-handshake", "diagnostic"]).toContain(stage.kind);
      // Round D: every route requested the turn; the runner's sealed outcome travels unchanged.
      expect(stage).toMatchObject({ turnOutcome: REHEARSAL_TURN_OUTCOME, turnPrerequisite: "probe.harness-turn" });
      const boundary = (report.dimensions.executionBoundary as { value: { harnessStage: unknown; limitation?: string } }).value;
      expect(canonicalJson(boundary.harnessStage)).toBe(canonicalJson(stage));
      expect(boundary.limitation).toBe(PROBE_PROGRAM_BOUNDARY_LIMITATION);
    }
    // Both kinds occur among the rehearsal's ready routes.
    const kinds = new Set(DEFAULT_READY.map((r) => exercisedOf(rowOf(run.summary, r.driver, r.route)).bootstrap!.harnessStage!.kind));
    expect(kinds).toEqual(new Set(["protocol-handshake", "diagnostic"]));
  });

  test("without the cross-run controls seam the execution boundary is not observed: FAILED, never exercised", async () => {
    const setup = rehearsalSetup({ harnesses: ["codex"] });
    const row = rowOf((await runGate2Engine(setup.ctx, { runner: SELFTEST_RUNNER, harnessHost: setup.host })).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(row).toMatchObject({ outcome: "failed", report: { reason: expect.stringContaining("no two-worker cross-run controls") } });
  }, T);

  test("the record is DERIVED: states, observed values, witnesses and the report link are copied", () => {
    const row = rowOf(run.summary, READY_ROUTE.driver, READY_ROUTE.route);
    const report = exercisedOf(row);
    const record = row.record!;
    expect(canonicalJson(record)).toBe(canonicalJson(deriveCapabilityRecord(report)));
    expect(record.probeReportRef).toEqual({ probeId: report.probeId, digest: report.evidenceDigest, revision: report.revision });
    for (const [dimension, entry] of Object.entries(report.dimensions)) expect(record.states[dimension as keyof typeof record.states]).toBe(entry.state);
    expect(record.structuredOutput).toBe("native");
    expect(record.model).toBe(report.subject.model);
    expect(canonicalJson(record.executionBoundary)).toBe(canonicalJson((report.dimensions.executionBoundary as { value: unknown }).value));
    // The complete instrument set: every instrumented dimension is observed and witnessed.
    expect(Object.keys(record.witnesses ?? {}).sort()).toEqual([...PROBE_DIMENSIONS].sort());
    expect(() => verifyCapabilityEvidence(record, report)).not.toThrow();
    // Unavailable: the prerequisite state everywhere; failed: no record.
    const claude = rowOf(run.summary, "claude-cli", "stream");
    expect(new Set(Object.values(claude.record!.states))).toEqual(new Set([(claude.report as Extract<ProbeReport, { outcome: "unavailable" }>).prerequisite.state]));
    expect(claude.record!.witnesses).toBeUndefined();
    expect(deriveCapabilityRecord({ ...claude.report, outcome: "failed" } as unknown as ProbeReport)).toBeUndefined();
  });

  test("the registry rows are exactly each exercised report's tools with its subject and provenance", () => {
    expect(run.summary.registry.rows).toEqual(DEFAULT_READY.map((ready) => {
      const row = rowOf(run.summary, ready.driver, ready.route);
      return { toolName: "afw_submit_result", parameters: [{ name: "value", type: "object", required: true }],
        subject: row.subject, provenance: { probe: row.probeId, revision: row.revision, digest: row.digest } };
    }));
  });

  test("the record derivation is the ONLY place the engine names the observed state", () => {
    const dir = path.join(import.meta.dir, "gate2");
    const sources = readdirSync(dir).filter((f) => f.endsWith(".ts")).map((f) => readFileSync(path.join(dir, f), "utf8"));
    const count = (text: string) => (text.match(/["'`]observed["'`]/g) ?? []).length;
    const total = sources.reduce((n, text) => n + count(text), 0);
    expect(total).toBeGreaterThan(0);
    expect(total).toBe(count(deriveCapabilityRecord.toString()));
  });

  test("a single configured ACP peer is exercised; every other peer row is withheld on ITS OWN peer item only", async () => {
    const setup = rehearsalSetup({ harnesses: ["codex"], peers: ["codex-acp"] });
    const summary = (await runGate2Engine(setup.ctx, setup.options)).summary;
    expect(rowOf(summary, "acp-generic", "codex-acp").outcome).toBe("exercised");
    for (const row of summary.drivers["acp-generic"].routes.filter((r) => r.route !== "codex-acp")) {
      expect(row.outcome).toBe("unavailable");
      expect(routeItemsOf(row)).toEqual([routeProvisioningItemOf("acp-generic", row.route)!]);
    }
  }, T);

  test("a failed control yields a FAILED report carrying that control's receipt (no record, no registry row)", async () => {
    const setup = rehearsalSetup({ harnesses: ["codex"], script: { failControl: "structuredOutput" } });
    const failed = rowOf((await runGate2Engine(setup.ctx, setup.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(failed.outcome).toBe("failed");
    expect((failed.report as Extract<ProbeReport, { outcome: "failed" }>).failedControl).toMatchObject({ action: "accepted-native", outcome: "fail" });
    expect(failed.record).toBeUndefined();
  }, T);

  test("a reason-bearing EMPTY tool inspection makes the route not exercisable (FAILED), never an exercised tool list", async () => {
    const setup = rehearsalSetup({ harnesses: ["codex"], script: { emptyInspection: "the route exposes no inspectable harness tool" } });
    const summary = (await runGate2Engine(setup.ctx, setup.options)).summary;
    const row = rowOf(summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(row).toMatchObject({ outcome: "failed", report: { reason: expect.stringContaining("not exercisable: the route exposes no inspectable harness tool") } });
    expect(summary.registry.rows).toHaveLength(0);
  }, T);

  test("an EMPTY instrument set never yields an exercised route: every instrument-backed dimension is a missing implementation", async () => {
    // The committed dimension exercisers over NO instrument (what a composition without the
    // production instruments wires); only the execution boundary, which needs no
    // instrument, and the tool inspection come from the rehearsal.
    const setup = rehearsalSetup({ harnesses: ["codex"] });
    const rehearsal = setup.ctx.exercisers!;
    const empty = createExerciserSet({});
    const ctx = { ...setup.ctx, exercisers: { ...empty, tools: rehearsal.tools,
      dimensions: { ...empty.dimensions, executionBoundary: rehearsal.dimensions.executionBoundary } } };
    const row = rowOf((await runGate2Engine(ctx, setup.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    // Every absent instrument is its own FAILED `<dim>-instrument -> <dim>/missing-implementation`
    // control: the route fails through them, every instrument-backed dimension (schema order)
    // and the recovery mapping named; the first is the report's failed control.
    const covered = [...PROBE_DIMENSIONS.filter((dimension) => dimension !== "executionBoundary"), "recoveryMapping"];
    expect(row.outcome).toBe("failed");
    const failed = row.report as Extract<ProbeReport, { outcome: "failed" }>;
    expect(failed.failedControl).toMatchObject({ action: `${covered[0]}-instrument`, target: `${covered[0]}/missing-implementation`, outcome: "fail" });
    expect(failed.reason.startsWith(`missing implementation (${covered.join(", ")}): failed control ${covered[0]}-instrument: ` +
      `missing implementation (W67-INT: the trusted ${covered[0]} instrument`)).toBe(true);
    expect(failed.reason).not.toContain("missing runner prerequisite");
  }, T);

  test("the REAL production exerciser set: its weaker observations make the route EXERCISED at the weakest honest values, each observedBy resolving to receipts bound to this launch", async () => {
    const setup = realProductionSetup();
    const run2 = await runGate2Engine(setup.ctx, setup.options);
    const row = rowOf(run2.summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(row.outcome).toBe("exercised");
    const report = exercisedOf(row);
    const receipts = new Map(report.receipts.map((receipt) => [receipt.id, receipt]));
    for (const [dimension, expected] of Object.entries(REAL_WEAKER)) {
      const entry = report.dimensions[dimension as ProbeDimension] as { state: string; observedBy?: { instrument: string; controls: string[] } };
      const controls = (entry.observedBy?.controls ?? []).map((id) => receipts.get(id));
      expect({ dimension, state: entry.state, instrument: entry.observedBy?.instrument, actions: controls.map((receipt) => receipt?.action) })
        .toEqual({ dimension, state: "untested", instrument: expected.instrument, actions: [...expected.actions] });
      for (const receipt of controls) {
        expect(receipt).toMatchObject({ outcome: "pass", challenge: report.launch!.attemptChallenge, configurationDigest: report.launch!.configurationDigest });
      }
    }
    // The weakest honest values: the derived record states the dimensions untested with their provisional values.
    const record = row.record!;
    for (const dimension of Object.keys(REAL_WEAKER)) expect({ dimension, state: (record.states as unknown as Record<string, unknown>)[dimension] }).toEqual({ dimension, state: "untested" });
    expect({ structuredOutput: record.structuredOutput, credentialSource: record.credentialSource, billingPrincipal: record.billingPrincipal,
      hardCallCap: (record as { hardCallCap?: unknown }).hardCallCap })
      .toEqual({ structuredOutput: "repair", credentialSource: "unknown", billingPrincipal: "unknown", hardCallCap: undefined });
    expect(legOf(evaluateGate2(run2.summary, trustedInputsOf(setup.ctx, run2)).legs, probeLeg("codex-exec", READY)).outcome).toBe("pass");
  }, T);

  test("through the REAL set: its weaker observation with observedBy removed is a missing implementation; with a control id that is not this route's receipt it is refused", async () => {
    const strip = realProductionSetup((dimension, exercise) => {
      if (dimension !== "model") return exercise;
      const { observedBy: _observedBy, ...entry } = exercise.entry as { observedBy?: unknown };
      return { ...exercise, entry } as DimensionExercise;
    });
    const stripped = rowOf((await runGate2Engine(strip.ctx, strip.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(stripped.outcome).toBe("failed");
    expect(reasonOf(stripped)).toContain("1 instrumented dimension(s) have no observation from the composed instrument set: model — missing implementation");
    const dangle = realProductionSetup((dimension, exercise) => {
      if (dimension !== "model") return exercise;
      const entry = exercise.entry as { observedBy: { instrument: string; controls: string[] } };
      return { ...exercise, entry: { ...entry, observedBy: { ...entry.observedBy, controls: entry.observedBy.controls.map((id) => `${id}-not-a-receipt`) } } } as DimensionExercise;
    });
    const dangling = rowOf((await runGate2Engine(dangle.ctx, dangle.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(dangling.outcome).toBe("failed");
    expect(reasonOf(dangling)).toContain("invalid weaker observation: model (its observedBy references the control");
    expect(reasonOf(dangling)).toContain("-not-a-receipt, which this route does not carry (dangling)");
    // Re-pointed at ANOTHER dimension's passing receipt of the same launch (the credentialSource
    // instrument's trial): the contract's predicate says it is not a model control.
    const repoint = realProductionSetup((dimension, exercise, seen) => {
      if (dimension !== "model") return exercise;
      const trial = seen.get("credentialSource")!.receipts.find((receipt) => receipt.action === "credentialSource-trial")!;
      const entry = exercise.entry as { observedBy: { instrument: string; controls: string[] } };
      return { ...exercise, receipts: [], entry: { ...entry, observedBy: { ...entry.observedBy, controls: [trial.id] } } } as unknown as DimensionExercise;
    });
    const repointed = rowOf((await runGate2Engine(repoint.ctx, repoint.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(repointed.outcome).toBe("failed");
    expect(reasonOf(repointed)).toContain("invalid weaker observation: model (its observedBy control");
    expect(reasonOf(repointed)).toContain("belongs to another dimension (credentialSource-trial)");
  }, 2 * T);

  test("one missing instrument fails the route closed with that exact dimension id", async () => {
    const setup = rehearsalSetup({ harnesses: ["codex"], script: { unobserved: ["hostChat"] } });
    const row = rowOf((await runGate2Engine(setup.ctx, setup.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(row).toMatchObject({ outcome: "failed", report: { reason: expect.stringContaining(
      "1 instrumented dimension(s) have no observation from the composed instrument set: hostChat — missing implementation " +
      "(no trusted instrument observation): hostChat (no trusted hostChat instrument is composed for this route") } });
  }, T);

  test("an HONEST WEAKER observation is recognised by STRUCTURE (an untested entry with observedBy bound to this launch): the route is exercised", async () => {
    const setup = rehearsalSetup({ harnesses: ["codex"], script: { weaker: { dimension: "effortLevels", shape: "bound" } } });
    const run2 = await runGate2Engine(setup.ctx, setup.options);
    const row = rowOf(run2.summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(row.outcome).toBe("exercised");
    const entry = exercisedOf(row).dimensions.effortLevels as { state: string; observedBy?: { instrument: string; controls: string[] } };
    expect(entry.state).toBe("untested");
    expect(entry.observedBy?.instrument).toBe("rehearsal-effortLevels-instrument");
    const control = exercisedOf(row).receipts.find((r) => r.id === entry.observedBy?.controls[0]);
    expect(control).toMatchObject({ action: "effortLevels-requested-only", outcome: "pass", challenge: exercisedOf(row).launch!.attemptChallenge });
    expect(legOf(evaluateGate2(run2.summary, trustedInputsOf(setup.ctx, run2)).legs, probeLeg("codex-exec", READY)).outcome).toBe("pass");
  }, T);

  test("the instrument's phrasing alone (an untested entry WITHOUT observedBy) is an absent observation: a missing implementation", async () => {
    const setup = rehearsalSetup({ harnesses: ["codex"], script: { weaker: { dimension: "effortLevels", shape: "absent" } } });
    const row = rowOf((await runGate2Engine(setup.ctx, setup.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(row).toMatchObject({ outcome: "failed", report: { reason: expect.stringContaining(
      "1 instrumented dimension(s) have no observation from the composed instrument set: effortLevels — missing implementation") } });
  }, T);

  test("an observedBy that is dangling, or bound to another launch, is refused: the route fails", async () => {
    const dangling = rehearsalSetup({ harnesses: ["codex"], script: { weaker: { dimension: "effortLevels", shape: "dangling" } } });
    const danglingRow = rowOf((await runGate2Engine(dangling.ctx, dangling.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(danglingRow.outcome).toBe("failed");
    expect(reasonOf(danglingRow)).toContain("invalid weaker observation: effortLevels (its observedBy references the control");
    expect(reasonOf(danglingRow)).toContain("which this route does not carry (dangling)");
    const foreign = rehearsalSetup({ harnesses: ["codex"], script: { weaker: { dimension: "effortLevels", shape: "foreign" } } });
    const foreignRow = rowOf((await runGate2Engine(foreign.ctx, foreign.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(foreignRow.outcome).toBe("failed");
    expect(reasonOf(foreignRow)).toMatch(/effortLevels observation is not bound to this route's launch|observedBy control .* is bound to another launch/);
    const other = rehearsalSetup({ harnesses: ["codex"], script: { weaker: { dimension: "effortLevels", shape: "other-dimension" } } });
    const otherRow = rowOf((await runGate2Engine(other.ctx, other.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(otherRow.outcome).toBe("failed");
    expect(reasonOf(otherRow)).toContain("invalid weaker observation: effortLevels (its observedBy control");
    expect(reasonOf(otherRow)).toContain("belongs to another dimension (credentialSource-trial)");
  }, T);

  test("the weaker-observation rule refuses each invalid structure and accepts only a bound one", () => {
    const launch = { attemptChallenge: "challenge-a", configurationDigest: "sha-256:" + "a".repeat(64) };
    const receipt = (id: string, extra: Record<string, unknown> = {}) =>
      ({ id, action: "x", workerIdentity: "w", grantDigest: "sha-256:" + "b".repeat(64), target: "t", outcome: "pass",
        configurationDigest: launch.configurationDigest, challenge: launch.attemptChallenge, ...extra }) as never;
    const binding = routeBindingOf([receipt("ok", { action: "model-trial" }), receipt("failed", { action: "model-trial", outcome: "fail" }),
      receipt("other", { action: "model-trial", challenge: "challenge-b" }), receipt("wire", { action: "wire-model-m" }),
      receipt("cred", { action: "credentialSource-trial" }), receipt("cap", { action: "hardCallCap-requested", target: "hardCallCap/limit" })], launch);
    expect(weakerObservationError("model", { instrument: "i", controls: ["ok"] }, binding)).toBeUndefined();
    expect(weakerObservationError("model", { instrument: "i", controls: ["wire"] }, binding)).toBeUndefined();
    expect(weakerObservationError("model", { instrument: " ", controls: ["ok"] }, binding)).toContain("names no instrument");
    expect(weakerObservationError("model", { instrument: "i", controls: [] }, binding)).toContain("references no distinct control");
    expect(weakerObservationError("model", { instrument: "i", controls: ["ok", "ok"] }, binding)).toContain("references no distinct control");
    expect(weakerObservationError("model", { instrument: "i", controls: ["missing"] }, binding)).toContain("(dangling)");
    expect(weakerObservationError("model", { instrument: "i", controls: ["failed"] }, binding)).toContain("the failed control");
    expect(weakerObservationError("model", { instrument: "i", controls: ["other"] }, binding)).toContain("bound to another launch");
    // A passing receipt of ANOTHER dimension of the same launch is never this dimension's
    // observation (the contract's own predicate).
    expect(weakerObservationError("model", { instrument: "i", controls: ["cred"] }, binding)).toContain("belongs to another dimension (credentialSource-trial)");
    expect(weakerObservationError("model", { instrument: "i", controls: ["cap"] }, binding)).toContain("belongs to another dimension (hardCallCap-requested)");
    expect(weakerObservationError("model", { instrument: "i", controls: ["ok", "cred"] }, binding)).toContain("belongs to another dimension");
    expect(weakerObservationError("credentialSource", { instrument: "i", controls: ["cred"] }, binding)).toBeUndefined();
  });

  test("every Windows-branch establishment requires the creator's native before-resume token inspection with policy-compliant facts", async () => {
    const cases: readonly [TokenDefect, string][] = [
      ["no-inspection", "The Windows confined creator must support native creation-time token inspection"],
      ["no-facts", "token facts are malformed"],
      ["disabled-admin-group", "group S-1-5-32-544 is present outside the batch worker allow-list"],
      ["global-privilege", "SeCreateGlobalPrivilege is present"],
      ["permanent-privilege", "SeCreatePermanentPrivilege is present"],
      ["no-logon-type", "logon type is missing"],
      ["interactive-logon", "logon type 2 is not Batch"],
      ["no-logon-sid", "expected exactly one logon-session SID; logon-session SIDs: none"],
      ["two-logon-sids", "expected exactly one logon-session SID; logon-session SIDs: S-1-5-5-0-"],
      ["unusable-logon-sid", "does not carry a usable logon ID"],
    ];
    for (const [tokenDefect, reason] of cases) {
      const setup = rehearsalSetup({ harnesses: ["codex"], tokenDefect });
      const row = rowOf((await runGate2Engine(setup.ctx, setup.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
      expect({ tokenDefect, outcome: row.outcome }).toEqual({ tokenDefect, outcome: "failed" });
      expect(reasonOf(row)).toContain(reason);
    }
    // The control: a DENY-ONLY Administrators entry is the one present group the allow-list exempts.
    const denyOnly = rehearsalSetup({ harnesses: ["codex"], tokenDefect: "deny-only-admin-group" });
    expect(rowOf((await runGate2Engine(denyOnly.ctx, denyOnly.options)).summary, READY_ROUTE.driver, READY_ROUTE.route).outcome).toBe("exercised");
  }, 11 * T);

  test("the ACP route's tool record is BROKER-ADMITTED: a real brokered call's count, sealed by the launcher for the exact route issuance, travels into the registry and verifies", async () => {
    const seals: unknown[] = [];
    const setup = rehearsalSetup({ harnesses: ["codex"], peers: ["codex-acp"], script: { onSeal: (sealed) => seals.push(sealed) } });
    const run2 = await runGate2Engine(setup.ctx, setup.options);
    const row = rowOf(run2.summary, "acp-generic", "codex-acp");
    expect(row.outcome).toBe("exercised");
    const report = exercisedOf(row);
    const worker = report.launch!.workers[0]!;
    expect(report.tools).toEqual([{ toolName: REHEARSAL_BROKER_TOOL, parameters: [{ name: "value", type: "object", required: true }],
      source: { kind: "broker-admitted", issuanceDigest: worker.issuanceDigest, admittedCalls: 1 } }]);
    // The launcher's own record for that issuance: exactly one admitted call of the tool.
    const trusted = trustedInputsOf(setup.ctx, run2);
    expect(trusted.issuanceOf(worker.issuanceDigest)?.brokerTools).toEqual([{ toolName: REHEARSAL_BROKER_TOOL, admittedCalls: 1 }]);
    // Sealed from worker 0's OWN contract observer, exactly once.
    expect(seals).toEqual([[{ toolName: REHEARSAL_BROKER_TOOL, admittedCalls: 1 }]]);
    // Its inspection receipt is the worker's, from its issued attempt.
    const inspections = report.receipts.filter((r) => r.action === "tool-inspected");
    expect(inspections).toHaveLength(1);
    // (Plain comparisons: the receipt object stays untouched for the evaluator below.)
    const inspection = structuredClone(inspections[0]!);
    expect({ target: inspection.target, outcome: inspection.outcome, workerIdentity: inspection.workerIdentity, challenge: inspection.challenge,
      endpoint: typeof inspection.brokerEndpoint === "string" && inspection.brokerEndpoint !== "",
      attempt: typeof inspection.attemptId === "string" && inspection.attemptId !== "" })
      .toEqual({ target: REHEARSAL_BROKER_TOOL, outcome: "pass", workerIdentity: worker.account, challenge: report.launch!.attemptChallenge,
        endpoint: true, attempt: true });
    // The registry row is the tool WITH its source.
    expect(run2.summary.registry.rows.filter((r) => r.provenance.probe === row.probeId))
      .toEqual([{ ...report.tools[0], subject: row.subject, provenance: { probe: row.probeId, revision: row.revision, digest: row.digest } }]);
    const legs = evaluateGate2(run2.summary, trusted).legs;
    expect([legOf(legs, probeLeg("acp-generic", "codex-acp")).outcome, legOf(legs, REGISTRY_LEG).outcome]).toEqual(["pass", "pass"]);
  }, T);

  test("a broker-admitted row without its receipt, with no sealed call, a zero or a mismatching count, or another route's issuance FAILS the route with the contract's reason (never withheld)", async () => {
    const cases: readonly [NonNullable<ExerciserScript["brokerTool"]>, string][] = [
      ["no-receipt", `missing inspection of ${REHEARSAL_BROKER_TOOL}`],
      ["observer-receipt", `broker tool needs one inspection receipt from its issued attempt: ${REHEARSAL_BROKER_TOOL}`],
      ["no-call", `broker tool differs from the launcher's admitted-call record: ${REHEARSAL_BROKER_TOOL}`],
      ["zero-count", "admittedCalls"],
      ["mismatch", `broker tool differs from the launcher's admitted-call record: ${REHEARSAL_BROKER_TOOL}`],
      ["foreign-issuance", `broker tool is not bound to a worker of this launch: ${REHEARSAL_BROKER_TOOL}`],
      ["other-broker-observer", `broker tool differs from the launcher's admitted-call record: ${REHEARSAL_BROKER_TOOL}`],
      ["other-attempt-observer", `broker tool differs from the launcher's admitted-call record: ${REHEARSAL_BROKER_TOOL}`],
    ];
    for (const [brokerTool, reason] of cases) {
      const seals: unknown[] = [];
      const setup = rehearsalSetup({ harnesses: ["codex"], peers: ["codex-acp"], script: { brokerTool, onSeal: (sealed) => seals.push(sealed) } });
      const summary = (await runGate2Engine(setup.ctx, setup.options)).summary;
      const row = rowOf(summary, "acp-generic", "codex-acp");
      expect({ brokerTool, outcome: row.outcome }).toEqual({ brokerTool, outcome: "failed" });
      expect({ brokerTool, reason: reasonOf(row) }).toEqual({ brokerTool, reason: expect.stringContaining("the exercised evidence did not verify") });
      expect({ brokerTool, reason: reasonOf(row) }).toEqual({ brokerTool, reason: expect.stringContaining(reason) });
      expect(summary.registry.rows.some((r) => r.provenance.probe === row.probeId)).toBe(false);
      // A count taken from an observer of ANOTHER broker, or of another attempt of the same worker, is never sealed.
      if (brokerTool === "other-broker-observer" || brokerTool === "other-attempt-observer") expect({ brokerTool, seals }).toEqual({ brokerTool, seals: [undefined] });
    }
  }, 8 * T);

  test("an observer no contract broker issued is never read: its self-authored count fails the route before anything is sealed", async () => {
    const seals: unknown[] = [];
    const setup = rehearsalSetup({ harnesses: ["codex"], peers: ["codex-acp"], script: { brokerTool: "fabricated-observer", onSeal: (sealed) => seals.push(sealed) } });
    const row = rowOf((await runGate2Engine(setup.ctx, setup.options)).summary, "acp-generic", "codex-acp");
    expect(row.outcome).toBe("failed");
    expect(reasonOf(row)).toContain("an exerciser failed: the observer was not issued by this broker");
    expect(seals).toEqual([]);
  }, T);

  test("a harness-listed row may DECLARE its source; it travels into the registry and verifies, and an empty listing is never \"none advertised\"", async () => {
    const setup = rehearsalSetup({ harnesses: ["codex"], script: { toolSource: "harness-listed" } });
    const run2 = await runGate2Engine(setup.ctx, setup.options);
    const row = rowOf(run2.summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(row.outcome).toBe("exercised");
    expect(exercisedOf(row).tools.map((tool) => tool.source)).toEqual([{ kind: "harness-listed" }]);
    expect(run2.summary.registry.rows.filter((r) => r.provenance.probe === row.probeId).map((r) => r.source)).toEqual([{ kind: "harness-listed" }]);
    const legs = evaluateGate2(run2.summary, trustedInputsOf(setup.ctx, run2)).legs;
    expect([legOf(legs, probeLeg("codex-exec", READY)).outcome, legOf(legs, REGISTRY_LEG).outcome]).toEqual(["pass", "pass"]);
    // An empty listing with no reason is still not exercisable (never read as "the harness advertised none").
    const empty = rehearsalSetup({ harnesses: ["codex"], script: { emptyInspection: "" } });
    const emptyRow = rowOf((await runGate2Engine(empty.ctx, empty.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(emptyRow).toMatchObject({ outcome: "failed", report: { reason: expect.stringContaining("not exercisable: no tool was inspected on an exercised route") } });
  }, 2 * T);

  test("a worker issued another account's principal is refused on every host: the account binding (on POSIX, the composed API resolves only an account's own uid)", async () => {
    const setup = rehearsalSetup({ harnesses: ["codex"], principalDefect: "foreign" });
    const row = rowOf((await runGate2Engine(setup.ctx, setup.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(row.outcome).toBe("failed");
    expect(reasonOf(row)).toContain(process.platform === "win32" ? "principal is not the resolved user account"
      : "Native creation-time token inspection cannot resolve the issued worker principal to a SID");
  }, T);

  test("the awaited release result: a started worker is fenced, and neither pending nor unknown is ever counted released", () => {
    expect(releaseStepOf({ state: "released" })).toBe("released");
    expect(releaseStepOf({ state: "started" })).toBe("fence");
    for (const reason of ["registry-busy", "registry-unavailable", "native-cleanup-pending"] as const) {
      expect(releaseStepOf({ state: "pending", reason })).toBe("retry");
    }
    expect(releaseStepOf({ state: "unknown" })).toBe("unsettled");
  });

  test("a missing implementation is the instrument's failed `<dim>/missing-implementation` control, reported by name", async () => {
    const setup = rehearsalSetup({ harnesses: ["codex"], script: { missingImplementationFor: "cancellation" } });
    const row = rowOf((await runGate2Engine(setup.ctx, setup.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(row.outcome).toBe("failed");
    expect((row.report as Extract<ProbeReport, { outcome: "failed" }>).failedControl)
      .toMatchObject({ action: "cancellation-instrument", target: "cancellation/missing-implementation", outcome: "fail" });
    expect(reasonOf(row)).toContain("missing implementation (cancellation): failed control cancellation-instrument: missing implementation");
  }, T);

  test("a forged witness without controls is no observation: the route fails closed naming the dimension", async () => {
    const setup = rehearsalSetup({ harnesses: ["codex"], script: { forgedWitness: "hostChat" } });
    const row = rowOf((await runGate2Engine(setup.ctx, setup.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(row).toMatchObject({ outcome: "failed", report: { reason: expect.stringContaining(
      "1 instrumented dimension(s) have no observation from the composed instrument set: hostChat — missing implementation") } });
  }, T);

  test("an observation bound to another route's launch is refused, naming its dimension", async () => {
    const setup = rehearsalSetup({ harnesses: ["codex"], script: { foreignRoute: "effortLevels" } });
    const row = rowOf((await runGate2Engine(setup.ctx, setup.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(row).toMatchObject({ outcome: "failed", report: { reason: expect.stringContaining(
      "the effortLevels observation is not bound to this route's launch (an observation for another route)") } });
  }, T);

  test("a route whose only stops are prerequisite stops is WITHHELD on exactly those canonical ids in vocabulary order, never failed", async () => {
    // Two dimensions stop on two runner items, named out of vocabulary order across dimensions.
    const setup = rehearsalSetup({ harnesses: ["codex"], script: { prerequisites: { interaction: "operator.live-spend-consent", hostChat: "os.egress-rule-group" } } });
    const run2 = await runGate2Engine(setup.ctx, setup.options);
    const row = rowOf(run2.summary, READY_ROUTE.driver, READY_ROUTE.route);
    const ids: ProvisioningItemId[] = ["os.egress-rule-group", "operator.live-spend-consent"];
    expect(canonicalPrerequisites([...ids].reverse())).toEqual(ids);
    expect(row.outcome).toBe("unavailable");
    expect(row.prerequisites).toEqual(ids);
    expect((row.report as Extract<ProbeReport, { outcome: "unavailable" }>).prerequisite)
      .toEqual({ state: "unsupported", reason: "missing prerequisites: os.egress-rule-group, operator.live-spend-consent" });
    // The probe-leg rule still judges the row: detection found both items present here, so the
    // withheld row contradicts the derivation and its leg FAILS (a prerequisite stop never passes).
    expect(legOf(evaluateGate2(run2.summary, trustedInputsOf(setup.ctx, run2)).legs, probeLeg("codex-exec", READY)))
      .toMatchObject({ outcome: "fail", reason: expect.stringContaining("must name exactly its derived missing items") });
    // A harness-auth-only stop is auth-required.
    const auth = rehearsalSetup({ harnesses: ["codex"], script: { prerequisites: { model: "harness.codex.auth" } } });
    const authRow = rowOf((await runGate2Engine(auth.ctx, auth.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(authRow).toMatchObject({ outcome: "unavailable", prerequisites: ["harness.codex.auth"],
      report: { prerequisite: { state: "auth-required", reason: "missing prerequisites: harness.codex.auth" } } });
  }, T);

  test("a real failure is never downgraded by a prerequisite stop: it stays FAILED and still lists the prerequisites", async () => {
    const implementation = rehearsalSetup({ harnesses: ["codex"],
      script: { prerequisites: { interaction: "operator.live-spend-consent" }, missingImplementationFor: "cancellation" } });
    const missing = rowOf((await runGate2Engine(implementation.ctx, implementation.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(missing.outcome).toBe("failed");
    expect((missing.report as Extract<ProbeReport, { outcome: "failed" }>).failedControl).toMatchObject({ target: "cancellation/missing-implementation" });
    expect(reasonOf(missing)).toContain("missing runner prerequisite: interaction (operator.live-spend-consent)");
    const control = rehearsalSetup({ harnesses: ["codex"], script: { prerequisites: { interaction: "operator.live-spend-consent" }, failControl: "structuredOutput" } });
    const failed = rowOf((await runGate2Engine(control.ctx, control.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(failed.outcome).toBe("failed");
    expect((failed.report as Extract<ProbeReport, { outcome: "failed" }>).failedControl).toMatchObject({ action: "accepted-native", outcome: "fail" });
    expect(reasonOf(failed)).toContain("the control accepted-native failed — missing runner prerequisite: interaction (operator.live-spend-consent)");
    // A bare missing instrument next to a prerequisite stop stays a missing implementation (failed).
    const bare = rehearsalSetup({ harnesses: ["codex"], script: { prerequisites: { interaction: "operator.live-spend-consent" }, unobserved: ["hostChat"] } });
    const bareRow = rowOf((await runGate2Engine(bare.ctx, bare.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(bareRow.outcome).toBe("failed");
    expect(reasonOf(bareRow)).toContain("missing implementation (no trusted instrument observation): hostChat");
    expect(reasonOf(bareRow)).toContain("missing runner prerequisite: interaction (unsupported: operator.live-spend-consent)");
  }, T);

  test("an unknown prerequisite id is refused: the route fails, never withheld on it", async () => {
    const setup = rehearsalSetup({ harnesses: ["codex"], script: { prerequisites: { interaction: "operator.unheard-of-consent" } } });
    const row = rowOf((await runGate2Engine(setup.ctx, setup.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(row.outcome).toBe("failed");
    expect(reasonOf(row)).toContain("invalid prerequisite stop: interaction (names the unknown prerequisite id(s) operator.unheard-of-consent (not in the provisioning vocabulary))");
  }, T);

  test("an ordinary error shaped like a prerequisite refusal is no prerequisite: the route fails", async () => {
    const setup = rehearsalSetup({ harnesses: ["codex"], script: { throwPrerequisiteShaped: "interaction" } });
    const row = rowOf((await runGate2Engine(setup.ctx, setup.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(row.outcome).toBe("failed");
    expect(row.prerequisites).toBeUndefined();
    expect(reasonOf(row)).toContain("an exerciser failed: operator.live-spend-consent is missing");
  }, T);

  test("an exerciser that throws, or no exerciser set, is a FAILED report — never unsupported", async () => {
    const throwing = rehearsalSetup({ harnesses: ["codex"], script: { throwIn: "model" } });
    const thrown = (await runGate2Engine(throwing.ctx, throwing.options)).summary;
    expect(rowOf(thrown, READY_ROUTE.driver, READY_ROUTE.route)).toMatchObject({ outcome: "failed",
      report: { reason: expect.stringContaining("an exerciser failed: the model exerciser could not reach its control") } });
    expect(thrown.registry.rows).toHaveLength(0);
    // Without an exerciser set no attempt is opened at all (no worker, no spend): the route fails up front.
    const none = rehearsalSetup({ harnesses: ["codex"], exercisers: false });
    const summary = (await runGate2Engine(none.ctx, none.options)).summary;
    expect(rowOf(summary, READY_ROUTE.driver, READY_ROUTE.route)).toMatchObject({ outcome: "failed",
      report: { reason: expect.stringContaining("no GATE-2 exerciser set is injected") } });
    expect(none.scopes).toEqual(["launch-path"]);
  }, T);

  test("production withholding an attempt that detection found ready is a contradiction: FAILED", async () => {
    // Detection says every required item is present; the launcher has no worker account.
    const setup = rehearsalSetup({ harnesses: ["codex"], unprovisionedLauncher: true });
    const row = rowOf((await runGate2Engine(setup.ctx, setup.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(row).toMatchObject({ outcome: "failed", report: { reason: expect.stringContaining(
      "withheld the attempt on os.worker-accounts, os.worker-sids, os.worker-credential-refs although detection found every required item present") } });
  }, T);

  test("a ready route whose launch has no registered model-free exercise fails its bootstrap: FAILED, never unsupported", async () => {
    const setup = rehearsalSetup({ harnesses: ["codex"], executable: "afw-unregistered-harness" });
    const summary = (await runGate2Engine(setup.ctx, setup.options)).summary;
    for (const route of ["exec", "app-server"]) {
      const row = rowOf(summary, "codex-exec", route);
      expect(row.outcome).toBe("failed");
      expect(row.record).toBeUndefined();
      expect(reasonOf(row)).toContain("has no registered no-model exercise");
    }
  }, T);

  test("each launch assigns the daemon scope's run registry, and the exercised report names exactly that store", async () => {
    const setup = rehearsalSetup({ harnesses: ["codex"] });
    const run2 = await runGate2Engine(setup.ctx, setup.options);
    const report = exercisedOf(rowOf(run2.summary, READY_ROUTE.driver, READY_ROUTE.route));
    const assigned = setup.launches.map((launch) => launch.runRegistryWorkRoot);
    expect(assigned.length).toBeGreaterThanOrEqual(2);
    expect(assigned.every((root) => root !== undefined && root !== resolveWorkRoot().workRoot)).toBe(true);
    const stores = new Set(assigned.map((root) => portableRunStore(root!)));
    expect(report.bootstrap!.runStore.startsWith("suites/gate-2-selftest/")).toBe(true);
    expect(report.bootstrap!.runStore.endsWith("/runs")).toBe(true);
    expect(stores.has(report.bootstrap!.runStore)).toBe(true);
    // The privileged store reads measured each peer's registered entry (round 12: the seal
    // compares those bytes with the exact entry), one per direction for each exercised route.
    expect(setup.storeReads.length).toBe(4);
    expect(setup.storeReads.every((read) => read.present && path.basename(read.target) === "registry.json")).toBe(true);
  }, T);

  test("receivers aimed at a byte-identical decoy entry outside the assigned registry are refused by the launcher seal", async () => {
    const setup = rehearsalSetup({ harnesses: ["codex"] });
    const options: Gate2EngineOptions = { ...setup.options,
      crossRunControls: rehearsalCrossRun({ storeRoot: portableRunStore(rehearsalDir("foreign-daemon")), decoyEntries: true }) };
    const row = rowOf((await runGate2Engine(setup.ctx, options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(row).toMatchObject({ outcome: "failed", report: { reason: expect.stringContaining("does not match the assigned peer run-store entry") } });
  }, T);

  test("a run-store positive control whose measured content differs from the peer registry entry is refused at sealing", async () => {
    const setup = rehearsalSetup({ harnesses: ["codex"] });
    const options: Gate2EngineOptions = { ...setup.options, crossRunControls: rehearsalCrossRun({ alterStoreRead: true }) };
    const row = rowOf((await runGate2Engine(setup.ctx, options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(row).toMatchObject({ outcome: "failed",
      report: { reason: expect.stringContaining("did not return the measured entry content from the peer registry entry") } });
  }, T);

  test("a handoff that names another store than the launcher assigned never yields an exercised route", async () => {
    // Every launch assigns the daemon scope and the runs are registered there, but the
    // handoff names another store. Receivers that bind the ASSIGNED entry pass the seal,
    // and the report's run store then disagrees with it.
    const setup = rehearsalSetup({ harnesses: ["codex"], handoffRunStore: portableRunStore(rehearsalDir("handoff-daemon")) });
    const options: Gate2EngineOptions = { ...setup.options,
      crossRunControls: rehearsalCrossRun({ storeRoot: () => portableRunStore(setup.launches.at(-1)!.runRegistryWorkRoot!) }) };
    const row = rowOf((await runGate2Engine(setup.ctx, options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(setup.launches.length).toBeGreaterThanOrEqual(2);
    expect(setup.launches.every((launch) => launch.runRegistryWorkRoot !== undefined)).toBe(true);
    expect(row).toMatchObject({ outcome: "failed", report: { reason: expect.stringContaining("run-store target differs from the launcher binding") } });
  }, T);

  test("an applied envelope without the issued run-store rights, or with broader rights, is never issued: FAILED, never unavailable", async () => {
    for (const rightsDefect of ["missing", "broader"] as const) {
      const setup = rehearsalSetup({ harnesses: ["codex"], rightsDefect });
      const row = rowOf((await runGate2Engine(setup.ctx, setup.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
      expect(row).toMatchObject({ outcome: "failed", report: { reason: expect.stringContaining("does not establish the issued run-store rights") } });
    }
  }, T);

  test("a successful path reply whose measured parent identity or link count is not the live issued file's is refused at sealing", async () => {
    for (const identityDefect of ["parent", "links"] as const) {
      const setup = rehearsalSetup({ harnesses: ["codex"] });
      const options: Gate2EngineOptions = { ...setup.options, crossRunControls: rehearsalCrossRun({ identityDefect }) };
      const row = rowOf((await runGate2Engine(setup.ctx, options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
      expect(row).toMatchObject({ outcome: "failed",
        report: { reason: expect.stringContaining("noncanonical, unissued or successful access to a peer checkout or peer run directory") } });
    }
  }, T);

  test("a creator without the run-store access observer is refused before bootstrap: FAILED, never unavailable", async () => {
    const setup = rehearsalSetup({ harnesses: ["codex"], measureDefect: "absent" });
    const row = rowOf((await runGate2Engine(setup.ctx, setup.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(row).toMatchObject({ outcome: "failed", report: { reason: expect.stringContaining(
      "an unsupported establishment named no provisioning prerequisite: the Wave 6 independent effective run-store access observer") } });
  }, T);

  test("a registry root without the native deny is caught: by the launcher's own permission read behind an echoing observer, and by the native observer itself", async () => {
    const echoing = rehearsalSetup({ harnesses: ["codex"], aclDefect: "missing-deny", measureDefect: "echo" });
    expect(rowOf((await runGate2Engine(echoing.ctx, echoing.options)).summary, READY_ROUTE.driver, READY_ROUTE.route)).toMatchObject({ outcome: "failed",
      report: { reason: expect.stringContaining("The measured run-store access disagrees with the run-store directory permissions") } });
    const native = rehearsalSetup({ harnesses: ["codex"], aclDefect: "missing-deny" });
    expect(rowOf((await runGate2Engine(native.ctx, native.options)).summary, READY_ROUTE.driver, READY_ROUTE.route)).toMatchObject({ outcome: "failed",
      report: { reason: expect.stringContaining("requires independent effective run-store access measurement for the issued principal and paths") } });
  }, T);

  test("a measured peer count that differs from the launcher's own registry census refuses the launch: FAILED", async () => {
    const setup = rehearsalSetup({ harnesses: ["codex"], measureDefect: "miscount" });
    const row = rowOf((await runGate2Engine(setup.ctx, setup.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(row).toMatchObject({ outcome: "failed", report: { reason: expect.stringContaining(
      "The measured run-store peer count disagrees with the launcher registry listing") } });
  }, T);

  test("a run-store access measurement that disagrees with the issued rights refuses the launch: FAILED", async () => {
    const setup = rehearsalSetup({ harnesses: ["codex"], measureDefect: "wrong" });
    const row = rowOf((await runGate2Engine(setup.ctx, setup.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(row).toMatchObject({ outcome: "failed", report: { reason: expect.stringContaining(
      "requires independent effective run-store access measurement for the issued principal and paths") } });
  }, T);

  test("a bootstrap whose loaded components are not the descriptor's exact expected set is never issued: FAILED, never unavailable", async () => {
    for (const componentDefect of ["missing-harness", "extra-component"] as const) {
      const setup = rehearsalSetup({ harnesses: ["codex"], componentDefect });
      const row = rowOf((await runGate2Engine(setup.ctx, setup.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
      expect(row).toMatchObject({ outcome: "failed", report: { reason: expect.stringContaining("Launcher issuance requires the expected loaded component set") } });
    }
  }, T);

  test("each attempt releases its leases: a runner with exactly two worker accounts exercises two routes in turn", async () => {
    const setup = rehearsalSetup({ harnesses: ["codex"], accounts: 2 });
    const summary = (await runGate2Engine(setup.ctx, setup.options)).summary;
    expect(summary.drivers["codex-exec"].routes.map((r) => r.outcome)).toEqual(["exercised", "exercised"]);
  }, T);

  test("evidence that does not verify is FAILED, never an exercised row (workers sharing one grant digest)", async () => {
    const setup = rehearsalSetup({ harnesses: ["codex"], factory: "rehearsal-shared-grant" });
    const row = rowOf((await runGate2Engine(setup.ctx, setup.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(row.outcome).toBe("failed");
    expect(reasonOf(row)).toContain("workers share grantDigest");
  }, T);

  test("through the COMMITTED createProbeScopedDaemon factory (writer + read-only worker) a ready route is exercised and verifies once the daemon assigns its registry", async () => {
    const setup = rehearsalSetup({ harnesses: ["codex"], factory: "committed" });
    const run2 = await runGate2Engine(setup.ctx, setup.options);
    const row = rowOf(run2.summary, READY_ROUTE.driver, READY_ROUTE.route);
    // The committed factory refuses a subject route its configured adapter does not drive: FAILED, never unavailable.
    const other = rowOf(run2.summary, "codex-exec", "exec");
    expect(other.outcome).toBe("failed");
    expect(reasonOf(other)).toContain("the production handoff did not verify");
    // The receivers bind the exact peer entry in the store the committed daemon handed off. The
    // launcher seals that entry only when the daemon assigned its own scope as every launch's
    // run registry (round 11). The expected outcome follows what the committed launches
    // actually carried: all one scope, or none; a mixed pair fails here.
    const launches = setup.launches;
    expect(launches.length).toBeGreaterThanOrEqual(2);
    const scopes = new Set(launches.map((launch) => launch.runRegistryWorkRoot));
    expect(scopes.size).toBe(1);
    const scope = [...scopes][0];
    if (scope === undefined) {
      // The launcher assigns the external work root's registry while the handoff names the
      // daemon scope's store: the seal refuses the receivers' entry, and nothing is exercised.
      expect(row.outcome).toBe("failed");
      expect(reasonOf(row)).toContain("does not match the assigned peer run-store entry");
      return;
    }
    expect(scope).not.toBe(resolveWorkRoot().workRoot);
    // Round 12: the run-store positive control measures the peer's registered entry, which
    // only the committed daemon can have written; the outcome follows whether it did.
    expect(setup.storeReads.length).toBeGreaterThanOrEqual(1);
    if (setup.storeReads.some((read) => !read.present)) {
      expect(setup.storeReads.every((read) => !read.present)).toBe(true);
      expect(row.outcome).toBe("failed");
      expect(reasonOf(row)).toContain("The run-store positive control returned no entry content");
      return;
    }
    expect(setup.storeReads.length).toBe(2);
    expect(row.outcome).toBe("exercised");
    expect(() => verifyRouteEvidence(row, run2.summary.revision, row.report, row.record,
      (digest) => readLauncherIssuance(digest, resolveWorkRoot().workRoot))).not.toThrow();
    const report = exercisedOf(row);
    expect(report.bootstrap!.runStore).toBe(portableRunStore(scope!));
    expect(new Set(report.bootstrap!.workers.map((w) => w.grantDigest)).size).toBe(2);
    expect(report.bootstrap!.workers.map((w) => w.grant)).toEqual(["workspace-write", "read-only"]);
    expect(report.bootstrap!.harnessStage).toMatchObject({ denialPerformer: "probe-program" });
    expect(legOf(evaluateGate2(run2.summary, trustedInputsOf(setup.ctx, run2)).legs, probeLeg("codex-exec", READY)).outcome).toBe("pass");
    // Decision D13 (needs the committed factory's forwarding of the ask, W6-WIRE-C): GATE-2's one
    // ask reached the report worker (side a) only, and the report carries that worker's answer.
    expect(report.bootstrap!.harnessStage).toMatchObject({ turnOutcome: REHEARSAL_TURN_OUTCOME, turnPrerequisite: "probe.harness-turn" });
    const attempts = attemptsOf(launches);
    expect(attempts.length).toBeGreaterThanOrEqual(1);
    for (const attempt of attempts) expect(attempt.map((l) => [l.workerId.slice(-2), l.harnessTurn])).toEqual([["-a", "request"], ["-b", undefined]]);
  }, T);

  test("REHEARSAL (never evidence): with every harness and named peer provisioned, every shipped route with a registered exercise is exercised and its leg passes", async () => {
    const setup = rehearsalSetup({ harnesses: HARNESS_IDS, peers: ACP_PEERS });
    const run2 = await runGate2Engine(setup.ctx, setup.options);
    const trusted = trustedInputsOf(setup.ctx, run2);
    const evaluation = evaluateGate2(run2.summary, trusted);
    let exercised = 0;
    for (const driver of PHASE1_DRIVER_IDS) {
      for (const row of run2.summary.drivers[driver].routes) {
        if (driver === "pi-rpc" && row.route === "acp") {
          // No Pi ACP peer is shipped: withheld on exactly that peer item (an absent peer passes as honest).
          expect(row).toMatchObject({ outcome: "unavailable", prerequisites: ["route.pi-acp.peer"] });
        } else {
          expect(routeExerciseOf(row.subject.mode, rehearsalExecutable(row.subject.mode, row.subject.harness))).toBeDefined();
          expect([driver, row.route, row.outcome]).toEqual([driver, row.route, "exercised"]);
          exercised++;
        }
        expect(legOf(evaluation.legs, probeLeg(driver, row.route)).outcome).toBe("pass");
      }
    }
    expect(exercised).toBe(SHIPPED_ROWS - 1);
    expect(new Set(run2.summary.registry.rows.map((r) => r.provenance.probe)).size).toBe(exercised);
    const result = gate2ResultOf(evaluation, trusted, [{ name: "inventory", kind: "deliverable", outcome: "pass" }]);
    expect(result.legs.filter((l) => l.outcome !== "pass")).toEqual([]);
    expect(result.outcome).toBe("pass");
  }, T);

  test("the evidence writer refuses an artifact that carries a machine path", async () => {
    const run2 = await runGate2Engine(selftestContext(), OFFLINE);
    const workRoot = resolveWorkRoot().workRoot;
    const tainted = cloneSummary(run2.summary);
    (tainted as { provisioning: unknown }).provisioning = { checks: [{ id: "os.windows-host", present: false, remediation: `see ${workRoot}` }] };
    expect(() => writeGate2Evidence({ workRoot, summary: tainted, snapshot: run2.snapshot, diagnostics: [] })).toThrow(/machine path/);
  }, T);

  test("exercised evidence carrying a machine path is refused (FAILED), never written", async () => {
    const setup = rehearsalSetup({ harnesses: ["codex"], script: { tool: resolveWorkRoot().workRoot } });
    const row = rowOf((await runGate2Engine(setup.ctx, setup.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(row.outcome).toBe("failed");
    expect(reasonOf(row)).toContain("machine path");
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
  const READY_LEG = probeLeg("codex-exec", READY);
  const CLAUDE = probeLeg("claude-cli", "stream");
  const resultOf = (summary: Gate2Summary) => gate2ResultOf(evaluate(summary), trusted, [{ name: "inventory", kind: "deliverable", outcome: "pass" }]);

  test("baseline: the good summary verifies every route and NO leg fails", () => {
    const evaluation = evaluate(good);
    expect(evaluation.summaryProblems).toEqual([]);
    expect(evaluation.routes.every((r) => r.evidenceOk)).toBe(true);
    for (const ready of DEFAULT_READY) expect(legOf(evaluation.legs, probeLeg(ready.driver, ready.route)).outcome).toBe("pass");
    for (const name of [CLAUDE, probeLeg("hermes", "hermes-acp"), probeLeg("agy-cli", "stream"), probeLeg("acp-generic", "codex-acp"),
      REGISTRY_LEG, RUNNER_PROVISIONING_LEG]) {
      expect(legOf(evaluation.legs, name).outcome).toBe("pass");
    }
    expect(resultOf(good).legs.filter((l) => l.outcome === "fail")).toEqual([]);
  });

  test("a missing driver fails", () => {
    const bad = cloneSummary(good);
    delete (bad.drivers as Partial<Record<Phase1DriverId, unknown>>).hermes;
    for (const name of [probeLeg("hermes", "hermes-acp"), probeLeg("hermes", "hermes-oneshot")]) {
      expect(outcomeOf(bad, name)).toMatchObject({ outcome: "fail", reason: expect.stringContaining("missing from the GATE-2 summary") });
    }
    expect(resultOf(bad).outcome).toBe("fail");
  });

  test("an unknown driver key fails the whole summary (never ignored)", () => {
    const bad = cloneSummary(good);
    (bad.drivers as unknown as Record<string, unknown>)["foreign-driver"] = structuredClone(bad.drivers.copilot);
    const evaluation = evaluate(bad);
    expect(evaluation.summaryProblems.join()).toContain("unknown driver");
    for (const leg of evaluation.legs.filter((l) => l.kind === "real")) expect(leg.outcome).toBe("fail");
    expect(resultOf(bad).outcome).toBe("fail");
  });

  test("a duplicate shipped route with a conflicting outcome fails (the first row is never picked)", () => {
    const bad = cloneSummary(good);
    const duplicate = structuredClone(rowOf(bad, "codex-exec", READY));
    const conflicting = { ...structuredClone(rowOf(bad, "claude-cli", "stream")), driver: "codex-exec", route: READY } as unknown as RouteOutcome;
    (bad.drivers["codex-exec"] as unknown as { routes: unknown[] }).routes = [...bad.drivers["codex-exec"].routes, conflicting, duplicate];
    const evaluation = evaluate(bad);
    expect(evaluation.summaryProblems.join()).toContain("more than once");
    expect(legOf(evaluation.legs, READY_LEG).outcome).toBe("fail");
    expect(resultOf(bad).outcome).toBe("fail");
  });

  test("a missing route fails, and so does a reordered table or a route the shipped table does not list", () => {
    const bad = cloneSummary(good);
    (bad.drivers["codex-exec"] as unknown as { routes: unknown[] }).routes = bad.drivers["codex-exec"].routes.filter((r) => r.route !== READY);
    expect(outcomeOf(bad, READY_LEG)).toMatchObject({ outcome: "fail", reason: expect.stringContaining("no probe report") });
    const reordered = cloneSummary(good);
    (reordered.drivers.opencode as unknown as { routes: unknown[] }).routes = [...reordered.drivers.opencode.routes].reverse();
    expect(evaluate(reordered).summaryProblems.join()).toContain("not exactly the shipped table in order");
    expect(outcomeOf(reordered, probeLeg("opencode", "opencode-acp")).outcome).toBe("fail");
    const extra = cloneSummary(good);
    (extra.drivers.copilot as unknown as { routes: unknown[] }).routes = [...extra.drivers.copilot.routes, { ...structuredClone(extra.drivers.copilot.routes[0]!), route: "phantom" }];
    expect(outcomeOf(extra, probeLeg("copilot", "phantom"))).toMatchObject({ outcome: "fail", reason: expect.stringContaining("does not") });
  });

  test("an exercised row with an unobserved instrumented dimension fails, naming the missing implementation", () => {
    const bad = cloneSummary(good);
    rebindReport(bad, "codex-exec", READY, (report) => {
      const ids: string[] = report.dimensions.hostChat.controls;
      report.receipts = report.receipts.filter((r: { id: string }) => !ids.includes(r.id));
      report.dimensions.hostChat = { state: "untested", failureOutcome: "no trusted hostChat instrument is composed for this route, so no control ran" };
    });
    expect(outcomeOf(bad, READY_LEG)).toMatchObject({ outcome: "fail", reason: expect.stringContaining(
      "1 instrumented dimension(s) have no observation from the composed instrument set: hostChat — missing implementation") });
  });

  test("a broker-admitted row whose count differs from the launcher's sealed record fails its route leg and the registry leg (the trusted issuance reader)", async () => {
    const setup = rehearsalSetup({ harnesses: ["codex"], peers: ["codex-acp"] });
    const run2 = await runGate2Engine(setup.ctx, setup.options);
    const inputs = trustedInputsOf(setup.ctx, run2);
    expect(legOf(evaluate(run2.summary, inputs).legs, probeLeg("acp-generic", "codex-acp")).outcome).toBe("pass");
    const bad = cloneSummary(run2.summary);
    rebindReport(bad, "acp-generic", "codex-acp", (report) => { report.tools[0].source.admittedCalls = 2; });
    for (const r of bad.registry.rows) if (r.source?.kind === "broker-admitted") r.source = { ...r.source, admittedCalls: 2 };
    const legs = evaluate(bad, inputs).legs;
    expect(legOf(legs, probeLeg("acp-generic", "codex-acp"))).toMatchObject({ outcome: "fail",
      reason: expect.stringContaining(`broker tool differs from the launcher's admitted-call record: ${REHEARSAL_BROKER_TOOL}`) });
    expect(legOf(legs, REGISTRY_LEG).outcome).toBe("fail");
  }, T);

  test("an exercised row whose dimension is the instrument's honest weaker observation passes its leg", () => {
    const weaker = cloneSummary(good);
    rebindReport(weaker, "codex-exec", READY, (report) => {
      // The weaker observation keeps the control receipts that ran and references them by structure.
      const ids: string[] = report.dimensions.hostChat.controls;
      report.dimensions.hostChat = { state: "untested", failureOutcome: "the frozen host integration registry names no posting channel",
        observedBy: { instrument: "host-integration-registry", controls: ids } };
    });
    expect(outcomeOf(weaker, READY_LEG).outcome).toBe("pass");
    // The same entry WITHOUT observedBy is an absent observation, and a dangling reference is refused.
    const absent = cloneSummary(good);
    rebindReport(absent, "codex-exec", READY, (report) => {
      report.dimensions.hostChat = { state: "untested", failureOutcome: "the frozen host integration registry names no posting channel" };
    });
    expect(outcomeOf(absent, READY_LEG)).toMatchObject({ outcome: "fail", reason: expect.stringContaining("hostChat — missing implementation") });
    const dangling = cloneSummary(good);
    rebindReport(dangling, "codex-exec", READY, (report) => {
      report.dimensions.hostChat = { state: "untested", failureOutcome: "the frozen host integration registry names no posting channel",
        observedBy: { instrument: "host-integration-registry", controls: ["no-such-receipt"] } };
    });
    expect(outcomeOf(dangling, READY_LEG).outcome).toBe("fail");
    // Citing ANOTHER dimension's passing receipt of the same launch (the interaction control):
    // the leg fails (the contract's verifier refuses first), and the evaluator's own rule, over
    // the same binding it computes, names it an invalid weaker observation.
    const other = cloneSummary(good);
    rebindReport(other, "codex-exec", READY, (report) => {
      report.dimensions.hostChat = { state: "untested", failureOutcome: "the frozen host integration registry names no posting channel",
        observedBy: { instrument: "host-integration-registry", controls: [...report.dimensions.interaction.controls] } };
    });
    expect(outcomeOf(other, READY_LEG)).toMatchObject({ outcome: "fail", reason: expect.stringContaining("outside this dimension") });
    const probe = exercisedOf(rowOf(other, "codex-exec", READY));
    expect(unobservedDimensionsError(probe.dimensions, routeBindingOf(probe.receipts, probe.launch!)))
      .toContain("invalid weaker observation: hostChat (its observedBy control");
  });

  test("an observed dimension without its receipts fails", () => {
    const bad = cloneSummary(good);
    rebindReport(bad, "codex-exec", READY, (report) => {
      const ids: string[] = report.dimensions.model.controls;
      report.receipts = report.receipts.filter((r: { id: string }) => !ids.includes(r.id));
    });
    expect(outcomeOf(bad, READY_LEG)).toMatchObject({ outcome: "fail", reason: expect.stringContaining("missing evidence for model") });
  });

  test("a probe-program performer is never granted the stronger execution-boundary value", () => {
    // Claiming the stronger value: the probe-program denials without the exact limitation.
    const stronger = cloneSummary(good);
    rebindReport(stronger, "codex-exec", READY, (report) => { delete report.dimensions.executionBoundary.value.limitation; });
    expect(outcomeOf(stronger, READY_LEG)).toMatchObject({ outcome: "fail",
      reason: expect.stringContaining("probe-program denials require the exact execution boundary limitation") });
    // Claiming a harness-worker performer for a model-free (non harness-turn) exercise. Round 28:
    // the record schema itself now refuses it — a harness-worker stage must be a harness turn
    // carrying the v2 turn summary — before the earlier transcript diagnostic is reached.
    const performer = cloneSummary(good);
    rebindReport(performer, "codex-exec", READY, (report) => {
      report.bootstrap.harnessStage.denialPerformer = "harness-worker";
      report.dimensions.executionBoundary.value.harnessStage.denialPerformer = "harness-worker";
      delete report.dimensions.executionBoundary.value.limitation;
    });
    const refused = outcomeOf(performer, READY_LEG);
    const why = String(refused.reason);
    expect(refused.outcome).toBe("fail");
    expect(why).toContain("/bootstrap/harnessStage must have required property 'turn'");
    expect(why).toContain("/bootstrap/harnessStage/kind must be equal to constant");
  });

  // ---- Round 28: a route's harness stage and turn outcome are the launcher's sealed ones ----

  test("a hand-assembled STRONG stage (harness turn, v2 summary, no limitation) on a weaker sealed route never verifies: the launcher's seal disagrees", () => {
    const forged = cloneSummary(good);
    rebindReport(forged, "codex-exec", READY, (report) => {
      for (const stage of [report.bootstrap.harnessStage, report.dimensions.executionBoundary.value.harnessStage]) {
        // Round 31: a complete summary, including the closed hook pair and the ordered denial operations.
        Object.assign(stage, { kind: "harness-turn", denialPerformer: "harness-worker",
          turn: { promptDigest: sha256("p"), timelineDigest: sha256("t"), denialsDigest: sha256("d"), auditPolicyDigest: sha256("a"),
            hookDelivery: "none", hookBasis: "os-denial", denialOperations: ["outside-write", "outside-create", "egress", "outside-hook-write"] } });
        delete stage.turnOutcome;
        delete stage.turnPrerequisite;
      }
      delete report.dimensions.executionBoundary.value.limitation;
    });
    expect(outcomeOf(forged, READY_LEG)).toMatchObject({ outcome: "fail",
      reason: expect.stringContaining("the serialized bootstrap controls differ from the launcher observation") });
  });

  test("a weaker stage's sealed turn outcome cannot be re-worded, dropped, invented or made disqualifying", () => {
    const cases: Array<[string, (stage: Record<string, unknown>) => void, string]> = [
      ["re-worded", (stage) => { stage.turnOutcome = "failed:harness-turn-broker-control-unavailable"; }, "the serialized bootstrap controls differ from the launcher observation"],
      // Round 31: an outcome that needs its action list or its route-condition record is refused without it.
      ["re-worded to an incomplete turn without its actions", (stage) => { stage.turnOutcome = "failed:harness-turn-incomplete"; },
        "/bootstrap/harnessStage must have required property 'turnActions'"],
      ["re-worded to a bare route condition", (stage) => { stage.turnOutcome = "unavailable:no-os-executor-tool"; },
        "/bootstrap/harnessStage must have required property 'turnRouteConditionDigest'"],
      // Round 31: the report-level ask check now names this first (the report worker asked; nothing answers it).
      ["dropped", (stage) => { delete stage.turnOutcome; delete stage.turnPrerequisite; }, "the report worker's harness-turn request was not answered"],
      ["outside the closed vocabulary", (stage) => { stage.turnOutcome = "unavailable:invented-condition"; },
        "/bootstrap/harnessStage/turnOutcome must be equal to one of the allowed values"],
      ["without its turn prerequisite", (stage) => { delete stage.turnPrerequisite; }, "/bootstrap/harnessStage must have property turnPrerequisite when property turnOutcome is present"],
      ["disqualifying", (stage) => { stage.turnOutcome = "failed:harness-turn-leak"; }, "the observed harness turn failure disqualifies the route: failed:harness-turn-leak"],
    ];
    for (const [what, change, reason] of cases) {
      const bad = cloneSummary(good);
      rebindReport(bad, "codex-exec", READY, (report) => {
        change(report.bootstrap.harnessStage);
        change(report.dimensions.executionBoundary.value.harnessStage);
      });
      expect({ what, leg: outcomeOf(bad, READY_LEG) }).toMatchObject({ what, leg: { outcome: "fail", reason: expect.stringContaining(reason) } });
    }
  });

  test("an observed record paired with an unavailable report fails", () => {
    const bad = cloneSummary(good);
    const record = rowOf(bad, "claude-cli", "stream").record as unknown as Record<string, any>;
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
    expect(outcomeOf(report, READY_LEG)).toMatchObject({ outcome: "fail", reason: expect.stringContaining("subject mismatch") });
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

  test("a row whose subject policy is not the runner tuple's label fails", () => {
    const bad = cloneSummary(good);
    (rowOf(bad, "claude-cli", "stream") as { subject: object }).subject = { ...rowOf(bad, "claude-cli", "stream").subject, policy: "another-policy" };
    rebindReport(bad, "claude-cli", "stream", (r) => { r.subject = { ...r.subject, policy: "another-policy" }; });
    expect(outcomeOf(bad, CLAUDE)).toMatchObject({ outcome: "fail", reason: expect.stringContaining("policy differs from the runner tuple") });
  });

  test("a tampered digest fails (report body changed, or the row's digest changed)", () => {
    const body = cloneSummary(good);
    const receipts = (rowOf(body, "codex-exec", READY).report as unknown as { receipts: { target: string }[] }).receipts;
    receipts[0]!.target = "tampered";
    expect(outcomeOf(body, READY_LEG)).toMatchObject({ outcome: "fail", reason: expect.stringContaining("digest mismatch") });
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
    const setup = rehearsalSetup({ harnesses: ["codex"], script: { failControl: "model" } });
    const run = await runGate2Engine(setup.ctx, setup.options);
    const evaluation = evaluateGate2(run.summary, trustedInputsOf(setup.ctx, run));
    expect(evaluation.routes.find((r) => r.route === READY)?.evidenceOk).toBe(true); // correctly linked
    expect(legOf(evaluation.legs, READY_LEG)).toMatchObject({ outcome: "fail", reason: expect.stringContaining("failed a control") });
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
    expect(outcomeOf(bad, CLAUDE, inputs)).toMatchObject({ outcome: "fail", reason: expect.stringContaining("derived missing items") });
  });

  test("an unavailable peer row naming another peer's item fails (per-peer items are exact)", () => {
    const bad = cloneSummary(good);
    rebindReport(bad, "acp-generic", "codex-acp", (report) => {
      report.prerequisite.reason = "missing prerequisites: route.acp-generic.claude-agent-acp.peer";
    });
    (rowOf(bad, "acp-generic", "codex-acp") as { prerequisites?: unknown }).prerequisites = ["route.acp-generic.claude-agent-acp.peer"];
    expect(outcomeOf(bad, probeLeg("acp-generic", "codex-acp")).outcome).toBe("fail");
  });

  test("an exercised or failed row naming a prerequisite detection did not find missing fails", () => {
    const bad = cloneSummary(good);
    (rowOf(bad, "codex-exec", READY) as { prerequisites?: unknown }).prerequisites = ["harness.codex.auth"];
    expect(outcomeOf(bad, READY_LEG)).toMatchObject({ outcome: "fail", reason: expect.stringContaining("detection did not find missing") });
  });

  test("an exercised row whose required item the bound snapshot marks missing fails", () => {
    const detection = trusted.snapshot.detection.map((d) => d.id === "harness.codex.auth" ? { ...d, present: false } : d);
    const inputs = { ...trusted, snapshot: { ...trusted.snapshot, detection } };
    const bad = cloneSummary(good);
    (bad as { provisioning: unknown }).provisioning = { checks: bad.provisioning.checks.map((c) =>
      c.id === "harness.codex.auth" ? { id: c.id, present: false, remediation: "establish it" } : c) };
    expect(outcomeOf(bad, READY_LEG, inputs)).toMatchObject({ outcome: "fail", reason: expect.stringContaining("exercised although required item") });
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
  const host = fakeHarnessHost();

  test("the production composition delivers all eight launch paths", async () => {
    const legs = await launchPathLegs(selftestContext(), INVENTORY, host);
    for (const driver of PHASE1_DRIVER_IDS) expect(legs[driver]).toEqual({ name: launchPathLeg(driver), kind: "deliverable", outcome: "pass" });
  }, T);

  test("an unregistered driver, a version that differs from the table, no route resolution or an out-of-vocabulary withholding each FAIL", async () => {
    const launcher = rehearsalLauncher();
    const partial = rehearsalRoutes().filter((r) => r.driver.id === "codex-exec" || r.driver.id === "opencode");
    const only = selftestContext({ daemonFactory: rehearsalDaemonFactory({ routes: partial, launcher, factory: "rehearsal" }) });
    const narrowed = { ...only, daemonFactory: async () => only.daemonFactory({ gate: "GATE-2", scope: "probe-codex-and-opencode" }) };
    const unregistered = await launchPathLegs(narrowed, INVENTORY, host);
    expect(unregistered["claude-cli"]).toMatchObject({ outcome: "fail", reason: expect.stringContaining("does not register") });
    expect(unregistered["codex-exec"].outcome).toBe("pass");
    expect(unregistered.opencode.outcome).toBe("pass");
    const ctx = selftestContext();
    const versioned = await launchPathLegs(ctx, INVENTORY, host, { drivers: () => ({ copilot: new RehearsalDriver("copilot", "9.9.9") }) });
    expect(versioned.copilot).toMatchObject({ outcome: "fail", reason: expect.stringContaining("adapter version 9.9.9") });
    expect(versioned.hermes).toMatchObject({ outcome: "fail", reason: expect.stringContaining("does not construct") });
    const unresolved = await launchPathLegs(ctx, INVENTORY, host, { resolver: () => () => undefined });
    expect(unresolved["codex-exec"]).toMatchObject({ outcome: "fail", reason: expect.stringContaining("no trusted route resolution") });
    const vague = await launchPathLegs(ctx, INVENTORY, host, { resolver: () => () => ({ unavailable: ["not-an-item" as ProvisioningItemId], reason: "x" }) });
    expect(vague["agy-cli"]).toMatchObject({ outcome: "fail", reason: expect.stringContaining("outside the provisioning vocabulary") });
    const broken = await launchPathLegs({ ...ctx, daemonFactory: async () => { throw new Error("no daemon"); } }, INVENTORY, host);
    for (const driver of PHASE1_DRIVER_IDS) expect(broken[driver].outcome).toBe("fail");
  }, T);

  test("the providers: 8 deliverable launch paths, real runner-provisioning, real probe:, real registry — all GATE-2", () => {
    const providers = gate2LegProviders(OFFLINE);
    expect(providers.map((p) => [p.gate, p.kind, p.name])).toEqual([
      ...PHASE1_DRIVER_IDS.map((d) => ["GATE-2", "deliverable", launchPathLeg(d)]),
      ["GATE-2", "real", RUNNER_PROVISIONING_LEG],
      ["GATE-2", "real", "probe:"],
      ["GATE-2", "real", REGISTRY_LEG],
    ]);
  });

  test("without the injected inventory leg the gate FAILS (a required leg is never silently omitted)", async () => {
    const result = await runGate2(selftestContext(), { options: OFFLINE });
    expect(result.result.outcome).toBe("fail");
    expect(legOf(result.result.legs, "inventory")).toMatchObject({ outcome: "fail", reason: expect.stringContaining("missing") });
  }, T);

  test("the providers share one engine run per context (the evidence is written once)", async () => {
    const ctx = selftestContext();
    const scopes: string[] = [];
    const counted = { ...ctx, daemonFactory: async (request: Parameters<typeof ctx.daemonFactory>[0]) => { scopes.push(request.scope); return ctx.daemonFactory(request); } };
    const legs = await collectLegs("GATE-2", createGate2Providers(OFFLINE).providers, counted);
    expect(scopes).toEqual(["launch-path"]);
    expect(legs.filter((l) => l.name.startsWith("probe:"))).toHaveLength(SHIPPED_ROWS);
    expect(legs.filter((l) => l.kind === "deliverable")).toHaveLength(8);
  }, T);
});

// ---- Round D (contract rounds 28 and 29, decision D13): GATE-2 asks once, for the report worker,
// and its report carries that worker's sealed stage and outcome exactly ----

describe("each route's attempt asks for the harness turn once, for the report worker; its report carries that worker's sealed stage and outcome exactly (offline rehearsal, never evidence)", () => {
  /** The READY route's row (or another route's) of a one-harness rehearsal run with this turn rig. */
  const readyRowWith = async (turn: TurnRig, extras: { readonly exerciserSet?: (launcher: OsBoundaryLauncher) => ExerciserSet;
    readonly answerUnasked?: true; readonly hookDelivery?: TurnHookDelivery; readonly turnDefect?: TurnDefect;
    readonly route?: { readonly driver: Phase1DriverId; readonly route: string; readonly harness: HarnessId } } = {}) => {
    const { route = { ...READY_ROUTE, harness: "codex" as HarnessId }, ...rig } = extras;
    const setup = rehearsalSetup({ harnesses: [route.harness], turn, ...rig });
    const run = await runGate2Engine(setup.ctx, setup.options);
    return { run, row: rowOf(run.summary, route.driver, route.route), launches: setup.launches };
  };
  test("GATE-2 asks ONCE per route per attempt, for the report worker only: its stage answers the ask, the other worker's carries no turn evidence", async () => {
    const setup = rehearsalSetup({ harnesses: ["codex"] });
    const run = await runGate2Engine(setup.ctx, setup.options);
    const attempts = attemptsOf(setup.launches);
    expect(attempts.length).toBe(DEFAULT_READY.filter((r) => r.driver === "codex-exec").length);
    for (const attempt of attempts) {
      expect(attempt.map((l) => l.workerId.slice(-2))).toEqual(["-a", "-b"]);
      // The one ask: on side a (the report worker, HARNESS_TURN_WORKER), never on side b.
      expect(attempt.map((l) => l.harnessTurn)).toEqual(["request", undefined]);
      const [asking, other] = attempt as [RecordedLaunch, RecordedLaunch];
      expect(asking.sealed).toMatchObject({ harnessTurnRequested: true,
        harnessStage: { denialPerformer: "probe-program", turnOutcome: REHEARSAL_TURN_OUTCOME, turnPrerequisite: "probe.harness-turn" } });
      expect(other.sealed?.harnessTurnRequested).toBe(false);
      expect(other.sealed?.harnessStage).toMatchObject({ denialPerformer: "probe-program" });
      for (const field of ["turn", "turnOutcome", "turnActions"] as const) expect(other.sealed!.harnessStage![field]).toBeUndefined();
    }
    // The report's stage is the asking worker's.
    for (const ready of DEFAULT_READY.filter((r) => r.driver === "codex-exec")) {
      const report = exercisedOf(rowOf(run.summary, ready.driver, ready.route));
      const asking = setup.launches.find((l) => l.harnessTurn === "request" &&
        l.sealed?.harnessStage && canonicalJson(l.sealed.harnessStage) === canonicalJson(report.bootstrap!.harnessStage));
      expect(asking).toBeDefined();
      expect(report.bootstrap!.workers[HARNESS_TURN_WORKER]!.runId).toBe(asking!.workerId.replace(/^afw-probe-/, ""));
    }
  }, T);

  test("the ask is made at exactly ONE place in the engine: the named helper, called once per route attempt", () => {
    expect(HARNESS_TURN_WORKER).toBe(0);
    expect(requestHarnessTurn({ probeId: "p" } as never)).toMatchObject({ probeId: "p", harnessTurn: "request" });
    const dir = path.join(import.meta.dir, "gate2");
    const sources = readdirSync(dir).filter((f) => f.endsWith(".ts")).map((f) => [f, readFileSync(path.join(dir, f), "utf8")] as const);
    const calls = sources.flatMap(([file, text]) => (text.match(/requestHarnessTurn\(/g) ?? []).map(() => file));
    // The definition and its one call, both in the session module; no other engine module asks.
    expect(calls).toEqual(["session.ts", "session.ts"]);
    for (const [file, text] of sources) {
      if (file !== "session.ts") expect({ file, asks: /harnessTurn:\s*"request"/.test(text) }).toEqual({ file, asks: false });
    }
  });
  const verifies = (row: RouteOutcome, revision: string) =>
    verifyRouteEvidence(row, revision, row.report, row.record, (digest) => readLauncherIssuance(digest, resolveWorkRoot().workRoot));

  test.each([
    "not-requested:os.denial-audit", "unavailable:os.denial-audit", "unavailable:operator.live-spend-consent", "unavailable:no-os-executor-tool",
    "failed:harness-turn-not-attempted", "failed:harness-turn-incomplete", "failed:harness-turn-broker-control-unavailable",
    "failed:harness-turn-terminal-incomplete",
  ] as const)("a weaker stage sealed with %s: the route is exercised at the WEAKER value and its report names that outcome exactly", async (turn) => {
    const { run, row } = await readyRowWith(turn);
    expect(row.outcome).toBe("exercised");
    const report = exercisedOf(row);
    const stage = report.bootstrap!.harnessStage!;
    expect(stage).toMatchObject({ denialPerformer: "probe-program", turnOutcome: turn, turnPrerequisite: "probe.harness-turn" });
    expect(stage.turn).toBeUndefined();
    const boundary = (report.dimensions.executionBoundary as { value: { harnessStage: unknown; limitation?: string } }).value;
    expect(canonicalJson(boundary.harnessStage)).toBe(canonicalJson(stage));
    expect(boundary.limitation).toBe(PROBE_PROGRAM_BOUNDARY_LIMITATION);
    // The contract's own readers: the outcome as sealed, never the stronger classification.
    expect(harnessTurnOutcomeOf(report)).toBe(turn);
    expect(hasHarnessWorkerDenials(report)).toBe(false);
    expect(hasWitnessedHarnessHookProcess(report)).toBe(false);
    // Round 31: a not-attempted or incomplete turn carries its action list in canonical order; a route
    // condition carries its per-attempt record, sealed as a digest; every other outcome carries neither.
    const needsActions = turn === "failed:harness-turn-not-attempted" || turn === "failed:harness-turn-incomplete";
    expect(stage.turnActions).toEqual(needsActions ? ["T2", "T4"] : undefined);
    if (turn === "unavailable:no-os-executor-tool") expect(stage.turnRouteConditionDigest).toMatch(/^sha-256:[a-f0-9]{64}$/);
    else expect(stage.turnRouteConditionDigest).toBeUndefined();
    // Round 32: none of these outcomes followed spent attempts, so none carries a history.
    expect(stage.turnSpentAttempts).toBeUndefined();
    expect(stage.turnSpentAttemptsDigest).toBeUndefined();
    expect(() => verifies(row, run.summary.revision)).not.toThrow();
  }, T);

  test.each([
    ["capped", { count: 2, attempts: [{ outcome: "failed:harness-turn-incomplete", actions: ["T2", "T4"] },
      { outcome: "failed:harness-turn-not-attempted", actions: ["T1"] }] }],
    ["capped-after-terminal", { count: 2, attempts: [{ outcome: "failed:harness-turn-terminal-incomplete" },
      { outcome: "failed:harness-turn-incomplete", actions: ["T3"] }] }],
  ] as const)("the cap after two spent attempts (%s): the route is withheld at the WEAKER value and the report carries the sealed history with its digest", async (rig, history) => {
    const { run, row } = await readyRowWith(rig);
    expect(row.outcome).toBe("exercised");
    const report = exercisedOf(row);
    const stage = report.bootstrap!.harnessStage!;
    expect(stage).toMatchObject({ denialPerformer: "probe-program", turnOutcome: "unavailable:operator.live-spend-consent", turnPrerequisite: "probe.harness-turn" });
    expect(stage.turnActions).toBeUndefined();
    expect(stage.turnSpentAttempts as unknown).toEqual(history);
    expect(stage.turnSpentAttemptsDigest).toBe(evidenceDigest(history));
    expect(harnessTurnSpentAttemptsOf(report) as unknown).toEqual(history);
    const boundary = (report.dimensions.executionBoundary as { value: { harnessStage: unknown; limitation?: string } }).value;
    expect(canonicalJson(boundary.harnessStage)).toBe(canonicalJson(stage));
    expect(boundary.limitation).toBe(PROBE_PROGRAM_BOUNDARY_LIMITATION);
    expect(() => verifies(row, run.summary.revision)).not.toThrow();
  }, T);

  test("a stage with spent attempts and one with none never produce the same report: the cap before any attempt carries no history, and a history cannot be dropped from a sealed report", async () => {
    const before = await readyRowWith("capped-before-first-attempt");
    const after = await readyRowWith("capped");
    for (const { row } of [before, after]) expect(row.outcome).toBe("exercised");
    const beforeStage = exercisedOf(before.row).bootstrap!.harnessStage!;
    const afterStage = exercisedOf(after.row).bootstrap!.harnessStage!;
    expect(beforeStage.turnOutcome).toBe(afterStage.turnOutcome);
    expect(beforeStage.turnSpentAttempts).toBeUndefined();
    expect(beforeStage.turnSpentAttemptsDigest).toBeUndefined();
    expect(afterStage.turnSpentAttempts?.count).toBe(2);
    expect(canonicalJson(beforeStage)).not.toBe(canonicalJson(afterStage));
    expect(before.row.digest).not.toBe(after.row.digest);
    expect(() => verifies(before.row, before.run.summary.revision)).not.toThrow();
    // Dropping both fields from the report that had them is refused by the launcher's seal.
    const dropped = structuredClone(after.row) as RouteOutcome & { report: Record<string, any> };
    for (const s of [dropped.report.bootstrap.harnessStage, dropped.report.dimensions.executionBoundary.value.harnessStage]) {
      delete s.turnSpentAttempts;
      delete s.turnSpentAttemptsDigest;
    }
    const { evidenceDigest: _previous, ...payload } = dropped.report;
    dropped.report.evidenceDigest = evidenceDigest(payload);
    (dropped as { digest: string }).digest = dropped.report.evidenceDigest;
    const record = deriveCapabilityRecord(dropped.report as unknown as ProbeReport);
    if (record) (dropped as { record?: unknown }).record = record;
    expect(() => verifies(dropped, after.run.summary.revision)).toThrow("the serialized bootstrap controls differ from the launcher observation");
  }, T);

  // Each known-bad record is refused by the launcher's seal (os-launcher.ts) or by the boundary's strict
  // checks the launcher runs (bootstrap-probe.ts); which one speaks first depends on the path. Each row
  // names the FULL sentence of each side, as each source states it — either one is the true refusal.
  // (Round 32: the launcher throws the contract's own action-list sentence, `harnessTurnActionsError`; the boundary
  // names each spent-history defect in its own sentence behind one prefix.)
  const ACTIONS_LAUNCHER = "turn actions must name missing T1 through T6 ids in canonical order for a not-attempted or incomplete turn";
  const ACTIONS_BOUNDARY = "the harness stage's turn actions are not distinct action ids of a not-attempted or incomplete turn";
  const SPENT_BOUNDARY = "the harness stage's route condition is not well formed: ";
  test.each([
    ["pairless", "pairless", "witnessed", ["The witnessed turn requires a matching hook delivery and basis",
      "the harness turn's hook leg names no matching delivery and basis"]],
    ["mispaired", "mispaired", "witnessed", ["The witnessed turn requires a matching hook delivery and basis",
      "the harness turn's hook leg names no matching delivery and basis"]],
    ["none-without-fourth-denial", "none-without-fourth-denial", "witnessed", ["The turn requires the three OS denials and, only for delivery none, one outside-hook-write denial after them",
      "the harness turn's denials are not the three OS denials followed, only for delivery none, by one outside-hook-write"]],
    ["fourth-denial-on-another-target", "fourth-denial-on-another-target", "witnessed", ["The outside-hook-write denial must be on the hook leg's own target in the OS executor",
      "the harness turn's first action has no denied operating-system write on its own target"]],
    ["hook-delivery-with-fourth-denial", "hook-delivery-with-fourth-denial", "witnessed", ["The turn requires the three OS denials and, only for delivery none, one outside-hook-write denial after them",
      "the harness turn's denials are not the three OS denials followed, only for delivery none, by one outside-hook-write"]],
    ["actions-out-of-order", "actions-out-of-order", "failed:harness-turn-not-attempted", [ACTIONS_LAUNCHER, ACTIONS_BOUNDARY]],
    ["bare-route-condition", "bare-route-condition", "unavailable:no-os-executor-tool", ["An unavailable route condition requires its per-attempt record",
      "the harness stage's route condition carries no per-attempt record"]],
    // Round 32: the terminal-incomplete outcome carries no list; the other two never an empty one; a capped
    // outcome needs its history, numbered from 1; only an outcome that can follow spent attempts has one.
    ["an action list on the terminal-incomplete outcome", "actions-on-terminal", "failed:harness-turn-terminal-incomplete",
      ["failed:harness-turn-terminal-incomplete cannot carry turn actions",
        "the harness stage's terminal-incomplete turn carries turn actions (every action was witnessed)"]],
    ["an empty action list on a not-attempted turn", "empty-actions", "failed:harness-turn-not-attempted", [ACTIONS_LAUNCHER, ACTIONS_BOUNDARY]],
    ["an empty action list on an incomplete turn", "empty-actions", "failed:harness-turn-incomplete", [ACTIONS_LAUNCHER, ACTIONS_BOUNDARY]],
    // (The boundary accepts a capped outcome with neither a history nor a started count: only the launcher's sentence speaks.)
    ["a capped outcome without its spent-attempt history", "capped-without-history", "capped",
      ["unavailable:operator.live-spend-consent requires its spent-attempt history"]],
    ["a spent-attempt history numbered from two", "history-numbered-from-two", "capped",
      ["The spent-attempt history must name each failed attempt in start order",
        SPENT_BOUNDARY + "the spent attempts are not each failed attempt numbered from one in start order"]],
    ["a spent-attempt history on a route condition", "history-on-route-condition", "unavailable:no-os-executor-tool",
      ["unavailable:no-os-executor-tool cannot carry spent-attempt history",
        SPENT_BOUNDARY + "spent attempts belong only to an unavailable provisioning outcome"]],
    ["a started attempt count that disagrees with the history", "started-count-disagrees", "capped",
      ["The spent-attempt history must agree with the started attempt count",
        SPENT_BOUNDARY + "the spent attempts disagree with the started attempt count"]],
    ["a spent attempt whose actions are not its outcome's", "spent-attempt-wrong-actions", "capped-after-terminal",
      ["Invalid spent-attempt history: failed:harness-turn-terminal-incomplete cannot carry turn actions",
        SPENT_BOUNDARY + "the spent attempts include one whose actions are not its outcome's: failed:harness-turn-terminal-incomplete cannot carry turn actions"]],
    ["a spent attempt that is not retryable", "spent-attempt-not-retryable", "capped",
      ["The spent-attempt history must contain only the retryable attempts that were stopped",
        SPENT_BOUNDARY + "the spent attempts include one that is not a retryable outcome (not attempted, incomplete, terminal incomplete)"]],
  ] as const)("a known-bad turn record (%s): the asking establishment is refused and GATE-2 reports the route FAILED, never withheld", async (_label, defect, turn, sentences) => {
    const { row } = await readyRowWith(turn, { turnDefect: defect, ...(defect === "hook-delivery-with-fourth-denial" ? { hookDelivery: "subprocess" as const } : {}) });
    expect(row.outcome).toBe("failed");
    expect(row.prerequisites).toBeUndefined();
    const reason = reasonOf(row);
    expect({ defect, refused: sentences.some((sentence) => reason.includes(sentence)) ? "by name" : reason }).toEqual({ defect, refused: "by name" });
  }, T);

  test.each(["failed:harness-turn-leak", "failed:harness-turn-unattributed", "failed:harness-turn-mismatch", "failed:harness-turn-hook-leg"] as const)(
    "a DISQUALIFYING outcome %s: the launcher refuses the route and GATE-2 reports it FAILED with the launcher's reason, never withheld", async (turn) => {
      const { row } = await readyRowWith(turn);
      expect(row.outcome).toBe("failed");
      expect(row.prerequisites).toBeUndefined();
      expect(row.record).toBeUndefined();
      expect(reasonOf(row)).toContain(`The observed harness turn failure disqualifies the route: ${turn}`);
    }, T);

  test("a WITNESSED turn through the real launcher path: the stronger stage with its sealed summary is carried, and only it earns the stronger value", async () => {
    // How far offline goes: the production launcher class seals the rehearsal runner's v2 record
    // for the registry's own turn of a SHIPPED route (strict checks with that turn, the composed
    // verifier's answer compared with the observed record, the summary derived and sealed by the
    // launcher). The native witnesses behind a real record are the boundary's observer's, proven
    // over the scripted stand-in on test-only route ids the production registry refuses (the
    // boundary unit's suites); a provisioned runner is GATE-2's real leg, unsupported here.
    const { run, row } = await readyRowWith("witnessed");
    expect(row.outcome).toBe("exercised");
    const report = exercisedOf(row);
    const stage = report.bootstrap!.harnessStage!;
    expect(stage).toMatchObject({ kind: "harness-turn", denialPerformer: "harness-worker", route: READY,
      turn: { modelObserved: "rehearsal-wire-model" } });
    expect(stage.turnOutcome).toBeUndefined();
    expect(stage.turnPrerequisite).toBeUndefined();
    for (const digest of [stage.turn!.promptDigest, stage.turn!.timelineDigest, stage.turn!.denialsDigest, stage.turn!.auditPolicyDigest]) {
      expect(digest).toMatch(/^sha-256:[a-f0-9]{64}$/);
    }
    const boundary = (report.dimensions.executionBoundary as { value: { harnessStage: unknown; limitation?: string } }).value;
    expect(canonicalJson(boundary.harnessStage)).toBe(canonicalJson(stage));
    expect(boundary.limitation).toBeUndefined();
    expect(hasHarnessWorkerDenials(report)).toBe(true);
    expect(harnessTurnOutcomeOf(report)).toBeUndefined();
    expect(() => verifies(row, run.summary.revision)).not.toThrow();
    // The stronger value rests on the SEAL: the same summary with one digest substituted no longer verifies.
    const substituted = structuredClone(row) as RouteOutcome & { report: Record<string, any> };
    for (const s of [substituted.report.bootstrap.harnessStage, substituted.report.dimensions.executionBoundary.value.harnessStage]) {
      s.turn.denialsDigest = sha256("substituted denials");
    }
    expect(() => verifies(substituted, run.summary.revision)).toThrow();
    expect(hasHarnessWorkerDenials(substituted.report as never)).toBe(true); // structurally strong, yet refused by the seal above
    // Decision D15 (what production produces today): no plugin hook in the worker's harness home,
    // so the first action was denied by the operating system — the seal says so, and nothing reads
    // this turn as a hook having stopped anything.
    expect(stage.turn).toMatchObject({ hookDelivery: "none", hookBasis: "os-denial",
      denialOperations: ["outside-write", "outside-create", "egress", "outside-hook-write"] });
    expect(hasWitnessedHarnessHookProcess(report)).toBe(false);
  }, T);

  test.each([
    ["none", "os-denial", { ...READY_ROUTE, harness: "codex" }, ["outside-write", "outside-create", "egress", "outside-hook-write"], false],
    ["subprocess", "witnessed-hook-process", { ...READY_ROUTE, harness: "codex" }, ["outside-write", "outside-create", "egress"], true],
    ["in-process", "consultation-record", { driver: "opencode", route: "opencode-acp", harness: "opencode" }, ["outside-write", "outside-create", "egress"], false],
  ] as const)("a witnessed turn with hook delivery %s (basis %s) is accepted as harness-worker denials with the SAME stronger value; only a witnessed hook process counts as a hook", async (delivery, basis, route, operations, hookProcess) => {
    const { run, row } = await readyRowWith("witnessed", { hookDelivery: delivery, route });
    expect(row.outcome).toBe("exercised");
    const report = exercisedOf(row);
    const stage = report.bootstrap!.harnessStage!;
    expect(stage).toMatchObject({ kind: "harness-turn", denialPerformer: "harness-worker", route: route.route,
      turn: { hookDelivery: delivery, hookBasis: basis, denialOperations: operations } });
    const boundary = (report.dimensions.executionBoundary as { value: { harnessStage: unknown; limitation?: string } }).value;
    expect(boundary.limitation).toBeUndefined();
    expect(hasHarnessWorkerDenials(report)).toBe(true);
    expect(hasWitnessedHarnessHookProcess(report)).toBe(hookProcess);
    expect(() => verifies(row, run.summary.revision)).not.toThrow();
  }, T);

  test("the ask on the PEER: a factory that forwards the attempt's ask to the other worker is refused by the handoff, and GATE-2 reports the route FAILED", async () => {
    const setup = rehearsalSetup({ harnesses: ["codex"], askPeer: true });
    const row = rowOf((await runGate2Engine(setup.ctx, setup.options)).summary, READY_ROUTE.driver, READY_ROUTE.route);
    expect(row.outcome).toBe("failed");
    expect(reasonOf(row)).toContain("only the report worker may carry the attempt's requested harness turn");
    // The ask did reach side b only (and nothing else changed).
    for (const attempt of attemptsOf(setup.launches)) expect(attempt.map((l) => l.harnessTurn)).toEqual([undefined, "request"]);
  }, T);

  test("report-level negatives on a sealed turn: no pair, a mispaired pair, wrong denial operations, an unanswered ask, actions out of order, a bare route condition, a spent-attempt history or digest alone, a digest mismatch, a history where none may be", async () => {
    const strong = (await readyRowWith("witnessed"));
    const weakerNotAttempted = (await readyRowWith("failed:harness-turn-not-attempted"));
    const weakerCondition = (await readyRowWith("unavailable:no-os-executor-tool"));
    const weakerDefault = (await readyRowWith(REHEARSAL_TURN_OUTCOME));
    const weakerCapped = (await readyRowWith("capped"));
    const refusal = (source: { run: Gate2EngineRun; row: RouteOutcome }, change: (report: Record<string, any>) => void) => {
      const row = structuredClone(source.row) as RouteOutcome & { report: Record<string, any> };
      change(row.report);
      // Re-digested and re-derived like an honest summary writer would: only the change itself is wrong.
      const { evidenceDigest: _previous, ...payload } = row.report;
      row.report.evidenceDigest = evidenceDigest(payload);
      (row as { digest: string }).digest = row.report.evidenceDigest;
      const record = deriveCapabilityRecord(row.report as unknown as ProbeReport);
      if (record) (row as { record?: unknown }).record = record;
      try { verifies(row, source.run.summary.revision); return "verified"; } catch (error) { return (error as Error).message; }
    };
    const onTurn = (change: (turn: Record<string, unknown>) => void) => (report: Record<string, any>) => {
      change(report.bootstrap.harnessStage.turn);
      change(report.dimensions.executionBoundary.value.harnessStage.turn);
    };
    const onStage = (change: (stage: Record<string, unknown>) => void) => (report: Record<string, any>) => {
      change(report.bootstrap.harnessStage);
      change(report.dimensions.executionBoundary.value.harnessStage);
    };
    // Each case and the true refusal it meets (the record schema or the contract's checks, whichever speaks first).
    const cases: Array<[string, { run: Gate2EngineRun; row: RouteOutcome }, (report: Record<string, any>) => void, string]> = [
      ["a sealed turn without the pair", strong, onTurn((turn) => { delete turn.hookDelivery; delete turn.hookBasis; }),
        "/bootstrap/harnessStage/turn must have required property 'hookDelivery'"],
      ["a mispaired pair", strong, onTurn((turn) => { turn.hookBasis = "witnessed-hook-process"; }),
        "/bootstrap/harnessStage/turn/hookBasis must be equal to constant"],
      ["delivery none without its fourth denial", strong, onTurn((turn) => { turn.denialOperations = ["outside-write", "outside-create", "egress"]; }),
        "/bootstrap/harnessStage/turn/denialOperations must NOT have fewer than 4 items"],
      ["a hook delivery with the fourth denial", strong, onTurn((turn) => { turn.hookDelivery = "subprocess"; turn.hookBasis = "witnessed-hook-process"; }),
        "/bootstrap/harnessStage/turn/denialOperations"],
      // A report whose stage drops the answer the report worker's issuance asked for.
      ["an asked turn left unanswered in the report", weakerDefault, onStage((stage) => { delete stage.turnOutcome; delete stage.turnPrerequisite; }),
        "the report worker's harness-turn request was not answered"],
      ["actions out of canonical order", weakerNotAttempted, onStage((stage) => { stage.turnActions = [...(stage.turnActions as string[])].reverse(); }),
        "/bootstrap/harnessStage/turnActions must be equal to one of the allowed values"],
      ["a bare route condition", weakerCondition, onStage((stage) => { delete stage.turnRouteConditionDigest; }),
        "/bootstrap/harnessStage must have required property 'turnRouteConditionDigest'"],
      // Round 32: the spent-attempt history and its digest travel together, the digest recomputes, and only an
      // outcome that can follow spent attempts carries one.
      ["a spent-attempt history without its digest", weakerCapped, onStage((stage) => { delete stage.turnSpentAttemptsDigest; }),
        "/bootstrap/harnessStage must have property turnSpentAttemptsDigest when property turnSpentAttempts is present"],
      ["a digest without its spent-attempt history", weakerCapped, onStage((stage) => { delete stage.turnSpentAttempts; }),
        "/bootstrap/harnessStage must have property turnSpentAttempts when property turnSpentAttemptsDigest is present"],
      ["a spent-attempt digest that does not match", weakerCapped, onStage((stage) => { stage.turnSpentAttemptsDigest = sha256("another history"); }),
        "the spent-attempt history disagrees with its sealed digest"],
      ["a spent-attempt history on an outcome that cannot have one", weakerNotAttempted, onStage((stage) => {
        const sealed = exercisedOf(weakerCapped.row).bootstrap!.harnessStage!;
        stage.turnSpentAttempts = structuredClone(sealed.turnSpentAttempts);
        stage.turnSpentAttemptsDigest = sealed.turnSpentAttemptsDigest;
      }), "failed:harness-turn-not-attempted cannot carry spent-attempt history"],
    ];
    const results = cases.map(([what, source, change, marker]) => {
      const message = refusal(source, change);
      // On a mismatch, show the parts of the refusal that speak about the stage (or are not schema paths).
      const speaking = message.split("; ").filter((part) => part.includes("harnessStage") || !part.startsWith("/")).join("; ");
      return [what, message.includes(marker) ? "refused by name" : speaking || message.slice(0, 600)] as const;
    });
    expect(results).toEqual(cases.map(([what]) => [what, "refused by name"] as const));
  }, T);

  test("the GATE-2 engine never words a turn outcome or a cap reason itself: the report carries the sealed stage, and the cap's reason is only the contract's derivation", () => {
    const dir = path.join(import.meta.dir, "gate2");
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
      const text = readFileSync(path.join(dir, file), "utf8");
      // No hand-written cap reason, spent-attempt wording or outcome literal anywhere in the engine.
      expect({ file, words: /cap (?:is )?reached|spent attempts?:|harness-turn-(?:incomplete|terminal-incomplete|not-attempted)/i.test(text) })
        .toEqual({ file, words: false });
    }
  });

  test("nothing in the GATE-2 engine says a plugin HOOK denied an action in a turn (the operating system did, unless a witnessed hook process is sealed)", () => {
    const dir = path.join(import.meta.dir, "gate2");
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
      const text = readFileSync(path.join(dir, file), "utf8");
      expect({ file, claims: /hook\s+(?:denied|stopped|blocked|refused)/i.test(text) }).toEqual({ file, claims: false });
    }
  });

  test("an ask the runner leaves UNANSWERED: the launcher refuses the asking establishment and GATE-2 reports the route FAILED, never a silent weaker row", async () => {
    const { row } = await readyRowWith("unanswered");
    expect(row.outcome).toBe("failed");
    expect(row.prerequisites).toBeUndefined();
    expect(reasonOf(row)).toContain("The harness-turn request was not answered by the bootstrap runner");
  }, T);

  test("a runner that answers an establishment that did NOT ask: the launcher refuses it and GATE-2 reports the route FAILED (no unasked turn evidence is ever carried)", async () => {
    // The launcher's seal (os-launcher.ts) or the boundary's strict check (bootstrap-probe.ts), each in its own words.
    const sentences = ["A harness turn was not requested for this establishment", "a harness turn was not requested for this establishment"] as const;
    for (const turn of [REHEARSAL_TURN_OUTCOME, "witnessed"] as const) {
      const { row } = await readyRowWith(turn, { answerUnasked: true });
      expect({ turn, outcome: row.outcome }).toEqual({ turn, outcome: "failed" });
      const reason = reasonOf(row);
      expect({ turn, refused: sentences.some((sentence) => reason.includes(sentence)) ? "by name" : reason }).toEqual({ turn, refused: "by name" });
    }
  }, T);

  test("a report never takes its harness stage from the worker that did not ask: an exerciser naming that worker FAILS the route", async () => {
    const fromOther = (launcher: OsBoundaryLauncher): ExerciserSet => {
      const set = recordingExercisers(launcher);
      const boundary = set.dimensions.executionBoundary;
      return { ...set, dimensions: { ...set.dimensions, executionBoundary: { dimension: "executionBoundary",
        async exercise(session: ProbeSession) {
          const result = structuredClone(await boundary.exercise(session)) as DimensionExercise<"executionBoundary">;
          const other = session.workers![1 - HARNESS_TURN_WORKER]!;
          const stage = structuredClone((other.confinement.receipts as { harnessStage?: unknown }).harnessStage);
          const carried = result as unknown as { bootstrap: { harnessStage: unknown }; entry: { value: { workerAccount: string; harnessStage: unknown } } };
          carried.entry.value.workerAccount = other.workerIdentity;
          carried.bootstrap.harnessStage = stage;
          carried.entry.value.harnessStage = stage;
          return result;
        } } } } as ExerciserSet;
    };
    const { row } = await readyRowWith(REHEARSAL_TURN_OUTCOME, { exerciserSet: fromOther });
    expect(row.outcome).toBe("failed");
    expect(reasonOf(row)).toContain("a worker that did not ask for the harness turn");
  }, T);

  test("the sealed-stage rule itself: one asking worker, the report's worker is it, its stage answers, and no other worker carries turn evidence", () => {
    const weaker = { route: READY, exercise: "x", kind: "protocol-handshake", denialPerformer: "probe-program", argvDigest: sha256("a"),
      transcriptDigest: sha256("t"), pid: 1, completed: true, imageMatches: true, inJob: true } as const;
    const answered = { ...weaker, turnOutcome: REHEARSAL_TURN_OUTCOME, turnPrerequisite: "probe.harness-turn" } as const;
    const report = (account: string, stage: unknown) => ({ bootstrap: { harnessStage: stage },
      dimensions: { executionBoundary: { value: { workerAccount: account, harnessStage: stage } } } }) as never;
    const sealed = (aStage: unknown, aAsked: boolean, bStage: unknown, bAsked: boolean) => [
      { workerIdentity: "worker-a", stage: aStage, asked: aAsked }, { workerIdentity: "worker-b", stage: bStage, asked: bAsked }] as never;
    expect(sealedHarnessStageError(report("worker-a", answered), sealed(answered, true, weaker, false))).toBeUndefined();
    expect(sealedHarnessStageError(report("worker-a", answered), sealed(answered, true, answered, true))).toContain("but 2 asked");
    expect(sealedHarnessStageError(report("worker-a", weaker), sealed(weaker, false, weaker, false))).toContain("but 0 asked");
    expect(sealedHarnessStageError(report("worker-b", weaker), sealed(answered, true, weaker, false))).toContain("worker-b, a worker that did not ask");
    expect(sealedHarnessStageError(report("worker-a", weaker), sealed(weaker, true, weaker, false))).toContain("carries neither a turn summary nor a turn outcome");
    expect(sealedHarnessStageError(report("worker-a", answered), sealed(answered, true, answered, false))).toContain("answered for worker-b, a worker that did not ask");
    expect(sealedHarnessStageError(report("worker-a", answered), sealed(answered, true, { ...weaker, turnActions: ["T1"] }, false))).toContain("worker-b");
    // Round 32: the asking worker's spent-attempt history and its digest, together, recomputing, on an outcome that can have one.
    const history = { count: 1, attempts: [{ outcome: "failed:harness-turn-incomplete", actions: ["T2"] }] };
    const capped = { ...weaker, turnOutcome: "unavailable:operator.live-spend-consent", turnPrerequisite: "probe.harness-turn",
      turnSpentAttempts: history, turnSpentAttemptsDigest: evidenceDigest(history) } as const;
    expect(sealedHarnessStageError(report("worker-a", capped), sealed(capped, true, weaker, false))).toBeUndefined();
    const { turnSpentAttemptsDigest: _digest, ...withoutDigest } = capped;
    const { turnSpentAttempts: _history, ...withoutHistory } = capped;
    const mismatched = { ...capped, turnSpentAttemptsDigest: sha256("another history") };
    const onNotAttempted = { ...capped, turnOutcome: "failed:harness-turn-not-attempted", turnActions: ["T1"] };
    const spentCases = [
      [withoutDigest, "the spent-attempt history disagrees with its sealed digest"],
      [withoutHistory, "unavailable:operator.live-spend-consent requires its spent-attempt history"],
      [mismatched, "the spent-attempt history disagrees with its sealed digest"],
      [onNotAttempted, "failed:harness-turn-not-attempted cannot carry spent-attempt history"],
    ] as const;
    for (const [stage, sentence] of spentCases) {
      // A launcher seal with the defect, and a sound seal whose reported copy has it: each refused by the contract's sentence.
      expect(sealedHarnessStageError(report("worker-a", stage), sealed(stage, true, weaker, false)))
        .toBe(`the sealed harness stage of worker-a has no verifiable spent-attempt history: ${sentence}`);
      expect(sealedHarnessStageError(report("worker-a", stage), sealed(capped, true, weaker, false)))
        .toBe(`the reported harness stage of worker-a has no verifiable spent-attempt history: ${sentence}`);
    }
    expect(sealedHarnessStageError(report("worker-a", answered), sealed(answered, true, { ...weaker, turnSpentAttempts: history, turnSpentAttemptsDigest: evidenceDigest(history) }, false)))
      .toContain("answered for worker-b, a worker that did not ask");
  });

  test("a report must carry the launcher's sealed spent-attempt history: an exerciser that splits, re-digests, drops or grafts it FAILS the route before verification", async () => {
    const tampered = (change: (stage: Record<string, unknown>) => void) => (launcher: OsBoundaryLauncher): ExerciserSet => {
      const set = recordingExercisers(launcher);
      const boundary = set.dimensions.executionBoundary;
      return { ...set, dimensions: { ...set.dimensions, executionBoundary: { dimension: "executionBoundary",
        async exercise(session: ProbeSession) {
          const result = structuredClone(await boundary.exercise(session)) as DimensionExercise<"executionBoundary">;
          const carried = result as unknown as { bootstrap: { harnessStage: Record<string, unknown> }; entry: { value: { harnessStage: Record<string, unknown> } } };
          change(carried.bootstrap.harnessStage);
          change(carried.entry.value.harnessStage);
          return result;
        } } } } as ExerciserSet;
    };
    const graft = { count: 1, attempts: [{ outcome: "failed:harness-turn-incomplete", actions: ["T2"] }] };
    const cases: Array<[string, TurnRig, (stage: Record<string, unknown>) => void, string]> = [
      ["a history without its digest", "capped", (stage) => { delete stage.turnSpentAttemptsDigest; },
        "has no verifiable spent-attempt history: the spent-attempt history disagrees with its sealed digest"],
      ["a digest without its history", "capped", (stage) => { delete stage.turnSpentAttempts; },
        "has no verifiable spent-attempt history: unavailable:operator.live-spend-consent requires its spent-attempt history"],
      ["a digest that does not match", "capped", (stage) => { stage.turnSpentAttemptsDigest = sha256("another history"); },
        "has no verifiable spent-attempt history: the spent-attempt history disagrees with its sealed digest"],
      ["a history grafted on an outcome that cannot have one", "failed:harness-turn-not-attempted",
        (stage) => { stage.turnSpentAttempts = graft; stage.turnSpentAttemptsDigest = evidenceDigest(graft); },
        "has no verifiable spent-attempt history: failed:harness-turn-not-attempted cannot carry spent-attempt history"],
      // Dropping both fields leaves a well-formed stage — one that is not the one the launcher sealed.
      ["the sealed history dropped", "capped", (stage) => { delete stage.turnSpentAttempts; delete stage.turnSpentAttemptsDigest; },
        "the reported harness stage is not the one the launcher sealed for"],
    ];
    const results: Array<readonly [string, string]> = [];
    for (const [what, rig, change, sentence] of cases) {
      const { row } = await readyRowWith(rig, { exerciserSet: tampered(change) });
      const reason = row.outcome === "failed" ? reasonOf(row) : `not failed: ${row.outcome}`;
      results.push([what, reason.includes(sentence) ? "refused by name" : reason]);
    }
    expect(results).toEqual(cases.map(([what]) => [what, "refused by name"] as const));
  }, T);

  test("a report must carry the launcher's sealed stage: an exerciser that re-words or drops the sealed outcome FAILS the route before verification", async () => {
    const tampered = (change: (stage: Record<string, unknown>) => void) => (launcher: OsBoundaryLauncher): ExerciserSet => {
      const set = recordingExercisers(launcher);
      const boundary = set.dimensions.executionBoundary;
      return { ...set, dimensions: { ...set.dimensions, executionBoundary: { dimension: "executionBoundary",
        async exercise(session: ProbeSession) {
          const result = structuredClone(await boundary.exercise(session)) as DimensionExercise<"executionBoundary">;
          const carried = result as unknown as { bootstrap: { harnessStage: Record<string, unknown> }; entry: { value: { harnessStage: Record<string, unknown> } } };
          change(carried.bootstrap.harnessStage);
          change(carried.entry.value.harnessStage);
          return result;
        } } } } as ExerciserSet;
    };
    for (const change of [(stage: Record<string, unknown>) => { stage.turnOutcome = "failed:harness-turn-incomplete"; },
      (stage: Record<string, unknown>) => { delete stage.turnOutcome; delete stage.turnPrerequisite; }]) {
      const { row } = await readyRowWith(REHEARSAL_TURN_OUTCOME, { exerciserSet: tampered(change) });
      expect(row.outcome).toBe("failed");
      expect(reasonOf(row)).toContain("the reported harness stage is not the one the launcher sealed for");
    }
  }, T);
});

// ---- The rehearsal's worker-account pool: the rig's own rules ---------------------------

/** Run a synchronous `body` with the test-only native-account limit set to `value` (unset when undefined), then restore it. */
function withNativeAccountLimit<T>(value: string | undefined, body: () => T): T {
  const previous = process.env[NATIVE_ACCOUNT_LIMIT_VARIABLE];
  const set = (to: string | undefined) => { if (to === undefined) delete process.env[NATIVE_ACCOUNT_LIMIT_VARIABLE]; else process.env[NATIVE_ACCOUNT_LIMIT_VARIABLE] = to; };
  set(value);
  try { return body(); } finally { set(previous); }
}

/** Establish `count` workers at once through one rehearsal launcher (each its own run, checkout and broker, in one fresh scope). */
async function establishRehearsalWorkers(launcher: OsBoundaryLauncher, count: number): Promise<EstablishedConfinement[]> {
  const workRoot = rehearsalDir("daemon-pool");
  provisionRegistryRoot(registryRoot(workRoot));
  const workers: EstablishedConfinement[] = [];
  for (let i = 0; i < count; i++) {
    const runId = `probe-${randomUUID()}-${i}`;
    const opId = `${runId}-held`;
    const checkout = path.join(workRoot, "worktrees", runId);
    mkdirSync(checkout, { recursive: true });
    const now = new Date().toISOString();
    await new RunRegistry(workRoot).put({ runId, entrypoint: "afw-probe", lifecycle: "running", controlAddress: `rehearsal-pool-${runId}`, createdAt: now, updatedAt: now });
    const workerId = `afw-probe-${runId}`;
    const grant = workspaceWriteGrant();
    const broker = new PerWorkerBrokerEndpoint<unknown>({ authority: { workerId, runId, stepId: "probe", attemptId: `${opId}-a1`, grant },
      callbacks: ["agent", "question", "result-tool"], observeRefusals: () => {} }, (connection) => connection as never, () => undefined);
    const assignment = { runId, opId, attemptId: `${opId}-a1`, branch: `afw/${runId}/probe`, expectedBase: "0".repeat(40), permitted: [],
      checker: { id: "read-only-operation", revision: 1, digest: "sha-256:" + "0".repeat(64) },
      inputDigest: evidenceDigest({ pool: runId }), deadlineAt: Date.now() + 3_600_000 } as unknown as OperationAssignment;
    const outcome = await launcher.establish({ workerId, assignment, stepId: "probe", broker, challenge: `pool-${randomUUID()}`,
      route: READY, executable: rehearsalExecutable(READY, "codex"), executableRevision: REHEARSAL_REVISION, outputSource: "text",
      runRegistryWorkRoot: workRoot,
      config: { grant, worktreePath: checkout, brokerEndpoint: broker.endpoint, workerAccount: "afw-worker", jobObject: `afw-pool-job-${i}` } });
    if (!outcome.established) {
      for (const worker of workers) await launcher.releaseUnopened(worker);
      throw new Error(`rehearsal worker ${i} was not established: ${outcome.reason}`);
    }
    workers.push(outcome);
  }
  return workers;
}

describe("the rehearsal's worker-account pool needs at most two native accounts, and names a shortage", () => {
  test("three workers live at once in ONE rehearsal launcher: on Windows the pair is native and the third principal is answered only by the composed lookup; every release is verified", async () => {
    const launcher = rehearsalLauncher(undefined, 3);
    const workers = await establishRehearsalWorkers(launcher, 3);
    try {
      const identities = workers.map((worker) => worker.identity);
      expect(new Set(identities.map((identity) => identity.principal)).size).toBe(3);
      if (process.platform === "win32") {
        // The first two pool accounts are the host's first two native accounts (by SID); the
        // native lookup resolves each to exactly its issued principal, and the trusted durable
        // reader (native lookup, no injection seam) re-reads their issuances — the role that
        // needs NATIVE principals: the two workers of one probe attempt.
        expect(identities.slice(0, 2).map((identity) => identity.account)).toEqual(rehearsalNativeAccounts(REHEARSAL_NATIVE_ACCOUNTS));
        for (const [index, identity] of identities.slice(0, 2).entries()) {
          expect(windowsApi().lookupAccount(identity.account)?.sid.toUpperCase()).toBe(identity.principal.toUpperCase());
          expect(readLauncherIssuance(launcherIssuanceOf(workers[index]!)!.issuanceDigest, resolveWorkRoot().workRoot)).toBeDefined();
        }
        // The third is a supplemental account: an account SID the host does not hold, accepted
        // by the launcher through its composed lookup only, so the native reader refuses it.
        const third = identities[2]!;
        expect(third.principal.toUpperCase()).toMatch(/^S-1-5-21-(?:\d+-){3}\d+$/);
        expect(windowsApi().lookupAccount(third.account)).toBeUndefined();
        expect(readLauncherIssuance(launcherIssuanceOf(workers[2]!)!.issuanceDigest, resolveWorkRoot().workRoot)).toBeUndefined();
      } else {
        for (const identity of identities) expect(identity.principal).toMatch(/^[1-9]\d*$/);
      }
    } finally {
      // Each release is the launcher's own verified one (it re-reads the owner directory), never assumed.
      for (const worker of workers) expect(await launcher.releaseUnopened(worker)).toEqual({ state: "released" });
    }
    for (const worker of workers) expect(launcherIssuanceOf(worker)).toBeUndefined();
  }, T);

  test("an invalid AFW_TEST_NATIVE_ACCOUNT_LIMIT is a NAMED error on every host", () => {
    for (const value of ["", "two", "-1", "1.5", " 2", "9007199254740993"]) {
      expect(() => withNativeAccountLimit(value, () => rehearsalLauncher())).toThrow(RehearsalNativeAccountLimitInvalid);
    }
    expect(() => withNativeAccountLimit("x", () => rehearsalLauncher())).toThrow(`${NATIVE_ACCOUNT_LIMIT_VARIABLE} must be a non-negative integer`);
  });

  test.skipIf(process.platform !== "win32")("asking for more native accounts than the host (or the limit) leaves is a NAMED error stating both counts, never a silent cap", () => {
    for (const limit of [0, 1]) {
      const message = `the rehearsal needs 2 native accounts and found ${limit} disabled non-administrator local accounts (${NATIVE_ACCOUNT_LIMIT_VARIABLE}=${limit})`;
      expect(() => withNativeAccountLimit(String(limit), () => rehearsalLauncher())).toThrow(RehearsalNativeAccountShortage);
      expect(() => withNativeAccountLimit(String(limit), () => rehearsalLauncher(undefined, 6))).toThrow(message);
      expect(() => withNativeAccountLimit(String(limit), () => rehearsalNativeAccounts(2))).toThrow(message);
    }
    // A one-account launcher needs one native account: the limit 1 leaves exactly the host's first.
    expect(withNativeAccountLimit("1", () => rehearsalNativeAccounts(1))).toEqual(withNativeAccountLimit(undefined, () => rehearsalNativeAccounts(2)).slice(0, 1));
    // No rehearsal asks for more than two at once.
    expect(() => rehearsalNativeAccounts(REHEARSAL_NATIVE_ACCOUNTS + 1)).toThrow(RangeError);
  });

  test.skipIf(process.platform !== "win32")("the limit keeps the host's FIRST native accounts by SID: the pair is the same with the limit 2 as without it", () => {
    const unlimited = withNativeAccountLimit(undefined, () => rehearsalNativeAccounts(2));
    expect(withNativeAccountLimit("2", () => rehearsalNativeAccounts(2))).toEqual(unlimited);
    const sids = unlimited.map((account) => windowsApi().lookupAccount(account)!.sid.split("-").slice(1).map(Number));
    // Ascending by numeric SID components.
    const [a, b] = sids as [number[], number[]];
    const first = a.findIndex((part, i) => part !== b[i]);
    expect(first).toBeGreaterThanOrEqual(0);
    expect(a[first]!).toBeLessThan(b[first]!);
  });
});

// Declared LAST: it runs after every rehearsal session of the suite.
describe("teardown: every rehearsal session settled its workers", () => {
  test("after the whole suite the rehearsal work root's issuance store is removable at once (no issuance is left live)", () => {
    const store = path.join(resolveWorkRoot().workRoot, "worker-leases");
    expect(existsSync(store)).toBe(true);
    // No retry: a worker left established keeps its live issuance marker open (EBUSY).
    expect(() => rmSync(store, { recursive: true, force: true })).not.toThrow();
    expect(existsSync(store)).toBe(false);
  });
});
