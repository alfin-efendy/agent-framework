// The budget ledger (spec 6.2-6.4, 6.6, 4.3): the two contracts (Workflow-
// compatible and standalone), ordered budget observations, per-source cumulative
// dedup, reservation / debit-once / release, fail-closed telemetry loss per mode,
// and the cross-tree admission algebra. The ledger composes the wave-1
// `AdmissionAuthority` seam and `BudgetState`; these tests cover the normative
// fixtures F25-F29, F39 and the F30/F44 observation feed, deterministically and
// offline, and check that every emitted observation and the whole ledger snapshot
// validate against the published `budget` / `journal` schemas.

import { describe, expect, test } from "bun:test";
import { evidenceDigest, validate } from "@afw/schemas";
import { createRedactor } from "@afw/compaction";
import { join } from "node:path";
import { Journal } from "../src/journal/journal.ts";
import { JournalAdmissionStore } from "../src/contracts/budget-authority.ts";
import { readOnlyGrant } from "../src/permissions/grant.ts";
import { runSandbox, type SandboxHost } from "../src/sandbox/engine.ts";
import { freshWorkRoot } from "./helpers.ts";
import { replayBudget } from "../src/journal/replay.ts";
import type { SourceReading, BudgetObservation } from "../src/contracts/admission.ts";
import {
  BudgetLedger,
  BudgetRefusalError,
  MemoryAdmissionStore,
  RunTopology,
  standaloneLedger,
  workflowCompatibleLedger,
} from "../src/budget/index.ts";

function sourceReading(source: string, counter: number, options: Partial<SourceReading> = {}): SourceReading {
  return { source, counter, evidenceRef: "fixture/" + source + "/" + counter, ...options };
}
const fixtureMeter = (evidence: unknown): SourceReading => evidence as SourceReading;

// Only this test feed issues readings. A copied or unissued object cannot authenticate.
function testFeed(identity: string) {
  const issued = new WeakSet<object>();
  return {
    observeTurn: () => ({ identity, observationRef: "fixture-observation" }),
    reading(source: string, counter: number, options: Partial<SourceReading> = {}) {
      const item = Object.freeze({ ...sourceReading(source, counter, options), turnIdentity: identity });
      issued.add(item);
      return item;
    },
    authenticate(value: unknown) {
      if (!value || typeof value !== "object" || !issued.has(value)) throw new Error("Unverified feed");
      return value as SourceReading & { turnIdentity: string };
    },
  };
}
const shared = testFeed("shared-turn");

function standalone(total: number | null) {
  const topology = new RunTopology("standalone-turn");
  return { topology, ledger: standaloneLedger({ total, topology, authenticate: fixtureMeter }) };
}

function workflowCompatible(total: number | null) {
  const topology = new RunTopology("shared-turn");
  const store = new MemoryAdmissionStore({ identity: topology.identity, mode: "workflow-compatible", total });
  return { topology, ledger: workflowCompatibleLedger({ total, topology, feed: shared, store }) };
}

function debitsOf(ledger: BudgetLedger) {
  return ledger.observations().filter(
    (o): o is Extract<BudgetObservation, { kind: "debit" }> => o.kind === "debit",
  );
}

function refusalReason(call: () => unknown): string {
  try {
    call();
  } catch (error) {
    expect(error).toBeInstanceOf(BudgetRefusalError);
    return (error as BudgetRefusalError).reason;
  }
  throw new Error("expected a BudgetRefusalError before dispatch");
}

/** The whole ledger, and every ordered observation, must be schema-valid. */
function assertSchemaValid(ledger: BudgetLedger) {
  const snapshot = ledger.snapshot();
  expect(validate("budget", snapshot).ok).toBe(true);
  for (const observation of snapshot.observations) {
    expect(validate("journal", { kind: "budget-observation", format: "afw-journal/phase-1", observation }).ok).toBe(true);
  }
}

describe("budget ledger", () => {
  test("F25 exhaustion throws before dispatch across a run tree; no target is unbounded", () => {
    const { topology, ledger } = standalone(10);
    topology.register("root").child("child", "root");

    expect(ledger.requireAdmission({ runId: "root", opId: "a" })).toBeNull();
    ledger.charge(sourceReading("work", 10, { runId: "root", opId: "a" }));
    expect(ledger.spent()).toBe(10);

    // The next admitting call anywhere in the tree throws before dispatch, and
    // leaves a refusal observation but no reservation for the refused op.
    expect(refusalReason(() => ledger.requireAdmission({ runId: "child", opId: "b" }))).toBe("budget-exhausted");
    const observations = ledger.observations();
    expect(observations.some(o => o.kind === "admission-refused" && o.reason === "budget-exhausted" && o.opId === "b")).toBe(true);
    expect(observations.some(o => o.kind === "reservation" && o.opId === "b")).toBe(false);
    assertSchemaValid(ledger);

    const { ledger: unbounded } = standalone(null);
    expect(unbounded.total).toBeNull();
    expect(unbounded.remaining()).toBe(Infinity);
    assertSchemaValid(unbounded);
  });

  test("F26 a standalone run owns its ledger; the report/card show it, never null", () => {
    const { topology, ledger } = standalone(100);
    topology.register("root");

    const report = ledger.report();
    expect(report.mode).toBe("standalone");
    expect(report.total).toBe(100);
    expect(report.remaining).toBe(100);
    expect(report.fault).toBeUndefined();
    expect(ledger.snapshot().mode).toBe("standalone");
    // The card projection is a concrete ledger, not a null host budget.
    expect(report).not.toBeNull();
    assertSchemaValid(ledger);
  });

  test("F27 telemetry loss is fail-closed per mode; recovery resumes admission", () => {
    // Standalone: a settled call that omits usage makes accounting unknown, which
    // refuses the next admission.
    const base = standalone(10);
    base.topology.register("root");
    base.ledger.requireAdmission({ runId: "root", opId: "a" });
    base.ledger.fault("work");
    expect(refusalReason(() => base.ledger.requireAdmission({ runId: "root", opId: "b" }))).toBe("telemetry-unknown");
    expect(() => base.ledger.spent()).toThrow("telemetry-unknown");
    expect(base.ledger.observations().some(o => o.kind === "telemetry-fault" && o.source === "work")).toBe(true);
    assertSchemaValid(base.ledger);

    // Workflow-compatible: total 20, host already 5, the worker's final reading of
    // 7 is held, so the shared turn is incomplete.
    const { topology, ledger } = workflowCompatible(20);
    topology.register("hostLoop").register("workerRun");
    ledger.charge(shared.reading("host", 5));
    ledger.requireAdmission({ runId: "workerRun", opId: "w" });
    const faultId = ledger.fault("worker");

    // While incomplete both script reads and admission throw telemetry-incomplete,
    // ordered after the fault; partial telemetry cannot reopen admission.
    expect(() => ledger.spent()).toThrow("telemetry-incomplete");
    expect(() => ledger.remaining()).toThrow("telemetry-incomplete");
    expect(refusalReason(() => ledger.requireAdmission({ runId: "workerRun", opId: "w2" }))).toBe("telemetry-incomplete");
    expect(() => ledger.recover(shared.reading("worker", 7, { runId: "workerRun", opId: "w" }))).toThrow();

    const kinds = ledger.observations().map(o => o.kind);
    expect(kinds.indexOf("telemetry-fault")).toBeLessThan(kinds.indexOf("read"));
    expect(kinds.indexOf("read")).toBeLessThan(kinds.indexOf("admission-refused"));

    // Once the missing 7 is authenticated, spent is 12, remaining 8, and one
    // eligible call can start again.
    ledger.recover(shared.reading("worker", 7, { runId: "workerRun", opId: "w", faultId }));
    expect(ledger.spent()).toBe(12);
    expect(ledger.remaining()).toBe(8);
    expect(ledger.requireAdmission({ runId: "workerRun", opId: "w3" })).toBeNull();

    const recoveries = ledger.observations().filter(o => o.kind === "telemetry-recovered");
    expect(recoveries).toHaveLength(1);
    expect(recoveries[0]).toMatchObject({ source: "worker", amount: 7 });
    assertSchemaValid(ledger);
  });

  test("F28 per-source cumulative deltas with stable source ids; duplicates charge zero", () => {
    const { topology, ledger } = workflowCompatible(20);
    topology.register("runA").register("runB");
    const opA = { runId: "runA", opId: "a" };
    const opB = { runId: "runB", opId: "b" };
    ledger.requireAdmission(opA);
    ledger.requireAdmission(opB);

    const feed: Array<{ source: string; counter: number; op?: { runId: string; opId: string } }> = [
      { source: "host", counter: 3 }, { source: "workerA", counter: 4, op: opA }, { source: "workerB", counter: 2, op: opB },
      { source: "host", counter: 5 }, { source: "workerA", counter: 7, op: opA }, { source: "workerB", counter: 8, op: opB },
      { source: "host", counter: 5 }, { source: "workerA", counter: 7, op: opA }, { source: "workerB", counter: 8, op: opB },
    ];
    for (const { source, counter, op } of feed) ledger.charge(shared.reading(source, counter, op ?? {}));

    expect(ledger.spent()).toBe(20);
    expect(ledger.remaining()).toBe(0);

    const amounts = (source: string) => debitsOf(ledger).filter(d => d.source === source).map(d => d.amount);
    expect(amounts("host")).toEqual([3, 2, 0]);
    expect(amounts("workerA")).toEqual([4, 3, 0]);
    expect(amounts("workerB")).toEqual([2, 6, 0]);

    const sources = ledger.snapshot().sources ?? [];
    expect(sources.find(s => s.sourceId === "host")?.lastCounter).toBe(5);
    expect(sources.find(s => s.sourceId === "workerA")?.lastCounter).toBe(7);
    expect(sources.find(s => s.sourceId === "workerB")?.lastCounter).toBe(8);
    assertSchemaValid(ledger);
  });

  test("F29 budget exhaustion refuses the next call while a held reservation runs", () => {
    const { topology, ledger } = standalone(10);
    topology.register("root");
    const held = { runId: "root", opId: "held" };

    // An admission-only route reserves the whole balance for the running call.
    expect(ledger.requireAdmission({ ...held, route: "metered", outputTokenCap: 10 })).toBe(10);
    expect(refusalReason(() => ledger.requireAdmission({ runId: "root", opId: "next" }))).toBe("budget-exhausted");

    // When the held call settles, its usage is charged once and the slot released.
    ledger.charge(sourceReading("work", 10, held));
    ledger.release(held);
    expect(ledger.spent()).toBe(10);
    expect(ledger.remaining()).toBe(0);

    const observations = ledger.observations();
    expect(observations.some(o => o.kind === "admission-refused" && o.reason === "budget-exhausted" && o.opId === "next")).toBe(true);
    expect(observations.some(o => o.kind === "reservation" && o.opId === "held" && o.amount === 10)).toBe(true);
    assertSchemaValid(ledger);
  });

  test("F39 per-call cap: zero and over-balance are refused; the admitted cap charges once", () => {
    const { topology, ledger } = standalone(10);
    topology.register("root");

    expect(refusalReason(() => ledger.requireAdmission({ runId: "root", opId: "c0", route: "metered", outputTokenCap: 0 }))).toBe("call-budget-refused");
    expect(refusalReason(() => ledger.requireAdmission({ runId: "root", opId: "c11", route: "metered", outputTokenCap: 11 }))).toBe("call-budget-refused");

    const op = { runId: "root", opId: "c4" };
    expect(ledger.requireAdmission({ ...op, route: "metered", outputTokenCap: 4 })).toBe(4);
    ledger.charge(sourceReading("work", 3, op)); // uses 3 of 4
    ledger.release(op); // returns the unused 1
    expect(ledger.remaining()).toBe(7);
    expect(ledger.spent()).toBe(3);

    const observations = ledger.observations();
    expect(observations.filter(o => o.kind === "admission-refused" && o.reason === "call-budget-refused")).toHaveLength(2);
    expect(observations.filter(o => o.kind === "debit" && o.amount === 3)).toHaveLength(1);
    expect(observations.find(o => o.kind === "release")).toMatchObject({ amount: 1 });
    assertSchemaValid(ledger);
  });

  test("F39 records the first cumulative cap overrun and retains the failed route across restart", () => {
    const topology = new RunTopology("turn").register("root");
    const store = new MemoryAdmissionStore({ identity: "turn", mode: "standalone", total: 20 });
    const open = () => standaloneLedger({ total: 20, store, topology, authenticate: fixtureMeter });
    const ledger = open();
    const op = { runId: "root", opId: "c4", route: "capped-route" };
    ledger.requireAdmission({ ...op, outputTokenCap: 4 });
    ledger.charge(sourceReading("worker", 3, op));
    const overrun = ledger.charge(sourceReading("worker", 5, op));
    expect(overrun).toMatchObject({ code: "call-budget-overrun", cap: 4, charged: 5, route: op.route, opId: op.opId });
    const resumed = open();
    expect(resumed.capOverrun(op)).toMatchObject({ code: "call-budget-overrun", cap: 4, charged: 5, route: op.route });
    expect(resumed.charge(sourceReading("worker", 5, op))).toBeUndefined();
    expect(resumed.charge(sourceReading("worker", 6, op))).toBeUndefined();
    expect(resumed.spent()).toBe(6);
    expect(refusalReason(() => resumed.requireAdmission({ ...op, opId: "next", outputTokenCap: 1 }))).toBe("call-budget-refused");
    expect(resumed.requireAdmission({ ...op, route: "other", opId: "eligible", outputTokenCap: 1 })).toBe(1);
    expect(refusalReason(() => resumed.requireAdmission({ runId: "root", opId: "no-route", outputTokenCap: 1 }))).toBe("call-budget-refused");
    assertSchemaValid(resumed);
  });

  test("the shared ledger needs a bound observation and rejects a valid reading for another turn", () => {
    const config = { total: 10, topology: new RunTopology("turn").register("root"),
      store: new MemoryAdmissionStore({ identity: "turn", mode: "workflow-compatible", total: 10 }) };
    // Exercise the runtime check for an untyped caller.
    expect(() => Reflect.apply(workflowCompatibleLedger, undefined, [config])).toThrow();
    expect(() => workflowCompatibleLedger({ ...config, feed: shared })).toThrow();
    const foreign = shared.reading("host", 5);
    const bound = { ...shared, observeTurn: () => ({ identity: "turn", observationRef: "active" }) };
    expect(() => Reflect.apply(workflowCompatibleLedger, undefined, [{ ...config, store: undefined, feed: bound }])).toThrow();
    const ledger = workflowCompatibleLedger({ ...config, feed: bound });
    expect(() => ledger.charge(foreign)).toThrow("different turn");
    const faultId = ledger.fault("host");
    expect(() => ledger.recover(shared.reading("host", 5, { faultId }))).toThrow("different turn");
    expect(ledger.report()).toMatchObject({ spent: 0, outstanding: ["host"] });
  });

  test("membership cannot be rebound after abort, including after restoring the topology", () => {
    const topology = new RunTopology("tree").register("root").child("child", "root").abort("root");
    expect(() => topology.register("child", { treeId: "new" })).toThrow();
    expect(() => topology.child("grandchild", "child")).toThrow();
    topology.register("root").child("child", "root");
    const restored = RunTopology.restore(topology.snapshot());
    expect(restored.resolveRun("child")).toMatchObject({ treeId: "root", aborted: true });
    expect(() => restored.child("grandchild", "child")).toThrow();
    expect(() => restored.register("child")).toThrow();
  });

  test("a cached-to-live generation is idempotent through successive restarts, charges and refusals", () => {
    const topology = new RunTopology("turn").register("run");
    const store = new MemoryAdmissionStore({ identity: "turn", mode: "standalone", total: 5 });
    const open = () => standaloneLedger({ total: 5, store, topology, authenticate: fixtureMeter });
    open().cachedToLive("resume-1");
    open().charge(sourceReading("host", 5));
    open().cachedToLive("resume-1");
    expect(refusalReason(() => open().requireAdmission({ runId: "run", opId: "next" }))).toBe("budget-exhausted");
    open().cachedToLive("resume-2");
    open().cachedToLive("resume-2");
    expect(open().spent()).toBe(5);
    expect(open().observations().filter(o => o.kind === "cached-to-live")).toHaveLength(2);
  });

  test.each([false, true])("F44 runs both budget branches through the ordered cursor (exhausted=%p)", async exhausted => {
    const identity = "turn-44";
    const total = 20;
    const topology = new RunTopology(identity).register("ownRun").register("sibling");
    const grant = readOnlyGrant();
    const journal = new Journal(join(freshWorkRoot("budget-replay"), "journal.jsonl"));
    const script = `async function run() {
      const spent = budget.spent();
      const remaining = budget.remaining();
      if (spent !== 5) return "wrong initial spend";
      if (remaining === 11) return await agent("new work");
      if (remaining === 0) {
        try { return await agent("exhausted"); } catch { return "recorded refusal"; }
      }
      return "wrong balance";
    }`;
    journal.append({ kind: "run-open", format: "afw-journal/phase-1", runId: "ownRun", budget: {
      mode: "workflow-compatible", total, identity }, args: {}, argsIdentity: evidenceDigest({}),
      script: { id: "branch", hash: evidenceDigest(script) }, callerGrant: grant, projectPolicy: grant,
      resolvedGrant: grant, runCapabilityDigest: evidenceDigest("owner authority") });
    const feed = testFeed(identity);
    const open = () => workflowCompatibleLedger({ total, topology, store: new JournalAdmissionStore(journal), feed });
    const first = open();
    first.charge(feed.reading("own", 5));
    const op = { runId: "ownRun", opId: "next" };
    const attempts: string[] = [];
    const recording: SandboxHost = {
      redactor: createRedactor(), budgetTotal: () => total,
      // Every durable script read names its reading run (the contract's run-bound read rule).
      budgetSpent: () => {
        const original = first.spent("ownRun");
        const sibling = { runId: "sibling", opId: "concurrent" };
        first.requireAdmission(sibling);
        first.charge(feed.reading("sibling-worker", exhausted ? 15 : 4, sibling));
        first.release(sibling);
        return original;
      },
      budgetRemaining: () => first.remaining("ownRun"),
      admit(call) {
        attempts.push(call.prompt);
        if (!exhausted) throw new Error("interrupted before dispatch");
        first.requireAdmission(op);
      },
      async dispatch() { throw new Error("unexpected first dispatch"); },
    };
    const origin = await runSandbox(script, {}, recording);
    expect(attempts).toEqual([exhausted ? "exhausted" : "new work"]);
    if (exhausted) expect(origin.value).toBe("recorded refusal");
    else expect(origin.failed).toBe(true);
    const resumed = open();
    const cursor = replayBudget(journal.readAll(), {
      ledger: resumed, generation: "resume-1", current: [], ownsRun: id => id === "ownRun", authorizeRead: () => false,
    });
    let dispatched = 0;
    const reads: number[] = [];
    const replay = await runSandbox(script, {}, {
      ...recording, budgetSpent: () => { const value = cursor.spent(); reads.push(value); return value; },
      budgetRemaining: () => { const value = cursor.remaining(); reads.push(value); return value; },
      admit() { cursor.requireAdmission(op); },
      async dispatch(call) {
        dispatched++;
        resumed.charge(feed.reading("next-worker", 3, op));
        return { ok: true, value: call.prompt };
      },
    });
    expect(reads).toEqual([5, exhausted ? 0 : 11]);
    expect(replay.value).toBe(exhausted ? "recorded refusal" : "new work");
    expect(dispatched).toBe(exhausted ? 0 : 1);
    expect(cursor.spent()).toBe(exhausted ? 20 : 12);
    expect(cursor.remaining()).toBe(exhausted ? 0 : 8);
    expect(debitsOf(resumed).map(d => d.amount)).toEqual(exhausted ? [5, 15] : [5, 4, 3]);
    expect(resumed.observations().filter(o => o.kind === "admission-refused")).toHaveLength(exhausted ? 1 : 0);
    expect(resumed.observations().filter(o => o.kind === "cached-to-live")).toHaveLength(1);
    assertSchemaValid(resumed);
  });
});
