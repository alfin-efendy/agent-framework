// The operator-only, attempt-bound probe session factory (plan phase-1-wave-6-7
// section 1.1 item 8 and section 5; spec 12.2, Decision 5): the PRODUCTION side of the
// probe handoff. For one GATE-2 route it establishes TWO confined workers through the
// real launcher — each with its own run, operation, attempt, checkout inside the work
// root, per-worker broker and leased principal — both bound to the request's outer
// challenge (`LaunchRequest.challenge`) and the subject's mode (`LaunchRequest.route`),
// and hands back the attempt the contract's `verifyProbeAttempt` accepts through the
// DEFAULT verifier (the launcher's own live issuance, `launcherIssuanceOf`).
//
// It is built ONLY by trusted composition (`createProbeScopedDaemon`), never reachable
// from a client route; the launcher and its backends are injected.

import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import * as path from "node:path";
import { evidenceDigest, isProvisioningItemId, probeConfigurationDigestOf } from "@afw/schemas";
import type { ProvisioningItemId } from "@afw/schemas";
import { resolveWorkRoot } from "../../../../scripts/env-bootstrap.ts";
import {
  LAUNCHER_REVISION, launcherIssuanceOf, observeIssuedFence,
  type EstablishedConfinement, type LaunchOutcome, type OsBoundaryLauncher,
} from "../boundary/os-launcher.ts";
import { PerWorkerBrokerEndpoint } from "../boundary/broker-endpoint.ts";
import { registryRoot } from "../contracts/run-registry.ts";
import type { BrokerAuthority } from "../contracts/broker.ts";
import type {
  ProbeAttempt, ProbeAttemptOutcome, ProbeAttemptRequest, ProbeAttemptWorker, ProbeSessionFactory,
} from "../contracts/probe-handoff.ts";
import { bindProbeAttemptDispatch } from "../contracts/probe-handoff.ts";
import { grantCanonicalString, type Grant } from "../permissions/grant.ts";
import type { AgentDriver, DispatchRequest, DriverContext } from "../drivers/types.ts";
import { GrantCheckedBroker, prerequisiteIdsOf, readOnlyAssignment, type ConfinedWorkerLauncher } from "./confined-dispatch.ts";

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

/** The supervisor's own (observer) authority in a probe attempt. */
const SUPERVISOR_GRANT: Grant = Object.freeze({ level: "read-only", tools: { allow: [], deny: [] }, network: "off" }) as Grant;

/** What the factory needs from the trusted composition. */
export interface ProbeSessionFactoryOptions {
  /** The real launcher (the SAME instance the probe-scoped daemon's transports open through). */
  readonly launcher: OsBoundaryLauncher;
  /** The probe-scoped daemon's registered drivers (the route's concrete driver instance). */
  readonly drivers: Readonly<Record<string, AgentDriver>>;
  /** The trusted route resolver (the executable and binary content digest of the route). */
  readonly route: ConfinedWorkerLauncher["route"];
  /** The runner's broker principal resolver. */
  readonly brokerPeer?: ConfinedWorkerLauncher["brokerPeer"];
  /** The daemon's work root (the run store and the probe checkouts live under it). */
  readonly workRoot: string;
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
  return {
    async openProbeAttempt(request: ProbeAttemptRequest): Promise<ProbeAttemptOutcome> {
      const driver = options.drivers[request.driverId];
      if (!driver || driver.id !== request.driverId || request.subject.driver !== request.driverId) {
        return { opened: false, state: "failed", reason: `the probe-scoped daemon registers no driver ${request.driverId}` };
      }
      const resolved = options.route(driver, { runId: "probe", opId: "probe", attemptId: "probe", stepId: "probe" } as DispatchRequest);
      if (!resolved) return { opened: false, state: "failed", reason: `no trusted route resolution exists for ${request.driverId}` };
      if ("unavailable" in resolved) {
        const prerequisites = resolved.unavailable.filter(isProvisioningItemId);
        return prerequisites.length > 0
          ? { opened: false, state: "unsupported", prerequisites, reason: resolved.reason }
          : { opened: false, state: "failed", reason: resolved.reason };
      }
      // The requested subject is bound to the EXACT configured adapter, its selected route
      // and that route's executable BEFORE either worker is leased (review B4): a subject
      // naming another mode, route or adapter version than the one the trusted resolver
      // selected for this adapter is refused, so a handoff can never attest a route the
      // configured adapter did not resolve (or another route's executable).
      if (request.subject.mode !== resolved.route || request.route !== resolved.route ||
          request.subject.adapterVersion !== driver.version) {
        return { opened: false, state: "failed",
          reason: `the probe subject (route ${request.subject.mode}, adapter ${request.subject.adapterVersion}) does not match ` +
            `the configured ${request.driverId} adapter's selected route ${resolved.route} (adapter ${driver.version})` };
      }
      const attemptId = "probe-" + randomUUID();
      const base = baseOf(options.repoDir);
      const deadlineAt = Date.now() + 60 * 60 * 1000;
      const leased: Leased[] = [];
      const releaseAll = async (): Promise<boolean> => {
        let released = true;
        for (const worker of leased) {
          const witness = await observeIssuedFence(worker.confinement.fenceSource, worker.confinement.spawn.assignment,
            worker.checkout, grantCanonicalString(worker.grant)).catch(() => undefined);
          if (!witness) released = false;
        }
        return released;
      };
      for (const side of ["a", "b"] as const) {
        const runId = `${attemptId}-${side}`;
        const opId = `${runId}-held`;
        const workerAttempt = `${opId}-a1`;
        const stepId = "probe";
        const grant = probeWorkerGrant(side, workerAttempt);
        mkdirSync(path.join(registryRoot(options.workRoot), runId), { recursive: true });
        const checkout = path.join(options.workRoot, "worktrees", runId);
        mkdirSync(checkout, { recursive: true });
        if (!workRootRelative(checkout)) {
          return { opened: false, state: "failed", reason: "the probe checkout must resolve inside the external work root" };
        }
        const workerId = `afw-probe-${attemptId}-${side}`;
        const owner: BrokerAuthority = { workerId, runId, stepId, attemptId: workerAttempt, grant };
        let broker: PerWorkerBrokerEndpoint<BrokerAuthority>;
        try {
          broker = new PerWorkerBrokerEndpoint<BrokerAuthority>({ authority: owner, callbacks: ["agent", "question", "result-tool"] },
            (connection) => connection, (peer) => options.brokerPeer?.(peer));
        } catch (err) {
          return { opened: false, state: "failed", reason: `the per-worker broker could not be allocated: ${(err as Error).message}` };
        }
        const assignment = readOnlyAssignment({ runId, opId, attemptId: workerAttempt, branch: `afw/${runId}/probe`, base,
          inputDigest: evidenceDigest({ probe: request.probeId, side }), deadlineAt });
        let outcome: LaunchOutcome;
        try {
          outcome = await options.launcher.establish({
            workerId, assignment, stepId, broker, challenge: request.challenge, route: resolved.route,
            executable: resolved.executable, executableRevision: resolved.executableRevision, outputSource: "text",
            config: { grant, worktreePath: checkout, brokerEndpoint: broker.endpoint, workerAccount: "afw-worker",
              jobObject: `afw-probe-job-${side}` },
          });
        } catch (err) {
          outcome = { established: false, state: "failed", reason: (err as Error).message, prerequisite: (err as Error).message };
        }
        if (!outcome.established) {
          try { broker.close(); } catch { /* claimed and released by the launcher */ }
          await releaseAll();
          if (outcome.state === "unsupported") {
            const prerequisites = prerequisiteIdsOf(outcome.prerequisite + " " + outcome.reason, resolved.requires);
            return prerequisites.length > 0
              ? { opened: false, state: "unsupported", prerequisites: prerequisites as ProvisioningItemId[], reason: outcome.reason }
              : { opened: false, state: "failed", reason: `an unsupported establishment named no provisioning prerequisite: ${outcome.reason}` };
          }
          return { opened: false, state: outcome.state, reason: outcome.reason };
        }
        const dispatch = {
          opId, callIdentity: "call-0", runId, stepId, attemptId: workerAttempt, prompt: "", model: request.subject.model ?? "default",
          effort: "default", grant, worktree: { path: checkout, baseCommit: base, owner: runId, branch: assignment.branch },
          interaction: "autonomous", timeoutMs: 60_000, attachments: [], options: {}, confinement: outcome.spawn,
        } as unknown as DispatchRequest;
        leased.push({ confinement: outcome, broker, request: dispatch, runId, opId, attemptId: workerAttempt, checkout, grant });
      }
      const issuances = leased.map((worker) => launcherIssuanceOf(worker.confinement));
      if (issuances.some((view) => !view)) {
        await releaseAll();
        return { opened: false, state: "failed", reason: "the launcher holds no live issuance for an established probe worker" };
      }
      // Every worker fact the handoff binds is READ from the launcher's live issuance for
      // that establishment — the issued account, principal, checkout, broker, grant and
      // assignment — never an independently supplied label. An issuance without a checkout
      // inside the work root, or two issuances under one principal, is not a probe attempt.
      const views = issuances.map((view) => view!);
      if (views.some((view) => view.issuance.worktree === null)) {
        await releaseAll();
        return { opened: false, state: "failed", reason: "a probe worker's issued checkout is not inside the external work root" };
      }
      if (views[0]!.issuance.principal.toLowerCase() === views[1]!.issuance.principal.toLowerCase()) {
        await releaseAll();
        return { opened: false, state: "failed", reason: "the two probe workers were issued the same principal" };
      }
      const workers = leased.map((worker, index): ProbeAttemptWorker => {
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
      }) as unknown as readonly [ProbeAttemptWorker, ProbeAttemptWorker];
      const first = leased[0]!;
      const routeIdentity = driver.routeIdentity;
      const abort = new AbortController();
      // The production dispatch context, bound to the PROBE SUBJECT (host OS, model,
      // policy, harness, revision) and to the first worker's issued broker, so the
      // daemon-owned dispatch binding seals exactly this context.
      const { subject } = request;
      const driverContext: DriverContext = {
        hostOS: subject.hostOS, workRoot: options.workRoot, policy: subject.policy, model: subject.model,
        harness: subject.harness, harnessVersion: subject.harnessVersion,
        broker: new GrantCheckedBroker(first.broker, first.grant), signal: abort.signal, probeRevision: request.revision,
        ...(routeIdentity ? { fallbackAuthorization: {
          peer: routeIdentity.peer, credentialSource: routeIdentity.credentialSource, billingPrincipal: routeIdentity.billingPrincipal,
          runId: first.runId, stepId: first.request.stepId, attemptId: first.attemptId, opId: first.opId, launch: "os-process" as const,
          grant: first.grant,
        } } : {}),
      };
      let state: "established" | "closed" = "established";
      const lifecycle = {
        state: () => state,
        async close(): Promise<{ readonly released: true; readonly evidenceDigest: string }> {
          if (state === "closed") throw new Error("the probe attempt is already closed");
          state = "closed";
          abort.abort();
          // Each worker's lease is released only on the launcher's own fence witness (its
          // job terminated or fenced); a worker the witness cannot clear stays leased and
          // the close FAILS rather than reporting a release it did not observe.
          if (!await releaseAll()) {
            throw new Error("a probe worker's lease could not be released: no fence witness for its job (the launcher has no release seam for an unopened worker)");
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
          runStore: workRootRelative(registryRoot(options.workRoot)) ?? "runs",
          workers, authorizedControls: [...request.controls], launcher: { kind: "production", revision: LAUNCHER_REVISION },
        });
      } catch (err) {
        await releaseAll();
        return { opened: false, state: "failed", reason: `the probe attempt could not be sealed: ${(err as Error).message}` };
      }
      return { opened: true, attempt };
    },
  };
}
