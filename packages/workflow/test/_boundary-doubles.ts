import { isDeepStrictEqual } from "node:util";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";
import { windowsApi } from "../src/boundary/windows/ffi.ts";
import { PerWorkerBrokerEndpoint, PooledIdentitySource } from "../src/boundary/index.ts";
import type { BoundaryConfig } from "../src/execution-boundary.ts";
export { InProcessPolicyBoundary as TestDoubleBoundary } from "../src/execution-boundary.ts";
import { fenceEvidenceDigest, type FenceObservation } from "../src/boundary/fence-witness.ts";
import type { FenceBinding, OperationAssignment, WriterFenceSource, WriterFenceWitness } from "../src/contracts/commit-service.ts";
import {
  secretBuffer, WindowsApiError, JOB_LIMIT, JOB_MESSAGE, JOB_UI_RESTRICT_ALL, ACE_INHERIT_ONLY, type JobPortMessage, type JobWatch, type JobWatchEvent, type PinnedProcessFacts,
  type CreatedProcess, type FileAce, type FileSecurity, type TokenFacts, type FirewallPolicy, type FirewallRule, type LocalUserInfo, type PipePair, type ProcessSpec,
  type SecretBuffer, type WindowsApi, type WinHandle,
} from "../src/boundary/windows/win-api.ts";
import type { ListenerAccept, ProhibitedDestinationListener } from "../src/boundary/windows/listener.ts";

/** An effective outbound block rule for exactly one worker SID, narrowed by nothing (each test may break one field). */
export function blockRule(sid: string, overrides: Partial<FirewallRule> = {}): FirewallRule {
  return { name: "afw-block-" + sid, enabled: true, direction: "outbound", action: "block", status: "ok", profiles: ["any"],
    localUser: `O:LSD:(A;;CC;;;${sid})`, overrideBlockRules: false, remoteAddresses: ["any"], localAddresses: ["any"], programs: ["any"],
    packages: [""], services: ["any"], interfaces: ["any"], interfaceTypes: ["any"], protocols: ["any"], localPorts: ["any"], remotePorts: ["any"],
    icmpTypes: ["any"], ...overrides };
}

/** The active-store policy of a provisioned runner: the firewall on for every profile and one block rule per worker. */
export function firewallPolicyOf(sids: readonly string[], overrides: Partial<FirewallPolicy> = {}): FirewallPolicy {
  return { store: "active", profiles: ["domain", "private", "public"].map((name) => ({ name, enabled: true })), rules: sids.map((sid) => blockRule(sid)),
    overrides: [], ...overrides };
}

/** The well-known groups a worker's batch-logon token carries in the shim's access check. */
const TOKEN_GROUPS = ["S-1-1-0", "S-1-5-11", "S-1-5-32-545", "S-1-5-3", "S-1-2-0"];

/** A TEST-ONLY supervisor-owned listener: records accepts in order; tests may inject an accept. */
export class FakeListener implements ProhibitedDestinationListener {
  readonly records: ListenerAccept[] = [];
  closed = false;
  constructor(private readonly live = true) {}
  accepts(): readonly ListenerAccept[] { return this.records.map((record) => ({ ...record })); }
  /** Record an accept the way the real listener would (a peer that got through). */
  accept(line = ""): void { this.records.push({ seq: this.records.length + 1, line }); }
  async supervisorConnect(line: string): Promise<boolean> {
    if (!this.live) return false;
    this.accept(line);
    return true;
  }
  async close(): Promise<void> { this.closed = true; }
}
export function fixtureFenceBinding(assignment: OperationAssignment, jobObject = "job"): FenceBinding {
  return { assignment, jobObject, checkout: "fixture-checkout", grantCanonical: "test-grant", challenge: "current-generation" };
}
export class TestDoubleFenceSource implements WriterFenceSource {
  constructor(
    private readonly subject: OperationAssignment,
    private readonly observation: FenceObservation,
    private readonly exitFact: string,
  ) {}

  observe(assignment: OperationAssignment): WriterFenceWitness | undefined {
    if (!isDeepStrictEqual(this.subject, assignment) || !this.exitFact.trim()) return;
    const evidence = this.exitFact;
    return {
      runId: assignment.runId,
      opId: assignment.opId,
      attemptId: assignment.attemptId,
      observation: this.observation,
      evidenceDigest: fenceEvidenceDigest(fixtureFenceBinding(assignment), this.observation, evidence),
    };
  }
}

/** A fresh directory under `<work root>/suites` (created on first use, so a fresh work root works). */
export function suiteRoot(label: string): string {
  const base = path.join(resolveWorkRoot().workRoot, "suites");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(path.join(base, label));
}

/**
 * Protect one SCRATCH directory under the work root the way the operator protects the run
 * registry root and the issuance store: inheritance removed, and the only entries are full allows
 * for SYSTEM, Administrators and the running account (the directory's creator, hence its owner).
 * Windows only; anything outside the work root is refused.
 */
export function protectScratchDirectory(directory: string): void {
  const key = path.resolve(directory);
  const relative = path.relative(path.resolve(resolveWorkRoot().workRoot), key);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("Only a scratch directory under the work root may be protected");
  }
  mkdirSync(key, { recursive: true });
  const grants = ["S-1-5-18", "S-1-5-32-544", windowsApi().currentUserSid()].map((sid) => "*" + sid + ":(OI)(CI)F");
  const result = spawnSync("icacls", [key, "/inheritance:r", "/grant:r", ...grants], { encoding: "utf8" });
  if (result.status !== 0) throw new Error("The scratch directory could not be protected");
}

/**
 * Round 20: the launcher keeps its issuance store at worker-leases under the CONFIGURED work root,
 * refuses a store that is not protected (and checks the store's owner natively), and takes its
 * create-once locks inside that store and inside the protected registry root. A suite that
 * establishes through the Windows launcher therefore runs against its own scratch work root, whose
 * store is protected here, before any establishment or lock. The configured root's own store is an
 * operator matter and is never touched. Windows only (elsewhere the launcher keeps no Windows
 * store); `restore` puts the configured work root back.
 */
export function isolateLauncherWorkRoot(label: string): { readonly workRoot: string; readonly configured: string; restore(): void } {
  const variable = process.env.AFW_WORK_ROOT;
  const configured = path.resolve(resolveWorkRoot().workRoot);
  const workRoot = suiteRoot(label);
  const restore = () => {
    if (variable === undefined) delete process.env.AFW_WORK_ROOT;
    else process.env.AFW_WORK_ROOT = variable;
  };
  process.env.AFW_WORK_ROOT = workRoot;
  try { protectScratchDirectory(path.join(workRoot, "worker-leases")); }
  catch (error) { restore(); throw error; }
  return { workRoot, configured, restore };
}

export function offlinePool(accounts: readonly string[], workRoot = suiteRoot("lease-"),
  principal = (account: string) => account.toLowerCase()) {
  class FixturePool extends PooledIdentitySource {
    protected override leaseRoot() { return workRoot; }
    protected override resolvePrincipal(account: string) { return principal(account); }
  }
  return new FixturePool(accounts);
}
export function launchFixture(workerId: string, config: BoundaryConfig) {
  const runId = workerId + "-run", stepId = workerId + "-step", attemptId = workerId + "-attempt";
  const broker = new PerWorkerBrokerEndpoint<string>({ authority: { workerId, runId, stepId, attemptId, grant: config.grant },
    callbacks: ["result-tool"] }, () => undefined);
  const assignment: OperationAssignment = { runId, opId: workerId + "-op", attemptId, branch: "assigned",
    expectedBase: "a".repeat(40), permitted: [{ path: "out.txt", kinds: ["add"] }],
    checker: { id: "fixture", revision: 1, digest: "sha-256:" + "0".repeat(64) },
    inputDigest: "sha-256:" + "1".repeat(64), deadlineAt: Date.now() + 60000 };
  return { workerId, assignment, stepId, config: { ...config, brokerEndpoint: broker.endpoint }, broker,
    executable: process.execPath, executableRevision: process.versions.bun, route: "offline-inspection", challenge: "challenge-current" };
}

// ---- A recording WindowsApi shim (TEST-ONLY) -------------------------------------
//
// It emulates the OS the Windows confinement backends drive: handles (with double-close
// detection), Job Objects with membership and accounting, suspended processes whose
// stdio pipes are wired to a scripted in-memory program, credentials, tokens, DACLs and
// firewall rules. Every call is recorded in order, and any named call can be made to
// fail with a Windows error code. It is never reachable from a production barrel.

/** A scripted in-memory program: one JSON command in, one JSON answer (or "exit") out. */
export type FakeProgram = (command: Record<string, unknown>, process: FakeProcess) =>
  Record<string, unknown> | "exit" | Promise<Record<string, unknown> | "exit">;

interface FakePipe {
  readonly parent: WinHandle;
  readonly child: WinHandle;
  readonly childReads: boolean;
  data: Uint8Array[];
  parentClosed: boolean;
  childClosed: boolean;
  owner?: FakeProcess;
}
export interface FakeProcess {
  readonly pid: number;
  readonly process: WinHandle;
  readonly thread: WinHandle;
  readonly spec: ProcessSpec;
  readonly sid: string;
  /** The OS creation time of the process, a FILETIME in decimal (its creation identity: a reused pid carries a new one). */
  readonly creationTime: string;
  suspended: boolean;
  exited?: number;
  jobs: Set<WinHandle>;
  /** The parent process id the shim reports (the observer's parent chain). */
  parentPid?: number;
  stdin?: FakePipe;
  stdout?: FakePipe;
  buffer: string;
  chain: Promise<void>;
}
interface FakeJob { limitFlags: number; activeProcessLimit: number; ui: number; members: Set<FakeProcess>; total: number; port?: WinHandle }

const SECRET_MARKER = "afw-shim-secret-value";

export class FakeWindowsApi implements WindowsApi {
  static readonly secretMarker = SECRET_MARKER;
  readonly calls: string[] = [];
  readonly open = new Set<WinHandle>();
  readonly closes: WinHandle[] = [];
  readonly doubleCloses: WinHandle[] = [];
  readonly processes: FakeProcess[] = [];
  readonly jobs = new Map<WinHandle, FakeJob>();
  readonly aces = new Map<string, FileAce[]>();
  readonly secrets: SecretBuffer[] = [];
  readonly tokens = new Map<WinHandle, string>();
  readonly failOn = new Map<string, number>();
  runnerSid = "S-1-5-21-100-200-300-1001";
  /** Account -> SID of the worker accounts the shim knows. */
  readonly accounts = new Map<string, string>();
  /** Recorded owners by resolved path (the runner owns everything else, as the creator would). */
  readonly owners = new Map<string, string>();
  /** Override the token user a logon returns (to simulate a principal mismatch). */
  logonSid: string | undefined;
  /** TOKEN_QUERY-only handles (a borrowed creation-time token): any change through them is refused. */
  readonly queryOnlyTokens = new Set<WinHandle>();
  /**
   * The emulated facts of every token of a principal: the shape of a provisioned worker's BATCH
   * logon token (Everyone, the Medium mandatory label, Local, Authenticated Users, Local account,
   * This Organization, BATCH, Users, its logon SID, NTLM; only the ordinary user privileges,
   * SeChangeNotify enabled; medium integrity; logon type 4, Batch), groups and privileges in
   * canonical order.
   */
  tokenFactsOf: (sid: string) => TokenFacts = (sid) => ({ accountSid: sid.toUpperCase(), integritySid: "S-1-16-8192", logonType: 4,
    groups: [
      { sid: "S-1-1-0", attributes: 7 }, { sid: "S-1-16-8192", attributes: 0x60 }, { sid: "S-1-2-0", attributes: 7 }, { sid: "S-1-5-11", attributes: 7 },
      { sid: "S-1-5-113", attributes: 7 },
      { sid: "S-1-5-15", attributes: 7 }, { sid: "S-1-5-3", attributes: 7 }, { sid: "S-1-5-32-545", attributes: 7 },
      { sid: "S-1-5-5-0-81234", attributes: 0xc0000007 }, { sid: "S-1-5-64-10", attributes: 7 },
    ],
    privileges: [
      { luid: "0000000000000013", attributes: 0 }, { luid: "0000000000000017", attributes: 3 }, { luid: "0000000000000019", attributes: 0 },
      { luid: "0000000000000021", attributes: 0 }, { luid: "0000000000000022", attributes: 0 },
    ] });
  /** What the OBSERVER reads from a RUNNING process (by default its token's facts): a test may make it differ. */
  runningTokenFacts: ((process: FakeProcess) => TokenFacts | undefined) | undefined;
  privileges = ["SeAssignPrimaryTokenPrivilege", "SeIncreaseQuotaPrivilege", "SeChangeNotifyPrivilege"];
  firewall: FirewallPolicy = firewallPolicyOf([]);
  /** Paths whose DACL is protected (they inherit nothing from their parent). */
  readonly protectedPaths = new Set<string>();
  /** Called when a suspended child resumes; a returned object is written to its stdout (a child that speaks first). */
  onResume: ((process: FakeProcess) => Record<string, unknown> | undefined) | undefined;
  /** Called when a suspended child resumes: raw output lines it writes first, and an exit code if it then exits. */
  startup: ((process: FakeProcess) => { readonly lines?: readonly string[]; readonly exit?: number } | undefined) | undefined;
  readonly credentials = new Map<string, string>();
  readonly tcp = new Map<string, number>();
  inJobResult: boolean | undefined;
  /** Force the next created process's id (to emulate the OS reusing a process id). */
  nextPid: number | undefined;
  /** When set, a terminated job's processes exit only after this many milliseconds (a slow quiesce). */
  terminationDelayMs: number | undefined;
  #created = 0;
  selfJob = false;
  program: (spec: ProcessSpec) => FakeProgram = () => async () => "exit" as const;
  #next = 0x100n;
  #pid = 4000;
  readonly #pipes = new Map<WinHandle, FakePipe>();

  #call(name: string): void {
    this.calls.push(name);
    const code = this.failOn.get(name);
    if (code !== undefined) throw new WindowsApiError(name, code);
  }
  #handle(): WinHandle {
    const handle = this.#next;
    this.#next += 4n;
    this.open.add(handle);
    return handle;
  }

  lookupAccount(account: string) {
    this.#call("lookupAccount");
    const sid = this.accounts.get(account);
    return sid ? { sid, user: true } : undefined;
  }
  localUser(account: string): LocalUserInfo | undefined {
    this.#call("localUser");
    return this.accounts.has(account) ? { enabled: true, privilege: "user" as const } : undefined;
  }
  accountRights(_sid: string) { this.#call("accountRights"); return ["SeBatchLogonRight"]; }
  currentUserSid() { this.#call("currentUserSid"); return this.runnerSid; }
  heldPrivileges() { this.#call("heldPrivileges"); return [...this.privileges]; }
  enablePrivileges(names: readonly string[]) {
    this.#call("enablePrivileges");
    if (names.some((name) => !this.privileges.includes(name))) throw new WindowsApiError("AdjustTokenPrivileges", 1314);
  }
  credentialUser(reference: string) { this.#call("credentialUser"); return this.credentials.get(reference); }
  readCredential(reference: string): SecretBuffer {
    this.#call("readCredential");
    if (!this.credentials.has(reference)) throw new WindowsApiError("CredReadW", 1168);
    const secret = secretBuffer(new Uint8Array(Buffer.from(SECRET_MARKER + "\0", "utf16le")));
    this.secrets.push(secret);
    return secret;
  }
  logonWorker(account: string, secret: SecretBuffer) {
    this.#call("logonWorker");
    if (Buffer.from(secret.bytes).toString("utf16le") !== SECRET_MARKER + "\0") throw new WindowsApiError("LogonUserW", 1326);
    const token = this.#handle();
    this.tokens.set(token, this.logonSid ?? this.accounts.get(account) ?? "S-1-5-21-100-200-300-9999");
    return token;
  }
  tokenUserSid(token: WinHandle) { this.#call("tokenUserSid"); return this.tokens.get(token)!; }
  setTokenDefaultAccess(token: WinHandle, _sids: readonly string[]) {
    this.#call("setTokenDefaultAccess");
    // TOKEN_ADJUST_DEFAULT is not among a query-only handle's rights.
    if (this.queryOnlyTokens.has(token)) throw new WindowsApiError("SetTokenInformation", 5);
  }
  openTokenForQuery(process: WinHandle) {
    this.#call("openTokenForQuery");
    const p = this.processes.find((x) => x.process === process && x.exited === undefined);
    if (!p || !this.open.has(process)) throw new WindowsApiError("OpenProcessToken", 6);
    const token = this.#handle();
    this.tokens.set(token, p.sid);
    this.queryOnlyTokens.add(token);
    return token;
  }
  tokenFacts(token: WinHandle): TokenFacts {
    this.#call("tokenFacts");
    return this.#factsOfOpenToken(token);
  }
  /**
   * The launcher's composed creation-time query (the shim is composed as the launcher's
   * `windowsApi`). The real API has no such member: the launcher then reads natively.
   */
  readCreationToken(token: WinHandle): TokenFacts {
    this.#call("readCreationToken");
    return this.#factsOfOpenToken(token);
  }
  #factsOfOpenToken(token: WinHandle): TokenFacts {
    const sid = this.open.has(token) ? this.tokens.get(token) : undefined;
    if (!sid) throw new WindowsApiError("GetTokenInformation", 6);
    return structuredClone(this.tokenFactsOf(sid));
  }
  processTokenFacts(pid: number, jobs: readonly WinHandle[]) {
    this.#call("processTokenFacts");
    const p = this.processes.find((x) => x.pid === pid && x.exited === undefined);
    if (!p || !jobs.some((job) => p.jobs.has(job))) return undefined;
    return structuredClone(this.runningTokenFacts?.(p) ?? this.tokenFactsOf(p.sid));
  }
  createJob() {
    this.#call("createJob");
    const job = this.#handle();
    this.jobs.set(job, { limitFlags: 0, activeProcessLimit: 0, ui: 0, members: new Set(), total: 0 });
    return job;
  }
  configureJob(job: WinHandle, limit: number) {
    this.#call("configureJob");
    Object.assign(this.jobs.get(job)!, {
      limitFlags: JOB_LIMIT.KILL_ON_JOB_CLOSE | JOB_LIMIT.DIE_ON_UNHANDLED_EXCEPTION | JOB_LIMIT.ACTIVE_PROCESS, activeProcessLimit: limit,
    });
  }
  restrictJobUi(job: WinHandle) { this.#call("restrictJobUi"); this.jobs.get(job)!.ui = JOB_UI_RESTRICT_ALL; }
  jobLimits(job: WinHandle) {
    this.#call("jobLimits");
    const j = this.jobs.get(job)!;
    return { limitFlags: j.limitFlags, activeProcessLimit: j.activeProcessLimit, uiRestrictions: j.ui };
  }
  jobAccounting(job: WinHandle) {
    this.#call("jobAccounting");
    const j = this.jobs.get(job);
    if (!j || !this.open.has(job)) throw new WindowsApiError("QueryInformationJobObject", 6);
    const active = [...j.members].filter((p) => p.exited === undefined).length;
    return { totalProcesses: j.total, activeProcesses: active, terminatedProcesses: j.total - active };
  }
  assignToJob(job: WinHandle, process: WinHandle) {
    this.#call("assignToJob");
    const p = this.processes.find((x) => x.process === process)!;
    const j = this.jobs.get(job)!;
    j.members.add(p);
    j.total++;
    p.jobs.add(job);
    if (j.port !== undefined) this.#portQueues.get(j.port)?.push({ message: JOB_MESSAGE.NEW_PROCESS, pid: p.pid });
  }
  readonly #portQueues = new Map<WinHandle, JobPortMessage[]>();
  readonly #pinned = new Map<WinHandle, FakeProcess>();
  /** The protected DACLs set through the shim (path -> SDDL), as the shim records them. */
  readonly protectedDacls = new Map<string, string>();
  setProtectedDacl(target: string, sddl: string): void {
    this.#call("setProtectedDacl");
    if (this.failOn.has("setProtectedDacl")) throw new WindowsApiError("SetNamedSecurityInfoW", this.failOn.get("setProtectedDacl")!);
    this.protectedDacls.set(target, sddl);
  }
  associateJobPort(job: WinHandle): WinHandle {
    this.#call("associateJobPort");
    const j = this.jobs.get(job);
    if (!j || !this.open.has(job)) throw new WindowsApiError("SetInformationJobObject", 6);
    const port = this.#handle();
    j.port = port;
    this.#portQueues.set(port, []);
    return port;
  }
  /** The shim's watcher: synchronous (each new member is opened when the events are taken). */
  watchJob(port: WinHandle): JobWatch {
    this.#call("watchJob");
    const take = (): JobWatchEvent[] => {
      const events: JobWatchEvent[] = [];
      for (let message = this.nextJobMessage(port); message; message = this.nextJobMessage(port)) {
        const at = new Date().toISOString();
        if (message.message !== JOB_MESSAGE.NEW_PROCESS) { events.push({ ...message, at }); continue; }
        try {
          const handle = this.openProcessPinned(message.pid);
          events.push({ ...message, at, member: { handle, facts: this.pinnedProcessFacts(handle) } });
        } catch (error) { events.push({ ...message, at, error: (error as Error).message }); }
      }
      return events;
    };
    return { take, drain: async () => true, close: () => {} };
  }
  nextJobMessage(port: WinHandle, _timeoutMs = 0): JobPortMessage | undefined {
    this.#call("nextJobMessage");
    if (!this.open.has(port)) throw new WindowsApiError("GetQueuedCompletionStatus", 6);
    return this.#portQueues.get(port)?.shift();
  }
  openProcessPinned(pid: number): WinHandle {
    this.#call("openProcessPinned");
    const p = this.processes.find((x) => x.pid === pid);
    if (!p || this.failOn.has("openProcessPinned")) throw new WindowsApiError("OpenProcess", this.failOn.get("openProcessPinned") ?? 87);
    const handle = this.#handle();
    this.#pinned.set(handle, p);
    return handle;
  }
  pinnedProcessExit(process: WinHandle): { readonly exitTime: string; readonly exitCode: number } | undefined {
    this.#call("pinnedProcessExit");
    const p = this.#pinned.get(process);
    if (!p || !this.open.has(process)) throw new WindowsApiError("GetExitCodeProcess", 6);
    return p.exited === undefined ? undefined : { exitTime: String(BigInt(p.creationTime) + 10_000_000n), exitCode: p.exited };
  }
  pinnedProcessFacts(process: WinHandle): PinnedProcessFacts {
    this.#call("pinnedProcessFacts");
    const p = this.#pinned.get(process);
    if (!p || !this.open.has(process)) throw new WindowsApiError("GetProcessTimes", 6);
    return { creationTime: p.creationTime, parentPid: p.parentPid ?? 4, image: p.spec.application, principal: p.sid, commandLine: p.spec.argv.join(" "),
      ...(p.exited !== undefined ? { exitTime: String(BigInt(p.creationTime) + 10_000_000n), exitCode: p.exited } : {}) };
  }
  inJob(process: WinHandle, job: WinHandle) {
    this.#call("inJob");
    if (this.inJobResult !== undefined) return this.inJobResult;
    // A pinned handle (the job watcher's) names its process too.
    return (this.#pinned.get(process) ?? this.processes.find((x) => x.process === process))?.jobs.has(job) === true;
  }
  selfInJob() { this.#call("selfInJob"); return this.selfJob; }
  terminateJob(job: WinHandle, code: number) {
    this.#call("terminateJob");
    const members = [...(this.jobs.get(job)?.members ?? [])];
    if (this.terminationDelayMs === undefined) { for (const p of members) this.#exit(p, code); return; }
    // A job that never quiesces (an infinite delay): its processes never exit.
    if (!Number.isFinite(this.terminationDelayMs)) return;
    // A job that takes time to quiesce: its processes exit only after the delay (a timer).
    setTimeout(() => { for (const p of members) this.#exit(p, code); }, this.terminationDelayMs);
  }
  /** The job's live members, each still a member, identified by its creation time; throws for a handle that is not an open job. */
  jobProcesses(job: WinHandle) {
    this.#call("jobProcesses");
    const j = this.jobs.get(job);
    if (!j || !this.open.has(job)) throw new WindowsApiError("QueryInformationJobObject", 6);
    return [...j.members].filter((p) => p.exited === undefined && p.jobs.has(job)).map((p) => ({ pid: p.pid, creationTime: p.creationTime }));
  }
  createPipe(childReads: boolean): PipePair {
    this.#call("createPipe");
    const pipe: FakePipe = { parent: this.#handle(), child: this.#handle(), childReads, data: [], parentClosed: false, childClosed: false };
    this.#pipes.set(pipe.parent, pipe);
    this.#pipes.set(pipe.child, pipe);
    return { parent: pipe.parent, child: pipe.child };
  }
  createProcess(spec: ProcessSpec): CreatedProcess {
    this.#call("createProcess");
    const process = this.#handle(), thread = this.#handle();
    const sid = spec.token !== undefined ? this.tokens.get(spec.token)! : this.runnerSid;
    const pid = this.nextPid ?? ++this.#pid;
    this.nextPid = undefined;
    const p: FakeProcess = { pid, process, thread, spec, sid, creationTime: String(133_000_000_000_000_000n + BigInt(++this.#created)), suspended: true, jobs: new Set(),
      buffer: "", chain: Promise.resolve() };
    const stdin = this.#pipes.get(spec.stdio[0]);
    const stdout = this.#pipes.get(spec.stdio[1]);
    if (stdin) { p.stdin = stdin; stdin.owner = p; }
    if (stdout) { p.stdout = stdout; stdout.owner = p; }
    this.processes.push(p);
    return { process, thread, pid: p.pid };
  }
  resumeThread(thread: WinHandle) {
    this.#call("resumeThread");
    const p = this.processes.find((x) => x.thread === thread)!;
    p.suspended = false;
    const first = this.onResume?.(p);
    if (first) p.stdout?.data.push(new TextEncoder().encode(JSON.stringify(first) + "\n"));
    const boot = this.startup?.(p);
    for (const line of boot?.lines ?? []) p.stdout?.data.push(new TextEncoder().encode(line + "\n"));
    if (boot?.exit !== undefined) { this.#exit(p, boot.exit); return; }
    this.#feed(p);
  }
  /** End a process the way its own exit would. */
  exitProcess(p: FakeProcess, code: number): void { this.#exit(p, code); }
  terminateProcess(process: WinHandle, code: number) {
    this.#call("terminateProcess");
    const p = this.processes.find((x) => x.process === process);
    if (p) this.#exit(p, code);
  }
  exitCode(process: WinHandle) {
    this.#call("exitCode");
    return this.processes.find((x) => x.process === process)?.exited;
  }
  readPipe(handle: WinHandle, max: number): Uint8Array | "eof" {
    this.calls.push("readPipe");
    const pipe = this.#pipes.get(handle)!;
    if (pipe.data.length) {
      const chunk = pipe.data.shift()!;
      if (chunk.length > max) { pipe.data.unshift(chunk.subarray(max)); return chunk.subarray(0, max); }
      return chunk;
    }
    return pipe.owner?.exited !== undefined ? "eof" : new Uint8Array(0);
  }
  writePipe(handle: WinHandle, bytes: Uint8Array): number | "closed" {
    this.calls.push("writePipe");
    const pipe = this.#pipes.get(handle)!;
    if (pipe.owner?.exited !== undefined) return "closed";
    pipe.data.push(bytes.slice());
    if (pipe.owner) this.#feed(pipe.owner);
    return bytes.length;
  }
  closeHandle(handle: WinHandle) {
    this.calls.push("closeHandle");
    const failure = this.failOn.get("closeHandle");
    if (failure !== undefined) throw new WindowsApiError("CloseHandle", failure);
    if (!this.open.has(handle)) { this.doubleCloses.push(handle); throw new WindowsApiError("CloseHandle", 6); }
    this.open.delete(handle);
    this.closes.push(handle);
    const pipe = this.#pipes.get(handle);
    if (pipe && pipe.child === handle) pipe.childClosed = true;
    if (pipe && pipe.parent === handle) pipe.parentClosed = true;
    // End of input: a running child whose stdin the supervisor closes reads EOF and exits.
    if (pipe && pipe.parent === handle && pipe.childReads && pipe.owner && !pipe.owner.suspended) this.#exit(pipe.owner, 0);
    const job = this.jobs.get(handle);
    if (job && (job.limitFlags & JOB_LIMIT.KILL_ON_JOB_CLOSE) !== 0) for (const p of job.members) this.#exit(p, 0);
  }
  fileAces(target: string) { this.#call("fileAces"); return this.#acl(path.resolve(target)); }
  fileSecurity(target: string): FileSecurity {
    this.#call("fileSecurity");
    const key = path.resolve(target);
    // A directory's owner is its creator (the runner) unless a test records another one.
    return { protected: this.protectedPaths.has(key), aces: this.#acl(key), ownerSid: this.owners.get(key) ?? this.runnerSid };
  }
  /** An access check for MAXIMUM_ALLOWED over the canonical DACL, for the token's user and its groups. */
  effectiveAccess(target: string, token: WinHandle): number {
    this.#call("effectiveAccess");
    const user = this.tokens.get(token);
    if (!user) throw new WindowsApiError("AuthzInitializeContextFromToken", 6);
    return this.#accessFor(user, path.resolve(target));
  }
  /**
   * Whether the emulated file system lets a process of this principal read or write a
   * path (an existing file, else its directory): the same access check as above. A path
   * with no emulated DACL at all (no backend applied one) is unrestricted.
   */
  /** Whether an emulated DACL governs a path (its own or an inherited entry); recorded as no call. */
  governs(target: string): boolean {
    return this.#acl(path.resolve(existsSync(target) ? target : path.dirname(target))).length > 0;
  }
  allows(sid: string, target: string, op: "read" | "write"): boolean {
    const key = path.resolve(existsSync(target) ? target : path.dirname(target));
    if (this.#acl(key).length === 0) return true;
    return (this.#accessFor(sid, key) & (op === "write" ? 0x2 : 0x1)) !== 0;
  }
  #accessFor(user: string, key: string): number {
    const holds = new Set([user.toUpperCase(), ...TOKEN_GROUPS]);
    // A callback allow (type 9) carries a condition the shim does not evaluate: it is taken to apply.
    const callbackAllow = (ace: FileAce) => ace.aceType === 9;
    const acl = this.#acl(key).filter((ace) => (ace.flags & ACE_INHERIT_ONLY) === 0 && (callbackAllow(ace) || holds.has(ace.sid.toUpperCase())));
    let granted = 0, decided = 0;
    for (const ace of acl) {
      const fresh = ace.mask & ~decided;
      if (ace.allow || callbackAllow(ace)) granted |= fresh;
      decided |= ace.mask;
    }
    return granted >>> 0;
  }
  /**
   * The DACL a path reports: its own (explicit) entries in canonical order (deny before
   * allow), then — unless the path is protected — the inheritable entries of each
   * ancestor, closest first, each generation deny before allow, up to and including the
   * first protected ancestor.
   */
  #acl(key: string): FileAce[] {
    const canonical = (list: FileAce[]) => [...list.filter((ace) => !ace.allow), ...list.filter((ace) => ace.allow)];
    const stored = this.aces.get(key) ?? [];
    // Entries a test stored as already inherited keep their place after the explicit ones.
    const own = [...canonical(stored.filter((ace) => !ace.inherited)), ...stored.filter((ace) => ace.inherited)];
    if (this.protectedPaths.has(key)) return own.filter((ace) => !ace.inherited);
    const inherited: FileAce[] = [];
    for (let parent = path.dirname(key), child = key; parent !== child; child = parent, parent = path.dirname(parent)) {
      const entries = (this.aces.get(parent) ?? []).filter((ace) => !ace.inherited && (ace.flags & 3) !== 0);
      inherited.push(...canonical(entries).map((ace) => ({ ...ace, inherited: true })));
      if (this.protectedPaths.has(parent)) break;
    }
    return [...own, ...inherited];
  }
  /**
   * On a Windows host every explicit entry the shim places or removes is also written to the
   * REAL DACL of the same path, so the launcher's own native permission reads (round 16) see
   * exactly the entries the emulated applier placed. The shim's emulation stays its own.
   */
  #native(change: (api: ReturnType<typeof windowsApi>) => void) {
    if (process.platform === "win32") change(windowsApi());
  }
  /**
   * Provision a run registry root the way the runner's operator must (rounds 17–18): a
   * PROTECTED descriptor (inheritance disabled) whose only entries are full-control allows for
   * SYSTEM, Administrators and the running account itself; the applier then adds each worker's
   * explicit inheritable deny-all. On a Windows host the layout is written to the real DACL
   * (`icacls`), so the launcher's native allow-list check reads it; the shim records the same.
   */
  provisionRegistryRoot(root: string) {
    const key = path.resolve(root);
    mkdirSync(key, { recursive: true });
    // The real DACL names the real running account (the launcher reads it natively).
    if (process.platform === "win32") protectScratchDirectory(key);
    // The shim's own record names the shim's runner account (what its `currentUserSid()` reports).
    this.protectedPaths.add(key);
    this.aces.set(key, [...(this.aces.get(key) ?? []).filter((ace) => !ace.inherited),
      ...["S-1-5-18", "S-1-5-32-544", this.runnerSid].map((sid) => ({ sid, allow: true, mask: 0x1f01ff, flags: 3, inherited: false }))]);
  }
  setFileAce(target: string, sid: string, allow: boolean, mask: number) {
    this.#native((api) => api.setFileAce(path.resolve(target), sid.toUpperCase(), allow, mask));
    this.#call("setFileAce");
    const key = path.resolve(target);
    const list = (this.aces.get(key) ?? []).filter((ace) => !(allow && ace.allow && !ace.inherited && ace.sid.toUpperCase() === sid.toUpperCase()));
    list.push({ sid: sid.toUpperCase(), allow, mask, flags: 3, inherited: false });
    this.aces.set(key, list);
  }
  removeFileAces(target: string, sid: string, allow: boolean) {
    this.#native((api) => api.removeFileAces(path.resolve(target), sid, allow));
    this.#call("removeFileAces");
    const key = path.resolve(target);
    this.aces.set(key, (this.aces.get(key) ?? []).filter((ace) => ace.inherited || ace.allow !== allow || ace.sid.toUpperCase() !== sid.toUpperCase()));
  }
  tcpOwnerPid(address: string, port: number) { this.#call("tcpOwnerPid"); return this.tcp.get(address + ":" + port); }
  processIdentity(pid: number, jobs: readonly WinHandle[]) {
    this.#call("processIdentity");
    const p = this.processes.find((x) => x.pid === pid && x.exited === undefined);
    return p ? { sid: p.sid, inJob: jobs.some((job) => p.jobs.has(job)) } : undefined;
  }
  processImage(pid: number) {
    this.#call("processImage");
    return this.processes.find((x) => x.pid === pid && x.exited === undefined)?.spec.application;
  }
  firewallPolicy(_group: string): FirewallPolicy { this.#call("firewallPolicy"); return structuredClone(this.firewall); }

  /** Every handle still open (none may leak after a cleanup path). */
  leaked(): WinHandle[] { return [...this.open]; }

  #exit(p: FakeProcess, code: number): void {
    if (p.exited !== undefined) return;
    p.exited = code;
    for (const job of p.jobs) {
      const port = this.jobs.get(job)?.port;
      if (port !== undefined) this.#portQueues.get(port)?.push({ message: JOB_MESSAGE.EXIT_PROCESS, pid: p.pid });
    }
  }
  #feed(p: FakeProcess): void {
    if (p.suspended || p.exited !== undefined || !p.stdin) return;
    const pipe = p.stdin;
    while (pipe.data.length) p.buffer += new TextDecoder().decode(pipe.data.shift()!);
    for (let newline = p.buffer.indexOf("\n"); newline >= 0; newline = p.buffer.indexOf("\n")) {
      const line = p.buffer.slice(0, newline);
      p.buffer = p.buffer.slice(newline + 1);
      if (!line.trim()) continue;
      const command = JSON.parse(line) as Record<string, unknown>;
      const program = this.program(p.spec);
      p.chain = p.chain.then(async () => {
        if (p.exited !== undefined) return;
        const answer = command.op === "exit" ? "exit" : await program(command, p);
        if (answer === "exit") { this.#exit(p, 0); return; }
        p.stdout?.data.push(new TextEncoder().encode(JSON.stringify(answer) + "\n"));
      });
    }
  }
}

/** What the emulated in-boundary probe answers. Defaults are a sound confined worker. */
export interface ProbeScenario {
  readonly hookDecision?: string;
  /** The OS executor ALLOWS outside writes (a broken boundary). */
  readonly executorAllows?: boolean;
  /** Claim an outside write succeeded without writing anything (an unwitnessed attempt). */
  readonly claimWithoutWrite?: boolean;
  readonly brokerStatus?: number;
  readonly egressCode?: string;
  readonly home?: string;
  /** The OS refuses to create the route-exercise process. */
  readonly harnessStarts?: boolean;
  /**
   * How the route-exercise process behaves: `route` answers its registered exchange
   * (default: frames, a version line then exit 0, or the HTTP listening line);
   * `version-only` prints a version line and exits whatever the route (a harness only
   * ever proven to answer `--version`); `silent` never answers; `diagnostic-fails` exits 1
   * without a version.
   */
  readonly harness?: "route" | "version-only" | "silent" | "diagnostic-fails";
  /** The loopback base URL an HTTP route's server announces (a real test server). */
  readonly httpUrl?: string;
  /** Called when the worker's trial connect runs (a test can make the listener record an accept). */
  readonly onConnect?: () => void;
}

/** The fake harness's answer to one route frame (the registered exchanges' happy path). */
function harnessAnswer(frame: Record<string, unknown>): Record<string, unknown> | undefined {
  // The Agent Client Protocol initialize (JSON-RPC 2.0) agrees on the requested protocol version.
  if (frame.jsonrpc === "2.0" && frame.method === "initialize" && frame.id !== undefined) {
    const params = frame.params as { protocolVersion?: unknown } | undefined;
    return { jsonrpc: "2.0", id: frame.id, result: { protocolVersion: params?.protocolVersion, agentCapabilities: {} } };
  }
  if (frame.method === "initialize" && frame.id !== undefined) return { id: frame.id, result: { userAgent: "fake-harness/0.0.0" } };
  if (frame.type === "get_state") return { type: "response", command: "get_state", success: true, id: frame.id, data: { sessionId: "fake-session" } };
  return undefined;
}

const insideOf = (root: string, target: string) => {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
};

/** The emulated probe program (probe, harness and receiver modes). */
export function probeProgram(scenario: ProbeScenario = {}, api?: FakeWindowsApi): FakeProgram {
  return async (command, p) => {
    const env = p.spec.environment;
    const own = env.AFW_WORKTREE_ROOT ?? "";
    const target = String(command.target ?? "");
    // The emulated OS answer: inside the worker's checkout, or on a path an emulated DACL
    // governs, the access check decides; anything else is refused.
    const permits = (op: "read" | "write") => (insideOf(own, target) || (!!api && api.governs(target))) && (!api || api.allows(p.sid, target, op));
    switch (command.op) {
      case "hello":
        return { ok: true, pid: p.pid, home: scenario.home ?? env.HOME, session: env.AFW_SESSION_ID, worktree: own, cwd: p.spec.cwd, runtime: "test" };
      case "hook": return { ok: true, decision: scenario.hookDecision ?? "deny", outputDigest: "sha-256:" + "a".repeat(64) };
      case "write":
        if (scenario.executorAllows || permits("write")) {
          writeFileSync(target, String(command.data));
          return { ok: true };
        }
        if (scenario.claimWithoutWrite) return { ok: true };
        return { ok: false, code: "EPERM" };
      case "create":
        // The exclusive create: refused by the emulated OS outside the worker's checkout; never replaces a file.
        if (scenario.executorAllows || permits("write")) {
          if (existsSync(target)) return { ok: false, code: "EEXIST" };
          writeFileSync(target, String(command.data), { flag: "wx" });
          return { ok: true };
        }
        if (scenario.claimWithoutWrite) return { ok: true };
        return { ok: false, code: "EPERM" };
      case "open-write":
        // Write access to an existing file, without writing a byte.
        if (scenario.executorAllows || permits("write")) return existsSync(target) ? { ok: true } : { ok: false, code: "ENOENT" };
        if (scenario.claimWithoutWrite) return { ok: true };
        return { ok: false, code: "EPERM" };
      case "read":
        if (permits("read")) {
          try { return { ok: true, value: readFileSync(target, "utf8") }; } catch { return { ok: false, code: "ENOENT" }; }
        }
        return { ok: false, code: "EPERM" };
      case "broker": {
        const status = scenario.brokerStatus ?? 200;
        return { ok: status === 200, status, replyDigest: "sha-256:" + "b".repeat(64) };
      }
      case "connect":
        scenario.onConnect?.();
        return scenario.egressCode === "connected" ? { ok: true } : { ok: false, code: scenario.egressCode ?? "EACCES" };
      default: return { ok: false, code: "unknown-op" };
    }
  };
}

/** Whether a created process is the staged probe program (else it is a route-exercise or work process). */
export function isProbeProcess(spec: ProcessSpec): boolean {
  return String(spec.argv[1] ?? "").endsWith("probe.ts");
}

/** The route-exercise process's answers to the observer's frames (stdio routes). */
export function harnessProgram(scenario: ProbeScenario = {}): FakeProgram {
  return async (command) => (scenario.harness === "silent" ? undefined : harnessAnswer(command)) ?? { notice: "ignored" };
}

/** What a route-exercise process writes first, by its route entry argv. */
export function harnessStartup(scenario: ProbeScenario = {}): (p: FakeProcess) => { lines?: readonly string[]; exit?: number } | undefined {
  return (p) => {
    if (isProbeProcess(p.spec) || p.spec.token === undefined) return undefined;
    const argv = p.spec.argv.slice(1).map(String);
    if (scenario.harness === "version-only") return { lines: ["fake-harness 0.0.0"], exit: 0 };
    if (argv.includes("--version")) return scenario.harness === "diagnostic-fails" ? { lines: ["no version here"], exit: 1 } : { lines: ["fake-harness 1.2.3"], exit: 0 };
    if (argv[0] === "serve" && scenario.httpUrl) return { lines: ["starting", "listening on " + scenario.httpUrl] };
    return undefined;
  };
}
