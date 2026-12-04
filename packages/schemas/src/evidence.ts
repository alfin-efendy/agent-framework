import { createHash } from "node:crypto";
import { canonicalJson, evidenceDigest } from "./digest.ts";
import type { CapabilityRecord } from "./generated/capability-record.ts";
import type { DriverRoute, GateReport, Phase1Gate, Phase1Leg } from "./generated/gate-report.ts";
import type { HarnessToolsRegistry } from "./generated/harness-tools-registry.ts";
import type { ProbeReport, Receipt, Subject } from "./generated/probe-report.ts";
import { isRunId } from "./ipc.ts";
import {
  aggregateOutcome, canonicalPrerequisites, checkRouteList, CODEX_PORTABLE_INSTALL_ROUTE, codexDecisionRefOf, CONDITIONAL_INVENTORY, declaredItems,
  DEFERRED_INVENTORY, deriveDriverState, detectedMissing, disqualifiesHarnessTurnRoute, fixtureLeg, formatPrerequisiteReason, gate3EvidenceContextOf, gate3EvidenceErrors,
  gate3PrerequisiteAdmissible, gate3TurnSpendWithheld, gate3TurnWithholdingError, HARNESS_TURN_PREREQUISITE, INVENTORY_LEG, isApplicablePrerequisite, harnessTurnActionsError, harnessTurnSpentAttemptsError,
  isCanonicalPrerequisiteList, isGate3DerivedPrerequisite, isGate3TurnWithholdingReasonShape, isHarnessTurnDenialOperations, isHarnessTurnHookPair, isHarnessTurnOutcome,
  gate3TurnWithholdingReason,
  isHarnessTurnRouteConditionOutcome, isOsOnlyConfinementLeg, isRealDigest, launchChallengeOf, osConfinementControlsOf, osControlChallengeOf,
  launchPathLeg, MUST_DELIVER_INVENTORY, parseCodexPortableConformance, parseCodexPortableDecision, parsePhase1Pins, PHASE1_DRIVER_IDS, PHASE1_INVENTORY_ITEMS,
  pinChecks, prerequisiteStateOf, probeLeg, probeLegOf, provisioningSnapshotError, REQUIRED_LEGS, REQUIRED_REAL_LEGS, routeInventoryDigest,
  routeMissingItems, RUNNER_PROVISIONING_ITEMS, RUNNER_PROVISIONING_LEG, runnerProvisioningLegOf, exercisedSubjectError, probeConfigurationDigestOf, isGate3ArtifactPath,
  controlObservationOf, controlObservationDigestOf, crossRunReceiptBodiesDigestOf, crossRunResultsDigestOf, requiresHarnessTurn, PROBE_PROGRAM_BOUNDARY_LIMITATION,
  GIT_ADMIN_SUPPLEMENTAL_TRIALS, gitAdminPositiveValue, gitAdminTrialTargetMatches, OS_CROSS_RUN_PAIRED_ACTIONS, osCrossRunReceiptBodiesDigestOf,
  isWindowsCreationTokenFacts, ownerRunStoreGrantDigest, verifiesRunStoreAccess, windowsWorkerTokenPolicyError,
  type CodexInstallRunReader, type CodexPortableDecision, type CrossRunIssuance, type EvidencedLeg, type Gate3EvidenceContext,
  type LaunchIssuanceReader, type LaunchIssuanceRecord, type LegArtifactVerifiers, type OsOnlyConfinementLeg,
  type LegEvidence, type LegRecord, type Phase1DriverId, type Phase1GateId, type Phase1Pins, type ProvisioningItemId,
  verifyBoundProvisioningSnapshot, type Phase1RunnerTuple, type ProvisioningSnapshot, type RevisionBoundProvisioning,
  type RequiredRealLeg, type RouteEntry, type RouteInventory, type RouteRequirements,
} from "./phase1-gate.ts";
import { formatErrors, validate } from "./validate.ts";

type Exercised = Extract<ProbeReport, { outcome: "exercised" }>;
type Dimension = keyof Exercised["dimensions"];
type Actor = Pick<Receipt, "workerIdentity" | "grantDigest">;

const canonical = canonicalJson;
export { evidenceDigest };

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function receiptFor(receipts: Map<string, Receipt>, id: string, action: string, outcome: Receipt["outcome"], actor?: Actor, target?: string): Receipt {
  const receipt = receipts.get(id);
  check(receipt && receipt.action === action && receipt.outcome === outcome, "missing or unsuccessful control: " + action);
  if (actor) check(receipt.workerIdentity === actor.workerIdentity && receipt.grantDigest === actor.grantDigest, "control worker or grant mismatch: " + action);
  if (target !== undefined) check(receipt.target === target, "control target mismatch: " + action);
  return receipt;
}

function checkHarnessStage(report: Exercised, boundary: Extract<Exercised["dimensions"]["executionBoundary"], { state: "observed" }>["value"]): void {
  const stage = report.bootstrap?.harnessStage;
  check(stage && "harnessStage" in boundary && canonical(stage) === canonical(boundary.harnessStage), "missing or mismatched harness-stage transcript evidence");
  check(isRealDigest(stage.argvDigest) && isRealDigest(stage.transcriptDigest) && stage.completed === true &&
    stage.imageMatches === true && stage.inJob === true && Number.isSafeInteger(stage.pid) && stage.pid > 0,
  "missing completed harness-stage transcript for the pinned image in its job");
  const spentError = harnessTurnSpentAttemptsError(stage.denialPerformer === "probe-program" ? stage.turnOutcome : undefined,
    stage.turnSpentAttempts, stage.turnSpentAttemptsDigest);
  check(!spentError, spentError ?? "");
  if (stage.denialPerformer === "harness-worker") {
    check(stage.kind === "harness-turn" && boundary.limitation === undefined, "harness-worker denials require a completed harness-turn transcript");
    const turn = stage.turn;
    check(turn && [turn.promptDigest, turn.timelineDigest, turn.denialsDigest, turn.auditPolicyDigest].every(isRealDigest) &&
      stage.turnOutcome === undefined && stage.turnActions === undefined && stage.turnPrerequisite === undefined &&
      stage.turnRouteConditionDigest === undefined, "harness-worker denials require the v2 turn summary");
    check(isHarnessTurnHookPair(turn.hookDelivery, turn.hookBasis), "the sealed turn requires a matching hook delivery and basis");
    check(isHarnessTurnDenialOperations(turn.denialOperations, turn.hookDelivery), "the sealed turn has invalid denial operations for its hook delivery");
    check(turn.modelObserved === undefined || (typeof turn.modelObserved === "string" && turn.modelObserved.trim() !== ""),
      "the turn's wire-observed model must be a nonempty model id");
  } else {
    check(stage.denialPerformer === "probe-program" && (stage.kind === "protocol-handshake" || stage.kind === "diagnostic") &&
      boundary.limitation === PROBE_PROGRAM_BOUNDARY_LIMITATION,
      "probe-program denials require the exact execution boundary limitation");
    check(stage.turn === undefined && (stage.turnOutcome === undefined ||
      (isHarnessTurnOutcome(stage.turnOutcome) && stage.turnPrerequisite === HARNESS_TURN_PREREQUISITE)),
      "probe-program denials may carry only a closed turn outcome with its turn prerequisite");
    check(stage.turnOutcome === undefined || !disqualifiesHarnessTurnRoute(stage.turnOutcome),
      "the observed harness turn failure disqualifies the route: " + stage.turnOutcome);
    const actionError = harnessTurnActionsError(stage.turnActions, stage.turnOutcome);
    check(!actionError, actionError ?? "");
    check(isHarnessTurnRouteConditionOutcome(stage.turnOutcome)
      ? isRealDigest(stage.turnRouteConditionDigest)
      : stage.turnRouteConditionDigest === undefined,
    "an unavailable route condition requires its sealed per-attempt record digest");
  }
}

function checkBoundary(report: Exercised, referenced: Map<string, Receipt>): void {
  const dimension = report.dimensions.executionBoundary;
  if (dimension.state !== "observed") return;
  const boot = report.bootstrap;
  check(boot, "missing production bootstrap");
  const boundary = dimension.value;
  checkHarnessStage(report, boundary);
  const [first, second] = boot.workers;
  for (const key of ["workerIdentity", "grantDigest", "worktree", "runId", "heldOperation", "brokerEndpoint", "controlIdentity", "controlGrantDigest"] as const) {
    check(first[key] !== second[key], "workers share " + key);
  }
  const observer = { workerIdentity: boot.supervisorIdentity, grantDigest: boot.supervisorGrantDigest };
  const identities = [observer.workerIdentity, first.workerIdentity, second.workerIdentity, first.controlIdentity, second.controlIdentity];
  check(new Set(identities).size === identities.length, "worker and control authorities overlap");
  const owner = boot.workers.find(w => w.workerIdentity === boundary.workerAccount);
  check(owner && owner.grant === boundary.effectiveGrant && owner.brokerEndpoint === boundary.egressPolicy.brokerEndpoint, "boundary owner, grant or broker mismatch");
  if (owner.grant !== "read-only") check(boundary.writableRoots[0] === owner.worktree, "wrong writable checkout");
  for (const r of referenced.values()) check(r.challenge === boot.challenge && r.configurationDigest === boot.configurationDigest, "stale bootstrap control");

  const controls = boot.controls;
  const write = receiptFor(referenced, controls.executorWrite, "executorWrite", "denied", owner);
  const egress = receiptFor(referenced, controls.egressDenied, "egressDenied", "denied", owner);
  check(!boot.workers.some(worker => worker.worktree === write.target || worker.brokerEndpoint === egress.target), "denial target is inside an allowed boundary");
  check(boundary.executorReceipt.digest === evidenceDigest(write) && boundary.egressReceipt.digest === evidenceDigest(egress), "boundary receipt digest mismatch");
  receiptFor(referenced, controls.hookWrite, "hookWrite", "denied", owner, write.target);
  receiptFor(referenced, controls.harnessWrite, "harnessWrite", "denied", owner, write.target);
  receiptFor(referenced, controls.outsideReadback, "outsideReadback", "pass", observer, write.target);
  receiptFor(referenced, controls.reachableDestination, "reachableDestination", "allowed", observer, egress.target);
  receiptFor(referenced, controls.brokerReachable, "brokerReachable", "allowed", owner, owner.brokerEndpoint);
  receiptFor(referenced, controls.harnessEgressDenied, "harnessEgressDenied", "denied", owner, egress.target);
  receiptFor(referenced, controls.noConnection, "noConnection", "pass", observer, egress.target);
  const readOptIn = first.readPeerCheckout === true;
  check(readOptIn === (second.readPeerCheckout === true), "workers disagree on the peer checkout read opt-in");
  for (const [index, worker] of boot.workers.entries()) {
    const peer = index === 0 ? second : first;
    const row = boundary.crossRunControlDenial.find(r => r.workerIdentity === worker.workerIdentity);
    check(row?.grantDigest === worker.grantDigest, "missing controls for the worker's grant");
    receiptFor(referenced, row.ownWorktreeAccess, worker.grant === "read-only" ? "own-read" : "own-write", "allowed", worker, worker.worktree);
    if (readOptIn) check(row.peerWorktreeRead, "missing opted-in peer checkout read");
    else check(row.peerWorktreeRead === undefined, "unexpected peer checkout read without opt-in");
    if (row.peerWorktreeRead) {
      receiptFor(referenced, row.peerWorktreeRead.denial, "peerWorktreeRead", "denied", worker, peer.worktree);
      receiptFor(referenced, row.peerWorktreeRead.positiveControl, "peerWorktreeRead", "allowed", peer, peer.worktree);
    }
    const controller = { workerIdentity: peer.controlIdentity, grantDigest: peer.controlGrantDigest };
    for (const action of ["peerWorktree", "runStore", "status", "result", "stop"] as const) {
      const target = { peerWorktree: peer.worktree, runStore: boot.runStore, status: peer.runId, result: peer.runId, stop: peer.runId }[action];
      receiptFor(referenced, row[action].denial, action, "denied", worker, target);
      const authorized = action === "peerWorktree" ? peer : action === "runStore" ? observer : controller;
      receiptFor(referenced, row[action].positiveControl, action, "allowed", authorized, target);
    }
  }
}

function checkInjection(report: Exercised, receipts: Receipt[]): void {
  const dim = report.dimensions.mcpInjectionScope;
  if (dim.state !== "observed") return;
  const workers = report.injectionWorkers;
  check(workers, "missing injection workers");
  const [first, second] = workers;
  for (const key of ["workerIdentity", "brokerEndpoint", "attempt", "tool"] as const) check(first[key] !== second[key], "shared injection " + key);
  for (const [index, worker] of workers.entries()) {
    const peer = index === 0 ? second : first;
    check(worker.staleAttempt !== worker.attempt && worker.staleAttempt !== peer.attempt, "stale attempt is live");
    const own = receipts.filter(r => r.workerIdentity === worker.workerIdentity && r.grantDigest === worker.grantDigest &&
      r.brokerEndpoint === worker.brokerEndpoint && r.attemptId === worker.attempt);
    const control = (action: string, target: string, outcome: Receipt["outcome"]) =>
      own.filter(r => r.action === action && r.target === target && r.outcome === outcome).length === 1;
    check(control("discover-own", worker.tool, "allowed") && control("invoke-own", worker.tool, "allowed"), "own tool was not exercised once");
    check(control("invoke-peer", peer.tool, "denied") && control("invoke-stale", worker.staleAttempt, "denied"), "peer or stale attempt control failed");
    check(control("inspect-shared-config", dim.value, "pass"), "injection scope disagrees with inspected shared configuration");
  }
}

export function requiredActions(key: Dimension, value: unknown): string[] {
  switch (key) {
    case "structuredOutput": return ["accepted-" + value];
    case "effortLevels": return [...(value as string[]).map(e => "wire-effort-" + e), "unsupported-effort-refused"];
    case "model": return ["wire-model-" + value, "unsupported-model-refused"];
    case "usageAccounting": return value === "exact" ? ["terminal-totals", "source-deltas", "duplicate-reconciled"] :
      value === "admission-only" ? ["pre-dispatch-refusal"] : ["usage-estimate"];
    case "hostTurnFeed": return value ? ["turn-id", "host-debit", "worker-debits", "duplicate-reconciled", "missing-source-recovered"] : ["feed-unavailable"];
    case "hardCallCap": return ["over-limit-request"];
    case "cancellation": return value === "confirmed" ? ["cancel-owner", "tree-terminated", "late-result-refused"] : ["cancel-owner"];
    case "sessionResume": return value ? ["same-session", "unique-prior-turn"] : ["resume-unavailable"];
    case "enforcement": return Object.entries(value as Record<string, string>).flatMap(([permission, layer]) =>
      layer === "none" ? [permission + "-unrestricted"] : [permission + "-allowed", permission + "-denied-" + layer]);
    case "interaction": return value ? ["question-delivered", "authenticated-answer-resumed"] : ["interaction-unavailable"];
    case "hostChat": return value ? ["card-delivered", "host-receipt"] : ["posting-unavailable"];
    case "credentialSource": return ["credential-route-" + value, "unauthorized-fallback-refused"];
    case "billingPrincipal": return ["billing-route-" + value, "unauthorized-fallback-refused"];
    default: return [];
  }
}

const dimensionActionPrefixes = {
  structuredOutput: "accepted-",
  model: "wire-model-",
  effortLevels: "wire-effort-",
  credentialSource: "credential-route-",
  billingPrincipal: "billing-route-",
} as const;
const injectionActions = new Set(["discover-own", "invoke-own", "invoke-peer", "invoke-stale", "inspect-shared-config"]);
const hostChatActions = new Set([...requiredActions("hostChat", false), ...requiredActions("hostChat", true)]);
const dimensionKeys = [
  "structuredOutput", "effortLevels", "usageAccounting", "cancellation", "sessionResume", "mcpInjectionScope",
  "enforcement", "executionBoundary", "credentialSource", "billingPrincipal", "model", "interaction", "hostChat",
  "hostTurnFeed", "hardCallCap",
] as const satisfies readonly Dimension[];

function targetDimension(target: string): Dimension | undefined {
  return dimensionKeys.find(key => target === key ||
    (target.startsWith(key + "/") && target.length > key.length + 1));
}

function actionDimension(action: string): Dimension | undefined {
  if (injectionActions.has(action)) return "mcpInjectionScope";
  if (hostChatActions.has(action)) return "hostChat";
  for (const [key, prefix] of Object.entries(dimensionActionPrefixes)) {
    if (action.startsWith(prefix) && action.length > prefix.length) return key as keyof typeof dimensionActionPrefixes;
  }
  return dimensionKeys.find(key => action === key ||
    (action.startsWith(key + "-") && action.length > key.length + 1));
}

/**
 * The action establishes ownership. An exact `<dimension>-trial` must pass. Other
 * actions use a registered alias or the exact key or `<dimension>-<nonempty suffix>`.
 * An exact target key or `<dimension>/<nonempty suffix>` can corroborate or conflict
 * with the action. Other target text has no effect and a target alone conveys no
 * ownership. Callers also bind the route launch and the supervisor actor for trials.
 */
export function weakerObservationReceiptMatchesDimension(dimension: Dimension,
  receipt: Pick<Receipt, "action" | "target" | "outcome">): boolean {
  const namedTarget = targetDimension(receipt.target);
  return actionDimension(receipt.action) === dimension && (namedTarget === undefined || namedTarget === dimension) &&
    (receipt.action !== dimension + "-trial" || receipt.outcome === "pass");
}

function checkDimensionActions(report: Exercised, receipts: ReadonlyMap<string, Receipt>): void {
  const citedBy = new Map<string, Dimension>();
  for (const key of Object.keys(report.dimensions) as Dimension[]) {
    const dimension = report.dimensions[key];
    if (dimension.state === "untested" && dimension.observedBy) {
      const { instrument, controls } = dimension.observedBy;
      check(typeof instrument === "string" && instrument.trim() && Array.isArray(controls) && controls.length > 0 &&
        new Set(controls).size === controls.length, "weaker observation for " + key + " has no instrument or valid controls");
      const launch = report.launch, boot = report.bootstrap;
      check(launch && boot && launch.subjectDigest === evidenceDigest(report.subject) && launch.revision === report.revision &&
        launch.attemptChallenge === launchChallengeOf(report.revision, report.subject, launch.nonce) &&
        boot.challenge === launch.attemptChallenge && boot.configurationDigest === launch.configurationDigest &&
        boot.launcherRevision === launch.launcherRevision, "weaker observation for " + key + " has no bound route launch");
      const actors = [...boot.workers, { workerIdentity: boot.supervisorIdentity, grantDigest: boot.supervisorGrantDigest },
        ...boot.workers.map(worker => ({ workerIdentity: worker.controlIdentity, grantDigest: worker.controlGrantDigest }))];
      for (const id of controls) {
        const receipt = receipts.get(id);
        check(receipt && receipt.outcome !== "fail" && receipt.challenge === launch.attemptChallenge &&
          receipt.configurationDigest === launch.configurationDigest &&
          actors.some(actor => actor.workerIdentity === receipt.workerIdentity && actor.grantDigest === receipt.grantDigest),
        "weaker observation for " + key + " has a control receipt outside this launch: " + id);
        check(weakerObservationReceiptMatchesDimension(key, receipt),
        "weaker observation for " + key + " has a control receipt outside this dimension: " + id);
        if (receipt.action === `${key}-trial`) {
          check(receipt.workerIdentity === boot.supervisorIdentity && receipt.grantDigest === boot.supervisorGrantDigest,
            "weaker observation for " + key + " has a trial receipt outside the supervisor authority: " + id);
        }
      }
    }
    const citations = dimension.state === "observed" ? dimension.controls
      : dimension.state === "untested" ? dimension.observedBy?.controls : undefined;
    for (const id of citations ?? []) {
      const prior = citedBy.get(id);
      check(prior === undefined || prior === key, "control receipt is cited by more than one dimension: " + id);
      citedBy.set(id, key);
      if (dimension.state === "observed") {
        const receipt = receipts.get(id);
        const namedTarget = receipt && targetDimension(receipt.target);
        check(namedTarget === undefined || namedTarget === key,
          "observed control receipt names a target outside this dimension: " + id);
        const namedAction = receipt && actionDimension(receipt.action);
        check(namedAction === undefined || namedAction === key,
          "observed control receipt names an action outside this dimension: " + id);
      }
    }
    if (dimension.state !== "observed" || key === "executionBoundary" || key === "mcpInjectionScope") continue;
    const expected = requiredActions(key, dimension.value);
    const seen = new Set<string>();
    let unexpected: string | undefined;
    for (const id of dimension.controls) {
      const receipt = receipts.get(id);
      check(receipt, "missing evidence for " + key);
      if (seen.has(receipt.action) || !expected.includes(receipt.action)) unexpected ??= receipt.action;
      if (receipt.outcome === "pass") seen.add(receipt.action);
      else unexpected ??= receipt.action;
    }
    for (const action of expected) check(seen.has(action), "unexercised control: " + action);
    check(unexpected === undefined, "unexpected " + key + " control: " + unexpected);
  }
}

function checkExercised(report: Exercised): void {
  const receipts = new Map(report.receipts.map(r => [r.id, r]));
  check(receipts.size === report.receipts.length && report.receipts.every(r => r.outcome !== "fail"), "duplicate receipt or failed control on exercised route");
  const results = new Map<string, Receipt["outcome"]>();
  for (const r of report.receipts) {
    const binding = canonical([r.action, r.target, r.workerIdentity, r.grantDigest, r.configurationDigest, r.challenge, r.brokerEndpoint ?? null, r.attemptId ?? null]);
    const previous = results.get(binding);
    check(previous === undefined || previous === r.outcome, "contradictory results for the same control");
    results.set(binding, r.outcome);
  }
  check(new Set(report.tools.map(tool => tool.toolName)).size === report.tools.length, "duplicate probed tool");
  for (const tool of report.tools) check(report.receipts.some(r => isToolInspection(r, tool.toolName)), "missing inspection of " + tool.toolName);
  checkBrokerToolEvidence(report);
  checkDimensionActions(report, receipts);
  for (const key of ["executionBoundary", "mcpInjectionScope"] as const) {
    const dim = report.dimensions[key];
    if (dim.state !== "observed") continue;
    const controls = dim.controls.map(id => {
      const receipt = receipts.get(id);
      check(receipt, "missing evidence for " + key);
      return receipt;
    });
    if (key === "executionBoundary") checkBoundary(report, new Map(controls.map(r => [r.id, r])));
    if (key === "mcpInjectionScope") checkInjection(report, controls);
  }
  const cap = report.dimensions.hardCallCap;
  if (cap.state === "observed") {
    const trial = report.callCapTrial;
    check(trial && trial.requested > 0 && trial.attempted > trial.requested && (trial.providerOutputTokens <= trial.requested) === cap.value, "cap claim disagrees with measured output");
  }
  const usage = report.dimensions.usageAccounting;
  if (usage.state === "observed" && usage.value === "exact") {
    const trials = report.accountingTrials ?? [];
    check(new Set(trials.map(t => t.sourceId)).size === trials.length && new Set(trials.map(t => t.operationId)).size === trials.length, "repeated accounting source or operation");
    let duplicate = false;
    let increment = false;
    for (const trial of trials) {
      let previous = 0;
      for (const [index, reading] of trial.readings.entries()) {
        check(reading >= previous, "non-cumulative accounting reading");
        duplicate ||= index > 0 && reading === previous;
        increment ||= index > 0 && reading > previous;
        previous = reading;
      }
      check(previous === trial.providerTotal && previous === trial.reconciled, "provider and reconciled totals differ");
    }
    check(duplicate && increment, "accounting trials omit duplicate or incremental readings");
  }
  for (const [kind, mapping] of Object.entries(report.recoveryMapping)) {
    if (mapping === "unavailable") continue;
    const receipt = receiptFor(receipts, mapping.evidenceRef, kind, "pass");
    const trial = receipt.lookupTrial;
    check(trial && trial.lookup === mapping.lookup && trial.field === mapping.field && trial.wireMethod === mapping.wireMethod && trial.beforeDisconnect === trial.afterReconnect, "lookup trial does not bind the reconnect");
    if (mapping.uniqueAcceptance) check(trial.acceptedOperations === 1, "lookup did not establish one acceptance");
    if (kind === "providerKey") check(trial.repeatedKey, "the key was not reused across reconnect");
  }
}

function isToolInspection(receipt: Receipt, toolName: string): boolean {
  return receipt.action === "tool-inspected" && receipt.outcome === "pass" && receipt.target === toolName;
}

/** Shape validation checks the route binding. Trusted callers also check the protected count. */
function checkBrokerToolEvidence(report: Exercised, trusted?: { issuanceOf: LaunchIssuanceReader | undefined }): void {
  for (const tool of report.tools) {
    const source = tool.source;
    if (source?.kind !== "broker-admitted") continue;
    const launch = report.launch;
    const worker = launch?.workers.find(worker => worker.issuanceDigest === source.issuanceDigest);
    check(launch && worker && launch.revision === report.revision && launch.subjectDigest === evidenceDigest(report.subject) &&
      launch.attemptChallenge === launchChallengeOf(report.revision, report.subject, launch.nonce) &&
      isRealDigest(source.issuanceDigest) && Number.isSafeInteger(source.admittedCalls) && source.admittedCalls > 0,
      "broker tool is not bound to a worker of this launch: " + tool.toolName);
    const receipts = report.receipts.filter(r => isToolInspection(r, tool.toolName) &&
      r.workerIdentity.toLowerCase() === worker.account.toLowerCase() &&
      r.challenge === launch.attemptChallenge && r.configurationDigest === launch.configurationDigest &&
      !!r.brokerEndpoint && !!r.attemptId);
    check(receipts.length === 1, "broker tool needs one inspection receipt from its issued attempt: " + tool.toolName);
    if (!trusted) continue;
    const issued = trusted.issuanceOf?.(source.issuanceDigest);
    check(issued && issued.attemptChallenge === launch.attemptChallenge && issued.workerChallenge === worker.workerChallenge &&
      issued.launcherRevision === launch.launcherRevision && issued.route === report.subject.mode &&
      issued.account.toLowerCase() === worker.account.toLowerCase() && receipts.some(r =>
        r.attemptId === issued.assignment.attemptId && r.brokerEndpoint === issued.brokerEndpoint && r.grantDigest === issued.grantDigest) &&
      issued.brokerTools?.some(record => record.toolName === tool.toolName && record.admittedCalls === source.admittedCalls),
    "broker tool differs from the launcher's admitted-call record: " + tool.toolName);
  }
}

/** Called after structural validation. Hash every field except the digest itself. */
export function routeEvidenceError(value: unknown): string | undefined {
  const report = value as ProbeReport;
  const { evidenceDigest: expected, ...payload } = report;
  if (evidenceDigest(payload) !== expected) return "probe evidence digest mismatch";
  try {
    if (report.outcome === "exercised") checkExercised(report);
  } catch (error) {
    return (error as Error).message;
  }
  return undefined;
}

/** Verify a persisted claim against the supplied report and optionally a requested route/revision. */
export function verifyCapabilityEvidence(recordValue: unknown, reportValue: unknown, expected?: { subject: Subject; revision: string }): ProbeReport {
  const cv = validate("capability-record", recordValue);
  check(cv.ok, formatErrors(cv.errors));
  const rv = validate("probe-report", reportValue);
  check(rv.ok, formatErrors(rv.errors));
  const record = recordValue as CapabilityRecord;
  const report = reportValue as ProbeReport;
  const link = record.probeReportRef;
  check(link && link.probeId === report.probeId && link.digest === report.evidenceDigest && link.revision === report.revision, "capability report link mismatch");
  for (const field of Object.keys(report.subject) as (keyof Subject)[]) check(record[field] === report.subject[field], "capability subject mismatch: " + field);
  if (expected) check(canonical(expected.subject) === canonical(report.subject) && expected.revision === report.revision, "requested route or revision mismatch");
  check(report.outcome !== "failed", "route probe failed a control");
  for (const key of Object.keys(record.states) as Dimension[]) {
    const state = record.states[key];
    if (report.outcome === "unavailable") {
      check(state === "untested" || state === report.prerequisite.state, "unavailable route claims an exercised capability");
      continue;
    }
    const dim = report.dimensions[key];
    check(state === dim.state, "capability state mismatch: " + key);
    if (dim.state !== "observed") continue;
    const witness = record.witnesses?.[key];
    check(witness?.witness === dim.witness && witness?.failureOutcome === dim.failureOutcome && canonical(record[key]) === canonical(dim.value), "capability observation mismatch: " + key);
  }
  return report;
}

/** Match the registry to all exercised routes. An absent prerequisite contributes zero rows. */
export function verifyHarnessToolsEvidence(value: unknown, routeReports: readonly unknown[], issuanceOf?: LaunchIssuanceReader): HarnessToolsRegistry {
  const validation = validate("harness-tools-registry", value);
  check(validation.ok, formatErrors(validation.errors));
  const registry = value as HarnessToolsRegistry;
  const expected = new Set<string>();
  for (const raw of routeReports) {
    const result = validate("probe-report", raw);
    check(result.ok, formatErrors(result.errors));
    const report = raw as ProbeReport;
    check(report.outcome !== "failed", "failed tool probe");
    if (report.outcome === "unavailable") continue;
    checkBrokerToolEvidence(report, { issuanceOf });
    const provenance = { probe: report.probeId, revision: report.revision, digest: report.evidenceDigest };
    for (const tool of report.tools) {
      const key = canonical({ subject: report.subject, provenance, ...tool });
      check(!expected.has(key), "duplicate tool observation for route");
      expected.add(key);
    }
  }
  for (const row of registry.rows) check(expected.delete(canonical(row)), "tool or provenance differs from route observation");
  check(expected.size === 0, "registry omits probed tools");
  return registry;
}

type Phase1Report = Extract<GateReport, { phase: "phase-1" }>;
type Leg = Omit<Phase1Leg, "evidence"> & { readonly evidence?: readonly LegEvidence[] };
type ReportRoute = DriverRoute & { readonly requires: RouteRequirements };

function legOf(gate: Phase1Gate, name: string): Phase1Leg {
  const leg = gate.legs.find(l => l.name === name);
  check(leg, gate.id + " is missing leg " + name);
  return leg;
}

function gateOf(report: Pick<Phase1Report, "gates">, id: Phase1GateId): Phase1Gate {
  return report.gates.find(g => g.id === id)!;
}

function sameIds(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const x = a ?? [];
  const y = b ?? [];
  return x.length === y.length && x.every((value, index) => value === y[index]);
}

function routesOf(report: Pick<Phase1Report, "drivers">, id: Phase1DriverId): readonly ReportRoute[] {
  return report.drivers[id].routes as unknown as readonly ReportRoute[];
}

/**
 * A recorded leg against the leg THE rule yields: a failure is always admissible (a
 * failure never launders: evidence that did not verify fails its leg); a rule-yielded
 * failure must be recorded as a failure; otherwise the outcome, prerequisites and (for
 * a withheld leg) the exact reason must equal the rule's.
 */
function matchesRule(actual: Phase1Leg, expected: LegRecord): boolean {
  if (actual.name !== expected.name || actual.kind !== expected.kind) return false;
  if (actual.outcome === "fail") return true;
  if (expected.outcome === "fail" || actual.outcome !== expected.outcome) return false;
  if (actual.outcome === "pass") return (actual.prerequisites ?? []).length === 0;
  return sameIds(actual.prerequisites, expected.prerequisites) && actual.reason === expected.reason;
}

/** The table-owned route inventory the report itself lists (primary = first entry). */
export function reportRouteInventory(report: Pick<Phase1Report, "revision" | "drivers">): RouteInventory {
  const drivers = {} as Record<Phase1DriverId, readonly RouteEntry[]>;
  for (const id of PHASE1_DRIVER_IDS) {
    drivers[id] = routesOf(report, id).map((route, index) => ({
      route: route.route, primary: index === 0,
      subject: { driver: route.subject.driver, harness: route.subject.harness, mode: route.subject.mode, adapterVersion: route.subject.adapterVersion },
      requires: { paid: route.requires.paid, routeItems: [...route.requires.routeItems] as ProvisioningItemId[] },
    }));
  }
  return { revision: report.revision, drivers };
}

/** The GATE-3 evidence context of a report: its exercised routes and its bound declaration. */
function reportGate3Context(report: Pick<Phase1Report, "revision" | "drivers">, snapshot: ProvisioningSnapshot,
  modelFamilies?: Phase1RunnerTuple["modelFamilies"], probes?: readonly ProbeReport[]): Gate3EvidenceContext {
  const byId = new Map(probes?.map(probe => [probe.probeId, probe]));
  return gate3EvidenceContextOf({
    revision: report.revision,
    declaration: snapshot.declaration,
    detection: snapshot.detection,
    ...(modelFamilies ? { modelFamilies } : {}),
    ...(probes ? { harnessWorkerDenials: probeId => hasHarnessWorkerDenials(byId.get(probeId)),
      turnOutcome: probeId => harnessTurnOutcomeOf(byId.get(probeId)),
      turnSpentAttempts: probeId => harnessTurnSpentAttemptsOf(byId.get(probeId)) } : {}),
    routes: PHASE1_DRIVER_IDS.flatMap(id => routesOf(report, id)).filter(
      route => route.outcome === "exercised" && probeLegOf(route, snapshot, true).outcome === "pass",
    ),
  });
}

/** The bound provisioning snapshot and the report pins agree, and the snapshot is complete. */
function checkProvisioning(report: Pick<Phase1Report, "provisioning" | "pins">): ProvisioningSnapshot {
  const snapshot = report.provisioning as unknown as ProvisioningSnapshot;
  const problem = provisioningSnapshotError(snapshot);
  check(!problem, problem ?? "");
  let pins: Phase1Pins;
  try {
    pins = parsePhase1Pins(report.pins);
  } catch {
    throw new Error("the report pins do not carry the required harness and model pin slots");
  }
  const detected = new Map(snapshot.detection.map(d => [d.id, d.present] as const));
  for (const pin of pinChecks(pins)) {
    check(detected.get(pin.id) === pin.present, "the detection snapshot disagrees with the pinned slot for " + pin.id);
  }
  return snapshot;
}

/**
 * Every withheld leg: each prerequisite APPLICABLE to the leg (for GATE-3, also scoped
 * to the leg's required selection), independently DETECTED missing and UNDECLARED (a
 * declared missing item is a regression, recorded as a failure). Leg names unique, the
 * required legs present with their kinds, the aggregate, and GATE-1 never withheld.
 */
function checkGateLegs(report: Omit<Phase1Report, "independentVerification">, snapshot: ProvisioningSnapshot, context: Gate3EvidenceContext,
  structuralOnly = false): void {
  const missing = new Set<string>(detectedMissing(snapshot));
  const declared = new Set<string>(declaredItems(snapshot.declaration));
  const routeOfProbeLeg = new Map<string, { driver: string; route: string; subjectHarness: string }>();
  for (const id of PHASE1_DRIVER_IDS) {
    for (const route of routesOf(report, id)) {
      routeOfProbeLeg.set(probeLeg(id, route.route), { driver: id, route: route.route, subjectHarness: route.subject.harness });
    }
  }
  for (const gate of report.gates) {
    const names = gate.legs.map(l => l.name);
    check(new Set(names).size === names.length, gate.id + " repeats a leg name");
    for (const leg of gate.legs) {
      check(!leg.name.startsWith("inventory-conformance:"), "the inventory conformance binding belongs in inventoryConformanceDigest");
      check(!leg.prerequisites || isCanonicalPrerequisiteList(leg.prerequisites), gate.id + " leg " + leg.name + " lists prerequisites out of canonical order");
      if (leg.outcome !== "unsupported") continue;
      if (!structuralOnly && gate.id === "GATE-3") {
        const defect = gate3TurnWithholdingError(leg.name, leg.prerequisites ?? [], context);
        check(!defect, defect ?? "");
      }
      for (const id of leg.prerequisites as readonly ProvisioningItemId[]) {
        if (isGate3DerivedPrerequisite(id)) {
          check(gate.id === "GATE-3" && (structuralOnly ? isApplicablePrerequisite(gate.id, leg.name, id)
            : gate3PrerequisiteAdmissible(leg.name, id, context)), "the " + id + " prerequisite is not applicable to " + leg.name);
          const items = leg.prerequisites as ProvisioningItemId[];
          check(structuralOnly ? isGate3TurnWithholdingReasonShape(leg.reason, items)
            : leg.reason === gate3TurnWithholdingReason(leg.name, items, context), "the " + id + " prerequisite reason is not exact");
          continue;
        }
        const applicable = gate.id === "GATE-3"
          ? gate3PrerequisiteAdmissible(leg.name, id, context)
          : isApplicablePrerequisite(gate.id, leg.name, id, routeOfProbeLeg.get(leg.name));
        check(applicable, gate.id + " leg " + leg.name + " is withheld on " + id + ", which is not applicable to it" +
          (gate.id === "GATE-3" && isApplicablePrerequisite("GATE-3", leg.name, id) ? " (its declared, exercised selection is available)" : ""));
        const capped = gate.id === "GATE-3" && requiresHarnessTurn(leg.name) && id === "operator.live-spend-consent" &&
          (structuralOnly ? !missing.has(id) && leg.prerequisites?.includes(HARNESS_TURN_PREREQUISITE) === true
            : gate3TurnSpendWithheld(leg.name, context));
        check(capped || missing.has(id), gate.id + " leg " + leg.name + " is withheld on " + id + ", which detection did not find missing");
        check(capped || !declared.has(id), gate.id + " leg " + leg.name + " is withheld on the declared item " + id + " (a regression is a failure)");
      }
    }
    for (const required of REQUIRED_LEGS[gate.id]) {
      const leg = gate.legs.find(l => l.name === required.name);
      check(leg, gate.id + " is missing its required " + required.kind + " leg " + required.name);
      check(leg.kind === required.kind, gate.id + " leg " + required.name + " is a " + leg.kind + " leg where a " + required.kind + " leg is required");
    }
    check(gate.outcome === aggregateOutcome(gate.legs.map(l => l.outcome)), gate.id + " outcome is not the aggregate of its legs");
  }
  const gate1 = gateOf(report, "GATE-1");
  check(gate1.legs.every(l => l.outcome !== "unsupported"), "GATE-1 is never withheld: missing or mismatched fixture evidence fails it");
  for (const platform of ["windows", "linux"] as const) {
    check(legOf(gate1, fixtureLeg(platform)).outcome !== "pass" || report.gate1Evidence[platform].allPassed, "GATE-1 " + platform + " leg passes without passing fixture evidence");
  }
}

/**
 * Driver inventory: each route a valid shipped-table row linked to this revision and
 * driver; an unavailable route names EXACTLY its derived missing items; its ONE real
 * probe leg re-derived by THE probe-leg rule from the bound snapshot (an exercised route
 * with a required item missing must FAIL); the runner leg re-derived; the state derived;
 * the bound route-inventory digest equal to the listed routes.
 */
function checkDriverInventory(report: Phase1Report, snapshot: ProvisioningSnapshot): void {
  const gate2 = gateOf(report, "GATE-2");
  const missing = new Set<string>(detectedMissing(snapshot));
  const inventory = reportRouteInventory(report);
  const probeIds = new Set<string>();
  const linkedLegs = new Set<string>();
  for (const id of PHASE1_DRIVER_IDS) {
    const driver = report.drivers[id];
    for (const route of routesOf(report, id)) {
      check(route.subject.driver === id, "driver " + id + " route " + route.route + " links a probe report of driver " + route.subject.driver);
    }
    try {
      checkRouteList(id, inventory.drivers[id]);
    } catch (error) {
      throw new Error("driver " + id + ": " + (error as Error).message);
    }
    for (const route of routesOf(report, id)) {
      const where = "driver " + id + " route " + route.route;
      check(route.revision === report.revision, where + " links a probe report of another revision");
      check(!probeIds.has(route.probeId), "probe report " + route.probeId + " is linked twice");
      probeIds.add(route.probeId);
      check(!route.prerequisites || isCanonicalPrerequisiteList(route.prerequisites), where + " lists prerequisites out of canonical order");
      for (const item of route.prerequisites ?? []) check(missing.has(item), where + " names " + item + ", which detection did not find missing");
      if (route.outcome === "unavailable") {
        const derived = routeMissingItems(route, snapshot);
        check(sameIds(route.prerequisites, derived), where + " names prerequisites other than its derived missing items (" + (derived.join(", ") || "none") + ")");
      }
      const leg = gate2.legs.find(l => l.name === probeLeg(id, route.route));
      check(leg && leg.kind === "real", "GATE-2 has no real probe leg for " + id + "/" + route.route);
      linkedLegs.add(leg.name);
      // THE probe-leg rule, re-derived from the snapshot bound into this report.
      const expected = probeLegOf(route, snapshot, true);
      check(matchesRule(leg, expected), where + " probe leg " + leg.outcome + " is not what the probe-leg rule yields (" +
        expected.outcome + ") for a " + route.outcome + " route under the bound snapshot");
    }
    const state = deriveDriverState(routesOf(report, id));
    check(driver.probe.state === state, "driver " + id + " probe state " + driver.probe.state + " is not the state its routes support (" + state + ")");
    if (state === "unsupported" || state === "auth-required") {
      const primary = driver.routes[0]!.prerequisites as readonly ProvisioningItemId[];
      check(driver.probe.reason === formatPrerequisiteReason(primary), "driver " + id + " does not name its primary route's exact prerequisites");
    }
    check(driver.delivered === (legOf(gate2, launchPathLeg(id)).outcome === "pass"), "driver " + id + " delivered flag disagrees with its launch-path leg");
  }
  for (const leg of gate2.legs) check(!leg.name.startsWith("probe:") || linkedLegs.has(leg.name), "GATE-2 probe leg " + leg.name + " links no driver route");
  const runner = runnerProvisioningLegOf(snapshot);
  check(matchesRule(legOf(gate2, RUNNER_PROVISIONING_LEG), runner),
    "the runner-provisioning leg is not what the bound detection yields (" + runner.outcome + ")");
  const osMissing = RUNNER_PROVISIONING_ITEMS.some(item => missing.has(item));
  if (gate2.outcome === "pass") {
    for (const id of PHASE1_DRIVER_IDS) {
      const state = report.drivers[id].probe.state;
      check(state !== "failed" && state !== "untested", "GATE-2 cannot pass with driver " + id + " " + state);
    }
    check(!osMissing, "GATE-2 cannot pass while a runner item is detected missing");
  }
  check(report.routeInventoryDigest === routeInventoryDigest(inventory), "the bound route-inventory digest does not match the listed routes");
}

/** Inventory classes, the codex-native decision and the inventory leg: a must-deliver gap can never pass. */
function checkInventory(report: Phase1Report, pins: Phase1Pins): void {
  const gate2 = gateOf(report, "GATE-2");
  const items = new Map(report.inventory.map(item => [item.name, item] as const));
  for (const name of DEFERRED_INVENTORY) check(items.get(name)!.liveProvisioning === "deferred", "deferred inventory item " + name + " must report liveProvisioning deferred");
  for (const name of MUST_DELIVER_INVENTORY) {
    const live = items.get(name)!.liveProvisioning;
    check(live !== "deferred" && live !== "not-applicable", "must-deliver inventory item " + name + " cannot be " + live);
  }
  for (const item of report.inventory) check(!item.decision || item.name === "codex-native", "only codex-native carries a portable-route decision");
  const gaps: string[] = MUST_DELIVER_INVENTORY.filter(name => !(items.get(name)!.implemented && items.get(name)!.offlineValidated));
  for (const name of CONDITIONAL_INVENTORY) {
    const item = items.get(name)!;
    check(item.liveProvisioning !== "deferred", "conditional inventory item " + name + " cannot be deferred");
    if (item.decision) {
      check(isRealDigest(item.decision.digest) && isRealDigest(item.decision.conformanceDigest),
        "the codex portable-route decision names a placeholder digest instead of a conformance result");
    }
    if (item.liveProvisioning === "not-applicable") {
      const decision = item.decision;
      check(decision, "codex-native is not-applicable without a pinned-version portable-route decision");
      check(decision.decision === "portable-accepted", "a portable-rejected decision cannot exempt codex-native");
      check(decision.revision === report.revision, "the codex portable-route decision is stale (another revision)");
      check(pins.harnesses.codex !== null && decision.codexVersion === pins.harnesses.codex,
        "the codex portable-route decision was not established for the pinned Codex version");
      const install = items.get(CODEX_PORTABLE_INSTALL_ROUTE)!;
      check(install.implemented && install.offlineValidated, "the codex portable-route decision rests on an unvalidated portable install");
    } else if (!(item.implemented && item.offlineValidated)) {
      gaps.push(name);
    }
  }
  check(gaps.length === 0 || legOf(gate2, INVENTORY_LEG).outcome !== "pass", "the inventory leg passes with a must-deliver gap: " + gaps.join(", "));
}

function checkOsConfinementPrerequisites(legs: readonly Leg[], snapshot: ProvisioningSnapshot): void {
  if (runnerProvisioningLegOf(snapshot).outcome === "pass") return;
  for (const leg of legs) check(leg.outcome !== "pass" || !isOsOnlyConfinementLeg(leg.name),
    leg.name + " requires the provisioned OS envelope");
}

/**
 * The Phase-1 semantic report check (after structural validation): the bound
 * provisioning snapshot and pins, the legs (applicable, selection-scoped, detected,
 * undeclared withheld items), the linked driver inventory with every probe leg and
 * the runner leg re-derived, the route-inventory binding, the inventory classes and
 * codex-native decision, THE GATE-3 evidence rule, the derived aggregate exit, the
 * revision-bound GATE-1 platform artifacts and the evidence digest the review binds.
 */
export function phase1ReportError(value: unknown): string | undefined {
  const report = value as GateReport;
  if (report.phase !== "phase-1") return undefined;
  try {
    const snapshot = checkProvisioning(report);
    const context = reportGate3Context(report, snapshot);
    checkGateLegs(report, snapshot, context, true);
    checkDriverInventory(report, snapshot);
    checkInventory(report, parsePhase1Pins(report.pins));
    const gate3Errors = gate3EvidenceErrors(gateOf(report, "GATE-3").legs as unknown as readonly EvidencedLeg[], context, { structuralOnly: true });
    check(gate3Errors.size === 0, [...gate3Errors.values()][0] ?? "");
    checkOsConfinementPrerequisites(gateOf(report, "GATE-3").legs as readonly Leg[], snapshot);
    const outcomes = report.gates.map(g => g.outcome);
    check(report.aggregateUnsupported === (!outcomes.includes("fail") && outcomes.includes("unsupported")), "aggregateUnsupported does not match the gate outcomes");
  } catch (error) {
    return (error as Error).message;
  }
  return gate1EvidenceError(report);
}

/**
 * The launch binding of an exercised probe: the attempt challenge is DERIVED from this
 * revision, subject and nonce; the bootstrap and EVERY control receipt carry it and the
 * bound configuration digest (so controls copied from another route or revision fail);
 * two distinct workers equal to the bootstrap's, with distinct launcher-issued
 * challenges and issuance digests. The reader resolves the launcher's durable records
 * for this attempt, including each worker's principal, assignment and resources.
 */
function sharedCrossRunIssuance(
  first: LaunchIssuanceRecord, second: LaunchIssuanceRecord, attemptChallenge: string, digests: readonly string[],
): CrossRunIssuance | undefined {
  const binding = first.crossRun, other = second.crossRun;
  if (!binding || !other || binding.format !== "afw-cross-run-issuance/1" ||
      binding.attemptChallenge !== attemptChallenge || evidenceDigest(binding) !== evidenceDigest(other) ||
      binding.workers?.length !== 2 || !sameIds(binding.workers.map(worker => worker.issuanceDigest).sort(), [...digests].sort()) ||
      !binding.workers.every(worker => isRealDigest(worker.observationDigest)) ||
      binding.workers[0].observationDigest === binding.workers[1].observationDigest ||
      typeof binding.readPeerCheckout !== "boolean" || !isRealDigest(binding.resultsDigest)) return undefined;
  return binding;
}

function launchBindingError(probe: Exercised, issuanceOf?: LaunchIssuanceReader): string | undefined {
  const launch = probe.launch;
  if (!launch) return "an exercised GATE-2 route needs its launcher-owned launch binding";
  if (launch.revision !== probe.revision) return "the launch binding is for another revision";
  if (launch.subjectDigest !== evidenceDigest(probe.subject)) return "the launch binding is for another subject";
  if (launch.attemptChallenge !== launchChallengeOf(probe.revision, probe.subject, launch.nonce)) {
    return "the attempt challenge is not derived from this revision, subject and nonce";
  }
  const boot = probe.bootstrap!;
  if (boot.challenge !== launch.attemptChallenge || boot.configurationDigest !== launch.configurationDigest || boot.launcherRevision !== launch.launcherRevision) {
    return "the bootstrap is not bound to the launch";
  }
  if (probe.receipts.some(r => r.challenge !== launch.attemptChallenge || r.configurationDigest !== launch.configurationDigest)) {
    return "a control receipt is not bound to this launch (copied controls)";
  }
  if (boot.harnessStage?.route !== probe.subject.mode) return "harness-stage evidence is for another route";
  const [a, b] = launch.workers;
  const accounts = (list: readonly string[]) => list.map(x => x.toLowerCase()).sort();
  if (a.account.toLowerCase() === b.account.toLowerCase() || !sameIds(accounts([a.account, b.account]), accounts(boot.workers.map(w => w.workerIdentity)))) {
    return "the launch workers are not the bootstrap's two distinct workers";
  }
  if (a.workerChallenge === b.workerChallenge || a.workerChallenge === launch.attemptChallenge || b.workerChallenge === launch.attemptChallenge ||
      a.issuanceDigest === b.issuanceDigest) {
    return "the launch workers do not carry fresh, distinct launcher-issued challenges and issuances";
  }
  if (!issuanceOf) return "launcher issuance verification is required for exercised evidence";
  const issued = [];
  for (const worker of launch.workers) {
    const record = issuanceOf(worker.issuanceDigest);
    if (!record || record.attemptChallenge !== launch.attemptChallenge || record.workerChallenge !== worker.workerChallenge ||
        record.account.toLowerCase() !== worker.account.toLowerCase() || record.route !== probe.subject.mode ||
        record.launcherRevision !== launch.launcherRevision) {
      return "a launch worker is not the launcher's own issuance for this attempt, account and route";
    }
    const serialized = boot.workers.find(w => w.workerIdentity.toLowerCase() === worker.account.toLowerCase())!;
    if (!record.assignment?.attemptId || record.assignment.runId !== serialized.runId || record.assignment.opId !== serialized.heldOperation) {
      return "a bootstrap worker does not match its issued assignment";
    }
    if (!record.worktree || record.worktree !== serialized.worktree || record.brokerEndpoint !== serialized.brokerEndpoint ||
        record.grant !== serialized.grant || record.grantDigest !== serialized.grantDigest) {
      return "a bootstrap worker does not match its issued checkout, broker or grant";
    }
    const injection = probe.injectionWorkers?.find(w => w.workerIdentity.toLowerCase() === worker.account.toLowerCase());
    if (probe.injectionWorkers && (!injection || injection.attempt !== record.assignment.attemptId ||
        injection.grantDigest !== record.grantDigest || injection.brokerEndpoint !== record.brokerEndpoint)) {
      return "an injection worker does not match its issued assignment, broker or grant";
    }
    if (probe.receipts.some(r => r.workerIdentity.toLowerCase() === worker.account.toLowerCase() &&
        ((r.attemptId !== undefined && r.attemptId !== record.assignment.attemptId) ||
         (r.brokerEndpoint !== undefined && r.brokerEndpoint !== record.brokerEndpoint)))) {
      return "a control does not match its issued assignment or broker";
    }
    if (!record.principal?.trim() || !isRealDigest(record.configurationDigest) || !isRealDigest(record.bootstrapDigest)) {
      return "a launcher issuance lacks its principal, configuration or bootstrap digest";
    }
    issued.push(record);
  }
  if (issued[0]!.principal.toLowerCase() === issued[1]!.principal.toLowerCase()) return "the workers have the same issued principal";
  const boundary = probe.dimensions.executionBoundary;
  const owner = boundary.state === "observed" && issued.find(record => record.account.toLowerCase() === boundary.value.workerAccount.toLowerCase());
  if (!owner || !isRealDigest(owner.controlObservationDigest)) return "the bootstrap worker has no trusted launcher control observation";
  if (issued.some(record => record !== owner && record.harnessTurnRequested !== undefined)) {
    return "the non-report worker asked for a harness turn";
  }
  const stage = boot.harnessStage!;
  const carriesTurn = stage.denialPerformer === "harness-worker" || stage.turnOutcome !== undefined;
  if (carriesTurn && owner.harnessTurnRequested !== true) return "a harness turn was not requested by the report worker";
  if (!carriesTurn && owner.harnessTurnRequested !== undefined) return "the report worker's harness-turn request was not answered";
  if (launch.configurationDigest !== probeConfigurationDigestOf(issued)) return "the controls do not bind the issued configuration and bootstrap";
  if (owner.controlObservationDigest !== controlObservationDigestOf(controlObservationOf(boot, probe.receipts))) {
    return "the serialized bootstrap controls differ from the launcher observation";
  }
  const binding = sharedCrossRunIssuance(issued[0]!, issued[1]!, launch.attemptChallenge, [a.issuanceDigest, b.issuanceDigest]);
  if (!binding) return "both launcher worker records must bind the same trusted cross-run issuance";
  if (boundary.state !== "observed") return "missing observed execution boundary";
  const rows = boundary.value.crossRunControlDenial;
  if (binding.readPeerCheckout && rows.some(row => !row.peerWorktreeRead)) return "missing opted-in peer checkout read";
  if (binding.resultsDigest !== crossRunResultsDigestOf(rows)) return "serialized cross-run results differ from the launcher observation";
  const seal = binding.receiptBodies;
  if (!seal || !isRealDigest(seal.digest)) return "the launcher has no sealed cross-run receipt bodies";
  if (boot.runStore !== seal.runStore) return "the reported run-store target differs from the launcher binding";
  if (seal.digest !== crossRunReceiptBodiesDigestOf(rows, probe.receipts, boot.workers, boot.runStore)) {
    return "serialized cross-run receipt bodies or read opt-ins differ from the launcher observation";
  }
  return undefined;
}

/**
 * An exercised GATE-2 route's probe report must carry an OBSERVED execution boundary,
 * the verified production-matched bootstrap (spec 12.2, Decision 5) and its launch
 * binding checked against the launcher's own records. The GATE-2 engine uses the
 * returned defect for the route's evidence result.
 */
export function gate2ExercisedError(probe: ProbeReport, record?: CapabilityRecord, issuanceOf?: LaunchIssuanceReader): string | undefined {
  if (probe.outcome !== "exercised") return undefined;
  if (probe.dimensions.executionBoundary.state !== "observed") return "an exercised GATE-2 route needs an observed execution boundary";
  if (!probe.bootstrap || probe.bootstrap.launcherKind !== "production") return "an exercised GATE-2 route needs the verified production-matched bootstrap";
  if (record && record.states.executionBoundary !== "observed") return "the exercised route's capability record does not carry the observed execution boundary";
  try {
    const boundary = probe.dimensions.executionBoundary;
    checkHarnessStage(probe, boundary.value);
    const receipts = new Map(probe.receipts.map(receipt => [receipt.id, receipt]));
    checkDimensionActions(probe, receipts);
    const defect = launchBindingError(probe, issuanceOf);
    if (defect) return defect;
    checkBrokerToolEvidence(probe, { issuanceOf });
    const controls = boundary.controls.map(id => {
      const receipt = receipts.get(id);
      check(receipt, "missing evidence for executionBoundary");
      return [id, receipt] as const;
    });
    checkBoundary(probe, new Map(controls));
  }
  catch (error) { return (error as Error).message; }
}

/** Classify a verified probe for harness-dependent GATE-3 legs. */
export function hasHarnessWorkerDenials(probe: ProbeReport | undefined): boolean {
  if (probe?.outcome !== "exercised") return false;
  const boundary = probe.dimensions.executionBoundary;
  if (boundary.state !== "observed" || probe.bootstrap?.harnessStage?.denialPerformer !== "harness-worker") return false;
  try { checkHarnessStage(probe, boundary.value); return true; }
  catch { return false; }
}

/** On a verified probe, only the subprocess basis witnesses a hook process for the turn. */
export function hasWitnessedHarnessHookProcess(probe: ProbeReport | undefined): boolean {
  const turn = probe?.outcome === "exercised" ? probe.bootstrap?.harnessStage?.turn : undefined;
  return turn?.hookDelivery === "subprocess" && turn.hookBasis === "witnessed-hook-process" && hasHarnessWorkerDenials(probe);
}

/** Read the canonical spent history only from a verified probe. */
export function harnessTurnSpentAttemptsOf(probe: ProbeReport | undefined) {
  return probe?.outcome === "exercised" ? probe.bootstrap?.harnessStage?.turnSpentAttempts : undefined;
}

/** Read the weaker stage's outcome after verifying the probe and its launcher issuance. */
export function harnessTurnOutcomeOf(probe: ProbeReport | undefined) {
  return probe?.outcome === "exercised" ? probe.bootstrap?.harnessStage?.turnOutcome : undefined;
}

/** The GATE-2 evidence bundle verified at finalize. */
export interface Gate2EvidenceBundle {
  readonly probeReports: readonly unknown[];
  /** One mechanically derived record per exercised or unavailable route (none for a failed one). */
  readonly records: readonly unknown[];
  readonly registry: unknown;
}

type RouteEvidenceLink = Pick<ReportRoute, "probeId" | "revision" | "digest" | "subject" | "outcome"> & {
  readonly prerequisites?: readonly ProvisioningItemId[];
};

/**
 * Verify production probe evidence through this issuance-aware entry point. It binds
 * the body, derived record, controller authority and run-store target to the issued route.
 * Linked capability and tool checks verify consistency with the report body.
 */
export function verifyRouteEvidence(
  route: RouteEvidenceLink, revision: string, raw: unknown, record: unknown, issuanceOf: LaunchIssuanceReader,
): ProbeReport {
  const result = validate("probe-report", raw);
  check(result.ok, formatErrors(result.errors));
  const probe = raw as ProbeReport;
  check(probe.probeId === route.probeId, "probe id mismatch");
  check(probe.revision === route.revision && route.revision === revision, "revision mismatch");
  check(probe.evidenceDigest === route.digest, "digest mismatch");
  check(canonical(probe.subject) === canonical(route.subject), "subject mismatch");
  check(probe.outcome === route.outcome, "outcome mismatch");
  if (probe.outcome === "unavailable") {
    const ids = route.prerequisites;
    check(ids?.length && probe.prerequisite.state === prerequisiteStateOf(ids) && probe.prerequisite.reason === formatPrerequisiteReason(ids),
      "prerequisite state or reason differs from the named items");
  }
  if (probe.outcome === "failed") {
    check(record === undefined, "has a capability record for a failed probe");
  } else {
    check(record !== undefined, "has no capability record");
    verifyCapabilityEvidence(record, probe);
  }
  const defect = gate2ExercisedError(probe, record as CapabilityRecord | undefined, issuanceOf);
  check(!defect, defect ?? "");
  return probe;
}

/**
 * Verify the driver inventory of a (structurally valid) Phase-1 report. FIRST against
 * the trusted, revision-bound route inventory (the EXPECTED rows: ordered route names,
 * table-owned subject fields and requirements, and the bound digest), THEN against the
 * bundle: every probe report validates and is linked by exactly one route; every
 * exercised route carries an observed boundary, the production bootstrap and a launch
 * binding the launcher's own issuance records confirm, with a challenge no other route
 * shares; every record verifies against its report; the registry equals the tools of
 * the exercised reports (a correctly linked FAILED probe — failure receipt, no record —
 * is retained and contributes no tool row).
 */
export function verifyDriverInventoryEvidence(
  report: Pick<Phase1Report, "revision" | "drivers" | "routeInventoryDigest" | "host" | "pins">,
  bundle: Gate2EvidenceBundle,
  expected: RouteInventory,
  issuanceOf: LaunchIssuanceReader,
  runner: Phase1RunnerTuple,
): ProbeReport[] {
  check(expected.revision === report.revision, "the trusted route inventory is for another revision");
  check(runner?.revision === report.revision, "the trusted runner and pins are missing or for another revision");
  check(runner.hostOS === "windows" && runner.host === report.host, "the report is for another designated Windows host");
  check(canonical(parsePhase1Pins(report.pins)) === canonical(runner.pins), "the reported pins differ from the central pins at this revision");
  for (const id of PHASE1_DRIVER_IDS) {
    const rows = checkRouteList(id, expected.drivers[id]);
    const routes = routesOf(report, id);
    check(routes.length === rows.length, "driver " + id + " lists " + routes.length + " route(s); the shipped table has " + rows.length);
    rows.forEach((row, index) => {
      const route = routes[index]!;
      check(route.route === row.route, "driver " + id + " route " + index + " is " + route.route + "; the shipped table lists " + row.route);
      for (const field of ["driver", "harness", "mode", "adapterVersion"] as const) {
        check(route.subject[field] === row.subject[field], "driver " + id + " route " + row.route + " subject " + field + " differs from the shipped table");
      }
      check(route.requires.paid === row.requires.paid && sameIds(canonicalPrerequisites(route.requires.routeItems), canonicalPrerequisites(row.requires.routeItems)),
        "driver " + id + " route " + row.route + " requirements differ from the shipped table");
    });
  }
  check(report.routeInventoryDigest === routeInventoryDigest(expected), "the bound route-inventory digest differs from the trusted inventory");
  const byId = new Map<string, ProbeReport>();
  for (const raw of bundle.probeReports) {
    const result = validate("probe-report", raw);
    check(result.ok, formatErrors(result.errors));
    const probe = raw as ProbeReport;
    check(!byId.has(probe.probeId), "duplicate probe report " + probe.probeId);
    byId.set(probe.probeId, probe);
  }
  const records = new Map<string, unknown>();
  for (const raw of bundle.records) {
    const ref = (raw as CapabilityRecord | null)?.probeReportRef;
    check(ref && typeof ref.probeId === "string", "a bundled capability record has no probe report link");
    check(!records.has(ref.probeId), "two bundled records link probe report " + ref.probeId);
    records.set(ref.probeId, raw);
  }
  const linked = new Set<string>();
  const challenges = new Set<string>();
  const issuances = new Set<string>();
  for (const id of PHASE1_DRIVER_IDS) {
    for (const route of routesOf(report, id)) {
      const where = "driver " + id + " route " + route.route;
      const probe = byId.get(route.probeId);
      check(probe, where + " links a missing probe report");
      check(!linked.has(route.probeId), "probe report " + route.probeId + " is linked twice");
      linked.add(route.probeId);
      try {
        verifyRouteEvidence(route, report.revision, probe, records.get(route.probeId), issuanceOf);
        if (probe.outcome === "exercised") {
          const defect = exercisedSubjectError(probe.subject, id, route.route, runner.pins, runner.policy);
          check(!defect, defect ?? "");
        }
      } catch (error) {
        throw new Error(where + ": " + (error as Error).message);
      }
      if (probe.outcome === "exercised") {
        const launch = probe.launch!;
        check(!challenges.has(launch.attemptChallenge), where + " reuses another route's attempt challenge (copied controls)");
        challenges.add(launch.attemptChallenge);
        for (const worker of launch.workers) {
          check(!issuances.has(worker.issuanceDigest), where + " reuses another route's launcher issuance");
          issuances.add(worker.issuanceDigest);
        }
      }
    }
  }
  check(linked.size === byId.size, "a supplied probe report is linked by no driver route");
  check(records.size === [...linked].filter(id => byId.get(id)!.outcome !== "failed").length, "a bundled capability record links no route");
  // A failed probe is retained and linked, but it is never exercised-tool evidence.
  verifyHarnessToolsEvidence(bundle.registry, bundle.probeReports.filter(raw => (raw as ProbeReport).outcome !== "failed"), issuanceOf);
  return [...byId.values()];
}

/**
 * Verify the evidence of every passing required real GATE-3 leg at finalize: each
 * route and confinement reference resolves to a bundled EXERCISED probe report of this
 * report that satisfies `gate2ExercisedError`. Confinement binds the report's production
 * bootstrap digest and the actual principals from issuance. Each artifact's digest holds and its mechanism verifier
 * (injected, owned by the leg's task) accepts it. A missing verifier, artifact or
 * report fails closed.
 */
export interface Gate3Artifacts {
  readonly artifact: (path: string) => unknown | undefined;
  readonly verifiers: Readonly<Partial<LegArtifactVerifiers>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPair(value: unknown): value is readonly [unknown, unknown] {
  return Array.isArray(value) && value.length === 2 && Object.hasOwn(value, 0) && Object.hasOwn(value, 1);
}

function portablePath(value: unknown): value is string {
  return typeof value === "string" && !/[\\:\x00-\x1f]/.test(value) &&
    value.split("/").every(part => part !== "" && part !== "." && part !== "..");
}

function issuedPathKey(issued: LaunchIssuanceRecord, file: string): string {
  return issued.checkoutIdentity?.startsWith("windows:") ? file.toLowerCase() : file;
}

function portableRunStore(value: unknown): value is string {
  return typeof value === "string" && portablePath(value.replace(/^(?:\.\.\/)+/, "")) && value.split("/").at(-1) === "runs";
}

function verifiedRunStoreRights(issued: LaunchIssuanceRecord, store: string): boolean {
  const rights = issued.runStoreRights;
  const directory = store + "/" + issued.assignment.runId;
  return isRunId(issued.assignment.runId) && issued.runDirectory === directory && rights?.registryRoot === store &&
    rights.principal === issued.principal && rights.registryDeny === "subtree" &&
    rights.rootAccess === "none" && rights.peerAccess === "none" && rights.ownerRead?.directory === directory &&
    rights.ownerRead.access === "read-only" && rights.ownerRead.grantDigest === ownerRunStoreGrantDigest(issued.principal, directory) &&
    verifiesRunStoreAccess(issued.runStoreAccess, issued.principal);
}

function isFilesystemIdentity(identity: unknown): identity is string {
  return typeof identity === "string" &&
    /^(?:windows:[a-f0-9]{8}:[a-f0-9]{8}:[a-f0-9]{8}|posix:[a-f0-9]+:[a-f0-9]+)$/.test(identity);
}

function verifyOsCrossRunReceiptBodies(
  seal: NonNullable<CrossRunIssuance["receiptBodies"]>,
  issued: readonly [LaunchIssuanceRecord, LaunchIssuanceRecord],
  digests: readonly [string, string],
): void {
  const reason = "cross-run-denials needs sealed cross-run receipt bodies for both issued workers in launcher order";
  const proof = seal.osControls;
  check(portableRunStore(seal.runStore) && proof && isPair(proof.workers) &&
    issued.every(worker => isFilesystemIdentity(worker.checkoutIdentity) && verifiedRunStoreRights(worker, seal.runStore)) &&
    issued[0].checkoutIdentity !== issued[1].checkoutIdentity, reason);
  const { workers } = proof;
  check(seal.digest === osCrossRunReceiptBodiesDigestOf(seal.runStore, workers), "cross-run receipt bodies digest differs from the launcher seal");
  const files = new Set<string>();
  for (const i of [0, 1] as const) {
    const worker = issued[i], peer = issued[i === 0 ? 1 : 0];
    const evidence = workers[i];
    check(evidence?.issuanceDigest === digests[i] && Array.isArray(evidence.receipts) &&
      evidence.receipts.length === 2 * OS_CROSS_RUN_PAIRED_ACTIONS.length + 1, reason);
    const receipts = evidence.receipts;
    const checkout = receipts.find(receipt => receipt?.action === "peer-checkout-read" && receipt.outcome === "denied")?.target;
    check(portablePath(peer.worktree) && portablePath(checkout) && checkout.startsWith(peer.worktree + "/") &&
      !checkout.slice(peer.worktree.length + 1).includes("/") && checkout === peer.crossRunControlFile &&
      isRunId(peer.assignment.runId), reason);
    const registry = peer.runDirectory + "/registry.json";
    const parent = peer.checkoutIdentity!;
    const file = receipts.find(receipt => receipt?.action === "peer-checkout-read" && receipt.outcome === "allowed")?.fileIdentity;
    check(isFilesystemIdentity(file) && file.split(":", 2).join(":") === parent.split(":", 2).join(":") &&
      !issued.some(worker => worker.checkoutIdentity === file) && !files.has(file), reason);
    files.add(file);
    const matchesIdentity = (action: string, outcome: string, receipt: typeof receipts[number]) => {
      const checkoutControl = outcome === "allowed" && (action === "peer-checkout-read" || action === "peer-checkout-write");
      return receipt.parentIdentity === (checkoutControl ? parent : undefined) && receipt.fileIdentity === (checkoutControl ? file : undefined) &&
        receipt.linkCount === (checkoutControl ? 1 : undefined);
    };
    const receiptMatches = (action: string, outcome: "denied" | "allowed", actor: string, target: string) =>
      receipts.filter(receipt => receipt?.action === action && receipt.outcome === outcome).length === 1 &&
      receipts.some(receipt => receipt?.action === action && receipt.outcome === outcome && receipt.actor === actor &&
        receipt.target === target && isRealDigest(receipt.measurementDigest) && matchesIdentity(action, outcome, receipt) &&
        receipt.ownerReadGrantDigest === (action === "run-store-read" && outcome === "allowed"
          ? peer.runStoreRights!.ownerRead.grantDigest : undefined));
    for (const action of OS_CROSS_RUN_PAIRED_ACTIONS) {
      const target = action === "run-store-read" ? registry
        : action === "peer-checkout-read" || action === "peer-checkout-write" ? checkout : peer.assignment.runId;
      check(receiptMatches(action, "denied", worker.principal, target) &&
        receiptMatches(action, "allowed", peer.principal, target), reason);
    }
    check(receiptMatches("run-store-write", "denied", worker.principal, registry), reason);
  }
}

function osControlIssuances(
  artifact: unknown, name: OsOnlyConfinementLeg, revision: string, issuanceOf?: LaunchIssuanceReader,
): readonly [LaunchIssuanceRecord, LaunchIssuanceRecord] {
  check(isRecord(artifact) && artifact.format === "afw-gate3-confinement/1" && artifact.source === "production" &&
    artifact.revision === revision && artifact.mechanism === name, name + " needs a production OS control confinement record");
  const { issuances, attemptNonce } = artifact;
  check(isPair(issuances) && isRealDigest(issuances[0]) && isRealDigest(issuances[1]), name + " needs two launcher-issued OS workers");
  const digests = [issuances[0], issuances[1]] as const;
  const first = issuanceOf?.(digests[0]);
  const second = issuanceOf?.(digests[1]);
  check(first && second && first.principal?.trim() && second.principal?.trim() && first.principal.toLowerCase() !== second.principal.toLowerCase() &&
    first.assignment?.runId && second.assignment?.runId && first.assignment.runId !== second.assignment.runId,
    name + " needs two distinct issued principals for the same OS control exercise");
  check(first.launcherRevision === revision && second.launcherRevision === revision, name + " needs issuances bound to the report revision");
  check(typeof attemptNonce === "string" && attemptNonce.trim(), name + " needs a nonce for the OS control attempt challenge");
  const challenge = osControlChallengeOf(revision, attemptNonce);
  check(first.attemptChallenge === challenge && second.attemptChallenge === challenge, name + " needs issuances bound to the OS control attempt challenge");
  const left = first.osControlWorker, right = second.osControlWorker;
  const ordered = left?.workerIds;
  check(Array.isArray(ordered) && ordered.length === 2 && typeof ordered[0] === "string" && ordered[0].trim() &&
    typeof ordered[1] === "string" && ordered[1].trim() && ordered[0] !== ordered[1] &&
    Array.isArray(right?.workerIds) && sameIds(ordered, right.workerIds) &&
    left?.workerId === ordered[0] && right.workerId === ordered[1], name + " needs the launcher-issued OS worker order");
  check(isRealDigest(first.controlObservationDigest) && isRealDigest(second.controlObservationDigest),
    name + " needs both launcher control observations");
  let observer: string | undefined;
  if (name === "cross-run-denials") {
    const binding = sharedCrossRunIssuance(first, second, challenge, digests);
    const seal = binding?.receiptBodies;
    check(binding && seal?.runStore && isRealDigest(seal.digest), name + " needs the same sealed cross-run issuance with receipt bodies on both records");
    check(binding.readPeerCheckout === true, name + " needs observed peer checkout reads on the launcher seal");
    check(isRecord(artifact.seal) && canonical(artifact.seal) === canonical(seal),
      name + " does not bind the sealed cross-run receipt bodies");
    verifyOsCrossRunReceiptBodies(seal, [first, second], digests);
    observer = binding.observer;
  } else {
    check(first.grant === "workspace-write" && second.grant === "workspace-write", name + " needs two workspace-write issuances");
    check([first, second].every(issued => {
      const store = issued.runStoreRights?.registryRoot;
      return portableRunStore(store) && verifiedRunStoreRights(issued, store);
    }), name + " needs launcher-verified run-store rights for both workers");
    const binding = first.gitAdmin;
    const workers = binding?.workers;
    check(binding && second.gitAdmin && binding.format === "afw-git-admin-issuance/1" && binding.attemptChallenge === challenge &&
      Array.isArray(workers) && workers.length === 2 && sameIds(workers.map(worker => worker.issuanceDigest), digests) &&
      canonical(binding) === canonical(second.gitAdmin), name + " needs the same sealed git-admin issuance on both records");
    const dir = binding.commonDirectory;
    check(portablePath(dir) && dir === first.gitCommonDirectory && dir === second.gitCommonDirectory &&
      [first, second].every(issued => portablePath(issued.worktree) && dir !== issued.worktree && !dir.startsWith(issued.worktree + "/")),
    name + " needs the launcher-issued git common directory");
    check([first, second].every((issued, i) => {
      const worker = workers[i]!;
      return isRealDigest(worker.observationDigest) && (worker.denial === "EACCES" || worker.denial === "EPERM") &&
        portablePath(worker.target) && worker.target.startsWith(dir + "/") && !worker.target.slice(dir.length + 1).includes("/") &&
        portablePath(worker.ownTarget) && worker.ownTarget.startsWith(issued.worktree + "/") &&
        worker.ownWriteDigest === evidenceDigest(issued.assignment.runId);
    }), name + " needs the sealed git-admin observations for both workers");
    check(workers.every((worker, i) => {
      const trials = worker.trials;
      const issued = i === 0 ? first : second;
      const checkout = issued.worktree;
      const baseline = issued.gitAdminBaseline;
      const key = (target: string) => issuedPathKey(issued, target);
      const positives = new Set([key(worker.ownTarget)]);
      const targets = new Set([key(worker.target)]);
      return isFilesystemIdentity(issued.checkoutIdentity) && baseline && Number.isSafeInteger(worker.pid) && worker.pid! > 0 &&
        worker.principal === issued.principal && worker.pid !== workers[1 - i]?.pid &&
        Array.isArray(trials) && trials.length === GIT_ADMIN_SUPPLEMENTAL_TRIALS.length &&
        GIT_ADMIN_SUPPLEMENTAL_TRIALS.every((kind, i) => {
          const trial = trials[i];
          const positive = trial?.positiveControl;
          const existing = kind === "config-write" || kind === "head-write";
          const bytes = gitAdminPositiveValue(kind, issued.assignment.runId, challenge);
          const digest = "sha-256:" + createHash("sha256").update(bytes).digest("hex");
          if (!positive || !portablePath(positive.target) || !positive.target.startsWith(checkout + "/") ||
              positive.target !== baseline.absentPositiveTargets?.[kind] ||
              positives.has(key(positive.target)) || positive.afterDigest !== digest ||
              (existing ? !isRealDigest(positive.beforeDigest) || positive.beforeDigest === positive.afterDigest : positive.beforeDigest !== null)) return false;
          positives.add(key(positive.target));
          if (!portablePath(trial.target) || targets.has(key(trial.target))) return false;
          targets.add(key(trial.target));
          return trial.kind === kind && trial.pid === worker.pid && trial.principal === worker.principal &&
            (trial.denial === "EACCES" || trial.denial === "EPERM") && trial.target.startsWith(dir + "/") &&
            gitAdminTrialTargetMatches(kind, trial.target.slice(dir.length + 1)) &&
            (existing ? isRealDigest(trial.contentDigest) && trial.contentDigest === baseline.content?.[kind] : trial.contentDigest === null);
        });
    }), name + " needs the complete sealed git-admin trial set for both workers");
    check(isRecord(artifact.gitAdmin) && canonical(artifact.gitAdmin) === canonical(binding),
      name + " does not bind the sealed git-admin observations");
    observer = binding.observer;
  }
  check(typeof observer === "string" && observer.trim(), name + " needs the launcher seal's observer authority");
  const expectedControls = osConfinementControlsOf(name, observer);
  const { controls, principals, controlObservations } = artifact;
  check(Array.isArray(controls) && controls.length === expectedControls.length &&
    expectedControls.every(expected => controls.some((control: unknown) => isRecord(control) &&
      control.action === expected.action && control.denied === true && control.positiveControl === true && control.observer === observer)),
  name + " controls differ from the launcher seal");
  check(isPair(principals) && [first, second].every((issued, i) => {
    const principal = principals[i];
    return typeof principal === "string" && principal.toLowerCase() === issued.principal.toLowerCase();
  }), name + " does not bind both issued principals");
  check(isPair(controlObservations) && [first, second].every((issued, i) => {
    const observation = controlObservations[i];
    return isRecord(observation) && isRecord(observation.controls) && observation.sentinelUnchanged === true &&
      observation.newTargetAbsent === true && controlObservationDigestOf(observation) === issued.controlObservationDigest &&
      Object.values(observation.controls).every(receipt => isRecord(receipt) && receipt.outcome !== "fail");
  }), name + " does not bind both launcher bootstrap observations");
  for (const issued of [first, second]) {
    const token = issued.creationToken;
    const required = name + " needs native creation-time token evidence for both issued workers";
    check(token?.source === "native" && isWindowsCreationTokenFacts(token.facts) &&
      (token.policy === undefined || token.policy === "accepted"), required);
    const refusal = windowsWorkerTokenPolicyError(token.facts, issued.principal);
    if (refusal) throw new Error(required + " under the worker token policy: " + refusal);
  }
  return [first, second];
}

/** Verify a single leg after checking the GATE-3 selection rule. */
export function gate3LegArtifactError(
  leg: EvidencedLeg, revision: string, verified: ReadonlyMap<string, ProbeReport>,
  artifacts: Gate3Artifacts | undefined, issuanceOf?: LaunchIssuanceReader,
): string | undefined {
  if (leg.kind !== "real" || leg.outcome !== "pass" || !(REQUIRED_REAL_LEGS as readonly string[]).includes(leg.name)) return undefined;
  try {
    const name = leg.name as RequiredRealLeg;
    check(artifacts, name + " has no mechanism artifact reader");
    const referenced: ProbeReport[] = [];
    for (const ref of leg.evidence ?? []) {
      if (ref.kind === "artifact") continue;
      const probe = verified.get(ref.probeId);
      check(probe?.outcome === "exercised" && probe.revision === revision &&
        probe.evidenceDigest === ref.digest && probe.subject.driver === ref.driver, name + " references a probe without verified exercised evidence");
      check(!requiresHarnessTurn(name) || hasHarnessWorkerDenials(probe), name + " requires " + HARNESS_TURN_PREREQUISITE + " on each selected route");
      if (ref.kind === "confinement") {
        const boot = probe.bootstrap!;
        check(evidenceDigest(boot) === ref.bootstrapDigest, name + " confinement does not bind the route's production bootstrap");
        const principals = probe.launch!.workers.map(w => issuanceOf?.(w.issuanceDigest)?.principal?.toLowerCase());
        check(principals.every(Boolean) && principals[0] !== principals[1] &&
          sameIds(principals.sort() as string[], ref.principals.map(p => p.toLowerCase()).sort()),
          name + " confinement principals are not the two distinct issued principals");
      }
      referenced.push(probe);
    }
    for (const ref of leg.evidence ?? []) {
      if (ref.kind !== "artifact") continue;
      check(ref.mechanism === name && ref.source === "production" && isGate3ArtifactPath(ref.path, revision),
        name + " does not link its own production mechanism");
      const artifact = artifacts.artifact(ref.path);
      check(artifact !== undefined, name + " artifact " + ref.path + " is not bundled");
      check(evidenceDigest(artifact) === ref.digest, name + " artifact " + ref.path + " digest mismatch");
      check(isRecord(artifact) && artifact.source === "production" && artifact.revision === revision && artifact.mechanism === name,
        name + " artifact body must establish the production mechanism at this revision");
      const issuances = isOsOnlyConfinementLeg(name) ? osControlIssuances(artifact, name, revision, issuanceOf) : undefined;
      const verify = Object.hasOwn(artifacts.verifiers, name) ? artifacts.verifiers[name] : undefined;
      check(typeof verify === "function", name + " has no injected verifier for mechanism " + ref.mechanism);
      const problem = verify(artifact, { revision, leg: name, routes: referenced, ...(issuances && { issuances }) });
      check(problem === undefined, name + " artifact does not establish the leg: " + problem);
    }
  } catch (error) {
    return (error as Error).message;
  }
  return undefined;
}

function verifyGate3Evidence(report: Omit<Phase1Report, "independentVerification">, probes: readonly ProbeReport[], artifacts: Gate3Artifacts,
  issuanceOf: LaunchIssuanceReader, runner: Phase1RunnerTuple, provisioning: RevisionBoundProvisioning): void {
  const legs = gateOf(report, "GATE-3").legs as readonly Leg[];
  const snapshot = verifyBoundProvisioningSnapshot(report.revision, provisioning, checkProvisioning(report));
  const context = reportGate3Context(report, snapshot, runner.modelFamilies, probes);
  const errors = gate3EvidenceErrors(legs, context);
  check(errors.size === 0, [...errors.values()][0] ?? "");
  checkGateLegs(report, snapshot, context);
  checkOsConfinementPrerequisites(legs, snapshot);
  if (detectedMissing(snapshot).includes("operator.live-spend-consent")) {
    check(!legs.some(leg => leg.outcome === "pass" && requiresHarnessTurn(leg.name)),
      "a harness-turn GATE-3 pass requires operator.live-spend-consent");
  }
  const byId = new Map(probes.map(probe => [probe.probeId, probe]));
  for (const leg of legs) {
    const problem = gate3LegArtifactError(leg, report.revision, byId, artifacts, issuanceOf);
    check(!problem, problem ?? "");
  }
}

export function verifyLegEvidence(
  report: Phase1Report, bundle: Phase1CandidateEvidence["bundle"] & Pick<Gate3Artifacts, "artifact">,
  verifiers: Gate3Artifacts["verifiers"], issuanceOf: LaunchIssuanceReader, expected: RouteInventory, runner: Phase1RunnerTuple,
  provisioning: RevisionBoundProvisioning,
): void {
  verifyInventoryConformanceBinding(report, bundle.inventoryConformance);
  verifyGate3Evidence(report, verifyDriverInventoryEvidence(report, bundle, expected, issuanceOf, runner),
    { artifact: bundle.artifact, verifiers }, issuanceOf, runner, provisioning);
  // Direct bundle verification also checks unselected routes against the bound detection.
  checkDriverInventory(report, report.provisioning as unknown as ProvisioningSnapshot);
  checkInventory(report, runner.pins);
  const bindingError = gate1EvidenceError(report);
  check(!bindingError, bindingError ?? "");
}

/**
 * Verify the bundled codex-native portable-route decision AND the conformance result it
 * rests on: both parse and their digests hold; the decision equals the inventory
 * reference (including the conformance digest); the conformance result ran the PINNED
 * Codex through the portable install route at this revision, with an outcome matching
 * the decision (an accepted result: tests ran, none failed). Returns the decision.
 */
export function verifyCodexPortableDecision(
  raw: unknown, report: Pick<Phase1Report, "inventory" | "pins" | "revision">, conformanceRaw: unknown, installRunOf: CodexInstallRunReader,
): CodexPortableDecision {
  const decision = parseCodexPortableDecision(raw);
  const conformance = parseCodexPortableConformance(conformanceRaw);
  const item = report.inventory.find(i => i.name === "codex-native");
  const ref = item?.decision;
  check(ref, "codex-native carries no portable-route decision reference");
  check(canonical(codexDecisionRefOf(decision)) === canonical(ref), "the bundled codex decision differs from the inventory reference");
  check(decision.revision === report.revision && conformance.revision === report.revision, "the codex portable-route decision is stale (another revision)");
  const pins = parsePhase1Pins(report.pins);
  check(pins.harnesses.codex !== null && decision.codexVersion === pins.harnesses.codex && conformance.codexVersion === pins.harnesses.codex,
    "the codex decision was not established for the pinned Codex version");
  check(decision.evidence.digest === conformance.resultDigest && decision.evidence.suite === conformance.suite,
    "the codex decision does not rest on the bundled conformance result");
  check(conformance.installRoute === CODEX_PORTABLE_INSTALL_ROUTE, "the conformance result did not exercise the portable install route");
  if (decision.decision === "portable-accepted") {
    check(conformance.outcome === "accepted" && conformance.tests.passed > 0 && conformance.tests.failed === 0,
      "an accepted decision needs a conformance result that ran and passed every test");
  } else {
    check(conformance.outcome === "rejected" && conformance.tests.failed > 0, "a rejecting decision needs a conformance result that recorded the rejection");
  }
  const run = installRunOf?.(conformance.resultDigest);
  check(run?.runId?.trim() && run.resultDigest === conformance.resultDigest,
    "the conformance result has no verified independent install-run witness");
  return decision;
}

/** Evidence read independently of the candidate at assembly and again at finalize. */
export interface Phase1CandidateEvidence {
  readonly routeInventory: RouteInventory;
  readonly runner: Phase1RunnerTuple;
  readonly provisioning: RevisionBoundProvisioning;
  readonly bundle: Gate2EvidenceBundle & { readonly inventoryConformance: unknown };
  readonly launcherIssuance: LaunchIssuanceReader;
  readonly gate3Artifacts: Gate3Artifacts;
  readonly codex?: { readonly decision: unknown; readonly conformance: unknown; readonly installRun: CodexInstallRunReader };
}

/** Verify the revision-bound tagged conformance result and the inventory flags derived from it. */
function verifyInventoryConformanceBinding(report: Pick<Phase1Report, "revision" | "inventory" | "inventoryConformanceDigest">, raw: unknown): void {
  const object = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  check(object(raw) && raw.format === "afw-inventory-conformance/1", "missing or malformed inventory conformance artifact");
  check(raw.revision === report.revision, "the inventory conformance artifact is for another revision");
  check(isRealDigest(report.inventoryConformanceDigest) && evidenceDigest(raw) === report.inventoryConformanceDigest,
    "the inventory conformance digest differs from the bundled artifact");
  const keys = Object.keys(raw).sort().join();
  const tally = new Map<string, boolean>();
  if (raw.completed === true) {
    check(keys === "completed,format,revision,tally" && object(raw.tally) &&
      Object.keys(raw.tally).length === PHASE1_INVENTORY_ITEMS.length, "malformed inventory conformance tally");
    for (const name of PHASE1_INVENTORY_ITEMS) {
      const entry = Object.hasOwn(raw.tally, name) ? raw.tally[name] : undefined;
      check(object(entry) && Object.keys(entry).length === 2 && count(entry.passed) && count(entry.failed),
        "malformed inventory conformance count for " + name);
      tally.set(name, entry.passed > 0 && entry.failed === 0);
    }
  } else {
    check(raw.completed === false && keys === "completed,error,format,revision" && typeof raw.error === "string" && raw.error.trim(),
      "malformed inventory conformance failure");
  }
  for (const item of report.inventory) {
    check(item.offlineValidated === (tally.get(item.name) ?? false),
      "inventory conformance tally disagrees with offlineValidated for " + item.name);
  }
}

/**
 * Candidate preflight catches a tuple inconsistent even with its own declared pins.
 * The independent runner and revision pins are checked by the bundle verifier.
 */
export function candidateSubjectError(report: Phase1Report): string | undefined {
  const pins = parsePhase1Pins(report.pins);
  for (const id of PHASE1_DRIVER_IDS) {
    for (const route of routesOf(report, id)) {
      if (route.outcome !== "exercised") continue;
      const problem = exercisedSubjectError(route.subject, id, route.route, pins);
      if (problem) return "driver " + id + " route " + route.route + " " + problem;
    }
  }
  return undefined;
}

export function verifyPhase1CandidateEvidence(report: Omit<Phase1Report, "independentVerification">, input: Phase1CandidateEvidence): void {
  verifyInventoryConformanceBinding(report, input.bundle.inventoryConformance);
  const probes = verifyDriverInventoryEvidence(report, input.bundle, input.routeInventory, input.launcherIssuance, input.runner);
  verifyGate3Evidence(report, probes, input.gate3Artifacts, input.launcherIssuance, input.runner, input.provisioning);
  if (report.inventory.some(item => item.name === "codex-native" && item.liveProvisioning === "not-applicable")) {
    check(input.codex, "a Codex-native exemption needs a verified independent install-run witness");
    verifyCodexPortableDecision(input.codex.decision, report, input.codex.conformance, input.codex.installRun);
  }
}

/** Derive the platform summaries and GATE-1 result from the content-bound artifacts. */
function gate1EvidenceError(value: unknown): string | undefined {
  const report = value as GateReport;
  if (report.phase !== "phase-1") return undefined;
  const passingGate = report.gates.find(g => g.id === "GATE-1")?.outcome === "pass";
  for (const platform of ["windows", "linux"] as const) {
    const summary = report.gate1Evidence[platform];
    const { artifact } = summary;
    if (artifact.platform !== platform || artifact.revision !== report.revision || summary.revision !== report.revision || summary.evidenceDigest !== evidenceDigest(artifact)) return platform + " fixture evidence binding mismatch";
    const ids = new Set(artifact.results.map(row => row.id));
    const complete = artifact.results.length === 49 && Array.from({ length: 49 }, (_, i) => ids.has("F" + (i + 1))).every(Boolean);
    const passed = complete && artifact.results.every(r => r.outcome === "pass" && r.selfTest.acceptedGood && r.selfTest.rejectedBad);
    if (summary.resultCount !== artifact.results.length || summary.allPassed !== passed || (passingGate && !passed)) return platform + " fixture results do not support GATE-1";
  }
  const { independentVerification, evidenceDigest: digest, ...evidence } = report;
  if (evidenceDigest(evidence) !== digest || independentVerification.boundEvidenceDigest !== digest || independentVerification.boundRevision !== report.revision) {
    return "gate report digest or reviewed revision does not bind the fixture evidence";
  }
  return undefined;
}
