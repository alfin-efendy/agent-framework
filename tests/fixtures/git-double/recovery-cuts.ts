// Crash-cut harness for LOCAL writer recovery through the REAL supervisor resume
// (spec 7.3 recovery table; GATE-1 row F41).
//
// Each scenario stands up a real repository and a checkout-only RecordingWriterDriver
// with NO provider handle or key, starts the writer through `supervisor.run`, and
// interrupts the ORIGIN at one durable publication boundary of spec 7.3 (the journal's
// `InjectedFault` routes the origin through its interrupted path with exactly the
// durable state written so far). Then TWO fresh supervisors over the same work root
// race `resume`: the run lock admits one owner, which records the reconciliation
// outcome; the other is refused and OBSERVES that outcome (the durable result, then an
// idempotent repeat resume). Every number is read from an independent source: the
// writer driver's own dispatch log, git's reflog of the assigned branch (every ref
// move), the tagged commit journal, the legacy run journal, the verified merge set and
// the tree of an explicit merge. No model call, no network; git is a declared tool.

import { spyOn } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { InjectedFault, Journal, type CommitReceipt, type RunResult } from "@afw/workflow";
import { promoteCandidate } from "../../../packages/workflow/src/journal/verified-object.ts";
import { StubChecker, failResult, passResult } from "./commit-scene.ts";
import { makeWriterRun, writeScript, WRITER_GRANT, type WriterRun } from "./writer-run.ts";

/** Every interruption point the F41 local half exercises (spec 7.3 recovery table). */
export const RECOVERY_CUTS = [
  "before-candidate",        // worker finished; supervisor crashed before any capture
  "after-fence",             // fence observed, no candidate checkpoint
  "candidate",               // candidate checkpoint durable, no receipt
  "candidate-checker-fails", // candidate durable; the re-run pinned checker fails
  "receipt",                 // passing receipt durable, ref still at base
  "ref-moved",               // the CAS applied, no publication record
  "publication",             // publication durable, no settlement
  "settled",                 // fully settled; recovery after settlement reuses it
  "receipt-unexpected-tip",  // receipt durable, then the ref advanced to an unexpected tip
  "unreceipted-advance",     // no candidate, then an unreceipted ref advance
  "tampered-candidate",      // candidate durable, then its checkpoint evidence was altered
] as const;
export type RecoveryCut = (typeof RECOVERY_CUTS)[number];

/** What the spec 7.3 table requires at each cut. */
export interface CutExpectation {
  readonly status: "completed" | "blocked";
  /** Ref moves performed by RECOVERY (the owner plus the repeat), from git's reflog. */
  readonly recoveryPromotions: number;
  /** Ref moves performed by the ORIGIN before it was interrupted. */
  readonly originPromotions: number;
  /** Pinned-checker runs performed by recovery (a rerun on the immutable candidate). */
  readonly recoveryCheckerRuns: number;
}

export const RECOVERY_TABLE: Readonly<Record<RecoveryCut, CutExpectation>> = {
  "before-candidate": { status: "blocked", recoveryPromotions: 0, originPromotions: 0, recoveryCheckerRuns: 0 },
  "after-fence": { status: "blocked", recoveryPromotions: 0, originPromotions: 0, recoveryCheckerRuns: 0 },
  candidate: { status: "completed", recoveryPromotions: 1, originPromotions: 0, recoveryCheckerRuns: 1 },
  "candidate-checker-fails": { status: "blocked", recoveryPromotions: 0, originPromotions: 0, recoveryCheckerRuns: 1 },
  receipt: { status: "completed", recoveryPromotions: 1, originPromotions: 0, recoveryCheckerRuns: 0 },
  "ref-moved": { status: "completed", recoveryPromotions: 0, originPromotions: 1, recoveryCheckerRuns: 0 },
  publication: { status: "completed", recoveryPromotions: 0, originPromotions: 1, recoveryCheckerRuns: 0 },
  settled: { status: "completed", recoveryPromotions: 0, originPromotions: 1, recoveryCheckerRuns: 0 },
  "receipt-unexpected-tip": { status: "blocked", recoveryPromotions: 0, originPromotions: 0, recoveryCheckerRuns: 0 },
  "unreceipted-advance": { status: "blocked", recoveryPromotions: 0, originPromotions: 0, recoveryCheckerRuns: 0 },
  "tampered-candidate": { status: "blocked", recoveryPromotions: 0, originPromotions: 0, recoveryCheckerRuns: 0 },
};

/** The measured outcome of one cut (every field from an independent observation). */
export interface CutOutcome {
  readonly cut: RecoveryCut;
  readonly originStatus: string;
  /** The racing lock owner's resume status and value. */
  readonly ownerStatus: string;
  readonly ownerValue: unknown;
  /** The racing loser's refusal code (the run lock admits exactly one owner). */
  readonly loserCode: string | undefined;
  /** How many of the two racers were admitted as owner. */
  readonly owners: number;
  /** The loser's observation of the recorded outcome (the durable result). */
  readonly observedStatus: string;
  readonly observedValue: unknown;
  /** The loser's later, idempotent resume. */
  readonly repeatStatus: string;
  /** Writer dispatches at the driver across origin + both racers + the repeat. */
  readonly writerDispatches: number;
  readonly originPromotions: number;
  readonly recoveryPromotions: number;
  readonly recoveryCheckerRuns: number;
  /** The checker identity the recovery rerun was invoked with (the pinned one, if rerun). */
  readonly rerunCheckerIdentity: unknown;
  readonly assignedChecker: unknown;
  readonly base: string;
  readonly tipBeforeRecovery: string;
  readonly tipAfter: string;
  readonly receiptCandidate: string | undefined;
  readonly commitKinds: readonly string[];
  readonly legacyWriterSettles: number;
  readonly legacyBlockedReconciles: number;
  readonly mergeSet: readonly string[];
  readonly mergedTree: string | undefined;
  readonly checkoutRetained: boolean;
  /** Provider handles / recovery plans journaled anywhere for the writer (a checkout-only writer has none). */
  readonly providerEvidence: number;
}

const PERMIT = [{ path: "answer.txt", kinds: ["add"] as const }];

function errorCode(reason: unknown): string | undefined {
  return (reason as { envelope?: { code?: string } } | undefined)?.envelope?.code;
}

function rawRows(file: string): Array<Record<string, unknown>> {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

/** Interrupt the origin run at the cut's durable boundary; returns the restore hook. */
function armCut(run: WriterRun, cut: RecoveryCut): () => void {
  const restore: Array<() => void> = [];
  const crashAfterTagged = (kind: string): void => {
    const original = Journal.prototype.append;
    const spy = spyOn(Journal.prototype, "append").mockImplementation(function (this: Journal, record: unknown) {
      original.call(this, record);
      const row = record as { kind?: string };
      if (row.kind === kind && "format" in (record as object)) throw new InjectedFault(`origin crash after the durable ${kind}`);
    });
    restore.push(() => spy.mockRestore());
  };
  switch (cut) {
    case "after-fence":
      crashAfterTagged("writer-fenced");
      break;
    case "candidate":
    case "candidate-checker-fails":
    case "tampered-candidate":
      crashAfterTagged("candidate");
      break;
    case "receipt":
    case "receipt-unexpected-tip":
      crashAfterTagged("receipt");
      break;
    case "ref-moved": {
      // The conditional CAS applies, then the origin dies before the publication fsync.
      const spy = spyOn(Journal.prototype, "publish").mockImplementation(async (receipt: CommitReceipt) => {
        promoteCandidate(run.repo, receipt);
        throw new InjectedFault("origin crash after the ref CAS, before the publication record");
      });
      restore.push(() => spy.mockRestore());
      break;
    }
    case "publication": {
      // The publication record is durable; the origin dies before its legacy settlement.
      const original = Journal.prototype.append;
      const spy = spyOn(Journal.prototype, "append").mockImplementation(function (this: Journal, record: unknown) {
        const row = record as { kind?: string; sideEffect?: string };
        if (!("format" in (record as object)) && row.kind === "settle" && row.sideEffect === "written") {
          throw new InjectedFault("origin crash after the publication record, before settlement");
        }
        original.call(this, record);
      });
      restore.push(() => spy.mockRestore());
      break;
    }
    default:
      break;
  }
  return () => {
    for (const undo of restore.reverse()) undo();
  };
}

/** The uninterrupted control: the tree a correctly published writer leaves (content-addressed). */
export async function controlTree(): Promise<string> {
  const run = makeWriterRun("f41-control", {
    writers: { write: { files: { "answer.txt": "four\n" }, value: "four", sideEffect: "written" } },
  });
  const result = await run.supervisor.run(
    { script: writeScript("write", PERMIT), scriptId: "f41-control", args: null, driverId: "writer", callerGrant: WRITER_GRANT },
    WRITER_GRANT,
  );
  if (result.status !== "completed") throw new Error(`the F41 control run did not complete (${result.status})`);
  return run.treeOf(run.assignedTip(result.runId));
}

/**
 * Drive one cut end to end: origin interrupted, two racing resumers, an observer and a
 * repeat. The `redispatch` strategy is the known-BAD recovery (the self-test's negative
 * control): instead of resuming the recorded run, each racer re-runs the same writer
 * script as a new run — the redispatch spec 7.3 forbids — and is measured the same way.
 */
export async function runRecoveryCut(
  cut: RecoveryCut,
  options: { readonly strategy?: "resume" | "redispatch" } = {},
): Promise<CutOutcome> {
  const strategy = options.strategy ?? "resume";
  let checkerRuns = 0;
  let recovering = false;
  let rerunIdentity: unknown;
  const checker = new StubChecker((invocation) => {
    checkerRuns++;
    if (recovering) rerunIdentity = invocation.checker;
    if (cut === "candidate-checker-fails" && recovering) return failResult(1, { reason: "assertion-failed" });
    return passResult({ checked: "answer.txt" });
  });
  const crashBeforeCapture = cut === "before-candidate" || cut === "unreceipted-advance";
  const run = makeWriterRun(`f41-${cut}`, {
    writers: {
      write: { files: { "answer.txt": "four\n" }, value: "four", sideEffect: "written", crashAfterWrite: crashBeforeCapture },
    },
    checker,
  });

  // --- the origin, interrupted at the cut -------------------------------------------
  const disarm = armCut(run, cut);
  const request = {
    script: writeScript("write", PERMIT), scriptId: `f41-${cut}`, args: null, driverId: "writer", callerGrant: WRITER_GRANT,
  };
  let origin: RunResult;
  try {
    origin = await run.supervisor.run(request, WRITER_GRANT);
  } finally {
    disarm();
  }
  const runId = origin.runId;
  const token = origin.capabilityToken;
  const opId = `${runId}-call-0`;
  const dispatch = run.commitJournal(runId, opId).readAll().find((row) => row.kind === "dispatch" && "format" in row);
  if (dispatch?.kind !== "dispatch" || !("format" in dispatch) || !dispatch.assignment) throw new Error("Missing writer assignment");
  const branch = dispatch.assignment.branch;
  const commitJournalFile = path.join(run.workRoot, "runs", runId, "commits", opId, "journal.jsonl");
  const originPromotions = run.refLog(branch).length - 1;

  // --- post-crash interference (the unexpected-tip / mismatched-evidence cuts) ---------
  if (cut === "receipt-unexpected-tip" || cut === "unreceipted-advance") {
    const rogue = run.git(["commit-tree", run.treeOf(run.base), "-p", run.base, "-m", "unreceipted advance"]);
    run.git(["update-ref", `refs/heads/${branch}`, rogue, run.base]);
  }
  if (cut === "tampered-candidate") {
    const lines = readFileSync(commitJournalFile, "utf8").split("\n");
    const at = lines.findIndex((l) => l.includes('"kind":"candidate"'));
    if (at < 0) throw new Error("F41 tampered-candidate expected a candidate checkpoint");
    lines[at] = lines[at]!.replace('"payload":{"value":"four"', '"payload":{"value":"FIVE"');
    writeFileSync(commitJournalFile, lines.join("\n"));
  }
  const tipBeforeRecovery = run.git(["rev-parse", `refs/heads/${branch}`]);
  const movesBefore = run.refLog(branch).length;
  checkerRuns = 0;
  recovering = true;

  // --- two fresh supervisors race the resume under the run lock -------------------------
  const first = run.freshSupervisor();
  const second = run.freshSupervisor();
  const raced = strategy === "redispatch"
    ? await Promise.allSettled([first.run(request, WRITER_GRANT), second.run(request, WRITER_GRANT)])
    : await Promise.allSettled([first.resume(runId, token, WRITER_GRANT), second.resume(runId, token, WRITER_GRANT)]);
  const owner = raced.find((r): r is PromiseFulfilledResult<RunResult> => r.status === "fulfilled");
  const loser = raced.find((r): r is PromiseRejectedResult => r.status === "rejected");
  // The loser observes the outcome the owner recorded, then repeats the resume.
  const observed = await second.result(runId, token);
  const repeat = strategy === "redispatch" ? observed : await second.resume(runId, token, WRITER_GRANT);
  recovering = false;

  const commitRows = rawRows(commitJournalFile);
  const legacy = rawRows(path.join(run.workRoot, "runs", runId, "journal.jsonl"));
  const assignment = commitRows.find((r) => r["kind"] === "dispatch")?.["assignment"] as { checker?: unknown } | undefined;
  const receipt = commitRows.find((r) => r["kind"] === "receipt");
  const dispatchRow = legacy.find((r) => r["kind"] === "dispatch" && r["opId"] === opId) as { worktree?: { path?: string } } | undefined;
  const merge = first.verifiedMergeSet(runId, token);
  let mergedTree: string | undefined;
  if (merge.commits.length > 0) {
    const merged = await run.mergeService(runId, opId).merge({
      integrationBase: run.base, destination: `integration-${cut}`, commits: [...merge.commits],
    });
    if (merged.merged) mergedTree = run.treeOf(merged.commit);
  }
  return {
    cut,
    originStatus: origin.status,
    ownerStatus: owner?.value.status ?? "none",
    ownerValue: owner?.value.value,
    loserCode: errorCode(loser?.reason),
    owners: raced.filter((r) => r.status === "fulfilled").length,
    observedStatus: observed.status,
    observedValue: observed.value,
    repeatStatus: repeat.status,
    writerDispatches: run.driver.dispatched.length,
    originPromotions,
    recoveryPromotions: run.refLog(branch).length - movesBefore,
    recoveryCheckerRuns: checkerRuns,
    rerunCheckerIdentity: rerunIdentity,
    assignedChecker: assignment?.checker,
    base: run.base,
    tipBeforeRecovery,
    tipAfter: run.git(["rev-parse", `refs/heads/${branch}`]),
    receiptCandidate: receipt?.["candidateId"] as string | undefined,
    commitKinds: commitRows.map((r) => String(r["kind"])),
    legacyWriterSettles: legacy.filter((r) => r["kind"] === "settle" && r["opId"] === opId).length,
    legacyBlockedReconciles: legacy.filter((r) => r["kind"] === "reconcile" && r["opId"] === opId && r["resolution"] === "blocked").length,
    mergeSet: merge.commits,
    mergedTree,
    checkoutRetained: !!dispatchRow?.worktree?.path && existsSync(path.join(dispatchRow.worktree.path, "answer.txt")),
    providerEvidence: [...commitRows, ...legacy].filter((r) => r["kind"] === "handle-checkpoint" || "recovery" in r || "backendHandle" in r).length,
  };
}

/** Whether a measured cut outcome satisfies the spec 7.3 table exactly (the F41 local guarantee). */
export function cutSatisfiesTable(o: CutOutcome, expectedTree: string): boolean {
  return cutViolations(o, expectedTree).length === 0;
}

/** Every way a measured cut outcome departs from the spec 7.3 table (empty when it conforms). */
export function cutViolations(o: CutOutcome, expectedTree: string): string[] {
  const want = RECOVERY_TABLE[o.cut];
  const v: string[] = [];
  const check = (ok: boolean, what: string): void => {
    if (!ok) v.push(`${o.cut}: ${what}`);
  };
  check(o.originStatus === (o.cut === "settled" ? "completed" : "interrupted"), `origin status ${o.originStatus}`);
  check(o.owners === 1 && o.loserCode === "run-locked", `exactly one lock owner (owners ${o.owners}, loser ${o.loserCode})`);
  check(o.ownerStatus === want.status, `owner status ${o.ownerStatus}`);
  check(o.observedStatus === want.status, `observed status ${o.observedStatus}`);
  check(o.repeatStatus === want.status, `repeat status ${o.repeatStatus}`);
  check(o.writerDispatches === 1, `writer dispatched ${o.writerDispatches} times (zero redispatch required)`);
  check(o.originPromotions === want.originPromotions, `origin promotions ${o.originPromotions}`);
  check(o.recoveryPromotions === want.recoveryPromotions, `recovery promotions ${o.recoveryPromotions}`);
  check(o.recoveryCheckerRuns === want.recoveryCheckerRuns, `recovery checker runs ${o.recoveryCheckerRuns}`);
  if (want.recoveryCheckerRuns > 0) {
    check(JSON.stringify(o.rerunCheckerIdentity) === JSON.stringify(o.assignedChecker), "the rerun used the pinned checker identity");
  }
  check(o.providerEvidence === 0, "a checkout-only writer journals no provider handle or key");
  if (want.status === "completed") {
    check(o.ownerValue === "four" && o.observedValue === "four", "the recovered value is the verified payload");
    check(!!o.receiptCandidate && o.tipAfter === o.receiptCandidate, "the assigned ref equals the receipted commit");
    check(o.commitKinds.filter((k) => k === "receipt").length === 1, "exactly one receipt");
    check(o.commitKinds.filter((k) => k === "publication").length === 1, "exactly one publication");
    check(o.legacyWriterSettles === 1, `settled once (legacy settles ${o.legacyWriterSettles})`);
    check(o.mergeSet.length === 1 && o.mergeSet[0] === o.receiptCandidate, "the merge set is exactly the receipted commit");
    check(o.mergedTree === expectedTree, "the merged tree equals the uninterrupted control");
  } else {
    check(o.tipAfter === o.tipBeforeRecovery, "a blocked recovery moves no ref");
    check(o.mergeSet.length === 0 && o.mergedTree === undefined, "a blocked recovery yields zero merge entries");
    check(o.legacyWriterSettles === 0, "a blocked recovery settles nothing");
    check(o.legacyBlockedReconciles === 1, `one recorded reconciliation outcome (${o.legacyBlockedReconciles})`);
    check(!o.commitKinds.includes("publication"), "a blocked recovery records no publication");
  }
  if (o.cut === "before-candidate" || o.cut === "unreceipted-advance") check(o.checkoutRetained, "the checkout is retained");
  if (o.cut === "candidate-checker-fails" || o.cut === "receipt-unexpected-tip" || o.cut === "after-fence" ||
      o.cut === "before-candidate") {
    check(o.tipAfter === (o.cut === "receipt-unexpected-tip" ? o.tipBeforeRecovery : o.base), "the ref stays where recovery found it");
  }
  if (o.cut === "candidate-checker-fails") check(o.commitKinds.includes("verification-denied"), "the failing rerun records its denial");
  return v;
}
