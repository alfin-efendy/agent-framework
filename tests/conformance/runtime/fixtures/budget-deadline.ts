// Subject 5.J — Budget and deadlines (spec section 5).
//
// F25 checks exhaustion (throws before dispatch) and unlimited mode. F26 and F27
// cover standalone reporting and fail-closed telemetry loss with recovery (F27 drives a
// REAL metered worker settling without usage through the supervisor). F28 measures
// per-source cumulative deltas with duplicates charging zero. F29 drives budget
// exhaustion while a held call runs and best-effort / witnessed-exit WRITERS through
// the supervisor's real deadline, revocation, late refusal, fence, quarantine, cleanup
// and fresh-checkout path. F39 checks per-call caps on the wire of an enforcing route
// and the owning driver's cancel at the deadline. These compose the SHIPPED budget
// ledger and supervisor; no model call, no network.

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
import { formatProgressCard } from "../../../../packages/cli/src/progress-view.ts";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { controllableTimer, HoldDriver, makeSupervisor, tick, WRITE } from "../_support.ts";
import { journalOf, makeFakeHarness, recordsOfKind } from "../_harness.ts";
// The `fake` driver is the SHIPPED test driver, imported through its source path (not the public barrel).
import { FakeDriver } from "../../../../packages/workflow/src/drivers/fake.ts";
import { HAVE_GIT } from "../../../fixtures/git-double/commit-scene.ts";
import { WRITER_GRANT, deadlineScript, makeDeadlineRun } from "../../../fixtures/git-double/writer-deadline-run.ts";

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
  readonly durable?: { readonly mode: string; readonly total: number | null; readonly remaining: number | null };
  /** The ledger projection the REAL status card carries is schema-valid (budget + every observation). */
  readonly cardSchemaValid?: boolean;
  /** The ledger projection the REAL durable run report carries is schema-valid. */
  readonly durableSchemaValid?: boolean;
  /** The whole rendered status card validates against the progress-card schema. */
  readonly cardValid?: boolean;
  /** Neither the card nor the report carries a fault or an outstanding (unreconciled) source. */
  readonly cardNoFault?: boolean;
  readonly durableNoFault?: boolean;
  /** The budget line the CLI renders from the REAL card. */
  readonly renderedBudget?: string;
}

type LedgerProjection = { mode?: string; total?: number | null; remaining?: number | null; fault?: unknown; outstandingSources?: unknown[]; observations?: unknown[] } | null;

/**
 * A ledger projection is schema-valid: the projection is exactly the budget-schema ledger
 * state plus ONE derived field, `remaining` (= total - spent, floored at 0; null with no
 * target); the ledger state validates against the budget schema and each ordered
 * observation validates as a journal budget observation.
 */
function projectionSchemaValid(budget: LedgerProjection): boolean {
  if (!budget) return false;
  const { remaining, ...ledgerState } = budget as Record<string, unknown> & { remaining?: unknown };
  const total = ledgerState["total"] as number | null;
  const spent = ledgerState["spent"] as number;
  const derivedOk = remaining === (total === null ? null : Math.max(0, total - spent));
  return derivedOk && validate("budget", ledgerState).ok && (budget.observations ?? []).every((observation) =>
    validate("journal", { kind: "budget-observation", format: "afw-journal/phase-1", observation }).ok);
}

/** No fault: no fault field and no outstanding (unreconciled) usage source. */
function projectionNoFault(budget: LedgerProjection): boolean {
  return !!budget && budget.fault === undefined && Array.isArray(budget.outstandingSources) && budget.outstandingSources.length === 0;
}

/** Drive a REAL standalone run and read the exact mode/total/remaining off its status card and durable report. */
async function runF26Card(): Promise<StandaloneCard> {
  const hold = new HoldDriver("hold");
  const { supervisor, workRoot } = makeSupervisor("f26-card", { hold });
  const { runId, capabilityToken, completion } = await supervisor.createDetachedRun(
    { script: "async function run(){ return await agent('p'); }", scriptId: "f26", args: null, driverId: "hold", turnIdentity: "f26-turn", budgetTotal: 100 },
    WRITE,
    { ceiling: WRITE, deliver: async () => {} },
  );
  await hold.whenDispatched();
  for (let i = 0; i < 5000 && supervisor.activeOpIds(runId).length === 0; i++) await tick();
  const card = supervisor.status(runId, capabilityToken);
  const snap = card.budget as LedgerProjection;
  const renderedBudget = formatProgressCard(card).split("\n").find((line) => line.trim().startsWith("budget")) ?? "";
  hold.releaseWith("done");
  await completion;
  const report = JSON.parse(readFileSync(path.join(workRoot, "runs", runId, "report.json"), "utf8")) as { budget: NonNullable<StandaloneCard["durable"]> & LedgerProjection };
  return {
    mode: snap?.mode ?? "none",
    total: snap?.total ?? null,
    remaining: snap?.remaining ?? -1,
    durable: report.budget,
    cardSchemaValid: projectionSchemaValid(snap),
    durableSchemaValid: projectionSchemaValid(report.budget),
    cardValid: validate("progress", card).ok,
    cardNoFault: projectionNoFault(snap),
    durableNoFault: projectionNoFault(report.budget),
    renderedBudget: renderedBudget.trim(),
  };
}

export const f26: Fixture = defineFixture<StandaloneCard>({
  id: "F26",
  subject: "5.J",
  title: "a standalone run owns its ledger; the REAL run report AND status card show the EXACT standalone mode/total/remaining (never null), each ledger projection is schema-valid with no fault or outstanding source, and the rendered card line shows no fault",
  guarantee: (e) => e.mode === "standalone" && e.total === 100 && e.remaining === 100 &&
    e.durable?.mode === "standalone" && e.durable.total === 100 && e.durable.remaining === 100 &&
    e.cardSchemaValid === true && e.durableSchemaValid === true && e.cardValid === true &&
    e.cardNoFault === true && e.durableNoFault === true &&
    typeof e.renderedBudget === "string" && e.renderedBudget.startsWith("budget[standalone]: spent 0/100") && !e.renderedBudget.includes("fault"),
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
    assertStrictEqual(good!.durable?.mode, "standalone", "F26 the durable run report mode is standalone");
    assertStrictEqual(good!.durable?.total, 100, "F26 the durable run report total is exactly 100");
    assertStrictEqual(good!.durable?.remaining, 100, "F26 the durable run report remaining is exactly 100");
    // Schema validity and no fault, on the REAL card and the REAL durable report.
    assert(good!.cardSchemaValid, "F26 the status card's ledger projection is schema-valid (budget and every observation)");
    assert(good!.durableSchemaValid, "F26 the durable run report's ledger projection is schema-valid (budget and every observation)");
    assert(good!.cardValid, "F26 the rendered status card validates against the progress-card schema");
    assert(good!.cardNoFault, "F26 the status card carries no fault and no outstanding source");
    assert(good!.durableNoFault, "F26 the durable run report carries no fault and no outstanding source");
    assert(good!.renderedBudget!.startsWith("budget[standalone]: spent 0/100"), `F26 the CLI-rendered card line shows the standalone ledger exactly (got ${JSON.stringify(good!.renderedBudget)})`);
    assert(!good!.renderedBudget!.includes("fault"), "F26 the CLI-rendered card line shows no fault");
  },
});

// --- F27 (a REAL metered worker settles without usage; admission closes until verified recovery) ---
//
// Driven end-to-end through the SHIPPED supervisor on a standalone turn of 20. The
// default route DECLARES `metered` (it reports cumulative `outputTokens`), so a worker
// settlement that omits usage is telemetry LOSS: the supervisor faults that source at
// the shared ledger, the next admitting call is refused `telemetry-unknown` BEFORE
// dispatch and script reads throw. Recovery evidence comes only from the OWNING
// route's trusted meter: a partial reading and a repeated partial are rejected (the
// turn stays closed — a second real call is refused), then the verified final reading
// of 7 reconciles once (spent 12 = host 5 + 7, remaining 8) and one eligible call
// starts. The bad control is an UNMETERED route: the same usage-less settlement keeps
// zero spend and never closes admission (no false closure).

interface F27Evidence {
  readonly refusals: readonly string[];
  readonly readFault: string;
  readonly spent: number | null;
  readonly remaining: number | null;
  readonly after: unknown;
  readonly rejected: readonly string[];
  readonly recovered: ReadonlyArray<{ opId: string; amount: number }>;
  readonly cardOutstandingWhileClosed: readonly string[] | undefined;
  readonly duplicateAfterRecovery: { recovered: number; newObservations: number };
  readonly observations: ReadonlyArray<{ kind: string; reason?: string; opId?: string; amount?: number; source?: string; fault?: string }>;
  readonly dispatchedPrompts: readonly string[];
  readonly workerOpId: string;
  readonly hostOpId: string;
}

/** Guest-visible error text normalised to the recorded reason it carries. */
function reasonIn(text: string): string {
  for (const reason of ["telemetry-unknown", "telemetry-incomplete", "call-budget-refused", "budget-exhausted"]) {
    if (text.includes(reason)) return reason;
  }
  return text;
}

const F27_MSG = "function msg(e){ return String(e && e.message !== undefined ? e.message : e); }";
const F27_SCRIPT = F27_MSG + " async function run(){ " +
  "const h1 = agent('hold-1', { driver: 'hold1' }); const h2 = agent('hold-2', { driver: 'hold2' }); " +
  "await agent('host'); await agent('worker'); const refusals = []; " +
  "try { await agent('next-1'); refusals.push('admitted'); } catch (e) { refusals.push(msg(e)); } " +
  "let readFault = 'none'; try { budget.spent(); } catch (e) { readFault = msg(e); } " +
  "await h1; " +
  "try { await agent('next-2'); refusals.push('admitted'); } catch (e) { refusals.push(msg(e)); } " +
  "await h2; const spent = budget.spent(); const remaining = budget.remaining(); const after = await agent('after'); " +
  "return { refusals: refusals, readFault: readFault, spent: spent, remaining: remaining, after: after }; }";
const F27_UNMETERED_SCRIPT = F27_MSG + " async function run(){ " +
  "await agent('host'); await agent('worker'); const refusals = []; " +
  "try { await agent('next-1'); refusals.push('admitted'); } catch (e) { refusals.push(msg(e)); } " +
  "let readFault = 'none'; try { budget.spent(); } catch (e) { readFault = msg(e); } " +
  "return { refusals: refusals, readFault: readFault, spent: budget.spent(), remaining: budget.remaining(), after: null }; }";

function f27Route(metered: boolean): FakeDriver {
  return new FakeDriver({
    metered,
    responses: {
      host: { kind: "value", value: "h", outputTokens: 5 },
      worker: { kind: "value", value: "w" }, // usage OMITTED at settlement
      after: { kind: "value", value: "a", outputTokens: 1 },
    },
    // The route's trusted meter for the worker op: a partial, the same partial again, then the final 7.
    usageFeed: { worker: [{ outputTokens: 4, final: false }, { outputTokens: 4, final: false }, { outputTokens: 7, final: true }] },
  });
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 5000 && !predicate(); i++) await tick();
}

async function runF27(metered: boolean): Promise<F27Evidence> {
  const route = f27Route(metered);
  const hold1 = new HoldDriver("hold1");
  const hold2 = new HoldDriver("hold2");
  const { supervisor, workRoot } = makeSupervisor(`f27-${metered ? "metered" : "unmetered"}`, { fake: route, hold1, hold2 }, { maxConcurrency: 4 });
  const { runId, capabilityToken, completion } = await supervisor.createDetachedRun(
    { script: metered ? F27_SCRIPT : F27_UNMETERED_SCRIPT, scriptId: "f27", args: null, driverId: "fake", turnIdentity: `f27-turn-${metered}`, budgetTotal: 20 },
    WRITE,
    { ceiling: WRITE, deliver: async () => {} },
  );
  const refusedCount = () => treeObservations(workRoot, runId).filter((o) => o.kind === "admission-refused" && o.reason === "telemetry-unknown").length;
  const rejected: string[] = [];
  let recovered: Array<{ opId: string; amount: number }> = [];
  let cardOutstandingWhileClosed: readonly string[] | undefined;
  let duplicateAfterRecovery = { recovered: -1, newObservations: -1 };
  if (metered) {
    await hold1.whenDispatched();
    await hold2.whenDispatched();
    await waitUntil(() => refusedCount() >= 1);
    // A partial reading, then the same partial again: both rejected; the turn stays closed.
    for (let i = 0; i < 2; i++) {
      const pass = await supervisor.reconcileTelemetry(runId, capabilityToken);
      rejected.push(...pass.rejected.map((r) => r.reason));
      recovered.push(...pass.recovered);
    }
    cardOutstandingWhileClosed = (supervisor.status(runId, capabilityToken).budget as { outstandingSources?: string[] } | null)?.outstandingSources;
    hold1.releaseWith("h1");
    await waitUntil(() => refusedCount() >= 2);
    // The verified final reading reconciles once.
    const final = await supervisor.reconcileTelemetry(runId, capabilityToken);
    recovered = [...recovered, ...final.recovered];
    rejected.push(...final.rejected.map((r) => r.reason));
    // A duplicate reconciliation after recovery charges nothing and records nothing.
    const before = treeObservations(workRoot, runId).length;
    const again = await supervisor.reconcileTelemetry(runId, capabilityToken);
    duplicateAfterRecovery = { recovered: again.recovered.length, newObservations: treeObservations(workRoot, runId).length - before };
    hold2.releaseWith("h2");
  }
  const result = await completion;
  const value = (result.value ?? {}) as { refusals?: string[]; readFault?: string; spent?: number; remaining?: number; after?: unknown };
  const opOf = (prompt: string) => route.wire.find((w) => w.prompt === prompt)?.opId ?? "";
  return {
    refusals: (value.refusals ?? []).map(reasonIn),
    readFault: reasonIn(value.readFault ?? "none"),
    spent: value.spent ?? null,
    remaining: value.remaining ?? null,
    after: value.after,
    rejected,
    recovered,
    cardOutstandingWhileClosed,
    duplicateAfterRecovery,
    observations: treeObservations(workRoot, runId),
    dispatchedPrompts: route.wire.map((w) => w.prompt),
    workerOpId: opOf("worker"),
    hostOpId: opOf("host"),
  };
}

export const f27: Fixture = defineFixture<F27Evidence>({
  id: "F27",
  subject: "5.J",
  title: "a REAL metered worker settles without usage: admission closes (telemetry-unknown) and reads throw; partial and duplicate partial telemetry cannot reopen it; the verified final 7 recovers once (spent 12, remaining 8) and one call starts; an unmetered route never closes",
  guarantee: (e) =>
    e.refusals.length === 2 && e.refusals.every((r) => r === "telemetry-unknown") && e.readFault === "telemetry-unknown" &&
    e.spent === 12 && e.remaining === 8 && e.after === "a" &&
    e.recovered.length === 1 && e.recovered[0]!.amount === 7,
  good: () => runF27(true),
  // Bad: the same usage-less settlement on an UNMETERED route keeps zero spend and never
  // closes admission — the next call is admitted (no telemetry-unknown refusal).
  bad: () => runF27(false),
  expected: async ([good]) => {
    const e = good!;
    assertEqual(e.refusals, ["telemetry-unknown", "telemetry-unknown"], "F27 the next call is refused before dispatch — and still refused after the rejected partial telemetry");
    assertStrictEqual(e.readFault, "telemetry-unknown", "F27 a script read throws telemetry-unknown while the turn is closed");
    assertEqual(e.rejected, ["partial-reading", "partial-reading"], "F27 a partial and a duplicate partial reading are rejected");
    assertEqual(e.cardOutstandingWhileClosed, [e.workerOpId], "F27 the status card shows the worker source still outstanding after the rejected partials");
    assertEqual(e.recovered, [{ opId: e.workerOpId, amount: 7 }], "F27 exactly one verified recovery of the missing 7");
    assertEqual(e.duplicateAfterRecovery, { recovered: 0, newObservations: 0 }, "F27 a duplicate reconciliation after recovery charges and records nothing");
    assertStrictEqual(e.spent, 12, "F27 recovered spent is 12 (host 5 + recovered 7)");
    assertStrictEqual(e.remaining, 8, "F27 recovered remaining is 8");
    assertStrictEqual(e.after, "a", "F27 one eligible call starts after recovery");
    assertEqual(e.dispatchedPrompts, ["host", "worker", "after"], "F27 the refused calls never reached the metered route");
    // Ordered observations from the real run's durable budget journal.
    const kinds = e.observations.map((o) => o.kind);
    const fault = e.observations.findIndex((o) => o.kind === "telemetry-fault" && o.source === e.workerOpId);
    const refusal = e.observations.findIndex((o) => o.kind === "admission-refused" && o.reason === "telemetry-unknown");
    const readErr = e.observations.findIndex((o) => o.kind === "read" && o.fault === "telemetry-unknown");
    assert(fault >= 0 && refusal > fault && readErr > fault, "F27 the fault is ordered before the pre-dispatch refusal and the read error");
    assertStrictEqual(kinds.filter((k) => k === "telemetry-fault").length, 1, "F27 exactly one telemetry fault");
    const recoveries = e.observations.filter((o) => o.kind === "telemetry-recovered");
    assertEqual(recoveries.map((o) => o.amount), [7], "F27 one recovery observation charging 7 once");
    assertEqual(e.observations.filter((o) => o.kind === "debit" && o.opId === e.hostOpId).map((o) => o.amount), [5], "F27 the host settlement debited 5");
    assertStrictEqual(e.observations.filter((o) => o.kind === "debit" && o.opId === e.workerOpId).length, 0, "F27 the usage-less settlement charged nothing until recovery");
    // No false closure on an unmetered route (the shipped default).
    const unmetered = await runF27(false);
    assertEqual(unmetered.refusals, ["admitted"], "F27 an unmetered route's usage-less settlement never closes admission");
    assertStrictEqual(unmetered.spent, 5, "F27 an unmetered usage-less settlement is zero spend (only the host's 5 is charged)");
    assertStrictEqual(unmetered.observations.filter((o) => o.kind === "telemetry-fault").length, 0, "F27 no telemetry fault on an unmetered route");
    // The per-mode ledger contract the supervisor composes: in Workflow-compatible mode
    // an incomplete turn throws telemetry-incomplete for reads and admission.
    workflowCompatibleModeContract();
  },
});

function workflowCompatibleModeContract(): void {
  // The supervisor opens standalone turns only: a Workflow-compatible turn needs a
  // probed host-usage feed (spec 6.2), so this mode is asserted on the shipped ledger.
  {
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
  }
}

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

// --- F39 (per-call cap on the WIRE of an enforcing route + real debit/release; owning-driver cancel at 25 ms) ---
//
// Driven through the SHIPPED supervisor on a standalone turn of 10. The default route
// DECLARES that it enforces the per-call output cap (and is metered). Caps 0 and 11 are
// refused `call-budget-refused` at admission (zero dispatch); a cap on a NON-enforcing
// route is refused the same way; the admitted cap of 4 is carried ON THE WIRE
// (`DispatchRequest.outputCap`), the route reports usage 3, the settlement debits 3
// once and releases the unused 1 (remaining 7). Then a held call with `timeoutMs: 25`
// on a separate OWNING driver (not the run default) is still pending at 24 ms and
// resolves null at 25 ms under a controlled clock: the guest value, the durable
// deadline settlement AND the owning driver's own cancel log are read.

interface F39Evidence {
  readonly refusals: readonly string[];
  readonly plainRefusal: string;
  readonly wireCap: number | undefined;
  readonly capDispatches: number;
  readonly plainDispatches: number;
  readonly value: unknown;
  readonly debits: readonly number[];
  readonly released: readonly number[];
  readonly remaining: number | null;
  readonly capRefusalObservations: number;
  readonly pendingAt24: boolean;
  readonly nullAt25: boolean;
  readonly deadlineSettle: string | undefined;
  readonly ownerCancelLog: readonly string[];
  readonly defaultCancelLog: readonly string[];
  readonly heldOpId: string;
  readonly cancellation: string | undefined;
}

const F39_CAPS = F27_MSG + " async function run(){ const refusals = []; " +
  "try { await agent('cap-0', { budget: 0 }); refusals.push('admitted'); } catch (e) { refusals.push(msg(e)); } " +
  "try { await agent('cap-11', { budget: 11 }); refusals.push('admitted'); } catch (e) { refusals.push(msg(e)); } " +
  "let plain = 'admitted'; try { await agent('plain', { budget: 4, driver: 'plain' }); } catch (e) { plain = msg(e); } " +
  "const v = await agent('cap-4', { budget: 4 }); " +
  "return { refusals: refusals, plain: plain, v: v, remaining: budget.remaining() }; }";

async function runF39(firstAdvanceMs: number): Promise<F39Evidence> {
  // Per-call caps through the real supervisor admission and an ENFORCING recording route.
  const enforcing = new FakeDriver({ metered: true, enforcesOutputCap: true, responses: { "cap-4": { kind: "value", value: "v4", outputTokens: 3 } } });
  const plain = new FakeDriver({});
  const caps = makeSupervisor("f39-caps", { fake: enforcing, plain });
  const capRun = await caps.supervisor.run(
    { script: F39_CAPS, scriptId: "f39-caps", args: null, driverId: "fake", callerGrant: WRITE, turnIdentity: "f39-turn", budgetTotal: 10 },
    WRITE,
  );
  const capValue = (capRun.value ?? {}) as { refusals?: string[]; plain?: string; v?: unknown; remaining?: number };
  const capOp = enforcing.wire.find((w) => w.prompt === "cap-4")?.opId;
  const obs = treeObservations(caps.workRoot, capRun.runId);

  // The held call with `timeoutMs: 25` on its OWNING driver under a CONTROLLED clock.
  const hold = new HoldDriver("hold");
  const fallback = new FakeDriver({});
  const clock = controllableTimer();
  const deadline = makeSupervisor("f39-deadline", { fake: fallback, hold }, { timer: clock.timer });
  const runP = deadline.supervisor.run(
    { script: "async function run(){ const x = await agent('p', { timeoutMs: 25, driver: 'hold' }); return x === null ? 'timed-out' : x; }",
      scriptId: "f39-deadline", args: null, driverId: "fake", callerGrant: WRITE },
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
  const heldSettle = recordsOfKind(journalOf(deadline.workRoot, result.runId), "settle").find((s) => s.opId === req.opId) as
    { failure?: { code?: string } } | undefined;

  return {
    refusals: (capValue.refusals ?? []).map(reasonIn),
    plainRefusal: reasonIn(capValue.plain ?? "none"),
    wireCap: enforcing.wire.find((w) => w.prompt === "cap-4")?.outputCap,
    capDispatches: enforcing.wire.length,
    plainDispatches: plain.wire.length,
    value: capValue.v,
    debits: obs.filter((o) => o.kind === "debit" && o.opId === capOp).map((o) => o.amount ?? -1),
    released: obs.filter((o) => o.kind === "release" && o.opId === capOp).map((o) => o.amount ?? -1),
    remaining: capValue.remaining ?? null,
    capRefusalObservations: obs.filter((o) => o.kind === "admission-refused" && o.reason === "call-budget-refused").length,
    pendingAt24,
    nullAt25: result.value === "timed-out",
    deadlineSettle: heldSettle?.failure?.code,
    ownerCancelLog: [...hold.cancelled],
    defaultCancelLog: [...fallback.cancelled],
    heldOpId: req.opId,
    cancellation: deadline.supervisor.cancellationOf(result.runId, req.opId),
  };
}

export const f39: Fixture = defineFixture<F39Evidence>({
  id: "F39",
  subject: "5.J",
  title: "per-call cap through the supervisor: 0 and over-balance refused before dispatch; a cap on a non-enforcing route refused; the admitted 4 is carried on the enforcing route's wire, uses 3 and releases 1 (remaining 7); the held call is pending at 24 ms and returns null at 25 ms with the OWNING driver's cancel",
  guarantee: (e) =>
    e.refusals.length === 2 && e.refusals.every((r) => r === "call-budget-refused") && e.plainRefusal === "call-budget-refused" &&
    e.wireCap === 4 && e.debits.length === 1 && e.debits[0] === 3 && e.released.length === 1 && e.released[0] === 1 &&
    e.remaining === 7 && e.pendingAt24 && e.nullAt25 && e.deadlineSettle === "deadline-exceeded" &&
    e.ownerCancelLog.length === 1 && e.ownerCancelLog[0] === e.heldOpId && e.defaultCancelLog.length === 0,
  // The clock is advanced to 24 ms first: the deadline (25 ms) has not elapsed.
  good: () => runF39(24),
  // Bad: advancing straight to 25 ms, the call is already settled at the first check —
  // so "pending at 24 ms" is false (the deadline is not observed early).
  bad: () => runF39(25),
  expected: ([good]) => {
    const e = good!;
    assertEqual(e.refusals, ["call-budget-refused", "call-budget-refused"], "F39 zero and over-balance caps throw call-budget-refused before dispatch");
    assertStrictEqual(e.plainRefusal, "call-budget-refused", "F39 a per-call cap on a route that cannot enforce it is refused before dispatch (spec 4.3)");
    assertStrictEqual(e.capRefusalObservations, 3, "F39 three pre-dispatch cap refusals are durably recorded (0, 11, non-enforcing route)");
    assertStrictEqual(e.capDispatches, 1, "F39 only the admitted cap-4 call reached the enforcing route");
    assertStrictEqual(e.plainDispatches, 0, "F39 the non-enforcing route was never dispatched");
    assertStrictEqual(e.wireCap, 4, "F39 the admitted cap of 4 is carried ON THE WIRE to the enforcing route");
    assertStrictEqual(e.value, "v4", "F39 the capped call returns its value");
    assertEqual(e.debits, [3], "F39 the settlement debits the actual usage (3) once");
    assertEqual(e.released, [1], "F39 the unused reservation (1) is released at accounted settlement");
    assertStrictEqual(e.remaining, 7, "F39 remaining is 7 after the debit");
    assert(e.pendingAt24, "F39 the held call is still pending at 24 ms (the deadline is not observed early)");
    assert(e.nullAt25, "F39 the held call returns null at its 25 ms deadline");
    assertStrictEqual(e.deadlineSettle, "deadline-exceeded", "F39 the durable settlement records the deadline");
    assertEqual(e.ownerCancelLog, [e.heldOpId], "F39 the OWNING driver received exactly one cancel for the held op");
    assertEqual(e.defaultCancelLog, [], "F39 the run's default driver received no cancel (cancellation routes to the owner)");
    assertStrictEqual(e.cancellation, "requested", "F39 a best-effort cancel is recorded as a request, not a confirmation");
  },
});

// --- F29 (budget exhaustion while held; best-effort and witnessed-exit WRITERS through the real deadline path) ---
//
// Budget: an admission-only route (it enforces caps but reports no usage) holds a call
// reserving the whole balance of 10; the next call is refused `budget-exhausted` before
// dispatch while the held generation continues.
//
// Writers (real repo, real supervisor, real commit service; only the fence witness is
// a fixture): a timed writer is held past its 120 ms deadline. The supervisor's own
// timeout path revokes the attempt under its commit-journal lock (revocation +
// cancellation request naming the OWNING driver + a pending settlement) before the
// call returns null.
//   - The BEST-EFFORT writer acknowledges only the cancel, keeps writing inside its
//     checkout and submits a late result claiming a written effect: the late result is
//     refused by the commit service under the lock; the effect stays PENDING (no fence,
//     no inspection) and the checkout is retained until the fixture witnesses the
//     process exit; reconciliation then records the fence, quarantines the WHOLE late
//     diff under a private ref, records the denied disposition and retires the checkout.
//   - The WITNESSED-EXIT writer confirms termination with a process-exit witness and
//     proceeds to inspection immediately at the deadline.
// In both, the waiting successor writer is dispatched in a FRESH checkout; its verified
// commit is the only thing the assigned ref ever holds, merges explicitly and is the
// only cached value. The live OS-enforced fence witness is a GATE-2/GATE-3 deferral.

const F29_SCOPE = [{ path: "answer.txt", kinds: ["add"] }, { path: "partial.txt", kinds: ["add"] }];

interface WriterFlowEvidence {
  readonly declaredCancellation: string | undefined;
  readonly observedCancellation: string | undefined;
  readonly value: unknown;
  readonly stateAfterRun: string;
  readonly kindsAfterRun: readonly string[];
  readonly checkoutRetainedWhilePending: boolean;
  readonly lateSubmitted: number;
  readonly lateRefusals: ReadonlyArray<{ refused: boolean; claimedEffect: string; reason: string }>;
  readonly freshCheckout: boolean;
  readonly tipPaths: readonly string[];
  readonly tipAnswer: string | undefined;
  readonly lateQuarantineBeforeExit: number;
  readonly reconciledState: string;
  readonly effect: string | undefined;
  readonly retired: boolean;
  readonly checkoutRemoved: boolean;
  readonly kindsAfterReconcile: readonly string[];
  readonly quarantined: Record<string, string | undefined>;
  readonly tipUnchanged: boolean;
  readonly merged: boolean;
  readonly integrationPaths: readonly string[];
  readonly slowSettle: { sideEffect?: string; code?: string; hasValue: boolean };
  readonly successorSettle: { sideEffect?: string; commit?: string; value?: unknown };
  readonly successorTip: string;
}

async function waitMs(predicate: () => boolean, attempts = 400): Promise<void> {
  for (let i = 0; i < attempts && !predicate(); i++) await new Promise((r) => setTimeout(r, 10));
}

async function runWriterFlow(label: string, mode: "best-effort" | "witnessed-exit", exitOnCancel = false): Promise<WriterFlowEvidence> {
  const run = makeDeadlineRun(label, {
    writers: {
      slow: { mode, early: { "partial.txt": "partial\n" }, late: { "answer.txt": "late\n" }, value: "late", exitOnCancel },
      successor: { mode: "settle", early: { "answer.txt": "four\n" }, value: "four" },
    },
  });
  let token = "";
  const result = await run.supervisor.run({
    script: deadlineScript("slow", 120, "successor", F29_SCOPE, F29_SCOPE), scriptId: label, args: null, driverId: "writer",
    callerGrant: WRITER_GRANT, onCreated: (h) => { token = h.runCapability; },
  }, WRITER_GRANT);
  const slowOp = `${result.runId}-call-0`;
  const succOp = `${result.runId}-call-1`;
  if (mode === "best-effort") {
    await waitMs(() => run.supervisor.fencedWriterReport(result.runId).lateRefusals.length > 0);
  }
  const report = () => run.supervisor.fencedWriterReport(result.runId);
  const slowCheckout = run.driver.checkouts.get(slowOp) ?? "";
  const stateAfterRun = report().attempts.find((a) => a.opId === slowOp)?.state ?? "missing";
  const kindsAfterRun = run.commitKinds(result.runId, slowOp);
  const checkoutRetainedWhilePending = stateAfterRun === "pending" && existsSync(slowCheckout);
  const lateQuarantineBeforeExit = Object.keys(run.lateQuarantine()).length;
  const tip = run.assignedTip(result.runId, succOp);
  // The process exits; reconcile the closed attempt (a witnessed-exit writer is already reconciled).
  run.driver.exit(slowOp);
  const reconciled = (await run.supervisor.reconcileFencedWriters(result.runId, token)).find((r) => r.opId === slowOp);
  const quarantineCommit = reconciled?.quarantineCommit;
  const merge = await run.mergeService(result.runId, succOp).merge({ integrationBase: run.base, destination: "integration", commits: [tip] });
  const settles = recordsOfKind(run.runRows(result.runId), "settle") as Array<Record<string, unknown>>;
  const slowSettle = settles.find((s) => s["opId"] === slowOp) ?? {};
  const succSettle = settles.find((s) => s["opId"] === succOp) ?? {};
  return {
    declaredCancellation: run.driver.cancellationOf(slowOp),
    observedCancellation: run.supervisor.cancellationOf(result.runId, slowOp),
    value: result.value,
    stateAfterRun,
    kindsAfterRun,
    checkoutRetainedWhilePending,
    lateSubmitted: run.driver.lateSubmitted.length,
    lateRefusals: report().lateRefusals.map((r) => ({ refused: r.refused, claimedEffect: r.claimedEffect, reason: r.reason })),
    freshCheckout: !!run.driver.checkouts.get(succOp) && run.driver.checkouts.get(succOp) !== slowCheckout,
    tipPaths: run.pathsAt(tip),
    tipAnswer: run.fileAt(tip, "answer.txt"),
    lateQuarantineBeforeExit,
    reconciledState: reconciled?.state ?? "missing",
    effect: reconciled?.effect,
    retired: reconciled?.retired === true,
    checkoutRemoved: !existsSync(slowCheckout),
    kindsAfterReconcile: run.commitKinds(result.runId, slowOp),
    quarantined: quarantineCommit
      ? { "answer.txt": run.fileAt(quarantineCommit, "answer.txt"), "partial.txt": run.fileAt(quarantineCommit, "partial.txt") }
      : {},
    tipUnchanged: run.assignedTip(result.runId, succOp) === tip,
    merged: merge.merged,
    integrationPaths: merge.merged ? run.pathsAt("integration") : [],
    slowSettle: {
      ...(typeof slowSettle["sideEffect"] === "string" ? { sideEffect: slowSettle["sideEffect"] as string } : {}),
      ...((slowSettle["failure"] as { code?: string } | undefined)?.code ? { code: (slowSettle["failure"] as { code: string }).code } : {}),
      hasValue: "value" in slowSettle,
    },
    successorSettle: {
      ...(typeof succSettle["sideEffect"] === "string" ? { sideEffect: succSettle["sideEffect"] as string } : {}),
      ...(typeof succSettle["commit"] === "string" ? { commit: succSettle["commit"] as string } : {}),
      ...("value" in succSettle ? { value: succSettle["value"] } : {}),
    },
    successorTip: tip,
  };
}

/** An admission-only route: it enforces the per-call cap but reports no usage. */
class AdmissionOnlyHoldDriver extends HoldDriver {
  readonly enforcesOutputCap = true;
}

interface FenceEvidence {
  readonly routeCapabilities: { enforcesOutputCap: boolean; metered: boolean };
  readonly exhaustedWhileHeld: string;
  readonly heldContinued: unknown;
  readonly nextDispatched: number;
  readonly bestEffort: WriterFlowEvidence;
  readonly witnessed: WriterFlowEvidence;
}

async function runF29Budget(): Promise<Pick<FenceEvidence, "routeCapabilities" | "exhaustedWhileHeld" | "heldContinued" | "nextDispatched">> {
  const held = new AdmissionOnlyHoldDriver("held");
  const route = new FakeDriver({});
  const { supervisor } = makeSupervisor("f29-budget", { fake: route, held });
  const runP = supervisor.run(
    { script: F27_MSG + " async function run(){ const h = agent('held', { budget: 10, driver: 'held' }); let next = 'admitted'; " +
        "try { await agent('next'); } catch (e) { next = msg(e); } const v = await h; return { next: next, v: v }; }",
      scriptId: "f29-budget", args: null, driverId: "fake", callerGrant: WRITE, turnIdentity: "f29-turn", budgetTotal: 10 },
    WRITE,
  );
  await held.whenDispatched();
  held.releaseWith("held-done");
  const result = await runP;
  const value = (result.value ?? {}) as { next?: string; v?: unknown };
  return {
    routeCapabilities: { enforcesOutputCap: held.enforcesOutputCap, metered: false },
    exhaustedWhileHeld: reasonIn(value.next ?? "none"),
    heldContinued: value.v,
    nextDispatched: route.wire.length,
  };
}

async function runF29(bestEffortExitOnCancel: boolean): Promise<FenceEvidence> {
  const budget = await runF29Budget();
  const bestEffort = await runWriterFlow(bestEffortExitOnCancel ? "f29-be-exit" : "f29-be", "best-effort", bestEffortExitOnCancel);
  const witnessed = await runWriterFlow(bestEffortExitOnCancel ? "f29-wx-ctl" : "f29-wx", "witnessed-exit");
  return { ...budget, bestEffort, witnessed };
}

function writerFlowSound(e: WriterFlowEvidence): boolean {
  return e.value !== null && typeof e.value === "object" && (e.value as { a?: unknown }).a === null &&
    (e.value as { b?: unknown }).b === "four" && e.freshCheckout && e.tipAnswer === "four" &&
    !e.tipPaths.includes("partial.txt") && e.reconciledState === "reconciled" && e.effect === "denied" &&
    e.retired && e.checkoutRemoved && e.quarantined["partial.txt"] === "partial" && e.tipUnchanged && e.merged &&
    !e.kindsAfterReconcile.includes("candidate") && !e.kindsAfterReconcile.includes("publication");
}

export const f29: Fixture = defineFixture<FenceEvidence>({
  id: "F29",
  subject: "5.J",
  title: "budget exhaustion refuses the next call while a held generation continues; timed-out writers are revoked under the lock and return null; the best-effort writer's late result is refused and its effect stays pending until an exit witness, then its late diff is quarantined and its checkout retired; the witnessed-exit writer is inspected at once; the waiting writer gets a fresh checkout whose commit alone publishes, merges and caches",
  guarantee: (e) =>
    e.exhaustedWhileHeld === "budget-exhausted" && e.nextDispatched === 0 &&
    writerFlowSound(e.bestEffort) && writerFlowSound(e.witnessed) &&
    e.bestEffort.stateAfterRun === "pending" && e.bestEffort.checkoutRetainedWhilePending &&
    e.bestEffort.lateRefusals.length > 0 && e.bestEffort.lateRefusals.every((r) => r.refused) &&
    e.witnessed.stateAfterRun === "reconciled",
  good: () => {
    requireGitForFence();
    return runF29(false);
  },
  // Bad: the best-effort writer's exit is ALSO witnessed at cancel, so its effect is
  // inspected at once instead of staying pending — the pending-until-witness guarantee fails.
  bad: () => {
    requireGitForFence();
    return runF29(true);
  },
  expected: ([good]) => {
    const e = good!;
    // Budget (admission-only route): exhaustion refuses the next call while the held one runs.
    assertEqual(e.routeCapabilities, { enforcesOutputCap: true, metered: false }, "F29 the held route's declared budget capability is recorded (admission-only)");
    assertStrictEqual(e.exhaustedWhileHeld, "budget-exhausted", "F29 budget exhaustion refuses the next call before dispatch while the held generation continues");
    assertStrictEqual(e.nextDispatched, 0, "F29 the refused call never dispatched");
    assertStrictEqual(e.heldContinued, "held-done", "F29 the held generation continued to completion");
    const closed = ["run-open", "dispatch", "revocation", "cancellation-request", "settle"];
    const inspected = [...closed, "writer-fenced", "effect-disposition"];
    for (const [name, flow] of [["best-effort", e.bestEffort], ["witnessed-exit", e.witnessed]] as const) {
      assertEqual(flow.value, { a: null, b: "four" }, `F29 [${name}] the timed-out call returns null and the waiting writer returns its value`);
      assert(flow.freshCheckout, `F29 [${name}] the waiting writer is dispatched in a FRESH checkout`);
      assertEqual(flow.tipPaths, ["answer.txt", "seed.txt"], `F29 [${name}] the assigned ref holds only the waiting writer's verified commit`);
      assertStrictEqual(flow.tipAnswer, "four", `F29 [${name}] no late diff ever reached the assigned ref`);
      assertStrictEqual(flow.lateQuarantineBeforeExit, name === "best-effort" ? 0 : 1, `F29 [${name}] quarantine happens only after the fence witness`);
      assertStrictEqual(flow.reconciledState, "reconciled", `F29 [${name}] reconciliation completes once the exit is witnessed`);
      assertStrictEqual(flow.effect, "denied", `F29 [${name}] the late diff is recorded as a denied (quarantined) effect`);
      assertStrictEqual(flow.quarantined["partial.txt"], "partial", `F29 [${name}] the quarantined object retains the writer's diff`);
      assert(flow.retired && flow.checkoutRemoved, `F29 [${name}] the checkout is removed only after reconciliation and safe cleanup`);
      assertEqual(flow.kindsAfterReconcile, inspected, `F29 [${name}] the commit journal records revocation, the owning-driver cancel request, pending, fence and disposition — never a candidate, receipt or publication`);
      assert(flow.tipUnchanged, `F29 [${name}] reconciliation moved no ref`);
      assert(flow.merged, `F29 [${name}] the waiting writer's verified commit merges explicitly`);
      assertEqual(flow.integrationPaths, ["answer.txt", "seed.txt"], `F29 [${name}] the merged tree carries no late diff`);
      assertEqual(flow.slowSettle, { sideEffect: "pending", code: "deadline-exceeded", hasValue: false }, `F29 [${name}] the timed-out call is never cached as a value`);
      assertEqual(flow.successorSettle, { sideEffect: "written", commit: flow.successorTip, value: "four" }, `F29 [${name}] the waiting writer's settlement caches its published commit`);
    }
    // Best-effort: acknowledges only the cancel request, keeps writing, submits late.
    assertStrictEqual(e.bestEffort.declaredCancellation, "best-effort", "F29 the best-effort writer declares best-effort cancellation");
    assertStrictEqual(e.bestEffort.observedCancellation, "requested", "F29 the best-effort cancel is recorded as a request only");
    assertEqual(e.bestEffort.kindsAfterRun, closed, "F29 the best-effort attempt is closed but not fenced or inspected before the exit witness");
    assertStrictEqual(e.bestEffort.stateAfterRun, "pending", "F29 the best-effort writer's effect stays pending and fenced until termination");
    assert(e.bestEffort.checkoutRetainedWhilePending, "F29 the pending writer keeps its checkout");
    assertStrictEqual(e.bestEffort.lateSubmitted, 1, "F29 the best-effort writer submitted a late result");
    assert(e.bestEffort.lateRefusals.length === 1 && e.bestEffort.lateRefusals[0]!.refused, "F29 the late result is refused under the run lock");
    assertStrictEqual(e.bestEffort.lateRefusals[0]!.claimedEffect, "written", "F29 the refused late result was a late commit request (a written claim)");
    assertStrictEqual(e.bestEffort.quarantined["answer.txt"], "late", "F29 the late diff written after the cancel is quarantined, never published");
    // Witnessed-exit: confirmed termination proceeds immediately to inspection.
    assertStrictEqual(e.witnessed.declaredCancellation, "confirmed", "F29 the witnessed-exit writer declares confirmed cancellation");
    assertStrictEqual(e.witnessed.observedCancellation, "confirmed", "F29 the witnessed exit is recorded as a confirmation");
    assertStrictEqual(e.witnessed.stateAfterRun, "reconciled", "F29 only the witnessed-exit writer proceeds to inspection immediately");
    assertEqual(e.witnessed.kindsAfterRun, inspected, "F29 the witnessed-exit attempt is fenced and inspected at the deadline");
  },
});

function requireGitForFence(): void {
  if (!HAVE_GIT) throw new Error("F29 writer fencing requires the git executable on PATH (a declared Phase-1 tool)");
}
