// Tier-1 conformance for the saved pattern-library workflows (spec section 11).
//
// Each of the seven saved workflows is a real `workflow()` script. These tests run
// every one through the SHIPPED runtime's public sandbox (`runSandbox` from
// @afw/workflow) and assert that it produces its declared output contract exactly.
// Running each shipped `workflow.js` also proves it passes the real static preflight
// (spec 4.2): a rejected script would come back `failed` / `preflightFailed`.
//
// The in-process host here stands in for the TRUSTED supervisor side, not for a
// worker. The scripted `responder` plays the untrusted worker (it may even forge a
// pass claim or a family string); the host owns what only the trusted side owns:
//   - the model-family REGISTRY and the pre-dispatch resolution that refuses a same-/
//     missing-family pair at ZERO dispatch (cross-model validate);
//   - the TRANSPORT-observed identity stamped on each settlement (never the worker's
//     claimed family);
//   - the SUPERVISOR-run pinned-checker receipt for a committed effect, bound to the
//     exact commit (adversarial verify, advisor-executor); the worker responder is not
//     consulted for a verified step;
//   - a real enforcing permission boundary: the effective grant it applies, and the
//     refusal of a write attempt under a read-only effective grant (advisor-executor).
// Because the host enforces the trusted side and the responder models an adversarial
// worker, a script that drops a discipline — trusting a worker's family or pass claim,
// dispatching a same-family pair, skipping the grant narrowing, or accepting with no
// usable reviewer — FAILS the corresponding test rather than passing silently.
//
// The live multi-family observed-identity run and the descriptor-backed checker run
// are honestly deferred to GATE-3 (wave 6); the resolution, refusal, projection,
// commit binding and acceptance logic are proven here.
//
// Composed through the public barrels (the files `@afw/workflow`/`@afw/compaction`
// resolve to) and the repo's own fingerprint utility, reached by path exactly as this
// suite already reaches `scripts/env-bootstrap.ts` — only public symbols used.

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
import {
  admitCrossModelPair, observeCrossModelReply, crossModelRefusalMessage, CROSS_MODEL_STAMP_FIELDS, type ModelFamily,
} from "../../../packages/workflow/src/contracts/model-family.ts";
import { createModelFamilyResolver } from "../../../packages/workflow/src/routing/index.ts";
import { makeHarness } from "../../../packages/workflow/test/helpers.ts";
import { findForbidden, parseFingerprintsFile } from "../../../packages/checks/src/fingerprint.ts";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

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

function workflowSource(name: string): string {
  return readFileSync(join(WORKFLOWS_DIR, name, "workflow.js"), "utf8");
}

type Responder = (call: AgentCall, nth: number) => AgentReply;

/** One grant decision the enforcing host applied to a dispatched call. */
interface GrantRecord {
  readonly phase: string;
  readonly profile: string;
  readonly effective: Grant;
  readonly attempt: string | undefined;
  readonly permitted: boolean;
}

interface HostConfig {
  readonly total?: number | null;
  readonly costPerCall?: number;
  readonly secrets?: readonly string[];
  /**
   * The TRUSTED routing (held by the supervisor, never in workflow args): each profile
   * label routes to its model, and the trusted model table assigns that model's family.
   */
  readonly registry?: ReadonlyArray<{ readonly label: string; readonly model: string; readonly family: ModelFamily }>;
  /** Further trusted model-table rows (for example the family of an observed substitute). */
  readonly models?: Readonly<Record<string, ModelFamily>>;
  /**
   * The model id the TRANSPORT reported per profile (what actually answered); defaults to
   * the profile's routed model. An own `undefined` entry means the transport reported none.
   */
  readonly observed?: Readonly<Record<string, string | undefined>>;
  /** The SUPERVISOR-run pinned-checker receipt for a `playbook`-bound verified step. */
  readonly checker?: { readonly outcome: "pass" | "fail"; readonly commit?: "bound" | "stale" };
  /** The receiver-derived grant ceiling; when set, the host enforces the effective grant. */
  readonly ceiling?: Grant;
}

function profileOf(call: AgentCall): string {
  const p = call.opts["profile"];
  return typeof p === "string" ? p : "";
}
function phaseOf(call: AgentCall): string {
  const p = call.opts["phase"];
  return typeof p === "string" ? p : "";
}

/**
 * A deterministic in-process host that models the TRUSTED supervisor side. A scripted
 * responder stands in for the untrusted worker; a redactor from @afw/compaction
 * (optionally seeded with secrets) is the delivery boundary; and the all-or-none
 * budget triple the sandbox requires is unbounded unless a finite total is given.
 */
function makeHost(responder: Responder, config: HostConfig = {}): {
  host: SandboxHost;
  calls: AgentCall[];
  grantLog: GrantRecord[];
} {
  const calls: AgentCall[] = [];
  const grantLog: GrantRecord[] = [];
  const total = config.total ?? null;
  const cost = config.costPerCall ?? 1;
  let spent = 0;

  const registry = config.registry;
  // The concrete trusted resolver the runtime injects, built from the host-held routing.
  const resolver = createModelFamilyResolver({
    profiles: Object.fromEntries((registry ?? []).map((e) => [e.label, { model: e.model }])),
    models: { ...Object.fromEntries((registry ?? []).map((e) => [e.model, e.family])), ...(config.models ?? {}) },
  });
  const routedModel = (label: string): string | undefined => registry?.find((e) => e.label === label)?.model;
  const dispatchedFamilies = new Map<string, string>(); // resolved family -> label that first used it
  const ceiling = config.ceiling;
  const checker = config.checker;
  let committed = ""; // the committed candidate the trusted side independently holds

  const host: SandboxHost = {
    redactor: createRedactor(config.secrets ? { secrets: config.secrets } : {}),
    admit(call: AgentCall): void {
      // Trusted cross-model resolution: refuse a same-/missing-family pair BEFORE any
      // dispatch. Families come from the host-held trusted registry (NOT workflow args,
      // NOT a worker claim). The producing call declaring its `peer` lets the refusal
      // land at zero dispatch; the cross-call check is a second line of defence.
      if (!registry) return;
      const prof = profileOf(call);
      if (prof === "") return;
      const peer = call.opts["peer"];
      const decision = admitCrossModelPair(resolver, prof, typeof peer === "string" ? peer : "");
      if (!decision.admitted) throw new Error(crossModelRefusalMessage(decision.refusal));
      const prior = dispatchedFamilies.get(decision.family);
      if (prior !== undefined && prior !== prof) throw new Error(crossModelRefusalMessage("same-model-family"));
    },
    async dispatch(call: AgentCall): Promise<AgentReply> {
      calls.push(call);
      const nth = calls.length - 1;
      let reply: AgentReply;

      const playbook = call.opts["playbook"];
      if (checker && typeof playbook === "string" && playbook.length > 0) {
        // A supervisor-run VERIFIED step (spec 7.4): the receipt is the trusted side's,
        // bound to the committed candidate the supervisor independently holds. The
        // worker responder is NOT consulted, so a worker cannot author the receipt.
        const boundCommit = checker.commit === "stale" ? committed + ":stale" : committed;
        reply = { ok: true, value: { outcome: checker.outcome, commit: boundCommit } };
      } else {
        reply = responder(call, nth);
        if (ceiling) {
          // The receiver enforces the EFFECTIVE grant (ceiling ∩ the call's narrowing).
          // A worker write attempt under a read-only effective grant is refused here.
          const narrowing = call.opts["permissions"] as Grant | undefined;
          const effective = narrowing ? intersectPair(ceiling, narrowing) : ceiling;
          const claimed = reply.ok && reply.value && typeof reply.value === "object"
            ? (reply.value as { attempt?: unknown }).attempt : undefined;
          const attempt = typeof claimed === "string" ? claimed : undefined;
          const permitted = !(attempt === "write" && !grantAllowsWrite(effective.level));
          grantLog.push({ phase: phaseOf(call), profile: profileOf(call), effective, attempt, permitted });
          if (!permitted) reply = { ok: false };
        }
      }

      // The trusted side observes the committed candidate on the settlement.
      if (reply.ok && reply.value && typeof reply.value === "object") {
        const v = reply.value as { artifact?: unknown; result?: unknown };
        if (typeof v.artifact === "string") committed = v.artifact;
        else if (typeof v.result === "string") committed = v.result;
      }

      if (reply.ok) spent += cost;

      // Trusted transport identity stamp (cross-model): the model that actually answered
      // is reported by the transport, not by the worker; the runtime resolves its family
      // through the trusted resolver and OVERWRITES the three stamp fields on the reply.
      // A worker-claimed `family` (or forged stamp) in the payload is irrelevant.
      if (registry && reply.ok && reply.value && typeof reply.value === "object" && !Array.isArray(reply.value)) {
        const prof = profileOf(call);
        const resolved = resolver.familyOfLabel(prof);
        const payload: Record<string, unknown> = { ...(reply.value as Record<string, unknown>) };
        for (const field of Object.values(CROSS_MODEL_STAMP_FIELDS)) delete payload[field];
        if (resolved !== undefined) {
          dispatchedFamilies.set(resolved, prof);
          const observedModel = config.observed && Object.hasOwn(config.observed, prof) ? config.observed[prof] : routedModel(prof);
          reply = { ok: true, value: { ...payload, ...observeCrossModelReply(resolver, resolved, observedModel).stamp } };
        } else {
          reply = { ok: true, value: payload };
        }
      }
      return reply;
    },
    budgetTotal: () => total,
    budgetSpent: () => spent,
    budgetRemaining: () => (total === null ? Infinity : Math.max(0, total - spent)),
  };
  return { host, calls, grantLog };
}

async function runPattern(
  name: string,
  args: unknown,
  responder: Responder,
  config?: HostConfig,
): Promise<{ value: unknown; failed: boolean; error: string | undefined; calls: AgentCall[]; grantLog: GrantRecord[] }> {
  const { host, calls, grantLog } = makeHost(responder, config ?? {});
  const res = await runSandbox(workflowSource(name), args, host);
  return { value: res.value, failed: res.failed, error: res.error, calls, grantLog };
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
    // The producer even self-claims `outcome: "pass"`; it is ignored. The decision binds
    // to the SUPERVISOR-run checker receipt (host-authored, not the worker responder).
    const responder: Responder = (call) =>
      phaseOf(call) === "Produce"
        ? { ok: true, value: { verdict: "accept", artifact: "COMMIT", outcome: "pass" } }
        : { ok: true, value: { verdict: "accept", defects: [] } };
    const { value, calls } = await runPattern(
      "adversarial-verify",
      { task: "t", roles: { producer: "p", adversary: "a" }, effect: true, checkerPlaybook: "patterns/verdict-gate" },
      responder,
      { checker: { outcome: "fail" } },
    );
    const out = value as { accepted: boolean; checked: boolean; adversaryVerdict: string; basis: string };
    expect(out.adversaryVerdict).toBe("accept");
    expect(out.checked).toBe(false);
    expect(out.accepted).toBe(false); // verdicts alone do not accept when the effect's check fails
    expect(out.basis).toBe("independent-adversary-and-supervisor-checker");
    expect(calls.map(phaseOf)).toEqual(["Produce", "Attack", "Verify"]);
  });

  test("a PASSING trusted checker bound to the EXACT commit plus an accept adversary accepts the effect", async () => {
    const responder: Responder = (call) =>
      phaseOf(call) === "Produce"
        ? { ok: true, value: { verdict: "accept", artifact: "COMMIT" } }
        : { ok: true, value: { verdict: "accept" } };
    const { value } = await runPattern(
      "adversarial-verify",
      { task: "t", roles: { producer: "p", adversary: "a" }, effect: true, checkerPlaybook: "patterns/verdict-gate" },
      responder,
      { checker: { outcome: "pass", commit: "bound" } },
    );
    const out = value as { accepted: boolean; checked: boolean };
    expect(out.checked).toBe(true);
    expect(out.accepted).toBe(true);
  });

  test("a PASS receipt bound to a DIFFERENT commit is rejected (forged/stale payload control)", async () => {
    // A passing checker outcome, but the receipt is NOT bound to the candidate under
    // review. A pass that is not for THIS commit must not accept.
    const responder: Responder = (call) =>
      phaseOf(call) === "Produce"
        ? { ok: true, value: { verdict: "accept", artifact: "COMMIT" } }
        : { ok: true, value: { verdict: "accept" } };
    const { value } = await runPattern(
      "adversarial-verify",
      { task: "t", roles: { producer: "p", adversary: "a" }, effect: true, checkerPlaybook: "patterns/verdict-gate" },
      responder,
      { checker: { outcome: "pass", commit: "stale" } },
    );
    const out = value as { accepted: boolean; checked: boolean };
    expect(out.checked).toBe(false);
    expect(out.accepted).toBe(false);
  });

  test("a committed effect with NO pinned checker is refused (fail closed)", async () => {
    const responder: Responder = (call) =>
      phaseOf(call) === "Produce"
        ? { ok: true, value: { verdict: "accept", artifact: "COMMIT" } }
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

  test("ESCALATES (never accepts) when an explicit [null] list yields no usable reviewer", async () => {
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

  test("ESCALATES on an explicit EMPTY array with zero dispatch (no fallback to default reviewers)", async () => {
    const responder: Responder = () => ({ ok: true, value: { verdict: "accept" } });
    const { value, calls } = await runPattern("perspective-diverse-verify", { task: "t", perspectives: [] }, responder);
    expect(value).toEqual({
      pattern: "perspective-diverse-verify",
      task: "t",
      reviews: [],
      accepted: false,
      dissent: [],
      escalated: true,
    });
    expect(calls.length).toBe(0); // an explicit [] never borrows the default lenses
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

// The pattern's two roles are the fixed literal labels `producer` and `reviewer` (a
// cross-model `peer` must be a literal the preflight proves). The TRUSTED routing is held
// by the host (the supervisor), never passed in the workflow's args: each label routes to
// a (synthetic) model id whose family the trusted model table fixes from the closed
// vocabulary. Each case varies only that trusted routing, never the script or its args.
type CmRole = readonly [model: string, family: ModelFamily];
const cmRouting = (producer: CmRole | undefined, reviewer: CmRole | undefined): NonNullable<HostConfig["registry"]> => [
  ...(producer ? [{ label: "producer", model: producer[0], family: producer[1] }] : []),
  ...(reviewer ? [{ label: "reviewer", model: reviewer[0], family: reviewer[1] }] : []),
];
const CM_DISTINCT = cmRouting(["model-strong-1", "anthropic"], ["model-wide-1", "openai"]);
/** Two DIFFERENT labels the trusted routing places in ONE family. */
const CM_SAME = cmRouting(["model-strong-1", "anthropic"], ["model-fast-1", "anthropic"]);
const CM_PRODUCER_UNROUTED = cmRouting(undefined, ["model-wide-1", "openai"]);
const CM_ARGS = { task: "t" } as const;
// Budgets of the two supervisor-composed tests below (five real supervisor runs each), at
// least three times the slowest duration measured under load (several runs alone, several
// beside a second full `bun test packages`, and a heavier pass beside it plus 16 CPU-bound
// processes). The pair test: Windows 948 / 689 / 819 ms alone, 717 / 637 / 633 ms under
// load, 2 008 / 2 383 / 1 727 ms heavy; WSL2 ext4 565 / 548 / 531, 596 / 642 / 736 and
// 1 198 / 1 115 / 1 356 ms. The concrete-resolver test: Windows 541 / 425 / 432 ms alone,
// 503 / 410 / 397 ms under load, 980 / 1 163 / 956 ms heavy; WSL2 ext4 372 / 370 / 342,
// 382 / 421 / 453 and 907 / 819 / 876 ms; the integrated review saw 2 749 ms once in WSL2.
const CM_SUPERVISOR_TEST_MS = 15_000;

describe("cross-model-validate", () => {
  // Plain: 606 / 563 / 577 ms on Windows, 256 ms on WSL2.
  test("Supervisor resolves the pair and overwrites reply claims with transport observations", async () => {
    for (const [label, producer, reviewer, observation, reason, dispatches] of [
      ["absent", "family-blue", "family-green", undefined, "producer-identity-mismatch", 1],
      ["same", "family-blue", "family-blue", "family-blue", "same-model-family", 0],
      ["unknown", "family-blue", undefined, "family-blue", "missing-model-family", 0],
      ["substituted", "family-blue", "family-green", "family-green", "producer-identity-mismatch", 1],
      ["distinct", "family-blue", "family-green", "family-blue", undefined, 2],
    ] as const) {
      const { supervisor, driver } = makeHarness(`pattern-family-${label}`, {
        defaultResponse: (req) => ({ kind: "value", value: req.options["phase"] === "Produce"
          ? { result: "answer", __resolvedFamily: "family-blue", __observedFamily: "family-blue" }
          : { verdict: "accept", __resolvedFamily: "other", __observedFamily: "other" } }),
      }, {
        modelFamilies: {
          resolve: (profile) => profile === "producer" ? producer : reviewer,
          observe: ({ opId }) => opId.endsWith("call-0") ? observation : reviewer,
        },
      });
      const grant = workspaceWriteGrant();
      const result = await supervisor.run({ script: workflowSource("cross-model-validate"), scriptId: "family-pair",
        args: CM_ARGS,
        profiles: { producer: { model: "producer-model" }, reviewer: { model: "reviewer-model" } },
        driverId: "fake", callerGrant: grant }, grant);
      expect(result.value).toMatchObject({ accepted: reason === undefined });
      if (reason) expect(result.value).toMatchObject({ reason });
      expect(driver.dispatchCount()).toBe(dispatches);
    }
  }, BUDGET_30_S);

  // Supervisor-composed: it exercises the `SupervisorOptions.modelFamilyResolver` option (landed with W6-WIRE).
  // Plain: 429 / 329 / 333 ms on Windows, 255 ms on WSL2.
  test("through the real supervisor with the concrete resolver: the runtime's real stamps (incl. __observedModel) drive the decision", async () => {
    // The trusted routing the composition root injects: profile -> model -> family. Only
    // the model the `reviewer` profile routes to varies per case.
    for (const [label, reviewerModel, observe, expected, dispatches] of [
      ["distinct", "model-o-1", (model: string) => model, { accepted: true, observedProducerModel: "model-a-1", observedReviewerModel: "model-o-1" }, 2],
      ["same family", "model-a-2", (model: string) => model, { refused: true, reason: "same-model-family" }, 0],
      ["unknown family", "model-unlisted", (model: string) => model, { refused: true, reason: "missing-model-family" }, 0],
      ["substituted model", "model-o-1", (model: string) => (model === "model-a-1" ? "model-o-1" : model), { accepted: false, reason: "producer-identity-mismatch" }, 1],
      ["no model reported", "model-o-1", () => undefined, { accepted: false, reason: "producer-identity-mismatch" }, 1],
    ] as const) {
      const profiles = { producer: { model: "model-a-1" }, reviewer: { model: reviewerModel } };
      const resolver = createModelFamilyResolver({
        models: { "model-a-1": "anthropic", "model-a-2": "anthropic", "model-o-1": "openai" }, profiles,
      });
      const { supervisor, driver } = makeHarness(`pattern-resolver-${label.replace(/ /g, "-")}`, {
        defaultResponse: (req) => {
          const reported = observe(req.model);
          return { kind: "value", value: req.options["phase"] === "Produce" ? { result: "answer", __observedFamily: "openai" } : { verdict: "accept" },
            ...(reported !== undefined ? { observedModel: reported } : {}) };
        },
      }, { modelFamilyResolver: resolver });
      const grant = workspaceWriteGrant();
      const result = await supervisor.run({ script: workflowSource("cross-model-validate"), scriptId: "family-resolver",
        args: CM_ARGS, profiles, driverId: "fake", callerGrant: grant }, grant);
      expect(result.value).toMatchObject(expected);
      expect(driver.dispatchCount()).toBe(dispatches);
    }
  }, BUDGET_30_S);

  test("unstamped replies cannot approve cross-model validation", async () => {
    const { value, calls } = await runPattern("cross-model-validate", CM_ARGS,
      (call) => ({ ok: true, value: phaseOf(call) === "Produce" ? { result: "answer" } : { verdict: "accept" } }));
    expect(value).toMatchObject({ accepted: false, reason: "producer-identity-mismatch" });
    expect(calls.map(phaseOf)).toEqual(["Produce"]);
  });

  test("validates across DIFFERENT trusted + observed families and produces its contract", async () => {
    const responder: Responder = (call) =>
      phaseOf(call) === "Produce"
        ? { ok: true, value: { result: "a candidate answer" } }
        : { ok: true, value: { verdict: "accept" } };
    const { value, failed, calls } = await runPattern(
      "cross-model-validate",
      { task: "validate the summary" },
      responder,
      { registry: CM_DISTINCT },
    );
    expect(failed).toBe(false);
    expect(value).toEqual({
      pattern: "cross-model-validate",
      task: "validate the summary",
      producerLabel: "producer",
      reviewerLabel: "reviewer",
      refused: false,
      resolvedProducerFamily: "anthropic",
      resolvedReviewerFamily: "openai",
      observedProducerFamily: "anthropic",
      observedReviewerFamily: "openai",
      observedProducerModel: "model-strong-1",
      observedReviewerModel: "model-wide-1",
      verdict: "accept",
      accepted: true,
    });
    expect(calls.map(phaseOf)).toEqual(["Produce", "Validate"]);
    // Each call declares the OTHER fixed label as its literal cross-model peer.
    expect(calls.map((call) => [profileOf(call), call.peer, call.opts["peer"]])).toEqual([
      ["producer", "reviewer", "reviewer"], ["reviewer", "producer", "producer"],
    ]);
  });

  test("the caller's args cannot redirect the cross-model pair (the labels are literals in the script)", async () => {
    // The trusted routing puts the fixed pair in ONE family; labels the caller offers in
    // args (routed to two distinct families) are ignored, so the pair is still refused.
    const routing = [...CM_SAME,
      { label: "tier-x", model: "model-x-1", family: "google" }, { label: "tier-y", model: "model-y-1", family: "mistral" }] as const;
    const { value, calls } = await runPattern("cross-model-validate",
      { task: "t", producer: { label: "tier-x" }, reviewer: { label: "tier-y" } },
      () => ({ ok: true, value: { verdict: "accept" } }), { registry: routing });
    expect(value).toEqual({
      pattern: "cross-model-validate", task: "t", producerLabel: "producer", reviewerLabel: "reviewer",
      refused: true, reason: "same-model-family", accepted: false,
    });
    expect(calls.length).toBe(0);
  });

  test("reads the runtime's real stamp fields and overwrites forged ones (__resolvedFamily, __observedFamily, __observedModel)", async () => {
    expect(Object.values(CROSS_MODEL_STAMP_FIELDS)).toEqual(["__resolvedFamily", "__observedFamily", "__observedModel"]);
    // The worker forges a full stamp naming another family and model; the trusted side
    // overwrites every stamp field with the transport's own report before delivery.
    const forged = { __resolvedFamily: "google", __observedFamily: "google", __observedModel: "forged-model" };
    const { value } = await runPattern(
      "cross-model-validate",
      CM_ARGS,
      (call) => ({ ok: true, value: phaseOf(call) === "Produce" ? { result: "r", ...forged } : { verdict: "accept", ...forged } }),
      { registry: CM_DISTINCT },
    );
    expect(value).toMatchObject({
      accepted: true, observedProducerFamily: "anthropic", observedReviewerFamily: "openai",
      observedProducerModel: "model-strong-1", observedReviewerModel: "model-wide-1",
    });
  });

  for (const [label, observed] of [
    ["the transport reported no model", undefined],
    ["the observed model is outside the trusted model table", "model-unlisted-9"],
  ] as const) {
    test(`fails closed when ${label} (empty __observedFamily stamp; reviewer never dispatched)`, async () => {
      const { value, calls } = await runPattern(
        "cross-model-validate",
        CM_ARGS,
        (call) => ({ ok: true, value: phaseOf(call) === "Produce" ? { result: "r" } : { verdict: "accept" } }),
        { registry: CM_DISTINCT, observed: { producer: observed } },
      );
      expect(value).toMatchObject({ accepted: false, reason: "producer-identity-mismatch", resolvedProducerFamily: "anthropic", observedProducerFamily: "" });
      if (observed === undefined) expect(value).not.toHaveProperty("observedProducerModel");
      else expect(value).toMatchObject({ observedProducerModel: observed });
      expect(calls.map(phaseOf)).toEqual(["Produce"]);
    });
  }

  test("REFUSES two UNEQUAL labels the trusted registry resolves to ONE family, before any dispatch", async () => {
    // Spoof: one real family (anthropic) under two labels. The caller cannot make
    // this look cross-family — the trusted side owns the resolution.
    let dispatched = 0;
    const responder: Responder = () => {
      dispatched += 1;
      return { ok: true, value: { verdict: "accept" } };
    };
    const { value, calls } = await runPattern(
      "cross-model-validate",
      CM_ARGS,
      responder,
      { registry: CM_SAME },
    );
    expect(value).toEqual({
      pattern: "cross-model-validate",
      task: "t",
      producerLabel: "producer",
      reviewerLabel: "reviewer",
      refused: true,
      reason: "same-model-family",
      accepted: false,
    });
    expect(dispatched).toBe(0);
    expect(calls.length).toBe(0);
  });

  test("REFUSES a label the trusted registry does not resolve, before any dispatch", async () => {
    const { value, calls } = await runPattern(
      "cross-model-validate",
      CM_ARGS,
      () => ({ ok: true, value: { verdict: "accept" } }),
      { registry: CM_PRODUCER_UNROUTED },
    );
    const out = value as { refused: boolean; reason: string; accepted: boolean };
    expect(out.refused).toBe(true);
    expect(out.reason).toBe("missing-model-family");
    expect(out.accepted).toBe(false);
    expect(calls.length).toBe(0);
  });

  test("rejects when the TRANSPORT-observed producer family is not the resolved one (reviewer never dispatched)", async () => {
    // The worker CLAIMS the right family; the trusted transport observed another. The
    // decision follows the transport, not the worker's claim.
    const responder: Responder = (call) =>
      phaseOf(call) === "Produce"
        ? { ok: true, value: { result: "x", __resolvedFamily: "anthropic", __observedFamily: "anthropic" } }
        : { ok: true, value: { verdict: "accept" } };
    const { value, calls } = await runPattern(
      "cross-model-validate",
      CM_ARGS,
      responder,
      { registry: CM_DISTINCT, observed: { producer: "model-wide-1" } },
    );
    const out = value as { accepted: boolean; reason: string; observedProducerFamily: string; observedProducerModel: string };
    expect(out.reason).toBe("producer-identity-mismatch");
    expect(out.observedProducerFamily).toBe("openai");
    expect(out.observedProducerModel).toBe("model-wide-1");
    expect(out.accepted).toBe(false);
    expect(calls.map(phaseOf)).toEqual(["Produce"]); // reviewer never dispatched
  });

  test("rejects when the TRANSPORT observed one real model answering BOTH roles", async () => {
    // The reviewer label resolves to openai, but the transport observed the producer's
    // model (an anthropic model) answering the review too — one model, two roles.
    const responder: Responder = (call) =>
      phaseOf(call) === "Produce"
        ? { ok: true, value: { result: "x" } }
        : { ok: true, value: { verdict: "accept", family: "openai" } };
    const { value, calls } = await runPattern(
      "cross-model-validate",
      CM_ARGS,
      responder,
      { registry: CM_DISTINCT, observed: { reviewer: "model-strong-1" } },
    );
    const out = value as { accepted: boolean; reason: string; observedReviewerFamily: string };
    expect(out.reason).toBe("reviewer-identity-mismatch");
    expect(out.observedReviewerFamily).toBe("anthropic");
    expect(out.accepted).toBe(false);
    expect(calls.map(phaseOf)).toEqual(["Produce", "Validate"]);
  });

  test("the reviewer receives ONLY the credential-free evidence projection (delivery and reproduction)", async () => {
    const seed = "synthetic-secret-token-7f3a9"; // a synthetic, non-real credential literal
    const responder: Responder = (call) =>
      phaseOf(call) === "Produce"
        ? { ok: true, value: { result: "the answer embeds " + seed + " inline" } }
        : { ok: true, value: { verdict: "accept" } };
    const first = await runPattern("cross-model-validate", CM_ARGS, responder, { registry: CM_DISTINCT, secrets: [seed] });
    const second = await runPattern("cross-model-validate", CM_ARGS, responder, { registry: CM_DISTINCT, secrets: [seed] });

    const reviewerPrompt = (calls: AgentCall[]) => calls.find((c) => phaseOf(c) === "Validate")?.prompt ?? "";
    const p1 = reviewerPrompt(first.calls);
    const p2 = reviewerPrompt(second.calls);
    // The reviewer sees the redacted projection, never the raw seed — on both runs.
    expect(p1.includes(seed)).toBe(false);
    expect(p2.includes(seed)).toBe(false);
    expect(p1.includes("[redacted]")).toBe(true);
    expect(p1).toBe(p2); // deterministic: the same checked evidence on delivery and reproduction
    expect((first.value as { accepted: boolean }).accepted).toBe(true);
  });
});

// --- 7. Advisor-executor ------------------------------------------------------

describe("advisor-executor", () => {
  test("the advisor plans under an ENFORCED read-only grant; the executor keeps write authority", async () => {
    // A real enforcing boundary: the ceiling is workspace-write; the advisor call is
    // narrowed to read-only, the executor call is not. The host records the EFFECTIVE
    // grant it applied and enforces it (a write under read-only is refused).
    const responder: Responder = (call) =>
      phaseOf(call) === "Advise"
        ? { ok: true, value: { plan: ["step one", "step two"], attempt: "read" } } // advisor reads (permitted)
        : { ok: true, value: { verdict: "accept", result: "done", attempt: "write" } }; // executor writes (permitted)
    const { value, failed, grantLog } = await runPattern(
      "advisor-executor",
      { task: "apply the migration", roles: { advisor: "tier-deep", executor: "tier-fast" } },
      responder,
      { ceiling: workspaceWriteGrant() },
    );
    expect(failed).toBe(false);
    expect(value).toEqual({
      pattern: "advisor-executor",
      task: "apply the migration",
      plan: ["step one", "step two"],
      status: "accept",
      checked: true,
      executed: true,
      result: "done",
      note: "advisor read-only; executor effect accepted only via the trusted supervisor-run checker",
    });

    // The ACTUAL applied grant, read from the enforcing host (not recomputed here).
    const advise = grantLog.find((g) => g.phase === "Advise");
    const execute = grantLog.find((g) => g.phase === "Execute");
    expect(advise?.effective.level).toBe("read-only");
    expect(grantAllowsWrite(advise!.effective.level)).toBe(false);
    expect(advise?.attempt).toBe("read");
    expect(advise?.permitted).toBe(true); // a read is permitted under read-only
    expect(grantAllowsWrite(execute!.effective.level)).toBe(true);
    expect(execute?.attempt).toBe("write");
    expect(execute?.permitted).toBe(true); // the executor keeps write authority
  });

  test("the read-only boundary REFUSES an advisor write attempt", async () => {
    const responder: Responder = (call) =>
      phaseOf(call) === "Advise"
        ? { ok: true, value: { plan: ["x"], attempt: "write" } } // the advisor tries to WRITE
        : { ok: true, value: { verdict: "accept", result: "done" } };
    const { value, grantLog } = await runPattern(
      "advisor-executor",
      { task: "t", roles: { advisor: "a", executor: "e" } },
      responder,
      { ceiling: workspaceWriteGrant() },
    );
    const advise = grantLog.find((g) => g.phase === "Advise");
    expect(advise?.effective.level).toBe("read-only");
    expect(advise?.attempt).toBe("write");
    expect(advise?.permitted).toBe(false); // the enforcing boundary denies the advisor's write
    // The refused advisor call settled as a failure, so no plan survived.
    expect((value as { plan: string[] }).plan).toEqual([]);
  });

  test("a reported accept is NOT a verified effect: a failing trusted checker blocks execution", async () => {
    const responder: Responder = (call) =>
      phaseOf(call) === "Advise"
        ? { ok: true, value: { plan: ["x"] } }
        : { ok: true, value: { verdict: "accept", result: "COMMIT" } };
    const { value, calls } = await runPattern(
      "advisor-executor",
      { task: "t", roles: { advisor: "a", executor: "e" }, effect: true, checkerPlaybook: "patterns/effect-gate" },
      responder,
      { checker: { outcome: "fail" } },
    );
    const out = value as { status: string; checked: boolean; executed: boolean };
    expect(out.status).toBe("accept"); // the executor CLAIMED success
    expect(out.checked).toBe(false); // the trusted checker failed
    expect(out.executed).toBe(false); // a verdict alone is not a committed effect
    expect(calls.map(phaseOf)).toEqual(["Advise", "Execute", "Verify"]);
  });

  test("a passing trusted checker bound to the exact commit marks the effect executed", async () => {
    const responder: Responder = (call) =>
      phaseOf(call) === "Advise"
        ? { ok: true, value: { plan: ["x"] } }
        : { ok: true, value: { verdict: "accept", result: "COMMIT" } };
    const { value } = await runPattern(
      "advisor-executor",
      { task: "t", roles: { advisor: "a", executor: "e" }, effect: true, checkerPlaybook: "patterns/effect-gate" },
      responder,
      { checker: { outcome: "pass", commit: "bound" } },
    );
    const out = value as { checked: boolean; executed: boolean };
    expect(out.checked).toBe(true);
    expect(out.executed).toBe(true);
  });

  test("a passing checker bound to a DIFFERENT commit does not mark the effect executed", async () => {
    const responder: Responder = (call) =>
      phaseOf(call) === "Advise"
        ? { ok: true, value: { plan: ["x"] } }
        : { ok: true, value: { verdict: "accept", result: "COMMIT" } };
    const { value } = await runPattern(
      "advisor-executor",
      { task: "t", roles: { advisor: "a", executor: "e" }, effect: true, checkerPlaybook: "patterns/effect-gate" },
      responder,
      { checker: { outcome: "pass", commit: "stale" } },
    );
    const out = value as { checked: boolean; executed: boolean };
    expect(out.checked).toBe(false); // the receipt is not for THIS commit
    expect(out.executed).toBe(false);
  });

  test("a committed effect with NO pinned checker is refused (fail closed)", async () => {
    const responder: Responder = (call) =>
      phaseOf(call) === "Advise"
        ? { ok: true, value: { plan: ["x"] } }
        : { ok: true, value: { verdict: "accept", result: "COMMIT" } };
    const { value, calls } = await runPattern(
      "advisor-executor",
      { task: "t", roles: { advisor: "a", executor: "e" }, effect: true }, // no checkerPlaybook
      responder,
    );
    const out = value as { checked: boolean; executed: boolean };
    expect(out.checked).toBe(false);
    expect(out.executed).toBe(false);
    expect(calls.map(phaseOf)).toEqual(["Advise", "Execute"]); // no Verify dispatch
  });

  test("a failed executor is not reported as executed", async () => {
    const responder: Responder = (call) => (phaseOf(call) === "Advise" ? { ok: true, value: { plan: ["x"] } } : { ok: false });
    const { value } = await runPattern("advisor-executor", { task: "t", roles: { advisor: "a", executor: "e" } }, responder);
    const out = value as { executed: boolean; status: string };
    expect(out.executed).toBe(false);
    expect(out.status).toBe("escalate");
  });
});

// --- Discipline over the shipped sources (spec section 11) --------------------

describe("the saved sources honour the section-11 discipline", () => {
  // Inspect the ACTUAL role selections each pattern makes (the dispatched `profile`
  // option) against the synthetic capability/tier labels supplied in args: every role
  // is selected from a supplied label, every supplied label is used (distinct roles are
  // not collapsed onto one), no call pins a concrete model VERSION, and — where a
  // distinct phase identifies the role — the exact role→profile selection holds.
  const selectionCases: Array<{
    name: string;
    args: unknown;
    responder: Responder;
    config?: HostConfig;
    allowed: string[];
    minCalls: number;
    roleByPhase?: Record<string, string>;
  }> = [
    {
      name: "adversarial-verify",
      args: { task: "t", roles: { producer: "cap-producer", adversary: "cap-adversary" } },
      responder: (c) => (phaseOf(c) === "Produce" ? { ok: true, value: { verdict: "accept", artifact: "A" } } : { ok: true, value: { verdict: "accept" } }),
      allowed: ["cap-producer", "cap-adversary"],
      minCalls: 2,
      roleByPhase: { Produce: "cap-producer", Attack: "cap-adversary" },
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
      roleByPhase: { Sweep: "cap-worker" },
    },
    {
      name: "completeness-critic",
      args: { task: "t", checklist: ["a", "b"], roles: { critic: "cap-critic", reviser: "cap-reviser" } },
      responder: (c) => (phaseOf(c) === "Revise" ? { ok: true, value: { addressed: ["b"] } } : { ok: true, value: { covered: ["a"] } }),
      allowed: ["cap-critic", "cap-reviser"],
      minCalls: 2,
      roleByPhase: { Critique: "cap-critic", Revise: "cap-reviser" },
    },
    {
      // The cross-model pair is the documented exception: its two roles are the fixed
      // literal labels the script declares (a `peer` must be a provable literal), routed
      // by the trusted side; no role label comes from args.
      name: "cross-model-validate",
      args: { task: "t" },
      responder: (c) => (phaseOf(c) === "Produce" ? { ok: true, value: { result: "r" } } : { ok: true, value: { verdict: "accept" } }),
      config: { registry: cmRouting(["model-p-1", "google"], ["model-r-1", "mistral"]) },
      allowed: ["producer", "reviewer"],
      minCalls: 2,
      roleByPhase: { Produce: "producer", Validate: "reviewer" },
    },
    {
      name: "advisor-executor",
      args: { task: "t", roles: { advisor: "cap-advisor", executor: "cap-executor" } },
      responder: (c) => (phaseOf(c) === "Advise" ? { ok: true, value: { plan: ["x"] } } : { ok: true, value: { verdict: "accept", result: "ok" } }),
      allowed: ["cap-advisor", "cap-executor"],
      minCalls: 2,
      roleByPhase: { Advise: "cap-advisor", Execute: "cap-executor" },
    },
  ];

  for (const sc of selectionCases) {
    test(`${sc.name} selects roles only from the supplied labels, uses every role, and pins no model version`, async () => {
      const { calls } = await runPattern(sc.name, sc.args, sc.responder, sc.config);
      expect(calls.length).toBeGreaterThanOrEqual(sc.minCalls);
      const allowed = new Set(sc.allowed);
      for (const call of calls) {
        expect(allowed.has(profileOf(call))).toBe(true); // only supplied labels
        expect(profileOf(call).length).toBeGreaterThan(0); // never an empty/default profile
        expect(call.opts["model"]).toBeUndefined(); // capability/tier is NEVER a model version
      }
      // Every supplied role label is actually selected: a script that collapsed two
      // roles onto one label, or dropped a role, would not cover the set.
      expect(new Set(calls.map(profileOf))).toEqual(allowed);
      // The exact role→profile selection where a distinct phase identifies the role.
      if (sc.roleByPhase) {
        const byPhase = sc.roleByPhase;
        for (const call of calls) {
          const want = byPhase[phaseOf(call)];
          if (want !== undefined) expect(profileOf(call)).toBe(want);
        }
      }
    });
  }

  // Each verdict-bearing pattern must enforce the CLOSED decision vocabulary at RUNTIME:
  // an unknown verdict normalizes to `escalate` (never a silent accept), a valid control
  // is honoured. These drive the real workflow and read the OUTPUT (not the source text).
  const CM_FAMILIES = { registry: cmRouting(["model-pp-1", "deepseek"], ["model-rr-1", "xai"]) };

  test("adversarial-verify: an unknown adversary verdict escalates (not accepted); a valid one is honoured", async () => {
    const mk = (verdict: string): Responder => (c) =>
      phaseOf(c) === "Produce" ? { ok: true, value: { verdict: "revise", artifact: "A" } } : { ok: true, value: { verdict } };
    const unknown = await runPattern("adversarial-verify", { task: "t", roles: { producer: "p", adversary: "a" } }, mk("totally-made-up"));
    const u = unknown.value as { adversaryVerdict: string; accepted: boolean };
    expect(u.adversaryVerdict).toBe("escalate");
    expect(u.accepted).toBe(false);
    const valid = await runPattern("adversarial-verify", { task: "t", roles: { producer: "p", adversary: "a" } }, mk("accept"));
    const v = valid.value as { adversaryVerdict: string; accepted: boolean };
    expect(v.adversaryVerdict).toBe("accept");
    expect(v.accepted).toBe(true);
  });

  test("perspective-diverse-verify: an unknown lens verdict escalates (dissent); a valid one accepts", async () => {
    const unknown = await runPattern("perspective-diverse-verify", { task: "t", perspectives: ["lens"] }, () => ({ ok: true, value: { verdict: "totally-made-up" } }));
    const u = unknown.value as { reviews: Array<{ perspective: string; verdict: string }>; accepted: boolean; dissent: string[] };
    expect(u.reviews).toEqual([{ perspective: "lens", verdict: "escalate" }]);
    expect(u.accepted).toBe(false);
    expect(u.dissent).toEqual(["lens"]);
    const valid = await runPattern("perspective-diverse-verify", { task: "t", perspectives: ["lens"] }, () => ({ ok: true, value: { verdict: "accept" } }));
    expect((valid.value as { accepted: boolean }).accepted).toBe(true);
  });

  test("judge-panel: unknown ballots tally as escalate and drive the decision; valid accepts", async () => {
    const unknown = await runPattern("judge-panel", { task: "t", judges: ["j1", "j2"] }, () => ({ ok: true, value: { verdict: "totally-made-up" } }));
    const u = unknown.value as { tally: Record<string, number>; decision: string };
    expect(u.tally.escalate).toBe(2);
    expect(u.decision).toBe("escalate");
    const valid = await runPattern("judge-panel", { task: "t", judges: ["j1", "j2"] }, () => ({ ok: true, value: { verdict: "accept" } }));
    expect((valid.value as { decision: string }).decision).toBe("accept");
  });

  test("cross-model-validate: an unknown reviewer verdict escalates (not accepted); a valid one accepts", async () => {
    const mk = (verdict: string): Responder => (c) =>
      phaseOf(c) === "Produce" ? { ok: true, value: { result: "r" } } : { ok: true, value: { verdict } };
    const unknown = await runPattern("cross-model-validate", CM_ARGS, mk("totally-made-up"), { ...CM_FAMILIES });
    const u = unknown.value as { verdict: string; accepted: boolean };
    expect(u.verdict).toBe("escalate");
    expect(u.accepted).toBe(false);
    const valid = await runPattern("cross-model-validate", CM_ARGS, mk("accept"), { ...CM_FAMILIES });
    const v = valid.value as { verdict: string; accepted: boolean };
    expect(v.verdict).toBe("accept");
    expect(v.accepted).toBe(true);
  });

  test("advisor-executor: an unknown executor verdict escalates (not executed); a valid one executes", async () => {
    const mk = (verdict: string): Responder => (c) =>
      phaseOf(c) === "Advise" ? { ok: true, value: { plan: ["x"] } } : { ok: true, value: { verdict, result: "r" } };
    const unknown = await runPattern("advisor-executor", { task: "t", roles: { advisor: "a", executor: "e" } }, mk("totally-made-up"));
    const u = unknown.value as { status: string; executed: boolean };
    expect(u.status).toBe("escalate");
    expect(u.executed).toBe(false);
    const valid = await runPattern("advisor-executor", { task: "t", roles: { advisor: "a", executor: "e" } }, mk("accept"));
    const v = valid.value as { status: string; executed: boolean };
    expect(v.status).toBe("accept");
    expect(v.executed).toBe(true); // no committed effect => the verdict suffices
  });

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
});
