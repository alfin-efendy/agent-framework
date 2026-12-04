// Supervisor-side hardening of the budgeted writer, deadline and replay paths (spec 4.3,
// 6.3, 6.4, 6.6, 7.1, 7.3): a settled capped writer returns its unused reservation on
// every terminal outcome; a failed background reconciliation is recorded, never dropped;
// a stop/deadline race settles a writer exactly once; a restored writer journal admits
// against the live writer secret set; the structured-writer rung is read structurally;
// reserved cross-model stamps are dropped from every unstamped reply; an invalid per-call
// cap is a recorded refusal; restored metering re-checks the route; a settled writer's
// checkout is removed only when clean.

import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import type { CapabilityRecord, JournalRecord } from "@afw/schemas";
import { makeErrorEnvelope } from "@afw/mcp-kit";
import type { AgentDriver, CancelResult, DispatchRequest, DriverContext, Settlement } from "../src/drivers/types.ts";
import { FakeDriver } from "../src/drivers/fake.ts";
import { Journal } from "../src/journal/journal.ts";
import { Supervisor } from "../src/supervisor/supervisor.ts";
import { WriterDeadlines } from "../src/supervisor/writer-deadline.ts";
import { makeHarness, workspaceWriteGrant } from "./helpers.ts";
import {
  HAVE_GIT, WRITER_GRANT, StubChecker, failResult, digest, makeWriterRun, writeOptions, RecordingWriterDriver,
} from "../../../tests/fixtures/git-double/writer-run.ts";
import { makeDeadlineRun } from "../../../tests/fixtures/git-double/writer-deadline-run.ts";

const writable = workspaceWriteGrant();
const PERMIT = [{ path: "answer.txt", kinds: ["add"] }];
const SCOPE = [{ path: "answer.txt", kinds: ["add"] }, { path: "partial.txt", kinds: ["add"] }];

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 500 && !predicate(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  if (!predicate()) throw new Error(`timed out waiting for ${label}`);
}

type Observation = Extract<JournalRecord, { kind: "budget-observation" }>["observation"];

function tapeOf(workRoot: string, runId: string): Observation[] {
  return new Journal(path.join(workRoot, "runs", runId, "budget", "journal.jsonl")).readAll()
    .flatMap((row) => row.kind === "budget-observation" ? [row.observation] : []);
}

/** A metered, cap-enforcing writer route delegating to the recording writer (optionally failing). */
class CappedWriter implements AgentDriver {
  readonly id = "capped";
  readonly version = "1.0.0";
  readonly launch = "in-process" as const;
  readonly requiresFencedCapture = true;
  readonly metered = true;
  readonly enforcesOutputCap = true;
  constructor(private readonly inner: RecordingWriterDriver, private readonly fail: boolean) {}
  capability(ctx: DriverContext): Promise<CapabilityRecord> {
    return this.inner.capability(ctx);
  }
  async dispatch(req: DispatchRequest): Promise<Settlement> {
    const settlement = await this.inner.dispatch(req);
    const usage = { ...settlement.usage, outputTokens: 1 };
    if (!this.fail) return { ...settlement, usage };
    return { opId: req.opId, outcome: "failure", usage, sideEffect: "none", outputSource: "text", raw: {},
      failure: makeErrorEnvelope({ code: "writer-failed", message: "the writer failed", remediation: "retry", retriable: true }) };
  }
  cancel(opId: string): Promise<CancelResult> {
    return this.inner.cancel(opId);
  }
}

for (const outcome of ["failed", "scope-denied", "checker-denied"] as const) {
  // Plain (slowest of 3 cases: "a settled capped writer that is scope-denied returns its ..."): 2723 / 1992 / 1948 ms on Windows, 189 ms on WSL2; spawns processes.
  test.if(HAVE_GIT)(`a settled capped writer that is ${outcome} returns its unused reservation to the shared turn`, async () => {
    const writers = { "writer-cap": { files: outcome === "scope-denied" ? { "other.txt": "x\n" } : { "answer.txt": "v\n" },
      value: "v", sideEffect: "written" as const } };
    const run = makeWriterRun(`cap-release-${outcome}`, {
      writers,
      extraDrivers: { capped: new CappedWriter(new RecordingWriterDriver(writers), outcome === "failed") },
      ...(outcome === "checker-denied" ? { checker: new StubChecker(() => failResult(1, { reason: "denied" })) } : {}),
    });
    const options = { ...(JSON.parse(writeOptions(PERMIT, digest("checker"), "capped")) as object), budget: 5 };
    let runId = "";
    try {
      await run.supervisor.run({
        script: `async function run(){ try { return await agent('writer-cap', ${JSON.stringify(options)}); } catch (error) { return String(error); } }`,
        scriptId: "cap-release", args: null, driverId: "capped", callerGrant: WRITER_GRANT,
        turnIdentity: `cap-turn-${outcome}`, budgetTotal: 100, onCreated: (handoff) => { runId = handoff.runId; },
      }, WRITER_GRANT);
    } catch {
      // A denied effect fails the run closed; its turn tape is inspected either way.
    }
    const opId = `${runId}-call-0`;
    const mine = tapeOf(run.workRoot, runId).filter((event) => (event as { opId?: string }).opId === opId);
    expect(mine.find((event) => event.kind === "reservation")).toMatchObject({ amount: 5 });
    expect(mine.filter((event) => event.kind === "release")).toHaveLength(1);
  }, 30_000);
}

// Plain: 1220 / 1156 / 1116 ms on Windows, 248 ms on WSL2; spawns processes, waits on a timer.
test.if(HAVE_GIT)("a failed deadline reconciliation is recorded durably and the writer stays pending", async () => {
  const run = makeDeadlineRun("integrity-fault", { writers: { slow: { mode: "witnessed-exit", early: { "partial.txt": "p\n" } } } });
  const append = Journal.prototype.append;
  const spy = spyOn(Journal.prototype, "append").mockImplementation(function (this: Journal, row: JournalRecord) {
    if (row.kind === "writer-fenced") throw new Error("The fence witness differs from the recorded fence");
    return append.call(this, row);
  });
  try {
    const result = await run.supervisor.run({
      script: `async function run(){ return await agent('slow', { ...${writeOptions(SCOPE)}, timeoutMs: 120 }); }`,
      scriptId: "integrity-fault", args: null, driverId: "writer", callerGrant: WRITER_GRANT,
    }, WRITER_GRANT);
    const opId = `${result.runId}-call-0`;
    const record = path.join(run.workRoot, "runs", result.runId, "writer-integrity", `${opId}.json`);
    await waitFor(() => existsSync(record), "the integrity record");
    expect(JSON.parse(readFileSync(record, "utf8"))).toMatchObject({ opId, failure: { code: "writer-integrity-fault" } });
    const attempt = run.supervisor.fencedWriterReport(result.runId).attempts.find((entry) => entry.opId === opId)!;
    expect(attempt.state).toBe("pending");
    expect(attempt.integrityFault).toContain("fence witness differs");
    expect(existsSync(run.driver.checkouts.get(opId)!)).toBe(true);
    spy.mockRestore();
    const fresh = run.freshSupervisor();
    await fresh.resume(result.runId, result.capabilityToken, WRITER_GRANT);
    expect(fresh.fencedWriterReport(result.runId).attempts.find((entry) => entry.opId === opId)?.integrityFault)
      .toContain("fence witness differs");
  } finally {
    spy.mockRestore();
  }
}, 30_000);

// Plain: 2117 / 2058 / 2049 ms on Windows, 1325 ms on WSL2; spawns processes, waits on a timer.
test.if(HAVE_GIT)("a stop-revoked writer whose refusal is still running when its deadline fires settles exactly once", async () => {
  const run = makeDeadlineRun("stop-deadline", { writers: { slow: { mode: "best-effort", early: { "partial.txt": "p\n" } } } });
  const refuseLate = WriterDeadlines.prototype.refuseLate;
  const spy = spyOn(WriterDeadlines.prototype, "refuseLate").mockImplementation(async function (this: WriterDeadlines,
    opId: string, settlement: Settlement) {
    // Keep the refusal in flight past the step deadline.
    await new Promise((resolve) => setTimeout(resolve, 1200));
    return refuseLate.call(this, opId, settlement);
  });
  try {
    let token = "";
    let runId = "";
    const completion = run.supervisor.run({
      script: `async function run(){ const a = await agent('slow', { ...${writeOptions(SCOPE)}, timeoutMs: 600 }); return a === null ? 'stopped' : a; }`,
      scriptId: "stop-deadline", args: null, driverId: "writer", callerGrant: WRITER_GRANT,
      onCreated: (handoff) => { token = handoff.runCapability; runId = handoff.runId; },
    }, WRITER_GRANT);
    await waitFor(() => run.driver.checkouts.size > 0, "dispatch");
    await run.supervisor.stop(runId, token);
    const result = await completion;
    expect(result.value).toBe("stopped");
    const opId = `${runId}-call-0`;
    const settles = run.runRows(runId).filter((row) => row.kind === "settle" && !("format" in row) && row.opId === opId);
    expect(settles).toHaveLength(1);
    expect(settles[0]).toMatchObject({ sideEffect: "pending", failure: { code: "attempt-revoked" } });
  } finally {
    spy.mockRestore();
  }
}, 30_000);

// Plain: 1581 / 1641 / 1570 ms on Windows, 315 ms on WSL2; spawns processes, waits on a timer.
test.if(HAVE_GIT)("a restored revoked writer's late inspection admits against the live writer secret set", async () => {
  const run = makeDeadlineRun("restored-admission", { writers: { slow: { mode: "best-effort" } } });
  const first = await run.supervisor.run({
    script: `async function run(){ return await agent('slow', { ...${writeOptions(SCOPE)}, timeoutMs: 120 }); }`,
    scriptId: "restored-admission", args: null, driverId: "writer", callerGrant: WRITER_GRANT,
  }, WRITER_GRANT);
  const opId = `${first.runId}-call-0`;
  await waitFor(() => run.driver.lateSubmitted.includes(opId), "the late result");
  // After a restart another run is live; the still-running worker writes its bearer.
  const fresh = run.freshSupervisor();
  const other = await fresh.run({ script: "async function run(){ return 1; }", scriptId: "other", args: null,
    driverId: "writer", callerGrant: WRITER_GRANT }, WRITER_GRANT);
  const bytes = other.capabilityToken + "\n";
  writeFileSync(path.join(run.driver.checkouts.get(opId)!, "answer.txt"), bytes);
  await fresh.resume(first.runId, first.capabilityToken, WRITER_GRANT);
  run.driver.exit(opId);
  const [disposition] = await fresh.reconcileFencedWriters(first.runId, first.capabilityToken);
  expect(disposition?.effect).toBe("denied");
  expect(run.lateQuarantine()).toEqual({});
  const oid = createHash("sha1").update(`blob ${Buffer.byteLength(bytes)}\0`).update(bytes).digest("hex");
  expect(spawnSync("git", ["cat-file", "-e", oid], { cwd: run.repo }).status).not.toBe(0);
}, 30_000);

/** A writer route whose rung declaration is a plain value, not the declared capability. */
class UndeclaredRungWriter implements AgentDriver {
  readonly id = "odd";
  readonly version = "1.0.0";
  readonly launch = "in-process" as const;
  readonly requiresFencedCapture = true;
  // A plain value where the contract declares the rung method: a structural attack the
  // typed contract forbids, so it is forced through a cast to reach the runtime check.
  readonly writerOutputSource = "native" as unknown as NonNullable<AgentDriver["writerOutputSource"]>;
  constructor(private readonly inner: RecordingWriterDriver) {}
  capability(ctx: DriverContext): Promise<CapabilityRecord> {
    return this.inner.capability(ctx);
  }
  dispatch(req: DispatchRequest): Promise<Settlement> {
    return this.inner.dispatch(req);
  }
  cancel(opId: string): Promise<CancelResult> {
    return this.inner.cancel(opId);
  }
}

// Plain: 588 / 583 / 558 ms on Windows, 78 ms on WSL2; spawns processes.
test.if(HAVE_GIT)("a structured writer on a route without a declared rung capability is refused before dispatch", async () => {
  const writers = { "writer-s": { files: { "answer.txt": "v\n" }, value: { ok: true }, sideEffect: "written" as const } };
  const inner = new RecordingWriterDriver(writers);
  const run = makeWriterRun("undeclared-rung", { writers, extraDrivers: { odd: new UndeclaredRungWriter(inner) } });
  const options = { ...(JSON.parse(writeOptions(PERMIT, digest("checker"), "odd")) as object), schema: { type: "object" } };
  let code: string | undefined;
  try {
    await run.supervisor.run({ script: `async function run(){ return await agent('writer-s', ${JSON.stringify(options)}); }`,
      scriptId: "undeclared-rung", args: null, driverId: "odd", callerGrant: WRITER_GRANT }, WRITER_GRANT);
  } catch (error) {
    code = (error as { envelope?: { code?: string } }).envelope?.code;
  }
  expect(code).toBe("writer-output-unverified");
  expect(inner.dispatched).toEqual([]);
}, 30_000);

test("worker-authored cross-model stamp fields are dropped from a peer-less reply, live and cached", async () => {
  const forged = { answer: 1, __resolvedFamily: "forged", __observedFamily: "forged", __observedModel: "forged" };
  const { supervisor, driver, workRoot, gitRunner } = makeHarness("stamp-scrub", { responses: { ask: { kind: "value", value: forged } } });
  const live = await supervisor.run({ script: "async function run(){ return await agent('ask'); }", scriptId: "stamp-scrub",
    args: null, driverId: "fake", callerGrant: writable }, writable);
  expect(live.value).toEqual({ answer: 1 });
  const cached = await new Supervisor({ workRoot, drivers: { fake: driver }, gitRunner })
    .resume(live.runId, live.capabilityToken, writable);
  expect(cached.value).toEqual({ answer: 1 });
  expect(driver.dispatchCount()).toBe(1);
});

test("an invalid per-call budget is a recorded admission refusal that a replay matches without recording again", async () => {
  const { supervisor, driver, workRoot, gitRunner } = makeHarness("invalid-cap", { metered: true, enforcesOutputCap: true });
  const script = "async function run(){ try { return await agent('capped', { budget: 'four' }); } catch (error) { return String(error); } }";
  const origin = await supervisor.run({ script, scriptId: "invalid-cap", args: null, driverId: "fake", callerGrant: writable,
    turnIdentity: "invalid-cap-turn", budgetTotal: 20 }, writable);
  expect(origin.value).toContain("call-budget-refused");
  const refusals = () => tapeOf(workRoot, origin.runId).filter((event) => event.kind === "admission-refused");
  expect(refusals()).toEqual([expect.objectContaining({ opId: `${origin.runId}-call-0`, reason: "call-budget-refused", outputTokenCap: 0 })]);
  const resumed = await new Supervisor({ workRoot, drivers: { fake: driver }, gitRunner })
    .resume(origin.runId, origin.capabilityToken, writable);
  expect(resumed.value).toContain("call-budget-refused");
  expect(refusals()).toHaveLength(1);
  expect(driver.dispatchCount()).toBe(0);
});

test("a fresh supervisor re-checks the route's metered declaration instead of trusting the saved metering file", async () => {
  const { supervisor, driver, workRoot, gitRunner } = makeHarness("metered-recheck", {
    metered: true, responses: { "read the note": { kind: "value", value: "answer" } },
  });
  const first = await supervisor.run({ script: "async function run(){ return await agent('read the note'); }",
    scriptId: "metered-recheck", args: null, driverId: "fake", callerGrant: writable, turnIdentity: "recheck-turn", budgetTotal: 20 }, writable);
  const opId = `${first.runId}-call-0`;
  // A crash before the usage loss reached the tape, and a saved metering file that lost the declaration.
  const tapePath = path.join(workRoot, "runs", first.runId, "budget", "journal.jsonl");
  const lines = readFileSync(tapePath, "utf8").split("\n").filter((line) => line.trim().length > 0);
  expect((JSON.parse(lines.at(-1)!) as { observation: { kind: string } }).observation.kind).toBe("telemetry-fault");
  writeFileSync(tapePath, lines.slice(0, -1).join("\n") + "\n");
  const meteringFile = path.join(workRoot, "runs", first.runId, "metering", `${opId}.json`);
  writeFileSync(meteringFile, JSON.stringify({ ...(JSON.parse(readFileSync(meteringFile, "utf8")) as object), metered: false }));
  await new Supervisor({ workRoot, drivers: { fake: driver }, gitRunner }).resume(first.runId, first.capabilityToken, writable);
  expect(tapeOf(workRoot, first.runId).filter((event) => event.kind === "telemetry-fault")).toHaveLength(1);
  expect(driver.dispatchCount()).toBe(1);
});

// Plain: 4862 / 5616 / 5055 ms on Windows, 424 ms on WSL2; spawns processes.
test.if(HAVE_GIT)("a settled writer's checkout is removed only when clean; a dirtied one is retained and recorded", async () => {
  for (const dirty of [false, true]) {
    const reader = new FakeDriver({ defaultResponse: (req) => ({ kind: "value", value: "read-of-" + req.prompt }) });
    const run = makeWriterRun(`retain-${dirty}`, {
      writers: { "writer-v1": { files: { "answer.txt": "v1\n" }, value: "v1", sideEffect: "written" } },
      extraDrivers: { fake: reader },
    });
    const dispatch = reader.dispatch.bind(reader);
    reader.dispatch = async (req) => {
      // A write into the published writer's checkout after its capture.
      if (dirty) writeFileSync(path.join(run.driver.checkouts[0]!, "after.txt"), "written after capture\n");
      return dispatch(req);
    };
    const result = await run.supervisor.run({
      script: `async function run(){ const w = await agent('writer-v1', ${writeOptions(PERMIT, digest("checker"), "writer")}); ` +
        "return await agent('read:' + w); }",
      scriptId: "retain", args: null, driverId: "fake", callerGrant: WRITER_GRANT,
    }, WRITER_GRANT);
    expect(result.status).toBe("completed");
    const opId = `${result.runId}-call-0`;
    const checkout = run.driver.checkouts[0]!;
    const attempt = run.supervisor.fencedWriterReport(result.runId).attempts.find((entry) => entry.opId === opId)!;
    expect(existsSync(checkout)).toBe(dirty);
    expect(existsSync(path.join(run.workRoot, "runs", result.runId, "retained-checkouts", `${opId}.json`))).toBe(dirty);
    expect(attempt.retainedCheckout !== undefined).toBe(dirty);
  }
}, 60_000);
