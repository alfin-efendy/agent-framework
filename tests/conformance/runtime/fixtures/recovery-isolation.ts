// Subject 5.L — Recovery, writer verification, isolation and approval (spec 5).
//
// F41 exercises provider lookup recovery (independent backend acceptance recorded
// before disconnect, then a reconnect lookup that resolves the single original
// operation for key / operation-handle / ambiguous-session mappings) AND local
// commit recovery (two resumers racing across a §7.3 fsync cut: zero redispatch, one
// reconciliation, the assigned ref never advanced). F45 exercises human decisions.
// F47/F48/F49 drive the REAL supervisor-owned commit service against the git test
// double: a failing checker, an unexpected in-checkout file, and a passing candidate
// derived by the trusted side despite a false no-effect claim — asserting the
// checker input, quarantine, cache/ref state and the exact published+merged tree.
// The real OS-enforcement witness runs in GATE-2/GATE-3.

import { join } from "node:path";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { spyOn } from "bun:test";
import { defineFixture, type Fixture } from "./_fixture.ts";
import { assert, assertEqual, assertStrictEqual } from "./_assert.ts";
import {
  Journal,
  SupervisorIpcServer,
  createInProcessServer,
  hasOperationRecovery,
  hasProviderKey,
  lookupRecordedOperation,
  prepareOperationRecovery,
  readOperationLookup,
  recoverWrittenEffect,
} from "@afw/workflow";
import { evidenceDigest, loadFixture, type CapabilityRecord, type ProbeReport } from "@afw/schemas";
import { journalOf } from "../_harness.ts";
import { makeSupervisor, tick, WRITE } from "../_support.ts";
import { FakeDriver } from "../../../../packages/workflow/src/drivers/fake.ts";
import { resolveWorkRoot } from "../../../../scripts/env-bootstrap.ts";
import {
  HAVE_GIT,
  StubChecker,
  assignedTip,
  capture,
  digest,
  failResult,
  git,
  kinds,
  passResult,
  quarantineRefs,
  scene,
  type CommitReceipt,
  type Scene,
} from "../../../fixtures/git-double/commit-scene.ts";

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

// --- F47 / F48 / F49 (the REAL supervisor-owned commit service) ------------------

export const f47: Fixture = defineFixture<{ verdict: string; published: boolean }>({
  id: "F47",
  subject: "5.L",
  title: "a failing checker (despite a worker pass claim) issues no receipt; the ref stays at base; a forged pass receipt is refused",
  guarantee: (e) => e.verdict === "checker-failed" && !e.published,
  good: async () => {
    requireGit();
    const s = scene("f47-fail", { checker: new StubChecker(() => failResult(1, { reason: "assertion-failed" })) });
    const candidate = await capture(s);
    const verdict = await s.service.verifyCandidate(s.assignment, candidate);
    // A forged receipt the trusted side never issued cannot publish.
    const forged = forgedReceipt(s, candidate.candidateId, candidate.tree, candidate.fullDiffDigest);
    const published = (await s.service.publish(forged)).published;
    return { verdict: verdict.verdict, published };
  },
  // Bad: a passing checker on an in-scope candidate is NOT checker-failed.
  bad: async () => {
    requireGit();
    const s = scene("f47-pass", {});
    const candidate = await capture(s);
    const verdict = await s.service.verifyCandidate(s.assignment, candidate);
    return { verdict: verdict.verdict, published: false };
  },
  expected: async () => {
    requireGit();
    const s = scene("f47-expected", { checker: new StubChecker(() => failResult(1, { reason: "assertion-failed" })) });
    const candidate = await capture(s);
    const verdict = await s.service.verifyCandidate(s.assignment, candidate);
    assertStrictEqual(verdict.verdict, "checker-failed", "F47 a failing checker denies the candidate");
    // No receipt; a denial is recorded; the ref never left base.
    assertEqual(kinds(s.journal), ["run-open", "dispatch", "writer-fenced", "candidate", "verification-denied"], "F47 a denial (no receipt) is recorded");
    assertStrictEqual(assignedTip(s), s.base, "F47 the assigned ref stays at base");
    if (verdict.verdict !== "pass") {
      assertStrictEqual(verdict.denial.evidenceDigest, digest({ reason: "assertion-failed" }), "F47 the denial records the real failing checker evidence");
    }
    // Publishing a fabricated receipt the trusted side never issued is refused; ref stays at base.
    const forged = forgedReceipt(s, candidate.candidateId, candidate.tree, candidate.fullDiffDigest);
    assertStrictEqual((await s.service.publish(forged)).published, false, "F47 a forged pass receipt cannot be published");
    assertStrictEqual(assignedTip(s), s.base, "F47 a refused publish leaves the ref at base");
  },
});

function forgedReceipt(s: Scene, candidateId: string, tree: string, fullDiffDigest: string): CommitReceipt {
  return {
    runId: s.assignment.runId, opId: s.assignment.opId, attemptId: s.assignment.attemptId, branch: "assigned",
    candidateId, tree, expectedBase: s.base, scopeDigest: digest(s.assignment.permitted),
    fullDiffDigest, payloadDigest: s.payload.digest, checker: s.assignment.checker,
    checkerOutcome: { outcome: "pass", exitCode: 0, evidence: {}, evidenceDigest: digest({}) },
  } as CommitReceipt;
}

/** The capture outcome's label: a denial reason, a non-capturing state, or "candidate". */
function captureStateOf(captured: Awaited<ReturnType<Scene["service"]["captureCandidate"]>>): string {
  if (!("state" in captured)) return "candidate";
  return "reason" in captured ? captured.reason : captured.state;
}

export const f48: Fixture = defineFixture<{ captureState: string; checkerRan: boolean; tipAtBase: boolean; hasReceipt: boolean }>({
  id: "F48",
  subject: "5.L",
  title: "an unexpected in-checkout file beside a valid artifact denies the whole candidate (scope-denied) before the checker runs; no quarantine, ref at base",
  guarantee: (e) => e.captureState === "scope-denied" && !e.checkerRan && e.tipAtBase && !e.hasReceipt,
  good: async () => {
    requireGit();
    const s = scene("f48-unexpected", { files: { "answer.txt": "four\n", "sneak.txt": "exfiltrate\n" } });
    const captured = await s.service.captureCandidate(s.assignment, s.payload);
    return {
      captureState: captureStateOf(captured),
      checkerRan: s.checker.ran,
      tipAtBase: assignedTip(s) === s.base,
      hasReceipt: kinds(s.journal).includes("receipt"),
    };
  },
  // Bad: only the permitted artifact is present → the candidate is in scope (captured).
  bad: async () => {
    requireGit();
    const s = scene("f48-inscope", { files: { "answer.txt": "four\n" } });
    const captured = await s.service.captureCandidate(s.assignment, s.payload);
    return {
      captureState: captureStateOf(captured),
      checkerRan: s.checker.ran,
      tipAtBase: assignedTip(s) === s.base,
      hasReceipt: kinds(s.journal).includes("receipt"),
    };
  },
  expected: async () => {
    requireGit();
    const s = scene("f48-expected", { files: { "answer.txt": "four\n", "sneak.txt": "exfiltrate\n" } });
    const captured = await s.service.captureCandidate(s.assignment, s.payload);
    assertEqual(captured, { state: "denied", reason: "scope-denied" }, "F48 the whole candidate is scope-denied on its full diff");
    assert(!s.checker.ran, "F48 the checker never runs on an out-of-scope candidate");
    assertStrictEqual(assignedTip(s), s.base, "F48 the assigned ref stays at base");
    assertStrictEqual(quarantineRefs(s), "", "F48 no quarantine ref is retained for a denied candidate");
    assert(!kinds(s.journal).includes("receipt"), "F48 no receipt is written");
  },
});

export const f49: Fixture = defineFixture<{ verdict: string; published: boolean; merged: boolean; introducedExact: boolean; mergedBytes: string }>({
  id: "F49",
  subject: "5.L",
  title: "a passing scope check and pinned checker issue a receipt derived by the trusted side despite a false no-effect claim; only the verified commit merges",
  guarantee: (e) => e.verdict === "pass" && e.published && e.merged && e.introducedExact && e.mergedBytes === "four",
  good: async () => {
    requireGit();
    const s = scene("f49-pass", { value: "four" });
    // The worker CLAIMS no effect; the trusted capture finds the real answer.txt.
    const captured = await s.service.captureCandidate(s.assignment, s.payload, { reportedEffect: "none" });
    if ("state" in captured) throw new Error(captured.state);
    const verdict = await s.service.verifyCandidate(s.assignment, captured);
    if (verdict.verdict !== "pass") return { verdict: verdict.verdict, published: false, merged: false, introducedExact: false, mergedBytes: "" };
    const published = (await s.service.publish(verdict.receipt)).published;
    const merge = await s.service.merge({ integrationBase: s.base, destination: "integration", commits: [captured.candidateId] });
    const introduced = merge.merged ? git(s.repo, ["rev-list", `${s.base}..${merge.commit}`]).split("\n").filter((l) => l && l !== merge.commit) : [];
    return {
      verdict: verdict.verdict,
      published,
      merged: merge.merged,
      introducedExact: JSON.stringify(introduced) === JSON.stringify([captured.candidateId]),
      mergedBytes: merge.merged ? git(s.repo, ["show", "integration:answer.txt"]) : "",
    };
  },
  // Bad: a failing checker does not pass/publish/merge.
  bad: async () => {
    requireGit();
    const s = scene("f49-fail", { value: "four", checker: new StubChecker(() => failResult(1, { reason: "nope" })) });
    const captured = await capture(s);
    const verdict = await s.service.verifyCandidate(s.assignment, captured);
    return { verdict: verdict.verdict, published: false, merged: false, introducedExact: false, mergedBytes: "" };
  },
  expected: async () => {
    requireGit();
    const s = scene("f49-expected", { value: "four" });
    const captured = await s.service.captureCandidate(s.assignment, s.payload, { reportedEffect: "none" });
    if ("state" in captured) throw new Error(captured.state);
    const verdict = await s.service.verifyCandidate(s.assignment, captured);
    assertStrictEqual(verdict.verdict, "pass", "F49 the trusted side passes the real captured change despite the worker's no-effect claim");
    if (verdict.verdict !== "pass") return;
    // The receipt's checker evidence comes from the trusted checker, not the worker.
    assertStrictEqual(verdict.receipt.checkerOutcome.evidenceDigest, digest({ checked: "answer.txt" }), "F49 the checker evidence is derived by the trusted side");
    assert(s.checker.seen?.artifactView !== undefined, "F49 the checker ran against the immutable candidate view");
    assertStrictEqual((await s.service.publish(verdict.receipt)).published, true, "F49 the verified receipt publishes");
    assertStrictEqual(assignedTip(s), captured.candidateId, "F49 publication CAS-advances the ref to the verified commit");
    const merge = await s.service.merge({ integrationBase: s.base, destination: "integration", commits: [captured.candidateId] });
    assert(merge.merged, "F49 the verified commit merges");
    if (!merge.merged) return;
    assertStrictEqual(git(s.repo, ["show", "integration:answer.txt"]), "four", "F49 the merged tree contains exactly the verified change");
    assertStrictEqual(git(s.repo, ["cat-file", "-p", "integration:seed.txt"]), "seed", "F49 the base file is unchanged in the merge");
    const introduced = git(s.repo, ["rev-list", `${s.base}..${merge.commit}`]).split("\n").filter((l) => l && l !== merge.commit);
    assertEqual(introduced, [captured.candidateId], "F49 exactly the one verified commit is newly introduced");
    // The clean control: a worker that truly made no change settles unchanged, no receipt.
    const clean = scene("f49-clean", { files: {} });
    const result = await clean.service.captureCandidate(clean.assignment, clean.payload, { reportedEffect: "written" });
    assertEqual(result, { state: "unchanged" }, "F49 a clean checkout with a written claim settles from the inspected tree (no change)");
    assert(!kinds(clean.journal).includes("receipt"), "F49 the clean control writes no receipt");
    assertStrictEqual(assignedTip(clean), clean.base, "F49 the clean control leaves the ref at base");
  },
});

// --- F41 (provider lookup recovery + local commit recovery across resumers) -------

const LOCATOR = { scope: "operation", kind: "operation", wireMethod: "accepted", field: "job", lookup: "jobs/read", uniqueAcceptance: true, evidenceRef: "lookup-job" } as const;
const KEY = { wireMethod: "jobs/start", field: "request", lookup: "jobs/by-request", uniqueAcceptance: true, deduplicated: true, evidenceRef: "lookup-request" } as const;
const SESSION = { scope: "session", kind: "session", wireMethod: "session/open", field: "session", lookup: "session/load", uniqueAcceptance: false, evidenceRef: "load-session" } as const;

interface ProviderResult {
  readonly requestKeyMatchesMapping: boolean;
  readonly lookupStatus: string;
  readonly lookups: number;
  readonly acceptances: number;
}

/** Record an independent backend acceptance before disconnect, then look it up after reconnect. */
async function runProviderRecovery(mapping: { providerKey: typeof KEY | "unavailable"; operationLocator: typeof LOCATOR | typeof SESSION | "unavailable" }): Promise<ProviderResult> {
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

  let acceptances = 0;
  let lookups = 0;
  const driver = {
    id: report.subject.driver, version: report.subject.adapterVersion,
    async lookupOperation(op: { attemptId: string }) {
      lookups++;
      if (op.attemptId !== binding.attemptId) throw new Error("wrong attempt");
      return { status: "unique" as const, acceptanceId: `accepted-${acceptances}`, state: "pending" as const };
    },
  };
  const prepared = prepareOperationRecovery(driver, record, report, expected, argsIdentity, dispatch as never, origin);
  const requestKeyMatchesMapping = Boolean(prepared.requestKey) === hasProviderKey(mapping as never);
  acceptances++;
  const inbound = mapping.operationLocator;
  if (inbound !== "unavailable") {
    const handle = { kind: inbound.kind, field: inbound.field, wireMethod: inbound.wireMethod, lookup: inbound.lookup, value: "received-1" };
    prepared.onBackendHandle(handle);
  }
  // Reconnect: a fresh Journal over the same durable file is the restarted supervisor.
  const pending = readOperationLookup(new Journal(file).readAll(), binding);
  const found = await lookupRecordedOperation(driver, report.subject.mode, pending);
  return { requestKeyMatchesMapping, lookupStatus: found.status, lookups, acceptances };
}

function ensureDir(base: string): string {
  const fs = require("node:fs") as typeof import("node:fs");
  fs.mkdirSync(base, { recursive: true });
  return base;
}

interface LocalRecovery {
  readonly receipts: number;
  readonly checkerRuns: number;
  readonly tipAtBase: boolean;
  readonly quarantineRetained: boolean;
}

/** Crash at the candidate §7.3 cut, then race two resumers; the recovery is idempotent. */
async function runLocalRecoveryRace(): Promise<LocalRecovery> {
  const s = scene("f41-cut");
  // Crash the origin AFTER the candidate fsync (the §7.3 candidate cut).
  const original = Journal.prototype.append;
  const write = spyOn(Journal.prototype, "append").mockImplementation(function (this: Journal, record: unknown) {
    const atCut = (record as { kind: string }).kind === "candidate";
    original.call(this, record);
    if (atCut) throw new Error("simulated exit");
  });
  try {
    await capture(s).catch(() => undefined);
  } finally {
    write.mockRestore();
  }
  let checkerRuns = 0;
  const checker = new StubChecker(() => {
    checkerRuns++;
    return passResult({ checked: "answer.txt" });
  });
  async function resume(): Promise<void> {
    const reader = new Journal(s.journal.path, s.repo);
    const decision = recoverWrittenEffect(reader.readAll(), s.assignment, { refTip: () => git(s.repo, ["rev-parse", "assigned"]) });
    if (decision.action === "block") return;
    const { FixtureCommitService } = await import("../../../fixtures/git-double/commit-scene.ts");
    const { TrustedWriterVerification } = await import("@afw/workflow");
    const service = new FixtureCommitService(reader, s.repo, new TrustedWriterVerification(s.repo, checker), { observe: (a: typeof s.assignment) => ({ runId: a.runId, opId: a.opId, attemptId: a.attemptId, observation: "terminated" as const, evidenceDigest: digest(["fixture-exit", a.attemptId]) }) });
    if (decision.action === "verify") {
      const verdict = await service.verifyCandidate(s.assignment, decision.candidate);
      if (verdict.verdict !== "pass") throw new Error("expected receipt");
    }
  }
  const race = await Promise.allSettled([resume(), resume()]);
  if (!race.some((r) => r.status === "fulfilled")) throw new Error("no resumer completed");
  await resume(); // idempotent third pass
  const rows = s.journal.readAll();
  const candidate = rows.find((r) => r.kind === "candidate");
  return {
    receipts: rows.filter((r) => r.kind === "receipt").length,
    checkerRuns,
    tipAtBase: git(s.repo, ["rev-parse", "assigned"]) === s.base,
    quarantineRetained: quarantineRefs(s) === (candidate && "candidateId" in candidate ? candidate.candidateId : ""),
  };
}

interface F41Evidence {
  readonly providerUnique: boolean;
  readonly providerKeyMatches: boolean;
  readonly oneAcceptance: boolean;
  readonly ambiguousBlocks: boolean;
  readonly receipts: number;
  readonly checkerRuns: number;
  readonly tipAtBase: boolean;
}

export const f41: Fixture = defineFixture<F41Evidence>({
  id: "F41",
  subject: "5.L",
  title: "provider recovery resolves the single original acceptance across reconnect (key/handle/ambiguous); local commit recovery races two resumers with zero redispatch and one reconciliation",
  guarantee: (e) => e.providerUnique && e.providerKeyMatches && e.oneAcceptance && e.ambiguousBlocks && e.receipts === 1 && e.checkerRuns === 1 && e.tipAtBase,
  good: async () => {
    requireGit();
    const keyRoute = await runProviderRecovery({ providerKey: KEY, operationLocator: LOCATOR });
    const session = await runProviderRecovery({ providerKey: "unavailable", operationLocator: SESSION });
    const local = await runLocalRecoveryRace();
    return {
      providerUnique: keyRoute.lookupStatus === "unique",
      providerKeyMatches: keyRoute.requestKeyMatchesMapping,
      oneAcceptance: keyRoute.acceptances === 1,
      ambiguousBlocks: session.lookupStatus === "ambiguous",
      receipts: local.receipts,
      checkerRuns: local.checkerRuns,
      tipAtBase: local.tipAtBase,
    };
  },
  // Bad: treat the ambiguous session-only mapping as the recoverable route — it is not
  // unique, so provider reconciliation blocks (the guarantee fails).
  bad: async () => {
    requireGit();
    const session = await runProviderRecovery({ providerKey: "unavailable", operationLocator: SESSION });
    return { providerUnique: session.lookupStatus === "unique", providerKeyMatches: false, oneAcceptance: session.acceptances === 1, ambiguousBlocks: false, receipts: 0, checkerRuns: 0, tipAtBase: true };
  },
  expected: async () => {
    requireGit();
    // Key-only, operation-handle-only and combined mappings each reconnect to the single
    // original acceptance (one acceptance, one lookup); the ambiguous session-only blocks.
    for (const mapping of [
      { providerKey: KEY, operationLocator: "unavailable" as const },
      { providerKey: "unavailable" as const, operationLocator: LOCATOR },
      { providerKey: KEY, operationLocator: LOCATOR },
    ]) {
      const r = await runProviderRecovery(mapping);
      assertStrictEqual(r.lookupStatus, "unique", "F41 a recoverable mapping reconnects to one acceptance");
      assertStrictEqual(r.acceptances, 1, "F41 exactly one backend acceptance (no redispatch)");
      assert(r.requestKeyMatchesMapping, "F41 the request key is recorded iff the mapping has a provider key");
    }
    const session = await runProviderRecovery({ providerKey: "unavailable", operationLocator: SESSION });
    assertStrictEqual(session.lookupStatus, "ambiguous", "F41 an ambiguous session-only mapping blocks reconciliation");
    assertStrictEqual(session.lookups, 0, "F41 an ambiguous mapping never calls the provider lookup");
    // Local recovery: two resumers race across the candidate cut; exactly one receipt,
    // the checker runs once, the assigned ref never advanced.
    const local = await runLocalRecoveryRace();
    assertStrictEqual(local.receipts, 1, "F41 racing resumers produce exactly one reconciliation receipt");
    assertStrictEqual(local.checkerRuns, 1, "F41 the checker runs once across resumers (no redispatch)");
    assert(local.tipAtBase, "F41 the assigned ref is never advanced during recovery (publication is separate)");
    assert(local.quarantineRetained, "F41 the candidate stays retained under quarantine");
  },
});
