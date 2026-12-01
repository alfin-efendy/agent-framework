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
// The §11 discipline is enforced in the SCRIPTS and exercised here so each test
// FAILS on the regressed behaviour:
//   - adversarial verify hands the adversary the CANDIDATE and gates a committed
//     effect on a trusted, supervisor-run pinned checker (a failing check blocks
//     acceptance even with two `accept` verdicts);
//   - cross-model validate resolves families through a TRUSTED registry (unequal
//     labels that resolve to one family are refused with zero dispatch), checks the
//     OBSERVED identities, and delivers only the credential-free evidence projection;
//   - loop-until-dry enforces a PER-ROUND cap (a round never starts without the full
//     cap left); perspective-diverse verify ESCALATES rather than accept with no
//     reviewer.
// The live multi-family observed-identity run and the descriptor-backed checker run
// are honestly deferred to GATE-3 (wave 6); the resolution, refusal, projection and
// acceptance logic are proven here.
//
// Composed through the public barrels (the files `@afw/workflow`/`@afw/compaction`
// resolve to) and the repo's own fingerprint utility, reached by path exactly as
// this suite already reaches `scripts/env-bootstrap.ts` — only public symbols used.

import { describe, expect, test } from "bun:test";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import {
  runSandbox,
  workspaceWriteGrant,
  intersectPair,
  grantAllowsWrite,
  type SandboxHost,
  type AgentCall,
  type AgentReply,
  type Grant,
} from "../../../packages/workflow/src/index.ts";
import { createRedactor } from "../../../packages/compaction/src/index.ts";
import { findForbidden, parseFingerprintsFile } from "../../../packages/checks/src/fingerprint.ts";

const PLUGIN_ROOT = join(import.meta.dir, "..");
const REPO_ROOT = join(PLUGIN_ROOT, "..", "..");
const WORKFLOWS_DIR = join(PLUGIN_ROOT, "workflows");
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

interface HostConfig {
  readonly total?: number | null;
  readonly costPerCall?: number;
  readonly secrets?: readonly string[];
}

/**
 * A deterministic in-process host: a scripted responder stands in for the `fake`
 * driver, a redactor from @afw/compaction (optionally seeded with secrets so the
 * credential-redaction boundary is exercised), and the all-or-none budget triple
 * the sandbox requires (unbounded unless a finite total is given).
 */
function makeHost(responder: Responder, config: HostConfig = {}): {
  host: SandboxHost;
  calls: AgentCall[];
} {
  const calls: AgentCall[] = [];
  const total = config.total ?? null;
  const cost = config.costPerCall ?? 1;
  let spent = 0;
  const host: SandboxHost = {
    redactor: createRedactor(config.secrets ? { secrets: config.secrets } : {}),
    admit() {
      /* no admission gate: these patterns bound themselves (budget reads, round caps). */
    },
    async dispatch(call: AgentCall): Promise<AgentReply> {
      calls.push(call);
      const reply = responder(call, calls.length - 1);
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
  config?: HostConfig,
): Promise<{ value: unknown; failed: boolean; error: string | undefined; calls: AgentCall[] }> {
  const { host, calls } = makeHost(responder, config ?? {});
  const res = await runSandbox(workflowSource(name), args, host);
  return { value: res.value, failed: res.failed, error: res.error, calls };
}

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
    test(`${name}/workflow.js + WORKFLOW.md exist`, () => {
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
  test("hands the adversary the CANDIDATE; acceptance follows the adversary, not the producer's claim", async () => {
    const responder: Responder = (call) =>
      phaseOf(call) === "Produce"
        ? { ok: true, value: { verdict: "accept", artifact: "CANDIDATE-BYTES" } } // producer self-claims accept
        : { ok: true, value: { verdict: "reject", defects: ["unchecked edge case"] } };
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
      checked: true,
      accepted: false,
      basis: "independent-adversary",
    });
    expect(calls.map(phaseOf)).toEqual(["Produce", "Attack"]);
    // The adversary must actually SEE the candidate (not the task alone).
    const attack = calls.find((c) => phaseOf(c) === "Attack");
    expect(attack?.prompt.includes("CANDIDATE-BYTES")).toBe(true);
  });

  test("accepts when the independent adversary accepts (no committed effect)", async () => {
    const responder: Responder = (call) =>
      phaseOf(call) === "Produce"
        ? { ok: true, value: { verdict: "revise", artifact: "ART" } }
        : { ok: true, value: { verdict: "accept", defects: [] } };
    const { value } = await runPattern(
      "adversarial-verify",
      { task: "t", roles: { producer: "p", adversary: "a" } },
      responder,
    );
    const out = value as { accepted: boolean; basis: string; checked: boolean; producerClaim: string };
    expect(out.accepted).toBe(true);
    expect(out.basis).toBe("independent-adversary");
    expect(out.checked).toBe(true);
    expect(out.producerClaim).toBe("revise");
  });

  test("a producer FAILURE yields no-candidate: nothing is attacked or accepted", async () => {
    const responder: Responder = (call) => (phaseOf(call) === "Produce" ? { ok: false } : { ok: true, value: { verdict: "accept" } });
    const { value, calls } = await runPattern(
      "adversarial-verify",
      { task: "t", roles: { producer: "p", adversary: "a" } },
      responder,
    );
    expect(value).toEqual({
      pattern: "adversarial-verify",
      task: "t",
      producerClaim: "escalate",
      adversaryVerdict: "abstain",
      defects: [],
      checked: false,
      accepted: false,
      basis: "no-candidate",
    });
    expect(calls.length).toBe(1); // only the producer was dispatched
  });

  test("a FAILING trusted checker blocks acceptance despite two accept verdicts", async () => {
    const responder: Responder = (call) => {
      if (phaseOf(call) === "Produce") return { ok: true, value: { verdict: "accept", artifact: "X" } };
      if (phaseOf(call) === "Attack") return { ok: true, value: { verdict: "accept", defects: [] } };
      return { ok: true, value: { outcome: "fail" } }; // the supervisor-run pinned checker fails
    };
    const { value, calls } = await runPattern(
      "adversarial-verify",
      { task: "t", roles: { producer: "p", adversary: "a" }, effect: true, checkerPlaybook: "patterns/verdict-gate" },
      responder,
    );
    const out = value as { accepted: boolean; checked: boolean; adversaryVerdict: string; basis: string };
    expect(out.adversaryVerdict).toBe("accept");
    expect(out.checked).toBe(false);
    expect(out.accepted).toBe(false); // verdicts alone do not accept when the effect's check fails
    expect(out.basis).toBe("independent-adversary-and-supervisor-checker");
    expect(calls.map(phaseOf)).toEqual(["Produce", "Attack", "Verify"]);
  });

  test("a PASSING trusted checker plus an accept adversary accepts the effect", async () => {
    const responder: Responder = (call) => {
      if (phaseOf(call) === "Produce") return { ok: true, value: { verdict: "accept", artifact: "X" } };
      if (phaseOf(call) === "Attack") return { ok: true, value: { verdict: "accept" } };
      return { ok: true, value: { outcome: "pass" } };
    };
    const { value } = await runPattern(
      "adversarial-verify",
      { task: "t", roles: { producer: "p", adversary: "a" }, effect: true, checkerPlaybook: "patterns/verdict-gate" },
      responder,
    );
    const out = value as { accepted: boolean; checked: boolean };
    expect(out.checked).toBe(true);
    expect(out.accepted).toBe(true);
  });

  test("a committed effect with NO pinned checker is refused (fail closed)", async () => {
    const responder: Responder = (call) =>
      phaseOf(call) === "Produce"
        ? { ok: true, value: { verdict: "accept", artifact: "X" } }
        : { ok: true, value: { verdict: "accept" } };
    const { value, calls } = await runPattern(
      "adversarial-verify",
      { task: "t", roles: { producer: "p", adversary: "a" }, effect: true }, // no checkerPlaybook
      responder,
    );
    const out = value as { accepted: boolean; checked: boolean };
    expect(out.checked).toBe(false);
    expect(out.accepted).toBe(false);
    expect(calls.map(phaseOf)).toEqual(["Produce", "Attack"]); // no Verify dispatch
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
      escalated: false,
    });
    expect(new Set(calls.map(profileOf))).toEqual(new Set(["correctness", "security", "performance"]));
  });

  test("accepts when all lenses accept", async () => {
    const responder: Responder = () => ({ ok: true, value: { verdict: "accept" } });
    const { value } = await runPattern("perspective-diverse-verify", { task: "t", perspectives: ["a", "b"] }, responder);
    expect(value).toEqual({
      pattern: "perspective-diverse-verify",
      task: "t",
      reviews: [
        { perspective: "a", verdict: "accept" },
        { perspective: "b", verdict: "accept" },
      ],
      accepted: true,
      dissent: [],
      escalated: false,
    });
  });

  test("ESCALATES (never accepts) when an explicit list yields no usable reviewer", async () => {
    const responder: Responder = () => ({ ok: true, value: { verdict: "accept" } });
    const { value, calls } = await runPattern("perspective-diverse-verify", { task: "t", perspectives: [null] }, responder);
    expect(value).toEqual({
      pattern: "perspective-diverse-verify",
      task: "t",
      reviews: [],
      accepted: false,
      dissent: [],
      escalated: true,
    });
    expect(calls.length).toBe(0); // no reviewer dispatched; work is not silently accepted
  });
});

// --- 3. Judge panel -----------------------------------------------------------

describe("judge-panel", () => {
  test("decides by quorum, not by any single judge", async () => {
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

  test("an EXPLICIT quorum overrides the default majority", async () => {
    // Two accepts of three would pass the default majority (2); an explicit quorum
    // of 3 must not accept, so the decision falls to the most common non-accept.
    const responder: Responder = (call) =>
      profileOf(call) === "judge-c"
        ? { ok: true, value: { verdict: "reject" } }
        : { ok: true, value: { verdict: "accept" } };
    const { value } = await runPattern(
      "judge-panel",
      { task: "t", judges: ["judge-a", "judge-b", "judge-c"], quorum: 3 },
      responder,
    );
    const out = value as { quorum: number; decision: string; tally: Record<string, number> };
    expect(out.quorum).toBe(3);
    expect(out.tally.accept).toBe(2);
    expect(out.decision).toBe("reject"); // explicit quorum not met despite a majority of accepts
  });

  test("an unknown verdict normalizes to escalate and can drive the decision", async () => {
    const responder: Responder = () => ({ ok: true, value: { verdict: "maybe" } }); // outside the closed set
    const { value } = await runPattern("judge-panel", { task: "t", judges: ["judge-a", "judge-b"] }, responder);
    const out = value as { tally: Record<string, number>; decision: string };
    expect(out.tally.escalate).toBe(2);
    expect(out.decision).toBe("escalate");
  });

  test("a tie among non-accept verdicts escalates", async () => {
    const responder: Responder = (call) =>
      profileOf(call) === "judge-a" ? { ok: true, value: { verdict: "reject" } } : { ok: true, value: { verdict: "revise" } };
    const { value } = await runPattern("judge-panel", { task: "t", judges: ["judge-a", "judge-b"] }, responder);
    expect((value as { decision: string }).decision).toBe("escalate");
  });
});

// --- 4. Loop until dry --------------------------------------------------------

describe("loop-until-dry", () => {
  test("stops when the worker reports dry", async () => {
    const responder: Responder = (_call, nth) =>
      nth < 2 ? { ok: true, value: { status: "dirty", remaining: 2 - nth } } : { ok: true, value: { status: "dry", remaining: 0 } };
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
    const { value } = await runPattern("loop-until-dry", { task: "t", roles: { worker: "w" }, maxRounds: 3 }, responder);
    const out = value as { rounds: number; terminated: string; history: unknown[] };
    expect(out.rounds).toBe(3);
    expect(out.terminated).toBe("max-rounds");
    expect(out.history.length).toBe(3);
  });

  test("a PER-ROUND cap stops the loop when the balance cannot cover a full round", async () => {
    // roundCap 2 with a 2-token cost: 3 tokens cover exactly ONE round (leaving 1),
    // and a second round must NOT start on the leftover 1 token.
    const responder: Responder = () => ({ ok: true, value: { status: "dirty", remaining: 9 } });
    const { value, calls } = await runPattern(
      "loop-until-dry",
      { task: "t", roles: { worker: "w" }, maxRounds: 50, roundCap: 2 },
      responder,
      { total: 3, costPerCall: 2 },
    );
    const out = value as { rounds: number; terminated: string };
    expect(out.terminated).toBe("budget");
    expect(out.rounds).toBe(1); // a 2-token round never starts on a 1-token balance
    expect(calls.length).toBe(1);
    expect(calls[0]?.opts["budget"]).toBe(2); // the per-round cap travels on the wire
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
        ? { ok: true, value: { covered: ["a"] } }
        : { ok: true, value: { covered: ["a", "b"] } };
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

  test("missing is computed independently, so a critic cannot shrink the checklist", async () => {
    // Each reply is schema-VALID for its phase; the critic persistently covers only
    // "a" (and names an off-list item), so "b" stays missing no matter what.
    const responder: Responder = (call) =>
      phaseOf(call) === "Revise"
        ? { ok: true, value: { addressed: ["b"] } }
        : { ok: true, value: { covered: ["a", "off-list-item"] } };
    const { value } = await runPattern(
      "completeness-critic",
      { task: "t", checklist: ["a", "b"], roles: { critic: "c", reviser: "r" } },
      responder,
    );
    const out = value as { covered: string[]; missing: string[]; complete: boolean; revised: boolean };
    expect(out.covered).toEqual(["a"]); // off-list item dropped
    expect(out.missing).toEqual(["b"]); // computed from checklist - covered
    expect(out.revised).toBe(true);
    expect(out.complete).toBe(false);
  });

  test("no revision when nothing is missing on the first pass", async () => {
    const responder: Responder = () => ({ ok: true, value: { covered: ["a"] } });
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

const CM_REGISTRY = [
  { label: "tier-strong", family: "family-blue" },
  { label: "tier-wide", family: "family-green" },
  { label: "tier-fast", family: "family-blue" }, // a DIFFERENT label in the SAME family as tier-strong
];

describe("cross-model-validate", () => {
  test("validates across DIFFERENT resolved + observed families and produces its contract", async () => {
    const responder: Responder = (call) =>
      phaseOf(call) === "Produce"
        ? { ok: true, value: { result: "a candidate answer", family: "family-blue" } }
        : { ok: true, value: { verdict: "accept", family: "family-green" } };
    const { value, failed, calls } = await runPattern(
      "cross-model-validate",
      {
        task: "validate the summary",
        producer: { label: "tier-strong" },
        reviewer: { label: "tier-wide" },
        registry: CM_REGISTRY,
      },
      responder,
    );
    expect(failed).toBe(false);
    expect(value).toEqual({
      pattern: "cross-model-validate",
      task: "validate the summary",
      producerLabel: "tier-strong",
      reviewerLabel: "tier-wide",
      producerFamily: "family-blue",
      reviewerFamily: "family-green",
      refused: false,
      observedProducerFamily: "family-blue",
      observedReviewerFamily: "family-green",
      verdict: "accept",
      accepted: true,
    });
    expect(calls.map(phaseOf)).toEqual(["Produce", "Validate"]);
  });

  test("REFUSES two UNEQUAL labels that resolve to ONE family, before any dispatch", async () => {
    let dispatched = 0;
    const responder: Responder = () => {
      dispatched += 1;
      return { ok: true, value: { verdict: "accept", family: "family-blue" } };
    };
    const { value, calls } = await runPattern(
      "cross-model-validate",
      {
        task: "t",
        producer: { label: "tier-strong" }, // family-blue
        reviewer: { label: "tier-fast" }, // DIFFERENT label, also family-blue
        registry: CM_REGISTRY,
      },
      responder,
    );
    expect(value).toEqual({
      pattern: "cross-model-validate",
      task: "t",
      producerLabel: "tier-strong",
      reviewerLabel: "tier-fast",
      producerFamily: "family-blue",
      reviewerFamily: "family-blue",
      refused: true,
      reason: "same-model-family",
      accepted: false,
    });
    expect(dispatched).toBe(0);
    expect(calls.length).toBe(0);
  });

  test("REFUSES when a label does not resolve in the trusted registry", async () => {
    const { value, calls } = await runPattern(
      "cross-model-validate",
      { task: "t", producer: { label: "unregistered" }, reviewer: { label: "tier-wide" }, registry: CM_REGISTRY },
      () => ({ ok: true, value: { verdict: "accept" } }),
    );
    const out = value as { refused: boolean; reason: string; accepted: boolean };
    expect(out.refused).toBe(true);
    expect(out.reason).toBe("missing-model-family");
    expect(out.accepted).toBe(false);
    expect(calls.length).toBe(0);
  });

  test("rejects when the OBSERVED producer family does not match its resolution", async () => {
    const responder: Responder = (call) =>
      phaseOf(call) === "Produce"
        ? { ok: true, value: { result: "x", family: "family-green" } } // observed != resolved (family-blue)
        : { ok: true, value: { verdict: "accept", family: "family-green" } };
    const { value, calls } = await runPattern(
      "cross-model-validate",
      { task: "t", producer: { label: "tier-strong" }, reviewer: { label: "tier-wide" }, registry: CM_REGISTRY },
      responder,
    );
    const out = value as { accepted: boolean; reason: string; observedProducerFamily: string };
    expect(out.reason).toBe("producer-identity-mismatch");
    expect(out.observedProducerFamily).toBe("family-green");
    expect(out.accepted).toBe(false);
    expect(calls.map(phaseOf)).toEqual(["Produce"]); // reviewer never dispatched
  });

  test("the reviewer receives ONLY the credential-free evidence projection (direct delivery and replay)", async () => {
    const seed = "synthetic-secret-token-7f3a9"; // a synthetic, non-real credential literal
    const responder: Responder = (call) =>
      phaseOf(call) === "Produce"
        ? { ok: true, value: { result: "the answer embeds " + seed + " inline", family: "family-blue" } }
        : { ok: true, value: { verdict: "accept", family: "family-green" } };
    const args = {
      task: "t",
      producer: { label: "tier-strong" },
      reviewer: { label: "tier-wide" },
      registry: CM_REGISTRY,
    };
    const first = await runPattern("cross-model-validate", args, responder, { secrets: [seed] });
    const second = await runPattern("cross-model-validate", args, responder, { secrets: [seed] });

    const reviewerPrompt = (calls: AgentCall[]) => calls.find((c) => phaseOf(c) === "Validate")?.prompt ?? "";
    const p1 = reviewerPrompt(first.calls);
    const p2 = reviewerPrompt(second.calls);
    // The reviewer sees the redacted projection, never the raw seed — on both runs.
    expect(p1.includes(seed)).toBe(false);
    expect(p2.includes(seed)).toBe(false);
    expect(p1.includes("[redacted]")).toBe(true);
    expect(p1).toBe(p2); // deterministic: the same checked evidence on delivery and replay
    expect((first.value as { accepted: boolean }).accepted).toBe(true);
  });
});

// --- 7. Advisor-executor ------------------------------------------------------

describe("advisor-executor", () => {
  test("advisor plans under a read-only EFFECTIVE grant; executor keeps write authority", async () => {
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

    // The EFFECTIVE grant (ceiling intersected with the call's narrowing), not just
    // the presence of a permissions option: the advisor cannot write, the executor can.
    const ceiling = workspaceWriteGrant();
    const advise = calls.find((c) => phaseOf(c) === "Advise");
    const execute = calls.find((c) => phaseOf(c) === "Execute");
    const advisorEffective = intersectPair(ceiling, advise?.opts["permissions"] as Grant);
    expect(advisorEffective.level).toBe("read-only");
    expect(grantAllowsWrite(advisorEffective.level)).toBe(false);
    expect(execute?.opts["permissions"]).toBeUndefined();
    const executorEffective = execute?.opts["permissions"] ? intersectPair(ceiling, execute.opts["permissions"] as Grant) : ceiling;
    expect(grantAllowsWrite(executorEffective.level)).toBe(true);
  });

  test("a failed executor is not reported as executed", async () => {
    const responder: Responder = (call) => (phaseOf(call) === "Advise" ? { ok: true, value: { plan: ["x"] } } : { ok: false });
    const { value } = await runPattern("advisor-executor", { task: "t", roles: { advisor: "a", executor: "e" } }, responder);
    const out = value as { executed: boolean; status: string };
    expect(out.executed).toBe(false);
    expect(out.status).toBe("escalate");
  });

  test("an unknown executor verdict normalizes to escalate and is not executed", async () => {
    const responder: Responder = (call) =>
      phaseOf(call) === "Advise" ? { ok: true, value: { plan: ["x"] } } : { ok: true, value: { verdict: "shipped", result: "?" } };
    const { value } = await runPattern("advisor-executor", { task: "t", roles: { advisor: "a", executor: "e" } }, responder);
    const out = value as { executed: boolean; status: string };
    expect(out.status).toBe("escalate");
    expect(out.executed).toBe(false);
  });
});

// --- Discipline over the shipped sources (spec section 11) --------------------

describe("the saved sources honour the section-11 discipline", () => {
  // Inspect the ACTUAL role selections each pattern makes (the dispatched `profile`
  // option), proving roles are selected from the synthetic capability/tier labels
  // supplied in args — not from any hard-coded model. Each case lists the args and
  // the exact set of labels every dispatched call must select from.
  const selectionCases: Array<{
    name: string;
    args: unknown;
    responder: Responder;
    allowed: string[];
    minCalls: number;
  }> = [
    {
      name: "adversarial-verify",
      args: { task: "t", roles: { producer: "cap-producer", adversary: "cap-adversary" } },
      responder: (c) => (phaseOf(c) === "Produce" ? { ok: true, value: { verdict: "accept", artifact: "A" } } : { ok: true, value: { verdict: "accept" } }),
      allowed: ["cap-producer", "cap-adversary"],
      minCalls: 2,
    },
    {
      name: "perspective-diverse-verify",
      args: { task: "t", perspectives: ["lens-one", "lens-two"] },
      responder: () => ({ ok: true, value: { verdict: "accept" } }),
      allowed: ["lens-one", "lens-two"],
      minCalls: 2,
    },
    {
      name: "judge-panel",
      args: { task: "t", judges: ["panelist-one", "panelist-two"] },
      responder: () => ({ ok: true, value: { verdict: "accept" } }),
      allowed: ["panelist-one", "panelist-two"],
      minCalls: 2,
    },
    {
      name: "loop-until-dry",
      args: { task: "t", roles: { worker: "cap-worker" }, maxRounds: 1 },
      responder: () => ({ ok: true, value: { status: "dirty", remaining: 1 } }),
      allowed: ["cap-worker"],
      minCalls: 1,
    },
    {
      name: "completeness-critic",
      args: { task: "t", checklist: ["a", "b"], roles: { critic: "cap-critic", reviser: "cap-reviser" } },
      responder: (c) => (phaseOf(c) === "Revise" ? { ok: true, value: { addressed: ["b"] } } : { ok: true, value: { covered: ["a"] } }),
      allowed: ["cap-critic", "cap-reviser"],
      minCalls: 2,
    },
    {
      name: "cross-model-validate",
      args: {
        task: "t",
        producer: { label: "cap-producer" },
        reviewer: { label: "cap-reviewer" },
        registry: [
          { label: "cap-producer", family: "family-alpha" },
          { label: "cap-reviewer", family: "family-beta" },
        ],
      },
      responder: (c) => (phaseOf(c) === "Produce" ? { ok: true, value: { result: "r", family: "family-alpha" } } : { ok: true, value: { verdict: "accept", family: "family-beta" } }),
      allowed: ["cap-producer", "cap-reviewer"],
      minCalls: 2,
    },
    {
      name: "advisor-executor",
      args: { task: "t", roles: { advisor: "cap-advisor", executor: "cap-executor" } },
      responder: (c) => (phaseOf(c) === "Advise" ? { ok: true, value: { plan: ["x"] } } : { ok: true, value: { verdict: "accept", result: "ok" } }),
      allowed: ["cap-advisor", "cap-executor"],
      minCalls: 2,
    },
  ];

  for (const sc of selectionCases) {
    test(`${sc.name} selects roles only from the supplied capability/tier labels`, async () => {
      const { calls } = await runPattern(sc.name, sc.args, sc.responder);
      expect(calls.length).toBeGreaterThanOrEqual(sc.minCalls);
      const allowed = new Set(sc.allowed);
      for (const call of calls) {
        expect(allowed.has(profileOf(call))).toBe(true);
      }
      // Every dispatched call carries a selection (none runs an empty/default profile).
      expect(calls.every((c) => profileOf(c).length > 0)).toBe(true);
    });
  }

  test("no saved workflow contains a forbidden name (repo one-way fingerprint check)", () => {
    // Use the repository's own fingerprint mechanism — no plaintext prohibited name
    // is embedded in this test. The committed digests cover the reference/inspiration
    // names the repo forbids; each saved source must match none of them.
    const digests = parseFingerprintsFile(readFileSync(join(REPO_ROOT, "scripts", "forbidden-names.sha256"), "utf8"));
    expect(digests.size).toBeGreaterThan(0);
    for (const name of PATTERNS) {
      const hit = findForbidden(workflowSource(name), digests);
      expect(hit).toBeUndefined();
    }
  });

  test("the verdict-bearing patterns use exactly the closed decision vocabulary", () => {
    const canonical = JSON.stringify(VERDICTS).replace(/\s/g, "");
    for (const name of ["adversarial-verify", "perspective-diverse-verify", "judge-panel", "cross-model-validate", "advisor-executor"]) {
      const src = workflowSource(name).replace(/'/g, '"').replace(/\s/g, "");
      expect(src).toContain(canonical);
    }
  });
});
