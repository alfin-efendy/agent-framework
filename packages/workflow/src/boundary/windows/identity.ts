// The Windows worker identity pool (spec 7.2; plan W6-OSB deliverable 8).
//
// A pooled source of distinct low-privilege worker principals whose provisioning state
// is DETECTED from the OS (not merely listed): it is provisioned only when every
// runner-level `os.*` item is present, and its prerequisite names exactly the missing
// provisioning item ids — never free text. Each account is resolved to its security
// identifier through the OS, so two account names that resolve to one principal can
// never be leased as two workers (the pool claims one lease per principal).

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
}

export class WindowsWorkerIdentitySource extends PooledIdentitySource {
  readonly #detect: () => ProvisioningReport;
  readonly #api: () => WindowsApi;
  readonly #ttl: number;
  #cache: { readonly at: number; readonly missing: readonly RunnerProvisioningItem[] } | undefined;

  constructor(accounts: readonly string[], options: WindowsIdentityOptions) {
    super(accounts);
    this.#detect = options.detect;
    this.#api = options.api;
    this.#ttl = options.ttlMs ?? 30_000;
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

/**
 * Wrap an identity source so every released lease first revokes the worker's OS state
 * (jobs, grants, token). When revocation fails the lease is NOT released: the principal
 * stays occupied until the operator verifies it (fail closed).
 */
export function revokingIdentitySource(inner: WorkerIdentitySource, revoke: (workerId: string) => void): WorkerIdentitySource {
  return {
    get provisioned() { return inner.provisioned; },
    prerequisite: () => inner.prerequisite(),
    allocate: (workerId: string): WorkerIdentity => inner.allocate(workerId),
    release: (workerId: string) => { revoke(workerId); inner.release(workerId); },
    activeCount: () => inner.activeCount(),
  };
}
