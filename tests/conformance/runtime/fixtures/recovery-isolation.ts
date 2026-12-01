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
// F45 exercises human decisions. F47/F48/F49 drive the REAL supervisor-owned commit
// service against the git test double: a failing checker, an unexpected in-checkout
// file, and a passing candidate derived by the trusted side despite a false no-effect
// claim — asserting the checker input, quarantine, cache/ref state and the exact
// published+merged tree. The real OS-enforcement witness runs in GATE-2/GATE-3.

import { join } from "node:path";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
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
import { makeSupervisor, tick, WRITE } from "../_support.ts";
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
  type CommitReceipt,
  type OperationAssignment,
} from "../../../fixtures/git-double/writer-run.ts";

function requireGit(): void {
  // git is a declared Phase-1 tool (AGENTS.md), present on the Windows runner and
  // Linux CI; a row that genuinely cannot run names its exact prerequisite rather
  // than fabricating a pass.
  assert(HAVE_GIT, "F41/F47-F49 require the git executable on PATH (a declared Phase-1 tool)");
}

// --- F45 (human decisions through the AUTHENTICATED watch receiver) ----------------
//
// `afw watch` reaches the supervisor over the authenticated IPC control channel: the
// interactive human identity is bound by the CONNECTION's trusted verifier (never
// supplied by the caller), and a connection with NO human verifier (a nonhuman
// capability holder) cannot settle a decision. This drives a real may-ask run to its
// pending question and answers it through that channel: the status card (read over the
// same channel) shows the pending item + revision; a wrong-run, nonhuman, stale or
// schema-invalid attempt leaves it pending; the bound human answer of the exact
// revision releases the call ONCE and is journaled with the durable human actor +
// revision; re-delivery of the recorded decision starts nothing new.

interface WatchEvidence {
  readonly opId: string;
  readonly revision: string;
  readonly cardHasPending: boolean;
  readonly wrongRunCode: string | undefined;
  readonly nonhumanCode: string | undefined;
  readonly stale: { status: string; code?: string };
  readonly invalidAnswer: { status: string; code?: string };
  readonly stillPending: boolean;
  readonly ok: { status: string; value?: unknown };
  readonly value: unknown;
  readonly repeat: { status: string; value?: unknown };
  readonly settleWithValue: number;
  readonly dispatched: number;
  readonly decisions: number;
  readonly decisionActor: string | undefined;
  readonly decisionRevision: string | undefined;
  readonly decisionOpId: string | undefined;
}

async function runWatch(): Promise<WatchEvidence> {
  const schema = { type: "object", properties: { choice: { type: "string" } }, required: ["choice"] };
  const fake = new FakeDriver({ responses: { q: { kind: "failure", failure: { code: "needs-input", message: "which path?", remediation: "answer", retriable: true } } } });
  const { supervisor, workRoot } = makeSupervisor("f45", { fake });
  const { runId, capabilityToken } = await supervisor.createDetachedRun(
    { script: `async function run(){ return await agent('q', { schema: ${JSON.stringify(schema)} }); }`, scriptId: "f45", args: null, driverId: "fake", interaction: "may-ask" },
    WRITE,
    { ceiling: WRITE, deliver: async () => {} },
  );
  for (let i = 0; i < 5000 && !supervisor.pendingItemOf(runId); i++) await tick();

  // The authenticated watch channel: a human connection whose trusted interactive
  // adapter binds the human to the decision, and a nonhuman connection that attests the
  // host ceiling but verifies NO human (so it can never settle a decision).
  const server = new SupervisorIpcServer(supervisor, WRITE);
  const ipc = createInProcessServer({ authenticate: server.authenticator() });
  await server.listen(ipc);
  const humanSession = {
    currentGrant: () => ({ grant: WRITE, expiresAt: Date.now() + 1_000_000 }),
    verifyHuman: () => ({ identity: "ada", expiresAt: Date.now() + 1_000_000 }),
  };
  const nonhumanSession = { currentGrant: () => ({ grant: WRITE, expiresAt: Date.now() + 1_000_000 }) };
  const human = ipc.openClient({ session: humanSession });
  const nonhumanClient = ipc.openClient({ session: nonhumanSession });
  await human.connect();
  await nonhumanClient.connect();

  // The status card over the SAME authenticated channel shows the pending item + revision.
  const statusReply = await human.request({ protocol: "afw-ipc/1", id: "s1", op: "status", params: { runId } }, { runCapability: capabilityToken });
  const card = statusReply.result as { pendingItem?: { opId?: string; revision?: string } };
  const opId = card.pendingItem?.opId ?? "";
  const revision = card.pendingItem?.revision ?? "";

  // The human identity is bound by the connection's trusted verifier (verifyHuman),
  // NOT by a request-level evidence string — so the presentation carries only the
  // owner capability (a long out-of-band token), never a short self-asserted identity.
  const answer = (
    id: string,
    over: { runId?: string; revision?: string; answer?: unknown },
    client = human,
    present: { runCapability?: string; humanEvidence?: string } = { runCapability: capabilityToken },
  ) =>
    client.request(
      { protocol: "afw-ipc/1", id, op: "answer", params: { runId: over.runId ?? runId, opId, revision: over.revision ?? revision, answer: over.answer ?? { choice: "left" } } },
      present,
    );

  // wrong-run: the presented capability does not authorize run-9999 -> unauthorized.
  const wrongRun = await answer("a-wrong", { runId: "run-9999" });
  // nonhuman: a connection that verifies no human cannot settle -> human-evidence-required.
  const nonhuman = await answer("a-nonhuman", {}, nonhumanClient, { runCapability: capabilityToken });
  // stale revision / schema-invalid answer -> refused, leaving the item pending.
  const stale = await answer("a-stale", { revision: "stale-rev" });
  const invalid = await answer("a-invalid", { answer: { choice: 42 } });
  const stillPending = supervisor.pendingItemOf(runId) !== undefined;

  // The bound human answer of the exact revision releases the call exactly once.
  const ok = await answer("a-ok", {});
  const result = await supervisor.result(runId, capabilityToken, { wait: true });
  const repeat = await answer("a-repeat", {}); // re-delivery of the recorded decision is idempotent

  await human.close();
  await nonhumanClient.close();
  await ipc.close();

  const records = journalOf(workRoot, runId);
  const decisionsFile = join(workRoot, "runs", runId, "decisions.jsonl");
  const decisionLines = existsSync(decisionsFile)
    ? readFileSync(decisionsFile, "utf8").split("\n").filter((l) => l.includes("human-decision"))
      .map((l) => JSON.parse(l) as { approval?: { kind?: string; humanIdentity?: string; revision?: string; opId?: string } })
    : [];
  const decided = decisionLines.find((r) => r.approval?.kind === "decision")?.approval;

  const okR = ok.result as { status?: string; value?: unknown };
  const repeatR = repeat.result as { status?: string; value?: unknown };
  const staleR = stale.result as { status?: string; code?: string };
  const invalidR = invalid.result as { status?: string; code?: string };

  return {
    opId, revision,
    cardHasPending: card.pendingItem?.opId !== undefined && card.pendingItem.opId === opId,
    wrongRunCode: wrongRun.ok ? undefined : wrongRun.error?.code,
    nonhumanCode: nonhuman.ok ? undefined : nonhuman.error?.code,
    stale: { status: staleR.status ?? "answered", ...(staleR.code ? { code: staleR.code } : {}) },
    invalidAnswer: { status: invalidR.status ?? "answered", ...(invalidR.code ? { code: invalidR.code } : {}) },
    stillPending,
    ok: { status: okR.status ?? "refused", value: okR.value },
    value: result.value,
    repeat: { status: repeatR.status ?? "refused", value: repeatR.value },
    settleWithValue: records.filter((r) => r.kind === "settle" && (r as { value?: unknown }).value !== undefined).length,
    dispatched: records.filter((r) => r.kind === "dispatch").length,
    decisions: decisionLines.length,
    decisionActor: decided?.humanIdentity,
    decisionRevision: decided?.revision,
    decisionOpId: decided?.opId,
  };
}

export const f45: Fixture = defineFixture<{ status: string; code?: string | undefined; stillPending: boolean }>({
  id: "F45",
  subject: "5.L",
  title: "a may-ask gated call: the AUTHENTICATED watch receiver refuses a stale/wrong-run/nonhuman/invalid answer (leaving it pending) and releases the call ONCE for the connection-bound human decision of the exact revision; the decision is journaled with the durable actor + revision",
  guarantee: (e) => e.status === "refused" && e.code === "stale-revision" && e.stillPending,
  // A stale-revision answer through the authenticated watch receiver is refused and leaves it pending.
  good: async () => {
    const w = await runWatch();
    return { status: w.stale.status, code: w.stale.code, stillPending: w.stillPending };
  },
  // Bad: the correct answer is accepted (not a refusal) — the negative control.
  bad: async () => {
    const w = await runWatch();
    return { status: w.ok.status, code: undefined, stillPending: false };
  },
  expected: async () => {
    const w = await runWatch();
    assert(w.cardHasPending, "F45 the status card (over the authenticated channel) shows the pending item before any decision");
    assertStrictEqual(w.wrongRunCode, "unauthorized", "F45 a wrong-run answer (capability does not authorize that run) is unauthorized");
    assertStrictEqual(w.nonhumanCode, "human-evidence-required", "F45 a nonhuman capability holder (no connection-bound human) cannot settle a decision");
    assertEqual(w.stale, { status: "refused", code: "stale-revision" }, "F45 a stale-revision answer is refused");
    assertEqual(w.invalidAnswer, { status: "refused", code: "invalid-answer" }, "F45 an answer failing the step schema is refused");
    assert(w.stillPending, "F45 the item stays pending after every refused attempt");
    assertEqual(w.ok, { status: "answered", value: { choice: "left" } }, "F45 the connection-bound answer of the exact revision continues with the validated value");
    assertEqual(w.value, { choice: "left" }, "F45 the run completes with the answered value");
    assertStrictEqual(w.settleWithValue, 1, "F45 exactly one settlement with a value (the call releases once)");
    assertStrictEqual(w.dispatched, 1, "F45 the question dispatched exactly once (the answer re-dispatches nothing)");
    assertEqual(w.repeat, { status: "answered", value: { choice: "left" } }, "F45 re-delivering the recorded decision starts nothing new");
    assertStrictEqual(w.decisions, 2, "F45 exactly the pending item + the one decision are journaled (no refused attempt journals a decision)");
    // The journaled decision binds the DURABLE human actor, the exact revision and the op.
    assertStrictEqual(w.decisionActor, "ada", "F45 the journaled decision records the connection-verified human actor");
    assertStrictEqual(w.decisionRevision, w.revision, "F45 the journaled decision records the exact answered revision");
    assertStrictEqual(w.decisionOpId, w.opId, "F45 the journaled decision binds the exact pending operation");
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
// file denies the whole candidate before the checker, while a valid sibling still
// merges; F49 proves trusted inspection overrides a false no-effect claim and publishes
// the exact verified commit.

const PERMIT: OperationAssignment["permitted"] = [{ path: "answer.txt", kinds: ["add"] }];

/** A forged pass receipt the trusted side never issued (built from the real candidate row). */
function forgedReceiptOf(run: ReturnType<typeof makeWriterRun>, runId: string, opId: string): CommitReceipt {
  const rows = run.commitJournal(runId, opId).readAll();
  const candidate = rows.find((r): r is Extract<JournalRecord, { kind: "candidate"; format: "afw-journal/phase-1" }> => r.kind === "candidate");
  const dispatch = rows.find((r): r is Extract<JournalRecord, { kind: "dispatch"; format: "afw-journal/phase-1" }> => r.kind === "dispatch" && "assignment" in r);
  const a = dispatch?.assignment;
  if (!candidate || !a) throw new Error("F47 expected a captured candidate to forge against");
  return {
    runId: a.runId, opId: a.opId, attemptId: a.attemptId, branch: a.branch,
    candidateId: candidate.candidateId, tree: candidate.tree, expectedBase: a.expectedBase,
    scopeDigest: digest(a.permitted), fullDiffDigest: candidate.fullDiffDigest, payloadDigest: candidate.payload.digest,
    checker: a.checker, checkerOutcome: { outcome: "pass", exitCode: 0, evidence: {}, evidenceDigest: digest({}) },
  } as CommitReceipt;
}

interface F47Evidence {
  readonly verdict: string;
  readonly forgedPublished: boolean;
  readonly tipAtBase: boolean;
  readonly hasReceipt: boolean;
  readonly denialDigest: string | undefined;
}

async function runF47(checkerPasses: boolean): Promise<F47Evidence> {
  const run = makeWriterRun("f47", {
    writers: { write: { files: { "answer.txt": "four\n" }, value: "four", sideEffect: "written" } },
    checker: checkerPasses ? new StubChecker(() => passResult({ checked: "answer.txt" }))
      : new StubChecker(() => failResult(1, { reason: "assertion-failed" })),
  });
  // The worker CLAIMS a written pass; the trusted-side checker is the authority.
  const completed = await run.supervisor.run(
    { script: writeScript("write", PERMIT), scriptId: "f47", args: null, driverId: "writer", callerGrant: WRITER_GRANT },
    WRITER_GRANT,
  ).then(() => true).catch(() => false);
  const runId = run.runIds()[0]!;
  const opId = `${runId}-call-0`;
  const records = run.commitJournal(runId, opId).readAll();
  const kinds = records.map((r) => r.kind);
  const denial = records.find((r): r is Extract<JournalRecord, { kind: "verification-denied"; format: "afw-journal/phase-1" }> => r.kind === "verification-denied");
  const verdict = denial ? denial.outcome : (completed ? "pass" : "none");
  // A forged receipt the trusted side never issued cannot publish (ref stays at base).
  let forgedPublished = false;
  if (kinds.includes("candidate")) {
    forgedPublished = (await run.mergeService(runId, opId).publish(forgedReceiptOf(run, runId, opId))).published;
  }
  return {
    verdict,
    forgedPublished,
    tipAtBase: run.assignedTip(runId) === run.base,
    hasReceipt: kinds.includes("receipt"),
    denialDigest: denial?.evidenceDigest,
  };
}

export const f47: Fixture = defineFixture<F47Evidence>({
  id: "F47",
  subject: "5.L",
  title: "through settlement: a failing checker (despite a worker pass claim) issues no receipt; the ref stays at base; a forged pass receipt is refused",
  guarantee: (e) => e.verdict === "checker-failed" && !e.forgedPublished && e.tipAtBase && !e.hasReceipt,
  good: () => (requireGit(), runF47(false)),
  // Bad: a passing checker on an in-scope candidate is NOT checker-failed.
  bad: () => (requireGit(), runF47(true)),
  expected: async () => {
    requireGit();
    const e = await runF47(false);
    assertStrictEqual(e.verdict, "checker-failed", "F47 a failing checker denies the candidate at settlement");
    assert(!e.hasReceipt, "F47 no receipt is issued for a failing checker");
    assertStrictEqual(e.tipAtBase, true, "F47 the assigned ref stays at base");
    assertStrictEqual(e.denialDigest, digest({ reason: "assertion-failed" }), "F47 the denial records the real failing checker evidence");
    assertStrictEqual(e.forgedPublished, false, "F47 a forged pass receipt the trusted side never issued cannot publish");
  },
});

interface F48Evidence {
  readonly deniedThrew: boolean;
  readonly captureState: string;
  readonly checkerRan: boolean;
  readonly tipAtBase: boolean;
  readonly hasReceipt: boolean;
  readonly quarantine: string;
  readonly siblingMerged: boolean;
  readonly mergedAnswer: string;
  readonly mergedHasSneak: boolean;
}

async function runF48(): Promise<F48Evidence> {
  const run = makeWriterRun("f48", {
    writers: {
      both: { files: { "answer.txt": "four\n", "sneak.txt": "exfiltrate\n" }, value: "four", sideEffect: "written" },
      "answer-only": { files: { "answer.txt": "four\n" }, value: "four", sideEffect: "written" },
    },
  });
  // The denied writer: a valid artifact PLUS an unexpected in-checkout file.
  const deniedThrew = await run.supervisor.run(
    { script: writeScript("both", PERMIT), scriptId: "f48", args: null, driverId: "writer", callerGrant: WRITER_GRANT },
    WRITER_GRANT,
  ).then(() => false).catch(() => true);
  const deniedRun = run.runIds()[0]!;
  const deniedOp = `${deniedRun}-call-0`;
  const deniedRows = run.commitJournal(deniedRun, deniedOp).readAll();
  const deniedSettle = deniedRows.find((r): r is Extract<typeof deniedRows[number], { kind: "settle" }> => r.kind === "settle");
  const captureState = deniedSettle?.failure?.code ?? (deniedThrew ? "threw" : "ok");
  const checkerRan = run.checker.ran; // read BEFORE the sibling run (which runs the checker)
  const tipAtBase = run.assignedTip(deniedRun) === run.base;
  const hasReceipt = deniedRows.some((r) => r.kind === "receipt");
  const quarantine = run.quarantineRefs();

  // A valid sibling writer publishes; the explicit merge contains its change, not the denied one.
  const sibling = await run.supervisor.run(
    { script: writeScript("answer-only", PERMIT), scriptId: "f48", args: null, driverId: "writer", callerGrant: WRITER_GRANT },
    WRITER_GRANT,
  );
  const sibOp = `${sibling.runId}-call-0`;
  const sibTip = run.assignedTip(sibling.runId);
  const merge = await run.mergeService(sibling.runId, sibOp).merge({ integrationBase: run.base, destination: "integration", commits: [sibTip] });
  const mergedHasSneak = merge.merged
    ? !!git(run.repo, ["ls-tree", "-r", "--name-only", "integration"]).split("\n").find((l) => l.trim() === "sneak.txt")
    : false;
  return {
    deniedThrew, captureState, checkerRan, tipAtBase, hasReceipt, quarantine,
    siblingMerged: merge.merged,
    mergedAnswer: merge.merged ? show(run.repo, "integration:answer.txt") : "",
    mergedHasSneak,
  };
}

export const f48: Fixture = defineFixture<F48Evidence>({
  id: "F48",
  subject: "5.L",
  title: "through settlement: an unexpected in-checkout file beside a valid artifact denies the whole candidate (scope-denied) before the checker; no quarantine, ref at base; a valid sibling still merges",
  guarantee: (e) =>
    e.captureState === "scope-denied" && !e.checkerRan && e.tipAtBase && !e.hasReceipt &&
    e.quarantine === "" && e.siblingMerged && e.mergedAnswer === "four" && !e.mergedHasSneak,
  good: () => (requireGit(), runF48()),
  // Bad: pretend the checker ran on the denied candidate — the guarantee rejects it.
  bad: async () => {
    requireGit();
    return { ...(await runF48()), checkerRan: true };
  },
  expected: async () => {
    requireGit();
    const e = await runF48();
    assert(e.deniedThrew, "F48 the writer with an unexpected file fails closed");
    assertStrictEqual(e.captureState, "scope-denied", "F48 the whole candidate is scope-denied on its full diff before the checker");
    assert(!e.checkerRan, "F48 the checker never runs on an out-of-scope candidate");
    assertStrictEqual(e.tipAtBase, true, "F48 the assigned ref stays at base");
    assert(!e.hasReceipt, "F48 no passing receipt or cache entry for the denied candidate");
    assertStrictEqual(e.quarantine, "", "F48 no quarantine ref is retained for a scope-denied candidate");
    assert(e.siblingMerged, "F48 a valid sibling writer still publishes and merges");
    assertStrictEqual(e.mergedAnswer, "four", "F48 the merged tree contains the valid sibling's change");
    assert(!e.mergedHasSneak, "F48 the merged tree contains neither change from the denied candidate");
  },
});

interface F49Evidence {
  readonly status: string;
  readonly value: unknown;
  readonly checkerDigest: string | undefined;
  readonly checkerSawCandidate: boolean;
  readonly tipIsCandidate: boolean;
  readonly merged: boolean;
  readonly mergedAnswer: string;
  readonly mergedSeed: string;
  readonly introducedExact: boolean;
  readonly cleanUnchanged: boolean;
  readonly cleanHasReceipt: boolean;
  readonly cleanTipAtBase: boolean;
}

async function runF49(): Promise<F49Evidence> {
  const run = makeWriterRun("f49", {
    writers: {
      // The worker reports NO effect after making exactly its assigned change.
      "write the answer": { files: { "answer.txt": "four\n" }, value: "four", sideEffect: "none" },
      // The clean control: a worker that made no change but CLAIMS it wrote.
      "no-op": { files: {}, value: "four", sideEffect: "written" },
    },
  });
  const result = await run.supervisor.run(
    { script: writeScript("write the answer", PERMIT), scriptId: "f49", args: null, driverId: "writer", callerGrant: WRITER_GRANT },
    WRITER_GRANT,
  );
  const opId = `${result.runId}-call-0`;
  const rows = run.commitJournal(result.runId, opId).readAll();
  const receipt = rows.find((r): r is Extract<typeof rows[number], { kind: "receipt" }> => r.kind === "receipt");
  const tip = run.assignedTip(result.runId);
  const merge = await run.mergeService(result.runId, opId).merge({ integrationBase: run.base, destination: "integration", commits: [tip] });
  const introduced = merge.merged ? revList(run.repo, `${run.base}..${merge.commit}`).filter((c) => c !== merge.commit) : [];

  // The clean control (same repo): a false written claim over an unchanged checkout.
  const clean = await run.supervisor.run(
    { script: writeScript("no-op", PERMIT), scriptId: "f49", args: null, driverId: "writer", callerGrant: WRITER_GRANT },
    WRITER_GRANT,
  );
  const cleanOp = `${clean.runId}-call-0`;
  const cleanRows = run.commitJournal(clean.runId, cleanOp).readAll();

  return {
    status: result.status,
    value: result.value,
    checkerDigest: receipt?.checkerOutcome.evidenceDigest,
    checkerSawCandidate: run.checker.seen?.artifactView !== undefined,
    tipIsCandidate: tip === receipt?.candidateId,
    merged: merge.merged,
    mergedAnswer: merge.merged ? show(run.repo, "integration:answer.txt") : "",
    mergedSeed: merge.merged ? show(run.repo, "integration:seed.txt") : "",
    introducedExact: merge.merged && JSON.stringify(introduced) === JSON.stringify([tip]),
    cleanUnchanged: clean.status === "completed" && !cleanRows.some((r) => r.kind === "candidate"),
    cleanHasReceipt: cleanRows.some((r) => r.kind === "receipt"),
    cleanTipAtBase: run.assignedTip(clean.runId) === run.base,
  };
}

export const f49: Fixture = defineFixture<F49Evidence>({
  id: "F49",
  subject: "5.L",
  title: "through settlement: trusted inspection detects the changed tree despite a false no-effect claim, checks it and promotes the exact verified commit; a clean control records no write",
  guarantee: (e) =>
    e.status === "completed" && e.tipIsCandidate && e.merged && e.introducedExact &&
    e.mergedAnswer === "four" && e.mergedSeed === "seed" &&
    e.cleanUnchanged && !e.cleanHasReceipt && e.cleanTipAtBase,
  good: () => (requireGit(), runF49()),
  // Bad: claim the merge introduced more than the verified commit — rejected.
  bad: async () => {
    requireGit();
    return { ...(await runF49()), introducedExact: false };
  },
  expected: async () => {
    requireGit();
    const e = await runF49();
    assertStrictEqual(e.status, "completed", "F49 the writer run completes with the trusted-side effect");
    assertStrictEqual(e.value, "four", "F49 the script threads the writer's value");
    assertStrictEqual(e.checkerDigest, digest({ checked: "answer.txt" }), "F49 the receipt's checker evidence is derived by the trusted side");
    assert(e.checkerSawCandidate, "F49 the checker ran against the immutable candidate view");
    assert(e.tipIsCandidate, "F49 publication CAS-advances the ref to the verified commit");
    assert(e.merged, "F49 the verified commit merges");
    assertStrictEqual(e.mergedAnswer, "four", "F49 the merged tree contains exactly the verified change");
    assertStrictEqual(e.mergedSeed, "seed", "F49 the base file is unchanged in the merge");
    assert(e.introducedExact, "F49 exactly the one verified commit is newly introduced");
    assert(e.cleanUnchanged, "F49 the clean control settles unchanged from the inspected tree (no candidate)");
    assert(!e.cleanHasReceipt, "F49 the clean control writes no receipt");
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
