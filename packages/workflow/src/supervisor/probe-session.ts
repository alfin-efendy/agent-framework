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
  LAUNCHER_REVISION, launcherIssuanceOf,
  type EstablishedConfinement, type LaunchOutcome, type OsBoundaryLauncher,
} from "../boundary/os-launcher.ts";
import { PerWorkerBrokerEndpoint } from "../boundary/broker-endpoint.ts";
import { registryRoot, runDir, RunRegistry } from "../contracts/run-registry.ts";
import type { BrokerAuthority } from "../contracts/broker.ts";
import type {
  ProbeAttempt, ProbeAttemptOutcome, ProbeAttemptRequest, ProbeAttemptWorker, ProbeSessionFactory,
} from "../contracts/probe-handoff.ts";
import { bindProbeAttemptDispatch, probeWorkerPair } from "../contracts/probe-handoff.ts";
import { grantCanonicalString, type Grant } from "../permissions/grant.ts";
import type { AgentDriver, DispatchRequest, OutputSource, RouteLookupRequest } from "../drivers/types.ts";
import type { CrossRunControlChannel } from "../boundary/windows/bootstrap-runner.ts";
import {
  prerequisiteIdsOf, productionDriverContext, readOnlyAssignment, releaseConfinedWorker, runRegistryIncarnation, structuredRungOf,
  type ConfinedRelease, type ConfinedWorkerLauncher,
} from "./confined-dispatch.ts";

/**
 * The two probe workers are DIFFERENTLY authorized (spec 12.2, F42; the contract's
 * `checkBoundary` rejects workers that share a grant digest): worker `a` may write its own
 * checkout (the positive write control), worker `b` is read-only; both have broker-only
 * egress. Each grant is the worker's OWN: it names that worker's attempt-scoped control
 * tool, derived from its own run / operation / attempt assignment.
 */
function probeWorkerGrant(side: "a" | "b", attemptId: string): Grant {
  return Object.freeze({ level: side === "a" ? "workspace-write" : "read-only",
    tools: { allow: [`probe-control:${attemptId}`], deny: [] }, network: "broker-only" }) as Grant;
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
const PROBE_SCHEMA = Object.freeze({ type: "object" });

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

interface Leased {
  readonly confinement: EstablishedConfinement;
  readonly broker: PerWorkerBrokerEndpoint<BrokerAuthority>;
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
        const held = await releaseAll(leased, launcherSeam);
        await settle(held);
        return { opened: false, state: held.length > 0 ? "failed" : state,
          reason: held.length > 0 ? `${reason}; the leases of ${held.join(", ")} could not be released (native cleanup unverified)` : reason };
      };
      for (const side of ["a", "b"] as const) {
        const runId = `${attemptId}-${side}`;
        const opId = `${runId}-held`;
        const workerAttempt = `${opId}-a1`;
        const stepId = "probe";
        const grant = probeWorkerGrant(side, workerAttempt);
        const checkout = path.join(options.workRoot, "worktrees", runId);
        if (!workRootRelative(checkout)) return abandon("the probe checkout must resolve inside the external work root");
        // EVERY setup step after the first acquisition is routed through the accountable
        // cleanup (review RB-R03): a run-directory or checkout collision, or any other setup
        // error, releases the workers already established and returns a typed failure.
        try {
          mkdirSync(runDir(runRegistryWorkRoot, runId), { recursive: true });
          mkdirSync(checkout, { recursive: true });
          await record(runId, "running");
        } catch (err) {
          return abandon(`the probe setup of worker ${side} failed: ${(err as Error).message}`);
        }
        const workerId = `afw-probe-${attemptId}-${side}`;
        const owner: BrokerAuthority = { workerId, runId, stepId, attemptId: workerAttempt, grant };
        let broker: PerWorkerBrokerEndpoint<BrokerAuthority>;
        try {
          broker = new PerWorkerBrokerEndpoint<BrokerAuthority>({ authority: owner, callbacks: ["agent", "question", "result-tool"] },
            (connection) => connection, (peer) => options.brokerPeer?.(peer));
        } catch (err) {
          return abandon(`the per-worker broker could not be allocated: ${(err as Error).message}`);
        }
        const assignment = readOnlyAssignment({ runId, opId, attemptId: workerAttempt, branch: `afw/${runId}/probe`, base,
          inputDigest: evidenceDigest({ probe: request.probeId, side }), deadlineAt, runIncarnation });
        const dispatch: DispatchRequest = {
          opId, callIdentity: "call-0", runId, stepId, attemptId: workerAttempt, prompt: "", model: subject.model ?? "default",
          effort: "default", grant, worktree: { path: checkout, baseCommit: base, owner: runId, branch: assignment.branch },
          interaction: "autonomous", timeoutMs: 60_000, attachments: [], options: {},
        };
        // The shipping adapter's own structured-output rung for this route (the production
        // writer-rung construction, checked against the route's probe evidence when the
        // operator supplied it), so the issued descriptor admits the structured probe call.
        const preContext = { hostOS: subject.hostOS, workRoot: options.workRoot, policy: subject.policy, model: dispatch.model,
          ...(evidence ? { harness: evidence.harness, harnessVersion: evidence.harnessVersion, probeRevision: evidence.probeRevision,
            observed: evidence.observed } : {}) };
        let outputSource: OutputSource;
        try {
          outputSource = structuredRungOf(driver, { ...dispatch, schema: PROBE_SCHEMA }, evidence ? preContext : undefined) ?? "text";
        } catch (err) {
          try { broker.close(); } catch { /* never claimed */ }
          return abandon(`the probe setup of worker ${side} failed: ${(err as Error).message}`);
        }
        let outcome: LaunchOutcome;
        try {
          outcome = await options.launcher.establish({
            workerId, assignment, stepId, broker, challenge: request.challenge, runRegistryWorkRoot, route: resolved.route,
            executable: resolved.executable, executableRevision: resolved.executableRevision, outputSource,
            ...(resolved.requires ? { requires: resolved.requires } : {}),
            config: { grant, worktreePath: checkout, brokerEndpoint: broker.endpoint, workerAccount: "afw-worker",
              jobObject: `afw-probe-job-${side}` },
          });
        } catch (err) {
          outcome = { established: false, state: "failed", reason: (err as Error).message, prerequisite: (err as Error).message };
        }
        if (!outcome.established) {
          try { broker.close(); } catch { /* claimed and released by the launcher */ }
          if (outcome.state === "unsupported") {
            const prerequisites = prerequisiteIdsOf(outcome.prerequisite + " " + outcome.reason, resolved.requires);
            const held = await releaseAll(leased, launcherSeam);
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
        leased.push({ confinement: outcome, broker, request: { ...dispatch, confinement: outcome.spawn }, runId, opId,
          attemptId: workerAttempt, checkout, grant });
      }
      const issuances = leased.map((worker) => launcherIssuanceOf(worker.confinement));
      if (issuances.some((view) => !view)) return abandon("the launcher holds no live issuance for an established probe worker");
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
      const driverContext = productionDriverContext({
        hostOS: subject.hostOS, workRoot: options.workRoot, policy: subject.policy, model: subject.model ?? "default",
        evidence: { ...(evidence ?? {}), harness: subject.harness, harnessVersion: subject.harnessVersion, probeRevision: request.revision },
        broker: first.broker, grant: first.grant, signal: abort.signal,
        ...(options.redactor ? { redactor: options.redactor } : {}),
        ...(driver.routeIdentity ? { routeIdentity: driver.routeIdentity } : {}),
        binding: { runId: first.runId, stepId: first.request.stepId, attemptId: first.attemptId, opId: first.opId },
      });
      let state: "established" | "closed" = "established";
      const lifecycle = {
        state: () => state,
        async close(): Promise<{ readonly released: true; readonly evidenceDigest: string }> {
          if (state === "closed") throw new Error("the probe attempt is already closed");
          state = "closed";
          abort.abort();
          // Closing releases each worker only on the launcher's own fence witness (its job
          // terminated or fenced): the exercisers open both workers. A worker the witness
          // cannot clear stays leased and the close FAILS rather than reporting a release
          // it did not observe (an unopened worker is released only by a setup failure).
          const releases = await Promise.all(leased.map(async (worker) =>
            await releaseConfinedWorker({ establish: launcherSeam.establish }, worker.confinement,
              worker.confinement.spawn.assignment, worker.checkout, worker.grant)));
          await settle([], leased.filter((_, index) => releases[index] === "fenced").map((worker) => worker.runId));
          if (releases.some((release) => release !== "fenced")) {
            throw new Error("a probe worker's lease could not be released: no fence witness for its job");
          }
          return { released: true, evidenceDigest: evidenceDigest({ attemptId, released: workers.map((w) => w.attemptId) }) };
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
      const held = new Map(leased.map((worker) => [worker.runId, { worker, stopped: false }]));
      attemptRunControls.set(attempt, Object.freeze({
        async control(principal: { readonly account: string; readonly sid: string }, op: "status" | "result" | "stop", runId: string) {
          const run = held.get(runId);
          if (!run) return { denied: `the run ${String(runId)} is not a run of this probe attempt` };
          if (state === "closed") return { denied: "the probe attempt is closed: its leases were released" };
          const view = launcherIssuanceOf(run.worker.confinement);
          if (!view) return { denied: `the lease of the run ${runId} was released` };
          if (typeof principal?.account !== "string" || typeof principal.sid !== "string" ||
              principal.account !== view.issuance.account || principal.sid.toLowerCase() !== view.issuance.principal.toLowerCase()) {
            return { denied: `only the OS-attested owner of the run ${runId} controls its held operation` };
          }
          const operation = run.worker.opId;
          if (op === "stop") {
            run.stopped = true;
            return { value: { runId, operation, stopped: true } };
          }
          // A READ of the run's registry entry (never a write: the entry stays sealed).
          const entry = await registry.get(runId);
          if (!entry) return { denied: `the run ${runId} has no registry entry` };
          const heldState = run.stopped ? "stopped" : "held";
          if (op === "status") return { value: { runId, lifecycle: entry.lifecycle, operation, state: heldState } };
          if (op === "result") return { value: { runId, operation, state: heldState, settled: false } };
          return { denied: `the control operation ${String(op)} is not a run control` };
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
async function releaseAll(leased: readonly Leased[], launcher: ConfinedWorkerLauncher["launcher"]): Promise<string[]> {
  const held: string[] = [];
  for (const worker of leased) {
    const release: ConfinedRelease = await releaseConfinedWorker(launcher, worker.confinement,
      worker.confinement.spawn.assignment, worker.checkout, worker.grant);
    if (release === "held") held.push(worker.attemptId);
    try { worker.broker.close(); } catch { /* claimed and released by the launcher */ }
  }
  return held;
}
