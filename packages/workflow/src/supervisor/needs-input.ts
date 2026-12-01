// Pending items and human decisions (spec 9.3; fixtures F45, F46).
//
// A worker that needs user input submits a question through its step-bound
// callback; a policy approval gate pauses only its gated work. Either way the
// supervisor persists a PENDING item (operation id, evidence, exact revision) and
// suspends that one call. A separate authenticated human later Answers or
// Approves/Denies, bound to the human, the run, the pending question/gate, the
// operation and the EXACT revision. The decision is journaled under the run lock
// before the suspended call is released, and the call settles EXACTLY ONCE: a
// stale/wrong-run/nonhuman attempt leaves the item pending, and re-delivery of a
// recorded decision never starts the operation twice (idempotent).
//
// This module is the mechanism; `approval.ts` is the authenticated facade that
// binds a presented run capability and human identity to a decision. The journal
// is the wave-1 `JournalWriter` seam, so the engine never imports the concrete
// journal; every record it writes is schema-valid (`human-decision`).

import { validate, formatErrors } from "@afw/schemas";
import type { Approval, JournalRecord } from "@afw/schemas";
import type { JournalWriter } from "../contracts/journal-writer.ts";

// The approval record sub-shapes, derived from the one exported `Approval` union so
// the engine stays bound to the published schema without reaching into generated files.
export type Pending = Extract<Approval, { kind: "pending" }>;
export type Decision = Extract<Approval, { kind: "decision" }>;
export type Target = Pending["target"];

/** How a resolved decision continues the suspended call. */
export type DecisionOutcome =
  | { readonly kind: "answered"; readonly value: unknown }
  | { readonly kind: "approved" }
  | { readonly kind: "denied" };

/** Why a decision was refused; the pending item stays pending in every case. */
export type DecisionRefusal =
  | "unknown-pending"
  | "wrong-run"
  | "stale-revision"
  | "human-evidence-required"
  | "capability-mismatch"
  | "target-mismatch"
  | "invalid-answer"
  | "already-decided"
  // The validated answer could not be admitted credential-free; it is refused so a
  // credential never crosses back on the IPC reply (spec 13.1).
  | "credential-bearing-answer";

/** The outcome of resolving a decision against the pending store. */
export type ResolveResult =
  | { readonly status: "resolved"; readonly outcome: DecisionOutcome; readonly alreadyRecorded: boolean }
  | { readonly status: "refused"; readonly code: DecisionRefusal };

/** Validate a question's answer against the step's schema; returns the admitted value. */
export type AnswerValidator = (answer: unknown) => { ok: true; value: unknown } | { ok: false; error: string };
type AnswerProjector = (answer: unknown) => { kind: "admitted"; value: unknown } | { kind: "error" | "reference" };

interface Suspended {
  readonly pending: Pending;
  /** The run capability digest the decision must match (never the capability bytes). */
  readonly capabilityDigest: string;
  readonly validate?: AnswerValidator;
  readonly projectAnswer?: AnswerProjector;
  resolve(outcome: DecisionOutcome): void;
  /** The recorded decision once one has settled this item (for idempotent re-delivery). */
  recorded?: { decision: Decision; outcome: DecisionOutcome };
}

/** Parameters to raise a pending item and suspend its call. */
export interface SuspendInput {
  readonly runId: string;
  readonly opId: string;
  readonly revision: string;
  readonly target: Target;
  readonly evidence: unknown;
  /** The run capability digest the eventual decision is bound to. */
  readonly capabilityDigest: string;
  /** For a question, validate the human's answer against the step schema. */
  readonly validate?: AnswerValidator;
  readonly projectAnswer?: AnswerProjector;
}

/**
 * The supervisor's pending-item store. One instance per supervisor; it journals
 * each pending item and each decision under the run lock through the injected
 * journal writer, suspends a call until its decision arrives, and settles it once.
 */
export class PendingDecisions {
  private readonly items = new Map<string, Suspended>();

  constructor(private readonly journal: (runId: string) => JournalWriter) {}

  /** The current pending item for a run (for the status card), or undefined. */
  pendingFor(runId: string): Pending | undefined {
    for (const item of this.items.values()) {
      if (item.pending.runId === runId && item.recorded === undefined) return item.pending;
    }
    return undefined;
  }

  /** Whether an operation currently has a pending item awaiting a decision. */
  isPending(opId: string): boolean {
    const item = this.items.get(opId);
    return item !== undefined && item.recorded === undefined;
  }

  /** The pending item for an operation (its target, revision and run), or undefined. */
  pendingItem(opId: string): Pending | undefined {
    return this.items.get(opId)?.pending;
  }

  /**
   * Raise a pending item and suspend its call. The pending record is journaled
   * (`human-decision`/pending) before the returned promise is handed back, so the
   * card shows the item and a crash leaves it recoverable. The promise resolves
   * with the human's decision outcome; it never rejects for a worker's wait.
   */
  suspend(input: SuspendInput): Promise<DecisionOutcome> {
    if (this.items.has(input.opId)) throw new Error(`a pending item already exists for operation ${input.opId}`);
    const pending: Pending = {
      kind: "pending",
      runId: input.runId,
      opId: input.opId,
      revision: input.revision,
      target: input.target,
      evidence: input.evidence as Pending["evidence"],
    };
    this.record(input.runId, pending);
    return new Promise<DecisionOutcome>((resolve) => {
      this.items.set(input.opId, {
        pending,
        capabilityDigest: input.capabilityDigest,
        ...(input.validate ? { validate: input.validate } : {}),
        ...(input.projectAnswer ? { projectAnswer: input.projectAnswer } : {}),
        resolve,
      });
    });
  }

  /**
   * Re-gate a pending item that is ALREADY durable in the decisions log (spec 9.3): a
   * fresh supervisor reloads it so an authenticated human can decide it after a restart.
   * Nothing is journaled here — the durable pending row is the one already recorded, so
   * a restart never raises a duplicate. The decision path is exactly `suspend`'s.
   */
  restore(input: { readonly pending: Pending; readonly capabilityDigest: string }): Promise<DecisionOutcome> {
    const { pending } = input;
    if (pending.kind !== "pending" || this.items.has(pending.opId)) {
      throw new Error(`a pending item already exists for operation ${pending.opId}`);
    }
    const checked = validate("approval", pending);
    if (!checked.ok) throw new Error(`refusing to re-gate an invalid pending item: ${formatErrors(checked.errors)}`);
    return new Promise<DecisionOutcome>((resolve) => {
      this.items.set(pending.opId, { pending: structuredClone(pending), capabilityDigest: input.capabilityDigest, resolve });
    });
  }

  /**
   * Resolve a decision against its pending item. Validates the binding (run,
   * exact revision, human identity, run-capability digest and target kind) and,
   * for a question, the answer. On a valid first decision it journals the decision
   * under the run lock and settles the suspended call exactly once. Re-delivering
   * the recorded decision returns the same outcome without a second journal append
   * or a second continuation. Any refusal leaves the item pending.
   */
  resolve(decision: Decision): ResolveResult {
    const item = this.items.get(decision.opId);
    if (!item) return { status: "refused", code: "unknown-pending" };

    if (decision.runId !== item.pending.runId) return { status: "refused", code: "wrong-run" };
    if (decision.revision !== item.pending.revision) return { status: "refused", code: "stale-revision" };
    if (!decision.humanIdentity?.trim()) return { status: "refused", code: "human-evidence-required" };
    if (decision.runCapabilityDigest !== item.capabilityDigest) return { status: "refused", code: "capability-mismatch" };

    let outcome: DecisionOutcome;
    if (decision.decision === "answer") {
      if (item.pending.target.kind !== "needs-input") return { status: "refused", code: "target-mismatch" };
      let value: unknown = decision.answer;
      if (item.projectAnswer) {
        const projected = item.projectAnswer(value);
        if (projected.kind !== "admitted") return { status: "refused", code: "credential-bearing-answer" };
        value = projected.value;
      }
      if (item.validate) {
        const checked = item.validate(value);
        if (!checked.ok) return { status: "refused", code: "invalid-answer" };
        value = checked.value;
      }
      decision = { ...decision, answer: value as typeof decision.answer };
      outcome = { kind: "answered", value };
    } else {
      if (item.pending.target.kind !== "approval-gate") return { status: "refused", code: "target-mismatch" };
      outcome = decision.decision === "approve" ? { kind: "approved" } : { kind: "denied" };
    }

    if (item.recorded) {
      return sameDecision(item.recorded.decision, decision)
        ? { status: "resolved", outcome: item.recorded.outcome, alreadyRecorded: true }
        : { status: "refused", code: "already-decided" };
    }
    // Journal the decision under the run lock BEFORE releasing the suspended call.
    this.record(decision.runId, decision);
    item.recorded = { decision, outcome };
    item.resolve(outcome);
    return { status: "resolved", outcome, alreadyRecorded: false };
  }

  /**
   * Settle every un-decided pending item for a run as STOPPED (spec 6.6): a stop fans
   * out to the suspended waits so the awaiting calls unblock (resolved as denied) rather
   * than hang forever, and the item is removed so a late decision is refused as
   * unknown-pending. Returns the number of waits settled.
   */
  cancelFor(runId: string): number {
    let settled = 0;
    for (const [opId, item] of [...this.items]) {
      if (item.pending.runId === runId && item.recorded === undefined) {
        this.items.delete(opId);
        item.resolve({ kind: "denied" });
        settled += 1;
      }
    }
    return settled;
  }

  private record(runId: string, approval: Approval): void {
    const checked = validate("approval", approval);
    if (!checked.ok) throw new Error(`refusing to journal an invalid approval record: ${formatErrors(checked.errors)}`);
    const record = { kind: "human-decision", format: "afw-journal/phase-1", approval } as JournalRecord;
    this.journal(runId).append(record);
  }
}

/** Two decisions are the same recorded decision when every bound field matches. */
function sameDecision(a: Decision, b: Decision): boolean {
  if (a.decision !== b.decision || a.runId !== b.runId || a.opId !== b.opId ||
      a.revision !== b.revision || a.humanIdentity !== b.humanIdentity ||
      a.runCapabilityDigest !== b.runCapabilityDigest || a.target.kind !== b.target.kind) {
    return false;
  }
  if (a.decision === "answer" && b.decision === "answer") {
    return JSON.stringify(a.answer) === JSON.stringify(b.answer);
  }
  return true;
}
