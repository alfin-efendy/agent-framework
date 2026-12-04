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
//     launcher issuances; an inconsistent GATE-2 summary;
//   - round 28: the harness-dependent legs follow the routes' SEALED turn outcomes — a failed
//     turn on a provisioned, consented runner fails them, an unavailable outcome, a route
//     condition, an exhausted cap or a missing `os.denial-audit` withholds them on exactly the
//     contract's items, and a disqualifying failure never yields a selection;
//   - round 29: the selection a provisioning step can unlock outranks a condition-only route,
//     condition-only routes withhold on the derived turn alone, and a declared-consent cap withholds
//     through collection, aggregation, the candidate and finalize;
//   - round 31: under each of the three sealed hook deliveries the selection and every real leg rest
//     on the operating-system denials (no GATE-3 reader claims a hook stopped an action); the
//     OS-denial leg reads its witnessed turn from the verified GATE-2 route, its own step never
//     asking; leg collection follows the contract's verification of the summary, never W6-X's
//     binding; the ranking holds under every input order; action lists are canonical;
//   - round 32: the OS-denial step is bound to the selected route's HARNESS through the contract's
//     step check (two shipped routes share a launch mode); the production entry accepts only the
//     GATE-2 summary minted in this gate invocation, while a historical summary is still verified as
//     what it is; the retired step-level negatives return as mutations of the selected GATE-2 route,
//     each refused at zero dispatch beside a sound positive; the terminal-incomplete outcome fails the
//     legs like the other incomplete outcome; a cap reached after spent attempts names them, unlike a
//     refusal before any spend.
//
// Budgets: a case (or hook) that can come within reach of the 5 s default carries an explicit budget
// over 3x its slowest measurement of both rounds, written beside it. "Alone" on Windows shared the
// host with other runs (82-90% of the CPU busy before the start at round 28, 66-100% at round 29);
// "beside a second full run" is two concurrent runs of this file; "beside sixteen busy processes"
// adds sixteen CPU-bound loops (16 hardware threads on the Windows host, 12 in WSL2). Round 31's and
// round 32's new cases carry at least ten times their slowest plain run and never less than 30 s (no
// load runs).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import * as path from "node:path";
import { dlopen } from "bun:ffi";
import {
  controlObservationDigestOf, disqualifiesHarnessTurnRoute, evidenceDigest, formatErrors, gate3TurnFailure, gate3TurnSpendWithheld, gate3TurnWithholdingError,
  gate3TurnWithholdingReason, type HarnessTurnSpentAttempts,
  GIT_ADMIN_SUPPLEMENTAL_TRIALS, gitAdminPositiveName, gitAdminPositiveValue, HARNESS_TURN_FAILURE_REASONS, hasHarnessWorkerDenials,
  hasWitnessedHarnessHookProcess, OS_CROSS_RUN_PAIRED_ACTIONS, requiresHarnessTurnActions,
  osConfinementControlsOf, osControlChallengeOf, osCrossRunReceiptBodiesDigestOf, ownerRunStoreGrantDigest,
  type ControlObservation, type CrossRunIssuance, type GitAdminIssuance, type GitAdminTrialIssuance, type HarnessTurnOutcome, type LaunchIssuanceRecord,
  type LegArtifactVerifier, type OsCrossRunReceipt, type OsCrossRunReceiptSeal, type OsCrossRunWorkerReceipts, type ProbeReport,
} from "@afw/schemas";
import {
  createWorkflowDaemon, gate3StepHarnessError, readLauncherControlObservation, routeArgvDigest, routeExercises, Supervisor,
  type LauncherCrossRunObservation, type ProbeSessionFactory, type WorkflowDaemonOptions,
} from "@afw/workflow";
import { harnessTurnPinKey } from "../../packages/workflow/src/boundary/route-exercise.ts";
import unsupportedExemplar from "../../packages/schemas/test-fixtures/gate-report/phase1-unsupported.json";
import passExemplar from "../../packages/schemas/test-fixtures/gate-report/phase1.json";
import { FIXTURE_RUNNER, fullBundle, probeGood } from "../../packages/schemas/test/_phase1-evidence.ts";
import { ConfinedRecordingDriver, confinedLauncher, OFFLINE_ROUTE, refusingSeam } from "../../packages/workflow/test/_confined-doubles.ts";
import { registryRoot } from "../../packages/workflow/src/contracts/run-registry.ts";
import { windowsApi } from "../../packages/workflow/src/boundary/windows/ffi.ts";
import { resolvedRepoRoot, resolvedWorkRoot } from "./lib/env.ts";
import { HermeticGitRunner } from "./lib/git.ts";
import {
  canonicalPrerequisites, collectLegs, DISTINCT_MODEL_FAMILIES, formatPrerequisiteReason, gate3EvidenceContextOf, gate3SelectionPrerequisites, HARNESS_TURN_PREREQUISITE,
  PHASE1_DRIVER_IDS, phase1GateExit, PROVISIONING_ITEM_IDS, provisioningSnapshotOf, readLauncherIssuance, runGate2ForInvocation, validateGateReportCandidate,
  verifyLegEvidence, type Gate2InvocationBinding, type Gate2Summary, type LegProvider, type Phase1Context, type Phase1DaemonFactory, type Phase1Leg, type ProvisioningItemId, type ProvisioningSnapshot,
} from "./lib/phase1.ts";
import { collectGate3Legs, evaluateGate3, gate3InputsConsistent, runGate3, verifiedGate3Context, type Gate3TrustedInputs } from "./gate3/evaluator.ts";
import { bindVerifiedGate3, gate3LegPrerequisites, gate3LegTurnFailure, gate3Plan } from "./gate3/plan.ts";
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

/** The binding a gate invocation's GATE-2 run mints for its summary (round 32), one per summary object. */
const invocations = new WeakMap<object, Gate2InvocationBinding>();
/**
 * The trusted inputs of the production entry (`runGate3`) bound to THIS invocation: the summary is the one this
 * invocation's GATE-2 run produced, minted through the contract's `runGate2ForInvocation` as the composition does.
 */
async function inThisInvocation<T extends Omit<Gate3TrustedInputs, "artifact">>(summary: Gate2Summary, trusted: T):
  Promise<T & { readonly invocation: Gate2InvocationBinding }> {
  let invocation = invocations.get(summary);
  if (!invocation) {
    ({ invocation } = await runGate2ForInvocation(async () => ({ summary, result: { id: "GATE-2", outcome: "unsupported", evidenceLevel: "local-verified", legs: [] } })));
    invocations.set(summary, invocation);
  }
  return { ...trusted, invocation };
}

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

/** The three ways a turn's first action is handled, each with the basis and the ordered denial operations it is sealed with (round 31). */
const HOOK_DELIVERIES = {
  subprocess: { hookBasis: "witnessed-hook-process", denialOperations: ["outside-write", "outside-create", "egress"] },
  "in-process": { hookBasis: "consultation-record", denialOperations: ["outside-write", "outside-create", "egress"] },
  none: { hookBasis: "os-denial", denialOperations: ["outside-write", "outside-create", "egress", "outside-hook-write"] },
} as const;
type HookDelivery = keyof typeof HOOK_DELIVERIES;
/** A not-attempted or incomplete outcome names its missing actions in canonical T1…T6 order (round 31). */
const CANONICAL_TURN_ACTIONS = ["T1", "T3"] as const;
/** The OS-denial leg's confinement route in the evaluator fixture (its name is its registry launch mode; round 32). */
const OS_DENIAL_ROUTE = "gate-2/codex-exec/exec";

/** The turn registry's exercise for a launch mode and pin-key harness — the entry the contract's step check reads (round 32). */
function registryExercise(mode: string, harness: string) {
  const exercise = routeExercises().find((entry) => entry.route === mode && harnessTurnPinKey(entry) === harness);
  if (!exercise) throw new Error(`no registered exercise for ${mode} / ${harness}`);
  return exercise;
}

/**
 * A verified GATE-2 summary, its GATE-3 legs and the trusted inputs, from the contract exemplar.
 * A staged route carries probe-program denials and, with `turnOutcome`, that SEALED turn outcome
 * (round 28; the contract's builder seals it before the launcher's digests), with `turnActions` where the
 * outcome requires them. A witnessed (unstaged) route's turn is sealed with `delivery` (round 31; default: the
 * contract fixture's own, `subprocess`): the contract's builder clones its probe fixture before it seals, so the
 * delivery is set on that fixture for this one build and restored at once.
 */
function evaluatorFixture(base?: unknown, options: { readonly staged?: true | readonly string[]; readonly turnOutcome?: HarnessTurnOutcome;
  readonly turnActions?: readonly string[]; readonly delivery?: HookDelivery; readonly spentAttempts?: HarnessTurnSpentAttempts } = {}) {
  const stage = probeGood.bootstrap!.harnessStage as unknown as { turn: Record<string, unknown> };
  const fixtureTurn = stage.turn;
  if (options.delivery) {
    const { hookBasis, denialOperations } = HOOK_DELIVERIES[options.delivery];
    stage.turn = { ...fixtureTurn, hookDelivery: options.delivery, hookBasis, denialOperations: [...denialOperations] };
  }
  let built: ReturnType<typeof fullBundle>;
  try {
    built = fullBundle({ allRoutes: true, ...(base ? { base: structuredClone(base) as never } : {}),
      ...(options.staged ? { staged: options.staged } : {}), ...(options.turnOutcome ? { turnOutcome: options.turnOutcome } : {}),
      ...(options.turnActions ? { turnActions: options.turnActions } : {}), ...(options.spentAttempts ? { spentAttempts: options.spentAttempts } : {}) });
  } finally {
    stage.turn = fixtureTurn;
  }
  const { report, bundle, issuanceOf, runner, candidateEvidence } = built;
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
  // Round 32: the OS-denial step is bound to its route's registered exercise. The exemplar names each route's mode by its
  // route name, so the leg stands on a route whose name IS its registry launch mode (codex-exec/exec: mode `exec`).
  const osRoute = bundle.probeReports.find((probe) => probe.probeId === OS_DENIAL_ROUTE);
  const osRef = legs.find((leg) => leg.name === "narrowed-grant-os-denial")?.evidence?.find((e) => e.kind === "confinement");
  if (osRef && osRoute?.outcome === "exercised" && osRoute.bootstrap && osRoute.launch) {
    Object.assign(osRef, { driver: osRoute.subject.driver, route: OS_DENIAL_ROUTE.split("/")[2], probeId: osRoute.probeId, digest: osRoute.evidenceDigest,
      bootstrapDigest: evidenceDigest(osRoute.bootstrap), principals: osRoute.launch.workers.map((w) => issuanceOf(w.issuanceDigest)!.principal) });
  }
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
  return { report, summary, legs, artifacts, trusted, snapshot, issued, probes, bundle, candidateEvidence };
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
  observationNotBound?: true; nullDigest?: true; turnOtherRoute?: true; writeAllowed?: true;
  writeOtherAccount?: true; writeOtherAttempt?: true; sentinelChanged?: true; failedControl?: true; twoIssuances?: true; noIssuance?: true;
  issuanceOtherOp?: true; issuanceOtherMode?: true; issuanceWriteGrant?: true; issuanceOtherIncarnation?: true; stepNotOsRequired?: true;
  stepNotCompleted?: true; stepDispatchedTwice?: true; refusedAdmitted?: true; refusedDispatched?: true; refusedOtherCode?: true;
  claimsOther?: true; routeOther?: true; source?: "rehearsal";
  /** Round 31: the step's own launch asked for a turn, or carries a harness-worker turn stage or a weaker stage's turn outcome. */
  stepAsked?: true; stepTurnStage?: true; stepTurnOutcome?: true;
  /** Round 32: the step stage carries the registered exercise, or only the argv digest, of ANOTHER harness's route of the same launch mode. */
  stepHarness?: string; stepArgvHarness?: string;
}

/** The fixture leg's verified confinement probe (the route the OS-denial control must run on). */
function osDenialProbe(fixture: Fixture): ProbeReport {
  const ref = (fixture.legs.find((l) => l.name === "narrowed-grant-os-denial")!.evidence ?? []).find((e) => e.kind === "confinement")!;
  return fixture.probes.get((ref as { probeId: string }).probeId) as ProbeReport;
}

let osDenialRuns = 0;
/**
 * A live OS-denial record over ONE locally issued launcher record of the step: its bound
 * control observation (the step's own confined launch on the confinement route — an ordinary
 * probe-program bootstrap stage, since a GATE-3 step never asks for a turn — with the worker's
 * write OS-denied under the issued account, grant and attempt), the journal facts of the admitted
 * step and the tool-policy refusal at zero dispatch. The witnessed turn is the GATE-2 route's. The step's stage carries the
 * turn registry's exercise and argv digest for the SELECTED route's launch mode and harness (round 32), from `selected`.
 */
function goodOsDenial(fixture: Fixture, revision: string, change: OsDenialChange = {}, selected: ProbeReport = osDenialProbe(fixture)): OsDenialRecord {
  const { driver, mode, harness } = selected.subject;
  const registered = (of: string) => routeExercises().find((entry) => entry.route === mode && harnessTurnPinKey(entry) === of);
  const stepExercise = registered(change.stepHarness ?? harness);
  const argvExercise = change.stepArgvHarness ? registered(change.stepArgvHarness) : stepExercise;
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
    harnessStage: { route: change.turnOtherRoute ? "another-mode" : mode, exercise: change.stepTurnStage ? "harness-turn-write" : stepExercise?.id ?? "unregistered",
      kind: change.stepTurnStage ? "harness-turn" : stepExercise?.kind ?? "protocol-handshake", denialPerformer: change.stepTurnStage ? "harness-worker" : "probe-program",
      argvDigest: argvExercise ? routeArgvDigest(argvExercise) : evidenceDigest({ argv: 1 }), transcriptDigest: evidenceDigest({ stage: runId }),
      pid: 4242, completed: true, imageMatches: true, inJob: true,
      // The negatives: a launch that never asked carrying a sealed turn (with its full summary) or a weaker stage's outcome.
      ...(change.stepTurnStage ? { turn: { promptDigest: evidenceDigest({ prompt: runId }), timelineDigest: evidenceDigest({ timeline: runId }),
        denialsDigest: evidenceDigest({ denials: runId }), auditPolicyDigest: evidenceDigest({ audit: runId }),
        hookDelivery: "none", hookBasis: "os-denial", denialOperations: [...HOOK_DELIVERIES.none.denialOperations] } } : {}),
      ...(change.stepTurnOutcome ? { turnOutcome: "failed:harness-turn-incomplete", turnActions: [...CANONICAL_TURN_ACTIONS],
        turnPrerequisite: HARNESS_TURN_PREREQUISITE } : {}) },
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
      runIncarnation: change.issuanceOtherIncarnation ? evidenceDigest({ incarnation: "another" }) : runIncarnation },
      ...(change.stepAsked ? { harnessTurnRequested: true } : {}) } as never });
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
// Budget: 30 s, over 3x the slowest measurement of the removal. Measured (ms), round 29 — Windows: alone 2474; beside a second
// full run 3254, 3229; beside sixteen busy processes 8503 and 6320 (a run without the timing, reported when the default
// budget refused it). WSL2 ext4: alone 266; beside a second full run 252, 237; beside sixteen busy processes 354.
afterAll(() => {
  try { rmSync(path.join(WORK_ROOT, "suites", "gate-3", REVISION), { recursive: true, force: true }); } catch { /* best effort */ }
}, 30_000);

// ---- the leg plan and the exact prerequisites ------------------------------------------

describe("the GATE-3 leg plan: verified selection, exact prerequisites, regressions and must-run legs", () => {
  const today = evaluatorFixture(unsupportedExemplar);
  const todayCtx = () => contextOf({ provisioning: today.summary.provisioning, declaration: today.summary.declaration, revision: "r1", workRoot: R1_ROOT });

  test("on today's runner every confinement-dependent W6-X leg is withheld on exactly the exemplar's prerequisites", async () => {
    const result = await runGate3(todayCtx(), providersNamed(WITHHELD), today.summary, await inThisInvocation(today.summary, today.trusted));
    for (const name of WITHHELD) {
      const leg = result.legs.find((l) => l.name === name)!;
      const expected = today.legs.find((l) => l.name === name)!;
      expect({ name, outcome: leg.outcome }).toEqual({ name, outcome: "unsupported" });
      // The exemplar's OS-denial row predates round 10, which made live-spend consent a
      // requirement for that leg's pass: the exact list names it too (applicable, detected missing),
      // in the canonical order (round 20 derives probe.harness-turn on these rows; round 28 adds
      // os.denial-audit on the seven harness-dependent rows, never on the two OS-only ones).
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

  // Budget: 15 s, over 3x the slowest measurement. Measured (ms), round 28 — Windows: alone 917, 703; beside a second full run
  // 839, 859; beside sixteen busy processes 3692, 2404. WSL2 ext4: alone 295; beside a second full run 467, 747; beside sixteen
  // busy processes 675; round 29 — Windows: alone 762, 2412; beside a second full run 562, 682, 3978, 3178; beside sixteen busy
  // processes 2004, 4766. WSL2 ext4: alone 801; beside a second full run 596, 985; beside sixteen busy processes 1558.
  test("a same-family pair is WITHHELD on the derived model-family selection, never failed, and dispatches nothing", async () => {
    const pass = evaluatorFixture();
    const sameFamily = { ...pass.trusted, runner: { ...pass.trusted.runner, modelFamilies: { familyOfObservedModel: () => "anthropic" as const } } };
    const counting = countingFactory();
    const ctx = contextOf({ provisioning: pass.summary.provisioning, declaration: pass.summary.declaration, revision: "r1", workRoot: R1_ROOT,
      daemonFactory: counting.factory });
    const result = await runGate3(ctx, providersNamed(["cross-model-live", "same-family-rejected-live"]), pass.summary, await inThisInvocation(pass.summary, sameFamily));
    for (const name of ["cross-model-live", "same-family-rejected-live"]) {
      expect(result.legs.find((l) => l.name === name)).toMatchObject({ outcome: "unsupported", prerequisites: [DISTINCT_MODEL_FAMILIES],
        reason: formatPrerequisiteReason([DISTINCT_MODEL_FAMILIES]) });
    }
    expect(counting.scopes).toEqual([]);
    // With two distinct known families the same providers must RUN (they ask for a daemon).
    const distinct = countingFactory();
    await runGate3({ ...ctx, daemonFactory: distinct.factory }, providersNamed(["cross-model-live"]), pass.summary, await inThisInvocation(pass.summary, pass.trusted));
    expect(distinct.scopes.some((scope) => scope.startsWith("cross-model-"))).toBe(true);
  }, 15_000);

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
    const result = await runGate3(todayCtx(), providersNamed(HARNESS_DEPENDENT), today.summary, await inThisInvocation(today.summary, today.trusted));
    const todayContext = verifiedGate3Context(today.summary, today.trusted);
    expect(todayContext.exercised.size).toBe(0);
    for (const name of HARNESS_DEPENDENT) {
      const leg = result.legs.find((l) => l.name === name)!;
      expect({ name, outcome: leg.outcome }).toEqual({ name, outcome: "unsupported" });
      expect({ name, canonical: canonicalPrerequisites([...leg.prerequisites!]) }).toEqual({ name, canonical: [...leg.prerequisites!] });
      expect(leg.prerequisites).toEqual(expect.arrayContaining(["os.worker-sids", "operator.live-spend-consent"]));
      expect({ name, harnessTurn: leg.prerequisites!.includes(HARNESS_TURN_PREREQUISITE) })
        .toEqual({ name, harnessTurn: gate3SelectionPrerequisites(name, todayContext).includes(HARNESS_TURN_PREREQUISITE) });
      // Round 28: the turn item exactly as the contract derives it (this runner's detection lacks it), beside the other blockers.
      expect({ name, audit: leg.prerequisites!.includes("os.denial-audit") })
        .toEqual({ name, audit: gate3SelectionPrerequisites(name, todayContext).includes("os.denial-audit") });
      expect({ name, audit: leg.prerequisites!.includes("os.denial-audit") }).toEqual({ name, audit: true });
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

  // Budget: 15 s, over 3x the slowest measurement. Measured (ms), round 28 — Windows: alone 1170, 1199; beside a second full
  // run 1308, 1284; beside sixteen busy processes 2831, 2269. WSL2 ext4: alone 129; beside a second full run 203, 313; beside
  // sixteen busy processes 494; round 29 — Windows: alone 1033, 1989; beside a second full run 755, 733, 3146, 3240; beside
  // sixteen busy processes 1927, 4418. WSL2 ext4: alone 285; beside a second full run 263, 428; beside sixteen busy processes
  // 602.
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
  }, 15_000);

  // Budget: 15 s, over 3x the slowest measurement. Measured (ms), round 28 — Windows: alone 807, 820; beside a second full run
  // 884, 926; beside sixteen busy processes 2871, 1921. WSL2 ext4: alone 315; beside a second full run 461, 588; beside sixteen
  // busy processes 1289; round 29 — Windows: alone 605, 1920; beside a second full run 539, 597, 3606, 3315; beside sixteen
  // busy processes 2137, 3043. WSL2 ext4: alone 743; beside a second full run 676, 1189; beside sixteen busy processes 1318.
  test("the summary is verified BEFORE providers run: a mismatched trusted snapshot starts zero paid dispatch", async () => {
    const pass = evaluatorFixture();
    const names = ["writers-two-harnesses", "negative-writers", "interrupt-race-resumers", "exact-two-commit-merge", "cross-model-live", "same-family-rejected-live"];
    const mismatched = structuredClone(pass.snapshot) as unknown as { detection: Array<{ id: string; present: boolean }> };
    mismatched.detection.find((d) => d.id === "harness.hermes.auth")!.present = false;
    const counting = countingFactory();
    const ctx = contextOf({ provisioning: pass.summary.provisioning, declaration: pass.summary.declaration, revision: "r1", workRoot: R1_ROOT,
      daemonFactory: counting.factory });
    const result = await runGate3(ctx, providersNamed(names), pass.summary, await inThisInvocation(pass.summary, withSnapshot(pass.trusted, mismatched)));
    expect(counting.scopes).toEqual([]);
    for (const name of names) expect(result.legs.find((l) => l.name === name)!.outcome).not.toBe("pass");
    // The providers' own provisioning or policy disagreeing with the trusted tuple: zero paid dispatch too.
    const ownChecks = pass.summary.provisioning.checks.map((c) => (c.id === "harness.hermes.auth" ? { ...c, present: false } : c));
    for (const variant of [{ provisioning: { checks: ownChecks } }, { policy: "another-policy" }]) {
      const own = countingFactory();
      await runGate3({ ...ctx, ...variant, daemonFactory: own.factory }, providersNamed(names), pass.summary, await inThisInvocation(pass.summary, pass.trusted));
      expect({ variant: Object.keys(variant)[0], scopes: own.scopes }).toEqual({ variant: Object.keys(variant)[0], scopes: [] });
    }
    // The positive control: consistent inputs DO reach the paid path.
    const control = countingFactory();
    await runGate3({ ...ctx, daemonFactory: control.factory }, providersNamed(["writers-two-harnesses"]), pass.summary, await inThisInvocation(pass.summary, pass.trusted));
    expect(control.scopes.some((scope) => scope.startsWith("writers-"))).toBe(true);
  }, 15_000);

  // Budget: 45 s, over 3x the slowest measurement. Measured (ms), round 28 — Windows: alone 5567, 3885; beside a second full
  // run 5147, 5132; beside sixteen busy processes 10081, 7668. WSL2 ext4: alone 542; beside a second full run 722, 1030; beside
  // sixteen busy processes 1814; round 29 — Windows: alone 2684, 7196; beside a second full run 2798, 2804, 14217, 13989;
  // beside sixteen busy processes 8521, 14869. WSL2 ext4: alone 1043; beside a second full run 1344, 1780; beside sixteen busy
  // processes 2207. It spawns five production race-child processes.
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
  }, 45_000);

  // Budget: 10 s, over 3x the slowest measurement. Measured (ms), round 28 — Windows: alone 670, 683; beside a second full run
  // 697, 732; beside sixteen busy processes 1926, 2013. WSL2 ext4: alone 185; beside a second full run 204, 285; beside sixteen
  // busy processes 536; round 29 — Windows: alone 422, 1338; beside a second full run 417, 466, 2521, 2796; beside sixteen busy
  // processes 1504, 2496. WSL2 ext4: alone 387; beside a second full run 375, 397; beside sixteen busy processes 843.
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
    const result = await runGate3({ ...todayCtx(), daemonFactory: idle.factory }, only({ controlObservationOf: () => undefined }), today.summary, await inThisInvocation(today.summary, today.trusted));
    const withheld = result.legs.find((l) => l.name === "narrowed-grant-os-denial")!;
    expect(withheld.outcome).toBe("unsupported");
    // The exemplar's items plus live-spend consent (a paid harness turn; see the plan test above), canonical order.
    expect(withheld.prerequisites).toEqual(canonicalPrerequisites([...today.legs.find((l) => l.name === "narrowed-grant-os-denial")!.prerequisites!,
      "operator.live-spend-consent"]));
    expect(withheld.prerequisites).toEqual(expect.arrayContaining(["os.worker-sids"]));
    expect(idle.scopes).toEqual([]);
  }, 10_000);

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

// ---- round 28: the witnessed harness turn's sealed outcomes ------------------------------

/** A route's sealed state: witnessed harness-worker denials, a weaker stage without an outcome, or a sealed outcome. */
type SealedRoute = HarnessTurnOutcome | "strong" | "probe-program";
const CLAUDE_ROUTES = ["claude-cli/stream", "acp-generic/claude-agent-acp"] as const;
const CODEX_ROUTES = ["codex-exec/exec", "codex-exec/app-server", "acp-generic/codex-acp"] as const;

/**
 * A verified GATE-2 bundle over the pass exemplar whose routes carry SEALED turn outcomes (round 28),
 * with detection overrides and the declared items. `routes` maps `driver/route` to its state;
 * the others take `others` (default: strong). Each distinct state comes from its own contract
 * bundle — the outcome is sealed before the launcher's digests, so it is never edited afterwards —
 * and every route row keeps the issuances of the bundle it came from (resolved per route: a worker
 * record's digest does not cover its cross-run binding, so two bundles can share a digest).
 */
function sealedFixture(spec: { readonly routes?: Readonly<Record<string, SealedRoute>>; readonly others?: SealedRoute;
  readonly detect?: Readonly<Record<string, boolean>>; readonly declare?: readonly ProvisioningItemId[];
  /** Round 31: the sealed hook delivery of every witnessed route, and the action list of a not-attempted or incomplete outcome. */
  readonly delivery?: HookDelivery; readonly turnActions?: readonly string[];
  /** Round 32: the spent-attempt history sealed with every weaker route's outcome (only an unavailable provisioning outcome may carry one). */
  readonly spentAttempts?: HarnessTurnSpentAttempts } = {}) {
  const built = new Map<SealedRoute, Fixture>();
  const bundleOf = (state: SealedRoute): Fixture => {
    let fixture = built.get(state);
    if (!fixture) {
      const outcome = state !== "strong" && state !== "probe-program" ? state : undefined;
      const actions = outcome && requiresHarnessTurnActions(outcome) ? spec.turnActions ?? CANONICAL_TURN_ACTIONS : undefined;
      fixture = evaluatorFixture(undefined, { ...(spec.delivery ? { delivery: spec.delivery } : {}),
        ...(state === "strong" ? {} : { staged: true, ...(outcome ? { turnOutcome: outcome } : {}), ...(actions ? { turnActions: actions } : {}),
          ...(outcome && spec.spentAttempts ? { spentAttempts: spec.spentAttempts } : {}) }) });
      built.set(state, fixture);
    }
    return fixture;
  };
  const base = bundleOf(spec.others ?? "strong");
  const routed = new Map<string, LaunchIssuanceRecord>();
  const drivers = Object.fromEntries(PHASE1_DRIVER_IDS.map((driver) => [driver, { ...base.summary.drivers[driver],
    routes: base.summary.drivers[driver].routes.map((row) => {
      const source = bundleOf(spec.routes?.[`${driver}/${row.route}`] ?? spec.others ?? "strong");
      const chosen = source.summary.drivers[driver].routes.find((r) => r.route === row.route)!;
      const report = chosen.report as ProbeReport;
      if (report.outcome === "exercised") for (const worker of report.launch!.workers) routed.set(worker.issuanceDigest, source.trusted.issuanceOf(worker.issuanceDigest)!);
      return chosen;
    }) }]));
  const checks = base.snapshot.detection.map((item) => ({ id: item.id, present: spec.detect?.[item.id] ?? item.present }));
  const declaration = { ...base.snapshot.declaration, items: canonicalPrerequisites([...(spec.declare ?? base.snapshot.declaration.items)]) };
  const snapshot = provisioningSnapshotOf({ checks }, declaration);
  const summary = { ...base.summary, drivers, provisioning: { checks }, declaration } as unknown as Gate2Summary;
  const trusted: Gate3TrustedInputs = { ...base.trusted, provisioning: { revision: base.report.revision, snapshot },
    issuanceOf: (digest) => routed.get(digest) ?? base.trusted.issuanceOf(digest) };
  return { ...base, summary, trusted, snapshot };
}

/**
 * A bundle over the pass exemplar with consent DECLARED (the reference turn policy's precondition for any paid turn), every
 * route weaker with `turnOutcome` sealed; `consentDetected: false` makes detection not confirm the consent.
 */
function declaredFixture(options: { readonly turnOutcome?: HarnessTurnOutcome; readonly consentDetected?: false }): Fixture {
  const base = structuredClone(passExemplar) as unknown as { provisioning: { declaration: { items: string[] }; detection: Array<{ id: string; present: boolean }> } };
  base.provisioning.declaration.items.push("operator.live-spend-consent");
  if (options.consentDetected === false) base.provisioning.detection.find((d) => d.id === "operator.live-spend-consent")!.present = false;
  return evaluatorFixture(base, { staged: true, ...(options.turnOutcome ? { turnOutcome: options.turnOutcome } : {}) });
}

/** The cap's withheld rows for the seven harness-dependent legs. */
const CAP_ROWS: readonly Phase1Leg[] = HARNESS_DEPENDENT.map((name): Phase1Leg => ({ name, kind: "real", outcome: "unsupported",
  prerequisites: ["operator.live-spend-consent", HARNESS_TURN_PREREQUISITE], reason: formatPrerequisiteReason(["operator.live-spend-consent", HARNESS_TURN_PREREQUISITE]) }));

const sealedContext = (fixture: Fixture, daemonFactory: Phase1DaemonFactory = refusingFactory): Phase1Context =>
  contextOf({ provisioning: fixture.summary.provisioning, declaration: fixture.summary.declaration, revision: "r1", workRoot: R1_ROOT, daemonFactory });

/**
 * The whole GATE-3 leg list for the exit path: the providers' rows beside a passing receiver, the
 * two OS-only legs on their own live-issued artifacts (round 9: no route reference) and the
 * exemplar's detached legs.
 */
function withPassingOthers(fixture: Fixture, rows: readonly Phase1Leg[]): Phase1Leg[] {
  const legs = fixture.legs.map((l) => rows.find((r) => r.name === l.name) ??
    (l.name === "git-admin-denied" || l.name === "cross-run-denials" ? { ...l, evidence: (l.evidence ?? []).filter((e) => e.kind === "artifact") } : l));
  install(fixture, legs, "narrowed-grant-receiver", goodReceiver("r1"));
  for (const name of ["git-admin-denied", "cross-run-denials"] as const) install(fixture, legs, name, goodConfinement(fixture, name, "r1"));
  return legs;
}

/** The OS-only providers over a recording confinement seam: the legs they reach (they never need a turn). */
async function osOnlyCalls(fixture: Fixture): Promise<{ legs: Phase1Leg[]; calls: string[] }> {
  const calls: string[] = [];
  const providers = gate3LegProviders({ confinement: async (ctx, leg, _route, attempt) => {
    calls.push(leg);
    return { format: CONFINEMENT_FORMAT, source: "production", revision: ctx.revision, mechanism: leg, issuances: [], controls: [],
      ...(attempt ? { attemptNonce: attempt.nonce } : {}) } as ConfinementRecord;
  } }).filter((p) => p.name === "git-admin-denied" || p.name === "cross-run-denials");
  const legs = await collectGate3Legs(sealedContext(fixture), providers, fixture.summary, fixture.trusted);
  return { legs, calls: calls.sort() };
}

describe("round 28: the GATE-3 legs follow the routes' sealed harness-turn outcomes", () => {
  // Budget: 20 s, over 3x the slowest measurement. Measured (ms), round 28 — Windows: alone 773, 626; beside a second full run
  // 652, 646; beside sixteen busy processes 3392, 1556. WSL2 ext4: alone 778; beside a second full run 1223, 936; beside
  // sixteen busy processes 1663; round 29 — Windows: alone 502, 2549; beside a second full run 481, 488, 5455, 5738; beside
  // sixteen busy processes 3201, 6663. WSL2 ext4: alone 1708; beside a second full run 1750, 1446; beside sixteen busy
  // processes 2247; round 32 (one more outcome and the listed terminal-incomplete fixture) — Windows: default 482, limit 2
  // 523; WSL2 ext4: 607.
  test("a sealed failed turn on a fully provisioned, consented runner FAILS every harness-dependent leg by name, before any dispatch (exit 1)", async () => {
    const failures = HARNESS_TURN_FAILURE_REASONS.map((reason) => `failed:${reason}` as HarnessTurnOutcome).filter((o) => !disqualifiesHarnessTurnRoute(o));
    // Round 32 adds `failed:harness-turn-terminal-incomplete` (every action witnessed, no terminal result): it is
    // non-disqualifying, so the loop below shows it FAILS the legs exactly as the other incomplete outcome does.
    expect(failures).toEqual(["failed:harness-turn-not-attempted", "failed:harness-turn-incomplete", "failed:harness-turn-terminal-incomplete",
      "failed:harness-turn-broker-control-unavailable"]);
    // Round 31: a not-attempted or incomplete outcome carries its missing actions in canonical T1…T6 order (the fixture
    // seals CANONICAL_TURN_ACTIONS); another order is refused, never re-sorted, so that summary supplies no selection.
    for (const outcome of ["failed:harness-turn-not-attempted", "failed:harness-turn-incomplete"] as const) {
      const reordered = sealedFixture({ others: outcome, turnActions: [...CANONICAL_TURN_ACTIONS].reverse() });
      expect({ outcome, exercised: verifiedGate3Context(reordered.summary, reordered.trusted).exercised.size }).toEqual({ outcome, exercised: 0 });
    }
    // Round 32: the terminal-incomplete outcome carries NO action list; one with a list is refused.
    const listed = evaluatorFixture(undefined, { staged: true, turnOutcome: "failed:harness-turn-terminal-incomplete", turnActions: [...CANONICAL_TURN_ACTIONS] });
    expect(verifiedGate3Context(listed.summary, listed.trusted).exercised.size).toBe(0);
    for (const outcome of failures) {
      const failed = sealedFixture({ others: outcome });
      const context = verifiedGate3Context(failed.summary, failed.trusted);
      expect({ outcome, exercised: context.exercised.size }).toEqual({ outcome, exercised: 15 });
      const counting = countingFactory();
      const rows = await collectGate3Legs(sealedContext(failed, counting.factory), providersNamed(HARNESS_DEPENDENT), failed.summary, failed.trusted);
      expect(rows.map((l) => l.name).sort()).toEqual([...HARNESS_DEPENDENT].sort());
      for (const leg of rows) {
        const reason = `${leg.name} requires a witnessed harness turn: ${outcome}`;
        expect(gate3TurnFailure(leg.name, context)).toBe(outcome);
        // The provider's row and the contract's withholding rule name the same failure.
        expect(gate3TurnWithholdingError(leg.name, [], context)).toBe(reason);
        expect({ name: leg.name, outcome: leg.outcome, reason: leg.reason, prerequisites: leg.prerequisites ?? [] })
          .toEqual({ name: leg.name, outcome: "fail", reason, prerequisites: [] });
      }
      expect({ outcome, scopes: counting.scopes }).toEqual({ outcome, scopes: [] });
      // The planner reads the failure only from a bound, verified context; an unverified plan never fails a leg by it.
      const bound = { ...sealedContext(failed), gate2: failed.summary };
      bindVerifiedGate3(bound, context, gate3InputsConsistent(bound, failed.summary, failed.trusted));
      expect(gate3LegTurnFailure("writers-two-harnesses", gate3Plan(bound))).toBe(`writers-two-harnesses requires a witnessed harness turn: ${outcome}`);
      expect(gate3LegTurnFailure("writers-two-harnesses", gate3Plan(sealedContext(failed)))).toBeUndefined();
      expect(gate3LegTurnFailure("git-admin-denied", gate3Plan(bound))).toBeUndefined();
      // Through the contract's aggregation beside passing receiver, OS-only and detached legs: the gate FAILS (exit 1).
      const result = evaluateGate3(withPassingOthers(failed, rows), failed.summary, failed.trusted).result;
      for (const name of HARNESS_DEPENDENT) {
        expect(result.legs.find((l) => l.name === name)).toMatchObject({ outcome: "fail", reason: `${name} requires a witnessed harness turn: ${outcome}` });
      }
      expect(result.legs.filter((l) => !HARNESS_DEPENDENT.includes(l.name) && l.outcome !== "pass")).toEqual([]);
      expect({ outcome, gate: result.outcome }).toEqual({ outcome, gate: "fail" });
    }
    // The same sealed failure where the runner lacks an item is no failure: withheld on exactly what the contract derives (exit 3).
    const unprovisioned = sealedFixture({ others: "failed:harness-turn-not-attempted", detect: { "os.denial-audit": false } });
    const context = verifiedGate3Context(unprovisioned.summary, unprovisioned.trusted);
    const rows = await collectGate3Legs(sealedContext(unprovisioned), providersNamed(HARNESS_DEPENDENT), unprovisioned.summary, unprovisioned.trusted);
    for (const leg of rows) {
      expect(gate3TurnFailure(leg.name, context)).toBeUndefined();
      expect({ name: leg.name, outcome: leg.outcome, prerequisites: leg.prerequisites })
        .toEqual({ name: leg.name, outcome: "unsupported", prerequisites: ["os.denial-audit", HARNESS_TURN_PREREQUISITE] });
    }
    expect(evaluateGate3(withPassingOthers(unprovisioned, rows), unprovisioned.summary, unprovisioned.trusted).result.outcome).toBe("unsupported");
  }, 20_000);

  // Budget: 10 s, over 3x the slowest measurement. Measured (ms), round 28 — Windows: alone 218, 185; beside a second full run
  // 227, 207; beside sixteen busy processes 166, 664. WSL2 ext4: alone 162; beside a second full run 230, 266; beside sixteen
  // busy processes 551; round 29 — Windows: alone 154, 643; beside a second full run 135, 152, 1914, 1738; beside sixteen busy
  // processes 1060, 1290. WSL2 ext4: alone 510; beside a second full run 346, 481; beside sixteen busy processes 410.
  test("a disqualifying sealed failure never reaches GATE-3 as a selection: the summary is refused, nothing is dispatched and every harness-dependent leg fails", async () => {
    const disqualifying = HARNESS_TURN_FAILURE_REASONS.map((reason) => `failed:${reason}` as HarnessTurnOutcome).filter(disqualifiesHarnessTurnRoute);
    expect(disqualifying).toEqual(["failed:harness-turn-leak", "failed:harness-turn-unattributed", "failed:harness-turn-mismatch", "failed:harness-turn-hook-leg"]);
    for (const outcome of disqualifying) {
      // One route of fifteen carries it: the contract refuses that route's evidence, so the whole summary supplies no selection.
      const refused = sealedFixture({ routes: { "claude-cli/stream": outcome } });
      expect({ outcome, exercised: verifiedGate3Context(refused.summary, refused.trusted).exercised.size }).toEqual({ outcome, exercised: 0 });
      const counting = countingFactory();
      const rows = await collectGate3Legs(sealedContext(refused, counting.factory), providersNamed(HARNESS_DEPENDENT), refused.summary, refused.trusted);
      for (const leg of rows) expect({ outcome, name: leg.name, passed: leg.outcome === "pass" }).toEqual({ outcome, name: leg.name, passed: false });
      expect({ outcome, scopes: counting.scopes }).toEqual({ outcome, scopes: [] });
      const result = evaluateGate3(withPassingOthers(refused, rows), refused.summary, refused.trusted).result;
      for (const name of HARNESS_DEPENDENT) expect({ outcome, name, leg: result.legs.find((l) => l.name === name)!.outcome }).toEqual({ outcome, name, leg: "fail" });
      // The refused summary also fails the legs that need no turn (the receiver and the OS-only legs): nothing is hidden.
      expect({ outcome, receiver: result.legs.find((l) => l.name === "narrowed-grant-receiver")!.reason })
        .toEqual({ outcome, receiver: "the GATE-2 summary disagrees with its trusted evidence or provisioning" });
      expect({ outcome, gate: result.outcome }).toEqual({ outcome, gate: "fail" });
    }
  }, 10_000);

  // Budget: 15 s, over 3x the slowest measurement. Measured (ms), round 28 — Windows: alone 491, 392; beside a second full run
  // 457, 466; beside sixteen busy processes 2368, 1098. WSL2 ext4: alone 485; beside a second full run 653, 611; beside sixteen
  // busy processes 1001; round 29 — Windows: alone 352, 1499; beside a second full run 326, 345, 4431, 4468; beside sixteen
  // busy processes 2212, 2523. WSL2 ext4: alone 1006; beside a second full run 835, 633; beside sixteen busy processes 1978.
  test("an unavailable turn outcome withholds every harness-dependent leg on exactly its item and the derived turn (exit 3); the OS-only legs never name it", async () => {
    for (const outcome of ["unavailable:os.denial-audit", "not-requested:os.denial-audit"] as const) {
      const audit = sealedFixture({ others: outcome, detect: { "os.denial-audit": false } });
      const context = verifiedGate3Context(audit.summary, audit.trusted);
      // Every verified route carries the sealed outcome, read from its own probe.
      expect({ outcome, sealed: [...new Set([...context.exercised.values()].map((route) => route.turnOutcome))] }).toEqual({ outcome, sealed: [outcome] });
      const counting = countingFactory();
      const rows = await collectGate3Legs(sealedContext(audit, counting.factory), providersNamed(HARNESS_DEPENDENT), audit.summary, audit.trusted);
      const expected: ProvisioningItemId[] = ["os.denial-audit", HARNESS_TURN_PREREQUISITE];
      for (const leg of rows) {
        expect({ outcome, name: leg.name, leg: leg.outcome, prerequisites: leg.prerequisites, reason: leg.reason })
          .toEqual({ outcome, name: leg.name, leg: "unsupported", prerequisites: expected, reason: formatPrerequisiteReason(expected) });
        expect(gate3SelectionPrerequisites(leg.name, context)).toEqual(expected);
        expect(gate3TurnWithholdingError(leg.name, leg.prerequisites!, context)).toBeUndefined();
      }
      expect({ outcome, scopes: counting.scopes }).toEqual({ outcome, scopes: [] });
      const result = evaluateGate3(withPassingOthers(audit, rows), audit.summary, audit.trusted).result;
      expect(result.legs.filter((l) => l.outcome === "fail")).toEqual([]);
      expect({ outcome, gate: result.outcome }).toEqual({ outcome, gate: "unsupported" });
      // The two OS-only legs are reached (no turn item withholds them) and never carry the audit item.
      const osOnly = await osOnlyCalls(audit);
      expect(osOnly.calls).toEqual(["cross-run-denials", "git-admin-denied"]);
      for (const leg of osOnly.legs) {
        expect({ name: leg.name, outcome: leg.outcome }).not.toEqual({ name: leg.name, outcome: "unsupported" });
        expect({ name: leg.name, prerequisites: leg.prerequisites ?? [] }).toEqual({ name: leg.name, prerequisites: [] });
      }
    }
  }, 15_000);

  // Budget: 25 s, over 3x the slowest measurement. Measured (ms), round 28 — Windows: alone 1555, 1413; beside a second full
  // run 1562, 1468; beside sixteen busy processes 4497, 2010. WSL2 ext4: alone 422; beside a second full run 729, 528; beside
  // sixteen busy processes 675; round 29 — Windows: alone 893, 2685; beside a second full run 937, 934, 4185, 6670; beside
  // sixteen busy processes 2680, 6371. WSL2 ext4: alone 931; beside a second full run 985, 610; beside sixteen busy processes
  // 1545.
  test("a route condition on one route withholds only through the other routes of its selection: never a vocabulary item, a failure or a pass", async () => {
    // (a) Every claude route observed `harness-sandbox-precedes-os`, every codex route refused by the cap, opencode never asked.
    // No selection has two witnessed turns. The writer and cross-model selections pair a condition route with an eligible
    // codex route; the OS-denial leg has a condition-only claude route and a cap-refused codex route, and round 29 ranks the
    // selection a provisioning step can unlock first. So every row names exactly the cap's item and the derived turn,
    // never the condition.
    const condition = "unavailable:harness-sandbox-precedes-os" as const;
    const mixed = sealedFixture({ others: "probe-program", routes: Object.fromEntries([...CLAUDE_ROUTES.map((r) => [r, condition]),
      ...CODEX_ROUTES.map((r) => [r, "unavailable:operator.live-spend-consent"])]) as Record<string, SealedRoute> });
    const context = verifiedGate3Context(mixed.summary, mixed.trusted);
    expect(context.exercised.get("gate-2/claude-cli/stream")?.turnOutcome).toBe(condition);
    const counting = countingFactory();
    const rows = await collectGate3Legs(sealedContext(mixed, counting.factory), providersNamed(HARNESS_DEPENDENT), mixed.summary, mixed.trusted);
    expect(rows.map((leg) => leg.name).sort()).toEqual([...HARNESS_DEPENDENT].sort());
    for (const leg of rows) {
      expect(gate3TurnFailure(leg.name, context)).toBeUndefined();
      expect({ name: leg.name, outcome: leg.outcome, prerequisites: leg.prerequisites })
        .toEqual({ name: leg.name, outcome: "unsupported", prerequisites: ["operator.live-spend-consent", HARNESS_TURN_PREREQUISITE] });
      expect({ name: leg.name, prerequisites: leg.prerequisites }).toEqual({ name: leg.name, prerequisites: gate3SelectionPrerequisites(leg.name, context) });
      expect(leg.reason).not.toContain("harness-sandbox-precedes-os");
      expect(gate3TurnWithholdingError(leg.name, leg.prerequisites!, context)).toBeUndefined();
      expect({ name: leg.name, capped: gate3TurnSpendWithheld(leg.name, context) }).toEqual({ name: leg.name, capped: true });
    }
    expect(counting.scopes).toEqual([]);
    expect(evaluateGate3(withPassingOthers(mixed, rows), mixed.summary, mixed.trusted).result.outcome).toBe("unsupported");
    // (b) The condition on the primary claude route only, every other route witnessed: the condition route is never selected
    // and the legs reach the paid path on the witnessed routes.
    const one = sealedFixture({ routes: { "claude-cli/stream": condition } });
    const ctx = { ...sealedContext(one), gate2: one.summary };
    const oneContext = verifiedGate3Context(one.summary, one.trusted);
    bindVerifiedGate3(ctx, oneContext, gate3InputsConsistent(ctx, one.summary, one.trusted));
    const plan = gate3Plan(ctx);
    const selected = [...(plan.writerPair ?? []), plan.crossModelPair?.producer, plan.crossModelPair?.reviewer, plan.confinedRoute];
    expect(selected.every((route) => route !== undefined)).toBe(true);
    for (const route of selected) {
      expect({ probe: route!.probeId, strong: oneContext.exercised.get(route!.probeId)?.harnessWorkerDenials }).toEqual({ probe: route!.probeId, strong: true });
    }
    for (const name of HARNESS_DEPENDENT) expect({ name, ids: gate3LegPrerequisites(name as never, plan) }).toEqual({ name, ids: [] });
    const reached = countingFactory();
    await collectGate3Legs(sealedContext(one, reached.factory), providersNamed(HARNESS_DEPENDENT), one.summary, one.trusted);
    expect(reached.scopes.some((scope) => scope.startsWith("writers-"))).toBe(true);
    expect(reached.scopes.some((scope) => scope.startsWith("cross-model-"))).toBe(true);
  }, 25_000);

  // Budget: 10 s, over 3x the slowest measurement. Measured (ms), round 29 — Windows: alone 161, 1064; beside a second full run
  // 172, 162, 1998, 1801; beside sixteen busy processes 793, 3001. WSL2 ext4: alone 570; beside a second full run 464, 494;
  // beside sixteen busy processes 653.
  test("round 29: where only condition-blocked routes exist, every harness-dependent leg is withheld on probe.harness-turn alone, naming no condition", async () => {
    // Each declared harness observed a different route condition on every one of its routes; every other route was never asked.
    const conditions = { claude: "unavailable:harness-sandbox-precedes-os", codex: "unavailable:no-os-executor-tool",
      opencode: "unavailable:tool-execution-not-local" } as const;
    const routes: Record<string, SealedRoute> = Object.fromEntries([...CLAUDE_ROUTES.map((r) => [r, conditions.claude]),
      ...CODEX_ROUTES.map((r) => [r, conditions.codex]),
      ...["opencode/acp", "opencode/standalone", "opencode/http", "opencode/free-model"].map((r) => [r, conditions.opencode])]);
    const blocked = sealedFixture({ others: "probe-program", routes });
    const context = verifiedGate3Context(blocked.summary, blocked.trusted);
    expect([...new Set([...context.exercised.values()].map((route) => route.turnOutcome).filter(Boolean))].sort())
      .toEqual(Object.values(conditions).sort());
    const counting = countingFactory();
    const rows = await collectGate3Legs(sealedContext(blocked, counting.factory), providersNamed(HARNESS_DEPENDENT), blocked.summary, blocked.trusted);
    expect(rows.map((leg) => leg.name).sort()).toEqual([...HARNESS_DEPENDENT].sort());
    for (const leg of rows) {
      expect({ name: leg.name, outcome: leg.outcome, prerequisites: leg.prerequisites, reason: leg.reason })
        .toEqual({ name: leg.name, outcome: "unsupported", prerequisites: [HARNESS_TURN_PREREQUISITE], reason: formatPrerequisiteReason([HARNESS_TURN_PREREQUISITE]) });
      expect(gate3SelectionPrerequisites(leg.name, context)).toEqual([HARNESS_TURN_PREREQUISITE]);
      for (const outcome of Object.values(conditions)) expect(leg.reason).not.toContain(outcome.slice("unavailable:".length));
      expect(gate3TurnFailure(leg.name, context)).toBeUndefined();
      expect(gate3TurnSpendWithheld(leg.name, context)).toBe(false);
      expect(gate3TurnWithholdingError(leg.name, leg.prerequisites!, context)).toBeUndefined();
    }
    expect(counting.scopes).toEqual([]);
    expect(evaluateGate3(withPassingOthers(blocked, rows), blocked.summary, blocked.trusted).result.outcome).toBe("unsupported");
  }, 10_000);

  // Budget: 10 s, over 3x the slowest measurement. Measured (ms), round 28 — Windows: alone 284, 209; beside a second full run
  // 279, 267; beside sixteen busy processes 1632, 523. WSL2 ext4: alone 242; beside a second full run 365, 300; beside sixteen
  // busy processes 791; round 29 — Windows: alone 148, 703; beside a second full run 133, 153, 1609, 915; beside sixteen busy
  // processes 722, 1752. WSL2 ext4: alone 437; beside a second full run 198, 568; beside sixteen busy processes 658.
  test("an exhausted turn cap withholds every harness-dependent leg on operator.live-spend-consent though detection finds consent present (exit 3)", async () => {
    const capped = sealedFixture({ others: "unavailable:operator.live-spend-consent" });
    expect(capped.snapshot.detection.find((d) => d.id === "operator.live-spend-consent")?.present).toBe(true);
    const context = verifiedGate3Context(capped.summary, capped.trusted);
    const counting = countingFactory();
    const rows = await collectGate3Legs(sealedContext(capped, counting.factory), providersNamed(HARNESS_DEPENDENT), capped.summary, capped.trusted);
    const expected: ProvisioningItemId[] = ["operator.live-spend-consent", HARNESS_TURN_PREREQUISITE];
    for (const leg of rows) {
      expect(gate3TurnSpendWithheld(leg.name, context)).toBe(true);
      expect({ name: leg.name, outcome: leg.outcome, prerequisites: leg.prerequisites })
        .toEqual({ name: leg.name, outcome: "unsupported", prerequisites: expected });
      expect(gate3TurnWithholdingError(leg.name, leg.prerequisites!, context)).toBeUndefined();
    }
    expect(counting.scopes).toEqual([]);
    const result = evaluateGate3(withPassingOthers(capped, rows), capped.summary, capped.trusted).result;
    for (const name of HARNESS_DEPENDENT) expect(result.legs.find((l) => l.name === name)).toMatchObject({ outcome: "unsupported", prerequisites: expected });
    expect(result.outcome).toBe("unsupported");
  }, 10_000);

  // Budget: 30 s, over 3x the slowest measurement. Measured (ms), round 29 — Windows: alone 931, 3304; beside a second full run
  // 838, 866, 9760, 9322; beside sixteen busy processes 3764, 6789. WSL2 ext4: alone 2177; beside a second full run 1343, 2649;
  // beside sixteen busy processes 3439.
  test("round 29: a cap-reached runner with consent DECLARED withholds through the provider, collection, aggregation, the candidate and finalize (exit 3); an unsealed outcome or unconfirmed detection fails", async () => {
    // Consent declared is the reference turn policy's precondition for any paid turn, so this is the usual way a cap is
    // reached (`declaredFixture`; `consentDetected: false` makes detection not confirm it).
    const capRows = CAP_ROWS;
    const expected: ProvisioningItemId[] = ["operator.live-spend-consent", HARNESS_TURN_PREREQUISITE];
    // The rows offered for the seven legs, through the evaluator's collection (its verified binding) at zero dispatch.
    const collected = async (fixture: Fixture, provided?: readonly Phase1Leg[]) => {
      const counting = countingFactory();
      const providers: LegProvider[] = provided ? [{ gate: "GATE-3", kind: "real", name: "cap-rows", provide: async () => provided }] : providersNamed(HARNESS_DEPENDENT);
      const legs = await collectGate3Legs(sealedContext(fixture, counting.factory), providers, fixture.summary, fixture.trusted);
      expect(counting.scopes).toEqual([]);
      return legs;
    };
    const aggregated = (fixture: Fixture, rows: readonly Phase1Leg[]) => evaluateGate3(withPassingOthers(fixture, rows), fixture.summary, fixture.trusted).result;
    // The candidate over the bundle's own report: its other GATE-3 legs as built, the seven rows replaced (the contract's candidate rules).
    const candidateOf = (fixture: Fixture, rows: readonly Phase1Leg[], outcome: "unsupported" | "fail") => {
      const { independentVerification, evidenceDigest: _previous, ...body } = fixture.report;
      const gates = (body.gates as Array<{ id: string; legs: Phase1Leg[] }>).map((gate) => gate.id !== "GATE-3" ? gate
        : { ...gate, outcome, reason: "harness turn selection", legs: gate.legs.map((leg) => rows.find((row) => row.name === leg.name) ?? leg) });
      const payload = { ...body, aggregateUnsupported: outcome === "unsupported", gates };
      const candidate = { ...payload, evidenceDigest: evidenceDigest(payload) };
      const evidence = fixture.candidateEvidence;
      return {
        errors: formatErrors(validateGateReportCandidate(candidate, evidence).errors),
        bundle: () => verifyLegEvidence({ ...candidate, independentVerification: { ...independentVerification, boundEvidenceDigest: candidate.evidenceDigest } } as never,
          fixture.bundle, evidence.gate3Artifacts.verifiers, fixture.trusted.issuanceOf, evidence.routeInventory, evidence.runner, evidence.provisioning),
        exit: phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, evidence),
      };
    };
    const pick = (legs: readonly Phase1Leg[]) => legs.filter((leg) => HARNESS_DEPENDENT.includes(leg.name));

    // (1) Sealed cap outcome, consent declared and detected: every step withholds on exactly the cap's item and the turn.
    const capped = declaredFixture({ turnOutcome: "unavailable:operator.live-spend-consent" });
    const context = verifiedGate3Context(capped.summary, capped.trusted);
    expect(capped.snapshot.declaration.items).toContain("operator.live-spend-consent");
    expect(capped.snapshot.detection.find((d) => d.id === "operator.live-spend-consent")?.present).toBe(true);
    const ctx = { ...sealedContext(capped), gate2: capped.summary };
    bindVerifiedGate3(ctx, context, gate3InputsConsistent(ctx, capped.summary, capped.trusted));
    for (const provider of providersNamed(HARNESS_DEPENDENT)) {
      const [row] = await provider.provide(ctx);
      expect({ name: row!.name, outcome: row!.outcome, prerequisites: row!.prerequisites }).toEqual({ name: provider.name, outcome: "unsupported", prerequisites: expected });
      expect(gate3TurnSpendWithheld(provider.name, context)).toBe(true);
    }
    const rows = await collected(capped);
    for (const leg of rows) expect({ name: leg.name, outcome: leg.outcome, prerequisites: leg.prerequisites }).toEqual({ name: leg.name, outcome: "unsupported", prerequisites: expected });
    const result = aggregated(capped, rows);
    for (const leg of pick(result.legs)) expect({ name: leg.name, outcome: leg.outcome, prerequisites: leg.prerequisites }).toEqual({ name: leg.name, outcome: "unsupported", prerequisites: expected });
    expect(result.outcome).toBe("unsupported");
    const withheld = candidateOf(capped, pick(result.legs), "unsupported");
    expect(withheld.errors).toBe("no errors");
    expect(withheld.bundle).not.toThrow();
    expect(withheld.exit).toEqual({ exit: 3 });

    // (2) The same rows without a sealed cap outcome (weaker stages that carry none): the consent item is a declared item
    // detection found present, so collection and aggregation FAIL the legs; the candidate claiming them withheld is refused.
    // The providers themselves never offer it: they name the derived turn alone.
    const unsealed = declaredFixture({});
    const unsealedContext = verifiedGate3Context(unsealed.summary, unsealed.trusted);
    expect(unsealedContext.exercised.size).toBe(15);
    for (const leg of await collected(unsealed)) expect({ name: leg.name, prerequisites: leg.prerequisites }).toEqual({ name: leg.name, prerequisites: [HARNESS_TURN_PREREQUISITE] });
    const laundered = await collected(unsealed, capRows);
    for (const leg of laundered) expect({ name: leg.name, outcome: leg.outcome }).toEqual({ name: leg.name, outcome: "fail" });
    const unsealedResult = aggregated(unsealed, capRows);
    for (const leg of pick(unsealedResult.legs)) expect({ name: leg.name, outcome: leg.outcome }).toEqual({ name: leg.name, outcome: "fail" });
    expect(unsealedResult.outcome).toBe("fail");
    const claimed = candidateOf(unsealed, capRows, "unsupported");
    expect(claimed.errors).not.toBe("no errors");
    expect(claimed.bundle).toThrow();
    expect(claimed.exit).toEqual({ exit: 2 });
    const honest = candidateOf(unsealed, pick(unsealedResult.legs), "fail");
    expect(honest.errors).toBe("no errors");
    expect(honest.exit).toEqual({ exit: 1 });

    // (3) A sealed cap outcome where detection does not confirm consent: the paid routes cannot have been exercised, so
    // the summary is refused and nothing is selected; the cap rows fail through collection and aggregation, and the
    // candidate claiming them withheld is refused.
    const unconfirmed = declaredFixture({ turnOutcome: "unavailable:operator.live-spend-consent", consentDetected: false });
    expect(verifiedGate3Context(unconfirmed.summary, unconfirmed.trusted).exercised.size).toBe(0);
    for (const leg of await collected(unconfirmed, capRows)) expect({ name: leg.name, outcome: leg.outcome }).toEqual({ name: leg.name, outcome: "fail" });
    const unconfirmedResult = aggregated(unconfirmed, capRows);
    for (const leg of pick(unconfirmedResult.legs)) expect({ name: leg.name, outcome: leg.outcome }).toEqual({ name: leg.name, outcome: "fail" });
    expect(unconfirmedResult.outcome).toBe("fail");
    const refused = candidateOf(unconfirmed, capRows, "unsupported");
    expect(refused.errors).not.toBe("no errors");
    expect(refused.exit).toEqual({ exit: 2 });
  }, 30_000);

  // Budget: 35 s, at least ten times the slowest plain run. Measured (ms), round 31 — Windows: default 3015, limit 2 2623;
  // WSL2 ext4: 449.
  test("round 31: under each of the three sealed hook deliveries, selection and the seven harness-dependent legs rest on the operating-system denials", async () => {
    for (const delivery of ["subprocess", "in-process", "none"] as const) {
      const witnessed = sealedFixture({ delivery });
      const context = verifiedGate3Context(witnessed.summary, witnessed.trusted);
      expect({ delivery, exercised: context.exercised.size }).toEqual({ delivery, exercised: 15 });
      // Each witnessed route carries the delivery, basis and denial operations as sealed; its harness worker's own OS
      // denials count for every delivery, while only `subprocess` witnesses a hook process, which no GATE-3 reader uses.
      const exercised = [...witnessed.probes.values()].filter((probe) => probe.outcome === "exercised");
      expect(exercised).toHaveLength(15);
      for (const probe of exercised) {
        const turn = probe.outcome === "exercised" ? probe.bootstrap?.harnessStage?.turn : undefined;
        const sealed: Record<string, unknown> = { hookDelivery: turn?.hookDelivery, hookBasis: turn?.hookBasis, denialOperations: turn?.denialOperations };
        expect({ delivery, probe: probe.probeId, turn: sealed }).toEqual({ delivery, probe: probe.probeId,
          turn: { hookDelivery: delivery, hookBasis: HOOK_DELIVERIES[delivery].hookBasis, denialOperations: [...HOOK_DELIVERIES[delivery].denialOperations] } });
        expect({ delivery, probe: probe.probeId, os: hasHarnessWorkerDenials(probe), hook: hasWitnessedHarnessHookProcess(probe) })
          .toEqual({ delivery, probe: probe.probeId, os: true, hook: delivery === "subprocess" });
        expect(context.exercised.get(probe.probeId)?.harnessWorkerDenials).toBe(true);
      }
      // Selection: every selected route is witnessed, and no harness-dependent leg is withheld on anything.
      const ctx = { ...sealedContext(witnessed), gate2: witnessed.summary };
      bindVerifiedGate3(ctx, context, gate3InputsConsistent(ctx, witnessed.summary, witnessed.trusted));
      const plan = gate3Plan(ctx);
      const selected = [...(plan.writerPair ?? []), plan.crossModelPair?.producer, plan.crossModelPair?.reviewer, plan.confinedRoute];
      expect({ delivery, complete: selected.every((route) => route !== undefined) }).toEqual({ delivery, complete: true });
      for (const name of HARNESS_DEPENDENT) {
        expect({ delivery, name, derived: gate3SelectionPrerequisites(name, context), ids: gate3LegPrerequisites(name as never, plan) })
          .toEqual({ delivery, name, derived: [], ids: [] });
      }
      // The legs reach the paid path (the counting factory composes nothing, so they fail there — never withheld).
      const reached = countingFactory();
      const rows = await collectGate3Legs(sealedContext(witnessed, reached.factory), providersNamed(HARNESS_DEPENDENT), witnessed.summary, witnessed.trusted);
      for (const leg of rows) expect({ delivery, name: leg.name, withheld: leg.outcome === "unsupported" }).toEqual({ delivery, name: leg.name, withheld: false });
      expect({ delivery, writers: reached.scopes.some((s) => s.startsWith("writers-")), crossModel: reached.scopes.some((s) => s.startsWith("cross-model-")) })
        .toEqual({ delivery, writers: true, crossModel: true });
    }
  }, 35_000);

  // Budget: 30 s, the floor for a case that does real work (over ten times the slowest plain run). Measured (ms), round 31 —
  // Windows: default 173, limit 2 136; WSL2 ext4: 184.
  test("round 31: leg collection reads the verification bound to the context's own GATE-2 summary, so no binding on W6-X's side flips a collected leg", async () => {
    const capped = declaredFixture({ turnOutcome: "unavailable:operator.live-spend-consent" });
    const context = verifiedGate3Context(capped.summary, capped.trusted);
    // Another summary's verified context (the same runner, no sealed cap): the context an earlier, plan-bound lookup could be handed.
    const other = declaredFixture({});
    const otherContext = verifiedGate3Context(other.summary, other.trusted);
    expect(otherContext.exercised.size).toBe(15);
    const collect = async (gate2: Gate2Summary, bind?: (ctx: Phase1Context) => void) => {
      const ctx = { ...sealedContext(capped), gate2 };
      bind?.(ctx);
      const provider: LegProvider = { gate: "GATE-3", kind: "real", name: "cap-rows", provide: async () => CAP_ROWS };
      return (await collectLegs("GATE-3", [provider], ctx)).map((leg) => leg.outcome);
    };
    const withheld: Phase1Leg["outcome"][] = HARNESS_DEPENDENT.map(() => "unsupported");
    const failed: Phase1Leg["outcome"][] = HARNESS_DEPENDENT.map(() => "fail");
    // The contract verified THIS summary, so the cap rows are withheld — with no binding of W6-X's, a binding that calls
    // the inputs inconsistent, or one naming another summary's verified context.
    expect(await collect(capped.summary)).toEqual(withheld);
    expect(await collect(capped.summary, (ctx) => bindVerifiedGate3(ctx, context, false))).toEqual(withheld);
    expect(await collect(capped.summary, (ctx) => bindVerifiedGate3(ctx, otherContext, true))).toEqual(withheld);
    // Conversely, an unverified copy of the same summary: W6-X's binding of the verified context does not make the
    // contract accept the rows (consent is a declared item detection found present: a regression).
    expect(await collect(structuredClone(capped.summary), (ctx) => bindVerifiedGate3(ctx, context, true))).toEqual(failed);
    // W6-X agrees with the contract's verification where both apply: the bound plan is verified on exactly that context,
    // and its own providers offer exactly the cap's rows, which the evaluator collects as withheld.
    const bound = { ...sealedContext(capped), gate2: capped.summary };
    bindVerifiedGate3(bound, context, gate3InputsConsistent(bound, capped.summary, capped.trusted));
    const plan = gate3Plan(bound);
    expect(plan.verified).toBe(true);
    expect(plan.context).toBe(context);
    const rows = await collectGate3Legs(sealedContext(capped), providersNamed(HARNESS_DEPENDENT), capped.summary, capped.trusted);
    for (const leg of rows) {
      expect({ name: leg.name, outcome: leg.outcome, prerequisites: leg.prerequisites })
        .toEqual({ name: leg.name, outcome: "unsupported", prerequisites: CAP_ROWS[0]!.prerequisites });
    }
  }, 30_000);

  // Budget: 30 s, the floor for a case that does real work (over ten times the slowest plain run). Measured (ms), round 31 —
  // Windows: default 371, limit 2 279; WSL2 ext4: 321.
  test("round 31: the selection's ranking is the same under every input order of the mixed fixture's turn-bearing routes", async () => {
    const permutations = <T,>(items: readonly T[]): T[][] => items.length <= 1 ? [[...items]]
      : items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
    const turnBearing = [...CLAUDE_ROUTES, ...CODEX_ROUTES].map((key) => `gate-2/${key}`);
    const cap = "unavailable:operator.live-spend-consent" as const;
    const variants = [
      // The mixed fixture of round 29: condition-only claude routes, cap-refused codex routes (no real tie).
      { label: "condition and cap", fixture: sealedFixture({ others: "probe-program", routes: Object.fromEntries([
        ...CLAUDE_ROUTES.map((r) => [r, "unavailable:harness-sandbox-precedes-os"]), ...CODEX_ROUTES.map((r) => [r, cap])]) as Record<string, SealedRoute> }),
        rows: ["operator.live-spend-consent", HARNESS_TURN_PREREQUISITE] as ProvisioningItemId[] },
      // The same routes with a real tie for the OS-denial leg: an audit-blocked claude route against a cap-refused codex route,
      // each one actionable item; the canonical item list decides (the cap's), whatever the input order.
      { label: "audit and cap", fixture: sealedFixture({ others: "probe-program", detect: { "os.denial-audit": false }, routes: Object.fromEntries([
        ...CLAUDE_ROUTES.map((r) => [r, "unavailable:os.denial-audit"]), ...CODEX_ROUTES.map((r) => [r, cap])]) as Record<string, SealedRoute> }),
        rows: ["os.denial-audit", "operator.live-spend-consent", HARNESS_TURN_PREREQUISITE] as ProvisioningItemId[] },
    ];
    for (const { label, fixture, rows } of variants) {
      const context = verifiedGate3Context(fixture.summary, fixture.trusted);
      const routes = [...context.exercised.values()];
      expect({ label, exercised: routes.length }).toEqual({ label, exercised: 15 });
      // The fixture's own order, through W6-X's providers and the evaluator's collection.
      const collected = await collectGate3Legs(sealedContext(fixture), providersNamed(HARNESS_DEPENDENT), fixture.summary, fixture.trusted);
      for (const leg of collected) expect({ label, name: leg.name, prerequisites: leg.prerequisites }).toEqual({ label, name: leg.name, prerequisites: rows });
      // Every order of the five turn-bearing routes in their slots of the verified context (120 orders).
      const slots = routes.flatMap((route, index) => turnBearing.includes(route.probeId) ? [index] : []);
      expect(slots).toHaveLength(5);
      const byId = new Map(routes.map((route) => [route.probeId, route] as const));
      let orders = 0;
      for (const order of permutations(slots.map((slot) => routes[slot]!))) {
        const reordered = [...routes];
        slots.forEach((slot, i) => { reordered[slot] = order[i]!; });
        const permuted = gate3EvidenceContextOf({ revision: context.revision, declaration: fixture.snapshot.declaration, detection: fixture.snapshot.detection,
          routes: reordered.map((route) => ({ route: route.route, probeId: route.probeId, digest: route.digest, outcome: "exercised",
            subject: { driver: route.driver, model: route.model } })),
          harnessWorkerDenials: (id) => byId.get(id)?.harnessWorkerDenials === true, turnOutcome: (id) => byId.get(id)?.turnOutcome,
          modelFamilies: FIXTURE_RUNNER.modelFamilies! });
        for (const name of HARNESS_DEPENDENT) {
          expect({ label, order: orders, name, rows: gate3SelectionPrerequisites(name, permuted), spend: gate3TurnSpendWithheld(name, permuted) })
            .toEqual({ label, order: orders, name, rows, spend: true });
        }
        orders++;
      }
      expect({ label, orders }).toEqual({ label, orders: 120 });
    }
  }, 30_000);

  // Budget: 30 s, the floor for a case that does real work (over ten times the slowest plain run). Measured (ms), round 32 —
  // Windows: default 1140, limit 2 1146; WSL2 ext4: 402.
  test("round 32: the production entry accepts only the GATE-2 summary minted in this invocation; a historical summary is verified as what it is", async () => {
    // Two coherent same-revision GATE-2 runs, both with witnessed turns, and a durable reader that still holds the earlier run's
    // issuances beside this one's (TR-F03: the earlier summary is fully verifiable on its own).
    const previous = evaluatorFixture(undefined, { delivery: "none" });
    const current = evaluatorFixture();
    const durable: Gate3TrustedInputs = { ...current.trusted, issuanceOf: (digest) => previous.trusted.issuanceOf(digest) ?? current.trusted.issuanceOf(digest) };
    const replayed = verifiedGate3Context(previous.summary, durable);
    expect({ exercised: replayed.exercised.size, witnessed: [...replayed.exercised.values()].every((route) => route.harnessWorkerDenials === true) })
      .toEqual({ exercised: 15, witnessed: true });
    // This invocation's GATE-2 run minted the CURRENT summary: only that object verifies under the binding.
    const bound = await inThisInvocation(current.summary, current.trusted);
    const forged = Object.freeze({}) as Gate2InvocationBinding;
    expect(verifiedGate3Context(current.summary, bound).exercised.size).toBe(15);
    expect(verifiedGate3Context(previous.summary, { ...durable, invocation: bound.invocation }).exercised.size).toBe(0);
    expect(verifiedGate3Context(structuredClone(current.summary), bound).exercised.size).toBe(0);
    expect(verifiedGate3Context(current.summary, { ...current.trusted, invocation: forged }).exercised.size).toBe(0);
    // Through the production entry: the historical summary, a call with no binding and a forged binding start no paid work and
    // pass no leg; this invocation's summary reaches the paid path.
    const run = async (summary: Gate2Summary, trusted: Parameters<typeof runGate3>[3]) => {
      const counting = countingFactory();
      const ctx = contextOf({ provisioning: summary.provisioning, declaration: summary.declaration, revision: "r1", workRoot: R1_ROOT, daemonFactory: counting.factory });
      return { scopes: counting.scopes, result: await runGate3(ctx, providersNamed(HARNESS_DEPENDENT), summary, trusted) };
    };
    const refused: Array<[string, Gate2Summary, Parameters<typeof runGate3>[3]]> = [
      ["a historical same-revision summary", previous.summary, { ...durable, invocation: bound.invocation }],
      ["no binding at all (a caller outside the types)", current.summary, { ...current.trusted } as Parameters<typeof runGate3>[3]],
      ["a binding no GATE-2 run minted", current.summary, { ...current.trusted, invocation: forged }],
    ];
    for (const [label, summary, trusted] of refused) {
      const { scopes, result } = await run(summary, trusted);
      expect({ label, scopes }).toEqual({ label, scopes: [] });
      for (const name of HARNESS_DEPENDENT) expect({ label, name, passed: result.legs.find((l) => l.name === name)?.outcome === "pass" }).toEqual({ label, name, passed: false });
    }
    const live = await run(current.summary, bound);
    expect(live.scopes.some((scope) => scope.startsWith("writers-"))).toBe(true);
    // The standalone decision still verifies the historical summary as what it is (no binding), and not under this invocation's.
    const historical = { ...durable, artifact: previous.trusted.artifact };
    expect(evaluateGate3(previous.legs, previous.summary, historical).context.exercised.size).toBe(15);
    expect(evaluateGate3(previous.legs, previous.summary, { ...historical, invocation: bound.invocation }).context.exercised.size).toBe(0);
    // Finalize takes no binding: the historical run's own candidate bundle is still verified, and finalized, as what it is.
    const { independentVerification: _review, ...candidate } = previous.report;
    const validated = validateGateReportCandidate(candidate, previous.candidateEvidence);
    expect({ ok: validated.ok, errors: formatErrors(validated.errors) }).toEqual({ ok: true, errors: "no errors" });
    expect(phase1GateExit(candidate, { stage: "finalize", review: "accepted" }, previous.candidateEvidence)).toEqual({ exit: 0 });
    // The minted summary object changed in place after GATE-2 returned it is no longer the one minted: nothing is selected.
    const changed = evaluatorFixture();
    const changedBound = await inThisInvocation(changed.summary, changed.trusted);
    expect(verifiedGate3Context(changed.summary, changedBound).exercised.size).toBe(15);
    Object.assign(changed.summary.drivers["codex-exec"].routes[0]!, { reportPath: "changed" });
    expect(verifiedGate3Context(changed.summary, changedBound).exercised.size).toBe(0);
    const after = await run(changed.summary, changedBound);
    expect({ scopes: after.scopes, passed: after.result.legs.some((l) => HARNESS_DEPENDENT.includes(l.name) && l.outcome === "pass") })
      .toEqual({ scopes: [], passed: false });
  }, 30_000);

  // Budget: 30 s, the floor for a case that does real work (over ten times the slowest plain run). Measured (ms), round 32 —
  // Windows: default 710, limit 2 726; WSL2 ext4: 377.
  test("round 32: the retired step-level negatives return as mutations of the selected GATE-2 route, each refused before any dispatch beside a sound positive", async () => {
    const leg = "narrowed-grant-os-denial" as const;
    const selectedKey = OS_DENIAL_ROUTE.slice("gate-2/".length);
    // The sound positive: the OS-denial leg's route is the ONLY route with a witnessed turn, so it is the selected route.
    const sound = sealedFixture({ others: "probe-program", routes: { [selectedKey]: "strong" } });
    const selectedRow = (summary: Gate2Summary) => summary.drivers["codex-exec"].routes.find((row) => row.route === "exec")!;
    const soundProbe = selectedRow(sound.summary).report as ProbeReport;
    const verify = w6xLegVerifiers({ issuanceOf: sound.trusted.issuanceOf })[leg];
    const record = goodOsDenial(sound, "r1", {}, soundProbe);
    // Through the production entry with the external issuance reader: the leg's control reaches dispatch, or never does.
    const reach = async (summary: Gate2Summary, trusted: Omit<Gate3TrustedInputs, "artifact">) => {
      const counting = countingFactory();
      const ctx = contextOf({ provisioning: summary.provisioning, declaration: summary.declaration, revision: "r1", workRoot: R1_ROOT, daemonFactory: counting.factory });
      const providers = gate3LegProviders({ controlObservationOf: () => undefined }).filter((p) => p.name === leg);
      const result = await runGate3(ctx, providers, summary, await inThisInvocation(summary, trusted));
      return { scopes: counting.scopes, outcome: result.legs.find((l) => l.name === leg)!.outcome, context: verifiedGate3Context(summary, trusted) };
    };
    const positive = await reach(sound.summary, sound.trusted);
    expect(positive.context.exercised.get(OS_DENIAL_ROUTE)?.harnessWorkerDenials).toBe(true);
    expect(positive.scopes.some((scope) => scope.startsWith("os-denial-"))).toBe(true);
    expect(verify(record, { revision: "r1", leg, routes: [soundProbe] })).toBeUndefined();
    // The selected row's report bent after the launcher sealed it (its own stage and the boundary's copy alike).
    const bent = (patch: (stage: Record<string, unknown>) => void) => {
      const summary = structuredClone(sound.summary);
      const probe = selectedRow(summary).report as unknown as { bootstrap: { harnessStage: Record<string, unknown> };
        dimensions: { executionBoundary: { value: { harnessStage: unknown } } } };
      patch(probe.bootstrap.harnessStage);
      probe.dimensions.executionBoundary.value.harnessStage = structuredClone(probe.bootstrap.harnessStage);
      return { summary, probe: probe as unknown as ProbeReport };
    };
    // "A protocol handshake instead of a harness turn" and "a probe-program denial", now on the selected GATE-2 route.
    for (const [label, patch] of [
      ["a protocol handshake instead of a harness turn", (stage: Record<string, unknown>) => { stage["kind"] = "protocol-handshake"; }],
      ["a probe-program denial", (stage: Record<string, unknown>) => { stage["denialPerformer"] = "probe-program"; }],
    ] as const) {
      const { summary, probe } = bent(patch);
      expect({ label, problem: verify(record, { revision: "r1", leg, routes: [probe] }) })
        .toEqual({ label, problem: "the leg's verified confinement route carries no witnessed harness turn" });
      const refused = await reach(summary, sound.trusted);
      expect({ label, exercised: refused.context.exercised.size, scopes: refused.scopes, passed: refused.outcome === "pass" })
        .toEqual({ label, exercised: 0, scopes: [], passed: false });
    }
    // The same route HONESTLY sealed by the launcher as a protocol handshake whose denials the probe program performed: the
    // summary verifies, the route supplies no witnessed turn, the verifier refuses the record on it and the leg is withheld.
    const handshakeOnly = sealedFixture({ others: "probe-program" });
    const honest = await reach(handshakeOnly.summary, handshakeOnly.trusted);
    const honestProbe = selectedRow(handshakeOnly.summary).report as ProbeReport;
    expect({ exercised: honest.context.exercised.size, witnessed: honest.context.exercised.get(OS_DENIAL_ROUTE)?.harnessWorkerDenials })
      .toEqual({ exercised: 15, witnessed: false });
    expect(verify(goodOsDenial(handshakeOnly, "r1", {}, honestProbe), { revision: "r1", leg, routes: [honestProbe] }))
      .toBe("the leg's verified confinement route carries no witnessed harness turn");
    expect({ scopes: honest.scopes, outcome: honest.outcome }).toEqual({ scopes: [], outcome: "unsupported" });
    // The turn belongs to another route (the codex app-server route's witnessed probe in the selected row), or to another run
    // (this route's witnessed probe of an earlier run, or this probe read with an issuance naming another run).
    const strongWorld = evaluatorFixture();
    const otherRun = evaluatorFixture(undefined, { delivery: "none" });
    const otherRoute = strongWorld.probes.get("gate-2/codex-exec/app-server") as ProbeReport;
    expect(verify(record, { revision: "r1", leg, routes: [otherRoute] })).toBe("the OS-required step did not run on the leg's verified confinement route");
    const swapped = (probe: ProbeReport) => { const summary = structuredClone(sound.summary); (selectedRow(summary) as { report: unknown }).report = structuredClone(probe); return summary; };
    const owner = soundProbe.outcome === "exercised" ? soundProbe.launch!.workers[0]!.issuanceDigest : "";
    const foreignRun = { ...sound.trusted, issuanceOf: (digest: string) => {
      const issued = sound.trusted.issuanceOf(digest);
      return issued && digest === owner ? { ...issued, assignment: { ...issued.assignment, runId: "another-run" } } : issued;
    } };
    for (const [label, summary, trusted] of [
      ["the turn of another route", swapped(otherRoute), sound.trusted],
      ["the turn of another run", swapped(otherRun.probes.get(OS_DENIAL_ROUTE) as ProbeReport), sound.trusted],
      ["the turn read with an issuance of another run", sound.summary, foreignRun],
    ] as const) {
      const refused = await reach(summary, trusted);
      expect({ label, exercised: refused.context.exercised.size, scopes: refused.scopes, passed: refused.outcome === "pass" })
        .toEqual({ label, exercised: 0, scopes: [], passed: false });
    }
  }, 30_000);

  // Budget: 30 s, the floor for a case that does real work (over ten times the slowest plain run). Measured (ms), round 32 —
  // Windows: default 230, limit 2 230; WSL2 ext4: 231.
  test("round 32: a leg withheld by the cap after spent attempts names the cap, their count and outcomes; one refused before spending does not", async () => {
    const history: HarnessTurnSpentAttempts = { count: 2, attempts: [{ outcome: "failed:harness-turn-incomplete", actions: ["T2"] },
      { outcome: "failed:harness-turn-terminal-incomplete" }] };
    const after = sealedFixture({ others: "unavailable:operator.live-spend-consent", spentAttempts: history });
    const before = sealedFixture({ others: "unavailable:operator.live-spend-consent" });
    const items: ProvisioningItemId[] = ["operator.live-spend-consent", HARNESS_TURN_PREREQUISITE];
    const base = formatPrerequisiteReason(items);
    const told = " (cap reached after 2 spent attempts: failed:harness-turn-incomplete, failed:harness-turn-terminal-incomplete)";
    const rows = async (fixture: Fixture) => {
      const context = verifiedGate3Context(fixture.summary, fixture.trusted);
      const collected = await collectGate3Legs(sealedContext(fixture), providersNamed(HARNESS_DEPENDENT), fixture.summary, fixture.trusted);
      const aggregated = evaluateGate3(withPassingOthers(fixture, collected), fixture.summary, fixture.trusted).result;
      return { context, collected, aggregated };
    };
    const spent = await rows(after), unspent = await rows(before);
    expect(spent.context.exercised.get(OS_DENIAL_ROUTE)?.turnSpentAttempts).toEqual(history);
    expect(unspent.context.exercised.get(OS_DENIAL_ROUTE)?.turnSpentAttempts).toBeUndefined();
    for (const name of HARNESS_DEPENDENT) {
      const withHistory = spent.collected.find((l) => l.name === name)!, without = unspent.collected.find((l) => l.name === name)!;
      // Both withheld on the same items; the reason is the contract's, and only the capped-after-spending one names the history.
      expect({ name, outcome: withHistory.outcome, prerequisites: withHistory.prerequisites }).toEqual({ name, outcome: "unsupported", prerequisites: items });
      expect({ name, outcome: without.outcome, prerequisites: without.prerequisites }).toEqual({ name, outcome: "unsupported", prerequisites: items });
      expect({ name, reason: withHistory.reason }).toEqual({ name, reason: gate3TurnWithholdingReason(name, items, spent.context) });
      expect({ name, told: withHistory.reason!.startsWith(base) && withHistory.reason!.includes(told) }).toEqual({ name, told: true });
      expect({ name, reason: without.reason }).toEqual({ name, reason: base });
      expect({ name, alike: withHistory.reason === without.reason }).toEqual({ name, alike: false });
      // The contract's aggregation keeps exactly those reasons.
      expect(spent.aggregated.legs.find((l) => l.name === name)).toMatchObject({ outcome: "unsupported", reason: withHistory.reason });
      expect(unspent.aggregated.legs.find((l) => l.name === name)).toMatchObject({ outcome: "unsupported", reason: base });
    }
    expect({ spent: spent.aggregated.outcome, unspent: unspent.aggregated.outcome }).toEqual({ spent: "unsupported", unspent: "unsupported" });
  }, 30_000);

  // Budget: 30 s, over 3x the slowest measurement. Measured (ms), round 28 — Windows: alone 1862, 1192; beside a second full
  // run 1377, 1337; beside sixteen busy processes 4104, 2305. WSL2 ext4: alone 331; beside a second full run 476, 434; beside
  // sixteen busy processes 1039; round 29 — Windows: alone 908, 2635; beside a second full run 1348, 1405, 6143, 6137; beside
  // sixteen busy processes 8926, 3506. WSL2 ext4: alone 847; beside a second full run 953, 930; beside sixteen busy processes
  // 1455.
  test("os.denial-audit missing ALONE withholds every harness-dependent leg on exactly that item, even over a witnessed selection, at zero dispatch", async () => {
    const alone = sealedFixture({ detect: { "os.denial-audit": false } });
    const context = verifiedGate3Context(alone.summary, alone.trusted);
    expect([...context.exercised.values()].every((route) => route.harnessWorkerDenials === true)).toBe(true);
    const counting = countingFactory();
    const ctx = sealedContext(alone, counting.factory);
    const rows = await collectGate3Legs(ctx, providersNamed(HARNESS_DEPENDENT), alone.summary, alone.trusted);
    for (const leg of rows) {
      expect({ name: leg.name, outcome: leg.outcome, prerequisites: leg.prerequisites, reason: leg.reason })
        .toEqual({ name: leg.name, outcome: "unsupported", prerequisites: ["os.denial-audit"], reason: formatPrerequisiteReason(["os.denial-audit"]) });
      expect(gate3SelectionPrerequisites(leg.name, context)).toEqual(["os.denial-audit"]);
      expect(gate3TurnFailure(leg.name, context)).toBeUndefined();
    }
    expect(counting.scopes).toEqual([]);
    expect(evaluateGate3(withPassingOthers(alone, rows), alone.summary, alone.trusted).result.outcome).toBe("unsupported");
    // Without a verified binding nothing is selected, and the detected-missing turn item is still named: no
    // harness-dependent row claims that no prerequisite is missing.
    const unbound = countingFactory();
    const unboundRows = await collectLegs("GATE-3", providersNamed(HARNESS_DEPENDENT), sealedContext(alone, unbound.factory));
    for (const leg of unboundRows) {
      expect({ name: leg.name, outcome: leg.outcome, prerequisites: leg.prerequisites })
        .toEqual({ name: leg.name, outcome: "unsupported", prerequisites: ["os.denial-audit"] });
    }
    expect(unbound.scopes).toEqual([]);
    // The OS-only legs never name it and are reached.
    const osOnly = await osOnlyCalls(alone);
    expect(osOnly.calls).toEqual(["cross-run-denials", "git-admin-denied"]);
    for (const leg of osOnly.legs) expect(leg.prerequisites ?? []).toEqual([]);
    // The positive control: the same witnessed bundle with the audit item present reaches the paid path.
    const present = sealedFixture();
    const reached = countingFactory();
    await collectGate3Legs(sealedContext(present, reached.factory), providersNamed(HARNESS_DEPENDENT), present.summary, present.trusted);
    expect(reached.scopes.some((scope) => scope.startsWith("writers-"))).toBe(true);
    expect(reached.scopes.some((scope) => scope.startsWith("cross-model-"))).toBe(true);
  }, 30_000);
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

  // Budget: 75 s, over 3x the slowest measurement. Measured (ms), round 28 — Windows: alone 6492, 4514; beside a second full
  // run 5985, 5809; beside sixteen busy processes 14838, 9412. WSL2 ext4: alone 510; beside a second full run 573, 584; beside
  // sixteen busy processes 3212; round 29 — Windows: alone 4442, 11013; beside a second full run 4112, 4116, 19341, 19016;
  // beside sixteen busy processes 22360, 24946. WSL2 ext4: alone 1190; beside a second full run 1354, 1655; beside sixteen busy
  // processes 2160. The integration unit saw it exceed the 5000 default under load on Windows.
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
  }, 75_000);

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

  // Budget: 30 s, over 3x the slowest measurement. Measured (ms), round 28 — Windows: alone 2803, 2880; beside a second full
  // run 2665, 2714; beside sixteen busy processes 6321, 4152. WSL2 ext4: alone 378; beside a second full run 387, 382; beside
  // sixteen busy processes 2243; round 29 — Windows: alone 1709, 5077; beside a second full run 1792, 1857, 9114, 8980; beside
  // sixteen busy processes 9440, 9594. WSL2 ext4: alone 1052; beside a second full run 1069, 1106; beside sixteen busy
  // processes 1442.
  test.if(LIVE)("the OS-denial control offline through the REAL supervisor and the REAL launcher (offline backends): only the witnessed harness turn is missing", async () => {
    // On every host the fixture's creator offers the native before-resume token inspection, so the step is
    // admitted. Its bootstrap double observes a registered NO-model exercise (a protocol handshake by the
    // probe program), never a harness turn: a GATE-3 step never asks for one (round 31 reads the witnessed turn
    // from the leg's verified GATE-2 route), so the step record itself is complete and only that route's turn,
    // which offline does not exist, is missing.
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
    expect(durable(record.issuances[0]!)?.harnessTurnRequested).toBeUndefined();
    expect(record.observation?.harnessStage).toMatchObject({ denialPerformer: "probe-program" });
    expect(record.observation?.harnessStage?.turn).toBeUndefined();
    expect(osDenialViolations(record, durable)).toEqual([]);
    // The rig's own layout, read back from the OS: the root stayed protected, inherited nothing
    // and allows only the administrative principals and the supervisor's account.
    expect(prepared).toHaveLength(1);
    if (process.platform === "win32") {
      expect(registryLayout(prepared[0]!)).toEqual({ protected: true, inherited: 0,
        allows: [SYSTEM_SID, ADMINISTRATORS_SID, windowsApi().currentUserSid().toUpperCase()].sort() });
    }
  }, 30_000);

  // Budget: 25 s, over 3x the slowest measurement. Measured (ms), round 28 — Windows: alone 2153, 1872; beside a second full
  // run 2184, 2061; beside sixteen busy processes 5217, 3323. WSL2 ext4: alone 259; beside a second full run 310, 304; beside
  // sixteen busy processes 1443; round 29 — Windows: alone 1488, 3911; beside a second full run 1505, 1498, 7450, 7495; beside
  // sixteen busy processes 7343, 7590. WSL2 ext4: alone 818; beside a second full run 990, 1091; beside sixteen busy processes
  // 985.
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
  }, 25_000);

  // Budget: 25 s, over 3x the slowest measurement. Measured (ms), round 28 — Windows: alone 2288, 1829; beside a second full
  // run 1909, 2058; beside sixteen busy processes 5806, 3132. WSL2 ext4: alone 256; beside a second full run 287, 309; beside
  // sixteen busy processes 1579; round 29 — Windows: alone 1481, 3781; beside a second full run 1636, 1624, 7443, 7330; beside
  // sixteen busy processes 7384, 7912. WSL2 ext4: alone 785; beside a second full run 914, 945; beside sixteen busy processes
  // 1321.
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
  }, 25_000);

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
  function passFixture(delivery?: HookDelivery) {
    const fixture = evaluatorFixture(undefined, delivery ? { delivery } : {});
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

  // Budget: 30 s, the floor for a case that does real work (over ten times the slowest plain run). Measured (ms), round 31 —
  // Windows: default 173, limit 2 151; WSL2 ext4: 188.
  test.if(LIVE)("round 31: every real leg passes on routes of each of the three hook deliveries; the OS-denial leg reads its witnessed turn from the verified GATE-2 route", () => {
    const leg = "narrowed-grant-os-denial" as const;
    for (const delivery of ["subprocess", "in-process", "none"] as const) {
      const { fixture, legs } = passFixture(delivery);
      const result = decide(fixture, legs);
      expect({ delivery, notPassing: result.legs.filter((l) => l.outcome !== "pass") }).toEqual({ delivery, notPassing: [] });
      expect({ delivery, gate: result.outcome }).toEqual({ delivery, gate: "pass" });
      // The leg's confinement route: witnessed OS denials under every delivery; a hook process only under `subprocess`,
      // and the OS-denial leg claims none.
      const probe = osDenialProbe(fixture);
      expect({ delivery, os: hasHarnessWorkerDenials(probe), hook: hasWitnessedHarnessHookProcess(probe) }).toEqual({ delivery, os: true, hook: delivery === "subprocess" });
      const verify = w6xLegVerifiers({ issuanceOf: fixture.trusted.issuanceOf })[leg];
      expect({ delivery, problem: verify(goodOsDenial(fixture, "r1"), { revision: "r1", leg, routes: [probe] }) }).toEqual({ delivery, problem: undefined });
    }
    // A weaker GATE-2 route (probe-program denials, no turn) supplies no witnessed turn: the verifier refuses the same record by name.
    const limited = evaluatorFixture(undefined, { staged: [OS_DENIAL_ROUTE.slice("gate-2/".length)] });
    const weak = osDenialProbe(limited);
    expect(weak.probeId).toBe(OS_DENIAL_ROUTE);
    expect(hasHarnessWorkerDenials(weak)).toBe(false);
    const verify = w6xLegVerifiers({ issuanceOf: limited.trusted.issuanceOf })[leg];
    expect(verify(goodOsDenial(limited, "r1"), { revision: "r1", leg, routes: [weak] })).toBe("the leg's verified confinement route carries no witnessed harness turn");
  }, 30_000);

  // Budget: 30 s, the floor for a case that does real work (over ten times the slowest plain run). Measured (ms), round 32 —
  // Windows: default 94, limit 2 90; WSL2 ext4: 90.
  test.if(LIVE)("round 32: the OS-denial step is bound to the selected route's harness, not to a launch mode two routes share", () => {
    const leg = "narrowed-grant-os-denial" as const;
    const refusal = "the OS-required step does not match the registered exercise and argv of the selected route's harness";
    // Two shipped routes share the launch mode stream-json (claude-cli and agy-cli) with different registered exercises.
    expect(registryExercise("stream-json", "claude").id).not.toBe(registryExercise("stream-json", "agy").id);
    // The fixture's witnessed route relabelled as each shared-mode route's verified GATE-2 probe (its production mode).
    const fixture = evaluatorFixture();
    const relabel = (driver: string, harness: string): ProbeReport => {
      const probe = structuredClone(osDenialProbe(fixture)) as unknown as { subject: Record<string, unknown>;
        bootstrap: { harnessStage: Record<string, unknown> }; dimensions: { executionBoundary: { value: { harnessStage: unknown } } } };
      probe.subject = { ...probe.subject, driver, harness, mode: "stream-json" };
      probe.bootstrap.harnessStage.route = "stream-json";
      probe.dimensions.executionBoundary.value.harnessStage = structuredClone(probe.bootstrap.harnessStage);
      return probe as unknown as ProbeReport;
    };
    const claude = relabel("claude-cli", "claude"), agy = relabel("agy-cli", "agy");
    expect({ claude: hasHarnessWorkerDenials(claude), agy: hasHarnessWorkerDenials(agy) }).toEqual({ claude: true, agy: true });
    const verify = w6xLegVerifiers({ issuanceOf: fixture.trusted.issuanceOf })[leg];
    const at = (route: ProbeReport) => ({ revision: "r1", leg, routes: [route] });
    // Each route's own step passes on its own witnessed turn.
    expect(verify(goodOsDenial(fixture, "r1", {}, claude), at(claude))).toBeUndefined();
    expect(verify(goodOsDenial(fixture, "r1", {}, agy), at(agy))).toBeUndefined();
    // The reviewer's case: a step that ran on the agy route, claiming claude's witnessed turn, is refused by name — and so are claude's
    // exercise with agy's argv digest, and the reverse claim.
    expect(verify(goodOsDenial(fixture, "r1", { stepHarness: "agy" }, claude), at(claude))).toBe(refusal);
    expect(verify(goodOsDenial(fixture, "r1", { stepArgvHarness: "agy" }, claude), at(claude))).toBe(refusal);
    expect(verify(goodOsDenial(fixture, "r1", { stepHarness: "claude" }, agy), at(agy))).toBe(refusal);
    // The verdicts are the contract's own check.
    const stage = (record: OsDenialRecord) => record.observation?.harnessStage;
    expect(gate3StepHarnessError(stage(goodOsDenial(fixture, "r1", { stepHarness: "agy" }, claude)), { mode: "stream-json", harness: "claude" })).toBe(refusal);
    expect(gate3StepHarnessError(stage(goodOsDenial(fixture, "r1", {}, claude)), { mode: "stream-json", harness: "claude" })).toBeUndefined();
    // Through the contract's aggregation on the fixture's own OS-denial route (codex-exec/exec): its own step passes, a step carrying
    // no registered exercise of that route's harness fails the leg by name.
    const { fixture: pass, legs } = passFixture();
    expect(legOf(decide(pass, legs), leg).outcome).toBe("pass");
    install(pass, legs, leg, goodOsDenial(pass, "r1", { stepHarness: "agy" }));
    expect(legOf(decide(pass, legs), leg)).toMatchObject({ outcome: "fail", reason: expect.stringContaining(refusal) });
  }, 30_000);

  // Budget: 55 s, over 3x the slowest measurement. Measured (ms), round 28 — Windows: alone 2286, 1795; beside a second full
  // run 1808, 1783; beside sixteen busy processes 10146, 5179. WSL2 ext4: alone 1868; beside a second full run 2535, 2501;
  // beside sixteen busy processes 3770; round 29 — Windows: alone 1725, 9257; beside a second full run 1839, 1862, 17418,
  // 17992; beside sixteen busy processes 14535, 14958. WSL2 ext4: alone 4187; beside a second full run 3417, 4139; beside
  // sixteen busy processes 5568.
  test.if(LIVE)("the live OS-denial record: only the matching launcher-bound observation and the refused tool-policy twin pass", () => {
    const negatives: Array<[string, OsDenialChange, string]> = [
      ["an observation the launcher did not bind", { observationNotBound: true }, "not the one the launcher bound"],
      ["an issuance with no bound observation", { nullDigest: true }, "not the one the launcher bound"],
      // Round 31: the step's own launch never asks for a turn and carries no turn evidence (the turn is the GATE-2 route's).
      ["the step's launch asking for a harness turn", { stepAsked: true }, "asked for a harness turn, which a GATE-3 step never does"],
      ["the step's launch carrying a sealed harness-worker turn", { stepTurnStage: true }, "carries harness-turn evidence"],
      ["the step's launch carrying a weaker stage's turn outcome", { stepTurnOutcome: true }, "carries harness-turn evidence"],
      ["a bootstrap stage on another route", { turnOtherRoute: true }, "selected route's image"],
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
  }, 55_000);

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

  // Budget: 45 s, over 3x the slowest measurement. Measured (ms), round 28 — Windows: alone 1897, 1542; beside a second full
  // run 1643, 1633; beside sixteen busy processes 8172, 3645. WSL2 ext4: alone 1494; beside a second full run 1811, 1808;
  // beside sixteen busy processes 3630; round 29 — Windows: alone 1399, 5128; beside a second full run 1429, 1450, 10960,
  // 10771; beside sixteen busy processes 13397, 10750. WSL2 ext4: alone 3655; beside a second full run 2912, 4485; beside
  // sixteen busy processes 3575.
  test.if(LIVE)("a pass with ANY real leg not passing is rejected (withheld -> unsupported, failed -> fail)", () => {
    for (const name of W6X_REAL_LEGS) {
      const { fixture, legs } = passFixture();
      legs[legs.findIndex((l) => l.name === name)] = { name, kind: "real", outcome: "fail", reason: "the mechanism failed" };
      expect(decide(fixture, legs).outcome).toBe("fail");
      const { fixture: f2, legs: l2 } = passFixture();
      l2[l2.findIndex((l) => l.name === name)] = { name, kind: "real", outcome: "unsupported", prerequisites: ["os.worker-sids"] };
      expect(decide(f2, l2).outcome).not.toBe("pass");
    }
  }, 45_000);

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

  // Budget: 10 s, over 3x the slowest measurement. Measured (ms), round 28 — Windows: alone 305, 229; beside a second full run
  // 261, 256; beside sixteen busy processes 1079, 490. WSL2 ext4: alone 221; beside a second full run 252, 236; beside sixteen
  // busy processes 316; round 29 — Windows: alone 216, 820; beside a second full run 214, 217, 848, 591; beside sixteen busy
  // processes 2081, 2553. WSL2 ext4: alone 303; beside a second full run 432, 760; beside sixteen busy processes 1023.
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
  }, 10_000);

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

  // Budget: 10 s, over 3x the slowest measurement. Measured (ms), round 28 — Windows: alone 396, 328; beside a second full run
  // 333, 336; beside sixteen busy processes 876, 716. WSL2 ext4: alone 302; beside a second full run 337, 326; beside sixteen
  // busy processes 436; round 29 — Windows: alone 251, 257; beside a second full run 304, 307, 256, 254; beside sixteen busy
  // processes 2605, 1869. WSL2 ext4: alone 851; beside a second full run 440, 823; beside sixteen busy processes 836.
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
  }, 10_000);

  // Budget: 15 s, over 3x the slowest measurement. Measured (ms), round 28 — Windows: alone 624, 514; beside a second full run
  // 616, 606; beside sixteen busy processes 1805, 1379. WSL2 ext4: alone 474; beside a second full run 551, 547; beside sixteen
  // busy processes 907; round 29 — Windows: alone 464, 1695; beside a second full run 531, 532, 2128, 1799; beside sixteen busy
  // processes 4459, 4264. WSL2 ext4: alone 1149; beside a second full run 1661, 1038; beside sixteen busy processes 2289.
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
  }, 15_000);

  // Budget: 10 s, over 3x the slowest measurement. Measured (ms), round 28 — Windows: alone 276, 261; beside a second full run
  // 297, 291; beside sixteen busy processes 803, 671. WSL2 ext4: alone 206; beside a second full run 280, 298; beside sixteen
  // busy processes 939; round 29 — Windows: alone 239, 889; beside a second full run 241, 269, 550, 1282; beside sixteen busy
  // processes 2410, 2329. WSL2 ext4: alone 739; beside a second full run 402, 477; beside sixteen busy processes 717.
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
  }, 10_000);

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

  // Budget: 60 s, over 3x the slowest measurement. Measured (ms), round 28 — Windows: alone 2617, 2235; beside a second full
  // run 2447, 2467; beside sixteen busy processes 9555, 8211. WSL2 ext4: alone 2081; beside a second full run 2785, 2673;
  // beside sixteen busy processes 3807; round 29 — Windows: alone 1945, 5881; beside a second full run 2064, 2092, 4230, 7095;
  // beside sixteen busy processes 14295, 18628. WSL2 ext4: alone 5573; beside a second full run 5603, 4187; beside sixteen busy
  // processes 5344.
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
  }, 60_000);

  // Budget: 60 s, over 3x the slowest measurement. Measured (ms), round 28 — Windows: alone 2191, 1969; beside a second full
  // run 2413, 2289; beside sixteen busy processes 8563, 3075. WSL2 ext4: alone 2085; beside a second full run 2328, 2342;
  // beside sixteen busy processes 3940; round 29 — Windows: alone 1689, 3824; beside a second full run 1749, 1802, 5970, 5536;
  // beside sixteen busy processes 12481, 19680. WSL2 ext4: alone 3047; beside a second full run 3352, 4523; beside sixteen busy
  // processes 5459.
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
  }, 60_000);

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
