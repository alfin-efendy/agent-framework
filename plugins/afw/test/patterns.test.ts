// Tier-1 conformance for the saved pattern-library workflows (spec section 11).
//
// Each of the seven saved workflows is a real `workflow()` script. These tests run
// every one through the SHIPPED runtime's public sandbox (`runSandbox` from
// @afw/workflow) against a deterministic, in-process scripted driver — the `fake`
// driver's role: no model call, no clock, no network — and assert that it produces
// its declared output contract exactly. Running each shipped `workflow.js` also
// proves it passes the real static preflight (spec 4.2): a rejected script would
// come back `failed` / `preflightFailed`.
//
// Two discipline rules (spec section 11) are exercised offline here:
//   - adversarial verify (and the effect-accepting patterns) never rest acceptance
//     on a worker's own claim — the decision comes from an independent check; and
//   - cross-model validate refuses, before any dispatch, when the producer and
//     reviewer resolve to the SAME model family. The LIVE check of the actual
//     observed producer/reviewer identities, and its same-family negative control,
//     are deferred to GATE-3 (wave 6); that is stated here, not faked.
//
// The runtime is composed through the public barrels (the files `@afw/workflow` and
// `@afw/compaction` resolve to): this plugin package declares only `@afw/schemas`,
// so the barrels are reached by path, exactly as this suite already reaches
// `scripts/env-bootstrap.ts` — only public, exported symbols are used.

import { describe, expect, test } from "bun:test";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import {
  runSandbox,
  type SandboxHost,
  type AgentCall,
  type AgentReply,
} from "../../../packages/workflow/src/index.ts";
import { createRedactor } from "../../../packages/compaction/src/index.ts";

const WORKFLOWS_DIR = join(import.meta.dir, "..", "workflows");
const PATTERNS = [
  "adversarial-verify",
  "perspective-diverse-verify",
  "judge-panel",
  "loop-until-dry",
  "completeness-critic",
  "cross-model-validate",
  "advisor-executor",
] as const;

const VERDICTS = ["accept", "revise", "reject", "escalate", "abstain"];

function workflowSource(name: string): string {
  return readFileSync(join(WORKFLOWS_DIR, name, "workflow.js"), "utf8");
}

type Responder = (call: AgentCall, nth: number) => AgentReply;

interface BudgetConfig {
  readonly total: number | null;
  readonly costPerCall?: number;
}

/**
 * A deterministic in-process host: a scripted responder stands in for the `fake`
 * driver, an identity redactor from @afw/compaction, and the all-or-none budget
 * triple the sandbox requires (unbounded unless a finite total is given).
 */
function makeHost(responder: Responder, budget: BudgetConfig = { total: null }): {
  host: SandboxHost;
  calls: AgentCall[];
} {
  const calls: AgentCall[] = [];
  const total = budget.total;
  const cost = budget.costPerCall ?? 1;
  let spent = 0;
  const host: SandboxHost = {
    redactor: createRedactor(),
    admit() {
      /* no admission gate: these patterns bound themselves (budget reads, round caps). */
    },
    async dispatch(call: AgentCall): Promise<AgentReply> {
      const nth = calls.length;
      calls.push(call);
      const reply = responder(call, nth);
      if (reply.ok) spent += cost;
      return reply;
    },
    budgetTotal: () => total,
    budgetSpent: () => spent,
    budgetRemaining: () => (total === null ? Infinity : Math.max(0, total - spent)),
  };
  return { host, calls };
}

async function runPattern(
  name: string,
  args: unknown,
  responder: Responder,
  budget?: BudgetConfig,
): Promise<{ value: unknown; failed: boolean; error: string | undefined; calls: AgentCall[] }> {
  const { host, calls } = makeHost(responder, budget);
  const res = await runSandbox(workflowSource(name), args, host);
  return { value: res.value, failed: res.failed, error: res.error, calls };
}

/** The verbatim profile label on a dispatched call (the role selector). */
function profileOf(call: AgentCall): string {
  const p = call.opts["profile"];
  return typeof p === "string" ? p : "";
}
function phaseOf(call: AgentCall): string {
  const p = call.opts["phase"];
  return typeof p === "string" ? p : "";
}

// --- Each saved workflow is a valid workflow() script -------------------------

describe("every saved pattern workflow exists and passes the real static preflight", () => {
  for (const name of PATTERNS) {
    test(`${name}/workflow.js exists`, () => {
      expect(existsSync(join(WORKFLOWS_DIR, name, "workflow.js"))).toBe(true);
      expect(existsSync(join(WORKFLOWS_DIR, name, "WORKFLOW.md"))).toBe(true);
    });
  }

  test("the library GUIDE.md ships", () => {
    expect(existsSync(join(WORKFLOWS_DIR, "GUIDE.md"))).toBe(true);
  });
});

// --- 1. Adversarial verify ----------------------------------------------------

describe("adversarial-verify", () => {
  test("produces its output contract; acceptance follows the ADVERSARY, not the producer's claim", async () => {
    // The producer self-claims `accept`, but the adversary finds a defect and
    // returns `reject`: acceptance must be false (never the producer's claim).
    const responder: Responder = (call) => {
      if (phaseOf(call) === "Produce") return { ok: true, value: { verdict: "accept" } };
      return { ok: true, value: { verdict: "reject", defects: ["unchecked edge case"] } };
    };
    const { value, failed, calls } = await runPattern(
      "adversarial-verify",
      { task: "harden the parser", roles: { producer: "tier-deep", adversary: "tier-deep" } },
      responder,
    );
    expect(failed).toBe(false);
    expect(value).toEqual({
      pattern: "adversarial-verify",
      task: "harden the parser",
      producerClaim: "accept",
      adversaryVerdict: "reject",
      defects: ["unchecked edge case"],
      accepted: false,
      basis: "independent-adversary-and-trusted-checker",
    });
    expect(calls.map(phaseOf)).toEqual(["Produce", "Attack"]);
  });

  test("accepts only when the independent adversary accepts", async () => {
    const responder: Responder = (call) =>
      phaseOf(call) === "Produce"
        ? { ok: true, value: { verdict: "revise" } } // producer is unsure
        : { ok: true, value: { verdict: "accept", defects: [] } }; // adversary clears it
    const { value } = await runPattern(
      "adversarial-verify",
      { task: "t", roles: { producer: "p", adversary: "a" } },
      responder,
    );
    const out = value as { accepted: boolean; adversaryVerdict: string; producerClaim: string };
    expect(out.accepted).toBe(true);
    expect(out.adversaryVerdict).toBe("accept");
    expect(out.producerClaim).toBe("revise");
  });

  test("a worker failure normalizes to escalate and is not accepted", async () => {
    const responder: Responder = (call) =>
      phaseOf(call) === "Produce" ? { ok: true, value: { verdict: "accept" } } : { ok: false };
    const { value } = await runPattern(
      "adversarial-verify",
      { task: "t", roles: { producer: "p", adversary: "a" } },
      responder,
    );
    const out = value as { accepted: boolean; adversaryVerdict: string };
    expect(out.adversaryVerdict).toBe("escalate");
    expect(out.accepted).toBe(false);
  });
});

// --- 2. Perspective-diverse verify -------------------------------------------

describe("perspective-diverse-verify", () => {
  test("accepts only when every lens accepts; records dissent in input order", async () => {
    const responder: Responder = (call) =>
      profileOf(call) === "security"
        ? { ok: true, value: { verdict: "reject" } }
        : { ok: true, value: { verdict: "accept" } };
    const { value, failed, calls } = await runPattern(
      "perspective-diverse-verify",
      { task: "review the change", perspectives: ["correctness", "security", "performance"] },
      responder,
    );
    expect(failed).toBe(false);
    expect(value).toEqual({
      pattern: "perspective-diverse-verify",
      task: "review the change",
      reviews: [
        { perspective: "correctness", verdict: "accept" },
        { perspective: "security", verdict: "reject" },
        { perspective: "performance", verdict: "accept" },
      ],
      accepted: false,
      dissent: ["security"],
    });
    // One dispatch per lens, each selected by its capability label.
    expect(new Set(calls.map(profileOf))).toEqual(new Set(["correctness", "security", "performance"]));
  });

  test("accepts when all lenses accept", async () => {
    const responder: Responder = () => ({ ok: true, value: { verdict: "accept" } });
    const { value } = await runPattern(
      "perspective-diverse-verify",
      { task: "t", perspectives: ["a", "b"] },
      responder,
    );
    const out = value as { accepted: boolean; dissent: string[] };
    expect(out.accepted).toBe(true);
    expect(out.dissent).toEqual([]);
  });
});

// --- 3. Judge panel -----------------------------------------------------------

describe("judge-panel", () => {
  test("decides by quorum, not by any single judge", async () => {
    // Two accept, one reject, majority quorum of 2 => accept.
    const responder: Responder = (call) =>
      profileOf(call) === "judge-c"
        ? { ok: true, value: { verdict: "reject" } }
        : { ok: true, value: { verdict: "accept" } };
    const { value, failed } = await runPattern(
      "judge-panel",
      { task: "ship it?", judges: ["judge-a", "judge-b", "judge-c"] },
      responder,
    );
    expect(failed).toBe(false);
    expect(value).toEqual({
      pattern: "judge-panel",
      task: "ship it?",
      ballots: [
        { judge: "judge-a", verdict: "accept" },
        { judge: "judge-b", verdict: "accept" },
        { judge: "judge-c", verdict: "reject" },
      ],
      tally: { accept: 2, revise: 0, reject: 1, escalate: 0, abstain: 0 },
      quorum: 2,
      decision: "accept",
    });
  });

  test("below quorum, the decision is the most common non-accept verdict", async () => {
    const responder: Responder = (call) =>
      profileOf(call) === "judge-a"
        ? { ok: true, value: { verdict: "accept" } }
        : { ok: true, value: { verdict: "reject" } };
    const { value } = await runPattern(
      "judge-panel",
      { task: "t", judges: ["judge-a", "judge-b", "judge-c"] },
      responder,
    );
    const out = value as { decision: string; tally: Record<string, number> };
    expect(out.decision).toBe("reject");
    expect(out.tally).toEqual({ accept: 1, revise: 0, reject: 2, escalate: 0, abstain: 0 });
  });

  test("a tie among non-accept verdicts escalates", async () => {
    const responder: Responder = (call) =>
      profileOf(call) === "judge-a"
        ? { ok: true, value: { verdict: "reject" } }
        : { ok: true, value: { verdict: "revise" } };
    const { value } = await runPattern(
      "judge-panel",
      { task: "t", judges: ["judge-a", "judge-b"] },
      responder,
    );
    expect((value as { decision: string }).decision).toBe("escalate");
  });
});

// --- 4. Loop until dry --------------------------------------------------------

describe("loop-until-dry", () => {
  test("stops when the worker reports dry", async () => {
    // Dirty for rounds 1-2, dry at round 3.
    const responder: Responder = (_call, nth) =>
      nth < 2
        ? { ok: true, value: { status: "dirty", remaining: 2 - nth } }
        : { ok: true, value: { status: "dry", remaining: 0 } };
    const { value, failed } = await runPattern(
      "loop-until-dry",
      { task: "clean up", roles: { worker: "tier-fast" }, maxRounds: 8 },
      responder,
    );
    expect(failed).toBe(false);
    expect(value).toEqual({
      pattern: "loop-until-dry",
      task: "clean up",
      rounds: 3,
      terminated: "dry",
      history: [
        { round: 1, status: "dirty", remaining: 2 },
        { round: 2, status: "dirty", remaining: 1 },
        { round: 3, status: "dry", remaining: 0 },
      ],
    });
  });

  test("stops at the round cap when never dry", async () => {
    const responder: Responder = () => ({ ok: true, value: { status: "dirty", remaining: 9 } });
    const { value } = await runPattern(
      "loop-until-dry",
      { task: "t", roles: { worker: "w" }, maxRounds: 3 },
      responder,
    );
    const out = value as { rounds: number; terminated: string; history: unknown[] };
    expect(out.rounds).toBe(3);
    expect(out.terminated).toBe("max-rounds");
    expect(out.history.length).toBe(3);
  });

  test("stops when the budget would not cover another round", async () => {
    const responder: Responder = () => ({ ok: true, value: { status: "dirty", remaining: 9 } });
    const { value, calls } = await runPattern(
      "loop-until-dry",
      { task: "t", roles: { worker: "w" }, maxRounds: 50 },
      responder,
      { total: 2, costPerCall: 1 },
    );
    const out = value as { rounds: number; terminated: string };
    expect(out.terminated).toBe("budget");
    expect(out.rounds).toBe(2);
    expect(calls.length).toBe(2); // the exhausted third round never dispatches
  });
});

// --- 5. Completeness critic ---------------------------------------------------

describe("completeness-critic", () => {
  test("revises once to close gaps and reports complete", async () => {
    let critiques = 0;
    const responder: Responder = (call) => {
      if (phaseOf(call) === "Revise") return { ok: true, value: { addressed: ["b"] } };
      critiques += 1;
      return critiques === 1
        ? { ok: true, value: { covered: ["a"], missing: ["b"] } }
        : { ok: true, value: { covered: ["a", "b"], missing: [] } };
    };
    const { value, failed, calls } = await runPattern(
      "completeness-critic",
      { task: "write the spec", checklist: ["a", "b"], roles: { critic: "tier-deep", reviser: "tier-fast" } },
      responder,
    );
    expect(failed).toBe(false);
    expect(value).toEqual({
      pattern: "completeness-critic",
      task: "write the spec",
      checklist: ["a", "b"],
      covered: ["a", "b"],
      missing: [],
      revised: true,
      complete: true,
    });
    expect(calls.map(phaseOf)).toEqual(["Critique", "Revise", "Critique"]);
  });

  test("a critic cannot shrink the checklist by reporting items not on it", async () => {
    // The critic claims everything is covered and nothing missing, but names an
    // off-list item; the intersection keeps only real checklist items, so the one
    // genuinely-uncovered item is still missing.
    const responder: Responder = () => ({
      ok: true,
      value: { covered: ["a", "off-list-item"], missing: [] },
    });
    const { value } = await runPattern(
      "completeness-critic",
      { task: "t", checklist: ["a", "b"], roles: { critic: "c", reviser: "r" } },
      responder,
    );
    const out = value as { covered: string[]; missing: string[]; complete: boolean; revised: boolean };
    // "off-list-item" is dropped; "b" was never covered, so it stays missing and a
    // revision runs. The (same) critic reply on re-check keeps it missing.
    expect(out.covered).toEqual(["a"]);
    expect(out.missing).toEqual(["b"]);
    expect(out.revised).toBe(true);
    expect(out.complete).toBe(false);
  });

  test("no revision when nothing is missing on the first pass", async () => {
    const responder: Responder = () => ({ ok: true, value: { covered: ["a"], missing: [] } });
    const { value, calls } = await runPattern(
      "completeness-critic",
      { task: "t", checklist: ["a"], roles: { critic: "c", reviser: "r" } },
      responder,
    );
    const out = value as { revised: boolean; complete: boolean };
    expect(out.revised).toBe(false);
    expect(out.complete).toBe(true);
    expect(calls.length).toBe(1);
  });
});

// --- 6. Cross-model validate --------------------------------------------------

describe("cross-model-validate", () => {
  test("validates across DIFFERENT families and produces its contract", async () => {
    const responder: Responder = (call) =>
      phaseOf(call) === "Produce"
        ? { ok: true, value: { result: "a candidate answer" } }
        : { ok: true, value: { verdict: "accept" } };
    const { value, failed, calls } = await runPattern(
      "cross-model-validate",
      {
        task: "validate the summary",
        producer: { family: "family-blue", profile: "tier-deep" },
        reviewer: { family: "family-green", profile: "tier-deep" },
      },
      responder,
    );
    expect(failed).toBe(false);
    expect(value).toEqual({
      pattern: "cross-model-validate",
      task: "validate the summary",
      producerFamily: "family-blue",
      reviewerFamily: "family-green",
      refused: false,
      verdict: "accept",
      accepted: true,
    });
    expect(calls.map(phaseOf)).toEqual(["Produce", "Validate"]);
  });

  test("REFUSES a same-family selection before any dispatch (family-distinctness)", async () => {
    let dispatched = 0;
    const responder: Responder = () => {
      dispatched += 1;
      return { ok: true, value: { verdict: "accept" } };
    };
    const { value, failed, calls } = await runPattern(
      "cross-model-validate",
      {
        task: "t",
        producer: { family: "family-blue", profile: "tier-deep" },
        reviewer: { family: "family-blue", profile: "tier-fast" },
      },
      responder,
    );
    expect(failed).toBe(false);
    expect(value).toEqual({
      pattern: "cross-model-validate",
      task: "t",
      producerFamily: "family-blue",
      reviewerFamily: "family-blue",
      refused: true,
      reason: "same-model-family",
      accepted: false,
    });
    expect(dispatched).toBe(0);
    expect(calls.length).toBe(0); // the refusal issues ZERO agent calls
  });

  test("REFUSES when a family is unknown", async () => {
    const { value, calls } = await runPattern(
      "cross-model-validate",
      { task: "t", producer: { profile: "tier-deep" }, reviewer: { family: "family-green", profile: "tier-fast" } },
      () => ({ ok: true, value: { verdict: "accept" } }),
    );
    const out = value as { refused: boolean; reason: string; accepted: boolean };
    expect(out.refused).toBe(true);
    expect(out.reason).toBe("missing-model-family");
    expect(out.accepted).toBe(false);
    expect(calls.length).toBe(0);
  });
});

// --- 7. Advisor-executor ------------------------------------------------------

describe("advisor-executor", () => {
  test("advisor plans under a read-only grant; executor carries it out", async () => {
    const responder: Responder = (call) =>
      phaseOf(call) === "Advise"
        ? { ok: true, value: { plan: ["step one", "step two"] } }
        : { ok: true, value: { verdict: "accept", result: "done" } };
    const { value, failed, calls } = await runPattern(
      "advisor-executor",
      { task: "apply the migration", roles: { advisor: "tier-deep", executor: "tier-fast" } },
      responder,
    );
    expect(failed).toBe(false);
    expect(value).toEqual({
      pattern: "advisor-executor",
      task: "apply the migration",
      plan: ["step one", "step two"],
      executed: true,
      status: "accept",
      result: "done",
      note: "advisor read-only; executor effect accepted only via the trusted supervisor-run checker",
    });
    // The advisor call carries the read-only narrowing; the executor does not.
    const advise = calls.find((c) => phaseOf(c) === "Advise");
    expect((advise?.opts["permissions"] as { level?: string } | undefined)?.level).toBe("read-only");
    const execute = calls.find((c) => phaseOf(c) === "Execute");
    expect(execute?.opts["permissions"]).toBeUndefined();
  });

  test("a failed executor is not reported as executed", async () => {
    const responder: Responder = (call) =>
      phaseOf(call) === "Advise" ? { ok: true, value: { plan: ["x"] } } : { ok: false };
    const { value } = await runPattern(
      "advisor-executor",
      { task: "t", roles: { advisor: "a", executor: "e" } },
      responder,
    );
    const out = value as { executed: boolean; status: string };
    expect(out.executed).toBe(false);
    expect(out.status).toBe("escalate");
  });
});

// --- Discipline over the shipped sources (spec section 11) --------------------

describe("the saved sources honour the section-11 discipline", () => {
  test("no workflow names a model version or a vendor/product; roles select by capability/tier", () => {
    // Lower-cased vendor/model tokens that must never appear in a portable, saved
    // pattern: the patterns name capabilities and tiers, never model versions
    // (program design D16). Harness names are not used in these scripts either.
    const forbidden = [
      "claude", "gpt", "gemini", "gemma", "llama", "mistral", "qwen", "grok",
      "opus", "sonnet", "haiku", "openai", "anthropic", "codex", "copilot",
      "antigravity", "hermes", "cursor", "kimi", "devin", "kiro",
    ];
    for (const name of PATTERNS) {
      const src = workflowSource(name).toLowerCase();
      for (const token of forbidden) {
        expect(src.includes(token)).toBe(false);
      }
      // Every pattern selects its role(s) through the `profile` capability/tier option.
      expect(workflowSource(name).includes("profile:")).toBe(true);
    }
  });

  test("the verdict-bearing patterns use exactly the closed decision vocabulary", () => {
    const canonical = JSON.stringify(VERDICTS).replace(/\s/g, "");
    for (const name of ["adversarial-verify", "perspective-diverse-verify", "judge-panel", "cross-model-validate", "advisor-executor"]) {
      // Normalise quotes and whitespace, then require the exact closed set in order.
      const src = workflowSource(name).replace(/'/g, '"').replace(/\s/g, "");
      expect(src).toContain(canonical);
    }
  });
});
