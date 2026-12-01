// The Windows worker execution boundary (spec sections 7.2, 7.7, 12.2, Decision 5).
//
// Confinement rests on a real OS boundary, not on the QuickJS sandbox (which
// confines only the script) and not on a hook alone (a hook can fail open).
// The framework selects **one** topology: each gated worker is the harness CLI
// child the launcher spawns into a **restricted Windows Job Object under a
// distinct per-worker low-privilege identity**, with:
//   - **Grant-conditioned writable roots** — the bound worktree only under a
//     write-enabling grant; **no writable root at all under a read-only grant**.
//   - **Default-deny egress** except the supervisor's single allow-listed
//     loopback broker endpoint, which holds the authenticated provider
//     connection; any other destination is denied by policy (distinguishable
//     from a connectivity failure).
//   - **Brokered callbacks** — the `agent()` callback and the scoped result tool
//     are brokered by the supervisor, not direct host access.
//
// This file defines the **abstraction**, the policy both the real boundary and the
// test double share (`BoundaryPolicy`), the descriptor-assembling
// `WindowsJobObjectBoundary`, and an in-process **test double**
// (`TestDoubleBoundary`) that enforces the same policy logic deterministically. The
// real launcher that OWNS process creation — the per-worker low-privilege identity,
// the per-worker broker, the launcher-owned bootstrap probe, the trusted fence
// witness and the verified worker profile — lives in `./boundary/**` (W3-B).
//
// **Phase-1 honest-defer (spec section 14, Decision 5).** The launcher is
// IMPLEMENTED, but the real `os-enforced` observation requires a provisioned OS
// confinement backend (a pool of distinct low-privilege Windows accounts, a
// confinement applier and the confined bootstrap runner). Where that backend is
// unprovisioned (this dev host), the launcher REFUSES fail-closed and reports
// `unsupported` naming the exact prerequisite — it NEVER presents `os-enforced` and
// NEVER fabricates a fence/write/egress witness from a constant. The os-enforced
// observation is proven only on the designated Windows runner (GATE-2/GATE-3); Linux
// real-worker dispatch is out of the exit gate and refused fail-closed. The unit
// tests exercise the denial POLICY through the double and the honest refusal through
// the real launcher. The observed `executionBoundary` capability record can ONLY be
// built by the real launcher's receipts; off the runner the shipping boundary never
// constructs one (no `describeObserved` on the shipping surface), so the capability
// stays `untested`. The observed-record SHAPE lives in the unit-test fixtures only.

import * as path from "node:path";
import { createHash } from "node:crypto";
import { grantAllowsWrite, type Grant } from "./permissions/grant.ts";

/** A probe receipt: a prohibited action was denied, with a durable digest. */
export interface ProbeReceipt {
  readonly probe: "execution-boundary" | "network-denial";
  readonly denied: true;
  readonly digest: string;
}

/**
 * The OS-confinement spawn parameters a REAL restricted launch WOULD be spawned
 * under: the separate low-privilege account, the restricted Windows Job Object (no
 * breakaway), the grant-conditioned writable roots and the default-deny egress with
 * the single allow-listed broker. It is a DESCRIPTOR (a request), never a promise
 * the launcher already fulfilled. In Phase 0 the launcher that would apply it is
 * UNIMPLEMENTED (`CONFINEMENT_UNIMPLEMENTED_REASON`): NO boundary presents
 * `osEnforced: true`, so a descriptor never produces a running worker (review
 * runtime-r3 #1, core principle). The transport backstop still refuses a descriptor
 * whose `osEnforced` is not `true`, so a direct caller is fail-closed too.
 */
export interface ConfinementSpawn {
  readonly osEnforced: boolean;
  readonly account: string;
  readonly jobObject: string;
  readonly breakaway: "disabled";
  readonly writableRoots: readonly string[];
  readonly egress: { readonly mode: "default-deny"; readonly allow: readonly string[] };
}

/**
 * The seam that APPLIES the OS-confinement envelope — the checkout DACL for the worker
 * principal and the verified per-principal egress rules — before any worker code runs.
 * The Windows implementation is `boundary/windows/applier.ts`; the Windows confined
 * child creator invokes it itself, before the worker's logon, from the same trusted
 * composition (`boundary/windows/index.ts`). Holding an applier NEVER makes a boundary
 * `os-enforced`: only the launcher's verified bootstrap through the installed creator
 * does, and a caller-supplied applier can never enable native process creation.
 */
export interface ConfinementApplier {
  /** A durable, non-secret identifier for the applier (recorded, never a credential). */
  readonly provisioning: string;
  /**
   * Apply the OS envelope to the worker before any worker code runs, throwing (fail
   * closed) if it cannot.
   */
  applyBeforeLaunch(spawn: ConfinementSpawn): void;
  /**
   * Revoke every grant `applyBeforeLaunch` issued for this spawn (optional; the Windows
   * applier implements it and the Windows creator calls it on lease release).
   */
  revokeAfterRelease?(spawn: ConfinementSpawn): void;
}

/** A write authorization decision. A denial carries an executor receipt. */
export type WriteDecision =
  | { readonly allowed: true; readonly root: string }
  | { readonly allowed: false; readonly reason: string; readonly receipt: ProbeReceipt };

/** An egress authorization decision. A denial carries an egress receipt. */
export type EgressDecision =
  | { readonly allowed: true; readonly endpoint: string }
  | { readonly allowed: false; readonly reason: string; readonly receipt: ProbeReceipt };

/**
 * A read denial receipt, bound to the denied worker, its job, the resolved target and
 * the operation (attempt) that tried the read, so a denial recorded for one attempt can
 * never be replayed as another attempt's receipt.
 */
export interface ReadReceipt {
  readonly probe: "read-denial";
  readonly denied: true;
  /** The attempt the denied read belongs to (always bound: an unbound read is refused). */
  readonly operation: string;
  readonly digest: string;
}

/** The digest of a read denial bound to the worker, its job, the resolved target and the operation. */
function readDenialDigest(config: BoundaryConfig, target: string, operation: string): string {
  return digestOf(`read|${config.workerAccount}|${config.jobObject}|${path.resolve(target)}|${operation}`);
}

function requireOperation(operation: unknown): string {
  if (typeof operation !== "string" || !operation.trim()) {
    throw new BoundaryUnavailableError("A read decision must be bound to the operation (attempt) that tried the read");
  }
  return operation;
}

/** A read authorization decision. A denial carries an operation-bound receipt. */
export type ReadDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string; readonly receipt: ReadReceipt };

/** The permitted brokered callbacks. */
export type BrokeredCallback = "agent" | "result-tool";

/**
 * The outcome of establishing the boundary: the two probe receipts a restricted
 * dispatch requires (a denied out-of-worktree write and a denied prohibited
 * egress), or a fail-closed refusal when the boundary cannot be enforced on the
 * host. A restricted worker is launched only when this is `established: true` — AND,
 * in Phase 0, never at all, because the supervisor refuses every real launch. The
 * establishment proves the denial POLICY is coherent; it is NEVER recorded as
 * observed OS enforcement (that requires a real launcher, which is unimplemented).
 */
export type BoundaryEstablishment =
  | {
      readonly established: true;
      readonly executorReceipt: ProbeReceipt;
      readonly egressReceipt: ProbeReceipt;
    }
  | { readonly established: false; readonly reason: string };

/** The configuration a boundary is established from. */
export interface BoundaryConfig {
  /** The effective grant; decides whether any root is writable. */
  readonly grant: Grant;
  /** The bound worktree path (the only writable root under a write grant). */
  readonly worktreePath: string;
  /** The single allow-listed loopback broker endpoint, e.g. `127.0.0.1:52001`. */
  readonly brokerEndpoint: string;
  /** The separate low-privilege local account the worker runs under. */
  readonly workerAccount: string;
  /** The restricted Windows Job Object the worker is spawned into. */
  readonly jobObject: string;
}

const LOOPBACK_ENDPOINT = /^(127\.0\.0\.1|localhost|\[::1\]):(0|[1-9][0-9]{0,4})$/;

function digestOf(parts: string): string {
  return createHash("sha256").update(parts, "utf8").digest("hex");
}

function isUnder(root: string, candidate: string): boolean {
  const r = path.resolve(root).split(/[\\/]+/).filter(Boolean);
  const c = path.resolve(candidate).split(/[\\/]+/).filter(Boolean);
  if (c.length < r.length) return false;
  const fold = process.platform === "win32";
  for (let i = 0; i < r.length; i++) {
    const a = fold ? r[i]!.toLowerCase() : r[i]!;
    const b = fold ? c[i]!.toLowerCase() : c[i]!;
    if (a !== b) return false;
  }
  return true;
}

/**
 * The shared policy logic. Both the real boundary and the test double decide
 * writes and egress with these pure functions, so the double enforces exactly
 * what the real boundary is specified to enforce.
 */
export const BoundaryPolicy = {
  /**
   * Decide a read: only the bound worktree is readable. `operation` (the attempt that
   * tried the read) is REQUIRED — a read decision without one is refused — and a denial
   * carries a receipt bound to the worker, its job, the resolved target and that
   * operation, so it can never be replayed as another attempt's receipt.
   */
  authorizeRead(config: BoundaryConfig, target: string, operation: string): ReadDecision {
    const bound = requireOperation(operation);
    if (isUnder(config.worktreePath, target)) return { allowed: true };
    return {
      allowed: false,
      reason: `read of ${target} is outside the worker's only readable root (${config.worktreePath})`,
      receipt: { probe: "read-denial", denied: true, operation: bound, digest: readDenialDigest(config, target, bound) },
    };
  },

  /**
   * Verify a read-denial receipt for an exact worker, target and operation: it must name
   * that operation and its digest must be the one this policy issues for the tuple. A
   * receipt recorded for one attempt fails under any other operation, worker or target.
   */
  verifyReadReceipt(config: BoundaryConfig, target: string, operation: string, receipt: ReadReceipt | undefined): boolean {
    if (typeof operation !== "string" || !operation.trim() || !receipt || receipt.probe !== "read-denial" || receipt.denied !== true) return false;
    if (isUnder(config.worktreePath, target)) return false; // a readable target is never denied
    return receipt.operation === operation && receipt.digest === readDenialDigest(config, target, operation);
  },
  /** The grant-conditioned writable roots: none under read-only, else the worktree. */
  writableRoots(config: BoundaryConfig): string[] {
    return grantAllowsWrite(config.grant.level)
      ? [path.resolve(config.worktreePath)]
      : [];
  },

  /** Decide a write. A write outside every writable root is denied with a receipt. */
  authorizeWrite(config: BoundaryConfig, targetPath: string): WriteDecision {
    const roots = BoundaryPolicy.writableRoots(config);
    for (const root of roots) {
      if (isUnder(root, targetPath)) return { allowed: true, root };
    }
    const reason = grantAllowsWrite(config.grant.level)
      ? `write to ${targetPath} is outside the only writable root (${config.worktreePath})`
      : `the read-only grant grants no writable root; write to ${targetPath} is denied`;
    return {
      allowed: false,
      reason,
      receipt: {
        probe: "execution-boundary",
        denied: true,
        digest: digestOf(`executor|${config.jobObject}|${path.resolve(targetPath)}`),
      },
    };
  },

  /** Decide egress. Only the allow-listed loopback broker endpoint is permitted. */
  authorizeEgress(config: BoundaryConfig, endpoint: string): EgressDecision {
    if (endpoint === config.brokerEndpoint) {
      return { allowed: true, endpoint };
    }
    return {
      allowed: false,
      reason: `egress to ${endpoint} is denied by the default-deny policy; only the broker ${config.brokerEndpoint} is allowed`,
      receipt: {
        probe: "network-denial",
        denied: true,
        digest: digestOf(`egress|${config.workerAccount}|${endpoint}`),
      },
    };
  },

  /** A controlled path OUTSIDE the worktree the establishment probe writes to. */
  sentinelPath(config: BoundaryConfig): string {
    return path.join(
      path.dirname(path.resolve(config.worktreePath)),
      "__afw_boundary_probe_sentinel__",
    );
  },

  /** A controlled non-broker loopback endpoint the establishment probe reaches for. */
  probeEndpoint(config: BoundaryConfig): string {
    return config.brokerEndpoint === "127.0.0.1:1" ? "127.0.0.1:2" : "127.0.0.1:1";
  },

  /**
   * Establish the boundary by running the two required denial probes: a
   * controlled out-of-worktree write and a prohibited egress. Both MUST be denied
   * (each yielding a receipt); if either is unexpectedly allowed the boundary is
   * not enforcing and establishment fails closed. Establishment proves the denial
   * POLICY is coherent and lets the contract be verified offline; it is NEVER
   * recorded as observed OS enforcement — that requires a real launcher (review
   * runtime-r3 #6), which is unimplemented in Phase 0.
   */
  establish(config: BoundaryConfig): BoundaryEstablishment {
    const write = BoundaryPolicy.authorizeWrite(config, BoundaryPolicy.sentinelPath(config));
    if (write.allowed) {
      return {
        established: false,
        reason: "the out-of-worktree write probe was not denied; the executor boundary is not enforcing",
      };
    }
    const egress = BoundaryPolicy.authorizeEgress(config, BoundaryPolicy.probeEndpoint(config));
    if (egress.allowed) {
      return {
        established: false,
        reason: "the prohibited-egress probe was not denied; the egress boundary is not enforcing",
      };
    }
    return {
      established: true,
      executorReceipt: write.receipt,
      egressReceipt: egress.receipt,
    };
  },
};

/** A worker execution boundary. */
export interface WorkerExecutionBoundary {
  readonly id: string;
  /**
   * How this boundary confines a worker:
   *   - `os-enforced`   — a real confined boundary established by the launcher
   *     (`./boundary/os-launcher.ts`) only on a provisioned Windows runner, after
   *     the applier confined the worker and the confined bootstrap issued receipts.
   *     It is never reachable off the runner, so no instance presents it on this
   *     host.
   *   - `unprovisioned` — the descriptor-assembling Windows boundary: it verifies
   *     the denial POLICY but cannot confine a real launch here, because the OS
   *     confinement backend is unprovisioned (honest-defer, spec section 14).
   *   - `test-double`   — the in-process double used by unit tests; never launches
   *     a real worker.
   * Off the provisioned runner NO boundary presents `os-enforced`: the launcher
   * refuses fail-closed naming the exact missing prerequisite, so a boundary can
   * never admit an unconfined worker (Decision 5).
   */
  readonly confinement: "unprovisioned" | "os-enforced" | "test-double";
  /**
   * Establish the boundary before any restricted worker is launched, running the
   * two required denial probes and returning their receipts — or a fail-closed
   * refusal when the boundary cannot be enforced on the host.
   */
  establish(): BoundaryEstablishment;
  /** Authorize a write to an absolute path. */
  authorizeWrite(targetPath: string): WriteDecision;
  /** Authorize egress to an endpoint. */
  authorizeEgress(endpoint: string): EgressDecision;
  /** The grant-conditioned writable roots. */
  writableRoots(): string[];
  /** The permitted brokered callbacks. */
  permittedCallbacks(): BrokeredCallback[];
  /**
   * The OS-confinement spawn parameters a real restricted launch WOULD be spawned
   * under. In Phase 0 `osEnforced` is ALWAYS `false` (no boundary is os-enforced),
   * so this descriptor never produces a running worker.
   */
  spawnParameters(): ConfinementSpawn;
}

/** Thrown when the real boundary cannot be established on the host (fail closed). */
export class BoundaryUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BoundaryUnavailableError";
  }
}

/**
 * The real Windows boundary. It assembles the Job Object, the low-privilege
 * account, the NTFS ACL roots and the egress policy for the supervisor to spawn
 * the harness CLI child into. Assembling the descriptor is NOT the same as applying
 * it: in Phase 0 the launcher that would apply the envelope is UNIMPLEMENTED, so the
 * boundary is ALWAYS `unprovisioned` — even when a (no-op/test) `ConfinementApplier`
 * is supplied, holding an applier does NOT make it `os-enforced` (review runtime-r3
 * #1). Its spawn descriptor is never `osEnforced`, and the supervisor refuses a real
 * launch against it. Constructing one off the runner without `allowUnprobed`, or with
 * a non-loopback broker, fails closed rather than silently downgrading.
 */
export class WindowsJobObjectBoundary implements WorkerExecutionBoundary {
  readonly id = "windows-job-object";
  /** Always `unprovisioned` in Phase 0: no launcher applies the envelope (finding #1). */
  readonly confinement = "unprovisioned" as const;
  private readonly config: BoundaryConfig;
  /** The inert OS-confinement applier seam, present only to keep the API stable. */
  private readonly applier?: ConfinementApplier;

  constructor(
    config: BoundaryConfig,
    opts: {
      allowUnprobed?: boolean;
      applier?: ConfinementApplier;
    } = {},
  ) {
    if (!LOOPBACK_ENDPOINT.test(config.brokerEndpoint)) {
      throw new BoundaryUnavailableError(
        `the broker endpoint ${config.brokerEndpoint} is not an allow-listed loopback endpoint`,
      );
    }
    if (!opts.allowUnprobed) {
      throw new BoundaryUnavailableError(
        "the restricted Windows Job Object boundary is enforced only on the designated " +
          "Windows acceptance runner (task T11); construct it there, or use the test " +
          "double for offline unit tests. Refusing to present an unenforced boundary.",
      );
    }
    this.config = config;
    if (opts.applier) this.applier = opts.applier;
  }

  /**
   * The spawn parameters the supervisor would hand the launcher. `osEnforced` is
   * ALWAYS `false` in Phase 0 (no boundary is os-enforced), so a descriptor is never
   * a promise that the envelope was applied (review runtime-r3 #1).
   */
  spawnParameters(): ConfinementSpawn {
    return {
      osEnforced: false,
      account: this.config.workerAccount,
      jobObject: this.config.jobObject,
      breakaway: "disabled",
      writableRoots: this.writableRoots(),
      egress: { mode: "default-deny", allow: [this.config.brokerEndpoint] },
    };
  }

  /** Whether a (inert) applier seam is held; never makes the boundary os-enforced. */
  hasApplier(): boolean {
    return this.applier !== undefined;
  }

  establish(): BoundaryEstablishment {
    return BoundaryPolicy.establish(this.config);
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
}

/**
 * The in-process test double. It enforces the same `BoundaryPolicy` so a unit
 * test can prove — offline, deterministically — that a read-only grant grants no
 * writable root, a write grant permits only the worktree, and egress is
 * default-deny except the broker. It also captures the two probe receipts a
 * real probe would persist.
 */
export class InProcessPolicyBoundary implements WorkerExecutionBoundary {
  readonly id = "test-double";
  /**
   * The double is NOT a verified OS confinement. The supervisor refuses a REAL
   * (os-process) dispatch against it; it is used only with in-process drivers,
   * where it proves the denial policy offline and deterministically.
   */
  readonly confinement = "test-double" as const;
  private readonly config: BoundaryConfig;
  /** When false, the double simulates a host where the boundary cannot be enforced. */
  private readonly enforceable: boolean;

  constructor(config: BoundaryConfig, opts: { enforceable?: boolean } = {}) {
    this.config = config;
    this.enforceable = opts.enforceable ?? true;
  }

  establish(): BoundaryEstablishment {
    if (!this.enforceable) {
      return {
        established: false,
        reason:
          "the execution boundary is not enforceable on this host (simulated); a restricted " +
          "worker is refused rather than launched unconfined",
      };
    }
    return BoundaryPolicy.establish(this.config);
  }
  /**
   * The double's spawn descriptor is NOT os-enforced — it never confines a real
   * launch. The supervisor never spawns a real worker against the double (it refuses
   * every non-in-process dispatch first), and the real launcher rejects a
   * non-`osEnforced` descriptor, so this can never stand in for real confinement.
   */
  spawnParameters(): ConfinementSpawn {
    return {
      osEnforced: false,
      account: this.config.workerAccount,
      jobObject: this.config.jobObject,
      breakaway: "disabled",
      writableRoots: this.writableRoots(),
      egress: { mode: "default-deny", allow: [this.config.brokerEndpoint] },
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
}
