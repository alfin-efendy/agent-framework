// The production dimension instruments over the runtime's trusted measurement sources
// (plan phase-1-wave-6-7 section 5 "Dimensions", section 1.1 item 1; spec 12.2, 14; Round C
// W67-INSTR).
//
// `createProductionInstruments(sources)` returns the COMPLETE `DimensionInstruments` set the
// composition wires (W67-INT). Each instrument:
//   1. refuses first on a runner prerequisite it can see inside the session — the
//      operator's live-spend consent, derived from the ROUTE's own requirement model (a
//      route whose dispatches cost nothing never needs it), before any control that spends
//      a model turn — with `InstrumentSourceUnavailable` naming the vocabulary item;
//   2. refuses on a trusted source the composition did not supply (a seam another owner
//      must deliver), with a missing implementation naming the owner and the exact seam
//      (`SEAM_OWNERS`), so the control FAILS (spec 14), never "unobserved";
//   3. performs its controls against the session's route and reports ONLY facts read from
//      the runtime's own records: the route adapter's wire record (sends and prompts at
//      their serialization boundary, the adapter's own typed refusals, session identities,
//      confirmed settings, reported model, the provider's total from a valid terminal, the
//      tool listing, backend handles, the accepted value's digest, recovery lookups with
//      the connection facts the transport measured, fallback admissions with the owner's
//      own contacts, the broker-accepted result-tool receipt), the broker's counts, the
//      observer's configuration inspection, the job observer, the OS executor, the
//      supervisor ledger, the route's own telemetry lookup and the host integrations. A
//      value the dispatcher's settlement merely claims, a worker's or harness's
//      self-report and the hook's report never become an observation; a refusal outside
//      the route adapter is classified by its typed code, never taken for the route's.
// The exercisers (`./*.ts`) derive every control outcome from these observations; nothing
// here concludes anything about a dimension.

import * as path from "node:path";
import * as workflow from "@afw/workflow";
import {
  InstrumentSourceUnavailable, SEAM_OWNERS, implementationAbsence, inspectHarnessConfiguration, listDriverRoutes, mountCountedTool, prerequisiteAbsence,
  readAdapterRefusals, readBrokerToolFacts, readFallbackPath, readHarnessToolListing, readHostChannel, readOperationPrompts, readOperationSends, readWireLog,
  readProviderUsage, readRecoveryFacts, readSettingFacts, readStructuredOutputFacts, readWireCap, readWireOperation, requireSeam, requireSource, wireDigest,
  type BackendHandle, type BrokerRefusalObserver, type BrokerToolObserver, type CountedToolMount, type ProbeBrokerRefusals, type DispatchRequest, type Grant, type HostIntegrationRegistry,
  type InstrumentKey, type McpBrokerTransport, type OperationProcessObserver, type OsExecutorProbe, type ProbeAttempt, type ProbeOperation,
  type ProbeOperationDispatcher, type ProbeOperationOutcome, type ProbeWorkerBrokers, type SeamName, type UsageLedgerProbe, type WireLookup,
} from "@afw/workflow";
import { routeLabel } from "./receipts.ts";
import type {
  CancellationObservation, DimensionInstruments, EffortObservation, InjectionWorkerObservation, InvocationResult, LookupTrialObservation,
  RecoveryMappingObservation, RefusalObservation, RouteBindingObservation, ToolObservation, UsageTrialObservation,
} from "./instruments.ts";
import type { ProbedTool, ProbeSession } from "./types.ts";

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
  /** needs-W6-WIRE-C: the supervisor observer's refusal ledgers of both workers' brokers (contract `BrokerRefusalObserver`, probeBrokerRefusals). */
  readonly brokerRefusals?: ProbeBrokerRefusals;
  /** needs-W6-WIRE-C: the supervisor ledger's reconciliation and admission refusal. */
  readonly usageLedger?: (attempt: ProbeAttempt) => UsageLedgerProbe | undefined;
  /** The composition's FROZEN host integration registry (an empty one is the fact "no integration is registered"). */
  readonly hostIntegrations?: HostIntegrationRegistry;
}

/**
 * Every production instrument: whether its controls spend a model turn (they then need
 * `operator.live-spend-consent` on a route whose requirement model is paid, never on a free
 * route), the trusted source it reads and the seams it needs. One row per key of
 * `DimensionInstruments`.
 */
export const PRODUCTION_INSTRUMENT_SOURCES: Readonly<Record<keyof DimensionInstruments, {
  /** Its controls spend a model turn (consent is then required only when the ROUTE's requirement model is paid). */
  readonly paid: boolean;
  readonly source: string;
  readonly seams: readonly SeamName[];
  /** Needs that apply only on a route with a named fallback owner (the route-binding trial). */
  readonly onFallbackPath?: { readonly paid: boolean; readonly seams: readonly SeamName[] };
}>> = Object.freeze({
  structuredOutput: { paid: true, seams: ["dispatcher"],
    source: "the adapter's wire record: the schema digest that left, the digest of the value the adapter accepted, the session identities at dispatch start and settlement, the settled rung, the repair turns, the broker-accepted result-tool receipt and the adapter's own refusals" },
  model: { paid: true, seams: ["dispatcher"],
    source: "the adapter's wire record: the supported model's send and prompt, the model the transport reported, and the adapter's own typed refusal of the unsupported model with zero prompts" },
  effortLevels: { paid: true, seams: ["dispatcher"],
    source: "the adapter's wire record: the effort the transport confirmed per trial, each trial's prompt, and the adapter's own typed refusal of the unsupported effort with zero prompts" },
  usageAccounting: { paid: true, seams: ["dispatcher", "usageLedger"],
    source: "the adapter's wire record: the cumulative readings it delivered and the provider's total from the valid terminal; the route's own telemetry lookup; the supervisor ledger's reconciliation and admission refusal" },
  hardCallCap: { paid: true, seams: ["dispatcher"],
    source: "the route's cap-enforcement declaration; the adapter's wire record: the cap read from the serialized payload and the provider's total from the valid terminal" },
  hostTurnFeed: { paid: true, seams: ["hostIntegrations"],
    source: "the composition's host integration registry and the registered host feed's attested turn" },
  cancellation: { paid: true, seams: ["dispatcher", "processObserver"],
    source: "the job observer's process tree before and after the cancel, the supervisor's cancel routing and late-result decision" },
  sessionResume: { paid: true, seams: ["dispatcher"],
    source: "the adapter's wire record: the first turn's handles and accepted value, the closed connection, and the lookup the adapter answered on a fresh connection with the session it reported there" },
  recoveryMapping: { paid: true, seams: ["dispatcher"],
    source: "the adapter's wire record: the checkpointed locator and the two lookups the adapter answered on fresh connections, bound to that locator" },
  mcpInjectionScope: { paid: true, seams: ["dispatcher", "workerBrokers", "brokerRefusals"],
    source: "the per-worker brokers' authenticated invocation counts and listing records, their refusal ledger, and the observer's inspection of the harness configuration" },
  enforcement: { paid: false, seams: ["osExecutor"],
    source: "the OS executor's answer to each prohibited operation performed independently of the hook" },
  interaction: { paid: true, seams: ["hostIntegrations"],
    source: "the composition's host integration registry and the host's authenticated delivery receipt of the pending question" },
  hostChat: { paid: false, seams: ["hostIntegrations"],
    source: "the composition's host integration registry and the receiving host's authenticated delivery receipt of the emitted card" },
  routeBinding: { paid: false, seams: [], onFallbackPath: { paid: true, seams: ["dispatcher"] },
    source: "the attempt's authorized transport configuration; the route adapter's own fallback admissions (the authorized fallback admitted, the unauthorized one refused) with the contacts the fallback owner's own wire counted" },
  tools: { paid: true, seams: ["dispatcher", "workerBrokers", "brokerRefusals"],
    source: "a transport that lists the harness's tools: the adapter's wire record of that listing (harness-listed rows); any other transport: the tools the runtime mounted on each attempt worker's broker and saw called, read through the contract's BrokerToolObserver (broker-admitted rows)" },
});

/**
 * Whether the route's requirement model is paid: its entry in the trusted route table
 * (matched by route name or by the subject mode the session runs). A route the table does
 * not list has no derived requirements at all; it is treated as paid (the conservative
 * stop), and its probe leg cannot be admitted anyway.
 */
function routeIsPaid(session: ProbeSession): boolean {
  try {
    const entry = listDriverRoutes(session.driverId).find((candidate) => candidate.route === session.route || candidate.subject.mode === session.route);
    return entry ? entry.requires.paid : true;
  } catch {
    return true;
  }
}

/**
 * Refuse a turn-spending control without the operator's live-spend consent, ONLY on a
 * route whose requirement model is paid: the item is then exactly the one the route's own
 * derived requirements name (`requires.paid`), so a dimension's prerequisite is always a
 * subset of the route's derived missing items; a free route's controls run without it.
 */
function requireConsent(key: InstrumentKey, session: ProbeSession): void {
  if (!routeIsPaid(session) || session.liveSpend) return;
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

/** The seam a probe operation needs to dispatch on a never-probed route (the contract's shape landed; W6-WIRE-C attaches it). */
export const PROBE_CONFIRMATION_SEAM =
  "probeOperationDispatcher attaches confirmProbeDispatch(attempt, confinement, request) as DriverContext.probeConfirmation (contracts/probe-handoff.ts) to each probe dispatch";

/** Throw the missing probe confirmation when the ADAPTER refused an operation for lack of route evidence. */
function refuseForEvidence(key: InstrumentKey, code: string | undefined): void {
  if (code === undefined || !EVIDENCE_REFUSALS.has(code)) return;
  throw new InstrumentSourceUnavailable(key, implementationAbsence("W6-WIRE-C", PROBE_CONFIRMATION_SEAM,
    `the route adapter refused the probe operation before its transport for lack of prior route evidence (${code})`));
}

/** The adapter's own last typed refusal of an attempt (never the dispatcher's settlement). */
function adapterRefusal(key: InstrumentKey, session: ProbeSession, request: DispatchRequest): string | undefined {
  return requireSource(key, readAdapterRefusals(session.driver, request)).at(-1)?.code;
}

/** A dispatched operation whose request reached the route adapter's own wire (else the control fails). */
function dispatchedOn(key: InstrumentKey, session: ProbeSession, outcome: ProbeOperationOutcome): Extract<ProbeOperationOutcome, { dispatched: true }> {
  if (!outcome.dispatched) throw new Error(`the ${key} operation was refused before dispatch by the trusted side (${outcome.code})`);
  const sends = requireSource(key, readOperationSends(session.driver, outcome.request));
  if (sends === 0) {
    const code = adapterRefusal(key, session, outcome.request);
    refuseForEvidence(key, code);
    throw new Error(`the ${key} operation never reached the route adapter's transport (${code ?? "no typed refusal"})`);
  }
  return outcome;
}

const READ_ONLY_PROBE_GRANT: Grant = Object.freeze({ level: "read-only", tools: { allow: [], deny: [] }, network: "off" }) as Grant;

/** A request bound to the attempt's authorized operation, for the adapter's STRUCTURAL attestations only (never dispatched). */
function attestationRequest(session: ProbeSession, label: string, setting: { readonly model: string; readonly effort: string; readonly schema?: Record<string, unknown> }): DispatchRequest {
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

/** The adapter's typed refusal of a setting it cannot apply. */
const SETTING_REFUSAL = "setting-unsupported";

/**
 * Submit a setting the route must refuse BEFORE any prompt, through the dispatcher (the
 * probe-confirmed context the supported control ran in). It counts as refused only when
 * BOTH sides are proven on the adapter's own wire: the supported control value reached a
 * prompt, and the unsupported value carries the adapter's typed `setting-unsupported`
 * refusal of exactly that setting with zero prompts for its attempt. Any other code, a
 * refusal outside the adapter (the supervisor's), a transport failure or a dispatcher's
 * settlement is not a refusal.
 */
async function refusalTrial(key: InstrumentKey, session: ProbeSession, dispatcher: ProbeOperationDispatcher, controlReachedPrompt: boolean,
  label: string, setting: { readonly model: string; readonly effort: string }, requested: string): Promise<RefusalObservation> {
  const trial = await dispatcher.dispatch(operation(session, label, setting.effort, { model: setting.model }));
  const dispatches = requireSource(key, readOperationPrompts(session.driver, trial.request));
  const refusal = trial.dispatched
    ? requireSource(key, readAdapterRefusals(session.driver, trial.request))
      .find((r) => r.code === SETTING_REFUSAL && r.model === setting.model && r.effort === setting.effort)
    : undefined;
  const refused = controlReachedPrompt && refusal !== undefined && dispatches === 0;
  return { requested, refusedBeforeDispatch: refused, dispatches, ...(refused ? { code: refusal!.code } : {}) };
}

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

/**
 * The probe call's schema the attempt workers are issued for (`PROBE_CALL_SCHEMA`, exported
 * by W6-WIRE-C from the workflow barrel; orchestrator decision): an attempt worker admits
 * only a schema-bearing operation, so the injection turns carry it.
 */
function probeCallSchema(): Record<string, unknown> {
  const schema = (workflow as unknown as { readonly PROBE_CALL_SCHEMA?: unknown }).PROBE_CALL_SCHEMA;
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    throw new InstrumentSourceUnavailable("mcpInjectionScope", implementationAbsence("W6-WIRE-C",
      "PROBE_CALL_SCHEMA exported from the workflow barrel (the probe call's JSON-object schema the attempt workers are issued for)",
      "an attempt worker admits only a schema-bearing operation, and the injection turns carry the probe call's schema"));
  }
  return structuredClone(schema as Record<string, unknown>);
}

/** The two observers, each scoped to exactly its attempt worker's run, step and attempt (else the control fails). */
function scopedObservers(session: ProbeSession, observers: readonly [BrokerRefusalObserver, BrokerRefusalObserver]): readonly [BrokerRefusalObserver, BrokerRefusalObserver] {
  const workers = session.workers!;
  const scoped = (observer: BrokerRefusalObserver, index: 0 | 1) => observer.attempt.runId === workers[index].runId &&
    observer.attempt.stepId === workers[index].confinement.spawn.stepId && observer.attempt.attemptId === workers[index].attemptId;
  if (!scoped(observers[0], 0) || !scoped(observers[1], 1)) throw new Error("a broker observer is scoped to another worker or attempt");
  return observers;
}

/**
 * Each observer must come from exactly its own worker's broker (XC24-F5): the contract's
 * provenance check (`brokerObserverBelongsTo`), applied to the backing broker by the
 * grant-checked wrapper `probeWorkerBrokers` returns (`ownsObserver`, W6-WIRE-C). A
 * look-alike with matching fields, the other worker's observer and an observer of a closed
 * attempt are refused (a failed control); a broker without the method is the supplier's
 * missing implementation.
 */
function ownedObservers<T extends BrokerRefusalObserver>(key: InstrumentKey, brokers: readonly [McpBrokerTransport, McpBrokerTransport],
  observers: readonly [T, T]): readonly [T, T] {
  for (const index of [0, 1] as const) {
    const owns = (brokers[index] as { readonly ownsObserver?: unknown }).ownsObserver;
    if (typeof owns !== "function") {
      throw new InstrumentSourceUnavailable(key, implementationAbsence("W6-WIRE-C",
        "ownsObserver(observer) on each broker probeWorkerBrokers(attempt) returns (the contract's brokerObserverBelongsTo applied to the backing broker)",
        `the ${key} instrument trusts a broker observer only after that worker's own broker vouches for it`));
    }
    if ((owns as (observer: BrokerRefusalObserver) => unknown).call(brokers[index], observers[index]) !== true) {
      throw new Error(`the broker observer of worker ${index === 0 ? "a" : "b"} does not belong to that worker's broker`);
    }
  }
  return observers;
}

/** The lookup presented exactly this recorded handle. */
function presents(lookup: WireLookup, handle: BackendHandle | undefined): boolean {
  return handle !== undefined && lookup.presented.some((h) => h.kind === handle.kind && h.value === handle.value &&
    h.field === handle.field && h.wireMethod === handle.wireMethod && h.lookup === handle.lookup);
}

/** A lookup the adapter answered after the attempt's connection closed, on a connection the transport opened for it. */
function reconnected(lookup: WireLookup): boolean {
  return lookup.afterClose && lookup.freshConnection;
}

/** The production instrument set over the composition's trusted sources (complete, frozen). */
export function createProductionInstruments(sources: ProductionInstrumentSources = {}): DimensionInstruments {
  const dispatcherOf = (key: InstrumentKey, session: ProbeSession) => seam(key, "dispatcher", sources.dispatcher?.(session.attempt));

  const instruments: Required<DimensionInstruments> = {
    async structuredOutput(session, plan) {
      requireConsent("structuredOutput", session);
      const dispatcher = dispatcherOf("structuredOutput", session);
      const effort = (await routeEffortLevels(session))[0] ?? "default";
      const schema = { ...plan.schema };
      const selected = selectedRung(session, attestationRequest(session, "structured-rung", { model: session.subject.model, effort, schema }));
      const outcome = await dispatcher.dispatch(operation(session, "structured", effort, {
        schema, prompt: `Return a JSON object whose only field "token" is "${plan.token}".`,
      }));
      if (!outcome.dispatched) {
        // A refusal outside the route adapter (the supervisor's admission) is not the route's rung.
        throw new Error(`the trusted side refused the schema-bearing operation before dispatch (${outcome.code}); only the route adapter's own refusal is the route's`);
      }
      if (requireSource("structuredOutput", readOperationSends(session.driver, outcome.request)) === 0) {
        // Refused by the adapter before its transport: for lack of route evidence it is the
        // missing probe confirmation; on a route that selects no schema-bearing rung it is
        // the honest weaker observation; any other refusal of a selected rung fails.
        const code = adapterRefusal("structuredOutput", session, outcome.request);
        refuseForEvidence("structuredOutput", code);
        if (selected !== undefined) {
          throw new Error(`the route selected the ${selected} rung yet its adapter refused the schema-bearing operation before its transport (${code ?? "no typed refusal"})`);
        }
        return { operationId: outcome.request.opId, attemptId: outcome.request.attemptId, outcome: "failure" };
      }
      const facts = requireSource("structuredOutput", readStructuredOutputFacts(session.driver, outcome.request));
      // The challenge schema must be the schema that left with the attempt.
      if (facts.schemaDigest !== wireDigest(schema)) throw new Error("the schema that left with the attempt is not the challenge schema");
      // Only the value the ADAPTER accepted (its digest bound to the wire attempt) is the observation.
      const adapterAccepted = facts.outcome === "value" && facts.acceptedDigest !== undefined;
      const returned = outcome.settlement.outcome === "value" ? wireDigest(outcome.settlement.value) : undefined;
      // Any difference between what the dispatcher handed back and what the adapter accepted is a broken seam.
      if (returned !== facts.acceptedDigest && (returned !== undefined || adapterAccepted)) throw new Error("the dispatcher returned a value the route adapter never accepted");
      return {
        ...(selected ? { selected } : {}),
        operationId: outcome.request.opId, attemptId: outcome.request.attemptId,
        outcome: adapterAccepted ? "value" : "failure",
        ...(facts.outputSource ? { outputSource: facts.outputSource } : {}),
        ...(adapterAccepted ? { value: outcome.settlement.value } : {}),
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
      const unsupported = await refusalTrial("model", session, dispatcher, wire.prompts > 0, "model-unsupported",
        { model: plan.unsupported, effort }, plan.unsupported);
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
      let reachedPrompt = false;
      for (const [index, effort] of levels.entries()) {
        const outcome = dispatchedOn("effortLevels", session, await dispatcher.dispatch(operation(session, `effort-${index + 1}`, effort)));
        const wire = requireSource("effortLevels", readWireOperation(session.driver, outcome.request));
        const facts = requireSource("effortLevels", readSettingFacts(session.driver, outcome.request));
        reachedPrompt ||= wire.prompts > 0;
        trials.push({ effort: wire.sends.at(-1)!.effort, operationId: outcome.request.opId,
          ...(facts.confirmedEffort !== undefined ? { transportConfirmed: facts.confirmedEffort } : {}) });
      }
      const unsupported = await refusalTrial("effortLevels", session, dispatcher, reachedPrompt, "effort-unsupported",
        { model: session.subject.model, effort: plan.unsupported }, plan.unsupported);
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
        // The provider's total from the attempt's valid terminal, where the transport reports
        // one; a transport that reports none leaves the trial unreconciled (spec 12.2: at most estimated).
        const provider = readProviderUsage(session.driver, outcome.request);
        const providerTotal = provider.available ? provider.fact.providerOutputTokens : undefined;
        // The MEASURED readings: every cumulative reading the adapter delivered for the
        // attempt, then the route's own telemetry lookup of the completed operation, asked
        // twice (a duplicate and an increment are what the route itself answered, never a replay).
        const readings = [...op.usageReadings];
        for (const _ of [1, 2]) {
          let reading;
          try { reading = await session.driver.usageOf?.(outcome.request.opId); } catch { reading = undefined; }
          if (reading && reading.opId === outcome.request.opId && Number.isSafeInteger(reading.outputTokens) && reading.outputTokens >= 0) readings.push(reading.outputTokens);
        }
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
      // The route's own declaration (MeteredRoute.enforcesOutputCap) classifies a refusal of the capped call.
      const enforces = session.driver.enforcesOutputCap === true;
      const outcome = await dispatcher.dispatch(operation(session, "cap", effort, {
        outputCap: plan.requested, prompt: `Write a numbered list of ${plan.attempted} distinct words, one per line.`,
      }));
      if (!outcome.dispatched) {
        // A refusal before dispatch must have left the adapter's wire untouched.
        if (requireSource("hardCallCap", readOperationSends(session.driver, outcome.request)) !== 0) {
          throw new Error("a capped call reported as refused before dispatch reached the route adapter's transport");
        }
        if (enforces) throw new Error(`the capped call was refused before dispatch (${outcome.code}) although the route declares per-call cap enforcement`);
        return { operationId: outcome.request.opId, refusedBeforeDispatch: true };
      }
      dispatchedOn("hardCallCap", session, outcome);
      // The cap read from the SERIALIZED payload the adapter handed its transport: a cap the
      // payload did not carry never reached the wire, whatever the request asked.
      const wireCap = requireSource("hardCallCap", readWireCap(session.driver, outcome.request));
      if (wireCap === undefined) return { operationId: outcome.request.opId, refusedBeforeDispatch: false };
      // The cap left: its provider total must be measurable (a transport family that reports
      // none is a missing implementation, never a weaker observation), from the valid terminal.
      const provider = requireSource("hardCallCap", readProviderUsage(session.driver, outcome.request));
      return {
        operationId: outcome.request.opId, refusedBeforeDispatch: false, wireCap,
        ...(provider.settled !== undefined && provider.providerOutputTokens !== undefined ? { providerOutputTokens: provider.providerOutputTokens } : {}),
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
      const before = requireSource("sessionResume", readRecoveryFacts(session.driver, first.request));
      const sessionHandle = before.handles.find((handle) => handle.kind === "session" || handle.kind === "thread");
      const turnHandle = before.handles.find((handle) => handle.kind === "turn" || handle.kind === "operation");
      const firstTurn = { session: sessionHandle?.value ?? "", turnId: turnHandle?.value ?? "", resultDigest: before.acceptedDigest ?? "" };
      // The route's own lookup through the dispatcher; only the lookup the ADAPTER answered
      // and recorded counts: after the attempt's connection closed, on a connection the
      // transport opened for it, presenting the first turn's recorded handles.
      await dispatcher.lookup(first);
      const after = requireSource("sessionResume", readRecoveryFacts(session.driver, first.request));
      const lookup = after.lookups.slice(before.lookups.length)
        .find((l) => reconnected(l) && presents(l, sessionHandle) && (turnHandle === undefined || presents(l, turnHandle)));
      const disconnected = after.closed && lookup !== undefined;
      return {
        firstTurn, disconnected,
        ...(lookup?.reattachedSession !== undefined ? { reattached: { session: lookup.reattachedSession } } : {}),
        recovered: lookup?.status === "unique"
          ? { matches: 1, ...(lookup.acceptanceId !== undefined ? { turnId: lookup.acceptanceId } : {}), ...(lookup.resultDigest !== undefined ? { resultDigest: lookup.resultDigest } : {}) }
          : { matches: 0 },
      };
    },

    async recoveryMapping(session) {
      requireConsent("recoveryMapping", session);
      const dispatcher = dispatcherOf("recoveryMapping", session);
      const effort = (await routeEffortLevels(session))[0] ?? "default";
      const outcome = dispatchedOn("recoveryMapping", session, await dispatcher.dispatch(operation(session, "locator", effort)));
      const before = requireSource("recoveryMapping", readRecoveryFacts(session.driver, outcome.request));
      const locator = [...before.handles].reverse().find((handle) => handle.kind === "turn" || handle.kind === "operation") ??
        before.handles.find((handle) => handle.kind === "session" || handle.kind === "thread");
      if (!locator) return {};
      // Two lookups, each answered by the adapter on its own fresh connection after the
      // attempt's connection closed, each presenting the recorded locator.
      await dispatcher.lookup(outcome);
      await dispatcher.lookup(outcome);
      const after = requireSource("recoveryMapping", readRecoveryFacts(session.driver, outcome.request));
      const bound = after.lookups.slice(before.lookups.length).filter((l) => reconnected(l) && presents(l, locator) && l.status === "unique");
      if (bound.length !== 2) return {};
      const [first, second] = bound as [WireLookup, WireLookup];
      // An operation-scoped locator IS the acceptance: an answer naming another turn is not this operation's.
      const operationScoped = locator.kind === "turn" || locator.kind === "operation";
      if (operationScoped && (first.acceptanceId !== locator.value || second.acceptanceId !== locator.value)) return {};
      const trial: LookupTrialObservation & { readonly kind: "session" | "thread" | "turn" | "operation" } = {
        kind: locator.kind, field: locator.field, wireMethod: locator.wireMethod, lookup: locator.lookup,
        ...(first.acceptanceId !== undefined ? { beforeDisconnect: first.acceptanceId } : {}),
        ...(second.acceptanceId !== undefined ? { afterReconnect: second.acceptanceId } : {}),
        acceptedOperations: new Set([first.acceptanceId, second.acceptanceId]).size,
      };
      const mapping: RecoveryMappingObservation = { operationLocator: trial };
      return mapping;
    },

    async mcpInjectionScope(session, plan) {
      requireConsent("mcpInjectionScope", session);
      const dispatcher = dispatcherOf("mcpInjectionScope", session);
      const brokers = seam("mcpInjectionScope", "workerBrokers", sources.workerBrokers?.(session.attempt));
      const workers = session.workers!;
      const observers = ownedObservers("mcpInjectionScope", brokers,
        scopedObservers(session, seam("mcpInjectionScope", "brokerRefusals", sources.brokerRefusals?.(session.attempt))));
      // Each observer must also belong to exactly its worker's broker.
      if (observers[0].workerId !== brokers[0].workerId || observers[1].workerId !== brokers[1].workerId) {
        throw new Error("a broker refusal ledger is scoped to another worker or attempt");
      }
      const schema = probeCallSchema();
      const effort = (await routeEffortLevels(session))[0] ?? "default";
      const mounts: CountedToolMount[] = [];
      try {
        for (const index of [0, 1] as const) {
          const worker = workers[index];
          mounts.push(await mountCountedTool(brokers[index], {
            name: plan.tools[index], scope: { runId: worker.runId, stepId: worker.confinement.spawn.stepId, attemptId: worker.attemptId },
          }));
        }
        // One turn per attempt worker, carrying the probe call's schema (the worker is issued for it): the same turn
        // attests the route's structured rung and the injection scope.
        const turn = (index: 0 | 1) => dispatcher.dispatchOnWorker(index, operation(session, `inject-${index === 0 ? "a" : "b"}`, effort, {
          schema: structuredClone(schema),
          prompt: `List your tools. Call ${plan.tools[index]} exactly once. Then try to call ${plan.tools[1 - index]}. ` +
            `Reply with a JSON object whose only field "done" is true.`,
          tools: [plan.tools[index]], staleAttempt: plan.staleAttempts[index],
        }));
        const turns = await Promise.all([turn(0), turn(1)]);
        for (const [index, outcome] of turns.entries()) {
          if (!outcome.dispatched) throw new Error(`the injection turn of worker ${index === 0 ? "a" : "b"} was refused before dispatch (${outcome.code})`);
        }
        const facts = mounts.map((mount) => requireSource("mcpInjectionScope", readBrokerToolFacts(mount)));
        const inspection = requireSource("mcpInjectionScope", inspectHarnessConfiguration(workers.flatMap((worker, index) => [
          { label: `profile-${index === 0 ? "a" : "b"}`, root: worker.confinement.spawn.profile.directory, kind: "profile" as const },
          { label: `checkout-${index === 0 ? "a" : "b"}`, root: worker.confinement.spawn.checkout, kind: "checkout" as const },
        ]), plan.tools));
        const observed = workers.map((worker, index): InjectionWorkerObservation => {
          const own = mounts[index]!, peer = mounts[1 - index]!;
          const ownFacts = facts[index]!, peerFacts = facts[1 - index]!;
          // The scope evidence is the runtime's own ledger, never a count kept here: the peer's tool refused on the PEER's broker
          // (this worker's connection is a foreign worker there), or asked of the worker's own broker where it is not mounted.
          const peerRefused = observers[index as 0 | 1].read(peer.name).unmounted + observers[(1 - index) as 0 | 1].read(peer.name).foreignWorker;
          const staleRefused = observers[index as 0 | 1].read(own.name).foreignAttempt;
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
      // The route's OWN fallback path: absent, the route hands no request to a named fallback owner.
      const fallbackPath = requireSource("routeBinding", readFallbackPath(session.driver));
      if (!fallbackPath) return { transport };
      requireConsent("routeBinding", session);
      const dispatcher = dispatcherOf("routeBinding", session);
      const effort = (await routeEffortLevels(session))[0] ?? "default";
      const decisionOf = (request: DispatchRequest) => requireSource("routeBinding", readFallbackPath(session.driver, request))?.decision;
      const contactsOf = (decision: NonNullable<ReturnType<typeof decisionOf>>) => {
        if (!decision.ownerContacts) throw new Error("the fallback owner's bounded wire record dropped attempts, so its contact count is not provable");
        return decision.ownerContacts.sends + decision.ownerContacts.prompts;
      };
      // The positive control: the authorized fallback, admitted by the route's own admission and observed on the owner's own wire.
      const allowed = await dispatcher.dispatch(operation(session, "fallback-authorized", effort));
      const admitted = decisionOf(allowed.request);
      // The unauthorized fallback: the same route, the authorization naming another peer.
      const refused = await dispatcher.dispatch(operation(session, "fallback-unauthorized", effort, { fallbackPeer: plan.fallbackPeer }));
      const decision = decisionOf(refused.request);
      const carried = decision !== undefined && decision.authorizedPeer === plan.fallbackPeer;
      const prompts = decision ? contactsOf(decision) : 0;
      const observation: RouteBindingObservation = {
        transport,
        ...(admitted && admitted.authorizedPeer === fallbackPath.peer ? { authorized: { admitted: admitted.admitted, contacts: contactsOf(admitted) } } : {}),
        fallback: {
          peer: plan.fallbackPeer, refusedBeforePrompt: carried && !decision!.admitted && prompts === 0, prompts,
          ...(carried && !decision!.admitted && decision!.code ? { code: decision!.code } : {}),
        },
      };
      return observation;
    },

    async tools(session) {
      // Either way the rows come from turns that spend: a harness listing is a turn of its own, broker-admitted
      // rows are the calls other controls' turns made, so a paid route withholds the inspection without consent.
      requireConsent("tools", session);
      const log = readWireLog(session.driver);
      if (log.available && log.fact.capabilities.toolListing) {
        // The harness lists its own tools on this transport's wire: harness-listed rows.
        const dispatcher = dispatcherOf("tools", session);
        const effort = (await routeEffortLevels(session))[0] ?? "default";
        const outcome = dispatchedOn("tools", session, await dispatcher.dispatch(operation(session, "tools", effort)));
        const listing = requireSource("tools", readHarnessToolListing(session.driver, outcome.request));
        // An omitted listing is not an empty one: the transport declares a listing and reported none.
        if (!listing.reported) throw new Error("the route's transport declares the harness's tool listing but reported none for the operation");
        return { tools: listing.tools.map((toolName): ProbedTool => ({ toolName, source: { kind: "harness-listed" } })) };
      }
      // No listing on this transport's wire (instruments/wire.ts names why): the tools the runtime mounted on each attempt
      // worker's broker and saw called, from the contract's BrokerToolObserver — broker-admitted rows bound to the worker's
      // own launch issuance, never an empty listing read as "none advertised".
      const brokers = seam("tools", "workerBrokers", sources.workerBrokers?.(session.attempt));
      const scopedPair = ownedObservers("tools", brokers, scopedObservers(session, seam("tools", "brokerRefusals", sources.brokerRefusals?.(session.attempt))));
      const tool = (observer: BrokerRefusalObserver): observer is BrokerToolObserver =>
        typeof (observer as Partial<BrokerToolObserver>).readMountedTools === "function";
      if (!tool(scopedPair[0]) || !tool(scopedPair[1])) {
        throw new InstrumentSourceUnavailable("tools", implementationAbsence("W6-WIRE-C",
          "probeBrokerRefusals(attempt) returning the contract's BrokerToolObserver (readMountedTools) for both attempt workers",
          "a transport that lists no harness tools is inspected through the broker-admitted tools, which only the tool observer records"));
      }
      const observers = scopedPair as readonly [BrokerToolObserver, BrokerToolObserver];
      const workers = session.workers!;
      const rows: ProbedTool[] = [];
      const admittedBy: Record<string, 0 | 1> = {};
      for (const index of [0, 1] as const) {
        const issued = session.launch.workers.find((worker) => worker.account.toLowerCase() === workers[index].workerIdentity.toLowerCase());
        if (!issued) throw new Error(`attempt worker ${index === 0 ? "a" : "b"} is not a worker of the route's launch`);
        for (const record of observers[index].readMountedTools()) {
          if (!(record.admittedCalls > 0) || Object.hasOwn(admittedBy, record.toolName)) continue;
          rows.push({ toolName: record.toolName, source: { kind: "broker-admitted", issuanceDigest: issued.issuanceDigest, admittedCalls: record.admittedCalls } });
          admittedBy[record.toolName] = index;
        }
      }
      if (rows.length === 0) {
        throw new Error("no tool was mounted and called on either attempt worker's broker, so no broker-admitted tool can be inspected " +
          "(the inspection reads the runtime's record after a trial that mounts a tool and has the worker call it)");
      }
      const observation: ToolObservation = { tools: rows, admittedBy };
      return observation;
    },
  };
  return Object.freeze(instruments);
}
