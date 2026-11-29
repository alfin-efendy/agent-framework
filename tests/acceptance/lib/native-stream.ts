// Build a deterministic `claude -p --output-format stream-json` stdout for the
// offline native-rung fixtures (spec sections 9.7, 16; plan task T11).
//
// The `claude-cli` driver decodes the structured result from the TERMINAL message
// of the stream-json stream (a schema-bearing call reads the terminal
// `structured_output`, never free assistant text). These helpers produce the exact
// stream shape the real CLI emits, so the offline G-B native leg exercises the real
// driver and the real host validation with no model call. The real `claude` CLI is
// exercised as a live leg on the designated runner.

/** A stream-json line (the subset the native decoder reads). */
type StreamLine = Record<string, unknown>;

/** Build a stream-json stdout whose terminal result carries a `structured_output`. */
export function structuredStream(sessionId: string, structured: unknown): string {
  const lines: StreamLine[] = [
    { type: "system", subtype: "init", session_id: sessionId },
    {
      type: "assistant",
      session_id: sessionId,
      message: { role: "assistant", content: [{ type: "text", text: "producing a structured result" }] },
    },
    { type: "result", subtype: "success", is_error: false, session_id: sessionId, structured_output: structured },
  ];
  return lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
}

/** Build a stream-json stdout whose terminal result carries plain `result` text. */
export function textStream(sessionId: string, text: string): string {
  const lines: StreamLine[] = [
    { type: "system", subtype: "init", session_id: sessionId },
    { type: "result", subtype: "success", is_error: false, session_id: sessionId, result: text },
  ];
  return lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
}
