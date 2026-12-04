// Probe children of the Linux characterization (plan task P2-CHAR-LNX). Each mode runs
// in its own process because it changes the calling thread irreversibly (a Landlock
// domain, a seccomp filter, a root switch) or must start inside fresh namespaces.
// A mode prints exactly one JSON line on stdout (synchronously, so nothing is lost
// across a following exec) and nothing else, except the output of a program it then
// executes. Usage: bun child.ts <mode> <spec-json>.
//
// Modes: userns-report, landlock, seccomp, netns-exec, launch, bootstrap.

import * as fs from "node:fs";
import * as path from "node:path";
import {
  abstractConnect,
  abstractListen,
  AUDIT_ARCH_X86_64,
  capsetZero,
  closeFd,
  CLONE,
  cstr,
  e,
  encodeFilter,
  execve,
  installFilter,
  type Insn,
  LANDLOCK,
  landlockAllowPath,
  landlockAllowPort,
  landlockCreate,
  landlockFsRights,
  landlockNetRights,
  landlockRestrict,
  landlockScopes,
  loadLaunchHelper,
  loopbackRoundTrip,
  loopbackUp,
  MS,
  NR,
  O,
  openCheck,
  openDir,
  openFd,
  pidfdSendSignal,
  pipeAbove,
  pollPri,
  PR,
  prctl,
  prepareExecve,
  readAt,
  readFd,
  SECCOMP_RET,
  sys,
  tcpConnect,
  tcpListen,
  waitPidfd,
  writeAt,
  writeFd,
  X32_SYSCALL_BIT,
} from "./native.ts";
import type {
  BootstrapReport,
  KillResult,
  LandlockChecks,
  LandlockReport,
  LaunchReport,
  ProcStatus,
  SeccompCheck,
  SeccompReport,
  UsernsReport,
} from "./types.ts";

function emit(value: unknown): void {
  fs.writeSync(1, `${JSON.stringify(value)}\n`);
}

function readText(p: string): string | null {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

export function parseStatus(text: string | null): ProcStatus {
  const get = (key: string) => {
    if (!text) return null;
    const m = new RegExp(`^${key}:\\s*(.*)$`, "m").exec(text);
    return m ? m[1]!.trim() : null;
  };
  return {
    uid: get("Uid"),
    gid: get("Gid"),
    groups: get("Groups"),
    capInh: get("CapInh"),
    capPrm: get("CapPrm"),
    capEff: get("CapEff"),
    capBnd: get("CapBnd"),
    capAmb: get("CapAmb"),
    noNewPrivs: get("NoNewPrivs"),
    seccomp: get("Seccomp"),
    seccompFilters: get("Seccomp_filters"),
    threads: get("Threads"),
  };
}

const NS_NAMES = ["user", "mnt", "pid", "net", "ipc", "uts", "cgroup"] as const;

function nsLinks(procDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const ns of NS_NAMES) {
    try {
      out[ns] = fs.readlinkSync(`${procDir}/ns/${ns}`);
    } catch {
      /* unreadable namespace link: left out */
    }
  }
  return out;
}

function interfaces(): string[] {
  const text = readText("/proc/self/net/dev") ?? "";
  return text
    .split("\n")
    .slice(2)
    .map((l) => l.split(":")[0]!.trim())
    .filter((n) => n.length > 0);
}

// ---- userns-report ------------------------------------------------------------------

function usernsReport(): void {
  const r: UsernsReport = {
    uidMap: readText("/proc/self/uid_map") ?? "",
    gidMap: readText("/proc/self/gid_map") ?? "",
    setgroups: readText("/proc/self/setgroups") ?? "",
    uidInside: process.getuid?.() ?? -1,
    gidInside: process.getgid?.() ?? -1,
  };
  emit(r);
}

// ---- landlock -------------------------------------------------------------------------

interface LandlockSpec {
  abi: number;
  allowedDir: string;
  allowedFile: string;
  readOnlyFile: string;
  deniedFile: string;
  systemDirs: string[];
  parentPid: number;
  abstractName: string;
}

function landlock(spec: LandlockSpec): void {
  const a = tcpListen();
  const b = tcpListen();
  const abs = abstractListen(spec.abstractName);
  const checks = (): LandlockChecks => ({
    allowedRead: openCheck(spec.allowedFile, O.RDONLY),
    deniedRead: openCheck(spec.deniedFile, O.RDONLY),
    readOnlyWrite: openCheck(spec.readOnlyFile, O.WRONLY),
    tcpAllowedPort: a.fd >= 0 ? tcpConnect([127, 0, 0, 1], a.port) : a.errno,
    tcpOtherPort: b.fd >= 0 ? tcpConnect([127, 0, 0, 1], b.port) : b.errno,
    signalOutside: e(NR.kill, spec.parentPid, 0),
    abstractUnixOutside: abs.fd >= 0 ? abstractConnect(spec.abstractName) : abs.errno,
  });
  const control = checks();
  const fsRights = landlockFsRights(spec.abi);
  const netRights = landlockNetRights(spec.abi);
  const scoped = landlockScopes(spec.abi);
  const noNewPrivs = prctl(PR.SET_NO_NEW_PRIVS, 1).errno;
  const rs = landlockCreate(fsRights, netRights, scoped);
  const addRules: { target: string; errno: number }[] = [];
  let restrict = { flags: `0x${LANDLOCK.LOG_NEW_EXEC_ON.toString(16)}`, errno: rs.errno };
  const flagMatrix: LandlockReport["flagMatrix"] = [];
  let after = control;
  if (rs.fd >= 0) {
    const read = LANDLOCK.FS_READ_FILE | LANDLOCK.FS_READ_DIR;
    addRules.push({ target: "allowed-dir", errno: landlockAllowPath(rs.fd, spec.allowedDir, read) });
    for (const dir of spec.systemDirs) {
      addRules.push({ target: dir, errno: landlockAllowPath(rs.fd, dir, read | LANDLOCK.FS_EXECUTE) });
    }
    addRules.push({ target: "/dev/null", errno: landlockAllowPath(rs.fd, "/dev/null", LANDLOCK.FS_READ_FILE | LANDLOCK.FS_WRITE_FILE) });
    if (netRights !== 0 && a.fd >= 0) {
      addRules.push({ target: `tcp-connect:allowed-port`, errno: landlockAllowPort(rs.fd, a.port, LANDLOCK.NET_CONNECT_TCP) });
    }
    restrict = { flags: restrict.flags, errno: landlockRestrict(rs.fd, LANDLOCK.LOG_NEW_EXEC_ON) };
    after = checks();
    const matrix: [string, number, boolean][] = [
      ["LOG_SAME_EXEC_OFF", LANDLOCK.LOG_SAME_EXEC_OFF, true],
      ["LOG_SUBDOMAINS_OFF", LANDLOCK.LOG_SUBDOMAINS_OFF, true],
      ["LOG_SUBDOMAINS_OFF_WITHOUT_RULESET", LANDLOCK.LOG_SUBDOMAINS_OFF, false],
      ["TSYNC", LANDLOCK.TSYNC, true],
      ["UNKNOWN_BIT_31_CONTROL", 1 << 31, true],
    ];
    for (const [name, flags, withRuleset] of matrix) {
      flagMatrix.push({
        name,
        flags: `0x${(flags >>> 0).toString(16)}`,
        withRuleset,
        errno: landlockRestrict(withRuleset ? rs.fd : -1, flags >>> 0),
      });
    }
  }
  const report: LandlockReport = {
    abi: spec.abi,
    handled: { fs: `0x${fsRights.toString(16)}`, net: `0x${netRights.toString(16)}`, scoped: `0x${scoped.toString(16)}` },
    noNewPrivs,
    createRuleset: rs.errno,
    addRules,
    restrict,
    control,
    after,
    flagMatrix,
    exec: null,
  };
  emit(report);
  if (rs.fd >= 0 && restrict.errno === 0) {
    const script = 'cat "$1" >/dev/null 2>&1; echo "denied-exit=$?"; printf "allowed-bytes=%s\\n" "$(wc -c < "$2")"';
    execve("/bin/sh", ["sh", "-c", script, "sh", spec.deniedFile, spec.allowedFile], { PATH: "/usr/bin:/bin" });
  }
}

// ---- seccomp ----------------------------------------------------------------------------

type Op =
  | { op: "ld"; off: number }
  | { op: "jeq" | "jge" | "jset"; k: number; t: string; f?: string }
  | { op: "ret"; k: number }
  | { op: "label"; name: string };

function assemble(ops: Op[]): Insn[] {
  const labels = new Map<string, number>();
  let n = 0;
  for (const o of ops) {
    if (o.op === "label") labels.set(o.name, n);
    else n += 1;
  }
  const out: Insn[] = [];
  for (const o of ops) {
    if (o.op === "label") continue;
    const at = out.length;
    if (o.op === "ld") out.push({ code: 0x20, jt: 0, jf: 0, k: o.off });
    else if (o.op === "ret") out.push({ code: 0x06, jt: 0, jf: 0, k: o.k });
    else {
      const code = o.op === "jeq" ? 0x15 : o.op === "jge" ? 0x35 : 0x45;
      const rel = (label: string | undefined) => {
        if (label === undefined) return 0;
        const target = labels.get(label);
        if (target === undefined) throw new Error(`unknown label ${label}`);
        const d = target - (at + 1);
        if (d < 0 || d > 255) throw new Error(`jump out of range to ${label}`);
        return d;
      };
      out.push({ code, jt: rel(o.t), jf: rel(o.f), k: o.k });
    }
  }
  return out;
}

/** System calls the characterization filter refuses with EPERM (R19.6 categories). */
const DENY_EPERM: Record<string, number> = {
  unshare: 272,
  setns: 308,
  mount: 165,
  umount2: 166,
  pivot_root: 155,
  chroot: 161,
  ptrace: 101,
  process_vm_readv: 310,
  process_vm_writev: 311,
  keyctl: 250,
  add_key: 248,
  request_key: 249,
  userfaultfd: 323,
  init_module: 175,
  finit_module: 313,
  delete_module: 176,
  kexec_load: 246,
  kexec_file_load: 320,
  bpf: 321,
  perf_event_open: 298,
  io_uring_setup: 425,
  io_uring_enter: 426,
  io_uring_register: 427,
  open_tree: 428,
  move_mount: 429,
  fsopen: 430,
  fsconfig: 431,
  fsmount: 432,
  fspick: 433,
  mount_setattr: 442,
};

const NAMESPACE_CLONE_FLAGS = Number(
  CLONE.NEWNS | CLONE.NEWCGROUP | CLONE.NEWUTS | CLONE.NEWIPC | CLONE.NEWUSER | CLONE.NEWPID | CLONE.NEWNET,
);

export function buildFilter(variant: "clone3-enosys" | "clone3-eperm"): Insn[] {
  const ENOSYS = 38;
  const EPERM = 1;
  const ops: Op[] = [
    { op: "ld", off: 4 },
    { op: "jeq", k: AUDIT_ARCH_X86_64, t: "native", f: "kill" },
    { op: "label", name: "native" },
    { op: "ld", off: 0 },
    { op: "jge", k: X32_SYSCALL_BIT, t: "enosys" },
    { op: "jeq", k: NR.clone3, t: "clone3" },
    { op: "jeq", k: NR.clone, t: "clone" },
    ...Object.values(DENY_EPERM).map((nr): Op => ({ op: "jeq", k: nr, t: "eperm" })),
    { op: "ret", k: SECCOMP_RET.ALLOW },
    { op: "label", name: "clone" },
    { op: "ld", off: 16 },
    { op: "jset", k: NAMESPACE_CLONE_FLAGS, t: "eperm" },
    { op: "ret", k: SECCOMP_RET.ALLOW },
    { op: "label", name: "clone3" },
    { op: "ret", k: SECCOMP_RET.ERRNO | (variant === "clone3-enosys" ? ENOSYS : EPERM) },
    { op: "label", name: "enosys" },
    { op: "ret", k: SECCOMP_RET.ERRNO | ENOSYS },
    { op: "label", name: "eperm" },
    { op: "ret", k: SECCOMP_RET.ERRNO | EPERM },
    { op: "label", name: "kill" },
    { op: "ret", k: SECCOMP_RET.KILL_PROCESS },
  ];
  return assemble(ops);
}

function seccompChecks(): Record<string, SeccompCheck> {
  const c = (r: { ret: number; errno: number }): SeccompCheck => ({ ret: r.ret, errno: r.errno });
  const pid = process.pid;
  return {
    getpid: c(sys(NR.getpid)),
    unshare: c(sys(NR.unshare, 0)),
    clone3: c(sys(NR.clone3, 0, 0)),
    setns: c(sys(NR.setns, -1, 0)),
    cloneNewUser: c(sys(NR.clone, CLONE.NEWUSER | CLONE.FS, 0, 0, 0, 0)),
    keyctl: c(sys(NR.keyctl, 0, -3, 0)),
    ioUringSetup: c(sys(NR.ioUringSetup, 0, 0)),
    perfEventOpen: c(sys(NR.perfEventOpen, 0, 0, -1, -1, 0)),
    processVmReadv: c(sys(NR.processVmReadv, pid, 0, 0, 0, 0, 0)),
    x32Getpid: c(sys(X32_SYSCALL_BIT | NR.getpid)),
  };
}

interface ExecSpec {
  path: string;
  argv: string[];
  env: Record<string, string>;
}

/** The shell between the filter and the runtime: prints the inherited filter state, then executes it. */
export const STATUS_WRAPPER = 'grep -E "^(Seccomp|NoNewPrivs):" /proc/self/status; exec "$0" "$@"';

function seccomp(spec: { variant: "clone3-enosys" | "clone3-eperm"; exec?: ExecSpec }): void {
  const before = seccompChecks();
  const program = encodeFilter(buildFilter(spec.variant));
  if (spec.exec) {
    // Exec mode: report first, then install and execute at once. A runtime that does not
    // treat the filter's clone3 refusal as "unavailable" may stall on its next thread
    // creation, so nothing of this runtime runs between the filter and the exec.
    const target = spec.exec;
    emit({ phase: "pre-install", variant: spec.variant, before, instructions: program.length / 8 });
    const exec = prepareExecve("/bin/sh", ["sh", "-c", STATUS_WRAPPER, target.path, ...target.argv.slice(1)], target.env);
    const nnp = prctl(PR.SET_NO_NEW_PRIVS, 1).errno;
    const installed = nnp === 0 ? installFilter(program) : -1;
    if (installed === 0) exec();
    emit({ phase: "install-failed", noNewPrivs: nnp, filter: installed });
    return;
  }
  const noNewPrivs = prctl(PR.SET_NO_NEW_PRIVS, 1).errno;
  const filter = noNewPrivs === 0 ? installFilter(program) : -1;
  const after = filter === 0 ? seccompChecks() : before;
  const report: SeccompReport = {
    arch: "x86_64",
    archToken: `0x${AUDIT_ARCH_X86_64.toString(16)}`,
    variant: spec.variant,
    before,
    install: { noNewPrivs, filter, instructions: program.length / 8 },
    after,
    status: parseStatus(readText("/proc/thread-self/status")),
  };
  emit(report);
}

// ---- netns-exec -----------------------------------------------------------------------------

function netnsExec(spec: { exec: ExecSpec }): void {
  emit({ interfaces: interfaces() });
  execve(spec.exec.path, spec.exec.argv, spec.exec.env);
}

// ---- bootstrap (inside the fresh namespaces, as root of the new user namespace) ---------------

interface BootstrapSpec {
  newRoot: string;
  workspace: string;
  runtimeBinds: string[];
  hostHome: string;
  windowsDriveRoot: string;
}

function mountPoints(): string[] {
  const text = readText("/proc/self/mountinfo") ?? "";
  return text
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => l.split(" ")[4]!);
}

function mnt(source: string | null, target: string, fstype: string | null, flags: number, data: string | null): number {
  const s = source === null ? null : cstr(source);
  const t = cstr(target);
  const f = fstype === null ? null : cstr(fstype);
  const d = data === null ? null : cstr(data);
  return e(NR.mount, s, t, f, flags, d);
}

function bootstrap(spec: BootstrapSpec): void {
  const cgroupView = (readText("/proc/self/cgroup") ?? "").trim() || null;
  const ns = nsLinks("/proc/self");
  const hostname = { errno: (() => { const n = cstr("afw-char-worker"); return e(NR.sethostname, n, n.length - 1); })(), value: (readText("/proc/sys/kernel/hostname") ?? "").trim() || null };
  const ifaces = interfaces();
  const loopbackUpErr = loopbackUp();
  const net = {
    interfaces: ifaces,
    loopbackUp: loopbackUpErr,
    loopbackRoundTrip: loopbackRoundTrip(),
    externalConnect: tcpConnect([192, 0, 2, 1], 9),
  };

  const makePrivate = mnt(null, "/", null, MS.REC | MS.PRIVATE, null);
  const sharedAfterPrivate = (readText("/proc/self/mountinfo") ?? "").split("\n").filter((l) => / shared:\d+/.test(l)).length;
  const root = spec.newRoot;
  const newRootTmpfs = mnt("tmpfs", root, "tmpfs", MS.NOSUID | MS.NODEV, "mode=0755,size=16m");
  const binds: { target: string; errno: number }[] = [];
  let readOnlyRemount = 0;
  let pivotRoot = -1;
  let detachOldRoot = -1;
  let procMount = -1;
  if (newRootTmpfs === 0) {
    for (const d of ["proc", "dev", "oldroot", "ws", "tmp"]) fs.mkdirSync(path.join(root, d), { recursive: true });
    for (const src of spec.runtimeBinds) {
      const target = path.join(root, src);
      fs.mkdirSync(target, { recursive: true });
      const err = mnt(src, target, null, MS.BIND, null);
      binds.push({ target: src, errno: err });
      if (err === 0) {
        const ro = mnt(null, target, null, MS.BIND | MS.REMOUNT | MS.RDONLY, null);
        if (ro !== 0 && readOnlyRemount === 0) readOnlyRemount = ro;
      }
    }
    fs.writeFileSync(path.join(root, "dev", "null"), "");
    binds.push({ target: "/dev/null", errno: mnt("/dev/null", path.join(root, "dev", "null"), null, MS.BIND, null) });
    binds.push({ target: "/ws", errno: mnt(spec.workspace, path.join(root, "ws"), null, MS.BIND, null) });
    // proc for this PID namespace is mounted while the host's proc is still visible in
    // this mount namespace: the kernel refuses a proc mount that would be more revealing
    // than an existing, fully visible one, and after the old root is detached none is left.
    procMount = mnt("proc", path.join(root, "proc"), "proc", MS.NOSUID | MS.NODEV | MS.NOEXEC, null);
    const rootC = cstr(root);
    e(NR.chdir, rootC);
    const dot = cstr(".");
    const old = cstr("oldroot");
    pivotRoot = e(NR.pivotRoot, dot, old);
    e(NR.chdir, cstr("/"));
    if (pivotRoot === 0) {
      const MNT_DETACH = 2;
      detachOldRoot = e(NR.umount2, cstr("/oldroot"), MNT_DETACH);
      if (detachOldRoot === 0) e(NR.rmdir, cstr("/oldroot"));
    }
  }
  const pathCheck = (p: string) => openCheck(p, O.PATH);
  const wsFile = "/ws/afw-char-written";
  const workspaceWrite = openCheck(wsFile, O.WRONLY | O.CREAT | O.TRUNC);
  if (workspaceWrite === 0) e(NR.unlink, cstr(wsFile));
  const runtimeProbe = spec.runtimeBinds.length > 0 ? path.join(spec.runtimeBinds[0]!, "sh") : "/usr/bin/sh";
  const probes = {
    oldRoot: pathCheck("/oldroot"),
    hostHome: pathCheck(spec.hostHome),
    windowsDriveRoot: pathCheck(spec.windowsDriveRoot),
    runtimeRead: openCheck(runtimeProbe, O.RDONLY),
    readOnlyWrite: openCheck(path.join(spec.runtimeBinds[0] ?? "/usr/bin", "afw-char-probe"), O.WRONLY | O.CREAT),
    workspaceWrite,
  };
  let descriptorTargets: string[] = [];
  try {
    descriptorTargets = fs.readdirSync("/proc/self/fd").map((fd) => {
      try {
        return `${fd}:${fs.readlinkSync(`/proc/self/fd/${fd}`)}`;
      } catch {
        return `${fd}:unreadable`;
      }
    });
  } catch {
    descriptorTargets = ["unreadable"];
  }
  const mountList = mountPoints();

  const capLast = Number((readText("/proc/sys/kernel/cap_last_cap") ?? "40").trim());
  let boundingDrop = 0;
  for (let cap = 0; cap <= capLast; cap++) {
    const r = prctl(PR.CAPBSET_DROP, cap).errno;
    if (r !== 0 && boundingDrop === 0) boundingDrop = r;
  }
  const ambientClear = prctl(PR.CAP_AMBIENT, PR.CAP_AMBIENT_CLEAR_ALL).errno;
  const setgroupsClear = e(NR.setgroups, 0, 0);
  const setresuidNonZero = e(NR.setresuid, 1, 1, 1);
  const capset = capsetZero();
  const noNewPrivs = prctl(PR.SET_NO_NEW_PRIVS, 1).errno;
  const report: BootstrapReport = {
    pid: process.pid,
    ns,
    cgroupView,
    hostname,
    net,
    mount: {
      makePrivate,
      sharedAfterPrivate,
      newRootTmpfs,
      binds,
      readOnlyRemount,
      pivotRoot,
      detachOldRoot,
      procMount,
      mountPoints: mountList,
      probes,
      descriptorTargets,
    },
    identity: {
      boundingDrop,
      ambientClear,
      capset,
      setgroupsClear,
      setresuidNonZero,
      noNewPrivs,
      status: parseStatus(readText("/proc/self/status")),
    },
  };
  emit(report);
  // Hold until the supervisor has inspected this process from outside and kills it.
  readFd(0, false);
}

// ---- launch (the supervisor of one or more clone3 children) -----------------------------------

interface LaunchSpec {
  mode: "delegated-scope" | "no-cgroup";
  bun: string;
  childScript: string;
  helperSource: string;
  uid: number;
  gid: number;
  subuid: { start: number; count: number } | null;
  subgid: { start: number; count: number } | null;
  helpers: { newuidmap: string; newgidmap: string } | null;
  bootstrap: BootstrapSpec;
  bootstrapEnv: Record<string, string>;
  budgetMs: number;
}

function cgroupPathOfSelf(): string {
  const line = (readText("/proc/self/cgroup") ?? "").split("\n").find((l) => l.startsWith("0::"));
  return line ? line.slice(3) : "/";
}

function writeFile(p: string, text: string): number {
  try {
    fs.writeFileSync(p, text);
    return 0;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "";
    return ({ EPERM: 1, ENOENT: 2, EACCES: 13, EBUSY: 16, EINVAL: 22, ENOTSUP: 95, EOPNOTSUPP: 95 } as Record<string, number>)[code] ?? 255;
  }
}

function waitUnpopulated(leafDir: string, budgetMs: number): string | null {
  const eventsPath = path.join(leafDir, "cgroup.events");
  const populated = () => /populated (\d)/.exec(readText(eventsPath) ?? "")?.[1] ?? null;
  const deadline = Date.now() + budgetMs;
  let value = populated();
  while (value === "1" && Date.now() < deadline) {
    const o = openFd(eventsPath, O.RDONLY | O.CLOEXEC);
    if (o.fd < 0) break;
    readFd(o.fd, false);
    pollPri(o.fd, Math.max(1, deadline - Date.now()));
    closeFd(o.fd);
    value = populated();
  }
  return value;
}

function killLeaf(leafDir: string | null, pidfd: number, budgetMs: number): KillResult {
  const cgroupKill = leafDir ? writeFile(path.join(leafDir, "cgroup.kill"), "1") : pidfdSendSignal(pidfd, 9);
  const w = waitPidfd(pidfd);
  const populatedAfter = leafDir ? waitUnpopulated(leafDir, budgetMs) : null;
  return { cgroupKill, waitid: w.errno, siCode: w.siCode, siStatus: w.siStatus, populatedAfter };
}

function launch(spec: LaunchSpec): void {
  const helper = loadLaunchHelper(spec.helperSource);
  const report: LaunchReport = {
    mode: spec.mode,
    scope: null,
    worker: null,
    cgroupnsAtClone: null,
    pidsLimit: null,
    memoryLimit: null,
    cleanup: { leavesRemoved: [], leavesLeft: [], selfRestored: -1, supervisorRemoved: -1 },
  };
  const leaves: string[] = [];
  let scopeDir: string | null = null;
  let supDir: string | null = null;
  const mkLeaf = (name: string): string | null => {
    if (!scopeDir) return null;
    const dir = path.join(scopeDir, name);
    try {
      fs.mkdirSync(dir);
      leaves.push(dir);
      return dir;
    } catch {
      return null;
    }
  };

  if (spec.mode === "delegated-scope") {
    scopeDir = path.join("/sys/fs/cgroup", cgroupPathOfSelf());
    const st = fs.statSync(scopeDir);
    const controllers = (readText(path.join(scopeDir, "cgroup.controllers")) ?? "").trim().split(/\s+/).filter(Boolean);
    supDir = path.join(scopeDir, "afw-char-supervisor");
    let supervisorMove = 255;
    try {
      fs.mkdirSync(supDir);
      supervisorMove = writeFile(path.join(supDir, "cgroup.procs"), String(process.pid));
    } catch {
      supDir = null;
    }
    const enableControllers = supervisorMove === 0 ? writeFile(path.join(scopeDir, "cgroup.subtree_control"), "+memory +pids") : 255;
    const enabled = (readText(path.join(scopeDir, "cgroup.subtree_control")) ?? "").trim().split(/\s+/).filter(Boolean);
    report.scope = { path: scopeDir, ownedByUser: st.uid === spec.uid, controllers, supervisorMove, enableControllers, enabled };
  }

  // The worker: every namespace at clone time, placement, a process handle, the id-map
  // handoff through the child's process directory, then the bootstrap.
  const leaf = mkLeaf("afw-char-w1");
  if (leaf) {
    const written = String(256 * 1024 * 1024);
    writeFile(path.join(leaf, "pids.max"), "64");
    writeFile(path.join(leaf, "memory.max"), written);
    report.memoryLimit = {
      written,
      readBack: (readText(path.join(leaf, "memory.max")) ?? "").trim() || null,
      eventsReadable: readText(path.join(leaf, "memory.events")) !== null,
    };
  }
  const leafFd = leaf ? openDir(leaf).fd : -1;
  const io = { stdin: pipeAbove(10), stdout: pipeAbove(10), barrier: pipeAbove(10), ready: pipeAbove(10) };
  let flags = CLONE.NEWUSER | CLONE.NEWNS | CLONE.NEWPID | CLONE.NEWNET | CLONE.NEWIPC | CLONE.NEWUTS | CLONE.PIDFD;
  if (leafFd >= 0) flags |= CLONE.INTO_CGROUP;
  const nsParent = nsLinks("/proc/self");
  const spawned = helper.spawn({
    flags,
    cgroupFd: leafFd,
    stdinFd: io.stdin.r,
    stdoutFd: io.stdout.w,
    barrierFd: io.barrier.r,
    readyFd: io.ready.w,
    newCgroupAfter: true,
    path: spec.bun,
    argv: [spec.bun, spec.childScript, "bootstrap", JSON.stringify(spec.bootstrap)],
    env: spec.bootstrapEnv,
  });
  const procDir = `/proc/${spawned.pid}`;
  const placement = spawned.pid > 0 ? (readText(`${procDir}/cgroup`) ?? "").trim() : null;
  const nsChild = spawned.pid > 0 ? nsLinks(procDir) : {};
  for (const fd of [io.stdin.r, io.stdout.w, io.barrier.r, io.ready.w]) closeFd(fd);
  if (leafFd >= 0) closeFd(leafFd);

  if (spawned.pid > 0) {
    readFd(io.ready.r, false); // end-of-file: the child holds only its declared descriptors
    closeFd(io.ready.r);
    let descriptors: string | null = null;
    try {
      descriptors = fs.readdirSync(`${procDir}/fd`).map(Number).sort((x, y) => x - y).join(",");
    } catch {
      descriptors = null;
    }
    const pidfdValid = pidfdSendSignal(spawned.pidfd, 0);
    const pd = openDir(procDir);
    const idmap: NonNullable<LaunchReport["worker"]>["idmap"] = {
      helperMapping: null,
      procDirOpen: pd.errno,
      multiRangeWrite: -1,
      setgroupsWrite: -1,
      uidMapWrite: -1,
      gidMapWrite: -1,
      uidMapRead: null,
      gidMapRead: null,
    };
    if (pd.fd >= 0) {
      if (spec.helpers && spec.subuid && spec.subgid) {
        const run = (bin: string, own: number, range: { start: number; count: number }) => {
          const args = ["0", String(own), "1", "1", String(range.start), String(range.count)];
          const attempts: { form: string; exitCode: number | null; stderrTail: string }[] = [];
          const forms: [string, string[], (number | "ignore" | "pipe")[]][] = [
            ["descriptor", [bin, "fd:3", ...args], ["ignore", "ignore", "pipe", pd.fd]],
            ["pid", [bin, String(spawned.pid), ...args], ["ignore", "ignore", "pipe"]],
          ];
          for (const [form, argv, stdio] of forms) {
            const r = Bun.spawnSync(argv, { stdio: stdio as never, timeout: 30_000 });
            attempts.push({ form, exitCode: r.exitCode, stderrTail: (r.stderr?.toString() ?? "").slice(-300) });
            if (r.exitCode === 0) break;
          }
          return attempts;
        };
        idmap.helperMapping = {
          uid: run(spec.helpers.newuidmap, spec.uid, spec.subuid),
          gid: run(spec.helpers.newgidmap, spec.gid, spec.subgid),
        };
      } else {
        const sub = spec.subuid ?? { start: 100000, count: 65536 };
        idmap.multiRangeWrite = writeAt(pd.fd, "uid_map", `0 ${spec.uid} 1\n1 ${sub.start} ${sub.count}\n`);
        idmap.setgroupsWrite = writeAt(pd.fd, "setgroups", "deny");
        idmap.uidMapWrite = writeAt(pd.fd, "uid_map", `0 ${spec.uid} 1\n`);
        idmap.gidMapWrite = writeAt(pd.fd, "gid_map", `0 ${spec.gid} 1\n`);
      }
      idmap.uidMapRead = readAt(pd.fd, "uid_map");
      idmap.gidMapRead = readAt(pd.fd, "gid_map");
      closeFd(pd.fd);
    }
    writeFd(io.barrier.w, "g");
    closeFd(io.barrier.w);
    const line = readFd(io.stdout.r, true).trim();
    let bootstrapReport: BootstrapReport | null = null;
    let bootstrapError: string | null = null;
    try {
      bootstrapReport = JSON.parse(line) as BootstrapReport;
    } catch {
      bootstrapError = line.length > 0 ? `unparseable bootstrap line: ${line.slice(0, 200)}` : "the bootstrap closed its output without a report";
    }
    const outside = {
      cgroup: (() => {
        const t = readText(`${procDir}/cgroup`);
        return t === null ? null : t.trim().replace(/^0::/, "");
      })(),
      nsCgroup: (() => {
        try {
          return fs.readlinkSync(`${procDir}/ns/cgroup`);
        } catch {
          return null;
        }
      })(),
      status: readText(`${procDir}/status`) === null ? null : parseStatus(readText(`${procDir}/status`)),
      mountInfoReadable: readText(`${procDir}/mountinfo`) !== null,
    };
    const kill = killLeaf(leaf, spawned.pidfd, spec.budgetMs);
    closeFd(io.stdin.w);
    closeFd(io.stdout.r);
    closeFd(spawned.pidfd);
    report.worker = {
      clone3: { errno: 0, flags: `0x${flags.toString(16)}`, pid: spawned.pid, pidfdValid },
      placementAtCreation: { observed: placement ? placement.replace(/^0::/, "") : null, expected: leaf ? leaf.replace(/^\/sys\/fs\/cgroup/, "") : null },
      nsParent,
      nsChildBeforeExec: nsChild,
      descriptorsBeforeExec: descriptors,
      idmap,
      bootstrap: bootstrapReport,
      bootstrapError,
      outside,
      kill,
    };
  } else {
    for (const fd of [io.stdin.w, io.stdout.r, io.barrier.w, io.ready.r]) closeFd(fd);
    report.worker = {
      clone3: { errno: spawned.errno, flags: `0x${flags.toString(16)}`, pid: null, pidfdValid: -1 },
      placementAtCreation: { observed: null, expected: leaf ? leaf.replace(/^\/sys\/fs\/cgroup/, "") : null },
      nsParent,
      nsChildBeforeExec: {},
      descriptorsBeforeExec: null,
      idmap: { helperMapping: null, procDirOpen: -1, multiRangeWrite: -1, setgroupsWrite: -1, uidMapWrite: -1, gidMapWrite: -1, uidMapRead: null, gidMapRead: null },
      bootstrap: null,
      bootstrapError: "clone3 refused",
      outside: { cgroup: null, nsCgroup: null, status: null, mountInfoReadable: false },
      kill: { cgroupKill: -1, waitid: -1, siCode: null, siStatus: null, populatedAfter: null },
    };
  }

  if (spec.mode === "delegated-scope" && scopeDir) {
    // A cgroup namespace requested at clone time together with placement.
    const leaf2 = mkLeaf("afw-char-w2");
    if (leaf2) {
      const fd2 = openDir(leaf2).fd;
      const p = { stdin: pipeAbove(10), stdout: pipeAbove(10), barrier: pipeAbove(10), ready: pipeAbove(10) };
      const s = helper.spawn({
        flags: CLONE.NEWUSER | CLONE.NEWCGROUP | CLONE.INTO_CGROUP | CLONE.PIDFD,
        cgroupFd: fd2,
        stdinFd: p.stdin.r,
        stdoutFd: p.stdout.w,
        barrierFd: p.barrier.r,
        readyFd: p.ready.w,
        newCgroupAfter: false,
        path: "/bin/cat",
        argv: ["cat", "/proc/self/cgroup"],
        env: {},
      });
      for (const fd of [p.stdin.r, p.stdout.w, p.barrier.r, p.ready.w, fd2]) closeFd(fd);
      let insideView: string | null = null;
      if (s.pid > 0) {
        readFd(p.ready.r, false);
        writeFd(p.barrier.w, "g");
        closeFd(p.barrier.w);
        insideView = readFd(p.stdout.r, false).trim() || null;
        waitPidfd(s.pidfd);
        closeFd(s.pidfd);
      } else {
        closeFd(p.barrier.w);
      }
      for (const fd of [p.stdin.w, p.stdout.r, p.ready.r]) closeFd(fd);
      waitUnpopulated(leaf2, spec.budgetMs);
      report.cgroupnsAtClone = { errno: s.errno, insideView, leaf: leaf2.replace(/^\/sys\/fs\/cgroup/, "") };
    }

    // The process-count limit over descendants, including double forks.
    const leaf3 = mkLeaf("afw-char-w3");
    if (leaf3) {
      const max = 3;
      writeFile(path.join(leaf3, "pids.max"), String(max));
      const fd3 = openDir(leaf3).fd;
      const p = { stdin: pipeAbove(10), stdout: pipeAbove(10), barrier: pipeAbove(10), ready: pipeAbove(10) };
      // An asynchronous list starts with stdin on /dev/null, so the pipe is kept on
      // descriptor 3 for the double-forked readers that must stay alive.
      const script = "exec 3<&0 ; ( cat <&3 & ) ; ( cat <&3 & ) ; ( cat <&3 & ) ; ( cat <&3 & ) ; echo forked ; exec cat";
      const s = helper.spawn({
        flags: CLONE.NEWUSER | CLONE.NEWPID | CLONE.INTO_CGROUP | CLONE.PIDFD,
        cgroupFd: fd3,
        stdinFd: p.stdin.r,
        stdoutFd: p.stdout.w,
        barrierFd: p.barrier.r,
        readyFd: p.ready.w,
        newCgroupAfter: false,
        path: "/bin/sh",
        argv: ["sh", "-c", script],
        env: { PATH: "/usr/bin:/bin" },
      });
      for (const fd of [p.stdin.r, p.stdout.w, p.barrier.r, p.ready.w, fd3]) closeFd(fd);
      let forkedLine = false;
      let current: number | null = null;
      let eventsMax: number | null = null;
      let kill: KillResult = { cgroupKill: -1, waitid: -1, siCode: null, siStatus: null, populatedAfter: null };
      if (s.pid > 0) {
        readFd(p.ready.r, false);
        writeFd(p.barrier.w, "g");
        closeFd(p.barrier.w);
        forkedLine = readFd(p.stdout.r, true).trim() === "forked";
        current = Number((readText(path.join(leaf3, "pids.current")) ?? "").trim()) || null;
        const ev = /max (\d+)/.exec(readText(path.join(leaf3, "pids.events")) ?? "");
        eventsMax = ev ? Number(ev[1]) : null;
        kill = killLeaf(leaf3, s.pidfd, spec.budgetMs);
        closeFd(s.pidfd);
      } else {
        closeFd(p.barrier.w);
      }
      for (const fd of [p.stdin.w, p.stdout.r, p.ready.r]) closeFd(fd);
      report.pidsLimit = { max, current, eventsMax, forkedLine, kill };
    }
  }

  // Cleanup of exactly what this launch created: its leaves, then the supervisor cgroup.
  for (const dir of leaves.reverse()) {
    try {
      fs.rmdirSync(dir);
      report.cleanup.leavesRemoved.push(dir.replace(/^\/sys\/fs\/cgroup/, ""));
    } catch {
      report.cleanup.leavesLeft.push(dir.replace(/^\/sys\/fs\/cgroup/, ""));
    }
  }
  if (scopeDir && supDir) {
    writeFile(path.join(scopeDir, "cgroup.subtree_control"), "-memory -pids");
    report.cleanup.selfRestored = writeFile(path.join(scopeDir, "cgroup.procs"), String(process.pid));
    try {
      fs.rmdirSync(supDir);
      report.cleanup.supervisorRemoved = 0;
    } catch {
      report.cleanup.supervisorRemoved = 16;
      report.cleanup.leavesLeft.push(supDir.replace(/^\/sys\/fs\/cgroup/, ""));
    }
  }
  emit(report);
}

// ---- entry -----------------------------------------------------------------------------------

function main(): void {
  const [mode, raw] = [process.argv[2], process.argv[3]];
  const spec = raw ? JSON.parse(raw) : {};
  switch (mode) {
    case "userns-report":
      return usernsReport();
    case "landlock":
      return landlock(spec as LandlockSpec);
    case "seccomp":
      return seccomp(spec as { variant: "clone3-enosys" | "clone3-eperm"; exec?: ExecSpec });
    case "netns-exec":
      return netnsExec(spec as { exec: ExecSpec });
    case "bootstrap":
      return bootstrap(spec as BootstrapSpec);
    case "launch":
      return launch(spec as LaunchSpec);
    default:
      fs.writeSync(2, `unknown probe child mode: ${String(mode)}\n`);
      process.exit(2);
  }
}

if (import.meta.main) main();
