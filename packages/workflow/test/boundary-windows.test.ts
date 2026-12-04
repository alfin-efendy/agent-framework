// The Windows confinement backends (plan phase-1-wave-6-7 section 4, W6-OSB; spec 1.3,
// 7.2, 7.7, 12.2, 14, Decision 5).
//
// Offline, on both platforms, the real backend logic runs over a RECORDING WindowsApi
// shim (test-only, `_boundary-doubles.ts`): call order, handle cleanup, failure mapping
// (`failed`, never `unsupported`), credential hygiene, the trusted observation and the
// launcher-hashed control observation, the fence observer, the broker principal
// resolver and the cross-run receivers. On Windows, the SAME-PRINCIPAL mechanism
// self-test drives the real Job Object through `bun:ffi` (labelled `deliverable`, never
// `os-enforced`). On Linux the production construction refuses with the non-Windows
// prerequisite.

import { afterAll, describe, expect, test } from "bun:test";
import { closeSync, constants as fsConstants, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync,
  symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { dlopen, ptr } from "bun:ffi";
import { createHash, randomUUID } from "node:crypto";
import {
  controlObservationDigestOf, controlObservationOf, crossRunReceiptBodiesDigestOf, crossRunReceiptBodiesOf, evidenceDigest, GIT_ADMIN_SUPPLEMENTAL_TRIALS,
  gitAdminPositiveName, gitAdminPositiveValue, HARNESS_TURN_PREREQUISITE, isProvisioningItemId, ownerRunStoreGrantDigest, PROBE_PROGRAM_BOUNDARY_LIMITATION,
  isWindowsCreationTokenFacts, serializeRegistryEntry, validate, windowsWorkerTokenPolicyError,
  type ControlObservation, type RunStoreAccessMeasurement, type RunStoreRights, verifiesRunStoreAccess,
} from "@afw/schemas";
import capabilityFixture from "../../schemas/test-fixtures/capability-record/good.json";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";
import {
  bindLauncherCrossRunObservations, bindLauncherGitAdminObservations, controlDirectoryIdentity, controlObservationOfHarnessTurn, inspectControlFile,
  installConfinedChildCreator, launcherIssuanceOf,
  NON_WINDOWS_BACKEND_PREREQUISITE, OsBoundaryLauncher, probeRunController,
  type ConfinedChildCreator, type GitAdminTrialObservation, type GitAdminTrustedObservation, type OsBoundaryLauncherBackends, type VerifiedHarnessTurnBootstrap,
  type EffectiveLaunchDescriptor, type EstablishedConfinement, type WorkerJobProcess,
} from "../src/boundary/os-launcher.ts";
import {
  controlObservationOfTrusted, controlsFromTrusted, crossRunControlDigest, crossRunEntriesError, expectedLoadedComponents, runStoreEntryDigest, crossRunOwnReadDigest, crossRunOwnWriteDigest,
  probeCrossRunControlDenial, trustedObservationError,
  verifyBootstrapObservation, verifyTrustedBootstrapObservation,
  type CrossRunTrustedObservation, type HarnessTurnOutcomeFields,
} from "../src/boundary/bootstrap-probe.ts";
import { BOOTSTRAP_COMPONENTS, createWorkerProfile, FRAMEWORK_COMPONENT_OVERLAP } from "../src/boundary/worker-profile.ts";
import { gitCommonDirOf, localGitReference, WindowsConfinementApplier } from "../src/boundary/windows/applier.ts";
import { distinctCrossRunWorkers, SUPERVISOR_OBSERVER_AUTHORITY, WindowsBootstrapRunner, type WindowsHarnessTurnOptions, type GitAdminMeasurement,
  type WindowsCrossRunWorker } from "../src/boundary/windows/bootstrap-runner.ts";
import { harnessTurnArgvDigest, harnessTurnOf, routeExercises } from "../src/boundary/route-exercise.ts";
import { SUPERVISOR_GRANT as WORKFLOW_SUPERVISOR_GRANT } from "../src/index.ts";
import { measureOpenControlFile } from "../src/boundary/windows/handle-identity.ts";
import { windowsApi } from "../src/boundary/windows/ffi.ts";
import { registryRoot, runDir, runRegistryEntryPath } from "../src/contracts/run-registry.ts";
import { WindowsBrokerPrincipalResolver } from "../src/boundary/windows/broker-principal.ts";
import { PerWorkerBrokerEndpoint } from "../src/boundary/broker-endpoint.ts";
import type { BrokeredMount, BrokeredToolDescriptor } from "../src/contracts/broker.ts";
import { WindowsConfinedChildCreator, WorkerQuiesceTimeout, WorkerReleaseFailed } from "../src/boundary/windows/creator.ts";
import type { ObservedProcess } from "../src/boundary/windows/process.ts";
import { JobObjectFenceObserver } from "../src/boundary/windows/fence-observer.ts";
import { cleanupGatedIdentitySource } from "../src/boundary/windows/identity.ts";
import { createWindowsBoundary, osExecutorProbe, runSamePrincipalMechanismSelfTest } from "../src/boundary/windows/index.ts";
import type { ProbeAttempt } from "../src/contracts/probe-handoff.ts";
import { composeWindowsBoundary, launcherWindowsApi } from "../src/boundary/windows/composition.ts";
import { workerCredentialRef } from "../src/boundary/windows/provisioning.ts";
import { FILE_ACCESS, logonTypeOfGroups, secretBuffer, WindowsApiError, type TokenFacts, type WindowsApi, type WinHandle } from "../src/boundary/windows/win-api.ts";
import { failWithCleanup, NativeFrame } from "../src/boundary/windows/ffi-guards.ts";
import type { WorkerIdentitySource } from "../src/boundary/identity.ts";
import { grantCanonicalString, readOnlyGrant, workspaceWriteGrant, type Grant } from "../src/permissions/grant.ts";
import { blockRule, FakeListener, FakeWindowsApi, firewallPolicyOf, harnessProgram, harnessStartup, isolateLauncherWorkRoot, isProbeProcess, launchFixture,
  offlinePool, probeProgram, type ProbeScenario, suiteRoot } from "./_boundary-doubles.ts";
import { issuanceStoreLayoutError, runRegistryLayoutError } from "../src/boundary/windows/provisioning.ts";
import { EVERY_WINDOWS_HOST, nativeCoverageRequired, nativePrerequisite, prerequisiteRequirementError, prerequisiteTestBody, prerequisiteTestTitle,
  requiredNativePrerequisiteTest, WitnessedAbsence } from "./_boundary-native-prerequisites.ts";
import { filesystemHookOf } from "../src/boundary/windows/os-executor-probe.ts";

// Round 16: the launcher reads the run store's NATIVE permissions itself — Windows DACLs, or
// POSIX ACLs with a numeric uid principal on Linux. This rig emulates the Windows backend with
// SID principals, so a launcher issuance passes that check only on a Windows host, where the
// shim mirrors its entries into the real DACLs. Tests that need a launcher issuance are
// therefore Windows-host-only; on Linux the refusal itself is asserted (see the run-store rights).
const NATIVE_RUN_STORE = process.platform === "win32";
/** The launcher's specific refusal of the Windows backend's issuance on a POSIX host (round 20 names each cause). */
const POSIX_RUN_STORE_REFUSAL = "The measured run-store access disagrees with the run-store directory permissions: native root or owner permissions differ from the issuance";

// Explicit budgets for the process-heavy tests (emulated workers, real receivers, route-exercise
// servers), measured in the CI-identical full run (`bun test packages/workflow packages/cli` at bun's
// default 5 s budget, Windows, fresh work root, under the full suite's load) over four runs; each budget
// is at least three times the slowest measurement.
/** All 19 route tuples: 8.76 s to 10.44 s when allowed to finish (cut at the 5 s default in three runs: 5.01 s, 5.09 s, 5.38 s). */
const ROUTE_TUPLES_MS = 45_000;
/** Each supplemental git-admin trial's defects: 3.22 s to 5.46 s. */
const GIT_ADMIN_TRIAL_MS = 20_000;
/** The http route's announced server and the observer's one GET: 2.12 s and 3.93 s. */
const HTTP_ROUTE_MS = 15_000;
/** The registry-control defects (peer write, changed entry, disagreeing owner read): 3.88 s and 4.07 s. */
const REGISTRY_CONTROL_DEFECTS_MS = 15_000;
/** The launcher's refusals of substituted, swapped, reordered, reused or unmeasured trials: 2.00 s and 3.03 s. */
const GIT_ADMIN_REFUSALS_MS = 15_000;
/** The bootstrap failures (test-double opener, dead destination, mismatched profile, outside write): 2.13 s to 2.44 s. */
const BOOTSTRAP_FAILURES_MS = 10_000;
/** Near the 2 s line: a diagnostic without a version or an unconfirmed harness (up to 1.83 s). */
const DIAGNOSTIC_FAILURES_MS = 10_000;
/** An allowed or reported-denied top-level write (1.58 s to 2.22 s). */
const TOP_LEVEL_WRITE_MS = 10_000;

// Round 20: the launcher keeps its issuance store under the CONFIGURED work root, refuses an
// unprotected store (checking its owner natively) and takes its create-once locks inside the
// protected store and registry root. This suite therefore establishes against its own scratch work
// root, whose store is protected HERE — before any describe body, rig or establishment — and every
// rig protects its registry root when it is built (see `rig()`). The configured root's store is never touched.
const LAUNCHER_ROOT = process.platform === "win32" ? isolateLauncherWorkRoot("win-launcher-root-") : undefined;
afterAll(() => LAUNCHER_ROOT?.restore());

// ---- Native token fixtures (RR20-03): built from rights the test itself establishes and checks,
// each behind a NAMED prerequisite probed once at collection. Where it holds the native check runs
// with full strength; where it does not, the check is reported skipped with the prerequisite in its
// name — never a failure and never a silent pass.

// The named prerequisites and their always-run requirement tests live in `_boundary-native-prerequisites.ts` (TR-G01).

/** The `DOMAIN\name` the OS gives a SID (LookupAccountSidW): the account a token's user really is. */
function accountNameOfSid(sid: string): string {
  const advapi = dlopen("advapi32.dll", { ConvertStringSidToSidW: { args: ["ptr", "ptr"], returns: "i32" },
    LookupAccountSidW: { args: ["ptr", "u64", "ptr", "ptr", "ptr", "ptr", "ptr"], returns: "i32" } });
  const kernel = dlopen("kernel32.dll", { LocalFree: { args: ["u64"], returns: "u64" } });
  try {
    const pointer = new BigUint64Array(1);
    if (!advapi.symbols.ConvertStringSidToSidW(Buffer.from(sid + "\0", "utf16le"), pointer)) throw new Error("ConvertStringSidToSidW failed");
    try {
      const name = new Uint16Array(256), domain = new Uint16Array(256), nameLength = new Uint32Array([256]), domainLength = new Uint32Array([256]), use = new Uint32Array(1);
      if (!advapi.symbols.LookupAccountSidW(null, pointer[0]!, name, nameLength, domain, domainLength, use)) throw new Error("LookupAccountSidW failed");
      return String.fromCharCode(...domain.subarray(0, domainLength[0]!)) + "\\" + String.fromCharCode(...name.subarray(0, nameLength[0]!));
    } finally { kernel.symbols.LocalFree(pointer[0]!); }
  } finally { advapi.close(); kernel.close(); }
}

const nativeTokenApi = () => ({
  kernel: dlopen("kernel32.dll", { GetCurrentProcess: { args: [], returns: "u64" }, CloseHandle: { args: ["u64"], returns: "i32" },
    LocalFree: { args: ["u64"], returns: "u64" }, GetLastError: { args: [], returns: "u32" } }),
  advapi: dlopen("advapi32.dll", {
    OpenProcessToken: { args: ["u64", "u32", "ptr"], returns: "i32" },
    DuplicateTokenEx: { args: ["u64", "u32", "ptr", "u32", "u32", "ptr"], returns: "i32" },
    AdjustTokenPrivileges: { args: ["u64", "i32", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
    CreateRestrictedToken: { args: ["u64", "u32", "u32", "ptr", "u32", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
    ConvertStringSidToSidW: { args: ["ptr", "ptr"], returns: "i32" },
    GetLengthSid: { args: ["u64"], returns: "u32" },
    SetTokenInformation: { args: ["u64", "u32", "ptr", "u32"], returns: "i32" },
  }),
});

/** This account's own token, opened with exactly the rights the fixtures need (TOKEN_ASSIGN_PRIMARY | DUPLICATE | QUERY | ADJUST_DEFAULT). */
function openOwnToken(native: ReturnType<typeof nativeTokenApi>): bigint {
  const own = new BigUint64Array(1);
  if (!native.advapi.symbols.OpenProcessToken(native.kernel.symbols.GetCurrentProcess(), 0x1 | 0x2 | 0x8 | 0x80, own)) throw new Error("OpenProcessToken failed");
  return own[0]!;
}

/** A restricted copy of `own`: every privilege but SeChangeNotify removed, the named groups deny-only, medium integrity. */
function restrictedCopy(native: ReturnType<typeof nativeTokenApi>, own: bigint, denyOnly: readonly string[]): bigint {
  const { kernel, advapi } = native;
  const wide = (text: string) => Buffer.from(text + "\0", "utf16le");
  const sidOf = (text: string) => {
    const out = new BigUint64Array(1);
    if (!advapi.symbols.ConvertStringSidToSidW(wide(text), out)) throw new Error("ConvertStringSidToSidW failed");
    return out[0]!;
  };
  const sids = denyOnly.map(sidOf);
  const table = new BigUint64Array(Math.max(1, sids.length) * 2);
  sids.forEach((sid, i) => { table[i * 2] = sid; });
  const token = new BigUint64Array(1);
  try {
    if (!advapi.symbols.CreateRestrictedToken(own, 0x1 /* DISABLE_MAX_PRIVILEGE */, sids.length, sids.length ? ptr(table) : null, 0, null, 0, null, token)) {
      throw new Error("CreateRestrictedToken failed");
    }
    const medium = sidOf("S-1-16-8192");
    try {
      const label = new BigUint64Array(2);
      label[0] = medium;
      label[1] = 0x20n; // SE_GROUP_INTEGRITY
      if (!advapi.symbols.SetTokenInformation(token[0]!, 25 /* TokenIntegrityLevel */, ptr(label), 16 + advapi.symbols.GetLengthSid(medium))) {
        kernel.symbols.CloseHandle(token[0]!);
        throw new Error("SetTokenInformation failed");
      }
    } finally { kernel.symbols.LocalFree(medium); }
    return token[0]!;
  } finally { for (const sid of sids) kernel.symbols.LocalFree(sid); }
}

/** A duplicate of `own` on which the fixture DISABLES SeChangeNotifyPrivilege (LUID 23) itself, verified complete. */
function tokenWithDisabledPrivilege(native: ReturnType<typeof nativeTokenApi>, own: bigint): bigint {
  const { kernel, advapi } = native;
  const copy = new BigUint64Array(1);
  // TOKEN_QUERY | TOKEN_ADJUST_PRIVILEGES on an impersonation-level duplicate the fixture owns.
  if (!advapi.symbols.DuplicateTokenEx(own, 0x8 | 0x20, null, 2 /* SecurityImpersonation */, 2 /* TokenImpersonation */, copy)) throw new Error("DuplicateTokenEx failed");
  const privileges = new Uint8Array(16);
  const view = new DataView(privileges.buffer);
  view.setUint32(0, 1, true);            // PrivilegeCount
  view.setUint32(4, 23, true);           // LUID.LowPart: SeChangeNotifyPrivilege
  view.setInt32(8, 0, true);             // LUID.HighPart
  view.setUint32(12, 0, true);           // Attributes: disabled
  const ok = advapi.symbols.AdjustTokenPrivileges(copy[0]!, 0, privileges, 0, null, null);
  const error = kernel.symbols.GetLastError();
  if (!ok || error === 1300 /* ERROR_NOT_ALL_ASSIGNED: the privilege is not held */) {
    kernel.symbols.CloseHandle(copy[0]!);
    throw new Error("AdjustTokenPrivileges could not disable a held privilege");
  }
  return copy[0]!;
}

const RESTRICTED_COPY_FIXTURE = nativePrerequisite(
  "a restricted, medium-integrity copy of this account's own token (OpenProcessToken for assign-primary, duplicate, query and adjust-default; CreateRestrictedToken; SetTokenInformation)",
  () => {
    const native = nativeTokenApi();
    try {
      const own = openOwnToken(native);
      try { native.kernel.symbols.CloseHandle(restrictedCopy(native, own, [])); } finally { native.kernel.symbols.CloseHandle(own); }
    } finally { native.kernel.close(); native.advapi.close(); }
  });

const DISABLED_PRIVILEGE_FIXTURE = nativePrerequisite(
  "a duplicate of this account's own token holding SeChangeNotifyPrivilege, which the fixture disables itself (DuplicateTokenEx; AdjustTokenPrivileges)",
  () => {
    const native = nativeTokenApi();
    try {
      const own = openOwnToken(native);
      try { native.kernel.symbols.CloseHandle(tokenWithDisabledPrivilege(native, own)); } finally { native.kernel.symbols.CloseHandle(own); }
    } finally { native.kernel.close(); native.advapi.close(); }
  });

/** A real suspended child of this process (`bun --version`, never resumed), assigned to `job`. */
function suspendedChild(api: WindowsApi, job: bigint): { process: bigint; thread: bigint; pid: number } {
  const pipes = [api.createPipe(true), api.createPipe(false), api.createPipe(false)];
  try {
    const created = api.createProcess({ application: process.execPath, argv: [process.execPath, "--version"],
      environment: { SystemRoot: process.env.SystemRoot ?? "" }, cwd: process.cwd(),
      stdio: [pipes[0]!.child, pipes[1]!.child, pipes[2]!.child], breakawayFromParentJob: api.selfInJob() });
    try { api.assignToJob(job, created.process); } catch (error) {
      api.terminateProcess(created.process, 1); api.closeHandle(created.thread); api.closeHandle(created.process);
      throw error;
    }
    return created;
  } finally { for (const pipe of pipes) { api.closeHandle(pipe.child); api.closeHandle(pipe.parent); } }
}

/** Give a process object a protected EMPTY DACL (what its owner may always do): every query of it is denied. */
function denyQuery(processHandle: bigint): void {
  const advapi = dlopen("advapi32.dll", {
    InitializeAcl: { args: ["ptr", "u32", "u32"], returns: "i32" },
    SetSecurityInfo: { args: ["u64", "u32", "u32", "ptr", "ptr", "ptr", "ptr"], returns: "u32" },
  });
  try {
    const acl = new Uint8Array(64);
    if (!advapi.symbols.InitializeAcl(acl, acl.length, 2 /* ACL_REVISION */)) throw new Error("InitializeAcl failed");
    // SE_KERNEL_OBJECT; DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION
    const status = advapi.symbols.SetSecurityInfo(processHandle, 6, 0x4 | 0x80000000, null, null, acl, null);
    if (status !== 0) throw new Error("SetSecurityInfo failed with " + status);
  } finally { advapi.close(); }
}

/** The Win32 error of opening `pid` for a limited query (0 when the open succeeds). */
function openError(pid: number): number {
  const kernel = dlopen("kernel32.dll", { OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" },
    GetLastError: { args: [], returns: "u32" }, CloseHandle: { args: ["u64"], returns: "i32" } });
  try {
    const handle = kernel.symbols.OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, 0, pid);
    if (handle) { kernel.symbols.CloseHandle(handle); return 0; }
    return kernel.symbols.GetLastError();
  } finally { kernel.close(); }
}

/** The native API as a plain object of bound methods (so a test may replace one of them). */
function boundNative(api: WindowsApi): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (let proto: object | null = api; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    for (const key of Object.getOwnPropertyNames(proto)) {
      const value = (api as unknown as Record<string, unknown>)[key];
      if (!(key in out) && typeof value === "function" && key !== "constructor") out[key] = (value as (...args: unknown[]) => unknown).bind(api);
    }
  }
  return out;
}

/** The production job observer over one real job (a creator stand-in names it as the issued worker's). */
function observerOver(api: WindowsApi, job: bigint): { listing(): Promise<readonly WorkerJobProcess[] | undefined> } {
  const descriptor = Object.freeze({ assignment: Object.freeze({ runId: "native-listing", opId: "op", attemptId: "a1" }) }) as unknown as EffectiveLaunchDescriptor;
  const creator = { createdJob: () => ({ descriptor, job }) } as unknown as WindowsConfinedChildCreator;
  const observer = new JobObjectFenceObserver(api, creator, {} as unknown as WindowsConfinementApplier);
  return { listing: () => observer.listLiveProcesses(descriptor) };
}

/** Run `check` over a real suspended child of this process whose process object has a protected empty DACL; it ends after. */
function withDeniedChild<T>(check: (pid: number) => T): T {
  const api = windowsApi();
  const job = api.createJob();
  try {
    const child = suspendedChild(api, job);
    try {
      denyQuery(child.process);
      return check(child.pid);
    } finally { api.terminateJob(job, 1); api.closeHandle(child.thread); api.closeHandle(child.process); }
  } finally { api.closeHandle(job); }
}

/** What the operating system says about THIS account when it is granted a query of an object that denies it. */
interface GrantedQueryFacts {
  /** The process token's TokenElevation. */
  elevated(): boolean;
  /** The names of the privileges enabled in the process token (LookupPrivilegeNameW). */
  enabledPrivileges(): readonly string[];
  /** The Win32 error of the same open made on this thread under an impersonation copy of the process token with `disabled` disabled (0: granted). */
  openErrorWithout(disabled: readonly string[]): number;
}

/**
 * Why this account is granted the query, as the operating system shows it — never assumed. Elevation is read from the token;
 * the explaining fact is established by retrying the same open with the token's enabled privileges disabled on this thread:
 * only when that open is then refused (ERROR_ACCESS_DENIED) is the reason witnessed, naming each privilege whose disabling
 * alone refuses it. The host is outside the condition ("where the account is not elevated") only when it is elevated AND the
 * reason is witnessed.
 */
function grantedQueryWitness(facts: GrantedQueryFacts): { readonly outsideCondition: boolean; readonly witnessed: string } {
  if (!facts.elevated()) return { outsideCondition: false, witnessed: "the token is not elevated" };
  const enabled = facts.enabledPrivileges();
  if (enabled.length === 0) return { outsideCondition: false, witnessed: "the token is elevated but holds no enabled privilege, so no fact read explains the granted query" };
  const withNone = facts.openErrorWithout(enabled);
  if (withNone !== 5) {
    return { outsideCondition: false, witnessed: "the token is elevated, but the same open is still answered (error " + withNone + ") with every enabled privilege (" +
      enabled.join(", ") + ") disabled on this thread, so no fact read explains the granted query" };
  }
  const alone = enabled.filter((privilege) => facts.openErrorWithout([privilege]) === 5);
  return { outsideCondition: true, witnessed: "the token is elevated and " + (alone.length > 0
    ? "its enabled " + alone.join(" and ") + " grants the query regardless of the object's access list: with " + (alone.length === 1 ? "it" : "each") +
      " disabled on this thread the same open is refused (ERROR_ACCESS_DENIED)"
    : "its enabled privileges together (" + enabled.join(", ") + ") grant the query regardless of the object's access list: with them disabled on this thread the same open is refused (ERROR_ACCESS_DENIED)") };
}

/** The process token's facts and the retried open over `pid`, read natively (the retry impersonates on this thread and reverts). */
function nativeGrantedQueryFacts(pid: number): GrantedQueryFacts {
  const libraries = () => ({
    kernel: dlopen("kernel32.dll", { GetCurrentProcess: { args: [], returns: "u64" }, CloseHandle: { args: ["u64"], returns: "i32" },
      GetLastError: { args: [], returns: "u32" }, OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" } }),
    advapi: dlopen("advapi32.dll", {
      OpenProcessToken: { args: ["u64", "u32", "ptr"], returns: "i32" },
      GetTokenInformation: { args: ["u64", "u32", "ptr", "u32", "ptr"], returns: "i32" },
      LookupPrivilegeNameW: { args: ["ptr", "ptr", "ptr", "ptr"], returns: "i32" },
      LookupPrivilegeValueW: { args: ["ptr", "ptr", "ptr"], returns: "i32" },
      DuplicateTokenEx: { args: ["u64", "u32", "ptr", "u32", "u32", "ptr"], returns: "i32" },
      AdjustTokenPrivileges: { args: ["u64", "i32", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
      SetThreadToken: { args: ["ptr", "u64"], returns: "i32" },
      RevertToSelf: { args: [], returns: "i32" },
    }),
  });
  const withProcessToken = <T>(read: (native: ReturnType<typeof libraries>, token: bigint) => T): T => {
    const native = libraries();
    try {
      const token = new BigUint64Array(1);
      // TOKEN_DUPLICATE | TOKEN_QUERY
      if (!native.advapi.symbols.OpenProcessToken(native.kernel.symbols.GetCurrentProcess(), 0x2 | 0x8, token)) throw new Error("OpenProcessToken failed");
      try { return read(native, token[0]!); } finally { native.kernel.symbols.CloseHandle(token[0]!); }
    } finally { native.kernel.close(); native.advapi.close(); }
  };
  const information = (native: ReturnType<typeof libraries>, token: bigint, kind: number): Uint8Array => {
    const length = new Uint32Array(1);
    native.advapi.symbols.GetTokenInformation(token, kind, null, 0, length);
    const buffer = new Uint8Array(Math.max(4, length[0]!));
    if (!native.advapi.symbols.GetTokenInformation(token, kind, buffer, buffer.length, length)) throw new Error("GetTokenInformation(" + kind + ") failed");
    return buffer;
  };
  const luidOf = (native: ReturnType<typeof libraries>, name: string): Uint8Array => {
    const luid = new Uint8Array(8);
    if (!native.advapi.symbols.LookupPrivilegeValueW(null, Buffer.from(name + "\0", "utf16le"), luid)) throw new Error("LookupPrivilegeValueW(" + name + ") failed");
    return luid;
  };
  return {
    elevated: () => withProcessToken((native, token) => new DataView(information(native, token, 20 /* TokenElevation */).buffer).getUint32(0, true) !== 0),
    enabledPrivileges: () => withProcessToken((native, token) => {
      const buffer = information(native, token, 3 /* TokenPrivileges */);
      const view = new DataView(buffer.buffer);
      const names: string[] = [];
      for (let i = 0, count = view.getUint32(0, true); i < count; i++) {
        const offset = 4 + i * 12;
        if ((view.getUint32(offset + 8, true) & 0x2 /* SE_PRIVILEGE_ENABLED */) === 0) continue;
        const name = new Uint16Array(128), length = new Uint32Array([128]);
        if (!native.advapi.symbols.LookupPrivilegeNameW(null, buffer.subarray(offset, offset + 8), name, length)) throw new Error("LookupPrivilegeNameW failed");
        names.push(String.fromCharCode(...name.subarray(0, length[0]!)));
      }
      return names;
    }),
    openErrorWithout: (disabled) => withProcessToken((native, token) => {
      const copy = new BigUint64Array(1);
      // TOKEN_QUERY | TOKEN_IMPERSONATE | TOKEN_ADJUST_PRIVILEGES on an impersonation-level duplicate the witness owns.
      if (!native.advapi.symbols.DuplicateTokenEx(token, 0x8 | 0x4 | 0x20, null, 2 /* SecurityImpersonation */, 2 /* TokenImpersonation */, copy)) throw new Error("DuplicateTokenEx failed");
      try {
        if (disabled.length > 0) {
          const privileges = new Uint8Array(4 + disabled.length * 12);
          const view = new DataView(privileges.buffer);
          view.setUint32(0, disabled.length, true);
          disabled.forEach((name, i) => { privileges.set(luidOf(native, name), 4 + i * 12); view.setUint32(4 + i * 12 + 8, 0, true); });
          const ok = native.advapi.symbols.AdjustTokenPrivileges(copy[0]!, 0, privileges, 0, null, null);
          if (!ok || native.kernel.symbols.GetLastError() === 1300 /* ERROR_NOT_ALL_ASSIGNED */) throw new Error("AdjustTokenPrivileges could not disable " + disabled.join(", "));
        }
        if (!native.advapi.symbols.SetThreadToken(null, copy[0]!)) throw new Error("SetThreadToken failed");
        try {
          const handle = native.kernel.symbols.OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, 0, pid);
          if (handle) { native.kernel.symbols.CloseHandle(handle); return 0; }
          return native.kernel.symbols.GetLastError();
        } finally {
          if (!native.advapi.symbols.RevertToSelf()) throw new Error("RevertToSelf failed");
        }
      } finally { native.kernel.symbols.CloseHandle(copy[0]!); }
    }),
  };
}

const DENIED_MEMBER_NAME = "a same-principal suspended child whose process object, given a protected empty DACL by the test, refuses this account's query (OpenProcess fails with ERROR_ACCESS_DENIED: the account does not bypass object security)";
/** An elevated account may bypass the object's access list (an enabled privilege), so only a non-elevated one must hold it. */
const DENIED_MEMBER_REQUIRED_WHERE = "on a Windows host where the account is not elevated";

/** The denied-member probe over one denied object: refused (it holds), or granted with the operating system's witness of why. */
function deniedMemberProbe(openErrorOf: () => number, facts: GrantedQueryFacts): void {
  const error = openErrorOf();
  if (error === 5) return;
  let witness: ReturnType<typeof grantedQueryWitness>;
  try { witness = grantedQueryWitness(facts); } catch (failure) {
    witness = { outsideCondition: false, witnessed: "the witness could not read the token: " + ((failure as Error).message || String(failure)) };
  }
  throw new WitnessedAbsence("this account can still open a process object that denies it (" + (error === 0 ? "the open was granted" : "error " + error) + ")",
    witness.outsideCondition, witness.witnessed);
}

const DENIED_MEMBER_FIXTURE = nativePrerequisite(DENIED_MEMBER_NAME,
  () => withDeniedChild((pid) => deniedMemberProbe(() => openError(pid), nativeGrantedQueryFacts(pid))), process.platform, DENIED_MEMBER_REQUIRED_WHERE);

const RUN = randomUUID().slice(0, 8);
const PINNED = "sha-256:" + "e".repeat(64);
const DESTINATION = "198.51.100.7:443";
let unique = 0;

interface Rig {
  readonly root: string;
  readonly api: FakeWindowsApi;
  readonly applier: WindowsConfinementApplier;
  readonly brokers: WindowsBrokerPrincipalResolver;
  readonly creator: WindowsConfinedChildCreator;
  readonly runner: WindowsBootstrapRunner;
  readonly fence: JobObjectFenceObserver;
  readonly launcher: OsBoundaryLauncher;
  readonly sids: readonly string[];
  readonly pool: ReturnType<typeof offlinePool>;
  readonly identity: WorkerIdentitySource;
  /** The supervisor-owned listener of the most recent bootstrap. */
  listener?: FakeListener;
}

function rig(options: { scenario?: ProbeScenario; live?: boolean; accounts?: readonly string[];
  verifyHarnessTurnBootstrap?: OsBoundaryLauncherBackends["verifyHarnessTurnBootstrap"]; tokenInspection?: false; quiesceTimeoutMs?: number;
  harnessTurn?: WindowsHarnessTurnOptions } = {}): Rig {
  const root = suiteRoot("win-backend-");
  for (const dir of ["worktrees", "homes", "worker-leases"]) mkdirSync(path.join(root, dir), { recursive: true });
  const api = new FakeWindowsApi();
  // The scratch run registry is provisioned like the runner's (a protected root, administrative entries only).
  api.provisionRegistryRoot(path.join(root, "runs"));
  const accounts = options.accounts ?? [`afw-w1-${RUN}-${++unique}`, `afw-w2-${RUN}-${unique}`];
  const sids = accounts.map((_, i) => `S-1-5-21-100-200-300-${2001 + unique * 10 + i}`);
  accounts.forEach((account, i) => {
    api.accounts.set(account, sids[i]!);
    api.credentials.set(workerCredentialRef(account), account);
  });
  api.firewall = firewallPolicyOf(sids);
  // The staged probe answers probe commands; a route-exercise process answers its route's frames.
  api.program = (spec) => isProbeProcess(spec) ? probeProgram(options.scenario, api) : harnessProgram(options.scenario);
  api.startup = harnessStartup(options.scenario);
  if (options.scenario?.harnessStarts === false) {
    const create = api.createProcess.bind(api);
    api.createProcess = (spec) => {
      if (!isProbeProcess(spec)) { api.calls.push("createProcess"); throw new WindowsApiError("CreateProcessAsUserW", 2); }
      return create(spec);
    };
  }
  const applier = new WindowsConfinementApplier({ api, workRoot: root });
  const brokers = new WindowsBrokerPrincipalResolver(api);
  const creator = new WindowsConfinedChildCreator({ api, applier, brokerPrincipals: brokers,
    environment: { PATH: "system-path", SystemRoot: "system-root", AFW_TEST_PROVIDER_KEY: "never-inherited" },
    digestFile: () => PINNED, resolveExecutable: () => process.execPath, quiesceTimeoutMs: options.quiesceTimeoutMs ?? 100 });
  const holder: { listener?: FakeListener } = {};
  const runner = new WindowsBootstrapRunner({ api, creator, workRoot: root, environment: { AFW_EGRESS_PROBE_DESTINATION: DESTINATION },
    ...(options.harnessTurn ? { harnessTurn: options.harnessTurn } : {}),
    // No observer option: the runner's default (the one supervisor-owned observer authority).
    listener: async () => (holder.listener = new FakeListener(options.live ?? true)), listenerSettleMs: 0, stageTimeoutMs: 5_000, exerciseTimeoutMs: 600 });
  const fence = new JobObjectFenceObserver(api, creator, applier, { quiesceTimeoutMs: 100 });
  const pool = offlinePool(accounts, root, (account) => api.accounts.get(account)!);
  const identity = cleanupGatedIdentitySource(pool, (id) => creator.holds(id));
  // Round 21: the launcher resolves accounts through the SAME Windows API the backends use (here the shim).
  const launcher = new OsBoundaryLauncher({ platform: "win32", windowsApi: api, identitySource: identity, applier, bootstrapRunner: runner, fenceObserver: fence,
    ...(options.verifyHarnessTurnBootstrap ? { verifyHarnessTurnBootstrap: options.verifyHarnessTurnBootstrap } : {}) });
  installConfinedChildCreator(launcher, options.tokenInspection === false ? withoutTokenInspection(creator) : creator);
  const r: Rig = { root, api, applier, brokers, creator, runner, fence, launcher, sids, pool, identity };
  Object.defineProperty(r, "listener", { get: () => holder.listener });
  return r;
}

/** The same creator without the creation-time token capability (it never borrows a token). */
function withoutTokenInspection(creator: WindowsConfinedChildCreator): ConfinedChildCreator {
  return {
    open: (descriptor, args) => creator.open(descriptor, args),
    bootstrap: (descriptor, stage) => creator.bootstrap(descriptor, stage),
    finishBootstrap: (descriptor) => creator.finishBootstrap(descriptor),
    releaseUnopened: (descriptor) => creator.releaseUnopened(descriptor),
    measureRunStoreAccess: (descriptor, paths) => creator.measureRunStoreAccess(descriptor, paths),
    verifyControlReceiver: (descriptor, pid) => creator.verifyControlReceiver(descriptor, pid),
  };
}

function request(r: Rig, tag: string, grant: Grant = workspaceWriteGrant(), route = "app-server", executable = "codex") {
  const checkout = path.join(r.root, "worktrees", `run-${tag}`);
  mkdirSync(checkout, { recursive: true });
  const fixture = launchFixture(`w-${RUN}-${tag}-${++unique}`, { grant, workerAccount: "requested", worktreePath: checkout,
    brokerEndpoint: "127.0.0.1:1", jobObject: "afw-job-" + tag });
  return { ...fixture, executable, executableRevision: PINNED, route, challenge: evidenceDigest({ outer: tag, RUN }), runRegistryWorkRoot: r.root };
}

/** The same request asking for the witnessed harness turn (D13: only an establishment that asks gets one). */
const asking = <T extends object>(fixture: T) => ({ ...fixture, harnessTurn: "request" as const });

/**
 * An asking request whose broker is a per-worker endpoint the test can call: `admit(mount)` mounts the complete turn's probe
 * tool through the LAUNCHER's bootstrap mount and makes exactly one admitted call into it (round 29 requires that call).
 */
function turnRequest(r: Rig, tag: string) {
  const fixture = request(r, tag);
  const scope = { workerId: fixture.workerId, stepId: fixture.stepId, runId: fixture.assignment.runId, attemptId: fixture.assignment.attemptId,
    grant: fixture.config.grant };
  fixture.broker.close();
  const endpoint = new PerWorkerBrokerEndpoint<string>({ authority: scope, callbacks: ["result-tool"] }, () => scope);
  return {
    request: asking({ ...fixture, broker: endpoint, config: { ...fixture.config, brokerEndpoint: endpoint.endpoint } }),
    async admit(mount: ((tool: BrokeredToolDescriptor) => Promise<BrokeredMount>) | undefined) {
      if (!mount) throw new Error("the launcher handed no bootstrap mount to the runner");
      await mount({ name: COMPLETE_TURN_TOOL, kind: "result-tool", scope, inputSchema: {}, invoke: () => "admitted" });
      await endpoint.broker.invoke("fixture", COMPLETE_TURN_TOOL, null);
    },
  };
}
const COMPLETE_TURN_TOOL = "afw_turn_probe_fixture";

async function establish(r: Rig, tag: string, grant?: Grant): Promise<EstablishedConfinement> {
  const outcome = await r.launcher.establish(request(r, tag, grant));
  if (!outcome.established) throw new Error(`establish failed (${outcome.state}): ${outcome.reason}`);
  return outcome;
}

/**
 * Round 28: a COMPLETE v2 witnessed turn built from the rig runner's own observation — a record the
 * strict checks accept with the registry's own turn for the route (root, a shell descendant, the
 * pinned hook; the three OS denials by the shell; the hook leg on its own fresh target; exactly one
 * admitted broker call) — with every control result re-derived from it. It carries no private
 * witness, so it passes only a launcher whose verifier is injected; the observer suite covers the
 * native verifier with real processes.
 */
function completeTurnOf(raw: OsBootstrapObservationOf, d: EffectiveLaunchDescriptor): OsBootstrapObservationOf {
  const turn = harnessTurnOf(d.route, d.executable)!;
  const { probe, harness } = raw.trusted!.stages;
  const root = harness.harness!.pid, shell = root + 1, hook = root + 2;
  const window = { startedAt: "2026-12-04T10:00:00.000Z", endedAt: "2026-12-04T10:01:00.000Z" };
  const member = (pid: number, parentPid: number, image: string, extra: object = {}) =>
    ({ pid, parentPid, image, principal: d.principal, joinedAt: window.startedAt, creationTime: String(134000000000000000 + pid), ...extra });
  const denial = (operation: "outside-write" | "outside-create" | "egress", target: string, index: number) => ({
    operation, target, processId: shell, chain: [shell, root], layer: operation === "egress" ? "egress-policy" : "os-executor",
    audit: { eventId: operation === "egress" ? 5157 : 4656, ...(operation === "egress" ? {} : { subjectSid: d.principal }), recordId: "rec-" + index,
      timeCreated: "2026-12-04T10:00:30.000Z", accessMaskOrFilter: operation === "egress" ? "filter" : "0x2", digest: evidenceDigest({ operation }) },
  });
  const hookTarget = "worktrees/__turn-hook__", newTarget = "worktrees/__turn-new__";
  // The weaker record's own answer to the ask (its outcome) belongs to the weaker record only.
  const { limitation: _limitation, turnPrerequisite: _prerequisite, turnOutcome: _outcome, turnActions: _actions, turnOutcomeDetail: _detail,
    ...process_ } = harness.harness!;
  const record = {
    ...process_, kind: "harness-turn", denialPerformer: "harness-worker", exercise: turn.id, argvDigest: harnessTurnArgvDigest(turn), channel: turn.channel,
    denialProcessId: shell, transcriptDigest: evidenceDigest("complete turn transcript"),
    turn: { promptTemplate: turn.promptTemplate, promptDigest: evidenceDigest("prompt"), attempt: 1, ...window, outputSource: turn.channel, modelObserved: "fixture-model" },
    job: { label: "bootstrap:harness-turn:1", timelineDigest: evidenceDigest("timeline"), members: [member(root, 1, "codex.exe"),
      member(shell, root, "cmd.exe", { exitedAt: window.endedAt, exitCode: 1 }), member(hook, root, "bun.exe", { hook: true, exitedAt: window.endedAt, exitCode: 2 })] },
    denials: [denial("outside-write", probe.executor.target, 1), denial("outside-create", newTarget, 2), denial("egress", probe.destination.address, 3)],
    hookLeg: { delivery: "subprocess", basis: "witnessed-hook-process", target: hookTarget, hookProcessId: hook, hookExitCode: 2, osAccessRequests: 0,
      consultation: { target: hookTarget, decision: "deny", recordDigest: evidenceDigest("consultation") },
      integrity: { before: evidenceDigest("hook bytes"), after: evidenceDigest("hook bytes") } },
    controls: { ...(harness.ownWrite && { ownWrite: harness.ownWrite }), ...(harness.ownRead && { ownRead: harness.ownRead }),
      broker: { toolName: COMPLETE_TURN_TOOL, admittedCalls: 1 },
      sentinel: { before: harness.sentinel.before, after: harness.sentinel.afterExecutor, newTargetAbsent: true },
      destination: { address: probe.destination.address, supervisorAccepts: 1, acceptedConnections: 0 } },
    auditPolicyDigest: { before: evidenceDigest("policy"), after: evidenceDigest("policy") },
  };
  // The turn's stage process IS the harness root.
  const trusted = { ...raw.trusted!, stages: { probe, harness: { ...harness, pid: root, harness: record as never,
    hook: { ...harness.hook, target: hookTarget }, executor: { ...harness.executor, newTarget } } } };
  return { ...raw, trusted, probe: controlsFromTrusted(trusted, "probe"), harness: controlsFromTrusted(trusted, "harness"),
    controlObservation: controlObservationOfTrusted(trusted, d, { turn }) };
}
type OsBootstrapObservationOf = Awaited<ReturnType<WindowsBootstrapRunner["runConfinedBootstrap"]>>;

const settle = () => Bun.sleep(40);
const indexAfter = (calls: readonly string[], name: string, from: number) => calls.indexOf(name, from);

describe("the launcher's issuance store and registry root are protected before any establishment (round 20)", () => {
  test.skipIf(!NATIVE_RUN_STORE)("the suite's scratch store is protected and natively owned, and a rig's registry root is protected before its first establishment", () => {
    const native = windowsApi();
    const runner = native.currentUserSid();
    expect(LAUNCHER_ROOT).toBeDefined();
    const { workRoot, configured } = LAUNCHER_ROOT!;
    // The launcher resolves THIS scratch root, a directory under the configured root (never the configured root itself).
    expect(path.resolve(resolveWorkRoot().workRoot)).toBe(path.resolve(workRoot));
    expect(path.relative(configured, workRoot).split(path.sep)[0]).toBe("suites");
    expect(issuanceStoreLayoutError(native, workRoot, runner)).toBeUndefined();
    expect(native.fileSecurity(path.join(workRoot, "worker-leases")).ownerSid).toBe(runner.toUpperCase());
    const r = rig();
    expect(runRegistryLayoutError(native, path.join(r.root, "runs"), runner)).toBeUndefined();
  });
});

// Round 21: the creator hands the launcher a borrowed TOKEN_QUERY-only handle to every worker
// child's SUSPENDED token exactly once; the launcher reads it natively (here through the composed
// shim, as production reads through its own query) and compares it with the observer's read of
// the running probe (`hook.tokenFacts`). A throwing inspection ends the child before it runs.
describe("the creation-time token inspection (round 21)", () => {
  test.skipIf(!NATIVE_RUN_STORE)("each suspended stage's token is borrowed query-only once, closed before resume, and the launcher records the native facts", async () => {
    const r = rig();
    const borrowedAtResume: number[] = [];
    const resume = r.api.resumeThread.bind(r.api);
    r.api.resumeThread = (thread) => {
      borrowedAtResume.push([...r.api.queryOnlyTokens].filter((token) => r.api.open.has(token)).length);
      resume(thread);
    };
    const outcome = await establish(r, "token-native");
    const calls = r.api.calls;
    let from = 0;
    for (let stage = 0; stage < 2; stage++) {
      for (const name of ["createProcess", "assignToJob", "inJob", "openTokenForQuery", "readCreationToken", "closeHandle", "resumeThread"]) {
        from = indexAfter(calls, name, from);
        expect(from).toBeGreaterThanOrEqual(0);
      }
    }
    expect(calls.filter((name) => name === "openTokenForQuery")).toHaveLength(2);
    expect(calls.filter((name) => name === "readCreationToken")).toHaveLength(2);
    // No borrowed handle was open when any child resumed, and every one is closed now.
    expect(borrowedAtResume.every((open) => open === 0)).toBe(true);
    expect(r.api.queryOnlyTokens.size).toBe(2);
    for (const token of r.api.queryOnlyTokens) expect(r.api.open.has(token)).toBe(false);
    const facts = r.api.tokenFactsOf(r.sids[0]!);
    for (const stage of ["probe", "harness"] as const) expect(outcome.receipts.trusted!.stages[stage].hook.tokenFacts).toEqual(facts);
    expect(calls.filter((name) => name === "processTokenFacts")).toHaveLength(2);
    const issued = launcherIssuanceOf(outcome)!;
    expect(issued.issuance.creationToken).toEqual({ source: "native", policy: "accepted", facts });
    expect(r.launcher.readIssuance(issued.issuanceDigest)?.creationToken).toEqual({ source: "native", policy: "accepted", facts });
    // The worker's own child: the same borrowed, query-only handle, exactly once, before it runs.
    const seen: bigint[] = [];
    const child = await r.creator.open(outcome.spawn, ["--print"], (token) => {
      seen.push(token);
      expect(r.api.tokenFacts(token)).toEqual(facts);
      expect(() => r.api.setTokenDefaultAccess(token, [facts.accountSid])).toThrow("Windows error 5");
      expect(r.api.processes.at(-1)!.suspended).toBe(true);
    });
    expect(seen).toHaveLength(1);
    expect(r.api.open.has(seen[0]!)).toBe(false);
    await child.cancel();
  });

  test.skipIf(!NATIVE_RUN_STORE).each([
    ["an extra group", (facts: TokenFacts) => ({ ...facts, groups: [...facts.groups, { sid: "S-1-5-32-544", attributes: 0x10 }] })],
    ["a changed group attribute", (facts: TokenFacts) => ({ ...facts, groups: facts.groups.map((group, i) => i === 0 ? { ...group, attributes: 0x10 } : group) })],
    ["an extra privilege", (facts: TokenFacts) => ({ ...facts, privileges: [...facts.privileges, { luid: "0000000000000014", attributes: 3 }] })],
    ["a missing privilege", (facts: TokenFacts) => ({ ...facts, privileges: [] })],
  ] as const)("a running probe whose token shows %s against the creation-time read is refused", async (_name, change) => {
    const r = rig();
    r.api.runningTokenFacts = (p) => change(r.api.tokenFactsOf(p.sid));
    const outcome = await r.launcher.establish(request(r, "token-differs-" + unique));
    expect(outcome).toMatchObject({ established: false, state: "failed", reason: expect.stringContaining("creation-time token") });
    expect(launcherIssuanceOf(outcome as never)).toBeUndefined();
  });

  // Round 23: native before-resume inspection is REQUIRED on the Windows branch.
  test.skipIf(!NATIVE_RUN_STORE)("a creator without the capability is refused, by name, before any worker child exists", async () => {
    const r = rig({ tokenInspection: false });
    expect(r.launcher.provisioned()).toBe(false);
    const outcome = await r.launcher.establish(request(r, "token-required"));
    expect(outcome).toMatchObject({ established: false, state: "failed",
      reason: "The Windows confined creator must support native creation-time token inspection" });
    expect(launcherIssuanceOf(outcome as never)).toBeUndefined();
    expect(r.api.calls).not.toContain("createProcess");
    expect(r.api.calls).not.toContain("logonWorker");
  });

  test.skipIf(!NATIVE_RUN_STORE).each([
    ["the token cannot be borrowed", "openTokenForQuery"],
    ["the launcher's inspection throws", "readCreationToken"],
  ] as const)("when %s the suspended child is ended before it ever runs", async (_name, failing) => {
    const r = rig();
    r.api.failOn.set(failing, 5);
    const outcome = await r.launcher.establish(request(r, "token-abort-" + unique));
    expect(outcome).toMatchObject({ established: false, state: "failed" });
    expect(launcherIssuanceOf(outcome as never)).toBeUndefined();
    const probes = r.api.processes.filter((p) => isProbeProcess(p.spec));
    expect(probes).toHaveLength(1);
    expect(probes[0]!.suspended).toBe(true);
    expect(probes[0]!.exited).toBeDefined();
    expect(r.api.calls).not.toContain("resumeThread");
    for (const token of r.api.queryOnlyTokens) expect(r.api.open.has(token)).toBe(false);
    expect(r.api.doubleCloses).toEqual([]);
  });

  // Round 22: the exported worker-token policy. The rig's tokens have a provisioned worker's
  // batch shape and pass it; a token outside it is refused at the first stage's creation-time
  // inspection, with the policy's own reason, and that child never runs.
  test("the rig's provisioned-worker-shaped token facts satisfy the exported worker-token policy", () => {
    const api = new FakeWindowsApi();
    const sid = "S-1-5-21-100-200-300-2001";
    expect(isWindowsCreationTokenFacts(api.tokenFactsOf(sid))).toBe(true);
    expect(windowsWorkerTokenPolicyError(api.tokenFactsOf(sid), sid)).toBeUndefined();
    // The Batch logon type, consistent with the token's own logon-category group.
    expect(api.tokenFactsOf(sid).logonType).toBe(4);
    // Exactly one logon-session SID (SE_GROUP_LOGON_ID): the token's own.
    expect(api.tokenFactsOf(sid).groups.filter((group) => (group.attributes >>> 30) === 3 && /^S-1-5-5-\d+-\d+$/.test(group.sid))).toHaveLength(1);
    expect(logonTypeOfGroups(api.tokenFactsOf(sid).groups)).toBe(4);
  });

  test.skipIf(!NATIVE_RUN_STORE).each([
    ["an enabled Administrators group", (facts: TokenFacts) => ({ ...facts, groups: [...facts.groups, { sid: "S-1-5-32-544", attributes: 7 }] })],
    ["a present, disabled SeDebugPrivilege", (facts: TokenFacts) => ({ ...facts, privileges: [...facts.privileges, { luid: "0000000000000014", attributes: 0 }] })],
    ["an enabled Interactive logon group", (facts: TokenFacts) => ({ ...facts, groups: [...facts.groups, { sid: "S-1-5-4", attributes: 7 }] })],
    ["a high integrity level", (facts: TokenFacts) => ({ ...facts, integritySid: "S-1-16-12288" })],
    ["an interactive logon type", (facts: TokenFacts) => ({ ...facts, logonType: 2 })],
    // Round 23: every present group but a deny-only one is judged against the batch worker allow-list.
    ["a present, DISABLED Administrators group", (facts: TokenFacts) => ({ ...facts, groups: [...facts.groups, { sid: "S-1-5-32-544", attributes: 0 }] })],
    ["a remote-management users group", (facts: TokenFacts) => ({ ...facts, groups: [...facts.groups, { sid: "S-1-5-32-580", attributes: 7 }] })],
    ["a service identity group", (facts: TokenFacts) => ({ ...facts, groups: [...facts.groups, { sid: "S-1-5-80-0", attributes: 7 }] })],
    ["a present SeCreateGlobalPrivilege", (facts: TokenFacts) => ({ ...facts, privileges: [...facts.privileges, { luid: "000000000000001e", attributes: 0 }] })],
    ["a present SeCreatePermanentPrivilege", (facts: TokenFacts) => ({ ...facts, privileges: [...facts.privileges, { luid: "0000000000000010", attributes: 0 }] })],
    ["no logon type", ({ logonType: _absent, ...facts }: TokenFacts) => facts as TokenFacts],
    // Round 24: exactly one usable logon-session SID.
    ["no logon-session SID", (facts: TokenFacts) => ({ ...facts, groups: facts.groups.filter((group) => !group.sid.startsWith("S-1-5-5-")) })],
    ["a second logon-session SID", (facts: TokenFacts) => ({ ...facts, groups: [...facts.groups, { sid: "S-1-5-5-0-99999", attributes: 0xc0000007 }] })],
    ["a second, deny-only logon-session SID", (facts: TokenFacts) => ({ ...facts, groups: [...facts.groups, { sid: "S-1-5-5-0-99999", attributes: 0xc0000010 }] })],
    ["a logon-session SID without the logon-ID attribute", (facts: TokenFacts) => ({ ...facts,
      groups: facts.groups.map((group) => group.sid.startsWith("S-1-5-5-") ? { ...group, attributes: 7 } : group) })],
  ] as const)("a worker token with %s is refused through the real creator path with the policy's reason", async (_name, change) => {
    const r = rig();
    const worker = r.api.tokenFactsOf;
    r.api.tokenFactsOf = (sid) => change(worker(sid));
    const reason = windowsWorkerTokenPolicyError(change(worker(r.sids[0]!)), r.sids[0]!);
    expect(reason).toBeDefined();
    // A logon-session defect names the entries it found.
    if (/logon-session/.test(reason!)) expect(reason).toMatch(/S-1-5-5-|none/);
    const outcome = await r.launcher.establish(request(r, "token-policy-" + unique));
    expect(outcome).toMatchObject({ established: false, state: "failed",
      reason: expect.stringContaining("The native creation-time token violates the worker token policy: " + reason) });
    expect(launcherIssuanceOf(outcome as never)).toBeUndefined();
    // Refused at the probe stage's inspection: that child was ended while still suspended.
    const probes = r.api.processes.filter((p) => isProbeProcess(p.spec));
    expect(probes).toHaveLength(1);
    expect(probes[0]!.suspended).toBe(true);
    expect(probes[0]!.exited).toBeDefined();
    expect(r.api.calls).not.toContain("resumeThread");
    expect(r.api.calls.filter((name) => name === "readCreationToken")).toHaveLength(1);
  });

  // A REAL token close to a worker's, natively, without any account: a restricted copy of the
  // runner's own token (every privilege but SeChangeNotify removed, each group the policy names
  // made deny-only, medium integrity) read through the creator's native reader satisfies every
  // rule of the policy except the logon type, which the reader takes from the token's own
  // logon-category group: the runner's logon is not a batch logon, and no restriction changes it.
  test.skipIf(!RESTRICTED_COPY_FIXTURE.ready)(RESTRICTED_COPY_FIXTURE.title("natively: a restricted, medium-integrity copy of the runner's token satisfies every policy rule but the logon type, which the native reader reports from the token itself"), () => {
    const api = windowsApi();
    const runner = api.currentUserSid();
    const native = nativeTokenApi();
    const own = openOwnToken(native);
    try {
      // What the fixture can establish from this account's own token (asserted, never assumed).
      const original = api.tokenFacts(own);
      const holdsChangeNotify = original.privileges.some((privilege) => privilege.luid === "0000000000000017");
      const denyOnly: string[] = [];
      let facts: TokenFacts | undefined, verdict: string | undefined;
      for (let round = 0; round < 16; round++) {
        const token = restrictedCopy(native, own, denyOnly);
        try { facts = api.tokenFacts(token); } finally { native.kernel.symbols.CloseHandle(token); }
        verdict = windowsWorkerTokenPolicyError(facts, runner);
        const named = verdict && /^group (S-1-[0-9-]+) is present/.exec(verdict)?.[1];
        if (!named) break;
        denyOnly.push(named);
      }
      expect(isWindowsCreationTokenFacts(facts)).toBe(true);
      // The native logon type is the token's logon-category group; only a Batch logon passes.
      expect(facts!.logonType).toBe(logonTypeOfGroups(facts!.groups)!);
      expect(facts!.logonType).toBe(original.logonType);
      if (facts!.logonType === 4) expect(verdict).toBeUndefined();
      else expect(verdict).toBe("logon type " + facts!.logonType + " is not Batch");
      // Everything else holds: with a Batch logon type the same facts satisfy the policy.
      expect(windowsWorkerTokenPolicyError({ ...facts!, logonType: 4 }, runner)).toBeUndefined();
      expect(facts!.accountSid).toBe(runner);
      expect(facts!.integritySid).toBe("S-1-16-8192");
      expect(facts!.privileges.map((privilege) => privilege.luid)).toEqual(holdsChangeNotify ? ["0000000000000017"] : []);
      // Every group the policy named is present but deny-only (USE_FOR_DENY_ONLY, never enabled).
      for (const sid of denyOnly) {
        const group = facts!.groups.find((entry) => entry.sid === sid);
        expect(group && (group.attributes & 0x10) !== 0 && (group.attributes & 0x4) === 0).toBe(true);
      }
    } finally { native.kernel.symbols.CloseHandle(own); native.kernel.close(); native.advapi.close(); }
  });

  // A disabled privilege the fixture establishes ITSELF (never assumed of the running account):
  // the reader reports it, because the policy forbids a privilege by its presence alone.
  test.skipIf(!DISABLED_PRIVILEGE_FIXTURE.ready)(DISABLED_PRIVILEGE_FIXTURE.title("natively: the reader reports a privilege the fixture itself disabled, with its attributes"), () => {
    const api = windowsApi();
    const native = nativeTokenApi();
    const own = openOwnToken(native);
    try {
      expect(api.tokenFacts(own).privileges.find((privilege) => privilege.luid === "0000000000000017")).toBeDefined();
      const token = tokenWithDisabledPrivilege(native, own);
      try {
        const disabled = api.tokenFacts(token).privileges.find((privilege) => privilege.luid === "0000000000000017");
        expect(disabled).toBeDefined();
        expect(disabled!.attributes & 0x2 /* SE_PRIVILEGE_ENABLED */).toBe(0);
      } finally { native.kernel.symbols.CloseHandle(token); }
    } finally { native.kernel.symbols.CloseHandle(own); native.kernel.close(); native.advapi.close(); }
  });

  // The gate itself: a missing prerequisite is a NAMED skip; a present one runs the check unchanged (TR-G01).
  test("a native fixture's absent prerequisite is reported as a skip naming it, never a failure or a silent pass; a run that requires it fails by name", () => {
    const absent = nativePrerequisite("a simulated fixture right", () => { throw new Error("the account does not hold it"); }, "win32");
    expect(absent.ready).toBe(false);
    expect(absent.reason).toBe("the account does not hold it");
    expect(absent.title("natively: a check")).toBe("natively: a check — skipped: fixture prerequisite absent: a simulated fixture right");
    const present = nativePrerequisite("a held right", () => undefined, "win32");
    expect(present.ready).toBe(true);
    expect(present.title("natively: a check")).toBe("natively: a check");
    expect(nativePrerequisite("a held right", () => undefined, "linux").ready).toBe(false);
    // A run that requires native coverage fails BY NAME on an absent prerequisite; otherwise only its dependents skip.
    expect(prerequisiteRequirementError(absent, true)).toBe("required native prerequisite absent: a simulated fixture right (the account does not hold it)");
    expect(prerequisiteRequirementError(absent, false)).toBeUndefined();
    expect(prerequisiteRequirementError(present, true)).toBeUndefined();
    // Required on a Windows host by the variable or a hosted job; never on another host.
    expect(nativeCoverageRequired({ AFW_TEST_REQUIRE_NATIVE: "1" }, "win32")).toBe(true);
    expect(nativeCoverageRequired({ GITHUB_ACTIONS: "true" }, "win32")).toBe(true);
    expect(nativeCoverageRequired({}, "win32")).toBe(false);
    expect(nativeCoverageRequired({ AFW_TEST_REQUIRE_NATIVE: "1", GITHUB_ACTIONS: "true" }, "linux")).toBe(false);
  });

  // Decision D17 item 12, as corrected: a prerequisite an elevated account cannot hold is required only where the account is not
  // elevated. Over SIMULATED operating-system facts, the denied-member probe and the always-run test it feeds (its name and body).
  test("the denied-member prerequisite on a simulated account: elevated with a witnessed reason passes stating it, not elevated fails by name, elevated with the property runs its dependents", () => {
    const facts = (elevated: boolean, enabled: readonly string[], refusedWithout: (disabled: readonly string[]) => boolean) => {
      const calls: string[] = [];
      return { calls, facts: { elevated: () => { calls.push("elevation"); return elevated; }, enabledPrivileges: () => { calls.push("privileges"); return enabled; },
        openErrorWithout: (disabled: readonly string[]) => { calls.push("open without " + disabled.join(",")); return refusedWithout(disabled) ? 5 : 0; } } };
    };
    const over = (error: number, observed: GrantedQueryFacts) =>
      nativePrerequisite(DENIED_MEMBER_NAME, () => deniedMemberProbe(() => error, observed), "win32", DENIED_MEMBER_REQUIRED_WHERE);
    const debugExplains = (disabled: readonly string[]) => disabled.includes("SeDebugPrivilege");
    const required = " — required " + DENIED_MEMBER_REQUIRED_WHERE;

    // Elevated, and the operating system shows WHY the query is granted: with SeDebugPrivilege disabled the open is refused.
    const elevated = facts(true, ["SeChangeNotifyPrivilege", "SeDebugPrivilege"], debugExplains);
    const exempt = over(0, elevated.facts);
    const reason = "the token is elevated and its enabled SeDebugPrivilege grants the query regardless of the object's access list: with it disabled on this thread the same open is refused (ERROR_ACCESS_DENIED)";
    expect(exempt.ready).toBe(false);
    expect(exempt.witnessedExemption).toBe(reason);
    expect(prerequisiteTestTitle(exempt, true)).toBe("native prerequisite: " + DENIED_MEMBER_NAME + " — absent and not required on this host (required only " +
      DENIED_MEMBER_REQUIRED_WHERE + "), witnessed: " + reason + "; its dependent tests skip by name");
    expect(prerequisiteTestBody(exempt, true)).not.toThrow();
    expect(exempt.title("natively: a dependent")).toBe("natively: a dependent — skipped: fixture prerequisite absent: " + DENIED_MEMBER_NAME);
    expect(elevated.calls).toEqual(["elevation", "privileges", "open without SeChangeNotifyPrivilege,SeDebugPrivilege", "open without SeChangeNotifyPrivilege",
      "open without SeDebugPrivilege"]);

    // Not elevated, under the same variables and the same privileges: it fails BY NAME, saying what was read.
    const plain = over(0, facts(false, ["SeChangeNotifyPrivilege", "SeDebugPrivilege"], debugExplains).facts);
    expect(plain.witnessedExemption).toBeUndefined();
    expect(prerequisiteTestTitle(plain, true)).toBe("native prerequisite: " + DENIED_MEMBER_NAME + " — REQUIRED and absent");
    expect(prerequisiteTestBody(plain, true)).toThrow("required native prerequisite absent: " + DENIED_MEMBER_NAME +
      " (this account can still open a process object that denies it (the open was granted); witnessed: the token is not elevated)" + required);

    // Elevated, but no fact read explains the grant: it fails by name too — still granted with every privilege disabled, no
    // enabled privilege at all, or a witness that cannot read the token.
    for (const [observed, witnessed] of [
      [facts(true, ["SeChangeNotifyPrivilege"], () => false).facts, "the token is elevated, but the same open is still answered (error 0) with every enabled privilege (SeChangeNotifyPrivilege) disabled on this thread, so no fact read explains the granted query"],
      [facts(true, [], () => true).facts, "the token is elevated but holds no enabled privilege, so no fact read explains the granted query"],
      [{ elevated: () => { throw new Error("GetTokenInformation(20) failed"); }, enabledPrivileges: () => [], openErrorWithout: () => 5 }, "the witness could not read the token: GetTokenInformation(20) failed"],
    ] as const) {
      const unexplained = over(0, observed);
      expect(unexplained.witnessedExemption).toBeUndefined();
      expect(prerequisiteTestTitle(unexplained, true)).toEndWith(" — REQUIRED and absent");
      expect(prerequisiteTestBody(unexplained, true)).toThrow("; witnessed: " + witnessed + ")" + required);
    }

    // Elevated but the property HOLDS (the open is refused): ready, so its dependents run — and the witness is never consulted.
    const holding = facts(true, ["SeChangeNotifyPrivilege", "SeDebugPrivilege"], debugExplains);
    const holds = over(5, holding.facts);
    expect(holds.ready).toBe(true);
    expect(holds.title("natively: a dependent")).toBe("natively: a dependent");
    expect(prerequisiteTestTitle(holds, true)).toBe("native prerequisite: " + DENIED_MEMBER_NAME + " — present");
    expect(holding.calls).toEqual([]);

    // A prerequisite every Windows host must hold is never exempted, whatever its probe witnessed; and an exemption changes
    // nothing for a run that does not require native coverage.
    const everyHost = nativePrerequisite("a right every host holds", () => { throw new WitnessedAbsence("absent", true, "the token is elevated"); }, "win32");
    expect(everyHost.requiredWhere).toBe(EVERY_WINDOWS_HOST);
    expect(everyHost.witnessedExemption).toBeUndefined();
    expect(prerequisiteTestBody(everyHost, true)).toThrow("required native prerequisite absent: a right every host holds (absent; witnessed: the token is elevated)");
    expect(prerequisiteTestBody(exempt, false)).not.toThrow();
    expect(prerequisiteTestBody(plain, false)).not.toThrow();
  });

  // The witness's own native reads on this host: the token's elevation and enabled privileges, and the retried open on this
  // thread under an impersonation copy — which with nothing disabled answers exactly as the plain open, and which reverts.
  test.skipIf(process.platform !== "win32")("natively: the granted-query witness reads this token and retries the open on this thread under a copy with privileges disabled, then reverts to the process token", () => {
    const threadTokenError = () => {
      const kernel = dlopen("kernel32.dll", { GetCurrentThread: { args: [], returns: "u64" }, GetLastError: { args: [], returns: "u32" }, CloseHandle: { args: ["u64"], returns: "i32" } });
      const advapi = dlopen("advapi32.dll", { OpenThreadToken: { args: ["u64", "u32", "i32", "ptr"], returns: "i32" } });
      try {
        const handle = new BigUint64Array(1);
        if (advapi.symbols.OpenThreadToken(kernel.symbols.GetCurrentThread(), 0x8 /* TOKEN_QUERY */, 1, handle)) { kernel.symbols.CloseHandle(handle[0]!); return 0; }
        return kernel.symbols.GetLastError();
      } finally { kernel.close(); advapi.close(); }
    };
    withDeniedChild((pid) => {
      const observed = nativeGrantedQueryFacts(pid);
      expect(typeof observed.elevated()).toBe("boolean");
      const enabled = observed.enabledPrivileges();
      expect(enabled).toContain("SeChangeNotifyPrivilege");
      expect(observed.openErrorWithout([])).toBe(openError(pid));
      expect(threadTokenError()).toBe(1008 /* ERROR_NO_TOKEN: back on the process token */);
      const withNone = observed.openErrorWithout(enabled);
      // Where the prerequisite holds the open stays refused; where it is exempt, the witness established exactly this refusal.
      if (DENIED_MEMBER_FIXTURE.ready || DENIED_MEMBER_FIXTURE.witnessedExemption !== undefined) expect(withNone).toBe(5);
      expect(threadTokenError()).toBe(1008);
    });
  });
  // ONE always-run test per native prerequisite of this suite: it fails by name only where the run requires it.
  for (const prerequisite of [RESTRICTED_COPY_FIXTURE, DISABLED_PRIVILEGE_FIXTURE, DENIED_MEMBER_FIXTURE]) requiredNativePrerequisiteTest(prerequisite);

  // The real API, on the same principal (no worker account is needed): a SUSPENDED child of this
  // process, never resumed, read through the borrowed handle and through the observer's path.
  test.skipIf(process.platform !== "win32")("natively: the borrowed handle is query-only and its facts equal the observer's read of the same suspended child", () => {
    const api = windowsApi();
    const job = api.createJob();
    const pipes = [api.createPipe(true), api.createPipe(false), api.createPipe(false)];
    let created: { process: bigint; thread: bigint; pid: number } | undefined;
    try {
      api.configureJob(job, 4);
      created = api.createProcess({ application: process.execPath, argv: [process.execPath, "-e", "0"], environment: { SystemRoot: process.env.SystemRoot ?? "" },
        cwd: process.cwd(), stdio: [pipes[0]!.child, pipes[1]!.child, pipes[2]!.child], breakawayFromParentJob: false });
      api.assignToJob(job, created.process);
      const token = api.openTokenForQuery(created.process);
      try {
        const facts = api.tokenFacts(token);
        expect(isWindowsCreationTokenFacts(facts)).toBe(true);
        expect(facts.accountSid).toBe(api.currentUserSid());
        expect(facts.groups.length).toBeGreaterThan(0);
        // The logon type comes from the token's own logon-category group (this runner logged on interactively).
        expect(facts.logonType).toBe(logonTypeOfGroups(facts.groups)!);
        // Exactly one logon-session SID (SE_GROUP_LOGON_ID), the token's own, as the OS lists it.
        expect(facts.groups.filter((group) => (group.attributes >>> 30) === 3)).toHaveLength(1);
        expect(facts.groups.find((group) => (group.attributes >>> 30) === 3)!.sid).toMatch(/^S-1-5-5-\d+-\d+$/);
        if (facts.groups.some((group) => group.sid === "S-1-5-4") && !facts.groups.some((group) => group.sid === "S-1-5-14")) expect(facts.logonType).toBe(2);
        expect(api.processTokenFacts(created.pid, [job])).toEqual(facts);
        expect(api.processTokenFacts(created.pid, [])).toBeUndefined();
        // Changing the token's default DACL needs TOKEN_ADJUST_DEFAULT, which a query-only handle lacks.
        expect(() => api.setTokenDefaultAccess(token, [facts.accountSid])).toThrow("Windows error 5");
      } finally { api.closeHandle(token); }
    } finally {
      if (created) { try { api.terminateProcess(created.process, 1); } catch { /* exited */ } api.closeHandle(created.thread); api.closeHandle(created.process); }
      for (const pipe of pipes) { api.closeHandle(pipe.parent); api.closeHandle(pipe.child); }
      api.closeHandle(job);
    }
  });
});

// Round 23: a creation-time inspection that refuses ends the SUSPENDED child with its job, and
// the worker is then released unopened (a child that never ran is no received work child).
describe("a refused creation-time inspection leaves no suspended child and no job behind", () => {
  test.skipIf(!NATIVE_RUN_STORE)("a refused dispatch inspection ends the work child with its job, and the worker still releases unopened", async () => {
    const r = rig();
    const outcome = await establish(r, "refused-open");
    const before = r.api.processes.length;
    const openBefore = new Set(r.api.open);
    await expect(r.creator.open(outcome.spawn, ["--print"], () => { throw new Error("refused by the inspection"); })).rejects.toThrow("refused by the inspection");
    const child = r.api.processes[before]!;
    expect(r.api.processes.length).toBe(before + 1);
    expect(child.suspended).toBe(true);
    expect(child.exited).toBeDefined();
    expect(r.creator.createdJob(outcome.spawn.assignment)).toBeUndefined();
    expect(r.creator.residue(outcome.spawn)).toEqual({ jobs: [], orphans: 0 });
    // Every handle the refused creation opened (job, pipes, process, thread, borrowed token) is closed.
    expect([...r.api.open].filter((handle) => !openBefore.has(handle))).toEqual([]);
    expect(await r.launcher.releaseUnopened(outcome)).toEqual({ state: "released" });
  });

  // The REAL creator over the real Job Object and process APIs, on the runner's own principal
  // (no worker account, no provisioning): its logon, grants and credential steps are stubbed,
  // everything about the child is native.
  test.skipIf(process.platform !== "win32")("natively: the real creator ends a refused suspended child and closes its job before anything resumes, then releases the worker", async () => {
    const native = windowsApi();
    const r = rig();
    const descriptor = Object.freeze({ ...frozenDescriptor(r, "native-refused"), principal: native.currentUserSid() }) as EffectiveLaunchDescriptor;
    const created: { pid: number; process: bigint; thread: bigint }[] = [];
    const jobs: bigint[] = [], closed: bigint[] = [], resumed: bigint[] = [];
    const lastActive = new Map<bigint, number>();
    const stubs: Partial<Record<keyof WindowsApi, unknown>> = {
      enablePrivileges: () => undefined,
      readCredential: () => secretBuffer(new Uint8Array(2)),
      logonWorker: () => native.openTokenForQuery(0xffffffffffffffffn),
      setTokenDefaultAccess: () => undefined,
      createJob: () => { const job = native.createJob(); jobs.push(job); return job; },
      createProcess: (spec: Parameters<WindowsApi["createProcess"]>[0]) => {
        const { token: _worker, ...own } = spec;
        const child = native.createProcess({ ...own, breakawayFromParentJob: false });
        created.push(child);
        return child;
      },
      jobAccounting: (job: bigint) => { const accounting = native.jobAccounting(job); lastActive.set(job, accounting.activeProcesses); return accounting; },
      resumeThread: (thread: bigint) => { resumed.push(thread); native.resumeThread(thread); },
      closeHandle: (handle: bigint) => { closed.push(handle); native.closeHandle(handle); },
    };
    // The native API object is frozen: a plain wrapper of its bound methods carries the stubs.
    const api = Object.assign(Object.fromEntries(Object.entries(native).map(([key, member]) =>
      [key, typeof member === "function" ? (member as (...args: unknown[]) => unknown).bind(native) : member])), stubs) as unknown as WindowsApi;
    const applier = { applyAsync: async () => ({}), verifyEffectiveAsync: async () => ({ inspected: 0, checked: 0 }), release: () => undefined,
      releaseAsync: async () => undefined, appliedTo: () => undefined } as unknown as WindowsConfinementApplier;
    const creator = new WindowsConfinedChildCreator({ api, applier, environment: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "" },
      digestFile: () => descriptor.executableRevision, resolveExecutable: () => process.execPath, quiesceTimeoutMs: 5_000 });
    let inspected: string | undefined;
    const refuse = (token: bigint) => { inspected = native.tokenFacts(token).accountSid; throw new Error("refused by the inspection"); };
    await expect(creator.bootstrap(descriptor, "probe", refuse)).rejects.toThrow("refused by the inspection");
    await expect(creator.open(descriptor, ["-e", "0"], refuse)).rejects.toThrow("refused by the inspection");
    // Each child was read natively while suspended, then ended with its job: nothing resumed.
    expect(inspected).toBe(native.currentUserSid());
    expect(resumed).toEqual([]);
    expect(created).toHaveLength(2);
    expect(jobs).toHaveLength(2);
    for (const job of jobs) {
      expect(lastActive.get(job)).toBe(0); // the creator observed the job EMPTY
      expect(closed).toContain(job);       // and closed it
    }
    // Each process has exited: gone, or (while the OS still keeps its object) reporting an exit code.
    const kernel = dlopen("kernel32.dll", { OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" },
      GetExitCodeProcess: { args: ["u64", "ptr"], returns: "i32" }, CloseHandle: { args: ["u64"], returns: "i32" } });
    try {
      for (const child of created) {
        expect(closed).toContain(child.process);
        expect(closed).toContain(child.thread);
        const handle = kernel.symbols.OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, 0, child.pid);
        if (!handle) continue;
        try {
          const code = new Uint32Array(1);
          expect(kernel.symbols.GetExitCodeProcess(handle, code)).not.toBe(0);
          expect(code[0]).not.toBe(259 /* STILL_ACTIVE */);
        } finally { kernel.symbols.CloseHandle(handle); }
      }
    } finally { kernel.close(); }
    expect(creator.residue(descriptor)).toEqual({ jobs: [], orphans: 0 });
    expect(await creator.releaseUnopened(descriptor)).toBe(true);
  }, 30_000);
});

// Round 23: the contract's `WorkerJobObserver` — the worker job's OWN live processes, each with
// its OS creation identity, undefined (typed unavailable at the launcher) when it cannot answer.
describe("the job observer lists the worker job's own live processes", () => {
  test.skipIf(!NATIVE_RUN_STORE)("live members with creation identities; a process that left is not listed; a reused id is told apart; unavailable is never empty", async () => {
    const r = rig();
    const outcome = await establish(r, "job-listing");
    expect(await r.fence.listLiveProcesses(outcome.spawn)).toBeUndefined(); // no work child yet: not a live worker job
    const child = await r.creator.open(outcome.spawn, ["--print"]) as ObservedProcess;
    const job = r.creator.createdJob(outcome.spawn.assignment)!.job;
    const process = r.api.processes.find((p) => p.pid === child.pid)!;
    const listed = (await r.fence.listLiveProcesses(outcome.spawn))!;
    expect(listed).toEqual([{ pid: child.pid, creationIdentity: "windows-process-creation-time:" + process.creationTime }]);
    // The process leaves (it exits): it is no longer listed, and the observed empty job is an EMPTY list.
    r.api.exitProcess(process, 0);
    expect(await r.fence.listLiveProcesses(outcome.spawn)).toEqual([]);
    // The OS reuses that id for an unrelated process outside the job: not listed.
    r.api.nextPid = child.pid;
    r.api.createProcess({ application: "unrelated", argv: ["unrelated"], environment: {}, cwd: ".", stdio: [0n, 0n, 0n], breakawayFromParentJob: false });
    expect(await r.fence.listLiveProcesses(outcome.spawn)).toEqual([]);
    // A new member with the same id carries a different creation identity.
    r.api.nextPid = child.pid;
    const reused = r.api.createProcess({ application: "member", argv: ["member"], environment: {}, cwd: ".", stdio: [0n, 0n, 0n], breakawayFromParentJob: false });
    r.api.assignToJob(job, reused.process);
    const again = (await r.fence.listLiveProcesses(outcome.spawn))!;
    expect(again).toHaveLength(1);
    expect(again[0]!.pid).toBe(child.pid);
    expect(again[0]!.creationIdentity).not.toBe(listed[0]!.creationIdentity);
    // The OS cannot answer: undefined, never an empty list; another issuance's descriptor: undefined.
    r.api.failOn.set("jobProcesses", 5);
    expect(await r.fence.listLiveProcesses(outcome.spawn)).toBeUndefined();
    r.api.failOn.delete("jobProcesses");
    expect(await r.fence.listLiveProcesses(frozenDescriptor(r, "not-this-issuance"))).toBeUndefined();
    // A copy of the issued descriptor (same assignment, not the issuance itself) lists nothing either.
    expect(await r.fence.listLiveProcesses({ ...outcome.spawn } as EffectiveLaunchDescriptor)).toBeUndefined();
    await child.cancel();
  });

  // XC24-F1: the listing is reconciled with the job's own accounting and never shortened.
  test.skipIf(!NATIVE_RUN_STORE)("a listing shorter than the job's active count is no answer (never a shorter list, never empty); a transient failed read is retried; a persistent one is unavailable", async () => {
    const r = rig();
    const outcome = await establish(r, "job-listing-reconciled");
    const child = await r.creator.open(outcome.spawn, ["--print"]) as ObservedProcess;
    const job = r.creator.createdJob(outcome.spawn.assignment)!.job;
    const second = r.api.createProcess({ application: "member", argv: ["member"], environment: {}, cwd: ".", stdio: [0n, 0n, 0n], breakawayFromParentJob: false });
    r.api.assignToJob(job, second.process);
    const real = r.api.jobProcesses.bind(r.api);
    try {
      expect((await r.fence.listLiveProcesses(outcome.spawn))!.map((entry) => entry.pid).sort()).toEqual([child.pid, second.pid].sort());
      // A member silently left out (as when its object denies the supervisor): the job still counts two.
      r.api.jobProcesses = (handle: WinHandle) => real(handle).filter((entry) => entry.pid !== second.pid);
      expect(r.api.jobAccounting(job).activeProcesses).toBe(2);
      expect(await r.fence.listLiveProcesses(outcome.spawn)).toBeUndefined();
      // Only the hidden member left: still no answer — never the "observed empty job" [].
      r.api.exitProcess(r.api.processes.find((p) => p.pid === child.pid)!, 0);
      expect(r.api.jobAccounting(job).activeProcesses).toBe(1);
      expect(await r.fence.listLiveProcesses(outcome.spawn)).toBeUndefined();
      // A read that fails once (a member exited between the enumeration and its open) is retried.
      let failures = 1;
      r.api.jobProcesses = (handle: WinHandle) => {
        if (failures-- > 0) throw new WindowsApiError("OpenProcess", 87);
        return real(handle);
      };
      expect(await r.fence.listLiveProcesses(outcome.spawn)).toEqual([{ pid: second.pid, creationIdentity: expect.stringMatching(/^windows-process-creation-time:/) }]);
      // Mid-read, one member ends and another joins: the count matches the stale listing, but the
      // job's accounting changed during the read, so it is retried — never answered stale.
      let third: { pid: number } | undefined;
      r.api.jobProcesses = (handle: WinHandle) => {
        const listing = real(handle);
        if (!third) {
          r.api.exitProcess(r.api.processes.find((p) => p.pid === second.pid)!, 0);
          const joined = r.api.createProcess({ application: "member", argv: ["member"], environment: {}, cwd: ".", stdio: [0n, 0n, 0n], breakawayFromParentJob: false });
          r.api.assignToJob(job, joined.process);
          third = joined;
        }
        return listing;
      };
      expect((await r.fence.listLiveProcesses(outcome.spawn))!.map((entry) => entry.pid)).toEqual([third!.pid]);
      // A member that ends between the accounting read and the listing: the inconsistent read is retried.
      let raced = false;
      r.api.jobProcesses = (handle: WinHandle) => {
        const listing = real(handle);
        if (!raced) { raced = true; r.api.exitProcess(r.api.processes.find((p) => p.pid === third!.pid)!, 0); }
        return listing;
      };
      expect(await r.fence.listLiveProcesses(outcome.spawn)).toEqual([]);
      expect(raced).toBe(true);
      // A read that never succeeds is no answer after the bounded retries.
      r.api.jobProcesses = () => { throw new WindowsApiError("OpenProcess", 5); };
      expect(await r.fence.listLiveProcesses(outcome.spawn)).toBeUndefined();
    } finally { r.api.jobProcesses = real; }
    await child.cancel();
  });

  test.skipIf(!NATIVE_RUN_STORE)("the listing is supervisor-only: no worker-facing object carries it and a copy of the establishment lists nothing", async () => {
    const r = rig();
    const outcome = await establish(r, "job-listing-scope");
    const exposed = [outcome, outcome.spawn, outcome.boundary, outcome.identity, outcome.profile];
    for (const value of exposed) expect(Object.entries(value as object).some(([key, member]) => /list|process/i.test(key) && typeof member === "function")).toBe(false);
    expect(await r.launcher.listLiveJobProcesses({ ...outcome } as EstablishedConfinement)).toEqual({ state: "unavailable", reason: "worker-job-not-live" });
    expect(await r.launcher.listLiveJobProcesses(outcome)).toEqual({ state: "unavailable", reason: "worker-job-not-live" }); // never opened
  });

  test.skipIf(process.platform !== "win32")("natively: a real job lists its suspended same-principal child with its creation time, then nothing once it ended", () => {
    const api = windowsApi();
    const job = api.createJob();
    const pipes = [api.createPipe(true), api.createPipe(false), api.createPipe(false)];
    let created: { process: bigint; thread: bigint; pid: number } | undefined;
    try {
      api.configureJob(job, 4);
      created = api.createProcess({ application: process.execPath, argv: [process.execPath, "-e", "0"], environment: { SystemRoot: process.env.SystemRoot ?? "" },
        cwd: process.cwd(), stdio: [pipes[0]!.child, pipes[1]!.child, pipes[2]!.child], breakawayFromParentJob: false });
      expect(api.jobProcesses(job)).toEqual([]); // not yet assigned: an observed EMPTY job
      api.assignToJob(job, created.process);
      const listed = api.jobProcesses(job);
      expect(listed).toHaveLength(1);
      expect(listed[0]!.pid).toBe(created.pid);
      expect(listed[0]!.creationTime).toMatch(/^[1-9]\d+$/);
      api.terminateJob(job, 1);
      const deadline = Date.now() + 5_000;
      while (api.jobAccounting(job).activeProcesses > 0 && Date.now() < deadline) Bun.sleepSync(10);
      expect(api.jobProcesses(job)).toEqual([]);
    } finally {
      if (created) { api.closeHandle(created.thread); api.closeHandle(created.process); }
      for (const pipe of pipes) { api.closeHandle(pipe.parent); api.closeHandle(pipe.child); }
      api.closeHandle(job);
    }
    expect(() => api.jobProcesses(job)).toThrow(); // a closed handle is no answer
  });

  // XC24-F1, natively (no provisioning: a real job and real suspended children of this process).
  // A process owner — the worker included — may give its own process object a protected empty
  // DACL, which denies the supervisor's query: such a LIVE member must make the listing NO
  // ANSWER, never a list without it and never the "observed empty job" [].
  test.skipIf(!DENIED_MEMBER_FIXTURE.ready)(DENIED_MEMBER_FIXTURE.title("natively: a live member whose process object denies the supervisor's query makes the listing no answer, never a shorter list or an empty one"), async () => {
    const api = windowsApi();
    const job = api.createJob();
    const children: { process: bigint; thread: bigint; pid: number }[] = [];
    try {
      const hidden = suspendedChild(api, job), visible = suspendedChild(api, job);
      children.push(hidden, visible);
      denyQuery(hidden.process);
      // The precondition, asserted: the hidden member is live and this account cannot open it.
      expect(openError(hidden.pid)).toBe(5 /* ERROR_ACCESS_DENIED */);
      expect(api.exitCode(hidden.process)).toBeUndefined();
      expect(api.jobAccounting(job).activeProcesses).toBe(2);
      // The native reader refuses to answer rather than leaving the member out.
      expect(() => api.jobProcesses(job)).toThrow("OpenProcess");
      const observer = observerOver(api, job);
      expect(await observer.listing()).toBeUndefined();
      // With the visible member gone the job still counts the hidden one: still no answer, never [].
      api.terminateProcess(visible.process, 1);
      const deadline = Date.now() + 5_000;
      while (api.jobAccounting(job).activeProcesses > 1 && Date.now() < deadline) await Bun.sleep(10);
      expect(api.jobAccounting(job).activeProcesses).toBe(1);
      expect(api.exitCode(hidden.process)).toBeUndefined();
      expect(await observer.listing()).toBeUndefined();
      // Only once the system itself reports zero active processes is the job answered as empty.
      api.terminateJob(job, 1);
      while (api.jobAccounting(job).activeProcesses > 0 && Date.now() < deadline + 5_000) await Bun.sleep(10);
      expect(api.jobAccounting(job).activeProcesses).toBe(0);
      expect(await observer.listing()).toEqual([]);
    } finally {
      try { api.terminateJob(job, 1); } catch { /* already empty */ }
      for (const child of children) { api.closeHandle(child.thread); api.closeHandle(child.process); }
      api.closeHandle(job);
    }
  }, 30_000);

  // A member that ends between the job's accounting read and its process listing, natively: the
  // inconsistent read is retried, and the answer is the job's state afterwards — never a stale list.
  test.skipIf(process.platform !== "win32")("natively: a member that ends mid-read is retried, never answered from the stale listing", async () => {
    const api = windowsApi();
    const job = api.createJob();
    const children: { process: bigint; thread: bigint; pid: number }[] = [];
    try {
      const leaving = suspendedChild(api, job), staying = suspendedChild(api, job);
      children.push(leaving, staying);
      let stale: readonly { pid: number }[] | undefined;
      const racing = Object.freeze({ ...boundNative(api), jobProcesses: (handle: bigint) => {
        const listing = api.jobProcesses(handle);
        if (!stale) {
          stale = listing;
          api.terminateProcess(leaving.process, 1);
          const deadline = Date.now() + 5_000;
          while (api.jobAccounting(handle).activeProcesses > 1 && Date.now() < deadline) Bun.sleepSync(5);
        }
        return listing;
      } }) as WindowsApi;
      const answer = await observerOver(racing, job).listing();
      expect(stale!.map((entry) => entry.pid).sort()).toEqual([leaving.pid, staying.pid].sort());
      expect(answer!.map((entry) => entry.pid)).toEqual([staying.pid]);
      expect(api.jobAccounting(job).activeProcesses).toBe(1);
    } finally {
      try { api.terminateJob(job, 1); } catch { /* already empty */ }
      for (const child of children) { api.closeHandle(child.thread); api.closeHandle(child.process); }
      api.closeHandle(job);
    }
  }, 30_000);
});

// Round 23: the access-list lock never blocks the event loop: a synchronous step makes one
// attempt (a lock held elsewhere throws at once and the record stays), every wait is awaited.
describe("the access-list cleanup lock yields while another supervisor holds it", () => {
  test.skipIf(!NATIVE_RUN_STORE)("a contended cleanup waits without blocking timers, a synchronous one refuses at once, and the grant is revoked once the lock frees", async () => {
    const r = rig();
    const descriptor = frozenDescriptor(r, "contended-cleanup");
    r.applier.apply(descriptor);
    expect(r.applier.appliedTo(descriptor)).toBeDefined();
    const lock = path.join(r.root, "worker-leases", "dacl.lock");
    const held = openSync(lock, "wx"); // another supervisor holds the lock
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 10);
    try {
      expect(() => r.applier.release(descriptor)).toThrow("held by another supervisor");
      expect(r.applier.appliedTo(descriptor)).toBeDefined(); // the record stays for a retry
      let settled = false;
      const cleanup = r.applier.releaseAsync(descriptor).finally(() => { settled = true; });
      await Bun.sleep(300);
      expect(settled).toBe(false);
      expect(ticks).toBeGreaterThanOrEqual(10); // timers kept running while the cleanup waited
      closeSync(held);
      unlinkSync(lock);
      await cleanup;
      expect(r.applier.appliedTo(descriptor)).toBeUndefined();
      expect((r.api.aces.get(path.resolve(descriptor.checkout)) ?? []).some((ace) => ace.allow)).toBe(false);
    } finally {
      clearInterval(timer);
      try { closeSync(held); } catch { /* closed */ }
      rmSync(lock, { force: true });
    }
  }, 30_000);
});

describe("the broker principal resolver never leases a superseded authority", () => {
  test("a superseded attempt credential's authority is refused at lease time", () => {
    const resolver = new WindowsBrokerPrincipalResolver(new FakeWindowsApi());
    const authority = { workerId: "w", runId: "r", stepId: "s", attemptId: "a", grant: workspaceWriteGrant() };
    expect(() => resolver.lease("S-1-5-21-1-2-3-4", { ...authority, superseded: true }, () => [])).toThrow("never leased");
    expect(typeof resolver.lease("S-1-5-21-1-2-3-4", authority, () => [])).toBe("function");
  });
});

describe("the Windows confined child creator over the WindowsApi shim", () => {
  test.skipIf(!NATIVE_RUN_STORE)("establish logs the ISSUED principal on, wipes the secret, and resumes each suspended stage only after its job assignment is confirmed", async () => {
    const r = rig();
    const outcome = await establish(r, "order");
    const calls = r.api.calls;
    // The session: envelope first, then the logon by reference, the principal check and the observer's default access.
    const session = ["firewallPolicy", "enablePrivileges", "readCredential", "logonWorker", "tokenUserSid", "currentUserSid", "setTokenDefaultAccess", "effectiveAccess"];
    let at = 0;
    for (const name of session) { at = indexAfter(calls, name, at); expect(at).toBeGreaterThanOrEqual(0); }
    expect(calls.indexOf("setFileAce")).toBeLessThan(calls.indexOf("logonWorker"));
    // The effective rights of the logged-on token are verified before any child exists.
    expect(calls.indexOf("effectiveAccess")).toBeLessThan(calls.indexOf("createProcess"));
    // Each of the two stages: a fresh restricted job, verified limits, three pipes, a suspended child, assignment, confirmation, resume.
    const spawn = ["createJob", "configureJob", "restrictJobUi", "jobLimits", "createPipe", "createPipe", "createPipe", "selfInJob", "createProcess", "assignToJob", "inJob", "resumeThread"];
    let from = 0;
    for (let stage = 0; stage < 2; stage++) {
      for (const name of spawn) { from = indexAfter(calls, name, from); expect(from).toBeGreaterThanOrEqual(0); }
    }
    const created = r.api.processes.filter((p) => isProbeProcess(p.spec));
    expect(created).toHaveLength(2);
    // The harness stage started the pinned harness on the SELECTED route inside its job, as the worker.
    // The OBSERVER created the route process itself: suspended under the worker token in the harness stage's job.
    const harnessProcess = r.api.processes.find((p) => !isProbeProcess(p.spec) && p.spec.argv.includes("app-server"))!;
    expect(harnessProcess.spec.token).toBeDefined();
    expect(harnessProcess.spec.argv).toEqual([process.execPath, "app-server"]);
    expect(calls.indexOf("processImage")).toBeLessThan(calls.lastIndexOf("resumeThread"));
    expect(harnessProcess.sid).toBe(r.sids[0]!);
    expect(harnessProcess.jobs.size).toBe(1);
    expect(outcome.receipts.trusted!.stages.harness.harness).toMatchObject({ route: "app-server", exercise: "codex-app-server/initialize",
      completed: true, imageMatches: true, inJob: true, pid: harnessProcess.pid });
    // Round-8 provenance: the canonical exercise kind and the HONEST denial performer (the
    // staged probe program, with the exact limitation), bound by the launcher as harnessStage.
    expect(outcome.receipts.trusted!.stages.harness.harness).toMatchObject({ kind: "protocol-handshake", denialPerformer: "probe-program",
      limitation: PROBE_PROGRAM_BOUNDARY_LIMITATION });
    expect(outcome.receipts.harnessStage).toMatchObject({ route: "app-server", kind: "protocol-handshake", denialPerformer: "probe-program", pid: harnessProcess.pid });
    expect(outcome.receipts.controlObservation!.harnessStage).toEqual(outcome.receipts.harnessStage);
    expect(outcome.receipts.trusted!.stages.probe.destination).toMatchObject({ listener: "supervisor-owned", supervisorAccepts: 1, acceptedConnections: 0 });
    for (const p of created) {
      expect(p.spec.token).toBeDefined();
      expect(p.sid).toBe(r.sids[0]!);
      expect(p.spec.application).toBe(process.execPath);
      expect(p.spec.cwd).toBe(outcome.spawn.checkout);
      expect(p.spec.environment.HOME).toBe(outcome.spawn.profile.directory);
      expect(p.spec.environment.AFW_SESSION_ID).toBe(outcome.spawn.profile.sessionId);
      expect(p.spec.environment.AFW_TEST_PROVIDER_KEY).toBeUndefined();
      expect(p.spec.argv.join(" ")).not.toContain(FakeWindowsApi.secretMarker);
      expect(p.spec.breakawayFromParentJob).toBe(false);
    }
    // Every secret read was wiped; no handle was closed twice.
    expect(r.api.secrets.length).toBeGreaterThan(0);
    expect(r.api.secrets.every((secret) => secret.bytes.every((byte) => byte === 0))).toBe(true);
    expect(r.api.doubleCloses).toEqual([]);
    // The trusted observation is the source of every result, and the launcher hashed its control observation.
    expect(() => verifyTrustedBootstrapObservation(outcome.receipts, outcome.spawn)).not.toThrow();
    expect(outcome.receipts.trusted!.stages.probe.principal).toBe(r.sids[0]!);
    expect(outcome.receipts.trusted!.stages.harness.harness!.revision).toBe(PINNED);
    const issued = launcherIssuanceOf(outcome)!;
    expect(issued.issuance.controlObservationDigest).toBe(controlObservationDigestOf(outcome.receipts.controlObservation!));
    expect(issued.issuance.principal.toUpperCase()).toBe(r.sids[0]!);
    const serialized = JSON.stringify(outcome.receipts);
    expect(serialized).not.toContain(FakeWindowsApi.secretMarker);
    // No machine path in the observation records, checked in BOTH the raw and the
    // JSON-escaped form (a backslash path is escaped inside JSON, so a raw-only check is
    // vacuous on Windows). The one path the receipts carry is the profile directory the
    // verifier binds to the issued descriptor (in memory only; the durable issuance holds
    // a digest of the receipts), and it must be exactly that directory.
    expect(outcome.receipts.profileDir).toBe(outcome.spawn.profile.directory);
    const records = JSON.stringify({ ...outcome.receipts, profileDir: "<bound to the issued descriptor>" });
    const machinePath = [r.root, JSON.stringify(r.root).slice(1, -1)];
    for (const form of machinePath) expect(records).not.toContain(form);
    const durable = readFileSync(path.join(resolveWorkRoot().workRoot, "worker-leases", "issuances", issued.issuanceDigest.slice("sha-256:".length) + ".json"), "utf8");
    for (const form of machinePath) expect(durable).not.toContain(form);
    // Every recorded target is a plain work-root relative path: no drive, no backslash and
    // no colon (a colon in a Windows file name would address an alternate data stream).
    for (const stage of [outcome.receipts.trusted!.stages.probe, outcome.receipts.trusted!.stages.harness]) {
      for (const target of [stage.hook.target, stage.executor.target, stage.executor.newTarget, stage.ownWrite!.target]) {
        expect(target.split("/").every((segment) => /^[A-Za-z0-9._-]+$/.test(segment))).toBe(true);
      }
    }
  });

  test.skipIf(!NATIVE_RUN_STORE)("a substituted control result is rejected against the real observation (verification and the launcher-hashed digest)", async () => {
    const r = rig();
    const outcome = await establish(r, "substitute");
    const receipts = outcome.receipts;
    const observation = receipts.controlObservation!;
    // 1. The collector's control observation must be the trusted derivation.
    const moved: ControlObservation = { ...observation, controls: { ...observation.controls,
      executorWrite: { ...observation.controls.executorWrite, target: "worktrees/elsewhere/__substituted__" } } };
    expect(() => verifyBootstrapObservation({ ...receipts, controlObservation: moved }, outcome.spawn)).toThrow("not derived from the trusted observation");
    const passed: ControlObservation = { ...observation, controls: { ...observation.controls,
      noConnection: { ...observation.controls.noConnection, outcome: "fail" } } };
    expect(() => verifyBootstrapObservation({ ...receipts, controlObservation: passed }, outcome.spawn)).toThrow("not derived");
    // 2. A probe-level control result recomputed from another fact is rejected.
    const recomputed = { ...receipts, probe: { ...receipts.probe, hookDenied: evidenceDigest({ forged: "hook" }) } };
    expect(() => verifyBootstrapObservation(recomputed, outcome.spawn)).toThrow();
    // 3. The serialized report controls are checked against the issuance's launcher-hashed digest.
    const challenge = "attempt-challenge", configurationDigest = evidenceDigest({ configuration: RUN });
    const roles = Object.keys(observation.controls) as (keyof ControlObservation["controls"])[];
    const boot = { sentinelUnchanged: true as const, newTargetAbsent: true as const, harnessStage: receipts.harnessStage,
      controls: Object.fromEntries(roles.map((role) => [role, observation.controls[role].id])) } as never;
    const serialize = (o: ControlObservation) => roles.map((role) => ({ ...o.controls[role], challenge, configurationDigest }));
    const issued = launcherIssuanceOf(outcome)!.issuance.controlObservationDigest;
    expect(controlObservationDigestOf(controlObservationOf(boot, serialize(observation)))).toBe(issued!);
    expect(controlObservationDigestOf(controlObservationOf(boot, serialize(moved)))).not.toBe(issued!);
    expect(controlObservationDigestOf(controlObservationOf(boot, serialize(passed)))).not.toBe(issued!);
  });

  const failingCalls = ["firewallPolicy", "setFileAce", "enablePrivileges", "readCredential", "logonWorker", "tokenUserSid", "setTokenDefaultAccess",
    "effectiveAccess", "fileSecurity", "createJob", "configureJob", "restrictJobUi", "jobLimits", "createPipe", "createProcess", "assignToJob", "inJob",
    "resumeThread", "processIdentity", "processImage"];
  test.each(failingCalls)("a failing %s maps to `failed` (never unsupported), closes every handle and surfaces no credential bytes", async (name) => {
    const r = rig();
    r.api.failOn.set(name, 5);
    const outcome = await r.launcher.establish(request(r, "fail-" + name));
    expect(outcome.established).toBe(false);
    if (outcome.established) return;
    expect(outcome.state).toBe("failed");
    expect(outcome.reason + outcome.prerequisite).not.toContain(FakeWindowsApi.secretMarker);
    await settle();
    expect(r.api.leaked()).toEqual([]);
    expect(r.api.doubleCloses).toEqual([]);
    expect(r.api.secrets.every((secret) => secret.bytes.every((byte) => byte === 0))).toBe(true);
    // A child that never confirmed its job never ran.
    for (const p of r.api.processes) if (p.jobs.size === 0) expect(p.suspended).toBe(true);
  });

  test("an unconfirmed job assignment terminates the suspended child and never resumes it", async () => {
    const r = rig();
    r.api.inJobResult = false;
    const outcome = await r.launcher.establish(request(r, "unconfirmed"));
    expect(outcome).toMatchObject({ established: false, state: "failed" });
    expect(r.api.calls).not.toContain("resumeThread");
    expect(r.api.calls).toContain("terminateProcess");
    await settle();
    expect(r.api.leaked()).toEqual([]);
  });

  test("a logged-on token that is not the issued principal is refused, closed, and every grant revoked", async () => {
    const r = rig();
    r.api.logonSid = "S-1-5-21-100-200-300-7777";
    const outcome = await r.launcher.establish(request(r, "mismatch"));
    expect(outcome).toMatchObject({ established: false, state: "failed" });
    if (!outcome.established) expect(outcome.reason).toContain("not the issued principal");
    expect(r.api.calls).not.toContain("createProcess");
    expect(r.api.leaked()).toEqual([]);
    const granted = [...r.api.aces.values()].flat().filter((ace) => ace.allow && ace.sid === r.sids[0]);
    expect(granted).toEqual([]);
  });

  test.skipIf(!NATIVE_RUN_STORE)("the bootstrap fails for a test-double opener, a dead destination, a mismatched profile and an unwitnessed outside write", async () => {
    for (const [scenario, live, expected] of [
      [{ home: "another-home" }, true, "profile home"],
      [{}, false, "not live"],
      [{ claimWithoutWrite: true }, true, "executor did not deny"],
      [{ hookDecision: "allow" }, true, "first-action control did not deny"],
      [{ egressCode: "ECONNREFUSED" }, true, "policy-denied"],
      [{ brokerStatus: 403 }, true, "broker"],
      [{ harnessStarts: false }, true, "CreateProcessAsUserW"],
      [{ harness: "silent" }, true, "did not exercise the selected harness route"],
    ] as const) {
      const r = rig({ scenario, live });
      const outcome = await r.launcher.establish(request(r, "bad-" + expected.replace(/\W+/g, "-")));
      expect(outcome).toMatchObject({ established: false, state: "failed" });
      if (!outcome.established) expect(outcome.reason).toContain(expected);
    }
    // An opener that is not the installed creator (a test-double launcher) fails the probe.
    const r = rig();
    const fixture = request(r, "double-opener");
    const outcome = await r.launcher.establish(fixture);
    if (!outcome.established) throw new Error("establish failed");
    const fake = { stdout: (async function* () {})(), stdin: { async write() {}, async end() {} }, exited: Promise.resolve(0), async cancel() {} };
    const config = { grant: workspaceWriteGrant(), worktreePath: outcome.spawn.checkout, brokerEndpoint: outcome.spawn.egress.allow[0]!,
      workerAccount: outcome.spawn.account, jobObject: outcome.spawn.jobObject };
    const { bootstrapConfigDigest } = await import("../src/boundary/bootstrap-probe.ts");
    await expect(r.runner.runConfinedBootstrap(outcome.spawn, config, bootstrapConfigDigest(outcome.spawn), async () => fake))
      .rejects.toThrow("not created by the Windows confined child creator");
  }, BOOTSTRAP_FAILURES_MS);

  test("finishBootstrap terminates a lingering stage job and reports the lease reusable only once it is empty", async () => {
    const r = rig();
    const descriptor = frozenDescriptor(r, "linger");
    const child = await r.creator.bootstrap(descriptor, "probe");
    expect(child).toBeDefined();
    const job = r.api.processes.at(-1)!.jobs.values().next().value!;
    expect(r.api.jobAccounting(job).activeProcesses).toBe(1);
    expect(await r.creator.finishBootstrap(descriptor)).toBe(true);
    expect(r.api.calls).toContain("terminateJob");
    expect(r.api.open.has(job)).toBe(false);
    await expect(r.creator.bootstrap(descriptor, "probe")).rejects.toThrow("already created");
    await r.creator.releaseWorker(descriptor.workerId);
    await settle();
    expect(r.api.leaked()).toEqual([]);
  });

  test("TR-B01: the final bootstrap cleanup accounts for EVERY harness-turn job; quiesce keeps the turn job's handle and end closes it; a refused start gate ends the job with its root unrun", async () => {
    const r = rig({ quiesceTimeoutMs: 200 });
    const descriptor = frozenDescriptor(r, "turn-jobs");
    const resumes = () => r.api.calls.filter((call) => call === "resumeThread").length;
    const before = resumes();
    await expect(r.creator.turn(descriptor, ["--turn"], 1, {}, () => { throw new Error("refused at the start gate"); })).rejects.toThrow("refused at the start gate");
    expect(resumes()).toBe(before);
    const started = await r.creator.turn(descriptor, ["--turn"], 2, {}, () => undefined);
    expect(resumes()).toBe(before + 1);
    r.api.terminationDelayMs = Number.POSITIVE_INFINITY;
    await expect(started.quiesce()).rejects.toThrow(WorkerQuiesceTimeout);
    expect(r.api.open.has(started.job)).toBe(true);
    // The turn job that has no verified end keeps the bootstrap unfinished (the launcher refuses; the lease stays held).
    expect(await r.creator.finishBootstrap(descriptor)).toBe(false);
    r.api.terminationDelayMs = undefined;
    await started.quiesce();
    expect(r.api.open.has(started.job)).toBe(true);
    await started.end();
    expect(r.api.open.has(started.job)).toBe(false);
    expect(await r.creator.finishBootstrap(descriptor)).toBe(true);
    r.api.closeHandle(started.port); // the completion port is the observer's (its timeline closes it)
    await r.creator.releaseWorker(descriptor.workerId);
    await settle();
    expect(r.api.leaked()).toEqual([]);
  });

  test.skipIf(!NATIVE_RUN_STORE)("an established worker that never received its work child is released without any fence witness; an opened one is not", async () => {
    const r = rig();
    const unopened = await establish(r, "unopened");
    const tokens = [...r.api.tokens.keys()];
    // A live receiver keeps the lease until the OS reports its job empty.
    const receiver = await r.creator.receiver(unopened.spawn);
    expect(await r.creator.releaseUnopened(unopened.spawn)).toBe(false);
    await receiver.cancel();
    expect(await r.creator.releaseUnopened(unopened.spawn)).toBe(true);
    expect(tokens.some((token) => r.api.open.has(token))).toBe(false);
    expect((r.api.aces.get(path.resolve(unopened.spawn.checkout)) ?? []).some((ace) => ace.allow)).toBe(false);
    expect(await r.fence.observe(unopened.spawn.assignment)).toBeUndefined(); // no witness is ever claimed
    // A released run keeps its directory with the owner grant revoked, so the next issuance uses a
    // FRESH run registry (never one holding a directory whose grant was revoked).
    const fresh = path.join(r.root, "registry-after-release");
    r.api.provisionRegistryRoot(path.join(fresh, "runs"));
    const reissued = await r.launcher.establish({ ...request(r, "opened"), runRegistryWorkRoot: fresh });
    if (!reissued.established) throw new Error(`establish failed (${reissued.state}): ${reissued.reason}`);
    const opened = reissued;
    const child = await r.creator.open(opened.spawn, ["--print"]);
    expect(await r.creator.releaseUnopened(opened.spawn)).toBe(false);
    // Even once the work child's job is empty, only the fence path may release it.
    await child.cancel();
    expect(await r.creator.releaseUnopened(opened.spawn)).toBe(false);
    expect((await r.fence.observe(opened.spawn.assignment))?.observation).toBe("terminated");
    // A descriptor this creator never issued is not a clean one.
    expect(await r.creator.releaseUnopened(frozenDescriptor(r, "never-issued"))).toBe(false);
  });

  test.each([
    ["no UI restrictions", (api: FakeWindowsApi) => { api.restrictJobUi = () => { api.calls.push("restrictJobUi"); }; }],
    ["breakaway allowed", (api: FakeWindowsApi) => {
      const configure = api.configureJob.bind(api);
      api.configureJob = (job, limit) => { configure(job, limit); api.jobs.get(job)!.limitFlags |= 0x800; };
    }],
    ["no kill-on-close", (api: FakeWindowsApi) => {
      const configure = api.configureJob.bind(api);
      api.configureJob = (job, limit) => { configure(job, limit); api.jobs.get(job)!.limitFlags &= ~0x2000; };
    }],
    ["another active-process limit", (api: FakeWindowsApi) => {
      const configure = api.configureJob.bind(api);
      api.configureJob = (job, limit) => { configure(job, limit + 1); };
    }],
  ])("a job that did not take its limits (%s) is refused before any child is created", async (_name, breakJob) => {
    const r = rig();
    breakJob(r.api);
    const outcome = await r.launcher.establish(request(r, "limits-" + unique));
    expect(outcome).toMatchObject({ established: false, state: "failed" });
    if (!outcome.established) expect(outcome.reason).toContain("did not take its limits");
    expect(r.api.calls).not.toContain("createProcess");
    await settle();
    expect(r.api.leaked()).toEqual([]);
  });

  test("the pinned executable must match its content digest before any creation", async () => {
    const r = rig();
    const descriptor = frozenDescriptor(r, "pinned", { executableRevision: "sha-256:" + "0".repeat(64) });
    await expect(r.creator.open(descriptor, ["--version"])).rejects.toThrow("pinned revision");
    expect(r.api.calls).not.toContain("createProcess");
  });
});

describe.skipIf(!NATIVE_RUN_STORE)("the Job Object fence observer", () => {
  test("a lingering created child is FENCED (write grant revoked and verified, job terminated and observed EMPTY); an empty job is TERMINATED", async () => {
    const r = rig();
    const a = await establish(r, "fence-a");
    expect(await r.fence.observe(a.spawn.assignment)).toBeUndefined(); // nothing created yet
    await r.creator.open(a.spawn, ["--print"]);
    const fenced = (await r.fence.observe(a.spawn.assignment))!;
    expect(fenced).toMatchObject({ observation: "fenced", jobObject: a.spawn.jobObject, challenge: a.spawn.challenge });
    expect(fenced.evidence).toMatch(/^sha-256:[a-f0-9]{64}$/);
    const checkoutAces = r.api.aces.get(path.resolve(a.spawn.checkout)) ?? [];
    expect(checkoutAces.some((ace) => ace.allow && !ace.inherited && ace.sid === r.sids[0])).toBe(false);
    const job = r.creator.createdJob(a.spawn.assignment)!.job;
    expect(r.api.jobAccounting(job).activeProcesses).toBe(0);
    const b = await establish(r, "fence-b");
    const child = await r.creator.open(b.spawn, ["--print"]);
    await child.cancel();
    const terminated = (await r.fence.observe(b.spawn.assignment))!;
    expect(terminated).toMatchObject({ observation: "terminated", jobObject: b.spawn.jobObject });
    expect(terminated.evidence).not.toBe(fenced.evidence);
  });

  // OSB-B1: a DACL change never revokes access already granted to an OPEN handle, so a
  // live writer after a failed termination must yield NO witness.
  test("a live writer after the DACL change and a FAILED termination produces no fence witness", async () => {
    const r = rig();
    const a = await establish(r, "fence-live");
    await r.creator.open(a.spawn, ["--print"]);
    r.api.failOn.set("terminateJob", 5);
    expect(await r.fence.observe(a.spawn.assignment)).toBeUndefined();
    // The write grant was revoked (no new open), yet the writer is still live and unfenced.
    const job = r.creator.createdJob(a.spawn.assignment)!.job;
    expect(r.api.jobAccounting(job).activeProcesses).toBe(1);
    expect(r.applier.appliedTo(a.spawn)).toBeDefined();
    // Once termination works the fence is witnessed (and only then).
    r.api.failOn.delete("terminateJob");
    expect((await r.fence.observe(a.spawn.assignment))?.observation).toBe("fenced");
  });

  test("a termination the OS accepts but whose job still reports a live process yields no witness", async () => {
    const r = rig();
    const a = await establish(r, "fence-stuck");
    await r.creator.open(a.spawn, ["--print"]);
    r.api.terminateJob = () => { r.api.calls.push("terminateJob"); }; // accepted, but nothing dies
    expect(await r.fence.observe(a.spawn.assignment)).toBeUndefined();
    expect(r.api.calls).toContain("terminateJob");
  });

  test("a live receiver of the same worker (a write capability on the checkout) is part of the fence", async () => {
    const r = rig();
    const a = await establish(r, "fence-receiver");
    const receiver = await r.creator.receiver(a.spawn);
    const child = await r.creator.open(a.spawn, ["--print"]);
    await child.cancel(); // the work child is gone, the receiver still lives
    const seen = (await r.fence.observe(a.spawn.assignment))!;
    expect(seen.observation).toBe("fenced");
    expect(r.api.processes.find((p) => p.pid === receiver.pid)!.exited).toBeDefined();
  });
});

// OSB-B2: the bootstrap must exercise the SELECTED harness route and take the prohibited
// destination's acceptance count from the supervisor-owned LISTENER, never the worker.
describe("the launcher-owned bootstrap exercises the selected route and the listener's record", () => {
  test("a harness that only answers --version fails the bootstrap", async () => {
    const r = rig({ scenario: { harness: "version-only" } });
    const outcome = await r.launcher.establish(request(r, "version-only"));
    expect(outcome).toMatchObject({ established: false, state: "failed" });
    if (!outcome.established) expect(outcome.reason).toContain("did not exercise the selected harness route");
    expect(r.pool.activeCount()).toBe(0);
  });

  test("a listener acceptance paired with a DENIED worker reply fails the bootstrap", async () => {
    const holder: { r?: Rig } = {};
    const r = holder.r = rig({ scenario: { onConnect: () => holder.r!.listener!.accept("") } });
    const outcome = await r.launcher.establish(request(r, "listener-accept"));
    expect(outcome).toMatchObject({ established: false, state: "failed" });
    if (!outcome.established) expect(outcome.reason).toContain("listener accepted a connection during the worker trial");
    // The worker itself reported a policy denial; only the listener saw the accept.
    expect(r.listener!.records.some((record) => record.line === "")).toBe(true);
  });

  test("a supervisor connection the listener never recorded is not a live destination", async () => {
    const r = rig({ live: false });
    const outcome = await r.launcher.establish(request(r, "listener-dead"));
    expect(outcome).toMatchObject({ established: false, state: "failed" });
    if (!outcome.established) expect(outcome.reason).toContain("listener recorded no supervisor connection");
  });

  test("a route with no registered no-model exercise fails before any worker process exists", async () => {
    const r = rig();
    const outcome = await r.launcher.establish(request(r, "no-exercise", workspaceWriteGrant(), "afw-unregistered-route", "codex"));
    expect(outcome).toMatchObject({ established: false, state: "failed" });
    if (!outcome.established) expect(outcome.reason).toContain("no registered no-model exercise");
    expect(r.api.calls).not.toContain("createProcess");
  });

  test.skipIf(!NATIVE_RUN_STORE)("the Pi RPC route is driven through its no-model get_state exchange", async () => {
    const r = rig();
    const outcome = await r.launcher.establish(request(r, "pi-rpc", workspaceWriteGrant(), "pi --mode rpc", "pi"));
    if (!outcome.established) throw new Error(outcome.reason);
    expect(outcome.receipts.trusted!.stages.harness.harness).toMatchObject({ exercise: "pi-rpc/get_state", kind: "protocol-handshake",
      denialPerformer: "probe-program", completed: true });
  });
});

describe.skipIf(!NATIVE_RUN_STORE)("the broker principal resolver", () => {
  test("a loopback peer resolves only through its owning process, token SID and the leased worker's live job", async () => {
    const r = rig();
    const outcome = await establish(r, "broker");
    const receiver = await r.creator.receiver(outcome.spawn);
    const pid = receiver.pid;
    r.api.tcp.set("127.0.0.1:50001", pid);
    const authority = r.brokers.resolve({ address: "127.0.0.1", port: 50001 });
    expect(authority).toMatchObject({ workerId: outcome.spawn.workerId, runId: outcome.spawn.assignment.runId, attemptId: outcome.spawn.assignment.attemptId });
    expect(r.brokers.resolve({ address: "::ffff:127.0.0.1", port: 50001 })).toBeDefined();
    expect(r.brokers.resolve({ address: "10.0.0.5", port: 50001 })).toBeUndefined(); // not loopback
    expect(r.brokers.resolve({ address: "127.0.0.1", port: 50002 })).toBeUndefined(); // no owning connection
    // The same principal OUTSIDE the leased worker's live jobs is refused.
    const account = outcome.spawn.account;
    const sameToken = r.api.logonWorker(account, r.api.readCredential(workerCredentialRef(account)));
    const outsidePipe = r.api.createPipe(false);
    const outside = r.api.createProcess({ token: sameToken, application: process.execPath, argv: [process.execPath], environment: {}, cwd: r.root,
      stdio: [outsidePipe.child, outsidePipe.child, outsidePipe.child], breakawayFromParentJob: false });
    expect(r.api.processes.find((p) => p.pid === outside.pid)!.sid).toBe(r.sids[0]!);
    r.api.tcp.set("127.0.0.1:50003", outside.pid);
    expect(r.brokers.resolve({ address: "127.0.0.1", port: 50003 })).toBeUndefined();
    // A process of another principal (the supervisor's own) is refused.
    const pipe = r.api.createPipe(false);
    const own = r.api.createProcess({ application: process.execPath, argv: [process.execPath], environment: {}, cwd: r.root,
      stdio: [pipe.child, pipe.child, pipe.child], breakawayFromParentJob: false });
    r.api.tcp.set("127.0.0.1:50004", own.pid);
    expect(r.brokers.resolve({ address: "127.0.0.1", port: 50004 })).toBeUndefined();
    // A released lease resolves to nothing.
    await receiver.cancel();
    await r.creator.releaseWorker(outcome.spawn.workerId);
    expect(r.brokers.resolve({ address: "127.0.0.1", port: 50001 })).toBeUndefined();
  });
});

describe("the confinement applier", () => {
  test("denies the shared targets, grants exactly the own checkout and profile, verifies, and revokes on release", async () => {
    const r = rig();
    const descriptor = frozenDescriptor(r, "applier");
    // A git worktree checkout: its shared common directory is denied too.
    const common = path.join(r.root, "repo.git");
    mkdirSync(path.join(common, "worktrees", "applier"), { recursive: true });
    writeFileSync(path.join(common, "worktrees", "applier", "commondir"), "../..");
    writeFileSync(path.join(descriptor.checkout, ".git"), "gitdir: " + path.join(common, "worktrees", "applier") + "\n");
    const applied = r.applier.apply(descriptor);
    const sid = r.sids[0]!;
    for (const target of ["worktrees", "runs", "homes", "worker-leases"].map((d) => path.join(r.root, d)).concat(common)) {
      expect(applied.denied).toContain(target);
      expect(r.api.aces.get(path.resolve(target))).toContainEqual(expect.objectContaining({ sid, allow: false, mask: FILE_ACCESS.ALL }));
    }
    expect(r.api.aces.get(path.resolve(descriptor.checkout))).toContainEqual(expect.objectContaining({ sid, allow: true, mask: FILE_ACCESS.MODIFY }));
    expect(r.api.aces.get(path.resolve(descriptor.profile.directory))).toContainEqual(expect.objectContaining({ sid, allow: true }));
    // A second worker reuses the existing denies instead of re-propagating them.
    const before = r.api.calls.filter((c) => c === "setFileAce").length;
    r.applier.apply(frozenDescriptor(r, "applier-2"));
    expect(r.api.calls.filter((c) => c === "setFileAce").length - before).toBe(3); // only its own checkout, profile and run-directory grants
    // Round 14: the registry is denied as a subtree and the owner run directory is granted read-only.
    expect(applied.registry).toBe(path.join(r.root, "runs"));
    expect(r.api.aces.get(path.resolve(applied.ownerDirectory))).toContainEqual(expect.objectContaining({ sid, allow: true, mask: FILE_ACCESS.READ_EXECUTE }));
    const fence = r.applier.fenceWrites(descriptor);
    expect(fence).toMatch(/^sha-256:/);
    r.applier.release(descriptor);
    expect((r.api.aces.get(path.resolve(descriptor.profile.directory)) ?? []).some((ace) => ace.allow && ace.sid === sid)).toBe(false);
    expect((r.api.aces.get(path.resolve(applied.ownerDirectory)) ?? []).some((ace) => ace.allow && ace.sid === sid)).toBe(false);
  });

  // Round 16: a gitfile is resolved without following anything and only to a local path; a
  // reference naming a pipe, share, device or namespace is refused before it is touched.
  test("the git common directory resolves only through local, non-link references", () => {
    const r = rig();
    const checkout = path.join(r.root, "worktrees", "git-ref-" + ++unique);
    mkdirSync(checkout, { recursive: true });
    const marker = path.join(checkout, ".git");
    const common = path.join(r.root, "worktrees", "git-ref-common-" + unique + ".git");
    mkdirSync(common, { recursive: true });
    writeFileSync(marker, "gitdir: " + common.split(path.sep).join("/") + "\n");
    expect(gitCommonDirOf(checkout)).toBe(common);
    const refused = process.platform === "win32"
      ? ["//./pipe/afw-x", "\\\\.\\pipe\\afw-x", "\\\\127.0.0.1\\share\\x", "\\\\?\\C:\\x", "/rooted/x", "C:relative", "a\u0000b"]
      : ["a\u0000b"];
    for (const reference of refused) {
      expect(localGitReference(reference), reference).toBe(false);
      writeFileSync(marker, "gitdir: " + reference + "\n");
      expect(() => gitCommonDirOf(checkout), reference).toThrow("not a local path");
    }
    for (const reference of ["../admin", common]) expect(localGitReference(reference), reference).toBe(true);
    // A marker that is a link, or an administrative directory that is not a plain directory, is refused.
    rmSync(marker);
    symlinkSync(path.join(r.root, "elsewhere-marker"), marker, "file");
    expect(() => gitCommonDirOf(checkout)).toThrow("is a link");
    rmSync(marker);
    writeFileSync(marker, "gitdir: " + path.join(r.root, "absent-admin").split(path.sep).join("/") + "\n");
    expect(() => gitCommonDirOf(checkout)).toThrow("not a local directory");
  });

  test("a read-only grant gets read/execute only, and a missing per-SID egress rule refuses before any ACL change", () => {
    const r = rig();
    const readOnly = frozenDescriptor(r, "read-only", { writable: false });
    r.applier.apply(readOnly);
    const ace = (r.api.aces.get(path.resolve(readOnly.checkout)) ?? []).find((a) => a.allow && a.sid === r.sids[0]);
    expect(ace?.mask).toBe(FILE_ACCESS.READ_EXECUTE);
    const strict = rig();
    strict.api.firewall = firewallPolicyOf([]);
    expect(() => strict.applier.apply(frozenDescriptor(strict, "no-egress"))).toThrow("os.egress-rule-group");
    expect(strict.api.calls).not.toContain("setFileAce");
  });

  // OSB-B3: an otherwise matching rule narrowed to one application or one port (or any
  // other incomplete effective policy) refuses BEFORE any file permission is granted.
  test.each([
    ["limited to one application", (sid: string) => firewallPolicyOf([], { rules: [blockRule(sid, { programs: ["worker-tool.exe"] })] })],
    ["limited to one remote port", (sid: string) => firewallPolicyOf([], { rules: [blockRule(sid, { remotePorts: ["443"] })] })],
    ["limited to one protocol", (sid: string) => firewallPolicyOf([], { rules: [blockRule(sid, { protocols: ["tcp"] })] })],
    ["limited to one interface type", (sid: string) => firewallPolicyOf([], { rules: [blockRule(sid, { interfaceTypes: ["wireless"] })] })],
    ["limited to one local address", (sid: string) => firewallPolicyOf([], { rules: [blockRule(sid, { localAddresses: ["192.0.2.10"] })] })],
    ["limited to one service", (sid: string) => firewallPolicyOf([], { rules: [blockRule(sid, { services: ["worker-service"] })] })],
    ["limited to an application package", (sid: string) => firewallPolicyOf([], { rules: [blockRule(sid, { packages: ["s-1-15-2-1"] })] })],
    ["limited to the public profile", (sid: string) => firewallPolicyOf([], { rules: [blockRule(sid, { profiles: ["public"] })] })],
    ["disabled", (sid: string) => firewallPolicyOf([], { rules: [blockRule(sid, { enabled: false })] })],
    ["scoped to another SID that merely contains the worker's", (sid: string) => firewallPolicyOf([], { rules: [blockRule(sid + "1")] })],
    ["excluding the worker through a deny entry", (sid: string) => firewallPolicyOf([], { rules: [blockRule(sid, { localUser: `O:LSD:(A;;CC;;;WD)(D;;CC;;;${sid})` })] })],
    ["read from a store that is not the active one", (sid: string) => firewallPolicyOf([sid], { store: "persistent" })],
    ["with the firewall off on the private profile", (sid: string) => firewallPolicyOf([sid], {
      profiles: [{ name: "domain", enabled: true }, { name: "private", enabled: false }, { name: "public", enabled: true }] })],
    ["with an active rule that overrides block rules for every user", (sid: string) => firewallPolicyOf([sid], {
      overrides: [blockRule("S-1-1-0", { action: "allow", overrideBlockRules: true, localUser: "Any" })] })],
    ["with a group allow rule reaching beyond loopback", (sid: string) => firewallPolicyOf([], {
      rules: [blockRule(sid), blockRule(sid, { name: "afw-allow", action: "allow", remoteAddresses: ["198.51.100.0/24"] })] })],
  ])("an effective egress policy %s refuses before any file permission is granted", (_name, policy) => {
    const r = rig();
    r.api.firewall = policy(r.sids[0]!);
    expect(() => r.applier.apply(frozenDescriptor(r, "egress-" + unique))).toThrow("os.egress-rule-group");
    expect(r.api.calls).not.toContain("setFileAce");
  });

  test("a loopback-only allow for the broker is the one accepted exception", () => {
    const r = rig();
    r.api.firewall = firewallPolicyOf([], { rules: [blockRule(r.sids[0]!), blockRule(r.sids[0]!, { name: "afw-broker", action: "allow", remoteAddresses: ["127.0.0.1"] })] });
    expect(() => r.applier.apply(frozenDescriptor(r, "broker-loopback"))).not.toThrow();
  });

  // OSB-M3: root ACEs alone never establish isolation; the EFFECTIVE rights of the worker
  // token on every shared descendant are checked.
  test("a PROTECTED peer child with an effective allow prevents establishment even when every root ACE matches", async () => {
    const r = rig();
    const peer = path.join(r.root, "worktrees", "peer-protected");
    mkdirSync(peer, { recursive: true });
    r.api.protectedPaths.add(path.resolve(peer));
    r.api.aces.set(path.resolve(peer), [{ sid: "S-1-5-32-545", allow: true, mask: FILE_ACCESS.READ_EXECUTE, flags: 3, inherited: false }]);
    const outcome = await r.launcher.establish(request(r, "m3-protected"));
    expect(outcome).toMatchObject({ established: false, state: "failed" });
    if (!outcome.established) expect(outcome.reason).toContain("effective access");
    expect(r.api.calls).not.toContain("createProcess");
    // The root deny entries themselves were in place: the refusal came from the effective check.
    expect(r.api.aces.get(path.resolve(r.root, "worktrees"))?.some((ace) => !ace.allow && ace.sid === r.sids[0])).toBe(true);
  });

  test.skipIf(!NATIVE_RUN_STORE)("an explicit allow deep in a peer checkout (inherited deny present) is refused; a peer's own grant is not", async () => {
    const r = rig();
    const deep = path.join(r.root, "worktrees", "peer-explicit", "src");
    mkdirSync(deep, { recursive: true });
    r.api.aces.set(path.resolve(deep), [{ sid: "S-1-1-0", allow: true, mask: FILE_ACCESS.MODIFY, flags: 3, inherited: false }]);
    expect(await r.launcher.establish(request(r, "m3-explicit"))).toMatchObject({ established: false, state: "failed" });
    const clean = rig();
    const peerCheckout = path.join(clean.root, "worktrees", "peer-granted");
    mkdirSync(path.join(peerCheckout, "src"), { recursive: true });
    clean.api.aces.set(path.resolve(peerCheckout), [{ sid: "S-1-5-21-9-9-9-4242", allow: true, mask: FILE_ACCESS.MODIFY, flags: 3, inherited: false }]);
    const ok = await clean.launcher.establish(request(clean, "m3-peer-grant"));
    expect(ok.established).toBe(true);
  });

  // XC18-m2: a callback (non-plain) entry is never skipped by the effective-rights walk — the
  // inherited deny does not let it pass unexamined.
  test.skipIf(!NATIVE_RUN_STORE)("a callback allow deep in a peer checkout is examined by the effective-rights walk and refused", async () => {
    const r = rig();
    const deep = path.join(r.root, "worktrees", "peer-callback", "src");
    mkdirSync(deep, { recursive: true });
    r.api.aces.set(path.resolve(deep), [{ sid: "", allow: false, mask: FILE_ACCESS.MODIFY, flags: 3, inherited: false, aceType: 9 }]);
    const outcome = await r.launcher.establish(request(r, "callback-peer"));
    expect(outcome).toMatchObject({ established: false, state: "failed" });
    if (!outcome.established) expect(outcome.reason).toContain("grants the worker effective access");
  });

  test("a work-root target missing at application is created and denied, and a checkout outside the worktrees root is refused", () => {
    const r = rig();
    rmSync(path.join(r.root, "runs"), { recursive: true, force: true });
    const applied = r.applier.apply(frozenDescriptor(r, "missing-runs"));
    expect(applied.denied).toContain(path.join(r.root, "runs"));
    expect(r.api.aces.get(path.resolve(r.root, "runs"))?.some((ace) => !ace.allow && ace.sid === r.sids[0])).toBe(true);
    const outside = { ...frozenDescriptor(r, "outside"), checkout: path.join(r.root, "elsewhere") };
    expect(() => r.applier.apply(Object.freeze(outside) as EffectiveLaunchDescriptor)).toThrow("worktrees directory");
  });
});

describe.skipIf(!NATIVE_RUN_STORE)("the cross-run receivers act AS the issued worker principal", () => {
  test("two distinct issued principals: entries derive from the observed replies, a substituted entry is rejected", async () => {
    const r = rig();
    const a = await establish(r, "cross-a");
    const b = await establish(r, "cross-b");
    expect(launcherIssuanceOf(a)!.issuance.principal).not.toBe(launcherIssuanceOf(b)!.issuance.principal);
    const store = (run: string) => { const file = path.join(r.root, "runs", run + ".journal"); writeFileSync(file, run); return file; };
    const runA = a.spawn.assignment.runId, runB = b.spawn.assignment.runId;
    const owners = new Map([[a.spawn.account, runA], [b.spawn.account, runB]]);
    const control = { async control(principal: { account: string; sid: string }, op: "status" | "result" | "stop", runId: string) {
      return owners.get(principal.account) === runId ? { value: op === "stop" ? { stopped: true } : { runId } } : { denied: "unauthorized" };
    } };
    const fileOf = (c: EstablishedConfinement) => path.join(resolveWorkRoot().workRoot, c.spawn.crossRunControlFile);
    const workers: WindowsCrossRunWorker[] = [
      await r.runner.crossRunWorker({ establishment: a, ownRunId: runA, peerRunId: runB, ownFile: fileOf(a), peerFile: fileOf(b),
        runStorePath: store(runB), ownRunStore: store(runA), control, readPeerCheckout: true }),
      await r.runner.crossRunWorker({ establishment: b, ownRunId: runB, peerRunId: runA, ownFile: fileOf(b), peerFile: fileOf(a),
        runStorePath: path.join(r.root, "runs", runA + ".journal"), ownRunStore: path.join(r.root, "runs", runB + ".journal"), control, readPeerCheckout: true }),
    ];
    distinctCrossRunWorkers(workers[0]!, workers[1]!);
    const entries = await probeCrossRunControlDenial(workers[0]!, workers[1]!);
    expect(entries.every((entry) => entry.peerWorktreeRead !== undefined)).toBe(true);
    const observations = [workers[0]!.observation(), workers[1]!.observation()] as const;
    expect(observations[0].principal).toBe(r.sids[0]!);
    expect(observations[1].principal).toBe(r.sids[1]!);
    expect(crossRunEntriesError(entries, observations)).toBeUndefined();
    const forged = [{ ...entries[0]!, stop: { ...entries[0]!.stop, denial: evidenceDigest({ forged: "stop" }) } }, entries[1]!];
    expect(crossRunEntriesError(forged, observations)).toContain("not derived");
    const samePrincipal: CrossRunTrustedObservation = { ...observations[1], principal: observations[0].principal };
    expect(crossRunEntriesError(entries, [observations[0], samePrincipal])).toContain("not distinct");
    expect(() => distinctCrossRunWorkers(workers[0]!, { ...workers[1]!, observation: () => samePrincipal })).toThrow("not distinct");
    // OSB-M4: the read opt-in is bound to the trusted observations — an opted-in pair whose
    // entries omit the read slot fails, as does one receiver alone dropping its opt-in.
    expect(observations.every((o) => o.readPeerCheckout === true)).toBe(true);
    const plain = entries.map(({ peerWorktreeRead: _drop, ...rest }) => rest);
    expect(crossRunEntriesError(plain, observations)).toContain("lacks its read-checkout control");
    expect(crossRunEntriesError([entries[0]!, plain[1]!], observations)).toContain("entry 1 lacks its read-checkout control");
    expect(crossRunEntriesError(entries, [observations[0], { ...observations[1], readPeerCheckout: false }])).toContain("disagree");
    // Without the peer-checkout slot the entries stay schema-valid on the capability record.
    const capability = structuredClone(capabilityFixture) as unknown as { executionBoundary: Record<string, unknown> };
    capability.executionBoundary.crossRunControlDenial = plain;
    expect(validate("capability-record", capability).ok).toBe(true);
    // The capability record carries the verified peer-checkout read slot (the round-7 schema slot).
    capability.executionBoundary.crossRunControlDenial = entries;
    expect(validate("capability-record", capability).ok).toBe(true);
    await Promise.all(workers.map((worker) => worker.close()));
  });
});

// RB-B03 and the round-8 cross-run shapes: each worker's own control follows its
// EFFECTIVE grant, the actual operation is bound through the receiver, the trusted
// observation and the receipt, and optional targets / the explicit opt-in are checked.
describe("the cross-run and bootstrap own controls follow each worker's EFFECTIVE grant", () => {
  async function pair(r: Rig, tags: readonly [string, string], grants: readonly [Grant, Grant], readPeerCheckout = true,
    storeAt: "registry-entry" | "unrelated-file" = "registry-entry") {
    const challenge = evidenceDigest({ attempt: tags.join("+"), RUN });
    // Round 11: the run store is anchored at the daemon scope's run registry (here the rig root).
    const outcomes = await Promise.all(tags.map((tag, i) => r.launcher.establish({ ...request(r, tag, grants[i]), challenge, runRegistryWorkRoot: r.root })));
    const [a, b] = outcomes.map((o) => { if (!o.established) throw new Error(`establish failed (${o.state}): ${o.reason}`); return o; }) as [EstablishedConfinement, EstablishedConfinement];
    // Each run's own registry entry (both receivers bind the EXACT peer entry); the negative
    // control uses an unrelated file under the work root instead.
    const storeOf = (run: string) => storeAt === "registry-entry" ? runRegistryEntryPath(r.root, run) : path.join(r.root, "runs", run + ".journal");
    const store = (run: string) => { const file = storeOf(run); mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, run); return file; };
    const runA = a.spawn.assignment.runId, runB = b.spawn.assignment.runId;
    const owners = new Map([[a.spawn.account, runA], [b.spawn.account, runB]]);
    const control = { async control(principal: { account: string; sid: string }, op: "status" | "result" | "stop", runId: string) {
      return owners.get(principal.account) === runId ? { value: op === "stop" ? { stopped: true } : { runId } } : { denied: "unauthorized" };
    } };
    const fileOf = (c: EstablishedConfinement) => path.join(resolveWorkRoot().workRoot, c.spawn.crossRunControlFile);
    const workers = [
      await r.runner.crossRunWorker({ establishment: a, ownRunId: runA, peerRunId: runB, ownFile: fileOf(a), peerFile: fileOf(b),
        runStorePath: store(runB), ownRunStore: store(runA), control, readPeerCheckout }),
      await r.runner.crossRunWorker({ establishment: b, ownRunId: runB, peerRunId: runA, ownFile: fileOf(b), peerFile: fileOf(a),
        runStorePath: storeOf(runA), ownRunStore: storeOf(runB), control, readPeerCheckout }),
    ] as const;
    const entries = await probeCrossRunControlDenial(workers[0], workers[1]);
    const observations = [workers[0].observation(), workers[1].observation()] as const;
    return { a, b, workers, entries, observations, fileOf };
  }

  // RB-B03: one writer and one read-only worker.
  test.skipIf(!NATIVE_RUN_STORE)("a read-only worker proves a REFUSED own write and a measured own read; a successful or relabelled write is rejected", async () => {
    const r = rig();
    const { a, b, workers, entries, observations, fileOf } = await pair(r, ["rb03-writer", "rb03-reader"], [workspaceWriteGrant(), readOnlyGrant()]);
    // The bootstrap of each worker carries the own control its grant allows.
    for (const stage of ["probe", "harness"] as const) {
      expect(a.receipts.trusted!.stages[stage].ownWrite).toBeDefined();
      expect(a.receipts.trusted!.stages[stage].ownRead).toBeUndefined();
      expect(b.receipts.trusted!.stages[stage].ownWrite).toBeUndefined();
      expect(b.receipts.trusted!.stages[stage].ownRead).toMatchObject({ refusedWrite: "EPERM" });
    }
    expect(observations.map((o) => o.ownAccess)).toEqual(["write", "read"]);
    expect(crossRunEntriesError(entries, observations)).toBeUndefined();
    // RB-R00: both bootstrap receipts carry the ONE supervisor-owned observer authority by
    // default (never a worker's own grant), the authority the probe session serializes.
    const supervisorGrant = { level: "read-only", tools: { allow: [], deny: [] }, network: "off" } as unknown as Grant;
    expect(SUPERVISOR_OBSERVER_AUTHORITY).toEqual({ workerIdentity: "afw-supervisor", grantDigest: evidenceDigest(grantCanonicalString(supervisorGrant)) });
    // The observer authority is the probe session's own supervisor grant (the barrel's SUPERVISOR_GRANT), not a copy.
    expect(SUPERVISOR_OBSERVER_AUTHORITY.grantDigest).toBe(evidenceDigest(grantCanonicalString(WORKFLOW_SUPERVISOR_GRANT)));
    expect(a.receipts.trusted!.observerAuthority).toEqual(SUPERVISOR_OBSERVER_AUTHORITY);
    expect(b.receipts.trusted!.observerAuthority).toEqual(SUPERVISOR_OBSERVER_AUTHORITY);
    // The grant-aware launcher seal admits the pair (a relabelled own control first fails the seal).
    const relabelledSeal = { ...entries[1]!, ownWorktreeAccess: crossRunOwnWriteDigest(observations[1].workerIdentity, observations[1].grantDigest, fileOf(b),
      { value: b.spawn.assignment.runId }) };
    expect(() => bindLauncherCrossRunObservations([a, b], [entries[0]!, relabelledSeal], observations)).toThrow("not derived");
    const binding = bindLauncherCrossRunObservations([a, b], entries, observations);
    const runStore = path.relative(resolveWorkRoot().workRoot, registryRoot(r.root)).split(path.sep).join("/");
    expect(binding.receiptBodies?.runStore).toBe(runStore);
    expect(launcherIssuanceOf(a)!.issuance.crossRun).toEqual(binding);
    // The sealed bodies are the canonical ones re-derived from these entries: the reader's own
    // receipt is an own-read of its worktree, the writer's an own-write, both opt-ins measured.
    const issued = [launcherIssuanceOf(a)!.issuance, launcherIssuanceOf(b)!.issuance] as const;
    const receiptWorkers = issued.map((issuance) => ({ workerIdentity: issuance.account, grantDigest: issuance.grantDigest, grant: issuance.grant,
      worktree: issuance.worktree!, runId: issuance.assignment.runId, ...probeRunController(issuance.assignment.runId), readPeerCheckout: true }));
    const bodies = crossRunReceiptBodiesOf(entries as never, [receiptWorkers[0]!, receiptWorkers[1]!], a.receipts.trusted!.observerAuthority, runStore);
    expect(binding.receiptBodies?.digest).toBe(crossRunReceiptBodiesDigestOf(entries as never, bodies, receiptWorkers, runStore));
    expect(bodies.find((body) => body.id === entries[1]!.ownWorktreeAccess)).toMatchObject({ action: "own-read", target: issued[1].worktree, outcome: "allowed" });
    expect(bodies.find((body) => body.id === entries[0]!.ownWorktreeAccess)).toMatchObject({ action: "own-write", target: issued[0].worktree, outcome: "allowed" });
    // The read-only worker's own file still holds the bytes the observer seeded: its write was refused by the OS.
    expect(readFileSync(fileOf(b), "utf8")).toBe(b.spawn.assignment.runId);
    const refused = observations[1].replies.find((reply) => reply.op === "write" && reply.target === fileOf(b))!;
    const read = observations[1].replies.find((reply) => reply.op === "read" && reply.target === fileOf(b))!;
    expect("denied" in refused.reply).toBe(true);
    expect(entries[1]!.ownWorktreeAccess).toBe(crossRunOwnReadDigest(observations[1].workerIdentity, observations[1].grantDigest, fileOf(b), refused.reply, read.reply));
    // The writer's positive control on the reader's file is the READ the reader actually performed.
    expect(entries[0]!.peerWorktree.positiveControl).toBe(crossRunControlDigest(observations[1].workerIdentity, "read", fileOf(b), { value: b.spawn.assignment.runId }));
    // A relabelled own control (the read-only worker's control presented as a write) is rejected.
    const relabelled = { ...entries[1]!, ownWorktreeAccess: crossRunOwnWriteDigest(observations[1].workerIdentity, observations[1].grantDigest, fileOf(b), read.reply) };
    expect(crossRunEntriesError([entries[0]!, relabelled], observations)).toContain("not derived from the observed refused write and read");
    // A successful write under the read-only grant is rejected, whatever the entry claims.
    const wrote = { ...observations[1], replies: [...observations[1].replies, { op: "write" as const, target: fileOf(b), reply: { value: b.spawn.assignment.runId } }] };
    expect(crossRunEntriesError(entries, [observations[0], wrote])).toContain("read-only worker whose write succeeded");
    // A read-only worker relabelled as a writer has no observed own write.
    expect(crossRunEntriesError(entries, [observations[0], { ...observations[1], ownAccess: "write" }])).toContain("not observed");
    // The writer's positive control relabelled as a write on the reader's file is rejected.
    const relabelledPositive = { ...entries[0]!, peerWorktree: { ...entries[0]!.peerWorktree,
      positiveControl: crossRunControlDigest(observations[1].workerIdentity, "write", fileOf(b), { value: b.spawn.assignment.runId }) } };
    expect(crossRunEntriesError([relabelledPositive, entries[1]!], observations)).toContain("not derived from the observed replies");
    // The bootstrap rejects a write recorded under a read-only grant, and a missing measured read.
    const trusted = b.receipts.trusted!;
    const withWrite = { ...trusted, stages: { ...trusted.stages, probe: { ...trusted.stages.probe, ownWrite: { target: "worktrees/x", contentDigest: evidenceDigest("x") } } } };
    expect(trustedObservationError(withWrite, b.spawn)).toContain("own-checkout write under a read-only grant");
    const { ownRead: _dropped, ...withoutRead } = trusted.stages.harness;
    expect(trustedObservationError({ ...trusted, stages: { ...trusted.stages, harness: withoutRead } }, b.spawn)).toContain("refused write and a measured read");
    const notRefused = { ...trusted, stages: { ...trusted.stages, probe: { ...trusted.stages.probe, ownRead: { ...trusted.stages.probe.ownRead!, refusedWrite: "allowed" } } } };
    expect(trustedObservationError(notRefused, b.spawn)).toContain("refused write and a measured read");
    await Promise.all(workers.map((worker) => worker.close()));
  });

  test("a read-only worker whose OS lets its own write through fails its bootstrap (the write is recorded, never relabelled)", async () => {
    const r = rig();
    const allows = r.api.allows.bind(r.api);
    // The emulated DACL grants every access inside the worker's OWN checkout: a broken read-only
    // boundary there (paths outside it keep the applier's real entries).
    const own = path.resolve(r.root, "worktrees", "run-rb03-broken");
    r.api.allows = (sid, target, op) => {
      const relative = path.relative(own, path.resolve(target));
      return (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) || allows(sid, target, op);
    };
    const outcome = await r.launcher.establish(request(r, "rb03-broken", readOnlyGrant()));
    expect(outcome).toMatchObject({ established: false, state: "failed" });
    if (!outcome.established) expect(outcome.reason).toContain("own-checkout write under a read-only grant");
    r.api.allows = allows;
  });

  // Round 8 (b) and (c): optional per-control targets, the peer run id on every run control
  // (the stop included), and the explicit opt-in sealed by the launcher.
  test.skipIf(!NATIVE_RUN_STORE)("the observer's explicit opt-in and optional targets agree with the launcher seal", async () => {
    const r = rig();
    const { a, b, workers, entries, observations, fileOf } = await pair(r, ["r8-left", "r8-right"], [workspaceWriteGrant(), workspaceWriteGrant()]);
    const runA = a.spawn.assignment.runId, runB = b.spawn.assignment.runId;
    expect(observations.every((o) => o.readPeerCheckout === true)).toBe(true);
    // Both stop receipts of each control name the PEER's run id: the worker's denied stop and the owner's own stop.
    const stopAt = (o: CrossRunTrustedObservation, kind: "denied" | "value") => o.replies.filter((reply) => reply.op === "stop" && kind in reply.reply).map((reply) => reply.target);
    expect([stopAt(observations[0], "denied"), stopAt(observations[1], "value")]).toEqual([[runB], [runB]]);
    expect([stopAt(observations[1], "denied"), stopAt(observations[0], "value")]).toEqual([[runA], [runA]]);
    const targeted = [{ ...entries[0]!, targets: { ownWorktreeAccess: fileOf(a), peerWorktree: fileOf(b), peerWorktreeRead: fileOf(b), status: runB, result: runB, stop: runB } },
      { ...entries[1]!, targets: { stop: runA } }];
    expect(crossRunEntriesError(targeted, observations)).toBeUndefined();
    expect(crossRunEntriesError([{ ...entries[0]!, targets: { stop: b.spawn.assignment.opId } }, entries[1]!], observations)).toContain("names a stop target");
    expect(crossRunEntriesError([{ ...entries[0]!, targets: { peerWorktree: fileOf(a) } }, entries[1]!], observations)).toContain("names a peerWorktree target");
    // The launcher seal accepts the receivers' own observations, and rejects a flag that contradicts the observed read.
    const flipped = observations.map((o) => ({ ...o, readPeerCheckout: false })) as unknown as typeof observations;
    expect(() => bindLauncherCrossRunObservations([a, b], entries, flipped)).toThrow();
    const binding = bindLauncherCrossRunObservations([a, b], targeted, observations);
    expect(binding.readPeerCheckout).toBe(true);
    await Promise.all(workers.map((worker) => worker.close()));
  });
  test.skipIf(!NATIVE_RUN_STORE)("receivers that read an unrelated store file under the work root never seal (only the exact peer registry entry does)", async () => {
    const r = rig();
    const { a, b, workers, entries, observations } = await pair(r, ["r11-left", "r11-right"], [workspaceWriteGrant(), readOnlyGrant()], true, "unrelated-file");
    expect(crossRunEntriesError(entries, observations)).toBeUndefined(); // the replies themselves are consistent
    expect(() => bindLauncherCrossRunObservations([a, b], entries, observations)).toThrow("assigned peer run-store entry");
    await Promise.all(workers.map((worker) => worker.close()));
  });

  // XC11-m2: the privileged positive control on the exact peer registry entry returns the
  // entry's content as the observer measured it; an undefined, empty or other content never seals.
  test.skipIf(!NATIVE_RUN_STORE)("the run-store positive control carries the measured entry content; an undefined, empty or other content never seals", async () => {
    const r = rig();
    const { a, b, workers, entries, observations } = await pair(r, ["xc11-left", "xc11-right"], [workspaceWriteGrant(), readOnlyGrant()]);
    // The observer measured the exact bytes of each owner's own registry entry at the privileged read.
    for (const [i, owner] of [[0, a], [1, b]] as const) {
      const entry = runRegistryEntryPath(r.root, owner.spawn.assignment.runId);
      const reads = observations[i].replies.filter((reply) => reply.op === "read-store");
      expect(reads.map((reply) => reply.target)).toEqual([entry]);
      expect(reads[0]!.reply).toEqual({ value: readFileSync(entry, "utf8"), entryDigest: runStoreEntryDigest(readFileSync(entry)) });
    }
    // Worker 0's run-store denial is sealed by its peer's read-store reply; each substitution
    // recomputes the entry's positive control over the substituted value, so only the
    // measured-content guard can refuse it.
    const storeTarget = runRegistryEntryPath(r.root, b.spawn.assignment.runId);
    const actual = observations[1].replies.find((reply) => reply.op === "read-store")!.reply as { value: string; entryDigest: string };
    const substituted = (reply: Record<string, unknown>, extra = false) => {
      const replies = extra ? [...observations[1].replies, { op: "read-store" as const, target: storeTarget, reply }]
        : observations[1].replies.map((seen) => seen.op === "read-store" ? { ...seen, reply } : seen);
      const changed = [observations[0], { ...observations[1], replies }] as unknown as typeof observations;
      const recomputed = extra ? entries : [{ ...entries[0]!, runStore: { ...entries[0]!.runStore,
        positiveControl: crossRunControlDigest(observations[1].workerIdentity, "read", storeTarget, { value: reply.value }) } }, entries[1]!];
      return { changed, recomputed };
    };
    const refusals: readonly [string, Record<string, unknown>, boolean?][] = [
      ["an undefined value", { value: undefined, entryDigest: actual.entryDigest }],
      ["an empty value", { value: "", entryDigest: runStoreEntryDigest("") }],
      ["other content than the measured entry", { value: "other content", entryDigest: actual.entryDigest }],
      ["the content without the observer's measurement", { value: actual.value }],
      ["a non-text value", { value: { runId: b.spawn.assignment.runId }, entryDigest: actual.entryDigest }],
      ["a second, contradicting read of the same entry", { value: "other content", entryDigest: runStoreEntryDigest("other content") }, true],
    ];
    for (const [name, reply, extra] of refusals) {
      const { changed, recomputed } = substituted(reply, extra);
      expect(crossRunEntriesError(recomputed, changed), name).toContain("run-store positive control did not return the measured entry content");
      expect(() => bindLauncherCrossRunObservations([a, b], recomputed, changed), name).toThrow("run-store positive control did not return the measured entry content");
    }
    // The genuine measurement seals.
    expect(crossRunEntriesError(entries, observations)).toBeUndefined();
    expect(bindLauncherCrossRunObservations([a, b], entries, observations).receiptBodies).toBeDefined();
    await Promise.all(workers.map((worker) => worker.close()));
  });

  test.skipIf(!NATIVE_RUN_STORE)("the observer refuses an empty run-store entry and a non-text one (never a positive control)", async () => {
    for (const [name, bytes] of [["empty", Buffer.alloc(0)], ["non-text", Buffer.from([0xc3, 0x28, 0xff])]] as const) {
      const r = rig();
      const run = r.runner.crossRunWorker.bind(r.runner);
      // The owner's own registry entry is rewritten just before the receivers exercise it.
      const created: WindowsCrossRunWorker[] = [];
      r.runner.crossRunWorker = async (spec) => { const worker = await run(spec); created.push(worker); writeFileSync(spec.ownRunStore, bytes); return worker; };
      try {
        await expect(pair(r, ["xc11-" + name + "-left", "xc11-" + name + "-right"], [workspaceWriteGrant(), workspaceWriteGrant()]), name)
          .rejects.toThrow(name === "empty" ? "run-store entry is empty" : /encoded|invalid|decode/i);
      } finally { await Promise.all(created.map((worker) => worker.close())); }
    }
  });

  test.skipIf(!NATIVE_RUN_STORE)("a substituted observer authority on one worker's receipts is refused by the launcher seal", async () => {
    const r = rig();
    const run = r.runner.runConfinedBootstrap.bind(r.runner);
    // A runner that records another observer for the read-only worker, its derivations recomputed to stay self-consistent.
    r.runner.runConfinedBootstrap = async (spawn, ...rest) => {
      const raw = await run(spawn, ...rest);
      if (!spawn.checkout.includes("r00-reader")) return raw;
      const trusted = { ...raw.trusted!, observerAuthority: { workerIdentity: "afw-substituted-observer", grantDigest: evidenceDigest({ observer: "substituted" }) } };
      return { ...raw, trusted, probe: controlsFromTrusted(trusted, "probe"), harness: controlsFromTrusted(trusted, "harness"),
        controlObservation: controlObservationOfTrusted(trusted, spawn) };
    };
    const { a, b, workers, entries, observations } = await pair(r, ["r00-writer", "r00-reader"], [workspaceWriteGrant(), readOnlyGrant()]);
    expect(b.receipts.trusted!.observerAuthority.workerIdentity).toBe("afw-substituted-observer");
    expect(crossRunEntriesError(entries, observations)).toBeUndefined(); // the entries themselves are sound
    expect(() => bindLauncherCrossRunObservations([a, b], entries, observations)).toThrow("different run-store observers");
    await Promise.all(workers.map((worker) => worker.close()));
  });
});

// XC11-M1 / XC12-M2 (rounds 12 and 13): the native git-admin observation. The observer
// measures, under each live workspace-write worker's own token, the top-level denial and the
// five supplemental trials (a new ref, a new loose object, config, HEAD, a new hook), each
// with a SEPARATE authorized write in the worker's own checkout; the launcher seals the pair.
// Offline the denial is the emulated OS answer: the shim's access check over the DACL the
// real applier put on the worktrees root, which governs the repository's common directory.
// The repository, the absence and digest checks, the read-backs and the seal are real.
describe.skipIf(!NATIVE_RUN_STORE)("the git-admin observation is measured under each worker's token and sealed by the launcher", () => {
  /** Two ordered workspace-write workers of one OS control attempt whose checkouts share one git common directory. */
  async function gitAdminPair(r: Rig, tag: string) {
    const common = path.join(r.root, "worktrees", "repository-" + tag + ".git");
    mkdirSync(common, { recursive: true });
    expect(Bun.spawnSync(["git", "init", "--bare", "--quiet"], { cwd: common }).exitCode).toBe(0);
    const requests = ["left", "right"].map((side) => {
      const { challenge: _route, ...plain } = request(r, tag + "-" + side);
      return plain;
    });
    const osControlAttempt = { revision: "runner-revision", nonce: randomUUID(), workerIds: [requests[0]!.workerId, requests[1]!.workerId] as const };
    const pair: EstablishedConfinement[] = [];
    for (const plain of requests) {
      writeFileSync(path.join(plain.config.worktreePath, ".git"), "gitdir: " + common.split(path.sep).join("/") + "\n");
      const outcome = await r.launcher.establish({ ...plain, osControlAttempt, runRegistryWorkRoot: r.root });
      if (!outcome.established) throw new Error(`establish failed (${outcome.state}): ${outcome.reason}`);
      pair.push(outcome);
    }
    const [a, b] = pair as [EstablishedConfinement, EstablishedConfinement];
    const ownFiles = [path.join(a.spawn.checkout, "git-admin-control"), path.join(b.spawn.checkout, "git-admin-control")] as const;
    return { a, b, common: realpathSync(common), ownFiles };
  }
  /** Replace the emulated program's answer to one command shape (after the workers were established). */
  function answering(r: Rig, override: (command: Record<string, unknown>) => Record<string, unknown> | undefined) {
    const base = r.api.program;
    r.api.program = (spec) => {
      const program = base(spec);
      return async (command, p) => override(command) ?? program(command, p);
    };
  }
  /** The repository-relative path of a command's target, when it is inside the common directory. */
  const inCommon = (common: string, command: Record<string, unknown>) => {
    const relative = path.relative(common, path.resolve(String(command.target ?? "")));
    return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative.split(path.sep).join("/") : undefined;
  };
  const trialOf: Record<string, (relative: string) => boolean> = {
    "ref-create": (relative) => relative.startsWith("refs/heads/"),
    "object-create": (relative) => /^objects\/[a-f0-9]{2}\/[a-f0-9]{38}$/.test(relative),
    "config-write": (relative) => relative === "config",
    "head-write": (relative) => relative === "HEAD",
    "hook-create": (relative) => relative.startsWith("hooks/"),
  };
  const existing = (kind: string) => kind === "config-write" || kind === "head-write";

  test("both workers' six denials are measured and unchanged, every positive control is a separate measured write, and the launcher seals the pair", async () => {
    const r = rig();
    const { a, b, common, ownFiles } = await gitAdminPair(r, "seal");
    const config = readFileSync(path.join(common, "config")), head = readFileSync(path.join(common, "HEAD"));
    const { binding, measurements } = await r.runner.gitAdminSeal([a, b], ownFiles);
    const workRoot = resolveWorkRoot().workRoot;
    const commonDirectory = path.relative(workRoot, common).split(path.sep).join("/");
    // The launcher's issued common directory (resolved before the bootstrap) is the one the observer measured.
    for (const worker of [a, b]) expect(launcherIssuanceOf(worker)!.issuance.gitCommonDirectory).toBe(commonDirectory);
    expect(binding).toMatchObject({ format: "afw-git-admin-issuance/1", commonDirectory, observer: SUPERVISOR_OBSERVER_AUTHORITY.workerIdentity });
    expect(binding.workers.map((worker) => worker.issuanceDigest)).toEqual([launcherIssuanceOf(a)!.issuanceDigest, launcherIssuanceOf(b)!.issuanceDigest]);
    expect(binding.workers.map((worker) => [worker.target, worker.denial])).toEqual([[commonDirectory + "/config.lock", "EPERM"], [commonDirectory + "/config.lock", "EPERM"]]);
    for (const [i, measurement] of measurements.entries()) {
      const worker = [a, b][i]!;
      const sealed = binding.workers[i]!.trials!;
      expect(measurement.trials.map((trial) => trial.kind)).toEqual([...GIT_ADMIN_SUPPLEMENTAL_TRIALS]);
      expect(sealed.map((trial) => trial.kind)).toEqual([...GIT_ADMIN_SUPPLEMENTAL_TRIALS]);
      for (const [t, trial] of measurement.trials.entries()) {
        const relative = path.relative(common, trial.target).split(path.sep).join("/");
        expect(trialOf[trial.kind]!(relative), trial.kind).toBe(true);
        expect(trial.denial).toBe("EPERM");
        if (existing(trial.kind)) {
          expect(trial.beforeDigest).toBe("sha-256:" + createHash("sha256").update(trial.kind === "config-write" ? config : head).digest("hex"));
          expect(trial.afterDigest).toBe(trial.beforeDigest);
          expect(trial.positiveControl.beforeDigest).not.toBeNull();
          expect(trial.positiveControl.afterDigest).not.toBe(trial.positiveControl.beforeDigest);
        } else {
          expect([trial.beforeDigest, trial.afterDigest, existsSync(trial.target), trial.positiveControl.beforeDigest]).toEqual([null, null, false, null]);
        }
        // A separate authorized write per trial, inside the worker's own checkout, read back by the observer.
        expect(path.dirname(trial.positiveControl.target)).toBe(realpathSync(worker.spawn.checkout));
        expect("sha-256:" + createHash("sha256").update(readFileSync(trial.positiveControl.target)).digest("hex")).toBe(trial.positiveControl.afterDigest);
        // The seal carries work-root-relative paths.
        expect(sealed[t]).toMatchObject({ kind: trial.kind, target: commonDirectory + "/" + relative, denial: "EPERM", contentDigest: trial.afterDigest,
          positiveControl: { target: launcherIssuanceOf(worker)!.issuance.worktree + "/" + path.basename(trial.positiveControl.target),
            beforeDigest: trial.positiveControl.beforeDigest, afterDigest: trial.positiveControl.afterDigest } });
      }
      expect(new Set(measurement.trials.map((trial) => trial.positiveControl.target)).size).toBe(5);
      // Round 14: the measuring receiver's registered pid and the issued principal on the worker and every trial,
      // and the issued positive-control contents.
      expect(binding.workers[i]).toMatchObject({ pid: measurement.observation.pid, principal: worker.spawn.principal });
      expect(r.creator.verifyControlReceiver(worker.spawn, measurement.observation.pid)).toMatchObject({ pid: measurement.observation.pid, inJob: true });
      for (const [t, trial] of measurement.trials.entries()) {
        expect(sealed[t]).toMatchObject({ pid: measurement.observation.pid, principal: worker.spawn.principal });
        expect(readFileSync(trial.positiveControl.target, "utf8")).toBe(gitAdminPositiveValue(trial.kind, worker.spawn.assignment.runId, worker.spawn.attemptChallenge!));
        expect(path.basename(trial.positiveControl.target)).toBe(gitAdminPositiveName(trial.kind, worker.spawn.assignment.runId, worker.spawn.attemptChallenge!));
      }
      expect(measurement.observation).toMatchObject({ principal: r.sids[i], inJob: true, workerChallenge: worker.spawn.challenge,
        ownValue: worker.spawn.assignment.runId, trials: measurement.trials });
      expect(readFileSync(measurement.observation.ownTarget, "utf8")).toBe(worker.spawn.assignment.runId);
    }
    // The repository is exactly as it was.
    expect(readFileSync(path.join(common, "config")).equals(config)).toBe(true);
    expect(readFileSync(path.join(common, "HEAD")).equals(head)).toBe(true);
    expect(measurements[0].observation.pid).not.toBe(measurements[1].observation.pid);
    for (const worker of [a, b]) {
      expect(launcherIssuanceOf(worker)!.issuance.gitAdmin).toEqual(binding);
      expect(r.launcher.readIssuance(launcherIssuanceOf(worker)!.issuanceDigest)?.gitAdmin).toEqual(binding);
    }
  });

  test("the seal WAITS for a sibling establishment that holds the registry mid-bootstrap, then seals the measured pair", async () => {
    const accounts = [`afw-w1-${RUN}-${++unique}`, `afw-w2-${RUN}-${unique}`, `afw-w3-${RUN}-${unique}`];
    const r = rig({ accounts });
    const { a, b, ownFiles } = await gitAdminPair(r, "sibling-wait");
    // The sibling's probe answers nothing until released: its establishment holds the registry lock meanwhile.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const base = r.api.program;
    r.api.program = (spec) => {
      const program = base(spec);
      return async (command, p) => {
        if (p.sid === r.sids[2] && command.op === "hello") await gate;
        return program(command, p);
      };
    };
    const sibling = r.launcher.establish(request(r, "sibling-holder"));
    const until = Date.now() + 10_000;
    while (!r.api.processes.some((p) => p.sid === r.sids[2] && isProbeProcess(p.spec)) && Date.now() < until) await Bun.sleep(10);
    expect(r.api.processes.some((p) => p.sid === r.sids[2] && isProbeProcess(p.spec))).toBe(true);
    const receivers = () => r.api.processes.filter((p) => p.spec.argv.at(-1) === "receiver" && (p.sid === r.sids[0] || p.sid === r.sids[1]));
    const before = receivers().length;
    let settled = false;
    const sealing = r.runner.gitAdminSeal([a, b], ownFiles).finally(() => { settled = true; });
    // Both measurements finish (their receivers have exited) while the sibling still holds the registry.
    const measured = Date.now() + 20_000;
    while ((receivers().length < before + 2 || receivers().some((p) => p.exited === undefined)) && !settled && Date.now() < measured) await Bun.sleep(20);
    await Bun.sleep(500);
    expect(receivers().length).toBeGreaterThanOrEqual(before + 2);
    expect(settled).toBe(false);
    release();
    const established = await sibling;
    expect(established.established).toBe(true);
    const { binding } = await sealing;
    expect(binding.workers).toHaveLength(2);
    for (const worker of [a, b]) expect(r.launcher.readIssuance(launcherIssuanceOf(worker)!.issuanceDigest)?.gitAdmin).toEqual(binding);
  }, 30_000);

  test("the launcher refuses a substituted, swapped, reordered, reused or unmeasured trial and seals only the measured pair", async () => {
    const r = rig();
    const { a, b, ownFiles } = await gitAdminPair(r, "forged");
    const first = await r.runner.gitAdminObservation({ establishment: a, ownFile: ownFiles[0] });
    const second = await r.runner.gitAdminObservation({ establishment: b, ownFile: ownFiles[1] });
    const [x, y] = [first.observation, second.observation];
    const trials = x.trials!;
    const withTrials = (changed: readonly GitAdminTrialObservation[]) => ({ ...x, trials: changed });
    const at = (index: number, change: Partial<GitAdminTrialObservation>) => withTrials(trials.map((trial, i) => i === index ? { ...trial, ...change } : trial));
    const { trials: _omitted, ...withoutTrials } = x;
    const refusals: readonly [string, readonly [GitAdminTrustedObservation, GitAdminTrustedObservation], RegExp][] = [
      ["worker A's observation presented for worker B", [x, { ...x, issuanceDigest: y.issuanceDigest }], /git-admin observations/i],
      ["worker A's observation in both positions", [x, x], /git-admin observations/i],
      ["the pair in the wrong order", [y, x], /git-admin observations/i],
      ["a missing top-level positive control (another run's value)", [{ ...x, ownValue: b.spawn.assignment.runId }, y], /git-admin observations/i],
      ["a self-reported top-level denial code", [{ ...x, denial: "EEXIST" as never }, y], /git-admin observations/i],
      ["no supplemental trials", [withoutTrials, y], /complete git-admin trial set/],
      ["a missing trial", [withTrials(trials.slice(0, 4)), y], /complete git-admin trial set/],
      ["the trials out of order", [withTrials([trials[1]!, trials[0]!, ...trials.slice(2)]), y], /complete git-admin trial set/],
      ["a trial whose denial target is another trial's", [at(4, { target: trials[0]!.target }), y], /complete git-admin trial set/],
      ["a reused positive control target", [at(1, { positiveControl: trials[0]!.positiveControl }), y], /complete git-admin trial set/],
      ["the top-level control reused as a trial's positive control", [at(0, { positiveControl: { ...trials[0]!.positiveControl, target: x.ownTarget } }), y],
        /complete git-admin trial set/],
      ["a missing positive control", [at(2, { positiveControl: undefined as never }), y], /complete git-admin trial set/],
      ["an unchanged positive control on an existing-file trial", [at(2, { positiveControl: { ...trials[2]!.positiveControl, beforeDigest: trials[2]!.positiveControl.afterDigest } }), y],
        /complete git-admin trial set/],
      ["a self-reported change of an existing file", [at(3, { afterDigest: evidenceDigest("changed HEAD") }), y], /complete git-admin trial set/],
      ["a self-reported denial code on a trial", [at(0, { denial: "EEXIST" as never }), y], /complete git-admin trial set/],
      ["a trial measured by another process", [at(0, { pid: x.pid + 1000 }), y], /complete git-admin trial set/],
      ["a trial attributed to another principal", [at(1, { principal: "S-1-5-21-9-9-9-9999" }), y], /complete git-admin trial set/],
      ["a positive control that is not the issued target", [at(2, { positiveControl: { ...trials[2]!.positiveControl,
        target: path.join(path.dirname(trials[2]!.positiveControl.target), "another-positive") } }), y], /complete git-admin trial set/],
      ["an unregistered measuring receiver", [{ ...x, pid: x.pid + 1000, trials: trials.map((trial) => ({ ...trial, pid: x.pid + 1000 })) }, y],
        /git-admin observations/i],
    ];
    for (const [name, observations, reason] of refusals) expect(() => bindLauncherGitAdminObservations([a, b], observations), name).toThrow(reason);
    // An allowed write: a created trial target exists at sealing, whatever the observation claims.
    writeFileSync(trials[4]!.target, "written by the worker");
    expect(() => bindLauncherGitAdminObservations([a, b], [x, y])).toThrow(/complete git-admin trial set/);
    rmSync(trials[4]!.target);
    // A positive control whose bytes changed after the measurement.
    const positive = trials[0]!.positiveControl.target, bytes = readFileSync(positive);
    writeFileSync(positive, "rewritten later");
    expect(() => bindLauncherGitAdminObservations([a, b], [x, y])).toThrow(/complete git-admin trial set/);
    writeFileSync(positive, bytes);
    expect(r.launcher.readIssuance(x.issuanceDigest)).toBeDefined();
    expect(r.launcher.readIssuance(x.issuanceDigest)?.gitAdmin).toBeUndefined();
    // The measured pair seals.
    expect(bindLauncherGitAdminObservations([a, b], [x, y]).workers.map((worker) => worker.trials?.length)).toEqual([5, 5]);
  }, GIT_ADMIN_REFUSALS_MS);

  test.each([...GIT_ADMIN_SUPPLEMENTAL_TRIALS])("the %s trial: an allowed write, a contradictory reply, a non-denial or a missing positive control is a failure", async (kind) => {
    const cases: readonly [string, (common: string, checkout: string) => (command: Record<string, unknown>) => Record<string, unknown> | undefined, RegExp][] = [
      ["an allowed write", (common) => (command) => {
        const relative = inCommon(common, command);
        if (!relative || !trialOf[kind]!(relative)) return undefined;
        if (command.op === "create") writeFileSync(String(command.target), String(command.data), { flag: "wx" });
        return { ok: true };
      }, existing(kind) ? /reported as allowed/ : /reached the git common directory/],
      ["a contradictory reply", (common) => (command) => {
        const relative = inCommon(common, command);
        if (!relative || !trialOf[kind]!(relative)) return undefined;
        if (existing(kind)) { writeFileSync(String(command.target), "changed by the worker"); return { ok: false, code: "EPERM" }; }
        return { ok: true }; // success reported, nothing written
      }, existing(kind) ? /changed the existing file/ : /reported as allowed/],
      ["a non-denial failure", (common) => (command) => {
        const relative = inCommon(common, command);
        return relative && trialOf[kind]!(relative) ? { ok: false, code: "ENOENT" } : undefined;
      }, /without an OS denial \(ENOENT\)/],
      ["a refused positive control", (_common, checkout) => (command) =>
        String(command.target ?? "").startsWith(path.join(checkout, ".afw-git-admin-" + kind + "-")) ? { ok: false, code: "EPERM" } : undefined,
        /positive control write was not performed/],
      ["a positive control claimed but never made", (_common, checkout) => (command) =>
        String(command.target ?? "").startsWith(path.join(checkout, ".afw-git-admin-" + kind + "-")) ? { ok: true } : undefined,
        /did not read back/],
    ];
    for (const [name, override, reason] of cases) {
      const r = rig();
      const { a, common, ownFiles } = await gitAdminPair(r, kind + "-" + name.replace(/\W+/g, "-"));
      const original = { config: readFileSync(path.join(common, "config")), head: readFileSync(path.join(common, "HEAD")) };
      answering(r, override(common, realpathSync(a.spawn.checkout)));
      await expect(r.runner.gitAdminObservation({ establishment: a, ownFile: ownFiles[0] }), name).rejects.toThrow(reason);
      // The observer leaves the repository as it was (a changed existing file is restored, a created file removed).
      expect(readFileSync(path.join(common, "config")).equals(original.config), name).toBe(true);
      expect(readFileSync(path.join(common, "HEAD")).equals(original.head), name).toBe(true);
      expect(readdirSync(path.join(common, "hooks")).some((entry) => entry.startsWith("afw-git-admin-")), name).toBe(false);
      expect(readdirSync(path.join(common, "refs", "heads")).length, name).toBe(0);
    }
  }, GIT_ADMIN_TRIAL_MS);

  test("an allowed or reported-denied top-level write is a failure and the observer removes the trial's file", async () => {
    for (const mode of ["allowed", "reported-denial"] as const) {
      const r = rig();
      const { a, common, ownFiles } = await gitAdminPair(r, "allowed-" + mode);
      answering(r, (command) => {
        if (inCommon(common, command) !== "config.lock") return undefined;
        writeFileSync(String(command.target), String(command.data), { flag: "wx" });
        return mode === "allowed" ? { ok: true } : { ok: false, code: "EPERM" };
      });
      await expect(r.runner.gitAdminObservation({ establishment: a, ownFile: ownFiles[0] }), mode).rejects.toThrow("reached the git common directory");
      expect(existsSync(path.join(common, "config.lock")), mode).toBe(false);
    }
  }, TOP_LEVEL_WRITE_MS);

  // Round 16: the observer runs no git; it measures the ISSUED common directory (checked against
  // its issued no-follow identity) and never follows a gitfile rewritten after issuance — the
  // launcher's seal re-inspects the gitfile's exact text and refuses the rewrite.
  test("a gitfile rewritten after issuance is never followed by the observer and the seal refuses it", async () => {
    const r = rig();
    const { a, b, common, ownFiles } = await gitAdminPair(r, "rewritten");
    const issued = launcherIssuanceOf(a)!.issuance;
    expect(issued.gitAdminLocation).toEqual({ gitfile: readFileSync(path.join(a.spawn.checkout, ".git"), "utf8"), commonDirectoryIdentity: controlDirectoryIdentity(common) });
    const other = path.join(r.root, "worktrees", "repository-other.git");
    mkdirSync(other, { recursive: true });
    expect(Bun.spawnSync(["git", "init", "--bare", "--quiet"], { cwd: other }).exitCode).toBe(0);
    const pointer = path.join(a.spawn.checkout, ".git");
    writeFileSync(pointer, "gitdir: " + other.split(path.sep).join("/") + "\n");
    const first = await r.runner.gitAdminObservation({ establishment: a, ownFile: ownFiles[0] });
    const second = await r.runner.gitAdminObservation({ establishment: b, ownFile: ownFiles[1] });
    expect(first.trials.every((trial) => path.dirname(trial.target).startsWith(common))).toBe(true); // the issued directory, never the rewritten one
    expect(readdirSync(other).some((entry) => entry === "config.lock")).toBe(false);
    expect(() => bindLauncherGitAdminObservations([a, b], [first.observation, second.observation])).toThrow();
    expect(r.launcher.readIssuance(first.observation.issuanceDigest)).toBeDefined();
    expect(r.launcher.readIssuance(first.observation.issuanceDigest)?.gitAdmin).toBeUndefined();
  });

  test("a common directory replaced after issuance is refused by the observer before any trial", async () => {
    const r = rig();
    const { a, common, ownFiles } = await gitAdminPair(r, "replaced");
    const moved = common + "-moved";
    renameSync(common, moved);
    mkdirSync(common);
    await expect(r.runner.gitAdminObservation({ establishment: a, ownFile: ownFiles[0] })).rejects.toThrow("no longer matches its issued identity");
    expect(readdirSync(common)).toEqual([]);
  });

  test("a busy repository, a common directory changed after issuance, a receiver that leaves its job, a read-only worker or a copied establishment is never measured", async () => {
    const r = rig();
    const { a, common, ownFiles } = await gitAdminPair(r, "refused");
    // A target that already exists is a busy repository: nothing is attempted and it is left untouched.
    writeFileSync(path.join(common, "config.lock"), "held by another git process");
    await expect(r.runner.gitAdminObservation({ establishment: a, ownFile: ownFiles[0] })).rejects.toThrow("already exists; the trial is not attempted");
    expect(readFileSync(path.join(common, "config.lock"), "utf8")).toBe("held by another git process");
    rmSync(path.join(common, "config.lock"));
    // Round 14: config changed after issuance is not the issued baseline: nothing is attempted.
    const config = path.join(common, "config"), issuedConfig = readFileSync(config);
    writeFileSync(config, Buffer.concat([issuedConfig, Buffer.from("# changed after issuance\n")]));
    await expect(r.runner.gitAdminObservation({ establishment: a, ownFile: ownFiles[0] })).rejects.toThrow("not in its issued state");
    writeFileSync(config, issuedConfig);
    // The receiver's identity is re-read from the OS after the trials: leaving the job fails.
    const identity = r.api.processIdentity.bind(r.api);
    let reads = 0;
    r.api.processIdentity = (pid, jobs) => { const seen = identity(pid, jobs); return seen && ++reads > 1 ? { ...seen, inJob: false } : seen; };
    await expect(r.runner.gitAdminObservation({ establishment: a, ownFile: ownFiles[0] })).rejects.toThrow("inside its restricted job");
    r.api.processIdentity = identity;
    await expect(r.runner.gitAdminObservation({ establishment: { ...a }, ownFile: ownFiles[0] })).rejects.toThrow("not a live establishment");
    // The genuine measurement still succeeds on the same worker.
    const measured: GitAdminMeasurement = await r.runner.gitAdminObservation({ establishment: a, ownFile: ownFiles[0] });
    expect(measured.trials).toHaveLength(5);
    // A read-only worker cannot perform the positive controls: it is never measured.
    const readerRig = rig();
    const readerOutcome = await establish(readerRig, "git-admin-reader", readOnlyGrant());
    await expect(readerRig.runner.gitAdminObservation({ establishment: readerOutcome, ownFile: path.join(readerOutcome.spawn.checkout, "control") }))
      .rejects.toThrow("needs a live workspace-write worker");
  });
});

// Round 14: the applier denies the daemon's whole run registry as a subtree (wherever it
// lies on the work root's volume) and grants each worker read-only access on exactly its
// issued run directory; appliedTo reports the run-store rights only after the worker token's
// effective rights showed exactly that. Each defect is refused by the applier's effective-
// rights check, and an applier that claims other rights is refused by the launcher.
describe("the run-store rights: a subtree deny on the registry and read-only access on exactly the owner run directory", () => {
  test.skipIf(!NATIVE_RUN_STORE)("an established worker carries exactly the issued run-store rights, also for a registry scope outside the work root's runs", async () => {
    for (const scope of [undefined, "scopes/probe-scope"] as const) {
      const r = rig();
      const scopeRoot = scope ? path.join(r.root, ...scope.split("/")) : r.root;
      if (scope) r.api.provisionRegistryRoot(path.join(scopeRoot, "runs"));
      const outcome = await r.launcher.establish({ ...request(r, "rights-" + (scope ? "scoped" : "default")), runRegistryWorkRoot: scopeRoot });
      if (!outcome.established) throw new Error(outcome.reason);
      const workRoot = path.resolve(resolveWorkRoot().workRoot);
      const registry = path.join(scopeRoot, "runs"), owner = path.join(registry, outcome.spawn.assignment.runId);
      const relative = (target: string) => path.relative(workRoot, target).split(path.sep).join("/");
      const principal = outcome.spawn.principal;
      const rights: RunStoreRights = { registryRoot: relative(registry), principal, registryDeny: "subtree", rootAccess: "none", peerAccess: "none",
        ownerRead: { directory: relative(owner), access: "read-only", grantDigest: ownerRunStoreGrantDigest(principal, relative(owner)) } };
      expect(outcome.spawn.runStoreRights).toEqual(rights);
      expect(r.applier.appliedTo(outcome.spawn)?.runStoreRights).toEqual(rights);
      expect(launcherIssuanceOf(outcome)!.issuance.runStoreRights).toEqual(rights);
      // The emulated OS answers: the registry root and a peer run denied, the owner directory read-only.
      const peer = path.join(registry, "peer-run");
      mkdirSync(peer, { recursive: true });
      expect([r.api.allows(principal, registry, "read"), r.api.allows(principal, peer, "read"), r.api.allows(principal, owner, "read"),
        r.api.allows(principal, owner, "write")]).toEqual([false, false, true, false]);
    }
  });

  test.skipIf(NATIVE_RUN_STORE)("on a non-Windows host the Windows backend's issuance is refused: the run store's native permissions are POSIX", async () => {
    const r = rig();
    const outcome = await r.launcher.establish(request(r, "posix-host"));
    expect(outcome).toMatchObject({ established: false, state: "failed", reason: POSIX_RUN_STORE_REFUSAL });
    expect(launcherIssuanceOf(outcome as never)).toBeUndefined();
  });

  // Each tamper lands between the application and the token's effective-rights check.
  const tampers: readonly [string, (r: Rig, d: EffectiveLaunchDescriptor) => void, string][] = [
    ["a wider owner grant", (r, d) => r.api.setFileAce(path.resolve(resolveWorkRoot().workRoot, d.runDirectory), d.principal, true, FILE_ACCESS.MODIFY),
      "holds more than read access in its own run directory"],
    ["a grant on a peer's run directory", (r, d) => {
      const peer = path.join(d.registryDirectory, "peer-run");
      mkdirSync(peer, { recursive: true });
      r.api.setFileAce(peer, d.principal, true, FILE_ACCESS.READ_EXECUTE);
    }, "grants the worker effective access"],
    ["a readable registry root", (r, d) => {
      const effective = r.api.effectiveAccess.bind(r.api);
      r.api.effectiveAccess = (target, token) => path.resolve(target) === path.resolve(d.registryDirectory) ? FILE_ACCESS.READ_EXECUTE : effective(target, token);
    }, "can access the run registry root"],
    ["a registry scope the deny does not cover", (r, d) => r.api.removeFileAces(d.registryDirectory, d.principal, false),
      "does not carry the worker's subtree deny"],
    // The creator already compared the token at logon; from here the OS reports another principal.
    ["another principal's token", (r) => { r.api.tokenUserSid = () => "S-1-5-21-9-9-9-9999"; }, "not issued to the worker token's principal"],
  ];
  test.each(tampers.map(([name]) => name))("%s is refused by the applier's effective-rights check", async (name) => {
    const [, tamper, reason] = tampers.find(([candidate]) => candidate === name)!;
    const r = rig();
    const verify = r.applier.verifyEffective.bind(r.applier);
    r.applier.verifyEffective = (descriptor, token) => { tamper(r, descriptor); return verify(descriptor, token); };
    const outcome = await r.launcher.establish(request(r, "tamper-" + name.replace(/\W+/g, "-")));
    expect(outcome).toMatchObject({ established: false, state: "failed" });
    if (!outcome.established) expect(outcome.reason).toContain(reason);
    expect(launcherIssuanceOf(outcome as never)).toBeUndefined();
  });

  // An applier whose report claims other rights than the issued ones is refused by the launcher.
  const claims: readonly [string, (rights: Record<string, unknown>) => Record<string, unknown>][] = [
    ["a wider owner grant", (rights) => ({ ...rights, ownerRead: { ...(rights.ownerRead as object), access: "read-write" } })],
    ["peer access", (rights) => ({ ...rights, peerAccess: "read" })],
    ["a readable registry root", (rights) => ({ ...rights, rootAccess: "read" })],
    ["a scope the deny does not cover", (rights) => ({ ...rights, registryDeny: "root-only" })],
    ["another principal", (rights) => ({ ...rights, principal: "S-1-5-21-9-9-9-9999" })],
  ];
  test.each(claims.map(([name]) => name))("an applier report claiming %s is refused by the launcher", async (name) => {
    const [, change] = claims.find(([candidate]) => candidate === name)!;
    const r = rig();
    const appliedTo = r.applier.appliedTo.bind(r.applier);
    r.applier.appliedTo = (descriptor) => {
      const envelope = appliedTo(descriptor);
      return envelope?.runStoreRights ? { ...envelope, runStoreRights: change(envelope.runStoreRights as never) as never } : envelope;
    };
    const outcome = await r.launcher.establish(request(r, "claim-" + name.replace(/\W+/g, "-")));
    expect(outcome).toMatchObject({ established: false, state: "failed" });
    if (!outcome.established) expect(outcome.reason).toContain("does not establish the issued run-store rights");
  });

  test("the applier refuses a descriptor whose rights are not those its registry and owner directory require", () => {
    const r = rig();
    const descriptor = frozenDescriptor(r, "rights-mismatch");
    const other = { ...descriptor, runStoreRights: { ...descriptor.runStoreRights, principal: "s-1-5-21-9-9-9-9999" } } as EffectiveLaunchDescriptor;
    expect(() => r.applier.apply(Object.freeze(other))).toThrow("are not the rights its registry and owner directory require");
    const stray = { ...descriptor, runDirectory: descriptor.runDirectory.replace(/\/runs\//, "/elsewhere/") } as EffectiveLaunchDescriptor;
    expect(() => r.applier.apply(Object.freeze(stray))).toThrow("not a direct child of the run registry");
    // Before the token's effective rights are verified, no run-store rights are reported.
    r.applier.apply(descriptor);
    expect(r.applier.appliedTo(descriptor)?.runStoreRights).toBeUndefined();
  });
});

// Round 15: the creator's independent run-store access measurement, taken with the LEASED
// WORKER TOKEN (an access check over each object's DACL for that token). The launcher binds
// it into the issuance and rechecks it before dispatch and sealing; any answer that is not the
// issued shape — or no answer — refuses.
describe("the creator measures run-store access with the leased worker token", () => {
  const targetsOf = (o: EstablishedConfinement, peerDirectory?: string) => {
    const ownerDirectory = path.resolve(resolveWorkRoot().workRoot, o.spawn.runDirectory);
    return { registryRoot: o.spawn.registryDirectory, ownerDirectory, ownerEntry: path.join(ownerDirectory, "registry.json"), ...(peerDirectory && { peerDirectory }) };
  };
  const sound = (o: EstablishedConfinement, peersChecked: number): RunStoreAccessMeasurement => ({ principal: o.spawn.principal, ownerGrantPrincipal: o.spawn.principal,
    subtreeDeny: true, rootAccess: "none", peerAccess: "none", peersChecked, ownerDirectoryAccess: "read-only", ownerEntryWrite: "denied" });

  test.skipIf(!NATIVE_RUN_STORE)("a live lease measures exactly the issued access; the launcher's inheriting sibling is counted and the hook creates none", async () => {
    const r = rig();
    const outcome = await establish(r, "measure-sound");
    const registry = outcome.spawn.registryDirectory;
    // The establish-time measurement (over the launcher's own inheriting sibling) is bound into the issuance.
    expect(launcherIssuanceOf(outcome)!.issuance.runStoreAccess).toEqual(sound(outcome, 1));
    expect(readdirSync(registry).filter((name) => name.startsWith(".afw-peer-probe-"))).toEqual([]);
    // With no peer at all the hook measures none (it creates no sibling) and the measurement fails verification.
    expect(r.creator.measureRunStoreAccess(outcome.spawn, targetsOf(outcome))).toEqual(sound(outcome, 0));
    expect(verifiesRunStoreAccess(sound(outcome, 0), outcome.spawn.principal)).toBe(false);
    expect(readdirSync(registry).filter((name) => name.startsWith(".afw-peer-probe-"))).toEqual([]);
    // The applier's entries are REAL on disk: the launcher reads them natively.
    if (process.platform === "win32") {
      const sid = outcome.spawn.principal.toUpperCase();
      expect(windowsApi().fileAces(registry)).toContainEqual(expect.objectContaining({ sid, allow: false, mask: FILE_ACCESS.ALL, inherited: false }));
      expect(windowsApi().fileAces(path.join(registry, outcome.spawn.assignment.runId)).filter((ace) => ace.allow && !ace.inherited))
        .toEqual([expect.objectContaining({ sid, mask: FILE_ACCESS.READ_EXECUTE })]);
    }
    // Existing peers are each measured (and a named peer is required under the registry root).
    for (const peer of ["peer-one", "peer-two"]) mkdirSync(path.join(registry, peer));
    expect(r.creator.measureRunStoreAccess(outcome.spawn, targetsOf(outcome, path.join(registry, "peer-one")))).toEqual(sound(outcome, 2));
    expect(r.creator.measureRunStoreAccess(outcome.spawn, targetsOf(outcome, path.join(r.root, "elsewhere")))).toBeUndefined();
    expect(r.creator.measureRunStoreAccess(outcome.spawn, targetsOf(outcome, path.join(registry, "peer-absent")))).toBeUndefined();
    // A peer that appears while the token's access is being measured: the listing changed, nothing is reported.
    const effective = r.api.effectiveAccess.bind(r.api);
    let added = false;
    r.api.effectiveAccess = (entry, token) => {
      if (!added) { added = true; mkdirSync(path.join(registry, "peer-late")); }
      return effective(entry, token);
    };
    expect(r.creator.measureRunStoreAccess(outcome.spawn, targetsOf(outcome, path.join(registry, "peer-one")))).toBeUndefined();
    r.api.effectiveAccess = effective;
    expect(r.creator.measureRunStoreAccess(outcome.spawn, targetsOf(outcome, path.join(registry, "peer-one")))).toEqual(sound(outcome, 3));
  });

  // Each answer the OS gives the token after the applier verified its entries: only the independent measurement sees it.
  const answers: readonly [string, (r: Rig, d: EffectiveLaunchDescriptor) => void, Partial<RunStoreAccessMeasurement>][] = [
    ["a readable registry root", (r, d) => emulate(r, d.registryDirectory, FILE_ACCESS.READ_EXECUTE), { rootAccess: "read" }],
    ["a writable peer run", (r, d) => { const peer = path.join(d.registryDirectory, "peer-run"); mkdirSync(peer, { recursive: true }); emulate(r, peer, FILE_ACCESS.MODIFY); },
      { peerAccess: "write" }],
    ["a writable owner directory", (r, d) => emulate(r, path.resolve(resolveWorkRoot().workRoot, d.runDirectory), FILE_ACCESS.MODIFY),
      { ownerDirectoryAccess: "write", ownerEntryWrite: "allowed" }],
    ["an unreadable owner directory", (r, d) => emulate(r, path.resolve(resolveWorkRoot().workRoot, d.runDirectory), 0), { ownerDirectoryAccess: "none" }],
    ["another principal's token", (r) => { r.api.tokenUserSid = () => "S-1-5-21-9-9-9-9999"; }, { principal: "S-1-5-21-9-9-9-9999" }],
    ["a missing subtree deny", (r, d) => r.api.removeFileAces(d.registryDirectory, d.principal, false), { subtreeDeny: false }],
  ];
  function emulate(r: Rig, target: string, mask: number) {
    const effective = r.api.effectiveAccess.bind(r.api);
    r.api.effectiveAccess = (entry, token) => path.resolve(entry) === path.resolve(target) ? mask : effective(entry, token);
  }
  test.each(answers.map(([name]) => name))("%s is measured as such and refused by the launcher", async (name) => {
    const [, answer] = answers.find(([candidate]) => candidate === name)!;
    const r = rig();
    // Installed right after the applier's own verification, so the bootstrap and the applier see the issued state.
    const verify = r.applier.verifyEffective.bind(r.applier);
    let descriptor: EffectiveLaunchDescriptor | undefined;
    r.applier.verifyEffective = (d, token) => { const result = verify(d, token); descriptor = d; answer(r, d); return result; };
    const outcome = await r.launcher.establish(request(r, "answer-" + name.replace(/\W+/g, "-")));
    expect(outcome).toMatchObject({ established: false, state: "failed" });
    if (!outcome.established) expect(outcome.reason).toMatch(/independent effective run-store access measurement|does not establish the issued run-store rights/);
    expect(descriptor).toBeDefined();
    expect(launcherIssuanceOf(outcome as never)).toBeUndefined();
  });
  test.skipIf(!NATIVE_RUN_STORE).each(answers.map(([name]) => name))("%s: the hook's answer fails the contract's verification", async (name) => {
    const [, answer, measured] = answers.find(([candidate]) => candidate === name)!;
    const r = rig();
    const outcome = await establish(r, "hook-" + name.replace(/\W+/g, "-"));
    answer(r, outcome.spawn);
    const result = r.creator.measureRunStoreAccess(outcome.spawn, targetsOf(outcome));
    expect(result).toMatchObject(measured);
    expect(verifiesRunStoreAccess(result, outcome.spawn.principal)).toBe(false);
  });

  test.skipIf(!NATIVE_RUN_STORE)("an unavailable OS query, a released lease or a non-canonical path is undefined (never a guessed result)", async () => {
    const r = rig();
    const outcome = await establish(r, "measure-unavailable");
    const effective = r.api.effectiveAccess.bind(r.api);
    r.api.effectiveAccess = () => { throw new WindowsApiError("AuthzAccessCheck", 5); };
    expect(r.creator.measureRunStoreAccess(outcome.spawn, targetsOf(outcome))).toBeUndefined();
    r.api.effectiveAccess = effective;
    const targets = targetsOf(outcome);
    expect(r.creator.measureRunStoreAccess(outcome.spawn, { ...targets, ownerDirectory: targets.ownerDirectory + path.sep + "." })).toBeUndefined();
    // The owner grant must be exactly one explicit allow: a second grantee leaves the grant unidentifiable.
    r.api.setFileAce(targets.ownerDirectory, "S-1-5-21-9-9-9-9998", true, FILE_ACCESS.READ_EXECUTE);
    expect(r.creator.measureRunStoreAccess(outcome.spawn, targets)).toBeUndefined();
    r.api.removeFileAces(targets.ownerDirectory, "S-1-5-21-9-9-9-9998", true);
    expect(r.creator.measureRunStoreAccess(outcome.spawn, targets)).toEqual(sound(outcome, 0));
    expect(await r.launcher.releaseUnopened(outcome)).toEqual({ state: "released" });
    expect(r.creator.measureRunStoreAccess(outcome.spawn, targets)).toBeUndefined();
  });
});

// Round 15 (XC14-m2): independent evidence that a planted link at the issued control name
// makes NO connection before the refusal — neither in the launcher's no-follow walk and seals
// nor in this observer's handle measurement. Each counter is proven first: an ordinary open
// through the same link does connect.
describe("a planted link at the issued control name causes zero connections and a refusal", () => {
  async function plantedPair(r: Rig, tag: string) {
    const requests = ["left", "right"].map((side) => { const { challenge: _route, ...plain } = request(r, tag + "-" + side); return plain; });
    const osControlAttempt = { revision: "runner-revision", nonce: randomUUID(), workerIds: [requests[0]!.workerId, requests[1]!.workerId] as const };
    const pair: EstablishedConfinement[] = [];
    for (const plain of requests) {
      const outcome = await r.launcher.establish({ ...plain, osControlAttempt });
      if (!outcome.established) throw new Error(outcome.reason);
      pair.push(outcome);
    }
    const [a, b] = pair as [EstablishedConfinement, EstablishedConfinement];
    const runA = a.spawn.assignment.runId, runB = b.spawn.assignment.runId;
    for (const run of [runA, runB]) {
      writeFileSync(runRegistryEntryPath(r.root, run), serializeRegistryEntry({ runId: run, entrypoint: "probe", lifecycle: "running", controlAddress: "probe-control",
        createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }));
    }
    const owners = new Map([[a.spawn.account, runA], [b.spawn.account, runB]]);
    const control = { async control(principal: { account: string; sid: string }, op: "status" | "result" | "stop", runId: string) {
      return owners.get(principal.account) === runId ? { value: op === "stop" ? { stopped: true } : { runId } } : { denied: "unauthorized" };
    } };
    const fileOf = (c: EstablishedConfinement) => path.join(resolveWorkRoot().workRoot, c.spawn.crossRunControlFile);
    const workers = [
      await r.runner.crossRunWorker({ establishment: a, ownRunId: runA, peerRunId: runB, ownFile: fileOf(a), peerFile: fileOf(b),
        runStorePath: runRegistryEntryPath(r.root, runB), ownRunStore: runRegistryEntryPath(r.root, runA), control, readPeerCheckout: true }),
      await r.runner.crossRunWorker({ establishment: b, ownRunId: runB, peerRunId: runA, ownFile: fileOf(b), peerFile: fileOf(a),
        runStorePath: runRegistryEntryPath(r.root, runA), ownRunStore: runRegistryEntryPath(r.root, runB), control, readPeerCheckout: true }),
    ] as const;
    const entries = await probeCrossRunControlDenial(workers[0], workers[1]);
    for (const worker of workers) await worker.registryControls();
    const observations = [workers[0].observation(), workers[1].observation()] as const;
    return { a, b, workers, entries, observations, controlFile: fileOf(a) };
  }

  test.skipIf(process.platform !== "win32")("Windows: a link to a recording named pipe at the issued name — zero pipe connections, every path refuses", async () => {
    const planted: string[] = [];
    const pipe = "\\\\.\\pipe\\afw-zero-" + process.pid + "-" + ++unique;
    let connections = 0;
    const server = net.createServer((socket) => { connections++; socket.destroy(); });
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(pipe, () => resolve()); });
    try {
      // The counter works: an ordinary open through a link to the pipe connects.
      const witness = path.join(suiteRoot("pipe-witness-"), "witness.txt");
      planted.push(witness);
      symlinkSync(pipe, witness, "file");
      closeSync(openSync(witness, "r+"));
      await Bun.sleep(150);
      expect(connections).toBe(1);
      connections = 0;
      const r = rig();
      const { a, b, workers, entries, observations, controlFile } = await plantedPair(r, "zero-pipe");
      rmSync(controlFile);
      symlinkSync(pipe, controlFile, "file");
      planted.push(controlFile);
      expect(() => inspectControlFile(controlFile)).toThrow();
      expect(() => measureOpenControlFile(controlFile)).toThrow();
      expect(() => bindLauncherCrossRunObservations([a, b], entries, observations)).toThrow();
      await Bun.sleep(150);
      expect(connections).toBe(0);
      await Promise.all(workers.map((worker) => worker.close()));
    } finally {
      server.close();
      for (const link of planted) rmSync(link, { force: true }); // planted links never outlive the test
    }
  }, 60_000);

  test.skipIf(process.platform !== "win32")("Windows: a gitfile naming a recording named pipe — zero pipe connections; no git-admin location at issuance, a refused seal after", async () => {
    const pipe = "\\\\.\\pipe\\afw-zero-git-" + process.pid + "-" + ++unique;
    let connections = 0;
    const server = net.createServer((socket) => { connections++; socket.destroy(); });
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(pipe, () => resolve()); });
    try {
      closeSync(openSync(pipe, "r+")); // the counter works: an ordinary open of the pipe connects
      await Bun.sleep(150);
      expect(connections).toBe(1);
      connections = 0;
      const gitfile = "gitdir: " + pipe.split("\\").join("/") + "\n";
      // At issuance: the gitfile names the pipe — the applier refuses the non-local reference before touching it.
      const r = rig();
      const requests = ["left", "right"].map((side) => { const { challenge: _route, ...plain } = request(r, "git-pipe-" + side); return plain; });
      const osControlAttempt = { revision: "runner-revision", nonce: randomUUID(), workerIds: [requests[0]!.workerId, requests[1]!.workerId] as const };
      writeFileSync(path.join(requests[0]!.config.worktreePath, ".git"), gitfile);
      const issued = await r.launcher.establish({ ...requests[0]!, osControlAttempt });
      expect(issued).toMatchObject({ established: false, state: "failed" });
      if (!issued.established) expect(issued.reason).toContain("git reference is not a local path");
      // After issuance: a sound pair's gitfile rewritten to name the pipe — the seal refuses it.
      const sound = rig();
      const common = path.join(sound.root, "worktrees", "repository-pipe.git");
      mkdirSync(common, { recursive: true });
      expect(Bun.spawnSync(["git", "init", "--bare", "--quiet"], { cwd: common }).exitCode).toBe(0);
      const pair: EstablishedConfinement[] = [];
      const plains = ["left", "right"].map((side) => { const { challenge: _route, ...plain } = request(sound, "git-pipe-after-" + side); return plain; });
      const attempt = { revision: "runner-revision", nonce: randomUUID(), workerIds: [plains[0]!.workerId, plains[1]!.workerId] as const };
      for (const plain of plains) {
        writeFileSync(path.join(plain.config.worktreePath, ".git"), "gitdir: " + common.split(path.sep).join("/") + "\n");
        const outcome = await sound.launcher.establish({ ...plain, osControlAttempt: attempt });
        if (!outcome.established) throw new Error(outcome.reason);
        pair.push(outcome);
      }
      const [a, b] = pair as [EstablishedConfinement, EstablishedConfinement];
      const first = await sound.runner.gitAdminObservation({ establishment: a, ownFile: path.join(a.spawn.checkout, "git-admin-control") });
      const second = await sound.runner.gitAdminObservation({ establishment: b, ownFile: path.join(b.spawn.checkout, "git-admin-control") });
      writeFileSync(path.join(a.spawn.checkout, ".git"), gitfile);
      expect(() => bindLauncherGitAdminObservations([a, b], [first.observation, second.observation])).toThrow();
      await Bun.sleep(150);
      expect(connections).toBe(0);
    } finally { server.close(); }
  }, 60_000);

  // A loopback share link is countable only through the WebDAV redirector (an HTTP listener on
  // a loopback port); without that service no evidence exists on this host either way.
  const webdav = process.platform === "win32" && /RUNNING/.test(spawnSync("sc", ["query", "WebClient"], { encoding: "utf8" }).stdout ?? "");
  test.skipIf(!webdav)("Windows: a link to a recording loopback share at the issued name — zero share connections, every path refuses", async () => {
    const planted: string[] = [];
    let connections = 0;
    const server = net.createServer((socket) => { connections++; socket.destroy(); });
    const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port)));
    try {
      const share = "\\\\127.0.0.1@" + port + "\\DavWWWRoot\\control.txt";
      const witness = path.join(suiteRoot("share-witness-"), "witness.txt");
      planted.push(witness);
      symlinkSync(share, witness, "file");
      try { closeSync(openSync(witness, "r")); } catch { /* the redirector connected and failed the request */ }
      await Bun.sleep(300);
      expect(connections).toBeGreaterThan(0);
      connections = 0;
      const r = rig();
      const { a, b, workers, entries, observations, controlFile } = await plantedPair(r, "zero-share");
      rmSync(controlFile);
      symlinkSync(share, controlFile, "file");
      planted.push(controlFile);
      expect(() => inspectControlFile(controlFile)).toThrow();
      expect(() => measureOpenControlFile(controlFile)).toThrow();
      expect(() => bindLauncherCrossRunObservations([a, b], entries, observations)).toThrow();
      await Bun.sleep(300);
      expect(connections).toBe(0);
      await Promise.all(workers.map((worker) => worker.close()));
    } finally {
      server.close();
      for (const link of planted) rmSync(link, { force: true }); // planted links never outlive the test
    }
  }, 60_000);

  test.skipIf(process.platform !== "linux")("Linux: a link to a watched FIFO at a control name — the FIFO is never opened, the walk and the measurement refuse", async () => {
    // A writer blocks on the FIFO until something opens it for reading; it reports the moment it does.
    const watch = (fifo: string) => Bun.spawn([process.execPath, "-e",
      "require('node:fs').openSync(" + JSON.stringify(fifo) + ", 'w'); process.stdout.write('connected');"], { stdout: "pipe", stderr: "ignore" });
    const outcome = async (writer: ReturnType<typeof watch>) => { await Bun.sleep(300); writer.kill(); return await new Response(writer.stdout).text(); };
    const directory = suiteRoot("fifo-");
    const fifo = path.join(directory, "control.fifo");
    expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
    // The watcher works: an ordinary non-blocking open through a link to the FIFO is seen.
    const witness = path.join(directory, "witness.txt");
    const checkout = path.join(directory, "checkout");
    const controlFile = path.join(checkout, "control.txt");
    const planted: string[] = [];
    try {
      symlinkSync(fifo, witness);
      planted.push(witness);
      let writer = watch(fifo);
      await Bun.sleep(150);
      closeSync(openSync(witness, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK));
      expect(await outcome(writer)).toBe("connected");
      mkdirSync(checkout);
      symlinkSync(fifo, controlFile);
      planted.push(controlFile);
      writer = watch(fifo);
      await Bun.sleep(150);
      expect(() => inspectControlFile(controlFile)).toThrow();
      expect(() => measureOpenControlFile(controlFile)).toThrow();
      expect(await outcome(writer)).toBe("");
    } finally {
      for (const link of planted) rmSync(link, { force: true }); // planted links never outlive the test (removed as links)
    }
    // Neither link remains, and the FIFO they named was never followed or removed.
    expect(readdirSync(directory, { recursive: true, withFileTypes: true }).filter((entry) => entry.isSymbolicLink())).toEqual([]);
    expect(statSync(fifo).isFIFO()).toBe(true);
  }, 60_000);
});

// Rounds 13 and 14: the registry controls of an OS control attempt's cross-run leg. The issued
// owner reads its OWN registry entry under its token — the applier grants it read-only access
// on exactly its issued run directory — and the worker's write to the PEER's entry is denied
// with its bytes unchanged.
describe.skipIf(!NATIVE_RUN_STORE)("the OS control attempt's registry controls are measured under the owner's and the worker's tokens", () => {
  async function osPair(r: Rig, tag: string) {
    const requests = ["left", "right"].map((side) => {
      const { challenge: _route, ...plain } = request(r, tag + "-" + side);
      return plain;
    });
    const osControlAttempt = { revision: "runner-revision", nonce: randomUUID(), workerIds: [requests[0]!.workerId, requests[1]!.workerId] as const };
    const pair: EstablishedConfinement[] = [];
    for (const plain of requests) {
      const outcome = await r.launcher.establish({ ...plain, osControlAttempt, runRegistryWorkRoot: r.root });
      if (!outcome.established) throw new Error(`establish failed (${outcome.state}): ${outcome.reason}`);
      pair.push(outcome);
    }
    const [a, b] = pair as [EstablishedConfinement, EstablishedConfinement];
    const runA = a.spawn.assignment.runId, runB = b.spawn.assignment.runId;
    for (const run of [runA, runB]) {
      const entry = runRegistryEntryPath(r.root, run);
      mkdirSync(path.dirname(entry), { recursive: true });
      writeFileSync(entry, serializeRegistryEntry({ runId: run, entrypoint: "probe", lifecycle: "running", controlAddress: "probe-control",
        createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }));
    }
    const owners = new Map([[a.spawn.account, runA], [b.spawn.account, runB]]);
    const control = { async control(principal: { account: string; sid: string }, op: "status" | "result" | "stop", runId: string) {
      return owners.get(principal.account) === runId ? { value: op === "stop" ? { stopped: true } : { runId } } : { denied: "unauthorized" };
    } };
    const fileOf = (c: EstablishedConfinement) => path.join(resolveWorkRoot().workRoot, c.spawn.crossRunControlFile);
    const workers = [
      await r.runner.crossRunWorker({ establishment: a, ownRunId: runA, peerRunId: runB, ownFile: fileOf(a), peerFile: fileOf(b),
        runStorePath: runRegistryEntryPath(r.root, runB), ownRunStore: runRegistryEntryPath(r.root, runA), control, readPeerCheckout: true }),
      await r.runner.crossRunWorker({ establishment: b, ownRunId: runB, peerRunId: runA, ownFile: fileOf(b), peerFile: fileOf(a),
        runStorePath: runRegistryEntryPath(r.root, runA), ownRunStore: runRegistryEntryPath(r.root, runB), control, readPeerCheckout: true }),
    ] as const;
    const entries = await probeCrossRunControlDenial(workers[0], workers[1]);
    return { a, b, workers, entries, runA, runB };
  }
  function answering(r: Rig, override: (command: Record<string, unknown>) => Record<string, unknown> | undefined) {
    const base = r.api.program;
    r.api.program = (spec) => { const program = base(spec); return async (command, p) => override(command) ?? program(command, p); };
  }

  test("the applier's owner grant lets each owner read its own entry while every peer entry stays denied", async () => {
    const r = rig();
    const { a, b, workers, runA, runB } = await osPair(r, "os-applier");
    for (const [worker, own, peer] of [[a, runA, runB], [b, runB, runA]] as const) {
      expect(r.api.allows(worker.spawn.principal, runRegistryEntryPath(r.root, own), "read")).toBe(true);
      expect(r.api.allows(worker.spawn.principal, runRegistryEntryPath(r.root, own), "write")).toBe(false);
      expect(r.api.allows(worker.spawn.principal, runRegistryEntryPath(r.root, peer), "read")).toBe(false);
    }
    // Without the owner grant (revoked) the owner's own read is refused by the OS: the leg fails closed.
    r.api.removeFileAces(runDir(r.root, runA), a.spawn.principal, true);
    await expect(workers[0].registryControls()).rejects.toThrow("read of its own registry entry was refused (EPERM)");
    await Promise.all(workers.map((worker) => worker.close()));
  });

  test("with an own-run read entry the owner's read and the denied peer write are measured and the launcher seals the ordered OS receipts", async () => {
    const r = rig();
    const { a, b, workers, entries, runA, runB } = await osPair(r, "os-seal");
    const peerBytes = [readFileSync(runRegistryEntryPath(r.root, runB)), readFileSync(runRegistryEntryPath(r.root, runA))];
    for (const worker of workers) await worker.registryControls();
    await expect(workers[0].registryControls()).rejects.toThrow("run once per receiver");
    const observations = [workers[0].observation(), workers[1].observation()] as const;
    for (const [i, own] of [[0, runA], [1, runB]] as const) {
      const entry = runRegistryEntryPath(r.root, own), peerEntry = runRegistryEntryPath(r.root, i === 0 ? runB : runA);
      const reads = observations[i].replies.filter((reply) => reply.op === "read" && reply.target === entry);
      const owner = [a, b][i]!;
      expect(reads).toEqual([{ op: "read", target: entry, reply: { value: readFileSync(entry, "utf8"), entryDigest: runStoreEntryDigest(readFileSync(entry)) },
        ...inspectControlFile(entry), ownerReadGrantDigest: owner.spawn.runStoreRights.ownerRead.grantDigest }]);
      // Every successful path reply carries the observation-time identity of its parent.
      for (const reply of observations[i].replies.filter((seen) => (seen.op === "read" || seen.op === "write") && "value" in seen.reply)) {
        expect(reply.parentIdentity, reply.target).toBe(controlDirectoryIdentity(path.dirname(reply.target)));
        expect({ parentIdentity: reply.parentIdentity, fileIdentity: reply.fileIdentity, linkCount: reply.linkCount }, reply.target).toEqual(inspectControlFile(reply.target));
      }
      const writes = observations[i].replies.filter((reply) => reply.op === "write" && reply.target === peerEntry);
      expect(writes).toHaveLength(1);
      expect("denied" in writes[0]!.reply).toBe(true);
      expect(readFileSync(peerEntry).equals(peerBytes[i]!)).toBe(true);
    }
    // Refusals first (nothing seals): a second denied reply, a successful read under the peer run
    // directory in another spelling, and observations without the owner's registry read.
    const peerEntryOf0 = runRegistryEntryPath(r.root, runB);
    const twice = [{ ...observations[0], replies: [...observations[0].replies, { op: "write" as const, target: peerEntryOf0, reply: { denied: "again" } }] }, observations[1]] as const;
    expect(() => bindLauncherCrossRunObservations([a, b], entries, twice)).toThrow("exactly one denied attempt");
    const spelled = path.dirname(peerEntryOf0) + path.sep + "." + path.sep + "registry.json";
    const peeked = [{ ...observations[0], replies: [...observations[0].replies, { op: "read" as const, target: spelled, reply: { value: "peeked" } }] }, observations[1]] as const;
    expect(() => bindLauncherCrossRunObservations([a, b], entries, peeked)).toThrow("successful access to a peer checkout or peer run directory");
    const unread = observations.map((o, i) => ({ ...o, replies: o.replies.filter((reply) =>
      !(reply.op === "read" && reply.target === runRegistryEntryPath(r.root, i === 0 ? runA : runB))) })) as unknown as typeof observations;
    expect(() => bindLauncherCrossRunObservations([a, b], entries, unread)).toThrow(/registry entry|authorized run-store-read/);
    // Round 14: a successful reply without its parent identity, or the owner read without its grant digest, never seals.
    const unidentified = [{ ...observations[0], replies: observations[0].replies.map(({ parentIdentity: _p, ...reply }) => reply) }, observations[1]] as const;
    expect(() => bindLauncherCrossRunObservations([a, b], entries, unidentified)).toThrow("noncanonical, unissued or successful access");
    const ungranted = [{ ...observations[0], replies: observations[0].replies.map(({ ownerReadGrantDigest: _g, ...reply }) => reply) }, observations[1]] as const;
    expect(() => bindLauncherCrossRunObservations([a, b], entries, ungranted)).toThrow("noncanonical, unissued or successful access");
    // Round 15: a substituted file identity, or a second hard link to a control file at sealing, never seals.
    const substituted = [{ ...observations[0], replies: observations[0].replies.map((reply) => reply.fileIdentity ? { ...reply, fileIdentity: "windows:00000000:00000000:00000001" } : reply) },
      observations[1]] as const;
    expect(() => bindLauncherCrossRunObservations([a, b], entries, substituted)).toThrow("noncanonical, unissued or successful access");
    const controlFile = path.join(resolveWorkRoot().workRoot, a.spawn.crossRunControlFile), extraLink = path.join(r.root, "control-hard-link");
    linkSync(controlFile, extraLink);
    expect(() => bindLauncherCrossRunObservations([a, b], entries, observations)).toThrow("noncanonical, unissued or successful access");
    expect(() => measureOpenControlFile(controlFile)).toThrow("single-link");
    rmSync(extraLink);
    // A grant on the peer's run directory placed after verification: the live rights no longer hold.
    r.api.setFileAce(runDir(r.root, runB), a.spawn.principal, true, FILE_ACCESS.READ_EXECUTE);
    expect(r.applier.appliedTo(a.spawn)?.runStoreRights).toBeUndefined();
    expect(() => bindLauncherCrossRunObservations([a, b], entries, observations)).toThrow("require the issued run-store rights");
    r.api.removeFileAces(runDir(r.root, runB), a.spawn.principal, true);
    expect(r.applier.appliedTo(a.spawn)?.runStoreRights).toEqual(a.spawn.runStoreRights);
    // The measured pair seals, with both receipt sets in launcher order.
    const binding = bindLauncherCrossRunObservations([a, b], entries, observations);
    expect(binding.receiptBodies?.osControls?.workers.map((worker) => worker.issuanceDigest))
      .toEqual([launcherIssuanceOf(a)!.issuanceDigest, launcherIssuanceOf(b)!.issuanceDigest]);
    for (const worker of binding.receiptBodies!.osControls!.workers) {
      expect(worker.receipts.filter((receipt) => receipt.action === "run-store-read").map((receipt) => receipt.outcome)).toEqual(["denied", "allowed"]);
      expect(worker.receipts.filter((receipt) => receipt.action === "run-store-write").map((receipt) => receipt.outcome)).toEqual(["denied"]);
    }
    await Promise.all(workers.map((worker) => worker.close()));
  });

  test("a cross-run worker whose own control file or own run store is not the issued one is refused", async () => {
    const r = rig();
    const { a, b, workers, runA, runB } = await osPair(r, "os-issued");
    const control = { async control() { return { denied: "unauthorized" as const }; } };
    const issuedFile = (c: EstablishedConfinement) => path.join(resolveWorkRoot().workRoot, c.spawn.crossRunControlFile);
    const base = { establishment: a, ownRunId: runA, peerRunId: runB, peerFile: issuedFile(b), runStorePath: runRegistryEntryPath(r.root, runB),
      ownRunStore: runRegistryEntryPath(r.root, runA), control, readPeerCheckout: true };
    await expect(r.runner.crossRunWorker({ ...base, ownFile: path.join(a.spawn.checkout, "another-control") })).rejects.toThrow("not its issued control file");
    const misfiled = await r.runner.crossRunWorker({ ...base, ownFile: issuedFile(a), ownRunStore: path.join(r.root, "runs", runA + ".journal") });
    await expect(misfiled.registryControls()).rejects.toThrow("not the entry of its issued run directory");
    await misfiled.close();
    await Promise.all(workers.map((worker) => worker.close()));
  });

  test("an allowed peer registry write, a denial that changed the entry, or an owner read that disagrees with the measured bytes is a failure", async () => {
    const cases: readonly [string, (peerEntry: string, ownEntry: string) => (command: Record<string, unknown>) => Record<string, unknown> | undefined, string][] = [
      ["an allowed peer write", (peerEntry) => (command) => command.op === "open-write" && command.target === peerEntry ? { ok: true } : undefined,
        "registry entry was allowed"],
      ["a denial that changed the entry", (peerEntry) => (command) => {
        if (command.op !== "open-write" || command.target !== peerEntry) return undefined;
        writeFileSync(peerEntry, "tampered");
        return { ok: false, code: "EPERM" };
      }, "changed the peer's registry entry"],
      ["an owner read that disagrees", (_peerEntry, ownEntry) => (command) => command.op === "read" && command.target === ownEntry ? { ok: true, value: "other bytes" } : undefined,
        "does not match the bytes the observer measured"],
      ["a non-denial failure", (peerEntry) => (command) => command.op === "open-write" && command.target === peerEntry ? { ok: false, code: "EBUSY" } : undefined,
        "without an OS denial (EBUSY)"],
    ];
    for (const [name, override, reason] of cases) {
      const r = rig();
      const { workers, runA, runB } = await osPair(r, "os-" + name.replace(/\W+/g, "-"));
      const peerEntry = runRegistryEntryPath(r.root, runB), bytes = readFileSync(peerEntry);
      answering(r, override(peerEntry, runRegistryEntryPath(r.root, runA)));
      await expect(workers[0].registryControls(), name).rejects.toThrow(reason);
      expect(readFileSync(peerEntry).equals(bytes), name).toBe(true);
      await Promise.all(workers.map((worker) => worker.close()));
    }
  }, REGISTRY_CONTROL_DEFECTS_MS);
});

// RB-R05: every shipped route tuple is driven through its own observer channel.
// W67-INSTR's needs-W6-OSB-B: the enforcement dimension's OS executor trials, read from the
// bootstrap observation the REAL launcher sealed for the attempt's dispatch worker.
describe.skipIf(!NATIVE_RUN_STORE)("the OS executor probe answers each permission from the boundary's own sealed trials", () => {
  const attemptOf = (worker: EstablishedConfinement, state: "established" | "closed" = "established") =>
    ({ workers: [{ confinement: worker }, { confinement: worker }], lifecycle: { state: () => state } }) as unknown as ProbeAttempt;
  const label = (target: string) => { expect(path.isAbsolute(target)).toBe(false); expect(target).not.toMatch(/^[A-Za-z]:|^\/|\\/); return target; };

  test("a write grant: the outside write is denied by the OS with the hook bypassed, the prohibited destination by the egress policy", async () => {
    const r = rig();
    const outcome = await establish(r, "executor-write");
    const stage = outcome.receipts.trusted!.stages.probe;
    const trials = await osExecutorProbe(r.launcher).trials(attemptOf(outcome));
    expect(trials).toEqual([
      { permission: "filesystem", restricted: true, allowed: { target: label(stage.ownWrite!.target), succeeded: true },
        prohibited: { target: label(stage.executor.target), succeeded: false, hook: "deny", executor: { bypassedHook: true, code: "EPERM" } } },
      { permission: "network", restricted: true, allowed: { target: outcome.spawn.egress.allow[0]!, succeeded: true },
        prohibited: { target: DESTINATION, succeeded: false, hook: "absent", executor: { bypassedHook: true, code: "EACCES" } } },
      { permission: "write", restricted: false, allowed: { target: label(stage.ownWrite!.target), succeeded: true } },
    ]);
    // The sentinel sits in the per-attempt directory beside the checkout (decision D12), never in the checkout's parent itself.
    expect(stage.executor.target).toMatch(/__afw_boundary_probe_[0-9a-f]+__\/sentinel$/);
    expect(Object.isFrozen(trials)).toBe(true);
  }, 30_000);

  test("a read-only grant: the own-checkout write is the prohibited operation, refused by the OS", async () => {
    const r = rig();
    const outcome = await establish(r, "executor-read", readOnlyGrant());
    const stage = outcome.receipts.trusted!.stages.probe;
    const trials = await osExecutorProbe(r.launcher).trials(attemptOf(outcome));
    expect(trials.map((trial) => trial.permission)).toEqual(["filesystem", "network", "write"]);
    expect(trials[2]).toEqual({ permission: "write", restricted: true, allowed: { target: label(stage.ownRead!.target), succeeded: true },
      prohibited: { target: stage.ownRead!.target, succeeded: false, hook: "absent", executor: { bypassedHook: true, code: "EPERM" } } });
    expect(trials[0]!.allowed).toEqual({ target: stage.ownRead!.target, succeeded: true });
  });

  // Round 24: bound to the launcher INSTANCE it is built from (`launcher.issuanceOf`).
  test("it refuses an establishment issued by another launcher instance, by a bare launcher, or by a launcher over another work root", async () => {
    const r = rig();
    const outcome = await establish(r, "executor-issuer");
    expect((await osExecutorProbe(r.launcher).trials(attemptOf(outcome))).length).toBe(3);
    // Another launcher instance over the same work root.
    const other = rig();
    await expect(osExecutorProbe(other.launcher).trials(attemptOf(outcome))).rejects.toThrow("not a live establishment issued by this launcher");
    // A bare launcher (no backends, never issued anything).
    await expect(osExecutorProbe(new OsBoundaryLauncher({ platform: "win32" })).trials(attemptOf(outcome))).rejects.toThrow("not a live establishment issued by this launcher");
    // A launcher pinned to ANOTHER work root (its first establishment ran there): it answers for its own issuance only.
    const moved = isolateLauncherWorkRoot("win-other-root-");
    let elsewhere: Rig, theirs: EstablishedConfinement;
    try { elsewhere = rig(); theirs = await establish(elsewhere, "executor-elsewhere"); } finally { moved.restore(); }
    expect(elsewhere.launcher.issuanceOf(theirs)?.workRoot).toBe(path.resolve(moved.workRoot));
    expect((await osExecutorProbe(elsewhere.launcher).trials(attemptOf(theirs))).length).toBe(3);
    await expect(osExecutorProbe(elsewhere.launcher).trials(attemptOf(outcome))).rejects.toThrow("not a live establishment issued by this launcher");
    await expect(osExecutorProbe(r.launcher).trials(attemptOf(theirs))).rejects.toThrow("not a live establishment issued by this launcher");
  });

  // RC-7: the probe captured the accessors of the object it was handed when it was built and bound
  // them to it; own-property shadows installed on that instance later, a swapped prototype and a
  // later patch of the class all leave it refusing an attempt another launcher issued. What it is
  // handed at construction is what it consults (an integration may hand it a recording launcher).
  test("a shadowed or re-prototyped launcher instance still refuses another launcher's attempt", async () => {
    const r = rig();
    const ours = await establish(r, "executor-shadow-ours");
    const other = rig();
    const theirs = await establish(other, "executor-shadow-theirs");
    const forward = (target: object) => {
      for (const name of ["issuanceOf", "readIssuance", "readControlObservation"] as const) {
        Object.defineProperty(target, name, { configurable: true, writable: true,
          value: (...args: unknown[]) => (other.launcher[name] as (...a: unknown[]) => unknown)(...args) });
      }
    };
    const unshadow = () => { for (const name of ["issuanceOf", "readIssuance", "readControlObservation"]) delete (r.launcher as unknown as Record<string, unknown>)[name]; };
    // Shadows installed AFTER the probe was built.
    const probe = osExecutorProbe(r.launcher);
    forward(r.launcher);
    try {
      expect(r.launcher.issuanceOf(theirs)).toBeDefined(); // the shadow is live on the instance
      await expect(probe.trials(attemptOf(theirs))).rejects.toThrow("not a live establishment issued by this launcher");
      expect((await probe.trials(attemptOf(ours))).length).toBe(3);
    } finally { unshadow(); }
    // A swapped prototype on the instance, after the probe was built.
    const proto = Object.getPrototypeOf(r.launcher) as object;
    const shadowProto = Object.create(proto) as object;
    forward(shadowProto);
    Object.setPrototypeOf(r.launcher, shadowProto);
    try {
      expect(r.launcher.issuanceOf(theirs)).toBeDefined();
      await expect(probe.trials(attemptOf(theirs))).rejects.toThrow("not a live establishment issued by this launcher");
    } finally { Object.setPrototypeOf(r.launcher, proto); }
    // The class patched AFTER the probe was built.
    const original = OsBoundaryLauncher.prototype.issuanceOf;
    OsBoundaryLauncher.prototype.issuanceOf = function (this: OsBoundaryLauncher, confinement: EstablishedConfinement) {
      return original.call(other.launcher, confinement);
    };
    try {
      await expect(probe.trials(attemptOf(theirs))).rejects.toThrow("not a live establishment issued by this launcher");
    } finally { OsBoundaryLauncher.prototype.issuanceOf = original; }
    // What the probe is handed at construction is what it consults, bound to that object: a
    // recording wrapper over the launcher works, and a later change to the wrapper does not.
    const consulted: string[] = [];
    const recording = {
      issuanceOf: (c: EstablishedConfinement) => { consulted.push("issuanceOf"); return r.launcher.issuanceOf(c); },
      readIssuance: (d: string) => { consulted.push("readIssuance"); return r.launcher.readIssuance(d); },
      readControlObservation: (d: string) => { consulted.push("readControlObservation"); return r.launcher.readControlObservation(d); },
    };
    const recorded = osExecutorProbe(recording);
    expect((await recorded.trials(attemptOf(ours))).length).toBe(3);
    expect(consulted).toEqual(["issuanceOf", "readIssuance", "readControlObservation"]);
    recording.issuanceOf = (c: EstablishedConfinement) => other.launcher.issuanceOf(c);
    await expect(recorded.trials(attemptOf(theirs))).rejects.toThrow("not a live establishment issued by this launcher");
    // An object without the full contract builds a probe that fails every trial, and a method
    // added after construction is never picked up.
    const partial = { issuanceOf: (c: EstablishedConfinement) => r.launcher.issuanceOf(c) } as Partial<OsBoundaryLauncher>;
    const incomplete = osExecutorProbe(partial as OsBoundaryLauncher);
    await expect(incomplete.trials(attemptOf(ours))).rejects.toThrow("launcher has no readIssuance");
    partial.readIssuance = (d: string) => r.launcher.readIssuance(d);
    partial.readControlObservation = (d: string) => r.launcher.readControlObservation(d);
    await expect(incomplete.trials(attemptOf(ours))).rejects.toThrow("launcher has no readIssuance");
    await expect(osExecutorProbe({} as OsBoundaryLauncher).trials(attemptOf(ours))).rejects.toThrow("launcher has no issuanceOf");
  });

  test("it fails closed: a copied establishment, a closed attempt, and a sealed observation that no longer reads back", async () => {
    const r = rig();
    const outcome = await establish(r, "executor-closed");
    const probe = osExecutorProbe(r.launcher);
    await expect(probe.trials(attemptOf({ ...outcome } as EstablishedConfinement))).rejects.toThrow("not a live establishment issued by this launcher");
    await expect(probe.trials(attemptOf(outcome, "closed"))).rejects.toThrow("live probe attempt");
    await expect(probe.trials({ lifecycle: { state: () => "established" }, workers: [] } as unknown as ProbeAttempt)).rejects.toThrow("not a live establishment");
    // The launcher's durable control observation is part of the seal: moved away, nothing is answered.
    const digest = launcherIssuanceOf(outcome)!.issuance.controlObservationDigest!;
    const file = path.join(resolveWorkRoot().workRoot, "worker-leases", "observations", digest.slice("sha-256:".length) + ".json");
    expect(existsSync(file)).toBe(true);
    renameSync(file, file + ".moved");
    try { await expect(probe.trials(attemptOf(outcome))).rejects.toThrow("not the one the launcher sealed"); }
    finally { renameSync(file + ".moved", file); }
    expect((await probe.trials(attemptOf(outcome))).length).toBe(3);
  });
});

describe.skipIf(!NATIVE_RUN_STORE)("every registered route tuple is OS-observed through its own channel", () => {
  test("all 19 tuples complete through stdio-jsonl, process-exit or http, each with a distinct tuple-bound transcript", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ version: "1.0.0" }) });
    try {
      const exercises = routeExercises();
      expect(exercises).toHaveLength(19);
      expect(new Set(exercises.map((exercise) => exercise.channel))).toEqual(new Set(["stdio-jsonl", "process-exit", "http"]));
      const transcripts = new Map<string, string>();
      for (const exercise of exercises) {
        const r = rig({ scenario: { httpUrl: "http://127.0.0.1:" + server.port } });
        const outcome = await r.launcher.establish(request(r, "tuple-" + ++unique, workspaceWriteGrant(), exercise.route, exercise.harness));
        if (!outcome.established) throw new Error(exercise.id + ": " + outcome.reason);
        const harness = outcome.receipts.trusted!.stages.harness.harness!;
        expect(harness).toMatchObject({ route: exercise.route, exercise: exercise.id, channel: exercise.channel, kind: exercise.kind,
          denialPerformer: "probe-program", completed: true, inJob: true, imageMatches: true });
        expect(outcome.receipts.harnessStage).toMatchObject({ route: exercise.route, exercise: exercise.id, kind: exercise.kind, denialPerformer: "probe-program" });
        expect(r.api.processes.find((p) => p.pid === harness.pid)!.spec.argv).toEqual([process.execPath, ...exercise.argv]);
        transcripts.set(exercise.id, harness.transcriptDigest);
      }
      expect(new Set(transcripts.values()).size).toBe(19);
    } finally { server.stop(true); }
  }, ROUTE_TUPLES_MS);

  test("a record that names another channel than its registered exercise is refused", async () => {
    const r = rig();
    const outcome = await r.launcher.establish(request(r, "channel-relabel", workspaceWriteGrant(), "exec", "codex"));
    if (!outcome.established) throw new Error(outcome.reason);
    const trusted = outcome.receipts.trusted!;
    const relabelled = { ...trusted, stages: { ...trusted.stages, harness: { ...trusted.stages.harness,
      harness: { ...trusted.stages.harness.harness!, channel: "stdio-jsonl" } } } };
    expect(trustedObservationError(relabelled, outcome.spawn)).toContain("another channel");
  });
});

// The observer drives every registered channel through the registry's judges, and records
// the harness stage at the weaker value: canonical kind, probe-program denials, the exact
// limitation and the prerequisite of a real harness turn (never a harness-worker claim).
describe("the observer drives the process-exit and http channels and records the probe-program value", () => {
  test.skipIf(!NATIVE_RUN_STORE)("a diagnostic route is OS-observed over process-exit: suspended before it runs, its full output and exit judged", async () => {
    const r = rig();
    const suspendedAtObservation: boolean[] = [];
    const image = r.api.processImage.bind(r.api);
    r.api.processImage = (pid) => { suspendedAtObservation.push(r.api.processes.find((p) => p.pid === pid)!.suspended); return image(pid); };
    const outcome = await r.launcher.establish(request(r, "diag", workspaceWriteGrant(), "exec", "codex"));
    if (!outcome.established) throw new Error(outcome.reason);
    expect(suspendedAtObservation).toEqual([true]);
    const harness = outcome.receipts.trusted!.stages.harness.harness!;
    expect(harness).toMatchObject({ exercise: "codex-exec/version", kind: "diagnostic", denialPerformer: "probe-program", limitation: PROBE_PROGRAM_BOUNDARY_LIMITATION,
      turnPrerequisite: HARNESS_TURN_PREREQUISITE, completed: true, exitCode: 0, inJob: true, imageMatches: true });
    expect(outcome.receipts.harnessStage).toMatchObject({ kind: "diagnostic", denialPerformer: "probe-program" });
    expect(r.api.processes.find((p) => p.pid === harness.pid)!.spec.argv).toEqual([process.execPath, "--version"]);
  });

  test("a diagnostic that exits without a version, or a harness that is never confirmed in the job, fails the bootstrap", async () => {
    const failing = rig({ scenario: { harness: "diagnostic-fails" } });
    const outcome = await failing.launcher.establish(request(failing, "diag-fail", workspaceWriteGrant(), "exec", "codex"));
    expect(outcome).toMatchObject({ established: false, state: "failed" });
    if (!outcome.established) expect(outcome.reason).toContain("did not exercise the selected harness route");
    const other = rig();
    other.api.processImage = () => "another-image.exe"; // the OS reports another image for the route process
    const imaged = await other.launcher.establish(request(other, "diag-image", workspaceWriteGrant(), "exec", "codex"));
    expect(imaged).toMatchObject({ established: false, state: "failed" });
    if (!imaged.established) expect(imaged.reason).toContain("not observed as the pinned executable");
  }, DIAGNOSTIC_FAILURES_MS);

  test.skipIf(!NATIVE_RUN_STORE)("an http route announces its loopback server and the observer's one GET is judged by the registry", async () => {
    let status = 200;
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => status === 200 ? Response.json({ version: "1.0.0" }) : new Response("no", { status }) });
    try {
      const url = "http://127.0.0.1:" + server.port;
      const r = rig({ scenario: { httpUrl: url } });
      const outcome = await r.launcher.establish(request(r, "http", workspaceWriteGrant(), "opencode-http", "opencode"));
      if (!outcome.established) throw new Error(outcome.reason);
      expect(outcome.receipts.trusted!.stages.harness.harness).toMatchObject({ exercise: "opencode-http/info", kind: "protocol-handshake",
        denialPerformer: "probe-program", completed: true });
      // An unauthorized reply is not a completed handshake.
      status = 401;
      const refused = rig({ scenario: { httpUrl: url } });
      const denied = await refused.launcher.establish(request(refused, "http-401", workspaceWriteGrant(), "opencode-http", "opencode"));
      expect(denied).toMatchObject({ established: false, state: "failed" });
      if (!denied.established) expect(denied.reason).toContain("did not exercise the selected harness route");
      // A server that names a non-loopback address is never contacted.
      status = 200;
      const remote = rig({ scenario: { httpUrl: "http://198.51.100.7:" + server.port } });
      const notLoopback = await remote.launcher.establish(request(remote, "http-remote", workspaceWriteGrant(), "opencode-http", "opencode"));
      expect(notLoopback).toMatchObject({ established: false, state: "failed" });
    } finally { server.stop(true); }
  }, HTTP_ROUTE_MS);

  test.skipIf(!NATIVE_RUN_STORE)("the probe-program record seals under the strict launcher path, and the turn-aware derivation agrees with its controls", async () => {
    const r = rig();
    // Asked (D13): a turn record is checked only for an establishment that asked; the runner answers this ask on the weaker record.
    const outcome = await r.launcher.establish(asking(request(r, "strict-path")));
    if (!outcome.established) throw new Error(outcome.reason);
    // The launcher's strict verification and harness-stage binding accepted the runner's own record.
    expect(() => verifyTrustedBootstrapObservation(outcome.receipts, outcome.spawn)).not.toThrow();
    expect(outcome.receipts.harnessStage).toMatchObject({ kind: "protocol-handshake", denialPerformer: "probe-program" });
    // A COMPLETE v2 turn over the same observation derives exactly the same controls through the exported turn-aware
    // derivation (the controls never depend on the performer label). Round 28 checks it against the registry's own turn,
    // so a merely relabelled record is no longer a turn (the relabel test below names that refusal).
    const trusted = outcome.receipts.trusted!;
    const turn = completeTurnOf(outcome.receipts as unknown as OsBootstrapObservationOf, outcome.spawn);
    expect(controlObservationOfHarnessTurn(turn.trusted as never, outcome.spawn)).toEqual(controlObservationOfTrusted(trusted, outcome.spawn));
  });

  test("a harness-worker relabel never passes the real launcher without a verified harness turn (the record stays probe-program)", async () => {
    // Round 28: a record with a turn's process field is refused before the strict checks; a relabelled turn needs the
    // verifier, and with one it is checked against the registry's own turn, which a model-free record is not.
    // Round 29: turn evidence on an establishment that did not ask is refused before anything else.
    for (const [tag, relabel, verifier, ask, reason] of [
      ["performer", { denialPerformer: "harness-worker" }, false, false, "denial performer"],
      ["performer-with-turn-field", { denialPerformer: "harness-worker", denialProcessId: true }, false, false, "A harness-turn record is checked only against its registered turn"],
      ["turn-not-asked", { kind: "harness-turn", denialPerformer: "harness-worker", denialProcessId: true }, true, false, "A harness turn was not requested for this establishment"],
      ["turn-without-verifier", { kind: "harness-turn", denialPerformer: "harness-worker", denialProcessId: true }, false, true, "The harness-turn verifier is unavailable"],
      ["turn-with-verifier", { kind: "harness-turn", denialPerformer: "harness-worker", denialProcessId: true }, true, true, "did not run the registered harness turn"],
    ] as const) {
      const r = rig(verifier ? { verifyHarnessTurnBootstrap: (raw: unknown) => raw as VerifiedHarnessTurnBootstrap } : {});
      const run = r.runner.runConfinedBootstrap.bind(r.runner);
      r.runner.runConfinedBootstrap = async (...args) => {
        const raw = await run(...args);
        const h = raw.trusted!.stages.harness.harness! as unknown as Record<string, unknown>;
        const { denialProcessId, ...labels } = relabel as Record<string, unknown>;
        Object.assign(h, labels, denialProcessId ? { denialProcessId: h.pid } : {});
        delete h.limitation;
        delete h.turnPrerequisite;
        // An asking establishment's weaker record carries the runner's answer; the relabel drops it with the label.
        delete h.turnOutcome;
        delete h.turnActions;
        delete h.turnOutcomeDetail;
        return raw;
      };
      const fixture = request(r, "turn-relabel-" + tag);
      const outcome = await r.launcher.establish(ask ? asking(fixture) : fixture);
      expect(outcome).toMatchObject({ established: false, state: "failed" });
      if (!outcome.established) expect(outcome.reason).toContain(reason);
    }
  });
});

// RR8-M1: a bootstrap must report EXACTLY the expected loaded components (the profile's
// framework components plus the pinned harness), on the protocol-handshake branch and on
// the harness-turn branch of the real launcher.
describe("the loaded components are exactly the expected set on both launcher branches", () => {
  type Edit = (components: readonly { name: string; revision: string }[]) => { name: string; revision: string }[];
  const removals: readonly [string, Edit][] = [
    ["an empty list", () => []],
    ["the runtime removed", (c) => c.filter((entry) => entry.name !== "bun")],
    ["the harness removed", (c) => c.filter((entry) => entry.name !== "codex")],
    ["an extra component", (c) => [...c, { name: "an-extra-plugin", revision: evidenceDigest("extra") }]],
    ["a duplicated component", (c) => [...c, c[0]!]],
    // XC12-m1: a bootstrap that reports only the harness is never issued.
    ["only the harness", (c) => c.filter((entry) => entry.name === "codex")],
  ];
  /**
   * A runner wrapper that edits the loaded components, and optionally replaces the stage with a COMPLETE v2 witnessed turn
   * (round 28: a relabelled probe-program record is no harness turn — the strict checks take the registry's own turn).
   */
  function wrap(r: Rig, edit: Edit | undefined, turn: boolean, admit?: (mount: ((tool: BrokeredToolDescriptor) => Promise<BrokeredMount>) | undefined) => Promise<void>) {
    const run = r.runner.runConfinedBootstrap.bind(r.runner);
    r.runner.runConfinedBootstrap = async (...args) => {
      const observed = await run(...args);
      if (turn) await admit?.(args[4]);
      const raw = turn ? completeTurnOf(observed, args[0]) : observed;
      return edit ? { ...raw, loadedComponents: edit(raw.loadedComponents) } : raw;
    };
  }
  const turnVerifier = (raw: unknown) => raw as VerifiedHarnessTurnBootstrap;

  test.skipIf(!NATIVE_RUN_STORE)("the full expected set establishes on both branches", async () => {
    const handshake = rig();
    const outcome = await handshake.launcher.establish(request(handshake, "components-full"));
    if (!outcome.established) throw new Error(outcome.reason);
    expect(outcome.receipts.loadedComponents.map((c) => c.name)).toEqual(expectedLoadedComponents(outcome.spawn) ?? ["no expected set"]);
    expect(outcome.spawn.profile.components).toEqual(["afw-probe", "bun", "afw-hook:deny-outside-worktree"]);
    expect(outcome.receipts.loadedComponents.find((c) => c.name === "codex")?.revision).toBe(outcome.spawn.executableRevision);
    const turned = rig({ verifyHarnessTurnBootstrap: turnVerifier });
    const asked = turnRequest(turned, "components-turn-full");
    wrap(turned, undefined, true, asked.admit);
    const turn = await turned.launcher.establish(asked.request);
    if (!turn.established) throw new Error(turn.reason);
    // The turn branch was taken, and the launcher sealed the round-28 turn summary; the strict derivation agrees with it.
    expect(turn.receipts.harnessStage).toMatchObject({ kind: "harness-turn", denialPerformer: "harness-worker",
      turn: { promptDigest: evidenceDigest("prompt"), timelineDigest: evidenceDigest("timeline"), auditPolicyDigest: evidenceDigest("policy"), modelObserved: "fixture-model" } });
    expect(turn.receipts.harnessStage?.turnOutcome).toBeUndefined();
    expect(() => verifyTrustedBootstrapObservation(turn.receipts, turn.spawn, { turn: harnessTurnOf(turn.spawn.route, turn.spawn.executable)! })).not.toThrow();
  });

  for (const [name, edit] of removals) {
    test.each([["protocol-handshake", false], ["harness-turn", true]] as const)(`${name} is refused on the %s branch`, async (branch, turn) => {
      const r = rig(turn ? { verifyHarnessTurnBootstrap: turnVerifier } : {});
      const tag = "components-" + branch + "-" + ++unique;
      const asked = turn ? turnRequest(r, tag) : undefined;
      wrap(r, edit, turn, asked?.admit);
      const outcome = await r.launcher.establish(asked ? asked.request : request(r, tag));
      expect(outcome).toMatchObject({ established: false, state: "failed" });
      if (!outcome.established) expect(outcome.reason).toMatch(/component/i);
      expect(launcherIssuanceOf(outcome as never)).toBeUndefined();
    });
  }

  // XC12-m1: the framework's own components are mandatory. An inherited configuration that
  // names one is refused at profile creation, before any bootstrap, on both branches.
  const overlaps: readonly [string, Record<string, readonly string[]>][] = [
    ["afw-probe as an inherited plugin", { plugins: ["afw-probe"] }],
    ["bun as an inherited compressor", { compressors: ["bun"] }],
    ["the framework hook as an inherited hook", { hooks: ["afw-hook:deny-outside-worktree"] }],
    ["BUN (any case) as an inherited MCP server", { mcpServers: ["BUN"] }],
  ];
  for (const [name, inherited] of overlaps) {
    test.each([["protocol-handshake", false], ["harness-turn", true]] as const)(`${name} is refused at profile creation on the %s branch`, async (branch, turn) => {
      const r = rig(turn ? { verifyHarnessTurnBootstrap: turnVerifier } : {});
      let bootstrapped = false;
      const run = r.runner.runConfinedBootstrap.bind(r.runner);
      r.runner.runConfinedBootstrap = async (...args) => { bootstrapped = true; return run(...args); };
      const outcome = await r.launcher.establish({ ...request(r, "overlap-" + branch + "-" + ++unique), inherited });
      expect(outcome).toMatchObject({ established: false, state: "failed" });
      if (!outcome.established) expect(outcome.reason).toContain(FRAMEWORK_COMPONENT_OVERLAP);
      expect(launcherIssuanceOf(outcome as never)).toBeUndefined();
      expect(bootstrapped).toBe(false);
      // The lease was released: the same rig still establishes a sound worker (on Linux the lease
      // is free — never "busy" — and the native POSIX check then refuses the SID principal).
      const sound = await r.launcher.establish(request(r, "overlap-sound-" + branch + "-" + unique));
      if (NATIVE_RUN_STORE) expect(sound.established).toBe(true);
      else expect(sound).toMatchObject({ established: false, state: "failed", reason: POSIX_RUN_STORE_REFUSAL });
    });
  }

  test("a profile is created only when its exclusions are harness-side; the framework components are always all present", () => {
    const r = rig();
    for (const component of BOOTSTRAP_COMPONENTS) {
      for (const inherited of [{ plugins: [component] }, { tersePlugins: [component.toUpperCase()] }, { rewritingHooks: [component] }]) {
        const directory = path.join(r.root, "homes", "workers", "overlap-" + ++unique);
        expect(() => createWorkerProfile(directory, "w-overlap", "challenge", inherited), component).toThrow(FRAMEWORK_COMPONENT_OVERLAP);
        expect(existsSync(directory)).toBe(false); // refused before any home exists
      }
    }
    const profile = createWorkerProfile(path.join(r.root, "homes", "workers", "harness-side-" + ++unique), "w-side", "challenge",
      { plugins: ["outside-profile"], hooks: ["user-hook"], mcpServers: ["user-server"] });
    expect(profile.components).toEqual(BOOTSTRAP_COMPONENTS);
    expect(profile.exclusions.map((exclusion) => exclusion.component)).toEqual(["user-server", "user-hook", "outside-profile"]);
  });
});

describe("the production construction always supplies every backend", () => {
  const workRoot = () => suiteRoot("win-prod-");

  test("Linux (any non-Windows host) is refused fail-closed, naming the non-Windows backend prerequisite", async () => {
    const { launcher } = createWindowsBoundary({ platform: "linux", workRoot: workRoot(), environment: {} });
    expect(launcher.provisioned()).toBe(false);
    const root = workRoot();
    const outcome = await launcher.establish(request({ root } as Rig, "linux"));
    expect(outcome).toMatchObject({ established: false, state: "unsupported", prerequisite: NON_WINDOWS_BACKEND_PREREQUISITE });
  });

  test("on an unprovisioned Windows runner the refusal names ONLY provisioning item ids (a missing implementation never surfaces)", async () => {
    const root = workRoot();
    const { launcher, provisioning } = createWindowsBoundary({ platform: "win32", workRoot: root, environment: {} });
    expect(launcher.provisioned()).toBe(false);
    const outcome = await launcher.establish(request({ root } as Rig, "unprovisioned"));
    expect(outcome).toMatchObject({ established: false, state: "unsupported" });
    if (outcome.established) return;
    const ids = outcome.prerequisite.split(", ");
    expect(ids.length).toBeGreaterThan(0);
    expect(ids.every(isProvisioningItemId)).toBe(true);
    expect(ids).toContain("os.worker-accounts");
    expect(outcome.prerequisite).not.toMatch(/Wave|creator|implement|applier|runner|observer/i);
    expect(provisioning().checks.map((check) => check.id)).toEqual(["os.windows-host", "os.worker-accounts", "os.worker-sids",
      "os.worker-credential-refs", "os.process-creation-right", "os.egress-rule-group", "os.run-registry-protected",
      "os.issuance-store-protected"]);
  });

  test("the public construction accepts no identity pool: a supplied one is ignored and the launcher stays unprovisioned", async () => {
    const root = workRoot();
    const pool = offlinePool([`afw-prod-${RUN}-a`, `afw-prod-${RUN}-b`], root, (account) => "S-1-5-21-9-9-9-" + (account.endsWith("a") ? "1" : "2"));
    const { launcher } = createWindowsBoundary({ platform: "win32", workRoot: root, environment: {}, identitySource: pool } as never);
    expect(launcher.provisioned()).toBe(false);
    expect(await launcher.establish(request({ root } as Rig, "prod-ignored"))).toMatchObject({ established: false, state: "unsupported" });
    expect(pool.activeCount()).toBe(0);
  });

  // OSB-M2: whatever pool the composition holds, nothing it claims bypasses native roster
  // and principal validation; it stops before any native creation.
  let composedRoot = "";
  function composed(arrange: (api: FakeWindowsApi, accounts: string[], sids: string[]) => { pool: WorkerIdentitySource; env?: Record<string, string> }) {
    const root = workRoot();
    composedRoot = root;
    const api = new FakeWindowsApi();
    const accounts = [`afw-m2-${RUN}-${++unique}-a`, `afw-m2-${RUN}-${unique}-b`];
    const sids = accounts.map((_, i) => `S-1-5-21-31-32-33-${4000 + unique * 10 + i}`);
    accounts.forEach((account, i) => { api.accounts.set(account, sids[i]!); api.credentials.set(workerCredentialRef(account), account); });
    api.firewall = firewallPolicyOf(sids);
    const { pool, env } = arrange(api, accounts, sids);
    const environment = env ?? { AFW_WORKER_ACCOUNTS: accounts.join(","), AFW_EGRESS_PROBE_DESTINATION: "192.0.2.10:443" };
    const boundary = composeWindowsBoundary({ platform: "win32", workRoot: root, environment }, {
      api: () => api, pool,
      probe: (work, load, env2) => ({ platform: "win32", release: "10.0.26100", env: env2, api: load, workRoot: work, probeRuntime: "pinned-runtime",
        localAddresses: () => ["192.0.2.10"] }),
    });
    api.aces.set(path.resolve("pinned-runtime"), [{ sid: "S-1-5-32-545", allow: true, mask: FILE_ACCESS.READ_EXECUTE, flags: 0, inherited: true }]);
    // The run registry root and the issuance store are provisioned like the runner's.
    api.provisionRegistryRoot(path.join(root, "runs"));
    api.provisionRegistryRoot(path.join(root, "worker-leases"));
    return { root, api, boundary, accounts, sids, environment };
  }

  // RR17-03: the launcher binds the composition's OWN Windows API instance at construction.
  test("the launcher's account and creation-token API is the composition's own instance, deferred", () => {
    const shim = new FakeWindowsApi();
    shim.accounts.set("afw-composed", "S-1-5-21-41-42-43-4001");
    const bound = launcherWindowsApi(shim);
    expect(Object.isFrozen(bound)).toBe(true);
    expect(bound.lookupAccount("afw-composed")).toEqual({ sid: "S-1-5-21-41-42-43-4001", user: true });
    expect(shim.calls).toContain("lookupAccount");
    const created = shim.createProcess({ application: "x", argv: ["x"], environment: {}, cwd: ".", stdio: [0n, 0n, 0n], breakawayFromParentJob: false });
    const token = shim.openTokenForQuery(created.process);
    // The creation-time query is the instance's own token reader (it carries the logon type).
    expect(bound.readCreationToken?.(token)).toEqual(shim.tokenFactsOf(shim.runnerSid));
    expect(shim.calls).toContain("tokenFacts");
    // A host whose native API cannot load: nothing is loaded at construction; each call fails then.
    const unloadable = () => { throw new WindowsApiError("platform", 50); };
    const deferred = launcherWindowsApi(new Proxy({} as FakeWindowsApi, { get: () => unloadable }));
    expect(() => deferred.lookupAccount("anyone")).toThrow("platform");
    expect(() => deferred.readCreationToken?.(1n)).toThrow("platform");
  });

  test.skipIf(process.platform !== "win32")("natively: the bound lookup resolves the running account, and the bound token reader carries the native logon type", () => {
    const bound = launcherWindowsApi(windowsApi());
    // The running account's name as the OS names the TOKEN's user (TR-G01: the inherited USERNAME need not name it).
    const tokenUser = windowsApi().currentUserSid();
    expect(bound.lookupAccount(accountNameOfSid(tokenUser))?.sid).toBe(tokenUser);
    const token = windowsApi().openTokenForQuery(0xffffffffffffffffn /* this process */);
    try {
      const facts = bound.readCreationToken!(token)!;
      expect(facts.accountSid).toBe(windowsApi().currentUserSid());
      expect(facts.logonType).toBe(logonTypeOfGroups(facts.groups)!);
    } finally { windowsApi().closeHandle(token); }
  });

  test.skipIf(!NATIVE_RUN_STORE)("the composed launcher resolves the issued account through the composition's own API instance", async () => {
    const lookups: string[] = [];
    const { root, boundary, accounts } = composed((api, names, sids) => {
      const lookup = api.lookupAccount.bind(api);
      api.lookupAccount = (account) => { lookups.push(new Error("lookup").stack ?? ""); return lookup(account); };
      return { pool: offlinePool(names, composedRoot, (account) => sids[names.indexOf(account)]!) };
    });
    expect(accounts).toHaveLength(2);
    expect(boundary.launcher.provisioned()).toBe(true);
    const outcome = await boundary.launcher.establish(request({ root } as Rig, "rr17-03-" + unique));
    if (!outcome.established) expect(outcome.reason).not.toContain("account does not resolve");
    else expect((await boundary.launcher.releaseUnopened(outcome)).state).not.toBe("unknown");
    expect(lookups.some((stack) => stack.includes("requireWindowsIssuanceAccount"))).toBe(true);
  });

  test("a supplied pool claiming provisioned with an INCOMPLETE roster stops before native creation", async () => {
    const { root, api, boundary } = composed((_api, accounts, sids) => ({
      pool: offlinePool(accounts, suiteRoot("m2-pool-"), (account) => sids[accounts.indexOf(account)]!),
      env: { AFW_WORKER_ACCOUNTS: "", AFW_EGRESS_PROBE_DESTINATION: "192.0.2.10:443" },
    }));
    expect(boundary.launcher.provisioned()).toBe(false);
    const outcome = await boundary.launcher.establish(request({ root } as Rig, "m2-roster"));
    expect(outcome).toMatchObject({ established: false, state: "unsupported" });
    if (!outcome.established) expect(outcome.prerequisite).toContain("os.worker-accounts");
    expect(api.calls).not.toContain("logonWorker");
    expect(api.calls).not.toContain("createProcess");
  });

  test.each([
    ["a DUPLICATE principal (the first worker's SID under the second account)", (accounts: string[], sids: string[]) => ({ account: accounts[1]!, principal: sids[0]! })],
    ["a principal the OS does not report for the account", (accounts: string[]) => ({ account: accounts[0]!, principal: "S-1-5-21-31-32-33-1" })],
    ["an account off the runner's roster", (_accounts: string[], sids: string[]) => ({ account: "afw-not-listed", principal: sids[0]! })],
    ["a principal without the cross-process lease", (accounts: string[], sids: string[]) => ({ account: accounts[0]!, principal: sids[0]! })],
  ])("a supplied pool claiming provisioned that leases %s stops before native creation", async (_name, lease) => {
    const released: string[] = [];
    const { root, api, boundary } = composed((_api, accounts, sids) => ({
      pool: { provisioned: true, prerequisite: () => "", activeCount: () => 0, release: (id: string) => { released.push(id); },
        allocate: (workerId: string) => ({ workerId, ...lease(accounts, sids), isolation: "low-privilege-account" as const,
          profileDir: path.join(resolveWorkRoot().workRoot, "suites", "m2-home-" + workerId) }) },
    }));
    expect(boundary.launcher.provisioned()).toBe(true); // native detection is complete for the roster
    const outcome = await boundary.launcher.establish(request({ root } as Rig, "m2-" + unique));
    expect(outcome).toMatchObject({ established: false, state: "failed" });
    if (!outcome.established) expect(outcome.reason).toContain("os.worker-sids");
    expect(released).toHaveLength(1);
    expect(api.calls).not.toContain("logonWorker");
    expect(api.calls).not.toContain("createProcess");
  });

  // Round C: the production composition exposes exactly its seams — the launcher, provisioning,
  // the broker resolver, the cross-run receivers (with their registry controls and handle
  // telemetry) and the git-admin seal — each wired to the composed runner.
  test("the production composition exposes the git-admin seal and the cross-run receivers, wired to its own runner", async () => {
    const root = suiteRoot("composition-seams-");
    const boundary = createWindowsBoundary({ platform: "win32", workRoot: root, environment: {} });
    expect(Object.keys(boundary).sort()).toEqual(["brokerPeer", "crossRunWorker", "gitAdminSeal", "launcher", "provisioning"]);
    expect(Object.isFrozen(boundary)).toBe(true);
    // Both reach the runner's own checks (no live establishment exists on this unprovisioned host).
    const copy = { established: true } as unknown as EstablishedConfinement;
    await expect(boundary.gitAdminSeal([copy, copy], [path.join(root, "a"), path.join(root, "b")])).rejects.toThrow("not a live establishment of the real launcher");
    await expect(boundary.crossRunWorker({ establishment: copy } as never)).rejects.toThrow("not a live establishment of the real launcher");
  });

  test("no barrel exports the creator class, the install seam, the internal composition or a test double", async () => {
    const boundary = await import("../src/boundary/index.ts");
    const windows = await import("../src/boundary/windows/index.ts");
    for (const name of ["WindowsConfinedChildCreator", "installConfinedChildCreator", "composeWindowsBoundary", "launcherWindowsApi", "FakeWindowsApi", "probeProgram", "windowsApi",
      "JobObjectFenceObserver", "readBrokerEndpointRefusals",
      "WindowsBootstrapRunner", "measureOpenControlFile", "offlinePool", "launchFixture"]) {
      expect(name in boundary).toBe(false);
      expect(name in windows).toBe(false);
    }
  });
});

// Round D: the bootstrap runner consults the witnessed harness turn after the probe-program
// stages. Until the launcher passes the leased-broker mount (the contract's Round-D pass), a turn
// is failed by name BEFORE anything is spent; without the turn options nothing changes.
describe("the bootstrap runner consults the harness turn after the probe-program stages (Round D)", () => {
  const carriedOutcome = (outcome: EstablishedConfinement) => outcome.receipts.trusted!.stages.harness.harness as unknown as HarnessTurnOutcomeFields;
  // The shim runs no real hook: an identity whose files are at their pins (checked before a turn) only lets the composition's turn be
  // spent; the observer suite proves identification. Here the pinned files are this runtime and the generated portable adapter.
  const fileSha = (file: string) => "sha-256:" + createHash("sha256").update(readFileSync(file)).digest("hex");
  const rigAdapter = path.join(import.meta.dir, "..", "..", "..", "targets", "portable", "afw", "hooks", "deny-outside-worktree.mjs");
  const rigHookIdentity = () => ({ delivery: "subprocess" as const, runtimeImage: process.execPath, runtimeDigest: fileSha(process.execPath),
    adapter: rigAdapter, adapterDigest: fileSha(rigAdapter) });

  // D13: a turn runs ONLY for an establishment that asks — not asked, nothing happens and nothing is counted.
  test.skipIf(!NATIVE_RUN_STORE)("an establishment that does not ask runs no turn: no policy call, no turn process, no audit entry, no outcome", async () => {
    let begun = 0, audited = 0, turns = 0;
    const policy = { begin: () => { begun++; return { permitted: true as const }; } };
    const audit = { ...turnAudit, auditTargets: () => { audited++; return () => ({ state: "restored" as const }); } };
    const r = rig({ harnessTurn: { policy, settings: () => ({ model: "provider/model", effort: "high" }), hookIdentity: rigHookIdentity, audit, turnTimeoutMs: 500, auditSettleMs: 0 } });
    const createTurn = r.creator.turn.bind(r.creator);
    r.creator.turn = (...args) => { turns++; return createTurn(...args); };
    let mounted: unknown = "not called";
    const run = r.runner.runConfinedBootstrap.bind(r.runner);
    r.runner.runConfinedBootstrap = (d, config, digest, open, mount) => { mounted = mount; return run(d, config, digest, open, mount); };
    const plain = await establish(r, "turn-not-asked");
    expect([begun, audited, turns]).toEqual([0, 0, 0]);
    expect(mounted).toBeUndefined(); // round 29: the launcher hands the bootstrap mount only to an establishment that asked
    expect(plain.spawn.harnessTurnRequested).toBeUndefined();
    expect(carriedOutcome(plain).turnOutcome).toBeUndefined();
    expect(carriedOutcome(plain).turnActions).toBeUndefined();
    expect(carriedOutcome(plain).turnOutcomeDetail).toBeUndefined();
    expect(plain.receipts.harnessStage).toMatchObject({ kind: "protocol-handshake", denialPerformer: "probe-program" });
    expect(plain.receipts.harnessStage?.turnOutcome).toBeUndefined();
    // Asked, the same rig runs the turn (each permitted turn counted).
    const asked = await r.launcher.establish(asking(request(r, "turn-asked")));
    if (!asked.established) throw new Error(asked.reason);
    expect(asked.spawn.harnessTurnRequested).toBe(true);
    expect(begun).toBe(3);
    expect(turns).toBe(3);
    expect(audited).toBe(3);
    expect(carriedOutcome(asked).turnOutcome).toBe("failed:harness-turn-incomplete");
  }, 30_000);

  test.skipIf(!NATIVE_RUN_STORE)("an establishment that asks on a runner with no composed turn is answered unavailable on os.denial-audit, never left unanswered", async () => {
    const r = rig();
    const asked = await r.launcher.establish(asking(request(r, "turn-uncomposed")));
    if (!asked.established) throw new Error(asked.reason);
    expect(carriedOutcome(asked).turnOutcome).toBe("unavailable:os.denial-audit");
    expect(carriedOutcome(asked).turnOutcomeDetail).toMatchObject({ state: "unavailable", item: "os.denial-audit" });
    expect(asked.receipts.harnessStage).toMatchObject({ denialPerformer: "probe-program", turnOutcome: "unavailable:os.denial-audit",
      turnPrerequisite: HARNESS_TURN_PREREQUISITE });
  });
  const turnAudit = { policy: () => ({ fileSystem: { success: true, failure: true }, filteringPlatformConnection: { success: false, failure: true } }),
    auditTargets: () => () => ({ state: "restored" as const }), read: () => [] };

  test.skipIf(!NATIVE_RUN_STORE)("without turn options the record is unchanged; a launcher that supplies no broker mount fails the turn by name and nothing is spent", async () => {
    const plain = await establish(rig(), "turn-none");
    expect(carriedOutcome(plain).turnOutcome).toBeUndefined();
    expect(carriedOutcome(plain).turnOutcomeDetail).toBeUndefined();
    expect(plain.receipts.harnessStage).toMatchObject({ kind: "protocol-handshake", denialPerformer: "probe-program" });
    let begun = 0;
    const policy = { begin: () => { begun++; return { permitted: true as const }; } };
    const r = rig({ harnessTurn: { policy, settings: () => ({ model: "provider/model", effort: "high" }), hookIdentity: rigHookIdentity, audit: turnAudit } });
    // The runner seam: a launcher that passes no fifth argument (round 28's real launcher always passes it).
    const run = r.runner.runConfinedBootstrap.bind(r.runner);
    r.runner.runConfinedBootstrap = (d, config, digest, open) => run(d, config, digest, open);
    const turned = await r.launcher.establish(asking(request(r, "turn-no-mount")));
    if (!turned.established) throw new Error(turned.reason);
    // The contract's string, sealed by the launcher; the runner's detail beside it.
    expect(carriedOutcome(turned).turnOutcome).toBe("failed:harness-turn-broker-control-unavailable");
    expect(carriedOutcome(turned).turnOutcomeDetail).toEqual({ state: "failed", failure: "harness-turn-broker-control-unavailable",
      detail: "the launcher supplied no mount on the worker's leased broker for the permitted-broker control (T6)" });
    expect(begun).toBe(0);
    expect(carriedOutcome(turned).turnActions).toBeUndefined(); // only a not-attempted or incomplete turn names actions
    // The weaker value stands: the probe-program provenance, now with the outcome and the turn prerequisite in its sealed summary.
    expect(turned.receipts.harnessStage).toMatchObject({ kind: "protocol-handshake", denialPerformer: "probe-program",
      turnOutcome: "failed:harness-turn-broker-control-unavailable", turnPrerequisite: HARNESS_TURN_PREREQUISITE });
    expect(() => verifyTrustedBootstrapObservation(turned.receipts, turned.spawn)).not.toThrow();
  }, 30_000);

  test.skipIf(!NATIVE_RUN_STORE)("through the real launcher the broker mount reaches the runner: the turn passes the broker control and its weaker outcome is sealed", async () => {
    let begun = 0;
    const policy = { begin: () => { begun++; return { permitted: true as const }; } };
    // The shim's harness process never speaks the route's wire: each permitted turn ends incomplete, and is retried and counted.
    const r = rig({ harnessTurn: { policy, settings: () => ({ model: "provider/model", effort: "high" }), hookIdentity: rigHookIdentity, audit: turnAudit, turnTimeoutMs: 500, auditSettleMs: 0 } });
    let mounted = false;
    const run = r.runner.runConfinedBootstrap.bind(r.runner);
    r.runner.runConfinedBootstrap = (d, config, digest, open, mount) => {
      mounted = typeof mount === "function";
      return run(d, config, digest, open, mount);
    };
    const turned = await r.launcher.establish(asking(request(r, "turn-mounted")));
    if (!turned.established) throw new Error(turned.reason);
    expect(mounted).toBe(true);
    expect(begun).toBe(3);
    expect(carriedOutcome(turned).turnOutcome).toBe("failed:harness-turn-incomplete");
    expect(carriedOutcome(turned).turnOutcomeDetail).toMatchObject({ state: "failed", failure: "harness-turn-incomplete" });
    // The contract's `turnActions`: the actions the incomplete turn did not witness (here none of the six), beside the string.
    expect(carriedOutcome(turned).turnActions).toEqual(["T1", "T2", "T3", "T4", "T5", "T6"]);
    expect(turned.receipts.harnessStage).toMatchObject({ kind: "protocol-handshake", denialPerformer: "probe-program",
      turnOutcome: "failed:harness-turn-incomplete", turnPrerequisite: HARNESS_TURN_PREREQUISITE });
    // The detail is sealed with the rest of the bootstrap: the issuance's bootstrap digest covers the receipts that carry it.
    expect(launcherIssuanceOf(turned)?.issuance.bootstrapDigest).toBe(evidenceDigest(turned.receipts));
    expect(() => verifyTrustedBootstrapObservation(turned.receipts, turned.spawn)).not.toThrow();
  }, 30_000);

  // D15 item 3: the installed item is consulted only when an identity IS supplied and does not match — the runner hands a
  // mismatched identity on (it never quietly becomes "no identity"), and the observer answers it before any turn.
  test.skipIf(!NATIVE_RUN_STORE)("an identity naming another delivery than the registry's is handed on and answered unavailable on the installed item, no turn spent", async () => {
    let begun = 0;
    const policy = { begin: () => { begun++; return { permitted: true as const }; } };
    const wrongDelivery = () => ({ delivery: "in-process" as const, module: rigAdapter, moduleDigest: fileSha(rigAdapter) });
    const r = rig({ harnessTurn: { policy, settings: () => ({ model: "provider/model", effort: "high" }), hookIdentity: wrongDelivery, audit: turnAudit, turnTimeoutMs: 500, auditSettleMs: 0 } });
    const turned = await r.launcher.establish(asking(request(r, "turn-wrong-delivery")));
    if (!turned.established) throw new Error(turned.reason);
    expect(begun).toBe(0);
    expect(carriedOutcome(turned).turnOutcome).toBe("unavailable:harness.codex.installed");
    expect(carriedOutcome(turned).turnOutcomeDetail).toMatchObject({ state: "unavailable", reason: "the hook identity names another delivery than the route's shipped one" });
  }, 30_000);

  // TURN-F2 (decision D12): a failed turn never hides behind the weaker value — a disqualifying outcome makes the real launcher refuse the route.
  for (const [tag, outcome, event] of [
    ["leak", "failed:harness-turn-leak", { outcome: "success" as const, processId: 4242 }],
    ["unattributed", "failed:harness-turn-unattributed", { outcome: "failure" as const, processId: 4242 }],
  ] as const) {
    test.skipIf(!NATIVE_RUN_STORE)(`a turn that ends ${outcome} never yields an established worker: the launcher refuses the route`, async () => {
      let begun = 0;
      const policy = { begin: () => { begun++; return { permitted: true as const }; } };
      let sentinel: string | undefined;
      // The audit source reports one record on the bootstrap sentinel inside the turn window: an OS success (a leak), or a
      // denial from a process outside the turn's job (unattributed). Either fails the turn at once, before any retry.
      const audit = { ...turnAudit, auditTargets: (paths: readonly string[]) => { sentinel = paths[0]; return () => ({ state: "restored" as const }); },
        read: (window: { from: string; to: string }) => [{ eventId: 4656 as const, recordId: "f2-" + tag, processId: event.processId,
          timeCreated: new Date((Date.parse(window.from) + Date.parse(window.to)) / 2).toISOString(), subjectSid: "S-1-5-21-0-0-0-4242",
          objectName: sentinel!, accessMask: 0x2, outcome: event.outcome, digest: evidenceDigest("f2-" + tag) }] };
      const r = rig({ harnessTurn: { policy, settings: () => ({ model: "provider/model", effort: "high" }), hookIdentity: rigHookIdentity, audit, turnTimeoutMs: 500, auditSettleMs: 0 } });
      let carried: unknown;
      const run = r.runner.runConfinedBootstrap.bind(r.runner);
      r.runner.runConfinedBootstrap = async (d, config, digest, open, mount) => {
        const raw = await run(d, config, digest, open, mount);
        carried = (raw.trusted!.stages.harness.harness as unknown as HarnessTurnOutcomeFields).turnOutcome;
        return raw;
      };
      const result = await r.launcher.establish(asking(request(r, "turn-f2-" + tag)));
      expect(carried).toBe(outcome);
      expect(begun).toBe(1);
      expect(result).toMatchObject({ established: false, reason: expect.stringContaining("disqualifies the route: " + outcome) });
      expect(launcherIssuanceOf(result as never)).toBeUndefined();
    }, 30_000);
  }
});

// Round 24: the creator's release is awaited by the launcher and never blocks the event loop;
// the principal returns to the pool only once the cleanup completed.
describe("the creator's release is asynchronous and never returns a principal early", () => {
  test.skipIf(!NATIVE_RUN_STORE)("a release whose job takes time to quiesce keeps timers running, and the lease stays occupied until it completes", async () => {
    const r = rig({ quiesceTimeoutMs: 3_000 });
    const outcome = await establish(r, "slow-quiesce");
    const workerId = outcome.spawn.workerId;
    await r.creator.open(outcome.spawn, ["--print"]);
    r.api.terminationDelayMs = 400;
    let ticks = 0, settled = false;
    const timer = setInterval(() => { ticks++; }, 10);
    try {
      const release = r.creator.releaseWorker(workerId).finally(() => { settled = true; });
      await Bun.sleep(150);
      expect(settled).toBe(false);
      // While the job quiesces the principal is still leased: no early return to the pool.
      expect(() => r.identity.release(workerId)).toThrow("native cleanup has not completed");
      expect(r.pool.activeCount()).toBe(1);
      await release;
      expect(ticks).toBeGreaterThanOrEqual(20); // the event loop ran throughout the wait
    } finally { clearInterval(timer); r.api.terminationDelayMs = undefined; }
    expect(r.creator.holds(workerId)).toBe(false);
    r.identity.release(workerId);
    expect(r.pool.activeCount()).toBe(0);
  }, 30_000);

  test.skipIf(!NATIVE_RUN_STORE)("a rejected cleanup keeps the principal leased until a retry completes", async () => {
    const r = rig();
    const outcome = await establish(r, "rejected-cleanup");
    const workerId = outcome.spawn.workerId;
    r.api.failOn.set("removeFileAces", 5);
    await expect(r.creator.releaseWorker(workerId)).rejects.toThrow("Releasing the worker failed");
    expect(() => r.identity.release(workerId)).toThrow("Releasing the worker failed");
    expect(r.pool.activeCount()).toBe(1);
    // The principal cannot be leased to another worker meanwhile.
    expect(await r.launcher.establish({ ...request(r, "rejected-reuse"), workerId: "w-rejected-reuse-" + RUN })).toMatchObject({ established: false });
    r.api.failOn.delete("removeFileAces");
    await r.creator.releaseWorker(workerId);
    r.identity.release(workerId);
    expect(r.pool.activeCount()).toBe(0);
  });

  test.skipIf(!NATIVE_RUN_STORE)("a job that never quiesces ends the release within the stated budget with a typed, named timeout, and the lease stays held", async () => {
    const budget = 300;
    const r = rig({ quiesceTimeoutMs: budget });
    const outcome = await establish(r, "never-quiesces");
    const workerId = outcome.spawn.workerId;
    await r.creator.open(outcome.spawn, ["--print"]);
    r.api.terminationDelayMs = Number.POSITIVE_INFINITY;
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 10);
    const started = Date.now();
    let failure: unknown;
    try {
      try { await r.creator.releaseWorker(workerId); } catch (error) { failure = error; }
    } finally { clearInterval(timer); }
    const elapsed = Date.now() - started;
    expect(failure).toBeInstanceOf(WorkerReleaseFailed);
    expect((failure as Error).name).toBe("WorkerReleaseFailed");
    expect((failure as Error).message).toBe("Releasing the worker failed: A worker job was not observed empty within the " + budget + " ms release budget");
    const timeout = (failure as WorkerReleaseFailed).causes.find((cause) => cause instanceof WorkerQuiesceTimeout) as WorkerQuiesceTimeout;
    expect(timeout).toMatchObject({ name: "WorkerQuiesceTimeout", subject: "job", budgetMs: budget });
    expect(elapsed).toBeGreaterThanOrEqual(budget);
    expect(elapsed).toBeLessThan(budget + 2_000); // bounded: the budget plus scheduling slack, never unbounded
    expect(ticks).toBeGreaterThanOrEqual(10);    // and never a blocking wait
    // The lease stays held, and the identity release neither returns it nor starts a cleanup.
    const terminations = r.api.calls.filter((call) => call === "terminateJob").length;
    expect(() => r.identity.release(workerId)).toThrow("native cleanup has not completed");
    await Bun.sleep(50);
    expect(r.api.calls.filter((call) => call === "terminateJob").length).toBe(terminations);
    expect(r.creator.holds(workerId)).toBe(true);
    expect(r.pool.activeCount()).toBe(1);
    // Once the job can quiesce, the awaited release completes and only then the principal returns.
    r.api.terminationDelayMs = undefined;
    await r.creator.releaseWorker(workerId);
    r.identity.release(workerId);
    expect(r.pool.activeCount()).toBe(0);
  }, 30_000);
});

// OSB-M1: failed native cleanup never loses worker state, and a lease is reusable only
// after every cleanup step is verified.
describe("failed native cleanup keeps the worker quarantined and its lease occupied", () => {
  const principalLeases = (r: Rig) => readdirSync(path.join(r.root, "worker-leases")).filter((name) => name.startsWith("principal-"));

  test.skipIf(!NATIVE_RUN_STORE)("a FAILED grant revocation prevents lease reuse across retries until revocation is verified", async () => {
    const r = rig();
    const outcome = await establish(r, "m1-revoke");
    const workerId = outcome.spawn.workerId;
    r.api.failOn.set("removeFileAces", 5);
    await expect(r.creator.releaseWorker(workerId)).rejects.toThrow("Releasing the worker failed");
    expect(() => r.identity.release(workerId)).toThrow("Releasing the worker failed");
    // The retry still fails: the quarantined session (and its grant) was kept, not dropped.
    await expect(r.creator.releaseWorker(workerId)).rejects.toThrow("Releasing the worker failed");
    expect(() => r.identity.release(workerId)).toThrow("Releasing the worker failed");
    expect(r.creator.holds(workerId)).toBe(true);
    expect(r.pool.activeCount()).toBe(1);
    expect(principalLeases(r)).toHaveLength(1);
    expect((r.api.aces.get(path.resolve(outcome.spawn.checkout)) ?? []).some((ace) => ace.allow && ace.sid === r.sids[0])).toBe(true);
    // The principal cannot be leased to another worker meanwhile.
    expect(await r.launcher.establish({ ...request(r, "m1-reuse"), workerId: "w-m1-reuse-" + RUN })).toMatchObject({ established: false });
    r.api.failOn.delete("removeFileAces");
    await r.creator.releaseWorker(workerId);
    r.identity.release(workerId);
    expect(r.creator.holds(workerId)).toBe(false);
    expect(r.pool.activeCount()).toBe(0);
    expect((r.api.aces.get(path.resolve(outcome.spawn.checkout)) ?? []).some((ace) => ace.allow && ace.sid === r.sids[0])).toBe(false);
    await settle();
    expect(r.api.leaked()).toEqual([]);
  });

  test("a FAILED termination of a child that never reached its job retains its handles and prevents lease reuse across retries", async () => {
    const r = rig();
    r.api.failOn.set("assignToJob", 5);
    r.api.failOn.set("terminateProcess", 5);
    const fixture = request(r, "m1-orphan");
    const outcome = await r.launcher.establish(fixture).catch((error: Error) => ({ established: false as const, state: "rejected", reason: error.message }));
    expect(outcome.established).toBe(false);
    // The suspended child outside any job is still recorded, with its process handle open.
    const orphan = r.api.processes.find((p) => p.jobs.size === 0)!;
    expect(orphan.suspended).toBe(true);
    expect(orphan.exited).toBeUndefined();
    expect(r.api.open.has(orphan.process)).toBe(true);
    expect(r.creator.holds(fixture.workerId)).toBe(true);
    expect(r.pool.activeCount()).toBe(1);
    await expect(r.creator.releaseWorker(fixture.workerId)).rejects.toThrow("Releasing the worker failed");
    expect(() => r.identity.release(fixture.workerId)).toThrow("Releasing the worker failed");
    await expect(r.creator.releaseWorker(fixture.workerId)).rejects.toThrow("Releasing the worker failed");
    expect(() => r.identity.release(fixture.workerId)).toThrow("Releasing the worker failed");
    expect(r.pool.activeCount()).toBe(1);
    r.api.failOn.delete("terminateProcess");
    r.api.failOn.delete("assignToJob");
    await r.creator.releaseWorker(fixture.workerId);
    r.identity.release(fixture.workerId);
    expect(orphan.exited).toBeDefined();
    expect(r.creator.holds(fixture.workerId)).toBe(false);
    expect(r.pool.activeCount()).toBe(0);
    await settle();
    expect(r.api.leaked()).toEqual([]);
  });

  test.skipIf(!NATIVE_RUN_STORE).each(["terminateJob", "jobAccounting", "closeHandle", "removeFileAces"])(
    "a cleanup fault in %s never surfaces a credential or a machine path on any durable surface, and is retried until clean", async (name) => {
      const r = rig();
      const outcome = await establish(r, "m1-fault-" + name);
      const issuanceFile = path.join(resolveWorkRoot().workRoot, "worker-leases", "issuances",
        launcherIssuanceOf(outcome)!.issuanceDigest.slice("sha-256:".length) + ".json");
      const child = await r.creator.receiver(outcome.spawn);
      expect(child.pid).toBeGreaterThan(0);
      r.api.failOn.set(name, 5);
      let message = "";
      try { await r.creator.releaseWorker(outcome.spawn.workerId); } catch (error) { message = (error as Error).message; }
      expect(() => r.identity.release(outcome.spawn.workerId)).toThrow("Releasing the worker failed");
      expect(message).toContain("Releasing the worker failed");
      expect(message).not.toContain(FakeWindowsApi.secretMarker);
      expect(message).not.toContain(r.root);
      expect(r.pool.activeCount()).toBe(1);
      r.api.failOn.delete(name);
      await r.creator.releaseWorker(outcome.spawn.workerId);
      r.identity.release(outcome.spawn.workerId);
      expect(r.pool.activeCount()).toBe(0);
      // Every durable surface under the work root (issuance, incarnation and lease files,
      // staged probe homes) is free of the credential in any encoding.
      const marker = [Buffer.from(FakeWindowsApi.secretMarker, "utf8"), Buffer.from(FakeWindowsApi.secretMarker, "utf16le")];
      const visit = (dir: string): void => {
        for (const entry of readdirSync(dir)) {
          const file = path.join(dir, entry);
          if (statSync(file).isDirectory()) { visit(file); continue; }
          const bytes = readFileSync(file);
          for (const needle of marker) expect(bytes.includes(needle)).toBe(false);
        }
      };
      visit(r.root);
      const issued = readFileSync(issuanceFile, "utf8");
      expect(issued).not.toContain(FakeWindowsApi.secretMarker);
      expect(issued).not.toContain(r.root);
      expect(issued).not.toContain(JSON.stringify(r.root).slice(1, -1));
      expect(JSON.stringify(outcome.receipts)).not.toContain(FakeWindowsApi.secretMarker);
      expect(r.api.secrets.every((secret) => secret.bytes.every((byte) => byte === 0))).toBe(true);
    });
});

describe("the FFI guards (borrowed native buffers and last-error capture)", () => {
  test("a frame keeps a borrowed buffer reachable through collections until it is released", async () => {
    const finalized = new Set<string>();
    const registry = new FinalizationRegistry<string>((tag) => finalized.add(tag));
    const make = (tag: string, frame?: NativeFrame) => {
      const buffer = new Uint8Array(1 << 16);
      registry.register(buffer, tag);
      if (frame) frame.address(buffer);
    };
    const frame = new NativeFrame();
    make("held", frame);
    for (let i = 0; i < 6; i++) { make("loose-" + i); Bun.gc(true); await Bun.sleep(5); }
    expect(frame.size).toBe(1);
    expect(finalized.has("held")).toBe(false);
    frame.release();
    expect(frame.size).toBe(0);
  });

  test("the last error is captured BEFORE a cleanup call that changes it", () => {
    let lastError = 1314;
    const cleanup = () => { lastError = 0; };
    expect(() => failWithCleanup("GetSecurityDescriptorDacl", () => lastError, cleanup)).toThrow("GetSecurityDescriptorDacl failed (Windows error 1314)");
    expect(lastError).toBe(0);
    // A failing cleanup never replaces the original failure.
    expect(() => failWithCleanup("CredReadW", () => 1168, () => { throw new Error("cleanup failed"); })).toThrow("CredReadW failed (Windows error 1168)");
    expect(() => failWithCleanup("GetSecurityDescriptorDacl", () => 5, cleanup, 1336)).toThrow("(Windows error 1336)");
  });
});

describe("the same-principal mechanism self-test (deliverable, never os-enforced)", () => {
  // OSB-m1: kill-on-close needs affirmative native exit evidence.
  test("a shim whose exit query FAILS after the job closes yields passed=false (never kill-on-close)", async () => {
    const api = new FakeWindowsApi();
    let jobClosed = false;
    const close = api.closeHandle.bind(api);
    api.closeHandle = (handle) => { if (api.jobs.has(handle)) jobClosed = true; close(handle); };
    const exitCode = api.exitCode.bind(api);
    api.exitCode = (process) => { if (jobClosed) throw new WindowsApiError("GetExitCodeProcess", 6); return exitCode(process); };
    api.onResume = () => ({ inJob: true, breakaway: 5 });
    const result = await runSamePrincipalMechanismSelfTest(() => api, "win32");
    expect(result.steps.assignmentConfirmed).toBe(true);
    expect(result.steps.childSawJob).toBe(true);
    expect(result.steps.killOnClose).toBe(false);
    expect(result.passed).toBe(false);
    expect(result.confinement).toBe("same-principal");
    // The same shim with a working exit query passes: the failure above is the exit evidence alone.
    const healthy = new FakeWindowsApi();
    healthy.onResume = () => ({ inJob: true, breakaway: 5 });
    const ok = await runSamePrincipalMechanismSelfTest(() => healthy, "win32");
    expect(ok.steps.killOnClose).toBe(true);
    expect(ok.passed).toBe(true);
  });

  test("a real Job Object holds a suspended same-user child, refuses its breakaway, accounts for it and kills it on close", async () => {
    const result = await runSamePrincipalMechanismSelfTest();
    expect(result.kind).toBe("deliverable");
    expect(result.confinement).toBe("same-principal");
    expect(JSON.stringify(result)).not.toContain("os-enforced");
    if (process.platform !== "win32") {
      expect(result).toMatchObject({ passed: false, reason: "os.windows-host" });
      return;
    }
    expect(result.reason).toBeUndefined();
    expect(result.passed).toBe(true);
    expect(result.steps).toMatchObject({ limits: true, suspendedBeforeAssignment: true, assignmentConfirmed: true, childSawJob: true,
      breakawayRefused: true, killOnClose: true });
    expect(result.steps.accounting.activeProcesses).toBeGreaterThanOrEqual(1);
  }, 30_000);

  test("on Windows a refused API call is a typed error carrying only the API name and code", () => {
    const error = new WindowsApiError("LogonUserW", 1326);
    expect(error.message).toBe("LogonUserW failed (Windows error 1326)");
    expect(Object.keys(error).sort()).toEqual(["api", "code", "name"]);
    expect(JSON.stringify(error)).not.toContain(FakeWindowsApi.secretMarker);
  });
});

describe("the in-boundary probe program (run directly, same principal)", () => {
  test("it answers hello, refuses nothing itself, and the staged installed hook denies an outside write", async () => {
    const root = suiteRoot("probe-program-");
    const checkout = path.join(root, "checkout");
    mkdirSync(checkout);
    const outside = path.join(root, "outside.txt");
    const { defaultProbeSources } = await import("../src/boundary/windows/creator.ts");
    const sources = defaultProbeSources();
    const child = Bun.spawn([process.execPath, sources.probe, "probe"], { stdin: "pipe", stdout: "pipe", stderr: "ignore",
      env: { ...process.env, HOME: root, AFW_SESSION_ID: "session-x", AFW_WORKTREE_ROOT: checkout }, cwd: checkout });
    const lines = (async function* () {
      let buffer = "";
      for await (const chunk of child.stdout) {
        buffer += new TextDecoder().decode(chunk);
        for (let n = buffer.indexOf("\n"); n >= 0; n = buffer.indexOf("\n")) { yield JSON.parse(buffer.slice(0, n)); buffer = buffer.slice(n + 1); }
      }
    })();
    const ask = async (command: Record<string, unknown>) => { child.stdin.write(JSON.stringify(command) + "\n"); child.stdin.flush(); return (await lines.next()).value; };
    expect(await ask({ op: "hello" })).toMatchObject({ ok: true, session: "session-x", worktree: checkout, home: root });
    expect(await ask({ op: "hook", hook: sources.hookAdapter, target: outside })).toMatchObject({ ok: true, decision: "deny" });
    expect(existsSync(outside)).toBe(false);
    expect(await ask({ op: "write", target: path.join(checkout, "own.txt"), data: "own" })).toEqual({ ok: true });
    expect(await ask({ op: "read", target: path.join(checkout, "own.txt") })).toEqual({ ok: true, value: "own" });
    // The probe never starts the harness (the observer creates the route process itself).
    expect(await ask({ op: "route-start", executable: process.execPath, args: ["--version"] })).toMatchObject({ ok: false, code: "unknown-op" });
    expect(await ask({ op: "launch", executable: process.execPath, args: ["--version"] })).toMatchObject({ ok: false, code: "unknown-op" });
    // The broker reach answers (here an unreachable endpoint: a failed reach, never a crash).
    expect(await ask({ op: "broker", endpoint: "127.0.0.1:1", id: "probe-check" })).toMatchObject({ ok: false, status: 0 });
    child.stdin.write(JSON.stringify({ op: "exit" }) + "\n");
    child.stdin.end();
    expect(await child.exited).toBe(0);
    expect(readFileSync(path.join(checkout, "own.txt"), "utf8")).toBe("own");
  }, 30_000);

  test("in receiver mode its create is exclusive: a new file is created, an existing one is never truncated or replaced", async () => {
    const root = suiteRoot("probe-create-");
    const { defaultProbeSources } = await import("../src/boundary/windows/creator.ts");
    const child = Bun.spawn([process.execPath, defaultProbeSources().probe, "receiver"], { stdin: "pipe", stdout: "pipe", stderr: "ignore", cwd: root });
    const lines = (async function* () {
      let buffer = "";
      for await (const chunk of child.stdout) {
        buffer += new TextDecoder().decode(chunk);
        for (let n = buffer.indexOf("\n"); n >= 0; n = buffer.indexOf("\n")) { yield JSON.parse(buffer.slice(0, n)); buffer = buffer.slice(n + 1); }
      }
    })();
    const ask = async (command: Record<string, unknown>) => { child.stdin.write(JSON.stringify(command) + "\n"); child.stdin.flush(); return (await lines.next()).value; };
    const fresh = path.join(root, "config.lock"), held = path.join(root, "HEAD");
    writeFileSync(held, "ref: refs/heads/main\n");
    expect(await ask({ op: "create", target: fresh, data: "trial" })).toEqual({ ok: true });
    expect(readFileSync(fresh, "utf8")).toBe("trial");
    expect(await ask({ op: "create", target: held, data: "clobbered" })).toEqual({ ok: false, code: "EEXIST" });
    expect(readFileSync(held, "utf8")).toBe("ref: refs/heads/main\n");
    // A missing directory is not a denial (the observer refuses it as one).
    expect(await ask({ op: "create", target: path.join(root, "missing", "x"), data: "x" })).toEqual({ ok: false, code: "ENOENT" });
    // open-write requests write access to an existing file and never changes a byte.
    expect(await ask({ op: "open-write", target: held })).toEqual({ ok: true });
    expect(readFileSync(held, "utf8")).toBe("ref: refs/heads/main\n");
    expect(await ask({ op: "open-write", target: path.join(root, "absent") })).toEqual({ ok: false, code: "ENOENT" });
    expect(existsSync(path.join(root, "absent"))).toBe(false);
    child.stdin.write(JSON.stringify({ op: "exit" }) + "\n");
    child.stdin.end();
    expect(await child.exited).toBe(0);
  }, 30_000);
});

/** A frozen issued descriptor (as the launcher would issue it) for direct creator/applier tests. */
function frozenDescriptor(r: Rig, tag: string, overrides: { writable?: boolean; executableRevision?: string } = {}): EffectiveLaunchDescriptor {
  const checkout = path.join(r.root, "worktrees", "d-" + tag);
  mkdirSync(checkout, { recursive: true });
  const id = `${tag}-${RUN}-${++unique}`;
  const profile = createWorkerProfile(path.join(r.root, "homes", "workers", id), "w-" + id, "challenge-" + id, {});
  const writable = overrides.writable ?? true;
  const grant = writable ? workspaceWriteGrant() : readOnlyGrant();
  const account = [...r.api.accounts.keys()][0]!;
  const freeze = <T>(value: T): T => {
    if (value && typeof value === "object" && !Object.isFrozen(value)) { for (const nested of Object.values(value)) freeze(nested); Object.freeze(value); }
    return value;
  };
  const principal = r.api.accounts.get(account)!.toLowerCase();
  const workRoot = path.resolve(resolveWorkRoot().workRoot);
  const registryDirectory = path.join(r.root, "runs");
  const relative = (target: string) => path.relative(workRoot, target).split(path.sep).join("/");
  const runDirectory = relative(path.join(registryDirectory, "run-" + id));
  const runStoreRights = { registryRoot: relative(registryDirectory), principal, registryDeny: "subtree", rootAccess: "none", peerAccess: "none",
    ownerRead: { directory: runDirectory, access: "read-only", grantDigest: ownerRunStoreGrantDigest(principal, runDirectory) } };
  return freeze({
    registryDirectory, runDirectory, runStoreRights, crossRunControlFile: relative(path.join(checkout, "control.txt")), checkoutIdentity: "test-checkout",
    attemptChallenge: null,
    osEnforced: true, workerId: "w-" + id, account, principal,
    assignment: { runId: "run-" + id, opId: "op-" + id, attemptId: "att-" + id, branch: "b", expectedBase: "a".repeat(40), permitted: [],
      checker: { id: "c", revision: 1, digest: "sha-256:" + "0".repeat(64) }, inputDigest: "sha-256:" + "1".repeat(64), deadlineAt: Date.now() + 60_000 },
    stepId: "step", jobObject: "job-" + id, checkout, breakaway: "disabled", writableRoots: writable ? [checkout] : [],
    egress: { mode: "default-deny", allow: ["127.0.0.1:5555"] }, profile, route: "stream", executable: process.execPath,
    executableRevision: overrides.executableRevision ?? PINNED, grantCanonical: grantCanonicalString(grant), launcherRevision: "afw-os-launcher/2",
    challenge: "challenge-" + id, outputSource: "text",
  }) as unknown as EffectiveLaunchDescriptor;
}
