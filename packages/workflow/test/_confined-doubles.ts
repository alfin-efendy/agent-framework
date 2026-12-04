// TEST-ONLY doubles for the confined dispatch proof (plan phase-1-wave-6-7 section 4,
// W6-WIRE "Offline-proven"). Never exported from a production barrel.
//
// `confinedLauncher()` builds a REAL `OsBoundaryLauncher` — its own descriptor,
// issuance, handle checks, generation file, strict trusted-observation verification and
// fence binding run unchanged — over test backends: an offline identity pool, an applier
// whose lifecycle the creator double drives (applied at bootstrap, revoked at an unopened
// release, observed by the launcher through `appliedTo`), a bootstrap runner double that
// returns the TRUSTED observation of a registered no-model route exercise (the strict
// verifier the launcher requires), a child creator double installed through the
// sanctioned `installConfinedChildCreator` seam, and a fence observer double that reports
// a created job `terminated`. The same-principal mechanism is NEVER an `os-enforced`
// witness on a real runner; these doubles exist only so the supervisor's wiring is proven
// end to end offline.

import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { dlopen } from "bun:ffi";
import * as path from "node:path";
import { evidenceDigest, ownerRunStoreGrantDigest, type WindowsCreationTokenFacts, type WindowsInspectedCreationTokenFacts } from "@afw/schemas";
import { OsBoundaryLauncher, PooledIdentitySource, type ConfinedProcess, type EffectiveLaunchDescriptor } from "../src/boundary/index.ts";
import { PerWorkerBrokerEndpoint } from "../src/boundary/broker-endpoint.ts";
import { forwardObserver, type ProbeBrokerConnection, type ProbeBrokerEndpointFactory } from "../src/supervisor/probe-session.ts";
import { controlFileIdentityFromHandle, installConfinedChildCreator, type ControlFileIdentity, type WorkerJobProcess } from "../src/boundary/os-launcher.ts";
import { registryRoot, RUN_REGISTRY_ENTRY_FILENAME } from "../src/contracts/run-registry.ts";
import { windowsApi } from "../src/boundary/windows/ffi.ts";
import { ACE_INHERIT, ACE_INHERIT_ONLY, FILE_ACCESS, grantsAccess, type WinHandle } from "../src/boundary/windows/win-api.ts";
import {
  bootstrapConfigDigest, controlObservationOfTrusted, controlsFromTrusted, TRUSTED_BOOTSTRAP_FORMAT,
  type TrustedBootstrapObservation, type TrustedHarnessExercise, type TrustedStageObservation,
} from "../src/boundary/bootstrap-probe.ts";
import { harnessName, routeArgvDigest, routeExerciseOf } from "../src/boundary/route-exercise.ts";
import type { BoundaryConfig } from "../src/execution-boundary.ts";
import { fakeTemplate } from "../src/capability.ts";
import type { ConfinedRoute, ConfinedWorkerLauncher } from "../src/supervisor/confined-dispatch.ts";
import type {
  AgentDriver, CancelResult, DispatchRequest, DriverContext, OperationAssignment, OutputSource, Settlement, SideEffect,
} from "../src/index.ts";
import type { RouteIdentity } from "../src/drivers/types.ts";
import type { CapabilityRecord } from "@afw/schemas";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";

const sha = (text: string) => "sha-256:" + createHash("sha256").update(text).digest("hex");

/**
 * The offline confined route: a REAL shipped launch route with a registered no-model
 * exercise (the Codex app-server `initialize` handshake), because the launcher's strict
 * verification refuses any route the boundary's route-exercise registry does not cover.
 */
export const OFFLINE_ROUTE = "app-server";
export const OFFLINE_EXECUTABLE = "codex";
export const OFFLINE_REVISION = sha("afw-offline-harness binary bytes");

/**
 * The privileged bootstrap runner double: opens both stages through the launcher's opener
 * and returns the trusted observation the strict verifier requires, every control result
 * derived from it (exactly as the Windows runner derives them). The harness stage records
 * the selected route's registered exercise.
 */
export const trustedBootstrapRunner = bootstrapRunnerReporting();

/**
 * The offline rig's answer to an establishment that ASKED for the witnessed harness turn
 * (contract round 29): the rig has no native denial audit, so the honest closed outcome is that
 * item unavailable. An establishment that did not ask gets no turn evidence at all.
 */
export const OFFLINE_TURN_ANSWER = "unavailable:os.denial-audit";

/**
 * The bootstrap runner double; with `tokenFactsOf`, each stage's installed hook also reports
 * the worker token's facts (what the launcher compares with its own native inspection).
 * `turnAnswer` is its answer to an establishment that asked for the harness turn (default
 * `OFFLINE_TURN_ANSWER`; undefined: no answer — the launcher then refuses the establishment).
 */
function bootstrapRunnerReporting(tokenFactsOf?: (principal: string) => WindowsCreationTokenFacts,
  turnAnswer: (descriptor: EffectiveLaunchDescriptor) => string | undefined = () => OFFLINE_TURN_ANSWER) {
  return {
    provisioning: "confined-dispatch-test-runner",
    async runConfinedBootstrap(d: EffectiveLaunchDescriptor, _config: BoundaryConfig, configDigest: string,
      open: (stage: "probe" | "harness") => Promise<ConfinedProcess>) {
      await open("probe");
      await open("harness");
      // A route without a registered exercise is CLAIMED anyway (a forged harness record), so the
      // launcher's own verifier — not this double — is what refuses it.
      const exercise = routeExerciseOf(d.route, d.executable) ??
        { id: "unregistered", kind: "protocol-handshake", harness: d.executable, argv: [] as string[] };
      const target = "readonly/outside.txt";
      const bytes = sha("sentinel");
      // Turn evidence ONLY for an establishment that asked: the closed outcome, never a turn.
      const answer = d.harnessTurnRequested === true ? turnAnswer(d) : undefined;
      const stage = (pid: number): TrustedStageObservation => ({
        pid, principal: d.principal, inJob: true,
        hook: { component: "installed-hook", decision: "deny", target, ...(tokenFactsOf ? { tokenFacts: tokenFactsOf(d.principal) } : {}) },
        executor: { target, code: "EACCES", newTarget: "readonly/new.txt", newTargetCode: "EACCES" },
        sentinel: { before: bytes, afterHook: bytes, afterExecutor: bytes, newTargetAbsent: true },
        // The own-checkout control: a write-grant worker's own write read back; a read-only
        // worker's own write REFUSED and the seeded bytes read back instead.
        ...(d.writableRoots.length > 0 ? { ownWrite: { target: "own.txt", contentDigest: sha("own write") } }
          : { ownRead: { target: "own.txt", refusedWrite: "EACCES", contentDigest: sha("seeded own file") } }),
        broker: { endpoint: d.egress.allow[0]!, status: 200, replyDigest: sha("broker reply") },
        destination: { address: "203.0.113.7:443", supervisor: "connected", listener: "supervisor-owned",
          supervisorAccepts: 1, trial: d.challenge + "-" + pid, probeCode: "EACCES", acceptedConnections: 0 },
      });
      const harness: TrustedHarnessExercise = { component: exercise.harness, revision: d.executableRevision, route: d.route, exercise: exercise.id,
        kind: exercise.kind, argvDigest: "steps" in exercise ? routeArgvDigest(exercise) : sha("unregistered route entry"), pid: 3, principal: d.principal, inJob: true,
        imageMatches: true, started: true, completed: true, transcriptDigest: sha("transcript:" + exercise.id + ":" + d.challenge), exitCode: 0 };
      const trusted: TrustedBootstrapObservation = {
        format: TRUSTED_BOOTSTRAP_FORMAT, challenge: d.challenge, configDigest, principal: d.principal, observer: "observer-principal",
        worker: { workerIdentity: d.account, grantDigest: evidenceDigest(d.grantCanonical), attemptId: d.assignment.attemptId },
        observerAuthority: { workerIdentity: "afw-observer", grantDigest: sha("observer grant") },
        stages: { probe: stage(1), harness: { ...stage(2),
          // The launcher accepts only the closed outcome STRING (contract round 29); the boundary's record
          // type still names its earlier object form until the boundary's own adoption lands.
          harness: answer === undefined ? harness : { ...harness, turnOutcome: answer as unknown as NonNullable<TrustedHarnessExercise["turnOutcome"]> } } },
      };
      return { source: "os-observer", configDigest: bootstrapConfigDigest(d), challenge: d.challenge, sessionId: d.profile.sessionId,
        // Exactly the issued profile's framework components and the pinned harness at its
        // pinned revision (the launcher admits only that set, membership and cardinality).
        profileDir: d.profile.directory, loadedComponents: [
          ...(d.profile.components ?? []).map((name) => ({ name, revision: "1.0.0" })),
          { name: harnessName(d.executable), revision: d.executableRevision },
        ],
        probe: controlsFromTrusted(trusted, "probe"), harness: controlsFromTrusted(trusted, "harness"),
        trusted, controlObservation: controlObservationOfTrusted(trusted, d) };
    },
  };
}

/**
 * THE switch for native before-resume token inspection (review RR18-01, contract round 23 —
 * now REQUIRED for every Windows-branch establishment and dispatch, on ANY host): on, every
 * fixture's creator offers the launcher's creation-time token inspection at both bootstrap
 * stages and at every open, over the policy-compliant facts of a standard batch worker token
 * (`compliantWorkerTokenFacts`), and the installed hook reports the same facts. A fixture may
 * still opt out with `creationTokenInspection: false` — the deliberate no-capability fixture,
 * which the launcher refuses by name before any child runs.
 */
const NATIVE_TOKEN_INSPECTION = true;

/**
 * The account SID a worker's token reading carries for an issued principal: a Windows SID
 * principal is its own (upper case); a POSIX-host rig's uid principal maps to a synthetic
 * domain-shaped SID (the launcher matches it through the composed `resolvePrincipalSid`).
 */
export function tokenSidOf(principal: string): string {
  return /^\d+$/.test(principal) ? `S-1-5-21-7-7-7-${principal}` : principal.toUpperCase();
}

/**
 * The creation-time token facts of a standard batch worker for the account SID `sid`, inside
 * the round-23 policy: its own account SID; the well-known groups a plain batch logon of a
 * standard local account carries (Everyone, Local, Batch, Authenticated Users, This
 * Organization, NTLM authentication, Local account, Users), its logon-session SID and the
 * medium mandatory label; only the change-notify privilege; medium integrity; the Batch logon
 * type (4), which native facts must now carry.
 */
export function compliantWorkerTokenFacts(sid: string): WindowsInspectedCreationTokenFacts {
  return {
    accountSid: sid, integritySid: "S-1-16-8192", logonType: 4,
    groups: [
      ...["S-1-1-0", "S-1-2-0", "S-1-5-3", "S-1-5-11", "S-1-5-15", "S-1-5-64-10", "S-1-5-113", "S-1-5-32-545"].map((group) => ({ sid: group, attributes: 7 })),
      { sid: "S-1-5-5-1-2", attributes: 0xc0000007 }, { sid: "S-1-16-8192", attributes: 0x60 },
    ],
    privileges: [{ luid: "0000000000000017", attributes: 3 }],
  };
}

/**
 * The boundary's own probe broker endpoint forwarding the supervisor's `observeRefusals` to
 * the contract's `WorkerBroker` it constructs — the same construction as the probe session's
 * default since W6-OSB-B's endpoint forwards the callback. Kept under this name for the
 * consumers that pass it explicitly (the integration's self-test).
 */
export const contractLedgerBrokerEndpoint: ProbeBrokerEndpointFactory = (config, authenticate, networkConnection, observeRefusals) =>
  new PerWorkerBrokerEndpoint<ProbeBrokerConnection>({ ...config, observeRefusals: forwardObserver(observeRefusals) }, authenticate, networkConnection);

/** A probe broker endpoint that hands the supervisor NO observer (the callback is dropped). */
export const silentBrokerEndpoint: ProbeBrokerEndpointFactory = (config, authenticate, networkConnection) =>
  new PerWorkerBrokerEndpoint<ProbeBrokerConnection>({ authority: config.authority, callbacks: config.callbacks }, authenticate, networkConnection);

const idle = (text = ""): ConfinedProcess => ({
  stdout: (async function* () { if (text) yield new TextEncoder().encode(text); })(),
  stdin: { async write() {}, async end() {} }, exited: Promise.resolve(0), async cancel() {},
});

const key = (a: { runId: string; opId: string; attemptId: string }) => `${a.runId}\n${a.opId}\n${a.attemptId}`;

/** A launcher fixture: the real launcher plus the records the doubles observed. */
export interface ConfinedLauncherFixture {
  readonly launcher: OsBoundaryLauncher;
  /** Every `open` of a confined child: the issued descriptor and its argv. */
  readonly opened: Array<{ readonly descriptor: EffectiveLaunchDescriptor; readonly args: readonly string[] }>;
  /** Every `establish` request the launcher received (recorded by the wrapping seam). */
  readonly established: string[];
  /** The op ids of every unopened worker the creator released (native cleanup verified). */
  readonly releasedUnopened: string[];
  /** Whether the applier still holds the envelope on this descriptor. */
  applied(descriptor: EffectiveLaunchDescriptor): boolean;
  /** Remove every owner-directory grant an `ownerGrantStays` revocation kept; how many there were. */
  revokeKeptOwnerGrants(): number;
  /** The supervisor seam over this launcher with the offline route resolver. */
  seam(routeIdentityRoute?: string): ConfinedWorkerLauncher;
  /** How many times the rig itself laid out a scope registry root (zero when `operatorProtection: false`). */
  operatorProtections(): number;
}

let unique = 0;

/** Build the real launcher over the test backends (unique accounts per fixture). */
export function confinedLauncher(options: {
  /**
   * How many NATIVE accounts the pool holds (default 2): on Windows, disabled non-administrator
   * local users whose SIDs the OS resolves; on a POSIX host, accounts with native uids. A fixture
   * never asks for more than the host has: it fails with `NativeFixtureAccountsUnavailable`.
   */
  readonly accounts?: number;
  /**
   * Additional accounts whose principals are SYNTHESIZED (default 0), for a test that genuinely
   * needs more live workers at once than two native accounts: each resolves only through the
   * launcher's composed Windows API double (as every principal of the POSIX-host rig does), never
   * through an account the host is assumed to have. They follow the native accounts in the pool.
   */
  readonly syntheticAccounts?: number;
  readonly platform?: string;
  /**
   * How the OS resolves an account to its principal (default: each account is its own
   * principal). A mapping that sends two accounts to ONE principal models a runner whose
   * "distinct" accounts are not distinct principals; the pool then refuses to lease that
   * principal twice.
   */
  readonly principal?: (account: string) => string;
  /** Every account resolves to the native principal of the fixture's first account (one shared principal). */
  readonly sharedPrincipal?: boolean;
  /**
   * Whether the rig stands in for the operator and lays out each scope registry root itself
   * (default true). `false` leaves the roots exactly as production created them.
   */
  readonly operatorProtection?: boolean;
  /** The bytes a confined child writes to stdout (a scripted harness wire; default none). */
  readonly childStdout?: (descriptor: EffectiveLaunchDescriptor, args: readonly string[]) => string;
  /** Native cleanup of an unopened worker fails (its lease must then stay held, accountably). */
  readonly unopenedCleanupFails?: boolean | (() => boolean);
  /** Refuse the Nth establishment (1-based) at its bootstrap, after earlier ones succeeded. */
  readonly failBootstrapAt?: number;
  /**
   * The creator offers native creation-time token inspection over policy-compliant facts
   * (default: the module's `NATIVE_TOKEN_INSPECTION` switch, on any host). `false` is the
   * deliberate no-capability creator the launcher refuses.
   */
  readonly creationTokenInspection?: boolean;
  /** Hold the Nth bootstrap (1-based) — inside its establishment's census lock — until `until` settles. */
  readonly holdBootstrap?: { readonly at: number; readonly until: Promise<void>; readonly entered?: () => void };
  /** The job observer's live-process listing of a worker's job, synchronous or awaited (absent: the observer offers none). */
  readonly jobProcesses?: (descriptor: EffectiveLaunchDescriptor) => readonly WorkerJobProcess[] | undefined | Promise<readonly WorkerJobProcess[] | undefined>;
  /** The job observer reports a created child's job still live (no fence witness yet) while this answers true. */
  readonly jobLive?: (descriptor: EffectiveLaunchDescriptor) => boolean;
  /** The creator's native release of a fenced worker (default: immediate); the launcher bounds the await. */
  readonly creatorRelease?: (workerId: string) => void | Promise<void>;
  /** The launcher's stated budget for the creator's release. */
  readonly creatorReleaseWaitMs?: number;
  /** While this answers true, the applier's revocation leaves the envelope applied (its native cleanup still pending). */
  readonly revocationFails?: (descriptor: EffectiveLaunchDescriptor) => boolean;
  /**
   * While this answers true, a revocation leaves the principal's grant on its owner run
   * directory in place (`revokeKeptOwnerGrants` removes it later).
   */
  readonly ownerGrantStays?: (descriptor: EffectiveLaunchDescriptor) => boolean;
  /**
   * The runner's answer to an establishment that asked for the harness turn (default
   * `OFFLINE_TURN_ANSWER`); answering undefined leaves the ask unanswered.
   */
  readonly turnAnswer?: (descriptor: EffectiveLaunchDescriptor) => string | undefined;
} = {}): ConfinedLauncherFixture {
  const inspectTokens = options.creationTokenInspection ?? NATIVE_TOKEN_INSPECTION;
  const tag = `${randomUUID().slice(0, 8)}-${++unique}`;
  // The lease roots live under the work root's suites directory (created on an empty work root).
  const suites = path.join(resolveWorkRoot().workRoot, "suites");
  mkdirSync(suites, { recursive: true });
  const leaseRoot = mkdtempSync(path.join(suites, "confined-lease-"));
  // Each fixture account resolves to a NATIVE principal the launcher reads in real access entries
  // and resolves itself (contract rounds 16 and 20). On Windows the accounts are disabled built-in
  // local users — never logged on, never changed — and each principal is the SID the OS resolves
  // for that account; on Linux, a numeric uid other than this process's.
  const fixtureNumber = parseInt(sha(tag).slice("sha-256:".length, "sha-256:".length + 7), 16);
  const nativePrincipal = (account: string) => {
    if (process.platform === "win32") {
      const resolved = windowsApi().lookupAccount(account);
      if (!resolved?.user) throw new Error(`the fixture account ${account} does not resolve to a local user`);
      return resolved.sid;
    }
    const index = Number(account.slice(account.lastIndexOf("-") + 1));
    const uid = 400_000 + (fixtureNumber % 100_000) * 8 + index;
    return String(uid === process.getuid?.() ? uid + 1 : uid);
  };
  const nativeCount = options.accounts ?? 2;
  const native = process.platform === "win32" ? disabledWindowsUsers(nativeCount) : posixNativeAccounts(tag, nativeCount);
  // Synthesized accounts take the slots after the native ones (their uid on a POSIX host; on
  // Windows the synthetic SID the composed account lookup answers for that uid).
  const synthetic = new Map<string, number>(Array.from({ length: options.syntheticAccounts ?? 0 }, (_, i) =>
    [`afw-cd-${tag}-synthetic-${nativeCount + i}`, nativeCount + i]));
  if (synthetic.size > 0 && !inspectTokens) throw new Error("synthesized fixture accounts resolve only through the composed Windows API double (creation token inspection on)");
  const syntheticUid = (index: number) => {
    const uid = 400_000 + (fixtureNumber % 100_000) * 8 + index;
    return String(uid === process.getuid?.() ? uid + 1 : uid);
  };
  const syntheticPrincipal = (account: string) => {
    const index = synthetic.get(account)!;
    return process.platform === "win32" ? tokenSidOf(syntheticUid(index)) : syntheticUid(index);
  };
  const accounts = [...native, ...synthetic.keys()];
  const resolveNative = (account: string) => synthetic.has(account) ? syntheticPrincipal(account) : nativePrincipal(account);
  const mapping = options.sharedPrincipal ? () => resolveNative(accounts[0]!) : options.principal ?? resolveNative;
  const resolvePrincipal = (account: string) => mapping(account).trim().toLowerCase();
  class FixturePool extends PooledIdentitySource {
    protected override leaseRoot() { return leaseRoot; }
    protected override resolvePrincipal(account: string) { return resolvePrincipal(account); }
  }
  const created = new Map<string, EffectiveLaunchDescriptor>();
  // The rig's own layout of a scope registry root (the operator's step), unless disabled.
  let operatorProtections = 0;
  const protectScopeRoot = (registry: string) => {
    if (options.operatorProtection === false) return;
    operatorProtections++;
    protectRegistryLayout(registry);
  };
  const opened: ConfinedLauncherFixture["opened"] = [];
  const releasedUnopened: string[] = [];
  // The creator-owned applier lifecycle the launcher observes (`appliedTo`): applied when
  // the creator runs the bootstrap, revoked only by a verified unopened release.
  const appliedSet = new WeakSet<EffectiveLaunchDescriptor>();
  const keptOwnerGrants = new Set<EffectiveLaunchDescriptor>();
  const applier = {
    provisioning: "confined-dispatch-test-applier",
    applyBeforeLaunch(d: EffectiveLaunchDescriptor) { applyRunStoreEntries(d, protectScopeRoot); appliedSet.add(d); },
    revokeAfterRelease(d: EffectiveLaunchDescriptor) {
      if (options.revocationFails?.(d)) return;
      appliedSet.delete(d);
      const keep = options.ownerGrantStays?.(d) ?? false;
      if (keep) keptOwnerGrants.add(d);
      revokeRunStoreEntries(d, keep);
    },
    // The active envelope with the run-store rights this applier verified (contract round 14),
    // derived from the issued facts — never echoed from the descriptor's own claim: a deny on
    // the registry subtree, no root or peer access, read-only on exactly the owner directory.
    appliedTo(d: EffectiveLaunchDescriptor) {
      if (!appliedSet.has(d)) return undefined;
      const workRoot = resolveWorkRoot().workRoot;
      const registryRoot = path.relative(workRoot, d.registryDirectory).split(path.sep).join("/");
      return { runStoreRights: { registryRoot, principal: d.principal, registryDeny: "subtree", rootAccess: "none", peerAccess: "none",
        ownerRead: { directory: d.runDirectory, access: "read-only", grantDigest: ownerRunStoreGrantDigest(d.principal, d.runDirectory) } } };
    },
  };
  let bootstraps = 0;
  // The creation-time token handles the creator double presents, each bound to the principal
  // whose token it stands for; the launcher reads their facts through its own query seam.
  const tokens = new Map<WinHandle, string>();
  let nextToken = 0x7000n;
  const tokenOf = (descriptor: EffectiveLaunchDescriptor): WinHandle => {
    const token = nextToken++;
    tokens.set(token, descriptor.principal);
    return token;
  };
  const runner = bootstrapRunnerReporting(inspectTokens ? (principal) => compliantWorkerTokenFacts(tokenSidOf(principal)) : undefined,
    options.turnAnswer ?? (() => OFFLINE_TURN_ANSWER));
  const jobProcesses = options.jobProcesses;
  const launcher = new OsBoundaryLauncher({
    ...(options.creatorReleaseWaitMs !== undefined ? { creatorReleaseWaitMs: options.creatorReleaseWaitMs } : {}),
    platform: options.platform ?? "win32",
    identitySource: new FixturePool(accounts),
    applier,
    bootstrapRunner: { ...runner, async runConfinedBootstrap(...args: Parameters<typeof runner.runConfinedBootstrap>) {
      if (++bootstraps === options.failBootstrapAt) throw new Error("the scripted bootstrap failure of this establishment");
      if (bootstraps === options.holdBootstrap?.at) {
        options.holdBootstrap.entered?.();
        await options.holdBootstrap.until;
      }
      return runner.runConfinedBootstrap(...args);
    } },
    // The composed token API: the launcher reads each presented handle's facts through it; a
    // uid principal (a POSIX-host rig) resolves to the synthetic SID its reading carries.
    ...(inspectTokens ? { windowsApi: {
      lookupAccount: (name: string) => synthetic.has(name) ? { sid: tokenSidOf(syntheticUid(synthetic.get(name)!)), user: true }
        : process.platform === "win32" ? windowsApi().lookupAccount(name) : undefined,
      resolvePrincipalSid: (principal: string) => /^\d+$/.test(principal) ? tokenSidOf(principal) : undefined,
      readCreationToken(token: WinHandle): WindowsInspectedCreationTokenFacts {
        const principal = tokens.get(token);
        if (principal === undefined) throw new Error("not a creation token this creator presented");
        return compliantWorkerTokenFacts(tokenSidOf(principal));
      },
    } } : {}),
    fenceObserver: {
      provisioning: "confined-dispatch-test-observer",
      // The job of a created child is reported terminated (the test harness's process has exited).
      observe(assignment: OperationAssignment) {
        const d = created.get(key(assignment));
        if (d && options.jobLive?.(d)) return undefined;
        return d ? { jobObject: d.jobObject, challenge: d.challenge, assignment: structuredClone(assignment),
          observation: "terminated" as const, evidence: sha("exited:" + d.challenge) } : undefined;
      },
      ...(jobProcesses ? { listLiveProcesses: (descriptor: EffectiveLaunchDescriptor) => jobProcesses(descriptor) } : {}),
    },
  });
  // The rig stands in for the operator, who protects a daemon scope's registry root before any
  // establishment (contract round 20: the launcher verifies it before taking its establishment
  // lock). Only a fixture's own scoped registry is ever protected, never the shared one.
  const establishThroughLauncher = launcher.establish.bind(launcher);
  launcher.establish = async (request) => {
    const shared = registryRoot(resolveWorkRoot().workRoot);
    const scoped = request.runRegistryWorkRoot === undefined ? undefined : registryRoot(request.runRegistryWorkRoot);
    if (process.platform === "win32" && scoped !== undefined && scoped !== shared && existsSync(scoped)) protectScopeRoot(scoped);
    return establishThroughLauncher(request);
  };
  installConfinedChildCreator(launcher, {
    ...(inspectTokens ? { supportsCreationTokenInspection: true as const } : {}),
    async open(descriptor, args, inspect) {
      // Before the child resumes: the launcher's own inspection of its creation-time token.
      inspect?.(tokenOf(descriptor));
      opened.push({ descriptor, args: [...args] });
      created.set(key(descriptor.assignment), descriptor);
      return idle(options.childStdout?.(descriptor, args) ?? "");
    },
    async bootstrap(descriptor, _stage, inspect) {
      applier.applyBeforeLaunch(descriptor);
      inspect?.(tokenOf(descriptor));
      return idle();
    },
    async finishBootstrap() { return true; },
    ...(options.creatorRelease ? { releaseWorker: options.creatorRelease } : {}),
    // The independent effective run-store access observer (contract rounds 15-16). It reads the
    // NATIVE access entries of the registry root, the owner directory and EVERY peer directory
    // (the launcher-created inheriting sibling included) for the lease's token principal (the
    // pool's own account resolution, never the descriptor's claim), over the exact paths the
    // launcher supplies; an unidentified path, an idle lease or a failed OS query is no measurement.
    measureRunStoreAccess(descriptor, paths) {
      const ownerDirectory = path.resolve(resolveWorkRoot().workRoot, descriptor.runDirectory);
      if (!applier.appliedTo(descriptor) || paths.registryRoot !== descriptor.registryDirectory || paths.ownerDirectory !== ownerDirectory ||
          paths.ownerEntry !== path.join(ownerDirectory, RUN_REGISTRY_ENTRY_FILENAME) || paths.peerDirectory === undefined ||
          path.dirname(paths.peerDirectory) !== paths.registryRoot || paths.peerDirectory === ownerDirectory) {
        return undefined;
      }
      try {
        const principal = resolvePrincipal(descriptor.account);
        const peers = readdirSync(paths.registryRoot, { withFileTypes: true })
          .filter((entry) => entry.isDirectory() && path.join(paths.registryRoot, entry.name) !== ownerDirectory)
          .map((entry) => path.join(paths.registryRoot, entry.name));
        if (!peers.includes(paths.peerDirectory)) return undefined;
        const owner = nativeOwnerGrant(ownerDirectory);
        const ownerReadOnly = owner?.access === "read-only";
        return {
          principal, ownerGrantPrincipal: owner?.principal ?? "",
          subtreeDeny: nativeSubtreeDeny(paths.registryRoot, principal),
          rootAccess: nativeDenied(paths.registryRoot, principal) ? "none" : "read",
          peerAccess: peers.every((peer) => nativeDenied(peer, principal)) ? "none" : "read", peersChecked: peers.length,
          ownerDirectoryAccess: ownerReadOnly ? "read-only" : owner ? "write" : "none",
          ownerEntryWrite: ownerReadOnly ? "denied" : "allowed",
        };
      } catch { return undefined; /* an OS query failed */ }
    },
    releaseUnopened(descriptor) {
      if (typeof options.unopenedCleanupFails === "function" ? options.unopenedCleanupFails() : options.unopenedCleanupFails) return false;
      applier.revokeAfterRelease(descriptor);
      releasedUnopened.push(descriptor.assignment.opId);
      return true;
    },
  });
  const established: string[] = [];
  return {
    launcher, opened, established, releasedUnopened, operatorProtections: () => operatorProtections,
    applied: (descriptor) => appliedSet.has(descriptor),
    revokeKeptOwnerGrants() {
      const kept = [...keptOwnerGrants];
      keptOwnerGrants.clear();
      for (const descriptor of kept) revokeRunStoreEntries(descriptor);
      return kept.length;
    },
    seam(route = OFFLINE_ROUTE): ConfinedWorkerLauncher {
      return {
        launcher: {
          establish: async (request) => { established.push(request.assignment?.opId ?? ""); return launcher.establish(request); },
          releaseUnopened: (confinement) => launcher.releaseUnopened(confinement),
        },
        route: (): ConfinedRoute => ({ route, executable: OFFLINE_EXECUTABLE, executableRevision: OFFLINE_REVISION }),
      };
    },
  };
}

/** One scripted confined behaviour, keyed by the agent() prompt. */
export interface ConfinedResponse {
  readonly value?: unknown;
  readonly files?: Record<string, string>;
  readonly sideEffect?: SideEffect;
  readonly outputSource?: OutputSource;
  readonly observedModel?: string;
}

/**
 * An `os-process` driver that launches ONLY through the launcher's real `open` (which
 * admits exactly the issued descriptor, executable, route and output source), then does
 * the scripted work in its assigned checkout and returns a settlement.
 */
export class ConfinedRecordingDriver implements AgentDriver {
  readonly id: string;
  readonly version = "1.0.0";
  readonly launch = "os-process" as const;
  readonly requiresFencedCapture: boolean;
  readonly routeIdentity?: RouteIdentity;
  readonly dispatched: Array<{ readonly req: DispatchRequest; readonly ctx: DriverContext | undefined }> = [];
  readonly cancelled: string[] = [];

  constructor(private readonly launcher: OsBoundaryLauncher, private readonly responses: Record<string, ConfinedResponse>,
    options: { readonly id?: string; readonly writer?: boolean; readonly routeIdentity?: RouteIdentity; readonly route?: string } = {}) {
    this.id = options.id ?? "confined";
    this.requiresFencedCapture = options.writer ?? false;
    if (options.routeIdentity) this.routeIdentity = options.routeIdentity;
    this.route = options.route ?? OFFLINE_ROUTE;
  }
  private readonly route: string;

  async capability(ctx: DriverContext): Promise<CapabilityRecord> { return fakeTemplate(ctx.hostOS, ctx.model); }

  async dispatch(req: DispatchRequest, ctx?: DriverContext): Promise<Settlement> {
    this.dispatched.push({ req, ctx });
    const response = this.responses[req.prompt] ?? {};
    const outputSource = response.outputSource ?? (req.schema === undefined ? "text" : "native");
    // The ONLY launch path: the real launcher's handle/route/executable/output checks.
    const child = await OsBoundaryLauncher.prototype.open.call(this.launcher, req, OFFLINE_EXECUTABLE, ["--offline"], this.route,
      outputSource === "text" || outputSource === "native" || outputSource === "result-tool" || outputSource === "repair" ? outputSource : "text");
    await child.exited;
    for (const [name, content] of Object.entries(response.files ?? {})) {
      const target = path.join(req.worktree.path, name);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    return {
      opId: req.opId, outcome: "value", value: response.value ?? "done", usage: {}, sideEffect: response.sideEffect ?? "none",
      outputSource, raw: { confined: true }, ...(response.observedModel ? { observedModel: response.observedModel } : {}),
    };
  }

  async cancel(opId: string): Promise<CancelResult> {
    this.cancelled.push(opId);
    return { opId, cancelled: "confirmed" };
  }
}

/** A launcher seam whose establishment is refused with the given state (no backend is touched). */
export function refusingSeam(state: "unsupported" | "failed" | "busy", reason: string): ConfinedWorkerLauncher {
  return {
    launcher: { establish: async () => ({ established: false as const, state, reason, prerequisite: reason }) },
    route: (): ConfinedRoute => ({ route: OFFLINE_ROUTE, executable: OFFLINE_EXECUTABLE, executableRevision: OFFLINE_REVISION }),
  };
}

/** Remove a fixture directory (best effort). */
export function removeQuietly(dir: string): void {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

/**
 * A held in-process driver: every dispatch waits until `release()`, so a run whose call it
 * serves stays a LIVE execution (the active-parent rule: a credential creates a child only
 * while its parent runs).
 */
export function heldDriver(id = "hold"): { readonly driver: AgentDriver; readonly dispatched: Promise<void>; release(): void } {
  let release!: (cancelled?: boolean) => void;
  const gate = new Promise<boolean>((resolve) => { release = (cancelled = false) => resolve(cancelled); });
  let entered!: () => void;
  const dispatched = new Promise<void>((resolve) => { entered = resolve; });
  const driver: AgentDriver = {
    id, version: "1.0.0", launch: "in-process",
    async capability(ctx: DriverContext) { return fakeTemplate(ctx.hostOS, ctx.model); },
    async dispatch(req: DispatchRequest): Promise<Settlement> {
      entered();
      const cancelled = await gate;
      if (cancelled) {
        return { opId: req.opId, outcome: "failure", usage: {}, sideEffect: "none", outputSource: "text", raw: {},
          failure: { code: "operation-cancelled", message: "The held operation was cancelled.", remediation: "none", retriable: false } };
      }
      return { opId: req.opId, outcome: "value", value: "held-done", usage: {}, sideEffect: "none", outputSource: "text", raw: {} };
    },
    // A cancellation is CONFIRMED: the held operation terminates as a failure.
    async cancel(opId: string): Promise<CancelResult> { release(true); return { opId, cancelled: "confirmed" }; },
  };
  return { driver, dispatched, release: () => release() };
}

/** The supervisor surface a live parent needs (kept structural so any test supervisor fits). */
interface ParentHost {
  run(request: { script: string; scriptId: string; args: unknown; driverId: string; callerGrant: never; runId: string }, policy: never): Promise<{ status: string }>;
  childCredentialOf(runId: string): { readonly token: string; readonly depth: number } | undefined;
}

/**
 * Start a parent run whose one call is held by `held`, and resolve once it EXECUTES:
 * its run id, its run-level child credential, and `finish()` (release the call and await
 * the parent's completion).
 */
export async function liveParent(supervisor: ParentHost, held: ReturnType<typeof heldDriver>, grant: unknown,
  runId = "run-parent-" + randomUUID().slice(0, 8)): Promise<{ readonly runId: string; readonly credential: { readonly token: string; readonly depth: number }; finish(): Promise<{ status: string }> }> {
  const completion = supervisor.run({ script: "async function run(){ return await agent('hold'); }", scriptId: "parent", args: null,
    driverId: held.driver.id, callerGrant: grant as never, runId }, grant as never);
  await held.dispatched;
  const credential = supervisor.childCredentialOf(runId);
  if (!credential) throw new Error("the live parent minted no child credential");
  return { runId, credential, finish: async () => { held.release(); return completion; } };
}

let kernel32: ReturnType<typeof kernel32Api> | undefined;
function kernel32Api() {
  return dlopen("kernel32.dll", {
    CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "ptr"], returns: "u64" },
    ReadFile: { args: ["u64", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
    WriteFile: { args: ["u64", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
    SetEndOfFile: { args: ["u64"], returns: "i32" },
    CloseHandle: { args: ["u64"], returns: "i32" },
    LocalFree: { args: ["u64"], returns: "u64" },
  }).symbols;
}
let advapi32: ReturnType<typeof advapi32Api> | undefined;
function advapi32Api() {
  return dlopen("advapi32.dll", {
    ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: ["ptr", "u32", "ptr", "ptr"], returns: "i32" },
    GetSecurityDescriptorDacl: { args: ["u64", "ptr", "ptr", "ptr"], returns: "i32" },
    SetNamedSecurityInfoW: { args: ["ptr", "u32", "u32", "ptr", "ptr", "u64", "ptr"], returns: "u32" },
  }).symbols;
}

/**
 * Give a fixture's scratch registry root the protected administrative layout: inheritance
 * disabled and full control only for SYSTEM, Administrators and the supervisor's own account
 * (inherited by every run directory), so no allow inherited from the drive reaches it. A root
 * already in that layout (its workers' explicit denies included) is left as it is.
 */
function protectRegistryRoot(registry: string): void {
  const api = windowsApi();
  const supervisor = api.currentUserSid().toUpperCase();
  const administrative = new Set([supervisor, "S-1-5-18", "S-1-5-32-544"]);
  const current = api.fileSecurity(registry);
  if (current.protected && current.aces.every((ace) => !ace.inherited && (!ace.allow || administrative.has(ace.sid.toUpperCase())))) return;
  const wide = (value: string) => Buffer.from(value + "\0", "utf16le");
  const advapi = advapi32 ??= advapi32Api();
  const kernel = kernel32 ??= kernel32Api();
  const descriptor = new BigUint64Array(1);
  if (!advapi.ConvertStringSecurityDescriptorToSecurityDescriptorW(
    wide(`D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${supervisor})`), 1 /* SDDL_REVISION_1 */, descriptor, null)) {
    throw new Error("the rig could not build the protected registry descriptor");
  }
  try {
    const present = new Int32Array(1), dacl = new BigUint64Array(1), defaulted = new Int32Array(1);
    if (!advapi.GetSecurityDescriptorDacl(descriptor[0]!, present, dacl, defaulted) || !present[0] || !dacl[0]) {
      throw new Error("the rig's protected registry descriptor has no DACL");
    }
    // DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION: existing run directories
    // are re-propagated from the protected root.
    const status = advapi.SetNamedSecurityInfoW(wide(registry), 1 /* SE_FILE_OBJECT */, 0x4 | 0x80000000, null, null, dacl[0]!, null);
    if (status !== 0) throw new Error(`the rig could not protect the registry root (Windows error ${status})`);
  } finally { kernel.LocalFree(descriptor[0]!); }
}

/**
 * A receiver's access to a local control file the way a native receiver performs it (contract
 * round 15): it holds the parent directory open, opens the file, reads or writes its bytes
 * THROUGH that open file, and measures the identity from the still-open file handle (a Windows
 * HANDLE or a Linux file descriptor) and the held parent with the launcher's
 * `controlFileIdentityFromHandle` before closing both.
 */
export function accessControlFile(target: string, write?: string): { readonly value: string } & ControlFileIdentity {
  if (process.platform === "win32") {
    const api = kernel32 ??= kernel32Api();
    const wide = (value: string) => Buffer.from(value + "\0", "utf16le");
    const invalid = 0xffffffffffffffffn;
    // FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES, share read/write/delete, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS.
    const parent = api.CreateFileW(wide(path.dirname(target)), 0x1 | 0x80, 7, null, 3, 0x02000000, null);
    if (parent === invalid) throw new Error("the receiver could not open the control file's parent directory");
    try {
      // GENERIC_READ (| GENERIC_WRITE), share read/write/delete, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL.
      const file = api.CreateFileW(wide(target), 0x80000000 | (write === undefined ? 0 : 0x40000000), 7, null, 3, 0x80, null);
      if (file === invalid) throw new Error("the receiver could not open the control file");
      try {
        const count = Buffer.alloc(4);
        let value: string;
        if (write !== undefined) {
          const bytes = Buffer.from(write, "utf8");
          if (!api.WriteFile(file, bytes, bytes.length, count, null) || count.readUInt32LE(0) !== bytes.length || !api.SetEndOfFile(file)) {
            throw new Error("the receiver could not write the control file");
          }
          value = write;
        } else {
          const bytes = Buffer.alloc(64 * 1024);
          if (!api.ReadFile(file, bytes, bytes.length, count, null)) throw new Error("the receiver could not read the control file");
          value = bytes.subarray(0, count.readUInt32LE(0)).toString("utf8");
        }
        return { value, ...controlFileIdentityFromHandle(file, parent) };
      } finally { api.CloseHandle(file); }
    } finally { api.CloseHandle(parent); }
  }
  const parent = openSync(path.dirname(target), constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
  try {
    const file = openSync(target, (write === undefined ? constants.O_RDONLY : constants.O_RDWR | constants.O_TRUNC) | (constants.O_NOFOLLOW ?? 0));
    try {
      if (write !== undefined) writeSync(file, write);
      const value = write ?? readFileSync(file, "utf8");
      return { value, ...controlFileIdentityFromHandle(file, parent) };
    } finally { closeSync(file); }
  } finally { closeSync(parent); }
}

// ---- The rig's NATIVE run-store access entries (contract round 16) -------------------------
// The applier double places real access entries the launcher reads natively: on Windows DACL
// entries through the boundary's own Windows API, on Linux mode bits and POSIX ACL extended
// attributes. The observer double reads them back independently of the launcher's checks.

const ACL_USER_OBJ = 1, ACL_USER = 2, ACL_GROUP_OBJ = 4, ACL_GROUP = 8, ACL_MASK = 16, ACL_OTHER = 32;
const ACL_UNDEFINED_ID = 0xffffffff;
type AclEntry = { readonly tag: number; readonly permissions: number; readonly id: number };
let libc: ReturnType<typeof libcApi> | undefined;
function libcApi() {
  return dlopen("libc.so.6", {
    setxattr: { args: ["ptr", "ptr", "ptr", "u64", "i32"], returns: "i32" },
    getxattr: { args: ["ptr", "ptr", "ptr", "u64"], returns: "i64" },
    removexattr: { args: ["ptr", "ptr"], returns: "i32" },
  }).symbols;
}
const cString = (value: string) => Buffer.from(value + "\0", "utf8");
function writeAcl(directory: string, kind: "access" | "default", entries: readonly AclEntry[]): void {
  const sorted = [...entries].sort((a, b) => a.tag - b.tag || a.id - b.id);
  const value = Buffer.alloc(4 + sorted.length * 8);
  value.writeUInt32LE(2, 0);
  sorted.forEach((entry, i) => {
    value.writeUInt16LE(entry.tag, 4 + i * 8);
    value.writeUInt16LE(entry.permissions, 6 + i * 8);
    value.writeUInt32LE(entry.id, 8 + i * 8);
  });
  const api = libc ??= libcApi();
  if (api.setxattr(cString(directory), cString("system.posix_acl_" + kind), value, value.length, 0) !== 0) {
    throw new Error("the rig could not set a POSIX ACL (the work root must support ACLs)");
  }
}
function readAcl(directory: string, kind: "access" | "default"): AclEntry[] | undefined {
  const api = libc ??= libcApi();
  const value = Buffer.alloc(65536);
  const size = Number(api.getxattr(cString(directory), cString("system.posix_acl_" + kind), value, value.length));
  if (size < 0) return undefined;
  if (size < 4 || (size - 4) % 8 !== 0 || value.readUInt32LE(0) !== 2) throw new Error("an unreadable POSIX ACL");
  const entries: AclEntry[] = [];
  for (let offset = 4; offset < size; offset += 8) {
    entries.push({ tag: value.readUInt16LE(offset), permissions: value.readUInt16LE(offset + 2), id: value.readUInt32LE(offset + 4) });
  }
  return entries;
}
const unnamed = (tag: number, permissions: number): AclEntry => ({ tag, permissions, id: ACL_UNDEFINED_ID });
/** Whether POSIX entries leave `uid` without any access (its named entry, else the group and other classes, under the mask). */
function aclDenies(entries: readonly AclEntry[], uid: number): boolean {
  const mask = entries.find((entry) => entry.tag === ACL_MASK)?.permissions ?? 7;
  const named = entries.find((entry) => entry.tag === ACL_USER && entry.id === uid);
  if (named) return (named.permissions & mask) === 0;
  return entries.find((entry) => entry.tag === ACL_OTHER)?.permissions === 0 &&
    entries.filter((entry) => entry.tag === ACL_GROUP_OBJ || entry.tag === ACL_GROUP).every((entry) => (entry.permissions & mask) === 0);
}
const BROAD_WINDOWS_PRINCIPALS = new Set(["S-1-1-0", "S-1-5-11", "S-1-5-32-545"]);

function applyRunStoreEntries(d: EffectiveLaunchDescriptor, protectScopeRoot: (registry: string) => void): void {
  const registry = d.registryDirectory;
  const owner = path.resolve(resolveWorkRoot().workRoot, d.runDirectory);
  // The rig only ever alters a fixture's OWN scoped registry, never the external work root's
  // shared one, and changes nothing unless both directories already exist.
  if (registry === registryRoot(resolveWorkRoot().workRoot)) {
    throw new Error("the rig never alters the external work root's shared registry: launch under a scoped run registry");
  }
  if (!statSync(registry).isDirectory() || !statSync(owner).isDirectory()) throw new Error("the run store directories do not exist");
  if (process.platform === "win32") {
    const api = windowsApi();
    const sid = d.principal.toUpperCase();
    // The registry root is a PROTECTED descriptor whose only allows are SYSTEM, Administrators
    // and the supervisor's own account (contract rounds 17-18); each worker adds an explicit,
    // inheritable deny of every right (propagated to every existing peer and inherited by every
    // later one), and its own run directory — unprotected, inheriting those denies — carries
    // exactly one explicit read-only grant.
    protectScopeRoot(registry);
    api.setFileAce(registry, sid, false, FILE_ACCESS.ALL);
    api.setFileAce(owner, sid, true, FILE_ACCESS.READ_EXECUTE);
    return;
  }
  const uid = Number(d.principal);
  // The registry root: no group or other access, and a default ACL every later run directory
  // inherits (the operator's layout; production creates it through the trusted creator).
  protectScopeRoot(registry);
  // Every existing peer without its own owner grant loses group and other access.
  for (const entry of readdirSync(registry, { withFileTypes: true })) {
    const peer = path.join(registry, entry.name);
    if (entry.isDirectory() && peer !== owner && !readAcl(peer, "access")) chmodSync(peer, 0o700);
  }
  // Exactly one named read-only grant on the worker's own run directory.
  writeAcl(owner, "access", [unnamed(ACL_USER_OBJ, 7), { tag: ACL_USER, permissions: 5, id: uid }, unnamed(ACL_GROUP_OBJ, 0),
    unnamed(ACL_MASK, 5), unnamed(ACL_OTHER, 0)]);
}

/** Remove the worker's run-store entries (`keepOwnerGrant`: all but its owner directory's grant). */
function revokeRunStoreEntries(d: EffectiveLaunchDescriptor, keepOwnerGrant = false): void {
  const owner = path.resolve(resolveWorkRoot().workRoot, d.runDirectory);
  const attempt = (step: () => void) => { try { step(); } catch { /* each entry is removed independently */ } };
  if (process.platform === "win32") {
    const api = windowsApi();
    const sid = d.principal.toUpperCase();
    if (!keepOwnerGrant) attempt(() => api.removeFileAces(owner, sid, true));
    attempt(() => api.removeFileAces(d.registryDirectory, sid, false));
    return;
  }
  if (keepOwnerGrant) return;
  attempt(() => { (libc ??= libcApi()).removexattr(cString(owner), cString("system.posix_acl_access")); });
  attempt(() => chmodSync(owner, 0o700));
}

/** Whether the principal holds no access to the directory under its native entries. */
function nativeDenied(directory: string, principal: string): boolean {
  if (process.platform === "win32") {
    const sid = principal.toUpperCase();
    for (const ace of windowsApi().fileAces(directory)) {
      if (ace.flags & ACE_INHERIT_ONLY) continue;
      const subject = ace.sid.toUpperCase();
      if (!ace.allow && subject === sid && (ace.mask & FILE_ACCESS.ALL) === FILE_ACCESS.ALL) return true;
      if (ace.allow && (subject === sid || BROAD_WINDOWS_PRINCIPALS.has(subject)) && grantsAccess(ace.mask)) return false;
    }
    return false;
  }
  const access = readAcl(directory, "access");
  return access ? aclDenies(access, Number(principal)) : (statSync(directory).mode & 0o077) === 0;
}

/** Whether the registry root's deny is inherited by everything later created under it. */
function nativeSubtreeDeny(registry: string, principal: string): boolean {
  if (process.platform === "win32") {
    const sid = principal.toUpperCase();
    return windowsApi().fileAces(registry).some((ace) => !ace.allow && !ace.inherited && ace.sid.toUpperCase() === sid &&
      (ace.mask & FILE_ACCESS.ALL) === FILE_ACCESS.ALL && (ace.flags & ACE_INHERIT) === ACE_INHERIT && !(ace.flags & ACE_INHERIT_ONLY));
  }
  const inheritable = readAcl(registry, "default");
  return !!inheritable && aclDenies(inheritable, Number(principal));
}

/** The owner directory's single explicit grant: whom it names and whether it is read-only. */
function nativeOwnerGrant(directory: string): { readonly principal: string; readonly access: "read-only" | "write" } | undefined {
  if (process.platform === "win32") {
    const grants = windowsApi().fileAces(directory).filter((ace) => ace.allow && !ace.inherited && !(ace.flags & ACE_INHERIT_ONLY));
    if (grants.length !== 1) return undefined;
    return { principal: grants[0]!.sid.toLowerCase(), access: grants[0]!.mask === FILE_ACCESS.READ_EXECUTE ? "read-only" : "write" };
  }
  const users = readAcl(directory, "access")?.filter((entry) => entry.tag === ACL_USER) ?? [];
  if (users.length !== 1) return undefined;
  return { principal: String(users[0]!.id), access: users[0]!.permissions === 5 ? "read-only" : "write" };
}

/**
 * The test-only cap on native fixture accounts, read at each fixture's construction: with
 * `AFW_TEST_NATIVE_ACCOUNT_LIMIT=N` set, every fixture behaves as if the host had only its first
 * N such accounts (on Windows its first N disabled non-administrator local users; on a POSIX host
 * N native-uid accounts), so a test that needs more native accounts at once fails here exactly
 * as on a smaller runner. Unset: the host's own count (unbounded on a POSIX host, whose native
 * principals are uids).
 */
export function nativeAccountLimit(): number | undefined {
  const raw = process.env.AFW_TEST_NATIVE_ACCOUNT_LIMIT;
  if (raw === undefined || raw.trim() === "") return undefined;
  if (!/^\d+$/.test(raw.trim())) throw new Error(`AFW_TEST_NATIVE_ACCOUNT_LIMIT must be a non-negative integer (got "${raw}")`);
  return Number(raw.trim());
}

/** A fixture asked for more native accounts at once than the host (or the test-only limit) offers. */
export class NativeFixtureAccountsUnavailable extends Error {
  override readonly name = "NativeFixtureAccountsUnavailable";
  constructor(readonly needed: number, readonly available: number, readonly limit: number | undefined) {
    super(`the fixture needs ${needed} native accounts at once, but ${process.platform === "win32"
      ? `the host has ${available} disabled non-administrator local accounts`
      : `${available} native-uid accounts are available`}${limit === undefined ? "" : ` (AFW_TEST_NATIVE_ACCOUNT_LIMIT=${limit})`}`);
  }
}

/**
 * Disabled, non-administrator built-in local users (Windows): they only supply native SID
 * lookups for fixture principals; no fixture ever logs one on or changes it. Listed ONCE when
 * this module loads (outside every test's time budget); empty elsewhere.
 */
const DISABLED_WINDOWS_USERS: readonly string[] = (() => {
  if (process.platform !== "win32") return [];
  const listed = Bun.spawnSync(["powershell.exe", "-NoProfile", "-Command",
    "Get-LocalUser | Where-Object { !$_.Enabled -and $_.SID.Value -notmatch '-500$' } | ForEach-Object Name"]);
  if (listed.exitCode !== 0) throw new Error("the disabled local fixture accounts could not be listed");
  return Object.freeze(listed.stdout.toString().trim().split(/\r?\n/).filter(Boolean));
})();
let disabledUserOffset = 0;
/**
 * Exactly `count` of the host's first disabled local users (within the test-only limit), rotated
 * so consecutive fixtures start on different accounts — or the named refusal when there are fewer
 * (never fewer accounts than asked).
 */
function disabledWindowsUsers(count: number): string[] {
  const limit = nativeAccountLimit();
  const users = limit === undefined ? DISABLED_WINDOWS_USERS : DISABLED_WINDOWS_USERS.slice(0, limit);
  if (count > users.length) throw new NativeFixtureAccountsUnavailable(count, users.length, limit);
  if (count === 0) return [];
  const offset = disabledUserOffset++ % users.length;
  return [...users.slice(offset), ...users.slice(0, offset)].slice(0, count);
}

/** `count` native-uid accounts of a POSIX-host fixture, within the test-only limit when it is set. */
function posixNativeAccounts(tag: string, count: number): string[] {
  const limit = nativeAccountLimit();
  if (limit !== undefined && count > limit) throw new NativeFixtureAccountsUnavailable(count, limit, limit);
  return Array.from({ length: count }, (_, i) => `afw-cd-${tag}-${i}`);
}

/** The operator's layout of a scope registry root: Windows protected administrative descriptor; POSIX 0700 + deny-all default ACL. */
function protectRegistryLayout(registry: string): void {
  if (process.platform === "win32") {
    protectRegistryRoot(registry);
    return;
  }
  chmodSync(registry, 0o700);
  writeAcl(registry, "default", [unnamed(ACL_USER_OBJ, 7), unnamed(ACL_GROUP_OBJ, 0), unnamed(ACL_OTHER, 0)]);
}

/**
 * Whether a registry root carries the trusted operator layout (read natively): on Windows a
 * protected descriptor with nothing inherited whose only allows are SYSTEM, Administrators and
 * the supervisor's own account (worker denies may follow); on POSIX mode 0700 and a default
 * ACL that grants no group or other access.
 */
export function hasTrustedRegistryLayout(root: string): boolean {
  if (process.platform === "win32") {
    const api = windowsApi();
    const administrative = new Set([api.currentUserSid().toUpperCase(), "S-1-5-18", "S-1-5-32-544"]);
    const security = api.fileSecurity(root);
    return security.protected && security.aces.every((ace) => !ace.inherited && (!ace.allow || administrative.has(ace.sid.toUpperCase())));
  }
  const inheritable = readAcl(root, "default");
  return (statSync(root).mode & 0o777) === 0o700 && !!inheritable &&
    inheritable.find((entry) => entry.tag === ACL_OTHER)?.permissions === 0 &&
    inheritable.filter((entry) => entry.tag === ACL_GROUP_OBJ || entry.tag === ACL_GROUP).every((entry) => entry.permissions === 0);
}
