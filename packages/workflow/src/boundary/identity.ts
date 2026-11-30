// Per-worker effective identity (spec section 7.2, "Concurrent-worker isolation").
//
// A shared low-privilege account plus a Job Object does NOT isolate two
// simultaneously confined workers: an ACL for a shared identity can admit a
// peer's checkout. Phase 1 therefore gives each concurrent worker a **distinct
// effective identity** — a per-worker low-privilege local account (or an
// equivalent per-worker isolation primitive) — so that a worker reaches only its
// own worktree checkout and is denied peer worktrees, the run store and other
// runs' state.
//
// This module owns the allocation of those distinct identities. The REAL path is
// a provisioned pool of low-privilege Windows accounts; where no pool is
// provisioned (this dev host), the source is **unprovisioned** and `allocate`
// refuses fail-closed, naming the exact missing prerequisite. The real pool is
// proven on the designated Windows runner (GATE-2/GATE-3); the launcher never
// fabricates an identity.

import { BoundaryUnavailableError } from "../execution-boundary.ts";

/** How a worker's effective identity is isolated from its concurrent peers. */
export type WorkerIsolationKind = "low-privilege-account" | "isolation-primitive";

/** One worker's distinct effective identity. */
export interface WorkerIdentity {
  /** The run-scoped worker this identity is bound to. */
  readonly workerId: string;
  /** The distinct low-privilege local account (or isolation-primitive id). */
  readonly account: string;
  /** How the identity isolates the worker from its peers. */
  readonly isolation: WorkerIsolationKind;
  /** The fresh, per-worker profile root the worker starts from (never shared). */
  readonly profileDir: string;
}

/**
 * A source of distinct per-worker effective identities. A `provisioned` source
 * hands a different identity to each concurrent worker and refuses to reuse a
 * live identity for a second concurrent worker; an **unprovisioned** source
 * refuses `allocate` fail-closed with its exact prerequisite.
 */
export interface WorkerIdentitySource {
  /** Whether a real identity pool is provisioned on this host. */
  readonly provisioned: boolean;
  /** The exact missing prerequisite when this source is unprovisioned. */
  prerequisite(): string;
  /** Allocate a distinct identity for `workerId` (throws `BoundaryUnavailableError`). */
  allocate(workerId: string): WorkerIdentity;
  /** Release a worker's identity back to the pool once the worker has exited. */
  release(workerId: string): void;
  /** How many identities are currently held by live workers. */
  activeCount(): number;
}

/** The exact prerequisite a confined launch needs when no account pool is provisioned. */
export const IDENTITY_POOL_PREREQUISITE =
  "a provisioned pool of distinct low-privilege Windows worker accounts (one effective " +
  "identity per concurrent worker, set via AFW_WORKER_ACCOUNTS on the designated Windows " +
  "runner); none is provisioned on this host";

/**
 * A pool-backed identity source. Constructed with the real provisioned accounts
 * on the Windows runner; constructed **empty** on an unprovisioned host, where it
 * reports `provisioned: false` and refuses `allocate`. It never hands the same
 * account to two concurrent workers, so two simultaneously confined workers
 * always hold distinct effective identities.
 */
export class PooledIdentitySource implements WorkerIdentitySource {
  private readonly free: string[];
  private readonly held = new Map<string, WorkerIdentity>();
  private readonly isolation: WorkerIsolationKind;
  private readonly profileRoot: string;

  constructor(
    accounts: readonly string[],
    opts: { profileRoot?: string; isolation?: WorkerIsolationKind } = {},
  ) {
    // A distinct set only; a duplicated account would not isolate two workers.
    this.free = [...new Set(accounts)];
    this.isolation = opts.isolation ?? "low-privilege-account";
    this.profileRoot = opts.profileRoot ?? "worker-profiles";
  }

  get provisioned(): boolean {
    return this.free.length + this.held.size > 0;
  }

  prerequisite(): string {
    return IDENTITY_POOL_PREREQUISITE;
  }

  allocate(workerId: string): WorkerIdentity {
    if (!this.provisioned) {
      throw new BoundaryUnavailableError(
        `cannot allocate a distinct worker identity: ${IDENTITY_POOL_PREREQUISITE}`,
      );
    }
    const existing = this.held.get(workerId);
    if (existing) {
      throw new BoundaryUnavailableError(
        `worker "${workerId}" already holds a live identity; a confined worker is never ` +
          "re-launched under a second identity while the first is live",
      );
    }
    const account = this.free.shift();
    if (!account) {
      throw new BoundaryUnavailableError(
        "the provisioned worker-account pool is exhausted; a new concurrent worker needs a " +
          "distinct effective identity and none is free — raise the provisioned pool size on " +
          "the Windows runner rather than sharing an identity between concurrent workers",
      );
    }
    const identity: WorkerIdentity = {
      workerId,
      account,
      isolation: this.isolation,
      // A fresh, per-worker profile root — never shared with a peer (spec 7.7).
      profileDir: `${this.profileRoot}/${account}/${workerId}`,
    };
    this.held.set(workerId, identity);
    return identity;
  }

  release(workerId: string): void {
    const identity = this.held.get(workerId);
    if (!identity) return;
    this.held.delete(workerId);
    this.free.push(identity.account);
  }

  activeCount(): number {
    return this.held.size;
  }
}

/**
 * The shipping default identity source. It reads the provisioned pool from
 * `AFW_WORKER_ACCOUNTS` (a comma-separated account list the Windows runner sets);
 * absent, the pool is empty and the source is **unprovisioned**, so the launcher
 * refuses a confined launch fail-closed rather than share an identity.
 */
export function defaultIdentitySource(
  env: Record<string, string | undefined> = process.env,
): WorkerIdentitySource {
  const raw = env["AFW_WORKER_ACCOUNTS"];
  const accounts = raw
    ? raw
        .split(",")
        .map((a) => a.trim())
        .filter((a) => a.length > 0)
    : [];
  return new PooledIdentitySource(accounts);
}
