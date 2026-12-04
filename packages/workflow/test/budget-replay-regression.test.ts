// Budgeted strict-prefix replay reaches a fixed point (spec 6.1 zero re-dispatch, 6.4
// zero double charge). A matching recorded result dispatches nothing and needs no
// admission; the run-bound budget cursor only MATCHES recorded decisions (a recorded
// refusal replays with zero dispatch) and never admits. These cases were measured by an
// independent cross-family review: after one revision, repeated unchanged resumes kept
// re-dispatching; an approved, published replacement re-gated on the next unchanged
// resume; a sibling or a child on the same turn switched replay off for the parent; an
// approval-gated call in a parallel group re-gated on every resume.

import { expect, test } from "bun:test";
import * as path from "node:path";
import { Journal } from "../src/journal/journal.ts";
import { Supervisor } from "../src/supervisor/supervisor.ts";
import type { FakeDriver } from "../src/drivers/fake.ts";
import { makeHarness, workspaceWriteGrant } from "./helpers.ts";
import { committedScript, replacementRun } from "../../../tests/fixtures/git-double/writer-replacement.ts";
import { HAVE_GIT, WRITER_GRANT } from "../../../tests/fixtures/git-double/writer-run.ts";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;
const BUDGET_120_S = 120_000;

const writable = workspaceWriteGrant();
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 1));

/** The budget observations of a turn's tape, by kind (the tape lives under the opening run). */
function tape(workRoot: string, ownerRunId: string): { reservations: number; debits: number; refusals: number } {
  const rows = new Journal(path.join(workRoot, "runs", ownerRunId, "budget", "journal.jsonl")).readAll();
  const count = (kind: string) => rows.filter((row) => row.kind === "budget-observation" && row.observation.kind === kind).length;
  return { reservations: count("reservation"), debits: count("debit"), refusals: count("admission-refused") };
}

function prompts(driver: FakeDriver): string[] {
  return driver.wire.map((entry) => entry.prompt);
}

for (const budgeted of [false, true]) {
  // Plain (slowest of 2 cases: "repeated unchanged resumes after a revision reach a fixed..."): 347 / 390 / 384 ms on Windows, 120 ms on WSL2.
  test(`repeated unchanged resumes after a revision reach a fixed point (budgeted=${budgeted})`, async () => {
    const { supervisor, driver, workRoot, gitRunner } = makeHarness(`fixed-point-${budgeted}`, {
      metered: true, defaultResponse: (req) => ({ kind: "value", value: req.prompt, outputTokens: 1 }),
    });
    const original = "async function run(){ const a = await agent('a'); const b = await agent('b'); return [a, b]; }";
    const revised = "async function run(){ const a = await agent('a'); const b = await agent('b2'); return [a, b]; }";
    const origin = await supervisor.run({ script: original, scriptId: "fixed", args: null, driverId: "fake", callerGrant: writable,
      ...(budgeted ? { turnIdentity: `fixed-turn-${budgeted}`, budgetTotal: 100 } : {}) }, writable);
    const counts = [driver.dispatchCount()];
    const values: unknown[] = [origin.value];
    const charges = budgeted ? [tape(workRoot, origin.runId)] : [];
    for (let resume = 0; resume < 3; resume++) {
      const fresh = new Supervisor({ workRoot, drivers: { fake: driver }, gitRunner });
      const result = await fresh.resume(origin.runId, origin.capabilityToken, writable, { revisedScript: revised });
      expect(result.status).toBe("completed");
      counts.push(driver.dispatchCount());
      values.push(result.value);
      if (budgeted) charges.push(tape(workRoot, origin.runId));
    }
    expect(counts).toEqual([2, 3, 3, 3]);
    expect(values).toEqual([["a", "b"], ["a", "b2"], ["a", "b2"], ["a", "b2"]]);
    if (budgeted) {
      // One reservation and one debit per real dispatch: the unchanged resumes charge nothing.
      expect(charges.map((entry) => [entry.reservations, entry.debits])).toEqual([[2, 2], [3, 3], [3, 3], [3, 3]]);
    }
  }, BUDGET_30_S);
}

// Plain: 362 / 428 / 370 ms on Windows, 138 ms on WSL2.
test("a budgeted run with a sibling on its turn reaches the same fixed point after a revision", async () => {
  const { supervisor, driver, workRoot, gitRunner } = makeHarness("fixed-point-sibling", {
    metered: true, defaultResponse: (req) => ({ kind: "value", value: req.prompt, outputTokens: 1 }),
  });
  const request = { script: "async function run(){ const a = await agent('a'); const b = await agent('b'); return [a, b]; }",
    scriptId: "fixed-sibling", args: null, driverId: "fake", callerGrant: writable, turnIdentity: "fixed-sibling-turn", budgetTotal: 100 };
  const origin = await supervisor.run(request, writable);
  await supervisor.run({ ...request, script: "async function run(){ return await agent('sibling'); }" }, writable);
  const revised = "async function run(){ const a = await agent('a'); const b = await agent('b2'); return [a, b]; }";
  const counts = [driver.dispatchCount()];
  for (let resume = 0; resume < 3; resume++) {
    const fresh = new Supervisor({ workRoot, drivers: { fake: driver }, gitRunner });
    const result = await fresh.resume(origin.runId, origin.capabilityToken, writable, { revisedScript: revised });
    expect(result.value).toEqual(["a", "b2"]);
    counts.push(driver.dispatchCount());
  }
  expect(counts).toEqual([3, 4, 4, 4]);
  expect(prompts(driver).filter((prompt) => prompt === "a")).toHaveLength(1);
  const charges = tape(workRoot, origin.runId);
  expect([charges.reservations, charges.debits]).toEqual([4, 4]);
}, BUDGET_30_S);

test("an unchanged resume with sibling activity on the same turn reuses its cached call with zero new charge", async () => {
  const { supervisor, driver, workRoot, gitRunner } = makeHarness("sibling-turn", {
    metered: true,
    responses: { "read the note": { kind: "value", value: "answer", outputTokens: 1 },
      sibling: { kind: "value", value: "sibling", outputTokens: 1 } },
  });
  const request = { script: "async function run(){ return await agent('read the note'); }", scriptId: "sib", args: null,
    driverId: "fake", callerGrant: writable, turnIdentity: "sib-turn", budgetTotal: 20 };
  const origin = await supervisor.run(request, writable);
  await supervisor.run({ ...request, script: "async function run(){ return await agent('sibling'); }" }, writable);
  const before = { dispatches: driver.dispatchCount(), charges: tape(workRoot, origin.runId) };
  expect(before.dispatches).toBe(2);
  for (let resume = 0; resume < 2; resume++) {
    const fresh = new Supervisor({ workRoot, drivers: { fake: driver }, gitRunner });
    const resumed = await fresh.resume(origin.runId, origin.capabilityToken, writable);
    expect(resumed.status).toBe("completed");
    expect(resumed.value).toBe("answer");
  }
  expect(driver.dispatchCount()).toBe(2);
  expect(tape(workRoot, origin.runId)).toEqual(before.charges);
});

test("an unchanged resume of a budgeted parent whose child made a call does not re-dispatch the parent's call", async () => {
  const { supervisor, driver, workRoot, gitRunner } = makeHarness("parent-child-turn", {
    metered: true,
    responses: { p: { kind: "value", value: "p", outputTokens: 1 }, c: { kind: "value", value: "c", outputTokens: 1 } },
  });
  const child = "async function run(){ return await agent('c'); }";
  const parentScript = `async function run(){ const a = await agent('p'); const b = await workflow(${JSON.stringify(child)}, null, {}); return [a, b]; }`;
  const origin = await supervisor.run({ script: parentScript, scriptId: "parent", args: null, driverId: "fake",
    callerGrant: writable, turnIdentity: "child-turn", budgetTotal: 20 }, writable);
  expect(origin.value).toEqual(["p", "c"]);
  expect(driver.dispatchCount()).toBe(2);
  const fresh = new Supervisor({ workRoot, drivers: { fake: driver }, gitRunner });
  const resumed = await fresh.resume(origin.runId, origin.capabilityToken, writable);
  expect(resumed.value).toEqual(["p", "c"]);
  // The parent's own call is reused; the child workflow re-runs (a separate, known gap).
  expect(prompts(driver).filter((prompt) => prompt === "p")).toHaveLength(1);
  expect(driver.dispatchCount()).toBe(3);
});

for (const sibling of [false, true]) {
  // Plain (slowest of 2 cases: "an unchanged resume after an approved, published replacem..."): 9625 / 8831 / 9175 ms on Windows, 748 ms on WSL2; spawns processes.
  test.if(HAVE_GIT)(`an unchanged resume after an approved, published replacement neither re-dispatches nor re-gates (sibling=${sibling})`, async () => {
    const { run, sequence } = replacementRun(`budget-replacement-${sibling}`);
    const turn = { turnIdentity: `replacement-turn-${sibling}`, budgetTotal: 1000 };
    const original = await run.supervisor.run({ script: committedScript("writer-v1"), scriptId: "repl", args: null,
      driverId: "fake", callerGrant: WRITER_GRANT, ...turn }, WRITER_GRANT);
    if (sibling) {
      const other = await run.supervisor.run({ script: "async function run(){ return await agent('sibling'); }", scriptId: "repl-sibling",
        args: null, driverId: "fake", callerGrant: WRITER_GRANT, ...turn }, WRITER_GRANT);
      expect(other.status).toBe("completed");
    }
    const { runId, capabilityToken: token } = original;
    const revisedScript = committedScript("writer-v2");
    const statuses: string[] = [original.status];
    statuses.push((await run.supervisor.resume(runId, token, WRITER_GRANT, { revisedScript })).status);
    const pending = run.supervisor.pendingItemOf(runId)!;
    expect(run.supervisor.decideGate("approve", { runId, opId: pending.opId, revision: pending.revision, humanIdentity: "ada",
      runCapabilityToken: token }).status).toBe("approved");
    statuses.push((await run.supervisor.resume(runId, token, WRITER_GRANT, { revisedScript })).status);
    const before = sequence.length;
    for (let resume = 0; resume < 2; resume++) {
      statuses.push((await run.supervisor.resume(runId, token, WRITER_GRANT, { revisedScript })).status);
    }
    expect(statuses).toEqual(["completed", "blocked", "completed", "completed", "completed"]);
    expect(sequence.slice(before)).toEqual([]);
    expect(run.supervisor.pendingItemOf(runId)).toBeUndefined();
  }, BUDGET_120_S);
}

test("an unchanged resume of a parallel group with an approval-gated call never re-gates", async () => {
  const { supervisor, driver, workRoot, gitRunner } = makeHarness("gated-parallel", {
    metered: true, defaultResponse: (req) => ({ kind: "value", value: req.prompt, outputTokens: 1 }),
  });
  const script = "async function run(){ return await parallel([()=>agent('gated', { requireApproval: true }), ()=>agent('free')]); }";
  const created = await supervisor.createDetachedRun({ script, scriptId: "gated", args: null, driverId: "fake",
    turnIdentity: "gated-turn", budgetTotal: 100 }, writable, { ceiling: writable, deliver: async () => {} });
  for (let i = 0; i < 2000 && !supervisor.pendingItemOf(created.runId); i++) await tick();
  const gate = supervisor.pendingItemOf(created.runId)!;
  expect(gate).toBeDefined();
  expect(supervisor.decideGate("approve", { runId: created.runId, opId: gate.opId, revision: gate.revision, humanIdentity: "ada",
    runCapabilityToken: created.capabilityToken }).status).toBe("approved");
  const origin = await created.completion;
  expect(origin.value).toEqual(["gated", "free"]);
  expect(driver.dispatchCount()).toBe(2);
  for (let resume = 0; resume < 2; resume++) {
    const fresh = new Supervisor({ workRoot, drivers: { fake: driver }, gitRunner });
    let regated = false;
    let settled = false;
    const resumed = fresh.resume(created.runId, created.capabilityToken, writable).finally(() => { settled = true; });
    // A re-raised gate would suspend the resume forever; deny it so the test reports it.
    for (let i = 0; i < 2000 && !settled; i++) {
      const item = fresh.pendingItemOf(created.runId);
      if (item) {
        regated = true;
        fresh.decideGate("deny", { runId: created.runId, opId: item.opId, revision: item.revision, humanIdentity: "ada",
          runCapabilityToken: created.capabilityToken });
      }
      await tick();
    }
    const result = await resumed;
    expect(regated).toBe(false);
    expect(result.value).toEqual(["gated", "free"]);
  }
  expect(driver.dispatchCount()).toBe(2);
});
