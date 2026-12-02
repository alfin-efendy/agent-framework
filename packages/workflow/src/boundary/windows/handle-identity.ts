// The observer's handle-based identity of an accessed control file (round 15).
//
// After a receiver's successful read or write, the privileged observer opens the accessed
// file itself and measures it through OPEN handles, never from a path string: it walks the
// path from the volume root one component at a time, each component opened RELATIVE to the
// held handle of its parent with reparse points refused (Windows: `NtCreateFile` with
// OBJ_DONT_REPARSE, FILE_OPEN_REPARSE_POINT and an identification-level security quality
// of service; Linux: `openat` with O_PATH | O_NOFOLLOW). No link, junction, device, pipe or
// network redirection along the path is ever followed, so a planted link at the issued
// name causes no connection anywhere. The open file handle and the held parent directory
// handle are then measured with the launcher's `controlFileIdentityFromHandle`, which also
// re-checks the opened entry through its own no-follow walk.

import { dlopen } from "bun:ffi";
import { closeSync, constants } from "node:fs";
import * as path from "node:path";
import { controlFileIdentityFromHandle, type ControlFileIdentity } from "../os-launcher.ts";
import { NativeFrame } from "./ffi-guards.ts";

const INVALID_HANDLE = 0xffffffffffffffffn;

function windowsApi() {
  const kernel = dlopen("kernel32.dll", {
    CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "ptr"], returns: "u64" },
    CloseHandle: { args: ["u64"], returns: "i32" },
  }).symbols;
  const nt = dlopen("ntdll.dll", {
    NtCreateFile: { args: ["ptr", "u32", "ptr", "ptr", "ptr", "u32", "u32", "u32", "u32", "ptr", "u32"], returns: "i32" },
  }).symbols;
  return { ...kernel, ...nt };
}
let windows: ReturnType<typeof windowsApi> | undefined;

function linuxApi() {
  return dlopen("libc.so.6", { openat: { args: ["i32", "ptr", "i32"], returns: "i32" } }).symbols;
}
let linux: ReturnType<typeof linuxApi> | undefined;

/** Open one component relative to its held parent, refusing to follow any reparse point. */
function openRelativeWindows(parent: bigint, component: string): bigint {
  const api = windows ??= windowsApi();
  const frame = new NativeFrame();
  const name = Buffer.from(component, "utf16le");
  const unicode = Buffer.alloc(16), attributes = Buffer.alloc(48), qos = Buffer.alloc(12), status = Buffer.alloc(16);
  unicode.writeUInt16LE(name.length, 0);
  unicode.writeUInt16LE(name.length, 2);
  unicode.writeBigUInt64LE(frame.address(name), 8);
  attributes.writeUInt32LE(attributes.length, 0);
  attributes.writeBigUInt64LE(parent, 8);
  attributes.writeBigUInt64LE(frame.address(unicode), 16);
  attributes.writeUInt32LE(0x1040, 24); // OBJ_DONT_REPARSE | OBJ_CASE_INSENSITIVE
  attributes.writeBigUInt64LE(frame.address(qos), 40);
  qos.writeUInt32LE(qos.length, 0);
  qos.writeUInt32LE(1, 4); // SecurityIdentification
  qos[9] = 1; // EffectiveOnly
  const handle = new BigUint64Array(1);
  try {
    // FILE_READ_ATTRIBUTES | SYNCHRONIZE; FILE_OPEN; FILE_OPEN_REPARSE_POINT |
    // FILE_OPEN_FOR_BACKUP_INTENT | FILE_SYNCHRONOUS_IO_NONALERT.
    const result = api.NtCreateFile(handle, 0x100080, attributes, status, null, 0, 7, 1, 0x204020, null, 0);
    if (result < 0 || !handle[0]) throw new Error("A control path component could not be opened without following a reparse point");
    return handle[0];
  } finally { frame.release(); }
}

function measureWindows(target: string): ControlFileIdentity {
  if (!/^[a-z]:\\/i.test(target) || /[:/\0]/.test(target.slice(2))) throw new Error("The control path is not on a local filesystem volume");
  const api = windows ??= windowsApi();
  const root = path.parse(target).root;
  const components = target.slice(root.length).split("\\").filter(Boolean);
  if (components.length === 0) throw new Error("The control path names no file");
  // FILE_READ_ATTRIBUTES; OPEN_EXISTING; BACKUP_SEMANTICS | OPEN_REPARSE_POINT | SQOS_PRESENT | SECURITY_IDENTIFICATION.
  const volume = api.CreateFileW(Buffer.from(root + "\0", "utf16le"), 0x80, 3, null, 3, 0x02310000, null);
  if (volume === INVALID_HANDLE) throw new Error("The control path's volume could not be opened");
  const handles: bigint[] = [volume];
  try {
    for (const component of components) handles.push(openRelativeWindows(handles.at(-1)!, component));
    return controlFileIdentityFromHandle(handles.at(-1)!, handles.at(-2)!);
  } finally { for (const handle of handles.reverse()) api.CloseHandle(handle); }
}

function measureLinux(target: string): ControlFileIdentity {
  const api = linux ??= linuxApi();
  // O_PATH | O_NOFOLLOW | O_CLOEXEC: each component is opened as itself, never through a link.
  const flags = 0x200000 | constants.O_NOFOLLOW | 0x80000;
  const root = api.openat(-100 /* AT_FDCWD */, Buffer.from("/\0"), flags);
  if (root < 0) throw new Error("The control path's volume could not be opened");
  const fds: number[] = [root];
  try {
    for (const component of target.slice(1).split("/").filter(Boolean)) {
      const next = api.openat(fds.at(-1)!, Buffer.from(component + "\0"), flags);
      if (next < 0) throw new Error("A control path component could not be opened without following a link");
      fds.push(next);
    }
    if (fds.length < 2) throw new Error("The control path names no file");
    return controlFileIdentityFromHandle(fds.at(-1)!, fds.at(-2)!);
  } finally { for (const fd of fds.reverse()) closeSync(fd); }
}

/**
 * The identity of an accessed control file measured from its OPEN handle and the held
 * handle of its parent directory (`parentIdentity`, `fileIdentity`, `linkCount`). Throws
 * when any component is a link or reparse point, the file is not a single-link regular
 * file, or the handles no longer identify the directory entry.
 */
export function measureOpenControlFile(target: string): ControlFileIdentity {
  if (!path.isAbsolute(target) || path.normalize(target) !== target || target.includes("\0")) throw new Error("The control path is not canonical");
  if (process.platform === "win32") return measureWindows(target);
  if (process.platform === "linux") return measureLinux(target);
  throw new Error("Measuring an open control file requires a Windows or Linux host");
}
