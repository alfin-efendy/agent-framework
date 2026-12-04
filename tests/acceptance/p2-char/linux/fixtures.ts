// Facility doubles for the offline self-tests of the Linux characterization record
// (plan task P2-CHAR-LNX). Original, synthetic values shaped like a WSL2 host whose
// kernel offers the facilities but whose distribution lacks the id-mapping helpers.
// Used only by `char-linux.test.ts`; never by the live probe.

import type { CgroupRoute, LinuxFacilityPort } from "./port.ts";
import type { BootstrapReport, KillResult, LaunchReport, Measurements, ProcStatus, SeccompReport } from "./types.ts";

const ZERO = "0000000000000000";

export function status(over: Partial<ProcStatus> = {}): ProcStatus {
  return {
    uid: "0\t0\t0\t0",
    gid: "0\t0\t0\t0",
    groups: "65534",
    capInh: ZERO,
    capPrm: ZERO,
    capEff: ZERO,
    capBnd: ZERO,
    capAmb: ZERO,
    noNewPrivs: "1",
    seccomp: "0",
    seccompFilters: "0",
    threads: "4",
    ...over,
  };
}

export function killed(): KillResult {
  return { cgroupKill: 0, waitid: 0, siCode: 2, siStatus: 9, populatedAfter: "0" };
}

export function bootstrapReport(): BootstrapReport {
  return {
    pid: 1,
    ns: { user: "user:[2]", mnt: "mnt:[2]", pid: "pid:[2]", net: "net:[2]", ipc: "ipc:[2]", uts: "uts:[2]", cgroup: "cgroup:[3]" },
    cgroupView: "0::/",
    hostname: { errno: 0, value: "afw-char-worker" },
    net: { interfaces: ["lo"], loopbackUp: 0, loopbackRoundTrip: 0, externalConnect: 101 },
    mount: {
      makePrivate: 0,
      sharedAfterPrivate: 0,
      newRootTmpfs: 0,
      binds: [
        { target: "/usr/bin", errno: 0 },
        { target: "/dev/null", errno: 0 },
        { target: "/ws", errno: 0 },
      ],
      readOnlyRemount: 0,
      pivotRoot: 0,
      detachOldRoot: 0,
      procMount: 0,
      mountPoints: ["/", "/usr/bin", "/dev/null", "/ws", "/proc"],
      probes: { oldRoot: 2, hostHome: 2, windowsDriveRoot: 2, runtimeRead: 0, readOnlyWrite: 30, workspaceWrite: 0 },
      descriptorTargets: ["0:pipe:[1]", "1:pipe:[2]", "2:pipe:[3]"],
    },
    identity: { boundingDrop: 0, ambientClear: 0, capset: 0, setgroupsClear: 1, setresuidNonZero: 22, noNewPrivs: 0, status: status() },
  };
}

export function launchReport(): LaunchReport {
  const leaf = "/user.slice/u/app.slice/afw-char-x.scope/afw-char-w1";
  return {
    mode: "delegated-scope",
    scope: { path: "/sys/fs/cgroup/user.slice/u/app.slice/afw-char-x.scope", ownedByUser: true, controllers: ["cpu", "memory", "pids"], supervisorMove: 0, enableControllers: 0, enabled: ["memory", "pids"] },
    worker: {
      clone3: { errno: 0, flags: "0x27e021000", pid: 4242, pidfdValid: 0 },
      placementAtCreation: { observed: leaf, expected: leaf },
      nsParent: { user: "user:[1]", mnt: "mnt:[1]", pid: "pid:[1]", net: "net:[1]", ipc: "ipc:[1]", uts: "uts:[1]", cgroup: "cgroup:[1]" },
      nsChildBeforeExec: { user: "user:[2]", mnt: "mnt:[2]", pid: "pid:[2]", net: "net:[2]", ipc: "ipc:[2]", uts: "uts:[2]", cgroup: "cgroup:[1]" },
      descriptorsBeforeExec: "0,1,2,3",
      idmap: {
        helperMapping: null,
        procDirOpen: 0,
        multiRangeWrite: 1,
        setgroupsWrite: 0,
        uidMapWrite: 0,
        gidMapWrite: 0,
        uidMapRead: "         0       1000          1\n",
        gidMapRead: "         0       1000          1\n",
      },
      bootstrap: bootstrapReport(),
      bootstrapError: null,
      outside: { cgroup: leaf, nsCgroup: "cgroup:[3]", status: status(), mountInfoReadable: true },
      kill: killed(),
    },
    cgroupnsAtClone: { errno: 0, insideView: "0::/../afw-char-w2", leaf: "/user.slice/u/app.slice/afw-char-x.scope/afw-char-w2" },
    pidsLimit: { max: 3, current: 3, eventsMax: 2, forkedLine: true, kill: killed() },
    memoryLimit: { written: "268435456", readBack: "268435456", eventsReadable: true },
    cleanup: { leavesRemoved: [leaf], leavesLeft: [], selfRestored: 0, supervisorRemoved: 0 },
  };
}

export function seccompReport(): SeccompReport {
  const ok = (ret: number) => ({ ret, errno: 0 });
  const err = (errno: number) => ({ ret: -1, errno });
  return {
    arch: "x86_64",
    archToken: "0xc000003e",
    variant: "clone3-enosys",
    before: { getpid: ok(10), unshare: ok(0), clone3: err(22), setns: err(9), cloneNewUser: err(22), x32Getpid: ok(10) },
    install: { noNewPrivs: 0, filter: 0, instructions: 44 },
    after: { getpid: ok(10), unshare: err(1), clone3: err(38), setns: err(1), cloneNewUser: err(1), x32Getpid: err(38) },
    status: status({ seccomp: "2", seccompFilters: "1", capEff: ZERO }),
  };
}

/** A complete measurement set shaped like this kind of host. */
export function machineLikeMeasurements(): Measurements {
  return {
    host: {
      mode: "wsl2",
      kernelRelease: "6.18.0-test-WSL2",
      kernelVersion: "#1 SMP",
      machine: "x86_64",
      osRelease: { id: "fixture-os", versionId: "1.0", prettyName: "Fixture OS 1.0" },
      wslDistroName: "fixture-distro",
      uid: 1000,
      gid: 1000,
      cmdline: "console=hvc0",
      kernelConfig: { CONFIG_AUDIT: "y", CONFIG_LSM: "landlock,lockdown,yama", CONFIG_IA32_EMULATION: "y", CONFIG_X86_X32_ABI: "y" },
    },
    lsm: { listModules: { ok: true, ids: [100, 110, 105] }, securityfsList: null, configLsm: "landlock,lockdown,yama", cmdlineLsm: null },
    landlockAbi: { abi: 7, abiErrno: null, errata: 7 },
    landlock: {
      status: "ran",
      exitCode: 0,
      signal: null,
      stderrTail: "",
      report: {
        abi: 7,
        handled: { fs: "0xffff", net: "0x3", scoped: "0x3" },
        noNewPrivs: 0,
        createRuleset: 0,
        addRules: [{ target: "allowed-dir", errno: 0 }],
        restrict: { flags: "0x2", errno: 0 },
        control: { allowedRead: 0, deniedRead: 0, readOnlyWrite: 0, tcpAllowedPort: 0, tcpOtherPort: 0, signalOutside: 0, abstractUnixOutside: 0 },
        after: { allowedRead: 0, deniedRead: 13, readOnlyWrite: 13, tcpAllowedPort: 0, tcpOtherPort: 13, signalOutside: 1, abstractUnixOutside: 1 },
        flagMatrix: [
          { name: "LOG_SAME_EXEC_OFF", flags: "0x1", withRuleset: true, errno: 0 },
          { name: "LOG_SUBDOMAINS_OFF", flags: "0x4", withRuleset: true, errno: 0 },
          { name: "LOG_SUBDOMAINS_OFF_WITHOUT_RULESET", flags: "0x4", withRuleset: false, errno: 0 },
          { name: "TSYNC", flags: "0x8", withRuleset: true, errno: 22 },
          { name: "UNKNOWN_BIT_31_CONTROL", flags: "0x80000000", withRuleset: true, errno: 22 },
        ],
        exec: { deniedExit: 1, allowedBytes: 35, raw: "denied-exit=1\nallowed-bytes=35" },
      },
    },
    audit: {
      netlinkAuditGet: { socketErrno: 0, sendErrno: 0, replyType: 2, replyErrno: 1 },
      readlogBind: 1,
      dmesgRestrict: 0,
      kernelLogReadable: true,
      kernelLogErrno: null,
      landlockRecordsInKernelLog: 0,
      cmdlineAudit: null,
    },
    userns: {
      maxUserNamespaces: 1000,
      run: { status: "ran", exitCode: 0, signal: null, stderrTail: "", report: { uidMap: "0 1000 1", gidMap: "0 1000 1", setgroups: "deny", uidInside: 0, gidInside: 0 } },
    },
    helpers: {
      newuidmap: { name: "newuidmap", path: null, version: null, setuid: null, fileCapabilities: null },
      newgidmap: { name: "newgidmap", path: null, version: null, setuid: null, fileCapabilities: null },
      others: [{ name: "unshare", path: "/usr/bin/unshare", version: "unshare 2.x", setuid: false, fileCapabilities: null }],
    },
    subids: {
      subuid: { readable: true, ranges: [{ start: 100000, count: 65536 }] },
      subgid: { readable: true, ranges: [{ start: 100000, count: 65536 }] },
      nsswitchSubid: null,
    },
    cgroup: {
      mount: { present: true, mountPoint: "/sys/fs/cgroup", options: "rw nsdelegate", nsdelegate: true },
      rootControllers: ["cpu", "memory", "pids"],
      ownCgroup: { path: "/init.scope", writable: false, procsWritable: false },
      userManager: { reachable: true, state: "running", delegatedPath: "/sys/fs/cgroup/user.slice/u", ownedByUser: true, controllers: ["cpu", "memory", "pids"] },
    },
    launch: { status: "ran", exitCode: 0, signal: null, stderrTail: "", report: launchReport() },
    seccomp: {
      kernel: { actionsAvail: "kill_process errno allow", filterConfig: "y", ia32Config: "y", x32Config: "y" },
      filter: { status: "ran", exitCode: 0, signal: null, stderrTail: "", report: seccompReport() },
      runtimes: [
        { runtime: "bun", variant: "clone3-enosys", ran: true, exitCode: 0, signal: null, filterInstalled: true, wrapperStatus: { seccomp: "2", noNewPrivs: "1" }, report: { threads: 5, seccomp: "2", noNewPrivs: "1", spawnStatus: 0 }, versionLine: null, error: null, stderrTail: "" },
        { runtime: "bun", variant: "clone3-eperm", ran: true, exitCode: null, signal: "SIGKILL", filterInstalled: true, wrapperStatus: { seccomp: "2", noNewPrivs: "1" }, report: null, versionLine: null, error: "killed at the end of its budget", stderrTail: "" },
        { runtime: "harness:claude", variant: "clone3-enosys", ran: true, exitCode: 0, signal: null, filterInstalled: true, wrapperStatus: { seccomp: "2", noNewPrivs: "1" }, report: null, versionLine: "1.0.0 (Claude Code)", error: null, stderrTail: "" },
      ],
    },
    wsl: {
      interop: { binfmtRegistered: true, binfmtState: "enabled", wslConfInterop: null, interopEnv: true },
      automount: { wslConfAutomount: null, root: "/mnt/", driveMounts: [{ mountPoint: "/mnt/x", fsType: "9p", source: "drvfs" }] },
      windowsShares: [{ mountPoint: "/usr/lib/wsl/drivers", fsType: "9p", source: "drivers" }],
      pathEntriesOnWindowsMounts: 3,
    },
    harnesses: [
      {
        id: "claude",
        pin: "1.0.0",
        binary: "<home>/tools/claude",
        elf: true,
        skippedCandidates: [],
        version: { exitCode: 0, line: "1.0.0 (Claude Code)", matchesPin: true },
        help: { exitCode: 0, firstLine: "Usage: claude" },
        preAuthStart: { args: ["-p", "x"], exitCode: 1, signal: null, outputHead: "Not logged in", stoppedBeforeAuth: true, stopReason: "authentication-required", containment: { loopbackOnly: true, interfaces: ["lo"] } },
        freshHomeEntries: [".claude"],
      },
      { id: "codex", pin: null, binary: null, elf: null, skippedCandidates: [], version: null, help: null, preAuthStart: null, freshHomeEntries: [] },
    ],
    runtimeVersions: { bun: "1.4.1", node: "v22.0.0", glibc: "2.39", pidfdSpawn: true },
  };
}

/** A port that replays a measurement set and records which probes were asked to run. */
export function replayPort(m: Measurements, calls: string[] = []): LinuxFacilityPort & { routes: CgroupRoute[] } {
  const routes: CgroupRoute[] = [];
  return {
    routes,
    host: () => (calls.push("host"), m.host),
    lsm: () => m.lsm,
    landlockAbi: () => m.landlockAbi,
    kernelLogLandlockLines: () => 0,
    landlock: () => (calls.push("landlock"), m.landlock),
    audit: () => m.audit,
    userns: () => m.userns,
    helpers: () => m.helpers,
    subids: () => m.subids,
    cgroup: () => m.cgroup,
    launch: (route) => (calls.push("launch"), routes.push(route), m.launch),
    seccompKernel: () => m.seccomp.kernel,
    seccompFilter: () => (calls.push("seccomp"), m.seccomp.filter),
    runtimes: () => (calls.push("runtimes"), m.seccomp.runtimes),
    wsl: () => m.wsl,
    harnesses: () => m.harnesses,
    runtimeVersions: () => m.runtimeVersions,
  };
}
