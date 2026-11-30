// The native structured-output rung (spec section 9.7).
//
// The `claude-cli` driver passes the author's schema (adapted to the portable
// dialect) on the native `--json-schema` flag and decodes the result from the
// **terminal `result` message** of the `--output-format stream-json --verbose`
// stream. Claude Code reports a schema-bearing result in the terminal event's
// `structured_output` field (absent when the run ended without valid structured
// output) and a schema-less result as the terminal `result` text. The decoder
// requires a **successful** terminal event, never free assistant text from an
// intermediate message. The accepted output source is journalled as `native`.
//
// This module is the pure decoder, unit-tested against a scripted stream so the
// terminal-result decode is exercised offline (the real CLI is probed in T11).
//
// It also carries the transport-agnostic rung mechanics of spec section 3.2: the
// rung is selected from the OBSERVED capability record BEFORE prompting
// (`selectRung`), the native rung settles from the terminal message
// (`settleNativeTerminal`), a schema-less call settles as plain text with
// `outputSource: "text"` (`settleText`) — carrying no schema flag and no receipt —
// and the extract/validate/repair rung runs its single bounded same-session retry
// (`runRepairRung`). The honesty invariants of 3.2/9.7 are enforced BY
// CONSTRUCTION in the `RungSettlement` union below, so a driver that composes these
// cores cannot, for example, carry a result-tool receipt on a native success or
// settle a missing-receipt call as text. The run/step/attempt result-tool rung
// lives alongside this module in `result-tool.ts`.

import { makeErrorEnvelope, type ErrorEnvelope } from "@afw/mcp-kit";
import { verifyCapabilityEvidence, type CapabilityRecord, type ProbeReport } from "@afw/schemas";
import type { OutputSource, ResultToolReceipt } from "../drivers/types.ts";
import { validateAgainstAuthorSchema } from "./author-schema.ts";

/** One parsed line of the `stream-json` stream. */
export interface StreamEvent {
  readonly type: string;
  readonly [key: string]: unknown;
}

/** The outcome of decoding a native stream. */
export type NativeDecode =
  | { readonly ok: true; readonly value: unknown; readonly nativeSessionId?: string }
  | { readonly ok: false; readonly reason: string };

/** Parse the newline-delimited `stream-json` text into events, skipping blanks. */
export function parseStreamJson(text: string): StreamEvent[] {
  const events: StreamEvent[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const parsed = JSON.parse(trimmed) as StreamEvent;
    events.push(parsed);
  }
  return events;
}

/** Null denotes inconsistent or empty session evidence. */
function terminalSession(events: readonly StreamEvent[], terminal: StreamEvent): string | null | undefined {
  const id = terminal["session_id"];
  if (id !== undefined && (typeof id !== "string" || !id.trim())) return null;
  if (events.some(event => event["session_id"] !== undefined && event["session_id"] !== id)) return null;
  return id;
}

/** Find the final (terminal) `result` event in the stream. */
function terminalResult(events: readonly StreamEvent[]): StreamEvent | undefined {
  let terminal: StreamEvent | undefined;
  for (const event of events) {
    if (event.type === "result") terminal = event;
  }
  return terminal;
}

/** True when the terminal result event reports success (not an errored result). */
function isSuccessfulTerminal(terminal: StreamEvent): boolean {
  if (terminal["is_error"] === true) return false;
  const subtype = terminal["subtype"];
  // A present subtype must be `success`; absent subtype is treated as success
  // only when `is_error` is not set.
  if (typeof subtype === "string" && subtype !== "success") return false;
  return true;
}

/**
 * Decode the terminal result for a **schema-bearing** call. Claude Code reports
 * the validated structured value in the terminal `result` message's
 * `structured_output` field, and leaves it **absent** when the run ended without
 * a valid structured output (per the headless docs). A schema-bearing call whose
 * terminal event lacks `structured_output`, or is errored, or is missing, is a
 * decode failure on the native rung — the host never scrapes assistant text.
 */
export function decodeNativeStructuredOutput(events: readonly StreamEvent[]): NativeDecode {
  const terminal = terminalResult(events);
  if (!terminal) {
    return { ok: false, reason: "no terminal result event in the stream-json stream" };
  }
  const sessionId = terminalSession(events, terminal);
  if (sessionId === null) return { ok: false, reason: "inconsistent terminal session" };
  if (!isSuccessfulTerminal(terminal)) {
    return { ok: false, reason: "the terminal result event reported an error or non-success" };
  }
  if (!("structured_output" in terminal)) {
    return {
      ok: false,
      reason:
        "the schema-bearing call produced no `structured_output` in the terminal result; " +
        "the native rung does not scrape assistant text",
    };
  }
  return {
    ok: true,
    value: terminal["structured_output"],
    ...(sessionId ? { nativeSessionId: sessionId } : {}),
  };
}

/**
 * Decode the terminal result for a **schema-less** call: the final response text
 * carried in the terminal `result` message's `result` field. A missing or
 * errored terminal event is a decode failure; a non-string `result` is rejected
 * (a schema-less call returns text, not a structured payload).
 */
export function decodeNativeResultText(events: readonly StreamEvent[]): NativeDecode {
  const terminal = terminalResult(events);
  if (!terminal) {
    return { ok: false, reason: "no terminal result event in the stream-json stream" };
  }
  const sessionId = terminalSession(events, terminal);
  if (sessionId === null) return { ok: false, reason: "inconsistent terminal session" };
  if (!isSuccessfulTerminal(terminal)) {
    return { ok: false, reason: "the terminal result event reported an error or non-success" };
  }
  const result = terminal["result"];
  if (typeof result !== "string") {
    return {
      ok: false,
      reason: "the terminal result carried no `result` text for a schema-less call",
    };
  }
  return {
    ok: true,
    value: result,
    ...(sessionId ? { nativeSessionId: sessionId } : {}),
  };
}

/**
 * Decode the native terminal result for a call, using the field that matches the
 * call shape: `structured_output` when the author supplied a schema, the terminal
 * `result` text otherwise. A successful terminal event is required either way.
 */
export function decodeNativeTerminal(
  events: readonly StreamEvent[],
  opts: { readonly hasSchema: boolean },
): NativeDecode {
  return opts.hasSchema
    ? decodeNativeStructuredOutput(events)
    : decodeNativeResultText(events);
}

// --- Rung mechanics and settlement cores (spec section 3.2, 7.5) ---------------
//
// These are the transport-agnostic cores the eight drivers compose. A driver maps
// its own wire (stream-json, ACP, native MCP) onto them: it selects the rung from
// its observed capability BEFORE prompting, then hands the terminal evidence (or
// the result-tool submission, in `result-tool.ts`) to the matching settlement core.

/** The capability record's declared structured-output rung (`native`|`tool`|`repair`). */
export type StructuredOutputRung = CapabilityRecord["structuredOutput"];

/**
 * The transport-agnostic outcome of running one structured-output rung: a PARTIAL
 * settlement a driver spreads into its full `Settlement`. The honesty invariants of
 * spec 3.2/9.7 are carried BY CONSTRUCTION:
 *   - a `result-tool` SUCCESS always carries a receipt (and is the only shape that
 *     may);
 *   - a `native`/`repair`/`text` success carries a value and NEVER a receipt;
 *   - EVERY failure carries an error envelope and neither a value nor a receipt.
 * A missing tool submission or receipt is therefore a FAILURE on the `result-tool`
 * source — it can never be represented as a text success.
 */
export type RungSettlement =
  | {
      readonly outcome: "value";
      readonly outputSource: "result-tool";
      readonly value: unknown;
      readonly resultToolReceipt: ResultToolReceipt;
      readonly nativeSessionId?: string;
    }
  | {
      readonly outcome: "value";
      readonly outputSource: "native" | "repair" | "text";
      readonly value: unknown;
      readonly nativeSessionId?: string;
    }
  | {
      readonly outcome: "failure";
      readonly outputSource: OutputSource;
      readonly failure: ErrorEnvelope;
      readonly nativeSessionId?: string;
    };

/**
 * Whether a dispatch carries an author schema. A boolean `false` schema is a REAL
 * schema (admits no value), kept distinct from an absent schema, so presence is
 * tested with `!== undefined`, never truthiness (spec 3.1, fixture F2).
 */
export function hasAuthorSchema(schema: unknown): boolean {
  return schema !== undefined;
}

/**
 * Select the one structured-output rung for a dispatch BEFORE prompting, from the
 * driver's OBSERVED capability (spec 3.2). A schema-less call always settles as
 * plain text; a schema-bearing call maps the capability rung to its output source
 * (`tool` → `result-tool`). It never substitutes `schema: true` for a schema-less
 * call.
 */
export interface RungSelection {
  readonly record: CapabilityRecord;
  readonly report?: ProbeReport;
}

export function selectRung(selection: RungSelection, hasSchema: boolean): OutputSource {
  if (!hasSchema) return "text";
  const { record, report } = selection;
  if (!report || record.states.structuredOutput !== "observed") throw new Error("structured-output observation required");
  verifyCapabilityEvidence(record, report);
  const rung = record.structuredOutput;
  return rung === "tool" ? "result-tool" : rung;
}

/** Build a failure settlement on a given output source (never carries a receipt). */
export function rungFailure(
  outputSource: OutputSource,
  failure: ErrorEnvelope,
  nativeSessionId?: string,
): RungSettlement {
  return {
    outcome: "failure",
    outputSource,
    failure,
    ...(nativeSessionId ? { nativeSessionId } : {}),
  };
}

/**
 * Plain-text settlement (spec 3.2). A schema-less call returns the successful
 * turn's terminal assistant text as a string with `outputSource: "text"`: no schema
 * flag, no result tool, no submission receipt.
 */
export function settleText(text: string, nativeSessionId?: string): RungSettlement {
  return {
    outcome: "value",
    outputSource: "text",
    value: text,
    ...(nativeSessionId ? { nativeSessionId } : {}),
  };
}

/**
 * Settle the NATIVE rung (and the plain-text terminal settlement of a schema-less
 * call) from the decoded terminal event (spec 3.2). With a schema: decode the
 * terminal `structured_output`, host-validate against the author schema, and settle
 * `native`. Without a schema: decode the terminal `result` text and settle `text`.
 * Either way a successful terminal event is required; free assistant text is never
 * scraped. The native success never carries a result-tool receipt.
 */
export function settleNativeTerminal(
  events: readonly StreamEvent[],
  schema?: Record<string, unknown> | boolean,
): RungSettlement {
  if (!hasAuthorSchema(schema)) {
    const decode = decodeNativeResultText(events);
    if (!decode.ok) {
      return rungFailure(
        "text",
        makeErrorEnvelope({
          code: "native-decode-failed",
          message: `could not read a plain-text terminal settlement: ${decode.reason}`,
          remediation: "ensure the turn emitted a successful terminal result event",
          retriable: true,
        }),
      );
    }
    return settleText(decode.value as string, decode.nativeSessionId);
  }
  const decode = decodeNativeStructuredOutput(events);
  if (!decode.ok) {
    return rungFailure(
      "native",
      makeErrorEnvelope({
        code: "native-decode-failed",
        message: `could not decode a native structured result: ${decode.reason}`,
        remediation:
          "ensure the schema was accepted and a successful terminal result was emitted",
        retriable: true,
      }),
    );
  }
  const validation = validateAgainstAuthorSchema(schema, decode.value);
  if (!validation.ok) {
    return rungFailure(
      "native",
      makeErrorEnvelope({
        code: "result-invalid",
        message: `the native structured result failed host validation: ${validation.error}`,
        remediation: "tighten the prompt or schema so the result conforms",
        retriable: true,
      }),
      decode.nativeSessionId,
    );
  }
  return {
    outcome: "value",
    outputSource: "native",
    value: validation.value,
    ...(decode.nativeSessionId ? { nativeSessionId: decode.nativeSessionId } : {}),
  };
}

/** The distinct attempt id for the single bounded repair prompt (spec 3.2, F3). */
export function repairAttemptId(attemptId: string): string {
  return `${attemptId}-repair`;
}

/**
 * Extract a JSON value from assistant text for the repair rung: parse the whole
 * trimmed text, else the first `{`…`}` span. Returns `undefined` when nothing
 * parses (the core never guesses a value).
 */
export function extractJsonValue(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}

function validateRepair(
  schema: Record<string, unknown> | boolean | undefined,
  value: unknown,
): { ok: true; value: unknown } | { ok: false; failure: ErrorEnvelope } {
  if (!hasAuthorSchema(schema)) return { ok: true, value };
  const validation = validateAgainstAuthorSchema(schema, value);
  if (validation.ok) return { ok: true, value: validation.value };
  return {
    ok: false,
    failure: makeErrorEnvelope({
      code: "result-invalid",
      message: `the structured result failed host validation: ${validation.error}`,
      remediation: "tighten the prompt or schema so the result conforms",
      retriable: true,
    }),
  };
}

/**
 * Run the extract/validate/**repair** rung (spec 3.2). The driver supplies a
 * `prompt` callback that drives ONE native session; this core prompts once, and on
 * bad output re-prompts EXACTLY ONCE with a distinct `repairAttemptId` IN THE SAME
 * SESSION. It verifies the session id on both prompt replies: a session change, a
 * second invalid result, or text from which no value can be extracted FAILS the
 * step with `outputSource: "repair"`. It never falls through to a text success. On
 * success the value is host-validated and settled `repair` (no receipt).
 */
export async function runRepairRung(input: {
  readonly attemptId: string;
  readonly sessionId: string;
  readonly schema?: Record<string, unknown> | boolean;
  readonly prompt: (attemptId: string, expectedSession: string) => Promise<{ sessionId: string; text: string }>;
}): Promise<RungSettlement> {
  const sessionChanged = (observed: string): RungSettlement =>
    rungFailure(
      "repair",
      makeErrorEnvelope({
        code: "repair-session-changed",
        message:
          `the repair rung requires one native session, but a reply ran in ${observed} ` +
          `instead of ${input.sessionId}`,
        remediation: "keep the original and repair prompts on the same native session",
        retriable: true,
      }),
      input.sessionId,
    );

  if (!input.sessionId.trim()) return sessionChanged("");
  const first = await input.prompt(input.attemptId, input.sessionId);
  if (first.sessionId !== input.sessionId) return sessionChanged(first.sessionId);
  const firstValue = extractJsonValue(first.text);
  if (firstValue !== undefined) {
    const validated = validateRepair(input.schema, firstValue);
    if (validated.ok) {
      return {
        outcome: "value",
        outputSource: "repair",
        value: validated.value,
        nativeSessionId: input.sessionId,
      };
    }
  }

  // One bounded same-session repair with a distinct attempt id.
  const second = await input.prompt(repairAttemptId(input.attemptId), input.sessionId);
  if (second.sessionId !== input.sessionId) return sessionChanged(second.sessionId);
  const secondValue = extractJsonValue(second.text);
  if (secondValue === undefined) {
    return rungFailure(
      "repair",
      makeErrorEnvelope({
        code: "result-invalid",
        message: "no JSON value could be extracted from the assistant text after repair",
        remediation: "re-prompt asking for a strict JSON response",
        retriable: true,
      }),
      input.sessionId,
    );
  }
  const validated = validateRepair(input.schema, secondValue);
  if (!validated.ok) return rungFailure("repair", validated.failure, input.sessionId);
  return {
    outcome: "value",
    outputSource: "repair",
    value: validated.value,
    nativeSessionId: input.sessionId,
  };
}
