// The facility port of the Linux characterization probe (plan task P2-CHAR-LNX) and the
// collection order. The live port (`native-port.ts`) measures the running host; the
// offline self-tests inject doubles. `collectMeasurements` owns the dependency gating:
// a probe whose prerequisite was absent is recorded as not run, never inferred.

import type {
  AuditFacts,
  CgroupFacts,
  ChildRun,
  HarnessRun,
  HostFacts,
  LandlockAbiFacts,
  LandlockReport,
  LaunchReport,
  LsmFacts,
  Measurements,
  RuntimeRun,
  SeccompFacts,
  SeccompReport,
  SubidFacts,
  UsernsFacts,
  WslFacts,
} from "./types.ts";

/** How the launch probe reaches a delegated cgroup, if at all. */
export type CgroupRoute = "own" | "user-manager" | "none";

export interface LinuxFacilityPort {
  host(): HostFacts;
  lsm(host: HostFacts): LsmFacts;
  landlockAbi(): LandlockAbiFacts;
  /** Kernel-log lines carrying a Landlock audit record, or null when the log is unreadable. */
  kernelLogLandlockLines(): number | null;
  landlock(abi: number): ChildRun<LandlockReport>;
  audit(host: HostFacts, landlockLinesDelta: number | null): AuditFacts;
  userns(): UsernsFacts;
  helpers(): Measurements["helpers"];
  subids(): SubidFacts;
  cgroup(): CgroupFacts;
  launch(route: CgroupRoute, helpers: Measurements["helpers"], subids: SubidFacts, wsl: WslFacts | null): ChildRun<LaunchReport>;
  seccompKernel(host: HostFacts): SeccompFacts["kernel"];
  seccompFilter(): ChildRun<SeccompReport>;
  runtimes(usernsAvailable: boolean): RuntimeRun[];
  wsl(): WslFacts | null;
  harnesses(usernsAvailable: boolean): HarnessRun[];
  runtimeVersions(): Measurements["runtimeVersions"];
}

/** Pick the cgroup route from independently observed cgroup facts. */
export function chooseCgroupRoute(c: CgroupFacts): CgroupRoute {
  if (!c.mount.present) return "none";
  if (c.ownCgroup.writable && c.ownCgroup.procsWritable) return "own";
  if (c.userManager.reachable && c.userManager.ownedByUser) return "user-manager";
  return "none";
}

export function collectMeasurements(port: LinuxFacilityPort, progress: (step: string) => void = () => {}): Measurements {
  progress("host");
  const host = port.host();
  const lsm = port.lsm(host);
  const landlockAbi = port.landlockAbi();

  progress("landlock");
  const before = port.kernelLogLandlockLines();
  const landlock: ChildRun<LandlockReport> =
    landlockAbi.abi !== null && landlockAbi.abi >= 1
      ? port.landlock(landlockAbi.abi)
      : { status: "not-run", blockedBy: "linux.landlock-abi" };
  const after = port.kernelLogLandlockLines();
  const delta = before !== null && after !== null ? Math.max(0, after - before) : null;

  progress("audit");
  const audit = port.audit(host, delta);

  progress("namespaces");
  const userns = port.userns();
  const helpers = port.helpers();
  const subids = port.subids();
  const cgroup = port.cgroup();
  const wsl = host.mode === "wsl2" ? port.wsl() : null;
  const usernsAvailable = userns.run.status === "ran";

  progress("launch");
  const launch: ChildRun<LaunchReport> = usernsAvailable
    ? port.launch(chooseCgroupRoute(cgroup), helpers, subids, wsl)
    : { status: "not-run", blockedBy: "linux.unprivileged-userns" };

  progress("seccomp");
  const kernel = port.seccompKernel(host);
  const filter = port.seccompFilter();
  const filterInstalled = filter.status === "ran" && filter.report.install.filter === 0;
  const runtimes = filterInstalled ? port.runtimes(usernsAvailable) : [];

  progress("harnesses");
  const harnesses = port.harnesses(usernsAvailable);

  return {
    host,
    lsm,
    landlockAbi,
    landlock,
    audit,
    userns,
    helpers,
    subids,
    cgroup,
    launch,
    seccomp: { kernel, filter, runtimes },
    wsl,
    harnesses,
    runtimeVersions: port.runtimeVersions(),
  };
}
