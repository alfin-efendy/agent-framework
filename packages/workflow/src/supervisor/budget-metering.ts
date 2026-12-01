// Per-route output-token metering for the supervisor (spec 4.3, 6.3, 6.4; F27, F39).
//
// The shared-turn `BudgetLedger` decides admission; this module decides WHAT the
// supervisor tells it about each live operation, from the route's own declared
// metering capability — never from a worker claim:
//
//   - A route that declares `metered` reports a numeric cumulative
//     `usage.outputTokens` on every terminal settlement. A settlement on such a route
//     WITHOUT a valid count is telemetry LOSS: the source is faulted at the ledger, so
//     admission (and every script-visible read) closes until a verified recovery
//     reading reconciles it (standalone: `telemetry-unknown`; Workflow-compatible:
//     `telemetry-incomplete`). The reservation is retained while usage is unknown.
//   - A route that does NOT declare `metered` has no token meter: a usage-less
//     settlement charges nothing and never closes admission (zero spend, no fault).
//     Unknown is never treated as zero on a metered route, and an unmetered route is
//     never treated as a loss.
//   - A route that declares `enforcesOutputCap` receives the admitted per-call cap on
//     the wire (`DispatchRequest.outputCap`); only such a route may carry a per-call
//     `budget`, otherwise the ledger refuses the cap before dispatch.
//   - Recovery evidence comes only from the OWNING route's trusted meter
//     (`usageOf(opId)`): a reading that is not the route's FINAL cumulative count
//     for that operation (a partial or repeated partial reading) is rejected and the
//     turn stays closed; a verified final reading is minted by the supervisor and
//     reconciled once, charging the missing delta exactly once.
//
// The capability is read structurally from the driver object (a driver opts in by
// declaring the optional members below), so a driver that declares nothing keeps
// the unmetered, cap-refusing behaviour.

import type { AgentDriver } from "../drivers/types.ts";
import type { BudgetLedger } from "../budget/index.ts";
import type { SourceReading } from "../contracts/admission.ts";
import { resolveRouting } from "./precedence.ts";

/** The route's trusted cumulative output-token reading for one operation. */
export interface RouteUsageReading {
  readonly opId: string;
  readonly outputTokens: number;
  /** True only for the route's terminal (final) cumulative count for the operation. */
  readonly final: boolean;
}

/** The optional metering capability a driver (route) declares. */
export interface MeteredRoute {
  /** The route reports a numeric cumulative `usage.outputTokens` on every terminal settlement. */
  readonly metered?: boolean;
  /** The route enforces the per-call output cap carried on the wire as `DispatchRequest.outputCap`. */
  readonly enforcesOutputCap?: boolean;
  /** Look up the route's trusted cumulative reading for one operation (telemetry recovery, spec 6.3). */
  usageOf?(opId: string): Promise<RouteUsageReading | undefined>;
}

/** The declared metering capability of a driver (absent members are false). */
export function routeMetering(driver: AgentDriver | undefined): { readonly metered: boolean; readonly enforcesOutputCap: boolean } {
  const route = driver as (AgentDriver & MeteredRoute) | undefined;
  return { metered: route?.metered === true, enforcesOutputCap: route?.enforcesOutputCap === true };
}

/** The subset of a run request the admission-time route resolution reads. */
export interface AdmissionRouteRequest {
  readonly driverId: string;
  readonly profiles?: Record<string, { readonly driverId?: string }>;
}

/**
 * The route a capped call is admitted against: the call's resolved driver id, but
 * ONLY when that driver declares `enforcesOutputCap` (spec 4.3). It mirrors the
 * dispatch-time resolution (explicit `driver`, else a qualified-model harness, else a
 * declared profile's driver, else the run default) without throwing: any resolution
 * the dispatch would refuse yields `undefined`, so the ledger refuses the cap
 * (`call-budget-refused`) rather than admitting it against a route that cannot
 * enforce it. The dispatch re-checks that the call reached exactly this route.
 */
export function admissionRouteFor(
  opts: Record<string, unknown>,
  request: AdmissionRouteRequest,
  drivers: Record<string, AgentDriver>,
): string | undefined {
  try {
    const profileName = typeof opts["profile"] === "string" ? (opts["profile"] as string) : undefined;
    if (profileName !== undefined && !(request.profiles && Object.hasOwn(request.profiles, profileName))) return undefined;
    const profile = profileName ? request.profiles?.[profileName] : undefined;
    const harness = typeof opts["harness"] === "string" ? (opts["harness"] as string) : undefined;
    const model = typeof opts["model"] === "string" ? (opts["model"] as string) : undefined;
    const routing = resolveRouting({ ...(harness !== undefined ? { harness } : {}), ...(model !== undefined ? { model } : {}) });
    const driverId = (typeof opts["driver"] === "string" ? (opts["driver"] as string) : undefined) ??
      routing.harness ?? profile?.driverId ?? request.driverId;
    const driver = Object.hasOwn(drivers, driverId) ? drivers[driverId] : undefined;
    return driver && routeMetering(driver).enforcesOutputCap ? driverId : undefined;
  } catch {
    return undefined;
  }
}

/** The fields the supervisor mints into an authenticated usage reading. */
export interface UsageReadingFields {
  readonly source: string;
  readonly counter: number;
  readonly runId: string;
  readonly opId: string;
  readonly faultId?: string;
  readonly final?: boolean;
}

/** Mint a supervisor-authenticated reading (only the supervisor can; see `issuedUsageReadings`). */
export type MintUsageReading = (fields: UsageReadingFields) => SourceReading;

/** How one terminal settlement was accounted. */
export type MeteringOutcome =
  | { readonly kind: "charged"; readonly amount: number; readonly released: boolean }
  | { readonly kind: "recovered"; readonly amount: number }
  | { readonly kind: "telemetry-loss"; readonly faultId: string }
  | { readonly kind: "unmetered" };

/** The outcome of one verified-recovery pass over a turn's faulted operations. */
export interface TelemetryReconciliation {
  readonly recovered: ReadonlyArray<{ readonly opId: string; readonly amount: number }>;
  readonly rejected: ReadonlyArray<{ readonly opId: string; readonly reason: string }>;
  /** Operations whose usage is still unknown after this pass (the turn stays closed). */
  readonly outstanding: readonly string[];
}

interface OpMetering {
  readonly identity: string;
  readonly runId: string;
  readonly opId: string;
  readonly driver: AgentDriver;
  readonly metered: boolean;
  readonly cap: number | null;
  faultId?: string;
  recovered: boolean;
  accounted: boolean;
  releasePending: boolean;
  /** A revoked writer keeps its reservation until its effect is fenced and inspected (spec 6.6). */
  heldForInspection: boolean;
}

function validCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * The supervisor-owned metering registry. One instance lives in the supervisor; each
 * LIVE dispatch binds its operation to the owning route and its admitted cap, and each
 * terminal settlement (or deadline) is accounted through it.
 */
export class BudgetMetering {
  private readonly ops = new Map<string, OpMetering>();
  private readonly admittedCaps = new Map<string, { readonly route: string | undefined; readonly cap: number }>();

  /** Record a per-call cap the ledger admitted (and against which route) before dispatch. */
  recordAdmittedCap(opId: string, route: string | undefined, cap: number): void {
    this.admittedCaps.set(opId, { route, cap });
  }

  /** The per-call cap admitted for an operation, if any (the dispatch puts it on the wire). */
  admittedCap(opId: string): { readonly route: string | undefined; readonly cap: number } | undefined {
    return this.admittedCaps.get(opId);
  }

  /** Bind a live dispatch to its owning route and admitted cap (before the driver is called). */
  bind(input: { identity: string; runId: string; opId: string; driver: AgentDriver; cap: number | null }): void {
    this.ops.set(input.opId, {
      identity: input.identity, runId: input.runId, opId: input.opId, driver: input.driver,
      metered: routeMetering(input.driver).metered, cap: input.cap,
      recovered: false, accounted: false, releasePending: false, heldForInspection: false,
    });
  }

  /** Retain a revoked writer's reservation until its effect is fenced and inspected (spec 6.6). */
  holdForInspection(opId: string): void {
    const op = this.ops.get(opId);
    if (op) op.heldForInspection = true;
  }

  /** Whether the operation's route declared `metered`. */
  isMetered(opId: string): boolean {
    return this.ops.get(opId)?.metered === true;
  }

  /**
   * Account one terminal settlement's usage (spec 6.3/6.4). A valid count is charged
   * once (or, for an operation whose earlier usage was lost, reconciled as its verified
   * final reading) and the unused cap reservation is returned. A metered route without
   * a valid count faults the source and RETAINS the reservation; an unmetered route
   * charges nothing and never faults.
   */
  account(ledger: BudgetLedger, runId: string, opId: string, usage: Record<string, unknown>, mint: MintUsageReading): MeteringOutcome {
    const op = this.ops.get(opId);
    const counter = usage["outputTokens"];
    if (op?.faultId && !op.recovered) {
      // A terminal settlement for an operation whose usage was already lost (a late
      // result after its deadline): its count is the route's final reading for it.
      if (!validCount(counter)) return { kind: "telemetry-loss", faultId: op.faultId };
      return this.recoverOp(ledger, op, counter, mint);
    }
    if (typeof counter === "number" && Number.isFinite(counter) && counter >= 0) {
      ledger.charge(mint({ source: opId, counter, runId, opId }));
      if (op) op.accounted = true;
      return { kind: "charged", amount: counter, released: op ? this.releaseUnused(ledger, op) : false };
    }
    if (op?.metered) {
      op.faultId = ledger.fault(opId);
      return { kind: "telemetry-loss", faultId: op.faultId };
    }
    return { kind: "unmetered" };
  }

  /**
   * A metered operation that timed out has unknown usage: fault its source so the turn
   * closes until its late final reading (or a verified recovery) arrives. An unmetered
   * timed-out operation keeps zero spend and never closes admission.
   */
  timedOut(ledger: BudgetLedger, opId: string): MeteringOutcome {
    const op = this.ops.get(opId);
    if (!op?.metered || op.accounted || op.faultId) return { kind: "unmetered" };
    op.faultId = ledger.fault(opId);
    return { kind: "telemetry-loss", faultId: op.faultId };
  }

  /**
   * Verified recovery (spec 6.3): for each faulted operation of this turn, ask the
   * OWNING route's trusted meter for its reading. Only a FINAL cumulative count for
   * that exact operation is minted and reconciled (one recovery observation charging
   * the missing delta once); a partial or repeated partial reading, a mismatched
   * operation or a route without a meter is rejected and the turn stays closed.
   */
  async reconcile(ledger: BudgetLedger, mint: MintUsageReading): Promise<TelemetryReconciliation> {
    const recovered: Array<{ opId: string; amount: number }> = [];
    const rejected: Array<{ opId: string; reason: string }> = [];
    for (const op of [...this.ops.values()]) {
      if (op.identity !== ledger.identity || !op.faultId || op.recovered) continue;
      const route = op.driver as AgentDriver & MeteredRoute;
      if (typeof route.usageOf !== "function") { rejected.push({ opId: op.opId, reason: "route-has-no-usage-lookup" }); continue; }
      let reading: RouteUsageReading | undefined;
      try {
        reading = await route.usageOf(op.opId);
      } catch {
        rejected.push({ opId: op.opId, reason: "usage-lookup-failed" });
        continue;
      }
      if (!reading || reading.opId !== op.opId) { rejected.push({ opId: op.opId, reason: "no-reading-for-operation" }); continue; }
      if (reading.final !== true) { rejected.push({ opId: op.opId, reason: "partial-reading" }); continue; }
      if (!validCount(reading.outputTokens)) { rejected.push({ opId: op.opId, reason: "invalid-reading" }); continue; }
      try {
        const outcome = this.recoverOp(ledger, op, reading.outputTokens, mint);
        if (outcome.kind === "recovered") recovered.push({ opId: op.opId, amount: outcome.amount });
      } catch (error) {
        rejected.push({ opId: op.opId, reason: error instanceof Error ? error.message : "recovery-refused" });
      }
    }
    if (recovered.length > 0) this.flushPendingReleases(ledger);
    const outstanding = [...this.ops.values()]
      .filter((op) => op.identity === ledger.identity && op.faultId !== undefined && !op.recovered)
      .map((op) => op.opId);
    return { recovered, rejected, outstanding };
  }

  /**
   * Return an operation's unused reservation after its usage is accounted or its
   * writer effect is fenced and inspected (spec 4.3, 6.6). A no-op for an uncapped
   * operation; deferred while the turn has an outstanding telemetry fault.
   */
  releaseReservation(ledger: BudgetLedger, opId: string): boolean {
    const op = this.ops.get(opId);
    if (!op) return false;
    op.heldForInspection = false;
    // Usage still unknown keeps the reservation (spec 4.3): release only accounted usage.
    if (op.metered && !op.accounted) return false;
    return this.releaseUnused(ledger, op);
  }

  private recoverOp(ledger: BudgetLedger, op: OpMetering, counter: number, mint: MintUsageReading): MeteringOutcome {
    const before = ledger.snapshot().spent;
    ledger.recover(mint({ source: op.opId, counter, runId: op.runId, opId: op.opId, faultId: op.faultId!, final: true }));
    op.recovered = true;
    op.accounted = true;
    const amount = ledger.snapshot().spent - before;
    this.flushPendingReleases(ledger);
    this.releaseUnused(ledger, op);
    return { kind: "recovered", amount };
  }

  private releaseUnused(ledger: BudgetLedger, op: OpMetering): boolean {
    if (op.cap === null || op.heldForInspection) return false;
    if (ledger.report().fault !== undefined) {
      op.releasePending = true;
      return false;
    }
    ledger.release({ runId: op.runId, opId: op.opId });
    op.releasePending = false;
    return true;
  }

  private flushPendingReleases(ledger: BudgetLedger): void {
    if (ledger.report().fault !== undefined) return;
    for (const op of this.ops.values()) {
      if (op.identity === ledger.identity && op.releasePending) this.releaseUnused(ledger, op);
    }
  }
}
