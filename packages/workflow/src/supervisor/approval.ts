// The authenticated decision facade over the pending store (spec 9.3; F45, F46).
//
// `afw watch`'s Answer and Approve controls reach the supervisor's authenticated
// decision operations through this facade. It binds a PRESENTED run capability and
// a separate trusted interactive human identity to a decision, derives the
// run-capability digest (never the bytes), and builds the schema-shaped `Answer` /
// `GateDecision` from the item's own pending target, so the mechanism in
// `needs-input.ts` journals it under the run lock and settles the call exactly once.
//
//   - a decision without the run capability is `unauthorized` (zero effect);
//   - a stale revision, wrong run or nonhuman attempt leaves the gate pending;
//   - a correct Answer returns the validated continuation value;
//   - a correct Approve releases the gated work once; a Deny returns
//     `approval-denied`; repeat delivery of a recorded decision starts nothing.

import { digestToken } from "./credentials.ts";
import { PendingDecisions, type Decision, type DecisionRefusal } from "./needs-input.ts";

/** The common authenticated binding every decision presents. */
interface DecisionBinding {
  readonly runId: string;
  readonly opId: string;
  readonly revision: string;
  /** The separate trusted interactive human identity bound to this connection. */
  readonly humanIdentity: string;
  /** The presented run capability token (verified; its digest binds the decision). */
  readonly runCapabilityToken: string;
}

export interface AnswerRequest extends DecisionBinding {
  readonly answer: unknown;
}

export type GateAction = "approve" | "deny";

/** The public outcome of a decision operation. */
export type DecisionResult =
  | { readonly status: "answered"; readonly value: unknown }
  | { readonly status: "approved" }
  | { readonly status: "denied"; readonly code: "approval-denied" }
  | { readonly status: "unauthorized" }
  | { readonly status: "refused"; readonly code: DecisionRefusal };

/** Verify a presented run capability for a run (the supervisor's registry check). */
export type VerifyRunCapability = (runId: string, token: string | undefined) => boolean;

/**
 * The supervisor's authenticated Answer / Approve / Deny operations. It never
 * recovers a capability from a run id: the caller must present it, and only its
 * digest is bound into the journaled decision.
 */
export class DecisionAuthority {
  constructor(
    private readonly pending: PendingDecisions,
    private readonly verify: VerifyRunCapability,
  ) {}

  /** Answer a suspended needs-input question with the validated continuation value. */
  answer(req: AnswerRequest): DecisionResult {
    if (!this.verify(req.runId, req.runCapabilityToken)) return { status: "unauthorized" };
    const item = this.pending.pendingItem(req.opId);
    if (!item) return { status: "refused", code: "unknown-pending" };
    if (item.target.kind !== "needs-input") return { status: "refused", code: "target-mismatch" };
    const decision: Decision = {
      kind: "decision",
      decision: "answer",
      runId: req.runId,
      opId: req.opId,
      revision: req.revision,
      humanIdentity: req.humanIdentity,
      runCapabilityDigest: digestToken(req.runCapabilityToken),
      target: item.target,
      answer: req.answer as Extract<Decision, { decision: "answer" }>["answer"],
    };
    const result = this.pending.resolve(decision);
    if (result.status === "refused") return result;
    return { status: "answered", value: (result.outcome as { value: unknown }).value };
  }

  /** Approve or deny a suspended approval gate. */
  decide(action: GateAction, req: DecisionBinding): DecisionResult {
    if (!this.verify(req.runId, req.runCapabilityToken)) return { status: "unauthorized" };
    const item = this.pending.pendingItem(req.opId);
    if (!item) return { status: "refused", code: "unknown-pending" };
    if (item.target.kind !== "approval-gate") return { status: "refused", code: "target-mismatch" };
    const decision: Decision = {
      kind: "decision",
      decision: action,
      runId: req.runId,
      opId: req.opId,
      revision: req.revision,
      humanIdentity: req.humanIdentity,
      runCapabilityDigest: digestToken(req.runCapabilityToken),
      target: item.target,
    };
    const result = this.pending.resolve(decision);
    if (result.status === "refused") return result;
    return result.outcome.kind === "approved"
      ? { status: "approved" }
      : { status: "denied", code: "approval-denied" };
  }
}
