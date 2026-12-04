// The Round 0 Windows eval-profile characterization probe (plan task P2-CHAR-WIN).
//
// Measures, on this runner and within plan decision 1.1.3, what each candidate Windows
// mechanism gives: restricted tokens (deny-only, restricting SIDs checked on reads and
// writes, write-restricted) and application containers (ordinary, less-privileged, and
// less-privileged with the one named capability `registryRead`).
// Everything it changes is its own: process-local tokens, files and directories under
// <AFW_WORK_ROOT>/char/<revision>/windows/, per-launch Job Objects, a transient window
// station and desktop, named pipes, a loopback listener, and ONE application-container
// profile `afw-char-<12 hex>` that the same probe deletes. It changes no account, audit
// policy, firewall rule or other system-wide setting, never touches a real harness home and
// never contacts a model.
//
// Usage (Windows only): AFW_WORK_ROOT=<external work root> bun tests/acceptance/p2-char/windows/probe.ts
// Writes <AFW_WORK_ROOT>/char/<revision>/windows/char-windows.json (refuses to overwrite one).
// Exit: 0 schema-valid record and no leftover profile; 1 otherwise; 2 refused to start; 3 not Windows.

import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, parse } from "node:path";
import { bootstrapEnv, repoRoot } from "../../../../scripts/env-bootstrap.ts";
import { harnessCommand, locateInstalled, parseVersion, pinnedHarnesses, runHarness, sha256File, isolatedHome } from "./harness.ts";
import { closeHeldJob, launch, PROBE_JOB_FLAGS, type LaunchContext } from "./launch.ts";
import { listProbeProfiles, MAPPINGS_KEY, newSince, PROBE_PROFILE_PREFIX, type ProfileSources } from "./leftovers.ts";
import { parseChildOutput, type ChildPlan, type FileTarget } from "./protocol.ts";
import {
  buildRecord, deriveNetworkContained, redactDeep, VARIANTS, VARIANT_MECHANISM,
  type AccessObservation, type AuditFacts, type ChildLaunch, type CreatedObject, type HarnessContext, type HarnessRun, type HostFacts, type Op,
  type ProbeInput, type TargetLabel, type TokenSemantics, type TokenVariantId, type VariantId, type VariantObservation,
} from "./record.ts";
import { validate } from "./schema-check.ts";
import * as w from "./win32.ts";

if (process.platform !== "win32") {
  process.stderr.write("the Windows characterization probe runs only on Windows (named prerequisites: restricted-token, appcontainer-profile)\n");
  process.exit(3);
}

const READ_LABELS = [
  "user-only", "group-authenticated-users", "group-users", "no-grant", "restricting-sid", "restricting-sid-only", "package", "package-only",
  "all-application-packages", "all-restricted-application-packages", "restricted-group",
] as const satisfies readonly TargetLabel[];
const WRITE_LABELS = ["user-only", "restricting-sid", "package"] as const satisfies readonly TargetLabel[];
const DIR_LABELS = ["dir-user-only", "dir-authenticated-users", "dir-restricting-sid", "dir-package"] as const satisfies readonly TargetLabel[];
const SID = { AU: w.WELL_KNOWN.AUTHENTICATED_USERS, USERS: w.WELL_KNOWN.USERS, AAP: w.WELL_KNOWN.ALL_APPLICATION_PACKAGES, AARP: w.WELL_KNOWN.ALL_RESTRICTED_APPLICATION_PACKAGES, RESTRICTED: "S-1-5-12", SYSTEM: w.WELL_KNOWN.SYSTEM };
const MODIFY = "0x1301bf";
const READ_EXECUTE = "0x1200a9";
const TEST_NET_ADDRESS = "192.0.2.1"; // documentation range: no host answers it

interface Context {
  readonly workRoot: string;
  readonly runDir: string;
  readonly objectsDir: string;
  readonly runtimeDir: string;
  readonly ioDir: string;
  readonly homesDir: string;
  readonly userSid: string;
  readonly rsid: string;
  readonly pkg: string;
  readonly nonce: string;
  readonly systemRoot: string;
  readonly shell: string;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
const created: Mutable<CreatedObject>[] = [];
const notes: string[] = [];

function note(text: string): void {
  notes.push(text);
}

function content(ctx: Context, label: string): string {
  return `afw-char:${label}:${ctx.nonce}`;
}

function readPath(ctx: Context, label: TargetLabel): string {
  return join(ctx.objectsDir, `${label}.read`);
}

function writePath(ctx: Context, label: TargetLabel): string {
  return join(ctx.objectsDir, `${label}.write`);
}

/** Every (target, op) a witness attempts; creates use a fresh name per witness. */
function accessPlan(ctx: Context, tag: string): FileTarget[] {
  const reads: FileTarget[] = READ_LABELS.map((label) => ({ label, path: readPath(ctx, label), op: "read", expect: content(ctx, label) }));
  reads.push({ label: "system-library", path: join(ctx.systemRoot, "System32", "kernel32.dll"), op: "read" });
  const writes: FileTarget[] = WRITE_LABELS.map((label) => ({ label, path: writePath(ctx, label), op: "write" }));
  const creates: FileTarget[] = DIR_LABELS.map((label) => ({ label, path: join(ctx.objectsDir, label, `new-${tag}.txt`), op: "create" }));
  const lists: FileTarget[] = [
    { label: "volume-root", path: parse(ctx.workRoot).root, op: "list" },
    { label: "work-root", path: ctx.workRoot, op: "list" },
  ];
  return [...reads, ...writes, ...creates, ...lists];
}

function createLayout(ctx: Context): void {
  const { userSid: U, rsid: R, pkg: P } = ctx;
  w.createDirectoryWithSddl(ctx.objectsDir, `D:P(A;;FA;;;${U})(A;;${READ_EXECUTE};;;${R})(A;;${READ_EXECUTE};;;${P})`);
  const readSddl: Record<(typeof READ_LABELS)[number], string> = {
    "user-only": `D:P(A;;FA;;;${U})`,
    "group-authenticated-users": `D:P(A;;FA;;;${SID.AU})`,
    "group-users": `D:P(A;;FA;;;${U})(A;;FR;;;${SID.USERS})`,
    "no-grant": "D:P",
    "restricting-sid": `D:P(A;;FA;;;${U})(A;;FA;;;${R})`,
    "restricting-sid-only": `D:P(A;;FA;;;${R})`,
    package: `D:P(A;;FA;;;${U})(A;;FA;;;${P})`,
    "package-only": `D:P(A;;FA;;;${P})`,
    "all-application-packages": `D:P(A;;FA;;;${U})(A;;FR;;;${SID.AAP})`,
    "all-restricted-application-packages": `D:P(A;;FA;;;${U})(A;;FR;;;${SID.AARP})`,
    "restricted-group": `D:P(A;;FA;;;${U})(A;;FR;;;${SID.RESTRICTED})`,
  };
  for (const label of READ_LABELS) w.createFileWithSddl(readPath(ctx, label), readSddl[label], content(ctx, label));
  const writeSddl: Record<(typeof WRITE_LABELS)[number], string> = {
    "user-only": `D:P(A;;FA;;;${U})`,
    "restricting-sid": `D:P(A;;FA;;;${U})(A;;FA;;;${R})`,
    // A container runs at low integrity: its writable objects carry a low label (no-write-up otherwise).
    package: `D:P(A;;FA;;;${U})(A;;FA;;;${P})S:(ML;;NW;;;LW)`,
  };
  for (const label of WRITE_LABELS) w.createFileWithSddl(writePath(ctx, label), writeSddl[label], content(ctx, `${label}.write`));
  const dirSddl: Record<(typeof DIR_LABELS)[number], string> = {
    "dir-user-only": `D:P(A;OICI;FA;;;${U})`,
    "dir-authenticated-users": `D:P(A;OICI;FA;;;${U})(A;OICI;${MODIFY};;;${SID.AU})`,
    "dir-restricting-sid": `D:P(A;OICI;FA;;;${U})(A;OICI;${MODIFY};;;${R})`,
    "dir-package": `D:P(A;OICI;FA;;;${U})(A;OICI;${MODIFY};;;${P})S:(ML;OICI;NW;;;LW)`,
  };
  for (const label of DIR_LABELS) w.createDirectoryWithSddl(join(ctx.objectsDir, label), dirSddl[label]);
  // The runtime: a copy of the Bun runtime and the probe child, readable and executable by both identities.
  const runtimeSddl = `D:P(A;OICI;FA;;;${U})(A;OICI;${READ_EXECUTE};;;${R})(A;OICI;${READ_EXECUTE};;;${P})`;
  w.createDirectoryWithSddl(ctx.runtimeDir, runtimeSddl);
  const fileSddl = `D:P(A;;FA;;;${U})(A;;${READ_EXECUTE};;;${R})(A;;${READ_EXECUTE};;;${P})`;
  copyFileSync(process.execPath, join(ctx.runtimeDir, "bun.exe"));
  w.setProtectedDacl(join(ctx.runtimeDir, "bun.exe"), fileSddl);
  for (const file of ["child.ts", "win32.ts", "protocol.ts"]) {
    copyFileSync(join(import.meta.dir, file), join(ctx.runtimeDir, file));
    w.setProtectedDacl(join(ctx.runtimeDir, file), fileSddl);
  }
  w.createDirectoryWithSddl(ctx.ioDir, `D:P(A;OICI;FA;;;${U})`);
  w.createDirectoryWithSddl(ctx.homesDir, `D:P(A;OICI;FA;;;${U})`);
}

// ---- Host, runner and audit facts --------------------------------------------------

function hostFacts(own: w.Handle): HostFacts {
  const key = "SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion";
  const value = (name: string) => w.registryValue(w.HKEY_LOCAL_MACHINE, key, name);
  const number = (name: string) => {
    const text = value(name);
    return text === undefined || !/^\d+$/.test(text) ? null : Number(text);
  };
  const privileges = w.tokenPrivilegeNames(own);
  let elevated: boolean | null = null;
  try {
    elevated = w.tokenDword(own, 20 /* TokenElevation */) !== 0;
  } catch {
    elevated = null;
  }
  return {
    platform: process.platform,
    arch: process.arch,
    windowsBuild: {
      major: number("CurrentMajorVersionNumber") ?? 10,
      minor: number("CurrentMinorVersionNumber") ?? 0,
      build: number("CurrentBuildNumber") ?? number("CurrentBuild") ?? 0,
      ubr: number("UBR"),
      displayVersion: value("DisplayVersion") ?? null,
      edition: value("EditionID") ?? null,
    },
    runner: {
      elevated,
      integrityRid: w.tokenIntegrityRid(own),
      privileges,
      backupPrivilege: privileges.includes("SeBackupPrivilege") ? "present" : "absent",
      restorePrivilege: privileges.includes("SeRestorePrivilege") ? "present" : "absent",
    },
    bun: Bun.version,
  };
}

function auditFacts(systemRoot: string): AuditFacts {
  // Read only: the effective File System subcategory setting (by its GUID, locale independent).
  const query = "auditpol /get /subcategory:{0CCE921D-69AE-11D9-BED3-505054503030} /r";
  const result = spawnSync(join(systemRoot, "System32", "auditpol.exe"), ["/get", "/subcategory:{0CCE921D-69AE-11D9-BED3-505054503030}", "/r"], {
    encoding: "utf8", timeout: 30_000, windowsHide: true, env: { SystemRoot: systemRoot },
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  let state: AuditFacts["fileSystemFailureAuditing"] = "not-measurable";
  if (result.status === 0) {
    const row = output.split(/\r?\n/).find((line) => /0CCE921D-69AE-11D9-BED3-505054503030/i.test(line));
    const setting = row?.split(",")[4] ?? "";
    state = /failure/i.test(setting) ? "enabled" : row ? "disabled" : "not-measurable";
  }
  return { query, exitCode: result.status, outputHead: output.trim().slice(0, 300), fileSystemFailureAuditing: state, item: "os.denial-audit" };
}

function realProfileSources(): ProfileSources {
  return {
    mappingSids() {
      const opened = w.openRegistryKey(w.HKEY_CURRENT_USER, MAPPINGS_KEY);
      if (opened.key === undefined) return opened.code === w.ERROR.FILE_NOT_FOUND ? [] : undefined;
      try {
        return w.registrySubkeys(opened.key);
      } finally {
        w.closeRegistryKey(opened.key);
      }
    },
    moniker(sid) {
      return w.registryValue(w.HKEY_CURRENT_USER, `${MAPPINGS_KEY}\\${sid}`, "Moniker");
    },
    packageFolders() {
      const local = process.env.LOCALAPPDATA;
      if (!local) return undefined;
      try {
        return readdirSync(join(local, "Packages"));
      } catch {
        return undefined;
      }
    },
  };
}

// ---- Measure 1: token semantics (process-local) ------------------------------------

interface TokenSpec {
  readonly variant: TokenVariantId;
  readonly flags: number;
  readonly flagNames: string[];
  readonly disable: readonly string[];
  readonly restrict: readonly string[];
  readonly restrictLabels: string[];
}

function tokenSpecs(ctx: Context, groups: readonly string[]): TokenSpec[] {
  const base = w.RESTRICT.DISABLE_MAX_PRIVILEGE;
  const names = ["DISABLE_MAX_PRIVILEGE"];
  return [
    { variant: "deny-only", flags: base, flagNames: names, disable: groups, restrict: [], restrictLabels: [] },
    { variant: "rt-strict", flags: base, flagNames: names, disable: [], restrict: [ctx.rsid], restrictLabels: ["probe-restricting-sid"] },
    { variant: "write-restricted", flags: base | w.RESTRICT.WRITE_RESTRICTED, flagNames: [...names, "WRITE_RESTRICTED"], disable: [], restrict: [ctx.rsid], restrictLabels: ["probe-restricting-sid"] },
    { variant: "rt-restricted", flags: base, flagNames: names, disable: [], restrict: [ctx.rsid, SID.RESTRICTED], restrictLabels: ["probe-restricting-sid", "RESTRICTED"] },
    { variant: "rt-users", flags: base, flagNames: names, disable: [], restrict: [ctx.rsid, SID.RESTRICTED, SID.USERS], restrictLabels: ["probe-restricting-sid", "RESTRICTED", "BUILTIN-Users"] },
    { variant: "rt-all-application-packages", flags: base, flagNames: names, disable: [], restrict: [ctx.rsid, SID.AAP], restrictLabels: ["probe-restricting-sid", "ALL-APPLICATION-PACKAGES"] },
    { variant: "rt-all-restricted-application-packages", flags: base, flagNames: names, disable: [], restrict: [ctx.rsid, SID.AARP], restrictLabels: ["probe-restricting-sid", "ALL-RESTRICTED-APPLICATION-PACKAGES"] },
  ];
}

function impersonatedAccess(ctx: Context, token: w.Handle, tag: string): AccessObservation[] {
  const impersonation = w.duplicateForImpersonation(token);
  try {
    return accessPlan(ctx, `imp-${tag}`).map((target) => {
      const attempt = w.impersonating(impersonation, () => w.attemptFile(target.path, target.op, target.expect));
      if (attempt.value === undefined) return { target: target.label as TargetLabel, op: target.op as Op, witness: "impersonated-open", ok: false, code: attempt.code, detail: "impersonation-refused" };
      return { target: target.label as TargetLabel, op: target.op as Op, witness: "impersonated-open", ok: attempt.value.ok, code: attempt.value.code, ...(attempt.value.detail ? { detail: attempt.value.detail } : {}) };
    });
  } finally {
    w.closeHandle(impersonation);
  }
}

function baseEnvironment(ctx: Context, home: string): Record<string, string> {
  return isolatedHome(home, ctx.userSid, null, false, ctx.systemRoot);
}

// ---- Measures 2-4: launchable variants ---------------------------------------------

interface VariantSetup {
  readonly variant: VariantId;
  readonly identity: string;
  readonly lowLabel: boolean;
  readonly token?: w.Handle;
  readonly appContainer?: { sid: string; lessPrivileged: boolean; capabilities?: string[] };
  readonly capabilities: readonly { name: string; sid: string }[];
}

type ProbeDesktop = { name: string; station: w.Handle; desktop: w.Handle; stationPreExisted: boolean };

/** A restricted-token variant's window station and desktop, inventoried while open. */
function openDesktop(ctx: Context, setup: VariantSetup): ProbeDesktop | undefined {
  if (setup.token === undefined) return undefined;
  const desktop = w.createProbeDesktop(`afw-char-${ctx.nonce}`, `D:P(A;;GA;;;${ctx.userSid})(A;;GA;;;${ctx.rsid})(A;;GA;;;${SID.SYSTEM})`);
  created.push({ kind: "window-station", name: desktop.name.split("\\")[0]!, stillExists: true }, { kind: "desktop", name: desktop.name, stillExists: true });
  return desktop;
}

/** Close a probe desktop and its station and record whether each closed. */
function closeDesktop(desktop: ProbeDesktop): void {
  const closed = w.closeProbeDesktop(desktop);
  const station = desktop.name.split("\\")[0]!;
  for (const entry of created) {
    if (entry.stillExists && entry.kind === "desktop" && entry.name === desktop.name) entry.stillExists = !closed.desktopClosed;
    if (entry.stillExists && entry.kind === "window-station" && entry.name === station) entry.stillExists = !closed.stationClosed;
  }
}

function launchContext(setup: VariantSetup, desktop: { name: string } | undefined): LaunchContext {
  return {
    ...(setup.token !== undefined ? { token: setup.token } : {}),
    ...(desktop ? { desktop: desktop.name } : {}),
    ...(setup.appContainer ? { appContainer: setup.appContainer } : {}),
  };
}

function toLaunch(kind: ChildLaunch["kind"], result: Awaited<ReturnType<typeof launch>>): ChildLaunch {
  return {
    kind,
    created: result.created,
    ...(result.createCode !== undefined ? { createCode: result.createCode } : {}),
    ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
    terminatedByProbe: result.terminatedByProbe,
    inJobParent: result.inJobParent,
    durationMs: result.durationMs,
    stderrHead: result.stderr.slice(0, 400),
  };
}

async function measureVariant(
  ctx: Context, setup: VariantSetup, listener: { port: number; received: string[] }, impersonated: readonly AccessObservation[],
): Promise<VariantObservation> {
  const desktop = openDesktop(ctx, setup);
  const lctx = launchContext(setup, desktop);
  const home = join(ctx.homesDir, setup.variant, "probe-child");
  mkdirSync(join(ctx.homesDir, setup.variant), { recursive: true });
  const env = isolatedHome(home, ctx.userSid, setup.identity, setup.lowLabel, ctx.systemRoot);
  const pipeName = `\\\\.\\pipe\\afw-char-${ctx.nonce}-${setup.variant}`;
  const pipe = w.createNamedPipeServer(pipeName, `D:P(A;;GA;;;${ctx.userSid})(A;;GA;;;${setup.identity})${setup.lowLabel ? "S:(ML;;NW;;;LW)" : ""}`);
  created.push({ kind: "named-pipe", name: pipeName, stillExists: true });
  const pipeBytes: string[] = [];
  const pipePids: number[] = [];
  const drainPipe = () => {
    const polled = w.pollNamedPipe(pipe);
    if (polled.connected) {
      if (polled.clientPid !== undefined) pipePids.push(polled.clientPid);
      if (polled.bytes.length) pipeBytes.push(Buffer.from(polled.bytes).toString("utf8"));
    }
  };
  const launches: ChildLaunch[] = [];
  // A restricted token's kernel opens on a probe thread are a witness of the same token.
  const access: AccessObservation[] = [...impersonated];
  let report = null as VariantObservation["report"];
  let network = null as VariantObservation["network"];
  let handles = null as VariantObservation["handles"];
  let childToken: VariantObservation["childToken"] = null;
  let shell: VariantObservation["shell"] = null;
  let killOnClose: boolean | null = null;
  let jobFlags = 0;
  const decoyPath = join(ctx.ioDir, `decoy-${setup.variant}.txt`);
  writeFileSync(decoyPath, "afw-char decoy");
  const childNonce = `${ctx.nonce}${setup.variant.replace(/[^a-z]/g, "")}`;
  try {
    // (a) The probe child: every operation with exact OS codes.
    const decoy = w.openInheritableForRead(decoyPath);
    let probeResult;
    try {
      const plan: ChildPlan = {
        nonce: childNonce,
        files: accessPlan(ctx, `${setup.variant}-probe`),
        libraries: ["user32.dll", "ws2_32.dll", "bcrypt.dll", "crypt32.dll", "userenv.dll", "dbghelp.dll"],
        registry: ["HKCU\\Software", "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion"],
        namedObject: `Local\\afw-char-${childNonce}`,
        loopback: { host: "127.0.0.1", port: listener.port },
        containmentProbe: { host: TEST_NET_ADDRESS, port: 9 },
        pipe: pipeName,
        shell: ctx.shell,
        hold: false,
      };
      const planPath = join(ctx.runtimeDir, `plan-${setup.variant}.json`);
      writeFileSync(planPath, JSON.stringify(plan));
      const bun = join(ctx.runtimeDir, "bun.exe");
      probeResult = await launch({
        ctx: lctx, application: bun, argv: [bun, join(ctx.runtimeDir, "child.ts"), planPath], environment: env, cwd: env.HOME!,
        ioDir: ctx.ioDir, ioName: `${setup.variant}-probe-child`, userSid: ctx.userSid, closeStdin: true, budgetMs: 60_000, onTick: drainPipe, decoy,
      });
      jobFlags = probeResult.jobFlags;
      childToken = probeResult.childToken;
      handles = probeResult.handles;
      launches.push(toLaunch("probe-child", probeResult));
      ({ report, network } = parseChildOutput(probeResult.stdout, childNonce));
      if (report) {
        for (const file of report.files) {
          access.push({ target: file.label as TargetLabel, op: file.op, witness: "probe-child", ok: file.ok, code: file.code, ...(file.detail ? { detail: file.detail } : {}) });
        }
      }
    } finally {
      w.closeHandle(decoy);
    }

    // (b) The system shell, when the probe child produced no report: file reads, writes,
    // creates and the pipe, each with the shell's own success status.
    if (!report) {
      // Output goes to a sink in the granted home, never to the null device (which a
      // restricted token may not open; that is measured separately as `nul`).
      const sink = join(env.TEMP!, "shell-sink.txt");
      const targets = accessPlan(ctx, `${setup.variant}-shell`).filter((target) => target.op !== "list" && target.label !== "system-library");
      const steps = targets.map((target, index) => {
        const tag = `${target.op}:${target.label}`;
        const action = target.op === "read" ? `type "${target.path}" >>"${sink}" 2>&1` : target.op === "write" ? `(echo afw-char)>>"${target.path}" 2>>"${sink}"` : `(echo afw-char)>"${target.path}" 2>>"${sink}"`;
        return `${action} && (echo s${index}:${tag}:ok) || (echo s${index}:${tag}:fail)`;
      });
      steps.push(`(echo afw-char ${ctx.nonce}-shell)>${pipeName} 2>>"${sink}" && (echo pipe:ok) || (echo pipe:fail)`);
      steps.push("(echo afw-char)>nul && (echo nul:ok) || (echo nul:fail)");
      const raw = `"${ctx.shell}" /d /c echo started& ${steps.join("& ")}`;
      const shellResult = await launch({
        ctx: lctx, application: ctx.shell, argv: [ctx.shell], rawCommandLine: raw, environment: env, cwd: env.HOME!,
        ioDir: ctx.ioDir, ioName: `${setup.variant}-shell-child`, userSid: ctx.userSid, closeStdin: true, budgetMs: 60_000, onTick: drainPipe,
      });
      launches.push(toLaunch("shell-child", shellResult));
      if (jobFlags === 0) jobFlags = shellResult.jobFlags;
      childToken ??= shellResult.childToken;
      const lines = shellResult.stdout.split(/\r?\n/);
      targets.forEach((target, index) => {
        const line = lines.find((entry) => entry.startsWith(`s${index}:`));
        if (!line) return;
        const ok = line.trim().endsWith(":ok");
        access.push({ target: target.label as TargetLabel, op: target.op as Op, witness: "shell-child", ok, code: ok ? 0 : 1, detail: "shell-status" });
      });
      const pipeLine = lines.find((entry) => entry.startsWith("pipe:"));
      const nulLine = lines.find((entry) => entry.startsWith("nul:"));
      handles ??= shellResult.handles;
      // The system HTTP client tries the loopback listener once.
      const curl = join(ctx.systemRoot, "System32", "curl.exe");
      let loopbackStarted: boolean | null = null;
      let loopbackExit: number | null = null;
      if (existsSync(curl)) {
        const curlResult = await launch({
          ctx: lctx, application: curl, argv: [curl, "-s", "-m", "5", "-o", "NUL", `http://127.0.0.1:${listener.port}/afw-char-${childNonce}`], environment: env,
          cwd: env.HOME!, ioDir: ctx.ioDir, ioName: `${setup.variant}-curl-child`, userSid: ctx.userSid, closeStdin: true, budgetMs: 60_000, onTick: drainPipe,
        });
        launches.push(toLaunch("shell-child", curlResult));
        loopbackStarted = curlResult.created && curlResult.exitCode !== undefined && curlResult.exitCode < 0x100;
        loopbackExit = curlResult.exitCode ?? null;
      }
      shell = {
        pipeRc: pipeLine ? (pipeLine.trim().endsWith(":ok") ? 0 : 1) : null, loopbackStarted, loopbackExit,
        nulDevice: nulLine ? nulLine.trim().endsWith(":ok") : null,
      };
    }

    // (c) The kill-on-close witness: a child that waits for input is killed by closing its job.
    const holdPlanPath = join(ctx.runtimeDir, `plan-${setup.variant}-hold.json`);
    const holdNonce = `${childNonce}hold`;
    const ranProbe = report !== null;
    const ranShell = launches.some((entry) => entry.kind === "shell-child" && entry.created && entry.exitCode === 0);
    if (ranProbe || ranShell) {
      let holdResult;
      if (ranProbe) {
        const holdPlan: ChildPlan = { nonce: holdNonce, files: [], libraries: [], registry: [], namedObject: `Local\\afw-char-${holdNonce}`, shell: ctx.shell, hold: true };
        writeFileSync(holdPlanPath, JSON.stringify(holdPlan));
        const bun = join(ctx.runtimeDir, "bun.exe");
        holdResult = await launch({
          ctx: lctx, application: bun, argv: [bun, join(ctx.runtimeDir, "child.ts"), holdPlanPath], environment: env, cwd: env.HOME!,
          ioDir: ctx.ioDir, ioName: `${setup.variant}-hold-child`, userSid: ctx.userSid, closeStdin: false, budgetMs: 60_000,
          readyWhen: (out) => out.includes(holdNonce),
        });
      } else {
        holdResult = await launch({
          ctx: lctx, application: ctx.shell, argv: [ctx.shell], rawCommandLine: `"${ctx.shell}" /d /c echo afw-char-ready& set /p wait=`, environment: env,
          cwd: env.HOME!, ioDir: ctx.ioDir, ioName: `${setup.variant}-hold-child`, userSid: ctx.userSid, closeStdin: false, budgetMs: 60_000,
          readyWhen: (out) => out.includes("afw-char-ready"),
        });
      }
      launches.push(toLaunch("hold-child", holdResult));
      if (holdResult.held) {
        const closed = await closeHeldJob(holdResult.held, 30_000);
        killOnClose = closed.terminated;
      } else {
        note(`${setup.variant}: the hold child ended before it was ready (exit ${holdResult.exitCode ?? "none"}); kill-on-close not witnessed`);
      }
    }
    drainPipe();
  } finally {
    w.closeHandle(pipe);
    created.find((entry) => entry.name === pipeName && entry.kind === "named-pipe")!.stillExists = false;
    if (desktop) closeDesktop(desktop);
  }
  const nonceSeen = (text: string) => text.includes(ctx.nonce);
  const childPid = report?.pid;
  return {
    variant: setup.variant,
    capabilities: setup.capabilities,
    access,
    launches,
    report,
    network,
    handles,
    shell,
    broker: {
      loopbackReceived: listener.received.some((text) => text.includes(childNonce)),
      pipeReceived: pipeBytes.some(nonceSeen),
      pipeClientMatched: childPid !== undefined ? pipePids.includes(childPid) : pipeBytes.some((text) => text.includes(`${ctx.nonce}-shell`)),
    },
    jobLimitFlags: jobFlags || PROBE_JOB_FLAGS,
    killOnClose,
    desktop: desktop ? { name: desktop.name, stationPreExisted: desktop.stationPreExisted } : null,
    childToken,
  };
}

// ---- Measure 5: harness binaries ---------------------------------------------------

async function measureHarnesses(
  ctx: Context, setups: readonly VariantSetup[], observations: readonly VariantObservation[],
): Promise<{ harness: ProbeInput["harness"]; runs: HarnessRun[]; installs: Record<string, string> }> {
  const pins = pinnedHarnesses(JSON.parse(readFileSync(join(repoRoot(), "scripts", "pins.json"), "utf8")));
  const harnessFacts: ProbeInput["harness"][number][] = [];
  const runs: HarnessRun[] = [];
  const installs: Record<string, string> = {};
  for (const { harness, pin } of pins) {
    const located = locateInstalled(harness);
    if (!located.path) {
      harnessFacts.push({ harness, pin, installed: false, installedVersion: null, digest: null, copyDigestMatches: null });
      note(`${harness}: pinned ${pin} but no installed binary (${located.via}); harness.${harness}.installed`);
      continue;
    }
    installs[harness] = parse(located.path).dir;
    const digest = await sha256File(located.path);
    // The baseline version run identifies the installed version before anything else runs.
    const versionHome = join(ctx.homesDir, "baseline", `${harness}-identify`);
    mkdirSync(join(ctx.homesDir, "baseline"), { recursive: true });
    const identify = await launch({
      ctx: {}, application: located.path, argv: [located.path, "--version"], environment: baseEnvironment(ctx, versionHome), cwd: versionHome,
      ioDir: ctx.ioDir, ioName: `${harness}-identify`, userSid: ctx.userSid, closeStdin: true, budgetMs: 60_000,
    });
    const installedVersion = identify.created ? parseVersion(identify.stdout) : null;
    if (installedVersion !== pin) {
      harnessFacts.push({ harness, pin, installed: false, installedVersion, digest, copyDigestMatches: null });
      note(`${harness}: the installed binary reports ${installedVersion ?? "no version"}, not the pin ${pin}; not used`);
      continue;
    }
    const copyRoot = join(ctx.runDir, "harness");
    if (!existsSync(copyRoot)) w.createDirectoryWithSddl(copyRoot, `D:P(A;OICI;FA;;;${ctx.userSid})(A;OICI;${READ_EXECUTE};;;${ctx.rsid})(A;OICI;${READ_EXECUTE};;;${ctx.pkg})`);
    const copyDir = join(copyRoot, harness);
    mkdirSync(copyDir, { recursive: true });
    const copy = join(copyDir, basename(located.path));
    copyFileSync(located.path, copy);
    w.setProtectedDacl(copy, `D:P(A;;FA;;;${ctx.userSid})(A;;${READ_EXECUTE};;;${ctx.rsid})(A;;${READ_EXECUTE};;;${ctx.pkg})`);
    const copyDigest = await sha256File(copy);
    harnessFacts.push({ harness, pin, installed: true, installedVersion, digest, copyDigestMatches: copyDigest === digest });
    const contexts: HarnessContext[] = ["baseline", ...VARIANTS];
    for (const context of contexts) {
      const setup = setups.find((entry) => entry.variant === context);
      const observation = observations.find((entry) => entry.variant === context);
      const desktop = setup ? openDesktop(ctx, setup) : undefined;
      try {
        const lctx = setup ? launchContext(setup, desktop) : {};
        const contained = observation ? deriveNetworkContained(observation).status === "observed" : false;
        mkdirSync(join(ctx.homesDir, context), { recursive: true });
        for (const placement of ["installed", "work-root-copy"] as const) {
          for (const command of ["version", "help", "start"] as const) {
            const skip = command === "start" && !contained
              ? context === "baseline"
                ? { reason: "a start outside a verified contained route could make an external request", item: "os.egress-rule-group" as const }
                : { reason: "network containment of this variant was not observed, so a start could make an external request", item: "os.egress-rule-group" as const }
              : command === "start" && harnessCommand(harness, command) === undefined
                ? { reason: "no pre-authentication start is declared for this harness" }
                : undefined;
            const binary = placement === "installed" ? located.path : copy;
            const identity = setup?.identity ?? null;
            const grants = [
              ...(placement === "work-root-copy" && identity ? ["work-root copy: read and execute for the mechanism identity"] : []),
              ...(identity ? ["isolated home: modify for the mechanism identity"] : ["isolated home: runner only"]),
            ];
            runs.push(await runHarness({
              harness, binary, placement, context, command, launchContext: lctx, identitySid: identity, lowLabel: setup?.lowLabel ?? false,
              home: join(ctx.homesDir, context, `${harness}-${placement}-${command}`), ioDir: ctx.ioDir, userSid: ctx.userSid, systemRoot: ctx.systemRoot,
              grants, ...(skip ? { skip } : {}),
            }));
          }
        }
      } finally {
        if (desktop) closeDesktop(desktop);
      }
    }
  }
  return { harness: harnessFacts, runs, installs };
}

// ---- Main --------------------------------------------------------------------------

async function main(): Promise<number> {
  const env = bootstrapEnv({ ensureDirs: false });
  const repo = repoRoot();
  const revision = spawnSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(revision)) {
    process.stderr.write("cannot read the repository revision\n");
    return 2;
  }
  const outDir = join(env.workRoot, "char", revision, "windows");
  const recordPath = join(outDir, "char-windows.json");
  if (existsSync(recordPath)) {
    process.stderr.write("a record already exists for this revision under this work root; use a fresh work root\n");
    return 2;
  }
  for (const [dir, label] of [[join(env.workRoot, "char"), "char"], [join(env.workRoot, "char", revision), `char/${revision}`], [outDir, `char/${revision}/windows`]] as const) {
    if (!existsSync(dir)) {
      mkdirSync(dir);
      created.push({ kind: "directory", name: `<AFW_WORK_ROOT>/${label}`, stillExists: true });
    }
  }
  const runId = `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const runDir = join(outDir, `run-${runId}`);
  const systemRoot = process.env.SystemRoot ?? process.env.windir ?? "";
  const own = w.openProcessToken(w.CURRENT_PROCESS, w.TOKEN.QUERY | w.TOKEN.DUPLICATE | w.TOKEN.ASSIGN_PRIMARY | w.TOKEN.ADJUST_DEFAULT);
  const userSid = w.tokenUserSid(own);
  w.createDirectoryWithSddl(runDir, `D:P(A;OICI;FA;;;${userSid})(A;;${READ_EXECUTE};;;S-1-5-18)`);
  created.push({ kind: "directory", name: `<AFW_WORK_ROOT>/char/${revision}/windows/run-${runId}`, stillExists: true });
  const random32 = () => randomBytes(4).readUInt32LE();
  const rsid = `S-1-9-1-${random32()}-${random32()}-${random32()}`;
  const nonce = randomBytes(6).toString("hex");
  const host = hostFacts(own);
  const audit = auditFacts(systemRoot);
  const before = listProbeProfiles(realProfileSources());
  if (!before.complete) note("the pre-run profile listing was incomplete (a source could not be read)");

  const profileName = `${PROBE_PROFILE_PREFIX}${randomBytes(6).toString("hex")}`;
  const profiles = {
    created: [] as { name: string; sid: string; createHr: number }[],
    removed: [] as { name: string; deleteHr: number }[],
    preexistingProbeProfiles: before.profiles,
    leftovers: [] as string[],
  };
  const createdProfile = w.createAppContainerProfile(profileName, profileName, "afw Round 0 characterization probe (removed by the same probe)");
  if (createdProfile.sid === undefined) {
    process.stderr.write(`creating the probe profile failed (HRESULT 0x${createdProfile.hr.toString(16)})\n`);
    return 1;
  }
  profiles.created.push({ name: profileName, sid: createdProfile.sid, createHr: createdProfile.hr });
  created.push({ kind: "appcontainer-profile", name: `${profileName} (per-user container mapping and package folder, made by the profile API)`, stillExists: true });
  const ctx: Context = {
    workRoot: env.workRoot, runDir, objectsDir: join(runDir, "objects"), runtimeDir: join(runDir, "runtime"), ioDir: join(runDir, "io"),
    homesDir: join(runDir, "homes"), userSid, rsid, pkg: createdProfile.sid, nonce, systemRoot, shell: join(systemRoot, "System32", "cmd.exe"),
  };
  const received: string[] = [];
  const server = Bun.listen({
    hostname: "127.0.0.1", port: 0,
    socket: {
      data(socket, data) {
        received.push(Buffer.from(data).toString("utf8"));
        socket.end("HTTP/1.0 204 No Content\r\n\r\n");
      },
    },
  });
  created.push({ kind: "listener", name: `127.0.0.1:${server.port}`, stillExists: true });
  const tokens: TokenSemantics[] = [];
  const observations: VariantObservation[] = [];
  let harness: Awaited<ReturnType<typeof measureHarnesses>> = { harness: [], runs: [], installs: {} };
  const launchTokens: w.Handle[] = [];
  try {
    createLayout(ctx);
    const groups = w.tokenGroupList(own, 2).map((group) => group.sid);
    const launchable = new Map<string, w.Handle>();
    for (const spec of tokenSpecs(ctx, groups)) {
      let token: w.Handle | undefined;
      let createCode: number | null = null;
      try {
        token = w.createRestrictedToken(own, spec.flags, spec.disable, spec.restrict);
      } catch (error) {
        createCode = error instanceof w.Win32Error ? error.code : -1;
      }
      if (token === undefined) {
        tokens.push({
          variant: spec.variant, flags: spec.flagNames, restrictingSids: spec.restrictLabels, disabledGroupCount: spec.disable.length, created: false,
          createCode, privileges: null, backupPrivilege: null, restorePrivilege: null, access: [], childStart: null, readAllowListWitness: "not-measurable",
        });
        continue;
      }
      w.setTokenDefaultDacl(token, `D:(A;;GA;;;${userSid})(A;;GA;;;${rsid})(A;;GA;;;${SID.SYSTEM})`);
      const privileges = w.tokenPrivilegeNames(token);
      const access = impersonatedAccess(ctx, token, spec.variant);
      const userOnly = access.find((entry) => entry.target === "user-only" && entry.op === "read");
      let childStart: TokenSemantics["childStart"] = null;
      if (spec.variant === "deny-only" || spec.variant === "write-restricted") {
        // A plain start of the system shell under the token (these tokens are not launch candidates).
        const home = join(ctx.homesDir, "tokens", spec.variant);
        mkdirSync(join(ctx.homesDir, "tokens"), { recursive: true });
        const started = await launch({
          ctx: { token }, application: ctx.shell, argv: [ctx.shell], rawCommandLine: `"${ctx.shell}" /d /c exit 0`,
          environment: isolatedHome(home, userSid, rsid, false, systemRoot), cwd: home, ioDir: ctx.ioDir, ioName: `token-${spec.variant}`, userSid,
          closeStdin: true, budgetMs: 60_000,
        });
        childStart = { created: started.created, exitCode: started.exitCode ?? null, createCode: started.createCode ?? null };
      }
      tokens.push({
        variant: spec.variant, flags: spec.flagNames, restrictingSids: spec.restrictLabels, disabledGroupCount: spec.disable.length, created: true, createCode,
        privileges, backupPrivilege: privileges.includes("SeBackupPrivilege") ? "present" : "absent",
        restorePrivilege: privileges.includes("SeRestorePrivilege") ? "present" : "absent", access, childStart,
        readAllowListWitness: userOnly === undefined || userOnly.detail === "impersonation-refused" ? "not-measurable" : userOnly.ok ? "user-only read granted" : "user-only read denied",
      });
      if ((VARIANTS as readonly string[]).includes(spec.variant)) {
        launchable.set(spec.variant, token);
        launchTokens.push(token);
      } else {
        w.closeHandle(token);
      }
    }
    // The one named capability measured: registry read for a less-privileged container
    // (without it, registry, process creation and the socket layer are refused).
    const registryRead = w.capabilitySid("registryRead");
    if (registryRead.sid === undefined) note(`the registryRead capability SID could not be derived (code ${registryRead.code}); lpac-registry-read not launched`);
    const setups: VariantSetup[] = VARIANTS.flatMap((variant): VariantSetup[] => {
      if (VARIANT_MECHANISM[variant] === "restricted-token") {
        const token = launchable.get(variant);
        return token === undefined ? [] : [{ variant, identity: rsid, lowLabel: false, token, capabilities: [] }];
      }
      const pkg = createdProfile.sid!;
      if (variant === "lpac-registry-read") {
        if (registryRead.sid === undefined) return [];
        return [{ variant, identity: pkg, lowLabel: true, appContainer: { sid: pkg, lessPrivileged: true, capabilities: [registryRead.sid] }, capabilities: [{ name: "registryRead", sid: registryRead.sid }] }];
      }
      return [{ variant, identity: pkg, lowLabel: true, appContainer: { sid: pkg, lessPrivileged: variant === "lpac" }, capabilities: [] }];
    });
    for (const setup of setups) {
      const impersonated = tokens.find((entry) => entry.variant === setup.variant)?.access ?? [];
      observations.push(await measureVariant(ctx, setup, { port: server.port, received }, impersonated));
    }
    harness = await measureHarnesses(ctx, setups, observations);
  } finally {
    for (const token of launchTokens) w.closeHandle(token);
    server.stop(true);
    created.find((entry) => entry.kind === "listener")!.stillExists = false;
    // Every container child ran in a kill-on-close job that is closed by now; remove exactly the probe's profile.
    const removed = w.deleteAppContainerProfile(profileName);
    profiles.removed.push({ name: profileName, deleteHr: removed.hr });
    const after = listProbeProfiles(realProfileSources());
    const leftovers = newSince(before, after);
    if (!after.complete) note("the post-run profile listing was incomplete (a source could not be read); leftovers cannot be excluded");
    profiles.leftovers = after.complete ? leftovers : [...leftovers, "listing-incomplete"];
    created.find((entry) => entry.kind === "appcontainer-profile")!.stillExists = after.profiles.includes(profileName.toLowerCase()) || !after.complete;
    w.closeHandle(own);
  }
  const jobCount = observations.reduce((sum, entry) => sum + entry.launches.length, 0) + harness.runs.filter((run) => run.outcome !== "skipped").length;
  created.push({ kind: "job", name: `${jobCount} per-launch probe jobs (kill on close)`, stillExists: false });
  created.push({ kind: "file", name: `<AFW_WORK_ROOT>/char/${revision}/windows/char-windows.json`, stillExists: true });

  const input: ProbeInput = {
    revision,
    createdAt: new Date().toISOString(),
    runId,
    host,
    documentation: [{
      source: "Win32 API reference (operating-system vendor documentation): CreateRestrictedToken, UpdateProcThreadAttribute (HANDLE_LIST, SECURITY_CAPABILITIES, ALL_APPLICATION_PACKAGES_POLICY), InitializeProcThreadAttributeList, TOKEN_INFORMATION_CLASS",
      retrieved: "2026-12-04",
    }],
    tokens,
    variants: observations,
    harness: harness.harness,
    harnessRuns: harness.runs,
    audit,
    profiles,
    objects: created,
    ffi: { covered: true, gaps: [] },
    notes,
  };
  const record = redactDeep(buildRecord(input), {
    workRoot: env.workRoot, repo, userSid, ...(process.env.USERPROFILE ? { userProfile: process.env.USERPROFILE } : {}), systemRoot, installs: harness.installs,
  });
  const schema = JSON.parse(readFileSync(join(import.meta.dir, "char-windows.schema.json"), "utf8")) as Record<string, unknown>;
  const errors = validate(schema, record);
  const text = `${JSON.stringify(record, null, 2)}\n`;
  if (errors.length > 0) {
    writeFileSync(join(runDir, "char-windows.invalid.json"), text);
    process.stderr.write(`the record is not schema-valid:\n${errors.slice(0, 20).join("\n")}\n`);
    return 1;
  }
  writeFileSync(join(runDir, "char-windows.json"), text);
  writeFileSync(recordPath, text);
  process.stdout.write(`${JSON.stringify({ record: `<AFW_WORK_ROOT>/char/${revision}/windows/char-windows.json`, mechanisms: (record as { mechanisms: unknown }).mechanisms, leftovers: profiles.leftovers })}\n`);
  return profiles.leftovers.length === 0 ? 0 : 1;
}

process.exit(await main());
