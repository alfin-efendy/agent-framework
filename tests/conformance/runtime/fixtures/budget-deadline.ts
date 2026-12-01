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
import { existsSync, readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { controllableTimer, HoldDriver, makeSupervisor, tick, WRITE } from "../_support.ts";
import { journalOf, makeFakeHarness, recordsOfKind } from "../_harness.ts";
import { HAVE_GIT, assignedTip, quarantineRefs, scene } from "../../../fixtures/git-double/commit-scene.ts";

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

// --- F25 (real run-tree exhaustion through supervisor settlement) -----------------
//
// Driven end-to-end through the SHIPPED supervisor: a parent run opens a shared
// standalone turn (total 10); its worker's cumulative output-token usage (10) is
// debited to that shared ledger at settlement (chargeUsage, spec 6.3/6.4). The parent
// then creates a workflow() CHILD that JOINS the same tree-wide ledger — so the
// child's first call is refused budget-exhausted BEFORE dispatch, proving exhaustion
// across the run tree through real guest calls and real supervisor settlement (never a
// direct ledger charge). The bad control uses an UNBOUNDED turn (no target), where the
// child's call dispatches normally — no target is unbounded.

interface TreeExhaustion {
  readonly threw: boolean;
  readonly reason: string | undefined;
  readonly dispatched: number;
  readonly refusedOpIsChild: boolean;
  readonly parentValue: unknown;
}

/** The ordered budget observations the supervisor durably recorded for a run tree. */
function treeObservations(workRoot: string, runId: string): Array<{ kind: string; reason?: string; opId?: string; amount?: number }> {
  const file = path.join(workRoot, "runs", runId, "budget", "journal.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as { kind: string; observation?: { kind: string; reason?: string; opId?: string; amount?: number } })
    .filter((r) => r.kind === "budget-observation" && r.observation).map((r) => r.observation!);
}

/** The first child run whose run-open binds this parent (the shared-budget child). */
function findChildRunId(workRoot: string, parentRunId: string): string | undefined {
  const runsDir = path.join(workRoot, "runs");
  if (!existsSync(runsDir)) return undefined;
  for (const runId of readdirSync(runsDir)) {
    const file = path.join(runsDir, runId, "journal.jsonl");
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      const row = JSON.parse(line) as { kind: string; parentRunId?: string };
      if (row.kind === "run-open") { if (row.parentRunId === parentRunId) return runId; break; }
    }
  }
  return undefined;
}

// The parent worker spends the whole turn (10); the child then tries one call, which is
// refused budget-exhausted before dispatch (the child catches it and reports the refusal).
const F25_CHILD = "async function run(){ try { return await agent('c'); } catch (e) { return 'child-refused'; } }";
const F25_PARENT = `async function run(){ await agent('p'); return await workflow(${JSON.stringify(F25_CHILD)}, null, {}); }`;

async function runF25(total: number | null): Promise<TreeExhaustion> {
  const harness = makeFakeHarness("f25", {
    responses: {
      p: { kind: "value", value: "p", outputTokens: 10 },
      c: { kind: "value", value: "c", outputTokens: 1 },
    },
  });
  const parent = await harness.supervisor.run(
    {
      script: F25_PARENT, scriptId: "f25", args: null, driverId: "fake", callerGrant: WRITE,
      turnIdentity: "f25-tree", ...(total === null ? {} : { budgetTotal: total }),
    },
    WRITE,
  );
  const obs = treeObservations(harness.workRoot, parent.runId);
  const refused = obs.find((o) => o.kind === "admission-refused");
  const childRunId = findChildRunId(harness.workRoot, parent.runId);
  return {
    threw: parent.value === "child-refused",
    reason: refused?.reason,
    dispatched: harness.driver.dispatchCount(),
    refusedOpIsChild: !!refused?.opId && !!childRunId && refused.opId.startsWith(childRunId),
    parentValue: parent.value,
  };
}

export const f25: Fixture = defineFixture<TreeExhaustion>({
  id: "F25",
  subject: "5.J",
  title: "a real run-tree worker's use exhausts the shared turn at settlement; the workflow() child's next call is refused budget-exhausted before dispatch; no target is unbounded",
  guarantee: (e) => e.threw && e.reason === "budget-exhausted",
  // The bounded tree exhausts: the parent worker spends the whole turn, so the child is refused.
  good: () => runF25(10),
  // Bad: an unbounded turn (no target) never refuses — the child's call dispatches.
  bad: () => runF25(null),
  expected: async ([good]) => {
    assert(good!.threw, "F25 the child call is refused (child-refused) once the shared turn is exhausted by the parent worker");
    assertStrictEqual(good!.reason, "budget-exhausted", "F25 the recorded refusal reason is budget-exhausted");
    assertStrictEqual(good!.dispatched, 1, "F25 only the parent worker dispatched; the child's worker never reached dispatch (refused before it)");
    assert(good!.refusedOpIsChild, "F25 the refused op belongs to the CHILD run — the child joined the shared tree budget");
    assertStrictEqual(good!.parentValue, "child-refused", "F25 the parent run completes with the child's reported refusal");
    // No target is unbounded: an unbounded turn admits the child (it dispatches and settles).
    const unbounded = await runF25(null);
    assert(!unbounded.threw, "F25 an unbounded turn never refuses admission (no target is unbounded)");
    assertStrictEqual(unbounded.dispatched, 2, "F25 the unbounded run dispatches BOTH the parent and the child workers");
    assertStrictEqual(unbounded.parentValue, "c", "F25 the unbounded child's call returns normally");
    // The standalone ledger property the run tree composes: an unbounded ledger has no
    // finite remaining, a configured one exhausts exactly at its total.
    const { ledger: unboundedLedger } = standalone(null);
    assertStrictEqual(unboundedLedger.total, null, "F25 an unbounded standalone ledger has no target");
    assertStrictEqual(unboundedLedger.remaining(), Infinity, "F25 unbounded remaining is Infinity");
  },
});

// --- F26 ------------------------------------------------------------------------

interface StandaloneCard {
  readonly mode: string;
  readonly total: number | null;
  readonly remaining: number;
}

/** Drive a REAL standalone run and read the exact mode/total/remaining off its status card. */
async function runF26Card(): Promise<StandaloneCard> {
  const hold = new HoldDriver("hold");
  const { supervisor } = makeSupervisor("f26-card", { hold });
  const { runId, capabilityToken, completion } = await supervisor.createDetachedRun(
    { script: "async function run(){ return await agent('p'); }", scriptId: "f26", args: null, driverId: "hold", turnIdentity: "f26-turn", budgetTotal: 100 },
    WRITE,
    { ceiling: WRITE, deliver: async () => {} },
  );
  await hold.whenDispatched();
  for (let i = 0; i < 5000 && supervisor.activeOpIds(runId).length === 0; i++) await tick();
  const card = supervisor.status(runId, capabilityToken);
  const snap = card.budget as { mode?: string; total?: number | null; spent?: number } | null;
  const total = snap?.total ?? null;
  const result: StandaloneCard = {
    mode: snap?.mode ?? "none",
    total,
    remaining: typeof total === "number" ? total - (snap?.spent ?? 0) : -1,
  };
  hold.releaseWith("done");
  await completion;
  return result;
}

export const f26: Fixture = defineFixture<StandaloneCard>({
  id: "F26",
  subject: "5.J",
  title: "a standalone run owns its ledger; the run report AND the status card show the EXACT standalone mode/total/remaining, never null",
  guarantee: (e) => e.mode === "standalone" && e.total === 100 && e.remaining === 100,
  // The real supervisor status card exposes the configured standalone ledger exactly.
  good: () => runF26Card(),
  // Bad: a workflow-compatible ledger reports a different mode (not standalone).
  bad: () => {
    const { topology, ledger } = workflowCompatible(100);
    topology.register("root");
    const report = ledger.report();
    return { mode: report.mode, total: report.total, remaining: report.remaining ?? -1 };
  },
  expected: async ([good]) => {
    // The REAL supervisor run card shows the configured ledger EXACTLY (never null).
    assertStrictEqual(good!.mode, "standalone", "F26 the status card reports standalone mode");
    assertStrictEqual(good!.total, 100, "F26 the status card reports the exact configured total (100)");
    assertStrictEqual(good!.remaining, 100, "F26 the status card reports the exact remaining (100, nothing spent while held)");
    // The standalone ledger's own non-recording report projection matches, with no fault.
    const { topology, ledger } = standalone(100);
    topology.register("root");
    const report = ledger.report();
    assertStrictEqual(report.mode, "standalone", "F26 the run report mode is standalone");
    assertStrictEqual(report.total, 100, "F26 the run report total is exactly 100");
    assertStrictEqual(report.remaining, 100, "F26 the run report remaining is exactly 100, not null");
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
    // Incomplete/duplicate partial telemetry cannot reopen admission: a recovery that
    // does not carry the matching fault id is rejected and leaves the turn closed.
    let reopenRejected = false;
    try { ledger.recover(shared.reading("worker", 7, { runId: "workerRun", opId: "w" })); } catch { reopenRejected = true; }
    assert(reopenRejected, "F27 a recovery without the matching fault id cannot reopen admission");
    assertStrictEqual(refusalReason(() => ledger.requireAdmission({ runId: "workerRun", opId: "w2b" })), "telemetry-incomplete", "F27 admission stays refused after a rejected partial recovery");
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

export const f28: Fixture = defineFixture<{ spent: number; remaining: number; hostDeltas: number[]; aDeltas: number[]; bDeltas: number[] }>({
  id: "F28",
  subject: "5.J",
  title: "per-source cumulative deltas with stable source ids; duplicates charge zero; final spent 20 and remaining 0 at target 20",
  guarantee: (e) =>
    e.spent === 20 &&
    e.remaining === 0 &&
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
    assertStrictEqual(e.remaining, 0, "F28 final remaining is 0 at target 20");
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
  return { spent: ledger.spent(), remaining: ledger.remaining(), hostDeltas: amounts("host"), aDeltas: amounts("workerA"), bDeltas: amounts("workerB") };
}

// --- F39 (per-call cap on the wire + real debit/release; controlled clock at 24/25 ms) ---

interface F39Evidence {
  readonly refusals: string[];
  readonly debit: number;
  readonly remaining: number;
  readonly routeRefusesCap: string | undefined;
  readonly pendingAt24: boolean;
  readonly nullAt25: boolean;
  readonly cancellation: string | undefined;
}

async function runF39(firstAdvanceMs: number): Promise<F39Evidence> {
  // Per-call caps against the real admission authority (the ledger the supervisor
  // delegates to): zero and over-balance are refused; the admitted cap of 4 charges
  // the actual 3 and releases the unused 1 (remaining 7).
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
  const debit = debitsOf(ledger).find((d) => d.amount === 3) ? 3 : -1;
  const remaining = ledger.remaining();

  // The supervisor requires a route that ENFORCES the output cap (spec 4.3): a per-call
  // `budget` on the in-process fake route, which cannot enforce a token cap, is refused
  // before dispatch — the real integrated receiver check, not a ledger call in isolation.
  const capHarness = makeFakeHarness("f39-cap-route");
  let routeRefusesCap: string | undefined;
  try {
    const capResult = await capHarness.supervisor.run(
      { script: "async function run(){ return await agent('p', { budget: 4 }); }", scriptId: "f39-cap-route", args: null, driverId: "fake", callerGrant: WRITE, turnIdentity: "f39-turn", budgetTotal: 10 },
      WRITE,
    );
    routeRefusesCap = capResult.status === "failed" ? capResult.error : undefined;
  } catch (error) {
    routeRefusesCap = (error as { envelope?: { code?: string } } | undefined)?.envelope?.code ?? (error instanceof Error ? error.message : String(error));
  }

  // The held call with `timeoutMs: 25` under a CONTROLLED clock: at 24 ms it is still
  // pending (the deadline has not elapsed); at 25 ms it returns null and the owning
  // driver is asked to cancel.
  const hold = new HoldDriver("hold");
  const clock = controllableTimer();
  const { supervisor } = makeSupervisor("f39-deadline", { hold }, { timer: clock.timer });
  const runP = supervisor.run(
    { script: "async function run(){ const x = await agent('p', { timeoutMs: 25 }); return x === null ? 'timed-out' : x; }", scriptId: "f39-deadline", args: null, driverId: "hold", callerGrant: WRITE },
    WRITE,
  );
  const req = await hold.whenDispatched();
  // Wait for the step deadline to be ARMED before advancing, so the clock measures the
  // real deadline (never a timer registered after the clock already moved).
  for (let i = 0; i < 5000 && clock.armedCount() === 0; i++) await tick();
  clock.advance(firstAdvanceMs);
  const pendingAt24 = (await Promise.race([runP.then(() => "settled"), tick().then(() => "pending")])) === "pending";
  clock.advance(25 - firstAdvanceMs); // reach the 25 ms deadline
  const result = await runP;

  return {
    refusals,
    debit,
    remaining,
    routeRefusesCap,
    pendingAt24,
    nullAt25: result.value === "timed-out",
    cancellation: supervisor.cancellationOf(result.runId, req.opId),
  };
}

export const f39: Fixture = defineFixture<F39Evidence>({
  id: "F39",
  subject: "5.J",
  title: "per-call cap: 0 and over-balance refused; the admitted cap of 4 uses 3 and releases 1 (remaining 7); a cap on a non-enforcing route is refused; the held call is pending at 24 ms and returns null (owning-driver cancel) at 25 ms",
  guarantee: (e) =>
    e.refusals.length === 2 && e.refusals.every((r) => r === "call-budget-refused") &&
    e.debit === 3 && e.remaining === 7 && e.routeRefusesCap === "call-budget-refused" && e.pendingAt24 && e.nullAt25 && e.cancellation === "requested",
  // The clock is advanced to 24 ms first: the deadline (25 ms) has not elapsed.
  good: () => runF39(24),
  // Bad: advancing straight to 25 ms, the call is already settled at the first check —
  // so "pending at 24 ms" is false (the deadline is not observed early).
  bad: () => runF39(25),
  expected: ([good]) => {
    assertEqual(good!.refusals, ["call-budget-refused", "call-budget-refused"], "F39 zero and over-balance caps are refused before dispatch");
    assertStrictEqual(good!.debit, 3, "F39 the admitted cap charges the actual usage (3) once");
    assertStrictEqual(good!.remaining, 7, "F39 the unused reservation (1) is released, remaining 7");
    assertStrictEqual(good!.routeRefusesCap, "call-budget-refused", "F39 a per-call cap on a route that cannot enforce it is refused before dispatch (spec 4.3)");
    assert(good!.pendingAt24, "F39 the held call is still pending at 24 ms (the deadline is not observed early)");
    assert(good!.nullAt25, "F39 the held call returns null at its 25 ms deadline");
    assertStrictEqual(good!.cancellation, "requested", "F39 the owning driver is asked to cancel (recorded as a request)");
  },
});

// --- F29 (budget exhaustion while held; both deadline-cancellation cases; writer fencing) ---
//
// The best-effort writer (acknowledges only the cancel request) stays PENDING and
// fenced until its termination is witnessed — its effect never captures, the assigned
// ref never moves, no quarantine, no merge, no cache. The witnessed-exit writer (a
// process-exit witness) may immediately proceed to inspection (captures). A revoked
// attempt refuses a late result/commit, leaving the ref at base.

interface FenceEvidence {
  readonly exhaustedWhileHeld: boolean;
  readonly timedOutNull: boolean;
  readonly cancellation: string | undefined;
  readonly bestEffortPending: boolean;
  readonly bestEffortTipAtBase: boolean;
  readonly bestEffortNoQuarantine: boolean;
  readonly witnessedProceeds: boolean;
  readonly lateRefused: boolean;
  readonly lateTipAtBase: boolean;
}

async function runF29(bestEffortHeld: boolean): Promise<FenceEvidence> {
  // Budget: an admission-only route reserves the whole balance; the next call is refused
  // while the held generation continues.
  const { topology, ledger } = standalone(10);
  topology.register("root");
  ledger.requireAdmission({ runId: "root", opId: "held", route: "metered", outputTokenCap: 10 });
  const exhaustedWhileHeld = refusalReason(() => ledger.requireAdmission({ runId: "root", opId: "next" })) === "budget-exhausted";

  // Deadline: a best-effort held call returns null and its cancellation reaches the
  // owning driver as a REQUEST (not a confirmation) under a controlled clock.
  const hold = new HoldDriver("hold");
  hold.cancelOutcome = "best-effort";
  const { timer, fireWhenArmed } = controllableTimer();
  const { supervisor } = makeSupervisor("f29-deadline", { hold }, { timer });
  const runP = supervisor.run(
    { script: "async function run(){ const x = await agent('p', { timeoutMs: 25 }); return x === null ? 'timed-out' : x; }", scriptId: "f29-deadline", args: null, driverId: "hold", callerGrant: WRITE },
    WRITE,
  );
  const req = await hold.whenDispatched();
  await fireWhenArmed();
  const result = await runP;

  // Writer fencing (the real commit service against the git double): a best-effort
  // writer that is still live (no termination witness) stays PENDING — its late
  // checkout write is never captured, the ref never moves, nothing is quarantined.
  const bestEffort = scene("f29-best-effort", { held: bestEffortHeld });
  const bestOutcome = await bestEffort.service.captureCandidate(bestEffort.assignment, bestEffort.payload);
  const bestEffortPending = "state" in bestOutcome && bestOutcome.state === "pending";

  // The witnessed-exit writer (a process-exit witness) proceeds immediately to inspection.
  const witnessed = scene("f29-witnessed", {});
  const witnessedOutcome = await witnessed.service.captureCandidate(witnessed.assignment, witnessed.payload);
  const witnessedProceeds = !("state" in witnessedOutcome);

  // A revoked attempt refuses a late capture/commit; the assigned ref stays at base.
  const revoked = scene("f29-revoked", {});
  revoked.journal.append({ kind: "revocation", format: "afw-journal/phase-1", runId: revoked.assignment.runId, opId: revoked.assignment.opId, attemptId: revoked.assignment.attemptId, cause: "stop" } as never);
  let lateRefused = false;
  try {
    await revoked.service.captureCandidate(revoked.assignment, revoked.payload);
  } catch {
    lateRefused = true;
  }

  return {
    exhaustedWhileHeld,
    timedOutNull: result.value === "timed-out",
    cancellation: supervisor.cancellationOf(result.runId, req.opId),
    bestEffortPending,
    bestEffortTipAtBase: assignedTip(bestEffort) === bestEffort.base,
    bestEffortNoQuarantine: quarantineRefs(bestEffort) === "",
    witnessedProceeds,
    lateRefused,
    lateTipAtBase: assignedTip(revoked) === revoked.base,
  };
}

export const f29: Fixture = defineFixture<FenceEvidence>({
  id: "F29",
  subject: "5.J",
  title: "budget exhaustion refuses the next call while a held generation continues; both timed-out calls return null; the best-effort writer stays pending/fenced (no ref move, merge or cache); the witnessed-exit writer proceeds; a late result is refused",
  guarantee: (e) =>
    e.exhaustedWhileHeld && e.timedOutNull && e.cancellation === "requested" &&
    e.bestEffortPending && e.bestEffortTipAtBase && e.bestEffortNoQuarantine &&
    e.witnessedProceeds && e.lateRefused && e.lateTipAtBase,
  good: () => {
    requireGitForFence();
    return runF29(true);
  },
  // Bad: the best-effort writer has a termination witness, so it CAPTURES instead of
  // staying pending — the fencing guarantee fails.
  bad: () => {
    requireGitForFence();
    return runF29(false);
  },
  expected: ([good]) => {
    assert(good!.exhaustedWhileHeld, "F29 budget exhaustion refuses the next call while a reservation is held");
    assert(good!.timedOutNull, "F29 the timed-out call returns null");
    assertStrictEqual(good!.cancellation, "requested", "F29 a best-effort cancellation is recorded as a request (not a confirmation)");
    assert(good!.bestEffortPending, "F29 the best-effort writer stays PENDING until termination is witnessed");
    assert(good!.bestEffortTipAtBase, "F29 the fenced writer's assigned ref never moves");
    assert(good!.bestEffortNoQuarantine, "F29 a still-live best-effort writer quarantines nothing");
    assert(good!.witnessedProceeds, "F29 the witnessed-exit writer proceeds immediately to inspection");
    assert(good!.lateRefused && good!.lateTipAtBase, "F29 a revoked attempt refuses a late result/commit and leaves the ref at base");
  },
});

function requireGitForFence(): void {
  if (!HAVE_GIT) throw new Error("F29 writer fencing requires the git executable on PATH (a declared Phase-1 tool)");
}
