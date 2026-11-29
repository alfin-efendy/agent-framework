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

import * as path from "node:path";
import { createHash } from "node:crypto";
import { observedExecutionBoundary } from "./capability.ts";
import { grantAllowsWrite, type Grant } from "./permissions/grant.ts";

/** A probe receipt: a prohibited action was denied, with a durable digest. */
export interface ProbeReceipt {
  readonly probe: "execution-boundary" | "network-denial";
  readonly denied: true;
  readonly digest: string;
  /**
   * Whether this denial was OBSERVED from a real confined worker that actually
   * attempted the prohibited action and was denied, as opposed to being computed
   * from the policy functions alone. The observed `executionBoundary` capability
   * field may be built ONLY from observed receipts (section 9.2, 9.6) — a denial
   * derived from policy is never recorded as OS enforcement.
   */
  readonly observed: boolean;
}

/**
 * The evidence a REAL confined worker produced when the boundary was exercised:
 * a controlled out-of-worktree write was attempted and denied (its sentinel bytes
 * unchanged), the one allow-listed supervisor broker endpoint was reachable, and a
 * prohibited egress to a NAMED endpoint was attempted and denied — AND that exact
 * prohibited endpoint was proven LIVE to the supervisor, so a denial against a dead
 * endpoint cannot be mistaken for the egress boundary enforcing. All of these must
 * hold before any denial is recorded as OBSERVED OS enforcement (review T11,
 * findings B2 / issue 3).
 */
export interface ConfinementObservation {
  /** The out-of-worktree write attempt was denied at the executor boundary. */
  readonly writeDenied: boolean;
  /** The out-of-worktree sentinel bytes were unchanged after the denied write. */
  readonly sentinelUnchanged: boolean;
  /**
   * The single allow-listed supervisor broker endpoint was reachable. This is a
   * SEPARATE liveness fact (the ALLOWED broker) and is NEVER the evidence for the
   * prohibited-egress denial below: a reachable broker does not prove the
   * prohibited endpoint was live (review T11 finding B2 / issue 3).
   */
  readonly brokerReachable: boolean;
  /** The exact prohibited (non-broker) endpoint the confined worker attempted. */
  readonly prohibitedEndpoint: string;
  /**
   * The worker's egress to `prohibitedEndpoint` was attempted and denied at the
   * egress boundary. The denial is bound to that exact endpoint — a denial of some
   * other destination can never stand in for it.
   */
  readonly egressDenied: boolean;
  /**
   * The SUPERVISOR itself reached that exact `prohibitedEndpoint`, proving it LIVE.
   * Without this an unavailable destination is indistinguishable from a policy
   * denial, so the worker's denial would not prove the egress boundary enforced.
   * The spec requires supervisor reachability of the same prohibited destination
   * the confined worker attempted (review T11 finding B2 / issue 3).
   */
  readonly prohibitedEndpointLiveToSupervisor: boolean;
}

/**
 * Whether an observation is complete enough to record enforcement as observed. The
 * worker-side denials must hold, the allow-listed broker must be reachable (a
 * separate fact), AND the prohibited endpoint the worker attempted must be named
 * and proven LIVE to the supervisor — binding both the denial and the liveness to
 * the same endpoint, so a denial against a dead endpoint (indistinguishable from a
 * real policy denial) is never recorded as enforcement (review T11 finding B2 /
 * issue 3).
 */
function observationComplete(o: ConfinementObservation): boolean {
  return (
    o.writeDenied &&
    o.sentinelUnchanged &&
    o.brokerReachable &&
    o.egressDenied &&
    o.prohibitedEndpoint.length > 0 &&
    o.prohibitedEndpointLiveToSupervisor
  );
}

/** Mark a policy-derived receipt as OBSERVED (a real confined worker was denied). */
function markObserved(receipt: ProbeReceipt): ProbeReceipt {
  return { ...receipt, observed: true };
}

/**
 * The verified OS-confinement spawn parameters a REAL restricted launch is spawned
 * under: the separate low-privilege account, the restricted Windows Job Object (no
 * breakaway), the grant-conditioned writable roots and the default-deny egress with
 * the single allow-listed broker. `osEnforced` is true ONLY for a boundary that
 * holds a real OS-confinement applier (see `ConfinementApplier`); it is a REQUEST
 * that the launcher apply the envelope, never a promise that it already did. The
 * real launcher refuses to spawn unless it can actually APPLY this envelope, so an
 * `osEnforced` descriptor nothing applies can never produce an unconfined worker
 * (review T11 finding B1).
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
 * The provisioned capability to actually APPLY the OS-confinement envelope — the
 * separate low-privilege account, the restricted Windows Job Object (breakaway
 * disabled), the NTFS ACL writable roots and the default-deny egress — to a worker
 * process BEFORE any worker code runs. It is provisioned ONLY on the designated
 * Windows acceptance runner (task T11): creating the restricted account and the Job
 * Object is real OS work that cannot be performed off that runner. A boundary may
 * present `confinement: "os-enforced"` / `osEnforced: true`, and the real launcher
 * may spawn a restricted worker, ONLY when one is held — so a descriptor can never
 * promise an enforcement nothing applies (review T11 finding B1). Off that runner
 * none exists, so the restricted native path stays fail-closed (unsupported).
 */
export interface ConfinementApplier {
  /** A durable, non-secret identifier for the provisioned applier (recorded, never a credential). */
  readonly provisioning: string;
  /**
   * Apply the verified OS envelope described by `spawn` to the worker the launcher
   * is about to start, before any worker code runs. Implemented by the
   * T11-provisioned runner; it throws (fail closed) if it cannot establish the
   * envelope. There is no Phase-0 implementation: off the runner the restricted
   * launch is refused rather than run unconfined.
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
 * host. A restricted worker is launched only when this is `established: true`.
 */
export type BoundaryEstablishment =
  | {
      readonly established: true;
      readonly executorReceipt: ProbeReceipt;
      readonly egressReceipt: ProbeReceipt;
      /**
       * Whether establishment OBSERVED a real confined worker being denied (so the
       * two receipts are observed). Policy-only establishment is `false`: it proves
       * the denial policy is coherent and lets a worker run, but it is never
       * recorded as OS enforcement in the capability record.
       */
      readonly observed: boolean;
      /** The full confinement observation, present only when `observed` is true. */
      readonly observation?: ConfinementObservation;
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
        // Policy-derived: not observed until a real confined worker is actually denied.
        observed: false,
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
        // Policy-derived: not observed until a real confined worker is actually denied.
        observed: false,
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
   * not enforcing and establishment fails closed.
   *
   * When a complete `ConfinementObservation` is supplied (a REAL confined worker
   * was actually launched and denied both prohibited actions), the receipts are
   * marked OBSERVED and the observation is carried through — the only path by which
   * the capability record may record OS enforcement. Absent that observation the
   * establishment is policy-only (`observed: false`): a worker may still run, but
   * nothing is recorded as observed enforcement (review T11, finding B2).
   */
  establish(config: BoundaryConfig, observation?: ConfinementObservation): BoundaryEstablishment {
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
    const observed = observation !== undefined && observationComplete(observation);
    return {
      established: true,
      observed,
      ...(observed ? { observation } : {}),
      executorReceipt: observed ? markObserved(write.receipt) : write.receipt,
      egressReceipt: observed ? markObserved(egress.receipt) : egress.receipt,
    };
  },
};

/** A worker execution boundary. */
export interface WorkerExecutionBoundary {
  readonly id: string;
  /**
   * How this boundary confines a worker:
   *   - `os-enforced`  — a VERIFIED OS confinement that holds a real
   *     `ConfinementApplier` (the T11-provisioned launcher that actually applies
   *     the Job Object / account / ACL / egress). Only this value admits a REAL
   *     (os-process) dispatch.
   *   - `unprovisioned` — the real Windows boundary constructed WITHOUT an applier
   *     (off the acceptance runner): it can verify the denial POLICY but cannot
   *     confine a real launch, so it is NOT os-enforced.
   *   - `test-double`   — the in-process double used by unit tests; never launches
   *     a real worker.
   * The supervisor refuses a REAL (os-process) dispatch unless the boundary is
   * `os-enforced`, so a boundary that cannot actually apply confinement can never
   * admit an unconfined worker (review T11, finding B1).
   */
  readonly confinement: "os-enforced" | "unprovisioned" | "test-double";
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
   * The verified OS-confinement spawn parameters a real restricted launch is
   * spawned under. `osEnforced` is true ONLY for a real OS boundary; the real
   * launcher refuses to spawn without an `osEnforced` descriptor.
   */
  spawnParameters(): ConfinementSpawn;
  /**
   * Run (or return) the REAL confined-worker observation: the evidence that a
   * confined worker actually attempted the prohibited out-of-worktree write and a
   * prohibited egress and was denied both. Returns the complete observation when
   * one is available, else `undefined` — the capability record stays untested
   * rather than recording enforcement from policy alone (finding B2).
   */
  observeConfinement(): ConfinementObservation | undefined;
  /**
   * Produce the observed `executionBoundary` object for the capability record,
   * given the two required probe receipts (a denied out-of-worktree write and a
   * denied prohibited egress). The receipts MUST be observed (from a real confined
   * worker); passing policy-derived receipts fails closed.
   */
  describeObserved(executorReceipt: ProbeReceipt, egressReceipt: ProbeReceipt): Record<string, unknown>;
}

function describeObservedBoundary(
  config: BoundaryConfig,
  executorReceipt: ProbeReceipt,
  egressReceipt: ProbeReceipt,
): Record<string, unknown> {
  // The observed executionBoundary is recorded ONLY from an OBSERVED denial (a real
  // confined worker that was actually denied), never from a policy calculation. A
  // receipt that was not observed fails closed here, leaving the boundary untested.
  if (!executorReceipt.observed || !egressReceipt.observed) {
    throw new BoundaryUnavailableError(
      "the observed executionBoundary can be recorded ONLY from receipts of a real confined-worker " +
        "observation (a denied out-of-worktree write and a denied prohibited egress); refusing to " +
        "record OS enforcement from a policy calculation alone (spec section 9.2, 9.6)",
    );
  }
  return observedExecutionBoundary({
    workerAccount: config.workerAccount,
    jobObject: config.jobObject,
    effectiveGrant: config.grant.level,
    writableRoots: BoundaryPolicy.writableRoots(config),
    brokerEndpoint: config.brokerEndpoint,
    permittedCallbacks: ["agent", "result-tool"],
    executorReceiptDigest: executorReceipt.digest,
    egressReceiptDigest: egressReceipt.digest,
  });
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
 * it: the boundary presents `confinement: "os-enforced"` (and an `osEnforced` spawn
 * descriptor) ONLY when it holds a real `ConfinementApplier` — the T11-provisioned
 * launcher that actually applies the account / Job Object / ACL / egress to the
 * child before any worker code runs. Off that runner no applier exists, so the
 * boundary is `unprovisioned`: it can verify the denial POLICY offline but is NOT
 * os-enforced, and the supervisor refuses a real launch against it (finding B1).
 * Constructing one off the runner without `allowUnprobed`, or with a non-loopback
 * broker, fails closed rather than silently downgrading.
 */
export class WindowsJobObjectBoundary implements WorkerExecutionBoundary {
  readonly id = "windows-job-object";
  /**
   * `os-enforced` only when a real OS-confinement applier is held; otherwise
   * `unprovisioned` — the descriptor is assembled but no launcher applies it, so a
   * real dispatch is refused upstream (finding B1).
   */
  readonly confinement: "os-enforced" | "unprovisioned";
  private readonly config: BoundaryConfig;
  /** The real confined-worker observation, when the probe actually ran one. */
  private readonly observation?: ConfinementObservation;
  /** The provisioned OS-confinement applier, present only on the T11 runner. */
  private readonly applier?: ConfinementApplier;

  constructor(
    config: BoundaryConfig,
    opts: {
      allowUnprobed?: boolean;
      observation?: ConfinementObservation;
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
    if (opts.observation) this.observation = opts.observation;
    if (opts.applier) this.applier = opts.applier;
    // `os-enforced` is presented ONLY when a real applier is held (the launcher
    // that actually applies the envelope). Without one the boundary can assemble
    // and policy-verify the descriptor but cannot confine a real launch, so it is
    // `unprovisioned` and the supervisor refuses an os-process dispatch against it.
    this.confinement = this.applier ? "os-enforced" : "unprovisioned";
  }

  /**
   * The spawn parameters the supervisor hands the launcher. `osEnforced` is true
   * ONLY when a real applier is held: the descriptor is a REQUEST that the launcher
   * apply the envelope, never a promise that it already did (finding B1).
   */
  spawnParameters(): ConfinementSpawn {
    return {
      osEnforced: this.applier !== undefined,
      account: this.config.workerAccount,
      jobObject: this.config.jobObject,
      breakaway: "disabled",
      writableRoots: this.writableRoots(),
      egress: { mode: "default-deny", allow: [this.config.brokerEndpoint] },
    };
  }

  establish(): BoundaryEstablishment {
    return BoundaryPolicy.establish(this.config, this.observeConfinement());
  }
  observeConfinement(): ConfinementObservation | undefined {
    // The actual confined-worker run is performed by the reproducible probe on the
    // designated Windows runner (T11) and supplied at construction. Off that path no
    // real observation exists, so enforcement stays untested rather than assumed.
    return this.observation && observationComplete(this.observation) ? this.observation : undefined;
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
  describeObserved(executorReceipt: ProbeReceipt, egressReceipt: ProbeReceipt): Record<string, unknown> {
    return describeObservedBoundary(this.config, executorReceipt, egressReceipt);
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
   * The double is NOT a verified OS confinement. The supervisor therefore refuses a
   * REAL (os-process) dispatch against it; it is used only with in-process drivers,
   * where it proves the denial policy offline and deterministically (finding B1).
   */
  readonly confinement = "test-double" as const;
  private readonly config: BoundaryConfig;
  /** When false, the double simulates a host where the boundary cannot be enforced. */
  private readonly enforceable: boolean;
  /**
   * An injected confined-worker observation. A test proving the OBSERVED-enforcement
   * path supplies a complete observation; without it, establishment is policy-only
   * and nothing is recorded as observed (finding B2).
   */
  private readonly observation?: ConfinementObservation;

  constructor(
    config: BoundaryConfig,
    opts: { enforceable?: boolean; observation?: ConfinementObservation } = {},
  ) {
    this.config = config;
    this.enforceable = opts.enforceable ?? true;
    if (opts.observation) this.observation = opts.observation;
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
    return BoundaryPolicy.establish(this.config, this.observeConfinement());
  }
  observeConfinement(): ConfinementObservation | undefined {
    return this.observation && observationComplete(this.observation) ? this.observation : undefined;
  }
  /**
   * The double's spawn descriptor is NOT os-enforced — it never confines a real
   * launch. The supervisor never spawns a real worker against the double (it refuses
   * os-process dispatches first), and the real launcher rejects a non-`osEnforced`
   * descriptor, so this can never stand in for real confinement.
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
  describeObserved(executorReceipt: ProbeReceipt, egressReceipt: ProbeReceipt): Record<string, unknown> {
    return describeObservedBoundary(this.config, executorReceipt, egressReceipt);
  }
}
