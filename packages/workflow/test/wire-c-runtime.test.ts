// W6-WIRE-C runtime adoptions of the round-7/8 contract shapes:
//   - group outcomes are tagged `group-outcome` journal records (plan 1.1 item 9), replacing
//     the sidecar; the sequence check keeps each execution's order and refuses a repeated
//     member; a batch append is all-or-nothing;
//   - the active call's phase reaches the progress card's task line (`task.phase`);
//   - a stopped run's terminal status is the script's own outcome, identical on the library,
//     IPC and MCP surfaces (spec 6.6, 8.2-8.4 define stop as a cancellation request);
//   - the ledger half of the one budget read rule: every durable read names its run;
//   - an explicit merge goes through the contract's read-only `MergeJournal`; nothing but a
//     merge is possible through it.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { evidenceDigest, type JournalRecord } from "@afw/schemas";
import { Journal } from "../src/journal/journal.ts";
import { BudgetLedger } from "../src/budget/ledger.ts";
import { JournalAdmissionStore } from "../src/contracts/budget-authority.ts";
import { MergeJournalView, SupervisorCommitService } from "../src/commit-service.ts";
import { TrustedWriterVerification } from "../src/writer-verification.ts";
import { createSupervisorMcpFamily } from "../src/supervisor/mcp-handlers.ts";
import { SupervisorIpcServer } from "../src/supervisor/ipc-server.ts";
import { createInProcessServer } from "../src/ipc/index.ts";
import { readOnlyGrant, workspaceWriteGrant } from "../src/permissions/grant.ts";
import { FakeDriver } from "../src/drivers/fake.ts";
import { RecordingGitRunner } from "./support/git-runner.ts";
import { freshWorkRoot } from "./helpers.ts";
import { heldDriver } from "./_confined-doubles.ts";
import { Supervisor, renderProgressCard, type Grant } from "../src/index.ts";

const WRITE: Grant = workspaceWriteGrant();
const HOST = process.platform === "win32" ? "windows" : "linux";

function supervisorWith(label: string, extra: Record<string, ReturnType<typeof heldDriver>["driver"]> = {}) {
  const workRoot = freshWorkRoot(label);
  return { workRoot, supervisor: new Supervisor({ workRoot, drivers: { fake: new FakeDriver(), ...extra },
    gitRunner: new RecordingGitRunner("c".repeat(40)), hostOS: HOST }) };
}

const groupRows = (workRoot: string, runId: string) =>
  new Journal(path.join(workRoot, "runs", runId, "groups", "journal.jsonl")).readAll()
    .filter((row): row is Extract<JournalRecord, { kind: "group-outcome" }> => row.kind === "group-outcome");

describe("group outcomes are tagged journal records (plan 1.1 item 9)", () => {
  test("a pure member's failure and a value member are journaled per execution in completion order; a resume adds its own execution", async () => {
    const { workRoot, supervisor } = supervisorWith("wc-groups");
    const script = "async function run(){ return await parallel([()=>agent('a'), ()=>{ throw new Error('boom'); }]); }";
    const first = await supervisor.run({ script, scriptId: "g", args: null, driverId: "fake", callerGrant: WRITE }, WRITE);
    expect(first.status).toBe("completed");
    const rows = groupRows(workRoot, first.runId);
    expect(rows.map((row) => [row.position.group, row.outcome]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))))
      .toEqual([[{ kind: "parallel", index: 0 }, "value"], [{ kind: "parallel", index: 1 }, "failed"]]);
    expect(new Set(rows.map((row) => row.execution)).size).toBe(1);
    expect(rows.map((row) => row.order)).toEqual([...rows.map((row) => row.order)].sort((a, b) => a - b));
    // The sidecar is gone: the records live only in the run's tagged group journal.
    expect(existsSync(path.join(workRoot, "runs", first.runId, "groups.jsonl"))).toBe(false);
    await supervisor.resume(first.runId, first.capabilityToken, WRITE);
    const after = groupRows(workRoot, first.runId);
    expect(after).toHaveLength(4);
    expect(new Set(after.map((row) => row.execution)).size).toBe(2);
  });

  test("the sequence refuses a reordered or repeated member and another run's record; a batch is all-or-nothing", () => {
    const dir = path.join(freshWorkRoot("wc-group-seq"), "groups");
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "journal.jsonl");
    const journal = new Journal(file);
    const grant = readOnlyGrant();
    journal.append({ kind: "run-open", format: "afw-journal/phase-1", runId: "run-g", script: { id: "g", hash: evidenceDigest("g") },
      args: null, argsIdentity: evidenceDigest(null), callerGrant: grant, projectPolicy: grant, resolvedGrant: grant,
      runCapabilityDigest: evidenceDigest("cap") });
    const row = (order: number, index: number, execution = "exec-1", runId = "run-g") => ({ kind: "group-outcome", format: "afw-journal/phase-1",
      runId, execution, order, outcome: "value", position: { parentPath: "root", callSite: "site", occurrence: 0, group: { kind: "parallel", index } } });
    journal.appendAll([row(0, 0), row(2, 1)]);
    expect(groupRowsOf(file)).toHaveLength(2);
    const length = readFileSync(file).length;
    expect(() => journal.appendAll([row(3, 2), row(1, 3)])).toThrow(/out of order or repeats/); // reordered in the batch
    expect(() => journal.appendAll([row(5, 0)])).toThrow(/out of order or repeats/); // the same member again
    expect(() => journal.append(row(6, 4, "exec-1", "run-other"))).toThrow(/different run/);
    expect(readFileSync(file).length).toBe(length); // nothing of a refused batch was written
    journal.appendAll([row(0, 0, "exec-2")]); // another execution keeps its own order
    expect(groupRowsOf(file)).toHaveLength(3);
    expect(() => journal.appendAll([{ kind: "settle" }])).toThrow();
  });
});

function groupRowsOf(file: string): JournalRecord[] {
  return new Journal(file).readAll().filter((row) => row.kind === "group-outcome");
}

describe("renderProgressCard passes a task's phase through and validates it", () => {
  const base = { runId: "run-1", entrypoint: "demo", stagesRemaining: 0, budget: null, worktrees: [], blockedCount: 0 };
  const task = { harness: "fake", model: "m", effort: "medium", elapsedMs: 0, state: "running", currentAction: "delegate" as const };
  test("a phased task keeps its phase; an unphased task carries none; a blank phase is refused", () => {
    const card = renderProgressCard({ ...base, tasks: [{ ...task, phase: "scan" }, task] });
    expect(card.tasks.map((line) => line.phase)).toEqual(["scan", undefined]);
    expect("phase" in card.tasks[1]!).toBe(false);
    expect(() => renderProgressCard({ ...base, tasks: [{ ...task, phase: " " }] })).toThrow(/invalid progress card/);
  });
});

describe("the active call's phase reaches the card's task line (task.phase)", () => {
  test("a held call declared under phase `scan` shows the phase on its task and in the plan", async () => {
    const held = heldDriver();
    const { supervisor } = supervisorWith("wc-phase", { [held.driver.id]: held.driver });
    let capability = "";
    const created = await supervisor.createDetachedRun({ script: "const meta = { phases: ['scan'] }; async function run(){ return await agent('x', { phase: 'scan' }); }",
      scriptId: "phase", args: null, driverId: held.driver.id }, WRITE, { ceiling: WRITE, deliver: async (pair) => { capability = pair.runCapability; } });
    await held.dispatched;
    for (let i = 0; i < 200 && supervisor.activeOpIds(created.runId).length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    const card = supervisor.status(created.runId, capability);
    expect(card.tasks.map((task) => task.phase)).toEqual(["scan"]);
    expect(card.plan?.phases.map((phase) => phase.name)).toEqual(["scan"]);
    held.release();
    await created.completion;
    // A settled run shows no active task, so no task carries a phase.
    expect(supervisor.status(created.runId, capability).tasks.every((task) => task.phase === undefined)).toBe(true);
  });
});

describe("E: a stopped run's terminal status is the script's own outcome on every surface", () => {
  test("stop is a cancellation request: the cancelled call resolves null and library, IPC and MCP all report completed with null", async () => {
    const held = heldDriver();
    const { supervisor } = supervisorWith("wc-stop", { [held.driver.id]: held.driver });
    let capability = "";
    const created = await supervisor.createDetachedRun({ script: "async function run(){ return await agent('x'); }",
      scriptId: "stop", args: null, driverId: held.driver.id }, WRITE, { ceiling: WRITE, deliver: async (pair) => { capability = pair.runCapability; } });
    await held.dispatched;
    // The owning driver confirms the cancellation: its call settles as a failure, which
    // returns a genuine null to the guest, and the script then runs to its own end.
    expect(await supervisor.stop(created.runId, capability)).toEqual({ stopped: true });
    const library = await created.completion;
    expect([library.status, library.value]).toEqual(["completed", null]);
    const server = new SupervisorIpcServer(supervisor, WRITE);
    const ipc = createInProcessServer({ authenticate: server.authenticator() });
    await server.listen(ipc);
    const client = ipc.openClient({ session: { currentGrant: () => ({ grant: WRITE, expiresAt: Date.now() + 60_000 }) } });
    await client.connect();
    const viaIpc = await client.request({ protocol: "afw-ipc/1", id: "r", op: "result", params: { runId: created.runId, wait: true } },
      { runCapability: capability });
    expect(viaIpc.ok).toBe(true);
    expect(viaIpc.result).toMatchObject({ status: "completed", value: null });
    await ipc.close();
    const family = createSupervisorMcpFamily(supervisor, WRITE, { readerGrant: () => WRITE });
    const viaMcp = await family.handlers.workflow_result.invoke({ name: "workflow_result", args: { runId: created.runId },
      callerEvidence: capability });
    expect(viaMcp.outcome).toMatchObject({ kind: "evidence", value: { status: "completed", value: null } });
    // A terminal run has nothing left to cancel: a second stop is honestly `false`.
    expect(await supervisor.stop(created.runId, capability)).toEqual({ stopped: false });
  });
});

describe("round 8: a run whose caller grant carries an enforcement minimum journals and replays (Phase-1 run-open)", () => {
  test("the run-open keeps the minimum canonically and a same-run resume replays the run", async () => {
    const { workRoot, supervisor } = supervisorWith("wc-minima");
    const minimum: Grant = { ...WRITE, enforcement: { write: "os-sandbox" } } as Grant;
    const first = await supervisor.run({ script: "async function run(){ return 'kept'; }", scriptId: "minima", args: null, driverId: "fake",
      callerGrant: minimum }, WRITE);
    expect([first.status, first.value]).toEqual(["completed", "kept"]);
    const open = new Journal(path.join(workRoot, "runs", first.runId, "journal.jsonl")).readAll()[0] as { kind: string; callerGrant: Grant };
    expect(open.kind).toBe("run-open");
    expect(open.callerGrant.enforcement).toEqual({ write: "os-sandbox" });
    const resumed = await supervisor.resume(first.runId, first.capabilityToken, WRITE);
    expect([resumed.status, resumed.value]).toEqual(["completed", "kept"]);
  });
});

describe("the ledger half of the one budget read rule: every durable read names its run", () => {
  function ledgerOver(label: string) {
    const dir = path.join(freshWorkRoot(label), "budget");
    mkdirSync(dir, { recursive: true });
    const journal = new Journal(path.join(dir, "journal.jsonl"));
    const grant = readOnlyGrant();
    journal.append({ kind: "run-open", format: "afw-journal/phase-1", runId: "owner", budget: { mode: "standalone", total: 10, identity: "turn" },
      script: { id: "o", hash: evidenceDigest("o") }, args: null, argsIdentity: evidenceDigest(null), callerGrant: grant, projectPolicy: grant,
      resolvedGrant: grant, runCapabilityDigest: evidenceDigest("cap") });
    const ledger = new BudgetLedger({ identity: "turn", mode: "standalone", total: 10, store: new JournalAdmissionStore(journal),
      resolveRun: (run) => ({ identity: run === "stranger" ? "elsewhere" : "turn", treeId: "tree", aborted: false }),
      authenticate: () => { throw new Error("no usage in this test"); } });
    return { ledger, journal };
  }

  test("a run-bound read records its run; an unbound durable read and a misattributed read are refused", () => {
    const { ledger, journal } = ledgerOver("wc-reads");
    expect(ledger.spent("owner")).toBe(0);
    expect(ledger.remaining("child")).toBe(10);
    const reads = journal.readAll().flatMap((row) => row.kind === "budget-observation" && row.observation.kind === "read" ? [row.observation] : []);
    expect(reads.map((read) => [read.metric, read.runId])).toEqual([["spent", "owner"], ["remaining", "child"]]);
    expect(() => ledger.spent()).toThrow(/reading run/);
    expect(() => ledger.readsBoundTo("owner", () => ledger.spent("child"))).toThrow(/another run|other than its bound reader/);
    expect(() => ledger.spent("stranger")).toThrow(/outside admission authority/);
    expect(journal.readAll().filter((row) => row.kind === "budget-observation")).toHaveLength(2);
  });
});

describe("N2: an explicit merge goes through the read-only MergeJournal", () => {
  test("a merge view can merge (and refuses an empty selection) but can never capture, verify or publish", async () => {
    const dir = path.join(freshWorkRoot("wc-merge-view"), "commits");
    mkdirSync(dir, { recursive: true });
    const journal = new Journal(path.join(dir, "journal.jsonl"));
    const grant = readOnlyGrant();
    journal.append({ kind: "run-open", format: "afw-journal/phase-1", runId: "run-m", script: { id: "m", hash: evidenceDigest("m") },
      args: {}, argsIdentity: evidenceDigest({}), callerGrant: grant, projectPolicy: grant, resolvedGrant: grant,
      runCapabilityDigest: evidenceDigest("cap") });
    const view = new MergeJournalView([journal]);
    const service = new SupervisorCommitService(view, dir, new TrustedWriterVerification(dir, { admitsPin: () => true, run: async () => { throw new Error("x"); } } as never));
    expect(await service.merge({ integrationBase: "c".repeat(40), destination: "integration", commits: [] }))
      .toMatchObject({ merged: false, code: "merge-unverified" });
    const assignment = { runId: "run-m", opId: "op", attemptId: "a" } as never;
    await expect(service.captureCandidate(assignment, { value: "v", digest: evidenceDigest("v") } as never)).rejects.toThrow(/can only merge/);
    await expect(service.publish({} as never)).rejects.toThrow(/can only merge/);
    // The locked view handed to the merge is itself a MergeJournal, never a writable journal.
    await view.withOwner(async (owned) => {
      expect(owned).toBeInstanceOf(MergeJournalView);
      expect("append" in owned).toBe(false);
      expect(owned.readAll().map((row) => row.kind)).toEqual(["run-open"]);
    });
  });
});
