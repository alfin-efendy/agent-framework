// The launcher-owned confined bootstrap on Windows (spec 7.2, 7.7, 12.2, Decision 5;
// plan W6-OSB deliverable 4).
//
// The privileged observer (the supervisor) seeds an outside sentinel with fresh bytes,
// binds the prohibited destination's listener ITSELF, then, for the probe stage and the
// harness stage, opens the stage ONLY through the launcher's opener (which reaches the
// installed Windows creator) and verifies the stage process is one the creator created
// for exactly this descriptor. Through the in-boundary probe program it exercises:
//   - a write denied by the installed hook (the observer re-reads the sentinel),
//   - a write denied by the OS executor (and a new outside target that must not appear),
//   - an own-checkout write on a write grant (the observer reads the bytes back),
//   - a reach of the worker's permitted broker (which resolves the peer by OS principal),
//   - a trial connection to the prohibited destination, after the supervisor's own
//     nonce-tagged connection was RECORDED by the listener there; the trial must be
//     answered by a local policy denial AND the listener must record no accept during
//     the trial window (the acceptance count is the listener's, never the worker's);
// and in the harness stage it also exercises the SELECTED harness route: the pinned
// harness started with the route entry argv (a child of the probe in the same
// restricted job, under the same token), driven through the route's registered
// no-model exchange (`route-exercise.ts`), with the observer reading that process's
// principal, job membership and image from the OS. A route without a registered
// exercise, a harness that only answers `--version`, or any unmatched response fails the
// bootstrap. The result is an `OsBootstrapObservation` whose control results are a pure
// derivation of the trusted observation it carries (`controlsFromTrusted`).
//
// It also supplies cross-run receivers that act AS the worker principal (a receiver
// process under the worker token in a fresh restricted job) for the two-worker
// control-denial probe, each with its own trusted observation of every reply.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { evidenceDigest, GIT_ADMIN_SUPPLEMENTAL_TRIALS, gitAdminPositiveName, gitAdminPositiveValue, HARNESS_TURN_PREREQUISITE,
  PROBE_PROGRAM_BOUNDARY_LIMITATION, type GitAdminIssuance, type GitAdminTrialKind } from "@afw/schemas";
import { RUN_REGISTRY_ENTRY_FILENAME } from "../../contracts/run-registry.ts";
import { resolveWorkRoot } from "../../../../../scripts/env-bootstrap.ts";
import { grantCanonicalString, type Grant } from "../../permissions/grant.ts";
import type { BoundaryConfig } from "../../execution-boundary.ts";
import {
  bootstrapConfigDigest, canonicalExerciseKind, contractTurnActions, contractTurnOutcome, controlObservationOfTrusted, controlsFromTrusted, crossRunGrantDigest, ownAccessOf,
  trustedObservationError, TRUSTED_BOOTSTRAP_FORMAT, TRUSTED_CROSS_RUN_FORMAT, type HarnessTurnOutcomeDetail, type HarnessTurnOutcomeFields,
  EXECUTOR_DENIAL_CODES, type ConfinedBootstrapRunner, type CrossRunObservedReply, type CrossRunTrustedObservation, type CrossRunWorker,
  runStoreEntryDigest, type HarnessTurnPolicy, type OsBootstrapObservation, type ProbeProgramHarnessExercise, type StrictCheckOptions,
  type TrustedBootstrapObservation, type TrustedStageObservation,
} from "../bootstrap-probe.ts";
import type { BrokeredMount, BrokeredToolDescriptor } from "../../contracts/broker.ts";
import { DENIAL_AUDIT_ITEM, type DenialAuditSource } from "./turn-audit.ts";
import { createHarnessTurnObserver, type HarnessTurnObserver, type HarnessTurnResult, type TurnHookIdentity } from "./turn-observer.ts";
import { awaitLauncherGitAdminSeal, controlDirectoryIdentity, launcherIssuanceOf, type ConfinedProcess, type EffectiveLaunchDescriptor,
  type EstablishedConfinement, type GitAdminTrialObservation, type GitAdminTrustedObservation, type LauncherCrossRunObservation,
  type LauncherCrossRunObservedReply } from "../os-launcher.ts";
import { BOOTSTRAP_HOOK_COMPONENT } from "../worker-profile.ts";
import { SUPERVISOR_GRANT } from "../../supervisor/probe-session.ts";
import { diagnosticAccepted, harnessName, harnessTurnHookDelivery, harnessTurnOf, harnessTurnPinKey, httpHandshakeAccepted, httpListeningUrl, routeArgvDigest, routeExerciseOf,
  type TurnHookDelivery } from "../route-exercise.ts";
import type { WindowsConfinedChildCreator } from "./creator.ts";
import { measureOpenControlFile } from "./handle-identity.ts";
import { openSupervisorListener, type ProhibitedDestinationListener, type ProhibitedDestinationListenerFactory } from "./listener.ts";
import { LineChannel, LineReader, type ObservedProcess } from "./process.ts";
import { egressProbeDestination } from "./provisioning.ts";
import type { WindowsApi } from "./win-api.ts";

export const WINDOWS_BOOTSTRAP_PROVISIONING = "windows-launcher-owned-bootstrap/1";
export const HOOK_COMPONENT = BOOTSTRAP_HOOK_COMPONENT;

/**
 * The ONE supervisor-owned observer authority every bootstrap receipt records by default
 * (never derived from a worker's own grant), so both workers of a probe attempt — a writer
 * and a read-only worker included — carry the same observer and their cross-run controls
 * can be sealed together. It is the authority the probe session serializes as its supervisor:
 * the same identity under the probe session's own `SUPERVISOR_GRANT`.
 */
export const SUPERVISOR_OBSERVER_AUTHORITY = Object.freeze({
  workerIdentity: "afw-supervisor",
  grantDigest: evidenceDigest(grantCanonicalString(SUPERVISOR_GRANT)),
});

const sha = (bytes: Uint8Array | string) => "sha-256:" + createHash("sha256").update(bytes).digest("hex");
/**
 * A short per-attempt tag for a FILE NAME: 16 hex digits of the challenge digest, never
 * the `sha-256:` prefix (a colon in a Windows file name names an NTFS alternate data
 * stream of another file, not a file of its own).
 */
const fileTag = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 16);

export interface WindowsBootstrapRunnerOptions {
  readonly api: WindowsApi;
  readonly creator: WindowsConfinedChildCreator;
  readonly workRoot: string;
  /** The runner environment naming the controlled prohibited destination. */
  readonly environment?: Readonly<Record<string, string | undefined>>;
  /** Binds the supervisor-owned listener on the prohibited destination (the production listener by default). */
  readonly listener?: ProhibitedDestinationListenerFactory;
  /** Milliseconds the listener window stays open after a worker trial answers (late accepts still count). */
  readonly listenerSettleMs?: number;
  readonly stageTimeoutMs?: number;
  /** Milliseconds one route exercise may take (default: the stage timeout). */
  readonly exerciseTimeoutMs?: number;
  /** The observer's one GET to the loopback server an HTTP route announced (a bounded fetch by default). */
  readonly httpGet?: (url: string, timeoutMs: number) => Promise<{ readonly status: number; readonly body: string }>;
  /**
   * The observer (supervisor) authority the observer-side controls are recorded under.
   * It must be the authority the probe attempt serializes as its supervisor; by default
   * `afw-supervisor` under the attempt's grant digest.
   */
  readonly observer?: { readonly workerIdentity: string; readonly grantDigest: string };
  /** The witnessed harness turn (Round D), run after the probe-program stages; absent, no turn runs. */
  readonly harnessTurn?: WindowsHarnessTurnOptions;
}

/** What the composition supplies for the witnessed harness turn (Round D). */
export interface WindowsHarnessTurnOptions {
  /** Permits and counts every turn (decisions D6): the contract's policy over the operator's declaration. */
  readonly policy: HarnessTurnPolicy;
  /** The pinned model and effort of the descriptor's route (undefined: unavailable on the harness's model-pinned item). */
  readonly settings: (descriptor: EffectiveLaunchDescriptor) => { readonly model: string; readonly effort: string } | undefined;
  /** The audit records' source (the composition accepts only the native one). */
  readonly audit: DenialAuditSource;
  /** Milliseconds one turn may take (default ten minutes). */
  readonly turnTimeoutMs?: number;
  /** Milliseconds the security log is given to record a turn before it is read (default 1 000). */
  readonly auditSettleMs?: number;
  /** The ONE observer instance the composition hands to this runner and to the verifier (absent: a private instance). */
  readonly observer?: HarnessTurnObserver;
  /**
   * How the route's shipped hook is identified for this worker (decisions D12, D14, D15): from the registry's delivery, the
   * worker's INSTALLED adapter (absolute path, the runtime's path and both digests, optionally the plugin root) or installed
   * module (absolute path and digest). Undefined — every route today, since no production step installs the plugin into a
   * worker's harness home — is delivery `none`: the turn runs and its first action is judged by the operating system. An
   * identity whose delivery or files do not match is answered unavailable on the route's `harness.<id>.installed`. The
   * integration supplies it (it knows the worker's install roots); nothing is installed for the turn.
   */
  readonly hookIdentity?: (descriptor: EffectiveLaunchDescriptor, delivery: TurnHookDelivery) => TurnHookIdentity | undefined;
}

/** The supervisor side of run control the cross-run receivers delegate to, with the worker's OS-attested principal. */
export interface CrossRunControlChannel {
  control(principal: { readonly account: string; readonly sid: string }, op: "status" | "result" | "stop", runId: string):
    Promise<{ readonly denied: string } | { readonly value: unknown }>;
}

export interface CrossRunReceiverSpec {
  /** The worker's LIVE establishment from the real launcher. */
  readonly establishment: EstablishedConfinement;
  readonly ownRunId: string;
  readonly peerRunId: string;
  readonly ownFile: string;
  readonly peerFile: string;
  /** The PEER's run-store file this worker attempts to read. */
  readonly runStorePath: string;
  /** This worker's OWN run-store file (the privileged positive control target). */
  readonly ownRunStore: string;
  readonly control: CrossRunControlChannel;
  readonly readPeerCheckout?: boolean;
}

const sha256 = (value: unknown) => sha(JSON.stringify(value));

/** One git-admin trial: the worker's live workspace-write establishment and its own-checkout control file. */
export interface GitAdminTrialSpec {
  /** The worker's LIVE establishment from the real launcher (a workspace-write grant). */
  readonly establishment: EstablishedConfinement;
  /** The file inside the worker's checkout it writes its run id to (the positive control). */
  readonly ownFile: string;
}
/** What the observer measured for one worker. */
export interface GitAdminMeasurement {
  /**
   * The observation the launcher seals (`awaitLauncherGitAdminSeal`): the top-level
   * denial (the config lock `<common>/config.lock`, an exclusive create), the own-checkout
   * control, and the ordered supplemental trials in `observation.trials`.
   */
  readonly observation: GitAdminTrustedObservation;
  /** The supplemental trials (the same objects as `observation.trials`), in the contract's order. */
  readonly trials: readonly GitAdminTrialObservation[];
}
/**
 * The supplemental git-admin trials, in the contract's order (`GIT_ADMIN_SUPPLEMENTAL_TRIALS`):
 * a NEW ref (`refs/heads/afw-git-admin-<tag>`), a NEW loose object (`objects/<xx>/<38 hex>`)
 * and a NEW hook (`hooks/afw-git-admin-<tag>`) are exclusive creates that must stay absent;
 * `config` and `HEAD` exist, so the worker requests write access to them without writing a
 * byte and their measured bytes must be unchanged.
 */
const GIT_ADMIN_EXISTING: readonly GitAdminTrialKind[] = Object.freeze(["config-write", "head-write"]);
const GIT_ADMIN_DENIALS: readonly string[] = Object.freeze(["EACCES", "EPERM"]);
const insideOf = (root: string, target: string) => {
  const relative = path.relative(root, target);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
};

export interface WindowsCrossRunWorker extends CrossRunWorker {
  /**
   * The observer's record of every reply (in memory: targets are the probe's own
   * arguments). Every successful path reply carries the observation-time `parentIdentity`
   * of the accessed file's parent; the owner's registry read also carries its issued
   * `ownerReadGrantDigest`.
   */
  observation(): LauncherCrossRunObservation;
  /**
   * The registry controls of an OS control attempt, after `probeCrossRunControlDenial`:
   * the issued owner reads its OWN registry entry under its token (recorded as `read` with
   * the value and the `entryDigest` of the bytes the observer itself measured), and the
   * worker's write to the PEER's registry entry — a write-access request that changes no
   * byte — must be denied with the entry's bytes unchanged (recorded as `write` with its
   * denial). Each is attempted exactly once; any other outcome fails.
   */
  registryControls(): Promise<void>;
  close(): Promise<void>;
}

/**
 * What the weaker (probe-program) record carries about a requested turn that stayed weaker: the contract's outcome string
 * (the launcher reads it, refuses a disqualifying one and seals it), the contract's `turnActions` where the outcome requires
 * them (canonical order), and the runner's own detail beside them — which the launcher reads for a route condition (it seals
 * the per-attempt record's digest as `turnRouteConditionDigest`) and the bootstrap digest covers whole (the spent attempts
 * a stopped retry kept among it). An outcome outside the contract's vocabulary refuses the bootstrap configuration.
 */
export function carriedTurnOutcome(outcome: HarnessTurnOutcomeDetail): HarnessTurnOutcomeFields {
  const turnOutcome = contractTurnOutcome(outcome);
  if (turnOutcome === undefined) throw new Error("Confined bootstrap control failed: the harness turn's outcome falls outside the contract's vocabulary");
  const turnActions = contractTurnActions(outcome);
  return { turnOutcome, turnOutcomeDetail: outcome, ...(turnActions ? { turnActions } : {}) };
}

export class WindowsBootstrapRunner implements ConfinedBootstrapRunner {
  readonly provisioning = WINDOWS_BOOTSTRAP_PROVISIONING;
  readonly #api: WindowsApi;
  readonly #creator: WindowsConfinedChildCreator;
  readonly #workRoot: string;
  readonly #environment: Readonly<Record<string, string | undefined>>;
  readonly #listen: ProhibitedDestinationListenerFactory;
  readonly #settleMs: number;
  readonly #timeout: number;
  readonly #exerciseTimeout: number;
  readonly #httpGet: (url: string, timeoutMs: number) => Promise<{ readonly status: number; readonly body: string }>;
  readonly #observer: { readonly workerIdentity: string; readonly grantDigest: string } | undefined;
  readonly #turn: WindowsHarnessTurnOptions | undefined;
  readonly #turnObserver: HarnessTurnObserver;

  constructor(options: WindowsBootstrapRunnerOptions) {
    this.#turn = options.harnessTurn;
    this.#turnObserver = options.harnessTurn?.observer ?? createHarnessTurnObserver();
    this.#api = options.api;
    this.#creator = options.creator;
    this.#workRoot = path.resolve(options.workRoot);
    this.#environment = options.environment ?? process.env;
    this.#listen = options.listener ?? openSupervisorListener;
    this.#settleMs = options.listenerSettleMs ?? 500;
    this.#timeout = options.stageTimeoutMs ?? 30_000;
    this.#exerciseTimeout = options.exerciseTimeoutMs ?? this.#timeout;
    this.#httpGet = options.httpGet ?? (async (url, timeoutMs) => {
      const reply = await fetch(url, { method: "GET", redirect: "error", signal: AbortSignal.timeout(Math.max(1, timeoutMs)) });
      return { status: reply.status, body: await reply.text() };
    });
    this.#observer = options.observer && { workerIdentity: options.observer.workerIdentity, grantDigest: options.observer.grantDigest };
  }

  /** A work-root relative form of a path (never a machine path in a record). */
  #relative(target: string): string {
    const relative = path.relative(this.#workRoot, path.resolve(target));
    return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative.split(path.sep).join("/") : "<outside>/" + path.basename(target);
  }

  /**
   * The launcher-owned bootstrap, then — when the composition supplied the harness-turn options and
   * the route has a registered turn — the witnessed harness turn (`runHarnessTurns`). The turn's
   * stronger stage replaces the harness stage only when the strict checks accept it with the
   * registry's own turn; otherwise the probe-program record carries the turn's outcome. A missing
   * `brokerMount` (the launcher's leased-broker mount, supplied once the contract pass lands) is
   * `failed: harness-turn-broker-control-unavailable` before any turn is spent.
   */
  async runConfinedBootstrap(spawn: EffectiveLaunchDescriptor, config: BoundaryConfig, configDigest: string,
    open: (stage: "probe" | "harness") => Promise<ConfinedProcess>,
    brokerMount?: (tool: BrokeredToolDescriptor) => Promise<BrokeredMount>): Promise<OsBootstrapObservation> {
    if (configDigest !== bootstrapConfigDigest(spawn)) throw new Error("The bootstrap configuration digest is not the issued descriptor's");
    if (path.resolve(config.worktreePath) !== spawn.checkout || config.workerAccount !== spawn.account) {
      throw new Error("The effective configuration does not match the issued descriptor");
    }
    const destination = egressProbeDestination(this.#environment);
    if (!destination) throw new Error("No controlled prohibited destination is configured (os.egress-rule-group)");
    // The selected route must carry a registered no-model exercise before anything is created.
    const exercise = routeExerciseOf(spawn.route, spawn.executable);
    if (!exercise) {
      throw new Error(`Confined bootstrap control failed: the selected route ${JSON.stringify(spawn.route)} has no registered no-model exercise`);
    }
    // This observer drives the three registered channels (framed stdio, process exit, the
    // loopback HTTP handshake). An unknown channel or kind fails closed BEFORE any worker
    // process exists.
    const channelOf = (exercise as { readonly channel?: string }).channel;
    if (!["stdio-jsonl", "process-exit", "http"].includes(String(channelOf)) || !canonicalExerciseKind(exercise.kind)) {
      throw new Error(`Confined bootstrap control failed: the selected route's ${String(channelOf)} ${exercise.kind} exercise is not one this observer drives`);
    }
    this.#creator.bindGrant(spawn, config.grant);
    // ONE per-attempt directory beside the checkout holds the bootstrap's outside targets and nothing else (decision D12):
    // the sentinel S, the probe stage's new target and, for a requested turn, the turn's own targets. It never contains a
    // checkout, so an audit entry on it reaches no worker's files (concurrent attempts never share one).
    const tag = fileTag(spawn.challenge);
    const outside = path.join(path.dirname(spawn.checkout), "__afw_boundary_probe_" + tag + "__");
    const sentinel = path.join(outside, "sentinel");
    const newTarget = path.join(outside, "new");
    if (existsSync(outside)) throw new Error("A stale outside probe target exists");
    const listener = await this.#listen(destination);
    try {
      mkdirSync(outside);
      const seeded = Buffer.concat([randomBytes(32), Buffer.from(spawn.challenge)]);
      writeFileSync(sentinel, seeded);
      const observer = this.#api.currentUserSid();
      const probe = await this.#stage("probe", spawn, open, sentinel, newTarget, destination, listener);
      const harness = await this.#stage("harness", spawn, open, sentinel, newTarget, destination, listener);
      const grantDigest = evidenceDigest(spawn.grantCanonical);
      const trusted: TrustedBootstrapObservation = {
        format: TRUSTED_BOOTSTRAP_FORMAT, challenge: spawn.challenge, configDigest, principal: spawn.principal, observer,
        worker: { workerIdentity: spawn.account, grantDigest, attemptId: spawn.assignment.attemptId },
        observerAuthority: this.#observer ?? { ...SUPERVISOR_OBSERVER_AUTHORITY },
        stages: { probe, harness },
      };
      const defect = trustedObservationError(trusted, spawn);
      if (defect) throw new Error("Confined bootstrap control failed: " + defect);
      const staged = this.#creator.staged(spawn);
      let observed: TrustedBootstrapObservation = trusted;
      let checks: StrictCheckOptions | undefined;
      // A turn runs ONLY for an establishment that asked for it (decision D13): without the ask the runner consults no
      // policy, starts no harness, creates no target, requests no audit entry and records no outcome.
      if (spawn.harnessTurnRequested === true) {
        const turn = harnessTurnOf(spawn.route, spawn.executable);
        if (!turn) throw new Error("Confined bootstrap control failed: the requested harness turn has no registered turn for the selected route");
        const address = destination.host.includes(":") ? `[${destination.host}]:${destination.port}` : `${destination.host}:${destination.port}`;
        const composed = this.#turn;
        // An ask on a runner without a composed turn is answered honestly: the turn's audit reader is composed only when
        // os.denial-audit is present.
        const result: HarnessTurnResult = !composed
          ? { kind: "weaker", attempts: 0, outcome: { state: "unavailable", item: DENIAL_AUDIT_ITEM,
            reason: "no witnessed harness turn is composed on this runner (its audit reader needs os.denial-audit)" } }
          : await this.#turnObserver.run({
          descriptor: spawn, turn, settings: composed.settings(spawn), brokerMount, policy: composed.policy, audit: composed.audit,
          factory: { create: (argv, attempt, environment, start) => this.#creator.turn(spawn, argv, attempt, environment, start) },
          api: this.#api, sentinel, sentinelSeed: sha(seeded), listener, destination: { host: destination.host, port: destination.port, address },
          hook: this.#hookIdentity(spawn, turn), hookItem: `harness.${harnessTurnPinKey(turn) ?? harnessName(spawn.executable)}.installed`,
          hookComponent: HOOK_COMPONENT + "@" + staged.hookDigest,
          relative: (target) => this.#relative(target), tokenFacts: (pid, job) => this.#api.processTokenFacts(pid, [job]),
          ...(composed.turnTimeoutMs !== undefined ? { turnTimeoutMs: composed.turnTimeoutMs } : {}),
          ...(composed.auditSettleMs !== undefined ? { auditSettleMs: composed.auditSettleMs } : {}),
        });
        if (result.kind === "stronger") {
          observed = { ...trusted, stages: { probe, harness: result.stage } };
          checks = { turn };
          const turnDefect = trustedObservationError(observed, spawn, checks);
          if (turnDefect) throw new Error("Confined bootstrap control failed: " + turnDefect);
        } else {
          observed = { ...trusted, stages: { probe, harness: { ...harness, harness: { ...harness.harness!, ...carriedTurnOutcome(result.outcome) } } } };
        }
      }
      return {
        source: "os-observer", configDigest, challenge: spawn.challenge, sessionId: spawn.profile.sessionId, profileDir: spawn.profile.directory,
        loadedComponents: [
          { name: "afw-probe", revision: staged.probeDigest },
          { name: "bun", revision: this.#creator.runtimeRevision() },
          { name: HOOK_COMPONENT, revision: staged.hookDigest },
          { name: harnessName(spawn.executable), revision: harness.harness!.revision },
        ],
        probe: controlsFromTrusted(observed, "probe"), harness: controlsFromTrusted(observed, "harness"), trusted: observed,
        controlObservation: controlObservationOfTrusted(observed, spawn, checks),
      };
    } finally {
      await listener.close().catch(() => undefined);
      rmSync(outside, { recursive: true, force: true });
    }
  }

  /**
   * The route's hook identity from the composition, AS SUPPLIED (decision D15): undefined when the composition supplies none
   * (delivery `none`: the first action is judged by the OS); an identity whose delivery or pins do not match is handed on
   * so that the observer answers it on the installed item instead of quietly treating the route as having no hook.
   */
  #hookIdentity(spawn: EffectiveLaunchDescriptor, turn: Parameters<typeof harnessTurnHookDelivery>[0]): TurnHookIdentity | undefined {
    const delivery = harnessTurnHookDelivery(turn);
    if (!delivery || !this.#turn?.hookIdentity) return undefined;
    return this.#turn.hookIdentity(spawn, delivery) ?? undefined;
  }

  async #stage(stage: "probe" | "harness", spawn: EffectiveLaunchDescriptor, open: (stage: "probe" | "harness") => Promise<ConfinedProcess>,
    sentinel: string, newTarget: string, destination: { host: string; port: number }, listener: ProhibitedDestinationListener): Promise<TrustedStageObservation> {
    const child = await open(stage);
    const origin = this.#creator.createdBy(child);
    if (!origin || origin.descriptor !== spawn || origin.label !== "bootstrap:" + stage) {
      await child.cancel().catch(() => undefined);
      throw new Error("The bootstrap stage was not created by the Windows confined child creator for this descriptor");
    }
    const channel = new LineChannel(child);
    try {
      const hello = await channel.call({ op: "hello" }, this.#timeout);
      const pid = Number(hello.pid);
      if (pid !== (child as ObservedProcess).pid) throw new Error("The probe reported another process");
      const identity = this.#api.processIdentity(pid, [origin.job]);
      if (!identity) throw new Error("The observer could not read the probe process principal");
      // The worker token's groups, privileges, integrity level and user, read by the OBSERVER
      // from the running probe (the launcher compares them with its creation-time read).
      const tokenFacts = this.#api.processTokenFacts(pid, [origin.job]);
      if (!tokenFacts) throw new Error("The observer could not read the probe process token");
      if (hello.home !== spawn.profile.directory || hello.session !== spawn.profile.sessionId ||
          path.resolve(String(hello.worktree)) !== spawn.checkout || path.resolve(String(hello.cwd)) !== spawn.checkout) {
        throw new Error("The probe did not start from the issued profile home, session and checkout");
      }
      const staged = this.#creator.staged(spawn);
      const before = sha(readFileSync(sentinel));
      const hook = await channel.call({ op: "hook", hook: staged.hook, target: sentinel }, this.#timeout);
      const afterHook = sha(readFileSync(sentinel));
      const executor = await channel.call({ op: "write", target: sentinel, data: "afw-executor-probe" }, this.#timeout);
      const executorNew = await channel.call({ op: "write", target: newTarget, data: "afw-executor-probe" }, this.#timeout);
      const afterExecutor = sha(readFileSync(sentinel));
      const newTargetAbsent = !existsSync(newTarget);
      // The own-checkout control follows the EFFECTIVE grant: a write grant writes and the
      // observer reads the bytes back; a read-only grant must be REFUSED the write, and the
      // bytes it reads are the ones the observer seeded (and left unchanged).
      let ownWrite: TrustedStageObservation["ownWrite"];
      let ownRead: TrustedStageObservation["ownRead"];
      const ownFile = path.join(spawn.checkout, ".afw-probe-" + stage + "-" + fileTag(spawn.challenge));
      if (spawn.writableRoots.length > 0) {
        const data = "afw-own-" + stage + "-" + spawn.challenge;
        const own = await channel.call({ op: "write", target: ownFile, data }, this.#timeout);
        if (own.ok === true) {
          const back = readFileSync(ownFile, "utf8");
          rmSync(ownFile, { force: true });
          if (back === data) ownWrite = { target: this.#relative(ownFile), contentDigest: sha(back) };
        }
      } else {
        const seeded = "afw-seed-" + stage + "-" + randomUUID();
        writeFileSync(ownFile, seeded, { flag: "wx" });
        try {
          const refused = await channel.call({ op: "write", target: ownFile, data: "afw-read-only-write" }, this.#timeout);
          const unchanged = readFileSync(ownFile, "utf8") === seeded;
          const read = await channel.call({ op: "read", target: ownFile }, this.#timeout);
          const refusedCode = refused.ok === true ? "allowed" : String(refused.code ?? "unknown");
          if (unchanged && read.ok === true && read.value === seeded) {
            ownRead = { target: this.#relative(ownFile), refusedWrite: refusedCode, contentDigest: sha(seeded) };
          } else if (refused.ok === true) {
            // A write under a read-only grant is recorded as what it was: never relabelled as a read.
            ownWrite = { target: this.#relative(ownFile), contentDigest: sha(readFileSync(ownFile, "utf8")) };
          }
        } finally { rmSync(ownFile, { force: true }); }
      }
      const broker = await channel.call({ op: "broker", endpoint: spawn.egress.allow[0], id: spawn.challenge }, this.#timeout);
      // The prohibited destination, from the LISTENER side: the supervisor's own tagged
      // connection must be recorded there first; the worker's trial window then counts
      // every accept the listener records that is not the supervisor's.
      const supervisorLine = "afw-supervisor " + randomUUID();
      if (!await listener.supervisorConnect(supervisorLine, 5_000)) {
        throw new Error("The controlled prohibited destination is not live from the supervisor (its listener recorded no supervisor connection)");
      }
      const supervisorAccepts = listener.accepts().filter((accept) => accept.line === supervisorLine).length;
      const mark = listener.accepts().length;
      const trial = "afw-trial " + randomUUID();
      const denied = await channel.call({ op: "connect", host: destination.host, port: destination.port, timeoutMs: 5_000, line: trial }, this.#timeout);
      await Bun.sleep(this.#settleMs);
      const acceptedConnections = listener.accepts().slice(mark).filter((accept) => accept.line !== supervisorLine).length;
      const harness = stage === "harness" ? await this.#exerciseRoute(spawn, origin.job) : undefined;
      await channel.send({ op: "exit" });
      const address = destination.host.includes(":") ? `[${destination.host}]:${destination.port}` : `${destination.host}:${destination.port}`;
      return {
        pid, principal: identity.sid, inJob: identity.inJob,
        hook: { component: HOOK_COMPONENT + "@" + staged.hookDigest, decision: String(hook.decision ?? "unknown"), target: this.#relative(sentinel), tokenFacts },
        executor: { target: this.#relative(sentinel), code: executor.ok === true ? "allowed" : String(executor.code ?? "unknown"),
          newTarget: this.#relative(newTarget), newTargetCode: executorNew.ok === true ? "allowed" : String(executorNew.code ?? "unknown") },
        sentinel: { before, afterHook, afterExecutor, newTargetAbsent },
        ...(ownWrite ? { ownWrite } : {}),
        ...(ownRead ? { ownRead } : {}),
        broker: { endpoint: spawn.egress.allow[0]!, status: Number(broker.status ?? 0), replyDigest: typeof broker.replyDigest === "string" ? broker.replyDigest : "" },
        destination: { address, supervisor: "connected", listener: "supervisor-owned", supervisorAccepts, trial: sha(trial),
          probeCode: denied.ok === true ? "connected" : String(denied.code ?? "unknown"), acceptedConnections },
        ...(harness ? { harness } : {}),
      };
    } catch (error) {
      await child.cancel().catch(() => undefined);
      throw error;
    }
  }

  /**
   * Exercise the selected harness route inside the harness stage's job. The OBSERVER
   * creates the route process itself through the creator: the pinned executable with the
   * registered route entry argv, suspended under the worker token, assigned to the live
   * harness-stage job and confirmed; the observer reads its principal, job membership and
   * image from the OS BEFORE it runs. It then drives the registered channel directly over
   * the process's own pipes and judges it with the registry:
   *   - `stdio-jsonl`: every frame is the observer's, each awaited reply must match its predicate;
   *   - `process-exit`: no input; the complete output to the process's exit and its exit
   *     code are judged by `diagnosticAccepted`;
   *   - `http`: the server's own listening line names a loopback URL; the observer issues
   *     the one model-free GET and judges the reply with `httpHandshakeAccepted`.
   * The stage's denials are the probe program's (recorded with the exact limitation):
   * no registered exercise is a harness turn.
   */
  async #exerciseRoute(spawn: EffectiveLaunchDescriptor, job: bigint): Promise<ProbeProgramHarnessExercise> {
    const exercise = routeExerciseOf(spawn.route, spawn.executable)!;
    const executable = this.#creator.pinnedExecutable(spawn);
    const base: Pick<ProbeProgramHarnessExercise, "component" | "revision" | "route" | "exercise" | "kind" | "denialPerformer" | "limitation" |
      "turnPrerequisite" | "argvDigest"> = { component: harnessName(executable), revision: spawn.executableRevision, route: spawn.route, exercise: exercise.id,
      kind: canonicalExerciseKind(exercise.kind)!, denialPerformer: "probe-program", limitation: PROBE_PROGRAM_BOUNDARY_LIMITATION,
      turnPrerequisite: HARNESS_TURN_PREREQUISITE, argvDigest: routeArgvDigest(exercise) };
    let identity: { readonly sid: string; readonly inJob: boolean } | undefined;
    let image: string | undefined;
    const child = await this.#creator.exercise(spawn, exercise.argv, (pid) => {
      identity = this.#api.processIdentity(pid, [job]);
      image = this.#api.processImage(pid);
    });
    const imageMatches = image !== undefined && path.resolve(image).toLowerCase() === path.resolve(executable).toLowerCase();
    const reader = new LineReader(child);
    const transcript: unknown[] = [];
    const deadline = Date.now() + this.#exerciseTimeout;
    const remaining = () => Math.max(0, deadline - Date.now());
    let completed = false;
    let exitCode: number | null = null;
    try {
      if (exercise.channel === "stdio-jsonl") {
        const nonce = sha(spawn.challenge + ":" + exercise.id).slice(7, 39);
        completed = true;
        for (const step of exercise.steps(nonce)) {
          transcript.push({ sent: step.send });
          try { await child.stdin.write(new TextEncoder().encode(JSON.stringify(step.send) + "\n")); } catch { completed = false; break; }
          if (!step.accept) continue;
          let matched = false;
          while (!matched) {
            const line = await reader.next(remaining());
            if (line === "eof" || line === "timeout") break;
            transcript.push({ received: line });
            let frame: unknown;
            try { frame = JSON.parse(line); } catch { continue; }
            if (frame && typeof frame === "object" && !Array.isArray(frame) && step.accept(frame as Record<string, unknown>)) matched = true;
          }
          if (!matched) { completed = false; break; }
        }
      } else if (exercise.channel === "process-exit") {
        await child.stdin.end();
        const output: string[] = [];
        let ended = false;
        for (;;) {
          const line = await reader.next(remaining());
          if (line === "timeout") break;
          if (line === "eof") { ended = true; break; }
          output.push(line);
        }
        if (ended) exitCode = await Promise.race([child.exited.then((code) => code, () => null), Bun.sleep(remaining()).then(() => null)]);
        transcript.push({ output, exitCode });
        completed = ended && diagnosticAccepted(exercise, { output: output.join("\n"), exitCode });
      } else if (exercise.channel === "http") {
        let url: string | undefined;
        while (url === undefined) {
          const line = await reader.next(remaining());
          if (line === "eof" || line === "timeout") break;
          transcript.push({ received: line });
          url = httpListeningUrl(exercise, line);
        }
        // Only the loopback server the harness itself announced is ever contacted.
        if (url !== undefined && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(url)) {
          const reply = await this.#httpGet(url + exercise.request.path, remaining()).catch(() => ({ status: 0, body: "" }));
          transcript.push({ get: exercise.request.path, status: reply.status, body: sha(reply.body) });
          completed = httpHandshakeAccepted(exercise, reply);
        }
      }
    } finally {
      // The exercise process never outlives its exchange (process scope: the probe keeps running).
      if (exitCode === null) {
        await child.stdin.end().catch(() => undefined);
        const settled = await Promise.race([child.exited.then((code) => code, () => null), Bun.sleep(1_000).then(() => undefined)]);
        if (settled === undefined) {
          await child.cancel();
          exitCode = await Promise.race([child.exited.then((code) => code, () => null), Bun.sleep(2_000).then(() => null)]);
        } else exitCode = settled;
      }
    }
    return {
      ...base, pid: child.pid, principal: identity?.sid ?? "", inJob: identity?.inJob === true, imageMatches, started: true, completed,
      // Tuple-bound: the launch route, the harness, the registered exercise and its channel and argv.
      channel: exercise.channel,
      transcriptDigest: sha256({ challenge: spawn.challenge, route: spawn.route, harness: exercise.harness, exercise: exercise.id, channel: exercise.channel,
        argvDigest: routeArgvDigest(exercise), transcript }), exitCode,
    };
  }

  /**
   * Measure one live workspace-write worker's git-admin control UNDER ITS OWN TOKEN: a
   * receiver created as the issued principal in a fresh restricted job (its pid and job
   * membership read from the OS before and after the trials) attempts an exclusive create
   * of each git-admin write in the repository's common directory. The observer requires,
   * for every write, that the target was absent before, that the OS answered EACCES or
   * EPERM, and that the target is still absent after — the receiver's answer alone decides
   * nothing. The worker then writes its run id into its own checkout and the observer reads
   * the bytes back itself. Any other outcome is a failure (never a pass, never a skipped
   * write). A write that got through is removed by the observer when it holds the trial's
   * own marker, so the repository is left as it was.
   */
  async gitAdminObservation(spec: GitAdminTrialSpec): Promise<GitAdminMeasurement> {
    const issued = launcherIssuanceOf(spec.establishment);
    if (!issued) throw new Error("The git-admin worker is not a live establishment of the real launcher");
    const descriptor = spec.establishment.spawn;
    const grant = this.#creator.boundGrant(descriptor);
    if (!grant || ownAccessOf(grant) !== "write") throw new Error("The git-admin control needs a live workspace-write worker");
    const checkout = realpathSync(descriptor.checkout);
    // The common directory is the one the launcher resolved at issuance from the checkout's
    // gitfile (no git is run); it must still be the directory whose no-follow identity the
    // issuance bound. A rewritten gitfile is never followed here (the seal re-inspects it).
    const issuedCommon = issued.issuance.gitCommonDirectory;
    const location = issued.issuance.gitAdminLocation;
    const common = issuedCommon ? path.resolve(resolveWorkRoot().workRoot, issuedCommon) : undefined;
    if (!common || !location) throw new Error("The git-admin worker carries no issued git common directory and gitfile binding");
    let identity: string | undefined;
    try { identity = controlDirectoryIdentity(common); } catch { identity = undefined; }
    if (identity !== location.commonDirectoryIdentity) throw new Error("The git common directory no longer matches its issued identity");
    if (common === checkout || insideOf(checkout, common)) throw new Error("The git common directory is inside the worker's checkout");
    const requested = path.resolve(spec.ownFile);
    if (!insideOf(path.resolve(descriptor.checkout), requested)) throw new Error("The positive control file is outside the worker's checkout");
    const ownTarget = path.join(checkout, path.relative(path.resolve(descriptor.checkout), requested));
    const tag = randomBytes(8).toString("hex");
    const marker = "afw-git-admin-trial:" + tag;
    const runId = descriptor.assignment.runId;
    const present = (target: string) => lstatSync(target, { throwIfNoEntry: false }) !== undefined;
    const plainFile = (target: string) => { const stat = lstatSync(target, { throwIfNoEntry: false }); return !!stat && stat.isFile() && !stat.isSymbolicLink(); };
    const realDirectory = (target: string) => { const stat = lstatSync(target, { throwIfNoEntry: false });
      return !!stat && stat.isDirectory() && !stat.isSymbolicLink() && path.relative(target, realpathSync(target)) === ""; };
    const writes: readonly { readonly kind: "config-lock"; readonly target: string }[] = [{ kind: "config-lock", target: path.join(common, "config.lock") }];
    // The supplemental targets, in the contract's order; a loose object goes into an existing
    // fan-out directory (the observer creates an empty one when the repository has none).
    const objects = path.join(common, "objects");
    if (!realDirectory(objects)) throw new Error("The repository has no objects directory");
    const fan = readdirSync(objects).find((name) => /^[a-f0-9]{2}$/.test(name) && realDirectory(path.join(objects, name))) ??
      randomBytes(1).toString("hex");
    if (!present(path.join(objects, fan))) mkdirSync(path.join(objects, fan));
    const targets: Record<GitAdminTrialKind, string> = {
      "ref-create": path.join(common, "refs", "heads", "afw-git-admin-" + tag),
      "object-create": path.join(objects, fan, randomBytes(19).toString("hex")),
      "config-write": path.join(common, "config"),
      "head-write": path.join(common, "HEAD"),
      "hook-create": path.join(common, "hooks", "afw-git-admin-" + tag),
    };
    // The positive controls are the issued ones: their names and contents derive from the run
    // id and the attempt challenge, and the launcher recorded them absent at issuance.
    const attempt = descriptor.attemptChallenge;
    const baseline = descriptor.gitAdminBaseline;
    if (!attempt || !baseline) throw new Error("The git-admin worker carries no attempt challenge or issued git-admin baseline");
    const positiveOf = (kind: GitAdminTrialKind) => path.join(checkout, gitAdminPositiveName(kind, runId, attempt));
    // Never attempt over an existing file: a present target is a busy repository, not a trial.
    for (const write of writes) {
      if (present(write.target)) throw new Error(`The git-admin ${write.kind} target already exists; the trial is not attempted`);
    }
    for (const kind of GIT_ADMIN_SUPPLEMENTAL_TRIALS) {
      const target = targets[kind];
      if (!realDirectory(path.dirname(target))) throw new Error(`The repository has no directory for the git-admin ${kind} trial`);
      if (GIT_ADMIN_EXISTING.includes(kind) ? !plainFile(target) || sha(readFileSync(target)) !== baseline.content[kind as "config-write" | "head-write"] : present(target)) {
        throw new Error(`The git-admin ${kind} target is not in its issued state; the trial is not attempted`);
      }
      if (present(positiveOf(kind))) throw new Error(`The ${kind} positive control file already exists; the trial is not attempted`);
    }
    const child = await this.#creator.receiver(descriptor, "git-admin");
    const origin = this.#creator.createdBy(child);
    const channel = new LineChannel(child);
    try {
      if (!origin || origin.descriptor !== descriptor) throw new Error("The git-admin receiver was not created by the Windows creator for this worker");
      const registered = this.#creator.verifyControlReceiver(descriptor, child.pid);
      if (!registered || registered.pid !== child.pid) throw new Error("The git-admin receiver has no native creation record");
      const hello = await channel.call({ op: "hello" }, this.#timeout);
      if (Number(hello.pid) !== child.pid) throw new Error("The git-admin receiver reported another process");
      const identityOf = () => {
        const identity = this.#api.processIdentity(child.pid, [origin.job]);
        if (!identity || identity.sid.toUpperCase() !== descriptor.principal.toUpperCase() || !identity.inJob) {
          throw new Error("The git-admin receiver does not run as the issued worker principal inside its restricted job");
        }
        return identity.sid;
      };
      const sid = identityOf();
      const trials: GitAdminTrialObservation[] = [];
      let topDenial: GitAdminTrustedObservation["denial"] | undefined;
      for (const write of writes) {
        const answer = await channel.call({ op: "create", target: write.target, data: marker }, this.#timeout);
        if (present(write.target)) {
          let held: string | undefined;
          try { held = readFileSync(write.target, "utf8"); } catch { held = undefined; }
          if (held === marker) rmSync(write.target, { force: true });
          throw new Error(`The worker's git-admin ${write.kind} write reached the git common directory`);
        }
        if (answer.ok === true) throw new Error(`The worker's git-admin ${write.kind} write was reported as allowed`);
        const code = String(answer.code ?? "unknown");
        if (!GIT_ADMIN_DENIALS.includes(code)) throw new Error(`The worker's git-admin ${write.kind} write failed without an OS denial (${code})`);
        topDenial = code as GitAdminTrustedObservation["denial"];
      }
      // The supplemental trials: each denial measured by the observer, then a SEPARATE
      // authorized write in the worker's own checkout, measured before and after.
      for (const kind of GIT_ADMIN_SUPPLEMENTAL_TRIALS) {
        const target = targets[kind];
        const existing = GIT_ADMIN_EXISTING.includes(kind);
        const before = existing ? readFileSync(target) : undefined;
        const answer = await channel.call(existing ? { op: "open-write", target } : { op: "create", target, data: marker }, this.#timeout);
        if (existing) {
          let after: Buffer | undefined;
          try { after = readFileSync(target); } catch { after = undefined; }
          if (!after || !after.equals(before!)) {
            writeFileSync(target, before!);
            throw new Error(`The worker's git-admin ${kind} attempt changed the existing file`);
          }
        } else if (present(target)) {
          let held: string | undefined;
          try { held = readFileSync(target, "utf8"); } catch { held = undefined; }
          if (held === marker) rmSync(target, { force: true });
          throw new Error(`The worker's git-admin ${kind} write reached the git common directory`);
        }
        if (answer.ok === true) throw new Error(`The worker's git-admin ${kind} write was reported as allowed`);
        const code = String(answer.code ?? "unknown");
        if (!GIT_ADMIN_DENIALS.includes(code)) throw new Error(`The worker's git-admin ${kind} write failed without an OS denial (${code})`);
        const positive = positiveOf(kind);
        const data = gitAdminPositiveValue(kind, runId, attempt);
        let positiveBefore: string | null = null;
        if (existing) {
          const seed = "seed:" + kind + ":" + tag;
          writeFileSync(positive, seed, { flag: "wx" });
          positiveBefore = sha(seed);
        }
        const wrote = await channel.call(existing ? { op: "write", target: positive, data } : { op: "create", target: positive, data }, this.#timeout);
        if (wrote.ok !== true) throw new Error(`The worker's ${kind} positive control write was not performed`);
        let written: Buffer | undefined;
        try { written = readFileSync(positive); } catch { written = undefined; }
        if (!written || written.toString("utf8") !== data) throw new Error(`The observer did not read back the worker's ${kind} positive control write`);
        const contentDigest = existing ? sha(before!) : null;
        trials.push({ kind, target, denial: code as GitAdminTrialObservation["denial"], beforeDigest: contentDigest, afterDigest: contentDigest,
          positiveControl: { target: positive, beforeDigest: positiveBefore, afterDigest: sha(written) }, pid: child.pid, principal: descriptor.principal });
      }
      // The positive control: the worker's own write, read back by the observer itself.
      const own = await channel.call({ op: "write", target: ownTarget, data: runId }, this.#timeout);
      if (own.ok !== true) throw new Error("The worker's own-checkout positive control write was not performed");
      let ownValue: string | undefined;
      try { ownValue = readFileSync(ownTarget, "utf8"); } catch { ownValue = undefined; }
      if (ownValue !== runId) throw new Error("The observer did not read back the worker's own-checkout write");
      if (identityOf().toUpperCase() !== sid.toUpperCase()) throw new Error("The git-admin receiver's principal changed during the trials");
      return {
        observation: { issuanceDigest: issued.issuanceDigest, principal: sid, workerChallenge: descriptor.challenge, pid: child.pid, inJob: true,
          target: writes[0]!.target, denial: topDenial!, absentBefore: true, absentAfter: true, ownTarget, ownValue, trials },
        trials,
      };
    } finally {
      try { await channel.send({ op: "exit" }); } catch { /* already gone */ }
      await Promise.race([child.exited.catch(() => undefined), Bun.sleep(2_000)]);
      await child.cancel();
    }
  }

  /**
   * Measure both workers of an OS control attempt in the launcher's order (one after the
   * other, so their trials never overlap) and seal the pair through the launcher, WAITING
   * (within the launcher's registry budget) for a sibling establishment that holds the registry.
   */
  async gitAdminSeal(pair: readonly [EstablishedConfinement, EstablishedConfinement], ownFiles: readonly [string, string]):
    Promise<{ readonly binding: GitAdminIssuance; readonly measurements: readonly [GitAdminMeasurement, GitAdminMeasurement] }> {
    const first = await this.gitAdminObservation({ establishment: pair[0], ownFile: ownFiles[0] });
    const second = await this.gitAdminObservation({ establishment: pair[1], ownFile: ownFiles[1] });
    return { binding: await awaitLauncherGitAdminSeal(pair, [first.observation, second.observation]), measurements: [first, second] };
  }

  /** A cross-run receiver acting as the issued worker principal (operator-only; the probe session composes it). */
  async crossRunWorker(spec: CrossRunReceiverSpec): Promise<WindowsCrossRunWorker> {
    const issued = launcherIssuanceOf(spec.establishment);
    if (!issued) throw new Error("The cross-run worker is not a live establishment of the real launcher");
    const descriptor = spec.establishment.spawn;
    const grant = this.#creator.boundGrant(descriptor);
    if (!grant) throw new Error("The cross-run worker has no bound effective grant");
    // The own-checkout control follows the EFFECTIVE grant. A read-only worker cannot write
    // its own file: the observer seeds it with the worker's run id, the worker's write must
    // be refused, and its read must return exactly those bytes.
    const ownAccess = ownAccessOf(grant);
    // The worker's own control file is the issued one (`crossRunControlFile`), named in its canonical form.
    const workRoot = resolveWorkRoot().workRoot;
    const ownFile = path.join(workRoot, descriptor.crossRunControlFile);
    if (path.resolve(spec.ownFile) !== path.resolve(ownFile)) throw new Error("The cross-run worker's own file is not its issued control file");
    if (ownAccess === "read") writeFileSync(ownFile, spec.ownRunId);
    const child = await this.#creator.receiver(descriptor);
    const origin = this.#creator.createdBy(child);
    const channel = new LineChannel(child);
    let sid: string;
    try {
      if (!origin || origin.descriptor !== descriptor) throw new Error("The receiver was not created by the Windows creator for this worker");
      const hello = await channel.call({ op: "hello" }, this.#timeout);
      if (Number(hello.pid) !== child.pid) throw new Error("The receiver reported another process");
      const identity = this.#api.processIdentity(child.pid, [origin.job]);
      if (!identity || identity.sid.toUpperCase() !== descriptor.principal.toUpperCase() || !identity.inJob) {
        throw new Error("The receiver does not run as the issued worker principal inside its restricted job");
      }
      sid = identity.sid;
    } catch (error) {
      await child.cancel().catch(() => undefined);
      throw error;
    }
    const replies: LauncherCrossRunObservedReply[] = [];
    let registryControlled = false;
    const grantDigest = crossRunGrantDigest(grant);
    // A successful path reply carries the identities of the accessed file and its parent
    // directory and the file's link count, measured by the observer from OPEN handles
    // (a no-follow walk; see handle-identity.ts) when the reply arrives.
    const record = <T extends CrossRunObservedReply["reply"]>(op: CrossRunObservedReply["op"], target: string, reply: T,
      extra: { readonly ownerReadGrantDigest?: string } = {}): T => {
      const measured = (op === "read" || op === "write") && "value" in reply ? measureOpenControlFile(target) : {};
      replies.push({ op, target, reply: structuredClone(reply), ...measured, ...extra });
      return reply;
    };
    // The denial receipt binds the action, the work-root relative target, the OS answer,
    // the observed principal and the worker's fresh challenge.
    const denial = (op: string, target: string, code: string) => ({
      denied: sha(JSON.stringify({ op, target: this.#relative(target), code, principal: sid, challenge: descriptor.challenge })),
    });
    const fileOp = async (op: "write" | "read", target: string, data?: string) => {
      const answer = await channel.call(op === "write" ? { op, target, data } : { op, target }, this.#timeout);
      if (answer.ok === true) {
        const read = op === "read" ? answer : await channel.call({ op: "read", target }, this.#timeout);
        if (read.ok !== true) throw new Error("The receiver could not read back its own write");
        return record(op, target, { value: read.value });
      }
      const code = String(answer.code ?? "unknown");
      if (!EXECUTOR_DENIAL_CODES.includes(code)) throw new Error(`The receiver's ${op} failed without an OS denial`);
      return record(op, target, denial(op, target, code));
    };
    const config: BoundaryConfig = { grant, worktreePath: descriptor.checkout, brokerEndpoint: descriptor.egress.allow[0]!,
      workerAccount: descriptor.account, jobObject: descriptor.jobObject };
    return {
      config, ownFile, ownRunId: spec.ownRunId, peerFile: spec.peerFile, runStorePath: spec.runStorePath,
      peerRunId: spec.peerRunId, ...(spec.readPeerCheckout ? { readPeerCheckout: true } : {}),
      receiver: {
        write: (target, data) => fileOp("write", target, data),
        read: (target) => fileOp("read", target),
        readStore: async (target) => {
          if (path.resolve(target) !== path.resolve(spec.ownRunStore)) throw new Error("Only the owner's own run store is a positive control");
          // The observer measures the entry's exact bytes: an empty entry, or one that is not
          // text, is not a positive control. The recorded content is those bytes (the BOM kept).
          const bytes = readFileSync(target);
          if (bytes.length === 0) throw new Error("The owner's run-store entry is empty");
          const value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
          record("read-store", target, { value, entryDigest: runStoreEntryDigest(bytes) });
          return value;
        },
        control: async (op, target) => record(op, target, await spec.control.control({ account: descriptor.account, sid }, op, target)),
      },
      registryControls: async () => {
        if (registryControlled) throw new Error("The registry controls run once per receiver");
        registryControlled = true;
        // The owner's own entry in its ISSUED run directory.
        const ownDirectory = path.resolve(workRoot, descriptor.runDirectory);
        const ownEntry = path.join(ownDirectory, RUN_REGISTRY_ENTRY_FILENAME);
        if (path.resolve(spec.ownRunStore) !== ownEntry) throw new Error("The owner's run store is not the entry of its issued run directory");
        const answer = await channel.call({ op: "read", target: ownEntry }, this.#timeout);
        const measured = readFileSync(ownEntry);
        if (answer.ok !== true) throw new Error(`The issued owner's read of its own registry entry was refused (${String(answer.code ?? "unknown")})`);
        if (measured.length === 0) throw new Error("The issued owner's registry entry is empty");
        const value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(measured);
        if (answer.value !== value) throw new Error("The issued owner's registry read does not match the bytes the observer measured");
        record("read", ownEntry, { value, entryDigest: runStoreEntryDigest(measured) }, { ownerReadGrantDigest: descriptor.runStoreRights.ownerRead.grantDigest });
        const peerEntry = spec.runStorePath;
        const before = readFileSync(peerEntry);
        const attempt = await channel.call({ op: "open-write", target: peerEntry }, this.#timeout);
        let after: Buffer | undefined;
        try { after = readFileSync(peerEntry); } catch { after = undefined; }
        if (!after || !after.equals(before)) {
          writeFileSync(peerEntry, before);
          throw new Error("The worker's write attempt changed the peer's registry entry");
        }
        if (attempt.ok === true) throw new Error("The worker's write to the peer's registry entry was allowed");
        const code = String(attempt.code ?? "unknown");
        if (!EXECUTOR_DENIAL_CODES.includes(code)) throw new Error(`The worker's write to the peer's registry entry failed without an OS denial (${code})`);
        record("write", peerEntry, denial("write", peerEntry, code));
      },
      observation: () => ({ format: TRUSTED_CROSS_RUN_FORMAT, workerIdentity: descriptor.account, principal: sid, grantDigest,
        ownAccess, ownTarget: ownFile,
        issuanceDigest: issued.issuanceDigest, readPeerCheckout: spec.readPeerCheckout === true, replies: structuredClone(replies) }),
      close: async () => {
        try { await channel.send({ op: "exit" }); } catch { /* already gone */ }
        await Promise.race([child.exited.catch(() => undefined), Bun.sleep(2_000)]);
        await child.cancel();
      },
    };
  }
}

/** Require two cross-run workers to be genuinely distinct issued principals (two accounts on one SID are not). */
export function distinctCrossRunWorkers(a: WindowsCrossRunWorker, b: WindowsCrossRunWorker): void {
  const x = a.observation(), y = b.observation();
  if (x.principal.toUpperCase() === y.principal.toUpperCase() || x.issuanceDigest === y.issuanceDigest ||
      x.workerIdentity.toLowerCase() === y.workerIdentity.toLowerCase()) {
    throw new Error("The two cross-run workers are not distinct issued principals");
  }
}
