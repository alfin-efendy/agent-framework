// The portable progress contract (spec section 9.8): a progress.schema-shaped
// card rendered by the supervisor from the state it ACTUALLY observed (never an
// invented outcome), using the closed action vocabulary, retrieved only through
// an authenticated status. Status reflects a completed run's terminal state and a
// blocked run's blocked count — not a hard-coded "running" line with zeros.

import { describe, expect, test } from "bun:test";
import { validate, type Approval, type Budget } from "@afw/schemas";
import { effectHarness, makeHarness, workspaceWriteGrant, syntheticPath } from "./helpers.ts";
import { renderProgressCard } from "../src/index.ts";
import { renderDurableProgressCard } from "../src/progress.ts";

const TWO_STEP = "async function run(){ const a = await agent('one'); const b = await agent('two'); return [a,b]; }";

describe("progress card", () => {
  test("a durable question or approval and its ledger project to the same run, revision and evidence", () => {
    const input = { runId: "run", entrypoint: "review", tasks: [], stagesRemaining: 1, worktrees: [], blockedCount: 1 };
    const evidence = { files: ["report.md"], verified: true };
    const pending: Approval = {
      kind: "pending", runId: "run", opId: "op", revision: "revision-2", evidence,
      target: { kind: "needs-input", question: "Which entry should change?" },
    };
    const ledger: Budget = {
      mode: "standalone", admissionUnit: "output-tokens", total: 10, spent: 4, reserved: 2, outstandingSources: [],
      sources: [{ runId: "run", opId: "op", sourceId: "worker", lastCounter: 4 }],
      observations: [
        { kind: "reservation", order: 0, treeId: "tree", runId: "run", opId: "op", amount: 6 },
        { kind: "debit", order: 1, runId: "run", opId: "op", amount: 4, counter: 4, source: "worker", evidenceRef: "terminal" },
      ],
    };
    const card = renderDurableProgressCard(input, { runId: "run", pending, ledger });
    expect(card.pendingItem).toEqual({ ...pending.target, opId: "op", revision: "revision-2", evidenceSoFar: evidence });
    expect(card.standaloneLedger).toEqual({ mode: "standalone", total: 10, spent: 4, remaining: 6 });
    expect(card.budget).toMatchObject({ mode: "standalone", remaining: 6, reserved: 2 });
    const gate = { ...pending, target: { kind: "approval-gate" as const, gateId: "publish" } };
    const unlimited = renderDurableProgressCard(input, { runId: "run", pending: gate, ledger: { ...ledger, total: null } });
    expect(unlimited.pendingItem).toEqual({ ...gate.target, opId: "op", revision: "revision-2", evidenceSoFar: evidence });
    expect(unlimited.standaloneLedger).toEqual({ mode: "standalone", total: null, spent: 4, remaining: null });
    expect(() => renderDurableProgressCard(input, { runId: "run", ledger: { ...ledger, spent: 3 } })).toThrow();
    expect(() => renderDurableProgressCard(input, { runId: "other", ledger })).toThrow();
    expect(() => renderDurableProgressCard(input, { runId: "run", pending: { ...pending, runId: "other" } })).toThrow();
    const decision: Approval = {
      kind: "decision", decision: "approve", runId: "run", opId: "op", revision: "revision-2",
      humanIdentity: "owner", runCapabilityDigest: "digest", target: gate.target,
    };
    expect(() => renderDurableProgressCard(input, { runId: "run", pending: decision })).toThrow();
  });
  test("renders exactly one decision target and verifies the standalone balance", () => {
    const base = { runId: "run-one", entrypoint: "demo", tasks: [], stagesRemaining: 1, budget: null, worktrees: [], blockedCount: 1 };
    const common = { opId: "op-one", revision: "rev-one", evidenceSoFar: "One change awaits review." };
    const question = { ...common, kind: "needs-input" as const, question: "Which file?" };
    const gate = { ...common, kind: "approval-gate" as const, gateId: "gate-one" };
    const unlimited = { mode: "standalone" as const, total: null, spent: 12, remaining: null };
    const overrun = { mode: "standalone" as const, total: 8, spent: 12, remaining: 0 };
    const plan = { phases: [{ name: "Review", stagesRemaining: 1 }] };
    expect(renderProgressCard({ ...base, pendingItem: question, standaloneLedger: unlimited, plan }))
      .toEqual({ ...base, pendingItem: question, standaloneLedger: unlimited, plan });
    expect(renderProgressCard({ ...base, pendingItem: gate, standaloneLedger: overrun }).pendingItem).toEqual(gate);
    expect(() => renderProgressCard({ ...base, standaloneLedger: { ...overrun, remaining: 2 } })).toThrow("remaining");
    for (const invalid of [{ ...question, gateId: "gate-one" }, { ...gate, question: "Which file?" }]) {
      expect(() => renderProgressCard({ ...base, pendingItem: invalid })).toThrow();
    }
    for (const invalid of [{ ...unlimited, remaining: 0 }, { ...overrun, remaining: null }]) {
      expect(validate("progress", { ...base, standaloneLedger: invalid }).ok).toBe(false);
    }
    expect(renderProgressCard(base)).toEqual(base);
  });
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
    const harness = effectHarness("progress-blocked");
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
