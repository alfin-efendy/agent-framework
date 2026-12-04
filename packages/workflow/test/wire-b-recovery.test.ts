// W6-WIRE-B recovery items (spec 3.1, 6.1, 7.3, 7.6, 9.3; plan 1.1 items 8 and 9):
//   item 1: the provider-acceptance half of F41 through the live confined dispatch — a
//           verified probe report binds the plan (provider key + checkpointed handles)
//           before dispatch; resume looks the original acceptance up READ-ONLY (zero
//           redispatch); an unprobed route reports its prerequisite; evidence that does
//           not verify refuses the dispatch;
//   item 6: a fallback route requiring a tool the STEP grant does not carry is refused
//           before any establishment or dispatch (`fallback-tool-denied`);
//   item 3 (iv): a pending committed-writer replacement survives a supervisor restart:
//           the fresh supervisor re-gates the SAME item (decidable) and never raises a
//           duplicate pending row.

import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { evidenceDigest, loadFixture, type CapabilityRecord, type ProbeReport } from "@afw/schemas";
import { Journal } from "../src/journal/journal.ts";
import { RecordingGitRunner } from "./support/git-runner.ts";
import { freshWorkRoot } from "./helpers.ts";
import { ConfinedRecordingDriver, OFFLINE_EXECUTABLE, OFFLINE_REVISION, OFFLINE_ROUTE, confinedLauncher } from "./_confined-doubles.ts";
import {
  InjectedFault, Supervisor, workspaceWriteGrant, type DispatchRequest, type DriverContext, type Grant, type Settlement,
} from "../src/index.ts";
import type { OperationLookup, RecoveryMapping } from "../src/contracts/backend-handle.ts";
import type { ConfinedWorkerLauncher } from "../src/supervisor/confined-dispatch.ts";
import { refuseTransport } from "../src/boundary/refusal.ts";
import { writeFileSync } from "node:fs";
import { productionRouteResolver } from "../src/daemon.ts";
import { ClaudeCliDriver } from "../src/drivers/claude-cli.ts";
import type { AgentDriver } from "../src/index.ts";
import { WRITER_GRANT } from "../../../tests/fixtures/git-double/writer-run.ts";
import { committedScript, replacementRun } from "../../../tests/fixtures/git-double/writer-replacement.ts";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;
const BUDGET_90_S = 90_000;

const WRITE: Grant = workspaceWriteGrant();
const HOST = process.platform === "win32" ? "windows" : "linux";
const uid = () => "wb-" + randomUUID().replace(/-/g, "").slice(0, 16);
const ONE = "async function run(){ return await agent('work', { model: 'm' }); }";

const locator = { scope: "operation", kind: "operation", wireMethod: "accepted", field: "job", lookup: "jobs/read",
  uniqueAcceptance: true, evidenceRef: "lookup-job" } as const;
const key = { wireMethod: "jobs/start", field: "request", lookup: "jobs/by-request", uniqueAcceptance: true,
  deduplicated: true, evidenceRef: "lookup-request" } as const;

/** The route's verified recovery evidence (capability record + probe report) for the confined test driver. */
function recoveryEvidence(model = "m") {
  const report = loadFixture("probe-report", "good") as Extract<ProbeReport, { outcome: "exercised" }>;
  const record = loadFixture("capability-record", "good") as CapabilityRecord;
  report.subject = { ...report.subject, driver: "confined", adapterVersion: "1.0.0", mode: OFFLINE_ROUTE, model };
  Object.assign(record, report.subject);
  const mapping: RecoveryMapping = { providerKey: key, operationLocator: locator };
  report.recoveryMapping = mapping;
  for (const [name, entry] of Object.entries(mapping)) {
    if (entry === "unavailable") continue;
    report.receipts.push({ ...report.receipts[0]!, id: entry.evidenceRef, action: name, outcome: "pass", target: entry.field,
      lookupTrial: { field: entry.field, lookup: entry.lookup, wireMethod: entry.wireMethod, beforeDisconnect: "accepted-1",
        afterReconnect: "accepted-1", acceptedOperations: 1, repeatedKey: name === "providerKey" } });
  }
  const { evidenceDigest: _old, ...bytes } = report;
  report.evidenceDigest = evidenceDigest(bytes);
  record.probeReportRef!.digest = report.evidenceDigest;
  return { record, report, expected: { subject: report.subject, revision: report.revision } };
}

/** A confined driver that checkpoints an operation handle, optionally crashes mid-generation, and answers lookups. */
class RecoverableDriver extends ConfinedRecordingDriver {
  readonly requestKeys: Array<string | undefined> = [];
  readonly lookups: OperationLookup[] = [];
  crash = false;
  override async dispatch(req: DispatchRequest, ctx?: DriverContext): Promise<Settlement> {
    this.requestKeys.push(req.requestKey);
    ctx?.onBackendHandle?.({ kind: "operation", field: "job", wireMethod: "accepted", lookup: "jobs/read", value: "job-1" });
    if (this.crash) {
      this.dispatched.push({ req, ctx });
      throw new InjectedFault("supervisor crash during the provider generation");
    }
    return super.dispatch(req, ctx);
  }
  async lookupOperation(op: OperationLookup) {
    this.lookups.push(op);
    return { status: "unique" as const, acceptanceId: "job-1", state: "pending" as const };
  }
}

function seamWith(fixture: ReturnType<typeof confinedLauncher>, recovery?: ReturnType<typeof recoveryEvidence>, tools?: string[]): ConfinedWorkerLauncher {
  return {
    launcher: { establish: async (request) => { fixture.established.push(request.assignment?.opId ?? ""); return fixture.launcher.establish(request); } },
    route: () => ({ route: OFFLINE_ROUTE, executable: OFFLINE_EXECUTABLE, executableRevision: OFFLINE_REVISION,
      ...(tools ? { requires: { tools } } : {}) }),
    ...(recovery ? { evidence: () => ({ recovery }) } : {}),
  };
}

describe("item 1: provider-acceptance recovery through the live confined dispatch", () => {
  // Plain: 205 / 205 / 167 ms on Windows, 66 ms on WSL2; opens a listener.
  test("a verified probe report binds the plan before dispatch; resume looks the acceptance up read-only with zero redispatch", async () => {
    const fixture = confinedLauncher();
    const driver = new RecoverableDriver(fixture.launcher, { work: { value: "done" } });
    driver.crash = true;
    const workRoot = freshWorkRoot("wb-f41-probed");
    const make = () => new Supervisor({ workRoot, drivers: { confined: driver }, gitRunner: new RecordingGitRunner("c".repeat(40)),
      hostOS: HOST, launcher: seamWith(fixture, recoveryEvidence()) });
    const origin = await make().run({ script: ONE, scriptId: "f41", args: null, driverId: "confined", callerGrant: WRITE, runId: uid() }, WRITE);
    expect(origin.status).toBe("interrupted");
    const opId = `${origin.runId}-call-0`;
    const rows = new Journal(path.join(workRoot, "runs", origin.runId, "operations", opId, "journal.jsonl")).readAll();
    expect(rows.map((row) => row.kind)).toEqual(["run-open", "dispatch", "handle-checkpoint"]);
    const recorded = rows[1] as { recovery?: { requestKey?: string; route?: string } };
    expect(recorded.recovery?.route).toBe(OFFLINE_ROUTE);
    expect(recorded.recovery?.requestKey).toBeDefined();
    expect(driver.requestKeys).toEqual([recorded.recovery!.requestKey]);
    const resumer = make();
    const resumed = await resumer.resume(origin.runId, origin.capabilityToken, WRITE);
    expect(resumed.status).toBe("blocked");
    expect(driver.dispatched).toHaveLength(1);
    expect(driver.lookups).toHaveLength(1);
    expect(driver.lookups[0]!.handles.map((handle) => handle.value)).toEqual(["job-1"]);
    expect(resumer.operationRecoveryOf(origin.runId, origin.capabilityToken, opId)).toMatchObject({
      plan: { state: "prepared", providerKey: true }, lookup: { status: "unique", acceptanceId: "job-1" } });
  }, BUDGET_30_S);

  // Plain: 193 / 187 / 164 ms on Windows, 49 ms on WSL2; opens a listener.
  test("an unprobed route dispatches and honestly reports its probe prerequisite (never a pass)", async () => {
    const fixture = confinedLauncher();
    const driver = new RecoverableDriver(fixture.launcher, { work: { value: "done" } });
    const supervisor = new Supervisor({ workRoot: freshWorkRoot("wb-f41-unprobed"), drivers: { confined: driver },
      gitRunner: new RecordingGitRunner("c".repeat(40)), hostOS: HOST, launcher: seamWith(fixture) });
    const result = await supervisor.run({ script: ONE, scriptId: "f41", args: null, driverId: "confined", callerGrant: WRITE, runId: uid() }, WRITE);
    expect(result.status).toBe("completed");
    expect(driver.requestKeys).toEqual([undefined]);
    expect(supervisor.operationRecoveryOf(result.runId, result.capabilityToken, `${result.runId}-call-0`)).toMatchObject({
      plan: { state: "prerequisite", prerequisite: `probe:confined/${OFFLINE_ROUTE}` } });
  }, BUDGET_30_S);

  test("probe evidence that does not verify for the dispatch refuses it: zero establishments, zero dispatch", async () => {
    const fixture = confinedLauncher();
    const driver = new RecoverableDriver(fixture.launcher, { work: { value: "done" } });
    const supervisor = new Supervisor({ workRoot: freshWorkRoot("wb-f41-mismatch"), drivers: { confined: driver },
      gitRunner: new RecordingGitRunner("c".repeat(40)), hostOS: HOST, launcher: seamWith(fixture, recoveryEvidence("another-model")) });
    await expect(supervisor.run({ script: ONE, scriptId: "f41", args: null, driverId: "confined", callerGrant: WRITE, runId: uid() }, WRITE))
      .rejects.toMatchObject({ envelope: { code: "provider-recovery-unverified" } });
    expect(fixture.established).toHaveLength(0);
    expect(driver.dispatched).toHaveLength(0);
  });
});

describe("item 6: the fallback requiring a tool the step grant does not carry", () => {
  const TOOLED: Grant = { ...WRITE, tools: { allow: ["inspect"], deny: [] } };
  const identity = { peer: OFFLINE_ROUTE, credentialSource: "operator-login", billingPrincipal: "operator" };
  const run = async (label: string, script: string) => {
    const fixture = confinedLauncher();
    const driver = new ConfinedRecordingDriver(fixture.launcher, { work: { value: "fallback-ok" } }, { routeIdentity: identity });
    const supervisor = new Supervisor({ workRoot: freshWorkRoot(label), drivers: { confined: driver },
      gitRunner: new RecordingGitRunner("c".repeat(40)), hostOS: HOST, launcher: seamWith(fixture, undefined, ["inspect"]) });
    const outcome = await supervisor.run({ script, scriptId: "fb", args: null, driverId: "confined", callerGrant: TOOLED, runId: uid() }, TOOLED)
      .then((result) => ({ value: result.value, code: undefined as string | undefined }),
        (error: { envelope?: { code?: string } }) => ({ value: undefined, code: error.envelope?.code }));
    return { ...outcome, fixture, driver };
  };

  // Plain: 180 / 172 / 155 ms on Windows, 52 ms on WSL2; opens a listener.
  test("the authorized control: a step grant carrying the tool dispatches the fallback", async () => {
    const authorized = await run("wb-fallback-ok", "async function run(){ return await agent('work'); }");
    expect(authorized.value).toBe("fallback-ok");
    expect(authorized.driver.dispatched).toHaveLength(1);
  }, BUDGET_30_S);

  test("a step narrowed to drop the tool is refused before establishment, with zero dispatch", async () => {
    const narrowed = await run("wb-fallback-denied",
      "async function run(){ return await agent('work', { permissions: { tools: { allow: [] } } }); }");
    expect(narrowed.code).toBe("fallback-tool-denied");
    expect(narrowed.fixture.established).toHaveLength(0);
    expect(narrowed.driver.dispatched).toHaveLength(0);
  });
});

/** A copy of an issued (frozen) record with exactly ONE field changed. */
function override(record: Record<string, unknown>, field: string, value: unknown): Record<string, unknown> {
  return { ...record, [field]: value };
}

describe("M1: binary identity at each launch and the complete issued binding", () => {
  test("a replaced executable is digested again at its next resolution (no stale revision)", () => {
    const dir = freshWorkRoot("wb-m1-binary");
    const binary = path.join(dir, "claude-binary");
    writeFileSync(binary, "first build");
    const resolveRoute = productionRouteResolver((name) => name === "claude" ? binary : null);
    const driver: AgentDriver = new ClaudeCliDriver({ run: async () => ({ code: 0, stdout: "" }) });
    const first = resolveRoute(driver, {} as DispatchRequest) as { executableRevision: string };
    writeFileSync(binary, "replaced build");
    const second = resolveRoute(driver, {} as DispatchRequest) as { executableRevision: string };
    expect(first.executableRevision).toMatch(/^sha-256:[0-9a-f]{64}$/);
    expect(second.executableRevision).not.toBe(first.executableRevision);
  });

  for (const [field, doctor] of [
    ["executable", (spawn: Record<string, unknown>) => override(spawn, "executable", "another-binary")],
    ["checkout", (spawn: Record<string, unknown>) => override(spawn, "checkout", path.join(String(spawn["checkout"]), "elsewhere"))],
    ["egress", (spawn: Record<string, unknown>) => override(spawn, "egress", { mode: "default-deny", allow: ["127.0.0.1:1"] })],
  ] as const) {
    // Plain (slowest of 3 cases: "an issued binding with a mismatched checkout is refused b..."): 143 / 153 / 122 ms on Windows, 48 ms on WSL2; opens a listener.
    test(`an issued binding with a mismatched ${field} is refused before driver dispatch`, async () => {
      const fixture = confinedLauncher();
      const driver = new ConfinedRecordingDriver(fixture.launcher, { work: { value: "never" } });
      const seam: ConfinedWorkerLauncher = { ...seamWith(fixture), launcher: { establish: async (request) => {
        const outcome = await fixture.launcher.establish(request);
        return outcome.established ? override(outcome as unknown as Record<string, unknown>, "spawn", doctor(outcome.spawn as unknown as Record<string, unknown>)) as never : outcome;
      } } };
      const supervisor = new Supervisor({ workRoot: freshWorkRoot("wb-m1-issued"), drivers: { confined: driver },
        gitRunner: new RecordingGitRunner("c".repeat(40)), hostOS: HOST, launcher: seam });
      await expect(supervisor.run({ script: ONE, scriptId: "m1", args: null, driverId: "confined", callerGrant: WRITE, runId: uid() }, WRITE))
        .rejects.toMatchObject({ envelope: { code: "execution-boundary-failed" } });
      expect(driver.dispatched).toHaveLength(0);
    }, BUDGET_30_S);
  }
});

describe("M7 (transport half): an invalid launcher binding stays failed, never provisioning", () => {
  for (const [code, expected] of [["launcher-unconfined-refused", "execution-boundary-failed"],
    ["launcher-boundary-unprovisioned", "execution-boundary-unavailable"]] as const) {
    // Plain (slowest of 2 cases: "a launcher refusal launcher-unconfined-refused maps to ex..."): 142 / 158 / 119 ms on Windows, 44 ms on WSL2; opens a listener.
    test(`a launcher refusal ${code} maps to ${expected}`, async () => {
      const fixture = confinedLauncher();
      const driver = new ConfinedRecordingDriver(fixture.launcher, {});
      Object.assign(driver, { dispatch: async () => { refuseTransport(code, "the launcher refused the binding"); } });
      const supervisor = new Supervisor({ workRoot: freshWorkRoot("wb-m7"), drivers: { confined: driver },
        gitRunner: new RecordingGitRunner("c".repeat(40)), hostOS: HOST, launcher: seamWith(fixture) });
      await expect(supervisor.run({ script: ONE, scriptId: "m7", args: null, driverId: "confined", callerGrant: WRITE, runId: uid() }, WRITE))
        .rejects.toMatchObject({ envelope: { code: expected } });
    }, BUDGET_30_S);
  }
});

type Approval = { kind?: string; approval?: { kind?: string; opId?: string; target?: { gateId?: string } } };

describe("item 3 (iv): a pending replacement survives a supervisor restart", () => {
  // Plain: 7940 / 7304 / 7688 ms on Windows, 576 ms on WSL2; spawns processes.
  test("a fresh supervisor re-gates the same item, never raises a duplicate row, and accepts its decision", async () => {
    const { run } = replacementRun("wb-replacement-reload");
    const original = await run.supervisor.run({ script: committedScript("writer-v1"), scriptId: "rr", args: null, driverId: "fake",
      callerGrant: WRITER_GRANT }, WRITER_GRANT);
    expect(original.status).toBe("completed");
    const revised = committedScript("writer-v2");
    const first = await run.supervisor.resume(original.runId, original.capabilityToken, WRITER_GRANT, { revisedScript: revised });
    expect(first.status).toBe("blocked");
    const decisions = () => readFileSync(path.join(run.workRoot, "runs", original.runId, "decisions.jsonl"), "utf8")
      .split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line) as Approval);
    const pendingRows = () => decisions().filter((row) => row.approval?.kind === "pending");
    expect(pendingRows()).toHaveLength(1);
    const pending = pendingRows()[0]!.approval!;

    // A restarted supervisor resumes WITHOUT a decision: still blocked, no duplicate row.
    const restarted = run.freshSupervisor();
    expect((await restarted.resume(original.runId, original.capabilityToken, WRITER_GRANT, { revisedScript: revised })).status).toBe("blocked");
    expect(pendingRows()).toHaveLength(1);

    // Another restart (startup reload): the human decides the SAME item on it.
    const fresh = run.freshSupervisor();
    expect(fresh.reloadPendingReplacements()).toBe(1);
    expect(fresh.pendingItemOf(original.runId)?.opId).toBe(pending.opId);
    const decision = fresh.decideGate("approve", { runId: original.runId, opId: pending.opId!, revision: fresh.pendingItemOf(original.runId)!.revision,
      humanIdentity: "ada", runCapabilityToken: original.capabilityToken });
    expect(decision).toEqual({ status: "approved" });
    const continued = await fresh.resume(original.runId, original.capabilityToken, WRITER_GRANT, { revisedScript: revised });
    expect(continued.status).toBe("completed");
    expect(pendingRows()).toHaveLength(1);
    expect(decisions().filter((row) => row.approval?.kind === "decision" && row.approval.opId === pending.opId)).toHaveLength(1);
  }, BUDGET_90_S);
});
