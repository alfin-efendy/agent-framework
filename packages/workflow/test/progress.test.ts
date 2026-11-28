// The portable progress contract (spec section 9.8): a progress.schema-shaped
// card rendered by the supervisor from the state it ACTUALLY observed (never an
// invented outcome), using the closed action vocabulary, retrieved only through
// an authenticated status. Status reflects a completed run's terminal state and a
// blocked run's blocked count — not a hard-coded "running" line with zeros.

import { describe, expect, test } from "bun:test";
import { validate } from "@afw/schemas";
import { makeHarness, workspaceWriteGrant, syntheticPath } from "./helpers.ts";
import { renderProgressCard } from "../src/index.ts";

const WRITTEN_OP = {
  kind: "value" as const,
  value: "B",
  sideEffect: "written" as const,
  branch: "afw/x",
  commit: "deadbeef",
  checkerReceipt: { outcome: "pass", evidenceLevel: "verified", revision: 1, digest: "d1" },
  backendHandle: "handle-1",
};
const TWO_STEP = "async function run(){ const a = await agent('one'); const b = await agent('two'); return [a,b]; }";

describe("progress card", () => {
  test("renders a schema-valid card with budget null in standalone", () => {
    const card = renderProgressCard({
      runId: "run-1",
      entrypoint: "demo",
      tasks: [{ harness: "fake", model: "m", effort: "medium", elapsedMs: 120, state: "running", currentAction: "run command" }],
      stagesRemaining: 2,
      budget: null,
      worktrees: [syntheticPath("wt", "run-1", "main")],
      blockedCount: 0,
    });
    expect(validate("progress", card).ok).toBe(true);
    expect(card.budget).toBeNull();
  });

  test("the current action uses the closed vocabulary (no tool or product names)", () => {
    const vocab = ["read file", "edit file", "search content", "run command", "delegate", "ask the user"];
    for (const action of vocab) {
      const card = renderProgressCard({
        runId: "r",
        entrypoint: "e",
        tasks: [{ harness: "h", model: "m", effort: "low", elapsedMs: 0, state: "s", currentAction: action as never }],
        stagesRemaining: 0,
        budget: null,
        worktrees: [],
        blockedCount: 0,
      });
      expect(validate("progress", card).ok).toBe(true);
    }
  });

  test("status renders the TERMINAL state the supervisor observed (completed, not running)", async () => {
    const harness = makeHarness("progress-done");
    const result = await harness.supervisor.run(
      { script: "async function run(){ return await agent('x'); }", scriptId: "demo", args: null, driverId: "fake", callerGrant: workspaceWriteGrant(), profile: { model: "chosen-m", effort: "high" } },
      workspaceWriteGrant(),
    );
    const card = harness.supervisor.status(result.runId, result.capabilityToken);
    expect(validate("progress", card).ok).toBe(true);
    expect(card.runId).toBe(result.runId);
    // The observed terminal state is rendered, with the resolved model/effort —
    // never a fixed "running"/"default"/"medium" line.
    expect(card.tasks[0]!.state).toBe("completed");
    expect(card.tasks[0]!.model).toBe("chosen-m");
    expect(card.tasks[0]!.effort).toBe("high");
    expect(card.blockedCount).toBe(0);
    expect(() => harness.supervisor.status(result.runId, "nope")).toThrow(/run capability/);
  });

  test("status on a blocked run reports a non-zero blocked count and the blocked state", async () => {
    const harness = makeHarness("progress-blocked", {
      responses: { one: { kind: "value", value: "A" }, two: { ...WRITTEN_OP } },
    });
    const interrupted = await harness.supervisor.run(
      {
        script: TWO_STEP,
        scriptId: "two-step",
        args: null,
        driverId: "fake",
        callerGrant: workspaceWriteGrant(),
        faultOnEffect: { callIdentity: "call-1", when: "before-receipt" },
      },
      workspaceWriteGrant(),
    );
    const blocked = await harness.supervisor.resume(interrupted.runId, interrupted.capabilityToken, workspaceWriteGrant());
    expect(blocked.status).toBe("blocked");
    const card = harness.supervisor.status(blocked.runId, interrupted.capabilityToken);
    expect(validate("progress", card).ok).toBe(true);
    expect(card.blockedCount).toBeGreaterThan(0);
    expect(card.tasks[0]!.state).toBe("blocked");
  });
});
