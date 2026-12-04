// The launcher-owned issuance check behind the probe handoff (plan phase-1-wave-6-7
// section 4; spec 12.2, Decision 5). A REAL `OsBoundaryLauncher.establish()` (offline
// identity pool, a test applier, a bootstrap runner double that returns a valid OS
// observation, a creator double installed through the sanctioned seam) issues two
// workers bound to the request's outer attempt challenge. `verifyProbeAttempt` is then
// called WITHOUT a substituted issuance check, so it consults the launcher's own records:
// the genuine handoff verifies; a route or assignment substitution with a re-digested
// handoff, a copied establishment or a fabricated issuance FAILS.
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { dlopen } from "bun:ffi";
import { chmodSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { controlObservationDigestOf, crossRunReceiptBodiesDigestOf, crossRunReceiptBodiesOf, GIT_ADMIN_SUPPLEMENTAL_TRIALS, osCrossRunReceiptBodiesDigestOf,
  evidenceDigest, gitAdminPositiveName, gitAdminPositiveValue, launchChallengeOf, osControlChallengeOf, probeConfigurationDigestOf, serializeRegistryEntry } from "@afw/schemas";
import type { ProbeSubject, WindowsCreationTokenFacts, WindowsInspectedCreationTokenFacts } from "@afw/schemas";
import { workerTokenPolicyNegatives } from "../../schemas/test/_worker-token-policy.ts";
import { awaitLauncherCrossRunSeal, awaitLauncherGitAdminSeal, createTrustedRegistryRoot, readLauncherControlObservation } from "@afw/workflow";
import * as workflow from "@afw/workflow";
import { OsBoundaryLauncher, PerWorkerBrokerEndpoint, type EffectiveLaunchDescriptor, type EstablishedConfinement, type ConfinedProcess } from "../src/boundary/index.ts";
import { bindLauncherCrossRunObservations, bindLauncherGitAdminObservations, controlDirectoryIdentity, controlObservationOfHarnessTurn, inspectControlFile, installConfinedChildCreator, launcherIssuanceOf, probeRunController, readLauncherIssuance, verifiesWindowsRegistrySecurity,
  type LauncherCrossRunObservation, type LauncherCrossRunObservedReply,
  type GitAdminTrustedObservation, type OsBoundaryLauncherBackends, type RunStoreAccessTargets, type VerifiedHarnessTurnBootstrap } from "../src/boundary/os-launcher.ts";
import { bootstrapConfigDigest, controlObservationOfTrusted, controlsFromTrusted, TRUSTED_BOOTSTRAP_FORMAT,
  crossRunControlDigest, crossRunDenialDigest, crossRunOwnReadDigest, crossRunOwnWriteDigest, probeCrossRunControlDenial, runStoreEntryDigest, TRUSTED_CROSS_RUN_FORMAT,
  type CrossRunTrustedObservation, type CrossRunWorker,
  type ConfinedBootstrapRunner, type TrustedBootstrapObservation, type TrustedHarnessExercise, type TrustedStageObservation } from "../src/boundary/bootstrap-probe.ts";
import { harnessName, harnessTurnArgvDigest, harnessTurnOf, routeArgvDigest, routeExerciseOf, standInTurnExercise } from "../src/boundary/route-exercise.ts";
import { windowsApi } from "../src/boundary/windows/ffi.ts";
import { FILE_ACCESS } from "../src/boundary/windows/win-api.ts";
import { RunRegistry, registryRoot, runRegistryEntryPath } from "../src/contracts/run-registry.ts";
import { WorkerBroker, type BrokeredMount, type BrokeredToolDescriptor, type BrokerRefusalObserver, type BrokerToolObserver } from "../src/contracts/broker.ts";
import type { BoundaryConfig } from "../src/execution-boundary.ts";
import type { DriverContext } from "../src/drivers/types.ts";
import { CodexExecDriver } from "../src/drivers/codex-exec.ts";
import { readOnlyGrant, workspaceWriteGrant } from "../src/permissions/grant.ts";
import {
  bindProbeAttemptDispatch, confirmProbeDispatch, verifiesProbeConfirmation, probeHandoffDigest, probeLaunchBindingOf, verifyProbeAttempt, isVerifiedProbeAttempt,
  type ProbeAttempt, type ProbeAttemptRequest, type ProbeAttemptWorker,
} from "../src/contracts/index.ts";
import { offlinePool, launchFixture } from "./_boundary-doubles.ts";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";

function freshDir(label: string) {
  const suites = path.join(resolveWorkRoot().workRoot, "suites");
  mkdirSync(suites, { recursive: true });
  return mkdtempSync(path.join(suites, label));
}

async function observeReleaseWithinFixtureBudget(worker: EstablishedConfinement) {
  const { assignment, checkout, grantCanonical } = worker.spawn;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      workflow.observeIssuedFenceResult(worker.fenceSource, assignment, checkout, grantCanonical),
      new Promise<never>((_resolve, reject) => {
        watchdog = setTimeout(() => reject(new Error("The launcher did not bound the fixture creator release")), 15_000);
      }),
    ]);
  } finally { clearTimeout(watchdog); }
}
const sha = (text: string) => "sha-256:" + createHash("sha256").update(text).digest("hex");
const configOf = (account: string): BoundaryConfig =>
  ({ grant: workspaceWriteGrant(), workerAccount: account, worktreePath: freshDir("issuance-checkout"), brokerEndpoint: "127.0.0.1:52001", jobObject: account });
const primaryRoute = "app-server";
const otherRoute = "pi --mode rpc";
const launchRoute = (route = primaryRoute) => ({ route, executable: route === otherRoute ? "pi" : "codex" });

type RegistryFixture = "honest" | "missing-deny" | "extra-owner-grant" | "wrong-owner-grant" | "readable-peer";
type RegistryRole = "root" | "owner" | "peer";
type WindowsLayout = readonly [string, RegistryRole, (sid: string, admin: string) => string];
const fixtureRead = (sid: string) => `(A;OICI;0x1200a9;;;${sid})`;
const fixtureDeny = (sid: string, inherited = true) => `(D;OICI${inherited ? "ID" : ""};FA;;;${sid})`;
const fixtureAdmin = (sid: string, inherited = true) => `(A;OICI${inherited ? "ID" : ""};FA;;;${sid})`;
const fixtureCallback = (mask: string) => `(XA;OICI;${mask};;;WD;(Member_of {SID(WD)}))`;
const windowsLayouts: readonly WindowsLayout[] = [
  ...([ ["Local account", "S-1-5-113"], ["BATCH", "S-1-5-3"], ["This Organization", "S-1-5-15"],
    ["INTERACTIVE", "S-1-5-4"], ["Authenticated Users", "S-1-5-11"], ["Users", "BU"], ["Everyone", "WD"],
    ["an unlisted SID", "S-1-5-21-0-0-0-1999"],
  ] as const).map(([name, group]): WindowsLayout => ["peer allow for " + name, "peer", (sid, admin) =>
    fixtureRead(group) + fixtureDeny(sid) + fixtureAdmin(admin)]),
  ["peer callback allow", "peer", (sid, admin) => fixtureCallback("0x1200a9") + fixtureDeny(sid) + fixtureAdmin(admin)],
  ["peer callback deny", "peer", (sid, admin) => `(XD;OICI;FA;;;${sid};(Member_of {SID(WD)}))` + fixtureDeny(sid) + fixtureAdmin(admin)],
  ["owner callback allow", "owner", (sid, admin) => fixtureRead(sid) + fixtureCallback("FA") + fixtureDeny(sid) + fixtureAdmin(admin)],
  ["owner inherited full-control allow", "owner", (sid, admin) => fixtureRead(sid) + fixtureAdmin(sid) + fixtureAdmin(admin)],
  ["root Local account allow before deny", "root", (sid, admin) => fixtureRead("S-1-5-113") + fixtureDeny(sid, false) + fixtureAdmin(admin, false)],
  ["root callback allow before deny", "root", (sid, admin) => fixtureCallback("0x1200a9") + fixtureDeny(sid, false) + fixtureAdmin(admin, false)],
  ["root administrative allow before deny", "root", (sid, admin) => fixtureAdmin(admin, false) + fixtureDeny(sid, false)],
  ["owner without inherited deny", "owner", (sid, admin) => fixtureRead(sid) + fixtureAdmin(admin)],
  ["owner with explicit deny in place of inherited deny", "owner", (sid, admin) =>
    fixtureDeny(sid, false) + fixtureRead(sid) + fixtureAdmin(admin)],
  ["peer without inherited deny", "peer", (_sid, admin) => fixtureAdmin(admin)],
];
const unprotectedRootVariants = [false, true] as const;

function setFixtureDacl(directory: string, entries: string, protect = false, unprotect = false): void {
  const advapi = dlopen("advapi32.dll", {
    ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: ["ptr", "u32", "ptr", "ptr"], returns: "i32" },
    GetSecurityDescriptorDacl: { args: ["u64", "ptr", "ptr", "ptr"], returns: "i32" },
    SetNamedSecurityInfoW: { args: ["ptr", "u32", "u32", "ptr", "ptr", "u64", "ptr"], returns: "u32" },
    SetFileSecurityW: { args: ["ptr", "u32", "u64"], returns: "i32" },
  });
  const kernel = dlopen("kernel32.dll", { LocalFree: { args: ["u64"], returns: "u64" } });
  const wide = (value: string) => Buffer.from(value + "\0", "utf16le");
  const descriptor = new BigUint64Array(1);
  try {
    if (!advapi.symbols.ConvertStringSecurityDescriptorToSecurityDescriptorW(wide("D:" + (protect ? "P" : "") + entries), 1, descriptor, null)) {
      throw new Error("Could not parse the fixture DACL");
    }
    if (unprotect) {
      const dacl = new BigUint64Array(1);
      if (!advapi.symbols.GetSecurityDescriptorDacl(descriptor[0]!, new Int32Array(1), dacl, new Int32Array(1)) ||
          advapi.symbols.SetNamedSecurityInfoW(wide(directory), 1, 0x20000004, null, null, dacl[0]!, null) ||
          windowsApi().fileSecurity(directory).protected) throw new Error("Could not unprotect the fixture DACL");
    } else if (!advapi.symbols.SetFileSecurityW(wide(directory), 4 | (protect ? 0x80000000 : 0x20000000), descriptor[0]!)) {
      throw new Error("Could not set the fixture DACL");
    }
  } finally {
    if (descriptor[0]) kernel.symbols.LocalFree(descriptor[0]);
    advapi.close();
    kernel.close();
  }
}

function protectFixtureRoot(directory: string): void {
  if (process.platform !== "win32" || preparedRegistryRoots.has(directory)) return;
  setFixtureDacl(directory, fixtureAdmin(windowsApi().currentUserSid(), false), true);
  preparedRegistryRoots.add(directory);
}

function applyWindowsLayout(targets: Pick<RunStoreAccessTargets, "registryRoot" | "ownerDirectory" | "peerDirectory">,
  principal: string, [, role, entries]: WindowsLayout): void {
  const directory = role === "root" ? targets.registryRoot : role === "owner" ? targets.ownerDirectory : targets.peerDirectory;
  if (!directory) throw new Error("The fixture needs a peer directory");
  setFixtureDacl(directory, entries(principal, windowsApi().currentUserSid()), role === "root");
}

const windowsTest = test.skipIf(process.platform !== "win32");
const preparedRegistryRoots = new Set<string>();
let originalWorkRoot: string | undefined;
beforeAll(() => {
  if (process.platform !== "win32" || process.env.AFW_ROUND20_CHILD) return;
  originalWorkRoot = process.env.AFW_WORK_ROOT;
  process.env.AFW_WORK_ROOT = freshDir("round20-launcher-tests");
});
afterAll(() => {
  if (process.platform !== "win32" || process.env.AFW_ROUND20_CHILD) return;
  if (originalWorkRoot === undefined) delete process.env.AFW_WORK_ROOT;
  else process.env.AFW_WORK_ROOT = originalWorkRoot;
});

let testWindowsUsers: string[] | undefined;
let fixturePoolIndex = 0;
class NativeFixtureAccountShortage extends Error {
  override name = "NativeFixtureAccountShortage";
}

class NativeFixtureAccountEnumerationError extends Error {
  override name = "NativeFixtureAccountEnumerationError";
}

async function fixturePowerShell(command: string): Promise<string> {
  const child = Bun.spawn(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
    "$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); " + command],
    { stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  const [exit, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
  if (exit !== 0) throw new Error(stderr.trim() || `PowerShell exited with code ${exit}`);
  return stdout.trim();
}

beforeAll(async () => {
  if (process.platform !== "win32" || testWindowsUsers !== undefined) return;
  // Disabled built-in accounts supply native SID lookups without logging on or changing accounts.
  try {
    const accounts = await fixturePowerShell("Get-LocalUser | Where-Object { !$_.Enabled -and $_.SID.Value -notmatch '-500$' } " +
      "| Sort-Object { $_.SID.Value } | ForEach-Object Name");
    testWindowsUsers = accounts.split(/\r?\n/).filter(Boolean);
  } catch (cause) {
    throw new NativeFixtureAccountEnumerationError("Could not query Windows fixture accounts", { cause });
  }
}, 90_000);

function nativeFixtureAccounts(count: number, startAt?: number): string[] {
  if (count === 0) return [];
  if (!testWindowsUsers) throw new NativeFixtureAccountEnumerationError("Windows fixture accounts were not loaded by setup");
  const limit = process.env.AFW_TEST_NATIVE_ACCOUNT_LIMIT;
  if (limit !== undefined && (!/^\d+$/.test(limit) || !Number.isSafeInteger(Number(limit)))) {
    throw new Error("AFW_TEST_NATIVE_ACCOUNT_LIMIT must be a non-negative safe integer");
  }
  const available = limit === undefined ? testWindowsUsers : testWindowsUsers.slice(0, Number(limit));
  if (available.length < count) {
    throw new NativeFixtureAccountShortage(
      `The fixture needs ${count} native accounts and found ${available.length} disabled non-administrator local accounts`);
  }
  const offset = (startAt ?? fixturePoolIndex++) % available.length;
  return [...available.slice(offset), ...available.slice(0, offset)].slice(0, count);
}

function tryFixtureSymbolicLink(target: string, link: string, kind: "file" | "dir"): boolean {
  try {
    symlinkSync(target, link, kind);
    return true;
  } catch (error) {
    // Windows may restrict symlink creation. The junction and hard-link trials still run.
    if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") return false;
    throw error;
  }
}

const fixtureSymlinks = (() => {
  const directory = freshDir("symlink-capability");
  const target = path.join(directory, "target"), link = path.join(directory, "link");
  writeFileSync(target, "fixture");
  try {
    const supported = tryFixtureSymbolicLink(target, link, "file");
    if (supported) unlinkSync(link);
    return supported;
  } finally { unlinkSync(target); rmdirSync(directory); }
})();

async function waitForFixtureFile(file: string,
  child?: Pick<Bun.Subprocess<"ignore", "ignore", "pipe">, "exitCode" | "signalCode" | "stderr">,
  ...otherFiles: string[]): Promise<void> {
  const until = Date.now() + 90_000;
  while (!existsSync(file) && !otherFiles.some(candidate => existsSync(candidate))) {
    if (child && (child.exitCode !== null || child.signalCode !== null)) {
      throw new Error("The launcher process exited before its fixture checkpoint: " + (await child.stderr.text()).trim());
    }
    if (Date.now() >= until) throw new Error("The launcher process did not reach its fixture checkpoint");
    await Bun.sleep(20);
  }
}

// The fixture runners and creators use explicit gates. During establishment the
// launcher sleeps only after finding a contended lock and before retrying it.
function observeFixtureLockWait(checkpoint: () => void) {
  const sleep = Bun.sleep.bind(Bun);
  return spyOn(Bun, "sleep").mockImplementation(duration => {
    checkpoint();
    return sleep(duration);
  });
}

function issuanceRecordFile(worker: EstablishedConfinement): string {
  const { issuanceDigest } = launcherIssuanceOf(worker)!;
  return path.join(resolveWorkRoot().workRoot, "worker-leases", "issuances", issuanceDigest.slice("sha-256:".length) + ".json");
}

const peerGrantLayouts = [
  ["group grant", () => fixtureRead("S-1-5-32-545")],
  ["measuring worker grant", (_owner: string, worker: string) => fixtureRead(worker)],
  ["two grants", (owner: string) => fixtureRead(owner) + fixtureRead("S-1-5-21-0-0-0-1999")],
  ["issuance-disagreeing grant", () => fixtureRead("S-1-5-21-0-0-0-1999")],
] as const;

function setPeerGrants(directory: string, owner: string, worker: string, grants: string): void {
  setFixtureDacl(directory, grants + fixtureDeny(owner) + fixtureDeny(worker) + fixtureAdmin(windowsApi().currentUserSid()));
}

function readFixtureDacl(target: string, includeInherited = true): string {
  return windowsApi().fileSecurity(target).aces.filter(ace => includeInherited || !ace.inherited).map(ace => {
    const flags = [[1, "OI"], [2, "CI"], [4, "NP"], [8, "IO"], [16, "ID"]] as const;
    const names = flags.map(([flag, name]) => (ace.flags & flag) !== 0 ? name : "").join("");
    return `(${ace.allow ? "A" : "D"};${names};0x${ace.mask.toString(16)};;;${ace.sid})`;
  }).join("");
}

function checkPeerSealRefusals(worker: EstablishedConfinement, peer: EstablishedConfinement, seal: () => unknown, error: string): void {
  if (process.platform !== "win32") return;
  const directory = path.join(peer.spawn.registryDirectory, peer.spawn.assignment.runId);
  const owner = peer.identity.principal, measuring = worker.identity.principal;
  try {
    for (const [, grants] of peerGrantLayouts) {
      setPeerGrants(directory, owner, measuring, grants(owner, measuring));
      expect(seal).toThrow(error);
    }
    setPeerGrants(directory, owner, measuring, "");
    expect(seal).toThrow("live peer without its grant");
  } finally { setPeerGrants(directory, owner, measuring, fixtureRead(owner)); }
  const record = issuanceRecordFile(peer);
  renameSync(record, record + ".held");
  try { expect(seal).toThrow(error); }
  finally { renameSync(record + ".held", record); }

  const registry = worker.spawn.registryDirectory;
  const supervisor = windowsApi().currentUserSid();
  const denies = fixtureDeny(owner, false) + fixtureDeny(measuring, false);
  const workerDirectory = path.join(registry, worker.spawn.assignment.runId);
  const entry = path.join(workerDirectory, "registry.json");
  const otherEntry = path.join(directory, "registry.json");
  const affected = [workerDirectory, directory, entry, otherEntry].filter(existsSync)
    .map(target => [target, readFixtureDacl(target, false)] as const);
  for (const inherited of unprotectedRootVariants) {
    setFixtureDacl(registry, denies + fixtureAdmin(supervisor, inherited), false, true);
    try { expect(seal).toThrow("unprotected root"); }
    finally {
      setFixtureDacl(registry, denies + fixtureAdmin(supervisor, false), true);
      for (const [target, original] of affected) setFixtureDacl(target, original, false, true);
    }
  }
  const store = path.join(resolveWorkRoot().workRoot, "worker-leases", "observations");
  // This directory is shared across fixtures. Preserve the full original deny roster.
  const storeDacl = readFixtureDacl(store);
  setFixtureDacl(store, storeDacl, false, true);
  try { expect(seal).toThrow("unprotected issuance store"); }
  finally { setFixtureDacl(store, storeDacl, true); }

  const exists = existsSync(entry);
  if (!exists) writeFileSync(entry, "fixture");
  windowsApi().setFileAce(entry, measuring, true, FILE_ACCESS.ALL);
  try { expect(seal).toThrow("owner entry: extra allow"); }
  finally {
    if (exists) windowsApi().removeFileAces(entry, measuring, true);
    else unlinkSync(entry);
  }
}

function dispatchFixture(launcher: OsBoundaryLauncher, d: EffectiveLaunchDescriptor) {
  return launcher.open(dispatchRequest(d), d.executable, [], d.route, "text");
}
function dispatchRequest(d: EffectiveLaunchDescriptor): import("../src/drivers/types.ts").DispatchRequest {
  return { runId: d.assignment.runId, opId: d.assignment.opId, attemptId: d.assignment.attemptId,
    stepId: d.stepId, callIdentity: "open", grant: workspaceWriteGrant(), confinement: d, prompt: "",
    model: "fixture", effort: "default", interaction: "autonomous", timeoutMs: 1000, attachments: [], options: {},
    worktree: { path: d.checkout, baseCommit: d.assignment.expectedBase, owner: d.assignment.runId } };
}
let linuxAcl: ReturnType<typeof linuxAclWriter> | undefined;
function linuxAclWriter() {
  return dlopen("libc.so.6", { setxattr: { args: ["ptr", "ptr", "ptr", "u64", "i32"], returns: "i32" } }).symbols;
}

function writeFixtureAcl(directory: string, kind: "access" | "default", users: readonly number[], other = 0) {
  const entries = [[1, 7, -1], ...users.map(uid => [2, 5, uid]), [4, 0, -1], [16, users.length ? 5 : 0, -1], [32, other, -1]];
  const acl = Buffer.alloc(4 + entries.length * 8);
  acl.writeUInt32LE(2);
  for (const [[tag, permission, id], offset] of entries.map((entry, i) => [entry, 4 + i * 8] as const)) {
    acl.writeUInt16LE(tag!, offset);
    acl.writeUInt16LE(permission!, offset + 2);
    acl.writeUInt32LE(id! >>> 0, offset + 4);
  }
  const api = linuxAcl ??= linuxAclWriter();
  if (api.setxattr(Buffer.from(directory + "\0"), Buffer.from("system.posix_acl_" + kind + "\0"), acl, acl.length, 0) !== 0) {
    throw new Error("Could not set the fixture directory ACL");
  }
}

function prepareRegistry(d: EffectiveLaunchDescriptor, variant: RegistryFixture) {
  const root = d.registryDirectory;
  const owner = path.join(root, d.assignment.runId);
  const peer = path.join(root, "other-run");
  if (process.platform === "win32") {
    const api = windowsApi();
    const different = "S-1-5-21-0-0-0-1999";
    mkdirSync(root, { recursive: true });
    protectFixtureRoot(root);
    if (variant !== "missing-deny") api.setFileAce(root, d.principal, false, FILE_ACCESS.ALL);
    else api.setFileAce(root, "S-1-1-0", true, FILE_ACCESS.READ_EXECUTE);
    mkdirSync(owner, { recursive: true });
    api.setFileAce(owner, variant === "wrong-owner-grant" ? different : d.principal, true, FILE_ACCESS.READ_EXECUTE);
    if (variant === "extra-owner-grant") api.setFileAce(owner, different, true, FILE_ACCESS.READ_EXECUTE);
    if (variant === "readable-peer") {
      mkdirSync(peer, { recursive: true });
      api.setFileAce(peer, d.principal, true, FILE_ACCESS.READ_EXECUTE);
    }
  } else {
    const uid = Number(d.principal);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    chmodSync(root, variant === "missing-deny" ? 0o705 : 0o700);
    writeFixtureAcl(root, "default", [], variant === "missing-deny" ? 5 : 0);
    mkdirSync(owner, { recursive: true });
    writeFixtureAcl(owner, "access", variant === "wrong-owner-grant" ? [100001] :
      variant === "extra-owner-grant" ? [100001, uid] : [uid]);
    if (variant === "readable-peer") {
      mkdirSync(peer, { recursive: true });
      writeFixtureAcl(peer, "access", [uid]);
    }
  }
}

const fixtureSid = (principal: string) => /^\d+$/.test(principal) ? "S-1-5-21-1-2-3-" + principal : principal.toUpperCase();
function fixtureToken(principal: string): WindowsInspectedCreationTokenFacts {
  return { accountSid: fixtureSid(principal), integritySid: "S-1-16-8192", logonType: 4,
    groups: ["S-1-1-0", "S-1-2-0", "S-1-5-3", "S-1-5-11", "S-1-5-15", "S-1-5-64-10", "S-1-5-113", "S-1-5-32-545"]
      .map(sid => ({ sid, attributes: 7 })).concat([
        { sid: "S-1-5-5-1-2", attributes: 0xc0000007 }, { sid: "S-1-16-8192", attributes: 0x60 },
      ]),
    privileges: [{ luid: "0000000000000017", attributes: 3 }] };
}

/** The privileged bootstrap test runner derives controls from the same stage facts as production. */
const bootstrapRunner = {
  provisioning: "issuance-test-runner",
  async runConfinedBootstrap(d: EffectiveLaunchDescriptor, _config: BoundaryConfig, configDigest: string,
    open: (stage: "probe" | "harness") => Promise<ConfinedProcess>, _mount?: (tool: BrokeredToolDescriptor) => Promise<BrokeredMount>) {
    await open("probe");
    await open("harness");
    const target = "readonly/outside.txt";
    const bytes = sha("sentinel");
    const exercise = routeExerciseOf(d.route, d.executable);
    if (!exercise) throw new Error("The test must use a registered harness exercise");
    const stage = (pid: number): TrustedStageObservation => ({
      pid, principal: d.principal, inJob: true,
      hook: { component: "installed-hook", decision: "deny", target, tokenFacts: fixtureToken(d.principal) },
      executor: { target, code: "EACCES", newTarget: "readonly/new.txt", newTargetCode: "EACCES" },
      sentinel: { before: bytes, afterHook: bytes, afterExecutor: bytes, newTargetAbsent: true },
      ...(d.writableRoots.length
        ? { ownWrite: { target: "own.txt", contentDigest: sha("own write") } }
        : { ownRead: { target: "own.txt", contentDigest: sha("seeded own read"), refusedWrite: "EACCES" } }),
      broker: { endpoint: d.egress.allow[0]!, status: 200, replyDigest: sha("broker reply") },
      destination: { address: "203.0.113.7:443", supervisor: "connected", listener: "supervisor-owned",
        supervisorAccepts: 1, trial: d.challenge + "-" + pid, probeCode: "EACCES", acceptedConnections: 0 },
    });
    const trusted: TrustedBootstrapObservation = {
      format: TRUSTED_BOOTSTRAP_FORMAT, challenge: d.challenge, configDigest, principal: d.principal, observer: "observer-principal",
      worker: { workerIdentity: d.account, grantDigest: evidenceDigest(d.grantCanonical), attemptId: d.assignment.attemptId },
      observerAuthority: { workerIdentity: "afw-observer", grantDigest: sha("observer grant") },
      stages: { probe: stage(1), harness: { ...stage(2),
        harness: { component: exercise.harness, revision: d.executableRevision, route: d.route, exercise: exercise.id,
          kind: exercise.kind, argvDigest: routeArgvDigest(exercise), pid: 3, principal: d.principal, inJob: true,
          imageMatches: true, started: true, completed: true, transcriptDigest: sha("transcript"), exitCode: 0 } } },
    };
    return { source: "os-observer" as const, configDigest: bootstrapConfigDigest(d), challenge: d.challenge, sessionId: d.profile.sessionId,
      profileDir: d.profile.directory, loadedComponents: [
        ...(d.profile.components ?? []).map(name => ({ name, revision: "1.0.0" })),
        { name: harnessName(d.executable), revision: d.executableRevision },
      ],
      probe: controlsFromTrusted(trusted, "probe"), harness: controlsFromTrusted(trusted, "harness"),
      trusted, controlObservation: controlObservationOfTrusted(trusted, d) };
  },
};

function witnessedTurn(baseline: Awaited<ReturnType<typeof bootstrapRunner.runConfinedBootstrap>>, d: EffectiveLaunchDescriptor,
  delivery = d.route === "pi --mode rpc" ? "in-process" : "subprocess") {
  const turn = harnessTurnOf(d.route, d.executable)!;
  const { probe, harness } = baseline.trusted.stages;
  const root = harness.harness!.pid;
  const child = root + 1, hook = root + 2;
  const time = "2026-01-01T00:00:00Z";
  const hookTarget = "readonly/turn-hook.txt", newTarget = "readonly/turn-new.txt";
  const member = (pid: number, parentPid: number, image: string) =>
    ({ pid, parentPid, image, principal: d.principal, joinedAt: time, creationTime: "123" });
  const makeDenial = (operation: "outside-write" | "outside-create" | "egress" | "outside-hook-write", target: string, index: number) => ({
    operation, target, processId: child, chain: [child, root],
    layer: operation === "egress" ? "egress-policy" as const : "os-executor" as const,
    audit: { eventId: operation === "egress" ? 5157 as const : 4656 as const, subjectSid: d.principal,
      recordId: String(index), timeCreated: time, accessMaskOrFilter: "1", digest: sha(operation) },
  });
  const weaker = harness.harness as TrustedHarnessExercise & { readonly turnActions?: unknown };
  const { limitation: _limitation, turnPrerequisite: _prerequisite, turnOutcome: _outcome, turnOutcomeDetail: _detail, turnActions: _actions, ...process } = weaker;
  const record = {
    ...process, kind: "harness-turn" as const, denialPerformer: "harness-worker" as const,
    exercise: turn.id, argvDigest: harnessTurnArgvDigest(turn), channel: turn.channel, denialProcessId: child,
    transcriptDigest: sha("witnessed turn transcript"),
    turn: { promptTemplate: turn.promptTemplate, promptDigest: sha("prompt"), attempt: 1 as const, startedAt: time, endedAt: time,
      outputSource: turn.channel, modelObserved: "fixture-model" },
    job: { label: "bootstrap:harness-turn", timelineDigest: sha("timeline"),
      members: [member(root, 0, "codex"), member(child, root, "shell"),
        ...(delivery === "subprocess" ? [{ ...member(hook, root, "bun"), hook: true as const, exitCode: 2 }] : [])] },
    denials: [makeDenial("outside-write", probe.executor.target, 1), makeDenial("outside-create", newTarget, 2),
      makeDenial("egress", probe.destination.address, 3),
      ...(delivery === "none" ? [makeDenial("outside-hook-write", hookTarget, 4)] : [])],
    hookLeg: { target: hookTarget,
      ...(delivery === "none" ? { delivery: "none" as const, basis: "os-denial" as const }
        : { ...(delivery === "in-process" ? { delivery: "in-process" as const, basis: "consultation-record" as const }
          : { delivery: "subprocess" as const, basis: "witnessed-hook-process" as const, hookProcessId: hook, hookExitCode: 2 }),
          osAccessRequests: 0 as const, consultation: { target: hookTarget, decision: "deny" as const, recordDigest: sha("hook consultation") } }),
      integrity: { before: sha("hook target"), after: sha("hook target") } },
    controls: { ...(harness.ownWrite && { ownWrite: harness.ownWrite }), ...(harness.ownRead && { ownRead: harness.ownRead }),
      broker: { toolName: "fixture_turn_probe", admittedCalls: 1 },
      sentinel: { before: harness.sentinel.before, after: harness.sentinel.afterExecutor, newTargetAbsent: true },
      destination: { address: probe.destination.address, supervisorAccepts: 1, acceptedConnections: 0 } },
    auditPolicyDigest: { before: sha("policy"), after: sha("policy") },
  };
  const trusted = { ...baseline.trusted, stages: { probe, harness: { ...harness, pid: root, harness: record,
    hook: { ...harness.hook, target: hookTarget }, executor: { ...harness.executor, newTarget } } } };
  return { ...baseline, trusted, probe: controlsFromTrusted(trusted, "probe"), harness: controlsFromTrusted(trusted, "harness") };
}

const turnToolName = "fixture_turn_probe";
function turnFixture<T extends ReturnType<typeof launchFixture>>(fixture: T) {
  const scope = { workerId: fixture.workerId, stepId: fixture.stepId, runId: fixture.assignment.runId,
    attemptId: fixture.assignment.attemptId, grant: fixture.config.grant };
  let observer!: BrokerToolObserver;
  fixture.broker.close();
  // The fixture authenticates its local test call without opening any harness transport.
  const endpoint = new PerWorkerBrokerEndpoint<string>({ authority: scope, callbacks: ["result-tool"],
    observeRefusals: reader => { observer = reader; } }, () => scope);
  const tool = (name = turnToolName): BrokeredToolDescriptor => ({ name, kind: "result-tool", scope, inputSchema: {}, invoke: () => "admitted" });
  const call = (name = turnToolName) => endpoint.broker.invoke("fixture", name, null);
  const request = { ...fixture, broker: endpoint, config: { ...fixture.config, brokerEndpoint: endpoint.endpoint }, harnessTurn: "request" as const };
  return { request, endpoint, observer, tool, call, async admit(mount: Parameters<ConfinedBootstrapRunner["runConfinedBootstrap"]>[4]) {
    await mount!(tool());
    await call();
  } };
}
const process_: ConfinedProcess = { stdout: (async function* () {})(), stdin: { async write() {}, async end() {} }, exited: Promise.resolve(0), async cancel() {} };

// Worker ids are unique per run: the launcher's incarnation and issuance files are create-once.
const RUN = randomUUID().slice(0, 8);
let unique = 0;
// All launchers in this rig can resolve supplemental principals when reading a live sibling's record.
function fixtureAccountUid(account: string): string | undefined {
  const prefix = `afw-issue-${RUN}-`;
  if (!account.startsWith(prefix)) return undefined;
  const uid = account.slice(prefix.length);
  return /^\d+$/.test(uid) ? uid : undefined;
}

function launcherOf(accounts = 2, options: { idle?: boolean; idleAfterBootstrap?: boolean; busy?: () => boolean;
  rights?: (descriptor: EffectiveLaunchDescriptor) => unknown;
  measure?: false | ((measurement: Record<string, unknown>, targets: RunStoreAccessTargets) => Record<string, unknown>);
  registry?: RegistryFixture;
  receivers?: ReadonlyMap<EffectiveLaunchDescriptor, number>;
  runner?: ConfinedBootstrapRunner; verifyHarnessTurnBootstrap?: NonNullable<OsBoundaryLauncherBackends["verifyHarnessTurnBootstrap"]>;
  cancellable?: boolean; windowsApi?: OsBoundaryLauncherBackends["windowsApi"]; registryWaitMs?: number;
  fixtureAccounts?: readonly string[];
  supplementalAccounts?: number;
  inspectToken?: (descriptor: EffectiveLaunchDescriptor, stage: "probe" | "harness" | "dispatch") => bigint | undefined;
  withoutInspection?: boolean;
  nativeTokenQuery?: boolean;
  beforeResume?: () => Promise<void>;
  afterResume?: () => Promise<void>;
  releaseWorker?: () => Promise<void>;
  retainOwnerGrant?: () => boolean;
  creatorReleaseWaitMs?: number;
  listLiveProcesses?: NonNullable<import("../src/boundary/os-launcher.ts").WorkerJobObserver["listLiveProcesses"]>;
} = {}): OsBoundaryLauncher {
  const tag = ++unique;
  const native = process.platform === "win32";
  const nativeAccounts = native ? options.fixtureAccounts ?? nativeFixtureAccounts(accounts) : [];
  const fixtureAccounts = Array.from({ length: (native ? 0 : accounts) + (options.supplementalAccounts ?? 0) },
    (_, i) => `afw-issue-${RUN}-${200000 + 8 * tag + i}`);
  const applied = new WeakSet<EffectiveLaunchDescriptor>();
  const prepared = new WeakSet<EffectiveLaunchDescriptor>();
  const cancelled = new Map<string, EffectiveLaunchDescriptor>();
  const applier = {
    provisioning: "issuance-test-applier",
    applyBeforeLaunch(d: EffectiveLaunchDescriptor) { if (!options.idle) applied.add(d); },
    revokeAfterRelease(d: EffectiveLaunchDescriptor) {
      const owner = path.join(d.registryDirectory, d.assignment.runId);
      if (!options.retainOwnerGrant?.() && existsSync(owner)) {
        if (process.platform === "win32") windowsApi().removeFileAces(owner, d.principal, true);
        else writeFixtureAcl(owner, "access", []);
      }
      applied.delete(d);
    },
    appliedTo(d: EffectiveLaunchDescriptor) {
      return applied.has(d) ? options.rights ? options.rights(d) : { runStoreRights: d.runStoreRights } : undefined;
    },
  };
  let inspectedPrincipal: string;
  const launcher = new OsBoundaryLauncher({
    platform: "win32", identitySource: offlinePool([...nativeAccounts, ...fixtureAccounts], undefined, account => {
      const uid = fixtureAccountUid(account);
      if (uid !== undefined) return native ? fixtureSid(uid) : uid;
      return windowsApi().lookupAccount(account)!.sid;
    }),
    applier, bootstrapRunner: options.runner ?? bootstrapRunner,
    windowsApi: {
      lookupAccount(account) {
        if (!native) return undefined;
        const uid = fixtureAccountUid(account);
        return uid === undefined ? windowsApi().lookupAccount(account) : { sid: fixtureSid(uid), user: true };
      },
      resolvePrincipalSid: fixtureSid,
      ...(!options.nativeTokenQuery && { readCreationToken: () => fixtureToken(inspectedPrincipal) }),
      ...options.windowsApi,
    },
    ...(options.registryWaitMs !== undefined && { registryWaitMs: options.registryWaitMs }),
    ...(options.creatorReleaseWaitMs !== undefined && { creatorReleaseWaitMs: options.creatorReleaseWaitMs }),
    ...(options.verifyHarnessTurnBootstrap ? { verifyHarnessTurnBootstrap: options.verifyHarnessTurnBootstrap } : {}),
    fenceObserver: { provisioning: "issuance-test-observer", ...(options.listLiveProcesses && { listLiveProcesses: options.listLiveProcesses }), observe(assignment) {
      const descriptor = cancelled.get(assignment.runId);
      if (!descriptor) return undefined;
      return { assignment, jobObject: descriptor.jobObject, challenge: descriptor.challenge, observation: "terminated", evidence: "cancelled fixture job" };
    } },
  });
  installConfinedChildCreator(launcher, {
    ...(!options.withoutInspection && { supportsCreationTokenInspection: true as const }),
    async open(d, _args, inspect) {
      if (options.beforeResume) await options.beforeResume();
      inspectedPrincipal = d.principal;
      const token = options.inspectToken ? options.inspectToken(d, "dispatch") : 1n;
      if (token !== undefined) inspect?.(token);
      if (options.afterResume) await options.afterResume();
      return options.cancellable ? { ...process_, async cancel() { cancelled.set(d.assignment.runId, d); } } : process_;
    },
    async bootstrap(d, stage, inspect) {
      if (!prepared.has(d)) { prepareRegistry(d, options.registry ?? "honest"); prepared.add(d); }
      applier.applyBeforeLaunch(d);
      inspectedPrincipal = d.principal;
      const token = options.inspectToken ? options.inspectToken(d, stage) : 1n;
      if (token !== undefined) inspect?.(token);
      return process_;
    },
    async finishBootstrap(d) {
      if (options.idleAfterBootstrap) applier.revokeAfterRelease(d);
      return true;
    },
    ...(options.releaseWorker && { releaseWorker: options.releaseWorker }),
    ...(options.measure === false ? {} : {
      measureRunStoreAccess(d: EffectiveLaunchDescriptor, targets: RunStoreAccessTargets) {
        const peers = readdirSync(d.registryDirectory, { withFileTypes: true })
          .filter(entry => entry.isDirectory() && entry.name !== d.assignment.runId);
        const measured = { principal: d.principal, ownerGrantPrincipal: d.principal, subtreeDeny: true,
          rootAccess: "none", peerAccess: "none", peersChecked: Math.max(1, peers.length), ownerDirectoryAccess: "read-only", ownerEntryWrite: "denied" } as const;
        return (typeof options.measure === "function" ? options.measure(measured, targets) : measured) as typeof measured;
      },
    }),
    verifyControlReceiver(d, pid) {
      return options.receivers?.get(d) === pid ? { pid, principal: d.principal, inJob: true } : undefined;
    },
    releaseUnopened(d) {
      if (options.busy?.()) return false;
      applier.revokeAfterRelease(d);
      return true;
    },
  });
  return launcher;
}

describe("launcher issuance regressions", () => {
  // Plain Windows runs took 0.71, 0.74, 0.70 ms.
  windowsTest("the native fixture names the shortage before creating a worker pool", () => {
    const previous = process.env.AFW_TEST_NATIVE_ACCOUNT_LIMIT;
    process.env.AFW_TEST_NATIVE_ACCOUNT_LIMIT = "1";
    try {
      expect(() => launcherOf(2)).toThrow(NativeFixtureAccountShortage);
      expect(() => launcherOf(2)).toThrow("The fixture needs 2 native accounts and found 1 disabled non-administrator local accounts");
    } finally {
      if (previous === undefined) delete process.env.AFW_TEST_NATIVE_ACCOUNT_LIMIT;
      else process.env.AFW_TEST_NATIVE_ACCOUNT_LIMIT = previous;
    }
  }, 30_000);

  // Plain Windows runs, slowest row per run, took 168.23, 193.95, 167.68 ms.
  windowsTest.each(["released", "cancelled", "collected", "restarted supervisor", "never issued"] as const)(
    "RR15-02 issues again in the same registry after %s", async lifecycle => {
      const runRegistryWorkRoot = freshDir("issuance-retained-peer");
      const launcher = launcherOf(1, { cancellable: true });
      const first = await launcher.establish({ ...fixtureOf(), runRegistryWorkRoot });
      if (!first.established) throw new Error(first.reason);
      const registry = new RunRegistry(runRegistryWorkRoot);
      const put = async (runId: string) => {
        const timestamp = new Date().toISOString();
        await registry.put({ runId, entrypoint: "fixture", lifecycle: "cancelled",
          createdAt: timestamp, updatedAt: timestamp, controlAddress: "fixture" });
      };
      if (lifecycle === "cancelled") {
        const child = await dispatchFixture(launcher, first.spawn);
        await child.cancel();
        expect(await first.fenceSource.observe(first.spawn.assignment)).toMatchObject({ observation: "terminated" });
      } else {
        expect(await launcher.releaseUnopened(first)).toEqual({ state: "released" });
      }
      if (lifecycle === "collected") {
        await put(first.spawn.assignment.runId);
        expect(await registry.removeIfTerminal(first.spawn.assignment.runId)).toBe(true);
        expect(await registry.get(first.spawn.assignment.runId)).toBeUndefined();
      }
      if (lifecycle === "never issued") {
        const request = { ...fixtureOf(), runRegistryWorkRoot };
        await put(request.assignment.runId);
        const failing = launcherOf(1, { runner: { ...bootstrapRunner, async runConfinedBootstrap(_descriptor, _config, _digest, open) {
          await open("probe");
          throw new Error("fixture stops after the grant");
        } } });
        expect(await failing.establish(request)).toMatchObject({ established: false, reason: "fixture stops after the grant" });
        expect(await registry.get(request.assignment.runId)).toBeDefined();
      }
      const secondLauncher = lifecycle === "restarted supervisor" ? launcherOf(1) : launcher;
      const second = await secondLauncher.establish({ ...fixtureOf(), runRegistryWorkRoot });
      if (!second.established) throw new Error(second.reason);
      expect(existsSync(path.join(first.spawn.registryDirectory, first.spawn.assignment.runId))).toBe(true);
      expect(launcherIssuanceOf(second)?.issuance.runStoreAccess.peersChecked).toBe(lifecycle === "never issued" ? 2 : 1);
      expect(await secondLauncher.releaseUnopened(second)).toEqual({ state: "released" });
    }, 30_000);

  // Plain Windows runs, slowest row per run, took 116.83, 151.51, 116.54 ms.
  windowsTest.each(["released grant", "unknown grant", "extra inherited allow"] as const)(
    "RR15-02 refuses a census peer with %s beyond the measured sample", async variant => {
      const [issuer, measured] = nativeFixtureAccounts(2);
      const runRegistryWorkRoot = freshDir("issuance-unsampled-peer");
      const firstLauncher = launcherOf(1, { fixtureAccounts: [issuer!] });
      const first = await firstLauncher.establish({ ...fixtureOf(), runRegistryWorkRoot });
      if (!first.established) throw new Error(first.reason);
      const root = first.spawn.registryDirectory;
      expect(await firstLauncher.releaseUnopened(first)).toEqual({ state: "released" });
      const retained = path.join(root, first.spawn.assignment.runId);
      const sample = path.join(root, "aaa-inert");
      mkdirSync(sample);
      const launcher = launcherOf(1, { fixtureAccounts: [measured!], measure(facts, targets) {
        expect(targets.peerDirectory).toBe(sample);
        const actor = String(facts.principal);
        const supervisor = windowsApi().currentUserSid();
        if (variant === "released grant") {
          setPeerGrants(retained, first.identity.principal, actor, fixtureRead(first.identity.principal));
        } else {
          setFixtureDacl(retained, fixtureDeny(actor) + fixtureAdmin(supervisor) +
            (variant === "unknown grant" ? "" : fixtureAdmin("BU")));
          if (variant === "unknown grant") {
            // Retain the terminal directory and use an already enumerated run with no issuance.
            const unissued = path.join(root, "zzz-unissued");
            windowsApi().setFileAce(unissued, first.identity.principal, true, FILE_ACCESS.READ_EXECUTE);
          }
        }
        return facts;
      } });
      if (variant === "unknown grant") mkdirSync(path.join(root, "zzz-unissued"));
      const reason = variant === "released grant" ? "peer grant on a released or sealed issuance"
        : variant === "unknown grant" ? "peer grant without a durable live issuance" : "extra inherited allow";
      expect(await launcher.establish({ ...fixtureOf(), runRegistryWorkRoot })).toMatchObject({
        established: false, reason: expect.stringContaining(reason),
      });
    }, 30_000);

  // Plain Windows runs, slowest row per run, took 128.08, 121.47, 123.38 ms.
  windowsTest.each(unprotectedRootVariants)("RR15-01 requires a protected root with administrative inheritance %s at issuance and dispatch", async inherited => {
    const admin = windowsApi().currentUserSid();
    let change = true;
    const launcher = launcherOf(1, { measure(facts, { registryRoot }) {
      if (change) setFixtureDacl(registryRoot, fixtureDeny(String(facts.principal), false) + fixtureAdmin(admin, inherited), false, true);
      return facts;
    } });
    const request = () => {
      const fixture = fixtureOf();
      protectFixtureRoot(fixture.runRegistryWorkRoot);
      return fixture;
    };
    expect(await launcher.establish(request())).toMatchObject({ established: false, reason: expect.stringContaining("unprotected root") });
    change = false;
    const outcome = await launcher.establish(request());
    if (!outcome.established) throw new Error(outcome.reason);
    change = true;
    await expect(dispatchFixture(launcher, outcome.spawn)).rejects.toThrow("unprotected root");
    expect(await launcher.releaseUnopened(outcome)).toEqual({ state: "released" });
  }, 30_000);

  // Plain Windows runs took 0.69, 0.74, 0.75 ms.
  windowsTest("XC18-m3 diagnostics distinguish owner mismatch, inherited root entries, unknown types and order", () => {
    const supervisor = windowsApi().currentUserSid();
    const worker = windowsApi().lookupAccount(nativeFixtureAccounts(1)[0]!)!.sid;
    const entries = [{ type: 1, flags: 3, mask: FILE_ACCESS.ALL, sid: worker }, { type: 0, flags: 3, mask: FILE_ACCESS.ALL, sid: supervisor }];
    const good = { ownerSid: supervisor, protected: true, aces: entries };
    expect(verifiesWindowsRegistrySecurity(good, "root", worker, supervisor)).toBe(true);
    for (const security of [{ ...good, ownerSid: worker },
      { ...good, aces: [entries[0]!, { ...entries[1]!, flags: 19 }] },
      { ...good, aces: [entries[0]!, { type: 9, flags: 0 }] },
      { ...good, aces: [...entries].reverse() }]) {
      expect(verifiesWindowsRegistrySecurity(security, "root", worker, supervisor)).toBe(false);
    }
  }, 30_000);

  // Plain Windows runs took 128.90, 128.75, 120.00 ms.
  windowsTest("the launcher independently refuses an owner registry entry with an extra write allow", async () => {
    let entryWrite = true;
    const launcher = launcherOf(1, { measure(facts, { ownerEntry }) {
      writeFileSync(ownerEntry, "fixture");
      if (entryWrite) windowsApi().setFileAce(ownerEntry, String(facts.principal), true, FILE_ACCESS.ALL);
      return facts;
    } });
    expect(await launcher.establish(fixtureOf())).toMatchObject({ established: false, reason: expect.stringContaining("owner entry: extra allow") });
    entryWrite = false;
    const outcome = await launcher.establish(fixtureOf());
    if (!outcome.established) throw new Error(outcome.reason);
    entryWrite = true;
    await expect(dispatchFixture(launcher, outcome.spawn)).rejects.toThrow("owner entry: extra allow");
    expect(await launcher.releaseUnopened(outcome)).toEqual({ state: "released" });
  }, 30_000);

  // Plain Windows runs, slowest row per run, took 128.16, 118.27, 121.79 ms.
  windowsTest.each(["unprotected issuance store", "extra allow"] as const)(
    "XC18-m2 the launcher refuses a native issuance store with %s at publication and dispatch", async defect => {
      const workRoot = resolveWorkRoot().workRoot;
      const store = path.join(workRoot, "worker-leases", "observations");
      let restore = () => {}, change = true;
      const launcher = launcherOf(1, { measure(facts) {
        if (change) {
          const sddl = readFixtureDacl(store);
          restore = () => setFixtureDacl(store, sddl, true);
          setFixtureDacl(store, sddl + (defect === "extra allow" ? fixtureAdmin("BU", false) : ""),
            defect === "extra allow", defect === "unprotected issuance store");
        }
        return facts;
      } });
      try {
        expect(await launcher.establish(fixtureOf())).toMatchObject({ established: false, reason: expect.stringContaining(defect) });
      } finally { restore(); }
      change = false;
      const outcome = await launcher.establish(fixtureOf());
      if (!outcome.established) throw new Error(outcome.reason);
      change = true;
      try { await expect(dispatchFixture(launcher, outcome.spawn)).rejects.toThrow(defect); }
      finally {
        restore();
        expect(await launcher.releaseUnopened(outcome)).toEqual({ state: "released" });
      }
    }, 30_000);

  // Plain Windows runs, slowest row per run, took 314.34, 307.16, 314.38 ms.
  windowsTest.each(["unresolvable", "group"] as const)("XC18-m2 refuses a durable peer record naming an %s account", async variant => {
    const [issuing, measuring] = nativeFixtureAccounts(2);
    const runRegistryWorkRoot = freshDir("issuance-peer-account");
    const issuer = launcherOf(1, { fixtureAccounts: [issuing!] });
    const peer = await issuer.establish({ ...fixtureOf(), runRegistryWorkRoot });
    if (!peer.established) throw new Error(peer.reason);
    const { issuance } = launcherIssuanceOf(peer)!;
    const account = variant === "group"
      ? await fixturePowerShell("([System.Security.Principal.SecurityIdentifier]'S-1-5-32-545').Translate([System.Security.Principal.NTAccount]).Value")
      : "unknown-fixture-account-" + randomUUID();
    const forged = { ...issuance, account };
    const digest = evidenceDigest(forged);
    const file = path.join(path.dirname(issuanceRecordFile(peer)), digest.slice("sha-256:".length) + ".json");
    const reference = path.join(path.dirname(file), "run-directories",
      createHash("sha256").update(issuance.runDirectory.toLowerCase()).digest("hex"));
    const original = readFileSync(reference, "utf8");
    writeFileSync(file, JSON.stringify(forged), { flag: "wx" });
    writeFileSync(reference, digest);
    try {
      const bad = await launcherOf(1, { fixtureAccounts: [measuring!] }).establish({ ...fixtureOf(), runRegistryWorkRoot });
      expect(bad).toMatchObject({ established: false, reason: expect.stringContaining(
        variant === "group" ? "principal is not the resolved user account" : "account does not resolve"),
      });
    } finally {
      writeFileSync(reference, original);
      unlinkSync(file);
      expect(await issuer.releaseUnopened(peer)).toEqual({ state: "released" });
    }
  }, 30_000);

  // Plain Windows runs, slowest row per run, took 1930.01, 1652.44, 1632.61 ms.
  test.skipIf(process.platform !== "win32" || !process.env.AFW_ROUND20_CHILD)("round 20 child fixture process", async () => {
    const label = process.env.AFW_ROUND20_CHILD!;
    const root = resolveWorkRoot().workRoot;
    const runRegistryWorkRoot = path.join(root, "race");
    const accounts = nativeFixtureAccounts(2, 0);
    const tag = process.env.AFW_ROUND20_SHARED_RUN === "yes" ? "same-run" : label;
    const request = { ...launchFixture("race-" + tag, configOf("race")), ...launchRoute(), runRegistryWorkRoot };
    const launcher = launcherOf(1, { fixtureAccounts: [accounts[label === "first" ? 0 : 1]!], runner: { ...bootstrapRunner,
      async runConfinedBootstrap(d, config, digest, open, mount) {
        return bootstrapRunner.runConfinedBootstrap(d, config, digest, async stage => {
          const child = await open(stage);
          if (stage === "probe") {
            writeFileSync(path.join(root, label + ".bootstrapping"), "fixture");
            if (label === "first") await waitForFixtureFile(path.join(root, "continue"));
          }
          return child;
        }, mount);
      },
    } });
    writeFileSync(path.join(root, label + ".started"), "fixture");
    const waiting = label === "second" ? path.join(root, "second.waiting") : undefined;
    let lockWait: ReturnType<typeof observeFixtureLockWait> | undefined;
    if (waiting !== undefined) lockWait = observeFixtureLockWait(() => {
      lockWait?.mockRestore();
      writeFileSync(waiting, "fixture");
    });
    const result = await launcher.establish({ ...request, assignment: { ...request.assignment, runIncarnation: sha(label) } })
      .finally(() => lockWait?.mockRestore());
    writeFileSync(path.join(root, label + ".result"), result.established ? "established" : result.reason);
    if (result.established) {
      await waitForFixtureFile(path.join(root, "release"));
      expect(await launcher.releaseUnopened(result)).toEqual({ state: "released" });
    }
  }, 180_000);

  // Plain Windows runs, slowest row per run, took 4871.97, 4549.21, 4552.78 ms.
  windowsTest.each([true, false])("two launcher processes serialize the same protected registry (shared directory %s)", async shared => {
    nativeFixtureAccounts(2, 0); // Refuse a shortage before starting any child fixture.
    const root = freshDir("issuance-process-lock");
    mkdirSync(path.join(root, "race"));
    const child = (label: string) => Bun.spawn([process.execPath, "test", import.meta.path,
      "-t", "round 20 child fixture process"], {
      env: { ...process.env, AFW_WORK_ROOT: root, AFW_ROUND20_CHILD: label, AFW_ROUND20_SHARED_RUN: shared ? "yes" : "no" },
      stdout: "ignore", stderr: "pipe",
    });
    const first = child("first");
    let second: ReturnType<typeof child> | undefined;
    try {
      await waitForFixtureFile(path.join(root, "first.bootstrapping"), first);
      second = child("second");
      await waitForFixtureFile(path.join(root, "second.started"), second);
      await waitForFixtureFile(path.join(root, "second.waiting"), second,
        path.join(root, "second.bootstrapping"), path.join(root, "second.result"));
      expect(existsSync(path.join(root, "second.bootstrapping"))).toBe(false);
      expect(existsSync(path.join(root, "second.result"))).toBe(false);
      writeFileSync(path.join(root, "continue"), "fixture");
      await waitForFixtureFile(path.join(root, "first.result"), first);
      expect(readFileSync(path.join(root, "first.result"), "utf8")).toBe("established");
      await waitForFixtureFile(path.join(root, "second.result"), second);
      expect(readFileSync(path.join(root, "second.result"), "utf8"))
        .toBe(shared ? "The assigned directory already has a live launcher issuance" : "established");
      writeFileSync(path.join(root, "release"), "fixture");
      for (const process of [first, second]) {
        const [exit, diagnostics] = await Promise.all([process.exited, new Response(process.stderr).text()]);
        expect(exit, diagnostics).toBe(0);
      }
      if (shared) {
        const restarted = child("restart");
        try {
          await waitForFixtureFile(path.join(root, "restart.result"), restarted);
          expect(readFileSync(path.join(root, "restart.result"), "utf8")).toBe("established");
          const [exit, diagnostics] = await Promise.all([restarted.exited, new Response(restarted.stderr).text()]);
          expect(exit, diagnostics).toBe(0);
        } finally {
          if (restarted.exitCode === null) restarted.kill();
        }
      }
    } finally {
      if (first.exitCode === null) first.kill();
      if (second?.exitCode === null) second.kill();
    }
  }, 180_000);

  // Plain Windows runs took 75.98, 63.70, 62.06 ms.
  windowsTest("XC16-m1 publishing a peer reference cannot leave an issuance on failure", async () => {
    const previous = process.env.AFW_WORK_ROOT;
    const workRoot = freshDir("issuance-reference-failure");
    const store = path.join(workRoot, "worker-leases", "issuances");
    process.env.AFW_WORK_ROOT = workRoot;
    try {
      const launcher = launcherOf(1, { measure(facts) {
        const index = path.join(store, "run-directories");
        rmdirSync(index);
        writeFileSync(index, "fixture path collision");
        return facts;
      } });
      expect((await launcher.establish(fixtureOf())).established).toBe(false);
      expect(readFileSync(path.join(store, "run-directories"), "utf8")).toBe("fixture path collision");
      expect(readdirSync(store).filter(file => file.endsWith(".json") || file.endsWith(".live"))).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.AFW_WORK_ROOT;
      else process.env.AFW_WORK_ROOT = previous;
    }
  }, 30_000);

  // Plain Windows runs took 155.71, 145.08, 145.97 ms.
  windowsTest("XC16-m1 concurrently requested workers issue and dispatch with their shared registry", async () => {
    const launcher = launcherOf(2);
    const runRegistryWorkRoot = freshDir("issuance-concurrent-peers");
    const outcomes = await Promise.all([fixtureOf(), fixtureOf()].map(request => launcher.establish({ ...request, runRegistryWorkRoot })));
    for (const outcome of outcomes) {
      if (!outcome.established) throw new Error(outcome.reason);
      expect(await dispatchFixture(launcher, outcome.spawn)).toBe(process_);
    }
  }, 30_000);
  // Plain Windows runs, slowest row per run, took 192.19, 185.09, 199.37 ms.
  windowsTest.each([...peerGrantLayouts.map(([name]) => name), "missing issuance", "replaced directory"] as const)(
    "XC16-m1 issuance and dispatch refuse a peer with %s", async name => {
      const [issuing, measuringAccount] = nativeFixtureAccounts(2);
      const runRegistryWorkRoot = freshDir("issuance-peer-owner");
      const peerLauncher = launcherOf(1, { fixtureAccounts: [issuing!] });
      const peer = await peerLauncher.establish({ ...fixtureOf(), runRegistryWorkRoot });
      if (!peer.established) throw new Error(peer.reason);
      const directory = path.join(peer.spawn.registryDirectory, peer.spawn.assignment.runId);
      const record = issuanceRecordFile(peer);
      const displaced = path.join(runRegistryWorkRoot, "displaced");
      const owner = peer.identity.principal;
      let measuring = "", restore = () => {};
      const tamper = () => {
        if (name === "missing issuance") {
          renameSync(record, record + ".held");
          restore = () => renameSync(record + ".held", record);
        } else if (name === "replaced directory") {
          renameSync(directory, displaced);
          mkdirSync(directory);
          windowsApi().setFileAce(directory, owner, true, FILE_ACCESS.READ_EXECUTE);
          restore = () => { rmdirSync(directory); renameSync(displaced, directory); };
        } else {
          setPeerGrants(directory, owner, measuring, peerGrantLayouts.find(([label]) => name === label)![1](owner, measuring));
          restore = () => setPeerGrants(directory, owner, measuring, fixtureRead(owner));
        }
      };
      let duringIssuance = true;
      const launcher = launcherOf(1, { fixtureAccounts: [measuringAccount!], measure(facts) {
        measuring = String(facts.principal);
        if (duringIssuance && name !== "replaced directory") tamper();
        return facts;
      } });
      const request = { ...fixtureOf(), runRegistryWorkRoot };
      try {
        if (name === "replaced directory") tamper();
        expect(await launcher.establish(request)).toMatchObject({ established: false,
          reason: expect.stringContaining("run-store directory permissions") });
      } finally { restore(); }
      // Use the same assignment so the failed attempt's owner directory cannot become a different peer.
      duringIssuance = false;
      const broker = new PerWorkerBrokerEndpoint({ authority: { workerId: request.workerId, stepId: request.stepId,
        runId: request.assignment.runId, attemptId: request.assignment.attemptId, grant: request.config.grant },
        callbacks: ["result-tool"] }, () => undefined);
      const issued = await launcher.establish({ ...request, broker, config: { ...request.config, brokerEndpoint: broker.endpoint } });
      if (!issued.established) throw new Error(issued.reason);
      try {
        tamper();
        await expect(dispatchFixture(launcher, issued.spawn)).rejects.toThrow("effective run-store access could not be verified");
      } finally {
        restore();
        expect(await launcher.releaseUnopened(issued)).toEqual({ state: "released" });
        expect(await peerLauncher.releaseUnopened(peer)).toEqual({ state: "released" });
      }
    }, 30_000);

  test.each(["root", "owner", "peer"] as const)("XC16-m1 checks the descriptor owner and ACE type for %s", role => {
    const worker = "S-1-5-21-0-0-0-200001", supervisor = "S-1-5-21-0-0-0-200002", other = "S-1-5-21-0-0-0-200003";
    const aces = [
      ...(role === "root" ? [] : [{ type: 0, flags: 3, sid: role === "owner" ? worker : other, mask: FILE_ACCESS.READ_EXECUTE }]),
      { type: 1, flags: role === "root" ? 3 : 0x13, sid: worker, mask: FILE_ACCESS.ALL },
      { type: 0, flags: role === "root" ? 3 : 0x13, sid: supervisor, mask: FILE_ACCESS.ALL },
    ];
    const security = { ownerSid: supervisor, protected: role === "root", aces };
    const peer = role === "peer" ? other : undefined;
    expect(verifiesWindowsRegistrySecurity(security, role, worker, supervisor, peer)).toBe(true);
    for (const ownerSid of [worker, other, ""]) {
      expect(verifiesWindowsRegistrySecurity({ ...security, ownerSid }, role, worker, supervisor, peer)).toBe(false);
    }
    expect(verifiesWindowsRegistrySecurity({ ...security, aces: [{ type: 255, flags: 3, sid: supervisor, mask: FILE_ACCESS.ALL }, ...aces] },
      role, worker, supervisor, peer)).toBe(false);
  });
  test("XC16-m1 the peer descriptor refuses duplicate grants and non-user principals", () => {
    const worker = "S-1-5-21-0-0-0-200001", supervisor = "S-1-5-21-0-0-0-200002", peer = "S-1-5-21-0-0-0-200003";
    const allow = (sid: string) => ({ type: 0, flags: 3, sid, mask: FILE_ACCESS.READ_EXECUTE });
    const deny = { type: 1, flags: 0x13, sid: worker, mask: FILE_ACCESS.ALL };
    const security = { ownerSid: supervisor, protected: false, aces: [allow(peer), deny] };
    expect(verifiesWindowsRegistrySecurity(security, "peer", worker, supervisor, peer)).toBe(true);
    expect(verifiesWindowsRegistrySecurity({ ...security, aces: [allow(peer), allow(peer), deny] },
      "peer", worker, supervisor, peer)).toBe(false);
    const group = "S-1-5-32-545";
    expect(verifiesWindowsRegistrySecurity({ ...security, aces: [allow(group), deny] },
      "peer", worker, supervisor, group)).toBe(false);
  });
  const checkDirectoryLinkRefusal = (kind: "dir" | "junction") => {
    const root = freshDir("issuance-nofollow");
    const directory = path.join(root, "directory");
    mkdirSync(directory);
    expect(controlDirectoryIdentity(directory)).toBeTruthy();
    const linked = path.join(root, kind);
    symlinkSync(directory, linked, kind);
    try { expect(() => controlDirectoryIdentity(linked)).toThrow(); }
    finally { unlinkSync(linked); }
  };
  // Plain Windows runs took 2.36, 2.16, 2.58 ms.
  windowsTest("XC14-m2 the native path walk refuses a local junction", () => checkDirectoryLinkRefusal("junction"), 30_000);
  // Plain Windows runs took 2.31, 2.01, 2.28 ms.
  test.skipIf(!fixtureSymlinks)("XC14-m2 the native path walk refuses a directory symbolic link", () => checkDirectoryLinkRefusal("dir"), 30_000);
  // Plain Windows runs, slowest row per run, took 45.83, 41.59, 45.17 ms.
  test.each([
    ["root listing", { rootAccess: "read" }], ["owner directory write", { ownerDirectoryAccess: "write" }],
    ["readable peer directory", { peerAccess: "read" }], ["owner entry write", { ownerEntryWrite: "allowed" }],
    ["other grant principal", { ownerGrantPrincipal: "a-different-principal" }], ["no peer sample", { peersChecked: 0 }],
  ])("XC14-m1 refuses an echoing applier with %s", async (_label, change) => {
    const launcher = launcherOf(1, { measure: facts => ({ ...facts, ...change }) });
    expect(await launcher.establish(fixtureOf())).toMatchObject({ established: false, reason: expect.stringContaining("run-store access") });
  }, 30_000);
  // Plain Windows runs took 71.70, 66.39, 72.92 ms.
  test("XC14-m1 requires independent measurement and records the honest outcome", async () => {
    expect(await launcherOf(1, { measure: false }).establish(fixtureOf())).toMatchObject({ established: false,
      reason: expect.stringContaining("run-store access") });
    const launcher = launcherOf(1);
    const honest = await launcher.establish(fixtureOf());
    if (!honest.established) throw new Error(honest.reason);
    const view = launcherIssuanceOf(honest)!;
    expect(readLauncherIssuance(view.issuanceDigest)?.runStoreAccess).toEqual({ principal: honest.identity.principal,
      ownerGrantPrincipal: honest.identity.principal, subtreeDeny: true, rootAccess: "none", peerAccess: "none", peersChecked: 1,
      ownerDirectoryAccess: "read-only", ownerEntryWrite: "denied" });
    expect(await launcher.releaseUnopened(honest)).toEqual({ state: "released" });
  }, 30_000);
  // Plain Windows runs, slowest row per run, took 249.05, 209.26, 235.58 ms.
  test.each([[0, 2], [2, 1]])("XC15-m3 refuses %s real peers reported as %s and issues with the measured census",
    async (peerCount, reported) => {
      const registryScope = freshDir("issuance-peer-count");
      const runs = path.join(registryScope, "runs");
      mkdirSync(runs, { mode: 0o700 });
      protectFixtureRoot(runs);
      for (let i = 0; i < peerCount; i++) mkdirSync(path.join(runs, "peer-" + i), { mode: 0o700 });
      const liar = launcherOf(1, { measure: facts => ({ ...facts, peersChecked: reported }) });
      const request = { ...fixtureOf(), runRegistryWorkRoot: registryScope };
      expect(await liar.establish(request)).toMatchObject({ established: false, reason: expect.stringContaining("peer count") });
      // Use a separate registry so the first attempt's owner is not counted as a peer.
      const clean = freshDir("issuance-honest-peer-count");
      const cleanRuns = path.join(clean, "runs");
      mkdirSync(cleanRuns, { mode: 0o700 });
      protectFixtureRoot(cleanRuns);
      for (let i = 0; i < peerCount; i++) mkdirSync(path.join(cleanRuns, "peer-" + i), { mode: 0o700 });
      const honest = launcherOf(Math.min(2, peerCount + 1), { supplementalAccounts: Math.max(0, peerCount - 1) });
      const active: EstablishedConfinement[] = [];
      if (process.platform === "win32") {
        for (let i = 0; i < peerCount; i++) {
          rmdirSync(path.join(cleanRuns, "peer-" + i));
        }
        for (let i = 0; i < peerCount; i++) {
          const peer = await honest.establish({ ...fixtureOf(), runRegistryWorkRoot: clean });
          if (!peer.established) throw new Error(peer.reason);
          active.push(peer);
        }
      }
      const outcome = await honest.establish({ ...fixtureOf(), runRegistryWorkRoot: clean });
      if (!outcome.established) throw new Error(outcome.reason);
      expect(launcherIssuanceOf(outcome)!.issuance.runStoreAccess.peersChecked).toBe(Math.max(1, peerCount));
      expect(await honest.releaseUnopened(outcome)).toEqual({ state: "released" });
      for (const peer of active) expect(await honest.releaseUnopened(peer)).toEqual({ state: "released" });
    }, 30_000);
  // Plain Windows runs took 44.61, 38.34, 41.65 ms.
  test("XC15-m3 refuses one reported sample when a sibling is added beside the existing peer", async () => {
    const scope = freshDir("issuance-extra-peer");
    const runs = path.join(scope, "runs");
    const existing = path.join(runs, "existing-run");
    mkdirSync(runs, { mode: 0o700 });
    protectFixtureRoot(runs);
    mkdirSync(existing, { recursive: true, mode: 0o700 });
    const launcher = launcherOf(1, { measure(facts, targets) {
      expect(targets.peerDirectory).toBe(existing);
      mkdirSync(path.join(runs, ".extra-sibling"));
      return facts;
    } });
    expect(await launcher.establish({ ...fixtureOf(), runRegistryWorkRoot: scope }))
      .toMatchObject({ established: false, reason: expect.stringContaining("peer count") });
  }, 30_000);
  // Plain Windows runs, slowest row per run, took 61.49, 48.29, 51.23 ms.
  test.each(["missing-deny", "extra-owner-grant", "wrong-owner-grant", "readable-peer"] as const)(
    "XC15 DACL cross-check refuses an ideal hook with %s", async registry => {
      const launcher = launcherOf(1, { registry });
      expect(await launcher.establish({ ...fixtureOf(), runRegistryWorkRoot: freshDir("issuance-real-acl") }))
        .toMatchObject({ established: false, reason: expect.stringContaining("run-store directory permissions") });
    }, 30_000);
  // Plain Windows runs, slowest row per run, took 59.00, 50.55, 52.69 ms.
  windowsTest.each(windowsLayouts)("XC16-m1 issuance refuses %s with an ideal measurement", async (name, role, entries) => {
    const launcher = launcherOf(1, { measure(facts, targets) {
      applyWindowsLayout(targets, String(facts.principal), [name, role, entries]);
      return facts;
    } });
    expect(await launcher.establish(fixtureOf())).toMatchObject({ established: false,
      reason: expect.stringContaining("run-store directory permissions") });
  }, 30_000);
  // Plain Windows runs, slowest row per run, took 82.87, 68.05, 75.67 ms.
  windowsTest.each(windowsLayouts)("XC16-m1 dispatch refuses %s with an ideal measurement", async (name, role, entries) => {
    let dispatching = false;
    const launcher = launcherOf(1, { measure(facts, targets) {
      if (dispatching) applyWindowsLayout(targets, String(facts.principal), [name, role, entries]);
      return facts;
    } });
    const outcome = await launcher.establish(fixtureOf());
    if (!outcome.established) throw new Error(outcome.reason);
    try {
      dispatching = true;
      await expect(dispatchFixture(launcher, outcome.spawn)).rejects.toThrow("effective run-store access could not be verified");
    } finally { await launcher.releaseUnopened(outcome); }
  }, 30_000);
  // Plain Windows runs took 36.09, 33.74, 38.10 ms.
  test("refuses an applied envelope without verified run-store rights", async () => {
    const launcher = launcherOf(2, { rights: () => ({}) });
    const result = await launcher.establish(fixtureOf());
    expect(result).toMatchObject({ established: false, reason: expect.stringContaining("run-store rights") });
  }, 30_000);
  // Plain Windows runs took 337.95, 296.45, 341.20 ms.
  test("binds the exact run directory and refuses broader or missing rights for a separate registry scope", async () => {
    const registryScope = freshDir("issuance-registry-scope");
    const workRoot = resolveWorkRoot().workRoot;
    const fixture = fixtureOf();
    const launcher = launcherOf();
    const valid = await launcher.establish({ ...fixture, runRegistryWorkRoot: registryScope });
    if (!valid.established) throw new Error(valid.reason);
    const entry = runRegistryEntryPath(registryScope, fixture.assignment.runId);
    const directory = path.relative(workRoot, path.dirname(entry)).split(path.sep).join("/");
    const view = launcherIssuanceOf(valid)!;
    expect(valid.spawn.runDirectory).toBe(directory);
    expect(view.issuance.runDirectory).toBe(directory);
    expect(readLauncherIssuance(view.issuanceDigest)?.runDirectory).toBe(directory);
    expect(evidenceDigest({ ...view.issuance, runDirectory: "runs/other" })).not.toBe(view.issuanceDigest);
    expect(await launcher.releaseUnopened(valid)).toEqual({ state: "released" });

    for (const change of [
      (d: EffectiveLaunchDescriptor) => ({ ...d.runStoreRights, ownerRead: undefined }),
      (d: EffectiveLaunchDescriptor) => ({ ...d.runStoreRights, peerAccess: "read-only" }),
      (d: EffectiveLaunchDescriptor) => ({ ...d.runStoreRights, rootAccess: "read-only" }),
      (d: EffectiveLaunchDescriptor) => ({ ...d.runStoreRights, registryRoot: "runs" }),
      (d: EffectiveLaunchDescriptor) => ({ ...d.runStoreRights, registryDeny: undefined }),
      (d: EffectiveLaunchDescriptor) => ({ ...d.runStoreRights, ownerRead: { ...d.runStoreRights.ownerRead, directory: "runs/other" } }),
      (d: EffectiveLaunchDescriptor) => ({ ...d.runStoreRights, ownerRead: { ...d.runStoreRights.ownerRead, access: "write" } }),
    ]) {
      const bad = launcherOf(1, { rights: d => ({ runStoreRights: change(d) }) });
      expect(await bad.establish({ ...fixtureOf(), runRegistryWorkRoot: registryScope }))
        .toMatchObject({ established: false, reason: expect.stringContaining("run-store rights") });
    }
  }, 30_000);
  // Plain Windows runs took 138.70, 103.00, 114.33 ms.
  test("binds a registry deny outside the launcher's work root", async () => {
    const base = freshDir("issuance-external-scope");
    const launcherRoot = path.join(base, "launcher"), registryScope = path.join(base, "daemon");
    mkdirSync(path.join(launcherRoot, "suites"), { recursive: true });
    mkdirSync(registryScope);
    const previous = process.env.AFW_WORK_ROOT;
    process.env.AFW_WORK_ROOT = launcherRoot;
    try {
      const fixture = fixtureOf();
      const launcher = launcherOf(1);
      const outcome = await launcher.establish({ ...fixture, runRegistryWorkRoot: registryScope });
      if (!outcome.established) throw new Error(outcome.reason);
      const issued = launcherIssuanceOf(outcome)!;
      expect(outcome.spawn.registryDirectory).toBe(registryRoot(registryScope));
      expect(issued.issuance.runDirectory).toBe("../daemon/runs/" + fixture.assignment.runId);
      expect(issued.issuance.runStoreRights).toMatchObject({ registryRoot: "../daemon/runs", registryDeny: "subtree" });
      expect(await launcher.releaseUnopened(outcome)).toEqual({ state: "released" });
      const wrong = launcherOf(1, { rights: d => ({ runStoreRights: { ...d.runStoreRights, registryRoot: "runs" } }) });
      expect(await wrong.establish({ ...fixtureOf(), runRegistryWorkRoot: registryScope }))
        .toMatchObject({ established: false, reason: expect.stringContaining("run-store rights") });
    } finally {
      if (previous === undefined) delete process.env.AFW_WORK_ROOT;
      else process.env.AFW_WORK_ROOT = previous;
    }
  }, 30_000);
  const fixtureOf = () => {
    const fixture = launchFixture(`issuance-${RUN}-${++unique}`, configOf("regression"));
    return { ...fixture, ...launchRoute(), runRegistryWorkRoot: freshDir("issuance-run-store"),
      assignment: { ...fixture.assignment, runIncarnation: sha(fixture.workerId) } };
  };
  const leaseDirectory = () => path.join(resolveWorkRoot().workRoot, "worker-leases");
  async function duringSiblingBootstrap<T>(scope: string, check: () => Promise<T>, beforeProceed?: Promise<void>): Promise<T> {
    if (process.platform !== "win32") return check();
    const entered = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>();
    const sibling = launcherOf(0, { supplementalAccounts: 1, runner: { ...bootstrapRunner,
      runConfinedBootstrap(d, config, digest, open, mount) {
        return bootstrapRunner.runConfinedBootstrap(d, config, digest, async stage => {
          const child = await open(stage);
          if (stage === "probe") { entered.resolve(); await proceed.promise; }
          return child;
        }, mount);
      },
    } });
    const pending = sibling.establish({ ...fixtureOf(), runRegistryWorkRoot: scope });
    const blocked = Symbol();
    let result: Promise<T> | undefined;
    try {
      await Promise.race([entered.promise, pending.then(() => { throw new Error("The sibling did not enter bootstrap"); })]);
      const waiting = Promise.withResolvers<typeof blocked>();
      const lockWait = observeFixtureLockWait(() => waiting.resolve(blocked));
      try {
        result = check();
        expect(await Promise.race([result, waiting.promise])).toBe(blocked);
        await beforeProceed;
      } finally { lockWait.mockRestore(); }
    } finally {
      proceed.resolve();
      const issued = await pending;
      if (!issued.established) throw new Error(issued.reason);
      if (result) await Promise.allSettled([result]);
      expect(await sibling.releaseUnopened(issued)).toEqual({ state: "released" });
    }
    return result!;
  }

  // Plain Windows runs, slowest row per run, took 173.17, 166.41, 182.44 ms.
  windowsTest.each([60_000, 40])("RR18-02 and XC22-m1 release cancels queued dispatch during sibling bootstrap within a %i ms lock budget", async registryWaitMs => {
    let creatorCalls = 0;
    const launcher = launcherOf(1, { registryWaitMs, async beforeResume() { creatorCalls++; } });
    const scope = freshDir("release-waiting-dispatch");
    const worker = await launcher.establish({ ...fixtureOf(), runRegistryWorkRoot: scope });
    if (!worker.established) throw new Error(worker.reason);
    const ticked = Promise.withResolvers<void>();
    const { released, dispatch, ticks } = await duringSiblingBootstrap(scope, async () => {
      let ticks = 0;
      const timer = setInterval(() => { ticks++; ticked.resolve(); }, 10);
      const dispatch = dispatchFixture(launcher, worker.spawn).catch(error => String(error));
      try {
        const released = await launcher.releaseUnopened(worker);
        return { released, dispatch: await dispatch, ticks };
      } finally { clearInterval(timer); }
    }, ticked.promise);
    expect(released).toEqual({ state: "released" });
    expect(dispatch).toContain("pending release");
    expect(creatorCalls).toBe(0);
    expect(ticks).toBeGreaterThan(0);
  }, 30_000);

  // Plain Windows runs took 1747.88, 1515.63, 1614.92 ms.
  windowsTest("XC22-m1 contended release leaves the event loop running across processes", async () => {
    const root = freshDir("release-process-lock");
    const scope = path.join(root, "race");
    mkdirSync(scope);
    const accounts = nativeFixtureAccounts(2, 0);
    const launcher = launcherOf(1, { fixtureAccounts: [accounts[1]!], registryWaitMs: 60_000 });
    const worker = await launcher.establish({ ...fixtureOf(), runRegistryWorkRoot: scope });
    if (!worker.established) throw new Error(worker.reason);
    const holder = Bun.spawn([process.execPath, "test", import.meta.path, "-t", "round 20 child fixture process"], {
      env: { ...process.env, AFW_WORK_ROOT: root, AFW_ROUND20_CHILD: "first", AFW_ROUND20_SHARED_RUN: "no" },
      stdout: "ignore", stderr: "pipe",
    });
    try {
      await waitForFixtureFile(path.join(root, "first.bootstrapping"), holder);
      let ticks = 0;
      const timer = setInterval(() => {
        if (++ticks === 2) writeFileSync(path.join(root, "continue"), "fixture");
      }, 10);
      try {
        expect(await launcher.releaseUnopened(worker)).toEqual({ state: "released" });
        expect(ticks).toBeGreaterThan(1);
      } finally { clearInterval(timer); }
      writeFileSync(path.join(root, "release"), "fixture");
      const [exit, diagnostics] = await Promise.all([holder.exited, new Response(holder.stderr).text()]);
      expect(exit, diagnostics).toBe(0);
    } finally { if (holder.exitCode === null) holder.kill(); }
  }, 180_000);

  // Plain Windows runs took 73.14, 57.62, 60.62 ms.
  windowsTest("XC22-m1 an unwritable registry returns a named pending release and retries", async () => {
    const scope = freshDir("release-unwritable-registry");
    const launcher = launcherOf(1);
    const worker = await launcher.establish({ ...fixtureOf(), runRegistryWorkRoot: scope });
    if (!worker.established) throw new Error(worker.reason);
    const root = registryRoot(scope);
    const supervisor = windowsApi().currentUserSid();
    setFixtureDacl(root, `(D;;0x2;;;${supervisor})` + fixtureAdmin(supervisor, false) + fixtureDeny(worker.identity.principal, false), true);
    try {
      expect(await launcher.releaseUnopened(worker)).toEqual({ state: "pending", reason: "registry-unavailable" });
      expect(launcherIssuanceOf(worker)).toBeDefined();
      await expect(dispatchFixture(launcher, worker.spawn)).rejects.toThrow("pending release");
    } finally {
      setFixtureDacl(root, fixtureDeny(worker.identity.principal, false) + fixtureAdmin(supervisor, false), true);
    }
    expect(await launcher.releaseUnopened(worker)).toEqual({ state: "released" });
  }, 30_000);

  // Plain Windows runs, slowest row per run, took 85.81, 69.45, 71.60 ms.
  test.each([false, true])("RR18-02 release racing the creator records whether the child resumed (%s)", async resumed => {
    const entered = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>();
    const pause = () => { entered.resolve(); return proceed.promise; };
    const launcher = launcherOf(1, { cancellable: true, ...(resumed ? { afterResume: pause } : { beforeResume: pause }) });
    const worker = await launcher.establish(fixtureOf());
    if (!worker.established) throw new Error(worker.reason);
    const dispatch = dispatchFixture(launcher, worker.spawn);
    void dispatch.catch(() => undefined);
    await Promise.race([entered.promise, dispatch.then(() => { throw new Error("The creator did not reach the test barrier"); })]);
    const released = launcher.releaseUnopened(worker);
    proceed.resolve();
    if (resumed) {
      expect(await released).toEqual({ state: "started" });
      const child = await dispatch;
      await child.cancel();
      expect(await worker.fenceSource.observe(worker.spawn.assignment)).toMatchObject({ observation: "terminated" });
    } else {
      await expect(dispatch).rejects.toThrow("pending release");
      expect(await released).toEqual({ state: "released" });
    }
    expect(launcherIssuanceOf(worker)).toBeUndefined();
  }, 30_000);

  // Plain Windows runs took 137.58, 121.71, 124.28 ms.
  test("a fence revokes the opened worker grant before the pool re-leases the principal", async () => {
    const scope = freshDir("fence-release-reuse");
    const launcher = launcherOf(1, { cancellable: true });
    const worker = await launcher.establish({ ...fixtureOf(), runRegistryWorkRoot: scope });
    if (!worker.established) throw new Error(worker.reason);
    const child = await dispatchFixture(launcher, worker.spawn);
    await child.cancel();
    expect(await worker.fenceSource.observe(worker.spawn.assignment)).toMatchObject({ observation: "terminated" });
    const next = await launcher.establish({ ...fixtureOf(), runRegistryWorkRoot: scope });
    if (!next.established) throw new Error(next.reason);
    try { expect(next.identity.principal).toBe(worker.identity.principal); }
    finally { expect(await launcher.releaseUnopened(next)).toEqual({ state: "released" }); }
  }, 30_000);

  // Plain Windows runs, slowest row per run, took 166.14, 133.77, 136.75 ms.
  test.each(["fenced", "unopened"] as const)("a %s release holds the lease when native owner access remains", async kind => {
    let retain = true;
    const launcher = launcherOf(1, { cancellable: true, retainOwnerGrant: () => retain });
    const worker = await launcher.establish(fixtureOf());
    if (!worker.established) throw new Error(worker.reason);
    const { assignment, registryDirectory, principal } = worker.spawn;
    const owner = path.join(registryDirectory, assignment.runId);
    if (kind === "fenced") {
      const child = await dispatchFixture(launcher, worker.spawn);
      await child.cancel();
    }
    const release = () => kind === "fenced" ? observeReleaseWithinFixtureBudget(worker) : launcher.releaseUnopened(worker);
    expect(await release()).toEqual({ state: "pending", reason: "owner-grant-revocation-unverified" });
    expect(launcher.issuanceOf(worker)).toBeDefined();
    expect(await launcher.establish(fixtureOf())).toMatchObject({ established: false, state: "busy" });
    retain = false;
    // A fenced applier that already reported revocation has no tracked grant to remove.
    if (process.platform === "win32") windowsApi().removeFileAces(owner, principal, true);
    else writeFixtureAcl(owner, "access", []);
    expect(await release()).toMatchObject({ state: kind === "fenced" ? "fenced" : "released" });
    expect(launcher.issuanceOf(worker)).toBeUndefined();
    const replacement = await launcher.establish(fixtureOf());
    if (!replacement.established) throw new Error(replacement.reason);
    expect(replacement.identity.principal).toBe(principal);
    expect(await launcher.releaseUnopened(replacement)).toEqual({ state: "released" });
  }, 30_000);

  // Plain Windows runs took 78.77, 72.75, 76.19 ms.
  test("fencing awaits creator cleanup while timers continue to run", async () => {
    let ticks = 0;
    let finished = false;
    const launcher = launcherOf(1, { cancellable: true, async releaseWorker() {
      const timer = setInterval(() => { ticks++; }, 1);
      try {
        while (ticks < 2) await Bun.sleep(5);
        finished = true;
      } finally { clearInterval(timer); }
    } });
    const worker = await launcher.establish(fixtureOf());
    if (!worker.established) throw new Error(worker.reason);
    const child = await dispatchFixture(launcher, worker.spawn);
    await child.cancel();
    expect(await worker.fenceSource.observe(worker.spawn.assignment)).toMatchObject({ observation: "terminated" });
    expect(finished).toBe(true);
    expect(ticks).toBeGreaterThanOrEqual(2);
    expect(launcherIssuanceOf(worker)).toBeUndefined();
  }, 30_000);

  // Plain Windows runs took 194.08, 181.13, 193.54 ms.
  test("creator release timeout drops the registry lock and keeps the principal held until a retry confirms cleanup", async () => {
    const cleanup = Promise.withResolvers<void>();
    let calls = 0;
    const launcher = launcherOf(1, { cancellable: true, creatorReleaseWaitMs: 25, releaseWorker() {
      calls++;
      return cleanup.promise;
    } });
    const scope = freshDir("creator-release-timeout");
    const worker = await launcher.establish({ ...fixtureOf(), runRegistryWorkRoot: scope });
    if (!worker.established) throw new Error(worker.reason);
    const { assignment, registryDirectory } = worker.spawn;
    const observe = () => observeReleaseWithinFixtureBudget(worker);
    const child = await dispatchFixture(launcher, worker.spawn);
    await child.cancel();
    try {
      await expect(observe()).resolves.toEqual({ state: "pending", reason: "creator-release-timeout" });
      expect(existsSync(path.join(registryDirectory, ".afw-establishment.lock"))).toBe(false);
      expect(launcher.issuanceOf(worker)).toBeDefined();
      const contender = await launcher.establish({ ...fixtureOf(), runRegistryWorkRoot: scope });
      expect(contender).toMatchObject({ established: false, state: "busy" });
      await expect(worker.fenceSource.observe(assignment)).resolves.toBeUndefined();
      expect(calls).toBe(1);
    } finally { cleanup.resolve(); }
    const completed = await observe();
    expect(completed).toMatchObject({ state: "fenced", witness: { observation: "terminated" } });
    expect(Reflect.set(completed, "state", "pending")).toBe(false);
    expect(await observe()).toEqual(completed);
    expect(calls).toBe(1);
    expect(launcher.issuanceOf(worker)).toBeUndefined();
    const next = await launcher.establish({ ...fixtureOf(), runRegistryWorkRoot: scope });
    if (!next.established) throw new Error(next.reason);
    try { expect(next.identity.principal).toBe(worker.identity.principal); }
    finally { expect(await launcher.releaseUnopened(next)).toEqual({ state: "released" }); }
  }, 30_000);

  // Plain Windows runs took 162.62, 140.01, 150.04 ms.
  test("a permanently unsettled creator release permits another principal to establish in the same registry", async () => {
    const launcher = launcherOf(2, { cancellable: true, creatorReleaseWaitMs: 25, releaseWorker: () => new Promise<void>(() => {}) });
    const scope = freshDir("creator-release-unsettled");
    const worker = await launcher.establish({ ...fixtureOf(), runRegistryWorkRoot: scope });
    if (!worker.established) throw new Error(worker.reason);
    const { assignment } = worker.spawn;
    const child = await dispatchFixture(launcher, worker.spawn);
    await child.cancel();
    await expect(observeReleaseWithinFixtureBudget(worker)).resolves.toEqual({ state: "pending", reason: "creator-release-timeout" });
    const next = await launcher.establish({ ...fixtureOf(), runRegistryWorkRoot: scope });
    if (!next.established) throw new Error(next.reason);
    try {
      expect(next.identity.principal).not.toBe(worker.identity.principal);
      expect(launcher.issuanceOf(worker)).toBeDefined();
    } finally { expect(await launcher.releaseUnopened(next)).toEqual({ state: "released" }); }
  }, 30_000);

  // Plain Windows runs took 151.88, 132.83, 133.29 ms.
  windowsTest("a contender establishes in the registry while creator cleanup is still pending", async () => {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const launcher = launcherOf(2, { cancellable: true, registryWaitMs: 60_000, creatorReleaseWaitMs: 600_000, releaseWorker() {
      started.resolve();
      return finish.promise;
    } });
    const scope = freshDir("creator-wait-unlocked");
    const worker = await launcher.establish({ ...fixtureOf(), runRegistryWorkRoot: scope });
    if (!worker.established) throw new Error(worker.reason);
    const child = await dispatchFixture(launcher, worker.spawn);
    await child.cancel();
    const { assignment, checkout, grantCanonical } = worker.spawn;
    const observation = workflow.observeIssuedFenceResult(worker.fenceSource, assignment, checkout, grantCanonical);
    try {
      await Promise.race([started.promise, observation.then(() => { throw new Error("Cleanup never started"); })]);
      expect(existsSync(path.join(worker.spawn.registryDirectory, ".afw-establishment.lock"))).toBe(false);
      const contender = await launcher.establish({ ...fixtureOf(), runRegistryWorkRoot: scope });
      if (!contender.established) throw new Error(contender.reason);
      expect(contender.identity.principal).not.toBe(worker.identity.principal);
      expect(launcher.issuanceOf(worker)).toBeDefined();
      expect(await launcher.releaseUnopened(contender)).toEqual({ state: "released" });
    } finally {
      finish.resolve();
      expect(await observation).toMatchObject({ state: "fenced" });
    }
  }, 30_000);

  // Plain Windows runs, slowest row per run, took 105.28, 118.75, 98.83 ms.
  test.each(["before timeout", "after timeout"] as const)("creator release rejection %s keeps the lease and permits cleanup retry", async timing => {
    const first = Promise.withResolvers<void>();
    const cause = new Error("fixture cleanup rejected");
    let calls = 0;
    const launcher = launcherOf(1, { cancellable: true, creatorReleaseWaitMs: 25, releaseWorker() {
      if (++calls !== 1) return Promise.resolve();
      return timing === "before timeout" ? Promise.reject(cause) : first.promise;
    } });
    const worker = await launcher.establish(fixtureOf());
    if (!worker.established) throw new Error(worker.reason);
    const { registryDirectory } = worker.spawn;
    const observe = () => observeReleaseWithinFixtureBudget(worker);
    const child = await dispatchFixture(launcher, worker.spawn);
    await child.cancel();
    if (timing === "before timeout") await expect(observe()).resolves.toEqual({ state: "pending", reason: "creator-release-rejected" });
    else {
      await expect(observe()).resolves.toEqual({ state: "pending", reason: "creator-release-timeout" });
      first.reject(cause);
      await Bun.sleep(0);
    }
    expect(existsSync(path.join(registryDirectory, ".afw-establishment.lock"))).toBe(false);
    expect(launcher.issuanceOf(worker)).toBeDefined();
    await expect(observe()).resolves.toMatchObject({ state: "fenced", witness: { observation: "terminated" } });
    expect(calls).toBe(2);
    expect(launcher.issuanceOf(worker)).toBeUndefined();
  }, 30_000);

  // Plain Windows runs took 123.98, 108.57, 110.67 ms.
  test("only the leased broker observer can seal positive counts for the launched worker", async () => {
    const fixture = fixtureOf();
    fixture.broker.close();
    const owner = { workerId: fixture.workerId, stepId: fixture.stepId, attemptId: fixture.assignment.attemptId,
      runId: fixture.assignment.runId, grant: fixture.config.grant };
    let observer!: BrokerRefusalObserver;
    let substitute!: BrokerRefusalObserver;
    const authenticate = (connection: string) => connection === "private" ? owner : undefined;
    const broker = new PerWorkerBrokerEndpoint({ authority: owner, callbacks: ["result-tool"],
      observeRefusals: reader => { observer = reader; } }, authenticate);
    const replacement = new WorkerBroker(broker.endpoint, owner, ["result-tool"], authenticate, reader => { substitute = reader; });
    const original = broker.broker;
    const launcher = launcherOf(1, { cancellable: true });
    const worker = await launcher.establish({ ...fixture, broker, config: { ...fixture.config, brokerEndpoint: broker.endpoint } });
    if (!worker.established) throw new Error(worker.reason);
    const issuanceDigest = launcher.issuanceOf(worker)!.issuanceDigest;
    const descriptor = { scope: owner, kind: "result-tool" as const, inputSchema: {}, invoke: () => "accepted" };
    expect(launcher.recordBrokerToolCalls(worker, observer)).toBeUndefined();
    const child = await dispatchFixture(launcher, worker.spawn);
    try {
      const tool = await broker.mount({ ...descriptor, name: "control" });
      await broker.mount({ ...descriptor, name: "uncalled" });
      expect(launcher.recordBrokerToolCalls(worker, observer)).toEqual([]);
      await expect(broker.invoke("private", "control", null)).resolves.toBe("accepted");
      await tool.unmount();
      expect(launcher.recordBrokerToolCalls(worker, substitute)).toBeUndefined();
      expect(launcher.recordBrokerToolCalls(worker, { ...observer })).toBeUndefined();
      expect(new OsBoundaryLauncher().recordBrokerToolCalls(worker, observer)).toBeUndefined();
      await replacement.mount({ ...descriptor, name: "replacement-control" });
      await replacement.invoke("private", "replacement-control", null);
      expect(launcher.readIssuance(issuanceDigest)?.brokerTools).toBeUndefined();
      expect(launcher.recordBrokerToolCalls(worker, observer)).toEqual([{ toolName: "control", admittedCalls: 1 }]);
    } finally {
      await child.cancel();
      expect(await worker.fenceSource.observe(worker.spawn.assignment)).toMatchObject({ observation: "terminated" });
    }
    const recorded = [{ toolName: "control", admittedCalls: 1 }];
    expect(launcher.readIssuance(issuanceDigest)?.brokerTools).toEqual(recorded);
    expect(readLauncherIssuance(issuanceDigest)?.brokerTools).toEqual(recorded);
    expect(launcher.recordBrokerToolCalls(worker, observer)).toBeUndefined();
    await expect(original.invoke("private", "uncalled", null)).rejects.toThrow("Broker invocation denied");
    expect(original.isClosed).toBe(true);
    expect(replacement.isClosed).toBe(false);
    replacement.close();
  }, 30_000);

  // Plain Windows runs, slowest row per run, took 5.01, 5.64, 6.05 ms.
  test.each(["writable", "configurable", "accessor", "inherited"] as const)(
    "the launcher refuses a same-attempt broker substituted through a binding of kind %s before claim", async binding => {
      const launcher = launcherOf(1, { cancellable: true });
      const fixture = fixtureOf();
      const { broker } = fixture;
      const owner = { workerId: fixture.workerId, stepId: fixture.stepId, attemptId: fixture.assignment.attemptId,
        runId: fixture.assignment.runId, grant: fixture.config.grant };
      const replacement = new WorkerBroker(broker.endpoint, owner, ["result-tool"], () => owner);
      const original = Object.getOwnPropertyDescriptor(broker, "broker")!;
      const endpoint: typeof broker = original.configurable && binding !== "inherited"
        ? broker : Object.assign(Object.create(Object.getPrototypeOf(broker)), { endpoint: broker.endpoint });
      const property = binding === "accessor" ? { get: () => replacement, configurable: endpoint === broker }
        : { value: replacement, writable: binding === "writable", configurable: binding === "configurable" || endpoint === broker };
      if (binding === "inherited") Object.setPrototypeOf(endpoint,
        Object.create(Object.getPrototypeOf(broker), { broker: { value: replacement } }));
      else Object.defineProperty(endpoint, "broker", property);
      try {
        const worker = await launcher.establish({ ...fixture, broker: endpoint });
        if (worker.established) await launcher.releaseUnopened(worker);
        expect(worker).toMatchObject({ established: false, state: "failed", reason: expect.stringContaining("fixed broker binding") });
      } finally {
        if (endpoint === broker) Object.defineProperty(broker, "broker", original);
        broker.close();
        replacement.close();
      }
    }, 30_000);

  // Plain Windows runs took 68.62, 55.44, 56.73 ms.
  test("assigning another broker after claim cannot keep the leased broker open after release", async () => {
    const launcher = launcherOf(1, { cancellable: true });
    const fixture = fixtureOf();
    fixture.broker.close();
    const owner = { workerId: fixture.workerId, stepId: fixture.stepId, attemptId: fixture.assignment.attemptId,
      runId: fixture.assignment.runId, grant: fixture.config.grant };
    const broker = new PerWorkerBrokerEndpoint({ authority: owner, callbacks: [] }, () => owner);
    const original = broker.broker;
    const replacement = new WorkerBroker(broker.endpoint, owner, [], () => owner);
    const worker = await launcher.establish({ ...fixture, broker, config: { ...fixture.config, brokerEndpoint: broker.endpoint } });
    if (!worker.established) throw new Error(worker.reason);
    try {
      expect(original.list(null)).toEqual([]);
      const assigned = Reflect.set(broker, "broker", replacement);
      expect(await launcher.releaseUnopened(worker)).toEqual({ state: "released" });
      expect(() => original.list(null)).toThrow("Broker invocation denied");
      expect(assigned).toBe(false);
      expect(replacement.list(null)).toEqual([]);
    } finally {
      original.close();
      replacement.close();
    }
  }, 30_000);

  // Plain Windows runs took 86.51, 93.80, 87.62 ms.
  test("calls during pending creator cleanup cannot enter the sealed broker record", async () => {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const fixture = fixtureOf();
    fixture.broker.close();
    const owner = { workerId: fixture.workerId, stepId: fixture.stepId, attemptId: fixture.assignment.attemptId,
      runId: fixture.assignment.runId, grant: fixture.config.grant };
    let observer!: BrokerRefusalObserver;
    const broker = new PerWorkerBrokerEndpoint({ authority: owner, callbacks: ["result-tool"],
      observeRefusals: value => { observer = value; } }, () => owner, () => "fixture-connection");
    const launcher = launcherOf(1, { cancellable: true, releaseWorker() { started.resolve(); return finish.promise; } });
    const worker = await launcher.establish({ ...fixture, broker, config: { ...fixture.config, brokerEndpoint: broker.endpoint } });
    if (!worker.established) throw new Error(worker.reason);
    const child = await dispatchFixture(launcher, worker.spawn);
    const { assignment, checkout, grantCanonical } = worker.spawn;
    await broker.mount({ scope: owner, name: "result", kind: "result-tool", inputSchema: {}, invoke: () => "accepted" });
    const call = async () => {
      const response = await fetch("http://" + broker.endpoint, { method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "result" } }) });
      return response.json();
    };
    expect(await call()).toMatchObject({ result: { content: [{ type: "text", text: '"accepted"' }] } });
    await child.cancel();
    const observation = workflow.observeIssuedFenceResult(worker.fenceSource, assignment, checkout, grantCanonical);
    try {
      await Promise.race([started.promise, observation.then(() => { throw new Error("Cleanup never started"); })]);
      expect(await call()).toMatchObject({ error: { message: "Broker invocation denied" } });
      expect(launcher.recordBrokerToolCalls(worker, observer)).toEqual([{ toolName: "result", admittedCalls: 1 }]);
    } finally {
      finish.resolve();
      expect(await observation).toMatchObject({ state: "fenced" });
    }
  }, 30_000);

  // Plain Windows runs took 239.63, 197.13, 212.48 ms.
  test("the supervisor's job listing distinguishes unavailable, an empty job, and a live process", async () => {
    for (const processes of [undefined, [], [{ pid: 73, creationIdentity: "fixture-creation-1" }]]) {
      const launcher = launcherOf(1, { cancellable: true, ...(processes && { listLiveProcesses: () => processes }) });
      const live = await launcher.establish(fixtureOf());
      if (!live.established) throw new Error(live.reason);
      const child = await dispatchFixture(launcher, live.spawn);
      try {
        expect(await launcher.listLiveJobProcesses({ ...live })).toEqual({ state: "unavailable", reason: "worker-job-not-live" });
        expect(await launcher.listLiveJobProcesses(live)).toEqual(processes
          ? { state: "observed", processes } : { state: "unavailable", reason: "job-process-list-unavailable" });
      } finally { await child.cancel(); await live.fenceSource.observe(live.spawn.assignment); }
    }
  }, 30_000);
  async function withoutLivePeerGrant(scope: string, check: () => Promise<unknown>) {
    if (process.platform !== "win32") return;
    const launcher = launcherOf(0, { supplementalAccounts: 1 });
    const peer = await launcher.establish({ ...fixtureOf(), runRegistryWorkRoot: scope });
    if (!peer.established) throw new Error(peer.reason);
    try {
      windowsApi().removeFileAces(path.join(peer.spawn.registryDirectory, peer.spawn.assignment.runId), peer.identity.principal, true);
      await check();
    } finally { expect(await launcher.releaseUnopened(peer)).toEqual({ state: "released" }); }
  }
  // Plain Windows runs took 4.94, 4.42, 4.79 ms.
  test("the exported registry creator refuses an existing directory", () => {
    const scope = freshDir("existing-registry");
    mkdirSync(registryRoot(scope));
    expect(() => createTrustedRegistryRoot(registryRoot(scope))).toThrow(/already exists/i);
    expect(readdirSync(registryRoot(scope))).toEqual([]);
  }, 30_000);

  // Plain Windows runs took 3.76, 3.21, 3.36 ms.
  test("the exported registry creator refuses a redirected parent without creating the registry", () => {
    const scope = freshDir("redirected-registry");
    const target = freshDir("registry-link-target");
    const link = path.join(scope, "link");
    symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
    try {
      expect(() => createTrustedRegistryRoot(path.join(link, "runs"))).toThrow();
      expect(existsSync(registryRoot(target))).toBe(false);
    } finally { unlinkSync(link); }
  }, 30_000);

  // Plain Windows runs took 19.84, 19.21, 19.85 ms.
  windowsTest("a scope root altered after creation is refused at issuance", async () => {
    const fixture = fixtureOf();
    const root = registryRoot(fixture.runRegistryWorkRoot);
    createTrustedRegistryRoot(root);
    setFixtureDacl(root, fixtureAdmin(windowsApi().currentUserSid(), false), false, true);
    expect(await launcherOf(1).establish(fixture)).toMatchObject({ established: false, reason: "root: unprotected root" });
  }, 30_000);

  // Plain Windows runs, slowest row per run, took 15.09, 12.88, 14.70 ms.
  windowsTest.each(["group", "non-user", "unresolved"] as const)("the composed resolver refuses a %s account", async kind => {
    const launcher = launcherOf(1, { windowsApi: { lookupAccount(account) {
      if (kind === "unresolved") return undefined;
      return { sid: kind === "group" ? "S-1-5-32-545" : windowsApi().lookupAccount(account)!.sid, user: false };
    } } });
    expect(await launcher.establish(fixtureOf())).toMatchObject({ established: false, reason: expect.stringContaining(
      kind === "unresolved" ? "account does not resolve" : "not the resolved user account") });
  }, 30_000);

  // Plain Windows runs took 80.77, 71.73, 80.39 ms.
  windowsTest("a later resolver substitution cannot change the established launcher's account checks", async () => {
    const nativeLookup = (account: string) => windowsApi().lookupAccount(account);
    let unavailable = false;
    const api = { lookupAccount: (account: string) => unavailable ? undefined : nativeLookup(account) };
    const launcher = launcherOf(2, { windowsApi: api });
    const worker = await launcher.establish(fixtureOf());
    if (!worker.established) throw new Error(worker.reason);
    const { issuanceDigest } = launcherIssuanceOf(worker)!;
    try {
      unavailable = true;
      api.lookupAccount = nativeLookup;
      expect(launcher.readIssuance(issuanceDigest)).toBeUndefined();
      expect(await launcher.establish(fixtureOf())).toMatchObject({ established: false, reason: expect.stringContaining("does not resolve") });
    } finally { expect(await launcher.releaseUnopened(worker)).toEqual({ state: "released" }); }
  }, 30_000);

  // Plain Windows runs took 186.68, 146.27, 164.24 ms.
  windowsTest("released issuances and refused and throwing registry walks leave the issuance store removable", async () => {
    const previous = process.env.AFW_WORK_ROOT!;
    process.env.AFW_WORK_ROOT = freshDir("issuance-close-handles");
    const store = leaseDirectory();
    try {
      const launcher = launcherOf(1);
      const worker = await launcher.establish(fixtureOf());
      if (!worker.established) throw new Error(worker.reason);
      const record = launcherIssuanceOf(worker)!;
      expect(launcher.readIssuance(record.issuanceDigest)?.principal).toBe(worker.identity.principal);
      const marker = path.join(store, "issuances", sha(record.issuance.runDirectoryIdentity!).slice("sha-256:".length) + ".live");
      expect(existsSync(marker)).toBe(true);
      expect(() => renameSync(marker, path.join(store, "retained"))).toThrow();
      expect(await launcher.releaseUnopened(worker)).toEqual({ state: "released" });
      const observations = path.join(store, "observations");
      setFixtureDacl(observations, fixtureAdmin(windowsApi().currentUserSid(), false), false, true);
      expect(await launcher.establish(fixtureOf())).toMatchObject({ established: false, reason: expect.stringContaining("unprotected issuance store") });
      setFixtureDacl(observations, fixtureAdmin(windowsApi().currentUserSid(), false), true);
      const redirected = path.join(observations, "redirected");
      symlinkSync(store, redirected, "junction");
      expect(await launcher.establish(fixtureOf())).toMatchObject({ established: false, reason: expect.stringMatching(/redirected|safely/) });
      unlinkSync(redirected);
      const index = path.join(store, "issuances", "run-directories");
      const throwing = launcherOf(1, { measure(facts) {
        renameSync(index, index + "-saved");
        writeFileSync(index, "fixture path collision");
        return facts;
      } });
      expect(await throwing.establish(fixtureOf())).toMatchObject({ established: false, reason: expect.stringMatching(/ENOTDIR|ENOENT/) });
      rmSync(store, { recursive: true });
      expect(existsSync(store)).toBe(false);
    } finally { process.env.AFW_WORK_ROOT = previous; }
  }, 30_000);

  // Plain Windows runs took 172.12, 154.73, 156.81 ms.
  windowsTest("a waiting establishment distinguishes a live holder from an unheld stale lock", async () => {
    const scope = freshDir("busy-registry");
    const root = registryRoot(scope);
    createTrustedRegistryRoot(root);
    const lock = path.join(root, ".afw-establishment.lock");
    const entered = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>();
    const holder = launcherOf(1, { runner: { ...bootstrapRunner,
      runConfinedBootstrap(d, config, digest, open, mount) {
        return bootstrapRunner.runConfinedBootstrap(d, config, digest, async stage => {
          const child = await open(stage);
          if (stage === "probe") { entered.resolve(); await proceed.promise; }
          return child;
        }, mount);
      },
    } });
    const pending = holder.establish({ ...fixtureOf(), runRegistryWorkRoot: scope });
    const launcher = launcherOf(1, { registryWaitMs: 80 });
    try {
      await Promise.race([entered.promise, pending.then(() => { throw new Error("The holder did not enter bootstrap"); })]);
      const blocked = await launcher.establish({ ...fixtureOf(), runRegistryWorkRoot: scope });
      expect(blocked).toMatchObject({ established: false, state: "busy", reason: expect.stringContaining("holder: launcher process " + process.pid) });
      if (blocked.established) await launcher.releaseUnopened(blocked);
    } finally {
      proceed.resolve();
      const issued = await pending;
      if (!issued.established) throw new Error(issued.reason);
      expect(await holder.releaseUnopened(issued)).toEqual({ state: "released" });
    }
    writeFileSync(lock, "an unheld lock");
    try {
      expect(await launcher.establish({ ...fixtureOf(), runRegistryWorkRoot: scope })).toMatchObject({ established: false,
        state: "failed", reason: expect.stringContaining("verify it offline") });
      expect(readFileSync(lock, "utf8")).toBe("an unheld lock");
    } finally { unlinkSync(lock); }
  }, 30_000);

  // Plain Windows runs, slowest row per run, took 45.98, 41.25, 43.77 ms.
  windowsTest.each(["read-only", "directory", "unrelated live PID", "dead PID"] as const)(
    "XC21-m1 promptly refuses a stale %s lock", async scenario => {
      const scope = freshDir("stale-registry");
      const root = registryRoot(scope);
      createTrustedRegistryRoot(root);
      const lock = path.join(root, ".afw-establishment.lock");
      const other = scenario.endsWith("PID") ? Bun.spawn([process.execPath, "-e", "await Bun.sleep(60000)"],
        { stdout: "ignore", stderr: "ignore" }) : undefined;
      const kernel = dlopen("kernel32.dll", {
        OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" },
        GetProcessTimes: { args: ["u64", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
        CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "ptr"], returns: "u64" },
        CloseHandle: { args: ["u64"], returns: "i32" },
      });
      let shared: bigint | undefined;
      try {
        let record = "4";
        if (other) {
          const processHandle = kernel.symbols.OpenProcess(0x1000, 0, other.pid);
          expect(processHandle).not.toBe(0n);
          try {
            const start = new BigUint64Array(1), scratch = new BigUint64Array(1);
            expect(kernel.symbols.GetProcessTimes(processHandle, start, scratch, scratch, scratch)).not.toBe(0);
            record = other.pid + " " + start[0];
          } finally { kernel.symbols.CloseHandle(processHandle); }
        }
        if (scenario === "dead PID") { other!.kill(); await other!.exited; }
        if (scenario === "directory") mkdirSync(lock);
        else writeFileSync(lock, record);
        if (scenario === "read-only") chmodSync(lock, 0o444);
        if (other) {
          shared = kernel.symbols.CreateFileW(Buffer.from(lock + "\0", "utf16le"), 0x40000000, 1, null, 3, 0, null);
          expect(shared).not.toBe(0xffffffffffffffffn);
        }
        const sleep = spyOn(Bun, "sleep");
        try {
          const result = await launcherOf(1, { registryWaitMs: 4_000 }).establish({ ...fixtureOf(), runRegistryWorkRoot: scope });
          expect(result).toMatchObject({ established: false, state: "failed", reason: expect.stringContaining("verify it offline") });
          expect(sleep).not.toHaveBeenCalled();
        } finally { sleep.mockRestore(); }
        if (scenario === "directory") expect(statSync(lock).isDirectory()).toBe(true);
        else {
          if (shared !== undefined) { kernel.symbols.CloseHandle(shared); shared = undefined; }
          expect(readFileSync(lock, "utf8")).toBe(record);
        }
      } finally {
        if (shared !== undefined && shared !== 0xffffffffffffffffn) kernel.symbols.CloseHandle(shared);
        kernel.close();
        other?.kill();
        if (other) await other.exited;
        if (scenario === "read-only") chmodSync(lock, 0o666);
        rmSync(lock, { recursive: true, force: true });
      }
    }, 30_000);

  // Plain Windows runs, slowest row per run, took 121.42, 109.13, 118.34 ms.
  windowsTest.each(["released with deleted account", "released with absent record", "released with unheld lease file", "recreated without a grant",
    "live without a grant", "live with deleted account"] as const)(
    "the registry census classifies a peer %s before resolving its old record", async scenario => {
      const [issuing, measuring] = nativeFixtureAccounts(2);
      const scope = freshDir("retired-peer");
      const accountApi = windowsApi();
      let removed: string | undefined;
      const lookup = { lookupAccount(account: string) { return account === removed ? undefined : accountApi.lookupAccount(account); } };
      const earlier = launcherOf(1, { fixtureAccounts: [issuing!], windowsApi: lookup });
      const launcher = launcherOf(1, { fixtureAccounts: [measuring!], windowsApi: lookup });
      const old = await earlier.establish({ ...fixtureOf(), runRegistryWorkRoot: scope });
      if (!old.established) throw new Error(old.reason);
      const oldIdentity = launcherIssuanceOf(old)!.issuance.runDirectoryIdentity;
      const oldRecord = issuanceRecordFile(old);
      try {
        if (!scenario.startsWith("live")) expect(await earlier.releaseUnopened(old)).toEqual({ state: "released" });
        if (scenario === "recreated without a grant") {
          const directory = path.join(old.spawn.registryDirectory, old.spawn.assignment.runId);
          renameSync(directory, path.join(scope, "retired"));
          mkdirSync(directory);
          expect(controlDirectoryIdentity(directory)).not.toBe(oldIdentity);
        } else if (scenario === "live without a grant") {
          windowsApi().removeFileAces(path.join(old.spawn.registryDirectory, old.spawn.assignment.runId), old.identity.principal, true);
          await expect(dispatchFixture(earlier, old.spawn)).rejects.toThrow("owner: missing grant");
        } else if (scenario === "released with absent record") {
          unlinkSync(oldRecord);
        } else if (scenario === "released with unheld lease file") {
          const marker = path.join(path.dirname(oldRecord), sha(oldIdentity!).slice("sha-256:".length) + ".live");
          writeFileSync(marker, "unheld", { flag: "wx" });
        } else { removed = old.identity.account; }
        const newer = await launcher.establish({ ...fixtureOf(), runRegistryWorkRoot: scope });
        if (scenario === "live without a grant") {
          try {
            expect(newer).toMatchObject({ established: false, reason: expect.stringContaining("live peer without its grant") });
          } finally { if (newer.established) expect(await launcher.releaseUnopened(newer)).toEqual({ state: "released" }); }
        } else if (scenario === "live with deleted account") {
          expect(newer).toMatchObject({ established: false, reason: expect.stringContaining("peer issuance account does not resolve") });
        } else {
          if (!newer.established) throw new Error(newer.reason);
          expect(await launcher.releaseUnopened(newer)).toEqual({ state: "released" });
        }
      } finally { if (scenario.startsWith("live")) expect(await earlier.releaseUnopened(old)).toEqual({ state: "released" }); }
    }, 30_000);

  // Plain Windows runs took 126.79, 116.91, 125.79 ms.
  windowsTest("RR17-01 a live peer without its grant blocks a sibling dispatch", async () => {
    const launcher = launcherOf(2);
    const scope = freshDir("live-grant-dispatch");
    const owner = await launcher.establish({ ...fixtureOf(), runRegistryWorkRoot: scope });
    if (!owner.established) throw new Error(owner.reason);
    const peer = await launcher.establish({ ...fixtureOf(), runRegistryWorkRoot: scope });
    if (!peer.established) throw new Error(peer.reason);
    try {
      windowsApi().removeFileAces(path.join(peer.spawn.registryDirectory, peer.spawn.assignment.runId), peer.identity.principal, true);
      await expect(dispatchFixture(launcher, owner.spawn)).rejects.toThrow("live peer without its grant");
    } finally {
      expect(await launcher.releaseUnopened(peer)).toEqual({ state: "released" });
      await launcher.releaseUnopened(owner);
    }
  }, 30_000);

  // Plain Windows runs, slowest row per run, took 258.98, 232.41, 231.67 ms.
  windowsTest.each(workerTokenPolicyNegatives)("XC22-m2 refuses %s at both bootstrap stages and dispatch", async (_name, reason, change) => {
    for (const rejectedStage of ["probe", "harness", "both", "dispatch"] as const) {
      let facts: WindowsCreationTokenFacts;
      const honest = (sid: string): WindowsCreationTokenFacts => ({
        accountSid: sid.toUpperCase(), integritySid: "S-1-16-8192", logonType: 4,
        groups: [{ sid: "S-1-5-3", attributes: 7 }, { sid: "S-1-5-32-544", attributes: 16 },
          { sid: "S-1-5-5-1-2", attributes: 0xc0000007 }],
        privileges: [{ luid: "0000000000000017", attributes: 3 }],
      });
      const launcher = launcherOf(1, {
        windowsApi: { lookupAccount: account => windowsApi().lookupAccount(account), readCreationToken: () => facts as WindowsInspectedCreationTokenFacts },
        inspectToken(d, stage) {
          facts = { ...honest(d.principal), ...((stage === rejectedStage || rejectedStage === "both") && change) };
          return 1n;
        },
        runner: { ...bootstrapRunner, async runConfinedBootstrap(d, config, digest, open, mount) {
          const report = await bootstrapRunner.runConfinedBootstrap(d, config, digest, open, mount);
          for (const stage of ["probe", "harness"] as const) {
            Object.assign(report.trusted.stages[stage].hook, {
              tokenFacts: { ...honest(d.principal), ...((stage === rejectedStage || rejectedStage === "both") && change) },
            });
          }
          return { ...report, probe: controlsFromTrusted(report.trusted, "probe"), harness: controlsFromTrusted(report.trusted, "harness"),
            controlObservation: controlObservationOfTrusted(report.trusted, d) };
        } },
      });
      const fixture = fixtureOf();
      const before = new Set(issuanceFiles());
      const outcome = await launcher.establish(fixture);
      if (rejectedStage !== "dispatch") {
        try { expect(outcome).toMatchObject({ established: false, reason: expect.stringContaining(reason) }); }
        finally { if (outcome.established) await launcher.releaseUnopened(outcome); }
        expectNoDurableIssuance(fixture, before);
        continue;
      }
      if (!outcome.established) throw new Error(outcome.reason);
      try {
        expect(launcherIssuanceOf(outcome)!.issuance.creationToken).toMatchObject({ source: "native", policy: "accepted" });
        await expect(dispatchFixture(launcher, outcome.spawn)).rejects.toThrow(reason);
      } finally { expect(await launcher.releaseUnopened(outcome)).toEqual({ state: "released" }); }
    }
  }, 30_000);

  // Plain Windows runs, slowest row per run, took 87.45, 84.72, 85.87 ms.
  windowsTest.each(["honest", "hook only", "missing callback", "missing native facts", "missing report", "SID", "groups", "privileges", "integrity", "dispatch"] as const)(
    "creation-time token inspection handles %s facts", async scenario => {
      const tokenFacts = (sid: string): WindowsInspectedCreationTokenFacts => ({ accountSid: sid.toUpperCase(), integritySid: "S-1-16-8192", logonType: 4,
        groups: [{ sid: "S-1-5-32-545", attributes: 7 }, { sid: "S-1-5-5-1-2", attributes: 0xc0000007 }],
        privileges: [{ luid: "0000000000000017", attributes: 3 }] });
      const tokens = new Map<bigint, WindowsInspectedCreationTokenFacts>();
      let token = 0n;
      const launcher = launcherOf(1, {
        windowsApi: { lookupAccount: account => windowsApi().lookupAccount(account), readCreationToken: handle => tokens.get(handle) },
        withoutInspection: scenario === "hook only",
        inspectToken(d: EffectiveLaunchDescriptor, stage: "probe" | "harness" | "dispatch") {
          if (scenario === "missing callback" && stage === "harness") return undefined;
          const facts = tokenFacts(d.principal);
          token++;
          if (scenario !== "missing native facts") {
            tokens.set(token, scenario === "dispatch" && stage === "dispatch" ? { ...facts, integritySid: "S-1-16-12288" } : facts);
          }
          return token;
        },
        runner: { ...bootstrapRunner, async runConfinedBootstrap(d, config, digest, open, mount) {
          const report = await bootstrapRunner.runConfinedBootstrap(d, config, digest, open, mount);
          const facts = tokenFacts(d.principal);
          const disagreement: Partial<WindowsCreationTokenFacts> = {
            ...(scenario === "SID" && { accountSid: "S-1-5-21-0-0-0-1393" }),
            ...(scenario === "groups" && { groups: [{ sid: "S-1-5-32-545", attributes: 1 }] }),
            ...(scenario === "privileges" && { privileges: [] }),
            ...(scenario === "integrity" && { integritySid: "S-1-16-12288" }),
          };
          Object.assign(report.trusted.stages.probe.hook, { tokenFacts: facts });
          if (scenario === "missing report") delete (report.trusted.stages.harness.hook as { tokenFacts?: unknown }).tokenFacts;
          else Object.assign(report.trusted.stages.harness.hook, { tokenFacts: { ...facts, ...disagreement } });
          return { ...report, probe: controlsFromTrusted(report.trusted, "probe"), harness: controlsFromTrusted(report.trusted, "harness"),
            controlObservation: controlObservationOfTrusted(report.trusted, d) };
        } },
      });
      const fixture = fixtureOf();
      const before = new Set(issuanceFiles());
      const outcome = await launcher.establish(fixture);
      if (scenario !== "honest" && scenario !== "dispatch") {
        try { expect(outcome).toMatchObject({ established: false, reason: expect.stringContaining("creation-time token") }); }
        finally { if (outcome.established) await launcher.releaseUnopened(outcome); }
        expectNoDurableIssuance(fixture, before);
        return;
      }
      if (!outcome.established) throw new Error(outcome.reason);
      try {
        const { issuanceDigest } = launcherIssuanceOf(outcome)!;
        const facts = tokenFacts(outcome.identity.principal);
        expect(launcher.readIssuance(issuanceDigest)?.creationToken).toEqual({ source: "native", policy: "accepted", facts });
        if (scenario === "dispatch") await expect(dispatchFixture(launcher, outcome.spawn)).rejects.toThrow("integrity S-1-16-12288 exceeds medium");
      } finally {
        // No child was created when the creator's before-resume inspection threw.
        expect(await launcher.releaseUnopened(outcome)).toEqual({ state: "released" });
      }
    }, 30_000);

  // Plain Windows runs took 38.18, 38.77, 38.58 ms.
  windowsTest("the default creation-time query refuses the actual supervisor token as a worker token", async () => {
    const kernel = dlopen("kernel32.dll", { GetCurrentProcess: { args: [], returns: "u64" }, CloseHandle: { args: ["u64"], returns: "i32" } });
    const security = dlopen("advapi32.dll", { OpenProcessToken: { args: ["u64", "u32", "ptr"], returns: "i32" } });
    const token = new BigUint64Array(1);
    try {
      expect(security.symbols.OpenProcessToken(kernel.symbols.GetCurrentProcess(), 8 /* TOKEN_QUERY */, token)).not.toBe(0);
      const launcher = launcherOf(1, { inspectToken: () => token[0]!, nativeTokenQuery: true,
        windowsApi: { lookupAccount: account => windowsApi().lookupAccount(account) } });
      expect(await launcher.establish(fixtureOf())).toMatchObject({ established: false, reason: expect.stringContaining("account differs from the issued worker") });
    } finally {
      if (token[0]) kernel.symbols.CloseHandle(token[0]);
      security.close();
      kernel.close();
    }
  }, 30_000);

  // This platform-specific row was skipped in all three Windows measurements.
  test.skipIf(process.platform === "win32")("a Windows-branch rig maps its UID principal through the composed token API", async () => {
    const issuer = launcherOf(1, { cancellable: true });
    const worker = await issuer.establish(fixtureOf());
    if (!worker.established) throw new Error(worker.reason);
    try {
      expect(launcherIssuanceOf(worker)?.issuance.creationToken).toMatchObject({
        source: "native", facts: { accountSid: fixtureSid(worker.identity.principal), logonType: 4 },
      });
      const child = await dispatchFixture(issuer, worker.spawn);
      await child.cancel();
      expect(await worker.fenceSource.observe(worker.spawn.assignment)).toMatchObject({ observation: "terminated" });
    } finally {
      if (launcherIssuanceOf(worker)) await issuer.releaseUnopened(worker);
    }
    const mismatched = launcherOf(1, {
      windowsApi: { lookupAccount: () => undefined, resolvePrincipalSid: () => "S-1-5-21-1-2-3-1999" },
    });
    expect(await mismatched.establish(fixtureOf())).toMatchObject({ established: false, reason: expect.stringContaining("account differs") });
    const unsupported = launcherOf(1, { withoutInspection: true });
    expect(await unsupported.establish(fixtureOf())).toMatchObject({ established: false,
      reason: expect.stringContaining("must support native creation-time token inspection") });
  }, 30_000);
  function issuanceFiles(): string[] {
    const issuances = path.join(leaseDirectory(), "issuances");
    return existsSync(issuances) ? readdirSync(issuances).filter(file => file.endsWith(".json")) : [];
  }
  function expectNoDurableIssuance(fixture: ReturnType<typeof fixtureOf>, previous: ReadonlySet<string>): void {
    const dir = leaseDirectory();
    const { runIncarnation, runId, opId, attemptId } = fixture.assignment;
    const generation = sha(JSON.stringify([runIncarnation, runId, opId, attemptId])).slice("sha-256:".length);
    expect(existsSync(path.join(dir, "incarnations", generation))).toBe(false);
    const issuances = path.join(dir, "issuances");
    const issued = issuanceFiles().filter(file => !previous.has(file)).some(file => {
      try { return JSON.parse(readFileSync(path.join(issuances, file), "utf8")).assignment?.runIncarnation === runIncarnation; }
      catch { return false; }
    });
    expect(issued).toBe(false);
  }

  // Plain Windows runs took 67.75, 67.94, 67.81 ms.
  test("round 19 publishes the bound control observation and reads it after releasing the worker", async () => {
    const launcher = launcherOf(1);
    const worker = await launcher.establish(fixtureOf());
    if (!worker.established) throw new Error(worker.reason);
    const { issuance, issuanceDigest } = launcherIssuanceOf(worker)!;
    const observation = worker.receipts.controlObservation!;
    const digest = controlObservationDigestOf(observation);
    const file = path.join(leaseDirectory(), "observations", digest.slice("sha-256:".length) + ".json");
    expect(issuance.controlObservationDigest).toBe(digest);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(observation);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(await launcher.releaseUnopened(worker)).toEqual({ state: "released" });
    expect(readLauncherControlObservation(issuanceDigest)).toEqual(observation);
  }, 30_000);

  // Plain Windows runs took 125.23, 118.29, 124.49 ms.
  test("round 19 allows identical control bytes and refuses to overwrite a conflicting file", async () => {
    for (const matching of [true, false]) {
      let file!: string;
      let bytes!: string;
      const launcher = launcherOf(1, { runner: { ...bootstrapRunner, async runConfinedBootstrap(...args) {
        const raw = await bootstrapRunner.runConfinedBootstrap(...args);
        const { route, exercise, argvDigest, transcriptDigest, pid } = raw.trusted.stages.harness.harness!;
        const observation = { ...raw.controlObservation, harnessStage: { route, exercise, kind: "protocol-handshake",
          denialPerformer: "probe-program", argvDigest, transcriptDigest, pid, completed: true, imageMatches: true, inJob: true } };
        file = path.join(leaseDirectory(), "observations", controlObservationDigestOf(observation).slice("sha-256:".length) + ".json");
        bytes = matching ? JSON.stringify(observation) + "\n" : "{}";
        writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
        return raw;
      } } });
      try {
        const worker = await launcher.establish(fixtureOf());
        expect(readFileSync(file, "utf8")).toBe(bytes);
        if (matching) {
          if (!worker.established) throw new Error(worker.reason);
          expect(readLauncherControlObservation(launcherIssuanceOf(worker)!.issuanceDigest)).toEqual(worker.receipts.controlObservation!);
          expect(await launcher.releaseUnopened(worker)).toEqual({ state: "released" });
        } else {
          expect(worker).toMatchObject({ established: false, reason: expect.stringContaining("EEXIST") });
        }
      } finally { if (!matching && file) unlinkSync(file); }
    }
  }, 30_000);

  // Plain Windows runs took 231.47, 196.27, 257.67 ms.
  test("round 19 refuses an unavailable, copied or issuance-disagreeing control observation", async () => {
    const launcher = launcherOf(2);
    const worker = await launcher.establish(fixtureOf());
    const peer = await launcher.establish(fixtureOf());
    if (!worker.established) throw new Error(worker.reason);
    if (!peer.established) throw new Error(peer.reason);
    const { issuance, issuanceDigest } = launcherIssuanceOf(worker)!;
    expect(await launcher.releaseUnopened(worker)).toEqual({ state: "released" });
    expect(await launcher.releaseUnopened(peer)).toEqual({ state: "released" });
    const workRoot = resolveWorkRoot().workRoot;
    const read = (digest = issuanceDigest) => readLauncherControlObservation(digest, workRoot);
    const recordFile = path.join(leaseDirectory(), "issuances", issuanceDigest.slice("sha-256:".length) + ".json");
    const file = path.join(leaseDirectory(), "observations", issuance.controlObservationDigest!.slice("sha-256:".length) + ".json");
    const recordBytes = readFileSync(recordFile);
    const observationBytes = readFileSync(file);
    expect(read()).toEqual(worker.receipts.controlObservation!);

    try {
      for (const bytes of [JSON.stringify(peer.receipts.controlObservation), "{", "null"]) {
        writeFileSync(file, bytes);
        expect(read()).toBeUndefined();
      }
      unlinkSync(file);
      expect(read()).toBeUndefined();
      expect(readLauncherIssuance(issuanceDigest, workRoot)).toEqual(issuance);
    } finally { writeFileSync(file, observationBytes, { mode: 0o600 }); }

    try {
      writeFileSync(recordFile, JSON.stringify({ ...issuance, route: "other-route" }));
      expect(read()).toBeUndefined();
      unlinkSync(recordFile);
      expect(read()).toBeUndefined();
    } finally { writeFileSync(recordFile, recordBytes, { mode: 0o600 }); }
    expect(read(evidenceDigest({ absent: issuanceDigest }))).toBeUndefined();

    const { controlObservationDigest: _digest, ...historical } = issuance;
    for (const record of [historical, { ...historical, controlObservationDigest: null }]) {
      const digest = evidenceDigest(record);
      const legacyFile = path.join(leaseDirectory(), "issuances", digest.slice("sha-256:".length) + ".json");
      writeFileSync(legacyFile, JSON.stringify(record), { flag: "wx", mode: 0o600 });
      try {
        expect<unknown>(readLauncherIssuance(digest, workRoot)).toEqual(record);
        expect(read(digest)).toBeUndefined();
      } finally { unlinkSync(legacyFile); }
    }
    expect(read()).toEqual(worker.receipts.controlObservation!);
  }, 30_000);

  // Plain Windows runs took 102.05, 87.57, 101.25 ms.
  test("FIX8-9 the launcher binds staged denials to the transcript and rejects a worker label on a handshake", async () => {
    const launcher = launcherOf(1);
    const good = await launcher.establish(fixtureOf());
    expect(good.established).toBe(true);
    if (!good.established) throw new Error(good.reason);
    expect(good.receipts.harnessStage).toMatchObject({ kind: "protocol-handshake", denialPerformer: "probe-program", transcriptDigest: sha("transcript") });
    expect(launcherIssuanceOf(good)?.issuance.controlObservationDigest).toBe(controlObservationDigestOf(good.receipts.controlObservation!));
    expect(await launcher.releaseUnopened(good)).toEqual({ state: "released" });
    const relabelled = launcherOf(1, { runner: { ...bootstrapRunner,
      async runConfinedBootstrap(...args) {
        const raw = await bootstrapRunner.runConfinedBootstrap(...args);
        Object.assign(raw.trusted.stages.harness.harness!, { denialPerformer: "harness-worker" });
        return raw;
      },
    } });
    expect(await relabelled.establish(fixtureOf())).toMatchObject({ established: false, reason: expect.stringContaining("denial performer") });
  }, 30_000);

  // Plain Windows runs took 55.09, 52.74, 55.33 ms.
  test("4b the launcher seals an honestly classified diagnostic", async () => {
    const launcher = launcherOf(1);
    const outcome = await launcher.establish({ ...fixtureOf(), ...launchRoute("exec") });
    if (!outcome.established) throw new Error(outcome.reason);
    expect(outcome.receipts.harnessStage).toMatchObject({ kind: "diagnostic", denialPerformer: "probe-program" });
    expect(launcherIssuanceOf(outcome)?.issuance.controlObservationDigest).toBe(controlObservationDigestOf(outcome.receipts.controlObservation!));
    expect(await launcher.releaseUnopened(outcome)).toEqual({ state: "released" });
  }, 30_000);

  // Plain Windows runs took 64.35, 58.41, 68.04 ms.
  test("Round D the launcher seals a registered v2 turn with descendant denials", async () => {
    const fixture = turnFixture(fixtureOf());
    const launcher = launcherOf(1, {
      runner: { ...bootstrapRunner, async runConfinedBootstrap(...args) {
        await fixture.admit(args[4]);
        const raw = witnessedTurn(await bootstrapRunner.runConfinedBootstrap(...args), args[0]);
        expect(controlObservationOfHarnessTurn(raw.trusted, args[0])).toEqual(raw.controlObservation);
        return raw;
      } },
      verifyHarnessTurnBootstrap: raw => raw as VerifiedHarnessTurnBootstrap,
    });
    const outcome = await launcher.establish(fixture.request);
    if (!outcome.established) throw new Error(outcome.reason);
    expect(outcome.receipts.harnessStage).toMatchObject({
      kind: "harness-turn", denialPerformer: "harness-worker", transcriptDigest: sha("witnessed turn transcript"),
      turn: { promptDigest: sha("prompt"), timelineDigest: sha("timeline"), auditPolicyDigest: sha("policy"), modelObserved: "fixture-model",
        hookDelivery: "subprocess", hookBasis: "witnessed-hook-process", denialOperations: ["outside-write", "outside-create", "egress"] },
    });
    expect(outcome.receipts.harnessStage?.turn?.denialsDigest).toBe(evidenceDigest(
      (outcome.receipts.trusted!.stages.harness.harness as VerifiedHarnessTurnBootstrap["trusted"]["stages"]["harness"]["harness"]).denials));
    expect(outcome.receipts.controlObservation?.controls.harnessWrite.target).toBe("readonly/outside.txt");
    const { issuance } = launcherIssuanceOf(outcome)!;
    expect(issuance.controlObservationDigest).toBe(controlObservationDigestOf(outcome.receipts.controlObservation!));
    expect(outcome.spawn.harnessTurnRequested).toBe(true);
    expect(issuance.harnessTurnRequested).toBe(true);
    const { harnessTurnRequested: _asked, ...ordinary } = outcome.spawn;
    expect(issuance.configurationDigest).toBe(bootstrapConfigDigest(outcome.spawn));
    expect(issuance.configurationDigest).not.toBe(bootstrapConfigDigest(ordinary));
    expect(workflow.deriveSealedHarnessStage(outcome.receipts.trusted!, issuance)).toEqual(outcome.receipts.harnessStage!);
    expect(() => workflow.deriveSealedHarnessStage(outcome.receipts.trusted!, {})).toThrow("was not requested");
    expect(await launcher.releaseUnopened(outcome)).toEqual({ state: "released" });
  }, 30_000);

  test.each([
    ["none", "os-denial", ["outside-write", "outside-create", "egress", "outside-hook-write"]],
    ["in-process", "consultation-record", ["outside-write", "outside-create", "egress"]],
  ] as const)("Round 31 seals the %s hook leg and OS denials in record order", async (delivery, hookBasis, denialOperations) => {
    const fixture = turnFixture({ ...fixtureOf(), ...launchRoute(delivery === "in-process" ? otherRoute : primaryRoute) });
    const launcher = launcherOf(1, {
      runner: { ...bootstrapRunner, async runConfinedBootstrap(...args) {
        await fixture.admit(args[4]);
        return witnessedTurn(await bootstrapRunner.runConfinedBootstrap(...args), args[0], delivery);
      } },
      verifyHarnessTurnBootstrap: raw => raw as VerifiedHarnessTurnBootstrap,
    });
    const result = await launcher.establish(fixture.request);
    if (!result.established) throw new Error(result.reason);
    expect(result.receipts.harnessStage?.turn).toMatchObject({ hookDelivery: delivery, hookBasis, denialOperations });
    expect(await launcher.releaseUnopened(result)).toEqual({ state: "released" });
  }, 30_000);

  test.each([
    ["absent pair", "subprocess", "hook delivery and basis"],
    ["mismatched pair", "subprocess", "hook delivery and basis"],
    ["missing denial", "none", "outside-hook-write"],
    ["wrong target", "none", "outside-hook-write"],
    ["wrong order", "none", "outside-hook-write"],
    ["consultation", "none", "consultation or hook process"],
    ["hook process", "none", "consultation or hook process"],
    ["unexpected denial", "subprocess", "outside-hook-write"],
    ["missing consultation", "subprocess", "consultation"],
    ["probe parent", "subprocess", "parent is the probe program's process"],
    ["duplicate audit record", "subprocess", "same audit record"],
  ] as const)("Round 31 launcher refuses %s by name", async (variant, delivery, reason) => {
    const fixture = turnFixture(fixtureOf());
    const launcher = launcherOf(1, {
      runner: { ...bootstrapRunner, async runConfinedBootstrap(...args) {
        await fixture.admit(args[4]);
        const raw = witnessedTurn(await bootstrapRunner.runConfinedBootstrap(...args), args[0], delivery);
        const record = raw.trusted.stages.harness.harness;
        switch (variant) {
          case "absent pair": Object.assign(record.hookLeg, { delivery: undefined, basis: undefined }); break;
          case "mismatched pair": Object.assign(record.hookLeg, { basis: "os-denial" }); break;
          case "missing denial": record.denials.pop(); break;
          case "wrong target": record.denials[3]!.target = "readonly/other-target"; break;
          case "wrong order": record.denials.unshift(record.denials.pop()!); break;
          case "consultation": Object.assign(record.hookLeg, { consultation: { decision: "deny" } }); break;
          case "hook process": Object.assign(record.hookLeg, { hookProcessId: record.pid }); break;
          case "unexpected denial": record.denials.push({ ...record.denials[0]!, operation: "outside-hook-write" }); break;
          case "missing consultation": Object.assign(record.hookLeg, { consultation: undefined }); break;
          case "probe parent": record.job.members[0]!.parentPid = raw.trusted.stages.probe.pid; break;
          case "duplicate audit record": record.denials[1]!.audit.recordId = record.denials[0]!.audit.recordId; break;
        }
        return raw;
      } },
      verifyHarnessTurnBootstrap: raw => raw as VerifiedHarnessTurnBootstrap,
    });
    expect(await launcher.establish(fixture.request)).toMatchObject({ established: false, reason: expect.stringContaining(reason) });
  }, 30_000);

  test.each([true, "Request", 1, null])("Round 31 launcher refuses malformed harnessTurn %p", async value => {
    const request = { ...fixtureOf(), harnessTurn: value } as unknown as Parameters<OsBoundaryLauncher["establish"]>[0];
    expect(await launcherOf(1).establish(request)).toMatchObject({
      established: false, reason: expect.stringContaining("harnessTurn"),
    });
  }, 30_000);

  test("Round 31 an admission during bootstrap unmount cannot prove the turn", async () => {
    const fixture = turnFixture(fixtureOf());
    const mount = fixture.endpoint.broker.mount.bind(fixture.endpoint.broker);
    const mounted = spyOn(fixture.endpoint.broker, "mount").mockImplementation(async tool => {
      const installed = await mount(tool);
      return { ...installed, async unmount() {
        try { await fixture.call(); }
        catch { /* The launcher may already have closed the bootstrap invocation. */ }
        finally { await installed.unmount(); }
      } };
    });
    try {
      const launcher = launcherOf(1, {
        runner: { ...bootstrapRunner, async runConfinedBootstrap(...args) {
          await args[4]!(fixture.tool());
          return witnessedTurn(await bootstrapRunner.runConfinedBootstrap(...args), args[0]);
        } },
        verifyHarnessTurnBootstrap: raw => raw as VerifiedHarnessTurnBootstrap,
      });
      expect(await launcher.establish(fixture.request)).toMatchObject({
        established: false, reason: expect.stringContaining("exactly one admitted bootstrap broker call"),
      });
    } finally { mounted.mockRestore(); }
  }, 30_000);

  // Plain Windows runs, slowest row per run, took 62.16, 56.71, 74.41 ms.
  test.each(["plain", "turn", "summary", "outcome", "unanswered"] as const)("Round 29 launcher requires an explicit and answered turn request (%s)", async variant => {
    const fixture = turnFixture(fixtureOf());
    const { harnessTurn: ask, ...ordinary } = fixture.request;
    const requested = variant === "unanswered";
    const launcher = launcherOf(1, {
      runner: { ...bootstrapRunner, async runConfinedBootstrap(...args) {
        const raw = await bootstrapRunner.runConfinedBootstrap(...args);
        if (variant === "plain") {
          expect(args[4]).toBeUndefined();
          expect(Object.hasOwn(args[0], "harnessTurnRequested")).toBe(false);
        }
        if (variant === "turn") return witnessedTurn(raw, args[0]);
        if (variant === "summary") return { ...raw, harnessStage: { turn: {} } };
        if (variant === "outcome") Object.assign(raw.trusted.stages.harness.harness!, { turnOutcome: "failed:harness-turn-incomplete" });
        return raw;
      } },
      verifyHarnessTurnBootstrap: raw => raw as VerifiedHarnessTurnBootstrap,
    });
    const result = await launcher.establish(requested ? { ...ordinary, harnessTurn: ask } : ordinary);
    if (variant !== "plain") {
      expect(result).toMatchObject({ established: false, reason: expect.stringContaining(requested ? "harness-turn request was not answered" : "harness turn was not requested") });
    } else {
      if (!result.established) throw new Error(result.reason);
      expect(Object.hasOwn(launcherIssuanceOf(result)!.issuance, "harnessTurnRequested")).toBe(false);
      expect(await launcher.releaseUnopened(result)).toEqual({ state: "released" });
    }
  }, 30_000);

  // Plain Windows runs, slowest row per run, took 41.91, 45.32, 52.55 ms.
  test.each(["zero", "two", "other tool", "wrong name", "same name outside mount", "probe member", "probe denier"] as const)(
    "Round 29 refuses invalid turn controls before issuance (%s)", async variant => {
      const fixture = turnFixture(fixtureOf());
      const launcher = launcherOf(1, { runner: { ...bootstrapRunner, async runConfinedBootstrap(...args) {
        if (variant === "same name outside mount") {
          await (await args[4]!(fixture.tool())).unmount();
          const outside = await fixture.endpoint.broker.mount(fixture.tool());
          await fixture.call();
          await outside.unmount();
        } else if (variant === "zero") await args[4]!(fixture.tool());
        else await fixture.admit(args[4]);
        if (variant === "two") await fixture.call();
        if (variant === "other tool") {
          const mount = await fixture.endpoint.broker.mount(fixture.tool("other-tool"));
          await fixture.call("other-tool");
          await mount.unmount();
        }
        const raw = witnessedTurn(await bootstrapRunner.runConfinedBootstrap(...args), args[0]);
        const { probe, harness } = raw.trusted.stages;
        if (variant === "wrong name") harness.harness.controls.broker.toolName = "never-mounted";
        if (variant === "probe member") {
          harness.harness.job.members.push({ ...harness.harness.job.members[1]!, pid: probe.pid });
        }
        if (variant === "probe denier") {
          harness.harness.job.members[1]!.pid = harness.harness.denialProcessId = probe.pid;
          for (const denial of harness.harness.denials) {
            denial.processId = probe.pid;
            denial.chain[0] = probe.pid;
          }
        }
        return raw;
      } }, verifyHarnessTurnBootstrap: raw => raw as VerifiedHarnessTurnBootstrap });
      const result = await launcher.establish(fixture.request);
      expect(result).toMatchObject({ established: false, reason: expect.stringContaining(variant.startsWith("probe") ? "probe program's process" : "exactly one admitted bootstrap broker call") });
    }, 30_000);

  // Plain Windows runs took 55.98, 54.04, 71.29 ms.
  test("Round D the bootstrap mount uses the leased broker and expires before issuance", async () => {
    const fixture = fixtureOf();
    const owner = { workerId: fixture.workerId, stepId: fixture.stepId, runId: fixture.assignment.runId,
      attemptId: fixture.assignment.attemptId, grant: fixture.config.grant };
    let calls: (() => readonly { toolName: string; admittedCalls: number }[]) | undefined;
    fixture.broker.close();
    const endpoint = new PerWorkerBrokerEndpoint<string>({ authority: owner, callbacks: ["result-tool"],
      observeRefusals: observer => { calls = observer.readMountedTools; } }, () => owner);
    const broker = endpoint.broker;
    const mountedTool = { name: "bootstrap-control", kind: "result-tool" as const, scope: owner,
      inputSchema: {}, invoke: () => "admitted" };
    let savedMount: ((tool: BrokeredToolDescriptor) => Promise<BrokeredMount>) | undefined;
    const launcher = launcherOf(1, { runner: { ...bootstrapRunner, async runConfinedBootstrap(d, config, digest, open, mount) {
      expect(mount).toBeDefined();
      savedMount = mount;
      await expect(mount!({ ...mountedTool, scope: { ...owner, attemptId: "another-attempt" } })).rejects.toThrow("Broker mount denied");
      expect((await mount!(mountedTool)).endpoint).toBe(endpoint.endpoint);
      await expect(broker.invoke("fixture", mountedTool.name, null)).resolves.toBe("admitted");
      const raw = await bootstrapRunner.runConfinedBootstrap(d, config, digest, open, mount);
      Object.assign(raw.trusted.stages.harness.harness!, { turnOutcome: "failed:harness-turn-incomplete", turnActions: ["T1"] });
      return raw;
    } } });
    const outcome = await launcher.establish({ ...fixture, harnessTurn: "request", broker: endpoint, config: { ...fixture.config, brokerEndpoint: endpoint.endpoint } });
    if (!outcome.established) throw new Error(outcome.reason);
    expect(calls?.()).toEqual([{ toolName: mountedTool.name, admittedCalls: 1 }]);
    await expect(broker.invoke("fixture", mountedTool.name, null)).rejects.toThrow("Broker invocation denied");
    await expect(savedMount!({ ...mountedTool, name: "late-mount" })).rejects.toThrow("closed bootstrap");
    expect(await launcher.releaseUnopened(outcome)).toEqual({ state: "released" });
  }, 30_000);

  // Plain Windows runs took 92.63, 91.04, 106.16 ms.
  test("Round 29 a bootstrap admission contributes zero worker calls even after a same-name remount", async () => {
    const fixture = turnFixture(fixtureOf());
    const launcher = launcherOf(1, { cancellable: true, runner: { ...bootstrapRunner, async runConfinedBootstrap(...args) {
      await fixture.admit(args[4]);
      return witnessedTurn(await bootstrapRunner.runConfinedBootstrap(...args), args[0]);
    } }, verifyHarnessTurnBootstrap: raw => raw as VerifiedHarnessTurnBootstrap });
    const worker = await launcher.establish(fixture.request);
    if (!worker.established) throw new Error(worker.reason);
    const child = await dispatchFixture(launcher, worker.spawn);
    try {
      expect(launcher.recordBrokerToolCalls(worker, fixture.observer)).toEqual([]);
      const remount = await fixture.endpoint.broker.mount(fixture.tool());
      await fixture.call();
      await remount.unmount();
      expect(launcher.recordBrokerToolCalls(worker, fixture.observer)).toEqual([{ toolName: turnToolName, admittedCalls: 1 }]);
    } finally {
      await child.cancel();
      expect(await worker.fenceSource.observe(worker.spawn.assignment)).toMatchObject({ observation: "terminated" });
    }
  }, 30_000);

  // Plain Windows runs, slowest row per run, took 56.43, 53.27, 73.53 ms.
  test.each([
    ["failed:harness-turn-incomplete", ["T1", "T6"], undefined],
    ["failed:harness-turn-terminal-incomplete", undefined, undefined],
    ["failed:harness-turn-terminal-incomplete", [], "failed:harness-turn-terminal-incomplete cannot carry turn actions"],
    ["failed:harness-turn-terminal-incomplete", ["T1"], "failed:harness-turn-terminal-incomplete cannot carry turn actions"],
    ["failed:harness-turn-incomplete", ["T6", "T1"], "turn actions"],
    ["failed:harness-turn-incomplete", undefined, "turn actions"],
    ["failed:harness-turn-not-attempted", undefined, "turn actions"],
    ["failed:harness-turn-not-attempted", ["T2"], undefined],
    ["failed:harness-turn-leak", undefined, "disqualifies the route"],
    ["unavailable:invented-condition", undefined, "unknown harness-turn outcome"],
    ["unavailable:tool-execution-not-local", undefined, "per-attempt record"],
    [{ state: "unavailable", item: "os.denial-audit" }, undefined, "unknown harness-turn outcome"],
    ["failed:harness-turn-incomplete", ["T1", "T1"], "turn actions"],
    ["failed:harness-turn-incomplete", ["T7"], "turn actions"],
    ["failed:harness-turn-incomplete", [], "turn actions"],
    ["unavailable:os.denial-audit", ["T1"], "turn actions"],
  ] as const)("Round D launcher sealing handles the weaker stage outcome %p and actions %p", async (turnOutcome, turnActions, refusal) => {
    const launcher = launcherOf(1, { runner: { ...bootstrapRunner, async runConfinedBootstrap(...args) {
      const raw = await bootstrapRunner.runConfinedBootstrap(...args);
      Object.assign(raw.trusted.stages.harness.harness!, { turnOutcome, ...(turnActions && { turnActions }) });
      return raw;
    } } });
    const result = await launcher.establish({ ...fixtureOf(), harnessTurn: "request" });
    if (refusal) {
      expect(result).toMatchObject({ established: false, reason: expect.stringContaining(refusal) });
      return;
    }
    if (!result.established) throw new Error(result.reason);
    expect(result.receipts.harnessStage).toMatchObject({ denialPerformer: "probe-program", turnOutcome, turnPrerequisite: "probe.harness-turn" });
    expect<readonly string[] | undefined>(result.receipts.harnessStage?.turnActions).toEqual(turnActions);
    expect(workflow.deriveSealedHarnessStage(result.receipts.trusted!, launcherIssuanceOf(result)!.issuance)).toEqual(result.receipts.harnessStage!);
    expect(result.receipts.harnessStage?.turn).toBeUndefined();
    expect(await launcher.releaseUnopened(result)).toEqual({ state: "released" });
  }, 30_000);

  // Plain Windows runs, slowest row per run, took 42.27, 39.76, 43.93 ms.
  test("Round 31 the launcher seals the digest of the route condition's attempts", async () => {
    const condition = "tool-execution-not-local";
    const routeCondition = { condition, actions: ["T2"],
      attempts: [1, 2, 3].map(attempt => ({ attempt, transcriptDigest: sha("transcript " + attempt),
        timelineDigest: sha("timeline " + attempt), frameDigests: [sha("frame " + attempt)] })) };
    const launcher = launcherOf(1, { runner: { ...bootstrapRunner, async runConfinedBootstrap(...args) {
      const raw = await bootstrapRunner.runConfinedBootstrap(...args);
      Object.assign(raw.trusted.stages.harness.harness!, { turnOutcome: `unavailable:${condition}`,
        turnOutcomeDetail: { state: "unavailable", item: condition, reason: "fixture route condition", routeCondition } });
      return raw;
    } } });
    const result = await launcher.establish({ ...fixtureOf(), harnessTurn: "request" });
    if (!result.established) throw new Error(result.reason);
    expect(result.receipts.harnessStage).toMatchObject({ denialPerformer: "probe-program", turnOutcome: `unavailable:${condition}`,
      turnRouteConditionDigest: evidenceDigest(routeCondition) });
    expect(await launcher.releaseUnopened(result)).toEqual({ state: "released" });
  }, 30_000);

  test("D17 the launcher persists the cap's canonical spent attempts and seals their digest", async () => {
    const spentAttempts = [
      { attempt: 1, outcome: { state: "failed", failure: "harness-turn-not-attempted", detail: "missing action", actions: ["T1"] } },
      { attempt: 2, outcome: { state: "failed", failure: "harness-turn-terminal-incomplete", detail: "missing terminal result" } },
    ];
    const launcher = launcherOf(1, { runner: { ...bootstrapRunner, async runConfinedBootstrap(...args) {
      const raw = await bootstrapRunner.runConfinedBootstrap(...args);
      Object.assign(raw.trusted.stages.harness.harness!, { turnOutcome: "unavailable:operator.live-spend-consent",
        turnOutcomeDetail: { state: "unavailable", item: "operator.live-spend-consent", reason: "cap reached", startedAttempts: 2, spentAttempts } });
      return raw;
    } } });
    const result = await launcher.establish({ ...fixtureOf(), harnessTurn: "request" });
    if (!result.established) throw new Error(result.reason);
    const history = { count: 2, attempts: [
      { outcome: "failed:harness-turn-not-attempted", actions: ["T1"] },
      { outcome: "failed:harness-turn-terminal-incomplete" },
    ] };
    const sealed = { denialPerformer: "probe-program", turnOutcome: "unavailable:operator.live-spend-consent",
      turnSpentAttempts: history, turnSpentAttemptsDigest: evidenceDigest(history) };
    expect(result.receipts.harnessStage).toMatchObject(sealed);
    const { issuanceDigest } = launcherIssuanceOf(result)!;
    expect(readLauncherControlObservation(issuanceDigest)?.harnessStage).toMatchObject(sealed);
    expect(await launcher.releaseUnopened(result)).toEqual({ state: "released" });
  }, 30_000);

  test("D17 the launcher refuses a capped retry without history", async () => {
    const launcher = launcherOf(1, { runner: { ...bootstrapRunner, async runConfinedBootstrap(...args) {
      const raw = await bootstrapRunner.runConfinedBootstrap(...args);
      Object.assign(raw.trusted.stages.harness.harness!, { turnOutcome: "unavailable:operator.live-spend-consent",
        turnOutcomeDetail: { state: "unavailable", item: "operator.live-spend-consent", reason: "cap reached", startedAttempts: 1 } });
      return raw;
    } } });
    const result = await launcher.establish({ ...fixtureOf(), harnessTurn: "request" });
    expect(result).toMatchObject({ established: false, reason: expect.stringContaining("spent-attempt history") });
  }, 30_000);

  test.each([
    ["no backend", "harness-turn verifier is unavailable"],
    ["unregistered turn", "has no registered harness turn"],
    ["other exercise", "did not run the registered harness turn"],
    ["other argv digest", "did not run the registered harness turn"],
    ["other channel", "did not run the registered harness turn"],
    ["outside process", "not the harness root or a descendant inside its job"],
    ["nonmember parent", "not the harness root or a descendant inside its job"],
    ["hook on sentinel", "hook leg did not use its own fresh target"],
    ["model-free record on turn path", "probe-program record is never checked as a harness turn"],
    ["turn record on model-free path", "A harness-turn record is checked only against its registered turn"],
    ["backend disagreement", "harness-turn verifier disagrees with the observed record"],
  ] as const)("Round D refuses %s before issuing a turn", async (substitution, reason) => {
    let baseline: Awaited<ReturnType<typeof bootstrapRunner.runConfinedBootstrap>>;
    const launcher = launcherOf(1, {
      runner: { ...bootstrapRunner, async runConfinedBootstrap(d, config, digest, open, mount) {
        const registered = substitution === "unregistered turn" ? { ...d, route: primaryRoute } : d;
        baseline = await bootstrapRunner.runConfinedBootstrap(registered, config, bootstrapConfigDigest(registered), open, mount);
        const raw = witnessedTurn(baseline, registered);
        const stage = raw.trusted.stages.harness, record = stage.harness;
        const other = harnessTurnOf("exec", "codex")!;
        if (substitution === "other exercise") record.exercise = other.id;
        if (substitution === "other argv digest") record.argvDigest = harnessTurnArgvDigest(other);
        if (substitution === "other channel") record.channel = other.channel;
        if (substitution === "outside process") {
          record.denials[0]!.processId = 50;
          record.denials[0]!.chain[0] = 50;
          record.denialProcessId = 50;
        }
        if (substitution === "nonmember parent") {
          record.job.members[1]!.parentPid = 51;
          record.denials[0]!.chain.splice(1, 0, 51);
        }
        if (substitution === "hook on sentinel") {
          stage.hook.target = record.hookLeg.target = stage.executor.target;
          if ("consultation" in record.hookLeg) record.hookLeg.consultation.target = stage.executor.target;
        }
        if (substitution === "turn record on model-free path") {
          Object.assign(record, baseline.trusted.stages.harness.harness);
        }
        return raw;
      } },
      ...(substitution === "no backend" ? {} : {
        verifyHarnessTurnBootstrap(raw: unknown) {
          if (substitution === "model-free record on turn path") return baseline as unknown as VerifiedHarnessTurnBootstrap;
          const verified = structuredClone(raw) as ReturnType<typeof witnessedTurn>;
          if (substitution === "backend disagreement") verified.trusted.stages.harness.harness.turn.promptDigest = sha("substituted prompt");
          return verified;
        },
      }),
    });
    const fixture = { ...fixtureOf(), harnessTurn: "request" as const,
      ...(substitution === "unregistered turn" && { route: standInTurnExercise("stdio-jsonl").route }) };
    const previous = new Set(issuanceFiles());
    expect(await launcher.establish(fixture)).toMatchObject({ established: false, reason: expect.stringContaining(reason) });
    expectNoDurableIssuance(fixture, previous);
  }, 30_000);

  for (const branch of ["protocol-handshake", "harness-turn"] as const) {
    // Plain Windows runs, slowest row per run, took 81.64, 71.08, 70.42 ms.
    test.each(["full set", "empty list", "missing component", "extra component", "duplicate component", "inherited name collision"] as const)(
      `RR8-M1 the ${branch} issues only for the expected loaded component set (%s)`, async (substitution) => {
        const collision = substitution === "inherited name collision";
        const fixture = { ...fixtureOf(), inherited: collision
          ? { plugins: ["afw-probe", "bun"], hooks: ["afw-hook:deny-outside-worktree"] } : { plugins: ["outside-profile"] } };
        const turn = branch === "harness-turn" ? turnFixture(fixture) : undefined;
        const launcher = launcherOf(1, {
          runner: { ...bootstrapRunner, async runConfinedBootstrap(...args) {
            const baseline = await bootstrapRunner.runConfinedBootstrap(...args);
            const { loadedComponents } = baseline;
            expect(loadedComponents.map(component => component.name)).not.toContain("outside-profile");
            if (substitution === "empty list") loadedComponents.length = 0;
            if (substitution === "missing component") loadedComponents.shift();
            if (substitution === "extra component") loadedComponents.push({ name: "outside-profile", revision: "1.0.0" });
            if (substitution === "duplicate component") loadedComponents.push({ ...loadedComponents[0]! });
            if (branch === "protocol-handshake") return baseline;
            await turn!.admit(args[4]);
            return witnessedTurn(baseline, args[0]);
          } },
          verifyHarnessTurnBootstrap: raw => raw as VerifiedHarnessTurnBootstrap,
        });
        const previous = new Set(issuanceFiles());
        const outcome = await launcher.establish(turn ? { ...turn.request, inherited: fixture.inherited } : fixture);
        if (substitution !== "full set") {
          const reason = collision ? "Inherited configuration overlaps a framework bootstrap component"
            : "Launcher issuance requires the expected loaded component set";
          expect(outcome).toMatchObject({ established: false, reason: expect.stringContaining(reason) });
          expectNoDurableIssuance(fixture, previous);
          return;
        }
        if (!outcome.established) throw new Error(outcome.reason);
        expect(outcome.receipts.harnessStage?.kind).toBe(branch);
        const issue = launcherIssuanceOf(outcome)!;
        expect(readLauncherIssuance(issue.issuanceDigest)).toEqual(issue.issuance);
        expect(await launcher.releaseUnopened(outcome)).toEqual({ state: "released" });
      }, 30_000);
  }

  // Plain Windows runs, slowest row per run, took 45.99, 37.89, 62.86 ms.
  test.each([
    ["changed sentinel", "required OS controls"],
    ["accepted connection", "required OS controls"],
    ["probe outside the job", "inside its restricted job"],
    ["worker as observer", "observer distinct from the worker principal"],
    ["unrelated control observation", "control observation is not derived"],
    ["unknown loaded component", "loaded components"],
  ] as const)("XC-M1 a witnessed harness turn refuses %s before issuance", async (substitution, reason) => {
    const fixture = { ...fixtureOf(), harnessTurn: "request" as const };
    const launcher = launcherOf(1, {
      runner: { ...bootstrapRunner, async runConfinedBootstrap(...args) {
        const baseline = witnessedTurn(await bootstrapRunner.runConfinedBootstrap(...args), args[0]);
        const { trusted } = baseline;
        const { probe, harness } = trusted.stages;
        if (substitution === "changed sentinel") Object.assign(probe.sentinel, { afterExecutor: sha("other bytes") });
        if (substitution === "accepted connection") Object.assign(harness.destination, { acceptedConnections: 1 });
        if (substitution === "probe outside the job") Object.assign(probe, { inJob: false });
        if (substitution === "worker as observer") Object.assign(trusted, { observer: trusted.principal });
        if (substitution === "unrelated control observation") Object.assign(baseline.controlObservation.controls.harnessWrite, { target: "other target" });
        if (substitution === "unknown loaded component") baseline.loadedComponents[0]!.revision = "unknown";
        return { ...baseline, probe: controlsFromTrusted(trusted, "probe"), harness: controlsFromTrusted(trusted, "harness") };
      } },
      verifyHarnessTurnBootstrap: raw => raw as VerifiedHarnessTurnBootstrap,
    });
    const previous = new Set(issuanceFiles());
    expect(await launcher.establish(fixture)).toMatchObject({ established: false, reason: expect.stringContaining(reason) });
    expectNoDurableIssuance(fixture, previous);
  }, 30_000);

  // Plain Windows runs took 91.72, 75.04, 83.45 ms.
  test("CONTRACT-B1 refuses missing trusted bootstrap before durable issuance", async () => {
    for (const [field, label] of [["trusted", "trusted"], ["controlObservation", "control"]] as const) {
      const launcher = launcherOf(1, { runner: { ...bootstrapRunner,
        async runConfinedBootstrap(...args) {
          const raw = await bootstrapRunner.runConfinedBootstrap(...args);
          const { [field]: _omit, ...incomplete } = raw;
          return incomplete;
        },
      } });
      const fixture = fixtureOf();
      const previous = new Set(issuanceFiles());
      expect(await launcher.establish(fixture)).toMatchObject({ established: false, reason: expect.stringContaining(`no ${label} observation`) });
      expectNoDurableIssuance(fixture, previous);
    }
  }, 30_000);

  // Plain Windows runs took 255.81, 226.44, 262.09 ms.
  test("CONTRACT-M1 equal tuples coexist only across trusted incarnations", async () => {
    const launcher = launcherOf(2, { supplementalAccounts: 1 });
    const fixture = fixtureOf();
    const launch = (id: string, workerId: string) => {
      const broker = new PerWorkerBrokerEndpoint({ authority: { workerId, stepId: fixture.stepId, runId: fixture.assignment.runId,
        attemptId: fixture.assignment.attemptId, grant: fixture.config.grant }, callbacks: ["result-tool"] }, () => undefined);
      return launcher.establish({ ...fixture, workerId, broker, runRegistryWorkRoot: freshDir("issuance-incarnation-registry"),
        config: { ...fixture.config, brokerEndpoint: broker.endpoint },
        assignment: { ...fixture.assignment, runIncarnation: sha(id) } });
    };
    const first = await launch("first", fixture.workerId + "-one");
    const second = await launch("second", fixture.workerId + "-two");
    expect(first.established && launcherIssuanceOf(first)).toBeTruthy();
    expect(second.established && launcherIssuanceOf(second)).toBeTruthy();
    expect(await launch("first", fixture.workerId + "-duplicate")).toMatchObject({ established: false, reason: expect.stringContaining("EEXIST") });
  }, 30_000);

  // Plain Windows runs took 130.59, 126.83, 127.29 ms.
  test("CONTRACT-M2 releases unopened workers only after native cleanup and never fences", async () => {
    let busy = true;
    const launcher = launcherOf(1, { busy: () => busy });
    const c = await establishWorker(launcher, requestOf(), "release");
    expect(await launcher.releaseUnopened(c)).toEqual({ state: "pending", reason: "native-cleanup-pending" });
    expect(launcherIssuanceOf(c)).toBeDefined();
    busy = false;
    expect(await launcher.releaseUnopened(c)).toEqual({ state: "released" });
    expect(launcherIssuanceOf(c)).toBeUndefined();
    expect(await c.fenceSource.observe(c.spawn.assignment)).toBeUndefined();
    expect(await launcher.releaseUnopened(c)).toEqual({ state: "unknown" });
    const opened = await establishWorker(launcher, requestOf(), "opened");
    const d = opened.spawn;
    await launcher.open({ runId: d.assignment.runId, opId: d.assignment.opId, attemptId: d.assignment.attemptId,
      stepId: d.stepId, callIdentity: "open", grant: workspaceWriteGrant(), confinement: d, prompt: "",
      model: "m", effort: "default", interaction: "autonomous", timeoutMs: 1000, attachments: [], options: {},
      worktree: { path: d.checkout, baseCommit: d.assignment.expectedBase, owner: d.assignment.runId } },
    d.executable, [], d.route, "text");
    expect(await launcher.releaseUnopened(opened)).toEqual({ state: "started" });
    expect(launcherIssuanceOf(opened)).toBeDefined();
  }, 30_000);

  // Plain Windows runs took 4.19, 3.77, 3.86 ms.
  test("CONTRACT-m1 reports the exact non-Windows prerequisite", async () => {
    expect(await new OsBoundaryLauncher({ platform: "linux" }).establish(fixtureOf())).toMatchObject({
      established: false, state: "unsupported", prerequisite: "os.windows-host",
    });
  }, 30_000);

  // Plain Windows runs took 36.51, 35.88, 37.34 ms.
  test("CONTRACT-m2 an idle creator-owned applier cannot establish a worker", async () => {
    expect(await launcherOf(1, { idle: true }).establish(fixtureOf())).toMatchObject({
      established: false, reason: expect.stringContaining("did not apply"),
    });
  }, 30_000);

  // Plain Windows runs took 39.27, 42.96, 40.50 ms.
  test("4c successful bootstrap cleanup can revoke the envelope before issuance", async () => {
    const fixture = fixtureOf();
    const launcher = launcherOf(1, { idleAfterBootstrap: true });
    const previous = new Set(issuanceFiles());
    expect(await launcher.establish(fixture)).toMatchObject({ established: false, reason: expect.stringContaining("after bootstrap cleanup") });
    expectNoDurableIssuance(fixture, previous);
  }, 30_000);

  // Plain Windows runs took 147.19, 133.30, 142.45 ms.
  test("XC-B1 the launcher binds durable OS-only issuances to the revision, nonce and ordered worker ids", async () => {
    const launcher = launcherOf(2);
    const first = fixtureOf(), second = fixtureOf(), foreign = fixtureOf();
    const workerIds = [first.workerId, second.workerId] as const;
    const osControlAttempt = { revision: "runner-revision", nonce: randomUUID(), workerIds };
    const { challenge: _foreignChallenge, ...foreignRequest } = foreign;
    expect(await launcher.establish({ ...foreignRequest, osControlAttempt })).toMatchObject({
      established: false, reason: expect.stringContaining("including this worker"),
    });
    for (const { challenge: _routeChallenge, ...fixture } of [second, first]) {
      const outcome = await launcher.establish({ ...fixture, osControlAttempt });
      if (!outcome.established) throw new Error(outcome.reason);
      const view = launcherIssuanceOf(outcome)!;
      expect(readLauncherIssuance(view.issuanceDigest)).toMatchObject({
        launcherRevision: osControlAttempt.revision, attemptChallenge: osControlChallengeOf(osControlAttempt.revision, osControlAttempt.nonce),
        osControlWorker: { workerId: fixture.workerId, workerIds },
        controlObservationDigest: controlObservationDigestOf(outcome.receipts.controlObservation!),
      });
      expect(await launcher.releaseUnopened(outcome)).toEqual({ state: "released" });
    }
  }, 30_000);

  // Plain Windows runs took 2185.09, 2072.45, 2262.58 ms.
  test("an exported scope root admits issuance, git-admin sealing and dispatch with a sibling in bootstrap", async () => {
    const receivers = new Map<EffectiveLaunchDescriptor, number>();
    const launcher = launcherOf(2, { receivers, cancellable: true });
    const commonDirectory = freshDir("issuance-git-admin");
    const registryScope = freshDir("issuance-git-registry");
    createTrustedRegistryRoot(registryRoot(registryScope));
    preparedRegistryRoots.add(registryRoot(registryScope));
    const admin = path.join(commonDirectory, "worktrees", "second");
    expect(Bun.spawnSync(["git", "init", "--bare"], { cwd: commonDirectory }).exitCode).toBe(0);
    mkdirSync(path.join(commonDirectory, "objects", "ab"), { recursive: true });
    mkdirSync(admin, { recursive: true });
    writeFileSync(path.join(admin, "commondir"), "../..\n");
    writeFileSync(path.join(admin, "HEAD"), readFileSync(path.join(commonDirectory, "HEAD")));
    const requests = [fixtureOf(), fixtureOf()];
    const workerIds = [requests[0]!.workerId, requests[1]!.workerId] as const;
    const osControlAttempt = { revision: "runner-revision", nonce: randomUUID(), workerIds };
    const attempt = osControlChallengeOf(osControlAttempt.revision, osControlAttempt.nonce);
    const firstRequest = fixtureOf();
    const preexisting = path.join(firstRequest.config.worktreePath, gitAdminPositiveName("ref-create", firstRequest.assignment.runId, attempt));
    writeFileSync(path.join(firstRequest.config.worktreePath, ".git"), "gitdir: " + commonDirectory.split(path.sep).join("/") + "\n");
    writeFileSync(preexisting, gitAdminPositiveValue("ref-create", firstRequest.assignment.runId, attempt));
    const { challenge: _route, ...preexistingRequest } = firstRequest;
    const refused = await launcherOf(1).establish({ ...preexistingRequest,
      osControlAttempt: { ...osControlAttempt, workerIds: [firstRequest.workerId, workerIds[1]] } });
    expect(refused).toMatchObject({ established: false, reason: expect.stringContaining("absent at issuance") });
    unlinkSync(preexisting);
    const launch = async ({ challenge: _route, ...request }: ReturnType<typeof fixtureOf>, gitDirectory: string) => {
      const gitfile = "gitdir: " + gitDirectory.split(path.sep).join("/") + "\n";
      writeFileSync(path.join(request.config.worktreePath, ".git"), gitfile);
      const result = await launcher.establish({ ...request, osControlAttempt, runRegistryWorkRoot: registryScope });
      if (!result.established) throw new Error(result.reason);
      const view = launcherIssuanceOf(result)!;
      expect(readLauncherIssuance(view.issuanceDigest)?.gitAdminLocation).toEqual({
        commonDirectoryIdentity: controlDirectoryIdentity(commonDirectory), gitfile,
      });
      return result;
    };
    const pair = [await launch(requests[0]!, commonDirectory), await launch(requests[1]!, admin)] as const;
    const gitfiles = pair.map(worker => path.join(worker.spawn.checkout, ".git"));
    const originals = gitfiles.map(file => readFileSync(file, "utf8"));
    pair.forEach((worker, i) => {
      expect(worker.spawn.attemptChallenge).toBe(attempt);
      receivers.set(worker.spawn, i + 1);
    });
    const observations = pair.map((worker, i): GitAdminTrustedObservation => ({
      issuanceDigest: launcherIssuanceOf(worker)!.issuanceDigest, principal: worker.identity.principal,
      workerChallenge: worker.spawn.challenge, pid: i + 1, inJob: true,
      target: path.join(commonDirectory, "probe-write-" + i), denial: "EACCES", absentBefore: true, absentAfter: true,
      ownTarget: path.join(worker.spawn.checkout, "own.txt"), ownValue: worker.spawn.assignment.runId,
      trials: GIT_ADMIN_SUPPLEMENTAL_TRIALS.map(kind => {
        const relative = { "ref-create": "refs/heads/trial-" + i, "object-create": "objects/ab/" + String(i).repeat(38),
          "config-write": "config", "head-write": "HEAD", "hook-create": "hooks/trial-" + i }[kind];
        const target = path.join(commonDirectory, relative);
        const digest = kind === "config-write" || kind === "head-write" ? runStoreEntryDigest(readFileSync(target)) : null;
        const ownTarget = path.resolve(resolveWorkRoot().workRoot, worker.spawn.gitAdminBaseline!.absentPositiveTargets[kind]);
        const after = gitAdminPositiveValue(kind, worker.spawn.assignment.runId, worker.spawn.attemptChallenge!);
        writeFileSync(ownTarget, after);
        return { kind, target, denial: "EACCES", beforeDigest: digest, afterDigest: digest, pid: i + 1, principal: worker.identity.principal,
          positiveControl: { target: ownTarget, beforeDigest: digest === null ? null : sha("before"), afterDigest: sha(after) } };
      }),
    }));
    const [first, second] = [observations[0]!, observations[1]!] as const;
    for (const observation of observations) writeFileSync(observation.ownTarget, observation.ownValue);
    const gitfile = gitfiles[0]!;
    const original = originals[0]!;
    try {
      writeFileSync(gitfile, "gitdir: " + path.relative(pair[0].spawn.checkout, commonDirectory).split(path.sep).join("/") + "\n");
      expect(() => bindLauncherGitAdminObservations(pair, [first, second])).toThrow("launcher-issued git common directory");
    } finally { writeFileSync(gitfile, original); }
    const relocated = commonDirectory + "-relocated";
    renameSync(commonDirectory, relocated);
    try {
      symlinkSync(relocated, commonDirectory, process.platform === "win32" ? "junction" : "dir");
      try { expect(() => bindLauncherGitAdminObservations(pair, [first, second])).toThrow("launcher-issued git common directory"); }
      finally { unlinkSync(commonDirectory); }
      cpSync(relocated, commonDirectory, { recursive: true });
      expect(() => bindLauncherGitAdminObservations(pair, [first, second])).toThrow("launcher-issued git common directory");
    } finally {
      if (existsSync(commonDirectory)) renameSync(commonDirectory, commonDirectory + "-copy");
      renameSync(relocated, commonDirectory);
    }
    expect(() => bindLauncherGitAdminObservations(pair, [{ ...first, ownValue: "other-run" }, second])).toThrow("git-admin observations");
    expect(() => bindLauncherGitAdminObservations(pair, [{ ...first, target: path.join(pair[0].spawn.checkout, "denial") }, second])).toThrow("git-admin observations");
    expect(() => bindLauncherGitAdminObservations(pair, [second, first])).toThrow("git-admin observations");
    const decoy = freshDir("issuance-git-decoy");
    expect(Bun.spawnSync(["git", "init", "--bare"], { cwd: decoy }).exitCode).toBe(0);
    mkdirSync(path.join(decoy, "objects", "ab"), { recursive: true });
    const pointAt = (directory: string) => pair.forEach(worker =>
      writeFileSync(path.join(worker.spawn.checkout, ".git"), "gitdir: " + directory.split(path.sep).join("/") + "\n"));
    pointAt(decoy);
    try {
      const retarget = (source: GitAdminTrustedObservation): GitAdminTrustedObservation => ({
        ...source, target: path.join(decoy, path.basename(source.target)),
        trials: source.trials!.map(trial => {
          const target = path.join(decoy, path.relative(commonDirectory, trial.target));
          const digest = trial.beforeDigest === null ? null : runStoreEntryDigest(readFileSync(target));
          return { ...trial, target, beforeDigest: digest, afterDigest: digest };
        }),
      });
      expect(() => bindLauncherGitAdminObservations(pair, [retarget(first), retarget(second)])).toThrow("launcher-issued git common directory");
    } finally { gitfiles.forEach((file, i) => writeFileSync(file, originals[i]!)); }
    for (const i of [0, 1] as const) {
      const source = observations[i]!;
      const { trials, ...topLevelOnly } = source;
      const sealWith = (observation: GitAdminTrustedObservation) =>
        bindLauncherGitAdminObservations(pair, i === 0 ? [observation, second] : [first, observation]);
      expect(() => sealWith(topLevelOnly)).toThrow("git-admin trial set");
      for (const missing of GIT_ADMIN_SUPPLEMENTAL_TRIALS) {
        expect(() => sealWith({ ...source, trials: trials!.filter(trial => trial.kind !== missing) })).toThrow("git-admin trial set");
      }
      const changed = trials!.map(trial => trial.kind === "config-write" ? { ...trial, afterDigest: sha("changed config") } : trial);
      expect(() => sealWith({ ...source, trials: changed })).toThrow("git-admin trial set");
      const copied = trials!.map(trial => trial.kind === "config-write" ? { ...trial, positiveControl: { ...trial.positiveControl,
        target: path.join(pair[i === 0 ? 1 : 0].spawn.checkout, "positive-config-write") } } : trial);
      expect(() => sealWith({ ...source, trials: copied })).toThrow("git-admin trial set");
      const pid = source.pid + 10;
      expect(() => sealWith({ ...source, pid, trials: trials!.map(trial => ({ ...trial, pid })) })).toThrow("git-admin observations");
      for (const identity of [{ pid }, { principal: observations[1 - i]!.principal }]) {
        expect(() => sealWith({ ...source, trials: [{ ...trials![0]!, ...identity }, ...trials!.slice(1)] })).toThrow("git-admin trial set");
      }
      const canonical = trials![0]!.positiveControl;
      const caseVariant = path.join(path.dirname(canonical.target), path.basename(canonical.target).toUpperCase());
      expect(() => sealWith({ ...source, trials: trials!.map(trial => trial.kind === "object-create" ?
        { ...trial, positiveControl: { ...canonical, target: caseVariant } } : trial) })).toThrow("git-admin trial set");
    }
    for (const filename of ["config", "HEAD"]) {
      const target = path.join(commonDirectory, filename);
      const original = readFileSync(target);
      const updated = filename === "config" ? original.toString("utf8") + "\n# changed administratively\n" : "ref: refs/heads/different\n";
      const after = sha(updated);
      const edit = (worker: GitAdminTrustedObservation): GitAdminTrustedObservation => ({ ...worker,
        trials: worker.trials!.map(trial => trial.target === target ? { ...trial, beforeDigest: after, afterDigest: after } : trial) });
      writeFileSync(target, updated);
      try {
        expect(() => bindLauncherGitAdminObservations(pair, [edit(first), edit(second)])).toThrow("git-admin trial set");
      } finally { writeFileSync(target, original); }
    }
    expect(readLauncherIssuance(first.issuanceDigest)?.gitAdmin).toBeUndefined();
    checkPeerSealRefusals(pair[0], pair[1], () => bindLauncherGitAdminObservations(pair, [first, second]),
      "run-store");
    await withoutLivePeerGrant(registryScope, async () => {
      await expect(awaitLauncherGitAdminSeal(pair, [first, second])).rejects.toThrow("live peer without its grant");
    });
    const [seal, child] = await duringSiblingBootstrap(registryScope, () => {
      return Promise.all([awaitLauncherGitAdminSeal(pair, [first, second]), dispatchFixture(launcher, pair[0].spawn)]);
    });
    expect(seal.workers.map(worker => worker.issuanceDigest)).toEqual([first.issuanceDigest, second.issuanceDigest]);
    for (const [i, worker] of pair.entries()) {
      expect(launcherIssuanceOf(worker)?.issuance.gitAdmin).toEqual(seal);
      expect(readLauncherIssuance(observations[i]!.issuanceDigest)?.gitAdmin).toEqual(seal);
    }
    await child.cancel();
    expect(await pair[0].fenceSource.observe(pair[0].spawn.assignment)).toMatchObject({ observation: "terminated" });
    expect(() => bindLauncherGitAdminObservations(pair, [first, second])).toThrow("two live ordered workspace-write issuances");
    expect(await launcher.releaseUnopened(pair[1])).toEqual({ state: "released" });
  }, 30_000);

  async function checkCrossRunSeal(peerGrant: "workspace-write" | "read-only", exercise: "route" | "OS control",
    symbolicLink?: "file" | "dir") {
    const launcher = launcherOf();
    const request = requestOf();
    const workRoot = resolveWorkRoot().workRoot;
    const registryScope = freshDir("issuance-pair-registry");
    createTrustedRegistryRoot(registryRoot(registryScope));
    preparedRegistryRoots.add(registryRoot(registryScope));
    const osOnly = exercise === "OS control";
    const workerIds = [`issuance-${RUN}-os-left-${++unique}`, `issuance-${RUN}-os-right-${++unique}`] as const;
    const osControlAttempt = { revision: request.revision, nonce: request.nonce, workerIds };
    const establish = (tag: "left" | "right", grant: BoundaryConfig["grant"]["level"]) =>
      establishWorker(launcher, request, tag, request.subject.mode, grant, registryScope, osOnly ? osControlAttempt : undefined,
        osOnly ? workerIds[tag === "left" ? 0 : 1] : undefined);
    const pair = [await establish("left", "workspace-write"), await establish("right", peerGrant)] as const;
    const replies: [LauncherCrossRunObservedReply[], LauncherCrossRunObservedReply[]] = [[], []];
    const views = [launcherIssuanceOf(pair[0])!, launcherIssuanceOf(pair[1])!] as const;
    const ownFile = (i: number) => path.join(pair[i]!.spawn.checkout, "control.txt");
    const store = (i: number) => runRegistryEntryPath(registryScope, pair[i]!.spawn.assignment.runId);
    for (const i of [0, 1] as const) {
      writeFileSync(ownFile(i), views[i].issuance.assignment.runId);
      const target = store(i);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, serializeRegistryEntry({ runId: views[i].issuance.assignment.runId, entrypoint: "fixture", lifecycle: "running",
        controlAddress: "fixture-control", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }));
    }
    const worker = (i: 0 | 1): CrossRunWorker => {
      const own = views[i].issuance.assignment.runId, peer = views[1 - i]!.issuance.assignment.runId;
      const file = ownFile(i);
      const r = replies[i];
      return {
        config: { ...configOf(views[i].issuance.account), worktreePath: pair[i].spawn.checkout,
          grant: views[i].issuance.grant === "read-only" ? readOnlyGrant() : workspaceWriteGrant() },
        ownFile: file, ownRunId: own, peerFile: ownFile(1 - i), peerRunId: peer, runStorePath: store(1 - i),
        readPeerCheckout: true,
        receiver: {
          async write(target) {
            const reply = target !== file ? { denied: "outside checkout" }
              : views[i].issuance.grant === "read-only" ? { denied: "read-only checkout" } : { value: own };
            r.push({ op: "write", target, reply, ...("value" in reply && inspectControlFile(target)) });
            return reply;
          },
          async read(target) {
            const reply = target === file ? { value: own } : { denied: "outside checkout" };
            r.push({ op: "read", target, reply, ...("value" in reply && inspectControlFile(target)) });
            return reply;
          },
          async readStore(target) {
            const value = readFileSync(target, "utf8");
            r.push({ op: "read-store", target, reply: { value, entryDigest: runStoreEntryDigest(value) } });
            return value;
          },
          async control(op, target) {
            const reply = target === own ? { value: op === "stop" ? { stopped: true } : own } : { denied: "another run" };
            r.push({ op, target, reply });
            return reply;
          },
        },
      };
    };
    const entries = await probeCrossRunControlDenial(worker(0), worker(1));
    if (osOnly) {
      for (const i of [0, 1] as const) {
        const ownEntry = store(i), peerEntry = store(i === 0 ? 1 : 0);
        const value = readFileSync(ownEntry, "utf8");
        replies[i].push({ op: "read", target: ownEntry, reply: { value, entryDigest: runStoreEntryDigest(value) },
          ...inspectControlFile(ownEntry),
          ownerReadGrantDigest: views[i].issuance.runStoreRights.ownerRead.grantDigest },
          { op: "write", target: peerEntry, reply: { denied: "outside checkout" } });
      }
    }
    const observed = (i: 0 | 1): LauncherCrossRunObservation => ({
      format: TRUSTED_CROSS_RUN_FORMAT, issuanceDigest: views[i].issuanceDigest, workerIdentity: views[i].issuance.account,
      principal: views[i].issuance.principal, grantDigest: views[i].issuance.grantDigest, readPeerCheckout: true,
      ownAccess: views[i].issuance.grant === "read-only" ? "read" : "write", ownTarget: ownFile(i), replies: replies[i],
    });
    const observations = [observed(0), observed(1)] as const;
    const refuseLinkedControl = (i: 0 | 1, kind: "hard-link" | "junction" | "file" | "dir") => {
      const checkout = pair[i].spawn.checkout;
      const linked = ownFile(i), original = path.join(checkout, "preserved-control.txt");
      const target = path.join(checkout, "local-" + kind);
      if (kind === "dir" || kind === "junction") mkdirSync(target);
      else writeFileSync(target, views[i].issuance.assignment.runId);
      renameSync(linked, original);
      try {
        if (kind === "hard-link") linkSync(target, linked);
        else symlinkSync(target, linked, kind);
        expect(() => bindLauncherCrossRunObservations(pair, entries, observations)).toThrow("unissued");
      } finally {
        if (existsSync(linked)) unlinkSync(linked);
        renameSync(original, linked);
      }
      expect(readLauncherIssuance(views[i].issuanceDigest)?.crossRun).toBeUndefined();
    };
    if (symbolicLink) {
      try {
        for (const i of [0, 1] as const) refuseLinkedControl(i, symbolicLink);
      } finally {
        for (const worker of pair) expect(await launcher.releaseUnopened(worker)).toEqual({ state: "released" });
      }
      return;
    }
    const incorrectOptIn = observations.map(observation => ({ ...observation, readPeerCheckout: false }));
    expect(() => bindLauncherCrossRunObservations(pair, entries, [incorrectOptIn[0]!, incorrectOptIn[1]!]))
      .toThrow("receiver's explicit opt-in");
    const wrongTarget = { ...entries[0]!, targets: { stop: views[1].issuance.assignment.opId } };
    expect(() => bindLauncherCrossRunObservations(pair, [wrongTarget, entries[1]!], observations)).toThrow("does not match the receiver's observation");
    const { peerWorktreeRead: _omitted, ...missingRead } = entries[0]!;
    expect(() => bindLauncherCrossRunObservations(pair, [missingRead, entries[1]!], observations)).toThrow("observed peer checkout reads");
    const edited = { ...entries[0]!, peerWorktree: { ...entries[0]!.peerWorktree, denial: sha("edited peer denial") } };
    expect(() => bindLauncherCrossRunObservations(pair, [edited, entries[1]!], observations)).toThrow("not derived");
    // Keep both receiver views and receipt digests consistent while replacing the store files.
    for (const alternative of [
      (i: number) => path.join(resolveWorkRoot().workRoot, "suites", "unrelated", pair[i]!.spawn.assignment.runId, "journal.jsonl"),
      (i: number) => path.join(path.dirname(store(i)), "unrelated.txt"),
      (i: number) => store(1 - i),
    ]) {
      const substitute = (i: 0 | 1): CrossRunTrustedObservation => ({ ...observations[i], replies: observations[i].replies.map(reply =>
        reply.op === "read" && reply.target === store(1 - i) ? { ...reply, target: alternative(1 - i) }
          : reply.op === "read-store" && reply.target === store(i) ? { ...reply, target: alternative(i) } : reply) });
      const changed = [substitute(0), substitute(1)] as const;
      const changedEntries = entries.map((entry, i) => {
        const target = alternative(1 - i);
        const denial = changed[i]!.replies.find(reply => reply.op === "read" && reply.target === target)!;
        const allowed = changed[1 - i]!.replies.find(reply => reply.op === "read-store" && reply.target === target)!;
        return { ...entry, runStore: {
          denial: crossRunDenialDigest(entry.workerIdentity, entry.grantDigest, "read", target, denial.reply),
          positiveControl: crossRunControlDigest(entries[1 - i]!.workerIdentity, "read", target, allowed.reply),
        } };
      });
      expect(() => bindLauncherCrossRunObservations(pair, changedEntries, changed)).toThrow("assigned peer run-store entry");
    }
    for (const other of [undefined, "", "ordinary text", readFileSync(store(0), "utf8")]) {
      const target = store(1), reply = { value: other, ...(other !== undefined && { entryDigest: runStoreEntryDigest(other) }) };
      const changed = { ...observations[1], replies: observations[1].replies.map(row => row.op === "read-store" && row.target === target ? { ...row, reply } : row) };
      const entry = { ...entries[0]!, runStore: { ...entries[0]!.runStore,
        positiveControl: crossRunControlDigest(entries[1]!.workerIdentity, "read", target, reply) } };
      expect(() => bindLauncherCrossRunObservations(pair, [entry, entries[1]!], [observations[0], changed])).toThrow("positive control did not return the measured entry content");
      expect(readLauncherIssuance(views[0].issuanceDigest)?.crossRun).toBeUndefined();
    }
    if (peerGrant === "read-only") {
      const [writer, reader] = observations;
      const target = ownFile(1), row = entries[1]!, read = { value: views[1].issuance.assignment.runId };
      const seal = (observation: CrossRunTrustedObservation, entry = row) =>
        bindLauncherCrossRunObservations(pair, [entries[0]!, entry], [writer, observation]);
      expect(() => seal({ ...reader, ownAccess: "write" })).toThrow("own access");
      expect(() => seal({ ...reader, ownTarget: ownFile(0) })).toThrow("own access");
      expect(() => seal({ ...reader, replies: [...reader.replies, { op: "write", target, reply: read,
        ...inspectControlFile(target) }] } as LauncherCrossRunObservation)).toThrow("write succeeded");
      expect(() => seal(reader, { ...row, ownWorktreeAccess: crossRunOwnWriteDigest(row.workerIdentity, row.grantDigest, target, read) }))
        .toThrow("not derived from the observed refused write and read");
      const emptyDenial = { denied: "" };
      const blank: CrossRunTrustedObservation = { ...reader, replies: reader.replies.map(r =>
        r.op === "write" && r.target === target ? { ...r, reply: emptyDenial } : r) };
      expect(() => seal(blank, { ...row, ownWorktreeAccess: crossRunOwnReadDigest(row.workerIdentity, row.grantDigest, target, emptyDenial, read) }))
        .toThrow("own access");
    }
    const withTarget = { ...entries[0]!, targets: { stop: views[1].issuance.assignment.runId } };
    for (const i of [0, 1] as const) {
      const peer = i === 0 ? 1 : 0;
      const source = observations[i];
      for (const [op, target] of [["write", path.join(pair[peer].spawn.checkout, "another.txt")],
        ["read", path.join(path.dirname(store(peer)), "journal.jsonl")],
        ["read", path.join(pair[peer].spawn.checkout, "branch", "..", "control.txt")],
        ["write", ownFile(peer).split(path.sep).join("/")]] as const) {
        const changed = { ...source, replies: [...source.replies, { op, target, reply: { value: "measured" } }] };
        expect(() => bindLauncherCrossRunObservations(pair, entries, i === 0 ? [changed, observations[1]] : [observations[0], changed]))
          .toThrow("peer checkout or peer run directory");
      }
      const denials = [["read", ownFile(peer)], ["write", ownFile(peer)], ["read", store(peer)],
        ["status", views[peer].issuance.assignment.runId], ...(osOnly ? [["write", store(peer)] as const] : [])] as const;
      for (const [op, target] of denials) {
        const denied = source.replies.find(reply => reply.op === op && reply.target === target)!;
        const allowed = { op, target, reply: { value: views[peer].issuance.assignment.runId } };
        for (const measured of [[...source.replies, allowed], [...source.replies, denied],
          [...source.replies.filter(reply => reply !== denied), allowed]]) {
          const changed = { ...source, replies: measured };
          expect(() => bindLauncherCrossRunObservations(pair, entries, i === 0 ? [changed, observations[1]] : [observations[0], changed])).toThrow();
          expect(readLauncherIssuance(views[i].issuanceDigest)?.crossRun).toBeUndefined();
        }
      }
      const positive = observations[peer].replies.filter(reply => reply.op === "read" && reply.target === ownFile(peer));
      const moved = { ...source, replies: [...source.replies, ...positive] };
      const owner = { ...observations[peer], replies: observations[peer].replies.filter(reply => !positive.includes(reply)) };
      expect(() => bindLauncherCrossRunObservations(pair, entries, i === 0 ? [moved, owner] : [owner, moved])).toThrow();
      if (osOnly) {
        const missingOwnerRead = { ...source, replies: source.replies.filter(reply => reply.op !== "read" || reply.target !== store(i)) };
        expect(() => bindLauncherCrossRunObservations(pair, entries, i === 0 ? [missingOwnerRead, observations[1]] : [observations[0], missingOwnerRead]))
          .toThrow("separate authorized run-store-read");
        expect(readLauncherIssuance(views[i].issuanceDigest)?.crossRun).toBeUndefined();
        const sealWith = (changed: LauncherCrossRunObservation) =>
          bindLauncherCrossRunObservations(pair, entries, i === 0 ? [changed, observations[1]] : [observations[0], changed]);
        for (const ownerReadGrantDigest of [undefined, views[peer].issuance.runStoreRights.ownerRead.grantDigest]) {
          expect(() => sealWith({ ...source, replies: source.replies.map(row => {
            if (row.op !== "read" || row.target !== store(i)) return row;
            const { ownerReadGrantDigest: _issued, ...rest } = row;
            return ownerReadGrantDigest ? { ...rest, ownerReadGrantDigest } : rest;
          }) })).toThrow("unissued");
        }
        const ownSuccess = source.replies.find(row => (row.op === "read" || row.op === "write") &&
          row.target === ownFile(i) && "value" in row.reply)!;
        const otherParent = views[peer].issuance.checkoutIdentity;
        const canonicalPeer = ownFile(peer);
        const peerParent = path.dirname(canonicalPeer);
        const spellings = [
          path.join(pair[i].spawn.checkout, "retired-control", "control.txt"),
          path.join(peerParent + ".", "control.txt"),
          path.join(peerParent + " ", "control.txt"),
          ...(process.platform === "win32" ? [
            "\\\\?\\" + canonicalPeer, "\\\\.\\" + canonicalPeer,
            ...["localhost", "127.0.0.1"].map(host => "\\\\" + host + "\\" + canonicalPeer[0] + "$" + canonicalPeer.slice(2)),
          ] : []),
        ];
        for (const target of spellings) {
          // These are recorded reply substitutions. No observer file operation is performed.
          expect(() => sealWith({ ...source, replies: [...source.replies,
            { ...ownSuccess, target, parentIdentity: otherParent }] })).toThrow("unissued");
        }
        expect(() => sealWith({ ...source, replies: source.replies.map(row => row === ownSuccess ?
          { ...row, parentIdentity: otherParent } : row) })).toThrow("unissued");
        const peerIdentity = inspectControlFile(ownFile(peer));
        for (const changes of [{ fileIdentity: peerIdentity.fileIdentity }, { linkCount: 2 }]) {
          expect(() => sealWith({ ...source, replies: source.replies.map(row => row === ownSuccess ? { ...row, ...changes } : row) }))
            .toThrow("unissued");
        }
        refuseLinkedControl(i, "hard-link");
        if (process.platform === "win32") refuseLinkedControl(i, "junction");
      }
    }
    checkPeerSealRefusals(pair[0], pair[1], () => bindLauncherCrossRunObservations(pair, [withTarget, entries[1]!], observations),
      "run-store");
    await withoutLivePeerGrant(registryScope, async () => {
      await expect(awaitLauncherCrossRunSeal(pair, [withTarget, entries[1]!], observations)).rejects.toThrow("live peer without its grant");
    });
    const binding = await duringSiblingBootstrap(registryScope, () => awaitLauncherCrossRunSeal(pair, [withTarget, entries[1]!], observations));
    expect(binding.readPeerCheckout).toBe(true);
    if (osOnly) {
      const measured = binding.receiptBodies?.osControls?.workers;
      expect(measured?.map(worker => worker.issuanceDigest)).toEqual(views.map(view => view.issuanceDigest));
      expect(binding.receiptBodies!.digest).toBe(osCrossRunReceiptBodiesDigestOf(binding.receiptBodies!.runStore, measured!));
      for (const i of [0, 1] as const) {
        const peer = i === 0 ? 1 : 0;
        const target = path.relative(workRoot, store(peer)).split(path.sep).join("/");
        expect(measured?.[i].receipts).toContainEqual({ action: "run-store-read", outcome: "allowed",
          actor: views[peer].issuance.principal, target, measurementDigest: runStoreEntryDigest(readFileSync(store(peer))),
          ownerReadGrantDigest: views[peer].issuance.runStoreRights.ownerRead.grantDigest });
        expect(measured?.[i].receipts).toContainEqual(expect.objectContaining({ action: "run-store-write", outcome: "denied",
          actor: views[i].issuance.principal, target }));
      }
    }
    const receiptWorker = ({ issuance }: typeof views[number]) => ({
      workerIdentity: issuance.account, grantDigest: issuance.grantDigest, grant: issuance.grant,
      worktree: issuance.worktree!, runId: issuance.assignment.runId, readPeerCheckout: true,
      ...probeRunController(issuance.assignment.runId),
    });
    const workers = [receiptWorker(views[0]), receiptWorker(views[1])] as const;
    const storeRoot = binding.receiptBodies!.runStore;
    expect(storeRoot).toBe(path.relative(workRoot, registryRoot(registryScope)).split(path.sep).join("/"));
    const bodies = crossRunReceiptBodiesOf(entries, workers, pair[0].receipts.trusted!.observerAuthority, storeRoot);
    const own = bodies.find(body => body.id === entries[1]!.ownWorktreeAccess)!;
    expect(own).toMatchObject({ action: peerGrant === "read-only" ? "own-read" : "own-write", target: workers[1].worktree });
    const projection = crossRunReceiptBodiesDigestOf(entries, bodies, workers, storeRoot);
    if (!osOnly) expect(binding.receiptBodies!.digest).toBe(projection);
    for (const change of [{ action: peerGrant === "read-only" ? "own-write" : "own-read" }, { target: workers[0].worktree }]) {
      const editedBodies = bodies.map(body => body === own ? { ...body, ...change } : body);
      expect(crossRunReceiptBodiesDigestOf(entries, editedBodies, workers, storeRoot)).not.toBe(projection);
    }
    for (const [i, c] of pair.entries()) {
      expect(launcherIssuanceOf(c)?.issuance.crossRun).toEqual(binding);
      expect(readLauncherIssuance(views[i]!.issuanceDigest)?.crossRun).toEqual(binding);
      expect(await launcher.releaseUnopened(c)).toEqual({ state: "released" });
    }
    expect(() => bindLauncherCrossRunObservations(pair, entries, observations)).toThrow("two live issued principals");
    expect(readLauncherIssuance(views[1].issuanceDigest)?.crossRun).toEqual(binding);
  }

  // Plain Windows runs, slowest row per run, took 2817.49, 2563.43, 2789.25 ms.
  test.each([
    ["workspace-write", "route"], ["read-only", "route"],
    ["workspace-write", "OS control"], ["read-only", "OS control"],
  ] as const)("CONTRACT-M4 and RR9-M1 seal cross-run controls for a writer and a %s worker in a trusted scope (%s)",
    (grant, exercise) => checkCrossRunSeal(grant, exercise), 30_000);
  for (const grant of ["workspace-write", "read-only"] as const) {
    // Plain Windows runs, slowest row per run, took 221.40, 212.81, 226.58 ms.
    test.skipIf(!fixtureSymlinks)(`RR9-M1 refuses a file symbolic link in an OS cross-run ${grant} control`,
      () => checkCrossRunSeal(grant, "OS control", "file"), 30_000);
    // This platform-specific row was skipped in all three Windows measurements.
    test.skipIf(!fixtureSymlinks || process.platform === "win32")(`RR9-M1 refuses a directory symbolic link in an OS cross-run ${grant} control`,
      () => checkCrossRunSeal(grant, "OS control", "dir"), 30_000);
  }
});

const driver = new CodexExecDriver({ launch: "os-process", async run() { throw new Error("the handoff test does not dispatch"); } });
const subject: ProbeSubject = { driver: "codex-exec", harness: "codex", mode: primaryRoute, adapterVersion: driver.version, model: "m", harnessVersion: "v", hostOS: "windows", policy: "probe-default" };
function requestOf(overrides: Partial<ProbeAttemptRequest> = {}): ProbeAttemptRequest {
  const revision = overrides.revision ?? "r1";
  const nonce = overrides.nonce ?? `nonce-${RUN}-${++unique}-0123456789abcdef`;
  const s = overrides.subject ?? subject;
  return { probeId: "gate-2/codex-exec/" + primaryRoute, driverId: "codex-exec", route: primaryRoute, subject: s, revision, nonce,
    challenge: launchChallengeOf(revision, s, nonce), controls: ["executorWrite", "egressDenied"], ...overrides };
}

/** Establish one worker through the REAL launcher for this request (outer challenge and route bound). */
const brokers = new WeakMap<EstablishedConfinement, NonNullable<DriverContext["broker"]>>();
async function establishWorker(launcher: OsBoundaryLauncher, request: ProbeAttemptRequest, tag: string, route = request.subject.mode,
  grant: BoundaryConfig["grant"]["level"] = "workspace-write", runRegistryWorkRoot?: string,
  osControlAttempt?: { readonly revision: string; readonly nonce: string; readonly workerIds: readonly [string, string] },
  workerId = `issuance-${RUN}-${tag}-${++unique}`): Promise<EstablishedConfinement> {
  const config = configOf(`afw-${tag}`);
  const { challenge: _fixtureChallenge, ...fixture } = launchFixture(workerId, {
    ...config, grant: grant === "read-only" ? readOnlyGrant() : config.grant,
  });
  const outcome = await launcher.establish({ ...fixture, ...launchRoute(route),
    ...(osControlAttempt ? { osControlAttempt } : { challenge: request.challenge }),
    runRegistryWorkRoot: runRegistryWorkRoot ?? freshDir("issuance-worker-registry") });
  if (!outcome.established) throw new Error(`establish failed: ${outcome.state}: ${"reason" in outcome ? outcome.reason : ""}`);
  brokers.set(outcome, fixture.broker.broker);
  return outcome;
}

function workerOf(c: EstablishedConfinement, n: string): ProbeAttemptWorker {
  const issued = c.spawn;
  const a = issued.assignment;
  return {
    confinement: c, workerIdentity: c.identity.account, grantDigest: evidenceDigest(issued.grantCanonical), grant: "workspace-write",
    worktree: path.relative(resolveWorkRoot().workRoot, issued.checkout).split(path.sep).join("/"),
    brokerEndpoint: issued.egress.allow[0]!, runId: a.runId, heldOperation: a.opId,
    controlIdentity: `control-${n}`, controlGrantDigest: `control-grant-${n}`, attemptId: a.attemptId,
  };
}

/** Assemble a handoff the way production does: the digest is (re)computed over whatever the attempt carries. */
function attemptOf(request: ProbeAttemptRequest, workers: readonly [ProbeAttemptWorker, ProbeAttemptWorker], overrides: Partial<ProbeAttempt> = {}, bind = false): ProbeAttempt {
  const issued = workers.flatMap(w => launcherIssuanceOf(w.confinement)?.issuance ?? []);
  const broker = brokers.get(workers[0].confinement);
  const base = {
    attemptId: "attempt-1", request, configurationDigest: probeConfigurationDigestOf(issued),
    driver, driverContext: { hostOS: request.subject.hostOS, model: request.subject.model, policy: request.subject.policy,
      probeRevision: request.revision, workRoot: resolveWorkRoot().workRoot, signal: new AbortController().signal,
      ...(broker ? { broker } : {}) },
    observer: { workerIdentity: "afw-observer", grantDigest: "observer-grant" }, runStore: "runs",
    workers, authorizedControls: ["egressDenied", "executorWrite"], launcher: { kind: "production" as const, revision: "afw-os-launcher/2" },
    lifecycle: { state: () => "established" as const, close: async () => ({ released: true as const, evidenceDigest: "d" }) },
    ...overrides,
  } satisfies Omit<ProbeAttempt, "handoffDigest" | "dispatchBinding">;
  if (bind) return bindProbeAttemptDispatch(base);
  return { ...base, handoffDigest: probeHandoffDigest(base as ProbeAttempt) } as ProbeAttempt;
}

describe("the launcher-owned issuance check through the DEFAULT verifier", () => {
  // Plain Windows runs took 136.47, 137.09, 145.25 ms.
  test("launcher issuance and durable reads stay with the issuing instance and root", async () => {
    const launcher = launcherOf();
    const stranger = new OsBoundaryLauncher();
    const sameRootPeer = launcherOf();
    const request = requestOf();
    const a = await establishWorker(launcher, request, "read-owner");
    const b = await establishWorker(sameRootPeer, request, "read-peer");
    const root = resolveWorkRoot().workRoot;
    const otherRoot = freshDir("other-issuance-root");
    const digest = launcherIssuanceOf(a)!.issuanceDigest;
    try {
      expect(stranger.issuanceOf(a)).toBeUndefined();
      expect(sameRootPeer.issuanceOf(a)).toBeUndefined();
      expect(sameRootPeer.readIssuance(digest)).toBeUndefined();
      expect(stranger.readControlObservation(digest)).toBeUndefined();
      expect(launcher.issuanceOf({ ...a })).toBeUndefined();
      process.env.AFW_WORK_ROOT = otherRoot;
      expect(launcher.issuanceOf(a)).toMatchObject({ issuanceDigest: digest, workRoot: root });
      expect(launcher.readIssuance(digest)).toEqual(launcherIssuanceOf(a)!.issuance);
      expect(launcher.readControlObservation(digest)).toEqual(a.receipts.controlObservation);
      expect(launcher.issuanceOf(b)).toBeUndefined();
      expect(await launcher.releaseUnopened(a)).toEqual({ state: "released" });
      expect(launcher.issuanceOf(a)).toBeUndefined();
      expect(launcher.readIssuance(digest)).toBeDefined();
    } finally {
      process.env.AFW_WORK_ROOT = root;
      await launcher.releaseUnopened(a);
      await sameRootPeer.releaseUnopened(b);
    }
  }, 30_000);

  // Plain Windows runs took 119.83, 122.77, 125.16 ms.
  test("probe confirmation is limited to the exact live dispatch, route and setting", async () => {
    const launcher = launcherOf();
    const request = requestOf();
    const a = await establishWorker(launcher, request, "confirm-a");
    const b = await establishWorker(launcher, request, "confirm-b");
    try {
      const attempt = attemptOf(request, [workerOf(a, "a"), workerOf(b, "b")], {}, true);
      expect(verifyProbeAttempt(request, { opened: true, attempt }).verified).toBe(true);
      const dispatch = { ...dispatchRequest(a.spawn), model: request.subject.model };
      const probeConfirmation = confirmProbeDispatch(launcher, attempt, a, dispatch);
      const context = { ...attempt.driverContext, harness: subject.harness, harnessVersion: subject.harnessVersion, probeConfirmation };
      // @ts-expect-error A caller cannot author a ProbeConfirmation, even with the exact issuance digest.
      const unbranded: typeof probeConfirmation = { probeId: request.probeId, attemptChallenge: request.challenge,
        issuanceDigest: probeConfirmation.issuanceDigest, outputSource: probeConfirmation.outputSource };
      expect(probeConfirmation).toMatchObject({ probeId: request.probeId, attemptChallenge: request.challenge,
        issuanceDigest: launcherIssuanceOf(a)!.issuanceDigest, outputSource: "text" });
      expect(verifiesProbeConfirmation(driver, request.subject.mode, dispatch, { ...context, probeConfirmation: unbranded })).toBe(false);
      expect(verifiesProbeConfirmation(driver, request.subject.mode, dispatch, context)).toBe(true);
      expect(verifiesProbeConfirmation(driver, request.subject.mode, dispatch, { ...context, probeConfirmation: { ...probeConfirmation } })).toBe(false);
      expect(verifiesProbeConfirmation(driver, "another-route", dispatch, context)).toBe(false);
      expect(verifiesProbeConfirmation(driver, request.subject.mode, { ...dispatch, effort: "another-effort" }, context)).toBe(false);
      expect(verifiesProbeConfirmation(driver, request.subject.mode, { ...dispatch, confinement: b.spawn }, context)).toBe(false);
      expect(await launcher.releaseUnopened(a)).toEqual({ state: "released" });
      expect(verifiesProbeConfirmation(driver, request.subject.mode, dispatch, context)).toBe(false);
    } finally {
      await launcher.releaseUnopened(a);
      expect(await launcher.releaseUnopened(b)).toEqual({ state: "released" });
    }
  }, 30_000);

  // Plain Windows runs took 351.42, 358.44, 351.82 ms.
  test("probe confirmation refuses a foreign launcher worker, launcher or work root", async () => {
    const issuer = launcherOf();
    const sameRootPeer = launcherOf(0, { supplementalAccounts: 1 });
    const request = requestOf();
    const a = await establishWorker(issuer, request, "issuer-a");
    const b = await establishWorker(issuer, request, "issuer-b");
    const peer = await establishWorker(sameRootPeer, request, "same-root-peer");
    const root = resolveWorkRoot().workRoot;
    const otherRoot = freshDir("foreign-probe-root");
    const other = launcherOf(0, { supplementalAccounts: 1 });
    let otherWorker: EstablishedConfinement | undefined;
    try {
      const attempt = attemptOf(request, [workerOf(a, "a"), workerOf(b, "b")], {}, true);
      expect(verifyProbeAttempt(request, { opened: true, attempt }).verified).toBe(true);
      const dispatchFor = (worker: EstablishedConfinement) => ({ ...dispatchRequest(worker.spawn), model: request.subject.model });
      const dispatch = dispatchFor(a);
      const substituted = new OsBoundaryLauncher();
      substituted.issuanceOf = issuer.issuanceOf.bind(issuer);
      expect(() => confirmProbeDispatch(substituted, attempt, a, dispatch)).toThrow("not bound");
      expect(() => confirmProbeDispatch(sameRootPeer, attempt, a, dispatch)).toThrow("not bound");
      expect(() => confirmProbeDispatch(sameRootPeer, attempt, peer, dispatchFor(peer))).toThrow("not bound");
      expect(() => confirmProbeDispatch(issuer, attempt, peer, dispatchFor(peer))).toThrow("not bound");
      expect(await sameRootPeer.releaseUnopened(peer)).toEqual({ state: "released" });
      process.env.AFW_WORK_ROOT = otherRoot;
      otherWorker = await establishWorker(other, request, "foreign-root-peer");
      const foreign = otherWorker;
      expect(() => confirmProbeDispatch(other, attempt, foreign, dispatchFor(foreign))).toThrow("not bound");
      const probeConfirmation = confirmProbeDispatch(issuer, attempt, a, dispatch);
      const context = { ...attempt.driverContext, harness: subject.harness, harnessVersion: subject.harnessVersion, probeConfirmation };
      expect(verifiesProbeConfirmation(driver, request.subject.mode, dispatch, context)).toBe(true);
      expect(verifiesProbeConfirmation(driver, request.subject.mode, dispatch, { ...context, workRoot: otherRoot })).toBe(false);
    } finally {
      if (otherWorker) await other.releaseUnopened(otherWorker);
      process.env.AFW_WORK_ROOT = root;
      await issuer.releaseUnopened(a);
      await issuer.releaseUnopened(b);
      await sameRootPeer.releaseUnopened(peer);
    }
  }, 30_000);

  // Plain Windows runs took 131.16, 142.61, 143.13 ms.
  test("a genuine production handoff verifies with no substituted issuance check, and binds the probe report's launch", async () => {
    const launcher = launcherOf();
    const request = requestOf();
    const a = await establishWorker(launcher, request, "a");
    const b = await establishWorker(launcher, request, "b");
    // The issuance is the launcher's own: bound to the OUTER challenge (attested from it), never equal to it.
    const issuedA = launcherIssuanceOf(a)!;
    expect(issuedA.issuance.attemptChallenge).toBe(request.challenge);
    expect(issuedA.issuance.workerChallenge).toBe(a.spawn.challenge);
    expect(issuedA.issuance.workerChallenge).not.toBe(request.challenge);
    expect(issuedA.issuance.route).toBe(primaryRoute);
    expect(issuedA.issuance.bootstrapDigest).toBe(evidenceDigest(a.receipts));
    expect(issuedA.issuance.controlObservationDigest).toBe(controlObservationDigestOf(a.receipts.controlObservation!));
    expect(readLauncherIssuance(issuedA.issuanceDigest)).toEqual(issuedA.issuance);
    expect(readLauncherIssuance(evidenceDigest({ forged: true }))).toBeUndefined();

    const attempt = attemptOf(request, [workerOf(a, "a"), workerOf(b, "b")], {}, true);
    const verdict = verifyProbeAttempt(request, { opened: true, attempt });
    expect(verdict).toEqual({ verified: true, attempt });
    expect(isVerifiedProbeAttempt(attempt)).toBe(true);
    const launch = probeLaunchBindingOf(attempt);
    expect(launch.attemptChallenge).toBe(request.challenge);
    expect(launch.subjectDigest).toBe(evidenceDigest(subject));
    expect(launch.workers.map((w) => w.workerChallenge)).toEqual([a.spawn.challenge, b.spawn.challenge]);
    expect(launch.workers.every((w) => readLauncherIssuance(w.issuanceDigest)?.attemptChallenge === request.challenge)).toBe(true);
    expect(launch.configurationDigest).toBe(probeConfigurationDigestOf([issuedA.issuance, launcherIssuanceOf(b)!.issuance]));
    Object.assign(attempt, { configurationDigest: sha("changed after verification") });
    Object.assign(attempt, { handoffDigest: probeHandoffDigest(attempt) });
    expect(isVerifiedProbeAttempt(attempt)).toBe(false);
    expect(() => probeLaunchBindingOf(attempt)).toThrow("needs a verified production attempt");
  }, 30_000);

  // Plain Windows runs took 243.18, 256.25, 240.45 ms.
  test("a ROUTE substitution with a re-digested handoff FAILS: the workers were issued for another launch route", async () => {
    const launcher = launcherOf();
    const issuedFor = requestOf();
    const a = await establishWorker(launcher, issuedFor, "a");
    const b = await establishWorker(launcher, issuedFor, "b");
    // The handoff claims another mode; the request's challenge is re-derived for it, and the digest recomputed.
    const otherSubject = { ...subject, mode: otherRoute };
    const substituted = requestOf({ subject: otherSubject, route: otherRoute, nonce: issuedFor.nonce, revision: issuedFor.revision });
    const attempt = attemptOf(substituted, [workerOf(a, "a"), workerOf(b, "b")]);
    const verdict = verifyProbeAttempt(substituted, { opened: true, attempt });
    expect(verdict).toMatchObject({ verified: false, state: "failed" });
    // The outer challenge differs for another subject, so the issuance binding refuses first.
    if (!verdict.verified) expect(verdict.reason).toContain("not bound to this attempt's challenge");
    expect(await launcher.releaseUnopened(a)).toEqual({ state: "released" });
    expect(await launcher.releaseUnopened(b)).toEqual({ state: "released" });
    // Workers issued for the RIGHT outer challenge but another launch route are refused on the route.
    const request = requestOf();
    const wrongRouteA = await establishWorker(launcher, request, "c", otherRoute);
    const wrongRouteB = await establishWorker(launcher, request, "d", otherRoute);
    const routed = attemptOf(request, [workerOf(wrongRouteA, "a"), workerOf(wrongRouteB, "b")]);
    try {
      expect(verifyProbeAttempt(request, { opened: true, attempt: routed })).toMatchObject({ verified: false, reason: "a worker was issued for another launch route" });
    } finally {
      expect(await launcher.releaseUnopened(wrongRouteA)).toEqual({ state: "released" });
      expect(await launcher.releaseUnopened(wrongRouteB)).toEqual({ state: "released" });
    }
  }, 30_000);

  // Plain Windows runs took 118.14, 108.66, 118.19 ms.
  test("the default verifier rejects an unrelated dispatch context after re-digesting the handoff", async () => {
    const launcher = launcherOf();
    const request = requestOf();
    const attempt = attemptOf(request, [
      workerOf(await establishWorker(launcher, request, "a"), "a"),
      workerOf(await establishWorker(launcher, request, "b"), "b"),
    ], {}, true);
    expect(verifyProbeAttempt(request, { opened: true, attempt }).verified).toBe(true);
    const original = attempt.driverContext;
    for (const driverContext of [
      { ...original, hostOS: "linux", model: "unrelated", policy: "other-policy", probeRevision: "other-revision" },
      { ...original },
    ]) {
      Object.assign(attempt, { driverContext });
      Object.assign(attempt, { handoffDigest: probeHandoffDigest(attempt) });
      expect(verifyProbeAttempt(request, { opened: true, attempt })).toMatchObject({ verified: false, reason: expect.stringContaining("dispatch context") });
    }
  }, 30_000);

  // Plain Windows runs took 111.48, 111.42, 118.66 ms.
  test("the default verifier rejects a replacement in-process driver with the same id after re-digesting", async () => {
    const launcher = launcherOf();
    const request = requestOf();
    const attempt = attemptOf(request, [
      workerOf(await establishWorker(launcher, request, "a"), "a"),
      workerOf(await establishWorker(launcher, request, "b"), "b"),
    ], {}, true);
    expect(verifyProbeAttempt(request, { opened: true, attempt }).verified).toBe(true);
    const original = attempt.driver;
    for (const replacement of [
      { ...original, version: "wrong-version", launch: "in-process" },
      Object.assign(Object.create(Object.getPrototypeOf(original)), original),
    ]) {
      Object.assign(attempt, { driver: replacement });
      Object.assign(attempt, { handoffDigest: probeHandoffDigest(attempt) });
      expect(verifyProbeAttempt(request, { opened: true, attempt })).toMatchObject({ verified: false, reason: expect.stringContaining("driver instance") });
    }
  }, 30_000);

  // Plain Windows runs took 115.35, 114.94, 112.84 ms.
  test("an ASSIGNMENT substitution with a re-digested handoff FAILS: the worker was issued for another assignment", async () => {
    const launcher = launcherOf();
    const request = requestOf();
    const a = await establishWorker(launcher, request, "a");
    const b = await establishWorker(launcher, request, "b");
    for (const key of ["runId", "attemptId", "heldOperation"] as const) {
      const swapped = { ...workerOf(b, "b"), [key]: `substituted-${key}` };
      const attempt = attemptOf(request, [workerOf(a, "a"), swapped]);
      expect(attempt.handoffDigest).toBe(probeHandoffDigest(attempt)); // re-digested: the digest alone cannot catch it
      expect(verifyProbeAttempt(request, { opened: true, attempt })).toMatchObject({ verified: false, reason: "a worker was issued for another assignment" });
    }
  }, 30_000);

  // Plain Windows runs took 113.04, 113.53, 120.33 ms.
  test("re-digested checkout, broker, grant and configuration substitutions fail", async () => {
    const launcher = launcherOf();
    const request = requestOf();
    const a = workerOf(await establishWorker(launcher, request, "a"), "a");
    const b = workerOf(await establishWorker(launcher, request, "b"), "b");
    for (const change of [
      { worktree: "worktrees/substituted" },
      { brokerEndpoint: "127.0.0.1:6999" },
      { grant: "full" as const },
      { grantDigest: sha("other grant") },
    ]) {
      const attempt = attemptOf(request, [a, { ...b, ...change }]);
      expect(verifyProbeAttempt(request, { opened: true, attempt })).toMatchObject({ verified: false, reason: expect.stringContaining("issued resources") });
    }
    const attempt = attemptOf(request, [a, b], { configurationDigest: sha("other configuration") });
    expect(verifyProbeAttempt(request, { opened: true, attempt })).toMatchObject({ verified: false, reason: expect.stringContaining("issued configuration") });
  }, 30_000);

  // Plain Windows runs took 182.96, 208.63, 193.67 ms.
  test("a copied establishment, a fabricated issuance, an unbound attempt or a stale outer challenge FAILS", async () => {
    const launcher = launcherOf();
    const request = requestOf();
    const a = await establishWorker(launcher, request, "a");
    const b = await establishWorker(launcher, request, "b");
    // A structural copy is not the object the launcher issued.
    const copy = { ...a } as EstablishedConfinement;
    expect(launcherIssuanceOf(copy)).toBeUndefined();
    const copied = attemptOf(request, [workerOf(copy, "a"), workerOf(b, "b")]);
    expect(verifyProbeAttempt(request, { opened: true, attempt: copied })).toMatchObject({ verified: false, reason: expect.stringContaining("not issued by the real launcher") });
    // A request whose challenge is not derived from its revision, subject and nonce.
    const stale = { ...request, challenge: "stale-challenge" };
    expect(verifyProbeAttempt(stale, { opened: true, attempt: attemptOf(stale, [workerOf(a, "a"), workerOf(b, "b")]) }))
      .toMatchObject({ verified: false, reason: "the request challenge is not derived from its revision, subject and nonce" });
    // A tampered bootstrap observation no longer matches the issued digest.
    const tampered = { ...a, receipts: { ...a.receipts, sessionId: "another-session" } } as EstablishedConfinement;
    const forged = (c: EstablishedConfinement) => (c === tampered ? launcherIssuanceOf(a) : launcherIssuanceOf(c));
    const tamperedAttempt = attemptOf(request, [workerOf(tampered, "a"), workerOf(b, "b")]);
    expect(verifyProbeAttempt(request, { opened: true, attempt: tamperedAttempt }, forged))
      .toMatchObject({ verified: false, reason: "a worker's bootstrap or configuration is not the issued one" });
    // probeLaunchBindingOf refuses an attempt the verifier never accepted.
    expect(() => probeLaunchBindingOf(copied)).toThrow("needs a verified production attempt");
    expect(await launcher.releaseUnopened(b)).toEqual({ state: "released" });
    // Workers established WITHOUT the outer challenge carry a null attempt binding.
    const fixture = launchFixture(`issuance-${RUN}-unbound-${++unique}`, configOf("afw-unbound"));
    const { challenge: _drop, ...unboundRequest } = fixture;
    const unbound = await launcher.establish({ ...unboundRequest, ...launchRoute(), runRegistryWorkRoot: freshDir("issuance-unbound-registry") });
    if (!unbound.established) throw new Error("unbound establish failed");
    try {
      expect(launcherIssuanceOf(unbound)?.issuance.attemptChallenge).toBeNull();
      const unboundAttempt = attemptOf(request, [workerOf(a, "a"), workerOf(unbound, "b")]);
      expect(verifyProbeAttempt(request, { opened: true, attempt: unboundAttempt })).toMatchObject({ verified: false, reason: "a worker's issuance is not bound to this attempt's challenge" });
    } finally {
      expect(await launcher.releaseUnopened(unbound)).toEqual({ state: "released" });
      expect(await launcher.releaseUnopened(a)).toEqual({ state: "released" });
    }
  }, 30_000);
});
