// The Windows confinement applier (spec 7.2, 12.2, Decision 5; plan W6-OSB deliverable 3).
//
// For one leased worker principal it:
//   - verifies the EFFECTIVE (active-store) egress policy before anything is granted:
//     the firewall is on for every profile, an enabled outbound block rule on every
//     profile is scoped to exactly the worker's SID and narrowed by no filter, and no
//     rule overrides it (loopback, where the per-worker broker listens and authenticates
//     the peer's principal, is the only reachable destination);
//   - places an explicit DENY ACE for the worker SID on every REQUIRED shared target —
//     the worktrees root (so every PEER checkout inherits the deny), the run store, the
//     homes root (other workers' harness homes), the lease records and the shared git
//     common directory of a git-worktree checkout — creating a missing work-root target
//     first, idempotently (an existing deny is never re-propagated);
//   - grants the worker an explicit allow on exactly its own checkout (modify under a
//     write grant, read/execute under a read-only grant) and on its own sanitized
//     profile home. An explicit allow on the own checkout precedes the inherited deny,
//     so the worker reaches only its own checkout;
//   - denies the worker the daemon's whole run registry (the descriptor's
//     `registryDirectory`, wherever it lies on the work root's volume) as a subtree and
//     grants it READ-ONLY access on exactly its own issued run directory
//     (`runDirectory`); the run-store rights are reported (`appliedTo().runStoreRights`)
//     only after the worker token's effective rights showed the subtree deny, no access to
//     the registry root or any peer run, and read-only access on exactly the owner directory;
//   - verifies every entry it placed by reading the DACLs back, and — once the worker's
//     token exists — verifies the EFFECTIVE rights the OS grants that token: its own
//     checkout and home carry exactly the issued access, and no shared target or
//     descendant (a protected peer child, an entry with its own explicit allow, an entry
//     the deny did not reach) grants it any access at all;
//   - revokes every grant it issued on release, and can revoke the write grant alone to
//     FENCE a lingering worker. The denies stay in place (strictly more restrictive).
//
// It never reads or stores a credential. Errors name the failed step, never a path.

import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { evidenceDigest, ownerRunStoreGrantDigest, type RunStoreRights } from "@afw/schemas";
import { resolveWorkRoot } from "../../../../../scripts/env-bootstrap.ts";
import type { ConfinementApplier, ConfinementSpawn } from "../../execution-boundary.ts";
import type { EffectiveLaunchDescriptor } from "../os-launcher.ts";
import { ACE_INHERIT, FILE_ACCESS, grantsAccess, type FileAce, type WindowsApi, type WinHandle } from "./win-api.ts";
import { EGRESS_RULE_GROUP, egressPolicyError } from "./provisioning.ts";

export const WINDOWS_APPLIER_PROVISIONING = "windows-checkout-dacl+egress-rule-group/2";

/** The work-root directories every worker SID is explicitly denied (created when missing). */
export const SHARED_WORK_ROOT_TARGETS: readonly string[] = Object.freeze(["worktrees", "runs", "homes", "worker-leases"]);

/** The grants one application issued (kept to revoke exactly them). */
export interface AppliedConfinement {
  readonly sid: string;
  readonly checkout: string;
  readonly checkoutMask: number;
  readonly profile: string;
  readonly denied: readonly string[];
  /** The daemon's run registry root, denied to the worker as a subtree (absolute). */
  readonly registry: string;
  /** The worker's own issued run directory, its only read-only grant in the registry (absolute). */
  readonly ownerDirectory: string;
  /** The run-store rights the issuance requires (reported only once verified). */
  readonly expectedRunStoreRights: RunStoreRights;
}

/** The active envelope the launcher reads: the applied grants and, once verified, the run-store rights. */
export type AppliedEnvelope = AppliedConfinement & { readonly runStoreRights?: RunStoreRights };

/** The read-only access the owner directory carries (and nothing else). */
const OWNER_READ = FILE_ACCESS.READ_EXECUTE;

/** What one effective-rights verification inspected (no path, no credential). */
export interface EffectiveIsolation {
  /** Shared entries read. */
  readonly inspected: number;
  /** Entries whose effective rights the OS computed for the worker token (protected, explicitly granted or unreached by the deny). */
  readonly checked: number;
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
const strictlyInside = (root: string, candidate: string) => {
  const relative = path.relative(root, candidate);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
};
const insideOrSame = (root: string, candidate: string) => path.resolve(root) === path.resolve(candidate) || strictlyInside(root, candidate);

/**
 * A git administrative reference that names a LOCAL path: on Windows neither rooted without a
 * drive (`\\...` UNC, `\\.\\` device or pipe, `\\?\\` namespace, `/...`) nor a drive-relative
 * `X:name`; never a NUL. Anything else is refused before it is touched.
 */
export function localGitReference(reference: string): boolean {
  if (!reference || reference.includes("\0")) return false;
  if (process.platform !== "win32") return true;
  return !/^[\\/]/.test(reference) && (!/^[a-z]:/i.test(reference) || /^[a-z]:[\\/]/i.test(reference));
}

/**
 * The shared git common directory of a checkout (undefined when the checkout is not a git
 * worktree). The marker, the administrative directory and its `commondir` file are each
 * inspected without following a link, and every reference must be a local path
 * (`localGitReference`): a gitfile naming a pipe, a share or a device is refused before
 * anything it names is opened (fail closed).
 */
export function gitCommonDirOf(checkout: string): string | undefined {
  const marker = path.join(checkout, ".git");
  const stat = lstatSync(marker, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (stat.isSymbolicLink()) throw new Error("The checkout's git marker is a link");
  if (stat.isDirectory()) return marker;
  if (!stat.isFile()) throw new Error("The checkout's git marker is not a regular file");
  const text = readFileSync(marker, "utf8");
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(text);
  if (!match) return undefined;
  if (!localGitReference(match[1]!)) throw new Error("The checkout's git reference is not a local path");
  const gitdir = path.resolve(checkout, match[1]!);
  const admin = lstatSync(gitdir, { throwIfNoEntry: false });
  if (!admin || admin.isSymbolicLink() || !admin.isDirectory()) throw new Error("The checkout's git administrative directory is not a local directory");
  const pointer = path.join(gitdir, "commondir");
  const common = lstatSync(pointer, { throwIfNoEntry: false });
  if (!common) return gitdir;
  if (common.isSymbolicLink() || !common.isFile()) throw new Error("The checkout's commondir pointer is not a regular file");
  const reference = readFileSync(pointer, "utf8").trim();
  if (!localGitReference(reference)) throw new Error("The checkout's git common reference is not a local path");
  return path.resolve(gitdir, reference);
}

export class WindowsConfinementApplier implements ConfinementApplier {
  readonly provisioning = WINDOWS_APPLIER_PROVISIONING;
  readonly #api: WindowsApi;
  readonly #workRoot: string;
  readonly #group: string;
  readonly #lockTimeoutMs: number;
  /** This applier holds the cross-supervisor lock for the step now running (synchronous steps only). */
  #held = false;
  readonly #applied = new WeakMap<ConfinementSpawn, AppliedConfinement>();
  /** Run-store rights whose effective rights the worker token was verified to hold. */
  readonly #verifiedRunStore = new WeakMap<ConfinementSpawn, RunStoreRights>();

  constructor(options: WindowsApplierOptions) {
    this.#api = options.api;
    this.#workRoot = path.resolve(options.workRoot);
    this.#group = options.egressGroup ?? EGRESS_RULE_GROUP;
    this.#lockTimeoutMs = options.lockTimeoutMs ?? 30_000;
  }

  /**
   * The shared targets every worker SID is explicitly denied: the work-root targets
   * (created when missing) and the git common directory of a git-worktree checkout,
   * which must exist. Throws when a required target cannot be established.
   */
  sharedDenyTargets(checkout: string): string[] {
    const targets = SHARED_WORK_ROOT_TARGETS.map((dir) => path.join(this.#workRoot, dir));
    for (const target of targets) mkdirSync(target, { recursive: true });
    const common = gitCommonDirOf(checkout);
    if (common !== undefined) {
      const found = lstatSync(common, { throwIfNoEntry: false });
      if (!found || found.isSymbolicLink() || !found.isDirectory()) throw new Error("The checkout's shared git common directory is missing");
      targets.push(common);
    }
    return targets;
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
    const checkout = path.resolve(descriptor.checkout), profile = path.resolve(descriptor.profile.directory);
    // Peer isolation rests on the shared roots' denies: the checkout must live under the
    // worktrees root and the profile home under the homes root.
    if (!strictlyInside(path.join(this.#workRoot, "worktrees"), checkout)) throw new Error("The worker checkout is not inside the work root's worktrees directory");
    if (!strictlyInside(path.join(this.#workRoot, "homes"), profile)) throw new Error("The worker profile home is not inside the work root's homes directory");
    // Egress first: a worker whose effective egress policy is incomplete is never granted anything.
    const egress = egressPolicyError(this.#api.firewallPolicy(this.#group), sid);
    if (egress) throw new Error("The effective egress policy does not confine the worker principal: " + egress + " (os.egress-rule-group)");
    const writable = descriptor.writableRoots.length > 0;
    if (writable && (descriptor.writableRoots.length !== 1 || path.resolve(descriptor.writableRoots[0]!) !== checkout)) {
      throw new Error("The only writable root must be the worker's own checkout");
    }
    const checkoutMask = writable ? FILE_ACCESS.MODIFY : FILE_ACCESS.READ_EXECUTE;
    const { registry, ownerDirectory, expected } = this.#runStore(descriptor, checkout, profile);
    const denied = this.sharedDenyTargets(checkout);
    mkdirSync(ownerDirectory, { recursive: true });
    if (!denied.some((target) => path.relative(target, registry) === "")) denied.push(registry);
    const applied: AppliedConfinement = Object.freeze({ sid, checkout, checkoutMask, profile, denied: Object.freeze(denied),
      registry, ownerDirectory, expectedRunStoreRights: expected });
    // Recorded BEFORE any grant is placed, so a release always revokes what was placed
    // even when this application fails part-way and its own rollback fails too.
    this.#applied.set(descriptor, applied);
    try {
      this.#withLock(() => {
        for (const target of denied) {
          if (!this.#hasExplicit(target, sid, false, FILE_ACCESS.ALL)) this.#api.setFileAce(target, sid, false, FILE_ACCESS.ALL);
        }
        this.#api.setFileAce(applied.checkout, sid, true, checkoutMask);
        this.#api.setFileAce(applied.profile, sid, true, FILE_ACCESS.MODIFY);
        this.#api.setFileAce(applied.ownerDirectory, sid, true, OWNER_READ);
      });
      for (const target of denied) if (!this.#hasExplicit(target, sid, false, FILE_ACCESS.ALL)) throw new Error("A shared-target deny entry did not persist");
      if (!this.#hasExplicit(applied.checkout, sid, true, checkoutMask)) throw new Error("The own-checkout grant did not persist");
      if (!writable && this.#grantsWrite(applied.checkout, sid)) throw new Error("A read-only worker holds a write grant on its checkout");
      if (!this.#hasExplicit(applied.profile, sid, true, FILE_ACCESS.MODIFY)) throw new Error("The profile-home grant did not persist");
      if (!this.#hasExplicit(applied.ownerDirectory, sid, true, OWNER_READ) || this.#grantsWrite(applied.ownerDirectory, sid)) {
        throw new Error("The owner run-directory read grant did not persist as read-only");
      }
    } catch (error) {
      // A partial application never leaves a grant behind (the denies stay: strictly more
      // restrictive). When the rollback itself fails, the record stays so `release`
      // retries it and the creator keeps the lease until it succeeds.
      try { this.release(descriptor); } catch { /* the original failure is reported; the record is kept */ }
      throw error;
    }
    return applied;
  }

  /**
   * Verify the EFFECTIVE rights the OS grants the worker's own token: exactly the issued
   * access on its checkout and profile home, and NO access to any shared target or any
   * descendant that does not plainly inherit the deny (a protected entry, an entry with
   * an explicit allow, an entry the deny did not reach). Throws (fail closed) otherwise.
   */
  verifyEffective(descriptor: EffectiveLaunchDescriptor, token: WinHandle): EffectiveIsolation {
    const applied = this.#applied.get(descriptor);
    if (!applied) throw new Error("No applied confinement exists for this worker");
    this.#verifiedRunStore.delete(descriptor);
    let inspected = 0, checked = 0;
    this.#withLock(() => {
      // The run store: the token is the issued principal, the registry root carries the
      // worker's explicit subtree deny and grants it nothing, and the owner directory (with
      // everything under it) grants it read access and nothing more.
      if (!same(this.#api.tokenUserSid(token), applied.sid) || !same(applied.expectedRunStoreRights.principal, applied.sid)) {
        throw new Error("The run-store rights are not issued to the worker token's principal");
      }
      if (!this.#hasExplicit(applied.registry, applied.sid, false, FILE_ACCESS.ALL)) throw new Error("The run registry does not carry the worker's subtree deny");
      if (grantsAccess(this.#api.effectiveAccess(applied.registry, token))) throw new Error("The worker token can access the run registry root");
      const ownerRead = (entry: string) => {
        inspected++; checked++;
        const access = this.#api.effectiveAccess(entry, token);
        if ((access & OWNER_READ) !== OWNER_READ && entry === applied.ownerDirectory) throw new Error("The worker token cannot read its own run directory");
        if ((access & ~OWNER_READ) !== 0) throw new Error("The worker token holds more than read access in its own run directory");
        let children;
        try { children = readdirSync(entry, { withFileTypes: true }); } catch { return; }
        for (const child of children) ownerRead(path.join(entry, child.name));
      };
      ownerRead(applied.ownerDirectory);
      const own = this.#api.effectiveAccess(applied.checkout, token);
      if ((own & applied.checkoutMask) !== applied.checkoutMask) throw new Error("The worker token lacks its issued access to its own checkout");
      if (applied.checkoutMask === FILE_ACCESS.READ_EXECUTE && (own & FILE_ACCESS.WRITE_BITS) !== 0) {
        throw new Error("A read-only worker token holds effective write access to its checkout");
      }
      if ((this.#api.effectiveAccess(applied.profile, token) & FILE_ACCESS.MODIFY) !== FILE_ACCESS.MODIFY) {
        throw new Error("The worker token lacks its issued access to its profile home");
      }
      const excluded = [applied.checkout, applied.profile, applied.ownerDirectory];
      const visit = (entry: string, root: boolean) => {
        if (excluded.some((skip) => insideOrSame(skip, entry))) return;
        inspected++;
        const security = this.#api.fileSecurity(entry);
        if (root || this.#needsAccessCheck(security.protected, security.aces, applied.sid)) {
          checked++;
          if (grantsAccess(this.#api.effectiveAccess(entry, token))) {
            throw new Error("A shared entry grants the worker effective access (a protected, explicitly granted or unreached descendant)");
          }
        }
        let children;
        try { children = readdirSync(entry, { withFileTypes: true }); } catch { return; }
        for (const child of children) {
          // A reparse point (junction or link) is checked itself but never followed.
          const next = path.join(entry, child.name);
          if (child.isSymbolicLink()) { inspected++; checked++; if (grantsAccess(this.#api.effectiveAccess(next, token))) throw new Error("A shared link grants the worker effective access"); continue; }
          visit(next, false);
        }
      };
      for (const target of applied.denied) visit(target, true);
    });
    this.#verifiedRunStore.set(descriptor, applied.expectedRunStoreRights);
    return { inspected, checked };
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

  /** Revoke every grant this applier issued for the worker (idempotent; the record is kept until revocation is verified). */
  release(descriptor: EffectiveLaunchDescriptor): void {
    const applied = this.#applied.get(descriptor);
    if (!applied) return;
    this.#verifiedRunStore.delete(descriptor);
    this.#revoke(applied);
    this.#applied.delete(descriptor);
  }

  /**
   * The active envelope. Its `runStoreRights` are present only once the worker token's
   * effective rights were verified (`verifyEffective`) AND the placed entries still hold:
   * the registry's explicit subtree deny, exactly the read-only allow on the owner
   * directory, and no explicit allow for the worker on the registry root or any peer run.
   */
  appliedTo(descriptor: EffectiveLaunchDescriptor): AppliedEnvelope | undefined {
    const applied = this.#applied.get(descriptor);
    if (!applied) return undefined;
    const rights = this.#verifiedRunStore.get(descriptor);
    if (!rights || !this.#runStoreEntriesHold(applied)) return applied;
    return Object.freeze({ ...applied, runStoreRights: rights });
  }

  /** The issued run-store layout of a descriptor, checked against the rights it must carry. */
  #runStore(descriptor: EffectiveLaunchDescriptor, checkout: string, profile: string) {
    const workRoot = path.resolve(resolveWorkRoot().workRoot);
    const issued = descriptor.registryDirectory;
    if (typeof issued !== "string" || !path.isAbsolute(issued) || typeof descriptor.runDirectory !== "string") {
      throw new Error("The issued descriptor carries no run registry and owner directory");
    }
    const registry = path.resolve(issued);
    const ownerDirectory = path.resolve(workRoot, descriptor.runDirectory);
    const volume = (target: string) => path.parse(target).root.toLowerCase();
    if (volume(registry) !== volume(workRoot) || volume(registry) !== volume(this.#workRoot)) {
      throw new Error("The run registry is not on the work root's volume");
    }
    if (path.relative(path.dirname(ownerDirectory), registry) !== "") throw new Error("The owner run directory is not a direct child of the run registry");
    if ([checkout, profile].some((root) => insideOrSame(root, registry) || insideOrSame(registry, root))) {
      throw new Error("The run registry overlaps the worker checkout or profile home");
    }
    const relative = (target: string) => path.relative(workRoot, target).split(path.sep).join("/");
    const directory = relative(ownerDirectory);
    const principal = descriptor.principal;
    const expected: RunStoreRights = { registryRoot: relative(registry), principal, registryDeny: "subtree", rootAccess: "none", peerAccess: "none",
      ownerRead: { directory, access: "read-only", grantDigest: ownerRunStoreGrantDigest(principal, directory) } };
    if (directory !== descriptor.runDirectory || !isDeepStrictEqual(expected, descriptor.runStoreRights)) {
      throw new Error("The descriptor's run-store rights are not the rights its registry and owner directory require");
    }
    return { registry, ownerDirectory, expected: Object.freeze(expected) };
  }

  /** The placed run-store entries, re-read: the subtree deny, the exact read-only owner allow, no other explicit allow for the worker. */
  #runStoreEntriesHold(applied: AppliedConfinement): boolean {
    try {
      if (!this.#hasExplicit(applied.registry, applied.sid, false, FILE_ACCESS.ALL)) return false;
      const own = this.#explicitFor(applied.ownerDirectory, applied.sid).filter((ace) => ace.allow);
      if (own.length !== 1 || own[0]!.mask !== OWNER_READ) return false;
      if (this.#explicitFor(applied.registry, applied.sid).some((ace) => ace.allow)) return false;
      for (const child of readdirSync(applied.registry, { withFileTypes: true })) {
        const entry = path.join(applied.registry, child.name);
        if (path.relative(entry, applied.ownerDirectory) === "") continue;
        if (this.#explicitFor(entry, applied.sid).some((ace) => ace.allow)) return false;
      }
      return true;
    } catch { return false; }
  }

  /**
   * An entry inherits the verified deny unchanged only when it is not protected, carries
   * no explicit allow and holds the worker's deny; anything else gets an OS access check.
   */
  #needsAccessCheck(isProtected: boolean, aces: readonly FileAce[], sid: string): boolean {
    if (isProtected) return true;
    if (aces.some((ace) => ace.aceType !== undefined || (ace.allow && !ace.inherited))) return true;
    return !aces.some((ace) => !ace.allow && same(ace.sid, sid) && (ace.mask & FILE_ACCESS.ALL) === FILE_ACCESS.ALL);
  }

  #revoke(applied: AppliedConfinement): void {
    const failures: unknown[] = [];
    this.#withLock(() => {
      for (const target of [applied.checkout, applied.profile, applied.ownerDirectory]) {
        try { if (existsSync(target)) this.#api.removeFileAces(target, applied.sid, true); } catch (error) { failures.push(error); }
      }
    });
    for (const target of [applied.checkout, applied.profile, applied.ownerDirectory]) {
      try {
        if (existsSync(target) && this.#explicitFor(target, applied.sid).some((ace) => ace.allow)) failures.push(new Error("A grant survived revocation"));
      } catch (error) { failures.push(error); }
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

  /**
   * Serialize DACL read-modify-write across supervisors sharing the work root. A synchronous
   * caller NEVER waits: inside an awaited hold (`#whileLocked`) the body runs at once,
   * otherwise one attempt is made and a lock held elsewhere throws (the record stays and the
   * caller retries). Every wait for the lock is asynchronous (`#whileLocked`).
   */
  #withLock(body: () => void): void {
    if (this.#held) { body(); return; }
    const unlock = this.#tryLock();
    if (!unlock) throw new Error("The worker access-list lock is held by another supervisor");
    this.#held = true;
    try { body(); } finally { this.#held = false; unlock(); }
  }

  /** One attempt at the cross-supervisor lock file (a lock left for over five minutes is stale). */
  #tryLock(): (() => void) | undefined {
    const lock = path.join(this.#workRoot, "worker-leases", "dacl.lock");
    mkdirSync(path.dirname(lock), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(lock, "wx");
        return () => { closeSync(fd); try { unlinkSync(lock); } catch { /* already gone */ } };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        try { if (Date.now() - statSync(lock).mtimeMs > 5 * 60_000) unlinkSync(lock); else return undefined; } catch { return undefined; }
      }
    }
    return undefined;
  }

  /** Run a synchronous step while holding the lock, WAITING for it without blocking the event loop. */
  async #whileLocked<T>(body: () => T): Promise<T> {
    const deadline = Date.now() + this.#lockTimeoutMs;
    let unlock = this.#tryLock();
    while (!unlock) {
      if (Date.now() > deadline) throw new Error("Timed out waiting for the worker DACL lock");
      await Bun.sleep(20);
      unlock = this.#tryLock();
    }
    this.#held = true;
    try { return body(); } finally { this.#held = false; unlock(); }
  }

  /** `apply`, waiting for the lock asynchronously. */
  applyAsync(descriptor: EffectiveLaunchDescriptor): Promise<AppliedConfinement> { return this.#whileLocked(() => this.apply(descriptor)); }
  /** `verifyEffective`, waiting for the lock asynchronously. */
  verifyEffectiveAsync(descriptor: EffectiveLaunchDescriptor, token: WinHandle): Promise<EffectiveIsolation> {
    return this.#whileLocked(() => this.verifyEffective(descriptor, token));
  }
  /** `release` (the access-list cleanup), waiting for the lock asynchronously. */
  releaseAsync(descriptor: EffectiveLaunchDescriptor): Promise<void> { return this.#whileLocked(() => this.release(descriptor)); }
  /** `fenceWrites`, waiting for the lock asynchronously. */
  fenceWritesAsync(descriptor: EffectiveLaunchDescriptor): Promise<string> { return this.#whileLocked(() => this.fenceWrites(descriptor)); }
}
