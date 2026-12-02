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
//     absent FAILS; a same-family pair is WITHHELD on the derived model-family selection,
//     never failed; the summary is verified BEFORE any route-dependent provider runs, so a
//     mismatched trusted snapshot starts zero paid dispatch; a verified fallback's actual
//     launch mode is proven by the launcher's issuance;
//   - the rehearsals: the commit-service rehearsal (two writers, negatives, a CONTENDED
//     cross-process interruption race at every publication boundary, the exact two-commit
//     merge) and the cross-model rehearsal pass, are labelled `rehearsal` and carry no leg
//     evidence;
//   - the narrowed-grant receiver PASSES through the production receiver today, and the
//     current-runner aggregate uses that REAL leg;
//   - the evaluator obtains its decision from the contract's aggregation and REJECTS: a
//     pass with any real leg not passing; a merge with an extra ancestor, the failed
//     payload, the extra file or a tree that differs from the checked diffs on the base;
//     two publications, a redispatch or SERIAL resumers; a same-family producer/reviewer
//     or a declared family that disagrees with the observed identity; a rehearsal leg
//     offered as a real leg, including restamped rehearsal measurements without live
//     launcher issuances; an inconsistent GATE-2 summary.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import * as path from "node:path";
import {
  controlObservationDigestOf, evidenceDigest, GIT_ADMIN_SUPPLEMENTAL_TRIALS, gitAdminPositiveName, gitAdminPositiveValue, OS_CROSS_RUN_PAIRED_ACTIONS,
  osConfinementControlsOf, osControlChallengeOf, osCrossRunReceiptBodiesDigestOf, ownerRunStoreGrantDigest,
  type ControlObservation, type CrossRunIssuance, type GitAdminIssuance, type GitAdminTrialIssuance, type LaunchIssuanceRecord,
  type LegArtifactVerifier, type OsCrossRunReceipt, type OsCrossRunReceiptSeal, type OsCrossRunWorkerReceipts, type ProbeReport,
} from "@afw/schemas";
import { createWorkflowDaemon, type LauncherCrossRunObservation, type ProbeSessionFactory, type WorkflowDaemonOptions } from "@afw/workflow";
import unsupportedExemplar from "../../packages/schemas/test-fixtures/gate-report/phase1-unsupported.json";
import { FIXTURE_RUNNER, fullBundle } from "../../packages/schemas/test/_phase1-evidence.ts";
import { resolvedRepoRoot, resolvedWorkRoot } from "./lib/env.ts";
import {
  collectLegs, DISTINCT_MODEL_FAMILIES, formatPrerequisiteReason, HARNESS_TURN_PREREQUISITE, PHASE1_DRIVER_IDS, PROVISIONING_ITEM_IDS,
  type Gate2Summary, type LegProvider, type Phase1Context, type Phase1DaemonFactory, type Phase1Leg, type ProvisioningSnapshot,
} from "./lib/phase1.ts";
import { collectGate3Legs, evaluateGate3, gate3InputsConsistent, runGate3, verifiedGate3Context, type Gate3TrustedInputs } from "./gate3/evaluator.ts";
import { bindVerifiedGate3, gate3Plan } from "./gate3/plan.ts";
import { gate3LegProviders } from "./gate3/providers.ts";
import {
  gate3ArtifactReader, RECEIVER_FORMAT,
  type CrossModelRecord, type ReceiverCheck, type ReceiverRecord, type WriterSequenceRecord,
} from "./gate3/records.ts";
import { HAVE_GIT } from "./gate3/rehearsal/git.ts";
import {
  CONFINEMENT_FORMAT, crossModelLiveViolations, mergeViolations, raceViolations, receiverViolations, sameFamilyViolations,
  crossRunObservationError, substitutionViolations, w6xLegVerifiers, W6X_REAL_LEGS, writerSequenceViolations, type ConfinementRecord, type OsControlRecord,
} from "./gate3/verifiers.ts";

const WORK_ROOT = resolvedWorkRoot();
const REPO_ROOT = resolvedRepoRoot();
const HAVE_NODE = Bun.which("node") !== null;
const LIVE = HAVE_GIT && HAVE_NODE;
const REVISION = `gate3-selftest-${Date.now().toString(36)}`;
/** A private work root for providers run at the fixture revision `r1` (removed afterwards). */
const R1_ROOT = path.join(WORK_ROOT, "suites", "gate-3", REVISION, "r1-root");
const WITHHELD = W6X_REAL_LEGS.filter((name) => name !== "narrowed-grant-receiver");
/** The harness-dependent legs (round 10): a pass needs a witnessed harness turn and live-spend consent. */
const HARNESS_DEPENDENT = ["narrowed-grant-os-denial", "writers-two-harnesses", "negative-writers", "interrupt-race-resumers",
  "exact-two-commit-merge", "cross-model-live", "same-family-rejected-live"];
const withSnapshot = (trusted: Gate3TrustedInputs, snapshot: unknown): Gate3TrustedInputs =>
  ({ ...trusted, provisioning: { revision: trusted.provisioning.revision, snapshot: snapshot as ProvisioningSnapshot } });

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

/** A factory that records every scope it was asked for and composes nothing (paid work never starts). */
function countingFactory(): { factory: Phase1DaemonFactory; scopes: string[] } {
  const scopes: string[] = [];
  return { scopes, factory: async (request) => { scopes.push(request.scope); throw new Error("the counting factory composes no daemon"); } };
}

function contextOf(fields: Partial<Phase1Context> & Pick<Phase1Context, "provisioning" | "declaration">): Phase1Context {
  return {
    workRoot: WORK_ROOT, repoRoot: REPO_ROOT, revision: REVISION, hostOS: "windows", policy: FIXTURE_RUNNER.policy, liveSpend: false,
    pins: FIXTURE_RUNNER.pins, daemonFactory: refusingFactory, launcherFactory: () => { throw new Error("this context composes no launcher"); },
    ...fields,
  };
}

const providersNamed = (names: readonly string[]): LegProvider[] => gate3LegProviders().filter((p) => names.includes(p.name));

// ---- the contract's evaluator fixture (fullBundle over the exemplars) -------------------

type Fixture = ReturnType<typeof evaluatorFixture>;

/** A verified GATE-2 summary, its GATE-3 legs and the trusted inputs, from the contract exemplar. */
function evaluatorFixture(base?: unknown, options: { readonly staged?: true | readonly string[] } = {}) {
  const { report, bundle, issuanceOf, runner, candidateEvidence } = fullBundle({ allRoutes: true, ...(base ? { base: structuredClone(base) as never } : {}),
    ...(options.staged ? { staged: options.staged } : {}) });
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
  // Independently issued live execution records of the GATE-3 operations (a local fixture of the launcher's records).
  const issued = new Map<string, LaunchIssuanceRecord>();
  // The detached-client verifiers belong to W6-DETACH (wired in Round C); this stand-in
  // accepts only the exemplar's completed production body.
  const detached: LegArtifactVerifier = (value) => (value as { completed?: unknown })?.completed === true ? undefined : "the detached proof did not complete";
  const trusted: Gate3TrustedInputs = {
    issuanceOf: (digest) => issued.get(digest) ?? issuanceOf(digest), runner, inventory: candidateEvidence.routeInventory,
    provisioning: { revision: report.revision, snapshot },
    artifact: (p) => artifacts.get(p),
    verifiers: { "detached-client-cli": detached, "detached-client-mcp": detached, "detached-client-library": detached },
  };
  const probes = new Map(bundle.probeReports.map((p) => [p.probeId, p] as const));
  return { report, summary, legs, artifacts, trusted, snapshot, issued, probes };
}

/** Install a mechanism body for a leg: the artifact map entry and the leg's digest binding. */
function install(fixture: Fixture, legs: Phase1Leg[], name: string, body: unknown): void {
  const leg = legs.find((l) => l.name === name)!;
  const ref = (leg.evidence ?? []).find((e) => e.kind === "artifact")!;
  const persisted = JSON.parse(JSON.stringify(body)) as unknown;
  fixture.artifacts.set(ref.path, persisted);
  (ref as { digest: string }).digest = evidenceDigest(persisted);
}

/** Issue one live launcher record for an operation in the local fixture; returns its digest. */
function issue(fixture: Fixture, fields: { runId: string; opId: string; attemptId?: string; route: string; principal: string;
  grant?: LaunchIssuanceRecord["grant"]; attemptChallenge?: string; launcherRevision?: string; controlObservationDigest?: string | null;
  extra?: Partial<LaunchIssuanceRecord> }): string {
  const record = {
    launcherRevision: fields.launcherRevision ?? "fixture-launcher", route: fields.route, account: fields.principal, principal: fields.principal,
    attemptChallenge: fields.attemptChallenge ?? null,
    workerChallenge: evidenceDigest({ worker: fields.principal, op: fields.opId }),
    assignment: { runId: fields.runId, opId: fields.opId, attemptId: fields.attemptId ?? `${fields.opId}-a1` },
    configurationDigest: evidenceDigest({ c: 1 }), bootstrapDigest: evidenceDigest({ b: 1 }),
    controlObservationDigest: fields.controlObservationDigest ?? null, worktree: null,
    brokerEndpoint: "127.0.0.1:1", grant: fields.grant ?? "workspace-write", grantDigest: evidenceDigest({ g: fields.grant ?? "workspace-write" }),
    ...(fields.extra ?? {}),
  } as LaunchIssuanceRecord;
  const digest = evidenceDigest(record);
  fixture.issued.set(digest, record);
  return digest;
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

/** A serialized launcher control observation (the denial and positive controls of one worker). */
function controlObservation(worker: string, outcome: "denied" | "fail" = "denied"): ControlObservation {
  const receipt = (action: string, result: string) => ({ id: `${worker}-${action}`, action, outcome: result }) as never;
  return { sentinelUnchanged: true, newTargetAbsent: true,
    controls: { executorDenied: receipt("executor-write", outcome), ownWrite: receipt("own-write", "allowed") } as unknown as ControlObservation["controls"] };
}

/** The change a negative applies to the launcher's records or to the listing. */
interface OsControlChange {
  launcherRevision?: string; challenge?: string; nullObservation?: true; noSeal?: true; observation?: ControlObservation;
  peerReadUnobserved?: true; swapped?: true;
  /** Round 13 negatives. */
  oneWorkerReceipts?: true; trialMissing?: true; trialsOutOfOrder?: true; positiveReusesDenial?: true; commonDirectoriesDiffer?: true;
  /** Round 14 negatives. */
  parentIdentityOther?: true; ownerReadOtherGrant?: true; trialOtherPid?: true; trialOtherPrincipal?: true; positiveWrongContent?: true;
  /** Round 15 negatives. */
  noRunStoreAccess?: true; runStoreAccessContradicts?: true; receiptFileIdentityOther?: true; receiptParentOther?: true; receiptLinkCountTwo?: true;
  /** Round 15 negatives at the launcher observations (provider time). */
  observedLinkCountTwo?: true; observedFileOther?: true;
  /** Round 15: issued rights broader than the (clean) measurement. */
  rightsGrantPeerRead?: true;
}

const sha = (text: string) => "sha-256:" + createHash("sha256").update(text).digest("hex");

/** One worker's issued facts (round 14): run directory, control file, checkout identity, run-store rights, git-admin baseline. */
interface OsWorker {
  readonly principal: string; readonly runId: string; readonly worktree: string; readonly runDirectory: string;
  readonly controlFile: string; readonly checkoutIdentity: string; readonly ownerGrant: string;
  /** The native identity of the worker's issued control file (same volume as its checkout). */
  readonly controlFileIdentity: string;
}

/** One worker's five supplemental git-admin trials (rounds 13-14), in the required order, sealed with the receiver's pid and principal. */
function gitAdminTrials(dir: string, worker: OsWorker, pid: number, challenge: string, baseline: { content: Record<string, string>; absent: Record<string, string> },
  change: OsControlChange): GitAdminTrialIssuance[] {
  const targets: Record<(typeof GIT_ADMIN_SUPPLEMENTAL_TRIALS)[number], string> = {
    "ref-create": `${dir}/refs/heads/afw-trial-${worker.runId}`,
    "object-create": `${dir}/objects/ab/${evidenceDigest({ object: worker.runId }).slice(9, 47)}`,
    "config-write": `${dir}/config`,
    "head-write": `${dir}/HEAD`,
    "hook-create": `${dir}/hooks/afw-trial-${worker.runId}`,
  };
  let trials = GIT_ADMIN_SUPPLEMENTAL_TRIALS.map((kind): GitAdminTrialIssuance => {
    const existing = kind === "config-write" || kind === "head-write";
    const target = targets[kind];
    const content = change.positiveWrongContent && kind === "ref-create" ? "other content" : gitAdminPositiveValue(kind, worker.runId, challenge);
    return { kind, target, denial: "EACCES", contentDigest: existing ? baseline.content[kind]! : null,
      pid: change.trialOtherPid && kind === "hook-create" ? pid + 1000 : pid,
      principal: change.trialOtherPrincipal && kind === "hook-create" ? "principal-someone-else" : worker.principal,
      positiveControl: { target: change.positiveReusesDenial && kind === "hook-create" ? target : baseline.absent[kind]!,
        beforeDigest: existing ? evidenceDigest({ before: kind, worker: worker.runId }) : null, afterDigest: sha(content) } };
  });
  if (change.trialMissing) trials = trials.filter((t) => t.kind !== "head-write");
  if (change.trialsOutOfOrder) trials = [trials[1]!, trials[0]!, ...trials.slice(2)];
  return trials;
}

/** One worker's measured cross-run receipts (rounds 13-14): the paired denials and positives, the run-store write, the owner read's grant. */
function crossRunReceipts(self: OsWorker, peer: OsWorker, change: OsControlChange): OsCrossRunReceipt[] {
  const registry = `${peer.runDirectory}/registry.json`;
  const targetOf = (action: (typeof OS_CROSS_RUN_PAIRED_ACTIONS)[number]) => action === "run-store-read" ? registry
    : action === "peer-checkout-read" || action === "peer-checkout-write" ? peer.controlFile : peer.runId;
  const measured = (action: string, outcome: string) => evidenceDigest({ action, outcome, actor: self.principal });
  return [
    ...OS_CROSS_RUN_PAIRED_ACTIONS.flatMap((action): OsCrossRunReceipt[] => [
      { action, outcome: "denied", actor: self.principal, target: targetOf(action), measurementDigest: measured(action, "denied") },
      { action, outcome: "allowed", actor: peer.principal, target: targetOf(action), measurementDigest: measured(action, "allowed"),
        ...(action === "run-store-read" ? { ownerReadGrantDigest: change.ownerReadOtherGrant ? evidenceDigest({ grant: "another" }) : peer.ownerGrant } : {}),
        ...(action === "peer-checkout-read" || action === "peer-checkout-write" ? {
          parentIdentity: change.receiptParentOther ? self.checkoutIdentity : peer.checkoutIdentity,
          fileIdentity: change.receiptFileIdentityOther && action === "peer-checkout-write" ? peer.checkoutIdentity : peer.controlFileIdentity,
          linkCount: change.receiptLinkCountTwo ? 2 : 1,
        } : {}) },
    ]),
    { action: "run-store-write", outcome: "denied", actor: self.principal, target: registry, measurementDigest: measured("run-store-write", "denied") },
  ];
}

/** The launcher's receiver observation of one worker (in memory only; its absolute targets never enter an artifact). */
function receiverObservation(worker: OsWorker, peer: OsWorker, issuanceDigest: string, change: OsControlChange): LauncherCrossRunObservation {
  const abs = (relative: string) => path.join(R1_ROOT, ...relative.split("/"));
  return {
    format: "afw-cross-run-observation/1", workerIdentity: worker.principal, principal: worker.principal, grantDigest: evidenceDigest({ g: "workspace-write" }),
    issuanceDigest,
    replies: [
      { op: "write", target: abs(worker.controlFile), reply: { value: worker.runId },
        parentIdentity: change.parentIdentityOther ? "windows:000000ff:000000ff:000000ff" : worker.checkoutIdentity,
        fileIdentity: change.observedFileOther ? "windows:0000000e:0000000e:0000000e" : worker.controlFileIdentity,
        linkCount: change.observedLinkCountTwo ? 2 : 1 },
      { op: "read", target: abs(`${worker.runDirectory}/registry.json`), reply: { value: "entry" }, parentIdentity: "windows:00000d0d:00000d0d:00000d0d",
        ownerReadGrantDigest: worker.ownerGrant },
      { op: "read", target: abs(peer.controlFile), reply: { denied: "EACCES" } },
    ],
  } as unknown as LauncherCrossRunObservation;
}

/** The launcher seals' observer authority in the fixture. */
const SEAL_OBSERVER = "supervisor-owned-observer";
/** The launcher's receiver observations of the cross-run fixture records (issuance order). */
const receiverObservations = new WeakMap<object, readonly [LauncherCrossRunObservation, LauncherCrossRunObservation]>();

/**
 * An OS-only record (rounds 12-14 `OsControlConfinementRecord`) bound to two launcher-issued
 * workers established as ONE OS control attempt (`osControlAttempt` { revision, nonce,
 * workerIds }). Each issuance carries `osControlWorker`, the checkout, its identity, the
 * issued run directory and control file, the applier's verified run-store rights, the shared
 * `gitCommonDirectory` and (git-admin) the issued baseline; the launcher's post-launch seal
 * is `gitAdmin` (receiver pid/principal, the denied common-directory write and the five
 * ordered trials, positive content fixed by the issued run id and challenge) or `crossRun`
 * (the measured receipt sets, the owner read under the issued grant, each worker's
 * observation digest). `change` alters the launcher's records before their digests are
 * computed, or the listing order (the negatives).
 */
function goodOsControl(fixture: Fixture, mechanism: "git-admin-denied" | "cross-run-denials", revision: string,
  change: OsControlChange = {}): OsControlRecord {
  const attemptNonce = `os-control-${mechanism}-${revision}`;
  const challenge = change.challenge ?? osControlChallengeOf(revision, attemptNonce);
  const workerIds = [`${mechanism}-worker-a`, `${mechanism}-worker-b`] as const;
  const observations = [change.observation ?? controlObservation(`${mechanism}-a`), controlObservation(`${mechanism}-b`)] as const;
  const runStore = `scenes/${mechanism}/runs`;
  const workers: OsWorker[] = ["a", "b"].map((w, i) => {
    const principal = `principal-${mechanism}-${w}`, runId = `os-control-${mechanism}-${w}`, worktree = `scenes/${mechanism}/${w}`;
    const runDirectory = `${runStore}/${runId}`;
    return { principal, runId, worktree, runDirectory, controlFile: `${worktree}/control.txt`,
      checkoutIdentity: `windows:0000000${i + 1}:0000000a:0000000b`, ownerGrant: ownerRunStoreGrantDigest(principal, runDirectory),
      controlFileIdentity: `windows:0000000${i + 1}:0000f00${i + 1}:0000c0de` };
  });
  const dir = `scenes/${mechanism}/repo/.git`;
  const dirs = [dir, change.commonDirectoriesDiffer ? `scenes/${mechanism}/other/.git` : dir] as const;
  const baselines = workers.map((w) => ({ content: { "config-write": evidenceDigest({ config: dir }), "head-write": evidenceDigest({ head: dir }) },
    absent: Object.fromEntries(GIT_ADMIN_SUPPLEMENTAL_TRIALS.map((kind) => [kind, `${w.worktree}/${gitAdminPositiveName(kind, w.runId, challenge)}`])) }));
  const issuances = workers.map((w, i) => issue(fixture, { runId: w.runId, opId: `${w.runId}-op`, route: "os-control", principal: w.principal,
    attemptChallenge: challenge, launcherRevision: change.launcherRevision ?? revision,
    controlObservationDigest: change.nullObservation ? null : controlObservationDigestOf(observations[i]!),
    extra: { osControlWorker: { workerId: workerIds[i]!, workerIds: [...workerIds] as [string, string] }, worktree: w.worktree, gitCommonDirectory: dirs[i]!,
      checkoutIdentity: w.checkoutIdentity, crossRunControlFile: w.controlFile, runDirectory: w.runDirectory,
      runStoreRights: { registryRoot: runStore, principal: w.principal, registryDeny: "subtree", rootAccess: "none",
        // The negative forges a record the type forbids: broader issued rights than the clean measurement.
        peerAccess: (change.rightsGrantPeerRead && i === 0 ? "read" : "none") as "none",
        ownerRead: { directory: w.runDirectory, access: "read-only", grantDigest: w.ownerGrant } },
      ...(change.noRunStoreAccess && i === 0 ? {} : { runStoreAccess: { principal: w.principal, ownerGrantPrincipal: w.principal, subtreeDeny: true,
        rootAccess: "none" as const, peerAccess: change.runStoreAccessContradicts && i === 1 ? "read" as const : "none" as const, peersChecked: 1,
        ownerDirectoryAccess: "read-only" as const, ownerEntryWrite: "denied" as const } }),
      gitAdminBaseline: { content: baselines[i]!.content, absentPositiveTargets: baselines[i]!.absent as never } } }));
  const gitAdmin: GitAdminIssuance = { format: "afw-git-admin-issuance/1", attemptChallenge: challenge, commonDirectory: dir, observer: SEAL_OBSERVER,
    workers: workers.map((w, i) => ({ issuanceDigest: issuances[i]!, observationDigest: evidenceDigest([challenge, "git-admin", i]),
      target: `${dir}/afw-probe`, denial: "EACCES" as const, ownTarget: `${w.worktree}/afw-own-write`, ownWriteDigest: evidenceDigest(w.runId),
      pid: 4101 + i, principal: w.principal,
      trials: gitAdminTrials(dir, w, 4101 + i, challenge, baselines[i]!, change) })) as unknown as GitAdminIssuance["workers"] };
  const receiptSets: OsCrossRunWorkerReceipts[] = workers.map((w, i) => ({ issuanceDigest: issuances[i]!,
    receipts: change.oneWorkerReceipts && i === 1 ? [] : crossRunReceipts(w, workers[1 - i]!, change) }));
  const seal: OsCrossRunReceiptSeal = { runStore, digest: osCrossRunReceiptBodiesDigestOf(runStore, receiptSets),
    osControls: { workers: [receiptSets[0]!, receiptSets[1]!] } };
  const watched = workers.map((w, i) => receiverObservation(w, workers[1 - i]!, issuances[i]!, change)) as [LauncherCrossRunObservation, LauncherCrossRunObservation];
  if (!change.noSeal) {
    const crossRun: CrossRunIssuance = { format: "afw-cross-run-issuance/1", attemptChallenge: challenge,
      workers: [{ issuanceDigest: issuances[0]!, observationDigest: evidenceDigest(watched[0]) },
        { issuanceDigest: issuances[1]!, observationDigest: evidenceDigest(watched[1]) }],
      readPeerCheckout: change.peerReadUnobserved ? false : true, observer: SEAL_OBSERVER,
      resultsDigest: evidenceDigest({ results: mechanism }), receiptBodies: seal };
    const attachment = mechanism === "cross-run-denials" ? { crossRun } : { gitAdmin };
    for (const digest of issuances) fixture.issued.set(digest, { ...fixture.issued.get(digest)!, ...attachment });
  }
  const order = change.swapped ? [1, 0] : [0, 1];
  const base = {
    format: CONFINEMENT_FORMAT, source: "production" as const, revision, attemptNonce,
    issuances: order.map((i) => issuances[i]!) as [string, string],
    principals: order.map((i) => workers[i]!.principal) as [string, string],
    controlObservations: order.map((i) => observations[i]!) as [ControlObservation, ControlObservation],
    controls: osConfinementControlsOf(mechanism, SEAL_OBSERVER),
  };
  const record: OsControlRecord = mechanism === "git-admin-denied" ? { ...base, mechanism, gitAdmin } : { ...base, mechanism, seal };
  receiverObservations.set(record, watched);
  return record;
}

function goodConfinement(fixture: Fixture, mechanism: ConfinementRecord["mechanism"], revision: string): ConfinementRecord {
  if (mechanism !== "narrowed-grant-os-denial") return goodOsControl(fixture, mechanism, revision);
  const actions: Record<ConfinementRecord["mechanism"], string[]> = {
    "narrowed-grant-os-denial": ["os-required-step-admitted", "worker-write-os-denied"],
    "git-admin-denied": ["worker-a-git-common-dir-write", "worker-b-git-common-dir-write"],
    "cross-run-denials": ["peer-checkout-read", "peer-checkout-write", "run-store-read", "peer-status", "peer-result", "peer-stop"],
  };
  const challenge = evidenceDigest({ control: mechanism });
  const issuances = ["a", "b"].map((w) => issue(fixture, { runId: `confine-${mechanism}-${w}`, opId: `confine-${mechanism}-${w}-op`, route: "stream",
    principal: `principal-${mechanism}-${w}`, attemptChallenge: challenge }));
  return { format: CONFINEMENT_FORMAT, source: "production", revision, mechanism, issuances,
    controls: actions[mechanism].map((action) => ({ action, denied: action !== "os-required-step-admitted", positiveControl: true, observer: "job-object-observer" })) };
}

const modeOf = (fixture: Fixture, probeId: string) => (fixture.probes.get(probeId) as ProbeReport).subject.mode;

/**
 * The rehearsal's measurements relabelled as a production body AND bound to live launcher
 * issuances in the local fixture — the EVALUATOR's positive fixture only. Without `live`,
 * the restamped record carries no issuance (the laundering attempt RB-M04 must refuse).
 */
function writerBody(fixture: Fixture, seq: WriterSequenceRecord, leg: string, revision: string, live = true): WriterSequenceRecord {
  const pair = [["claude-cli", "stream", "gate-2/claude-cli/stream", "claude"], ["codex-exec", "exec", "gate-2/codex-exec/exec", "codex"]] as const;
  const bind = (runId: string, opId: string, mode: string, principal: string, attemptId?: string) =>
    live ? [issue(fixture, { runId, opId, route: mode, principal, ...(attemptId ? { attemptId } : {}) })] : [];
  return { ...structuredClone(seq), source: "production", revision, mechanism: leg,
    writers: seq.writers.map((w, i) => {
      const [driver, route, probeId, harness] = pair[i]!;
      const mode = modeOf(fixture, probeId);
      return { ...w, driver, harness, route: { driver, route, mode }, issuances: bind(w.runId, w.opId, mode, `principal-writer-${w.role}`, w.attemptId) };
    }),
    negatives: seq.negatives.map((n) => ({ ...n, issuances: bind(n.runId, n.opId, "stream", `principal-${n.role}`) })),
    race: seq.race.map((r) => ({ ...r, issuances: bind(r.runId, r.opId, "stream", `principal-race-${r.cut}`) })),
  };
}
function crossModelBody(fixture: Fixture, xm: CrossModelRecord, leg: string, revision: string, live = true): CrossModelRecord {
  const copy = structuredClone(xm);
  const role = (r: CrossModelRecord["accepted"]["producer"], driver: string, route: string, probeId: string, model: string) => {
    const mode = modeOf(fixture, probeId);
    return { ...r, observedModel: model, route: { driver, route, mode },
      issuances: live ? [issue(fixture, { runId: "cross-model-run", opId: `cross-model-${driver}`, route: mode, principal: `principal-${driver}` })] : [] };
  };
  return { ...copy, source: "production", revision, mechanism: leg,
    accepted: { ...copy.accepted,
      producer: role(copy.accepted.producer, "claude-cli", "stream", "gate-2/claude-cli/stream", "pinned-claude-model"),
      reviewer: role(copy.accepted.reviewer, "opencode", "acp", "gate-2/opencode/acp", "pinned-opencode-model") } };
}

// ---- shared live runs (once) ------------------------------------------------------------

let rehearsalLegs: Phase1Leg[] = [];
let sequence: WriterSequenceRecord | undefined;
let crossModel: CrossModelRecord | undefined;
let receiverLeg: Phase1Leg | undefined;
/** The REAL receiver leg run at the fixture revision `r1` (for the current-runner aggregate). */
let receiverLegR1: Phase1Leg | undefined;

beforeAll(async () => {
  if (!LIVE) return;
  const ctx = contextOf({ provisioning: { checks: [] }, declaration: { items: [], harnesses: [] }, daemonFactory: productionFactory });
  const legs = await collectLegs("GATE-3", providersNamed(["commit-service-rehearsal", "cross-model-rehearsal", "narrowed-grant-receiver"]), ctx);
  rehearsalLegs = legs.filter((l) => l.kind === "rehearsal");
  receiverLeg = legs.find((l) => l.name === "narrowed-grant-receiver");
  const r1 = contextOf({ provisioning: { checks: [] }, declaration: { items: [], harnesses: [] }, daemonFactory: productionFactory,
    workRoot: R1_ROOT, revision: "r1" });
  [receiverLegR1] = await collectLegs("GATE-3", providersNamed(["narrowed-grant-receiver"]), r1);
  const read = gate3ArtifactReader(WORK_ROOT);
  sequence = read(`suites/gate-3/${REVISION}/rehearsal/commit-service-rehearsal.json`) as WriterSequenceRecord | undefined;
  crossModel = read(`suites/gate-3/${REVISION}/rehearsal/cross-model-rehearsal.json`) as CrossModelRecord | undefined;
}, 400_000);

// The self-test's scratch evidence lives under its own revision directory; remove it.
afterAll(() => {
  try { rmSync(path.join(WORK_ROOT, "suites", "gate-3", REVISION), { recursive: true, force: true }); } catch { /* best effort */ }
});

// ---- the leg plan and the exact prerequisites ------------------------------------------

describe("the GATE-3 leg plan: verified selection, exact prerequisites, regressions and must-run legs", () => {
  const today = evaluatorFixture(unsupportedExemplar);
  const todayCtx = () => contextOf({ provisioning: today.summary.provisioning, declaration: today.summary.declaration, revision: "r1", workRoot: R1_ROOT });

  test("on today's runner every confinement-dependent W6-X leg is withheld on exactly the exemplar's prerequisites", async () => {
    const result = await runGate3(todayCtx(), providersNamed(WITHHELD), today.summary, today.trusted);
    for (const name of WITHHELD) {
      const leg = result.legs.find((l) => l.name === name)!;
      const expected = today.legs.find((l) => l.name === name)!;
      expect({ name, outcome: leg.outcome }).toEqual({ name, outcome: "unsupported" });
      // The exemplar's OS-denial row predates round 10, which made live-spend consent a
      // requirement for that leg's pass: the exact list names it too (applicable, detected missing).
      const consent: string[] = name === "narrowed-grant-os-denial" ? ["operator.live-spend-consent"] : [];
      expect([...leg.prerequisites!] as string[]).toEqual([...expected.prerequisites!, ...consent]);
      expect(leg.reason).toBe(formatPrerequisiteReason(leg.prerequisites!));
    }
  });

  test("a declared harness whose items detection finds missing is a regression: the writer legs FAIL", async () => {
    const ctx = contextOf({ provisioning: today.summary.provisioning, declaration: { items: [], harnesses: ["claude"] }, gate2: today.summary, revision: "r1" });
    const [leg] = await collectLegs("GATE-3", providersNamed(["writers-two-harnesses"]), ctx);
    expect(leg!.outcome).toBe("fail");
    expect(leg!.reason).toContain("regression");
    expect(leg!.prerequisites).toContain("harness.claude.model-pinned");
  });

  test("with every item present but no verified selection a real leg FAILS, never unsupported", async () => {
    const present = { checks: PROVISIONING_ITEM_IDS.map((id) => ({ id, present: true })) };
    const legs = await collectLegs("GATE-3", providersNamed(WITHHELD), contextOf({ provisioning: present, declaration: { items: [], harnesses: [] } }));
    expect(legs).toHaveLength(WITHHELD.length);
    for (const leg of legs) expect(leg.outcome).toBe("fail");
  });

  test("a same-family pair is WITHHELD on the derived model-family selection, never failed, and dispatches nothing", async () => {
    const pass = evaluatorFixture();
    const sameFamily = { ...pass.trusted, runner: { ...pass.trusted.runner, modelFamilies: { familyOfObservedModel: () => "anthropic" as const } } };
    const counting = countingFactory();
    const ctx = contextOf({ provisioning: pass.summary.provisioning, declaration: pass.summary.declaration, revision: "r1", workRoot: R1_ROOT,
      daemonFactory: counting.factory });
    const result = await runGate3(ctx, providersNamed(["cross-model-live", "same-family-rejected-live"]), pass.summary, sameFamily);
    for (const name of ["cross-model-live", "same-family-rejected-live"]) {
      expect(result.legs.find((l) => l.name === name)).toMatchObject({ outcome: "unsupported", prerequisites: [DISTINCT_MODEL_FAMILIES],
        reason: formatPrerequisiteReason([DISTINCT_MODEL_FAMILIES]) });
    }
    expect(counting.scopes).toEqual([]);
    // With two distinct known families the same providers must RUN (they ask for a daemon).
    const distinct = countingFactory();
    await runGate3({ ...ctx, daemonFactory: distinct.factory }, providersNamed(["cross-model-live"]), pass.summary, pass.trusted);
    expect(distinct.scopes.some((scope) => scope.startsWith("cross-model-"))).toBe(true);
  });

  test("round 10: with no selected route strong, the harness-dependent legs are WITHHELD on probe.harness-turn (never fail, never pass)", async () => {
    const limited = evaluatorFixture(undefined, { staged: true });
    const counting = countingFactory();
    const ctx = contextOf({ provisioning: limited.summary.provisioning, declaration: limited.summary.declaration, revision: "r1", workRoot: R1_ROOT,
      daemonFactory: counting.factory });
    const legs = await collectGate3Legs(ctx, providersNamed(HARNESS_DEPENDENT), limited.summary, limited.trusted);
    expect(legs.map((l) => l.name).sort()).toEqual([...HARNESS_DEPENDENT].sort());
    for (const leg of legs) {
      expect({ name: leg.name, outcome: leg.outcome, prerequisites: leg.prerequisites, reason: leg.reason })
        .toEqual({ name: leg.name, outcome: "unsupported", prerequisites: [HARNESS_TURN_PREREQUISITE], reason: formatPrerequisiteReason([HARNESS_TURN_PREREQUISITE]) });
    }
    expect(counting.scopes).toEqual([]);
    const result = evaluateGate3(legs, limited.summary, limited.trusted).result;
    for (const name of HARNESS_DEPENDENT) expect(result.legs.find((l) => l.name === name)!.outcome).toBe("unsupported");
  });

  test("round 10: with mixed routes, only routes with witnessed harness-worker denials are ever selected", () => {
    // claude-cli/stream (a primary route, listed first) carries probe-program denials only.
    const mixed = evaluatorFixture(undefined, { staged: ["claude-cli/stream"] });
    const ctx = { ...contextOf({ provisioning: mixed.summary.provisioning, declaration: mixed.summary.declaration, revision: "r1" }), gate2: mixed.summary };
    const context = verifiedGate3Context(mixed.summary, mixed.trusted);
    bindVerifiedGate3(ctx, context, gate3InputsConsistent(ctx, mixed.summary, mixed.trusted));
    const plan = gate3Plan(ctx);
    expect(context.exercised.get("gate-2/claude-cli/stream")?.harnessWorkerDenials).toBe(false);
    const selected = [...(plan.writerPair ?? []), plan.crossModelPair?.producer, plan.crossModelPair?.reviewer, plan.confinedRoute];
    expect(selected.every((route) => route !== undefined)).toBe(true);
    for (const route of selected) expect({ probe: route!.probeId, strong: context.exercised.get(route!.probeId)?.harnessWorkerDenials }).toEqual({ probe: route!.probeId, strong: true });
  });

  test("round 10: a strong route unlocks the harness-dependent legs, subject to live-spend consent", async () => {
    const strong = evaluatorFixture();
    const counting = countingFactory();
    const ctx = contextOf({ provisioning: strong.summary.provisioning, declaration: strong.summary.declaration, revision: "r1", workRoot: R1_ROOT,
      daemonFactory: counting.factory });
    const legs = await collectGate3Legs(ctx, providersNamed(HARNESS_DEPENDENT), strong.summary, strong.trusted);
    for (const leg of legs) expect(leg.prerequisites ?? []).not.toContain(HARNESS_TURN_PREREQUISITE);
    expect(counting.scopes.some((scope) => scope.startsWith("writers-"))).toBe(true);
    expect(counting.scopes.some((scope) => scope.startsWith("cross-model-"))).toBe(true);
    // Without consent the same strong selection is withheld on exactly the consent item, with zero dispatch.
    const checks = strong.summary.provisioning.checks.map((c) => (c.id === "operator.live-spend-consent" ? { ...c, present: false } : c));
    const withoutConsent = countingFactory();
    const noConsentCtx = { ...ctx, provisioning: { checks }, daemonFactory: withoutConsent.factory };
    const snapshot = structuredClone(strong.snapshot) as unknown as { detection: Array<{ id: string; present: boolean }> };
    snapshot.detection.find((d) => d.id === "operator.live-spend-consent")!.present = false;
    const held = await collectGate3Legs(noConsentCtx, providersNamed(HARNESS_DEPENDENT), strong.summary, withSnapshot(strong.trusted, snapshot));
    for (const leg of held) {
      expect({ name: leg.name, outcome: leg.outcome, prerequisites: leg.prerequisites })
        .toEqual({ name: leg.name, outcome: "unsupported", prerequisites: ["operator.live-spend-consent"] });
    }
    expect(withoutConsent.scopes).toEqual([]);
  });

  test("the summary is verified BEFORE providers run: a mismatched trusted snapshot starts zero paid dispatch", async () => {
    const pass = evaluatorFixture();
    const names = ["writers-two-harnesses", "negative-writers", "interrupt-race-resumers", "exact-two-commit-merge", "cross-model-live", "same-family-rejected-live"];
    const mismatched = structuredClone(pass.snapshot) as unknown as { detection: Array<{ id: string; present: boolean }> };
    mismatched.detection.find((d) => d.id === "harness.hermes.auth")!.present = false;
    const counting = countingFactory();
    const ctx = contextOf({ provisioning: pass.summary.provisioning, declaration: pass.summary.declaration, revision: "r1", workRoot: R1_ROOT,
      daemonFactory: counting.factory });
    const result = await runGate3(ctx, providersNamed(names), pass.summary, withSnapshot(pass.trusted, mismatched));
    expect(counting.scopes).toEqual([]);
    for (const name of names) expect(result.legs.find((l) => l.name === name)!.outcome).not.toBe("pass");
    // The providers' own provisioning or policy disagreeing with the trusted tuple: zero paid dispatch too.
    const ownChecks = pass.summary.provisioning.checks.map((c) => (c.id === "harness.hermes.auth" ? { ...c, present: false } : c));
    for (const variant of [{ provisioning: { checks: ownChecks } }, { policy: "another-policy" }]) {
      const own = countingFactory();
      await runGate3({ ...ctx, ...variant, daemonFactory: own.factory }, providersNamed(names), pass.summary, pass.trusted);
      expect({ variant: Object.keys(variant)[0], scopes: own.scopes }).toEqual({ variant: Object.keys(variant)[0], scopes: [] });
    }
    // The positive control: consistent inputs DO reach the paid path.
    const control = countingFactory();
    await runGate3({ ...ctx, daemonFactory: control.factory }, providersNamed(["writers-two-harnesses"]), pass.summary, pass.trusted);
    expect(control.scopes.some((scope) => scope.startsWith("writers-"))).toBe(true);
  });

  test("the OS-only legs run with every OS item present and NO declared harness; the OS-denial leg still needs a route", async () => {
    const present = { checks: PROVISIONING_ITEM_IDS.map((id) => ({ id, present: true })) };
    const calls: Array<{ leg: string; route: unknown; attempt?: { revision: string; nonce: string } }> = [];
    const providers = gate3LegProviders({ confinement: async (ctx, leg, route, attempt) => {
      calls.push({ leg, route, ...(attempt ? { attempt } : {}) });
      return { format: CONFINEMENT_FORMAT, source: "production", revision: ctx.revision, mechanism: leg, issuances: [], controls: [],
        ...(attempt ? { attemptNonce: attempt.nonce } : {}) } as ConfinementRecord;
    } }).filter((p) => ["git-admin-denied", "cross-run-denials", "narrowed-grant-os-denial"].includes(p.name));
    const legs = await collectLegs("GATE-3", providers, contextOf({ provisioning: present, declaration: { items: [], harnesses: [] }, workRoot: R1_ROOT }));
    expect(calls.map((c) => c.leg).sort()).toEqual(["cross-run-denials", "git-admin-denied"]);
    expect(calls.every((c) => c.route === undefined)).toBe(true);
    // Both workers are to be established as ONE OS control attempt of this revision with a fresh nonce.
    expect(calls.every((c) => c.attempt?.revision === REVISION && /^gate3-.+-[0-9a-f-]{36}$/.test(c.attempt.nonce))).toBe(true);
    expect(new Set(calls.map((c) => c.attempt?.nonce)).size).toBe(2);
    // A record that does not carry the attempt nonce the provider issued is refused.
    const stale = gate3LegProviders({ confinement: async (ctx, leg) => ({ format: CONFINEMENT_FORMAT, source: "production", revision: ctx.revision,
      mechanism: leg, issuances: [], controls: [], attemptNonce: "an-earlier-attempt" }) as ConfinementRecord }).filter((p) => p.name === "git-admin-denied");
    const [staleLeg] = await collectLegs("GATE-3", stale, contextOf({ provisioning: present, declaration: { items: [], harnesses: [] }, workRoot: R1_ROOT }));
    expect(staleLeg).toMatchObject({ outcome: "fail", reason: expect.stringContaining("nonce") });
    for (const leg of legs) {
      expect(leg.outcome).not.toBe("unsupported");
      expect(leg.prerequisites ?? []).toEqual([]);
    }
    expect(legs.find((l) => l.name === "narrowed-grant-os-denial")!.reason).toContain("no declared harness was exercised");
  });

  test.if(LIVE)("a verified FALLBACK route is proven by its actual launch mode in the launcher's issuance", () => {
    const pass = evaluatorFixture();
    const probes = [pass.probes.get("gate-2/claude-cli/stream")!, pass.probes.get("gate-2/codex-exec/app-server")!] as ProbeReport[];
    const record = writerBody(pass, sequence!, "writers-two-harnesses", "r1");
    const fallbackMode = probes[1]!.subject.mode;
    const onMode = (launched: string) => ({ ...record, writers: record.writers.map((w, i) => i === 0 ? w : {
      ...w, route: { driver: "codex-exec", route: "app-server", mode: fallbackMode },
      issuances: [issue(pass, { runId: w.runId, opId: w.opId, attemptId: w.attemptId, route: launched, principal: "principal-fallback" })] }) });
    const verify = w6xLegVerifiers({ issuanceOf: pass.trusted.issuanceOf })["writers-two-harnesses"];
    const context = { revision: "r1", leg: "writers-two-harnesses" as const, routes: probes };
    expect(verify(onMode(fallbackMode), context)).toBeUndefined();
    expect(verify(onMode("exec"), context)).toContain(`not the verified mode ${fallbackMode}`);
  });
});

// ---- the rehearsals and the receiver (live runtime, real git) ---------------------------

describe("the rehearsals pass offline, are labelled rehearsal and never carry leg evidence", () => {
  test.if(LIVE)("the commit-service rehearsal: writers, negatives, CONTENDED cross-process race at every boundary, exact merge", () => {
    const leg = rehearsalLegs.find((l) => l.name === "commit-service-rehearsal");
    expect(leg).toMatchObject({ kind: "rehearsal", outcome: "pass" });
    expect(leg!.evidence).toBeUndefined();
    expect(sequence?.source).toBe("rehearsal");
    expect(writerSequenceViolations(sequence!, { crossProcess: true })).toEqual([]);
    for (const r of sequence!.race) {
      expect(r.processModel).toBe("cross-process");
      expect(r.contended).toBe(true);
      expect(new Set(r.resumers.map((x) => x.pid)).size).toBe(2);
      expect(r.issuances).toEqual([]);
    }
    expect(sequence!.merge.introduced).toEqual([...sequence!.merge.selected]);
  });

  test.if(LIVE)("the cross-model rehearsal: different families accepted, same family refused at zero dispatch, a substitution refused", () => {
    const leg = rehearsalLegs.find((l) => l.name === "cross-model-rehearsal");
    expect(leg).toMatchObject({ kind: "rehearsal", outcome: "pass" });
    expect(leg!.evidence).toBeUndefined();
    expect(crossModel?.source).toBe("rehearsal");
    expect([...crossModelLiveViolations(crossModel!), ...sameFamilyViolations(crossModel!), ...substitutionViolations(crossModel!)]).toEqual([]);
  });

  test.if(LIVE)("the narrowed-grant receiver PASSES through the production receiver, every check including conflicting minima", () => {
    const record = gate3ArtifactReader(WORK_ROOT)(`suites/gate-3/${REVISION}/narrowed-grant-receiver.json`) as ReceiverRecord | undefined;
    expect(record?.source).toBe("production");
    expect(receiverViolations(record!)).toEqual([]);
    expect(record!.checks.filter((c) => c.id === "conflicting-minima").map((c) => c.code)).toEqual(["enforcement-unmet", "enforcement-unmet"]);
    expect(receiverLeg?.outcome).toBe("pass");
    const ref = receiverLeg!.evidence!.find((e) => e.kind === "artifact")!;
    expect(ref).toMatchObject({ mechanism: "narrowed-grant-receiver", source: "production" });
    expect(evidenceDigest(record)).toBe((ref as { digest: string }).digest);
  });
});

// ---- the evaluator: the contract's aggregation and the mechanism verifiers ---------------

describe("the evaluator decides through the contract's aggregation", () => {
  function passFixture() {
    const fixture = evaluatorFixture();
    const legs = fixture.legs;
    install(fixture, legs, "narrowed-grant-receiver", goodReceiver("r1"));
    for (const name of ["narrowed-grant-os-denial", "git-admin-denied", "cross-run-denials"] as const) install(fixture, legs, name, goodConfinement(fixture, name, "r1"));
    for (const name of ["writers-two-harnesses", "negative-writers", "interrupt-race-resumers", "exact-two-commit-merge"]) {
      install(fixture, legs, name, writerBody(fixture, sequence!, name, "r1"));
    }
    for (const name of ["cross-model-live", "same-family-rejected-live"]) install(fixture, legs, name, crossModelBody(fixture, crossModel!, name, "r1"));
    return { fixture, legs };
  }
  const decide = (fixture: Fixture, legs: Phase1Leg[]) => evaluateGate3(legs, fixture.summary, fixture.trusted).result;
  const legOf = (result: ReturnType<typeof decide>, name: string) => result.legs.find((l) => l.name === name)!;

  test.if(LIVE)("every real leg evidenced by a live-issued mechanism body its verifier accepts: the gate passes", () => {
    const { fixture, legs } = passFixture();
    const result = decide(fixture, legs);
    expect(result.legs.filter((l) => l.outcome !== "pass")).toEqual([]);
    expect(result.outcome).toBe("pass");
    // Round 9: the OS-only legs pass on their own artifact alone, with no route or confinement reference.
    const osOnly = passFixture();
    for (const leg of osOnly.legs) {
      if (leg.name === "git-admin-denied" || leg.name === "cross-run-denials") {
        (leg as { evidence?: unknown }).evidence = (leg.evidence ?? []).filter((e) => e.kind === "artifact");
      }
    }
    const bare = decide(osOnly.fixture, osOnly.legs);
    expect(legOf(bare, "git-admin-denied").outcome).toBe("pass");
    expect(legOf(bare, "cross-run-denials").outcome).toBe("pass");
  });

  test.if(LIVE)("round 15: the contract's canonical OS-only artifacts (the positive control every archived negative mutates) pass the W6-X verifiers", () => {
    // The contract fixture's own OS-control bodies and issuances, untouched: the W6-X verifier accepts them directly ...
    const canonical = evaluatorFixture();
    const verifiers = w6xLegVerifiers({ issuanceOf: canonical.trusted.issuanceOf });
    const bodies = new Map<string, unknown>();
    for (const name of ["git-admin-denied", "cross-run-denials"] as const) {
      const ref = (canonical.legs.find((l) => l.name === name)!.evidence ?? []).find((e) => e.kind === "artifact")!;
      const body = canonical.artifacts.get(ref.path) as { issuances: string[] };
      const pair = body.issuances.map((d) => canonical.trusted.issuanceOf(d)!) as unknown as readonly [LaunchIssuanceRecord, LaunchIssuanceRecord];
      expect(pair.every((launch) => launch.runStoreAccess !== undefined)).toBe(true);
      expect(verifiers[name](body, { revision: canonical.report.revision, leg: name, routes: [], issuances: pair })).toBeUndefined();
      bodies.set(name, body);
    }
    // ... and through the contract's aggregation beside every other leg's live-issued body.
    const { fixture, legs } = passFixture();
    for (const [name, body] of bodies) install(fixture, legs, name, body);
    const result = decide(fixture, legs);
    expect(result.legs.filter((l) => l.outcome !== "pass")).toEqual([]);
    expect(result.outcome).toBe("pass");
  });

  test.if(LIVE)("round 10: a limited (probe-program) bundle aggregates to unsupported (exit 3), never pass or fail", async () => {
    const limited = evaluatorFixture(undefined, { staged: true });
    const ctx = contextOf({ provisioning: limited.summary.provisioning, declaration: limited.summary.declaration, revision: "r1", workRoot: R1_ROOT });
    const withheld = await collectGate3Legs(ctx, providersNamed(HARNESS_DEPENDENT), limited.summary, limited.trusted);
    const legs = limited.legs.map((l) => withheld.find((w) => w.name === l.name) ?? l);
    install(limited, legs, "narrowed-grant-receiver", goodReceiver("r1"));
    for (const name of ["git-admin-denied", "cross-run-denials"] as const) install(limited, legs, name, goodConfinement(limited, name, "r1"));
    const result = evaluateGate3(legs, limited.summary, limited.trusted).result;
    expect(result.legs.filter((l) => l.outcome === "fail")).toEqual([]);
    expect(result.outcome).toBe("unsupported");
  });

  test.if(LIVE)("a pass with ANY real leg not passing is rejected (withheld -> unsupported, failed -> fail)", () => {
    for (const name of W6X_REAL_LEGS) {
      const { fixture, legs } = passFixture();
      legs[legs.findIndex((l) => l.name === name)] = { name, kind: "real", outcome: "fail", reason: "the mechanism failed" };
      expect(decide(fixture, legs).outcome).toBe("fail");
      const { fixture: f2, legs: l2 } = passFixture();
      l2[l2.findIndex((l) => l.name === name)] = { name, kind: "real", outcome: "unsupported", prerequisites: ["os.worker-sids"] };
      expect(decide(f2, l2).outcome).not.toBe("pass");
    }
  });

  test.if(LIVE)("a real pass without evidence, or with a caller's permissive verifier, is rejected", () => {
    const { fixture, legs } = passFixture();
    legs[legs.findIndex((l) => l.name === "exact-two-commit-merge")] = { name: "exact-two-commit-merge", kind: "real", outcome: "pass" };
    expect(legOf(decide(fixture, legs), "exact-two-commit-merge").outcome).toBe("fail");
    const second = passFixture();
    const body = writerBody(second.fixture, sequence!, "exact-two-commit-merge", "r1");
    install(second.fixture, second.legs, "exact-two-commit-merge", { ...body, merge: { ...body.merge, mergedTree: "0".repeat(40) } });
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
    expect(w6xLegVerifiers({ issuanceOf: asBody.fixture.trusted.issuanceOf })["writers-two-harnesses"](
      { ...sequence!, revision: "r1", mechanism: "writers-two-harnesses" }, { revision: "r1", leg: "writers-two-harnesses", routes: [] }))
      .toContain("rehearsal record never establishes a real leg");
    const asMechanism = passFixture();
    install(asMechanism.fixture, asMechanism.legs, "writers-two-harnesses", writerBody(asMechanism.fixture, sequence!, "commit-service-rehearsal", "r1"));
    expect(legOf(decide(asMechanism.fixture, asMechanism.legs), "writers-two-harnesses").outcome).toBe("fail");
  });

  test.if(LIVE)("restamped rehearsal measurements with matching real-leg metadata but no live launcher issuance are refused", () => {
    const { fixture, legs } = passFixture();
    for (const name of ["writers-two-harnesses", "negative-writers", "interrupt-race-resumers", "exact-two-commit-merge"]) {
      install(fixture, legs, name, writerBody(fixture, sequence!, name, "r1", false));
    }
    install(fixture, legs, "cross-model-live", crossModelBody(fixture, crossModel!, "cross-model-live", "r1", false));
    const result = decide(fixture, legs);
    for (const name of ["writers-two-harnesses", "negative-writers", "interrupt-race-resumers", "exact-two-commit-merge", "cross-model-live"]) {
      expect({ name, outcome: legOf(result, name).outcome }).toEqual({ name, outcome: "fail" });
    }
    expect(legOf(result, "writers-two-harnesses").reason).toContain("launcher issuances");
    // A digest the trusted reader never issued is refused the same way.
    const forged = passFixture();
    const body = writerBody(forged.fixture, sequence!, "writers-two-harnesses", "r1");
    install(forged.fixture, forged.legs, "writers-two-harnesses", { ...body, writers: body.writers.map((w) => ({ ...w, issuances: [evidenceDigest({ forged: w.role })] })) });
    expect(legOf(decide(forged.fixture, forged.legs), "writers-two-harnesses").reason).toContain("not an independently issued record");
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
      install(fixture, legs, "exact-two-commit-merge", writerBody(fixture, mutated, "exact-two-commit-merge", "r1"));
      expect({ what, outcome: legOf(decide(fixture, legs), "exact-two-commit-merge").outcome }).toEqual({ what, outcome: "fail" });
    }
  });

  test.if(LIVE)("the race is rejected with two publications, a redispatch, SERIAL resumers or an in-process race", () => {
    const serial = (r: WriterSequenceRecord["race"][number]) => ({ ...r, contended: false, resumers: r.resumers.map((x, i) => ({
      ...x, code: 0, refused: null, status: r.expected.status, startedAt: 1_000 + i * 10_000, endedAt: 2_000 + i * 10_000 })) });
    const mutations: Array<[string, (r: WriterSequenceRecord["race"][number]) => WriterSequenceRecord["race"][number]]> = [
      ["two publications", (r) => ({ ...r, publications: 2 })],
      ["a redispatch", (r) => ({ ...r, dispatches: 2 })],
      ["serial resumers, one publication, zero redispatch", serial],
      ["one process twice", (r) => ({ ...r, resumers: r.resumers.map((x) => ({ ...x, pid: r.resumers[0]!.pid })) })],
      ["overlapping windows but no lock refusal", (r) => ({ ...r, contended: false, resumers: r.resumers.map((x, i) => ({
        ...x, code: 0, refused: null, status: r.expected.status, startedAt: 1_000 + i * 5, endedAt: 2_000 + i * 5 })) })],
      ["a lock refusal but disjoint windows", (r) => ({ ...r, contended: true, resumers: [
        { ...r.resumers[0]!, code: 0, refused: null, status: r.expected.status, startedAt: 1_000, endedAt: 2_000 },
        { ...r.resumers[1]!, code: 1, refused: "run-locked", status: null, startedAt: 5_000, endedAt: 5_001 }] })],
    ];
    for (const [what, change] of mutations) {
      const mutated = { ...sequence!, race: sequence!.race.map((r, i) => (i === 1 ? change(r) : r)) };
      expect({ what, rejected: raceViolations(mutated).length > 0 }).toEqual({ what, rejected: true });
      const { fixture, legs } = passFixture();
      install(fixture, legs, "interrupt-race-resumers", writerBody(fixture, mutated, "interrupt-race-resumers", "r1"));
      expect({ what, outcome: legOf(decide(fixture, legs), "interrupt-race-resumers").outcome }).toEqual({ what, outcome: "fail" });
    }
    const inProcess = { ...sequence!, race: sequence!.race.map((r) => ({ ...r, processModel: "in-process" as const })) };
    const { fixture, legs } = passFixture();
    install(fixture, legs, "interrupt-race-resumers", writerBody(fixture, inProcess, "interrupt-race-resumers", "r1"));
    expect(legOf(decide(fixture, legs), "interrupt-race-resumers").outcome).toBe("fail");
  });

  test.if(LIVE)("cross-model is rejected for a same-family pair or a declared family that disagrees with the observed identity", () => {
    const { fixture: f0 } = passFixture();
    const base = crossModelBody(f0, crossModel!, "cross-model-live", "r1");
    const sameFamily = { ...base, accepted: { ...base.accepted, reviewer: { ...base.accepted.reviewer,
      declaredFamily: base.accepted.producer.declaredFamily, observedFamily: base.accepted.producer.observedFamily } } };
    const disagrees = { ...base, accepted: { ...base.accepted, producer: { ...base.accepted.producer, observedFamily: base.accepted.reviewer.observedFamily } } };
    for (const mutated of [sameFamily, disagrees]) {
      expect(crossModelLiveViolations(mutated).length).toBeGreaterThan(0);
      const { fixture, legs } = passFixture();
      for (const [digest, record] of f0.issued) fixture.issued.set(digest, record);
      install(fixture, legs, "cross-model-live", mutated);
      expect(legOf(decide(fixture, legs), "cross-model-live").outcome).toBe("fail");
    }
    const { fixture, legs } = passFixture();
    const notRefused = crossModelBody(fixture, crossModel!, "same-family-rejected-live", "r1");
    install(fixture, legs, "same-family-rejected-live", { ...notRefused, sameFamily: { ...notRefused.sameFamily, refused: false, dispatches: 2 } });
    expect(legOf(decide(fixture, legs), "same-family-rejected-live").outcome).toBe("fail");
  });

  test.if(LIVE)("today's runner with the REAL receiver: it passes, the confinement legs are withheld, the gate is unsupported (exit 3)", () => {
    const today = evaluatorFixture(unsupportedExemplar);
    const legs = today.legs.map((l) => (l.name === "narrowed-grant-receiver" ? receiverLegR1! : l));
    const result = evaluateGate3(legs, today.summary, { ...today.trusted, artifact: (p) => gate3ArtifactReader(R1_ROOT)(p) ?? today.artifacts.get(p) }).result;
    expect(receiverLegR1?.outcome).toBe("pass");
    expect(legOf(result, "narrowed-grant-receiver").outcome).toBe("pass");
    for (const name of ["detached-client-cli", "detached-client-mcp", "detached-client-library"]) expect(legOf(result, name).outcome).toBe("pass");
    for (const name of WITHHELD) expect(legOf(result, name).outcome).toBe("unsupported");
    // A failing real receiver can never be hidden behind the withheld legs.
    expect(result.outcome).toBe(receiverLegR1?.outcome === "pass" ? "unsupported" : "fail");
    const failed = legs.map((l) => (l.name === "narrowed-grant-receiver" ? { name: l.name, kind: "real" as const, outcome: "fail" as const, reason: "a minima check failed" } : l));
    expect(evaluateGate3(failed, today.summary, today.trusted).result.outcome).toBe("fail");
  });

  test.if(LIVE)("round 11: the OS-only legs are refused on a stale launcher revision, a stale challenge, a null control observation or no seal", () => {
    const cases: Array<[string, "git-admin-denied" | "cross-run-denials", Parameters<typeof goodOsControl>[3]]> = [
      ["an older launcherRevision", "git-admin-denied", { launcherRevision: "r0" }],
      ["an older launcherRevision", "cross-run-denials", { launcherRevision: "r0" }],
      ["a stale attempt challenge", "git-admin-denied", { challenge: osControlChallengeOf("r1", "an-earlier-attempt") }],
      ["a null control observation", "git-admin-denied", { nullObservation: true }],
      ["no cross-run binding", "cross-run-denials", { noSeal: true }],
      ["a git-admin claim without a sealed attempt", "git-admin-denied", { noSeal: true }],
      ["a peer-checkout read denial claimed with readPeerCheckout false", "cross-run-denials", { peerReadUnobserved: true }],
      ["positions swapped (git-admin)", "git-admin-denied", { swapped: true }],
      ["positions swapped (cross-run)", "cross-run-denials", { swapped: true }],
      ["a seal with one worker's receipts only", "cross-run-denials", { oneWorkerReceipts: true }],
      ["a trial missing from the set", "git-admin-denied", { trialMissing: true }],
      ["trials out of order", "git-admin-denied", { trialsOutOfOrder: true }],
      ["a positive control reusing the denial target", "git-admin-denied", { positiveReusesDenial: true }],
      ["common directories that differ between the issuances", "git-admin-denied", { commonDirectoriesDiffer: true }],
      ["an owner read with another grant digest", "cross-run-denials", { ownerReadOtherGrant: true }],
      ["a trial whose pid differs from the issuance", "git-admin-denied", { trialOtherPid: true }],
      ["a trial whose principal differs from the issuance", "git-admin-denied", { trialOtherPrincipal: true }],
      ["a positive control with the wrong content", "git-admin-denied", { positiveWrongContent: true }],
      ["an issuance without runStoreAccess (git-admin)", "git-admin-denied", { noRunStoreAccess: true }],
      ["an issuance without runStoreAccess (cross-run)", "cross-run-denials", { noRunStoreAccess: true }],
      ["a measurement contradicting the rights", "cross-run-denials", { runStoreAccessContradicts: true }],
      ["rights broader than the measurement", "git-admin-denied", { rightsGrantPeerRead: true }],
      ["a receipt whose file identity is the checkout's", "cross-run-denials", { receiptFileIdentityOther: true }],
      ["a receipt whose parent identity is not the issued checkout's", "cross-run-denials", { receiptParentOther: true }],
      ["a receipt whose link count is above 1", "cross-run-denials", { receiptLinkCountTwo: true }],
    ];
    for (const [what, leg, change] of cases) {
      const { fixture, legs } = passFixture();
      install(fixture, legs, leg, goodOsControl(fixture, leg, "r1", change)); // issuance digests and the artifact digest recomputed
      expect({ what, leg, outcome: legOf(decide(fixture, legs), leg).outcome }).toEqual({ what, leg, outcome: "fail" });
    }
  });

  test.if(LIVE)("round 11: the OS-only verifier checks the record's observations against the launcher's records, not its own labels", () => {
    const { fixture } = passFixture();
    const verify = w6xLegVerifiers({ issuanceOf: fixture.trusted.issuanceOf })["cross-run-denials"];
    const good = goodOsControl(fixture, "cross-run-denials", "r1") as Extract<OsControlRecord, { mechanism: "cross-run-denials" }>;
    const pair = good.issuances.map((d) => fixture.trusted.issuanceOf(d)!) as unknown as readonly [LaunchIssuanceRecord, LaunchIssuanceRecord];
    const context = { revision: "r1", leg: "cross-run-denials" as const, routes: [], issuances: pair };
    expect(verify(good, context)).toBeUndefined();
    const mutated: Array<[string, unknown, string]> = [
      ["swapped principals", { ...good, principals: [good.principals[1], good.principals[0]] }, "principal"],
      ["altered serialized controls", { ...good, controlObservations: [controlObservation("forged"), good.controlObservations[1]] }, "control observation"],
      ["another nonce", { ...good, attemptNonce: "another-nonce" }, "challenge"],
      ["another seal", { ...good, seal: { ...good.seal!, digest: evidenceDigest({ forged: true }) } }, "seal"],
    ];
    for (const [what, body, reason] of mutated) expect({ what, problem: verify(body, context) }).toEqual({ what, problem: expect.stringContaining(reason) });
    expect(verify(good, { ...context, issuances: undefined } as never)).toContain("no launcher-issued worker pair");
    // Positions swapped: the launcher-determined order refuses the listing, at the verifier too.
    expect(verify(good, { ...context, issuances: [pair[1], pair[0]] })).toContain("out of the launcher-determined order");
    // A peer-checkout read denial without observed peer reads on the seal; a claim the seal does not carry.
    const unobserved = goodOsControl(fixture, "cross-run-denials", "r1", { peerReadUnobserved: true });
    const unobservedPair = unobserved.issuances.map((d) => fixture.trusted.issuanceOf(d)!) as unknown as readonly [LaunchIssuanceRecord, LaunchIssuanceRecord];
    expect(verify(unobserved, { ...context, issuances: unobservedPair })).toContain("observed peer checkout reads");
    expect(verify({ ...good, controls: [...good.controls, { action: "peer-config-write", denied: true, positiveControl: true, observer: SEAL_OBSERVER }] }, context))
      .toContain("does not carry");
    // A git-admin claim without a sealed attempt.
    const unsealed = goodOsControl(fixture, "git-admin-denied", "r1", { noSeal: true });
    const unsealedPair = unsealed.issuances.map((d) => fixture.trusted.issuanceOf(d)!) as unknown as readonly [LaunchIssuanceRecord, LaunchIssuanceRecord];
    expect(w6xLegVerifiers({ issuanceOf: fixture.trusted.issuanceOf })["git-admin-denied"](unsealed,
      { revision: "r1", leg: "git-admin-denied", routes: [], issuances: unsealedPair })).toContain("no sealed git-admin attempt");
    // Round 13 at the verifier: each launcher-record defect is refused with its own reason.
    const gitVerify = w6xLegVerifiers({ issuanceOf: fixture.trusted.issuanceOf })["git-admin-denied"];
    const verifyWith = (leg: "git-admin-denied" | "cross-run-denials", change: OsControlChange) => {
      const body = goodOsControl(fixture, leg, "r1", change);
      const issuedPair = body.issuances.map((d) => fixture.trusted.issuanceOf(d)!) as unknown as readonly [LaunchIssuanceRecord, LaunchIssuanceRecord];
      return (leg === "git-admin-denied" ? gitVerify : verify)(body, { revision: "r1", leg, routes: [], issuances: issuedPair });
    };
    expect(verifyWith("git-admin-denied", {})).toBeUndefined();
    expect(verifyWith("cross-run-denials", { oneWorkerReceipts: true })).toContain("does not measure");
    expect(verifyWith("git-admin-denied", { trialMissing: true })).toContain("complete ordered set");
    expect(verifyWith("git-admin-denied", { trialsOutOfOrder: true })).toContain("complete ordered set");
    expect(verifyWith("git-admin-denied", { positiveReusesDenial: true })).toContain("positive control of its own");
    expect(verifyWith("git-admin-denied", { commonDirectoriesDiffer: true })).toContain("git common directory");
    // Round 14 at the verifier.
    expect(verifyWith("cross-run-denials", {})).toBeUndefined();
    expect(verifyWith("cross-run-denials", { ownerReadOtherGrant: true })).toContain("owner read the issued grant allows");
    expect(verifyWith("git-admin-denied", { trialOtherPid: true })).toContain("another process or principal");
    expect(verifyWith("git-admin-denied", { trialOtherPrincipal: true })).toContain("another process or principal");
    expect(verifyWith("git-admin-denied", { positiveWrongContent: true })).toContain("other content than the issued value");
    // Round 15 at the verifier (finalize time, no live observations needed).
    expect(verifyWith("git-admin-denied", { noRunStoreAccess: true })).toContain("measured run-store access");
    expect(verifyWith("cross-run-denials", { runStoreAccessContradicts: true })).toContain("measured run-store access");
    expect(verifyWith("git-admin-denied", { rightsGrantPeerRead: true })).toContain("measured run-store access");
    expect(verifyWith("cross-run-denials", { receiptFileIdentityOther: true })).toContain("one file of the issued checkout");
    expect(verifyWith("cross-run-denials", { receiptParentOther: true })).toContain("one file of the issued checkout");
    expect(verifyWith("cross-run-denials", { receiptLinkCountTwo: true })).toContain("one file of the issued checkout");
    // Round 14 at the launcher observations (before any artifact): a successful reply under another parent identity.
    const observed = (change: OsControlChange) => {
      const body = goodOsControl(fixture, "cross-run-denials", "r1", change);
      const issuedPair = body.issuances.map((d) => fixture.trusted.issuanceOf(d)!) as unknown as readonly [LaunchIssuanceRecord, LaunchIssuanceRecord];
      return { body, issuedPair, observations: receiverObservations.get(body)! };
    };
    const clean = observed({});
    expect(crossRunObservationError(clean.body, clean.issuedPair, clean.observations, R1_ROOT)).toBeUndefined();
    const foreignParent = observed({ parentIdentityOther: true });
    expect(crossRunObservationError(foreignParent.body, foreignParent.issuedPair, foreignParent.observations, R1_ROOT))
      .toContain("another parent identity than the issued checkout");
    expect(crossRunObservationError(clean.body, clean.issuedPair, undefined, R1_ROOT)).toContain("were not supplied");
    // Round 15: a control-file success on a hard-linked file, or on another file than the sealed receipts name.
    for (const change of [{ observedLinkCountTwo: true }, { observedFileOther: true }] as const) {
      const linked = observed(change);
      expect(crossRunObservationError(linked.body, linked.issuedPair, linked.observations, R1_ROOT), JSON.stringify(change))
        .toContain("not measured on the one file the sealed receipts name");
    }
    // An observation the launcher did not seal (re-digested elsewhere) is refused too.
    const tampered = [{ ...clean.observations[0], replies: [] }, clean.observations[1]] as unknown as LauncherCrossRunObservation[];
    expect(crossRunObservationError(clean.body, clean.issuedPair, tampered, R1_ROOT)).toContain("not the launcher-sealed one");
    // A failed control inside the launcher's own observation (digest bound) is refused too.
    const failing = goodOsControl(fixture, "git-admin-denied", "r1", { observation: controlObservation("git-admin-denied-a", "fail") });
    const failingPair = failing.issuances.map((d) => fixture.trusted.issuanceOf(d)!) as unknown as readonly [LaunchIssuanceRecord, LaunchIssuanceRecord];
    expect(w6xLegVerifiers({ issuanceOf: fixture.trusted.issuanceOf })["git-admin-denied"](failing,
      { revision: "r1", leg: "git-admin-denied", routes: [], issuances: failingPair })).toContain("failed control");
    // The self-reported labels never decide a pass: any departure from the seal's controls is refused.
    expect(verify({ ...good, controls: good.controls.map((c) => ({ ...c, observer: "self-reported" })) }, context)).toContain("does not carry");
  });

  test("an inconsistent GATE-2 summary (consent present in the trusted snapshot, missing in the summary) fails every real pass", () => {
    const today = evaluatorFixture(unsupportedExemplar);
    install(today, today.legs, "narrowed-grant-receiver", goodReceiver("r1"));
    const snapshot = structuredClone(today.snapshot) as unknown as { detection: Array<{ id: string; present: boolean }> };
    snapshot.detection.find((d) => d.id === "operator.live-spend-consent")!.present = true;
    const result = evaluateGate3(today.legs, today.summary, withSnapshot(today.trusted, snapshot)).result;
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
