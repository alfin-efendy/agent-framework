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
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { evidenceDigest, launchChallengeOf, loadFixture, type CapabilityRecord, type ProbeReport, type ProbeSubject } from "@afw/schemas";
import { OsBoundaryLauncher } from "../src/boundary/index.ts";
import { verifyProbeAttempt, type ProbeAttempt, type ProbeAttemptRequest } from "../src/contracts/index.ts";
import { createProbeScopedDaemon, productionRouteResolver } from "../src/daemon.ts";
import { createProbeSessionFactory } from "../src/supervisor/probe-session.ts";
import { workspaceWriteGrant } from "../src/permissions/grant.ts";
import { RecordingGitRunner } from "./support/git-runner.ts";
import { freshWorkRoot } from "./helpers.ts";
import { ConfinedRecordingDriver, OFFLINE_ROUTE, confinedLauncher } from "./_confined-doubles.ts";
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
  const fixture = options.fixture ?? confinedLauncher({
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
      expect(await outcome.attempt.lifecycle.close()).toMatchObject({ released: true });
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
  const nonce = `nonce-wc-off-${++unique}-0123456789abcdef`;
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
    // Both accounts are free again: a fresh attempt leases two distinct principals.
    expect(await factory.openProbeAttempt(offlineRequest())).toMatchObject({ opened: true });
  });

  test("a failed native cleanup is reported and the lease stays HELD (never assumed released)", async () => {
    const fixture = confinedLauncher({ accounts: 2, failBootstrapAt: 2, unopenedCleanupFails: true });
    const factory = factoryOver(fixture, "wc-unopened-held");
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
      const supervisor = new Supervisor({ workRoot, drivers: { confined: driver }, gitRunner: new RecordingGitRunner("c".repeat(40)),
        hostOS: HOST, launcher: fixture.seam() });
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
