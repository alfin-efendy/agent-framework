// The OS records that attribute a harness turn's denials (Round D, decisions D3 and D4): the
// security log's access-check records (event 4656, File System auditing) and the Filtering
// Platform's blocked-connection records (event 5157), with the effective audit policy of those
// two subcategories. The framework NEVER enables the policy (decision D4): enabling it is an
// operator step; this module only READS the policy, reads the log, and sets audit entries on its
// own scratch targets (which needs the account's right to manage the security log, an operator
// grant of `os.denial-audit`).
//
// The native source is branded by a module-private set: the production composition accepts no
// other source, so a test double (which the offline proof uses) can never reach a real record.

import { createHash } from "node:crypto";
import { dlopen, read, toArrayBuffer, type Pointer } from "bun:ffi";

/** The turn-only provisioning item (decision D4, a separate list from the runner items). */
export const DENIAL_AUDIT_ITEM = "os.denial-audit";
/** What an operator does to provide it (never done by the framework). */
export const DENIAL_AUDIT_REMEDIATION =
  "enable the audit subcategories File System (success and failure) and Filtering Platform Connection (failure) with auditpol, " +
  "and grant the supervisor account the \"Manage auditing and security log\" right (SeSecurityPrivilege); the framework never changes audit policy";

/** The effective audit policy of the two subcategories a harness turn's attribution needs. */
export interface AuditPolicyState {
  readonly fileSystem: { readonly success: boolean; readonly failure: boolean };
  readonly filteringPlatformConnection: { readonly success: boolean; readonly failure: boolean };
}

/** One OS record as the observer read it from the security log. */
export interface AuditEvent {
  readonly eventId: 4656 | 5157;
  readonly recordId: string;
  /** The record's system time (ISO). */
  readonly timeCreated: string;
  /** The process that asked (4656) or whose connection was blocked (5157). */
  readonly processId: number;
  /** The access check's subject (4656 only). */
  readonly subjectSid?: string;
  /** The object the access was asked for (4656: a file path). */
  readonly objectName?: string;
  /** The access mask asked for (4656). */
  readonly accessMask?: number;
  /** Audit failure (refused) or audit success (granted), from the record's keywords. */
  readonly outcome: "failure" | "success";
  /** 5157: the destination address and port of the blocked connection, and the blocking filter. */
  readonly destination?: string;
  readonly filter?: string;
  /** The digest of the record exactly as it was read. */
  readonly digest: string;
}

/** A source of the OS records and the policy (the native one, or a test double). */
export interface DenialAuditSource {
  /** The effective policy of the two subcategories, read now (throws when it cannot be read). */
  policy(): AuditPolicyState;
  /** Audit every write, create and delete right on the targets for Everyone (success and failure); returns the restore. */
  auditTargets(paths: readonly string[]): () => void;
  /** Every 4656 and 5157 record whose time lies in the window (throws when the log cannot be read). */
  read(window: { readonly from: string; readonly to: string }): readonly AuditEvent[];
}

const NATIVE = new WeakSet<object>();
/** Whether a source is the native one (the production composition accepts no other). */
export function isNativeDenialAudit(source: unknown): boolean {
  return typeof source === "object" && source !== null && NATIVE.has(source);
}

/** Whether the policy carries what a turn's attribution needs. */
export function auditPolicySufficient(state: AuditPolicyState): boolean {
  return state.fileSystem.success && state.fileSystem.failure && state.filteringPlatformConnection.failure;
}

/** The digest the record binds before and after a turn. */
export function auditPolicyDigest(state: AuditPolicyState): string {
  return "sha-256:" + createHash("sha256").update(JSON.stringify({
    fileSystem: [state.fileSystem.success, state.fileSystem.failure],
    filteringPlatformConnection: [state.filteringPlatformConnection.success, state.filteringPlatformConnection.failure],
  })).digest("hex");
}

// ---- the record parser (pure; the native reader renders each record as XML) -------------------

const decode = (value: string) => value.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&apos;/g, "'").replace(/&amp;/g, "&");
const KEYWORD_SUCCESS = 0x0020000000000000n;
const KEYWORD_FAILURE = 0x0010000000000000n;

/** One rendered record (Event XML) as an `AuditEvent`, or undefined when it is not a well-formed 4656/5157 record. */
export function parseAuditEventXml(xml: string): AuditEvent | undefined {
  if (typeof xml !== "string") return undefined;
  const system = /<System>([\s\S]*?)<\/System>/.exec(xml)?.[1];
  if (!system) return undefined;
  const eventId = Number(/<EventID(?:\s[^>]*)?>(\d+)<\/EventID>/.exec(system)?.[1]);
  if (eventId !== 4656 && eventId !== 5157) return undefined;
  const recordId = /<EventRecordID>(\d+)<\/EventRecordID>/.exec(system)?.[1];
  const time = /<TimeCreated\s+SystemTime=['"]([^'"]+)['"]/.exec(system)?.[1];
  const keywords = /<Keywords>(0x[0-9a-fA-F]+)<\/Keywords>/.exec(system)?.[1];
  if (!recordId || !time || !Number.isFinite(Date.parse(time)) || !keywords) return undefined;
  const bits = BigInt(keywords);
  const outcome = (bits & KEYWORD_FAILURE) !== 0n ? "failure" : (bits & KEYWORD_SUCCESS) !== 0n ? "success" : undefined;
  if (!outcome) return undefined;
  const data = new Map<string, string>();
  for (const match of xml.matchAll(/<Data\s+Name=['"]([A-Za-z]+)['"]\s*(?:\/>|>([\s\S]*?)<\/Data>)/g)) data.set(match[1]!, decode(match[2] ?? ""));
  const digest = "sha-256:" + createHash("sha256").update(xml).digest("hex");
  const base = { recordId, timeCreated: new Date(Date.parse(time)).toISOString(), outcome, digest } as const;
  if (eventId === 4656) {
    const pid = Number.parseInt(data.get("ProcessId") ?? "", 16);
    const mask = Number.parseInt(data.get("AccessMask") ?? "", 16);
    const subject = data.get("SubjectUserSid");
    const object = data.get("ObjectName");
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(mask) || !subject || !object) return undefined;
    return { eventId, ...base, processId: pid, subjectSid: subject, objectName: object, accessMask: mask };
  }
  const pid = Number(data.get("ProcessID"));
  const address = data.get("DestAddress"), port = data.get("DestPort");
  if (!Number.isSafeInteger(pid) || pid <= 0 || !address || !port || !/^\d{1,5}$/.test(port)) return undefined;
  return { eventId, ...base, processId: pid, destination: (address.includes(":") ? `[${address}]` : address) + ":" + port, filter: data.get("FilterRTID") ?? "" };
}

// ---- the native source ------------------------------------------------------------------

/** The two subcategory GUIDs (File System; Filtering Platform Connection), as 16-byte GUID structures. */
const SUBCATEGORIES = [
  [0x0cce921d, 0x69ae, 0x11d9, [0xbe, 0xd3, 0x50, 0x50, 0x54, 0x50, 0x30, 0x30]],
  [0x0cce9226, 0x69ae, 0x11d9, [0xbe, 0xd3, 0x50, 0x50, 0x54, 0x50, 0x30, 0x30]],
] as const;
const AUDIT_WRITE_RIGHTS = 0x2 /* FILE_WRITE_DATA / FILE_ADD_FILE */ | 0x4 /* FILE_APPEND_DATA / FILE_ADD_SUBDIRECTORY */ | 0x10 /* FILE_WRITE_EA */ |
  0x100 /* FILE_WRITE_ATTRIBUTES */ | 0x10000 /* DELETE */ | 0x40000 /* WRITE_DAC */ | 0x80000 /* WRITE_OWNER */;

class NativeAuditError extends Error {
  constructor(readonly api: string, readonly code: number) {
    super(`${api} failed (Windows error ${code})`);
    this.name = "NativeAuditError";
  }
}

/** One object's system access list as read before the observer's entry: its bytes (null: none) and whether it is protected. */
export interface SaclSnapshot { readonly acl: Uint8Array | null; readonly protected: boolean }
/** The access-list seam the audit entries go through (native: GetNamedSecurityInfoW / SetNamedSecurityInfoW). */
export interface SaclPort {
  read(target: string): SaclSnapshot;
  write(target: string, sacl: SaclSnapshot): void;
}

/**
 * Put the observer's audit entry on exactly `paths` (decision D12: objects the observer created for the attempt) and return
 * the restore, which writes back each object's PREVIOUS access list exactly — its bytes and its protection — in reverse
 * order. If an entry cannot be set, the ones already set are restored before the error is thrown.
 */
export function applyAuditEntries(port: SaclPort, paths: readonly string[], entry: Uint8Array): () => void {
  const done: { readonly target: string; readonly previous: SaclSnapshot }[] = [];
  const restore = () => {
    for (const { target, previous } of done.splice(0).reverse()) { try { port.write(target, previous); } catch { /* the scratch target is removed with its directory */ } }
  };
  try {
    for (const target of paths) {
      const previous = port.read(target);
      port.write(target, { acl: entry, protected: previous.protected });
      done.push({ target, previous });
    }
  } catch (error) { restore(); throw error; }
  return restore;
}

/** The ACE flags byte of every entry in an ACL (the inheritance bits must be clear: OBJECT_INHERIT 0x1, CONTAINER_INHERIT 0x2). */
export function aceFlagsOf(acl: Uint8Array): number[] {
  const view = new DataView(acl.buffer, acl.byteOffset, acl.byteLength);
  const count = view.getUint16(4, true);
  const flags: number[] = [];
  let offset = 8;
  for (let i = 0; i < count && offset + 4 <= acl.byteLength; i++) { flags.push(view.getUint8(offset + 1)); offset += view.getUint16(offset + 2, true); }
  return flags;
}

/**
 * The native source over advapi32 (audit policy, audit entries) and wevtapi (the security
 * log). Each call fails with the Windows error code (access denied without the operator's grant).
 * The security-log privilege (it must already be HELD: never granted here) is enabled only around each operation and
 * disabled again afterwards, so the process does not keep it between operations (TURN-D3).
 */
/**
 * The observer's audit entry as an ACL (Windows only; building it needs no privilege): ONE system-audit entry for Everyone on
 * the write-class rights, success and failure, with NO inheritance flag (it reaches only the object it is set on).
 */
export function buildAuditEntry(): Uint8Array {
  if (process.platform !== "win32") throw new NativeAuditError("platform", 50);
  const kernel = dlopen("kernel32.dll", { GetLastError: { args: [], returns: "u32" }, LocalFree: { args: ["u64"], returns: "u64" } }).symbols;
  const advapi = dlopen("advapi32.dll", { InitializeAcl: { args: ["ptr", "u32", "u32"], returns: "i32" },
    AddAuditAccessAceEx: { args: ["ptr", "u32", "u32", "u32", "ptr", "i32", "i32"], returns: "i32" }, ConvertStringSidToSidW: { args: ["ptr", "ptr"], returns: "i32" } }).symbols;
  const everyone = new BigUint64Array(1);
  if (!advapi.ConvertStringSidToSidW(Buffer.from("S-1-1-0\0", "utf16le"), everyone)) throw new NativeAuditError("ConvertStringSidToSidW", kernel.GetLastError());
  try {
    const acl = new Uint8Array(256);
    if (!advapi.InitializeAcl(acl, acl.length, 2 /* ACL_REVISION */)) throw new NativeAuditError("InitializeAcl", kernel.GetLastError());
    if (!advapi.AddAuditAccessAceEx(acl, 2, 0 /* no inheritance */, AUDIT_WRITE_RIGHTS, everyone[0]! as unknown as Pointer, 1, 1)) {
      throw new NativeAuditError("AddAuditAccessAceEx", kernel.GetLastError());
    }
    return acl.slice(0, new DataView(acl.buffer).getUint16(2, true));
  } finally { kernel.LocalFree(everyone[0]!); }
}

/**
 * Run ONE operation with a held privilege enabled, and disable it again whatever happens (TURN-D3): the native audit source
 * enables SeSecurityPrivilege only around each policy query, audit-entry write, log read and restore, never for its lifetime.
 * An enable that fails runs nothing.
 */
export function withPrivilegeEnabled<T>(set: (enabled: boolean) => void, operation: () => T): T {
  set(true);
  try { return operation(); } finally { try { set(false); } catch { /* it was enabled by this call only */ } }
}

export function nativeDenialAudit(): DenialAuditSource {
  if (process.platform !== "win32") throw new NativeAuditError("platform", 50);
  const kernel = dlopen("kernel32.dll", {
    GetLastError: { args: [], returns: "u32" }, GetCurrentProcess: { args: [], returns: "u64" }, CloseHandle: { args: ["u64"], returns: "i32" },
  }).symbols;
  const advapi = dlopen("advapi32.dll", {
    AuditQuerySystemPolicy: { args: ["ptr", "u32", "ptr"], returns: "u8" },
    AuditFree: { args: ["u64"], returns: "void" },
    OpenProcessToken: { args: ["u64", "u32", "ptr"], returns: "i32" },
    LookupPrivilegeValueW: { args: ["ptr", "ptr", "ptr"], returns: "i32" },
    AdjustTokenPrivileges: { args: ["u64", "i32", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
    InitializeAcl: { args: ["ptr", "u32", "u32"], returns: "i32" },
    AddAuditAccessAceEx: { args: ["ptr", "u32", "u32", "u32", "ptr", "i32", "i32"], returns: "i32" },
    ConvertStringSidToSidW: { args: ["ptr", "ptr"], returns: "i32" },
    SetNamedSecurityInfoW: { args: ["ptr", "u32", "u32", "ptr", "ptr", "ptr", "ptr"], returns: "u32" },
    GetNamedSecurityInfoW: { args: ["ptr", "u32", "u32", "ptr", "ptr", "ptr", "ptr", "ptr"], returns: "u32" },
    GetSecurityDescriptorControl: { args: ["u64", "ptr", "ptr"], returns: "i32" },
  }).symbols;
  const kernelFree = dlopen("kernel32.dll", { LocalFree: { args: ["u64"], returns: "u64" } }).symbols;
  const evt = dlopen("wevtapi.dll", {
    EvtQuery: { args: ["u64", "ptr", "ptr", "u32"], returns: "u64" },
    EvtNext: { args: ["u64", "u32", "ptr", "u32", "u32", "ptr"], returns: "i32" },
    EvtRender: { args: ["u64", "u64", "u32", "u32", "ptr", "ptr", "ptr"], returns: "i32" },
    EvtClose: { args: ["u64"], returns: "i32" },
  }).symbols;
  const wide = (text: string) => Buffer.from(text + "\0", "utf16le");
  const fail = (api: string, code = kernel.GetLastError()): never => { throw new NativeAuditError(api, code); };

  /** Set SeSecurityPrivilege on this process's token enabled or disabled (it must already be HELD: never granted here). */
  const setSecurityPrivilege = (enabled: boolean) => {
    const token = new BigUint64Array(1);
    if (!advapi.OpenProcessToken(kernel.GetCurrentProcess(), 0x20 /* TOKEN_ADJUST_PRIVILEGES */ | 0x8 /* TOKEN_QUERY */, token)) fail("OpenProcessToken");
    try {
      const luid = new Uint32Array(2);
      if (!advapi.LookupPrivilegeValueW(null, wide("SeSecurityPrivilege"), luid)) fail("LookupPrivilegeValueW");
      const privileges = new Uint32Array([1, luid[0]!, luid[1]!, enabled ? 0x2 /* SE_PRIVILEGE_ENABLED */ : 0]);
      const ok = advapi.AdjustTokenPrivileges(token[0]!, 0, privileges, 0, null, null);
      const code = kernel.GetLastError();
      if (!ok || code === 1300 /* ERROR_NOT_ALL_ASSIGNED */) fail("AdjustTokenPrivileges", ok ? 1300 : code);
    } finally { kernel.CloseHandle(token[0]!); }
  };
  const privileged = <T>(operation: () => T): T => withPrivilegeEnabled(setSecurityPrivilege, operation);
  const port: SaclPort = {
    read(target) {
      const sacl = new BigUint64Array(1), descriptor = new BigUint64Array(1);
      const status = advapi.GetNamedSecurityInfoW(wide(target), 1 /* SE_FILE_OBJECT */, 0x8 /* SACL_SECURITY_INFORMATION */, null, null, null, sacl, descriptor);
      if (status !== 0) fail("GetNamedSecurityInfoW", status);
      try {
        const control = new Uint16Array(1), revision = new Uint32Array(1);
        if (!advapi.GetSecurityDescriptorControl(descriptor[0]!, control, revision)) fail("GetSecurityDescriptorControl");
        const pointer = Number(sacl[0]!) as unknown as Pointer;
        const acl = sacl[0]! === 0n ? null : new Uint8Array(toArrayBuffer(pointer, 0, read.u16(pointer, 2))).slice();
        return { acl, protected: (control[0]! & 0x2000 /* SE_SACL_PROTECTED */) !== 0 };
      } finally { kernelFree.LocalFree(descriptor[0]!); }
    },
    write(target, snapshot) {
      const information = 0x8 | (snapshot.protected ? 0x40000000 /* PROTECTED_SACL */ : 0x10000000 /* UNPROTECTED_SACL */);
      const status = advapi.SetNamedSecurityInfoW(wide(target), 1, information, null, null, null, snapshot.acl);
      if (status !== 0) fail("SetNamedSecurityInfoW", status);
    },
  };

  const source: DenialAuditSource = {
    policy(): AuditPolicyState {
      return privileged(() => {
      const guids = new Uint8Array(16 * SUBCATEGORIES.length);
      const view = new DataView(guids.buffer);
      SUBCATEGORIES.forEach(([d1, d2, d3, d4], i) => {
        view.setUint32(i * 16, d1, true); view.setUint16(i * 16 + 4, d2, true); view.setUint16(i * 16 + 6, d3, true);
        d4.forEach((byte, j) => view.setUint8(i * 16 + 8 + j, byte));
      });
      const out = new BigUint64Array(1);
      if (!advapi.AuditQuerySystemPolicy(guids, SUBCATEGORIES.length, out)) fail("AuditQuerySystemPolicy");
      try {
        // AUDIT_POLICY_INFORMATION: GUID (16), ULONG AuditingInformation (4), GUID category (16) = 36 bytes each.
        const raw = new Uint8Array(36 * SUBCATEGORIES.length);
        const base = Number(out[0]!) as unknown as Pointer;
        for (let i = 0; i < raw.length; i++) raw[i] = read.u8(base, i);
        const info = new DataView(raw.buffer);
        const flags = (i: number) => info.getUint32(i * 36 + 16, true);
        const bits = (value: number) => ({ success: (value & 1) !== 0, failure: (value & 2) !== 0 });
        return { fileSystem: bits(flags(0)), filteringPlatformConnection: bits(flags(1)) };
      } finally { advapi.AuditFree(out[0]!); }
      });
    },
    auditTargets(paths: readonly string[]): () => void {
      return privileged(() => {
      // NOT inheritable (decision D12): the entry reaches only the object it is set on — S, A, the per-attempt directory
      // (a create inside it is checked on the directory's own entry) — never an object the observer did not create.
      const restore = applyAuditEntries(port, paths, buildAuditEntry());
      // The restore runs later: it writes back the previous lists with the privilege enabled for that operation only.
      return () => privileged(restore);
      });
    },
    read(window: { readonly from: string; readonly to: string }): readonly AuditEvent[] {
      return privileged(() => {
      const from = new Date(Date.parse(window.from)).toISOString(), to = new Date(Date.parse(window.to)).toISOString();
      const query = `*[System[(EventID=4656 or EventID=5157) and TimeCreated[@SystemTime>='${from}' and @SystemTime<='${to}']]]`;
      const results = evt.EvtQuery(0n, wide("Security"), wide(query), 0x1 /* EvtQueryChannelPath */ | 0x100 /* EvtQueryForwardDirection */);
      if (!results) fail("EvtQuery");
      const events: AuditEvent[] = [];
      try {
        const handles = new BigUint64Array(32), returned = new Uint32Array(1);
        for (;;) {
          if (!evt.EvtNext(results, handles.length, handles, 1000, 0, returned)) {
            const code = kernel.GetLastError();
            if (code === 259 /* ERROR_NO_MORE_ITEMS */) break;
            fail("EvtNext", code);
          }
          for (let i = 0; i < returned[0]!; i++) {
            const handle = handles[i]!;
            try {
              const used = new Uint32Array(1), count = new Uint32Array(1);
              evt.EvtRender(0n, handle, 1 /* EvtRenderEventXml */, 0, null, used, count);
              const buffer = new Uint8Array(used[0]! + 2);
              if (!evt.EvtRender(0n, handle, 1, buffer.length, buffer, used, count)) fail("EvtRender");
              const xml = Buffer.from(buffer.subarray(0, Math.max(0, used[0]! - 2))).toString("utf16le");
              const event = parseAuditEventXml(xml);
              if (event) events.push(event);
            } finally { evt.EvtClose(handle); }
          }
        }
      } finally { evt.EvtClose(results); }
      return Object.freeze(events);
      });
    },
  };
  NATIVE.add(source);
  return Object.freeze(source);
}

/** The detection of `os.denial-audit` (read-only: the policy is read, never changed). */
export interface DenialAuditDetection {
  readonly id: typeof DENIAL_AUDIT_ITEM;
  readonly present: boolean;
  /** Why it is missing (no machine path, no secret). */
  readonly reason?: string;
  readonly remediation?: string;
}

/**
 * Detect `os.denial-audit` natively: the effective policy of the two subcategories is read (which
 * also needs the security-log right) and must carry what a turn's attribution needs; the security
 * log must be readable. Nothing is enabled or changed.
 */
export function detectDenialAudit(source: () => DenialAuditSource = nativeDenialAudit): DenialAuditDetection {
  const missing = (reason: string): DenialAuditDetection =>
    Object.freeze({ id: DENIAL_AUDIT_ITEM, present: false, reason, remediation: DENIAL_AUDIT_REMEDIATION });
  let audit: DenialAuditSource;
  try { audit = source(); } catch (error) { return missing("the native audit source is unavailable (" + (error as Error).message + ")"); }
  let state: AuditPolicyState;
  try { state = audit.policy(); } catch (error) { return missing("the effective audit policy cannot be read (" + (error as Error).message + ")"); }
  if (!auditPolicySufficient(state)) {
    return missing("the effective audit policy lacks " + [
      !state.fileSystem.success ? "File System success" : "", !state.fileSystem.failure ? "File System failure" : "",
      !state.filteringPlatformConnection.failure ? "Filtering Platform Connection failure" : "",
    ].filter(Boolean).join(", "));
  }
  try {
    const now = new Date();
    audit.read({ from: new Date(now.getTime() - 1000).toISOString(), to: now.toISOString() });
  } catch (error) { return missing("the security log cannot be read (" + (error as Error).message + ")"); }
  return Object.freeze({ id: DENIAL_AUDIT_ITEM, present: true });
}
