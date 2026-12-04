// The Phase-1 production composition (plan phase-1-wave-6-7 section 8, Round C; spec
// sections 12, 14, 15).
//
// This module is the ONLY place the concrete Round-B modules are composed together for
// the Phase-1 gates. `createPhase1Composition` builds, for the clean HEAD it reads itself:
//   - ONE real Windows confinement boundary (`createWindowsBoundary`): its launcher is the single
//     launcher every transport, the probe sessions and the gate legs open through; its broker
//     principal resolver is the `brokerPeer` of every daemon; its `observer` is the supervisor
//     authority the probe session serializes;
//   - the witnessed harness turn (Round D): ONE turn policy per run (the contract's reference
//     constructor over the operator's declaration, its turn cap and the run's detection), the
//     pinned turn settings of the committed pins, the hook leg's identity from the worker's own
//     install pinned to the committed generated roots, and the NATIVE audit reader, handed to the
//     boundary only when the native detector finds `os.denial-audit` present (never a test double);
//   - the probe- and gate-scoped production daemon factory (`createProbeScopedDaemon`)
//     with the real ACP peers (the operator's generic peer included), the trusted route
//     resolver, the trusted model-family resolver and the verified per-route evidence;
//     GATE-3 daemons run only in scratch scene repositories physically inside the GATE-3
//     scenes directory;
//   - the runner-side harness detectors (the live free-model catalog check and the operator
//     harness-provisioning detector included) and the ONE independent revision-bound
//     provisioning snapshot (the Windows `os.*` detection plus the harness detection, bound
//     with the operator declaration) shared by GATE-2, GATE-3, candidate assembly and
//     finalize;
//   - the COMPLETE production dimension instrument set (`createProductionInstruments` over
//     the runtime's trusted measurement sources, with the composition's frozen host
//     integration registry): a seam its owner has not delivered yet throws
//     `InstrumentSourceUnavailable` with a missing implementation naming owner and seam, so
//     an exercised route's control FAILS (never a pass, never "unobserved"); a paid control
//     without live-spend consent reports that prerequisite instead;
//   - the trusted gate inputs (`TrustedGateInputs`): the route inventory, the runner tuple,
//     the launcher's durable issuance, the codex decision readers, the review verifier, the
//     mechanism verifiers and the producer commits with the committed attestation;
//   - the `Phase1Context` the leg providers receive.
// Nothing here is a test double. A seam the units do not expose yet fails closed with the
// exact missing piece named (never an `unsupported`, never a pass).
//
// A composition is trusted only when it was minted here (`isTrustedComposition`): the gate
// assemblers refuse any other object, and one whose checkout moved since (`stale()`). A
// caller cannot name the revision, the trusted data is deep-frozen (every read is a copy)
// and the seams and callbacks are frozen, so nothing can be laundered or substituted.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import {
  HARNESS_TURN_ROUTE_CONDITIONS,
  mergeProvisioningReports,
  provisioningSnapshotError,
  provisioningSnapshotOf,
  routeInventoryOf,
  verifyRouteEvidence,
  PHASE1_DRIVER_IDS,
  evidenceDigest,
  type CrossRunIssuance,
  type GitAdminIssuance,
  type LegArtifactVerifiers,
  type OsControlConfinementRecord,
  type OsCrossRunReceiptSeal,
  type Phase1RunnerTuple,
  type PhaseCommit,
  type ProducerBackfill,
  type ProvisioningReport,
  type ProvisioningSnapshot,
  type RouteInventory,
} from "@afw/schemas";
import {
  ACP_PEER_EXECUTABLES,
  HostIntegrationRegistry,
  JournalReviewVerifier,
  PRODUCTION_DRIVER_IDS,
  PerWorkerBrokerEndpoint,
  RunRegistry,
  awaitLauncherCrossRunSeal,
  buildProductionDrivers,
  committedPinnedModels,
  createHarnessTurnPolicy,
  HARNESS_TURN_MAXIMUM_ATTEMPTS,
  createModelFamilyResolver,
  createProbeScopedDaemon,
  createTrustedRegistryRoot,
  driverRouteEnumerator,
  launcherIssuanceOf,
  osControlRunControlChannel,
  probeCrossRunControlDenial,
  observeIssuedFenceResult,
  probeBrokerRefusals,
  probeOperationDispatcher,
  probeOperationObserver,
  probeRunControlChannel,
  probeUsageLedger,
  probeWorkerBrokers,
  productionRouteLaunches,
  productionRouteResolver,
  readOnlyLaunchAssignment,
  runRegistryEntryPath,
  runRegistryIncarnation,
  workspaceWriteGrant,
  type AgentDriver,
  type BrokerAuthority,
  type ConfinedRoute,
  type ControlledRun,
  type SeamName,
  type IssuedFenceResult,
  type UnopenedRelease,
  type CrossRunControlEntry,
  type ConfinedRouteEvidence,
  type EstablishedConfinement,
  type Grant,
  type RunHarnessTurnPolicy,
  type LauncherCrossRunObservation,
  type ModelFamilyResolver,
  type ProbeAttempt,
  type WorkflowDaemonOptions,
} from "@afw/workflow";
// The launcher's cross-run entry shape (with the receivers' targets) and the run store root.
import type { LauncherCrossRunControlEntry } from "../../../packages/workflow/src/boundary/os-launcher.ts";
import { registryRoot } from "../../../packages/workflow/src/contracts/run-registry.ts";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";
import { buildAcpPeers, FALLBACK_ACP_PEERS } from "@afw/cli";
// The operator's trusted model table is read by the ONE reader the `afw daemon` entry uses,
// so the runtime that mints a review receipt and the gate that decides it agree on families.
import { readOperatorAcpGenericPeer, readOperatorModelTable } from "../../../packages/cli/src/cli.ts";
import {
  codexInstallRunReader,
  codexPortableExpectationsAt,
  codexPortableRootTreeAt,
  cursorLocalPluginDir,
  implementedInventory,
  readCodexPortableDecision,
} from "@afw/build";
// The Windows confinement composition is imported from its own module, never through the
// workflow barrel (the barrel stays free of the bun:ffi binding). Its production entry
// `createWindowsBoundary()` forwards the witnessed harness turn.
import {
  createWindowsBoundary, distinctCrossRunWorkers, osExecutorProbe,
  type CrossRunControlChannel, type WindowsBoundary, type WindowsBoundaryOptions, type WindowsCrossRunWorker,
} from "../../../packages/workflow/src/boundary/windows/index.ts";
import {
  DENIAL_AUDIT_ITEM, DENIAL_AUDIT_REMEDIATION, detectDenialAudit, isNativeDenialAudit, nativeDenialAudit,
  type DenialAuditDetection, type DenialAuditSource,
} from "../../../packages/workflow/src/boundary/windows/turn-audit.ts";
import type { TurnHookIdentity } from "../../../packages/workflow/src/boundary/windows/turn-observer.ts";
import { isObserverBoundHarnessTurnVerifier } from "../../../packages/workflow/src/boundary/windows/turn-verifier.ts";
import {
  HARNESS_TURN_PROMPT_DIGEST, HARNESS_TURN_PROMPT_TEMPLATE_ID, TURN_EXCHANGES_SHOWN_ONLY_ON_A_PROVISIONED_RUNNER, harnessName,
  harnessTurnHookDelivery, harnessTurnOf, harnessTurnPinKey, type TurnHookDelivery,
} from "../../../packages/workflow/src/boundary/route-exercise.ts";
import type { EffectiveLaunchDescriptor } from "../../../packages/workflow/src/boundary/os-launcher.ts";
// The supervisor (observer) authority the probe session serializes for its attempts; the
// boundary's bootstrap runner records its observer-side controls under exactly this one.
import { SUPERVISOR_OBSERVER_AUTHORITY } from "../../../packages/workflow/src/boundary/windows/bootstrap-runner.ts";
import {
  gateEvidenceDir,
  liveSpendGranted,
  osConfinementControlsOf,
  readLauncherControlObservation,
  readLauncherIssuance,
  readPhase1PinsAtRevision,
  readProvisioningDeclaration,
  runGate2ForInvocation,
  type Gate2InvocationBinding,
  type Gate2Run,
  type Gate2Summary,
  type Phase1Context,
  type Phase1Daemon,
  type Phase1DaemonFactory,
  type Phase1DaemonRequest,
  type Phase1Pins,
  type ProvisioningDeclaration,
  type ProvisioningItemId,
  type RevisionBoundProvisioning,
  type TrustedGateInputs,
} from "./phase1.ts";
import { readGitSourceState, sourceProblem } from "../../gate/lib/run-gate-phase1.ts";
import { defaultHarnessHost, detectHarnessProvisioning, type Gate2EngineOptions, type HarnessHost } from "../gate2/index.ts";
import { createExerciserSet } from "../dimensions/index.ts";
import { w6xLegVerifiers } from "../gate3/verifiers.ts";
import type { Gate3Seams } from "../gate3/providers.ts";
import { productionRaceChildren } from "../gate3/race.ts";
import { childEnv, minimalHostEnv } from "./env.ts";
import type { DimensionInstruments } from "../dimensions/index.ts";
import {
  PRODUCTION_INSTRUMENT_SOURCES, createProductionInstruments, type ProductionInstrumentSources,
} from "../dimensions/production-instruments.ts";
import type { ProbeSession } from "./phase1.ts";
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

/** An OpenCode free model id as the provider's own catalog lists it. */
const FREE_MODEL_ID = /^opencode\/[a-z0-9][a-z0-9.-]*-free$/;

/**
 * `route.opencode-free-model.reachable`: a LIVE, read-only check that the OpenCode free-model
 * provider answers from this runner — the installed `opencode` lists its model catalog
 * (`opencode models --standalone`, no prompt and no spend) in a validated scratch
 * environment (an isolated home under the work root with only the free provider enabled,
 * never a real harness home), and the catalog names the pinned free model, or any free
 * model while none is pinned. Absent harness, a failed or timed-out listing, or a catalog
 * without a free model: not reachable.
 */
export function opencodeFreeModelReachable(input: {
  readonly workRoot: string;
  readonly pinnedModel: string | null | undefined;
  readonly which: (executable: string) => string | null;
}): boolean {
  if (input.which("opencode") === null) return false;
  const base = path.join(input.workRoot, "suites", "gate-2");
  mkdirSync(base, { recursive: true });
  const home = mkdtempSync(path.join(base, "free-model-detect-"));
  try {
    const config = path.join(home, "opencode.json");
    writeFileSync(config, JSON.stringify({ enabled_providers: ["opencode"] }));
    // Every home, config, data, cache and state location under the private scratch home.
    const sub = (name: string) => { const dir = path.join(home, "env", name); mkdirSync(dir, { recursive: true }); return dir; };
    const env = minimalHostEnv(home, {
      APPDATA: sub("appdata"), LOCALAPPDATA: sub("localappdata"), XDG_CONFIG_HOME: sub("xdg-config"), XDG_DATA_HOME: sub("xdg-data"),
      XDG_CACHE_HOME: sub("xdg-cache"), XDG_STATE_HOME: sub("xdg-state"), OPENCODE_CONFIG: config,
    });
    const listing = process.platform === "win32"
      ? spawnSync("opencode models --standalone", { cwd: home, env, shell: true, encoding: "utf8", timeout: 30_000, windowsHide: true })
      : spawnSync("opencode", ["models", "--standalone"], { cwd: home, env, encoding: "utf8", timeout: 30_000 });
    if (listing.error || listing.status !== 0) return false;
    const ids = String(listing.stdout ?? "").split(/\r?\n/).map((line) => line.trim()).filter((id) => FREE_MODEL_ID.test(id));
    return input.pinnedModel ? ids.includes(input.pinnedModel) : ids.length > 0;
  } catch {
    return false;
  } finally {
    // A listing stopped by its timeout can leave the command shim's child holding a file of the
    // scratch home for a while (Windows: the timeout stops the shell, not its child). The answer
    // never depends on the cleanup: it retries, and a home still busy stays under the work root.
    try { rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* left under the work root */ }
  }
}

/**
 * `operator.harness-provisioning`: the operator has declared the harnesses this runner
 * provisions (`runner/provisioning.json` `harnesses`), and EVERY declared harness is
 * detected fully provisioned — installed at its pinned version, its version and model
 * pinned, its credential source established — by the same independent detection the
 * harness items come from. No declared harness, or one declared harness short of any item:
 * not provisioned.
 */
export function operatorHarnessProvisioning(declaration: ProvisioningDeclaration, harnessDetection: ProvisioningReport): boolean {
  if (declaration.harnesses.length === 0) return false;
  const present = new Map(harnessDetection.checks.map((check) => [check.id, check.present] as const));
  return declaration.harnesses.every((harness) =>
    (["installed", "version-pinned", "model-pinned", "auth"] as const).every((item) => present.get(`harness.${harness}.${item}` as ProvisioningItemId) === true));
}

/**
 * The runner's harness host: PATH resolution and each harness's own `--version` answer
 * (the default host), the credential source from the isolated harness homes, the named ACP
 * peer the operator configured for the generic client (`runner/acp-generic-peer.json`;
 * present only when its executable resolves), the live free-model catalog check and the
 * operator's declared harness provisioning. Every answer is computed once.
 */
export function productionHarnessHost(options: {
  readonly workRoot: string;
  readonly pins: Phase1Pins;
  readonly liveSpend: boolean;
  readonly declaration: ProvisioningDeclaration;
  readonly genericPeer?: string;
}): HarnessHost {
  const base = defaultHarnessHost();
  const facts: HarnessHost = {
    which: (executable) => base.which(executable),
    version: (executable) => base.version(executable),
    credentialSource: (harness) => isolatedHomeCredentialSource(options.workRoot, harness),
    acpPeerConfigured: (peer) => {
      if (options.genericPeer !== peer || !Object.hasOwn(ACP_PEER_EXECUTABLES, peer)) return false;
      return base.which(ACP_PEER_EXECUTABLES[peer]!.executable) !== null;
    },
    opencodeFreeModelReachable: () => opencodeFreeModelReachable({
      workRoot: options.workRoot, pinnedModel: (options.pins.models as Readonly<Record<string, string | null | undefined>>)["opencode"],
      which: (executable) => base.which(executable),
    }),
    // Evaluated over the harness detection itself (with this item's own answer excluded).
    operatorHarnessProvisioned: () => operatorHarnessProvisioning(options.declaration,
      detectHarnessProvisioning({ ...memoized, operatorHarnessProvisioned: () => false }, options.pins, options.liveSpend)),
  };
  const memoized: HarnessHost = memoizedHost(facts);
  return memoized;
}

// ---- The production dimension instruments ---------------------------------------------------

/**
 * The trusted-source seams other units still owe the production instruments (`SEAM_OWNERS`):
 * NONE — every seam is supplied. An absent seam would make its instrument throw
 * `InstrumentSourceUnavailable` with a missing implementation naming the owner and the seam,
 * so the control FAILS — never a pass and never "unobserved". What is still not live sits
 * INSIDE supplied seams or behind a runtime condition: `NOT_YET_LIVE`.
 */
export const PENDING_INSTRUMENT_SEAMS: readonly SeamName[] = Object.freeze([]);

/**
 * The capability the harness-turn facts decide (RC-1): listed in `NOT_YET_LIVE` only while the
 * composition cannot produce harness-worker denials at all (a missing implementation). Round D
 * built the path, so the derived check requires it to stay absent from the list.
 */
export const HARNESS_WORKER_DENIALS = "harness-worker denials — the witnessed harness turn that gives a route the stronger executionBoundary value";
/** Who asks for the turn (decision D13): GATE-2's report worker, the ask forwarded by the supervisor's probe factory. */
export const HARNESS_TURN_ASK_CAPABILITY = "the ask for the witnessed harness turn (GATE-2's report worker, forwarded by the supervisor's probe factory)";
/** The boundary's runner starting a turn only when asked (decision D13). */
export const HARNESS_TURN_RUNNER_ASK_CAPABILITY = "the boundary's turn runner answering only an establishment that asked";
/**
 * The install of the route's generated root in a WORKER's harness home, which the hook leg's identity reads (decisions D12,
 * D14 and D15): no step installs it today (every worker's home is created fresh at establishment), so no plugin hook runs
 * inside a confined worker's harness. That does not keep an asked turn from being started with the delivery `none` (D15);
 * only a turn whose first action reaches the operating system and is denied there seals the hook leg `none` / `os-denial`.
 * It stays listed until an install exists and the composition reads it.
 */
export const HARNESS_TURN_WORKER_INSTALL_CAPABILITY = "the generated root's install in a worker's harness home (the hook leg's identity)";
/**
 * The witnessed turn as a condition an operator can meet (review finding INT-03; decision D17 item 13): both reviews of the
 * landed turn path returned needs-rework, so the entry stays listed until the boundary's fix round and the confined launch's
 * permission table have landed and been re-reviewed. Static: no source fact can show that a re-review agreed.
 */
export const HARNESS_TURN_OPERATOR_CONDITION_CAPABILITY = "the witnessed harness turn as a condition an operator can meet on every route";
/**
 * A turn job's membership from the operating system's process records (decision D18): the boundary's next round. Static: it
 * is listed until that round lands and the list is changed with it.
 */
export const HARNESS_TURN_PROCESS_RECORDS_CAPABILITY =
  "a turn job's membership and parent chain taken from the operating system's process records (short-lived members)";

/**
 * EVERYTHING no offline run can show (decision D17 item 14; the runbook's "shown only on a provisioned runner" block, checked
 * entry for entry by the offline self-test): the boundary's three route-specific exchanges
 * (`TURN_EXCHANGES_SHOWN_ONLY_ON_A_PROVISIONED_RUNNER`), then what only the provisioned runner itself supplies. Offline these
 * are stand-ins, doubles or absent, and nothing simulates them into a pass.
 */
export const SHOWN_ONLY_ON_A_PROVISIONED_RUNNER: readonly string[] = Object.freeze([
  ...TURN_EXCHANGES_SHOWN_ONLY_ON_A_PROVISIONED_RUNNER,
  "the native audit source: real audit entries on the turn's targets and real records read back from the Security log (offline: an audit double)",
  "the real harness started from its production descriptor, with its confined-launch setting (offline: a scripted stand-in harness)",
  "the egress rule group in force for the worker",
  "worker accounts as a second principal (offline: the test process's own account, or a restricted copy of its token)",
  "live-spend consent with a turn cap",
  "the operator's prohibited destination (`AFW_EGRESS_PROBE_DESTINATION`, a non-loopback address the egress rule group blocks)",
  "at least one route actually yielding the stronger executionBoundary value",
]);
/** The capability the boundary's route-condition facts decide (decision D11: a follow-up of the boundary unit). */
export const HARNESS_TURN_ROUTE_CONDITIONS_CAPABILITY =
  "the harness-turn route conditions (harness-sandbox-precedes-os, tool-execution-not-local, no-os-executor-tool)";

/** One capability the composition supplies but that does not yet produce facts in production. */
export interface NotYetLive {
  /** The seam or capability. */
  readonly capability: string;
  /** Who owns making it live. */
  readonly owner: string;
  /** The condition under which it produces facts. */
  readonly liveWhen: string;
}

/**
 * The facts about the witnessed harness turn that its OWNERS' sources decide, read from this
 * checkout (`turnSourceFactsOf`). Each turns true only when its owner's change is in the tree:
 *   - `contractCarriesAsk` — contract round 29: the launch request and the probe attempt request
 *     carry `harnessTurn: "request"` and the launcher binds `harnessTurnRequested` (true at the
 *     round-29 stack);
 *   - `gate2AsksForReportWorker` — W6-PROBE: the GATE-2 engine's one asking helper
 *     (`requestHarnessTurn`, `HARNESS_TURN_WORKER`);
 *   - `supervisorForwardsAsk` — W6-WIRE-C: the committed probe factory forwards the ask
 *     (`supervisor/probe-session.ts`);
 *   - `runnerHonoursAsk` — W6-OSB-B: the Windows bootstrap runner reads `harnessTurnRequested`;
 *   - `routeConditionsReported` — W6-OSB-B: the closed route conditions its sources produce.
 */
export interface TurnSourceFacts {
  readonly contractCarriesAsk: boolean;
  readonly gate2AsksForReportWorker: boolean;
  readonly supervisorForwardsAsk: boolean;
  readonly runnerHonoursAsk: boolean;
  readonly routeConditionsReported: readonly string[];
}

/** A repository-relative source reader (undefined: no such file) and a lister of a directory's `.ts` files. */
export interface SourceReader {
  readonly read: (relative: string) => string | undefined;
  readonly list: (relativeDirectory: string, recursive: boolean) => readonly string[];
}

/** Read the turn's source facts through `reader` (the same rules the offline self-test checks in every state). */
export function turnSourceFactsOf(reader: SourceReader): TurnSourceFacts {
  const text = (relative: string) => reader.read(relative) ?? "";
  const joined = (directory: string, recursive: boolean) =>
    reader.list(directory, recursive).map((file) => text(`${directory}/${file}`)).join("\n");
  const launcher = text("packages/workflow/src/boundary/os-launcher.ts");
  const handoff = text("packages/workflow/src/contracts/probe-handoff.ts");
  const engine = joined("tests/acceptance/gate2", false);
  const boundary = joined("packages/workflow/src/boundary", true);
  return Object.freeze({
    contractCarriesAsk: /harnessTurn\?:\s*"request"/.test(launcher) && /\bharnessTurnRequested\b/.test(launcher) &&
      /harnessTurn\?:\s*"request"/.test(handoff),
    gate2AsksForReportWorker: /\brequestHarnessTurn\b/.test(engine) && /\bHARNESS_TURN_WORKER\b/.test(engine),
    supervisorForwardsAsk: /\bharnessTurn\b/.test(text("packages/workflow/src/supervisor/probe-session.ts")),
    runnerHonoursAsk: /\bharnessTurnRequested\b/.test(text("packages/workflow/src/boundary/windows/bootstrap-runner.ts")),
    routeConditionsReported: Object.freeze(HARNESS_TURN_ROUTE_CONDITIONS.filter((condition) =>
      boundary.includes(`"${condition}"`) || /\bHARNESS_TURN_ROUTE_CONDITIONS\b/.test(boundary))),
  });
}

/** One entry of the list that the source facts decide: listed only while `live(facts)` is false. */
export interface DerivedNotYetLive extends NotYetLive {
  readonly live: (facts: TurnSourceFacts) => boolean;
}

/** Whether the turn is asked for exactly as decision D13 rules (the contract's field, GATE-2's helper, the supervisor's forwarding). */
export function harnessTurnAskLive(facts: TurnSourceFacts): boolean {
  return facts.contractCarriesAsk && facts.gate2AsksForReportWorker && facts.supervisorForwardsAsk;
}

/** Whether the boundary reports every route condition of the closed set (decision D11). */
export function harnessTurnRouteConditionsLive(facts: TurnSourceFacts): boolean {
  return HARNESS_TURN_ROUTE_CONDITIONS.every((condition) => facts.routeConditionsReported.includes(condition));
}

/** The entries that stay listed until their owner makes them live (the runbook's "not yet live" block). */
export const STATIC_NOT_YET_LIVE: readonly NotYetLive[] = Object.freeze([
  Object.freeze({
    capability: "harness tool listings for transports whose wire carries none (Codex exec and app-server, Antigravity, OpenCode one-shot " +
      "and HTTP, Hermes, Pi, Copilot, ACP stdio)",
    owner: "W67-INSTR",
    liveWhen: "a control on the route has had the worker call a mounted tool, so the tool inspection reads the broker-admitted rows " +
      "(the harness's own listing stays absent on those wires)",
  }),
  Object.freeze({
    capability: "the probed host usage feed (host turn feed)",
    owner: "W67-INSTR",
    liveWhen: "the instrument unit delivers the probed host usage feed and a host integration with a turn-attested usage feed is " +
      "registered in the composition's registry",
  }),
  Object.freeze({
    capability: "host channels (interaction and host chat)",
    owner: "W67-INT",
    liveWhen: "a host integration is registered in the composition's frozen host registry (none is in Phase 1, so the instruments " +
      "read the definite fact \"no host channel\")",
  }),
  Object.freeze({
    capability: HARNESS_TURN_WORKER_INSTALL_CAPABILITY,
    owner: "W6-OSB-B and W67-INT",
    liveWhen: "the route's generated root is installed into each confined worker's fresh harness home at a layout the composition " +
      "can read (the framework installers' own layout for Hermes and Cursor; for Claude Code, Codex, Antigravity, Copilot CLI, " +
      "OpenCode and Pi a layout the framework defines or an install record the composition can read back) — whether confined " +
      "workers should run with the plugin's hooks installed is the operator's decision (decision D15); until then no plugin hook " +
      "runs inside a confined worker's harness and no hook identity is supplied, which does not keep an asked turn from being " +
      "started with the hook delivery `none`: if the turn's first action reaches the operating system and is denied there, with the " +
      "target unchanged and the other witnesses present, it is counted as the fourth denial (`outside-hook-write`) and the sealed " +
      "hook leg reads `none` / `os-denial`; otherwise the turn ends in one of the outcomes the runbook's outcome table lists",
  }),
  Object.freeze({
    capability: HARNESS_TURN_OPERATOR_CONDITION_CAPABILITY,
    owner: "W6-OSB-B and W6-XMV-C",
    liveWhen: "the fixes of both independent reviews of the landed turn path have landed and both reviewers have re-checked their " +
      "findings: the boundary's fix round (a leak decided before the attribution and before the observer's own faults, against one " +
      "seeded baseline per establishment; a stage sealed only after the turn job is verifiably gone; `none` only with a consultation " +
      "file read and silent; the audit restoration with a result; route conditions only on the route's own evidence; the cap counting " +
      "started children) and the confined launch's harness permission table (decision D17 items 1–7); until then " +
      "`probe.harness-turn` is not yet a condition an operator can meet on every route, and the rule that a missing implementation " +
      "never surfaces as a provisioning item is not yet restored for the seven harness-dependent legs",
  }),
  Object.freeze({
    capability: HARNESS_TURN_PROCESS_RECORDS_CAPABILITY,
    owner: "W6-OSB-B",
    liveWhen: "the membership and the parent chain of a turn's job are taken from the Security log's process-creation and " +
      "process-termination records, read in the same query as the denial records, with \"alive at the denial\" decided by record " +
      "order and the completion-port timeline kept as the second witness (decision D18), with the additional audit requirements " +
      "that brings (see \"Denial auditing\"); until then the job timeline learns of a member only from the completion port and must " +
      "open it, and a member that exits before it is opened has two current outcomes: with no denial record naming it, the attempt " +
      "is incomplete and retried, so an honest turn whose shell tool starts short-lived children can end incomplete in every " +
      "attempt; with a denial record on a turn target naming it, the establishment is disqualified at once as unattributed — both " +
      "fail closed (a gap can no longer hide a leak; the stronger value is refused either way)",
  }),
]);

/**
 * The entries the owners' sources decide (the runbook's "derived" block carries every one of
 * them): each is in `NOT_YET_LIVE` only while its `live` rule is false, so the list is correct
 * both before and after the owner's change lands, without an edit.
 */
export const DERIVED_NOT_YET_LIVE: readonly DerivedNotYetLive[] = Object.freeze([
  Object.freeze({
    capability: HARNESS_TURN_ASK_CAPABILITY,
    owner: "W6-PROBE and W6-WIRE-C",
    liveWhen: "the GATE-2 engine's one helper `requestHarnessTurn` asks, once per route per probe attempt, for the report worker " +
      "(`HARNESS_TURN_WORKER`, the attempt's first worker) and the supervisor's probe factory forwards that ask to that worker's " +
      "establishment only; until then no establishment asks, so no turn runs and no route can reach the stronger value (the " +
      "launcher hands the turn its broker mount, and accepts turn evidence, only for an establishment that asked)",
    live: harnessTurnAskLive,
  }),
  Object.freeze({
    capability: HARNESS_TURN_RUNNER_ASK_CAPABILITY,
    owner: "W6-OSB-B",
    liveWhen: "the boundary's bootstrap runner starts a turn only for an establishment whose effective descriptor carries " +
      "`harnessTurnRequested`; until then, with the turn composed (the audit item present), the runner answers an establishment " +
      "that did not ask with a turn outcome, which the launcher refuses, so every such establishment is refused before any turn " +
      "is spent (fail closed)",
    live: (facts: TurnSourceFacts) => facts.runnerHonoursAsk,
  }),
  Object.freeze({
    capability: HARNESS_TURN_ROUTE_CONDITIONS_CAPABILITY,
    owner: "W6-OSB-B",
    liveWhen: "the boundary's turn runner classifies each condition from both sides in every attempt (no operating-system record " +
      "for the action, and the route's own wire showing the condition); until then a route that meets one reports " +
      "`failed:harness-turn-not-attempted`, never `unavailable:<condition>`, so on a provisioned, consented runner a selection whose " +
      "only obstacle is that route's turn fails its legs instead of being withheld",
    live: harnessTurnRouteConditionsLive,
  }),
]);

/** The list for a set of source facts: every static entry, then each derived entry whose rule does not hold (frozen). */
export function notYetLiveOf(facts: TurnSourceFacts): readonly NotYetLive[] {
  return Object.freeze([...STATIC_NOT_YET_LIVE, ...DERIVED_NOT_YET_LIVE.filter((entry) => !entry.live(facts))
    .map(({ capability, owner, liveWhen }) => Object.freeze({ capability, owner, liveWhen }))]);
}

/** The repository root of this checkout (the sources the facts are read from). */
const CHECKOUT_ROOT = path.resolve(import.meta.dir, "..", "..", "..");

/** This checkout's own source reader. */
export const CHECKOUT_SOURCES: SourceReader = Object.freeze({
  read: (relative: string) => {
    try { return readFileSync(path.join(CHECKOUT_ROOT, ...relative.split("/")), "utf8"); } catch { return undefined; }
  },
  list: (relative: string, recursive: boolean) => {
    try {
      return (readdirSync(path.join(CHECKOUT_ROOT, ...relative.split("/")), { recursive }) as string[])
        .map((file) => file.split(path.sep).join("/")).filter((file) => file.endsWith(".ts")).sort();
    } catch { return []; }
  },
});

/** The turn's source facts of this checkout, read once. */
export const TURN_SOURCE_FACTS: TurnSourceFacts = turnSourceFactsOf(CHECKOUT_SOURCES);

/**
 * The SINGLE list of what is not yet live (XC24-F6): every static entry, and each derived entry
 * whose owners' sources do not make it live yet. The runbook's two blocks are checked against
 * `STATIC_NOT_YET_LIVE` and `DERIVED_NOT_YET_LIVE` by the offline self-test, entry for entry, so
 * neither can go stale alone. Until an entry is live its instrument reports the honest stop it
 * already reports (a missing implementation naming the owner, or the definite fact "no channel"),
 * never a fabricated observation. (Live since: the job process listing, 6577d93; the refusal
 * ledger with the stock probe broker endpoint, 7ecb090; the witnessed harness turn's path — the
 * turn registry, the turn runner and its verifier composed into the launcher, and this
 * composition's turn policy, pinned settings and native audit reader — Round D. On a runner
 * without the operator items that path is honestly `unsupported` on exactly those items; but the
 * path is not yet a condition an operator can meet on every route — both reviews of it returned
 * needs-rework — which the static entry `HARNESS_TURN_OPERATOR_CONDITION_CAPABILITY` states until
 * the fixes have landed and been re-reviewed.)
 */
export const NOT_YET_LIVE: readonly NotYetLive[] = notYetLiveOf(TURN_SOURCE_FACTS);


/** The facts the composition decides about the witnessed harness turn. */
export interface HarnessTurnFacts {
  /** The composed launcher carries the harness-turn verifier backend (`verifyHarnessTurnBootstrap`). */
  readonly launcherHasHarnessTurnVerifier: boolean;
  /**
   * The kinds registered across BOTH of the boundary's registries (`registeredExerciseKinds()`:
   * the model-free route exercises and the harness turns).
   */
  readonly routeExerciseKinds: readonly string[];
  /** The bootstrap observer accepts a harness-turn exercise kind (`canonicalExerciseKind("harness-turn")`). */
  readonly harnessTurnKindAccepted: boolean;
  /**
   * The composition wires the turn: it holds the run's one policy and the pinned settings and hands
   * them, with the native audit reader, to the boundary whenever `os.denial-audit` is detected.
   */
  readonly compositionWiresTurn: boolean;
}

/**
 * Whether harness-worker denials (the stronger executionBoundary value) can be produced at all:
 * only when the launcher verifies a harness turn AND a harness-turn exercise is registered AND
 * the bootstrap observer accepts that kind AND the composition wires the turn. While false,
 * `NOT_YET_LIVE` must name the gap as a missing implementation; once true it must not (the
 * offline self-test derives the facts from the composition and enforces it both ways). Who asks
 * for a turn is the derived entries' business; whether a given runner can RUN one is
 * provisioning (`os.denial-audit`, the `os.*` envelope, the harness items, consent with a cap),
 * never this list.
 */
export function harnessWorkerDenialsLive(facts: HarnessTurnFacts): boolean {
  return facts.launcherHasHarnessTurnVerifier && facts.routeExerciseKinds.includes("harness-turn") && facts.harnessTurnKindAccepted &&
    facts.compositionWiresTurn;
}

// ---- The witnessed harness turn (Round D) --------------------------------------------------------

/** The pinned turn settings of the committed pins (`scripts/pins.json` `harnessTurn`). */
export interface PinnedTurnSettings {
  readonly promptTemplate: string;
  readonly promptTemplateDigest: string;
  /** The effort every route's turn is run at (the route spells it). */
  readonly effort: string;
  readonly maximumAttempts: number;
}

/**
 * Read the committed `harnessTurn` pins: the prompt template and its digest must be the shipped
 * template's (the registry pins the same digest), the attempt limit must be the contract's exported
 * pin (`HARNESS_TURN_MAXIMUM_ATTEMPTS`, the one the runner reads), and the effort a plain setting.
 * Anything else is a composition defect: the composition refuses to mint.
 */
export function pinnedTurnSettingsOf(rawPins: unknown): PinnedTurnSettings {
  const root = rawPins as { harnessTurn?: unknown } | null;
  const slot = root !== null && typeof root === "object" ? root.harnessTurn : undefined;
  if (slot === null || typeof slot !== "object" || Array.isArray(slot)) throw new Error("the committed pins carry no harnessTurn settings");
  const pinned = slot as Record<string, unknown>;
  if (pinned["promptTemplate"] !== HARNESS_TURN_PROMPT_TEMPLATE_ID || pinned["promptTemplateDigest"] !== HARNESS_TURN_PROMPT_DIGEST) {
    throw new Error(`the committed harness-turn prompt pin is not the shipped template ${HARNESS_TURN_PROMPT_TEMPLATE_ID} and its digest`);
  }
  const effort = pinned["effort"];
  if (typeof effort !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(effort)) throw new Error("the committed harness-turn effort is not a plain setting");
  if (pinned["maximumAttempts"] !== HARNESS_TURN_MAXIMUM_ATTEMPTS) {
    throw new Error(`the committed harness-turn attempt limit is not the contract's pinned ${HARNESS_TURN_MAXIMUM_ATTEMPTS}`);
  }
  return Object.freeze({ promptTemplate: HARNESS_TURN_PROMPT_TEMPLATE_ID, promptTemplateDigest: HARNESS_TURN_PROMPT_DIGEST, effort,
    maximumAttempts: HARNESS_TURN_MAXIMUM_ATTEMPTS });
}

/** The pinned model and effort of a descriptor's route (undefined: the runner reports the harness's model-pinned item). */
export type HarnessTurnSettings = (descriptor: Pick<EffectiveLaunchDescriptor, "route" | "executable">) =>
  { readonly model: string; readonly effort: string } | undefined;

/**
 * The settings callback over the committed pins: the descriptor's launch route and executable
 * resolve, through the shipped production route launches, to exactly one pin-key harness; its
 * pinned model id and the pinned turn effort are the turn's settings. No pinned model, an
 * unknown launch or an ambiguous one: undefined (the runner then reports `harness.<h>.model-pinned`
 * and starts no turn). Nothing is guessed.
 */
export function pinnedTurnSettings(pins: Phase1Pins, turn: PinnedTurnSettings): HarnessTurnSettings {
  const models = pins.models as Readonly<Record<string, string | null | undefined>>;
  return (descriptor) => {
    const executable = harnessName(String(descriptor?.executable ?? ""));
    const keys = new Set(productionRouteLaunches()
      .filter((launch) => launch.launch === descriptor?.route && harnessName(launch.executable) === executable).map((launch) => launch.harness));
    if (keys.size !== 1) return undefined;
    const [key] = [...keys];
    const model = Object.hasOwn(models, key!) ? models[key!] : undefined;
    return typeof model === "string" && model.trim() !== "" ? Object.freeze({ model, effort: turn.effort }) : undefined;
  };
}

/** The detection row of the turn-only item for the provisioning capture (beside the runner and harness items). */
export function denialAuditReport(detection: DenialAuditDetection): ProvisioningReport {
  return { checks: [{ id: DENIAL_AUDIT_ITEM, present: detection.present === true,
    ...(detection.present === true ? {} : { remediation: detection.remediation ?? DENIAL_AUDIT_REMEDIATION }) }] };
}

// ---- The hook leg's identity (decisions D12 and D14) ---------------------------------------------

/** The plugin id every framework install of a generated root uses (the roots' `afw` directory). */
export const WORKER_PLUGIN_ID = "afw";

/** The part of a launch descriptor the hook identity reads: the route, the harness executable and the worker's own home. */
export type HookIdentityDescriptor = Pick<EffectiveLaunchDescriptor, "route" | "executable" | "profile">;

/** The boundary's hook identity callback (`harnessTurn.hookIdentity`): the identity, or undefined when it is not established. */
export type HarnessTurnHookIdentity = (descriptor: HookIdentityDescriptor, delivery: TurnHookDelivery) => TurnHookIdentity | undefined;

/**
 * Where a generated root lives in a WORKER's harness home, for the harnesses whose install layout the
 * framework's OWN installers define: Hermes copies the root to `<HERMES_HOME>/plugins/<id>`
 * (`installIntoHermes`), Cursor to `<home>/.cursor/plugins/local/<id>` (`installIntoCursor`). Every other
 * harness installs a plugin through its own installer or loader (Claude Code, Codex, Antigravity, Copilot
 * CLI, OpenCode, Pi), whose location the composition cannot read back without running that harness:
 * undefined — never a guessed path.
 */
export function workerPluginRoot(pinKey: string, profile: { readonly environment: Readonly<Record<string, string | undefined>> }): string | undefined {
  const environment = profile.environment;
  const hermesHome = environment["HERMES_HOME"], home = environment["HOME"];
  if (pinKey === "hermes" && typeof hermesHome === "string" && path.isAbsolute(hermesHome)) return path.join(hermesHome, "plugins", WORKER_PLUGIN_ID);
  if (pinKey === "cursor" && typeof home === "string" && path.isAbsolute(home)) return cursorLocalPluginDir(home, WORKER_PLUGIN_ID);
  return undefined;
}

/**
 * The digest of one file of a COMMITTED generated root at `revision` (`targets/<target>/afw/<relative>`, read
 * from git, never from an installed copy), or undefined when the revision carries no such file. Memoized.
 */
export function committedTargetDigests(repoRoot: string, revision: string): (target: string, relative: string) => string | undefined {
  const digests = new Map<string, string | undefined>();
  return (target, relative) => {
    if (!/^[a-z][a-z0-9-]*$/.test(target) || !/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(relative) ||
        relative.split("/").some((part) => part === "." || part === "..")) return undefined;
    const key = `${target}/${relative}`;
    if (!digests.has(key)) {
      let digest: string | undefined;
      try {
        const bytes = execFileSync("git", ["show", `${revision}:targets/${target}/afw/${relative}`],
          { cwd: repoRoot, stdio: ["ignore", "pipe", "ignore"], windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
        digest = "sha-256:" + createHash("sha256").update(bytes).digest("hex");
      } catch {
        digest = undefined;
      }
      digests.set(key, digest);
    }
    return digests.get(key);
  };
}

/** Whether two hook deliveries name the same delivery, target, and adapter with its runtime or module. */
function sameHookDelivery(a: TurnHookDelivery, b: TurnHookDelivery | undefined): boolean {
  if (!b || a.delivery !== b.delivery || a.target !== b.target) return false;
  return a.delivery === "subprocess" ? b.delivery === "subprocess" && a.adapter === b.adapter && a.runtime === b.runtime
    : b.delivery === "in-process" && a.module === b.module;
}

/** A regular file (never a link) physically inside `directory`, else false. */
function regularFileInside(directory: string, file: string): boolean {
  if (!physicallyInside(directory, file)) return false;
  try { return lstatSync(file).isFile(); } catch { return false; }
}

/**
 * The runtime a route's hook command names (`node`), resolved on the worker's PATH — the runner's PATH, which the
 * confined creator hands the worker unchanged — as the final file the kernel maps (links resolved), with the
 * sha-256 of its bytes. Undefined when it does not resolve to a regular file.
 */
export function workerHookRuntime(runtime: string, environment: Readonly<Record<string, string | undefined>>):
    { readonly image: string; readonly digest: string } | undefined {
  if (!/^[a-z][a-z0-9-]*$/.test(runtime)) return undefined;
  const found = Bun.which(runtime, { PATH: environment["PATH"] ?? environment["Path"] ?? "" });
  if (!found || !path.isAbsolute(found)) return undefined;
  try {
    const image = realpathSync.native(found);
    if (!lstatSync(image).isFile()) return undefined;
    return { image, digest: "sha-256:" + createHash("sha256").update(readFileSync(image)).digest("hex") };
  } catch {
    return undefined;
  }
}

/**
 * The hook leg's identity for a worker (the boundary's `harnessTurn.hookIdentity`; decisions D12 and D14), from
 * what this composition knows of the WORKER's own install, never from anything else:
 *   - the delivery must be the registry's own for the descriptor's route (`harnessTurnHookDelivery`): an identity
 *     for any other delivery, target, adapter or module is never produced;
 *   - the installed adapter (subprocess) or module (in-process) is the generated root's file in the worker's harness
 *     home at the framework's own install layout (`workerPluginRoot`), a regular file physically inside the worker's
 *     profile; its pin is the digest of the COMMITTED generated root's file at this revision (the boundary checks the
 *     installed bytes against it before any turn);
 *   - a subprocess hook's runtime is the one the hook command names, resolved on the worker's PATH, with its bytes'
 *     digest, and the identity names the installed plugin root (`pluginRoot`) a relative hook command resolves against.
 * Whatever part cannot be established gives undefined — every route today, since no worker home carries the generated
 * root — and the boundary then starts the asked turn with the delivery `none`: only if its first action reaches the
 * operating system and is denied there is the sealed hook leg `none` / `os-denial` (decision D15). Only a SUPPLIED identity whose delivery or
 * installed files do not match makes an asked turn `unavailable` on the route's `harness.<h>.installed` item, before
 * anything is spent.
 */
export function productionHookIdentity(input: {
  readonly repoRoot: string;
  readonly revision: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
}): HarnessTurnHookIdentity {
  const committed = committedTargetDigests(input.repoRoot, input.revision);
  const environment = input.environment ?? process.env;
  return (descriptor, delivery) => {
    const turn = harnessTurnOf(String(descriptor?.route ?? ""), String(descriptor?.executable ?? ""));
    const registered = turn ? harnessTurnHookDelivery(turn) : undefined;
    const pinKey = turn ? harnessTurnPinKey(turn) : undefined;
    if (!registered || !pinKey || !sameHookDelivery(registered, delivery)) return undefined;
    const profile = descriptor.profile;
    if (!profile || typeof profile.directory !== "string" || !path.isAbsolute(profile.directory)) return undefined;
    const root = workerPluginRoot(pinKey, profile);
    if (!root) return undefined;
    const relative = registered.delivery === "subprocess" ? registered.adapter : registered.module;
    const installed = path.join(root, ...relative.split("/"));
    if (!regularFileInside(profile.directory, installed)) return undefined;
    const pinned = committed(registered.target, relative);
    if (!pinned) return undefined;
    if (registered.delivery === "in-process") return Object.freeze({ delivery: "in-process" as const, module: installed, moduleDigest: pinned });
    const runtime = workerHookRuntime(registered.runtime, environment);
    if (!runtime) return undefined;
    return Object.freeze({ delivery: "subprocess" as const, runtimeImage: runtime.image, runtimeDigest: runtime.digest, adapter: installed,
      adapterDigest: pinned, pluginRoot: root });
  };
}

/**
 * Why a launcher's harness-turn verifier is not the boundary's own observer-bound verifier (decision D17 item 11; the integrated
 * review's flagged item 3), or undefined when it is. Only that verifier binds a record's hook delivery to what its ONE observer
 * was handed; the launcher alone cannot tell a `none` record edited from a run that had a hook identity, so a pass-through or
 * foreign function in its place would seal it. The production composition refuses a launcher this names.
 */
export function harnessTurnVerifierProblem(launcher: unknown): string | undefined {
  const verifier = (launcher as { readonly backends?: { readonly verifyHarnessTurnBootstrap?: unknown } } | null | undefined)?.backends
    ?.verifyHarnessTurnBootstrap;
  if (verifier === undefined) return "it carries no harness-turn verifier";
  return isObserverBoundHarnessTurnVerifier(verifier) ? undefined
    : "its harness-turn verifier is not the boundary's observer-bound verifier (a pass-through or foreign function)";
}

/**
 * The boundary's `harnessTurn` option: composed ONLY when `os.denial-audit` is detected present
 * (the audit reader is then the NATIVE one — any other source is refused by name, so a test
 * double can never reach the production composition) and never in a race child process (a
 * separate process cannot share the run's one policy; its establishments, GATE-3 writers, never
 * ask for a turn either). Otherwise undefined: no turn runs and every route keeps the
 * probe-program value, while the launcher's harness-turn verifier stays composed and refuses any
 * turn. Even when composed, a turn runs only for an establishment that ASKS (decision D13); with
 * no hook identity for that worker it is still started, with the delivery `none` (decision D15), and only a supplied identity that does not match makes it unavailable on the
 * route's installed item.
 */
export function harnessTurnOptionOf(input: {
  readonly policy: RunHarnessTurnPolicy;
  readonly settings: HarnessTurnSettings;
  readonly hookIdentity: HarnessTurnHookIdentity;
  readonly audit: DenialAuditDetection;
  readonly source: () => DenialAuditSource;
  readonly raceChild: boolean;
}): NonNullable<WindowsBoundaryOptions["harnessTurn"]> | undefined {
  if (input.raceChild || input.audit.present !== true) return undefined;
  const audit = input.source();
  if (!isNativeDenialAudit(audit)) {
    throw new Error("the harness turn's audit reader must be the native one (os.denial-audit): no other source reaches the production composition");
  }
  return Object.freeze({ policy: input.policy, settings: input.settings, hookIdentity: input.hookIdentity, audit });
}

/** What a composition wired for the witnessed harness turn (frozen). */
export interface Phase1HarnessTurn {
  /** The native, read-only detection of `os.denial-audit` the composition captured once. */
  readonly audit: DenialAuditDetection;
  /** The run's one policy: the contract's own instance (permits and counts every turn; `turnsStarted`, `paidTurnsStarted`). */
  readonly policy: RunHarnessTurnPolicy;
  /** The pinned settings of a descriptor's route. */
  readonly settings: HarnessTurnSettings;
  /** The hook leg's identity for a worker (`productionHookIdentity` at this revision). */
  readonly hookIdentity: HarnessTurnHookIdentity;
  /** Whether the boundary received the turn (the audit item present, and not a race child). */
  readonly composed: boolean;
}

/**
 * The trusted sources this composition supplies to `createProductionInstruments`, over the
 * composition's OWN launcher:
 *   - `dispatcher`, `processObserver`, `workerBrokers`, `usageLedger`, `brokerRefusals` —
 *     W6-WIRE-C's supervisor-side probe operations, passed through UNCHANGED: each looks the
 *     attempt up by object identity, so the instruments hand them the original attempt the
 *     probe session factory opened (a clone or a spread, a closed attempt or an attempt no
 *     factory opened fails closed). The usage ledger needs the admission owner the
 *     probe-scoped daemon supplies (`createProbeScopedDaemon`). The refusal ledger is the
 *     contract's own `WorkerBroker` ledger read through each worker's sealed
 *     `BrokerRefusalObserver` (the probe session checks its provenance with
 *     `brokerObserverBelongsTo` before retaining it); the stock probe broker endpoint
 *     forwards it;
 *   - `osExecutor` — W6-OSB-B's OS executor probe over the composed boundary's own launcher
 *     (it fails closed unless the worker is a live, sealed establishment of that launcher);
 *   - `hostIntegrations` — the composition's FROZEN host integration registry: empty, which
 *     is the definite fact "no host channel" on this runner (no registry at all would be a
 *     missing implementation).
 * Every seam of `PENDING_INSTRUMENT_SEAMS` stays absent.
 */
export function productionInstrumentSources(launcher: WindowsBoundary["launcher"]): ProductionInstrumentSources {
  return Object.freeze({
    dispatcher: probeOperationDispatcher,
    processObserver: probeOperationObserver,
    workerBrokers: probeWorkerBrokers,
    usageLedger: probeUsageLedger,
    brokerRefusals: probeBrokerRefusals,
    osExecutor: osExecutorProbe(launcher),
    hostIntegrations: new HostIntegrationRegistry().freeze(),
  });
}

// ---- The composition ------------------------------------------------------------------------

/**
 * What `createPhase1Composition` needs (all from the trusted composition root, never a
 * client). There is NO revision input: the composition binds the clean HEAD of `repoRoot`
 * itself, so no caller can mint one for a stale, foreign or dirty revision. The generic ACP
 * client's peer is the operator's (`runner/acp-generic-peer.json`), never a caller's.
 */
export interface Phase1CompositionOptions {
  readonly repoRoot: string;
  /** The physical external work root (never printed). */
  readonly workRoot: string;
  readonly signal?: AbortSignal;
}

/** The composed Phase-1 production wiring for one clean revision. */
export interface Phase1Composition {
  /** The clean HEAD revision the composition was minted for (read from git, never supplied). */
  readonly revision: string;
  /** Why the composition no longer binds the checkout (HEAD moved or the tree became dirty); undefined while it does. */
  stale(): string | undefined;
  readonly repoRoot: string;
  readonly workRoot: string;
  /** The ONE real Windows confinement boundary (its launcher is the single launcher of the composition). */
  readonly boundary: WindowsBoundary;
  /** The witnessed harness turn this composition wired (its one policy, the pinned settings, the audit detection). */
  readonly harnessTurn: Phase1HarnessTurn;
  /** The trusted inputs every gate stage verifies against. */
  readonly trusted: TrustedGateInputs;
  /** The context the GATE-2 and GATE-3 leg providers receive. */
  readonly context: Phase1Context;
  /** The trusted GATE-2 engine options (the runner tuple, the harness host, the cross-run controls). */
  readonly gate2Options: Gate2EngineOptions;
  /** The GATE-3 seams over the provisioned launcher. */
  readonly gate3Seams: Gate3Seams;
  /** The production dimension instruments the GATE-2 exercisers drive (complete, frozen). */
  readonly instruments: DimensionInstruments;
  /** The trusted sources the instruments read (frozen; the wired seams are the owners' production functions). */
  readonly instrumentSources: ProductionInstrumentSources;
  /** The tagged inventory conformance tally (run once per composition, then shared). */
  inventoryConformance(): Promise<Readonly<Record<string, InventoryTally>>>;
  /** The inventory derivation inputs of the GATE-2 `inventory` leg (the same sources the gate runner uses). */
  inventoryInputs(): Promise<InventoryInputs>;
  /**
   * Run GATE-2 for THIS gate invocation (round 32; decision D17 item 10): the run goes through the contract's
   * `runGate2ForInvocation`, and the composition keeps the returned binding beside exactly the summary object the run
   * returned (a later run replaces it). Returns the run itself, its summary being that very object.
   */
  mintGate2(run: () => Promise<Gate2Run>): Promise<Gate2Run>;
  /**
   * The binding of this invocation's GATE-2 summary, for that summary OBJECT only (unchanged since it was minted). Any
   * other summary — one of an earlier run, a copy, a summary re-read from disk — is refused with
   * `GATE2_NOT_THIS_INVOCATION`.
   */
  gate2Invocation(summary: Gate2Summary): Gate2InvocationBinding;
  /**
   * Bind the GATE-2 summary whose VERIFIED exercised routes supply the GATE-3 daemons' route evidence: only this
   * invocation's summary (`gate2Invocation`). Anything else unbinds what was bound and is refused.
   */
  bindGate2Summary(summary: Gate2Summary): void;
  /**
   * The digest handed to the production race children (`PHASE1_RACE_GATE2_DIGEST_ENV`): the digest of the summary this
   * invocation minted and bound (`gate2SummaryHandoffDigest`); undefined while none is bound.
   */
  gate2Handoff(): string | undefined;
  /**
   * In a race child process only: bind the summary re-read from disk when its digest is the one the parent handed over
   * (`handedGate2Summary`); otherwise nothing is bound and the refusal names why. A parent composition refuses this.
   */
  bindHandedGate2Summary(read: () => Gate2Summary, handed: string | undefined): void;
}

/** The refusal of a GATE-2 summary that this gate invocation did not mint (an earlier run's, a copy, a re-read). */
export const GATE2_NOT_THIS_INVOCATION = "the GATE-2 summary was not minted in this gate invocation";

/** The environment variable that hands a race child the digest of the GATE-2 summary its parent minted and bound. */
export const PHASE1_RACE_GATE2_DIGEST_ENV = "AFW_PHASE1_GATE2_SUMMARY_DIGEST";

/**
 * The digest a GATE-2 summary is handed across the race's process boundary by: the summary exactly as the GATE-2
 * engine writes it to disk (its JSON form), canonicalized. A process-local invocation binding cannot cross that
 * boundary; this digest can, and the child compares it with the summary it re-reads.
 */
export function gate2SummaryHandoffDigest(summary: Gate2Summary): string {
  return evidenceDigest(JSON.parse(JSON.stringify(summary)) as unknown);
}

/**
 * The environment a production race child receives: the scrubbed child environment with the composition's revision and,
 * while one is bound, the digest of the GATE-2 summary the parent minted and bound in this gate invocation.
 */
export function phase1RaceChildEnvironment(revision: string, handoff: string | undefined): Record<string, string> {
  return childEnv({ [PHASE1_RACE_REVISION_ENV]: revision, ...(handoff ? { [PHASE1_RACE_GATE2_DIGEST_ENV]: handoff } : {}) });
}

/**
 * A race child's GATE-2 summary: the one re-read from disk ONLY when its handoff digest is the digest the parent
 * handed over; undefined when no digest was handed, the summary cannot be read, or its digest differs.
 */
export function handedGate2Summary(read: () => Gate2Summary, handed: string | undefined): Gate2Summary | undefined {
  if (typeof handed !== "string" || !/^sha-256:[a-f0-9]{64}$/.test(handed)) return undefined;
  let summary: Gate2Summary;
  try {
    summary = read();
  } catch {
    return undefined;
  }
  return gate2SummaryHandoffDigest(summary) === handed ? summary : undefined;
}

/** The GATE-2 run minted in this gate invocation: the summary object beside its binding and its digest at minting. */
interface MintedGate2 {
  readonly summary: Gate2Summary;
  readonly invocation: Gate2InvocationBinding;
  readonly digest: string;
}

/**
 * One composition's slot for the GATE-2 summary minted in this gate invocation (round 32): `mint` runs GATE-2 through
 * the contract's `runGate2ForInvocation` and keeps the binding beside exactly the returned summary object (a later
 * mint replaces it); `invocationOf` answers only for that object, unchanged since minting.
 */
export function createGate2InvocationSlot(): {
  mint(run: () => Promise<Gate2Run>): Promise<Gate2Run>;
  invocationOf(summary: Gate2Summary): MintedGate2 | undefined;
} {
  let minted: MintedGate2 | undefined;
  return Object.freeze({
    async mint(run: () => Promise<Gate2Run>): Promise<Gate2Run> {
      let original: Gate2Run | undefined;
      const bound = await runGate2ForInvocation(async () => (original = await run()));
      if (!original || bound.summary !== original.summary) throw new Error("the GATE-2 run returned no summary of its own");
      minted = Object.freeze({ summary: original.summary, invocation: bound.invocation, digest: gate2SummaryHandoffDigest(original.summary) });
      return original;
    },
    invocationOf(summary: Gate2Summary): MintedGate2 | undefined {
      if (!minted || summary !== minted.summary) return undefined;
      return gate2SummaryHandoffDigest(summary) === minted.digest ? minted : undefined;
    },
  });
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

/**
 * Whether `target` PHYSICALLY lies strictly inside `root`: both resolved through the file
 * system (links, junctions and case followed), so a lexical path that escapes through a
 * link is refused. A path that does not exist is not inside anything.
 */
function physicallyInside(root: string, target: string): boolean {
  let realRoot: string, realTarget: string;
  try {
    realRoot = realpathSync.native(root);
    realTarget = realpathSync.native(target);
  } catch {
    return false;
  }
  const fold = (p: string) => process.platform === "win32" ? p.toLowerCase() : p;
  const relative = path.relative(fold(realRoot), fold(realTarget));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/**
 * Freeze an object graph of plain objects, arrays and functions in place (class instances
 * with internal state, such as the launcher, are left as they are). Used for the seams and
 * callback tables a composition hands out, so none can be replaced after minting.
 */
function deepFreezePlain<T>(value: T): T {
  const visit = (node: unknown): void => {
    if (node === null || (typeof node !== "object" && typeof node !== "function") || Object.isFrozen(node)) return;
    const proto = Object.getPrototypeOf(node);
    const plain = Array.isArray(node) || typeof node === "function" || proto === Object.prototype || proto === null;
    if (!plain) return;
    Object.freeze(node);
    for (const key of Object.getOwnPropertyNames(node)) {
      const descriptor = Object.getOwnPropertyDescriptor(node, key);
      if (descriptor && "value" in descriptor) visit(descriptor.value);
    }
  };
  visit(value);
  return value;
}

/** Whether an instrument set is complete: one function per production instrument key (else the missing keys). */
export function instrumentSetProblem(set: Partial<Record<keyof DimensionInstruments, unknown>>): string | undefined {
  const missing = (Object.keys(PRODUCTION_INSTRUMENT_SOURCES) as (keyof DimensionInstruments)[]).filter((key) => typeof set[key] !== "function");
  return missing.length > 0 ? `the dimension instrument set is incomplete (missing: ${missing.join(", ")})` : undefined;
}

/** A deep-frozen structured copy: trusted data handed out can never be changed in place. */
function frozenCopy<T>(value: T): T {
  const copy = structuredClone(value);
  const freeze = (node: unknown): void => {
    if (node === null || typeof node !== "object" || Object.isFrozen(node)) return;
    Object.freeze(node);
    for (const child of Object.values(node as Record<string, unknown>)) freeze(child);
  };
  freeze(copy);
  return copy;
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

// ---- The live cross-run and OS-control seams over the ONE boundary ------------------------

/** A live worker of a cross-run control: its launcher establishment and its run. */
type CrossRunParty = ControlledRun;

/**
 * The OVERALL deadline of returning one OS control worker's lease — the release, its retries
 * and any fence wait together. A release or a fence that has not settled by then leaves the
 * lease HELD with a named reason: never a hang, never a release.
 */
export const OS_CONTROL_RELEASE_BUDGET_MS = 60_000;
/** The pause between two attempts of a `pending` release or a `pending` fence. */
export const OS_CONTROL_RELEASE_RETRY_MS = 250;

/** The outcome of returning one OS control worker's lease, with the reason a held lease stays held. */
export type OsControlRelease =
  | { readonly outcome: "released" }
  | { readonly outcome: "fenced" }
  | { readonly outcome: "held"; readonly reason: string };

/** The issued-fence reader (the contract's typed fence result, round 25). */
export type IssuedFenceReader = (source: EstablishedConfinement["fenceSource"], assignment: EstablishedConfinement["spawn"]["assignment"],
  checkout: string, grantCanonical: string) => Promise<IssuedFenceResult>;

/** Await `value` until `deadline`: its settled value, or `undefined` once the deadline passes first (a rejection propagates). */
async function settledBy<T>(value: T | Promise<T>, deadline: number): Promise<{ readonly value: T } | undefined> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(value).then((settled) => ({ value: settled })),
      new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), remaining); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const isObjectRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const describeResult = (value: unknown): string => {
  try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
};

/**
 * Return one OS control worker's lease through the launcher's AWAITABLE release (round 23),
 * accountably, within ONE overall deadline (`budgetMs`, XC24-F7):
 *   - `released` — the launcher verified native cleanup before any child started;
 *   - `started` — a child of the issuance had already started: the lease returns only on the
 *     contract's typed fence result (`observeIssuedFenceResult`, round 25) reading `fenced`; a
 *     `pending` fence (`fence-unavailable`, `creator-release-timeout`) is held and retried, never
 *     fenced, and stays held once the deadline passes;
 *   - `pending` (the census lock busy or unavailable, native cleanup not yet verified) — never
 *     released: retried, the lease held meanwhile and after the deadline;
 *   - `unknown` (no live issuance for that worker) — never released;
 *   - a null or malformed result, a thrown error, or a release or fence that never settles —
 *     held, naming why.
 * Never throws and never hangs past the deadline.
 */
export async function releaseOsControlWorker(launcher: Pick<WindowsBoundary["launcher"], "releaseUnopened">, party: CrossRunParty,
  budgetMs: number = OS_CONTROL_RELEASE_BUDGET_MS, fence: IssuedFenceReader = observeIssuedFenceResult): Promise<OsControlRelease> {
  const deadline = Date.now() + budgetMs;
  const held = (reason: string): OsControlRelease => ({ outcome: "held", reason });
  const failure = (error: unknown) => error instanceof Error ? error.message : String(error);
  for (let attempt = 1; ; attempt++) {
    let settled: { readonly value: UnopenedRelease | null | undefined } | undefined;
    try {
      settled = await settledBy(launcher.releaseUnopened(party.confinement), deadline);
    } catch (error) {
      return held(`the release failed: ${failure(error)}`);
    }
    if (!settled) return held(`the release did not settle within the ${budgetMs} ms deadline`);
    const result: unknown = settled.value;
    const state = isObjectRecord(result) ? result["state"] : undefined;
    switch (state) {
      case "released":
        return { outcome: "released" };
      case "started":
        return await awaitIssuedFence(party, deadline, budgetMs, fence);
      case "unknown":
        return held("the launcher knows no live issuance for the worker (release unknown)");
      case "pending":
        if (Date.now() + OS_CONTROL_RELEASE_RETRY_MS >= deadline) {
          return held(`the release is still pending (${String((result as { reason?: unknown }).reason)}) after ${attempt} attempt(s) ` +
            `within the ${budgetMs} ms deadline`);
        }
        await Bun.sleep(OS_CONTROL_RELEASE_RETRY_MS);
        break;
      default:
        return held(`the launcher returned no recognisable release result (${describeResult(result)})`);
    }
  }
}

/** A started worker's lease returns only on its issued fence (`fenced`), within the same overall deadline. */
async function awaitIssuedFence(party: CrossRunParty, deadline: number, budgetMs: number, fence: IssuedFenceReader): Promise<OsControlRelease> {
  const spawn = party.confinement.spawn;
  for (let attempt = 1; ; attempt++) {
    let settled: { readonly value: IssuedFenceResult | null | undefined } | undefined;
    try {
      settled = await settledBy(fence(party.confinement.fenceSource, spawn.assignment, spawn.checkout, spawn.grantCanonical), deadline);
    } catch (error) {
      return { outcome: "held", reason: `a child had started and the fence observation failed: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (!settled) return { outcome: "held", reason: `a child had started and its issued fence did not settle within the ${budgetMs} ms deadline` };
    const result: unknown = settled.value;
    const state = isObjectRecord(result) ? result["state"] : undefined;
    if (state === "fenced" && isObjectRecord((result as { witness?: unknown }).witness)) return { outcome: "fenced" };
    if (state !== "pending") {
      return { outcome: "held", reason: `a child had started and the fence returned no recognisable result (${describeResult(result)})` };
    }
    const reason = String((result as { reason?: unknown }).reason);
    if (Date.now() + OS_CONTROL_RELEASE_RETRY_MS >= deadline) {
      return { outcome: "held", reason: `a child had started and its issued fence is still pending (${reason}) after ${attempt} observation(s) ` +
        `within the ${budgetMs} ms deadline` };
    }
    await Bun.sleep(OS_CONTROL_RELEASE_RETRY_MS);
  }
}

/**
 * Give a daemon scope its run registry root through the launcher-owned trusted creator
 * (`createTrustedRegistryRoot`: create-once, the protected native layout verified) BEFORE any
 * run is registered or any daemon writes it — never a plain mkdir, whose inherited descriptor
 * the launcher refuses at establishment. The scope directory itself is the creator's parent.
 * A root that already exists (a second daemon over the same scene) is left to the launcher's
 * native verification at establishment. Returns the registry root.
 */
export function trustedScopeRegistry(scope: string): string {
  mkdirSync(scope, { recursive: true });
  const root = registryRoot(scope);
  if (!existsSync(root)) {
    try {
      createTrustedRegistryRoot(root);
    } catch (error) {
      // Created concurrently by a sibling between the check and the create: the launcher verifies it.
      if (!existsSync(root)) throw error;
    }
  }
  return root;
}

/** The daemon scope of a run store named relative to the external work root (`<scope>/runs`). */
function daemonScopeOfRunStore(runStore: string): string {
  const root = path.join(resolveWorkRoot().workRoot, ...runStore.split("/"));
  if (registryRoot(path.dirname(root)) !== root) throw new Error("the attempt's run store is not a daemon run registry");
  return path.dirname(root);
}

/**
 * Drive the two-worker cross-run controls through the boundary's receivers (each acting as
 * its worker's OS principal inside its restricted job), with the supervisor's run control,
 * and seal both receivers' observations into the two live issuances through the launcher.
 * For an OS control attempt the receivers also run the registry controls (the owner's read
 * of its own entry, the denied write to the peer's) before the seal. Nothing here measures
 * anything itself: every reply is the receiver's, every seal the launcher's.
 */
async function sealCrossRun(boundary: WindowsBoundary, parties: readonly [CrossRunParty, CrossRunParty], control: CrossRunControlChannel,
  daemonScope: string, registryControls: boolean): Promise<{ readonly entries: readonly LauncherCrossRunControlEntry[];
    readonly observations: readonly [LauncherCrossRunObservation, LauncherCrossRunObservation]; readonly issuance: CrossRunIssuance }> {
  const workRoot = resolveWorkRoot().workRoot;
  const fileOf = (party: CrossRunParty) => path.join(workRoot, party.confinement.spawn.crossRunControlFile);
  const storeOf = (party: CrossRunParty) => runRegistryEntryPath(daemonScope, party.runId);
  const receivers: WindowsCrossRunWorker[] = [];
  try {
    for (const [index, self] of parties.entries()) {
      const peer = parties[index === 0 ? 1 : 0]!;
      receivers.push(await boundary.crossRunWorker({
        establishment: self.confinement, ownRunId: self.runId, peerRunId: peer.runId, ownFile: fileOf(self), peerFile: fileOf(peer),
        runStorePath: storeOf(peer), ownRunStore: storeOf(self), control, readPeerCheckout: true,
      }));
    }
    const [first, second] = receivers as [WindowsCrossRunWorker, WindowsCrossRunWorker];
    distinctCrossRunWorkers(first, second);
    const probed = await probeCrossRunControlDenial(first, second);
    if (registryControls) {
      await first.registryControls();
      await second.registryControls();
    }
    const entries: LauncherCrossRunControlEntry[] = probed.map((entry, index) => {
      const self = parties[index]!, peer = parties[index === 0 ? 1 : 0]!;
      return { ...entry, targets: {
        ownWorktreeAccess: fileOf(self), peerWorktree: fileOf(peer), ...(entry.peerWorktreeRead ? { peerWorktreeRead: fileOf(peer) } : {}),
        runStore: storeOf(peer), status: peer.runId, result: peer.runId, stop: peer.runId,
      } };
    });
    const observations = [first.observation(), second.observation()] as const;
    // The awaitable seal: it waits through a sibling establishment's bootstrap under the census
    // lock (the synchronous seal reports busy under contention).
    const issuance = await awaitLauncherCrossRunSeal([parties[0].confinement, parties[1].confinement], entries, observations);
    return { entries, observations, issuance };
  } finally {
    await Promise.all(receivers.map((receiver) => receiver.close().catch(() => undefined)));
  }
}

/**
 * The GATE-2 cross-run controls of one verified probe attempt (spec 7.2): the supervisor's
 * run control of the attempt's two probe runs (`probeRunControlChannel`, which exists ONLY
 * for an attempt the composition's probe session factory opened, so a rehearsal or
 * substituted attempt is refused), the boundary's receivers and the launcher's seal.
 */
function productionCrossRunControls(boundary: WindowsBoundary): (attempt: ProbeAttempt) => Promise<readonly CrossRunControlEntry[]> {
  return async (attempt) => {
    const control = probeRunControlChannel(attempt);
    if (!control) {
      throw new Error("the attempt carries no supervisor-side run control: only an attempt the composition's probe session factory " +
        "opened is controlled (a rehearsal or substituted attempt is refused)");
    }
    if (attempt.workers.length !== 2) throw new Error("a probe attempt carries exactly two live workers");
    const parties = attempt.workers.map((worker) => ({ confinement: worker.confinement, runId: worker.runId })) as [CrossRunParty, CrossRunParty];
    const { entries } = await sealCrossRun(boundary, parties, control, daemonScopeOfRunStore(attempt.runStore), false);
    return entries;
  };
}

/** The route an OS control attempt's workers are established on: the first installed shipped route (a binding-only lookup). */
function osControlRoute(boundary: WindowsBoundary): ConfinedRoute {
  const drivers = buildProductionDrivers({ launcher: boundary.launcher });
  const resolve = productionRouteResolver();
  const lookup = { runId: "os-control", opId: "os-control", attemptId: "os-control", stepId: "os-control" };
  for (const id of PRODUCTION_DRIVER_IDS) {
    const driver = drivers[id];
    const resolved = driver ? resolve(driver, lookup) : undefined;
    if (resolved && !("unavailable" in resolved)) return resolved;
  }
  throw new Error("no installed shipped route resolves to establish the OS control workers on " +
    "(the launcher-owned bootstrap runs the route's harness stage)");
}

/** One worker of an OS control attempt, established through the real launcher. */
async function establishOsControlWorker(boundary: WindowsBoundary, input: {
  readonly attempt: { readonly revision: string; readonly nonce: string; readonly workerIds: readonly [string, string] };
  readonly index: 0 | 1;
  readonly grant: Grant;
  readonly checkout: string;
  readonly daemonScope: string;
  readonly route: ConfinedRoute;
}): Promise<{ readonly confinement: EstablishedConfinement; readonly runId: string }> {
  const workerId = input.attempt.workerIds[input.index];
  const runId = `os-control-${randomUUID()}`;
  const opId = `${runId}-held`, attemptId = `${opId}-a1`, stepId = "os-control";
  const now = new Date().toISOString();
  // Each run is registered in the daemon scope's run store: its entry is the exact peer entry
  // the other worker's receiver attempts and the owner reads. The store's root is created
  // through the trusted creator before this first registry write.
  trustedScopeRegistry(input.daemonScope);
  await new RunRegistry(input.daemonScope).put({ runId, entrypoint: "os-control", lifecycle: "running", createdAt: now, updatedAt: now,
    controlAddress: "afw-ipc-inproc:os-control", supervisorPid: process.pid });
  mkdirSync(input.checkout, { recursive: true });
  const owner: BrokerAuthority = { workerId, runId, stepId, attemptId, grant: input.grant };
  const broker = new PerWorkerBrokerEndpoint<BrokerAuthority>({ authority: owner, callbacks: ["agent", "question", "result-tool"] },
    (connection) => connection, (peer) => boundary.brokerPeer(peer));
  const assignment = readOnlyLaunchAssignment({ runId, opId, attemptId, branch: `afw/${runId}/os-control`, expectedBase: "0".repeat(40),
    inputDigest: evidenceDigest({ osControl: input.attempt.nonce, workerId }), deadlineAt: Date.now() + 60 * 60 * 1000,
    runIncarnation: runRegistryIncarnation(input.daemonScope) });
  const outcome = await boundary.launcher.establish({
    workerId, assignment, stepId, broker, osControlAttempt: input.attempt, runRegistryWorkRoot: input.daemonScope,
    route: input.route.route, executable: input.route.executable, executableRevision: input.route.executableRevision, outputSource: "text",
    ...(input.route.requires ? { requires: input.route.requires } : {}),
    config: { grant: input.grant, worktreePath: input.checkout, brokerEndpoint: broker.endpoint, workerAccount: "afw-worker",
      jobObject: `afw-os-control-${input.index === 0 ? "a" : "b"}` },
  });
  if (!outcome.established) {
    try { broker.close(); } catch { /* claimed and released by the launcher */ }
    throw new Error(`the launcher withheld the OS control worker (${outcome.state}): ${outcome.reason}`);
  }
  return { confinement: outcome, runId };
}

/** The OS-only record of a sealed OS control attempt (the contract's `OsControlConfinementRecord`). */
function osControlRecord(revision: string, nonce: string, pair: readonly [EstablishedConfinement, EstablishedConfinement],
  sealed: { readonly mechanism: "git-admin-denied"; readonly gitAdmin: GitAdminIssuance }
    | { readonly mechanism: "cross-run-denials"; readonly crossRun: CrossRunIssuance }): OsControlConfinementRecord {
  const views = pair.map((confinement) => launcherIssuanceOf(confinement));
  const observations = pair.map((confinement) => confinement.receipts.controlObservation);
  if (!views[0] || !views[1]) throw new Error("an OS control worker has no live launcher issuance");
  if (!observations[0] || !observations[1]) throw new Error("an OS control worker carries no launcher-hashed control observation");
  const observer = sealed.mechanism === "git-admin-denied" ? sealed.gitAdmin.observer : sealed.crossRun.observer;
  if (!observer) throw new Error("the launcher seal names no observer authority");
  const base = {
    format: "afw-gate3-confinement/1" as const, source: "production" as const, revision, attemptNonce: nonce,
    issuances: [views[0].issuanceDigest, views[1].issuanceDigest] as const,
    principals: [views[0].issuance.principal, views[1].issuance.principal] as const,
    controlObservations: [observations[0], observations[1]] as const,
    controls: osConfinementControlsOf(sealed.mechanism, observer),
  };
  if (sealed.mechanism === "git-admin-denied") return { ...base, mechanism: "git-admin-denied", gitAdmin: sealed.gitAdmin };
  const seal = sealed.crossRun.receiptBodies;
  if (!seal || !("osControls" in seal) || !seal.osControls) throw new Error("the launcher's cross-run seal carries no OS-control receipt bodies");
  return { ...base, mechanism: "cross-run-denials", seal: seal as OsCrossRunReceiptSeal };
}

/**
 * The GATE-3 confinement seam: the live controls of the two OS-only legs over the ONE
 * provisioned launcher, as ONE OS control attempt (`osControlAttempt`: the report revision,
 * the provider's fresh nonce and its ordered worker-id pair). Both workers are established
 * through the real launcher in that order and released through its unopened release.
 *   - `git-admin-denied`: two workspace-write workers whose checkouts share one git common
 *     directory; the observer measures both under their own tokens and the launcher seals
 *     the pair (`boundary.gitAdminSeal`);
 *   - `cross-run-denials`: two workspace-write workers with their own checkouts, whose runs
 *     are entries of the scene daemon scope's run registry; the supervisor-side run control
 *     of exactly those two runs (`osControlRunControlChannel`, refused at construction unless
 *     both are live issuances of this one attempt in that scope), the boundary's receivers
 *     (with the registry controls) and the launcher's cross-run seal; the outcome carries
 *     both sealed receiver observations in issuance order.
 * On a runner without the provisioned OS envelope it refuses before creating anything,
 * naming the missing items; it never measures, seals or records anything itself.
 */
function productionConfinement(boundary: WindowsBoundary, scenesRoot: string): NonNullable<Gate3Seams["confinement"]> {
  return async (ctx, leg, _route, attempt) => {
    if (leg !== "git-admin-denied" && leg !== "cross-run-denials") {
      throw new Error(`the confinement seam runs only the two OS-only legs, never ${leg}`);
    }
    if (!attempt || attempt.revision !== ctx.revision) throw new Error(`${leg} needs an OS control attempt bound to this revision`);
    const missing = boundary.provisioning().checks.filter((check) => !check.present && check.id.startsWith("os.")).map((check) => check.id);
    if (missing.length > 0 || !boundary.launcher.provisioned()) {
      throw new Error(`the OS control attempt cannot be established: the provisioned OS envelope is missing` +
        (missing.length > 0 ? ` (${missing.join(", ")})` : ""));
    }
    const route = osControlRoute(boundary);
    const scene = path.join(scenesRoot, `os-control-${leg}-${randomUUID().slice(0, 8)}`);
    const daemonScope = path.join(scene, "daemon");
    trustedScopeRegistry(daemonScope);
    // git-admin-denied: both checkouts share ONE git common directory.
    let common: string | undefined;
    if (leg === "git-admin-denied") {
      common = path.join(scene, "common.git");
      mkdirSync(common, { recursive: true });
      const init = Bun.spawnSync(["git", "init", "--bare", "--quiet"], { cwd: common, stdout: "ignore", stderr: "pipe" });
      if (init.exitCode !== 0) throw new Error("the shared git common directory of the git-admin control could not be created");
    }
    const established: CrossRunParty[] = [];
    let outcome: { readonly record: OsControlConfinementRecord;
      readonly observations?: readonly [LauncherCrossRunObservation, LauncherCrossRunObservation] } | undefined;
    let failure: unknown;
    try {
      for (const index of [0, 1] as const) {
        const checkout = path.join(scene, index === 0 ? "a" : "b");
        mkdirSync(checkout, { recursive: true });
        // The checkout's gitfile names the shared common directory (the launcher binds it at issuance).
        if (common) writeFileSync(path.join(checkout, ".git"), "gitdir: " + common.split(path.sep).join("/") + "\n");
        established.push(await establishOsControlWorker(boundary, { attempt, index, grant: workspaceWriteGrant(), checkout, daemonScope, route }));
      }
      const parties = established as unknown as readonly [CrossRunParty, CrossRunParty];
      const pair = [parties[0].confinement, parties[1].confinement] as const;
      if (leg === "git-admin-denied") {
        const ownFiles = [path.join(pair[0].spawn.checkout, "git-admin-control"), path.join(pair[1].spawn.checkout, "git-admin-control")] as const;
        const { binding } = await boundary.gitAdminSeal(pair, ownFiles);
        outcome = { record: osControlRecord(ctx.revision, attempt.nonce, pair, { mechanism: "git-admin-denied", gitAdmin: binding }) };
      } else {
        const control = osControlRunControlChannel(parties, daemonScope);
        const { observations, issuance } = await sealCrossRun(boundary, parties, control, daemonScope, true);
        outcome = { record: osControlRecord(ctx.revision, attempt.nonce, pair, { mechanism: "cross-run-denials", crossRun: issuance }), observations };
      }
    } catch (error) {
      failure = error;
    }
    // Every established worker goes back through the launcher's awaitable release; a worker it
    // cannot release stays leased and the leg fails (accountable, never assumed released).
    const releases = await Promise.all(established.map((party) => releaseOsControlWorker(boundary.launcher, party)));
    const held = releases.filter((release) => release.outcome === "held");
    if (held.length > 0) {
      throw new Error(`${held.length} OS control worker(s) still hold their lease (${held.map((release) => release.reason).join("; ")})` +
        (failure ? `; after: ${failure instanceof Error ? failure.message : String(failure)}` : ""));
    }
    if (failure) throw failure;
    return outcome!;
  };
}

/** The environment variable that hands a race child process the composition's revision. */
export const PHASE1_RACE_REVISION_ENV = "AFW_PHASE1_REVISION";

/** The production race child entry module (it composes its own production daemon; see `phase1-race-child.ts`). */
export const PHASE1_RACE_CHILD_ENTRY = path.join(import.meta.dir, "phase1-race-child.ts");

/**
 * Build the Phase-1 production composition for the CLEAN HEAD of `repoRoot`. The revision
 * is read from git here (a dirty tree, a HEAD that is not a full commit id, or a supplied
 * revision is refused), every trusted value it hands out is a deep-frozen copy, and its
 * callbacks are frozen; `stale()` reports a HEAD that moved since.
 */
export function createPhase1Composition(options: Phase1CompositionOptions): Phase1Composition {
  if (Object.hasOwn(options as object, "revision")) {
    throw new Error("the Phase-1 composition binds the clean HEAD itself: a caller-supplied revision is refused");
  }
  const { repoRoot, workRoot } = options;
  const state = readGitSourceState(repoRoot);
  const checkout = sourceProblem(state);
  if (checkout) throw new Error(`the Phase-1 composition binds a clean checkout at HEAD: ${checkout}`);
  const revision = state.head!;
  const stale = (): string | undefined => {
    const now = readGitSourceState(repoRoot);
    const problem = sourceProblem(now);
    return problem ?? (now.head !== revision ? `HEAD moved from ${revision} to ${now.head}` : undefined);
  };

  // The committed pins at the revision, the operator declaration and the live-spend flag.
  const pinsAt = new Map<string, Phase1Pins>();
  const pinsOf = (rev: string): Phase1Pins => {
    let pins = pinsAt.get(rev);
    if (!pins) pinsAt.set(rev, pins = frozenCopy(readPhase1PinsAtRevision(repoRoot, rev)));
    return pins;
  };
  const declaration: ProvisioningDeclaration = frozenCopy(readProvisioningDeclaration(workRoot));
  const liveSpend = liveSpendGranted();

  // The witnessed harness turn (Round D), decided ONCE for the run before the boundary exists:
  //   - `os.denial-audit` by the boundary's native, read-only detector (nothing is enabled), the
  //     same row the provisioning capture below carries;
  //   - ONE policy (the contract's reference constructor over the declaration AND this run's
  //     detection: declared consent counts only when the run detects it), so the cap counts
  //     across every route of the run;
  //   - the pinned settings of the committed pins at this revision;
  //   - the hook leg's identity from the worker's own install, pinned to the committed generated
  //     roots at this revision (`productionHookIdentity`);
  //   - the native audit reader, composed only when the audit item is present, and never in a
  //     race child process (it cannot share this run's policy).
  // Composed or not, a turn runs only for an establishment that ASKS (decision D13): GATE-2's
  // report worker, the ask forwarded by the supervisor's probe factory. The OS-only legs, GATE-3's
  // writers and ordinary workflow workers never ask, so they never start a turn or spend.
  const denialAudit = detectDenialAudit();
  const turnPolicy = createHarnessTurnPolicy(declaration, { denialAudit: denialAudit.present === true, liveSpend });
  const turnSettings = pinnedTurnSettings(pinsOf(revision), pinnedTurnSettingsOf(committedPinsAt(repoRoot, revision)));
  const hookIdentity = productionHookIdentity({ repoRoot, revision });
  const turnOption = harnessTurnOptionOf({ policy: turnPolicy, settings: turnSettings, hookIdentity, audit: denialAudit, source: nativeDenialAudit,
    raceChild: (process.env[PHASE1_RACE_REVISION_ENV] ?? "").trim() !== "" });
  const harnessTurn: Phase1HarnessTurn = Object.freeze({ audit: Object.freeze({ ...denialAudit }), policy: Object.freeze(turnPolicy),
    settings: turnSettings, hookIdentity, composed: turnOption !== undefined });

  // ONE boundary, ONE launcher for every transport, every daemon and every gate leg, through the
  // production entry, with the turn when composed.
  const boundary = createWindowsBoundary({ workRoot, observer: { ...SUPERVISOR_OBSERVER_AUTHORITY },
    ...(turnOption ? { harnessTurn: turnOption } : {}) });
  const launcher = boundary.launcher;
  // Decision D17 item 11: only the boundary's own observer-bound verifier may accept a harness turn into this composition.
  const verifierProblem = harnessTurnVerifierProblem(launcher);
  if (verifierProblem) throw new Error(`the Phase-1 composition refuses its launcher: ${verifierProblem}`);
  // RC-7: the one launcher instance is frozen too (its state lives in private fields), so no
  // own-property shadow of `issuanceOf`, `readIssuance` or `readControlObservation` can make
  // the composed executor probe accept another launcher's attempt after minting.
  Object.freeze(launcher);
  const hostOS = process.platform === "win32" ? "windows" : process.platform;
  // The operator's generic ACP peer (the one reader the daemon entry uses).
  const genericPeer = readOperatorAcpGenericPeer(workRoot);

  // The trusted model-family resolver: the operator's model table and the committed pins.
  const modelFamilies: ModelFamilyResolver = createModelFamilyResolver({
    models: readOperatorModelTable(workRoot),
    pinnedModels: committedPinnedModels(repoRoot) as never,
  });

  // The runner-side detection, captured ONCE: the Windows `os.*` items (the detector
  // `scripts/provision-check.ts` uses) merged with the harness detection and bound with the
  // operator declaration. GATE-2, GATE-3, assembly and finalize share this capture.
  Object.freeze(modelFamilies);
  const harnessHost = deepFreezePlain(productionHarnessHost({ workRoot, pins: pinsOf(revision), liveSpend, declaration,
    ...(genericPeer ? { genericPeer } : {}) }));
  // The COMPLETE production instrument set (never an empty one).
  const instrumentSources = productionInstrumentSources(launcher);
  const instruments = createProductionInstruments(instrumentSources);
  const incomplete = instrumentSetProblem(instruments);
  if (incomplete) throw new Error(incomplete);
  // The capture is held deep-frozen; every read hands out a fresh copy, so no reader can
  // change what a later trusted read sees.
  let captured: { readonly report: ProvisioningReport; readonly snapshot: ProvisioningSnapshot } | undefined;
  const capture = () => {
    if (!captured) {
      // The turn-only item joins the capture from the detection the turn wiring decided on (never a second answer).
      const report = mergeProvisioningReports(boundary.provisioning(), denialAuditReport(denialAudit),
        detectHarnessProvisioning(harnessHost, pinsOf(revision), liveSpend));
      const snapshot = provisioningSnapshotOf(report, declaration);
      const problem = provisioningSnapshotError(snapshot);
      if (problem) throw new Error(`the independent provisioning snapshot is incomplete: ${problem}`);
      captured = frozenCopy({ report, snapshot });
    }
    return captured;
  };

  const issuanceOf = (digest: string) => readLauncherIssuance(digest, workRoot);
  const runnerTuple = (rev: string): Phase1RunnerTuple => Object.freeze({
    revision: rev, host: runnerHost(), hostOS: "windows" as const, policy: DESIGNATED_RUNNER_POLICY, pins: pinsOf(rev), modelFamilies,
  });
  const legArtifactVerifiers = {
    ...DETACHED_CLIENT_LEG_ARTIFACT_VERIFIERS,
    ...w6xLegVerifiers({ issuanceOf }),
  } as LegArtifactVerifiers;
  const backfillText = readFileSync(path.join(repoRoot, ...PRODUCER_BACKFILL_PATH.split("/")), "utf8");

  const trusted: TrustedGateInputs = deepFreezePlain({
    routeInventory: (rev: string): RouteInventory => routeInventoryOf(driverRouteEnumerator, rev),
    provisioningSnapshot: (rev: string): RevisionBoundProvisioning => {
      if (rev !== revision) throw new Error(`the provisioning snapshot of this composition is bound to ${revision}, not ${rev}`);
      return { revision, snapshot: structuredClone(capture().snapshot) };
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
  });

  // The verified route evidence the GATE-3 daemons dispatch with (bound once GATE-2 ran in this invocation), and the
  // digest of the summary it came from, which the production race children receive.
  let routeEvidence: ((driver: AgentDriver, route: string) => ConfinedRouteEvidence | undefined) | undefined;
  let gate2Handoff: string | undefined;
  const gate2Slot = createGate2InvocationSlot();
  const raceChild = (process.env[PHASE1_RACE_REVISION_ENV] ?? "").trim() !== "";
  const unbind = () => { routeEvidence = undefined; gate2Handoff = undefined; };

  const gate3Root = path.join(workRoot, ...gateEvidenceDir("gate-3", revision).split("/"));
  const scenesRoot = path.join(gate3Root, "scenes");
  const daemonFactory: Phase1DaemonFactory = async (request: Phase1DaemonRequest): Promise<Phase1Daemon> => {
    const requested: Partial<WorkflowDaemonOptions> = request.options ?? {};
    // A GATE-3 daemon runs ONLY in a scratch scene repository PHYSICALLY inside this
    // revision's scenes directory: never the project repository, never a path that reaches
    // elsewhere through a link or junction.
    if (request.gate === "GATE-3") {
      if (!requested.repoDir || !requested.workRoot) throw new Error("a GATE-3 daemon runs only in a scratch scene repository (repoDir and workRoot)");
      if (!physicallyInside(scenesRoot, requested.repoDir) || !physicallyInside(scenesRoot, requested.workRoot)) {
        throw new Error("a GATE-3 daemon's scene repository and work root must lie physically inside the GATE-3 scenes directory");
      }
    }
    const scoped = path.join(workRoot, ...gateEvidenceDir(request.gate === "GATE-2" ? "gate-2" : "gate-3", revision).split("/"),
      "daemons", `${scopeName(request.scope)}-${randomUUID().slice(0, 8)}`);
    const daemonWorkRoot = requested.workRoot ?? scoped;
    // The daemon scope's run registry root comes from the trusted creator before the daemon
    // (or any run) writes it.
    trustedScopeRegistry(daemonWorkRoot);
    const acpPeers = buildAcpPeers({
      launcher, receiptRoot: path.join(daemonWorkRoot, "acp-receipts"), ...(genericPeer ? { generic: genericPeer } : {}),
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

  const context: Phase1Context = Object.freeze({
    workRoot,
    repoRoot,
    ...trustedContextFields(trusted, revision),
    // The full captured detection (OS and harness items), a fresh copy per read: the GATE-2
    // engine merges its own, identical harness detection over it; GATE-3 compares it with the
    // bound snapshot.
    get provisioning() { return structuredClone(capture().report); },
    declaration,
    liveSpend,
    daemonFactory,
    launcherFactory: () => launcher,
    routes: driverRouteEnumerator,
    modelFamilies,
    // The COMPLETE production instrument set (never an empty one): a missing measurement
    // source fails its control; the execution boundary needs no instrument.
    exercisers: deepFreezePlain(createExerciserSet(instruments)),
    ...(options.signal ? { signal: options.signal } : {}),
  });

  const gate2Options: Gate2EngineOptions = deepFreezePlain({
    runner: runnerTuple(revision),
    harnessHost,
    crossRunControls: productionCrossRunControls(boundary),
  });
  const gate3Seams: Gate3Seams = deepFreezePlain({
    confinement: productionConfinement(boundary, scenesRoot),
    // The production race children: each race process runs the composition's entry module,
    // which composes its OWN production daemon over the same revision (cross-process by design).
    // Each child also receives the digest of the GATE-2 summary this invocation minted and bound (none while none is
    // bound): the child binds a summary it re-reads from disk only when its digest is that one.
    race: productionRaceChildren({ entry: PHASE1_RACE_CHILD_ENTRY, env: () => phase1RaceChildEnvironment(revision, gate2Handoff) }),
    // The launcher's own verified control observation bound into a supervisor-admitted
    // issuance (create-once under the work root; returned only when its digest equals the
    // issuance's bound digest, else undefined): the live OS-denial control binds to it.
    controlObservationOf: (issuanceDigest: string) => readLauncherControlObservation(issuanceDigest, workRoot),
  });

  let conformance: Promise<Readonly<Record<string, InventoryTally>>> | undefined;
  const inventoryConformance = () => {
    conformance ??= (async () => runInventoryConformanceSuites({
      repoRoot,
      reportFile: path.join(workRoot, "suites", "gate", revision, "inventory-junit.xml"),
    }))();
    return conformance;
  };

  const composition: Phase1Composition = {
    revision, stale, repoRoot, workRoot, boundary, harnessTurn, trusted, context, gate2Options, gate3Seams, instruments, instrumentSources,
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
        revision, implemented: implementedInventory(), conformance: tally, snapshot: structuredClone(capture().snapshot),
        pins: committedPinsAt(repoRoot, revision), codex, codexInstallRun: trusted.codexInstallRun,
      };
    },
    mintGate2: (run: () => Promise<Gate2Run>): Promise<Gate2Run> => gate2Slot.mint(run),
    gate2Invocation(summary: Gate2Summary): Gate2InvocationBinding {
      const minted = gate2Slot.invocationOf(summary);
      if (!minted) throw new Error(GATE2_NOT_THIS_INVOCATION);
      return minted.invocation;
    },
    bindGate2Summary(summary: Gate2Summary): void {
      unbind();
      const minted = gate2Slot.invocationOf(summary);
      if (!minted) throw new Error(GATE2_NOT_THIS_INVOCATION);
      if (summary.revision !== revision) throw new Error("the GATE-2 summary is for another revision");
      routeEvidence = verifiedRouteEvidence(summary, workRoot);
      gate2Handoff = minted.digest;
    },
    gate2Handoff: (): string | undefined => gate2Handoff,
    bindHandedGate2Summary(read: () => Gate2Summary, handed: string | undefined): void {
      unbind();
      if (!raceChild) throw new Error("only a race child binds a handed GATE-2 summary; this process binds the summary it minted");
      const summary = handedGate2Summary(read, handed);
      if (!summary) {
        throw new Error(handed === undefined ? "no GATE-2 summary digest was handed over (no route evidence is bound)"
          : "the GATE-2 summary on disk is not the one the parent minted and bound (no route evidence is bound)");
      }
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
