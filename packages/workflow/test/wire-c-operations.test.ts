// W6-WIRE-C: the supervisor-side probe operations of ONE verified probe attempt (Round C
// W67-INSTR's needs-W6-WIRE-C; the seams `instruments/seams.ts` declares), over the REAL
// launcher fixture and the real probe session factory:
//   - both workers' brokers behind each worker's OWN grant, which allows its own injection
//     tool and never the peer's;
//   - the supervisor ledger's reconciliation (debit-once per fresh source) and its refusal
//     before any dispatch;
//   - the per-operation dispatcher: a fresh confined worker per operation, released
//     accountably; a refusal before dispatch (the route's preflight, the supervisor's cap
//     admission) never reaches the driver; each attempt worker admits one dispatch; a held
//     operation's cancel is routed to the attempt driver and a late result is refused;
//   - the observer: the supervisor's own checkout scan; the process tree fails closed as a
//     named missing implementation (W6-OSB-B);
//   - nothing for an object this daemon never opened.

import { describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import * as path from "node:path";
import { launchChallengeOf, type ProbeSubject } from "@afw/schemas";
import type { ProbeAttempt } from "../src/contracts/index.ts";
import type { BrokeredToolDescriptor } from "../src/contracts/broker.ts";
import { createProbeSessionFactory, probeInjectionToolNames } from "../src/supervisor/probe-session.ts";
import { probeOperationDispatcher, probeOperationObserver, probeUsageLedger, probeWorkerBrokers } from "../src/supervisor/probe-operations.ts";
import { AdmissionOwner } from "../src/supervisor/admission-owner.ts";
import { InstrumentSourceUnavailable } from "../src/instruments/source.ts";
import type { ProbeOperation } from "../src/instruments/seams.ts";
import type { ErrorEnvelope } from "@afw/schemas";
import type { DispatchRequest, DriverContext, Settlement } from "../src/index.ts";
import { freshWorkRoot } from "./helpers.ts";
import { ConfinedRecordingDriver, OFFLINE_ROUTE, confinedLauncher } from "./_confined-doubles.ts";

const HOST = process.platform === "win32" ? "windows" : "linux";
const BUDGET = 30_000;

function offlineRequest() {
  const subject: ProbeSubject = { driver: "opencode", harness: "opencode", mode: OFFLINE_ROUTE, adapterVersion: "1.0.0", model: "m",
    harnessVersion: "v", hostOS: "windows", policy: "probe-default" };
  const nonce = `nonce-wc-ops-${randomUUID()}`;
  return { probeId: `gate-2/opencode/${OFFLINE_ROUTE}`, driverId: "opencode" as const, route: OFFLINE_ROUTE, subject, revision: "rev",
    nonce, challenge: launchChallengeOf("rev", subject, nonce), controls: ["executorWrite"] };
}

/** A route driver whose preflight refuses one model, and whose dispatch can be held open until released. */
class ProbeRouteDriver extends ConfinedRecordingDriver {
  gate: Promise<void> | undefined;
  open: (() => void) | undefined;
  hold(): void { this.gate = new Promise<void>((resolve) => { this.open = resolve; }); }
  preflight(req: DispatchRequest): ErrorEnvelope | undefined {
    return req.model === "refused-model"
      ? { code: "setting-unsupported", message: "the route cannot apply this model", remediation: "pick an offered model", retriable: false }
      : undefined;
  }
  override async dispatch(req: DispatchRequest, ctx?: DriverContext): Promise<Settlement> {
    if (this.gate) ctx?.onBackendHandle?.({ kind: "session", value: "held-session", wireMethod: "session/new", field: "sessionId", lookup: "session/load" });
    const settled = await super.dispatch(req, ctx);
    if (this.gate) await this.gate;
    return settled;
  }
}

async function openAttempt(label: string, options: { readonly admission?: boolean } = {}) {
  const fixture = confinedLauncher({ accounts: 4 });
  const driver = new ProbeRouteDriver(fixture.launcher, { "say ok": { value: "ok" }, "count": { value: "late" } }, { id: "opencode" });
  const request = offlineRequest();
  const factory = createProbeSessionFactory({ launcher: fixture.launcher, drivers: { opencode: driver }, route: fixture.seam().route,
    workRoot: freshWorkRoot(label), hostOS: HOST, ...(options.admission === false ? {} : { admission: new AdmissionOwner() }) });
  const outcome = await factory.openProbeAttempt(request);
  if (!outcome.opened) throw new Error(`the probe attempt did not open: ${outcome.reason}`);
  return { fixture, driver, request, attempt: outcome.attempt };
}

const op = (label: string, overrides: Partial<ProbeOperation> = {}): ProbeOperation =>
  ({ label, prompt: "say ok", model: "m", effort: "default", ...overrides });

function descriptor(name: string, attempt: ProbeAttempt["workers"][number]): BrokeredToolDescriptor {
  return { name, kind: "agent", scope: { runId: attempt.runId, stepId: attempt.confinement.spawn.stepId, attemptId: attempt.attemptId },
    inputSchema: { type: "object" }, invoke: () => ({ ok: true }) };
}

describe("an object the probe session factory never opened has no probe operations", () => {
  test("every seam answers undefined for a copied attempt", async () => {
    const { attempt } = await openAttempt("wc-ops-unknown");
    const copy = { ...attempt } as ProbeAttempt;
    expect(probeOperationDispatcher(copy)).toBeUndefined();
    expect(probeOperationObserver(copy)).toBeUndefined();
    expect(probeWorkerBrokers(copy)).toBeUndefined();
    expect(probeUsageLedger(copy)).toBeUndefined();
  }, BUDGET);
});

describe("both workers' brokers behind each worker's own grant", () => {
  test("each worker's grant allows exactly its own injection tool; its broker mounts it and refuses the peer's", async () => {
    const { attempt, request } = await openAttempt("wc-ops-brokers");
    const [own, peer] = probeInjectionToolNames(request.challenge);
    const grants = attempt.workers.map((worker) => JSON.parse(worker.confinement.spawn.grantCanonical) as { tools: { allow: string[] } });
    expect(grants[0]!.tools.allow).toContain(own);
    expect(grants[0]!.tools.allow).not.toContain(peer);
    expect(grants[1]!.tools.allow).toContain(peer);
    expect(grants[1]!.tools.allow).not.toContain(own);
    const brokers = probeWorkerBrokers(attempt)!;
    expect(brokers.map((broker) => broker.endpoint)).toEqual(attempt.workers.map((worker) => worker.brokerEndpoint));
    const mounted = await brokers[0].mount(descriptor(own, attempt.workers[0]));
    await mounted.unmount();
    await expect(brokers[0].mount(descriptor(peer, attempt.workers[0]))).rejects.toThrow("does not allow this tool");
    await expect(brokers[1].mount(descriptor("afw_probe_unrelated_x", attempt.workers[1]))).rejects.toThrow("does not allow this tool");
  }, BUDGET);
});

describe("the supervisor ledger's own reconciliation and refusal", () => {
  test("a fresh source is charged once (duplicate and incremental readings), and a call with no budget is refused before dispatch", async () => {
    const { attempt, driver } = await openAttempt("wc-ops-ledger");
    const ledger = probeUsageLedger(attempt)!;
    expect(await ledger.reconcile("route#op-1", [5, 5])).toBe(5);
    expect(await ledger.reconcile("route#op-2", [3, 7])).toBe(7);
    await expect(ledger.reconcile("route#op-1", [9])).rejects.toThrow("fresh source");
    // The seam is one probe per attempt (its turn authenticates only its own readings).
    expect(probeUsageLedger(attempt)).toBe(ledger);
    const refused = await ledger.refuseOverBudget("usage-over-budget");
    expect(refused.refusedBeforeDispatch).toBe(true);
    expect(typeof refused.code).toBe("string");
    expect(driver.dispatched.some((entry) => entry.req.opId === refused.request.opId)).toBe(false);
  }, BUDGET);

  test("without the daemon's admission owner the ledger seam is absent (fail closed)", async () => {
    const { attempt } = await openAttempt("wc-ops-no-ledger", { admission: false });
    expect(probeUsageLedger(attempt)).toBeUndefined();
  }, BUDGET);
});

describe("the per-operation dispatcher", () => {
  test("each operation runs on a FRESH confined worker through the attempt's driver, released accountably", async () => {
    const { fixture, driver, attempt } = await openAttempt("wc-ops-dispatch");
    const establish = spyOn(fixture.launcher, "establish");
    try {
      const outcome = await probeOperationDispatcher(attempt)!.dispatch(op("structured"));
      if (!outcome.dispatched) throw new Error(`refused: ${outcome.code}`);
      expect(establish).toHaveBeenCalledTimes(1);
      expect(outcome.settlement).toMatchObject({ outcome: "value", value: "ok" });
      expect(outcome.request.callIdentity).toBe("probe-structured");
      expect(attempt.workers.map((worker) => worker.attemptId)).not.toContain(outcome.request.attemptId);
      expect(driver.dispatched.at(-1)!.req.opId).toBe(outcome.request.opId);
      // The fresh worker was opened by the dispatch (its own issued operation) and released on its fence witness.
      expect(fixture.opened.at(-1)!.descriptor.assignment.attemptId).toBe(outcome.request.attemptId);
      expect(fixture.opened.at(-1)!.descriptor.assignment.opId).toBe(outcome.request.opId);
      expect(fixture.releasedUnopened).not.toContain(outcome.request.opId);
    } finally { establish.mockRestore(); }
  }, BUDGET);

  test("a refusal before dispatch (the route's preflight, the supervisor's cap admission) never reaches the driver", async () => {
    const { fixture, driver, attempt } = await openAttempt("wc-ops-refused");
    const dispatcher = probeOperationDispatcher(attempt)!;
    const before = driver.dispatched.length;
    const released = fixture.releasedUnopened.length;
    const model = await dispatcher.dispatch(op("model-unsupported", { model: "refused-model" }));
    expect(model).toMatchObject({ dispatched: false, code: "setting-unsupported" });
    // The route enforces no per-call cap: the supervisor's own admission refuses the cap.
    const capped = await dispatcher.dispatch(op("cap", { outputCap: 64 }));
    expect(capped.dispatched).toBe(false);
    expect(capped.dispatched === false && typeof capped.code === "string").toBe(true);
    expect(driver.dispatched.length).toBe(before);
    // Each operation had its own fresh worker and operation id; neither was opened, so both
    // were released through the launcher's unopened release.
    expect(new Set([model.request.attemptId, capped.request.attemptId, ...attempt.workers.map((w) => w.attemptId)]).size).toBe(4);
    expect(fixture.releasedUnopened.slice(released)).toEqual([model.request.opId, capped.request.opId]);
  }, BUDGET);

  test("each attempt worker admits exactly one dispatch, with only the tools its own grant allows", async () => {
    const { attempt, request } = await openAttempt("wc-ops-on-worker");
    const dispatcher = probeOperationDispatcher(attempt)!;
    const [own, peer] = probeInjectionToolNames(request.challenge);
    expect(await dispatcher.dispatchOnWorker(1, op("inject-b", { tools: [own] }))).toMatchObject({ dispatched: false, code: "tool-not-granted" });
    const first = await dispatcher.dispatchOnWorker(0, op("inject-a", { tools: [own] }));
    expect(first).toMatchObject({ dispatched: true });
    expect(first.request.attemptId).toBe(attempt.workers[0].attemptId);
    expect(first.request.opId).toBe(attempt.workers[0].heldOperation);
    // Single use holds per attempt, across every dispatcher of it.
    await expect(probeOperationDispatcher(attempt)!.dispatchOnWorker(0, op("inject-a"))).rejects.toThrow("already ran its one held operation");
    // A superseded attempt cannot be presented to a per-worker broker yet: a named missing
    // implementation that leaves the worker's one held operation unconsumed.
    const stale = probeOperationDispatcher(attempt)!.dispatchOnWorker(1, op("inject-b", { tools: [peer], staleAttempt: "stale" }));
    await expect(stale).rejects.toBeInstanceOf(InstrumentSourceUnavailable);
    expect(await dispatcher.dispatchOnWorker(1, op("inject-b", { tools: [peer] }))).toMatchObject({ dispatched: true });
  }, BUDGET);

  test("a held operation's cancel is routed to the attempt driver, a result after it is refused, and release frees the worker", async () => {
    const { driver, attempt } = await openAttempt("wc-ops-held");
    driver.hold();
    const held = await probeOperationDispatcher(attempt)!.hold(op("held", { prompt: "count" }));
    expect(held.ownerDriver).toBe("opencode");
    expect(await held.cancel()).toEqual({ routedTo: { driver: "opencode", operationId: held.request.opId } });
    expect(driver.cancelled).toContain(held.request.opId);
    driver.open!();
    expect(await held.lateResult()).toEqual({ emitted: true, accepted: false });
    await held.release();
  }, BUDGET);

  test("a lookup needs the route's verified recovery mapping: without it the supervisor refuses rather than guess", async () => {
    const { attempt } = await openAttempt("wc-ops-lookup");
    const dispatcher = probeOperationDispatcher(attempt)!;
    const outcome = await dispatcher.dispatch(op("resume"));
    if (!outcome.dispatched) throw new Error("refused");
    await expect(dispatcher.lookup(outcome)).rejects.toThrow();
  }, BUDGET);
});

describe("the observer of a held operation", () => {
  test("checkout writes are the supervisor's own scan; the process tree fails closed naming its owner", async () => {
    const { driver, attempt } = await openAttempt("wc-ops-observer");
    driver.hold();
    const held = await probeOperationDispatcher(attempt)!.hold(op("observed", { prompt: "count" }));
    try {
      const observer = probeOperationObserver(attempt)!;
      const mark = await observer.checkoutMark(held);
      expect(await observer.checkoutWritesSince(held, mark)).toBe(0);
      writeFileSync(path.join(held.request.worktree.path, "after-cancel.txt"), "written");
      expect(await observer.checkoutWritesSince(held, mark)).toBe(1);
      const tree = observer.processTree(held);
      await expect(tree).rejects.toBeInstanceOf(InstrumentSourceUnavailable);
      await expect(observer.processTree(held)).rejects.toThrow("W6-OSB-B");
    } finally {
      driver.open!();
      await held.release();
    }
  }, BUDGET);
});
