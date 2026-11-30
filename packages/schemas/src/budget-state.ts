import type { Budget } from "./generated/budget.ts";

export const PER_TREE_AGENT_CAP = 1000;
type BudgetObservation = Budget["observations"][number];
type BudgetMode = Budget["mode"];
type AdmissionRefusal = Extract<BudgetObservation, { kind: "admission-refused" }>["reason"];
type SourceReading = Extract<BudgetObservation, { kind: "debit" | "telemetry-recovered" }>;
type BudgetOperation = Pick<Extract<BudgetObservation, {kind: "reservation"}>, "runId" | "opId">;

interface OperationState {
  treeId: string;
  cap: number | null;
  route?: string;
  charged: number;
  held: number;
  released: boolean;
}

function count(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid output-token count");
  return value;
}

function id(value: string) {
  if (typeof value !== "string" || !value.trim()) throw new Error("Missing budget identity");
  return value;
}

export function budgetOperationKey(op: BudgetOperation) {
  return JSON.stringify([id(op.runId), id(op.opId)]);
}

export class BudgetState {
  order = 0;
  used = 0;
  held = 0;
  readonly liveGenerations = new Set<string | undefined>();
  readonly disabledCapRoutes = new Set<string>();
  readonly slots = new Map<string, number>();
  readonly ops = new Map<string, OperationState>();
  readonly sources = new Map<string, SourceReading>();
  readonly outstanding = new Map<string, string>();
  private readonly faults = new Set<string>();

  constructor(readonly mode: BudgetMode, readonly total: number | null) {
    if (total !== null) count(total);
  }

  get fault() {
    if (!this.outstanding.size) return undefined;
    return this.mode === "workflow-compatible" ? "telemetry-incomplete" as const : "telemetry-unknown" as const;
  }

  get balance() { return this.total === null ? Infinity : Math.max(this.total - this.used, 0); }

  refusal(tree: string, cap: number | null, aborted: boolean, route?: string, requireCapRoute = false): AdmissionRefusal | undefined {
    if (this.fault) return this.fault;
    if (aborted) return "aborted";
    if ((this.slots.get(tree) ?? 0) >= PER_TREE_AGENT_CAP) return "agent-cap-exceeded";
    const available = this.balance - this.held;
    if (cap !== null && ((requireCapRoute && !route?.trim()) || (route && this.disabledCapRoutes.has(route)))) return "call-budget-refused";
    if (cap !== null && (!Number.isSafeInteger(cap) || cap <= 0)) return "call-budget-refused";
    if (available <= 0) return "budget-exhausted";
    if (cap !== null && cap > available) return "call-budget-refused";
    return undefined;
  }

  apply(event: BudgetObservation) {
    if (event.order !== this.order) throw new Error("Discontinuous budget observation order");
    switch (event.kind) {
      case "reservation": {
        const key = budgetOperationKey(event);
        const tree = id(event.treeId);
        if (this.ops.has(key) || this.refusal(tree, event.amount, false, event.route)) throw new Error("Invalid admission");
        this.slots.set(tree, (this.slots.get(tree) ?? 0) + 1);
        this.ops.set(key, { treeId: tree, held: event.amount ?? 0, released: false, cap: event.amount, charged: 0,
          ...(event.route !== undefined ? { route: id(event.route) } : {}) });
        this.held += event.amount ?? 0;
        break;
      }
      case "release": {
        const op = this.ops.get(budgetOperationKey(event));
        if (!op || op.released || op.treeId !== event.treeId || op.held !== event.amount || this.fault) {
          throw new Error("Invalid reservation release");
        }
        this.held -= op.held;
        op.released = true;
        op.held = 0;
        break;
      }
      case "debit":
      case "telemetry-recovered": {
        const source = id(event.source);
        const previous = this.sources.get(source);
        const counter = count(event.counter);
        const prior = previous?.counter ?? 0;
        const recovery = event.kind === "telemetry-recovered";
        if (recovery !== this.outstanding.has(source) ||
            (event.kind === "telemetry-recovered" && (event.faultId !== this.outstanding.get(source) || counter < prior)) ||
            Math.max(0, counter - prior) !== event.amount) throw new Error("Invalid source reconciliation");
        if (previous && (previous.opId !== event.opId || previous.runId !== event.runId)) throw new Error("Source rebound");
        if ((event.opId === undefined) !== (event.runId === undefined)) throw new Error("Incomplete source binding");
        id(event.evidenceRef);
        count(this.used + event.amount);
        if (event.opId !== undefined && event.runId !== undefined) {
          const op = this.ops.get(budgetOperationKey({ runId: event.runId, opId: event.opId }));
          if (!op || (op.released && event.amount > 0)) throw new Error("Source outside active operation");
          op.charged += event.amount;
          if (op.route && op.cap !== null && op.charged > op.cap) this.disabledCapRoutes.add(op.route);
          const converted = Math.min(event.amount, op.held);
          this.held -= converted;
          op.held -= converted;
        }
        this.used += event.amount;
        if (!previous || counter >= prior) this.sources.set(source, { ...event });
        if (recovery) this.outstanding.delete(source);
        break;
      }
      case "telemetry-fault":
        if (this.outstanding.has(id(event.source)) || this.faults.has(id(event.faultId))) throw new Error("Duplicate telemetry fault");
        this.faults.add(event.faultId);
        this.outstanding.set(event.source, event.faultId);
        break;
      case "read":
        if (this.fault ? !("fault" in event && event.fault === this.fault)
          : "unbounded" in event ? !(event.metric === "remaining" && this.total === null)
          : !("value" in event && event.value === (event.metric === "spent" ? this.used : this.balance))) {
          throw new Error("Invalid budget read");
        }
        break;
      case "admission-refused": {
        const reason = this.refusal(id(event.treeId), event.outputTokenCap ?? null, event.reason === "aborted", event.route, event.reason === "call-budget-refused");
        if (reason !== event.reason || this.ops.has(budgetOperationKey(event))) throw new Error("Invalid admission refusal");
        break;
      }
      case "cached-to-live":
        if (this.liveGenerations.has(event.generation)) throw new Error("Duplicate cached-to-live transition");
        this.liveGenerations.add(event.generation);
        break;
      default: throw new Error("Unknown budget observation");
    }
    this.order++;
  }
}

/** Verify ordered events on load, including reads and repair deltas, from the original balance. */
export function replayBudgetObservations(mode: BudgetMode, total: number | null, events: readonly BudgetObservation[]) {
  const state = new BudgetState(mode, total);
  for (const event of events) state.apply(event);
  return { spent: state.used, reserved: state.held, outstandingSources: [...state.outstanding.keys()] };
}


/** Called after structural validation. Derive the snapshot from durable observations. */
export function budgetStateError(value: unknown): string | undefined {
  const snapshot = value as Budget;
  try {
    const state = new BudgetState(snapshot.mode, snapshot.total);
    for (const event of snapshot.observations) state.apply(event);
    if (state.used !== snapshot.spent || state.held !== snapshot.reserved) return "Budget totals differ from the observations";
    if (state.outstanding.size !== snapshot.outstandingSources.length ||
        snapshot.outstandingSources.some(id => !state.outstanding.has(id))) return "Outstanding source set differs";
    const sources = snapshot.sources ?? [];
    if (sources.length !== state.sources.size || new Set(sources.map(s => s.sourceId)).size !== sources.length) return "Source list differs";
    for (const source of sources) {
      const latest = state.sources.get(source.sourceId);
      if (!latest || latest.counter !== source.lastCounter || latest.opId !== source.opId || latest.runId !== source.runId) {
        return "Source binding or cumulative counter differs";
      }
    }
  } catch (error) {
    return (error as Error).message;
  }
  return undefined;
}
