// The narrow Windows operating-system seam the confinement backends drive (spec 7.2,
// 12.2, Decision 5; plan phase-1-wave-6-7 section 4, W6-OSB).
//
// Every backend in `boundary/windows/**` talks to the OS ONLY through this interface.
// The production implementation (`ffi.ts`) binds it to the Win32 process, Job Object,
// token, credential, ACL and TCP-table APIs through `bun:ffi`; unit tests inject a
// recording shim from `packages/workflow/test/**` to check call order, handle cleanup
// and failure mapping. Nothing here holds or returns a credential value except the
// zeroable `SecretBuffer`, which the creator wipes immediately after the logon call.
//
// Errors carry only the API name and the numeric Windows error code. They never carry
// an account secret, a credential blob or a machine path.
import type { WindowsInspectedCreationTokenFacts } from "@afw/schemas";

/** An opaque kernel handle (process, thread, job, token or pipe end). */
export type WinHandle = bigint;

/**
 * A token's user, every group with its attributes, every privilege (raw LUID and attributes,
 * disabled ones included), its integrity SID and its SECURITY_LOGON_TYPE: the contract's
 * inspected creation-time token facts (contract round 23 requires the logon type).
 */
export type TokenFacts = WindowsInspectedCreationTokenFacts;

/**
 * The logon-category group SID the Local Security Authority places in every token at logon,
 * and the SECURITY_LOGON_TYPE it stands for. A Remote Desktop token carries both INTERACTIVE
 * and REMOTE INTERACTIVE; any other combination of categories is not a single logon type.
 */
export const LOGON_TYPE_GROUPS: Readonly<Record<string, number>> = Object.freeze({
  "S-1-5-2": 3 /* Network */, "S-1-5-3": 4 /* Batch */, "S-1-5-4": 2 /* Interactive */,
  "S-1-5-6": 5 /* Service */, "S-1-5-14": 10 /* RemoteInteractive */,
});

/**
 * The logon type of a token from its logon-category groups (every listed group counts,
 * whatever its attributes: a category made deny-only is still the logon's category).
 * Undefined when the token carries no category or more than one (other than the Remote
 * Desktop pair), so a reader fails closed rather than guessing.
 */
export function logonTypeOfGroups(groups: readonly { readonly sid: string }[]): number | undefined {
  const categories = [...new Set(groups.map((group) => group.sid.toUpperCase()).filter((sid) => sid in LOGON_TYPE_GROUPS))];
  if (categories.length === 1) return LOGON_TYPE_GROUPS[categories[0]!];
  if (categories.length === 2 && categories.includes("S-1-5-4") && categories.includes("S-1-5-14")) return 10;
  return undefined;
}

/** One live process of a Job Object, with the OS's creation time as its creation identity. */
export interface JobProcess {
  readonly pid: number;
  /** The process creation time the OS reports (a FILETIME, decimal): distinguishes a reused process id. */
  readonly creationTime: string;
}

/** A Job Object's notification on its completion port: the message and the process id it names. */
export interface JobPortMessage {
  readonly message: number;
  readonly pid: number;
}

/** The job messages the harness-turn timeline reads (JOB_OBJECT_MSG_*). */
export const JOB_MESSAGE = Object.freeze({ NEW_PROCESS: 6, EXIT_PROCESS: 7, ABNORMAL_EXIT_PROCESS: 8 });

/** What the observer reads from a process it opened and HOLDS (its handle pins the process id). */
export interface PinnedProcessFacts {
  /** The OS creation time (a FILETIME, decimal). */
  readonly creationTime: string;
  /** The OS exit time and exit code, once the process has exited. */
  readonly exitTime?: string;
  readonly exitCode?: number;
  /** The parent process id the OS records for it. */
  readonly parentPid: number;
  /** The full image path (the observer reduces it to a base name for any record). */
  readonly image: string;
  /** The token user SID. */
  readonly principal: string;
  /** The command line the process was created with. */
  readonly commandLine: string;
}

/** One job message as the watcher thread saw it: a new member arrives opened (its handle held) with its facts, or as a gap. */
export interface JobWatchEvent {
  readonly message: number;
  readonly pid: number;
  /** When the watcher saw it (ISO). */
  readonly at: string;
  readonly member?: { readonly handle: WinHandle; readonly facts: PinnedProcessFacts };
  /** Why a new member could not be opened or read (a gap). */
  readonly error?: string;
}

/** A job's completion port watched on a thread of its own. */
export interface JobWatch {
  /** Every event delivered so far (each once). */
  take(): readonly JobWatchEvent[];
  /** Resolves once every message queued on the port so far was delivered (bounded by `timeoutMs`; false when it was not). */
  drain(timeoutMs: number): Promise<boolean>;
  close(): void;
}

/** A failed Windows call: the API name and the Windows error code, nothing else. */
export class WindowsApiError extends Error {
  constructor(readonly api: string, readonly code: number) {
    super(`${api} failed (Windows error ${code})`);
    this.name = "WindowsApiError";
  }
}

/** The Windows error codes the backends interpret. */
export const WIN_ERROR = Object.freeze({
  ACCESS_DENIED: 5,
  NOT_ENOUGH_QUOTA: 1816,
  LOGON_FAILURE: 1326,
  LOGON_TYPE_NOT_GRANTED: 1385,
  NOT_FOUND: 1168,
  NONE_MAPPED: 1332,
  PRIVILEGE_NOT_HELD: 1314,
  NOT_ALL_ASSIGNED: 1300,
});

/**
 * A credential value read from the runner's OS credential store, as NUL-terminated
 * UTF-16LE bytes. It is never converted to a string, logged, journaled or returned;
 * `wipe()` overwrites it with zeros and is idempotent.
 */
export interface SecretBuffer {
  readonly bytes: Uint8Array;
  wipe(): void;
}

/** Wrap bytes as a secret buffer whose `wipe()` zeroes them. */
export function secretBuffer(bytes: Uint8Array): SecretBuffer {
  return Object.freeze({ bytes, wipe: () => { bytes.fill(0); } });
}

export interface AccountLookup {
  /** The account's security identifier (string form, `S-1-...`). */
  readonly sid: string;
  /** True when the account is a user (not a group, alias or well-known principal). */
  readonly user: boolean;
}

export interface LocalUserInfo {
  readonly enabled: boolean;
  readonly privilege: "guest" | "user" | "admin";
}

/** One access-control entry of a file or directory DACL. */
export interface FileAce {
  readonly sid: string;
  readonly allow: boolean;
  readonly mask: number;
  /** The ACE inheritance flags (object/container inherit, inherit-only, ...). */
  readonly flags: number;
  /** True for an ACE inherited from a parent. */
  readonly inherited: boolean;
  /**
   * Set (to the native ACE type) for an entry that is NOT a plain ACCESS_ALLOWED /
   * ACCESS_DENIED ACE — a callback, object or any other entry. Such an entry carries no
   * plain SID (`sid` is empty) and is reported so that no check silently skips it.
   */
  readonly aceType?: number;
}

export interface JobAccounting {
  readonly totalProcesses: number;
  readonly activeProcesses: number;
  readonly terminatedProcesses: number;
}

export interface JobLimits {
  readonly limitFlags: number;
  readonly activeProcessLimit: number;
  readonly uiRestrictions: number;
}

export interface PipePair {
  /** The supervisor's end (nonblocking; never inheritable). */
  readonly parent: WinHandle;
  /** The child's end (passed to exactly one child through the handle list). */
  readonly child: WinHandle;
}

export interface ProcessSpec {
  /** The worker's primary token; absent ONLY for the same-principal mechanism self-test. */
  readonly token?: WinHandle;
  /** The absolute path of the executable (resolved and digest-pinned by the caller). */
  readonly application: string;
  /** The full argument vector (argv[0] included), quoted by the implementation. */
  readonly argv: readonly string[];
  /** The complete environment block (nothing is inherited from the supervisor). */
  readonly environment: Readonly<Record<string, string>>;
  readonly cwd: string;
  /** stdin, stdout, stderr: the only handles the child inherits. */
  readonly stdio: readonly [WinHandle, WinHandle, WinHandle];
  /** Ask to leave the supervisor's own job so the fresh restricted job can hold the child. */
  readonly breakawayFromParentJob: boolean;
}

export interface CreatedProcess {
  readonly process: WinHandle;
  readonly thread: WinHandle;
  readonly pid: number;
}

/**
 * One firewall rule of the EFFECTIVE policy (the active store), with every filter that
 * narrows its scope. Each list holds the filter's values as the OS reports them
 * (lower-cased); a filter that does not narrow the rule reports `["any"]`.
 */
export interface FirewallRule {
  readonly name: string;
  readonly enabled: boolean;
  readonly direction: "inbound" | "outbound" | string;
  readonly action: "allow" | "block" | string;
  /** The rule's primary status (`ok` when the OS parsed and applies it). */
  readonly status: string;
  /** The profiles the rule applies to (`["any"]`, or a subset of domain, private and public). */
  readonly profiles: readonly string[];
  /** The rule's local-user SDDL (empty when the rule applies to every user). */
  readonly localUser: string;
  /** True for an allow rule that overrides block rules (authenticated bypass). */
  readonly overrideBlockRules: boolean;
  readonly remoteAddresses: readonly string[];
  readonly localAddresses: readonly string[];
  readonly programs: readonly string[];
  /** The AppContainer package filter (empty or `["any"]` for a desktop rule). */
  readonly packages: readonly string[];
  readonly services: readonly string[];
  readonly interfaces: readonly string[];
  readonly interfaceTypes: readonly string[];
  readonly protocols: readonly string[];
  readonly localPorts: readonly string[];
  readonly remotePorts: readonly string[];
  readonly icmpTypes: readonly string[];
}

/** The effective firewall policy one egress verification reads from the active store. */
export interface FirewallPolicy {
  /** Always `active`: the merged policy the OS enforces (never a persistent or GPO store alone). */
  readonly store: "active" | string;
  /** Whether the firewall is enabled for each profile (domain, private, public). */
  readonly profiles: readonly { readonly name: string; readonly enabled: boolean }[];
  /** The rules of the provisioned rule group. */
  readonly rules: readonly FirewallRule[];
  /** Every active rule, in any group, that overrides block rules. */
  readonly overrides: readonly FirewallRule[];
}

/** A path's DACL as the OS reports it, with its protection bit. */
export interface FileSecurity {
  /** True when the DACL is protected (it inherits nothing from its parent). */
  readonly protected: boolean;
  /**
   * The descriptor's owner SID (upper case). Absent only when a reader cannot report it; a check
   * that needs the owner then fails closed.
   */
  readonly ownerSid?: string;
  /** Every ACE in order (inherited ones included). */
  readonly aces: readonly FileAce[];
}

/**
 * The Windows calls the confinement backends need. Each method maps onto one to three
 * Win32 calls and throws `WindowsApiError` on failure.
 */
export interface WindowsApi {
  // ---- accounts, privileges and credentials ----------------------------------
  /** Resolve an account name to its security identifier (undefined when unknown). */
  lookupAccount(account: string): AccountLookup | undefined;
  /** The local user record of an account (undefined when it is not a local user). */
  localUser(account: string): LocalUserInfo | undefined;
  /** The account rights (logon rights) granted to a security identifier. */
  accountRights(sid: string): readonly string[];
  /** The security identifier of the supervisor's own token user. */
  currentUserSid(): string;
  /** The privilege names held (enabled or not) by the supervisor's own token. */
  heldPrivileges(): readonly string[];
  /** Enable held privileges on the supervisor's token; throws when one is not held. */
  enablePrivileges(names: readonly string[]): void;
  /** The user name stored with a credential reference; never touches the secret. */
  credentialUser(reference: string): string | undefined;
  /** Read a credential reference's secret into a zeroable buffer (the caller wipes it). */
  readCredential(reference: string): SecretBuffer;
  /** Log the worker account on (batch logon) and return its primary token. */
  logonWorker(account: string, secret: SecretBuffer): WinHandle;
  /** The security identifier of a token's user. */
  tokenUserSid(token: WinHandle): string;
  /**
   * A TOKEN_QUERY-only handle to a process's primary token. The creator borrows it for the
   * launcher's creation-time inspection of a SUSPENDED child and closes it before resuming.
   */
  openTokenForQuery(process: WinHandle): WinHandle;
  /**
   * A token's facts (user, groups, privileges, integrity level and logon type), read with
   * TOKEN_QUERY. The logon type comes from the token's logon-category group (`logonTypeOfGroups`);
   * a token without exactly one category is refused.
   */
  tokenFacts(token: WinHandle): TokenFacts;
  /** Replace a token's default DACL with full access for exactly these SIDs (worker, SYSTEM, observer). */
  setTokenDefaultAccess(token: WinHandle, sids: readonly string[]): void;

  // ---- job objects -----------------------------------------------------------
  createJob(): WinHandle;
  /** Kill-on-close, die-on-unhandled-exception, the active-process limit; breakaway never allowed. */
  configureJob(job: WinHandle, activeProcessLimit: number): void;
  /** Every basic UI restriction (handles, clipboard, system parameters, desktop, atoms, exit). */
  restrictJobUi(job: WinHandle): void;
  jobLimits(job: WinHandle): JobLimits;
  jobAccounting(job: WinHandle): JobAccounting;
  assignToJob(job: WinHandle, process: WinHandle): void;
  inJob(process: WinHandle, job: WinHandle): boolean;
  /** Whether the supervisor process itself runs inside a job. */
  selfInJob(): boolean;
  terminateJob(job: WinHandle, exitCode: number): void;
  /**
   * The job's own live processes as the OS lists them, each read through its own handle,
   * confirmed still a live member of the job and identified by its creation time. Throws when
   * the OS cannot answer, INCLUDING when any listed process cannot be opened (its object may deny
   * the supervisor), is no longer a member, has exited or cannot be timed: a listing is never
   * shortened, and an empty list always means an observed empty job.
   */
  jobProcesses(job: WinHandle): readonly JobProcess[];
  /**
   * An I/O completion port associated with the job, to be done BEFORE any process is assigned:
   * the OS then posts every member's arrival (with its process id) and exit on it.
   */
  associateJobPort(job: WinHandle): WinHandle;
  /** The next message the job posted on its port, waiting at most `timeoutMs` (default 0: never blocks); undefined when none came. */
  nextJobMessage(port: WinHandle, timeoutMs?: number): JobPortMessage | undefined;
  /**
   * Watch the job's port on a thread of its own: each new member is opened and its facts read the
   * moment the OS reports it (a short-lived member cannot exit unseen); the observer holds the handles.
   */
  watchJob(port: WinHandle): JobWatch;

  // ---- processes and pipes ---------------------------------------------------
  /** An owner-only pipe; `childReads` picks the direction. */
  createPipe(childReads: boolean): PipePair;
  /** Create the process SUSPENDED, inheriting exactly its three stdio handles. */
  createProcess(spec: ProcessSpec): CreatedProcess;
  resumeThread(thread: WinHandle): void;
  terminateProcess(process: WinHandle, exitCode: number): void;
  /** The exit code, or undefined while the process is still running. */
  exitCode(process: WinHandle): number | undefined;
  /** Nonblocking read: bytes (possibly empty) or "eof" once the writer side is closed. */
  readPipe(handle: WinHandle, max: number): Uint8Array | "eof";
  /** Nonblocking write: the byte count accepted (possibly 0) or "closed". */
  writePipe(handle: WinHandle, bytes: Uint8Array): number | "closed";
  closeHandle(handle: WinHandle): void;

  // ---- file DACLs ------------------------------------------------------------
  /** Every ACE of a path's DACL, in order. */
  fileAces(path: string): readonly FileAce[];
  /** A path's DACL with its protection bit (one read). */
  fileSecurity(path: string): FileSecurity;
  /**
   * The access the OS grants a token on a path (an access check for MAXIMUM_ALLOWED
   * over the path's owner, group and DACL): the EFFECTIVE rights, group memberships
   * and ACE order included.
   */
  effectiveAccess(path: string, token: WinHandle): number;
  /** Add an explicit allow (replacing this SID's allows) or deny ACE, inheritable to children. */
  setFileAce(path: string, sid: string, allow: boolean, mask: number): void;
  /** Replace a path's DACL with the given SDDL DACL, protected (it inherits nothing from its parent). */
  setProtectedDacl(path: string, sddl: string): void;
  /** Remove every EXPLICIT allow (or deny) ACE of a SID from a path's DACL. */
  removeFileAces(path: string, sid: string, allow: boolean): void;

  // ---- network ownership -----------------------------------------------------
  /** The process owning the established IPv4 TCP connection whose LOCAL end is address:port. */
  tcpOwnerPid(address: string, port: number): number | undefined;
  /** A live process's token user SID, and whether it belongs to any of the given jobs. */
  processIdentity(pid: number, jobs: readonly WinHandle[]): { readonly sid: string; readonly inJob: boolean } | undefined;
  /**
   * The token facts of a live process as the OBSERVER reads them from the OS (undefined when
   * the process cannot be opened or belongs to none of the given jobs).
   */
  processTokenFacts(pid: number, jobs: readonly WinHandle[]): TokenFacts | undefined;
  /** The full image path of a live process, read from the OS (undefined when it cannot be opened). */
  processImage(pid: number): string | undefined;
  /** Open a process for limited query and synchronize and HOLD the handle (pinning its id); throws when it cannot be opened. */
  openProcessPinned(pid: number): WinHandle;
  /** The facts of a pinned process, read through that handle (throws when any of them cannot be read). */
  pinnedProcessFacts(process: WinHandle): PinnedProcessFacts;
  /** A pinned process's exit time and code once it has exited (undefined while it runs); throws when they cannot be read. */
  pinnedProcessExit(process: WinHandle): { readonly exitTime: string; readonly exitCode: number } | undefined;

  // ---- egress rules ----------------------------------------------------------
  /** The EFFECTIVE (active-store) policy of a Windows Firewall rule group and every block-override rule. */
  firewallPolicy(group: string): FirewallPolicy;
}

// ---- pure helpers shared by the implementation and its tests --------------------

/** Quote one argument by the Windows command-line rules (the inverse of CommandLineToArgvW). */
export function quoteWindowsArgument(arg: string): string {
  if (arg !== "" && !/[\s"]/.test(arg)) return arg;
  let out = "\"";
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === "\\") { backslashes++; continue; }
    if (ch === "\"") { out += "\\".repeat(backslashes * 2 + 1) + "\""; backslashes = 0; continue; }
    out += "\\".repeat(backslashes) + ch;
    backslashes = 0;
  }
  return out + "\\".repeat(backslashes * 2) + "\"";
}

/** The full command line of an argument vector. */
export function windowsCommandLine(argv: readonly string[]): string {
  if (argv.length === 0) throw new Error("a command line needs argv[0]");
  for (const arg of argv) if (arg.includes("\0")) throw new Error("a command-line argument contains NUL");
  return argv.map(quoteWindowsArgument).join(" ");
}

/** A Unicode environment block: `KEY=VALUE` entries sorted case-insensitively, double NUL terminated. */
export function windowsEnvironmentBlock(environment: Readonly<Record<string, string>>): string {
  const keys = Object.keys(environment).sort((a, b) => {
    const x = a.toUpperCase(), y = b.toUpperCase();
    return x < y ? -1 : x > y ? 1 : 0;
  });
  let block = "";
  for (const key of keys) {
    const value = environment[key]!;
    if (!key || key.includes("=") || key.includes("\0") || value.includes("\0")) throw new Error("an invalid environment entry");
    block += key + "=" + value + "\0";
  }
  return block + "\0";
}

// ---- constants the backends and their tests share ------------------------------

export const JOB_LIMIT = Object.freeze({
  ACTIVE_PROCESS: 0x8,
  DIE_ON_UNHANDLED_EXCEPTION: 0x400,
  BREAKAWAY_OK: 0x800,
  SILENT_BREAKAWAY_OK: 0x1000,
  KILL_ON_JOB_CLOSE: 0x2000,
});
/** Every basic UI restriction class. */
export const JOB_UI_RESTRICT_ALL = 0xff;

/** File access masks granted to a worker on its own checkout and profile. */
export const FILE_ACCESS = Object.freeze({
  /** FILE_GENERIC_READ | FILE_GENERIC_EXECUTE. */
  READ_EXECUTE: 0x1200a9,
  /** READ_EXECUTE | FILE_GENERIC_WRITE | DELETE. */
  MODIFY: 0x1301bf,
  /** Every standard and specific file right (the explicit deny). */
  ALL: 0x1f01ff,
  /** The bits that permit any write or delete. */
  WRITE_BITS: 0x00010116,
  /** SYNCHRONIZE: waiting on a handle, which reads or changes nothing. */
  SYNCHRONIZE: 0x00100000,
});

/** The inherit-only ACE flag: the entry is a template for children and does not apply to the object itself. */
export const ACE_INHERIT_ONLY = 0x8;

/** Any access bit other than SYNCHRONIZE (an effective grant of any of these is real access). */
export function grantsAccess(mask: number): boolean {
  return ((mask >>> 0) & ~FILE_ACCESS.SYNCHRONIZE) !== 0;
}

/** The ACE flags of an inheritable entry (object inherit | container inherit). */
export const ACE_INHERIT = 0x3;

/** The two privileges the cross-principal creation path needs (CreateProcessAsUserW). */
export const CREATION_PRIVILEGES = Object.freeze(["SeAssignPrimaryTokenPrivilege", "SeIncreaseQuotaPrivilege"] as const);

/** The logon right the worker accounts need (batch logon). */
export const BATCH_LOGON_RIGHT = "SeBatchLogonRight";
