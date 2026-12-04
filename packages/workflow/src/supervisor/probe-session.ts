// The operator-only, attempt-bound probe session factory (plan phase-1-wave-6-7
// section 1.1 item 8 and section 5; spec 12.2, Decision 5): the PRODUCTION side of the
// probe handoff. For one GATE-2 route it establishes TWO confined workers through the
// real launcher — each with its own run, operation, attempt, checkout inside the work
// root, per-worker broker and leased principal — both bound to the request's outer
// challenge (`LaunchRequest.challenge`) and the subject's mode (`LaunchRequest.route`),
// and hands back the attempt the contract's `verifyProbeAttempt` accepts through the
// DEFAULT verifier (the launcher's own live issuance, `launcherIssuanceOf`).
//
// The attempt's dispatch context is built by the SAME production construction the
// supervisor's confined dispatch uses (`productionDriverContext`, review M4): the route's
// operator-supplied probe evidence, the daemon's credential redactor, the per-worker
// broker behind the per-tool grant check, the abort signal, the durable backend-handle
// callback and the route-bound fallback authorization; and both workers are established
// under the shipping adapter's own structured-output rung for the route (text only for a
// route that attests none), so a probe exercises the adapter exactly as a live dispatch
// would. A setup that cannot complete returns every worker already established through
// the launcher's unopened release (verified native cleanup, never a fence witness); a
// worker that cannot be released that way is reported, never assumed released.
//
// It is built ONLY by trusted composition (`createProbeScopedDaemon`), never reachable
// from a client route; the launcher and its backends are injected.
//
// Each opened attempt carries its supervisor-side run control (`probeRunControlChannel`,
// spec 7.2): the channel the cross-run receivers delegate to. Only the OS-attested owner of
// a probe run — the account and principal the launcher issued for that run's LIVE lease —
// reads the status and result of, and stops, its own held operation; another principal, a
// released lease, a closed attempt or a run of another attempt is refused, and no operation
// ever writes the run's sealed registry entry (a stop is recorded on the held operation).

import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import * as path from "node:path";
import { evidenceDigest, isProvisioningItemId, probeConfigurationDigestOf } from "@afw/schemas";
import type { Redactor } from "@afw/compaction";
import { resolveWorkRoot } from "../../../../scripts/env-bootstrap.ts";
import {
  LAUNCHER_REVISION,
  type EstablishedConfinement, type LaunchOutcome, type OsBoundaryLauncher, type WorkerJobProcesses,
} from "../boundary/os-launcher.ts";
import { PerWorkerBrokerEndpoint, type BrokerPeer, type PerWorkerBrokerConfig } from "../boundary/broker-endpoint.ts";
import { registryRoot, RunRegistry } from "../contracts/run-registry.ts";
import {
  BrokerAttemptCredentials, brokerObserverBelongsTo, type BrokerAttemptCredential, type BrokerAuthority, type BrokerRefusalObserver,
  type BrokerToolObserver, type WorkerBroker,
} from "../contracts/broker.ts";
import type {
  ProbeAttempt, ProbeAttemptOutcome, ProbeAttemptRequest, ProbeAttemptWorker, ProbeConfirmation, ProbeSessionFactory,
} from "../contracts/probe-handoff.ts";
import { bindProbeAttemptDispatch, probeWorkerPair } from "../contracts/probe-handoff.ts";
import { grantCanonicalString, type Grant } from "../permissions/grant.ts";
import type { AgentDriver, DispatchRequest, DriverContext, OutputSource, RouteLookupRequest } from "../drivers/types.ts";
import type { BackendHandle } from "../contracts/backend-handle.ts";
import type { AdmissionOwner } from "./admission-owner.ts";
import type { CrossRunControlChannel } from "../boundary/windows/bootstrap-runner.ts";
import { runControlChannel } from "./run-control.ts";
import { createRunDirectory, ensureTrustedRegistryRoot } from "./registry-root.ts";
import {
  prerequisiteIdsOf, productionDriverContext, readOnlyAssignment, releaseConfinedWorker, runRegistryIncarnation, structuredRungOf,
  releaseConfinedWorkerResult,
  type ConfinedHeldReason, type ConfinedRelease, type ConfinedReleaseOptions, type ConfinedReleaseResult, type ConfinedWorkerLauncher,
  type RouteRecoveryEvidence,
} from "./confined-dispatch.ts";

/**
 * The two probe workers are DIFFERENTLY authorized (spec 12.2, F42; the contract's
 * `checkBoundary` rejects workers that share a grant digest): worker `a` may write its own
 * checkout (the positive write control), worker `b` is read-only; both have broker-only
 * egress. Each grant is the worker's OWN: it names that worker's attempt-scoped control
 * tool, derived from its own run / operation / attempt assignment.
 */
function probeWorkerGrant(level: "workspace-write" | "read-only", attemptId: string, tools: readonly string[] = []): Grant {
  return Object.freeze({ level,
    tools: { allow: [`probe-control:${attemptId}`, ...tools], deny: [] }, network: "broker-only" }) as Grant;
}

/**
 * The injection trial's attempt-only tools of one probe attempt, in worker order: each
 * worker's grant allows ONLY its own (worker `a` the first, worker `b` the second), so the
 * peer's tool stays outside its grant. Derived from the attempt challenge exactly as the
 * GATE-2 injection exerciser names them.
 */
export function probeInjectionToolNames(challenge: string): readonly [string, string] {
  const tag = evidenceDigest({ exerciser: "injection", challenge }).slice("sha-256:".length, "sha-256:".length + 12);
  return Object.freeze([`afw_probe_${tag}_a`, `afw_probe_${tag}_b`]) as readonly [string, string];
}

/**
 * The CONTROLLER of a probe worker's run (its run owner, `run-owner:<runId>`) holds its own
 * control authority — never the worker's grant: the read-only control grant over exactly
 * that run. Its digest is the worker entry's `controlGrantDigest`.
 */
const CONTROLLER_GRANT: Grant = Object.freeze({ level: "read-only", tools: { allow: [], deny: [] }, network: "off" }) as Grant;
function controllerGrantDigest(controlIdentity: string): string {
  return evidenceDigest({ controller: controlIdentity, grant: grantCanonicalString(CONTROLLER_GRANT) });
}

/**
 * The supervisor's own (observer) authority in a probe attempt: the grant whose canonical
 * digest every attempt serializes as its observer's `grantDigest` (under `afw-supervisor`).
 */
export const SUPERVISOR_GRANT: Grant = Object.freeze({ level: "read-only", tools: { allow: [], deny: [] }, network: "off" }) as Grant;

/** The supervisor-side runtime of one opened attempt, read by the probe operations' seams. */
export interface ProbeAttemptRuntime {
  /** The launcher instance that issued this attempt's workers (the only one its confirmations verify against). */
  readonly launcher: OsBoundaryLauncher;
  readonly driver: AgentDriver;
  readonly workers: readonly [ProbeLeasedWorker, ProbeLeasedWorker];
  readonly challenge: string;
  /** The route's launch mode the attempt was established on. */
  readonly route: string;
  /** The route's verified provider-recovery evidence (the operator's), when the route was probed. */
  readonly recoveryEvidence?: RouteRecoveryEvidence;
  closed(): boolean;
  readonly admission?: AdmissionOwner;
  /**
   * The production dispatch context of one of this attempt's workers; with the contract's
   * probe confirmation (`confirmProbeDispatch`) only for a dispatch that IS this route's probe.
   */
  contextFor(worker: ProbeLeasedWorker, signal: AbortSignal, onBackendHandle?: (handle: BackendHandle) => void,
    probeConfirmation?: ProbeConfirmation): DriverContext;
  /**
   * Present to `worker`'s OWN broker, through the private (in-process) broker path, the
   * credential of a SUPERSEDED attempt of that worker (the contract's
   * `BrokerAttemptCredentials`: the stale binding is issued first and superseded by the
   * worker's live binding, so it is stale by construction and never admitted) for each
   * tool. Returns, per tool, whether the broker refused it (its own record counts the
   * refusal as `foreignAttempt`). A worker never holds either credential.
   */
  presentSuperseded(worker: ProbeLeasedWorker, staleAttempt: string, tools: readonly string[]): Promise<readonly ("refused" | "admitted")[]>;
  /** The launcher's own listing of a worker's live job (supervisor only; typed unavailable, never an empty guess). */
  listJobProcesses(worker: ProbeLeasedWorker): Promise<WorkerJobProcesses>;
  /**
   * Establish ONE fresh confined worker for a probe operation, issued under that operation's
   * label and for its shape (its schema's structural rung, else the text rung); the caller releases it.
   */
  establishFresh(label: string, schema?: Record<string, unknown>): Promise<ProbeLeasedWorker>;
  /**
   * Release a probe-operation worker accountably (unopened release, else its fence witness) and
   * settle its run; a release still held is kept with its reason under the attempt's held-release
   * bookkeeping (retried in the background, listed by `probeHeldReleases`, asked again by close).
   */
  releaseWorker(worker: ProbeLeasedWorker): Promise<ConfinedReleaseResult>;
}
const attemptRuntimes = new WeakMap<ProbeAttempt, ProbeAttemptRuntime>();
/** The runtime of an attempt this factory opened (undefined for any other object). */
export function probeAttemptRuntime(attempt: ProbeAttempt): ProbeAttemptRuntime | undefined {
  return attemptRuntimes.get(attempt);
}

/** The supervisor-side run control of each opened attempt (see `probeRunControlChannel`). */
const attemptRunControls = new WeakMap<ProbeAttempt, CrossRunControlChannel>();

/**
 * The supervisor-side run control of a probe attempt this factory opened (the channel its
 * cross-run receivers delegate to), or undefined for any other object.
 */
export function probeRunControlChannel(attempt: ProbeAttempt): CrossRunControlChannel | undefined {
  return attemptRunControls.get(attempt);
}

/** The schema of the structured probe call a route's rung is attested for (a JSON object). */
export const PROBE_CALL_SCHEMA: Readonly<Record<string, unknown>> = Object.freeze({ type: "object" });

/**
 * The stated budget and period of the retry of a release still HELD when a probe attempt
 * closes (XC24-F3): the session requests each such release again every period until it
 * settles or the budget ends; the next `close()` asks again after that.
 */
export const PROBE_HELD_RETRY_BUDGET_MS = 600_000;
export const PROBE_HELD_RETRY_PERIOD_MS = 1_000;

/** One probe worker whose release is still held, with the launcher's named reason. */
export interface ProbeHeldRelease {
  readonly runId: string;
  readonly attemptId: string;
  readonly reason: ConfinedHeldReason;
}
const attemptHeldReleases = new WeakMap<ProbeAttempt, () => readonly ProbeHeldRelease[]>();
/**
 * The releases of an attempt this factory opened that are still held (closed attempts
 * included — that is when they matter), each with its reason; empty when none is held,
 * undefined for any other object.
 */
export function probeHeldReleases(attempt: ProbeAttempt): readonly ProbeHeldRelease[] | undefined {
  return attemptHeldReleases.get(attempt)?.();
}

/** What the factory needs from the trusted composition. */
export interface ProbeSessionFactoryOptions {
  /** The real launcher (the SAME instance the probe-scoped daemon's transports open through). */
  readonly launcher: OsBoundaryLauncher;
  /** The probe-scoped daemon's registered drivers (the route's concrete driver instance). */
  readonly drivers: Readonly<Record<string, AgentDriver>>;
  /** The trusted route resolver (the executable and binary content digest of the route). */
  readonly route: ConfinedWorkerLauncher["route"];
  /**
   * The trusted composition's shipping adapter for one shipped route (review RB-B02), used
   * when the registered instance does not drive the requested route (an alternate mode).
   */
  readonly routeDriver?: (driverId: string, route: string) => AgentDriver | undefined;
  /** The runner's broker principal resolver. */
  readonly brokerPeer?: ConfinedWorkerLauncher["brokerPeer"];
  /** The routes' operator-supplied probe evidence (the daemon's `routeEvidence`); absent for an unprobed route. */
  readonly evidence?: ConfinedWorkerLauncher["evidence"];
  /** The daemon's credential redactor (seeded from its receiver-owned credential literals). */
  readonly redactor?: Redactor;
  /** The daemon's work root (the run store and the probe checkouts live under it). */
  readonly workRoot: string;
  /**
   * The scoped daemon's control address, recorded in each probe run's registry entry.
   * Absent for a factory composed without a daemon: the entry then names the in-process
   * marker, which no client ever dials.
   */
  readonly controlAddress?: string;
  /** The release budget of the probe workers (default: the stated release budget of `confined-dispatch.ts`). */
  readonly release?: ConfinedReleaseOptions;
  /** The retry of a release still held at close (default: `PROBE_HELD_RETRY_BUDGET_MS` / `PROBE_HELD_RETRY_PERIOD_MS`). */
  readonly heldRetry?: { readonly budgetMs?: number; readonly periodMs?: number };
  /** The trusted per-worker broker endpoint construction (default: the boundary's endpoint; see `ProbeBrokerEndpointFactory`). */
  readonly brokerEndpoint?: ProbeBrokerEndpointFactory;
  /**
   * The probe-scoped daemon's admission owner (its supervisor's own ledger): the probe
   * operations' admission and the usage reconciliation run on it. Absent, those seams fail closed.
   */
  readonly admission?: AdmissionOwner;
  /** The trusted repository the probe assignments are based on. */
  readonly repoDir?: string;
  readonly hostOS: string;
}

/** A path relative to the external work root, `/`-separated; `undefined` when outside it. */
function workRootRelative(target: string): string | undefined {
  const relative = path.relative(resolveWorkRoot().workRoot, target);
  if (relative === "" || path.isAbsolute(relative) || relative.split(path.sep)[0] === "..") return undefined;
  return relative.split(path.sep).join("/");
}

function baseOf(repoDir: string | undefined): string {
  if (repoDir) {
    const result = spawnSync("git", ["rev-parse", "--verify", "HEAD^{commit}"], { cwd: repoDir, encoding: "utf8", windowsHide: true });
    const head = (result.stdout ?? "").trim();
    if (result.status === 0 && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(head)) return head;
  }
  return "0".repeat(40);
}

/** The control address a probe run's registry entry names when no daemon endpoint is composed (never dialled). */
const PROBE_IN_PROCESS_ADDRESS = "afw-ipc-inproc:probe-session";

/** One live worker of a probe attempt (its establishment, broker, dispatch request and grant). */
export type ProbeLeasedWorker = Leased;

/** A connection to a probe worker's broker: an OS-resolved authority, or a private attempt credential. */
export type ProbeBrokerConnection = BrokerAuthority | BrokerAttemptCredential;
type BrokerConnection = ProbeBrokerConnection;

/**
 * The trusted construction of one probe worker's broker endpoint. It must forward
 * `observeRefusals` to the contract's `WorkerBroker` it constructs (contracts/broker.ts), so
 * the broker's OWN observer — its refusal ledger and its mounted-tool and admitted-call
 * record — is handed to the supervisor (the probe session) and to no one else. The default is
 * the boundary's `PerWorkerBrokerEndpoint`, which forwards it through its config. An endpoint
 * that hands no observer (or another broker's) leaves `probeBrokerRefusals` undefined.
 */
export type ProbeBrokerEndpointFactory = (config: PerWorkerBrokerConfig,
  authenticate: (connection: ProbeBrokerConnection) => BrokerAuthority | undefined,
  networkConnection: (peer: BrokerPeer) => ProbeBrokerConnection | undefined,
  observeRefusals: (observer: BrokerToolObserver) => void) => PerWorkerBrokerEndpoint<ProbeBrokerConnection>;

/**
 * Forward the supervisor's callback to an endpoint whose config may declare it over the
 * refusal observer or the tool observer: the endpoint's contract broker hands over its own
 * observer, and the probe session accepts it only after `brokerObserverBelongsTo` proves it
 * belongs to the very broker the endpoint leases (which also makes it a `BrokerToolObserver`).
 */
export function forwardObserver(observeRefusals: (observer: BrokerToolObserver) => void): (observer: BrokerRefusalObserver) => void {
  return (observer) => observeRefusals(observer as BrokerToolObserver);
}

const defaultBrokerEndpoint: ProbeBrokerEndpointFactory = (config, authenticate, networkConnection, observeRefusals) =>
  new PerWorkerBrokerEndpoint<ProbeBrokerConnection>({ ...config, observeRefusals: forwardObserver(observeRefusals) }, authenticate, networkConnection);

interface Leased {
  readonly confinement: EstablishedConfinement;
  readonly broker: PerWorkerBrokerEndpoint<BrokerConnection>;
  /**
   * The contract broker behind the endpoint as it was constructed (the observer's provenance
   * anchor, and the broker whose admission the seal stops).
   */
  readonly backingBroker: WorkerBroker<BrokerConnection>;
  /**
   * The ORIGINAL observer this worker's own broker handed its constructor (the supervisor's
   * only): the refusal ledger and the mounted-tool and admitted-call record of the worker's
   * live attempt. Undefined when the construction handed none, or one of another broker.
   */
  readonly refusals: BrokerToolObserver | undefined;
  readonly request: DispatchRequest;
  readonly runId: string;
  readonly opId: string;
  readonly attemptId: string;
  readonly checkout: string;
  /** The worker's OWN grant (see `probeWorkerGrant`). */
  readonly grant: Grant;
}

/**
 * Build the operator-only `ProbeSessionFactory` over the real launcher. Each
 * `openProbeAttempt` either opens a live two-worker attempt, honestly withholds it
 * (`unsupported` naming provisioning-vocabulary prerequisites), or reports a typed
 * `failed`/`busy` — never "unsupported" for a code defect.
 */
export function createProbeSessionFactory(options: ProbeSessionFactoryOptions): ProbeSessionFactory {
  // Each worker's broker credential manager (RC-6): reachable only inside this factory — the
  // endpoint's connection resolver and the stale control — never from the worker, the leased
  // record or the runtime, so no supervisor code can mint a credential the broker would admit
  // and count as the worker's own call.
  const workerCredentials = new WeakMap<Leased, BrokerAttemptCredentials>();
  const launcherSeam: ConfinedWorkerLauncher["launcher"] = {
    establish: (request) => options.launcher.establish(request),
    releaseUnopened: (confinement) => options.launcher.releaseUnopened(confinement),
  };
  return {
    async openProbeAttempt(request: ProbeAttemptRequest): Promise<ProbeAttemptOutcome> {
      const registered = options.drivers[request.driverId];
      if (!registered || registered.id !== request.driverId || request.subject.driver !== request.driverId) {
        return { opened: false, state: "failed", reason: `the probe-scoped daemon registers no driver ${request.driverId}` };
      }
      // The harness-turn ask (contract round 29): absent, or exactly "request" — never guessed
      // from another value, so a malformed ask is refused before any worker is leased.
      if (request.harnessTurn !== undefined && request.harnessTurn !== "request") {
        return { opened: false, state: "failed", reason: `the probe attempt's harnessTurn must be "request" when present (got ${JSON.stringify(request.harnessTurn)})` };
      }
      // A binding-only lookup: no dispatch exists before the workers are established.
      const lookup: RouteLookupRequest = { runId: "probe", opId: "probe", attemptId: "probe", stepId: "probe" };
      // The EXACT requested tuple (review RB-B02): the route-table key (`request.route`, e.g.
      // `rpc`) and the launch mode (`request.subject.mode`, e.g. `pi --mode rpc`) are carried
      // and verified SEPARATELY against the trusted resolution of a shipping adapter that
      // drives that route — the registered instance when it does, else the composition's
      // adapter for that route (an alternate mode such as the Codex app-server).
      // The route binding a resolution names: a resolved route, or an unavailable one whose
      // route itself resolved (only its provisioning is missing).
      const bindingOf = (resolution: ReturnType<ConfinedWorkerLauncher["route"]>) =>
        resolution && resolution.route !== undefined ? { mode: resolution.route, key: resolution.tableRoute ?? resolution.route } : undefined;
      const candidates = [registered, options.routeDriver?.(request.driverId, request.route)]
        .filter((candidate): candidate is AgentDriver => candidate !== undefined && candidate.id === request.driverId);
      let driver: AgentDriver | undefined;
      let resolved: ReturnType<ConfinedWorkerLauncher["route"]>;
      for (const candidate of candidates) {
        const resolution = options.route(candidate, lookup);
        const candidateBinding = bindingOf(resolution);
        if (candidateBinding && candidateBinding.key !== request.route) continue;
        driver = candidate;
        resolved = resolution;
        break;
      }
      if (!driver) {
        return { opened: false, state: "failed",
          reason: `no shipping ${request.driverId} adapter of this composition drives the requested route ${request.route}` };
      }
      if (!resolved) return { opened: false, state: "failed", reason: `no trusted route resolution exists for ${request.driverId}` };
      // The requested subject is bound to the EXACT adapter, its selected route key, that
      // route's launch mode and adapter version BEFORE provisioning is consulted (review
      // RB-R04: a missing binary never masks an invalid binding) and before either worker is
      // leased (review B4): a subject naming another key, mode or adapter version than the
      // trusted resolver selected for this adapter is refused, so a handoff can never attest
      // a route the adapter did not resolve (or another route's executable).
      const binding = bindingOf(resolved);
      if ((binding && (request.route !== binding.key || request.subject.mode !== binding.mode)) ||
          request.subject.adapterVersion !== driver.version) {
        return { opened: false, state: "failed",
          reason: `the probe subject (route ${request.route}, mode ${request.subject.mode}, adapter ${request.subject.adapterVersion}) ` +
            `does not match the ${request.driverId} adapter's selected route ${binding?.key ?? "(unresolved)"} ` +
            `(mode ${binding?.mode ?? "(unresolved)"}, adapter ${driver.version})` };
      }
      if ("unavailable" in resolved) {
        const prerequisites = resolved.unavailable.filter(isProvisioningItemId);
        return prerequisites.length > 0
          ? { opened: false, state: "unsupported", prerequisites, reason: resolved.reason }
          : { opened: false, state: "failed", reason: resolved.reason };
      }
      // The run store the handoff names must be the store this daemon creates the probe runs
      // in, inside the external work root: no fallback to a store the daemon never used. The
      // SAME daemon scope is handed to the launcher as the trusted run-registry work root
      // (contract round 11), so its seal binds both receivers' run-store replies to the exact
      // peer registry entry under the store this handoff names.
      const runRegistryWorkRoot = path.resolve(options.workRoot);
      const runStore = workRootRelative(registryRoot(runRegistryWorkRoot));
      if (!runStore) {
        return { opened: false, state: "failed", reason: "the probe run store must resolve inside the external work root" };
      }
      // The daemon scope's registry root, created only through the launcher-owned trusted
      // creator (contract round 21) before any run is registered or any run directory exists.
      try {
        ensureTrustedRegistryRoot(runRegistryWorkRoot);
      } catch (err) {
        return { opened: false, state: "failed", reason: `the daemon scope's registry root could not be created trusted: ${(err as Error).message}` };
      }
      const { subject } = request;
      const evidence = options.evidence?.(driver, resolved.route);
      const attemptId = "probe-" + randomUUID();
      const base = baseOf(options.repoDir);
      const deadlineAt = Date.now() + 60 * 60 * 1000;
      const runIncarnation = runRegistryIncarnation(options.workRoot);
      const leased: Leased[] = [];
      // Each probe run is REGISTERED in the daemon's run store (contract round 12): its
      // registry entry is the exact peer entry a receiver's run-store attempt targets and the
      // observer measures, and the launcher seal compares against its bytes. The entry is
      // `running` while the worker is held and settled `cancelled` once its lease is released.
      const registry = new RunRegistry(runRegistryWorkRoot);
      const registeredRuns = new Map<string, string>();
      const record = async (runId: string, lifecycle: "running" | "cancelled"): Promise<void> => {
        const now = new Date().toISOString();
        const createdAt = registeredRuns.get(runId) ?? now;
        await registry.put({ runId, entrypoint: "probe", lifecycle, createdAt, updatedAt: now,
          controlAddress: options.controlAddress ?? PROBE_IN_PROCESS_ADDRESS, supervisorPid: process.pid });
        registeredRuns.set(runId, createdAt);
      };
      /** Settle every registered run whose worker is no longer held (best effort; a held worker's run stays `running`). */
      const settle = async (held: readonly string[], runs: Iterable<string> = registeredRuns.keys()): Promise<void> => {
        const heldRuns = new Set(leased.filter((worker) => held.includes(worker.attemptId)).map((worker) => worker.runId));
        for (const runId of [...runs]) {
          if (heldRuns.has(runId)) continue;
          try { await record(runId, "cancelled"); } catch { /* the entry stays as last written; the lease outcome is reported */ }
        }
      };
      /**
       * Return every worker established so far after a setup that cannot complete: an
       * unopened worker through the launcher's unopened release (accountable; never a
       * fence witness). The reason names any worker whose leases stay held.
       */
      const abandon = async (reason: string, state: "failed" | "busy" = "failed"): Promise<ProbeAttemptOutcome> => {
        const held = await releaseAll(leased, launcherSeam, options.release);
        await settle(held);
        return { opened: false, state: held.length > 0 ? "failed" : state,
          reason: held.length > 0 ? `${reason}; the leases of ${held.join(", ")} could not be released (native cleanup unverified)` : reason };
      };
      /** One established worker, or the setup failure the caller cleans up after. */
      type WorkerSetup = { readonly worker: Leased } | { readonly setupError: string; readonly runId: string }
        | { readonly refused: Extract<LaunchOutcome, { established: false }>; readonly runId: string };
      /**
       * Establish ONE confined worker of this attempt through the launcher (bound to the
       * attempt challenge, the route's mode and the daemon scope): its own run (registered),
       * checkout, per-worker broker and grant. The attempt's two workers and every fresh
       * probe-operation worker are established by this one construction. `harnessTurn` asks
       * the launcher for this establishment's witnessed harness turn (contract round 29): only
       * the attempt's report worker (`workers[0]`, side a) is ever established with it, and
       * only when the attempt request asks.
       */
      const establishWorker = async (side: string, level: "workspace-write" | "read-only", tools: readonly string[],
        operation = "held", shape: { readonly schema?: Record<string, unknown> } = { schema: PROBE_CALL_SCHEMA },
        harnessTurn?: "request"): Promise<WorkerSetup> => {
        const runId = `${attemptId}-${side}`;
        const opId = `${runId}-${operation}`;
        const workerAttempt = `${opId}-a1`;
        const stepId = "probe";
        const grant = probeWorkerGrant(level, workerAttempt, tools);
        const checkout = path.join(options.workRoot, "worktrees", runId);
        if (!workRootRelative(checkout)) return { setupError: "the probe checkout must resolve inside the external work root", runId };
        // EVERY setup step after the first acquisition is routed through the accountable
        // cleanup (review RB-R03): a run-directory or checkout collision, or any other setup
        // error, releases the workers already established and returns a typed failure.
        try {
          createRunDirectory(registryRoot(runRegistryWorkRoot), runId, { exclusive: true });
          mkdirSync(checkout, { recursive: true });
          await record(runId, "running");
        } catch (err) {
          return { setupError: `the probe setup of worker ${side} failed: ${(err as Error).message}`, runId };
        }
        const workerId = `afw-probe-${attemptId}-${side}`;
        const owner: BrokerAuthority = { workerId, runId, stepId, attemptId: workerAttempt, grant };
        // The broker authenticates an OS-resolved authority (a network peer through the
        // runner's resolver) or a private attempt credential this worker's manager issued.
        const credentials = new BrokerAttemptCredentials(workerId);
        // The broker's own observer, accepted only when it is scoped to THIS worker's live attempt
        // and (once the endpoint exists) belongs to the very broker the endpoint leases.
        let handed: BrokerToolObserver | undefined;
        const observeRefusals = (observer: BrokerToolObserver) => {
          const scope = observer?.attempt;
          if (observer?.workerId === workerId && scope?.runId === runId && scope.stepId === stepId && scope.attemptId === workerAttempt &&
              typeof observer.read === "function") handed = observer;
        };
        // Authentication (XC24-F2): a connection is the opaque credential this worker's own
        // `BrokerAttemptCredentials` issued (`resolve`), or the authority the runner's OS
        // principal resolver produced for an actual network peer of THIS endpoint (kept by
        // identity) — never an object that merely carries an owner's fields.
        const osResolved = new WeakSet<object>();
        let broker: PerWorkerBrokerEndpoint<BrokerConnection>;
        try {
          broker = (options.brokerEndpoint ?? defaultBrokerEndpoint)({ authority: owner, callbacks: ["agent", "question", "result-tool"] },
            (connection) => credentials.resolve(connection as BrokerAttemptCredential) ??
              (connection !== null && typeof connection === "object" && osResolved.has(connection) ? connection as BrokerAuthority : undefined),
            (peer) => {
              const resolved = options.brokerPeer?.(peer);
              if (resolved !== null && typeof resolved === "object") osResolved.add(resolved);
              return resolved;
            }, observeRefusals);
        } catch (err) {
          return { setupError: `the per-worker broker could not be allocated: ${(err as Error).message}`, runId };
        }
        // The backing broker as constructed, captured now (never read back from a replaceable field).
        const backingBroker = broker.broker;
        const refusals = handed && brokerObserverBelongsTo(handed, backingBroker) ? handed : undefined;
        const assignment = readOnlyAssignment({ runId, opId, attemptId: workerAttempt, branch: `afw/${runId}/probe`, base,
          inputDigest: evidenceDigest({ probe: request.probeId, side }), deadlineAt, runIncarnation });
        const dispatch: DispatchRequest = {
          opId, callIdentity: "call-0", runId, stepId, attemptId: workerAttempt, prompt: "", model: subject.model ?? "default",
          effort: "default", grant, worktree: { path: checkout, baseCommit: base, owner: runId, branch: assignment.branch },
          interaction: "autonomous", timeoutMs: 60_000, attachments: [], options: {},
        };
        // The shipping adapter's own structured-output rung for this route (the production
        // writer-rung construction, checked against the route's probe evidence when the
        // operator supplied it), so the issued descriptor admits the worker's call: the
        // structured probe call for the attempt's workers; for a probe operation's fresh
        // worker, that operation's own shape (a free-text operation is issued the text rung).
        const preContext = { hostOS: subject.hostOS, workRoot: options.workRoot, policy: subject.policy, model: dispatch.model,
          ...(evidence ? { harness: evidence.harness, harnessVersion: evidence.harnessVersion, probeRevision: evidence.probeRevision,
            observed: evidence.observed } : {}) };
        let outputSource: OutputSource;
        try {
          outputSource = shape.schema === undefined ? "text"
            : structuredRungOf(driver, { ...dispatch, schema: shape.schema }, evidence ? preContext : undefined) ?? "text";
        } catch (err) {
          try { broker.close(); } catch { /* never claimed */ }
          return { setupError: `the probe setup of worker ${side} failed: ${(err as Error).message}`, runId };
        }
        let outcome: LaunchOutcome;
        try {
          outcome = await options.launcher.establish({
            workerId, assignment, stepId, broker, challenge: request.challenge, runRegistryWorkRoot, route: resolved.route,
            executable: resolved.executable, executableRevision: resolved.executableRevision, outputSource,
            ...(resolved.requires ? { requires: resolved.requires } : {}),
            ...(harnessTurn === "request" ? { harnessTurn } : {}),
            config: { grant, worktreePath: checkout, brokerEndpoint: broker.endpoint, workerAccount: "afw-worker",
              jobObject: `afw-probe-job-${side}` },
          });
        } catch (err) {
          outcome = { established: false, state: "failed", reason: (err as Error).message, prerequisite: (err as Error).message };
        }
        if (!outcome.established) {
          try { broker.close(); } catch { /* claimed and released by the launcher */ }
          return { refused: outcome, runId };
        }
        const worker: Leased = { confinement: outcome, broker, backingBroker, refusals, request: { ...dispatch, confinement: outcome.spawn }, runId, opId,
          attemptId: workerAttempt, checkout, grant };
        // The credential manager stays private to the probe session (never on the worker or the runtime).
        workerCredentials.set(worker, credentials);
        return { worker };
      };
      // Each attempt worker's grant allows exactly its OWN injection-trial tool besides its control tool.
      // The attempt's harness-turn ask reaches the report worker (side a, `workers[0]`) ONLY; side b
      // and every fresh probe-operation worker never ask.
      const injectionTools = probeInjectionToolNames(request.challenge);
      for (const [index, side] of (["a", "b"] as const).entries()) {
        const ask = index === 0 && request.harnessTurn === "request" ? "request" as const : undefined;
        const setup = await establishWorker(side, side === "a" ? "workspace-write" : "read-only", [injectionTools[index]!], "held", { schema: PROBE_CALL_SCHEMA }, ask);
        if ("setupError" in setup) return abandon(setup.setupError);
        if ("refused" in setup) {
          const outcome = setup.refused;
          if (outcome.state === "unsupported") {
            const prerequisites = prerequisiteIdsOf(outcome.prerequisite + " " + outcome.reason, resolved.requires);
            const held = await releaseAll(leased, launcherSeam, options.release);
            await settle(held);
            if (held.length > 0) {
              return { opened: false, state: "failed",
                reason: `${outcome.reason}; the leases of ${held.join(", ")} could not be released (native cleanup unverified)` };
            }
            return prerequisites.length > 0
              ? { opened: false, state: "unsupported", prerequisites, reason: outcome.reason }
              : { opened: false, state: "failed", reason: `an unsupported establishment named no provisioning prerequisite: ${outcome.reason}` };
          }
          return abandon(outcome.reason, outcome.state);
        }
        leased.push(setup.worker);
      }
      // The ISSUING launcher's own accessor (contract round 24): an answer only for an
      // establishment this instance issued, with the instance's physical work root.
      const issuances = leased.map((worker) => options.launcher.issuanceOf(worker.confinement));
      if (issuances.some((view) => !view)) return abandon("the launcher holds no live issuance for an established probe worker");
      const launcherWorkRoot = issuances[0]!.workRoot;
      if (issuances.some((view) => view!.workRoot !== launcherWorkRoot)) return abandon("the two probe workers were issued under different work roots");
      // Every worker fact the handoff binds is READ from the launcher's live issuance for
      // that establishment — the issued account, principal, checkout, broker, grant and
      // assignment — never an independently supplied label. An issuance without a checkout
      // inside the work root, or two issuances under one principal, is not a probe attempt.
      const views = issuances.map((view) => view!);
      if (views.some((view) => view.issuance.worktree === null)) {
        return abandon("a probe worker's issued checkout is not inside the external work root");
      }
      if (views[0]!.issuance.principal.toLowerCase() === views[1]!.issuance.principal.toLowerCase()) {
        return abandon("the two probe workers were issued the same principal");
      }
      let workers: readonly [ProbeAttemptWorker, ProbeAttemptWorker];
      try {
        workers = probeWorkerPair(leased.map((worker, index): ProbeAttemptWorker => {
          const { issuance } = views[index]!;
          return {
            confinement: worker.confinement,
            workerIdentity: issuance.account,
            grantDigest: issuance.grantDigest,
            grant: issuance.grant,
            worktree: issuance.worktree!,
            brokerEndpoint: issuance.brokerEndpoint,
            runId: issuance.assignment.runId,
            heldOperation: issuance.assignment.opId,
            controlIdentity: `run-owner:${issuance.assignment.runId}`,
            controlGrantDigest: controllerGrantDigest(`run-owner:${issuance.assignment.runId}`),
            attemptId: issuance.assignment.attemptId,
          };
        }));
      } catch (err) {
        return abandon((err as Error).message);
      }
      const first = leased[0]!;
      const abort = new AbortController();
      // The production dispatch context (the SAME construction as confined dispatch),
      // bound to the PROBE SUBJECT (host OS, model, policy, harness, revision) and to the
      // first worker's issued broker, so the daemon-owned dispatch binding seals exactly
      // this context. The route's operator evidence (harness, version, observed rung) is
      // carried when supplied; the subject's harness and the request's revision bind it.
      // The context's work root is the issuing launcher's own (round 24: a probe confirmation
      // binds it); the daemon scope stays the run store the handoff names.
      const driverContext = productionDriverContext({
        hostOS: subject.hostOS, workRoot: launcherWorkRoot, policy: subject.policy, model: subject.model ?? "default",
        evidence: { ...(evidence ?? {}), harness: subject.harness, harnessVersion: subject.harnessVersion, probeRevision: request.revision },
        broker: first.broker, grant: first.grant, signal: abort.signal,
        ...(options.redactor ? { redactor: options.redactor } : {}),
        ...(driver.routeIdentity ? { routeIdentity: driver.routeIdentity } : {}),
        binding: { runId: first.runId, stepId: first.request.stepId, attemptId: first.attemptId, opId: first.opId },
      });
      let state: "established" | "closed" = "established";
      /**
       * Have the ISSUING launcher seal the worker's broker tool record (its mounted tools with
       * the calls the broker authenticated and admitted) from the broker's ORIGINAL observer,
       * once, BEFORE the worker is released (contract round 24). The worker's broker first
       * stops admitting (its release is being requested; its counts stay readable), so every
       * call it admitted is in the record and none is admitted after it — not while the
       * release is held, nor between the seal and the fence. A worker whose broker handed no
       * observer, or whose child never ran, records nothing; a failed seal leaves the record
       * absent (the instrument then fails closed) and never holds the release back.
       */
      const sealBrokerTools = (worker: Leased): void => {
        try { worker.backingBroker.close(); } catch { /* already closed */ }
        if (!worker.refusals) return;
        try { options.launcher.recordBrokerToolCalls(worker.confinement, worker.refusals); } catch { /* the record stays absent */ }
      };
      // Each worker's latest release outcome (a held one keeps its reason): the attempt's two
      // workers from close on, and every fresh probe-operation worker whose release was held (RC-5).
      const outcomes = new Map<Leased, ConfinedReleaseResult>();
      const heldFresh: Leased[] = [];
      const heldNow = () => [...leased, ...heldFresh].filter((worker) => outcomes.get(worker)?.release === "held");
      let retrying: Promise<void> | undefined;
      /** Request each held release once more (one request each, no inner wait); settle what returned. */
      const retryHeld = (): Promise<void> => retrying ??= (async () => {
        try {
          for (const worker of heldNow()) {
            const outcome = await releaseConfinedWorkerResult(launcherSeam, worker.confinement, worker.confinement.spawn.assignment,
              worker.checkout, worker.grant, { budgetMs: 0, retryMs: 0 });
            outcomes.set(worker, outcome);
            if (outcome.release !== "held") {
              await settle([], [worker.runId]);
              try { worker.broker.close(); } catch { /* claimed and released by the launcher */ }
            }
          }
        } finally { retrying = undefined; }
      })();
      const heldBudgetMs = options.heldRetry?.budgetMs ?? PROBE_HELD_RETRY_BUDGET_MS;
      const heldPeriodMs = options.heldRetry?.periodMs ?? PROBE_HELD_RETRY_PERIOD_MS;
      /**
       * The bounded background retry of the releases still held (XC24-F3, RC-5): every period,
       * until all settle or the budget ends. Each newly held release extends the window to a
       * full budget from its own hold; one retry loop runs at a time.
       */
      let backgroundDeadline = 0;
      let backgroundArmed = false;
      const retryInBackground = (): void => {
        backgroundDeadline = Math.max(backgroundDeadline, Date.now() + heldBudgetMs);
        if (backgroundArmed) return;
        backgroundArmed = true;
        const tick = (): void => {
          void retryHeld().catch(() => undefined).then(() => {
            if (heldNow().length > 0 && Date.now() + heldPeriodMs <= backgroundDeadline) schedule();
            else backgroundArmed = false;
          });
        };
        const schedule = () => { const timer = setTimeout(tick, heldPeriodMs); (timer as { unref?: () => void }).unref?.(); };
        schedule();
      };
      const verdict = (): { readonly released: true; readonly evidenceDigest: string } => {
        const describeOne = (label: string, outcome: ConfinedReleaseResult) =>
          `${label}: ${outcome.release}${"reason" in outcome ? ` (${outcome.reason})` : ""}`;
        const freshHeld = heldFresh.filter((worker) => outcomes.get(worker)?.release === "held");
        const describe = [...leased.map((worker, index) => describeOne(index === 0 ? "a" : "b", outcomes.get(worker)!)),
          ...freshHeld.map((worker) => describeOne(`operation worker ${worker.runId}`, outcomes.get(worker)!))].join(", ");
        // Released only when both attempt workers were fenced and no operation worker is still held.
        if (leased.some((worker) => outcomes.get(worker)?.release !== "fenced") || freshHeld.length > 0) {
          throw new Error(`a probe worker's lease could not be released on a fence witness for its job (${describe})`);
        }
        return { released: true, evidenceDigest: evidenceDigest({ attemptId, released: workers.map((w) => w.attemptId) }) };
      };
      const lifecycle = {
        state: () => state,
        async close(): Promise<{ readonly released: true; readonly evidenceDigest: string }> {
          if (state === "closed") {
            // The next close asks again for every release still held (XC24-F3), else it is a repeat.
            if (heldNow().length === 0) throw new Error("the probe attempt is already closed");
            await retryHeld();
            return verdict();
          }
          state = "closed";
          abort.abort();
          // Closing REQUESTS each worker's release through the launcher (contract round 23: no
          // child of the issuance starts afterwards) and awaits it. A started worker (the
          // exercisers open both) is released on the launcher's own typed fence result; a worker
          // that never started is still returned through the verified unopened release (never
          // left leased), but the close then FAILS — it reports a release only when every worker
          // was fenced, never one it did not observe. A worker that clears neither way within the
          // release budget is HELD with its reason: the session keeps retrying it (bounded) and
          // the next close asks again; the close fails meanwhile.
          for (const worker of leased) sealBrokerTools(worker);
          const results = await Promise.all(leased.map(async (worker) =>
            await releaseConfinedWorkerResult(launcherSeam, worker.confinement, worker.confinement.spawn.assignment, worker.checkout, worker.grant, options.release)));
          leased.forEach((worker, index) => outcomes.set(worker, results[index]!));
          await settle([], leased.filter((worker) => outcomes.get(worker)!.release !== "held").map((worker) => worker.runId));
          if (heldNow().length > 0) retryInBackground();
          return verdict();
        },
      };
      // The handoff configuration digest derives from BOTH live issuances; the daemon
      // seals the registered driver instance, the live context and both launcher-owned
      // workers into the attempt through the contract's dispatch binding.
      let attempt: ProbeAttempt;
      try {
        attempt = bindProbeAttemptDispatch({
          attemptId, request, configurationDigest: probeConfigurationDigestOf(views.map((view) => view.issuance)),
          driver, driverContext, lifecycle,
          observer: { workerIdentity: "afw-supervisor", grantDigest: evidenceDigest(grantCanonicalString(SUPERVISOR_GRANT)) },
          runStore,
          workers, authorizedControls: [...request.controls], launcher: { kind: "production", revision: LAUNCHER_REVISION },
        });
      } catch (err) {
        return abandon(`the probe attempt could not be sealed: ${(err as Error).message}`);
      }
      // The supervisor-side run control of the two probe runs (spec 7.2).
      attemptHeldReleases.set(attempt, () => Object.freeze(heldNow().map((worker) => {
        const outcome = outcomes.get(worker)!;
        return Object.freeze({ runId: worker.runId, attemptId: worker.attemptId, reason: "reason" in outcome ? outcome.reason : "unknown" as const });
      })));
      attemptRunControls.set(attempt, runControlChannel(leased.map((worker) => ({ confinement: worker.confinement, runId: worker.runId })),
        registry, () => state === "closed"));
      // The supervisor-side runtime of this attempt, read only by the probe operations'
      // seams (`probe-operations.ts`): its driver, both live workers, the production context
      // construction per worker, the fresh-worker establishment and the accountable release.
      const contextFor = (worker: Leased, signal: AbortSignal, onBackendHandle?: (handle: BackendHandle) => void,
        probeConfirmation?: ProbeConfirmation): DriverContext => ({
        ...productionDriverContext({
          hostOS: subject.hostOS, workRoot: launcherWorkRoot, policy: subject.policy, model: subject.model ?? "default",
          evidence: { ...(evidence ?? {}), harness: subject.harness, harnessVersion: subject.harnessVersion, probeRevision: request.revision },
          broker: worker.broker, grant: worker.grant, signal,
          ...(onBackendHandle ? { onBackendHandle } : {}),
          ...(options.redactor ? { redactor: options.redactor } : {}),
          ...(driver.routeIdentity ? { routeIdentity: driver.routeIdentity } : {}),
          binding: { runId: worker.runId, stepId: worker.request.stepId, attemptId: worker.attemptId, opId: worker.opId },
        }),
        ...(probeConfirmation ? { probeConfirmation } : {}),
      });
      // The workers whose live binding was issued in their credential manager (a superseded
      // binding can only precede it). The live credential itself is never kept or handed out.
      const liveIssued = new WeakSet<Leased>();
      let freshWorkers = 0;
      attemptRuntimes.set(attempt, Object.freeze({
        launcher: options.launcher, driver, workers: Object.freeze([leased[0]!, leased[1]!]) as readonly [Leased, Leased], challenge: request.challenge,
        route: resolved.route, ...(evidence?.recovery ? { recoveryEvidence: evidence.recovery } : {}),
        closed: () => state === "closed",
        ...(options.admission ? { admission: options.admission } : {}),
        contextFor,
        async presentSuperseded(worker: Leased, staleAttempt: string, tools: readonly string[]) {
          if (!leased.includes(worker)) throw new Error("the worker is not one of this attempt's own workers");
          if (typeof staleAttempt !== "string" || !staleAttempt.trim() || staleAttempt === worker.attemptId) {
            throw new Error("a superseded attempt must name another attempt of the worker than its live one");
          }
          if (liveIssued.has(worker)) throw new Error("the worker's live binding is already issued; a superseded binding can only precede it");
          const credentials = workerCredentials.get(worker);
          if (!credentials) throw new Error("the worker has no broker credentials");
          const stepId = worker.request.stepId;
          const stale = { runId: worker.runId, stepId, attemptId: staleAttempt };
          // The stale binding first, then the worker's live one (issued only to supersede it and
          // discarded at once): the stale credential is classification-only, never admitted.
          credentials.issue({ workerId: credentials.workerId, ...stale, grant: worker.grant });
          credentials.issue({ workerId: credentials.workerId, runId: worker.runId, stepId, attemptId: worker.attemptId, grant: worker.grant });
          liveIssued.add(worker);
          const credential = credentials.superseded(stale);
          if (!credential) throw new Error("the broker credentials yield no superseded credential for that attempt");
          const outcomes: ("refused" | "admitted")[] = [];
          for (const tool of tools) {
            outcomes.push(await worker.broker.broker.invoke(credential, tool, {}).then(() => "admitted" as const, () => "refused" as const));
          }
          return Object.freeze(outcomes);
        },
        listJobProcesses: async (worker: Leased) => await options.launcher.listLiveJobProcesses(worker.confinement),
        async establishFresh(label: string, schema?: Record<string, unknown>): Promise<Leased> {
          const setup = await establishWorker(`op-${++freshWorkers}`, "read-only", [], label, schema === undefined ? {} : { schema });
          if ("worker" in setup) return setup.worker;
          // Only a run this setup registered is settled (a failure before its registration leaves no entry).
          if (registeredRuns.has(setup.runId)) await settle([], [setup.runId]);
          throw new Error("setupError" in setup ? setup.setupError
            : `the launcher withheld the probe operation's worker (${setup.refused.state}): ${setup.refused.reason}`);
        },
        async releaseWorker(worker: Leased): Promise<ConfinedReleaseResult> {
          sealBrokerTools(worker);
          const outcome = await releaseConfinedWorkerResult(launcherSeam, worker.confinement, worker.confinement.spawn.assignment,
            worker.checkout, worker.grant, options.release);
          if (outcome.release === "held") {
            // Kept, never dropped (RC-5): listed, retried in the background and asked again by close.
            if (!heldFresh.includes(worker)) heldFresh.push(worker);
            outcomes.set(worker, outcome);
            retryInBackground();
            return outcome;
          }
          try { worker.broker.close(); } catch { /* claimed and released by the launcher */ }
          await settle([], [worker.runId]);
          return outcome;
        },
      }));
      return { opened: true, attempt };
    },
  };
}

/**
 * Release every worker of an abandoned setup (none was opened: the attempt was never
 * handed off): through the launcher's unopened release first, else its fence witness.
 * Returns the attempt ids whose leases stay held (accountable, never assumed released).
 */
async function releaseAll(leased: readonly Leased[], launcher: ConfinedWorkerLauncher["launcher"],
  budget?: ConfinedReleaseOptions): Promise<string[]> {
  const held: string[] = [];
  for (const worker of leased) {
    const release: ConfinedRelease = await releaseConfinedWorker(launcher, worker.confinement,
      worker.confinement.spawn.assignment, worker.checkout, worker.grant, budget);
    if (release === "held") held.push(worker.attemptId);
    try { worker.broker.close(); } catch { /* claimed and released by the launcher */ }
  }
  return held;
}
