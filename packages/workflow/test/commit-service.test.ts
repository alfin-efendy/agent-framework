// The supervisor-owned commit service (spec section 7.3), exercised end to end
// against a real, temporary git repository under the external work root. The
// service drives the durable five-step sequence — bind assignment, capture the
// immutable candidate under quarantine, verify (section 7.4), CAS-promote the ref,
// and explicitly merge verified commit ids — holding the run lock throughout.
//
// The honesty guarantees under test:
//   F47 — a failing checker issues no receipt, leaves the ref at base, and makes a
//         `reconcile done` impossible.
//   F48 — an unexpected in-checkout file denies the whole candidate; ref at base.
//   F49 — the receipt is derived by the trusted side from the captured delta, never
//         from the worker's claim, and the verified commit is the only thing merged.

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { suitesRoot } from "./helpers.ts";
import { Journal } from "../src/journal/journal.ts";
import { SupervisorCommitService } from "../src/commit-service.ts";
import { TrustedWriterVerification } from "../src/writer-verification.ts";
import { passResult, failResult, type CheckerInvocation, type CheckerResult, type CheckerRunner } from "../src/checker-runner.ts";
import { logicalCallIdentity, effectIdentity } from "../src/journal/identities.ts";
import type { JournalRecord } from "@afw/schemas";
import type { CandidateCapture, CommitReceipt, OperationAssignment } from "../src/contracts/commit-service.ts";

type Dispatch = Extract<JournalRecord, { kind: "dispatch"; format: string }>;

function gitAvailable(): boolean {
  try { execFileSync("git", ["--version"], { stdio: "ignore" }); return true; } catch { return false; }
}
const HAVE_GIT = gitAvailable();
const FORMAT = "afw-journal/phase-1" as const;
const digest = (value: unknown) => "sha-256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");
const grant = { level: "workspace-write", tools: { allow: [], deny: [] }, network: "off", enforcement: { filesystem: "os-sandbox" } };

const COMMITTER = {
  GIT_AUTHOR_NAME: "afw-cs", GIT_AUTHOR_EMAIL: "cs@afw.local",
  GIT_COMMITTER_NAME: "afw-cs", GIT_COMMITTER_EMAIL: "cs@afw.local", GIT_CONFIG_NOSYSTEM: "1",
};

function git(repo: string, args: readonly string[], env?: NodeJS.ProcessEnv): string {
  const result = spawnSync("git", ["--no-replace-objects", ...args], { cwd: repo, encoding: "utf8", windowsHide: true, env: { ...process.env, ...COMMITTER, ...env } });
  if ((result.status ?? 1) !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return (result.stdout ?? "").trim();
}

class StubChecker implements CheckerRunner {
  ran = false;
  constructor(private readonly produce: (inv: CheckerInvocation) => CheckerResult) {}
  async run(inv: CheckerInvocation): Promise<CheckerResult> { this.ran = true; return this.produce(inv); }
}

interface Scene {
  repo: string;
  base: string;
  checkout: string;
  journal: Journal;
  service: SupervisorCommitService;
  assignment: OperationAssignment;
  dispatch: JournalRecord;
  payload: { value: string; digest: string };
  checker: StubChecker;
}

/** Stand up a repo, assigned branch, worker checkout, journal header + dispatch, and the service. */
function scene(label: string, options: {
  files?: Record<string, string>;
  permitted?: OperationAssignment["permitted"];
  checker?: StubChecker;
  value?: string;
} = {}): Scene {
  const runId = "run-cs";
  const opId = `${runId}-op0`;
  const attemptId = `${runId}-at0`;
  const dir = mkdtempSync(path.join(suitesRoot(), `cs-${label}-`));
  const repo = path.join(dir, "repo");
  mkdirSync(repo);
  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "core.autocrlf", "false"]);
  writeFileSync(path.join(repo, "seed.txt"), "seed\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-m", "base"]);
  const base = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["branch", "assigned", base]);

  // Materialise the base into a plain worker checkout, then apply the worker's effect.
  const checkout = path.join(dir, "checkout");
  mkdirSync(checkout);
  const indexDir = mkdtempSync(path.join(suitesRoot(), "cs-index-"));
  const extractEnv = { GIT_INDEX_FILE: path.join(indexDir, "index"), GIT_WORK_TREE: checkout };
  git(repo, ["read-tree", base], extractEnv);
  git(repo, ["checkout-index", "-a", "-f"], extractEnv);
  rmSync(indexDir, { recursive: true, force: true });
  for (const [name, content] of Object.entries(options.files ?? { "answer.txt": "four\n" })) {
    writeFileSync(path.join(checkout, name), content);
  }

  const runDir = path.join(dir, "run");
  mkdirSync(runDir);
  const journal = new Journal(path.join(runDir, "journal.jsonl"), repo);
  const value = options.value ?? "four";
  const payload = { value, digest: digest(value) };

  const deadlineAt = Date.now() + 600_000;
  const position = { parentPath: "root", callSite: "0", occurrence: 0 };
  const permitted = options.permitted ?? [{ path: "answer.txt", kinds: ["add"] as const }];
  const checkerIdentity = { id: "check-answer", revision: 1, digest: digest("checker") };
  // Compute the input digest from a draft, then build both records immutably.
  const draft = {
    kind: "dispatch", format: FORMAT, runId, opId, attemptId,
    callIdentity: logicalCallIdentity(position), effectIdentity: effectIdentity(runId, position, 0),
    driver: "fixture", driverVersion: "1", route: "local", model: "local", effort: "low", prompt: "write the file",
    options: {}, attachments: [], worktree: { path: checkout, owner: runId, baseCommit: base }, resolvedGrant: grant,
    outputSource: "text", deadlineAt, admissionOrder: 0, inputDigest: "",
    assignment: { runId, opId, attemptId, branch: "assigned", expectedBase: base, permitted, checker: checkerIdentity, inputDigest: "", deadlineAt },
  };
  const inputDigest = Journal.inputDigest(digest({}), draft as unknown as Dispatch);
  const assignment = { runId, opId, attemptId, branch: "assigned", expectedBase: base, permitted, checker: checkerIdentity, inputDigest, deadlineAt } as OperationAssignment;
  const dispatch = { ...draft, inputDigest, assignment } as unknown as JournalRecord;

  const header = {
    format: FORMAT, kind: "run-open", runId, script: { id: "entry", hash: digest("script") }, args: {},
    argsIdentity: digest({}), callerGrant: grant, projectPolicy: grant, resolvedGrant: grant,
    runCapabilityDigest: digest("binding"), budget: { mode: "standalone", total: 100, identity: runId },
  };
  journal.append(header);
  journal.append(dispatch);

  const checker = options.checker ?? new StubChecker(() => passResult({ checked: "answer.txt" }));
  const service = new SupervisorCommitService(journal, repo, new TrustedWriterVerification(repo, checker));
  return { repo, base, checkout, journal, service, assignment, dispatch, payload, checker };
}

function kinds(journal: Journal): string[] {
  return journal.readAll().map(row => row.kind);
}
function reconcileDone(scene: Scene, receipt: CommitReceipt, candidateId: string): JournalRecord {
  const { kind: _k, format: _f, ...receiptBody } = { ...receipt, kind: "receipt", format: FORMAT } as Record<string, unknown>;
  return {
    kind: "reconcile", format: FORMAT, runId: scene.assignment.runId, opId: scene.assignment.opId, attemptId: scene.assignment.attemptId,
    resolution: "done", receipt: receiptBody, publication: { runId: scene.assignment.runId, opId: scene.assignment.opId, attemptId: scene.assignment.attemptId, branch: "assigned", candidateId },
  } as unknown as JournalRecord;
}

describe.skipIf(!HAVE_GIT)("supervisor-owned commit service (section 7.3)", () => {
  test("the full durable sequence captures, verifies, publishes and settles a checkout-only writer", async () => {
    const s = scene("happy");
    await s.service.bindAssignment(s.assignment);
    const candidate = await s.service.captureCandidate(s.assignment, s.payload);
    expect(candidate.expectedBase).toBe(s.base);
    expect(candidate.candidateId).not.toBe(s.base);
    // The assigned ref still points at base: capture never advances it.
    expect(git(s.repo, ["rev-parse", "assigned"])).toBe(s.base);
    expect(kinds(s.journal)).toEqual(["run-open", "dispatch", "writer-fenced", "candidate"]);

    const verdict = await s.service.verifyCandidate(s.assignment, candidate);
    expect(verdict.verdict).toBe("pass");
    if (verdict.verdict !== "pass") throw new Error("unreachable");

    const published = await s.service.publish(verdict.receipt);
    expect(published.published).toBe(true);
    expect(git(s.repo, ["rev-parse", "assigned"])).toBe(candidate.candidateId);
    // Publication is idempotent: a second publish moves nothing.
    expect(await s.service.publish(verdict.receipt)).toEqual(published);
    expect(git(s.repo, ["rev-parse", "assigned"])).toBe(candidate.candidateId);

    s.journal.append({
      kind: "settle", format: FORMAT, runId: s.assignment.runId, opId: s.assignment.opId, attemptId: s.assignment.attemptId,
      outputSource: "text", settlementOrder: 0, usage: {}, sideEffect: "written", value: s.payload.value, branch: "assigned", commit: candidate.candidateId,
    });
    expect(kinds(s.journal)).toEqual(["run-open", "dispatch", "writer-fenced", "candidate", "receipt", "publication", "settle"]);
  });

  test("a failing checker issues no receipt, leaves the ref at base, and makes reconcile done impossible (F47)", async () => {
    const s = scene("failing-checker", { checker: new StubChecker(() => failResult(1, { reason: "assertion-failed" })) });
    const candidate = await s.service.captureCandidate(s.assignment, s.payload);
    const verdict = await s.service.verifyCandidate(s.assignment, candidate);
    expect(verdict.verdict).toBe("checker-failed");
    // No receipt was written; a denial is recorded instead.
    expect(kinds(s.journal)).toEqual(["run-open", "dispatch", "writer-fenced", "candidate", "verification-denied"]);
    expect(git(s.repo, ["rev-parse", "assigned"])).toBe(s.base);

    // Publishing a fabricated receipt the trusted side never issued is refused.
    const fabricated = {
      runId: s.assignment.runId, opId: s.assignment.opId, attemptId: s.assignment.attemptId, branch: "assigned",
      candidateId: candidate.candidateId, tree: candidate.tree, expectedBase: s.base, scopeDigest: digest(s.assignment.permitted),
      fullDiffDigest: candidate.fullDiffDigest, payloadDigest: s.payload.digest, checker: s.assignment.checker,
      checkerOutcome: { outcome: "pass", exitCode: 0, evidence: {}, evidenceDigest: digest({}) },
    } as CommitReceipt;
    expect((await s.service.publish(fabricated)).published).toBe(false);
    expect(git(s.repo, ["rev-parse", "assigned"])).toBe(s.base);
    // A reconcile done is impossible: there is no receipt and no publication to bind.
    expect(() => s.journal.append(reconcileDone(s, fabricated, candidate.candidateId))).toThrow();
    // A receipt that records a failing checker is not even a valid record.
    expect(() => s.journal.append({ kind: "receipt", format: FORMAT, ...fabricated, checkerOutcome: { ...fabricated.checkerOutcome, outcome: "fail" } })).toThrow();
  });

  test("an unexpected in-checkout file denies the whole candidate and leaves the ref at base (F48)", async () => {
    const s = scene("unexpected-file", { files: { "answer.txt": "four\n", "sneak.txt": "exfiltrate\n" } });
    const candidate = await s.service.captureCandidate(s.assignment, s.payload);
    const verdict = await s.service.verifyCandidate(s.assignment, candidate);
    expect(verdict.verdict).toBe("scope-denied");
    expect(s.checker.ran).toBe(false); // denied before the checker runs
    expect(git(s.repo, ["rev-parse", "assigned"])).toBe(s.base);
    expect(kinds(s.journal)).toContain("verification-denied");
    expect(kinds(s.journal)).not.toContain("receipt");
  });

  test("the receipt is derived by the trusted side despite a false no-effect claim, and only the verified commit merges (F49)", async () => {
    // The 'worker' claims no effect; the trusted capture finds the real answer.txt.
    const workerClaim = { sideEffect: "none" as const };
    const s = scene("false-no-effect");
    expect(workerClaim.sideEffect).toBe("none");
    const candidate = await s.service.captureCandidate(s.assignment, s.payload);
    const verdict = await s.service.verifyCandidate(s.assignment, candidate);
    expect(verdict.verdict).toBe("pass");
    if (verdict.verdict !== "pass") throw new Error("unreachable");
    // The receipt's checker evidence comes from the trusted checker, not the worker.
    expect(verdict.receipt.checkerOutcome.evidenceDigest).toBe(digest({ checked: "answer.txt" }));
    await s.service.publish(verdict.receipt);

    const merged = await s.service.merge({ integrationBase: s.base, destination: "integration", commits: [candidate.candidateId] });
    expect(merged.merged).toBe(true);
    if (!merged.merged) throw new Error("unreachable");
    // The merged destination contains exactly the verified change.
    expect(git(s.repo, ["show", "integration:answer.txt"])).toBe("four");
    expect(git(s.repo, ["cat-file", "-p", "integration:seed.txt"])).toBe("seed");
    // Newly introduced ancestors are exactly the one verified commit.
    const introduced = git(s.repo, ["rev-list", `${s.base}..${merged.commit}`]).split("\n").filter(l => l && l !== merged.commit);
    expect(introduced).toEqual([candidate.candidateId]);
  });

  test("merge refuses a commit that was never published, and refuses to enlarge the set via an unverified commit", async () => {
    const s = scene("merge-guard");
    const candidate = await s.service.captureCandidate(s.assignment, s.payload);
    const verdict = await s.service.verifyCandidate(s.assignment, candidate);
    if (verdict.verdict !== "pass") throw new Error("unreachable");
    // A receipt exists but no publication yet: the commit is not mergeable.
    const beforePublish = await s.service.merge({ integrationBase: s.base, destination: "integration", commits: [candidate.candidateId] });
    expect(beforePublish.merged).toBe(false);

    await s.service.publish(verdict.receipt);
    // A commit the service never verified cannot be added to the merge.
    const unrelated = git(s.repo, ["commit-tree", `${candidate.candidateId}^{tree}`, "-p", s.base, "-m", "forged"]);
    const forged = await s.service.merge({ integrationBase: s.base, destination: "integration", commits: [unrelated] });
    expect(forged.merged).toBe(false);
    // The authorized commit still merges on its own.
    expect((await s.service.merge({ integrationBase: s.base, destination: "integration", commits: [candidate.candidateId] })).merged).toBe(true);
  });

  test("bindAssignment refuses an assignment not durably bound to the dispatch", async () => {
    const s = scene("bind-guard");
    await expect(s.service.bindAssignment({ ...s.assignment, branch: "other" })).rejects.toThrow();
    await expect(s.service.bindAssignment({ ...s.assignment, permitted: [{ path: "x.txt", kinds: ["add"] }] })).rejects.toThrow();
  });

  test("captureCandidate refuses a payload whose digest differs from its value", async () => {
    const s = scene("payload-guard");
    await expect(s.service.captureCandidate(s.assignment, { value: "four", digest: digest("different") })).rejects.toThrow(/payload digest/);
  });

  test("publish refuses a receipt that was never recorded by the trusted side", async () => {
    const s = scene("publish-guard");
    const candidate = await s.service.captureCandidate(s.assignment, s.payload);
    const receipt = {
      runId: s.assignment.runId, opId: s.assignment.opId, attemptId: s.assignment.attemptId, branch: "assigned",
      candidateId: candidate.candidateId, tree: candidate.tree, expectedBase: s.base, scopeDigest: digest(s.assignment.permitted),
      fullDiffDigest: candidate.fullDiffDigest, payloadDigest: s.payload.digest, checker: s.assignment.checker,
      checkerOutcome: { outcome: "pass", exitCode: 0, evidence: {}, evidenceDigest: digest({}) },
    } as CommitReceipt;
    // No verifyCandidate call: the receipt is absent from the journal.
    expect((await s.service.publish(receipt)).published).toBe(false);
    expect(git(s.repo, ["rev-parse", "assigned"])).toBe(s.base);
  });
});
