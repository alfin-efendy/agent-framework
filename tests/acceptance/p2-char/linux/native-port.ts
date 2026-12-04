// The live facility port of the Linux characterization probe (plan task P2-CHAR-LNX).
// Measures the running Linux or WSL2 host as the unprivileged probe user, writing only
// under this run's scratch directory. Nothing here changes a distribution or WSL
// setting, installs anything or uses elevated rights; the one runtime object it may
// create (a transient, delegated scope of the user's own service manager) is listed in
// the record and stopped by this probe if it outlives its process.

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { auditGet, auditReadlogBind, glibcVersion, hasLibcSymbol, landlockQuery, lsmListModules } from "./native.ts";
import {
  beneath,
  iniValue,
  isDriveMount,
  isWindowsBacked,
  parseKernelConfig,
  parseLandlockExec,
  parseMountInfo,
  parseOsRelease,
  parseSubid,
  splitChildOutput,
} from "./parse.ts";
import type { CgroupRoute, LinuxFacilityPort } from "./port.ts";
import type { CreatedObject } from "./record.ts";
import type {
  AuditFacts,
  CgroupFacts,
  ChildRun,
  HarnessRun,
  HelperFact,
  HostFacts,
  LandlockReport,
  LaunchReport,
  Measurements,
  RuntimeRun,
  SeccompFacts,
  SeccompReport,
  SubidFacts,
  UsernsReport,
  WslFacts,
} from "./types.ts";

export interface NativeContext {
  mode: "wsl2" | "linux";
  repo: string;
  scratch: string;
  home: string | null;
  bun: string;
  childScript: string;
  helperSource: string;
  pins: Record<string, string | null>;
  env: Record<string, string | undefined>;
  objects: CreatedObject[];
  log: (line: string) => void;
}

const SYSTEM_DIRS = ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"];
const TAIL = 600;

interface Ran {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error: string | null;
}

function readText(p: string): string | null {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

function rand(): string {
  return randomBytes(6).toString("hex");
}

type StopReason = "authentication-required" | "network-contained" | "credentials-listed" | "other";

/**
 * Classify how a contained pre-authentication start ended. It stopped before
 * authentication when it exited asking for a login, when the contained network refused
 * the egress it attempted (no authentication was reached), or when it listed the (empty)
 * stored credentials of the fresh home. A hang, a crash or anything else is "other".
 */
export function classifyPreAuthStop(exitCode: number | null, output: string): { stopped: boolean; reason: StopReason } {
  if (exitCode === null) return { stopped: false, reason: "other" };
  if (exitCode !== 0 && /(not logged in|please run \/login|api key|authenticat)/i.test(output)) {
    return { stopped: true, reason: "authentication-required" };
  }
  if (exitCode !== 0 && /(ENETUNREACH|network is unreachable)/i.test(output)) return { stopped: true, reason: "network-contained" };
  if (exitCode === 0 && /credential/i.test(output)) return { stopped: true, reason: "credentials-listed" };
  return { stopped: false, reason: "other" };
}

/** The start each pinned harness gets: one that reaches its authentication step and stops. */
const PRE_AUTH: Record<string, string[]> = {
  claude: ["-p", "afw characterization start probe"],
  // A private server: the shared background service would outlive the start.
  opencode: ["auth", "list", "--standalone"],
};

/** A runtime self-report: threads, filter state and one child process, as one JSON line. */
export const RUNTIME_SCRIPT = String.raw`const fs=require("fs"),cp=require("child_process");const r=cp.spawnSync("/bin/true");const s=fs.readFileSync("/proc/self/status","utf8");const g=k=>{const m=new RegExp("^"+k+":\\s*(.*)$","m").exec(s);return m?m[1].trim():null};console.log(JSON.stringify({afwRuntime:1,threads:Number(g("Threads")),seccomp:g("Seccomp"),noNewPrivs:g("NoNewPrivs"),spawnStatus:r.status}))`;

export function createNativePort(ctx: NativeContext): LinuxFacilityPort {
  const mk = (rel: string): string => {
    const p = path.join(ctx.scratch, rel);
    fs.mkdirSync(p, { recursive: true });
    return p;
  };
  const tmp = mk("tmp");
  const baseEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    HOME: mk("home"),
    TMPDIR: tmp,
    LANG: "C.UTF-8",
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    ...extra,
  });

  const run = (cmd: string[], opts: { env?: Record<string, string>; timeoutMs: number }): Ran => {
    try {
      const r = Bun.spawnSync({
        cmd,
        env: opts.env ?? baseEnv(),
        cwd: ctx.scratch,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: opts.timeoutMs,
        killSignal: "SIGKILL",
      });
      const extra = r as unknown as { signalCode?: string | null; exitedDueToTimeout?: boolean };
      return {
        exitCode: r.exitCode,
        signal: extra.signalCode ?? null,
        stdout: r.stdout?.toString() ?? "",
        stderr: r.stderr?.toString() ?? "",
        timedOut: Boolean(extra.exitedDueToTimeout),
        error: null,
      };
    } catch (err) {
      return { exitCode: null, signal: null, stdout: "", stderr: "", timedOut: false, error: String(err) };
    }
  };

  const which = (name: string, dirs: string[] = SYSTEM_DIRS): string | null => {
    for (const d of dirs) {
      const p = path.join(d, name);
      try {
        const st = fs.statSync(p);
        if (st.isFile() && (st.mode & 0o111) !== 0) return p;
      } catch {
        /* not here */
      }
    }
    return null;
  };

  const child = <T>(
    mode: string,
    spec: unknown,
    o: { prefix?: string[]; timeoutMs: number; env?: Record<string, string> },
  ): { run: ChildRun<T>; json: unknown[]; text: string[]; stderr: string } => {
    const r = run([...(o.prefix ?? []), ctx.bun, ctx.childScript, mode, JSON.stringify(spec)], {
      env: o.env ?? baseEnv(),
      timeoutMs: o.timeoutMs,
    });
    const out = splitChildOutput(r.stdout);
    if (out.json.length === 0) {
      return {
        run: {
          status: "failed",
          error: r.error ?? (r.timedOut ? `timed out after ${o.timeoutMs} ms` : "the child printed no report line"),
          exitCode: r.exitCode,
          signal: r.signal,
          stderrTail: r.stderr.slice(-TAIL),
          stdoutTail: r.stdout.slice(-TAIL),
        },
        json: [],
        text: out.text,
        stderr: r.stderr,
      };
    }
    return {
      run: { status: "ran", report: out.json[0] as T, exitCode: r.exitCode, signal: r.signal, stderrTail: r.stderr.slice(-TAIL) },
      json: out.json.slice(1),
      text: out.text,
      stderr: r.stderr,
    };
  };

  const mounts = () => parseMountInfo(readText("/proc/self/mountinfo") ?? "");
  const windowsMountPoints = () => mounts().filter(isWindowsBacked).map((m) => m.mountPoint);
  const onWindowsMount = (p: string) => windowsMountPoints().some((mp) => beneath(mp, p));
  const uid = process.getuid?.() ?? -1;
  const gid = process.getgid?.() ?? -1;
  const machine = typeof os.machine === "function" ? os.machine() : process.arch === "x64" ? "x86_64" : process.arch;
  const unshareBin = which("unshare");
  // Harness starts run with loopback-only networking and in their own PID namespace, so
  // every process a start leaves behind (for example a background service) dies with it.
  const netnsPrefix = (): string[] =>
    unshareBin ? [unshareBin, "--user", "--map-root-user", "--net", "--pid", "--fork", "--kill-child", "--"] : [];

  const harnessCache = new Map<string, { binary: string | null; elf: boolean | null; skipped: string[] }>();
  const resolveHarness = (id: string) => {
    const cached = harnessCache.get(id);
    if (cached) return cached;
    const dirs = [
      ...(ctx.env["AFW_CHAR_HARNESS_PATH"] ?? "").split(":"),
      ...(ctx.env["PATH"] ?? "").split(":"),
    ].filter((d) => d.length > 0 && path.isAbsolute(d));
    const skipped: string[] = [];
    let binary: string | null = null;
    for (const d of dirs) {
      const p = path.join(d, id);
      if (!fs.existsSync(p)) continue;
      if (onWindowsMount(p)) {
        if (!skipped.includes(p)) skipped.push(p);
        continue;
      }
      try {
        const real = fs.realpathSync(p);
        const st = fs.statSync(real);
        if (st.isFile() && (st.mode & 0o111) !== 0) {
          binary = real;
          break;
        }
      } catch {
        /* dangling */
      }
    }
    let elf: boolean | null = null;
    if (binary) {
      const fd = fs.openSync(binary, "r");
      const head = Buffer.alloc(4);
      fs.readSync(fd, head, 0, 4, 0);
      fs.closeSync(fd);
      elf = head[0] === 0x7f && head.toString("latin1", 1, 4) === "ELF";
    }
    const result = { binary, elf, skipped };
    harnessCache.set(id, result);
    return result;
  };

  const harnessEnv = (id: string, home: string): Record<string, string> => {
    const sub = (n: string) => {
      const d = path.join(home, n);
      fs.mkdirSync(d, { recursive: true });
      return d;
    };
    const env: Record<string, string> = {
      PATH: "/usr/bin:/bin",
      HOME: home,
      XDG_CONFIG_HOME: sub(".config"),
      XDG_DATA_HOME: sub(".local/share"),
      XDG_CACHE_HOME: sub(".cache"),
      XDG_STATE_HOME: sub(".local/state"),
      TMPDIR: sub("tmp"),
      LANG: "C.UTF-8",
    };
    if (id === "claude") {
      Object.assign(env, {
        CLAUDE_CONFIG_DIR: sub(".claude"),
        DISABLE_AUTOUPDATER: "1",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_TELEMETRY: "1",
        DISABLE_ERROR_REPORTING: "1",
      });
    }
    return env;
  };

  const nodePath = (): string | null => {
    const explicit = ctx.env["AFW_CHAR_NODE"];
    if (explicit && fs.existsSync(explicit)) return explicit;
    for (const d of (ctx.env["PATH"] ?? "").split(":")) {
      if (!d || !path.isAbsolute(d)) continue;
      const p = path.join(d, "node");
      if (fs.existsSync(p) && !onWindowsMount(p)) return p;
    }
    return null;
  };

  const pinnedInstalled = () =>
    Object.entries(ctx.pins)
      .filter(([, v]) => v !== null)
      .map(([id]) => ({ id, ...resolveHarness(id) }))
      .filter((h) => h.binary !== null && h.elf === true);

  const dpkgVersion = (p: string): string | null => {
    const q = which("dpkg-query");
    if (!q) return null;
    const owner = run([q, "-S", p], { timeoutMs: 30_000 });
    const pkg = /^([^:\s]+)(:[^:\s]+)?:\s/.exec(owner.stdout)?.[1];
    if (!pkg) return null;
    const v = run([q, "-W", "-f=${Version}", pkg], { timeoutMs: 30_000 });
    return v.exitCode === 0 && v.stdout.trim() ? `${pkg} ${v.stdout.trim()}` : null;
  };

  const helperFact = (name: string, versionArgs: string[] | null): HelperFact => {
    const p = which(name);
    if (!p) return { name, path: null, version: null, setuid: null, fileCapabilities: null };
    const st = fs.statSync(p);
    const getcap = which("getcap");
    let caps: string | null = null;
    if (getcap) {
      const g = run([getcap, p], { timeoutMs: 30_000 });
      caps = g.stdout.trim().replace(p, "").trim() || null;
    }
    let version: string | null = null;
    if (versionArgs) {
      const v = run([p, ...versionArgs], { timeoutMs: 30_000 });
      version = (v.stdout || v.stderr).split("\n")[0]!.trim() || null;
    }
    version ??= dpkgVersion(p);
    return { name, path: p, version, setuid: (st.mode & 0o4000) !== 0, fileCapabilities: caps };
  };

  const dmesgLines = (): { ok: boolean; lines: string[]; errno: number | null } => {
    const d = which("dmesg");
    if (!d) return { ok: false, lines: [], errno: null };
    const r = run([d], { timeoutMs: 30_000 });
    if (r.exitCode === 0) return { ok: true, lines: r.stdout.split("\n"), errno: null };
    return { ok: false, lines: [], errno: /not permitted/i.test(r.stderr) ? 1 : null };
  };

  return {
    host(): HostFacts {
      let kernelConfig: Record<string, string | null> | null = null;
      try {
        kernelConfig = parseKernelConfig(new TextDecoder().decode(Bun.gunzipSync(fs.readFileSync("/proc/config.gz"))));
      } catch {
        kernelConfig = null;
      }
      return {
        mode: ctx.mode,
        kernelRelease: (readText("/proc/sys/kernel/osrelease") ?? os.release()).trim(),
        kernelVersion: (readText("/proc/sys/kernel/version") ?? "").trim(),
        machine,
        osRelease: parseOsRelease(readText("/etc/os-release") ?? ""),
        wslDistroName: ctx.env["WSL_DISTRO_NAME"] ?? null,
        uid,
        gid,
        cmdline: (readText("/proc/cmdline") ?? "").trim(),
        kernelConfig,
      };
    },

    lsm(host) {
      return {
        listModules: lsmListModules(),
        securityfsList: readText("/sys/kernel/security/lsm")?.trim() ?? null,
        configLsm: host.kernelConfig?.["CONFIG_LSM"] ?? null,
        cmdlineLsm: /(?:^|\s)lsm=(\S+)/.exec(host.cmdline)?.[1] ?? null,
      };
    },

    landlockAbi() {
      const v = landlockQuery(1);
      const errata = landlockQuery(2);
      return { abi: v.value, abiErrno: v.value === null ? v.errno : null, errata: errata.value };
    },

    kernelLogLandlockLines() {
      const d = dmesgLines();
      if (!d.ok) return null;
      return d.lines.filter((l) => /type=142[34]\b/.test(l) || (/landlock/i.test(l) && /audit/i.test(l))).length;
    },

    landlock(abi): ChildRun<LandlockReport> {
      const allowedDir = mk("landlock/allowed");
      const deniedDir = mk("landlock/denied");
      const allowedFile = path.join(allowedDir, "file.txt");
      const readOnlyFile = path.join(allowedDir, "read-only-under-ruleset.txt");
      const deniedFile = path.join(deniedDir, "readable-without-ruleset.txt");
      fs.writeFileSync(allowedFile, "afw characterization: granted read\n");
      fs.writeFileSync(readOnlyFile, "afw characterization: writable only without the ruleset\n");
      fs.writeFileSync(deniedFile, "afw characterization: public diagnostic data\n");
      const systemDirs = ["/usr", "/etc", "/bin", "/lib", "/lib64", "/sbin"].filter((d) => {
        try {
          return fs.lstatSync(d).isDirectory();
        } catch {
          return false;
        }
      });
      if (systemDirs.some((d) => beneath(d, ctx.scratch))) {
        return { status: "failed", error: "the scratch directory lies beneath a granted system directory", exitCode: null, signal: null, stderrTail: "", stdoutTail: "" };
      }
      const c = child<LandlockReport>("landlock", {
        abi,
        allowedDir,
        allowedFile,
        readOnlyFile,
        deniedFile,
        systemDirs,
        parentPid: process.pid,
        abstractName: `afw-char-${rand()}`,
      }, { timeoutMs: 60_000 });
      if (c.run.status === "ran") c.run.report.exec = parseLandlockExec(c.text);
      return c.run;
    },

    audit(host, delta): AuditFacts {
      const d = dmesgLines();
      const restrict = readText("/proc/sys/kernel/dmesg_restrict");
      return {
        netlinkAuditGet: auditGet(),
        readlogBind: auditReadlogBind(),
        dmesgRestrict: restrict === null ? null : Number(restrict.trim()),
        kernelLogReadable: d.ok,
        kernelLogErrno: d.errno,
        landlockRecordsInKernelLog: delta,
        cmdlineAudit: /(?:^|\s)audit=(\S+)/.exec(host.cmdline)?.[1] ?? null,
      };
    },

    userns() {
      const max = readText("/proc/sys/user/max_user_namespaces");
      const maxUserNamespaces = max === null ? null : Number(max.trim());
      if (!unshareBin) {
        return { maxUserNamespaces, run: { status: "failed", error: "the namespace tool is absent", exitCode: null, signal: null, stderrTail: "", stdoutTail: "" } };
      }
      const c = child<UsernsReport>("userns-report", {}, { prefix: [unshareBin, "--user", "--map-root-user", "--"], timeoutMs: 30_000 });
      return { maxUserNamespaces, run: c.run };
    },

    helpers() {
      return {
        newuidmap: helperFact("newuidmap", null),
        newgidmap: helperFact("newgidmap", null),
        others: [
          helperFact("unshare", ["--version"]),
          helperFact("nsenter", ["--version"]),
          helperFact("setpriv", ["--version"]),
          helperFact("systemd-run", ["--version"]),
          helperFact("ip", ["-V"]),
          helperFact("dmesg", ["--version"]),
          helperFact("git", ["--version"]),
        ],
      };
    },

    subids(): SubidFacts {
      const passwd = readText("/etc/passwd") ?? "";
      const user = passwd.split("\n").map((l) => l.split(":")).find((f) => f[2] === String(uid))?.[0] ?? null;
      const su = readText("/etc/subuid");
      const sg = readText("/etc/subgid");
      const nss = readText("/etc/nsswitch.conf") ?? "";
      return {
        subuid: { readable: su !== null, ranges: su === null ? [] : parseSubid(su, user, uid).ranges },
        subgid: { readable: sg !== null, ranges: sg === null ? [] : parseSubid(sg, user, gid).ranges },
        nsswitchSubid: /^subid:\s*(.*)$/m.exec(nss)?.[1]?.trim() ?? null,
      };
    },

    cgroup(): CgroupFacts {
      const cg = mounts().find((m) => m.fsType === "cgroup2") ?? null;
      const mp = cg?.mountPoint ?? "/sys/fs/cgroup";
      const own = ((readText("/proc/self/cgroup") ?? "").split("\n").find((l) => l.startsWith("0::")) ?? "0::/").slice(3);
      const ownDir = path.join(mp, own);
      const canWrite = (p: string) => {
        try {
          fs.accessSync(p, fs.constants.W_OK);
          return true;
        } catch {
          return false;
        }
      };
      const systemctl = which("systemctl");
      const sessionEnv = baseEnv({
        ...(ctx.env["XDG_RUNTIME_DIR"] ? { XDG_RUNTIME_DIR: ctx.env["XDG_RUNTIME_DIR"] } : {}),
        ...(ctx.env["DBUS_SESSION_BUS_ADDRESS"] ? { DBUS_SESSION_BUS_ADDRESS: ctx.env["DBUS_SESSION_BUS_ADDRESS"] } : {}),
      });
      const state = systemctl ? run([systemctl, "--user", "is-system-running"], { env: sessionEnv, timeoutMs: 30_000 }).stdout.trim() || null : null;
      const delegated = path.join(mp, "user.slice", `user-${uid}.slice`, `user@${uid}.service`);
      let ownedByUser: boolean | null = null;
      try {
        ownedByUser = fs.statSync(delegated).uid === uid;
      } catch {
        ownedByUser = null;
      }
      return {
        mount: {
          present: cg !== null,
          mountPoint: cg?.mountPoint ?? null,
          options: cg ? `${cg.options} ${cg.superOptions}` : null,
          nsdelegate: cg ? /(^|,)nsdelegate(,|$)/.test(`${cg.options},${cg.superOptions}`) : false,
        },
        rootControllers: (readText(path.join(mp, "cgroup.controllers")) ?? "").trim().split(/\s+/).filter(Boolean),
        ownCgroup: { path: own, writable: canWrite(ownDir), procsWritable: canWrite(path.join(ownDir, "cgroup.procs")) },
        userManager: {
          reachable: state === "running" || state === "degraded",
          state,
          delegatedPath: ownedByUser === null ? null : delegated,
          ownedByUser,
          controllers: (readText(path.join(delegated, "cgroup.controllers")) ?? "").trim().split(/\s+/).filter(Boolean),
        },
      };
    },

    launch(route: CgroupRoute, helpers, subids, wsl): ChildRun<LaunchReport> {
      const multiarch = `/usr/lib/${machine}-linux-gnu`;
      const spec = {
        mode: route === "none" ? "no-cgroup" : "delegated-scope",
        bun: ctx.bun,
        childScript: ctx.childScript,
        helperSource: ctx.helperSource,
        uid,
        gid,
        subuid: subids.subuid.ranges[0] ?? null,
        subgid: subids.subgid.ranges[0] ?? null,
        helpers: helpers.newuidmap.path && helpers.newgidmap.path ? { newuidmap: helpers.newuidmap.path, newgidmap: helpers.newgidmap.path } : null,
        bootstrap: {
          newRoot: mk("launch/newroot"),
          workspace: mk("launch/workspace"),
          runtimeBinds: ["/usr/bin", fs.existsSync(multiarch) ? multiarch : "/usr/lib"],
          hostHome: ctx.home ?? "/home",
          windowsDriveRoot: wsl?.automount.driveMounts[0]?.mountPoint ?? "/mnt",
        },
        bootstrapEnv: { PATH: "/usr/bin:/bin", HOME: mk("launch/home"), TMPDIR: "/tmp", LANG: "C.UTF-8", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
        budgetMs: 60_000,
      };
      if (route !== "user-manager") return child<LaunchReport>("launch", spec, { timeoutMs: 240_000 }).run;

      const systemdRun = which("systemd-run");
      const systemctl = which("systemctl");
      if (!systemdRun || !systemctl) {
        return { status: "failed", error: "the user service manager tools are absent", exitCode: null, signal: null, stderrTail: "", stdoutTail: "" };
      }
      const env = baseEnv({
        ...(ctx.env["XDG_RUNTIME_DIR"] ? { XDG_RUNTIME_DIR: ctx.env["XDG_RUNTIME_DIR"] } : {}),
        ...(ctx.env["DBUS_SESSION_BUS_ADDRESS"] ? { DBUS_SESSION_BUS_ADDRESS: ctx.env["DBUS_SESSION_BUS_ADDRESS"] } : {}),
      });
      const unit = `afw-char-${rand()}`;
      const object: CreatedObject = { kind: "transient-scope", name: `${unit}.scope`, removed: false, note: "user service manager scope with delegation, created for the launch probe" };
      ctx.objects.push(object);
      const c = child<LaunchReport>("launch", spec, {
        prefix: [systemdRun, "--user", "--scope", "--quiet", "--collect", "-p", "Delegate=yes", `--unit=${unit}`, "--"],
        timeoutMs: 240_000,
        env,
      });
      const state = () => run([systemctl, "--user", "is-active", `${unit}.scope`], { env, timeoutMs: 30_000 }).stdout.trim();
      let final = state();
      if (final === "active" || final === "activating" || final === "deactivating") {
        run([systemctl, "--user", "kill", "--signal=SIGKILL", `${unit}.scope`], { env, timeoutMs: 30_000 });
        run([systemctl, "--user", "stop", `${unit}.scope`], { env, timeoutMs: 60_000 });
        final = state();
        object.note += `; stopped by the probe after its process ended (state ${final})`;
      }
      object.removed = final !== "active" && final !== "activating" && final !== "deactivating";
      object.note += `; final state ${final || "unknown"}`;
      if (c.run.status === "ran") {
        for (const leaf of c.run.report.cleanup.leavesRemoved) ctx.objects.push({ kind: "cgroup", name: leaf, removed: true, note: "launch probe leaf" });
        for (const leaf of c.run.report.cleanup.leavesLeft) ctx.objects.push({ kind: "cgroup", name: leaf, removed: false, note: "launch probe leaf left behind" });
      }
      return c.run;
    },

    seccompKernel(host): SeccompFacts["kernel"] {
      const cfg = host.kernelConfig;
      const ia32Override = /(?:^|\s)ia32_emulation=(\S+)/.exec(host.cmdline)?.[1];
      const ia32 = cfg?.["CONFIG_IA32_EMULATION"] ?? null;
      const defaultDisabled = cfg?.["CONFIG_IA32_EMULATION_DEFAULT_DISABLED"] ?? null;
      return {
        actionsAvail: readText("/proc/sys/kernel/seccomp/actions_avail")?.trim() ?? null,
        filterConfig: cfg?.["CONFIG_SECCOMP_FILTER"] ?? null,
        ia32Config: ia32 === null ? null : `${ia32}${defaultDisabled === "y" ? " (default disabled)" : ""}${ia32Override ? ` (command line ia32_emulation=${ia32Override})` : ""}`,
        x32Config: cfg?.["CONFIG_X86_X32_ABI"] ?? null,
      };
    },

    seccompFilter(): ChildRun<SeccompReport> {
      return child<SeccompReport>("seccomp", { variant: "clone3-enosys" }, { timeoutMs: 60_000 }).run;
    },

    runtimes(usernsAvailable): RuntimeRun[] {
      const home = mk("runtimes/home");
      const env = { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: tmp, LANG: "C.UTF-8", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" };
      const targets: { runtime: string; path: string; argv: string[]; env: Record<string, string>; variants: ("clone3-enosys" | "clone3-eperm")[]; netns: boolean }[] = [
        { runtime: "bun", path: ctx.bun, argv: [ctx.bun, "-e", RUNTIME_SCRIPT], env, variants: ["clone3-enosys", "clone3-eperm"], netns: false },
      ];
      const node = nodePath();
      if (node) targets.push({ runtime: "node", path: node, argv: [node, "-e", RUNTIME_SCRIPT], env, variants: ["clone3-enosys", "clone3-eperm"], netns: false });
      for (const h of pinnedInstalled()) {
        const hhome = mk(`runtimes/harness-${h.id}`);
        targets.push({ runtime: `harness:${h.id}`, path: h.binary!, argv: [h.binary!, "--version"], env: harnessEnv(h.id, hhome), variants: ["clone3-enosys"], netns: true });
      }
      const out: RuntimeRun[] = [];
      for (const t of targets) {
        for (const variant of t.variants) {
          ctx.log(`runtime ${t.runtime} ${variant}`);
          // A runtime that does not treat the refusal as "unavailable" may hang instead of
          // failing; the EPERM variant's budget (30 s, far above a plain start) bounds that.
          const c = child<{ phase: string }>("seccomp", { variant, exec: { path: t.path, argv: t.argv, env: t.env } }, {
            prefix: t.netns && usernsAvailable ? netnsPrefix() : [],
            timeoutMs: variant === "clone3-eperm" ? 30_000 : 90_000,
          });
          const self = c.json.find((j) => (j as { afwRuntime?: number }).afwRuntime === 1) as
            | { threads: number; seccomp: string; noNewPrivs: string; spawnStatus: number | null }
            | undefined;
          const installFailed = c.json.some((j) => (j as { phase?: string }).phase === "install-failed");
          const statusLine = (key: string) => c.text.map((l) => new RegExp(`^${key}:\\s*(\\S+)`).exec(l)?.[1]).find((v) => v !== undefined) ?? null;
          const wrapperStatus = installFailed ? null : { seccomp: statusLine("Seccomp"), noNewPrivs: statusLine("NoNewPrivs") };
          const programLines = c.text.filter((l) => !/^(Seccomp|NoNewPrivs):/.test(l));
          const exitCode = c.run.status === "not-run" ? null : c.run.exitCode;
          const signal = c.run.status === "not-run" ? null : c.run.signal;
          out.push({
            runtime: t.runtime,
            variant,
            ran: c.run.status === "ran",
            exitCode,
            signal,
            filterInstalled: wrapperStatus?.seccomp === "2" && wrapperStatus.noNewPrivs === "1",
            wrapperStatus,
            report: self ? { threads: self.threads ?? null, seccomp: self.seccomp ?? null, noNewPrivs: self.noNewPrivs ?? null, spawnStatus: self.spawnStatus ?? null } : null,
            versionLine: t.runtime.startsWith("harness:") ? (programLines[0] ?? null) : null,
            error: installFailed
              ? "the filter was not installed"
              : c.run.status === "failed"
                ? c.run.error
                : signal === "SIGKILL"
                  ? "killed at the end of its budget"
                  : null,
            stderrTail: c.stderr.slice(-300),
          });
        }
      }
      return out;
    },

    wsl(): WslFacts {
      const conf = readText("/etc/wsl.conf") ?? "";
      const root = iniValue(conf, "automount", "root") ?? "/mnt/";
      const rows = mounts();
      const drive = rows.filter((r) => isDriveMount(r, root));
      const shares = rows.filter((r) => isWindowsBacked(r) && !drive.includes(r));
      const toRow = (r: (typeof rows)[number]) => ({ mountPoint: r.mountPoint, fsType: r.fsType, source: r.source });
      const winMounts = rows.filter(isWindowsBacked).map((r) => r.mountPoint);
      const binfmt = readText("/proc/sys/fs/binfmt_misc/WSLInterop");
      return {
        interop: {
          binfmtRegistered: binfmt !== null,
          binfmtState: binfmt === null ? null : binfmt.split("\n")[0]!.trim(),
          wslConfInterop: iniValue(conf, "interop", "enabled"),
          interopEnv: Boolean(ctx.env["WSL_INTEROP"]),
        },
        automount: { wslConfAutomount: iniValue(conf, "automount", "enabled"), root, driveMounts: drive.map(toRow) },
        windowsShares: shares.map(toRow),
        pathEntriesOnWindowsMounts: (ctx.env["PATH"] ?? "").split(":").filter((p) => p && winMounts.some((mp) => beneath(mp, p))).length,
      };
    },

    harnesses(usernsAvailable): HarnessRun[] {
      const out: HarnessRun[] = [];
      for (const [id, pin] of Object.entries(ctx.pins)) {
        const empty: HarnessRun = { id, pin, binary: null, elf: null, skippedCandidates: [], version: null, help: null, preAuthStart: null, freshHomeEntries: [] };
        if (pin === null) {
          out.push(empty);
          continue;
        }
        const h = resolveHarness(id);
        if (!h.binary || h.elf !== true) {
          out.push({ ...empty, binary: h.binary, elf: h.elf, skippedCandidates: h.skipped });
          continue;
        }
        ctx.log(`harness ${id}`);
        const home = mk(`harness-${id}`);
        const env = harnessEnv(id, home);
        const start = (args: string[]) => {
          ctx.log(`harness ${id} ${args[0] ?? ""}`);
          if (usernsAvailable) {
            const c = child<{ interfaces: string[] }>("netns-exec", { exec: { path: h.binary!, argv: [h.binary!, ...args], env } }, { prefix: netnsPrefix(), timeoutMs: 120_000 });
            const interfaces = c.run.status === "ran" ? c.run.report.interfaces : [];
            const exitCode = c.run.status === "not-run" ? null : c.run.exitCode;
            const signal = c.run.status === "not-run" ? null : c.run.signal;
            return { exitCode, signal, stdout: c.text.join("\n"), stderr: c.stderr, interfaces };
          }
          const r = run([h.binary!, ...args], { env, timeoutMs: 120_000 });
          return { exitCode: r.exitCode, signal: r.signal, stdout: r.stdout, stderr: r.stderr, interfaces: [] as string[] };
        };
        const v = start(["--version"]);
        const line = v.stdout.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
        const hp = start(["--help"]);
        const helpLine = (hp.stdout || hp.stderr).split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
        let preAuthStart: HarnessRun["preAuthStart"] = null;
        const pre = PRE_AUTH[id];
        if (pre && usernsAvailable) {
          const s = start(pre);
          const output = `${s.stdout}\n${s.stderr}`.trim();
          const stop = classifyPreAuthStop(s.exitCode, output);
          preAuthStart = {
            args: pre,
            exitCode: s.exitCode,
            signal: s.signal,
            outputHead: output.slice(0, 400),
            stoppedBeforeAuth: stop.stopped,
            stopReason: stop.reason,
            containment: { loopbackOnly: s.interfaces.length === 1 && s.interfaces[0] === "lo", interfaces: s.interfaces },
          };
        }
        const entries: string[] = [];
        const walk = (dir: string, depth: number) => {
          if (depth > 3) return;
          for (const name of fs.readdirSync(dir)) {
            const p = path.join(dir, name);
            entries.push(path.relative(home, p));
            try {
              if (fs.lstatSync(p).isDirectory()) walk(p, depth + 1);
            } catch {
              /* vanished */
            }
          }
        };
        walk(home, 1);
        out.push({
          id,
          pin,
          binary: h.binary,
          elf: h.elf,
          skippedCandidates: h.skipped,
          version: { exitCode: v.exitCode, line, matchesPin: line.includes(pin) },
          help: { exitCode: hp.exitCode, firstLine: helpLine.slice(0, 200) },
          preAuthStart,
          freshHomeEntries: entries.sort(),
        });
      }
      return out;
    },

    runtimeVersions(): Measurements["runtimeVersions"] {
      const node = nodePath();
      const nv = node ? run([node, "--version"], { timeoutMs: 30_000 }).stdout.trim() || null : null;
      return { bun: Bun.version, node: nv, glibc: glibcVersion(), pidfdSpawn: hasLibcSymbol("pidfd_spawn") };
    },
  };
}
