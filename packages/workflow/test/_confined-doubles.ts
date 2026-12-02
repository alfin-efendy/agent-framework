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
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { dlopen } from "bun:ffi";
import * as path from "node:path";
import { evidenceDigest, ownerRunStoreGrantDigest } from "@afw/schemas";
import { OsBoundaryLauncher, PooledIdentitySource, type ConfinedProcess, type EffectiveLaunchDescriptor } from "../src/boundary/index.ts";
import { controlFileIdentityFromHandle, installConfinedChildCreator, type ControlFileIdentity } from "../src/boundary/os-launcher.ts";
import { RUN_REGISTRY_ENTRY_FILENAME } from "../src/contracts/run-registry.ts";
import {
  bootstrapConfigDigest, controlObservationOfTrusted, controlsFromTrusted, TRUSTED_BOOTSTRAP_FORMAT,
  type TrustedBootstrapObservation, type TrustedStageObservation,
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
export const trustedBootstrapRunner = {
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
    const stage = (pid: number): TrustedStageObservation => ({
      pid, principal: d.principal, inJob: true,
      hook: { component: "installed-hook", decision: "deny", target },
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
    const trusted: TrustedBootstrapObservation = {
      format: TRUSTED_BOOTSTRAP_FORMAT, challenge: d.challenge, configDigest, principal: d.principal, observer: "observer-principal",
      worker: { workerIdentity: d.account, grantDigest: evidenceDigest(d.grantCanonical), attemptId: d.assignment.attemptId },
      observerAuthority: { workerIdentity: "afw-observer", grantDigest: sha("observer grant") },
      stages: { probe: stage(1), harness: { ...stage(2),
        harness: { component: exercise.harness, revision: d.executableRevision, route: d.route, exercise: exercise.id,
          kind: exercise.kind, argvDigest: "steps" in exercise ? routeArgvDigest(exercise) : sha("unregistered route entry"), pid: 3, principal: d.principal, inJob: true,
          imageMatches: true, started: true, completed: true, transcriptDigest: sha("transcript:" + exercise.id + ":" + d.challenge), exitCode: 0 } } },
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
  /** The supervisor seam over this launcher with the offline route resolver. */
  seam(routeIdentityRoute?: string): ConfinedWorkerLauncher;
}

let unique = 0;

/** Build the real launcher over the test backends (unique accounts per fixture). */
export function confinedLauncher(options: {
  readonly accounts?: number;
  readonly platform?: string;
  /**
   * How the OS resolves an account to its principal (default: each account is its own
   * principal). A mapping that sends two accounts to ONE principal models a runner whose
   * "distinct" accounts are not distinct principals; the pool then refuses to lease that
   * principal twice.
   */
  readonly principal?: (account: string) => string;
  /** The bytes a confined child writes to stdout (a scripted harness wire; default none). */
  readonly childStdout?: (descriptor: EffectiveLaunchDescriptor, args: readonly string[]) => string;
  /** Native cleanup of an unopened worker fails (its lease must then stay held, accountably). */
  readonly unopenedCleanupFails?: boolean;
  /** Refuse the Nth establishment (1-based) at its bootstrap, after earlier ones succeeded. */
  readonly failBootstrapAt?: number;
} = {}): ConfinedLauncherFixture {
  const tag = `${randomUUID().slice(0, 8)}-${++unique}`;
  const leaseRoot = mkdtempSync(path.join(resolveWorkRoot().workRoot, "suites", "confined-lease-"));
  const resolvePrincipal = (account: string) => (options.principal ?? ((a: string) => a.toLowerCase()))(account);
  class FixturePool extends PooledIdentitySource {
    protected override leaseRoot() { return leaseRoot; }
    protected override resolvePrincipal(account: string) { return resolvePrincipal(account); }
  }
  const accounts = Array.from({ length: options.accounts ?? 4 }, (_, i) => `afw-cd-${tag}-${i}`);
  const created = new Map<string, EffectiveLaunchDescriptor>();
  const opened: ConfinedLauncherFixture["opened"] = [];
  const releasedUnopened: string[] = [];
  // The creator-owned applier lifecycle the launcher observes (`appliedTo`): applied when
  // the creator runs the bootstrap, revoked only by a verified unopened release.
  const appliedSet = new WeakSet<EffectiveLaunchDescriptor>();
  const applier = {
    provisioning: "confined-dispatch-test-applier",
    applyBeforeLaunch(d: EffectiveLaunchDescriptor) { appliedSet.add(d); },
    revokeAfterRelease(d: EffectiveLaunchDescriptor) { appliedSet.delete(d); },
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
  const launcher = new OsBoundaryLauncher({
    platform: options.platform ?? "win32",
    identitySource: new FixturePool(accounts),
    applier,
    bootstrapRunner: { ...trustedBootstrapRunner, async runConfinedBootstrap(...args: Parameters<typeof trustedBootstrapRunner.runConfinedBootstrap>) {
      if (++bootstraps === options.failBootstrapAt) throw new Error("the scripted bootstrap failure of this establishment");
      return trustedBootstrapRunner.runConfinedBootstrap(...args);
    } },
    fenceObserver: {
      provisioning: "confined-dispatch-test-observer",
      // The job of a created child is reported terminated (the test harness's process has exited).
      observe(assignment: OperationAssignment) {
        const d = created.get(key(assignment));
        return d ? { jobObject: d.jobObject, challenge: d.challenge, assignment: structuredClone(assignment),
          observation: "terminated" as const, evidence: sha("exited:" + d.challenge) } : undefined;
      },
    },
  });
  installConfinedChildCreator(launcher, {
    async open(descriptor, args) {
      opened.push({ descriptor, args: [...args] });
      created.set(key(descriptor.assignment), descriptor);
      return idle(options.childStdout?.(descriptor, args) ?? "");
    },
    async bootstrap(descriptor) { applier.applyBeforeLaunch(descriptor); return idle(); },
    async finishBootstrap() { return true; },
    // The independent effective run-store access observer (contract round 15). It measures the
    // envelope THIS fixture's applier holds on the live lease, under the lease's token principal
    // (the pool's own account-to-principal resolution, never the descriptor's claim), over the
    // exact paths the launcher supplies; an unidentified path or an idle lease is no measurement.
    measureRunStoreAccess(descriptor, paths) {
      const applied = applier.appliedTo(descriptor)?.runStoreRights;
      const ownerDirectory = path.resolve(resolveWorkRoot().workRoot, descriptor.runDirectory);
      if (!applied || paths.registryRoot !== descriptor.registryDirectory || paths.ownerDirectory !== ownerDirectory ||
          paths.ownerEntry !== path.join(ownerDirectory, RUN_REGISTRY_ENTRY_FILENAME) ||
          (paths.peerDirectory !== undefined && (path.dirname(paths.peerDirectory) !== paths.registryRoot || paths.peerDirectory === ownerDirectory))) {
        return undefined;
      }
      // Every peer run directory under the registry root is inspected; with none present the
      // observer inspects a supervisor-owned sibling that inherits the registry's deny.
      let listed;
      try { listed = readdirSync(paths.registryRoot, { withFileTypes: true }); } catch { return undefined; /* the OS query failed */ }
      const peers = new Set(listed.filter((entry) => entry.isDirectory() && path.join(paths.registryRoot, entry.name) !== ownerDirectory)
        .map((entry) => path.join(paths.registryRoot, entry.name)));
      if (paths.peerDirectory !== undefined) peers.add(paths.peerDirectory);
      const ownerReadOnly = applied.ownerRead.directory === descriptor.runDirectory && applied.ownerRead.access === "read-only";
      return {
        principal: resolvePrincipal(descriptor.account), ownerGrantPrincipal: applied.principal,
        subtreeDeny: applied.registryDeny === "subtree", rootAccess: applied.rootAccess === "none" ? "none" : "read",
        peerAccess: applied.peerAccess === "none" ? "none" : "read", peersChecked: Math.max(peers.size, 1),
        ownerDirectoryAccess: ownerReadOnly ? "read-only" : "write", ownerEntryWrite: ownerReadOnly ? "denied" : "allowed",
      };
    },
    releaseUnopened(descriptor) {
      if (options.unopenedCleanupFails) return false;
      applier.revokeAfterRelease(descriptor);
      releasedUnopened.push(descriptor.assignment.opId);
      return true;
    },
  });
  const established: string[] = [];
  return {
    launcher, opened, established, releasedUnopened,
    applied: (descriptor) => appliedSet.has(descriptor),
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
  }).symbols;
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
