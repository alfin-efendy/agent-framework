// Offline self-tests of the Linux and WSL2 characterization (plan task P2-CHAR-LNX).
// They run on both hosts without any native facility: the record builder is fed
// facility doubles (`fixtures.ts`), the collection order runs against a replay port,
// and the command-line entries are checked for work-root refusal before any probe.
//
//   bun test --path-ignore-patterns='**/node_modules/**' ./tests/acceptance/p2-char/linux/char-linux.test.ts

import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { buildFilter } from "./child.ts";
import { machineLikeMeasurements, replayPort } from "./fixtures.ts";
import { classifyPreAuthStop } from "./native-port.ts";
import {
  beneath,
  iniValue,
  isDriveMount,
  isOwnScratch,
  parseKernelConfig,
  parseLandlockExec,
  parseMountInfo,
  parseSubid,
  splitChildOutput,
} from "./parse.ts";
import { parseProbeArgs } from "./probe.ts";
import { chooseCgroupRoute, collectMeasurements } from "./port.ts";
import {
  acceptanceProblems,
  buildRecord,
  type CharLinuxRecord,
  CHAR_LINUX_RECORD_SCHEMA,
  deriveFacilities,
  deriveHarnessFeasibility,
  OPERATOR_ITEMS,
  type RecordContext,
  redactDeep,
  validateCharRecord,
  validateSchema,
} from "./record.ts";
import { diskOnSystemDrive, verifyChannel } from "./run-wsl2.ts";
import type { Measurements } from "./types.ts";

const REVISION = "0123456789abcdef0123456789abcdef01234567";

function ctx(over: Partial<RecordContext> = {}): RecordContext {
  return {
    revision: REVISION,
    dirty: false,
    challenge: "challenge-0001",
    producedAt: "2026-01-02T03:04:05.000Z",
    scratch: { root: "<AFW_WORK_ROOT>/char/x/linux/scratch-a", created: ["<AFW_WORK_ROOT>/char/x/linux/scratch-a"], removed: ["<AFW_WORK_ROOT>/char/x/linux/scratch-a"], leftover: [] },
    objects: [{ kind: "transient-scope", name: "afw-char-x.scope", removed: true, note: "fixture" }],
    testPrerequisites: [{ name: "wsl2-distribution", present: true }],
    ...over,
  };
}

function outcomeOf(m: Measurements, id: string) {
  const f = deriveFacilities(m).find((x) => x.id === id);
  if (!f) throw new Error(`no facility ${id}`);
  return f;
}

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

describe("the record builder derives every facility from injected doubles", () => {
  test("a host shaped like this machine builds a schema-valid record with the expected classification", () => {
    const record = buildRecord(machineLikeMeasurements(), ctx());
    expect(validateCharRecord(record)).toEqual([]);
    const by = Object.fromEntries(record.facilities.map((f) => [f.id, f]));
    expect(by["landlock.abi"]!.outcome).toBe("positive");
    expect(by["landlock.fs-enforcement"]!.outcome).toBe("positive");
    expect(by["landlock.log-flags-accepted"]!.outcome).toBe("positive");
    expect(by["audit.readable-by-unprivileged-user"]!.outcome).toBe("negative");
    expect(by["audit.landlock-trusted-delivery"]!.outcome).toBe("not-measurable");
    expect(by["idmap.helpers-present"]).toMatchObject({ outcome: "absent", item: "linux.uid-map-helpers" });
    expect(by["idmap.effective-authority"]).toMatchObject({ outcome: "absent", item: "linux.uid-map-helpers" });
    expect(by["launch.distinct-worker-identity"]).toMatchObject({ outcome: "absent", item: "linux.uid-map-helpers" });
    expect(by["launch.cgroup-placement"]!.outcome).toBe("positive");
    expect(by["launch.cgroupns-at-clone-rooted-at-leaf"]!.outcome).toBe("negative");
    expect(by["seccomp.clone3-unavailable-fallback"]!.outcome).toBe("positive");
    expect(record.absentItems).toEqual(["linux.uid-map-helpers"]);
    expect(record.unmeasurable.map((u) => u.item).sort()).toEqual([...OPERATOR_ITEMS.wsl2].sort());
    expect(record.profiles.seccomp.clone3Denial).toBe("ENOSYS");
    expect(record.profiles.landlock.meetsMinimum).toBe(true);
    expect(record.harnesses.map((h) => h.feasibility)).toEqual(["started-before-authentication", "not-pinned"]);
    expect(acceptanceProblems(record)).toEqual([]);
  });

  test("an ABI below the pinned minimum is absent under linux.landlock-abi", () => {
    const m = machineLikeMeasurements();
    m.landlockAbi.abi = 6;
    const f = outcomeOf(m, "landlock.abi");
    expect(f).toMatchObject({ outcome: "absent", item: "linux.landlock-abi" });
    expect(buildRecord(m, ctx()).absentItems).toContain("linux.landlock-abi");
  });

  test("a disabled Landlock (failed ABI query) is absent, never positive", () => {
    const m = machineLikeMeasurements();
    m.landlockAbi = { abi: null, abiErrno: 95, errata: null };
    m.lsm.listModules = { ok: true, ids: [100, 105] };
    expect(outcomeOf(m, "landlock.abi").outcome).toBe("absent");
    expect(outcomeOf(m, "lsm.landlock-active").outcome).toBe("absent");
  });

  test("a denial whose paired control already failed is a probe error, not a positive", () => {
    const m = machineLikeMeasurements();
    if (m.landlock.status !== "ran") throw new Error("fixture");
    m.landlock.report.control.deniedRead = 13;
    expect(outcomeOf(m, "landlock.fs-enforcement").outcome).toBe("probe-error");
  });

  test("an unenforced ruleset is negative", () => {
    const m = machineLikeMeasurements();
    if (m.landlock.status !== "ran") throw new Error("fixture");
    m.landlock.report.after.deniedRead = 0;
    expect(outcomeOf(m, "landlock.fs-enforcement").outcome).toBe("negative");
  });

  test("a refused logging flag makes flag acceptance negative; acceptance is never delivery", () => {
    const m = machineLikeMeasurements();
    if (m.landlock.status !== "ran") throw new Error("fixture");
    m.landlock.report.flagMatrix[0]!.errno = 22;
    expect(outcomeOf(m, "landlock.log-flags-accepted").outcome).toBe("negative");
    expect(outcomeOf(machineLikeMeasurements(), "audit.landlock-trusted-delivery").outcome).toBe("not-measurable");
  });

  test("Landlock records readable from the kernel log make the unprivileged-reader facility positive", () => {
    const m = machineLikeMeasurements();
    m.audit.landlockRecordsInKernelLog = 2;
    expect(outcomeOf(m, "audit.readable-by-unprivileged-user").outcome).toBe("positive");
  });

  test("present helpers with a mapped subordinate range make authority positive", () => {
    const m = machineLikeMeasurements();
    m.helpers.newuidmap.path = "/usr/bin/newuidmap";
    m.helpers.newgidmap.path = "/usr/bin/newgidmap";
    if (m.launch.status !== "ran" || !m.launch.report.worker) throw new Error("fixture");
    m.launch.report.worker.idmap.uidMapRead = "0 1000 1\n1 100000 65536\n";
    expect(outcomeOf(m, "idmap.helpers-present").outcome).toBe("positive");
    expect(outcomeOf(m, "idmap.effective-authority").outcome).toBe("positive");
    m.launch.report.worker.idmap.uidMapRead = "0 1000 1\n";
    expect(outcomeOf(m, "idmap.effective-authority").outcome).toBe("negative");
  });

  test("a placement observed in another cgroup is negative", () => {
    const m = machineLikeMeasurements();
    if (m.launch.status !== "ran" || !m.launch.report.worker) throw new Error("fixture");
    m.launch.report.worker.placementAtCreation.observed = "/init.scope";
    expect(outcomeOf(m, "launch.cgroup-placement").outcome).toBe("negative");
  });

  test("an extra descriptor at the barrier is negative", () => {
    const m = machineLikeMeasurements();
    if (m.launch.status !== "ran" || !m.launch.report.worker) throw new Error("fixture");
    m.launch.report.worker.descriptorsBeforeExec = "0,1,2,3,17";
    expect(outcomeOf(m, "launch.descriptor-hygiene").outcome).toBe("negative");
  });

  test("a surviving old root or a writable runtime bind is negative", () => {
    const m = machineLikeMeasurements();
    if (m.launch.status !== "ran" || !m.launch.report.worker?.bootstrap) throw new Error("fixture");
    m.launch.report.worker.bootstrap.mount.probes.oldRoot = 0;
    expect(outcomeOf(m, "mount.private-root-switch").outcome).toBe("negative");
    const n = machineLikeMeasurements();
    if (n.launch.status !== "ran" || !n.launch.report.worker?.bootstrap) throw new Error("fixture");
    n.launch.report.worker.bootstrap.mount.probes.readOnlyWrite = 0;
    expect(outcomeOf(n, "mount.private-root-switch").outcome).toBe("negative");
  });

  test("a reachable external address is negative for loopback-only networking", () => {
    const m = machineLikeMeasurements();
    if (m.launch.status !== "ran" || !m.launch.report.worker?.bootstrap) throw new Error("fixture");
    m.launch.report.worker.bootstrap.net.externalConnect = 111;
    expect(outcomeOf(m, "net.loopback-only").outcome).toBe("negative");
  });

  test("a capability left in any set is negative", () => {
    const m = machineLikeMeasurements();
    if (m.launch.status !== "ran" || !m.launch.report.worker) throw new Error("fixture");
    m.launch.report.worker.outside.status!.capBnd = "000001ffffffffff";
    expect(outcomeOf(m, "launch.capabilities-cleared").outcome).toBe("negative");
  });

  test("a runtime failing while clone3 returns ENOSYS makes the fallback negative", () => {
    const m = machineLikeMeasurements();
    m.seccomp.runtimes[0]!.exitCode = 1;
    expect(outcomeOf(m, "seccomp.clone3-unavailable-fallback").outcome).toBe("negative");
    expect(buildRecord(m, ctx()).profiles.seccomp.clone3Denial).toBe("undetermined");
  });

  test("a clone-time cgroup namespace viewed as the root is rooted at the leaf", () => {
    const m = machineLikeMeasurements();
    if (m.launch.status !== "ran" || !m.launch.report.cgroupnsAtClone) throw new Error("fixture");
    m.launch.report.cgroupnsAtClone.insideView = "0::/";
    expect(outcomeOf(m, "launch.cgroupns-at-clone-rooted-at-leaf").outcome).toBe("positive");
  });

  test("a wrapper without the filter mode makes exec inheritance and the fallback fail", () => {
    const m = machineLikeMeasurements();
    const run = m.seccomp.runtimes.find((r) => r.runtime === "harness:claude")!;
    run.wrapperStatus = { seccomp: "0", noNewPrivs: "0" };
    run.filterInstalled = false;
    expect(outcomeOf(m, "seccomp.exec-inheritance").outcome).toBe("negative");
    expect(outcomeOf(m, "seccomp.clone3-unavailable-fallback").outcome).toBe("probe-error");
  });

  test("an accepted x32 entry after the filter is negative for architectures", () => {
    const m = machineLikeMeasurements();
    if (m.seccomp.filter.status !== "ran") throw new Error("fixture");
    m.seccomp.filter.report.after["x32Getpid"] = { ret: 10, errno: 0 };
    expect(outcomeOf(m, "seccomp.architectures").outcome).toBe("negative");
  });

  test("a no-cgroup launch marks every placement facet not run on linux.cgroup-v2-delegated", () => {
    const m = machineLikeMeasurements();
    if (m.launch.status !== "ran") throw new Error("fixture");
    m.launch.report.mode = "no-cgroup";
    m.launch.report.scope = null;
    for (const id of ["launch.cgroup-placement", "launch.cgroup-kill", "launch.pids-limit", "launch.memory-limit", "launch.cgroupns-after-placement"]) {
      expect(outcomeOf(m, id)).toMatchObject({ outcome: "not-run", witness: { blockedBy: "linux.cgroup-v2-delegated" } });
    }
  });

  test("a Linux-host record carries no WSL facility and still lists its operator items", () => {
    const m = machineLikeMeasurements();
    m.host.mode = "linux";
    m.host.wslDistroName = null;
    m.wsl = null;
    const record = buildRecord(m, ctx());
    expect(validateCharRecord(record)).toEqual([]);
    expect(record.facilities.some((f) => f.id.startsWith("wsl."))).toBe(false);
    expect(record.unmeasurable.map((u) => u.item).sort()).toEqual([...OPERATOR_ITEMS.linux].sort());
  });
});

describe("the collection order gates dependent probes instead of inferring them", () => {
  test("an absent user namespace leaves the launch not run and its facilities not-run", () => {
    const m = machineLikeMeasurements();
    m.userns.run = { status: "failed", error: "denied", exitCode: 1, signal: null, stderrTail: "", stdoutTail: "" };
    const calls: string[] = [];
    const collected = collectMeasurements(replayPort(m, calls));
    expect(calls).not.toContain("launch");
    expect(collected.launch).toEqual({ status: "not-run", blockedBy: "linux.unprivileged-userns" });
    const f = deriveFacilities(collected).find((x) => x.id === "launch.clone3-namespaces-pidfd")!;
    expect(f).toMatchObject({ outcome: "not-run", witness: { blockedBy: "linux.unprivileged-userns" } });
    expect(deriveFacilities(collected).find((x) => x.id === "userns.unprivileged")).toMatchObject({ outcome: "absent", item: "linux.unprivileged-userns" });
    expect(deriveFacilities(collected).find((x) => x.id === "cgroup.delegated-subtree")).toMatchObject({ outcome: "not-run", witness: { blockedBy: "linux.unprivileged-userns" } });
    expect(validateCharRecord(buildRecord(collected, ctx()))).toEqual([]);
  });

  test("an absent Landlock ABI leaves the Landlock child not run", () => {
    const m = machineLikeMeasurements();
    m.landlockAbi = { abi: null, abiErrno: 38, errata: null };
    const calls: string[] = [];
    const collected = collectMeasurements(replayPort(m, calls));
    expect(calls).not.toContain("landlock");
    expect(collected.landlock).toEqual({ status: "not-run", blockedBy: "linux.landlock-abi" });
  });

  test("a refused filter skips the runtime runs", () => {
    const m = machineLikeMeasurements();
    if (m.seccomp.filter.status !== "ran") throw new Error("fixture");
    m.seccomp.filter.report.install.filter = 22;
    const calls: string[] = [];
    collectMeasurements(replayPort(m, calls));
    expect(calls).not.toContain("runtimes");
  });

  test("the cgroup route follows the independently observed facts", () => {
    const c = machineLikeMeasurements().cgroup;
    expect(chooseCgroupRoute(c)).toBe("user-manager");
    expect(chooseCgroupRoute({ ...c, ownCgroup: { path: "/x", writable: true, procsWritable: true } })).toBe("own");
    expect(chooseCgroupRoute({ ...c, userManager: { ...c.userManager, reachable: false } })).toBe("none");
    expect(chooseCgroupRoute({ ...c, mount: { ...c.mount, present: false } })).toBe("none");
  });
});

describe("the record validator refuses malformed records", () => {
  const good = () => buildRecord(machineLikeMeasurements(), ctx());
  const expectInvalid = (mutate: (r: CharLinuxRecord) => void, needle: string) => {
    const r = clone(good());
    mutate(r);
    const problems = validateCharRecord(r);
    expect(problems.some((p) => p.includes(needle))).toBe(true);
  };

  test("unknown facility, wrong item, wrong desired polarity", () => {
    expectInvalid((r) => { r.facilities[0]!.id = "kernel.unknown"; }, "not in the closed table");
    expectInvalid((r) => { r.facilities.find((f) => f.id === "landlock.abi")!.item = "linux.seccomp"; }, "names item");
    expectInvalid((r) => { r.facilities.find((f) => f.id === "landlock.abi")!.desired = "negative"; }, "desired");
  });

  test("summary, absent items and operator items must match the facilities", () => {
    expectInvalid((r) => { r.summary.positive += 1; }, "summary.positive");
    expectInvalid((r) => { r.absentItems = []; }, "absentItems");
    expectInvalid((r) => { r.unmeasurable = r.unmeasurable.filter((u) => u.item !== "runner.linux-host"); }, "runner.linux-host");
    expectInvalid((r) => { r.facilities = r.facilities.filter((f) => f.id !== "seccomp.nnp-filter"); }, "seccomp.nnp-filter is missing");
  });

  test("closed shapes: extra properties, bad revision, not-run without a blocker", () => {
    expectInvalid((r) => { (r as unknown as Record<string, unknown>)["extra"] = 1; }, "unexpected property extra");
    expectInvalid((r) => { r.revision = "HEAD"; }, "revision");
    expectInvalid((r) => { const f = r.facilities.find((x) => x.id === "kernel.release")!; f.outcome = "not-run"; f.witness = {}; r.summary = { ...r.summary, positive: r.summary.positive - 1, "not-run": r.summary["not-run"] + 1 }; }, "without blockedBy");
  });

  test("the schema subset validator catches type, enum and pattern faults", () => {
    expect(validateSchema({ type: "integer" }, 1.5)).not.toEqual([]);
    expect(validateSchema({ enum: ["a"] }, "b")).not.toEqual([]);
    expect(validateSchema({ type: "string", pattern: "^x$" }, "y")).not.toEqual([]);
    expect(validateSchema(CHAR_LINUX_RECORD_SCHEMA, {})).not.toEqual([]);
  });

  test("leftover scratch, a live object or a probe error fail acceptance but not the schema", () => {
    const r = good();
    r.scratch.leftover = ["<AFW_WORK_ROOT>/x"];
    r.objects[0]!.removed = false;
    expect(validateCharRecord(r)).toEqual([]);
    expect(acceptanceProblems(r).length).toBe(2);
  });
});

describe("redaction, parsers and channel bindings", () => {
  test("machine paths are replaced by placeholders at the sink, longest root first", () => {
    const roots = { workRoot: "/srv/u/work/run1", repo: "/srv/u/repo", home: "/srv/u" };
    const out = redactDeep({ a: "/srv/u/work/run1/char/x", b: ["/srv/u/repo/tests", "/srv/u/tools/bun"], c: 3 }, roots);
    expect(out).toEqual({ a: "<AFW_WORK_ROOT>/char/x", b: ["<repo>/tests", "<home>/tools/bun"], c: 3 });
  });

  test("mount table parsing identifies drive automounts and other Windows-backed shares", () => {
    const text = [
      "82 67 8:48 / / rw,relatime - ext4 /dev/sdx rw",
      "133 82 0:71 / /mnt/x rw,noatime - 9p X:\\134 rw,aname=drvfs;path=X:\\;uid=1000",
      "79 82 0:36 / /usr/lib/wsl/drivers ro - 9p drivers ro,aname=drivers;fmask=222",
      "122 113 0:25 / /sys/fs/cgroup rw,nosuid shared:23 - cgroup2 cgroup2 rw,nsdelegate",
      "140 82 0:80 / /mnt/with\\040space rw - tmpfs none rw",
    ].join("\n");
    const rows = parseMountInfo(text);
    expect(rows).toHaveLength(5);
    expect(rows[4]!.mountPoint).toBe("/mnt/with space");
    expect(isDriveMount(rows[1]!, "/mnt/")).toBe(true);
    expect(isDriveMount(rows[2]!, "/mnt/")).toBe(false);
    expect(rows[3]!.superOptions).toContain("nsdelegate");
    expect(beneath("/mnt/x", "/mnt/x/tools")).toBe(true);
    expect(beneath("/mnt/x", "/mnt/xy")).toBe(false);
  });

  test("subordinate ranges match by name or id, and malformed lines are ignored", () => {
    const text = "someone:100000:65536\n1000:200000:65536\nother:300000:65536\nsomeone:bad:1\n";
    expect(parseSubid(text, "someone", 1000).ranges).toEqual([{ start: 100000, count: 65536 }, { start: 200000, count: 65536 }]);
    expect(parseSubid(text, null, 4242).ranges).toEqual([]);
  });

  test("kernel configuration, INI values, child output and exec output", () => {
    const cfg = parseKernelConfig('CONFIG_SECURITY_LANDLOCK=y\n# CONFIG_X86_X32_ABI is not set\nCONFIG_LSM="landlock,yama"\nCONFIG_OTHER=y\n');
    expect(cfg["CONFIG_SECURITY_LANDLOCK"]).toBe("y");
    expect(cfg["CONFIG_X86_X32_ABI"]).toBeNull();
    expect(cfg["CONFIG_LSM"]).toBe("landlock,yama");
    expect("CONFIG_OTHER" in cfg).toBe(false);
    expect(iniValue("[boot]\nsystemd=true\n[Interop]\nenabled = false # off\n", "interop", "enabled")).toBe("false");
    expect(iniValue("[boot]\nsystemd=true\n", "automount", "enabled")).toBeNull();
    expect(splitChildOutput('{"a":1}\nplain\n{"b":2}\n')).toEqual({ json: [{ a: 1 }, { b: 2 }], text: ["plain"] });
    expect(parseLandlockExec(["denied-exit=1", "allowed-bytes=12"])).toMatchObject({ deniedExit: 1, allowedBytes: 12 });
    expect(parseLandlockExec([])).toBeNull();
  });

  test("only this run's own scratch directory is ever removed", () => {
    const base = "/w/char/r/linux";
    const own = `${base}/scratch-Ab12Cd`;
    expect(isOwnScratch(own, base, new Set([own]))).toBe(true);
    expect(isOwnScratch(own, base, new Set())).toBe(false);
    expect(isOwnScratch(`${base}/scratch-Ab12Cd/../x`, base, new Set([`${base}/scratch-Ab12Cd/../x`]))).toBe(false);
    expect(isOwnScratch("/w/char", base, new Set(["/w/char"]))).toBe(false);
    expect(isOwnScratch(path.posix.join(base, "other"), base, new Set([path.posix.join(base, "other")]))).toBe(false);
  });

  test("a received record must answer the run's challenge, revision and distribution", () => {
    const r = buildRecord(machineLikeMeasurements(), ctx());
    const expected = { challenge: "challenge-0001", revision: REVISION, distribution: "fixture-distro" };
    expect(verifyChannel(r, expected)).toEqual([]);
    expect(verifyChannel(r, { ...expected, challenge: "other-0002" }).some((p) => p.includes("challenge"))).toBe(true);
    expect(verifyChannel(r, { ...expected, revision: "f".repeat(40) }).some((p) => p.includes("revision"))).toBe(true);
    expect(verifyChannel(r, { ...expected, distribution: "another" }).some((p) => p.includes("distribution"))).toBe(true);
  });

  test("the distribution's registered disk location is compared with the system drive", () => {
    const reg = [
      "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss\\{a}",
      "    DistributionName    REG_SZ    one",
      "    BasePath    REG_SZ    \\\\?\\Q:\\vm\\one",
      "",
      "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss\\{b}",
      "    DistributionName    REG_SZ    two",
      "    BasePath    REG_SZ    R:\\vm\\two",
    ].join("\r\n");
    expect(diskOnSystemDrive(reg, "one", "Q:")).toBe(true);
    expect(diskOnSystemDrive(reg, "two", "Q:")).toBe(false);
    expect(diskOnSystemDrive(reg, "three", "Q:")).toBeNull();
  });

  test("harness feasibility and the pre-authentication stop rules", () => {
    const h = machineLikeMeasurements().harnesses[0]!;
    expect(deriveHarnessFeasibility(h)).toBe("started-before-authentication");
    expect(deriveHarnessFeasibility({ ...h, version: { exitCode: 0, line: "9.9.9", matchesPin: false } })).toBe("pin-mismatch");
    expect(deriveHarnessFeasibility({ ...h, preAuthStart: null })).toBe("version-only");
    expect(deriveHarnessFeasibility({ ...h, binary: null })).toBe("not-installed");
    expect(classifyPreAuthStop(1, "Not logged in · Please run /login")).toEqual({ stopped: true, reason: "authentication-required" });
    expect(classifyPreAuthStop(1, "Transport: ENETUNREACH: Was there a typo in the url or port?")).toEqual({ stopped: true, reason: "network-contained" });
    expect(classifyPreAuthStop(0, "0 credentials")).toEqual({ stopped: true, reason: "credentials-listed" });
    expect(classifyPreAuthStop(0, "Not logged in")).toEqual({ stopped: false, reason: "other" });
    expect(classifyPreAuthStop(null, "")).toEqual({ stopped: false, reason: "other" });
    expect(classifyPreAuthStop(1, "Server process exited with code 1")).toEqual({ stopped: false, reason: "other" });
  });

  test("the characterization filter checks the architecture first and keeps every jump in range", () => {
    for (const variant of ["clone3-enosys", "clone3-eperm"] as const) {
      const insns = buildFilter(variant);
      expect(insns[0]).toEqual({ code: 0x20, jt: 0, jf: 0, k: 4 });
      expect(insns[1]!.k).toBe(0xc000003e);
      for (const i of insns) {
        expect(i.jt).toBeLessThanOrEqual(255);
        expect(i.jf).toBeLessThanOrEqual(255);
      }
      const rets = insns.filter((i) => i.code === 0x06).map((i) => i.k >>> 0);
      expect(rets).toContain(0x80000000);
      expect(rets).toContain(0x00050000 | (variant === "clone3-enosys" ? 38 : 1));
    }
  });
});

describe("the command-line entries refuse a bad work root before any probe", () => {
  const repo = path.resolve(import.meta.dir, "../../../..");
  const run = (script: string, env: Record<string, string>) =>
    Bun.spawnSync({
      cmd: [process.execPath, path.join(import.meta.dir, script), ...(script === "probe.ts" ? ["--mode", "wsl2", "--emit", "stdout"] : [])],
      env: { PATH: process.env["PATH"] ?? "", SystemDrive: process.env["SystemDrive"] ?? "", SystemRoot: process.env["SystemRoot"] ?? "", ...env },
      stdout: "pipe",
      stderr: "pipe",
    });

  test("probe arguments are closed", () => {
    expect(parseProbeArgs(["--mode", "wsl2"])).toEqual({ mode: "wsl2", emit: "file", challenge: null });
    expect("error" in parseProbeArgs(["--mode", "bsd"])).toBe(true);
    expect("error" in parseProbeArgs(["--mode", "linux", "--challenge", "x y"])).toBe(true);
    expect("error" in parseProbeArgs(["--mode", "linux", "--extra"])).toBe(true);
  });

  for (const script of ["probe.ts", "run-wsl2.ts"]) {
    test(`${script} fails closed without a work root and with one inside the repository`, () => {
      const unset = run(script, {});
      expect(unset.exitCode).toBe(1);
      expect(unset.stderr.toString()).toContain("AFW_WORK_ROOT");
      expect(unset.stdout.toString()).toBe("");
      const inside = run(script, { AFW_WORK_ROOT: repo });
      expect(inside.exitCode).toBe(1);
      expect(inside.stderr.toString()).toContain("OUTSIDE the repository");
      expect(inside.stdout.toString()).toBe("");
    }, 60_000);
  }
});
