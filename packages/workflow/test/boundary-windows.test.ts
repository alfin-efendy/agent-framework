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

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import {
  controlObservationDigestOf, controlObservationOf, evidenceDigest, isProvisioningItemId, validate,
  type ControlObservation,
} from "@afw/schemas";
import capabilityFixture from "../../schemas/test-fixtures/capability-record/good.json";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";
import {
  installConfinedChildCreator, launcherIssuanceOf, NON_WINDOWS_BACKEND_PREREQUISITE, OsBoundaryLauncher,
  type EffectiveLaunchDescriptor, type EstablishedConfinement,
} from "../src/boundary/os-launcher.ts";
import {
  crossRunEntriesError, probeCrossRunControlDenial, verifyBootstrapObservation, verifyTrustedBootstrapObservation,
  type CrossRunTrustedObservation,
} from "../src/boundary/bootstrap-probe.ts";
import { createWorkerProfile } from "../src/boundary/worker-profile.ts";
import { WindowsConfinementApplier } from "../src/boundary/windows/applier.ts";
import { distinctCrossRunWorkers, WindowsBootstrapRunner, type WindowsCrossRunWorker } from "../src/boundary/windows/bootstrap-runner.ts";
import { WindowsBrokerPrincipalResolver } from "../src/boundary/windows/broker-principal.ts";
import { WindowsConfinedChildCreator } from "../src/boundary/windows/creator.ts";
import { JobObjectFenceObserver } from "../src/boundary/windows/fence-observer.ts";
import { revokingIdentitySource } from "../src/boundary/windows/identity.ts";
import { createWindowsBoundary, runSamePrincipalMechanismSelfTest } from "../src/boundary/windows/index.ts";
import { workerCredentialRef } from "../src/boundary/windows/provisioning.ts";
import { FILE_ACCESS, WindowsApiError } from "../src/boundary/windows/win-api.ts";
import { grantCanonicalString, readOnlyGrant, workspaceWriteGrant, type Grant } from "../src/permissions/grant.ts";
import { FakeWindowsApi, launchFixture, offlinePool, probeProgram, type ProbeScenario } from "./_boundary-doubles.ts";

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
}

function rig(options: { scenario?: ProbeScenario; live?: boolean; accounts?: readonly string[] } = {}): Rig {
  const root = mkdtempSync(path.join(resolveWorkRoot().workRoot, "suites", "win-backend-"));
  for (const dir of ["worktrees", "runs", "homes", "worker-leases"]) mkdirSync(path.join(root, dir), { recursive: true });
  const api = new FakeWindowsApi();
  const accounts = options.accounts ?? [`afw-w1-${RUN}-${++unique}`, `afw-w2-${RUN}-${unique}`];
  const sids = accounts.map((_, i) => `S-1-5-21-100-200-300-${2001 + unique * 10 + i}`);
  accounts.forEach((account, i) => {
    api.accounts.set(account, sids[i]!);
    api.credentials.set(workerCredentialRef(account), account);
  });
  api.firewall = sids.map((sid) => ({ name: sid, enabled: true, direction: "outbound", action: "block", localUser: `O:LSD:(A;;CC;;;${sid})`, remoteAddresses: ["Any"] }));
  api.program = () => probeProgram(options.scenario);
  const applier = new WindowsConfinementApplier({ api, workRoot: root });
  const brokers = new WindowsBrokerPrincipalResolver(api);
  const creator = new WindowsConfinedChildCreator({ api, applier, brokerPrincipals: brokers,
    environment: { PATH: "system-path", SystemRoot: "system-root", AFW_TEST_PROVIDER_KEY: "never-inherited" },
    digestFile: () => PINNED, resolveExecutable: () => process.execPath });
  const runner = new WindowsBootstrapRunner({ api, creator, workRoot: root, environment: { AFW_EGRESS_PROBE_DESTINATION: DESTINATION },
    connect: async () => options.live ?? true, stageTimeoutMs: 5_000 });
  const fence = new JobObjectFenceObserver(api, creator, applier);
  const pool = offlinePool(accounts, root, (account) => api.accounts.get(account)!);
  const launcher = new OsBoundaryLauncher({ platform: "win32", identitySource: revokingIdentitySource(pool, (id) => creator.releaseWorker(id)),
    applier, bootstrapRunner: runner, fenceObserver: fence });
  installConfinedChildCreator(launcher, creator);
  return { root, api, applier, brokers, creator, runner, fence, launcher, sids };
}

function request(r: Rig, tag: string, grant: Grant = workspaceWriteGrant()) {
  const checkout = path.join(r.root, "worktrees", `run-${tag}`);
  mkdirSync(checkout, { recursive: true });
  const fixture = launchFixture(`w-${RUN}-${tag}-${++unique}`, { grant, workerAccount: "requested", worktreePath: checkout,
    brokerEndpoint: "127.0.0.1:1", jobObject: "afw-job-" + tag });
  return { ...fixture, executableRevision: PINNED, route: "stream", challenge: evidenceDigest({ outer: tag, RUN }) };
}

async function establish(r: Rig, tag: string, grant?: Grant): Promise<EstablishedConfinement> {
  const outcome = await r.launcher.establish(request(r, tag, grant));
  if (!outcome.established) throw new Error(`establish failed (${outcome.state}): ${outcome.reason}`);
  return outcome;
}

const settle = () => Bun.sleep(40);
const indexAfter = (calls: readonly string[], name: string, from: number) => calls.indexOf(name, from);

describe("the Windows confined child creator over the WindowsApi shim", () => {
  test("establish logs the ISSUED principal on, wipes the secret, and resumes each suspended stage only after its job assignment is confirmed", async () => {
    const r = rig();
    const outcome = await establish(r, "order");
    const calls = r.api.calls;
    // The session: envelope first, then the logon by reference, the principal check and the observer's default access.
    const session = ["firewallRules", "enablePrivileges", "readCredential", "logonWorker", "tokenUserSid", "currentUserSid", "setTokenDefaultAccess"];
    let at = 0;
    for (const name of session) { at = indexAfter(calls, name, at); expect(at).toBeGreaterThanOrEqual(0); }
    expect(calls.indexOf("setFileAce")).toBeLessThan(calls.indexOf("logonWorker"));
    // Each of the two stages: a fresh restricted job, verified limits, three pipes, a suspended child, assignment, confirmation, resume.
    const spawn = ["createJob", "configureJob", "restrictJobUi", "jobLimits", "createPipe", "createPipe", "createPipe", "selfInJob", "createProcess", "assignToJob", "inJob", "resumeThread"];
    let from = 0;
    for (let stage = 0; stage < 2; stage++) {
      for (const name of spawn) { from = indexAfter(calls, name, from); expect(from).toBeGreaterThanOrEqual(0); }
    }
    expect(r.api.processes).toHaveLength(2);
    for (const p of r.api.processes) {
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
    expect(serialized).not.toContain(r.root); // no machine path in the observation records
  });

  test("a substituted control result is rejected against the real observation (verification and the launcher-hashed digest)", async () => {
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
    const boot = { sentinelUnchanged: true as const, newTargetAbsent: true as const,
      controls: Object.fromEntries(roles.map((role) => [role, observation.controls[role].id])) } as never;
    const serialize = (o: ControlObservation) => roles.map((role) => ({ ...o.controls[role], challenge, configurationDigest }));
    const issued = launcherIssuanceOf(outcome)!.issuance.controlObservationDigest;
    expect(controlObservationDigestOf(controlObservationOf(boot, serialize(observation)))).toBe(issued!);
    expect(controlObservationDigestOf(controlObservationOf(boot, serialize(moved)))).not.toBe(issued!);
    expect(controlObservationDigestOf(controlObservationOf(boot, serialize(passed)))).not.toBe(issued!);
  });

  const failingCalls = ["firewallRules", "setFileAce", "enablePrivileges", "readCredential", "logonWorker", "tokenUserSid", "setTokenDefaultAccess",
    "createJob", "configureJob", "restrictJobUi", "jobLimits", "createPipe", "createProcess", "assignToJob", "inJob", "resumeThread", "processIdentity"];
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

  test("the bootstrap fails for a test-double opener, a dead destination, a mismatched profile and an unwitnessed outside write", async () => {
    for (const [scenario, live, expected] of [
      [{ home: "another-home" }, true, "profile home"],
      [{}, false, "not live"],
      [{ claimWithoutWrite: true }, true, "executor did not deny"],
      [{ hookDecision: "allow" }, true, "hook did not deny"],
      [{ egressCode: "ECONNREFUSED" }, true, "policy-denied"],
      [{ brokerStatus: 403 }, true, "broker"],
      [{ harnessStarts: false }, true, "pinned harness"],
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
  });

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
    r.creator.releaseWorker(descriptor.workerId);
    await settle();
    expect(r.api.leaked()).toEqual([]);
  });

  test("an established worker that never received its work child is released without any fence witness; an opened one is not", async () => {
    const r = rig();
    const unopened = await establish(r, "unopened");
    const tokens = [...r.api.tokens.keys()];
    // A live receiver keeps the lease until the OS reports its job empty.
    const receiver = await r.creator.receiver(unopened.spawn);
    expect(r.creator.releaseUnopened(unopened.spawn)).toBe(false);
    await receiver.cancel();
    expect(r.creator.releaseUnopened(unopened.spawn)).toBe(true);
    expect(tokens.some((token) => r.api.open.has(token))).toBe(false);
    expect((r.api.aces.get(path.resolve(unopened.spawn.checkout)) ?? []).some((ace) => ace.allow)).toBe(false);
    expect(r.fence.observe(unopened.spawn.assignment)).toBeUndefined(); // no witness is ever claimed
    const opened = await establish(r, "opened");
    const child = await r.creator.open(opened.spawn, ["--print"]);
    expect(r.creator.releaseUnopened(opened.spawn)).toBe(false);
    // Even once the work child's job is empty, only the fence path may release it.
    await child.cancel();
    expect(r.creator.releaseUnopened(opened.spawn)).toBe(false);
    expect(r.fence.observe(opened.spawn.assignment)?.observation).toBe("terminated");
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

describe("the Job Object fence observer", () => {
  test("a lingering created child is FENCED (write grant revoked and verified, job terminated); an empty job is TERMINATED", async () => {
    const r = rig();
    const a = await establish(r, "fence-a");
    expect(r.fence.observe(a.spawn.assignment)).toBeUndefined(); // nothing created yet
    await r.creator.open(a.spawn, ["--print"]);
    const fenced = r.fence.observe(a.spawn.assignment)!;
    expect(fenced).toMatchObject({ observation: "fenced", jobObject: a.spawn.jobObject, challenge: a.spawn.challenge });
    expect(fenced.evidence).toMatch(/^sha-256:[a-f0-9]{64}$/);
    const checkoutAces = r.api.aces.get(path.resolve(a.spawn.checkout)) ?? [];
    expect(checkoutAces.some((ace) => ace.allow && ace.sid === r.sids[0])).toBe(false);
    const b = await establish(r, "fence-b");
    const child = await r.creator.open(b.spawn, ["--print"]);
    await child.cancel();
    const terminated = r.fence.observe(b.spawn.assignment)!;
    expect(terminated).toMatchObject({ observation: "terminated", jobObject: b.spawn.jobObject });
    expect(terminated.evidence).not.toBe(fenced.evidence);
  });
});

describe("the broker principal resolver", () => {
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
    await r.creator.bootstrap(frozenDescriptor(r, "outside-jobs"), "probe");
    r.api.tcp.set("127.0.0.1:50003", r.api.processes.at(-1)!.pid);
    expect(r.brokers.resolve({ address: "127.0.0.1", port: 50003 })).toBeUndefined();
    // A process of another principal (the supervisor's own) is refused.
    const pipe = r.api.createPipe(false);
    const own = r.api.createProcess({ application: process.execPath, argv: [process.execPath], environment: {}, cwd: r.root,
      stdio: [pipe.child, pipe.child, pipe.child], breakawayFromParentJob: false });
    r.api.tcp.set("127.0.0.1:50004", own.pid);
    expect(r.brokers.resolve({ address: "127.0.0.1", port: 50004 })).toBeUndefined();
    // A released lease resolves to nothing.
    await receiver.cancel();
    r.creator.releaseWorker(outcome.spawn.workerId);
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
    expect(r.api.calls.filter((c) => c === "setFileAce").length - before).toBe(2); // only its own checkout and profile grants
    const fence = r.applier.fenceWrites(descriptor);
    expect(fence).toMatch(/^sha-256:/);
    r.applier.release(descriptor);
    expect((r.api.aces.get(path.resolve(descriptor.profile.directory)) ?? []).some((ace) => ace.allow && ace.sid === sid)).toBe(false);
  });

  test("a read-only grant gets read/execute only, and a missing per-SID egress rule refuses before any ACL change", () => {
    const r = rig();
    const readOnly = frozenDescriptor(r, "read-only", { writable: false });
    r.applier.apply(readOnly);
    const ace = (r.api.aces.get(path.resolve(readOnly.checkout)) ?? []).find((a) => a.allow && a.sid === r.sids[0]);
    expect(ace?.mask).toBe(FILE_ACCESS.READ_EXECUTE);
    const strict = rig();
    strict.api.firewall = [];
    expect(() => strict.applier.apply(frozenDescriptor(strict, "no-egress"))).toThrow("os.egress-rule-group");
    expect(strict.api.calls).not.toContain("setFileAce");
  });
});

describe("the cross-run receivers act AS the issued worker principal", () => {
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
    const fileOf = (c: EstablishedConfinement) => path.join(c.spawn.checkout, "control");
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
    // Without the peer-checkout slot the entries stay schema-valid on the capability record.
    const plain = entries.map(({ peerWorktreeRead: _drop, ...rest }) => rest);
    const capability = structuredClone(capabilityFixture) as unknown as { executionBoundary: Record<string, unknown> };
    capability.executionBoundary.crossRunControlDenial = plain;
    expect(validate("capability-record", capability).ok).toBe(true);
    await Promise.all(workers.map((worker) => worker.close()));
  });
});

describe("the production construction always supplies every backend", () => {
  const workRoot = () => mkdtempSync(path.join(resolveWorkRoot().workRoot, "suites", "win-prod-"));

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
      "os.worker-credential-refs", "os.process-creation-right", "os.egress-rule-group"]);
  });

  test("with an available identity pool every backend is present: provisioned, and an establishment failure is `failed`, never unsupported", async () => {
    const root = workRoot();
    const pool = offlinePool([`afw-prod-${RUN}-a`, `afw-prod-${RUN}-b`], root, (account) => "S-1-5-21-9-9-9-" + (account.endsWith("a") ? "1" : "2"));
    const { launcher } = createWindowsBoundary({ platform: "win32", workRoot: root, environment: {}, identitySource: pool });
    expect(launcher.provisioned()).toBe(true);
    const outcome = await launcher.establish(request({ root } as Rig, "prod-failed"));
    expect(outcome).toMatchObject({ established: false, state: "failed" });
    expect(pool.activeCount()).toBe(0);
  });

  test("no barrel exports the creator class, the install seam or a test double", async () => {
    const boundary = await import("../src/boundary/index.ts");
    const windows = await import("../src/boundary/windows/index.ts");
    for (const name of ["WindowsConfinedChildCreator", "installConfinedChildCreator", "FakeWindowsApi", "probeProgram", "windowsApi"]) {
      expect(name in boundary).toBe(false);
      expect(name in windows).toBe(false);
    }
  });
});

describe("the same-principal mechanism self-test (deliverable, never os-enforced)", () => {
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
    const root = mkdtempSync(path.join(resolveWorkRoot().workRoot, "suites", "probe-program-"));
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
    expect(await ask({ op: "launch", executable: process.execPath, args: ["--version"] })).toMatchObject({ ok: false, code: "unsupported" });
    child.stdin.write(JSON.stringify({ op: "exit" }) + "\n");
    child.stdin.end();
    expect(await child.exited).toBe(0);
    expect(readFileSync(path.join(checkout, "own.txt"), "utf8")).toBe("own");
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
  return freeze({
    osEnforced: true, workerId: "w-" + id, account, principal: r.api.accounts.get(account)!.toLowerCase(),
    assignment: { runId: "run-" + id, opId: "op-" + id, attemptId: "att-" + id, branch: "b", expectedBase: "a".repeat(40), permitted: [],
      checker: { id: "c", revision: 1, digest: "sha-256:" + "0".repeat(64) }, inputDigest: "sha-256:" + "1".repeat(64), deadlineAt: Date.now() + 60_000 },
    stepId: "step", jobObject: "job-" + id, checkout, breakaway: "disabled", writableRoots: writable ? [checkout] : [],
    egress: { mode: "default-deny", allow: ["127.0.0.1:5555"] }, profile, route: "stream", executable: process.execPath,
    executableRevision: overrides.executableRevision ?? PINNED, grantCanonical: grantCanonicalString(grant), launcherRevision: "afw-os-launcher/2",
    challenge: "challenge-" + id, outputSource: "text",
  }) as unknown as EffectiveLaunchDescriptor;
}
