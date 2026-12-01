// Committed-writer replacement harness (spec 6.1, 9.3; GATE-1 row F12, committed case).
//
// The original run threads two IDENTICAL prefix prompts at different positions (the
// second-listed settling first), a fenced checkout-only WRITER whose effect the trusted
// side verifies, commits and publishes, and a dependent READER of the writer's value.
// A revised script then changes ONLY the writer. Through the supplied control transport
// (the authenticated CLI over IPC in the conformance fixture; the supervisor directly
// in the unit suite):
//   1. the first revised resume reuses the prefix and BLOCKS at the committed writer —
//      no silent re-run, no reuse — raising a pending replacement for a NEW operation;
//   2. a stale-revision approval is refused and the item stays pending;
//   3. the authenticated human approves that exact replacement and revision;
//   4. the authorized continuation runs the replacement writer then the reader live,
//      once each, on a SEPARATE assignment cut from the expected base;
//   5. a further resume reuses everything (zero dispatch, recorded release order).
// Every count is read from the drivers' own logs; refs, trees and bytes from git.

import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import type { AgentDriver, CancelResult, DispatchRequest, DriverContext, Settlement, SupervisorOptions } from "@afw/workflow";
import type { CapabilityRecord } from "@afw/schemas";
import { FakeDriver } from "../../../packages/workflow/src/drivers/fake.ts";
import { digest, makeWriterRun, writeOptions, WRITER_GRANT, type WriterRun, type StubChecker } from "./writer-run.ts";

const PERMIT = [{ path: "answer.txt", kinds: ["add"] as const }];

/** Hold the first answer until the supervisor has durably released the second. */
export function settleSecondPrefixFirst(driver: FakeDriver, workRoot: string): void {
  const dispatch = driver.dispatch.bind(driver);
  driver.dispatch = async (request) => {
    const reply = await dispatch(request);
    if (request.prompt !== "p" || request.callIdentity !== "call-0") return reply;
    const journal = path.join(workRoot, "runs", request.runId, "journal.jsonl");
    const otherOp = `"opId":"${request.runId}-call-1"`;
    for (let attempt = 0; attempt < 1000; attempt++) {
      if (readFileSync(journal, "utf8").split("\n").some((line) => line.includes('"kind":"settle"') && line.includes(otherOp))) {
        return reply;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("The second prefix call did not reach durable settlement");
  };
}

/** The F12 committed-writer script: two identical prefix prompts, a fenced writer, a dependent reader. */
export function committedScript(writer: string, extra: Record<string, unknown> = {}): string {
  const options = JSON.stringify({ ...(JSON.parse(writeOptions(PERMIT, digest("checker"), "writer")) as object), ...extra });
  return "async function run(){ const [a, b] = await parallel([()=>agent('p'),()=>agent('p')]); " +
    `const w = await agent('${writer}', ${options}); ` +
    "const r = await agent('read:'+w); return [a, b, w, r]; }";
}

/** A delegating driver that records each dispatched prompt into a shared, cross-driver sequence. */
class SequencedDriver implements AgentDriver {
  readonly id: string;
  readonly version: string;
  readonly launch = "in-process" as const;
  constructor(private readonly inner: FakeDriver, private readonly sequence: string[]) {
    this.id = inner.id;
    this.version = inner.version;
  }
  capability(ctx: DriverContext): Promise<CapabilityRecord> {
    return this.inner.capability(ctx);
  }
  dispatch(req: DispatchRequest): Promise<Settlement> {
    this.sequence.push(req.prompt);
    return this.inner.dispatch(req);
  }
  cancel(opId: string): Promise<CancelResult> {
    return this.inner.cancel(opId);
  }
}

/** The control transport the scenario drives (CLI over IPC, or the supervisor directly). */
export interface ReplacementControl {
  /** A revised-script resume; returns the reported run status. */
  resume(revisedScript: string): Promise<{ readonly status: string }>;
  /** An authenticated human decision on the pending replacement gate. */
  approve(opId: string, revision: string): Promise<{ readonly outcome: string }>;
  /** Release the transport (e.g. close the control channel). */
  close?(): Promise<void>;
}

export interface Counts {
  readonly prefix: number;
  readonly writer: number;
  readonly reader: number;
}

export interface CommittedReplacementEvidence {
  readonly originalValue: unknown;
  readonly originalCounts: Counts;
  readonly originalReverseRelease: boolean;
  readonly firstResumeStatus: string;
  readonly firstResumeDelta: Counts;
  readonly pending: { readonly kind: string | undefined; readonly opId: string | undefined; readonly revision: string | undefined; readonly gateId: string | undefined };
  readonly blockedCountWhilePending: number;
  readonly staleOutcome: string;
  readonly stillPendingAfterStale: boolean;
  readonly approvalOutcome: string;
  readonly continuationStatus: string;
  readonly continuationDelta: Counts;
  readonly continuationOrder: readonly string[];
  readonly continuationValue: unknown;
  readonly thirdStatus: string;
  readonly thirdDelta: Counts;
  readonly thirdValue: unknown;
  readonly thirdReverseRelease: boolean;
  readonly originalOpId: string;
  readonly writerOpIds: readonly string[];
  readonly originalReceiptPreserved: boolean;
  readonly originalTipUnchanged: boolean;
  readonly replacementPublished: boolean;
  readonly replacementParentIsBase: boolean;
  readonly supersededIsAncestor: boolean;
  readonly replacementBytes: string;
  readonly readerPrompt: string | undefined;
  readonly readerAfterVerifiedSettle: boolean;
  readonly replacementCheckoutDistinct: boolean;
  readonly mergeSet: readonly string[];
  readonly superseded: readonly string[];
  readonly mergedBytes: string;
  readonly mergeIntroducedOnlyReplacement: boolean;
  readonly decision: { readonly humanIdentity: string | undefined; readonly revision: string | undefined; readonly opId: string | undefined } | undefined;
  readonly revisedRevision: string;
}

function sha256Hex(text: string): string {
  // The supervisor binds a run revision to sha256(script source) (raw hex).
  const { createHash } = require("node:crypto") as typeof import("node:crypto");
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function count(sequence: readonly string[]): Counts {
  return {
    prefix: sequence.filter((p) => p === "p").length,
    writer: sequence.filter((p) => p.startsWith("writer-")).length,
    reader: sequence.filter((p) => p.startsWith("read:")).length,
  };
}

function rows(file: string): Array<Record<string, unknown>> {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((l) => l.trim().length > 0).map((l) => JSON.parse(l) as Record<string, unknown>);
}

function reverseRelease(runId: string, order: readonly string[]): boolean {
  const first = order.indexOf(`${runId}-call-1`);
  return first >= 0 && first < order.indexOf(`${runId}-call-0`);
}

/** Stand up the writer run with the recording prefix/reader driver sharing one dispatch sequence. */
export function replacementRun(label: string, options: {
  readonly checker?: StubChecker;
  /** A controllable step-deadline timer (spec 4.3). */
  readonly timer?: NonNullable<SupervisorOptions["timer"]>;
  /** Hold the replacement writer's dispatch until released (its result then arrives late). */
  readonly holdReplacement?: boolean;
} = {}): { run: WriterRun; sequence: string[] } {
  const sequence: string[] = [];
  const reader = new FakeDriver({
    defaultResponse(req) {
      // The two identical 'p' prompts get DISTINCT answers by position; the second-listed
      // (call-1) settles first, so replay must release them in recorded order.
      if (req.opId.endsWith("call-0")) return { kind: "value", value: "ans-0" };
      if (req.opId.endsWith("call-1")) return { kind: "value", value: "ans-1" };
      if (req.prompt.startsWith("read:")) return { kind: "value", value: "read-of-" + req.prompt.slice(5) };
      return { kind: "value", value: `fake:${req.prompt}` };
    },
  });
  const run = makeWriterRun(label, {
    writers: {
      "writer-v1": { files: { "answer.txt": "v1\n" }, value: "v1", sideEffect: "written" },
      "writer-v2": { files: { "answer.txt": "v2\n" }, value: "v2", sideEffect: "written", hold: options.holdReplacement === true },
      "writer-v3": { files: { "answer.txt": "v3\n" }, value: "v3", sideEffect: "written" },
    },
    extraDrivers: { fake: new SequencedDriver(reader, sequence) },
    maxConcurrency: 2,
    ...(options.checker ? { checker: options.checker } : {}),
    ...(options.timer ? { timer: options.timer } : {}),
  });
  settleSecondPrefixFirst(reader, run.workRoot);
  run.driver.sequence = sequence;
  return { run, sequence };
}

/**
 * Drive the committed-writer replacement end to end. `approveRevision: "stale"` is the
 * known-BAD authorization (the self-test's negative control): the human approves the
 * replacement against the ORIGINAL script's revision, which can never authorize it.
 */
export async function runCommittedReplacement(
  label: string,
  controlFor: (run: WriterRun, runId: string, token: string) => ReplacementControl,
  options: { readonly approveRevision?: "exact" | "stale" } = {},
): Promise<CommittedReplacementEvidence> {
  const { run, sequence } = replacementRun(label);
  const original = await run.supervisor.run(
    { script: committedScript("writer-v1"), scriptId: "f12c", args: null, driverId: "fake", callerGrant: WRITER_GRANT },
    WRITER_GRANT,
  );
  if (original.status !== "completed") throw new Error(`the F12 committed original did not complete (${original.status}: ${original.error ?? ""})`);
  const runId = original.runId;
  const token = original.capabilityToken;
  const control = controlFor(run, runId, token);
  const originalOpId = `${runId}-call-2`;
  const originalCounts = count(sequence);
  const originalTip = run.assignedTip(runId, originalOpId);
  const revised = committedScript("writer-v2");
  const revisedRevision = sha256Hex(revised);

  // 1. The first revised resume: the prefix is reused, the committed writer BLOCKS.
  let mark = sequence.length;
  const first = await control.resume(revised);
  const firstResumeDelta = count(sequence.slice(mark));
  const card = run.supervisor.status(runId, token) as { pendingItem?: Record<string, string>; blockedCount: number };
  const pending = card.pendingItem ?? {};

  // 2. A stale-revision approval is refused; 3. the exact approval is recorded.
  const opId = pending["opId"] ?? "";
  let staleOutcome: string;
  try {
    staleOutcome = (await control.approve(opId, sha256Hex(committedScript("writer-v1")))).outcome;
  } catch (error) {
    staleOutcome = (error as { envelope?: { code?: string } }).envelope?.code ?? String(error);
  }
  const stillPendingAfterStale = run.supervisor.pendingItemOf(runId)?.opId === opId;
  const approvalRevision = options.approveRevision === "stale" ? sha256Hex(committedScript("writer-v1")) : (pending["revision"] ?? "");
  let approvalOutcome: string;
  try {
    approvalOutcome = (await control.approve(opId, approvalRevision)).outcome;
  } catch (error) {
    approvalOutcome = (error as { envelope?: { code?: string } }).envelope?.code ?? String(error);
  }

  // 4. The authorized continuation.
  mark = sequence.length;
  const continuation = await control.resume(revised);
  const continuationOrder = sequence.slice(mark);
  const continuationDelta = count(continuationOrder);
  const continuationValue = (await run.supervisor.result(runId, token)).value;

  // 5. A further resume reuses everything, released in recorded order.
  mark = sequence.length;
  const third = await run.supervisor.resume(runId, token, WRITER_GRANT, { revisedScript: revised });
  const thirdDelta = count(sequence.slice(mark));
  await control.close?.();

  // Durable evidence.
  const legacy = rows(path.join(run.workRoot, "runs", runId, "journal.jsonl"));
  const writerDispatches = legacy.filter((r) => r["kind"] === "dispatch" && r["callIdentity"] === "call-2");
  const writerOpIds = writerDispatches.map((r) => String(r["opId"]));
  const replacementOpId = writerOpIds.find((id) => id !== originalOpId);
  const originalRows = rows(path.join(run.workRoot, "runs", runId, "commits", originalOpId, "journal.jsonl"));
  const replacementRows = replacementOpId ? rows(path.join(run.workRoot, "runs", runId, "commits", replacementOpId, "journal.jsonl")) : [];
  const replacementPublication = replacementRows.find((r) => r["kind"] === "publication");
  const replacementTip = replacementPublication ? String(replacementPublication["candidateId"]) : "";
  const parents = replacementTip ? run.git(["rev-list", "--parents", "-n", "1", replacementTip]).split(" ").slice(1) : [];
  const supersededIsAncestor = replacementTip
    ? run.git(["rev-list", replacementTip]).split("\n").includes(originalTip)
    : false;
  const readerDispatchIndex = legacy.findIndex((r, i) => r["kind"] === "dispatch" && r["callIdentity"] === "call-3" &&
    i > legacy.findIndex((x) => x["opId"] === replacementOpId));
  const replacementSettleIndex = legacy.findIndex((r) => r["kind"] === "settle" && r["opId"] === replacementOpId && r["sideEffect"] === "written");
  const merge = run.supervisor.verifiedMergeSet(runId, token);
  let mergedBytes = "";
  let mergeIntroducedOnlyReplacement = false;
  if (replacementOpId && merge.commits.length > 0) {
    const merged = await run.mergeService(runId, replacementOpId).merge({
      integrationBase: run.base, destination: "integration-f12", commits: [...merge.commits],
    });
    if (merged.merged) {
      mergedBytes = run.git(["show", `${merged.commit}:answer.txt`]);
      const introduced = run.git(["rev-list", `${run.base}..${merged.commit}`]).split("\n").filter((c) => c.length > 0 && c !== merged.commit);
      mergeIntroducedOnlyReplacement = introduced.length === 1 && introduced[0] === replacementTip && !introduced.includes(originalTip);
    }
  }
  const decisions = rows(path.join(run.workRoot, "runs", runId, "decisions.jsonl"))
    .map((r) => r["approval"] as Record<string, string> | undefined)
    .filter((a) => a?.["kind"] === "decision" && a["opId"] === opId);
  const decision = decisions[0];
  const continuationReaderPrompt = continuationOrder.find((p) => p.startsWith("read:"));

  return {
    originalValue: original.value,
    originalCounts,
    originalReverseRelease: reverseRelease(runId, original.settlementOrder),
    firstResumeStatus: first.status,
    firstResumeDelta,
    pending: { kind: pending["kind"], opId: pending["opId"], revision: pending["revision"], gateId: pending["gateId"] },
    blockedCountWhilePending: card.blockedCount,
    staleOutcome,
    stillPendingAfterStale,
    approvalOutcome,
    continuationStatus: continuation.status,
    continuationDelta,
    continuationOrder,
    continuationValue,
    thirdStatus: third.status,
    thirdDelta,
    thirdValue: third.value,
    thirdReverseRelease: reverseRelease(runId, third.settlementOrder),
    originalOpId,
    writerOpIds,
    originalReceiptPreserved: originalRows.some((r) => r["kind"] === "receipt") && originalRows.some((r) => r["kind"] === "publication"),
    originalTipUnchanged: run.assignedTip(runId, originalOpId) === originalTip,
    replacementPublished: !!replacementPublication && replacementRows.some((r) => r["kind"] === "receipt"),
    replacementParentIsBase: parents.length === 1 && parents[0] === run.base,
    supersededIsAncestor,
    replacementBytes: replacementTip ? run.git(["show", `${replacementTip}:answer.txt`]) : "",
    readerPrompt: continuationReaderPrompt,
    readerAfterVerifiedSettle: replacementSettleIndex >= 0 && readerDispatchIndex > replacementSettleIndex,
    replacementCheckoutDistinct: run.driver.checkouts.length === 2 && run.driver.checkouts[0] !== run.driver.checkouts[1],
    mergeSet: merge.commits,
    superseded: merge.superseded,
    mergedBytes,
    mergeIntroducedOnlyReplacement,
    decision: decision ? { humanIdentity: decision["humanIdentity"], revision: decision["revision"], opId: decision["opId"] } : undefined,
    revisedRevision,
  };
}

/** Every way the evidence departs from the F12 committed-writer row (empty when it conforms). */
export function committedReplacementViolations(e: CommittedReplacementEvidence): string[] {
  const v: string[] = [];
  const check = (ok: boolean, what: string): void => {
    if (!ok) v.push(what);
  };
  const eq = (a: Counts, b: Counts) => a.prefix === b.prefix && a.writer === b.writer && a.reader === b.reader;
  check(eq(e.originalCounts, { prefix: 2, writer: 1, reader: 1 }), `original counts ${JSON.stringify(e.originalCounts)}`);
  check(e.originalReverseRelease, "the original released the identical prefix prompts in settlement order");
  check(e.firstResumeStatus === "blocked", `first resume status ${e.firstResumeStatus}`);
  check(eq(e.firstResumeDelta, { prefix: 0, writer: 0, reader: 0 }), `first resume adds ${JSON.stringify(e.firstResumeDelta)}`);
  check(e.pending.kind === "approval-gate" && !!e.pending.opId && e.pending.opId !== e.originalOpId,
    "the pending item is an approval gate for a NEW, distinct operation");
  check(e.pending.revision === e.revisedRevision, "the pending replacement is bound to the exact revised revision");
  check(e.blockedCountWhilePending === 1, "the superseded committed writer is shown blocked");
  check(e.staleOutcome === "stale-revision" && e.stillPendingAfterStale, `a stale-revision approval is refused (${e.staleOutcome})`);
  check(e.approvalOutcome === "approved", `the exact approval is recorded (${e.approvalOutcome})`);
  check(e.continuationStatus === "completed", `continuation status ${e.continuationStatus}`);
  check(eq(e.continuationDelta, { prefix: 0, writer: 1, reader: 1 }), `continuation adds ${JSON.stringify(e.continuationDelta)}`);
  check(JSON.stringify(e.continuationOrder) === JSON.stringify(["writer-v2", "read:v2"]), `continuation order ${JSON.stringify(e.continuationOrder)}`);
  check(JSON.stringify(e.continuationValue) === JSON.stringify(["ans-0", "ans-1", "v2", "read-of-v2"]), "the continuation threads the new verified value");
  check(e.thirdStatus === "completed" && eq(e.thirdDelta, { prefix: 0, writer: 0, reader: 0 }), "a further resume reuses everything");
  check(JSON.stringify(e.thirdValue) === JSON.stringify(e.continuationValue) && e.thirdReverseRelease, "the further resume releases in recorded order");
  check(e.writerOpIds.length === 2 && new Set(e.writerOpIds).size === 2 && e.writerOpIds[0] === e.originalOpId &&
    e.writerOpIds[1] === e.pending.opId, `both distinct writer operation ids are recorded (${JSON.stringify(e.writerOpIds)})`);
  check(e.originalReceiptPreserved && e.originalTipUnchanged, "the original receipt and publication are preserved");
  check(e.replacementPublished && e.replacementParentIsBase && !e.supersededIsAncestor,
    "the replacement is verified and published on its own assignment from the expected base");
  check(e.replacementBytes === "v2", `the replacement commit holds the new bytes (${e.replacementBytes})`);
  check(e.readerPrompt === "read:v2" && e.readerAfterVerifiedSettle, "the reader sees the new verified bytes, after the verified settlement");
  check(e.replacementCheckoutDistinct, "the replacement ran in a fresh checkout, not the superseded one");
  check(e.mergeSet.length === 1 && e.superseded.length === 1 && e.mergedBytes === "v2" && e.mergeIntroducedOnlyReplacement,
    "the superseded commit is excluded from the replacement merge");
  check(e.decision?.humanIdentity === "ada" && e.decision.revision === e.revisedRevision && e.decision.opId === e.pending.opId,
    "the decision is journaled with the human actor, exact revision and replacement op");
  return v;
}
