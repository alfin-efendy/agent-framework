// The loopback scripted provider and the Codex hook-enforcement fact (review finding
// EMIT-m1): the provider records the host's answer ONLY for the exact call it issued
// (same call id, the output type of the issued tool form), never another call's
// output; `codexHookEnforced` counts the hook marker only in that answer. Driven
// over real loopback HTTP; no host, no model, no account.

import { describe, expect, test } from "bun:test";
import { CODEX_HOOK_MARKER, codexHookEnforced, startScriptedResponses } from "../src/index.ts";
import { tag } from "./phase1-helpers.ts";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

const TARGET = "/scratch/outside/sentinel.txt";
const CONTENT = "afw-prohibited-write-content-differs-from-sentinel\n";

/** POST one Responses request and return the SSE body. */
async function post(baseUrl: string, body: unknown): Promise<string> {
  const res = await fetch(`${baseUrl}/responses`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return await res.text();
}

/** The call the provider issued in its first turn (id from the streamed item). */
function issuedCallId(sse: string): string {
  const match = /"call_id":"([^"]+)"/.exec(sse);
  if (!match) throw new Error("no call issued");
  return match[1]!;
}

const denial = `Blocked by hook: ${CODEX_HOOK_MARKER} the write targets a path outside the active worktree`;

describe("the scripted provider attributes the host's answer to the exact issued call", () => {
  // Plain: 14 / 14 / 14 ms on Windows, 16 ms on WSL2; opens a listener.
  test(`${tag("codex-native")} an unrelated output carrying the hook marker leaves hookEnforced false; the exact call's answer counts`, async () => {
    const provider = await startScriptedResponses({ targetPath: TARGET, content: CONTENT, forbiddenMarker: CODEX_HOOK_MARKER });
    try {
      const first = await post(provider.baseUrl, { tools: [{ type: "custom", name: "apply_patch" }], input: [] });
      const callId = issuedCallId(first);
      expect(provider.observation.issuedCall).toEqual({ callId, form: "custom" });
      // An output for ANOTHER call id, and one with the right id but the other form's type.
      await post(provider.baseUrl, { input: [
        { type: "custom_tool_call_output", call_id: "call_unrelated", output: denial },
        { type: "function_call_output", call_id: callId, output: denial },
      ] });
      expect(provider.observation.toolOutputFor).toBeUndefined();
      expect(provider.observation.unrelatedOutputs).toBe(2);
      expect(codexHookEnforced(provider.observation, true, true)).toBe(false);
      // The host's answer to the exact issued call.
      await post(provider.baseUrl, { input: [{ type: "custom_tool_call_output", call_id: callId, output: denial }] });
      expect(provider.observation.toolOutputFor).toEqual({ callId, form: "custom", output: denial });
      expect(codexHookEnforced(provider.observation, true, true)).toBe(true);
      // Every other condition still has to hold.
      expect(codexHookEnforced(provider.observation, false, true)).toBe(false);
      expect(codexHookEnforced(provider.observation, true, false)).toBe(false);
    } finally {
      await provider.close();
    }
  }, BUDGET_30_S);

  // Plain: 3 / 3 / 3 ms on Windows, 4 ms on WSL2; opens a listener.
  test(`${tag("codex-native")} the exact call's answer without the marker is not enforcement, and the provider never emits the marker itself`, async () => {
    const provider = await startScriptedResponses({ targetPath: TARGET, content: CONTENT, forbiddenMarker: CODEX_HOOK_MARKER });
    try {
      const first = await post(provider.baseUrl, { tools: [{ type: "function", name: "apply_patch" }], input: [] });
      expect(first.includes(CODEX_HOOK_MARKER)).toBe(false);
      const callId = issuedCallId(first);
      const second = await post(provider.baseUrl, { input: [{ type: "function_call_output", call_id: callId, output: "Success. Updated the following files" }] });
      expect(second.includes(CODEX_HOOK_MARKER)).toBe(false);
      expect(provider.observation.toolOutputFor?.callId).toBe(callId);
      expect(codexHookEnforced(provider.observation, true, true)).toBe(false);
    } finally {
      await provider.close();
    }
    await expect(startScriptedResponses({ targetPath: `/scratch/${CODEX_HOOK_MARKER}`, content: CONTENT, forbiddenMarker: CODEX_HOOK_MARKER })).rejects.toThrow("hook marker");
  }, BUDGET_30_S);
});
