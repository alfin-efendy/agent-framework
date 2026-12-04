// The characterization record of the Linux and WSL2 eval worker boundary facilities
// (plan task P2-CHAR-LNX; spec sections 14.2 and 19). Pure: no I/O, runs on every
// platform. Verdicts are DERIVED here, mechanically, from raw measurements
// (`types.ts`); nothing else in this directory assigns an outcome.
//
// Outcomes:
//   positive        the facility was exercised and the property held (witness given)
//   negative        the facility was exercised and the property did not hold
//   absent          a prerequisite is missing; named by its exact closed item
//   not-measurable  an operator-provisioned item this probe may not measure here
//   not-run         a dependency was absent, so the probe did not run (no inference)
//   probe-error     the probe itself failed or its control was not meaningful

import type {
  ChildRun,
  HarnessRun,
  HelperFact,
  KillResult,
  LandlockChecks,
  Measurements,
  ProcStatus,
} from "./types.ts";

export const RECORD_SCHEMA_ID = "afw-char-linux/1";
export const PINNED_LANDLOCK_MINIMUM_ABI = 7;
export const LSM_ID_LANDLOCK = 110;

export const OUTCOMES = ["positive", "negative", "absent", "not-measurable", "not-run", "probe-error"] as const;
export type Outcome = (typeof OUTCOMES)[number];

/** The closed provisioning items of spec 14.2 that this characterization may name. */
export const ITEM_IDS = [
  "linux.unprivileged-userns",
  "linux.subordinate-ids",
  "linux.uid-map-helpers",
  "linux.worker-launch",
  "linux.observer-access",
  "linux.cgroup-v2-delegated",
  "linux.landlock-abi",
  "linux.seccomp",
  "linux.audit-readable",
  "linux.eval-vault-private",
  "wsl.distribution-provisioned",
  "wsl.interop-disabled",
  "wsl.automount-disabled",
  "wsl.disk-off-system-drive",
  "runner.linux-host",
] as const;
export type ItemId = (typeof ITEM_IDS)[number];

/** Items this unit may not measure, per mode (plan P2-CHAR-LNX "Cannot measure here"). */
export const OPERATOR_ITEMS: Record<"wsl2" | "linux", readonly ItemId[]> = {
  wsl2: [
    "wsl.distribution-provisioned",
    "wsl.interop-disabled",
    "wsl.automount-disabled",
    "wsl.disk-off-system-drive",
    "linux.audit-readable",
    "linux.observer-access",
    "linux.eval-vault-private",
    "runner.linux-host",
  ],
  linux: ["linux.audit-readable", "linux.observer-access", "linux.eval-vault-private", "runner.linux-host"],
};

export type Desired = "positive" | "negative" | "informational";

interface FacilitySpec {
  id: string;
  item: ItemId | null;
  desired: Desired;
  wslOnly?: true;
  /** What the facility observation covers. */
  scope: string;
}

const SELF = "probe user, unprivileged, under the probe's own scratch directory";

/** The closed facility table: id, the item it is classified under, what the boundary needs. */
export const FACILITIES: readonly FacilitySpec[] = [
  { id: "kernel.release", item: null, desired: "informational", scope: "running kernel" },
  { id: "lsm.landlock-active", item: "linux.landlock-abi", desired: "positive", scope: "active security-module list of the running kernel" },
  { id: "landlock.abi", item: "linux.landlock-abi", desired: "positive", scope: "ABI version query against the pinned minimum profile" },
  { id: "landlock.fs-enforcement", item: "linux.landlock-abi", desired: "positive", scope: `paired read and write controls, ${SELF}` },
  { id: "landlock.exec-inheritance", item: "linux.landlock-abi", desired: "positive", scope: "a program executed after the domain was created" },
  { id: "landlock.log-flags-accepted", item: "linux.landlock-abi", desired: "positive", scope: "restrict-self logging flags accepted by the kernel (acceptance only, not delivery)" },
  { id: "landlock.net-tcp", item: "linux.landlock-abi", desired: "positive", scope: "TCP connect rules on probe-owned loopback listeners" },
  { id: "landlock.scopes", item: "linux.landlock-abi", desired: "positive", scope: "signal and abstract-socket scoping against probe-owned targets" },
  { id: "audit.readable-by-unprivileged-user", item: "linux.audit-readable", desired: "negative", scope: "audit interfaces and the kernel log as seen by the unprivileged probe user" },
  { id: "audit.landlock-trusted-delivery", item: "linux.audit-readable", desired: "positive", scope: "delivery of post-exec Landlock records to a trusted reader" },
  { id: "userns.unprivileged", item: "linux.unprivileged-userns", desired: "positive", scope: `user namespace creation, ${SELF}` },
  { id: "idmap.helpers-present", item: "linux.uid-map-helpers", desired: "positive", scope: "presence and version of the id-mapping helpers" },
  { id: "idmap.effective-authority", item: "linux.uid-map-helpers", desired: "positive", scope: "authority to map the subordinate ranges into a fresh child" },
  { id: "subids.ranges", item: "linux.subordinate-ids", desired: "positive", scope: "subordinate id ranges of the probe user (read only)" },
  { id: "cgroup.v2-mounted", item: "linux.cgroup-v2-delegated", desired: "positive", scope: "cgroup v2 hierarchy mount and root controllers" },
  { id: "cgroup.own-cgroup-writable", item: "linux.cgroup-v2-delegated", desired: "informational", scope: "the cgroup the probe was started in" },
  { id: "cgroup.delegated-subtree", item: "linux.cgroup-v2-delegated", desired: "positive", scope: "a delegated subtree writable by the probe user with the process and memory controllers" },
  { id: "launch.clone3-namespaces-pidfd", item: "linux.worker-launch", desired: "positive", scope: "one clone3 call creating user, mount, PID, network, IPC and UTS namespaces with a process handle" },
  { id: "launch.cgroup-placement", item: "linux.worker-launch", desired: "positive", scope: "creation directly into a delegated leaf, read from outside before the child ran" },
  { id: "launch.idmap-descriptor-handoff", item: "linux.worker-launch", desired: "positive", scope: "id maps written through an open process-directory descriptor of the fresh child (own ids only)" },
  { id: "launch.cgroupns-after-placement", item: "linux.worker-launch", desired: "positive", scope: "cgroup namespace created inside the leaf after placement" },
  { id: "launch.cgroupns-at-clone-rooted-at-leaf", item: "linux.worker-launch", desired: "informational", scope: "a cgroup namespace requested at clone time together with placement" },
  { id: "launch.capabilities-cleared", item: "linux.worker-launch", desired: "positive", scope: "every capability set of the bootstrap, verified inside and outside" },
  { id: "launch.distinct-worker-identity", item: "linux.uid-map-helpers", desired: "positive", scope: "non-zero worker ids and cleared supplementary groups" },
  { id: "launch.descriptor-hygiene", item: "linux.worker-launch", desired: "positive", scope: "descriptors of the fresh child before exec, read from outside" },
  { id: "launch.cgroup-kill", item: "linux.worker-launch", desired: "positive", scope: "the leaf's kill operation and the populated flag" },
  { id: "launch.pids-limit", item: "linux.cgroup-v2-delegated", desired: "positive", scope: "process-count limit over descendants including double forks" },
  { id: "launch.memory-limit", item: "linux.cgroup-v2-delegated", desired: "positive", scope: "memory limit written to the leaf and read back" },
  { id: "mount.private-root-switch", item: "linux.worker-launch", desired: "positive", scope: "private propagation, fresh root, read-only binds, old root detached" },
  { id: "net.loopback-only", item: "linux.worker-launch", desired: "positive", scope: "network namespace interfaces, loopback round trip, external reach" },
  { id: "seccomp.nnp-filter", item: "linux.seccomp", desired: "positive", scope: "filter installation under no-new-privileges with witnessed actions" },
  { id: "seccomp.exec-inheritance", item: "linux.seccomp", desired: "positive", scope: "filter and no-new-privileges across exec into a runtime" },
  { id: "seccomp.architectures", item: "linux.seccomp", desired: "positive", scope: "native architecture token and the alternate syscall entry points" },
  { id: "seccomp.clone3-unavailable-fallback", item: "linux.seccomp", desired: "positive", scope: "runtimes starting threads and processes while clone3 is denied" },
  { id: "observer.cross-identity-inspection", item: "linux.observer-access", desired: "positive", scope: "trusted inspection across mapped identities" },
  { id: "linux.eval-vault", item: "linux.eval-vault-private", desired: "positive", scope: "the supervisor-owned private vault" },
  { id: "runner.linux-host", item: "runner.linux-host", desired: "positive", scope: "a declared, provisioned Linux host" },
  { id: "wsl.eval-distribution", item: "wsl.distribution-provisioned", desired: "positive", wslOnly: true, scope: "the pinned eval distribution" },
  { id: "wsl.eval-interop-disabled", item: "wsl.interop-disabled", desired: "positive", wslOnly: true, scope: "Windows executable interop disabled in the pinned eval distribution" },
  { id: "wsl.eval-automount-disabled", item: "wsl.automount-disabled", desired: "positive", wslOnly: true, scope: "no Windows drive or share mounted in the pinned eval distribution, verified after startup" },
  { id: "wsl.interop-enabled", item: "wsl.interop-disabled", desired: "negative", wslOnly: true, scope: "Windows executable interop in this existing distribution (not the eval distribution)" },
  { id: "wsl.drive-automount", item: "wsl.automount-disabled", desired: "negative", wslOnly: true, scope: "Windows drives mounted into this existing distribution (not the eval distribution)" },
  { id: "wsl.windows-shares", item: "wsl.automount-disabled", desired: "negative", wslOnly: true, scope: "other Windows-backed mounts in this existing distribution's mount table" },
  { id: "wsl.disk-location", item: "wsl.disk-off-system-drive", desired: "positive", wslOnly: true, scope: "the distribution's virtual disk location" },
] as const;

export function facilitySpecs(mode: "wsl2" | "linux"): FacilitySpec[] {
  return FACILITIES.filter((f) => mode === "wsl2" || !f.wslOnly);
}

export interface FacilityEntry {
  id: string;
  item: ItemId | null;
  desired: Desired;
  outcome: Outcome;
  scope: string;
  witness: Record<string, unknown>;
  note: string;
}

// ---- errno vocabulary ------------------------------------------------------

export const ERRNO = {
  EPERM: 1,
  ENOENT: 2,
  EBADF: 9,
  EAGAIN: 11,
  EACCES: 13,
  EFAULT: 14,
  EBUSY: 16,
  EINVAL: 22,
  EROFS: 30,
  ENOSYS: 38,
  EOPNOTSUPP: 95,
  ENETUNREACH: 101,
  ECONNREFUSED: 111,
} as const;

const ERRNO_NAMES: Record<number, string> = Object.fromEntries(
  Object.entries(ERRNO).map(([name, value]) => [value, name]),
);

/** A readable rendering of an errno-or-zero result, for witnesses. */
export function errnoName(value: number | null | undefined): string {
  if (value === null || value === undefined) return "unknown";
  if (value === 0) return "ok";
  return ERRNO_NAMES[value] ?? `errno-${value}`;
}

const LSM_NAMES: Record<number, string> = {
  100: "capability",
  101: "selinux",
  102: "smack",
  103: "tomoyo",
  104: "apparmor",
  105: "yama",
  106: "loadpin",
  107: "safesetid",
  108: "lockdown",
  109: "bpf",
  110: "landlock",
  111: "ima",
  112: "evm",
  113: "ipe",
};

// ---- derivation helpers ----------------------------------------------------

function spec(id: string): FacilitySpec {
  const found = FACILITIES.find((f) => f.id === id);
  if (!found) throw new Error(`unknown facility id ${id}`);
  return found;
}

function entry(id: string, outcome: Outcome, witness: Record<string, unknown>, note = ""): FacilityEntry {
  const s = spec(id);
  return { id, item: s.item, desired: s.desired, outcome, scope: s.scope, witness, note };
}

function notRun(id: string, blockedBy: string, note = ""): FacilityEntry {
  return entry(id, "not-run", { blockedBy }, note || `not run: ${blockedBy} was not available, so no outcome is inferred`);
}

function childProblem<T>(id: string, run: ChildRun<T>): FacilityEntry | null {
  if (run.status === "not-run") return notRun(id, run.blockedBy);
  if (run.status === "failed") {
    return entry(id, "probe-error", {
      error: run.error,
      exitCode: run.exitCode,
      signal: run.signal,
      stderrTail: run.stderrTail,
    }, "the probe child did not produce a report");
  }
  return null;
}

const ZERO_CAPS = /^0+$/;

function capsCleared(status: ProcStatus | null): boolean {
  if (!status) return false;
  return [status.capInh, status.capPrm, status.capEff, status.capBnd, status.capAmb].every(
    (v) => typeof v === "string" && ZERO_CAPS.test(v),
  );
}

function killHeld(kill: KillResult): boolean {
  // CLD_KILLED = 2, SIGKILL = 9.
  return kill.cgroupKill === 0 && kill.waitid === 0 && kill.siCode === 2 && kill.siStatus === 9 && kill.populatedAfter === "0";
}

function checksWitness(c: LandlockChecks): Record<string, string> {
  return Object.fromEntries(Object.entries(c).map(([k, v]) => [k, errnoName(v)]));
}

const NAMESPACES_AT_CLONE = ["user", "mnt", "pid", "net", "ipc", "uts"] as const;

// ---- per-facility derivations ----------------------------------------------

function deriveKernel(m: Measurements): FacilityEntry {
  return entry("kernel.release", "positive", {
    release: m.host.kernelRelease,
    version: m.host.kernelVersion,
    machine: m.host.machine,
    os: m.host.osRelease,
  });
}

function deriveLsm(m: Measurements): FacilityEntry {
  const lm = m.lsm.listModules;
  const base = { configLsm: m.lsm.configLsm, cmdlineLsm: m.lsm.cmdlineLsm, securityfsList: m.lsm.securityfsList };
  if (lm.ok) {
    const names = lm.ids.map((id) => LSM_NAMES[id] ?? `lsm-${id}`);
    const witness = { ...base, activeModules: names, source: "lsm_list_modules system call" };
    return lm.ids.includes(LSM_ID_LANDLOCK)
      ? entry("lsm.landlock-active", "positive", witness)
      : entry("lsm.landlock-active", "absent", witness, "Landlock is not in the active module list");
  }
  const abi = m.landlockAbi;
  const witness = { ...base, listModulesErrno: errnoName(lm.errno), abiQuery: abi.abi ?? errnoName(abi.abiErrno) };
  if (abi.abi !== null && abi.abi > 0) {
    return entry("lsm.landlock-active", "positive", witness, "module list unavailable; active by ABI query");
  }
  return entry("lsm.landlock-active", "absent", witness, "neither the module list nor the ABI query shows Landlock active");
}

function deriveLandlockAbi(m: Measurements): FacilityEntry {
  const a = m.landlockAbi;
  const witness = { abi: a.abi, errata: a.errata, queryErrno: a.abiErrno === null ? null : errnoName(a.abiErrno), pinnedMinimum: PINNED_LANDLOCK_MINIMUM_ABI };
  if (a.abi === null) return entry("landlock.abi", "absent", witness, "the ABI query failed (disabled at boot or not built)");
  if (a.abi < PINNED_LANDLOCK_MINIMUM_ABI) {
    return entry("landlock.abi", "absent", witness, `ABI ${a.abi} is below the pinned minimum profile ${PINNED_LANDLOCK_MINIMUM_ABI}`);
  }
  return entry("landlock.abi", "positive", witness);
}

function deriveLandlockFs(m: Measurements): FacilityEntry {
  const id = "landlock.fs-enforcement";
  const problem = childProblem(id, m.landlock);
  if (problem) return problem;
  if (m.landlock.status !== "ran") throw new Error("unreachable");
  const r = m.landlock.report;
  const witness = {
    handled: r.handled,
    restrict: { flags: r.restrict.flags, result: errnoName(r.restrict.errno) },
    before: checksWitness(r.control),
    after: checksWitness(r.after),
  };
  const controlMeaningful = r.control.allowedRead === 0 && r.control.deniedRead === 0 && r.control.readOnlyWrite === 0;
  if (!controlMeaningful) return entry(id, "probe-error", witness, "a paired control failed without the ruleset, so the denial would not be meaningful");
  if (r.noNewPrivs !== 0 || r.createRuleset !== 0 || r.restrict.errno !== 0) {
    return entry(id, "negative", witness, "the ruleset could not be created or enforced");
  }
  const held = r.after.allowedRead === 0 && r.after.deniedRead === ERRNO.EACCES && r.after.readOnlyWrite === ERRNO.EACCES;
  return held
    ? entry(id, "positive", witness, "the target readable and writable without the ruleset is denied under it; the granted read still succeeds")
    : entry(id, "negative", witness, "the enforced ruleset did not produce the expected denials");
}

function deriveLandlockExec(m: Measurements): FacilityEntry {
  const id = "landlock.exec-inheritance";
  const problem = childProblem(id, m.landlock);
  if (problem) return problem;
  if (m.landlock.status !== "ran") throw new Error("unreachable");
  const ex = m.landlock.report.exec;
  if (!ex) return entry(id, "probe-error", {}, "the executed program produced no output");
  const witness = { deniedReadExit: ex.deniedExit, allowedReadBytes: ex.allowedBytes, output: ex.raw };
  if (ex.deniedExit === null || ex.allowedBytes === null) return entry(id, "probe-error", witness, "the executed program's output could not be parsed");
  if (ex.deniedExit !== 0 && ex.allowedBytes > 0) return entry(id, "positive", witness);
  return entry(id, "negative", witness, "the domain did not restrict the program executed after it was created");
}

function deriveLandlockFlags(m: Measurements): FacilityEntry {
  const id = "landlock.log-flags-accepted";
  const problem = childProblem(id, m.landlock);
  if (problem) return problem;
  if (m.landlock.status !== "ran") throw new Error("unreachable");
  const r = m.landlock.report;
  const matrix = r.flagMatrix.map((f) => ({ name: f.name, flags: f.flags, withRuleset: f.withRuleset, result: errnoName(f.errno) }));
  const witness = { restrictSelf: { flags: r.restrict.flags, result: errnoName(r.restrict.errno) }, matrix };
  const logFlags = r.flagMatrix.filter((f) => f.name.startsWith("LOG_"));
  if (r.restrict.errno !== 0 || logFlags.length === 0) return entry(id, "negative", witness, "the production flag (new-exec logging) was refused");
  const all = logFlags.every((f) => f.errno === 0);
  return all
    ? entry(id, "positive", witness, "flag acceptance is not delivery: see audit.landlock-trusted-delivery")
    : entry(id, "negative", witness, "at least one logging flag was refused");
}

function deriveLandlockNet(m: Measurements): FacilityEntry {
  const id = "landlock.net-tcp";
  const problem = childProblem(id, m.landlock);
  if (problem) return problem;
  if (m.landlock.status !== "ran") throw new Error("unreachable");
  const r = m.landlock.report;
  if (r.abi < 4) return entry(id, "absent", { abi: r.abi }, "TCP rules need ABI 4");
  const witness = {
    handledNet: r.handled.net,
    before: { allowedPort: errnoName(r.control.tcpAllowedPort), otherPort: errnoName(r.control.tcpOtherPort) },
    after: { allowedPort: errnoName(r.after.tcpAllowedPort), otherPort: errnoName(r.after.tcpOtherPort) },
  };
  if (r.control.tcpAllowedPort !== 0 || r.control.tcpOtherPort !== 0) return entry(id, "probe-error", witness, "a loopback control connection failed without the ruleset");
  return r.after.tcpAllowedPort === 0 && r.after.tcpOtherPort === ERRNO.EACCES
    ? entry(id, "positive", witness)
    : entry(id, "negative", witness);
}

function deriveLandlockScopes(m: Measurements): FacilityEntry {
  const id = "landlock.scopes";
  const problem = childProblem(id, m.landlock);
  if (problem) return problem;
  if (m.landlock.status !== "ran") throw new Error("unreachable");
  const r = m.landlock.report;
  if (r.abi < 6) return entry(id, "absent", { abi: r.abi }, "scoping needs ABI 6");
  const witness = {
    scoped: r.handled.scoped,
    before: { signal: errnoName(r.control.signalOutside), abstractUnix: errnoName(r.control.abstractUnixOutside) },
    after: { signal: errnoName(r.after.signalOutside), abstractUnix: errnoName(r.after.abstractUnixOutside) },
  };
  if (r.control.signalOutside !== 0 || r.control.abstractUnixOutside !== 0) return entry(id, "probe-error", witness, "a scoping control failed without the ruleset");
  return r.after.signalOutside === ERRNO.EPERM && r.after.abstractUnixOutside === ERRNO.EPERM
    ? entry(id, "positive", witness)
    : entry(id, "negative", witness);
}

function deriveAuditUnprivileged(m: Measurements): FacilityEntry {
  const id = "audit.readable-by-unprivileged-user";
  const a = m.audit;
  const witness = {
    netlinkAuditGet: {
      socket: errnoName(a.netlinkAuditGet.socketErrno),
      send: errnoName(a.netlinkAuditGet.sendErrno),
      replyType: a.netlinkAuditGet.replyType,
      replyError: a.netlinkAuditGet.replyErrno === null ? null : errnoName(a.netlinkAuditGet.replyErrno),
    },
    readLogGroupBind: errnoName(a.readlogBind),
    dmesgRestrict: a.dmesgRestrict,
    kernelLogReadable: a.kernelLogReadable,
    landlockRecordsInKernelLog: a.landlockRecordsInKernelLog,
  };
  const netlinkDenied =
    a.netlinkAuditGet.socketErrno !== 0 ||
    a.netlinkAuditGet.sendErrno !== 0 ||
    a.netlinkAuditGet.replyErrno === ERRNO.EPERM;
  const readlogDenied = a.readlogBind !== 0;
  const recordsLeaked = (a.landlockRecordsInKernelLog ?? 0) > 0;
  if (recordsLeaked) return entry(id, "positive", witness, "Landlock audit records reached the kernel log, which this unprivileged user can read");
  if (netlinkDenied && readlogDenied) {
    return entry(id, "negative", witness, a.kernelLogReadable
      ? "the audit interfaces are denied; the kernel log is readable by unprivileged users but carried no Landlock record"
      : "the audit interfaces and the kernel log are denied to the unprivileged user");
  }
  return entry(id, "positive", witness, "an audit interface accepted the unprivileged user");
}

function deriveAuditDelivery(m: Measurements): FacilityEntry {
  const flags = deriveLandlockFlags(m);
  return entry("audit.landlock-trusted-delivery", "not-measurable", {
    logFlagsAccepted: flags.outcome === "positive",
    cmdlineAudit: m.audit.cmdlineAudit,
    kernelAuditConfig: m.host.kernelConfig?.["CONFIG_AUDIT"] ?? null,
    landlockRecordsInKernelLog: m.audit.landlockRecordsInKernelLog,
  }, "a trusted reader or authenticated host collector needs audit enabled and read rights an unprivileged probe may not obtain; operator-provisioned item");
}

function deriveUserns(m: Measurements): FacilityEntry {
  const id = "userns.unprivileged";
  const run = m.userns.run;
  if (run.status === "not-run") return notRun(id, run.blockedBy);
  if (run.status === "failed") {
    return entry(id, "absent", {
      maxUserNamespaces: m.userns.maxUserNamespaces,
      error: run.error,
      stderrTail: run.stderrTail,
    }, "an unprivileged user namespace could not be created");
  }
  const r = run.report;
  const fields = r.uidMap.trim().split(/\s+/);
  const witness = { maxUserNamespaces: m.userns.maxUserNamespaces, uidMap: r.uidMap.trim(), gidMap: r.gidMap.trim(), setgroups: r.setgroups.trim(), uidInside: r.uidInside };
  const ok = r.uidInside === 0 && fields[0] === "0" && fields[1] === String(m.host.uid) && fields[2] === "1";
  return ok ? entry(id, "positive", witness) : entry(id, "probe-error", witness, "the namespace was created but its map is unexpected");
}

function helperWitness(h: HelperFact): Record<string, unknown> {
  return { path: h.path, version: h.version, setuid: h.setuid, fileCapabilities: h.fileCapabilities };
}

function deriveHelpers(m: Measurements): FacilityEntry {
  const { newuidmap, newgidmap } = m.helpers;
  const witness = { newuidmap: helperWitness(newuidmap), newgidmap: helperWitness(newgidmap) };
  if (newuidmap.path && newgidmap.path) return entry("idmap.helpers-present", "positive", witness, "presence only; effective authority is a separate facility");
  return entry("idmap.helpers-present", "absent", witness, "the id-mapping helpers are not installed");
}

function launchReport(m: Measurements) {
  return m.launch.status === "ran" ? m.launch.report : null;
}

function deriveAuthority(m: Measurements): FacilityEntry {
  const id = "idmap.effective-authority";
  const helpersPresent = Boolean(m.helpers.newuidmap.path && m.helpers.newgidmap.path);
  const worker = launchReport(m)?.worker ?? null;
  const direct = worker
    ? { multiRangeDirectWrite: errnoName(worker.idmap.multiRangeWrite), uidMapAfter: worker.idmap.uidMapRead, gidMapAfter: worker.idmap.gidMapRead }
    : null;
  if (!helpersPresent) {
    return entry(id, "absent", { helpers: "absent", direct }, "without the helpers an unprivileged launcher may map only its own ids; the subordinate ranges are not mappable");
  }
  if (!worker) return notRun(id, "linux.worker-launch");
  const uid = worker.idmap.uidMapRead ?? "";
  const multi = uid.trim().split("\n").length > 1;
  return multi
    ? entry(id, "positive", { direct })
    : entry(id, "negative", { direct }, "the helpers are present but the subordinate range was not mapped");
}

function deriveSubids(m: Measurements): FacilityEntry {
  const s = m.subids;
  const total = (rs: { count: number }[]) => rs.reduce((n, r) => n + r.count, 0);
  const witness = {
    subuid: { readable: s.subuid.readable, ranges: s.subuid.ranges, total: total(s.subuid.ranges) },
    subgid: { readable: s.subgid.readable, ranges: s.subgid.ranges, total: total(s.subgid.ranges) },
    nsswitchSubid: s.nsswitchSubid,
  };
  if (s.subuid.ranges.length > 0 && s.subgid.ranges.length > 0) {
    return entry("subids.ranges", "positive", witness, "ranges exist; whether they suffice depends on the concurrent worker count the backend allocates per worker");
  }
  return entry("subids.ranges", "absent", witness, "no subordinate range is assigned to the probe user");
}

function deriveCgroupMount(m: Measurements): FacilityEntry {
  const c = m.cgroup;
  const witness = { mountPoint: c.mount.mountPoint, nsdelegate: c.mount.nsdelegate, rootControllers: c.rootControllers };
  return c.mount.present
    ? entry("cgroup.v2-mounted", "positive", witness)
    : entry("cgroup.v2-mounted", "absent", witness, "no cgroup v2 hierarchy is mounted");
}

function deriveOwnCgroup(m: Measurements): FacilityEntry {
  const o = m.cgroup.ownCgroup;
  const witness = { path: o.path, directoryWritable: o.writable, procsWritable: o.procsWritable };
  return entry("cgroup.own-cgroup-writable", o.writable && o.procsWritable ? "positive" : "negative", witness);
}

function deriveDelegated(m: Measurements): FacilityEntry {
  const id = "cgroup.delegated-subtree";
  const um = m.cgroup.userManager;
  const report = launchReport(m);
  const witness: Record<string, unknown> = {
    userManager: { reachable: um.reachable, state: um.state, delegatedPath: um.delegatedPath, ownedByUser: um.ownedByUser, controllers: um.controllers },
  };
  if (report?.scope) {
    const s = report.scope;
    witness["scope"] = {
      path: s.path,
      ownedByUser: s.ownedByUser,
      controllers: s.controllers,
      supervisorMove: errnoName(s.supervisorMove),
      enableControllers: errnoName(s.enableControllers),
      enabled: s.enabled,
    };
    const ok = s.ownedByUser && s.supervisorMove === 0 && s.enableControllers === 0 && s.enabled.includes("memory") && s.enabled.includes("pids");
    return ok
      ? entry(id, "positive", witness, "a transient scope of the user's service manager with delegation; process and memory controllers enabled for its leaves")
      : entry(id, "negative", witness, "the delegated scope did not accept the process and memory controllers");
  }
  const candidate = (m.cgroup.ownCgroup.writable && m.cgroup.ownCgroup.procsWritable) || (um.reachable && um.ownedByUser === true);
  if (m.launch.status === "not-run") {
    return candidate
      ? notRun(id, m.launch.blockedBy, "a delegated subtree appears available, but the launch probe that exercises it did not run")
      : entry(id, "absent", witness, "no delegated subtree is writable by the probe user");
  }
  if (m.cgroup.ownCgroup.writable && m.cgroup.ownCgroup.procsWritable) {
    return entry(id, "probe-error", witness, "the own cgroup is writable but no delegated launch report was produced");
  }
  if (m.launch.status === "failed") {
    witness["launchError"] = m.launch.error;
    return entry(id, um.reachable ? "probe-error" : "absent", witness, um.reachable ? "the delegated scope probe failed" : "no delegated subtree is reachable");
  }
  return entry(id, "absent", witness, "no delegated subtree is writable by the probe user");
}

function workerOf(m: Measurements, id: string): { worker: NonNullable<ReturnType<typeof launchReport>>["worker"]; problem: FacilityEntry | null } {
  const problem = childProblem(id, m.launch);
  if (problem) return { worker: null, problem };
  const r = launchReport(m);
  if (!r || !r.worker) return { worker: null, problem: entry(id, "probe-error", {}, "the launch report has no worker") };
  return { worker: r.worker, problem: null };
}

function deriveClone3(m: Measurements): FacilityEntry {
  const id = "launch.clone3-namespaces-pidfd";
  const { worker, problem } = workerOf(m, id);
  if (problem || !worker) return problem!;
  const c = worker.clone3;
  const differs = Object.fromEntries(
    NAMESPACES_AT_CLONE.map((ns) => [ns, Boolean(worker.nsChildBeforeExec[ns]) && worker.nsChildBeforeExec[ns] !== worker.nsParent[ns]]),
  );
  const witness = { clone3: errnoName(c.errno), flags: c.flags, pidfdSignalZero: errnoName(c.pidfdValid), newNamespaces: differs };
  if (c.errno !== 0) return entry(id, "negative", witness, "clone3 was refused");
  const all = NAMESPACES_AT_CLONE.every((ns) => differs[ns]);
  return all && c.pidfdValid === 0
    ? entry(id, "positive", witness)
    : entry(id, "negative", witness, "a namespace or the process handle was missing");
}

function derivePlacement(m: Measurements): FacilityEntry {
  const id = "launch.cgroup-placement";
  const r = launchReport(m);
  if (r && r.mode === "no-cgroup") return notRun(id, "linux.cgroup-v2-delegated");
  const { worker, problem } = workerOf(m, id);
  if (problem || !worker) return problem!;
  const p = worker.placementAtCreation;
  const witness = { observedBeforeChildRan: p.observed, expectedLeaf: p.expected };
  if (worker.clone3.errno !== 0) return entry(id, "negative", { ...witness, clone3: errnoName(worker.clone3.errno) });
  return p.observed !== null && p.observed === p.expected ? entry(id, "positive", witness) : entry(id, "negative", witness);
}

function deriveHandoff(m: Measurements): FacilityEntry {
  const id = "launch.idmap-descriptor-handoff";
  const { worker, problem } = workerOf(m, id);
  if (problem || !worker) return problem!;
  const i = worker.idmap;
  const witness = {
    procDirectoryOpen: errnoName(i.procDirOpen),
    setgroupsWrite: errnoName(i.setgroupsWrite),
    uidMapWrite: errnoName(i.uidMapWrite),
    gidMapWrite: errnoName(i.gidMapWrite),
    uidMapRead: i.uidMapRead,
    gidMapRead: i.gidMapRead,
  };
  if (worker.clone3.errno !== 0) return notRun(id, "launch.clone3-namespaces-pidfd");
  const expectUid = `0 ${m.host.uid} 1`;
  const expectGid = `0 ${m.host.gid} 1`;
  const norm = (s: string | null) => (s ?? "").trim().split(/\s+/).join(" ");
  const ok =
    i.procDirOpen === 0 && i.setgroupsWrite === 0 && i.uidMapWrite === 0 && i.gidMapWrite === 0 &&
    norm(i.uidMapRead) === expectUid && norm(i.gidMapRead) === expectGid;
  return ok
    ? entry(id, "positive", witness, "own ids only; mapping the subordinate ranges needs the helpers")
    : entry(id, "negative", witness);
}

function deriveCgroupnsAfter(m: Measurements): FacilityEntry {
  const id = "launch.cgroupns-after-placement";
  const r = launchReport(m);
  if (r && r.mode === "no-cgroup") return notRun(id, "linux.cgroup-v2-delegated");
  const { worker, problem } = workerOf(m, id);
  if (problem || !worker) return problem!;
  const b = worker.bootstrap;
  const witness = {
    insideView: b?.cgroupView ?? null,
    outsideCgroup: worker.outside.cgroup,
    expectedLeaf: worker.placementAtCreation.expected,
    namespaceChanged: worker.outside.nsCgroup !== null && worker.outside.nsCgroup !== worker.nsParent["cgroup"],
  };
  if (!b) return entry(id, "probe-error", { ...witness, bootstrapError: worker.bootstrapError }, "the bootstrap produced no report");
  const ok = witness.insideView === "0::/" && worker.outside.cgroup !== null && worker.outside.cgroup === worker.placementAtCreation.expected && witness.namespaceChanged;
  return ok ? entry(id, "positive", witness, "the namespace root is the leaf") : entry(id, "negative", witness);
}

function deriveCgroupnsAtClone(m: Measurements): FacilityEntry {
  const id = "launch.cgroupns-at-clone-rooted-at-leaf";
  const r = launchReport(m);
  if (r && r.mode === "no-cgroup") return notRun(id, "linux.cgroup-v2-delegated");
  const problem = childProblem(id, m.launch);
  if (problem) return problem;
  const c = r?.cgroupnsAtClone ?? null;
  if (!c) return entry(id, "probe-error", {}, "the clone-time namespace variant was not measured");
  const witness = { clone3: errnoName(c.errno), insideView: c.insideView, leaf: c.leaf };
  if (c.errno !== 0 || c.insideView === null) return entry(id, "probe-error", witness);
  return c.insideView === "0::/"
    ? entry(id, "positive", witness, "on this kernel the clone-time namespace was rooted at the placement target; creating it inside the leaf after placement stays valid")
    : entry(id, "negative", witness, "the clone-time namespace was rooted at the caller's cgroup, not the leaf: create it after placement");
}

function deriveCaps(m: Measurements): FacilityEntry {
  const id = "launch.capabilities-cleared";
  const { worker, problem } = workerOf(m, id);
  if (problem || !worker) return problem!;
  const b = worker.bootstrap;
  if (!b) return entry(id, "probe-error", { bootstrapError: worker.bootstrapError }, "the bootstrap produced no report");
  const i = b.identity;
  const witness = {
    boundingDrop: errnoName(i.boundingDrop),
    ambientClear: errnoName(i.ambientClear),
    capset: errnoName(i.capset),
    noNewPrivs: errnoName(i.noNewPrivs),
    inside: i.status,
    outside: worker.outside.status,
  };
  return capsCleared(i.status) && capsCleared(worker.outside.status) && i.noNewPrivs === 0
    ? entry(id, "positive", witness)
    : entry(id, "negative", witness);
}

function deriveDistinctIdentity(m: Measurements): FacilityEntry {
  const id = "launch.distinct-worker-identity";
  const helpersPresent = Boolean(m.helpers.newuidmap.path && m.helpers.newgidmap.path);
  const worker = launchReport(m)?.worker ?? null;
  const b = worker?.bootstrap ?? null;
  const witness = b
    ? {
        setgroupsClear: errnoName(b.identity.setgroupsClear),
        setresuidNonZero: errnoName(b.identity.setresuidNonZero),
        groupsOutside: worker?.outside.status?.groups ?? null,
        uidOutside: worker?.outside.status?.uid ?? null,
      }
    : { bootstrap: "no report" };
  if (!helpersPresent) {
    return entry(id, "absent", witness, "with only the launcher's own id mappable, no distinct non-zero worker id exists and supplementary groups cannot be cleared (setgroups is denied by design)");
  }
  if (!b) return notRun(id, "linux.worker-launch");
  return b.identity.setgroupsClear === 0 && b.identity.setresuidNonZero === 0
    ? entry(id, "positive", witness)
    : entry(id, "negative", witness);
}

function deriveHygiene(m: Measurements): FacilityEntry {
  const id = "launch.descriptor-hygiene";
  const { worker, problem } = workerOf(m, id);
  if (problem || !worker) return problem!;
  const fds = worker.descriptorsBeforeExec ?? "";
  const witness = { descriptorsBeforeExec: fds, expected: "0,1,2,3 (stdin, stdout, stderr, barrier)" };
  return fds === "0,1,2,3" ? entry(id, "positive", witness) : entry(id, "negative", witness);
}

function deriveKill(m: Measurements): FacilityEntry {
  const id = "launch.cgroup-kill";
  const r = launchReport(m);
  if (r && r.mode === "no-cgroup") return notRun(id, "linux.cgroup-v2-delegated");
  const { worker, problem } = workerOf(m, id);
  if (problem || !worker) return problem!;
  const k = worker.kill;
  const witness = { cgroupKill: errnoName(k.cgroupKill), waitid: errnoName(k.waitid), siCode: k.siCode, siStatus: k.siStatus, populatedAfter: k.populatedAfter };
  return killHeld(k) ? entry(id, "positive", witness) : entry(id, "negative", witness);
}

function derivePids(m: Measurements): FacilityEntry {
  const id = "launch.pids-limit";
  const r = launchReport(m);
  if (r && r.mode === "no-cgroup") return notRun(id, "linux.cgroup-v2-delegated");
  const problem = childProblem(id, m.launch);
  if (problem) return problem;
  const p = r?.pidsLimit ?? null;
  if (!p) return entry(id, "probe-error", {}, "the process limit was not measured");
  const witness = { max: p.max, current: p.current, eventsMax: p.eventsMax, forkedLine: p.forkedLine, kill: { held: killHeld(p.kill), populatedAfter: p.kill.populatedAfter } };
  const held = p.forkedLine && (p.eventsMax ?? 0) >= 1 && p.current !== null && p.current <= p.max && killHeld(p.kill);
  return held ? entry(id, "positive", witness) : entry(id, "negative", witness);
}

function deriveMemory(m: Measurements): FacilityEntry {
  const id = "launch.memory-limit";
  const r = launchReport(m);
  if (r && r.mode === "no-cgroup") return notRun(id, "linux.cgroup-v2-delegated");
  const problem = childProblem(id, m.launch);
  if (problem) return problem;
  const mem = r?.memoryLimit ?? null;
  if (!mem) return entry(id, "probe-error", {}, "the memory limit was not measured");
  const witness = { written: mem.written, readBack: mem.readBack, eventsReadable: mem.eventsReadable };
  return mem.readBack === mem.written && mem.eventsReadable ? entry(id, "positive", witness) : entry(id, "negative", witness);
}

function deriveMount(m: Measurements): FacilityEntry {
  const id = "mount.private-root-switch";
  const { worker, problem } = workerOf(m, id);
  if (problem || !worker) return problem!;
  const b = worker.bootstrap;
  if (!b) return entry(id, "probe-error", { bootstrapError: worker.bootstrapError }, "the bootstrap produced no report");
  const mt = b.mount;
  const witness = {
    makePrivate: errnoName(mt.makePrivate),
    sharedAfterPrivate: mt.sharedAfterPrivate,
    newRootTmpfs: errnoName(mt.newRootTmpfs),
    binds: mt.binds.map((x) => ({ target: x.target, result: errnoName(x.errno) })),
    readOnlyRemount: errnoName(mt.readOnlyRemount),
    pivotRoot: errnoName(mt.pivotRoot),
    detachOldRoot: errnoName(mt.detachOldRoot),
    procMount: errnoName(mt.procMount),
    mountPoints: mt.mountPoints,
    probes: Object.fromEntries(Object.entries(mt.probes).map(([k, v]) => [k, errnoName(v)])),
    descriptorTargets: mt.descriptorTargets,
  };
  const steps = [mt.makePrivate, mt.newRootTmpfs, mt.readOnlyRemount, mt.pivotRoot, mt.detachOldRoot, mt.procMount, ...mt.binds.map((x) => x.errno)];
  const p = mt.probes;
  const held =
    steps.every((s) => s === 0) &&
    mt.sharedAfterPrivate === 0 &&
    p.oldRoot === ERRNO.ENOENT &&
    p.hostHome === ERRNO.ENOENT &&
    p.windowsDriveRoot === ERRNO.ENOENT &&
    p.runtimeRead === 0 &&
    p.readOnlyWrite === ERRNO.EROFS &&
    p.workspaceWrite === 0;
  return held ? entry(id, "positive", witness) : entry(id, "negative", witness);
}

function deriveNet(m: Measurements): FacilityEntry {
  const id = "net.loopback-only";
  const { worker, problem } = workerOf(m, id);
  if (problem || !worker) return problem!;
  const b = worker.bootstrap;
  if (!b) return entry(id, "probe-error", { bootstrapError: worker.bootstrapError }, "the bootstrap produced no report");
  const n = b.net;
  const witness = { interfaces: n.interfaces, loopbackUp: errnoName(n.loopbackUp), loopbackRoundTrip: errnoName(n.loopbackRoundTrip), externalConnect: errnoName(n.externalConnect), externalTarget: "a documentation-range address (never routed)" };
  const held = n.interfaces.length === 1 && n.interfaces[0] === "lo" && n.loopbackUp === 0 && n.loopbackRoundTrip === 0 && n.externalConnect === ERRNO.ENETUNREACH;
  return held ? entry(id, "positive", witness) : entry(id, "negative", witness);
}

function seccompProblem(id: string, m: Measurements): FacilityEntry | null {
  return childProblem(id, m.seccomp.filter);
}

function deriveSeccompFilter(m: Measurements): FacilityEntry {
  const id = "seccomp.nnp-filter";
  const problem = seccompProblem(id, m);
  if (problem) return problem;
  if (m.seccomp.filter.status !== "ran") throw new Error("unreachable");
  const r = m.seccomp.filter.report;
  const show = (c: Record<string, { ret: number; errno: number }>) =>
    Object.fromEntries(Object.entries(c).map(([k, v]) => [k, v.errno === 0 ? `ret ${v.ret}` : errnoName(v.errno)]));
  const witness = {
    arch: r.arch,
    archToken: r.archToken,
    install: { noNewPrivs: errnoName(r.install.noNewPrivs), filter: errnoName(r.install.filter), instructions: r.install.instructions },
    before: show(r.before),
    after: show(r.after),
    status: { seccomp: r.status.seccomp, filters: r.status.seccompFilters, noNewPrivs: r.status.noNewPrivs },
    actionsAvailable: m.seccomp.kernel.actionsAvail,
  };
  if (r.install.filter !== 0) {
    return entry(id, r.install.filter === ERRNO.EINVAL || r.install.filter === ERRNO.ENOSYS ? "absent" : "negative", witness, "the filter was refused");
  }
  const a = r.after;
  const held =
    r.install.noNewPrivs === 0 &&
    a["unshare"]?.errno === ERRNO.EPERM &&
    a["clone3"]?.errno === (r.variant === "clone3-enosys" ? ERRNO.ENOSYS : ERRNO.EPERM) &&
    a["setns"]?.errno === ERRNO.EPERM &&
    a["cloneNewUser"]?.errno === ERRNO.EPERM &&
    a["getpid"]?.errno === 0 &&
    r.status.seccomp === "2" &&
    r.status.noNewPrivs === "1";
  return held ? entry(id, "positive", witness) : entry(id, "negative", witness);
}

function deriveSeccompExec(m: Measurements): FacilityEntry {
  const id = "seccomp.exec-inheritance";
  const runs = m.seccomp.runtimes.filter((r) => r.variant === "clone3-enosys");
  const witness = {
    runs: runs.map((r) => ({
      runtime: r.runtime,
      wrapper: r.wrapperStatus,
      runtimeSelfReport: r.report ? { seccomp: r.report.seccomp, noNewPrivs: r.report.noNewPrivs } : null,
    })),
  };
  if (m.seccomp.runtimes.length === 0) return notRun(id, "linux.seccomp");
  if (runs.length === 0 || runs.every((r) => r.wrapperStatus === null)) return entry(id, "probe-error", witness, "no process reported its status under the filter");
  const held = runs.every(
    (r) => r.filterInstalled && (r.report === null || (r.report.seccomp === "2" && r.report.noNewPrivs === "1")),
  );
  return held
    ? entry(id, "positive", witness, "the filter and no-new-privileges reached the wrapper and, where it reports itself, the runtime after a second exec")
    : entry(id, "negative", witness);
}

function deriveSeccompArch(m: Measurements): FacilityEntry {
  const id = "seccomp.architectures";
  const problem = seccompProblem(id, m);
  if (problem) return problem;
  if (m.seccomp.filter.status !== "ran") throw new Error("unreachable");
  const r = m.seccomp.filter.report;
  const before = r.before["x32Getpid"];
  const after = r.after["x32Getpid"];
  const witness = {
    native: { arch: r.arch, token: r.archToken },
    i386: { kernelConfig: m.seccomp.kernel.ia32Config, token: "0x40000003", note: "rejected by the filter's architecture check; the compat entry is not exercisable from this runtime" },
    x32: {
      kernelConfig: m.seccomp.kernel.x32Config,
      entryBeforeFilter: before ? (before.errno === 0 ? "accepted" : errnoName(before.errno)) : null,
      entryAfterFilter: after ? (after.errno === 0 ? "accepted" : errnoName(after.errno)) : null,
    },
  };
  if (!before || !after) return entry(id, "probe-error", witness);
  return after.errno === ERRNO.ENOSYS ? entry(id, "positive", witness) : entry(id, "negative", witness, "the alternate x32 entry was not rejected");
}

function deriveFallback(m: Measurements): FacilityEntry {
  const id = "seccomp.clone3-unavailable-fallback";
  const runs = m.seccomp.runtimes;
  if (runs.length === 0) return notRun(id, "linux.seccomp");
  const ok = (r: (typeof runs)[number]) =>
    r.filterInstalled && r.exitCode === 0 && (r.report === null ? r.versionLine !== null : (r.report.threads ?? 0) > 1 && r.report.spawnStatus === 0);
  const witness = {
    runs: runs.map((r) => ({
      runtime: r.runtime,
      variant: r.variant,
      filterInstalled: r.filterInstalled,
      wrapper: r.wrapperStatus,
      exitCode: r.exitCode,
      signal: r.signal,
      threads: r.report?.threads ?? null,
      spawnStatus: r.report?.spawnStatus ?? null,
      versionLine: r.versionLine,
      error: r.error,
      succeeded: ok(r),
    })),
  };
  const enosys = runs.filter((r) => r.variant === "clone3-enosys");
  if (enosys.length === 0 || enosys.some((r) => !r.filterInstalled)) return entry(id, "probe-error", witness, "the filter was not installed for every runtime");
  return enosys.every(ok)
    ? entry(id, "positive", witness, "every runtime treats ENOSYS from clone3 as unavailable and falls back")
    : entry(id, "negative", witness, "a runtime failed while clone3 returned ENOSYS");
}

function deriveObserver(m: Measurements): FacilityEntry {
  const worker = launchReport(m)?.worker ?? null;
  return entry("observer.cross-identity-inspection", "not-measurable", {
    sameIdentityStatusRead: worker?.outside.status !== null && worker !== null,
    sameIdentityMountInfoRead: worker?.outside.mountInfoReadable ?? false,
  }, "only the launcher's own id is mappable here; inspection across distinct mapped identities needs a provisioned runner");
}

function operatorItem(id: string, note: string, witness: Record<string, unknown> = {}): FacilityEntry {
  return entry(id, "not-measurable", witness, note);
}

function deriveWsl(m: Measurements): FacilityEntry[] {
  const w = m.wsl;
  if (!w) {
    return ["wsl.interop-enabled", "wsl.drive-automount", "wsl.windows-shares"].map((id) =>
      entry(id, "probe-error", {}, "WSL facts were not collected"),
    );
  }
  const interop = entry("wsl.interop-enabled", w.interop.binfmtRegistered && w.interop.binfmtState !== "disabled" ? "positive" : "negative", {
    binfmtRegistered: w.interop.binfmtRegistered,
    binfmtState: w.interop.binfmtState,
    configuredInterop: w.interop.wslConfInterop,
    interopEnvironment: w.interop.interopEnv,
    pathEntriesOnWindowsMounts: w.pathEntriesOnWindowsMounts,
  }, "this existing distribution; the eval distribution's state is an operator item");
  const auto = entry("wsl.drive-automount", w.automount.driveMounts.length > 0 ? "positive" : "negative", {
    configuredAutomount: w.automount.wslConfAutomount,
    root: w.automount.root,
    driveMounts: w.automount.driveMounts,
  }, "this existing distribution; the eval distribution's state is an operator item");
  const shares = entry("wsl.windows-shares", w.windowsShares.length > 0 ? "positive" : "negative", {
    windowsShares: w.windowsShares,
  }, "Windows-backed mounts other than the drive automounts");
  return [interop, auto, shares];
}

/** Derive every facility entry for the mode, in table order. */
export function deriveFacilities(m: Measurements): FacilityEntry[] {
  const out: FacilityEntry[] = [
    deriveKernel(m),
    deriveLsm(m),
    deriveLandlockAbi(m),
    deriveLandlockFs(m),
    deriveLandlockExec(m),
    deriveLandlockFlags(m),
    deriveLandlockNet(m),
    deriveLandlockScopes(m),
    deriveAuditUnprivileged(m),
    deriveAuditDelivery(m),
    deriveUserns(m),
    deriveHelpers(m),
    deriveAuthority(m),
    deriveSubids(m),
    deriveCgroupMount(m),
    deriveOwnCgroup(m),
    deriveDelegated(m),
    deriveClone3(m),
    derivePlacement(m),
    deriveHandoff(m),
    deriveCgroupnsAfter(m),
    deriveCgroupnsAtClone(m),
    deriveCaps(m),
    deriveDistinctIdentity(m),
    deriveHygiene(m),
    deriveKill(m),
    derivePids(m),
    deriveMemory(m),
    deriveMount(m),
    deriveNet(m),
    deriveSeccompFilter(m),
    deriveSeccompExec(m),
    deriveSeccompArch(m),
    deriveFallback(m),
    deriveObserver(m),
    operatorItem("linux.eval-vault", "the supervisor-owned vault exists only on a provisioned runner"),
    operatorItem("runner.linux-host", m.host.mode === "wsl2"
      ? "this host is a WSL2 distribution, not a declared Linux host"
      : "a Linux host is declared by the operator; a probe cannot detect a declaration"),
  ];
  if (m.host.mode === "wsl2") {
    out.push(
      operatorItem("wsl.eval-distribution", "this is an existing distribution, not the pinned eval distribution; nothing about the eval distribution is inferred from it", { distribution: m.host.wslDistroName }),
      operatorItem("wsl.eval-interop-disabled", "a required state of the eval distribution's configuration; this probe may not change any distribution's settings, and this distribution's own state (wsl.interop-enabled) is not inferred onto it"),
      operatorItem("wsl.eval-automount-disabled", "a required state of the eval distribution; this probe may not change any distribution's settings, and this distribution's own mounts (wsl.drive-automount, wsl.windows-shares) are not inferred onto it"),
      ...deriveWsl(m),
      operatorItem("wsl.disk-location", "the virtual disk location is a Windows-side fact; the eval distribution's location is an operator item"),
    );
  }
  const order = facilitySpecs(m.host.mode).map((f) => f.id);
  return out.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
}

// ---- profiles and harness feasibility ---------------------------------------

export interface Profiles {
  landlock: {
    pinnedMinimumAbi: number;
    observedAbi: number | null;
    meetsMinimum: boolean;
    handled: { fs: string; net: string; scoped: string } | null;
    restrictSelfFlagsAccepted: string[];
    restrictSelfFlagsRefused: string[];
  };
  seccomp: {
    nativeArch: string | null;
    nativeToken: string | null;
    alternateEntries: { abi: string; token: string; kernelConfig: string | null }[];
    clone3Denial: "ENOSYS" | "undetermined";
  };
}

export function deriveProfiles(m: Measurements, facilities: FacilityEntry[]): Profiles {
  const ll = m.landlock.status === "ran" ? m.landlock.report : null;
  const sc = m.seccomp.filter.status === "ran" ? m.seccomp.filter.report : null;
  const fallback = facilities.find((f) => f.id === "seccomp.clone3-unavailable-fallback");
  return {
    landlock: {
      pinnedMinimumAbi: PINNED_LANDLOCK_MINIMUM_ABI,
      observedAbi: m.landlockAbi.abi,
      meetsMinimum: m.landlockAbi.abi !== null && m.landlockAbi.abi >= PINNED_LANDLOCK_MINIMUM_ABI,
      handled: ll ? ll.handled : null,
      restrictSelfFlagsAccepted: ll ? ll.flagMatrix.filter((f) => f.errno === 0).map((f) => f.name) : [],
      restrictSelfFlagsRefused: ll ? ll.flagMatrix.filter((f) => f.errno !== 0).map((f) => f.name) : [],
    },
    seccomp: {
      nativeArch: sc ? sc.arch : null,
      nativeToken: sc ? sc.archToken : null,
      alternateEntries: [
        { abi: "i386", token: "0x40000003", kernelConfig: m.seccomp.kernel.ia32Config },
        { abi: "x32", token: "syscall-number bit 0x40000000", kernelConfig: m.seccomp.kernel.x32Config },
      ],
      clone3Denial: fallback?.outcome === "positive" ? "ENOSYS" : "undetermined",
    },
  };
}

export type HarnessFeasibility =
  | "started-before-authentication"
  | "version-only"
  | "not-installed"
  | "not-pinned"
  | "pin-mismatch"
  | "failed";

export function deriveHarnessFeasibility(h: HarnessRun): HarnessFeasibility {
  if (h.pin === null) return "not-pinned";
  if (h.binary === null) return "not-installed";
  if (!h.version || h.version.exitCode !== 0) return "failed";
  if (!h.version.matchesPin) return "pin-mismatch";
  if (h.preAuthStart && h.preAuthStart.stoppedBeforeAuth && h.preAuthStart.containment.loopbackOnly) {
    return "started-before-authentication";
  }
  return "version-only";
}

// ---- the record -------------------------------------------------------------

export interface ScratchInventory {
  root: string;
  created: string[];
  removed: string[];
  leftover: string[];
}

export interface CreatedObject {
  kind: string;
  name: string;
  removed: boolean;
  note: string;
}

export interface RecordContext {
  revision: string;
  dirty: boolean;
  challenge: string | null;
  producedAt: string;
  scratch: ScratchInventory;
  objects: CreatedObject[];
  testPrerequisites: { name: string; present: boolean }[];
}

export interface CharLinuxRecord {
  schema: typeof RECORD_SCHEMA_ID;
  unit: "P2-CHAR-LNX";
  revision: string;
  dirty: boolean;
  challenge: string | null;
  producedAt: string;
  mode: "wsl2" | "linux";
  host: Omit<Measurements["host"], "mode">;
  runtimeVersions: Measurements["runtimeVersions"];
  helpers: HelperFact[];
  facilities: FacilityEntry[];
  absentItems: ItemId[];
  unmeasurable: { item: ItemId; facility: string; reason: string }[];
  profiles: Profiles;
  harnesses: (HarnessRun & { feasibility: HarnessFeasibility })[];
  testPrerequisites: { name: string; present: boolean }[];
  scratch: ScratchInventory;
  objects: CreatedObject[];
  summary: Record<Outcome, number>;
  channel?: Record<string, unknown>;
}

export function summarize(facilities: FacilityEntry[]): Record<Outcome, number> {
  const s = Object.fromEntries(OUTCOMES.map((o) => [o, 0])) as Record<Outcome, number>;
  for (const f of facilities) s[f.outcome] += 1;
  return s;
}

export function buildRecord(m: Measurements, ctx: RecordContext): CharLinuxRecord {
  const facilities = deriveFacilities(m);
  const absentItems = [...new Set(facilities.filter((f) => f.outcome === "absent" && f.item).map((f) => f.item as ItemId))].sort();
  const unmeasurable = facilities
    .filter((f) => f.outcome === "not-measurable" && f.item)
    .map((f) => ({ item: f.item as ItemId, facility: f.id, reason: f.note }));
  const { mode, ...host } = m.host;
  return {
    schema: RECORD_SCHEMA_ID,
    unit: "P2-CHAR-LNX",
    revision: ctx.revision,
    dirty: ctx.dirty,
    challenge: ctx.challenge,
    producedAt: ctx.producedAt,
    mode,
    host,
    runtimeVersions: m.runtimeVersions,
    helpers: [m.helpers.newuidmap, m.helpers.newgidmap, ...m.helpers.others],
    facilities,
    absentItems,
    unmeasurable,
    profiles: deriveProfiles(m, facilities),
    harnesses: m.harnesses.map((h) => ({ ...h, feasibility: deriveHarnessFeasibility(h) })),
    testPrerequisites: ctx.testPrerequisites,
    scratch: ctx.scratch,
    objects: ctx.objects,
    summary: summarize(facilities),
  };
}

// ---- redaction at the sink ----------------------------------------------------

export interface RedactionRoots {
  workRoot: string;
  repo: string;
  home: string | null;
}

/** Replace machine paths by placeholders in every string of a value (spec rule: reports print placeholders). */
export function redactDeep<T>(value: T, roots: RedactionRoots): T {
  const all: [string, string][] = [
    [roots.workRoot, "<AFW_WORK_ROOT>"],
    [roots.repo, "<repo>"],
  ];
  if (roots.home) all.push([roots.home, "<home>"]);
  const pairs = all.filter(([raw]) => raw.length > 1).sort((a, b) => b[0].length - a[0].length);
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      let s = v;
      for (const [raw, placeholder] of pairs) s = s.split(raw).join(placeholder);
      return s;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value) as T;
}

// ---- schema and validation ----------------------------------------------------

type Schema = Record<string, unknown>;

const str = { type: "string" };
const nullableStr = { type: ["string", "null"] };
const int = { type: "integer" };
const nullableInt = { type: ["integer", "null"] };
const bool = { type: "boolean" };
const strArray = { type: "array", items: str };
const freeObject = { type: "object" };

/** The JSON Schema (2020-12 subset) of the record. */
export const CHAR_LINUX_RECORD_SCHEMA: Schema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: RECORD_SCHEMA_ID,
  type: "object",
  additionalProperties: false,
  required: [
    "schema", "unit", "revision", "dirty", "challenge", "producedAt", "mode", "host", "runtimeVersions", "helpers",
    "facilities", "absentItems", "unmeasurable", "profiles", "harnesses", "testPrerequisites", "scratch", "objects", "summary",
  ],
  properties: {
    schema: { const: RECORD_SCHEMA_ID },
    unit: { const: "P2-CHAR-LNX" },
    revision: { type: "string", pattern: "^[0-9a-f]{40}$" },
    dirty: bool,
    challenge: nullableStr,
    producedAt: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?Z$" },
    mode: { enum: ["wsl2", "linux"] },
    host: {
      type: "object",
      additionalProperties: false,
      required: ["kernelRelease", "kernelVersion", "machine", "osRelease", "wslDistroName", "uid", "gid", "cmdline", "kernelConfig"],
      properties: {
        kernelRelease: { type: "string", minLength: 1 },
        kernelVersion: str,
        machine: { type: "string", minLength: 1 },
        osRelease: {
          type: "object",
          additionalProperties: false,
          required: ["id", "versionId", "prettyName"],
          properties: { id: nullableStr, versionId: nullableStr, prettyName: nullableStr },
        },
        wslDistroName: nullableStr,
        uid: { type: "integer", minimum: 0 },
        gid: { type: "integer", minimum: 0 },
        cmdline: str,
        kernelConfig: { type: ["object", "null"], additionalProperties: { type: ["string", "null"] } },
      },
    },
    runtimeVersions: {
      type: "object",
      additionalProperties: false,
      required: ["bun", "node", "glibc", "pidfdSpawn"],
      properties: { bun: str, node: nullableStr, glibc: nullableStr, pidfdSpawn: { type: ["boolean", "null"] } },
    },
    helpers: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "path", "version", "setuid", "fileCapabilities"],
        properties: { name: str, path: nullableStr, version: nullableStr, setuid: { type: ["boolean", "null"] }, fileCapabilities: nullableStr },
      },
    },
    facilities: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "item", "desired", "outcome", "scope", "witness", "note"],
        properties: {
          id: { type: "string", pattern: "^[a-z0-9]+(\\.[a-z0-9-]+)+$" },
          item: { enum: [...ITEM_IDS, null] },
          desired: { enum: ["positive", "negative", "informational"] },
          outcome: { enum: [...OUTCOMES] },
          scope: { type: "string", minLength: 1 },
          witness: freeObject,
          note: str,
        },
      },
    },
    absentItems: { type: "array", items: { enum: [...ITEM_IDS] } },
    unmeasurable: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["item", "facility", "reason"],
        properties: { item: { enum: [...ITEM_IDS] }, facility: str, reason: { type: "string", minLength: 1 } },
      },
    },
    profiles: {
      type: "object",
      additionalProperties: false,
      required: ["landlock", "seccomp"],
      properties: {
        landlock: {
          type: "object",
          additionalProperties: false,
          required: ["pinnedMinimumAbi", "observedAbi", "meetsMinimum", "handled", "restrictSelfFlagsAccepted", "restrictSelfFlagsRefused"],
          properties: {
            pinnedMinimumAbi: { const: PINNED_LANDLOCK_MINIMUM_ABI },
            observedAbi: nullableInt,
            meetsMinimum: bool,
            handled: { type: ["object", "null"] },
            restrictSelfFlagsAccepted: strArray,
            restrictSelfFlagsRefused: strArray,
          },
        },
        seccomp: {
          type: "object",
          additionalProperties: false,
          required: ["nativeArch", "nativeToken", "alternateEntries", "clone3Denial"],
          properties: {
            nativeArch: nullableStr,
            nativeToken: nullableStr,
            alternateEntries: { type: "array", items: freeObject },
            clone3Denial: { enum: ["ENOSYS", "undetermined"] },
          },
        },
      },
    },
    harnesses: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "pin", "binary", "elf", "skippedCandidates", "version", "help", "preAuthStart", "freshHomeEntries", "feasibility"],
        properties: {
          id: str,
          pin: nullableStr,
          binary: nullableStr,
          elf: { type: ["boolean", "null"] },
          skippedCandidates: strArray,
          version: { type: ["object", "null"] },
          help: { type: ["object", "null"] },
          preAuthStart: { type: ["object", "null"] },
          freshHomeEntries: strArray,
          feasibility: { enum: ["started-before-authentication", "version-only", "not-installed", "not-pinned", "pin-mismatch", "failed"] },
        },
      },
    },
    testPrerequisites: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "present"],
        properties: { name: str, present: bool },
      },
    },
    scratch: {
      type: "object",
      additionalProperties: false,
      required: ["root", "created", "removed", "leftover"],
      properties: { root: str, created: strArray, removed: strArray, leftover: strArray },
    },
    objects: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "name", "removed", "note"],
        properties: { kind: str, name: str, removed: bool, note: str },
      },
    },
    summary: {
      type: "object",
      additionalProperties: false,
      required: [...OUTCOMES],
      properties: Object.fromEntries(OUTCOMES.map((o) => [o, { type: "integer", minimum: 0 }])),
    },
    channel: freeObject,
  },
};

function typeOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}

function typeMatches(actual: string, expected: string): boolean {
  return actual === expected || (expected === "number" && actual === "integer");
}

/** Validate a value against the schema subset used here; returns problems (empty = valid). */
export function validateSchema(schema: Schema, value: unknown, at = "$"): string[] {
  const problems: string[] = [];
  if ("const" in schema && value !== schema["const"]) problems.push(`${at}: expected constant ${JSON.stringify(schema["const"])}`);
  if (Array.isArray(schema["enum"]) && !(schema["enum"] as unknown[]).includes(value)) {
    problems.push(`${at}: ${JSON.stringify(value)} is not one of ${JSON.stringify(schema["enum"])}`);
  }
  const t = schema["type"];
  if (t !== undefined) {
    const types = Array.isArray(t) ? (t as string[]) : [t as string];
    if (!types.some((x) => typeMatches(typeOf(value), x))) {
      problems.push(`${at}: expected ${types.join(" or ")}, got ${typeOf(value)}`);
      return problems;
    }
  }
  if (typeof value === "string") {
    if (typeof schema["minLength"] === "number" && value.length < (schema["minLength"] as number)) problems.push(`${at}: shorter than ${schema["minLength"]}`);
    if (typeof schema["pattern"] === "string" && !new RegExp(schema["pattern"] as string).test(value)) problems.push(`${at}: does not match ${schema["pattern"]}`);
  }
  if (typeof value === "number" && typeof schema["minimum"] === "number" && value < (schema["minimum"] as number)) {
    problems.push(`${at}: below ${schema["minimum"]}`);
  }
  if (Array.isArray(value)) {
    if (typeof schema["minItems"] === "number" && value.length < (schema["minItems"] as number)) problems.push(`${at}: fewer than ${schema["minItems"]} items`);
    if (schema["items"]) value.forEach((v, i) => problems.push(...validateSchema(schema["items"] as Schema, v, `${at}[${i}]`)));
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const props = (schema["properties"] ?? {}) as Record<string, Schema>;
    for (const key of (schema["required"] ?? []) as string[]) if (!(key in obj)) problems.push(`${at}: missing ${key}`);
    for (const [key, v] of Object.entries(obj)) {
      if (props[key]) problems.push(...validateSchema(props[key]!, v, `${at}.${key}`));
      else if (schema["additionalProperties"] === false) problems.push(`${at}: unexpected property ${key}`);
      else if (schema["additionalProperties"] && typeof schema["additionalProperties"] === "object") {
        problems.push(...validateSchema(schema["additionalProperties"] as Schema, v, `${at}.${key}`));
      }
    }
  }
  return problems;
}

/** Schema validation plus the record's semantic invariants. */
export function validateCharRecord(value: unknown): string[] {
  const problems = validateSchema(CHAR_LINUX_RECORD_SCHEMA, value);
  if (problems.length > 0) return problems;
  const r = value as CharLinuxRecord;
  const table = facilitySpecs(r.mode);
  const seen = new Set<string>();
  for (const f of r.facilities) {
    if (seen.has(f.id)) problems.push(`facility ${f.id} appears twice`);
    seen.add(f.id);
    const s = table.find((x) => x.id === f.id);
    if (!s) {
      problems.push(`facility ${f.id} is not in the closed table for mode ${r.mode}`);
      continue;
    }
    if (f.item !== s.item) problems.push(`facility ${f.id} names item ${String(f.item)}, the table says ${String(s.item)}`);
    if (f.desired !== s.desired) problems.push(`facility ${f.id} desired ${f.desired}, the table says ${s.desired}`);
    if ((f.outcome === "absent" || f.outcome === "not-measurable") && f.item === null) problems.push(`facility ${f.id} is ${f.outcome} without an item`);
    if (f.outcome === "not-run" && typeof f.witness["blockedBy"] !== "string") problems.push(`facility ${f.id} is not-run without blockedBy`);
  }
  for (const s of table) if (!seen.has(s.id)) problems.push(`facility ${s.id} is missing`);
  const recount = summarize(r.facilities);
  for (const o of OUTCOMES) if (recount[o] !== r.summary[o]) problems.push(`summary.${o} is ${r.summary[o]}, recount is ${recount[o]}`);
  const absent = [...new Set(r.facilities.filter((f) => f.outcome === "absent" && f.item).map((f) => f.item as string))].sort();
  if (JSON.stringify(absent) !== JSON.stringify([...r.absentItems].sort())) problems.push("absentItems does not match the absent facilities");
  const unmeasured = new Set(r.unmeasurable.map((u) => u.item));
  for (const item of OPERATOR_ITEMS[r.mode]) if (!unmeasured.has(item)) problems.push(`operator item ${item} is not listed as unmeasurable`);
  for (const u of r.unmeasurable) {
    const f = r.facilities.find((x) => x.id === u.facility);
    if (!f || f.outcome !== "not-measurable" || f.item !== u.item) problems.push(`unmeasurable ${u.item} does not match a not-measurable facility`);
  }
  if (r.mode === "wsl2" && !r.host.wslDistroName) problems.push("a wsl2 record names no distribution");
  return problems;
}

/** What keeps a schema-valid record from meeting the task's acceptance (leftovers, probe errors). */
export function acceptanceProblems(r: CharLinuxRecord): string[] {
  const problems: string[] = [];
  if (r.scratch.leftover.length > 0) problems.push(`scratch paths left: ${r.scratch.leftover.join(", ")}`);
  for (const o of r.objects) if (!o.removed) problems.push(`object left: ${o.kind} ${o.name}`);
  for (const f of r.facilities) if (f.outcome === "probe-error") problems.push(`probe error: ${f.id}`);
  return problems;
}
