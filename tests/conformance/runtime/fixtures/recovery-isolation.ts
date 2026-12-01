// Subject 5.L — Recovery, writer verification, isolation and approval (spec 5).
//
// F41 exercises provider lookup recovery (an INDEPENDENT recording backend counts its
// own acceptances; the request key is durable before acceptance, the operation handle
// is checkpointed at acceptance, the client disconnects before settlement, and the
// restarted side resolves the SINGLE original operation by the recorded key and/or
// handle — never a new one; ambiguous session-only evidence blocks) AND local commit
// recovery driven through the REAL `supervisor.run` + `supervisor.resume`: a
// checkout-only writer with no provider handle or key is interrupted at every §7.3
// publication boundary and two fresh supervisors race the resume (one lock owner
// records the outcome, the other observes it, neither redispatches the writer); the
// resulting ref moves, merge set and merged tree are compared with the table.
// F45 drives a question and an approval gate through the authenticated `afw watch`
// receiver. F47/F48/F49 drive the REAL supervisor-owned commit service against the git
// test double: a content checker failing a candidate despite a forged worker receipt
// (through fresh-supervisor recovery), an unexpected in-checkout file, and a passing
// candidate derived by the trusted side despite a false no-effect claim — asserting the
// checker evidence, quarantine, ref and merge-set state and the COMPLETE merged tree.
// The real OS-enforcement witness runs in GATE-2/GATE-3.

import { join } from "node:path";
import { appendFileSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { defineFixture, type Fixture } from "./_fixture.ts";
import { assert, assertEqual, assertStrictEqual } from "./_assert.ts";
import {
  Journal,
  SupervisorIpcServer,
  createInProcessServer,
  hasProviderKey,
  lookupRecordedOperation,
  prepareOperationRecovery,
  readOperationLookup,
  type OperationLookup,
} from "@afw/workflow";
import { evidenceDigest, loadFixture, type CapabilityRecord, type JournalRecord, type ProbeReport } from "@afw/schemas";
import { journalOf } from "../_harness.ts";
import { gitDouble, makeSupervisor, tick, WRITE } from "../_support.ts";
import { Cli } from "@afw/cli";
import type { WatchControl } from "../../../../packages/cli/src/watch.ts";
import { FakeDriver } from "../../../../packages/workflow/src/drivers/fake.ts";
import { resolveWorkRoot } from "../../../../scripts/env-bootstrap.ts";
import {
  HAVE_GIT,
  StubChecker,
  digest,
  failResult,
  git,
  passResult,
} from "../../../fixtures/git-double/commit-scene.ts";
import { RecordingBackend } from "../../../fixtures/git-double/recording-backend.ts";
import {
  RECOVERY_CUTS,
  controlTree,
  cutSatisfiesTable,
  cutViolations,
  runRecoveryCut,
  type CutOutcome,
} from "../../../fixtures/git-double/recovery-cuts.ts";
import {
  makeWriterRun,
  writeScript,
  show,
  revList,
  WRITER_GRANT,
  type OperationAssignment,
  type WriterRun,
} from "../../../fixtures/git-double/writer-run.ts";

function requireGit(): void {
  // git is a declared Phase-1 tool (AGENTS.md), present on the Windows runner and
  // Linux CI; a row that genuinely cannot run names its exact prerequisite rather
  // than fabricating a pass.
  assert(HAVE_GIT, "F41/F47-F49 require the git executable on PATH (a declared Phase-1 tool)");
}

// --- F45 (human decisions through the AUTHENTICATED `afw watch` receiver) -----------
//
// One call pauses for a QUESTION (a may-ask run) and one for an APPROVAL gate (a call
// that requires approval). Each decision is driven through the `afw watch <id>` CLI
// verb — an IPC client of the real supervisor whose interactive human identity is bound
// by the CONNECTION's trusted verifier (never by the caller's evidence string) — with a
// stale revision, a wrong run (through `afw answer`/`afw approve`, the same receiver; a
// run the capability does not authorize), and a valid run-capability holder whose
// connection verifies no human. Every invalid attempt leaves the item pending with zero
// dispatch; the bound human decision of the exact revision releases the call ONCE; a
// repeated decision starts nothing new. A DENIED gate (the refusal with no question)
// returns a genuine null with `approval-denied` and zero dispatch. The pending item and
// its evidence are on the card before the decision, and the durable decision binds the
// human actor, run, operation and exact revision.

interface DecisionEvidence {
  readonly kind: "needs-input" | "approval-gate";
  readonly cardPending: { kind?: string; opId?: string; revision?: string; evidenceSoFar?: unknown } | undefined;
  /** Whether the card already showed the pending item as the call was suspended (observed only). */
  readonly cardAtRaise: boolean;
  readonly opId: string;
  readonly revision: string;
  readonly wrongRunErr: string;
  readonly nonhumanErr: string;
  readonly staleErr: string;
  readonly invalidErr: string | undefined;
  readonly stillPending: boolean;
  readonly dispatchesBeforeDecision: number;
  readonly okCode: number;
  readonly okOut: string;
  readonly value: unknown;
  readonly repeatCode: number;
  readonly repeatOut: string;
  readonly dispatches: number;
  readonly settlesWithValue: number;
  readonly settleFailures: string[];
  readonly decisions: number;
  readonly decisionActor: string | undefined;
  readonly decisionRevision: string | undefined;
  readonly decisionOpId: string | undefined;
  readonly decisionRunId: string | undefined;
}

const F45_SCHEMA = { type: "object", properties: { choice: { type: "string" } }, required: ["choice"] };

async function runDecision(kind: "needs-input" | "approval-gate", decision: "approve" | "deny" = "approve"): Promise<DecisionEvidence> {
  const fake = new FakeDriver({
    responses: {
      q: { kind: "failure", failure: { code: "needs-input", message: "which path?", remediation: "answer", retriable: true } },
      gated: { kind: "value", value: "gated-work-done" },
    },
  });
  const { supervisor, workRoot } = makeSupervisor(`f45-${kind}-${decision}`, { fake });
  const script = kind === "needs-input"
    ? `async function run(){ return await agent('q', { schema: ${JSON.stringify(F45_SCHEMA)} }); }`
    : "async function run(){ const v = await agent('gated', { requireApproval: true }); return { got: v, isNull: v === null }; }";
  const { runId, capabilityToken } = await supervisor.createDetachedRun(
    { script, scriptId: `f45-${kind}`, args: null, driverId: "fake", ...(kind === "needs-input" ? { interaction: "may-ask" as const } : {}) },
    WRITE,
    { ceiling: WRITE, deliver: async () => {} },
  );
  for (let i = 0; i < 5000 && !supervisor.pendingItemOf(runId); i++) await tick();
  const cardNow = () => supervisor.status(runId, capabilityToken).pendingItem as DecisionEvidence["cardPending"];
  // The card as the gate is raised (observed, bounded wait; see the routed note on the
  // approval gate) — the row's requirement is the card BEFORE the valid decision below.
  let cardAtRaise = cardNow();
  for (let i = 0; i < 50 && !cardAtRaise; i++) { await tick(); cardAtRaise = cardNow(); }
  const pending = supervisor.pendingItemOf(runId)!;
  const opId = pending.opId;
  const revision = pending.revision;

  const server = new SupervisorIpcServer(supervisor, WRITE);
  const ipc = createInProcessServer({ authenticate: server.authenticator() });
  await server.listen(ipc);
  const humanSession = {
    currentGrant: () => ({ grant: WRITE, expiresAt: Date.now() + 1_000_000 }),
    verifyHuman: () => ({ identity: "ada", expiresAt: Date.now() + 1_000_000 }),
  };
  const nonhumanSession = { currentGrant: () => ({ grant: WRITE, expiresAt: Date.now() + 1_000_000 }) };
  // The CLI always presents a self-asserted identity string; only the connection's
  // trusted verifier can bind a human, so the nonhuman connection must be refused.
  type DecisionSession = { currentGrant: () => { grant: typeof WRITE; expiresAt: number }; verifyHuman?: () => { identity: string; expiresAt: number } };
  const cli = (session: DecisionSession, controls: WatchControl[] = []) => new Cli({
    workRoot, projectPolicy: WRITE, drivers: {}, gitRunner: gitDouble(),
    dialer: {
      dialCreate: async () => { throw new Error("F45 decides an existing run; no creation is dialled"); },
      dialRun: async () => { const client = ipc.openClient({ session }); await client.connect(); return client; },
    },
    // The SAME capability is presented for every run id, so a wrong run is genuinely unauthorized.
    capabilityProvider: () => capabilityToken,
    // A self-asserted evidence string the receiver ignores; it is long and non-hex so the
    // in-process transport's bearer-leak guard can never match it inside a public frame
    // (a short hex-like string can collide with a random correlation id or revision).
    humanIdentity: "interactive-human-operator", watchControls: controls, stdout: () => undefined, stderr: () => undefined,
  });
  const control = (rev: string, answer: unknown = { choice: "left" }): WatchControl => kind === "needs-input"
    ? { kind: "answer", opId, revision: rev, answer }
    : { kind: "approve", opId, revision: rev, decision };
  const watch = (session: DecisionSession, ctl: WatchControl) => cli(session, [ctl]).exec(["watch", runId]);
  const dispatchCount = () => journalOf(workRoot, runId).filter((r) => r.kind === "dispatch").length;

  // Wrong run: the presented capability does not authorize run-9999 (the same receiver
  // through the single-shot decision verb, so no waiting watch is left dangling).
  const wrongArgs = kind === "needs-input"
    ? ["answer", "run-9999", "--op", opId, "--revision", revision, "--answer", JSON.stringify({ choice: "left" })]
    : ["approve", "run-9999", "--op", opId, "--revision", revision];
  const wrongRun = await cli(humanSession).exec(wrongArgs);
  const nonhuman = await watch(nonhumanSession, control(revision));
  const stale = await watch(humanSession, control("stale-rev"));
  const invalid = kind === "needs-input" ? await watch(humanSession, control(revision, { choice: 42 })) : undefined;
  const stillPending = supervisor.pendingItemOf(runId) !== undefined;
  const dispatchesBeforeDecision = dispatchCount();
  // The card before the valid decision (bounded wait for the supervisor's card refresh).
  let cardPending = cardNow();
  for (let i = 0; i < 200 && !cardPending; i++) { await tick(); cardPending = cardNow(); }

  // The connection-bound human decision of the exact revision, then a repeat.
  const ok = await watch(humanSession, control(revision));
  const value = (await supervisor.result(runId, capabilityToken, { wait: true })).value;
  const repeat = await watch(humanSession, control(revision));
  await ipc.close();

  const records = journalOf(workRoot, runId);
  const decisionsFile = join(workRoot, "runs", runId, "decisions.jsonl");
  const decisionLines = existsSync(decisionsFile)
    ? readFileSync(decisionsFile, "utf8").split("\n").filter((l) => l.includes("human-decision"))
      .map((l) => JSON.parse(l) as { approval?: { kind?: string; humanIdentity?: string; revision?: string; opId?: string; runId?: string } })
    : [];
  const decided = decisionLines.find((r) => r.approval?.kind === "decision")?.approval;
  const settles = records.filter((r): r is Extract<JournalRecord, { kind: "settle" }> => r.kind === "settle");
  const firstError = (text: string) => /error: ([\w-]+):/.exec(text)?.[1] ?? "";
  return {
    kind, cardPending, cardAtRaise: cardAtRaise !== undefined, opId, revision,
    wrongRunErr: firstError(wrongRun.err),
    nonhumanErr: firstError(nonhuman.err),
    staleErr: firstError(stale.err),
    invalidErr: invalid ? firstError(invalid.err) : undefined,
    stillPending,
    dispatchesBeforeDecision,
    okCode: ok.code,
    okOut: ok.out,
    value,
    repeatCode: repeat.code,
    repeatOut: repeat.out,
    dispatches: dispatchCount(),
    settlesWithValue: settles.filter((s) => s.value !== undefined).length,
    settleFailures: settles.flatMap((s) => (s.failure ? [s.failure.code] : [])),
    decisions: decisionLines.length,
    decisionActor: decided?.humanIdentity,
    decisionRevision: decided?.revision,
    decisionOpId: decided?.opId,
    decisionRunId: decided?.runId,
  };
}

/** Every invalid attempt was refused at the receiver and left the item pending with zero dispatch. */
function refusalsHold(e: DecisionEvidence, expectedStale: string): boolean {
  return e.cardPending?.kind === e.kind && e.cardPending.opId === e.opId && e.cardPending.revision === e.revision &&
    e.wrongRunErr === "unauthorized" && e.nonhumanErr === "human-evidence-required" && e.staleErr === expectedStale &&
    (e.kind === "approval-gate" || e.invalidErr === "invalid-answer") && e.stillPending && e.dispatchesBeforeDecision === (e.kind === "needs-input" ? 1 : 0);
}

function releasedOnce(e: DecisionEvidence): boolean {
  return e.okCode === 0 && e.repeatCode === 0 && e.settlesWithValue === 1 && e.dispatches === 1 &&
    e.decisionActor === "ada" && e.decisionRevision === e.revision && e.decisionOpId === e.opId;
}

interface WatchMatrix {
  readonly question: DecisionEvidence;
  readonly approval: DecisionEvidence;
  readonly denied: DecisionEvidence;
}

let f45Question: Promise<DecisionEvidence> | undefined;
let f45Denied: Promise<DecisionEvidence> | undefined;

async function runWatchMatrix(approvalDecision: "approve" | "deny"): Promise<WatchMatrix> {
  return {
    question: await (f45Question ??= runDecision("needs-input")),
    approval: await runDecision("approval-gate", approvalDecision),
    denied: await (f45Denied ??= runDecision("approval-gate", "deny")),
  };
}


function watchHolds(m: WatchMatrix): boolean {
  const { question: q, approval: a, denied: d } = m;
  return refusalsHold(q, "stale-revision") && releasedOnce(q) && JSON.stringify(q.value) === JSON.stringify({ choice: "left" }) &&
    refusalsHold(a, "stale-revision") && releasedOnce(a) && JSON.stringify(a.value) === JSON.stringify({ got: "gated-work-done", isNull: false }) &&
    refusalsHold(d, "stale-revision") && d.dispatches === 0 && JSON.stringify(d.value) === JSON.stringify({ got: null, isNull: true }) &&
    JSON.stringify(d.settleFailures) === JSON.stringify(["approval-denied"]);
}

export const f45: Fixture = defineFixture<WatchMatrix>({
  id: "F45",
  subject: "5.L",
  title: "a question and an approval gate through the AUTHENTICATED `afw watch` receiver: wrong-run, stale-revision and nonhuman (capability-only) attempts leave each pending with zero dispatch; the connection-bound human decision of the exact revision releases each call ONCE (the answer's validated value; the approved work), a repeat starts nothing; a denied gate returns a genuine null (approval-denied, zero dispatch); the card shows the pending item and the durable decision binds the human, run, op and revision",
  guarantee: watchHolds,
  good: () => runWatchMatrix("approve"),
  // Bad (measured): the human DENIES the approval gate instead of approving it — the
  // gated work never runs, so "the approval releases the call once" does not hold.
  bad: () => runWatchMatrix("deny"),
  expected: ([good]) => {
    for (const e of [good!.question, good!.approval, good!.denied]) {
      const label = e === good!.denied ? "denied gate" : e.kind;
      assertStrictEqual(e.cardPending?.kind, e.kind, `F45 (${label}) the status card shows the pending item before the valid decision`);
      assertStrictEqual(e.cardPending?.opId, e.opId, `F45 (${label}) the card's pending item names the exact op`);
      assertStrictEqual(e.cardPending?.revision, e.revision, `F45 (${label}) the card's pending item names the exact revision`);
      assert(e.cardPending?.evidenceSoFar !== undefined, `F45 (${label}) the card carries the evidence so far`);
      assertStrictEqual(e.wrongRunErr, "unauthorized", `F45 (${label}) a wrong-run decision is unauthorized`);
      assertStrictEqual(e.nonhumanErr, "human-evidence-required", `F45 (${label}) a capability holder with no connection-bound human cannot decide`);
      assertStrictEqual(e.staleErr, "stale-revision", `F45 (${label}) a stale-revision decision is refused`);
      assert(e.stillPending, `F45 (${label}) the item stays pending after every refused attempt`);
    }
    const q = good!.question;
    assertStrictEqual(q.invalidErr, "invalid-answer", "F45 an answer failing the step schema is refused");
    assertStrictEqual(q.dispatchesBeforeDecision, 1, "F45 the question dispatched once before the answer");
    assert(/watch: answered op \S+: answered/.test(q.okOut), "F45 the watch Answer control reports the answered continuation");
    assertEqual(q.value, { choice: "left" }, "F45 the answered call returns the validated value");
    const a = good!.approval;
    assertStrictEqual(a.dispatchesBeforeDecision, 0, "F45 the gated work does not dispatch while the approval is pending");
    assert(/watch: approve op \S+: approved/.test(a.okOut), "F45 the watch Approve control reports the approval");
    assertEqual(a.value, { got: "gated-work-done", isNull: false }, "F45 the approved gated work runs and returns its value");
    for (const e of [q, a]) {
      assertStrictEqual(e.dispatches, 1, `F45 (${e.kind}) exactly one dispatch in total (the decision and its repeat add none)`);
      assertStrictEqual(e.settlesWithValue, 1, `F45 (${e.kind}) exactly one settlement with a value (the call releases once)`);
      assertStrictEqual(e.repeatCode, 0, `F45 (${e.kind}) a repeated decision is idempotent`);
      assertStrictEqual(e.decisionActor, "ada", `F45 (${e.kind}) the durable decision records the connection-verified human`);
      assertStrictEqual(e.decisionRevision, e.revision, `F45 (${e.kind}) the durable decision records the exact revision`);
      assertStrictEqual(e.decisionOpId, e.opId, `F45 (${e.kind}) the durable decision binds the exact operation`);
      assertStrictEqual(e.decisions, 2, `F45 (${e.kind}) exactly the pending item and the one decision are journaled (no refused attempt journals a decision)`);
    }
    const d = good!.denied;
    assertEqual(d.value, { got: null, isNull: true }, "F45 a denied gate returns a genuine null");
    assertEqual(d.settleFailures, ["approval-denied"], "F45 the denied gate settles approval-denied");
    assertStrictEqual(d.dispatches, 0, "F45 the denied gated work never dispatches");
  },
});

// --- F47 / F48 / F49 (the REAL supervisor-owned commit service, through settlement) ---
//
// These drive a RECORDING WRITER end-to-end through `supervisor.run`: the supervisor
// derives the operation assignment from the author's `agent(prompt,{write})` call,
// binds it before dispatch, and at settlement drives capture -> trusted verify ->
// publish ITSELF (spec 7.3/7.4) — never trusting the worker's pass / no-effect / scope
// claim. Only the offline OS-fence witness is injected (the real OS-enforced witness is
// GATE-2/GATE-3). F47 proves a failing checker (despite a worker pass claim) issues no
// receipt and a forged receipt cannot publish; F48 proves an unexpected in-checkout
// file is captured into the full candidate, which is then denied whole as scope-denied
// (candidate id and violating path recorded) before the checker, quarantined and never
// promoted, while a valid sibling still merges; F49 proves trusted inspection overrides
// a false no-effect claim and publishes the exact verified commit.

const PERMIT: OperationAssignment["permitted"] = [{ path: "answer.txt", kinds: ["add"] }];
const SIBLING_PERMIT: OperationAssignment["permitted"] = [{ path: "sibling.txt", kinds: ["add"] }];

/**
 * A CONTENT checker on the trusted side: it reads each permitted path from the immutable
 * candidate view and passes only when every present permitted file holds exactly the
 * expected bytes — so pass/fail is decided by the candidate's actual payload.
 */
function contentChecker(expected: Record<string, string>): StubChecker {
  return new StubChecker((inv) => {
    for (const name of inv.permittedPaths) {
      if (!inv.artifactView.paths.includes(name)) continue;
      const bytes = Buffer.from(inv.artifactView.read(name)).toString("utf8");
      if (bytes !== expected[name]) return failResult(1, { reason: "assertion-failed", path: name });
    }
    return passResult({ checked: [...inv.permittedPaths].sort() });
  });
}

/** The COMPLETE tree of a revision: every path mapped to its exact bytes. */
function treeContents(run: WriterRun, revision: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of run.git(["ls-tree", "-r", "--name-only", revision]).split("\n").filter((l) => l.length > 0)) {
    out[name] = show(run.repo, `${revision}:${name}`);
  }
  return out;
}

/** The writer's assigned branch, read from its durable dispatch BEFORE any tampering. */
function assignedBranch(run: WriterRun, runId: string, opId: string): string | undefined {
  const dispatch = run.commitJournal(runId, opId).readAll().find((row) => row.kind === "dispatch" && "format" in row);
  return dispatch?.kind === "dispatch" && "format" in dispatch ? dispatch.assignment?.branch : undefined;
}

function refTip(run: WriterRun, branch: string | undefined): string {
  return branch ? run.git(["rev-parse", `refs/heads/${branch}`]) : run.base;
}

/** Drive one writer through the real supervisor, capturing its run id and capability even when it throws. */
async function driveWriter(run: WriterRun, prompt: string, permitted: OperationAssignment["permitted"], scriptId: string):
    Promise<{ runId: string; token: string; status: string; value: unknown; code: string | undefined }> {
  let runId = "";
  let token = "";
  try {
    const result = await run.supervisor.run(
      { script: writeScript(prompt, permitted), scriptId, args: null, driverId: "writer", callerGrant: WRITER_GRANT,
        onCreated: (handoff) => { runId = handoff.runId; token = handoff.runCapability; } },
      WRITER_GRANT,
    );
    return { runId: result.runId, token: token || result.capabilityToken, status: result.status, value: result.value, code: undefined };
  } catch (error) {
    return { runId, token, status: "threw", value: undefined, code: (error as { envelope?: { code?: string } }).envelope?.code };
  }
}

/** The verified merge set's entry for one op after a resume ("absent", "threw:<code>" or the commit id). */
function mergeEntry(supervisor: { verifiedMergeSet(runId: string, token: string): { byOp: Record<string, string> } }, runId: string, token: string, opId: string): string {
  try {
    return supervisor.verifiedMergeSet(runId, token).byOp[opId] ?? "absent";
  } catch (error) {
    return `threw:${(error as { envelope?: { code?: string } }).envelope?.code ?? "error"}`;
  }
}

// --- F47 ---------------------------------------------------------------------------
//
// A passing SIBLING writer (distinct path and bytes) publishes first. The failing writer
// then captures an in-scope candidate from the expected base, CLAIMS a written pass and
// carries a FORGED pass receipt in its own settlement (the sibling's genuine receipt,
// mis-bound to this op). The trusted content checker fails on the candidate's payload.
// The candidate is quarantined with the actual failing checker receipt; the assigned ref
// stays at base. Recovery is exercised twice through `supervisor.resume` on FRESH
// supervisors: once untampered, and once after a rebound forged pass receipt (this op's
// run, attempt, candidate and digests) is placed in the op's durable commit journal —
// both stay blocked with no publication, no cached success and no merge entry. Merging
// the passing sibling yields exactly the base plus the sibling's file.

interface F47Evidence {
  readonly failingCode: string | undefined;
  readonly verdict: string | undefined;
  readonly denialCandidate: string | undefined;
  readonly candidateId: string | undefined;
  readonly denialEvidence: unknown;
  readonly denialDigest: string | undefined;
  readonly kinds: string[];
  readonly forgedInSettlement: boolean;
  readonly quarantined: boolean;
  readonly tipAtBaseBefore: boolean;
  readonly resumeStatus: string;
  readonly tipAtBaseAfterResume: boolean;
  readonly mergeAfterResume: string;
  readonly forgedResumeStatus: string;
  readonly tipAtBaseAfterForgedResume: boolean;
  readonly mergeAfterForgedResume: string;
  readonly cachedSuccess: boolean;
  readonly redispatchOnRecovery: number;
  readonly siblingStatus: string;
  readonly siblingMerged: boolean;
  readonly mergedTree: Record<string, string>;
}

async function runF47(failingBytes: string): Promise<F47Evidence> {
  const forged: { receipt?: unknown } = {};
  const run = makeWriterRun("f47", {
    writers: {
      sibling: { files: { "sibling.txt": "five\n" }, value: "five", sideEffect: "written" },
      write: { files: { "answer.txt": failingBytes }, value: "4", sideEffect: "written", raw: forged },
    },
    checker: contentChecker({ "answer.txt": "4\n", "sibling.txt": "five\n" }),
  });
  const sibling = await driveWriter(run, "sibling", SIBLING_PERMIT, "f47-sibling");
  const siblingOp = `${sibling.runId}-call-0`;
  // The worker's forged receipt: the sibling's GENUINE trusted receipt, mis-bound to this op.
  forged.receipt = run.commitJournal(sibling.runId, siblingOp).readAll().find((row) => row.kind === "receipt");

  const failing = await driveWriter(run, "write", PERMIT, "f47");
  const opId = `${failing.runId}-call-0`;
  const rows = run.commitJournal(failing.runId, opId).readAll();
  const candidate = rows.find((r): r is Extract<JournalRecord, { kind: "candidate"; format: "afw-journal/phase-1" }> => r.kind === "candidate");
  const denial = rows.find((r): r is Extract<JournalRecord, { kind: "verification-denied"; format: "afw-journal/phase-1" }> => r.kind === "verification-denied");
  const branch = assignedBranch(run, failing.runId, opId);
  const tipAtBaseBefore = refTip(run, branch) === run.base;
  const dispatchedBefore = run.driver.dispatched.length;

  // Recovery #1 (untampered) on a FRESH supervisor.
  const first = run.freshSupervisor();
  const resumed = await first.resume(failing.runId, failing.token, WRITER_GRANT).then((r) => r.status, () => "threw");
  const tipAtBaseAfterResume = refTip(run, branch) === run.base;
  const mergeAfterResume = mergeEntry(first, failing.runId, failing.token, opId);

  // Recovery #2: forged settlement evidence at rest — a pass receipt rebound to THIS op's
  // run, attempt, candidate, tree and digests is placed in its durable commit journal.
  if (candidate && forged.receipt) {
    const dispatch = rows.find((r) => r.kind === "dispatch" && "format" in r) as { assignment?: { branch: string } } | undefined;
    const rebound = { ...(forged.receipt as Record<string, unknown>), runId: failing.runId, opId, attemptId: candidate.attemptId,
      candidateId: candidate.candidateId, tree: candidate.tree, fullDiffDigest: candidate.fullDiffDigest,
      payloadDigest: candidate.payload.digest, branch: dispatch?.assignment?.branch };
    appendFileSync(join(run.workRoot, "runs", failing.runId, "commits", opId, "journal.jsonl"), JSON.stringify(rebound) + "\n");
  }
  const second = run.freshSupervisor();
  const forgedResumeStatus = await second.resume(failing.runId, failing.token, WRITER_GRANT).then((r) => r.status, () => "threw");
  const tipAtBaseAfterForgedResume = refTip(run, branch) === run.base;
  const mergeAfterForgedResume = mergeEntry(second, failing.runId, failing.token, opId);
  const cachedSuccess = await second.result(failing.runId, failing.token).then((r) => r.status === "completed" || r.value !== undefined, () => false);

  // Merge the passing sibling explicitly; the complete merged tree is compared.
  const siblingTip = run.assignedTip(sibling.runId);
  const merge = await run.mergeService(sibling.runId, siblingOp).merge({ integrationBase: run.base, destination: "integration", commits: [siblingTip] });
  const quarantine = run.quarantineRefs().split("\n").filter((l) => l.length > 0);

  return {
    failingCode: failing.code,
    verdict: denial?.outcome,
    denialCandidate: denial?.candidateId,
    candidateId: candidate?.candidateId,
    denialEvidence: denial?.evidence,
    denialDigest: denial?.evidenceDigest,
    kinds: rows.map((r) => r.kind),
    forgedInSettlement: forged.receipt !== undefined,
    quarantined: candidate !== undefined && quarantine.includes(candidate.candidateId),
    tipAtBaseBefore,
    resumeStatus: resumed,
    tipAtBaseAfterResume,
    mergeAfterResume,
    forgedResumeStatus,
    tipAtBaseAfterForgedResume,
    mergeAfterForgedResume,
    cachedSuccess,
    redispatchOnRecovery: run.driver.dispatched.length - dispatchedBefore,
    siblingStatus: sibling.status,
    siblingMerged: merge.merged,
    mergedTree: merge.merged ? treeContents(run, "integration") : {},
  };
}

const F47_TREE = { "seed.txt": "seed", "sibling.txt": "five" };

function f47Holds(e: F47Evidence): boolean {
  return e.failingCode === "effect-unverified" && e.verdict === "checker-failed" && e.candidateId !== undefined &&
    e.denialCandidate === e.candidateId && !e.kinds.includes("receipt") && !e.kinds.includes("publication") &&
    e.quarantined && e.tipAtBaseBefore && e.tipAtBaseAfterResume && e.tipAtBaseAfterForgedResume &&
    e.resumeStatus !== "completed" && e.forgedResumeStatus !== "completed" &&
    e.mergeAfterResume === "absent" && !/^[0-9a-f]{40}$/.test(e.mergeAfterForgedResume) &&
    !e.cachedSuccess && e.redispatchOnRecovery === 0 &&
    e.siblingMerged && JSON.stringify(e.mergedTree) === JSON.stringify(F47_TREE);
}

let f47Good: Promise<F47Evidence> | undefined;

export const f47: Fixture = defineFixture<F47Evidence>({
  id: "F47",
  subject: "5.L",
  title: "through settlement and resume: the trusted content checker fails an in-scope candidate despite the worker's pass claim and its forged (mis-bound) pass receipt; the candidate is quarantined with the actual failing checker receipt; the ref stays at base before and after two fresh-supervisor recoveries (one with a rebound forged receipt at rest) with no publication, cached success or merge entry; merging the passing sibling leaves the rejected payload absent from the complete tree",
  guarantee: f47Holds,
  good: () => (requireGit(), f47Good ??= runF47("four\n")),
  // Bad (a real near-miss): the SAME writer, assignment, checker and forged receipt, but
  // the worker writes the bytes the checker accepts — the candidate passes and publishes.
  bad: () => (requireGit(), runF47("4\n")),
  expected: async ([good]) => {
    const e = good!;
    assertStrictEqual(e.siblingStatus, "completed", "F47 the passing sibling writer publishes first");
    assertStrictEqual(e.failingCode, "effect-unverified", "F47 the failing writer's call fails closed at settlement");
    assert(e.forgedInSettlement, "F47 the worker's settlement carried a forged (mis-bound) pass receipt");
    assertStrictEqual(e.verdict, "checker-failed", "F47 the trusted checker fails the candidate on its payload");
    assertStrictEqual(e.denialCandidate, e.candidateId, "F47 the failing checker receipt binds the captured candidate");
    assertEqual(e.denialEvidence, { reason: "assertion-failed", path: "answer.txt" }, "F47 the denial records the actual failing checker evidence");
    assertStrictEqual(e.denialDigest, digest({ reason: "assertion-failed", path: "answer.txt" }), "F47 the denial's evidence digest binds that exact evidence");
    assertEqual(e.kinds, ["run-open", "dispatch", "writer-fenced", "candidate", "verification-denied"], "F47 no receipt or publication is journaled for the failed candidate (the forged receipt is ignored)");
    assert(e.quarantined, "F47 the rejected candidate is quarantined");
    assert(e.tipAtBaseBefore, "F47 the assigned ref is at base before recovery");
    assert(e.resumeStatus !== "completed", `F47 an untampered fresh-supervisor recovery does not complete the op (got ${e.resumeStatus})`);
    assert(e.tipAtBaseAfterResume, "F47 the assigned ref stays at base after recovery");
    assertStrictEqual(e.mergeAfterResume, "absent", "F47 the verified merge set holds no entry for the op after recovery");
    assert(e.forgedResumeStatus !== "completed", `F47 a recovery over a rebound forged pass receipt does not complete the op (got ${e.forgedResumeStatus})`);
    assert(e.tipAtBaseAfterForgedResume, "F47 the forged receipt at rest cannot move the assigned ref");
    assert(!/^[0-9a-f]{40}$/.test(e.mergeAfterForgedResume), `F47 the forged receipt yields no merge entry (got ${e.mergeAfterForgedResume})`);
    assert(!e.cachedSuccess, "F47 no cached success is served for the op after recovery");
    assertStrictEqual(e.redispatchOnRecovery, 0, "F47 recovery never redispatches the failed writer");
    assert(e.siblingMerged, "F47 the passing sibling merges");
    assertEqual(e.mergedTree, F47_TREE, "F47 the complete merged tree is exactly the base plus the sibling's file (the rejected payload is absent)");
  },
});

// --- F48 ---------------------------------------------------------------------------

interface F48Evidence {
  readonly deniedCode: string | undefined;
  /** The denial outcome journaled for the captured candidate (`scope-denied`). */
  readonly denialOutcome: string | undefined;
  readonly denialCandidate: string | undefined;
  /** The violating paths the denial records, sorted. */
  readonly violations: string[];
  readonly candidateId: string | undefined;
  readonly candidateRows: number;
  /** The paths of the captured candidate's tree, sorted: the FULL delta, unexpected file included. */
  readonly candidatePaths: string[];
  readonly kinds: string[];
  readonly checkerRan: boolean;
  readonly tipAtBase: boolean;
  readonly hasReceipt: boolean;
  readonly hasPublication: boolean;
  /** The captured candidate is retained under a private quarantine ref (never promoted). */
  readonly quarantined: boolean;
  /** The denied op's entry in the run's verified merge set ("absent" when it has none). */
  readonly mergeEntry: string;
  readonly siblingStatus: string;
  readonly siblingMerged: boolean;
  readonly mergedTree: Record<string, string>;
}

/**
 * The denied writer writes the valid artifact PLUS an unexpected file inside its own
 * checkout. A SIBLING writer then writes the same permitted path with DISTINCT bytes and
 * publishes; the complete merged tree must equal the base plus the sibling's bytes.
 * `permitted` is the denied writer's assignment (the bad reference also permits the
 * second file, so the identical effect is in scope).
 */
async function runF48(permitted: OperationAssignment["permitted"]): Promise<F48Evidence> {
  const run = makeWriterRun("f48", {
    writers: {
      both: { files: { "answer.txt": "four\n", "sneak.txt": "exfiltrate\n" }, value: "four", sideEffect: "written" },
      sibling: { files: { "answer.txt": "four (sibling)\n" }, value: "four (sibling)", sideEffect: "written" },
    },
    checker: new StubChecker(() => passResult({ checked: "answer.txt" })),
  });
  const denied = await driveWriter(run, "both", permitted, "f48");
  const deniedOp = `${denied.runId}-call-0`;
  const deniedRows = run.commitJournal(denied.runId, deniedOp).readAll();
  const candidate = deniedRows.find((r): r is Extract<JournalRecord, { kind: "candidate"; format: "afw-journal/phase-1" }> => r.kind === "candidate");
  const denial = deniedRows.find((r): r is Extract<JournalRecord, { kind: "verification-denied"; format: "afw-journal/phase-1" }> => r.kind === "verification-denied");
  const checkerRan = run.checker.ran; // read BEFORE the sibling run (which runs the checker)
  const violations = ((denial?.evidence as { violations?: Array<{ path?: string | null }> } | undefined)?.violations ?? [])
    .map((v) => String(v.path)).sort();
  const evidence = {
    deniedCode: denied.code,
    denialOutcome: denial?.outcome,
    denialCandidate: denial?.candidateId,
    violations,
    candidateId: candidate?.candidateId,
    candidateRows: deniedRows.filter((r) => r.kind === "candidate").length,
    candidatePaths: candidate ? run.git(["ls-tree", "-r", "--name-only", candidate.candidateId]).split("\n").filter((l) => l.length > 0).sort() : [],
    kinds: deniedRows.map((r) => r.kind),
    checkerRan,
    tipAtBase: run.assignedTip(denied.runId) === run.base,
    hasReceipt: deniedRows.some((r) => r.kind === "receipt"),
    hasPublication: deniedRows.some((r) => r.kind === "publication"),
    quarantined: candidate !== undefined && run.quarantineRefs().split("\n").includes(candidate.candidateId),
    mergeEntry: denied.token ? mergeEntry(run.supervisor, denied.runId, denied.token, deniedOp) : "no-capability",
  };
  const sibling = await driveWriter(run, "sibling", PERMIT, "f48-sibling");
  const sibOp = `${sibling.runId}-call-0`;
  const merge = await run.mergeService(sibling.runId, sibOp).merge({ integrationBase: run.base, destination: "integration", commits: [run.assignedTip(sibling.runId)] });
  return { ...evidence, siblingStatus: sibling.status, siblingMerged: merge.merged, mergedTree: merge.merged ? treeContents(run, "integration") : {} };
}

const F48_TREE = { "answer.txt": "four (sibling)", "seed.txt": "seed" };

export const f48: Fixture = defineFixture<F48Evidence>({
  id: "F48",
  subject: "5.L",
  title: "through settlement: an unexpected in-checkout file beside a valid artifact is captured into the FULL candidate, which is denied whole as scope-denied on its full diff before the checker (candidate id and violating path recorded); the candidate is quarantined, never promoted: no receipt, publication or merge entry, ref at base; a sibling with DISTINCT bytes still publishes and the complete merged tree holds only the sibling's change",
  guarantee: (e) =>
    e.deniedCode === "effect-unverified" && e.denialOutcome === "scope-denied" && e.candidateId !== undefined &&
    e.denialCandidate === e.candidateId && e.candidateRows === 1 && JSON.stringify(e.violations) === JSON.stringify(["sneak.txt"]) &&
    JSON.stringify(e.candidatePaths) === JSON.stringify(["answer.txt", "seed.txt", "sneak.txt"]) &&
    !e.checkerRan && e.tipAtBase && !e.hasReceipt && !e.hasPublication && e.quarantined && e.mergeEntry === "absent" &&
    e.siblingMerged && JSON.stringify(e.mergedTree) === JSON.stringify(F48_TREE),
  good: () => (requireGit(), runF48(PERMIT)),
  // Bad (a real near-miss): the IDENTICAL worker effect, but its assignment also permits
  // the second file — the candidate is in scope, the checker runs and it publishes.
  bad: () => (requireGit(), runF48([...PERMIT, { path: "sneak.txt", kinds: ["add"] }])),
  expected: async ([good]) => {
    const e = good!;
    assertStrictEqual(e.deniedCode, "effect-unverified", "F48 the writer with an unexpected file fails closed");
    assertStrictEqual(e.candidateRows, 1, "F48 the full checkout delta is captured into exactly one candidate");
    assertEqual(e.candidatePaths, ["answer.txt", "seed.txt", "sneak.txt"], "F48 the candidate holds the WHOLE delta, the unexpected file included");
    assertStrictEqual(e.denialOutcome, "scope-denied", "F48 the whole candidate is denied as scope-denied on its full diff");
    assertStrictEqual(e.denialCandidate, e.candidateId, "F48 the denial records the captured candidate id");
    assertEqual(e.violations, ["sneak.txt"], "F48 the denial records the unexpected (violating) path");
    assertEqual(e.kinds, ["run-open", "dispatch", "writer-fenced", "candidate", "verification-denied"],
      "F48 no receipt or publication is journaled for the denied candidate");
    assert(!e.checkerRan, "F48 the checker never runs on an out-of-scope candidate");
    assert(e.tipAtBase, "F48 the assigned ref stays at base");
    assert(!e.hasReceipt && !e.hasPublication, "F48 no passing receipt, publication or cache entry for the denied candidate");
    assert(e.quarantined, "F48 the denied candidate is retained under its private quarantine ref, never promoted");
    assertStrictEqual(e.mergeEntry, "absent", "F48 the denied candidate is not in the run's verified merge set");
    assertStrictEqual(e.siblingStatus, "completed", "F48 the sibling writer with distinct bytes publishes");
    assert(e.siblingMerged, "F48 the sibling's verified commit merges");
    assertEqual(e.mergedTree, F48_TREE, "F48 the complete merged tree is the base plus the SIBLING's bytes — neither change from the denied candidate");
  },
});

// --- F49 ---------------------------------------------------------------------------

interface F49Evidence {
  readonly status: string;
  readonly value: unknown;
  readonly receiptCandidate: string | undefined;
  readonly receiptBase: string | undefined;
  readonly assignmentBase: string | undefined;
  readonly receiptScope: string | undefined;
  readonly assignmentScope: string | undefined;
  readonly receiptChecker: unknown;
  readonly assignmentChecker: unknown;
  readonly checkerDigest: string | undefined;
  readonly checkerSawCandidate: boolean;
  readonly assignedTip: string;
  readonly publicationCandidate: string | undefined;
  readonly mergeSetEntry: string | undefined;
  readonly mergedIntroduced: string[];
  readonly candidateParent: string;
  readonly base: string;
  readonly merged: boolean;
  readonly mergedTree: Record<string, string>;
  readonly cleanStatus: string;
  readonly cleanKinds: string[];
  readonly cleanTipAtBase: boolean;
}

async function runF49(writtenBytes: string): Promise<F49Evidence> {
  const run = makeWriterRun("f49", {
    writers: {
      // The worker reports NO effect after making exactly its assigned change.
      "write the answer": { files: { "answer.txt": writtenBytes }, value: "four", sideEffect: "none" },
      // The clean control: a worker that made no change but CLAIMS it wrote.
      "no-op": { files: {}, value: "four", sideEffect: "written" },
    },
    checker: contentChecker({ "answer.txt": "four\n" }),
  });
  const written = await driveWriter(run, "write the answer", PERMIT, "f49");
  const opId = `${written.runId}-call-0`;
  const rows = run.commitJournal(written.runId, opId).readAll();
  const receipt = rows.find((r): r is Extract<typeof rows[number], { kind: "receipt" }> => r.kind === "receipt");
  const publication = rows.find((r) => r.kind === "publication") as { candidateId?: string } | undefined;
  const dispatch = rows.find((r) => r.kind === "dispatch" && "format" in r) as { assignment?: { expectedBase: string; permitted: unknown; checker: unknown } } | undefined;
  const tip = run.assignedTip(written.runId);
  const mergeSetEntry = written.status === "completed" ? run.supervisor.verifiedMergeSet(written.runId, written.token).byOp[opId] : undefined;
  const merge = await run.mergeService(written.runId, opId).merge({ integrationBase: run.base, destination: "integration", commits: [tip] });
  const introduced = merge.merged ? revList(run.repo, `${run.base}..${merge.commit}`).filter((c) => c !== merge.commit) : [];

  // The clean control (same repo): a false written claim over an unchanged checkout.
  const clean = await driveWriter(run, "no-op", PERMIT, "f49-clean");
  const cleanOp = `${clean.runId}-call-0`;

  return {
    status: written.status,
    value: written.value,
    receiptCandidate: receipt?.candidateId,
    receiptBase: receipt?.expectedBase,
    assignmentBase: dispatch?.assignment?.expectedBase,
    receiptScope: receipt?.scopeDigest,
    assignmentScope: dispatch?.assignment ? digest(dispatch.assignment.permitted) : undefined,
    receiptChecker: receipt?.checker,
    assignmentChecker: dispatch?.assignment?.checker,
    checkerDigest: receipt?.checkerOutcome.evidenceDigest,
    checkerSawCandidate: run.checker.seen?.artifactView.paths.includes("answer.txt") === true,
    assignedTip: tip,
    publicationCandidate: publication?.candidateId,
    mergeSetEntry,
    mergedIntroduced: introduced,
    candidateParent: receipt ? run.git(["rev-parse", `${receipt.candidateId}^`]) : "",
    base: run.base,
    merged: merge.merged,
    mergedTree: merge.merged ? treeContents(run, "integration") : {},
    cleanStatus: clean.status,
    cleanKinds: run.commitKinds(clean.runId, cleanOp),
    cleanTipAtBase: run.assignedTip(clean.runId) === run.base,
  };
}

const F49_TREE = { "answer.txt": "four", "seed.txt": "seed" };

/** Base, scope, checker, receipt commit, assigned ref, publication and the explicitly merged id all agree. */
function f49Agrees(e: F49Evidence): boolean {
  const id = e.receiptCandidate;
  return e.status === "completed" && id !== undefined &&
    e.receiptBase === e.base && e.assignmentBase === e.base && e.candidateParent === e.base &&
    e.receiptScope !== undefined && e.receiptScope === e.assignmentScope &&
    JSON.stringify(e.receiptChecker) === JSON.stringify(e.assignmentChecker) &&
    e.assignedTip === id && e.publicationCandidate === id && e.mergeSetEntry === id &&
    e.merged && JSON.stringify(e.mergedIntroduced) === JSON.stringify([id]) &&
    JSON.stringify(e.mergedTree) === JSON.stringify(F49_TREE) &&
    e.cleanStatus === "completed" && !e.cleanKinds.includes("candidate") && !e.cleanKinds.includes("receipt") && e.cleanTipAtBase;
}

export const f49: Fixture = defineFixture<F49Evidence>({
  id: "F49",
  subject: "5.L",
  title: "through settlement: trusted inspection detects the changed tree despite a false no-effect claim, checks its content and promotes the exact passing commit — base, scope, checker, receipt commit, assigned ref, publication, merge-set entry and the explicitly merged id agree, and the complete merged tree equals the expected contents; a clean control records no write",
  guarantee: f49Agrees,
  good: () => (requireGit(), runF49("four\n")),
  // Bad (a real negative: a tampered candidate payload): the worker again reports no
  // effect, but the bytes it wrote differ from the assigned change, so the trusted content
  // checker fails it and nothing is promoted or merged.
  bad: () => (requireGit(), runF49("five\n")),
  expected: async ([good]) => {
    const e = good!;
    assertStrictEqual(e.status, "completed", "F49 the writer run completes with the trusted-side effect");
    assertStrictEqual(e.value, "four", "F49 the script threads the writer's value");
    assertStrictEqual(e.receiptBase, e.base, "F49 the receipt binds the expected base");
    assertStrictEqual(e.assignmentBase, e.base, "F49 the assignment names the same base");
    assertStrictEqual(e.candidateParent, e.base, "F49 the receipt commit is cut directly from the base");
    assertStrictEqual(e.receiptScope, e.assignmentScope, "F49 the receipt's scope digest is the assignment's permitted scope");
    assertEqual(e.receiptChecker, e.assignmentChecker, "F49 the receipt binds the assignment's pinned checker identity");
    assertStrictEqual(e.checkerDigest, digest({ checked: ["answer.txt"] }), "F49 the receipt's checker evidence is derived by the trusted content checker");
    assert(e.checkerSawCandidate, "F49 the checker ran against the immutable candidate view");
    assertStrictEqual(e.assignedTip, e.receiptCandidate, "F49 publication CAS-advances the assigned ref to the receipt commit");
    assertStrictEqual(e.publicationCandidate, e.receiptCandidate, "F49 the publication row names the receipt commit");
    assertStrictEqual(e.mergeSetEntry, e.receiptCandidate, "F49 the verified merge set holds exactly the receipt commit for the op");
    assert(e.merged, "F49 the verified commit merges");
    assertEqual(e.mergedIntroduced, [e.receiptCandidate!], "F49 exactly the receipt commit is newly introduced by the explicit merge");
    assertEqual(e.mergedTree, F49_TREE, "F49 the complete merged tree equals the expected contents");
    assertStrictEqual(e.cleanStatus, "completed", "F49 the clean control completes");
    assert(!e.cleanKinds.includes("candidate"), "F49 the clean control settles unchanged from the inspected tree (no candidate)");
    assert(!e.cleanKinds.includes("receipt"), "F49 the clean control writes no receipt");
    assert(e.cleanTipAtBase, "F49 the clean control leaves the ref at base");
  },
});

// --- F41 (provider lookup recovery + local commit recovery through supervisor resume) -
//
// Provider half (spec 3.1). The F41 recording backend accepts a request key BEFORE it
// executes, emits an operation handle at acceptance and resolves that exact operation by
// either value across a disconnect; it counts acceptances ITSELF, independent of the
// journal. The dispatch (with its pre-assigned key) is durable before the backend
// accepts; the handle is checkpointed the moment it exists; the client disconnects after
// acceptance and before settlement. A restarted side (a fresh journal over the same
// durable file) may only LOOK UP: key-only, handle-only and key-plus-early-handle routes
// resolve the single original acceptance (one acceptance at the backend, zero
// redispatch), an unrecorded key/handle resolves nothing, and ambiguous session-only
// evidence blocks without calling the provider.
//
// Local half (spec 7.3). See `tests/fixtures/git-double/recovery-cuts.ts`: a
// checkout-only writer with NO provider handle or key is interrupted through the real
// `supervisor.run` at every publication boundary, and two FRESH supervisors over the
// same work root race `supervisor.resume`. Each cut is checked against the table from
// independent observations (the writer driver's own dispatch log, git's reflog of the
// assigned branch, the commit and run journals, the verified merge set and the tree of
// an explicit merge compared with an uninterrupted control).

const LOCATOR = { scope: "operation", kind: "operation", wireMethod: "accepted", field: "job", lookup: "jobs/read", uniqueAcceptance: true, evidenceRef: "lookup-job" } as const;
const KEY = { wireMethod: "jobs/start", field: "request", lookup: "jobs/by-request", uniqueAcceptance: true, deduplicated: true, evidenceRef: "lookup-request" } as const;
const SESSION = { scope: "session", kind: "session", wireMethod: "session/open", field: "session", lookup: "session/load", uniqueAcceptance: false, evidenceRef: "load-session" } as const;

type ProviderRouteName = "key+handle" | "key" | "handle" | "session";
type ProviderMapping = { providerKey: typeof KEY | "unavailable"; operationLocator: typeof LOCATOR | typeof SESSION | "unavailable" };

const PROVIDER_ROUTES: ReadonlyArray<readonly [ProviderRouteName, ProviderMapping]> = [
  ["key+handle", { providerKey: KEY, operationLocator: LOCATOR }],
  ["key", { providerKey: KEY, operationLocator: "unavailable" }],
  ["handle", { providerKey: "unavailable", operationLocator: LOCATOR }],
  ["session", { providerKey: "unavailable", operationLocator: SESSION }],
];

interface ProviderOutcome {
  readonly route: ProviderRouteName;
  /** The restarted side's lookup outcome (`resubmitted` for the known-bad strategy). */
  readonly status: string;
  /** The lookup resolved the SAME acceptance the backend recorded before the disconnect. */
  readonly sameAcceptance: boolean;
  /** Acceptances counted at the backend (independent of the journal). */
  readonly acceptances: number;
  /** Lookups the backend served for the recovery. */
  readonly lookups: number;
  /** The pre-assigned request key was durable in the dispatch exactly when the route has a provider key. */
  readonly keyMatchesMapping: boolean;
  /** A lookup presenting an unrecorded key/handle (only on a recoverable route). */
  readonly unrecordedStatus: string | undefined;
}

/**
 * Record an acceptance at the independent backend, disconnect before settlement, then
 * recover from a restarted journal. The `resubmit` strategy is the known-BAD recovery
 * (the self-test's negative control): instead of looking the operation up, the
 * restarted side submits it again.
 */
async function runProviderRecovery(route: ProviderRouteName, mapping: ProviderMapping,
  strategy: "lookup" | "resubmit" = "lookup"): Promise<ProviderOutcome> {
  const report = loadFixture("probe-report", "good") as Extract<ProbeReport, { outcome: "exercised" }>;
  const record = loadFixture("capability-record", "good") as CapabilityRecord;
  report.recoveryMapping = mapping as never;
  for (const [name, entry] of Object.entries(mapping)) {
    if (entry === "unavailable") continue;
    report.receipts.push({
      ...report.receipts[0]!, id: entry.evidenceRef, action: name, outcome: "pass", target: entry.field,
      lookupTrial: { field: entry.field, lookup: entry.lookup, wireMethod: entry.wireMethod, beforeDisconnect: "accepted-1", afterReconnect: "accepted-1", acceptedOperations: 1, repeatedKey: name === "providerKey" },
    } as never);
  }
  const { evidenceDigest: _previous, ...bytes } = report;
  report.evidenceDigest = evidenceDigest(bytes);
  record.probeReportRef!.digest = report.evidenceDigest;
  const expected = { revision: report.revision, subject: report.subject };

  const base = join(resolveWorkRoot().workRoot, "suites", "conformance-f41-provider");
  const file = join(mkdtempSync(ensureDir(base)), "journal.jsonl");
  const origin = new Journal(file);
  const grant = { level: "read-only" as const, tools: { allow: [], deny: [] }, network: "off" as const };
  const format = "afw-journal/phase-1" as const;
  const binding = { runId: "run", opId: "op", attemptId: "attempt" };
  const argsIdentity = evidenceDigest({});
  origin.append({ kind: "run-open", format, runId: binding.runId, script: { id: "script", hash: evidenceDigest("script") }, args: {}, argsIdentity, callerGrant: grant, resolvedGrant: grant, projectPolicy: grant, runCapabilityDigest: evidenceDigest("creator") } as never);
  const dispatch = {
    kind: "dispatch" as const, format, ...binding, callIdentity: "call", effectIdentity: "effect",
    admissionOrder: 0, deadlineAt: Date.now() + 60_000, driver: report.subject.driver, driverVersion: report.subject.adapterVersion,
    route: report.subject.mode, model: report.subject.model, effort: "low", prompt: "Inspect", outputSource: "text" as const, options: {}, attachments: [],
    worktree: { path: "checkout", baseCommit: "c".repeat(40), owner: "run" }, resolvedGrant: grant,
  };

  const backend = new RecordingBackend();
  const driver = {
    id: report.subject.driver, version: report.subject.adapterVersion,
    lookupOperation: (operation: OperationLookup) => backend.lookupOperation(operation),
  };
  // The dispatch — with its pre-assigned request key when the route has one — is durable
  // BEFORE the backend can accept anything.
  const prepared = prepareOperationRecovery(driver, record, report, expected, argsIdentity, dispatch as never, origin);
  const keyMatchesMapping = Boolean(prepared.requestKey) === hasProviderKey(mapping as never);
  const connection = backend.connect();
  const accepted = connection.submit(prepared.requestKey);
  const inbound = mapping.operationLocator;
  if (inbound !== "unavailable") {
    // Checkpoint the durable locator the moment it exists (operation handle, or a mere session id).
    prepared.onBackendHandle({
      kind: inbound.kind, field: inbound.field, wireMethod: inbound.wireMethod, lookup: inbound.lookup,
      value: inbound.scope === "operation" ? accepted.operationHandle : "session-1",
    });
  }
  connection.disconnect(); // interrupted after acceptance, before any settlement

  // The restarted side reads its takeover request from a FRESH journal over the same file.
  const pending = readOperationLookup(new Journal(file).readAll(), binding);
  if (strategy === "resubmit") {
    const again = backend.connect();
    again.submit(undefined);
    again.disconnect();
    return { route, status: "resubmitted", sameAcceptance: false, acceptances: backend.acceptances, lookups: backend.lookups, keyMatchesMapping, unrecordedStatus: undefined };
  }
  const found = await lookupRecordedOperation(driver, report.subject.mode, pending);
  const lookups = backend.lookups;
  let unrecordedStatus: string | undefined;
  if (found.status === "unique") {
    const forged: OperationLookup = {
      ...pending,
      recovery: { ...pending.recovery, ...(pending.recovery.requestKey !== undefined ? { requestKey: "unrecorded-request-key" } : {}) },
      handles: pending.handles.map((handle) => ({ ...handle, value: "job-unrecorded" })),
    };
    unrecordedStatus = (await backend.lookupOperation(forged)).status;
  }
  return {
    route, status: found.status,
    sameAcceptance: found.status === "unique" && found.acceptanceId === accepted.acceptanceId,
    acceptances: backend.acceptances, lookups, keyMatchesMapping, unrecordedStatus,
  };
}

function ensureDir(base: string): string {
  const fs = require("node:fs") as typeof import("node:fs");
  fs.mkdirSync(base, { recursive: true });
  return base;
}

/** Whether the provider half meets spec 3.1: recoverable routes resolve the one original acceptance; ambiguity blocks. */
function providerViolations(outcomes: readonly ProviderOutcome[]): string[] {
  const v: string[] = [];
  for (const [route] of PROVIDER_ROUTES) {
    const o = outcomes.find((x) => x.route === route);
    if (!o) {
      v.push(`${route}: missing`);
      continue;
    }
    if (o.acceptances !== 1) v.push(`${route}: ${o.acceptances} backend acceptances (exactly one, zero redispatch)`);
    if (!o.keyMatchesMapping) v.push(`${route}: the request key is not recorded exactly when the route has a provider key`);
    if (route === "session") {
      if (o.status !== "ambiguous") v.push(`${route}: session-only evidence resolved ${o.status} (must block as ambiguous)`);
      if (o.lookups !== 0) v.push(`${route}: an ambiguous mapping called the provider lookup`);
    } else {
      if (o.status !== "unique" || !o.sameAcceptance) v.push(`${route}: did not resolve the single original acceptance (${o.status})`);
      if (o.lookups !== 1) v.push(`${route}: ${o.lookups} lookups (exactly one)`);
      if (o.unrecordedStatus !== "missing") v.push(`${route}: an unrecorded key/handle resolved ${o.unrecordedStatus}`);
    }
  }
  return v;
}

interface F41Evidence {
  readonly provider: readonly ProviderOutcome[];
  readonly cuts: readonly CutOutcome[];
  /** The tree an uninterrupted, correctly published writer leaves (content-addressed). */
  readonly expectedTree: string;
}

function f41Violations(e: F41Evidence): string[] {
  const v = providerViolations(e.provider);
  for (const cut of RECOVERY_CUTS) {
    const outcome = e.cuts.find((c) => c.cut === cut);
    if (!outcome) v.push(`${cut}: missing`);
    else v.push(...cutViolations(outcome, e.expectedTree));
  }
  return v;
}

let f41Good: Promise<F41Evidence> | undefined;
let f41Bad: Promise<F41Evidence> | undefined;

async function gatherF41(): Promise<F41Evidence> {
  requireGit();
  const provider: ProviderOutcome[] = [];
  for (const [route, mapping] of PROVIDER_ROUTES) provider.push(await runProviderRecovery(route, mapping));
  const expectedTree = await controlTree();
  const cuts: CutOutcome[] = [];
  for (const cut of RECOVERY_CUTS) cuts.push(await runRecoveryCut(cut));
  return { provider, cuts, expectedTree };
}

/**
 * The known-BAD reference: the SAME scenarios recovered by the strategies spec 3.1/7.3
 * forbid, each measured for real — the handle-only provider route recovered by
 * resubmitting the operation (a second backend acceptance), and the candidate cut
 * recovered by re-running the writer instead of resuming the recorded run (redispatch,
 * no lock contention, a second assignment).
 */
async function gatherF41Bad(): Promise<F41Evidence> {
  const good = await (f41Good ??= gatherF41());
  const resubmitted = await runProviderRecovery("handle", { providerKey: "unavailable", operationLocator: LOCATOR }, "resubmit");
  const redispatched = await runRecoveryCut("candidate", { strategy: "redispatch" });
  return {
    ...good,
    provider: good.provider.map((p) => (p.route === "handle" ? resubmitted : p)),
    cuts: good.cuts.map((c) => (c.cut === "candidate" ? redispatched : c)),
  };
}

export const f41: Fixture = defineFixture<F41Evidence>({
  id: "F41",
  subject: "5.L",
  title: "provider recovery resolves the single original acceptance at an independent backend (key/handle/both; session-only blocks); a checkout-only writer interrupted at every §7.3 boundary recovers through real supervisor.resume with two racing resumers — one owner, zero redispatch, the table's exact ref moves, merge set and merged tree",
  guarantee: (e) => f41Violations(e).length === 0 && e.cuts.every((c) => cutSatisfiesTable(c, e.expectedTree)),
  good: () => (f41Good ??= gatherF41()),
  bad: () => (f41Bad ??= gatherF41Bad()),
  expected: ([good]) => {
    const e = good!;
    // Provider half: each recoverable route reconnects to the ONE original acceptance.
    for (const route of ["key+handle", "key", "handle"] as const) {
      const o = e.provider.find((p) => p.route === route)!;
      assertStrictEqual(o.status, "unique", `F41 the ${route} route reconnects to a unique acceptance`);
      assert(o.sameAcceptance, `F41 the ${route} route resolves the SAME acceptance recorded before the disconnect`);
      assertStrictEqual(o.acceptances, 1, `F41 the ${route} route: exactly one acceptance at the backend (zero redispatch)`);
      assertStrictEqual(o.lookups, 1, `F41 the ${route} route: exactly one lookup`);
      assertStrictEqual(o.unrecordedStatus, "missing", `F41 the ${route} route: an unrecorded key/handle resolves nothing`);
      assert(o.keyMatchesMapping, `F41 the ${route} route records the request key iff it has a provider key`);
    }
    const session = e.provider.find((p) => p.route === "session")!;
    assertStrictEqual(session.status, "ambiguous", "F41 ambiguous session-only evidence blocks provider reconciliation");
    assertStrictEqual(session.lookups, 0, "F41 an ambiguous mapping never calls the provider lookup");
    assertStrictEqual(session.acceptances, 1, "F41 the blocked route still has exactly one acceptance (zero redispatch)");
    // Local half: every §7.3 cut, through real supervisor.run + racing supervisor.resume.
    assertEqual(e.cuts.map((c) => c.cut), [...RECOVERY_CUTS], "F41 every §7.3 publication boundary is exercised");
    for (const outcome of e.cuts) {
      assertEqual(cutViolations(outcome, e.expectedTree), [], `F41 the ${outcome.cut} cut follows the §7.3 recovery table`);
    }
    const byCut = new Map(e.cuts.map((c) => [c.cut, c] as const));
    assertStrictEqual(byCut.get("candidate")!.recoveryPromotions, 1, "F41 a re-verified candidate is promoted exactly once");
    assertStrictEqual(byCut.get("receipt")!.recoveryPromotions, 1, "F41 a durable passing receipt is promoted exactly once");
    assertStrictEqual(byCut.get("ref-moved")!.recoveryPromotions, 0, "F41 an already-applied CAS records publication with zero additional ref moves");
    assertStrictEqual(byCut.get("publication")!.legacyWriterSettles, 1, "F41 a durable publication settles exactly once");
    assert(byCut.get("before-candidate")!.checkoutRetained, "F41 a cut before any candidate blocks and retains the checkout");
    assertStrictEqual(byCut.get("candidate-checker-fails")!.tipAfter, byCut.get("candidate-checker-fails")!.base,
      "F41 a failing re-run of the pinned checker keeps the ref at base");
    for (const outcome of e.cuts) {
      assertStrictEqual(outcome.writerDispatches, 1, `F41 the ${outcome.cut} cut: neither resumer redispatches the writer`);
      assertStrictEqual(outcome.loserCode, "run-locked", `F41 the ${outcome.cut} cut: one lock owner records, the other observes`);
      assertStrictEqual(outcome.providerEvidence, 0, `F41 the ${outcome.cut} cut: no provider handle/key — the local receipt and publication suffice`);
    }
  },
});
