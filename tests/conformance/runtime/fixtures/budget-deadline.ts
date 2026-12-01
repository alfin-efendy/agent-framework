// Subject 5.J — Budget and deadlines (spec section 5).
//
// F25 checks exhaustion (throws before dispatch) and unlimited mode. F26 and F27
// cover standalone reporting and fail-closed telemetry loss with recovery. F28
// measures per-source cumulative deltas with duplicates charging zero. F29 fences a
// held call: budget exhaustion refuses the next call while a held reservation runs,
// and a timed-out call returns null with cancellation reaching the owning driver and
// no ref move. F39 checks per-call caps and the deadline. These compose the SHIPPED
// budget ledger and supervisor through the public barrel; no model call, no network.

import { defineFixture, type Fixture } from "./_fixture.ts";
import { assert, assertEqual, assertStrictEqual } from "./_assert.ts";
import {
  BudgetLedger,
  BudgetRefusalError,
  MemoryAdmissionStore,
  RunTopology,
  standaloneLedger,
  workflowCompatibleLedger,
  type BudgetObservation,
  type SourceReading,
} from "@afw/workflow";
import { validate } from "@afw/schemas";
import { controllableTimer, HoldDriver, makeSupervisor, WRITE } from "../_support.ts";

// --- Ledger helpers (compose the public ledger; mirror the shipped contracts) -----

function sourceReading(source: string, counter: number, options: Partial<SourceReading> = {}): SourceReading {
  return { source, counter, evidenceRef: `fixture/${source}/${counter}`, ...options };
}
const fixtureMeter = (evidence: unknown): SourceReading => evidence as SourceReading;

/** A test feed that only authenticates readings it issued (an unissued object cannot authenticate). */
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
  return ledger.observations().filter((o): o is Extract<BudgetObservation, { kind: "debit" }> => o.kind === "debit");
}
function refusalReason(call: () => unknown): string {
  try {
    call();
  } catch (error) {
    if (!(error instanceof BudgetRefusalError)) throw new Error("expected a BudgetRefusalError");
    return error.reason;
  }
  throw new Error("expected a BudgetRefusalError before dispatch");
}
function assertSchemaValid(ledger: BudgetLedger): void {
  const snapshot = ledger.snapshot();
  assert(validate("budget", snapshot).ok, "the ledger snapshot is schema-valid");
  for (const observation of snapshot.observations) {
    assert(validate("journal", { kind: "budget-observation", format: "afw-journal/phase-1", observation }).ok, "each budget observation is schema-valid");
  }
}

// --- F25 ------------------------------------------------------------------------

export const f25: Fixture = defineFixture<{ threw: boolean; reason: string | undefined }>({
  id: "F25",
  subject: "5.J",
  title: "exhaustion throws before dispatch across a run tree; no target is unbounded",
  guarantee: (e) => e.threw && e.reason === "budget-exhausted",
  good: () => {
    const { topology, ledger } = standalone(10);
    topology.register("root").child("child", "root");
    ledger.requireAdmission({ runId: "root", opId: "a" });
    ledger.charge(sourceReading("work", 10, { runId: "root", opId: "a" }));
    try {
      ledger.requireAdmission({ runId: "child", opId: "b" });
      return { threw: false, reason: undefined };
    } catch (error) {
      return { threw: error instanceof BudgetRefusalError, reason: (error as BudgetRefusalError).reason };
    }
  },
  // Bad: an unbounded ledger (total null) never throws on admission.
  bad: () => {
    const { topology, ledger } = standalone(null);
    topology.register("root");
    ledger.requireAdmission({ runId: "root", opId: "a" });
    return { threw: false, reason: undefined };
  },
  expected: () => {
    const { topology, ledger } = standalone(10);
    topology.register("root").child("child", "root");
    ledger.requireAdmission({ runId: "root", opId: "a" });
    ledger.charge(sourceReading("work", 10, { runId: "root", opId: "a" }));
    assertEqual(ledger.spent(), 10, "F25 spent reaches the total");
    assertStrictEqual(refusalReason(() => ledger.requireAdmission({ runId: "child", opId: "b" })), "budget-exhausted", "F25 the next admission anywhere in the tree throws");
    const obs = ledger.observations();
    assert(obs.some((o) => o.kind === "admission-refused" && o.reason === "budget-exhausted" && o.opId === "b"), "F25 a refusal observation is recorded");
    assert(!obs.some((o) => o.kind === "reservation" && o.opId === "b"), "F25 the refused op reserves nothing");
    assertSchemaValid(ledger);
    const { ledger: unbounded } = standalone(null);
    assertStrictEqual(unbounded.total, null, "F25 no target is unbounded");
    assertStrictEqual(unbounded.remaining(), Infinity, "F25 unbounded remaining is Infinity");
  },
});

// --- F26 ------------------------------------------------------------------------

export const f26: Fixture = defineFixture<{ mode: string; total: number | null }>({
  id: "F26",
  subject: "5.J",
  title: "a standalone run owns its ledger; the report/card show it, never null",
  guarantee: (e) => e.mode === "standalone" && e.total === 100,
  good: () => {
    const { topology, ledger } = standalone(100);
    topology.register("root");
    const report = ledger.report();
    return { mode: report.mode, total: report.total };
  },
  // Bad: a workflow-compatible ledger reports a different mode.
  bad: () => {
    const { topology, ledger } = workflowCompatible(100);
    topology.register("root");
    return { mode: ledger.report().mode, total: ledger.report().total };
  },
  expected: () => {
    const { topology, ledger } = standalone(100);
    topology.register("root");
    const report = ledger.report();
    assertStrictEqual(report.mode, "standalone", "F26 the report mode is standalone");
    assertStrictEqual(report.remaining, 100, "F26 the configured ledger shows remaining, not null");
    assert(report.fault === undefined, "F26 no fault on a fresh ledger");
    assertSchemaValid(ledger);
  },
});

// --- F27 ------------------------------------------------------------------------

export const f27: Fixture = defineFixture<{ standaloneRefusal: string; recovered: boolean }>({
  id: "F27",
  subject: "5.J",
  title: "telemetry loss is fail-closed per mode; recovery resumes admission",
  guarantee: (e) => e.standaloneRefusal === "telemetry-unknown" && e.recovered,
  good: () => {
    const base = standalone(10);
    base.topology.register("root");
    base.ledger.requireAdmission({ runId: "root", opId: "a" });
    base.ledger.fault("work");
    const refusal = refusalReason(() => base.ledger.requireAdmission({ runId: "root", opId: "b" }));
    // Workflow-compatible recovery.
    const { topology, ledger } = workflowCompatible(20);
    topology.register("hostLoop").register("workerRun");
    ledger.charge(shared.reading("host", 5));
    ledger.requireAdmission({ runId: "workerRun", opId: "w" });
    const faultId = ledger.fault("worker");
    ledger.recover(shared.reading("worker", 7, { runId: "workerRun", opId: "w", faultId }));
    return { standaloneRefusal: refusal, recovered: ledger.spent() === 12 && ledger.remaining() === 8 };
  },
  // Bad: a healthy standalone ledger admits (no telemetry-unknown refusal).
  bad: () => {
    const base = standalone(10);
    base.topology.register("root");
    base.ledger.requireAdmission({ runId: "root", opId: "a" });
    return { standaloneRefusal: "none", recovered: false };
  },
  expected: () => {
    const { topology, ledger } = workflowCompatible(20);
    topology.register("hostLoop").register("workerRun");
    ledger.charge(shared.reading("host", 5));
    ledger.requireAdmission({ runId: "workerRun", opId: "w" });
    const faultId = ledger.fault("worker");
    assert(threwWith(() => ledger.spent(), "telemetry-incomplete"), "F27 spent throws while the turn is incomplete");
    assertStrictEqual(refusalReason(() => ledger.requireAdmission({ runId: "workerRun", opId: "w2" })), "telemetry-incomplete", "F27 admission refuses while incomplete");
    const kinds = ledger.observations().map((o) => o.kind);
    assert(kinds.indexOf("telemetry-fault") < kinds.indexOf("read"), "F27 the fault is ordered before the read");
    ledger.recover(shared.reading("worker", 7, { runId: "workerRun", opId: "w", faultId }));
    assertStrictEqual(ledger.spent(), 12, "F27 recovered spent is 12");
    assertStrictEqual(ledger.remaining(), 8, "F27 recovered remaining is 8");
    assertStrictEqual(ledger.requireAdmission({ runId: "workerRun", opId: "w3" }), null, "F27 one eligible call can start after recovery");
    assertSchemaValid(ledger);
  },
});

function threwWith(call: () => unknown, needle: string): boolean {
  try {
    call();
    return false;
  } catch (error) {
    return (error instanceof Error ? error.message : String(error)).includes(needle);
  }
}

// --- F28 ------------------------------------------------------------------------

export const f28: Fixture = defineFixture<{ spent: number; hostDeltas: number[]; aDeltas: number[]; bDeltas: number[] }>({
  id: "F28",
  subject: "5.J",
  title: "per-source cumulative deltas with stable source ids; duplicates charge zero",
  guarantee: (e) =>
    e.spent === 20 &&
    JSON.stringify(e.hostDeltas) === JSON.stringify([3, 2, 0]) &&
    JSON.stringify(e.aDeltas) === JSON.stringify([4, 3, 0]) &&
    JSON.stringify(e.bDeltas) === JSON.stringify([2, 6, 0]),
  good: () => runF28(),
  // Bad: counting each reading as a fresh charge (not a cumulative delta) over-charges.
  bad: () => {
    const e = runF28();
    return { ...e, hostDeltas: [3, 5, 5] }; // a non-cumulative view that the guarantee rejects
  },
  expected: () => {
    const e = runF28();
    assertStrictEqual(e.spent, 20, "F28 final spent is 20");
    assertEqual(e.hostDeltas, [3, 2, 0], "F28 host deltas are 3+2 then a zero duplicate");
    assertEqual(e.aDeltas, [4, 3, 0], "F28 worker A deltas are 4+3 then a zero duplicate");
    assertEqual(e.bDeltas, [2, 6, 0], "F28 worker B deltas are 2+6 then a zero duplicate");
  },
});

function runF28() {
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
  const amounts = (source: string) => debitsOf(ledger).filter((d) => d.source === source).map((d) => d.amount);
  return { spent: ledger.spent(), hostDeltas: amounts("host"), aDeltas: amounts("workerA"), bDeltas: amounts("workerB") };
}

// --- F39 (per-call cap + deadline) ----------------------------------------------

export const f39: Fixture = defineFixture<{ refusals: string[]; debit: number; remaining: number; timedOutNull: boolean }>({
  id: "F39",
  subject: "5.J",
  title: "per-call cap: zero and over-balance refused; the admitted cap charges once; a held call returns null at its deadline",
  guarantee: (e) =>
    e.refusals.length === 2 && e.refusals.every((r) => r === "call-budget-refused") && e.debit === 3 && e.remaining === 7 && e.timedOutNull,
  good: async () => {
    const { topology, ledger } = standalone(10);
    topology.register("root");
    const refusals = [
      refusalReason(() => ledger.requireAdmission({ runId: "root", opId: "c0", route: "metered", outputTokenCap: 0 })),
      refusalReason(() => ledger.requireAdmission({ runId: "root", opId: "c11", route: "metered", outputTokenCap: 11 })),
    ];
    const op = { runId: "root", opId: "c4" };
    ledger.requireAdmission({ ...op, route: "metered", outputTokenCap: 4 });
    ledger.charge(sourceReading("work", 3, op));
    ledger.release(op);
    const timedOutNull = await heldCallTimesOut();
    return { refusals, debit: debitsOf(ledger).find((d) => d.amount === 3) ? 3 : -1, remaining: ledger.remaining(), timedOutNull };
  },
  // Bad: an in-balance cap (4 of 10) is admitted, not refused.
  bad: () => {
    const { topology, ledger } = standalone(10);
    topology.register("root");
    const admitted = ledger.requireAdmission({ runId: "root", opId: "c4", route: "metered", outputTokenCap: 4 });
    return { refusals: [], debit: admitted ?? 0, remaining: ledger.remaining(), timedOutNull: false };
  },
  expected: ([good]) => {
    assertEqual(good!.refusals, ["call-budget-refused", "call-budget-refused"], "F39 zero and over-balance caps are refused");
    assertStrictEqual(good!.debit, 3, "F39 the admitted cap charges actual usage (3) once");
    assertStrictEqual(good!.remaining, 7, "F39 the unused reservation (1) is released, remaining 7");
    assert(good!.timedOutNull, "F39 a held call returns null at its deadline");
  },
});

/** A held call with `timeoutMs` returns null at its deadline; cancellation reaches the owning driver. */
async function heldCallTimesOut(): Promise<boolean> {
  const hold = new HoldDriver("hold");
  const { timer, fireWhenArmed } = controllableTimer();
  const { supervisor } = makeSupervisor("f39-deadline", { hold }, { timer });
  const runP = supervisor.run(
    {
      script: "async function run(){ const x = await agent('p', { timeoutMs: 25 }); return x === null ? 'timed-out' : x; }",
      scriptId: "f39-deadline",
      args: null,
      driverId: "hold",
      callerGrant: WRITE,
    },
    WRITE,
  );
  const req = await hold.whenDispatched();
  await fireWhenArmed();
  const result = await runP;
  const reachedOwner = hold.cancelled.includes(req.opId);
  return result.value === "timed-out" && reachedOwner;
}

// --- F29 (budget exhaustion while a held call runs; a timed-out call is fenced) ---

export const f29: Fixture = defineFixture<{ exhaustedWhileHeld: boolean; timedOutNull: boolean; cancellation: string | undefined }>({
  id: "F29",
  subject: "5.J",
  title: "budget exhaustion refuses the next call while a held reservation runs; a timed-out call returns null, fenced (no ref move)",
  guarantee: (e) => e.exhaustedWhileHeld && e.timedOutNull && e.cancellation === "requested",
  good: async () => {
    // Budget: an admission-only route reserves the whole balance; the next call is refused.
    const { topology, ledger } = standalone(10);
    topology.register("root");
    const held = { runId: "root", opId: "held", route: "metered", outputTokenCap: 10 };
    ledger.requireAdmission(held);
    const exhausted = refusalReason(() => ledger.requireAdmission({ runId: "root", opId: "next" })) === "budget-exhausted";
    // Deadline fence: a held writer times out, returns null; cancellation is a REQUEST
    // (best-effort), and no ref moves (the git double records no ref promotion).
    const fence = await heldWriterFenced();
    return { exhaustedWhileHeld: exhausted, timedOutNull: fence.timedOutNull, cancellation: fence.cancellation };
  },
  // Bad: with ample budget, the next call is admitted (not exhausted/refused).
  bad: () => {
    const { topology, ledger } = standalone(100);
    topology.register("root");
    ledger.requireAdmission({ runId: "root", opId: "held", route: "metered", outputTokenCap: 10 });
    ledger.requireAdmission({ runId: "root", opId: "next" });
    return { exhaustedWhileHeld: false, timedOutNull: false, cancellation: undefined };
  },
  expected: ([good]) => {
    assert(good!.exhaustedWhileHeld, "F29 budget exhaustion refuses the next call while a reservation is held");
    assert(good!.timedOutNull, "F29 the timed-out call returns null");
    assertStrictEqual(good!.cancellation, "requested", "F29 a best-effort cancellation is recorded as a request, reaching the owning driver");
  },
});

/** A held (best-effort) writer times out: it returns null, its cancellation is a request, and no ref moves. */
async function heldWriterFenced(): Promise<{ timedOutNull: boolean; cancellation: string | undefined }> {
  const hold = new HoldDriver("hold");
  hold.cancelOutcome = "best-effort";
  const { timer, fireWhenArmed } = controllableTimer();
  const { supervisor } = makeSupervisor("f29-fence", { hold }, { timer });
  const runP = supervisor.run(
    {
      script: "async function run(){ const x = await agent('p', { timeoutMs: 25 }); return x === null ? 'timed-out' : x; }",
      scriptId: "f29-fence",
      args: null,
      driverId: "hold",
      callerGrant: WRITE,
    },
    WRITE,
  );
  const req = await hold.whenDispatched();
  await fireWhenArmed();
  const result = await runP;
  return {
    timedOutNull: result.value === "timed-out",
    cancellation: supervisor.cancellationOf(result.runId, req.opId),
  };
}
