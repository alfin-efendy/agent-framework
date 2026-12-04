// Native bindings of the Linux characterization probe (plan task P2-CHAR-LNX). Raw
// system calls through the C library's `syscall` entry, loaded lazily so the offline
// self-tests import nothing native. x86-64 only: every other architecture is refused
// before any call (fail closed), because the system-call numbers below are x86-64's.
//
// Every wrapper returns the errno of the call (0 on success) or a small object; it
// never throws for a refused call, since a refusal is the observation.

import { cc, dlopen, FFIType, ptr, read } from "bun:ffi";
import * as fs from "node:fs";

export const NR = {
  read: 0,
  write: 1,
  open: 2,
  close: 3,
  poll: 7,
  ioctl: 16,
  getpid: 39,
  socket: 41,
  connect: 42,
  accept: 43,
  sendto: 44,
  recvfrom: 45,
  bind: 49,
  listen: 50,
  getsockname: 51,
  clone: 56,
  execve: 59,
  kill: 62,
  fcntl: 72,
  chdir: 80,
  mkdir: 83,
  rmdir: 84,
  unlink: 87,
  symlink: 88,
  getppid: 110,
  setgroups: 116,
  setresuid: 117,
  capset: 126,
  pivotRoot: 155,
  prctl: 157,
  mount: 165,
  umount2: 166,
  sethostname: 170,
  keyctl: 250,
  waitid: 247,
  unshare: 272,
  pipe2: 293,
  perfEventOpen: 298,
  setns: 308,
  processVmReadv: 310,
  seccomp: 317,
  pidfdSendSignal: 424,
  ioUringSetup: 425,
  clone3: 435,
  landlockCreateRuleset: 444,
  landlockAddRule: 445,
  landlockRestrictSelf: 446,
  lsmListModules: 461,
} as const;

export const AUDIT_ARCH_X86_64 = 0xc000003e;
export const X32_SYSCALL_BIT = 0x40000000;

export const O = {
  RDONLY: 0,
  WRONLY: 1,
  RDWR: 2,
  CREAT: 0o100,
  TRUNC: 0o1000,
  NONBLOCK: 0o4000,
  DIRECTORY: 0o200000,
  CLOEXEC: 0o2000000,
  PATH: 0o10000000,
} as const;

export const CLONE = {
  FS: 0x200n,
  PIDFD: 0x1000n,
  NEWNS: 0x20000n,
  NEWCGROUP: 0x2000000n,
  NEWUTS: 0x4000000n,
  NEWIPC: 0x8000000n,
  NEWUSER: 0x10000000n,
  NEWPID: 0x20000000n,
  NEWNET: 0x40000000n,
  INTO_CGROUP: 0x200000000n,
} as const;

export const MS = {
  RDONLY: 1,
  NOSUID: 2,
  NODEV: 4,
  NOEXEC: 8,
  REMOUNT: 32,
  BIND: 4096,
  REC: 16384,
  PRIVATE: 1 << 18,
} as const;

export function assertSupportedArch(): void {
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new Error(`the native probe set supports linux/x64 only, not ${process.platform}/${process.arch}`);
  }
}

const I64 = FFIType.i64;

function loadLibc() {
  return dlopen("libc.so.6", {
    syscall: { args: [I64, I64, I64, I64, I64, I64, I64], returns: I64 },
    __errno_location: { args: [], returns: FFIType.ptr },
    gnu_get_libc_version: { args: [], returns: FFIType.cstring },
  });
}

let libc: ReturnType<typeof loadLibc> | null = null;

function lib(): ReturnType<typeof loadLibc> {
  assertSupportedArch();
  libc ??= loadLibc();
  return libc;
}

type Arg = number | bigint | Uint8Array | Int32Array | Uint32Array | BigUint64Array | null;

function toI64(a: Arg): bigint {
  if (a === null) return 0n;
  if (typeof a === "bigint") return a;
  if (typeof a === "number") return BigInt(a);
  return BigInt(ptr(a));
}

/** One raw system call: the return value and the errno (0 when it succeeded). */
export function sys(nr: number, ...args: Arg[]): { ret: number; errno: number } {
  const l = lib();
  const a = [...args];
  while (a.length < 6) a.push(0);
  const ret = Number(l.symbols.syscall(BigInt(nr), toI64(a[0]!), toI64(a[1]!), toI64(a[2]!), toI64(a[3]!), toI64(a[4]!), toI64(a[5]!)));
  const errno = ret === -1 ? read.i32(l.symbols.__errno_location()!, 0) : 0;
  return { ret, errno };
}

/** Errno-or-zero of a call. */
export function e(nr: number, ...args: Arg[]): number {
  return sys(nr, ...args).errno;
}

/** A NUL-terminated byte string the caller keeps referenced across the call. */
export function cstr(s: string): Uint8Array {
  return new TextEncoder().encode(`${s}\0`);
}

export function glibcVersion(): string | null {
  try {
    return String(lib().symbols.gnu_get_libc_version());
  } catch {
    return null;
  }
}

export function hasLibcSymbol(name: string): boolean {
  try {
    const l = dlopen("libc.so.6", { [name]: { args: [], returns: FFIType.void } });
    l.close();
    return true;
  } catch {
    return false;
  }
}

// ---- files and descriptors -----------------------------------------------------

export function openFd(path: string, flags: number, mode = 0o600): { fd: number; errno: number } {
  const p = cstr(path);
  const r = sys(NR.open, p, flags, mode);
  return { fd: r.ret, errno: r.errno };
}

/** Errno-or-zero of opening a path (the descriptor is closed again). */
export function openCheck(path: string, flags: number, mode = 0o600): number {
  const r = openFd(path, flags | O.CLOEXEC, mode);
  if (r.fd >= 0) closeFd(r.fd);
  return r.errno;
}

export function closeFd(fd: number): number {
  return e(NR.close, fd);
}

/** Duplicate a descriptor onto the lowest number at or above `min`, close-on-exec. */
export function raiseFd(fd: number, min: number): number {
  const F_DUPFD_CLOEXEC = 1030;
  const r = sys(NR.fcntl, fd, F_DUPFD_CLOEXEC, min);
  if (r.ret < 0) throw new Error(`fcntl dup failed: errno ${r.errno}`);
  closeFd(fd);
  return r.ret;
}

/** A close-on-exec pipe with both ends moved to descriptors at or above `min`. */
export function pipeAbove(min: number): { r: number; w: number } {
  const fds = new Int32Array(2);
  const res = sys(NR.pipe2, fds, O.CLOEXEC);
  if (res.ret < 0) throw new Error(`pipe2 failed: errno ${res.errno}`);
  return { r: raiseFd(fds[0]!, min), w: raiseFd(fds[1]!, min) };
}

export function writeFd(fd: number, text: string): number {
  const b = new TextEncoder().encode(text);
  return e(NR.write, fd, b, b.length);
}

/** Read until end-of-file or until a newline when `untilNewline` (blocking). */
export function readFd(fd: number, untilNewline: boolean, limit = 1 << 20): string {
  const chunk = new Uint8Array(4096);
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const r = sys(NR.read, fd, chunk, untilNewline ? 1 : chunk.length);
    if (r.ret <= 0) break;
    parts.push(chunk.slice(0, r.ret));
    total += r.ret;
    if (untilNewline && chunk[0] === 10) break;
    if (total >= limit) break;
  }
  const all = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    all.set(p, off);
    off += p.length;
  }
  return new TextDecoder().decode(all);
}

/** Open a directory descriptor (for openat-style writes below a process directory). */
export function openDir(path: string): { fd: number; errno: number } {
  return openFd(path, O.RDONLY | O.DIRECTORY | O.CLOEXEC);
}

export function writeAt(dirFd: number, name: string, text: string): number {
  const p = cstr(name);
  const AT_OPENAT = 257;
  const r = sys(AT_OPENAT, dirFd, p, O.WRONLY | O.CLOEXEC, 0);
  if (r.ret < 0) return r.errno;
  const w = writeFd(r.ret, text);
  closeFd(r.ret);
  return w;
}

export function readAt(dirFd: number, name: string): string | null {
  const p = cstr(name);
  const r = sys(257, dirFd, p, O.RDONLY | O.CLOEXEC, 0);
  if (r.ret < 0) return null;
  const text = readFd(r.ret, false);
  closeFd(r.ret);
  return text;
}

// ---- process control -------------------------------------------------------------

export function prctl(option: number, a2: number | bigint = 0, a3 = 0, a4 = 0, a5 = 0): { ret: number; errno: number } {
  return sys(NR.prctl, option, a2, a3, a4, a5);
}

export const PR = {
  GET_SECCOMP: 21,
  CAPBSET_DROP: 24,
  SET_NO_NEW_PRIVS: 38,
  CAP_AMBIENT: 47,
  CAP_AMBIENT_CLEAR_ALL: 4,
} as const;

export function pidfdSendSignal(pidfd: number, sig: number): number {
  return e(NR.pidfdSendSignal, pidfd, sig, 0, 0);
}

/** Wait for a child through its process handle; returns si_code and si_status. */
export function waitPidfd(pidfd: number): { errno: number; siCode: number | null; siStatus: number | null } {
  const P_PIDFD = 3;
  const WEXITED = 4;
  const info = new Int32Array(32);
  const r = sys(NR.waitid, P_PIDFD, pidfd, info, WEXITED, 0);
  if (r.ret < 0) return { errno: r.errno, siCode: null, siStatus: null };
  return { errno: 0, siCode: info[2]!, siStatus: info[6]! };
}

/** Block until a kernfs notification (cgroup.events) or the budget ends; returns revents. */
export function pollPri(fd: number, budgetMs: number): number {
  const POLLPRI = 2;
  const POLLERR = 8;
  const pfd = new Int16Array(4);
  new Int32Array(pfd.buffer, 0, 1)[0] = fd;
  pfd[2] = POLLPRI | POLLERR;
  const r = sys(NR.poll, new Uint8Array(pfd.buffer), 1, budgetMs);
  return r.ret > 0 ? pfd[3]! : 0;
}

export function execve(path: string, argv: string[], env: Record<string, string>): number {
  return prepareExecve(path, argv, env)();
}

/** Build every execve buffer now; the returned call does no allocation beyond the call itself. */
export function prepareExecve(path: string, argv: string[], env: Record<string, string>): () => number {
  const keep: Uint8Array[] = [];
  const vec = (items: string[]) => {
    const v = new BigUint64Array(items.length + 1);
    items.forEach((s, i) => {
      const b = cstr(s);
      keep.push(b);
      v[i] = BigInt(ptr(b));
    });
    return v;
  };
  const p = cstr(path);
  const a = vec(argv);
  const en = vec(Object.entries(env).map(([k, v]) => `${k}=${v}`));
  const args = [BigInt(ptr(p)), BigInt(ptr(a)), BigInt(ptr(en))] as const;
  return () => {
    void keep; // the closure keeps every buffer the pointers refer to alive
    return sys(NR.execve, args[0], args[1], args[2]).errno;
  };
}

// ---- Landlock ---------------------------------------------------------------------

export const LANDLOCK = {
  CREATE_RULESET_VERSION: 1,
  CREATE_RULESET_ERRATA: 2,
  RULE_PATH_BENEATH: 1,
  RULE_NET_PORT: 2,
  FS_EXECUTE: 1 << 0,
  FS_WRITE_FILE: 1 << 1,
  FS_READ_FILE: 1 << 2,
  FS_READ_DIR: 1 << 3,
  NET_BIND_TCP: 1 << 0,
  NET_CONNECT_TCP: 1 << 1,
  SCOPE_ABSTRACT_UNIX_SOCKET: 1 << 0,
  SCOPE_SIGNAL: 1 << 1,
  LOG_SAME_EXEC_OFF: 1 << 0,
  LOG_NEW_EXEC_ON: 1 << 1,
  LOG_SUBDOMAINS_OFF: 1 << 2,
  TSYNC: 1 << 3,
} as const;

/** Every filesystem right a given ABI defines (rights 0..12, then one per ABI step). */
export function landlockFsRights(abi: number): number {
  let bits = 13; // ABI 1
  if (abi >= 2) bits = 14; // refer
  if (abi >= 3) bits = 15; // truncate
  if (abi >= 5) bits = 16; // ioctl on devices
  if (abi >= 9) bits = 17; // resolving Unix sockets
  return (1 << bits) - 1;
}

export function landlockNetRights(abi: number): number {
  return abi >= 4 ? LANDLOCK.NET_BIND_TCP | LANDLOCK.NET_CONNECT_TCP : 0;
}

export function landlockScopes(abi: number): number {
  return abi >= 6 ? LANDLOCK.SCOPE_ABSTRACT_UNIX_SOCKET | LANDLOCK.SCOPE_SIGNAL : 0;
}

export function landlockQuery(flag: number): { value: number | null; errno: number } {
  const r = sys(NR.landlockCreateRuleset, 0, 0, flag);
  return r.ret >= 0 ? { value: r.ret, errno: 0 } : { value: null, errno: r.errno };
}

export function landlockCreate(fsRights: number, netRights: number, scoped: number): { fd: number; errno: number } {
  const attr = new BigUint64Array([BigInt(fsRights), BigInt(netRights), BigInt(scoped)]);
  const r = sys(NR.landlockCreateRuleset, attr, 24, 0);
  return { fd: r.ret, errno: r.errno };
}

export function landlockAllowPath(rulesetFd: number, path: string, access: number): number {
  const o = openFd(path, O.PATH | O.CLOEXEC);
  if (o.fd < 0) return o.errno;
  const attr = new Uint8Array(12);
  const dv = new DataView(attr.buffer);
  dv.setBigUint64(0, BigInt(access), true);
  dv.setInt32(8, o.fd, true);
  const r = e(NR.landlockAddRule, rulesetFd, LANDLOCK.RULE_PATH_BENEATH, attr, 0);
  closeFd(o.fd);
  return r;
}

export function landlockAllowPort(rulesetFd: number, port: number, access: number): number {
  const attr = new BigUint64Array([BigInt(access), BigInt(port)]);
  return e(NR.landlockAddRule, rulesetFd, LANDLOCK.RULE_NET_PORT, attr, 0);
}

export function landlockRestrict(rulesetFd: number, flags: number): number {
  return e(NR.landlockRestrictSelf, rulesetFd, flags);
}

export function lsmListModules(): { ok: true; ids: number[] } | { ok: false; errno: number } {
  const ids = new BigUint64Array(64);
  const size = new Uint32Array([ids.byteLength]);
  const r = sys(NR.lsmListModules, ids, size, 0);
  if (r.ret < 0) return { ok: false, errno: r.errno };
  return { ok: true, ids: Array.from(ids.slice(0, r.ret), Number) };
}

// ---- sockets -----------------------------------------------------------------------

const AF_UNIX = 1;
const AF_INET = 2;
const AF_NETLINK = 16;
const SOCK_STREAM = 1;
const SOCK_DGRAM = 2;
const SOCK_RAW = 3;
const SOCK_CLOEXEC = 0o2000000;

function inetAddr(ip: [number, number, number, number], port: number): Uint8Array {
  const a = new Uint8Array(16);
  const dv = new DataView(a.buffer);
  dv.setUint16(0, AF_INET, true);
  dv.setUint16(2, port, false);
  a.set(ip, 4);
  return a;
}

/** A listening TCP socket on 127.0.0.1 with a kernel-chosen port. */
export function tcpListen(): { fd: number; port: number; errno: number } {
  const s = sys(NR.socket, AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (s.ret < 0) return { fd: -1, port: 0, errno: s.errno };
  const addr = inetAddr([127, 0, 0, 1], 0);
  let err = e(NR.bind, s.ret, addr, 16);
  if (err === 0) err = e(NR.listen, s.ret, 8);
  if (err !== 0) {
    closeFd(s.ret);
    return { fd: -1, port: 0, errno: err };
  }
  const out = new Uint8Array(16);
  const len = new Uint32Array([16]);
  e(NR.getsockname, s.ret, out, len);
  return { fd: s.ret, port: new DataView(out.buffer).getUint16(2, false), errno: 0 };
}

/** Errno-or-zero of a TCP connect (the socket is closed again). */
export function tcpConnect(ip: [number, number, number, number], port: number): number {
  const s = sys(NR.socket, AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (s.ret < 0) return s.errno;
  const err = e(NR.connect, s.ret, inetAddr(ip, port), 16);
  closeFd(s.ret);
  return err;
}

/** Connect to a probe-owned listener and accept the connection: a loopback round trip. */
export function loopbackRoundTrip(): number {
  const l = tcpListen();
  if (l.fd < 0) return l.errno;
  const s = sys(NR.socket, AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (s.ret < 0) {
    closeFd(l.fd);
    return s.errno;
  }
  let err = e(NR.connect, s.ret, inetAddr([127, 0, 0, 1], l.port), 16);
  if (err === 0) {
    const a = sys(NR.accept, l.fd, 0, 0);
    if (a.ret >= 0) closeFd(a.ret);
    else err = a.errno;
  }
  closeFd(s.ret);
  closeFd(l.fd);
  return err;
}

function abstractAddr(name: string): { addr: Uint8Array; len: number } {
  const bytes = new TextEncoder().encode(name);
  const addr = new Uint8Array(110);
  new DataView(addr.buffer).setUint16(0, AF_UNIX, true);
  addr.set(bytes, 3); // sun_path[0] stays 0: the abstract namespace
  return { addr, len: 3 + bytes.length };
}

export function abstractListen(name: string): { fd: number; errno: number } {
  const s = sys(NR.socket, AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (s.ret < 0) return { fd: -1, errno: s.errno };
  const { addr, len } = abstractAddr(name);
  let err = e(NR.bind, s.ret, addr, len);
  if (err === 0) err = e(NR.listen, s.ret, 8);
  if (err !== 0) {
    closeFd(s.ret);
    return { fd: -1, errno: err };
  }
  return { fd: s.ret, errno: 0 };
}

export function abstractConnect(name: string): number {
  const s = sys(NR.socket, AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (s.ret < 0) return s.errno;
  const { addr, len } = abstractAddr(name);
  const err = e(NR.connect, s.ret, addr, len);
  closeFd(s.ret);
  return err;
}

/** Set the loopback interface up through the interface-flags ioctl. */
export function loopbackUp(): number {
  const SIOCGIFFLAGS = 0x8913;
  const SIOCSIFFLAGS = 0x8914;
  const IFF_UP = 1;
  const s = sys(NR.socket, AF_INET, SOCK_DGRAM | SOCK_CLOEXEC, 0);
  if (s.ret < 0) return s.errno;
  const ifr = new Uint8Array(40);
  ifr.set(new TextEncoder().encode("lo"), 0);
  let err = e(NR.ioctl, s.ret, SIOCGIFFLAGS, ifr);
  if (err === 0) {
    const dv = new DataView(ifr.buffer);
    dv.setUint16(16, dv.getUint16(16, true) | IFF_UP, true);
    err = e(NR.ioctl, s.ret, SIOCSIFFLAGS, ifr);
  }
  closeFd(s.ret);
  return err;
}

/** Ask the kernel audit interface for its status; an unprivileged caller expects a refusal. */
export function auditGet(): { socketErrno: number; sendErrno: number; replyType: number | null; replyErrno: number | null } {
  const NETLINK_AUDIT = 9;
  const AUDIT_GET = 1000;
  const MSG_DONTWAIT = 0x40;
  const s = sys(NR.socket, AF_NETLINK, SOCK_RAW | SOCK_CLOEXEC, NETLINK_AUDIT);
  if (s.ret < 0) return { socketErrno: s.errno, sendErrno: 0, replyType: null, replyErrno: null };
  const msg = new Uint8Array(16);
  const dv = new DataView(msg.buffer);
  dv.setUint32(0, 16, true);
  dv.setUint16(4, AUDIT_GET, true);
  dv.setUint16(6, 1 | 4, true); // request, acknowledge
  dv.setUint32(8, 1, true);
  const kernel = new Uint8Array(12);
  new DataView(kernel.buffer).setUint16(0, AF_NETLINK, true);
  const sent = e(NR.sendto, s.ret, msg, 16, 0, kernel, 12);
  let replyType: number | null = null;
  let replyErrno: number | null = null;
  if (sent === 0) {
    const buf = new Uint8Array(8192);
    const r = sys(NR.recvfrom, s.ret, buf, buf.length, MSG_DONTWAIT, 0, 0);
    if (r.ret >= 16) {
      const rv = new DataView(buf.buffer);
      replyType = rv.getUint16(4, true);
      if (replyType === 2 && r.ret >= 20) replyErrno = -rv.getInt32(16, true); // NLMSG_ERROR
    }
  }
  closeFd(s.ret);
  return { socketErrno: 0, sendErrno: sent, replyType, replyErrno };
}

/** Bind to the audit read-log multicast group; an unprivileged caller expects a refusal. */
export function auditReadlogBind(): number {
  const NETLINK_AUDIT = 9;
  const s = sys(NR.socket, AF_NETLINK, SOCK_RAW | SOCK_CLOEXEC, NETLINK_AUDIT);
  if (s.ret < 0) return s.errno;
  const addr = new Uint8Array(12);
  const dv = new DataView(addr.buffer);
  dv.setUint16(0, AF_NETLINK, true);
  dv.setUint32(8, 1, true); // the read-log group
  const err = e(NR.bind, s.ret, addr, 12);
  closeFd(s.ret);
  return err;
}

// ---- seccomp ------------------------------------------------------------------------

export const SECCOMP_RET = {
  KILL_PROCESS: 0x80000000,
  ERRNO: 0x00050000,
  ALLOW: 0x7fff0000,
} as const;

/** One classic BPF instruction: code, jump-true, jump-false, constant. */
export interface Insn {
  code: number;
  jt: number;
  jf: number;
  k: number;
}

export function encodeFilter(insns: Insn[]): Uint8Array {
  const out = new Uint8Array(insns.length * 8);
  const dv = new DataView(out.buffer);
  insns.forEach((ins, i) => {
    dv.setUint16(i * 8, ins.code, true);
    dv.setUint8(i * 8 + 2, ins.jt);
    dv.setUint8(i * 8 + 3, ins.jf);
    dv.setUint32(i * 8 + 4, ins.k >>> 0, true);
  });
  return out;
}

export function installFilter(program: Uint8Array): number {
  const SECCOMP_SET_MODE_FILTER = 1;
  const fprog = new Uint8Array(16);
  const dv = new DataView(fprog.buffer);
  dv.setUint16(0, program.length / 8, true);
  dv.setBigUint64(8, BigInt(ptr(program)), true);
  return e(NR.seccomp, SECCOMP_SET_MODE_FILTER, 0, fprog);
}

// ---- identity -----------------------------------------------------------------------

export function capsetZero(): number {
  const header = new Uint32Array([0x20080522, 0]); // version 3, this thread
  const data = new Uint32Array(6);
  return e(NR.capset, header, data);
}

// ---- the clone3 launch helper ----------------------------------------------------------

export interface LaunchHelper {
  spawn(opts: {
    flags: bigint;
    cgroupFd: number;
    stdinFd: number;
    stdoutFd: number;
    barrierFd: number;
    readyFd: number;
    newCgroupAfter: boolean;
    path: string;
    argv: string[];
    env: Record<string, string>;
  }): { pid: number; errno: number; pidfd: number };
}

/** Compile the header-free launch helper with the runtime's embedded C compiler. */
export function loadLaunchHelper(sourcePath: string): LaunchHelper {
  assertSupportedArch();
  if (!fs.existsSync(sourcePath)) throw new Error(`launch helper source missing: ${sourcePath}`);
  const compiled = cc({
    source: sourcePath,
    library: ["c"],
    symbols: {
      afw_clone3_spawn: {
        args: ["u64", "i64", "i32", "i32", "i32", "i32", "i32", "ptr", "ptr", "ptr", "ptr"],
        returns: "i64",
      },
    },
  });
  return {
    spawn(o) {
      const keep: Uint8Array[] = [];
      const vec = (items: string[]) => {
        const v = new BigUint64Array(items.length + 1);
        items.forEach((s, i) => {
          const b = cstr(s);
          keep.push(b);
          v[i] = BigInt(ptr(b));
        });
        return v;
      };
      const path = cstr(o.path);
      const argv = vec(o.argv);
      const envp = vec(Object.entries(o.env).map(([k, v]) => `${k}=${v}`));
      const pidfd = new Int32Array([-1]);
      const r = Number(
        compiled.symbols.afw_clone3_spawn(
          o.flags,
          BigInt(o.cgroupFd),
          o.stdinFd,
          o.stdoutFd,
          o.barrierFd,
          o.readyFd,
          o.newCgroupAfter ? 1 : 0,
          ptr(path),
          ptr(argv),
          ptr(envp),
          ptr(pidfd),
        ),
      );
      keep.length = 0;
      return r > 0 ? { pid: r, errno: 0, pidfd: pidfd[0]! } : { pid: -1, errno: -r, pidfd: -1 };
    },
  };
}
