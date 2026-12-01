// The Windows confinement applier (spec 7.2, 12.2, Decision 5; plan W6-OSB deliverable 3).
//
// For one leased worker principal it:
//   - verifies the provisioned per-SID egress rule group (an enabled outbound block rule
//     for any remote address scoped to the worker's SID; loopback, where the per-worker
//     broker listens and authenticates the peer's principal, is the only reachable
//     destination);
//   - places an explicit DENY ACE for the worker SID on the shared targets — the
//     worktrees root (so every PEER checkout inherits the deny), the run store, the
//     homes root (other workers' harness homes), the lease records and the shared git
//     common directory — idempotently (an existing deny is never re-propagated);
//   - grants the worker an explicit allow on exactly its own checkout (modify under a
//     write grant, read/execute under a read-only grant) and on its own sanitized
//     profile home. An explicit allow on the own checkout precedes the inherited deny,
//     so the worker reaches only its own checkout;
//   - verifies every entry it placed by reading the DACLs back;
//   - revokes every grant it issued on release, and can revoke the write grant alone to
//     FENCE a lingering worker. The denies stay in place (strictly more restrictive).
//
// It never reads or stores a credential. Errors name the failed step, never a path.

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync } from "node:fs";
import * as path from "node:path";
import { evidenceDigest } from "@afw/schemas";
import type { ConfinementApplier, ConfinementSpawn } from "../../execution-boundary.ts";
import type { EffectiveLaunchDescriptor } from "../os-launcher.ts";
import { ACE_INHERIT, FILE_ACCESS, type WindowsApi } from "./win-api.ts";
import { EGRESS_RULE_GROUP, egressRulesCover } from "./provisioning.ts";

export const WINDOWS_APPLIER_PROVISIONING = "windows-checkout-dacl+egress-rule-group/1";

/** The grants one application issued (kept to revoke exactly them). */
export interface AppliedConfinement {
  readonly sid: string;
  readonly checkout: string;
  readonly checkoutMask: number;
  readonly profile: string;
  readonly denied: readonly string[];
}

export interface WindowsApplierOptions {
  readonly api: WindowsApi;
  /** The external work root (the run store, worktrees, homes and leases live under it). */
  readonly workRoot: string;
  /** The firewall rule group to verify (the provisioned default). */
  readonly egressGroup?: string;
  /** Milliseconds to wait for the cross-process DACL lock. */
  readonly lockTimeoutMs?: number;
}

const SID = /^S-1-(?:[0-9]+-)+[0-9]+$/i;
const same = (a: string, b: string) => a.toUpperCase() === b.toUpperCase();

/** The shared git common directory of a checkout (undefined when the checkout is not a git worktree). */
export function gitCommonDirOf(checkout: string): string | undefined {
  const marker = path.join(checkout, ".git");
  let stat;
  try { stat = statSync(marker); } catch { return undefined; }
  if (stat.isDirectory()) return marker;
  const text = readFileSync(marker, "utf8");
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(text);
  if (!match) return undefined;
  const gitdir = path.resolve(checkout, match[1]!);
  try {
    const common = readFileSync(path.join(gitdir, "commondir"), "utf8").trim();
    return path.resolve(gitdir, common);
  } catch {
    return gitdir;
  }
}

export class WindowsConfinementApplier implements ConfinementApplier {
  readonly provisioning = WINDOWS_APPLIER_PROVISIONING;
  readonly #api: WindowsApi;
  readonly #workRoot: string;
  readonly #group: string;
  readonly #lockTimeoutMs: number;
  readonly #applied = new WeakMap<ConfinementSpawn, AppliedConfinement>();

  constructor(options: WindowsApplierOptions) {
    this.#api = options.api;
    this.#workRoot = path.resolve(options.workRoot);
    this.#group = options.egressGroup ?? EGRESS_RULE_GROUP;
    this.#lockTimeoutMs = options.lockTimeoutMs ?? 30_000;
  }

  /** The shared targets every worker SID is explicitly denied (those that exist). */
  sharedDenyTargets(checkout: string): string[] {
    const targets = ["worktrees", "runs", "homes", "worker-leases"].map((dir) => path.join(this.#workRoot, dir));
    const common = gitCommonDirOf(checkout);
    if (common) targets.push(common);
    return targets.filter((target) => existsSync(target));
  }

  applyBeforeLaunch(spawn: ConfinementSpawn): void {
    this.apply(spawn as EffectiveLaunchDescriptor);
  }

  revokeAfterRelease(spawn: ConfinementSpawn): void {
    this.release(spawn as EffectiveLaunchDescriptor);
  }

  /** Apply the envelope for one issued worker (idempotent per descriptor). */
  apply(descriptor: EffectiveLaunchDescriptor): AppliedConfinement {
    const existing = this.#applied.get(descriptor);
    if (existing) return existing;
    const sid = descriptor.principal?.toUpperCase();
    if (!sid || !SID.test(sid)) throw new Error("The issued worker principal is not an OS security identifier");
    if (!path.isAbsolute(descriptor.checkout) || !path.isAbsolute(descriptor.profile?.directory ?? "")) {
      throw new Error("The worker checkout and profile home must be absolute");
    }
    // Egress first: a worker whose per-SID egress rule is missing is never granted anything.
    if (!egressRulesCover(this.#api.firewallRules(this.#group), sid)) {
      throw new Error("The provisioned egress rule group has no enabled outbound block rule for the worker principal (os.egress-rule-group)");
    }
    const writable = descriptor.writableRoots.length > 0;
    if (writable && (descriptor.writableRoots.length !== 1 || path.resolve(descriptor.writableRoots[0]!) !== path.resolve(descriptor.checkout))) {
      throw new Error("The only writable root must be the worker's own checkout");
    }
    const checkoutMask = writable ? FILE_ACCESS.MODIFY : FILE_ACCESS.READ_EXECUTE;
    const denied = this.sharedDenyTargets(descriptor.checkout);
    const applied: AppliedConfinement = Object.freeze({ sid, checkout: path.resolve(descriptor.checkout), checkoutMask,
      profile: path.resolve(descriptor.profile.directory), denied: Object.freeze(denied) });
    try {
      this.#withLock(() => {
        for (const target of denied) {
          if (!this.#hasExplicit(target, sid, false, FILE_ACCESS.ALL)) this.#api.setFileAce(target, sid, false, FILE_ACCESS.ALL);
        }
        this.#api.setFileAce(applied.checkout, sid, true, checkoutMask);
        this.#api.setFileAce(applied.profile, sid, true, FILE_ACCESS.MODIFY);
      });
    } catch (error) {
      // A partial application never leaves a grant behind (the denies stay: strictly more restrictive).
      try { this.#revoke(applied); } catch { /* the original failure is reported */ }
      throw error;
    }
    try {
      for (const target of denied) if (!this.#hasExplicit(target, sid, false, FILE_ACCESS.ALL)) throw new Error("A shared-target deny entry did not persist");
      if (!this.#hasExplicit(applied.checkout, sid, true, checkoutMask)) throw new Error("The own-checkout grant did not persist");
      if (!writable && this.#grantsWrite(applied.checkout, sid)) throw new Error("A read-only worker holds a write grant on its checkout");
      if (!this.#hasExplicit(applied.profile, sid, true, FILE_ACCESS.MODIFY)) throw new Error("The profile-home grant did not persist");
    } catch (error) {
      this.#revoke(applied);
      throw error;
    }
    this.#applied.set(descriptor, applied);
    return applied;
  }

  /** Revoke the worker's write access to its checkout (the fence) and return the verified evidence digest. */
  fenceWrites(descriptor: EffectiveLaunchDescriptor): string {
    const applied = this.#applied.get(descriptor);
    if (!applied) throw new Error("No applied confinement exists for this worker");
    this.#withLock(() => this.#api.removeFileAces(applied.checkout, applied.sid, true));
    if (this.#grantsWrite(applied.checkout, applied.sid)) throw new Error("The worker still holds write access to its checkout");
    return evidenceDigest({ fence: "afw-windows-write-revoked/1", sid: applied.sid, challenge: descriptor.challenge,
      assignment: { runId: descriptor.assignment.runId, opId: descriptor.assignment.opId, attemptId: descriptor.assignment.attemptId },
      checkoutAces: this.#explicitFor(applied.checkout, applied.sid) });
  }

  /** Revoke every grant this applier issued for the worker (idempotent). */
  release(descriptor: EffectiveLaunchDescriptor): void {
    const applied = this.#applied.get(descriptor);
    if (!applied) return;
    this.#revoke(applied);
    this.#applied.delete(descriptor);
  }

  appliedTo(descriptor: EffectiveLaunchDescriptor): AppliedConfinement | undefined {
    return this.#applied.get(descriptor);
  }

  #revoke(applied: AppliedConfinement): void {
    const failures: unknown[] = [];
    this.#withLock(() => {
      for (const target of [applied.checkout, applied.profile]) {
        try { if (existsSync(target)) this.#api.removeFileAces(target, applied.sid, true); } catch (error) { failures.push(error); }
      }
    });
    for (const target of [applied.checkout, applied.profile]) {
      if (existsSync(target) && this.#explicitFor(target, applied.sid).some((ace) => ace.allow)) failures.push(new Error("A grant survived revocation"));
    }
    if (failures.length) throw new Error("Revoking the worker grants failed: " + (failures[0] as Error).message);
  }

  #explicitFor(target: string, sid: string) {
    return this.#api.fileAces(target).filter((ace) => !ace.inherited && same(ace.sid, sid))
      .map((ace) => ({ allow: ace.allow, mask: ace.mask, flags: ace.flags }));
  }

  #hasExplicit(target: string, sid: string, allow: boolean, mask: number): boolean {
    return this.#api.fileAces(target).some((ace) => !ace.inherited && ace.allow === allow && same(ace.sid, sid) &&
      (ace.mask & mask) === mask && (ace.flags & ACE_INHERIT) === ACE_INHERIT);
  }

  #grantsWrite(target: string, sid: string): boolean {
    return this.#api.fileAces(target).some((ace) => ace.allow && same(ace.sid, sid) && (ace.mask & (FILE_ACCESS.WRITE_BITS | 0x50000000)) !== 0);
  }

  /** Serialize DACL read-modify-write across supervisors sharing the work root. */
  #withLock(body: () => void): void {
    const lock = path.join(this.#workRoot, "worker-leases", "dacl.lock");
    mkdirSync(path.dirname(lock), { recursive: true });
    const deadline = Date.now() + this.#lockTimeoutMs;
    let fd: number | undefined;
    for (;;) {
      try { fd = openSync(lock, "wx"); break; }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EEXIST") throw error;
        try { if (Date.now() - statSync(lock).mtimeMs > 5 * 60_000) unlinkSync(lock); } catch { /* raced */ }
        if (Date.now() > deadline) throw new Error("Timed out waiting for the worker DACL lock");
        Bun.sleepSync(20);
      }
    }
    try { body(); } finally {
      closeSync(fd);
      try { unlinkSync(lock); } catch { /* already gone */ }
    }
  }
}
