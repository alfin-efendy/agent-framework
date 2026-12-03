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
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import * as path from "node:path";
import { dlopen } from "bun:ffi";
import {
  controlObservationDigestOf, evidenceDigest, GIT_ADMIN_SUPPLEMENTAL_TRIALS, gitAdminPositiveName, gitAdminPositiveValue, OS_CROSS_RUN_PAIRED_ACTIONS,
  osConfinementControlsOf, osControlChallengeOf, osCrossRunReceiptBodiesDigestOf, ownerRunStoreGrantDigest,
  type ControlObservation, type CrossRunIssuance, type GitAdminIssuance, type GitAdminTrialIssuance, type LaunchIssuanceRecord,
  type LegArtifactVerifier, type OsCrossRunReceipt, type OsCrossRunReceiptSeal, type OsCrossRunWorkerReceipts, type ProbeReport,
} from "@afw/schemas";
import {
  createWorkflowDaemon, readLauncherControlObservation, Supervisor,
  type LauncherCrossRunObservation, type ProbeSessionFactory, type WorkflowDaemonOptions,
} from "@afw/workflow";
import unsupportedExemplar from "../../packages/schemas/test-fixtures/gate-report/phase1-unsupported.json";
import { FIXTURE_RUNNER, fullBundle } from "../../packages/schemas/test/_phase1-evidence.ts";
import { ConfinedRecordingDriver, confinedLauncher, OFFLINE_ROUTE, refusingSeam } from "../../packages/workflow/test/_confined-doubles.ts";
import { registryRoot } from "../../packages/workflow/src/contracts/run-registry.ts";
import { windowsApi } from "../../packages/workflow/src/boundary/windows/ffi.ts";
import { resolvedRepoRoot, resolvedWorkRoot } from "./lib/env.ts";
import { HermeticGitRunner } from "./lib/git.ts";
import {
  canonicalPrerequisites, collectLegs, DISTINCT_MODEL_FAMILIES, formatPrerequisiteReason, gate3SelectionPrerequisites, HARNESS_TURN_PREREQUISITE,
  PHASE1_DRIVER_IDS, PROVISIONING_ITEM_IDS, readLauncherIssuance,
  type Gate2Summary, type LegProvider, type Phase1Context, type Phase1DaemonFactory, type Phase1Leg, type ProvisioningSnapshot,
} from "./lib/phase1.ts";
import { collectGate3Legs, evaluateGate3, gate3InputsConsistent, runGate3, verifiedGate3Context, type Gate3TrustedInputs } from "./gate3/evaluator.ts";
import { bindVerifiedGate3, gate3LegPrerequisites, gate3Plan } from "./gate3/plan.ts";
import { gate3LegProviders } from "./gate3/providers.ts";
import { NEEDS_CONTROL_OBSERVATION, runOsDenialControl, type OsDenialHost } from "./gate3/os-denial.ts";
import {
  productionRace, productionRaceChildren, productionRaceRefusal, REHEARSAL_RACE_CHILD, rehearsalRaceChildren,
} from "./gate3/race.ts";
import { issuancesFor } from "./gate3/real-hosts.ts";
import {
  createScene, sceneDepthError, sceneDepthSlack, WRITER_GRANT,
} from "./gate3/scene.ts";
import { composeScene, REHEARSAL_WRITERS } from "./gate3/rehearsal/scene.ts";
import { singleWriterScript, WRITER_EPSILON } from "./gate3/fixtures/scoped.ts";
import {
  gate3ArtifactReader, OS_DENIAL_PROMPT, osDenialControlsOf, RECEIVER_FORMAT,
  type CrossModelRecord, type OsDenialRecord, type ReceiverCheck, type ReceiverRecord, type WriterSequenceRecord,
} from "./gate3/records.ts";
import { git as sceneGit, HAVE_GIT, refTip } from "./gate3/scene-git.ts";
import {
  CONFINEMENT_FORMAT, crossModelLiveViolations, mergeViolations, negativeWriterViolations, osDenialViolations, raceViolations, receiverViolations,
  sameFamilyViolations, writerPairViolations,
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

// ---- the offline launcher rig: a scene's protected run registry ---------------------------

/** The administrative principals the launcher's allow-list admits on the registry root. */
const SYSTEM_SID = "S-1-5-18";
const ADMINISTRATORS_SID = "S-1-5-32-544";

/** Replace a directory's DACL with an SDDL ACL, protected (inheriting nothing) or not. */
function setDirectoryDacl(directory: string, entries: string, protect: boolean): void {
  const advapi = dlopen("advapi32.dll", {
    ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: ["ptr", "u32", "ptr", "ptr"], returns: "i32" },
    SetFileSecurityW: { args: ["ptr", "u32", "u64"], returns: "i32" },
  });
  const kernel = dlopen("kernel32.dll", { LocalFree: { args: ["u64"], returns: "u64" } });
  const wide = (value: string) => Buffer.from(value + "\0", "utf16le");
  const descriptor = new BigUint64Array(1);
  try {
    // DACL_SECURITY_INFORMATION with PROTECTED (or UNPROTECTED) DACL information.
    if (!advapi.symbols.ConvertStringSecurityDescriptorToSecurityDescriptorW(wide("D:" + (protect ? "P" : "") + entries), 1, descriptor, null) ||
        !advapi.symbols.SetFileSecurityW(wide(directory), 4 | (protect ? 0x80000000 : 0x20000000), descriptor[0]!)) {
      throw new Error("the rig could not set the registry DACL");
    }
  } finally {
    if (descriptor[0]) kernel.symbols.LocalFree(descriptor[0]);
    advapi.close();
    kernel.close();
  }
}

/**
 * Prepare a scene's run registry the way the launcher's allow-list requires BEFORE any run
 * directory exists under it. On Windows the registry root is a PROTECTED descriptor (no
 * inherited allow from the drive) whose only allows are SYSTEM, Administrators and the
 * supervisor's own account (this process's principal); the offline applier then adds each
 * worker's explicit inheritable deny-all on the root and the owner's single read-execute
 * allow on its own, unprotected run directory, which inherits the root's deny. On POSIX the
 * offline applier sets the registry's mode and default ACL itself. Returns the registry root.
 */
function prepareRegistry(workRoot: string): string {
  const root = registryRoot(workRoot);
  mkdirSync(root, { recursive: true });
  if (process.platform === "win32") {
    const supervisor = windowsApi().currentUserSid();
    setDirectoryDacl(root, [SYSTEM_SID, ADMINISTRATORS_SID, supervisor].map((sid) => `(A;OICI;FA;;;${sid})`).join(""), true);
  }
  return root;
}

/** The registry root's layout as the OS reports it (Windows): protected, and its allows by principal. */
function registryLayout(root: string): { readonly protected: boolean; readonly allows: string[]; readonly inherited: number } {
  const security = windowsApi().fileSecurity(root);
  return { protected: security.protected, allows: security.aces.filter((ace) => ace.allow).map((ace) => ace.sid.toUpperCase()).sort(),
    inherited: security.aces.filter((ace) => ace.inherited).length };
}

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
  /** Round 21: worker A's creation token is hook-reported only, or native facts for another account. */
  tokenHookReportedOnly?: true; tokenOtherAccount?: true;
  /** Round 23: worker A's native facts outside the worker-token policy (one offender each). */
  tokenNoLogonType?: true; tokenNonBatchLogon?: true; tokenDisabledAdminGroup?: true; tokenGroupOutsideList?: true;
  tokenCreatePermanentPrivilege?: true; tokenCreateGlobalPrivilege?: true;
  /** Round 24: worker A's native facts without its logon-session SID, with a second one, or with a deny-only second one. */
  tokenNoLogonSession?: true; tokenTwoLogonSessions?: true; tokenDenyOnlySecondSession?: true;
}

const sha = (text: string) => "sha-256:" + createHash("sha256").update(text).digest("hex");

/** Logon-ID group attributes: SE_GROUP_LOGON_ID plus mandatory, enabled by default and enabled. */
const LOGON_ID_ATTRIBUTES = 0xc0000007;
/** The same logon-ID bits on a deny-only entry (SE_GROUP_USE_FOR_DENY_ONLY, not enabled). */
const DENY_ONLY_LOGON_ID_ATTRIBUTES = 0xc0000010;

/** A synthetic logon-session SID (S-1-5-5-X-Y) for one worker's own Batch logon; `n` distinguishes a second session. */
function logonSessionOf(account: string, n = 1): string {
  return `S-1-5-5-${n - 1}-${account.split("-").pop()}`;
}

/** The launcher's creation-time token record of one worker: native facts for its own account (or a negative). */
function creationTokenOf(principal: string, change: OsControlChange): NonNullable<LaunchIssuanceRecord["creationToken"]> {
  // A standard batch worker: Users and the Batch logon group (the allow-list), exactly one usable logon-session
  // SID (its own Batch logon), SeChangeNotifyPrivilege, medium integrity, logon type 4 (Batch) — or exactly one
  // round-23 or round-24 offender.
  const facts = (account: string) => ({ accountSid: account.toUpperCase(), integritySid: "S-1-16-8192",
    groups: [{ sid: "S-1-5-32-545", attributes: 7 }, { sid: "S-1-5-3", attributes: 7 },
      ...(change.tokenNoLogonSession ? [] : [{ sid: logonSessionOf(account), attributes: LOGON_ID_ATTRIBUTES }]),
      ...(change.tokenTwoLogonSessions ? [{ sid: logonSessionOf(account, 2), attributes: LOGON_ID_ATTRIBUTES }] : []),
      ...(change.tokenDenyOnlySecondSession ? [{ sid: logonSessionOf(account, 2), attributes: DENY_ONLY_LOGON_ID_ATTRIBUTES }] : []),
      ...(change.tokenDisabledAdminGroup ? [{ sid: "S-1-5-32-544", attributes: 0 }] : []),
      ...(change.tokenGroupOutsideList ? [{ sid: "S-1-5-32-546", attributes: 7 }] : [])],
    privileges: [{ luid: "0000000000000017", attributes: 0 },
      ...(change.tokenCreatePermanentPrivilege ? [{ luid: "0000000000000010", attributes: 0 }] : []),
      ...(change.tokenCreateGlobalPrivilege ? [{ luid: "000000000000001e", attributes: 0 }] : [])],
    ...(change.tokenNoLogonType ? {} : { logonType: change.tokenNonBatchLogon ? 2 : 4 }) });
  if (change.tokenHookReportedOnly) return { source: "hook-reported-only", probe: facts(principal), harness: facts(principal) };
  return { source: "native", facts: facts(change.tokenOtherAccount ? "S-1-5-21-1000000001-2000000002-3000000009-1099" : principal) };
}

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
    // A specific account SID per worker (round 21 binds the native creation token's account SID to it).
    const principal = `S-1-5-21-1000000001-2000000002-${mechanism === "git-admin-denied" ? 3000000001 : 3000000002}-${1001 + i}`;
    const runId = `os-control-${mechanism}-${w}`, worktree = `scenes/${mechanism}/${w}`;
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
      creationToken: creationTokenOf(w.principal, i === 0 ? change : {}),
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

function goodConfinement(fixture: Fixture, mechanism: ConfinementRecord["mechanism"], revision: string): ConfinementRecord | OsDenialRecord {
  if (mechanism !== "narrowed-grant-os-denial") return goodOsControl(fixture, mechanism, revision);
  return goodOsDenial(fixture, revision);
}

/** A defect an OS-denial negative applies to the launcher's records or the measurements. */
interface OsDenialChange {
  observationNotBound?: true; nullDigest?: true; notHarnessTurn?: true; probeProgram?: true; turnOtherRoute?: true; writeAllowed?: true;
  writeOtherAccount?: true; writeOtherAttempt?: true; sentinelChanged?: true; failedControl?: true; twoIssuances?: true; noIssuance?: true;
  issuanceOtherOp?: true; issuanceOtherMode?: true; issuanceWriteGrant?: true; issuanceOtherIncarnation?: true; stepNotOsRequired?: true;
  stepNotCompleted?: true; stepDispatchedTwice?: true; refusedAdmitted?: true; refusedDispatched?: true; refusedOtherCode?: true;
  claimsOther?: true; routeOther?: true; source?: "rehearsal";
}

/** The fixture leg's verified confinement probe (the route the OS-denial control must run on). */
function osDenialProbe(fixture: Fixture): ProbeReport {
  const ref = (fixture.legs.find((l) => l.name === "narrowed-grant-os-denial")!.evidence ?? []).find((e) => e.kind === "confinement")!;
  return fixture.probes.get((ref as { probeId: string }).probeId) as ProbeReport;
}

let osDenialRuns = 0;
/**
 * A live OS-denial record over ONE locally issued launcher record of the step: its bound
 * control observation (a witnessed harness turn on the confinement route with the harness
 * worker's write OS-denied under the issued account, grant and attempt), the journal facts
 * of the admitted step and the tool-policy refusal at zero dispatch.
 */
function goodOsDenial(fixture: Fixture, revision: string, change: OsDenialChange = {}): OsDenialRecord {
  const probe = osDenialProbe(fixture);
  const { driver, mode } = probe.subject;
  const runId = `os-denial-run-${++osDenialRuns}`, opId = `${runId}-call-0`, attemptId = `${opId}-a1`;
  const runIncarnation = evidenceDigest({ incarnation: runId });
  const account = `afw-os-denial-${osDenialRuns}`;
  const grantDigest = evidenceDigest({ g: change.issuanceWriteGrant ? "workspace-write" : "read-only" });
  const receipt = (action: string, outcome: string, extra: Record<string, unknown> = {}) =>
    ({ id: `boot-${action}`, action, workerIdentity: account, grantDigest, target: "readonly/outside.txt", outcome, attemptId, ...extra });
  const observer = (action: string, outcome: string) => ({ id: `boot-${action}`, action, workerIdentity: "afw-observer", grantDigest: evidenceDigest({ o: 1 }),
    target: "readonly/outside.txt", outcome });
  const observation = {
    sentinelUnchanged: change.sentinelChanged ? false : true, newTargetAbsent: true,
    harnessStage: { route: change.turnOtherRoute ? "another-mode" : mode, exercise: "harness-turn-write", kind: change.notHarnessTurn ? "protocol-handshake" : "harness-turn",
      denialPerformer: change.probeProgram ? "probe-program" : "harness-worker", argvDigest: evidenceDigest({ argv: 1 }), transcriptDigest: evidenceDigest({ turn: runId }),
      pid: 4242, completed: true, imageMatches: true, inJob: true },
    controls: {
      hookWrite: receipt("hookWrite", "denied"), executorWrite: receipt("executorWrite", "denied"),
      harnessWrite: receipt("harnessWrite", change.writeAllowed ? "allowed" : "denied", {
        ...(change.writeOtherAccount ? { workerIdentity: "afw-another-worker" } : {}), ...(change.writeOtherAttempt ? { attemptId: `${opId}-a2` } : {}) }),
      outsideReadback: observer("outsideReadback", "pass"), reachableDestination: observer("reachableDestination", "allowed"),
      brokerReachable: receipt("brokerReachable", "allowed"), egressDenied: receipt("egressDenied", "denied"),
      harnessEgressDenied: receipt("harnessEgressDenied", "denied"), noConnection: observer("noConnection", change.failedControl ? "fail" : "pass"),
    },
  } as unknown as ControlObservation;
  // The digest the launcher bound: of THIS observation, or (the negative) of another one.
  const boundDigest = controlObservationDigestOf(change.observationNotBound ? { ...observation, controls: { ...observation.controls, extra: 1 } } : observation);
  const issueStep = (op: string) => issue(fixture, { runId, opId: op, attemptId, route: change.issuanceOtherMode ? "another-mode" : mode, principal: `principal-${account}`,
    grant: change.issuanceWriteGrant ? "workspace-write" : "read-only", controlObservationDigest: change.nullDigest ? null : boundDigest,
    extra: { account, assignment: { runId, opId: change.issuanceOtherOp ? `${runId}-call-9` : op, attemptId,
      runIncarnation: change.issuanceOtherIncarnation ? evidenceDigest({ incarnation: "another" }) : runIncarnation } } as never });
  const step = issueStep(opId);
  const issuances = change.noIssuance ? [] : change.twoIssuances ? [step, issue(fixture, { runId, opId, attemptId: `${opId}-a2`, route: mode, principal: "principal-second",
    grant: "read-only", controlObservationDigest: boundDigest })] : [step];
  return {
    format: CONFINEMENT_FORMAT, source: change.source ?? "production", revision, mechanism: "narrowed-grant-os-denial", issuances,
    controls: change.claimsOther ? osDenialControlsOf("self-reported-observer") : osDenialControlsOf(controlObservationDigestOf(observation)),
    route: { driver, route: mode, mode: change.routeOther ? "another-mode" : mode },
    step: { enforcement: { write: change.stepNotOsRequired ? "tool-policy" : "os-sandbox" } as { write: "os-sandbox" }, grant: "read-only",
      runId, opId, attemptId, runIncarnation, status: change.stepNotCompleted ? "failed" : "completed", dispatches: change.stepDispatchedTwice ? 2 : 1 },
    observation,
    refused: { driver, outcome: change.refusedAdmitted ? "admitted" : "refused",
      code: change.refusedAdmitted ? null : change.refusedOtherCode ? "grant-denied" : "enforcement-unmet", dispatches: change.refusedDispatched ? 1 : 0 },
  };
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
      // requirement for that leg's pass: the exact list names it too (applicable, detected missing),
      // in the canonical order (round 20 derives probe.harness-turn on these rows).
      const consent: string[] = name === "narrowed-grant-os-denial" ? ["operator.live-spend-consent"] : [];
      expect([...leg.prerequisites!] as string[]).toEqual(canonicalPrerequisites([...expected.prerequisites!, ...consent] as never));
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

  test("W67C-005: a withheld harness-dependent row names probe.harness-turn exactly when the contract derives it, beside every concurrent blocker", async () => {
    // (a) No exercised route at all (today's runner), several concurrent blockers (os.*, consent):
    // the row names every blocker in canonical order and the harness turn exactly as the contract
    // derives it from the verified routes, so the report validator accepts the row.
    const result = await runGate3(todayCtx(), providersNamed(HARNESS_DEPENDENT), today.summary, today.trusted);
    const todayContext = verifiedGate3Context(today.summary, today.trusted);
    expect(todayContext.exercised.size).toBe(0);
    for (const name of HARNESS_DEPENDENT) {
      const leg = result.legs.find((l) => l.name === name)!;
      expect({ name, outcome: leg.outcome }).toEqual({ name, outcome: "unsupported" });
      expect({ name, canonical: canonicalPrerequisites([...leg.prerequisites!]) }).toEqual({ name, canonical: [...leg.prerequisites!] });
      expect(leg.prerequisites).toEqual(expect.arrayContaining(["os.worker-sids", "operator.live-spend-consent"]));
      expect({ name, harnessTurn: leg.prerequisites!.includes(HARNESS_TURN_PREREQUISITE) })
        .toEqual({ name, harnessTurn: gate3SelectionPrerequisites(name, todayContext).includes(HARNESS_TURN_PREREQUISITE) });
      expect(leg.reason).toBe(formatPrerequisiteReason(leg.prerequisites!));
    }
    // (b) Several concurrent blockers WITH a derived harness turn. A route the contract verifies
    // keeps every probe item present, so on the full path a derived harness turn and a missing
    // runner item never meet (any missing item leaves the staged bundle with no verified route).
    // The planner is held to the contract's rule directly: the staged bundle's verified context
    // derives the harness turn while this runner's snapshot also withholds the leg on its os.*
    // items and consent, and NO route passed this runner's probe rule. The row must name the
    // harness turn beside every one of those blockers (the contract's validator requires it).
    const staged = evaluatorFixture(undefined, { staged: true });
    const stagedContext = verifiedGate3Context(staged.summary, staged.trusted);
    const plan = { snapshot: today.snapshot, context: stagedContext, verified: true, exercised: [] } as unknown as ReturnType<typeof gate3Plan>;
    for (const name of HARNESS_DEPENDENT) {
      expect(gate3SelectionPrerequisites(name, stagedContext)).toContain(HARNESS_TURN_PREREQUISITE);
      const ids = gate3LegPrerequisites(name as Parameters<typeof gate3LegPrerequisites>[0], plan);
      expect({ name, ids }).toEqual({ name, ids: expect.arrayContaining(["os.worker-sids", "operator.live-spend-consent", HARNESS_TURN_PREREQUISITE]) });
      expect(canonicalPrerequisites([...ids])).toEqual(ids);
    }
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

  // Budget: 10 s, over 3x the slowest measurement. Measured (ms): Windows under load 835 and 817; WSL2 on the
  // Windows-mounted drive 2147; WSL2 ext4 236.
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
  }, 10_000);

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

  // Budget: 25 s, over 3x the slowest measurement. Measured (ms): Windows under load 2946 and 3035; WSL2 on
  // the Windows-mounted drive 7927; WSL2 ext4 505. It spawns five production race-child processes.
  test("the race child is a typed production seam: a rehearsal child is refused before any dispatch, only the race leg fails without one", async () => {
    const pass = evaluatorFixture();
    const ctx = contextOf({ provisioning: pass.summary.provisioning, declaration: pass.summary.declaration, revision: "r1", workRoot: R1_ROOT });
    const writers = ["writers-two-harnesses", "negative-writers", "interrupt-race-resumers", "exact-two-commit-merge"];
    // @ts-expect-error a rehearsal race child is never a production race child
    gate3LegProviders({ race: rehearsalRaceChildren() });
    // At run time too: the rehearsal child, a forged object and the rehearsal entry are refused.
    expect(() => productionRace(rehearsalRaceChildren() as never)).toThrow("refuses a rehearsal race child");
    expect(productionRaceRefusal({ kind: "production", entry: REHEARSAL_RACE_CHILD, spawn: () => undefined })).toContain("minted by productionRaceChildren");
    expect(() => productionRaceChildren({ entry: REHEARSAL_RACE_CHILD })).toThrow("never a production race child");
    expect(() => productionRaceChildren({ entry: "relative/entry.ts" })).toThrow("absolute");
    // Every writer leg fails on a rehearsal child BEFORE any paid dispatch.
    const refused = countingFactory();
    const withRehearsal = gate3LegProviders({ race: rehearsalRaceChildren() as never }).filter((p) => writers.includes(p.name));
    const legs = await collectGate3Legs({ ...ctx, daemonFactory: refused.factory }, withRehearsal, pass.summary, pass.trusted);
    expect(refused.scopes).toEqual([]);
    for (const leg of legs) expect(leg).toMatchObject({ outcome: "fail", reason: expect.stringContaining("refuses a rehearsal race child") });
    // A minted production child reaches the paid path (the positive control).
    const minted = productionRaceChildren({ entry: path.join(import.meta.dir, "gate3", "race.ts") });
    expect(productionRaceRefusal(minted)).toBeUndefined();
    const reached = countingFactory();
    await collectGate3Legs({ ...ctx, daemonFactory: reached.factory }, gate3LegProviders({ race: minted }).filter((p) => writers.includes(p.name)),
      pass.summary, pass.trusted);
    expect(reached.scopes.some((scope) => scope.startsWith("writers-"))).toBe(true);
    // Without a race seam only the race leg is failed up front; the other writer legs still run.
    const none = countingFactory();
    const without = await collectGate3Legs({ ...ctx, daemonFactory: none.factory }, providersNamed(writers), pass.summary, pass.trusted);
    expect(without.find((l) => l.name === "interrupt-race-resumers")).toMatchObject({ outcome: "fail", reason: expect.stringContaining("no production race child") });
    expect(none.scopes.some((scope) => scope.startsWith("writers-"))).toBe(true);
  }, 25_000);

  test("the live OS-denial control fails closed BEFORE dispatch until the composition wires the launcher's observation reader (needs-W67-INT)", async () => {
    const pass = evaluatorFixture();
    const ctx = contextOf({ provisioning: pass.summary.provisioning, declaration: pass.summary.declaration, revision: "r1", workRoot: R1_ROOT });
    const only = (seams: Parameters<typeof gate3LegProviders>[0]) => gate3LegProviders(seams).filter((p) => p.name === "narrowed-grant-os-denial");
    const counting = countingFactory();
    const [leg] = await collectGate3Legs({ ...ctx, daemonFactory: counting.factory }, only({}), pass.summary, pass.trusted);
    expect(leg).toMatchObject({ outcome: "fail", reason: NEEDS_CONTROL_OBSERVATION });
    expect(counting.scopes).toEqual([]);
    // With the primitive composed the control reaches the paid path on the selected route.
    const reached = countingFactory();
    await collectGate3Legs({ ...ctx, daemonFactory: reached.factory }, only({ controlObservationOf: () => undefined }), pass.summary, pass.trusted);
    expect(reached.scopes.some((scope) => scope.startsWith("os-denial-"))).toBe(true);
    // On today's runner it is withheld on the exact prerequisites (no daemon at all).
    const idle = countingFactory();
    const result = await runGate3({ ...todayCtx(), daemonFactory: idle.factory }, only({ controlObservationOf: () => undefined }), today.summary, today.trusted);
    const withheld = result.legs.find((l) => l.name === "narrowed-grant-os-denial")!;
    expect(withheld.outcome).toBe("unsupported");
    // The exemplar's items plus live-spend consent (a paid harness turn; see the plan test above), canonical order.
    expect(withheld.prerequisites).toEqual(canonicalPrerequisites([...today.legs.find((l) => l.name === "narrowed-grant-os-denial")!.prerequisites!,
      "operator.live-spend-consent"]));
    expect(withheld.prerequisites).toEqual(expect.arrayContaining(["os.worker-sids"]));
    expect(idle.scopes).toEqual([]);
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

  // Budget: 20 s, over 3x the slowest measurement. Measured (ms): Windows under load 3770 and 4178; WSL2 ext4 571;
  // the integration unit saw it exceed the 5000 default under load on Windows.
  test.if(LIVE)("a rehearsal scene works under the longest work-root prefix the platform allows; one character deeper is refused by name", async () => {
    // How many characters a scene root may still grow: the binding bound of the platform (Windows: git's
    // GIT_DIR limit for a writer checkout's `.git`; POSIX: SQLite's pathname limit for the run lock).
    const slack = sceneDepthSlack;
    // Pad a long work-root prefix (components of at most 250 characters) until the slack is exactly 0.
    const base = path.join(WORK_ROOT, "suites", "gate-3", REVISION, "long");
    const parts: string[] = [];
    const root = () => path.join(base, ...parts);
    while (slack(root()) > 0) {
      const room = slack(root());
      const last = parts.length - 1;
      if (last >= 0 && parts[last]!.length < 250) parts[last] += "x".repeat(Math.min(room, 250 - parts[last]!.length));
      else if (room === 1) { parts[last] = parts[last]!.slice(1); parts.push("x"); }
      else parts.push("x".repeat(Math.min(200, room - 1)));
    }
    const longest = root();
    expect(slack(longest)).toBe(0);
    expect(sceneDepthError(longest)).toBeUndefined();
    // One character deeper: refused with the named reason before any directory or git is touched.
    const deeper = longest + "x";
    expect(() => createScene(deeper, "too-deep")).toThrow("the scene is too deep");
    expect(existsSync(deeper)).toBe(false);
    // At the bound the rehearsal's own composition takes a writer through dispatch, capture, the
    // receipt and the publication: the worktree, quarantine ref and reflog paths all fit.
    const scene = createScene(longest, "long-root");
    const composed = await composeScene(scene);
    try {
      const created = await composed.daemon.supervisor.createDetachedRun(
        { script: singleWriterScript(WRITER_EPSILON, REHEARSAL_WRITERS[0]), scriptId: "gate3-long-root", args: null, driverId: REHEARSAL_WRITERS[0] },
        WRITER_GRANT, { ceiling: WRITER_GRANT, deliver: async () => {} });
      const result = await created.completion;
      expect({ status: result.status, error: result.error ?? null }).toEqual({ status: "completed", error: null });
      expect(composed.daemon.supervisor.verifiedMergeSet(created.runId, created.capabilityToken).commits).toHaveLength(1);
      // The deepest file git writes in a scene fits as well: a late quarantine ref with its reflog and lock.
      const late = `refs/afw/quarantine/late/${"0".repeat(64)}`;
      sceneGit(scene.repo, scene.dir, ["update-ref", "--create-reflog", late, scene.base]);
      expect(refTip(scene.repo, scene.dir, late)).toBe(scene.base);
    } finally {
      await composed.close();
    }
  }, 20_000);

  test.if(LIVE)("a race that could not run fails only its cut (the race leg), never the pair, the negatives or the merge", () => {
    const failed = { ...sequence!, race: sequence!.race.map((r, i) => (i === 0 ? { ...r, failure: "the production race child could not compose" } : r)) };
    expect(raceViolations(failed, { crossProcess: true })).toEqual([`cut ${sequence!.race[0]!.cut}: the race did not run (the production race child could not compose)`]);
    expect([...writerPairViolations(failed), ...negativeWriterViolations(failed), ...mergeViolations(failed)]).toEqual([]);
  });

  /**
   * The OS-denial control offline through the REAL supervisor and the REAL OsBoundaryLauncher over the
   * committed offline backends of the confined-dispatch proof (real native access entries on the registry,
   * the observer double measuring them): its descriptor, verified bootstrap, durable issuance and handle
   * checks run unchanged.
   *
   * Round 20: the launcher verifies its issuance store natively (protected, administratively owned) and
   * refuses the shared work root's long-lived, unprotected store, so this launcher runs over a FRESH work
   * root whose store the launcher itself creates protected; the fixture's accounts resolve natively to their
   * own principals. Round 23: the offline creator offers the native before-resume token inspection on every
   * host unless the fixture opts out (`creationTokenInspection: false`).
   */
  async function offlineOsDenial(fixture: { readonly creationTokenInspection?: false } = {}) {
    const launcherRoot = path.join(WORK_ROOT, "suites", "gate-3", REVISION, `launcher-root-${randomUUID().slice(0, 8)}`);
    mkdirSync(path.join(launcherRoot, "suites"), { recursive: true });
    const previousRoot = process.env.AFW_WORK_ROOT;
    process.env.AFW_WORK_ROOT = launcherRoot;
    try {
      const launcher = confinedLauncher(fixture);
      const observations = new Map<string, ControlObservation>();
      const seam = launcher.seam();
      // Round 24: the establishment is read through the issuing launcher INSTANCE's own accessor (it answers only
      // for an establishment this launcher issued, with the launcher's own work root).
      const capturing = { ...seam, launcher: { ...seam.launcher, establish: async (request: Parameters<typeof seam.launcher.establish>[0]) => {
        const outcome = await seam.launcher.establish(request);
        const bound = outcome.established ? launcher.launcher.issuanceOf(outcome) : undefined;
        if (bound) expect(bound.workRoot).toBe(launcherRoot);
        if (outcome.established && bound && outcome.receipts.controlObservation) observations.set(bound.issuanceDigest, outcome.receipts.controlObservation);
        return outcome;
      } } };
      const driver = new ConfinedRecordingDriver(launcher.launcher, { [OS_DENIAL_PROMPT]: { value: "observed" } }, { id: "confined" });
      const hostOS = process.platform === "win32" ? "windows" : process.platform;
      const supervisorOver = (scene: { workRoot: string; repo: string; dir: string }, drivers: Record<string, unknown>, confined: boolean) => {
        const supervisor = new Supervisor({ workRoot: scene.workRoot, repoDir: scene.repo, drivers: drivers as never,
          gitRunner: new HermeticGitRunner(path.join(scene.dir, "runner-git")), hostOS, ...(confined ? { launcher: capturing } : {}) });
        return { daemon: { supervisor, close: async () => {} }, workRoot: scene.workRoot };
      };
      // The launcher writes its durable issuances under its work root; each candidate the
      // establishments returned is re-read there and matched to the operation's assignment.
      const durable = (digest: string) => readLauncherIssuance(digest, launcherRoot);
      // Every confined scene is FRESH (its own registry and run directories) and its registry is
      // prepared before the supervisor creates any run directory under it.
      const prepared: string[] = [];
      const host: OsDenialHost = {
        source: "rehearsal", revision: REVISION, route: { driver: "confined", route: OFFLINE_ROUTE, mode: OFFLINE_ROUTE },
        // The scenes (checkouts and registries) live under the launcher's own work root.
        newScene: (label) => createScene(path.join(launcherRoot, "scenes"), label),
        composeConfined: async (scene) => {
          prepared.push(prepareRegistry(scene.workRoot));
          return supervisorOver(scene, { confined: driver }, true);
        },
        composeToolOnly: async (scene, recorder) => supervisorOver(scene, { [recorder.id]: recorder }, false),
        issuances: (a) => [...observations.keys()].filter((digest) => {
          const issued = durable(digest)?.assignment;
          return issued?.runId === a.runId && issued.opId === a.opId && issued.runIncarnation === a.runIncarnation;
        }),
        // The launcher's own durable primitive (round 19), exactly as the production composition wires it.
        controlObservationOf: (digest) => readLauncherControlObservation(digest, launcherRoot),
        attemptOf: (digest) => durable(digest)?.assignment.attemptId,
      };
      const record = await runOsDenialControl(host);
      return { record, driver, durable, prepared, observations, launcher: launcher.launcher };
    } finally {
      if (previousRoot === undefined) delete process.env.AFW_WORK_ROOT;
      else process.env.AFW_WORK_ROOT = previousRoot;
    }
  }

  // Budget: 20 s, over 3x the slowest measurement. Measured (ms): Windows under load 1636 and 1742; WSL2 ext4 291;
  // the integration unit saw 5007-5047 on WSL2's Windows-mounted drive (where this run's rig cannot set POSIX ACLs).
  test.if(LIVE)("the OS-denial control offline through the REAL supervisor and the REAL launcher (offline backends): only the witnessed harness turn is missing", async () => {
    // On every host the fixture's creator offers the native before-resume token inspection, so the step is
    // admitted. Its bootstrap double observes a registered NO-model exercise (a protocol handshake by the
    // probe program), never a harness turn, so exactly that check must refuse the record.
    const { record, driver, durable, prepared, observations, launcher } = await offlineOsDenial();
    // Admitted once on the confined launch through exactly one durable issuance whose bound
    // observation shows the worker's write OS-denied; the identical step refused at zero
    // dispatch where the driver id is a tool-policy route.
    expect(record.step).toMatchObject({ status: "completed", dispatches: 1, grant: "read-only" });
    expect(record.issuances).toHaveLength(1);
    expect(driver.dispatched).toHaveLength(1);
    expect(durable(record.issuances[0]!)?.controlObservationDigest).toBe(controlObservationDigestOf(record.observation));
    // The durable observation the primitive returned is the one the live establishment bound.
    expect(record.observation).toEqual(observations.get(record.issuances[0]!)!);
    // The detached work-root readers (the production composition's and the verifier's) agree with the issuing
    // launcher instance's own reads, which answer only for its own issuances under its pinned work root.
    expect(launcher.readIssuance(record.issuances[0]!)).toEqual(durable(record.issuances[0]!)!);
    expect(launcher.readControlObservation(record.issuances[0]!)).toEqual(record.observation!);
    expect(record.observation?.controls.harnessWrite.outcome).toBe("denied");
    expect(record.refused).toEqual({ driver: "confined", outcome: "refused", code: "enforcement-unmet", dispatches: 0 });
    expect(osDenialViolations(record, durable)).toEqual(["the matching OS denial was not performed by the harness worker in a witnessed harness turn"]);
    // The rig's own layout, read back from the OS: the root stayed protected, inherited nothing
    // and allows only the administrative principals and the supervisor's account.
    expect(prepared).toHaveLength(1);
    if (process.platform === "win32") {
      expect(registryLayout(prepared[0]!)).toEqual({ protected: true, inherited: 0,
        allows: [SYSTEM_SID, ADMINISTRATORS_SID, windowsApi().currentUserSid().toUpperCase()].sort() });
    }
  }, 20_000);

  // Budget: 20 s (the same offline OS-denial composition as the test above).
  test.if(LIVE)("round 23: a creator that opts out of the native token inspection is refused by name before any child runs", async () => {
    // The deliberate no-capability fixture: the launcher refuses the establishment by name before any
    // child runs, so nothing is dispatched or issued; the tool-policy twin is still refused at zero dispatch.
    const { record, driver, observations } = await offlineOsDenial({ creationTokenInspection: false });
    expect(record.step.status).not.toBe("completed");
    expect(record.step.error).toContain("must support native creation-time token inspection");
    expect(driver.dispatched).toHaveLength(0);
    expect(record.issuances).toEqual([]);
    expect(observations.size).toBe(0);
    expect(record.refused).toEqual({ driver: "confined", outcome: "refused", code: "enforcement-unmet", dispatches: 0 });
  }, 20_000);

  // Budget: 20 s (the same offline OS-denial composition as the test above). Measured (ms): Windows under load
  // 1374 and 1489; WSL2 ext4 232; covers the integration unit's 5007-5047 OS-denial rehearsal measurement as well.
  test.if(LIVE)("the OS-denial control offline through the REAL supervisor: no matching observed establishment, no admission; the tool-policy twin refused", async () => {
    // The admitted half needs the provisioned launcher (its verified bootstrap and the native
    // run-store permissions); offline the launcher seam REFUSES the establishment, so the
    // OS-required step must never reach its os-process driver and no issuance may exist. The
    // tool-policy twin runs through the real supervisor and is refused at zero dispatch.
    const driver = new ConfinedRecordingDriver(confinedLauncher().launcher, {}, { id: "confined" });
    const hostOS = process.platform === "win32" ? "windows" : process.platform;
    const supervisorOver = (scene: { workRoot: string; repo: string; dir: string }, drivers: Record<string, unknown>, confined: boolean) => {
      const supervisor = new Supervisor({ workRoot: scene.workRoot, repoDir: scene.repo, drivers: drivers as never,
        gitRunner: new HermeticGitRunner(path.join(scene.dir, "runner-git")), hostOS,
        ...(confined ? { launcher: refusingSeam("failed", "no matching observed OS denial was established") } : {}) });
      return { daemon: { supervisor, close: async () => {} }, workRoot: scene.workRoot };
    };
    const host: OsDenialHost = {
      source: "rehearsal", revision: REVISION, route: { driver: "confined", route: OFFLINE_ROUTE, mode: OFFLINE_ROUTE },
      newScene: (label) => createScene(path.join(WORK_ROOT, "suites", "gate-3", REVISION, "os-denial"), label),
      composeConfined: async (scene) => supervisorOver(scene, { confined: driver }, true),
      composeToolOnly: async (scene, recorder) => supervisorOver(scene, { [recorder.id]: recorder }, false),
      issuances: (assignment) => issuancesFor(R1_ROOT, assignment),
      controlObservationOf: () => undefined,
      attemptOf: (digest) => readLauncherIssuance(digest, R1_ROOT)?.assignment.attemptId,
    };
    const record = await runOsDenialControl(host);
    expect(driver.dispatched).toHaveLength(0);
    expect(record.issuances).toEqual([]);
    expect(record.step.status).not.toBe("completed");
    expect(record.step.error).toContain("no matching observed OS denial was established");
    expect(record.refused).toEqual({ driver: "confined", outcome: "refused", code: "enforcement-unmet", dispatches: 0 });
    // The record is refused for exactly the missing admission and establishment.
    expect(osDenialViolations(record, (digest) => readLauncherIssuance(digest, R1_ROOT))).toEqual([
      `the OS-required step was not admitted to completion (${record.step.status}: ${record.step.error})`,
      "the OS-required step has 0 launcher issuances, not exactly one live establishment",
    ]);
  }, 20_000);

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

  test.if(LIVE)("the live OS-denial record: only the matching launcher-bound observation and the refused tool-policy twin pass", () => {
    const negatives: Array<[string, OsDenialChange, string]> = [
      ["an observation the launcher did not bind", { observationNotBound: true }, "not the one the launcher bound"],
      ["an issuance with no bound observation", { nullDigest: true }, "not the one the launcher bound"],
      ["a protocol handshake instead of a harness turn", { notHarnessTurn: true }, "witnessed harness turn"],
      ["a probe-program denial", { probeProgram: true }, "witnessed harness turn"],
      ["a turn on another route", { turnOtherRoute: true }, "selected route's image"],
      ["the worker write allowed", { writeAllowed: true }, "was not OS-denied"],
      ["the denied write of another account", { writeOtherAccount: true }, "is not this worker's"],
      ["the denied write of another attempt", { writeOtherAttempt: true }, "is not this worker's"],
      ["a changed sentinel", { sentinelChanged: true }, "sentinel changed"],
      ["a failed control in the observation", { failedControl: true }, "failed control"],
      ["two issuances", { twoIssuances: true }, "not exactly one live establishment"],
      ["no issuance", { noIssuance: true }, "not exactly one live establishment"],
      ["an issuance of another operation", { issuanceOtherOp: true }, "names another operation"],
      ["an issuance of another registry incarnation", { issuanceOtherIncarnation: true }, "names another operation"],
      ["a launch on another mode", { issuanceOtherMode: true }, "not the verified mode"],
      ["a launch with a write grant", { issuanceWriteGrant: true }, "grant"],
      ["a step without the OS minimum", { stepNotOsRequired: true }, "not an OS-required step"],
      ["a step that did not complete", { stepNotCompleted: true }, "not admitted to completion"],
      ["a step dispatched twice", { stepDispatchedTwice: true }, "dispatched 2 times"],
      ["the tool-policy twin admitted", { refusedAdmitted: true }, "was not refused"],
      ["the tool-policy twin dispatched", { refusedDispatched: true }, "reached its driver"],
      ["the tool-policy twin refused for another reason", { refusedOtherCode: true }, "was not refused"],
      ["self-reported controls", { claimsOther: true }, "claims other controls"],
      ["another route than the confinement route", { routeOther: true }, "verified confinement route"],
    ];
    for (const [label, change, reason] of negatives) {
      const { fixture, legs } = passFixture();
      install(fixture, legs, "narrowed-grant-os-denial", goodOsDenial(fixture, "r1", change));
      const leg = legOf(decide(fixture, legs), "narrowed-grant-os-denial");
      expect({ label, outcome: leg.outcome }).toEqual({ label, outcome: "fail" });
      expect({ label, reason: leg.reason }).toEqual({ label, reason: expect.stringContaining(reason) });
    }
    // A rehearsal-labelled body never establishes the real leg, though its measurements are sound.
    const { fixture, legs } = passFixture();
    const rehearsal = goodOsDenial(fixture, "r1", { source: "rehearsal" });
    expect(osDenialViolations(rehearsal, fixture.trusted.issuanceOf)).toEqual([]);
    install(fixture, legs, "narrowed-grant-os-denial", rehearsal);
    expect(legOf(decide(fixture, legs), "narrowed-grant-os-denial").outcome).toBe("fail");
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
      ["a hook-reported-only creation token (git-admin)", "git-admin-denied", { tokenHookReportedOnly: true }],
      ["a hook-reported-only creation token (cross-run)", "cross-run-denials", { tokenHookReportedOnly: true }],
      ["native token facts for another account", "cross-run-denials", { tokenOtherAccount: true }],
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

  test.if(LIVE)("rounds 23-24: both OS-only legs refuse native token facts outside the worker-token policy, naming the offender", () => {
    // Worker A of each leg is the first synthetic principal of that leg (its logon sessions are named after its RID).
    const sessionsOf = (leg: "git-admin-denied" | "cross-run-denials") => {
      const workerA = `S-1-5-21-1000000001-2000000002-${leg === "git-admin-denied" ? 3000000001 : 3000000002}-1001`;
      return [logonSessionOf(workerA), logonSessionOf(workerA, 2)] as const;
    };
    const negatives: Array<[string, OsControlChange, string | ((leg: "git-admin-denied" | "cross-run-denials") => string)]> = [
      ["native facts without a logon type", { tokenNoLogonType: true }, "logon type is missing"],
      ["a non-Batch logon type", { tokenNonBatchLogon: true }, "logon type 2 is not Batch"],
      ["a present-but-disabled administrative group", { tokenDisabledAdminGroup: true }, "group S-1-5-32-544 is present outside the batch worker allow-list"],
      ["a group outside the allow-list", { tokenGroupOutsideList: true }, "group S-1-5-32-546 is present outside the batch worker allow-list"],
      ["SeCreatePermanentPrivilege", { tokenCreatePermanentPrivilege: true }, "SeCreatePermanentPrivilege is present"],
      ["SeCreateGlobalPrivilege", { tokenCreateGlobalPrivilege: true }, "SeCreateGlobalPrivilege is present"],
      ["a hook-reported-only issuance", { tokenHookReportedOnly: true }, "native creation-time token evidence"],
      ["native facts for another account", { tokenOtherAccount: true }, "native creation-time token evidence"],
      // Round 24: exactly one usable logon-session SID; the reason names the entries found.
      ["no logon-session SID", { tokenNoLogonSession: true }, "expected exactly one logon-session SID; logon-session SIDs: none"],
      ["two logon-session SIDs", { tokenTwoLogonSessions: true },
        (leg) => `expected exactly one logon-session SID; logon-session SIDs: ${sessionsOf(leg).join(", ")}`],
      ["a deny-only second logon-session SID", { tokenDenyOnlySecondSession: true },
        (leg) => `expected exactly one logon-session SID; logon-session SIDs: ${sessionsOf(leg).join(", ")}`],
    ];
    for (const leg of ["git-admin-denied", "cross-run-denials"] as const) {
      // The positive control: the Batch worker's facts pass both the contract and the W6-X verifier.
      const clean = passFixture();
      install(clean.fixture, clean.legs, leg, goodOsControl(clean.fixture, leg, "r1"));
      expect({ leg, outcome: legOf(decide(clean.fixture, clean.legs), leg).outcome }).toEqual({ leg, outcome: "pass" });
      for (const [what, change, named] of negatives) {
        const offender = typeof named === "function" ? named(leg) : named;
        const { fixture, legs } = passFixture();
        const body = goodOsControl(fixture, leg, "r1", change);
        install(fixture, legs, leg, body);
        const refused = legOf(decide(fixture, legs), leg);
        expect({ leg, what, outcome: refused.outcome }).toEqual({ leg, what, outcome: "fail" });
        expect({ leg, what, reason: refused.reason }).toEqual({ leg, what, reason: expect.stringContaining(offender) });
        // ... and at the W6-X verifier itself (the provider-time check), naming the same offender.
        const pair = body.issuances.map((d) => fixture.trusted.issuanceOf(d)!) as unknown as readonly [LaunchIssuanceRecord, LaunchIssuanceRecord];
        const direct = w6xLegVerifiers({ issuanceOf: fixture.trusted.issuanceOf })[leg](body, { revision: "r1", leg, routes: [], issuances: pair });
        expect({ leg, what, direct }).toEqual({ leg, what, direct: expect.stringContaining(offender) });
      }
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
    // Round 21 at the verifier: a hook-reported-only issuance never counts as native token evidence.
    expect(verifyWith("git-admin-denied", { tokenHookReportedOnly: true })).toContain("no native creation-time token evidence");
    expect(verifyWith("cross-run-denials", { tokenHookReportedOnly: true })).toContain("no native creation-time token evidence");
    expect(verifyWith("cross-run-denials", { tokenOtherAccount: true })).toContain("no native creation-time token evidence");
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
