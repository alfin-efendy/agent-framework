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

/** An opaque kernel handle (process, thread, job, token or pipe end). */
export type WinHandle = bigint;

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

/** One firewall rule of a rule group, as the OS reports it. */
export interface FirewallRule {
  readonly name: string;
  readonly enabled: boolean;
  readonly direction: "inbound" | "outbound" | string;
  readonly action: "allow" | "block" | string;
  /** The rule's local-user SDDL (empty when the rule applies to every user). */
  readonly localUser: string;
  readonly remoteAddresses: readonly string[];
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
  /** Add an explicit allow (replacing this SID's allows) or deny ACE, inheritable to children. */
  setFileAce(path: string, sid: string, allow: boolean, mask: number): void;
  /** Remove every EXPLICIT allow (or deny) ACE of a SID from a path's DACL. */
  removeFileAces(path: string, sid: string, allow: boolean): void;

  // ---- network ownership -----------------------------------------------------
  /** The process owning the established IPv4 TCP connection whose LOCAL end is address:port. */
  tcpOwnerPid(address: string, port: number): number | undefined;
  /** A live process's token user SID, and whether it belongs to any of the given jobs. */
  processIdentity(pid: number, jobs: readonly WinHandle[]): { readonly sid: string; readonly inJob: boolean } | undefined;

  // ---- egress rules ----------------------------------------------------------
  /** The rules of a Windows Firewall rule group (an empty list when the group is absent). */
  firewallRules(group: string): readonly FirewallRule[];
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
});

/** The ACE flags of an inheritable entry (object inherit | container inherit). */
export const ACE_INHERIT = 0x3;

/** The two privileges the cross-principal creation path needs (CreateProcessAsUserW). */
export const CREATION_PRIVILEGES = Object.freeze(["SeAssignPrimaryTokenPrivilege", "SeIncreaseQuotaPrivilege"] as const);

/** The logon right the worker accounts need (batch logon). */
export const BATCH_LOGON_RIGHT = "SeBatchLogonRight";
