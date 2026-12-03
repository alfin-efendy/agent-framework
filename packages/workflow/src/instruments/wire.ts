// Readers over the shipped adapters' own wire record (`../drivers/wire-record.ts`): the
// transport's sends, prompt turns, session identities, confirmed settings, reported model,
// provider usage, tool listing, backend handles and the broker-accepted result-tool
// receipt (plan phase-1-wave-6-7 section 5 "Dimensions"; spec 12.2; Round C W67-INSTR).
//
// Each reader returns an `InstrumentReading`: the fact the adapter's wire recorded, or the
// exact absence. A driver that keeps no wire record (a foreign or test driver), an
// operation the wire never saw, a transport family that cannot report a fact at all and a
// bounded record that dropped attempts are ABSENCES, never zero and never "not reported":
//   - "the transport reported nothing" (a fact) is distinguished from "this transport
//     cannot report it" (a missing implementation) by the adapter's declared wire
//     capabilities;
//   - a count is provable only while the bounded record dropped nothing.

import type { BackendHandle } from "../contracts/backend-handle.ts";
import type { OutputSource, ResultToolReceipt } from "../drivers/types.ts";
import { wireLogOf, type WireLogView, type WireOperation } from "../drivers/wire-record.ts";
import { implementationAbsence, sourceAbsent, sourceFact, type InstrumentReading } from "./source.ts";

/** The operation attempt a reader looks up (run and attempt narrow it; the op id is required). */
export interface WireBinding {
  readonly opId: string;
  readonly attemptId?: string;
  readonly runId?: string;
}

/** The owner of a transport family's missing capability (the unit that must make it report the fact). */
function transportOwner(driverId: string): { readonly owner: string; readonly where: string } {
  return ["acp-generic", "opencode", "hermes"].includes(driverId)
    ? { owner: "W6-WIRE-C", where: "the ACP stdio transport (packages/cli/src/acp-transport.ts)" }
    : { owner: "W67-INSTR", where: `the ${driverId} transport (packages/workflow/src/drivers)` };
}

function logOf(driver: object): InstrumentReading<WireLogView> {
  const log = wireLogOf(driver);
  if (!log) {
    const id = (driver as { readonly id?: unknown }).id;
    return sourceAbsent(implementationAbsence("W67-INSTR", "the shipped adapter's wire record (drivers/wire-record.ts)",
      `the route's driver ${typeof id === "string" ? id : "(unnamed)"} keeps no wire record (it is not a shipped adapter)`));
  }
  return sourceFact(log);
}

/** The wire record of one adapter (absent for a driver that keeps none). */
export function readWireLog(driver: object): InstrumentReading<WireLogView> {
  return logOf(driver);
}

/** The adapter's own wire record of one operation attempt (exactly one must match). */
export function readWireOperation(driver: object, binding: WireBinding): InstrumentReading<WireOperation> {
  const log = logOf(driver);
  if (!log.available) return log;
  const matches = log.fact.operations.filter((op) => op.opId === binding.opId &&
    (binding.attemptId === undefined || op.attemptId === binding.attemptId) && (binding.runId === undefined || op.runId === binding.runId));
  if (matches.length === 1) return sourceFact(matches[0]!);
  const where = "the shipped adapter's wire record (drivers/wire-record.ts)";
  if (matches.length > 1) {
    return sourceAbsent(implementationAbsence("W67-INSTR", where, `the wire record holds ${matches.length} attempts of operation ${binding.opId}; the reader needs its attempt`));
  }
  return sourceAbsent(implementationAbsence("W67-INSTR", where, log.fact.evicted > 0
    ? `operation ${binding.opId} is not in the bounded wire record, which dropped ${log.fact.evicted} attempt(s)`
    : `the adapter's wire never saw operation ${binding.opId} (the request did not reach the transport)`));
}

/**
 * The sends the adapter handed to its transport for requests matching the model and
 * effort (the backend dispatch count the refusal controls read). Zero is provable only
 * while the bounded record dropped nothing.
 */
export function readTransportDispatches(driver: object, match: { readonly model?: string; readonly effort?: string }): InstrumentReading<number> {
  const log = logOf(driver);
  if (!log.available) return log;
  if (log.fact.evicted > 0) {
    return sourceAbsent(implementationAbsence("W67-INSTR", "the shipped adapter's wire record (drivers/wire-record.ts)",
      `the bounded wire record dropped ${log.fact.evicted} attempt(s), so a dispatch count is not provable`));
  }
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
  const matches = log.fact.operations.filter((op) => op.opId === binding.opId &&
    (binding.attemptId === undefined || op.attemptId === binding.attemptId) && (binding.runId === undefined || op.runId === binding.runId));
  if (matches.length === 0 && log.fact.evicted > 0) {
    return sourceAbsent(implementationAbsence("W67-INSTR", "the shipped adapter's wire record (drivers/wire-record.ts)",
      `the bounded wire record dropped ${log.fact.evicted} attempt(s), so zero sends for operation ${binding.opId} is not provable`));
  }
  return sourceFact(matches.reduce((sum, op) => sum + op.sends.length, 0));
}

/**
 * The prompt turns the adapter delivered to its transport for requests matching the model
 * and effort: the backend dispatch count the refusal controls read. A dispatch is a prompt
 * turn — a session the route opened and then refused before prompting (an ACP peer that
 * cannot confirm the setting) dispatched nothing to the model. Zero is provable only
 * while the bounded record dropped nothing.
 */
export function readTransportPrompts(driver: object, match: { readonly model?: string; readonly effort?: string }): InstrumentReading<number> {
  const log = logOf(driver);
  if (!log.available) return log;
  if (log.fact.evicted > 0) {
    return sourceAbsent(implementationAbsence("W67-INSTR", "the shipped adapter's wire record (drivers/wire-record.ts)",
      `the bounded wire record dropped ${log.fact.evicted} attempt(s), so a prompt count is not provable`));
  }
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
  if (log.fact.evicted > 0) {
    return sourceAbsent(implementationAbsence("W67-INSTR", "the shipped adapter's wire record (drivers/wire-record.ts)",
      `the bounded wire record dropped ${log.fact.evicted} attempt(s), so a contact count is not provable`));
  }
  const sends = log.fact.operations.reduce((sum, op) => sum + op.sends.length, 0);
  const prompts = log.fact.operations.reduce((sum, op) => sum + op.prompts, 0);
  return sourceFact({ sends, prompts });
}

/** structuredOutput: the transport's session identities, the settled rung, repair turns and the broker-accepted receipt. */
export interface StructuredOutputFacts {
  readonly outputSource?: OutputSource;
  readonly outcome?: "value" | "failure" | "skipped";
  readonly sessionAtStart?: string;
  readonly sessionAtSettle?: string;
  readonly repairTurns: number;
  readonly resultToolReceipt?: ResultToolReceipt;
}
export function readStructuredOutputFacts(driver: object, binding: WireBinding): InstrumentReading<StructuredOutputFacts> {
  const op = readWireOperation(driver, binding);
  if (!op.available) return op;
  const o = op.fact;
  return sourceFact(Object.freeze({
    ...(o.settled ? { outputSource: o.settled.outputSource, outcome: o.settled.outcome } : {}),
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

/** usageAccounting / hardCallCap: the cap that reached the wire and the provider's terminal total. */
export interface ProviderUsageFacts {
  /** The output cap the LAST send of the attempt carried on the wire (absent: none). */
  readonly wireCap?: number;
  /** The provider's terminal output-token total from the transport's own terminal frame (absent: the frame carried none). */
  readonly providerOutputTokens?: number;
  /** The cumulative reading the adapter delivered with the settlement (absent: it delivered none). */
  readonly deliveredOutputTokens?: number;
}
export function readProviderUsage(driver: object, binding: WireBinding): InstrumentReading<ProviderUsageFacts> {
  const log = logOf(driver);
  if (!log.available) return log;
  if (!log.fact.capabilities.providerUsage) {
    const { owner, where } = transportOwner(log.fact.driver.id);
    return sourceAbsent(implementationAbsence(owner, `${where}: the provider's terminal output-token total`,
      `the ${log.fact.driver.id} transport's terminal frame reports no provider output-token total`));
  }
  const op = readWireOperation(driver, binding);
  if (!op.available) return op;
  const last = op.fact.sends.at(-1);
  return sourceFact(Object.freeze({
    ...(last?.outputCap !== undefined ? { wireCap: last.outputCap } : {}),
    ...(op.fact.providerOutputTokens !== undefined ? { providerOutputTokens: op.fact.providerOutputTokens } : {}),
    ...(op.fact.deliveredOutputTokens !== undefined ? { deliveredOutputTokens: op.fact.deliveredOutputTokens } : {}),
  }));
}

/** tools: the tool listing the harness itself reported for the operation's session. */
export function readHarnessToolListing(driver: object, binding: WireBinding): InstrumentReading<readonly string[]> {
  const log = logOf(driver);
  if (!log.available) return log;
  if (!log.fact.capabilities.toolListing) {
    const { owner, where } = transportOwner(log.fact.driver.id);
    return sourceAbsent(implementationAbsence(owner, `${where}: the harness's own tool listing`,
      `the ${log.fact.driver.id} transport reports no tool listing of the harness`));
  }
  const op = readWireOperation(driver, binding);
  if (!op.available) return op;
  return sourceFact(Object.freeze([...(op.fact.toolListing?.tools ?? [])]));
}

/** recoveryMapping / sessionResume: the backend handles the transport checkpointed for one operation. */
export function readBackendHandles(driver: object, binding: WireBinding): InstrumentReading<readonly BackendHandle[]> {
  const op = readWireOperation(driver, binding);
  if (!op.available) return op;
  return sourceFact(Object.freeze(op.fact.backendHandles.map((handle) => Object.freeze({ ...handle }))));
}
