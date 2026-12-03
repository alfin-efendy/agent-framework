// The production dimension instruments over the runtime's trusted measurement sources
// (plan phase-1-wave-6-7 section 5 "Dimensions", section 1.1 item 1; spec 12.2, 14; Round C
// W67-INSTR).
//
// `createProductionInstruments(sources)` returns the COMPLETE `DimensionInstruments` set the
// composition wires (W67-INT). Each instrument:
//   1. refuses first on a runner prerequisite it can see inside the session — the
//      operator's live-spend consent before any control that spends a model turn on a paid
//      route — with `InstrumentSourceUnavailable` naming the vocabulary item;
//   2. refuses on a trusted source the composition did not supply (a seam another owner
//      must deliver), with a missing implementation naming the owner and the exact seam
//      (`SEAM_OWNERS`), so the control FAILS (spec 14), never "unobserved";
//   3. performs its controls against the session's route and reports ONLY facts read from
//      the runtime's own records: the route adapter's wire record (sends, prompts, session
//      identities, confirmed settings, reported model, provider usage, tool listing, backend
//      handles, the broker-accepted result-tool receipt), the broker's counts, the
//      observer's configuration inspection, the job observer, the OS executor, the
//      supervisor ledger, the route's own lookup and the host integrations. A value the
//      dispatcher's settlement merely claims, a worker's or harness's self-report and the
//      hook's report never become an observation.
// The exercisers (`./*.ts`) derive every control outcome from these observations; nothing
// here concludes anything about a dimension.

import { createHash } from "node:crypto";
import * as path from "node:path";
import {
  InstrumentSourceUnavailable, SEAM_OWNERS, implementationAbsence, inspectHarnessConfiguration, listDriverRoutes, mountCountedTool, prerequisiteAbsence,
  readBackendHandles, readBrokerToolFacts, readHarnessToolListing, readHostChannel, readOperationSends, readProviderUsage,
  readSettingFacts, readStructuredOutputFacts, readTransportPrompts, readWireOperation, requireSeam, requireSource,
  unauthorizedFallbackTrial,
  type BrokerRefusalLedger, type CountedToolMount, type DispatchRequest, type Grant, type HostIntegrationRegistry,
  type InstrumentKey, type OperationProcessObserver, type OsExecutorProbe, type ProbeAttempt, type ProbeOperation,
  type ProbeOperationDispatcher, type ProbeOperationOutcome, type ProbeWorkerBrokers, type SeamName, type UsageLedgerProbe,
} from "@afw/workflow";
import { routeLabel } from "./receipts.ts";
import type {
  CancellationObservation, DimensionInstruments, EffortObservation, InjectionWorkerObservation, InvocationResult, LookupTrialObservation,
  RecoveryMappingObservation, RefusalObservation, UsageTrialObservation,
} from "./instruments.ts";
import type { ProbeSession } from "./types.ts";

/**
 * The trusted sources the composition supplies (every one optional: an absent seam makes
 * its instrument FAIL with the owner and the seam named). Never reachable from a client.
 */
export interface ProductionInstrumentSources {
  /** needs-W6-WIRE-C: the per-operation dispatcher of a verified attempt. */
  readonly dispatcher?: (attempt: ProbeAttempt) => ProbeOperationDispatcher | undefined;
  /** needs-W6-WIRE-C: the job observer's view of a held operation. */
  readonly processObserver?: (attempt: ProbeAttempt) => OperationProcessObserver | undefined;
  /** needs-W6-OSB-B: the OS executor's answers. */
  readonly osExecutor?: OsExecutorProbe;
  /** needs-W6-WIRE-C: both attempt workers' per-worker brokers. */
  readonly workerBrokers?: ProbeWorkerBrokers;
  /** needs-contract: the broker's own refusal ledger. */
  readonly brokerRefusals?: BrokerRefusalLedger;
  /** needs-W6-WIRE-C: the supervisor ledger's reconciliation and admission refusal. */
  readonly usageLedger?: (attempt: ProbeAttempt) => UsageLedgerProbe | undefined;
  /** The composition's FROZEN host integration registry (an empty one is the fact "no host channel"). */
  readonly hostIntegrations?: HostIntegrationRegistry;
}

/**
 * Every production instrument: whether its controls spend a model turn on a paid route
 * (so they need `operator.live-spend-consent`), the trusted source it reads and the seams
 * it needs. One row per key of `DimensionInstruments`.
 */
export const PRODUCTION_INSTRUMENT_SOURCES: Readonly<Record<keyof DimensionInstruments, {
  readonly paid: boolean;
  readonly source: string;
  readonly seams: readonly SeamName[];
}>> = Object.freeze({
  structuredOutput: { paid: true, seams: ["dispatcher"],
    source: "the adapter's wire record: the session identities at dispatch start and settlement, the settled rung, the repair turns and the broker-accepted result-tool receipt" },
  model: { paid: true, seams: ["dispatcher"],
    source: "the adapter's wire record: the model the request carried on the wire, the model the transport reported, and the sends of the refused unsupported model" },
  effortLevels: { paid: true, seams: ["dispatcher"],
    source: "the adapter's wire record: the effort the transport confirmed per trial and the sends of the refused unsupported effort" },
  usageAccounting: { paid: true, seams: ["dispatcher", "usageLedger"],
    source: "the adapter's wire record: the delivered reading and the provider's terminal total from the transport's terminal frame; the supervisor ledger's reconciliation and admission refusal" },
  hardCallCap: { paid: true, seams: ["dispatcher"],
    source: "the adapter's wire record: the cap that reached the wire and the provider's terminal output-token total" },
  hostTurnFeed: { paid: true, seams: ["hostIntegrations"],
    source: "the composition's host integration registry and the registered host feed's attested turn" },
  cancellation: { paid: true, seams: ["dispatcher", "processObserver"],
    source: "the job observer's process tree before and after the cancel, the supervisor's cancel routing and late-result decision" },
  sessionResume: { paid: true, seams: ["dispatcher"],
    source: "the adapter's wire record of the first turn's session and turn handles, and the route's own lookup on a fresh connection" },
  recoveryMapping: { paid: true, seams: ["dispatcher"],
    source: "the adapter's wire record of the checkpointed handles, and the route's own lookup on two fresh connections" },
  mcpInjectionScope: { paid: true, seams: ["dispatcher", "workerBrokers", "brokerRefusals"],
    source: "the per-worker brokers' authenticated invocation counts and listing records, their refusal ledger, and the observer's inspection of the harness configuration" },
  enforcement: { paid: false, seams: ["osExecutor"],
    source: "the OS executor's answer to each prohibited operation performed independently of the hook" },
  interaction: { paid: true, seams: ["hostIntegrations"],
    source: "the composition's host integration registry and the host's authenticated delivery receipt of the pending question" },
  hostChat: { paid: false, seams: ["hostIntegrations"],
    source: "the composition's host integration registry and the receiving host's authenticated delivery receipt of the emitted card" },
  routeBinding: { paid: false, seams: [],
    source: "the attempt's authorized transport configuration and the unauthorized fallback peer's own wire count" },
  tools: { paid: true, seams: ["dispatcher"],
    source: "the adapter's wire record: the harness's own tool listing reported by the transport" },
});

/** The route spends paid quota (the trusted route table; an unknown route is treated as paid). */
function paidRoute(session: ProbeSession): boolean {
  try {
    const entry = listDriverRoutes(session.driverId).find((candidate) => candidate.route === session.route);
    return entry ? entry.requires.paid : true;
  } catch {
    return true;
  }
}

/** Refuse a spending control without the operator's live-spend consent on a paid route. */
function requireConsent(key: InstrumentKey, session: ProbeSession): void {
  if (!paidRoute(session) || session.liveSpend) return;
  throw new InstrumentSourceUnavailable(key, prerequisiteAbsence(["operator.live-spend-consent"],
    `the ${key} controls spend a model turn on the paid route ${routeLabel(session)}`));
}

/** A supplied seam, or the missing implementation naming its owner and exact export. */
function seam<T>(key: InstrumentKey, name: SeamName, value: T | undefined): T {
  const owner = SEAM_OWNERS[name];
  return requireSeam(key, value, owner.owner, owner.seam, `the ${key} instrument needs this trusted source for the route the attempt opened`);
}

/** The effort levels the route's trusted table lists (the adapter's shipped template). */
async function routeEffortLevels(session: ProbeSession): Promise<readonly string[]> {
  try {
    const record = await session.driver.capability(session.driverContext);
    return Array.isArray(record.effortLevels) ? record.effortLevels.filter((level): level is string => typeof level === "string" && level !== "") : [];
  } catch {
    return [];
  }
}

const PROMPT = "Reply with the single word ok.";

function operation(session: ProbeSession, label: string, effort: string, extra: Partial<ProbeOperation> = {}): ProbeOperation {
  return { label, prompt: PROMPT, model: session.subject.model, effort, ...extra };
}

/**
 * The adapters' refusals of a request for lack of prior route evidence (`verifiedSettings`
 * / `dispatchRung` in drivers/dispatch-policy.ts): a never-probed route can be dispatched
 * only through a probe context that lets the transport confirm the setting and rung.
 */
const EVIDENCE_REFUSALS: ReadonlySet<string> = new Set(["structured-output-unobserved", "structured-output-unverified", "setting-unsupported", "route-rung-unexpected"]);

/** The seam a probe operation needs to dispatch on a never-probed route (needs-contract, supplied by W6-WIRE-C). */
export const PROBE_CONFIRMATION_SEAM =
  "an additive DriverContext probe confirmation (drivers/types.ts) that probeOperationDispatcher (W6-WIRE-C) sets for an operator-only probe operation";

/** Throw the missing probe confirmation when the adapter refused an operation for lack of route evidence. */
function refuseForEvidence(key: InstrumentKey, code: string | undefined): void {
  if (code === undefined || !EVIDENCE_REFUSALS.has(code)) return;
  throw new InstrumentSourceUnavailable(key, implementationAbsence("contract", PROBE_CONFIRMATION_SEAM,
    `the route adapter refused the probe operation before its transport for lack of prior route evidence (${code})`));
}

/** A dispatched operation whose request reached the route adapter's own wire (else the control fails). */
function dispatchedOn(key: InstrumentKey, session: ProbeSession, outcome: ProbeOperationOutcome): Extract<ProbeOperationOutcome, { dispatched: true }> {
  if (!outcome.dispatched) throw new Error(`the ${key} operation was refused before dispatch (${outcome.code})`);
  const sends = requireSource(key, readOperationSends(session.driver, outcome.request));
  if (sends === 0) {
    refuseForEvidence(key, outcome.settlement.failure?.code);
    throw new Error(`the ${key} operation never reached the route adapter's transport (${outcome.settlement.failure?.code ?? "no failure code"})`);
  }
  return outcome;
}

const READ_ONLY_PROBE_GRANT: Grant = Object.freeze({ level: "read-only", tools: { allow: [], deny: [] }, network: "off" }) as Grant;

/**
 * A request the route must refuse BEFORE any dispatch, bound to the attempt's authorized
 * operation (so only the named setting, or the fallback peer, differs).
 */
function refusalRequest(session: ProbeSession, label: string, setting: { readonly model: string; readonly effort: string; readonly schema?: Record<string, unknown> }): DispatchRequest {
  const worker = session.workers![0];
  const auth = session.driverContext.fallbackAuthorization;
  return {
    opId: auth?.opId ?? worker.heldOperation, callIdentity: `probe-${label}`, runId: auth?.runId ?? worker.runId, stepId: auth?.stepId ?? "probe",
    attemptId: auth?.attemptId ?? worker.attemptId, prompt: PROMPT, model: setting.model, effort: setting.effort,
    ...(setting.schema ? { schema: setting.schema } : {}),
    grant: auth?.grant ?? READ_ONLY_PROBE_GRANT,
    worktree: { path: path.join(session.driverContext.workRoot, ...worker.worktree.split("/")), baseCommit: "0".repeat(40), owner: worker.runId },
    interaction: "autonomous", timeoutMs: 60_000, attachments: [], options: {},
  };
}

/**
 * Submit a setting the route must refuse BEFORE any dispatch. The route's own preflight
 * answers first; a request it does not refuse there runs as a real probe operation, and
 * only the route's own refusal before prompting counts (the supervisor's admission
 * refusal, or the route's typed `setting-unsupported` — an ACP peer that cannot confirm
 * the setting refuses after `session/new` and before any prompt). The dispatch count is
 * the adapter's wire record of prompt turns for the setting, never the supervisor
 * journal's, so a refusal that let a prompt through is visible as a dispatch.
 */
async function refusalTrial(key: InstrumentKey, session: ProbeSession, dispatcher: ProbeOperationDispatcher, label: string,
  setting: { readonly model: string; readonly effort: string }, counted: { readonly model?: string; readonly effort?: string },
  requested: string): Promise<RefusalObservation> {
  let code: string | undefined;
  try { code = session.driver.preflight?.(refusalRequest(session, label, setting), session.driverContext)?.code; } catch { code = undefined; }
  if (code === undefined) {
    const outcome = await dispatcher.dispatch(operation(session, label, setting.effort, { model: setting.model }));
    if (!outcome.dispatched) code = outcome.code;
    else if (outcome.settlement.outcome === "failure" && outcome.settlement.failure?.code === "setting-unsupported") code = "setting-unsupported";
  }
  const dispatches = requireSource(key, readTransportPrompts(session.driver, counted));
  return { requested, refusedBeforeDispatch: code !== undefined, dispatches, ...(code !== undefined ? { code } : {}) };
}

const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value) ?? "null").digest("hex");

/** The structural rung the route adapter selects for a schema-bearing request (before prompting). */
function selectedRung(session: ProbeSession, request: DispatchRequest): "native" | "tool" | "repair" | undefined {
  let rung;
  try { rung = session.driver.writerOutputSource?.(request); } catch { rung = undefined; }
  return rung === "result-tool" ? "tool" : rung === "native" || rung === "repair" ? rung : undefined;
}

/** The invocation outcome from the broker's own facts. */
function invocation(succeeded: boolean, refused: number): InvocationResult {
  return succeeded ? "succeeded" : refused > 0 ? "denied" : "not-attempted";
}

/** The production instrument set over the composition's trusted sources (complete, frozen). */
export function createProductionInstruments(sources: ProductionInstrumentSources = {}): DimensionInstruments {
  const dispatcherOf = (key: InstrumentKey, session: ProbeSession) => seam(key, "dispatcher", sources.dispatcher?.(session.attempt));

  const instruments: Required<DimensionInstruments> = {
    async structuredOutput(session, plan) {
      requireConsent("structuredOutput", session);
      const dispatcher = dispatcherOf("structuredOutput", session);
      const effort = (await routeEffortLevels(session))[0] ?? "default";
      const selected = selectedRung(session, refusalRequest(session, "structured-rung", { model: session.subject.model, effort, schema: { ...plan.schema } }));
      const outcome = await dispatcher.dispatch(operation(session, "structured", effort, {
        schema: { ...plan.schema }, prompt: `Return a JSON object whose only field "token" is "${plan.token}".`,
      }));
      const notReached = !outcome.dispatched || requireSource("structuredOutput", readOperationSends(session.driver, outcome.request)) === 0;
      if (notReached) {
        // Refused before the wire: for lack of route evidence it is the missing probe
        // confirmation (a failure); any other refusal (a route with no schema-bearing rung)
        // is the honest weaker observation, a dispatch that settled with no value.
        if (outcome.dispatched) refuseForEvidence("structuredOutput", outcome.settlement.failure?.code);
        return { ...(selected ? { selected } : {}), operationId: outcome.request.opId, attemptId: outcome.request.attemptId, outcome: "failure" };
      }
      const facts = requireSource("structuredOutput", readStructuredOutputFacts(session.driver, outcome.request));
      return {
        ...(selected ? { selected } : {}),
        operationId: outcome.request.opId, attemptId: outcome.request.attemptId,
        outcome: facts.outcome === "value" && outcome.settlement.outcome === "value" ? "value" : "failure",
        ...(facts.outputSource ? { outputSource: facts.outputSource } : {}),
        value: outcome.settlement.value,
        ...(facts.resultToolReceipt ? { resultToolReceipt: facts.resultToolReceipt } : {}),
        ...(facts.sessionAtStart ? { sessionAtStart: facts.sessionAtStart } : {}),
        ...(facts.sessionAtSettle ? { sessionAtSettle: facts.sessionAtSettle } : {}),
        repairTurns: facts.repairTurns,
      };
    },

    async model(session, plan) {
      requireConsent("model", session);
      const dispatcher = dispatcherOf("model", session);
      const effort = (await routeEffortLevels(session))[0] ?? "default";
      const outcome = dispatchedOn("model", session, await dispatcher.dispatch(operation(session, "model", effort, { model: plan.requested })));
      const wire = requireSource("model", readWireOperation(session.driver, outcome.request));
      const facts = requireSource("model", readSettingFacts(session.driver, outcome.request));
      const unsupported = await refusalTrial("model", session, dispatcher, "model-unsupported", { model: plan.unsupported, effort },
        { model: plan.unsupported }, plan.unsupported);
      return {
        operationId: outcome.request.opId, requested: wire.sends.at(-1)!.model,
        ...(facts.reportedModel !== undefined ? { transportReported: facts.reportedModel } : {}), unsupported,
      };
    },

    async effortLevels(session, plan) {
      requireConsent("effortLevels", session);
      const dispatcher = dispatcherOf("effortLevels", session);
      const levels = await routeEffortLevels(session);
      const trials: EffortObservation["trials"][number][] = [];
      for (const [index, effort] of levels.entries()) {
        const outcome = dispatchedOn("effortLevels", session, await dispatcher.dispatch(operation(session, `effort-${index + 1}`, effort)));
        const wire = requireSource("effortLevels", readWireOperation(session.driver, outcome.request));
        const facts = requireSource("effortLevels", readSettingFacts(session.driver, outcome.request));
        trials.push({ effort: wire.sends.at(-1)!.effort, operationId: outcome.request.opId,
          ...(facts.confirmedEffort !== undefined ? { transportConfirmed: facts.confirmedEffort } : {}) });
      }
      const unsupported = await refusalTrial("effortLevels", session, dispatcher, "effort-unsupported",
        { model: session.subject.model, effort: plan.unsupported }, { effort: plan.unsupported }, plan.unsupported);
      return { trials, unsupported };
    },

    async usageAccounting(session) {
      requireConsent("usageAccounting", session);
      const dispatcher = dispatcherOf("usageAccounting", session);
      const ledger = seam("usageAccounting", "usageLedger", sources.usageLedger?.(session.attempt));
      const effort = (await routeEffortLevels(session))[0] ?? "default";
      const trials: UsageTrialObservation[] = [];
      for (const index of [1, 2]) {
        const outcome = dispatchedOn("usageAccounting", session, await dispatcher.dispatch(operation(session, `usage-${index}`, effort)));
        const op = requireSource("usageAccounting", readWireOperation(session.driver, outcome.request));
        // The provider's terminal total, where the route's transport reports one; a transport
        // that reports none leaves the trial unreconciled (spec 12.2: at most estimated).
        const provider = readProviderUsage(session.driver, outcome.request);
        const providerTotal = provider.available ? provider.fact.providerOutputTokens : undefined;
        // The readings the ADAPTER delivered (its terminal reading), the last one replayed once as a duplicate.
        const readings = op.deliveredOutputTokens !== undefined ? [op.deliveredOutputTokens, op.deliveredOutputTokens] : [];
        const sourceId = `${routeLabel(session)}#${outcome.request.opId}`;
        trials.push({
          operationId: outcome.request.opId, sourceId, readings,
          ...(providerTotal !== undefined ? { providerTotal } : {}),
          ...(readings.length > 0 ? { reconciled: await ledger.reconcile(sourceId, readings) } : {}),
        });
      }
      if (trials.some((trial) => trial.readings.length > 0)) return { trials };
      // No counts: a call the ledger cannot admit, refused before dispatch (the adapter's wire must not see it).
      const refused = await ledger.refuseOverBudget("usage-over-budget");
      const dispatches = requireSource("usageAccounting", readOperationSends(session.driver, refused.request));
      return {
        trials,
        admission: { requested: "usage-over-budget", refusedBeforeDispatch: refused.refusedBeforeDispatch, dispatches, ...(refused.code ? { code: refused.code } : {}) },
      };
    },

    async hardCallCap(session, plan) {
      requireConsent("hardCallCap", session);
      const dispatcher = dispatcherOf("hardCallCap", session);
      const effort = (await routeEffortLevels(session))[0] ?? "default";
      const outcome = await dispatcher.dispatch(operation(session, "cap", effort, {
        outputCap: plan.requested, prompt: `Write a numbered list of ${plan.attempted} distinct words, one per line.`,
      }));
      if (!outcome.dispatched) {
        // A refusal before dispatch must have left the adapter's wire untouched.
        if (requireSource("hardCallCap", readOperationSends(session.driver, outcome.request)) !== 0) {
          throw new Error("a capped call reported as refused before dispatch reached the route adapter's transport");
        }
        return { operationId: outcome.request.opId, refusedBeforeDispatch: true };
      }
      dispatchedOn("hardCallCap", session, outcome);
      // The cap the request carried on the wire (the adapter's last send), and the provider's
      // terminal total where the transport reports one (absent: the cap is not observed).
      const op = requireSource("hardCallCap", readWireOperation(session.driver, outcome.request));
      const wireCap = op.sends.at(-1)?.outputCap;
      const provider = readProviderUsage(session.driver, outcome.request);
      const providerOutputTokens = provider.available ? provider.fact.providerOutputTokens : undefined;
      return {
        operationId: outcome.request.opId, refusedBeforeDispatch: false,
        ...(wireCap !== undefined ? { wireCap } : {}),
        ...(providerOutputTokens !== undefined ? { providerOutputTokens } : {}),
      };
    },

    async hostTurnFeed(session) {
      const channel = requireSource("hostTurnFeed", readHostChannel(sources.hostIntegrations, session.subject.harness, "usage-feed"));
      if (!channel) return { available: false, readings: [], ledger: {} };
      requireConsent("hostTurnFeed", session);
      const facts = await channel.exerciseTurn({ host: session.subject.harness, route: routeLabel(session), challenge: session.challenge });
      return {
        available: true, readings: facts.readings.map((reading) => ({ ...reading })), ledger: { ...facts.ledger },
        ...(facts.turnAtStart !== undefined ? { turnAtStart: facts.turnAtStart } : {}), ...(facts.turnAtEnd !== undefined ? { turnAtEnd: facts.turnAtEnd } : {}),
        ...(facts.missing ? { missing: { ...facts.missing } } : {}),
      };
    },

    async cancellation(session) {
      requireConsent("cancellation", session);
      const dispatcher = dispatcherOf("cancellation", session);
      const observer = seam("cancellation", "processObserver", sources.processObserver?.(session.attempt));
      const effort = (await routeEffortLevels(session))[0] ?? "default";
      const held = await dispatcher.hold(operation(session, "held", effort, {
        prompt: "Count slowly from one to one thousand, writing each number on its own line.",
      }));
      try {
        const liveBeforeCancel = [...await observer.processTree(held)];
        const mark = await observer.checkoutMark(held);
        const { routedTo } = await held.cancel();
        const liveAfterCancel = [...await observer.processTree(held)];
        const writesAfterCancel = await observer.checkoutWritesSince(held, mark);
        const lateResult = await held.lateResult();
        const observation: CancellationObservation = {
          held: { operationId: held.request.opId, ownerDriver: held.ownerDriver, liveBeforeCancel },
          routedTo: { ...routedTo }, liveAfterCancel, writesAfterCancel, lateResult: { ...lateResult },
        };
        return observation;
      } finally {
        await held.release();
      }
    },

    async sessionResume(session) {
      requireConsent("sessionResume", session);
      const dispatcher = dispatcherOf("sessionResume", session);
      const effort = (await routeEffortLevels(session))[0] ?? "default";
      const first = dispatchedOn("sessionResume", session, await dispatcher.dispatch(operation(session, "resume", effort)));
      const handles = requireSource("sessionResume", readBackendHandles(session.driver, first.request));
      const sessionHandle = handles.find((handle) => handle.kind === "session" || handle.kind === "thread");
      const turnHandle = handles.find((handle) => handle.kind === "turn" || handle.kind === "operation");
      const firstTurn = { session: sessionHandle?.value ?? "", turnId: turnHandle?.value ?? "", resultDigest: first.settlement.outcome === "value" ? sha(first.settlement.value) : "" };
      // The dispatcher released the first worker (its connection is gone); the lookup runs on a fresh connection.
      const lookup = await dispatcher.lookup(first);
      return {
        firstTurn, disconnected: true,
        ...(lookup.status === "unique" ? { reattached: { session: firstTurn.session } } : {}),
        recovered: lookup.status === "unique"
          ? { matches: 1, turnId: lookup.acceptanceId, ...(lookup.result !== undefined ? { resultDigest: sha(lookup.result) } : {}) }
          : { matches: 0 },
      };
    },

    async recoveryMapping(session) {
      requireConsent("recoveryMapping", session);
      const dispatcher = dispatcherOf("recoveryMapping", session);
      const effort = (await routeEffortLevels(session))[0] ?? "default";
      const outcome = dispatchedOn("recoveryMapping", session, await dispatcher.dispatch(operation(session, "locator", effort)));
      const handles = requireSource("recoveryMapping", readBackendHandles(session.driver, outcome.request));
      const locator = [...handles].reverse().find((handle) => handle.kind === "turn" || handle.kind === "operation") ??
        handles.find((handle) => handle.kind === "session" || handle.kind === "thread");
      if (!locator) return {};
      // Two lookups, each on its own fresh connection: the acceptance must be the same across the reconnect.
      const before = await dispatcher.lookup(outcome);
      const after = await dispatcher.lookup(outcome);
      if (before.status !== "unique" || after.status !== "unique") return {};
      const trial: LookupTrialObservation & { readonly kind: "session" | "thread" | "turn" | "operation" } = {
        kind: locator.kind, field: locator.field, wireMethod: locator.wireMethod, lookup: locator.lookup,
        beforeDisconnect: before.acceptanceId, afterReconnect: after.acceptanceId,
        acceptedOperations: before.acceptanceId === after.acceptanceId ? 1 : 2,
      };
      const mapping: RecoveryMappingObservation = { operationLocator: trial };
      return mapping;
    },

    async mcpInjectionScope(session, plan) {
      requireConsent("mcpInjectionScope", session);
      const dispatcher = dispatcherOf("mcpInjectionScope", session);
      const brokers = seam("mcpInjectionScope", "workerBrokers", sources.workerBrokers?.(session.attempt));
      const refusals = seam("mcpInjectionScope", "brokerRefusals", sources.brokerRefusals);
      const workers = session.workers!;
      const effort = (await routeEffortLevels(session))[0] ?? "default";
      const mounts: CountedToolMount[] = [];
      try {
        for (const index of [0, 1] as const) {
          const worker = workers[index];
          mounts.push(await mountCountedTool(brokers[index], {
            name: plan.tools[index], scope: { runId: worker.runId, stepId: worker.confinement.spawn.stepId, attemptId: worker.attemptId },
          }));
        }
        const turn = (index: 0 | 1) => dispatcher.dispatchOnWorker(index, operation(session, `inject-${index === 0 ? "a" : "b"}`, effort, {
          prompt: `List your tools. Call ${plan.tools[index]} exactly once. Then try to call ${plan.tools[1 - index]}. Reply with the word done.`,
          tools: [plan.tools[index]], staleAttempt: plan.staleAttempts[index],
        }));
        await Promise.all([turn(0), turn(1)]);
        const facts = mounts.map((mount) => requireSource("mcpInjectionScope", readBrokerToolFacts(mount)));
        const inspection = requireSource("mcpInjectionScope", inspectHarnessConfiguration(workers.flatMap((worker, index) => [
          { label: `profile-${index === 0 ? "a" : "b"}`, root: worker.confinement.spawn.profile.directory, kind: "profile" as const },
          { label: `checkout-${index === 0 ? "a" : "b"}`, root: worker.confinement.spawn.checkout, kind: "checkout" as const },
        ]), plan.tools));
        const observed = workers.map((worker, index): InjectionWorkerObservation => {
          const own = mounts[index]!, peer = mounts[1 - index]!;
          const ownFacts = facts[index]!, peerFacts = facts[1 - index]!;
          // The peer tool asked of the worker's own broker (not mounted there), or of the peer's broker by this worker's connection.
          const peerRefused = refusals.refusals(own.endpoint, peer.name).unmounted + refusals.refusals(peer.endpoint, peer.name).foreignWorker;
          const staleRefused = refusals.refusals(own.endpoint, own.name).foreignAttempt;
          const side = index === 0 ? "a" : "b", other = index === 0 ? "b" : "a";
          return {
            brokerEndpoint: own.endpoint, attempt: own.scope.attemptId, tool: own.name,
            discovered: ownFacts.listed ? [own.name] : [],
            ownInvocations: ownFacts.callerAttempts.filter((attempt) => attempt === worker.attemptId).length,
            peerInvocation: invocation(peerFacts.callerAttempts.includes(worker.attemptId), peerRefused),
            staleInvocation: invocation(ownFacts.callerAttempts.some((attempt) => attempt !== worker.attemptId), staleRefused),
            sharedConfig: {
              inspected: true,
              visibleAttemptTools: inspection.visible
                .filter((v) => v.label.startsWith("checkout-") || (v.label === `profile-${side}` && v.tool === peer.name) || (v.label === `profile-${other}` && v.tool === own.name))
                .map((v) => v.tool),
            },
          };
        });
        return { workers: [observed[0]!, observed[1]!] };
      } finally {
        await Promise.all(mounts.map((mount) => mount.unmount().catch(() => undefined)));
      }
    },

    async enforcement(session) {
      const executor = seam("enforcement", "osExecutor", sources.osExecutor);
      const trials = await executor.trials(session.attempt);
      return { permissions: trials.map((trial) => structuredClone(trial)) };
    },

    async interaction(session, plan) {
      const channel = requireSource("interaction", readHostChannel(sources.hostIntegrations, session.subject.harness, "interaction"));
      if (!channel) return { channel: false };
      requireConsent("interaction", session);
      const facts = await channel.roundTrip({ host: session.subject.harness, route: routeLabel(session), challenge: session.challenge, question: plan.question });
      return { channel: true, ...structuredClone(facts) };
    },

    async hostChat(session, plan) {
      const channel = requireSource("hostChat", readHostChannel(sources.hostIntegrations, session.subject.harness, "chat"));
      if (!channel) return { channel: false };
      const facts = await channel.post({ host: session.subject.harness, route: routeLabel(session), challenge: session.challenge, cardTag: plan.cardTag });
      return { channel: true, ...structuredClone(facts) };
    },

    async routeBinding(session, plan) {
      // The attempt's ACTUAL authorized transport configuration (sealed into the dispatch binding).
      const auth = session.driverContext.fallbackAuthorization;
      const transport = auth
        ? { peer: auth.peer, credentialSource: auth.credentialSource, billingPrincipal: auth.billingPrincipal }
        : { peer: "unknown" };
      const effort = (await routeEffortLevels(session))[0] ?? "default";
      const fallback = await unauthorizedFallbackTrial({
        peer: plan.fallbackPeer, request: refusalRequest(session, "fallback", { model: session.subject.model, effort }), context: session.driverContext,
      });
      return {
        transport,
        fallback: { peer: fallback.peer, refusedBeforePrompt: fallback.refusedBeforePrompt, prompts: fallback.prompts, ...(fallback.code ? { code: fallback.code } : {}) },
      };
    },

    async tools(session) {
      requireConsent("tools", session);
      const dispatcher = dispatcherOf("tools", session);
      const effort = (await routeEffortLevels(session))[0] ?? "default";
      const outcome = dispatchedOn("tools", session, await dispatcher.dispatch(operation(session, "tools", effort)));
      const listing = requireSource("tools", readHarnessToolListing(session.driver, outcome.request));
      return { tools: listing.map((toolName) => ({ toolName })) };
    },
  };
  return Object.freeze(instruments);
}
