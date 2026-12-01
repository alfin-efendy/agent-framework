import { expect, spyOn, test } from "bun:test";
import * as path from "node:path";
import { InjectedFault, Journal } from "../src/journal/journal.ts";
import { Supervisor } from "../src/supervisor/supervisor.ts";
import { makeHarness, workspaceWriteGrant } from "./helpers.ts";

const script = "async function run(){ return await agent('read the note'); }";
const writable = workspaceWriteGrant();
const readable = { ...writable, level: "read-only" as const };

test("a grantless legacy result cannot satisfy a narrower call", async () => {
  const { supervisor, workRoot, driver } = makeHarness("legacy-grant");
  const request = { script, scriptId: "legacy-grant", args: null, driverId: "fake", callerGrant: writable };
  const first = await supervisor.run(request, writable);
  const records = new Journal(path.join(workRoot, "runs", first.runId, "journal.jsonl")).readAll();
  for (const row of records) {
    if (row.kind === "dispatch" && !("format" in row)) delete row.inputDigest;
  }
  const second = await supervisor.run(request, readable, { records });
  expect(second.status).toBe("completed");
  expect(driver.dispatchCount()).toBe(2);
});

test("a relaxed project policy cannot widen a live resumed call", async () => {
  const { supervisor, driver } = makeHarness("resume-ceiling");
  const first = await supervisor.run({ script, scriptId: "resume-ceiling", args: null, driverId: "fake",
    callerGrant: writable, faultAfterSettleFlush: 0 }, readable);
  expect(first.status).toBe("interrupted");
  expect(driver.dispatchCount()).toBe(0);
  const second = await supervisor.resume(first.runId, first.capabilityToken, writable);
  expect(second.status).toBe("completed");
  expect(second.resolvedGrant.level).toBe("read-only");
  expect(driver.dispatchCount()).toBe(1);
});

for (const field of ["driverVersion", "baseCommit"] as const) {
  test(`cache reuse checks recorded ${field} independently of the original digest`, async () => {
    const { supervisor, workRoot, driver } = makeHarness(`metadata-${field}`);
    const request = { script, scriptId: "metadata", args: null, driverId: "fake", callerGrant: writable };
    const origin = await supervisor.run(request, writable);
    const records = new Journal(path.join(workRoot, "runs", origin.runId, "journal.jsonl")).readAll();
    for (const row of records) {
      if (row.kind !== "dispatch" || "format" in row) continue;
      if (field === "driverVersion") row.driverVersion = "9.1.0";
      else row.worktree.baseCommit = "f".repeat(40);
    }
    await supervisor.run(request, writable, { records });
    expect(driver.dispatchCount()).toBe(2);
  });
}

test("a revised historical call requires live admission on an exhausted turn", async () => {
  const { supervisor, driver, workRoot } = makeHarness("budget-revision", {
    metered: true, responses: { "read the note": { kind: "value", value: "old", outputTokens: 1 } },
  });
  const first = await supervisor.run({ script, scriptId: "budget-revision", args: null, driverId: "fake",
    callerGrant: writable, turnIdentity: "revision-turn", budgetTotal: 1 }, writable);
  expect(first.value).toBe("old");
  const revised = `async function run(){ try { return await agent('read the revised note'); } catch (error) { return String(error); } }`;
  const second = await supervisor.resume(first.runId, first.capabilityToken, writable, { revisedScript: revised });
  expect(second.value).toContain("budget-exhausted");
  expect(driver.dispatchCount()).toBe(1);
  const budgets = new Journal(path.join(workRoot, "runs", first.runId, "budget", "journal.jsonl")).readAll();
  const refusal = budgets.find((row) => row.kind === "budget-observation" && row.observation.kind === "admission-refused");
  expect(refusal).toBeDefined();
  if (refusal?.kind === "budget-observation" && refusal.observation.kind === "admission-refused") {
    expect(refusal.observation.opId).not.toBe(`${first.runId}-call-0`);
  }
});

test("a shared tape with sibling activity cannot admit a live replay miss after restart", async () => {
  const { supervisor, driver, workRoot, gitRunner } = makeHarness("shared-replay", {
    metered: true,
    responses: { "read the note": { kind: "value", value: "answer", outputTokens: 1 },
      sibling: { kind: "value", value: "sibling", outputTokens: 1 } },
  });
  const request = { script, scriptId: "shared-replay", args: null, driverId: "fake", callerGrant: writable,
    turnIdentity: "shared-replay-turn", budgetTotal: 2 };
  const origin = await supervisor.run(request, writable);
  const sibling = await supervisor.run({ ...request, script: "async function run(){ return await agent('sibling'); }" }, writable);
  expect(origin.value).toBe("answer");
  expect(sibling.value).toBe("sibling");
  const fresh = new Supervisor({ workRoot, drivers: { fake: driver }, gitRunner });
  const resumed = await fresh.resume(origin.runId, origin.capabilityToken, writable, {
    revisedScript: `async function run(){ try { return await agent('changed'); } catch (error) { return String(error); } }`,
  });
  expect(resumed.value).toContain("budget-exhausted");
  expect(driver.dispatchCount()).toBe(2);
});

test("a metered failure without usage faults the turn before the next agent is admitted", async () => {
  const { supervisor, driver } = makeHarness("metered-failure", {
    metered: true, responses: { "read the note": { kind: "failure" } },
  });
  const result = await supervisor.run({
    script: `async function run(){ await agent('read the note'); try { return await agent('next'); } catch (error) { return String(error); } }`,
    scriptId: "metered-failure", args: null, driverId: "fake", callerGrant: writable, turnIdentity: "failed-turn", budgetTotal: 20,
  }, writable);
  expect(result.value).toContain("telemetry-unknown");
  expect(driver.dispatchCount()).toBe(1);
});

test("a fresh supervisor restores and reconciles the metered route for a faulted operation", async () => {
  const { supervisor, driver, workRoot, gitRunner } = makeHarness("metered-restart", {
    metered: true, responses: { "read the note": { kind: "failure" } },
    usageFeed: { "read the note": [{ outputTokens: 2, final: false }, { outputTokens: 3, final: true }] },
  });
  const first = await supervisor.run({ script, scriptId: "metered-restart", args: null, driverId: "fake",
    callerGrant: writable, turnIdentity: "restart-turn", budgetTotal: 20 }, writable);
  const fresh = new Supervisor({ workRoot, drivers: { fake: driver }, gitRunner });
  await fresh.resume(first.runId, first.capabilityToken, writable);
  const opId = `${first.runId}-call-0`;
  const partial = await fresh.reconcileTelemetry(first.runId, first.capabilityToken);
  expect(partial.rejected).toEqual([{ opId, reason: "partial-reading" }]);
  expect(partial.outstanding).toEqual([opId]);
  const final = await fresh.reconcileTelemetry(first.runId, first.capabilityToken);
  expect(final.recovered).toEqual([{ opId, amount: 3 }]);
  expect(final.outstanding).toEqual([]);
  expect(driver.dispatchCount()).toBe(1);
});

test("crash immediately after a metered settlement flush keeps its debit durable", async () => {
  const { supervisor, driver, workRoot, gitRunner } = makeHarness("metered-settle-cut", {
    metered: true, responses: { "read the note": { kind: "value", value: "answer", outputTokens: 4 } },
  });
  const original = Journal.prototype.appendSync;
  const fault = spyOn(Journal.prototype, "appendSync").mockImplementation(function (this: Journal, row) {
    original.call(this, row);
    if (row.kind === "settle" && !("format" in row)) throw new InjectedFault("interrupted after settle fsync");
  });
  let first;
  try {
    first = await supervisor.run({ script, scriptId: "metered-settle-cut", args: null, driverId: "fake",
      callerGrant: writable, turnIdentity: "settle-turn", budgetTotal: 20 }, writable);
  } finally {
    fault.mockRestore();
  }
  expect(first.status).toBe("interrupted");
  const budget = new Journal(path.join(workRoot, "runs", first.runId, "budget", "journal.jsonl"));
  const debits = () => budget.readAll().flatMap((row) => row.kind === "budget-observation" && row.observation.kind === "debit"
    ? [row.observation.amount] : []);
  expect(debits()).toEqual([4]);
  const fresh = new Supervisor({ workRoot, drivers: { fake: driver }, gitRunner });
  const resumed = await fresh.resume(first.runId, first.capabilityToken, writable);
  expect(resumed.value).toBe("answer");
  expect(debits()).toEqual([4]);
  expect(driver.dispatchCount()).toBe(1);
});

test("every cap requires admission and an overrun is charged but fails the call", async () => {
  const { supervisor, driver, workRoot } = makeHarness("cap-overrun", { metered: true, enforcesOutputCap: true });
  const capped = `async function run(){ try { return await agent('capped', { budget: 4 }); } catch (error) { return String(error); } }`;
  const request = { script: capped, scriptId: "cap-overrun", args: null, driverId: "fake", callerGrant: writable };
  expect((await supervisor.run(request, writable)).value).toContain("sandbox-budget-unavailable");
  expect(driver.dispatchCount()).toBe(0);
  const dispatch = driver.dispatch.bind(driver);
  driver.dispatch = async (req) => {
    expect(req.outputCap).toBe(4);
    return { ...await dispatch(req), usage: { outputTokens: 5 } };
  };
  const result = await supervisor.run({ ...request, turnIdentity: "capped-turn", budgetTotal: 20 }, writable);
  expect(result.value).toBeNull();
  expect(driver.dispatchCount()).toBe(1);
  const rows = new Journal(path.join(workRoot, "runs", result.runId, "journal.jsonl")).readAll();
  expect(rows.find((row) => row.kind === "settle")).toMatchObject({ failure: { code: "output-cap-overrun" } });
  expect(supervisor.status(result.runId, result.capabilityToken).budget).toMatchObject({ spent: 5 });
});
