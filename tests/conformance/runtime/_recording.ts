// Recording-route helpers for the GATE-1 fixtures (spec sections 3.2, 5.B).
//
// GATE-1 runs with the `fake` driver AND recording in-process transports. These
// helpers drive the SHIPPED `claude-cli` (native terminal decode) and `acp-generic`
// (run/step/attempt result tool) drivers over the fake harness command-line
// programs under `tests/fixtures/fake-harness/`, as real child processes — so the
// structured-output rungs (native decode, result-tool receipt, plain-text
// settlement) are proven end to end, deterministically and offline, with no model
// call and no network. The real harness connections are proven on the Windows
// acceptance runner (GATE-2/GATE-3).

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import {
  Journal,
  Supervisor,
  readOnlyGrant,
  recordsOfKind,
  type RunResult,
} from "@afw/workflow";
import type { JournalRecord } from "@afw/schemas";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";
import { offlineAcp, offlineClaude } from "../../../packages/workflow/test/support/offline-drivers.ts";
import {
  SubprocessAcpTransport,
  SubprocessClaudeTransport,
  type FakeAcpMode,
} from "../../fixtures/fake-harness/transports.ts";
import { HOST_OS, gitDouble } from "./_support.ts";

function suiteRoot(): string {
  const base = path.join(resolveWorkRoot().workRoot, "suites", "conformance-runtime-recording");
  mkdirSync(base, { recursive: true });
  return base;
}

function freshRoot(label: string): string {
  return mkdtempSync(path.join(suiteRoot(), `${label}-`));
}

/** A run over a recording route plus its journal records and the transport observed. */
export interface RouteRef<T> {
  readonly result: RunResult;
  readonly records: JournalRecord[];
  readonly transport: T;
}

/** Settle records of a route run. */
export function routeSettles(records: JournalRecord[]): Extract<JournalRecord, { kind: "settle" }>[] {
  return recordsOfKind(records, "settle");
}

/** Run a workflow through the fake `claude` CLI (native structured-output rung). */
export async function runClaudeRoute(
  label: string,
  script: string,
  opts: { scriptPath?: string } = {},
): Promise<RouteRef<SubprocessClaudeTransport>> {
  const workRoot = freshRoot(label);
  const transport = new SubprocessClaudeTransport(opts.scriptPath ? { scriptPath: opts.scriptPath } : {});
  const supervisor = new Supervisor({
    workRoot,
    drivers: { "claude-cli": offlineClaude(transport) },
    gitRunner: gitDouble(),
    hostOS: HOST_OS,
  });
  const result = await supervisor.run(
    { script, scriptId: label, args: null, driverId: "claude-cli", callerGrant: readOnlyGrant() },
    readOnlyGrant(),
  );
  return { result, records: new Journal(path.join(workRoot, "runs", result.runId, "journal.jsonl")).readAll(), transport };
}

/** Run a workflow through the fake `opencode acp` CLI (run/step/attempt result-tool rung). */
export async function runAcpRoute(
  label: string,
  script: string,
  opts: { mode?: FakeAcpMode; result?: unknown; text?: string } = {},
): Promise<RouteRef<SubprocessAcpTransport>> {
  const workRoot = freshRoot(label);
  const stateDir = mkdtempSync(path.join(suiteRoot(), `${label}-acp-state-`));
  const transport = new SubprocessAcpTransport({
    stateDir,
    ...(opts.mode ? { mode: opts.mode } : {}),
    ...(opts.result !== undefined ? { result: opts.result } : {}),
    ...(opts.text !== undefined ? { text: opts.text } : {}),
  });
  const supervisor = new Supervisor({
    workRoot,
    drivers: { "acp-generic": offlineAcp(transport, "tool") },
    gitRunner: gitDouble(),
    hostOS: HOST_OS,
  });
  const result = await supervisor.run(
    { script, scriptId: label, args: null, driverId: "acp-generic", callerGrant: readOnlyGrant() },
    readOnlyGrant(),
  );
  return { result, records: new Journal(path.join(workRoot, "runs", result.runId, "journal.jsonl")).readAll(), transport };
}

/** Write a scripted-responses file for the fake claude CLI under the suite root. */
export function writeClaudeScript(label: string, script: unknown): string {
  const dir = mkdtempSync(path.join(suiteRoot(), `${label}-script-`));
  const file = path.join(dir, "script.json");
  writeFileSync(file, JSON.stringify(script));
  return file;
}
