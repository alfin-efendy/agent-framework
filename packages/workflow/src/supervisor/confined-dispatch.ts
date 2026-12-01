// Confined dispatch through the trusted OS boundary launcher (spec 7.2, 7.3, 7.5,
// 12.2, Decision 5; plan phase-1-wave-6-7 section 4, W6-WIRE deliverable 1).
//
// For an `os-process` driver the supervisor establishes ONE confined worker per
// attempt, in this order, on the trusted side only:
//   1. resolve the driver's selected route through the operator's trusted route
//      resolver: the launch mode (the probed subject's mode), the executable and the
//      CONTENT DIGEST of the resolved binary (never a path);
//   2. allocate the per-worker broker FIRST — a live loopback listener owned by exactly
//      this attempt, whose network peers are mapped to an authority ONLY by the
//      runner's injected principal resolver (absent one, every network peer is refused);
//   3. call `launcher.establish` with the durable assignment (the writer's bound
//      assignment, or the read-only assignment of a non-writer bound to the same run,
//      operation, attempt, checkout and base), the step grant and the route;
//   4. map the outcome: `unsupported` → `execution-boundary-unavailable` naming the
//      provisioning prerequisites; `failed` and `busy` → their OWN typed failures,
//      never "unavailable";
//   5. on success, hand back the launcher's confinement (attached to the request), its
//      fence source (passed into the writer binding), and the production
//      `DriverContext`: the per-worker broker (through which the driver mounts the
//      attempt-scoped result tool), a grant-checked tool mount, the durable
//      backend-handle callback, the abort signal and the fallback authorization bound
//      to the route identity and the step grant.
//
// The launcher and its Windows backends are INJECTED by the operator's trusted
// composition; nothing here imports a concrete backend, and nothing here is reachable
// from a client route. A client can neither supply a launcher nor a confinement.

import { createHash } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { makeErrorEnvelope } from "@afw/mcp-kit";
import { isProvisioningItemId } from "@afw/schemas";
import type { ProbeReport, ProvisioningItemId } from "@afw/schemas";
import { ControlError } from "../contracts/control-error.ts";
import type { BackendHandle } from "../contracts/backend-handle.ts";
import type {
  BrokerAuthority, BrokeredCallbackKind, BrokeredMount, BrokeredToolDescriptor, McpBrokerTransport,
} from "../contracts/broker.ts";
import type { OperationAssignment, WriterFenceSource } from "../contracts/commit-service.ts";
import {
  NON_WINDOWS_BACKEND_PREREQUISITE, observeIssuedFence,
  type EstablishedConfinement, type LaunchOutcome, type LaunchRequest,
} from "../boundary/os-launcher.ts";
import { PerWorkerBrokerEndpoint, type BrokerPeer } from "../boundary/broker-endpoint.ts";
import { IDENTITY_POOL_PREREQUISITE } from "../boundary/identity.ts";
import { grantCanonicalString, type Grant } from "../permissions/grant.ts";
import type { Redactor } from "@afw/compaction";
import type { AgentDriver, DispatchRequest, DriverContext, OutputSource } from "../drivers/types.ts";

/** The route requirements a route table carries (spec 3.2; plan 1.1 item 8). */
export interface ConfinedRouteRequirements {
  /** The route spends the operator's paid quota. */
  readonly paid?: boolean;
  /** The route-level provisioning items the route needs (e.g. `route.acp-generic.peer`). */
  readonly routeItems?: readonly ProvisioningItemId[];
  /**
   * The tools the route's peer requires to operate (spec 7.6, F43 "a fallback requiring
   * it"): a route (typically a named fallback peer) that cannot run without a tool. Every
   * named tool must be carried by the STEP grant (allowed and not denied); otherwise the
   * route is refused before any worker is established or dispatched.
   */
  readonly tools?: readonly string[];
}

/**
 * A route's VERIFIED provider-recovery evidence (spec 3.1, F41): the GATE-2 capability
 * record and its linked probe report for the exact selected route, and the subject and
 * revision they must verify against. Operator-supplied (from the W6-PROBE records) with
 * the route's other probe evidence; never from a request.
 */
export interface RouteRecoveryEvidence {
  readonly record: unknown;
  readonly report: unknown;
  readonly expected: { readonly subject: Extract<ProbeReport, { outcome: "exercised" }>["subject"]; readonly revision: string };
}

/** The operator's per-route probe evidence (see `ConfinedWorkerLauncher.evidence`). */
export type ConfinedRouteEvidence = Pick<DriverContext, "harness" | "harnessVersion" | "probeRevision" | "observed"> & {
  /** The route's verified provider-recovery evidence (F41); absent until the route is probed. */
  readonly recovery?: RouteRecoveryEvidence;
};

/** The driver-context part of the route evidence (the recovery evidence never enters a driver context). */
function contextEvidence(evidence: ConfinedRouteEvidence | undefined): Pick<DriverContext, "harness" | "harnessVersion" | "probeRevision" | "observed"> {
  if (!evidence) return {};
  const { recovery: _recovery, ...rest } = evidence;
  return rest;
}

/** The required tools the step grant does not carry (allowed and not denied). */
export function missingRouteTools(requires: ConfinedRouteRequirements | undefined, grant: Grant): string[] {
  return [...new Set(requires?.tools ?? [])].filter((tool) => !grant.tools.allow.includes(tool) || grant.tools.deny.includes(tool));
}

/** The trusted resolution of one `os-process` driver's selected route. */
export interface ConfinedRoute {
  /** The launch route: the probed subject's mode, exactly as the driver opens it. */
  readonly route: string;
  /** The executable the transport opens (its name, e.g. `claude`). */
  readonly executable: string;
  /** The content digest of the resolved binary (`sha-256:<hex>`), never a path. */
  readonly executableRevision: string;
  /** The route's requirements from its table. */
  readonly requires?: ConfinedRouteRequirements;
}

/** An honest, prerequisite-named reason the route cannot be launched on this runner. */
export interface ConfinedRouteUnavailable {
  readonly unavailable: readonly ProvisioningItemId[];
  readonly reason: string;
}

/**
 * The operator-only confined launch seam (`SupervisorOptions.launcher`). Supplied ONLY
 * by trusted composition (the daemon's options, the trusted `main(argv, serviceOptions)`
 * seam); never by a request.
 */
export interface ConfinedWorkerLauncher {
  /**
   * The trusted launcher whose `establish` issues the confined worker. It must be the
   * SAME instance the production transports open through, so the issued descriptor
   * is the one the transport's `open` admits.
   */
  readonly launcher: { establish(request: LaunchRequest): Promise<LaunchOutcome> };
  /** Resolve the selected route of an `os-process` driver for one dispatch. */
  route(driver: AgentDriver, request: DispatchRequest): ConfinedRoute | ConfinedRouteUnavailable | undefined;
  /**
   * The runner's broker principal resolver: a loopback peer → the worker authority the
   * OS reports it is leased to (process → token user → leased worker). Absent, every
   * network connection to a worker broker is refused (403).
   */
  readonly brokerPeer?: (peer: BrokerPeer) => BrokerAuthority | undefined;
  /**
   * The route's VERIFIED probe evidence (operator-supplied from GATE-2 records): the
   * harness, its version, the probe revision and the observed rung selection. It is
   * merged into the pre-dispatch and dispatch contexts, so a structured writer's rung
   * and the dispatch's settings must match what the route was observed to do. Absent,
   * an evidence-bound structured route attests nothing (refused before dispatch). Its
   * optional `recovery` (the route's capability record and probe report) drives the
   * provider-acceptance recovery plan of each dispatch (F41); it never enters a context.
   */
  evidence?(driver: AgentDriver, route: string): ConfinedRouteEvidence | undefined;
}

/**
 * The pre-dispatch production context of a confined route (before its worker is
 * established): the host, work root, model and the route's operator-supplied probe
 * evidence. Used to ask the route for its writer rung (`writerOutputSource(req, ctx)`).
 */
export function confinedPreContext(launch: ConfinedWorkerLauncher, driver: AgentDriver, request: DispatchRequest,
  base: { readonly hostOS: string; readonly workRoot: string }): DriverContext {
  const resolved = launch.route(driver, request);
  const route = resolved && !("unavailable" in resolved) ? resolved.route : undefined;
  const evidence = route ? launch.evidence?.(driver, route) : undefined;
  return { hostOS: base.hostOS, workRoot: base.workRoot, policy: "dispatch", model: request.model, ...contextEvidence(evidence) };
}

/**
 * The selected route of a confined dispatch and its operator-supplied recovery evidence
 * (F41), resolved through the same trusted resolver the establishment uses. `undefined`
 * when the route does not resolve (the establishment then refuses it).
 */
export function confinedRouteOf(launch: ConfinedWorkerLauncher, driver: AgentDriver, request: DispatchRequest):
    { readonly route: string; readonly recovery?: RouteRecoveryEvidence } | undefined {
  const resolved = launch.route(driver, request);
  if (!resolved || "unavailable" in resolved) return undefined;
  const recovery = launch.evidence?.(driver, resolved.route)?.recovery;
  return { route: resolved.route, ...(recovery ? { recovery } : {}) };
}

/** The established confined attempt the dispatch path drives. */
export interface ConfinedAttempt {
  readonly confinement: EstablishedConfinement;
  readonly fenceSource: WriterFenceSource;
  readonly context: DriverContext;
  readonly abort: AbortController;
  /** After settlement: observe the issued fence (releasing the lease once terminated), then close. */
  finish(): Promise<void>;
}

/** The refusal of a confined establishment, already typed. */
export type ConfinedOutcome = { readonly established: true; readonly attempt: ConfinedAttempt } |
  { readonly established: false; readonly error: ControlError };

function refusal(code: string, message: string, remediation: string, details: Record<string, unknown>, retriable = false): ControlError {
  return new ControlError(makeErrorEnvelope({ code, message, remediation, retriable, details }));
}

/**
 * The provisioning ids a launcher refusal names: the vocabulary ids in its prerequisite
 * text (after the backends land, `missing()` returns only ids) plus the known runner
 * strings, plus the route's own route-level requirements.
 */
export function prerequisiteIdsOf(text: string, requires?: ConfinedRouteRequirements): ProvisioningItemId[] {
  const ids = new Set<ProvisioningItemId>();
  for (const token of text.split(/[\s,;()]+/)) if (isProvisioningItemId(token)) ids.add(token);
  if (text.includes(NON_WINDOWS_BACKEND_PREREQUISITE)) ids.add("os.windows-host" as ProvisioningItemId);
  if (text.includes(IDENTITY_POOL_PREREQUISITE)) {
    for (const id of ["os.worker-accounts", "os.worker-sids", "os.worker-credential-refs"]) {
      if (isProvisioningItemId(id)) ids.add(id);
    }
  }
  for (const id of requires?.routeItems ?? []) ids.add(id);
  return [...ids];
}

/** Map a launcher refusal onto the typed dispatch refusal (never `failed`/`busy` → unavailable). */
export function launchRefusal(outcome: Extract<LaunchOutcome, { established: false }>, route: string,
  requires?: ConfinedRouteRequirements): ControlError {
  if (outcome.state === "unsupported") {
    const prerequisites = prerequisiteIdsOf(outcome.prerequisite + " " + outcome.reason, requires);
    return refusal("execution-boundary-unavailable",
      `the confined worker for route ${route} cannot be established on this runner: ${outcome.reason}`,
      "provision the named runner prerequisites; the run is refused rather than launched unconfined",
      { state: "unsupported", route, prerequisites });
  }
  if (outcome.state === "busy") {
    return refusal("execution-boundary-busy",
      `the confined worker for route ${route} could not be leased now: ${outcome.reason}`,
      "retry once a provisioned worker identity is released", { state: "busy", route }, true);
  }
  return refusal("execution-boundary-failed",
    `the confined worker for route ${route} failed to establish: ${outcome.reason}`,
    "inspect the launcher backends and the bootstrap observation; a failed establishment is a defect, not a prerequisite",
    { state: "failed", route });
}

/**
 * The read-only launch assignment of a NON-writer operation: bound to the same run,
 * operation, attempt, branch and base as the dispatch, with no permitted change, so the
 * launcher's handle and fence bind exactly this attempt. It is never a commit
 * assignment (no commit journal binds it; a non-writer never publishes).
 */
export function readOnlyAssignment(input: {
  runId: string; opId: string; attemptId: string; branch: string; base: string; inputDigest: string; deadlineAt: number;
}): OperationAssignment {
  return Object.freeze({
    runId: input.runId, opId: input.opId, attemptId: input.attemptId, branch: input.branch, expectedBase: input.base,
    permitted: [], checker: { id: "read-only-operation", revision: 1, digest: "sha-256:" + "0".repeat(64) },
    inputDigest: input.inputDigest, deadlineAt: input.deadlineAt,
  }) as unknown as OperationAssignment;
}

/**
 * A broker transport whose `mount` refuses any non-result-tool callback the step grant
 * does not allow (plan 1.1 item 9: the per-tool grant check). The result tool of the
 * attempt is always mountable on its own attempt; an `agent` or `question` callback
 * named for a tool must be in the grant's allow list and not in its deny list.
 */
export class GrantCheckedBroker implements McpBrokerTransport {
  constructor(private readonly inner: McpBrokerTransport, private readonly grant: Grant) {}
  get endpoint(): string { return this.inner.endpoint; }
  get workerId(): string { return this.inner.workerId; }
  permittedCallbacks(): readonly BrokeredCallbackKind[] { return this.inner.permittedCallbacks(); }
  async mount(descriptor: BrokeredToolDescriptor): Promise<BrokeredMount> {
    if (descriptor.kind !== "result-tool") {
      const allowed = this.grant.tools.allow.includes(descriptor.name) && !this.grant.tools.deny.includes(descriptor.name);
      if (!allowed) throw new Error("Broker mount denied: the step grant does not allow this tool");
    }
    return this.inner.mount(descriptor);
  }
}

/** Durably record a backend handle for one attempt before it is acknowledged (spec 3.1). */
function recordHandle(dir: string, opId: string, attemptId: string, handle: BackendHandle): void {
  const file = path.join(dir, "handles", `${opId}.jsonl`);
  mkdirSync(path.dirname(file), { recursive: true });
  const fd = openSync(file, "a");
  try {
    writeFileSync(fd, JSON.stringify({ opId, attemptId, handle }) + "\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Everything the establishment needs from the dispatch path. */
export interface ConfinedDispatchInput {
  readonly launch: ConfinedWorkerLauncher;
  readonly driver: AgentDriver;
  readonly request: DispatchRequest;
  readonly assignment: OperationAssignment;
  readonly stepGrant: Grant;
  readonly outputSource: OutputSource;
  readonly runDir: string;
  readonly hostOS: string;
  readonly workRoot: string;
  readonly redactor?: Redactor;
}

function workerIdOf(attemptId: string): string {
  return "afw-w-" + createHash("sha256").update(attemptId, "utf8").digest("hex").slice(0, 32);
}

/**
 * Establish one confined worker for a dispatch (steps 1-5 above). Never throws for a
 * refusal: the typed `ControlError` is returned so the caller fails the run closed.
 */
export async function establishConfinedWorker(input: ConfinedDispatchInput): Promise<ConfinedOutcome> {
  const { launch, driver, request, assignment, stepGrant } = input;
  const resolved = launch.route(driver, request);
  if (!resolved) {
    return { established: false, error: refusal("execution-boundary-failed",
      `no trusted route resolution exists for the os-process driver "${driver.id}"`,
      "configure the operator's confined route resolver for every os-process driver", { state: "failed", driver: driver.id }) };
  }
  if ("unavailable" in resolved) {
    return { established: false, error: refusal("execution-boundary-unavailable",
      `the route of driver "${driver.id}" is unavailable on this runner: ${resolved.reason}`,
      "provision the named prerequisites", { state: "unsupported", driver: driver.id, prerequisites: [...resolved.unavailable] }) };
  }
  if (!/^sha-256:[0-9a-f]{64}$/.test(resolved.executableRevision) || /[\\/]/.test(resolved.executable)) {
    return { established: false, error: refusal("execution-boundary-failed",
      `the route of driver "${driver.id}" did not resolve to an executable name and a binary content digest`,
      "resolve the executable by name and pin the content digest of the resolved binary", { state: "failed", driver: driver.id }) };
  }
  // A route whose requirement names a tool the STEP grant does not carry is refused here,
  // before any broker, worker or dispatch exists (spec 7.6, F43 "a fallback requiring
  // it"): a named fallback peer (one bound by a fallback authorization) is refused
  // `fallback-tool-denied`, any other route `route-tool-denied`. The grant is the
  // receiver-derived step grant, so a narrowed resume that removed the tool refuses it.
  const missingTools = missingRouteTools(resolved.requires, stepGrant);
  if (missingTools.length > 0) {
    const fallback = driver.routeIdentity !== undefined;
    return { established: false, error: refusal(fallback ? "fallback-tool-denied" : "route-tool-denied",
      `the ${fallback ? "fallback " : ""}route ${resolved.route} of driver "${driver.id}" requires ${missingTools.join(", ")}, ` +
        "which the step grant does not carry",
      "grant the required tool to the step, or select a route that does not require it",
      { route: resolved.route, driver: driver.id, fallback, tools: missingTools }) };
  }
  const workerId = workerIdOf(request.attemptId);
  const owner: BrokerAuthority = {
    workerId, runId: request.runId, stepId: request.stepId, attemptId: request.attemptId, grant: stepGrant,
  };
  // (2) The per-worker broker FIRST: an in-process invocation presents the resolved
  // authority itself; a network peer is mapped ONLY by the runner's principal resolver.
  let broker: PerWorkerBrokerEndpoint<BrokerAuthority>;
  try {
    broker = new PerWorkerBrokerEndpoint<BrokerAuthority>({ authority: owner, callbacks: ["agent", "question", "result-tool"] },
      (connection) => connection, (peer) => launch.brokerPeer?.(peer));
  } catch (err) {
    return { established: false, error: refusal("execution-boundary-failed",
      `the per-worker broker could not be allocated: ${(err as Error).message}`,
      "free a loopback port for the worker broker", { state: "failed", driver: driver.id }) };
  }
  // (3) Establish through the launcher with the durable assignment.
  let outcome: LaunchOutcome;
  try {
    outcome = await launch.launcher.establish({
      workerId,
      config: {
        grant: stepGrant, worktreePath: path.resolve(request.worktree.path), brokerEndpoint: broker.endpoint,
        workerAccount: "afw-worker", jobObject: "afw-job-" + workerId,
      },
      assignment, stepId: request.stepId, broker, route: resolved.route,
      executable: resolved.executable, executableRevision: resolved.executableRevision, outputSource: input.outputSource,
    });
  } catch (err) {
    outcome = { established: false, state: "failed", reason: (err as Error).message, prerequisite: (err as Error).message };
  }
  if (!outcome.established) {
    try { broker.close(); } catch { /* the launcher claimed and released it */ }
    return { established: false, error: launchRefusal(outcome, resolved.route, resolved.requires) };
  }
  const confinement = outcome;
  // A launcher that does not present a verified OS confinement is never accepted, and the
  // COMPLETE issued binding is confirmed before any dispatch (review M1): the route, the
  // executable name and its binary digest, the grant, the step, the exact durable
  // assignment, the checkout and the per-worker broker as the only egress destination.
  const spawn = confinement.spawn as typeof confinement.spawn & {
    readonly executable?: string; readonly stepId?: string; readonly checkout?: string; readonly assignment?: OperationAssignment;
  };
  if (confinement.boundary.confinement !== "os-enforced" || spawn.osEnforced !== true ||
      spawn.route !== resolved.route || spawn.executableRevision !== resolved.executableRevision ||
      spawn.executable !== resolved.executable || spawn.stepId !== request.stepId ||
      typeof spawn.checkout !== "string" || path.resolve(spawn.checkout) !== path.resolve(request.worktree.path) ||
      !spawn.assignment || spawn.assignment.runId !== assignment.runId || spawn.assignment.opId !== assignment.opId ||
      spawn.assignment.attemptId !== assignment.attemptId || spawn.assignment.inputDigest !== assignment.inputDigest ||
      spawn.egress.allow.length !== 1 || spawn.egress.allow[0] !== broker.endpoint ||
      grantCanonicalString(stepGrant) !== spawn.grantCanonical) {
    try { broker.close(); } catch { /* the launcher claimed it */ }
    return { established: false, error: refusal("execution-boundary-failed",
      "the launcher returned an establishment that does not bind this route, binary and grant",
      "inspect the launcher; a mismatched establishment is never dispatched", { state: "failed", route: resolved.route }) };
  }
  const abort = new AbortController();
  const routeIdentity = driver.routeIdentity;
  const evidence = launch.evidence?.(driver, resolved.route);
  const context: DriverContext = {
    hostOS: input.hostOS, workRoot: input.workRoot, policy: "dispatch", model: request.model, ...contextEvidence(evidence),
    broker: new GrantCheckedBroker(broker, stepGrant), signal: abort.signal,
    onBackendHandle: (handle) => recordHandle(input.runDir, request.opId, request.attemptId, handle),
    ...(input.redactor ? { redactor: input.redactor } : {}),
    ...(routeIdentity ? {
      fallbackAuthorization: {
        peer: routeIdentity.peer, credentialSource: routeIdentity.credentialSource, billingPrincipal: routeIdentity.billingPrincipal,
        runId: request.runId, stepId: request.stepId, attemptId: request.attemptId, opId: request.opId,
        launch: "os-process" as const, grant: stepGrant,
      },
    } : {}),
  };
  let finished = false;
  return {
    established: true,
    attempt: {
      confinement, fenceSource: confinement.fenceSource, context, abort,
      async finish() {
        if (finished) return;
        finished = true;
        abort.abort();
        // Observe the issued fence once: a terminated job releases the identity and
        // broker lease through the launcher's own fence source (idempotent; a writer's
        // capture may already have observed it).
        await observeIssuedFence(confinement.fenceSource, assignment, request.worktree.path,
          grantCanonicalString(stepGrant)).catch(() => undefined);
      },
    },
  };
}
