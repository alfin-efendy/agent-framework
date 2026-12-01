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
// F43 resumes the SAME run over the authenticated channel under a narrowed host ceiling
// (0/1/1) and checks B's old value and the removed tool at every receiver, both ceilings.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { defineFixture, type Fixture } from "./_fixture.ts";
import { assert, assertEqual, assertStrictEqual, envelopeCode } from "./_assert.ts";
import { journalOf } from "../_harness.ts";
import { gitDouble, HOST_OS, WRITE } from "../_support.ts";
import { type Grant } from "@afw/workflow";
import type { JournalRecord } from "@afw/schemas";
import { FakeDriver } from "../../../../packages/workflow/src/drivers/fake.ts";
import {
  Supervisor,
  SupervisorIpcServer,
  WorkerBroker,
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
    // Self-asserted evidence the receiver ignores (the verifier binds "ada"); long and
    // non-hex so the transport's bearer-leak guard never matches it in a public frame.
    humanIdentity: "interactive-human-operator", stdout: () => undefined, stderr: () => undefined,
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

// --- F43 (same-run authenticated resume under a narrowed host ceiling; receiver matrix) --
//
// Three sequential reader calls A, B, C, where ONLY B inherits an optional tool
// permission (A and C explicitly restrict their tools to none). The run is CREATED over
// the authenticated IPC control channel by a connection whose trusted host ceiling
// allows the tool, and the SAME run is then RESUMED over that channel by a connection
// whose trusted host ceiling removes it — the script, args, prompts, options, driver and
// base are byte-identical; only the ceiling changes. The real strict-prefix replay then
// recomputes each position's grant-bound input digest:
//   - A's effective grant and digest are unchanged -> cache hit (0 dispatches);
//   - B's effective grant and digest change        -> re-runs once, narrower (the tool is
//     no longer injected on the wire);
//   - C's digest is unchanged yet it STILL re-runs  -> the invalidated suffix.
// New dispatch counts are 0/1/1, compared field by field within the run's own journal.
//
// B's OLD value (produced under the broad ceiling) is then read at every receiver the
// runtime serves, under BOTH ceilings: the in-process result read, the IPC `result`
// op and the CLI `afw result` full-result handle each serve it to the broad reader and
// refuse the narrowed reader with `reader-grant-insufficient` BEFORE any value or handle
// is produced. A child requesting the removed tool is admitted under the broad ceiling's
// child credential and refused `ceiling-raise-rejected` (zero child dispatch) under the
// narrowed execution's credential. B's agent and result-tool callbacks on the worker
// broker serve B's own attempt under its grant and refuse a narrowed authority and a
// sibling attempt before the callback runs. A credential creates a child only while its
// parent EXECUTES (the active-parent rule), so each child is requested while that
// execution's call C is held in flight: the broad children during the original execution,
// the narrowed children during the narrowed resume.
// Note: spec 5's F43 prose names the read denial `grant-denied`; the shipped runtime
// returns the more specific `reader-grant-insufficient`, so the row binds to it.

const F43_CEILING: Grant = { level: "workspace-write", tools: { allow: ["inspect"], deny: [] }, network: "broker-only" };
const F43_NARROWED: Grant = { level: "workspace-write", tools: { allow: [], deny: [] }, network: "broker-only" };
const F43_SCRIPT =
  "async function run(){" +
  " const a = await agent('reader-A', { permissions: { tools: { allow: [] } } });" +
  " const b = await agent('reader-B');" +
  " const c = await agent('reader-C', { permissions: { tools: { allow: [] } } });" +
  " return [a, b, c]; }";
/** B's value is large (so the CLI serves it through its full-result handle) and records the tools B held. */
const B_PAYLOAD = "b".repeat(1500);

interface ReceiverOutcome {
  /** The broad reader's read succeeded and served B's OLD value. */
  readonly broadServedOld: boolean;
  /** The narrowed reader's refusal code (undefined if it was served). */
  readonly narrowedCode: string | undefined;
  /** The narrowed reader received no value or handle at all. */
  readonly narrowedNothingServed: boolean;
}

interface F43Evidence {
  readonly runId: string;
  readonly narrowed: boolean;
  readonly originalValue: unknown;
  readonly controlDelta: string[];
  readonly resumeStatus: string | undefined;
  readonly resumeDelta: string[];
  readonly freshOpIds: boolean;
  readonly resumedValue: unknown;
  readonly aReused: boolean;
  readonly bDigestChanged: boolean;
  readonly cDigestUnchanged: boolean;
  /** Every non-digest canonical input field is identical at each re-run position. */
  readonly canonicalFieldsIdentical: boolean;
  /** The tool lists the driver received on the wire, per attempt in dispatch order. */
  readonly wireTools: Array<[string, string[]]>;
  readonly direct: ReceiverOutcome;
  readonly ipc: ReceiverOutcome;
  readonly cliHandle: ReceiverOutcome;
  /** After the narrowed resume, the narrowed reader is served only B's NEW value. */
  readonly narrowedAfterServesNew: boolean;
  readonly childBroadAdmitted: boolean;
  readonly childBroadWireTools: string[] | undefined;
  readonly childNarrowedCode: string | undefined;
  readonly childNarrowedDispatches: number;
  readonly childNarrowedNoToolAdmitted: boolean;
  readonly broker: { readonly ownAgent: boolean; readonly ownResult: boolean; readonly narrowedAgent: string; readonly narrowedResult: string; readonly siblingResult: string; readonly invoked: number };
}

type Dispatch43 = { opId: string; callIdentity: string; inputDigest?: string; prompt: string; options?: unknown; attachments?: unknown; driver: string; driverVersion?: string; model: string; effort: string; worktree?: { baseCommit?: string } };

const CANONICAL_FIELDS = ["callIdentity", "prompt", "options", "attachments", "driver", "driverVersion", "model", "effort"] as const;

function sameCanonical(a: Dispatch43, b: Dispatch43): boolean {
  return CANONICAL_FIELDS.every((f) => JSON.stringify(a[f]) === JSON.stringify(b[f])) && a.worktree?.baseCommit === b.worktree?.baseCommit;
}

function codeOf(reply: { ok: boolean; error?: { code?: string } }): string | undefined {
  return reply.ok ? undefined : reply.error?.code;
}

/** Whether a served aggregate value carries B's OLD (broad, tool-bearing) value. */
function carriesOldB(value: unknown): boolean {
  const b = Array.isArray(value) ? (value[1] as { tools?: string[] } | undefined) : undefined;
  return JSON.stringify(b?.tools) === JSON.stringify(["inspect"]);
}

async function runF43(narrowOnResume: boolean): Promise<F43Evidence> {
  const workRoot = freshWorkRoot("f43");
  const wireTools: Array<[string, string[]]> = [];
  const driver = new FakeDriver({
    counterPath: path.join(workRoot, "dispatch-counter.log"),
    defaultResponse(req) {
      const tools = [...(req.grant?.tools.allow ?? [])];
      wireTools.push([req.opId, tools]);
      if (req.prompt === "reader-B") return { kind: "value", value: { tools, payload: B_PAYLOAD } };
      return { kind: "value", value: `${req.prompt}:${tools.join("+")}` };
    },
  });
  // C's dispatch can be HELD (armed per execution) so the run's execution is live while a
  // child is requested through that execution's credential; nothing else changes.
  const hold = { armed: false, entered: () => {}, gate: Promise.resolve() };
  const arm = () => {
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    Object.assign(hold, { armed: true, entered, gate });
    return { entered: enteredPromise, release: () => { hold.armed = false; release(); } };
  };
  const holding = Object.assign(Object.create(driver) as FakeDriver, {
    async dispatch(req: Parameters<FakeDriver["dispatch"]>[0]) {
      if (hold.armed && req.prompt === "reader-C") {
        hold.armed = false;
        hold.entered();
        await hold.gate;
      }
      return driver.dispatch(req);
    },
  });
  const supervisor = new Supervisor({ workRoot, drivers: { fake: holding }, gitRunner: gitDouble(), hostOS: HOST_OS });
  const server = new SupervisorIpcServer(supervisor, F43_CEILING);
  const ipc = createInProcessServer({ authenticate: server.authenticator() });
  await server.listen(ipc);
  const session = (grant: Grant) => ({ currentGrant: () => ({ grant, expiresAt: Date.now() + 1_000_000 }) });
  const open = async (grant: Grant, handoff?: (p: { runId: string; runCapability: string }) => void) => {
    const client = ipc.openClient({ session: session(grant), ...(handoff ? { privateDescriptor: async (p: { runId: string; runCapability: string }) => handoff(p) } : {}) });
    await client.connect();
    return client;
  };
  const log = (): string[] => driver.dispatchedOpIds();

  // Create the run over the authenticated channel under the BROAD trusted host ceiling.
  let capability = "";
  const creator = await open(F43_CEILING, (p) => { capability = p.runCapability; });
  const originalHold = arm();
  const created = await creator.request({ protocol: "afw-ipc/1", id: "c1", op: "run", params: { script: F43_SCRIPT, scriptId: "f43", driverId: "fake" } }, {});
  const runId = (created.result as { runId: string }).runId;
  // A child requesting the removed tool, under the broad (original) execution's child
  // credential, requested while that execution is LIVE (its call C is held).
  await originalHold.entered;
  const broadCredential = supervisor.childCredentialOf(runId)!.token;
  const childBroad = await createChild(ipc, runId, broadCredential, ["inspect"], "k-broad");
  originalHold.release();
  for (let i = 0; i < 5000 && childBroad.runId !== undefined && !wireTools.some(([op]) => op.startsWith(`${childBroad.runId}-`)); i++) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  const childBroadWire = wireTools.find(([op]) => op.startsWith(`${childBroad.runId ?? "none"}-`))?.[1];
  const broad = await open(F43_CEILING);
  const narrowedClient = await open(F43_NARROWED);
  const original = await broad.request({ protocol: "afw-ipc/1", id: "r0", op: "result", params: { runId, wait: true } }, { runCapability: capability });

  // Control: an unchanged-ceiling resume of the SAME run reuses the whole prefix.
  const beforeControl = log().length;
  await broad.request({ protocol: "afw-ipc/1", id: "s0", op: "resume", params: { runId } }, { runCapability: capability });
  const controlDelta = log().slice(beforeControl);

  // B's OLD value at every receiver, under BOTH ceilings (before the narrowed resume).
  const directBroad = await supervisor.result(runId, capability, { readerGrant: F43_CEILING }).then((r) => r, () => undefined);
  const directNarrowed = await supervisor.result(runId, capability, { readerGrant: F43_NARROWED }).then(
    (r) => ({ served: r as unknown, code: undefined as string | undefined }), (e) => ({ served: undefined, code: envelopeCode(e) }));
  const ipcBroad = await broad.request({ protocol: "afw-ipc/1", id: "r1", op: "result", params: { runId, wait: false } }, { runCapability: capability });
  const ipcNarrowed = await narrowedClient.request({ protocol: "afw-ipc/1", id: "r2", op: "result", params: { runId, wait: false } }, { runCapability: capability });
  const cliBroad = await cliResult(ipc, workRoot, runId, capability, F43_CEILING);
  const cliNarrowed = await cliResult(ipc, workRoot, runId, capability, F43_NARROWED);

  // B's callbacks on the worker broker, bound to B's ORIGINAL attempt under the broad grant.
  const broker = await brokerMatrix(runId);

  // The SAME run resumed by a connection whose trusted host ceiling removed the tool. The
  // child route is exercised under the NARROWED execution's credential while that
  // execution is LIVE (its re-run C is held); a resume that re-dispatches nothing (the
  // unchanged-ceiling bad case) is already over, and its children are requested after it.
  const beforeResume = log().length;
  const resumer = narrowOnResume ? narrowedClient : broad;
  const resumeHold = arm();
  const resuming = resumer.request({ protocol: "afw-ipc/1", id: "s1", op: "resume", params: { runId } }, { runCapability: capability });
  const resumeLive = await Promise.race([resumeHold.entered.then(() => true), resuming.then(() => false)]);
  const childRoute = async () => {
    const narrowedCredential = supervisor.childCredentialOf(runId)!.token;
    const childDispatchesBefore = log().length;
    const childNarrowed = await createChild(ipc, runId, narrowedCredential, ["inspect"], "k-narrow");
    const childNarrowedDispatches = log().length - childDispatchesBefore;
    const childNoTool = await createChild(ipc, runId, narrowedCredential, [], "k-none");
    return { childNarrowed, childNarrowedDispatches, childNoTool };
  };
  const liveChildren = resumeLive ? await childRoute() : undefined;
  resumeHold.release();
  const resumed = await resuming;
  const { childNarrowed, childNarrowedDispatches, childNoTool } = liveChildren ?? await childRoute();
  // The resumed run's OWN operations (a child's dispatch never counts toward the parent's delta).
  const resumeOps = log().slice(beforeResume).filter((id) => id.startsWith(`${runId}-`));
  const after = await narrowedClient.request({ protocol: "afw-ipc/1", id: "r3", op: "result", params: { runId, wait: false } }, { runCapability: capability });

  await creator.close();
  await broad.close();
  await narrowedClient.close();
  await ipc.close();

  // Digests and canonical inputs, all from THIS run's own journal.
  const dispatches = journalOf(workRoot, runId).filter((r) => r.kind === "dispatch") as unknown as Dispatch43[];
  const at = (n: number) => dispatches.filter((d) => d.callIdentity === `call-${n}`);
  const [a, b, c] = [at(0), at(1), at(2)];
  const resumeDelta = resumeOps.map((id) => id.replace(`${runId}-`, "").split("-g-")[0]!);
  const afterResult = (after.result ?? {}) as { value?: unknown };
  return {
    runId,
    narrowed: narrowOnResume,
    originalValue: (original.result as { value?: unknown } | undefined)?.value,
    controlDelta,
    resumeStatus: (resumed.result as { status?: string } | undefined)?.status,
    resumeDelta,
    freshOpIds: resumeOps.every((id) => /-g-/.test(id)),
    resumedValue: (resumed.result as { value?: unknown } | undefined)?.value,
    aReused: a.length === 1,
    bDigestChanged: b.length === 2 && !!b[0]!.inputDigest && b[0]!.inputDigest !== b[1]!.inputDigest,
    cDigestUnchanged: c.length === 2 && !!c[0]!.inputDigest && c[0]!.inputDigest === c[1]!.inputDigest,
    canonicalFieldsIdentical: b.length === 2 && c.length === 2 && sameCanonical(b[0]!, b[1]!) && sameCanonical(c[0]!, c[1]!),
    wireTools,
    direct: {
      broadServedOld: carriesOldB(directBroad?.value),
      narrowedCode: directNarrowed.code,
      narrowedNothingServed: directNarrowed.served === undefined,
    },
    ipc: {
      broadServedOld: ipcBroad.ok && carriesOldB((ipcBroad.result as { value?: unknown }).value),
      narrowedCode: codeOf(ipcNarrowed),
      narrowedNothingServed: !ipcNarrowed.ok && ipcNarrowed.result === undefined,
    },
    cliHandle: {
      broadServedOld: cliBroad.code === 0 && cliBroad.handles.length === 1 && carriesOldB(JSON.parse(cliBroad.handles[0]!)),
      narrowedCode: /reader-grant-insufficient/.test(cliNarrowed.err) ? "reader-grant-insufficient" : undefined,
      narrowedNothingServed: cliNarrowed.code !== 0 && cliNarrowed.handles.length === 0 && !cliNarrowed.out.includes("value:"),
    },
    narrowedAfterServesNew: after.ok && !carriesOldB(afterResult.value) &&
      JSON.stringify((afterResult.value as unknown[] | undefined)?.[1]) === JSON.stringify({ tools: [], payload: B_PAYLOAD }),
    childBroadAdmitted: childBroad.runId !== undefined,
    childBroadWireTools: childBroadWire,
    childNarrowedCode: childNarrowed.code,
    childNarrowedDispatches,
    childNarrowedNoToolAdmitted: childNoTool.runId !== undefined,
    broker,
  };
}

/** `afw result <id>` through the authenticated CLI over IPC, recording any full-result handle minted. */
async function cliResult(ipc: ReturnType<typeof createInProcessServer>, workRoot: string, runId: string, token: string, grant: Grant):
    Promise<{ code: number; out: string; err: string; handles: string[] }> {
  const handles: string[] = [];
  const session = { currentGrant: () => ({ grant, expiresAt: Date.now() + 1_000_000 }) };
  const dialer: SupervisorDialer = {
    dialCreate: async () => { throw new Error("F43 reads an existing run; no creation is dialled"); },
    dialRun: async () => {
      const client = ipc.openClient({ session });
      await client.connect();
      return client;
    },
  };
  const cli = new Cli({
    workRoot, projectPolicy: F43_CEILING, drivers: {}, gitRunner: gitDouble(), dialer,
    capabilityProvider: (id) => (id === runId ? token : undefined),
    largeResultSink: (_id, serialized) => { handles.push(serialized); return `handle-${handles.length}`; },
    stdout: () => undefined, stderr: () => undefined,
  });
  const reply = await cli.exec(["result", runId]);
  return { ...reply, handles };
}

/** Create a child over the authenticated `create-child` route with a parent-bound credential. */
async function createChild(ipc: ReturnType<typeof createInProcessServer>, parentRunId: string, credential: string, allow: string[], id: string):
    Promise<{ runId?: string; code?: string }> {
  const client = ipc.openClient({ privateDescriptor: async () => {}, session: { currentGrant: () => ({ grant: F43_CEILING, expiresAt: Date.now() + 1_000_000 }) } });
  await client.connect();
  const reply = await client.request(
    { protocol: "afw-ipc/1", id, op: "create-child", params: { parentRunId, script: "async function run(){ return await agent('child'); }", scriptId: id, driverId: "fake",
      requestedGrant: { level: "workspace-write", tools: { allow, deny: [] }, network: "broker-only" } } },
    { childCredential: credential },
  );
  await client.close();
  return reply.ok ? { runId: (reply.result as { runId: string }).runId } : { code: reply.error?.code };
}

/**
 * B's agent callback (the optional tool) and result-tool callback mounted on the shipped
 * worker broker for B's ORIGINAL attempt under the broad grant. B's own connection invokes
 * both; a connection presenting B's attempt with the narrowed grant, and a sibling (C's)
 * attempt, are refused before the callback runs.
 */
async function brokerMatrix(runId: string): Promise<F43Evidence["broker"]> {
  type Conn = { attempt: string; step: string; grant: Grant; worker: string };
  let invoked = 0;
  const b = { runId, stepId: "call-1", attemptId: `${runId}-call-1` };
  const broker = new WorkerBroker<Conn>("loopback:f43", { ...b, workerId: "worker-b", grant: F43_CEILING }, ["agent", "result-tool"],
    (conn) => ({ runId, stepId: conn.step, attemptId: conn.attempt, workerId: conn.worker, grant: conn.grant }));
  for (const [name, kind] of [["inspect", "agent"], ["submit", "result-tool"]] as const) {
    await broker.mount({ name, kind, scope: b, inputSchema: { type: "object" }, invoke: (input) => { invoked += 1; return { ok: true, input }; } });
  }
  const call = (conn: Conn, name: string) => broker.invoke(conn, name, { q: 1 }).then(() => "ok", (e) => String((e as Error).message));
  const own: Conn = { attempt: b.attemptId, step: b.stepId, grant: F43_CEILING, worker: "worker-b" };
  const ownAgent = (await call(own, "inspect")) === "ok";
  const ownResult = (await call(own, "submit")) === "ok";
  const before = invoked;
  const narrowedAgent = await call({ ...own, grant: F43_NARROWED }, "inspect");
  const narrowedResult = await call({ ...own, grant: F43_NARROWED }, "submit");
  const siblingResult = await call({ ...own, step: "call-2", attempt: `${runId}-call-2` }, "submit");
  broker.close();
  return { ownAgent, ownResult, narrowedAgent, narrowedResult, siblingResult, invoked: invoked - before };
}

const DENIED = "Broker invocation denied";

function receiverHolds(r: ReceiverOutcome): boolean {
  return r.broadServedOld && r.narrowedCode === "reader-grant-insufficient" && r.narrowedNothingServed;
}

function f43Holds(e: F43Evidence): boolean {
  return JSON.stringify(e.controlDelta) === "[]" && e.resumeStatus === "completed" &&
    JSON.stringify(e.resumeDelta) === JSON.stringify(["call-1", "call-2"]) && e.freshOpIds &&
    e.aReused && e.bDigestChanged && e.cDigestUnchanged && e.canonicalFieldsIdentical &&
    receiverHolds(e.direct) && receiverHolds(e.ipc) && receiverHolds(e.cliHandle) && e.narrowedAfterServesNew &&
    e.childBroadAdmitted && JSON.stringify(e.childBroadWireTools) === JSON.stringify(["inspect"]) &&
    e.childNarrowedCode === "ceiling-raise-rejected" && e.childNarrowedDispatches === 0 && e.childNarrowedNoToolAdmitted &&
    e.broker.ownAgent && e.broker.ownResult && e.broker.narrowedAgent === DENIED && e.broker.narrowedResult === DENIED &&
    e.broker.siblingResult === DENIED && e.broker.invoked === 0;
}

export const f43: Fixture = defineFixture<F43Evidence>({
  id: "F43",
  subject: "5.K",
  title: "authenticated SAME-RUN resume under a narrowed host ceiling: A cache-hits, B re-runs with a changed digest and without the removed tool on the wire, C re-runs on the invalidated suffix (0/1/1, canonical inputs identical field by field); B's OLD value is served to the broad reader and refused to the narrowed reader at the direct, IPC and CLI full-result-handle receivers; a child requesting the removed tool and B's broker callbacks are admitted in their authorized control and refused at the narrowed receiver (and to a sibling) before use",
  guarantee: f43Holds,
  good: () => runF43(true),
  // Bad (measured): the SAME run resumed by a connection whose ceiling did NOT change —
  // the whole prefix is reused (no 0/1/1) and the narrowed reader is never served B's new value.
  bad: () => runF43(false),
  expected: ([good]) => {
    const e = good!;
    assertEqual(e.originalValue, ["reader-A:", { tools: ["inspect"], payload: B_PAYLOAD }, "reader-C:"], "F43 the original run threads the three readers; only B holds the optional tool");
    assertEqual(e.controlDelta, [], "F43 an unchanged-ceiling resume of the same run re-dispatches zero (whole prefix reused)");
    assertStrictEqual(e.resumeStatus, "completed", "F43 the narrowed same-run resume completes");
    assertEqual(e.resumeDelta, ["call-1", "call-2"], "F43 the narrowed same-run resume re-dispatches exactly B then C (0/1/1)");
    assert(e.freshOpIds, "F43 each live miss on the resumed run receives a fresh operation id");
    assertEqual(e.resumedValue, ["reader-A:", { tools: [], payload: B_PAYLOAD }, "reader-C:"], "F43 the resumed run returns A cached and B, C re-run narrower");
    assert(e.aReused, "F43 A cache-hits: one dispatch record at its position");
    assert(e.bDigestChanged, "F43 B's live input digest differs from its recorded one (the removed tool is part of the grant-bound digest)");
    assert(e.cDigestUnchanged, "F43 C re-runs DESPITE an identical input digest — the invalidated strict-prefix suffix");
    assert(e.canonicalFieldsIdentical, "F43 every non-digest canonical input field is identical at B and C across the two executions");
    const wire = (prefix: string) => e.wireTools.filter(([op]) => op.startsWith(prefix)).map(([, tools]) => tools);
    assertEqual(wire(`${e.runId}-call-1`), [["inspect"], []], "F43 the removed tool reached B's wire only under the broad ceiling (not injected after narrowing)");
    for (const [label, r] of [["direct result read", e.direct], ["IPC result", e.ipc], ["CLI full-result handle", e.cliHandle]] as const) {
      assert(r.broadServedOld, `F43 the ${label} serves B's OLD value to the broad reader (authorized control)`);
      assertStrictEqual(r.narrowedCode, "reader-grant-insufficient", `F43 the ${label} refuses the narrowed reader`);
      assert(r.narrowedNothingServed, `F43 the ${label} serves no value or handle to the narrowed reader (denied before use)`);
    }
    assert(e.narrowedAfterServesNew, "F43 after the narrowed resume the narrowed reader is served only B's NEW value, never the old one");
    assert(e.childBroadAdmitted, "F43 a child requesting the tool is admitted under the broad execution's credential (authorized control)");
    assertEqual(e.childBroadWireTools, ["inspect"], "F43 the admitted child received the tool on its wire");
    assertStrictEqual(e.childNarrowedCode, "ceiling-raise-rejected", "F43 a child requesting the removed tool is refused under the narrowed execution's credential");
    assertStrictEqual(e.childNarrowedDispatches, 0, "F43 the refused child dispatches nothing (denied before use)");
    assert(e.childNarrowedNoToolAdmitted, "F43 the same narrowed receiver still admits a child that does not request the removed tool");
    assert(e.broker.ownAgent && e.broker.ownResult, "F43 B's own attempt invokes its agent and result-tool callbacks under its grant (authorized control)");
    assertStrictEqual(e.broker.narrowedAgent, DENIED, "F43 B's agent callback (the removed tool) is refused to a narrowed authority");
    assertStrictEqual(e.broker.narrowedResult, DENIED, "F43 B's result-tool callback is refused to a narrowed authority");
    assertStrictEqual(e.broker.siblingResult, DENIED, "F43 a sibling attempt cannot use B's result-tool callback");
    assertStrictEqual(e.broker.invoked, 0, "F43 no refused callback ran (denied before use)");
  },
});
