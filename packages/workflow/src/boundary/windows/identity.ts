// The Windows worker identity pool (spec 7.2; plan W6-OSB deliverable 8).
//
// A pooled source of distinct low-privilege worker principals whose provisioning state
// is DETECTED from the OS (not merely listed): it is provisioned only when every
// runner-level `os.*` item is present, and its prerequisite names exactly the missing
// provisioning item ids — never free text. Each account is resolved to its security
// identifier through the OS, so two account names that resolve to one principal can
// never be leased as two workers (the pool claims one lease per principal).

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import type { ProvisioningReport } from "@afw/schemas";
import { BoundaryUnavailableError } from "../../execution-boundary.ts";
import { IDENTITY_POOL_PREREQUISITE, PooledIdentitySource, type WorkerIdentity, type WorkerIdentitySource } from "../identity.ts";
import { missingRunnerItems, type RunnerProvisioningItem } from "./provisioning.ts";
import type { WindowsApi } from "./win-api.ts";

export interface WindowsIdentityOptions {
  /** The runner-level detection (real OS state). */
  readonly detect: () => ProvisioningReport;
  readonly api: () => WindowsApi;
  /** How long one detection is reused (milliseconds). */
  readonly ttlMs?: number;
  /** The work root holding the cross-process leases (the resolved `AFW_WORK_ROOT` by default). */
  readonly leaseRoot?: string;
}

export class WindowsWorkerIdentitySource extends PooledIdentitySource {
  readonly #detect: () => ProvisioningReport;
  readonly #api: () => WindowsApi;
  readonly #ttl: number;
  readonly #leaseRoot: string | undefined;
  #cache: { readonly at: number; readonly missing: readonly RunnerProvisioningItem[] } | undefined;

  constructor(accounts: readonly string[], options: WindowsIdentityOptions) {
    super(accounts);
    this.#detect = options.detect;
    this.#api = options.api;
    this.#ttl = options.ttlMs ?? 30_000;
    this.#leaseRoot = options.leaseRoot;
  }

  protected override leaseRoot(): string {
    return this.#leaseRoot ?? super.leaseRoot();
  }

  /** The runner items detection reports missing right now (canonical order). */
  missingItems(): readonly RunnerProvisioningItem[] {
    const now = Date.now();
    if (!this.#cache || now - this.#cache.at >= this.#ttl) {
      let missing: readonly RunnerProvisioningItem[];
      try { missing = missingRunnerItems(this.#detect()); }
      catch { missing = ["os.worker-accounts", "os.worker-sids", "os.worker-credential-refs"]; }
      this.#cache = { at: now, missing };
    }
    return this.#cache.missing;
  }

  override get provisioned(): boolean {
    return super.provisioned && this.missingItems().length === 0;
  }

  override prerequisite(): string {
    const missing = this.missingItems();
    return missing.length > 0 ? missing.join(", ") : IDENTITY_POOL_PREREQUISITE;
  }

  protected override resolvePrincipal(account: string): string {
    const found = this.#api().lookupAccount(account);
    if (!found || !found.user) throw new BoundaryUnavailableError("os.worker-sids");
    return found.sid;
  }
}

export interface NativeIdentityValidation {
  readonly api: () => WindowsApi;
  /** The runner's worker roster (account names). */
  readonly roster: () => readonly string[];
  /** The runner items detection reports missing right now. */
  readonly missing: () => readonly RunnerProvisioningItem[];
  /** The external work root holding the cross-process principal leases. */
  readonly leaseRoot: () => string;
}

const principalLeaseFile = (leaseRoot: string, principal: string) =>
  path.join(leaseRoot, "worker-leases", "principal-" + createHash("sha256").update(principal.trim().toLowerCase()).digest("hex"));

/**
 * Wrap ANY worker identity source so nothing it claims is trusted without the OS:
 *   - it is provisioned only when its inner source is AND native detection reports every
 *     runner item present for a roster of at least two accounts;
 *   - every identity it allocates is validated natively before it is returned: the
 *     account is on the roster, resolves through the OS to a local USER whose SID is
 *     exactly the issued principal, is enabled and not an administrator, is not the
 *     runner's own principal, no other live lease of this source holds the same SID or
 *     account, and the durable cross-process principal lease for that SID is held by this
 *     process. A failed check releases the inner lease and refuses before any native
 *     creation (`os.worker-sids`).
 */
export function nativelyValidatedIdentitySource(inner: WorkerIdentitySource, check: NativeIdentityValidation): WorkerIdentitySource {
  const live = new Map<string, { readonly account: string; readonly sid: string }>();
  const refuse = (workerId: string, reason: string): never => {
    try { inner.release(workerId); } catch { /* the lease stays occupied: fail closed */ }
    throw new BoundaryUnavailableError("The allocated worker identity failed native validation: " + reason + " (os.worker-sids)");
  };
  return {
    get provisioned() {
      if (!inner.provisioned) return false;
      try { return check.roster().length >= 2 && check.missing().length === 0; } catch { return false; }
    },
    prerequisite: () => {
      let missing: readonly string[];
      try { missing = check.missing(); } catch { missing = ["os.worker-accounts", "os.worker-sids", "os.worker-credential-refs"]; }
      return missing.length > 0 ? missing.join(", ") : inner.prerequisite();
    },
    allocate: (workerId: string): WorkerIdentity => {
      const identity = inner.allocate(workerId);
      try {
        const api = check.api();
        const account = identity.account.trim();
        if (!check.roster().some((listed) => listed.trim().toLowerCase() === account.toLowerCase())) return refuse(workerId, "the account is not on the runner's worker roster");
        const found = api.lookupAccount(account);
        if (!found || !found.user) return refuse(workerId, "the account does not resolve to a local user");
        const sid = found.sid.toUpperCase();
        if (sid !== identity.principal.trim().toUpperCase()) return refuse(workerId, "the issued principal is not the account's OS security identifier");
        if (sid === api.currentUserSid().toUpperCase()) return refuse(workerId, "the principal is the runner's own");
        const local = api.localUser(account);
        if (!local || !local.enabled || local.privilege === "admin") return refuse(workerId, "the account is not an enabled low-privilege local user");
        for (const [other, held] of live) {
          if (other !== workerId && (held.sid === sid || held.account.toLowerCase() === account.toLowerCase())) return refuse(workerId, "another live worker holds the same principal");
        }
        let owner: string;
        try { owner = readFileSync(principalLeaseFile(check.leaseRoot(), sid), "utf8"); } catch { owner = ""; }
        if (owner !== String(process.pid)) return refuse(workerId, "the cross-process principal lease is not held");
        live.set(workerId, { account, sid });
        return identity;
      } catch (error) {
        if (error instanceof BoundaryUnavailableError) throw error;
        return refuse(workerId, "the OS could not confirm the principal");
      }
    },
    release: (workerId: string) => { inner.release(workerId); live.delete(workerId); },
    activeCount: () => inner.activeCount(),
  };
}

/**
 * Wrap an identity source so a lease returns to the pool ONLY after the worker's native cleanup
 * completed. The cleanup itself is the creator's asynchronous `releaseWorker`, which the launcher
 * AWAITS (contract `ConfinedChildCreator.releaseWorker`) before it releases the identity; a
 * rejection surfaces there. This synchronous release never starts, races or drops a cleanup: it
 * refuses while `holds(workerId)` reports any recorded state of the worker (a cleanup pending,
 * running or failed), so the principal stays occupied until a later awaited release completes.
 */
export function cleanupGatedIdentitySource(inner: WorkerIdentitySource, holds: (workerId: string) => boolean): WorkerIdentitySource {
  return {
    get provisioned() { return inner.provisioned; },
    prerequisite: () => inner.prerequisite(),
    allocate: (workerId: string): WorkerIdentity => inner.allocate(workerId),
    release: (workerId: string) => {
      if (holds(workerId)) throw new Error("Releasing the worker failed: its native cleanup has not completed, so its lease stays occupied");
      inner.release(workerId);
    },
    activeCount: () => inner.activeCount(),
  };
}
