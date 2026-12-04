import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { validate, type JournalRecord } from "@afw/schemas";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";
import { createRedactor } from "@afw/compaction";
import { Journal } from "../src/journal/journal.ts";
import { recoverWrittenEffect } from "../src/journal/replay.ts";
import { ResultToolSession } from "../src/structured/result-tool.ts";
import { tryAcquireRunLock } from "../src/supervisor/run-lock.ts";
import type { JournalReader, JournalWriter } from "../src/contracts/journal-writer.ts";
import type { CandidateCapture, CommitReceipt, CommitService, OperationAssignment } from "../src/contracts/commit-service.ts";

const format = "afw-journal/phase-1" as const;
const runId = "run-a";
type Dispatch = Extract<JournalRecord, { kind: "dispatch"; format: string }>;
const grant: Dispatch["resolvedGrant"] = { level: "workspace-write", tools: { allow: [], deny: [] }, network: "off", enforcement: { filesystem: "os-sandbox" } };
const digest = (value: unknown) => "sha-256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");
const header = {
  format, kind: "run-open", runId, script: { id: "entry", hash: digest("script") }, args: {},
  argsIdentity: digest({}), callerGrant: grant, projectPolicy: grant, resolvedGrant: grant, runCapabilityDigest: digest("binding"),
  budget: { mode: "standalone", total: 10, identity: runId },
};

function directory() {
  const base = join(resolveWorkRoot().workRoot, "suites");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, "durability-"));
}

function dispatch(call: number, outputSource: Dispatch["outputSource"], changes: Partial<Dispatch> = {}): Dispatch {
  const row: Dispatch = {
    kind: "dispatch", format, runId, opId: "operation-" + call, attemptId: "attempt-" + call,
    callIdentity: "root/site-" + call, effectIdentity: "effect-" + call, inputDigest: digest(call),
    admissionOrder: call, deadlineAt: Date.now() + 600000, driver: "fixture", driverVersion: "1",
    model: "local", route: "local", effort: "low", prompt: "Read the assigned file",
    options: outputSource === "text" ? {} : { schema: true }, attachments: [],
    worktree: { path: "worker", owner: runId, baseCommit: "b".repeat(40) }, resolvedGrant: grant, outputSource, ...changes,
  };
  row.inputDigest = Journal.inputDigest(header.argsIdentity, row);
  if (row.assignment) row.assignment = { ...row.assignment, inputDigest: row.inputDigest };
  return row;
}

function settlement(call: number, mode: string, outcome: Record<string, unknown>) {
  return {
    kind: "settle", format, runId, opId: "operation-" + call, attemptId: "attempt-" + call,
    usage: {}, sideEffect: "none", settlementOrder: call, outputSource: mode, ...outcome,
  };
}

const failure = { code: "missing-result", message: "The worker exited before submission.", remediation: "Retry the operation.", retriable: true };

describe("tagged durability contracts", () => {
  test("two asynchronous decisions sharing the supervisor lock cannot interleave", async () => {
    const dir = directory();
    const file = join(dir, "journal.jsonl");
    const owner = tryAcquireRunLock(dir)!;
    const release = Promise.withResolvers<void>();
    try {
      const a = new Journal(file, undefined, owner);
      const b = new Journal(file, undefined, owner);
      const held = a.withOwner(async journal => { await release.promise; journal.append(header); });
      try {
        await expect(b.withOwner(async () => "competing")).rejects.toThrow();
      } finally { release.resolve(); await held; }
      expect<unknown>(await b.withOwner(async journal => journal.readAll())).toEqual([header]);
    } finally { owner(); }
  });

  test("refuses credential-bearing run args before creating a journal", () => {
    const seed = crypto.randomUUID();
    const file = join(directory(), "journal.jsonl");
    const journal = new Journal(file, undefined, undefined, createRedactor({ secrets: [seed] }));
    const args = { input: seed };
    expect(() => journal.append({ ...header, args, argsIdentity: digest(args) })).toThrow("credential-bearing-input");
    expect(journal.readAll()).toEqual([]);
  });

  test("round-trips a revised invocation, changed grant, text success, pre-submission failure and accepted result", () => {
    const file = join(directory(), "journal.jsonl");
    const writer: JournalWriter = new Journal(file);
    const revised = { kind: "replay-invocation", format, runId, previousScriptDigest: header.script.hash,
      scriptDigest: digest("revised"), argsIdentity: header.argsIdentity };
    const value = { lines: 4 };
    const records = [
      header, dispatch(0, "text"), settlement(0, "text", { value: "four" }), revised,
      dispatch(1, "result-tool", { resolvedGrant: { ...grant, level: "read-only" } }), settlement(1, "result-tool", { failure }),
      dispatch(2, "result-tool"), settlement(2, "result-tool", { value, resultToolReceipt: { attemptId: "attempt-2", outputDigest: digest(value).slice(8) } }),
      { kind: "budget-observation", format, observation: { kind: "read", order: 0, metric: "spent", value: 0 } },
    ];
    for (const row of records) {
      expect(validate("journal", row).ok).toBe(true);
      writer.append(row);
    }
    const reader: JournalReader = new Journal(file);
    expect<unknown>(reader.readAll()).toEqual(records);
  });

  test("rejects malformed, mixed-format and mismatched attempt receipts before append and after tampering", () => {
    const file = join(directory(), "journal.jsonl");
    const writer = new Journal(file);
    const bad: unknown[] = [
      { ...dispatch(0, "text"), format: undefined }, { ...dispatch(0, "text"), effectIdentity: undefined },
      settlement(0, "text", { value: {} }), settlement(0, "native", { value: {}, resultToolReceipt: { attemptId: "attempt-0", outputDigest: digest({}).slice(8) } }),
      settlement(0, "result-tool", { value: {} }), settlement(0, "result-tool", { value: {}, resultToolReceipt: { attemptId: "other", outputDigest: digest({}).slice(8) } }),
    ];
    for (const row of bad) expect(validate("journal", row).ok).toBe(false);
    const legacyDone = { kind: "reconcile", opId: "old", resolution: "done", backendHandle: "handle",
      receipt: { branch: "assigned", commit: "commit", checkerReceipt: { outcome: "fail", evidenceLevel: "verified", revision: 1, digest: digest("result") } } };
    expect(validate("journal", legacyDone).ok).toBe(false);
    writer.append(header);
    const before = readFileSync(file, "utf8");
    const changedGrant = { ...dispatch(0, "text"), resolvedGrant: { ...grant, level: "read-only" } };
    for (const row of [...bad, changedGrant, { kind: "scaffold-base", runId, treeHash: "tree" }, { unrelated: true }]) {
      expect(() => writer.append(row)).toThrow();
      expect(readFileSync(file, "utf8")).toBe(before);
      writeFileSync(file, before + JSON.stringify(row) + "\n");
      expect(() => new Journal(file).readAll()).toThrow();
      writeFileSync(file, before);
    }
  });

  test("binds structured output to the original author schema and revalidates the actual settled value on load", () => {
    const file = join(directory(), "journal.jsonl");
    const journal = new Journal(file);
    journal.append(header);
    const integer = dispatch(0, "native", { options: { schema: { type: "integer" } } });
    const changed = dispatch(0, "native", { options: { schema: false } });
    expect(changed.inputDigest).not.toBe(integer.inputDigest);
    expect(validate("journal", changed).ok).toBe(true);
    for (const malformed of [dispatch(0, "native", { options: {} }), dispatch(0, "text", { options: { schema: true } })]) {
      expect(validate("journal", malformed).ok).toBe(false);
    }
    journal.append(integer);
    const wrong = settlement(0, "native", { value: "7" });
    expect(() => journal.append(wrong)).toThrow();
    const prefix = readFileSync(file, "utf8");
    writeFileSync(file, prefix + JSON.stringify(wrong) + "\n");
    expect(() => new Journal(file).readAll()).toThrow();
    writeFileSync(file, prefix);
    journal.append(settlement(0, "native", { value: 7 }));
  });

  test("binds the exact pending question or gate to its durable answer or denial", () => {
    const file = join(directory(), "journal.jsonl");
    const writer = new Journal(file);
    writer.append(header);
    for (const [index, target] of [{ kind: "needs-input", question: "Which file?" }, { kind: "approval-gate", gateId: "replace" }].entries()) {
      const common = { runId, opId: "operation-" + index, revision: "r1", target };
      const pending = { kind: "pending", ...common, evidence: { files: ["guide"] } };
      const decision = { kind: "decision", ...common, humanIdentity: "operator", runCapabilityDigest: header.runCapabilityDigest,
        ...(index === 0 ? { decision: "answer", answer: "guide" } : { decision: "deny" }) };
      const row = (approval: unknown) => ({ kind: "human-decision", format, approval });
      writer.append(row(pending));
      expect(() => writer.append(row({ ...decision, revision: "other" }))).toThrow();
      expect(validate("approval", { ...decision, decision: index === 0 ? "approve" : "answer", answer: "guide" }).ok).toBe(false);
      writer.append(row(decision));
      expect(() => writer.append(row(decision))).toThrow();
      expect<unknown>(new Journal(file).readAll().slice(-2)).toEqual([row(pending), row(decision)]);
    }
  });

  test("keeps a timed-out writer pending until termination or fencing and subsequent inspection", () => {
    const file = join(directory(), "journal.jsonl");
    const writer = new Journal(file);
    writer.append(header);
    const call = dispatch(0, "text", { deadlineAt: Date.now() - 1 });
    const binding = { format, runId, opId: call.opId, attemptId: call.attemptId };
    const assignment: OperationAssignment = { runId, opId: call.opId, attemptId: call.attemptId, branch: "held",
      expectedBase: call.worktree.baseCommit, permitted: [], checker: { id: "inspect", revision: 1, digest: digest("checker") },
      inputDigest: call.inputDigest, deadlineAt: call.deadlineAt };
    const budget = (kind: string, order: number) => ({ format, kind: "budget-observation", observation: {
      kind, order, treeId: runId, runId, opId: call.opId, amount: 3 } });
    writer.append(budget("reservation", 0));
    writer.append(dispatch(0, "text", { ...call, assignment }));
    const revoke = { ...binding, kind: "revocation", cause: "timeout" };
    const cancel = { ...binding, kind: "cancellation-request", driver: call.driver };
    const stopped = { ...binding, kind: "writer-fenced", observation: "terminated", evidenceDigest: digest("exit") };
    const disposition = { ...binding, kind: "effect-disposition", effect: "denied", evidenceDigest: digest("quarantined") };
    writer.append(revoke);
    writer.append(cancel);
    writer.append(settlement(0, "text", { failure, sideEffect: "pending" }));
    const resumed = new Journal(file);
    const next = dispatch(1, "text", { opId: call.opId, callIdentity: call.callIdentity, effectIdentity: call.effectIdentity });
    expect(() => resumed.append(next)).toThrow();
    expect(() => resumed.append(budget("release", 1))).toThrow();
    expect(() => resumed.append(disposition)).toThrow();
    expect(() => resumed.append({ ...stopped, attemptId: "repair" })).toThrow();
    expect(() => resumed.append(settlement(0, "text", { value: "late" }))).toThrow();
    resumed.append(stopped);
    resumed.append(disposition);
    expect<unknown>(new Journal(file).readAll().slice(-2)).toEqual([stopped, disposition]);
    resumed.append(budget("release", 1));
    resumed.append(next);
    expect(() => resumed.append({ ...cancel, attemptId: next.attemptId })).toThrow();
    resumed.append(settlement(1, "text", { opId: next.opId, value: "repaired" }));
  });

  // Each case runs dozens of git commands (its own and the journal's) and reopens its
  // journals dozens of times; it has no wait of its own. Alone, beside a second full `bun
  // test packages` and beside it plus 16 CPU-bound processes, the two cases took 4.4 to 8.9,
  // 5.2 to 8.3 and 7.7 to 37.2 s on Windows (where "already promoted" once stopped at the
  // former 30 s budget) and 0.4 to 0.9, 0.4 to 1.7 and 1.1 to 3.7 s on WSL2. The budget is
  // more than three times the slowest.
  const GRANT_BEARING_REOPEN_TEST_MS = 150_000;
  // Plain (slowest of 2 cases: "one grant-bearing run reopens text success, tool failure,..."): 6834 / 6189 / 5933 ms on Windows, 483 ms on WSL2; spawns processes.
  test.each(["base", "already promoted"])("one grant-bearing run reopens text success, tool failure, publication and reconcile with the ref %s", async (cut) => {
    const dir = directory();
    const file = join(dir, "journal.jsonl");
    const repository = join(dir, "repository");
    mkdirSync(repository);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repository });
    git("init", "--quiet");
    const commit = (message: string) => git("-c", "user.name=Fixture", "-c", "user.email=fixture@localhost",
      "commit", "--quiet", "--allow-empty", "-m", message);
    commit("Base");
    const base = git("rev-parse", "HEAD").toString().trim();
    git("branch", "assigned", base);
    writeFileSync(join(repository, "answer.txt"), "four\n");
    git("add", "answer.txt");
    commit("Candidate");
    const candidateId = git("rev-parse", "HEAD").toString().trim();
    const tree = git("rev-parse", "HEAD^{tree}").toString().trim();
    const call = dispatch(2, "text");
    const ids = { runId, opId: call.opId, attemptId: call.attemptId };
    const assignment: OperationAssignment = { ...ids, branch: "assigned", expectedBase: base,
      permitted: [{ path: "answer.txt", kinds: ["add"] }], checker: { id: "check-answer", revision: 1, digest: digest("checker") },
      inputDigest: call.inputDigest, deadlineAt: call.deadlineAt };
    const value = "four";
    const payload = { value, digest: digest(value) };
    const diff = git("diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-renames", base, candidateId, "--");
    const fullDiffDigest = "sha-256:" + createHash("sha256").update(diff).digest("hex");
    const candidate: CandidateCapture = { ...ids, candidateId, tree, expectedBase: base, payload, fullDiffDigest };
    const receipt: CommitReceipt = { ...ids, candidateId, tree, branch: "assigned", expectedBase: base,
      scopeDigest: digest(assignment.permitted), fullDiffDigest, checker: assignment.checker, payloadDigest: payload.digest,
      checkerOutcome: { outcome: "pass", exitCode: 0, evidence: "checked contents", evidenceDigest: digest("checked contents") } };
    const publication = { ...ids, branch: "assigned", candidateId };
    const done = { kind: "reconcile", format, ...ids, resolution: "done", receipt, publication };
    const seed = crypto.randomUUID();
    const redactor = createRedactor({ secrets: [seed] });
    const reopen = () => new Journal(file, repository, undefined, redactor);
    reopen().append(header);
    reopen().append(dispatch(0, "text"));
    reopen().append(settlement(0, "text", { value: "hello" }));
    reopen().append(dispatch(1, "result-tool"));
    reopen().append(settlement(1, "result-tool", { failure }));
    reopen().append(dispatch(2, "text", { ...call, assignment, worktree: { ...call.worktree, baseCommit: base } }));
    expect(() => reopen().append(done)).toThrow();
    reopen().append({ kind: "writer-fenced", format, ...ids, observation: "terminated", evidenceDigest: digest("exit") });
    expect(() => reopen().append({ kind: "candidate", format, ...candidate, tree: base })).toThrow();
    reopen().append({ kind: "candidate", format, ...candidate });
    expect(validate("journal", { kind: "receipt", format, ...receipt, checkerOutcome: { ...receipt.checkerOutcome, outcome: "fail" } }).ok).toBe(false);
    expect(() => reopen().append({ kind: "receipt", format, ...receipt, scopeDigest: digest("other") })).toThrow();
    expect(() => reopen().append({ kind: "receipt", format, ...receipt, checkerOutcome: { ...receipt.checkerOutcome, evidence: "other" } })).toThrow();
    const priorText = "checked " + seed;
    const evidence = { evidence: priorText, evidenceDigest: digest(priorText) };
    const denialFile = join(dir, "denied.jsonl");
    writeFileSync(denialFile, readFileSync(file));
    const denied = new Journal(denialFile, repository, undefined, redactor);
    denied.append({ kind: "verification-denied", format, ...ids, candidateId, outcome: "checker-failed", ...evidence });
    expect(readFileSync(denialFile, "utf8")).not.toContain(seed);
    expect(denied.readAll().at(-1)).toMatchObject({ evidence: "checked [redacted]", evidenceDigest: digest("checked [redacted]") });
    if (cut === "base") {
      expect(recoverWrittenEffect(denied.readAll(), ids).action).toBe("block");
      expect((await denied.recoverWrittenEffect(ids)).action).toBe("block");
      expect(() => denied.append({ kind: "receipt", format, ...receipt })).toThrow();
      const stopped = new Journal(join(dir, "stopped.jsonl"), repository);
      writeFileSync(stopped.path, readFileSync(file));
      stopped.append({ kind: "revocation", format, ...ids, cause: "stop" });
      expect(() => stopped.append({ kind: "verification-denied", format, ...ids, candidateId,
        outcome: "checker-failed", evidence: "cancelled", evidenceDigest: digest("cancelled") })).toThrow();
    }

    reopen().append({ kind: "receipt", format, ...receipt, checkerOutcome: { ...receipt.checkerOutcome, ...evidence } });
    expect(readFileSync(file, "utf8")).not.toContain(seed);
    Object.assign(receipt.checkerOutcome, { evidence: "checked [redacted]", evidenceDigest: digest("checked [redacted]") });
    if (cut === "base") {
      const revoked = new Journal(join(dir, "revoked.jsonl"), repository);
      writeFileSync(revoked.path, readFileSync(file));
      revoked.append({ kind: "revocation", format, ...ids, cause: "stop" });
      expect(recoverWrittenEffect(revoked.readAll(), ids, { refTip: () => base }).action).toBe("block");
      expect((await revoked.recoverWrittenEffect(ids)).action).toBe("block");
      expect((await revoked.publish(receipt)).published).toBe(false);
      expect(git("rev-parse", "assigned").toString().trim()).toBe(base);
    }
    expect(() => reopen().append({ kind: "publication", format, ...publication })).toThrow();
    const expiredFile = join(dir, "expired.jsonl");
    const expired = reopen().readAll().map(row => {
      if (row.kind === "dispatch" && "assignment" in row && row.assignment) {
        return { ...row, deadlineAt: 1, assignment: { ...row.assignment, deadlineAt: 1 } };
      }
      return row;
    });
    writeFileSync(expiredFile, expired.map(row => JSON.stringify(row)).join("\n") + "\n");
    expect((await new Journal(expiredFile, repository).publish(receipt)).published).toBe(false);
    expect(git("rev-parse", "assigned").toString().trim()).toBe(base);
    if (cut === "already promoted") {
      git("update-ref", "refs/heads/assigned", candidateId, base);
      const expiredJournal = () => new Journal(expiredFile, repository);
      expect(recoverWrittenEffect(expiredJournal().readAll(), ids, { refTip: () => candidateId }).action).toBe("record-publication");
      const recover = async () => {
        const contenders = await Promise.allSettled([expiredJournal().recoverWrittenEffect(ids), expiredJournal().recoverWrittenEffect(ids)]);
        expect(contenders.filter(r => r.status === "fulfilled" && r.value.action === "done")).toHaveLength(1);
        expect(contenders.filter(r => r.status === "rejected")).toHaveLength(1);
      };
      await recover();
      const finished = expiredJournal().readAll();
      const afterReceipt = finished.findIndex(r => r.kind === "receipt") + 1;
      expect(finished.slice(afterReceipt).map(r => r.kind)).toEqual(["publication", "reconcile", "settle"]);
      // Both sides of each fsync in the already-applied takeover sequence.
      for (let length = afterReceipt; length <= finished.length; length++) {
        writeFileSync(expiredFile, finished.slice(0, length).map(row => JSON.stringify(row)).join("\n") + "\n");
        await recover();
        expect(expiredJournal().readAll()).toEqual(finished);
        expect(git("rev-parse", "assigned").toString().trim()).toBe(candidateId);
      }
    }
    if (cut === "base") {
      const session = new ResultToolSession({ runId, stepId: ids.opId, attemptId: ids.attemptId }, true);
      const accepted = session.submit({ ...session.binding, result: value });
      if (!accepted.accepted) throw new Error(accepted.reason);
      const tool = new Journal(join(dir, "accepted.jsonl"), repository);
      const rows = reopen().readAll();
      for (const row of rows.slice(0, 5)) tool.append(row);
      tool.append(dispatch(2, "result-tool", { ...call, assignment, outputSource: "result-tool",
        options: { schema: true }, worktree: { ...call.worktree, baseCommit: base } }));
      tool.append(rows[6]);
      expect(() => tool.append({ kind: "candidate", format, ...candidate })).toThrow();
      expect(() => tool.append({ kind: "candidate", format, ...candidate, payload: {
        ...payload, resultToolReceipt: { ...accepted.receipt, attemptId: "unrelated" },
      } })).toThrow();
      tool.append({ kind: "candidate", format, ...candidate, payload: { ...payload, resultToolReceipt: accepted.receipt } });
      tool.append({ kind: "receipt", format, ...receipt });
      expect((await tool.recoverWrittenEffect(ids)).action).toBe("done");
      expect(tool.readAll().at(-1)).toMatchObject({ kind: "settle", outputSource: "result-tool", value,
        resultToolReceipt: accepted.receipt });
      git("update-ref", "refs/heads/assigned", base, candidateId);
    }
    expect(() => reopen().append(done)).toThrow();
    const service: Pick<CommitService, "publish"> = reopen();
    const published = await service.publish(receipt);
    expect(published).toEqual({ published: true, publication });
    expect(await reopen().publish(receipt)).toEqual(published);
    expect(git("rev-parse", "assigned").toString().trim()).toBe(candidateId);
    expect(() => reopen().append({ ...done, receipt: { ...receipt, payloadDigest: digest("other") } })).toThrow();
    reopen().append(done);
    reopen().append(settlement(2, "text", { value, sideEffect: "written", branch: "assigned", commit: candidateId }));
    expect(reopen().readAll().map(r => r.kind)).toEqual(["run-open", "dispatch", "settle", "dispatch", "settle", "dispatch",
      "writer-fenced", "candidate", "receipt", "publication", "reconcile", "settle"]);
    git("update-ref", "refs/heads/assigned", base, candidateId);
    expect(() => reopen().readAll()).toThrow();
  }, GRANT_BEARING_REOPEN_TEST_MS);
});
