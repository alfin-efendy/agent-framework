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
import { gitDouble, HOST_OS, makeSupervisor, READ, WRITE } from "../_support.ts";
import { type Grant } from "@afw/workflow";
import type { JournalRecord } from "@afw/schemas";
import { FakeDriver } from "../../../../packages/workflow/src/drivers/fake.ts";
import {
  Supervisor,
  SupervisorIpcServer,
  createInProcessServer,
} from "@afw/workflow";
import { freshWorkRoot } from "../_harness.ts";

// --- F12 (revised-script CLI resume; strict-prefix replay) -----------------------
//
// Driven through the REAL authenticated revised-script resume
// (`supervisor.resume(runId, token, policy, { revisedScript })` — the integrated path
// the `afw resume --script` CLI verb wraps). The original run has two IDENTICAL
// prefix prompts at different positions with distinct answers (the second-listed
// settling first), a writer, and a reader whose input is the writer's output.

const F12_SCRIPT = (writer: string) =>
  `async function run(){ const [a, b] = await parallel([()=>agent('p'),()=>agent('p')]); const w = await agent('${writer}'); const r = await agent('read:'+w); return [a, b, w, r]; }`;

function f12Driver(counterPath: string): FakeDriver {
  return new FakeDriver({
    counterPath,
    defaultResponse(req) {
      // The two identical 'p' prompts get DISTINCT answers by position, and the
      // second-listed (call-1) settles first (shorter delay) — so replay must release
      // them in recorded settlement order, not input order.
      if (req.opId.endsWith("call-0")) return { kind: "value", value: "ans-0", delayMs: 25 };
      if (req.opId.endsWith("call-1")) return { kind: "value", value: "ans-1", delayMs: 2 };
      if (req.prompt === "writer-v1") return { kind: "value", value: "written-v1" };
      if (req.prompt === "writer-v2") return { kind: "value", value: "written-v2" };
      if (req.prompt.startsWith("read:")) return { kind: "value", value: "read-of-" + req.prompt.slice(5) };
      return { kind: "value", value: `fake:${req.prompt}` };
    },
  });
}

interface ReplayEvidence {
  readonly unchangedDelta: string[];
  readonly changedDelta: string[];
  readonly originalValue: unknown;
  readonly unchangedValue: unknown;
  readonly changedValue: unknown;
  readonly originalReverseRelease: boolean;
  readonly unchangedReverseRelease: boolean;
}

/** Whether call-1 (the second prefix) settled before call-0 in the recorded order. */
function reverseRelease(runId: string, order: string[]): boolean {
  return order.indexOf(`${runId}-call-1`) >= 0 && order.indexOf(`${runId}-call-1`) < order.indexOf(`${runId}-call-0`);
}

async function runF12(): Promise<ReplayEvidence> {
  const workRoot = freshWorkRoot("f12");
  const counterPath = path.join(workRoot, "dispatch-counter.log");
  const driver = f12Driver(counterPath);
  const supervisor = new Supervisor({ workRoot, drivers: { fake: driver }, gitRunner: gitDouble(), hostOS: HOST_OS });
  const original = await supervisor.run(
    { script: F12_SCRIPT("writer-v1"), scriptId: "f12", args: null, driverId: "fake", callerGrant: WRITE },
    WRITE,
  );
  const runId = original.runId;
  const token = original.capabilityToken;
  const log = (): string[] => driver.dispatchedOpIds();

  // Unchanged revised-script resume: every call is cached, zero new dispatch, and the
  // prefix releases in recorded settlement order (call-1 before call-0).
  const before1 = log().length;
  const unchanged = await supervisor.resume(runId, token, WRITE, { revisedScript: F12_SCRIPT("writer-v1") });
  const unchangedDelta = log().slice(before1);

  // Changed writer: the writer and its downstream reader re-dispatch exactly once each;
  // the unchanged prefix stays cached (0 prefix, 1 writer, 1 reader).
  const before2 = log().length;
  const changed = await supervisor.resume(runId, token, WRITE, { revisedScript: F12_SCRIPT("writer-v2") });
  const changedDelta = log().slice(before2).map((id) => id.replace(`${runId}-`, ""));

  return {
    unchangedDelta,
    changedDelta,
    originalValue: original.value,
    unchangedValue: unchanged.value,
    changedValue: changed.value,
    originalReverseRelease: reverseRelease(runId, original.settlementOrder),
    unchangedReverseRelease: reverseRelease(runId, unchanged.settlementOrder),
  };
}

export const f12: Fixture = defineFixture<ReplayEvidence>({
  id: "F12",
  subject: "5.K",
  title: "revised-script resume: identical prefix prompts release in recorded order; unchanged resume is 0 dispatch; a changed writer re-dispatches writer+reader (0/1/1)",
  guarantee: (e) =>
    e.unchangedDelta.length === 0 &&
    JSON.stringify(e.changedDelta) === JSON.stringify(["call-2", "call-3"]) &&
    e.originalReverseRelease &&
    e.unchangedReverseRelease,
  good: () => runF12(),
  // Bad: a run that re-dispatches on the unchanged resume violates zero-new-dispatch.
  bad: async () => {
    const e = await runF12();
    return { ...e, unchangedDelta: ["spurious"] };
  },
  expected: ([good]) => {
    assertEqual(good!.originalValue, ["ans-0", "ans-1", "written-v1", "read-of-written-v1"], "F12 the original run threads the prefix, writer and reader");
    assertEqual(good!.unchangedDelta, [], "F12 an unchanged revised-script resume drives the driver zero times");
    assertEqual(good!.unchangedValue, ["ans-0", "ans-1", "written-v1", "read-of-written-v1"], "F12 the unchanged resume returns exactly the cached values (positions preserved)");
    assert(good!.unchangedReverseRelease, "F12 the two identical prefix prompts release in recorded settlement order (call-1 before call-0)");
    assertEqual(good!.changedDelta, ["call-2", "call-3"], "F12 changing the writer re-dispatches exactly the writer then the reader (0 prefix, 1 writer, 1 reader)");
    assertEqual(good!.changedValue, ["ans-0", "ans-1", "written-v2", "read-of-written-v2"], "F12 the reader sees the new writer bytes after the change");
  },
});

// --- F31 (log) ------------------------------------------------------------------

/** The VERBATIM `log(...args)` arrays stored in the run's owned log, in call order. */
function logArgs(workRoot: string, runId: string): unknown[][] {
  const file = path.join(workRoot, "runs", runId, "log.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => {
      const line = (JSON.parse(l) as { line: unknown }).line;
      return Array.isArray(line) ? (line as unknown[]) : [line];
    });
}

// Multi-ARG log lines (mixed types), relayed verbatim; `log` has no control-flow effect.
const LOG_SCRIPT = "async function run(){ log('alpha', 1, true); log('beta', 'gamma'); return 'done'; }";
const EXPECTED_LINES = [["alpha", 1, true], ["beta", "gamma"]];

interface LogEvidence {
  readonly lines: unknown[][];
  readonly value: unknown;
}

async function runLog(label: string, runId?: string, replay?: { records: ReturnType<typeof journalOf> }): Promise<{ ev: LogEvidence; workRoot: string; runId: string; token: string; records: ReturnType<typeof journalOf> }> {
  const harness = makeFakeHarness(label);
  const result = await harness.supervisor.run(
    { script: LOG_SCRIPT, scriptId: label, args: null, driverId: "fake", callerGrant: WRITE, ...(runId ? { runId } : {}) },
    WRITE,
    replay,
  );
  return { ev: { lines: logArgs(harness.workRoot, result.runId), value: result.value }, workRoot: harness.workRoot, runId: result.runId, token: result.capabilityToken, records: journalOf(harness.workRoot, result.runId) };
}

export const f31: Fixture = defineFixture<LogEvidence>({
  id: "F31",
  subject: "5.K",
  title: "log(...) relays VERBATIM multi-argument messages in call order (no control-flow effect); the start and replay results match",
  guarantee: (e) => JSON.stringify(e.lines) === JSON.stringify(EXPECTED_LINES) && e.value === "done",
  good: async () => (await runLog("f31-good")).ev,
  // Bad: a script that logs in a different order does not match the expected verbatim lines.
  bad: async () => {
    const harness = makeFakeHarness("f31-bad");
    const result = await harness.supervisor.run(
      { script: "async function run(){ log('beta', 'gamma'); log('alpha', 1, true); return 'done'; }", scriptId: "f31-bad", args: null, driverId: "fake", callerGrant: WRITE },
      WRITE,
    );
    return { lines: logArgs(harness.workRoot, result.runId), value: result.value };
  },
  expected: async () => {
    const origin = await runLog("f31-origin");
    assertEqual(origin.ev.lines, EXPECTED_LINES, "F31 the log relays the verbatim multi-argument messages in call order");
    assertStrictEqual(origin.ev.value, "done", "F31 the script result is observed (logging has no control-flow effect)");
    // Replay re-executes the agent-free script from the recorded journal and reproduces
    // the identical verbatim log lines AND the same script result.
    const replay = await runLog("f31-replay", "run-0001-replay", { records: origin.records });
    assertEqual(replay.ev.lines, EXPECTED_LINES, "F31 replay reproduces identical verbatim log lines");
    assertStrictEqual(replay.ev.value, origin.ev.value, "F31 the replay result matches the start result");
  },
});

// --- F30 / F44 (ordered budget observations in replay) --------------------------
//
// Driven end-to-end through the SHIPPED supervisor: `supervisor.run` records the
// ordered budget observations in the run tree's durable tagged budget journal, and
// `supervisor.resume` (on a FRESH supervisor over the same work root — a true
// cross-process resume) replays them. The branch script reads spent (after a worker
// debit of 5), then remaining (after a second worker debit of 4), then branches. On
// the not-exhausted origin a pre-dispatch cut crashes the run BEFORE the new-work call
// is admitted; resume reproduces reads 5 and 11 in order, takes the same branch, admits
// once at the cached-to-live boundary, and the live worker's debit of 3 is the only new
// charge (debits [5,4,3], no double charge). The exhausted origin records an exhaustion
// refusal that resume reproduces with zero dispatch. Every number below is read from the
// ACTUAL run: the fake-driver dispatch counter, the durable budget journal, the run card.

const F44_TURN = "turn-f44";

const BRANCH_SCRIPT = `async function run() {
  await agent("prime");
  const spent = budget.spent();
  await agent("sibling");
  const remaining = budget.remaining();
  if (spent !== 5) return "wrong initial spend";
  if (remaining === 11) return await agent("new work");
  if (remaining === 0) { try { return await agent("exhausted"); } catch { return "recorded refusal"; } }
  return "wrong balance";
}`;

/** A recording worker: each prompt reports a cumulative output-token count the supervisor charges. */
function f44Driver(counterPath: string, siblingTokens: number): FakeDriver {
  return new FakeDriver({
    counterPath,
    responses: {
      prime: { kind: "value", value: "primed", outputTokens: 5 },
      sibling: { kind: "value", value: "sibled", outputTokens: siblingTokens },
      "new work": { kind: "value", value: "new work", outputTokens: 3 },
    },
  });
}

type Observation = { kind: string; amount?: number; value?: number; metric?: string };

/** The ordered budget observations the supervisor durably recorded for a run. */
function budgetObservations(workRoot: string, runId: string): Observation[] {
  const file = path.join(workRoot, "runs", runId, "budget", "journal.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as { kind: string; observation?: Observation })
    .filter((r) => r.kind === "budget-observation" && r.observation)
    .map((r) => r.observation!);
}

interface BudgetReplayEvidence {
  readonly reads: number[];
  readonly dispatched: number;
  readonly originStatus: string;
  readonly originDispatched: number;
  readonly originValue: unknown;
  readonly replayValue: unknown;
  readonly finalSpent: number;
  readonly finalRemaining: number;
  readonly debits: number[];
  readonly refusals: number;
  readonly cachedToLive: number;
}

async function runBudgetReplay(exhausted: boolean): Promise<BudgetReplayEvidence> {
  const workRoot = freshWorkRoot("f44");
  const total = 20;
  const siblingTokens = exhausted ? 15 : 4; // exhausted: 5 + 15 spends the whole turn

  // Origin: a budgeted run that records the ordered observations. The not-exhausted
  // branch crashes BEFORE the new-work admit (pre-dispatch cut); the exhausted branch's
  // admission is refused budget-exhausted and the script catches the thrown refusal.
  const originDriver = f44Driver(path.join(workRoot, "origin-dispatch.log"), siblingTokens);
  const supervisor = new Supervisor({ workRoot, drivers: { fake: originDriver }, gitRunner: gitDouble(), hostOS: HOST_OS });
  const origin = await supervisor.run(
    {
      script: BRANCH_SCRIPT, scriptId: "f44", args: null, driverId: "fake", callerGrant: WRITE,
      turnIdentity: F44_TURN, budgetTotal: total,
      ...(exhausted ? {} : { faultBeforeAdmit: 2 }),
    },
    WRITE,
  );
  const runId = origin.runId;
  const token = origin.capabilityToken;
  const originDispatched = originDriver.dispatchCount();

  // Resume on a FRESH supervisor over the same work root: a true cross-process resume
  // that rebuilds the ledger from the durable budget journal and replays the prefix.
  const resumeDriver = f44Driver(path.join(workRoot, "resume-dispatch.log"), siblingTokens);
  const supervisor2 = new Supervisor({ workRoot, drivers: { fake: resumeDriver }, gitRunner: gitDouble(), hostOS: HOST_OS });
  const resumed = await supervisor2.resume(runId, token, WRITE);
  const dispatched = resumeDriver.dispatchCount();

  const obs = budgetObservations(workRoot, runId);
  const card = supervisor2.status(runId, token).budget as { spent?: number; total?: number } | null;
  const finalSpent = card?.spent ?? -1;
  const finalRemaining = card && typeof card.total === "number" ? card.total - (card.spent ?? 0) : -1;

  return {
    reads: obs.filter((o) => o.kind === "read").map((o) => o.value ?? Infinity),
    dispatched,
    originStatus: origin.status,
    originDispatched,
    originValue: origin.value,
    replayValue: resumed.value,
    finalSpent,
    finalRemaining,
    debits: obs.filter((o) => o.kind === "debit").map((o) => o.amount!),
    refusals: obs.filter((o) => o.kind === "admission-refused").length,
    cachedToLive: obs.filter((o) => o.kind === "cached-to-live").length,
  };
}

export const f44: Fixture = defineFixture<BudgetReplayEvidence>({
  id: "F44",
  subject: "5.K",
  title:
    "the branch runs through supervisor.run (pre-dispatch cut after a sibling debit) and supervisor.resume: replay reads 5 and 11 in order, admits once at the cached-to-live boundary; the replayed exhaustion throws with zero dispatch",
  guarantee: (e) =>
    JSON.stringify(e.reads) === JSON.stringify([5, 11]) && e.dispatched === 1 && e.replayValue === "new work" &&
    e.finalSpent === 12 && e.finalRemaining === 8,
  good: () => runBudgetReplay(false),
  // Bad: the exhausted branch reads [5, 0], dispatches zero and reproduces the thrown refusal.
  bad: () => runBudgetReplay(true),
  expected: async () => {
    const live = await runBudgetReplay(false);
    assertStrictEqual(live.originStatus, "interrupted", "F44 the not-exhausted origin crashed before dispatch (pre-dispatch cut)");
    assertStrictEqual(live.originDispatched, 2, "F44 the origin dispatched only prime and sibling (new work never dispatched)");
    assertEqual(live.reads, [5, 11], "F44 replay reads 5 and 11 in order (recorded observations feed the cached prefix)");
    assertStrictEqual(live.dispatched, 1, "F44 the resumed run dispatches exactly the new live work once");
    assertStrictEqual(live.replayValue, "new work", "F44 the resumed script takes the new-work branch");
    assertStrictEqual(live.finalSpent, 12, "F44 final spent is 12");
    assertStrictEqual(live.finalRemaining, 8, "F44 final remaining is 8");
    assertEqual(live.debits, [5, 4, 3], "F44 the original 5 and 4 occur once each; the only new debit is 3 (zero double charges)");
    assertStrictEqual(live.cachedToLive, 1, "F44 exactly one cached-to-live transition");
    const exhausted = await runBudgetReplay(true);
    assertStrictEqual(exhausted.originValue, "recorded refusal", "F44 the exhausted origin's admission is refused and caught");
    assertEqual(exhausted.reads, [5, 0], "F44 the exhausted branch reads 5 and 0 in order");
    assertStrictEqual(exhausted.dispatched, 0, "F44 the replayed exhaustion throw dispatches zero");
    assertStrictEqual(exhausted.replayValue, "recorded refusal", "F44 the resumed script catches the replayed exhaustion throw");
    assertStrictEqual(exhausted.refusals, 1, "F44 the exhausted branch reproduces exactly one admission refusal");
  },
});

export const f30: Fixture = defineFixture<BudgetReplayEvidence>({
  id: "F30",
  subject: "5.K",
  title: "recorded budget observations feed the cached prefix through supervisor.resume; the live ledger applies only to new work; the same decisions reproduce",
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

// --- F43 (strict-prefix replay under a narrowed host ceiling; receiver read authority) --
//
// Three sequential reader calls A, B, C, where ONLY B inherits an optional tool
// permission (A and C explicitly restrict their tools to none). The original run's
// trusted host ceiling allows that tool. A BYTE-IDENTICAL replay (same script, args,
// prompts, options, driver/version and worktree base) changes ONLY the host ceiling,
// removing the tool. The real strict-prefix replay engine then recomputes each
// position's canonical input digest under the new resolved grant:
//   - A's effective grant and input digest are unchanged  -> CACHE HIT (0 dispatches);
//   - B's effective grant and digest change               -> re-runs once (narrower);
//   - C's digest is unchanged yet it STILL re-runs         -> the invalidated suffix.
// New dispatch counts are therefore 0 / 1 / 1. The digests are compared field by field
// across the two journals. Separately, the receiver read-authority check (B7/F43): a
// direct read of a value produced under a broader grant, with a live reader grant that
// narrowed below it, is refused by the SHIPPED runtime with `reader-grant-insufficient`
// (supervisor.ts, tagged "B7 (F43)"); a covering grant still reads it.
// Note: spec 5's F43 prose names this denial `grant-denied`; the shipped W4 runtime
// deliberately returns the more specific `reader-grant-insufficient` for this exact
// case, so the fixture binds to the runtime it composes against (reported upstream).

interface ReaderEvidence {
  readonly refusedCode: string | undefined;
  readonly coveringOk: boolean;
}

// The trusted host ceiling allows the optional tool B inherits; the narrowed ceiling
// removes it from the trusted project policy. A and C explicitly restrict their tools to
// none per call, so narrowing the ceiling cannot change their effective grant.
const F43_CEILING: Grant = { level: "workspace-write", tools: { allow: ["inspect"], deny: [] }, network: "broker-only" };
const F43_NARROWED: Grant = { level: "workspace-write", tools: { allow: [], deny: [] }, network: "broker-only" };
// Three sequential reader calls A (call-0), B (call-1), C (call-2). Only B inherits the
// run grant (and so the optional tool); A and C narrow their per-call tools to none.
const F43_SCRIPT =
  "async function run(){" +
  " const a = await agent('reader-A', { permissions: { tools: { allow: [] } } });" +
  " const b = await agent('reader-B');" +
  " const c = await agent('reader-C', { permissions: { tools: { allow: [] } } });" +
  " return [a, b, c]; }";

interface F43Evidence {
  readonly unchangedDelta: string[];
  readonly narrowedDelta: string[];
  readonly originalValue: unknown;
  readonly narrowedValue: unknown;
  readonly aReused: boolean;
  readonly bDigestChanged: boolean;
  readonly cDigestUnchanged: boolean;
  readonly refusedCode: string | undefined;
  readonly coveringOk: boolean;
}

/** The recorded grant-bound input digest (spec 6.1) per call identity in a journal. */
function f43Digests(records: JournalRecord[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const r of records) {
    if (r.kind === "dispatch") {
      const d = r as { callIdentity: string; inputDigest?: string };
      if (d.inputDigest) map.set(d.callIdentity, d.inputDigest);
    }
  }
  return map;
}

/**
 * Drive the SHIPPED supervisor and its real strict-prefix replay (spec 6.1): an original
 * run under the BROAD ceiling, then a byte-identical replay under either the same ceiling
 * (control) or a NARROWED one. Because the recorded dispatch persists each position's
 * grant-bound input digest, and the live resumed dispatch recomputes under the current
 * ceiling, narrowing changes ONLY B's effective grant -> B diverges, A (which restricts
 * its own tools) cache-hits, and C re-runs on the invalidated suffix. The dispatch deltas
 * come from the REAL fake-driver counter; the digests come from the REAL journals.
 */
export async function runF43(narrowOnReplay: boolean): Promise<F43Evidence> {
  const workRoot = freshWorkRoot("f43");
  const counterPath = path.join(workRoot, "dispatch-counter.log");
  const driver = new FakeDriver({ counterPath });
  const supervisor = new Supervisor({ workRoot, drivers: { fake: driver }, gitRunner: gitDouble(), hostOS: HOST_OS });
  const log = (): string[] => driver.dispatchedOpIds();

  const original = await supervisor.run(
    { script: F43_SCRIPT, scriptId: "f43", args: null, driverId: "fake", callerGrant: F43_CEILING },
    F43_CEILING,
  );
  const records = journalOf(workRoot, original.runId);
  const origDigests = f43Digests(records);

  // Byte-identical replay under the chosen ceiling (a fresh run id over the SAME recorded
  // journal, exactly as `afw resume` replays the strict prefix).
  const ceiling = narrowOnReplay ? F43_NARROWED : F43_CEILING;
  const before = log().length;
  const replay = await supervisor.run(
    { script: F43_SCRIPT, scriptId: "f43", args: null, driverId: "fake", callerGrant: F43_CEILING, runId: `${original.runId}-r` },
    ceiling,
    { records },
  );
  const narrowedDelta = log().slice(before).map((id) => id.replace(`${replay.runId}-`, ""));
  const replayDigests = f43Digests(journalOf(workRoot, replay.runId));

  // The unchanged-ceiling control: a second fresh replay under the broad ceiling re-uses
  // the whole prefix (zero new dispatch).
  const beforeU = log().length;
  const unchanged = await supervisor.run(
    { script: F43_SCRIPT, scriptId: "f43", args: null, driverId: "fake", callerGrant: F43_CEILING, runId: `${original.runId}-u` },
    F43_CEILING,
    { records },
  );
  const unchangedDelta = log().slice(beforeU).map((id) => id.replace(`${unchanged.runId}-`, ""));

  const reader = await runReaderGrant();
  return {
    unchangedDelta,
    narrowedDelta,
    originalValue: original.value,
    narrowedValue: replay.value,
    // A is a cache hit on the narrowed replay (not re-dispatched).
    aReused: !narrowedDelta.includes("call-0"),
    // B re-dispatched, and its live narrowed identity (grant allow []) differs from its
    // recorded identity (grant allow ['inspect']) — the removed tool is part of the digest.
    bDigestChanged: replayDigests.has("call-1") && origDigests.get("call-1") !== replayDigests.get("call-1"),
    // C re-dispatched, yet its effective grant is unchanged (it restricts its own tools),
    // so its digest is identical in both journals — it re-runs only on the invalidated suffix.
    cDigestUnchanged: replayDigests.has("call-2") && origDigests.get("call-2") === replayDigests.get("call-2"),
    refusedCode: reader.refusedCode,
    coveringOk: reader.coveringOk,
  };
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

export const f43: Fixture = defineFixture<F43Evidence>({
  id: "F43",
  subject: "5.K",
  title: "strict-prefix replay under a narrowed host ceiling: A cache-hits, B re-runs with a changed digest, C re-runs on the invalidated suffix (0/1/1); a narrowed direct read is refused",
  guarantee: (e) =>
    JSON.stringify(e.unchangedDelta) === JSON.stringify([]) &&
    JSON.stringify(e.narrowedDelta) === JSON.stringify(["call-1", "call-2"]) &&
    e.aReused && e.bDigestChanged && e.cDigestUnchanged &&
    e.refusedCode === "reader-grant-insufficient" && e.coveringOk,
  good: () => runF43(true),
  // Bad: replaying WITHOUT narrowing the ceiling re-uses the whole prefix (zero new
  // dispatch at every position), so B never diverges — no 0/1/1.
  bad: () => runF43(false),
  expected: ([good]) => {
    assertEqual(good!.originalValue, ["fake:reader-A", "fake:reader-B", "fake:reader-C"], "F43 the original run threads the three readers");
    assertEqual(good!.unchangedDelta, [], "F43 an unchanged-ceiling replay re-dispatches zero (whole prefix reused)");
    assertEqual(good!.narrowedDelta, ["call-1", "call-2"], "F43 the real narrowed resume re-dispatches exactly B then C (0/1/1) at the fake driver");
    assertEqual(good!.narrowedValue, ["fake:reader-A", "fake:reader-B", "fake:reader-C"], "F43 the narrowed resume still returns all three positions (A cached, B+C re-run)");
    assert(good!.aReused, "F43 A cache-hits: its effective grant is unchanged, so its recorded digest matches live (0 dispatch)");
    assert(good!.bDigestChanged, "F43 B's re-dispatched input digest differs from the recorded one (the removed tool is part of the grant-bound digest)");
    assert(good!.cDigestUnchanged, "F43 C re-runs once DESPITE an identical input digest in both journals — the invalidated strict-prefix suffix");
    assertStrictEqual(good!.refusedCode, "reader-grant-insufficient", "F43 a direct read with a reader grant narrowed below the producing grant is refused");
    assert(good!.coveringOk, "F43 a reader whose live grant still covers the producing grant reads the value");
  },
});
