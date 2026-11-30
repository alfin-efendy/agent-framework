// The cross-run admission-authority seam (spec 6.2–6.6).
//
// The budget ledger (W2-BUD) implements this; the cross-run owner keyed by the
// shared turn identity is wired in W4-SUP. The admission unit is OUTPUT TOKENS
// (spec 6.2). Admission is atomic across the whole run tree (and, in
// Workflow-compatible mode, across sibling runs and the host via the shared turn
// identity), so a fan-out cannot admit a 1,001st agent or start queued work after
// the parent stops or the turn exhausts its budget (spec 6.6). PURE TypeScript —
// no schema import.

/** The two budget contracts fixed before the first dispatch (spec 6.2–6.3). */
export type BudgetMode = "workflow-compatible" | "standalone";

/** The typed reason an admission is refused before any dispatch. */
export type AdmissionRefusal =
  /** `spent()` reached `total`; a further admitting call is refused (F25). */
  | "budget-exhausted"
  /** A per-call cap of zero, or one exceeding the available balance (F39). */
  | "call-budget-refused"
  /** Workflow-compatible turn is incomplete; reads and admission throw (F27). */
  | "telemetry-incomplete"
  /** Standalone accounting is `unknown`; fail-closed refusal (spec 6.3). */
  | "telemetry-unknown"
  /** The per-tree agent-count cap (1,000) is reached (F19, F21). */
  | "agent-cap-exceeded"
  /** The run tree aborted; queued work never starts (F21). */
  | "aborted";

/** A request to admit one `agent()` dispatch against the shared authority. */
export interface AdmissionRequest {
  /** The run the dispatch belongs to (the tree is resolved by the authority). */
  readonly runId: string;
  /** The logical operation id of the dispatch. */
  readonly opId: string;
  /**
   * The per-call output-token cap (spec 4.3 `budget`), when the call set one. A
   * cap of zero, or one exceeding the available balance, is refused with
   * `call-budget-refused` before dispatch.
   */
  readonly outputTokenCap?: number;
}

/**
 * The outcome of an admission. On success a finite `reservation` is the output
 * tokens held against the balance until the call settles (converted to a debit as
 * actual usage arrives, spec 6.4); `null` means no cap applied (unlimited balance).
 */
export type AdmissionDecision =
  | { readonly admitted: true; readonly reservation: number | null }
  | { readonly admitted: false; readonly reason: AdmissionRefusal };

/**
 * The shared, atomic admission authority (spec 6.6). Reads (`spent`/`remaining`)
 * are the same ordered observations the journal records so replay reproduces a
 * branch on them (spec 6.4). A finite `remaining()` equals `total` less spent,
 * floored at zero and net of still-unspent reservations; with no target it is
 * `Infinity`.
 */
export interface AdmissionAuthority {
  /** The budget contract this authority enforces. */
  readonly mode: BudgetMode;
  /** Atomically admit (and reserve for) one dispatch, or refuse it with a reason. */
  admit(req: AdmissionRequest): AdmissionDecision;
  /** Reserve one slot against the per-tree agent cap; false when exhausted. */
  reserveAgentSlot(runId: string): boolean;
  /** Charge actual output-token usage once, converting any matching reservation. */
  debit(opId: string, outputTokens: number): void;
  /** Return an unused reservation at accounted settlement (spec 6.4). */
  release(opId: string): void;
  /** Accounted output tokens spent across the shared authority. */
  spent(): number;
  /** Remaining output tokens: `total - spent` floored at zero, or `Infinity`. */
  remaining(): number;
}
