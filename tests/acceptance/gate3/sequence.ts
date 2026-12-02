// The GATE-3 writer sequence (spec 7.3, 7.4, 15 GATE-3): ONE implementation driven by
// the real legs (production drivers through the production daemon on the designated
// runner) and by the offline rehearsal (recording writers, real git, the live
// supervisor loop). Every number is read from an independent source.
//
//   1. the writer pair    two writers on two distinct routes, in independent checkouts,
//                         assigned refs, scopes and pinned checkers; each candidate passes
//                         the full-diff and payload check, its receipt is durable and the
//                         assigned ref is CAS-advanced to THAT exact commit;
//   2. negative writers   a writer whose pinned checker fails and a writer that adds an
//                         unexpected in-checkout file; after TAKEOVER (a fresh supervisor)
//                         their refs are at base and their denied candidates are inspected;
//   3. the race           a passing writer interrupted at each durable publication boundary,
//                         two resumers racing `afw resume`; one publication, zero redispatch;
//   4. the merge          `afw merge` of exactly the two verified ids after refused merges of
//                         an unverified change and an extra ancestor; the introduced commits
//                         and the full tree are compared with the checked diffs on the base.

import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import * as path from "node:path";
import type { RunResult } from "@afw/workflow";
import { childEnv } from "../lib/env.ts";
import { CUT_BOUNDARIES, CUT_EXIT_CODE, CUT_TABLE, type CutBoundary, type CutPlan } from "./cutting.ts";
import {
  EXTRA_ANCESTOR_FILE, pairScript, singleWriterScript, STRAY_FILE, UNVERIFIED_FILE,
  WRITER_ALPHA, WRITER_BETA, WRITER_DELTA, WRITER_EPSILON, WRITER_GAMMA, type WriterSpec,
} from "./fixtures/scoped.ts";
import {
  appliedDiffTree, changedPaths, git, introducedCommits, parentsOf, refMoves, refTip, treeFiles, treeOf, unverifiedCommit,
  type TreeFile,
} from "./rehearsal/git.ts";
import {
  assignmentOf, commitJournalFile, readJournal, runJournalFile, sceneScratch, WRITER_GRANT,
  type ComposedScene, type SceneSpec,
} from "./rehearsal/scene.ts";
import {
  WRITER_SEQUENCE_FORMAT, type MergeEvidence, type NegativeEvidence, type RaceEvidence, type RecordSource,
  type WriterEvidence, type WriterSequenceRecord,
} from "./records.ts";

/** One writer route of the pair: the exact verified route (driver, route, mode) and its harness. */
export interface WriterRoute {
  readonly driver: string;
  readonly route: string;
  readonly mode: string;
  readonly harness: string;
}

/**
 * How a sequence composes its supervisors. The rehearsal composes recording writers
 * over a scene; a real leg composes the production daemon (real launcher, production
 * drivers) through the injected daemon factory.
 */
export interface SequenceHost {
  readonly source: RecordSource;
  readonly revision: string;
  /** The two writer routes of the pair (distinct harnesses). */
  readonly routes: readonly [WriterRoute, WriterRoute];
  /** Create a fresh scene: a real repository at the fixture base and a work root. */
  newScene(label: string): SceneSpec;
  /** Compose a supervisor process over the scene (a fresh call is a fresh supervisor: takeover). */
  compose(scene: SceneSpec, options?: { readonly cut?: CutPlan }): Promise<ComposedScene>;
  /** Writer dispatches for one operation, from a source independent of the supervisor's verdict. */
  dispatches(scene: SceneSpec, writer: WriterSpec, runId: string, opId: string): number;
  /** The launcher issuance digests established for an operation (none without a launcher). */
  issuances(scene: SceneSpec, assignment: { readonly runId: string; readonly opId: string; readonly runIncarnation?: string }): string[];
  /** Interrupt a passing writer at `cut` and race two resumers; undefined when no race runner is composed. */
  readonly race?: (scene: SceneSpec, cut: CutBoundary, route: WriterRoute) => Promise<RaceRun>;
}

/** The raw outcome of one race (the sequence measures everything else itself). */
export interface RaceRun {
  readonly processModel: "cross-process" | "in-process";
  readonly runId: string;
  readonly capability: string;
  readonly originExit: number | null;
  readonly originStatus: string;
  readonly originPid: number | null;
  readonly resumers: ReadonlyArray<{ readonly code: number; readonly out: string; readonly err: string;
    readonly pid?: number; readonly startedAt?: number; readonly endedAt?: number }>;
  /** Snapshot taken after the origin stopped and before the resumers started. */
  readonly before: { readonly tip: string; readonly moves: number };
}

const statusOf = (out: string): string | null => /resume \S+: (\w+)/.exec(out)?.[1] ?? null;
const refusalOf = (err: string): string | null =>
  /run-locked/.test(err) ? "run-locked" : /error: ([a-z]+(?:-[a-z]+)*)/.exec(err)?.[1] ?? (err.trim() ? "error" : null);
const relativeTo = (scene: SceneSpec, file: string) => path.relative(scene.dir, file).split(path.sep).join("/");

/** Create a run through the receiver's top-level creation path and await it. */
async function createAndAwait(composed: ComposedScene, script: string, driverId: string, label: string):
    Promise<{ runId: string; capability: string; status: string; result?: RunResult }> {
  const created = await composed.daemon.supervisor.createDetachedRun(
    { script, scriptId: `gate3-${label}`, args: null, driverId }, WRITER_GRANT, { ceiling: WRITER_GRANT, deliver: async () => {} });
  try {
    const result = await created.completion;
    return { runId: created.runId, capability: created.capabilityToken, status: result.status, result };
  } catch {
    return { runId: created.runId, capability: created.capabilityToken, status: "rejected" };
  }
}

/** The op ids of a run's writer operations (from the run's commit journals). */
function writerOps(scene: SceneSpec, runId: string): string[] {
  const dir = path.join(scene.workRoot, "runs", runId, "commits");
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

function kinds(scene: SceneSpec, runId: string, opId: string): string[] {
  return readJournal(commitJournalFile(scene, runId, opId)).map((row) => String(row.kind));
}

/** The route that served an operation, from the run journal's dispatch row. */
function servedBy(scene: SceneSpec, runId: string, opId: string): string {
  const row = readJournal(runJournalFile(scene, runId)).find((r) => r.kind === "dispatch" && r["opId"] === opId);
  return typeof row?.["driver"] === "string" ? row["driver"] as string : "";
}

// ---- 1. the writer pair --------------------------------------------------------------

async function writerPair(host: SequenceHost, scene: SceneSpec, composed: ComposedScene) {
  const [a, b] = host.routes;
  const run = await createAndAwait(composed, pairScript(a.driver, b.driver), a.driver, "writer-pair");
  const mergeSet = composed.daemon.supervisor.verifiedMergeSet(run.runId, run.capability);
  const writers: WriterEvidence[] = [];
  for (const [spec, route] of [[WRITER_ALPHA, a], [WRITER_BETA, b]] as const) {
    const opId = writerOps(scene, run.runId).find((op) => assignmentOf(scene, run.runId, op)?.permitted.some((p) => p.path === spec.path));
    if (!opId) throw new Error(`the ${spec.role} writer has no durable assignment (run ${run.status})`);
    const assignment = assignmentOf(scene, run.runId, opId)!;
    const rows = readJournal(commitJournalFile(scene, run.runId, opId));
    const candidateRow = rows.find((r) => r.kind === "candidate");
    const receiptRow = rows.find((r) => r.kind === "receipt") as Record<string, unknown> | undefined;
    const candidate = typeof candidateRow?.["candidateId"] === "string" ? candidateRow["candidateId"] as string : "";
    const outcome = receiptRow?.["checkerOutcome"] as { outcome?: string } | undefined;
    writers.push({
      role: spec.role as "alpha" | "beta",
      driver: servedBy(scene, run.runId, opId),
      harness: route.harness,
      runId: run.runId, opId,
      attemptId: assignment.attemptId,
      runIncarnation: assignment.runIncarnation ?? null,
      route: { driver: route.driver, route: route.route, mode: route.mode },
      issuances: host.issuances(scene, assignment),
      branch: assignment.branch,
      checkout: relativeTo(scene, assignment.checkout),
      permitted: assignment.permitted.map((p) => p.path),
      checker: assignment.checker,
      candidate,
      candidateParents: candidate ? parentsOf(scene.repo, scene.dir, candidate) : [],
      candidateTree: candidate ? treeOf(scene.repo, scene.dir, candidate) : "",
      receipt: receiptRow ? {
        candidateId: String(receiptRow["candidateId"]), tree: String(receiptRow["tree"]), expectedBase: String(receiptRow["expectedBase"]),
        fullDiffDigest: String(receiptRow["fullDiffDigest"]), payloadDigest: String(receiptRow["payloadDigest"]),
        checkerOutcome: String(outcome?.outcome ?? ""), checker: receiptRow["checker"] as WriterEvidence["checker"],
      } : null,
      receipts: rows.filter((r) => r.kind === "receipt").length,
      publications: rows.filter((r) => r.kind === "publication").length,
      refTip: refTip(scene.repo, scene.dir, `refs/heads/${assignment.branch}`),
      changed: candidate ? changedPaths(scene.repo, scene.dir, assignment.expectedBase, candidate) : [],
      dispatches: host.dispatches(scene, spec, run.runId, opId),
      inMergeSet: candidate !== "" && mergeSet.commits.includes(candidate),
    });
  }
  return { run, writers };
}

// ---- 2. negative writers (inspected after takeover) -----------------------------------

async function negativeWriters(host: SequenceHost, scene: SceneSpec, composed: ComposedScene): Promise<NegativeEvidence[]> {
  const route = host.routes[0];
  const runs: Array<{ spec: WriterSpec; role: NegativeEvidence["role"]; runId: string; capability: string; status: string }> = [];
  for (const [spec, role] of [[WRITER_GAMMA, "failing-checker"], [WRITER_DELTA, "unexpected-file"]] as const) {
    const run = await createAndAwait(composed, singleWriterScript(spec, route.driver), route.driver, `negative-${spec.role}`);
    runs.push({ spec, role, ...run });
  }
  // Takeover: a FRESH supervisor process inspects the durable outcome.
  const takeover = await host.compose(scene);
  try {
    return runs.map(({ spec, role, runId, capability, status }) => {
      const opId = writerOps(scene, runId)[0] ?? `${runId}-call-0`;
      const assignment = assignmentOf(scene, runId, opId);
      const rows = readJournal(commitJournalFile(scene, runId, opId));
      const candidateRow = rows.find((r) => r.kind === "candidate");
      const denied = rows.find((r) => r.kind === "verification-denied") as Record<string, unknown> | undefined;
      const failedSettle = rows.find((r) => r.kind === "settle" && (r as Record<string, unknown>)["failure"] !== undefined) as
        { failure?: { code?: string } } | undefined;
      const evidence = denied?.["evidence"] as { reason?: string; violations?: Array<{ path?: string | null }> } | undefined;
      const candidate = typeof candidateRow?.["candidateId"] === "string" ? candidateRow["candidateId"] as string : null;
      const branch = assignment?.branch ?? "";
      const quarantine = git(scene.repo, scene.dir, ["for-each-ref", "--format=%(objectname)", "refs/afw/quarantine"]).split("\n").filter(Boolean);
      const checkout = assignment?.checkout ?? "";
      const baseFiles = new Set(treeFiles(scene.repo, scene.dir, scene.base).map((f) => f.path));
      const checkoutExtra = checkout && existsSync(checkout)
        ? listFiles(checkout).filter((f) => !baseFiles.has(f) && !(assignment?.permitted ?? []).some((p) => p.path === f))
        : [];
      return {
        role, runId, opId, runStatus: status, branch,
        refTip: branch ? refTip(scene.repo, scene.dir, `refs/heads/${branch}`) : "",
        denial: denied
          ? { stage: "verification" as const, reason: String(denied["outcome"] ?? evidence?.reason ?? "") }
          : failedSettle?.failure?.code ? { stage: "capture" as const, reason: failedSettle.failure.code } : null,
        candidate,
        candidateFiles: candidate ? treeFiles(scene.repo, scene.dir, candidate).map((f) => f.path) : [],
        violations: (evidence?.violations ?? []).map((v) => v.path ?? "").filter(Boolean),
        checkoutExtra,
        quarantined: candidate !== null && quarantine.includes(candidate),
        receipts: rows.filter((r) => r.kind === "receipt").length,
        publications: rows.filter((r) => r.kind === "publication").length,
        inMergeSet: takeover.daemon.supervisor.verifiedMergeSet(runId, capability).commits.length > 0,
        dispatches: host.dispatches(scene, spec, runId, opId),
        payloadPath: spec.path,
        ...(spec.stray ? { strayPath: STRAY_FILE } : {}),
        issuances: assignment ? host.issuances(scene, assignment) : [],
      };
    });
  } finally {
    await takeover.close();
  }
}

/** Every file under a checkout (repository-relative, POSIX separators), excluding git metadata. */
function listFiles(root: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(path.join(root, prefix), { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(root, rel));
    else out.push(rel);
  }
  return out.sort();
}

// ---- 3. the interruption race ---------------------------------------------------------

/** Race attempts per cut: an origin is re-run in a FRESH scene only when its two resumers did not contend. */
const RACE_ATTEMPTS = 3;

async function raceCut(host: SequenceHost, cut: CutBoundary): Promise<RaceEvidence> {
  let evidence: RaceEvidence | undefined;
  for (let attempt = 1; attempt <= RACE_ATTEMPTS && !evidence?.contended; attempt++) evidence = await raceOnce(host, cut, attempt);
  return evidence!;
}

async function raceOnce(host: SequenceHost, cut: CutBoundary, attempts: number): Promise<RaceEvidence> {
  if (!host.race) throw new Error("no race runner is composed for this sequence");
  const scene = host.newScene(`race-${cut}`);
  const raced = await host.race(scene, cut, host.routes[0]);
  const opId = writerOps(scene, raced.runId)[0] ?? `${raced.runId}-call-0`;
  const assignment = assignmentOf(scene, raced.runId, opId);
  const branch = assignment?.branch ?? "";
  const resumers = raced.resumers.map((r) => ({ code: r.code, status: statusOf(r.out), refused: r.code !== 0 ? refusalOf(r.err) : null,
    pid: r.pid ?? null, startedAt: r.startedAt ?? null, endedAt: r.endedAt ?? null }));
  // The loser observes the recorded outcome; a later resume repeats idempotently.
  const observer = await host.compose(scene);
  let observedStatus = "";
  let repeatStatus = "";
  let mergeSet: readonly string[] = [];
  try {
    observedStatus = (await observer.daemon.supervisor.result(raced.runId, raced.capability)).status;
    const repeat = await observer.cli({ [raced.runId]: raced.capability }).exec(["resume", raced.runId]);
    repeatStatus = statusOf(repeat.out) ?? `exit ${repeat.code}`;
    mergeSet = observer.daemon.supervisor.verifiedMergeSet(raced.runId, raced.capability).commits;
  } finally {
    await observer.close();
  }
  const rows = readJournal(commitJournalFile(scene, raced.runId, opId));
  const receipt = rows.find((r) => r.kind === "receipt");
  const movesAfter = branch ? refMoves(scene.repo, scene.dir, branch) : 0;
  return {
    cut, expected: CUT_TABLE[cut], processModel: raced.processModel,
    originExit: raced.originExit, originStatus: raced.originStatus, originPid: raced.originPid,
    runId: raced.runId, opId,
    resumers, contended: resumers.some((r) => r.refused === "run-locked"), attempts,
    issuances: assignment ? host.issuances(scene, assignment) : [],
    observedStatus, repeatStatus,
    dispatches: host.dispatches(scene, WRITER_EPSILON, raced.runId, opId),
    originPromotions: Math.max(0, raced.before.moves - 1),
    recoveryPromotions: movesAfter - raced.before.moves,
    receipts: rows.filter((r) => r.kind === "receipt").length,
    publications: rows.filter((r) => r.kind === "publication").length,
    settles: readJournal(runJournalFile(scene, raced.runId)).filter((r) => r.kind === "settle" && r["opId"] === opId).length,
    base: scene.base,
    tipBefore: raced.before.tip,
    tipAfter: branch ? refTip(scene.repo, scene.dir, `refs/heads/${branch}`) : "",
    receiptCandidate: typeof receipt?.["candidateId"] === "string" ? receipt["candidateId"] as string : null,
    mergeSet: [...mergeSet],
  };
}

// ---- 4. the explicit merge ------------------------------------------------------------

async function explicitMerge(scene: SceneSpec, composed: ComposedScene, pair: { runId: string; capability: string },
  writers: readonly WriterEvidence[]): Promise<MergeEvidence> {
  const destination = "gate3-integration";
  const destRef = `refs/heads/${destination}`;
  const scratch = sceneScratch(scene, "merge");
  const [a, b] = [writers[0]!.candidate, writers[1]!.candidate];
  const cli = composed.cli({ [pair.runId]: pair.capability });
  const merge = (commits: readonly string[]) =>
    cli.exec(["merge", pair.runId, ...commits.flatMap((c) => ["--commit", c]), "--into", destination, "--base", scene.base]);
  const unverified = unverifiedCommit(scene.repo, scene.dir, scene.base, UNVERIFIED_FILE, "{\"tally\":\"unverified\"}\n", scratch);
  const extraAncestor = unverifiedCommit(scene.repo, scene.dir, a, EXTRA_ANCESTOR_FILE, "{\"tally\":\"extra\"}\n", scratch);
  const refusals: MergeEvidence["refusals"][number][] = [];
  for (const [attempt, commits] of [["unverified", [a, unverified]], ["extra-ancestor", [b, extraAncestor]]] as const) {
    const refused = await merge(commits);
    refusals.push({ attempt, commits: [...commits], exit: refused.code, code: /refused \(([a-z-]+)\)/.exec(refused.err)?.[1] ?? null,
      destinationAfter: refTip(scene.repo, scene.dir, destRef) });
  }
  const done = await merge([a, b]);
  const destinationTip = refTip(scene.repo, scene.dir, destRef);
  const mergeCommit = / at ([0-9a-f]{40,64})/.exec(done.out)?.[1] ?? "";
  const files = mergeCommit ? treeFiles(scene.repo, scene.dir, mergeCommit) : [];
  // The expectation, computed independently: the base files plus each checked diff.
  const expected = new Map<string, string>(treeFiles(scene.repo, scene.dir, scene.base).map((f) => [f.path, f.blob]));
  for (const commit of [a, b]) {
    for (const change of changedPaths(scene.repo, scene.dir, scene.base, commit)) {
      if (change.status === "D") expected.delete(change.path);
      else expected.set(change.path, change.blob);
    }
  }
  const expectedFiles: TreeFile[] = [...expected.entries()].map(([p, blob]) => ({ path: p, blob }))
    .sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
  return {
    runId: pair.runId, destination: destRef, base: scene.base, selected: [a, b].sort(),
    refusals, exit: done.code, mergeCommit, destinationTip,
    parents: mergeCommit ? parentsOf(scene.repo, scene.dir, mergeCommit) : [],
    introduced: mergeCommit ? introducedCommits(scene.repo, scene.dir, scene.base, mergeCommit) : [],
    mergedTree: mergeCommit ? treeOf(scene.repo, scene.dir, mergeCommit) : "",
    expectedTree: appliedDiffTree(scene.repo, scene.dir, scene.base, [a, b], scratch),
    files, expectedFiles,
    absent: { failedPayload: WRITER_GAMMA.path, strayFile: STRAY_FILE, unverified: UNVERIFIED_FILE, extraAncestor: EXTRA_ANCESTOR_FILE },
  };
}

// ---- the whole sequence -------------------------------------------------------------

/**
 * Run the whole writer sequence through `host` and return its record. The pair, the
 * negatives and the merge share one scene (one repository and integration base); each
 * race cut runs in its own scene, all cuts concurrently.
 */
export async function runWriterSequence(host: SequenceHost, mechanism: string): Promise<WriterSequenceRecord> {
  const scene = host.newScene("sequence");
  // Without a composed race runner the race is recorded EMPTY, which its rule rejects.
  const racing = host.race ? Promise.all(CUT_BOUNDARIES.map((cut) => raceCut(host, cut))) : Promise.resolve([] as RaceEvidence[]);
  const composed = await host.compose(scene);
  try {
    const pair = await writerPair(host, scene, composed);
    const negatives = await negativeWriters(host, scene, composed);
    const merge = await explicitMerge(scene, composed, pair.run, pair.writers);
    const race = await racing;
    return {
      format: WRITER_SEQUENCE_FORMAT, source: host.source, revision: host.revision, mechanism,
      base: { commit: scene.base, tree: treeOf(scene.repo, scene.dir, scene.base), files: treeFiles(scene.repo, scene.dir, scene.base) },
      writers: pair.writers, negatives, race, merge,
    };
  } finally {
    await racing.catch(() => undefined);
    await composed.close();
  }
}

// ---- the cross-process race runner (child supervisor processes) -------------------------

const CHILD = path.join(import.meta.dir, "rehearsal", "child.ts");

async function waitFor(file: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path.basename(file)}`);
    await Bun.sleep(10);
  }
}

function spawnChild(scene: SceneSpec, request: Record<string, unknown>) {
  const child = Bun.spawn([process.execPath, CHILD], { stdin: "pipe", stdout: "ignore", stderr: "pipe", env: childEnv(), cwd: scene.dir });
  child.stdin.write(JSON.stringify({ ...request, scene: scene.dir }));
  child.stdin.end();
  return child;
}

/**
 * Race two resumers across PROCESSES: the origin supervisor process is cut (hard exit)
 * at its boundary, then two fresh supervisor processes compose the same scene and run
 * `afw resume` after a common start signal, contending for the run lock.
 */
export async function crossProcessRace(scene: SceneSpec, cut: CutBoundary, route: WriterRoute): Promise<RaceRun> {
  const raceDir = path.join(scene.dir, "race");
  mkdirSync(raceDir, { recursive: true });
  const origin = spawnChild(scene, { mode: "origin", script: singleWriterScript(WRITER_EPSILON, route.driver), driverId: route.driver,
    cut: { boundary: cut, action: "exit" } satisfies CutPlan });
  const originExit = await origin.exited;
  const handoffFile = path.join(raceDir, "handoff.json");
  if (!existsSync(handoffFile)) throw new Error(`the origin created no run (exit ${originExit}): ${await new Response(origin.stderr).text()}`);
  const handoff = JSON.parse(readFileSync(handoffFile, "utf8")) as { runId: string; capability: string };
  rmSync(handoffFile, { force: true });
  const originFile = path.join(raceDir, "origin.json");
  const originStatus = existsSync(originFile) ? (JSON.parse(readFileSync(originFile, "utf8")) as { status: string }).status
    : originExit === CUT_EXIT_CODE ? "cut" : `exit ${originExit}`;
  const opId = (() => {
    const dir = path.join(scene.workRoot, "runs", handoff.runId, "commits");
    return existsSync(dir) ? readdirSync(dir)[0] : undefined;
  })();
  const branch = opId ? assignmentOf(scene, handoff.runId, opId)?.branch ?? "" : "";
  const before = { tip: branch ? refTip(scene.repo, scene.dir, `refs/heads/${branch}`) : "", moves: branch ? refMoves(scene.repo, scene.dir, branch) : 0 };
  const resumers = [0, 1].map((index) => spawnChild(scene, { mode: "resume", index, runId: handoff.runId, capability: handoff.capability }));
  try {
    await Promise.all([0, 1].map((index) => waitFor(path.join(raceDir, `ready-${index}`), 120_000)));
  } finally {
    writeFileSync(path.join(raceDir, "go"), "go", "utf8");
  }
  await Promise.all(resumers.map((r) => r.exited));
  const outcomes = [0, 1].map((index) => {
    const file = path.join(raceDir, `resume-${index}.json`);
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as { code: number; out: string; err: string; pid?: number; startedAt?: number; endedAt?: number }
      : { code: -1, out: "", err: "the resumer wrote no outcome" };
  });
  return { processModel: "cross-process", runId: handoff.runId, capability: handoff.capability, originExit, originStatus,
    originPid: origin.pid ?? null, resumers: outcomes, before };
}
