// Readers over the shipped adapters' own wire record (`../drivers/wire-record.ts`): the
// transport's sends, prompt turns, the adapter's own refusals, session identities,
// confirmed settings, reported model, provider usage, tool listing, backend handles,
// recovery lookups, fallback admissions and the broker-accepted result-tool receipt (plan
// phase-1-wave-6-7 section 5 "Dimensions"; spec 12.2; Round C W67-INSTR).
//
// Each reader returns an `InstrumentReading`: the fact the adapter's wire recorded, or the
// exact absence. A driver that keeps no wire record (a foreign or test driver), an
// operation the wire never saw, a transport family that cannot report a fact at all and a
// bounded record that dropped attempts are ABSENCES, never zero and never "not reported":
//   - "the transport reported nothing" (a fact) is distinguished from "this transport
//     cannot report it" (a missing implementation, owned by the unit that owns the
//     SELECTED transport) by the adapter's declared wire capabilities;
//   - an explicit empty tool listing is a fact; an omitted one is not an empty one;
//   - a count is provable only while the bounded record dropped nothing.

import type { BackendHandle } from "../contracts/backend-handle.ts";
import type { OutputSource, ResultToolReceipt } from "../drivers/types.ts";
import {
  wireLogOf, type WireFallbackDecision, type WireLogView, type WireLookup, type WireOperation, type WireRefusal,
} from "../drivers/wire-record.ts";
import { implementationAbsence, sourceAbsent, sourceFact, type InstrumentReading } from "./source.ts";

/** The operation attempt a reader looks up (run and attempt narrow it; the op id is required). */
export interface WireBinding {
  readonly opId: string;
  readonly attemptId?: string;
  readonly runId?: string;
}

const WIRE_RECORD = "the shipped adapter's wire record (drivers/wire-record.ts)";

/**
 * Why each shipped transport the adapters drive reports no harness tool listing (the
 * frames the adapter reads on that wire). Claude Code's `system/init` frame is the only
 * native listing; an ACP stdio session lists tools through `session/new` once its
 * transport surfaces them. On every transport below the tool inspection reads
 * broker-admitted rows instead (the tools the runtime mounted on each attempt worker's
 * broker and saw called, through the contract's `BrokerToolObserver`).
 */
const NO_TOOL_LISTING: Readonly<Record<string, string>> = Object.freeze({
  "codex-exec exec": "the Codex exec JSONL stream the adapter reads carries thread.started, turn.started, item.completed and turn.completed events, none of which lists the harness's tools",
  "codex-exec app-server": "the Codex app-server exchange the adapter drives (initialize, thread/start, turn/start and their notifications) requests no tool listing",
  "agy-cli stream-json": "the Antigravity stream-json events the adapter reads carry no tool listing",
  "opencode-free-model": "the OpenCode one-shot JSON events the adapter reads carry no tool listing",
  "opencode-standalone": "the OpenCode one-shot JSON events the adapter reads carry no tool listing",
  "opencode-http": "the authorized OpenCode HTTP session exchange the adapter drives (POST /session/:id/message) requests no tool listing",
  "hermes-oneshot": "the Hermes one-shot stream-json events the adapter reads carry no tool listing",
  "pi-rpc tool-process": "the Pi worker connection the adapter drives (connect, discover, prompt) requests no tool listing",
  "copilot tool-process": "the Copilot worker connection the adapter drives (connect, discover, prompt) requests no tool listing",
  "acp-stdio": "the Agent Client Protocol does not report the tools of an ordinary session (session/new carries none), and the framework's own broker tools are not the harness's",
});

/** The owner and file of the SELECTED transport (the unit that must make it report a fact). */
function transportOwner(log: WireLogView): { readonly owner: string; readonly where: string } {
  const transport = log.capabilities.transport;
  return transport === "acp-stdio"
    ? { owner: "W6-WIRE-C", where: "the ACP stdio transport (packages/cli/src/acp-transport.ts)" }
    : { owner: "W67-INSTR", where: `the ${transport} transport of the ${log.driver.id} adapter (packages/workflow/src/drivers)` };
}

/**
 * The owner of a missing harness tool listing: this unit, which inspects broker-admitted
 * rows in its place (round 24). On ACP stdio the listing is a PROTOCOL limitation (the
 * protocol reports no ordinary session's tools); elsewhere the wire the adapter drives
 * carries none (`NO_TOOL_LISTING`).
 */
function listingOwner(log: WireLogView): { readonly owner: string; readonly where: string } {
  return { owner: "W67-INSTR", where: `the ${log.capabilities.transport} transport of the ${log.driver.id} adapter (the tool inspection reads broker-admitted rows instead)` };
}

function logOf(driver: object): InstrumentReading<WireLogView> {
  if (driver === null || typeof driver !== "object") {
    return sourceAbsent(implementationAbsence("W67-INSTR", WIRE_RECORD, "the route names no driver instance, so no wire record can be read"));
  }
  const log = wireLogOf(driver);
  if (!log) {
    const id = (driver as { readonly id?: unknown }).id;
    return sourceAbsent(implementationAbsence("W67-INSTR", WIRE_RECORD,
      `the route's driver ${typeof id === "string" ? id : "(unnamed)"} keeps no wire record (it is not a shipped adapter)`));
  }
  return sourceFact(log);
}

function matching(log: WireLogView, binding: WireBinding): WireOperation[] {
  return log.operations.filter((op) => op.opId === binding.opId &&
    (binding.attemptId === undefined || op.attemptId === binding.attemptId) && (binding.runId === undefined || op.runId === binding.runId));
}

/** The wire record of one adapter (absent for a driver that keeps none). */
export function readWireLog(driver: object): InstrumentReading<WireLogView> {
  return logOf(driver);
}

/** The adapter's own wire record of one operation attempt (exactly one must match). */
export function readWireOperation(driver: object, binding: WireBinding): InstrumentReading<WireOperation> {
  const log = logOf(driver);
  if (!log.available) return log;
  const matches = matching(log.fact, binding);
  if (matches.length === 1) return sourceFact(matches[0]!);
  if (matches.length > 1) {
    return sourceAbsent(implementationAbsence("W67-INSTR", WIRE_RECORD, `the wire record holds ${matches.length} attempts of operation ${binding.opId}; the reader needs its attempt`));
  }
  return sourceAbsent(implementationAbsence("W67-INSTR", WIRE_RECORD, log.fact.evicted > 0
    ? `operation ${binding.opId} is not in the bounded wire record, which dropped ${log.fact.evicted} attempt(s)`
    : `the adapter's wire never saw operation ${binding.opId} (the request did not reach the transport)`));
}

/** An absence for a count the bounded record can no longer prove. */
function unprovable<T>(log: WireLogView, what: string): InstrumentReading<T> {
  return sourceAbsent(implementationAbsence("W67-INSTR", WIRE_RECORD, `the bounded wire record dropped ${log.evicted} attempt(s), so ${what} is not provable`));
}

/**
 * The sends the adapter handed to its transport for requests matching the model and
 * effort. Zero is provable only while the bounded record dropped nothing.
 */
export function readTransportDispatches(driver: object, match: { readonly model?: string; readonly effort?: string }): InstrumentReading<number> {
  const log = logOf(driver);
  if (!log.available) return log;
  if (log.fact.evicted > 0) return unprovable(log.fact, "a dispatch count");
  let count = 0;
  for (const op of log.fact.operations) {
    for (const send of op.sends) {
      if ((match.model === undefined || send.model === match.model) && (match.effort === undefined || send.effort === match.effort)) count += 1;
    }
  }
  return sourceFact(count);
}

/**
 * The sends the adapter handed to its transport for ONE operation attempt: zero when the
 * wire never saw it (provable only while the bounded record dropped nothing).
 */
export function readOperationSends(driver: object, binding: WireBinding): InstrumentReading<number> {
  const log = logOf(driver);
  if (!log.available) return log;
  const matches = matching(log.fact, binding);
  if (matches.length === 0 && log.fact.evicted > 0) return unprovable(log.fact, `zero sends for operation ${binding.opId}`);
  return sourceFact(matches.reduce((sum, op) => sum + op.sends.length, 0));
}

/**
 * The prompt turns the adapter delivered for ONE operation attempt (the backend dispatch
 * count of a refusal control): zero when the wire never saw it, provable only while the
 * bounded record dropped nothing.
 */
export function readOperationPrompts(driver: object, binding: WireBinding): InstrumentReading<number> {
  const log = logOf(driver);
  if (!log.available) return log;
  const matches = matching(log.fact, binding);
  if (matches.length === 0 && log.fact.evicted > 0) return unprovable(log.fact, `zero prompts for operation ${binding.opId}`);
  return sourceFact(matches.reduce((sum, op) => sum + op.prompts, 0));
}

/**
 * The adapter's OWN typed refusals of one operation attempt before any prompt (its
 * dispatch-path preflight, a setting the transport would not confirm). Empty when the
 * adapter refused nothing (provable only while the bounded record dropped nothing).
 */
export function readAdapterRefusals(driver: object, binding: WireBinding): InstrumentReading<readonly WireRefusal[]> {
  const log = logOf(driver);
  if (!log.available) return log;
  const matches = matching(log.fact, binding);
  if (matches.length === 0 && log.fact.evicted > 0) return unprovable(log.fact, `the refusals of operation ${binding.opId}`);
  return sourceFact(Object.freeze(matches.flatMap((op) => op.refusals.map((refusal) => Object.freeze({ ...refusal })))));
}

/**
 * The prompt turns the adapter delivered to its transport for requests matching the model
 * and effort, across every operation. Zero is provable only while the bounded record
 * dropped nothing.
 */
export function readTransportPrompts(driver: object, match: { readonly model?: string; readonly effort?: string }): InstrumentReading<number> {
  const log = logOf(driver);
  if (!log.available) return log;
  if (log.fact.evicted > 0) return unprovable(log.fact, "a prompt count");
  let count = 0;
  for (const op of log.fact.operations) {
    const matches = op.sends.some((send) => (match.model === undefined || send.model === match.model) && (match.effort === undefined || send.effort === match.effort));
    if (matches) count += op.prompts;
  }
  return sourceFact(count);
}

/** Every contact the adapter's wire had (sends and prompt turns), across all operations. */
export function readWireContacts(driver: object): InstrumentReading<{ readonly sends: number; readonly prompts: number }> {
  const log = logOf(driver);
  if (!log.available) return log;
  if (log.fact.evicted > 0) return unprovable(log.fact, "a contact count");
  const sends = log.fact.operations.reduce((sum, op) => sum + op.sends.length, 0);
  const prompts = log.fact.operations.reduce((sum, op) => sum + op.prompts, 0);
  return sourceFact({ sends, prompts });
}

/** structuredOutput: the schema that left, the settled rung and accepted value, session identities, repair turns and the broker-accepted receipt. */
export interface StructuredOutputFacts {
  readonly outputSource?: OutputSource;
  readonly outcome?: "value" | "failure" | "skipped";
  /** The digest (`wireDigest`) of the author schema that left with the attempt (absent: none left). */
  readonly schemaDigest?: string;
  /** The digest (`wireDigest`) of the value the adapter accepted when it settled the attempt. */
  readonly acceptedDigest?: string;
  readonly sessionAtStart?: string;
  readonly sessionAtSettle?: string;
  readonly repairTurns: number;
  readonly resultToolReceipt?: ResultToolReceipt;
}
export function readStructuredOutputFacts(driver: object, binding: WireBinding): InstrumentReading<StructuredOutputFacts> {
  const op = readWireOperation(driver, binding);
  if (!op.available) return op;
  const o = op.fact;
  const schemaDigest = o.sends.find((send) => send.schemaDigest !== undefined)?.schemaDigest;
  return sourceFact(Object.freeze({
    ...(o.settled ? { outputSource: o.settled.outputSource, outcome: o.settled.outcome } : {}),
    ...(schemaDigest !== undefined ? { schemaDigest } : {}),
    ...(o.settled?.acceptedDigest !== undefined ? { acceptedDigest: o.settled.acceptedDigest } : {}),
    ...(o.sessionAtStart !== undefined ? { sessionAtStart: o.sessionAtStart } : {}),
    ...(o.sessionAtSettle !== undefined ? { sessionAtSettle: o.sessionAtSettle } : {}),
    repairTurns: o.repairTurns,
    ...(o.resultToolReceipt ? { resultToolReceipt: { ...o.resultToolReceipt } } : {}),
  }));
}

/** model / effortLevels: what the transport itself reported and confirmed for one operation. */
export interface SettingFacts {
  /** The model id the transport reported for the turn (absent: it reported nothing). */
  readonly reportedModel?: string;
  /** The model the transport confirmed applying (absent: it confirmed nothing). */
  readonly confirmedModel?: string;
  /** The effort the transport confirmed applying (absent: it confirmed nothing). */
  readonly confirmedEffort?: string;
}
export function readSettingFacts(driver: object, binding: WireBinding): InstrumentReading<SettingFacts> {
  const op = readWireOperation(driver, binding);
  if (!op.available) return op;
  const o = op.fact;
  return sourceFact(Object.freeze({
    ...(o.reportedModel !== undefined ? { reportedModel: o.reportedModel } : {}),
    ...(o.confirmed?.model !== undefined ? { confirmedModel: o.confirmed.model } : {}),
    ...(o.confirmed?.effort !== undefined ? { confirmedEffort: o.confirmed.effort } : {}),
  }));
}

/** usageAccounting / hardCallCap: the cap that reached the wire and the provider's total from a valid terminal. */
export interface ProviderUsageFacts {
  /** The output cap the LAST send of the attempt carried in its serialized payload (absent: none). */
  readonly wireCap?: number;
  /** The provider's output-token total from the terminal frame that settled the attempt (absent: none). */
  readonly providerOutputTokens?: number;
  /** Every cumulative reading the adapter delivered for the attempt, in order. */
  readonly deliveredReadings: readonly number[];
  /** The attempt settled (its terminal was accepted as valid, or the adapter failed it). */
  readonly settled?: "value" | "failure" | "skipped";
}

/** Read the cap that reached the wire for one attempt (needs no provider capability). */
export function readWireCap(driver: object, binding: WireBinding): InstrumentReading<number | undefined> {
  const op = readWireOperation(driver, binding);
  if (!op.available) return op;
  return sourceFact(op.fact.sends.at(-1)?.outputCap);
}

export function readProviderUsage(driver: object, binding: WireBinding): InstrumentReading<ProviderUsageFacts> {
  const log = logOf(driver);
  if (!log.available) return log;
  if (!log.fact.capabilities.providerUsage) {
    const { owner, where } = transportOwner(log.fact);
    return sourceAbsent(implementationAbsence(owner, `${where}: the provider's terminal output-token total`,
      `the ${log.fact.capabilities.transport} transport's terminal frame reports no provider output-token total`));
  }
  const op = readWireOperation(driver, binding);
  if (!op.available) return op;
  const last = op.fact.sends.at(-1);
  return sourceFact(Object.freeze({
    ...(last?.outputCap !== undefined ? { wireCap: last.outputCap } : {}),
    ...(op.fact.providerOutputTokens !== undefined ? { providerOutputTokens: op.fact.providerOutputTokens } : {}),
    deliveredReadings: Object.freeze([...op.fact.usageReadings]),
    ...(op.fact.settled ? { settled: op.fact.settled.outcome } : {}),
  }));
}

/** The harness's own tool listing for one operation: reported (possibly an explicit empty list) or omitted. */
export type HarnessToolListing =
  | { readonly reported: true; readonly tools: readonly string[] }
  | { readonly reported: false };

/** tools: the tool listing the harness itself reported for the operation's session. */
export function readHarnessToolListing(driver: object, binding: WireBinding): InstrumentReading<HarnessToolListing> {
  const log = logOf(driver);
  if (!log.available) return log;
  if (!log.fact.capabilities.toolListing) {
    const { owner, where } = listingOwner(log.fact);
    const transport = log.fact.capabilities.transport;
    return sourceAbsent(implementationAbsence(owner, `${where}: the harness's own tool listing`,
      NO_TOOL_LISTING[transport] ?? `the ${transport} transport reports no tool listing of the harness`));
  }
  const op = readWireOperation(driver, binding);
  if (!op.available) return op;
  const listing = op.fact.toolListing;
  return sourceFact(Object.freeze(listing ? { reported: true as const, tools: Object.freeze([...listing.tools]) } : { reported: false as const }));
}

/** recoveryMapping / sessionResume: the backend handles the transport checkpointed for one operation. */
export function readBackendHandles(driver: object, binding: WireBinding): InstrumentReading<readonly BackendHandle[]> {
  const op = readWireOperation(driver, binding);
  if (!op.available) return op;
  return sourceFact(Object.freeze(op.fact.backendHandles.map((handle) => Object.freeze({ ...handle }))));
}

/** sessionResume / recoveryMapping: whether the attempt's connection closed, and the lookups the adapter answered for it. */
export interface RecoveryFacts {
  readonly settled: boolean;
  readonly closed: boolean;
  readonly acceptedDigest?: string;
  readonly handles: readonly BackendHandle[];
  readonly lookups: readonly WireLookup[];
}
export function readRecoveryFacts(driver: object, binding: WireBinding): InstrumentReading<RecoveryFacts> {
  const op = readWireOperation(driver, binding);
  if (!op.available) return op;
  const o = op.fact;
  return sourceFact(Object.freeze({
    settled: o.settled !== undefined, closed: o.closed,
    ...(o.settled?.acceptedDigest !== undefined ? { acceptedDigest: o.settled.acceptedDigest } : {}),
    handles: Object.freeze(o.backendHandles.map((handle) => Object.freeze({ ...handle }))),
    lookups: Object.freeze(o.lookups.map((lookup) => Object.freeze({ ...lookup }))),
  }));
}

/**
 * routeBinding: the route's fallback path (absent: the route hands no request to a named
 * fallback owner) and its admission decision for one attempt, with the contacts the
 * owner's OWN wire counted.
 */
export interface FallbackPath {
  readonly peer: string;
  readonly decision?: WireFallbackDecision;
}
export function readFallbackPath(driver: object, binding?: WireBinding): InstrumentReading<FallbackPath | undefined> {
  const log = logOf(driver);
  if (!log.available) return log;
  const fallback = log.fact.fallback;
  if (!fallback) return sourceFact(undefined);
  const decision = binding ? fallback.decisions.find((d) => d.opId === binding.opId &&
    (binding.attemptId === undefined || d.attemptId === binding.attemptId) && (binding.runId === undefined || d.runId === binding.runId)) : undefined;
  return sourceFact(Object.freeze({ peer: fallback.peer, ...(decision ? { decision } : {}) }));
}
