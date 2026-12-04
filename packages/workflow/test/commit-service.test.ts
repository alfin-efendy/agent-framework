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

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { suitesRoot } from "./helpers.ts";
import { createRedactor } from "@afw/compaction";
import { recoverWrittenEffect } from "../src/journal/replay.ts";
import { Journal } from "../src/journal/journal.ts";
import { SupervisorCommitService } from "../src/commit-service.ts";
import { fixtureFenceBinding } from "./_boundary-doubles.ts";

import * as launcherBoundary from "../src/boundary/os-launcher.ts";
import { TrustedWriterVerification } from "../src/writer-verification.ts";
import { ProcessCheckerRunner, passResult, failResult, type CheckerInvocation, type CheckerResult, type CheckerRunner } from "../src/checker-runner.ts";
import { logicalCallIdentity, effectIdentity } from "../src/journal/identities.ts";
import type { JournalRecord } from "@afw/schemas";
import type { CandidateCapture, CommitReceipt, OperationAssignment } from "../src/contracts/commit-service.ts";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_60_S = 60_000;
const BUDGET_90_S = 90_000;

type Dispatch = Extract<JournalRecord, { kind: "dispatch"; format: string }>;

/**
 * The per-test budget of this suite's real git and child-process work: explicit, so it never
 * depends on the runner's default (5000 ms when `bun test` runs without `--timeout`).
 */
const REAL_GIT_TIMEOUT_MS = 30_000;

// Only sources created by this fixture drive positive capture cases. Calls with
// any other source still pass through the production issuer check.
const fixtureSources = new WeakSet<NonNullable<ConstructorParameters<typeof SupervisorCommitService>[3]>>();
const genuineObservation = launcherBoundary.observeIssuedFence;
let restoreObserver: (() => void) | undefined;
// Hook budget: it restores the fence-observer spy; under `--timeout 1` it once took more than 1 ms, so it does not
// stay on the default either.
afterEach(() => { restoreObserver?.(); restoreObserver = undefined; }, 30_000);
class FixtureCommitService extends SupervisorCommitService {
  constructor(...args: ConstructorParameters<typeof SupervisorCommitService>) {
    super(...args);
    const source = args[3];
    if (!source) return;
    fixtureSources.add(source);
    if (!restoreObserver) {
      // A suite that ran earlier in this process may have installed its own persistent
      // observer (the shared git-double fixture does). Restoring this spy must hand that
      // observer back, not drop it, or every later fixture writer stays "still fenced".
      const current = launcherBoundary.observeIssuedFence as typeof genuineObservation & {
        getMockImplementation?: () => typeof genuineObservation | undefined;
      };
      const prior = typeof current.getMockImplementation === "function" ? current.getMockImplementation() : undefined;
      const fallback = prior ?? genuineObservation;
      const observer = spyOn(launcherBoundary, "observeIssuedFence").mockImplementation(async (worker, assignment, checkout, boundGrant) => {
        if (!worker || !fixtureSources.has(worker)) return fallback(worker, assignment, checkout, boundGrant);
        const witness = await worker.observe(assignment);
        return witness && { ...witness, bindingDigest: digest(assignment) };
      });
      restoreObserver = () => {
        observer.mockRestore();
        if (prior) spyOn(launcherBoundary, "observeIssuedFence").mockImplementation(prior);
      };
    }
  }
}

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
  constructor(private readonly produce: (inv: CheckerInvocation) => CheckerResult | Promise<CheckerResult>) {}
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
  payload: CandidateCapture["payload"];
  checker: StubChecker;
}

/** Stand up a repo, assigned branch, worker checkout, journal header + dispatch, and the service. */
function scene(label: string, options: {
  files?: Record<string, string | null>;
  baseFiles?: Record<string, string>;
  permitted?: OperationAssignment["permitted"];
  checker?: StubChecker;
  checkerDigest?: string;
  value?: CandidateCapture["payload"]["value"];
  held?: boolean;
  marker?: string;
} = {}): Scene {
  const runId = "run-cs";
  const opId = `${runId}-op0`;
  const attemptId = `${runId}-at0`;
  const dir = mkdtempSync(path.join(suitesRoot(), `cs-${label}-`));
  const repo = path.join(dir, "repo");
  mkdirSync(repo);
  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "core.autocrlf", "false"]);
  for (const [name, bytes] of Object.entries(options.baseFiles ?? { "seed.txt": "seed\n" })) {
    mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    writeFileSync(path.join(repo, name), bytes);
  }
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
    if (content === null) rmSync(path.join(checkout, name));
    else {
      mkdirSync(path.dirname(path.join(checkout, name)), { recursive: true });
      writeFileSync(path.join(checkout, name), content);
    }
  }

  const runDir = path.join(dir, "run");
  mkdirSync(runDir);
  const journal = new Journal(path.join(runDir, "journal.jsonl"), repo, undefined, createRedactor({ secrets: options.marker ? [options.marker] : [] }));
  const value = options.value ?? "four";
  const payload = { value, digest: digest(value) };

  const deadlineAt = Date.now() + 600_000;
  const position = { parentPath: "root", callSite: "0", occurrence: 0 };
  const permitted = options.permitted ?? [{ path: "answer.txt", kinds: ["add"] as const }];
  const checkerIdentity = { id: "check-answer", revision: 1, digest: options.checkerDigest ?? digest("checker") };
  // Compute the input digest from a draft, then build both records immutably.
  const draft = {
    kind: "dispatch", format: FORMAT, runId, opId, attemptId,
    callIdentity: logicalCallIdentity(position), effectIdentity: effectIdentity(runId, position, 0),
    driver: "fixture", driverVersion: "1", route: "local", model: "local", effort: "low", prompt: "write the file",
    options: typeof value === "string" ? {} : { schema: true }, attachments: [], worktree: { path: checkout, owner: runId, baseCommit: base }, resolvedGrant: grant,
    outputSource: typeof value === "string" ? "text" : "native", deadlineAt, admissionOrder: 0, inputDigest: "",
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
  const service = new FixtureCommitService(journal, repo, new TrustedWriterVerification(repo, checker), options.held ? undefined : {
    observe: (a) => ({ runId: a.runId, opId: a.opId, attemptId: a.attemptId, observation: "terminated", evidenceDigest: digest(["fixture-exit", a.attemptId]) }),
  });
  return { repo, base, checkout, journal, service, assignment, dispatch, payload, checker };
}

async function capture(s: Scene): Promise<CandidateCapture> {
  const captured = await s.service.captureCandidate(s.assignment, s.payload);
  if ("state" in captured) throw new Error(captured.state);
  return captured;
}


async function addPublishedWriter(s: Scene, files: Record<string, string | null>, permitted: OperationAssignment["permitted"]) {
  const checkout = path.join(path.dirname(s.checkout), "checkout-second");
  git(s.repo, ["worktree", "add", "-b", "second", checkout, s.base]);
  for (const [name, content] of Object.entries(files)) {
    if (content === null) rmSync(path.join(checkout, name));
    else {
      mkdirSync(path.dirname(path.join(checkout, name)), { recursive: true });
      writeFileSync(path.join(checkout, name), content);
    }
  }
  const previous = s.dispatch as Dispatch;
  const position = { parentPath: "root", callSite: "second", occurrence: 0 };
  const identity = { runId: s.assignment.runId, opId: "second-operation", attemptId: "second-attempt" };
  const draft = { ...previous, ...identity, callIdentity: logicalCallIdentity(position), effectIdentity: effectIdentity(identity.runId, position, 0),
    admissionOrder: 1, worktree: { ...previous.worktree, path: checkout },
    assignment: { ...s.assignment, ...identity, branch: "second", permitted } };
  draft.inputDigest = Journal.inputDigest(digest({}), draft);
  draft.assignment.inputDigest = draft.inputDigest;
  s.journal.append(draft);
  const candidate = await s.service.captureCandidate(draft.assignment, s.payload);
  if ("state" in candidate) throw new Error(candidate.state);
  const verdict = await s.service.verifyCandidate(draft.assignment, candidate);
  if (verdict.verdict !== "pass") throw new Error(verdict.verdict);
  expect((await s.service.publish(verdict.receipt)).published).toBe(true);
  return candidate.candidateId;
}

async function publishFirst(s: Scene) {
  const candidate = await capture(s);
  const verdict = await s.service.verifyCandidate(s.assignment, candidate);
  if (verdict.verdict !== "pass") throw new Error(verdict.verdict);
  expect((await s.service.publish(verdict.receipt)).published).toBe(true);
  return candidate.candidateId;
}

function kinds(journal: Journal): string[] {
  return journal.readAll().map(row => row.kind);
}

/**
 * Spec 7.3 steps 2-3 and F48: the WHOLE fenced delta (the out-of-scope file included) is
 * captured into one candidate held under quarantine, and verification denies that
 * candidate as `scope-denied`, naming its candidate id and every violating path before
 * the checker runs. The candidate is never promoted: no receipt, no publication, no merge
 * eligibility, and the assigned ref stays at base.
 */
async function expectScopeDeniedCandidate(s: Scene, violating: readonly string[]): Promise<void> {
  const captured = await s.service.captureCandidate(s.assignment, s.payload);
  if ("state" in captured) throw new Error(`expected a captured candidate, got ${captured.state}`);
  for (const file of violating) expect(spawnSync("git", ["cat-file", "-e", `${captured.candidateId}:${file}`], { cwd: s.repo }).status).toBe(0);
  expect(git(s.repo, ["for-each-ref", "--format=%(objectname)", "refs/afw/quarantine"])).toBe(captured.candidateId);
  const verdict = await s.service.verifyCandidate(s.assignment, captured);
  expect(verdict.verdict).toBe("scope-denied");
  if (verdict.verdict !== "scope-denied") throw new Error("unreachable");
  expect(verdict.denial.candidateId).toBe(captured.candidateId);
  const evidence = verdict.denial.evidence as { reason: string; violations: { path: string | null }[] };
  expect(evidence.reason).toBe("scope-denied");
  expect(evidence.violations.map(v => v.path).sort()).toEqual([...violating].sort());
  expect(s.checker.ran).toBe(false);
  expect(git(s.repo, ["rev-parse", "assigned"])).toBe(s.base);
  const recorded = s.journal.readAll();
  const denied = recorded.find(row => row.kind === "verification-denied") as { candidateId?: string; outcome?: string } | undefined;
  expect(denied).toMatchObject({ candidateId: captured.candidateId, outcome: "scope-denied" });
  expect(kinds(s.journal)).toEqual(["run-open", "dispatch", "writer-fenced", "candidate", "verification-denied"]);
  // Never promoted: there is no receipt to publish, and the candidate is not mergeable.
  expect((await s.service.merge({ integrationBase: s.base, destination: "integration", commits: [captured.candidateId] })).merged).toBe(false);
  expect(spawnSync("git", ["rev-parse", "--verify", "integration"], { cwd: s.repo }).status).not.toBe(0);
  expect(git(s.repo, ["for-each-ref", "--format=%(objectname)", "refs/afw/quarantine"])).toBe(captured.candidateId);
  expect(kinds(s.journal)).not.toContain("receipt");
  expect(kinds(s.journal)).not.toContain("publication");
}
function reconcileDone(scene: Scene, receipt: CommitReceipt, candidateId: string): JournalRecord {
  const { kind: _k, format: _f, ...receiptBody } = { ...receipt, kind: "receipt", format: FORMAT } as Record<string, unknown>;
  return {
    kind: "reconcile", format: FORMAT, runId: scene.assignment.runId, opId: scene.assignment.opId, attemptId: scene.assignment.attemptId,
    resolution: "done", receipt: receiptBody, publication: { runId: scene.assignment.runId, opId: scene.assignment.opId, attemptId: scene.assignment.attemptId, branch: "assigned", candidateId },
  } as unknown as JournalRecord;
}

describe.skipIf(!HAVE_GIT)("supervisor-owned commit service (section 7.3)", () => {
  // Plain: 2665 / 2442 / 2554 ms on Windows, 167 ms on WSL2; spawns processes.
  test("the full durable sequence captures, verifies, publishes and settles a checkout-only writer", async () => {
    const s = scene("happy");
    await s.service.bindAssignment(s.assignment);
    const candidate = await capture(s);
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
  }, REAL_GIT_TIMEOUT_MS);

  // Plain: 1784 / 1672 / 1765 ms on Windows, 127 ms on WSL2; spawns processes.
  test("a failing checker issues no receipt, leaves the ref at base, and makes reconcile done impossible (F47)", async () => {
    const s = scene("failing-checker", { checker: new StubChecker(() => failResult(1, { reason: "assertion-failed" })) });
    const candidate = await capture(s);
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
  }, REAL_GIT_TIMEOUT_MS);

  // Plain: 2067 / 2099 / 2087 ms on Windows, 146 ms on WSL2; spawns processes.
  test("an unexpected in-checkout file denies the whole candidate and leaves the ref at base (F48)", async () => {
    const s = scene("unexpected-file", { files: { "answer.txt": "four\n", "sneak.txt": "exfiltrate\n" } });
    await expectScopeDeniedCandidate(s, ["sneak.txt"]);
  }, REAL_GIT_TIMEOUT_MS);

  // Plain: 2830 / 2617 / 2745 ms on Windows, 170 ms on WSL2; spawns processes.
  test("the receipt is derived by the trusted side despite a false no-effect claim, and only the verified commit merges (F49)", async () => {
    // The 'worker' claims no effect; the trusted capture finds the real answer.txt.
    const s = scene("false-no-effect");
    const candidate = await s.service.captureCandidate(s.assignment, s.payload, { reportedEffect: "none" });
    if ("state" in candidate) throw new Error(candidate.state);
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
  }, REAL_GIT_TIMEOUT_MS);

  // Plain: 2809 / 2808 / 2900 ms on Windows, 181 ms on WSL2; spawns processes.
  test("merge refuses a commit that was never published, and refuses to enlarge the set via an unverified commit", async () => {
    const s = scene("merge-guard");
    const candidate = await capture(s);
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
  }, REAL_GIT_TIMEOUT_MS);

  // Plain: 317 / 298 / 332 ms on Windows, 37 ms on WSL2; spawns processes.
  test("bindAssignment refuses an assignment not durably bound to the dispatch", async () => {
    const s = scene("bind-guard");
    await expect(s.service.bindAssignment({ ...s.assignment, branch: "other" })).rejects.toThrow();
    await expect(s.service.bindAssignment({ ...s.assignment, permitted: [{ path: "x.txt", kinds: ["add"] }] })).rejects.toThrow();
  }, REAL_GIT_TIMEOUT_MS);

  // Plain: 387 / 361 / 369 ms on Windows, 36 ms on WSL2; spawns processes.
  test("captureCandidate refuses a payload whose digest differs from its value", async () => {
    const s = scene("payload-guard");
    await expect(s.service.captureCandidate(s.assignment, { value: "four", digest: digest("different") })).rejects.toThrow(/payload digest/);
  }, REAL_GIT_TIMEOUT_MS);

  // Plain: 985 / 954 / 995 ms on Windows, 72 ms on WSL2; spawns processes.
  test("publish refuses a receipt that was never recorded by the trusted side", async () => {
    const s = scene("publish-guard");
    const candidate = await capture(s);
    const receipt = {
      runId: s.assignment.runId, opId: s.assignment.opId, attemptId: s.assignment.attemptId, branch: "assigned",
      candidateId: candidate.candidateId, tree: candidate.tree, expectedBase: s.base, scopeDigest: digest(s.assignment.permitted),
      fullDiffDigest: candidate.fullDiffDigest, payloadDigest: s.payload.digest, checker: s.assignment.checker,
      checkerOutcome: { outcome: "pass", exitCode: 0, evidence: {}, evidenceDigest: digest({}) },
    } as CommitReceipt;
    // No verifyCandidate call: the receipt is absent from the journal.
    expect((await s.service.publish(receipt)).published).toBe(false);
    expect(git(s.repo, ["rev-parse", "assigned"])).toBe(s.base);
  }, REAL_GIT_TIMEOUT_MS);
});

describe.skipIf(!HAVE_GIT)("fenced capture and recovery controls", () => {
  // Plain: 1096 / 1070 / 1138 ms on Windows, 83 ms on WSL2; spawns processes.
  test("a completed reply from a held worker keeps capture pending", async () => {
    const s = scene("held", { held: true });
    expect(await s.service.captureCandidate(s.assignment, s.payload)).toEqual({ state: "pending" });
    const releaseWorker = Promise.withResolvers<void>();
    let exited = false;
    const worker = releaseWorker.promise.then(() => {
      writeFileSync(path.join(s.checkout, "answer.txt"), "last worker write");
      exited = true;
    });
    const supervisor = new FixtureCommitService(s.journal, s.repo, new TrustedWriterVerification(s.repo, s.checker), {
      observe: a => exited ? { runId: a.runId, opId: a.opId, attemptId: a.attemptId,
        observation: "terminated", evidenceDigest: digest(["fixture-exit", a.attemptId]) } : undefined,
    });
    expect(await supervisor.captureCandidate(s.assignment, s.payload)).toEqual({ state: "pending" });
    expect(kinds(s.journal)).toEqual(["run-open", "dispatch"]);
    releaseWorker.resolve();
    await worker;
    const captured = await supervisor.captureCandidate(s.assignment, s.payload);
    if ("state" in captured) throw new Error(captured.state);
    expect(git(s.repo, ["show", captured.candidateId + ":answer.txt"])).toBe("last worker write");
  }, REAL_GIT_TIMEOUT_MS);

  // Plain: 1001 / 999 / 1039 ms on Windows, 74 ms on WSL2; spawns processes.
  test("F49 a clean checkout with a written claim settles from the inspected tree", async () => {
    const s = scene("clean", { files: {} });
    const result = await s.service.captureCandidate(s.assignment, s.payload, { reportedEffect: "written" });
    expect(result).toEqual({ state: "unchanged" });
    expect(kinds(s.journal)).toEqual(["run-open", "dispatch", "writer-fenced", "effect-disposition", "settle"]);
    expect(s.journal.readAll().at(-1)).toMatchObject({ value: s.payload.value, sideEffect: "none" });
    expect(git(s.repo, ["rev-parse", "assigned"])).toBe(s.base);
    expect(git(s.repo, ["for-each-ref", "refs/afw/quarantine"])).toBe("");
  }, REAL_GIT_TIMEOUT_MS);

  // Plain: 1793 / 1726 / 1790 ms on Windows, 135 ms on WSL2; spawns processes.
  test("the transport-observed model rides on the tagged settlement (round-7 observedModel); a blank one is never recorded", async () => {
    const s = scene("observed-model", { files: {} });
    expect(await s.service.captureCandidate(s.assignment, s.payload, { reportedEffect: "none", observedModel: "peer-model-1" }))
      .toEqual({ state: "unchanged" });
    expect(s.journal.readAll().at(-1)).toMatchObject({ kind: "settle", sideEffect: "none", observedModel: "peer-model-1" });
    const blank = scene("observed-model-blank", { files: {} });
    await blank.service.captureCandidate(blank.assignment, blank.payload, { reportedEffect: "none", observedModel: "  " });
    expect(blank.journal.readAll().at(-1)).not.toHaveProperty("observedModel");
  }, REAL_GIT_TIMEOUT_MS);

  // Plain: 367 / 393 / 406 ms on Windows, 36 ms on WSL2; spawns processes.
  test("no-change evidence must identify the recorded attempt and base tree", () => {
    const s = scene("no-change-evidence", { files: {} });
    const { runId, opId, attemptId } = s.assignment;
    const binding = { format: FORMAT, runId, opId, attemptId };
    s.journal.append({ ...binding, kind: "writer-fenced", observation: "terminated", evidenceDigest: digest("fixture exit") });
    expect(() => s.journal.append({ ...binding, kind: "effect-disposition", effect: "none", evidenceDigest: digest("different checkout") })).toThrow(/no-change/);
  }, REAL_GIT_TIMEOUT_MS);

  // Plain: 2058 / 1935 / 2046 ms on Windows, 150 ms on WSL2; spawns processes.
  test("a permitted artifact alongside an ignored sibling: the ignored file is captured too and the candidate is denied", async () => {
    const s = scene("ignored", { files: { "answer.txt": "four", "extra.cache": "ignored" } });
    writeFileSync(path.join(s.repo, ".git", "info", "exclude"), "*.cache\n");
    // An ignore rule never hides a worker's in-checkout file from the capture.
    await expectScopeDeniedCandidate(s, ["extra.cache"]);
  }, REAL_GIT_TIMEOUT_MS);

  // Plain: 630 / 603 / 607 ms on Windows, 54 ms on WSL2; spawns processes.
  test("an unsafe artifact never enters Git objects, journal or the checker", async () => {
    const marker = randomUUID();
    const s = scene("unsafe", { marker, files: { "answer.txt": marker } });
    const blob = git(s.repo, ["hash-object", path.join(s.checkout, "answer.txt")]);
    const result = await s.service.captureCandidate(s.assignment, s.payload);
    expect(result).toEqual({ state: "denied", reason: "credential-bearing-input" });
    expect(spawnSync("git", ["cat-file", "-e", blob], { cwd: s.repo }).status).not.toBe(0);
    expect(git(s.repo, ["for-each-ref", "refs/afw/quarantine"])).toBe("");
    expect(git(s.repo, ["rev-parse", "assigned"])).toBe(s.base);
    expect(readFileSync(s.journal.path, "utf8")).not.toContain(marker);
    expect(s.checker.ran).toBe(false);
  }, REAL_GIT_TIMEOUT_MS);

  // Plain: 435 / 451 / 460 ms on Windows, 40 ms on WSL2; spawns processes.
  test("a changed assigned tip blocks capture and checker invocation", async () => {
    const s = scene("moved");
    const unexpected = git(s.repo, ["commit-tree", s.base + "^{tree}", "-p", s.base, "-m", "other"]);
    git(s.repo, ["update-ref", "refs/heads/assigned", unexpected, s.base]);
    await expect(s.service.captureCandidate(s.assignment, s.payload)).rejects.toThrow(/base/);
    expect(kinds(s.journal)).not.toContain("candidate");
    expect(s.checker.ran).toBe(false);
  }, REAL_GIT_TIMEOUT_MS);

  // Plain: 1053 / 1006 / 1176 ms on Windows, 75 ms on WSL2; spawns processes.
  test("capture uses its durable assignment while waiting for launcher evidence", async () => {
    const s = scene("retained-scope");
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const supervisor = new FixtureCommitService(s.journal, s.repo, new TrustedWriterVerification(s.repo, s.checker), {
      observe: async a => {
        started.resolve();
        await release.promise;
        return { runId: a.runId, opId: a.opId, attemptId: a.attemptId, observation: "terminated", evidenceDigest: digest("fixture exit") };
      },
    });
    const capture = supervisor.captureCandidate(s.assignment, s.payload);
    await started.promise;
    s.assignment.permitted.length = 0;
    release.resolve();
    const result = await capture;
    expect("candidateId" in result).toBe(true);
    expect(s.journal.readAll().at(-1)?.kind).toBe("candidate");
  }, REAL_GIT_TIMEOUT_MS);

  // Plain: 2032 / 1922 / 1983 ms on Windows, 130 ms on WSL2; spawns processes.
  test("capture and verification retry reuse their durable checkpoints", async () => {
    let runs = 0;
    const s = scene("retry", { checker: new StubChecker(() => { runs++; return passResult({}); }) });
    const candidate = await capture(s);
    writeFileSync(path.join(s.checkout, "answer.txt"), "late edit");
    expect(await capture(s)).toEqual(candidate);
    const first = await s.service.verifyCandidate(s.assignment, candidate);
    expect(await s.service.verifyCandidate(s.assignment, candidate)).toEqual(first);
    expect(runs).toBe(1);
    expect(kinds(s.journal).filter(kind => kind === "candidate")).toHaveLength(1);
    expect(git(s.repo, ["for-each-ref", "--format=%(objectname)", "refs/afw/quarantine"])).toBe(candidate.candidateId);
  }, REAL_GIT_TIMEOUT_MS);

  // Plain: 1647 / 1547 / 1632 ms on Windows, 119 ms on WSL2; spawns processes.
  test("a detached altered payload cannot reach the checker under the original digest", async () => {
    let observed: unknown;
    const s = scene("detached", { value: { nested: ["original"] }, checker: new StubChecker(inv => { observed = inv.payload; return passResult({}); }) });
    const candidate = await capture(s);
    (candidate.payload.value as { nested: string[] }).nested[0] = "modified";
    const verdict = await s.service.verifyCandidate(s.assignment, candidate);
    expect(observed).toEqual({ nested: ["original"] });
    if (verdict.verdict !== "pass") throw new Error("expected pass");
    expect(verdict.receipt.payloadDigest).toBe(digest(observed));
  }, REAL_GIT_TIMEOUT_MS);

  // Plain: 366 / 358 / 378 ms on Windows, 37 ms on WSL2; spawns processes.
  test("a witness for a different attempt leaves the checkout pending", async () => {
    const s = scene("wrong-witness");
    const wrong = new FixtureCommitService(s.journal, s.repo, new TrustedWriterVerification(s.repo, s.checker), {
      observe: a => ({ runId: a.runId, opId: a.opId, attemptId: a.attemptId + "-peer", observation: "terminated", evidenceDigest: digest("peer exit") }),
    });
    expect(await wrong.captureCandidate(s.assignment, s.payload)).toEqual({ state: "pending" });
    expect(kinds(s.journal)).toEqual(["run-open", "dispatch"]);
  }, REAL_GIT_TIMEOUT_MS);

  // Plain (slowest of 2 cases: "checker pass report is projected through writer, durable ..."): 2037 / 1954 / 1973 ms on Windows, 135 ms on WSL2; spawns processes.
  test.each(["pass", "fail"])("checker %s report is projected through writer, durable journal and redelivery", async outcome => {
    const marker = randomUUID();
    const checker = new StubChecker(() => outcome === "pass" ? passResult({ priorWorkerText: marker }) : failResult(1, { priorWorkerText: marker }));
    const s = scene("project-report", { marker, checker });
    const candidate = await capture(s);
    const first = await s.service.verifyCandidate(s.assignment, candidate);
    const again = await s.service.verifyCandidate(s.assignment, candidate);
    expect(again).toEqual(first);
    for (const text of [JSON.stringify(first), JSON.stringify(again), readFileSync(s.journal.path, "utf8")]) {
      expect(text).not.toContain(marker);
      expect(text).toContain("priorWorkerText");
    }
    if (first.verdict === "pass") expect((await s.service.publish(first.receipt)).published).toBe(true);
    else expect(git(s.repo, ["rev-parse", "assigned"])).toBe(s.base);
  }, REAL_GIT_TIMEOUT_MS);

  // Plain (slowest of 3 cases: "two resumers observe the exact checkpoint across both sid..."): 5413 / 4666 / 4770 ms on Windows, 326 ms on WSL2; spawns processes.
  test.each(["writer-fenced", "candidate", "receipt"])("two resumers observe the exact checkpoint across both sides of %s fsync", async cut => {
    for (const side of ["before", "after"]) {
      const s = scene("cut-" + side);
      const original = Journal.prototype.append;
      const write = spyOn(Journal.prototype, "append").mockImplementation(function(this: Journal, record: unknown) {
        const atCut = (record as {kind: string}).kind === cut;
        if (atCut && side === "before") throw new Error("simulated exit");
        original.call(this, record);
        if (atCut && side === "after") throw new Error("simulated exit");
      });
      try {
        await expect((async () => {
          const candidate = await capture(s);
          await s.service.verifyCandidate(s.assignment, candidate);
        })()).rejects.toThrow("simulated exit");
      } finally {
        write.mockRestore();
      }
      let checks = 0;
      const checker = new StubChecker(() => { checks++; return passResult({ inspected: true }); });
      async function resume() {
        const reader = new Journal(s.journal.path, s.repo);
        const records = reader.readAll();
        const decision = recoverWrittenEffect(records, s.assignment, { refTip: () => git(s.repo, ["rev-parse", "assigned"]) });
        if (decision.action === "block") return;
        const service = new FixtureCommitService(reader, s.repo, new TrustedWriterVerification(s.repo, checker));
        if (decision.action === "verify") {
          const verdict = await service.verifyCandidate(s.assignment, decision.candidate);
          if (verdict.verdict !== "pass") throw new Error("expected receipt");
        }
      }
      const race = await Promise.allSettled([resume(), resume()]);
      expect(race.some(result => result.status === "fulfilled")).toBe(true);
      await resume();
      const checkpointed = cut === "receipt" || (cut === "candidate" && side === "after");
      const rows = s.journal.readAll();
      expect(rows.filter(row => row.kind === "receipt")).toHaveLength(checkpointed ? 1 : 0);
      expect(checks).toBe(checkpointed && !(cut === "receipt" && side === "after") ? 1 : 0);
      const candidate = rows.find(row => row.kind === "candidate");
      const retained = git(s.repo, ["for-each-ref", "--format=%(objectname)", "refs/afw/quarantine"]);
      expect(retained).toBe(candidate?.candidateId ?? "");
      expect(git(s.repo, ["rev-parse", "assigned"])).toBe(s.base);
    }
  }, BUDGET_60_S);

  // Plain: 6394 / 6348 / 6125 ms on Windows, 378 ms on WSL2; spawns processes.
  test("merge applies two independent approved diffs to the integration base", async () => {
    const s = scene("independent");
    const a = await publishFirst(s);
    const b = await addPublishedWriter(s, { "other.txt": "two" }, [{ path: "other.txt", kinds: ["add"] }]);
    const merge = await s.service.merge({ integrationBase: s.base, destination: "integrated", commits: [a, b] });
    expect(merge.merged).toBe(true);
    expect(git(s.repo, ["ls-tree", "-r", "--name-only", "integrated"])).toBe("answer.txt\nother.txt\nseed.txt");
    expect(git(s.repo, ["show", "integrated:other.txt"])).toBe("two");
    expect(git(s.repo, ["show", "integrated:answer.txt"])).toBe("four");
  }, BUDGET_90_S);

  // Plain: 5519 / 5541 / 5607 ms on Windows, 355 ms on WSL2; spawns processes.
  test("overlapping approved edits cannot be accepted even when the configured merge driver resolves them", async () => {
    const s = scene("overlap", { baseFiles: { "seed.txt": "base\n", ".gitattributes": "seed.txt merge=keep\n" },
      files: { "seed.txt": "first\n" }, permitted: [{ path: "seed.txt", kinds: ["modify"] }] });
    git(s.repo, ["config", "merge.keep.driver", "true"]);
    const a = await publishFirst(s);
    const b = await addPublishedWriter(s, { "seed.txt": "second\n" }, [{ path: "seed.txt", kinds: ["modify"] }]);
    const merge = await s.service.merge({ integrationBase: s.base, destination: "integrated", commits: [a, b] });
    expect(merge.merged).toBe(false);
    expect(git(s.repo, ["for-each-ref", "refs/heads/integrated"])).toBe("");
  }, BUDGET_60_S);

  // Plain: 6118 / 5842 / 6059 ms on Windows, 385 ms on WSL2; spawns processes.
  test("directory rename inference cannot move another writer's file to an unapproved path", async () => {
    const s = scene("directory-rename", { baseFiles: { "old/item.txt": "moved\n" },
      files: { "old/item.txt": null, "new/item.txt": "moved\n" },
      permitted: [{ path: "old/item.txt", kinds: ["rename"] }, { path: "new/item.txt", kinds: ["rename"] }] });
    git(s.repo, ["config", "merge.directoryRenames", "true"]);
    const a = await publishFirst(s);
    const b = await addPublishedWriter(s, { "old/extra.txt": "other\n" }, [{ path: "old/extra.txt", kinds: ["add"] }]);
    const proposed = git(s.repo, ["merge-tree", "--write-tree", "--merge-base=" + s.base, a, b]).split("\n")[0]!;
    expect(git(s.repo, ["ls-tree", "-r", "--name-only", proposed])).toContain("new/extra.txt");
    const merge = await s.service.merge({ integrationBase: s.base, destination: "integrated", commits: [a, b] });
    expect(merge).toMatchObject({ merged: false, reason: "Merge tree differs from the approved changes" });
    expect(git(s.repo, ["for-each-ref", "refs/heads/integrated"])).toBe("");
  }, BUDGET_90_S);

  // Plain: 1414 / 1307 / 1658 ms on Windows, 79 ms on WSL2; spawns processes.
  test("capture places the index under this run when process temp points elsewhere", async () => {
    const s = scene("index-location");
    const trace = path.join(path.dirname(s.checkout), "commands.jsonl");
    const keys = ["GIT_TRACE2_EVENT", "GIT_TRACE2_ENV_VARS", "TEMP", "TMP", "TMPDIR"];
    const previous = keys.map(key => process.env[key]);
    const elsewhere = path.join(path.dirname(s.checkout), "unrelated-temp");
    mkdirSync(elsewhere);
    try {
      process.env.GIT_TRACE2_EVENT = trace;
      process.env.GIT_TRACE2_ENV_VARS = "GIT_INDEX_FILE";
      for (const key of ["TMP", "TEMP", "TMPDIR"]) process.env[key] = elsewhere;
      await capture(s);
    } finally {
      keys.forEach((key, i) => { if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i]; });
    }
    const events = readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const indexes = events.filter(row => row.param === "GIT_INDEX_FILE").map(row => String(row.value));
    expect(indexes.length).toBeGreaterThan(0);
    for (const index of indexes) {
      expect(path.relative(path.join(process.env.AFW_WORK_ROOT!, "tmp", s.assignment.runId), index).split(path.sep)[0]).toStartWith("index-");
    }
  }, REAL_GIT_TIMEOUT_MS);

  // Plain: 3915 / 3508 / 3693 ms on Windows, 252 ms on WSL2; spawns processes.
  test("durable denial and post-receipt revocation close verification and promotion", async () => {
    let calls = 0;
    const denied = scene("retry-denial", { checker: new StubChecker(() => { calls++; return failResult(1, { reason: "failed" }); }) });
    const candidate = await capture(denied);
    const first = await denied.service.verifyCandidate(denied.assignment, candidate);
    expect(await denied.service.verifyCandidate(denied.assignment, candidate)).toEqual(first);
    expect(calls).toBe(1);
    const s = scene("revoked-after-check");
    const found = await capture(s);
    const passed = await s.service.verifyCandidate(s.assignment, found);
    if (passed.verdict !== "pass") throw new Error("expected receipt");
    const { runId, opId, attemptId } = s.assignment;
    s.journal.append({ kind: "revocation", format: FORMAT, runId, opId, attemptId, cause: "stop" });
    await expect(s.service.verifyCandidate(s.assignment, found)).rejects.toThrow(/revoked/);
    expect((await s.service.publish(passed.receipt)).published).toBe(false);
    expect(git(s.repo, ["rev-parse", "assigned"])).toBe(s.base);
  }, BUDGET_60_S);

  // Plain (slowest of 2 cases: "a deadline checker leaves a typed durable denial"): 2029 / 1966 / 2007 ms on Windows, 284 ms on WSL2; spawns processes, waits on a timer.
  test.each(["deadline", "null"])("a %s checker leaves a typed durable denial", async kind => {
    const dir = mkdtempSync(path.join(suitesRoot(), "process-denial-"));
    const command = path.join(dir, "checker.mjs");
    const program = kind === "null" ? "console.log('null')" : "setTimeout(() => process.exit(0), 3000)";
    writeFileSync(command, program);
    const checkerDigest = "sha-256:" + createHash("sha256").update(program).digest("hex");
    const runner = new ProcessCheckerRunner({ resolve: () => ({ command }), timeoutMs: kind === "deadline" ? 150 : 2000 });
    const s = scene("process-denial", { checkerDigest, checker: new StubChecker(inv => runner.run(inv)) });
    const candidate = await capture(s);
    let ticks = 0;
    const timer = setInterval(() => ticks++, 10);
    try {
      expect((await s.service.verifyCandidate(s.assignment, candidate)).verdict).toBe("checker-failed");
    } finally {
      clearInterval(timer);
    }
    if (kind === "deadline") expect(ticks).toBeGreaterThan(0);
    expect(s.journal.readAll().at(-1)).toMatchObject({ kind: "verification-denied", outcome: "checker-failed",
      evidence: { reason: kind === "null" ? "invalid-checker-report" : "checker-deadline" } });
    expect(git(s.repo, ["rev-parse", "assigned"])).toBe(s.base);
  }, REAL_GIT_TIMEOUT_MS);
});

// Plain: 443 / 432 / 437 ms on Windows, 40 ms on WSL2; spawns processes.
test.skipIf(!HAVE_GIT)("a stale job or missing fence evidence leaves capture pending before a checkout read", async () => {
  const { LauncherFenceSource } = await import("../src/boundary/fence-witness.ts");
  const s = scene("stale-job", { held: true });
  const owner = "job-for-this-attempt";
  for (const [job, evidence] of [[owner, ""], ["other-job", "terminated tree"]] as const) {
    const source = new LauncherFenceSource({ provisioning: "offline-observer",
      observe: () => ({ jobObject: job, challenge: "current-generation", assignment: s.assignment, observation: "terminated", evidence }),
    }, fixtureFenceBinding(s.assignment, owner), () => { throw new Error("unexpected lease release"); });
    const service = new SupervisorCommitService(s.journal, s.repo, new TrustedWriterVerification(s.repo, s.checker), source);
    expect(await service.captureCandidate(s.assignment, s.payload)).toEqual({ state: "pending" });
  }
  expect(s.journal.readAll().some(row => row.kind === "writer-fenced" || row.kind === "candidate")).toBe(false);
}, REAL_GIT_TIMEOUT_MS);


// Plain: 465 / 438 / 475 ms on Windows, 42 ms on WSL2; spawns processes.
test.skipIf(!HAVE_GIT)("same operation ids cannot admit an unissued fence from a different checkout, grant, inputs or job incarnation", async () => {
  const s = scene("foreign-incarnation", { held: true });
  const sameIds = { runId: s.assignment.runId, opId: s.assignment.opId, attemptId: s.assignment.attemptId };
  const other = { ...s.assignment, inputDigest: digest("peer inputs") };
  for (const previous of [false, true]) {
    const source = { observe: () => ({ ...sameIds, observation: "terminated" as const,
      assignmentDigest: digest(other), checkout: s.checkout + "-peer", grantCanonical: "read-only",
      jobObject: "retired-job", challenge: "retired-challenge", evidenceDigest: digest("old worker exited") }) };
    if (previous) s.journal.append({ ...sameIds, format: FORMAT, kind: "writer-fenced", observation: "terminated",
      evidenceDigest: digest("old worker exited") });
    const service = new SupervisorCommitService(s.journal, s.repo, new TrustedWriterVerification(s.repo, s.checker), source);
    expect(await service.captureCandidate(s.assignment, s.payload)).toEqual({ state: "pending" });
    expect(s.journal.readAll().some(row => row.kind === "candidate")).toBe(false);
  }
}, REAL_GIT_TIMEOUT_MS);
