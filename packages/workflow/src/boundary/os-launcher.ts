// The real OS execution-boundary launcher (spec section 7.2 / 12.2, Decision 5).
//
// The launcher OWNS process creation: it confines a worker from the moment it is
// spawned, under a restricted Windows Job Object and a **distinct per-worker
// low-privilege identity**, with grant-conditioned writable roots, default-deny
// egress except the per-worker broker, brokered callbacks, a fresh verified worker
// profile, and the launcher-owned bootstrap probe. Only when every real
// prerequisite is provisioned does it establish an `os-enforced` boundary and emit
// receipts bound to the configuration digest.
//
// **Honest-defer.** The real OS-enforced observation requires a provisioned pool of
// distinct low-privilege Windows accounts AND an OS confinement applier AND the
// confined bootstrap runner — none of which exists on this dev host. Where any is
// missing the launcher REFUSES fail-closed and reports `unsupported` naming the
// exact missing prerequisite; it NEVER presents `os-enforced` and NEVER fabricates a
// fence/write/egress witness. The real os-enforced path is proven on the designated
// Windows runner in GATE-2/GATE-3. Linux real-worker dispatch is out of the exit
// gate and refused fail-closed with the missing backend named.

import {
  BoundaryPolicy,
  BoundaryUnavailableError,
  type BoundaryConfig,
  type ConfinementApplier,
  type ConfinementSpawn,
  type ProbeReceipt,
  type WorkerExecutionBoundary,
  type WriteDecision,
  type EgressDecision,
  type BoundaryEstablishment,
  type BrokeredCallback,
} from "../execution-boundary.ts";
import { grantCanonicalString } from "../permissions/grant.ts";
import {
  defaultIdentitySource,
  type WorkerIdentity,
  type WorkerIdentitySource,
} from "./identity.ts";
import {
  bootstrapConfigDigest,
  type ConfinedBootstrapRunner,
  type BootstrapPolicyReceipts,
} from "./bootstrap-probe.ts";
import {
  LauncherFenceSource,
  type ProcessFenceObserver,
} from "./fence-witness.ts";
import {
  verifyWorkerProfile,
  type InheritedConfiguration,
  type VerifiedWorkerProfile,
} from "./worker-profile.ts";

/** The launcher revision recorded in every bootstrap receipt. */
export const LAUNCHER_REVISION = "afw-os-launcher/phase-1";

/** The exact prerequisite a confined launch needs when OS confinement is unprovisioned. */
export const OS_BOUNDARY_PREREQUISITE =
  "a provisioned OS confinement backend on the designated Windows runner: a pool of distinct " +
  "low-privilege worker accounts (AFW_WORKER_ACCOUNTS), an OS confinement applier that applies " +
  "the restricted Job Object / NTFS-ACL writable roots / default-deny egress from process " +
  "creation, and the launcher-owned confined bootstrap runner";

/** The honest reason the implemented launcher refuses on an unprovisioned host. */
export const OS_BOUNDARY_UNPROVISIONED_REASON =
  "the real OS execution-boundary launcher is implemented but refuses fail-closed because " +
  OS_BOUNDARY_PREREQUISITE +
  " is not provisioned on this host (the os-enforced observation is proven on the Windows " +
  "runner in GATE-2/GATE-3; spec section 7.2/12.2, Decision 5)";

/** The exact prerequisite for a real worker launch on a non-Windows host. */
export const NON_WINDOWS_BACKEND_PREREQUISITE =
  "a provisioned non-Windows worker-confinement boundary backend; Linux real-worker execution " +
  "is OUT of the Phase-1 exit gate and refused fail-closed until its boundary backend is " +
  "provisioned (spec section 1.3, Decision 5)";

/** A worker's inputs to a confined launch. */
export interface LaunchRequest {
  readonly workerId: string;
  readonly config: BoundaryConfig;
  readonly challenge: string;
  readonly inherited?: InheritedConfiguration;
}

/** An os-enforced boundary, constructed ONLY by the launcher after real confinement. */
export interface EstablishedConfinement {
  readonly established: true;
  readonly boundary: WorkerExecutionBoundary;
  readonly identity: WorkerIdentity;
  readonly profile: VerifiedWorkerProfile;
  readonly receipts: BootstrapPolicyReceipts;
  readonly fenceSource: LauncherFenceSource;
  readonly spawn: ConfinementSpawn;
}

/** A fail-closed launcher refusal naming the exact missing prerequisite. */
export interface ConfinementRefused {
  readonly established: false;
  readonly state: "unsupported";
  readonly reason: string;
  readonly prerequisite: string;
}

export type LaunchOutcome = EstablishedConfinement | ConfinementRefused;

/** The real backends the launcher needs; absent on an unprovisioned host. */
export interface OsBoundaryLauncherBackends {
  /** The distinct-per-worker identity pool (unprovisioned by default here). */
  readonly identitySource?: WorkerIdentitySource;
  /** The OS confinement applier (applies the envelope from process creation). */
  readonly applier?: ConfinementApplier;
  /** The confined bootstrap runner that spawns the probe process confined. */
  readonly bootstrapRunner?: ConfinedBootstrapRunner;
  /** The Job-Object process-tree observer the fence witness is backed by. */
  readonly fenceObserver?: ProcessFenceObserver;
  /** The host platform (defaults to `process.platform`); only `win32` is supported. */
  readonly platform?: string;
}

/**
 * The os-enforced boundary variant. Constructed only by the launcher, after the
 * applier has confined the worker and the confined bootstrap has produced receipts,
 * so `confinement: "os-enforced"` is never reachable without real confinement.
 */
class OsEnforcedBoundary implements WorkerExecutionBoundary {
  readonly id = "os-enforced";
  readonly confinement = "os-enforced" as const;
  constructor(
    private readonly config: BoundaryConfig,
    private readonly receipts: BootstrapPolicyReceipts,
  ) {}
  establish(): BoundaryEstablishment {
    return {
      established: true,
      executorReceipt: this.receipts.executorReceipt,
      egressReceipt: this.receipts.egressReceipt,
    };
  }
  authorizeWrite(targetPath: string): WriteDecision {
    return BoundaryPolicy.authorizeWrite(this.config, targetPath);
  }
  authorizeEgress(endpoint: string): EgressDecision {
    return BoundaryPolicy.authorizeEgress(this.config, endpoint);
  }
  writableRoots(): string[] {
    return BoundaryPolicy.writableRoots(this.config);
  }
  permittedCallbacks(): BrokeredCallback[] {
    return ["agent", "result-tool"];
  }
  spawnParameters(): ConfinementSpawn {
    return {
      osEnforced: true,
      account: this.config.workerAccount,
      jobObject: this.config.jobObject,
      breakaway: "disabled",
      writableRoots: this.writableRoots(),
      egress: { mode: "default-deny", allow: [this.config.brokerEndpoint] },
    };
  }
}

/**
 * The real OS execution-boundary launcher. It is a genuine deliverable — a launch
 * path for all eight drivers — but it establishes an os-enforced boundary only when
 * its real backends are provisioned. On this host they are not, so `establish`
 * refuses fail-closed with the exact prerequisite.
 */
export class OsBoundaryLauncher {
  private readonly identitySource: WorkerIdentitySource;
  private readonly applier?: ConfinementApplier;
  private readonly bootstrapRunner?: ConfinedBootstrapRunner;
  private readonly fenceObserver?: ProcessFenceObserver;
  private readonly platform: string;

  constructor(backends: OsBoundaryLauncherBackends = {}) {
    this.identitySource = backends.identitySource ?? defaultIdentitySource();
    this.platform = backends.platform ?? process.platform;
    if (backends.applier) this.applier = backends.applier;
    if (backends.bootstrapRunner) this.bootstrapRunner = backends.bootstrapRunner;
    if (backends.fenceObserver) this.fenceObserver = backends.fenceObserver;
  }

  /** Whether every real backend a confined launch needs is provisioned. */
  provisioned(): boolean {
    return (
      isWindows(this.platform) &&
      this.identitySource.provisioned &&
      this.applier !== undefined &&
      this.bootstrapRunner !== undefined
    );
  }

  private refuse(prerequisite: string): ConfinementRefused {
    return {
      established: false,
      state: "unsupported",
      reason: OS_BOUNDARY_UNPROVISIONED_REASON,
      prerequisite,
    };
  }

  /** The fence source bound to this launcher (undefined observer → pending offline). */
  fenceSource(): LauncherFenceSource {
    return new LauncherFenceSource(this.fenceObserver);
  }

  /**
   * Establish an os-enforced boundary for one worker, or refuse fail-closed naming
   * the exact missing prerequisite. The profile is computed and the identity is
   * allocated distinctly even on the refusal path's provisioned checks, so a
   * confined launch never shares an identity or an inherited configuration.
   */
  async establish(request: LaunchRequest): Promise<LaunchOutcome> {
    // Prerequisite 0 — a supported host platform. Linux real-worker execution is
    // OUT of the Phase-1 exit gate; it is refused fail-closed with the exact missing
    // backend named, never silently downgraded (spec section 1.3).
    if (!isWindows(this.platform)) {
      return this.refuse(NON_WINDOWS_BACKEND_PREREQUISITE);
    }
    // Prerequisite 1 — a provisioned distinct-identity pool.
    if (!this.identitySource.provisioned) {
      return this.refuse(this.identitySource.prerequisite());
    }
    // Prerequisite 2 — the OS confinement applier.
    if (!this.applier) {
      return this.refuse(
        "an OS confinement applier that applies the restricted Job Object / writable roots / " +
          "egress envelope from process creation",
      );
    }
    // Prerequisite 3 — the confined bootstrap runner.
    if (!this.bootstrapRunner) {
      return this.refuse(
        "the launcher-owned confined bootstrap runner that spawns the probe process confined " +
          "and reads the OS-observed denials",
      );
    }

    let identity: WorkerIdentity;
    try {
      identity = this.identitySource.allocate(request.workerId);
    } catch (err) {
      if (err instanceof BoundaryUnavailableError) {
        return this.refuse(this.identitySource.prerequisite());
      }
      throw err;
    }

    try {
      const profile = verifyWorkerProfile(request.workerId, request.inherited ?? {}, {
        sessionSeed: request.challenge,
      });
      const spawn: ConfinementSpawn = {
        osEnforced: true,
        account: identity.account,
        jobObject: request.config.jobObject,
        breakaway: "disabled",
        writableRoots: BoundaryPolicy.writableRoots(request.config),
        egress: { mode: "default-deny", allow: [request.config.brokerEndpoint] },
      };
      // Confine from process creation, then run the confined bootstrap INSIDE the
      // applied envelope (break the probe<->boundary circular dependency). A
      // throwing applier or bootstrap is a fail-closed refusal, never a running
      // worker.
      this.applier.applyBeforeLaunch(spawn);
      const configDigest = bootstrapConfigDigest({
        workerAccount: identity.account,
        jobObject: request.config.jobObject,
        writableRoots: spawn.writableRoots,
        brokerEndpoint: request.config.brokerEndpoint,
        launcherRevision: LAUNCHER_REVISION,
        grantCanonical: grantCanonicalString(request.config.grant),
        challenge: request.challenge,
      });
      const receipts = await this.bootstrapRunner.runConfinedBootstrap(
        spawn,
        request.config,
        configDigest,
      );
      return {
        established: true,
        boundary: new OsEnforcedBoundary(request.config, receipts),
        identity,
        profile,
        receipts,
        fenceSource: this.fenceSource(),
        spawn,
      };
    } catch (err) {
      // Any confinement-setup failure releases the identity and refuses fail-closed.
      this.identitySource.release(request.workerId);
      if (err instanceof BoundaryUnavailableError) {
        return this.refuse(OS_BOUNDARY_PREREQUISITE);
      }
      throw err;
    }
  }
}

/** Accept both the `process.platform` value (`win32`) and the hostOS label (`windows`). */
function isWindows(platform: string): boolean {
  return platform === "win32" || platform === "windows";
}

/** The shipping default launcher: unprovisioned on this host, so it always refuses. */
export function defaultOsBoundaryLauncher(): OsBoundaryLauncher {
  return new OsBoundaryLauncher();
}
