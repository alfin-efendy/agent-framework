// Git test-double harness for driving the REAL supervisor-owned commit service
// (spec section 7.3) offline, against a temporary local git repository under the
// external work root. It builds a worker checkout, writes the worker's effect into
// it, records the durable dispatch+assignment, and exposes the real
// `SupervisorCommitService` so a fixture drives the full durable sequence —
// capture (from the real checkout), verify (section 7.4), CAS-publish, merge — and
// asserts the trusted-side outcome, quarantine, ref/cache state and integration
// tree. The real OS fence is unprovisioned offline, so the launcher-issued fence is
// supplied via a fixture fence source accepted through a `bun:test` spy on
// `observeIssuedFence` (works under both `bun test` and `bun run`); the real
// os-enforced fence witness is proven only on the Windows runner (GATE-2/GATE-3).

import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { spyOn } from "bun:test";
import {
  Journal,
  ProcessCheckerRunner,
  SupervisorCommitService,
  TrustedWriterVerification,
  effectIdentity,
  failResult,
  logicalCallIdentity,
  passResult,
  recoverWrittenEffect,
  type CandidateCapture,
  type CheckerInvocation,
  type CheckerResult,
  type CheckerRunner,
  type CommitReceipt,
  type OperationAssignment,
} from "@afw/workflow";
import type { JournalRecord } from "@afw/schemas";
import * as launcherBoundary from "../../../packages/workflow/src/boundary/os-launcher.ts";
import { gitDoubleRoot } from "./candidates.ts";

export { recoverWrittenEffect, passResult, failResult };
export type { CandidateCapture, CommitReceipt, OperationAssignment, CheckerInvocation, CheckerResult };

const FORMAT = "afw-journal/phase-1" as const;
export const digest = (value: unknown): string => "sha-256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function gitAvailable(): boolean {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
export const HAVE_GIT = gitAvailable();

const COMMITTER = {
  GIT_AUTHOR_NAME: "afw-cs", GIT_AUTHOR_EMAIL: "cs@afw.local",
  GIT_COMMITTER_NAME: "afw-cs", GIT_COMMITTER_EMAIL: "cs@afw.local", GIT_CONFIG_NOSYSTEM: "1",
};

export function git(repo: string, args: readonly string[], env?: NodeJS.ProcessEnv): string {
  const result = spawnSync("git", ["--no-replace-objects", ...args], { cwd: repo, encoding: "utf8", windowsHide: true, env: { ...process.env, ...COMMITTER, ...env } });
  if ((result.status ?? 1) !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return (result.stdout ?? "").trim();
}

/** A stub checker runner with an injected outcome, so the scope/receipt logic is isolated. */
export class StubChecker implements CheckerRunner {
  ran = false;
  seen: CheckerInvocation | undefined;
  constructor(private readonly produce: (inv: CheckerInvocation) => CheckerResult | Promise<CheckerResult>) {}
  admitsPin(checker: CheckerInvocation["checker"]): boolean {
    return checker.id === "check-answer" && checker.revision === 1 && checker.digest === digest("checker");
  }
  async run(inv: CheckerInvocation): Promise<CheckerResult> {
    this.ran = true;
    this.seen = inv;
    return this.produce(inv);
  }
}

type Dispatch = Extract<JournalRecord, { kind: "dispatch"; format: string }>;
type FenceSource = NonNullable<ConstructorParameters<typeof SupervisorCommitService>[3]>;

// Install a single spy on `observeIssuedFence` that accepts fixture fence sources
// (the real OS launcher is unprovisioned offline) and otherwise falls through to the
// genuine implementation. Lazy + persistent: it only affects registered sources.
const fixtureSources = new WeakSet<FenceSource>();
let spyInstalled = false;
const genuine = launcherBoundary.observeIssuedFence;
function ensureSpy(): void {
  if (spyInstalled) return;
  spyInstalled = true;
  spyOn(launcherBoundary, "observeIssuedFence").mockImplementation(async (worker, assignment, checkout, boundGrant) => {
    if (!worker || !fixtureSources.has(worker as FenceSource)) return genuine(worker, assignment, checkout, boundGrant);
    const witness = await (worker as FenceSource).observe(assignment);
    return witness ? { ...witness, bindingDigest: digest(assignment) } : undefined;
  });
}

/** A commit service whose fixture fence source is accepted through the spy. */
export class FixtureCommitService extends SupervisorCommitService {
  constructor(...args: ConstructorParameters<typeof SupervisorCommitService>) {
    super(...args);
    const source = args[3];
    if (source) {
      fixtureSources.add(source);
      ensureSpy();
    }
  }
}

export interface Scene {
  readonly repo: string;
  readonly base: string;
  readonly checkout: string;
  readonly journal: Journal;
  readonly service: FixtureCommitService;
  readonly assignment: OperationAssignment;
  readonly dispatch: JournalRecord;
  readonly payload: CandidateCapture["payload"];
  readonly checker: StubChecker;
}

const GRANT = { level: "workspace-write", tools: { allow: [], deny: [] }, network: "off", enforcement: { filesystem: "os-sandbox" } };

/** Stand up a repo, assigned branch, worker checkout, journal header+dispatch, and the real service. */
export function scene(label: string, options: {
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
  const dir = mkdtempSync(path.join(gitDoubleRoot(), `cs-${label}-`));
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
  const indexDir = mkdtempSync(path.join(gitDoubleRoot(), "cs-index-"));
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
  const journal = new Journal(path.join(runDir, "journal.jsonl"), repo);
  const value = options.value ?? "four";
  const payload = { value, digest: digest(value) };

  const deadlineAt = Date.now() + 600_000;
  const position = { parentPath: "root", callSite: "0", occurrence: 0 };
  const permitted = options.permitted ?? [{ path: "answer.txt", kinds: ["add"] as const }];
  const checkerIdentity = { id: "check-answer", revision: 1, digest: options.checkerDigest ?? digest("checker") };
  const draft = {
    kind: "dispatch", format: FORMAT, runId, opId, attemptId,
    callIdentity: logicalCallIdentity(position), effectIdentity: effectIdentity(runId, position, 0),
    driver: "fixture", driverVersion: "1", route: "local", model: "local", effort: "low", prompt: "write the file",
    options: typeof value === "string" ? {} : { schema: true }, attachments: [], worktree: { path: checkout, owner: runId, baseCommit: base }, resolvedGrant: GRANT,
    outputSource: typeof value === "string" ? "text" : "native", deadlineAt, admissionOrder: 0, inputDigest: "",
    assignment: { runId, opId, attemptId, branch: "assigned", expectedBase: base, permitted, checker: checkerIdentity, inputDigest: "", deadlineAt },
  };
  const inputDigest = Journal.inputDigest(digest({}), draft as unknown as Dispatch);
  const assignment = { runId, opId, attemptId, branch: "assigned", expectedBase: base, permitted, checker: checkerIdentity, inputDigest, deadlineAt } as OperationAssignment;
  const dispatch = { ...draft, inputDigest, assignment } as unknown as JournalRecord;

  journal.append({
    format: FORMAT, kind: "run-open", runId, script: { id: "entry", hash: digest("script") }, args: {},
    argsIdentity: digest({}), callerGrant: GRANT, projectPolicy: GRANT, resolvedGrant: GRANT,
    runCapabilityDigest: digest("binding"), budget: { mode: "standalone", total: 100, identity: runId },
  });
  journal.append(dispatch);

  const checker = options.checker ?? new StubChecker(() => passResult({ checked: "answer.txt" }));
  const fenceSource: FenceSource | undefined = options.held ? undefined : {
    observe: (a: OperationAssignment) => ({ runId: a.runId, opId: a.opId, attemptId: a.attemptId, observation: "terminated" as const, evidenceDigest: digest(["fixture-exit", a.attemptId]) }),
  };
  const service = new FixtureCommitService(journal, repo, new TrustedWriterVerification(repo, checker), fenceSource);
  return { repo, base, checkout, journal, service, assignment, dispatch, payload, checker };
}

export async function capture(s: Scene): Promise<CandidateCapture> {
  const captured = await s.service.captureCandidate(s.assignment, s.payload);
  if ("state" in captured) throw new Error(captured.state);
  return captured;
}

export async function publishFirst(s: Scene): Promise<string> {
  const candidate = await capture(s);
  const verdict = await s.service.verifyCandidate(s.assignment, candidate);
  if (verdict.verdict !== "pass") throw new Error(verdict.verdict);
  if (!(await s.service.publish(verdict.receipt)).published) throw new Error("publish failed");
  return candidate.candidateId;
}

/** Add a second published writer on its own branch/op (for the explicit two-commit merge). */
export async function addPublishedWriter(s: Scene, files: Record<string, string | null>, permitted: OperationAssignment["permitted"]): Promise<string> {
  const checkout = path.join(path.dirname(s.checkout), `checkout-${randomUUID().slice(0, 8)}`);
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
    assignment: { ...s.assignment, ...identity, branch: "second", permitted } } as Dispatch & { assignment: OperationAssignment };
  draft.inputDigest = Journal.inputDigest(digest({}), draft);
  (draft.assignment as { inputDigest: string }).inputDigest = draft.inputDigest;
  s.journal.append(draft as unknown as JournalRecord);
  const candidate = await s.service.captureCandidate(draft.assignment, s.payload);
  if ("state" in candidate) throw new Error(candidate.state);
  const verdict = await s.service.verifyCandidate(draft.assignment, candidate);
  if (verdict.verdict !== "pass") throw new Error(verdict.verdict);
  if (!(await s.service.publish(verdict.receipt)).published) throw new Error("second publish failed");
  return candidate.candidateId;
}

export function kinds(journal: Journal): string[] {
  return journal.readAll().map((row) => row.kind);
}

export function assignedTip(s: Scene): string {
  return git(s.repo, ["rev-parse", "assigned"]);
}

export function quarantineRefs(s: Scene): string {
  return git(s.repo, ["for-each-ref", "--format=%(objectname)", "refs/afw/quarantine"]);
}
