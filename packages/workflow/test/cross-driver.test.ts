// One run executes BOTH legs of a gate-shaped (G-B) workflow (spec section 16).
// The supervisor loads the ESM workflow entrypoint (`export const meta` +
// `export default`) and resolves the driver/profile/model/effort PER `agent()`
// call, so a single run drives the native leg through the `claude-cli` driver and
// the ACP leg through the `acp-generic` driver. Proven offline with distinct
// counting scripted transports: each leg dispatches exactly once, and the
// journaled accepted output source is correct on each (native / result-tool).

import { offlineAcp, offlineClaude } from "./support/offline-drivers.ts";
import { ScriptedClaudeTransport } from "./support/native.ts";
import { ScriptedAcpTransport } from "./support/acp-transports.ts";
import { RecordingGitRunner } from "./support/git-runner.ts";
import { describe, expect, test } from "bun:test";
import { freshWorkRoot } from "./helpers.ts";
import {
  Supervisor,
  ClaudeCliDriver,
  AcpGenericDriver,
  Journal,
  recordsOfKind,
  readOnlyGrant,
  workspaceWriteGrant,
} from "../src/index.ts";
import * as path from "node:path";

const FILES = { type: "object", properties: { files: { type: "integer" } }, required: ["files"], additionalProperties: false };
const LINES = { type: "object", properties: { lines: { type: "integer" } }, required: ["lines"], additionalProperties: false };

// A gate-shaped workflow in the exported-entrypoint form the gate spec uses.
const GATE_WORKFLOW = `
export const meta = { phases: ['Scan'] };
const FILES = ${JSON.stringify(FILES)};
const LINES = ${JSON.stringify(LINES)};
export default async function () {
  const [native, acp] = await parallel([
    () => agent('Report the number of tracked files', { profile: 'native-reader', schema: FILES }),
    () => agent('Report the line count of README.md', { profile: 'acp-reader', schema: LINES }),
  ]);
  return { native: native, acp: acp };
}`;

describe("one run, both G-B legs (per-call driver resolution)", () => {
  test("the native leg dispatches claude-cli (native) and the ACP leg dispatches acp-generic (result-tool)", async () => {
    const nativeTransport = new ScriptedClaudeTransport(() => ({
      stdout: JSON.stringify({ type: "result", subtype: "success", structured_output: { files: 3 }, session_id: "s-native" }),
      code: 0,
    }));
    const acpTransport = new ScriptedAcpTransport({
      toolsPresent: true,
      reply: (req) => ({ kind: "result-tool", envelope: { runId: req.runId, stepId: req.stepId, attemptId: req.attemptId, result: { lines: 42 } } }),
    });
    const workRoot = freshWorkRoot("cross-driver");
    const supervisor = new Supervisor({
      workRoot,
      drivers: {
        "claude-cli": offlineClaude(nativeTransport),
        "acp-generic": offlineAcp(acpTransport, "tool"),
      },
      gitRunner: new RecordingGitRunner("c".repeat(40)),
      hostOS: "linux",
    });

    const result = await supervisor.run(
      {
        script: GATE_WORKFLOW,
        scriptId: "read-only-cross-driver",
        args: null,
        driverId: "claude-cli", // run default; the ACP leg selects acp-generic per call
        callerGrant: readOnlyGrant(),
        profiles: {
          "native-reader": { driverId: "claude-cli" },
          "acp-reader": { driverId: "acp-generic" },
        },
      },
      readOnlyGrant(),
    );

    expect(result.status).toBe("completed");
    expect(result.meta).toEqual({ phases: ["Scan"] });
    expect(result.value).toEqual({ native: { files: 3 }, acp: { lines: 42 } });

    // Distinct counting transports: exactly one call on each leg.
    expect(nativeTransport.calls.length).toBe(1);
    expect(acpTransport.events.filter((e) => e.startsWith("prompt")).length).toBe(1);

    // The journal attributes each dispatch to its own driver, and each settle
    // records the correct accepted output source.
    const records = new Journal(path.join(workRoot, "runs", result.runId, "journal.jsonl")).readAll();
    const dispatches = recordsOfKind(records, "dispatch");
    const settles = recordsOfKind(records, "settle");
    expect(dispatches.map((d) => d.driver).sort()).toEqual(["acp-generic", "claude-cli"]);
    const byCall = new Map(
      dispatches.map((d) => [d.opId, d.driver] as const),
    );
    const sourceOf = (driver: string) =>
      settles.find((s) => byCall.get(s.opId) === driver)!.outputSource;
    expect(sourceOf("claude-cli")).toBe("native");
    expect(sourceOf("acp-generic")).toBe("result-tool");
  });
});

test("the public supervisor refuses a writable Wave 3 fenced-capture writer that declares no bound write assignment before dispatch", async () => {
  // Wave 5 (W5-WRITER) replaced the Wave-4 stub with the real §7.3 admission check: a
  // checkout-only writer requires an enforceable operation-specific scope AND a runnable
  // pinned checker, resolved by the trusted supervisor from the `agent(prompt,{write})`
  // call before dispatch. This `agent('write')` call declares neither, so the writer is
  // refused fail-closed BEFORE any dispatch (zero transport calls) — the preserved
  // guarantee — now with the precise admission reason rather than the deferral placeholder.
  const transport = new ScriptedClaudeTransport(() => ({stdout:JSON.stringify({type:"result",result:"done"}),code:0}));
  const supervisor = new Supervisor({workRoot:freshWorkRoot("wave3-writer"),drivers:{worker:offlineClaude(transport)},
    gitRunner:new RecordingGitRunner(),hostOS:"windows"});
  const grant = workspaceWriteGrant();
  await expect(supervisor.run({scriptId:"writer",script:"export default async function(){return await agent('write')}",
    args:null,driverId:"worker",callerGrant:grant},grant)).rejects.toThrow(/requires a bound write assignment/);
  expect(transport.calls).toHaveLength(0);
});
