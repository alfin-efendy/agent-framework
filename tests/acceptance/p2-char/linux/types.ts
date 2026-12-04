// Raw measurement shapes of the Linux and WSL2 characterization probe (plan task
// P2-CHAR-LNX; spec section 19). A measurement is what a probe saw, never a verdict:
// verdicts (positive, negative, absent, not measurable) are derived from these shapes
// only by the derivation functions in `record.ts`. The live port (`native-port.ts`)
// fills them on a Linux or WSL2 host; the offline self-tests inject doubles.
//
// Convention: a field named after an operation and typed `number` holds the errno the
// operation returned, with 0 meaning it succeeded.

/** The result of one probe child process. */
export type ChildRun<T> =
  | { status: "ran"; report: T; exitCode: number | null; signal: string | null; stderrTail: string }
  | {
      status: "failed";
      error: string;
      exitCode: number | null;
      signal: string | null;
      stderrTail: string;
      stdoutTail: string;
    }
  | { status: "not-run"; blockedBy: string };

export interface HostFacts {
  mode: "wsl2" | "linux";
  kernelRelease: string;
  kernelVersion: string;
  machine: string;
  osRelease: { id: string | null; versionId: string | null; prettyName: string | null };
  wslDistroName: string | null;
  uid: number;
  gid: number;
  cmdline: string;
  /** Selected kernel build options, or null when the build configuration is unreadable. */
  kernelConfig: Record<string, string | null> | null;
}

export interface LsmFacts {
  listModules: { ok: true; ids: number[] } | { ok: false; errno: number };
  securityfsList: string | null;
  configLsm: string | null;
  cmdlineLsm: string | null;
}

export interface LandlockAbiFacts {
  abi: number | null;
  abiErrno: number | null;
  errata: number | null;
}

export interface LandlockChecks {
  allowedRead: number;
  deniedRead: number;
  readOnlyWrite: number;
  tcpAllowedPort: number;
  tcpOtherPort: number;
  signalOutside: number;
  abstractUnixOutside: number;
}

export interface LandlockReport {
  abi: number;
  handled: { fs: string; net: string; scoped: string };
  noNewPrivs: number;
  createRuleset: number;
  addRules: { target: string; errno: number }[];
  restrict: { flags: string; errno: number };
  control: LandlockChecks;
  after: LandlockChecks;
  flagMatrix: { name: string; flags: string; withRuleset: boolean; errno: number }[];
  /** Output of the program executed after the domain was created. */
  exec: { deniedExit: number | null; allowedBytes: number | null; raw: string } | null;
}

export interface AuditFacts {
  netlinkAuditGet: {
    socketErrno: number;
    sendErrno: number;
    replyType: number | null;
    replyErrno: number | null;
  };
  readlogBind: number;
  dmesgRestrict: number | null;
  kernelLogReadable: boolean;
  kernelLogErrno: number | null;
  /** Kernel-log lines carrying a Landlock audit record, counted after the Landlock probe ran. */
  landlockRecordsInKernelLog: number | null;
  cmdlineAudit: string | null;
}

export interface UsernsReport {
  uidMap: string;
  gidMap: string;
  setgroups: string;
  uidInside: number;
  gidInside: number;
}

export interface UsernsFacts {
  maxUserNamespaces: number | null;
  run: ChildRun<UsernsReport>;
}

export interface HelperFact {
  name: string;
  path: string | null;
  version: string | null;
  setuid: boolean | null;
  fileCapabilities: string | null;
}

export interface SubidRange {
  start: number;
  count: number;
}

export interface SubidFacts {
  subuid: { readable: boolean; ranges: SubidRange[] };
  subgid: { readable: boolean; ranges: SubidRange[] };
  nsswitchSubid: string | null;
}

export interface CgroupFacts {
  mount: { present: boolean; mountPoint: string | null; options: string | null; nsdelegate: boolean };
  rootControllers: string[];
  ownCgroup: { path: string; writable: boolean; procsWritable: boolean };
  userManager: {
    reachable: boolean;
    state: string | null;
    delegatedPath: string | null;
    ownedByUser: boolean | null;
    controllers: string[];
  };
}

export interface ProcStatus {
  uid: string | null;
  gid: string | null;
  groups: string | null;
  capInh: string | null;
  capPrm: string | null;
  capEff: string | null;
  capBnd: string | null;
  capAmb: string | null;
  noNewPrivs: string | null;
  seccomp: string | null;
  seccompFilters: string | null;
  threads: string | null;
}

export interface BootstrapReport {
  pid: number;
  ns: Record<string, string>;
  /** `/proc/self/cgroup` as the bootstrap sees it, before any mount change. */
  cgroupView: string | null;
  hostname: { errno: number; value: string | null };
  net: {
    interfaces: string[];
    loopbackUp: number;
    loopbackRoundTrip: number;
    externalConnect: number;
  };
  mount: {
    makePrivate: number;
    sharedAfterPrivate: number;
    newRootTmpfs: number;
    binds: { target: string; errno: number }[];
    readOnlyRemount: number;
    pivotRoot: number;
    detachOldRoot: number;
    procMount: number;
    mountPoints: string[];
    probes: {
      oldRoot: number;
      hostHome: number;
      windowsDriveRoot: number;
      runtimeRead: number;
      readOnlyWrite: number;
      workspaceWrite: number;
    };
    descriptorTargets: string[];
  };
  identity: {
    boundingDrop: number;
    ambientClear: number;
    capset: number;
    setgroupsClear: number;
    setresuidNonZero: number;
    noNewPrivs: number;
    status: ProcStatus;
  };
}

export interface KillResult {
  cgroupKill: number;
  waitid: number;
  siCode: number | null;
  siStatus: number | null;
  populatedAfter: string | null;
}

export interface LaunchReport {
  mode: "delegated-scope" | "no-cgroup";
  scope: null | {
    path: string;
    ownedByUser: boolean;
    controllers: string[];
    supervisorMove: number;
    enableControllers: number;
    enabled: string[];
  };
  worker: null | {
    clone3: { errno: number; flags: string; pid: number | null; pidfdValid: number };
    placementAtCreation: { observed: string | null; expected: string | null };
    nsParent: Record<string, string>;
    nsChildBeforeExec: Record<string, string>;
    /** Descriptor numbers of the child at its barrier, read from outside, comma-joined. */
    descriptorsBeforeExec: string | null;
    idmap: {
      helperMapping: null | { uid: { form: string; exitCode: number | null; stderrTail: string }[]; gid: { form: string; exitCode: number | null; stderrTail: string }[] };
      procDirOpen: number;
      multiRangeWrite: number;
      setgroupsWrite: number;
      uidMapWrite: number;
      gidMapWrite: number;
      uidMapRead: string | null;
      gidMapRead: string | null;
    };
    bootstrap: BootstrapReport | null;
    bootstrapError: string | null;
    outside: {
      cgroup: string | null;
      nsCgroup: string | null;
      status: ProcStatus | null;
      mountInfoReadable: boolean;
    };
    kill: KillResult;
  };
  cgroupnsAtClone: null | { errno: number; insideView: string | null; leaf: string };
  pidsLimit: null | {
    max: number;
    current: number | null;
    eventsMax: number | null;
    forkedLine: boolean;
    kill: KillResult;
  };
  memoryLimit: null | { written: string; readBack: string | null; eventsReadable: boolean };
  cleanup: { leavesRemoved: string[]; leavesLeft: string[]; selfRestored: number; supervisorRemoved: number };
}

export interface SeccompCheck {
  ret: number;
  errno: number;
}

export interface SeccompReport {
  arch: string;
  archToken: string;
  variant: "clone3-enosys" | "clone3-eperm";
  before: Record<string, SeccompCheck>;
  install: { noNewPrivs: number; filter: number; instructions: number };
  after: Record<string, SeccompCheck>;
  status: ProcStatus;
}

export interface RuntimeRun {
  runtime: string;
  variant: "clone3-enosys" | "clone3-eperm";
  ran: boolean;
  exitCode: number | null;
  signal: string | null;
  /** True when the process that executed the runtime reported filter mode 2 and no-new-privileges. */
  filterInstalled: boolean;
  /** Filter state printed by the wrapper shell between the filter and the runtime's exec. */
  wrapperStatus: { seccomp: string | null; noNewPrivs: string | null } | null;
  report: { threads: number | null; seccomp: string | null; noNewPrivs: string | null; spawnStatus: number | null } | null;
  versionLine: string | null;
  /** Why the run produced no filter report, or that it outlived its budget. */
  error: string | null;
  stderrTail: string;
}

export interface SeccompFacts {
  kernel: {
    actionsAvail: string | null;
    filterConfig: string | null;
    ia32Config: string | null;
    x32Config: string | null;
  };
  filter: ChildRun<SeccompReport>;
  runtimes: RuntimeRun[];
}

export interface MountRow {
  mountPoint: string;
  fsType: string;
  source: string;
}

export interface WslFacts {
  interop: {
    binfmtRegistered: boolean;
    binfmtState: string | null;
    wslConfInterop: string | null;
    interopEnv: boolean;
  };
  automount: { wslConfAutomount: string | null; root: string; driveMounts: MountRow[] };
  windowsShares: MountRow[];
  pathEntriesOnWindowsMounts: number;
}

export interface HarnessRun {
  id: string;
  pin: string | null;
  binary: string | null;
  elf: boolean | null;
  skippedCandidates: string[];
  version: { exitCode: number | null; line: string; matchesPin: boolean } | null;
  help: { exitCode: number | null; firstLine: string } | null;
  preAuthStart: null | {
    args: string[];
    exitCode: number | null;
    signal: string | null;
    outputHead: string;
    stoppedBeforeAuth: boolean;
    stopReason: "authentication-required" | "network-contained" | "credentials-listed" | "other";
    containment: { loopbackOnly: boolean; interfaces: string[] };
  };
  freshHomeEntries: string[];
}

export interface Measurements {
  host: HostFacts;
  lsm: LsmFacts;
  landlockAbi: LandlockAbiFacts;
  landlock: ChildRun<LandlockReport>;
  audit: AuditFacts;
  userns: UsernsFacts;
  helpers: { newuidmap: HelperFact; newgidmap: HelperFact; others: HelperFact[] };
  subids: SubidFacts;
  cgroup: CgroupFacts;
  launch: ChildRun<LaunchReport>;
  seccomp: SeccompFacts;
  wsl: WslFacts | null;
  harnesses: HarnessRun[];
  runtimeVersions: { bun: string; node: string | null; glibc: string | null; pidfdSpawn: boolean | null };
}
