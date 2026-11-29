// The Windows worker execution boundary (spec section 9.6).
//
// Confinement rests on a real OS boundary, not on the QuickJS sandbox (which
// confines only the script) and not on a hook alone (a hook can fail open).
// Phase 0 selects **one** topology: each gated worker is the harness CLI child
// the supervisor spawns into a **restricted Windows Job Object under a separate
// low-privilege local account**, with:
//   - **Grant-conditioned writable roots** — the bound worktree only under a
//     write-enabling grant; **no writable root at all under a read-only grant**.
//   - **Default-deny egress** except the supervisor's single allow-listed
//     loopback broker endpoint, which holds the authenticated provider
//     connection; any other destination is denied by policy (distinguishable
//     from a connectivity failure).
//   - **Brokered callbacks** — the `agent()` callback and the scoped result tool
//     are brokered by the supervisor, not direct host access.
//
// This file defines the **abstraction**, a **real implementation**
// (`WindowsJobObjectBoundary`) that assembles the Job Object / account / ACL /
// egress parameters, and an in-process **test double** (`TestDoubleBoundary`)
// that enforces the same policy logic deterministically. The unit tests exercise
// the double; the real OS enforcement is proven by the acceptance task (T11) on
// the designated Windows runner. The boundary is recorded in the capability
// record (`executionBoundary`), left `untested` until that probe runs.
//
// **Phase 0 honest deferral (review runtime-r3 #1, #6).** Real OS confinement is
// UNIMPLEMENTED: the launcher that owns process creation under the restricted Job
// Object + low-privilege account does not exist. Therefore NO boundary presents
// `os-enforced` in Phase 0 — not even the real `WindowsJobObjectBoundary`, and not
// with a (no-op/test) `ConfinementApplier` present. The supervisor refuses EVERY
// non-in-process dispatch regardless of the boundary, so a boundary can never admit
// a real worker. The observed `executionBoundary` capability record can ONLY be
// built by a real launcher that issues receipts bound to driver/boundary/attempt/
// endpoint; because no such launcher exists, the shipping boundary NEVER constructs
// an observed record (there is no `describeObserved` on the shipping surface), and
// the capability stays `untested`. The observed-record SHAPE and synthetic
// observations live in the unit-test fixtures only.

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
 * A DOCUMENTED EXTENSION SEAM for the deferred capability to actually APPLY the
 * OS-confinement envelope — the separate low-privilege account, the restricted
 * Windows Job Object (breakaway disabled), the NTFS ACL writable roots and the
 * default-deny egress — to a worker process BEFORE any worker code runs. **There is
 * NO Phase-0 implementation and none is provisioned on any host**
 * (`CONFINEMENT_UNIMPLEMENTED_REASON`): the launcher that would own process creation
 * does not exist yet. Holding an applier NEVER makes a boundary `os-enforced` (a
 * no-op/test applier cannot confine a real launch), and the shipping native launcher
 * NEVER invokes an applier — it refuses to spawn a restricted worker unconditionally.
 * The seam exists only to keep the interface stable for the future launcher; it is
 * inert in Phase 0.
 */
export interface ConfinementApplier {
  /** A durable, non-secret identifier for the applier (recorded, never a credential). */
  readonly provisioning: string;
  /**
   * The future hook that would apply the OS envelope to the worker before any worker
   * code runs, throwing (fail closed) if it cannot. It is NEVER called in Phase 0:
   * the native launcher refuses to spawn before reaching any applier.
   */
  applyBeforeLaunch(spawn: ConfinementSpawn): void;
}

/** A write authorization decision. A denial carries an executor receipt. */
export type WriteDecision =
  | { readonly allowed: true; readonly root: string }
  | { readonly allowed: false; readonly reason: string; readonly receipt: ProbeReceipt };

/** An egress authorization decision. A denial carries an egress receipt. */
export type EgressDecision =
  | { readonly allowed: true; readonly endpoint: string }
  | { readonly allowed: false; readonly reason: string; readonly receipt: ProbeReceipt };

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
   *   - `unprovisioned` — the real Windows boundary (it can verify the denial
   *     POLICY but cannot confine a real launch, because the launcher that owns
   *     process creation is unimplemented in Phase 0).
   *   - `test-double`   — the in-process double used by unit tests; never launches
   *     a real worker.
   * In Phase 0 NO boundary presents `os-enforced` (review runtime-r3 #1): real OS
   * confinement is unimplemented, so the supervisor refuses EVERY non-in-process
   * dispatch regardless of the boundary, and a boundary can never admit an
   * unconfined worker.
   */
  readonly confinement: "unprovisioned" | "test-double";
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
export class TestDoubleBoundary implements WorkerExecutionBoundary {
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
