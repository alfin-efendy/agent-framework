// Unit proof for per-route output-token metering (spec 4.3, 6.3; F27, F39): a metered
// route's usage-less settlement is telemetry loss (admission closes), an unmetered one
// is zero spend (never a fault); only the owning route's FINAL reading recovers, once;
// a capped charge releases its unused reservation (deferred while the turn is faulted);
// a per-call cap is admitted only against a route that declares it enforces the cap.

import { describe, expect, test } from "bun:test";
import { BudgetRefusalError, RunTopology, standaloneLedger, type BudgetLedger } from "../src/budget/index.ts";
import type { SourceReading } from "../src/contracts/admission.ts";
import { BudgetMetering, admissionRouteFor, routeMetering, type UsageReadingFields } from "../src/supervisor/budget-metering.ts";
import { FakeDriver } from "../src/drivers/fake.ts";
import type { AgentDriver } from "../src/drivers/types.ts";

function turn(total: number | null): { ledger: BudgetLedger; mint: (f: UsageReadingFields) => SourceReading } {
  const issued = new WeakSet<object>();
  const topology = new RunTopology("t");
  topology.register("root");
  const ledger = standaloneLedger({
    total, topology,
    authenticate: (evidence) => {
      if (!evidence || typeof evidence !== "object" || !issued.has(evidence)) throw new Error("unauthenticated");
      return evidence as SourceReading;
    },
  });
  const mint = (f: UsageReadingFields): SourceReading => {
    const reading = Object.freeze({ source: f.source, counter: f.counter, evidenceRef: `${f.opId}:${f.counter}`, runId: f.runId, opId: f.opId,
      ...(f.faultId ? { faultId: f.faultId } : {}) });
    issued.add(reading);
    return reading;
  };
  return { ledger, mint };
}

function refusal(call: () => unknown): string {
  try { call(); } catch (error) { if (error instanceof BudgetRefusalError) return error.reason; throw error; }
  return "admitted";
}

describe("budget metering", () => {
  test("a metered usage-less settlement closes admission; an unmetered one is zero spend", () => {
    for (const metered of [true, false]) {
      const { ledger, mint } = turn(20);
      const metering = new BudgetMetering();
      ledger.requireAdmission({ runId: "root", opId: "w" });
      metering.bind({ identity: ledger.identity, runId: "root", opId: "w", driver: new FakeDriver({ metered }), cap: null });
      const outcome = metering.account(ledger, "root", "w", { driver: "fake" }, mint);
      expect(outcome.kind).toBe(metered ? "telemetry-loss" : "unmetered");
      expect(refusal(() => ledger.requireAdmission({ runId: "root", opId: "next" }))).toBe(metered ? "telemetry-unknown" : "admitted");
    }
  });

  test("only the owning route's final reading recovers, exactly once", async () => {
    const { ledger, mint } = turn(20);
    const metering = new BudgetMetering();
    const route = new FakeDriver({ metered: true, responses: { w: { kind: "value", value: "w" } },
      usageFeed: { w: [{ outputTokens: 4, final: false }, { outputTokens: 7, final: true }] } });
    ledger.requireAdmission({ runId: "root", opId: "op-w" });
    await route.dispatch({ opId: "op-w", prompt: "w" } as never);
    metering.bind({ identity: ledger.identity, runId: "root", opId: "op-w", driver: route, cap: null });
    metering.account(ledger, "root", "op-w", { driver: "fake" }, mint);
    const partial = await metering.reconcile(ledger, mint);
    expect(partial.rejected).toEqual([{ opId: "op-w", reason: "partial-reading" }]);
    expect(partial.outstanding).toEqual(["op-w"]);
    expect(refusal(() => ledger.requireAdmission({ runId: "root", opId: "n1" }))).toBe("telemetry-unknown");
    const final = await metering.reconcile(ledger, mint);
    expect(final.recovered).toEqual([{ opId: "op-w", amount: 7 }]);
    expect(final.outstanding).toEqual([]);
    const again = await metering.reconcile(ledger, mint);
    expect(again.recovered).toEqual([]);
    expect(ledger.spent()).toBe(7);
    expect(ledger.observations().filter((o) => o.kind === "telemetry-recovered")).toHaveLength(1);
  });

  test("a capped charge releases the unused reservation; release waits out a telemetry fault", async () => {
    const { ledger, mint } = turn(10);
    const metering = new BudgetMetering();
    const enforcing = new FakeDriver({ metered: true, enforcesOutputCap: true });
    const lossy = new FakeDriver({ metered: true, usageFeed: { x: [{ outputTokens: 2, final: true }] } });
    ledger.requireAdmission({ runId: "root", opId: "lost" });
    await lossy.dispatch({ opId: "lost", prompt: "x" } as never);
    metering.bind({ identity: ledger.identity, runId: "root", opId: "lost", driver: lossy, cap: null });
    ledger.requireAdmission({ runId: "root", opId: "capped", route: "fake", outputTokenCap: 4 });
    metering.bind({ identity: ledger.identity, runId: "root", opId: "capped", driver: enforcing, cap: 4 });
    metering.account(ledger, "root", "lost", {}, mint); // fault first
    const charged = metering.account(ledger, "root", "capped", { outputTokens: 3 }, mint);
    expect(charged).toEqual({ kind: "charged", amount: 3, released: false }); // deferred while faulted
    await metering.reconcile(ledger, mint);
    const releases = ledger.observations().filter((o) => o.kind === "release");
    expect(releases.map((o) => (o as { amount: number }).amount)).toEqual([1]);
    expect(ledger.report().reserved).toBe(0);
  });

  test("a per-call cap names a route only when the resolved driver enforces it", () => {
    const drivers: Record<string, AgentDriver> = {
      fake: new FakeDriver({ enforcesOutputCap: true }), plain: new FakeDriver({}),
    };
    const request = { driverId: "fake", profiles: { p: { driverId: "plain" } } };
    expect(admissionRouteFor({}, request, drivers)).toBe("fake");
    expect(admissionRouteFor({ driver: "plain" }, request, drivers)).toBeUndefined();
    expect(admissionRouteFor({ profile: "p" }, request, drivers)).toBeUndefined();
    expect(admissionRouteFor({ profile: "undeclared" }, request, drivers)).toBeUndefined();
    expect(admissionRouteFor({ harness: "fake", model: "plain:m" }, request, drivers)).toBeUndefined(); // routing conflict
    expect(admissionRouteFor({ driver: "missing" }, request, drivers)).toBeUndefined();
    expect(routeMetering(drivers["plain"])).toEqual({ metered: false, enforcesOutputCap: false });
  });

  test("an enforcing fake route records the wire cap and never reports above it", async () => {
    const route = new FakeDriver({ enforcesOutputCap: true, responses: { p: { kind: "value", value: "v", outputTokens: 9 } } });
    const settled = await route.dispatch({ opId: "o", prompt: "p", outputCap: 4 } as never);
    expect(route.wire).toEqual([{ opId: "o", prompt: "p", outputCap: 4 }]);
    expect(settled.usage["outputTokens"]).toBe(4);
    await route.cancel("o");
    expect(route.cancelled).toEqual(["o"]);
  });
});
