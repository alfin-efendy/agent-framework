// Offline evidence built from the original contract fixtures for verifier tests.
import { createHash } from "node:crypto";
import {
  controlObservationDigestOf, controlObservationOf, crossRunReceiptBodiesDigestOf, crossRunResultsDigestOf, evidenceDigest, formatPrerequisiteReason, launchChallengeOf, loadFixture, parsePhase1Pins, PHASE1_DRIVER_IDS,
  GIT_ADMIN_SUPPLEMENTAL_TRIALS, gitAdminPositiveValue, isOsOnlyConfinementLeg, osConfinementControlsOf, osControlChallengeOf, osCrossRunReceiptBodiesDigestOf, OS_CROSS_RUN_PAIRED_ACTIONS,
  isHarnessTurnRouteConditionOutcome,
  ownerRunStoreGrantDigest, type GitAdminIssuanceBaseline,
  prerequisiteStateOf, probeConfigurationDigestOf, reportRouteInventory, routeInventoryDigest, PROBE_PROGRAM_BOUNDARY_LIMITATION,
  type CrossRunIssuance, type GitAdminIssuance, type HarnessId, type HarnessTurnOutcome, type HarnessTurnSpentAttempts, type LaunchIssuanceRecord, type OsCrossRunReceipt,
  type OsCrossRunWorkerReceipts, type Phase1CandidateEvidence, type Phase1RunnerTuple, type ProbeReport, type RouteInventory,
} from "../src/index.ts";
import passFixture from "../test-fixtures/gate-report/phase1.json";
import codexDecision from "../test-fixtures/gate-report/phase1-codex-decision.json";
import codexConformance from "../test-fixtures/gate-report/phase1-codex-conformance.json";

type Report = Record<string, any>;
const clone = <T>(value: T): T => structuredClone(value);
const fixturePrincipalOf = (account: string) => "principal-" + account;
const PASS = passFixture as Report;
const PINS = parsePhase1Pins(PASS.pins);

export const probeGood = loadFixture("probe-report", "good") as ProbeReport & Report;
const recordGood = loadFixture("capability-record", "good") as Report;

export function substituteSentinel(probe: Report, record: Report): void {
  for (const key of ["executorWrite", "hookWrite", "harnessWrite", "outsideReadback"]) {
    const receipt = probe.receipts.find((row: Report) => row.id === probe.bootstrap.controls[key]);
    receipt.target = "read-only/other-sentinel.txt";
    if (key === "executorWrite") {
      const digest = evidenceDigest(receipt);
      probe.dimensions.executionBoundary.value.executorReceipt.digest = digest;
      record.executionBoundary.executorReceipt.digest = digest;
    }
  }
}

export function substituteCrossRunBody(field: "run-store" | "controller" | "read opt-in") {
  return (probe: Report, record: Report): void => {
    const [first, second] = probe.bootstrap.workers;
    if (field === "run-store") {
      probe.bootstrap.runStore = "alternate-runs";
      for (const receipt of probe.receipts) if (receipt.action === "runStore") receipt.target = probe.bootstrap.runStore;
    } else if (field === "controller") {
      const grantDigest = evidenceDigest("other controller grant");
      for (const receipt of probe.receipts) {
        if (receipt.workerIdentity === second.controlIdentity) Object.assign(receipt, { workerIdentity: "other-controller", grantDigest });
      }
      second.controlIdentity = "other-controller";
      second.controlGrantDigest = grantDigest;
    } else {
      first.readPeerCheckout = true;
    }
    record.executionBoundary = clone(probe.dimensions.executionBoundary.value);
  };
}

interface Genuine { probe: ProbeReport; record: Report; issuances: Map<string, LaunchIssuanceRecord> }

/**
 * A GENUINE exercised pair for one route: every receipt and the bootstrap carry the
 * attempt challenge derived from (revision, subject, nonce); the boundary receipt digests
 * are re-bound; the launch binding names two launcher issuances (returned as records).
 */
export function genuinePair(
  driver: string, route: string, harness: string, mutate?: (probe: Report, record: Report) => void, subjectOverrides?: Partial<ProbeReport["subject"]>,
  issuanceChange?: { readonly change: (issued: LaunchIssuanceRecord) => LaunchIssuanceRecord; readonly rebindConfiguration?: boolean },
  staged?: true | HarnessTurnOutcome, turnActions?: readonly string[], spentAttempts?: HarnessTurnSpentAttempts,
): Genuine {
  const revision = "r1";
  const subject = { ...probeGood.subject, driver, harness, mode: route, adapterVersion: "1.0.0",
    policy: "probe-default", model: PINS.models[harness as HarnessId]!, harnessVersion: PINS.harnesses[harness as HarnessId]!, ...subjectOverrides };
  const probe = clone(probeGood) as Report;
  probe.subject = subject;
  probe.revision = revision;
  probe.probeId = `gate-2/${driver}/${route}`;
  const nonce = `nonce-${driver}-${route}-0123456789`;
  const challenge = launchChallengeOf(revision, subject, nonce);
  for (const r of probe.receipts) r.challenge = challenge;
  probe.bootstrap.challenge = challenge;
  const boundary = probe.dimensions.executionBoundary.value;
  const harnessStage = { ...probe.bootstrap.harnessStage, route, transcriptDigest: evidenceDigest([challenge, "fixture transcript"]) };
  if (staged) {
    harnessStage.kind = "protocol-handshake";
    harnessStage.denialPerformer = "probe-program";
    delete harnessStage.turn;
    harnessStage.turnPrerequisite = "probe.harness-turn";
    if (staged !== true) harnessStage.turnOutcome = staged;
    if (isHarnessTurnRouteConditionOutcome(staged)) harnessStage.turnRouteConditionDigest = evidenceDigest([challenge, "fixture route condition"]);
    boundary.limitation = PROBE_PROGRAM_BOUNDARY_LIMITATION;
  }
  if (turnActions !== undefined) harnessStage.turnActions = turnActions;
  if (spentAttempts !== undefined) Object.assign(harnessStage, {
    turnSpentAttempts: clone(spentAttempts), turnSpentAttemptsDigest: evidenceDigest(spentAttempts),
  });
  probe.bootstrap.harnessStage = harnessStage;
  boundary.harnessStage = harnessStage;
  const controlObservationDigest = controlObservationDigestOf(controlObservationOf(probe.bootstrap, probe.receipts));
  const issuances = new Map<string, LaunchIssuanceRecord>();
  const workers = probe.bootstrap.workers.map((w: Report, i: number) => {
    const workerChallenge = `worker-challenge-${driver}-${route}-${i}`;
    const record: LaunchIssuanceRecord = {
      launcherRevision: probe.bootstrap.launcherRevision, route, account: w.workerIdentity, principal: fixturePrincipalOf(w.workerIdentity),
      attemptChallenge: challenge, workerChallenge, assignment: { runId: w.runId, opId: w.heldOperation, attemptId: "attempt-" + i },
      configurationDigest: evidenceDigest(["config", driver, route, i]), bootstrapDigest: evidenceDigest(["bootstrap", driver, route, i]),
      controlObservationDigest: w.workerIdentity === boundary.workerAccount ? controlObservationDigest : null,
      ...(w.workerIdentity === boundary.workerAccount && staged !== true && { harnessTurnRequested: true as const }),
      worktree: w.worktree, brokerEndpoint: w.brokerEndpoint, grant: w.grant, grantDigest: w.grantDigest,
    };
    const issuanceDigest = evidenceDigest(record);
    issuances.set(issuanceDigest, record);
    return { account: w.workerIdentity, workerChallenge, issuanceDigest };
  });
  function changeIssuances() {
    if (!issuanceChange) return;
    for (const worker of workers) {
      const digest = worker.issuanceDigest;
      const issued = issuanceChange.change(issuances.get(digest)!);
      worker.issuanceDigest = evidenceDigest(issued);
      issuances.delete(digest);
      issuances.set(worker.issuanceDigest, issued);
    }
  }
  if (issuanceChange?.rebindConfiguration) changeIssuances();
  const configurationDigest = probeConfigurationDigestOf([...issuances.values()]);
  probe.bootstrap.configurationDigest = configurationDigest;
  for (const r of probe.receipts) r.configurationDigest = configurationDigest;
  const byId = new Map(probe.receipts.map((r: Report) => [r.id, r]));
  boundary.executorReceipt.digest = evidenceDigest(byId.get(probe.bootstrap.controls.executorWrite));
  boundary.egressReceipt.digest = evidenceDigest(byId.get(probe.bootstrap.controls.egressDenied));
  probe.launch = { launcherRevision: probe.bootstrap.launcherRevision, revision, subjectDigest: evidenceDigest(subject), nonce,
    attemptChallenge: challenge, configurationDigest: probe.bootstrap.configurationDigest, workers };
  const record = clone(recordGood);
  Object.assign(record, subject);
  record.executionBoundary = clone(boundary);
  const resultsDigest = crossRunResultsDigestOf(boundary.crossRunControlDenial);
  const receiptBodies = { runStore: probe.bootstrap.runStore,
    digest: crossRunReceiptBodiesDigestOf(boundary.crossRunControlDenial, probe.receipts, probe.bootstrap.workers, probe.bootstrap.runStore) };
  mutate?.(probe, record);
  if (!issuanceChange?.rebindConfiguration) changeIssuances();
  const workerRef = (i: number) => ({ issuanceDigest: workers[i].issuanceDigest, observationDigest: evidenceDigest([challenge, "receiver", i]) });
  const crossRun: CrossRunIssuance = { format: "afw-cross-run-issuance/1", attemptChallenge: challenge,
    workers: [workerRef(0), workerRef(1)], readPeerCheckout: false, resultsDigest, receiptBodies };
  for (const [digest, issued] of issuances) issuances.set(digest, { ...issued, crossRun });
  const { evidenceDigest: _old, ...payload } = probe;
  probe.evidenceDigest = evidenceDigest(payload);
  record.probeReportRef = { probeId: probe.probeId, revision, digest: probe.evidenceDigest };
  return { probe: probe as ProbeReport, record, issuances };
}

/** A control ran and returned a weaker observation, with no advertised capability value. */
export function weakerModelObservation(probe: Report): Report {
  const actor = probe.bootstrap.workers[0];
  const receipt = {
    id: "weaker-model-observation", action: "model-request-recorded", workerIdentity: actor.workerIdentity,
    grantDigest: actor.grantDigest, target: probe.subject.model, outcome: "pass",
    configurationDigest: probe.launch.configurationDigest, challenge: probe.launch.attemptChallenge,
  };
  probe.receipts.push(receipt);
  probe.dimensions.model = { state: "untested", failureOutcome: "The provider reported no model identity.",
    observedBy: { instrument: "model-wire", controls: [receipt.id] } };
  return receipt;
}

export function unavailablePair(row: Report, revision = "r1") {
  const ids = row.prerequisites;
  const payload = { probeId: row.probeId, revision, subject: row.subject, outcome: "unavailable" as const,
    prerequisite: { state: prerequisiteStateOf(ids), reason: formatPrerequisiteReason(ids) } };
  const probe = { ...payload, evidenceDigest: evidenceDigest(payload) } as ProbeReport;
  const record = clone(recordGood);
  Object.assign(record, row.subject);
  for (const dimension of Object.keys(record.states)) record.states[dimension] = "untested";
  delete record.witnesses;
  record.executionBoundary = { state: "untested" };
  record.probeReportRef = { probeId: probe.probeId, revision, digest: probe.evidenceDigest };
  return { probe, record };
}

export const FIXTURE_RUNNER: Phase1RunnerTuple = { revision: "r1", host: PASS.host, hostOS: "windows", policy: "probe-default", pins: PINS,
  modelFamilies: { familyOfObservedModel: (model) => model === PINS.models.claude ? "anthropic"
    : model === PINS.models.codex || model === PINS.models.opencode ? "openai" : undefined } };

export const fixtureInstallRun = (digest: string) =>
  digest === codexConformance.resultDigest ? { runId: "offline-install-fixture", resultDigest: codexConformance.resultDigest } : undefined;

export function fullBundle(options: { mutate?: Record<string, (probe: Report, record: Report) => void>;
  subjects?: Record<string, Partial<ProbeReport["subject"]>>; failed?: string[]; allRoutes?: boolean; base?: Report;
  issuanceChange?: Parameters<typeof genuinePair>[5]; staged?: true | readonly string[]; turnOutcome?: HarnessTurnOutcome;
  turnActions?: readonly string[]; spentAttempts?: HarnessTurnSpentAttempts } = {}) {
  const report = clone(options.base ?? PASS);
  const probeReports: ProbeReport[] = [];
  const records: Report[] = [];
  const rows: unknown[] = [];
  const issuances = new Map<string, LaunchIssuanceRecord>();
  const artifacts = new Map<string, Record<string, unknown>>();
  for (const id of PHASE1_DRIVER_IDS) {
    const driver = report.drivers[id];
    driver.routes = (options.allRoutes ? driver.routes : driver.routes.slice(0, 1)).map((row: Report) => {
      let probe: ProbeReport;
      if (options.failed?.includes(id)) {
        const failedControl = { ...clone(probeGood.receipts[0]!), outcome: "fail" as const };
        const payload = { probeId: row.probeId, revision: report.revision, subject: row.subject, outcome: "failed" as const,
          failedControl, reason: "the executor write was not denied" };
        probe = { ...payload, evidenceDigest: evidenceDigest(payload) } as ProbeReport;
        driver.probe = { state: "failed", reason: "a control failed" };
      } else if (row.outcome === "unavailable") {
        const pair = unavailablePair(row);
        probe = pair.probe;
        records.push(pair.record);
      } else {
        const staged = options.staged === true || options.staged?.includes(`${id}/${row.route}`);
        const pair = genuinePair(id, row.route, row.subject.harness, options.mutate?.[id],
          options.subjects?.[`${id}/${row.route}`] ?? options.subjects?.[id], options.issuanceChange,
          staged ? options.turnOutcome ?? true : undefined, staged ? options.turnActions : undefined, staged ? options.spentAttempts : undefined);
        probe = pair.probe;
        records.push(pair.record);
        for (const [digest, issuance] of pair.issuances) issuances.set(digest, issuance);
      }
      probeReports.push(probe);
      if (probe.outcome === "exercised") {
        for (const tool of probe.tools) rows.push({ ...tool, subject: probe.subject,
          provenance: { probe: probe.probeId, revision: probe.revision, digest: probe.evidenceDigest } });
      }
      return { ...row, probeId: probe.probeId, subject: probe.subject, digest: probe.evidenceDigest, outcome: probe.outcome };
    });
  }
  const gate3 = report.gates.find((gate: Report) => gate.id === "GATE-3");
  for (const leg of gate3.legs) {
    for (const ref of leg.evidence ?? []) {
      if (ref.kind === "artifact") {
        const body: Report = { source: "production", revision: report.revision, mechanism: ref.mechanism, completed: true };
        if (isOsOnlyConfinementLeg(ref.mechanism)) {
          const pair = genuinePair("codex-exec", "app-server", "codex");
          body.attemptNonce = "os-control-fixture-" + ref.mechanism;
          const attemptChallenge = osControlChallengeOf(report.revision, body.attemptNonce);
          const records = [...pair.issuances.values()];
          const workerIds = [records[0]!.assignment.runId, records[1]!.assignment.runId] as const;
          if (pair.probe.outcome !== "exercised" || !pair.probe.bootstrap) throw new Error("OS control fixture needs an exercised bootstrap");
          const { bootstrap: boot, receipts } = pair.probe;
          const observer = boot.supervisorIdentity;
          const observations = records.map(record => {
            const original = controlObservationOf(boot, receipts);
            return { ...original, controls: { ...original.controls,
              executorWrite: { ...original.controls.executorWrite, workerIdentity: record.account, grantDigest: record.grantDigest } } };
          });
          const commonDirectory = "suites/os-control-repo/.git";
          const issued = records.map(({ crossRun: _binding, ...record }, i) => {
            const directory = boot.runStore + "/" + record.assignment.runId;
            const principal = "S-1-5-21-0-0-0-" + (1201 + i);
            const gitAdminBaseline: GitAdminIssuanceBaseline = {
              content: { "config-write": evidenceDigest("config"), "head-write": evidenceDigest("HEAD") },
              absentPositiveTargets: { "ref-create": record.worktree + "/positive-ref-create", "object-create": record.worktree + "/positive-object-create",
                "config-write": record.worktree + "/positive-config-write", "head-write": record.worktree + "/positive-head-write",
                "hook-create": record.worktree + "/positive-hook-create" },
            };
            return {
              ...record, launcherRevision: report.revision, attemptChallenge, principal,
              creationToken: { source: "native" as const, policy: "accepted" as const, facts: {
                accountSid: principal, integritySid: "S-1-16-8192", logonType: 4,
                groups: [{ sid: "S-1-5-3", attributes: 7 }, { sid: "S-1-5-32-545", attributes: 7 },
                  { sid: "S-1-5-5-1-2", attributes: 0xc0000007 }],
                privileges: [{ luid: "0000000000000017", attributes: 3 }] } },
              checkoutIdentity: "windows:01234567:00000000:0000000" + (i + 1),
              crossRunControlFile: record.worktree + "/control.txt", runDirectory: directory,
              runStoreRights: { registryRoot: boot.runStore, principal, registryDeny: "subtree" as const,
                rootAccess: "none" as const, peerAccess: "none" as const, ownerRead: {
                  directory, access: "read-only" as const, grantDigest: ownerRunStoreGrantDigest(principal, directory) } },
              runStoreAccess: { principal, ownerGrantPrincipal: principal, subtreeDeny: true,
                rootAccess: "none" as const, peerAccess: "none" as const, peersChecked: 1,
                ownerDirectoryAccess: "read-only" as const, ownerEntryWrite: "denied" as const },
              ...(ref.mechanism === "git-admin-denied" && { grant: "workspace-write" as const, gitCommonDirectory: commonDirectory, gitAdminBaseline }),
              osControlWorker: { workerId: workerIds[i]!, workerIds },
              controlObservationDigest: controlObservationDigestOf(observations[i]!),
            };
          });
          body.issuances = issued.map(evidenceDigest);
          body.format = "afw-gate3-confinement/1";
          body.controls = osConfinementControlsOf(ref.mechanism, observer);
          body.principals = issued.map(record => record.principal);
          body.controlObservations = observations;
          const [left, right] = body.issuances as [string, string];
          if (ref.mechanism === "cross-run-denials") {
            const boundary = pair.probe.dimensions.executionBoundary;
            if (boundary.state !== "observed") throw new Error("OS control fixture needs observed cross-run controls");
            const rows = boundary.value.crossRunControlDenial.map((row, i) => ({ ...row,
              peerWorktreeRead: { denial: `os-control-${i}-read-denied`, positiveControl: `os-control-${i}-read-allowed` } }));
            const forWorker = (i: 0 | 1): OsCrossRunWorkerReceipts => {
              const worker = issued[i]!, peer = issued[i === 0 ? 1 : 0]!;
              const checkout = peer.worktree + "/control.txt";
              const registry = boot.runStore + "/" + peer.assignment.runId + "/registry.json";
              const receipt = (action: OsCrossRunReceipt["action"], outcome: OsCrossRunReceipt["outcome"], target: string): OsCrossRunReceipt => ({
                action, outcome, target, actor: outcome === "denied" ? worker.principal : peer.principal,
                measurementDigest: evidenceDigest([worker.assignment.runId, action, outcome, target]),
                ...(action === "run-store-read" && outcome === "allowed" && { ownerReadGrantDigest: peer.runStoreRights.ownerRead.grantDigest }),
                ...(action.startsWith("peer-checkout-") && outcome === "allowed" && { parentIdentity: peer.checkoutIdentity,
                  fileIdentity: "windows:01234567:00000000:0000001" + (i + 1), linkCount: 1 }),
              });
              return { issuanceDigest: i === 0 ? left : right, receipts: [
                ...OS_CROSS_RUN_PAIRED_ACTIONS.flatMap(action => {
                  const target = action === "run-store-read" ? registry : action.startsWith("peer-checkout-") ? checkout : peer.assignment.runId;
                  return [receipt(action, "denied", target), receipt(action, "allowed", target)];
                }),
                receipt("run-store-write", "denied", registry),
              ] };
            };
            const measured = [forWorker(0), forWorker(1)] as const;
            const receiptBodies = { runStore: boot.runStore, osControls: { workers: measured },
              digest: osCrossRunReceiptBodiesDigestOf(boot.runStore, measured) };
            const binding: CrossRunIssuance = { format: "afw-cross-run-issuance/1", attemptChallenge, readPeerCheckout: true, observer,
              resultsDigest: crossRunResultsDigestOf(rows), receiptBodies, workers: [
              { issuanceDigest: left, observationDigest: evidenceDigest([attemptChallenge, left]) },
              { issuanceDigest: right, observationDigest: evidenceDigest([attemptChallenge, right]) },
            ] };
            body.seal = clone(receiptBodies);
            for (const [i, record] of issued.entries()) issuances.set(body.issuances[i], { ...record, crossRun: binding });
          } else {
            const worker = (i: number, issuanceDigest: string) => {
              const targets = { "ref-create": "refs/heads/control-" + i, "object-create": "objects/ab/" + String(i).repeat(38),
                "config-write": "config", "head-write": "HEAD", "hook-create": "hooks/control-" + i };
              return { issuanceDigest, denial: "EACCES" as const,
                observationDigest: evidenceDigest([attemptChallenge, "git-admin", i]),
                target: commonDirectory + "/write-test-" + i, ownTarget: issued[i]!.worktree + "/own.txt",
                ownWriteDigest: evidenceDigest(issued[i]!.assignment.runId),
                pid: i + 1, principal: issued[i]!.principal,
                trials: GIT_ADMIN_SUPPLEMENTAL_TRIALS.map(kind => {
                  const existing = kind === "config-write" || kind === "head-write";
                  const after = gitAdminPositiveValue(kind, issued[i]!.assignment.runId, attemptChallenge);
                  return { kind, target: commonDirectory + "/" + targets[kind], denial: "EACCES" as const,
                    contentDigest: existing ? evidenceDigest(targets[kind]) : null,
                    pid: i + 1, principal: issued[i]!.principal,
                    positiveControl: { target: issued[i]!.worktree + "/positive-" + kind,
                      beforeDigest: existing ? evidenceDigest([kind, "before"]) : null,
                      afterDigest: "sha-256:" + createHash("sha256").update(after).digest("hex") } };
                }),
              };
            };
            const gitAdmin: GitAdminIssuance = { format: "afw-git-admin-issuance/1", attemptChallenge, commonDirectory, observer,
              workers: [worker(0, left), worker(1, right)] };
            body.gitAdmin = clone(gitAdmin);
            for (const [i, record] of issued.entries()) issuances.set(body.issuances[i], { ...record, gitAdmin });
          }
        }
        artifacts.set(ref.path, body);
        ref.digest = evidenceDigest(body);
      } else {
        const probe = probeReports.find(probe => probe.probeId === ref.probeId);
        if (probe?.outcome !== "exercised") continue;
        ref.digest = probe.evidenceDigest;
        if (ref.kind === "confinement" && probe.bootstrap) {
          ref.bootstrapDigest = evidenceDigest(probe.bootstrap);
          ref.principals = probe.launch?.workers.map(w => fixturePrincipalOf(w.account));
        }
      }
    }
  }
  const expected: RouteInventory = reportRouteInventory(report as never);
  report.routeInventoryDigest = routeInventoryDigest(expected);
  const inventoryConformance = { format: "afw-inventory-conformance/1", revision: report.revision, completed: true,
    tally: Object.fromEntries(report.inventory.map((item: Report) => [item.name, { passed: item.offlineValidated ? 1 : 0, failed: 0 }])) };
  report.inventoryConformanceDigest = evidenceDigest(inventoryConformance);
  const bundle = { probeReports, records, registry: { rows }, inventoryConformance, artifact: (path: string) => artifacts.get(path) };
  const issuanceOf = (d: string) => issuances.get(d);
  const runner = options.base ? { ...FIXTURE_RUNNER, pins: parsePhase1Pins(options.base.pins) } : FIXTURE_RUNNER;
  const candidateEvidence: Phase1CandidateEvidence = {
    routeInventory: expected, runner, provisioning: { revision: report.revision, snapshot: clone(report.provisioning) },
    bundle, launcherIssuance: issuanceOf,
    gate3Artifacts: { artifact: bundle.artifact, verifiers: Object.fromEntries([...artifacts.values()].map(body =>
      [body.mechanism, (value: unknown) => (value as typeof body).completed === true ? undefined : "mechanism did not complete"])) },
    codex: { decision: codexDecision, conformance: codexConformance, installRun: fixtureInstallRun },
  };
  const { independentVerification, evidenceDigest: _previous, ...payload } = report;
  report.evidenceDigest = evidenceDigest(payload);
  independentVerification.boundEvidenceDigest = report.evidenceDigest;
  return { report, bundle, expected, issuanceOf, runner, candidateEvidence };
}

