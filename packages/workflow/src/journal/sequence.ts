import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { compileAuthorValidator, type JournalRecord } from "@afw/schemas";
import { permitsCheckpoint } from "../contracts/backend-handle.ts";
import { replayBudgetObservations } from "../contracts/budget-authority.ts";
import { dispatchInputDigest } from "./input-digest.ts";
import { enforcementMeetsAll, raisesAbove, type Grant } from "../permissions/grant.ts";
import { inspectCandidate, noChangeEvidenceDigest } from "./verified-object.ts";

type Tagged = Extract<JournalRecord, { format: "afw-journal/phase-1" }>;
type Row<K> = Extract<Tagged, { kind: K }>;
type AttemptRow = Extract<Tagged, { attemptId: string }>;

function isTagged(row: JournalRecord): row is Tagged {
  return "format" in row;
}

function requireBinding(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error("Inconsistent journal: " + message);
}

function digest(value: unknown): string {
  return "sha-256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function within(grant: Grant, ceiling: Grant): boolean {
  return !raisesAbove(grant, ceiling) && enforcementMeetsAll(grant.enforcement, ceiling.enforcement);
}

function content<T extends Tagged>({ kind: _kind, format: _format, ...body }: T) {
  return body;
}

class Attempt {
  candidate?: Row<"candidate">;
  receipt?: Row<"receipt">;
  publication?: Row<"publication">;
  handles: Row<"handle-checkpoint">["backendHandle"][] = [];
  revoked = false;
  cancelRequested = false;
  fenced = false;
  denied = false;
  inspected = false;
  settled = false;
  reconciled = false;

  private readonly validateOutput: (value: unknown) => boolean;

  constructor(readonly dispatch: Row<"dispatch">) {
    this.validateOutput = dispatch.outputSource === "text" ? value => typeof value === "string" : compileAuthorValidator(dispatch.options.schema);
  }

  record(row: Exclude<AttemptRow, Row<"dispatch">>, appending: boolean): void {
    const assign = this.dispatch.assignment;
    switch (row.kind) {
      case "candidate":
        requireBinding(assign && this.fenced && !this.inspected && !this.candidate && !this.settled && !this.revoked, "candidate lacks an eligible fenced assignment");
        requireBinding(assign.expectedBase === row.expectedBase && digest(row.payload.value) === row.payload.digest, "candidate inputs differ");
        requireBinding(this.validateOutput(row.payload.value), "captured payload fails the admitted output contract");
        if (row.payload.resultToolReceipt) {
          requireBinding(this.dispatch.outputSource === "result-tool" &&
            row.payload.resultToolReceipt.attemptId === row.attemptId &&
            row.payload.resultToolReceipt.outputDigest === row.payload.digest.slice(8), "captured tool receipt differs");
        } else {
          requireBinding(!appending || this.dispatch.outputSource !== "result-tool", "captured tool value lacks accepted receipt");
        }
        this.candidate = row;
        break;
      case "verification-denied":
        requireBinding(this.candidate?.candidateId === row.candidateId && !this.receipt && !this.denied && !this.revoked && !this.settled &&
          row.evidenceDigest === digest(row.evidence), "denial identifies a different candidate or evidence");
        this.denied = true;
        break;
      case "receipt": {
        const c = this.candidate;
        requireBinding(assign && c && !this.receipt && !this.revoked && !this.denied && !this.settled, "no eligible candidate for receipt");
        requireBinding(row.branch === assign.branch && row.expectedBase === assign.expectedBase &&
          row.scopeDigest === digest(assign.permitted) && isDeepStrictEqual(row.checker, assign.checker) &&
          row.candidateId === c.candidateId && row.tree === c.tree && row.fullDiffDigest === c.fullDiffDigest &&
          row.checkerOutcome.evidenceDigest === digest(row.checkerOutcome.evidence) &&
          row.payloadDigest === c.payload.digest, "receipt differs from the assigned inputs or captured candidate");
        this.receipt = row;
        break;
      }
      case "publication":
        requireBinding(this.receipt && !this.revoked && !this.publication && !this.settled &&
          this.receipt.branch === row.branch && this.receipt.candidateId === row.candidateId, "publication lacks its exact passing receipt");
        // publish checks the deadline at the fresh CAS. Appending an already-applied
        // move is validated against its exact current tip and complete object below.
        this.publication = row;
        break;
      case "reconcile":
        if (row.resolution === "done") {
          requireBinding(!this.reconciled && this.receipt && this.publication &&
            isDeepStrictEqual(content(this.receipt), row.receipt) && isDeepStrictEqual(content(this.publication), row.publication),
          "completed reconciliation lacks its passing receipt and durable publication");
          requireBinding(!row.backendHandle || this.handles.some(h => isDeepStrictEqual(h, row.backendHandle)), "unknown reconciliation handle");
          this.reconciled = true;
        }
        break;
      case "settle":
        requireBinding(!this.settled && this.dispatch.outputSource === row.outputSource, "settlement mode or attempt differs");
        if ("value" in row) {
          requireBinding(this.validateOutput(row.value), "settled value fails the admitted output contract");
          requireBinding(!this.revoked && !this.denied && row.sideEffect !== "pending" && row.sideEffect !== "denied", "ineligible success");
          requireBinding(!appending || this.publication || Date.now() < this.dispatch.deadlineAt, "settlement deadline expired");
        }
        if (row.sideEffect === "written" || this.publication) {
          requireBinding(this.publication && "value" in row && row.sideEffect === "written" && row.branch === this.publication.branch &&
            row.commit === this.publication.candidateId && isDeepStrictEqual(row.value, this.candidate?.payload.value), "settlement differs from publication");
        } else {
          requireBinding(!row.branch && !row.commit, "unpublished settlement carries ref evidence");
          if (assign && "value" in row) requireBinding(this.fenced && this.inspected && !this.candidate, "writer lacks a fenced no-change inspection");
          if (this.revoked && assign && !this.inspected) requireBinding(row.sideEffect === "pending", "revoked writer is still pending inspection");
        }
        this.settled = true;
        break;
      case "handle-checkpoint":
        requireBinding(!this.revoked && !this.settled && this.dispatch.recovery &&
          permitsCheckpoint(this.dispatch.driver, this.dispatch.route, this.dispatch.recovery.mapping, row.backendHandle),
          "handle differs from the dispatched route mapping");
        requireBinding(!this.handles.some(h => h.kind === row.backendHandle.kind), "provider handle was already checkpointed");
        this.handles.push(row.backendHandle);
        break;
      case "revocation":
        requireBinding(!this.revoked && !this.publication && !this.settled, "attempt is already closed");
        requireBinding(row.cause !== "timeout" || !appending || Date.now() >= this.dispatch.deadlineAt, "timeout precedes the dispatch deadline");
        this.revoked = true;
        break;
      case "cancellation-request":
        requireBinding(this.revoked && !this.cancelRequested && row.driver === this.dispatch.driver, "cancellation does not name the owning driver");
        this.cancelRequested = true;
        break;
      case "writer-fenced":
        requireBinding(!this.fenced && !this.publication, "writer was already fenced or published");
        this.fenced = true;
        break;
      case "effect-disposition":
        requireBinding(this.fenced && !this.inspected &&
          (this.revoked || (assign && row.effect === "none" && !this.candidate && !this.settled)),
        "effect inspection requires a fenced eligible attempt");
        this.inspected = true;
        break;
    }
  }
}

/** Check the complete prefix before a validated append or replay releases any durable row. */
export function checkSequence(records: readonly JournalRecord[], repository?: string, appended?: JournalRecord, beforeRefUpdate = false): void {
  if (records.length === 0) return;
  const header = records[0];
  requireBinding(header?.kind === "run-open", "first record must open the run");
  const tagged = "format" in header;
  for (const row of records.slice(1)) {
    requireBinding(row.kind !== "run-open" && ("format" in row) === tagged, "record format or run-open differs");
  }
  if (!isTagged(header)) return;
  requireBinding(within(header.resolvedGrant, header.callerGrant) && within(header.resolvedGrant, header.projectPolicy), "run grant exceeds authority");
  requireBinding(header.argsIdentity === digest(header.args), "admitted args digest differs");
  const attempts = new Map<string, Attempt>();
  const operations = new Map<string, Attempt>();
  const pending = new Map<string, Extract<Row<"human-decision">["approval"], { kind: "pending" }>>();
  const resolved = new Set<string>();
  const deniedGates = new Set<string>();
  const assignedBranches = new Set<string>();
  let script = header.script.hash;
  const observations: Row<"budget-observation">["observation"][] = [];
  let settlementOrder = 0;
  for (const row of records.slice(1)) {
    if (!("format" in row)) throw new Error("Unexpected untagged record");
    if ("runId" in row) requireBinding(row.runId === header.runId, "record belongs to a different run");
    switch (row.kind) {
      case "run-open":
        throw new Error("Run already open");
      case "replay-invocation":
        requireBinding(row.previousScriptDigest === script && row.argsIdentity === header.argsIdentity, "revised invocation differs from its predecessor");
        script = row.scriptDigest;
        break;
      case "budget-observation": {
        const event = row.observation;
        requireBinding(header.budget, "budget activity lacks its original ledger binding");
        if (event.kind === "release" && event.runId === header.runId) {
          const attempt = operations.get(event.opId);
          requireBinding(!attempt?.dispatch.assignment || !attempt.revoked || attempt.inspected, "a revoked writer still holds its reservation");
        }
        observations.push(event);
        break;
      }
      case "human-decision": {
        const a = row.approval;
        requireBinding(a.runId === header.runId, "human action belongs to a different run");
        const key = JSON.stringify([a.opId, a.revision, a.target.kind, a.target.kind === "needs-input" ? a.target.question : a.target.gateId]);
        requireBinding(!resolved.has(key), "duplicate human decision");
        if (a.kind === "pending") {
          requireBinding(!pending.has(a.opId), "operation already has a pending human action");
          pending.set(a.opId, a);
        } else {
          const item = pending.get(a.opId);
          requireBinding(item && item.revision === a.revision && isDeepStrictEqual(item.target, a.target) &&
            a.runCapabilityDigest === header.runCapabilityDigest, "human decision differs from the pending item");
          pending.delete(a.opId);
          resolved.add(key);
          if (a.decision === "deny") deniedGates.add(a.opId);
        }
        break;
      }
      case "dispatch": {
        const prior = operations.get(row.opId);
        requireBinding(!pending.has(row.opId) && !deniedGates.has(row.opId), "operation is awaiting or lacks approval");
        requireBinding(row.admissionOrder === attempts.size && !attempts.has(row.attemptId) &&
          (!prior || (prior.revoked && (!prior.dispatch.assignment || prior.inspected))), "duplicate, unordered or still-live dispatch");
        requireBinding(within(row.resolvedGrant, header.resolvedGrant), "dispatch exceeds the run grant");
        requireBinding(row.inputDigest === dispatchInputDigest(header.argsIdentity, row), "resolved dispatch inputs differ from their digest");
        if (row.recovery) requireBinding(row.route === row.recovery.route &&
          (row.recovery.mapping.providerKey !== "unavailable") === (row.recovery.requestKey !== undefined), "route or provider key differs from mapping");
        if (row.assignment) {
          const a = row.assignment;
          requireBinding(new Set(a.permitted.map(change => change.path)).size === a.permitted.length, "duplicate path in permitted change set");
          requireBinding(row.resolvedGrant.level !== "read-only" && row.runId === a.runId && row.opId === a.opId &&
            row.attemptId === a.attemptId && a.expectedBase === row.worktree.baseCommit &&
            a.inputDigest === row.inputDigest && a.deadlineAt === row.deadlineAt && !assignedBranches.has(a.branch), "writer assignment differs from dispatch");
          assignedBranches.add(a.branch);
        }
        const attempt = new Attempt(row);
        attempts.set(row.attemptId, attempt);
        operations.set(row.opId, attempt);
        break;
      }
      default: {
        const attempt = attempts.get(row.attemptId);
        requireBinding(attempt && attempt.dispatch.opId === row.opId, "record lacks its dispatched attempt");
        if (row.kind === "effect-disposition" && !attempt.revoked) {
          requireBinding(repository && attempt.dispatch.assignment &&
            row.evidenceDigest === noChangeEvidenceDigest(repository, attempt.dispatch.assignment), "no-change evidence differs from the assigned tree");
        }
        if (row.kind === "settle") {
          requireBinding(!pending.has(row.opId) && (!deniedGates.has(row.opId) || row.failure?.code === "approval-denied"), "operation lacks its human decision");
          requireBinding(row.settlementOrder === settlementOrder++, "settlements out of order");
        }
        attempt.record(row, row === appended);
      }
    }
  }
  if (header.budget) replayBudgetObservations(header.budget.mode, header.budget.total, observations);
  for (const attempt of attempts.values()) {
    if (attempt.candidate && attempt.dispatch.assignment) {
      requireBinding(repository, "trusted repository is required for writer evidence");
      const alreadyPublished = attempt.publication && !(beforeRefUpdate && attempt.publication === appended);
      inspectCandidate(repository, attempt.dispatch.assignment, attempt.candidate, !!attempt.receipt, !!alreadyPublished);
    }
  }
}
