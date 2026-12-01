// Subject 5.K — Replay and logging (spec section 5).
//
// F12 checks strict-prefix replay: cached results with zero new DRIVER dispatch, and
// a changed call re-dispatching EXACTLY itself; its committed-writer case drives the
// authenticated CLI (`afw resume --script`, `afw approve`) over IPC against a writer
// whose verified commit is already published: the first revised resume blocks 0/0/0,
// the exact-revision approval of a DISTINCT replacement releases 0/1/1 writer-then-
// reader, the superseded commit is excluded from the merge. F30 and F44 cover ordered
// budget observations in replay (recorded reads feed the cached prefix; the live
// ledger applies only to new work; the same branch/admit/throw decisions reproduce
// with zero double charges). F31 reads the CLIENT log relay on start and on replay.
// F43 isolates the receiver-derived authority: a reader whose live grant narrowed
// below the producing grant cannot re-read the value.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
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
import { Cli, type SupervisorDialer } from "@afw/cli";
import { freshWorkRoot } from "../_harness.ts";
import { SpawnGitRunner, WRITER_GRANT, type WriterRun } from "../../../fixtures/git-double/writer-run.ts";
import {
  committedReplacementViolations,
  runCommittedReplacement,
  settleSecondPrefixFirst,
  type CommittedReplacementEvidence,
  type ReplacementControl,
} from "../../../fixtures/git-double/writer-replacement.ts";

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
      if (req.opId.endsWith("call-0")) return { kind: "value", value: "ans-0" };
      if (req.opId.endsWith("call-1")) return { kind: "value", value: "ans-1" };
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
  readonly revisedAttemptsDistinct: boolean;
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
  settleSecondPrefixFirst(driver, workRoot);
  const supervisor = new Supervisor({ workRoot, drivers: { fake: driver }, gitRunner: gitDouble(), hostOS: HOST_OS, maxConcurrency: 2 });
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
  const newAttempts = log().slice(before2);
  const changedDelta = newAttempts.map((id) => id.replace(`${runId}-`, "").split("-g-")[0]!);

  return {
    unchangedDelta,
    changedDelta,
    revisedAttemptsDistinct: newAttempts.every((id) => !log().slice(0, before2).includes(id)),
    originalValue: original.value,
    unchangedValue: unchanged.value,
    changedValue: changed.value,
    originalReverseRelease: reverseRelease(runId, original.settlementOrder),
    unchangedReverseRelease: reverseRelease(runId, unchanged.settlementOrder),
  };
}

// --- F12 committed-writer case (spec 6.1, 9.3) through the authenticated CLI ----------
//
// The original writer is a fenced checkout-only writer whose verified commit is already
// published. The `afw` CLI core (an IPC CLIENT; it never constructs a supervisor) dials
// the REAL supervisor's authenticated control server: `afw resume <id> --script <revised>`
// presents the transferred run capability, and `afw approve` is bound by the
// connection's trusted interactive human verifier. See
// `tests/fixtures/git-double/writer-replacement.ts` for the measured scenario.

/** The authenticated CLI over IPC as the scenario's control transport. */
function cliControl(run: WriterRun, runId: string, token: string): ReplacementControl {
  const server = new SupervisorIpcServer(run.supervisor, WRITER_GRANT);
  const ipc = createInProcessServer({ authenticate: server.authenticator() });
  const listening = server.listen(ipc);
  // The connection-bound session: the reader's live grant and the trusted human verifier.
  const session = {
    currentGrant: () => ({ grant: WRITER_GRANT, expiresAt: Date.now() + 1_000_000 }),
    verifyHuman: () => ({ identity: "ada", expiresAt: Date.now() + 1_000_000 }),
  };
  const dialer: SupervisorDialer = {
    dialCreate: async () => {
      throw new Error("F12 resumes an existing run; no creation is dialled");
    },
    dialRun: async () => {
      await listening;
      const client = ipc.openClient({ session });
      await client.connect();
      return client;
    },
  };
  const cli = new Cli({
    workRoot: run.workRoot, projectPolicy: WRITER_GRANT, drivers: {}, gitRunner: new SpawnGitRunner(), dialer,
    // The run capability arrives out of band (a transferred private pipe), never by id.
    capabilityProvider: (id) => (id === runId ? token : undefined),
    humanIdentity: "ada", stdout: () => undefined, stderr: () => undefined,
  });
  const scriptPath = path.join(run.workRoot, "revised-f12.js");
  return {
    async resume(revised) {
      writeFileSync(scriptPath, revised, "utf8");
      const reply = await cli.exec(["resume", runId, "--script", scriptPath]);
      return { status: /resume \S+: (\w+)/.exec(reply.out)?.[1] ?? `exit-${reply.code}` };
    },
    async approve(opId, revision) {
      const reply = await cli.exec(["approve", runId, "--op", opId, "--revision", revision]);
      if (reply.code !== 0) return { outcome: /error: ([\w-]+):/.exec(reply.err)?.[1] ?? `exit-${reply.code}` };
      return { outcome: /: ([\w-]+)\s*$/.exec(reply.out.trim())?.[1] ?? "unknown" };
    },
    async close() {
      await ipc.close();
    },
  };
}

interface F12Evidence {
  readonly text: ReplayEvidence;
  readonly committed: CommittedReplacementEvidence;
}

function textCaseHolds(e: ReplayEvidence): boolean {
  return e.unchangedDelta.length === 0 &&
    JSON.stringify(e.changedDelta) === JSON.stringify(["call-2", "call-3"]) &&
    e.originalReverseRelease && e.unchangedReverseRelease;
}

let f12Good: Promise<F12Evidence> | undefined;
let f12Bad: Promise<F12Evidence> | undefined;

function gatherF12(): Promise<F12Evidence> {
  return (f12Good ??= (async () => ({
    text: await runF12(),
    committed: await runCommittedReplacement("f12-committed", cliControl),
  }))());
}

export const f12: Fixture = defineFixture<F12Evidence>({
  id: "F12",
  subject: "5.K",
  title: "revised-script resume: identical prefix prompts release in recorded order; a text writer re-runs 0/1/1; a COMMITTED writer blocks 0/0/0 through the authenticated CLI until an exact-revision approval of a distinct replacement releases 0/1/1 writer-then-reader, excluding the superseded commit",
  guarantee: (e) => textCaseHolds(e.text) && committedReplacementViolations(e.committed).length === 0,
  good: gatherF12,
  // Bad (measured, not edited): the human approves the replacement against the ORIGINAL
  // script's revision. That approval can never authorize it, so the continuation stays
  // blocked with zero writer and reader dispatch — no 0/1/1.
  bad: () => (f12Bad ??= (async () => ({
    text: (await gatherF12()).text,
    committed: await runCommittedReplacement("f12-stale", cliControl, { approveRevision: "stale" }),
  }))()),
  expected: ([good]) => {
    const t = good!.text;
    assertEqual(t.originalValue, ["ans-0", "ans-1", "written-v1", "read-of-written-v1"], "F12 the original run threads the prefix, writer and reader");
    assertEqual(t.unchangedDelta, [], "F12 an unchanged revised-script resume drives the driver zero times");
    assertEqual(t.unchangedValue, ["ans-0", "ans-1", "written-v1", "read-of-written-v1"], "F12 the unchanged resume returns exactly the cached values (positions preserved)");
    assert(t.unchangedReverseRelease, "F12 the two identical prefix prompts release in recorded settlement order (call-1 before call-0)");
    assertEqual(t.changedDelta, ["call-2", "call-3"], "F12 changing a text writer re-dispatches exactly the writer then the reader (0 prefix, 1 writer, 1 reader)");
    assert(t.revisedAttemptsDistinct, "F12 each live miss receives a new operation id");
    assertEqual(t.changedValue, ["ans-0", "ans-1", "written-v2", "read-of-written-v2"], "F12 the reader sees the new writer bytes after the change");

    const c = good!.committed;
    assertEqual(committedReplacementViolations(c), [], "F12 the committed-writer case conforms to the row");
    assertEqual(c.originalCounts, { prefix: 2, writer: 1, reader: 1 }, "F12 original counts 2 prefix, 1 writer, 1 reader");
    assertStrictEqual(c.firstResumeStatus, "blocked", "F12 the changed committed writer blocks (no silent re-run, no reuse)");
    assertEqual(c.firstResumeDelta, { prefix: 0, writer: 0, reader: 0 }, "F12 the first resume adds 0/0/0");
    assertStrictEqual(c.staleOutcome, "stale-revision", "F12 a stale-revision approval is refused through the CLI");
    assertStrictEqual(c.approvalOutcome, "approved", "F12 the exact-revision approval of the distinct replacement is recorded");
    assertEqual(c.continuationDelta, { prefix: 0, writer: 1, reader: 1 }, "F12 the authorized continuation adds 0/1/1");
    assertEqual(c.continuationOrder, ["writer-v2", "read:v2"], "F12 the continuation runs the writer then the reader");
    assertStrictEqual(c.readerPrompt, "read:v2", "F12 the reader sees the new verified bytes");
    assertStrictEqual(c.replacementBytes, "v2", "F12 the replacement's verified commit holds the new bytes");
    assertStrictEqual(c.writerOpIds.length, 2, "F12 both writer operation ids are recorded");
    assert(c.writerOpIds[0] !== c.writerOpIds[1], "F12 the replacement is a distinct operation");
    assert(c.originalReceiptPreserved && c.originalTipUnchanged, "F12 the original receipt and published ref are preserved");
    assert(c.replacementParentIsBase && !c.supersededIsAncestor, "F12 the replacement is cut from the expected base, never on top of the superseded commit");
    assert(c.mergeIntroducedOnlyReplacement && c.superseded.length === 1, "F12 the superseded commit is excluded from the replacement merge");
    assertStrictEqual(c.decision?.humanIdentity, "ada", "F12 the decision records the connection-verified human");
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
// The script also makes one agent call between the lines, so the relay is proven in call
// order around real work and the replay reproduces it from the cached result.
const LOG_SCRIPT = "async function run(){ log('alpha', 1, true); const a = await agent('work'); log('beta', 'gamma', a); return 'done'; }";
const EXPECTED_LINES = [["alpha", 1, true], ["beta", "gamma", "fake:work"]];

interface LogEvidence {
  /** The lines the CLIENT received on the authenticated result surface after start. */
  readonly startRelay: unknown[][];
  /** The lines the CLIENT received after an authenticated replay (resume) of the same run. */
  readonly replayRelay: unknown[][];
  /** The run's owned log on disk (start then replay). */
  readonly ownedLog: unknown[][];
  readonly startValue: unknown;
  readonly replayValue: unknown;
  /** Worker dispatches across start and replay (the replay reuses the cached result). */
  readonly dispatches: number;
}

/**
 * Drive the run end to end over the authenticated IPC control channel: create it, read
 * the waiting `result` (the client relay of the start execution), resume it (a replay of
 * the same run), then read `result` again (the client relay of the replay execution).
 */
async function runLogRelay(label: string, script: string): Promise<LogEvidence> {
  const workRoot = freshWorkRoot(label);
  const fake = new FakeDriver({ counterPath: path.join(workRoot, "dispatch-counter.log") });
  const supervisor = new Supervisor({ workRoot, drivers: { fake }, gitRunner: gitDouble(), hostOS: HOST_OS });
  const server = new SupervisorIpcServer(supervisor, WRITE);
  const ipc = createInProcessServer({ authenticate: server.authenticator() });
  await server.listen(ipc);
  const session = { currentGrant: () => ({ grant: WRITE, expiresAt: Date.now() + 1_000_000 }) };
  let handoff: { runCapability: string } | undefined;
  const creator = ipc.openClient({ privateDescriptor: async (p: { runCapability: string }) => { handoff = p; }, session });
  await creator.connect();
  const created = await creator.request(
    { protocol: "afw-ipc/1", id: "c1", op: "run", params: { script, scriptId: label, driverId: "fake" } },
    {},
  );
  const runId = (created.result as { runId: string }).runId;
  const capability = handoff!.runCapability;
  const client = ipc.openClient({ session });
  await client.connect();
  const start = await client.request(
    { protocol: "afw-ipc/1", id: "r1", op: "result", params: { runId, wait: true } }, { runCapability: capability });
  const resumed = await client.request(
    { protocol: "afw-ipc/1", id: "s1", op: "resume", params: { runId } }, { runCapability: capability });
  const after = await client.request(
    { protocol: "afw-ipc/1", id: "r2", op: "result", params: { runId, wait: false } }, { runCapability: capability });
  await creator.close();
  await client.close();
  await ipc.close();
  const startResult = (start.result ?? {}) as { value?: unknown; logs?: unknown[][] };
  const afterResult = (after.result ?? {}) as { value?: unknown; logs?: unknown[][] };
  return {
    startRelay: startResult.logs ?? [],
    replayRelay: afterResult.logs ?? [],
    ownedLog: logArgs(workRoot, runId),
    startValue: startResult.value,
    replayValue: (resumed.result as { value?: unknown } | undefined)?.value,
    dispatches: fake.dispatchCount(),
  };
}

function relayHolds(e: LogEvidence): boolean {
  return JSON.stringify(e.startRelay) === JSON.stringify(EXPECTED_LINES) &&
    JSON.stringify(e.replayRelay) === JSON.stringify(EXPECTED_LINES) &&
    e.startValue === "done" && e.replayValue === "done";
}

export const f31: Fixture = defineFixture<LogEvidence>({
  id: "F31",
  subject: "5.K",
  title: "log(...) lines reach the CLIENT verbatim (multi-argument, in call order) over the authenticated result surface on start AND on replay, with no control-flow effect; same lines, same order, same result",
  guarantee: relayHolds,
  good: () => runLogRelay("f31-good", LOG_SCRIPT),
  // Bad (measured): a script that logs the same messages in a different order — the client
  // relay does not carry the expected verbatim lines in call order.
  bad: () => runLogRelay("f31-bad",
    "async function run(){ const a = await agent('work'); log('beta', 'gamma', a); log('alpha', 1, true); return 'done'; }"),
  expected: ([good]) => {
    const e = good!;
    assertEqual(e.startRelay, EXPECTED_LINES, "F31 the client relay carries the verbatim multi-argument lines in call order on start");
    assertEqual(e.replayRelay, EXPECTED_LINES, "F31 the client relay carries the identical lines in the same order on replay");
    assertStrictEqual(e.startValue, "done", "F31 the script result is observed (logging has no control-flow effect)");
    assertStrictEqual(e.replayValue, e.startValue, "F31 the replay result matches the start result");
    assertStrictEqual(e.dispatches, 1, "F31 the replay reuses the cached agent result (one dispatch across start and replay)");
    assertEqual(e.ownedLog, [...EXPECTED_LINES, ...EXPECTED_LINES], "F31 the owned log journals the start then the replay lines");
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
