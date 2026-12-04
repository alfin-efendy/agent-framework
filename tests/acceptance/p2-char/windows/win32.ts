// The Win32 calls the Windows characterization probe and its probe child make, bound
// through `bun:ffi` (no native dependency, no committed binary). Every library is loaded
// lazily on first use and ONLY on Windows, so the offline self-tests import nothing
// native and a sandboxed child loads only the libraries its own operations need.
//
// Layouts are the 64-bit ABI (x64 and arm64 share them). Failures carry the API name and
// the Windows error code only (`Win32Error`), never a path or a token value.

import { dlopen, ptr, read, toArrayBuffer, type Pointer } from "bun:ffi";

export class Win32Error extends Error {
  constructor(readonly api: string, readonly code: number) {
    super(`${api} failed with Windows error ${code}`);
    this.name = "Win32Error";
  }
}

export type Handle = bigint;

export const INVALID_HANDLE = 0xffffffffffffffffn;
export const CURRENT_PROCESS = 0xffffffffffffffffn;
export const HKEY_CURRENT_USER = 0xffffffff80000001n;
export const HKEY_LOCAL_MACHINE = 0xffffffff80000002n;

export const ERROR = {
  SUCCESS: 0,
  FILE_NOT_FOUND: 2,
  ACCESS_DENIED: 5,
  INVALID_HANDLE: 6,
  NO_MORE_ITEMS: 259,
  NO_DATA: 232,
  PIPE_CONNECTED: 535,
  PIPE_LISTENING: 536,
  BAD_IMPERSONATION_LEVEL: 1346,
  INSUFFICIENT_BUFFER: 122,
  ALREADY_EXISTS: 183,
} as const;

/** CreateRestrictedToken flags. */
export const RESTRICT = { DISABLE_MAX_PRIVILEGE: 0x1, SANDBOX_INERT: 0x2, LUA_TOKEN: 0x4, WRITE_RESTRICTED: 0x8 } as const;

/** Well-known SIDs the probe grants or restricts by (never an account of this machine). */
export const WELL_KNOWN = {
  AUTHENTICATED_USERS: "S-1-5-11",
  USERS: "S-1-5-32-545",
  EVERYONE: "S-1-1-0",
  SYSTEM: "S-1-5-18",
  ALL_APPLICATION_PACKAGES: "S-1-15-2-1",
  ALL_RESTRICTED_APPLICATION_PACKAGES: "S-1-15-2-2",
} as const;

const GENERIC_READ = 0x80000000;
const GENERIC_WRITE = 0x40000000;
const FILE_READ_DATA = 0x1;
const FILE_WRITE_DATA = 0x2;
const SYNCHRONIZE = 0x100000;
const OPEN_EXISTING = 3;
const CREATE_NEW = 1;
const FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
const FILE_ATTRIBUTE_NORMAL = 0x80;
const SHARE_ALL = 0x7;

function requireWindows(): void {
  if (process.platform !== "win32") throw new Win32Error("platform", 50 /* ERROR_NOT_SUPPORTED */);
  if (process.arch !== "x64" && process.arch !== "arm64") throw new Win32Error("architecture", 50);
}

function loadKernel32() {
  requireWindows();
  return dlopen("kernel32.dll", {
    GetLastError: { args: [], returns: "u32" },
    CloseHandle: { args: ["u64"], returns: "i32" },
    LocalFree: { args: ["ptr"], returns: "ptr" },
    CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "u64"], returns: "u64" },
    ReadFile: { args: ["u64", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
    WriteFile: { args: ["u64", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
    CreateDirectoryW: { args: ["ptr", "ptr"], returns: "i32" },
    CreateJobObjectW: { args: ["ptr", "ptr"], returns: "u64" },
    SetInformationJobObject: { args: ["u64", "u32", "ptr", "u32"], returns: "i32" },
    QueryInformationJobObject: { args: ["u64", "u32", "ptr", "u32", "ptr"], returns: "i32" },
    AssignProcessToJobObject: { args: ["u64", "u64"], returns: "i32" },
    IsProcessInJob: { args: ["u64", "u64", "ptr"], returns: "i32" },
    TerminateJobObject: { args: ["u64", "u32"], returns: "i32" },
    CreateProcessW: { args: ["ptr", "ptr", "ptr", "ptr", "i32", "u32", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
    ResumeThread: { args: ["u64"], returns: "u32" },
    TerminateProcess: { args: ["u64", "u32"], returns: "i32" },
    GetExitCodeProcess: { args: ["u64", "ptr"], returns: "i32" },
    WaitForSingleObject: { args: ["u64", "u32"], returns: "u32" },
    OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" },
    InitializeProcThreadAttributeList: { args: ["ptr", "u32", "u32", "ptr"], returns: "i32" },
    UpdateProcThreadAttribute: { args: ["ptr", "u32", "u64", "ptr", "u64", "ptr", "ptr"], returns: "i32" },
    DeleteProcThreadAttributeList: { args: ["ptr"], returns: "void" },
    CreatePipe: { args: ["ptr", "ptr", "ptr", "u32"], returns: "i32" },
    CreateNamedPipeW: { args: ["ptr", "u32", "u32", "u32", "u32", "u32", "u32", "ptr"], returns: "u64" },
    ConnectNamedPipe: { args: ["u64", "ptr"], returns: "i32" },
    GetNamedPipeClientProcessId: { args: ["u64", "ptr"], returns: "i32" },
    LoadLibraryW: { args: ["ptr"], returns: "u64" },
    FreeLibrary: { args: ["u64"], returns: "i32" },
    GetCurrentThreadId: { args: [], returns: "u32" },
    GetCurrentProcessId: { args: [], returns: "u32" },
    SetHandleInformation: { args: ["u64", "u32", "u32"], returns: "i32" },
    CreateMutexW: { args: ["ptr", "i32", "ptr"], returns: "u64" },
    GetTempPathW: { args: ["u32", "ptr"], returns: "u32" },
  }).symbols;
}

function loadAdvapi32() {
  requireWindows();
  return dlopen("advapi32.dll", {
    OpenProcessToken: { args: ["u64", "u32", "ptr"], returns: "i32" },
    GetTokenInformation: { args: ["u64", "u32", "ptr", "u32", "ptr"], returns: "i32" },
    SetTokenInformation: { args: ["u64", "u32", "ptr", "u32"], returns: "i32" },
    CreateRestrictedToken: { args: ["u64", "u32", "u32", "ptr", "u32", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
    DuplicateTokenEx: { args: ["u64", "u32", "ptr", "u32", "u32", "ptr"], returns: "i32" },
    ImpersonateLoggedOnUser: { args: ["u64"], returns: "i32" },
    RevertToSelf: { args: [], returns: "i32" },
    ConvertSidToStringSidW: { args: ["ptr", "ptr"], returns: "i32" },
    ConvertStringSidToSidW: { args: ["ptr", "ptr"], returns: "i32" },
    ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: ["ptr", "u32", "ptr", "ptr"], returns: "i32" },
    GetSecurityDescriptorDacl: { args: ["ptr", "ptr", "ptr", "ptr"], returns: "i32" },
    SetNamedSecurityInfoW: { args: ["ptr", "u32", "u32", "ptr", "ptr", "ptr", "ptr"], returns: "u32" },
    LookupPrivilegeNameW: { args: ["ptr", "ptr", "ptr", "ptr"], returns: "i32" },
    CreateProcessAsUserW: { args: ["u64", "ptr", "ptr", "ptr", "ptr", "i32", "u32", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
    FreeSid: { args: ["ptr"], returns: "ptr" },
    RegOpenKeyExW: { args: ["u64", "ptr", "u32", "u32", "ptr"], returns: "i32" },
    RegEnumKeyExW: { args: ["u64", "u32", "ptr", "ptr", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
    RegGetValueW: { args: ["u64", "ptr", "ptr", "u32", "ptr", "ptr", "ptr"], returns: "i32" },
    RegCloseKey: { args: ["u64"], returns: "i32" },
  }).symbols;
}

function loadUser32() {
  requireWindows();
  return dlopen("user32.dll", {
    GetProcessWindowStation: { args: [], returns: "u64" },
    CreateWindowStationW: { args: ["ptr", "u32", "u32", "ptr"], returns: "u64" },
    SetProcessWindowStation: { args: ["u64"], returns: "i32" },
    CreateDesktopW: { args: ["ptr", "ptr", "ptr", "u32", "u32", "ptr"], returns: "u64" },
    CloseDesktop: { args: ["u64"], returns: "i32" },
    CloseWindowStation: { args: ["u64"], returns: "i32" },
    GetThreadDesktop: { args: ["u32"], returns: "u64" },
    GetUserObjectInformationW: { args: ["u64", "i32", "ptr", "u32", "ptr"], returns: "i32" },
  }).symbols;
}

function loadUserenv() {
  requireWindows();
  return dlopen("userenv.dll", {
    CreateAppContainerProfile: { args: ["ptr", "ptr", "ptr", "ptr", "u32", "ptr"], returns: "i32" },
    DeleteAppContainerProfile: { args: ["ptr"], returns: "i32" },
    DeriveAppContainerSidFromAppContainerName: { args: ["ptr", "ptr"], returns: "i32" },
    GetAppContainerFolderPath: { args: ["ptr", "ptr"], returns: "i32" },
  }).symbols;
}

function loadOle32() {
  requireWindows();
  return dlopen("ole32.dll", { CoTaskMemFree: { args: ["ptr"], returns: "void" } }).symbols;
}

function loadHandleApis() {
  requireWindows();
  const nt = dlopen("ntdll.dll", { NtQueryInformationProcess: { args: ["u64", "u32", "ptr", "u32", "ptr"], returns: "i32" } }).symbols;
  const base = dlopen("kernelbase.dll", {
    CompareObjectHandles: { args: ["u64", "u64"], returns: "i32" },
    DeriveCapabilitySidsFromName: { args: ["ptr", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
    DuplicateHandle: { args: ["u64", "u64", "u64", "ptr", "u32", "i32", "u32"], returns: "i32" },
  }).symbols;
  return { nt, base };
}

let kernel32Symbols: ReturnType<typeof loadKernel32> | undefined;
let advapi32Symbols: ReturnType<typeof loadAdvapi32> | undefined;
let user32Symbols: ReturnType<typeof loadUser32> | undefined;
let userenvSymbols: ReturnType<typeof loadUserenv> | undefined;
let ole32Symbols: ReturnType<typeof loadOle32> | undefined;
let handleSymbols: ReturnType<typeof loadHandleApis> | undefined;
const handles = () => (handleSymbols ??= loadHandleApis());
const k32 = () => (kernel32Symbols ??= loadKernel32());
const adv = () => (advapi32Symbols ??= loadAdvapi32());
const u32 = () => (user32Symbols ??= loadUser32());
const uenv = () => (userenvSymbols ??= loadUserenv());
const ole = () => (ole32Symbols ??= loadOle32());

export const lastError = (): number => k32().GetLastError();
const fail = (api: string, code = lastError()): never => {
  throw new Win32Error(api, code);
};

export function wide(text: string): Buffer {
  return Buffer.from(text + "\0", "utf16le");
}

function pointerIn(buffer: Uint8Array, offset = 0): Pointer {
  return read.ptr(ptr(buffer), offset) as Pointer;
}

function wideAt(p: Pointer, maxChars = 32768): string {
  let length = 0;
  while (read.u16(p, length * 2) !== 0) {
    if (++length > maxChars) fail("wide-string", 13);
  }
  return length === 0 ? "" : Buffer.from(toArrayBuffer(p, 0, length * 2)).toString("utf16le");
}

export function closeHandle(handle: Handle): void {
  if (handle !== 0n && handle !== INVALID_HANDLE) k32().CloseHandle(handle);
}

// ---- SIDs and security descriptors -------------------------------------------------

export function sidString(sid: Pointer): string {
  const out = new Uint8Array(8);
  if (!adv().ConvertSidToStringSidW(sid, out)) fail("ConvertSidToStringSidW");
  const text = pointerIn(out);
  try {
    return wideAt(text);
  } finally {
    k32().LocalFree(text);
  }
}

/** Convert each string SID to a native SID for the duration of `use`. */
export function withSids<T>(sids: readonly string[], use: (pointers: readonly Pointer[]) => T): T {
  const pointers: Pointer[] = [];
  try {
    for (const sid of sids) {
      const out = new Uint8Array(8);
      if (!adv().ConvertStringSidToSidW(wide(sid), out)) fail("ConvertStringSidToSidW");
      pointers.push(pointerIn(out));
    }
    return use(pointers);
  } finally {
    for (const pointer of pointers) k32().LocalFree(pointer);
  }
}

/** A self-relative security descriptor parsed from SDDL, kept alive until `free`. */
export interface Descriptor {
  readonly descriptor: Pointer;
  readonly attributes: Uint8Array;
  free(): void;
}

export function descriptorFromSddl(sddl: string, inherit = false): Descriptor {
  const out = new Uint8Array(8);
  if (!adv().ConvertStringSecurityDescriptorToSecurityDescriptorW(wide(sddl), 1, out, null)) fail("ConvertStringSecurityDescriptorToSecurityDescriptorW");
  const descriptor = pointerIn(out);
  const attributes = new Uint8Array(24);
  const view = new DataView(attributes.buffer);
  view.setUint32(0, attributes.length, true);
  view.setBigUint64(8, BigInt(descriptor), true);
  view.setUint32(16, inherit ? 1 : 0, true);
  let freed = false;
  return {
    descriptor,
    attributes,
    free() {
      if (!freed) k32().LocalFree(descriptor);
      freed = true;
    },
  };
}

function daclOf(descriptor: Pointer): Pointer {
  const present = new Int32Array(1), dacl = new Uint8Array(8), defaulted = new Int32Array(1);
  if (!adv().GetSecurityDescriptorDacl(descriptor, present, dacl, defaulted) || !present[0]) fail("GetSecurityDescriptorDacl");
  return pointerIn(dacl);
}

/** Create a new file with an explicit protected DACL and the given content. */
export function createFileWithSddl(path: string, sddl: string, content: string): void {
  const sd = descriptorFromSddl(sddl);
  try {
    const handle = k32().CreateFileW(wide(path), GENERIC_WRITE, 0, sd.attributes, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, 0n);
    if (handle === INVALID_HANDLE) fail("CreateFileW");
    try {
      const bytes = Buffer.from(content, "utf8");
      const written = new Uint32Array(1);
      if (!k32().WriteFile(handle, bytes, bytes.length, written, null) || written[0] !== bytes.length) fail("WriteFile");
    } finally {
      closeHandle(handle);
    }
  } finally {
    sd.free();
  }
}

/** Create a new directory with an explicit protected DACL. */
export function createDirectoryWithSddl(path: string, sddl: string): void {
  const sd = descriptorFromSddl(sddl);
  try {
    if (!k32().CreateDirectoryW(wide(path), sd.attributes)) fail("CreateDirectoryW");
  } finally {
    sd.free();
  }
}

/** Replace the DACL of a probe-owned object with an explicit, protected one. */
export function setProtectedDacl(path: string, sddl: string): void {
  const sd = descriptorFromSddl(sddl);
  try {
    const status = adv().SetNamedSecurityInfoW(wide(path), 1 /* SE_FILE_OBJECT */, 0x4 /* DACL */ | 0x80000000 /* PROTECTED */, null, null, daclOf(sd.descriptor), null);
    if (status !== 0) fail("SetNamedSecurityInfoW", status);
  } finally {
    sd.free();
  }
}

// ---- File operations measured under a mechanism ------------------------------------

export interface OpenOutcome {
  readonly ok: boolean;
  readonly code: number;
  readonly detail?: string;
}

/**
 * Attempt one file operation under the CURRENT thread token and report the OS outcome.
 * `read` also reads the bytes back and compares them with `expect`.
 */
export function attemptFile(path: string, op: "read" | "write" | "create" | "list", expect?: string): OpenOutcome {
  const k = k32();
  const access = op === "read" ? GENERIC_READ : op === "list" ? FILE_READ_DATA | SYNCHRONIZE : op === "write" ? FILE_WRITE_DATA | SYNCHRONIZE : GENERIC_WRITE;
  const disposition = op === "create" ? CREATE_NEW : OPEN_EXISTING;
  const flags = op === "list" ? FILE_FLAG_BACKUP_SEMANTICS : FILE_ATTRIBUTE_NORMAL;
  const handle = k.CreateFileW(wide(path), access, SHARE_ALL, null, disposition, flags, 0n);
  if (handle === INVALID_HANDLE) return { ok: false, code: k.GetLastError() };
  try {
    if (op === "read") {
      const buffer = new Uint8Array(4096), count = new Uint32Array(1);
      if (!k.ReadFile(handle, buffer, buffer.length, count, null)) return { ok: false, code: k.GetLastError(), detail: "open-granted-read-failed" };
      const text = Buffer.from(buffer.subarray(0, count[0]!)).toString("utf8");
      return { ok: true, code: 0, detail: expect === undefined ? "read" : text.startsWith(expect) ? "content-matched" : "content-differs" };
    }
    if (op === "write" || op === "create") {
      const bytes = Buffer.from("afw-char", "utf8"), count = new Uint32Array(1);
      if (!k.WriteFile(handle, bytes, bytes.length, count, null)) return { ok: false, code: k.GetLastError(), detail: "open-granted-write-failed" };
      return { ok: true, code: 0, detail: "written" };
    }
    return { ok: true, code: 0, detail: "opened" };
  } finally {
    closeHandle(handle);
  }
}

// ---- Tokens ------------------------------------------------------------------------

export const TOKEN = {
  ASSIGN_PRIMARY: 0x1,
  DUPLICATE: 0x2,
  IMPERSONATE: 0x4,
  QUERY: 0x8,
  ADJUST_DEFAULT: 0x80,
} as const;

export function openProcessToken(process: Handle, access: number): Handle {
  const out = new BigUint64Array(1);
  if (!adv().OpenProcessToken(process, access, out)) fail("OpenProcessToken");
  return out[0]!;
}

export function tokenInformation(token: Handle, cls: number): Uint8Array {
  const needed = new Uint32Array(1);
  adv().GetTokenInformation(token, cls, null, 0, needed);
  if (!needed[0]) fail("GetTokenInformation");
  const info = new Uint8Array(Math.max(needed[0]!, 8));
  if (!adv().GetTokenInformation(token, cls, info, info.length, needed)) fail("GetTokenInformation");
  return info;
}

export function tokenDword(token: Handle, cls: number): number {
  const info = new Uint32Array(1), needed = new Uint32Array(1);
  if (!adv().GetTokenInformation(token, cls, info, 4, needed)) fail("GetTokenInformation");
  return info[0]!;
}

export interface SidAndAttributes {
  readonly sid: string;
  readonly attributes: number;
}

/** A TOKEN_GROUPS-shaped class (groups, restricted SIDs, capabilities). */
export function tokenGroupList(token: Handle, cls: number): SidAndAttributes[] {
  const info = tokenInformation(token, cls);
  const view = new DataView(info.buffer, info.byteOffset, info.byteLength);
  const count = view.getUint32(0, true);
  const rows: SidAndAttributes[] = [];
  for (let index = 0; index < count; index++) {
    const at = 8 + index * 16;
    rows.push({ sid: sidString(pointerIn(info, at)), attributes: view.getUint32(at + 8, true) });
  }
  return rows;
}

export function tokenUserSid(token: Handle): string {
  return sidString(pointerIn(tokenInformation(token, 1 /* TokenUser */)));
}

export function tokenIntegrityRid(token: Handle): number {
  const sid = sidString(pointerIn(tokenInformation(token, 25 /* TokenIntegrityLevel */)));
  return Number(sid.split("-").pop());
}

export function tokenPrivilegeNames(token: Handle): string[] {
  const info = tokenInformation(token, 3 /* TokenPrivileges */);
  const view = new DataView(info.buffer, info.byteOffset, info.byteLength);
  const names: string[] = [];
  for (let index = 0; index < view.getUint32(0, true); index++) {
    const luid = info.subarray(4 + index * 12, 4 + index * 12 + 8);
    const name = new Uint8Array(256 * 2), size = new Uint32Array([256]);
    if (adv().LookupPrivilegeNameW(null, luid, name, size)) names.push(Buffer.from(name.subarray(0, size[0]! * 2)).toString("utf16le"));
    else names.push("unresolved");
  }
  return names;
}

/** Create a restricted token from `base` (a primary token opened with DUPLICATE|QUERY|ASSIGN_PRIMARY). */
export function createRestrictedToken(base: Handle, flags: number, disable: readonly string[], restrict: readonly string[]): Handle {
  return withSids([...disable, ...restrict], (pointers) => {
    const table = (list: readonly Pointer[]) => {
      const buffer = new Uint8Array(Math.max(16, list.length * 16));
      const view = new DataView(buffer.buffer);
      list.forEach((pointer, index) => view.setBigUint64(index * 16, BigInt(pointer), true));
      return buffer;
    };
    const disabled = table(pointers.slice(0, disable.length));
    const restricted = table(pointers.slice(disable.length));
    const out = new BigUint64Array(1);
    if (!adv().CreateRestrictedToken(base, flags, disable.length, disable.length ? disabled : null, 0, null, restrict.length, restrict.length ? restricted : null, out)) {
      fail("CreateRestrictedToken");
    }
    return out[0]!;
  });
}

/** Set the default DACL objects created under the token receive. */
export function setTokenDefaultDacl(token: Handle, sddl: string): void {
  const sd = descriptorFromSddl(sddl);
  try {
    const info = new BigUint64Array([BigInt(daclOf(sd.descriptor))]);
    if (!adv().SetTokenInformation(token, 6 /* TokenDefaultDacl */, info, 8)) fail("SetTokenInformation");
  } finally {
    sd.free();
  }
}

export function duplicateForImpersonation(token: Handle): Handle {
  const out = new BigUint64Array(1);
  if (!adv().DuplicateTokenEx(token, TOKEN.QUERY | TOKEN.IMPERSONATE | TOKEN.DUPLICATE, null, 2 /* SecurityImpersonation */, 2 /* TokenImpersonation */, out)) {
    fail("DuplicateTokenEx");
  }
  return out[0]!;
}

/**
 * Run `use` on the current thread while it impersonates `token`, then revert. A failed
 * revert is fatal: the probe must never continue under a foreign token.
 */
export function impersonating<T>(token: Handle, use: () => T): { value?: T; code: number } {
  if (!adv().ImpersonateLoggedOnUser(token)) return { code: lastError() };
  try {
    return { value: use(), code: 0 };
  } finally {
    if (!adv().RevertToSelf()) {
      process.stderr.write("RevertToSelf failed; stopping the probe\n");
      process.exit(70);
    }
  }
}

// ---- Jobs --------------------------------------------------------------------------

export const JOB_LIMIT = { KILL_ON_JOB_CLOSE: 0x2000, DIE_ON_UNHANDLED_EXCEPTION: 0x400, BREAKAWAY_OK: 0x800, SILENT_BREAKAWAY_OK: 0x1000 } as const;

export function createJob(limitFlags: number): Handle {
  const job = k32().CreateJobObjectW(null, null);
  if (!job) fail("CreateJobObjectW");
  const info = new Uint8Array(144);
  new DataView(info.buffer).setUint32(16, limitFlags, true);
  if (!k32().SetInformationJobObject(job, 9 /* JobObjectExtendedLimitInformation */, info, info.length)) {
    const code = lastError();
    closeHandle(job);
    fail("SetInformationJobObject", code);
  }
  return job;
}

export function jobLimitFlags(job: Handle): number {
  const info = new Uint8Array(144);
  if (!k32().QueryInformationJobObject(job, 9, info, info.length, null)) fail("QueryInformationJobObject");
  return new DataView(info.buffer).getUint32(16, true);
}

export function jobAccounting(job: Handle): { total: number; active: number; terminated: number } {
  const info = new Uint8Array(48);
  if (!k32().QueryInformationJobObject(job, 1 /* JobObjectBasicAccountingInformation */, info, info.length, null)) fail("QueryInformationJobObject");
  const view = new DataView(info.buffer);
  return { total: view.getUint32(36, true), active: view.getUint32(40, true), terminated: view.getUint32(44, true) };
}

export function assignToJob(job: Handle, process: Handle): void {
  if (!k32().AssignProcessToJobObject(job, process)) fail("AssignProcessToJobObject");
}

export function isProcessInJob(process: Handle, job: Handle): boolean {
  const out = new Int32Array(1);
  if (!k32().IsProcessInJob(process, job, out)) fail("IsProcessInJob");
  return out[0] !== 0;
}

export function terminateJob(job: Handle, exitCode: number): void {
  if (!k32().TerminateJobObject(job, exitCode)) fail("TerminateJobObject");
}

// ---- Processes ---------------------------------------------------------------------

/** Quote one argument by the Windows command-line rules. */
export function quoteArgument(argument: string): string {
  if (argument.length > 0 && !/[\s"]/.test(argument)) return argument;
  let out = '"';
  let backslashes = 0;
  for (const char of argument) {
    if (char === "\\") {
      backslashes++;
      continue;
    }
    if (char === '"') {
      out += "\\".repeat(backslashes * 2 + 1) + '"';
    } else {
      out += "\\".repeat(backslashes) + char;
    }
    backslashes = 0;
  }
  return out + "\\".repeat(backslashes * 2) + '"';
}

export function commandLine(argv: readonly string[]): string {
  return argv.map(quoteArgument).join(" ");
}

/** A Unicode environment block, sorted case-insensitively as the OS requires. */
export function environmentBlock(environment: Readonly<Record<string, string>>): Buffer {
  const keys = Object.keys(environment).sort((a, b) => a.toUpperCase().localeCompare(b.toUpperCase()));
  return Buffer.from(keys.map((key) => `${key}=${environment[key]}\0`).join("") + "\0", "utf16le");
}

export interface ProcessSpec {
  readonly application: string;
  readonly argv: readonly string[];
  /** A literal command line used instead of quoting `argv` (the system shell parses its own syntax). */
  readonly rawCommandLine?: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly cwd: string;
  /** A restricted primary token (CreateProcessAsUserW); absent means the caller's token. */
  readonly token?: Handle;
  /** `winsta\desktop`; absent inherits the parent's desktop. */
  readonly desktop?: string;
  /** Launch as an application container, optionally with named capability SIDs. */
  readonly appContainer?: { readonly sid: string; readonly lessPrivileged: boolean; readonly capabilities?: readonly string[] };
  /** stdin, stdout, stderr: inheritable handles, all in the explicit handle list. */
  readonly stdio: readonly [Handle, Handle, Handle];
  /** Further inheritable handles placed in the explicit handle list. */
  readonly inherit?: readonly Handle[];
}

export interface CreatedProcess {
  readonly process: Handle;
  readonly thread: Handle;
  readonly pid: number;
}

/** Process creation flags shared with Phase 1's creator, plus the container attributes. */
export const CREATE_FLAGS = {
  SUSPENDED: 0x4,
  UNICODE_ENVIRONMENT: 0x400,
  NO_WINDOW: 0x08000000,
  EXTENDED_STARTUPINFO_PRESENT: 0x80000,
  NEW_PROCESS_GROUP: 0x200,
  BREAKAWAY_FROM_JOB: 0x01000000,
} as const;

/** Create a process SUSPENDED with an explicit handle list; returns the OS error code on failure. */
export function createProcess(spec: ProcessSpec): CreatedProcess | { code: number; api: string } {
  const k = k32();
  const attributeCount = 1 + (spec.appContainer ? 1 : 0) + (spec.appContainer?.lessPrivileged ? 1 : 0);
  const size = new BigUint64Array(1);
  k.InitializeProcThreadAttributeList(null, attributeCount, 0, size);
  if (!size[0] || size[0] > 8192n) fail("InitializeProcThreadAttributeList");
  const list = new Uint8Array(Number(size[0]));
  if (!k.InitializeProcThreadAttributeList(list, attributeCount, 0, size)) fail("InitializeProcThreadAttributeList");
  // Every buffer the attribute list or the startup block points into stays referenced
  // from `keep` until CreateProcess and DeleteProcThreadAttributeList have returned.
  const keep: unknown[] = [];
  try {
    const handles = new BigUint64Array([...new Set([...spec.stdio, ...(spec.inherit ?? [])])]);
    keep.push(handles);
    if (!k.UpdateProcThreadAttribute(list, 0, 0x20002n /* HANDLE_LIST */, handles, BigInt(handles.byteLength), null, null)) fail("UpdateProcThreadAttribute");
    const owned: Pointer[] = [];
    const release = () => {
      for (const pointer of owned) k.LocalFree(pointer);
    };
    if (spec.appContainer) {
      const toSid = (text: string) => {
        const out = new Uint8Array(8);
        if (!adv().ConvertStringSidToSidW(wide(text), out)) fail("ConvertStringSidToSidW");
        const pointer = pointerIn(out);
        owned.push(pointer);
        return pointer;
      };
      const sid = toSid(spec.appContainer.sid);
      const named = spec.appContainer.capabilities ?? [];
      const table = new Uint8Array(Math.max(16, named.length * 16));
      named.forEach((capability, index) => {
        const view = new DataView(table.buffer);
        view.setBigUint64(index * 16, BigInt(toSid(capability)), true);
        view.setUint32(index * 16 + 8, 0x4 /* SE_GROUP_ENABLED */, true);
      });
      keep.push(table);
      const capabilities = new Uint8Array(24);
      const capabilityView = new DataView(capabilities.buffer);
      capabilityView.setBigUint64(0, BigInt(sid), true);
      if (named.length) {
        capabilityView.setBigUint64(8, BigInt(ptr(table)), true);
        capabilityView.setUint32(16, named.length, true);
      }
      keep.push(capabilities);
      if (!k.UpdateProcThreadAttribute(list, 0, 0x20009n /* SECURITY_CAPABILITIES */, capabilities, 24n, null, null)) fail("UpdateProcThreadAttribute");
      if (spec.appContainer.lessPrivileged) {
        const policy = new Uint32Array([1 /* PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT */]);
        keep.push(policy);
        if (!k.UpdateProcThreadAttribute(list, 0, 0x2000fn /* ALL_APPLICATION_PACKAGES_POLICY */, policy, 4n, null, null)) fail("UpdateProcThreadAttribute");
      }
    }
    try {
      const startup = new Uint8Array(112);
      const view = new DataView(startup.buffer);
      view.setUint32(0, startup.length, true);
      if (spec.desktop !== undefined) {
        const desktop = wide(spec.desktop);
        keep.push(desktop);
        view.setBigUint64(16, BigInt(ptr(desktop)), true);
      }
      view.setUint32(60, 0x100 /* STARTF_USESTDHANDLES */, true);
      view.setBigUint64(80, spec.stdio[0], true);
      view.setBigUint64(88, spec.stdio[1], true);
      view.setBigUint64(96, spec.stdio[2], true);
      view.setBigUint64(104, BigInt(ptr(list)), true);
      const flags = CREATE_FLAGS.SUSPENDED | CREATE_FLAGS.UNICODE_ENVIRONMENT | CREATE_FLAGS.NO_WINDOW | CREATE_FLAGS.EXTENDED_STARTUPINFO_PRESENT | CREATE_FLAGS.NEW_PROCESS_GROUP;
      const application = wide(spec.application);
      const line = wide(spec.rawCommandLine ?? commandLine(spec.argv));
      const environment = environmentBlock(spec.environment);
      const cwd = wide(spec.cwd);
      const info = new Uint8Array(24);
      keep.push(application, line, environment, cwd, startup, info);
      const ok = spec.token !== undefined
        ? adv().CreateProcessAsUserW(spec.token, application, line, null, null, 1, flags, environment, cwd, startup, info)
        : k.CreateProcessW(application, line, null, null, 1, flags, environment, cwd, startup, info);
      if (!ok) return { code: k.GetLastError(), api: spec.token !== undefined ? "CreateProcessAsUserW" : "CreateProcessW" };
      const result = new DataView(info.buffer);
      return { process: result.getBigUint64(0, true), thread: result.getBigUint64(8, true), pid: result.getUint32(16, true) };
    } finally {
      release();
    }
  } finally {
    k.DeleteProcThreadAttributeList(list);
    keep.length = 0;
  }
}

/** Create a plain child of the CURRENT process (used by the probe child for its grandchild tests). */
export function createPlainProcess(application: string, argv: readonly string[], breakaway: boolean): CreatedProcess | { code: number; api: string } {
  const k = k32();
  const startup = new Uint8Array(104);
  new DataView(startup.buffer).setUint32(0, 104, true);
  const info = new Uint8Array(24);
  const flags = CREATE_FLAGS.NO_WINDOW | CREATE_FLAGS.SUSPENDED | (breakaway ? CREATE_FLAGS.BREAKAWAY_FROM_JOB : 0);
  const app = wide(application), line = wide(commandLine(argv));
  if (!k.CreateProcessW(app, line, null, null, 0, flags, null, null, startup, info)) return { code: k.GetLastError(), api: "CreateProcessW" };
  const view = new DataView(info.buffer);
  return { process: view.getBigUint64(0, true), thread: view.getBigUint64(8, true), pid: view.getUint32(16, true) };
}

/**
 * The handle table of a (suspended) child, compared object by object with `probes`: for
 * each probe, how many of the child's handles refer to the same kernel object. Read from
 * the parent through the creation handle (ProcessHandleInformation), so the child itself
 * never touches a handle value it may not own.
 */
export function childHandleMatches(process: Handle, probes: readonly Handle[]): { total: number; matches: number[]; unduplicable: number } | { code: number } {
  const { nt, base } = handles();
  let size = 4096;
  for (;;) {
    const buffer = new Uint8Array(size), returned = new Uint32Array(1);
    const status = nt.NtQueryInformationProcess(process, 51 /* ProcessHandleInformation */, buffer, size, returned) >>> 0;
    if (status === 0xc0000004 /* STATUS_INFO_LENGTH_MISMATCH */) {
      size = Math.max(size * 2, returned[0]! + 1024);
      if (size > 1 << 22) return { code: status };
      continue;
    }
    if (status !== 0) return { code: status };
    const view = new DataView(buffer.buffer);
    const total = Number(view.getBigUint64(0, true));
    const matches = probes.map(() => 0);
    let unduplicable = 0;
    // PROCESS_HANDLE_SNAPSHOT_INFORMATION: count, reserved, then 40-byte entries whose first field is the handle value.
    for (let index = 0; index < total; index++) {
      const value = view.getBigUint64(16 + index * 40, true);
      const duplicate = new BigUint64Array(1);
      if (!base.DuplicateHandle(process, value, CURRENT_PROCESS, duplicate, 0, 0, 0x2 /* DUPLICATE_SAME_ACCESS */)) {
        unduplicable++;
        continue;
      }
      try {
        probes.forEach((probe, slot) => {
          if (base.CompareObjectHandles(duplicate[0]!, probe)) matches[slot]!++;
        });
      } finally {
        closeHandle(duplicate[0]!);
      }
    }
    return { total, matches, unduplicable };
  }
}

export function resumeThread(thread: Handle): void {
  if (k32().ResumeThread(thread) === 0xffffffff) fail("ResumeThread");
}

export function terminateProcess(process: Handle, exitCode: number): boolean {
  return k32().TerminateProcess(process, exitCode) !== 0;
}

/** The exit code, or `undefined` while the process runs. */
export function exitCodeOf(process: Handle): number | undefined {
  const wait = k32().WaitForSingleObject(process, 0);
  if (wait === 258 /* WAIT_TIMEOUT */) return undefined;
  if (wait !== 0) fail("WaitForSingleObject");
  const code = new Uint32Array(1);
  if (!k32().GetExitCodeProcess(process, code)) fail("GetExitCodeProcess");
  return code[0]!;
}

export function openProcessForQuery(pid: number): Handle {
  const handle = k32().OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */ | SYNCHRONIZE, 0, pid);
  if (!handle) fail("OpenProcess");
  return handle;
}

// ---- Pipes and files handed to a child ---------------------------------------------

/** An anonymous pipe; the end the child uses is inheritable, the parent's end is not. */
export function createPipe(childReads: boolean): { parent: Handle; child: Handle } {
  const attributes = new Uint8Array(24);
  const view = new DataView(attributes.buffer);
  view.setUint32(0, 24, true);
  view.setUint32(16, 1, true);
  const readEnd = new BigUint64Array(1), writeEnd = new BigUint64Array(1);
  if (!k32().CreatePipe(readEnd, writeEnd, attributes, 64 * 1024)) fail("CreatePipe");
  const parent = childReads ? writeEnd[0]! : readEnd[0]!;
  const child = childReads ? readEnd[0]! : writeEnd[0]!;
  if (!k32().SetHandleInformation(parent, 1 /* HANDLE_FLAG_INHERIT */, 0)) fail("SetHandleInformation");
  return { parent, child };
}

/** An inheritable handle to a new file the parent owns (the child writes stdout/stderr here). */
export function createInheritableFile(path: string, sddl: string): Handle {
  const sd = descriptorFromSddl(sddl, true);
  try {
    const handle = k32().CreateFileW(wide(path), GENERIC_WRITE, 0x1 /* FILE_SHARE_READ */, sd.attributes, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, 0n);
    if (handle === INVALID_HANDLE) fail("CreateFileW");
    return handle;
  } finally {
    sd.free();
  }
}

/** An inheritable read handle to an existing file (the decoy for the handle-list test). */
export function openInheritableForRead(path: string): Handle {
  const attributes = new Uint8Array(24);
  const view = new DataView(attributes.buffer);
  view.setUint32(0, 24, true);
  view.setUint32(16, 1, true);
  const handle = k32().CreateFileW(wide(path), GENERIC_READ, SHARE_ALL, attributes, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, 0n);
  if (handle === INVALID_HANDLE) fail("CreateFileW");
  return handle;
}

export function writeHandle(handle: Handle, bytes: Uint8Array): number {
  const count = new Uint32Array(1);
  if (!k32().WriteFile(handle, bytes, bytes.length, count, null)) return -lastError();
  return count[0]!;
}

/** A single-instance, inbound, nonblocking, local-only named pipe with an explicit DACL. */
export function createNamedPipeServer(name: string, sddl: string): Handle {
  const sd = descriptorFromSddl(sddl);
  try {
    const handle = k32().CreateNamedPipeW(wide(name), 0x1 /* INBOUND */ | 0x80000 /* FIRST_PIPE_INSTANCE */, 0x1 /* NOWAIT */ | 0x8 /* REJECT_REMOTE_CLIENTS */, 1, 4096, 4096, 0, sd.attributes);
    if (handle === INVALID_HANDLE) fail("CreateNamedPipeW");
    return handle;
  } finally {
    sd.free();
  }
}

/** Poll a nonblocking pipe server: connected client id and any bytes it sent. */
export function pollNamedPipe(handle: Handle): { connected: boolean; clientPid?: number; bytes: Uint8Array; code: number } {
  const k = k32();
  const connected = k.ConnectNamedPipe(handle, null) !== 0;
  const code = connected ? ERROR.PIPE_CONNECTED : k.GetLastError();
  if (code !== ERROR.PIPE_CONNECTED && code !== ERROR.NO_DATA) return { connected: false, bytes: new Uint8Array(0), code };
  const pid = new Uint32Array(1);
  const clientPid = k.GetNamedPipeClientProcessId(handle, pid) ? pid[0]! : undefined;
  const buffer = new Uint8Array(4096), count = new Uint32Array(1);
  const bytes = k.ReadFile(handle, buffer, buffer.length, count, null) ? buffer.subarray(0, count[0]!) : new Uint8Array(0);
  return { connected: true, ...(clientPid !== undefined ? { clientPid } : {}), bytes, code };
}

// ---- Window stations and desktops --------------------------------------------------

function userObjectName(object: bigint): string | undefined {
  const buffer = new Uint8Array(512), needed = new Uint32Array(1);
  if (!u32().GetUserObjectInformationW(object, 2 /* UOI_NAME */, buffer, buffer.length, needed)) return undefined;
  return Buffer.from(buffer).toString("utf16le").split("\0")[0];
}

/**
 * A window station with one probe-owned desktop, both created with an explicit DACL.
 * A named station needs a right an ordinary user does not hold, so the station is created
 * unnamed (the system names it after the caller's logon session); `stationPreExisted`
 * reports whether that station already existed (then its DACL is not the probe's).
 * Returns `winsta\desktop` for the child's startup block.
 */
export function createProbeDesktop(desktopName: string, sddl: string): { name: string; station: Handle; desktop: Handle; stationPreExisted: boolean } {
  const user = u32();
  const previous = user.GetProcessWindowStation();
  if (!previous) fail("GetProcessWindowStation");
  const sd = descriptorFromSddl(sddl);
  try {
    const station = user.CreateWindowStationW(null, 0, 0xf037f /* WINSTA_ALL_ACCESS | STANDARD_RIGHTS_REQUIRED */, sd.attributes);
    if (!station) fail("CreateWindowStationW");
    const stationPreExisted = lastError() === ERROR.ALREADY_EXISTS;
    const stationName = userObjectName(station);
    if (stationName === undefined) {
      const code = lastError();
      user.CloseWindowStation(station);
      fail("GetUserObjectInformationW", code);
    }
    if (!user.SetProcessWindowStation(station)) {
      const code = lastError();
      user.CloseWindowStation(station);
      fail("SetProcessWindowStation", code);
    }
    let desktop = 0n;
    let code = 0;
    try {
      desktop = user.CreateDesktopW(wide(desktopName), null, null, 0, 0xf01ff /* DESKTOP_ALL | STANDARD_RIGHTS_REQUIRED */, sd.attributes);
      if (!desktop) code = lastError();
    } finally {
      if (!user.SetProcessWindowStation(previous)) {
        process.stderr.write("SetProcessWindowStation restore failed; stopping the probe\n");
        process.exit(70);
      }
    }
    if (!desktop) {
      user.CloseWindowStation(station);
      fail("CreateDesktopW", code);
    }
    return { name: `${stationName}\\${desktopName}`, station, desktop, stationPreExisted };
  } finally {
    sd.free();
  }
}

/** A probe-owned desktop inside the interactive window station (the comparison composition). */
export function createDesktopInCurrentStation(desktopName: string, sddl: string): { name: string; desktop: Handle } {
  const user = u32();
  const sd = descriptorFromSddl(sddl);
  try {
    const desktop = user.CreateDesktopW(wide(desktopName), null, null, 0, 0xf01ff, sd.attributes);
    if (!desktop) fail("CreateDesktopW");
    const station = user.GetProcessWindowStation();
    return { name: `${(station && userObjectName(station)) ?? "WinSta0"}\\${desktopName}`, desktop };
  } finally {
    sd.free();
  }
}

export function closeDesktop(desktop: Handle): boolean {
  return u32().CloseDesktop(desktop) !== 0;
}

export function closeProbeDesktop(handles: { station: Handle; desktop: Handle }): { desktopClosed: boolean; stationClosed: boolean } {
  const user = u32();
  const desktopClosed = user.CloseDesktop(handles.desktop) !== 0;
  const stationClosed = user.CloseWindowStation(handles.station) !== 0;
  return { desktopClosed, stationClosed };
}

/** The `winsta\desktop` name of the calling thread's desktop. */
export function currentDesktopName(): { ok: boolean; code: number; name?: string } {
  const user = u32();
  const name = (object: bigint): string | undefined => {
    const buffer = new Uint8Array(512), needed = new Uint32Array(1);
    if (!user.GetUserObjectInformationW(object, 2 /* UOI_NAME */, buffer, buffer.length, needed)) return undefined;
    return Buffer.from(buffer).toString("utf16le").split("\0")[0];
  };
  const desktop = user.GetThreadDesktop(k32().GetCurrentThreadId());
  if (!desktop) return { ok: false, code: lastError() };
  const station = user.GetProcessWindowStation();
  const desktopName = name(desktop);
  if (desktopName === undefined) return { ok: false, code: lastError() };
  const stationName = station ? name(station) : undefined;
  return { ok: true, code: 0, name: `${stationName ?? "?"}\\${desktopName}` };
}

// ---- Application containers --------------------------------------------------------

/** HRESULT outcome of a container-profile call, unsigned. */
export interface HResult {
  readonly hr: number;
}

export function createAppContainerProfile(name: string, displayName: string, description: string): { hr: number; sid?: string } {
  const out = new Uint8Array(8);
  const hr = uenv().CreateAppContainerProfile(wide(name), wide(displayName), wide(description), null, 0, out) >>> 0;
  if (hr !== 0) return { hr };
  const sid = pointerIn(out);
  try {
    return { hr, sid: sidString(sid) };
  } finally {
    adv().FreeSid(sid);
  }
}

/** The capability SID of a named capability (for example `registryRead`). */
export function capabilitySid(name: string): { sid?: string; code: number } {
  const groups = new Uint8Array(8), groupCount = new Uint32Array(1), sids = new Uint8Array(8), sidCount = new Uint32Array(1);
  if (!handles().base.DeriveCapabilitySidsFromName(wide(name), groups, groupCount, sids, sidCount)) return { code: lastError() };
  const free = (array: Pointer, count: number) => {
    for (let index = 0; index < count; index++) k32().LocalFree(read.ptr(array, index * 8) as Pointer);
    if (array) k32().LocalFree(array);
  };
  const groupArray = pointerIn(groups), sidArray = pointerIn(sids);
  try {
    if (!sidCount[0]) return { code: 1168 /* ERROR_NOT_FOUND */ };
    return { sid: sidString(read.ptr(sidArray, 0) as Pointer), code: 0 };
  } finally {
    free(groupArray, groupCount[0]!);
    free(sidArray, sidCount[0]!);
  }
}

export function deleteAppContainerProfile(name: string): HResult {
  return { hr: uenv().DeleteAppContainerProfile(wide(name)) >>> 0 };
}

export function deriveAppContainerSid(name: string): { hr: number; sid?: string } {
  const out = new Uint8Array(8);
  const hr = uenv().DeriveAppContainerSidFromAppContainerName(wide(name), out) >>> 0;
  if (hr !== 0) return { hr };
  const sid = pointerIn(out);
  try {
    return { hr, sid: sidString(sid) };
  } finally {
    adv().FreeSid(sid);
  }
}

export function appContainerFolder(sid: string): { hr: number; path?: string } {
  const out = new Uint8Array(8);
  const hr = uenv().GetAppContainerFolderPath(wide(sid), out) >>> 0;
  if (hr !== 0) return { hr };
  const text = pointerIn(out);
  try {
    return { hr, path: wideAt(text) };
  } finally {
    ole().CoTaskMemFree(text);
  }
}

// ---- Registry (read only) ----------------------------------------------------------

export function openRegistryKey(root: bigint, subKey: string): { key?: bigint; code: number } {
  const out = new BigUint64Array(1);
  const code = adv().RegOpenKeyExW(root, wide(subKey), 0, 0x20019 /* KEY_READ */, out);
  return code === 0 ? { key: out[0]!, code } : { code };
}

export function closeRegistryKey(key: bigint): void {
  adv().RegCloseKey(key);
}

export function registrySubkeys(key: bigint): string[] {
  const names: string[] = [];
  for (let index = 0; index < 100000; index++) {
    const name = new Uint8Array(512), length = new Uint32Array([256]);
    const code = adv().RegEnumKeyExW(key, index, name, length, null, null, null, null);
    if (code === ERROR.NO_MORE_ITEMS) break;
    if (code !== 0) fail("RegEnumKeyExW", code);
    names.push(Buffer.from(name.subarray(0, length[0]! * 2)).toString("utf16le"));
  }
  return names;
}

/** A REG_SZ or REG_DWORD value as text, or `undefined` when absent. */
export function registryValue(root: bigint, subKey: string, value: string): string | undefined {
  const type = new Uint32Array(1), size = new Uint32Array([4096]);
  const data = new Uint8Array(4096);
  const code = adv().RegGetValueW(root, wide(subKey), wide(value), 0x2 /* RRF_RT_REG_SZ */ | 0x10 /* RRF_RT_REG_DWORD */, type, data, size);
  if (code !== 0) return undefined;
  if (type[0] === 4 /* REG_DWORD */) return String(new DataView(data.buffer).getUint32(0, true));
  return Buffer.from(data.subarray(0, size[0]!)).toString("utf16le").split("\0")[0];
}

// ---- Small helpers for the probe child ---------------------------------------------

/** Open an existing path (a file or a named pipe) for writing and write `text` to it. */
export function writeToExisting(path: string, text: string): OpenOutcome {
  const k = k32();
  const handle = k.CreateFileW(wide(path), GENERIC_WRITE, 0, null, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, 0n);
  if (handle === INVALID_HANDLE) return { ok: false, code: k.GetLastError() };
  try {
    const bytes = Buffer.from(text, "utf8"), count = new Uint32Array(1);
    if (!k.WriteFile(handle, bytes, bytes.length, count, null)) return { ok: false, code: k.GetLastError(), detail: "open-granted-write-failed" };
    return { ok: true, code: 0, detail: "written" };
  } finally {
    closeHandle(handle);
  }
}

export function loadLibrary(name: string): OpenOutcome {
  const module = k32().LoadLibraryW(wide(name));
  if (!module) return { ok: false, code: lastError() };
  k32().FreeLibrary(module);
  return { ok: true, code: 0 };
}

export function createLocalMutex(name: string): OpenOutcome {
  const handle = k32().CreateMutexW(null, 0, wide(name));
  if (!handle) return { ok: false, code: lastError() };
  closeHandle(handle);
  return { ok: true, code: 0 };
}

export function tempPath(): string {
  const buffer = new Uint8Array(1024);
  const length = k32().GetTempPathW(512, buffer);
  return Buffer.from(buffer.subarray(0, length * 2)).toString("utf16le");
}

export function processInAnyJob(): OpenOutcome & { inJob?: boolean } {
  const out = new Int32Array(1);
  if (!k32().IsProcessInJob(CURRENT_PROCESS, 0n, out)) return { ok: false, code: lastError() };
  return { ok: true, code: 0, inJob: out[0] !== 0 };
}

export function currentProcessId(): number {
  return k32().GetCurrentProcessId();
}
