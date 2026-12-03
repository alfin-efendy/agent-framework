// Writer recovery through the supervisor's resume (spec sections 6.1, 7.3, 9.3;
// fixtures F41 and F12).
//
// A fenced checkout-only writer keeps its authoritative effect evidence in a
// SEPARATE tagged commit journal (`runs/<id>/commits/<opId>/journal.jsonl`), written
// only by the supervisor: the bound assignment, the fence observation, the immutable
// candidate, the passing receipt and the publication record. On resume the
// supervisor reconciles a fenced writer op from that journal, never from a worker
// claim and never by dispatching the writer again:
//
//   | durable state at interruption                     | recovery                       |
//   |---------------------------------------------------|--------------------------------|
//   | no trustworthy candidate/payload checkpoint       | block, retain the checkout     |
//   | candidate checkpoint, no passing receipt          | verify assignment + payload,   |
//   |                                                   | rerun the SAME pinned checker  |
//   |                                                   | on the immutable id; pass      |
//   |                                                   | permits ONE promotion          |
//   | passing receipt durable, ref still at base        | revalidate, ONE conditional    |
//   |                                                   | promotion                      |
//   | ref equals the receipted id, no publication       | verify receipt + exact ref,    |
//   |                                                   | record publication, settle     |
//   |                                                   | once, zero additional moves    |
//   | unexpected tip / mismatched evidence /            | block, zero merge entries      |
//   | unreceipted ref advance                           |                                |
//
// A settled written effect is reused only after its receipt, publication and the
// exact assigned ref are revalidated. The caller holds the run lock; the commit
// journal holds its own lock per decision, so one owner records the outcome.
//
// The second half is the committed-writer replacement authority (spec 6.1, 9.3): a
// previously committed writer in a strict-prefix-invalidated suffix blocks dependent
// work until an authorized human approves a NEW, distinct replacement operation bound
// to the revised inputs, grant, scope, checker and expected base. The replacement
// identity, its durable approval lookup, its durable binding record and the verified
// merge set that EXCLUDES the superseded commit live here. The supervisor wires them.

import { closeSync, existsSync, fsyncSync, openSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createRunScopedDirectory } from "./registry-root.ts";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { JournalRecord } from "@afw/schemas";
import type { Redactor } from "@afw/compaction";
import { Journal } from "../journal/journal.ts";
import { recoverWrittenEffect } from "../journal/replay.ts";
import { assignedRefTip } from "../journal/verified-object.ts";
import type {
  CandidateCapture,
  CheckerIdentity,
  CommitReceipt,
  OperationAssignment,
  PermittedChange,
  PublishedCandidate,
  VerificationVerdict,
} from "../contracts/commit-service.ts";
import type { CreatedWorktree } from "../worktree.ts";

type Tagged = Extract<JournalRecord, { format: "afw-journal/phase-1" }>;
type Row<K> = Extract<Tagged, { kind: K }>;

function isTagged(row: JournalRecord): row is Tagged {
  return "format" in row;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function samePath(left: string, right: string): boolean {
  if (process.platform !== "win32") return path.resolve(left) === path.resolve(right);
  return path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();
}

function writeDurable(filePath: string, value: unknown): void {
  createRunScopedDirectory(path.dirname(filePath));
  const fd = openSync(filePath, "w");
  try {
    writeFileSync(fd, JSON.stringify(value));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function readJson<T>(filePath: string): T | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
}

// --- Fenced-writer reconciliation (spec 7.3 recovery table) ----------------------------

/** What the recorded legacy run journal says about the op's dispatch (the expectation the commit journal must match). */
export interface WriterExpectation {
  readonly runId: string;
  readonly opId: string;
  /** The assigned branch the writer's effect may be promoted on. */
  readonly branch: string;
  /** The expected base the assignment was bound to. */
  readonly base: string;
  /** The assigned checkout the worker wrote into. */
  readonly checkout: string;
  readonly prompt: string;
  readonly driver: string;
  readonly driverVersion: string;
}

/** The structural view of a recorded legacy settle the reconciliation consults. */
export interface LegacySettleView {
  readonly sideEffect: string;
  readonly value?: unknown;
  readonly failure?: unknown;
  readonly branch?: string;
  readonly commit?: string;
  readonly resultToolReceipt?: unknown;
}

/** The outcome of reconciling one op against its tagged commit journal. */
export type WriterReconciliation =
  /** Not a fenced writer op (no commit journal), or a legacy failure: the existing path decides. */
  | { readonly kind: "legacy" }
  /** A verified, published written effect (revalidated, or recovered exactly once). */
  | {
      readonly kind: "written";
      readonly value: unknown;
      readonly receipt: CommitReceipt;
      readonly publication: PublishedCandidate;
      readonly outputSource: "text" | "native" | "result-tool" | "repair";
      readonly resultToolReceipt?: CandidateCapture["payload"]["resultToolReceipt"];
      /** True when this resume completed the durable sequence (false when a settled effect was revalidated). */
      readonly recovered: boolean;
      /** True when the pinned checker was rerun on the immutable candidate during this recovery. */
      readonly reverified: boolean;
    }
  /** Insufficient, mismatched or failing evidence: the op stays blocked (ref untouched). */
  | { readonly kind: "blocked"; readonly reason: string };

/** Re-run the SAME pinned checker on the immutable candidate through the trusted commit service. */
export type CandidateVerifier = (
  journal: Journal,
  assignment: OperationAssignment,
  candidate: CandidateCapture,
) => Promise<VerificationVerdict>;

function blocked(reason: string): WriterReconciliation {
  return { kind: "blocked", reason };
}

/**
 * Reconcile one writer op from its tagged commit journal (spec 7.3). The legacy run
 * journal supplies the expectation (op, assigned branch/base/checkout, prompt, driver)
 * the commit journal's durable assignment must match exactly; any mismatch, a journal
 * that fails its sequence/integrity check (a tampered candidate, a moved published
 * ref) or an ineligible ref tip blocks. A worker claim is never consulted: the only
 * evidence is the supervisor's own candidate, receipt and publication records and the
 * live ref. The writer is never dispatched again here.
 */
export async function reconcileFencedWriter(input: {
  readonly journalPath: string;
  readonly repository: string;
  readonly redactor: Redactor;
  readonly expected: WriterExpectation;
  readonly settled?: LegacySettleView | undefined;
  readonly verify: CandidateVerifier;
}): Promise<WriterReconciliation> {
  if (!existsSync(input.journalPath)) return { kind: "legacy" };
  const { expected: e, repository } = input;
  const journal = new Journal(input.journalPath, repository, undefined, input.redactor);
  let rows: JournalRecord[];
  try {
    rows = journal.readAll();
  } catch (error) {
    return blocked(`the writer's commit journal failed verification: ${message(error)}`);
  }
  const dispatches = rows.filter((row): row is Row<"dispatch"> => isTagged(row) && row.kind === "dispatch");
  const dispatch = dispatches[0];
  if (dispatches.length !== 1 || !dispatch?.assignment) {
    return blocked("the writer's commit journal does not bind exactly one durable assignment");
  }
  const a = dispatch.assignment;
  if (a.runId !== e.runId || a.opId !== e.opId || dispatch.opId !== e.opId || dispatch.runId !== e.runId ||
      a.branch !== e.branch || a.expectedBase !== e.base || dispatch.worktree.baseCommit !== e.base ||
      dispatch.worktree.owner !== e.runId || !samePath(dispatch.worktree.path, e.checkout) ||
      dispatch.prompt !== e.prompt || dispatch.driver !== e.driver || dispatch.driverVersion !== e.driverVersion) {
    return blocked("the writer's durable assignment does not match the recorded dispatch, branch, base or checkout");
  }
  const binding = { runId: a.runId, opId: a.opId, attemptId: a.attemptId };
  const mine = <K extends Tagged["kind"]>(kind: K, from: readonly JournalRecord[] = rows): Row<K> | undefined =>
    from.find((row): row is Row<K> => isTagged(row) && row.kind === kind && "attemptId" in row &&
      (row as { attemptId: string }).attemptId === a.attemptId);
  const candidate = mine("candidate");
  const receipt = mine("receipt");
  const publication = mine("publication");

  if (input.settled) {
    const settled = input.settled;
    if (settled.failure !== undefined || !Object.hasOwn(settled, "value")) {
      // A failed attempt never published; a published effect behind a failure is inconsistent.
      return publication ? blocked("a failed settlement has a published effect") : { kind: "legacy" };
    }
    if (settled.sideEffect !== "written") {
      // A no-effect settlement must not hide a captured or published candidate.
      return candidate || receipt || publication
        ? blocked("a no-effect settlement has a captured candidate")
        : { kind: "legacy" };
    }
    // Recovery after settlement reuses the durable result only after revalidating its
    // receipt, publication and the exact assigned ref (spec 7.3, 6.1).
    if (!candidate || !receipt || !publication) {
      return blocked("the settled written effect lacks its passing receipt or durable publication");
    }
    if (assignedRefTip(repository, a.branch) !== publication.candidateId) {
      return blocked("the assigned ref no longer equals the published, receipted commit");
    }
    const branchMatches = settled.branch === a.branch || settled.branch === "refs/heads/" + a.branch;
    if (!branchMatches || settled.commit !== publication.candidateId || receipt.candidateId !== publication.candidateId ||
        !isDeepStrictEqual(settled.value, candidate.payload.value) || (dispatch.outputSource === "result-tool" &&
          (!candidate.payload.resultToolReceipt || !isDeepStrictEqual(settled.resultToolReceipt, candidate.payload.resultToolReceipt)))) {
      return blocked("the settled written effect differs from its receipt and publication");
    }
    return {
      kind: "written", value: candidate.payload.value, receipt: strip(receipt), publication: strip(publication),
      outputSource: dispatch.outputSource, recovered: false, reverified: false,
      ...(candidate.payload.resultToolReceipt ? { resultToolReceipt: candidate.payload.resultToolReceipt } : {}),
    };
  }

  // A pending op: drive the durable sequence to completion from the recorded state.
  const refTip =(branch: string): string | undefined => assignedRefTip(repository, branch);
  let decision = recoverWrittenEffect(rows, binding, { refTip });
  let reverified = false;
  if (decision.action === "verify") {
    let verdict: VerificationVerdict;
    try {
      verdict = await input.verify(journal, a, decision.candidate);
    } catch (error) {
      return blocked(`the immutable candidate could not be re-verified: ${message(error)}`);
    }
    if (verdict.verdict !== "pass") {
      return blocked(`the re-run pinned checker returned ${verdict.verdict}; the assigned ref stays at base`);
    }
    reverified = true;
    try {
      decision = recoverWrittenEffect(journal.readAll(), binding, { refTip });
    } catch (error) {
      return blocked(`the re-verified commit journal failed verification: ${message(error)}`);
    }
  }
  if (decision.action === "block") return blocked(decision.reason);
  if (decision.action === "verify") return blocked("the candidate has no passing receipt after re-verification");
  let outcome;
  try {
    // Promote (one conditional CAS), record an already-applied publication with zero
    // further ref moves, or confirm a durable publication; then record the one tagged
    // reconciliation and settlement under the commit journal's own lock.
    outcome = await journal.recoverWrittenEffect(binding);
  } catch (error) {
    return blocked(`the verified effect could not be reconciled: ${message(error)}`);
  }
  if (outcome.action !== "done") {
    return blocked(outcome.action === "block" ? outcome.reason : "the verified effect could not be published");
  }
  const after = journal.readAll();
  const captured = mine("candidate", after);
  if (!captured || captured.candidateId !== outcome.publication.candidateId) {
    return blocked("the published commit differs from its candidate checkpoint");
  }
  return {
    kind: "written", value: captured.payload.value, receipt: outcome.receipt, publication: outcome.publication,
    outputSource: dispatch.outputSource, recovered: true, reverified,
    ...(captured.payload.resultToolReceipt ? { resultToolReceipt: captured.payload.resultToolReceipt } : {}),
  };
}

function strip<K extends Tagged["kind"]>(row: Row<K>): Omit<Row<K>, "kind" | "format"> {
  const { kind: _kind, format: _format, ...body } = row as Row<K> & { kind: K; format: string };
  return body as unknown as Omit<Row<K>, "kind" | "format">;
}

/** The published commit of a writer op's commit journal, if one is durably recorded. */
export function publishedCommitOf(journalPath: string, repository: string, redactor?: Redactor): string | undefined {
  if (!existsSync(journalPath)) return undefined;
  try {
    const rows = new Journal(journalPath, repository, undefined, redactor).readAll();
    const publication = rows.find((row): row is Row<"publication"> => isTagged(row) && row.kind === "publication");
    return publication?.candidateId;
  } catch {
    return undefined;
  }
}

// --- Committed-writer replacement (spec 6.1, 9.3) ---------------------------------------

/** The exact replacement intent an authorized human approves (spec 6.1). */
export interface ReplacementIntent {
  readonly runId: string;
  readonly callIdentity: string;
  /** The superseded committed writer op and its published commit. */
  readonly supersedes: { readonly opId: string; readonly commit: string | null };
  /** The run revision (the revised script digest) the approval is bound to. */
  readonly revision: string;
  /** The revised, grant-bound input identity at this position. */
  readonly inputsDigest: string;
  /** The canonical effective step grant. */
  readonly grant: string;
  readonly permitted: readonly PermittedChange[];
  readonly checker: CheckerIdentity;
  readonly expectedBase: string;
}

/** The distinct identity derived from a replacement intent. */
export interface ReplacementIdentity {
  /** The NEW operation id (distinct from the superseded op). */
  readonly opId: string;
  /** The approval gate bound to the exact intent digest. */
  readonly gateId: string;
  readonly intentDigest: string;
  /** The worktree task slug for the replacement's separate assignment. */
  readonly task: string;
}

/** Derive the distinct replacement op id and gate from the exact intent (a new authorization issues a new id). */
export function replacementIdentity(intent: ReplacementIntent): ReplacementIdentity {
  const intentDigest = sha256(JSON.stringify(intent));
  const short = intentDigest.slice(0, 12);
  return {
    opId: `${intent.runId}-${intent.callIdentity}-r${short}`,
    gateId: `replace-writer:${intentDigest}`,
    intentDigest,
    task: `replace-${intent.callIdentity}-${short}`,
  };
}

type ApprovalRow = {
  readonly kind?: string;
  readonly approval?: {
    readonly kind?: string;
    readonly decision?: string;
    readonly runId?: string;
    readonly opId?: string;
    readonly revision?: string;
    readonly humanIdentity?: string;
    readonly runCapabilityDigest?: string;
    readonly target?: { readonly kind?: string; readonly gateId?: string };
  };
};

/**
 * Look up the durable human decision for a replacement gate in the run's decisions
 * log (spec 9.3): the pending item raised for exactly this op, revision and gate,
 * followed by an authenticated decision bound to the same op, revision, gate, run
 * capability digest and a nonempty human identity. Anything else is "none".
 */
export function replacementDecision(
  decisionsFile: string,
  binding: { readonly runId: string; readonly opId: string; readonly revision: string; readonly gateId: string; readonly capabilityDigest: string },
): "approved" | "denied" | "none" {
  if (!existsSync(decisionsFile)) return "none";
  let lines: string[];
  try {
    lines = readFileSync(decisionsFile, "utf8").split("\n").filter((line) => line.trim().length > 0);
  } catch {
    return "none";
  }
  let raised = false;
  for (const line of lines) {
    let row: ApprovalRow;
    try {
      row = JSON.parse(line) as ApprovalRow;
    } catch {
      return "none";
    }
    const a = row.approval;
    if (row.kind !== "human-decision" || !a || a.runId !== binding.runId || a.opId !== binding.opId ||
        a.revision !== binding.revision || a.target?.kind !== "approval-gate" || a.target.gateId !== binding.gateId) continue;
    if (a.kind === "pending") {
      raised = true;
      continue;
    }
    if (a.kind === "decision" && raised && a.runCapabilityDigest === binding.capabilityDigest &&
        typeof a.humanIdentity === "string" && a.humanIdentity.trim().length > 0) {
      if (a.decision === "approve") return "approved";
      if (a.decision === "deny") return "denied";
    }
  }
  return "none";
}

/** The durable binding of an approved replacement op (written before its dispatch). */
export interface ReplacementRecord {
  readonly opId: string;
  readonly callIdentity: string;
  readonly supersedes: { readonly opId: string; readonly commit: string | null };
  readonly revision: string;
  readonly gateId: string;
  readonly intentDigest: string;
  /** The replacement's SEPARATE assignment: its own branch and fresh checkout cut from the expected base. */
  readonly worktree: CreatedWorktree;
}

function replacementPath(runDirectory: string, opId: string): string {
  return path.join(runDirectory, "replacements", `${opId}.json`);
}

/** Persist the replacement binding durably before its dispatch. */
export function writeReplacementRecord(runDirectory: string, record: ReplacementRecord): void {
  writeDurable(replacementPath(runDirectory, record.opId), record);
}

/** Read a replacement binding (undefined when absent or malformed). */
export function readReplacementRecord(runDirectory: string, opId: string): ReplacementRecord | undefined {
  if (!/^[A-Za-z0-9._-]+$/.test(opId)) return undefined;
  const record = readJson<ReplacementRecord>(replacementPath(runDirectory, opId));
  if (!record || record.opId !== opId || typeof record.callIdentity !== "string" || typeof record.gateId !== "string" ||
      typeof record.revision !== "string" || !record.supersedes || typeof record.supersedes.opId !== "string" ||
      !record.worktree?.binding || typeof record.worktree.branch !== "string") return undefined;
  return record;
}

/**
 * The replacement binding for a recorded dispatch, accepted ONLY when it is backed by
 * a durable record for this exact op/call position/checkout AND the authenticated
 * human approval of its exact gate and revision (spec 6.1, 9.3).
 */
export function approvedReplacementFor(
  runDirectory: string,
  input: { readonly runId: string; readonly opId: string; readonly callIdentity: string; readonly checkout?: string;
    readonly baseCommit?: string; readonly owner?: string; readonly capabilityDigest: string | undefined },
): ReplacementRecord | undefined {
  if (!input.capabilityDigest) return undefined;
  const record = readReplacementRecord(runDirectory, input.opId);
  if (!record || record.callIdentity !== input.callIdentity || !record.opId.startsWith(`${input.runId}-${input.callIdentity}-r`)) {
    return undefined;
  }
  const b = record.worktree.binding;
  if (input.checkout !== undefined && !samePath(b.path, input.checkout)) return undefined;
  if (input.baseCommit !== undefined && b.baseCommit !== input.baseCommit) return undefined;
  if (input.owner !== undefined && b.owner !== input.owner) return undefined;
  const decision = replacementDecision(path.join(runDirectory, "decisions.jsonl"), {
    runId: input.runId, opId: record.opId, revision: record.revision, gateId: record.gateId,
    capabilityDigest: input.capabilityDigest,
  });
  return decision === "approved" ? record : undefined;
}

/**
 * The verified merge set of a run (spec 7.3 step 5, 6.1): every writer op whose commit
 * journal proves a passing receipt AND a durable publication with the assigned ref at
 * exactly the receipted commit, EXCLUDING every commit superseded by an approved
 * replacement. A superseded commit never enters a replacement merge, and an unproven
 * or blocked effect contributes zero merge entries.
 */
export function verifiedMergeSet(
  runDirectory: string,
  repository: string,
  capabilityDigest: string | undefined,
  redactor?: Redactor,
): { readonly commits: readonly string[]; readonly superseded: readonly string[]; readonly byOp: Readonly<Record<string, string>> } {
  const runId = path.basename(runDirectory);
  const supersededOps = new Set<string>();
  const replacementsDir = path.join(runDirectory, "replacements");
  if (existsSync(replacementsDir)) {
    for (const name of readdirSync(replacementsDir)) {
      if (!name.endsWith(".json")) continue;
      const opId = name.slice(0, -".json".length);
      const record = readReplacementRecord(runDirectory, opId);
      if (!record) continue;
      const approved = approvedReplacementFor(runDirectory, {
        runId, opId, callIdentity: record.callIdentity, capabilityDigest,
      });
      if (approved) supersededOps.add(approved.supersedes.opId);
    }
  }
  const byOp: Record<string, string> = {};
  const commits: string[] = [];
  const superseded: string[] = [];
  const commitsDir = path.join(runDirectory, "commits");
  if (!existsSync(commitsDir)) return { commits, superseded, byOp };
  for (const opId of readdirSync(commitsDir).sort()) {
    const journalPath = path.join(commitsDir, opId, "journal.jsonl");
    if (!existsSync(journalPath)) continue;
    let rows: JournalRecord[];
    try {
      rows = new Journal(journalPath, repository, undefined, redactor).readAll();
    } catch {
      continue; // a journal that fails verification contributes no merge entry
    }
    const receipt = rows.find((row): row is Row<"receipt"> => isTagged(row) && row.kind === "receipt");
    const publication = rows.find((row): row is Row<"publication"> => isTagged(row) && row.kind === "publication");
    if (!receipt || !publication || receipt.candidateId !== publication.candidateId) continue;
    if (assignedRefTip(repository, publication.branch) !== publication.candidateId) continue;
    if (supersededOps.has(opId)) {
      superseded.push(publication.candidateId);
      continue;
    }
    byOp[opId] = publication.candidateId;
    commits.push(publication.candidateId);
  }
  return { commits, superseded, byOp };
}
