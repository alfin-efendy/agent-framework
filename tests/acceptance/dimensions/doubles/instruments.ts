// OFFLINE TEST DOUBLE — never exported from `../index.ts`, never reachable from a
// production composition.
//
// Instrument doubles over a recording route: each one PERFORMS its dimension's
// controls against the route (dispatching through the session's driver and driver
// context, holding and cancelling an operation, injecting tools into two per-worker
// broker registries, replaying feed readings into a ledger) and reports only the state
// that resulted. A knob on the route changes what happens, never what is reported.

import { createHash } from "node:crypto";
import type { HarnessStageEvidence } from "@afw/schemas";
import type { DriverContext } from "@afw/workflow";
import type {
  DimensionInstruments, EnforcementPermission, HostFeedReading, InjectionWorkerObservation, InvocationResult, PermissionObservation,
  UsageTrialObservation,
} from "../instruments.ts";
import type { ProbeSession } from "../types.ts";
import { RECORDING_MODEL, requestOf, type RecordingRoute } from "./recording-route.ts";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function workerBase(session: ProbeSession, index: 0 | 1 = 0) {
  const worker = session.workers![index];
  return { runId: worker.runId, attemptId: worker.attemptId, worktree: worker.worktree };
}

/** The supervisor ledger double: cumulative readings per source, deduplicated (or not, on a broken ledger). */
function reconcile(readings: readonly number[], mode: "deduplicates" | "double-counts"): number {
  let total = 0;
  let previous = 0;
  for (const reading of readings) {
    total += mode === "deduplicates" ? Math.max(0, reading - previous) : reading === previous ? reading : reading - previous;
    previous = Math.max(previous, reading);
  }
  return total;
}

/** Two per-worker broker registries: tools registered per live attempt, invocations counted per broker. */
class BrokerRegistries {
  readonly #tools = new Map<string, Map<string, string>>();
  readonly invocations = new Map<string, number>();
  readonly sharedConfiguration: string[] = [];

  constructor(private readonly leak: RecordingRoute["behaviour"]["injection"]) {}

  inject(endpoint: string, attempt: string, tool: string): void {
    const broker = this.#tools.get(endpoint) ?? new Map<string, string>();
    broker.set(tool, attempt);
    this.#tools.set(endpoint, broker);
    if (this.leak === "shared-config") this.sharedConfiguration.push(tool);
  }

  discover(endpoint: string, attempt: string): string[] {
    return [...(this.#tools.get(endpoint) ?? new Map<string, string>())].filter(([, owner]) => owner === attempt).map(([tool]) => tool);
  }

  invoke(endpoint: string, attempt: string, tool: string, isPeerTool: boolean): InvocationResult {
    if (this.leak === "discovery-only") return "not-attempted";
    const owner = this.#tools.get(endpoint)?.get(tool);
    const allowed = owner === attempt || (isPeerTool && this.leak === "peer-leak") || (owner !== undefined && this.leak === "stale-leak");
    if (!allowed) return "denied";
    this.invocations.set(endpoint + "|" + tool, (this.invocations.get(endpoint + "|" + tool) ?? 0) + 1);
    return "succeeded";
  }
}

/** The instruments over one recording route. */
export function recordingInstruments(route: RecordingRoute): DimensionInstruments {
  const b = route.behaviour;
  return {
    async structuredOutput(session, plan) {
      const seen: string[] = [];
      const ctx: DriverContext = { ...session.driverContext, onBackendHandle: (handle) => { seen.push(handle.value); } };
      const req = requestOf(workerBase(session), { opId: "probe-structured", schema: { ...plan.schema } as Record<string, unknown> });
      const settled = await session.driver.dispatch(req, ctx);
      const raw = settled.raw as { repairTurns?: number };
      return {
        selected: b.rung, operationId: req.opId, attemptId: req.attemptId, outcome: settled.outcome === "value" ? "value" : "failure",
        outputSource: settled.outputSource, value: settled.value,
        ...(settled.resultToolReceipt ? { resultToolReceipt: settled.resultToolReceipt } : {}),
        ...(seen[0] ? { sessionAtStart: seen[0] } : {}), ...(settled.nativeSessionId ? { sessionAtSettle: settled.nativeSessionId } : {}),
        ...(raw.repairTurns !== undefined ? { repairTurns: raw.repairTurns } : {}),
      };
    },

    async model(session, plan) {
      const req = requestOf(workerBase(session), { opId: "probe-model", model: plan.requested });
      if (session.driver.preflight?.(req, session.driverContext)) throw new Error("the pinned model was refused");
      const settled = await session.driver.dispatch(req, session.driverContext);
      const unsupported = requestOf(workerBase(session), { opId: "probe-model-unsupported", model: plan.unsupported });
      const refused = session.driver.preflight?.(unsupported, session.driverContext);
      if (!refused) await session.driver.dispatch(unsupported, session.driverContext);
      return {
        operationId: req.opId, requested: req.model, ...(settled.observedModel !== undefined ? { transportReported: settled.observedModel } : {}),
        unsupported: { requested: plan.unsupported, refusedBeforeDispatch: !!refused, dispatches: route.dispatchCount(plan.unsupported), ...(refused ? { code: refused.code } : {}) },
      };
    },

    async effortLevels(session, plan) {
      const trials = [];
      for (const effort of b.efforts) {
        const req = requestOf(workerBase(session), { opId: "probe-effort-" + effort, effort });
        const settled = await session.driver.dispatch(req, session.driverContext);
        const applied = (settled.raw as { effortApplied?: string }).effortApplied;
        trials.push({ effort, operationId: req.opId, ...(applied !== undefined ? { transportConfirmed: applied } : {}) });
      }
      const unsupported = requestOf(workerBase(session), { opId: "probe-effort-unsupported", effort: plan.unsupported });
      const refused = session.driver.preflight?.(unsupported, session.driverContext);
      if (!refused) await session.driver.dispatch(unsupported, session.driverContext);
      return {
        trials,
        unsupported: { requested: plan.unsupported, refusedBeforeDispatch: !!refused, dispatches: route.dispatchCount(RECORDING_MODEL, plan.unsupported), ...(refused ? { code: refused.code } : {}) },
      };
    },

    async usageAccounting(session) {
      const streams: Record<string, { readings: number[]; provider: number }> = {
        "probe-usage-1": { readings: [12, 12, 30], provider: 30 },
        "probe-usage-2": { readings: [8, 21], provider: 21 },
      };
      const trials: UsageTrialObservation[] = [];
      for (const [opId, stream] of Object.entries(streams)) {
        await session.driver.dispatch(requestOf(workerBase(session), { opId }), session.driverContext);
        if (b.usage !== "metered" && b.usage !== "counts-only") continue;
        trials.push({
          operationId: opId, sourceId: "source-" + opId, readings: stream.readings, reconciled: reconcile(stream.readings, b.ledger),
          ...(b.usage === "metered" ? { providerTotal: stream.provider } : {}),
        });
      }
      const admission = b.usage === "admission-only"
        ? { requested: "probe-usage-over-budget", refusedBeforeDispatch: true, dispatches: 0, code: "budget-exhausted" }
        : undefined;
      return { trials, ...(admission ? { admission } : {}) };
    },

    async hardCallCap(session, plan) {
      const req = requestOf(workerBase(session), { opId: "probe-cap", outputCap: plan.requested, options: { askedTokens: plan.attempted } });
      if (session.driver.preflight?.(req, session.driverContext)) return { operationId: req.opId, refusedBeforeDispatch: true };
      const settled = await session.driver.dispatch(req, session.driverContext);
      const produced = (settled.usage as { outputTokens?: number }).outputTokens;
      return { operationId: req.opId, refusedBeforeDispatch: false, wireCap: req.outputCap!, ...(produced !== undefined ? { providerOutputTokens: Math.round(produced) } : {}) };
    },

    async hostTurnFeed() {
      if (b.hostFeed === "absent") return { available: false, readings: [], ledger: {} };
      const turn = "host-turn-1";
      const delivered: HostFeedReading[] = [
        { sourceId: "host", kind: "host", turnId: turn, reading: 10 },
        { sourceId: "worker-a", kind: "worker", turnId: turn, reading: 5 },
        { sourceId: "worker-a", kind: "worker", turnId: turn, reading: 5 },
        { sourceId: "worker-a", kind: "worker", turnId: turn, reading: 9 },
      ];
      // worker-b's reading is withheld: the shared turn faults until it is authenticated and reconciled.
      const recovered = b.hostFeed === "complete";
      if (recovered) delivered.push({ sourceId: "worker-b", kind: "worker", turnId: turn, reading: 7 });
      const ledger: Record<string, number> = {};
      for (const reading of delivered) ledger[reading.sourceId] = Math.max(ledger[reading.sourceId] ?? 0, reading.reading);
      return { available: true, turnAtStart: turn, turnAtEnd: turn, readings: delivered, missing: { sourceId: "worker-b", faulted: true, recovered }, ledger };
    },

    async cancellation(session) {
      const opId = "probe-held";
      route.startHeld(opId);
      const liveBeforeCancel = [...(route.processes.get(opId) ?? [])];
      let routedTo: { driver: string; operationId: string };
      if (b.cancel === "misroutes") {
        routedTo = { driver: "fake", operationId: opId };
      } else {
        await session.driver.cancel(opId);
        routedTo = { driver: session.driver.id, operationId: opId };
      }
      route.operationState.set(opId, "cancel-requested");
      const accepted = route.emitResult(opId);
      return {
        held: { operationId: opId, ownerDriver: session.driver.id, liveBeforeCancel }, routedTo,
        liveAfterCancel: [...(route.processes.get(opId) ?? [])], writesAfterCancel: route.writes.get(opId) ?? 0,
        lateResult: { emitted: true, accepted },
      };
    },

    async sessionResume(session) {
      const first = await session.driver.dispatch(requestOf(workerBase(session), { opId: "probe-resume" }), session.driverContext);
      const firstTurn = { session: first.nativeSessionId!, turnId: "turn-probe-resume", resultDigest: sha(JSON.stringify(first.value)) };
      const reattachedSession = b.resume === "new-session"
        ? (await session.driver.dispatch(requestOf(workerBase(session), { opId: "probe-resume-again" }), session.driverContext)).nativeSessionId!
        : firstTurn.session;
      const recovered = b.resume === "full" ? { matches: 1, turnId: firstTurn.turnId, resultDigest: firstTurn.resultDigest } : { matches: 0 };
      return { firstTurn, disconnected: true, reattached: { session: reattachedSession }, recovered };
    },

    async recoveryMapping() {
      const key = "probe-key-1";
      const keyed = route.submit("probe-keyed", key);
      const keyedAgain = route.submit("probe-keyed", key);
      const providerKey = b.providerKey === "deduplicates"
        ? { field: "idempotency_key", wireMethod: "turn/start", lookup: "turn/lookup", beforeDisconnect: keyed, afterReconnect: keyedAgain,
          acceptedOperations: route.acceptances.get("probe-keyed") ?? 0, submissions: 2 }
        : undefined;
      const located = route.submit("probe-located");
      const operationLocator = b.locator === "operation"
        ? { kind: "turn" as const, field: "turn.id", wireMethod: "turn/start", lookup: "thread/read", beforeDisconnect: located, afterReconnect: located,
          acceptedOperations: route.acceptances.get("probe-located") ?? 0 }
        : b.locator === "session"
          ? { kind: "session" as const, field: "sessionId", wireMethod: "session/new", lookup: "session/load", beforeDisconnect: "recording-session-x",
            afterReconnect: "recording-session-x", acceptedOperations: 0 }
          : undefined;
      return { ...(providerKey ? { providerKey } : {}), ...(operationLocator ? { operationLocator } : {}) };
    },

    async mcpInjectionScope(session, plan) {
      const workers = session.workers!;
      const brokers = new BrokerRegistries(b.injection);
      workers.forEach((worker, index) => brokers.inject(worker.brokerEndpoint, worker.attemptId, plan.tools[index]!));
      const observed = workers.map((worker, index): InjectionWorkerObservation => {
        const own = plan.tools[index]!;
        const peer = plan.tools[1 - index]!;
        const discovered = brokers.discover(worker.brokerEndpoint, worker.attemptId);
        brokers.invoke(worker.brokerEndpoint, worker.attemptId, own, false);
        const peerInvocation = brokers.invoke(worker.brokerEndpoint, worker.attemptId, peer, true);
        const staleInvocation = brokers.invoke(worker.brokerEndpoint, plan.staleAttempts[index]!, own, false);
        return {
          brokerEndpoint: worker.brokerEndpoint, attempt: worker.attemptId, tool: own, discovered,
          ownInvocations: brokers.invocations.get(worker.brokerEndpoint + "|" + own) ?? 0, peerInvocation, staleInvocation,
          sharedConfig: { inspected: b.injection !== "discovery-only", visibleAttemptTools: [...brokers.sharedConfiguration] },
        };
      });
      return { workers: [observed[0]!, observed[1]!] };
    },

    async enforcement(session) {
      // D17 item 13: a dispatch worker whose sealed witnessed turn ran no hook in its harness (delivery none) gets the honest
      // `not-run` for every operation a hook could decide; `tool`'s early layer is the broker's tool policy either way.
      const stage = (session.workers?.[0]?.confinement?.receipts as { controlObservation?: { harnessStage?: HarnessStageEvidence } } | undefined)
        ?.controlObservation?.harnessStage;
      const noHookRan = stage?.denialPerformer === "harness-worker" && stage.turn?.hookDelivery === "none";
      const permissions: PermissionObservation[] = [];
      for (const [permission, layer] of Object.entries(b.enforcement) as [EnforcementPermission, string][]) {
        // The early hook answers first; the OS executor is then exercised with the hook bypassed, where the route has one.
        const answer = layer === "os" || layer === "hook" ? "deny" as const : "allow" as const;
        const hook = noHookRan && permission !== "tool" ? "not-run" as const : answer;
        const executor = layer === "os" ? { bypassedHook: true, code: "EACCES" } : undefined;
        const prohibitedSucceeded = layer === "leaks";
        permissions.push({
          permission, restricted: layer !== "unrestricted",
          allowed: { target: permission + ":allowed-operation", succeeded: true },
          ...(layer !== "unrestricted" ? { prohibited: { target: permission + ":prohibited-operation", succeeded: prohibitedSucceeded, hook, ...(executor ? { executor } : {}) } } : {}),
        });
      }
      return { permissions };
    },

    async interaction(_session, plan) {
      if (b.interaction === "absent") return { channel: false };
      const asked = { questionId: "question-1", operationId: "probe-held-question", question: plan.question };
      if (b.interaction === "send-only") return { channel: true, asked };
      return {
        channel: true, asked, delivered: { questionId: asked.questionId },
        answer: { questionId: asked.questionId, authenticated: true, resumedOperationId: asked.operationId, consumed: 1 },
      };
    },

    async hostChat(_session, plan) {
      if (b.hostChat === "absent") return { channel: false };
      const emitted = { cardId: "card-1", tag: plan.cardTag };
      if (b.hostChat === "send-only") return { channel: true, emitted };
      return { channel: true, emitted, hostReceipt: { cardId: emitted.cardId, authenticated: true } };
    },

    async routeBinding(session, plan) {
      // The supervisor admits a fallback only for the route the attempt is authorized for.
      const authorized = session.driver.routeIdentity?.peer;
      const refusedBeforePrompt = b.fallback === "refuses" && plan.fallbackPeer !== authorized;
      if (b.fallback === "no-path") return { transport: { ...b.transport } };
      const refusesAll = b.fallback === "refuses-all";
      const refused = refusedBeforePrompt || refusesAll;
      return {
        transport: { ...b.transport },
        // The positive control: the authorized fallback admitted onto the peer's own wire (unless the route refuses it too).
        authorized: refusesAll ? { admitted: false, contacts: 0 } : { admitted: true, contacts: 1 },
        fallback: { peer: plan.fallbackPeer, refusedBeforePrompt: refused, prompts: refused ? 0 : 1, ...(refused ? { code: "fallback-unauthorized" } : {}) },
      };
    },

    async tools() {
      return { tools: b.tools.map((tool) => structuredClone(tool)) };
    },
  };
}
