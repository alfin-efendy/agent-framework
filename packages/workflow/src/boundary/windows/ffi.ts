// The production `WindowsApi`: Win32 process, Job Object, token, credential, ACL and
// TCP-ownership calls bound through `bun:ffi` (no native dependency, no committed
// binary). Loaded lazily and ONLY on Windows; on any other platform `windowsApi()`
// throws, so a non-Windows host can never reach a native confinement call.
//
// Layouts below are the 64-bit ABI (x64 and arm64 share them). Errors carry only the
// API name and the Windows error code (`WindowsApiError`): never a credential value,
// an account secret or a path.

import { dlopen, ptr, read, toArrayBuffer, type Pointer } from "bun:ffi";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { failWithCleanup, NativeFrame } from "./ffi-guards.ts";
import {
  secretBuffer, windowsCommandLine, windowsEnvironmentBlock, WindowsApiError, WIN_ERROR, JOB_LIMIT, JOB_UI_RESTRICT_ALL,
  type FileAce, type FirewallPolicy, type FirewallRule, type JobAccounting, type JobLimits, type LocalUserInfo, type PipePair, type ProcessSpec,
  type SecretBuffer, type TokenFacts, type WindowsApi, type WinHandle, type JobProcess, logonTypeOfGroups,
  type JobWatchEvent, type PinnedProcessFacts,
} from "./win-api.ts";

const INVALID_HANDLE = 0xffffffffffffffffn;
const CURRENT_PROCESS = 0xffffffffffffffffn;
const ERROR_INSUFFICIENT_BUFFER = 122;
const ERROR_BROKEN_PIPE = 109;
const ERROR_NO_DATA = 232;
const ERROR_PIPE_NOT_CONNECTED = 233;
const ERROR_PIPE_CONNECTED = 535;
const NERR_USER_NOT_FOUND = 2221;
const STATUS_OBJECT_NAME_NOT_FOUND = 0xc0000034;
const PIPE_BUFFER = 64 * 1024;

let loaded: WindowsApi | undefined;

/** The production Windows API (Windows only; throws elsewhere). */
export function windowsApi(): WindowsApi {
  if (process.platform !== "win32") throw new WindowsApiError("platform", 50 /* ERROR_NOT_SUPPORTED */);
  if (process.arch !== "x64" && process.arch !== "arm64") throw new WindowsApiError("architecture", 50);
  return loaded ??= load();
}

/**
 * Parse the active-store firewall query output into a `FirewallPolicy` (pure; the OS
 * query above produces it). A missing or malformed field becomes the most restrictive
 * reading for verification: an empty list (never `any`) and `enabled: false`.
 */
export function parseFirewallPolicy(stdout: string): FirewallPolicy {
  const parsed = JSON.parse(stdout.trim() || "{}") as Record<string, unknown>;
  const list = (value: unknown): string[] => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value])
    .map((item) => String(item).toLowerCase());
  const rows = (value: unknown) => (Array.isArray(value) ? value : value ? [value] : []) as Record<string, unknown>[];
  const rule = (row: Record<string, unknown>): FirewallRule => ({
    name: String(row.name ?? ""), enabled: String(row.enabled).toLowerCase() === "true",
    direction: String(row.direction ?? "").toLowerCase(), action: String(row.action ?? "").toLowerCase(),
    status: String(row.status ?? "").toLowerCase(),
    profiles: String(row.profile ?? "").toLowerCase().split(",").map((p) => p.trim()).filter(Boolean),
    localUser: String(row.localUser ?? ""), overrideBlockRules: String(row.override).toLowerCase() === "true",
    remoteAddresses: list(row.remote), localAddresses: list(row.local), programs: list(row.program), packages: list(row.package),
    services: list(row.service), interfaces: list(row.iface), interfaceTypes: list(row.itype), protocols: list(row.protocol),
    localPorts: list(row.lport), remotePorts: list(row.rport), icmpTypes: list(row.icmp),
  });
  return {
    store: String(parsed.store ?? ""),
    profiles: rows(parsed.profiles).map((p) => ({ name: String(p.name ?? "").toLowerCase(), enabled: String(p.enabled).toLowerCase() === "true" })),
    rules: rows(parsed.rules).filter(Boolean).map(rule),
    overrides: rows(parsed.overrides).filter(Boolean).map(rule),
  };
}

function load(): WindowsApi {
  const { symbols: k } = dlopen("kernel32.dll", {
    GetLastError: { args: [], returns: "u32" },
    CloseHandle: { args: ["u64"], returns: "i32" },
    LocalFree: { args: ["ptr"], returns: "ptr" },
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
    CreateNamedPipeW: { args: ["ptr", "u32", "u32", "u32", "u32", "u32", "u32", "ptr"], returns: "u64" },
    CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "u64"], returns: "u64" },
    ConnectNamedPipe: { args: ["u64", "ptr"], returns: "i32" },
    SetHandleInformation: { args: ["u64", "u32", "u32"], returns: "i32" },
    PeekNamedPipe: { args: ["u64", "ptr", "u32", "ptr", "ptr", "ptr"], returns: "i32" },
    ReadFile: { args: ["u64", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
    WriteFile: { args: ["u64", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
    QueryFullProcessImageNameW: { args: ["u64", "u32", "ptr", "ptr"], returns: "i32" },
    GetProcessTimes: { args: ["u64", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
    CreateIoCompletionPort: { args: ["u64", "u64", "u64", "u32"], returns: "u64" },
    GetQueuedCompletionStatus: { args: ["u64", "ptr", "ptr", "ptr", "u32"], returns: "i32" },
  });
  const { symbols: nt } = dlopen("ntdll.dll", {
    NtQueryInformationProcess: { args: ["u64", "u32", "ptr", "u32", "ptr"], returns: "i32" },
  });
  const { symbols: a } = dlopen("advapi32.dll", {
    OpenProcessToken: { args: ["u64", "u32", "ptr"], returns: "i32" },
    GetTokenInformation: { args: ["u64", "u32", "ptr", "u32", "ptr"], returns: "i32" },
    SetTokenInformation: { args: ["u64", "u32", "ptr", "u32"], returns: "i32" },
    LookupPrivilegeValueW: { args: ["ptr", "ptr", "ptr"], returns: "i32" },
    LookupPrivilegeNameW: { args: ["ptr", "ptr", "ptr", "ptr"], returns: "i32" },
    AdjustTokenPrivileges: { args: ["u64", "i32", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
    LookupAccountNameW: { args: ["ptr", "ptr", "ptr", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
    ConvertSidToStringSidW: { args: ["ptr", "ptr"], returns: "i32" },
    ConvertStringSidToSidW: { args: ["ptr", "ptr"], returns: "i32" },
    ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: ["ptr", "u32", "ptr", "ptr"], returns: "i32" },
    GetSecurityDescriptorDacl: { args: ["ptr", "ptr", "ptr", "ptr"], returns: "i32" },
    GetSecurityDescriptorControl: { args: ["ptr", "ptr", "ptr"], returns: "i32" },
    CredReadW: { args: ["ptr", "u32", "u32", "ptr"], returns: "i32" },
    CredFree: { args: ["ptr"], returns: "void" },
    LogonUserW: { args: ["ptr", "ptr", "ptr", "u32", "u32", "ptr"], returns: "i32" },
    CreateProcessAsUserW: { args: ["u64", "ptr", "ptr", "ptr", "ptr", "i32", "u32", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
    GetNamedSecurityInfoW: { args: ["ptr", "u32", "u32", "ptr", "ptr", "ptr", "ptr", "ptr"], returns: "u32" },
    SetNamedSecurityInfoW: { args: ["ptr", "u32", "u32", "ptr", "ptr", "ptr", "ptr"], returns: "u32" },
    SetEntriesInAclW: { args: ["u32", "ptr", "ptr", "ptr"], returns: "u32" },
    GetAce: { args: ["ptr", "u32", "ptr"], returns: "i32" },
    DeleteAce: { args: ["ptr", "u32"], returns: "i32" },
    LsaOpenPolicy: { args: ["ptr", "ptr", "u32", "ptr"], returns: "u32" },
    LsaEnumerateAccountRights: { args: ["ptr", "ptr", "ptr", "ptr"], returns: "u32" },
    LsaFreeMemory: { args: ["ptr"], returns: "u32" },
    LsaClose: { args: ["ptr"], returns: "u32" },
    LsaNtStatusToWinError: { args: ["u32"], returns: "u32" },
  });
  const { symbols: n } = dlopen("netapi32.dll", {
    NetUserGetInfo: { args: ["ptr", "ptr", "u32", "ptr"], returns: "u32" },
    NetApiBufferFree: { args: ["ptr"], returns: "u32" },
  });
  const { symbols: ip } = dlopen("iphlpapi.dll", {
    GetExtendedTcpTable: { args: ["ptr", "ptr", "i32", "u32", "u32", "u32"], returns: "u32" },
  });
  const { symbols: z } = dlopen("authz.dll", {
    AuthzInitializeResourceManager: { args: ["u32", "ptr", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
    // The LUID identifier (8 bytes) is passed by value in one integer register on x64 and arm64.
    AuthzInitializeContextFromToken: { args: ["u32", "u64", "u64", "ptr", "u64", "ptr", "ptr"], returns: "i32" },
    AuthzAccessCheck: { args: ["u32", "u64", "ptr", "u64", "ptr", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
    AuthzFreeContext: { args: ["u64"], returns: "i32" },
  });

  const wide = (text: string) => Buffer.from(text + "\0", "utf16le");
  const pointerAt = (buffer: Uint8Array | BigUint64Array, offset = 0) => read.ptr(ptr(buffer), offset) as Pointer;
  const fail = (api: string, code = k.GetLastError()): never => { throw new WindowsApiError(api, code); };
  function wideAt(p: Pointer): string {
    let length = 0;
    while (read.u16(p, length * 2) !== 0) {
      if (++length > 32768) fail("wide-string", 13);
    }
    return Buffer.from(toArrayBuffer(p, 0, length * 2)).toString("utf16le");
  }
  function sidString(sid: Pointer): string {
    const out = new Uint8Array(8);
    if (!a.ConvertSidToStringSidW(sid, out)) fail("ConvertSidToStringSidW");
    const text = pointerAt(out);
    try { return wideAt(text); } finally { k.LocalFree(text); }
  }
  function withSid<T>(sid: string, use: (pointer: Pointer) => T): T {
    const out = new Uint8Array(8);
    if (!a.ConvertStringSidToSidW(wide(sid.toUpperCase()), out)) fail("ConvertStringSidToSidW");
    const p = pointerAt(out);
    try { return use(p); } finally { k.LocalFree(p); }
  }
  function tokenInformation(token: WinHandle, cls: number, api: string): Uint8Array {
    const needed = new Uint32Array(1);
    a.GetTokenInformation(token, cls, null, 0, needed);
    if (!needed[0] || needed[0] > 1 << 20) fail(api);
    const info = new Uint8Array(needed[0]!);
    if (!a.GetTokenInformation(token, cls, info, info.length, needed)) fail(api);
    return info;
  }
  function processToken(process: WinHandle, access: number): WinHandle {
    const token = new BigUint64Array(1);
    if (!a.OpenProcessToken(process, access, token)) fail("OpenProcessToken");
    return token[0]!;
  }
  const TOKEN_QUERY = 0x8, TOKEN_ADJUST_PRIVILEGES = 0x20;
  function userSidOfToken(token: WinHandle): string {
    return sidString(pointerAt(tokenInformation(token, 1 /* TokenUser */, "GetTokenInformation")));
  }
  /**
   * TokenUser, TokenGroups, TokenPrivileges and TokenIntegrityLevel of a token opened with
   * TOKEN_QUERY. Every SID points into its own information buffer, read while it is alive.
   */
  function tokenFactsOf(token: WinHandle): TokenFacts {
    const list = (info: Uint8Array, offset: number, stride: number) => {
      const count = new DataView(info.buffer, info.byteOffset, info.byteLength).getUint32(0, true);
      if (offset + count * stride > info.length) fail("GetTokenInformation", 122 /* ERROR_INSUFFICIENT_BUFFER */);
      return Array.from({ length: count }, (_, index) => offset + index * stride);
    };
    const sidIn = (info: Uint8Array, offset: number) => {
      const sid = read.ptr(ptr(info), offset) as Pointer;
      if (!sid) fail("GetTokenInformation", 1337 /* ERROR_INVALID_SID */);
      return sidString(sid);
    };
    const user = tokenInformation(token, 1 /* TokenUser */, "GetTokenInformation");
    const groups = tokenInformation(token, 2 /* TokenGroups */, "GetTokenInformation");
    const privileges = tokenInformation(token, 3 /* TokenPrivileges */, "GetTokenInformation");
    const integrity = tokenInformation(token, 25 /* TokenIntegrityLevel */, "GetTokenInformation");
    const view = (info: Uint8Array) => new DataView(info.buffer, info.byteOffset, info.byteLength);
    // TOKEN_GROUPS: a count, then 16-byte SID_AND_ATTRIBUTES rows from offset 8.
    const groupRows = list(groups, 8, 16).map((at) => ({ sid: sidIn(groups, at), attributes: view(groups).getUint32(at + 8, true) }));
    // The logon type is the logon-category group the Local Security Authority wrote into the
    // token at logon: a mandatory group the token's holder can neither add, remove nor
    // disable, read here through the supervisor's own TOKEN_QUERY handle (for a creation-time
    // read, before the child ever ran). The logon session's record would say the same but
    // needs the caller to own that session or be an administrator, which the runner is not.
    const logonType = logonTypeOfGroups(groupRows);
    if (logonType === undefined) fail("GetTokenInformation", 1347 /* ERROR_INVALID_LOGON_TYPE */);
    return {
      accountSid: sidIn(user, 0),
      groups: groupRows,
      // TOKEN_PRIVILEGES: a count, then 12-byte LUID_AND_ATTRIBUTES rows from offset 4 (the LUID as one 64-bit value).
      privileges: list(privileges, 4, 12).map((at) => ({
        luid: ((BigInt(view(privileges).getUint32(at + 4, true)) << 32n) | BigInt(view(privileges).getUint32(at, true))).toString(16).padStart(16, "0"),
        attributes: view(privileges).getUint32(at + 8, true),
      })),
      integritySid: sidIn(integrity, 0),
      logonType: logonType!,
    };
  }
  function credential<T>(reference: string, use: (cred: Pointer) => T): T | undefined {
    const out = new Uint8Array(8);
    if (!a.CredReadW(wide(reference), 1 /* CRED_TYPE_GENERIC */, 0, out)) {
      const code = k.GetLastError();
      if (code === WIN_ERROR.NOT_FOUND) return undefined;
      fail("CredReadW", code);
    }
    const cred = pointerAt(out);
    try { return use(cred); } finally { a.CredFree(cred); }
  }
  function securityDescriptor(sddl: string): { descriptor: Pointer; dacl: Pointer } {
    const out = new Uint8Array(8);
    if (!a.ConvertStringSecurityDescriptorToSecurityDescriptorW(wide(sddl), 1, out, null)) fail("ConvertStringSecurityDescriptorToSecurityDescriptorW");
    const descriptor = pointerAt(out);
    const present = new Int32Array(1), dacl = new Uint8Array(8), defaulted = new Int32Array(1);
    // The last error is captured BEFORE LocalFree (which may overwrite it); a call that
    // succeeded without a DACL has no meaningful last error and reports ERROR_INVALID_ACL.
    if (!a.GetSecurityDescriptorDacl(descriptor, present, dacl, defaulted)) failWithCleanup("GetSecurityDescriptorDacl", k.GetLastError, () => k.LocalFree(descriptor));
    if (!present[0]) failWithCleanup("GetSecurityDescriptorDacl", k.GetLastError, () => k.LocalFree(descriptor), 1336 /* ERROR_INVALID_ACL */);
    return { descriptor, dacl: pointerAt(dacl) };
  }
  function namedDacl(path: string, information = 4 /* DACL */): { descriptor: Pointer; dacl: Pointer | 0 } {
    const dacl = new Uint8Array(8), descriptor = new Uint8Array(8);
    const status = a.GetNamedSecurityInfoW(wide(path), 1 /* SE_FILE_OBJECT */, information, null, null, dacl, null, descriptor);
    if (status !== 0) fail("GetNamedSecurityInfoW", status);
    return { descriptor: pointerAt(descriptor), dacl: (read.ptr(ptr(dacl), 0) || 0) as Pointer | 0 };
  }
  let resourceManager: bigint | undefined;
  /** One Authz resource manager for the process (no audit, no callbacks). */
  function authzManager(): bigint {
    if (resourceManager !== undefined) return resourceManager;
    const out = new BigUint64Array(1);
    if (!z.AuthzInitializeResourceManager(1 /* AUTHZ_RM_FLAG_NO_AUDIT */, null, null, null, null, out)) fail("AuthzInitializeResourceManager");
    return resourceManager = out[0]!;
  }
  function acesOf(dacl: Pointer): { ace: FileAce; type: number; index: number }[] {
    const count = read.u16(dacl, 4);
    const out: { ace: FileAce; type: number; index: number }[] = [];
    const slot = new Uint8Array(8);
    for (let index = 0; index < count; index++) {
      if (!a.GetAce(dacl, index, slot)) fail("GetAce");
      const entry = pointerAt(slot);
      const type = read.u8(entry, 0), flags = read.u8(entry, 1);
      if (type !== 0 && type !== 1) {
        // Any other entry (a callback or object ACE, ...) is reported, never skipped: every check refuses it.
        out.push({ index, type, ace: { sid: "", allow: false, mask: read.u32(entry, 4), flags: flags & 0x0f, inherited: (flags & 0x10) !== 0, aceType: type } });
        continue;
      }
      out.push({ index, type, ace: { sid: sidString((entry + 8) as Pointer), allow: type === 0, mask: read.u32(entry, 4),
        flags: flags & 0x0f, inherited: (flags & 0x10) !== 0 } });
    }
    return out;
  }
  let ownerSid: string | undefined;
  const currentUserSid = () => ownerSid ??= (() => {
    const token = processToken(CURRENT_PROCESS, TOKEN_QUERY);
    try { return userSidOfToken(token); } finally { k.CloseHandle(token); }
  })();

  const api: WindowsApi = {
    lookupAccount(account) {
      const sidSize = new Uint32Array(1), domainSize = new Uint32Array(1), use = new Uint32Array(1);
      a.LookupAccountNameW(null, wide(account), null, sidSize, null, domainSize, use);
      const first = k.GetLastError();
      if (first === WIN_ERROR.NONE_MAPPED) return undefined;
      if (first !== ERROR_INSUFFICIENT_BUFFER || !sidSize[0]) fail("LookupAccountNameW", first);
      const sid = new Uint8Array(sidSize[0]!), domain = new Uint8Array(Math.max(2, domainSize[0]! * 2));
      if (!a.LookupAccountNameW(null, wide(account), sid, sidSize, domain, domainSize, use)) fail("LookupAccountNameW");
      return { sid: sidString(ptr(sid)), user: use[0] === 1 /* SidTypeUser */ };
    },
    localUser(account) {
      const out = new Uint8Array(8);
      const status = n.NetUserGetInfo(null, wide(account), 1, out);
      if (status === NERR_USER_NOT_FOUND) return undefined;
      if (status !== 0) fail("NetUserGetInfo", status);
      const info = pointerAt(out);
      try {
        const priv = read.u32(info, 20), flags = read.u32(info, 40);
        const privilege: LocalUserInfo["privilege"] = priv === 2 ? "admin" : priv === 1 ? "user" : "guest";
        return { enabled: (flags & 0x2 /* UF_ACCOUNTDISABLE */) === 0 && (flags & 0x10 /* UF_LOCKOUT */) === 0, privilege };
      } finally { n.NetApiBufferFree(info); }
    },
    accountRights(sid) {
      const attributes = new Uint8Array(48);
      const handleOut = new Uint8Array(8);
      const opened = a.LsaOpenPolicy(null, attributes, 0x800 /* POLICY_LOOKUP_NAMES */, handleOut);
      if (opened !== 0) fail("LsaOpenPolicy", a.LsaNtStatusToWinError(opened));
      const policy = pointerAt(handleOut);
      try {
        return withSid(sid, (sidPointer) => {
          const rightsOut = new Uint8Array(8), count = new Uint32Array(1);
          const status = a.LsaEnumerateAccountRights(policy, sidPointer, rightsOut, count);
          if (status === STATUS_OBJECT_NAME_NOT_FOUND) return [];
          if (status !== 0) fail("LsaEnumerateAccountRights", a.LsaNtStatusToWinError(status));
          const rights = pointerAt(rightsOut);
          try {
            const names: string[] = [];
            for (let i = 0; i < count[0]!; i++) {
              const length = read.u16(rights, i * 16), buffer = read.ptr(rights, i * 16 + 8) as Pointer;
              names.push(length ? Buffer.from(toArrayBuffer(buffer, 0, length)).toString("utf16le") : "");
            }
            return names;
          } finally { a.LsaFreeMemory(rights); }
        });
      } finally { a.LsaClose(policy); }
    },
    currentUserSid,
    heldPrivileges() {
      const token = processToken(CURRENT_PROCESS, TOKEN_QUERY);
      try {
        const info = tokenInformation(token, 3 /* TokenPrivileges */, "GetTokenInformation");
        const view = new DataView(info.buffer);
        const names: string[] = [];
        for (let i = 0; i < view.getUint32(0, true); i++) {
          const luid = info.subarray(4 + i * 12, 4 + i * 12 + 8);
          const name = new Uint8Array(256 * 2), size = new Uint32Array([256]);
          if (a.LookupPrivilegeNameW(null, luid, name, size)) names.push(Buffer.from(name.subarray(0, size[0]! * 2)).toString("utf16le"));
        }
        return names;
      } finally { k.CloseHandle(token); }
    },
    enablePrivileges(names) {
      const token = processToken(CURRENT_PROCESS, TOKEN_QUERY | TOKEN_ADJUST_PRIVILEGES);
      try {
        for (const name of names) {
          const privileges = new Uint8Array(16);
          if (!a.LookupPrivilegeValueW(null, wide(name), privileges.subarray(4, 12))) fail("LookupPrivilegeValueW");
          const view = new DataView(privileges.buffer);
          view.setUint32(0, 1, true);
          view.setUint32(12, 2 /* SE_PRIVILEGE_ENABLED */, true);
          if (!a.AdjustTokenPrivileges(token, 0, privileges, 0, null, null)) fail("AdjustTokenPrivileges");
          const code = k.GetLastError();
          if (code === WIN_ERROR.NOT_ALL_ASSIGNED) fail("AdjustTokenPrivileges", WIN_ERROR.PRIVILEGE_NOT_HELD);
        }
      } finally { k.CloseHandle(token); }
    },
    credentialUser(reference) {
      return credential(reference, (cred) => {
        const user = read.ptr(cred, 72) as Pointer;
        return user ? wideAt(user) : "";
      });
    },
    readCredential(reference): SecretBuffer {
      const secret = credential(reference, (cred) => {
        const size = read.u32(cred, 32), blob = read.ptr(cred, 40) as Pointer;
        if (!size || size % 2 !== 0 || !blob || size > 4096) fail("CredReadW", 13 /* ERROR_INVALID_DATA */);
        const native = new Uint8Array(toArrayBuffer(blob, 0, size));
        const copy = new Uint8Array(size + 2);
        copy.set(native);
        native.fill(0); // scrub the store's copy before CredFree
        return secretBuffer(copy);
      });
      if (!secret) fail("CredReadW", WIN_ERROR.NOT_FOUND);
      return secret!;
    },
    logonWorker(account, secret) {
      const token = new BigUint64Array(1);
      if (!a.LogonUserW(wide(account), wide("."), secret.bytes, 4 /* LOGON32_LOGON_BATCH */, 0, token)) fail("LogonUserW");
      return token[0]!;
    },
    tokenUserSid: userSidOfToken,
    openTokenForQuery(process) {
      return processToken(process, TOKEN_QUERY);
    },
    tokenFacts: tokenFactsOf,
    setTokenDefaultAccess(token, sids) {
      if (sids.length === 0 || sids.some((sid) => !/^(S-1-(?:[0-9]+-)+[0-9]+|SY)$/i.test(sid))) fail("SetTokenInformation", 87);
      const { descriptor, dacl } = securityDescriptor("D:" + sids.map((sid) => "(A;;GA;;;" + sid.toUpperCase() + ")").join(""));
      try {
        const info = new BigUint64Array([BigInt(dacl)]);
        if (!a.SetTokenInformation(token, 6 /* TokenDefaultDacl */, info, 8)) fail("SetTokenInformation");
      } finally { k.LocalFree(descriptor); }
    },
    createJob() {
      const job = k.CreateJobObjectW(null, null);
      if (!job) fail("CreateJobObjectW");
      return job;
    },
    configureJob(job, activeProcessLimit) {
      const info = new Uint8Array(144);
      const view = new DataView(info.buffer);
      view.setUint32(16, JOB_LIMIT.KILL_ON_JOB_CLOSE | JOB_LIMIT.DIE_ON_UNHANDLED_EXCEPTION | JOB_LIMIT.ACTIVE_PROCESS, true);
      view.setUint32(40, activeProcessLimit, true);
      if (!k.SetInformationJobObject(job, 9 /* JobObjectExtendedLimitInformation */, info, info.length)) fail("SetInformationJobObject");
    },
    restrictJobUi(job) {
      const info = new Uint32Array([JOB_UI_RESTRICT_ALL]);
      if (!k.SetInformationJobObject(job, 4 /* JobObjectBasicUIRestrictions */, info, 4)) fail("SetInformationJobObject");
    },
    jobLimits(job): JobLimits {
      const info = new Uint8Array(144), ui = new Uint32Array(1);
      if (!k.QueryInformationJobObject(job, 9, info, info.length, null)) fail("QueryInformationJobObject");
      if (!k.QueryInformationJobObject(job, 4, ui, 4, null)) fail("QueryInformationJobObject");
      const view = new DataView(info.buffer);
      return { limitFlags: view.getUint32(16, true), activeProcessLimit: view.getUint32(40, true), uiRestrictions: ui[0]! };
    },
    jobAccounting(job): JobAccounting {
      const info = new Uint8Array(48);
      if (!k.QueryInformationJobObject(job, 1 /* JobObjectBasicAccountingInformation */, info, info.length, null)) fail("QueryInformationJobObject");
      const view = new DataView(info.buffer);
      return { totalProcesses: view.getUint32(36, true), activeProcesses: view.getUint32(40, true), terminatedProcesses: view.getUint32(44, true) };
    },
    assignToJob(job, process) {
      if (!k.AssignProcessToJobObject(job, process)) fail("AssignProcessToJobObject");
    },
    inJob(process, job) {
      const result = new Int32Array(1);
      if (!k.IsProcessInJob(process, job, result)) fail("IsProcessInJob");
      return result[0] !== 0;
    },
    jobProcesses(job): readonly JobProcess[] {
      // JOBOBJECT_BASIC_PROCESS_ID_LIST: two counts, then the process ids (pointer-sized).
      let capacity = 64;
      for (;;) {
        const info = new Uint8Array(8 + capacity * 8);
        if (!k.QueryInformationJobObject(job, 3 /* JobObjectBasicProcessIdList */, info, info.length, null)) {
          const code = k.GetLastError();
          if (code === 234 /* ERROR_MORE_DATA */ && capacity < 65536) { capacity *= 4; continue; }
          fail("QueryInformationJobObject", code);
        }
        const view = new DataView(info.buffer);
        const assigned = view.getUint32(0, true), listed = view.getUint32(4, true);
        if (listed < assigned) { if (capacity < 65536) { capacity *= 4; continue; } fail("QueryInformationJobObject", 234); }
        // Fail closed: EVERY listed id must be read through its own handle, confirmed a live
        // member of this job and timed. One that cannot be opened (its object may deny this
        // supervisor), is no longer a member (it exited and its id was reused) or has exited
        // makes the whole listing unavailable — never a shorter list read as fewer survivors.
        const processes: JobProcess[] = [];
        for (let i = 0; i < listed; i++) {
          const pid = Number(view.getBigUint64(8 + i * 8, true));
          const handle = k.OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, 0, pid);
          if (!handle) fail("OpenProcess");
          try {
            if (!api.inJob(handle, job)) throw new WindowsApiError("IsProcessInJob", 0); // a listed id the job no longer holds
            const code = new Uint32Array(1);
            if (!k.GetExitCodeProcess(handle, code)) fail("GetExitCodeProcess");
            if (code[0] !== 259 /* STILL_ACTIVE */) throw new WindowsApiError("GetExitCodeProcess", 0); // a listed member that has exited
            const creation = new BigUint64Array(1), scratch = new BigUint64Array(3);
            if (!k.GetProcessTimes(handle, creation, scratch.subarray(0, 1), scratch.subarray(1, 2), scratch.subarray(2, 3))) fail("GetProcessTimes");
            processes.push({ pid, creationTime: creation[0]!.toString() });
          } finally { k.CloseHandle(handle); }
        }
        return processes;
      }
    },
    selfInJob() {
      const result = new Int32Array(1);
      if (!k.IsProcessInJob(CURRENT_PROCESS, 0n, result)) fail("IsProcessInJob");
      return result[0] !== 0;
    },
    terminateJob(job, exitCode) {
      if (!k.TerminateJobObject(job, exitCode)) fail("TerminateJobObject");
    },
    createPipe(childReads): PipePair {
      const owner = currentUserSid();
      const name = wide("\\\\.\\pipe\\afw-w-" + randomBytes(16).toString("hex"));
      const { descriptor } = securityDescriptor("O:" + owner + "D:P(A;;GA;;;" + owner + ")");
      try {
        const attributes = new Uint8Array(24);
        const view = new DataView(attributes.buffer);
        view.setUint32(0, attributes.length, true);
        view.setBigUint64(8, BigInt(descriptor), true);
        // Outbound when the child reads, inbound when it writes; one instance, remote clients rejected, nonblocking server end.
        const server = k.CreateNamedPipeW(name, (childReads ? 2 : 1) | 0x80000, 1 | 8, 1, PIPE_BUFFER, PIPE_BUFFER, 0, attributes);
        if (server === INVALID_HANDLE) fail("CreateNamedPipeW");
        let client = INVALID_HANDLE;
        try {
          client = k.CreateFileW(name, childReads ? 0x80000000 : 0x40000000, 0, null, 3 /* OPEN_EXISTING */, 0x110080, 0n);
          if (client === INVALID_HANDLE) fail("CreateFileW");
          if (!k.ConnectNamedPipe(server, null)) {
            const code = k.GetLastError();
            if (code !== ERROR_PIPE_CONNECTED) fail("ConnectNamedPipe", code);
          }
          if (!k.SetHandleInformation(client, 1 /* HANDLE_FLAG_INHERIT */, 1)) fail("SetHandleInformation");
          return { parent: server, child: client };
        } catch (error) {
          if (client !== INVALID_HANDLE) k.CloseHandle(client);
          k.CloseHandle(server);
          throw error;
        }
      } finally { k.LocalFree(descriptor); }
    },
    createProcess(spec: ProcessSpec) {
      const handles = [...new Set(spec.stdio)];
      const size = new BigUint64Array(1);
      k.InitializeProcThreadAttributeList(null, 1, 0, size);
      if (!size[0] || size[0] > 4096n) fail("InitializeProcThreadAttributeList");
      // The attribute list stores the ADDRESS of the handle list, and the startup block the
      // addresses of the desktop name and the attribute list: the frame keeps every one of
      // them reachable until CreateProcess and DeleteProcThreadAttributeList have returned.
      const frame = new NativeFrame();
      const list = frame.hold(new Uint8Array(Number(size[0])));
      if (!k.InitializeProcThreadAttributeList(list, 1, 0, size)) fail("InitializeProcThreadAttributeList");
      try {
        const inherit = frame.hold(new BigUint64Array(handles));
        if (!k.UpdateProcThreadAttribute(list, 0, 0x20002n /* PROC_THREAD_ATTRIBUTE_HANDLE_LIST */, inherit, BigInt(inherit.byteLength), null, null)) {
          fail("UpdateProcThreadAttribute");
        }
        const desktop = wide(""); // a fresh non-interactive window station for the worker's logon session
        const startup = new Uint8Array(112);
        const view = new DataView(startup.buffer);
        view.setUint32(0, startup.length, true);
        view.setBigUint64(16, frame.address(desktop), true);
        view.setUint32(60, 0x100 /* STARTF_USESTDHANDLES */, true);
        view.setBigUint64(80, spec.stdio[0], true);
        view.setBigUint64(88, spec.stdio[1], true);
        view.setBigUint64(96, spec.stdio[2], true);
        view.setBigUint64(104, frame.address(list), true);
        // CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT | CREATE_NEW_PROCESS_GROUP.
        const flags = 0x4 | 0x400 | 0x08000000 | 0x80000 | 0x200 | (spec.breakawayFromParentJob ? 0x01000000 : 0);
        const application = wide(spec.application);
        const commandLine = wide(windowsCommandLine(spec.argv));
        const environment = Buffer.from(windowsEnvironmentBlock(spec.environment), "utf16le");
        const cwd = wide(spec.cwd);
        const info = new Uint8Array(24);
        const ok = spec.token !== undefined
          ? a.CreateProcessAsUserW(spec.token, application, commandLine, null, null, 1, flags, environment, cwd, startup, info)
          : k.CreateProcessW(application, commandLine, null, null, 1, flags, environment, cwd, startup, info);
        if (!ok) fail(spec.token !== undefined ? "CreateProcessAsUserW" : "CreateProcessW");
        const result = new DataView(info.buffer);
        return { process: result.getBigUint64(0, true), thread: result.getBigUint64(8, true), pid: result.getUint32(16, true) };
      } finally {
        k.DeleteProcThreadAttributeList(list);
        frame.release();
      }
    },
    resumeThread(thread) {
      if (k.ResumeThread(thread) === 0xffffffff) fail("ResumeThread");
    },
    terminateProcess(process, exitCode) {
      if (!k.TerminateProcess(process, exitCode)) fail("TerminateProcess");
    },
    exitCode(process) {
      const wait = k.WaitForSingleObject(process, 0);
      if (wait === 258 /* WAIT_TIMEOUT */) return undefined;
      if (wait !== 0) fail("WaitForSingleObject");
      const code = new Uint32Array(1);
      if (!k.GetExitCodeProcess(process, code)) fail("GetExitCodeProcess");
      return code[0]!;
    },
    readPipe(handle, max) {
      const available = new Uint32Array(1);
      if (!k.PeekNamedPipe(handle, null, 0, null, available, null)) {
        const code = k.GetLastError();
        if (code === ERROR_BROKEN_PIPE || code === ERROR_PIPE_NOT_CONNECTED) return "eof";
        fail("PeekNamedPipe", code);
      }
      if (!available[0]) return new Uint8Array(0);
      const buffer = new Uint8Array(Math.min(max, available[0]!));
      const count = new Uint32Array(1);
      if (!k.ReadFile(handle, buffer, buffer.length, count, null)) {
        const code = k.GetLastError();
        if (code === ERROR_BROKEN_PIPE || code === ERROR_PIPE_NOT_CONNECTED) return "eof";
        if (code === ERROR_NO_DATA) return new Uint8Array(0);
        fail("ReadFile", code);
      }
      return buffer.subarray(0, count[0]!);
    },
    writePipe(handle, bytes) {
      const count = new Uint32Array(1);
      if (!k.WriteFile(handle, bytes, Math.min(bytes.length, PIPE_BUFFER), count, null)) {
        const code = k.GetLastError();
        if (code === ERROR_NO_DATA || code === ERROR_BROKEN_PIPE || code === ERROR_PIPE_NOT_CONNECTED) return "closed";
        fail("WriteFile", code);
      }
      return count[0]!;
    },
    closeHandle(handle) {
      if (!k.CloseHandle(handle)) fail("CloseHandle");
    },
    fileAces(path) {
      return api.fileSecurity(path).aces;
    },
    fileSecurity(path) {
      const owner = new Uint8Array(8), daclSlot = new Uint8Array(8), slot = new Uint8Array(8);
      const status = a.GetNamedSecurityInfoW(wide(path), 1 /* SE_FILE_OBJECT */, 1 | 4 /* OWNER | DACL */, owner, null, daclSlot, null, slot);
      if (status !== 0) fail("GetNamedSecurityInfoW", status);
      const descriptor = pointerAt(slot);
      try {
        const dacl = (read.ptr(ptr(daclSlot), 0) || 0) as Pointer | 0;
        const ownerPointer = read.ptr(ptr(owner), 0) as Pointer;
        // The owner points into the descriptor (freed below); a descriptor without one reports none.
        const ownerSid = ownerPointer ? sidString(ownerPointer).toUpperCase() : undefined;
        const control = new Uint16Array(1), revision = new Uint32Array(1);
        if (!a.GetSecurityDescriptorControl(descriptor, control, revision)) fail("GetSecurityDescriptorControl");
        const isProtected = (control[0]! & 0x1000 /* SE_DACL_PROTECTED */) !== 0;
        // A NULL DACL grants everyone everything.
        const aces = !dacl ? [{ sid: "S-1-1-0", allow: true, mask: 0x1f01ff, flags: 0x3, inherited: false }] : acesOf(dacl).map((entry) => entry.ace);
        return { protected: isProtected, aces, ...(ownerSid && { ownerSid }) };
      } finally { k.LocalFree(descriptor); }
    },
    effectiveAccess(path, token) {
      const { descriptor } = namedDacl(path, 1 | 2 | 4 /* OWNER | GROUP | DACL */);
      const frame = new NativeFrame();
      const context = new BigUint64Array(1);
      try {
        if (!z.AuthzInitializeContextFromToken(0, token, authzManager(), null, 0n, null, context)) fail("AuthzInitializeContextFromToken");
        try {
          const request = new Uint8Array(40);
          new DataView(request.buffer).setUint32(0, 0x02000000 /* MAXIMUM_ALLOWED */, true);
          const granted = frame.hold(new Uint32Array(1)), error = frame.hold(new Uint32Array(1));
          const reply = new Uint8Array(32);
          const view = new DataView(reply.buffer);
          view.setUint32(0, 1, true);
          view.setBigUint64(8, frame.address(granted), true);
          view.setBigUint64(24, frame.address(error), true);
          if (!z.AuthzAccessCheck(0, context[0]!, request, 0n, descriptor, null, 0, reply, null)) fail("AuthzAccessCheck");
          return granted[0]! >>> 0;
        } finally { z.AuthzFreeContext(context[0]!); }
      } finally {
        frame.release();
        k.LocalFree(descriptor);
      }
    },
    setFileAce(path, sid, allow, mask) {
      const { descriptor, dacl } = namedDacl(path);
      try {
        withSid(sid, (sidPointer) => {
          const access = new Uint8Array(48);
          const view = new DataView(access.buffer);
          view.setUint32(0, mask, true);
          view.setUint32(4, allow ? 2 /* SET_ACCESS */ : 3 /* DENY_ACCESS */, true);
          view.setUint32(8, 3 /* SUB_CONTAINERS_AND_OBJECTS_INHERIT */, true);
          view.setUint32(28, 0 /* TRUSTEE_IS_SID */, true);
          view.setUint32(32, 1 /* TRUSTEE_IS_USER */, true);
          view.setBigUint64(40, BigInt(sidPointer), true);
          const updated = new Uint8Array(8);
          const merged = a.SetEntriesInAclW(1, access, dacl || null, updated);
          if (merged !== 0) fail("SetEntriesInAclW", merged);
          const acl = pointerAt(updated);
          try {
            const status = a.SetNamedSecurityInfoW(wide(path), 1, 4, null, null, acl, null);
            if (status !== 0) fail("SetNamedSecurityInfoW", status);
          } finally { k.LocalFree(acl); }
        });
      } finally { k.LocalFree(descriptor); }
    },
    removeFileAces(path, sid, allow) {
      const { descriptor, dacl } = namedDacl(path);
      try {
        if (!dacl) return;
        const target = sid.toUpperCase();
        const doomed = acesOf(dacl).filter((entry) => !entry.ace.inherited && entry.ace.allow === allow && entry.ace.sid.toUpperCase() === target);
        if (doomed.length === 0) return;
        for (const entry of doomed.reverse()) if (!a.DeleteAce(dacl, entry.index)) fail("DeleteAce");
        const status = a.SetNamedSecurityInfoW(wide(path), 1, 4, null, null, dacl, null);
        if (status !== 0) fail("SetNamedSecurityInfoW", status);
      } finally { k.LocalFree(descriptor); }
    },
    tcpOwnerPid(address, port) {
      const parts = address.replace(/^::ffff:/i, "").split(".").map(Number);
      if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return undefined;
      for (let attempt = 0; attempt < 4; attempt++) {
        const size = new Uint32Array(1);
        ip.GetExtendedTcpTable(null, size, 0, 2 /* AF_INET */, 4 /* TCP_TABLE_OWNER_PID_CONNECTIONS */, 0);
        if (!size[0]) fail("GetExtendedTcpTable");
        const table = new Uint8Array(size[0]! + 1024);
        size[0] = table.length;
        const status = ip.GetExtendedTcpTable(table, size, 0, 2, 4, 0);
        if (status === ERROR_INSUFFICIENT_BUFFER) continue;
        if (status !== 0) fail("GetExtendedTcpTable", status);
        const view = new DataView(table.buffer);
        const owners = new Set<number>();
        for (let i = 0; i < view.getUint32(0, true); i++) {
          const row = 4 + i * 24;
          const localPort = (table[row + 8]! << 8) | table[row + 9]!;
          if (localPort !== port || view.getUint32(row, true) !== 5 /* ESTABLISHED */) continue;
          if (parts.every((part, j) => table[row + 4 + j] === part)) owners.add(view.getUint32(row + 20, true));
        }
        return owners.size === 1 ? [...owners][0] : undefined;
      }
      return fail("GetExtendedTcpTable", ERROR_INSUFFICIENT_BUFFER);
    },
    processTokenFacts(pid, jobs) {
      const handle = k.OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, 0, pid);
      if (!handle) return undefined;
      try {
        if (!jobs.some((job) => api.inJob(handle, job))) return undefined;
        const token = processToken(handle, TOKEN_QUERY);
        try { return tokenFactsOf(token); } finally { k.CloseHandle(token); }
      } finally { k.CloseHandle(handle); }
    },
    processIdentity(pid, jobs) {
      const handle = k.OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, 0, pid);
      if (!handle) return undefined;
      try {
        const token = processToken(handle, TOKEN_QUERY);
        let sid: string;
        try { sid = userSidOfToken(token); } finally { k.CloseHandle(token); }
        return { sid, inJob: jobs.some((job) => api.inJob(handle, job)) };
      } finally { k.CloseHandle(handle); }
    },
    setProtectedDacl(target, sddl) {
      const { descriptor, dacl } = securityDescriptor(sddl);
      try {
        const status = a.SetNamedSecurityInfoW(wide(target), 1 /* SE_FILE_OBJECT */, 0x4 /* DACL */ | 0x80000000 /* PROTECTED_DACL */, null, null, dacl, null);
        if (status !== 0) fail("SetNamedSecurityInfoW", status);
      } finally { k.LocalFree(descriptor); }
    },
    associateJobPort(job) {
      const port = k.CreateIoCompletionPort(0xFFFFFFFFFFFFFFFFn /* INVALID_HANDLE_VALUE */, 0n, 0n, 1);
      if (!port) fail("CreateIoCompletionPort");
      // JOBOBJECT_ASSOCIATE_COMPLETION_PORT: the completion key, then the port.
      const info = new BigUint64Array([1n, BigInt(port)]);
      if (!k.SetInformationJobObject(job, 7 /* JobObjectAssociateCompletionPortInformation */, info, 16)) {
        const code = k.GetLastError();
        k.CloseHandle(port);
        fail("SetInformationJobObject", code);
      }
      return port;
    },
    nextJobMessage(port, timeoutMs = 0) {
      const message = new Uint32Array(1), key = new BigUint64Array(1), overlapped = new BigUint64Array(1);
      if (!k.GetQueuedCompletionStatus(port, message, key, overlapped, timeoutMs)) {
        const code = k.GetLastError();
        if (code === 258 /* WAIT_TIMEOUT */) return undefined;
        fail("GetQueuedCompletionStatus", code);
      }
      // For a job message the "overlapped" value carries the process id.
      return { message: message[0]!, pid: Number(overlapped[0]!) };
    },
    watchJob(port) {
      const events: JobWatchEvent[] = [];
      const drained: (() => void)[] = [];
      let fatal: string | undefined;
      const worker = new Worker(new URL("./job-watch-worker.ts", import.meta.url).href);
      worker.onmessage = (event: MessageEvent) => {
        const data = event.data as { message?: number; pid?: number; at?: string; handle?: string; facts?: PinnedProcessFacts; error?: string;
          drained?: true; fatal?: string };
        if (data.drained) { for (const wake of drained.splice(0)) wake(); return; }
        if (data.fatal !== undefined) { fatal ??= data.fatal; for (const wake of drained.splice(0)) wake(); return; }
        events.push({ message: data.message!, pid: data.pid!, at: data.at!,
          ...(data.handle !== undefined && data.facts ? { member: { handle: BigInt(data.handle), facts: data.facts } } : {}),
          ...(data.error !== undefined ? { error: data.error } : {}) });
      };
      worker.postMessage({ port: String(port) });
      return {
        take: () => {
          const taken = events.splice(0);
          return fatal !== undefined ? [...taken, { message: 0, pid: 0, at: new Date().toISOString(), error: "the job's completion port failed: " + fatal }] : taken;
        },
        drain: (timeoutMs) => new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), timeoutMs);
          drained.push(() => { clearTimeout(timer); resolve(fatal === undefined); });
          worker.postMessage({ drain: true });
        }),
        close: () => { worker.postMessage({ stop: true }); setTimeout(() => worker.terminate(), 100); },
      };
    },
    openProcessPinned(pid) {
      const handle = k.OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */ | 0x100000 /* SYNCHRONIZE */, 0, pid);
      if (!handle) fail("OpenProcess");
      return handle;
    },
    pinnedProcessFacts(handle) {
      const times = new BigUint64Array(4);
      if (!k.GetProcessTimes(handle, times.subarray(0, 1), times.subarray(1, 2), times.subarray(2, 3), times.subarray(3, 4))) fail("GetProcessTimes");
      const code = new Uint32Array(1);
      if (!k.GetExitCodeProcess(handle, code)) fail("GetExitCodeProcess");
      const exited = code[0] !== 259 /* STILL_ACTIVE */;
      // PROCESS_BASIC_INFORMATION (x64/arm64): the parent id at byte 40.
      const basic = new Uint8Array(48), length = new Uint32Array(1);
      const status = nt.NtQueryInformationProcess(handle, 0 /* ProcessBasicInformation */, basic, basic.length, length);
      if (status !== 0) fail("NtQueryInformationProcess", status >>> 0);
      const parentPid = Number(new DataView(basic.buffer).getBigUint64(40, true));
      const image = new Uint8Array(32768 * 2), size = new Uint32Array([32768]);
      if (!k.QueryFullProcessImageNameW(handle, 0, image, size)) fail("QueryFullProcessImageNameW");
      const token = processToken(handle, TOKEN_QUERY);
      let principal: string;
      try { principal = userSidOfToken(token); } finally { k.CloseHandle(token); }
      // ProcessCommandLineInformation: a UNICODE_STRING whose characters follow it in the same buffer.
      // An unreadable command line is recorded as empty (the member is then not identified by it).
      let commandLine = "";
      for (let capacity = 1024; capacity <= (1 << 20); capacity *= 2) {
        const buffer = new Uint8Array(capacity), returned = new Uint32Array(1);
        const result = nt.NtQueryInformationProcess(handle, 60 /* ProcessCommandLineInformation */, buffer, capacity, returned);
        if ((result >>> 0) === 0xC0000004 /* STATUS_INFO_LENGTH_MISMATCH */) continue;
        if (result !== 0) break;
        const view = new DataView(buffer.buffer);
        const bytes = view.getUint16(0, true);
        const offset = Number(view.getBigUint64(8, true) - BigInt(ptr(buffer)));
        if (offset >= 0 && offset + bytes <= capacity) commandLine = Buffer.from(buffer.subarray(offset, offset + bytes)).toString("utf16le");
        break;
      }
      return {
        creationTime: times[0]!.toString(), parentPid,
        image: Buffer.from(image.subarray(0, size[0]! * 2)).toString("utf16le"), principal, commandLine,
        ...(exited ? { exitTime: times[1]!.toString(), exitCode: code[0]! } : {}),
      };
    },
    pinnedProcessExit(handle) {
      const code = new Uint32Array(1);
      if (!k.GetExitCodeProcess(handle, code)) fail("GetExitCodeProcess");
      if (code[0] === 259 /* STILL_ACTIVE */) return undefined;
      const times = new BigUint64Array(4);
      if (!k.GetProcessTimes(handle, times.subarray(0, 1), times.subarray(1, 2), times.subarray(2, 3), times.subarray(3, 4))) fail("GetProcessTimes");
      return { exitTime: times[1]!.toString(), exitCode: code[0]! };
    },
    processImage(pid) {
      const handle = k.OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, 0, pid);
      if (!handle) return undefined;
      try {
        const buffer = new Uint8Array(32768 * 2), size = new Uint32Array([32768]);
        if (!k.QueryFullProcessImageNameW(handle, 0, buffer, size)) fail("QueryFullProcessImageNameW");
        return Buffer.from(buffer.subarray(0, size[0]! * 2)).toString("utf16le");
      } finally { k.CloseHandle(handle); }
    },
    firewallPolicy(group) {
      // The EFFECTIVE policy: every query reads the active store (the merged policy the OS
      // enforces), each rule with every filter that can narrow its scope, the per-profile
      // firewall state, and every active rule in any group that overrides block rules.
      const script = "$ErrorActionPreference='Stop';" +
        "function Get-AfwList($v){@($v|ForEach-Object{([string]$_).ToLowerInvariant()})};" +
        "function Get-AfwRule($x){$a=$x|Get-NetFirewallAddressFilter;$s=$x|Get-NetFirewallSecurityFilter;$p=$x|Get-NetFirewallApplicationFilter;" +
        "$v=$x|Get-NetFirewallServiceFilter;$i=$x|Get-NetFirewallInterfaceFilter;$t=$x|Get-NetFirewallInterfaceTypeFilter;$o=$x|Get-NetFirewallPortFilter;" +
        "[pscustomobject]@{name=[string]$x.Name;enabled=[string]$x.Enabled;direction=[string]$x.Direction;action=[string]$x.Action;" +
        "status=[string]$x.PrimaryStatus;profile=[string]$x.Profile;localUser=[string]$s.LocalUser;override=[string]$s.OverrideBlockRules;" +
        "remote=(Get-AfwList $a.RemoteAddress);local=(Get-AfwList $a.LocalAddress);program=(Get-AfwList $p.Program);package=(Get-AfwList $p.Package);service=(Get-AfwList $v.Service);" +
        "iface=(Get-AfwList $i.InterfaceAlias);itype=(Get-AfwList $t.InterfaceType);protocol=(Get-AfwList $o.Protocol);lport=(Get-AfwList $o.LocalPort);rport=(Get-AfwList $o.RemotePort);icmp=(Get-AfwList $o.IcmpType)}};" +
        "$f=@(Get-NetFirewallProfile -PolicyStore ActiveStore|ForEach-Object{[pscustomobject]@{name=([string]$_.Name).ToLowerInvariant();enabled=[string]$_.Enabled}});" +
        "$r=@(Get-NetFirewallRule -PolicyStore ActiveStore -Group $env:AFW_RULE_GROUP -ErrorAction SilentlyContinue|ForEach-Object{Get-AfwRule $_});" +
        "$b=@(Get-NetFirewallSecurityFilter -PolicyStore ActiveStore -All|Where-Object{$_.OverrideBlockRules}|Get-NetFirewallRule|ForEach-Object{Get-AfwRule $_});" +
        "[Console]::Write((ConvertTo-Json -InputObject ([pscustomobject]@{store='active';profiles=$f;rules=$r;overrides=$b}) -Depth 6 -Compress))";
      const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
        windowsHide: true, timeout: 60_000, encoding: "utf8",
        env: { SystemRoot: process.env.SystemRoot ?? "", PSModulePath: process.env.PSModulePath ?? "", AFW_RULE_GROUP: group },
      });
      if (result.status !== 0) fail("Get-NetFirewallRule", result.status ?? 1);
      return parseFirewallPolicy(result.stdout ?? "");
    },
  };
  return Object.freeze(api);
}
