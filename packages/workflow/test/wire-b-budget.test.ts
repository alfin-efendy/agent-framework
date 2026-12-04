// W6-WIRE-B budget items (spec 4.3, 6.3, 6.4, 6.6; plan 1.1 items 5 and 8):
//   item 8: a reported output-cap overrun FAILS the call, charges the actual usage and
//           disables the route's cap claim; a worker FAILURE carrying a numeric reading
//           is charged;
//   item 7: every script-visible budget read is recorded with the reading run, including
//           a read the replay cursor hands off to the live ledger after a crash;
//   item 3 (iii): a writer recovered at resume settles with its last authenticated
//           reading, is charged exactly once and returns its unused reservation.

import { describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import * as path from "node:path";
import { fakeTemplate } from "../src/capability.ts";
import { RecordingGitRunner } from "./support/git-runner.ts";
import { freshWorkRoot } from "./helpers.ts";
import {
  InjectedFault, Journal, Supervisor, workspaceWriteGrant,
  type AgentDriver, type CancelResult, type DispatchRequest, type DriverContext, type Grant, type Settlement,
} from "../src/index.ts";
import type { CapabilityRecord, JournalRecord } from "@afw/schemas";
import {
  HAVE_GIT, RecordingWriterDriver, WRITER_GRANT, digest, makeWriterRun, writeOptions,
} from "../../../tests/fixtures/git-double/writer-run.ts";

const WRITE: Grant = workspaceWriteGrant();
const HOST = process.platform === "win32" ? "windows" : "linux";
type Observation = Extract<JournalRecord, { kind: "budget-observation" }>["observation"];

/** A metered, cap-enforcing route whose reported usage is scripted per prompt (it may overrun or fail). */
class ScriptedMeter implements AgentDriver {
  readonly id = "meter";
  readonly version = "1.0.0";
  readonly launch = "in-process" as const;
  readonly metered = true;
  readonly enforcesOutputCap = true;
  constructor(private readonly script: Record<string, { tokens: number; fail?: boolean }>) {}
  async capability(ctx: DriverContext): Promise<CapabilityRecord> { return fakeTemplate(ctx.hostOS, ctx.model); }
  async dispatch(req: DispatchRequest): Promise<Settlement> {
    const entry = this.script[req.prompt] ?? { tokens: 0 };
    const usage = { outputTokens: entry.tokens };
    return entry.fail
      ? { opId: req.opId, outcome: "failure", usage, sideEffect: "none", outputSource: "text", raw: {},
          failure: { code: "worker-failed", message: "the worker failed", remediation: "retry", retriable: true } as never }
      : { opId: req.opId, outcome: "value", value: `ok-${req.prompt}`, usage, sideEffect: "none", outputSource: "text", raw: {} };
  }
  async cancel(opId: string): Promise<CancelResult> { return { opId, cancelled: "best-effort" }; }
}

function tape(workRoot: string, ownerRunId: string): Observation[] {
  const file = path.join(workRoot, "runs", ownerRunId, "budget", "journal.jsonl");
  if (!existsSync(file)) return [];
  return new Journal(file).readAll().flatMap((row) => row.kind === "budget-observation" ? [row.observation] : []);
}

function meterSupervisor(label: string, script: ConstructorParameters<typeof ScriptedMeter>[0]) {
  const workRoot = freshWorkRoot(label);
  const driver = new ScriptedMeter(script);
  const make = () => new Supervisor({ workRoot, drivers: { meter: driver }, gitRunner: new RecordingGitRunner("c".repeat(40)), hostOS: HOST });
  return { workRoot, make };
}

describe("item 8: output-cap overrun and failure-settlement charging", () => {
  test("an overrun FAILS the call, charges the actual usage and disables the route's cap claim", async () => {
    const { workRoot, make } = meterSupervisor("b8-overrun", { over: { tokens: 9 }, next: { tokens: 1 } });
    const script = "async function run(){ const a = await agent('over', { budget: 4 }); let b; " +
      "try { b = await agent('next', { budget: 4 }); } catch (e) { b = String(e && e.message || e); } return [a, b, budget.spent()]; }";
    const result = await make().run({ script, scriptId: "b8", args: null, driverId: "meter", callerGrant: WRITE,
      turnIdentity: "b8-overrun-turn", budgetTotal: 100 }, WRITE);
    const [first, second, spent] = result.value as [unknown, unknown, number];
    expect(first).toBeNull();
    expect(String(second)).toContain("call-budget-refused");
    expect(spent).toBe(9);
    const settles = new Journal(path.join(workRoot, "runs", result.runId, "journal.jsonl")).readAll()
      .filter((row) => row.kind === "settle") as Array<{ failure?: { code?: string } }>;
    expect(settles[0]?.failure?.code).toBe("output-cap-overrun");
  });

  test("a worker FAILURE settlement carrying a numeric reading is charged", async () => {
    const { make } = meterSupervisor("b8-failure", { fail: { tokens: 6, fail: true } });
    const result = await make().run({ script: "async function run(){ const a = await agent('fail'); return [a, budget.spent()]; }",
      scriptId: "b8", args: null, driverId: "meter", callerGrant: WRITE, turnIdentity: "b8-failure-turn", budgetTotal: 100 }, WRITE);
    expect(result.value).toEqual([null, 6]);
  });
});

describe("item 7: run-bound budget reads", () => {
  test("every recorded read names the reading run, also the reads a resume hands off to the live ledger", async () => {
    const { workRoot, make } = meterSupervisor("b7-reads", { x: { tokens: 2 } });
    const script = "async function run(){ const s = budget.spent(); const r = await agent('x'); return [s, r, budget.spent(), budget.remaining()]; }";
    const origin = await make().run({ script, scriptId: "b7", args: null, driverId: "meter", callerGrant: WRITE,
      turnIdentity: "b7-turn", budgetTotal: 50, faultBeforeAdmit: 0 }, WRITE);
    expect(origin.status).toBe("interrupted");
    const resumed = await make().resume(origin.runId, origin.capabilityToken, WRITE);
    expect(resumed.value).toEqual([0, "ok-x", 2, 48]);
    const reads = tape(workRoot, origin.runId).filter((event) => event.kind === "read");
    expect(reads.length).toBeGreaterThanOrEqual(3);
    for (const read of reads) expect((read as { runId?: string }).runId).toBe(origin.runId);
  });
});

/** A metered, cap-enforcing fenced writer reporting a fixed usage. */
class MeteredWriter implements AgentDriver {
  readonly id = "metered-writer";
  readonly version = "1.0.0";
  readonly launch = "in-process" as const;
  readonly requiresFencedCapture = true;
  readonly metered = true;
  readonly enforcesOutputCap = true;
  constructor(private readonly inner: RecordingWriterDriver) {}
  async capability(ctx: DriverContext): Promise<CapabilityRecord> { return this.inner.capability(ctx); }
  async dispatch(req: DispatchRequest): Promise<Settlement> { return { ...(await this.inner.dispatch(req)), usage: { outputTokens: 3 } }; }
  async cancel(opId: string): Promise<CancelResult> { return this.inner.cancel(opId); }
}

describe("item 3 (iii): a writer recovered at resume is charged once against its run", () => {
  // Plain: 3868 / 3612 / 3821 ms on Windows, 289 ms on WSL2; spawns processes.
  test.if(HAVE_GIT)("the recovered settlement carries its authenticated reading; one debit, one release", async () => {
    const writers = { write: { files: { "answer.txt": "four\n" }, value: "four", sideEffect: "written" as const } };
    const run = makeWriterRun("b3-recovered", { writers, extraDrivers: { "metered-writer": new MeteredWriter(new RecordingWriterDriver(writers)) } });
    const options = { ...(JSON.parse(writeOptions([{ path: "answer.txt", kinds: ["add"] }], digest("checker"), "metered-writer")) as object), budget: 5 };
    const original = Journal.prototype.append;
    const spy = spyOn(Journal.prototype, "append").mockImplementation(function (this: Journal, record: unknown) {
      original.call(this, record);
      const row = record as { kind?: string };
      if (row.kind === "candidate" && "format" in (record as object)) throw new InjectedFault("origin crash after the candidate");
    });
    let origin;
    try {
      origin = await run.supervisor.run({ script: `async function run(){ return await agent('write', ${JSON.stringify(options)}); }`,
        scriptId: "b3r", args: null, driverId: "metered-writer", callerGrant: WRITER_GRANT, turnIdentity: "b3-recovered-turn", budgetTotal: 100 },
        WRITER_GRANT);
    } finally {
      spy.mockRestore();
    }
    expect(origin.status).toBe("interrupted");
    const opId = `${origin.runId}-call-0`;
    const resumed = await run.freshSupervisor().resume(origin.runId, origin.capabilityToken, WRITER_GRANT);
    expect(resumed.status).toBe("completed");
    const settle = run.runRecords(origin.runId).find((row) => row.kind === "settle" && row.opId === opId) as { usage?: unknown } | undefined;
    expect(settle?.usage).toEqual({ outputTokens: 3 });
    const mine = tape(run.workRoot, origin.runId).filter((event) => (event as { opId?: string }).opId === opId);
    expect(mine.filter((event) => event.kind === "debit")).toHaveLength(1);
    expect(mine.filter((event) => event.kind === "release")).toHaveLength(1);
  }, 60_000);
});
