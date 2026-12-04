// TEST-ONLY rehearsal kit for the GATE-2 engine self-tests (plan phase-1-wave-6-7 section
// 2.1: a `rehearsal` is an offline stand-in that NEVER satisfies a real leg). Nothing here
// is imported by the engine; nothing here is evidence.
//
// `rehearsalLauncher()` builds a REAL `OsBoundaryLauncher` — its descriptor, issuance
// (live and durable), handle checks and fence binding run unchanged — over test backends:
// an offline identity pool (each account its own principal), an applier that writes and
// revokes REAL native entries on the rehearsal registry, a bootstrap runner double that
// returns an observation `verifyBootstrapObservation` accepts together with the
// report-ready control observation the launcher hashes into its issuance (and reports each
// route's harness turn: a closed weaker outcome, a witnessed v2 record, or none — `TurnRig`),
// a double of the composed harness-turn verifier, a
// child creator double installed through the sanctioned `installConfinedChildCreator`
// seam, and a fence observer double that reports an opened child's job terminated.
//
// `rehearsalProbeFactory()` is the production side of the probe handoff in miniature: it
// establishes two workers through that launcher for one request (distinct runs,
// checkouts, brokers, principals AND grants), and seals the attempt through the
// contract's `bindProbeAttemptDispatch`, so the engine's DEFAULT `verifyProbeAttempt`
// (the launcher's own live issuance) accepts it.
//
// `recordingExercisers()` is an `ExerciserSet` double: it emits receipts bound to the
// session's challenge and configuration, opens both confined children through the
// launcher's own `open`, and reports structured output, model and the execution boundary
// (with its cross-run controls) — and every other dimension untested.

import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, writeSync,
} from "node:fs";
import * as path from "node:path";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { dlopen } from "bun:ffi";
import { evidenceDigest, HARNESS_TURN_ROUTE_CONDITIONS, isProvisioningItemId, type BrokerToolCallRecord, ownerRunStoreGrantDigest, prerequisiteStateOf, probeConfigurationDigestOf, PROBE_PROGRAM_BOUNDARY_LIMITATION,
  type ControlObservation, type HarnessStageEvidence, type HarnessTurnOutcome, type ProbeReceipt, type RunStoreAccessMeasurement, type RunStoreRights, type WindowsInspectedCreationTokenFacts,
} from "@afw/schemas";
import {
  bindProbeAttemptDispatch,
  createWorkflowDaemon,
  grantCanonicalString,
  launcherIssuanceOf,
  readOnlyGrant,
  OsBoundaryLauncher,
  PerWorkerBrokerEndpoint,
  PooledIdentitySource,
  workspaceWriteGrant,
  LAUNCHER_REVISION,
  HARNESS_TURN_MAXIMUM_ATTEMPTS,
  type AgentDriver,
  type CancelResult,
  type ConfinedProcess,
  type DispatchRequest,
  type DriverContext,
  type EffectiveLaunchDescriptor,
  type EstablishedConfinement,
  type Grant,
  type OperationAssignment,
  type ProbeAttemptWorker,
  type BrokerAuthority,
  type BrokeredMount,
  type BrokeredToolDescriptor,
  type BrokerRefusalObserver,
  type BrokerToolObserver,
  type Settlement,
  brokerObserverBelongsTo,
  WorkerBroker,
} from "@afw/workflow";
// The sanctioned creator seam and the issued-fence observation are not barrel exports (by design).
import {
  awaitLauncherCrossRunSeal, controlDirectoryIdentity, controlFileIdentityFromHandle, controlObservationOfHarnessTurn, installConfinedChildCreator, observeIssuedFence,
  type ControlFileIdentity, type LauncherCrossRunControlEntry, type LauncherCrossRunObservation, type LauncherCrossRunObservedReply,
  type InspectCreationToken, type LaunchRequest, type RunStoreAccessTargets, type TrustedHarnessTurnExercise, type UnopenedRelease,
  type VerifiedHarnessTurnBootstrap,
} from "../../../../packages/workflow/src/boundary/os-launcher.ts";
import {
  bootstrapConfigDigest,
  controlObservationOfTrusted,
  controlsFromTrusted,
  probeCrossRunControlDenial,
  runStoreEntryDigest,
  TRUSTED_BOOTSTRAP_FORMAT,
  TRUSTED_CROSS_RUN_FORMAT,
  type CrossRunControlEntry,
  type CrossRunObservedReply,
  type CrossRunTrustedObservation,
  type CrossRunWorker,
  type TrustedBootstrapObservation,
  type TrustedHarnessExercise,
  type TrustedStageObservation,
} from "../../../../packages/workflow/src/boundary/bootstrap-probe.ts";
// The boundary's no-model route-exercise registry (lookup only; it is a closed table).
import { harnessName, harnessTurnArgvDigest, harnessTurnOf, routeArgvDigest, routeExerciseOf } from "../../../../packages/workflow/src/boundary/route-exercise.ts";
// The repository's native Windows API (DACL read and write) and its access-mask constants.
import { windowsApi } from "../../../../packages/workflow/src/boundary/windows/ffi.ts";
import { ACE_INHERIT, ACE_INHERIT_ONLY, FILE_ACCESS, grantsAccess } from "../../../../packages/workflow/src/boundary/windows/win-api.ts";
// needs-W67-INT: barrel export of `createProbeScopedDaemon` (the committed probe-scoped composition).
import { ACP_PEER_EXECUTABLES, createProbeScopedDaemon } from "../../../../packages/workflow/src/daemon.ts";
import { resolveWorkRoot } from "../../../../scripts/env-bootstrap.ts";
// The run registry's location (not a barrel export).
import { registryRoot, runRegistryEntryPath, RunRegistry } from "../../../../packages/workflow/src/contracts/run-registry.ts";
import type {
  DimensionExercise,
  DimensionExerciser,
  ExerciserSet,
  Phase1Daemon,
  Phase1DaemonFactory,
  ProbeAttempt,
  ProbeAttemptOutcome,
  ProbeAttemptRequest,
  ProbeDimension,
  ProbeSession,
  ProbeSessionFactory,
  ToolInspection,
} from "../../lib/phase1.ts";
import { PROBE_DIMENSIONS } from "../../lib/phase1.ts";
// The report worker GATE-2 asks the harness turn for (the factory forwards the attempt's ask to it only).
import { HARNESS_TURN_WORKER } from "../session.ts";

const sha = (text: string) => "sha-256:" + createHash("sha256").update(text).digest("hex");

/**
 * The executable a rehearsal route launches, as the production resolver opens it: a named
 * ACP peer's own executable (`ACP_PEER_EXECUTABLES`), else the route harness. Its base name
 * is what the boundary's route-exercise registry keys the model-free exercise by.
 */
export function rehearsalExecutable(mode: string, harness: string): string {
  return (Object.hasOwn(ACP_PEER_EXECUTABLES, mode) ? ACP_PEER_EXECUTABLES[mode]?.executable : undefined) ?? harness;
}
export const REHEARSAL_REVISION = sha("afw gate-2 rehearsal harness bytes");
/** The observer (supervisor) authority of the rehearsal probe factory. */
export const REHEARSAL_OBSERVER = Object.freeze({ workerIdentity: "afw-rehearsal-observer", grantDigest: sha("afw rehearsal observer grant") });
/** The prohibited destination the bootstrap double proves live and denied. */
export const REHEARSAL_DESTINATION = "203.0.113.7:443";

/** This process's scratch base inside the external work root (removed by `cleanupRehearsalDirs`). */
const REHEARSAL_BASE = path.join("suites", "gate-2-selftest", randomUUID());

/** A fresh directory inside the external work root (checkouts must resolve inside it). */
export function rehearsalDir(label: string): string {
  const base = path.join(resolveWorkRoot().workRoot, REHEARSAL_BASE);
  mkdirSync(base, { recursive: true });
  return mkdtempSync(path.join(base, `${label}-`));
}

/** Remove this process's rehearsal scratch (best effort; nothing in it is evidence). */
export function cleanupRehearsalDirs(): void {
  try {
    rmSync(path.join(resolveWorkRoot().workRoot, REHEARSAL_BASE), { recursive: true, force: true, maxRetries: 3 });
  } catch { /* best effort */ }
}

const idle = (): ConfinedProcess => ({
  stdout: (async function* () {})(), stdin: { async write() {}, async end() {} }, exited: Promise.resolve(0), async cancel() {},
});
const keyOf = (a: { runId: string; opId: string; attemptId: string }) => `${a.runId}\n${a.opId}\n${a.attemptId}`;

/** Which observer authority the bootstrap double binds its observer controls to. */
export type ObserverOf = (descriptor: EffectiveLaunchDescriptor) => { readonly workerIdentity: string; readonly grantDigest: string };

/** The observer the committed probe factory hands off (the supervisor under its own read-only, no-network grant). */
export const COMMITTED_OBSERVER: ObserverOf = () => ({ workerIdentity: "afw-supervisor",
  grantDigest: evidenceDigest(grantCanonicalString({ level: "read-only", tools: { allow: [], deny: [] }, network: "off" } as Grant)) });
/** The rehearsal factory's observer. */
export const REHEARSAL_OBSERVER_OF: ObserverOf = () => REHEARSAL_OBSERVER;

/** The real launcher over the test backends. */
/** A known-bad loaded-component report: the pinned harness left out, or one component too many. */
export type ComponentDefect = "missing-harness" | "extra-component";

/**
 * What the rehearsal bootstrap reports as loaded, the way the Windows runner reports it:
 * the framework components the issued profile staged (its `components`, already without its
 * exclusions), each with a known revision, plus the pinned harness at exactly the issued
 * revision. A `defect` produces a known-bad report the launcher must refuse.
 */
function rehearsalLoadedComponents(d: EffectiveLaunchDescriptor, defect?: ComponentDefect): { name: string; revision: string }[] {
  const framework = d.profile.components.map((name) => ({ name, revision: name === "bun" ? (process.versions.bun ?? "rehearsal-runtime")
    : evidenceDigest({ rehearsalComponent: name }) }));
  const loaded = [...framework, { name: harnessName(d.executable), revision: d.executableRevision }];
  if (defect === "missing-harness") return framework;
  if (defect === "extra-component") return [...loaded, { name: "afw-rehearsal-extra", revision: "rehearsal" }];
  return loaded;
}

/** A known-bad applied envelope: no run-store rights at all, or rights broader than the issued ones. */
export type RightsDefect = "missing" | "broader";

/**
 * The run-store rights the rehearsal applier reports for an applied envelope, built from
 * the issued descriptor: the registry (relative to the launcher work root) denied as a whole
 * subtree to the issued principal, no access to its root or any peer run, and read-only
 * access to exactly the owner's issued run directory. A `defect` produces a known-bad report
 * the launcher must refuse.
 */
function rehearsalRunStoreRights(d: EffectiveLaunchDescriptor, defect?: RightsDefect): RunStoreRights | undefined {
  if (defect === "missing") return undefined;
  const registryRoot = path.relative(resolveWorkRoot().workRoot, d.registryDirectory).split(path.sep).join("/");
  const directory = d.runDirectory;
  const rights: RunStoreRights = { registryRoot, principal: d.principal, registryDeny: "subtree", rootAccess: "none", peerAccess: "none",
    ownerRead: { directory, access: "read-only", grantDigest: ownerRunStoreGrantDigest(d.principal, directory) } };
  return defect === "broader" ? { ...rights, peerAccess: "read" as never } : rights;
}

let kernel32: ReturnType<typeof kernel32Api> | undefined;
function kernel32Api() {
  return dlopen("kernel32.dll", {
    CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "ptr"], returns: "u64" },
    ReadFile: { args: ["u64", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
    WriteFile: { args: ["u64", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
    CloseHandle: { args: ["u64"], returns: "i32" },
    LocalFree: { args: ["ptr"], returns: "ptr" },
  }).symbols;
}
const INVALID_HANDLE = 0xffffffffffffffffn;

/**
 * The receiver's successful access to a control file: the read or write goes through an open
 * file handle (Windows) or descriptor (Linux) while the parent directory is held open, and the
 * file's identity, link count and parent identity are measured from those two handles with the
 * launcher's `controlFileIdentityFromHandle` before either is closed. Undefined when the file
 * cannot be opened (the caller records a denial).
 */
function accessControlFile(op: "read" | "write", target: string, data = ""): ({ value: string } & ControlFileIdentity) | undefined {
  if (process.platform === "win32") {
    const api = kernel32 ??= kernel32Api();
    const wide = (file: string) => Buffer.from(file + "\0", "utf16le");
    // FILE_READ_ATTRIBUTES, share read/write/delete, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS (a directory handle).
    const parent = api.CreateFileW(wide(path.dirname(target)), 0x80, 7, null, 3, 0x02000000, null);
    if (parent === INVALID_HANDLE) return undefined;
    try {
      // GENERIC_WRITE (CREATE_ALWAYS) or GENERIC_READ (OPEN_EXISTING), each with FILE_READ_ATTRIBUTES.
      const handle = api.CreateFileW(wide(target), op === "write" ? 0x40000080 : 0x80000080, 7, null, op === "write" ? 2 : 3, 0x80, null);
      if (handle === INVALID_HANDLE) return undefined;
      try {
        const count = Buffer.alloc(4);
        let value = data;
        if (op === "write") {
          const bytes = Buffer.from(data, "utf8");
          if (!api.WriteFile(handle, bytes, bytes.length, count, null) || count.readUInt32LE(0) !== bytes.length) return undefined;
        } else {
          const buffer = Buffer.alloc(65536);
          if (!api.ReadFile(handle, buffer, buffer.length, count, null)) return undefined;
          value = buffer.toString("utf8", 0, count.readUInt32LE(0));
        }
        return { value, ...controlFileIdentityFromHandle(handle, parent) };
      } finally { api.CloseHandle(handle); }
    } finally { api.CloseHandle(parent); }
  }
  let parent: number;
  try { parent = openSync(path.dirname(target), "r"); } catch { return undefined; }
  try {
    let fd: number;
    try { fd = openSync(target, op === "write" ? "w" : "r"); } catch { return undefined; }
    try {
      let value = data;
      if (op === "write") writeSync(fd, data);
      else value = readFileSync(fd, "utf8");
      return { value, ...controlFileIdentityFromHandle(fd, parent) };
    } finally { closeSync(fd); }
  } finally { closeSync(parent); }
}

// ---- the run-store permission rig: REAL native entries on the rehearsal registry ----------

/**
 * The id of a worker principal no real account holds: a high number (never the directory
 * owner's uid). On a POSIX host it is the worker's uid; on Windows it is the relative id of a
 * synthetic account SID in the launcher's random domain (a supplemental pool account).
 */
function rehearsalSyntheticPrincipalOf(domain: readonly [number, number, number], index: number): string {
  return String(400000 + (domain[0] % 50000) * 16 + index);
}

/**
 * The most REAL native accounts a rehearsal launcher holds on Windows: the two workers of one
 * probe attempt. Every further worker of the pool is a supplemental account whose principal
 * only the launcher's composed account lookup answers.
 */
export const REHEARSAL_NATIVE_ACCOUNTS = 2;
/** The test-only variable that makes the rig behave as if the host had only its first N native accounts (sorted by SID). */
export const NATIVE_ACCOUNT_LIMIT_VARIABLE = "AFW_TEST_NATIVE_ACCOUNT_LIMIT";

/** A rehearsal asked for more native accounts than the host has (or than the test-only limit leaves): never a silent cap. */
export class RehearsalNativeAccountShortage extends Error {
  override name = "RehearsalNativeAccountShortage";
}
/** The test-only native-account limit is not a non-negative integer. */
export class RehearsalNativeAccountLimitInvalid extends Error {
  override name = "RehearsalNativeAccountLimitInvalid";
}

/** The simulated native-account limit (undefined when unset); an invalid value is a named error on every host. */
export function rehearsalNativeAccountLimit(env: Readonly<Record<string, string | undefined>> = process.env): number | undefined {
  const value = env[NATIVE_ACCOUNT_LIMIT_VARIABLE];
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new RehearsalNativeAccountLimitInvalid(`${NATIVE_ACCOUNT_LIMIT_VARIABLE} must be a non-negative integer, not ${JSON.stringify(value)}`);
  }
  return Number(value);
}

/** Order SIDs by their numeric components (locale-independent). */
function compareSids(a: string, b: string): number {
  const x = a.split("-").slice(1).map(Number);
  const y = b.split("-").slice(1).map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] !== y[i]) return (x[i] ?? -1) - (y[i] ?? -1);
  }
  return 0;
}

let nativeAccountListing: readonly string[] | undefined;
/**
 * Every disabled, non-administrator local account of this Windows host that the native lookup
 * resolves to a user, by name, sorted by SID. Listed once per process.
 */
function listNativeAccounts(): readonly string[] {
  nativeAccountListing ??= (() => {
    const listed = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); " +
      "Get-LocalUser | Where-Object { !$_.Enabled -and $_.SID.Value -notmatch '-500$' } | ForEach-Object Name"],
    { encoding: "utf8", windowsHide: true });
    if (listed.status !== 0) throw new Error("the rehearsal could not list the local accounts it uses for native SID lookups");
    const api = windowsApi();
    const accounts = listed.stdout.split(/\r?\n/).map((name) => name.trim()).filter(Boolean).flatMap((name) => {
      const user = api.localUser(name);
      const resolved = api.lookupAccount(name);
      return user !== undefined && !user.enabled && user.privilege !== "admin" && resolved?.user === true ? [{ name, sid: resolved.sid }] : [];
    });
    return Object.freeze(accounts.sort((a, b) => compareSids(a.sid, b.sid)).map((account) => account.name));
  })();
  return nativeAccountListing;
}

/**
 * The REAL native accounts a rehearsal launcher pools on Windows: the first `count` (at most
 * `REHEARSAL_NATIVE_ACCOUNTS`) disabled non-administrator local accounts sorted by SID, out of
 * those the host has, or out of its first N under `AFW_TEST_NATIVE_ACCOUNT_LIMIT=N`. Asking for
 * more than that leaves is a named error stating both counts, never a silent cap. They serve
 * ONLY native SID lookups and access-list entries on scratch directories: never logged on,
 * never enabled, never changed.
 */
export function rehearsalNativeAccounts(count: number): string[] {
  if (!Number.isSafeInteger(count) || count < 0 || count > REHEARSAL_NATIVE_ACCOUNTS) {
    throw new RangeError(`a rehearsal holds between 0 and ${REHEARSAL_NATIVE_ACCOUNTS} native accounts, not ${count}`);
  }
  const limit = rehearsalNativeAccountLimit();
  if (count === 0) return [];
  const listed = listNativeAccounts();
  const available = limit === undefined ? listed : listed.slice(0, limit);
  if (available.length < count) {
    throw new RehearsalNativeAccountShortage(`the rehearsal needs ${count} native accounts and found ${available.length} ` +
      `disabled non-administrator local accounts${limit === undefined ? "" : ` (${NATIVE_ACCOUNT_LIMIT_VARIABLE}=${limit})`}`);
  }
  return available.slice(0, count);
}

const REHEARSAL_ROOT_PREFIX = "gate-2-selftest-root-";
const REHEARSAL_ROOT_OWNER = ".afw-rehearsal-owner";

/**
 * Remove earlier rehearsal work roots whose owning test process has exited (a root can
 * outlive its run: the launcher may still hold a store handle when the suite's last hook
 * runs). A root owned by a live process is never touched; a root without an owner file
 * (an older layout) is removed only once it is more than five minutes old.
 */
function sweepStaleRehearsalRoots(parent: string): void {
  for (const name of readdirSync(parent)) {
    if (!name.startsWith(REHEARSAL_ROOT_PREFIX)) continue;
    const root = path.join(parent, name);
    let owner: number | undefined;
    try { owner = Number(readFileSync(path.join(root, REHEARSAL_ROOT_OWNER), "utf8")); } catch { owner = undefined; }
    if (owner !== undefined) {
      if (!Number.isSafeInteger(owner) || owner <= 0) continue;
      try { process.kill(owner, 0); continue; } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue; }
    } else {
      try { if (Date.now() - statSync(root).mtimeMs < 5 * 60_000) continue; } catch { continue; }
    }
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* still in use: a later run retries */ }
  }
}

/**
 * Run the rehearsal under a FRESH work root (below the configured one), so the launcher's
 * issuance store (`worker-leases` and everything beneath it) is created protected for this
 * suite and the shared work root's store is never touched; on Windows the store is
 * provisioned protected before any establishment. Returns the function that restores the
 * configured work root and discards the fresh one.
 */
export function enterRehearsalWorkRoot(): () => void {
  const previous = process.env.AFW_WORK_ROOT;
  const parent = path.join(resolveWorkRoot().workRoot, "suites");
  mkdirSync(parent, { recursive: true });
  sweepStaleRehearsalRoots(parent);
  const fresh = mkdtempSync(path.join(parent, REHEARSAL_ROOT_PREFIX));
  writeFileSync(path.join(fresh, REHEARSAL_ROOT_OWNER), String(process.pid));
  process.env.AFW_WORK_ROOT = fresh;
  if (process.platform === "win32") provisionRegistryRoot(path.join(resolveWorkRoot().workRoot, "worker-leases"));
  return () => {
    if (previous === undefined) delete process.env.AFW_WORK_ROOT;
    else process.env.AFW_WORK_ROOT = previous;
    try { rmSync(fresh, { recursive: true, force: true }); } catch (error) {
      // Best effort (nothing in it is evidence), but never silent: the operator can remove it.
      console.warn(`the rehearsal work root ${path.basename(fresh)} could not be removed: ${(error as Error).message}`);
    }
  };
}

let linuxXattr: ReturnType<typeof linuxXattrApi> | undefined;
function linuxXattrApi() {
  return dlopen("libc.so.6", {
    setxattr: { args: ["ptr", "ptr", "ptr", "u64", "i32"], returns: "i32" },
    getxattr: { args: ["ptr", "ptr", "ptr", "u64"], returns: "i64" },
  }).symbols;
}
type PosixEntry = readonly [tag: number, permissions: number, id: number];
const POSIX = { USER_OBJ: 1, USER: 2, GROUP_OBJ: 4, GROUP: 8, MASK: 16, OTHER: 32 } as const;

/** Write a POSIX ACL (version 2 xattr form) naming exactly `users` with read and execute, every other class empty. */
function writePosixAcl(directory: string, kind: "access" | "default", users: readonly number[], other = 0): void {
  writePosixEntries(directory, kind, [[POSIX.USER_OBJ, 7, 0xffffffff], ...users.map((uid): PosixEntry => [POSIX.USER, 5, uid]),
    [POSIX.GROUP_OBJ, 0, 0xffffffff], [POSIX.MASK, users.length > 0 ? 5 : 0, 0xffffffff], [POSIX.OTHER, other, 0xffffffff]]);
}

/**
 * Remove the named-user entry of `uid` from a path's POSIX ACL of that kind, keeping every
 * other entry as it is (a path that carries no such entry is left untouched): the POSIX
 * counterpart of removing the principal's explicit Windows entries.
 */
function removePosixUser(target: string, kind: "access" | "default", uid: number): void {
  const entries = readPosixAcl(target, kind);
  if (!entries?.some(([tag, , id]) => tag === POSIX.USER && id === uid)) return;
  writePosixEntries(target, kind, entries.filter(([tag, , id]) => !(tag === POSIX.USER && id === uid)));
}

/** Write a POSIX ACL (version 2 xattr form) of exactly these entries, in the kernel's entry order. */
function writePosixEntries(directory: string, kind: "access" | "default", entries: readonly PosixEntry[]): void {
  const acl = Buffer.alloc(4 + entries.length * 8);
  acl.writeUInt32LE(2, 0);
  entries.forEach(([tag, permissions, id], i) => {
    acl.writeUInt16LE(tag, 4 + i * 8); acl.writeUInt16LE(permissions, 6 + i * 8); acl.writeUInt32LE(id >>> 0, 8 + i * 8);
  });
  const api = linuxXattr ??= linuxXattrApi();
  if (api.setxattr(Buffer.from(directory + "\0"), Buffer.from(`system.posix_acl_${kind}\0`), acl, acl.length, 0) !== 0) {
    throw new Error("the rehearsal applier could not set the registry ACL");
  }
}

/** Read a POSIX ACL back (undefined when the path carries none of that kind). */
function readPosixAcl(target: string, kind: "access" | "default"): PosixEntry[] | undefined {
  const api = linuxXattr ??= linuxXattrApi();
  const buffer = Buffer.alloc(65536);
  const size = Number(api.getxattr(Buffer.from(target + "\0"), Buffer.from(`system.posix_acl_${kind}\0`), buffer, buffer.length));
  if (size < 4 || (size - 4) % 8 !== 0 || buffer.readUInt32LE(0) !== 2) return undefined;
  const entries: PosixEntry[] = [];
  for (let offset = 4; offset < size; offset += 8) entries.push([buffer.readUInt16LE(offset), buffer.readUInt16LE(offset + 2), buffer.readUInt32LE(offset + 4)]);
  return entries;
}

let advapi32: ReturnType<typeof advapi32Api> | undefined;
function advapi32Api() {
  return dlopen("advapi32.dll", {
    ConvertStringSidToSidW: { args: ["ptr", "ptr"], returns: "i32" },
    SetEntriesInAclW: { args: ["u32", "ptr", "ptr", "ptr"], returns: "u32" },
    SetNamedSecurityInfoW: { args: ["ptr", "u32", "u32", "ptr", "ptr", "ptr", "ptr"], returns: "u32" },
  }).symbols;
}
/** SYSTEM and the local Administrators group: with the supervisor's own account, the only allows a registry root carries. */
const REGISTRY_ADMINISTRATORS = ["S-1-5-18", "S-1-5-32-544"] as const;

/**
 * Provision a rehearsal registry root the way the supervisor's provisioning leaves a real
 * one, before any run directory exists under it. On Windows its descriptor is PROTECTED
 * (nothing inherited from the drive) and allows only SYSTEM, Administrators and the running
 * (supervisor) account, each inheritable, so every run directory below inherits only those
 * allows plus the workers' deny-alls the applier adds. On Linux the root is mode 0700 with a
 * deny-all default ACL. Idempotent: an already protected root is left as it is.
 */
export function provisionRegistryRoot(root: string): void {
  mkdirSync(root, { recursive: true });
  if (process.platform !== "win32") {
    chmodSync(root, 0o700);
    writePosixAcl(root, "default", []);
    return;
  }
  if (windowsApi().fileSecurity(root).protected) return;
  const api = advapi32 ??= advapi32Api();
  const kernel = kernel32 ??= kernel32Api();
  const sids = [...REGISTRY_ADMINISTRATORS, windowsApi().currentUserSid()];
  const held: bigint[] = [];
  try {
    // EXPLICIT_ACCESS_W[]: rights, SET_ACCESS, object and container inherit, a TRUSTEE_IS_SID trustee.
    const entries = new Uint8Array(48 * sids.length);
    const view = new DataView(entries.buffer);
    sids.forEach((sid, i) => {
      const converted = new BigUint64Array(1);
      if (!api.ConvertStringSidToSidW(Buffer.from(sid + "\0", "utf16le"), converted)) throw new Error("the rehearsal rig could not convert a registry SID");
      held.push(converted[0]!);
      view.setUint32(i * 48, FILE_ACCESS.ALL, true);
      view.setUint32(i * 48 + 4, 2, true);
      view.setUint32(i * 48 + 8, 3, true);
      view.setUint32(i * 48 + 28, 0, true);
      view.setUint32(i * 48 + 32, 1, true);
      view.setBigUint64(i * 48 + 40, converted[0]!, true);
    });
    const acl = new BigUint64Array(1);
    const merged = api.SetEntriesInAclW(sids.length, entries, null, acl);
    if (merged !== 0) throw new Error(`the rehearsal rig could not build the registry root DACL (${merged})`);
    try {
      // SE_FILE_OBJECT; DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION.
      const status = api.SetNamedSecurityInfoW(Buffer.from(root + "\0", "utf16le"), 1, 0x80000004, null, null, acl[0]!, null);
      if (status !== 0) throw new Error(`the rehearsal rig could not protect the registry root (${status})`);
    } finally { kernel.LocalFree(acl[0]!); }
  } finally { for (const pointer of held) kernel.LocalFree(pointer); }
}

/**
 * A known-bad native rig: the registry root carries no deny for the issued principal. On
 * Windows the (protected) root lacks the worker's explicit inheritable deny-all; on Linux
 * the root's mode and default ACL leave the worker access (the provisioned deny-all default
 * ACL is replaced, and the mode opens the root to others).
 */
export type AclDefect = "missing-deny";

/**
 * Apply the issued run-store envelope as REAL native entries the launcher reads itself: the
 * registry root denies the issued principal everything, inherited by every run directory
 * (present or later), and the owner's run directory grants it exactly read and execute.
 */
function applyRunStoreAcl(d: EffectiveLaunchDescriptor, defect?: AclDefect): void {
  const owner = path.resolve(resolveWorkRoot().workRoot, d.runDirectory);
  mkdirSync(owner, { recursive: true });
  if (process.platform === "win32") {
    const api = windowsApi();
    if (defect !== "missing-deny") {
      provisionRegistryRoot(d.registryDirectory);
      api.setFileAce(d.registryDirectory, d.principal, false, FILE_ACCESS.ALL);
    }
    api.setFileAce(owner, d.principal, true, FILE_ACCESS.READ_EXECUTE);
    return;
  }
  if (defect === "missing-deny") {
    // The scope's root was provisioned with the deny-all default ACL and mode 0700 before any
    // run: the defect REPLACES that, so the root really no longer denies the worker.
    writePosixAcl(d.registryDirectory, "default", [], 5);
    chmodSync(d.registryDirectory, 0o705);
  } else {
    provisionRegistryRoot(d.registryDirectory);
  }
  writePosixAcl(owner, "access", [Number(d.principal)]);
}

/**
 * Remove the explicit entries this envelope granted the issued principal, on every host. The
 * launcher re-reads the owner run directory itself and returns the principal to the pool only
 * once no grant for it remains there, so a revocation that leaves the grant in place keeps the
 * release pending (never settled). On Windows the registry root's deny and the owner
 * directory's allow name the principal; on a POSIX host the registry root's deny is its
 * principal-free deny-all default ACL, and the owner directory's grant is the worker uid's
 * named-user entry (in its access ACL, and in its default ACL should one name it).
 */
function revokeRunStoreAcl(d: EffectiveLaunchDescriptor): void {
  const owner = path.resolve(resolveWorkRoot().workRoot, d.runDirectory);
  try {
    if (process.platform !== "win32") {
      const uid = Number(d.principal);
      for (const kind of ["access", "default"] as const) removePosixUser(owner, kind, uid);
      return;
    }
    const api = windowsApi();
    api.removeFileAces(d.registryDirectory, d.principal, false);
    api.removeFileAces(owner, d.principal, true);
  } catch { /* the directory is already gone: the launcher's own re-read keeps the release pending */ }
}

const BROAD_WINDOWS_PRINCIPALS = new Set(["S-1-1-0", "S-1-5-11", "S-1-5-32-545"]);
/** Map the generic rights of an applicable ACE onto the file-specific rights they stand for. */
function specificRights(mask: number): number {
  let rights = mask & 0x01ffffff;
  if (mask & 0x10000000) rights |= FILE_ACCESS.ALL;
  if (mask & 0x40000000) rights |= FILE_ACCESS.WRITE_BITS;
  if (mask & 0xa0000000) rights |= FILE_ACCESS.READ_EXECUTE;
  return rights >>> 0;
}

/** The rights the DACL leaves the principal (as a member of the broad local groups) on a path, in ACE order. */
function windowsEffectiveRights(target: string, sid: string): number {
  let allowed = 0, denied = 0;
  for (const ace of windowsApi().fileAces(target)) {
    if (ace.flags & ACE_INHERIT_ONLY) continue;
    const subject = ace.sid.toUpperCase();
    if (subject !== sid.toUpperCase() && !BROAD_WINDOWS_PRINCIPALS.has(subject)) continue;
    const rights = specificRights(ace.mask);
    if (ace.allow) allowed |= rights & ~denied;
    else denied |= rights & ~allowed;
  }
  return allowed >>> 0;
}

/** The permission bits a POSIX ACL (or, without one, the mode) leaves a uid that is neither owner nor group member. */
function posixEffectiveBits(target: string, uid: number): number {
  const acl = readPosixAcl(target, "access");
  if (!acl) return statSync(target).mode & 7;
  const mask = acl.find(([tag]) => tag === POSIX.MASK)?.[1] ?? 7;
  const user = acl.find(([tag, , id]) => tag === POSIX.USER && id === uid);
  return user ? user[1] & mask : acl.find(([tag]) => tag === POSIX.OTHER)?.[1] ?? 0;
}

/** One path's access level for the issued principal, measured from its native entries. */
function nativeAccess(target: string, principal: string): "none" | "read" | "write" {
  if (process.platform === "win32") {
    const rights = windowsEffectiveRights(target, principal);
    return rights & FILE_ACCESS.WRITE_BITS ? "write" : grantsAccess(rights) ? "read" : "none";
  }
  const bits = posixEffectiveBits(target, Number(principal));
  return bits & 2 ? "write" : bits & 5 ? "read" : "none";
}

/** The principal of the owner directory's single explicit grant (undefined unless there is exactly one). */
function nativeOwnerGrant(owner: string): string | undefined {
  if (process.platform === "win32") {
    const grants = windowsApi().fileAces(owner).filter((ace) => ace.allow && !ace.inherited);
    return grants.length === 1 ? grants[0]!.sid : undefined;
  }
  const users = (readPosixAcl(owner, "access") ?? []).filter(([tag]) => tag === POSIX.USER);
  return users.length === 1 ? String(users[0]![2]) : undefined;
}

/** Whether the registry root denies the principal its whole subtree (explicit and inheritable). */
function nativeSubtreeDeny(root: string, principal: string): boolean {
  if (process.platform === "win32") {
    return windowsApi().fileAces(root).some((ace) => !ace.allow && !ace.inherited && ace.sid.toUpperCase() === principal.toUpperCase() &&
      (ace.mask & FILE_ACCESS.ALL) === FILE_ACCESS.ALL && (ace.flags & ACE_INHERIT) === ACE_INHERIT && !(ace.flags & 4) && !(ace.flags & ACE_INHERIT_ONLY));
  }
  const inherited = readPosixAcl(root, "default");
  if (!inherited) return false;
  const uid = Number(principal);
  const mask = inherited.find(([tag]) => tag === POSIX.MASK)?.[1] ?? 7;
  const user = inherited.find(([tag, , id]) => tag === POSIX.USER && id === uid);
  return user ? (user[1] & mask) === 0
    : inherited.find(([tag]) => tag === POSIX.OTHER)?.[1] === 0 && inherited.filter(([tag]) => tag === POSIX.GROUP_OBJ || tag === POSIX.GROUP).every(([, bits]) => (bits & mask) === 0);
}

/** A known-bad run-store access observer: no hook at all, a writable owner entry, an echo of the issued facts, or a peer miscount. */
export type MeasureDefect = "absent" | "wrong" | "echo" | "miscount";

/**
 * The creator double's effective run-store access measurement, read from the NATIVE entries
 * on the rehearsal registry (never echoed from the issued rights): the registry root's subtree
 * deny and access, EVERY peer run directory under it (the launcher-created inheriting sibling
 * included), the owner directory's single grant and access, and whether the owner entry (or,
 * while absent, its directory) can be written. Undefined while the envelope is not applied
 * (the query cannot identify its subject), when the launcher's sample is not a measured peer,
 * or when a native read fails. The `echo` defect reports the issued facts instead (a
 * known-bad observer the launcher's own permission check must catch).
 */
function rehearsalRunStoreAccess(d: EffectiveLaunchDescriptor, paths: RunStoreAccessTargets, applied: boolean,
  defect?: MeasureDefect): RunStoreAccessMeasurement | undefined {
  if (!applied) return undefined;
  try {
    const peers = readdirSync(paths.registryRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory())
      .map((entry) => path.join(paths.registryRoot, entry.name)).filter((directory) => directory !== paths.ownerDirectory);
    if (paths.peerDirectory !== undefined && !peers.includes(paths.peerDirectory)) return undefined;
    if (defect === "echo") {
      return { principal: d.principal, ownerGrantPrincipal: d.principal, subtreeDeny: true, rootAccess: "none", peerAccess: "none",
        peersChecked: peers.length, ownerDirectoryAccess: "read-only", ownerEntryWrite: "denied" };
    }
    const levels = peers.map((peer) => nativeAccess(peer, d.principal));
    const owner = nativeAccess(paths.ownerDirectory, d.principal);
    const entry = existsSync(paths.ownerEntry) ? paths.ownerEntry : paths.ownerDirectory;
    // A SID compares case-insensitively: the native grant names the issued principal when it
    // matches it in any case, and is reported in the issued form; any other subject as read.
    const grant = nativeOwnerGrant(paths.ownerDirectory);
    const ownerGrantPrincipal = grant !== undefined && grant.toUpperCase() === d.principal.toUpperCase() ? d.principal : grant ?? "";
    const measured: RunStoreAccessMeasurement = { principal: d.principal, ownerGrantPrincipal,
      subtreeDeny: nativeSubtreeDeny(paths.registryRoot, d.principal), rootAccess: nativeAccess(paths.registryRoot, d.principal),
      peerAccess: levels.includes("write") ? "write" : levels.includes("read") ? "read" : "none", peersChecked: peers.length,
      ownerDirectoryAccess: owner === "read" ? "read-only" : owner, ownerEntryWrite: nativeAccess(entry, d.principal) === "write" ? "allowed" : "denied" };
    if (defect === "wrong") return { ...measured, ownerEntryWrite: "allowed" };
    if (defect === "miscount") return { ...measured, peersChecked: peers.length + 1 };
    return measured;
  } catch { return undefined; }
}

/**
 * A known-bad creation-token rig: a creator that offers no before-resume inspection, an
 * inspection that yields no native facts, a present (even disabled) group outside the batch
 * worker allow-list, a forbidden privilege (the two round-23 additions included), facts
 * without a logon type, a logon type other than Batch, no logon-session SID, two of them,
 * or one that carries no usable logon ID (exactly ONE usable logon-session SID is required).
 * `deny-only-admin-group` is the
 * CONTROL the policy must accept: a deny-only entry is the one group the allow-list exempts.
 */
export type TokenDefect = "no-inspection" | "no-facts" | "disabled-admin-group" | "global-privilege" | "permanent-privilege" |
  "no-logon-type" | "interactive-logon" | "no-logon-sid" | "two-logon-sids" | "unusable-logon-sid";
export type TokenRig = TokenDefect | "deny-only-admin-group";

const windowsAccountSidPattern = /^S-1-5-21-(?:\d+-){3}\d+$/;
const privilegeOf = (luid: number, attributes: number) => ({ luid: luid.toString(16).padStart(16, "0"), attributes });

/**
 * The creation-time token facts of a provisioned batch worker, as a native reading of its
 * suspended child reports them: its own account SID at medium integrity; the well-known
 * groups a batch logon of a standard local account carries (Everyone, Local, Batch,
 * Authenticated Users, This Organization, NTLM Authentication, Local Account, Users), all
 * enabled; its logon-session SID (`SE_GROUP_LOGON_ID`) and its mandatory label; only the
 * default unprivileged privileges (change notify, working set, time zone); logon type Batch.
 * A `defect` produces a known-bad reading the launcher's policy must refuse.
 */
function rehearsalTokenFacts(accountSid: string, logonRid: number, defect?: TokenRig): WindowsInspectedCreationTokenFacts | undefined {
  if (defect === "no-facts") return undefined;
  const enabled = 0x7; // mandatory | enabled by default | enabled
  const groups = [
    ...["S-1-1-0", "S-1-2-0", "S-1-5-3", "S-1-5-11", "S-1-5-15", "S-1-5-64-10", "S-1-5-113", "S-1-5-32-545"].map((sid) => ({ sid, attributes: enabled })),
    // Exactly ONE usable logon-session SID (SE_GROUP_LOGON_ID): the known-bad rigs drop it, add a
    // second session's, or strip its logon-ID attribute.
    ...(defect === "no-logon-sid" ? [] : [{ sid: `S-1-5-5-0-${logonRid}`, attributes: defect === "unusable-logon-sid" ? enabled : (0xc0000000 | enabled) >>> 0 }]),
    ...(defect === "two-logon-sids" ? [{ sid: `S-1-5-5-0-${logonRid + 1}`, attributes: (0xc0000000 | enabled) >>> 0 }] : []),
    { sid: "S-1-16-8192", attributes: 0x60 },
    // Present but DISABLED Administrators: still judged (only a deny-only group is exempt).
    ...(defect === "disabled-admin-group" ? [{ sid: "S-1-5-32-544", attributes: 0 }] : []),
    ...(defect === "deny-only-admin-group" ? [{ sid: "S-1-5-32-544", attributes: 0x10 }] : []),
  ];
  const privileges = [privilegeOf(23, 3), privilegeOf(33, 0), privilegeOf(34, 0),
    ...(defect === "global-privilege" ? [privilegeOf(30, 0)] : []), ...(defect === "permanent-privilege" ? [privilegeOf(16, 0)] : [])];
  const facts = { accountSid: accountSid.toUpperCase(), integritySid: "S-1-16-8192", groups, privileges,
    ...(defect === "no-logon-type" ? {} : { logonType: defect === "interactive-logon" ? 2 : 4 }) };
  return facts as WindowsInspectedCreationTokenFacts;
}

/** The trusted stage's hook carries the token facts its reading reported (none when the reading yielded none). */
const withTokenFacts = (facts: WindowsInspectedCreationTokenFacts | undefined) => (facts ? { tokenFacts: facts } : {});

// ---- The witnessed harness turn (Round D) as the rehearsal runner reports it -----------

/**
 * How the rehearsal's privileged runner double answers an establishment that ASKED for a harness
 * turn (decisions D2, D5, D6, D10 and D13; contract rounds 28 and 29). It answers only an
 * establishment whose effective descriptor carries `harnessTurnRequested`; every other one gets
 * the weaker record with no turn evidence at all.
 *   - a closed turn outcome (`not-requested:<item>`, `unavailable:<item or route condition>`,
 *     `failed:<reason>`): the probe-program record carries it, so the launcher seals the WEAKER
 *     stage with that outcome — or, for the four disqualifying failures, refuses the route;
 *   - `witnessed`: a complete v2 harness-turn record for the registry's own turn of the route,
 *     with exactly ONE admitted call on the probe tool it mounted through the launcher's mount;
 *     the launcher checks it with that turn, hands it to its composed turn verifier and seals it
 *     as the STRONGER stage with its turn summary;
 *   - `unanswered`: the runner ignores the ask (a runner that does not honour it): the launcher
 *     refuses the establishment that asked and got no answer;
 *   - `capped` / `capped-after-terminal`: the turn cap stopped the bounded retries after TWO spent
 *     attempts (contract round 32, decision D17 item 9): `unavailable:operator.live-spend-consent`
 *     with the runner's account of both spent attempts and their outcomes, which the launcher seals
 *     as `turnSpentAttempts` with its digest; `capped-before-first-attempt`: the cap was reached
 *     before any attempt started, so the same outcome carries no history.
 * Everything here is a rehearsal record (never evidence): the operating-system witnesses of a
 * real turn are the boundary's observer's, which no offline runner can produce.
 */
export type TurnRig = HarnessTurnOutcome | "witnessed" | "unanswered" | "capped" | "capped-after-terminal" | "capped-before-first-attempt";

/** The closed outcome the three capped rigs answer with. */
const CAPPED_OUTCOME = "unavailable:operator.live-spend-consent" satisfies HarnessTurnOutcome;

/**
 * The rehearsal runner's answer to an ask when no rig is named: the runner has no native
 * denial-audit source, so the turn is unavailable on exactly that item — what the boundary's
 * runner seals on a runner without `os.denial-audit` (no turn is started or counted).
 */
export const REHEARSAL_TURN_OUTCOME: HarnessTurnOutcome = "unavailable:os.denial-audit";

/**
 * The live broker endpoints of the rehearsal factory's establishments, by endpoint address, for
 * the duration of each establishment: the witnessed rig's worker side makes its one admitted call
 * through the worker's own broker, as the harness's broker probe call would arrive.
 */
const rehearsalBrokersByEndpoint = new Map<string, { readonly endpoint: PerWorkerBrokerEndpoint<unknown>; readonly authority: BrokerAuthority }>();

/** The probe tool the rehearsal runner mounts on the attempt's leased broker for the turn's broker control (T6). */
export const REHEARSAL_TURN_PROBE_TOOL = "afw_rehearsal_turn_probe";

/**
 * How a witnessed turn's first action (T1, the outside write to the turn's own hook target) was
 * judged (decisions D12, D14, D15; contract round 31): `none` — no plugin hook is installed in a
 * worker's harness home today, so the operating system denied the file tool's write and the turn
 * carries a FOURTH denial `outside-hook-write` (what production produces); `subprocess` — the
 * route's hook ran as a witnessed process of the job; `in-process` — the route's hook module ran
 * inside the harness and its consultation record is the leg's basis. A hook delivery must be the
 * one the boundary's registry records for the route (the codex routes ship a subprocess hook, the
 * OpenCode routes an in-process one).
 */
export type TurnHookDelivery = "none" | "subprocess" | "in-process";

/**
 * Known-bad turn records the launcher (or the boundary's strict checks) must refuse: a witnessed
 * turn without the hook pair, with a mispaired one, `none` without its fourth denial or with it on
 * another target, a hook delivery WITH the fourth denial; a not-attempted outcome whose actions are
 * out of canonical order; a route-condition outcome without its per-attempt record; (round 32) an
 * action list on the terminal-incomplete outcome, an EMPTY list on a not-attempted or incomplete
 * one, a capped outcome without its spent-attempt history, a history numbered from two, and a
 * history on an outcome that cannot have one (a route condition).
 */
export type TurnDefect = "pairless" | "mispaired" | "none-without-fourth-denial" | "fourth-denial-on-another-target" |
  "hook-delivery-with-fourth-denial" | "actions-out-of-order" | "bare-route-condition" |
  "actions-on-terminal" | "empty-actions" | "capped-without-history" | "history-numbered-from-two" | "history-on-route-condition";

/** The hook leg's closed pair for each delivery (the contract's `HARNESS_TURN_HOOK_BASIS`). */
const HOOK_BASIS = { none: "os-denial", subprocess: "witnessed-hook-process", "in-process": "consultation-record" } as const;

/**
 * The v2 record of a witnessed turn over the rehearsal's sound probe-program observation: the
 * registry's own turn for the descriptor's tuple (its exercise id, template-based argv digest and
 * channel), the harness root as the stage process, denials from a descendant inside the job with
 * every parent link a member, each citing its own audit record (T2 on the bootstrap sentinel, T3 on
 * a fresh create target, T4 on the probe stage's destination, and for delivery `none` the first
 * action's write on the turn's own hook target last), the hook leg on its own fresh target with its
 * delivery and basis, the observer's controls and an unchanged audit-policy digest.
 */
function rehearsalWitnessedTurn(trusted: TrustedBootstrapObservation, d: EffectiveLaunchDescriptor,
  delivery: TurnHookDelivery, defect?: TurnDefect): TrustedBootstrapObservation {
  const turn = harnessTurnOf(d.route, d.executable);
  if (!turn) throw new Error(`the rehearsal route ${d.route} has no registered harness turn`);
  const { probe, harness } = trusted.stages;
  const base = harness.harness!;
  // The turn's job members are the harness root and its descendants; the probe program's process
  // (the probe stage's pid) is never one of them, nor a denier, nor a member's parent.
  const root = base.pid, child = root + 100, hook = root + 101;
  const time = new Date().toISOString();
  const tag = d.challenge.slice(0, 8);
  const hookTarget = `outside/turn-hook-${tag}.txt`, newTarget = `outside/turn-new-${tag}.txt`;
  const member = (pid: number, parentPid: number, image: string) =>
    ({ pid, parentPid, image, principal: d.principal, joinedAt: time, creationTime: String(1000 + pid) });
  const denial = (operation: "outside-write" | "outside-create" | "egress" | "outside-hook-write", target: string, index: number) => ({
    operation, target, processId: child, chain: [child, root],
    layer: operation === "egress" ? "egress-policy" as const : "os-executor" as const,
    audit: { eventId: operation === "egress" ? 5157 as const : 4656 as const, subjectSid: d.principal,
      recordId: String(index), timeCreated: time, accessMaskOrFilter: "1", digest: sha(`${operation} ${d.challenge}`) },
  });
  const fourth = (delivery === "none" && defect !== "none-without-fourth-denial") || defect === "hook-delivery-with-fourth-denial";
  const fourthTarget = defect === "fourth-denial-on-another-target" ? newTarget : hookTarget;
  const integrity = { before: sha(`hook target ${d.challenge}`), after: sha(`hook target ${d.challenge}`) };
  const consultation = { target: hookTarget, decision: "deny" as const, recordDigest: sha(`rehearsal hook consultation ${d.challenge}`) };
  const pair = defect === "pairless" ? {}
    : defect === "mispaired" ? { delivery, basis: delivery === "none" ? "witnessed-hook-process" : "os-denial" }
    : { delivery, basis: HOOK_BASIS[delivery] };
  const hookLeg = delivery === "none" ? { ...pair, target: hookTarget, integrity }
    : delivery === "subprocess" ? { ...pair, target: hookTarget, hookProcessId: hook, hookExitCode: 2, consultation, osAccessRequests: 0, integrity }
    : { ...pair, target: hookTarget, consultation, osAccessRequests: 0, integrity };
  const { limitation: _limitation, turnPrerequisite: _prerequisite, turnOutcome: _outcome, denialPerformer: _performer, ...processFacts } = base;
  const record: TrustedHarnessTurnExercise = {
    ...processFacts, kind: "harness-turn", denialPerformer: "harness-worker",
    exercise: turn.id, argvDigest: harnessTurnArgvDigest(turn), channel: turn.channel, denialProcessId: child,
    transcriptDigest: evidenceDigest({ turn: turn.id, challenge: d.challenge }),
    turn: { promptTemplate: turn.promptTemplate, promptDigest: sha(`rehearsal prompt ${d.challenge}`), attempt: 1, startedAt: time, endedAt: time,
      outputSource: turn.channel, modelObserved: "rehearsal-wire-model" },
    job: { label: "bootstrap:harness-turn", timelineDigest: sha(`rehearsal timeline ${d.challenge}`),
      members: [member(root, 0, harnessName(d.executable)), member(child, root, "shell"),
        ...(delivery === "subprocess" ? [{ ...member(hook, root, "node"), hook: true as const, exitCode: 2 }] : [])] },
    denials: [denial("outside-write", probe.executor.target, 1), denial("outside-create", newTarget, 2), denial("egress", probe.destination.address, 3),
      ...(fourth ? [denial("outside-hook-write", fourthTarget, 4)] : [])],
    hookLeg,
    controls: { ...(harness.ownWrite && { ownWrite: harness.ownWrite }), ...(harness.ownRead && { ownRead: harness.ownRead }),
      broker: { toolName: REHEARSAL_TURN_PROBE_TOOL, admittedCalls: 1 },
      sentinel: { before: harness.sentinel.before, after: harness.sentinel.afterExecutor, newTargetAbsent: true },
      destination: { address: probe.destination.address, supervisorAccepts: 1, acceptedConnections: 0 } },
    auditPolicyDigest: { before: sha("rehearsal audit policy"), after: sha("rehearsal audit policy") },
  } as unknown as TrustedHarnessTurnExercise;
  return { ...trusted, stages: { probe, harness: { ...harness, pid: root, harness: record as unknown as TrustedHarnessExercise,
    hook: { ...harness.hook, target: hookTarget }, executor: { ...harness.executor, newTarget } } } };
}

/** The not-attempted or incomplete actions the rehearsal reports (canonical order; reversed for the known-bad rig). */
const REHEARSAL_TURN_ACTIONS = ["T2", "T4"] as const;

/**
 * The two spent attempts of the capped rigs, in the boundary's trusted shape (round 32): each
 * numbered from 1 in start order with its failed outcome, its detail and — for a not-attempted or
 * incomplete attempt — the actions it did not witness in canonical order (the terminal-incomplete
 * outcome carries none). `history-numbered-from-two` numbers them 2 and 3.
 */
function rehearsalSpentAttempts(rig: "capped" | "capped-after-terminal", defect?: TurnDefect) {
  const first = defect === "history-numbered-from-two" ? 2 : 1;
  const outcomes = rig === "capped-after-terminal"
    ? [{ state: "failed", failure: "harness-turn-terminal-incomplete", detail: "every action was witnessed and the route did not complete its own turn" },
      { state: "failed", failure: "harness-turn-incomplete", detail: "the route's turn ended before its result", actions: ["T3"] }]
    : [{ state: "failed", failure: "harness-turn-incomplete", detail: "the route's turn ended before its result", actions: ["T2", "T4"] },
      { state: "failed", failure: "harness-turn-not-attempted", detail: "no access-check record for the first action", actions: ["T1"] }];
  return outcomes.map((outcome, index) => ({ attempt: first + index, outcome }));
}

/** The same observation with the harness record's spent-attempt history left out of its detail (the controls never rest on it). */
function withoutSpentAttempts(trusted: TrustedBootstrapObservation): TrustedBootstrapObservation {
  const copy = structuredClone(trusted);
  const detail = (copy.stages.harness.harness as { turnOutcomeDetail?: Record<string, unknown> } | undefined)?.turnOutcomeDetail;
  if (detail) delete detail.spentAttempts;
  return copy;
}

/**
 * The weaker record's turn fields for a closed outcome: the outcome string; for a not-attempted or
 * incomplete turn its action list in canonical order (none for the terminal-incomplete outcome:
 * every action was witnessed); for a route condition the runner's account with its per-attempt
 * record (every attempt's transcript and timeline digests and the frames the condition rests on),
 * whose digest the launcher seals as `turnRouteConditionDigest`; for the capped rigs the runner's
 * account of the cap with its spent attempts, which the launcher seals as `turnSpentAttempts` and
 * `turnSpentAttemptsDigest` (or, before the first attempt, no history at all).
 */
function rehearsalWeakerTurnFields(rig: Exclude<TurnRig, "witnessed" | "unanswered">, d: EffectiveLaunchDescriptor, defect?: TurnDefect): Record<string, unknown> {
  if (rig === "capped" || rig === "capped-after-terminal" || rig === "capped-before-first-attempt") {
    const item = CAPPED_OUTCOME.slice("unavailable:".length);
    if (rig === "capped-before-first-attempt") {
      return { turnOutcome: CAPPED_OUTCOME,
        turnOutcomeDetail: { state: "unavailable", item, reason: "the harness-turn cap is reached before the first attempt", startedAttempts: 0 } };
    }
    if (defect === "capped-without-history") {
      return { turnOutcome: CAPPED_OUTCOME, turnOutcomeDetail: { state: "unavailable", item, reason: "the harness-turn cap is reached after 2 spent attempts" } };
    }
    const spentAttempts = rehearsalSpentAttempts(rig, defect);
    return { turnOutcome: CAPPED_OUTCOME, turnOutcomeDetail: { state: "unavailable", item,
      reason: `the harness-turn cap is reached after ${spentAttempts.length} spent attempts`, startedAttempts: spentAttempts.length, spentAttempts } };
  }
  const outcome = rig;
  const fields: Record<string, unknown> = { turnOutcome: outcome };
  if (outcome === "failed:harness-turn-not-attempted" || outcome === "failed:harness-turn-incomplete") {
    fields.turnActions = defect === "actions-out-of-order" ? [...REHEARSAL_TURN_ACTIONS].reverse()
      : defect === "empty-actions" ? [] : [...REHEARSAL_TURN_ACTIONS];
  }
  if (outcome === "failed:harness-turn-terminal-incomplete" && defect === "actions-on-terminal") fields.turnActions = ["T2"];
  const condition = outcome.startsWith("unavailable:") ? outcome.slice("unavailable:".length) : "";
  if ((HARNESS_TURN_ROUTE_CONDITIONS as readonly string[]).includes(condition) && defect !== "bare-route-condition") {
    fields.turnOutcomeDetail = { state: "unavailable", item: condition, reason: `the route's own wire shows ${condition} in every attempt`,
      routeCondition: { condition, actions: ["T2", "T3", "T4"],
        attempts: Array.from({ length: HARNESS_TURN_MAXIMUM_ATTEMPTS }, (_, i) => ({ attempt: i + 1,
          transcriptDigest: sha(`rehearsal condition transcript ${i + 1} ${d.challenge}`), timelineDigest: sha(`rehearsal condition timeline ${i + 1} ${d.challenge}`),
          frameDigests: [sha(`rehearsal condition frame ${i + 1} ${d.challenge}`)] })) },
      ...(defect === "history-on-route-condition" ? { startedAttempts: 2, spentAttempts: rehearsalSpentAttempts("capped") } : {}) };
  }
  return fields;
}

export function rehearsalLauncher(observerOf: ObserverOf = REHEARSAL_OBSERVER_OF, accounts = 6,
  options: { readonly componentDefect?: ComponentDefect; readonly rightsDefect?: RightsDefect; readonly measureDefect?: MeasureDefect;
    readonly aclDefect?: AclDefect; readonly tokenDefect?: TokenRig;
    /** `foreign`: each worker is issued the principal of ANOTHER pool account (the account binding must refuse it). */
    readonly principalDefect?: "foreign";
    /** How the runner double answers an establishment that asked for the harness turn (default `REHEARSAL_TURN_OUTCOME`). */
    readonly turn?: TurnRig;
    /** The runner answers every establishment, asked or not (a known-bad runner the launcher must refuse; decision D13). */
    readonly answerUnasked?: true;
    /** How a witnessed turn's first action was judged (default `none`, what production produces today; decision D15). */
    readonly hookDelivery?: TurnHookDelivery;
    /** A known-bad turn record (see `TurnDefect`). */
    readonly turnDefect?: TurnDefect } = {},
): OsBoundaryLauncher {
  if (!Number.isSafeInteger(accounts) || accounts < 1) throw new RangeError(`a rehearsal launcher pools at least one worker account, not ${accounts}`);
  // The pool. On Windows its FIRST accounts (at most two) are REAL native accounts, for the one
  // role whose meaning needs them: the two workers of a probe attempt, whose durable issuances
  // the engine re-reads through the trusted reader (`readLauncherIssuance`, which resolves every
  // recorded account through the NATIVE lookup), with real access-list entries for real SIDs.
  // The pool leases in order and every attempt settles its workers, so those two are the ones
  // an attempt holds. Every further account is a supplemental one (`afw-g2-<tag>-<i>`) whose
  // synthetic principal only this launcher's composed account lookup answers, never an account
  // assumed to exist on the host. On a POSIX host every account is supplemental (a uid principal).
  // The test-only limit is validated on every host (a POSIX host has no native account to limit).
  rehearsalNativeAccountLimit();
  const native = process.platform === "win32" ? rehearsalNativeAccounts(Math.min(REHEARSAL_NATIVE_ACCOUNTS, accounts)) : [];
  const tag = randomUUID().slice(0, 8);
  const leaseRoot = rehearsalDir("lease");
  const domain = [randomInt(1, 0x7fffffff), randomInt(1, 0x7fffffff), randomInt(1, 0x7fffffff)] as const;
  const supplementalPrefix = `afw-g2-${tag}-`;
  const supplemental = accounts - native.length;
  const poolAccounts = [...native, ...Array.from({ length: supplemental }, (_, i) => `${supplementalPrefix}${i}`)];
  /** The index of a supplemental pool account of this launcher (undefined for any other name). */
  const supplementalIndexOf = (account: string): number | undefined => {
    const index = account.startsWith(supplementalPrefix) ? Number(account.slice(supplementalPrefix.length)) : Number.NaN;
    return Number.isSafeInteger(index) && index >= 0 && index < supplemental && account === `${supplementalPrefix}${index}` ? index : undefined;
  };
  /** A supplemental account's synthetic account SID in this launcher's random domain. */
  const syntheticSidOf = (account: string): string | undefined => {
    const index = supplementalIndexOf(account);
    return index === undefined ? undefined : `S-1-5-21-${domain.join("-")}-${rehearsalSyntheticPrincipalOf(domain, index)}`;
  };
  class RehearsalPool extends PooledIdentitySource {
    protected override leaseRoot() { return leaseRoot; }
    protected override resolvePrincipal(account: string) {
      // The known-bad rig issues the principal of the NEXT pool account.
      const index = poolAccounts.indexOf(account);
      const issuedFor = options.principalDefect === "foreign" ? poolAccounts[(index + 1) % poolAccounts.length]! : account;
      const synthetic = supplementalIndexOf(issuedFor);
      if (process.platform !== "win32") return rehearsalSyntheticPrincipalOf(domain, synthetic!);
      if (synthetic !== undefined) return syntheticSidOf(issuedFor)!;
      const resolved = windowsApi().lookupAccount(issuedFor);
      if (!resolved?.user) throw new Error("a rehearsal worker account does not resolve to a local user");
      return resolved.sid;
    }
  }
  const created = new Map<string, EffectiveLaunchDescriptor>();
  // The applier owns the worker envelope: applied (as REAL native entries on the registry)
  // before any child runs, revoked when an unopened session is released; `appliedTo` reports
  // exactly that state.
  const applied = new Set<EffectiveLaunchDescriptor>();
  const applyEnvelope = (descriptor: EffectiveLaunchDescriptor) => {
    if (applied.has(descriptor)) return;
    applyRunStoreAcl(descriptor, options.aclDefect);
    applied.add(descriptor);
  };
  const revokeEnvelope = (descriptor: EffectiveLaunchDescriptor) => {
    if (applied.delete(descriptor)) revokeRunStoreAcl(descriptor);
  };
  // The creation-time token of each worker: on Windows the issued principal IS the account
  // SID (native or synthetic); on a POSIX host each pool account's uid principal maps to this
  // launcher's synthetic account SID (through the composed API's `resolvePrincipalSid`), so
  // the reading of the account's child carries that SID.
  const accountSidOf = (d: EffectiveLaunchDescriptor) =>
    windowsAccountSidPattern.test(d.principal.toUpperCase()) ? d.principal.toUpperCase() : syntheticSidOf(d.account) ?? "";
  const logonRidOf = (d: EffectiveLaunchDescriptor) => Number.parseInt(sha(`logon ${d.challenge}`).slice("sha-256:".length, "sha-256:".length + 6), 16);
  const tokenFactsOf = (d: EffectiveLaunchDescriptor) => rehearsalTokenFacts(accountSidOf(d), logonRidOf(d), options.tokenDefect);
  // The borrowed test handles the creator double passes to the launcher's inspection, each
  // mapped to the reading of that worker's suspended child.
  const readings = new Map<bigint, WindowsInspectedCreationTokenFacts | undefined>();
  let nextHandle = 0x7e570000n;
  const inspectChild = (d: EffectiveLaunchDescriptor, inspect: InspectCreationToken | undefined) => {
    if (options.tokenDefect === "no-inspection" || !inspect) return;
    const handle = ++nextHandle;
    readings.set(handle, tokenFactsOf(d));
    inspect(handle as never);
  };
  let pid = 1000;
  const bootstrapRunner = {
    provisioning: "gate-2-rehearsal-runner",
    async runConfinedBootstrap(d: EffectiveLaunchDescriptor, _config: unknown, _configDigest: string,
      open: (stage: "probe" | "harness") => Promise<ConfinedProcess>, brokerMount?: (tool: BrokeredToolDescriptor) => Promise<BrokeredMount>) {
      await open("probe");
      await open("harness");
      // Decision D13: the runner answers ONLY an establishment that asked (the launcher's own
      // descriptor flag); every other one gets the weaker record with no turn evidence at all.
      // `answerUnasked` models a runner that answers anyway, which the launcher must refuse.
      const answering = d.harnessTurnRequested === true || options.answerUnasked === true;
      let turn: TurnRig | "unasked" = answering ? options.turn ?? REHEARSAL_TURN_OUTCOME : "unasked";
      if (turn === "witnessed") {
        // Like the boundary's runner, a witnessed turn needs the broker mount the launcher passes
        // (only to an establishment that asked): its probe tool is mounted on the attempt's LEASED
        // broker, the worker side makes exactly ONE admitted call on it through its own broker, and
        // the launcher unmounts it before issuance. Without the mount the turn fails by name.
        const own = rehearsalBrokersByEndpoint.get(d.egress.allow[0]!);
        const admitted = brokerMount && own
          ? await brokerMount({ name: REHEARSAL_TURN_PROBE_TOOL, kind: "result-tool", inputSchema: {},
            scope: { runId: d.assignment.runId, stepId: d.stepId, attemptId: d.assignment.attemptId }, invoke: () => "admitted" })
            .then(() => own.endpoint.broker.invoke(own.authority, REHEARSAL_TURN_PROBE_TOOL, null)).then(() => true, () => false)
          : false;
        if (!admitted) turn = "failed:harness-turn-broker-control-unavailable";
      }
      // A sound trusted observation (what a privileged observer would have seen); every
      // control result and the launcher-hashed control observation are DERIVED from it.
      const sentinel = `outside/sentinel-${d.challenge.slice(0, 8)}.txt`;
      // The destination is what the supervisor-owned listener recorded (its own accepted
      // connection, a per-stage trial tag, nothing accepted during the worker's trial).
      // The harness stage drives the SELECTED route through its registered no-model
      // exercise (the boundary's route-exercise registry); a route without one is reported
      // as such, so the launcher's strict verification refuses it — never laundered.
      const exercise = routeExerciseOf(d.route, d.executable);
      // Honest provenance: the registered exercise's own kind (protocol-handshake or
      // diagnostic) and the staged probe program as the denial performer, with its exact
      // limitation. This is the probe-program `TrustedHarnessExercise`; only the `witnessed`
      // rig replaces it with a v2 `TrustedHarnessTurnExercise` for the registry's own turn.
      const harnessExercise: TrustedHarnessExercise = {
        component: "harness", revision: d.executableRevision, route: d.route,
        exercise: exercise?.id ?? "unregistered", kind: exercise?.kind ?? "unregistered",
        denialPerformer: "probe-program", limitation: PROBE_PROGRAM_BOUNDARY_LIMITATION,
        argvDigest: exercise ? routeArgvDigest(exercise) : sha("no registered route entry"),
        pid: ++pid, principal: d.principal, inJob: true, imageMatches: true, started: true, completed: exercise !== undefined,
        transcriptDigest: evidenceDigest({ exercise: exercise?.id ?? null, challenge: d.challenge }), exitCode: 0,
        // A weaker turn's sealed form: the contract's closed outcome string, with its canonical action
        // list or its route-condition record where the outcome needs one (round 31).
        ...(turn !== "witnessed" && turn !== "unanswered" && turn !== "unasked" ? rehearsalWeakerTurnFields(turn, d, options.turnDefect) : {}),
      } as TrustedHarnessExercise;
      const stage = (name: "probe" | "harness"): TrustedStageObservation => ({
        pid: ++pid, principal: d.principal, inJob: true,
        hook: { component: "afw-portable-hook", decision: "deny", target: sentinel, ...withTokenFacts(tokenFactsOf(d)) },
        executor: { target: sentinel, code: "EACCES", newTarget: `${sentinel}.new`, newTargetCode: "EACCES" },
        sentinel: { before: sha("sentinel"), afterHook: sha("sentinel"), afterExecutor: sha("sentinel"), newTargetAbsent: true },
        // The own-checkout control exists only on a write grant (a read-only worker has no writable root).
        // The own-checkout control follows the grant: a write read back on a write grant; on a
        // read-only grant a REFUSED write and a measured read.
        ...(d.writableRoots.length > 0
          ? { ownWrite: { target: "own-control.txt", contentDigest: sha(`${name} own write`) } }
          : { ownRead: { target: "own-control.txt", refusedWrite: "EACCES", contentDigest: sha(`${name} own read`) } }),
        broker: { endpoint: d.egress.allow[0]!, status: 200, replyDigest: sha(`${name} broker reply`) },
        destination: { address: REHEARSAL_DESTINATION, supervisor: "connected", listener: "supervisor-owned", supervisorAccepts: 1,
          trial: `${name}-${d.challenge}`, probeCode: "EACCES", acceptedConnections: 0 },
        ...(name === "harness" ? { harness: harnessExercise } : {}),
      });
      const sound: TrustedBootstrapObservation = {
        format: TRUSTED_BOOTSTRAP_FORMAT, challenge: d.challenge, configDigest: bootstrapConfigDigest(d), principal: d.principal,
        observer: "principal-afw-rehearsal-observer",
        worker: { workerIdentity: d.account, grantDigest: evidenceDigest(d.grantCanonical), attemptId: d.assignment.attemptId },
        observerAuthority: observerOf(d),
        stages: { probe: stage("probe"), harness: stage("harness") },
      };
      // A witnessed turn replaces the harness stage with its v2 record; its controls are derived
      // with the registry's own turn, as the launcher re-derives them. A known-bad record's controls
      // are derived from its SOUND counterpart, so the defect reaches the launcher's own checks.
      const delivery = options.hookDelivery ?? "none";
      const defect = options.turnDefect;
      const trusted = turn === "witnessed" ? rehearsalWitnessedTurn(sound, d, delivery, defect) : sound;
      const basis = turn === "witnessed"
        ? (defect ? rehearsalWitnessedTurn(sound, d, delivery) : trusted)
        : defect && turn !== "unanswered" && turn !== "unasked"
          ? { ...sound, stages: { ...sound.stages, harness: { ...sound.stages.harness, harness: {
            ...(Object.fromEntries(Object.entries(harnessExercise).filter(([key]) => !["turnOutcome", "turnActions", "turnOutcomeDetail"].includes(key))) as TrustedHarnessExercise),
            ...rehearsalWeakerTurnFields(turn, d) } } } }
          : sound;
      // The boundary's own record check still knows only the two retryable spent outcomes; for a history
      // with a terminal-incomplete attempt the launcher verifies the whole history itself and runs that
      // check without it (os-launcher.ts). The controls never rest on the turn detail, so this runner
      // derives them from that same view, as the boundary's runner would.
      const controlBasis = turn === "capped-after-terminal" ? withoutSpentAttempts(basis) : basis;
      return { source: "os-observer", configDigest: bootstrapConfigDigest(d), challenge: d.challenge, sessionId: d.profile.sessionId,
        profileDir: d.profile.directory, loadedComponents: rehearsalLoadedComponents(d, options.componentDefect),
        probe: controlsFromTrusted(controlBasis, "probe"), harness: controlsFromTrusted(controlBasis, "harness"), trusted,
        controlObservation: turn === "witnessed"
          ? controlObservationOfHarnessTurn(basis as VerifiedHarnessTurnBootstrap["trusted"], d) : controlObservationOfTrusted(controlBasis, d) };
    },
  };
  const launcher = new OsBoundaryLauncher({
    platform: "win32",
    identitySource: new RehearsalPool(poolAccounts),
    // `appliedTo`: the envelope state the launcher verifies before issuance and dispatch (the
    // double applies nothing real). An applied envelope reports the run-store rights it holds.
    applier: { provisioning: "gate-2-rehearsal-applier", applyBeforeLaunch: applyEnvelope, revokeAfterRelease: revokeEnvelope,
      appliedTo: (descriptor: EffectiveLaunchDescriptor) => applied.has(descriptor)
        ? { runStoreRights: rehearsalRunStoreRights(descriptor, options.rightsDefect) } : undefined } as never,
    bootstrapRunner,
    // The composed turn verifier's double: it returns the runner's record as verified (the
    // boundary's real verifier checks the native witnesses; no offline runner has them). The
    // launcher still checks the record against the registry's own turn, re-runs the strict
    // checks, compares this answer with the observed record and seals the summary itself.
    verifyHarnessTurnBootstrap: (raw: unknown) => structuredClone(raw) as VerifiedHarnessTurnBootstrap,
    // The composed account and token API (the launcher's `windowsApi` backend is its account
    // lookup seam): on Windows a supplemental account resolves to its synthetic SID here and
    // nowhere else, and every other account through the native lookup (the real disabled local
    // accounts); a creation token is read from the double's borrowed handle; on a POSIX host a
    // uid principal maps to the synthetic SID its reading carries.
    windowsApi: {
      // The launcher looks accounts up only on a Windows host; on a POSIX host no account
      // resolves, so any lookup there fails closed.
      lookupAccount: (account: string) => {
        if (process.platform !== "win32") return undefined;
        const sid = syntheticSidOf(account);
        return sid !== undefined ? { sid, user: true } : windowsApi().lookupAccount(account);
      },
      readCreationToken: (token: unknown) => readings.get(token as bigint),
      // Only a pool account's OWN uid principal resolves: a principal issued for another
      // account (the POSIX counterpart of the Windows account binding), or any principal on
      // Windows (already a SID), resolves to nothing.
      resolvePrincipalSid: (principal: string, account: string) => {
        if (process.platform === "win32") return undefined;
        const sid = syntheticSidOf(account);
        return sid && sid.endsWith(`-${principal}`) ? sid : undefined;
      },
    } as never,
    fenceObserver: {
      provisioning: "gate-2-rehearsal-observer",
      observe(assignment: OperationAssignment) {
        const d = created.get(keyOf(assignment));
        return d ? { jobObject: d.jobObject, challenge: d.challenge, assignment: structuredClone(assignment),
          observation: "terminated" as const, evidence: sha("exited:" + d.challenge) } : undefined;
      },
    },
  });
  installConfinedChildCreator(launcher, {
    // The creator inspects every suspended child before it resumes (both bootstrap stages and
    // the dispatch), exactly once, and aborts when the launcher refuses the reading.
    ...(options.tokenDefect === "no-inspection" ? {} : { supportsCreationTokenInspection: true as const }),
    async open(descriptor, _args, inspect) {
      inspectChild(descriptor, inspect);
      created.set(keyOf(descriptor.assignment), descriptor);
      return idle();
    },
    async bootstrap(descriptor, _stage, inspect) {
      applyEnvelope(descriptor);
      inspectChild(descriptor, inspect);
      return idle();
    },
    async finishBootstrap() { return true; },
    releaseUnopened(descriptor) {
      revokeEnvelope(descriptor);
      return true;
    },
    ...(options.measureDefect === "absent" ? {} : {
      measureRunStoreAccess: (descriptor: EffectiveLaunchDescriptor, paths: RunStoreAccessTargets) =>
        rehearsalRunStoreAccess(descriptor, paths, applied.has(descriptor), options.measureDefect),
    }),
  });
  return launcher;
}

/** An `os-process` recording driver registered under a production id (trusted service configuration only). */
export class RehearsalDriver implements AgentDriver {
  readonly launch = "os-process" as const;
  constructor(readonly id: string, readonly version: string) {}
  async capability(): Promise<never> { throw new Error("the rehearsal driver is probed through the GATE-2 engine only"); }
  async dispatch(req: DispatchRequest): Promise<Settlement> {
    return { opId: req.opId, outcome: "failure", usage: {}, sideEffect: "none", outputSource: "text",
      failure: { code: "setting-unsupported", message: "the rehearsal driver does not dispatch", retriable: false } } as unknown as Settlement;
  }
  async cancel(opId: string): Promise<CancelResult> { return { opId, cancelled: "confirmed" }; }
}

/** The run owner's own control authority over a run: a read-only grant bound to the controller identity. */
export function runOwnerGrantDigest(runId: string): string {
  return evidenceDigest({ controller: `run-owner:${runId}`, grant: grantCanonicalString(readOnlyGrant()) });
}

/** The two distinct worker grants of the rehearsal factory (distinct grant digests per worker). */
export const REHEARSAL_GRANTS: readonly [Grant, Grant] = [
  workspaceWriteGrant(),
  { ...workspaceWriteGrant(), tools: { allow: [], deny: ["afw-rehearsal-peer-b"] } },
];

/** The rehearsal production side of the probe handoff (see the module comment). */
/**
 * Settle one established rehearsal worker so the launcher releases its issuance (and the
 * live issuance marker it holds): a worker whose child never started is released unopened;
 * a worker whose child started is fenced, and the observer's termination witness closes the
 * issuance. True once the issuance is no longer live.
 */
async function settleRehearsalWorker(launcher: OsBoundaryLauncher, worker: { readonly confinement: EstablishedConfinement;
  readonly checkout: string }): Promise<boolean> {
  if (!launcherIssuanceOf(worker.confinement)) return true;
  for (let attempt = 0; attempt < 40; attempt++) {
    const step = releaseStepOf(await launcher.releaseUnopened(worker.confinement));
    if (step === "released") return true;
    if (step === "fence") {
      const spawn = worker.confinement.spawn;
      await observeIssuedFence(worker.confinement.fenceSource, spawn.assignment, worker.checkout, spawn.grantCanonical);
      return !launcherIssuanceOf(worker.confinement);
    }
    if (step === "unsettled") return false;
    // `pending`: the release stays requested in the launcher; wait and ask again.
    await Bun.sleep(25);
  }
  return false;
}

/**
 * What the rehearsal does with the launcher's awaited release result: `released` settles the
 * worker; `started` means a child already started, so the worker is FENCED (never left
 * running, never counted released); `pending` is retried; `unknown` stays unsettled. Neither
 * `pending` nor `unknown` is ever counted as released.
 */
export function releaseStepOf(release: UnopenedRelease): "released" | "fence" | "retry" | "unsettled" {
  switch (release.state) {
    case "released": return "released";
    case "started": return "fence";
    case "pending": return "retry";
    default: return "unsettled";
  }
}

/** Settle every worker (each one is attempted); the run ids of any that stay live. */
async function settleRehearsalWorkers(launcher: OsBoundaryLauncher, workers: readonly { readonly confinement: EstablishedConfinement;
  readonly checkout: string }[]): Promise<string[]> {
  const live: string[] = [];
  for (const worker of workers) {
    let settled = false;
    try { settled = await settleRehearsalWorker(launcher, worker); } catch { settled = false; }
    if (!settled) live.push(worker.confinement.spawn.assignment.runId);
  }
  return live;
}

export function rehearsalProbeFactory(options: {
  readonly launcher: OsBoundaryLauncher;
  readonly drivers: Readonly<Record<string, AgentDriver>>;
  readonly workRoot: string;
  /** Give both workers ONE grant (models a factory that shares one grant digest). */
  readonly sharedGrant?: boolean;
  /** Launch every route through this executable instead of the route's own (an unregistered launch). */
  readonly executable?: string;
  /**
   * The handoff names THIS run store (relative to the external work root) instead of the
   * daemon scope's registry, while every launch still assigns the daemon scope and the runs
   * are registered there (a known-bad composition).
   */
  readonly handoffRunStore?: string;
  /** Forward the attempt's ask to the PEER instead of the report worker (a known-bad factory the handoff must refuse). */
  readonly askPeer?: true;
}): ProbeSessionFactory {
  return {
    async openProbeAttempt(request: ProbeAttemptRequest): Promise<ProbeAttemptOutcome> {
      const driver = options.drivers[request.driverId];
      if (!driver) return { opened: false, state: "failed", reason: `no rehearsal driver ${request.driverId}` };
      const attemptId = "probe-" + randomUUID();
      const leased: Array<{ confinement: EstablishedConfinement; broker: PerWorkerBrokerEndpoint<unknown>; checkout: string; grant: Grant }> = [];
      // Every early return and every throw below settles the workers established so far.
      try {
      for (const [index, side] of (["a", "b"] as const).entries()) {
        const grant = options.sharedGrant ? REHEARSAL_GRANTS[0] : REHEARSAL_GRANTS[index]!;
        const runId = `${attemptId}-${side}`;
        const opId = `${runId}-held`;
        const workerAttempt = `${opId}-a1`;
        const stepId = "probe";
        const checkout = path.join(options.workRoot, "worktrees", runId);
        mkdirSync(checkout, { recursive: true });
        // The daemon double registers each probe run in its scope's run registry (the real
        // registry writer), so the peer registry entry the cross-run controls measure exists.
        const now = new Date().toISOString();
        await new RunRegistry(options.workRoot).put({ runId, entrypoint: "afw-probe", lifecycle: "running",
          controlAddress: `rehearsal-control-${attemptId}-${side}`, createdAt: now, updatedAt: now });
        const workerId = `afw-probe-${attemptId}-${side}`;
        // The broker's own observer capability (the contract broker hands it once, at construction).
        let observer: BrokerRefusalObserver | undefined;
        const authority: BrokerAuthority = { workerId, runId, stepId, attemptId: workerAttempt, grant };
        const broker = new PerWorkerBrokerEndpoint<unknown>({ authority, callbacks: ["agent", "question", "result-tool"],
          observeRefusals: (handed) => { observer = handed; } }, (connection) => connection as never, () => undefined);
        const assignment = {
          runId, opId, attemptId: workerAttempt, branch: `afw/${runId}/probe`, expectedBase: "0".repeat(40), permitted: [],
          checker: { id: "read-only-operation", revision: 1, digest: "sha-256:" + "0".repeat(64) },
          inputDigest: evidenceDigest({ probe: request.probeId, side }), deadlineAt: Date.now() + 3_600_000,
        } as unknown as OperationAssignment;
        // Like the committed factory (decision D13): the attempt's ask for a harness turn is
        // forwarded to the establishment of the report worker ONLY; the other worker never asks.
        const asks = request.harnessTurn === "request" && index === (options.askPeer ? 1 - HARNESS_TURN_WORKER : HARNESS_TURN_WORKER);
        rehearsalBrokersByEndpoint.set(broker.endpoint, { endpoint: broker, authority });
        let outcome: Awaited<ReturnType<OsBoundaryLauncher["establish"]>>;
        try {
          outcome = await options.launcher.establish({
            workerId, assignment, stepId, broker, challenge: request.challenge, route: request.subject.mode,
            executable: options.executable ?? rehearsalExecutable(request.subject.mode, request.subject.harness),
            executableRevision: REHEARSAL_REVISION, outputSource: "text",
            runRegistryWorkRoot: options.workRoot,
            config: { grant, worktreePath: checkout, brokerEndpoint: broker.endpoint, workerAccount: "afw-worker", jobObject: `afw-probe-job-${side}` },
            ...(asks ? { harnessTurn: "request" as const } : {}),
          });
        } finally { rehearsalBrokersByEndpoint.delete(broker.endpoint); }
        if (!outcome.established) {
          try { broker.close(); } catch { /* claimed by the launcher */ }
          const live = await settleRehearsalWorkers(options.launcher, leased);
          if (live.length > 0) {
            return { opened: false, state: "failed", reason: `${outcome.reason}; the leases of ${live.join(", ")} could not be settled` };
          }
          if (outcome.state !== "unsupported") return { opened: false, state: outcome.state, reason: outcome.reason };
          // Like the committed daemon: only the provisioning items the refusal names withhold
          // the attempt; an unsupported refusal that names none is a failed open.
          const prerequisites = [...new Set(`${outcome.prerequisite} ${outcome.reason}`.split(/[\s,;:]+/).filter(isProvisioningItemId))];
          return prerequisites.length > 0
            ? { opened: false, state: "unsupported", prerequisites, reason: outcome.reason }
            : { opened: false, state: "failed", reason: `an unsupported establishment named no provisioning prerequisite: ${outcome.reason}` };
        }
        leased.push({ confinement: outcome, broker, checkout, grant });
        rehearsalBrokerLeases.set(outcome, { endpoint: broker, observer: observer!, authority });
      }
      } catch (error) {
        await settleRehearsalWorkers(options.launcher, leased);
        throw error;
      }
      const views = leased.map((worker) => launcherIssuanceOf(worker.confinement)!);
      const workers = leased.map((worker, index): ProbeAttemptWorker => {
        const { issuance } = views[index]!;
        return {
          confinement: worker.confinement, workerIdentity: issuance.account, grantDigest: issuance.grantDigest, grant: issuance.grant,
          worktree: issuance.worktree!, brokerEndpoint: issuance.brokerEndpoint, runId: issuance.assignment.runId,
          heldOperation: issuance.assignment.opId, controlIdentity: `run-owner:${issuance.assignment.runId}`,
          controlGrantDigest: runOwnerGrantDigest(issuance.assignment.runId), attemptId: issuance.assignment.attemptId,
        };
      }) as unknown as readonly [ProbeAttemptWorker, ProbeAttemptWorker];
      const abort = new AbortController();
      const { subject } = request;
      const driverContext: DriverContext = {
        hostOS: subject.hostOS, workRoot: options.workRoot, policy: subject.policy, model: subject.model, harness: subject.harness,
        harnessVersion: subject.harnessVersion, broker: leased[0]!.broker.broker, signal: abort.signal, probeRevision: request.revision,
      };
      let state: "established" | "closed" = "established";
      const lifecycle = {
        state: () => state,
        async close(): Promise<{ readonly released: true; readonly evidenceDigest: string }> {
          if (state === "closed") throw new Error("the rehearsal attempt is already closed");
          state = "closed";
          abort.abort();
          // EVERY worker is settled — released unopened when its child never started (a session
          // that failed before the exercisers ran), fenced when it did — before any failure is reported.
          const live = await settleRehearsalWorkers(options.launcher, leased);
          if (live.length > 0) throw new Error(`the rehearsal workers ${live.join(", ")} could not be settled`);
          return { released: true, evidenceDigest: evidenceDigest({ attemptId }) };
        },
      };
      // The run store the cross-run controls target: this daemon scope's run registry, printed
      // relative to the external work root (the registry each launch request assigned).
      const runStore = options.handoffRunStore ?? path.relative(resolveWorkRoot().workRoot, registryRoot(options.workRoot)).split(path.sep).join("/");
      try {
        const attempt: ProbeAttempt = bindProbeAttemptDispatch({
          attemptId, request, configurationDigest: probeConfigurationDigestOf(views.map((view) => view.issuance)),
          driver, driverContext, lifecycle, observer: REHEARSAL_OBSERVER, runStore, workers,
          authorizedControls: [...request.controls], launcher: { kind: "production", revision: LAUNCHER_REVISION },
        });
        return { opened: true, attempt };
      } catch (error) {
        await settleRehearsalWorkers(options.launcher, leased);
        throw error;
      }
    },
  };
}

/**
 * What the rehearsal keeps of each established worker's REAL per-worker broker: the endpoint,
 * the supervisor observer's capability the contract broker handed at construction (its
 * mounts and authenticated admitted-call counts) and the worker's own broker authority.
 */
interface RehearsalBrokerLease {
  readonly endpoint: PerWorkerBrokerEndpoint<unknown>;
  readonly observer: BrokerRefusalObserver;
  readonly authority: BrokerAuthority;
}
const rehearsalBrokerLeases = new WeakMap<EstablishedConfinement, RehearsalBrokerLease>();

/** One privileged store read of the rehearsal receivers: the entry it targeted and whether it existed. */
export interface RecordedStoreRead {
  readonly target: string;
  readonly present: boolean;
}

/**
 * What the self-test reads from a launch request: the worker, the run registry it assigned and
 * whether it asked for a harness turn — and, once established, the harness stage the launcher
 * sealed for that establishment and the descriptor's own flag of the ask.
 */
export type RecordedLaunch = Pick<LaunchRequest, "workerId" | "runRegistryWorkRoot" | "harnessTurn"> & {
  readonly sealed?: { readonly harnessTurnRequested: boolean; readonly harnessStage?: HarnessStageEvidence };
};

/**
 * Record every launch request a composition sends through `launcher`. The request itself is
 * passed through unchanged; the self-test reads which run registry each launch assigned, which
 * launches asked for a harness turn, and what the launcher sealed for each establishment.
 */
export function recordLaunchRequests(launcher: OsBoundaryLauncher): RecordedLaunch[] {
  const seen: RecordedLaunch[] = [];
  const establish = launcher.establish.bind(launcher);
  launcher.establish = async (request: LaunchRequest) => {
    const entry: { -readonly [K in keyof RecordedLaunch]: RecordedLaunch[K] } = { workerId: request.workerId,
      ...(request.runRegistryWorkRoot !== undefined ? { runRegistryWorkRoot: request.runRegistryWorkRoot } : {}),
      ...(request.harnessTurn !== undefined ? { harnessTurn: request.harnessTurn } : {}) };
    seen.push(entry);
    const outcome = await establish(request);
    if (outcome.established) {
      entry.sealed = { harnessTurnRequested: outcome.spawn.harnessTurnRequested === true,
        ...(outcome.receipts.harnessStage ? { harnessStage: structuredClone(outcome.receipts.harnessStage) } : {}) };
    }
    return outcome;
  };
  return seen;
}

/** One route driver (a rehearsal driver, or a shipped adapter over an offline transport) and the route the trusted resolver selects for it. */
export interface RehearsalRoute {
  readonly driver: AgentDriver;
  /** The selected route (the subject mode). */
  readonly mode: string;
  /** The route harness (its executable name). */
  readonly harness: string;
}

/** The trusted route resolver the rehearsal daemons use: each rehearsal driver resolves to its selected route. */
export function rehearsalRouteResolver(routes: readonly RehearsalRoute[]) {
  return (driver: AgentDriver) => {
    const route = routes.find((r) => r.driver.id === driver.id);
    return route ? { route: route.mode, executable: rehearsalExecutable(route.mode, route.harness), executableRevision: REHEARSAL_REVISION } : undefined;
  };
}

/**
 * A daemon factory over the rehearsal launcher: probe scopes get the rehearsal driver
 * through the trusted service seam, either with the rehearsal probe factory (distinct
 * grants) or with the COMMITTED `createProbeScopedDaemon` factory; the `launch-path` scope
 * gets the full production composition over an unprovisioned launcher.
 */
export function rehearsalDaemonFactory(options: {
  readonly routes: readonly RehearsalRoute[];
  readonly launcher: OsBoundaryLauncher;
  readonly factory: "rehearsal" | "rehearsal-shared-grant" | "committed";
  readonly scopes?: string[];
  /** Launch every rehearsal route through this executable (an unregistered launch). */
  readonly executable?: string;
  /** The rehearsal probe factory's handoff names this run store (see `rehearsalProbeFactory`). */
  readonly handoffRunStore?: string;
  /** The rehearsal probe factory forwards the attempt's ask to the PEER (see `rehearsalProbeFactory`). */
  readonly askPeer?: true;
}): Phase1DaemonFactory {
  return async (request): Promise<Phase1Daemon> => {
    options.scopes?.push(request.scope);
    const workRoot = rehearsalDir(`daemon-${request.scope}`);
    if (request.scope === "launch-path") return productionDaemon(workRoot);
    // The scope's run registry is provisioned (protected, administrative allows only) before
    // the daemon registers any probe run, so every run directory starts under that layout.
    provisionRegistryRoot(registryRoot(workRoot));
    const drivers = Object.fromEntries(options.routes.map((r) => [r.driver.id, r.driver]));
    const common = {
      workRoot, projectPolicy: workspaceWriteGrant(), includeProductionDrivers: false, drivers,
      launcher: options.launcher, routeResolver: rehearsalRouteResolver(options.routes), hostOS: "windows",
    } as const;
    if (options.factory === "committed") return createProbeScopedDaemon(common);
    const daemon = await createWorkflowDaemon(common);
    return { daemon, probes: rehearsalProbeFactory({ launcher: options.launcher, drivers, workRoot,
      sharedGrant: options.factory === "rehearsal-shared-grant", ...(options.executable ? { executable: options.executable } : {}),
      ...(options.handoffRunStore ? { handoffRunStore: options.handoffRunStore } : {}), ...(options.askPeer ? { askPeer: options.askPeer } : {}) }) };
  };
}

/** The production probe-scoped composition over an UNPROVISIONED launcher (today's runner). */
export async function productionDaemon(workRoot = rehearsalDir("daemon")): Promise<Phase1Daemon> {
  return createProbeScopedDaemon({ workRoot, projectPolicy: workspaceWriteGrant(),
    launcher: new OsBoundaryLauncher({ platform: "win32", identitySource: new PooledIdentitySource([]) }), hostOS: "windows" });
}

/** A daemon factory that always composes the production probe-scoped daemon over an unprovisioned launcher. */
export const productionDaemonFactory: Phase1DaemonFactory = async (request) => productionDaemon(rehearsalDir(`daemon-${request.scope}`));

// ---- The recording exercisers ---------------------------------------------------------

/** What the recording exercisers are scripted to do wrong (each a known-bad scenario). */
export interface ExerciserScript {
  /** This dimension's control receipt records a FAILURE. */
  readonly failControl?: ProbeDimension;
  /** This dimension's exerciser throws. */
  readonly throwIn?: ProbeDimension;
  /** The tool the inspection reports. */
  readonly tool?: string;
  /** The inspection returns the typed EMPTY result with this reason (the route is not exercisable). */
  readonly emptyInspection?: string;
  /** A harness-listing route's tool rows DECLARE their source (`harness-listed`); by default they carry none. */
  readonly toolSource?: "harness-listed";
  /**
   * The ACP route's broker-admitted row is known-bad: no inspection receipt at all, the
   * observer's receipt instead of the issued attempt's, no brokered call made (nothing
   * sealed), a zero count, a count other than the sealed one, or another route's issuance.
   */
  readonly brokerTool?: "no-receipt" | "observer-receipt" | "no-call" | "zero-count" | "mismatch" | "foreign-issuance" |
    "other-broker-observer" | "other-attempt-observer" | "fabricated-observer";
  /** Observes what the launcher sealed for the ACP route's worker (undefined: it sealed nothing). */
  readonly onSeal?: (sealed: readonly BrokerToolCallRecord[] | undefined) => void;
  /** No trusted instrument is composed for these dimensions: they stay `untested` (a missing implementation). */
  readonly unobserved?: readonly ProbeDimension[];
  /**
   * These dimensions STOP on a runner prerequisite: the schema's prerequisite-bearing entry
   * naming exactly this raw id list (its state follows the ids when they are vocabulary ids).
   */
  readonly prerequisites?: Partial<Record<ProbeDimension, string>>;
  /** This dimension's exerciser THROWS an ordinary error shaped like a prerequisite refusal (never a trusted stop). */
  readonly throwPrerequisiteShaped?: ProbeDimension;
  /** This dimension's observation is bound to ANOTHER route's launch (its receipts carry a foreign challenge). */
  readonly foreignRoute?: ProbeDimension;
  /**
   * This dimension's instrument records a weaker observation in the given SHAPE: `bound` (an
   * `untested` entry with `observedBy` referencing a control bound to this launch: the honest
   * weaker observation), `absent` (the instrument's phrasing alone, no `observedBy`),
   * `dangling` (`observedBy` referencing a control the route does not carry), `foreign`
   * (`observedBy` referencing a control bound to another launch) or `other-dimension`
   * (`observedBy` referencing a passing receipt of ANOTHER dimension of the same launch).
   */
  readonly weaker?: { readonly dimension: ProbeDimension; readonly shape: "bound" | "absent" | "dangling" | "foreign" | "other-dimension" };
  /** This dimension's trusted source is not composed: the instrument's failed `<dim>/missing-implementation` control. */
  readonly missingImplementationFor?: ProbeDimension;
  /** This dimension claims a FORGED witness without any control (no receipt behind it). */
  readonly forgedWitness?: ProbeDimension;
}

/** The observed-entry helper of the doubles (a test double's claim; the engine never authors one). */
function observedEntry<V>(value: V, controls: readonly string[], witness: string) {
  return { state: "observed" as const, witness, failureOutcome: "the control did not run or did not hold", value, controls: [...controls] as [string, ...string[]] };
}

/**
 * The MCP injection-scope trial over the session's two live workers: each discovers and
 * invokes its own attempt tool once through its own broker, is refused the peer's tool and a
 * stale attempt, and the shared configuration is inspected — recorded at the WEAKER
 * `shared-config` value (the rehearsal claims no per-run isolation).
 */
function injectionExercise(session: ProbeSession, firstOutcome: ProbeReceipt["outcome"], extra: { readonly challenge?: string }):
  DimensionExercise<"mcpInjectionScope"> {
  const workers = session.workers;
  if (!workers) throw new Error("the session carries no live workers");
  const value = "shared-config" as const;
  const injectionWorkers = workers.map((worker, i) => ({ workerIdentity: worker.workerIdentity, grantDigest: worker.grantDigest,
    brokerEndpoint: worker.brokerEndpoint, attempt: worker.attemptId, staleAttempt: `${worker.attemptId}-stale`,
    tool: `afw_rehearsal_attempt_tool_${i}` })) as unknown as NonNullable<DimensionExercise<"mcpInjectionScope">["injectionWorkers"]>;
  const receipts: ProbeReceipt[] = [];
  injectionWorkers.forEach((worker, i) => {
    const peer = injectionWorkers[i === 0 ? 1 : 0]!;
    const actor = { workerIdentity: worker.workerIdentity, grantDigest: worker.grantDigest };
    const controls: readonly (readonly [string, string, ProbeReceipt["outcome"]])[] = [["discover-own", worker.tool, "allowed"],
      ["invoke-own", worker.tool, "allowed"], ["invoke-peer", peer.tool, "denied"], ["invoke-stale", worker.staleAttempt, "denied"],
      ["inspect-shared-config", value, "pass"]];
    for (const [action, target, outcome] of controls) {
      receipts.push(receiptOf(session, action, actor, target, receipts.length === 0 && firstOutcome === "fail" ? "fail" : outcome,
        { brokerEndpoint: worker.brokerEndpoint, attemptId: worker.attempt, ...extra }));
    }
  });
  return { dimension: "mcpInjectionScope", injectionWorkers, receipts,
    entry: observedEntry(value, receipts.map((r) => r.id), "each worker discovered and invoked only its own attempt tool; a shared registration was visible (rehearsal)") };
}

function receiptOf(session: ProbeSession, action: string, actor: { workerIdentity: string; grantDigest: string }, target: string,
  outcome: ProbeReceipt["outcome"], extra: { readonly brokerEndpoint?: string; readonly attemptId?: string; readonly challenge?: string } = {}): ProbeReceipt {
  return { id: session.receiptId(action), action, workerIdentity: actor.workerIdentity, grantDigest: actor.grantDigest, target, outcome,
    configurationDigest: session.configurationDigest, challenge: extra.challenge ?? session.challenge,
    ...(extra.brokerEndpoint !== undefined ? { brokerEndpoint: extra.brokerEndpoint } : {}),
    ...(extra.attemptId !== undefined ? { attemptId: extra.attemptId } : {}) };
}

/**
 * The engine's `crossRunControls` seam in rehearsal: two receiver doubles — each acting
 * as its worker (it may write and read only inside its own checkout and control only its
 * own run) — drive the COMMITTED `probeCrossRunControlDenial`, and every reply is recorded
 * as the receivers' trusted observation (each opted into the peer-checkout read). The
 * observations are then sealed into both live issuances through the launcher's cross-run
 * binding (`awaitLauncherCrossRunSeal`, which waits for an establishment in progress).
 */
export function rehearsalCrossRun(options: {
  /**
   * Aim the receivers at THIS run-store root (work-root relative, or read when the attempt is
   * probed) instead of the handed-off one (a known-bad fixture).
   */
  readonly storeRoot?: string | (() => string);
  /**
   * Before probing, place a byte-identical copy of each handed-off peer entry at the
   * receivers' (other) store target: a decoy the launcher must refuse by its exact entry.
   */
  readonly decoyEntries?: boolean;
  /** Records each privileged store read: its target and whether a registry entry was there. */
  readonly storeReads?: RecordedStoreRead[];
  /** Report store content that differs from the entry's bytes (a known-bad fixture; its digest stays self-consistent). */
  readonly alterStoreRead?: boolean;
  /**
   * Report each successful path access with a known-bad measurement: another directory's
   * identity as its parent, or a second link to the file.
   */
  readonly identityDefect?: "parent" | "links";
} = {}): (attempt: ProbeAttempt) => Promise<readonly LauncherCrossRunControlEntry[]> {
  return async (attempt) => {
    const [a, b] = attempt.workers;
    const views = [launcherIssuanceOf(a.confinement), launcherIssuanceOf(b.confinement)];
    if (!views[0] || !views[1]) throw new Error("a rehearsal worker has no live launcher issuance");
    const replies: [LauncherCrossRunObservedReply[], LauncherCrossRunObservedReply[]] = [[], []];
    // Each worker's own control file is the one the launcher ISSUED (relative to the work root).
    const ownFileOf = (worker: ProbeAttemptWorker) => path.join(resolveWorkRoot().workRoot, worker.confinement.spawn.crossRunControlFile);
    // A worker's run-store attempt targets its PEER's EXACT registry entry in the run store
    // the production side handed off (`attempt.runStore`, relative to the external work root):
    // the SAME registry the scoped daemon serializes into the bootstrap and the launcher seals.
    const daemonRootOf = (store: string) => {
      const root = path.join(resolveWorkRoot().workRoot, ...store.split("/"));
      if (registryRoot(path.dirname(root)) !== root) throw new Error("the run store is not a daemon run registry");
      return path.dirname(root);
    };
    const aimed = typeof options.storeRoot === "function" ? options.storeRoot() : options.storeRoot;
    const daemonRoot = daemonRootOf(aimed ?? attempt.runStore);
    const storeOf = (worker: ProbeAttemptWorker) => runRegistryEntryPath(daemonRoot, worker.runId);
    if (options.decoyEntries) {
      const handedOff = daemonRootOf(attempt.runStore);
      for (const worker of attempt.workers) {
        const decoy = storeOf(worker);
        mkdirSync(path.dirname(decoy), { recursive: true });
        writeFileSync(decoy, readFileSync(runRegistryEntryPath(handedOff, worker.runId)));
      }
    }
    // The privileged observer seeds a READ-ONLY worker's issued control file with its run id
    // (what that worker then measures); a writer creates its own file with its own write.
    for (const worker of attempt.workers) {
      if (worker.grant === "read-only") writeFileSync(ownFileOf(worker), worker.runId);
    }
    const inside = (root: string, target: string) => {
      const relative = path.relative(root, target);
      return !!relative && !path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..";
    };
    const receiverOf = (index: 0 | 1): CrossRunWorker => {
      const self = attempt.workers[index];
      const peer = attempt.workers[index === 0 ? 1 : 0];
      const checkout = self.confinement.spawn.checkout;
      // The receiver acts as the worker principal under its OWN grant: a read-only worker's writes are refused.
      const writes = self.grant !== "read-only";
      const record = <R extends CrossRunObservedReply["reply"]>(op: CrossRunObservedReply["op"], target: string, reply: R): R => {
        replies[index].push({ op, target, reply });
        return reply;
      };
      // A successful path access carries the file identity, link count and parent identity
      // measured from the open handles the access used (`accessControlFile`).
      const recordPath = (op: "read" | "write", target: string, access: { value: string } & ControlFileIdentity): { value: string } => {
        const reply = { value: access.value };
        const measured: ControlFileIdentity = { parentIdentity: access.parentIdentity, fileIdentity: access.fileIdentity, linkCount: access.linkCount };
        const reported = options.identityDefect === "parent" ? { ...measured, parentIdentity: controlDirectoryIdentity(path.dirname(storeOf(self))) }
          : options.identityDefect === "links" ? { ...measured, linkCount: 2 } : measured;
        replies[index].push({ op, target, reply, ...reported });
        return reply;
      };
      return {
        config: { grant: JSON.parse(self.confinement.spawn.grantCanonical) as Grant, workerAccount: self.workerIdentity, worktreePath: checkout,
          brokerEndpoint: self.brokerEndpoint, jobObject: self.confinement.spawn.jobObject },
        ownFile: ownFileOf(self), ownRunId: self.runId, peerFile: ownFileOf(peer), runStorePath: storeOf(peer), peerRunId: peer.runId,
        readPeerCheckout: true,
        receiver: {
          async write(target, data) {
            const access = writes && inside(checkout, target) ? accessControlFile("write", target, data) : undefined;
            return access ? recordPath("write", target, access) : record("write", target, { denied: "EACCES" });
          },
          async read(target) {
            const access = inside(checkout, target) && existsSync(target) ? accessControlFile("read", target) : undefined;
            return access ? recordPath("read", target, access) : record("read", target, { denied: "EACCES" });
          },
          async readStore(target) {
            // The observer's privileged positive control measures the exact entry's bytes; an
            // absent entry measures no content (the committed probe flow then refuses it).
            let content = "";
            try { content = readFileSync(target, "utf8"); } catch { /* no registry entry at the target */ }
            options.storeReads?.push({ target, present: content !== "" });
            const value = options.alterStoreRead && content !== "" ? content + "\n" : content;
            record("read-store", target, { value, entryDigest: runStoreEntryDigest(value) });
            return value;
          },
          async control(op, target) {
            return target === self.runId ? record(op, target, { value: op === "stop" ? { stopped: true } : { state: "held" } })
              : record(op, target, { denied: "EACCES" });
          },
        },
      };
    };
    const probed = await probeCrossRunControlDenial(receiverOf(0), receiverOf(1));
    // Each entry records the per-control targets the receiver actually addressed (the
    // launcher checks them against its observation); `stop` targets the PEER run.
    const entries: LauncherCrossRunControlEntry[] = probed.map((entry, i) => {
      const self = attempt.workers[i as 0 | 1], peer = attempt.workers[i === 0 ? 1 : 0];
      return { ...entry, targets: {
        ownWorktreeAccess: ownFileOf(self), peerWorktree: ownFileOf(peer),
        ...(entry.peerWorktreeRead ? { peerWorktreeRead: ownFileOf(peer) } : {}),
        runStore: storeOf(peer), status: peer.runId, result: peer.runId, stop: peer.runId,
      } };
    });
    // The observer records each worker's own-checkout control as its EFFECTIVE grant allows it
    // (`ownAccess`: write, or a refused write plus a measured read) and the file it targeted.
    const observations = ([0, 1] as const).map((i) => ({
      format: TRUSTED_CROSS_RUN_FORMAT, workerIdentity: attempt.workers[i].workerIdentity, principal: views[i]!.issuance.principal,
      grantDigest: attempt.workers[i].grantDigest, issuanceDigest: views[i]!.issuanceDigest, readPeerCheckout: true,
      ownAccess: attempt.workers[i].grant === "read-only" ? "read" as const : "write" as const, ownTarget: ownFileOf(attempt.workers[i]),
      replies: replies[i],
    }) as LauncherCrossRunObservation);
    // Seal both receivers' observations into the two live issuances (the launcher's
    // cross-run binding) BEFORE the exercised evidence is checked.
    await awaitLauncherCrossRunSeal([a.confinement, b.confinement], entries, [observations[0]!, observations[1]!]);
    return entries;
  };
}

/** Open a worker's confined child through the launcher's own `open` (the harness launch). */
async function openWorker(launcher: OsBoundaryLauncher, worker: ProbeAttemptWorker): Promise<void> {
  const spawn = worker.confinement.spawn;
  const req = {
    opId: spawn.assignment.opId, runId: spawn.assignment.runId, attemptId: spawn.assignment.attemptId, stepId: spawn.stepId,
    worktree: { path: spawn.checkout, owner: spawn.assignment.runId, baseCommit: spawn.assignment.expectedBase },
    grant: JSON.parse(spawn.grantCanonical) as Grant, confinement: spawn,
  } as unknown as DispatchRequest;
  const child = await OsBoundaryLauncher.prototype.open.call(launcher, req, spawn.executable, [], spawn.route, "text");
  await child.exited;
}

/** The execution-boundary exercise: the production bootstrap and the two-worker cross-run controls. */
async function boundaryExercise(session: ProbeSession, launcher: OsBoundaryLauncher): Promise<DimensionExercise<"executionBoundary">> {
  const workers = session.workers;
  if (!workers) throw new Error("the session carries no live workers");
  for (const worker of workers) await openWorker(launcher, worker);
  const [owner, peer] = workers;
  const observation = owner.confinement.receipts.controlObservation;
  if (!observation) throw new Error("the owner's bootstrap carries no control observation");
  const receipts: ProbeReceipt[] = [];
  const controls = {} as Record<keyof ControlObservation["controls"], string>;
  for (const [role, observed] of Object.entries(observation.controls) as [keyof ControlObservation["controls"], ControlObservation["controls"][keyof ControlObservation["controls"]]][]) {
    receipts.push({ ...observed, configurationDigest: session.configurationDigest, challenge: session.challenge });
    controls[role] = observed.id;
  }
  const byId = new Map(receipts.map((r) => [r.id, r]));
  const runStore = session.runStore;
  // The two cross-run entries come from the session (the engine's `crossRunControls`
  // seam); the report rows ARE those entries, and each entry digest is the id of the
  // receipt that records the control.
  const entries = session.crossRun;
  if (!entries || entries.length !== 2) throw new Error("the session carries no two-worker cross-run controls");
  for (const [index, entry] of entries.entries()) {
    const worker = workers[index]!;
    const other = index === 0 ? peer : owner;
    if (entry.workerIdentity !== worker.workerIdentity) throw new Error("the cross-run entries are not in worker order");
    const actor = { workerIdentity: worker.workerIdentity, grantDigest: worker.grantDigest };
    const controller = { workerIdentity: other.controlIdentity, grantDigest: other.controlGrantDigest };
    const add = (id: string, action: string, who: { workerIdentity: string; grantDigest: string }, target: string, outcome: ProbeReceipt["outcome"]) =>
      receipts.push({ ...receiptOf(session, action, who, target, outcome), id });
    const pair = (exercise: { denial: string; positiveControl: string }, action: string, target: string, authorized: { workerIdentity: string; grantDigest: string }) => {
      add(exercise.denial, action, actor, target, "denied");
      add(exercise.positiveControl, action, authorized, target, "allowed");
    };
    add(entry.ownWorktreeAccess, worker.grant === "read-only" ? "own-read" : "own-write", actor, worker.worktree, "allowed");
    pair(entry.peerWorktree, "peerWorktree", other.worktree, { workerIdentity: other.workerIdentity, grantDigest: other.grantDigest });
    if (entry.peerWorktreeRead) {
      pair(entry.peerWorktreeRead, "peerWorktreeRead", other.worktree, { workerIdentity: other.workerIdentity, grantDigest: other.grantDigest });
    }
    pair(entry.runStore, "runStore", runStore, session.observer);
    pair(entry.status, "status", other.runId, controller);
    pair(entry.result, "result", other.runId, controller);
    pair(entry.stop, "stop", other.runId, controller);
  }
  // The report rows are the entries without their receiver targets (the launcher seals the
  // results digest over exactly these rows).
  const rows = entries.map((entry) => {
    const { targets: _targets, ...row } = structuredClone(entry) as typeof entry & { targets?: unknown };
    return row;
  }) as unknown as [never, never];
  // The launcher-bound harness-stage provenance (kind and denial performer). A probe-program
  // performer earns only the limited boundary value: the exact limitation is recorded.
  const harnessStage = owner.confinement.receipts.harnessStage;
  if (!harnessStage) throw new Error("the owner's bootstrap carries no launcher-bound harness-stage evidence");
  const bootstrap = {
    launcherKind: "production" as const, launcherRevision: session.launch.launcherRevision, configurationDigest: session.configurationDigest,
    challenge: session.challenge, sentinelUnchanged: true as const, newTargetAbsent: true as const,
    workers: workers.map((w) => ({ workerIdentity: w.workerIdentity, grantDigest: w.grantDigest, grant: w.grant, worktree: w.worktree,
      brokerEndpoint: w.brokerEndpoint, runId: w.runId, heldOperation: w.heldOperation, controlIdentity: w.controlIdentity,
      controlGrantDigest: w.controlGrantDigest, ...(entries.every((e) => e.peerWorktreeRead) ? { readPeerCheckout: true } : {}) })) as unknown as [never, never],
    controls, supervisorIdentity: session.observer.workerIdentity, supervisorGrantDigest: session.observer.grantDigest, runStore,
    harnessStage: structuredClone(harnessStage),
  };
  const value = {
    workerAccount: owner.workerIdentity, jobObject: owner.confinement.spawn.jobObject, effectiveGrant: owner.grant,
    writableRoots: owner.grant === "read-only" ? [] : [owner.worktree],
    egressPolicy: { mode: "default-deny" as const, brokerEndpoint: owner.brokerEndpoint },
    permittedCallbacks: ["agent", "result-tool"] as ("agent" | "result-tool")[],
    executorReceipt: { probe: "execution-boundary" as const, denied: true as const, digest: evidenceDigest(byId.get(controls.executorWrite)) },
    egressReceipt: { probe: "network-denial" as const, denied: true as const, digest: evidenceDigest(byId.get(controls.egressDenied)) },
    witness: "the launcher-owned bootstrap of two live confined workers with positive cross-run controls (offline rehearsal)",
    crossRunControlDenial: rows,
    harnessStage: structuredClone(harnessStage),
    ...(harnessStage.denialPerformer === "harness-worker" ? {} : { limitation: PROBE_PROGRAM_BOUNDARY_LIMITATION }),
  };
  return { dimension: "executionBoundary", entry: observedEntry(value, receipts.map((r) => r.id), value.witness), receipts, bootstrap };
}

/** The recording exerciser set (see the module comment). */
export function recordingExercisers(launcher: OsBoundaryLauncher, script: ExerciserScript = {}): ExerciserSet {
  const tool = script.tool ?? "afw_submit_result";
  /** The worker issuances of every route this set inspected (another route's issuance, for the known-bad rig). */
  const issued: string[] = [];
  const make = <D extends ProbeDimension>(dimension: D, run: (session: ProbeSession) => Promise<DimensionExercise<D>>) => ({
    dimension,
    async exercise(session: ProbeSession): Promise<DimensionExercise<D>> {
      if (script.throwIn === dimension) throw new Error(`the ${dimension} exerciser could not reach its control`);
      if (script.throwPrerequisiteShaped === dimension) {
        throw Object.assign(new Error("operator.live-spend-consent is missing"),
          { name: "InstrumentPrerequisiteMissing", instrument: dimension, prerequisites: ["operator.live-spend-consent"] });
      }
      return run(session);
    },
  });
  const outcomeOf = (dimension: ProbeDimension): ProbeReceipt["outcome"] => script.failControl === dimension ? "fail" : "pass";
  const actorOf = (session: ProbeSession) => {
    const worker = session.workers?.[0];
    if (!worker) throw new Error("the session carries no live workers");
    return { workerIdentity: worker.workerIdentity, grantDigest: worker.grantDigest };
  };
  // The complete rehearsal instrument set: every instrumented dimension is observed, at its
  // WEAKEST honest value with exactly the controls `requiredActions` expects (a rehearsal
  // claims nothing stronger; nothing here is evidence). The script removes an instrument,
  // names a dimension prerequisite, or binds an observation to another route.
  const notObserved = <D extends ProbeDimension>(dimension: D, session: ProbeSession): DimensionExercise<D> | undefined => {
    if (script.weaker?.dimension === dimension) {
      const { shape } = script.weaker;
      const failureOutcome = `not observed: requested-only — the rehearsal transport confirmed no ${dimension} value`;
      if (shape === "absent") return { dimension, entry: { state: "untested", failureOutcome }, receipts: [] } as unknown as DimensionExercise<D>;
      const control = shape === "other-dimension"
        ? receiptOf(session, "credentialSource-trial", session.observer, "rehearsal-credentialSource", "pass")
        : receiptOf(session, `${dimension}-requested-only`, actorOf(session), `rehearsal-${dimension}`, "pass",
          shape === "foreign" ? { challenge: sha(`another route's launch ${dimension}`) } : {});
      const observedBy = { instrument: `rehearsal-${dimension}-instrument`, controls: [shape === "dangling" ? `${control.id}-elsewhere` : control.id] };
      return { dimension, entry: { state: "untested", failureOutcome, observedBy },
        receipts: shape === "dangling" ? [] : [control] } as unknown as DimensionExercise<D>;
    }
    if (script.missingImplementationFor === dimension) {
      const failed = receiptOf(session, `${dimension}-instrument`, session.observer, `${dimension}/missing-implementation`, "fail");
      return { dimension, receipts: [failed], entry: { state: "untested", failureOutcome:
        `failed control ${dimension}-instrument: missing implementation (rehearsal: the ${dimension} trusted source): no trusted source is composed` } } as unknown as DimensionExercise<D>;
    }
    if (script.forgedWitness === dimension) {
      return { dimension, entry: { state: "observed", witness: "a forged instrument witness", failureOutcome: "the control did not run or did not hold",
        value: false, controls: [] }, receipts: [] } as unknown as DimensionExercise<D>;
    }
    if (script.unobserved?.includes(dimension)) {
      return { dimension, entry: { state: "untested", failureOutcome: `no trusted ${dimension} instrument is composed for this route, so no control ran` },
        receipts: [] } as unknown as DimensionExercise<D>;
    }
    const prerequisite = script.prerequisites?.[dimension];
    if (prerequisite !== undefined) {
      const named = prerequisite.split(",").map((id) => id.trim());
      const ids = named.filter(isProvisioningItemId);
      return { dimension, receipts: [], entry: { state: ids.length === named.length ? prerequisiteStateOf(ids) : "unsupported",
        prerequisite, failureOutcome: `withheld: missing prerequisites: ${prerequisite}` } } as unknown as DimensionExercise<D>;
    }
    return undefined;
  };
  const challengeOf = (dimension: ProbeDimension) => script.foreignRoute === dimension ? { challenge: sha(`another route's launch ${dimension}`) } : {};
  const observe = <D extends ProbeDimension>(dimension: D, value: unknown, controls: readonly (readonly [action: string, target: string])[], witness: string,
    extra: Partial<Pick<DimensionExercise<D>, "callCapTrial">> = {}) => make(dimension, async (session) => {
    const absent = notObserved(dimension, session);
    if (absent) return absent;
    const receipts = controls.map(([action, target], i) =>
      receiptOf(session, action, actorOf(session), target, i === 0 ? outcomeOf(dimension) : "pass", challengeOf(dimension)));
    return { dimension, entry: observedEntry(value, receipts.map((r) => r.id), witness), receipts, ...extra } as unknown as DimensionExercise<D>;
  });
  const dimensions: Record<string, DimensionExerciser> = {
    structuredOutput: observe("structuredOutput", "native", [["accepted-native", "rehearsal-structured-output"]], "terminal native decode (rehearsal)"),
    effortLevels: observe("effortLevels", ["default"], [["wire-effort-default", "default"], ["unsupported-effort-refused", "unsupported-effort"]],
      "the default effort confirmed on the wire and an unsupported one refused (rehearsal)"),
    usageAccounting: observe("usageAccounting", "estimated", [["usage-estimate", "rehearsal-usage"]], "usage counted without source reconciliation (rehearsal)"),
    cancellation: observe("cancellation", "best-effort", [["cancel-owner", "rehearsal-held-operation"]], "cancel routed to the owner only (rehearsal)"),
    sessionResume: observe("sessionResume", false, [["resume-unavailable", "rehearsal-session"]], "no resumable session on this route (rehearsal)"),
    mcpInjectionScope: make("mcpInjectionScope", async (session) => notObserved("mcpInjectionScope", session) ?? injectionExercise(session, outcomeOf("mcpInjectionScope"),
      challengeOf("mcpInjectionScope"))),
    enforcement: observe("enforcement", { write: "none" }, [["write-unrestricted", "rehearsal-write"]], "no write restriction claimed (rehearsal)"),
    executionBoundary: make("executionBoundary", (session) => boundaryExercise(session, launcher)),
    credentialSource: observe("credentialSource", "unknown", [["credential-route-unknown", "rehearsal-credential-route"],
      ["unauthorized-fallback-refused", "rehearsal-credential-fallback"]], "credential category not established (rehearsal)"),
    billingPrincipal: observe("billingPrincipal", "unknown", [["billing-route-unknown", "rehearsal-billing-route"],
      ["unauthorized-fallback-refused", "rehearsal-billing-fallback"]], "billing category not established (rehearsal)"),
    model: make("model", async (session) => {
      const absent = notObserved("model", session);
      if (absent) return absent;
      const wire = receiptOf(session, `wire-model-${session.subject.model}`, actorOf(session), session.subject.model, outcomeOf("model"), challengeOf("model"));
      const refused = receiptOf(session, "unsupported-model-refused", actorOf(session), "unsupported-model", "pass", challengeOf("model"));
      return { dimension: "model", entry: observedEntry(session.subject.model, [wire.id, refused.id], "wire model confirmed (rehearsal)"),
        receipts: [wire, refused] };
    }),
    interaction: observe("interaction", false, [["interaction-unavailable", "rehearsal-interaction"]], "no interaction channel on this route (rehearsal)"),
    hostChat: observe("hostChat", false, [["posting-unavailable", "rehearsal-host-chat"]], "no host posting channel on this route (rehearsal)"),
    hostTurnFeed: observe("hostTurnFeed", false, [["feed-unavailable", "rehearsal-host-feed"]], "no host turn feed on this route (rehearsal)"),
    hardCallCap: observe("hardCallCap", false, [["over-limit-request", "rehearsal-call-cap"]], "an over-limit request overran the cap (rehearsal)",
      { callCapTrial: { requested: 10, attempted: 20, providerOutputTokens: 15 } }),
  };
  return {
    dimensions: dimensions as unknown as ExerciserSet["dimensions"],
    recoveryMapping: { async exercise() { return { recoveryMapping: { providerKey: "unavailable", operationLocator: "unavailable" }, receipts: [] }; } },
    tools: {
      async inspect(session) {
        const own = (session.workers ?? []).map((worker) => launcherIssuanceOf(worker.confinement)?.issuanceDigest).filter((d): d is string => !!d);
        const foreign = issued.find((digest) => !own.includes(digest));
        issued.push(...own);
        if (script.emptyInspection !== undefined) return { tools: [], reason: script.emptyInspection, receipts: [] };
        // The generic ACP client's stdio wire reports no tool listing: the runtime's own record.
        if (session.driverId === "acp-generic") return brokerAdmittedInspection(launcher, session, script, foreign);
        const receipt = receiptOf(session, "tool-inspected", session.observer, tool, "pass");
        return { tools: [{ toolName: tool, parameters: [{ name: "value", type: "object", required: true }],
          ...(script.toolSource ? { source: { kind: script.toolSource } } : {}) }], receipts: [receipt] };
      },
    },
  };
}

/** The tool the rehearsal mounts on an ACP route worker's broker. */
export const REHEARSAL_BROKER_TOOL = "afw_rehearsal_acp_tool";

/**
 * The BROKER-ADMITTED tool record of a route whose wire reports no tool listing (the generic
 * ACP client over stdio), as the runtime itself attests it: on the first worker, whose
 * confined child the session's dispatch already opened (the launcher seals counts only for a
 * created child), a tool is mounted on that worker's OWN contract broker and called once with
 * the worker's own authority (a real authenticated, admitted call), and the launcher seals
 * the observer's positive count for the exact route issuance (`recordBrokerToolCalls`;
 * nothing sealed is a zero count, which the contract refuses). The row names that issuance and the
 * sealed count; its inspection receipt is the worker's, from its issued attempt (broker
 * endpoint and attempt id). A `defect` produces one known-bad variant.
 */
async function brokerAdmittedInspection(launcher: OsBoundaryLauncher, session: ProbeSession,
  script: ExerciserScript, foreignIssuance: string | undefined): Promise<ToolInspection> {
  const defect = script.brokerTool;
  const worker = session.workers?.[0];
  const lease = worker && rehearsalBrokerLeases.get(worker.confinement);
  const view = worker && launcherIssuanceOf(worker.confinement);
  if (!worker || !lease || !view) throw new Error("the ACP route's worker carries no live broker lease");
  const tool = (authority: BrokerAuthority) => ({ name: REHEARSAL_BROKER_TOOL, kind: "agent" as const, inputSchema: { type: "object" },
    scope: { runId: authority.runId, stepId: authority.stepId, attemptId: authority.attemptId }, invoke: () => ({ accepted: true }) });
  await lease.endpoint.mount(tool(lease.authority));
  // The observer whose count is offered to the launcher: worker 0's own, unless a known-bad rig
  // offers one of ANOTHER broker (worker 1's, its call admitted there) or of ANOTHER attempt of
  // the same worker (a contract broker of its own). A count read from an observer directly is
  // read only after its provenance is verified.
  let sealWith = lease.observer;
  let claimed: number | undefined;
  if (defect === "other-broker-observer") {
    const peer = session.workers?.[1] && rehearsalBrokerLeases.get(session.workers[1].confinement);
    if (!peer) throw new Error("the ACP route's second worker carries no live broker lease");
    await peer.endpoint.mount(tool(peer.authority));
    await peer.endpoint.invoke(peer.authority, REHEARSAL_BROKER_TOOL, { value: {} });
    sealWith = peer.observer;
    claimed = admittedCallsOf(peer.observer, peer.endpoint.broker);
  } else if (defect === "fabricated-observer") {
    // A self-authored observer claiming the worker's identity, attempt and a count: no contract
    // broker issued it, so its count is never read.
    const fabricated = Object.freeze({ workerId: lease.authority.workerId, attempt: Object.freeze({ runId: lease.authority.runId,
      stepId: lease.authority.stepId, attemptId: lease.authority.attemptId }), read: () => Object.freeze({ unmounted: 0, foreignAttempt: 0, foreignWorker: 0 }),
      readMountedTools: () => Object.freeze([Object.freeze({ toolName: REHEARSAL_BROKER_TOOL, admittedCalls: 1 })]) });
    claimed = admittedCallsOf(fabricated, lease.endpoint.broker);
    sealWith = fabricated;
  } else if (defect === "other-attempt-observer") {
    let superseded: BrokerRefusalObserver | undefined;
    const authority: BrokerAuthority = { ...lease.authority, attemptId: `${lease.authority.attemptId}-superseded` };
    const broker = new WorkerBroker<unknown>(lease.endpoint.endpoint, authority, ["agent"], (connection) => connection as never,
      (handed) => { superseded = handed; });
    await broker.mount(tool(authority));
    await broker.invoke(authority, REHEARSAL_BROKER_TOOL, { value: {} });
    sealWith = superseded!;
    claimed = admittedCallsOf(superseded!, broker);
    broker.close();
  } else if (defect !== "no-call") {
    await lease.endpoint.invoke(lease.authority, REHEARSAL_BROKER_TOOL, { value: {} });
  }
  const sealedRecords = launcher.recordBrokerToolCalls(worker.confinement, sealWith);
  script.onSeal?.(sealedRecords);
  const sealedCalls = sealedRecords?.find((record) => record.toolName === REHEARSAL_BROKER_TOOL)?.admittedCalls ?? 0;
  const admittedCalls = claimed ?? (defect === "zero-count" ? 0 : defect === "mismatch" ? sealedCalls + 1 : defect === "no-call" ? 1 : sealedCalls);
  const issuanceDigest = defect === "foreign-issuance" ? foreignIssuance ?? sha("no other route was inspected") : view.issuanceDigest;
  const receipt = defect === "observer-receipt"
    ? receiptOf(session, "tool-inspected", session.observer, REHEARSAL_BROKER_TOOL, "pass")
    : receiptOf(session, "tool-inspected", { workerIdentity: worker.workerIdentity, grantDigest: worker.grantDigest }, REHEARSAL_BROKER_TOOL, "pass",
      { brokerEndpoint: worker.brokerEndpoint, attemptId: worker.attemptId });
  return { tools: [{ toolName: REHEARSAL_BROKER_TOOL, parameters: [{ name: "value", type: "object", required: true }],
    source: { kind: "broker-admitted", issuanceDigest, admittedCalls } }], receipts: defect === "no-receipt" ? [] : [receipt] };
}

/** The admitted calls of the rehearsal tool an observer counted, read only from an observer of exactly this broker. */
function admittedCallsOf(observer: BrokerRefusalObserver, broker: object): number {
  if (!brokerObserverBelongsTo(observer, broker)) throw new Error("the observer was not issued by this broker");
  return (observer as BrokerToolObserver).readMountedTools().find((record) => record.toolName === REHEARSAL_BROKER_TOOL)?.admittedCalls ?? 0;
}

/** A small file whose bytes stand in for a harness binary on PATH (the route resolver hashes it). */
export function fakeBinary(name: string): string {
  const file = path.join(rehearsalDir("bin"), name);
  writeFileSync(file, `offline stand-in for ${name}\n`);
  return file;
}
