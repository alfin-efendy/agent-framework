// The budget ledger (spec 6.2-6.4, 6.6, 4.3): the two contracts (Workflow-
// compatible and standalone), ordered budget observations, per-source cumulative
// dedup, reservation / debit-once / release, fail-closed telemetry loss per mode,
// and the cross-tree admission algebra. The ledger composes the wave-1
// `AdmissionAuthority` seam and `BudgetState`; these tests cover the normative
// fixtures F25-F29, F39 and the F30/F44 observation feed, deterministically and
// offline, and check that every emitted observation and the whole ledger snapshot
// validate against the published `budget` / `journal` schemas.

import { describe, expect, test } from "bun:test";
import { replayBudgetObservations, validate } from "@afw/schemas";
import type { BudgetObservation } from "../src/contracts/admission.ts";
import {
  BudgetLedger,
  BudgetRefusalError,
  MemoryAdmissionStore,
  RunTopology,
  sourceReading,
  standaloneLedger,
  workflowCompatibleLedger,
} from "../src/budget/index.ts";

function standalone(total: number | null) {
  const topology = new RunTopology("standalone-turn");
  return { topology, ledger: standaloneLedger({ total, topology }) };
}

function workflowCompatible(total: number | null) {
  const topology = new RunTopology("shared-turn");
  return { topology, ledger: workflowCompatibleLedger({ total, topology }) };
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
    ledger.charge(sourceReading("host", 5));
    ledger.requireAdmission({ runId: "workerRun", opId: "w" });
    const faultId = ledger.fault("worker");

    // While incomplete both script reads and admission throw telemetry-incomplete,
    // ordered after the fault; partial telemetry cannot reopen admission.
    expect(() => ledger.spent()).toThrow("telemetry-incomplete");
    expect(() => ledger.remaining()).toThrow("telemetry-incomplete");
    expect(refusalReason(() => ledger.requireAdmission({ runId: "workerRun", opId: "w2" }))).toBe("telemetry-incomplete");
    expect(() => ledger.recover(sourceReading("worker", 7, { runId: "workerRun", opId: "w" }))).toThrow();

    const kinds = ledger.observations().map(o => o.kind);
    expect(kinds.indexOf("telemetry-fault")).toBeLessThan(kinds.indexOf("read"));
    expect(kinds.indexOf("read")).toBeLessThan(kinds.indexOf("admission-refused"));

    // Once the missing 7 is authenticated, spent is 12, remaining 8, and one
    // eligible call can start again.
    ledger.recover(sourceReading("worker", 7, { runId: "workerRun", opId: "w", faultId }));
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
    for (const { source, counter, op } of feed) ledger.charge(sourceReading(source, counter, op ?? {}));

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
    expect(ledger.requireAdmission({ ...held, outputTokenCap: 10 })).toBe(10);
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

    expect(refusalReason(() => ledger.requireAdmission({ runId: "root", opId: "c0", outputTokenCap: 0 }))).toBe("call-budget-refused");
    expect(refusalReason(() => ledger.requireAdmission({ runId: "root", opId: "c11", outputTokenCap: 11 }))).toBe("call-budget-refused");

    const op = { runId: "root", opId: "c4" };
    expect(ledger.requireAdmission({ ...op, outputTokenCap: 4 })).toBe(4);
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

  test("F30/F44 ordered observations replay: cached prefix reproduces, live work charges once", () => {
    const identity = "turn-44";
    const total = 20;

    // Record a run: spend 5, read spent 5, an intervening sibling debit of 4,
    // branch on remaining() == 11, then crash before dispatch in that branch.
    const store = new MemoryAdmissionStore({ identity, mode: "workflow-compatible", total });
    const first = workflowCompatibleLedger({ total, store, topology: new RunTopology(identity).register("ownRun").register("sibRun") });
    first.requireAdmission({ runId: "ownRun", opId: "own" });
    first.charge(sourceReading("own", 5, { runId: "ownRun", opId: "own" }));
    expect(first.spent()).toBe(5);
    first.requireAdmission({ runId: "sibRun", opId: "sib" });
    first.charge(sourceReading("sib", 4, { runId: "sibRun", opId: "sib" }));
    expect(first.remaining()).toBe(11);
    const recorded = first.observations();

    // The recorded prefix reproduces exactly on replay.
    expect(replayBudgetObservations("workflow-compatible", total, recorded)).toEqual({ spent: 9, reserved: 0, outstandingSources: [] });

    // Resume: replay the cached prefix, then apply live work after cached-to-live.
    const resumed = workflowCompatibleLedger({
      total,
      topology: new RunTopology(identity).register("resumeRun"),
      store: new MemoryAdmissionStore({ identity, mode: "workflow-compatible", total, observations: recorded }),
    });
    resumed.cachedToLive();
    resumed.requireAdmission({ runId: "resumeRun", opId: "resume" });
    resumed.charge(sourceReading("resume", 3, { runId: "resumeRun", opId: "resume" }));
    expect(resumed.spent()).toBe(12);
    expect(resumed.remaining()).toBe(8);

    // The original 5 and 4 occur once each; the only new debit is 3.
    const amounts = debitsOf(resumed).map(d => d.amount);
    expect(amounts.filter(a => a === 5)).toHaveLength(1);
    expect(amounts.filter(a => a === 4)).toHaveLength(1);
    expect(amounts.filter(a => a === 3)).toHaveLength(1);
    assertSchemaValid(resumed);

    // F30: a recorded exhaustion throw reproduces with zero dispatch.
    const ex = standalone(5);
    ex.topology.register("r");
    expect(ex.ledger.requireAdmission({ runId: "r", opId: "a", outputTokenCap: 5 })).toBe(5);
    expect(refusalReason(() => ex.ledger.requireAdmission({ runId: "r", opId: "b" }))).toBe("budget-exhausted");
    const recordedExhaustion = ex.ledger.observations();
    expect(replayBudgetObservations("standalone", 5, recordedExhaustion).reserved).toBe(5);

    const reconstructed = standaloneLedger({
      total: 5,
      topology: new RunTopology(ex.topology.identity).register("r"),
      store: new MemoryAdmissionStore({ identity: ex.topology.identity, mode: "standalone", total: 5, observations: recordedExhaustion }),
    });
    expect(refusalReason(() => reconstructed.requireAdmission({ runId: "r", opId: "c" }))).toBe("budget-exhausted");
  });
});
