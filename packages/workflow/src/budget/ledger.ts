// The budget ledger the sandbox's `budget` object and the scheduler compose
// against (spec 6.2-6.4, 6.6, 4.3).
//
// It implements the wave-1 `AdmissionAuthority` for a single shared turn
// (Workflow-compatible) or one standalone run tree, delegating the admission
// algebra — the atomic tree-slot-plus-token admission, ordered observations,
// per-source cumulative dedup, reservation / debit-once / release, and
// telemetry-fault / recovery — to the wave-1 `SharedAdmissionAuthority` over the
// `BudgetState` ledger. On top of that it adds the surface the runtime needs:
//
//   - `total` and the recording `spent()` / `remaining()` reads the script sees,
//     which record ordered observations and throw a typed fault on telemetry loss
//     (reproduced on replay);
//   - `requireAdmission`, the pre-dispatch admission that throws
//     `BudgetRefusalError` after the refusal is durably recorded, so a refused
//     call writes no dispatch;
//   - `charge` / `recover` / `fault` for the runtime's own accounting; and
//   - a non-recording `snapshot()` / `report()` for the run report and the status
//     card, which show the configured ledger (never null) and its mode.
//
// The cross-run owner wiring (the durable journal store and the host-usage
// authenticate adapter) is injected in W4; here the authority is built from the
// supplied `AdmissionOptions`.

import type { Budget } from "@afw/schemas";
import { BudgetState } from "@afw/schemas";
import { SharedAdmissionAuthority } from "../contracts/budget-authority.ts";
import type {
  AdmissionAuthority, AdmissionDecision, AdmissionOptions, AdmissionRequest, AdmissionStore,
  BudgetMode, BudgetObservation, BudgetOperation,
} from "../contracts/admission.ts";
import { BudgetRefusalError } from "./errors.ts";

/**
 * The ledger's durable adapter over the injected observation store (spec 6.4, 6.6), and
 * the ledger half of the contract's ONE read rule (`BudgetAuthority.spent(runId)` /
 * `remaining(runId)`): every script-visible read names its reading run in its durable
 * observation (`readObservation.runId`), so a replay cursor matches it to exactly that
 * run on a shared turn tape. A direct read passes the run to the shared authority, which
 * records it and refuses a run outside the authority; a read a replay cursor hands off to
 * the live ledger is bound with `readsBoundTo`, which supplies the same run. A read that
 * names a run other than the bound reader is refused, never misattributed; a read with no
 * run reaches the store unbound (a durable journal store refuses it). The shared
 * authority folds the read into its in-memory state unchanged — the reading run never
 * changes a balance. Every other observation passes through as is.
 */
class RunBoundReadStore implements AdmissionStore {
  reader: string | undefined;
  constructor(private readonly inner: AdmissionStore) {}
  read(binding: Pick<AdmissionOptions, "identity" | "mode" | "total">): readonly BudgetObservation[] {
    return this.inner.read(binding);
  }
  append(identity: string, expectedLength: number, event: BudgetObservation): void {
    if (event.kind !== "read" || this.reader === undefined) {
      this.inner.append(identity, expectedLength, event);
      return;
    }
    if (event.runId !== undefined && event.runId !== this.reader) throw new Error("A budget read names a run other than its bound reader");
    this.inner.append(identity, expectedLength, { ...event, runId: this.reader });
  }
}

/** A non-recording projection of the ledger for the run report and status card (spec 6.2, 9.2). */
export interface BudgetReport {
  readonly mode: BudgetMode;
  readonly total: number | null;
  readonly spent: number;
  /** The finite balance (total less spent, floored at zero), or null when there is no target. */
  readonly remaining: number | null;
  readonly reserved: number;
  readonly outstanding: readonly string[];
  /** The typed fault blocking reads and admission, if any (spec 6.3). */
  readonly fault?: "telemetry-incomplete" | "telemetry-unknown";
}

export class BudgetLedger implements AdmissionAuthority {
  readonly mode: BudgetMode;
  readonly total: number | null;
  private readonly authority: SharedAdmissionAuthority;
  private readonly reads: RunBoundReadStore;

  constructor(private readonly options: AdmissionOptions) {
    this.mode = options.mode;
    this.total = options.total;
    this.reads = new RunBoundReadStore(options.store);
    this.authority = new SharedAdmissionAuthority({ ...options, store: this.reads }, true);
  }

  // --- AdmissionAuthority, delegated to the wave-1 shared authority ---

  admit(req: AdmissionRequest): AdmissionDecision { return this.authority.admit(req); }
  debit(evidence: unknown) { return this.authority.debit(evidence); }
  reconcile(evidence: unknown) { return this.authority.reconcile(evidence); }
  faultSource(source: string): string { return this.authority.faultSource(source); }
  release(op: BudgetOperation): void { this.authority.release(op); }

  /**
   * The script-visible accounted spend; records an ordered read, throws on fault (spec
   * 6.3, 6.4). With `runId` the durable read observation names the reading run.
   */
  spent(runId?: string): number {
    return runId === undefined ? this.authority.spent() : this.readsBoundTo(runId, () => this.authority.spent(runId));
  }

  /**
   * The script-visible balance; `Infinity` when there is no target; records a read,
   * throws on fault. With `runId` the durable read observation names the reading run.
   */
  remaining(runId?: string): number {
    return runId === undefined ? this.authority.remaining() : this.readsBoundTo(runId, () => this.authority.remaining(runId));
  }

  /**
   * Run `read` with every script-visible read it records on this ledger bound to
   * `runId` (spec 6.4, 6.6): a replay cursor that hands a read off to the live ledger
   * records it as the same run's read. Synchronous, so no other run's read interleaves;
   * a nested binding to a different run is refused rather than misattributed.
   */
  readsBoundTo<T>(runId: string, read: () => T): T {
    if (typeof runId !== "string" || runId.trim() === "") throw new Error("A run-bound budget read requires the reading run");
    const outer = this.reads.reader;
    if (outer !== undefined && outer !== runId) throw new Error("A budget read is already bound to another run");
    this.reads.reader = runId;
    try {
      return read();
    } finally {
      this.reads.reader = outer;
    }
  }

  // --- Script-facing admission and runtime accounting ---

  /**
   * Admit one `agent()` call before dispatch, atomically committing its run-tree
   * slot and optional output-token reservation. Returns the reserved cap (or null
   * when uncapped). On refusal it throws `BudgetRefusalError` after the authority
   * has recorded the ordered `admission-refused` observation, so the thrown call
   * leaves a durable refusal and writes no dispatch (spec 4.3, 6.4, 6.6).
   */
  requireAdmission(req: AdmissionRequest): number | null {
    const decision = this.authority.admit(req);
    if (!decision.admitted) throw new BudgetRefusalError(decision.reason);
    return decision.reservation;
  }

  /** Charge an authenticated cumulative usage reading (debit-once per source, delta charging). */
  charge(reading: unknown) { return this.authority.debit(reading); }

  /** Read a durable overrun disposition, including after a supervisor restart. */
  capOverrun(op: BudgetOperation) { return this.authority.capOverrun(op); }

  /** Reconcile a faulted source with its authenticated counter, charging the missing delta once (spec 6.3). */
  recover(reading: unknown) { return this.authority.reconcile(reading); }

  /** Mark a source's telemetry incomplete (fail-closed), returning its fault id (spec 6.3). */
  fault(source: string): string { return this.authority.faultSource(source); }

  /** Record the cached-to-live transition before applying live work during replay (spec 6.4). */
  cachedToLive(generation: string): void { this.authority.cachedToLive(generation); }

  get identity(): string { return this.options.identity; }

  // --- Non-recording projections for the run report and status card ---

  /** The current ordered observations, without recording a script-visible read. */
  observations(): readonly BudgetObservation[] {
    return this.options.store.read(this.options);
  }

  /** The full schema-shaped ledger snapshot (non-recording), for the run report. */
  snapshot(): Budget {
    const observations = this.observations();
    const state = new BudgetState(this.mode, this.total);
    for (const observation of observations) state.apply(observation);
    const sources = [...state.sources.entries()].map(([sourceId, reading]) => ({
      sourceId,
      lastCounter: reading.counter,
      ...(reading.runId !== undefined ? { runId: reading.runId } : {}),
      ...(reading.opId !== undefined ? { opId: reading.opId } : {}),
    }));
    return {
      mode: this.mode,
      admissionUnit: "output-tokens",
      total: this.total,
      spent: state.used,
      reserved: state.held,
      ...(this.mode === "workflow-compatible" ? { turnIdentity: this.options.identity } : {}),
      ...(sources.length ? { sources } : {}),
      observations: [...observations],
      outstandingSources: [...state.outstanding.keys()],
    };
  }

  /** A non-recording projection for the status card (spec 9.2); never null for a configured ledger. */
  report(): BudgetReport {
    const snapshot = this.snapshot();
    const fault = snapshot.outstandingSources.length > 0
      ? (this.mode === "workflow-compatible" ? "telemetry-incomplete" as const : "telemetry-unknown" as const)
      : undefined;
    return {
      mode: snapshot.mode,
      total: snapshot.total,
      spent: snapshot.spent,
      remaining: snapshot.total === null ? null : Math.max(snapshot.total - snapshot.spent, 0),
      reserved: snapshot.reserved,
      outstanding: snapshot.outstandingSources,
      ...(fault ? { fault } : {}),
    };
  }
}
