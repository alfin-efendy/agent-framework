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

function sessionIdOf(events: readonly StreamEvent[]): string | undefined {
  for (const event of events) {
    const id = event["session_id"];
    if (typeof id === "string" && id.length > 0) return id;
  }
  return undefined;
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
  const sessionId = sessionIdOf(events);
  const terminal = terminalResult(events);
  if (!terminal) {
    return { ok: false, reason: "no terminal result event in the stream-json stream" };
  }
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
  const sessionId = sessionIdOf(events);
  const terminal = terminalResult(events);
  if (!terminal) {
    return { ok: false, reason: "no terminal result event in the stream-json stream" };
  }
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
