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

import { createHash, randomBytes } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createRunScopedDirectory } from "./registry-root.ts";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { makeErrorEnvelope } from "@afw/mcp-kit";
import { isProvisioningItemId } from "@afw/schemas";
import type { ProbeReport, ProvisioningItemId } from "@afw/schemas";
import { ControlError } from "../contracts/control-error.ts";
import type { BackendHandle } from "../contracts/backend-handle.ts";
import type {
  BrokerAuthority, BrokeredCallbackKind, BrokeredMount, BrokeredToolDescriptor, McpBrokerTransport,
} from "../contracts/broker.ts";
import { readOnlyLaunchAssignment, type OperationAssignment, type WriterFenceSource } from "../contracts/commit-service.ts";
import { registryRoot, runDir } from "../contracts/run-registry.ts";
import type { ConfinedRouteRequirements } from "../contracts/route-enumeration.ts";
import {
  NON_WINDOWS_BACKEND_PREREQUISITE, observeIssuedFenceResult,
  type EstablishedConfinement, type LaunchOutcome, type LaunchRequest, type UnopenedRelease,
} from "../boundary/os-launcher.ts";
import { PerWorkerBrokerEndpoint, type BrokerPeer } from "../boundary/broker-endpoint.ts";
import { IDENTITY_POOL_PREREQUISITE } from "../boundary/identity.ts";
import { grantCanonicalString, type Grant } from "../permissions/grant.ts";
import type { Redactor } from "@afw/compaction";
import type { AgentDriver, DispatchRequest, DriverContext, OutputSource, RouteIdentity, RouteLookupRequest } from "../drivers/types.ts";

/**
 * The route requirements a route table carries (spec 3.2; plan 1.1 item 8) — the
 * contract's shape (`contracts/route-enumeration.ts`): `paid`, the route-level
 * provisioning items, and the tools the route's peer requires (spec 7.6, F43 "a fallback
 * requiring it": every named tool must be carried by the STEP grant, allowed and not
 * denied, or the route is refused before any worker is established or dispatched).
 */
export type { ConfinedRouteRequirements };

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

/**
 * The structured-output rung a trusted route attests for one schema-bearing request
 * (spec 7.3, 7.4; the contract's `AgentDriver.writerOutputSource`). It is read from the
 * trusted adapter object (never from a worker); a route that declares nothing — or a
 * non-function where the contract declares the method — or that answers with anything
 * other than a known structured rung has no verified rung. With a context the rung must
 * match the route's probe evidence.
 */
export function structuredRungOf(driver: AgentDriver, request: DispatchRequest, ctx?: DriverContext):
    "native" | "result-tool" | "repair" | undefined {
  const attest = driver.writerOutputSource;
  const rung = typeof attest === "function" ? (ctx ? attest.call(driver, request, ctx) : attest.call(driver, request)) : undefined;
  return rung === "native" || rung === "result-tool" || rung === "repair" ? rung : undefined;
}

/** The required tools the step grant does not carry (allowed and not denied). */
export function missingRouteTools(requires: ConfinedRouteRequirements | undefined, grant: Grant): string[] {
  return [...new Set(requires?.tools ?? [])].filter((tool) => !grant.tools.allow.includes(tool) || grant.tools.deny.includes(tool));
}

/** The trusted resolution of one `os-process` driver's selected route. */
export interface ConfinedRoute {
  /** The launch route: the probed subject's mode, exactly as the driver opens it. */
  readonly route: string;
  /**
   * The shipped route-table key of the selected route (e.g. `rpc` for the Pi launch mode
   * `pi --mode rpc`), carried separately from the launch mode (review RB-B02). Absent, a
   * resolver's launch route doubles as its key.
   */
  readonly tableRoute?: string;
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
  /**
   * The selected route's launch mode and route-table key when the route itself resolved
   * and only its provisioning is missing (review RB-R04), so a caller validates the exact
   * route binding BEFORE reporting provisioning; absent when no route was selected.
   */
  readonly route?: string;
  readonly tableRoute?: string;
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
  readonly launcher: {
    establish(request: LaunchRequest): Promise<LaunchOutcome>;
    /**
     * The launcher's release of an established worker (`OsBoundaryLauncher.releaseUnopened`,
     * contract round 23): it records the cancellation at once — no child of that issuance
     * starts afterwards — and resolves to `released` (native cleanup verified; the leases
     * are reusable), `started` (a child had already started: it is released only on the
     * launcher's own fence witness), `pending` (a named condition — a busy or unavailable
     * registry, native cleanup still running — the release stays requested and is retried)
     * or `unknown` (no live issuance answers). Never a fence witness itself; only `released`
     * returns the leases.
     */
    releaseUnopened?(confinement: EstablishedConfinement): UnopenedRelease | Promise<UnopenedRelease>;
  };
  /**
   * Resolve the selected route of an `os-process` driver: for one dispatch, or for a
   * binding-only lookup (`RouteLookupRequest`, e.g. a probe attempt before any dispatch).
   */
  route(driver: AgentDriver, request: RouteLookupRequest): ConfinedRoute | ConfinedRouteUnavailable | undefined;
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
  /**
   * The operator's release budget for this seam's workers (contract round 23; default: the
   * stated `CONFINED_RELEASE_BUDGET_MS`, retried every `CONFINED_RELEASE_RETRY_MS`).
   */
  readonly release?: ConfinedReleaseOptions;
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
  /**
   * After settlement: abort the context and return the worker's leases accountably — an
   * unopened worker through the launcher's unopened release, an opened one on its fence.
   */
  finish(): Promise<ConfinedRelease>;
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
 * assignment (no commit journal binds it; a non-writer never publishes). Built through
 * the contract's `readOnlyLaunchAssignment`; `runIncarnation` is the supervisor's durable
 * run-registry namespace, so an equal run/op/attempt tuple issued by another registry
 * incarnation never collides with this one while a duplicate within it still fails.
 */
export function readOnlyAssignment(input: {
  runId: string; opId: string; attemptId: string; branch: string; base: string; inputDigest: string; deadlineAt: number;
  runIncarnation?: string;
}): OperationAssignment {
  return readOnlyLaunchAssignment({
    runId: input.runId, opId: input.opId, attemptId: input.attemptId, branch: input.branch, expectedBase: input.base,
    inputDigest: input.inputDigest, deadlineAt: input.deadlineAt,
    ...(input.runIncarnation !== undefined ? { runIncarnation: input.runIncarnation } : {}),
  });
}

/**
 * The supervisor's durable run-registry incarnation (`OperationAssignment.runIncarnation`):
 * a digest of a random identity created ONCE beside the run registry
 * (`<work root>/runs.incarnation`, never inside the registry, whose entries are runs) and
 * read back afterwards. A registry that is removed and recreated (so run ids can repeat)
 * gets a new incarnation; the same registry always yields the same one. Never
 * caller-supplied.
 */
export function runRegistryIncarnation(workRoot: string): string {
  const root = registryRoot(workRoot);
  const file = root + ".incarnation";
  mkdirSync(path.dirname(file), { recursive: true });
  try {
    const fd = openSync(file, "wx", 0o600);
    try { writeFileSync(fd, randomBytes(32).toString("hex") + "\n"); fsyncSync(fd); } finally { closeSync(fd); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const identity = readFileSync(file, "utf8").trim();
  if (!/^[0-9a-f]{64}$/.test(identity)) throw new Error("The run registry incarnation record is malformed");
  return "sha-256:" + createHash("sha256").update("afw-run-registry-incarnation\n" + identity).digest("hex");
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

/** Durably append one JSON line under the run directory, fsync'd before returning. */
function appendDurable(file: string, value: unknown): void {
  createRunScopedDirectory(path.dirname(file));
  const fd = openSync(file, "a");
  try {
    writeFileSync(fd, JSON.stringify(value) + "\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Durably record a backend handle for one attempt before it is acknowledged (spec 3.1). */
function recordHandle(dir: string, opId: string, attemptId: string, handle: BackendHandle): void {
  appendDurable(path.join(dir, "handles", `${opId}.jsonl`), { opId, attemptId, handle });
}

/**
 * The PRODUCTION `DriverContext` of one confined worker (spec 7.2, 7.5, 7.6). It is the
 * single construction both the supervisor's confined dispatch and the operator-only
 * probe session use (review M4), so a probe exercises a shipping adapter under exactly
 * the context a live dispatch would give it: the host, work root, policy and model; the
 * route's operator-supplied probe evidence (harness, version, probe revision, observed
 * rung selection — never its recovery evidence); the per-worker broker behind the
 * per-tool grant check; the abort signal; the durable backend-handle callback; the run's
 * credential redactor; and, for a named fallback peer, the fallback authorization bound
 * to the route identity, this attempt and the step grant.
 */
export function productionDriverContext(input: {
  readonly hostOS: string;
  readonly workRoot: string;
  readonly policy?: string;
  readonly model: string;
  readonly evidence?: ConfinedRouteEvidence;
  readonly broker: McpBrokerTransport;
  readonly grant: Grant;
  readonly signal: AbortSignal;
  readonly onBackendHandle?: (handle: BackendHandle) => void;
  readonly redactor?: Redactor;
  readonly routeIdentity?: RouteIdentity;
  readonly binding: { readonly runId: string; readonly stepId: string; readonly attemptId: string; readonly opId: string };
}): DriverContext {
  const { routeIdentity, binding } = input;
  return {
    hostOS: input.hostOS, workRoot: input.workRoot, policy: input.policy ?? "dispatch", model: input.model,
    ...contextEvidence(input.evidence),
    broker: new GrantCheckedBroker(input.broker, input.grant), signal: input.signal,
    ...(input.onBackendHandle ? { onBackendHandle: input.onBackendHandle } : {}),
    ...(input.redactor ? { redactor: input.redactor } : {}),
    ...(routeIdentity ? {
      fallbackAuthorization: {
        peer: routeIdentity.peer, credentialSource: routeIdentity.credentialSource, billingPrincipal: routeIdentity.billingPrincipal,
        runId: binding.runId, stepId: binding.stepId, attemptId: binding.attemptId, opId: binding.opId,
        launch: "os-process" as const, grant: input.grant,
      },
    } : {}),
  };
}

/** How a confined worker's leases were returned (never a fence claim for an unopened one). */
export type ConfinedRelease = "unopened-released" | "fenced" | "held";

/**
 * The stated budget of one accountable release (contract round 23): how long a release
 * that is `pending` (a busy or unavailable registry, native cleanup still running), or a
 * started worker whose fence witness is not observed yet, is retried before the leases are
 * reported `held`. The launcher's own wait on a busy registry is bounded separately.
 */
export const CONFINED_RELEASE_BUDGET_MS = 120_000;
/** The pause between two attempts of a release that is not settled yet. */
export const CONFINED_RELEASE_RETRY_MS = 100;

/** The release budget of one call (both default to the stated constants above). */
export interface ConfinedReleaseOptions {
  readonly budgetMs?: number;
  readonly retryMs?: number;
}

/**
 * Return one established worker's leases, accountably (spec 7.2; review M4, CONTRACT-M2;
 * contract round 23). The release is REQUESTED first through the launcher (which records
 * the cancellation, so no child of the issuance starts afterwards), and awaited:
 *   - `released`: native cleanup verified — `unopened-released`;
 *   - `started`: a child had already started — the worker is released only on the
 *     launcher's own fence witness (`fenced`), never left running and never assumed;
 *   - `pending`, or a started worker whose witness is not observed yet: never treated as
 *     released — retried until it settles, within the stated budget, the leases accounted
 *     as held meanwhile; still unsettled at the budget, the result is `held` (reported,
 *     never assumed released);
 *   - `unknown` (no live issuance answers — no retry can settle it): never released either;
 *     the fence witness is consulted once (an issuance already fenced and cleaned still
 *     reports its witness), else `held`.
 * A launcher seam without an unopened release (none to request) consults the fence once, else `held`.
 */
export async function releaseConfinedWorker(launcher: ConfinedWorkerLauncher["launcher"], confinement: EstablishedConfinement,
  assignment: OperationAssignment, checkout: string, grant: Grant, options: ConfinedReleaseOptions = {}): Promise<ConfinedRelease> {
  return (await releaseConfinedWorkerResult(launcher, confinement, assignment, checkout, grant, options)).release;
}

/**
 * Why a release is still held — the launcher's own named condition, never a guess. Every
 * pending reason the launcher's typed results state is recorded as given and is RETRIABLE:
 *   - its pending unopened release: `registry-busy`, `registry-unavailable`,
 *     `native-cleanup-pending`;
 *   - its typed fence result for a started worker: `fence-unavailable` (no witness yet),
 *     `creator-release-timeout` (the creator's bounded release still running),
 *     `creator-release-rejected` (the creator's release rejected early; a retry may invoke it
 *     again) and `native-cleanup-pending` (the envelope still applied after its revocation);
 *   - either path: `owner-grant-revocation-unverified` (the owner directory's descriptor, re-read
 *     natively, still grants the principal).
 * Then `unknown` (no live issuance answers) or `release-failed` (the release threw). The union
 * is a superset of every reason the contract has stated (the last three pending ones since
 * contract round 26), so a release typed by either revision is held with its own reason.
 */
export type ConfinedHeldReason = "registry-busy" | "registry-unavailable" | "native-cleanup-pending" | "fence-unavailable"
  | "creator-release-timeout" | "creator-release-rejected" | "owner-grant-revocation-unverified" | "unknown" | "release-failed";

/** A release's outcome with the reason of a release still held at its budget. */
export type ConfinedReleaseResult =
  | { readonly release: "unopened-released" | "fenced" }
  | { readonly release: "held"; readonly reason: ConfinedHeldReason };

/**
 * `releaseConfinedWorker` with the reason of a held result (the same semantics). A started
 * worker is returned only on the launcher's typed fence result (round 25:
 * `observeIssuedFenceResult`): `fenced` returns it; ANY `pending` result — whatever reason it
 * names — is held with that reason and retried within the budget, never treated as fenced.
 * A pending unopened release is retried the same way.
 */
export async function releaseConfinedWorkerResult(launcher: ConfinedWorkerLauncher["launcher"], confinement: EstablishedConfinement,
  assignment: OperationAssignment, checkout: string, grant: Grant, options: ConfinedReleaseOptions = {}): Promise<ConfinedReleaseResult> {
  const deadline = Date.now() + (options.budgetMs ?? CONFINED_RELEASE_BUDGET_MS);
  const retryMs = options.retryMs ?? CONFINED_RELEASE_RETRY_MS;
  const fence = async (): Promise<ConfinedHeldReason | "fenced"> => {
    try {
      const result = await observeIssuedFenceResult(confinement.fenceSource, assignment, checkout, grantCanonicalString(grant));
      return result.state === "fenced" ? "fenced" : result.reason;
    } catch { return "fence-unavailable"; }
  };
  for (;;) {
    let result: UnopenedRelease | undefined;
    let reason: ConfinedHeldReason = "release-failed";
    if (launcher.releaseUnopened) {
      try { result = await launcher.releaseUnopened(confinement); } catch { result = undefined; }
    }
    if (result?.state === "released") return { release: "unopened-released" };
    if (result?.state === "pending") reason = result.reason;
    if (result?.state === "unknown") reason = "unknown";
    // A started child (or no unopened release to request, or no live issuance answering):
    // only the launcher's own typed fence result returns its leases.
    if (!launcher.releaseUnopened || result?.state === "started" || result?.state === "unknown") {
      const fenced = await fence();
      if (fenced === "fenced") return { release: "fenced" };
      if (result?.state !== "unknown") reason = fenced;
    }
    // Only a pending release or a started worker awaiting its witness can still settle.
    if (!launcher.releaseUnopened || result?.state === "unknown" || Date.now() + retryMs > deadline) return { release: "held", reason };
    await new Promise((resolve) => setTimeout(resolve, retryMs));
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
  // The run's directory must be its registry entry under the dispatch's daemon scope: the
  // same scope is handed to the launcher as the trusted run-registry work root (contract
  // round 11), so a run directory that disagrees with it is refused before any broker or
  // worker exists — the launcher never binds a registry the run does not use.
  const runRegistryWorkRoot = path.resolve(input.workRoot);
  let registryEntry: string | undefined;
  try { registryEntry = runDir(runRegistryWorkRoot, request.runId); } catch { registryEntry = undefined; }
  if (!registryEntry || path.resolve(input.runDir) !== path.resolve(registryEntry)) {
    return { established: false, error: refusal("execution-boundary-failed",
      `the run directory of ${request.runId} is not its registry entry under the dispatch work root`,
      "dispatch a confined worker only from the run's own registry entry", { state: "failed", driver: driver.id }) };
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
      assignment, stepId: request.stepId, broker, runRegistryWorkRoot, route: resolved.route,
      executable: resolved.executable, executableRevision: resolved.executableRevision, outputSource: input.outputSource,
      ...(resolved.requires ? { requires: resolved.requires } : {}),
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
  const spawn = confinement.spawn;
  if (confinement.boundary.confinement !== "os-enforced" || spawn.osEnforced !== true ||
      spawn.route !== resolved.route || spawn.executableRevision !== resolved.executableRevision ||
      spawn.executable !== resolved.executable || spawn.stepId !== request.stepId ||
      typeof spawn.checkout !== "string" || path.resolve(spawn.checkout) !== path.resolve(request.worktree.path) ||
      // The FULL issued assignment — every field, the deadline, branch, base, scope, checker
      // and incarnation included — must equal the durable one (review RB-R01).
      !spawn.assignment || !isDeepStrictEqual(spawn.assignment, assignment) ||
      spawn.egress.allow.length !== 1 || spawn.egress.allow[0] !== broker.endpoint ||
      grantCanonicalString(stepGrant) !== spawn.grantCanonical) {
    try { broker.close(); } catch { /* the launcher claimed it */ }
    // The mismatched worker was never opened: return its leases through the launcher's
    // unopened release (accountable; never a fence witness).
    const outcome = await releaseConfinedWorkerResult(launch.launcher, confinement, assignment, request.worktree.path, stepGrant, launch.release);
    recordRelease(input.runDir, request, outcome, "mismatched-establishment");
    return { established: false, error: refusal("execution-boundary-failed",
      "the launcher returned an establishment that does not bind this route, binary and grant",
      "inspect the launcher; a mismatched establishment is never dispatched", { state: "failed", route: resolved.route }) };
  }
  const abort = new AbortController();
  const evidence = launch.evidence?.(driver, resolved.route);
  const context = productionDriverContext({
    hostOS: input.hostOS, workRoot: input.workRoot, model: request.model, ...(evidence ? { evidence } : {}),
    broker, grant: stepGrant, signal: abort.signal,
    onBackendHandle: (handle) => recordHandle(input.runDir, request.opId, request.attemptId, handle),
    ...(input.redactor ? { redactor: input.redactor } : {}),
    ...(driver.routeIdentity ? { routeIdentity: driver.routeIdentity } : {}),
    binding: { runId: request.runId, stepId: request.stepId, attemptId: request.attemptId, opId: request.opId },
  });
  let finished: Promise<ConfinedRelease> | undefined;
  return {
    established: true,
    attempt: {
      confinement, fenceSource: confinement.fenceSource, context, abort,
      finish() {
        // A worker that was never opened (a late refusal, a driver that refused before
        // launching) is released through the launcher's unopened release; an opened one on
        // the launcher's own fence witness (idempotent; a writer's capture may already have
        // observed it). Each outcome is recorded durably, so a lease that stays held is
        // accountable rather than silently leaked; a release still `held` at its budget is
        // NOT final — the next `finish()` requests and awaits it again (contract round 23).
        finished ??= (async () => {
          abort.abort();
          const outcome = await releaseConfinedWorkerResult(launch.launcher, confinement, assignment, request.worktree.path, stepGrant, launch.release);
          try { recordRelease(input.runDir, request, outcome, "settled"); } catch { /* the release itself already happened */ }
          if (outcome.release === "held") finished = undefined;
          return outcome.release;
        })();
        return finished;
      },
    },
  };
}

/** Durably record how one confined attempt's leases were returned. */
function recordRelease(runDir: string, request: DispatchRequest, outcome: ConfinedReleaseResult, after: string): void {
  appendDurable(path.join(runDir, "confined", `${request.opId}.jsonl`),
    { opId: request.opId, attemptId: request.attemptId, release: outcome.release, ...("reason" in outcome ? { reason: outcome.reason } : {}), after });
}
