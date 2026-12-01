// Synchronous operations execute at the single admission owner for one shared turn
// (or one standalone run tree). The owner serializes durable observations before
// releasing admission, reads, and telemetry reconciliation to callers.
import type { Budget } from "@afw/schemas";

export type BudgetMode = Budget["mode"];
export type BudgetObservation = Budget["observations"][number];
export type AdmissionRefusal = Extract<BudgetObservation, { kind: "admission-refused" }>["reason"];

export interface BudgetOperation {
  readonly runId: string;
  readonly opId: string;
}

export interface AdmissionRequest extends BudgetOperation {
  readonly route?: string;
  readonly outputTokenCap?: number;
}

export type AdmissionDecision =
  | { readonly admitted: true; readonly reservation: number | null }
  | { readonly admitted: false; readonly reason: AdmissionRefusal };

export interface SourceReading {
  readonly source: string;
  readonly counter: number;
  readonly evidenceRef: string;
  /** Present only when the authenticated reading covers this outstanding fault. */
  readonly faultId?: string;
  /** Omitted only for the host stream. A worker stream belongs to one operation. */
  readonly runId?: string;
  readonly opId?: string;
}

export interface CapOverrun extends BudgetOperation {
  readonly code: "call-budget-overrun";
  readonly cap: number;
  readonly charged: number;
  readonly route?: string;
}

type WithoutOrder<T> = T extends BudgetObservation ? Omit<T, "order"> : never;
export type BudgetEvent = WithoutOrder<BudgetObservation>;

/** Pass the reading run for durable script reads. Unscoped reads are for transient callers. */
export interface BudgetAuthority {
  spent(runId?: string): number;
  /** Script-visible balance, excluding spent only. Holds are deducted at admission. */
  remaining(runId?: string): number;
}

export interface AdmissionAuthority extends BudgetAuthority {
  readonly mode: BudgetMode;
  /** Commits both the per-tree agent slot and the turn token hold in one record. */
  admit(req: AdmissionRequest): AdmissionDecision;
  /** The trusted telemetry adapter authenticates the source, turn and cumulative counter. */
  debit(evidence: unknown): CapOverrun | void;
  faultSource(source: string): string;
  /** Authenticates the missing counter and commits its delta and recovery in one record. */
  reconcile(evidence: unknown): CapOverrun | void;
  /** Called after the worker's terminal usage is accounted, or after confirmed fencing. */
  release(op: BudgetOperation): void;
}

/** Durable operations on a single named turn or standalone tree, owned by one receiver. */
export interface AdmissionStore {
  read(binding: Pick<AdmissionOptions, "identity" | "mode" | "total">): readonly BudgetObservation[];
  /** Atomically require expected length and durably append, or throw with no write. */
  append(identity: string, expectedLength: number, event: BudgetObservation): void;
}

export interface AdmissionOptions {
  readonly identity: string;
  readonly mode: BudgetMode;
  readonly total: number | null;
  readonly store: AdmissionStore;
  /** Resolve the run's trusted membership and stop state at admission. */
  resolveRun(runId: string): { identity: string; treeId: string; aborted: boolean };
  /** Verify live evidence using the receiver's authenticated source adapter. */
  authenticate(evidence: unknown, identity: string): SourceReading;
}
