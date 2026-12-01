// The run-bound budget cursor (spec 6.1, 6.4, 6.6; fixtures F30, F44). One shared turn
// journal interleaves the budget observations of its opening run, a sibling top-level
// run and a child. Resuming one run replays only that run's own reads and admission
// decisions, at that run's own logical positions: another run's read or reservation
// never satisfies the resumed run's event, however the runs' timers interleaved, and a
// sibling's intervening debit stays in the ledger exactly once while the resumed run
// still reads the balance it saw live. The run's own history is a sequence of recorded
// executions; the cursor skips admissions of superseded ops and follows the path the
// latest resume took, so repeated unchanged resumes after a revision or an approved
// replacement replay their whole prefix. The admission matcher only MATCHES a recorded
// decision, reports what it skipped, and leaves every miss for the caller to admit live.

import { describe, expect, test } from "bun:test";
import { BudgetState, type JournalRecord } from "@afw/schemas";
import type { AdmissionDecision, BudgetObservation, SourceReading } from "../src/contracts/admission.ts";
import { BudgetRefusalError, MemoryAdmissionStore, RunTopology, standaloneLedger } from "../src/budget/index.ts";
import {
  budgetObservationsOf, replayBudget, type BudgetReplayOwner, type BudgetSkip, type CurrentCall,
  type RecordedAdmission, type UnboundReads,
} from "../src/journal/replay.ts";

const format = "afw-journal/phase-1" as const;
const TURN = "turn-binding";
const TOTAL = 20;
const PARENT = "run-parent";
const SIBLING = "run-sibling";
const CHILD = "run-child";
const DIGEST = "sha-256:" + "a".repeat(64);

type Step = { readonly kind: string } & Readonly<Record<string, unknown>>;
type Debit = Extract<BudgetObservation, { kind: "debit" }>;

const treeOf = (runId: string) => runId === CHILD ? PARENT : runId;

/** A script-visible read. `runId` records the reading run; a legacy read records none. */
const read = (metric: "spent" | "remaining", runId?: string): Step => ({ kind: "read", metric, ...(runId ? { runId } : {}) });
const reserve = (runId: string, opId: string, amount: number | null = null, route?: string): Step =>
  ({ kind: "reservation", runId, opId, treeId: treeOf(runId), amount, ...(route ? { route } : {}) });
/** One worker's cumulative reading on its own source, so the delta equals the counter. */
const debit = (runId: string, opId: string, counter: number): Step => ({
  kind: "debit", runId, opId, source: `worker/${runId}/${opId}`, counter, amount: counter,
  evidenceRef: `fixture/${runId}/${opId}/${counter}`,
});
const release = (runId: string, opId: string, amount = 0): Step => ({ kind: "release", runId, opId, treeId: treeOf(runId), amount });
const refuse = (runId: string, opId: string, reason: string, extra: Readonly<Record<string, unknown>> = {}): Step =>
  ({ kind: "admission-refused", runId, opId, treeId: treeOf(runId), reason, ...extra });
/** A resume's transition from cached to live accounting: its live suffix follows. */
const live = (generation: string): Step => ({ kind: "cached-to-live", generation });
/** One completed call: admitted, charged and released. */
const call = (runId: string, opId: string, tokens = 1): Step[] => [reserve(runId, opId), debit(runId, opId, tokens), release(runId, opId)];

/** Order the steps as one shared tape. Each read records the exact value at its position. */
function tape(...steps: Step[]): BudgetObservation[] {
  const state = new BudgetState("standalone", TOTAL);
  return steps.map(step => {
    const value = step["metric"] === "spent" ? state.used : state.balance;
    const observation = { ...step, order: state.order, ...(step.kind === "read" ? { value } : {}) } as unknown as BudgetObservation;
    state.apply(observation);
    return observation;
  });
}

/** Interleave two runs' events by a pattern of `a`/`b`, keeping each run's own order. */
function interleave(a: readonly Step[], b: readonly Step[], pattern: string): Step[] {
  let i = 0;
  let j = 0;
  const merged = [...pattern].map(slot => slot === "a" ? a[i++]! : b[j++]!);
  expect([i, j]).toEqual([a.length, b.length]);
  return merged;
}

const dispatchRow = (call: string): JournalRecord => ({
  kind: "dispatch", format, runId: PARENT, opId: `op-${call}`, attemptId: `at-${call}`, callIdentity: call,
  effectIdentity: `eff-${call}`, driver: "fake", driverVersion: "1", route: "local", model: "m", effort: "low", prompt: "p",
  options: {}, attachments: [], worktree: { path: "w", owner: PARENT, baseCommit: "c".repeat(40) }, resolvedGrant: {},
  outputSource: "text", deadlineAt: 0, admissionOrder: 0, inputDigest: DIGEST,
}) as unknown as JournalRecord;
const settleRow = (call: string, value: unknown): JournalRecord => ({
  kind: "settle", format, runId: PARENT, opId: `op-${call}`, attemptId: `at-${call}`, outputSource: "text",
  settlementOrder: 0, usage: {}, sideEffect: "none", value,
}) as unknown as JournalRecord;
const currentCall = (call: string): CurrentCall =>
  ({ callIdentity: call, inputDigest: DIGEST, driver: "fake", driverVersion: "1", worktreeBase: "c".repeat(40) });

interface Bind {
  readonly runId?: string;
  readonly cachedOps?: readonly string[];
  readonly supersededOps?: readonly string[];
  readonly unboundReads?: UnboundReads;
  readonly ownsGeneration?: (generation: string | undefined) => boolean;
  /** Attempt rows of the opening run, placed right after the opening row. */
  readonly attempts?: readonly JournalRecord[];
  readonly current?: readonly CurrentCall[];
}

/** Resume one run over the shared turn journal (opened by the parent) and its authoritative ledger. */
function resume(observations: readonly BudgetObservation[], bind: Bind = {}) {
  const records: JournalRecord[] = [
    { kind: "run-open", format, runId: PARENT, script: { id: "binding", hash: DIGEST }, args: {}, argsIdentity: DIGEST,
      callerGrant: {}, projectPolicy: {}, resolvedGrant: {}, runCapabilityDigest: DIGEST,
      budget: { mode: "standalone", total: TOTAL, identity: TURN } } as unknown as JournalRecord,
    ...(bind.attempts ?? []),
    ...observations.map(observation => ({ kind: "budget-observation", format, observation }) as unknown as JournalRecord),
  ];
  const topology = new RunTopology(TURN).register(PARENT).register(SIBLING).child(CHILD, PARENT);
  const store = new MemoryAdmissionStore({ identity: TURN, mode: "standalone", total: TOTAL, observations });
  const ledger = standaloneLedger({ total: TOTAL, topology, store, authenticate: evidence => evidence as SourceReading });
  const owner: BudgetReplayOwner = {
    ledger, generation: "resume-next", current: bind.current ?? [], authorizeRead: () => true,
    // Like the supervisor's turn owner, ownership spans every run of the turn: it authorizes, it does not bind.
    ownsRun: id => id === PARENT || id === SIBLING || id === CHILD,
    ...(bind.runId ? { runId: bind.runId } : {}),
    ...(bind.cachedOps ? { cachedOps: new Set(bind.cachedOps) } : {}),
    ...(bind.supersededOps ? { supersededOps: new Set(bind.supersededOps) } : {}),
    ...(bind.unboundReads ? { unboundReads: bind.unboundReads } : {}),
    ...(bind.ownsGeneration ? { ownsGeneration: bind.ownsGeneration } : {}),
  };
  const cursor = replayBudget(records, owner);
  /** True while the cursor has written nothing: no cached-to-live, no live read, no admission. */
  const untouched = () => ledger.observations().length === observations.length;
  return { records, ledger, cursor, untouched };
}

const ADMITTED: AdmissionDecision = { admitted: true, reservation: null };
const matched = (decision: AdmissionDecision, order: number, skipped: readonly BudgetSkip[] = []): RecordedAdmission =>
  ({ kind: "match", decision, order, skipped });
const missed = (reason: "not-recorded" | "ambiguous" | "ended" = "not-recorded"): RecordedAdmission => ({ kind: "miss", reason });
const skip = (order: number, reason: BudgetSkip["reason"]): BudgetSkip => ({ order, reason });
/** A recorded decision without its turn order or skips, which differ between interleavings. */
const logical = (recorded: RecordedAdmission) => recorded.kind === "match" ? { kind: recorded.kind, decision: recorded.decision } : recorded;
const withoutOrder = (observations: readonly BudgetObservation[]) => observations.map(({ order: _order, ...rest }) => rest);
const noExecutions = () => false;

describe("another run's events cannot satisfy the resumed run's events", () => {
  // The sibling ran the very script the parent runs: read spent, then admit op-1 with a cap of 2.
  const siblingRan = tape(read("spent", SIBLING), reserve(SIBLING, "op-1", 2, "metered"), debit(SIBLING, "op-1", 2), release(SIBLING, "op-1"));
  const sameRequest = { runId: PARENT, opId: "op-1", route: "metered", outputTokenCap: 2 };

  test("the sibling's recorded read does not answer the parent's read", () => {
    const { cursor, ledger, untouched } = resume(siblingRan, { cachedOps: ["op-1"] });
    expect(cursor.spent()).toBe(2); // the live balance, not the sibling's recorded 0
    expect(untouched()).toBe(false);
    expect(ledger.observations().slice(siblingRan.length).map(o => o.kind)).toEqual(["cached-to-live", "read"]);
  });

  test("the sibling's reservation does not answer the parent's identical admission, even for a cached operation id", () => {
    const { cursor, untouched } = resume(siblingRan, { cachedOps: ["op-1"] });
    expect(cursor.matchAdmission(sameRequest)).toEqual(missed());
    expect(untouched()).toBe(true);
  });

  test("a request naming another run is refused by both admission paths and consumes nothing", () => {
    const { cursor, untouched } = resume(siblingRan, { cachedOps: ["op-1"] });
    const sibling = { ...sameRequest, runId: SIBLING };
    expect(() => cursor.matchAdmission(sibling)).toThrow("Run outside replay owner");
    expect(() => cursor.requireAdmission(sibling)).toThrow("Run outside replay owner");
    expect(untouched()).toBe(true);
    expect(() => resume(siblingRan, { runId: "run-stranger" })).toThrow("Run outside replay owner");
  });

  // A legacy tape records no reading run: its unbound reads belong to the opening run only.
  const parentRan = tape(read("spent"), reserve(PARENT, "op-1", 2, "metered"), debit(PARENT, "op-1", 2), release(PARENT, "op-1"));

  test.each([SIBLING, CHILD])("a legacy tape's unbound reads and the opener's reservation never answer %s", runId => {
    const reader = resume(parentRan, { runId, cachedOps: ["op-1"] });
    expect(reader.cursor.spent()).toBe(2); // live: the opener's recorded 0 is not this run's read
    expect(reader.untouched()).toBe(false);
    const admitter = resume(parentRan, { runId, cachedOps: ["op-1"] });
    expect(admitter.cursor.matchAdmission({ ...sameRequest, runId })).toEqual(missed());
    expect(admitter.untouched()).toBe(true);
    const opener = resume(parentRan, { cachedOps: ["op-1"] });
    expect(opener.cursor.spent()).toBe(0);
    expect(opener.cursor.matchAdmission(sameRequest)).toEqual(matched({ admitted: true, reservation: 2 }, 1));
    expect(opener.untouched()).toBe(true);
  });

  test("once the tape names its readers, an unbound read answers no run", () => {
    const mixed = tape(read("spent"), read("remaining", PARENT));
    const first = resume(mixed);
    expect(first.cursor.remaining()).toBe(20); // the parent's own bound read is its first event
    expect(first.untouched()).toBe(true);
    const second = resume(mixed);
    expect(second.cursor.spent()).toBe(0); // the unbound spent read is nobody's, so this read is live
    expect(second.untouched()).toBe(false);
    expect(budgetObservationsOf(second.records, PARENT).map(o => o.order)).toEqual([1]);
  });
});

describe("a sibling's intervening debit stays accounted once and is not the resumed run's (F44)", () => {
  // At total 20 the parent records spent 5, a sibling debit of 4 intervenes, the parent
  // reads 11 and crashes before admitting its next call.
  const f44 = (bound: boolean) => tape(
    reserve(PARENT, "op-prime"), debit(PARENT, "op-prime", 5), release(PARENT, "op-prime"),
    read("spent", bound ? PARENT : undefined),
    reserve(SIBLING, "op-sibling"), debit(SIBLING, "op-sibling", 4), release(SIBLING, "op-sibling"),
    read("remaining", bound ? PARENT : undefined),
  );

  test.each([true, false])("replay reads 5 and 11, admits once live and charges only the new 3 (bound reads=%p)", bound => {
    const observations = f44(bound);
    const { records, ledger, cursor, untouched } = resume(observations, { cachedOps: ["op-prime"] });
    expect(cursor.matchAdmission({ runId: PARENT, opId: "op-prime" })).toEqual(matched(ADMITTED, 0));
    expect([cursor.spent(), cursor.remaining()]).toEqual([5, 11]);
    expect(untouched()).toBe(true); // both reads replay: the sibling's activity never ends the parent's prefix
    expect(cursor.matchAdmission({ runId: PARENT, opId: "op-next" })).toEqual(missed());
    expect(untouched()).toBe(true);

    // The caller takes the miss live: one handoff, one admission, one new charge of 3.
    cursor.handoff();
    expect(ledger.requireAdmission({ runId: PARENT, opId: "op-next" })).toBeNull();
    ledger.charge({ source: `worker/${PARENT}/op-next`, counter: 3, evidenceRef: "fixture/op-next/3", runId: PARENT, opId: "op-next" });
    expect([cursor.spent(), cursor.remaining()]).toEqual([12, 8]);
    const debits = ledger.observations().filter((o): o is Debit => o.kind === "debit");
    expect(debits.map(o => [o.runId, o.amount])).toEqual([[PARENT, 5], [SIBLING, 4], [PARENT, 3]]);
    expect(ledger.observations().filter(o => o.kind === "cached-to-live")).toHaveLength(1);

    // The sibling's debit belongs to the sibling, never to the parent's own sequence.
    const parentOwn = budgetObservationsOf(records, PARENT);
    expect(parentOwn.map(o => [o.kind, o.order])).toEqual([["reservation", 0], ["debit", 1], ["release", 2], ["read", 3], ["read", 7]]);
    expect(budgetObservationsOf(records, SIBLING).map(o => [o.kind, o.order])).toEqual([["reservation", 4], ["debit", 5], ["release", 6]]);
  });
});

describe("the resumed run's sequence is stable under any interleaving of sibling observations", () => {
  const parentEvents = (bound: boolean) => [
    reserve(PARENT, "op-a"), debit(PARENT, "op-a", 5), release(PARENT, "op-a"),
    read("spent", bound ? PARENT : undefined), reserve(PARENT, "op-b"), read("remaining", bound ? PARENT : undefined),
  ];
  // The sibling reuses the operation id "op-a", admits a live-only "op-s" and reads the balance itself.
  const siblingEvents = [read("spent", SIBLING), reserve(SIBLING, "op-a"), reserve(SIBLING, "op-s"),
    release(SIBLING, "op-a"), read("remaining", SIBLING), release(SIBLING, "op-s")];
  // On a legacy tape the sibling cannot name its reads, so it only admits and releases.
  const siblingLegacy = [reserve(SIBLING, "op-a"), reserve(SIBLING, "op-s"), release(SIBLING, "op-a"), release(SIBLING, "op-s")];

  function replayed(observations: readonly BudgetObservation[]) {
    const { records, cursor, untouched } = resume(observations, { cachedOps: ["op-a", "op-b"] });
    const outputs = [
      logical(cursor.matchAdmission({ runId: PARENT, opId: "op-a" })), cursor.spent(),
      logical(cursor.matchAdmission({ runId: PARENT, opId: "op-b" })), cursor.remaining(),
    ];
    return { outputs, live: !untouched(), own: withoutOrder(budgetObservationsOf(records, PARENT)) };
  }

  test.each([
    { name: "bound reads", parent: parentEvents(true), sibling: siblingEvents,
      patterns: ["bbbbbbaaaaaa", "aaaaaabbbbbb", "babababababa", "abababababab", "bbaabbaabaab", "abbbaabbaaab"] },
    { name: "legacy reads", parent: parentEvents(false), sibling: siblingLegacy,
      patterns: ["bbbbaaaaaa", "aaaaaabbbb", "babababaaa", "abababaaab", "aabbaabbaa", "aaabbaabab"] },
  ])("the same outputs and the same own sequence for every interleaving ($name)", ({ parent, sibling, patterns }) => {
    const runs = patterns.map(pattern => replayed(tape(...interleave(parent, sibling, pattern))));
    const admitted = { kind: "match" as const, decision: ADMITTED };
    for (const run of runs) {
      expect(run.outputs).toEqual([admitted, 5, admitted, 15]);
      expect(run.live).toBe(false);
      expect(run.own).toEqual(runs[0]!.own);
    }
    expect(runs[0]!.own.map(o => o.kind)).toEqual(["reservation", "debit", "release", "read", "reservation", "read"]);
  });
});

describe("a child's observations never answer its parent's events, and the reverse", () => {
  const family = tape(
    read("spent", CHILD), reserve(CHILD, "op-1"), debit(CHILD, "op-1", 4), release(CHILD, "op-1"),
    read("spent", PARENT), reserve(PARENT, "op-1"), debit(PARENT, "op-1", 1), release(PARENT, "op-1"),
    read("remaining", CHILD),
  );

  test("the parent replays only its own read and admission over the child's identical events", () => {
    const parent = resume(family, { runId: PARENT, cachedOps: ["op-1"] });
    expect(parent.cursor.spent()).toBe(4); // not the child's recorded 0
    expect(parent.cursor.matchAdmission({ runId: PARENT, opId: "op-1" })).toEqual(matched(ADMITTED, 5));
    expect(parent.untouched()).toBe(true);
    expect(parent.cursor.remaining()).toBe(15); // the child's later read is not the parent's: this one is live
    expect(parent.untouched()).toBe(false);
  });

  test("the child replays only its own reads and admission around the parent's identical events", () => {
    const child = resume(family, { runId: CHILD, cachedOps: ["op-1"] });
    expect(child.cursor.spent()).toBe(0);
    expect(child.cursor.matchAdmission({ runId: CHILD, opId: "op-1" })).toEqual(matched(ADMITTED, 1));
    expect(child.cursor.remaining()).toBe(15);
    expect(child.untouched()).toBe(true);
  });

  const onlyChild = tape(read("spent", CHILD), reserve(CHILD, "op-1"), debit(CHILD, "op-1", 4), release(CHILD, "op-1"));
  const onlyParent = tape(read("spent", PARENT), reserve(PARENT, "op-1"), debit(PARENT, "op-1", 4), release(PARENT, "op-1"));

  test.each([
    { runId: PARENT, observations: onlyChild }, { runId: CHILD, observations: onlyParent },
  ])("with only the other run's events recorded, $runId misses and reads live", ({ runId, observations }) => {
    const resumed = resume(observations, { runId, cachedOps: ["op-1"] });
    expect(resumed.cursor.matchAdmission({ runId, opId: "op-1" })).toEqual(missed());
    expect(resumed.untouched()).toBe(true);
    expect(resumed.cursor.spent()).toBe(4);
    expect(resumed.untouched()).toBe(false);
  });

  test("the journal's cached results are released only to its opening run", () => {
    const observations = tape(read("spent", PARENT));
    const bind = { attempts: [dispatchRow("A"), settleRow("A", "cached")], current: [currentCall("A")] };
    const parent = resume(observations, bind);
    expect(parent.cursor.releaseResult("at-A")?.value).toBe("cached");
    expect(parent.cursor.spent()).toBe(0);
    expect(parent.untouched()).toBe(true);
    const child = resume(observations, { ...bind, runId: CHILD });
    expect(child.cursor.releaseResult("at-A")).toBeUndefined();
    expect(child.untouched()).toBe(false);
  });
});

// The four measured resume cases, at the cursor. Operation ids follow the supervisor's
// shape: a positional op per call, a fresh generation for a live re-admission, and a
// distinct id for an approved writer replacement.
const op = (n: number, generation?: number) => `${PARENT}-call-${n}${generation === undefined ? "" : `-g-${generation}`}`;
const REPLACEMENT = `${PARENT}-replacement-1`;

describe("a revision, then repeated unchanged resumes, reach a replay fixed point", () => {
  // Origin: call-0 and call-1. Resume 1 revised call-1: it replayed call-0, went live and
  // re-admitted call-1 under a fresh generation.
  const revised = tape(...call(PARENT, op(0)), ...call(PARENT, op(1)), live(`${PARENT}-resume-1`), ...call(PARENT, op(1, 1)));
  const current = [op(0), op(1, 1)];

  function unchangedResume(bind: Bind) {
    const { cursor, untouched } = resume(revised, { cachedOps: current, ...bind });
    const outcomes = current.map(opId => cursor.matchAdmission({ runId: PARENT, opId }));
    return { outcomes, untouched: untouched() };
  }

  test("every unchanged resume matches both current admissions and writes nothing", () => {
    const expected = [matched(ADMITTED, 0), matched(ADMITTED, 7, [skip(3, "superseded")])];
    // Nothing is recorded by a fully matched resume, so the next resume sees the same tape.
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(unchangedResume({ supersededOps: [op(1)] })).toEqual({ outcomes: expected, untouched: true });
    }
  });

  test("skipping the superseded admission alone reaches the later generation", () => {
    expect(unchangedResume({ supersededOps: [op(1)], ownsGeneration: noExecutions }).outcomes[1])
      .toEqual(matched(ADMITTED, 7, [skip(3, "superseded")]));
  });

  test("following the latest resume's execution alone reaches it too, abandoning the old path", () => {
    expect(unchangedResume({}).outcomes[1]).toEqual(matched(ADMITTED, 7, [skip(3, "abandoned")]));
  });

  test("with neither, the superseded admission would end the prefix: the old regression", () => {
    expect(unchangedResume({ ownsGeneration: noExecutions }).outcomes[1]).toEqual(missed());
  });

  test("reads recorded on the superseded path are abandoned; the live suffix's reads replay", () => {
    // Origin reads spent 5 after call-0 and remaining 11 after call-1. Resume 1 revised
    // call-1 (charging 2) and read remaining 9 live.
    const withReads = tape(
      reserve(PARENT, op(0)), debit(PARENT, op(0), 5), release(PARENT, op(0)), read("spent"),
      reserve(PARENT, op(1)), debit(PARENT, op(1), 4), release(PARENT, op(1)), read("remaining"),
      live(`${PARENT}-resume-1`), reserve(PARENT, op(1, 1)), debit(PARENT, op(1, 1), 2), release(PARENT, op(1, 1)), read("remaining"),
    );
    const bind = { cachedOps: current, supersededOps: [op(1)] };
    const { cursor, untouched } = resume(withReads, bind);
    expect(cursor.matchAdmission({ runId: PARENT, opId: op(0) })).toEqual(matched(ADMITTED, 0));
    expect(cursor.spent()).toBe(5);
    expect(cursor.matchAdmission({ runId: PARENT, opId: op(1, 1) }))
      .toEqual(matched(ADMITTED, 9, [skip(4, "superseded"), skip(7, "abandoned")]));
    expect(cursor.remaining()).toBe(9); // resume 1's live read, not the superseded path's 11
    expect(untouched()).toBe(true);
    // Without the later execution, the superseded path's read blocks the current admission.
    const flat = resume(withReads, { ...bind, ownsGeneration: noExecutions });
    flat.cursor.matchAdmission({ runId: PARENT, opId: op(0) });
    flat.cursor.spent();
    expect(flat.cursor.matchAdmission({ runId: PARENT, opId: op(1, 1) })).toEqual(missed());
  });
});

describe("an unchanged resume after an approved, published replacement replays it", () => {
  // Origin: writer call-0 and reader call-1. Resume 1 blocked on the replacement gate and
  // recorded nothing. Resume 2, approved, admitted the replacement and re-admitted call-1.
  const replaced = tape(...call(PARENT, op(0), 3), ...call(PARENT, op(1)),
    live(`${PARENT}-resume-2`), ...call(PARENT, REPLACEMENT, 3), ...call(PARENT, op(1, 2)));
  const current = [REPLACEMENT, op(1, 2)];

  test.each([
    { name: "superseded ops declared", supersededOps: [op(0), op(1)], reason: "superseded" as const },
    { name: "superseded ops not declared", supersededOps: [], reason: "abandoned" as const },
  ])("the replacement and the re-admitted reader match, nothing is re-gated or written ($name)", ({ supersededOps, reason }) => {
    const { cursor, untouched } = resume(replaced, { cachedOps: current, supersededOps });
    expect(cursor.matchAdmission({ runId: PARENT, opId: REPLACEMENT })).toEqual(matched(ADMITTED, 7, [skip(0, reason), skip(3, reason)]));
    expect(cursor.matchAdmission({ runId: PARENT, opId: op(1, 2) })).toEqual(matched(ADMITTED, 10));
    expect(untouched()).toBe(true);
  });

  test("the superseded writer's own admission is never matched", () => {
    const { cursor, untouched } = resume(replaced, { cachedOps: current, supersededOps: [op(0), op(1)] });
    expect(cursor.matchAdmission({ runId: PARENT, opId: op(0) })).toEqual(missed());
    expect(untouched()).toBe(true);
  });
});

describe("a sibling on the same turn never switches the resumed run's replay off", () => {
  test.each([
    { name: "the sibling ran after", steps: [...call(PARENT, op(0)), ...call(SIBLING, `${SIBLING}-call-0`)], at: 0, skipped: [] },
    { name: "the sibling ran before", steps: [...call(SIBLING, `${SIBLING}-call-0`), ...call(PARENT, op(0))], at: 3, skipped: [skip(0, "foreign")] },
  ])("the run's own cached admission matches ($name)", ({ steps, at, skipped }) => {
    const { cursor, untouched } = resume(tape(...steps), { cachedOps: [op(0)] });
    expect(cursor.matchAdmission({ runId: PARENT, opId: op(0) })).toEqual(matched(ADMITTED, at, skipped));
    expect(untouched()).toBe(true);
  });

  test("on a shared legacy tape only the unattributed reads are ambiguous; admissions still replay", () => {
    const shared = tape(read("spent"), ...call(SIBLING, `${SIBLING}-call-0`), ...call(PARENT, op(0)), read("remaining"));
    const { cursor, ledger, untouched } = resume(shared, { cachedOps: [op(0)], unboundReads: "none" });
    expect(cursor.matchAdmission({ runId: PARENT, opId: op(0) })).toEqual(matched(ADMITTED, 4, [skip(0, "unattributed"), skip(1, "foreign")]));
    expect(untouched()).toBe(true);
    expect(cursor.remaining()).toBe(18); // no read is attributable to the run, so it reads live
    expect(ledger.observations().slice(shared.length).map(o => o.kind)).toEqual(["cached-to-live", "read"]);
  });
});

describe("a parent with a child resumes without re-admitting its own calls", () => {
  // The parent's call-0, then its child's call, then the parent's call-2 after the child returned.
  const family = tape(...call(PARENT, op(0)), ...call(CHILD, `${CHILD}-call-0`), ...call(PARENT, op(2)));

  test("the child's admissions are skipped as foreign, even when the child re-runs live meanwhile", () => {
    const { cursor, ledger } = resume(family, { cachedOps: [op(0), op(2)] });
    expect(cursor.matchAdmission({ runId: PARENT, opId: op(0) })).toEqual(matched(ADMITTED, 0));
    // The child is not replayed (its own prefix is outside this cursor): it admits live on the shared ledger.
    expect(ledger.requireAdmission({ runId: CHILD, opId: `${CHILD}-call-0-g-1` })).toBeNull();
    expect(cursor.matchAdmission({ runId: PARENT, opId: op(2) })).toEqual(matched(ADMITTED, 6, [skip(3, "foreign")]));
    // The only new entry is the child's live admission: the parent's cursor wrote nothing.
    expect(ledger.observations().slice(family.length).map(o => [o.kind, "runId" in o ? o.runId : null])).toEqual([["reservation", CHILD]]);
  });
});

describe("the walk across recorded executions is unambiguous or it ends", () => {
  test("two later executions starting with the same read make the read ambiguous, so it is live", () => {
    const forked = tape(...call(PARENT, op(0)), live(`${PARENT}-resume-1`), read("spent"), live(`${PARENT}-resume-2`), read("spent"));
    const { cursor, untouched } = resume(forked, { cachedOps: [op(0)] });
    expect(cursor.remaining()).toBe(19); // nothing at this position, no later execution starts with remaining
    expect(untouched()).toBe(false);
    const again = resume(forked, { cachedOps: [op(0)] });
    expect(again.cursor.matchAdmission({ runId: PARENT, opId: op(0) })).toEqual(matched(ADMITTED, 0));
    expect(again.cursor.spent()).toBe(1);
    expect(again.untouched()).toBe(false); // both later executions start with spent: ambiguous, so live
  });

  test("two later executions starting with the same refusal make the admission an ambiguous miss", () => {
    const refusal = refuse(PARENT, op(1), "call-budget-refused", { route: "metered", outputTokenCap: 50 });
    const forked = tape(...call(PARENT, op(0)), live(`${PARENT}-resume-1`), refusal, live(`${PARENT}-resume-2`), refusal);
    const { cursor, untouched } = resume(forked, { cachedOps: [op(0)] });
    const request = { runId: PARENT, opId: op(1), route: "metered", outputTokenCap: 50 };
    expect(cursor.matchAdmission(request)).toEqual(missed("ambiguous"));
    expect(cursor.matchAdmission({ runId: PARENT, opId: op(0) })).toEqual(missed("ended"));
    expect(untouched()).toBe(true);
  });

  test("an operation cannot be both current and superseded", () => {
    expect(() => resume(tape(...call(PARENT, op(0))), { cachedOps: [op(0)], supersededOps: [op(0)] }))
      .toThrow("An operation cannot be both cached and superseded");
  });
});

describe("the admission matcher only matches a recorded decision", () => {
  const recorded = tape(
    reserve(PARENT, "op-a", 4, "metered"), debit(PARENT, "op-a", 4), release(PARENT, "op-a"),
    refuse(PARENT, "op-r", "call-budget-refused", { route: "metered", outputTokenCap: 100 }),
  );
  const exact = { runId: PARENT, opId: "op-a", route: "metered", outputTokenCap: 4 };
  const refused = { runId: PARENT, opId: "op-r", route: "metered", outputTokenCap: 100 };

  test("a changed amount is a miss that admits nothing and ends the cached prefix", () => {
    const { cursor, untouched } = resume(recorded, { cachedOps: ["op-a"] });
    expect(cursor.matchAdmission({ ...exact, outputTokenCap: 3 })).toEqual(missed());
    expect(cursor.matchAdmission(exact)).toEqual(missed("ended")); // no second try at the recorded decision after a miss
    expect(cursor.matchAdmission({ runId: PARENT, opId: "op-a", outputTokenCap: 4 })).toEqual(missed("ended"));
    expect(untouched()).toBe(true);
  });

  test("a recorded admission and a recorded refusal are returned as matches, never thrown or re-admitted", () => {
    const { cursor, untouched } = resume(recorded, { cachedOps: ["op-a"] });
    expect(cursor.matchAdmission(exact)).toEqual(matched({ admitted: true, reservation: 4 }, 0));
    expect(cursor.matchAdmission(refused)).toEqual(matched({ admitted: false, reason: "call-budget-refused" }, 3));
    expect(cursor.matchAdmission({ runId: PARENT, opId: "op-new" })).toEqual(missed());
    expect(untouched()).toBe(true);
  });

  test("only the compatible path admits a miss, and only live after the handoff", () => {
    const { cursor, ledger } = resume(recorded, { cachedOps: ["op-a"] });
    expect(cursor.requireAdmission(exact)).toBe(4);
    expect(() => cursor.requireAdmission(refused)).toThrow(BudgetRefusalError);
    expect(ledger.observations()).toHaveLength(recorded.length);
    expect(cursor.requireAdmission({ runId: PARENT, opId: "op-new" })).toBeNull();
    expect(ledger.observations().slice(recorded.length).map(o => o.kind)).toEqual(["cached-to-live", "reservation"]);
  });

  test("a run's own observations exclude every turn-wide record", () => {
    const turn = tape(reserve(PARENT, "op-a"), debit(PARENT, "op-a", 2), release(PARENT, "op-a"),
      { kind: "debit", source: "host", counter: 3, amount: 3, evidenceRef: "fixture/host/3" },
      live("g"), read("spent", PARENT));
    const { records } = resume(turn);
    expect(budgetObservationsOf(records, PARENT).map(o => o.kind)).toEqual(["reservation", "debit", "release", "read"]);
    const legacy = resume(tape(read("spent"), reserve(PARENT, "op-a"))).records;
    expect(budgetObservationsOf(legacy, PARENT).map(o => o.kind)).toEqual(["read", "reservation"]);
    expect(budgetObservationsOf(legacy, PARENT, { unboundReads: "none" }).map(o => o.kind)).toEqual(["reservation"]);
    expect(() => budgetObservationsOf(records, " ")).toThrow("Missing budget run identity");
  });
});
