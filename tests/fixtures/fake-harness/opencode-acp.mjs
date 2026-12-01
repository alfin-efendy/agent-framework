#!/usr/bin/env bun
// A fake stand-in for `opencode acp` used only by the offline runtime conformance
// slice (spec sections 9.1, 9.7, 10, 12). It is a real command-line program the
// `acp-generic` driver drives through its transport seam, but it makes NO model
// call and NO network call. The real ACP connection is a persistent stdio
// session; this fake is deliberately simplified to one deterministic invocation
// per ACP operation (`session-new`, `tools-list`, `prompt`). The one piece of
// cross-invocation state a real session keeps — WHICH result tool was injected for
// THIS session, and the run/step/attempt it is scoped to — is persisted to a small
// session-state file under the work root, so `tools-list` and `prompt` genuinely
// depend on what `session-new` installed. That keeps the fixtures byte-deterministic
// and robust on Windows and Linux. The real persistent `opencode acp` connection is
// proven on the Windows acceptance runner (task T11); nothing here is a model.
//
// The injected descriptor arrives from the driver's `session/new` request's
// mcpServers (passed by the transport). A present, well-formed descriptor INSTALLS
// the one-shot result tool, scoped to the run/step/attempt it names. A missing or
// malformed descriptor installs NOTHING — a broken injection, which the authoritative
// live `tools/list` probe then exposes, failing the attempt.
//
// The `AFW_FAKE_ACP_MODE` environment variable selects the behaviour so one program
// covers the result-tool rung's known-good and known-bad references:
//   good             — the tool is installed and the prompt submits the outer
//                      envelope { runId, stepId, attemptId, result } bound to the
//                      INSTALLED scope.
//   broken-injection — the descriptor was withheld by the transport, so nothing is
//                      installed; the live tools/list is empty and the attempt fails.
//   absent-tool      — the tool IS installed (session/new advertises it) but the
//                      live tools/list hides it, proving the live probe — not the
//                      advertisement — gates the attempt.
//   text-no-tool     — the prompt returns assistant text that merely looks like
//                      JSON, with no tool submission (must fail; text is never
//                      accepted in place of the submission on the tool rung).
//   stale-submission — the prompt submits with a superseded attempt id derived from
//                      the installed scope (rejected).

import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import * as path from "node:path";

const subcommand = process.argv[2] ?? "";
const mode = process.env.AFW_FAKE_ACP_MODE ?? "good";
const stateDir = process.env.AFW_FAKE_ACP_STATE_DIR ?? "";

function emit(value) {
  process.stdout.write(JSON.stringify(value) + "\n");
}

function sanitize(value) {
  return String(value).replace(/[^A-Za-z0-9_.-]/g, "_");
}

function sessionPath(sessionId) {
  return path.join(stateDir, `${sanitize(sessionId)}.json`);
}

function readSession(sessionId) {
  if (!stateDir || !sessionId) return { installed: null };
  const file = sessionPath(sessionId);
  if (!existsSync(file)) return { installed: null };
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { installed: null };
  }
}

if (subcommand === "session-new") {
  // Install the injected result tool for this session when a well-formed descriptor
  // is present (a tool name AND the run/step/attempt scope it binds to). A withheld
  // or malformed descriptor installs nothing.
  const toolName = process.env.AFW_FAKE_ACP_INJECT_TOOL ?? "";
  const runId = process.env.AFW_FAKE_ACP_INJECT_RUNID ?? "";
  const stepId = process.env.AFW_FAKE_ACP_INJECT_STEPID ?? "";
  const attemptId = process.env.AFW_FAKE_ACP_INJECT_ATTEMPTID ?? "";
  const installed = toolName.length > 0 && attemptId.length > 0;
  // The session identity derives from the installed scope, so listing/submission for
  // this session are tied to what was injected for this attempt.
  const sessionId = installed ? `fake-acp-session-${sanitize(attemptId)}` : "fake-acp-session-broken";
  if (stateDir) {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      sessionPath(sessionId),
      JSON.stringify(
        installed ? { installed: toolName, endpoint: process.env.AFW_FAKE_ACP_ENDPOINT, sessionId, scope: { runId, stepId, attemptId } } : { installed: null },
      ),
    );
  }
  // session/new's advertised tools are NOT authoritative; advertise the installed
  // tool here even though the live tools/list is what gates the attempt.
  emit({ sessionId, reportedTools: installed ? [toolName] : [] });
  process.exit(0);
}

if (subcommand === "config") {
  const model = process.argv[3], effort = process.argv[4];
  emit({applied: !!model && !!effort, model, effort});
  process.exit(0);
}

if (subcommand === "tools-list") {
  const sessionId = process.env.AFW_FAKE_ACP_SESSION_ID ?? "";
  const session = readSession(sessionId);
  // The LIVE probe is authoritative: list the installed tool only when it was
  // actually installed for THIS session AND the mode does not hide it from the live
  // list (`absent-tool` models a tool advertised by session/new but not live-callable).
  const visible = session.installed && mode !== "absent-tool" ? [session.installed] : [];
  emit({ tools: visible, endpoint:session.endpoint });
  process.exit(0);
}

if (subcommand === "prompt") {
  const sessionId = process.env.AFW_FAKE_ACP_SESSION_ID ?? "";
  const session = readSession(sessionId);
  const promptText = process.env.AFW_FAKE_ACP_PROMPT ?? "";
  let result;
  try {
    result = process.env.AFW_FAKE_ACP_RESULT
      ? JSON.parse(process.env.AFW_FAKE_ACP_RESULT)
      : { lines: [`fake-acp:${promptText}`] };
  } catch {
    result = { lines: [`fake-acp:${promptText}`] };
  }

  if (!session.installed) {
    // No tool was installed for this session: the agent can only produce text, which
    // the tool rung must reject. An explicit AFW_FAKE_ACP_TEXT sets the exact terminal
    // text (for a schema-less call, whose text IS the settled value).
    const text = process.env.AFW_FAKE_ACP_TEXT;
    emit({ kind: "text", sessionId, turnId:"turn-1", text: text !== undefined ? text : JSON.stringify(result) });
    process.exit(0);
  }
  const scope = session.scope;
  if (mode === "text-no-tool") {
    // Assistant text that looks like valid JSON but is NOT a result-tool submission.
    emit({ kind: "text", sessionId, turnId:"turn-1", text: JSON.stringify(result) });
    process.exit(0);
  }
  if (mode === "stale-submission") {
    // Submit under a superseded attempt id derived from the INSTALLED scope.
    emit({
      kind: "result-tool", sessionId:session.sessionId, turnId:"turn-1", endpoint:session.endpoint,
      envelope: { runId: scope.runId, stepId: scope.stepId, attemptId: `${scope.attemptId}-superseded`, result },
    });
    process.exit(0);
  }
  // good: submit the outer envelope bound to the INSTALLED scope.
  emit({
    kind: "result-tool", sessionId:session.sessionId, turnId:"turn-1", endpoint:session.endpoint,
    envelope: { runId: scope.runId, stepId: scope.stepId, attemptId: scope.attemptId, result },
  });
  process.exit(0);
}

process.stderr.write(`fake opencode-acp: unknown subcommand "${subcommand}"\n`);
process.exit(2);
