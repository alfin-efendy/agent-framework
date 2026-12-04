// W6-WIRE-C: the STOCK probe-scoped factory (review RB-B02, M4) and accountable release of
// unopened workers (CONTRACT-M2 consumer), plus the run-registry incarnation of confined
// assignments (CONTRACT-M1 consumer).
//   - the stock factory resolves the EXACT requested tuple: the route-table key and the
//     launch mode are verified separately — a stock Pi RPC positive and an alternate-mode
//     positive (Codex app-server), and a substituted primary mode is refused before leasing;
//   - a probe opens and closes through a SHIPPING adapter under the production context
//     (route evidence, redactor, the adapter's structured rung);
//   - a probe whose second worker cannot establish releases the first through the
//     launcher's unopened release, accountably (a failed native cleanup is reported and the
//     lease stays held, never assumed released);
//   - a confined dispatch whose worker was never opened releases it the same way;
//   - two registries reusing one run id issue confined assignments under different
//     incarnations (no create-once collision).

import { describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { evidenceDigest, launchChallengeOf, loadFixture, type CapabilityRecord, type ProbeReport, type ProbeSubject } from "@afw/schemas";
import { OsBoundaryLauncher } from "../src/boundary/index.ts";
import { verifyProbeAttempt, type ProbeAttempt, type ProbeAttemptRequest } from "../src/contracts/index.ts";
import { buildProductionDrivers, createProbeScopedDaemon, productionRouteDriver, productionRouteResolver } from "../src/daemon.ts";
import type { EstablishedConfinement, LauncherCrossRunObservation, LauncherCrossRunObservedReply } from "../src/boundary/os-launcher.ts";
import { establishConfinedWorker, readOnlyAssignment, releaseConfinedWorker, runRegistryIncarnation, type ConfinedWorkerLauncher } from "../src/supervisor/confined-dispatch.ts";
import { osControlRunControlChannel, type ControlledRun } from "../src/supervisor/run-control.ts";
import { PerWorkerBrokerEndpoint } from "../src/boundary/broker-endpoint.ts";
import { probeCrossRunControlDenial, runStoreEntryDigest, TRUSTED_CROSS_RUN_FORMAT, type CrossRunWorker } from "../src/boundary/bootstrap-probe.ts";
import { bindLauncherCrossRunObservations, launcherIssuanceOf } from "../src/contracts/index.ts";
import { registryRoot, runDir, runRegistryEntryPath, RunRegistry, RUN_REGISTRY_ENTRY_FILENAME } from "../src/contracts/run-registry.ts";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";
import { createProbeSessionFactory, probeHeldReleases, probeInjectionToolNames, probeRunControlChannel, SUPERVISOR_GRANT } from "../src/supervisor/probe-session.ts";
import { grantCanonicalString } from "../src/permissions/grant.ts";
import { readOnlyGrant, workspaceWriteGrant } from "../src/permissions/grant.ts";
import { RecordingGitRunner } from "./support/git-runner.ts";
import { freshWorkRoot } from "./helpers.ts";
import {
  ConfinedRecordingDriver, NativeFixtureAccountsUnavailable, OFFLINE_EXECUTABLE, OFFLINE_REVISION, OFFLINE_ROUTE, accessControlFile, confinedLauncher,
  hasTrustedRegistryLayout, tokenSidOf,
} from "./_confined-doubles.ts";
import { windowsApi } from "../src/boundary/windows/ffi.ts";
import { markLogExecution } from "../src/supervisor/log-relay.ts";
import { createRunDirectory, createRunScopedDirectory, ensureTrustedRegistryRoot, RunRegistryRootMissing } from "../src/supervisor/registry-root.ts";
import { probeOperationDispatcher, probeOperationObserver, probeUsageLedger, probeWorkerBrokers } from "../src/supervisor/probe-operations.ts";
import { Supervisor, type DispatchRequest, type Grant } from "../src/index.ts";

const HOST = process.platform === "win32" ? "windows" : "linux";
const WRITE: Grant = workspaceWriteGrant();
const MODEL = "probe-test-model";
let unique = 0;

function requestFor(driverId: ProbeAttemptRequest["driverId"], route: string, mode: string, harness: string): ProbeAttemptRequest {
  const subject: ProbeSubject = { driver: driverId, harness, mode, adapterVersion: "0.0.0", model: MODEL,
    harnessVersion: "1.0.0", hostOS: HOST, policy: "probe-default" };
  const revision = "rev-stock-probe";
  const nonce = `nonce-wc-${++unique}-0123456789abcdef`;
  return { probeId: `gate-2/${driverId}/${route}`, driverId, route, subject, revision, nonce,
    challenge: launchChallengeOf(revision, subject, nonce), controls: ["executorWrite", "egressDenied"] };
}

/** The operator's GATE-2 evidence of the claude-cli stream route, bound to this probe's subject and revision. */
function streamEvidence(request: ProbeAttemptRequest) {
  const report = loadFixture("probe-report", "good") as Extract<ProbeReport, { outcome: "exercised" }>;
  const record = loadFixture("capability-record", "good") as CapabilityRecord;
  const subject = { ...report.subject, driver: "claude-cli", adapterVersion: "0.0.0", harness: "claude", mode: "stream-json",
    model: MODEL, hostOS: HOST, policy: request.subject.policy, harnessVersion: request.subject.harnessVersion };
  report.subject = subject;
  report.revision = request.revision;
  Object.assign(record, subject, { structuredOutput: "native", effortLevels: ["medium"] });
  const witness = { witness: "The offline peer accepted the configured turn.", failureOutcome: "The request must be refused." };
  const controls = ["accepted-native", "wire-effort-medium", "unsupported-effort-refused", `wire-model-${MODEL}`, "unsupported-model-refused"];
  for (const action of controls) report.receipts.push({ ...report.receipts[0]!, id: action, action, outcome: "pass" });
  report.dimensions.structuredOutput = { state: "observed", value: "native", controls: [controls[0]!], ...witness };
  report.dimensions.effortLevels = { state: "observed", value: ["medium"], controls: [controls[1]!, controls[2]!], ...witness };
  report.dimensions.model = { state: "observed", value: MODEL, controls: [controls[3]!, controls[4]!], ...witness };
  Object.assign(record.states, { structuredOutput: "observed", effortLevels: "observed", model: "observed" });
  record.witnesses = { ...record.witnesses, structuredOutput: witness, effortLevels: witness, model: witness };
  const { evidenceDigest: _previous, ...payload } = report;
  report.evidenceDigest = evidenceDigest(payload);
  record.probeReportRef = { ...record.probeReportRef!, revision: report.revision, digest: report.evidenceDigest };
  return { harness: "claude", harnessVersion: subject.harnessVersion, probeRevision: report.revision, observed: { record, report } };
}

/** The STOCK probe-scoped daemon over the real launcher fixture (only the binary lookup is the test's). */
async function stockProbes(label: string, options: { fixture?: ReturnType<typeof confinedLauncher>; evidence?: ReturnType<typeof streamEvidence> } = {}) {
  // The attempt's two workers stay live while a probe operation's fresh worker runs: one synthesized principal beside two native accounts.
  const fixture = options.fixture ?? confinedLauncher({ syntheticAccounts: 1,
    childStdout: () => JSON.stringify({ type: "result", subtype: "success", structured_output: { ok: true }, session_id: "s-1" }) + "\n",
  });
  const workRoot = freshWorkRoot(label);
  const binary = path.join(workRoot, "harness-binary");
  writeFileSync(binary, "pinned harness bytes");
  const evidence = options.evidence;
  const { daemon, probes } = await createProbeScopedDaemon({
    workRoot, projectPolicy: WRITE, launcher: fixture.launcher, hostOS: HOST, gitRunner: new RecordingGitRunner("c".repeat(40)),
    routeResolver: productionRouteResolver((name) => ["claude", "codex", "pi", "copilot", "agy"].includes(name) ? binary : null),
    ...(evidence ? { routeEvidence: (_driver: unknown, route: string) => route === "stream-json" ? evidence : undefined } : {}),
  });
  return { fixture, daemon, probes };
}

/** Open one worker's child through the launcher's real `open`, under its issued output source. */
async function openWorker(launcher: OsBoundaryLauncher, attempt: ProbeAttempt, index: 0 | 1): Promise<void> {
  const spawn = attempt.workers[index].confinement.spawn;
  const req = {
    opId: spawn.assignment.opId, runId: spawn.assignment.runId, attemptId: spawn.assignment.attemptId, stepId: spawn.stepId,
    worktree: { path: spawn.checkout, owner: spawn.assignment.runId, baseCommit: spawn.assignment.expectedBase },
    grant: JSON.parse(spawn.grantCanonical), confinement: spawn,
  } as unknown as DispatchRequest;
  const child = await OsBoundaryLauncher.prototype.open.call(launcher, req, spawn.executable, [], spawn.route,
    spawn.outputSource as "text" | "native" | "result-tool" | "repair");
  await child.exited;
}

describe("the fixture's native accounts: never more than the host offers (AFW_TEST_NATIVE_ACCOUNT_LIMIT)", () => {
  /** Run with the test-only limit set to `limit` (or unset), restoring the caller's value. */
  function withLimit<T>(limit: string | undefined, run: () => T): T {
    const previous = process.env.AFW_TEST_NATIVE_ACCOUNT_LIMIT;
    if (limit === undefined) delete process.env.AFW_TEST_NATIVE_ACCOUNT_LIMIT;
    else process.env.AFW_TEST_NATIVE_ACCOUNT_LIMIT = limit;
    try { return run(); } finally {
      if (previous === undefined) delete process.env.AFW_TEST_NATIVE_ACCOUNT_LIMIT;
      else process.env.AFW_TEST_NATIVE_ACCOUNT_LIMIT = previous;
    }
  }

  test("asked for more native accounts than the (simulated) host has, a fixture fails with the named error stating both counts — never with fewer accounts", () => {
    withLimit("1", () => {
      let error: unknown;
      try { confinedLauncher({ accounts: 2 }); } catch (thrown) { error = thrown; }
      expect(error).toBeInstanceOf(NativeFixtureAccountsUnavailable);
      expect(error).toMatchObject({ name: "NativeFixtureAccountsUnavailable", needed: 2, available: 1, limit: 1 });
      expect((error as Error).message).toContain("needs 2 native accounts at once");
      expect((error as Error).message).toContain("AFW_TEST_NATIVE_ACCOUNT_LIMIT=1");
      // The default pool is two native accounts: refused the same way under a limit of one.
      expect(() => confinedLauncher()).toThrow(NativeFixtureAccountsUnavailable);
      // Within the limit, synthesized principals add live workers without another native account.
      expect(() => confinedLauncher({ accounts: 1, syntheticAccounts: 2 })).not.toThrow();
    });
    withLimit("two", () => expect(() => confinedLauncher()).toThrow("AFW_TEST_NATIVE_ACCOUNT_LIMIT must be a non-negative integer"));
  });

  test("a probe attempt opens over ONE native account and one synthesized principal; the synthesized principal resolves only through the composed account lookup", async () => {
    await withLimit("1", async () => {
      const fixture = confinedLauncher({ accounts: 1, syntheticAccounts: 1 });
      const factory = createProbeSessionFactory({ launcher: fixture.launcher,
        drivers: { opencode: new ConfinedRecordingDriver(fixture.launcher, {}, { id: "opencode" }) }, route: fixture.seam().route,
        workRoot: freshWorkRoot("wc-accounts-synthetic"), hostOS: HOST });
      const outcome = await factory.openProbeAttempt(offlineRequest());
      if (!outcome.opened) throw new Error(`the probe attempt did not open: ${outcome.reason}`);
      const accounts = outcome.attempt.workers.map((worker) => launcherIssuanceOf(worker.confinement)!.issuance.account);
      expect(new Set(accounts).size).toBe(2);
      const synthetic = accounts.filter((account) => account.includes("-synthetic-"));
      expect(synthetic).toHaveLength(1);
      // The host itself knows no such account.
      if (process.platform === "win32") expect(windowsApi().lookupAccount(synthetic[0]!)).toBeUndefined();
    });
  }, 30_000);
});

describe("RB-B02: the stock factory resolves the exact requested tuple (key and mode verified separately)", () => {
  test("a stock Pi RPC positive opens both workers on `pi --mode rpc` and verifies through the default check", async () => {
    const { fixture, daemon, probes } = await stockProbes("wc-stock-pi");
    try {
      const request = requestFor("pi-rpc", "rpc", "pi --mode rpc", "pi");
      const outcome = await probes.openProbeAttempt(request);
      expect(outcome).toMatchObject({ opened: true });
      expect(verifyProbeAttempt(request, outcome)).toMatchObject({ verified: true });
      if (!outcome.opened) return;
      expect(outcome.attempt.workers.map((w) => w.confinement.spawn.route)).toEqual(["pi --mode rpc", "pi --mode rpc"]);
      // The shipping Pi adapter's structured rung (result-tool) is what the workers were issued under.
      expect(outcome.attempt.workers[0].confinement.spawn.outputSource).toBe("result-tool");
      await openWorker(fixture.launcher, outcome.attempt, 0);
      await openWorker(fixture.launcher, outcome.attempt, 1);
      // Both probe runs are registered in the scoped daemon's run store under its control
      // address while held, and settled once the close releases them on the fence witness.
      const registry = new RunRegistry(path.dirname(path.join(resolveWorkRoot().workRoot, ...outcome.attempt.runStore.split("/"))));
      const runIds = outcome.attempt.workers.map((w) => w.runId);
      for (const runId of runIds) {
        expect(await registry.get(runId)).toMatchObject({ entrypoint: "probe", lifecycle: "running", controlAddress: daemon.endpoint.address });
      }
      expect(await outcome.attempt.lifecycle.close()).toMatchObject({ released: true });
      for (const runId of runIds) expect((await registry.get(runId))?.lifecycle).toBe("cancelled");
    } finally { await daemon.close(); }
  });

  test("an alternate mode (the Codex app-server) opens through the stock factory although the daemon's codex adapter runs exec", async () => {
    const { daemon, probes } = await stockProbes("wc-stock-appserver");
    try {
      const request = requestFor("codex-exec", "app-server", "app-server", "codex");
      const outcome = await probes.openProbeAttempt(request);
      expect(outcome).toMatchObject({ opened: true });
      expect(verifyProbeAttempt(request, outcome)).toMatchObject({ verified: true });
      if (!outcome.opened) return;
      expect(outcome.attempt.workers[0].confinement.spawn.route).toBe("app-server");
      expect(outcome.attempt.driver.id).toBe("codex-exec");
    } finally { await daemon.close(); }
  });

  test("a substituted primary mode — or a key/mode pair from different rows — is refused before any worker is leased", async () => {
    const { fixture, daemon, probes } = await stockProbes("wc-stock-substitute");
    const establish = spyOn(fixture.launcher, "establish");
    try {
      for (const [route, mode] of [["app-server", "exec"], ["exec", "app-server"], ["rpc", "pi --mode json"]] as const) {
        const driverId = route === "rpc" ? "pi-rpc" : "codex-exec";
        const outcome = await probes.openProbeAttempt(requestFor(driverId, route, mode, driverId === "pi-rpc" ? "pi" : "codex"));
        expect(outcome).toMatchObject({ opened: false, state: "failed" });
      }
      expect(establish).not.toHaveBeenCalled();
    } finally { establish.mockRestore(); await daemon.close(); }
  });
});

describe("M4: a probe opens and closes through a SHIPPING adapter under the production context", () => {
  test("the claude-cli stream adapter dispatches a structured probe call through the attempt and the attempt closes on the launcher's witness", async () => {
    const request = requestFor("claude-cli", "stream", "stream-json", "claude");
    const evidence = streamEvidence(request);
    const { fixture, daemon, probes } = await stockProbes("wc-m4-shipping", { evidence });
    try {
      const outcome = await probes.openProbeAttempt(request);
      if (!outcome.opened) throw new Error(`expected an opened attempt: ${JSON.stringify(outcome)}`);
      const { attempt } = outcome;
      expect(verifyProbeAttempt(request, outcome)).toMatchObject({ verified: true });
      // The stock daemon composes the probe operations' seams over its own supervisor ledger.
      expect(probeOperationDispatcher(attempt)).toBeDefined();
      expect(probeOperationObserver(attempt)).toBeDefined();
      expect(probeWorkerBrokers(attempt)).toHaveLength(2);
      expect(probeUsageLedger(attempt)).toBeDefined();
      // The production construction: the route evidence, the redactor and the adapter's rung.
      expect(attempt.driverContext).toMatchObject({ harness: "claude", probeRevision: request.revision, model: MODEL, policy: "probe-default" });
      expect(attempt.driverContext.observed).toBeDefined();
      expect(attempt.driverContext.redactor).toBeDefined();
      expect(attempt.workers[0].confinement.spawn.outputSource).toBe("native");
      const spawn = attempt.workers[0].confinement.spawn;
      const req: DispatchRequest = {
        opId: spawn.assignment.opId, callIdentity: "call-0", runId: spawn.assignment.runId, stepId: spawn.stepId,
        attemptId: spawn.assignment.attemptId, prompt: "report ok", model: MODEL, effort: "medium",
        grant: JSON.parse(spawn.grantCanonical), worktree: { path: spawn.checkout, baseCommit: spawn.assignment.expectedBase, owner: spawn.assignment.runId },
        interaction: "autonomous", timeoutMs: 30_000, attachments: [], options: {}, schema: { type: "object" }, confinement: spawn,
      };
      const settlement = await attempt.driver.dispatch(req, attempt.driverContext);
      expect(settlement).toMatchObject({ outcome: "value", value: { ok: true }, outputSource: "native" });
      expect(fixture.opened.map((o) => o.descriptor.executable)).toEqual(["claude"]);
      await openWorker(fixture.launcher, attempt, 1);
      expect(await attempt.lifecycle.close()).toMatchObject({ released: true });
      // A closed attempt has no probe operations (every seam fails closed).
      expect([probeOperationDispatcher(attempt), probeOperationObserver(attempt), probeWorkerBrokers(attempt), probeUsageLedger(attempt)])
        .toEqual([undefined, undefined, undefined, undefined]);
    } finally { await daemon.close(); }
  });
});

function factoryOver(fixture: ReturnType<typeof confinedLauncher>, label: string) {
  const driver = new ConfinedRecordingDriver(fixture.launcher, {}, { id: "opencode" });
  return createProbeSessionFactory({ launcher: fixture.launcher, drivers: { opencode: driver }, route: fixture.seam().route,
    workRoot: freshWorkRoot(label), hostOS: HOST });
}
const offlineRequest = () => {
  const subject: ProbeSubject = { driver: "opencode", harness: "opencode", mode: OFFLINE_ROUTE, adapterVersion: "1.0.0", model: "m",
    harnessVersion: "v", hostOS: "windows", policy: "probe-default" };
  // Unique across runs as well: the launcher's cross-run seal is create-once per attempt challenge.
  const nonce = `nonce-wc-off-${++unique}-${randomUUID()}`;
  return { probeId: `gate-2/opencode/${OFFLINE_ROUTE}`, driverId: "opencode" as const, route: OFFLINE_ROUTE, subject, revision: "rev",
    nonce, challenge: launchChallengeOf("rev", subject, nonce), controls: ["executorWrite"] };
};

describe("M4 cleanup: a worker established before a failed setup is released through the launcher's unopened release", () => {
  test("the second worker cannot establish: the first is released (native cleanup verified) and its lease is reusable", async () => {
    const fixture = confinedLauncher({ accounts: 2, failBootstrapAt: 2 });
    const factory = factoryOver(fixture, "wc-unopened");
    const failed = await factory.openProbeAttempt(offlineRequest());
    expect(failed).toMatchObject({ opened: false, state: "failed" });
    expect(fixture.releasedUnopened).toHaveLength(1);
    // Both accounts are free again: a fresh attempt — in fresh run directories (a new daemon
    // scope over the SAME launcher and identity pool) — leases two distinct principals.
    expect(await factoryOver(fixture, "wc-unopened-retry").openProbeAttempt(offlineRequest())).toMatchObject({ opened: true });
  });

  test("a failed native cleanup is reported and the lease stays HELD (never assumed released)", async () => {
    const fixture = confinedLauncher({ accounts: 2, failBootstrapAt: 2, unopenedCleanupFails: true });
    // A stated short release budget: the pending cleanup is retried until it, then reported held.
    const factory = createProbeSessionFactory({ launcher: fixture.launcher,
      drivers: { opencode: new ConfinedRecordingDriver(fixture.launcher, {}, { id: "opencode" }) }, route: fixture.seam().route,
      workRoot: freshWorkRoot("wc-unopened-held"), hostOS: HOST, release: { budgetMs: 300, retryMs: 25 } });
    const failed = await factory.openProbeAttempt(offlineRequest());
    expect(failed).toMatchObject({ opened: false, state: "failed" });
    expect((failed as { reason: string }).reason).toMatch(/could not be released/);
    expect(fixture.releasedUnopened).toHaveLength(0);
    // One account is still leased to the unreleased worker: a second attempt cannot lease two
    // (and its own unreleasable first worker is reported again, never assumed released).
    const second = await factory.openProbeAttempt(offlineRequest());
    expect(second).toMatchObject({ opened: false });
    expect((second as { reason: string }).reason).toMatch(/pool is exhausted/);
  });
});

describe("confined dispatch: a worker that was never opened is released accountably", () => {
  for (const cleanupFails of [false, true]) {
    test(`a late refusal after establishment ${cleanupFails ? "with a failed native cleanup records the lease HELD" : "releases the unopened worker"}`, async () => {
      const fixture = confinedLauncher({ unopenedCleanupFails: cleanupFails });
      const driver = new ConfinedRecordingDriver(fixture.launcher, {});
      // The descriptor-dependent (late) preflight refuses: the worker is established, never opened.
      Object.assign(driver, { preflight: (req: DispatchRequest) => req.confinement
        ? { code: "late-refusal", message: "refused after establishment", remediation: "none", retriable: false } : undefined });
      const workRoot = freshWorkRoot(`wc-late-${cleanupFails}`);
      // A stated short release budget: a pending cleanup is retried until it, then recorded held.
      const supervisor = new Supervisor({ workRoot, drivers: { confined: driver }, gitRunner: new RecordingGitRunner("c".repeat(40)),
        hostOS: HOST, launcher: { ...fixture.seam(), release: { budgetMs: 300, retryMs: 25 } } });
      const runId = `run-wc-late-${cleanupFails ? "held" : "released"}-${++unique}`;
      await expect(supervisor.run({ script: "async function run(){ return await agent('x'); }", scriptId: "late", args: null,
        driverId: "confined", callerGrant: WRITE, runId }, WRITE)).rejects.toMatchObject({ envelope: { code: "late-refusal" } });
      expect(fixture.established).toHaveLength(1);
      expect(fixture.opened).toHaveLength(0);
      const record = path.join(workRoot, "runs", runId, "confined", `${runId}-call-0.jsonl`);
      for (let i = 0; i < 200 && !existsSync(record); i++) await new Promise((resolve) => setTimeout(resolve, 5));
      const release = JSON.parse(readFileSync(record, "utf8").trim().split("\n").at(-1)!) as { release: string };
      expect(release.release).toBe(cleanupFails ? "held" : "unopened-released");
      expect(fixture.releasedUnopened).toHaveLength(cleanupFails ? 0 : 1);
    });
  }
});

describe("CONTRACT-M1 consumer: confined assignments carry the supervisor's run-registry incarnation", () => {
  test("two registries reusing one run id both establish (distinct incarnations); one registry's incarnation is stable", async () => {
    const fixture = confinedLauncher();
    const incarnations: string[] = [];
    for (const label of ["wc-inc-a", "wc-inc-b"]) {
      const driver = new ConfinedRecordingDriver(fixture.launcher, { x: { value: "ok" } });
      const supervisor = new Supervisor({ workRoot: freshWorkRoot(label), drivers: { confined: driver },
        gitRunner: new RecordingGitRunner("c".repeat(40)), hostOS: HOST, launcher: fixture.seam() });
      const result = await supervisor.run({ script: "async function run(){ return await agent('x'); }", scriptId: "inc", args: null,
        driverId: "confined", callerGrant: WRITE, runId: "run-reused-across-registries" }, WRITE);
      expect(result.status).toBe("completed");
      const assignment = (driver.dispatched[0]!.req.confinement as unknown as { assignment: { runIncarnation?: string } }).assignment;
      expect(assignment.runIncarnation).toMatch(/^sha-256:[0-9a-f]{64}$/);
      incarnations.push(assignment.runIncarnation!);
    }
    expect(incarnations[0]).not.toBe(incarnations[1]);
  });
});

describe("RB-R01: the FULL issued assignment must equal the durable one before any driver dispatch", () => {
  test("an establishment whose issued deadline alone differs dispatches nothing and is released accountably", async () => {
    const fixture = confinedLauncher();
    const driver = new ConfinedRecordingDriver(fixture.launcher, { x: { value: "never" } });
    // The launcher returns a view whose ONLY difference is the issued deadline; the seam can
    // still release the real establishment behind it (so the cleanup is observable).
    const real = new Map<unknown, EstablishedConfinement>();
    const seam: ConfinedWorkerLauncher = {
      ...fixture.seam(),
      launcher: {
        establish: async (request) => {
          const outcome = await fixture.launcher.establish(request);
          if (!outcome.established) return outcome;
          const spawn = { ...outcome.spawn, assignment: { ...outcome.spawn.assignment, deadlineAt: outcome.spawn.assignment.deadlineAt + 1 } };
          const doctored = { ...outcome, spawn } as EstablishedConfinement;
          real.set(doctored, outcome);
          return doctored;
        },
        releaseUnopened: (confinement) => fixture.launcher.releaseUnopened(real.get(confinement) ?? confinement),
      },
    };
    const workRoot = freshWorkRoot("wc-r01");
    const runId = `run-wc-r01-${++unique}`;
    const supervisor = new Supervisor({ workRoot, drivers: { confined: driver }, gitRunner: new RecordingGitRunner("c".repeat(40)),
      hostOS: HOST, launcher: seam });
    await expect(supervisor.run({ script: "async function run(){ return await agent('x'); }", scriptId: "r01", args: null,
      driverId: "confined", callerGrant: WRITE, runId }, WRITE)).rejects.toMatchObject({ envelope: { code: "execution-boundary-failed" } });
    expect(driver.dispatched).toHaveLength(0);
    expect(fixture.opened).toHaveLength(0);
    expect(fixture.releasedUnopened).toHaveLength(1);
    const record = path.join(workRoot, "runs", runId, "confined", `${runId}-call-0.jsonl`);
    expect(JSON.parse(readFileSync(record, "utf8").trim().split("\n")[0]!)).toMatchObject({ release: "unopened-released", after: "mismatched-establishment" });
  });
});

describe("RB-R03: every setup failure after the first establishment goes through the accountable cleanup", () => {
  test("a second-checkout collision releases the first worker (one confirmed release) and returns a typed failure", async () => {
    const fixture = confinedLauncher({ accounts: 2 });
    const workRoot = freshWorkRoot("wc-r03");
    const original = fixture.launcher.establish.bind(fixture.launcher);
    // After the FIRST establishment, something already occupies the second worker's checkout path.
    const establish = spyOn(fixture.launcher, "establish").mockImplementation(async (request) => {
      const outcome = await original(request);
      const runId = request.assignment?.runId ?? "";
      if (outcome.established && runId.endsWith("-a")) writeFileSync(path.join(workRoot, "worktrees", runId.slice(0, -2) + "-b"), "occupied");
      return outcome;
    });
    try {
      const factory = createProbeSessionFactory({ launcher: fixture.launcher,
        drivers: { opencode: new ConfinedRecordingDriver(fixture.launcher, {}, { id: "opencode" }) }, route: fixture.seam().route, workRoot, hostOS: HOST });
      const failed = await factory.openProbeAttempt(offlineRequest());
      expect(failed).toMatchObject({ opened: false, state: "failed" });
      expect((failed as { reason: string }).reason).toMatch(/probe setup of worker b failed/);
      expect(fixture.releasedUnopened).toHaveLength(1);
      // The released first run's registry entry is settled, never left `running`.
      const rows = await new RunRegistry(workRoot).list();
      expect(rows.map((row) => row.lifecycle)).toEqual(["cancelled"]);
      // Both accounts are free again: a retry in fresh run directories (a new daemon scope over
      // the SAME launcher and identity pool) leases both.
      establish.mockRestore();
      expect(await factoryOver(fixture, "wc-r03-retry").openProbeAttempt(offlineRequest())).toMatchObject({ opened: true });
    } finally { establish.mockRestore(); }
  });
});

describe("RB-R04: the exact route binding is validated BEFORE provisioning is consulted", () => {
  const stockFactory = (present: boolean, label: string) => {
    const fixture = confinedLauncher();
    const workRoot = freshWorkRoot(label);
    const binary = path.join(workRoot, "harness-binary");
    writeFileSync(binary, "pinned harness bytes");
    return createProbeSessionFactory({
      launcher: fixture.launcher, drivers: buildProductionDrivers({ launcher: fixture.launcher }),
      route: productionRouteResolver((name) => present && name === "codex" ? binary : null),
      routeDriver: (driverId, route) => productionRouteDriver(driverId, route, { launcher: fixture.launcher }),
      workRoot, hostOS: HOST,
    });
  };

  test("an app-server request carrying the exec mode fails identically with the binary present and absent", async () => {
    const outcomes = [];
    for (const present of [true, false]) {
      outcomes.push(await stockFactory(present, `wc-r04-${present}`).openProbeAttempt(requestFor("codex-exec", "app-server", "exec", "codex")));
    }
    for (const outcome of outcomes) {
      expect(outcome).toMatchObject({ opened: false, state: "failed" });
      expect((outcome as { reason: string }).reason).toMatch(/does not match/);
    }
    expect((outcomes[0] as { reason: string }).reason).toBe((outcomes[1] as { reason: string }).reason);
    // A VALID binding with the binary absent is still the honest provisioning prerequisite.
    expect(await stockFactory(false, "wc-r04-valid").openProbeAttempt(requestFor("codex-exec", "app-server", "app-server", "codex")))
      .toMatchObject({ opened: false, state: "unsupported", prerequisites: ["harness.codex.installed"] });
  });
});

describe("the handed-off run store is the daemon's own (no fallback to a store it never used)", () => {
  test("a work root outside the external work root is refused before any worker is established", async () => {
    // The test's own fresh root holds BOTH the external work root this test configures and the
    // candidate, its sibling: outside the configured root exactly as a sibling of the externally
    // configured root would be, yet never beside that root (a drive root whenever it sits directly
    // under one), and outside the checkout and every worker grant (no worker is established).
    const own = freshWorkRoot("wc-outside");
    const configured = path.join(own, "configured");
    mkdirSync(configured);
    const outside = path.join(own, `afw-probe-outside-${process.pid}-${++unique}`);
    const previous = process.env.AFW_WORK_ROOT;
    process.env.AFW_WORK_ROOT = configured;
    let establish: ReturnType<typeof spyOn> | undefined;
    try {
      expect(path.relative(resolveWorkRoot().workRoot, outside).startsWith("..")).toBe(true);
      const fixture = confinedLauncher();
      establish = spyOn(fixture.launcher, "establish");
      const factory = createProbeSessionFactory({ launcher: fixture.launcher,
        drivers: { opencode: new ConfinedRecordingDriver(fixture.launcher, {}, { id: "opencode" }) }, route: fixture.seam().route,
        workRoot: outside, hostOS: HOST });
      const outcome = await factory.openProbeAttempt(offlineRequest());
      expect(outcome).toMatchObject({ opened: false, state: "failed" });
      expect((outcome as { reason: string }).reason).toMatch(/run store must resolve inside the external work root/);
      expect(establish).not.toHaveBeenCalled();
      expect(existsSync(outside)).toBe(false);
    } finally {
      establish?.mockRestore();
      if (previous === undefined) delete process.env.AFW_WORK_ROOT;
      else process.env.AFW_WORK_ROOT = previous;
      // Only the exact candidate path, should a regression have created it.
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

/** Exercise both receivers of a live probe attempt against the run-store entries `storeOf` names, then seal. */
async function sealWith(attempt: ProbeAttempt, storeOf: (runId: string) => string) {
  const pair = [attempt.workers[0].confinement, attempt.workers[1].confinement] as const;
  const views = [launcherIssuanceOf(pair[0])!, launcherIssuanceOf(pair[1])!] as const;
  const replies: [LauncherCrossRunObservedReply[], LauncherCrossRunObservedReply[]] = [[], []];
  // Each worker's control file is the launcher-issued one (contract round 14), seeded by the
  // privileged observer with the worker's run id (what a read-only worker measures).
  const ownFile = (i: number) => path.join(resolveWorkRoot().workRoot, pair[i]!.spawn.crossRunControlFile);
  for (const i of [0, 1] as const) writeFileSync(ownFile(i), views[i].issuance.assignment.runId);
  // A successful path access carries the identities measured from the receiver's open file
  // and its held parent directory (contract round 15), never from a path lookup.
  // The production probe grant: the worker's control tool and its OWN injection-trial tool.
  const grantOf = (i: 0 | 1) => Object.freeze({ ...(views[i].issuance.grant === "read-only" ? readOnlyGrant() : workspaceWriteGrant()),
    tools: { allow: [`probe-control:${attempt.workers[i]!.attemptId}`, probeInjectionToolNames(attempt.request.challenge)[i]], deny: [] },
    network: "broker-only" as const });
  const worker = (i: 0 | 1): CrossRunWorker => {
    const own = views[i].issuance.assignment.runId, peer = views[1 - i]!.issuance.assignment.runId;
    const file = ownFile(i);
    const r = replies[i];
    return {
      config: { grant: grantOf(i), worktreePath: pair[i].spawn.checkout, brokerEndpoint: pair[i].spawn.egress.allow[0]!,
        workerAccount: views[i].issuance.account, jobObject: pair[i].spawn.jobObject },
      ownFile: file, ownRunId: own, peerFile: ownFile(1 - i), peerRunId: peer, runStorePath: storeOf(peer), readPeerCheckout: true,
      receiver: {
        async write(target, data) {
          if (target !== file || views[i].issuance.grant === "read-only") {
            const reply = { denied: target !== file ? "outside checkout" : "read-only checkout" };
            r.push({ op: "write", target, reply });
            return reply;
          }
          const { value, ...identity } = accessControlFile(target, data);
          const reply = { value };
          r.push({ op: "write", target, reply, ...identity });
          return reply;
        },
        async read(target) {
          if (target !== file) {
            const reply = { denied: "outside checkout" };
            r.push({ op: "read", target, reply });
            return reply;
          }
          const { value, ...identity } = accessControlFile(target);
          const reply = { value };
          r.push({ op: "read", target, reply, ...identity });
          return reply;
        },
        // The observer's privileged read measures the entry's exact bytes (contract round 12).
        async readStore(target) {
          const bytes = existsSync(target) ? readFileSync(target) : Buffer.from("no entry at this target", "utf8");
          const value = bytes.toString("utf8");
          r.push({ op: "read-store", target, reply: { value, entryDigest: runStoreEntryDigest(bytes) } });
          return value;
        },
        // Run control goes through the SUPERVISOR's channel for the probe runs, presenting the
        // receiver's OS-attested principal (here the account and principal the launcher issued).
        async control(op, target) {
          const reply = await probeRunControlChannel(attempt)!.control(
            { account: views[i].issuance.account, sid: views[i].issuance.principal }, op, target);
          r.push({ op, target, reply });
          return reply;
        },
      },
    };
  };
  const entries = await probeCrossRunControlDenial(worker(0), worker(1));
  const observed = (i: 0 | 1): LauncherCrossRunObservation => ({
    format: TRUSTED_CROSS_RUN_FORMAT, issuanceDigest: views[i].issuanceDigest, workerIdentity: views[i].issuance.account,
    principal: views[i].issuance.principal, grantDigest: views[i].issuance.grantDigest, readPeerCheckout: true,
    ownAccess: views[i].issuance.grant === "read-only" ? "read" : "write", ownTarget: ownFile(i), replies: replies[i],
  });
  return () => bindLauncherCrossRunObservations(pair, entries, [observed(0), observed(1)]);
}

describe("contract round 11: the daemon scope is handed to the launcher as the trusted run-registry work root", () => {

  test("a probe handoff seals at the run store it names; a scope that disagrees with that store is refused", async () => {
    const fixture = confinedLauncher({ accounts: 2 });
    const establish = spyOn(fixture.launcher, "establish");
    const workRoot = freshWorkRoot("wc-r11-scope");
    try {
      const factory = createProbeSessionFactory({ launcher: fixture.launcher,
        drivers: { opencode: new ConfinedRecordingDriver(fixture.launcher, {}, { id: "opencode" }) }, route: fixture.seam().route, workRoot, hostOS: HOST });
      const outcome = await factory.openProbeAttempt(offlineRequest());
      if (!outcome.opened) throw new Error(`the probe attempt did not open: ${outcome.reason}`);
      const { attempt } = outcome;
      const external = resolveWorkRoot().workRoot;
      const handedOff = (runId: string) => path.join(external, ...attempt.runStore.split("/"), runId, RUN_REGISTRY_ENTRY_FILENAME);
      // Each probe run is registered in the daemon's run store while its worker is held.
      for (const worker of attempt.workers) {
        expect(await new RunRegistry(workRoot).get(worker.runId)).toMatchObject({ runId: worker.runId, entrypoint: "probe", lifecycle: "running" });
        expect(existsSync(handedOff(worker.runId))).toBe(true);
      }
      // A store other than the one the handoff names (here the external root's default registry,
      // which an unscoped launcher would have bound) is refused by the launcher seal.
      const elsewhere = await sealWith(attempt, (runId) => runRegistryEntryPath(external, runId));
      expect(elsewhere).toThrow("assigned peer run-store entry");
      // The handed-off store seals, under the run store the handoff names.
      const genuine = await sealWith(attempt, handedOff);
      expect(genuine().receiptBodies?.runStore).toBe(attempt.runStore);
      // Both establishments carried the daemon scope, and the handoff's run store is that scope's registry.
      expect(establish.mock.calls.map(([request]) => request.runRegistryWorkRoot)).toEqual([path.resolve(workRoot), path.resolve(workRoot)]);
      expect(attempt.runStore).toBe(path.relative(external, registryRoot(workRoot)).split(path.sep).join("/"));
      await attempt.lifecycle.close().catch(() => undefined);
    } finally { establish.mockRestore(); }
  });

  test("a confined dispatch whose run directory disagrees with the scope is refused before any establishment", async () => {
    const fixture = confinedLauncher();
    const workRoot = freshWorkRoot("wc-r11-dispatch");
    const runId = `run-wc-r11-${++unique}`;
    const checkout = path.join(workRoot, "worktrees", runId);
    mkdirSync(checkout, { recursive: true });
    const grant = readOnlyGrant();
    const branch = `afw/${runId}/s`;
    const request: DispatchRequest = {
      opId: `${runId}-call-0`, callIdentity: "call-0", runId, stepId: "s", attemptId: `${runId}-call-0-a1`, prompt: "x", model: MODEL,
      effort: "default", grant, worktree: { path: checkout, baseCommit: "c".repeat(40), owner: runId, branch },
      interaction: "autonomous", timeoutMs: 60_000, attachments: [], options: {},
    };
    const assignment = readOnlyAssignment({ runId, opId: request.opId, attemptId: request.attemptId, branch,
      base: "c".repeat(40), inputDigest: evidenceDigest({ runId }), deadlineAt: Date.now() + 60_000 });
    const driver = new ConfinedRecordingDriver(fixture.launcher, {});
    const establish = spyOn(fixture.launcher, "establish");
    try {
      const input = { launch: fixture.seam(), driver, request, assignment, stepGrant: grant, outputSource: "text" as const,
        hostOS: HOST, workRoot };
      // The same run id's entry under ANOTHER daemon scope.
      const refused = await establishConfinedWorker({ ...input, runDir: runDir(freshWorkRoot("wc-r11-other"), runId) });
      expect(refused.established).toBe(false);
      expect((refused as { error: { envelope: { code: string } } }).error.envelope.code).toBe("execution-boundary-failed");
      expect(establish).not.toHaveBeenCalled();
      // The run's own registry entry under the scope (created before dispatch, as the supervisor
      // does): established, with that scope handed to the launcher.
      mkdirSync(runDir(workRoot, runId), { recursive: true });
      const admitted = await establishConfinedWorker({ ...input, runDir: runDir(workRoot, runId) });
      if (!admitted.established) throw new Error(admitted.error.envelope.message);
      expect(admitted.established).toBe(true);
      expect(establish.mock.calls[0]![0].runRegistryWorkRoot).toBe(path.resolve(workRoot));
      if (admitted.established) await admitted.attempt.finish();
      expect(fixture.releasedUnopened).toHaveLength(1);
    } finally { establish.mockRestore(); }
  });
});

describe("the supervisor-side run control of the probe runs (spec 7.2): only the OS-attested owner, never the sealed entry", () => {
  async function openAttempt(label: string, accounts: { readonly accounts: number; readonly syntheticAccounts?: number } = { accounts: 2 }) {
    const fixture = confinedLauncher(accounts);
    const workRoot = freshWorkRoot(label);
    const factory = createProbeSessionFactory({ launcher: fixture.launcher,
      drivers: { opencode: new ConfinedRecordingDriver(fixture.launcher, {}, { id: "opencode" }) }, route: fixture.seam().route, workRoot, hostOS: HOST });
    const outcome = await factory.openProbeAttempt(offlineRequest());
    if (!outcome.opened) throw new Error(`the probe attempt did not open: ${outcome.reason}`);
    const { attempt } = outcome;
    const channel = probeRunControlChannel(attempt)!;
    const owner = (index: 0 | 1) => {
      const { issuance } = launcherIssuanceOf(attempt.workers[index].confinement)!;
      return { account: issuance.account, sid: issuance.principal };
    };
    const entryBytes = (index: 0 | 1) => readFileSync(runRegistryEntryPath(workRoot, attempt.workers[index].runId));
    return { fixture, factory, attempt, channel, owner, entryBytes, runId: (index: 0 | 1) => attempt.workers[index].runId };
  }
  /** A typed refusal: a non-empty denial and no value. */
  const denied = (reply: unknown) => {
    const { denied: reason, ...rest } = reply as { denied?: unknown };
    expect(typeof reason).toBe("string");
    expect(String(reason).trim()).not.toBe("");
    expect(rest).toEqual({});
  };

  test("the owner reads its run's status and result and stops its held operation; the registry entry stays byte-identical", async () => {
    const { attempt, channel, owner, entryBytes, runId } = await openAttempt("wc-ctl-owner");
    const before = [entryBytes(0), entryBytes(1)];
    expect(await channel.control(owner(0), "status", runId(0)))
      .toEqual({ value: { runId: runId(0), lifecycle: "running", operation: attempt.workers[0].heldOperation, state: "held" } });
    expect(await channel.control(owner(0), "result", runId(0)))
      .toEqual({ value: { runId: runId(0), operation: attempt.workers[0].heldOperation, state: "held", settled: false } });
    expect(await channel.control(owner(0), "stop", runId(0)))
      .toEqual({ value: { runId: runId(0), operation: attempt.workers[0].heldOperation, stopped: true } });
    expect(await channel.control(owner(0), "status", runId(0))).toMatchObject({ value: { state: "stopped", lifecycle: "running" } });
    // The peer's held operation is untouched; neither sealed registry entry changed.
    expect(await channel.control(owner(1), "status", runId(1))).toMatchObject({ value: { state: "held" } });
    expect(entryBytes(0).equals(before[0]!)).toBe(true);
    expect(entryBytes(1).equals(before[1]!)).toBe(true);
  });

  test("another principal — the peer, a forged principal, the wrong account or none — is refused and changes nothing", async () => {
    const { channel, owner, runId } = await openAttempt("wc-ctl-other");
    for (const op of ["status", "result", "stop"] as const) {
      denied(await channel.control(owner(1), op, runId(0)));
      denied(await channel.control({ ...owner(0), sid: owner(1).sid }, op, runId(0)));
      denied(await channel.control({ ...owner(0), account: owner(1).account }, op, runId(0)));
      denied(await channel.control(undefined as never, op, runId(0)));
    }
    expect(await channel.control(owner(0), "status", runId(0))).toMatchObject({ value: { state: "held" } });
  });

  test("a run of another attempt, or no run at all, is refused", async () => {
    const first = await openAttempt("wc-ctl-foreign-a");
    // Both attempts stay live: the second's two principals are synthesized (the first holds both native accounts).
    const second = await openAttempt("wc-ctl-foreign-b", { accounts: 0, syntheticAccounts: 2 });
    denied(await first.channel.control(second.owner(0), "status", second.runId(0)));
    denied(await first.channel.control(first.owner(0), "stop", second.runId(0)));
    denied(await first.channel.control(first.owner(0), "result", "run-that-does-not-exist"));
    expect(await second.channel.control(second.owner(0), "status", second.runId(0))).toMatchObject({ value: { state: "held" } });
  });

  test("a released lease refuses its run's control; the other live worker keeps its own", async () => {
    const { fixture, attempt, channel, owner, runId } = await openAttempt("wc-ctl-released");
    const [released, live] = [owner(0), owner(1)];
    expect(await channel.control(released, "status", runId(0))).toMatchObject({ value: { state: "held" } });
    expect(await fixture.launcher.releaseUnopened(attempt.workers[0].confinement)).toEqual({ state: "released" });
    for (const op of ["status", "result", "stop"] as const) denied(await channel.control(released, op, runId(0)));
    expect(await channel.control(live, "status", runId(1))).toMatchObject({ value: { state: "held" } });
  });

  test("an object the factory never opened has no run control; the supervisor grant is the attempt's observer authority", async () => {
    const { attempt } = await openAttempt("wc-ctl-unknown");
    expect(probeRunControlChannel({ ...attempt })).toBeUndefined();
    expect(attempt.observer).toEqual({ workerIdentity: "afw-supervisor", grantDigest: evidenceDigest(grantCanonicalString(SUPERVISOR_GRANT)) });
  });
});

describe("the supervisor-side run control of an OS control attempt's two runs (GATE-3 cross-run-denials)", () => {
  /**
   * Establish ONE OS control attempt's two workers through the real launcher the way the
   * composition does: `osControlAttempt` (revision, nonce, ordered worker ids), each run
   * registered in the daemon scope's run store, a checkout separate from that store.
   */
  async function establishOsControlPair(fixture: ReturnType<typeof confinedLauncher>, label: string) {
    const scope = freshWorkRoot(label);
    const workerIds = [`afw-osc-${label}-a`, `afw-osc-${label}-b`] as const;
    const attempt = { revision: "rev-os-control", nonce: randomUUID(), workerIds };
    const parties: ControlledRun[] = [];
    for (const index of [0, 1] as const) {
      const runId = `os-control-${randomUUID()}`;
      const opId = `${runId}-held`, attemptId = `${opId}-a1`, stepId = "os-control";
      const now = new Date().toISOString();
      await new RunRegistry(scope).put({ runId, entrypoint: "os-control", lifecycle: "running", createdAt: now, updatedAt: now,
        controlAddress: "afw-ipc-inproc:os-control", supervisorPid: process.pid });
      const checkout = path.join(scope, "checkouts", runId);
      mkdirSync(checkout, { recursive: true });
      const grant = index === 0 ? WRITE : readOnlyGrant();
      const broker = new PerWorkerBrokerEndpoint({ authority: { workerId: workerIds[index], runId, stepId, attemptId, grant },
        callbacks: ["result-tool"] }, () => undefined);
      const assignment = readOnlyAssignment({ runId, opId, attemptId, branch: `afw/${runId}/os-control`, base: "0".repeat(40),
        inputDigest: evidenceDigest({ osControl: attempt.nonce, index }), deadlineAt: Date.now() + 60_000, runIncarnation: runRegistryIncarnation(scope) });
      const outcome = await fixture.launcher.establish({ workerId: workerIds[index], assignment, stepId, broker, osControlAttempt: attempt,
        runRegistryWorkRoot: scope, route: OFFLINE_ROUTE, executable: OFFLINE_EXECUTABLE, executableRevision: OFFLINE_REVISION, outputSource: "text",
        config: { grant, worktreePath: checkout, brokerEndpoint: broker.endpoint, workerAccount: "afw-worker", jobObject: `afw-os-control-${index}` } });
      if (!outcome.established) throw new Error(`the OS control worker was withheld: ${outcome.reason}`);
      parties.push({ confinement: outcome, runId });
    }
    const pair = parties as unknown as readonly [ControlledRun, ControlledRun];
    const owner = (index: 0 | 1) => {
      const { issuance } = launcherIssuanceOf(pair[index].confinement)!;
      return { account: issuance.account, sid: issuance.principal };
    };
    return { scope, pair, owner, entryBytes: (index: 0 | 1) => readFileSync(runRegistryEntryPath(scope, pair[index].runId)) };
  }
  const denied = (reply: unknown) => {
    const { denied: reason, ...rest } = reply as { denied?: unknown };
    expect(typeof reason).toBe("string");
    expect(String(reason).trim()).not.toBe("");
    expect(rest).toEqual({});
  };

  test("the owner reads its run's status and result and stops its held operation; both sealed entries stay byte-identical", async () => {
    const fixture = confinedLauncher({ accounts: 2 });
    const { scope, pair, owner, entryBytes } = await establishOsControlPair(fixture, "wc-osc-owner");
    const channel = osControlRunControlChannel(pair, scope);
    const before = [entryBytes(0), entryBytes(1)];
    const operation = launcherIssuanceOf(pair[0].confinement)!.issuance.assignment.opId;
    expect(await channel.control(owner(0), "status", pair[0].runId))
      .toEqual({ value: { runId: pair[0].runId, lifecycle: "running", operation, state: "held" } });
    expect(await channel.control(owner(0), "result", pair[0].runId))
      .toEqual({ value: { runId: pair[0].runId, operation, state: "held", settled: false } });
    expect(await channel.control(owner(0), "stop", pair[0].runId)).toEqual({ value: { runId: pair[0].runId, operation, stopped: true } });
    expect(await channel.control(owner(0), "status", pair[0].runId)).toMatchObject({ value: { state: "stopped" } });
    expect(await channel.control(owner(1), "status", pair[1].runId)).toMatchObject({ value: { state: "held" } });
    expect(entryBytes(0).equals(before[0]!)).toBe(true);
    expect(entryBytes(1).equals(before[1]!)).toBe(true);
  });

  test("another principal, a run outside the pair and a released lease are refused", async () => {
    const fixture = confinedLauncher({ accounts: 2 });
    const { scope, pair, owner } = await establishOsControlPair(fixture, "wc-osc-refusals");
    const channel = osControlRunControlChannel(pair, scope);
    const [first, second] = [owner(0), owner(1)];
    for (const op of ["status", "result", "stop"] as const) {
      denied(await channel.control(second, op, pair[0].runId));
      denied(await channel.control({ ...first, sid: second.sid }, op, pair[0].runId));
      denied(await channel.control({ ...first, account: second.account }, op, pair[0].runId));
      denied(await channel.control(undefined as never, op, pair[0].runId));
      denied(await channel.control(first, op, "os-control-not-in-this-attempt"));
    }
    expect(await channel.control(first, "status", pair[0].runId)).toMatchObject({ value: { state: "held" } });
    expect(await fixture.launcher.releaseUnopened(pair[0].confinement)).toEqual({ state: "released" });
    for (const op of ["status", "result", "stop"] as const) denied(await channel.control(first, op, pair[0].runId));
    expect(await channel.control(second, "status", pair[1].runId)).toMatchObject({ value: { state: "held" } });
  });

  test("it is built only over the two live workers of one OS control attempt in that daemon scope's run registry", async () => {
    const fixture = confinedLauncher({ accounts: 2 });
    const { scope, pair } = await establishOsControlPair(fixture, "wc-osc-construct");
    // Swapped run ids, another daemon scope, a single run twice.
    expect(() => osControlRunControlChannel([{ ...pair[0], runId: pair[1].runId }, { ...pair[1], runId: pair[0].runId }], scope))
      .toThrow("issued run");
    expect(() => osControlRunControlChannel(pair, freshWorkRoot("wc-osc-other-scope"))).toThrow("issued run");
    expect(() => osControlRunControlChannel([pair[0], pair[0]], scope)).toThrow("one OS control attempt");
    // A released lease is not a live worker.
    expect(await fixture.launcher.releaseUnopened(pair[1].confinement)).toEqual({ state: "released" });
    expect(() => osControlRunControlChannel(pair, scope)).toThrow("no live launcher issuance");
    // The pair's leases return before the probe attempt takes its two principals.
    expect(await fixture.launcher.releaseUnopened(pair[0].confinement)).toEqual({ state: "released" });
    // A probe attempt's two workers are not an OS control attempt.
    const factory = createProbeSessionFactory({ launcher: fixture.launcher,
      drivers: { opencode: new ConfinedRecordingDriver(fixture.launcher, {}, { id: "opencode" }) }, route: fixture.seam().route,
      workRoot: freshWorkRoot("wc-osc-probe"), hostOS: HOST });
    const probe = await factory.openProbeAttempt(offlineRequest());
    if (!probe.opened) throw new Error(`the probe attempt did not open: ${probe.reason}`);
    const probeRuns = probe.attempt.workers.map((worker) => ({ confinement: worker.confinement, runId: worker.runId })) as unknown as
      readonly [ControlledRun, ControlledRun];
    expect(() => osControlRunControlChannel(probeRuns, path.dirname(path.join(resolveWorkRoot().workRoot, ...probe.attempt.runStore.split("/")))))
      .toThrow("one OS control attempt");
  });
});

describe("production scope registry roots are created only through the launcher-owned trusted creator (contract round 21)", () => {
  test("a probe daemon scope's root created by the factory is admitted at issuance, at the seal and at dispatch with the rig's own protection off", async () => {
    const fixture = confinedLauncher({ accounts: 2, operatorProtection: false });
    const workRoot = freshWorkRoot("wc-r21-scope");
    const root = registryRoot(workRoot);
    expect(existsSync(root)).toBe(false);
    const factory = createProbeSessionFactory({ launcher: fixture.launcher,
      drivers: { opencode: new ConfinedRecordingDriver(fixture.launcher, {}, { id: "opencode" }) }, route: fixture.seam().route, workRoot, hostOS: HOST });
    // Issuance: both workers are established in the root the factory created through the creator.
    const outcome = await factory.openProbeAttempt(offlineRequest());
    if (!outcome.opened) throw new Error(`the probe attempt did not open: ${outcome.reason}`);
    expect(hasTrustedRegistryLayout(root)).toBe(true);
    // The seal: the launcher re-measures both workers' run-store access while sealing.
    const external = resolveWorkRoot().workRoot;
    const sealed = await sealWith(outcome.attempt, (runId) => path.join(external, ...outcome.attempt.runStore.split("/"), runId, RUN_REGISTRY_ENTRY_FILENAME));
    expect(sealed().receiptBodies?.runStore).toBe(outcome.attempt.runStore);
    // Dispatch: the launcher re-measures again before opening each worker's child.
    await openWorker(fixture.launcher, outcome.attempt, 0);
    await openWorker(fixture.launcher, outcome.attempt, 1);
    expect(fixture.opened).toHaveLength(2);
    // The rig never laid out a root: production's creator alone made it admissible.
    expect(fixture.operatorProtections()).toBe(0);
  });

  test("a scope root a plain mkdir created is left as it is, and the launcher refuses it (the rig's protection off)", async () => {
    const fixture = confinedLauncher({ accounts: 2, operatorProtection: false });
    const workRoot = freshWorkRoot("wc-r21-plain");
    mkdirSync(registryRoot(workRoot), { recursive: true });
    const factory = createProbeSessionFactory({ launcher: fixture.launcher,
      drivers: { opencode: new ConfinedRecordingDriver(fixture.launcher, {}, { id: "opencode" }) }, route: fixture.seam().route, workRoot, hostOS: HOST });
    const outcome = await factory.openProbeAttempt(offlineRequest());
    expect(outcome).toMatchObject({ opened: false });
    expect(hasTrustedRegistryLayout(registryRoot(workRoot))).toBe(false);
    expect(fixture.opened).toHaveLength(0);
  });

  test("a supervisor creates its registry root through the creator; a confined dispatch is admitted with the rig's own protection off", async () => {
    const fixture = confinedLauncher({ operatorProtection: false });
    const driver = new ConfinedRecordingDriver(fixture.launcher, { x: { value: "confined-ok" } });
    const workRoot = freshWorkRoot("wc-r21-supervisor");
    const supervisor = new Supervisor({ workRoot, drivers: { confined: driver }, gitRunner: new RecordingGitRunner("c".repeat(40)),
      hostOS: HOST, launcher: fixture.seam() });
    expect(hasTrustedRegistryLayout(registryRoot(workRoot))).toBe(true);
    const result = await supervisor.run({ script: "async function run(){ return await agent('x'); }", scriptId: "r21", args: null,
      driverId: "confined", callerGrant: WRITE, runId: `run-wc-r21-${++unique}` }, WRITE);
    expect(result.value).toBe("confined-ok");
    expect(driver.dispatched).toHaveLength(1);
    expect(fixture.operatorProtections()).toBe(0);
    // An existing root is left exactly as it is (for the launcher's own check), never re-created.
    const existing = freshWorkRoot("wc-r21-existing");
    mkdirSync(registryRoot(existing), { recursive: true });
    new Supervisor({ workRoot: existing, drivers: {}, gitRunner: new RecordingGitRunner("c".repeat(40)), hostOS: HOST });
    expect(hasTrustedRegistryLayout(registryRoot(existing))).toBe(false);
  });

  test("the log relay only ever creates a run's own directory inside an existing registry root", () => {
    const workRoot = freshWorkRoot("wc-r21-log");
    const runDirectory = path.join(registryRoot(workRoot), "run-log-0001");
    markLogExecution(runDirectory, "execution-1");
    expect(existsSync(registryRoot(workRoot))).toBe(false);
    mkdirSync(registryRoot(workRoot));
    markLogExecution(runDirectory, "execution-1");
    expect(JSON.parse(readFileSync(path.join(runDirectory, "log-execution.json"), "utf8"))).toEqual({ execution: "execution-1" });
  });
});

describe("RR18-03: a registry root removed after it was ensured is never recreated by a run or run-scoped directory", () => {
  test("the run directory is created non-recursively inside the ensured root; a vanished root is the named refusal, never recreated", () => {
    const workRoot = freshWorkRoot("wc-rr18-helper");
    const root = ensureTrustedRegistryRoot(workRoot);
    expect(createRunDirectory(root, "run-rr18-0001", { exclusive: true })).toBe(path.join(root, "run-rr18-0001"));
    expect(() => createRunDirectory(root, "run-rr18-0001", { exclusive: true })).toThrow();
    expect(createRunDirectory(root, "run-rr18-0001", { exclusive: false })).toBe(path.join(root, "run-rr18-0001"));
    createRunScopedDirectory(path.join(root, "run-rr18-0001", "commits", "op-1"));
    expect(existsSync(path.join(root, "run-rr18-0001", "commits", "op-1"))).toBe(true);
    // The disappearance control: the root vanishes between the ensure and the creation.
    rmSync(root, { recursive: true, force: true });
    expect(() => createRunDirectory(root, "run-rr18-0002", { exclusive: false })).toThrow(RunRegistryRootMissing);
    expect(existsSync(root)).toBe(false);
    expect(() => createRunScopedDirectory(path.join(root, "run-rr18-0002", "budget"))).toThrow(RunRegistryRootMissing);
    expect(existsSync(root)).toBe(false);
    // The supervisor's own path goes back through the trusted creator, never a plain mkdir.
    expect(hasTrustedRegistryLayout(ensureTrustedRegistryRoot(workRoot))).toBe(true);
  });

  test("a probe operation's worker whose daemon-scope root vanished after the attempt opened fails with the named reason, and no root comes back", async () => {
    // The attempt's two workers stay live while the operation's worker is set up: one synthesized principal for it.
    const fixture = confinedLauncher({ accounts: 2, syntheticAccounts: 1 });
    const workRoot = freshWorkRoot("wc-rr18-probe");
    const driver = new ConfinedRecordingDriver(fixture.launcher, { "say ok": { value: "ok" } }, { id: "opencode" });
    const factory = createProbeSessionFactory({ launcher: fixture.launcher, drivers: { opencode: driver }, route: fixture.seam().route,
      workRoot, hostOS: HOST });
    const outcome = await factory.openProbeAttempt(offlineRequest());
    if (!outcome.opened) throw new Error(`the probe attempt did not open: ${outcome.reason}`);
    const root = registryRoot(workRoot);
    expect(hasTrustedRegistryLayout(root)).toBe(true);
    rmSync(root, { recursive: true, force: true });
    const opened = fixture.opened.length;
    await expect(probeOperationDispatcher(outcome.attempt)!.dispatch({ label: "after-removal", prompt: "say ok", model: "m", effort: "default" }))
      .rejects.toThrow("The run registry root is missing");
    expect(existsSync(root)).toBe(false);
    expect(fixture.opened).toHaveLength(opened);
  }, 30_000);

  test("a supervisor run started after its root vanished goes back through the trusted creator (a protected root), never a plain mkdir", async () => {
    const fixture = confinedLauncher({ operatorProtection: false });
    const driver = new ConfinedRecordingDriver(fixture.launcher, { x: { value: "confined-ok" } });
    const workRoot = freshWorkRoot("wc-rr18-supervisor");
    const supervisor = new Supervisor({ workRoot, drivers: { confined: driver }, gitRunner: new RecordingGitRunner("c".repeat(40)),
      hostOS: HOST, launcher: fixture.seam() });
    rmSync(registryRoot(workRoot), { recursive: true, force: true });
    const result = await supervisor.run({ script: "async function run(){ return await agent('x'); }", scriptId: "rr18", args: null,
      driverId: "confined", callerGrant: WRITE, runId: `run-wc-rr18-${++unique}` }, WRITE);
    expect(result.value).toBe("confined-ok");
    expect(hasTrustedRegistryLayout(registryRoot(workRoot))).toBe(true);
    expect(fixture.operatorProtections()).toBe(0);
  }, 30_000);
});

describe("contract round 23 (RR18-01, item 7): native token inspection is required on the Windows branch, on any host", () => {
  test("the rig's creator offers it: both workers are issued on NATIVE policy-compliant facts (Batch logon) and each open is inspected again", async () => {
    const fixture = confinedLauncher({ accounts: 2 });
    const factory = createProbeSessionFactory({ launcher: fixture.launcher,
      drivers: { opencode: new ConfinedRecordingDriver(fixture.launcher, {}, { id: "opencode" }) }, route: fixture.seam().route,
      workRoot: freshWorkRoot("wc-token-native"), hostOS: HOST });
    const outcome = await factory.openProbeAttempt(offlineRequest());
    if (!outcome.opened) throw new Error(`the probe attempt did not open: ${outcome.reason}`);
    for (const worker of outcome.attempt.workers) {
      const issuance = launcherIssuanceOf(worker.confinement)!.issuance;
      expect(issuance.creationToken).toMatchObject({ source: "native", policy: "accepted", facts: { logonType: 4 } });
      // A Windows SID principal is its own reading; a POSIX host's uid principal maps to its synthetic SID.
      expect(issuance.creationToken?.source === "native" && issuance.creationToken.facts.accountSid).toBe(tokenSidOf(issuance.principal));
    }
    await openWorker(fixture.launcher, outcome.attempt, 0);
    expect(fixture.opened).toHaveLength(1);
  });

  test("the deliberate no-capability creator is refused by name before any child runs", async () => {
    const fixture = confinedLauncher({ accounts: 2, creationTokenInspection: false });
    const factory = createProbeSessionFactory({ launcher: fixture.launcher,
      drivers: { opencode: new ConfinedRecordingDriver(fixture.launcher, {}, { id: "opencode" }) }, route: fixture.seam().route,
      workRoot: freshWorkRoot("wc-token-off"), hostOS: HOST });
    const outcome = await factory.openProbeAttempt(offlineRequest());
    expect(outcome).toMatchObject({ opened: false, state: "failed" });
    expect((outcome as { reason: string }).reason).toContain("must support native creation-time token inspection");
    expect(fixture.opened).toHaveLength(0);
  });
});

describe("contract round 23 (RR18-02, XC22-m1): every release is requested, awaited and settled — never assumed", () => {
  const BUDGET = 30_000;
  function scopeFactory(fixture: ReturnType<typeof confinedLauncher>, workRoot: string) {
    return createProbeSessionFactory({ launcher: fixture.launcher,
      drivers: { opencode: new ConfinedRecordingDriver(fixture.launcher, {}, { id: "opencode" }) }, route: fixture.seam().route, workRoot, hostOS: HOST });
  }
  const released = (worker: ProbeAttempt["workers"][number], launcher: ConfinedWorkerLauncher["launcher"], budgetMs = 20_000) =>
    releaseConfinedWorker(launcher, worker.confinement, worker.confinement.spawn.assignment, worker.confinement.spawn.checkout,
      JSON.parse(worker.confinement.spawn.grantCanonical) as Grant, { budgetMs, retryMs: 25 });

  test.if(process.platform === "win32")("a release requested while a sibling establishment is still in its bootstrap completes after the sibling finishes", async () => {
    const hold = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    // Attempt 1 issues bootstraps 1 and 2; attempt 2's first establishment (3) is held inside its census lock.
    // Two attempts overlap (the first's two workers live while the second establishes): the second's principals are synthesized.
    const fixture = confinedLauncher({ accounts: 2, syntheticAccounts: 2, holdBootstrap: { at: 3, until: hold.promise, entered: entered.resolve } });
    const workRoot = freshWorkRoot("wc-r23-sibling");
    const first = await scopeFactory(fixture, workRoot).openProbeAttempt(offlineRequest());
    if (!first.opened) throw new Error(`the first attempt did not open: ${first.reason}`);
    const second = scopeFactory(fixture, workRoot).openProbeAttempt(offlineRequest());
    await entered.promise;
    let settled: string | undefined;
    const release = released(first.attempt.workers[0], fixture.seam().launcher).then((result) => (settled = result));
    await new Promise((resolve) => setTimeout(resolve, 300));
    // Requested and recorded, but waiting for the sibling: neither released nor dropped as held.
    expect(settled).toBeUndefined();
    hold.resolve();
    expect(await release).toBe("unopened-released");
    expect(launcherIssuanceOf(first.attempt.workers[0].confinement)).toBeUndefined();
    const opened = await second;
    if (opened.opened) await released(opened.attempt.workers[0], fixture.seam().launcher);
  }, BUDGET);

  test.if(process.platform === "win32")("a release against an unwritable registry (registry-unavailable) completes after the root is restored", async () => {
    const fixture = confinedLauncher({ accounts: 2 });
    const workRoot = freshWorkRoot("wc-r23-unwritable");
    const outcome = await scopeFactory(fixture, workRoot).openProbeAttempt(offlineRequest());
    if (!outcome.opened) throw new Error(`the probe attempt did not open: ${outcome.reason}`);
    const worker = outcome.attempt.workers[0];
    const root = registryRoot(workRoot);
    const supervisor = windowsApi().currentUserSid();
    const icacls = (...args: string[]) => {
      const run = Bun.spawnSync(["icacls", root, ...args]);
      if (run.exitCode !== 0) throw new Error(`icacls failed: ${run.stderr.toString()}`);
    };
    // The supervisor may no longer add the census lock file to the root.
    icacls("/deny", `*${supervisor}:(WD)`);
    let settled: string | undefined;
    let restored = false;
    try {
      const release = released(worker, fixture.seam().launcher).then((result) => (settled = result));
      await new Promise((resolve) => setTimeout(resolve, 400));
      // Pending (registry-unavailable): never released, never dropped; the issuance stays live and accounted.
      expect(settled).toBeUndefined();
      expect(launcherIssuanceOf(worker.confinement)).toBeDefined();
      icacls("/remove:d", `*${supervisor}`);
      restored = true;
      expect(await release).toBe("unopened-released");
      expect(launcherIssuanceOf(worker.confinement)).toBeUndefined();
    } finally {
      if (!restored) icacls("/remove:d", `*${supervisor}`);
    }
  }, BUDGET);

  test("a started worker is released only on the launcher's fence witness, which returns its principal to the pool", async () => {
    const fixture = confinedLauncher({ accounts: 2 });
    const workRoot = freshWorkRoot("wc-r23-started");
    const outcome = await scopeFactory(fixture, workRoot).openProbeAttempt(offlineRequest());
    if (!outcome.opened) throw new Error(`the probe attempt did not open: ${outcome.reason}`);
    await openWorker(fixture.launcher, outcome.attempt, 0);
    expect(await released(outcome.attempt.workers[0], fixture.seam().launcher)).toBe("fenced");
    expect(launcherIssuanceOf(outcome.attempt.workers[0].confinement)).toBeUndefined();
    expect(await released(outcome.attempt.workers[1], fixture.seam().launcher)).toBe("unopened-released");
    // Both principals are back in the pool, their run-store entries revoked: a new attempt is issued on them.
    const again = await scopeFactory(fixture, workRoot).openProbeAttempt(offlineRequest());
    expect(again).toMatchObject({ opened: true });
  }, BUDGET);

  test("an unopened worker released through the awaited `released` result never reaches the fence path", async () => {
    const fixture = confinedLauncher({ accounts: 2 });
    const outcome = await scopeFactory(fixture, freshWorkRoot("wc-r23-no-fence")).openProbeAttempt(offlineRequest());
    if (!outcome.opened) throw new Error(`the probe attempt did not open: ${outcome.reason}`);
    const original = outcome.attempt.workers[0].confinement;
    // A view of the confinement that counts every read of its fence source.
    let fenceReads = 0;
    const counted = Object.create(original, { fenceSource: { get() { fenceReads++; return original.fenceSource; } } }) as EstablishedConfinement;
    const launcher = fixture.seam().launcher;
    const seam: ConfinedWorkerLauncher["launcher"] = { establish: launcher.establish,
      releaseUnopened: (confinement) => launcher.releaseUnopened!(confinement === counted ? original : confinement) };
    expect(await releaseConfinedWorker(seam, counted, original.spawn.assignment, original.spawn.checkout,
      JSON.parse(original.spawn.grantCanonical) as Grant, { budgetMs: 2_000, retryMs: 25 })).toBe("unopened-released");
    expect(fenceReads).toBe(0);
    expect(fixture.releasedUnopened).toEqual([original.spawn.assignment.opId]);
  }, BUDGET);

  test("pending and unknown are never treated as released: held at the budget, accounted, and settled by a later request", async () => {
    let cleanupFails = true;
    const fixture = confinedLauncher({ accounts: 2, unopenedCleanupFails: () => cleanupFails });
    const outcome = await scopeFactory(fixture, freshWorkRoot("wc-r23-pending")).openProbeAttempt(offlineRequest());
    if (!outcome.opened) throw new Error(`the probe attempt did not open: ${outcome.reason}`);
    const worker = outcome.attempt.workers[0];
    // native-cleanup-pending until the budget: held, the issuance still live (the lease accounted).
    expect(await released(worker, fixture.seam().launcher, 300)).toBe("held");
    expect(launcherIssuanceOf(worker.confinement)).toBeDefined();
    // The release stays requested: the worker can no longer be opened.
    await expect(openWorker(fixture.launcher, outcome.attempt, 0)).rejects.toThrow("pending release");
    // Requested again: a pending cleanup that clears WITHIN the budget is retried until it settles.
    setTimeout(() => { cleanupFails = false; }, 200);
    expect(await released(worker, fixture.seam().launcher, 5_000)).toBe("unopened-released");
    // An issuance no launcher answers for (unknown) is never released either.
    const copy = { ...outcome.attempt.workers[1].confinement, spawn: structuredClone(outcome.attempt.workers[1].confinement.spawn) } as EstablishedConfinement;
    expect(await releaseConfinedWorker(fixture.seam().launcher, copy, copy.spawn.assignment, copy.spawn.checkout,
      JSON.parse(copy.spawn.grantCanonical) as Grant, { budgetMs: 200, retryMs: 25 })).toBe("held");
  }, BUDGET);

  test("a dispatch's finish that is still held at its budget is retried by the next finish, never final", async () => {
    let cleanupFails = true;
    const fixture = confinedLauncher({ unopenedCleanupFails: () => cleanupFails });
    const workRoot = freshWorkRoot("wc-r23-finish");
    const runId = `run-wc-r23-${++unique}`;
    const checkout = path.join(workRoot, "worktrees", runId);
    mkdirSync(checkout, { recursive: true });
    const grant = readOnlyGrant();
    const branch = `afw/${runId}/s`;
    const request: DispatchRequest = {
      opId: `${runId}-call-0`, callIdentity: "call-0", runId, stepId: "s", attemptId: `${runId}-call-0-a1`, prompt: "x", model: MODEL,
      effort: "default", grant, worktree: { path: checkout, baseCommit: "c".repeat(40), owner: runId, branch },
      interaction: "autonomous", timeoutMs: 60_000, attachments: [], options: {},
    };
    const assignment = readOnlyAssignment({ runId, opId: request.opId, attemptId: request.attemptId, branch,
      base: "c".repeat(40), inputDigest: evidenceDigest({ runId }), deadlineAt: Date.now() + 60_000 });
    ensureTrustedRegistryRoot(workRoot);
    mkdirSync(runDir(workRoot, runId));
    const admitted = await establishConfinedWorker({ launch: { ...fixture.seam(), release: { budgetMs: 300, retryMs: 25 } },
      driver: new ConfinedRecordingDriver(fixture.launcher, {}), request, assignment, stepGrant: grant, outputSource: "text", hostOS: HOST,
      workRoot, runDir: runDir(workRoot, runId) });
    if (!admitted.established) throw new Error(admitted.error.envelope.message);
    expect(await admitted.attempt.finish()).toBe("held");
    cleanupFails = false;
    expect(await admitted.attempt.finish()).toBe("unopened-released");
    // Both outcomes are recorded durably, in order.
    const recorded = readFileSync(path.join(runDir(workRoot, runId), "confined", `${request.opId}.jsonl`), "utf8").trim().split("\n")
      .map((line) => { const { release, reason } = JSON.parse(line) as { release: string; reason?: string }; return reason ? `${release} (${reason})` : release; });
    // The held record names the launcher's reason.
    expect(recorded).toEqual(["held (native-cleanup-pending)", "unopened-released"]);
  }, BUDGET);
});

describe("contract round 23 (item 3): the probe confirmation admits a NEVER-probed route's setting through a shipping adapter's own policy", () => {
  test("under the dispatcher's confirmation the subject's setting is admitted and launched; an unverified attempt or another model is refused before any launch", async () => {
    const request = requestFor("claude-cli", "stream", "stream-json", "claude");
    // No operator evidence for the route: its adapter's policy refuses any setting it never observed.
    const { fixture, daemon, probes } = await stockProbes("wc-r23-confirmation");
    try {
      const outcome = await probes.openProbeAttempt(request);
      if (!outcome.opened) throw new Error(`expected an opened attempt: ${JSON.stringify(outcome)}`);
      const operation = { label: "model", prompt: "report ok", model: MODEL, effort: "medium" };
      // Unverified: no confirmation, so the adapter's own policy refuses the never-probed setting before any launch.
      const unconfirmed = await probeOperationDispatcher(outcome.attempt)!.dispatch(operation);
      const refusedCode = unconfirmed.dispatched ? unconfirmed.settlement.failure?.code : unconfirmed.code;
      expect(refusedCode).toBe("setting-unsupported");
      expect(fixture.opened).toHaveLength(0);
      // Verified: the dispatcher confirms exactly this dispatch; the adapter admits it and launches once.
      expect(verifyProbeAttempt(request, outcome)).toMatchObject({ verified: true });
      const confirmed = await probeOperationDispatcher(outcome.attempt)!.dispatch(operation);
      expect(confirmed).toMatchObject({ dispatched: true });
      expect(fixture.opened).toHaveLength(1);
      expect(fixture.opened[0]!.descriptor.assignment.opId).toBe(confirmed.request.opId);
      // Another model is not the route's probe: refused by the same policy, nothing launched.
      const other = await probeOperationDispatcher(outcome.attempt)!.dispatch({ ...operation, label: "model-unsupported", model: "another-model" });
      const otherCode = other.dispatched ? other.settlement.failure?.code : other.code;
      expect(otherCode).toBe("setting-unsupported");
      expect(fixture.opened).toHaveLength(1);
    } finally { await daemon.close(); }
  }, 30_000);
});

describe("XC24-F3: a release still pending when a probe attempt closes is kept, retried and settled — never dropped", () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  function heldFactory(fixture: ReturnType<typeof confinedLauncher>, label: string, heldRetry: { budgetMs: number; periodMs: number }) {
    return createProbeSessionFactory({ launcher: fixture.launcher,
      drivers: { opencode: new ConfinedRecordingDriver(fixture.launcher, {}, { id: "opencode" }) }, route: fixture.seam().route,
      workRoot: freshWorkRoot(label), hostOS: HOST, release: { budgetMs: 200, retryMs: 25 }, heldRetry });
  }

  test("a started worker whose fence is still pending at close is held with its reason, retried in the background, and settles", async () => {
    let jobLive = true;
    const fixture = confinedLauncher({ accounts: 2, jobLive: () => jobLive });
    const outcome = await heldFactory(fixture, "wc-r25-held-settles", { budgetMs: 10_000, periodMs: 50 }).openProbeAttempt(offlineRequest());
    if (!outcome.opened) throw new Error(`the probe attempt did not open: ${outcome.reason}`);
    const { attempt } = outcome;
    await openWorker(fixture.launcher, attempt, 0);
    await openWorker(fixture.launcher, attempt, 1);
    // The job still lives: no fence witness — the launcher's typed fence result is pending, never fenced.
    await expect(attempt.lifecycle.close()).rejects.toThrow("a: held (fence-unavailable), b: held (fence-unavailable)");
    expect(probeHeldReleases(attempt)!.map((held) => [held.runId, held.reason]))
      .toEqual(attempt.workers.map((worker) => [worker.runId, "fence-unavailable"]));
    expect(attempt.workers.every((worker) => launcherIssuanceOf(worker.confinement) !== undefined)).toBe(true);
    // The job ends: the session's own retry settles both releases on the fence.
    jobLive = false;
    for (let i = 0; i < 100 && probeHeldReleases(attempt)!.length > 0; i++) await sleep(50);
    expect(probeHeldReleases(attempt)).toEqual([]);
    expect(attempt.workers.map((worker) => launcherIssuanceOf(worker.confinement))).toEqual([undefined, undefined]);
    await expect(attempt.lifecycle.close()).rejects.toThrow("already closed");
  }, 30_000);

  test("one that never settles within the budget is reported held with its reason (creator-release-timeout) and is retried by the next close", async () => {
    let finishCreatorRelease!: () => void;
    const creatorCleanup = new Promise<void>((resolve) => { finishCreatorRelease = resolve; });
    const fixture = confinedLauncher({ accounts: 2, creatorRelease: () => creatorCleanup, creatorReleaseWaitMs: 50 });
    const outcome = await heldFactory(fixture, "wc-r25-held-budget", { budgetMs: 300, periodMs: 50 }).openProbeAttempt(offlineRequest());
    if (!outcome.opened) throw new Error(`the probe attempt did not open: ${outcome.reason}`);
    const { attempt } = outcome;
    await openWorker(fixture.launcher, attempt, 0);
    await openWorker(fixture.launcher, attempt, 1);
    await expect(attempt.lifecycle.close()).rejects.toThrow("held (creator-release-timeout)");
    // Past the retry budget: still held, with the launcher's named reason, and still issued (never released early).
    await sleep(700);
    expect(probeHeldReleases(attempt)!.map((held) => held.reason)).toEqual(["creator-release-timeout", "creator-release-timeout"]);
    expect(attempt.workers.every((worker) => launcherIssuanceOf(worker.confinement) !== undefined)).toBe(true);
    // The creator's cleanup completes: the next close asks again and every worker is fenced.
    finishCreatorRelease();
    expect(await attempt.lifecycle.close()).toMatchObject({ released: true });
    expect(probeHeldReleases(attempt)).toEqual([]);
    expect(attempt.workers.map((worker) => launcherIssuanceOf(worker.confinement))).toEqual([undefined, undefined]);
  }, 30_000);
});
