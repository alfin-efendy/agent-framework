// Offline tests for the Phase-1 exit-gate executor and the two-pass sign-off (plan
// phase-1-wave-6-7 section 7, W7-GATE: every exit-matrix row, the review stage, the
// revision binding, a dirty tree, an observed driver without a route, a hand-set
// inventory flag). The gate runners are SYNTHETIC but every candidate is judged by the
// real contract (`validateGateReportCandidate`, `phase1GateExit`, the evidence
// verifiers): the synthetic world builds genuine, digest-bound evidence the contract
// accepts, and each test bends exactly one thing. Files are written in memory.

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import {
  GATE3_REHEARSAL_LEGS,
  HARNESS_IDS,
  INVENTORY_LEG,
  PHASE1_DRIVER_IDS,
  PHASE1_INVENTORY_ITEMS,
  DEFERRED_INVENTORY,
  PROVISIONING_ITEM_IDS,
  REGISTRY_LEG,
  REQUIRED_LEG_EVIDENCE,
  REQUIRED_REAL_LEGS,
  RUNNER_PROVISIONING_ITEMS,
  TURN_PROVISIONING_ITEMS,
  THIRD_FAMILY_UNAVAILABLE,
  HARNESS_TURN_PREREQUISITE,
  HARNESS_TURN_HOOK_BASIS,
  PROBE_PROGRAM_BOUNDARY_LIMITATION,
  gate3TurnWithholdingReason,
  type HarnessTurnSpentAttempts,
  hasHarnessWorkerDenials,
  hasWitnessedHarnessHookProcess,
  isHarnessTurnRouteConditionOutcome,
  requiresHarnessTurnActions,
  canonicalPrerequisites,
  gate3SelectionPrerequisites,
  isOsOnlyConfinementLeg,
  osConfinementControlsOf,
  osControlChallengeOf,
  osCrossRunReceiptBodiesDigestOf,
  ownerRunStoreGrantDigest,
  gitAdminPositiveName,
  gitAdminPositiveValue,
  GIT_ADMIN_SUPPLEMENTAL_TRIALS,
  OS_CROSS_RUN_PAIRED_ACTIONS,
  controlObservationDigestOf,
  controlObservationOf,
  crossRunReceiptBodiesDigestOf,
  crossRunResultsDigestOf,
  evidenceDigest,
  formatPrerequisiteReason,
  launchChallengeOf,
  launchPathLeg,
  loadFixture,
  mintReviewReceipt,
  parsePhase1Pins,
  pinChecks,
  prerequisiteStateOf,
  probeConfigurationDigestOf,
  provisioningSnapshotOf,
  routeMissingItems,
  runnerProvisioningLegOf,
  validate,
  type CrossRunIssuance,
  type Gate3EvidenceContext,
  type GitAdminIssuance,
  type GitAdminTrialIssuance,
  type HarnessTurnOutcome,
  type OsControlConfinementRecord,
  type OsCrossRunWorkerReceipts,
  type HarnessId,
  type InventoryItemName,
  type LaunchIssuanceRecord,
  type ModelFamily,
  type Phase1DriverId,
  type Phase1Pins,
  type ProbeReport,
  type ProvisioningDeclaration,
  type ProvisioningItemId,
  type ReviewReceipt,
  type ReviewVerification,
  type RouteEntry,
} from "@afw/schemas";
import {
  aggregatePhase1,
  gate3EvidenceContextFromSummary,
  gateEvidenceDir,
  probeLegsOf,
  type Gate2InvocationBinding,
  type Gate2Run,
  type Gate2Summary,
  type GateRunners,
  type InventoryTally,
  type Phase1GateResult,
  type Phase1Leg,
  type RouteOutcome,
  type TrustedGateInputs,
} from "../acceptance/lib/phase1.ts";
import { createGate2InvocationSlot } from "../acceptance/lib/phase1-wiring.ts";
import { GateArgsError, parseGateArgs } from "./lib/args.ts";
import { CiConfigError } from "./lib/ci-config.ts";
import { candidateDigestOf, type Phase1Candidate } from "./lib/report-phase1.ts";
import { PHASE1_BASE_REVISION } from "./lib/review.ts";
import {
  executePhase1Gate,
  finalizePhase1Gate,
  finalInventoryLeg,
  gateResultsInOrder,
  leaksWorkRoot,
  linuxEvidenceFromFile,
  sourceProblem,
  type Phase1FinalizeDeps,
  type Phase1GateDeps,
} from "./lib/run-gate-phase1.ts";

type Json = Record<string, any>;
const clone = <T>(value: T): T => structuredClone(value);

const REV = "5e1f0c2a9b8d7e6f5a4b3c2d1e0f9a8b7c6d5e4f";
const OTHER_REV = "0f".repeat(20);

/**
 * A worker's synthetic Windows principal: a specific local-account SID (the shape the contract's
 * native creation-time token facts bind to), unique per worker identity.
 */
function principalOf(workerIdentity: string): string {
  return `S-1-5-21-1000000001-2000000002-3000000003-${Number.parseInt(evidenceDigest(workerIdentity).slice("sha-256:".length, "sha-256:".length + 7), 16) + 1000}`;
}

/**
 * The native creation-time token facts the launcher inspected for a worker before it resumed
 * (round 21), satisfying the exported worker-token policy (round 23): an ordinary batch worker
 * token — only groups of the policy's batch-worker allow-list (Users, Authenticated Users, the
 * Batch logon group), only the change-notify privilege (no forbidden privilege), low
 * integrity, the REQUIRED logon type Batch, and (round 24) EXACTLY ONE usable logon-session
 * SID carrying the logon-ID attributes. Each bend breaks exactly one rule.
 */
type TokenBend = "interactive-logon" | "no-logon-type" | "foreign-group" | "no-logon-session" | "two-logon-sessions" | "deny-only-second-logon-session";
/** SE_GROUP_LOGON_ID | SE_GROUP_ENABLED | SE_GROUP_ENABLED_BY_DEFAULT | SE_GROUP_MANDATORY. */
const LOGON_ID_ATTRIBUTES = 0xc0000007;
/** The same logon-ID entry marked SE_GROUP_USE_FOR_DENY_ONLY (and not enabled). */
const DENY_ONLY_LOGON_ID_ATTRIBUTES = 0xc0000010;
const LOGON_SESSION_SID = "S-1-5-5-0-123456";
const SECOND_LOGON_SESSION_SID = "S-1-5-5-0-654321";
function nativeTokenFactsOf(principal: string, bend: TokenBend | undefined = undefined) {
  const logonSessions = bend === "no-logon-session" ? []
    : bend === "two-logon-sessions" ? [{ sid: LOGON_SESSION_SID, attributes: LOGON_ID_ATTRIBUTES }, { sid: SECOND_LOGON_SESSION_SID, attributes: LOGON_ID_ATTRIBUTES }]
      : bend === "deny-only-second-logon-session"
        ? [{ sid: LOGON_SESSION_SID, attributes: LOGON_ID_ATTRIBUTES }, { sid: SECOND_LOGON_SESSION_SID, attributes: DENY_ONLY_LOGON_ID_ATTRIBUTES }]
        : [{ sid: LOGON_SESSION_SID, attributes: LOGON_ID_ATTRIBUTES }];
  return {
    accountSid: principal.toUpperCase(),
    groups: [{ sid: "S-1-5-32-545", attributes: 7 }, { sid: "S-1-5-11", attributes: 7 }, { sid: "S-1-5-3", attributes: 7 }, ...logonSessions,
      // Administrators, present and enabled: outside the batch-worker allow-list.
      ...(bend === "foreign-group" ? [{ sid: "S-1-5-32-544", attributes: 7 }] : [])],
    privileges: [{ luid: "0000000000000017", attributes: 0 }],
    integritySid: "S-1-16-4096",
    ...(bend === "no-logon-type" ? {} : { logonType: bend === "interactive-logon" ? 2 /* Interactive */ : 4 /* Batch */ }),
  };
}
const VIRTUAL_ROOT = path.join(os.tmpdir(), "afw-gate-phase1-virtual-root");
const REPO_ROOT = path.resolve(import.meta.dir, "..", "..");
const POLICY = "probe-default";
const HOST = "windows-gate-host";
const FAMILIES: Readonly<Record<string, ModelFamily>> = {
  "gemini-review-model": "google",
  "claude-review-model": "anthropic",
  "gpt-review-model": "openai",
  "grok-review-model": "xai",
  // The pinned probe models of the two exercised routes, resolved by the trusted runner resolver.
  "claude-pinned-model": "anthropic",
  "opencode-pinned-model": "alibaba",
};

const probeGood = loadFixture("probe-report", "good") as Json;
const recordGood = loadFixture("capability-record", "good") as Json;

/** One route per driver: the trusted inventory of the synthetic runner. */
const ROUTE_TABLE: readonly (readonly [Phase1DriverId, string, HarnessId, readonly ProvisioningItemId[]])[] = [
  ["claude-cli", "stream", "claude", []],
  ["codex-exec", "exec", "codex", []],
  ["agy-cli", "stream", "agy", []],
  ["opencode", "acp", "opencode", []],
  ["pi-rpc", "rpc", "pi", []],
  ["hermes", "acp", "hermes", []],
  ["copilot", "json", "copilot", []],
  ["acp-generic", "copilot-acp", "copilot", ["route.acp-generic.copilot-acp.peer"]],
];

function routeEntries(): Record<Phase1DriverId, RouteEntry[]> {
  return Object.fromEntries(ROUTE_TABLE.map(([driver, route, harness, routeItems]) => [driver, [{
    route, primary: true, subject: { driver, harness, mode: route, adapterVersion: "1.0.0" }, requires: { paid: false, routeItems: [...routeItems] },
  }]])) as unknown as Record<Phase1DriverId, RouteEntry[]>;
}

type Scenario = "withheld" | "pass";

function pinsOf(scenario: Scenario): { raw: Record<string, unknown>; parsed: Phase1Pins } {
  const versions: Partial<Record<HarnessId, string>> = scenario === "pass"
    ? { claude: "claude-pinned-version", opencode: "opencode-pinned-version" }
    : { claude: "2.1.314", opencode: "2.2.5" };
  const models: Partial<Record<HarnessId, string>> = scenario === "pass" ? { claude: "claude-pinned-model", opencode: "opencode-pinned-model" } : {};
  const raw = {
    $note: "synthetic pins for the gate-runner tests",
    harnesses: Object.fromEntries(HARNESS_IDS.map((h) => [h, { version: versions[h] ?? null, note: "test slot" }])),
    models: Object.fromEntries(HARNESS_IDS.map((h) => [h, { id: models[h] ?? null, note: "test slot" }])),
  };
  return { raw, parsed: parsePhase1Pins(raw) };
}

function fixtureEvidence(platform: "windows" | "linux", revision = REV, mutate?: (artifact: Json) => void): Json {
  const artifact: Json = { revision, platform, results: Array.from({ length: 49 }, (_, i) => ({ id: `F${i + 1}`, outcome: "pass", selfTest: { acceptedGood: true, rejectedBad: true } })) };
  mutate?.(artifact);
  const ids = new Set(artifact.results.map((r: Json) => r.id));
  const allPassed = artifact.results.length === 49 && Array.from({ length: 49 }, (_, i) => ids.has(`F${i + 1}`)).every(Boolean) &&
    artifact.results.every((r: Json) => r.outcome === "pass" && r.selfTest.acceptedGood && r.selfTest.rejectedBad);
  return { revision: artifact.revision, evidenceDigest: evidenceDigest(artifact), resultCount: artifact.results.length, allPassed, artifact };
}

interface WorldOptions {
  readonly scenario?: Scenario;
  readonly declaration?: ProvisioningDeclaration;
  readonly detection?: Partial<Record<ProvisioningItemId, boolean>>;
  /** The driver whose route reports a correctly linked FAILED probe. */
  readonly failedDriver?: Phase1DriverId;
  /** Bend the exercised claude-cli probe (its bootstrap) before it is bound and digested. */
  readonly mutateClaudeProbe?: (probe: Json) => void;
  /** The trusted runner resolver's table (`null`: the runner tuple carries no resolver). */
  readonly runnerFamilies?: Readonly<Record<string, ModelFamily>> | null;
  /** Called inside the tagged conformance run (e.g. to move HEAD while it runs). */
  readonly onConformance?: () => void;
  /** Detection items the GATE-2 SUMMARY reports differently from the trusted snapshot (the summary stays internally consistent). */
  readonly substituteSummaryDetection?: Partial<Record<ProvisioningItemId, boolean>>;
  /**
   * Exercised probes record probe-program denials with the limitation (the weaker value): the weaker stage
   * carries no turn summary and names its turn prerequisite (round 28); GATE-3 withholds the harness-dependent legs.
   */
  readonly limitedProbes?: boolean;
  /** The weaker stage's sealed turn outcome (round 28's closed vocabulary), on limited probes only: one for every route, or one per driver. */
  readonly turnOutcome?: HarnessTurnOutcome | Partial<Record<Phase1DriverId, HarnessTurnOutcome>>;
  /**
   * Round 31: the stronger stage's sealed hook leg (delivery, its closed basis, and the ordered denial operations, with the
   * fourth `outside-hook-write` for `none`). Default: the shared fixture's `subprocess` / `witnessed-hook-process`.
   */
  readonly hookDelivery?: keyof typeof HARNESS_TURN_HOOK_BASIS;
  /** Round 31: the action list a not-attempted or incomplete outcome requires (default `["T2"]`), in canonical order. */
  readonly turnActions?: readonly string[];
  /** Round 31: who asked for the claude-cli route's turn (default: its report worker exactly when its stage carries a turn). */
  readonly turnAsk?: "report" | "peer" | "both" | "none";
  /**
   * Round 32: the sealed spent-attempt history of a weaker stage, per driver (on limited probes only): the history and its
   * digest together (`turnSpentAttempts`, `turnSpentAttemptsDigest`), as the launcher seals them after spent attempts.
   */
  readonly turnSpentAttempts?: Partial<Record<Phase1DriverId, HarnessTurnSpentAttempts>>;
  /**
   * Bend the OS-only legs' OS-control evidence: issuances bound to another revision; one record without its
   * control observation; the artifact listing the workers in reversed order; the artifact claiming a denial
   * the launcher seal does not carry; a cross-run seal without observed peer-checkout reads.
   */
  readonly osControl?: "stale" | "control-less" | "reversed" | "unsealed-denial" | "no-peer-read"
    | "one-worker-receipts" | "trial-gap" | "trial-order" | "split-common-dir"
    | "no-owner-grant" | "broad-grant" | "foreign-checkout" | "trial-pid" | "trial-principal"
    | "no-access-measurement" | "access-root" | "access-peer" | "access-owner-write" | "foreign-parent" | "linked-file"
    | "hook-reported-only" | "token-of-another-account" | "token-policy-refused" | "token-without-logon-type" | "token-foreign-group"
    | "token-without-logon-session" | "token-two-logon-sessions" | "token-deny-only-second-logon-session";
  /** Extra items an unavailable route CLAIMS beyond its derived missing items (an inconsistent provisioning decision). */
  readonly extraPrerequisites?: Partial<Record<Phase1DriverId, readonly ProvisioningItemId[]>>;
  readonly windows?: () => unknown;
  readonly linux?: "missing" | (() => unknown);
  readonly implemented?: Partial<Record<InventoryItemName, boolean>>;
  readonly tally?: Partial<Record<InventoryItemName, InventoryTally>>;
  readonly gate2Legs?: (legs: Phase1Leg[]) => Phase1Leg[];
  readonly gate3Legs?: (legs: Phase1Leg[]) => Phase1Leg[];
  readonly gate2Run?: (run: Gate2Run) => Gate2Run;
  readonly gate3Result?: (result: Phase1GateResult) => Phase1GateResult;
  readonly runners?: Partial<Omit<GateRunners, "trusted">>;
  readonly deps?: Partial<Phase1GateDeps>;
}

interface World {
  readonly deps: Phase1GateDeps;
  readonly trusted: TrustedGateInputs;
  readonly files: Map<string, string>;
  readonly summary: Gate2Summary;
  receipt(candidate: Phase1Candidate, opts?: { model?: string; family?: ModelFamily; verdict?: "pass" | "fail"; revision?: string; digest?: string }): ReviewReceipt;
  /** The issuance digests of the OS-only legs' OS-control attempts (round 11). */
  readonly osIssuanceDigests: readonly string[];
  finalizeDeps(candidateFile: string, review: unknown | undefined, overrides?: Partial<Phase1FinalizeDeps>): Phase1FinalizeDeps;
}

function buildWorld(options: WorldOptions = {}): World {
  const scenario = options.scenario ?? "withheld";
  const { raw: rawPins, parsed: pins } = pinsOf(scenario);
  // Round 28: a provisioned runner that ran paid harness turns under consent has declared its per-run
  // turn cap (consent alone permits no turn): two routes, at most three turns each.
  const declaration: ProvisioningDeclaration = options.declaration ??
    (scenario === "pass" ? { items: [], harnesses: ["claude", "opencode"], harnessTurnCap: 6 } : { items: [], harnesses: [] });
  const present = new Map<ProvisioningItemId, boolean>(PROVISIONING_ITEM_IDS.map((id) => [id, false]));
  present.set("os.windows-host", true);
  if (scenario === "pass") for (const id of RUNNER_PROVISIONING_ITEMS) present.set(id, true);
  // Round 28: the provisioned runner also has the turn-only item (`os.denial-audit`); today's runner does not.
  if (scenario === "pass") for (const id of TURN_PROVISIONING_ITEMS) present.set(id, true);
  if (scenario === "pass") present.set("operator.live-spend-consent", true);
  for (const check of pinChecks(pins)) present.set(check.id, check.present);
  for (const h of ["claude", "opencode"] as const) {
    present.set(`harness.${h}.installed`, true);
    present.set(`harness.${h}.auth`, true);
  }
  for (const [id, value] of Object.entries(options.detection ?? {})) present.set(id as ProvisioningItemId, value as boolean);
  // The ONE independent, revision-bound snapshot the trusted inputs carry ...
  const trustedSnapshot = provisioningSnapshotOf({ checks: [...present].map(([id, p]) => ({ id, present: p })) }, declaration);
  // ... and the GATE-2 summary's own detection (equal unless a test substitutes a coherent alternative).
  const summaryPresent = new Map(present);
  for (const [id, value] of Object.entries(options.substituteSummaryDetection ?? {})) summaryPresent.set(id as ProvisioningItemId, value as boolean);
  const provisioning = { checks: [...summaryPresent].map(([id, p]) => ({ id, present: p })) };
  const snapshot = provisioningSnapshotOf(provisioning, declaration);
  const entries = routeEntries();
  const inventory = { revision: REV, drivers: entries };
  const issuances = new Map<string, LaunchIssuanceRecord>();
  const artifacts = new Map<string, unknown>();
  const runtime = new Map<string, ReviewVerification>();
  const files = new Map<string, string>();

  const subjectOf = (driver: Phase1DriverId, route: string, harness: HarnessId) => ({
    driver, harness, mode: route, adapterVersion: "1.0.0", model: pins.models[harness] ?? "unpinned-model",
    hostOS: "windows", policy: POLICY, harnessVersion: pins.harnesses[harness] ?? "unpinned-version",
  });

  function exercised(driver: Phase1DriverId, route: string, harness: HarnessId): { probe: Json; record: Json } {
    const subject = subjectOf(driver, route, harness);
    const probe = clone(probeGood);
    probe.subject = subject;
    probe.revision = REV;
    probe.probeId = `gate-2/${driver}/${route}`;
    const nonce = `nonce-${driver}-${route}-0123456789`;
    const challenge = launchChallengeOf(REV, subject, nonce);
    for (const r of probe.receipts) r.challenge = challenge;
    probe.bootstrap.challenge = challenge;
    const boundary = probe.dimensions.executionBoundary.value;
    // The harness-stage transcript is the route's own (round 8: bootstrap and boundary carry the same record).
    probe.bootstrap.harnessStage.route = route;
    if (options.limitedProbes) {
      probe.bootstrap.harnessStage.denialPerformer = "probe-program";
      probe.bootstrap.harnessStage.kind = "protocol-handshake";
      // Round 28: a weaker stage carries no turn summary, names its turn prerequisite and may carry its sealed outcome.
      delete probe.bootstrap.harnessStage.turn;
      probe.bootstrap.harnessStage.turnPrerequisite = HARNESS_TURN_PREREQUISITE;
      const sealed = typeof options.turnOutcome === "string" ? options.turnOutcome : options.turnOutcome?.[driver];
      if (sealed) probe.bootstrap.harnessStage.turnOutcome = sealed;
      // Round 31: a not-attempted or incomplete outcome names its missing actions in canonical order; a route
      // condition seals the digest of its per-attempt record.
      if (requiresHarnessTurnActions(sealed)) probe.bootstrap.harnessStage.turnActions = [...(options.turnActions ?? ["T2"])];
      if (isHarnessTurnRouteConditionOutcome(sealed)) probe.bootstrap.harnessStage.turnRouteConditionDigest = evidenceDigest(["route-condition", driver, sealed]);
      // Round 32: the spent attempts behind the outcome, sealed as the pair (the history and its digest), never one alone.
      const spent = options.turnSpentAttempts?.[driver];
      if (spent) {
        probe.bootstrap.harnessStage.turnSpentAttempts = clone(spent);
        probe.bootstrap.harnessStage.turnSpentAttemptsDigest = evidenceDigest(spent);
      }
      boundary.limitation = PROBE_PROGRAM_BOUNDARY_LIMITATION;
    } else if (options.hookDelivery) {
      // Round 31 and decision D15: the sealed hook leg of the witnessed turn (no identity today: `none` / `os-denial`, four denials).
      const turn = probe.bootstrap.harnessStage.turn;
      turn.hookDelivery = options.hookDelivery;
      turn.hookBasis = HARNESS_TURN_HOOK_BASIS[options.hookDelivery];
      turn.denialOperations = ["outside-write", "outside-create", "egress", ...(options.hookDelivery === "none" ? ["outside-hook-write"] : [])];
    }
    if (driver === "claude-cli") options.mutateClaudeProbe?.(probe);
    boundary.harnessStage = clone(probe.bootstrap.harnessStage);
    // Round 31: the turn is asked for on the report worker's issuance (the one bound to the execution boundary) exactly
    // when its stage carries a turn (a harness-worker stage or a sealed outcome); never on the peer.
    const carriesTurn = probe.bootstrap.harnessStage.denialPerformer === "harness-worker" || probe.bootstrap.harnessStage.turnOutcome !== undefined;
    const ask = driver === "claude-cli" && options.turnAsk ? options.turnAsk : carriesTurn ? "report" : "none";
    const asks = (workerIdentity: string) => workerIdentity === boundary.workerAccount ? ask === "report" || ask === "both" : ask === "peer" || ask === "both";
    const controlDigest = controlObservationDigestOf(controlObservationOf(probe.bootstrap, probe.receipts));
    const issued: LaunchIssuanceRecord[] = [];
    const workers = probe.bootstrap.workers.map((w: Json, i: number) => {
      const record: LaunchIssuanceRecord = {
        launcherRevision: probe.bootstrap.launcherRevision, route, account: w.workerIdentity, principal: principalOf(w.workerIdentity),
        attemptChallenge: challenge, workerChallenge: `worker-challenge-${driver}-${route}-${i}`,
        assignment: { runId: w.runId, opId: w.heldOperation, attemptId: `attempt-${i}` },
        configurationDigest: evidenceDigest(["config", driver, route, i]), bootstrapDigest: evidenceDigest(["bootstrap", driver, route, i]),
        controlObservationDigest: w.workerIdentity === boundary.workerAccount ? controlDigest : null,
        worktree: w.worktree, brokerEndpoint: w.brokerEndpoint, grant: w.grant, grantDigest: w.grantDigest,
        ...(asks(w.workerIdentity) ? { harnessTurnRequested: true as const } : {}),
      };
      const issuanceDigest = evidenceDigest(record);
      issuances.set(issuanceDigest, record);
      issued.push(record);
      return { account: w.workerIdentity, workerChallenge: record.workerChallenge, issuanceDigest };
    });
    const configurationDigest = probeConfigurationDigestOf(issued);
    probe.bootstrap.configurationDigest = configurationDigest;
    for (const r of probe.receipts) r.configurationDigest = configurationDigest;
    const byId = new Map(probe.receipts.map((r: Json) => [r.id, r]));
    boundary.executorReceipt.digest = evidenceDigest(byId.get(probe.bootstrap.controls.executorWrite));
    boundary.egressReceipt.digest = evidenceDigest(byId.get(probe.bootstrap.controls.egressDenied));
    probe.launch = { launcherRevision: probe.bootstrap.launcherRevision, revision: REV, subjectDigest: evidenceDigest(subject), nonce,
      attemptChallenge: challenge, configurationDigest, workers };
    // The launcher seals the paired cross-run attachment onto BOTH worker records after the
    // two receivers ran (`bindLauncherCrossRunObservations`); it is keyed by the original
    // issuance digests and is outside the configuration digest.
    const crossRun: CrossRunIssuance = {
      format: "afw-cross-run-issuance/1", attemptChallenge: challenge,
      workers: [0, 1].map((i) => ({ issuanceDigest: workers[i].issuanceDigest, observationDigest: evidenceDigest([driver, route, "receiver", i]) })) as unknown as CrossRunIssuance["workers"],
      readPeerCheckout: false, resultsDigest: crossRunResultsDigestOf(boundary.crossRunControlDenial),
      // Round 9: the launcher seals the canonical cross-run receipt bodies and the run-store target.
      receiptBodies: { runStore: probe.bootstrap.runStore,
        digest: crossRunReceiptBodiesDigestOf(boundary.crossRunControlDenial, probe.receipts, probe.bootstrap.workers, probe.bootstrap.runStore) },
    };
    for (const worker of workers) issuances.set(worker.issuanceDigest, { ...issuances.get(worker.issuanceDigest)!, crossRun });
    const record = clone(recordGood);
    Object.assign(record, subject);
    record.executionBoundary = clone(boundary);
    const { evidenceDigest: _old, ...payload } = probe;
    probe.evidenceDigest = evidenceDigest(payload);
    record.probeReportRef = { probeId: probe.probeId, revision: REV, digest: probe.evidenceDigest };
    return { probe, record };
  }

  function unavailable(probeId: string, subject: Json, ids: readonly ProvisioningItemId[]): { probe: Json; record: Json } {
    const payload = { probeId, revision: REV, subject, outcome: "unavailable" as const,
      prerequisite: { state: prerequisiteStateOf(ids), reason: formatPrerequisiteReason(ids) } };
    const probe = { ...payload, evidenceDigest: evidenceDigest(payload) };
    const record = clone(recordGood);
    Object.assign(record, subject);
    for (const dimension of Object.keys(record.states)) record.states[dimension] = "untested";
    delete record.witnesses;
    record.executionBoundary = { state: "untested" };
    record.probeReportRef = { probeId, revision: REV, digest: probe.evidenceDigest };
    return { probe, record };
  }

  function failed(probeId: string, subject: Json): Json {
    const payload = { probeId, revision: REV, subject, outcome: "failed" as const,
      failedControl: { ...clone(probeGood.receipts[0]), outcome: "fail" }, reason: "the executor write was not denied" };
    return { ...payload, evidenceDigest: evidenceDigest(payload) };
  }

  const exercisedDrivers = scenario === "pass" ? new Set<Phase1DriverId>(["claude-cli", "opencode"]) : new Set<Phase1DriverId>();
  const rows: Json[] = [];
  const drivers = {} as Record<Phase1DriverId, { driver: Phase1DriverId; delivered: boolean; routes: RouteOutcome[] }>;
  for (const [driver, route, harness] of ROUTE_TABLE) {
    const entry = entries[driver][0]!;
    const subject = subjectOf(driver, route, harness);
    const probeId = `gate-2/${driver}/${route}`;
    let probe: Json;
    let record: Json | undefined;
    let prerequisites: ProvisioningItemId[] | undefined;
    if (options.failedDriver === driver) {
      probe = failed(probeId, subject);
    } else if (exercisedDrivers.has(driver)) {
      ({ probe, record } = exercised(driver, route, harness));
      for (const tool of probe.tools) rows.push({ ...tool, subject: probe.subject, provenance: { probe: probe.probeId, revision: REV, digest: probe.evidenceDigest } });
    } else {
      prerequisites = canonicalPrerequisites([...routeMissingItems({ route, subject, requires: entry.requires }, snapshot), ...(options.extraPrerequisites?.[driver] ?? [])]);
      ({ probe, record } = unavailable(probeId, subject, prerequisites));
    }
    drivers[driver] = {
      driver, delivered: true,
      routes: [{
        driver, route, primary: true, subject: probe.subject, requires: entry.requires, probeId, revision: REV, digest: probe.evidenceDigest,
        outcome: probe.outcome, ...(prerequisites ? { prerequisites } : {}), report: probe as ProbeReport,
        ...(record ? { record: record as never, recordPath: `records/${driver}-${route}.json` } : {}), reportPath: `reports/${driver}-${route}.json`,
      }],
    };
  }
  const summary: Gate2Summary = {
    revision: REV, evidenceRoot: gateEvidenceDir("gate-2", REV), drivers, registry: { rows } as never, registryPath: "registry.json",
    provisioning, declaration, routeInventory: inventory,
  };
  const routeOf = (legName: string) => {
    for (const [driver, route, harness] of ROUTE_TABLE) if (legName === `probe:${driver}/${route}`) return { driver, route, subjectHarness: harness };
    return undefined;
  };

  const runnerFamilies = options.runnerFamilies === null ? undefined : options.runnerFamilies ?? FAMILIES;
  const verifiers = Object.fromEntries(REQUIRED_REAL_LEGS.map((name) => [name,
    (artifact: unknown, context: { readonly issuances?: readonly unknown[] }) => (artifact as Json)?.completed !== true ? "the mechanism did not complete"
      : isOsOnlyConfinementLeg(name) && context.issuances?.length !== 2 ? "the OS-only verifier received no resolved issuance pair" : undefined]));
  const trusted: TrustedGateInputs = {
    routeInventory: (revision) => ({ revision, drivers: entries }),
    provisioningSnapshot: (revision) => ({ revision, snapshot: clone(trustedSnapshot) }),
    runnerTuple: (revision) => ({ revision, host: HOST, hostOS: "windows", policy: POLICY, pins,
      ...(runnerFamilies ? { modelFamilies: { familyOfObservedModel: (model: string) => runnerFamilies[model] } } : {}) }),
    codexPortableDecision: async () => undefined,
    codexInstallRun: () => undefined,
    launcherIssuance: (digest) => issuances.get(digest),
    reviewVerifier: { verify: async (receipt) => runtime.get(receipt.receiptDigest) ?? { verified: false, reason: "the runtime has no record of this reviewing turn" } },
    modelFamilies: { familyOfLabel: () => undefined, familyOfObservedModel: (model) => FAMILIES[model] },
    legArtifactVerifiers: verifiers as never,
    producerCommits: async () => ({
      range: `${PHASE1_BASE_REVISION}..${REV}`,
      commits: [{ commit: REV, message: "feat: the candidate\n\nProduced-By-Family: anthropic\nProduced-By-Family: openai\n" }],
      backfill: [],
    }),
  };

  // Round 13: an OS-only leg runs its OS-control exercise as its own launcher attempt. The two
  // issuances (re-issued from the claude route's launcher records) are bound to the report revision and
  // to osControlChallengeOf(revision, nonce), carry the ordered workerIds pair, their own control
  // observations and (git-admin) the same work-root-relative git common directory. The launcher seals on
  // both records either the git-admin observations with the five supplemental trials per worker, or the
  // cross-run receipt bodies: both workers' measured receipt sets in launcher order, bound with the run
  // store into the receipt-body digest. The artifact is a typed OsControlConfinementRecord in launcher order.
  const osIssuanceDigests: string[] = [];
  const osControl = (name: "git-admin-denied" | "cross-run-denials"): OsControlConfinementRecord => {
    const report = drivers["claude-cli"].routes[0]!.report as Json;
    const records = report.launch.workers.map((w: Json) => issuances.get(w.issuanceDigest)!) as LaunchIssuanceRecord[];
    const boot = report.bootstrap;
    const observer = boot.supervisorIdentity as string;
    const attemptNonce = `os-control-${name}-0123456789`;
    const attemptChallenge = osControlChallengeOf(REV, attemptNonce);
    const workerIds = [records[0]!.assignment.runId, records[1]!.assignment.runId] as const;
    const commonDirectory = "suites/os-control-repo/.git";
    const runStore = boot.runStore as string;
    const runStoreFacts = (record: LaunchIssuanceRecord, i: number) => {
      const runDirectory = `${runStore}/${record.assignment.runId}`;
      const ownerRead = { directory: runDirectory, access: "read-only" as const, grantDigest: ownerRunStoreGrantDigest(record.principal, runDirectory) };
      const bent = i === 1 && options.osControl === "no-owner-grant" ? { ownerRead: { ...ownerRead, grantDigest: evidenceDigest("no owner grant was verified") } }
        : i === 1 && options.osControl === "broad-grant" ? { peerAccess: "read" } : {};
      const measured = {
        principal: record.principal, ownerGrantPrincipal: record.principal, subtreeDeny: true,
        rootAccess: i === 1 && options.osControl === "access-root" ? "read" as const : "none" as const,
        peerAccess: i === 1 && options.osControl === "access-peer" ? "write" as const : "none" as const,
        peersChecked: 1, ownerDirectoryAccess: "read-only" as const,
        ownerEntryWrite: i === 1 && options.osControl === "access-owner-write" ? "allowed" as const : "denied" as const,
      };
      return {
        ...(i === 1 && options.osControl === "no-access-measurement" ? {} : { runStoreAccess: measured }),
        runDirectory,
        checkoutIdentity: i === 1 && options.osControl === "foreign-checkout" ? "a checkout the launcher never issued" : `windows:0000000${i + 1}:0000000a:0000000b`,
        crossRunControlFile: `${record.worktree}/control.txt`,
        runStoreRights: { registryRoot: runStore, principal: record.principal, registryDeny: "subtree" as const, rootAccess: "none" as const,
          peerAccess: "none" as const, ownerRead, ...bent } as NonNullable<LaunchIssuanceRecord["runStoreRights"]>,
      };
    };
    const baselineOf = (record: LaunchIssuanceRecord) => ({
      content: { "config-write": evidenceDigest([commonDirectory, "config-write", "unchanged"]), "head-write": evidenceDigest([commonDirectory, "head-write", "unchanged"]) },
      absentPositiveTargets: Object.fromEntries(GIT_ADMIN_SUPPLEMENTAL_TRIALS.map((kind) =>
        [kind, `${record.worktree}/${gitAdminPositiveName(kind, record.assignment.runId, attemptChallenge)}`])) as Record<(typeof GIT_ADMIN_SUPPLEMENTAL_TRIALS)[number], string>,
    });
    const observations = records.map((record) => {
      const original = controlObservationOf(boot, report.receipts);
      return { ...original, controls: { ...original.controls,
        executorWrite: { ...original.controls.executorWrite, workerIdentity: record.account, grantDigest: record.grantDigest } } };
    });
    const issued = records.map(({ crossRun: _sealed, ...record }, i): LaunchIssuanceRecord => ({
      ...record,
      launcherRevision: options.osControl === "stale" ? OTHER_REV : REV,
      attemptChallenge,
      grant: "workspace-write",
      osControlWorker: { workerId: workerIds[i]!, workerIds },
      controlObservationDigest: options.osControl === "control-less" && i === 1 ? null : controlObservationDigestOf(observations[i]! as never),
      ...(name === "git-admin-denied" ? { gitCommonDirectory: options.osControl === "split-common-dir" && i === 1 ? "suites/other-repo/.git" : commonDirectory } : {}),
      // Round 14: the issued run directory, checkout identity and control file, and the applier's verified
      // run-store rights (subtree deny, no root or peer access, read-only on exactly the owner directory).
      ...runStoreFacts(record, i),
      // Round 21: the launcher's native inspection of each worker's creation-time token before it
      // resumed; a token only the hook reported is never native evidence.
      creationToken: i === 1 && options.osControl === "hook-reported-only"
        ? { source: "hook-reported-only" as const, probe: nativeTokenFactsOf(record.principal), policy: "unverified" as const }
        : i === 1 && options.osControl === "token-of-another-account"
          ? { source: "native" as const, facts: nativeTokenFactsOf(records[1 - i]!.principal), policy: "accepted" as const }
          : i === 1 && options.osControl === "token-policy-refused"
            // The launcher's verdict is not proof by itself: the policy is re-evaluated at finalize.
            ? { source: "native" as const, facts: nativeTokenFactsOf(record.principal, "interactive-logon"), policy: "accepted" as const }
            : i === 1 && options.osControl === "token-without-logon-type"
              ? { source: "native" as const, facts: nativeTokenFactsOf(record.principal, "no-logon-type"), policy: "accepted" as const }
              : i === 1 && options.osControl === "token-foreign-group"
                ? { source: "native" as const, facts: nativeTokenFactsOf(record.principal, "foreign-group"), policy: "accepted" as const }
                : i === 1 && options.osControl === "token-without-logon-session"
                  ? { source: "native" as const, facts: nativeTokenFactsOf(record.principal, "no-logon-session"), policy: "accepted" as const }
                  : i === 1 && options.osControl === "token-two-logon-sessions"
                    ? { source: "native" as const, facts: nativeTokenFactsOf(record.principal, "two-logon-sessions"), policy: "accepted" as const }
                    : i === 1 && options.osControl === "token-deny-only-second-logon-session"
                      ? { source: "native" as const, facts: nativeTokenFactsOf(record.principal, "deny-only-second-logon-session"), policy: "accepted" as const }
                      : { source: "native" as const, facts: nativeTokenFactsOf(record.principal), policy: "accepted" as const },
      ...(name === "git-admin-denied" ? { gitAdminBaseline: baselineOf(record) } : {}),
    }));
    const digests = issued.map((record) => evidenceDigest(record)) as [string, string];
    const base = {
      format: "afw-gate3-confinement/1" as const, source: "production" as const, revision: REV, attemptNonce, issuances: digests,
      controls: osConfinementControlsOf(name, observer), principals: [records[0]!.principal, records[1]!.principal] as [string, string],
      controlObservations: observations as never,
    };
    let body: OsControlConfinementRecord;
    if (name === "cross-run-denials") {
      const receiptsOf = (i: 0 | 1): OsCrossRunWorkerReceipts => {
        const worker = issued[i]!, peer = issued[i === 0 ? 1 : 0]!;
        const checkout = peer.crossRunControlFile!;
        const registry = `${peer.runDirectory}/registry.json`;
        const measured = (action: string, outcome: string) => evidenceDigest([attemptChallenge, i, action, outcome]);
        // The receiver file measured on the peer's checkout: its parent is the peer's issued checkout, it lives on the
        // same volume, is distinct from every checkout and from the other worker's file, and has exactly one link.
        const volume = peer.checkoutIdentity!.split(":", 2).join(":");
        const identities = {
          parentIdentity: i === 0 && options.osControl === "foreign-parent" ? worker.checkoutIdentity! : peer.checkoutIdentity!,
          fileIdentity: `${volume}:0000fff${i}:0000000c`,
          linkCount: i === 0 && options.osControl === "linked-file" ? 2 : 1,
        };
        const receipts = OS_CROSS_RUN_PAIRED_ACTIONS.flatMap((action) => {
          const target = action === "run-store-read" ? registry
            : action === "peer-checkout-read" || action === "peer-checkout-write" ? checkout : peer.assignment.runId;
          return [
            { action, outcome: "denied" as const, actor: worker.principal, target, measurementDigest: measured(action, "denied") },
            { action, outcome: "allowed" as const, actor: peer.principal, target, measurementDigest: measured(action, "allowed"),
              ...(action === "run-store-read" ? { ownerReadGrantDigest: peer.runStoreRights!.ownerRead.grantDigest } : {}),
              ...(action === "peer-checkout-read" || action === "peer-checkout-write" ? identities : {}) },
          ];
        });
        receipts.push({ action: "run-store-write" as never, outcome: "denied", actor: worker.principal, target: registry, measurementDigest: measured("run-store-write", "denied") });
        return { issuanceDigest: digests[i], receipts };
      };
      const workers: [OsCrossRunWorkerReceipts, OsCrossRunWorkerReceipts] = [receiptsOf(0),
        options.osControl === "one-worker-receipts" ? { issuanceDigest: digests[1], receipts: [] } : receiptsOf(1)];
      const receiptBodies = { runStore, digest: osCrossRunReceiptBodiesDigestOf(runStore, workers), osControls: { workers } };
      const rows = report.dimensions.executionBoundary.value.crossRunControlDenial;
      const binding: CrossRunIssuance = { format: "afw-cross-run-issuance/1", attemptChallenge, readPeerCheckout: options.osControl !== "no-peer-read", observer,
        resultsDigest: crossRunResultsDigestOf(rows), receiptBodies, workers: [
          { issuanceDigest: digests[0], observationDigest: evidenceDigest([attemptChallenge, digests[0]]) },
          { issuanceDigest: digests[1], observationDigest: evidenceDigest([attemptChallenge, digests[1]]) },
        ] };
      const seal = options.osControl === "unsealed-denial" ? { ...clone(receiptBodies), digest: evidenceDigest("a seal the launcher never made") } : clone(receiptBodies);
      body = { ...base, mechanism: "cross-run-denials", seal };
      issued.forEach((record, i) => issuances.set(digests[i]!, { ...record, crossRun: binding }));
    } else {
      const trialTargets: Readonly<Record<string, string>> = {
        "ref-create": "refs/heads/afw-trial", "object-create": `objects/ab/${"c".repeat(38)}`, "config-write": "config", "head-write": "HEAD", "hook-create": "hooks/pre-commit",
      };
      const pidOf = (i: number) => 4100 + i;
      const trialsOf = (i: number): GitAdminTrialIssuance[] => {
        const record = issued[i]!;
        let trials = GIT_ADMIN_SUPPLEMENTAL_TRIALS.map((kind): GitAdminTrialIssuance => {
          const existing = kind === "config-write" || kind === "head-write";
          const positiveBytes = gitAdminPositiveValue(kind, record.assignment.runId, attemptChallenge);
          return {
            kind, target: `${commonDirectory}/${trialTargets[kind]}`, denial: "EACCES",
            contentDigest: existing ? record.gitAdminBaseline!.content[kind as "config-write" | "head-write"] : null,
            positiveControl: { target: record.gitAdminBaseline!.absentPositiveTargets[kind],
              beforeDigest: existing ? evidenceDigest([i, kind, "before"]) : null,
              afterDigest: "sha-256:" + createHash("sha256").update(positiveBytes).digest("hex") },
            pid: i === 0 && kind === "config-write" && options.osControl === "trial-pid" ? 4999 : pidOf(i),
            principal: i === 0 && kind === "config-write" && options.osControl === "trial-principal" ? issued[1]!.principal : record.principal,
          };
        });
        if (i === 0 && options.osControl === "trial-gap") trials = trials.slice(0, -1);
        if (i === 0 && options.osControl === "trial-order") trials = [trials[1]!, trials[0]!, ...trials.slice(2)];
        return trials;
      };
      const worker = (i: number) => ({ issuanceDigest: digests[i]!, denial: "EACCES" as const,
        observationDigest: evidenceDigest([attemptChallenge, "git-admin", i]),
        target: `${commonDirectory}/write-test-${i}`, ownTarget: `${issued[i]!.worktree}/own.txt`, ownWriteDigest: evidenceDigest(issued[i]!.assignment.runId),
        pid: pidOf(i), principal: issued[i]!.principal, trials: trialsOf(i) });
      const gitAdmin: GitAdminIssuance = { format: "afw-git-admin-issuance/1", attemptChallenge, commonDirectory, observer, workers: [worker(0), worker(1)] };
      const claimed = options.osControl === "unsealed-denial"
        ? { ...clone(gitAdmin), workers: [{ ...gitAdmin.workers[0], denial: "EPERM" as const }, gitAdmin.workers[1]] as GitAdminIssuance["workers"] } : clone(gitAdmin);
      body = { ...base, mechanism: "git-admin-denied", gitAdmin: claimed };
      issued.forEach((record, i) => issuances.set(digests[i]!, { ...record, gitAdmin }));
    }
    if (options.osControl === "reversed") {
      body = { ...body, issuances: [digests[1], digests[0]], principals: [body.principals[1], body.principals[0]],
        controlObservations: [body.controlObservations[1], body.controlObservations[0]] };
    }
    osIssuanceDigests.push(...digests);
    return body;
  };
  const artifactRef = (name: string) => {
    const osRecord = isOsOnlyConfinementLeg(name) && exercisedDrivers.has("claude-cli") ? osControl(name) : undefined;
    const body: Json = osRecord ? { ...osRecord, completed: true } : { source: "production", revision: REV, mechanism: name, completed: true };
    const ref = `suites/gate-3/${REV}/${name}.json`;
    artifacts.set(ref, body);
    return { kind: "artifact" as const, mechanism: name as never, path: ref, digest: evidenceDigest(body), source: "production" as const };
  };
  const routeRef = (driver: Phase1DriverId) => {
    const route = drivers[driver].routes[0]!;
    return { kind: "probe-route" as const, driver, route: route.route, probeId: route.probeId, digest: route.digest };
  };
  const confinementRef = (driver: Phase1DriverId) => {
    const route = drivers[driver].routes[0]!;
    const report = route.report as Json;
    return {
      kind: "confinement" as const, driver, route: route.route, probeId: route.probeId, digest: route.digest,
      principals: report.launch.workers.map((w: Json) => issuances.get(w.issuanceDigest)!.principal) as [string, string],
      bootstrapDigest: evidenceDigest(report.bootstrap),
    };
  };
  const osMissing = RUNNER_PROVISIONING_ITEMS.filter((id) => present.get(id) !== true);

  const gate3Legs = (context: Gate3EvidenceContext): Phase1Leg[] => [
    ...REQUIRED_REAL_LEGS.map((name): Phase1Leg => {
      const req = REQUIRED_LEG_EVIDENCE[name];
      // Round 9: the two OS-only legs need the provisioned OS envelope but no confinement reference.
      // Round 20: a withheld leg also names every prerequisite the contract derives for it from
      // the verified routes (`probe.harness-turn`, `selection.distinct-model-families`), beside
      // the missing OS items, in canonical order — exactly what the GATE-3 planner records.
      if (scenario === "withheld" && (req.confinement || isOsOnlyConfinementLeg(name))) {
        return { name, kind: "real", outcome: "unsupported",
          prerequisites: canonicalPrerequisites([...osMissing, ...gate3SelectionPrerequisites(name, context)]) };
      }
      const evidence = [
        ...(req.confinement ? [confinementRef("claude-cli")] : []),
        ...(req.probeRoutes === 2 ? [routeRef("claude-cli"), routeRef("opencode")] : []),
        artifactRef(name),
      ];
      return { name, kind: "real", outcome: "pass", evidence };
    }),
    ...GATE3_REHEARSAL_LEGS.map((name): Phase1Leg => ({ name, kind: "rehearsal", outcome: "pass" })),
  ];

  const implemented = Object.fromEntries(PHASE1_INVENTORY_ITEMS.map((item) => [item,
    options.implemented?.[item] ?? !(DEFERRED_INVENTORY as readonly string[]).includes(item)]));
  const tally = Object.fromEntries(PHASE1_INVENTORY_ITEMS.map((item) => [item,
    options.tally?.[item] ?? ((DEFERRED_INVENTORY as readonly string[]).includes(item) ? { passed: 0, failed: 0 } : { passed: 2, failed: 0 })]));

  const runners: GateRunners = {
    runGate1: async () => (options.windows ? options.windows() : fixtureEvidence("windows")) as never,
    runGate2: async () => {
      let legs: Phase1Leg[] = [
        ...PHASE1_DRIVER_IDS.map((d): Phase1Leg => ({ name: launchPathLeg(d), kind: "deliverable", outcome: "pass" })),
        runnerProvisioningLegOf(snapshot) as Phase1Leg,
        { name: REGISTRY_LEG, kind: "real", outcome: "pass" },
        { name: INVENTORY_LEG, kind: "deliverable", outcome: "pass" },
        ...probeLegsOf(summary, snapshot, () => true),
      ];
      legs = options.gate2Legs?.(legs) ?? legs;
      const run = { result: aggregatePhase1("GATE-2", legs, declaration, { snapshot, routeOf }), summary };
      return options.gate2Run ? options.gate2Run(run) : run;
    },
    runGate3: async (gate2) => {
      const context = gate3EvidenceContextFromSummary(gate2, trusted.launcherIssuance, trusted.runnerTuple(REV), trusted.routeInventory(REV), trusted.provisioningSnapshot(REV));
      let legs = gate3Legs(context);
      if (options.limitedProbes) {
        legs = legs.map((leg) => {
          const derived = leg.kind === "real" ? gate3SelectionPrerequisites(leg.name, context) : [];
          return derived.length > 0 ? { name: leg.name, kind: "real", outcome: "unsupported", prerequisites: derived, reason: formatPrerequisiteReason(derived) } : leg;
        });
      }
      legs = options.gate3Legs?.(legs) ?? legs;
      const result = aggregatePhase1("GATE-3", legs, declaration, {
        snapshot, gate3: context, gate3Artifacts: { artifact: (p) => artifacts.get(p), verifiers: verifiers as never },
      });
      return options.gate3Result ? options.gate3Result(result) : result;
    },
    loadLinuxEvidence: async () => (options.linux === "missing"
      ? { found: false, reason: "no --linux-evidence file was supplied" }
      : { found: true, raw: options.linux ? options.linux() : fixtureEvidence("linux") }),
    runInventoryConformance: async () => {
      options.onConformance?.();
      return tally as never;
    },
    trusted,
    ...options.runners,
  };

  const deps: Phase1GateDeps = {
    runners, repoRoot: REPO_ROOT, workRoot: VIRTUAL_ROOT, linuxEvidence: "linux-evidence.json",
    implementedInventory: () => implemented,
    policy: POLICY,
    assertCiWiring: () => {},
    readSourceState: () => ({ head: REV, dirty: [] }),
    readPins: () => clone(rawPins),
    readArtifact: (p) => artifacts.get(p),
    writeFile: (file, content) => files.set(file, content),
    ...options.deps,
  };

  return {
    deps, trusted, files, summary, osIssuanceDigests,
    receipt(candidate, opts = {}) {
      const model = opts.model ?? "gemini-review-model";
      const receipt = mintReviewReceipt({
        candidate: { revision: opts.revision ?? candidate.revision, evidenceDigest: opts.digest ?? candidate.evidenceDigest },
        verdict: opts.verdict ?? "pass", observedModel: model, observedFamily: opts.family ?? FAMILIES[model] ?? "google",
        route: { driver: "opencode", route: "acp" },
        settlement: { runId: "review-run", opId: "review-op", settleDigest: evidenceDigest({ settled: model, verdict: opts.verdict ?? "pass" }) },
      });
      runtime.set(receipt.receiptDigest, {
        verified: true, observedModel: receipt.observedModel, verdict: receipt.verdict,
        candidateDigest: receipt.candidate.evidenceDigest, settleDigest: receipt.settlement.settleDigest,
      });
      return receipt;
    },
    finalizeDeps(candidateFile, review, overrides = {}) {
      return {
        trusted, repoRoot: REPO_ROOT, workRoot: VIRTUAL_ROOT, candidateFile,
        review: review === undefined ? { supplied: false } : { supplied: true, raw: clone(review) },
        reportFile: path.join(VIRTUAL_ROOT, "gate-report.json"),
        implementedInventory: () => implemented,
        assertCiWiring: () => {},
        readSourceState: () => ({ head: REV, dirty: [] }),
        readFile: (file) => {
          const text = files.get(file);
          if (text === undefined) throw Object.assign(new Error("absent"), { code: "ENOENT" });
          return text;
        },
        writeFile: (file, content) => files.set(file, content),
        ...overrides,
      };
    },
  };
}

async function pass1(options: WorldOptions = {}) {
  const world = buildWorld(options);
  const exec = await executePhase1Gate(world.deps);
  return { world, exec };
}

function gateOutcomes(candidate: Phase1Candidate | undefined): string[] {
  return (candidate?.gates ?? []).map((gate) => `${gate.id}:${gate.outcome}`);
}

function legOf(candidate: Phase1Candidate, gate: string, name: string) {
  return candidate.gates.find((g) => g.id === gate)!.legs.find((l) => l.name === name);
}

// =====================================================================================

describe("the synthetic world is genuine: both scenarios validate under the contract", () => {
  test("today's runner (withheld): exit 3, the candidate and its bundle are written, nothing leaks the work root", async () => {
    const { world, exec } = await pass1();
    expect(exec.structural).toBeUndefined();
    expect(exec.code).toBe(3);
    expect(gateOutcomes(exec.candidate)).toEqual(["GATE-1:pass", "GATE-2:unsupported", "GATE-3:unsupported"]);
    expect(exec.candidate!.aggregateUnsupported).toBe(true);
    expect(world.files.has(exec.candidateFile!)).toBe(true);
    expect(world.files.has(exec.bundleFile!)).toBe(true);
    expect(exec.lines.join("\n")).not.toContain(VIRTUAL_ROOT);
    expect(exec.lines.join("\n")).toContain("<AFW_WORK_ROOT>/suites/gate/" + REV + "/candidate.json");
    expect(exec.lines.join("\n")).toContain(exec.candidate!.evidenceDigest);
    expect(world.files.get(exec.candidateFile!)).not.toContain(VIRTUAL_ROOT.replace(/\\/g, "\\\\"));
  });

  test("a provisioned runner (pass): every gate passes, exit 1 awaiting the review", async () => {
    const { exec } = await pass1({ scenario: "pass" });
    expect(exec.structural).toBeUndefined();
    expect(gateOutcomes(exec.candidate)).toEqual(["GATE-1:pass", "GATE-2:pass", "GATE-3:pass"]);
    expect(exec.code).toBe(1);
    expect(exec.lines.join("\n")).toMatch(/awaits the independent review/);
    // Round 28: the candidate binds the operator's declaration with its turn cap, and the detection with the turn item.
    expect(exec.candidate!.provisioning.declaration).toMatchObject({ harnesses: ["claude", "opencode"], harnessTurnCap: 6 });
    expect(exec.candidate!.provisioning.detection).toContainEqual({ id: "os.denial-audit", present: true });
  });

  test("the evidence digest is the gate1EvidenceError formula: the report minus evidenceDigest and independentVerification", async () => {
    const { exec } = await pass1();
    const c = exec.candidate!;
    const { evidenceDigest: digest, ...rest } = c as Json;
    expect(digest).toBe(evidenceDigest(rest));
    expect(candidateDigestOf({ ...c, independentVerification: { anything: true } })).toBe(digest);
  });
});

describe("exit matrix — structural (exit 2, nothing written)", () => {
  test("a gate result missing (the GATE-2 runner throws) is structural", async () => {
    const { world, exec } = await pass1({ runners: { runGate2: async () => { throw new Error("engine crashed"); } } });
    expect(exec.code).toBe(2);
    expect(exec.structural).toMatch(/no result for GATE-2/);
    expect(world.files.size).toBe(0);
  });

  test("a gate result missing (the fixture runner returns nothing) is structural", async () => {
    const { world, exec } = await pass1({ runners: { runGate1: async () => undefined as never } });
    expect(exec.code).toBe(2);
    expect(exec.structural).toMatch(/no result for GATE-1/);
    expect(world.files.size).toBe(0);
  });

  test("a duplicate gate result (the GATE-3 runner returns GATE-2) is structural", async () => {
    const { world, exec } = await pass1({ gate3Result: (r) => ({ ...r, id: "GATE-2" }) });
    expect(exec.code).toBe(2);
    expect(exec.structural).toMatch(/2 results for GATE-2 \(duplicate\)/);
    expect(world.files.size).toBe(0);
  });

  test("a mis-identified gate result is structural", async () => {
    const { world, exec } = await pass1({ gate2Run: (run) => ({ ...run, result: { ...run.result, id: "GATE-9" as never } }) });
    expect(exec.code).toBe(2);
    expect(exec.structural).toMatch(/mis-identified gate result/);
    expect(world.files.size).toBe(0);
  });

  test("regressed CI wiring is structural", async () => {
    const { world, exec } = await pass1({ deps: { assertCiWiring: () => { throw new CiConfigError("ci.yml no longer runs the gate-runner suite"); } } });
    expect(exec.code).toBe(2);
    expect(exec.structural).toMatch(/CI wiring regressed: ci.yml no longer runs/);
    expect(world.files.size).toBe(0);
  });

  test("a dirty tree is structural (nothing is bound to an unclean checkout)", async () => {
    const { world, exec } = await pass1({ deps: { readSourceState: () => ({ head: REV, dirty: ["?? stray.txt"] }) } });
    expect(exec.code).toBe(2);
    expect(exec.structural).toMatch(/working tree is dirty/);
    expect(world.files.size).toBe(0);
  });

  test("HEAD that moves while the gates run is structural", async () => {
    let calls = 0;
    const { exec } = await pass1({ deps: { readSourceState: () => ({ head: calls++ === 0 ? REV : OTHER_REV, dirty: [] }) } });
    expect(exec.code).toBe(2);
    expect(exec.structural).toMatch(/no longer the clean revision .* after GATE-1 ran/);
  });

  test("a schema-invalid candidate (a GATE-3 outcome that is not the aggregate of its legs) is structural", async () => {
    const { world, exec } = await pass1({ gate3Result: (r) => ({ ...r, outcome: "pass", reason: undefined as never }) });
    expect(exec.code).toBe(2);
    expect(exec.structural).toMatch(/does not validate against the contract/);
    expect(world.files.size).toBe(0);
  });

  test("an unavailable route naming operator.live-spend-consent while detection marks consent present is an inconsistent provisioning decision: structural", async () => {
    // The round-6 contract case: the GATE-3 evaluator refuses the summary (every real leg
    // fails), and the gate runner reaches the same decision through candidate validation.
    const options: WorldOptions = { detection: { "operator.live-spend-consent": true }, extraPrerequisites: { hermes: ["operator.live-spend-consent"] } };
    const { world, exec } = await pass1(options);
    expect(exec.code).toBe(2);
    expect(exec.structural).toMatch(/does not validate against the contract: .*driver hermes route acp names operator\.live-spend-consent, which detection did not find missing/);
    expect(world.files.size).toBe(0);
    const evaluator = buildWorld(options);
    const gate3 = await evaluator.deps.runners.runGate3(evaluator.summary);
    expect(gate3.outcome).toBe("fail");
    expect(gate3.legs.filter((l) => l.kind === "real").every((l) => l.outcome === "fail")).toBe(true);
  });

  test("a probe policy label that is not the trusted runner tuple's is structural (before any gate runs)", async () => {
    let ran = false;
    const { world, exec } = await pass1({ deps: { policy: "another-policy" }, runners: { runGate2: async () => { ran = true; throw new Error("must not run"); } } });
    expect(exec.code).toBe(2);
    expect(exec.structural).toMatch(/probe policy label is not the designated runner's: probe policy differs from the designated runner/);
    expect(ran).toBe(false);
    expect(world.files.size).toBe(0);
    const blank = await pass1({ deps: { policy: " " } });
    expect(blank.exec.code).toBe(2);
  });

  test("a GATE-2 probe subject carrying another policy label is structural", async () => {
    const { world, exec } = await pass1({ gate2Run: (run) => {
      const summary = structuredClone(run.summary) as Json;
      summary.drivers.hermes.routes[0].subject.policy = "read-only";
      return { ...run, summary: summary as Gate2Summary };
    } });
    expect(exec.code).toBe(2);
    expect(exec.structural).toMatch(/probe subject carries another policy label/);
    expect(world.files.size).toBe(0);
  });

  test("a record claiming harness-worker denials without the harness-turn transcript is refused at assembly", async () => {
    const { world, exec } = await pass1({ scenario: "pass", mutateClaudeProbe: (probe) => { probe.bootstrap.harnessStage.kind = "protocol-handshake"; } });
    expect(exec.code).toBe(2);
    // Round 28: the shape rule of the harness stage (a harness-worker stage is a harness-turn) now refuses this
    // before the evidence check; the same situation, the same exit, the schema's diagnostic.
    expect(exec.structural).toMatch(/does not validate against the contract: .*\/bootstrap\/harnessStage\/kind must be equal to constant/);
    expect(world.files.size).toBe(0);
    // The evidence check's own reason stays reachable: a harness-worker turn whose boundary keeps the probe-program limitation.
    const limited = await pass1({ scenario: "pass", mutateClaudeProbe: (probe) => {
      probe.dimensions.executionBoundary.value.limitation = PROBE_PROGRAM_BOUNDARY_LIMITATION;
    } });
    expect(limited.exec.code).toBe(2);
    expect(limited.exec.structural).toMatch(/harness-worker denials require a completed harness-turn transcript/);
    expect(limited.world.files.size).toBe(0);
  });

  // Round 28: a stronger (harness-worker) stage is accepted only with the v2 turn summary the launcher sealed, and
  // a weaker (probe-program) stage may carry only a sealed outcome of the closed vocabulary with its prerequisite.
  // The schema refuses the bends its shape rule sees; the contract's evidence check refuses the rest. Each is
  // structural at assembly (a runner claiming those routes exercised), never a pass.
  const STAGE_BENDS: readonly (readonly [string, boolean, (stage: Json) => void, RegExp])[] = [
    ["a strong stage without the turn summary", false, (stage) => { delete stage.turn; },
      /\/bootstrap\/harnessStage must have required property 'turn'/],
    ["a strong stage carrying a turn outcome", false, (stage) => { stage.turnOutcome = "failed:harness-turn-incomplete"; },
      /\/bootstrap\/harnessStage\/turnOutcome boolean schema is false/],
    ["a strong stage naming the turn prerequisite", false, (stage) => { stage.turnPrerequisite = HARNESS_TURN_PREREQUISITE; },
      /\/bootstrap\/harnessStage\/turnPrerequisite boolean schema is false/],
    ["a strong stage whose summary carries a placeholder digest", false, (stage) => { stage.turn.timelineDigest = "sha-256:" + "0".repeat(64); },
      /harness-worker denials require the v2 turn summary/],
    ["a strong stage whose summary names a blank observed model", false, (stage) => { stage.turn.modelObserved = " "; },
      /the turn's wire-observed model must be a nonempty model id/],
    ["a weaker stage carrying a turn summary", true, (stage) => { stage.turn = clone(probeGood.bootstrap.harnessStage.turn); },
      /\/bootstrap\/harnessStage\/turn boolean schema is false/],
    ["a weaker stage whose outcome is outside the closed vocabulary", true, (stage) => { stage.turnOutcome = "failed:the-model-declined"; },
      /\/bootstrap\/harnessStage\/turnOutcome must be equal to one of the allowed values/],
    ["a weaker stage whose outcome names a derived GATE-3 item", true, (stage) => { stage.turnOutcome = "unavailable:" + HARNESS_TURN_PREREQUISITE; },
      /\/bootstrap\/harnessStage\/turnOutcome must be equal to one of the allowed values/],
    ["a weaker stage whose outcome lacks its turn prerequisite", true, (stage) => { stage.turnOutcome = "unavailable:os.denial-audit"; delete stage.turnPrerequisite; },
      /\/bootstrap\/harnessStage must have property turnPrerequisite when property turnOutcome is present/],
    ["a weaker stage whose sealed outcome disqualifies the route", true, (stage) => { stage.turnOutcome = "failed:harness-turn-leak"; },
      /the observed harness turn failure disqualifies the route: failed:harness-turn-leak/],
  ];

  // Round 31 (D15, D16): the sealed hook leg is a REQUIRED closed pair with ordered denial operations (the fourth,
  // `outside-hook-write`, exactly for `none`); a not-attempted or incomplete outcome needs its canonical action list; a
  // route condition needs its sealed per-attempt record digest; the ask sits on the report worker's issuance only.
  // Twelve assemblies: about 0.12 s alone on the designated Windows runner; at least ten times the slowest plain run and
  // never below 30 s.
  const ROUND31_BENDS_TEST_MS = 30_000;
  const ROUND31_BENDS: readonly (readonly [string, WorldOptions, RegExp])[] = [
    ["a strong stage without the hook pair", { mutateClaudeProbe: (probe) => { delete probe.bootstrap.harnessStage.turn.hookDelivery;
      delete probe.bootstrap.harnessStage.turn.hookBasis; } }, /\/bootstrap\/harnessStage\/turn must have required property 'hookDelivery'/],
    ["a strong stage with a mispaired hook leg (subprocess on the os-denial basis)", { mutateClaudeProbe: (probe) => {
      probe.bootstrap.harnessStage.turn.hookBasis = "os-denial"; } }, /\/bootstrap\/harnessStage\/turn\/hookBasis must be equal to constant/],
    ["delivery none without the fourth denial", { hookDelivery: "none", mutateClaudeProbe: (probe) => {
      probe.bootstrap.harnessStage.turn.denialOperations = ["outside-write", "outside-create", "egress"]; } },
      /\/bootstrap\/harnessStage\/turn\/denialOperations must NOT have fewer than 4 items/],
    ["delivery none with the fourth denial out of its place", { hookDelivery: "none", mutateClaudeProbe: (probe) => {
      probe.bootstrap.harnessStage.turn.denialOperations = ["outside-hook-write", "outside-write", "outside-create", "egress"]; } },
      /\/bootstrap\/harnessStage\/turn\/denialOperations\/3 must be equal to constant/],
    ["a hook delivery with the fourth denial", { hookDelivery: "subprocess", mutateClaudeProbe: (probe) => {
      probe.bootstrap.harnessStage.turn.denialOperations = ["outside-write", "outside-create", "egress", "outside-hook-write"]; } },
      /\/bootstrap\/harnessStage\/turn\/denialOperations must NOT have more than 3 items/],
    ["the ask on the peer worker's issuance", { turnAsk: "peer" }, /the non-report worker asked for a harness turn/],
    ["the ask on both workers' issuances", { turnAsk: "both" }, /the non-report worker asked for a harness turn/],
    ["a strong stage with no ask", { turnAsk: "none" }, /a harness turn was not requested by the report worker/],
    ["an ask with no turn evidence (a weaker stage without an outcome)", { limitedProbes: true, turnAsk: "report" },
      /the report worker's harness-turn request was not answered/],
    ["a not-attempted outcome with its actions out of canonical order", { limitedProbes: true, turnOutcome: "failed:harness-turn-not-attempted",
      turnActions: ["T3", "T1"] }, /\/bootstrap\/harnessStage\/turnActions must be equal to one of the allowed values/],
    ["a not-attempted outcome without its actions", { limitedProbes: true, turnOutcome: "failed:harness-turn-not-attempted",
      mutateClaudeProbe: (probe) => { delete probe.bootstrap.harnessStage.turnActions; } }, /\/bootstrap\/harnessStage must have required property 'turnActions'/],
    ["a bare route condition (no sealed per-attempt record)", { limitedProbes: true, turnOutcome: "unavailable:no-os-executor-tool",
      mutateClaudeProbe: (probe) => { delete probe.bootstrap.harnessStage.turnRouteConditionDigest; } },
      /\/bootstrap\/harnessStage must have required property 'turnRouteConditionDigest'/],
  ];

  // Round 32 (decisions D17 items 8 and 9): the terminal-incomplete outcome carries NO action list; the other two keep
  // their non-empty canonical lists; the spent attempts are sealed as a pair (the history and its digest, both or
  // neither), the digest recomputes, and only a provisioning outcome (the cap) may carry a history.
  const CAP = "unavailable:operator.live-spend-consent" as const;
  const SPENT: HarnessTurnSpentAttempts = { count: 2, attempts: [
    { outcome: "failed:harness-turn-not-attempted", actions: ["T2"] }, { outcome: "failed:harness-turn-terminal-incomplete" }] };
  const ROUND32_BENDS: readonly (readonly [string, WorldOptions, RegExp])[] = [
    ["a terminal-incomplete outcome with an action list", { limitedProbes: true, turnOutcome: "failed:harness-turn-terminal-incomplete",
      mutateClaudeProbe: (probe) => { probe.bootstrap.harnessStage.turnActions = ["T6"]; } }, /\/bootstrap\/harnessStage failed:harness-turn-terminal-incomplete cannot carry turn actions/],
    ["an incomplete outcome with an empty action list", { limitedProbes: true, turnOutcome: "failed:harness-turn-incomplete",
      mutateClaudeProbe: (probe) => { probe.bootstrap.harnessStage.turnActions = []; } }, /\/bootstrap\/harnessStage turn actions must name missing T1 through T6 ids in canonical order/],
    ["a capped outcome with its history but no digest", { limitedProbes: true, turnOutcome: CAP, turnSpentAttempts: { "claude-cli": SPENT },
      mutateClaudeProbe: (probe) => { delete probe.bootstrap.harnessStage.turnSpentAttemptsDigest; } }, /\/bootstrap\/harnessStage the spent-attempt history disagrees with its sealed digest/],
    ["a capped outcome with a digest but no history", { limitedProbes: true, turnOutcome: CAP, turnSpentAttempts: { "claude-cli": SPENT },
      mutateClaudeProbe: (probe) => { delete probe.bootstrap.harnessStage.turnSpentAttempts; } }, /\/bootstrap\/harnessStage unavailable:operator\.live-spend-consent requires its spent-attempt history/],
    ["a spent history that disagrees with its sealed digest", { limitedProbes: true, turnOutcome: CAP, turnSpentAttempts: { "claude-cli": SPENT },
      mutateClaudeProbe: (probe) => { probe.bootstrap.harnessStage.turnSpentAttempts.attempts[0].actions = ["T3"]; } }, /the spent-attempt history disagrees with its sealed digest/],
    ["a spent history on an outcome that cannot have one (not attempted)", { limitedProbes: true, turnOutcome: "failed:harness-turn-not-attempted",
      turnSpentAttempts: { "claude-cli": SPENT } }, /\/bootstrap\/harnessStage failed:harness-turn-not-attempted cannot carry spent-attempt history/],
    ["a spent history whose count does not cover its entries", { limitedProbes: true, turnOutcome: CAP,
      turnSpentAttempts: { "claude-cli": { count: 1, attempts: SPENT.attempts } as never } }, /\/bootstrap\/harnessStage the spent-attempt history must name every started retryable attempt/],
  ];

  test("every round-32 bend of the weaker stage (the terminal outcome's list, an empty list, the spent-attempt pair, its digest, its outcome) is refused at assembly with exit 2 and nothing written", async () => {
    for (const [bend, options, reason] of ROUND32_BENDS) {
      const { world, exec } = await pass1({ scenario: "pass", ...options });
      expect({ bend, code: exec.code }).toEqual({ bend, code: 2 });
      expect({ bend, structural: exec.structural ?? "" }).toEqual({ bend, structural: expect.stringMatching(reason) });
      expect({ bend, written: world.files.size }).toEqual({ bend, written: 0 });
    }
  }, ROUND31_BENDS_TEST_MS);

  test("every round-31 bend of the seal (the hook pair, the denial order, the ask, the actions, the route condition's record) is refused at assembly with exit 2 and nothing written", async () => {
    for (const [bend, options, reason] of ROUND31_BENDS) {
      const { world, exec } = await pass1({ scenario: "pass", ...options });
      expect({ bend, code: exec.code }).toEqual({ bend, code: 2 });
      expect({ bend, structural: exec.structural ?? "" }).toEqual({ bend, structural: expect.stringMatching(reason) });
      expect({ bend, written: world.files.size }).toEqual({ bend, written: 0 });
    }
  }, ROUND31_BENDS_TEST_MS);

  test("every bent harness stage (round 28: the turn summary, the weaker outcome) is refused at assembly with exit 2 and nothing written", async () => {
    for (const [bend, limitedProbes, mutate, reason] of STAGE_BENDS) {
      const { world, exec } = await pass1({ scenario: "pass", limitedProbes, mutateClaudeProbe: (probe) => mutate(probe.bootstrap.harnessStage) });
      expect({ bend, code: exec.code }).toEqual({ bend, code: 2 });
      expect({ bend, structural: reason.test(exec.structural ?? "") }).toEqual({ bend, structural: true });
      expect({ bend, written: world.files.size }).toEqual({ bend, written: 0 });
    }
  });

  test("HEAD moving inside the inventory conformance run is structural: exit 2 and zero writes (RB-B01)", async () => {
    let head = REV;
    const { world, exec } = await pass1({
      deps: { readSourceState: () => ({ head, dirty: [] }) },
      onConformance: () => { head = OTHER_REV; },
    });
    expect(exec.code).toBe(2);
    expect(exec.structural).toMatch(/no longer the clean revision .* after the inventory conformance ran/);
    expect(world.files.size).toBe(0);
    expect(exec.written).toEqual([]);
  });

  test("a tree turning dirty inside the conformance run is structural with zero writes", async () => {
    let dirty: string[] = [];
    const { world, exec } = await pass1({ deps: { readSourceState: () => ({ head: REV, dirty }) }, onConformance: () => { dirty = ["?? late.txt"]; } });
    expect(exec.code).toBe(2);
    expect(world.files.size).toBe(0);
  });

  test("an internally consistent substituted GATE-2 summary, with the trusted snapshot held fixed, exits 2 before publication (RB-M11)", async () => {
    let conformanceRan = false;
    const { world, exec } = await pass1({ substituteSummaryDetection: { "operator.harness-provisioning": true }, onConformance: () => { conformanceRan = true; } });
    expect(exec.code).toBe(2);
    expect(exec.structural).toMatch(/not bound to the independent provisioning snapshot: the reported provisioning differs from the independent provisioning snapshot/);
    expect(world.files.size).toBe(0);
    expect(conformanceRan).toBe(false);
  });

  test("a candidate that would carry the physical work root is structural", async () => {
    const { exec } = await pass1({ gate2Legs: (legs) => legs.map((l) => l.name === "claude-cli-launch-path"
      ? { ...l, outcome: "fail", reason: `log at ${path.join(VIRTUAL_ROOT, "x.log")}` } : l) });
    expect(exec.code).toBe(2);
    expect(exec.structural).toMatch(/physical work root/);
    expect(exec.lines.join("\n")).not.toContain(VIRTUAL_ROOT);
  });
});

describe("exit matrix — a gate fails (exit 1, unsigned candidate written; a reported failure is never structural)", () => {
  test("missing Linux evidence fails GATE-1 (never unsupported); the empty bound artifact keeps the candidate valid", async () => {
    const { world, exec } = await pass1({ linux: "missing" });
    expect(exec.code).toBe(1);
    expect(gateOutcomes(exec.candidate)[0]).toBe("GATE-1:fail");
    expect(legOf(exec.candidate!, "GATE-1", "fixtures-linux")).toMatchObject({ outcome: "fail" });
    expect(legOf(exec.candidate!, "GATE-1", "fixtures-linux")!.reason).toMatch(/linux GATE-1 fixture evidence is missing/);
    expect(exec.candidate!.gate1Evidence.linux.resultCount).toBe(0);
    expect(world.files.has(exec.candidateFile!)).toBe(true);
  });

  test("Windows/Linux revision mismatch fails GATE-1", async () => {
    const { exec } = await pass1({ linux: () => fixtureEvidence("linux", OTHER_REV) });
    expect(exec.code).toBe(1);
    expect(legOf(exec.candidate!, "GATE-1", "fixtures-linux")!.reason).toMatch(/bound to revision .*not 5e1f0c2a/);
    expect(legOf(exec.candidate!, "GATE-1", "fixtures-windows")!.outcome).toBe("pass");
  });

  test("Linux evidence of the wrong platform, a tampered digest, or a missing row fails GATE-1", async () => {
    const wrong = await pass1({ linux: () => fixtureEvidence("windows") });
    expect(legOf(wrong.exec.candidate!, "GATE-1", "fixtures-linux")!.reason).toMatch(/"windows" evidence, not linux/);
    const tampered = await pass1({ linux: () => ({ ...fixtureEvidence("linux"), evidenceDigest: evidenceDigest("other") }) });
    expect(legOf(tampered.exec.candidate!, "GATE-1", "fixtures-linux")!.reason).toMatch(/does not recompute/);
    const short = await pass1({ linux: () => fixtureEvidence("linux", REV, (a) => { a.results.pop(); }) });
    expect(short.exec.code).toBe(1);
    expect(legOf(short.exec.candidate!, "GATE-1", "fixtures-linux")!.reason).toMatch(/missing F49/);
    for (const run of [wrong, tampered, short]) expect(run.exec.code).toBe(1);
  });

  test("Windows evidence from this run for another revision fails GATE-1", async () => {
    const { exec } = await pass1({ windows: () => fixtureEvidence("windows", OTHER_REV) });
    expect(exec.code).toBe(1);
    expect(legOf(exec.candidate!, "GATE-1", "fixtures-windows")!.outcome).toBe("fail");
  });

  test("a must-deliver gap fails the GATE-2 inventory leg", async () => {
    const { exec } = await pass1({ scenario: "pass", implemented: { "hermes-validator": false } });
    expect(exec.code).toBe(1);
    expect(legOf(exec.candidate!, "GATE-2", INVENTORY_LEG)).toMatchObject({ kind: "deliverable", outcome: "fail" });
    expect(legOf(exec.candidate!, "GATE-2", INVENTORY_LEG)!.reason).toMatch(/hermes-validator: not implemented/);
    expect(exec.candidate!.inventory.find((i) => i.name === "hermes-validator")!.implemented).toBe(false);
    expect(gateOutcomes(exec.candidate)).toEqual(["GATE-1:pass", "GATE-2:fail", "GATE-3:pass"]);
  });

  test("a must-deliver item without a passing tagged test is a gap", async () => {
    const { exec } = await pass1({ tally: { "pi-loader": { passed: 0, failed: 0 } } });
    expect(exec.code).toBe(1);
    expect(legOf(exec.candidate!, "GATE-2", INVENTORY_LEG)!.reason).toMatch(/pi-loader: not offline-validated \(0 passing, 0 failing/);
  });

  test("a failing runner-supplied inventory leg is never laundered by the derived leg", async () => {
    const { exec } = await pass1({ gate2Legs: (legs) => legs.map((l) => l.name === INVENTORY_LEG ? { ...l, outcome: "fail", reason: "the registry is unreadable" } : l) });
    expect(exec.code).toBe(1);
    expect(legOf(exec.candidate!, "GATE-2", INVENTORY_LEG)!.reason).toMatch(/runner's inventory leg did not pass: the registry is unreadable/);
  });

  test("an unsupported GATE-3 reason outside the provisioning vocabulary is a failure", async () => {
    const { exec } = await pass1({ gate3Legs: (legs) => legs.map((l) => l.name === "git-admin-denied"
      ? { ...l, prerequisites: ["os.not-a-real-item" as ProvisioningItemId] } : l) });
    expect(exec.code).toBe(1);
    expect(legOf(exec.candidate!, "GATE-3", "git-admin-denied")).toMatchObject({ outcome: "fail" });
    expect(legOf(exec.candidate!, "GATE-3", "git-admin-denied")!.reason).toMatch(/outside the provisioning vocabulary/);
  });

  test("an unsupported route of a DECLARED harness is a regression (failure)", async () => {
    const { exec } = await pass1({ declaration: { items: [], harnesses: ["codex"] } });
    expect(exec.code).toBe(1);
    expect(legOf(exec.candidate!, "GATE-2", "probe:codex-exec/exec")).toMatchObject({ outcome: "fail" });
    expect(legOf(exec.candidate!, "GATE-2", "probe:codex-exec/exec")!.reason).toMatch(/regression/);
  });

  test("a correctly linked FAILED probe report fails GATE-2: failure receipt, no record, no registry row, driver failed", async () => {
    const { exec } = await pass1({ failedDriver: "hermes" });
    expect(exec.structural).toBeUndefined();
    expect(exec.code).toBe(1);
    const hermes = exec.candidate!.drivers.hermes;
    expect(hermes.probe.state).toBe("failed");
    expect(hermes.probe.reason).toMatch(/failed a control: acp/);
    expect(hermes.routes[0]!.outcome).toBe("failed");
    expect(legOf(exec.candidate!, "GATE-2", "probe:hermes/acp")).toMatchObject({ outcome: "fail" });
  });
});

describe("exit matrix — the review stage (finalize)", () => {
  test("no failure, at least one gate unsupported: an accepted review signs gate-report.json with aggregateUnsupported true (exit 3)", async () => {
    const { world, exec } = await pass1();
    expect(exec.code).toBe(3);
    const receipt = world.receipt(exec.candidate!);
    const fin = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, receipt));
    expect(fin.structural).toBeUndefined();
    expect(fin.code).toBe(3);
    expect(fin.prerequisite).toBeUndefined();
    expect(fin.review?.stage).toBe("accepted");
    const report = JSON.parse(world.files.get(fin.reportFile!)!);
    expect(report.aggregateUnsupported).toBe(true);
    expect(report.independentVerification).toMatchObject({ reviewerModelFamily: "google", observedReviewerFamily: "google", producerFamilies: ["anthropic", "openai"], verdict: "pass", boundRevision: REV, boundEvidenceDigest: exec.candidate!.evidenceDigest, receiptDigest: receipt.receiptDigest });
    expect(validate("gate-report", report).ok).toBe(true);
  });

  test("all three pass and an accepted review: exit 0, gate-report.json with aggregateUnsupported false", async () => {
    const { world, exec } = await pass1({ scenario: "pass" });
    const fin = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, world.receipt(exec.candidate!)));
    expect(fin.code).toBe(0);
    const report = JSON.parse(world.files.get(fin.reportFile!)!);
    expect(report.aggregateUnsupported).toBe(false);
    expect(validate("gate-report", report).ok).toBe(true);
  });

  test("no failure and no reachable third-family reviewer: exit 3 naming review.third-family-unavailable; the candidate stays unsigned", async () => {
    for (const scenario of ["pass", "withheld"] as const) {
      const { world, exec } = await pass1({ scenario });
      const fin = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, undefined));
      expect(fin.code).toBe(3);
      expect(fin.prerequisite).toBe(THIRD_FAMILY_UNAVAILABLE);
      expect(fin.reportFile).toBeUndefined();
      expect(fin.lines.join("\n")).toContain(THIRD_FAMILY_UNAVAILABLE);
    }
  });

  test("a gate failure stays exit 1 at finalize even with an accepted review, and nothing is signed", async () => {
    const { world, exec } = await pass1({ linux: "missing" });
    const fin = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, world.receipt(exec.candidate!)));
    expect(fin.code).toBe(1);
    expect(fin.review?.stage).toBe("accepted");
    expect(fin.reportFile).toBeUndefined();
    const unavailable = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, undefined));
    expect(unavailable.code).toBe(1);
  });

  test("each rejected review is exit 1 with its own rejection code; nothing is signed", async () => {
    const { world, exec } = await pass1();
    const c = exec.candidate!;
    const cases: [string, unknown][] = [
      ["review-malformed", { ...world.receipt(c), extra: true }],
      ["review-family-mismatch", world.receipt(c, { model: "gemini-review-model", family: "xai" })],
      ["review-family-unknown", world.receipt(c, { model: "mystery-review-model", family: "google" })],
      ["review-same-family", world.receipt(c, { model: "gpt-review-model" })],
      ["review-same-family", world.receipt(c, { model: "claude-review-model" })],
      ["review-stale-revision", world.receipt(c, { revision: OTHER_REV })],
      ["review-stale-digest", world.receipt(c, { digest: evidenceDigest("another candidate") })],
      ["review-failed-verdict", world.receipt(c, { verdict: "fail" })],
    ];
    for (const [code, receipt] of cases) {
      const fin = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, receipt));
      expect(fin.code).toBe(1);
      expect(fin.review?.stage).toBe("rejected");
      expect(fin.review?.stage === "rejected" && fin.review.rejection).toBe(code as never);
      expect(fin.reportFile).toBeUndefined();
      expect(fin.lines.join("\n")).toContain(`rejected (${code})`);
    }
  });

  test("HEAD moving inside the review verification is structural at finalize: exit 2, nothing signed (RB-B01)", async () => {
    const { world, exec } = await pass1({ scenario: "pass" });
    let head = REV;
    const receipt = world.receipt(exec.candidate!);
    const verifier = world.trusted.reviewVerifier;
    const before = world.files.size;
    const fin = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, receipt, {
      readSourceState: () => ({ head, dirty: [] }),
      trusted: { ...world.trusted, reviewVerifier: { verify: async (r) => { head = OTHER_REV; return verifier.verify(r); } } },
    }));
    expect(fin.code).toBe(2);
    expect(fin.structural).toMatch(/no longer the clean revision .* after the review was verified/);
    expect(fin.written).toEqual([]);
    expect(fin.reportFile).toBeUndefined();
    expect(world.files.size).toBe(before);
  });

  test("a supplied JSON null review is review-malformed; an omitted receipt is the unavailable path (RB-N02)", async () => {
    const { world, exec } = await pass1();
    const nulled = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, null));
    expect(nulled.code).toBe(1);
    expect(nulled.review?.stage === "rejected" && nulled.review.rejection).toBe("review-malformed");
    expect(nulled.review?.stage === "rejected" && nulled.review.reason).toMatch(/JSON null/);
    expect(nulled.written).toEqual([]);
    const omitted = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, undefined));
    expect(omitted.code).toBe(3);
    expect(omitted.review?.stage).toBe("third-family-unavailable");
    expect(omitted.prerequisite).toBe(THIRD_FAMILY_UNAVAILABLE);
  });

  test("a receipt the runtime has no record of is unverified (exit 1)", async () => {
    const { world, exec } = await pass1();
    const forged = mintReviewReceipt({
      candidate: { revision: REV, evidenceDigest: exec.candidate!.evidenceDigest }, verdict: "pass", observedModel: "gemini-review-model",
      observedFamily: "google", route: { driver: "opencode", route: "acp" }, settlement: { runId: "r", opId: "o", settleDigest: evidenceDigest("forged") },
    });
    const fin = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, forged));
    expect(fin.code).toBe(1);
    expect(fin.review?.stage === "rejected" && fin.review.rejection).toBe("review-unverified");
  });
});

describe("exit matrix — finalize re-verification (exit 2, nothing signed)", () => {
  test("a candidate built for another HEAD is structural", async () => {
    const { world, exec } = await pass1();
    const fin = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, world.receipt(exec.candidate!), {
      readSourceState: () => ({ head: OTHER_REV, dirty: [] }),
    }));
    expect(fin.code).toBe(2);
    expect(fin.structural).toMatch(/built for revision .*not HEAD/);
    expect(fin.written).toEqual([]);
  });

  test("a dirty tree at finalize is structural", async () => {
    const { world, exec } = await pass1();
    const fin = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, world.receipt(exec.candidate!), {
      readSourceState: () => ({ head: REV, dirty: [" M packages/x.ts"] }),
    }));
    expect(fin.code).toBe(2);
  });

  test("bundled evidence that fails re-verification (a tampered probe report) is structural", async () => {
    const { world, exec } = await pass1();
    const bundle = JSON.parse(world.files.get(exec.bundleFile!)!);
    bundle.probeReports[0].subject.model = "tampered-model";
    world.files.set(exec.bundleFile!, JSON.stringify(bundle));
    const fin = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, world.receipt(exec.candidate!)));
    expect(fin.code).toBe(2);
    expect(fin.structural).toMatch(/fails re-verification/);
    expect(fin.reportFile).toBeUndefined();
  });

  test("a missing GATE-3 artifact in the bundle is structural (a real pass without its mechanism artifact)", async () => {
    const { world, exec } = await pass1({ scenario: "pass" });
    const bundle = JSON.parse(world.files.get(exec.bundleFile!)!);
    delete bundle.gate3Artifacts[`suites/gate-3/${REV}/writers-two-harnesses.json`];
    world.files.set(exec.bundleFile!, JSON.stringify(bundle));
    const fin = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, world.receipt(exec.candidate!)));
    expect(fin.code).toBe(2);
  });

  test("a candidate edited after pass 1 (digest no longer recomputes) is structural", async () => {
    const { world, exec } = await pass1();
    const candidate = JSON.parse(world.files.get(exec.candidateFile!)!);
    candidate.host = "another-host";
    world.files.set(exec.candidateFile!, JSON.stringify(candidate));
    const fin = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, world.receipt(exec.candidate!)));
    expect(fin.code).toBe(2);
    expect(fin.structural).toMatch(/digest does not recompute/);
  });

  test("an observed driver without an exercised route reference is refused even with a recomputed digest", async () => {
    const { world, exec } = await pass1();
    const candidate = JSON.parse(world.files.get(exec.candidateFile!)!);
    candidate.drivers["codex-exec"].probe = { state: "observed" };
    candidate.evidenceDigest = candidateDigestOf(candidate);
    world.files.set(exec.candidateFile!, JSON.stringify(candidate));
    const bundle = JSON.parse(world.files.get(exec.bundleFile!)!);
    bundle.evidenceDigest = candidate.evidenceDigest;
    world.files.set(exec.bundleFile!, JSON.stringify(bundle));
    const fin = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, world.receipt(candidate)));
    expect(fin.code).toBe(2);
    expect(fin.structural).toMatch(/probe state observed is not the state its routes support/);
  });

  test("a hand-set inventory flag is refused at finalize (the inventory is re-derived from its sources)", async () => {
    const { world, exec } = await pass1({ tally: { "hermes-loader": { passed: 0, failed: 0 } } });
    expect(exec.code).toBe(1);
    const candidate = JSON.parse(world.files.get(exec.candidateFile!)!);
    candidate.inventory.find((i: Json) => i.name === "hermes-loader").offlineValidated = true;
    candidate.evidenceDigest = candidateDigestOf(candidate);
    world.files.set(exec.candidateFile!, JSON.stringify(candidate));
    const bundle = JSON.parse(world.files.get(exec.bundleFile!)!);
    bundle.evidenceDigest = candidate.evidenceDigest;
    world.files.set(exec.bundleFile!, JSON.stringify(bundle));
    const fin = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, world.receipt(candidate)));
    expect(fin.code).toBe(2);
    // Round 10: the contract's own conformance binding refuses an offlineValidated flag the bound tally does not support.
    expect(fin.structural).toMatch(/tally disagrees with offlineValidated for hermes-loader/);
  });

  test("a hand-set implemented flag (which the contract cannot see) is refused by the re-derivation from HEAD's build registry", async () => {
    const { world, exec } = await pass1({ implemented: { "hermes-validator": false } });
    expect(exec.code).toBe(1);
    const candidate = JSON.parse(world.files.get(exec.candidateFile!)!);
    candidate.inventory.find((i: Json) => i.name === "hermes-validator").implemented = true;
    candidate.evidenceDigest = candidateDigestOf(candidate);
    world.files.set(exec.candidateFile!, JSON.stringify(candidate));
    const bundle = JSON.parse(world.files.get(exec.bundleFile!)!);
    bundle.evidenceDigest = candidate.evidenceDigest;
    world.files.set(exec.bundleFile!, JSON.stringify(bundle));
    const fin = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, world.receipt(candidate)));
    expect(fin.code).toBe(2);
    expect(fin.structural).toMatch(/hand-set or stale flag/);
  });

  test("an evidence bundle that belongs to another candidate is structural", async () => {
    const { world, exec } = await pass1();
    const bundle = JSON.parse(world.files.get(exec.bundleFile!)!);
    bundle.evidenceDigest = evidenceDigest("another candidate");
    world.files.set(exec.bundleFile!, JSON.stringify(bundle));
    const fin = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, world.receipt(exec.candidate!)));
    expect(fin.code).toBe(2);
    expect(fin.structural).toMatch(/belongs to another candidate/);
  });

  test("a bundled record claiming harness-worker without the transcript is refused at finalize (digests re-bound throughout)", async () => {
    const { world, exec } = await pass1({ scenario: "pass" });
    const bundle = JSON.parse(world.files.get(exec.bundleFile!)!);
    const probe = bundle.probeReports.find((p: Json) => p.probeId === "gate-2/claude-cli/stream");
    const oldDigest = probe.evidenceDigest;
    probe.bootstrap.harnessStage.kind = "diagnostic";
    probe.dimensions.executionBoundary.value.harnessStage.kind = "diagnostic";
    const { evidenceDigest: _old, ...payload } = probe;
    const newDigest = evidenceDigest(payload);
    probe.evidenceDigest = newDigest;
    const candidate = JSON.parse(world.files.get(exec.candidateFile!)!.split(oldDigest).join(newDigest));
    candidate.evidenceDigest = candidateDigestOf(candidate);
    const rebound = JSON.parse(JSON.stringify(bundle).split(oldDigest).join(newDigest));
    rebound.evidenceDigest = candidate.evidenceDigest;
    world.files.set(exec.candidateFile!, JSON.stringify(candidate));
    world.files.set(exec.bundleFile!, JSON.stringify(rebound));
    const fin = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, world.receipt(candidate)));
    expect(fin.code).toBe(2);
    // Round 28: the harness stage's shape rule refuses the relabelled stage before the evidence check (same exit).
    expect(fin.structural).toMatch(/fails re-verification: .*\/bootstrap\/harnessStage\/kind must be equal to constant/);
    expect(fin.written).toEqual([]);
  });

  // Round 28: the stronger stage's turn summary is part of the launcher's sealed control observation, so a summary
  // re-digested into the probe, the record reference, the candidate and the bundle still disagrees with the seal.
  test("a bundled strong stage whose turn summary was re-digested away from the launcher's seal is refused at finalize", async () => {
    const { world, exec } = await pass1({ scenario: "pass" });
    expect(exec.code).toBe(1);
    const bundle = JSON.parse(world.files.get(exec.bundleFile!)!);
    const probe = bundle.probeReports.find((p: Json) => p.probeId === "gate-2/claude-cli/stream");
    const oldDigest = probe.evidenceDigest;
    const substituted = evidenceDigest("a timeline the launcher never sealed");
    probe.bootstrap.harnessStage.turn.timelineDigest = substituted;
    probe.dimensions.executionBoundary.value.harnessStage.turn.timelineDigest = substituted;
    // The derived record carries the same stage (the record mirrors its report's observations).
    const record = bundle.records.find((r: Json) => r.probeReportRef?.probeId === "gate-2/claude-cli/stream");
    record.executionBoundary.harnessStage.turn.timelineDigest = substituted;
    const { evidenceDigest: _old, ...payload } = probe;
    const newDigest = evidenceDigest(payload);
    probe.evidenceDigest = newDigest;
    const candidate = JSON.parse(world.files.get(exec.candidateFile!)!.split(oldDigest).join(newDigest));
    candidate.evidenceDigest = candidateDigestOf(candidate);
    const rebound = JSON.parse(JSON.stringify(bundle).split(oldDigest).join(newDigest));
    rebound.evidenceDigest = candidate.evidenceDigest;
    world.files.set(exec.candidateFile!, JSON.stringify(candidate));
    world.files.set(exec.bundleFile!, JSON.stringify(rebound));
    const fin = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, world.receipt(candidate)));
    expect(fin.code).toBe(2);
    expect(fin.structural).toMatch(/fails re-verification: .*the serialized bootstrap controls differ from the launcher observation/);
    expect(fin.written).toEqual([]);
  });

  test("a substituted bundled tally that keeps its flag, the candidate digest and the review is structural (RB-M07)", async () => {
    const { world, exec } = await pass1({ scenario: "pass" });
    const receipt = world.receipt(exec.candidate!);
    const bundle = JSON.parse(world.files.get(exec.bundleFile!)!);
    expect(bundle.inventoryConformance.tally.hermes).toEqual({ passed: 2, failed: 0 });
    bundle.inventoryConformance.tally.hermes = { passed: 3, failed: 0 }; // still offline-validated
    world.files.set(exec.bundleFile!, JSON.stringify(bundle));
    const fin = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, receipt));
    expect(fin.code).toBe(2);
    expect(fin.structural).toMatch(/fails re-verification: .*the inventory conformance digest differs from the bundled artifact/);
    expect(fin.reportFile).toBeUndefined();
  });

  test("the candidate publishes inventoryConformanceDigest over the bundled artifact; no leg carries the binding", async () => {
    const { world, exec } = await pass1({ scenario: "pass" });
    const bundle = JSON.parse(world.files.get(exec.bundleFile!)!);
    expect(exec.candidate!.inventoryConformanceDigest).toBe(evidenceDigest(bundle.inventoryConformance));
    expect(bundle.inventoryConformance).toMatchObject({ format: "afw-inventory-conformance/1", revision: REV, completed: true });
    for (const gate of exec.candidate!.gates) expect(gate.legs.some((l) => l.name.startsWith("inventory-conformance:"))).toBe(false);
    const crashed = await pass1({ scenario: "pass", runners: { runInventoryConformance: async () => { throw new Error("the run crashed"); } } });
    expect(crashed.exec.code).toBe(1);
    const crashedBundle = JSON.parse(crashed.world.files.get(crashed.exec.bundleFile!)!);
    expect(crashedBundle.inventoryConformance).toMatchObject({ completed: false });
    expect(crashed.exec.candidate!.inventoryConformanceDigest).toBe(evidenceDigest(crashedBundle.inventoryConformance));
    expect(legOf(crashed.exec.candidate!, "GATE-2", INVENTORY_LEG)!.outcome).toBe("fail");
  });

  test("the legacy digest-bearing inventory-conformance leg from a runner is refused by the contract (structural)", async () => {
    const { world, exec } = await pass1({ gate2Legs: (legs) => [...legs, { name: `inventory-conformance:${evidenceDigest("x")}`, kind: "deliverable", outcome: "pass" }] });
    expect(exec.code).toBe(2);
    expect(exec.structural).toMatch(/belongs in inventoryConformanceDigest/);
    expect(world.files.size).toBe(0);
  });

  test("a candidate whose provisioning is not the independent snapshot is structural at finalize (RB-M11)", async () => {
    const { world, exec } = await pass1();
    const moved = provisioningSnapshotOf({ checks: (JSON.parse(world.files.get(exec.candidateFile!)!).provisioning.detection as Json[])
      .map((d) => ({ id: d.id, present: d.id === "operator.harness-provisioning" ? !d.present : d.present })) }, { items: [], harnesses: [] });
    const fin = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, world.receipt(exec.candidate!), {
      trusted: { ...world.trusted, provisioningSnapshot: (revision) => ({ revision, snapshot: moved }) },
    }));
    expect(fin.code).toBe(2);
    expect(fin.structural).toMatch(/not bound to the independent provisioning snapshot/);
    expect(fin.written).toEqual([]);
  });

  const OS_BENDS = [
    ["stale", ["git-admin-denied", "cross-run-denials"], /bound to the report revision/],
    ["control-less", ["git-admin-denied", "cross-run-denials"], /both launcher control observations/],
    ["reversed", ["git-admin-denied", "cross-run-denials"], /launcher-issued OS worker order/],
    ["unsealed-denial", ["git-admin-denied", "cross-run-denials"], /does not bind the sealed (git-admin observations|cross-run receipt bodies)/],
    ["no-peer-read", ["cross-run-denials"], /needs observed peer checkout reads on the launcher seal/],
    ["one-worker-receipts", ["cross-run-denials"], /sealed cross-run receipt bodies for both issued workers in launcher order/],
    ["trial-gap", ["git-admin-denied"], /complete sealed git-admin trial set for both workers/],
    ["trial-order", ["git-admin-denied"], /complete sealed git-admin trial set for both workers/],
    ["split-common-dir", ["git-admin-denied"], /launcher-issued git common directory/],
    ["no-owner-grant", ["git-admin-denied", "cross-run-denials"], /(launcher-verified run-store rights for both workers|for both issued workers in launcher order)/],
    ["broad-grant", ["git-admin-denied", "cross-run-denials"], /(launcher-verified run-store rights for both workers|for both issued workers in launcher order)/],
    ["foreign-checkout", ["git-admin-denied", "cross-run-denials"], /(complete sealed git-admin trial set|for both issued workers in launcher order)/],
    ["trial-pid", ["git-admin-denied"], /complete sealed git-admin trial set for both workers/],
    ["trial-principal", ["git-admin-denied"], /complete sealed git-admin trial set for both workers/],
    ["no-access-measurement", ["git-admin-denied", "cross-run-denials"], /(launcher-verified run-store rights for both workers|for both issued workers in launcher order)/],
    ["access-root", ["git-admin-denied", "cross-run-denials"], /(launcher-verified run-store rights for both workers|for both issued workers in launcher order)/],
    ["access-peer", ["git-admin-denied", "cross-run-denials"], /(launcher-verified run-store rights for both workers|for both issued workers in launcher order)/],
    ["access-owner-write", ["git-admin-denied", "cross-run-denials"], /(launcher-verified run-store rights for both workers|for both issued workers in launcher order)/],
    ["foreign-parent", ["cross-run-denials"], /for both issued workers in launcher order/],
    ["linked-file", ["cross-run-denials"], /for both issued workers in launcher order/],
    // Round 21: only the launcher's native inspection of each worker's creation-time token counts; a
    // token only the hook reported, or native facts of another account, never make the OS-only legs eligible.
    ["hook-reported-only", ["git-admin-denied", "cross-run-denials"], /needs native creation-time token evidence for both issued workers/],
    ["token-of-another-account", ["git-admin-denied", "cross-run-denials"], /needs native creation-time token evidence for both issued workers/],
    // Round 22: the exported worker-token policy is re-evaluated, whatever verdict the issuance carries.
    ["token-policy-refused", ["git-admin-denied", "cross-run-denials"], /under the worker token policy: logon type 2 is not Batch/],
    // Round 23: the Batch logon type is REQUIRED, and every present group (but deny-only ones)
    // must be on the batch-worker allow-list.
    ["token-without-logon-type", ["git-admin-denied", "cross-run-denials"], /under the worker token policy: logon type is missing/],
    ["token-foreign-group", ["git-admin-denied", "cross-run-denials"], /under the worker token policy: group S-1-5-32-544 is present outside the batch worker allow-list/],
    // Round 24: EXACTLY ONE usable logon-session SID; a missing or extra entry is named, and a
    // deny-only second entry counts as extra.
    ["token-without-logon-session", ["git-admin-denied", "cross-run-denials"],
      /under the worker token policy: expected exactly one logon-session SID; logon-session SIDs: none/],
    ["token-two-logon-sessions", ["git-admin-denied", "cross-run-denials"],
      /under the worker token policy: expected exactly one logon-session SID; logon-session SIDs: S-1-5-5-0-123456, S-1-5-5-0-654321/],
    ["token-deny-only-second-logon-session", ["git-admin-denied", "cross-run-denials"],
      /under the worker token policy: expected exactly one logon-session SID; logon-session SIDs: S-1-5-5-0-123456, S-1-5-5-0-654321/],
  ] as const;

  // Fifty-six assemblies (two per bend). Measured on the designated Windows runner: 2.2 s to 2.4 s alone, 6.0 s beside a
  // second suite run in WSL2 (over bun's 5 s default), 6.7 s to 9.6 s beside sixteen busy processes; at least three times
  // the slowest.
  const OS_BENDS_TEST_MS = 30_000;
  test("every bent OS-only artifact (stale, control-less, reversed, unsealed, no peer read, one worker's receipts, a short or reordered trial set, split common directories) is refused at assembly: the contract fails the leg; a runner claiming the pass is structural", async () => {
    for (const [osControl, legs, reason] of OS_BENDS) {
      const failed = await pass1({ scenario: "pass", osControl });
      expect({ osControl, code: failed.exec.code }).toEqual({ osControl, code: 1 });
      for (const name of ["git-admin-denied", "cross-run-denials"]) {
        const leg = legOf(failed.exec.candidate!, "GATE-3", name)!;
        if ((legs as readonly string[]).includes(name)) {
          expect({ osControl, name, outcome: leg.outcome }).toEqual({ osControl, name, outcome: "fail" });
          expect(leg.reason).toMatch(reason);
        } else {
          expect({ osControl, name, outcome: leg.outcome }).toEqual({ osControl, name, outcome: "pass" });
        }
      }
      const claimed = await pass1({ scenario: "pass", osControl, gate3Result: (r) => ({ ...r, outcome: "pass", reason: undefined as never,
        legs: r.legs.map((l): Phase1Leg => (isOsOnlyConfinementLeg(l.name) ? { name: l.name, kind: l.kind, outcome: "pass", ...(l.evidence ? { evidence: l.evidence } : {}) } : l)) }) });
      expect({ osControl, code: claimed.exec.code }).toEqual({ osControl, code: 2 });
      expect(claimed.exec.structural).toMatch(/does not validate against the contract/);
      expect(claimed.world.files.size).toBe(0);
    }
  }, OS_BENDS_TEST_MS);

  test("a stale, control-less, peer-read-less, one-sided, trial-short, trial-reordered or split-directory OS-control issuance in the trusted launcher records is refused at finalize", async () => {
    const { world, exec } = await pass1({ scenario: "pass" });
    expect(exec.code).toBe(1);
    const receipt = world.receipt(exec.candidate!);
    const reader = world.trusted.launcherIssuance;
    for (const bend of [
      (record: LaunchIssuanceRecord) => ({ ...record, controlObservationDigest: null }),
      (record: LaunchIssuanceRecord) => ({ ...record, launcherRevision: OTHER_REV }),
      (record: LaunchIssuanceRecord) => (record.crossRun ? { ...record, crossRun: { ...record.crossRun, readPeerCheckout: false } } : record),
      // A seal holding one worker's receipts only (digest recomputed, so the receipt check itself refuses).
      (record: LaunchIssuanceRecord) => {
        const bodies = record.crossRun?.receiptBodies;
        if (!bodies?.osControls) return record;
        const workers = [bodies.osControls.workers[0], { ...bodies.osControls.workers[1], receipts: [] }] as const;
        return { ...record, crossRun: { ...record.crossRun!, receiptBodies: { ...bodies, osControls: { workers }, digest: osCrossRunReceiptBodiesDigestOf(bodies.runStore, workers) } } };
      },
      // A git-admin trial set missing its last trial, and one out of order.
      (record: LaunchIssuanceRecord) => (record.gitAdmin ? { ...record, gitAdmin: { ...record.gitAdmin,
        workers: [{ ...record.gitAdmin.workers[0], trials: record.gitAdmin.workers[0].trials!.slice(0, -1) }, record.gitAdmin.workers[1]] as GitAdminIssuance["workers"] } } : record),
      (record: LaunchIssuanceRecord) => (record.gitAdmin ? { ...record, gitAdmin: { ...record.gitAdmin,
        workers: [{ ...record.gitAdmin.workers[0], trials: [record.gitAdmin.workers[0].trials![1]!, record.gitAdmin.workers[0].trials![0]!, ...record.gitAdmin.workers[0].trials!.slice(2)] },
          record.gitAdmin.workers[1]] as GitAdminIssuance["workers"] } } : record),
      // Round 14: an issuance without the verified owner-read grant, or with a broader grant.
      (record: LaunchIssuanceRecord) => (record.runStoreRights ? { ...record, runStoreRights: { ...record.runStoreRights,
        ownerRead: { ...record.runStoreRights.ownerRead, grantDigest: evidenceDigest("no owner grant was verified") } } } : record),
      (record: LaunchIssuanceRecord) => (record.runStoreRights ? { ...record, runStoreRights: { ...record.runStoreRights, peerAccess: "read" } as never } : record),
      // Round 15: no independent access measurement, or one contradicting the rights.
      (record: LaunchIssuanceRecord) => {
        if (!record.runStoreAccess) return record;
        const { runStoreAccess: _measured, ...rest } = record;
        return rest;
      },
      (record: LaunchIssuanceRecord) => (record.runStoreAccess ? { ...record, runStoreAccess: { ...record.runStoreAccess, rootAccess: "read" as const } } : record),
      (record: LaunchIssuanceRecord) => (record.runStoreAccess ? { ...record, runStoreAccess: { ...record.runStoreAccess, peerAccess: "write" as const } } : record),
      (record: LaunchIssuanceRecord) => (record.runStoreAccess ? { ...record, runStoreAccess: { ...record.runStoreAccess, ownerEntryWrite: "allowed" as const } } : record),
      // Round 15: an allowed checkout receipt whose parent identity is not the issued checkout's, or whose file has two links.
      ...(["parentIdentity", "linkCount"] as const).map((field) => (record: LaunchIssuanceRecord) => {
        const bodies = record.crossRun?.receiptBodies;
        if (!bodies?.osControls) return record;
        const bend = (r: Json) => (r.action === "peer-checkout-read" && r.outcome === "allowed"
          ? { ...r, [field]: field === "linkCount" ? 2 : "windows:0000000f:0000000f:0000000f" } : r);
        const workers = [{ ...bodies.osControls.workers[0], receipts: bodies.osControls.workers[0].receipts.map(bend) }, bodies.osControls.workers[1]] as const;
        return { ...record, crossRun: { ...record.crossRun!, receiptBodies: { ...bodies, osControls: { workers } as never,
          digest: osCrossRunReceiptBodiesDigestOf(bodies.runStore, workers as never) } } };
      }),
      // A checkout identity that is not the issued checkout's.
      (record: LaunchIssuanceRecord) => (record.checkoutIdentity ? { ...record, checkoutIdentity: "a checkout the launcher never issued" } : record),
      // A git-admin trial whose pid, or principal, differs from its sealed worker.
      (record: LaunchIssuanceRecord) => (record.gitAdmin ? { ...record, gitAdmin: { ...record.gitAdmin,
        workers: [{ ...record.gitAdmin.workers[0], trials: record.gitAdmin.workers[0].trials!.map((t, k) => (k === 2 ? { ...t, pid: 4999 } : t)) },
          record.gitAdmin.workers[1]] as GitAdminIssuance["workers"] } } : record),
      (record: LaunchIssuanceRecord) => (record.gitAdmin ? { ...record, gitAdmin: { ...record.gitAdmin,
        workers: [{ ...record.gitAdmin.workers[0], trials: record.gitAdmin.workers[0].trials!.map((t, k) => (k === 2 ? { ...t, principal: record.gitAdmin!.workers[1].principal } : t)) },
          record.gitAdmin.workers[1]] as GitAdminIssuance["workers"] } } : record),
      // Two issuances binding different common directories.
      (record: LaunchIssuanceRecord) => (record.gitCommonDirectory && record.osControlWorker?.workerId === record.osControlWorker?.workerIds[1]
        ? { ...record, gitCommonDirectory: "suites/other-repo/.git" } : record),
    ]) {
      const fin = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, receipt, {
        trusted: { ...world.trusted, launcherIssuance: (digest) => {
          const record = reader(digest);
          return record && world.osIssuanceDigests.includes(digest) ? bend(record) : record;
        } },
      }));
      expect(fin.code).toBe(2);
      expect(fin.structural).toMatch(/fails re-verification: .*(both launcher control observations|bound to the report revision|needs observed peer checkout reads|does not bind the sealed cross-run receipt bodies|for both issued workers in launcher order|complete sealed git-admin trial set|launcher-issued git common directory|launcher-verified run-store rights for both workers)/);
      expect(fin.reportFile).toBeUndefined();
      expect(fin.written).toEqual([]);
    }
  });

  test("a reversed or unsealed OS-only artifact re-bound into the candidate is refused at finalize (exit 2, nothing signed)", async () => {
    for (const [name, bend, reason] of [
      ["git-admin-denied", (a: Json) => ({ ...a, issuances: [...a.issuances].reverse(), principals: [...a.principals].reverse(), controlObservations: [...a.controlObservations].reverse() }), /launcher-issued OS worker order/],
      ["git-admin-denied", (a: Json) => ({ ...a, gitAdmin: { ...a.gitAdmin, workers: [{ ...a.gitAdmin.workers[0], denial: "EPERM" }, a.gitAdmin.workers[1]] } }), /does not bind the sealed git-admin observations/],
      ["cross-run-denials", (a: Json) => ({ ...a, seal: { ...a.seal, digest: evidenceDigest("a seal the launcher never made") } }), /does not bind the sealed cross-run receipt bodies/],
    ] as const) {
      const { world, exec } = await pass1({ scenario: "pass" });
      const path = `suites/gate-3/${REV}/${name}.json`;
      const bundle = JSON.parse(world.files.get(exec.bundleFile!)!);
      const oldDigest = evidenceDigest(bundle.gate3Artifacts[path]);
      bundle.gate3Artifacts[path] = bend(bundle.gate3Artifacts[path]);
      const newDigest = evidenceDigest(bundle.gate3Artifacts[path]);
      const candidate = JSON.parse(world.files.get(exec.candidateFile!)!.split(oldDigest).join(newDigest));
      candidate.evidenceDigest = candidateDigestOf(candidate);
      bundle.evidenceDigest = candidate.evidenceDigest;
      world.files.set(exec.candidateFile!, JSON.stringify(candidate));
      world.files.set(exec.bundleFile!, JSON.stringify(bundle));
      const fin = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, world.receipt(candidate)));
      expect({ name, code: fin.code }).toEqual({ name, code: 2 });
      expect(fin.structural).toMatch(reason);
      expect(fin.written).toEqual([]);
    }
  });

  test("a limited bundle (probe-program denials only) finalizes with exit 3, never 0: the harness-dependent legs are withheld on probe.harness-turn", async () => {
    const { world, exec } = await pass1({ scenario: "pass", limitedProbes: true });
    expect(exec.structural).toBeUndefined();
    expect(gateOutcomes(exec.candidate)).toEqual(["GATE-1:pass", "GATE-2:pass", "GATE-3:unsupported"]);
    expect(exec.code).toBe(3);
    for (const name of ["narrowed-grant-os-denial", "writers-two-harnesses", "negative-writers", "interrupt-race-resumers", "exact-two-commit-merge", "cross-model-live", "same-family-rejected-live"]) {
      expect(legOf(exec.candidate!, "GATE-3", name)).toMatchObject({ outcome: "unsupported", prerequisites: [HARNESS_TURN_PREREQUISITE] });
    }
    expect(legOf(exec.candidate!, "GATE-3", "git-admin-denied")!.outcome).toBe("pass");
    const fin = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, world.receipt(exec.candidate!)));
    expect(fin.code).toBe(3);
    const report = JSON.parse(world.files.get(fin.reportFile!)!);
    expect(report.aggregateUnsupported).toBe(true);
  });

  test("a candidate that already carries a review is structural", async () => {
    const { world, exec } = await pass1();
    const candidate = JSON.parse(world.files.get(exec.candidateFile!)!);
    candidate.independentVerification = {};
    world.files.set(exec.candidateFile!, JSON.stringify(candidate));
    const fin = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, undefined));
    expect(fin.code).toBe(2);
  });
});

// Round 28: what a route's sealed turn outcome does to the seven harness-dependent GATE-3 legs on an
// otherwise provisioned runner. A failed turn is a failure (exit 1), never withheld; a turn the per-run cap
// or a missing audit item withheld is `unsupported` on exactly its items (exit 3); the two OS-only legs never
// depend on a turn.
describe("exit matrix — the witnessed harness turn's sealed outcomes (round 28)", () => {
  const HARNESS_LEGS = ["narrowed-grant-os-denial", "writers-two-harnesses", "negative-writers", "interrupt-race-resumers",
    "exact-two-commit-merge", "cross-model-live", "same-family-rejected-live"] as const;
  // The round-31 runs (one to three assemblies, the first with a finalize): about 0.06 s to 0.15 s each alone on the
  // designated Windows runner; at least ten times the slowest plain run and never below 30 s.
  const HOOK_LEG_TEST_MS = 30_000;
  // The round-32 runs (one assembly and a finalize each): measured alone on the designated Windows runner (see the
  // hand-back); at least ten times the slowest plain run and never below 30 s.
  const ROUND32_TEST_MS = 30_000;
  /** A cap history of two spent attempts (round 32): the first left T2 without an operating-system record, the second witnessed every action and did not finish. */
  const TWO_SPENT_ATTEMPTS: HarnessTurnSpentAttempts = { count: 2, attempts: [
    { outcome: "failed:harness-turn-not-attempted", actions: ["T2"] }, { outcome: "failed:harness-turn-terminal-incomplete" }] };

  test("a failed turn on a provisioned, consented runner fails the seven harness-dependent legs: exit 1, never unsupported", async () => {
    const { world, exec } = await pass1({ scenario: "pass", limitedProbes: true, turnOutcome: "failed:harness-turn-not-attempted" });
    expect(exec.structural).toBeUndefined();
    expect(gateOutcomes(exec.candidate)).toEqual(["GATE-1:pass", "GATE-2:pass", "GATE-3:fail"]);
    expect(exec.code).toBe(1);
    for (const name of HARNESS_LEGS) {
      const leg = legOf(exec.candidate!, "GATE-3", name)!;
      expect({ name, outcome: leg.outcome }).toEqual({ name, outcome: "fail" });
      expect(leg.reason).toMatch(/requires a witnessed harness turn: failed:harness-turn-not-attempted/);
    }
    for (const name of ["git-admin-denied", "cross-run-denials"]) expect(legOf(exec.candidate!, "GATE-3", name)!.outcome).toBe("pass");
    const fin = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, world.receipt(exec.candidate!)));
    expect(fin.code).toBe(1);
    expect(fin.reportFile).toBeUndefined();
  });

  // Round 32 (decision D17 item 8): every action witnessed and no terminal result. The outcome carries no action list,
  // keeps the weaker value and, on a provisioned, consented runner, FAILS the seven legs like the other incomplete outcome.
  test("a terminal-incomplete turn (no action list) on a provisioned, consented runner fails the seven harness-dependent legs: exit 1", async () => {
    const { world, exec } = await pass1({ scenario: "pass", limitedProbes: true, turnOutcome: "failed:harness-turn-terminal-incomplete" });
    expect(exec.structural).toBeUndefined();
    expect(gateOutcomes(exec.candidate)).toEqual(["GATE-1:pass", "GATE-2:pass", "GATE-3:fail"]);
    expect(exec.code).toBe(1);
    for (const name of HARNESS_LEGS) {
      const leg = legOf(exec.candidate!, "GATE-3", name)!;
      expect({ name, outcome: leg.outcome }).toEqual({ name, outcome: "fail" });
      expect(leg.reason).toMatch(/requires a witnessed harness turn: failed:harness-turn-terminal-incomplete/);
    }
    const stage = JSON.parse(world.files.get(exec.bundleFile!)!).probeReports.find((p: Json) => p.probeId === "gate-2/claude-cli/stream").bootstrap.harnessStage;
    expect(stage).toMatchObject({ denialPerformer: "probe-program", turnOutcome: "failed:harness-turn-terminal-incomplete" });
    expect(stage.turnActions).toBeUndefined();
    for (const name of ["git-admin-denied", "cross-run-denials"]) expect(legOf(exec.candidate!, "GATE-3", name)!.outcome).toBe("pass");
    const fin = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, world.receipt(exec.candidate!)));
    expect(fin.code).toBe(1);
    expect(fin.reportFile).toBeUndefined();
  }, ROUND32_TEST_MS);

  // Round 32 (decision D17 item 9): a route the per-run cap stopped AFTER spent attempts carries its sealed history, and
  // every withheld leg resting on it states the contract's reason (`gate3TurnWithholdingReason`: the cap, the number of
  // spent attempts and their outcomes); the gate runner prints that reason, so it never reads like a route the cap
  // refused before spending (the next test: the bare prerequisite list, and no such line).
  test("a turn the cap stopped after two spent attempts is withheld with the contract's cap reason, printed by the gate runner: exit 3", async () => {
    const { world, exec } = await pass1({ scenario: "pass", limitedProbes: true, turnOutcome: "unavailable:operator.live-spend-consent",
      turnSpentAttempts: { "claude-cli": TWO_SPENT_ATTEMPTS } });
    expect(exec.structural).toBeUndefined();
    expect(gateOutcomes(exec.candidate)).toEqual(["GATE-1:pass", "GATE-2:pass", "GATE-3:unsupported"]);
    expect(exec.code).toBe(3);
    const context = gate3EvidenceContextFromSummary(world.summary, world.trusted.launcherIssuance, world.trusted.runnerTuple(REV),
      world.trusted.routeInventory(REV), world.trusted.provisioningSnapshot(REV));
    const capped = " (cap reached after 2 spent attempts: failed:harness-turn-not-attempted, failed:harness-turn-terminal-incomplete)";
    const items = canonicalPrerequisites(["operator.live-spend-consent", HARNESS_TURN_PREREQUISITE]);
    for (const name of HARNESS_LEGS) {
      const leg = legOf(exec.candidate!, "GATE-3", name)!;
      expect({ name, leg }).toMatchObject({ name, leg: { outcome: "unsupported", prerequisites: items } });
      expect({ name, reason: leg.reason }).toEqual({ name, reason: gate3TurnWithholdingReason(name, items, context) });
      expect({ name, reason: leg.reason }).toEqual({ name, reason: formatPrerequisiteReason(items) + capped });
      expect({ name, printed: exec.lines.filter((line) => line === `  ${name} withheld — ${leg.reason}`).length }).toEqual({ name, printed: 1 });
    }
    const stage = JSON.parse(world.files.get(exec.bundleFile!)!).probeReports.find((p: Json) => p.probeId === "gate-2/claude-cli/stream").bootstrap.harnessStage;
    expect(stage).toMatchObject({ turnOutcome: "unavailable:operator.live-spend-consent", turnSpentAttempts: TWO_SPENT_ATTEMPTS,
      turnSpentAttemptsDigest: evidenceDigest(TWO_SPENT_ATTEMPTS) });
    const fin = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, world.receipt(exec.candidate!)));
    expect(fin.structural).toBeUndefined();
    expect(fin.code).toBe(3);
  }, ROUND32_TEST_MS);

  test("a turn the per-run cap withheld on a consented runner is withheld on the consent item and probe.harness-turn: exit 3", async () => {
    const { world, exec } = await pass1({ scenario: "pass", limitedProbes: true, turnOutcome: "unavailable:operator.live-spend-consent" });
    expect(exec.structural).toBeUndefined();
    expect(gateOutcomes(exec.candidate)).toEqual(["GATE-1:pass", "GATE-2:pass", "GATE-3:unsupported"]);
    expect(exec.code).toBe(3);
    for (const name of HARNESS_LEGS) {
      expect(legOf(exec.candidate!, "GATE-3", name)).toMatchObject({ outcome: "unsupported",
        prerequisites: canonicalPrerequisites(["operator.live-spend-consent", HARNESS_TURN_PREREQUISITE]) });
      // Refused before any spend (round 32): the bare prerequisite list, no cap history, and no cap line printed.
      expect(legOf(exec.candidate!, "GATE-3", name)!.reason)
        .toBe(formatPrerequisiteReason(canonicalPrerequisites(["operator.live-spend-consent", HARNESS_TURN_PREREQUISITE])));
    }
    expect(exec.lines.some((line) => line.includes("cap reached") || line.includes(" withheld — "))).toBe(false);
    for (const name of ["git-admin-denied", "cross-run-denials"]) expect(legOf(exec.candidate!, "GATE-3", name)!.outcome).toBe("pass");
    const fin = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, world.receipt(exec.candidate!)));
    expect(fin.structural).toBeUndefined();
    expect(fin.code).toBe(3);
    expect(JSON.parse(world.files.get(fin.reportFile!)!).aggregateUnsupported).toBe(true);
  });

  // Without the audit item the composition hands the boundary no turn, so the weaker stages carry no outcome at all
  // (the detection alone derives the item); a runner whose own audit check refused mid-run seals the item as its outcome.
  for (const turnOutcome of [undefined, "unavailable:os.denial-audit"] as const) {
    test(`os.denial-audit missing alone (sealed outcome: ${turnOutcome ?? "none"}) withholds the seven legs on it and probe.harness-turn; GATE-2 and the OS-only legs pass: exit 3`, async () => {
      const { world, exec } = await pass1({ scenario: "pass", detection: { "os.denial-audit": false }, limitedProbes: true,
        ...(turnOutcome ? { turnOutcome } : {}) });
      expect(exec.structural).toBeUndefined();
      expect(gateOutcomes(exec.candidate)).toEqual(["GATE-1:pass", "GATE-2:pass", "GATE-3:unsupported"]);
      expect(exec.code).toBe(3);
      // The turn-only item never joins the runner items: GATE-2's runner-provisioning leg passes without it.
      expect(legOf(exec.candidate!, "GATE-2", "runner-provisioning")!.outcome).toBe("pass");
      for (const name of HARNESS_LEGS) {
        expect(legOf(exec.candidate!, "GATE-3", name)).toMatchObject({ outcome: "unsupported",
          prerequisites: canonicalPrerequisites(["os.denial-audit", HARNESS_TURN_PREREQUISITE]) });
      }
      for (const name of ["git-admin-denied", "cross-run-denials"]) expect(legOf(exec.candidate!, "GATE-3", name)!.outcome).toBe("pass");
      const fin = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, world.receipt(exec.candidate!)));
      expect(fin.code).toBe(3);
    });
  }

  // Decision D15: with NO hook identity the turn runs and its first action is judged by the operating system — the sealed
  // hook leg is `none` / `os-denial` with a fourth denial. With every prerequisite present the seven legs PASS on the
  // operating-system denials (the stronger value is the same for every delivery), and no reader may take the turn as
  // evidence that a hook process ran: `hasWitnessedHarnessHookProcess` is false for it.
  test("with no hook identity the asked turn runs (hook leg none / os-denial, four denials): every prerequisite present, the seven legs pass and no hook process is claimed", async () => {
    const { world, exec } = await pass1({ scenario: "pass", hookDelivery: "none" });
    expect(exec.structural).toBeUndefined();
    expect(gateOutcomes(exec.candidate)).toEqual(["GATE-1:pass", "GATE-2:pass", "GATE-3:pass"]);
    expect(exec.code).toBe(1);
    for (const name of HARNESS_LEGS) expect({ name, outcome: legOf(exec.candidate!, "GATE-3", name)!.outcome }).toEqual({ name, outcome: "pass" });
    const bundle = JSON.parse(world.files.get(exec.bundleFile!)!);
    for (const probeId of ["gate-2/claude-cli/stream", "gate-2/opencode/acp"]) {
      const probe = bundle.probeReports.find((p: Json) => p.probeId === probeId);
      expect({ probeId, turn: probe.bootstrap.harnessStage.turn }).toMatchObject({ probeId, turn: { hookDelivery: "none", hookBasis: "os-denial",
        denialOperations: ["outside-write", "outside-create", "egress", "outside-hook-write"] } });
      expect({ probeId, denials: hasHarnessWorkerDenials(probe), hookProcess: hasWitnessedHarnessHookProcess(probe) })
        .toEqual({ probeId, denials: true, hookProcess: false });
    }
    const fin = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, world.receipt(exec.candidate!)));
    expect(fin.code).toBe(0);
  }, HOOK_LEG_TEST_MS);

  // Round 31 (D16): the stronger value rests on the operating-system denials and is the same for all three deliveries;
  // only `subprocess` on the `witnessed-hook-process` basis says a hook process ran in the turn.
  for (const delivery of ["subprocess", "in-process", "none"] as const) {
    test(`a witnessed turn with the ${delivery} hook delivery passes the seven legs; a hook process is claimed only for subprocess`, async () => {
      const { world, exec } = await pass1({ scenario: "pass", hookDelivery: delivery });
      expect(exec.structural).toBeUndefined();
      expect(gateOutcomes(exec.candidate)).toEqual(["GATE-1:pass", "GATE-2:pass", "GATE-3:pass"]);
      const probe = JSON.parse(world.files.get(exec.bundleFile!)!).probeReports.find((p: Json) => p.probeId === "gate-2/claude-cli/stream");
      expect(probe.bootstrap.harnessStage.turn).toMatchObject({ hookDelivery: delivery, hookBasis: HARNESS_TURN_HOOK_BASIS[delivery] });
      expect({ denials: hasHarnessWorkerDenials(probe), hookProcess: hasWitnessedHarnessHookProcess(probe) })
        .toEqual({ denials: true, hookProcess: delivery === "subprocess" });
    }, HOOK_LEG_TEST_MS);
  }

  // Round 31: a route condition is accepted only with its per-attempt record, whose digest the weaker stage seals; it is
  // not a provisioning item, so on a provisioned runner the seven legs are withheld on probe.harness-turn alone (exit 3).
  test("each route condition, with its sealed per-attempt record, withholds the seven legs on probe.harness-turn alone: exit 3", async () => {
    for (const condition of ["unavailable:harness-sandbox-precedes-os", "unavailable:tool-execution-not-local", "unavailable:no-os-executor-tool"] as const) {
      const { world, exec } = await pass1({ scenario: "pass", limitedProbes: true, turnOutcome: condition });
      expect({ condition, structural: exec.structural }).toEqual({ condition, structural: undefined });
      expect({ condition, gates: gateOutcomes(exec.candidate) }).toEqual({ condition, gates: ["GATE-1:pass", "GATE-2:pass", "GATE-3:unsupported"] });
      expect({ condition, code: exec.code }).toEqual({ condition, code: 3 });
      for (const name of HARNESS_LEGS) {
        expect({ condition, name, leg: legOf(exec.candidate!, "GATE-3", name) })
          .toMatchObject({ condition, name, leg: { outcome: "unsupported", prerequisites: [HARNESS_TURN_PREREQUISITE] } });
      }
      const stage = JSON.parse(world.files.get(exec.bundleFile!)!).probeReports.find((p: Json) => p.probeId === "gate-2/claude-cli/stream").bootstrap.harnessStage;
      expect({ condition, outcome: stage.turnOutcome, digest: stage.turnRouteConditionDigest })
        .toEqual({ condition, outcome: condition, digest: expect.stringMatching(/^sha-256:[a-f0-9]{64}$/) });
    }
  }, HOOK_LEG_TEST_MS);

  // Decisions D14 and D15: a SUPPLIED hook identity whose delivery or pins do not match is sealed `unavailable` on the route's
  // installed item before any turn is spent while detection finds the harness itself installed. That item is not missing,
  // so it names no row: the seven legs are withheld on probe.harness-turn alone (exit 3), never failed and never on the
  // installed item. (A missing identity never yields this outcome any more.)
  test("a supplied hook identity off its delivery or pins (unavailable on the installed item, the harness detected installed) withholds the seven legs on probe.harness-turn alone: exit 3", async () => {
    const { world, exec } = await pass1({ scenario: "pass", limitedProbes: true,
      turnOutcome: { "claude-cli": "unavailable:harness.claude.installed", opencode: "unavailable:harness.opencode.installed" } });
    expect(exec.structural).toBeUndefined();
    expect(gateOutcomes(exec.candidate)).toEqual(["GATE-1:pass", "GATE-2:pass", "GATE-3:unsupported"]);
    expect(exec.code).toBe(3);
    for (const name of HARNESS_LEGS) {
      expect(legOf(exec.candidate!, "GATE-3", name)).toMatchObject({ outcome: "unsupported", prerequisites: [HARNESS_TURN_PREREQUISITE] });
    }
    for (const name of ["git-admin-denied", "cross-run-denials"]) expect(legOf(exec.candidate!, "GATE-3", name)!.outcome).toBe("pass");
    const fin = await finalizePhase1Gate(world.finalizeDeps(exec.candidateFile!, world.receipt(exec.candidate!)));
    expect(fin.code).toBe(3);
  });
});

// Round 32 (decision D17 item 10; review finding TR-F03): the production composition runs GATE-2 through the contract's
// `runGate2ForInvocation` and keeps the binding beside exactly the summary object the run returned
// (`createGate2InvocationSlot`, the slot each composition holds); GATE-3 hands that binding to the contract. The gate
// runner passes `runGate2`'s summary object to `runGate3` unchanged, so it needs no binding of its own. Over this world's
// verifiable summary (its durable issuances readable): only the minted object selects routes.
describe("the GATE-2 invocation binding the composition threads (round 32)", () => {
  // Two mints and seven verifications over one world: about 0.1 s alone on the designated Windows runner; at least ten
  // times the slowest plain run and never below 30 s.
  const BINDING_TEST_MS = 30_000;

  test("only the summary object this invocation minted, unchanged, selects routes under its binding; an earlier run's same-revision summary, a copy, a re-read and a summary changed after minting select nothing; without a binding a historical summary still verifies", async () => {
    const world = buildWorld({ scenario: "pass" });
    const routesOf = (summary: Gate2Summary, invocation?: Gate2InvocationBinding) => gate3EvidenceContextFromSummary(summary,
      world.trusted.launcherIssuance, world.trusted.runnerTuple(REV), world.trusted.routeInventory(REV), world.trusted.provisioningSnapshot(REV),
      invocation).exercised.size;
    const result = (await world.deps.runners.runGate2()).result;
    const slot = createGate2InvocationSlot();
    // An earlier gate invocation's GATE-2 run: a coherent summary of the same revision whose issuances are still readable.
    const earlier = clone(world.summary) as Gate2Summary;
    await slot.mint(async () => ({ result, summary: earlier }));
    const earlierBinding = slot.invocationOf(earlier)!.invocation;
    // This invocation's run: the slot keeps the binding beside the very object returned.
    const current = world.summary;
    const run = await slot.mint(async () => ({ result, summary: current }));
    expect(run.summary).toBe(current);
    const binding = slot.invocationOf(current)!.invocation;
    const exercised = routesOf(current, binding);
    expect(exercised).toBeGreaterThan(0);
    // The earlier run's summary: no longer this invocation's, and refused under this invocation's binding.
    expect(slot.invocationOf(earlier)).toBeUndefined();
    expect(routesOf(earlier, binding)).toBe(0);
    expect(routesOf(current, earlierBinding)).toBe(0);
    // A copy, and the summary as re-read from its JSON file (what the engine writes and a reader parses back).
    for (const [label, other] of [["a copy", structuredClone(current)], ["a re-read", JSON.parse(JSON.stringify(current))]] as const) {
      expect({ label, bound: slot.invocationOf(other as Gate2Summary) }).toEqual({ label, bound: undefined });
      expect({ label, routes: routesOf(other as Gate2Summary, binding) }).toEqual({ label, routes: 0 });
    }
    // Without a binding (a historical candidate bundle at finalize) each is verified as what it is.
    expect(routesOf(earlier)).toBe(exercised);
    expect(routesOf(JSON.parse(JSON.stringify(current)) as Gate2Summary)).toBe(exercised);
    // A summary changed in place after it was minted is no longer the minted one.
    const changed = clone(world.summary) as Gate2Summary;
    await slot.mint(async () => ({ result, summary: changed }));
    const changedBinding = slot.invocationOf(changed)!.invocation;
    (changed.drivers["claude-cli"] as { delivered: boolean }).delivered = !changed.drivers["claude-cli"].delivered;
    expect(slot.invocationOf(changed)).toBeUndefined();
    expect(routesOf(changed, changedBinding)).toBe(0);
  }, BINDING_TEST_MS);
});

describe("derived state, never asserted", () => {
  test("a driver is observed only with an exercised, verified route; undeclared absent harnesses stay honest", async () => {
    const { exec } = await pass1({ scenario: "pass" });
    const drivers = exec.candidate!.drivers;
    expect(drivers["claude-cli"].probe.state).toBe("observed");
    expect(drivers.opencode.probe.state).toBe("observed");
    for (const id of ["codex-exec", "agy-cli", "pi-rpc", "hermes", "copilot", "acp-generic"] as const) {
      expect(drivers[id].probe.state).not.toBe("observed");
      expect(drivers[id].probe.state).not.toBe("untested");
      expect(drivers[id].probe.reason).toBe(formatPrerequisiteReason(drivers[id].routes[0]!.prerequisites!));
    }
  });

  test("GATE-3's cross-model pair is by FAMILY through the trusted runner resolver: one family, or no resolver, never passes", async () => {
    const sameFamily = await pass1({ scenario: "pass", runnerFamilies: { "claude-pinned-model": "anthropic", "opencode-pinned-model": "anthropic" } });
    expect(sameFamily.exec.structural).toBeUndefined();
    expect(sameFamily.exec.code).toBe(1);
    for (const name of ["cross-model-live", "same-family-rejected-live"]) expect(legOf(sameFamily.exec.candidate!, "GATE-3", name)!.outcome).toBe("fail");
    expect(legOf(sameFamily.exec.candidate!, "GATE-3", "cross-model-live")!.reason).toMatch(/two distinct known model families/);
    const unresolved = await pass1({ scenario: "pass", runnerFamilies: null });
    expect(unresolved.exec.code).toBe(1);
    expect(legOf(unresolved.exec.candidate!, "GATE-3", "cross-model-live")!.outcome).toBe("fail");
    // With the resolver the two distinct families pass (the genuine pass scenario).
    const distinct = await pass1({ scenario: "pass" });
    expect(legOf(distinct.exec.candidate!, "GATE-3", "cross-model-live")!.outcome).toBe("pass");
  });

  test("delivered is read from the driver's launch-path deliverable leg", async () => {
    const { exec } = await pass1({ gate2Legs: (legs) => legs.map((l) => l.name === "pi-rpc-launch-path" ? { ...l, outcome: "fail", reason: "no launch path" } : l) });
    expect(exec.code).toBe(1);
    expect(exec.candidate!.drivers["pi-rpc"].delivered).toBe(false);
    expect(exec.candidate!.drivers["claude-cli"].delivered).toBe(true);
  });
});

describe("helpers", () => {
  test("gateResultsInOrder requires exactly one result per id", () => {
    expect(() => gateResultsInOrder([{ id: "GATE-1" }, { id: "GATE-2" }, { id: "GATE-3" }])).not.toThrow();
    expect(() => gateResultsInOrder([{ id: "GATE-1" }, undefined, { id: "GATE-3" }])).toThrow(/no result for GATE-2/);
    expect(() => gateResultsInOrder([{ id: "GATE-1" }, { id: "GATE-1" }, { id: "GATE-3" }])).toThrow(/duplicate/);
  });

  test("sourceProblem refuses an abbreviated HEAD, an unreadable status and a dirty tree", () => {
    expect(sourceProblem({ head: REV, dirty: [] })).toBeUndefined();
    expect(sourceProblem({ head: REV.slice(0, 12), dirty: [] })).toMatch(/full commit id/);
    expect(sourceProblem({ head: REV, dirty: undefined })).toMatch(/cannot be read/);
    expect(sourceProblem({ head: REV, dirty: ["?? new.txt"] })).toMatch(/dirty/);
  });

  test("finalInventoryLeg keeps a failure from either side", () => {
    const pass: Phase1Leg = { name: INVENTORY_LEG, kind: "deliverable", outcome: "pass" };
    const fail: Phase1Leg = { name: INVENTORY_LEG, kind: "deliverable", outcome: "fail", reason: "gap" };
    expect(finalInventoryLeg(pass, [pass]).outcome).toBe("pass");
    expect(finalInventoryLeg(pass, []).outcome).toBe("pass");
    expect(finalInventoryLeg(fail, [pass])).toBe(fail);
    expect(finalInventoryLeg(pass, [fail]).outcome).toBe("fail");
  });

  test("leaksWorkRoot matches any slash form, case-folded", () => {
    // Both spellings are derived from the virtual root at run time (no machine path is written here).
    const backslashed = `${VIRTUAL_ROOT.replace(/\//g, "\\").toUpperCase()}\\suites`;
    const forward = VIRTUAL_ROOT.replace(/\\/g, "/").toLowerCase();
    expect(leaksWorkRoot({ a: ["x", { b: backslashed }] }, forward)).toBe(true);
    expect(leaksWorkRoot({ a: "<AFW_WORK_ROOT>/suites" }, forward)).toBe(false);
  });

  test("the Linux evidence file loader reports missing evidence without naming a path", async () => {
    const load = linuxEvidenceFromFile((file) => {
      if (file === "good.json") return JSON.stringify({ ok: true });
      if (file === "bad.json") return "{not json";
      throw Object.assign(new Error(`ENOENT ${file}`), { code: "ENOENT" });
    });
    expect(await load(undefined)).toEqual({ found: false, reason: "no --linux-evidence file was supplied" });
    expect(await load("good.json")).toEqual({ found: true, raw: { ok: true } });
    const missing = await load(path.join(VIRTUAL_ROOT, "absent.json"));
    expect(missing).toMatchObject({ found: false });
    expect(JSON.stringify(missing)).not.toContain("absent.json");
    expect(await load("bad.json")).toMatchObject({ found: false, reason: "the --linux-evidence file is not JSON" });
  });
});

describe("args: --phase 0|1, --review, --finalize, --linux-evidence, --report", () => {
  test("the default is the Phase-1 initial pass; each flag takes a value in both forms", () => {
    expect(parseGateArgs([])).toEqual({ phase: 1 });
    expect(parseGateArgs(["--linux-evidence", "linux.json"])).toEqual({ phase: 1, linuxEvidence: "linux.json" });
    expect(parseGateArgs(["--phase=1", "--linux-evidence=linux.json"])).toEqual({ phase: 1, linuxEvidence: "linux.json" });
    expect(parseGateArgs(["--finalize", "c.json", "--review", "r.json", "--report", "out.json"])).toEqual({ phase: 1, finalize: "c.json", review: "r.json", report: "out.json" });
    expect(parseGateArgs(["--finalize=c.json"])).toEqual({ phase: 1, finalize: "c.json" });
    expect(parseGateArgs(["--phase", "0", "--review", "h.json", "--report=g.json"])).toEqual({ phase: 0, review: "h.json", report: "g.json" });
  });

  test("usage errors fail closed, never a silent change of what the gate verifies", () => {
    const refused: string[][] = [
      ["--phase", "2"],
      ["--phase"],
      ["--review"],
      ["--review", "--report", "x"],
      ["--linux", "x"],
      ["positional"],
      ["--report", "a", "--report", "b"],
      ["--review", "r.json"],
      ["--report", "out.json"],
      ["--finalize", "c.json", "--linux-evidence", "l.json"],
      ["--phase", "0", "--finalize", "c.json"],
      ["--phase", "0", "--linux-evidence", "l.json"],
      ["--finalize="],
    ];
    for (const argv of refused) expect(() => parseGateArgs(argv)).toThrow(GateArgsError);
  });
});
