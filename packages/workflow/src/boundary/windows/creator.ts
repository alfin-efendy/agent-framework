// The Windows confined child creator (spec 7.2, 7.7, 12.2, Decision 5; plan W6-OSB
// deliverable 1). Installed into a launcher ONLY by `boundary/windows/index.ts` through
// the sanctioned `installConfinedChildCreator` seam; no client route can supply one.
//
// For one issued worker (the launcher's frozen descriptor) it:
//   1. applies the confinement envelope (the applier: checkout DACL for the worker SID,
//      verified per-SID egress rules);
//   2. resolves the worker's logon secret BY REFERENCE from the runner's OS credential
//      store, logs the worker account on, and wipes the secret immediately — the secret
//      never enters a string, the tree, a journal, argv, a log or an error;
//   3. requires the token's user to be EXACTLY the issued principal, and sets its
//      default DACL so the observer can query every process the worker creates;
//   4. per launch: creates a FRESH Job Object (kill-on-close, breakaway never allowed,
//      an active-process limit, every UI restriction) and verifies its limits; creates
//      the pinned executable SUSPENDED under the worker token with exactly three
//      inherited stdio handles, the sanitized profile environment and the checkout as
//      its working directory; assigns it to the job; resumes it ONLY after the
//      assignment is confirmed by the OS.
// Every failure maps to a thrown error (the launcher reports `failed`, never
// `unsupported`), and every handle created before the failure is closed.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { repoRoot } from "../../../../../scripts/env-bootstrap.ts";
import type { BrokerAuthority } from "../../contracts/broker.ts";
import type { OperationAssignment } from "../../contracts/commit-service.ts";
import type { Grant } from "../../permissions/grant.ts";
import type { ConfinedChildCreator, ConfinedProcess, EffectiveLaunchDescriptor } from "../os-launcher.ts";
import type { WindowsConfinementApplier } from "./applier.ts";
import { confinedProcess, type ObservedProcess } from "./process.ts";
import { workerCredentialRef } from "./provisioning.ts";
import { CREATION_PRIVILEGES, JOB_LIMIT, JOB_UI_RESTRICT_ALL, type WindowsApi, type WinHandle } from "./win-api.ts";

export const WINDOWS_CREATOR_REVISION = "afw-windows-creator/1";
export const DEFAULT_ACTIVE_PROCESS_LIMIT = 32;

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
}
interface Session {
  readonly descriptor: EffectiveLaunchDescriptor;
  readonly token: WinHandle;
  readonly staged: StagedProbe;
  readonly jobs: Map<string, LiveJob>;
  released: boolean;
  releaseBroker?: () => void;
  receivers: number;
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
  readonly #sessions = new Map<EffectiveLaunchDescriptor, Session>();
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
  }

  // ---- the launcher's interface ------------------------------------------------

  async open(descriptor: EffectiveLaunchDescriptor, args: readonly string[]): Promise<ConfinedProcess> {
    const session = this.#session(descriptor);
    if (session.jobs.has(OPEN_LABEL)) throw new Error("The worker's confined child was already created");
    const executable = this.pinnedExecutable(descriptor);
    return this.#spawn(session, OPEN_LABEL, executable, [executable, ...args.map(String)]);
  }

  async bootstrap(descriptor: EffectiveLaunchDescriptor, stage: "probe" | "harness"): Promise<ConfinedProcess> {
    if (stage !== "probe" && stage !== "harness") throw new Error("Unknown bootstrap stage");
    const session = this.#session(descriptor);
    if (session.jobs.has(stageLabel(stage))) throw new Error("The bootstrap stage was already created");
    return this.#spawn(session, stageLabel(stage), this.#runtime, [this.#runtime, session.staged.probe, stage]);
  }

  async finishBootstrap(descriptor: EffectiveLaunchDescriptor): Promise<boolean> {
    const session = this.#sessions.get(descriptor);
    if (!session) return true;
    let clean = true;
    for (const stage of ["probe", "harness"] as const) {
      const job = session.jobs.get(stageLabel(stage));
      if (!job || job.closed) continue;
      if (!await this.#endJob(job)) clean = false;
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
    return this.#session(descriptor).staged;
  }

  /** The digest of the pinned runtime the probe runs under. */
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

  /** A cross-run receiver: the probe program in receiver mode, as the worker principal, in a fresh job. */
  async receiver(descriptor: EffectiveLaunchDescriptor): Promise<ObservedProcess> {
    const session = this.#session(descriptor);
    const label = "receiver:" + ++session.receivers;
    return this.#spawn(session, label, this.#runtime, [this.#runtime, session.staged.probe, "receiver"]);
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

  /** Revoke everything held for a released worker lease: kill every job, revoke the grants, close the token. */
  releaseWorker(workerId: string): void {
    const failures: unknown[] = [];
    for (const [descriptor, session] of this.#sessions) {
      if (descriptor.workerId !== workerId || session.released) continue;
      failures.push(...this.#release(descriptor, session));
    }
    if (failures.length) throw new Error("Releasing the worker failed: " + (failures[0] as Error).message);
  }

  /**
   * Release an issued worker that NEVER received its work child (established, then a
   * pre-open failure or an abandoned probe pair). Allowed only when no work child was
   * ever created and every remaining job (bootstrap stages, receivers) is observed EMPTY
   * by the OS; it then revokes the grants and closes the token. It never yields a fence
   * witness (there is no work child to fence) and returns false — keeping the lease —
   * when either condition does not hold.
   */
  releaseUnopened(descriptor: EffectiveLaunchDescriptor): boolean {
    const session = this.#sessions.get(descriptor);
    if (!session || session.released) return true;
    if (session.jobs.has(OPEN_LABEL)) return false;
    try {
      for (const job of session.jobs.values()) {
        if (!job.closed && this.#api.jobAccounting(job.handle).activeProcesses !== 0) return false;
      }
    } catch {
      return false;
    }
    return this.#release(descriptor, session).length === 0;
  }

  #release(descriptor: EffectiveLaunchDescriptor, session: Session): unknown[] {
    const failures: unknown[] = [];
    session.released = true;
    for (const job of session.jobs.values()) {
      if (job.closed) continue;
      try { this.#api.terminateJob(job.handle, 1); } catch { /* already ended */ }
      try { this.#api.closeHandle(job.handle); } catch (error) { failures.push(error); }
      job.closed = true;
    }
    try { session.releaseBroker?.(); } catch (error) { failures.push(error); }
    try { this.#applier.release(descriptor); } catch (error) { failures.push(error); }
    try { this.#api.closeHandle(session.token); } catch (error) { failures.push(error); }
    this.#sessions.delete(descriptor);
    return failures;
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

  #session(descriptor: EffectiveLaunchDescriptor): Session {
    const existing = this.#sessions.get(descriptor);
    if (existing) {
      if (existing.released) throw new Error("The worker lease was released");
      return existing;
    }
    if (descriptor.osEnforced !== true || descriptor.breakaway !== "disabled" || descriptor.egress?.mode !== "default-deny" ||
        descriptor.egress.allow.length !== 1 || !path.isAbsolute(descriptor.checkout) || !descriptor.profile ||
        descriptor.profile.environment.HOME !== descriptor.profile.directory || !Object.isFrozen(descriptor)) {
      throw new Error("The launch descriptor is not a complete, frozen, OS-enforced issuance");
    }
    const api = this.#api;
    this.#applier.apply(descriptor);
    let token: WinHandle | undefined;
    try {
      api.enablePrivileges(CREATION_PRIVILEGES);
      const secret = api.readCredential(this.#credentialRef(descriptor.account));
      try { token = api.logonWorker(descriptor.account, secret); }
      finally { secret.wipe(); }
      const sid = api.tokenUserSid(token);
      if (sid.toUpperCase() !== descriptor.principal.toUpperCase()) throw new Error("The logged-on worker token is not the issued principal");
      api.setTokenDefaultAccess(token, [sid, "SY", api.currentUserSid()]);
      const staged = this.#stage(descriptor);
      const session: Session = { descriptor, token, staged, jobs: new Map(), released: false, receivers: 0 };
      const grant = this.#grants.get(descriptor);
      if (grant && this.#brokers) {
        const { workerId, stepId, assignment } = descriptor;
        session.releaseBroker = this.#brokers.lease(sid, { workerId, runId: assignment.runId, stepId, attemptId: assignment.attemptId, grant },
          () => this.liveJobs(descriptor));
      }
      this.#sessions.set(descriptor, session);
      return session;
    } catch (error) {
      if (token !== undefined) { try { api.closeHandle(token); } catch { /* best effort */ } }
      try { this.#applier.release(descriptor); } catch { /* the original failure is reported */ }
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

  #spawn(session: Session, label: string, application: string, argv: readonly string[]): ObservedProcess {
    const api = this.#api;
    const opened: WinHandle[] = [];
    const close = (handle: WinHandle) => {
      const index = opened.indexOf(handle);
      if (index >= 0) opened.splice(index, 1);
      api.closeHandle(handle);
    };
    let job: WinHandle | undefined;
    let suspended: WinHandle | undefined;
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
      const stdin = api.createPipe(true);
      opened.push(stdin.parent, stdin.child);
      const stdout = api.createPipe(false);
      opened.push(stdout.parent, stdout.child);
      const stderr = api.createPipe(false);
      opened.push(stderr.parent, stderr.child);
      const created = api.createProcess({
        token: session.token, application, argv, environment: this.#workerEnvironment(session.descriptor), cwd: session.descriptor.checkout,
        stdio: [stdin.child, stdout.child, stderr.child], breakawayFromParentJob: api.selfInJob(),
      });
      opened.push(created.process, created.thread);
      suspended = created.process;
      close(stdin.child);
      close(stdout.child);
      close(stderr.child);
      api.assignToJob(job, created.process);
      if (!api.inJob(created.process, job)) throw new Error("The OS did not confirm the job assignment");
      api.resumeThread(created.thread);
      suspended = undefined;
      close(created.thread);
      const live: LiveJob = { handle: job, closed: false };
      session.jobs.set(label, live);
      const child = confinedProcess(api, { process: created.process, pid: created.pid, stdin: stdin.parent, stdout: stdout.parent, stderr: stderr.parent, job });
      live.process = child;
      this.#own.set(child, { descriptor: session.descriptor, label, job });
      opened.length = 0; // ownership moved to the job record and the process wrapper
      return child;
    } catch (error) {
      // A created child that never resumed is terminated before its handles close; a
      // child already in the job dies with the job handle (kill-on-close).
      if (suspended !== undefined) { try { api.terminateProcess(suspended, 1); } catch { /* the job close below ends it */ } }
      for (const handle of opened.reverse()) { try { api.closeHandle(handle); } catch { /* best effort */ } }
      throw error;
    }
  }

  async #endJob(job: LiveJob): Promise<boolean> {
    const api = this.#api;
    try {
      if (api.jobAccounting(job.handle).activeProcesses > 0) api.terminateJob(job.handle, 1);
      const deadline = Date.now() + 5_000;
      while (api.jobAccounting(job.handle).activeProcesses > 0) {
        if (Date.now() > deadline) return false;
        await Bun.sleep(20);
      }
      api.closeHandle(job.handle);
      job.closed = true;
      return true;
    } catch {
      return false;
    }
  }
}
