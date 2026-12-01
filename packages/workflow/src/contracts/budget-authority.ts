import { randomUUID } from "node:crypto";
import { BudgetState, budgetOperationKey, type JournalRecord } from "@afw/schemas";
import type { JournalWriter } from "./journal-writer.ts";
import type {
  AdmissionAuthority, AdmissionDecision, AdmissionOptions, AdmissionRequest,
  BudgetEvent, CapOverrun, BudgetMode, BudgetOperation, AdmissionStore, BudgetObservation,
} from "./admission.ts";

export { replayBudgetObservations } from "@afw/schemas";

/** The owner journal validates its ordered prefix under the run lock and fsyncs the
 * event before append returns. A second owner's stale observation order is refused. */
export class JournalAdmissionStore implements AdmissionStore {
  private identity?: string;
  constructor(private readonly journal: JournalWriter & { readAll(): readonly JournalRecord[] }) {}

  read(binding: Pick<AdmissionOptions, "identity" | "mode" | "total">) {
    const rows = this.journal.readAll();
    const header = rows[0];
    if (!header || header.kind !== "run-open" || !("budget" in header) || !header.budget ||
        header.budget.identity !== binding.identity || header.budget.mode !== binding.mode ||
        header.budget.total !== binding.total) throw new Error("Original admission owner or budget differs");
    this.identity = binding.identity;
    return rows.flatMap(row => row.kind === "budget-observation" ? [row.observation] : []);
  }

  append(identity: string, expectedLength: number, observation: BudgetObservation) {
    if (identity !== this.identity || observation.order !== expectedLength) throw new Error("Invalid budget append");
    if (observation.kind === "read" && !observation.runId?.trim()) throw new Error("A durable budget read requires the reading run");
    this.journal.append({ kind: "budget-observation", format: "afw-journal/phase-1", observation });
  }
}

export class SharedAdmissionAuthority implements AdmissionAuthority {
  readonly mode: BudgetMode;
  private state: BudgetState;

  constructor(private readonly options: AdmissionOptions, private readonly requireCapRoute = false) {
    if (!options.identity?.trim()) throw new Error("Missing budget identity");
    this.mode = options.mode;
    this.state = this.restore();
  }

  private restore() {
    const state = new BudgetState(this.mode, this.options.total);
    for (const event of this.options.store.read(this.options)) state.apply(event);
    return state;
  }

  private record(event: BudgetEvent) {
    const order = this.state.order;
    const observation = { ...event, order };
    try {
      this.state.apply(observation);
      this.options.store.append(this.options.identity, order, observation);
    } catch (error) {
      this.state = this.restore();
      throw error;
    }
  }

  admit(req: AdmissionRequest): AdmissionDecision {
    const { identity, treeId, aborted } = this.options.resolveRun(req.runId);
    if (identity !== this.options.identity) throw new Error("Run outside admission authority");
    if (this.state.ops.has(budgetOperationKey(req))) throw new Error("Operation already admitted");
    const amount = req.outputTokenCap ?? null;
    if (amount !== null && (!Number.isSafeInteger(amount) || amount < 0)) throw new Error("Invalid output-token cap");
    const reason = this.state.refusal(treeId, amount, aborted, req.route, this.requireCapRoute);
    const binding = { runId: req.runId, opId: req.opId, treeId, ...(req.route !== undefined ? { route: req.route } : {}) };
    if (reason) {
      this.record({ kind: "admission-refused", ...binding, reason,
        ...(amount === null ? {} : { outputTokenCap: amount }) });
      return { admitted: false, reason };
    }
    this.record({ kind: "reservation", ...binding, amount });
    return { admitted: true, reservation: amount };
  }

  private reading(kind: "debit" | "telemetry-recovered", evidence: unknown): CapOverrun | undefined {
    const { source, runId, opId, counter, evidenceRef, faultId } = this.options.authenticate(evidence, this.options.identity);
    const operation = runId && opId ? this.state.ops.get(budgetOperationKey({ runId, opId })) : undefined;
    const withinCap = operation && operation.cap !== null && operation.charged <= operation.cap;
    const prior = this.state.sources.get(source)?.counter ?? 0;
    const reading = { source, counter, evidenceRef, amount: Math.max(0, counter - prior),
      ...(runId !== undefined ? { runId } : {}), ...(opId !== undefined ? { opId } : {}) };
    if (kind === "debit") this.record({ kind, ...reading });
    else {
      if (!faultId) throw new Error("Recovery reading does not cover the outstanding fault");
      this.record({ kind, ...reading, faultId });
    }
    if (runId && opId && withinCap) return this.capOverrun({ runId, opId });
  }

  capOverrun(binding: BudgetOperation): CapOverrun | undefined {
    const operation = this.state.ops.get(budgetOperationKey(binding));
    if (!operation || operation.cap === null || operation.charged <= operation.cap) return undefined;
    return { code: "call-budget-overrun", runId: binding.runId, opId: binding.opId,
      cap: operation.cap, charged: operation.charged, ...(operation.route ? { route: operation.route } : {}) };
  }

  debit(evidence: unknown) { return this.reading("debit", evidence); }
  reconcile(evidence: unknown) { return this.reading("telemetry-recovered", evidence); }

  faultSource(source: string) {
    const existing = this.state.outstanding.get(source);
    if (existing) return existing;
    const faultId = randomUUID();
    this.record({ kind: "telemetry-fault", source, faultId });
    return faultId;
  }

  release(binding: BudgetOperation) {
    const op = this.state.ops.get(budgetOperationKey(binding));
    if (!op) throw new Error("Unknown budget operation");
    if (!op.released) this.record({ kind: "release", runId: binding.runId, opId: binding.opId, treeId: op.treeId, amount: op.held });
  }

  private read(metric: "spent" | "remaining", runId?: string) {
    if (runId !== undefined) {
      if (typeof runId !== "string" || !runId.trim()) throw new Error("A budget read requires the reading run");
      if (this.options.resolveRun(runId).identity !== this.options.identity) throw new Error("Run outside admission authority");
    }
    const reading = { kind: "read" as const, metric, ...(runId !== undefined && { runId }) };
    const fault = this.state.fault;
    if (fault) {
      this.record({ ...reading, fault });
      throw new Error(fault);
    }
    const value = metric === "spent" ? this.state.used : this.state.balance;
    if (metric === "remaining" && this.options.total === null) this.record({ ...reading, metric, unbounded: true });
    else this.record({ ...reading, value });
    return value;
  }

  spent(runId?: string) { return this.read("spent", runId); }
  remaining(runId?: string) { return this.read("remaining", runId); }
  cachedToLive(generation: string) {
    if (!generation?.trim()) throw new Error("Missing replay generation");
    if (!this.state.liveGenerations.has(generation)) this.record({ kind: "cached-to-live", generation });
  }
}
