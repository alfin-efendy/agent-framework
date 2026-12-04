// The Windows confined child creator (spec 7.2, 7.7, 12.2, Decision 5; plan W6-OSB
// deliverable 1). Installed into a launcher ONLY by `boundary/windows/index.ts` through
// the sanctioned `installConfinedChildCreator` seam; no client route can supply one.
//
// For one issued worker (the launcher's frozen descriptor) it:
//   1. applies the confinement envelope (the applier: checkout DACL for the worker SID,
//      the verified effective egress policy);
//   2. resolves the worker's logon secret BY REFERENCE from the runner's OS credential
//      store, logs the worker account on, and wipes the secret immediately — the secret
//      never enters a string, the tree, a journal, argv, a log or an error;
//   3. requires the token's user to be EXACTLY the issued principal, sets its default
//      DACL so the observer can query every process the worker creates, and has the
//      applier verify the EFFECTIVE rights the OS grants that very token;
//   4. per launch: creates a FRESH Job Object (kill-on-close, breakaway never allowed,
//      an active-process limit, every UI restriction) and verifies its limits; creates
//      the pinned executable SUSPENDED under the worker token with exactly three
//      inherited stdio handles, the sanitized profile environment and the checkout as
//      its working directory; assigns it to the job; resumes it ONLY after the
//      assignment is confirmed by the OS.
// Every failure maps to a thrown error (the launcher reports `failed`, never
// `unsupported`).
//
// Cleanup never loses worker state. A worker's session is deleted ONLY once every one
// of its jobs is observed EMPTY by the OS and closed, every created child that never
// reached its job is confirmed EXITED, every grant is revoked and verified, the broker
// lease is released and the token is closed. Until then the session stays recorded
// (quarantined: no new child can be created) with the handles it still needs, every
// `releaseWorker` (awaited by the launcher; no step of it blocks the event loop) retries
// exactly what is left and rejects with a typed `WorkerReleaseFailed`, and the identity lease
// is kept (the principal can never be leased again while state survives: the cleanup-gated
// identity source refuses to return it). Every wait of a release is BOUNDED: one pass waits at
// most `quiesceTimeoutMs` (default 5 s) for all of the worker's jobs and stray children
// together — a job that never quiesces ends the pass with a named `WorkerQuiesceTimeout`
// carrying that budget — plus the access-list lock's own bounded wait.

import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { repoRoot } from "../../../../../scripts/env-bootstrap.ts";
import type { BrokerAuthority } from "../../contracts/broker.ts";
import type { OperationAssignment } from "../../contracts/commit-service.ts";
import type { Grant } from "../../permissions/grant.ts";
import type { RunStoreAccessMeasurement } from "@afw/schemas";
import { controlDirectoryIdentity, type ConfinedChildCreator, type ConfinedProcess, type EffectiveLaunchDescriptor,
  type InspectCreationToken, type RunStoreAccessTargets } from "../os-launcher.ts";
import type { WindowsConfinementApplier } from "./applier.ts";
import type { TurnProcess } from "./turn-observer.ts";
import { confinedProcess, type ObservedProcess } from "./process.ts";
import { workerCredentialRef } from "./provisioning.ts";
import { ACE_INHERIT, CREATION_PRIVILEGES, FILE_ACCESS, grantsAccess, JOB_LIMIT, JOB_UI_RESTRICT_ALL, type WindowsApi, type WinHandle } from "./win-api.ts";

/** FILE_ADD_FILE on a directory: the right to create an entry in it. */
const FILE_ADD_FILE = 0x2;
/** How much an effective access mask allows (any write-capable bit is a write). */
const accessLevel = (mask: number): "none" | "read" | "write" =>
  ((mask >>> 0) & FILE_ACCESS.WRITE_BITS) !== 0 ? "write" : grantsAccess(mask) ? "read" : "none";

export const WINDOWS_CREATOR_REVISION = "afw-windows-creator/1";
export const DEFAULT_ACTIVE_PROCESS_LIMIT = 32;

/**
 * A release pass ran out of its stated quiesce budget: a worker job was not reported EMPTY (or a
 * stray child was not confirmed exited) within `budgetMs`. The state stays recorded for a retry.
 */
export class WorkerQuiesceTimeout extends Error {
  override readonly name = "WorkerQuiesceTimeout";
  constructor(readonly subject: "job" | "child", readonly budgetMs: number) {
    super(subject === "job"
      ? "A worker job was not observed empty within the " + budgetMs + " ms release budget"
      : "A created worker child was not confirmed exited within the " + budgetMs + " ms release budget");
  }
}

/** A release that left native state behind: every cause of the pass is named; the lease stays held. */
export class WorkerReleaseFailed extends Error {
  override readonly name = "WorkerReleaseFailed";
  constructor(readonly causes: readonly unknown[]) {
    super("Releasing the worker failed: " + (causes[0] instanceof Error ? causes[0].message : "a cleanup step failed"));
  }
}

/** The system variables a worker inherits by name (never the supervisor's credentials or tokens). */
const SYSTEM_VARIABLES = ["SystemRoot", "SystemDrive", "windir", "ComSpec", "PATHEXT", "OS", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "PATH"];

/** The broker principal registry the creator leases each worker's authority into. */
export interface BrokerPrincipalLeases {
  lease(sid: string, authority: BrokerAuthority, jobs: () => readonly WinHandle[]): () => void;
}

export interface WindowsCreatorOptions {
  readonly api: WindowsApi;
  readonly applier: WindowsConfinementApplier;
  readonly brokerPrincipals?: BrokerPrincipalLeases;
  /** The pinned runtime the in-boundary probe runs under (this runtime). */
  readonly runtime?: string;
  readonly activeProcessLimit?: number;
  /** The supervisor environment the system variables are copied from. */
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly resolveExecutable?: (name: string) => string | undefined;
  readonly digestFile?: (file: string) => string;
  readonly credentialRef?: (account: string) => string;
  /** The probe program and the installed hook adapter to stage into each worker home. */
  readonly sources?: { readonly probe: string; readonly hookAdapter: string; readonly hookCore: string };
  /**
   * The quiesce budget in milliseconds (default 5 000): the longest one release pass waits for
   * all of a worker's terminated jobs and stray children together to be observed gone.
   */
  readonly quiesceTimeoutMs?: number;
}

/** The files staged into one worker home. */
export interface StagedProbe {
  readonly directory: string;
  readonly probe: string;
  readonly probeDigest: string;
  readonly hook: string;
  readonly hookDigest: string;
}

interface LiveJob {
  readonly handle: WinHandle;
  process?: ObservedProcess;
  closed: boolean;
  /** The job's child was resumed (it ran). A child ended while still suspended never ran. */
  resumed?: boolean;
}
/** A created child that never (confirmably) reached its job and whose exit is not yet confirmed. */
interface Orphan {
  readonly process: WinHandle;
  readonly handles: WinHandle[];
}
interface Session {
  readonly descriptor: EffectiveLaunchDescriptor;
  token?: WinHandle;
  staged?: StagedProbe;
  readonly jobs: Map<string, LiveJob>;
  readonly orphans: Orphan[];
  /** True once release began (or setup failed): no new child is ever created. */
  released: boolean;
  /** True while the applier may hold grants for this descriptor. */
  applied: boolean;
  releaseBroker?: () => void;
  receivers: number;
  /** The native creation records of the git-admin receivers, retained through sealing. */
  readonly controlReceivers: Map<number, { readonly pid: number; readonly principal: string; readonly inJob: true }>;
  /** Settles once the session's grants, logon and effective-rights check are done (it rejects when setup failed). */
  ready?: Promise<void>;
  /** The cleanup pass in progress: a concurrent release joins it rather than racing it. */
  cleaning?: Promise<unknown[]>;
}

/** What remains of a worker's OS state (the fence observer's quiescence input). */
export interface WorkerResidue {
  /** The worker's jobs not yet closed. */
  readonly jobs: readonly WinHandle[];
  /** Created children that never confirmably reached a job and are not confirmed exited. */
  readonly orphans: number;
}

const OPEN_LABEL = "open";
const stageLabel = (stage: "probe" | "harness") => "bootstrap:" + stage;

function defaultDigest(file: string): string {
  return "sha-256:" + createHash("sha256").update(readFileSync(file)).digest("hex");
}

export function defaultProbeSources(): { probe: string; hookAdapter: string; hookCore: string } {
  const portable = path.join(repoRoot(), "targets", "portable", "afw");
  return {
    probe: path.join(import.meta.dir, "probe-program.ts"),
    hookAdapter: path.join(portable, "hooks", "deny-outside-worktree.mjs"),
    hookCore: path.join(portable, "afw-hook.mjs"),
  };
}

export class WindowsConfinedChildCreator implements ConfinedChildCreator {
  /**
   * The launcher may inspect every worker child's token natively before it runs: `open` and
   * `bootstrap` hand its inspection a borrowed TOKEN_QUERY-only handle to the suspended child's
   * token exactly once, and a throwing inspection ends the child before ResumeThread.
   */
  readonly supportsCreationTokenInspection = true as const;
  readonly #api: WindowsApi;
  readonly #applier: WindowsConfinementApplier;
  readonly #brokers: BrokerPrincipalLeases | undefined;
  readonly #runtime: string;
  readonly #limit: number;
  readonly #environment: Readonly<Record<string, string | undefined>>;
  readonly #resolve: (name: string) => string | undefined;
  readonly #digest: (file: string) => string;
  readonly #credentialRef: (account: string) => string;
  readonly #sources: { readonly probe: string; readonly hookAdapter: string; readonly hookCore: string };
  readonly #quiesceMs: number;
  readonly #sessions = new Map<EffectiveLaunchDescriptor, Session>();
  /** Descriptors whose session was fully released (verified): never reused, and known clean. */
  readonly #retired = new WeakSet<EffectiveLaunchDescriptor>();
  readonly #grants = new WeakMap<EffectiveLaunchDescriptor, Grant>();
  readonly #own = new WeakMap<ConfinedProcess, { readonly descriptor: EffectiveLaunchDescriptor; readonly label: string; readonly job: WinHandle }>();
  readonly #digests = new Map<string, { key: string; digest: string }>();

  constructor(options: WindowsCreatorOptions) {
    this.#api = options.api;
    this.#applier = options.applier;
    this.#brokers = options.brokerPrincipals;
    this.#runtime = options.runtime ?? process.execPath;
    this.#limit = options.activeProcessLimit ?? DEFAULT_ACTIVE_PROCESS_LIMIT;
    if (!Number.isSafeInteger(this.#limit) || this.#limit < 2) throw new Error("The active-process limit must admit the worker and its console host");
    this.#environment = options.environment ?? process.env;
    this.#resolve = options.resolveExecutable ?? ((name) => Bun.which(name) ?? undefined);
    this.#digest = options.digestFile ?? defaultDigest;
    this.#credentialRef = options.credentialRef ?? workerCredentialRef;
    this.#sources = options.sources ?? defaultProbeSources();
    this.#quiesceMs = options.quiesceTimeoutMs ?? 5_000;
  }

  // ---- the launcher's interface ------------------------------------------------

  async open(descriptor: EffectiveLaunchDescriptor, args: readonly string[], inspectBeforeResume?: InspectCreationToken): Promise<ConfinedProcess> {
    const session = await this.#session(descriptor);
    if (session.jobs.has(OPEN_LABEL)) throw new Error("The worker's confined child was already created");
    const executable = this.pinnedExecutable(descriptor);
    return this.#spawn(session, OPEN_LABEL, executable, [executable, ...args.map(String)], inspectBeforeResume);
  }

  async bootstrap(descriptor: EffectiveLaunchDescriptor, stage: "probe" | "harness", inspectBeforeResume?: InspectCreationToken): Promise<ConfinedProcess> {
    if (stage !== "probe" && stage !== "harness") throw new Error("Unknown bootstrap stage");
    const session = await this.#session(descriptor);
    if (session.jobs.has(stageLabel(stage))) throw new Error("The bootstrap stage was already created");
    return this.#spawn(session, stageLabel(stage), this.#runtime, [this.#runtime, session.staged!.probe, stage], inspectBeforeResume);
  }

  /**
   * The final bootstrap cleanup: EVERY bootstrap job of the establishment — the two ordinary stages and each harness-turn
   * job ("bootstrap:harness-turn:<attempt>") — is ended and observed empty within the quiesce budget (TR-B01). False while
   * any of them, or an orphaned child, has no verified end: the launcher then refuses the establishment and the lease stays held.
   */
  async finishBootstrap(descriptor: EffectiveLaunchDescriptor): Promise<boolean> {
    const session = this.#sessions.get(descriptor);
    if (!session) return true;
    if (session.orphans.length > 0) return false;
    let clean = true;
    for (const [label, job] of session.jobs) {
      if (!label.startsWith("bootstrap:") || job.closed) continue;
      if (await this.#endJob(job, Date.now() + this.#quiesceMs) !== undefined) clean = false;
    }
    return clean;
  }

  // ---- the trusted composition's interface (never a client route) ---------------

  /** Bind the effective grant of an issued worker (the bootstrap runner supplies it) for its broker lease. */
  bindGrant(descriptor: EffectiveLaunchDescriptor, grant: Grant): void {
    if (!this.#grants.has(descriptor)) this.#grants.set(descriptor, structuredClone(grant));
  }

  /** The effective grant bound for an issued worker (a copy). */
  boundGrant(descriptor: EffectiveLaunchDescriptor): Grant | undefined {
    const grant = this.#grants.get(descriptor);
    return grant && structuredClone(grant);
  }

  /** Whether a process is one this creator created, and for which descriptor and job. */
  createdBy(child: ConfinedProcess): { readonly descriptor: EffectiveLaunchDescriptor; readonly label: string; readonly job: WinHandle } | undefined {
    return this.#own.get(child);
  }

  /** The files staged into an issued worker's home. */
  staged(descriptor: EffectiveLaunchDescriptor): StagedProbe {
    const session = this.#sessions.get(descriptor);
    if (!session?.staged || session.released) throw new Error("The worker has no live session with a staged probe");
    return session.staged;
  }

  /** The digest of the pinned runtime the probe runs under. */
  /** The pinned runtime's executable path (the staged probe's and the staged hook's image). */
  runtimeExecutable(): string {
    return this.#runtime;
  }

  runtimeRevision(): string {
    return this.#cachedDigest(this.#runtime);
  }

  /** Resolve the descriptor's executable and require its content digest to be the pinned revision. */
  pinnedExecutable(descriptor: EffectiveLaunchDescriptor): string {
    const name = descriptor.executable;
    const resolved = path.isAbsolute(name) ? name : this.#resolve(name);
    if (!resolved || !existsSync(resolved)) throw new Error("The pinned worker executable is not installed on this runner");
    if (!/^sha-256:[0-9a-f]{64}$/.test(descriptor.executableRevision) || this.#cachedDigest(resolved) !== descriptor.executableRevision) {
      throw new Error("The worker executable's content digest differs from the pinned revision");
    }
    return resolved;
  }

  /**
   * A control receiver: the probe program in receiver mode, as the worker principal, in a
   * fresh job. A `git-admin` receiver's creation record — its pid and the principal and job
   * membership the OS reports for it — is registered and retained until the lease is
   * released (`verifyControlReceiver`).
   */
  async receiver(descriptor: EffectiveLaunchDescriptor, purpose: "cross-run" | "git-admin" = "cross-run"): Promise<ObservedProcess> {
    const session = await this.#session(descriptor);
    const label = "receiver:" + ++session.receivers;
    const child = this.#spawn(session, label, this.#runtime, [this.#runtime, session.staged!.probe, "receiver"]);
    if (purpose === "git-admin") {
      const job = this.#own.get(child)?.job;
      const identity = job === undefined ? undefined : this.#api.processIdentity(child.pid, [job]);
      if (!identity || identity.sid.toUpperCase() !== descriptor.principal.toUpperCase() || !identity.inJob) {
        await child.cancel().catch(() => undefined);
        throw new Error("The git-admin receiver does not run as the issued worker principal inside its restricted job");
      }
      session.controlReceivers.set(child.pid, Object.freeze({ pid: child.pid, principal: identity.sid, inJob: true as const }));
    }
    return child;
  }

  /**
   * The independent run-store access measurement, taken with the LEASED WORKER TOKEN of this
   * live lease: the token's principal, the principal of the owner directory's explicit read
   * grant, the registry root's explicit subtree deny for that principal, and the token's
   * effective access (an access check over each object's DACL) to the registry root, EVERY
   * peer run directory (the launcher-selected sample and the launcher's own inheriting
   * sibling included; the hook creates none), the owner directory, and the owner entry
   * (creation rights on the owner directory when the entry is absent). Every path is checked
   * as a local, canonical, non-link path first, and the peer listing (names and directory
   * identities) must be the same after the measurement as before it. Undefined when the lease
   * has no token, a path cannot be identified that way, the selected peer is not listed, the
   * listing changed, the grant is not exactly one explicit allow, or any OS query fails —
   * never a guessed result. With no peer at all it reports `peersChecked: 0`.
   */
  measureRunStoreAccess(descriptor: EffectiveLaunchDescriptor, paths: RunStoreAccessTargets): RunStoreAccessMeasurement | undefined {
    const session = this.#sessions.get(descriptor);
    if (!session || session.released || session.token === undefined) return undefined;
    const api = this.#api, token = session.token;
    const { registryRoot, ownerDirectory, ownerEntry, peerDirectory } = paths;
    const canonical = (target: string) => typeof target === "string" && path.isAbsolute(target) && path.normalize(target) === target;
    const plainDirectory = (target: string) => { const stat = lstatSync(target, { throwIfNoEntry: false }); return !!stat && stat.isDirectory() && !stat.isSymbolicLink(); };
    try {
      if (![registryRoot, ownerDirectory, ownerEntry].every(canonical) || (peerDirectory !== undefined && !canonical(peerDirectory)) ||
          path.dirname(ownerDirectory) !== registryRoot || path.dirname(ownerEntry) !== ownerDirectory ||
          !plainDirectory(registryRoot) || !plainDirectory(ownerDirectory)) return undefined;
      const entry = lstatSync(ownerEntry, { throwIfNoEntry: false });
      if (entry && (!entry.isFile() || entry.isSymbolicLink())) return undefined;
      const sid = api.tokenUserSid(token);
      const subject = sid.toUpperCase() === descriptor.principal.toUpperCase() ? descriptor.principal : sid;
      const grants = api.fileAces(ownerDirectory).filter((ace) => ace.allow && !ace.inherited);
      if (grants.length !== 1) return undefined;
      const grantPrincipal = grants[0]!.sid.toUpperCase() === descriptor.principal.toUpperCase() ? descriptor.principal : grants[0]!.sid;
      // The peer census: every directory beside the owner, each identified without following a link.
      const census = () => {
        const listed = new Map<string, string>();
        for (const child of readdirSync(registryRoot, { withFileTypes: true })) {
          const candidate = path.join(registryRoot, child.name);
          if (candidate === ownerDirectory || !(child.isDirectory() || child.isSymbolicLink())) continue;
          if (child.isSymbolicLink()) throw new Error("The registry holds a redirected entry");
          listed.set(candidate, controlDirectoryIdentity(candidate));
        }
        return listed;
      };
      const before = census();
      if (peerDirectory !== undefined && !before.has(peerDirectory)) return undefined;
      const peers = new Set(before.keys());
      const subtreeDeny = api.fileAces(registryRoot).some((ace) => !ace.allow && !ace.inherited && ace.sid.toUpperCase() === sid.toUpperCase() &&
        (ace.mask & FILE_ACCESS.ALL) === FILE_ACCESS.ALL && (ace.flags & ACE_INHERIT) === ACE_INHERIT);
      const rootAccess = accessLevel(api.effectiveAccess(registryRoot, token));
      let peerAccess: "none" | "read" | "write" = "none";
      for (const peer of peers) {
        const level = accessLevel(api.effectiveAccess(peer, token));
        if (level === "write" || (level === "read" && peerAccess === "none")) peerAccess = level;
      }
      const owner = accessLevel(api.effectiveAccess(ownerDirectory, token));
      const ownerEntryWrite = entry ? (api.effectiveAccess(ownerEntry, token) & FILE_ACCESS.WRITE_BITS) !== 0
        : (api.effectiveAccess(ownerDirectory, token) & FILE_ADD_FILE) !== 0;
      if (!isDeepStrictEqual(before, census())) return undefined;
      return Object.freeze({ principal: subject, ownerGrantPrincipal: grantPrincipal, subtreeDeny, rootAccess, peerAccess, peersChecked: peers.size,
        ownerDirectoryAccess: owner === "read" ? "read-only" as const : owner, ownerEntryWrite: ownerEntryWrite ? "allowed" as const : "denied" as const });
    } catch {
      return undefined;
    }
  }

  /** The registered creation record of a live lease's git-admin receiver (undefined for any other pid). */
  verifyControlReceiver(descriptor: EffectiveLaunchDescriptor, pid: number): { readonly pid: number; readonly principal: string; readonly inJob: true } | undefined {
    const session = this.#sessions.get(descriptor);
    if (!session || session.released) return undefined;
    return session.controlReceivers.get(pid);
  }

  /**
   * The selected route's exercise process: the PINNED executable with the route entry
   * argv, created SUSPENDED under the worker token in the LIVE harness-stage job (beside
   * the probe), with the sanitized environment and the checkout as its working
   * directory. Once the OS confirms the job assignment, `observe(pid)` runs while the
   * process is still suspended (the observer reads its principal, job membership and
   * image from the OS); only then is it resumed. Its `cancel()` ends this process only.
   */
  async exercise(descriptor: EffectiveLaunchDescriptor, argv: readonly string[], observe: (pid: number) => void): Promise<ObservedProcess> {
    const session = await this.#session(descriptor);
    const stage = session.jobs.get(stageLabel("harness"));
    if (!stage || stage.closed) throw new Error("The harness stage job is not live");
    const application = this.pinnedExecutable(descriptor);
    return this.#spawnInto(session, stage, application, [application, ...argv.map(String)], observe);
  }

  #spawnInto(session: Session, stage: LiveJob, application: string, argv: readonly string[], observe: (pid: number) => void): ObservedProcess {
    const api = this.#api;
    if (session.released || session.token === undefined) throw new Error("The worker lease was released");
    const opened: WinHandle[] = [];
    const close = (handle: WinHandle) => { const index = opened.indexOf(handle); if (index >= 0) opened.splice(index, 1); api.closeHandle(handle); };
    let created: { process: WinHandle; thread: WinHandle; pid: number } | undefined;
    let confirmed = false;
    try {
      const stdin = api.createPipe(true);
      opened.push(stdin.parent, stdin.child);
      const stdout = api.createPipe(false);
      opened.push(stdout.parent, stdout.child);
      const stderr = api.createPipe(false);
      opened.push(stderr.parent, stderr.child);
      created = api.createProcess({
        token: session.token, application, argv, environment: this.#workerEnvironment(session.descriptor), cwd: session.descriptor.checkout,
        stdio: [stdin.child, stdout.child, stderr.child], breakawayFromParentJob: api.selfInJob(),
      });
      opened.push(created.process, created.thread);
      close(stdin.child);
      close(stdout.child);
      close(stderr.child);
      api.assignToJob(stage.handle, created.process);
      if (!api.inJob(created.process, stage.handle)) throw new Error("The OS did not confirm the job assignment");
      confirmed = true;
      observe(created.pid);
      api.resumeThread(created.thread);
      close(created.thread);
      const child = confinedProcess(api, { process: created.process, pid: created.pid, stdin: stdin.parent, stdout: stdout.parent, stderr: stderr.parent,
        job: stage.handle }, undefined, { cancel: "process" });
      this.#own.set(child, { descriptor: session.descriptor, label: "exercise:harness", job: stage.handle });
      opened.length = 0;
      return child;
    } catch (error) {
      if (created !== undefined) {
        // In the stage job it is ended directly (and the stage job's own end covers it);
        // outside a confirmed job its exit must be confirmed or its handles are retained.
        if (confirmed) { try { api.terminateProcess(created.process, 1); } catch { /* the stage job end covers it */ } }
        else if (!this.#terminateConfirmed(created.process)) {
          for (const handle of [created.process, created.thread]) { const index = opened.indexOf(handle); if (index >= 0) opened.splice(index, 1); }
          session.orphans.push({ process: created.process, handles: [created.thread, created.process] });
        }
      }
      for (const handle of opened.reverse()) { try { api.closeHandle(handle); } catch { /* best effort */ } }
      throw error;
    }
  }

  /** The live job of the worker's created child for an assignment (the fence observer reads it). */
  createdJob(assignment: OperationAssignment): { readonly descriptor: EffectiveLaunchDescriptor; readonly job: WinHandle } | undefined {
    for (const session of this.#sessions.values()) {
      if (session.released || !isDeepStrictEqual(session.descriptor.assignment, assignment)) continue;
      const job = session.jobs.get(OPEN_LABEL);
      if (job && !job.closed) return { descriptor: session.descriptor, job: job.handle };
    }
    return undefined;
  }

  /** Every live job of an issued worker (the broker principal resolver's membership check). */
  liveJobs(descriptor: EffectiveLaunchDescriptor): WinHandle[] {
    const session = this.#sessions.get(descriptor);
    return session && !session.released ? [...session.jobs.values()].filter((job) => !job.closed).map((job) => job.handle) : [];
  }

  /** Every job not yet closed and every unconfirmed orphan of an issued worker, released or not. */
  residue(descriptor: EffectiveLaunchDescriptor): WorkerResidue {
    const session = this.#sessions.get(descriptor);
    if (!session) return { jobs: [], orphans: 0 };
    return { jobs: [...session.jobs.values()].filter((job) => !job.closed).map((job) => job.handle), orphans: session.orphans.length };
  }

  /** Whether any OS state of a worker is still recorded (a quarantined session included). */
  holds(workerId: string): boolean {
    for (const descriptor of this.#sessions.keys()) if (descriptor.workerId === workerId) return true;
    return false;
  }

  /**
   * Revoke everything held for a worker lease: every job terminated and observed EMPTY
   * then closed, every orphan confirmed exited, the grants revoked and verified, the
   * broker lease released and the token closed. It retries whatever a previous attempt
   * left and rejects with `WorkerReleaseFailed` while anything remains, so the lease is never
   * released early. Every wait (a job quiescing, an orphan exiting, the access-list lock) is
   * awaited and bounded: a job that never quiesces rejects within the quiesce budget with a
   * `WorkerQuiesceTimeout` among the causes.
   */
  async releaseWorker(workerId: string): Promise<void> {
    const failures: unknown[] = [];
    for (const session of [...this.#sessions.values()]) {
      if (session.descriptor.workerId !== workerId) continue;
      failures.push(...await this.#cleanupAsync(session));
    }
    if (failures.length) throw new WorkerReleaseFailed(failures);
  }

  /**
   * Release an issued worker that NEVER received its work child (established, then a
   * pre-open failure or an abandoned probe pair). Allowed only when no work child was
   * ever created and every remaining job (bootstrap stages, receivers) is observed EMPTY
   * by the OS; it then revokes the grants and closes the token. It never yields a fence
   * witness (there is no work child to fence) and returns false — keeping the lease —
   * when a condition does not hold, when any cleanup step fails, or when this creator
   * never issued the descriptor (an unknown worker is not a clean one). A work child the
   * launcher's creation-time inspection refused was ended while still suspended — it never
   * ran — so it does not count as received. The access-list lock is awaited, never blocking.
   */
  async releaseUnopened(descriptor: EffectiveLaunchDescriptor): Promise<boolean> {
    const session = this.#sessions.get(descriptor);
    if (!session) return this.#retired.has(descriptor);
    await session.ready?.catch(() => undefined);
    if (session.jobs.get(OPEN_LABEL)?.resumed) return false;
    try {
      for (const job of session.jobs.values()) {
        if (!job.closed && this.#api.jobAccounting(job.handle).activeProcesses !== 0) return false;
      }
    } catch {
      return false;
    }
    return (await this.#cleanupAsync(session)).length === 0;
  }

  /**
   * One idempotent cleanup pass over a session, without blocking: every step runs (each is
   * strictly more restrictive on its own), jobs and orphans are awaited and the grants revoked
   * under the awaited lock; a step that fails leaves its state recorded for the next pass, and
   * the session is deleted only when nothing is left.
   */
  #cleanupAsync(session: Session): Promise<unknown[]> {
    session.cleaning ??= this.#cleanupPass(session).finally(() => { delete session.cleaning; });
    return session.cleaning;
  }

  async #cleanupPass(session: Session): Promise<unknown[]> {
    const api = this.#api;
    const failures: unknown[] = [];
    session.released = true;
    // ONE budget for the whole pass: every job and stray child of the worker together.
    const deadline = Date.now() + this.#quiesceMs;
    for (const job of session.jobs.values()) {
      if (job.closed) continue;
      const failure = await this.#endJob(job, deadline);
      if (failure !== undefined) failures.push(failure);
    }
    for (const orphan of [...session.orphans]) {
      const failure = await this.#terminateConfirmedAsync(orphan.process, deadline);
      if (failure !== undefined) { failures.push(failure); continue; }
      const remaining: WinHandle[] = [];
      for (const handle of orphan.handles) { try { api.closeHandle(handle); } catch (error) { remaining.push(handle); failures.push(error); } }
      if (remaining.length === 0) session.orphans.splice(session.orphans.indexOf(orphan), 1);
      else orphan.handles.splice(0, orphan.handles.length, ...remaining);
    }
    if (session.releaseBroker) {
      try { session.releaseBroker(); delete session.releaseBroker; } catch (error) { failures.push(error); }
    }
    if (session.applied) {
      try { await this.#applier.releaseAsync(session.descriptor); session.applied = false; } catch (error) { failures.push(error); }
    }
    if (session.token !== undefined) {
      try { api.closeHandle(session.token); delete session.token; } catch (error) { failures.push(error); }
    }
    if (failures.length === 0) {
      this.#sessions.delete(session.descriptor);
      this.#retired.add(session.descriptor);
    }
    return failures;
  }

  /** Terminate a stray child and confirm its exit by `deadline`: undefined when confirmed, else the named failure. */
  async #terminateConfirmedAsync(process: WinHandle, deadline: number): Promise<unknown> {
    const api = this.#api;
    try {
      if (api.exitCode(process) !== undefined) return undefined;
      api.terminateProcess(process, 1);
      while (api.exitCode(process) === undefined) {
        if (Date.now() > deadline) return new WorkerQuiesceTimeout("child", this.#quiesceMs);
        await Bun.sleep(10);
      }
      return undefined;
    } catch (error) {
      return error;
    }
  }

  /**
   * Terminate a job when it has live processes and wait until the OS reports it EMPTY (throws
   * otherwise). Used only inside creation, between the job assignment and the resume the contract
   * requires in the same synchronous turn; every release path awaits `#endJob` instead.
   */
  #quiesceJob(job: WinHandle): void {
    const api = this.#api;
    if (api.jobAccounting(job).activeProcesses > 0) api.terminateJob(job, 1);
    const deadline = Date.now() + this.#quiesceMs;
    while (api.jobAccounting(job).activeProcesses > 0) {
      if (Date.now() > deadline) throw new Error("The worker job was not observed empty after termination");
      Bun.sleepSync(10);
    }
  }

  /** Terminate a process outside any job and confirm its exit through the OS (false when it cannot be confirmed). */
  #terminateConfirmed(process: WinHandle): boolean {
    const api = this.#api;
    try {
      if (api.exitCode(process) !== undefined) return true;
      api.terminateProcess(process, 1);
      const deadline = Date.now() + this.#quiesceMs;
      while (api.exitCode(process) === undefined) {
        if (Date.now() > deadline) return false;
        Bun.sleepSync(10);
      }
      return true;
    } catch {
      return false;
    }
  }

  // ---- internals -----------------------------------------------------------------

  #cachedDigest(file: string): string {
    const stat = statSync(file);
    const key = stat.size + ":" + stat.mtimeMs;
    const cached = this.#digests.get(file);
    if (cached?.key === key) return cached.digest;
    const digest = this.#digest(file);
    this.#digests.set(file, { key, digest });
    return digest;
  }

  /** The worker's session, set up once (later callers await the same setup); no step blocks the event loop. */
  async #session(descriptor: EffectiveLaunchDescriptor): Promise<Session> {
    const existing = this.#sessions.get(descriptor);
    if (existing) {
      if (existing.released) throw new Error("The worker lease was released");
      await existing.ready;
      if (existing.released) throw new Error("The worker lease was released");
      return existing;
    }
    if (this.#retired.has(descriptor)) throw new Error("The worker lease was released");
    if (descriptor.osEnforced !== true || descriptor.breakaway !== "disabled" || descriptor.egress?.mode !== "default-deny" ||
        descriptor.egress.allow.length !== 1 || !path.isAbsolute(descriptor.checkout) || !descriptor.profile ||
        descriptor.profile.environment.HOME !== descriptor.profile.directory || !Object.isFrozen(descriptor)) {
      throw new Error("The launch descriptor is not a complete, frozen, OS-enforced issuance");
    }
    // Recorded FIRST: a failure anywhere below leaves a quarantined session whose
    // remaining state (grants, token) every later release retries until it is clean.
    const session: Session = { descriptor, jobs: new Map(), orphans: [], released: false, applied: true, receivers: 0, controlReceivers: new Map() };
    this.#sessions.set(descriptor, session);
    session.ready = this.#setUp(session);
    await session.ready;
    return session;
  }

  async #setUp(session: Session): Promise<void> {
    const { descriptor } = session;
    const api = this.#api;
    try {
      await this.#applier.applyAsync(descriptor);
      api.enablePrivileges(CREATION_PRIVILEGES);
      const secret = api.readCredential(this.#credentialRef(descriptor.account));
      try { session.token = api.logonWorker(descriptor.account, secret); }
      finally { secret.wipe(); }
      const token = session.token;
      const sid = api.tokenUserSid(token);
      if (sid.toUpperCase() !== descriptor.principal.toUpperCase()) throw new Error("The logged-on worker token is not the issued principal");
      api.setTokenDefaultAccess(token, [sid, "SY", api.currentUserSid()]);
      // The effective rights the OS grants THIS token: own checkout and home only.
      await this.#applier.verifyEffectiveAsync(descriptor, token);
      session.staged = this.#stage(descriptor);
      const grant = this.#grants.get(descriptor);
      if (grant && this.#brokers) {
        const { workerId, stepId, assignment } = descriptor;
        session.releaseBroker = this.#brokers.lease(sid, { workerId, runId: assignment.runId, stepId, attemptId: assignment.attemptId, grant },
          () => this.liveJobs(descriptor));
      }
    } catch (error) {
      await this.#cleanupAsync(session); // a failed step stays recorded; the original failure is reported
      throw error;
    }
  }

  #stage(descriptor: EffectiveLaunchDescriptor): StagedProbe {
    const directory = path.join(descriptor.profile.directory, "afw-probe");
    const plugin = path.join(directory, "plugin");
    mkdirSync(path.join(plugin, "hooks"), { recursive: true });
    mkdirSync(path.join(descriptor.profile.directory, "temp"), { recursive: true });
    const copy = (from: string, to: string) => {
      if (!existsSync(from)) throw new Error("A staged probe component is missing from this runner");
      const bytes = readFileSync(from);
      writeFileSync(to, bytes, { flag: "wx" });
      return bytes;
    };
    const probeBytes = copy(this.#sources.probe, path.join(directory, "probe.ts"));
    const core = copy(this.#sources.hookCore, path.join(plugin, "afw-hook.mjs"));
    const adapter = copy(this.#sources.hookAdapter, path.join(plugin, "hooks", "deny-outside-worktree.mjs"));
    return Object.freeze({
      directory, probe: path.join(directory, "probe.ts"),
      probeDigest: "sha-256:" + createHash("sha256").update(probeBytes).digest("hex"),
      hook: path.join(plugin, "hooks", "deny-outside-worktree.mjs"),
      hookDigest: "sha-256:" + createHash("sha256").update(adapter).update(core).digest("hex"),
    });
  }

  #workerEnvironment(descriptor: EffectiveLaunchDescriptor): Record<string, string> {
    const environment: Record<string, string> = {};
    for (const name of SYSTEM_VARIABLES) {
      const value = this.#environment[name];
      if (value) environment[name] = value;
    }
    Object.assign(environment, descriptor.profile.environment);
    const temp = path.join(descriptor.profile.directory, "temp");
    environment.TEMP = temp;
    environment.TMP = temp;
    environment.AFW_WORKTREE_ROOT = descriptor.checkout;
    environment.AFW_SESSION_ID = descriptor.profile.sessionId;
    return environment;
  }

  /**
   * The harness turn's root (Round D): the PINNED executable with the turn's argv, created
   * SUSPENDED under the worker token in a FRESH job ("bootstrap:harness-turn:<attempt>") whose
   * completion port is associated BEFORE the root is assigned, so the observer sees every member
   * arrive. `environment` adds the turn's own variables (the hook consultation file). `start` is
   * called once, while the root is suspended in its job and before it is resumed (the observer's
   * turn slot is confirmed there: TR-D03); when it throws the job is ended and the root never runs.
   * `quiesce()` terminates the job and awaits the OS reporting it EMPTY within the quiesce budget,
   * keeping the job handle open (the observer drains its timeline then); `end()` also closes it.
   * Either rejects with the named failure when the end cannot be verified (TR-B01); the job then
   * stays recorded, so the final bootstrap cleanup and the release path account for it.
   */
  async turn(descriptor: EffectiveLaunchDescriptor, argv: readonly string[], attempt: 1 | 2 | 3,
    environment: Readonly<Record<string, string>> = {}, start?: () => void): Promise<TurnProcess> {
    const session = await this.#session(descriptor);
    const label = "bootstrap:harness-turn:" + attempt;
    if (session.jobs.has(label)) throw new Error("The harness turn was already created");
    const application = this.pinnedExecutable(descriptor);
    let port: WinHandle | undefined;
    let child: ObservedProcess;
    try {
      child = this.#spawn(session, label, application, [application, ...argv.map(String)], undefined, (job) => { port = this.#api.associateJobPort(job); }, environment, start);
    } catch (error) {
      if (port !== undefined) { try { this.#api.closeHandle(port); } catch { /* best effort */ } }
      throw error;
    }
    const live = session.jobs.get(label)!;
    return {
      child, job: live.handle, port: port!, expectedImage: application,
      quiesce: async () => {
        if (live.closed) return;
        const failure = await this.#quiesceLive(live, Date.now() + this.#quiesceMs);
        if (failure !== undefined) throw failure;
      },
      end: async () => {
        if (live.closed) return;
        const failure = await this.#endJob(live, Date.now() + this.#quiesceMs);
        if (failure !== undefined) throw failure;
      },
    };
  }

  #spawn(session: Session, label: string, application: string, argv: readonly string[], inspect?: InspectCreationToken,
    prepare?: (job: WinHandle) => void, extraEnvironment: Readonly<Record<string, string>> = {}, beforeResume?: () => void): ObservedProcess {
    const api = this.#api;
    if (session.released || session.token === undefined) throw new Error("The worker lease was released");
    const opened: WinHandle[] = [];
    const forget = (handle: WinHandle) => {
      const index = opened.indexOf(handle);
      if (index >= 0) opened.splice(index, 1);
    };
    const close = (handle: WinHandle) => { forget(handle); api.closeHandle(handle); };
    let job: WinHandle | undefined;
    let created: { process: WinHandle; thread: WinHandle; pid: number } | undefined;
    let live: LiveJob | undefined;
    try {
      job = api.createJob();
      opened.push(job);
      api.configureJob(job, this.#limit);
      api.restrictJobUi(job);
      const limits = api.jobLimits(job);
      if ((limits.limitFlags & JOB_LIMIT.KILL_ON_JOB_CLOSE) === 0 || (limits.limitFlags & (JOB_LIMIT.BREAKAWAY_OK | JOB_LIMIT.SILENT_BREAKAWAY_OK)) !== 0 ||
          (limits.limitFlags & JOB_LIMIT.ACTIVE_PROCESS) === 0 || limits.activeProcessLimit !== this.#limit || limits.uiRestrictions !== JOB_UI_RESTRICT_ALL) {
        throw new Error("The restricted Job Object did not take its limits");
      }
      // Before any process is assigned (the harness turn's completion port).
      prepare?.(job);
      const stdin = api.createPipe(true);
      opened.push(stdin.parent, stdin.child);
      const stdout = api.createPipe(false);
      opened.push(stdout.parent, stdout.child);
      const stderr = api.createPipe(false);
      opened.push(stderr.parent, stderr.child);
      created = api.createProcess({
        token: session.token, application, argv, environment: { ...this.#workerEnvironment(session.descriptor), ...extraEnvironment }, cwd: session.descriptor.checkout,
        stdio: [stdin.child, stdout.child, stderr.child], breakawayFromParentJob: api.selfInJob(),
      });
      opened.push(created.process, created.thread);
      close(stdin.child);
      close(stdout.child);
      close(stderr.child);
      api.assignToJob(job, created.process);
      if (!api.inJob(created.process, job)) throw new Error("The OS did not confirm the job assignment");
      // From here the job holds the child: the job is recorded BEFORE the child runs, so
      // no later failure can lose it.
      live = { handle: job, closed: false };
      session.jobs.set(label, live);
      forget(job);
      // The launcher's creation-time inspection: called once, synchronously, with a borrowed
      // TOKEN_QUERY-only handle to the SUSPENDED child's token, which this creator closes. A
      // failed open or a throwing inspection ends the job below, so the child never runs.
      if (inspect) {
        const token = api.openTokenForQuery(created.process);
        opened.push(token);
        try { inspect(token); } finally { close(token); }
      }
      // The caller's last word before the child runs (the harness turn's slot): a throw ends the job below, unrun.
      beforeResume?.();
      api.resumeThread(created.thread);
      live.resumed = true;
      close(created.thread);
      const child = confinedProcess(api, { process: created.process, pid: created.pid, stdin: stdin.parent, stdout: stdout.parent, stderr: stderr.parent, job });
      live.process = child;
      this.#own.set(child, { descriptor: session.descriptor, label, job });
      opened.length = 0; // ownership moved to the job record and the process wrapper
      return child;
    } catch (error) {
      if (created !== undefined && live === undefined) {
        // The child never confirmably reached its job: it is terminated and its exit is
        // confirmed by the OS before any of its handles close. When that cannot be
        // confirmed, the process and thread handles are RETAINED as an orphan of the
        // session, which then cannot be released until a later pass confirms the exit.
        if (!this.#terminateConfirmed(created.process)) {
          forget(created.process);
          forget(created.thread);
          session.orphans.push({ process: created.process, handles: [created.thread, created.process] });
        }
      } else if (live !== undefined) {
        // In the job: end the whole job (terminated, observed empty, closed). When that
        // fails the job stays recorded and the release path retries it.
        try { this.#quiesceJob(live.handle); api.closeHandle(live.handle); live.closed = true; } catch { /* stays recorded */ }
      }
      for (const handle of opened.reverse()) { try { api.closeHandle(handle); } catch { /* best effort */ } }
      throw error;
    }
  }

  /**
   * Terminate a job and await the OS reporting it EMPTY by `deadline`, then close it: undefined
   * when done, else the named failure (a `WorkerQuiesceTimeout` when the budget ran out, or the
   * API error). Never a blocking wait; the job stays recorded on any failure.
   */
  async #endJob(job: LiveJob, deadline: number): Promise<unknown> {
    const failure = await this.#quiesceLive(job, deadline);
    if (failure !== undefined) return failure;
    try {
      this.#api.closeHandle(job.handle);
      job.closed = true;
      return undefined;
    } catch (error) {
      return error;
    }
  }

  /**
   * Terminate a job and await the OS reporting it EMPTY by `deadline`, keeping its handle open:
   * undefined when observed empty, else the named failure (never a blocking wait).
   */
  async #quiesceLive(job: LiveJob, deadline: number): Promise<unknown> {
    const api = this.#api;
    try {
      if (api.jobAccounting(job.handle).activeProcesses > 0) api.terminateJob(job.handle, 1);
      while (api.jobAccounting(job.handle).activeProcesses > 0) {
        if (Date.now() > deadline) return new WorkerQuiesceTimeout("job", this.#quiesceMs);
        await Bun.sleep(20);
      }
      return undefined;
    } catch (error) {
      return error;
    }
  }
}
