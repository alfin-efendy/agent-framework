// The Phase-1 production composition (plan phase-1-wave-6-7 section 8, Round C; spec
// sections 12, 14, 15).
//
// This module is the ONLY place the concrete Round-B modules are composed together for
// the Phase-1 gates. `createPhase1Composition` builds, for one clean revision:
//   - ONE real Windows confinement boundary (`createWindowsBoundary`): its launcher is the
//     single launcher every transport, the probe sessions and the gate legs open through;
//     its broker principal resolver is the `brokerPeer` of every daemon; its `observer` is
//     the supervisor authority the probe session serializes;
//   - the probe- and gate-scoped production daemon factory (`createProbeScopedDaemon`)
//     with the real ACP peers, the trusted route resolver, the trusted model-family
//     resolver and the verified per-route evidence; GATE-3 daemons run only in scratch
//     scene repositories under the GATE-3 evidence directory;
//   - the runner-side harness detectors and the ONE independent revision-bound provisioning
//     snapshot (the Windows `os.*` detection plus the harness detection, bound with the
//     operator declaration) shared by GATE-2, GATE-3, candidate assembly and finalize;
//   - the trusted gate inputs (`TrustedGateInputs`): the route inventory, the runner tuple,
//     the launcher's durable issuance, the codex decision readers, the review verifier, the
//     mechanism verifiers and the producer commits with the committed attestation;
//   - the `Phase1Context` the leg providers receive.
// Nothing here is a test double. A seam the units do not expose yet fails closed with the
// exact missing piece named (never an `unsupported`, never a pass).
//
// A composition is trusted only when it was minted here (`isTrustedComposition`): the gate
// assemblers refuse any other object, so no caller can hand them a context of its own.

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import {
  mergeProvisioningReports,
  provisioningSnapshotError,
  provisioningSnapshotOf,
  routeInventoryOf,
  verifyRouteEvidence,
  PHASE1_DRIVER_IDS,
  type LegArtifactVerifiers,
  type Phase1RunnerTuple,
  type PhaseCommit,
  type ProducerBackfill,
  type ProvisioningReport,
  type ProvisioningSnapshot,
  type RouteInventory,
} from "@afw/schemas";
import {
  ACP_PEER_EXECUTABLES,
  JournalReviewVerifier,
  committedPinnedModels,
  createModelFamilyResolver,
  createProbeScopedDaemon,
  driverRouteEnumerator,
  productionRouteResolver,
  type AgentDriver,
  type CrossRunControlEntry,
  type ConfinedRouteEvidence,
  type ModelFamilyResolver,
  type ProbeAttempt,
  type WorkflowDaemonOptions,
} from "@afw/workflow";
import { buildAcpPeers, FALLBACK_ACP_PEERS } from "@afw/cli";
// The operator's trusted model table is read by the ONE reader the `afw daemon` entry uses,
// so the runtime that mints a review receipt and the gate that decides it agree on families.
import { readOperatorModelTable } from "../../../packages/cli/src/cli.ts";
import {
  codexInstallRunReader,
  codexPortableExpectationsAt,
  codexPortableRootTreeAt,
  implementedInventory,
  readCodexPortableDecision,
} from "@afw/build";
// The Windows confinement composition is imported from its own module, never through the
// workflow barrel (the barrel stays free of the bun:ffi binding).
import { createWindowsBoundary, type WindowsBoundary } from "../../../packages/workflow/src/boundary/windows/index.ts";
// The supervisor (observer) authority the probe session serializes for its attempts; the
// boundary's bootstrap runner records its observer-side controls under exactly this one.
import { SUPERVISOR_OBSERVER_AUTHORITY } from "../../../packages/workflow/src/boundary/windows/bootstrap-runner.ts";
import {
  gateEvidenceDir,
  liveSpendGranted,
  readLauncherIssuance,
  readPhase1PinsAtRevision,
  readProvisioningDeclaration,
  type Gate2Summary,
  type Phase1Context,
  type Phase1Daemon,
  type Phase1DaemonFactory,
  type Phase1DaemonRequest,
  type Phase1Pins,
  type ProvisioningDeclaration,
  type RevisionBoundProvisioning,
  type TrustedGateInputs,
} from "./phase1.ts";
import { defaultHarnessHost, detectHarnessProvisioning, type Gate2EngineOptions, type HarnessHost } from "../gate2/index.ts";
import { createExerciserSet } from "../dimensions/index.ts";
import { w6xLegVerifiers } from "../gate3/verifiers.ts";
import type { Gate3Seams } from "../gate3/providers.ts";
import { DETACHED_CLIENT_LEG_ARTIFACT_VERIFIERS } from "../detached/index.ts";
import { producerCommitsOf } from "../../gate/lib/review.ts";
import { trustedContextFields, workRootArtifactReader } from "../../gate/lib/run-gate-phase1.ts";
import { committedPinsAt } from "../../gate/lib/report-phase1.ts";
import { inventoryConformanceOf, runInventoryConformanceSuites, type InventoryConformance, type InventoryInputs } from "../../gate/lib/inventory.ts";
import type { InventoryTally } from "./phase1.ts";

// ---- Constants of the designated runner ---------------------------------------------------

/**
 * The probe policy label of the designated Windows runner. Every probe subject carries it
 * (`Phase1Context.policy` is copied from the runner tuple); it matches the policy label of
 * the shipped capability-record templates.
 */
export const DESIGNATED_RUNNER_POLICY = "default";

/** The committed home of the attested producer backfill (`afw-producer-backfill/1`). */
export const PRODUCER_BACKFILL_PATH = "tests/gate/attestations/producer-backfill.json";

/** The host string of the runner (operating system, release and architecture; never a path). */
export function runnerHost(): string {
  return `${os.type()} ${os.release()} ${os.arch()}`.trim();
}

// ---- Harness detection on the runner -----------------------------------------------------------

/** The isolated harness home under the work root (the `afw doctor` layout), by harness id. */
const HARNESS_HOME_IDS: Readonly<Record<string, string>> = Object.freeze({
  claude: "claude-cli", codex: "codex", agy: "agy", opencode: "opencode", pi: "pi", hermes: "hermes", copilot: "copilot",
});

/**
 * Where a harness credential comes from, established WITHOUT reading a credential (BYOK):
 * the `afw doctor` source indicators of the harness's isolated home under the work root —
 * the API-key environment variable's presence, else the presence of the home's config or
 * login marker file. Never a value, never a real harness home.
 */
export function isolatedHomeCredentialSource(workRoot: string, harness: string,
  env: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
  const id = Object.hasOwn(HARNESS_HOME_IDS, harness) ? HARNESS_HOME_IDS[harness]! : undefined;
  if (!id) return undefined;
  const variable = `${id.replace(/[^A-Za-z0-9]+/g, "_").toUpperCase()}_API_KEY`;
  if ((env[variable] ?? "").trim() !== "") return `env:${variable}`;
  const home = path.join(workRoot, "homes", id);
  for (const marker of ["config.json", "oauth.json"]) {
    if (existsSync(path.join(home, marker))) return `config-present:${marker}`;
  }
  return undefined;
}

/** Answer every harness question once: the snapshot and every later detection see identical answers. */
function memoizedHost(host: HarnessHost): HarnessHost {
  const cache = new Map<string, unknown>();
  const once = <T>(key: string, compute: () => T): T => {
    if (!cache.has(key)) cache.set(key, compute());
    return cache.get(key) as T;
  };
  return {
    which: (executable) => once(`which:${executable}`, () => host.which(executable)),
    version: (executable) => once(`version:${executable}`, () => host.version(executable)),
    credentialSource: (harness) => once(`credential:${harness}`, () => host.credentialSource(harness)),
    acpPeerConfigured: (peer) => once(`peer:${peer}`, () => host.acpPeerConfigured(peer)),
    opencodeFreeModelReachable: () => once("opencode-free-model", () => host.opencodeFreeModelReachable()),
    operatorHarnessProvisioned: () => once("operator-provisioning", () => host.operatorHarnessProvisioned()),
  };
}

/**
 * The runner's harness host: PATH resolution and each harness's own `--version` answer
 * (the default host), the credential source from the isolated harness homes, the named ACP
 * peer of this composition's generic client (configured only when the operator names one
 * AND its executable resolves). Free-model reachability and operator harness provisioning
 * are not detected by this composition: both stay missing with their remediation (an
 * under-report that withholds a route, never a pass).
 */
export function productionHarnessHost(options: { readonly workRoot: string; readonly genericPeer?: string }): HarnessHost {
  const base = defaultHarnessHost();
  return memoizedHost({
    which: (executable) => base.which(executable),
    version: (executable) => base.version(executable),
    credentialSource: (harness) => isolatedHomeCredentialSource(options.workRoot, harness),
    acpPeerConfigured: (peer) => {
      if (options.genericPeer !== peer || !Object.hasOwn(ACP_PEER_EXECUTABLES, peer)) return false;
      return base.which(ACP_PEER_EXECUTABLES[peer]!.executable) !== null;
    },
    opencodeFreeModelReachable: () => false,
    operatorHarnessProvisioned: () => false,
  });
}

// ---- The composition ------------------------------------------------------------------------

/** What `createPhase1Composition` needs (all from the trusted composition root, never a client). */
export interface Phase1CompositionOptions {
  readonly repoRoot: string;
  /** The physical external work root (never printed). */
  readonly workRoot: string;
  /** The clean HEAD revision (a full commit id) every evidence artifact binds. */
  readonly revision: string;
  /** The generic ACP client's named peer (one of the shipped fallback peers); absent: none is configured. */
  readonly genericPeer?: keyof typeof FALLBACK_ACP_PEERS;
  readonly signal?: AbortSignal;
}

/** The composed Phase-1 production wiring for one clean revision. */
export interface Phase1Composition {
  readonly revision: string;
  readonly repoRoot: string;
  readonly workRoot: string;
  /** The ONE real Windows confinement boundary (its launcher is the single launcher of the composition). */
  readonly boundary: WindowsBoundary;
  /** The trusted inputs every gate stage verifies against. */
  readonly trusted: TrustedGateInputs;
  /** The context the GATE-2 and GATE-3 leg providers receive. */
  readonly context: Phase1Context;
  /** The trusted GATE-2 engine options (the runner tuple, the harness host, the cross-run controls). */
  readonly gate2Options: Gate2EngineOptions;
  /** The GATE-3 seams over the provisioned launcher. */
  readonly gate3Seams: Gate3Seams;
  /** The tagged inventory conformance tally (run once per composition, then shared). */
  inventoryConformance(): Promise<Readonly<Record<string, InventoryTally>>>;
  /** The inventory derivation inputs of the GATE-2 `inventory` leg (the same sources the gate runner uses). */
  inventoryInputs(): Promise<InventoryInputs>;
  /** Bind the GATE-2 summary whose VERIFIED exercised routes supply the GATE-3 daemons' route evidence. */
  bindGate2Summary(summary: Gate2Summary): void;
}

const trustedCompositions = new WeakSet<Phase1Composition>();

/** Whether a composition was minted by `createPhase1Composition` (the gate assemblers refuse any other). */
export function isTrustedComposition(value: unknown): value is Phase1Composition {
  return typeof value === "object" && value !== null && trustedCompositions.has(value as Phase1Composition);
}

/** A scope label safe for a directory name. */
function scopeName(scope: string): string {
  const cleaned = scope.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
  return cleaned || "scope";
}

/** Whether `target` lies strictly inside `root`. */
function inside(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/**
 * The verified route evidence of a GATE-2 summary for the GATE-3 daemons: each EXERCISED
 * route whose report and record verify against the launcher's durable issuance, keyed by
 * driver and launch mode — its harness, version and probe revision, and its record and
 * report as the provider-recovery evidence. Unverified or unexercised routes supply none.
 */
export function verifiedRouteEvidence(summary: Gate2Summary, workRoot: string):
    (driver: AgentDriver, route: string) => ConfinedRouteEvidence | undefined {
  const evidence = new Map<string, ConfinedRouteEvidence>();
  for (const driver of PHASE1_DRIVER_IDS) {
    for (const route of summary.drivers[driver]?.routes ?? []) {
      if (route.outcome !== "exercised" || !route.record || route.report.outcome !== "exercised") continue;
      try {
        verifyRouteEvidence(route, summary.revision, route.report, route.record, (digest) => readLauncherIssuance(digest, workRoot));
      } catch {
        continue;
      }
      const subject = route.report.subject;
      evidence.set(`${driver}\n${subject.mode}`, {
        harness: subject.harness, harnessVersion: subject.harnessVersion, probeRevision: route.report.revision,
        recovery: { record: route.record, report: route.report, expected: { subject, revision: route.report.revision } },
      });
    }
  }
  return (driver, route) => evidence.get(`${driver.id}\n${route}`);
}

/**
 * The OS control and run-control seams the units do not expose yet. Each throws with the
 * exact missing piece, so the leg that needs it FAILS on a provisioned runner (on a runner
 * without the `os.*` items the legs are withheld before any seam runs).
 */
export const UNCOMPOSED_SEAMS = Object.freeze({
  /** The supervisor-side run control of the two probe runs (spec 7.2) for the cross-run receivers. */
  crossRunControl:
    "no supervisor-side cross-run control channel exists for the probe runs: the probe session registers both runs in the " +
    "daemon's run store, but no supervisor operation lets the OS-attested owner read the status and result of, and stop, " +
    "its own held operation (the receivers' positive controls) without changing the sealed registry entry",
  gitAdmin:
    "the Windows boundary does not expose the observer's git-admin seal (WindowsBootstrapRunner.gitAdminSeal) on " +
    "createWindowsBoundary(); the live git-admin-denied control cannot be measured through the production composition",
  osDenial:
    "the live narrowed-grant-os-denial control (an OS-required step admitted by a matching observed OS denial and the " +
    "worker's OS-denied write in a witnessed harness turn) has no production driver in the units",
});

/** The cross-run receivers of one probe attempt through the real boundary (fail closed on the uncomposed run control). */
function productionCrossRunControls(boundary: WindowsBoundary): (attempt: ProbeAttempt) => Promise<readonly CrossRunControlEntry[]> {
  return async (attempt) => {
    if (attempt.workers.length !== 2) throw new Error("a probe attempt carries exactly two live workers");
    // The receivers are created by the boundary (`crossRunWorker`) and drive the committed
    // `probeCrossRunControlDenial`, then the launcher seals both observations. Their run
    // control goes through the supervisor's channel, which does not exist yet.
    void boundary.crossRunWorker;
    throw new Error(UNCOMPOSED_SEAMS.crossRunControl);
  };
}

/** The GATE-3 confinement seam over the provisioned launcher (fail closed on the uncomposed pieces). */
function productionConfinement(boundary: WindowsBoundary): NonNullable<Gate3Seams["confinement"]> {
  return async (_ctx, leg) => {
    void boundary.launcher;
    if (leg === "git-admin-denied") throw new Error(UNCOMPOSED_SEAMS.gitAdmin);
    if (leg === "cross-run-denials") throw new Error(UNCOMPOSED_SEAMS.crossRunControl);
    throw new Error(UNCOMPOSED_SEAMS.osDenial);
  };
}

/** Build the Phase-1 production composition for one clean revision. */
export function createPhase1Composition(options: Phase1CompositionOptions): Phase1Composition {
  const { repoRoot, workRoot, revision } = options;
  if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(revision)) throw new Error("the Phase-1 composition binds a full commit id");

  // ONE boundary, ONE launcher for every transport, every daemon and every gate leg.
  const boundary = createWindowsBoundary({ workRoot, observer: { ...SUPERVISOR_OBSERVER_AUTHORITY } });
  const launcher = boundary.launcher;
  const hostOS = process.platform === "win32" ? "windows" : process.platform;

  // The committed pins at the revision, the operator declaration and the live-spend flag.
  const pinsAt = new Map<string, Phase1Pins>();
  const pinsOf = (rev: string): Phase1Pins => {
    let pins = pinsAt.get(rev);
    if (!pins) pinsAt.set(rev, pins = readPhase1PinsAtRevision(repoRoot, rev));
    return pins;
  };
  const declaration: ProvisioningDeclaration = readProvisioningDeclaration(workRoot);
  const liveSpend = liveSpendGranted();

  // The trusted model-family resolver: the operator's model table and the committed pins.
  const modelFamilies: ModelFamilyResolver = createModelFamilyResolver({
    models: readOperatorModelTable(workRoot),
    pinnedModels: committedPinnedModels(repoRoot) as never,
  });

  // The runner-side detection, captured ONCE: the Windows `os.*` items (the detector
  // `scripts/provision-check.ts` uses) merged with the harness detection and bound with the
  // operator declaration. GATE-2, GATE-3, assembly and finalize share this capture.
  const harnessHost = productionHarnessHost({ workRoot, ...(options.genericPeer ? { genericPeer: options.genericPeer } : {}) });
  let captured: { readonly report: ProvisioningReport; readonly snapshot: ProvisioningSnapshot } | undefined;
  const capture = () => {
    if (!captured) {
      const report = mergeProvisioningReports(boundary.provisioning(), detectHarnessProvisioning(harnessHost, pinsOf(revision), liveSpend));
      const snapshot = provisioningSnapshotOf(report, declaration);
      const problem = provisioningSnapshotError(snapshot);
      if (problem) throw new Error(`the independent provisioning snapshot is incomplete: ${problem}`);
      captured = { report, snapshot };
    }
    return captured;
  };

  const issuanceOf = (digest: string) => readLauncherIssuance(digest, workRoot);
  const runnerTuple = (rev: string): Phase1RunnerTuple => ({
    revision: rev, host: runnerHost(), hostOS: "windows", policy: DESIGNATED_RUNNER_POLICY, pins: pinsOf(rev), modelFamilies,
  });
  const legArtifactVerifiers = {
    ...DETACHED_CLIENT_LEG_ARTIFACT_VERIFIERS,
    ...w6xLegVerifiers({ issuanceOf }),
  } as LegArtifactVerifiers;
  const backfillText = readFileSync(path.join(repoRoot, ...PRODUCER_BACKFILL_PATH.split("/")), "utf8");

  const trusted: TrustedGateInputs = {
    routeInventory: (rev: string): RouteInventory => routeInventoryOf(driverRouteEnumerator, rev),
    provisioningSnapshot: (rev: string): RevisionBoundProvisioning => {
      if (rev !== revision) throw new Error(`the provisioning snapshot of this composition is bound to ${revision}, not ${rev}`);
      return { revision, snapshot: capture().snapshot };
    },
    runnerTuple,
    codexPortableDecision: async () => readCodexPortableDecision(workRoot, revision),
    codexInstallRun: codexInstallRunReader({
      workRoot,
      expectedOf: (rev) => codexPortableExpectationsAt(repoRoot, rev),
      rootTreeOf: (rev) => codexPortableRootTreeAt(repoRoot, rev),
    }),
    launcherIssuance: issuanceOf,
    reviewVerifier: new JournalReviewVerifier(workRoot),
    modelFamilies,
    legArtifactVerifiers,
    producerCommits: async (): Promise<{ range: string; commits: readonly PhaseCommit[]; backfill: readonly ProducerBackfill[] }> =>
      producerCommitsOf({ repoRoot, revision, backfillText }),
  };

  // The verified route evidence the GATE-3 daemons dispatch with (bound once GATE-2 ran).
  let routeEvidence: ((driver: AgentDriver, route: string) => ConfinedRouteEvidence | undefined) | undefined;

  const gate3Root = path.join(workRoot, ...gateEvidenceDir("gate-3", revision).split("/"));
  const daemonFactory: Phase1DaemonFactory = async (request: Phase1DaemonRequest): Promise<Phase1Daemon> => {
    const requested: Partial<WorkflowDaemonOptions> = request.options ?? {};
    // A GATE-3 daemon runs ONLY in a scratch scene repository under the GATE-3 evidence
    // directory: never the project repository, never a directory outside the work root.
    if (request.gate === "GATE-3") {
      if (!requested.repoDir || !requested.workRoot) throw new Error("a GATE-3 daemon runs only in a scratch scene repository (repoDir and workRoot)");
      if (!inside(gate3Root, requested.repoDir) || !inside(gate3Root, requested.workRoot)) {
        throw new Error("a GATE-3 daemon's scene repository and work root must lie under the GATE-3 evidence directory");
      }
    }
    const scoped = path.join(workRoot, ...gateEvidenceDir(request.gate === "GATE-2" ? "gate-2" : "gate-3", revision).split("/"),
      "daemons", `${scopeName(request.scope)}-${randomUUID().slice(0, 8)}`);
    const daemonWorkRoot = requested.workRoot ?? scoped;
    mkdirSync(daemonWorkRoot, { recursive: true });
    const acpPeers = buildAcpPeers({
      launcher, receiptRoot: path.join(daemonWorkRoot, "acp-receipts"),
      ...(options.genericPeer ? { generic: options.genericPeer } : {}),
    });
    const evidence = request.gate === "GATE-3" ? routeEvidence : undefined;
    const daemonOptions: WorkflowDaemonOptions & { readonly launcher: typeof launcher } = {
      projectPolicy: path.join(repoRoot, "afw.policy.yaml"),
      repoDir: repoRoot,
      hostOS,
      modelFamilies,
      routeResolver: productionRouteResolver(),
      ...(evidence ? { routeEvidence: evidence } : {}),
      // The trusted request options of the gate legs (scene repository, git runner, writer
      // policy, checker runner, commit-service factory, route resolver, family resolver,
      // drivers, host integrations, default driver) override the defaults above ...
      ...requested,
      // ... but never the launcher, its broker principal resolver, the ACP peers or the work root.
      workRoot: daemonWorkRoot,
      launcher,
      brokerPeer: boundary.brokerPeer,
      acpPeers,
    };
    return createProbeScopedDaemon(daemonOptions);
  };

  const context: Phase1Context = {
    workRoot,
    repoRoot,
    ...trustedContextFields(trusted, revision),
    // The full captured detection (OS and harness items): the GATE-2 engine merges its own,
    // identical harness detection over it; GATE-3 compares it with the bound snapshot.
    get provisioning() { return capture().report; },
    declaration,
    liveSpend,
    daemonFactory,
    launcherFactory: () => launcher,
    routes: driverRouteEnumerator,
    modelFamilies,
    exercisers: createExerciserSet({}),
    ...(options.signal ? { signal: options.signal } : {}),
  };

  const gate2Options: Gate2EngineOptions = {
    runner: runnerTuple(revision),
    harnessHost,
    crossRunControls: productionCrossRunControls(boundary),
  };
  const gate3Seams: Gate3Seams = { confinement: productionConfinement(boundary) };

  let conformance: Promise<Readonly<Record<string, InventoryTally>>> | undefined;
  const inventoryConformance = () => {
    conformance ??= (async () => runInventoryConformanceSuites({
      repoRoot,
      reportFile: path.join(workRoot, "suites", "gate", revision, "inventory-junit.xml"),
    }))();
    return conformance;
  };

  const composition: Phase1Composition = {
    revision, repoRoot, workRoot, boundary, trusted, context, gate2Options, gate3Seams,
    inventoryConformance,
    async inventoryInputs(): Promise<InventoryInputs> {
      let tally: InventoryConformance;
      try {
        tally = inventoryConformanceOf(await inventoryConformance());
      } catch (error) {
        tally = { ok: false, error: `the tagged conformance run failed: ${(error as Error).message}` };
      }
      let codex: InventoryInputs["codex"];
      try {
        codex = await trusted.codexPortableDecision();
      } catch {
        codex = undefined; // no readable decision: codex-native stays a deliverable (fail closed)
      }
      return {
        revision, implemented: implementedInventory(), conformance: tally, snapshot: capture().snapshot,
        pins: committedPinsAt(repoRoot, revision), codex, codexInstallRun: trusted.codexInstallRun,
      };
    },
    bindGate2Summary(summary: Gate2Summary): void {
      if (summary.revision !== revision) throw new Error("the GATE-2 summary is for another revision");
      routeEvidence = verifiedRouteEvidence(summary, workRoot);
    },
  };
  trustedCompositions.add(composition);
  return Object.freeze(composition);
}

/** The GATE-3 artifact reader the trusted inputs use: JSON at `<AFW_WORK_ROOT>/<path>` for this revision's GATE-3 paths. */
export function gate3ArtifactsOf(composition: Phase1Composition): (relative: string) => unknown | undefined {
  return workRootArtifactReader(composition.workRoot, composition.revision);
}
