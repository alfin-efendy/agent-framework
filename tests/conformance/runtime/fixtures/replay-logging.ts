// Subject 5.K — Replay and logging (spec section 5).
//
// F12 checks strict-prefix replay: cached results with zero new DRIVER dispatch, and
// a changed call re-dispatching EXACTLY itself. F30 and F44 cover ordered budget
// observations in replay (recorded reads feed the cached prefix; the live ledger
// applies only to new work; the same branch/admit/throw decisions reproduce with
// zero double charges). F31 preserves log order across replay. F43 isolates the
// receiver-derived authority: a reader whose live grant narrowed below the producing
// grant cannot re-read the value.

import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { defineFixture, type Fixture } from "./_fixture.ts";
import { assert, assertEqual, assertStrictEqual } from "./_assert.ts";
import { journalOf, makeFakeHarness } from "../_harness.ts";
import { makeSupervisor, READ, WRITE } from "../_support.ts";
import { FakeDriver } from "../../../../packages/workflow/src/drivers/fake.ts";
import {
  JournalAdmissionStore,
  RunTopology,
  replayBudget,
  workflowCompatibleLedger,
  SupervisorIpcServer,
  createInProcessServer,
  Journal,
  type SourceReading,
} from "@afw/workflow";
import { evidenceDigest } from "@afw/schemas";
import { freshWorkRoot } from "../_harness.ts";

// --- F12 ------------------------------------------------------------------------

interface ReplayEvidence {
  readonly unchangedDelta: string[];
  readonly changedDelta: string[];
  readonly unchangedValue: unknown;
  readonly changedValue: unknown;
}

async function runF12(): Promise<ReplayEvidence> {
  const script = "async function run(){ const a = await agent('one'); const b = await agent('two'); return [a,b]; }";
  const harness = makeFakeHarness("f12");
  const first = await harness.supervisor.run(
    { script, scriptId: "f12", args: null, driverId: "fake", callerGrant: WRITE },
    WRITE,
  );
  const records = journalOf(harness.workRoot, first.runId);
  const driverLog = (): string[] => harness.driver.dispatchedOpIds();

  const before1 = driverLog().length;
  const replayUnchanged = await harness.supervisor.run(
    { script, scriptId: "f12", args: null, driverId: "fake", callerGrant: WRITE, runId: `${first.runId}-replay` },
    WRITE,
    { records },
  );
  const unchangedDelta = driverLog().slice(before1);

  const changed = "async function run(){ const a = await agent('one'); const b = await agent('two-changed'); return [a,b]; }";
  const before2 = driverLog().length;
  const replayChanged = await harness.supervisor.run(
    { script: changed, scriptId: "f12", args: null, driverId: "fake", callerGrant: WRITE, runId: `${first.runId}-changed` },
    WRITE,
    { records },
  );
  const changedDelta = driverLog().slice(before2);
  return {
    unchangedDelta,
    changedDelta: changedDelta.map((id) => id.replace(`${replayChanged.runId}-`, "")),
    unchangedValue: replayUnchanged.value,
    changedValue: replayChanged.value,
  };
}

export const f12: Fixture = defineFixture<ReplayEvidence>({
  id: "F12",
  subject: "5.K",
  title: "replay returns cached results with zero new DRIVER dispatch; a changed call re-dispatches EXACTLY itself",
  guarantee: (e) => e.unchangedDelta.length === 0 && JSON.stringify(e.changedDelta) === JSON.stringify(["call-1"]),
  good: () => runF12(),
  // Bad: a run that dispatches the whole prefix on the unchanged replay violates the
  // zero-new-dispatch guarantee — modelled by a non-empty unchanged delta.
  bad: async () => {
    const e = await runF12();
    return { ...e, unchangedDelta: ["spurious"] };
  },
  expected: ([good]) => {
    assertEqual(good!.unchangedDelta, [], "F12 an unchanged replay drives the driver zero times");
    assertEqual(good!.changedDelta, ["call-1"], "F12 a changed call re-dispatches exactly itself (never the unchanged prefix)");
    assertEqual(good!.unchangedValue, ["fake:one", "fake:two"], "F12 the unchanged replay returns the cached values");
    assertEqual(good!.changedValue, ["fake:one", "fake:two-changed"], "F12 the changed replay returns the new value for the changed call");
  },
});

// --- F31 (log) ------------------------------------------------------------------

function logLines(workRoot: string, runId: string): string[] {
  const file = path.join(workRoot, "runs", runId, "log.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => {
      // `log(...args)` records its varargs array; a single-arg call records `["alpha"]`.
      const line = (JSON.parse(l) as { line: unknown }).line;
      return Array.isArray(line) ? line.join(" ") : String(line);
    });
}

const LOG_SCRIPT = "async function run(){ log('alpha'); log('beta'); log('gamma'); return 1; }";

async function runLog(label: string): Promise<{ workRoot: string; runId: string; lines: string[]; records: ReturnType<typeof journalOf> }> {
  const harness = makeFakeHarness(label);
  const result = await harness.supervisor.run(
    { script: LOG_SCRIPT, scriptId: label, args: null, driverId: "fake", callerGrant: WRITE },
    WRITE,
  );
  return { workRoot: harness.workRoot, runId: result.runId, lines: logLines(harness.workRoot, result.runId), records: journalOf(harness.workRoot, result.runId) };
}

export const f31: Fixture = defineFixture<{ lines: string[] }>({
  id: "F31",
  subject: "5.K",
  title: "log(...) lines are recorded in order, relayed verbatim and reproduced on replay; no control-flow effect",
  guarantee: (e) => JSON.stringify(e.lines) === JSON.stringify(["alpha", "beta", "gamma"]),
  good: async () => ({ lines: (await runLog("f31-good")).lines }),
  // Bad: a script that logs in a different order does not match the expected order.
  bad: async () => {
    const harness = makeFakeHarness("f31-bad");
    const result = await harness.supervisor.run(
      { script: "async function run(){ log('gamma'); log('beta'); log('alpha'); return 1; }", scriptId: "f31-bad", args: null, driverId: "fake", callerGrant: WRITE },
      WRITE,
    );
    return { lines: logLines(harness.workRoot, result.runId) };
  },
  expected: async () => {
    const origin = await runLog("f31-origin");
    assertEqual(origin.lines, ["alpha", "beta", "gamma"], "F31 log lines are recorded in call order");
    // Replay re-executes the (agent-free) script and reproduces identical log lines.
    const harness = makeFakeHarness("f31-replay");
    const result = await harness.supervisor.run(
      { script: LOG_SCRIPT, scriptId: "f31-origin", args: null, driverId: "fake", callerGrant: WRITE, runId: "run-0001-replay" },
      WRITE,
      { records: origin.records },
    );
    assertEqual(logLines(harness.workRoot, result.runId), ["alpha", "beta", "gamma"], "F31 replay reproduces identical log lines in order");
  },
});

// --- F30 / F44 (ordered budget observations in replay) --------------------------

function testFeed(identity: string) {
  const issued = new WeakSet<object>();
  return {
    observeTurn: () => ({ identity, observationRef: "fixture-observation" }),
    reading(source: string, counter: number, options: Partial<SourceReading> = {}) {
      const item = Object.freeze({ source, counter, evidenceRef: `fixture/${source}/${counter}`, ...options, turnIdentity: identity });
      issued.add(item);
      return item;
    },
    authenticate(value: unknown) {
      if (!value || typeof value !== "object" || !issued.has(value)) throw new Error("Unverified feed");
      return value as SourceReading & { turnIdentity: string };
    },
  };
}

const BRANCH_SCRIPT = "async function run(){ const s = budget.spent(); const r = budget.remaining(); if (r === 11) return await agent('new work'); if (r === 0) { try { return await agent('exhausted'); } catch { return 'recorded refusal'; } } return 'wrong'; }";

interface BudgetReplayEvidence {
  readonly reads: number[];
  readonly dispatched: number;
  readonly finalSpent: number;
  readonly finalRemaining: number;
  readonly debits: number[];
  readonly refusals: number;
  readonly cachedToLive: number;
}

/** Drive the F44 origin+resume for one branch, at the ledger level (no sandbox needed). */
async function runBudgetReplay(exhausted: boolean): Promise<BudgetReplayEvidence> {
  const identity = `turn-44-${exhausted ? "x" : "n"}`;
  const total = 20;
  const topology = new RunTopology(identity).register("ownRun").register("sibling");
  const journal = new Journal(path.join(freshWorkRoot("f44"), "journal.jsonl"));
  journal.append({
    kind: "run-open", format: "afw-journal/phase-1", runId: "ownRun",
    budget: { mode: "workflow-compatible", total, identity }, args: {}, argsIdentity: evidenceDigest({}),
    script: { id: "branch", hash: evidenceDigest(BRANCH_SCRIPT) }, callerGrant: READ, projectPolicy: READ,
    resolvedGrant: READ, runCapabilityDigest: evidenceDigest("owner authority"),
  });
  const feed = testFeed(identity);
  const open = () => workflowCompatibleLedger({ total, topology, store: new JournalAdmissionStore(journal), feed });

  // Origin: charge 5, read spent (5), an intervening sibling debit, read remaining
  // (11 or 0), then crash before dispatching the branch's call.
  const first = open();
  first.charge(feed.reading("own", 5));
  first.spent(); // records read spent=5 (before the sibling charges)
  const sib = { runId: "sibling", opId: "concurrent" };
  first.requireAdmission(sib);
  first.charge(feed.reading("sibling-worker", exhausted ? 15 : 4, sib));
  first.release(sib);
  first.remaining(); // records read remaining = 11 (or 0)
  if (exhausted) {
    // The origin reaches the exhausted branch and records the admission refusal.
    try {
      first.requireAdmission({ runId: "ownRun", opId: "exhausted" });
    } catch {
      /* budget-exhausted recorded */
    }
  }
  // (Non-exhausted origin crashes before dispatch, so no reservation is recorded.)

  // Resume: replay the recorded prefix, then hand off to the live ledger for new work.
  const resumed = open();
  const cursor = replayBudget(journal.readAll(), {
    ledger: resumed, generation: "resume-1", current: [], ownsRun: (id) => id === "ownRun", authorizeRead: () => false,
  });
  const reads: number[] = [];
  const spent = cursor.spent();
  reads.push(spent);
  const remaining = cursor.remaining();
  reads.push(remaining);
  let dispatched = 0;
  const op = { runId: "ownRun", opId: exhausted ? "exhausted" : "new work" };
  if (remaining === 11) {
    cursor.requireAdmission(op);
    resumed.charge(feed.reading("next-worker", 3, op));
    dispatched = 1;
  } else if (remaining === 0) {
    try {
      cursor.requireAdmission(op);
    } catch {
      /* reproduced recorded refusal, zero dispatch */
    }
  }
  const debits = resumed.observations().filter((o): o is Extract<(typeof o), { kind: "debit" }> => o.kind === "debit").map((d) => d.amount);
  return {
    reads,
    dispatched,
    finalSpent: cursor.spent(),
    finalRemaining: cursor.remaining(),
    debits,
    refusals: resumed.observations().filter((o) => o.kind === "admission-refused").length,
    cachedToLive: resumed.observations().filter((o) => o.kind === "cached-to-live").length,
  };
}

export const f44: Fixture = defineFixture<BudgetReplayEvidence>({
  id: "F44",
  subject: "5.K",
  title: "replay reads the recorded budget observations in order, takes the same branch, and admits once at the cached-to-live boundary",
  guarantee: (e) =>
    JSON.stringify(e.reads) === JSON.stringify([5, 11]) && e.dispatched === 1 && e.finalSpent === 12 && e.finalRemaining === 8,
  good: () => runBudgetReplay(false),
  // Bad: the exhausted branch reads [5, 0], dispatches zero and reproduces the refusal.
  bad: () => runBudgetReplay(true),
  expected: async () => {
    const live = await runBudgetReplay(false);
    assertEqual(live.reads, [5, 11], "F44 replay reads 5 and 11 in order");
    assertStrictEqual(live.dispatched, 1, "F44 the live branch admits and dispatches exactly once");
    assertStrictEqual(live.finalSpent, 12, "F44 final spent is 12");
    assertStrictEqual(live.finalRemaining, 8, "F44 final remaining is 8");
    assertEqual(live.debits, [5, 4, 3], "F44 the original 5 and 4 occur once each; the only new debit is 3 (zero double charges)");
    assertStrictEqual(live.cachedToLive, 1, "F44 exactly one cached-to-live transition");
    const exhausted = await runBudgetReplay(true);
    assertEqual(exhausted.reads, [5, 0], "F44 the exhausted branch reads 5 and 0 in order");
    assertStrictEqual(exhausted.dispatched, 0, "F44 replaying a recorded exhaustion throw dispatches zero");
    assertStrictEqual(exhausted.refusals, 1, "F44 the exhausted branch reproduces exactly one admission refusal");
  },
});

export const f30: Fixture = defineFixture<BudgetReplayEvidence>({
  id: "F30",
  subject: "5.K",
  title: "recorded budget observations feed the cached prefix; the live ledger applies only to new work; the same decisions reproduce",
  guarantee: (e) => JSON.stringify(e.reads) === JSON.stringify([5, 11]) && e.cachedToLive === 1 && e.dispatched === 1,
  // F30 proves the general contract through the same ordered-observation replay engine
  // F44 exercises: the recorded prefix reproduces the branch and admissions, and the
  // live ledger applies only to the new work after the cached-to-live handoff.
  good: () => runBudgetReplay(false),
  // Bad: the exhausted branch does not reproduce the live-admitting prefix decisions.
  bad: () => runBudgetReplay(true),
  expected: ([good]) => {
    assertEqual(good!.reads, [5, 11], "F30 the recorded observations feed the cached prefix in order");
    assertStrictEqual(good!.cachedToLive, 1, "F30 the cached-to-live handoff happens once");
    assertEqual(good!.debits, [5, 4, 3], "F30 the live ledger applies only to new work (no double charges)");
  },
});

// --- F43 (receiver-derived authority on a direct read) --------------------------

interface ReaderEvidence {
  readonly refusedCode: string | undefined;
  readonly coveringOk: boolean;
}

async function runReaderGrant(): Promise<ReaderEvidence> {
  const { supervisor } = makeSupervisor("f43", { fake: new FakeDriver() });
  const server = new SupervisorIpcServer(supervisor, WRITE); // the project ceiling is writable (producer grant is writable)
  const ipc = createInProcessServer({ authenticate: server.authenticator() });
  await server.listen(ipc);
  const writeSession = { currentGrant: () => ({ grant: WRITE, expiresAt: Date.now() + 1_000_000 }) };
  let handoff: { runCapability: string } | undefined;
  const creator = ipc.openClient({ privateDescriptor: async (p: { runCapability: string }) => { handoff = p; }, session: writeSession });
  await creator.connect();
  const created = await creator.request(
    { protocol: "afw-ipc/1", id: "c1", op: "run", params: { script: "async function run(){ return await agent('p'); }", scriptId: "f43", driverId: "fake" } },
    {},
  );
  const runId = (created.result as { runId: string }).runId;
  const capability = handoff!.runCapability;
  await supervisor.result(runId, capability, { wait: true }); // produce the value under WRITE

  // A reader whose LIVE grant narrowed to read-only cannot re-read the value.
  const roSession = { currentGrant: () => ({ grant: READ, expiresAt: Date.now() + 1_000_000 }) };
  const narrowed = ipc.openClient({ session: roSession });
  await narrowed.connect();
  const refused = await narrowed.request(
    { protocol: "afw-ipc/1", id: "r1", op: "result", params: { runId, wait: false } },
    { runCapability: capability },
  );
  // A reader whose live grant still covers the producing grant reads it.
  const ok = ipc.openClient({ session: writeSession });
  await ok.connect();
  const read = await ok.request(
    { protocol: "afw-ipc/1", id: "r2", op: "result", params: { runId, wait: false } },
    { runCapability: capability },
  );
  await narrowed.close();
  await ok.close();
  await ipc.close();
  return { refusedCode: refused.ok ? undefined : refused.error?.code, coveringOk: read.ok };
}

export const f43: Fixture = defineFixture<ReaderEvidence>({
  id: "F43",
  subject: "5.K",
  title: "a reader whose live grant narrowed below the producing grant cannot re-read the value (receiver-derived authority)",
  guarantee: (e) => e.refusedCode === "reader-grant-insufficient" && e.coveringOk,
  good: () => runReaderGrant(),
  // Bad: a scenario where the narrowed reader is NOT refused would violate the guarantee.
  bad: async () => {
    const e = await runReaderGrant();
    return { refusedCode: undefined, coveringOk: e.coveringOk };
  },
  expected: ([good]) => {
    assertStrictEqual(good!.refusedCode, "reader-grant-insufficient", "F43 a narrowed reader is refused reader-grant-insufficient");
    assert(good!.coveringOk, "F43 a reader whose live grant still covers the producing grant reads the value");
  },
});
