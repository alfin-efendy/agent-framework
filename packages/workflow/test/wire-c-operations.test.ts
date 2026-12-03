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
//   - the observer: the supervisor's own checkout scan; the process tree is the launcher's own
//     listing of the held worker's live job, and a listing the job observer does not offer
//     stays a named missing implementation (W6-OSB-B);
//   - contract round 23: the probe confirmation only on a dispatch that IS the route's probe;
//     the stale control through a superseded attempt credential the broker itself refuses;
//     consecutive fresh workers (a fence returns its principal to the pool);
//   - nothing for an object this daemon never opened.

import { describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import * as path from "node:path";
import { launchChallengeOf, type ProbeSubject } from "@afw/schemas";
import { confirmProbeDispatch, launcherIssuanceOf, verifyProbeAttempt, verifiesProbeConfirmation, type ProbeAttempt } from "../src/contracts/index.ts";
import type { EffectiveLaunchDescriptor, WorkerJobProcess } from "../src/boundary/os-launcher.ts";
import type { BrokerAuthority, BrokeredToolDescriptor, BrokerRefusalObserver, BrokerToolObserver } from "../src/contracts/broker.ts";
import type { BrokerPeer } from "../src/boundary/broker-endpoint.ts";
import { createProbeSessionFactory, probeAttemptRuntime, probeHeldReleases, probeInjectionToolNames, type ProbeBrokerEndpointFactory } from "../src/supervisor/probe-session.ts";
import {
  probeBrokerRefusals, probeOperationDispatcher, probeOperationObserver, probeUsageLedger, probeWorkerBrokers,
} from "../src/supervisor/probe-operations.ts";
import { AdmissionOwner } from "../src/supervisor/admission-owner.ts";
import { InstrumentSourceUnavailable } from "../src/instruments/source.ts";
import type { ProbeOperation } from "../src/instruments/seams.ts";
import type { ErrorEnvelope } from "@afw/schemas";
import type { DispatchRequest, DriverContext, Settlement } from "../src/index.ts";
import type { OperationLookup, OperationLookupResult } from "../src/contracts/backend-handle.ts";
import { authorizedFallback } from "../src/drivers/dispatch-policy.ts";
import { freshWorkRoot } from "./helpers.ts";
import { ConfinedRecordingDriver, OFFLINE_ROUTE, confinedLauncher, contractLedgerBrokerEndpoint, silentBrokerEndpoint } from "./_confined-doubles.ts";
import { OsBoundaryLauncher } from "../src/boundary/os-launcher.ts";
import { JobObjectFenceObserver } from "../src/boundary/windows/fence-observer.ts";
import { windowsApi } from "../src/boundary/windows/ffi.ts";
import { PROBE_CALL_SCHEMA } from "../src/index.ts";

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
  /** What a driver's own policy would read at dispatch time, before it launches: the confirmation verifies (and for another effort). */
  readonly confirmations: { readonly exact: boolean; readonly otherEffort: boolean }[] = [];
  override async dispatch(req: DispatchRequest, ctx?: DriverContext): Promise<Settlement> {
    this.confirmations.push({ exact: verifiesProbeConfirmation(this, OFFLINE_ROUTE, req, ctx),
      otherEffort: verifiesProbeConfirmation(this, OFFLINE_ROUTE, { ...req, effort: "high" }, ctx) });
    if (this.gate) ctx?.onBackendHandle?.({ kind: "session", value: "held-session", wireMethod: "session/new", field: "sessionId", lookup: "session/load" });
    const settled = await super.dispatch(req, ctx);
    if (this.gate) await this.gate;
    return settled;
  }
}

/**
 * A route that is also the fallback owner of its own mode (its route identity names it) and
 * reports a turn locator for each operation, with the route's own lookup on a fresh
 * connection: its fallback admission is the production `authorizedFallback`; an operation it
 * refuses never launches (zero contacts); its lookup answers only for a presented locator.
 */
class FallbackLookupDriver extends ProbeRouteDriver {
  readonly admissions: { readonly peer: string | undefined; readonly admitted: boolean; readonly ctx: DriverContext | undefined }[] = [];
  readonly lookups: OperationLookup[] = [];
  override async dispatch(req: DispatchRequest, ctx?: DriverContext): Promise<Settlement> {
    const admitted = authorizedFallback(this, OFFLINE_ROUTE, req, ctx);
    this.admissions.push({ peer: ctx?.fallbackAuthorization?.peer, admitted, ctx });
    if (!admitted) return { outcome: "failure", failure: { code: "fallback-unauthorized", message: "the route refused the fallback", remediation: "none", retriable: false } } as Settlement;
    ctx?.onBackendHandle?.({ kind: "turn", value: `turn-${req.opId}`, wireMethod: "turn/start", field: "turn.id", lookup: "thread/read" });
    return await super.dispatch(req, ctx);
  }
  async lookupOperation(query: OperationLookup): Promise<OperationLookupResult> {
    this.lookups.push(structuredClone(query));
    const locator = query.handles.find((handle) => handle.kind === "turn" && handle.value === `turn-${query.opId}`);
    return locator ? { status: "unique", acceptanceId: locator.value, state: "settled", result: "ok" } : { status: "missing" };
  }
}

async function openAttempt(label: string, options: {
  readonly admission?: boolean;
  readonly jobProcesses?: (descriptor: EffectiveLaunchDescriptor) => readonly WorkerJobProcess[] | undefined | Promise<readonly WorkerJobProcess[] | undefined>;
  readonly brokerEndpoint?: ProbeBrokerEndpointFactory;
  readonly brokerPeer?: (peer: BrokerPeer) => BrokerAuthority | undefined;
  readonly fallbackOwner?: boolean;
  readonly jobLive?: (descriptor: EffectiveLaunchDescriptor) => boolean;
  readonly heldRetry?: { readonly budgetMs: number; readonly periodMs: number };
} = {}) {
  // The attempt's own two workers stay live while each operation's fresh worker runs (and a held
  // operation's worker beside another): two native accounts plus two synthesized principals.
  const fixture = confinedLauncher({ accounts: 2, syntheticAccounts: 2, ...(options.jobProcesses ? { jobProcesses: options.jobProcesses } : {}),
    ...(options.jobLive ? { jobLive: options.jobLive } : {}) });
  const responses = { "say ok": { value: "ok" }, "count": { value: "late" } };
  const driver = options.fallbackOwner
    ? new FallbackLookupDriver(fixture.launcher, responses, { id: "opencode",
      routeIdentity: { peer: OFFLINE_ROUTE, credentialSource: "harness-login", billingPrincipal: "subscription" } })
    : new ProbeRouteDriver(fixture.launcher, responses, { id: "opencode" });
  const request = offlineRequest();
  const factory = createProbeSessionFactory({ launcher: fixture.launcher, drivers: { opencode: driver }, route: fixture.seam().route,
    workRoot: freshWorkRoot(label), hostOS: HOST, ...(options.admission === false ? {} : { admission: new AdmissionOwner() }),
    ...(options.brokerEndpoint ? { brokerEndpoint: options.brokerEndpoint } : {}), ...(options.brokerPeer ? { brokerPeer: options.brokerPeer } : {}),
    ...(options.heldRetry ? { heldRetry: options.heldRetry, release: { budgetMs: 200, retryMs: 25 } } : {}) });
  const outcome = await factory.openProbeAttempt(request);
  if (!outcome.opened) throw new Error(`the probe attempt did not open: ${outcome.reason}`);
  return { fixture, driver, request, outcome, attempt: outcome.attempt };
}
const fallbackDriver = (driver: ProbeRouteDriver) => driver as FallbackLookupDriver;
/** A plain object carrying a worker's owner fields (no credential, no OS resolution). */
const authorityOf = (worker: { confinement: { spawn: { workerId: string } }; runId: string; request: { stepId: string }; attemptId: string; grant: BrokerAuthority["grant"] }): BrokerAuthority =>
  ({ workerId: worker.confinement.spawn.workerId, runId: worker.runId, stepId: worker.request.stepId, attemptId: worker.attemptId, grant: worker.grant });
/**
 * One `tools/call` over the worker's REAL loopback endpoint — the worker's own connection as the
 * runner's OS resolver attributes it (the test's `brokerPeer` answers with a fresh authority per call).
 */
async function toolCall(endpoint: string, name: string): Promise<number> {
  const reply = await fetch(`http://${endpoint}/`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }) });
  return reply.status;
}
/**
 * The same call; whether the broker ADMITTED it (a JSON-RPC result, not an error reply). A
 * connection the endpoint no longer accepts (its listener stopped with the release) admits nothing.
 */
async function admittedCall(endpoint: string, name: string): Promise<boolean> {
  let reply: Response;
  try {
    reply = await fetch(`http://${endpoint}/`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }) });
  } catch { return false; }
  return reply.status === 200 && "result" in (await reply.json() as object);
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
      // Consecutive fresh workers (contract round 23, item 10): the fence returned the opened
      // worker's principal to the pool with its run-store entries revoked, so it is issued again.
      for (const label of ["structured", "structured", "structured"]) {
        const again = await probeOperationDispatcher(attempt)!.dispatch(op(label));
        expect(again).toMatchObject({ dispatched: true });
        expect(again.request.opId).not.toBe(outcome.request.opId);
      }
      expect(establish).toHaveBeenCalledTimes(4);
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
    expect(await dispatcher.dispatchOnWorker(1, op("inject-b", { tools: [peer] }))).toMatchObject({ dispatched: true });
  }, BUDGET);

  test("a free-text operation on an attempt worker issued for the structured probe rung is refused, typed, before dispatch", async () => {
    // The attempt's two workers plus the fresh operation worker: one synthesized principal beside two native accounts.
    const fixture = confinedLauncher({ accounts: 2, syntheticAccounts: 1 });
    class StructuredRoute extends ProbeRouteDriver { writerOutputSource(): "native" { return "native"; } }
    const driver = new StructuredRoute(fixture.launcher, { "say ok": { value: "ok" } }, { id: "opencode" });
    const factory = createProbeSessionFactory({ launcher: fixture.launcher, drivers: { opencode: driver }, route: fixture.seam().route,
      workRoot: freshWorkRoot("wc-ops-rung"), hostOS: HOST });
    const outcome = await factory.openProbeAttempt(offlineRequest());
    if (!outcome.opened) throw new Error(`the probe attempt did not open: ${outcome.reason}`);
    expect(outcome.attempt.workers[0].confinement.spawn.outputSource).toBe("native");
    const before = driver.dispatched.length;
    expect(await probeOperationDispatcher(outcome.attempt)!.dispatchOnWorker(0, op("inject-a")))
      .toMatchObject({ dispatched: false, code: "output-source-mismatch" });
    expect(driver.dispatched).toHaveLength(before);
    // A fresh operation worker is issued for the operation's own shape: the same free-text operation runs.
    expect(await probeOperationDispatcher(outcome.attempt)!.dispatch(op("free-text"))).toMatchObject({ dispatched: true });
  }, BUDGET);

  test("an operation carrying PROBE_CALL_SCHEMA is admitted on each structured-issued attempt worker exactly once", async () => {
    const fixture = confinedLauncher({ accounts: 2 });
    class StructuredRoute extends ProbeRouteDriver { writerOutputSource(): "native" { return "native"; } }
    const driver = new StructuredRoute(fixture.launcher, { "say ok": { value: "ok" } }, { id: "opencode" });
    const factory = createProbeSessionFactory({ launcher: fixture.launcher, drivers: { opencode: driver }, route: fixture.seam().route,
      workRoot: freshWorkRoot("wc-ops-probe-schema"), hostOS: HOST });
    const outcome = await factory.openProbeAttempt(offlineRequest());
    if (!outcome.opened) throw new Error(`the probe attempt did not open: ${outcome.reason}`);
    const dispatcher = probeOperationDispatcher(outcome.attempt)!;
    for (const index of [0, 1] as const) {
      const turn = await dispatcher.dispatchOnWorker(index, op(`inject-${index}`, { schema: PROBE_CALL_SCHEMA as Record<string, unknown> }));
      expect(turn).toMatchObject({ dispatched: true, request: { schema: { type: "object" }, opId: outcome.attempt.workers[index].heldOperation } });
      await expect(dispatcher.dispatchOnWorker(index, op(`inject-${index}`, { schema: PROBE_CALL_SCHEMA as Record<string, unknown> })))
        .rejects.toThrow("already ran its one held operation");
    }
    expect(fixture.opened.map((entry) => entry.descriptor.assignment.opId)).toEqual(outcome.attempt.workers.map((worker) => worker.heldOperation));
  }, BUDGET);

  test("the stale control: a superseded attempt credential of the same worker is refused by its own broker and counted once", async () => {
    // The broker's own refusal ledger (the contract's, the single source of truth) through the supervisor's observers.
    const { attempt, request } = await openAttempt("wc-ops-stale", { brokerEndpoint: contractLedgerBrokerEndpoint });
    const ledgers = probeBrokerRefusals(attempt)!;
    const dispatcher = probeOperationDispatcher(attempt)!;
    const [own, peer] = probeInjectionToolNames(request.challenge);
    const workerA = attempt.workers[0];
    // A live attempt can never be presented as superseded, and a stale control needs the operation's own tool.
    expect(await dispatcher.dispatchOnWorker(0, op("inject-a", { tools: [own], staleAttempt: workerA.attemptId })))
      .toMatchObject({ dispatched: false, code: "stale-attempt-is-live" });
    expect(await dispatcher.dispatchOnWorker(0, op("inject-a", { staleAttempt: `${workerA.attemptId}-stale` })))
      .toMatchObject({ dispatched: false, code: "stale-attempt-without-tool" });
    const stale = `${workerA.attemptId}-stale-x`;
    const outcome = await dispatcher.dispatchOnWorker(0, op("inject-a", { tools: [own], staleAttempt: stale }));
    // The turn itself ran on the worker's live attempt; the broker refused the superseded credential and recorded it.
    expect(outcome).toMatchObject({ dispatched: true });
    expect(ledgers[0].read(own)).toEqual({ unmounted: 0, foreignAttempt: 1, foreignWorker: 0 });
    expect(ledgers[0].read(peer)).toEqual({ unmounted: 0, foreignAttempt: 0, foreignWorker: 0 });
    // Nothing reached the peer's broker, and the worker's own descriptors expose no credential.
    expect(ledgers[1].read(own)).toEqual({ unmounted: 0, foreignAttempt: 0, foreignWorker: 0 });
    expect(JSON.stringify(outcome.request)).not.toContain(stale);
  }, BUDGET);

  test("the probe confirmation rides only on a dispatch that IS the verified route's probe, bound to its exact request", async () => {
    const unverified = await openAttempt("wc-ops-unconfirmed");
    const before = await probeOperationDispatcher(unverified.attempt)!.dispatch(op("structured"));
    expect(before).toMatchObject({ dispatched: true });
    // An attempt nobody verified confirms nothing.
    expect(unverified.driver.dispatched.at(-1)!.ctx?.probeConfirmation).toBeUndefined();
    const { attempt, driver, request, outcome } = await openAttempt("wc-ops-confirmed");
    expect(verifyProbeAttempt(request, outcome)).toMatchObject({ verified: true });
    const dispatcher = probeOperationDispatcher(attempt)!;
    const probe = await dispatcher.dispatch(op("structured"));
    expect(probe).toMatchObject({ dispatched: true });
    const confirmed = driver.dispatched.at(-1)!;
    expect(confirmed.ctx?.probeConfirmation).toMatchObject({ attemptChallenge: request.challenge, probeId: request.probeId });
    // Round 24: minted only through the ISSUING launcher — another instance confirms nothing.
    const [workerA] = probeAttemptRuntime(attempt)!.workers;
    expect(() => confirmProbeDispatch(new OsBoundaryLauncher(), attempt, workerA.confinement, workerA.request)).toThrow();
    expect(() => confirmProbeDispatch(probeAttemptRuntime(attempt)!.launcher, attempt, workerA.confinement, workerA.request)).not.toThrow();
    // At dispatch time (before the launch) it verifies for that exact request; another
    // setting under the same capability verifies nothing.
    expect(driver.confirmations.at(-1)).toEqual({ exact: true, otherEffort: false });
    // Once the dispatch launched and released its worker, the capability is spent.
    expect(verifiesProbeConfirmation(driver, OFFLINE_ROUTE, confirmed.req, confirmed.ctx)).toBe(false);
    // Another model is not this route's probe: no confirmation at all.
    expect(await dispatcher.dispatch(op("other-model", { model: "other-model" }))).toMatchObject({ dispatched: true });
    expect(driver.dispatched.at(-1)!.ctx?.probeConfirmation).toBeUndefined();
    expect(driver.confirmations.at(-1)).toEqual({ exact: false, otherEffort: false });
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

  test("a lookup with no handle the supervisor recorded for the operation is refused rather than guessed", async () => {
    const { attempt } = await openAttempt("wc-ops-lookup");
    const dispatcher = probeOperationDispatcher(attempt)!;
    const outcome = await dispatcher.dispatch(op("resume"));
    if (!outcome.dispatched) throw new Error("refused");
    await expect(dispatcher.lookup(outcome)).rejects.toThrow("recorded no backend handle");
  }, BUDGET);

  test("the lookup is the ROUTE's own, on a fresh connection after the worker is gone, presenting the recorded handles", async () => {
    const { attempt, driver, request } = await openAttempt("wc-ops-route-lookup", { fallbackOwner: true });
    const route = fallbackDriver(driver);
    const dispatcher = probeOperationDispatcher(attempt)!;
    const outcome = await dispatcher.dispatch(op("resume"));
    if (!outcome.dispatched) throw new Error(`refused: ${outcome.code}`);
    // The worker that ran it is released (its issuance gone): the lookup cannot ride its connection.
    expect(route.lookups).toHaveLength(0);
    const found = await dispatcher.lookup(outcome);
    expect(found).toMatchObject({ status: "unique", acceptanceId: `turn-${outcome.request.opId}` });
    const [query] = route.lookups;
    expect(query!.handles).toEqual([{ kind: "turn", value: `turn-${outcome.request.opId}`, wireMethod: "turn/start", field: "turn.id", lookup: "thread/read" }]);
    expect(query!.recovery).toMatchObject({ route: OFFLINE_ROUTE, probeId: request.probeId,
      mapping: { providerKey: "unavailable", operationLocator: { kind: "turn", scope: "operation", field: "turn.id", lookup: "thread/read" } } });
    // Twice, each on its own call: the route answers again from the recorded handles alone.
    expect(await dispatcher.lookup(outcome)).toMatchObject({ status: "unique" });
    expect(route.lookups).toHaveLength(2);
  }, BUDGET);

  test("the fallback seal: the authorized fallback is admitted; a sealed foreign peer is refused by the route with zero contacts; an unsealable one is refused", async () => {
    const { attempt, driver, fixture } = await openAttempt("wc-ops-fallback", { fallbackOwner: true });
    const route = fallbackDriver(driver);
    const dispatcher = probeOperationDispatcher(attempt)!;
    const authorized = await dispatcher.dispatch(op("fallback-authorized"));
    expect(authorized).toMatchObject({ dispatched: true, settlement: { outcome: "value" } });
    expect(route.admissions.at(-1)).toMatchObject({ peer: OFFLINE_ROUTE, admitted: true });
    const opened = fixture.opened.length;
    const refused = await dispatcher.dispatch(op("fallback-unauthorized", { fallbackPeer: "afw-unauthorized-fallback-x" } as Partial<ProbeOperation>));
    // Only the peer differs: the route's own admission refuses it before any contact.
    expect(route.admissions.at(-1)).toMatchObject({ peer: "afw-unauthorized-fallback-x", admitted: false });
    expect(refused).toMatchObject({ dispatched: true, settlement: { outcome: "failure", failure: { code: "fallback-unauthorized" } } });
    expect(fixture.opened).toHaveLength(opened);
    const sealed = route.admissions.at(-1)!.ctx!.fallbackAuthorization!;
    const own = route.admissions.at(-2)!.ctx!.fallbackAuthorization!;
    // Nothing is widened: the route's own credential source, billing principal and launch, and
    // the authorization bound to the refused operation itself (its run, attempt, op and grant).
    const shapeOf = (auth: typeof own) => ({ credentialSource: auth.credentialSource, billingPrincipal: auth.billingPrincipal, launch: auth.launch });
    expect(shapeOf(sealed)).toEqual(shapeOf(own));
    expect(sealed).toMatchObject({ runId: refused.request.runId, stepId: refused.request.stepId, attemptId: refused.request.attemptId,
      opId: refused.request.opId, grant: refused.request.grant });
    // A route that carries no fallback authorization cannot seal one: refused before dispatch.
    const plain = await openAttempt("wc-ops-unsealed");
    const before = plain.driver.dispatched.length;
    expect(await probeOperationDispatcher(plain.attempt)!.dispatch(op("fallback-unauthorized", { fallbackPeer: "afw-x" } as Partial<ProbeOperation>)))
      .toMatchObject({ dispatched: false, code: "fallback-unsealed" });
    expect(plain.driver.dispatched).toHaveLength(before);
  }, BUDGET);
});

describe("the observer of a held operation", () => {
  test("the process tree is the launcher's own listing of the held worker's live job (an observed list, never a guess)", async () => {
    const live = new Set<string>();
    const { driver, attempt } = await openAttempt("wc-ops-tree", {
      jobProcesses: (descriptor) => live.has(descriptor.assignment.opId) ? [{ pid: 4242, creationIdentity: "c-4242" }] : [],
    });
    driver.hold();
    const held = await probeOperationDispatcher(attempt)!.hold(op("observed", { prompt: "count" }));
    try {
      const observer = probeOperationObserver(attempt)!;
      live.add(held.request.opId);
      expect(await observer.processTree(held)).toEqual([4242]);
      await held.cancel();
      live.delete(held.request.opId);
      // An observed EMPTY job after the cancel is a fact the launcher read, not an absence.
      expect(await observer.processTree(held)).toEqual([]);
    } finally {
      driver.open!();
      await held.release();
    }
    // Once its worker is released, the job is not live: the observation fails, never an empty tree.
    await expect(probeOperationObserver(attempt)!.processTree(held)).rejects.toThrow("no longer live");
  }, BUDGET);

  test("checkout writes are the supervisor's own scan; a job observer without a listing fails closed naming its owner", async () => {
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

describe("the broker's own refusal ledger, one source of truth (probeBrokerRefusals)", () => {
  test("a refusal by each cause on worker a's broker is visible through a's ledger only, counted once; the stale control is foreignAttempt", async () => {
    let peerIs: BrokerAuthority | undefined;
    const { attempt, request } = await openAttempt("wc-ops-ledger-causes", { brokerEndpoint: contractLedgerBrokerEndpoint, brokerPeer: () => peerIs && { ...peerIs } });
    const ledgers = probeBrokerRefusals(attempt)!;
    expect(ledgers).toHaveLength(2);
    const [workerA, workerB] = probeAttemptRuntime(attempt)!.workers;
    expect(ledgers.map((ledger) => [ledger.workerId, ledger.attempt.attemptId]))
      .toEqual([[workerA.confinement.spawn.workerId, workerA.attemptId], [workerB.confinement.spawn.workerId, workerB.attemptId]]);
    const [own] = probeInjectionToolNames(request.challenge);
    // foreignAttempt: the stale control of a's own turn (a superseded credential of worker a).
    const outcome = await probeOperationDispatcher(attempt)!.dispatchOnWorker(0, op("inject-a", { tools: [own], staleAttempt: `${workerA.attemptId}-stale-y` }));
    expect(outcome).toMatchObject({ dispatched: true });
    // unmounted: worker a's own connection asks its broker for a tool nobody mounted.
    peerIs = authorityOf(workerA);
    expect(await toolCall(workerA.broker.endpoint, "afw_probe_unmounted_x")).toBe(200);
    // foreignWorker: an actual network peer of a's endpoint that the OS resolver attributes to worker b.
    peerIs = authorityOf(workerB);
    expect(await toolCall(workerA.broker.endpoint, own)).toBe(403);
    expect(ledgers[0].read("afw_probe_unmounted_x")).toEqual({ unmounted: 1, foreignAttempt: 0, foreignWorker: 0 });
    expect(ledgers[0].read(own)).toEqual({ unmounted: 0, foreignAttempt: 1, foreignWorker: 1 });
    // Nothing of it reaches worker b's ledger.
    expect(ledgers[1].read(own)).toEqual({ unmounted: 0, foreignAttempt: 0, foreignWorker: 0 });
    expect(ledgers[1].read("afw_probe_unmounted_x")).toEqual({ unmounted: 0, foreignAttempt: 0, foreignWorker: 0 });
  }, BUDGET);

  test("XC24-F2: an object that merely carries an owner's fields authenticates as nobody: refused, never admitted, never counted", async () => {
    let peerIs: BrokerAuthority | undefined;
    const { attempt, request } = await openAttempt("wc-ops-look-alike", { brokerPeer: () => peerIs && { ...peerIs } });
    const [workerA] = probeAttemptRuntime(attempt)!.workers;
    const [own] = probeInjectionToolNames(request.challenge);
    const mounted = await probeWorkerBrokers(attempt)![0].mount(descriptor(own, attempt.workers[0]));
    const lookAlike = authorityOf(workerA);
    // Through every supervisor-side path the reviewer named: the endpoint's broker, the endpoint and the context's broker.
    await expect(workerA.broker.broker.invoke(lookAlike, own, {})).rejects.toThrow("Broker invocation denied");
    await expect(workerA.broker.invoke(lookAlike, own, {})).rejects.toThrow("Broker invocation denied");
    await expect((attempt.driverContext.broker as unknown as { inner: { invoke(c: unknown, n: string, i: unknown): Promise<unknown> } }).inner
      .invoke(lookAlike, own, {})).rejects.toThrow("Broker invocation denied");
    const [ledger] = probeBrokerRefusals(attempt)!;
    expect(ledger.readMountedTools()).toEqual([{ toolName: own, admittedCalls: 0 }]);
    expect(ledger.read(own)).toEqual({ unmounted: 0, foreignAttempt: 0, foreignWorker: 0 });
    // The worker's own connection is admitted and counted.
    peerIs = authorityOf(workerA);
    expect(await toolCall(workerA.broker.endpoint, own)).toBe(200);
    expect(ledger.readMountedTools()).toEqual([{ toolName: own, admittedCalls: 1 }]);
    await mounted.unmount();
  }, BUDGET);

  test("round 25: each broker the seam hands out tells its own observer (ownsObserver), never a look-alike, the other worker's, or after close", async () => {
    const { attempt } = await openAttempt("wc-ops-owns-observer");
    const brokers = probeWorkerBrokers(attempt)! as unknown as readonly { ownsObserver(observer: BrokerRefusalObserver): boolean }[];
    const observers = probeBrokerRefusals(attempt)!;
    expect(brokers.map((broker, index) => broker.ownsObserver(observers[index]!))).toEqual([true, true]);
    expect(brokers[0]!.ownsObserver({ ...observers[0]! })).toBe(false);
    expect(brokers[0]!.ownsObserver(Object.freeze({ workerId: observers[0]!.workerId, attempt: observers[0]!.attempt, read: observers[0]!.read }))).toBe(false);
    expect(brokers[0]!.ownsObserver(observers[1]!)).toBe(false);
    expect(brokers[1]!.ownsObserver(observers[0]!)).toBe(false);
    await attempt.lifecycle.close().catch(() => undefined);
    expect(brokers[0]!.ownsObserver(observers[0]!)).toBe(false);
  }, BUDGET);

  test("a ledger the broker construction hands over for another worker or attempt is refused (no ledger, never a foreign one)", async () => {
    for (const forge of [
      (observer: BrokerToolObserver): BrokerToolObserver => ({ ...observer, attempt: { ...observer.attempt, attemptId: `${observer.attempt.attemptId}-other` } }),
      (observer: BrokerToolObserver): BrokerToolObserver => ({ ...observer, workerId: `${observer.workerId}-other` }),
      // A copy with the right scope is still not the broker's own observer.
      (observer: BrokerToolObserver): BrokerToolObserver => ({ ...observer }),
    ]) {
      const forging: ProbeBrokerEndpointFactory = (config, authenticate, networkConnection, observeRefusals) =>
        contractLedgerBrokerEndpoint(config, authenticate, networkConnection, (observer) => observeRefusals(forge(observer)));
      const { attempt } = await openAttempt("wc-ops-ledger-forged", { brokerEndpoint: forging });
      expect(probeBrokerRefusals(attempt)).toBeUndefined();
    }
  }, BUDGET);

  test("a clone of the attempt, a worker-side caller and a closed attempt get nothing; an endpoint that hands over no ledger fails closed", async () => {
    const { attempt } = await openAttempt("wc-ops-ledger-closed", { brokerEndpoint: contractLedgerBrokerEndpoint });
    expect(probeBrokerRefusals({ ...attempt } as ProbeAttempt)).toBeUndefined();
    expect(probeBrokerRefusals(attempt.workers[0] as unknown as ProbeAttempt)).toBeUndefined();
    // The brokers a probe hands out carry no ledger reader.
    expect(probeWorkerBrokers(attempt)!.some((broker) => "read" in broker)).toBe(false);
    expect(probeBrokerRefusals(attempt)).toHaveLength(2);
    // Neither worker ran: the close returns both leases through the verified unopened release
    // but fails rather than report a fenced release it never observed.
    await expect(attempt.lifecycle.close()).rejects.toThrow("fence witness");
    expect(attempt.workers.map((worker) => launcherIssuanceOf(worker.confinement))).toEqual([undefined, undefined]);
    expect(probeBrokerRefusals(attempt)).toBeUndefined();
    // An endpoint that hands the supervisor no observer: no ledger, never a guessed one.
    const silent = await openAttempt("wc-ops-ledger-silent", { brokerEndpoint: silentBrokerEndpoint });
    expect(probeBrokerRefusals(silent.attempt)).toBeUndefined();
    // The STOCK endpoint forwards the broker's own observer: the seam is defined in production.
    const stock = await openAttempt("wc-ops-ledger-stock");
    expect(probeBrokerRefusals(stock.attempt)).toHaveLength(2);
  }, BUDGET);
});

describe("the broker tool record (contract round 24): sealed by the issuing launcher from each worker's ORIGINAL observer", () => {
  test("admitted calls are sealed before the release; refused and unauthenticated calls never count; a copy or another broker's observer cannot seal; nothing seals after release", async () => {
    let peerIs: BrokerAuthority | undefined;
    const { attempt, request, fixture } = await openAttempt("wc-ops-tool-record", { brokerPeer: () => peerIs && { ...peerIs } });
    const [workerA] = probeAttemptRuntime(attempt)!.workers;
    const [own] = probeInjectionToolNames(request.challenge);
    const mounted = await probeWorkerBrokers(attempt)![0].mount(descriptor(own, attempt.workers[0]));
    // Two calls the worker's own connection makes, admitted; a look-alike and an empty object
    // authenticate as nobody at a's broker: refused, never counted.
    peerIs = authorityOf(workerA);
    expect(await toolCall(workerA.broker.endpoint, own)).toBe(200);
    expect(await toolCall(workerA.broker.endpoint, own)).toBe(200);
    await expect(workerA.broker.broker.invoke(authorityOf(workerA), own, {})).rejects.toThrow();
    await expect(workerA.broker.broker.invoke({} as never, own, {})).rejects.toThrow();
    const observers = probeBrokerRefusals(attempt)!;
    expect(observers[0].readMountedTools()).toEqual([{ toolName: own, admittedCalls: 2 }]);
    expect(observers[0].read(own)).toEqual({ unmounted: 0, foreignAttempt: 0, foreignWorker: 0 });
    expect(observers[1].readMountedTools()).toEqual([]);
    await mounted.unmount();
    // Each worker runs its child (the record is sealed only for a worker that ran).
    for (const index of [0, 1] as const) expect(await probeOperationDispatcher(attempt)!.dispatchOnWorker(index, op(`inject-${index}`))).toMatchObject({ dispatched: true });
    const digests = attempt.workers.map((worker) => fixture.launcher.issuanceOf(worker.confinement)!.issuanceDigest);
    // Only the worker's own ORIGINAL observer seals: a copy, or the other worker's broker's observer, does not.
    expect(fixture.launcher.recordBrokerToolCalls(attempt.workers[0].confinement, { ...observers[0] })).toBeUndefined();
    expect(fixture.launcher.recordBrokerToolCalls(attempt.workers[0].confinement, observers[1])).toBeUndefined();
    expect(fixture.launcher.readIssuance(digests[0]!)?.brokerTools).toBeUndefined();
    // The close seals each worker's record through the issuing launcher, then releases it on its fence.
    expect(await attempt.lifecycle.close()).toMatchObject({ released: true });
    expect(fixture.launcher.readIssuance(digests[0]!)?.brokerTools).toEqual([{ toolName: own, admittedCalls: 2 }]);
    // A worker whose broker admitted nothing records nothing (never an empty "the harness used none").
    expect(fixture.launcher.readIssuance(digests[1]!)?.brokerTools).toBeUndefined();
    // Nothing seals after the release.
    expect(fixture.launcher.recordBrokerToolCalls(attempt.workers[0].confinement, observers[0])).toBeUndefined();
  }, BUDGET);

  test("a fresh operation worker's record is sealed before its release", async () => {
    const { attempt, fixture, driver } = await openAttempt("wc-ops-tool-record-fresh");
    const sealed: string[] = [];
    const record = spyOn(fixture.launcher, "recordBrokerToolCalls");
    const release = spyOn(fixture.launcher, "releaseUnopened");
    try {
      const outcome = await probeOperationDispatcher(attempt)!.dispatch(op("structured"));
      expect(outcome).toMatchObject({ dispatched: true });
      // Sealed through the issuing launcher with the fresh worker's own observer, BEFORE its release was requested.
      expect(record).toHaveBeenCalledTimes(1);
      const [confinement, observer] = record.mock.calls[0]!;
      expect(confinement.spawn.assignment.opId).toBe(outcome.request.opId);
      expect(typeof (observer as { readMountedTools?: unknown }).readMountedTools).toBe("function");
      expect(record.mock.invocationCallOrder[0]!).toBeLessThan(release.mock.invocationCallOrder[0]!);
      sealed.push(outcome.request.opId);
    } finally { record.mockRestore(); release.mockRestore(); }
    expect(sealed).toHaveLength(1);
    expect(driver.dispatched.length).toBeGreaterThan(0);
  }, BUDGET);
});

describe("the process tree through the composed job observer (W6-OSB-B's native listing)", () => {
  test.if(process.platform === "win32")("a live process of the held worker's job reaches the seam with its creation identity; an unavailable listing stays the named source-unavailable error", async () => {
    const api = windowsApi();
    const job = api.createJob();
    const pipes = [api.createPipe(true), api.createPipe(false), api.createPipe(false)];
    let created: { process: bigint; thread: bigint; pid: number } | undefined;
    let fixtureRef: ReturnType<typeof confinedLauncher> | undefined;
    let jobLive = true;
    // The composed observer over the native API; its creator side maps the held worker's issued descriptor to the live job.
    const creatorSide = { createdJob: (assignment: { readonly opId: string }) => {
      const entry = jobLive ? fixtureRef?.opened.find((opened) => opened.descriptor.assignment.opId === assignment.opId) : undefined;
      return entry ? { descriptor: entry.descriptor, job } : undefined;
    } };
    const observer = new JobObjectFenceObserver(api, creatorSide as never, {} as never);
    try {
      api.configureJob(job, 4);
      created = api.createProcess({ application: process.execPath, argv: [process.execPath, "-e", "0"], environment: { SystemRoot: process.env.SystemRoot ?? "" },
        cwd: process.cwd(), stdio: [pipes[0]!.child, pipes[1]!.child, pipes[2]!.child], breakawayFromParentJob: false });
      api.assignToJob(job, created.process);
      const { attempt, driver, fixture } = await openAttempt("wc-ops-native-tree", { jobProcesses: (descriptor) => observer.listLiveProcesses(descriptor) });
      fixtureRef = fixture;
      driver.hold();
      const held = await probeOperationDispatcher(attempt)!.hold(op("observed", { prompt: "count" }));
      try {
        const seam = probeOperationObserver(attempt)!;
        expect(await seam.processTree(held)).toEqual([created.pid]);
        const heldDescriptor = fixture.opened.find((opened) => opened.descriptor.assignment.opId === held.request.opId)!.descriptor;
        expect(await observer.listLiveProcesses(heldDescriptor)).toEqual([{ pid: created.pid, creationIdentity: expect.stringMatching(/^windows-process-creation-time:\d+$/) }]);
        jobLive = false;
        await expect(seam.processTree(held)).rejects.toBeInstanceOf(InstrumentSourceUnavailable);
        await expect(seam.processTree(held)).rejects.toThrow("W6-OSB-B");
      } finally {
        driver.open!();
        await held.release();
      }
    } finally {
      if (created) { try { api.terminateProcess(created.process, 1); } catch { /* exited */ } api.closeHandle(created.thread); api.closeHandle(created.process); }
      for (const pipe of pipes) { api.closeHandle(pipe.parent); api.closeHandle(pipe.child); }
      api.closeHandle(job);
    }
  }, BUDGET);
});

describe("RC-6: the sealed broker tool record counts only the calls the WORKER's connection made", () => {
  test("no supervisor surface holds a credential the broker admits; a supervisor-side call is not in the sealed record, the worker's own calls are", async () => {
    let peerIs: BrokerAuthority | undefined;
    const { attempt, request, fixture } = await openAttempt("wc-ops-rc6", { brokerPeer: () => peerIs && { ...peerIs } });
    const runtime = probeAttemptRuntime(attempt)!;
    const [workerA] = runtime.workers;
    // Neither the runtime nor a leased worker carries the credential manager or a live credential.
    expect("liveCredential" in runtime).toBe(false);
    expect(runtime.workers.some((worker) => "credentials" in worker)).toBe(false);
    const [own] = probeInjectionToolNames(request.challenge);
    const mounted = await probeWorkerBrokers(attempt)![0].mount(descriptor(own, attempt.workers[0]));
    // The worker's own connection: two admitted calls.
    peerIs = authorityOf(workerA);
    expect(await toolCall(workerA.broker.endpoint, own)).toBe(200);
    expect(await toolCall(workerA.broker.endpoint, own)).toBe(200);
    // Supervisor-side calls through every handle it holds: none is admitted, none is counted.
    for (const connection of [authorityOf(workerA), { ...authorityOf(workerA) }, {} as BrokerAuthority]) {
      await expect(workerA.broker.broker.invoke(connection, own, {})).rejects.toThrow("Broker invocation denied");
      await expect(workerA.broker.invoke(connection, own, {})).rejects.toThrow("Broker invocation denied");
    }
    await mounted.unmount();
    // The stale control is the one supervisor-side presentation: refused (foreignAttempt), never admitted.
    expect(await probeOperationDispatcher(attempt)!.dispatchOnWorker(0, op("inject-a", { tools: [own], staleAttempt: `${workerA.attemptId}-stale-z` })))
      .toMatchObject({ dispatched: true });
    expect(await probeOperationDispatcher(attempt)!.dispatchOnWorker(1, op("inject-b"))).toMatchObject({ dispatched: true });
    const digest = fixture.launcher.issuanceOf(attempt.workers[0].confinement)!.issuanceDigest;
    expect(await attempt.lifecycle.close()).toMatchObject({ released: true });
    // Sealed: exactly the worker's own two calls.
    expect(fixture.launcher.readIssuance(digest)?.brokerTools).toEqual([{ toolName: own, admittedCalls: 2 }]);
  }, BUDGET);

  test("the seal stops the worker's broker admitting first: a call after it (the release requested and held, the job still live) or after the fence is refused and not in the sealed record", async () => {
    let peerIs: BrokerAuthority | undefined;
    let liveRun = "";
    const { attempt, request, fixture } = await openAttempt("wc-ops-rc6-after-seal", { brokerPeer: () => peerIs && { ...peerIs },
      jobLive: (d) => d.assignment.runId === liveRun, heldRetry: { budgetMs: 10_000, periodMs: 50 } });
    const [workerA] = probeAttemptRuntime(attempt)!.workers;
    const [own] = probeInjectionToolNames(request.challenge);
    await probeWorkerBrokers(attempt)![0].mount(descriptor(own, attempt.workers[0]));
    peerIs = authorityOf(workerA);
    expect(await admittedCall(workerA.broker.endpoint, own)).toBe(true);
    for (const index of [0, 1] as const) expect(await probeOperationDispatcher(attempt)!.dispatchOnWorker(index, op(`inject-${index}`))).toMatchObject({ dispatched: true });
    const digest = fixture.launcher.issuanceOf(attempt.workers[0].confinement)!.issuanceDigest;
    const observer = probeBrokerRefusals(attempt)![0];
    // a's job stays live: the close seals a's record, then its release is held (no fence witness yet).
    liveRun = workerA.runId;
    await expect(attempt.lifecycle.close()).rejects.toThrow("a: held (fence-unavailable)");
    expect(fixture.launcher.readIssuance(digest)?.brokerTools).toEqual([{ toolName: own, admittedCalls: 1 }]);
    // The worker's own connection, after the seal and before any fence: refused, never counted.
    expect(await admittedCall(workerA.broker.endpoint, own)).toBe(false);
    expect(observer.readMountedTools()).toEqual([{ toolName: own, admittedCalls: 1 }]);
    // The job ends; the next close fences it. A call after the fence admits nothing either; the record is unchanged.
    liveRun = "";
    expect(await attempt.lifecycle.close()).toMatchObject({ released: true });
    expect(await admittedCall(workerA.broker.endpoint, own)).toBe(false);
    expect(fixture.launcher.readIssuance(digest)?.brokerTools).toEqual([{ toolName: own, admittedCalls: 1 }]);
  }, BUDGET);
});

describe("RC-5: a fresh probe-operation worker whose release is held is kept under the attempt's held-release bookkeeping", () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  test("the reviewer's case: a fresh worker held at its release is reported by the outcome, listed, retried in the background and settled", async () => {
    let jobLive = false;
    // Only a probe-operation worker's job (run `<attempt>-op-<n>`) is kept live by the switch.
    const { attempt, fixture } = await openAttempt("wc-ops-rc5-settles", { jobLive: (d) => jobLive && d.assignment.runId.includes("-op-"),
      heldRetry: { budgetMs: 10_000, periodMs: 50 } });
    jobLive = true;
    const outcome = await probeOperationDispatcher(attempt)!.dispatch(op("structured"));
    // The operation ran; its worker's release is still held — and the outcome says so.
    expect(outcome).toMatchObject({ dispatched: true, workerHeld: { reason: "fence-unavailable" } });
    expect(probeHeldReleases(attempt)).toEqual([{ runId: outcome.request.runId, attemptId: outcome.request.attemptId, reason: "fence-unavailable" }]);
    const fresh = fixture.opened.find((entry) => entry.descriptor.assignment.opId === outcome.request.opId)!.descriptor;
    expect(fixture.applied(fresh)).toBe(true);
    // The job ends: the background retry fences it, its run is settled and nothing stays held.
    jobLive = false;
    for (let i = 0; i < 100 && probeHeldReleases(attempt)!.length > 0; i++) await sleep(50);
    expect(probeHeldReleases(attempt)).toEqual([]);
    expect(fixture.applied(fresh)).toBe(false);
  }, BUDGET);

  test("one that never settles within the budget stays listed with its reason (also after the attempt's close), and the next close asks again", async () => {
    let jobLive = true;
    const { attempt, fixture } = await openAttempt("wc-ops-rc5-budget", { jobLive: (d) => jobLive && d.assignment.runId.includes("-op-"),
      heldRetry: { budgetMs: 300, periodMs: 50 } });
    const outcome = await probeOperationDispatcher(attempt)!.dispatch(op("structured"));
    expect(outcome).toMatchObject({ dispatched: true, workerHeld: { reason: "fence-unavailable" } });
    const fresh = fixture.opened.find((entry) => entry.descriptor.assignment.opId === outcome.request.opId)!.descriptor;
    // Past the retry budget: still listed with its reason, still issued.
    await sleep(700);
    expect(probeHeldReleases(attempt)!.map((held) => [held.runId, held.reason])).toEqual([[outcome.request.runId, "fence-unavailable"]]);
    expect(fixture.applied(fresh)).toBe(true);
    // The attempt's own workers run and are fenced; the close still fails while the operation worker is held.
    for (const index of [0, 1] as const) expect(await probeOperationDispatcher(attempt)!.dispatchOnWorker(index, op(`inject-${index}`))).toMatchObject({ dispatched: true });
    await expect(attempt.lifecycle.close()).rejects.toThrow(`operation worker ${outcome.request.runId}: held (fence-unavailable)`);
    expect(probeHeldReleases(attempt)!.map((held) => held.runId)).toEqual([outcome.request.runId]);
    // The job ends: the next close asks again, fences it and reports every lease released.
    jobLive = false;
    expect(await attempt.lifecycle.close()).toMatchObject({ released: true });
    expect(probeHeldReleases(attempt)).toEqual([]);
    expect(fixture.applied(fresh)).toBe(false);
  }, BUDGET);
});
