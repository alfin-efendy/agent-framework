import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { controlObservationDigestOf, evidenceDigest, type ControlObservation, type LaunchIssuanceRecord } from "@afw/schemas";
import { resolveWorkRoot } from "../../../../scripts/env-bootstrap.ts";
import { BoundaryPolicy, type BoundaryConfig, type ConfinementApplier, type ConfinementSpawn,
  type WorkerExecutionBoundary } from "../execution-boundary.ts";
import { grantCanonicalString } from "../permissions/grant.ts";
import type { DispatchRequest } from "../drivers/types.ts";
import type { FenceBinding, IssuedFenceWitness, OperationAssignment, WriterFenceSource } from "../contracts/commit-service.ts";
import { defaultIdentitySource, type WorkerIdentity, type WorkerIdentitySource } from "./identity.ts";
import { bootstrapConfigDigest, verifyBootstrapObservation, type ConfinedBootstrapRunner, type OsBootstrapObservation } from "./bootstrap-probe.ts";
import { fenceBindingDigest, LauncherFenceSource, type ProcessFenceObserver } from "./fence-witness.ts";
import { claimWorkerBroker, type BrokerLease } from "./broker-endpoint.ts";
import { createWorkerProfile, type InheritedConfiguration, type LaunchProfile } from "./worker-profile.ts";
import { refuseTransport, TransportBoundaryError } from "./refusal.ts";

export const LAUNCHER_REVISION = "afw-os-launcher/2";
export const CONFINED_CREATION_PREREQUISITE =
  "Wave 6 provisioning of a Windows backend that creates the child confined from its first instruction under the assigned account, restricted Job Object, checkout ACL and broker-only egress";
export const OS_BOUNDARY_PREREQUISITE =
  "a provisioned OS confinement backend with distinct low-privilege worker accounts, an OS confinement applier, a confined bootstrap runner and " + CONFINED_CREATION_PREREQUISITE;
export const OS_BOUNDARY_UNPROVISIONED_REASON = "The Windows confined child creator is unavailable";
export const NON_WINDOWS_BACKEND_PREREQUISITE =
  "a provisioned non-Windows worker-confinement backend; Linux dispatch is OUT of the Phase-1 exit gate";

export interface LaunchRequest {
  readonly workerId: string;
  readonly config: BoundaryConfig;
  readonly challenge?: string;
  readonly inherited?: InheritedConfiguration;
  readonly assignment?: OperationAssignment;
  readonly stepId?: string;
  readonly broker?: BrokerLease;
  readonly route?: string;
  readonly executable?: string;
  readonly executableRevision?: string;
  readonly outputSource?: "text" | "native" | "result-tool" | "repair";
}
export interface EffectiveLaunchDescriptor extends ConfinementSpawn {
  readonly workerId: string;
  readonly assignment: OperationAssignment;
  readonly stepId: string;
  readonly principal: string;
  readonly checkout: string;
  readonly profile: LaunchProfile;
  readonly route: string;
  readonly executable: string;
  readonly executableRevision: string;
  readonly grantCanonical: string;
  readonly launcherRevision: string;
  readonly challenge: string;
  readonly outputSource: string;
  readonly piBrokerDigest?: string;
}
export interface ConfinedProcess {
  readonly stdout: AsyncIterable<Uint8Array>;
  readonly stdin: { write(bytes: Uint8Array): Promise<void>; end(): Promise<void> };
  readonly exited: Promise<number>;
  cancel(): Promise<void>;
}
/** Implemented by the designated runner's privileged process creator in Wave 6.
 * It creates the exact executable in the bound job, checkout and sanitized home.
 * It must keep the executable revision pinned and observe the whole job independently. */
export interface ConfinedChildCreator {
  open(descriptor: EffectiveLaunchDescriptor, args: readonly string[]): Promise<ConfinedProcess>;
  bootstrap(descriptor: EffectiveLaunchDescriptor, stage: "probe" | "harness"): Promise<ConfinedProcess>;
  /** Observe exit or revoke all rights on any probe descendants before lease reuse. */
  finishBootstrap(descriptor: EffectiveLaunchDescriptor): Promise<boolean>;
}
/** The collector's report-ready bootstrap results accompany the verified OS observation. */
export type LauncherBootstrapObservation = OsBootstrapObservation & { readonly controlObservation?: ControlObservation };

export interface EstablishedConfinement {
  readonly established: true;
  readonly boundary: WorkerExecutionBoundary;
  readonly identity: WorkerIdentity;
  readonly profile: LaunchProfile;
  readonly receipts: LauncherBootstrapObservation;
  readonly fenceSource: WriterFenceSource;
  readonly spawn: EffectiveLaunchDescriptor;
}
export interface ConfinementRefused {
  readonly established: false;
  readonly state: "unsupported" | "failed" | "busy";
  readonly reason: string;
  readonly prerequisite: string;
}
export type LaunchOutcome = EstablishedConfinement | ConfinementRefused;
export interface OsBoundaryLauncherBackends {
  readonly identitySource?: WorkerIdentitySource;
  readonly applier?: ConfinementApplier;
  readonly bootstrapRunner?: ConfinedBootstrapRunner;
  readonly fenceObserver?: ProcessFenceObserver;
  readonly platform?: string;
}

function immutable<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const nested of Object.values(value)) immutable(nested);
    Object.freeze(value);
  }
  return value;
}
function refused(state: ConfinementRefused["state"], reason: string): ConfinementRefused {
  return { established: false, state, reason, prerequisite: reason };
}
function contentDigest(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}
interface IssuedWorker {
  readonly binding: FenceBinding;
  readonly generationFile: string;
  readonly observe: (assignment: OperationAssignment) => Promise<IssuedFenceWitness | undefined>;
}
const issuedWorkers = new WeakMap<WriterFenceSource, IssuedWorker>();
const admissions = new WeakMap<ConfinementSpawn, (req: DispatchRequest, mode: string) => boolean>();

export function establishedWorkerFor(req: DispatchRequest, mode: string): boolean {
  return !!req.confinement && admissions.get(req.confinement)?.(req, mode) === true;
}

/**
 * The launcher-OWNED issuance record of one established worker: what this launcher
 * issued, bound to the outer attempt challenge the establishing caller supplied
 * (`LaunchRequest.challenge`) and to the fresh per-worker challenge the launcher minted.
 * It is kept in-process for the live establishment (`launcherIssuanceOf`) and written
 * durably under the work root (`readLauncherIssuance`) for verification by another
 * process. It holds no secret.
 */
export interface LauncherIssuance extends LaunchIssuanceRecord {
  readonly assignment: OperationAssignment;
  readonly stepId: string;
  readonly executableRevision: string;
}
const issuances = new WeakMap<EstablishedConfinement, { readonly issuance: LauncherIssuance; readonly issuanceDigest: string; readonly state: { live: boolean } }>();
const issuanceDirectory = (workRoot: string) => path.join(workRoot, "worker-leases", "issuances");

/**
 * The issuance of a LIVE establishment this process's real launcher returned: only the
 * exact `EstablishedConfinement` object `establish()` issued, until its lease is
 * released. Anything else — a copy, a fabricated confinement, a released worker — has none.
 */
export function launcherIssuanceOf(confinement: EstablishedConfinement): { readonly issuance: LauncherIssuance; readonly issuanceDigest: string } | undefined {
  const entry = issuances.get(confinement);
  return entry && entry.state.live ? { issuance: entry.issuance, issuanceDigest: entry.issuanceDigest } : undefined;
}

/** Read the launcher's durable issuance record by its digest (verified against the digest; undefined when absent or altered). */
export function readLauncherIssuance(issuanceDigest: string, workRoot: string = resolveWorkRoot().workRoot): LauncherIssuance | undefined {
  if (!/^sha-256:[a-f0-9]{64}$/.test(issuanceDigest)) return undefined;
  let record: unknown;
  try {
    record = JSON.parse(readFileSync(path.join(issuanceDirectory(workRoot), issuanceDigest.slice("sha-256:".length) + ".json"), "utf8"));
  } catch { return undefined; }
  return evidenceDigest(record) === issuanceDigest ? record as LauncherIssuance : undefined;
}

let installCreator: (launcher: OsBoundaryLauncher, creator: ConfinedChildCreator) => void;
/**
 * The sanctioned seam that gives a launcher its confined child creator: the Windows
 * backend module (W6-OSB) calls it at composition; it is not exported from any barrel
 * and never reachable from a client route. One creator per launcher, installed once.
 */
export function installConfinedChildCreator(launcher: OsBoundaryLauncher, creator: ConfinedChildCreator): void {
  installCreator(launcher, creator);
}

/** Only this module can register a source. Capture looks up the independently
 * issued subject and generation before consulting its original observation method. */
export async function observeIssuedFence(source: WriterFenceSource | undefined, assignment: OperationAssignment,
  checkout: string, grantCanonical: string): Promise<IssuedFenceWitness | undefined> {
  const worker = source && issuedWorkers.get(source);
  if (!worker || !isDeepStrictEqual(assignment, worker.binding.assignment) ||
      worker.binding.checkout !== path.resolve(checkout) || worker.binding.grantCanonical !== grantCanonical) return;
  const expected = fenceBindingDigest(worker.binding);
  try { if (readFileSync(worker.generationFile, "utf8") !== expected) return; } catch { return; }
  const seen = await worker.observe(assignment);
  return seen?.bindingDigest === expected ? seen : undefined;
}

type Handle = { descriptor: EffectiveLaunchDescriptor; started: boolean; childCreated: boolean };
export class OsBoundaryLauncher {
  private readonly identities: WorkerIdentitySource;
  private readonly platform: string;
  readonly #handles = new WeakMap<ConfinementSpawn, Handle>();
  // Only the runner integration may install the child creator. A caller-supplied
  // policy applier or bootstrap result can never enable native process creation.
  #creator?: ConfinedChildCreator;
  static {
    installCreator = (launcher, creator) => {
      if (launcher.#creator) throw new Error("This launcher already holds its confined child creator");
      launcher.#creator = creator;
    };
  }

  constructor(private readonly backends: OsBoundaryLauncherBackends = {}) {
    this.identities = backends.identitySource ?? defaultIdentitySource();
    this.platform = backends.platform ?? process.platform;
  }
  private missing(): string | undefined {
    if (!["win32", "windows"].includes(this.platform)) return NON_WINDOWS_BACKEND_PREREQUISITE;
    if (!this.identities.provisioned) return this.identities.prerequisite();
    if (!this.backends.applier) return "the Wave 6 OS confinement applier for the assigned Windows job";
    if (!this.backends.bootstrapRunner) return "the Wave 6 launcher-owned confined bootstrap runner";
    if (!this.#creator) return CONFINED_CREATION_PREREQUISITE;
    if (!this.backends.fenceObserver) return "the Wave 6 independent worker Job Object observer";
    return undefined;
  }
  provisioned(): boolean { return this.missing() === undefined; }

  async establish(request: LaunchRequest): Promise<LaunchOutcome> {
    const missing = this.missing();
    if (missing && missing !== CONFINED_CREATION_PREREQUISITE) return refused("unsupported", missing);
    const { assignment, stepId, executable, executableRevision, route, config } = request;
    if (!assignment?.runId || !assignment.opId || !assignment.attemptId || !stepId || !executable || !executableRevision || !route ||
        !config.jobObject.trim() || !path.isAbsolute(config.worktreePath)) {
      return refused("failed", "A complete launch assignment, route, executable revision and checkout are required");
    }
    let releaseBroker: () => void;
    try {
      releaseBroker = claimWorkerBroker(request.broker, { workerId: request.workerId, stepId, runId: assignment.runId,
        attemptId: assignment.attemptId, grant: config.grant }, config.brokerEndpoint);
    } catch (err) { return refused("failed", (err as Error).message); }
    let identity: WorkerIdentity;
    try { identity = this.identities.allocate(request.workerId); }
    catch (err) {
      releaseBroker();
      const message = (err as Error).message;
      return refused(/exhausted|already holds/.test(message) ? "busy" : "failed", message);
    }
    let established = false;
    let probeMayBeLive = false;
    const release = () => { releaseBroker(); this.identities.release(request.workerId); };
    try {
      const challenge = randomUUID();
      const profile = createWorkerProfile(identity.profileDir, request.workerId, challenge, request.inherited ?? {});
      const effective = immutable({ ...structuredClone(config), workerAccount: identity.account, jobObject: config.jobObject + "-" + challenge, worktreePath: path.resolve(config.worktreePath) });
      let piBrokerDigest: string | undefined;
      if ((route === "pi --mode rpc" || route === "pi --mode json") && request.outputSource === "result-tool") {
        const file = path.join(profile.environment.PI_CODING_AGENT_DIR!, "mcp.json");
        const bytes = JSON.stringify({ mcpServers: { afw: { url: "http://" + config.brokerEndpoint + "/",
          exposure: "hidden", toolExposure: { afw_submit_result: "direct" } } } });
        writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
        piBrokerDigest = contentDigest(bytes);
      }
      const descriptor: EffectiveLaunchDescriptor = immutable({
        osEnforced: true, workerId: request.workerId, account: identity.account, principal: identity.principal,
        assignment: structuredClone(assignment), stepId, jobObject: effective.jobObject, checkout: effective.worktreePath,
        breakaway: "disabled", writableRoots: BoundaryPolicy.writableRoots(effective),
        egress: { mode: "default-deny", allow: [config.brokerEndpoint] }, profile, route, executable, executableRevision,
        grantCanonical: grantCanonicalString(config.grant), launcherRevision: LAUNCHER_REVISION,
        outputSource: request.outputSource ?? "text", challenge, ...(piBrokerDigest && { piBrokerDigest }),
      });
      const observedStages = new Set<"probe" | "harness">();
      let collecting = true;
      const openBootstrap = async (stage: "probe" | "harness") => {
        if (!this.#creator) refuseTransport("launcher-boundary-unprovisioned", CONFINED_CREATION_PREREQUISITE);
        if (!collecting || (stage !== "probe" && stage !== "harness") || observedStages.has(stage)) throw new Error("Invalid or closed bootstrap stage");
        observedStages.add(stage);
        probeMayBeLive = true;
        return this.#creator.bootstrap(descriptor, stage);
      };
      let raw: unknown;
      try {
        raw = await this.backends.bootstrapRunner!.runConfinedBootstrap(descriptor, effective, bootstrapConfigDigest(descriptor), openBootstrap);
      } finally {
        collecting = false;
        if (probeMayBeLive && this.#creator) {
          if (!await this.#creator.finishBootstrap(descriptor)) throw new Error("The bootstrap job still holds its lease");
          probeMayBeLive = false;
        }
      }
      const receipts: LauncherBootstrapObservation = immutable(verifyBootstrapObservation(raw, descriptor));
      if (!this.#creator || !this.backends.fenceObserver) return refused("unsupported", missing ?? CONFINED_CREATION_PREREQUISITE);
      if (!observedStages.has("probe") || !observedStages.has("harness")) return refused("failed", "Both controls must use the confined child creator");
      const handle = { descriptor, started: false, childCreated: false };
      this.#handles.set(descriptor, handle);
      const binding: FenceBinding = { assignment: descriptor.assignment, checkout: descriptor.checkout,
        grantCanonical: descriptor.grantCanonical, jobObject: descriptor.jobObject, challenge: descriptor.challenge };
      const generationDir = path.join(resolveWorkRoot().workRoot, "worker-leases", "incarnations");
      mkdirSync(generationDir, { recursive: true });
      const ids = [assignment.runId, assignment.opId, assignment.attemptId];
      const generationFile = path.join(generationDir, contentDigest(JSON.stringify(ids)));
      // Never relaunch an already established attempt. Retries receive a fresh attempt id.
      writeFileSync(generationFile, fenceBindingDigest(binding), { flag: "wx", mode: 0o600 });
      const issuanceState = { live: true };
      const observed = new LauncherFenceSource(this.backends.fenceObserver, binding, () => {
        issuanceState.live = false;
        this.#handles.delete(descriptor);
        admissions.delete(descriptor);
        release();
      });
      const observe = async (a: OperationAssignment) => handle.childCreated ? observed.observe(a) : undefined;
      const fenceSource: WriterFenceSource = Object.freeze({ observe });
      issuedWorkers.set(fenceSource, { binding, generationFile, observe });
      admissions.set(descriptor, (req, mode) => {
        try { return this.handle(req).descriptor.route === mode; } catch { return false; }
      });
      const boundary: WorkerExecutionBoundary = Object.freeze({
        id: "os-enforced", confinement: "os-enforced", spawnParameters: () => descriptor,
        writableRoots: () => [...descriptor.writableRoots],
        permittedCallbacks: (): ("agent" | "result-tool")[] => ["agent", "result-tool"],
        authorizeWrite: (target: string) => BoundaryPolicy.authorizeWrite(effective, target),
        authorizeEgress: (target: string) => BoundaryPolicy.authorizeEgress(effective, target),
        establish: () => ({ established: true as const,
          executorReceipt: { probe: "execution-boundary" as const, denied: true as const, digest: receipts.harness.executorDenied },
          egressReceipt: { probe: "network-denial" as const, denied: true as const, digest: receipts.harness.policyDenial } }),
      });
      // The launcher-owned issuance: bound to the caller's outer attempt challenge and the
      // fresh worker challenge, kept for the live establishment and written durably.
      const workRoot = resolveWorkRoot().workRoot;
      const checkout = path.relative(workRoot, descriptor.checkout);
      const insideWorkRoot = checkout !== "" && !path.isAbsolute(checkout) && checkout.split(path.sep)[0] !== "..";
      // The privileged bootstrap runner supplies these control results alongside its verified
      // OS observation. The later report writer receives the same results in the live receipts.
      const { controlObservation } = receipts;
      const issuance: LauncherIssuance = immutable({
        launcherRevision: LAUNCHER_REVISION, assignment: descriptor.assignment, stepId, route, account: identity.account,
        principal: identity.principal, attemptChallenge: request.challenge ?? null, workerChallenge: challenge,
        configurationDigest: bootstrapConfigDigest(descriptor), bootstrapDigest: evidenceDigest(receipts), executableRevision,
        controlObservationDigest: controlObservation ? controlObservationDigestOf(controlObservation) : null,
        worktree: insideWorkRoot ? checkout.split(path.sep).join("/") : null,
        brokerEndpoint: descriptor.egress.allow[0]!, grant: effective.grant.level, grantDigest: evidenceDigest(descriptor.grantCanonical),
      });
      const issuanceDigest = evidenceDigest(issuance);
      mkdirSync(issuanceDirectory(workRoot), { recursive: true });
      writeFileSync(path.join(issuanceDirectory(workRoot), issuanceDigest.slice("sha-256:".length) + ".json"),
        JSON.stringify(issuance), { flag: "wx", mode: 0o600 });
      const outcome: EstablishedConfinement = { established: true, boundary, identity, profile, receipts, fenceSource, spawn: descriptor };
      issuances.set(outcome, { issuance, issuanceDigest, state: issuanceState });
      established = true;
      return outcome;
    } catch (err) {
      if (!this.#creator && err instanceof TransportBoundaryError && err.envelope.code === "launcher-boundary-unprovisioned") {
        return refused("unsupported", CONFINED_CREATION_PREREQUISITE);
      }
      return refused("failed", (err as Error).message);
    } finally { if (!established && !probeMayBeLive) release(); }
  }

  private handle(req: DispatchRequest): Handle {
    if (!req.confinement?.osEnforced) refuseTransport("launcher-unconfined-refused", "Missing verified OS confinement for the assigned worker");
    const handle = this.#handles.get(req.confinement);
    if (!handle) {
      const missing = this.missing();
      if (missing) refuseTransport("launcher-boundary-unprovisioned", missing);
      refuseTransport("launcher-unconfined-refused", "No established worker owns the supplied descriptor");
    }
    const d = handle.descriptor;
    if (req.runId !== d.assignment.runId || req.opId !== d.assignment.opId || req.attemptId !== d.assignment.attemptId ||
        req.stepId !== d.stepId || req.worktree.owner !== d.assignment.runId || req.worktree.baseCommit !== d.assignment.expectedBase ||
        path.resolve(req.worktree.path) !== d.checkout || grantCanonicalString(req.grant) !== d.grantCanonical || handle.started) {
      refuseTransport("launcher-unconfined-refused", "Launch handle does not match this unused assignment, checkout and grant");
    }
    return handle;
  }
  requirePiBroker(req: DispatchRequest, endpoint: string): void {
    const d = this.handle(req).descriptor;
    if (!d.piBrokerDigest || endpoint !== d.egress.allow[0] ||
        contentDigest(readFileSync(path.join(d.profile.environment.PI_CODING_AGENT_DIR!, "mcp.json"))) !== d.piBrokerDigest) {
      refuseTransport("launcher-unconfined-refused", "The observed Pi broker configuration differs from the dispatch");
    }
  }
  async stage(req: DispatchRequest, filename: string, contents: string): Promise<string> {
    const { descriptor } = this.handle(req);
    if (!/^[a-zA-Z0-9_-]+\.json$/.test(filename)) throw new Error("Invalid attempt-scoped schema filename");
    const file = path.join(descriptor.profile.directory, filename);
    writeFileSync(file, contents, { flag: "wx", mode: 0o600 });
    return file;
  }
  async open(req: DispatchRequest, command: string, args: readonly string[], mode: string,
    outputSource: "text" | "result-tool" | "repair" | "native"): Promise<ConfinedProcess> {
    const handle = this.handle(req);
    const d = handle.descriptor;
    if (!this.#creator || command !== d.executable || mode !== d.route || outputSource !== d.outputSource) {
      refuseTransport("launcher-unconfined-refused", "The confined creator and the exact bound executable, route and output source are required");
    }
    if (d.piBrokerDigest) this.requirePiBroker(req, d.egress.allow[0]!);
    handle.started = true;
    const child = await this.#creator.open(d, args);
    handle.childCreated = true;
    return child;
  }
}
export function defaultOsBoundaryLauncher(): OsBoundaryLauncher { return new OsBoundaryLauncher(); }
