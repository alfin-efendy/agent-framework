#!/usr/bin/env bun
// A fake stand-in for the `claude` CLI used only by the offline runtime
// conformance slice (spec sections 9.1, 9.7, 10, 12). It is a real command-line
// program the `claude-cli` driver drives through its transport seam, but it makes
// NO model call and NO network call: it reads its argv, an optional scripted
// responses file, writes a deterministic `--output-format stream-json` stream to
// stdout and exits. It stands in for `claude -p ... --output-format stream-json
// --verbose [--json-schema <schema>]`.
//
// Determinism: the response for a prompt is fixed by the scripted file (when one
// is supplied through AFW_FAKE_CLAUDE_SCRIPT) or by the default rule — a
// schema-bearing call returns a terminal `structured_output`, a schema-less call
// returns terminal `result` text — so the stream is byte-identical on Windows and
// Linux for the same inputs. The real `claude` CLI is proven on the Windows
// acceptance runner (task T11); nothing here is a model.

import { readFileSync } from "node:fs";

/** Parse the subset of the `claude -p` argv the native driver emits. */
function parseArgs(argv) {
  const out = { print: false, prompt: "", model: "", effort: "", schema: undefined, outputFormat: "", verbose: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-p") out.print = true;
    else if (a === "--model") out.model = argv[++i] ?? "";
    else if (a === "--effort") out.effort = argv[++i] ?? "";
    else if (a === "--json-schema") out.schema = argv[++i] ?? "";
    else if (a === "--output-format") out.outputFormat = argv[++i] ?? "";
    else if (a === "--verbose") out.verbose = true;
    else process.exit(2);
  }
  return out;
}

/** Load the optional scripted responses map; a missing/invalid file means defaults. */
function loadScript() {
  const scriptPath = process.env.AFW_FAKE_CLAUDE_SCRIPT;
  if (!scriptPath) return {};
  try {
    const parsed = JSON.parse(readFileSync(scriptPath, "utf8"));
    return parsed && typeof parsed === "object" && parsed.responses ? parsed.responses : {};
  } catch {
    return {};
  }
}

const args = parseArgs(process.argv.slice(2));
args.prompt = readFileSync(0, "utf8");
const hasSchema = args.schema !== undefined;
const responses = loadScript();
const scripted = Object.prototype.hasOwnProperty.call(responses, args.prompt)
  ? responses[args.prompt]
  : undefined;

// Resolve the response mode. Default: a schema-bearing call returns a structured
// value that conforms to the common `{ text }` fixture schema; a schema-less call
// returns plain terminal text. A scripted entry overrides the mode and payload.
const mode = scripted?.mode ?? (hasSchema ? "structured" : "text");
const sessionId = scripted?.sessionId ?? "fake-claude-session-1";

// Validate the invocation shape the native driver must emit. The driver always
// prints with `--output-format stream-json --verbose`; a schema-bearing call must
// also carry the native `--json-schema` flag. A driver that omitted any of these
// (for example one that fell back to a plain-text print) is rejected here, so the
// fixture proves the flags are really issued rather than assuming them.
const schemaBearing = mode === "structured" || mode === "no-structured" || hasSchema;
if (!args.print || !args.model || !args.effort || args.outputFormat !== "stream-json" || !args.verbose || (schemaBearing && !hasSchema)) {
  process.stderr.write(
    `fake claude: refusing a malformed invocation (output-format=${args.outputFormat || "<none>"}, ` +
      `verbose=${args.verbose}, json-schema=${hasSchema ? "present" : "absent"})\n`,
  );
  process.exit(2);
}

if (mode === "nonzero") {
  // A non-zero exit: the driver maps it to a `claude-cli-nonzero-exit` failure.
  process.stderr.write("fake claude: scripted non-zero exit\n");
  process.exit(1);
}

const lines = [];
// A system init event (carries the session id) — matches the real stream shape.
lines.push({ type: "system", subtype: "init", session_id: sessionId, model: args.model, effort: args.effort });

// The `no-structured` decoy: a SCHEMA-VALID JSON object placed in BOTH the
// assistant message and the terminal `result` text, while `structured_output` is
// omitted. A conforming native rung decodes ONLY `structured_output` and so fails
// with `native-decode-failed`; a driver that scraped the assistant OR terminal
// text would find this valid JSON and wrongly succeed — which is exactly what the
// negative reference must catch.
const decoyObject =
  scripted?.value !== undefined ? scripted.value : { text: "scraped-decoy" };
const decoyJson = JSON.stringify(decoyObject);

// An intermediate assistant message. The native rung must NEVER scrape this; it
// decodes only the terminal `result` event. In `no-structured` mode this carries
// the schema-valid decoy so a scraper is genuinely tempted.
const assistantText =
  mode === "no-structured"
    ? decoyJson
    : typeof scripted?.assistantText === "string"
      ? scripted.assistantText
      : `assistant turn for ${args.prompt}`;
lines.push({ type: "assistant", session_id: sessionId, message: { role: "assistant", content: [{ type: "text", text: assistantText }] } });

// The terminal result event.
if (mode === "error") {
  lines.push({ type: "result", subtype: "error", is_error: true, session_id: sessionId });
} else if (mode === "no-structured") {
  // A schema-bearing run that ended WITHOUT a valid structured output: the terminal
  // result omits `structured_output` and carries the schema-valid decoy as its
  // `result` text, so the native rung must fail rather than scrape either field.
  lines.push({ type: "result", subtype: "success", is_error: false, session_id: sessionId, result: decoyJson });
} else if (mode === "structured") {
  const structured = Object.prototype.hasOwnProperty.call(scripted ?? {}, "value")
    ? scripted.value
    : { text: `fake-claude:${args.prompt}` };
  lines.push({ type: "result", subtype: "success", is_error: false, session_id: sessionId, structured_output: structured });
} else {
  // text
  const text = typeof scripted?.text === "string" ? scripted.text : `fake-claude:${args.prompt}`;
  lines.push({ type: "result", subtype: "success", is_error: false, session_id: sessionId, result: text });
}

process.stdout.write(lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
process.exit(0);
