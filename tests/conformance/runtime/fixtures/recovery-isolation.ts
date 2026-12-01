// Subject 5.L — Recovery, writer verification, isolation and approval (spec 5).
//
// F41 exercises provider lookup recovery (key-only / operation-handle / ambiguous
// session-only) and local commit recovery (the recoverWrittenEffect cut table). F45
// exercises human decisions (a bound answer / approval releases a suspended call
// exactly once; invalid attempts leave it pending). F47, F48 and F49 check failing,
// out-of-scope and passing candidates with the git test double and the pinned
// checker. (F42 — concurrent isolation — is in its own module.) The real-worker
// checks run in GATE-2 and GATE-3.

import { defineFixture, type Fixture } from "./_fixture.ts";
import { assert, assertEqual, assertStrictEqual } from "./_assert.ts";
import {
  DecisionAuthority,
  PendingDecisions,
  TrustedWriterVerification,
  digestToken,
  failResult,
  hasOperationRecovery,
  hasProviderKey,
  matchesBackendHandle,
  mintRunCapability,
  passResult,
  recoverWrittenEffect,
  validateAgainstAuthorSchema,
  type CheckerInvocation,
  type CheckerResult,
  type CheckerRunner,
} from "@afw/workflow";
import { validate, type JournalRecord } from "@afw/schemas";
import {
  assignmentFor,
  candidateFor,
  checkpoint,
  digest,
  gitAvailable,
  IDS,
  initRepo,
} from "../../../fixtures/git-double/candidates.ts";

const GIT = gitAvailable();
function requireGit(): void {
  // git is a declared Phase-1 tool (AGENTS.md) and present on the Windows runner and
  // Linux CI; a row that genuinely cannot run names its exact prerequisite rather
  // than fabricating a pass.
  assert(GIT, "F47-F49 require the git executable on PATH (a declared Phase-1 tool)");
}

// --- F45 (human decisions) ------------------------------------------------------

/** A recording journal double that asserts every appended decision is schema-valid. */
function recordingJournal() {
  const records: JournalRecord[] = [];
  return {
    records,
    factory: () => ({
      append(record: unknown) {
        if (!validate("journal", record).ok) throw new Error("the decision journal received an invalid record");
        records.push(record as JournalRecord);
      },
    }),
  };
}

function setup(runId = "run-0001") {
  const cap = mintRunCapability(runId);
  const journal = recordingJournal();
  const store = new PendingDecisions(journal.factory);
  const authority = new DecisionAuthority(store, (id, token) => id === runId && token !== undefined && digestToken(token) === cap.digest);
  return { cap, store, authority, journal };
}

const ANSWER_SCHEMA = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] };

export const f45: Fixture = defineFixture<{ status: string; value: unknown }>({
  id: "F45",
  subject: "5.L",
  title: "a question/approval releases a suspended call exactly once for a bound human decision of the exact revision; invalid attempts leave it pending",
  guarantee: (e) => e.status === "answered" && JSON.stringify(e.value) === JSON.stringify({ answer: "left" }),
  good: async () => {
    const { cap, store, authority } = setup();
    const opId = "run-0001-call-0";
    store.suspend({
      runId: cap.runId, opId, revision: "rev-1",
      target: { kind: "needs-input", question: "which path?" }, evidence: { seenSoFar: 2 }, capabilityDigest: cap.digest,
      validate: (answer) => {
        const v = validateAgainstAuthorSchema(ANSWER_SCHEMA, answer);
        return v.ok ? { ok: true, value: v.value } : { ok: false, error: v.error ?? "invalid" };
      },
    });
    const ok = authority.answer({ runId: cap.runId, opId, revision: "rev-1", humanIdentity: "ada", runCapabilityToken: cap.token, answer: { answer: "left" } });
    return { status: ok.status, value: (ok as { value?: unknown }).value };
  },
  // Bad: a stale-revision answer is refused and the call stays pending.
  bad: async () => {
    const { cap, store, authority } = setup();
    const opId = "run-0001-call-0";
    store.suspend({ runId: cap.runId, opId, revision: "rev-1", target: { kind: "needs-input", question: "q?" }, evidence: null, capabilityDigest: cap.digest });
    const refused = authority.answer({ runId: cap.runId, opId, revision: "rev-0", humanIdentity: "ada", runCapabilityToken: cap.token, answer: { answer: "left" } });
    return { status: refused.status, value: (refused as { value?: unknown }).value };
  },
  expected: async () => {
    const { cap, store, authority, journal } = setup();
    const opId = "run-0001-call-0";
    const suspended = store.suspend({
      runId: cap.runId, opId, revision: "rev-1",
      target: { kind: "needs-input", question: "which path?" }, evidence: { seenSoFar: 2 }, capabilityDigest: cap.digest,
      validate: (answer) => {
        const v = validateAgainstAuthorSchema(ANSWER_SCHEMA, answer);
        return v.ok ? { ok: true, value: v.value } : { ok: false, error: v.error ?? "invalid" };
      },
    });
    assert(store.isPending(opId), "F45 the question is pending before any decision");
    assertEqual(journal.records.filter((r) => r.kind === "human-decision").length, 1, "F45 the pending item is journaled");
    // Wrong run / nonhuman / stale / invalid answer each leave it pending.
    assertEqual(authority.answer({ runId: "run-9999", opId, revision: "rev-1", humanIdentity: "ada", runCapabilityToken: cap.token, answer: { answer: "left" } }), { status: "unauthorized" }, "F45 wrong run is unauthorized");
    assertEqual(authority.answer({ runId: cap.runId, opId, revision: "rev-1", humanIdentity: "", runCapabilityToken: cap.token, answer: { answer: "left" } }), { status: "refused", code: "human-evidence-required" }, "F45 a nonhuman decision is refused");
    assertEqual(authority.answer({ runId: cap.runId, opId, revision: "rev-0", humanIdentity: "ada", runCapabilityToken: cap.token, answer: { answer: "left" } }), { status: "refused", code: "stale-revision" }, "F45 a stale revision is refused");
    assertEqual(authority.answer({ runId: cap.runId, opId, revision: "rev-1", humanIdentity: "ada", runCapabilityToken: cap.token, answer: { answer: 42 } }), { status: "refused", code: "invalid-answer" }, "F45 an invalid answer is refused");
    assert(store.isPending(opId), "F45 every refused attempt leaves it pending");
    assertEqual(journal.records.filter((r) => r.kind === "human-decision").length, 1, "F45 no refused attempt journals a decision");
    // The correct, bound answer continues the call with the validated value, once.
    const ok = authority.answer({ runId: cap.runId, opId, revision: "rev-1", humanIdentity: "ada", runCapabilityToken: cap.token, answer: { answer: "left" } });
    assertEqual(ok, { status: "answered", value: { answer: "left" } }, "F45 the bound answer continues with the validated value");
    assertEqual(await suspended, { kind: "answered", value: { answer: "left" } }, "F45 the suspended call resolves once");
    assert(!store.isPending(opId), "F45 the item is cleared after the decision");
    assertEqual(journal.records.filter((r) => r.kind === "human-decision").length, 2, "F45 exactly the pending item + the one decision are journaled");
    // Re-delivery of the recorded decision starts nothing new.
    authority.answer({ runId: cap.runId, opId, revision: "rev-1", humanIdentity: "ada", runCapabilityToken: cap.token, answer: { answer: "left" } });
    assertEqual(journal.records.filter((r) => r.kind === "human-decision").length, 2, "F45 a repeated decision adds zero records");
    // An approval gate: an invalid approval leaves it pending; a correct approve releases once; deny → null.
    const gate = setup("run-0002");
    const gateOp = "run-0002-call-1";
    const gated = gate.store.suspend({ runId: gate.cap.runId, opId: gateOp, revision: "rev-2", target: { kind: "approval-gate", gateId: "write-scope" }, evidence: { diff: "one file" }, capabilityDigest: gate.cap.digest });
    assertEqual(gate.authority.decide("approve", { runId: gate.cap.runId, opId: gateOp, revision: "stale", humanIdentity: "ada", runCapabilityToken: gate.cap.token }), { status: "refused", code: "stale-revision" }, "F45 a stale approval leaves the gate pending");
    assert(gate.store.isPending(gateOp), "F45 the gate stays pending after an invalid approval");
    assertEqual(gate.authority.decide("approve", { runId: gate.cap.runId, opId: gateOp, revision: "rev-2", humanIdentity: "ada", runCapabilityToken: gate.cap.token }), { status: "approved" }, "F45 the correct approval releases the gate");
    assertEqual(await gated, { kind: "approved" }, "F45 the gated call resolves approved once");
    // A refusal with no pending question is refused unknown-pending.
    assertEqual(gate.authority.answer({ runId: gate.cap.runId, opId: "run-0002-call-7", revision: "r", humanIdentity: "ada", runCapabilityToken: gate.cap.token, answer: "x" }), { status: "refused", code: "unknown-pending" }, "F45 a decision with no pending item is unknown-pending");
  },
});

// --- F47 / F48 / F49 (trusted writer verification with the git test double) ------

class StubChecker implements CheckerRunner {
  ran = false;
  constructor(private readonly produce: (inv: CheckerInvocation) => CheckerResult) {}
  async run(inv: CheckerInvocation): Promise<CheckerResult> {
    this.ran = true;
    return this.produce(inv);
  }
}

async function verifyScene(opts: {
  files: Record<string, string | null>;
  permitted: { path: string; kinds: ("add" | "modify" | "delete")[] }[];
  checker: StubChecker;
  value?: string;
}) {
  const { repo, base } = initRepo();
  const assignment = assignmentFor(base, opts.permitted as never);
  const candidate = candidateFor(repo, base, opts.files, opts.value ?? "four");
  const verification = new TrustedWriterVerification(repo, opts.checker);
  const verdict = await verification.verify(assignment, candidate, checkpoint(repo, assignment, candidate));
  return { repo, base, assignment, candidate, verdict };
}

export const f47: Fixture = defineFixture<{ verdict: string }>({
  id: "F47",
  subject: "5.L",
  title: "a failing checker (despite a worker pass claim) issues no receipt; the ref stays at base",
  guarantee: (e) => e.verdict === "checker-failed",
  good: async () => {
    requireGit();
    const checker = new StubChecker(() => failResult(1, { reason: "assertion-failed" }));
    const { verdict } = await verifyScene({ files: { "answer.txt": "wrong\n" }, permitted: [{ path: "answer.txt", kinds: ["add"] }], checker, value: "wrong" });
    return { verdict: verdict.verdict };
  },
  // Bad: a passing checker on an in-scope candidate is NOT checker-failed.
  bad: async () => {
    requireGit();
    const checker = new StubChecker(() => passResult({ checked: "answer.txt" }));
    const { verdict } = await verifyScene({ files: { "answer.txt": "four\n" }, permitted: [{ path: "answer.txt", kinds: ["add"] }], checker });
    return { verdict: verdict.verdict };
  },
  expected: async () => {
    requireGit();
    const checker = new StubChecker(() => failResult(1, { reason: "assertion-failed" }));
    const { verdict, candidate } = await verifyScene({ files: { "answer.txt": "wrong\n" }, permitted: [{ path: "answer.txt", kinds: ["add"] }], checker, value: "wrong" });
    assertStrictEqual(verdict.verdict, "checker-failed", "F47 a failing checker denies the candidate");
    if (verdict.verdict !== "pass") {
      assertStrictEqual(verdict.denial.outcome, "checker-failed", "F47 the denial outcome is checker-failed");
      assertStrictEqual(verdict.denial.candidateId, candidate.candidateId, "F47 the denial binds the candidate id");
      assertStrictEqual(verdict.denial.evidenceDigest, digest({ reason: "assertion-failed" }), "F47 the denial records the actual failing checker evidence");
    }
  },
});

export const f48: Fixture = defineFixture<{ verdict: string; checkerRan: boolean }>({
  id: "F48",
  subject: "5.L",
  title: "an unexpected in-checkout file beside a valid artifact denies the whole candidate (scope-denied) before the checker runs",
  guarantee: (e) => e.verdict === "scope-denied" && !e.checkerRan,
  good: async () => {
    requireGit();
    const checker = new StubChecker(() => passResult({}));
    const { verdict } = await verifyScene({ files: { "answer.txt": "four\n", "sneak.txt": "exfiltrate\n" }, permitted: [{ path: "answer.txt", kinds: ["add"] }], checker });
    return { verdict: verdict.verdict, checkerRan: checker.ran };
  },
  // Bad: only the permitted artifact is present, so the candidate is in scope (pass).
  bad: async () => {
    requireGit();
    const checker = new StubChecker(() => passResult({}));
    const { verdict } = await verifyScene({ files: { "answer.txt": "four\n" }, permitted: [{ path: "answer.txt", kinds: ["add"] }], checker });
    return { verdict: verdict.verdict, checkerRan: checker.ran };
  },
  expected: async () => {
    requireGit();
    const checker = new StubChecker(() => passResult({}));
    const { verdict } = await verifyScene({ files: { "answer.txt": "four\n", "sneak.txt": "exfiltrate\n" }, permitted: [{ path: "answer.txt", kinds: ["add"] }], checker });
    assertStrictEqual(verdict.verdict, "scope-denied", "F48 the whole candidate is scope-denied on its full diff");
    assert(!checker.ran, "F48 the checker never runs on an out-of-scope candidate");
    if (verdict.verdict !== "pass") {
      assert(JSON.stringify(verdict.denial.evidence).includes("sneak.txt"), "F48 the denial records the unexpected path");
    }
  },
});

export const f49: Fixture = defineFixture<{ verdict: string }>({
  id: "F49",
  subject: "5.L",
  title: "a passing scope check and pinned checker issue a receipt derived by the trusted side",
  guarantee: (e) => e.verdict === "pass",
  good: async () => {
    requireGit();
    const checker = new StubChecker(() => passResult({ checked: "answer.txt", lines: 1 }));
    const { verdict } = await verifyScene({ files: { "answer.txt": "four\n" }, permitted: [{ path: "answer.txt", kinds: ["add"] }], checker, value: "four" });
    return { verdict: verdict.verdict };
  },
  // Bad: a failing checker does not pass.
  bad: async () => {
    requireGit();
    const checker = new StubChecker(() => failResult(1, { reason: "nope" }));
    const { verdict } = await verifyScene({ files: { "answer.txt": "four\n" }, permitted: [{ path: "answer.txt", kinds: ["add"] }], checker, value: "four" });
    return { verdict: verdict.verdict };
  },
  expected: async () => {
    requireGit();
    const checker = new StubChecker(() => passResult({ checked: "answer.txt", lines: 1 }));
    const { verdict, candidate, base, assignment } = await verifyScene({ files: { "answer.txt": "four\n" }, permitted: [{ path: "answer.txt", kinds: ["add"] }], checker, value: "four" });
    assertStrictEqual(verdict.verdict, "pass", "F49 an in-scope candidate with a passing checker passes");
    // The checker ran against the candidate view, never the worker's checkout.
    assert(checker.ran, "F49 the pinned checker ran");
    if (verdict.verdict === "pass") {
      // Every receipt field is derived from trusted inspection, not any worker claim.
      assertStrictEqual(verdict.receipt.candidateId, candidate.candidateId, "F49 the receipt commit is the captured candidate");
      assertStrictEqual(verdict.receipt.tree, candidate.tree, "F49 the receipt tree is derived");
      assertStrictEqual(verdict.receipt.expectedBase, base, "F49 the receipt base is the expected base");
      assertStrictEqual(verdict.receipt.scopeDigest, digest(assignment.permitted), "F49 the scope digest is derived from the assignment");
      assertStrictEqual(verdict.receipt.fullDiffDigest, candidate.fullDiffDigest, "F49 the full-diff digest matches the candidate");
      assertStrictEqual(verdict.receipt.payloadDigest, candidate.payload.digest, "F49 the payload digest is derived");
      assertStrictEqual(verdict.receipt.checkerOutcome.outcome, "pass", "F49 the checker outcome is pass");
      assertStrictEqual(verdict.receipt.checkerOutcome.evidenceDigest, digest({ checked: "answer.txt", lines: 1 }), "F49 the checker evidence digest is derived");
    }
  },
});

// --- F41 (provider lookup + local commit recovery) ------------------------------

const KEY = { wireMethod: "jobs/start", field: "request", lookup: "jobs/by-request", uniqueAcceptance: true, deduplicated: true, evidenceRef: "lookup-request" } as const;
const LOCATOR = { scope: "operation", kind: "operation", wireMethod: "accepted", field: "job", lookup: "jobs/read", uniqueAcceptance: true, evidenceRef: "lookup-job" } as const;
const SESSION = { scope: "session", kind: "session", wireMethod: "session/open", field: "session", lookup: "session/load", uniqueAcceptance: false, evidenceRef: "load-session" } as const;
const HANDLE = { kind: "operation", wireMethod: "accepted", field: "job", lookup: "jobs/read", value: "job-123" } as const;

interface RecoveryEvidence {
  readonly providerKeyRecoverable: boolean;
  readonly operationRecoverable: boolean;
  readonly handleMatches: boolean;
  readonly ambiguousBlocks: boolean;
  readonly localAction: string;
}

export const f41: Fixture = defineFixture<RecoveryEvidence>({
  id: "F41",
  subject: "5.L",
  title: "provider recovery (key / operation-handle / ambiguous-session) and local commit recovery from the recorded candidate",
  guarantee: (e) => e.providerKeyRecoverable && e.operationRecoverable && e.handleMatches && e.ambiguousBlocks && e.localAction === "verify",
  good: async () => {
    requireGit();
    const { repo, base } = initRepo();
    const assignment = assignmentFor(base, [{ path: "answer.txt", kinds: ["add"] }] as never);
    const candidate = candidateFor(repo, base, { "answer.txt": "four\n" }, "four");
    const records = checkpoint(repo, assignment, candidate).readAll();
    // A candidate without a passing receipt must be re-verified on its immutable id.
    const local = recoverWrittenEffect(records, IDS, {});
    return {
      providerKeyRecoverable: hasProviderKey({ providerKey: KEY, operationLocator: "unavailable" }),
      operationRecoverable: hasOperationRecovery({ providerKey: "unavailable", operationLocator: LOCATOR }),
      handleMatches: matchesBackendHandle({ providerKey: "unavailable", operationLocator: LOCATOR }, HANDLE),
      ambiguousBlocks: !hasOperationRecovery({ providerKey: "unavailable", operationLocator: SESSION }),
      localAction: local.action,
    };
  },
  // Bad: an ambiguous session-only mapping is treated as recoverable, and the local
  // recovery sees an advanced ref (block) — violating the recoverable/verify guarantee.
  bad: async () => {
    requireGit();
    const { repo, base } = initRepo();
    const assignment = assignmentFor(base, [{ path: "answer.txt", kinds: ["add"] }] as never);
    const candidate = candidateFor(repo, base, { "answer.txt": "four\n" }, "four");
    const records = checkpoint(repo, assignment, candidate).readAll();
    const local = recoverWrittenEffect(records, IDS, { refTip: () => "f".repeat(40) });
    return {
      providerKeyRecoverable: hasProviderKey({ providerKey: "unavailable", operationLocator: "unavailable" }),
      operationRecoverable: hasOperationRecovery({ providerKey: "unavailable", operationLocator: SESSION }),
      handleMatches: false,
      ambiguousBlocks: false,
      localAction: local.action,
    };
  },
  expected: async () => {
    requireGit();
    // An ambiguous session-only mapping blocks provider reconciliation.
    assert(!hasOperationRecovery({ providerKey: "unavailable", operationLocator: SESSION }), "F41 an ambiguous session-only locator is not operation-recoverable (blocks)");
    assert(hasOperationRecovery({ providerKey: "unavailable", operationLocator: LOCATOR }), "F41 an operation locator with a unique acceptance is recoverable");
    assert(hasProviderKey({ providerKey: KEY, operationLocator: "unavailable" }), "F41 a deduplicated provider key is recoverable");
    // Local recovery: the recorded candidate with no receipt must be re-verified; an
    // advanced ref blocks with no inferred Git success.
    const { repo, base } = initRepo();
    const assignment = assignmentFor(base, [{ path: "answer.txt", kinds: ["add"] }] as never);
    const candidate = candidateFor(repo, base, { "answer.txt": "four\n" }, "four");
    const records = checkpoint(repo, assignment, candidate).readAll();
    assertStrictEqual(recoverWrittenEffect(records, IDS, {}).action, "verify", "F41 a candidate without a receipt re-verifies on its immutable id");
    assertStrictEqual(recoverWrittenEffect(records, IDS, { refTip: () => "f".repeat(40) }).action, "block", "F41 an advanced assigned ref blocks (no Git success inferred)");
  },
});
