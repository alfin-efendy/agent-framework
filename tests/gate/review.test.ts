// Offline unit tests for the independent cross-model verification record (spec section
// 16 for Phase 0; spec 1.1 and 15.4 and plan phase-1-wave-6-7 sections 1.1 item 3 and 7
// for Phase 1). Every refusal is proven by its own red path. The Phase-1 review is
// decided only through the contract (receipt parser, injected verifier, trusted
// resolver, trailer-derived producer set, `reviewDecision`).

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  PRODUCER_BACKFILL_FORMAT,
  REVIEW_REJECTIONS,
  evidenceDigest,
  mintReviewReceipt,
  type ModelFamily,
  type PhaseCommit,
  type ProducerBackfill,
  type ReviewReceipt,
  type ReviewVerification,
} from "@afw/schemas";
import type { TrustedGateInputs } from "../acceptance/lib/phase1.ts";
import {
  PHASE1_BASE_REVISION,
  canonicalFamily,
  consumePhase1Review,
  consumeReview,
  isKnownPhase0Family,
  parseReviewHandoff,
  phaseCommitsFromGit,
  phaseRangeOf,
  producerCommitsOf,
  producerSetOf,
  readPhase1ReviewSource,
  type Phase1ReviewSource,
  type ReviewHandoff,
  type ReviewSource,
} from "./lib/review.ts";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

// =====================================================================================
// Phase 0
// =====================================================================================

const REVISION = "9e5a8531660d59b8c3dabc7bd2883cb50844d614";
const DIGEST = "sha256:" + "a".repeat(64);
const CTX = { revision: REVISION, evidenceDigest: DIGEST, producerFamily: "anthropic" };

/** A fresh, independent, passing handoff bound to the context. */
function freshPass(overrides: Partial<ReviewHandoff> = {}): ReviewHandoff {
  return {
    reviewerModelFamily: "gpt-6.2-astra",
    observedReviewerIdentity: "codex-cli reviewer",
    producerIdentity: "claude-opus-4-8",
    verdict: "pass",
    boundRevision: REVISION,
    boundEvidenceDigest: DIGEST,
    ...overrides,
  };
}

/** Wrap a handoff as a supplied review source. */
function supplied(h: unknown): ReviewSource {
  return { supplied: true, path: "review.json", raw: h };
}

describe("phase 0: canonicalFamily collapses model names to a family", () => {
  test("anthropic aliases and openai aliases are distinct families", () => {
    expect(canonicalFamily("claude-opus-4-8")).toBe("anthropic");
    expect(canonicalFamily("Anthropic")).toBe("anthropic");
    expect(canonicalFamily("opus")).toBe("anthropic");
    expect(canonicalFamily("gpt-6.2-astra")).toBe("openai");
    expect(canonicalFamily("codex")).toBe("openai");
    expect(canonicalFamily("anthropic")).not.toBe(canonicalFamily("gpt-6.2-astra"));
  });

  test("a token outside the alias table is an UNKNOWN family", () => {
    expect(isKnownPhase0Family(canonicalFamily("mystery-model-9"))).toBe(false);
    expect(isKnownPhase0Family(canonicalFamily("gemini-3-pro"))).toBe(true);
  });
});

describe("phase 0: parseReviewHandoff validates the handoff shape", () => {
  test("a complete handoff parses; a missing field / bad verdict is rejected", () => {
    expect(parseReviewHandoff(freshPass()).ok).toBe(true);
    expect(parseReviewHandoff({ ...freshPass(), reviewerModelFamily: "" }).ok).toBe(false);
    expect(parseReviewHandoff({ ...freshPass(), verdict: "maybe" }).ok).toBe(false);
    expect(parseReviewHandoff(null).ok).toBe(false);
  });
});

describe("phase 0: consumeReview accepts only an independent, consistent, fresh, pass review", () => {
  test("ACCEPT: a different-family, fresh, pass review", () => {
    const d = consumeReview(supplied(freshPass()), CTX);
    expect(d.accepted).toBe(true);
    expect(d.reason).toContain("accepted");
    expect(d.record?.verdict).toBe("pass");
  });

  test("REJECT (red path): an ABSENT review fails closed with its own message", () => {
    const d = consumeReview({ supplied: false }, CTX);
    expect(d.accepted).toBe(false);
    expect(d.reason).toContain("absent");
  });

  test("REJECT (red path): a SAME-model-family review is refused", () => {
    const d = consumeReview(supplied(freshPass({ reviewerModelFamily: "claude-opus-4-8", observedReviewerIdentity: "a claude reviewer" })), CTX);
    expect(d.accepted).toBe(false);
    expect(d.reason).toContain("same model family");
  });

  test("REJECT (red path): an UNKNOWN reviewer family (declared or observed) is refused, never compared by spelling", () => {
    const declared = consumeReview(supplied(freshPass({ reviewerModelFamily: "mystery-model-9", observedReviewerIdentity: "mystery-model-9" })), CTX);
    expect(declared.accepted).toBe(false);
    expect(declared.reason).toContain("unknown model family");
    const observed = consumeReview(supplied(freshPass({ observedReviewerIdentity: "a reviewer" })), CTX);
    expect(observed.accepted).toBe(false);
    expect(observed.reason).toContain("unknown model family");
  });

  test("REJECT (red path): an observed identity outside the declared family is refused", () => {
    const d = consumeReview(supplied(freshPass({ reviewerModelFamily: "gemini", observedReviewerIdentity: "claude-opus-4-8" })), CTX);
    expect(d.accepted).toBe(false);
    expect(d.reason).toContain("identity/family mismatch");
  });

  test("REJECT (red path): a STALE review (revision mismatch) is refused", () => {
    const d = consumeReview(supplied(freshPass({ boundRevision: "0000000" })), CTX);
    expect(d.accepted).toBe(false);
    expect(d.reason).toContain("stale");
    expect(d.reason).toContain("boundRevision");
  });

  test("REJECT (red path): a STALE review (digest mismatch) is refused", () => {
    const d = consumeReview(supplied(freshPass({ boundEvidenceDigest: "sha256:" + "b".repeat(64) })), CTX);
    expect(d.accepted).toBe(false);
    expect(d.reason).toContain("stale");
    expect(d.reason).toContain("boundEvidenceDigest");
  });

  test("REJECT (red path): a FAILED verdict is refused", () => {
    const d = consumeReview(supplied(freshPass({ verdict: "fail" })), CTX);
    expect(d.accepted).toBe(false);
    expect(d.reason).toContain("failed verdict");
  });

  test("REJECT (red path): an unreadable / malformed supplied review is refused", () => {
    expect(consumeReview({ supplied: true, parseError: "bad json" }, CTX).accepted).toBe(false);
    expect(consumeReview(supplied({ not: "a handoff" }), CTX).accepted).toBe(false);
  });
});

// =====================================================================================
// Phase 1
// =====================================================================================

const CANDIDATE_REV = "4b1d2c3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c";
const CANDIDATE = { revision: CANDIDATE_REV, evidenceDigest: evidenceDigest({ candidate: "phase-1" }) };
const MODELS: Readonly<Record<string, ModelFamily>> = {
  "gemini-review": "google",
  "grok-review": "xai",
  "claude-review": "anthropic",
  "gpt-review": "openai",
};
const TRAILERS = "Produced-By-Family: anthropic\nProduced-By-Family: openai\n";

interface Harness {
  readonly trusted: Pick<TrustedGateInputs, "reviewVerifier" | "modelFamilies" | "producerCommits">;
  receipt(opts?: { model?: string; family?: ModelFamily; verdict?: "pass" | "fail"; revision?: string; digest?: string; record?: Partial<ReviewVerification> | false }): ReviewReceipt;
}

function harness(producer?: () => Promise<{ range: string; commits: readonly PhaseCommit[]; backfill: readonly ProducerBackfill[] }>): Harness {
  const runtime = new Map<string, ReviewVerification>();
  return {
    trusted: {
      reviewVerifier: { verify: async (r) => runtime.get(r.receiptDigest) ?? { verified: false, reason: "no runtime record of the reviewing turn" } },
      modelFamilies: { familyOfLabel: () => undefined, familyOfObservedModel: (m) => MODELS[m] },
      producerCommits: producer ?? (async () => ({ range: phaseRangeOf(CANDIDATE_REV), commits: [{ commit: CANDIDATE_REV, message: `feat: x\n\n${TRAILERS}` }], backfill: [] })),
    },
    receipt(opts = {}) {
      const model = opts.model ?? "gemini-review";
      const receipt = mintReviewReceipt({
        candidate: { revision: opts.revision ?? CANDIDATE.revision, evidenceDigest: opts.digest ?? CANDIDATE.evidenceDigest },
        verdict: opts.verdict ?? "pass", observedModel: model, observedFamily: opts.family ?? MODELS[model] ?? "google",
        route: { driver: "opencode", route: "free-model" },
        settlement: { runId: "review-run", opId: "op-1", settleDigest: evidenceDigest({ model, verdict: opts.verdict ?? "pass" }) },
      });
      if (opts.record !== false) {
        runtime.set(receipt.receiptDigest, {
          verified: true, observedModel: receipt.observedModel, verdict: receipt.verdict,
          candidateDigest: receipt.candidate.evidenceDigest, settleDigest: receipt.settlement.settleDigest, ...(opts.record ?? {}),
        } as ReviewVerification);
      }
      return receipt;
    },
  };
}

const sourceOf = (raw: unknown): Phase1ReviewSource => ({ supplied: true, raw: structuredClone(raw) });

async function decide(h: Harness, source: Phase1ReviewSource) {
  return consumePhase1Review({ source, candidate: CANDIDATE, trusted: h.trusted });
}

async function rejectionOf(h: Harness, source: Phase1ReviewSource): Promise<string> {
  const outcome = await decide(h, source);
  expect(outcome.stage).toBe("rejected");
  return outcome.stage === "rejected" ? outcome.rejection : "accepted";
}

describe("phase 1: the review is accepted only from one reviewer outside the derived producer set", () => {
  test("ACCEPT: a third-family (google) reviewer, verified by the runtime record, bound to this candidate", async () => {
    const h = harness();
    const receipt = h.receipt();
    const outcome = await decide(h, sourceOf(receipt));
    expect(outcome.stage).toBe("accepted");
    if (outcome.stage !== "accepted") return;
    expect(outcome.record).toEqual({
      reviewerModelFamily: "google", observedReviewerIdentity: "gemini-review", observedReviewerFamily: "google",
      producerIdentity: phaseRangeOf(CANDIDATE_REV), producerFamilies: ["anthropic", "openai"], verdict: "pass",
      boundRevision: CANDIDATE.revision, boundEvidenceDigest: CANDIDATE.evidenceDigest, receiptDigest: receipt.receiptDigest,
    });
  });

  test("no receipt supplied means no third-family reviewer was reachable (never a rejection, never an acceptance)", async () => {
    const outcome = await decide(harness(), { supplied: false });
    expect(outcome.stage).toBe("third-family-unavailable");
    expect(outcome.stage === "third-family-unavailable" && outcome.reason).toMatch(/\{anthropic, openai\}/);
  });

  test("each refusal carries its own contract rejection code", async () => {
    const h = harness();
    const good = h.receipt();
    expect(await rejectionOf(h, sourceOf({ ...good, verdict: "maybe" }))).toBe("review-malformed");
    expect(await rejectionOf(h, sourceOf({ ...good, observedModel: "grok-review" }))).toBe("review-malformed"); // digest no longer holds
    expect(await rejectionOf(h, { supplied: true, parseError: "the review receipt is not JSON: Unexpected token" })).toBe("review-malformed");
    expect(await rejectionOf(h, sourceOf(h.receipt({ model: "gemini-review", family: "xai" })))).toBe("review-family-mismatch");
    expect(await rejectionOf(h, sourceOf(h.receipt({ model: "unlisted-model", family: "google" })))).toBe("review-family-unknown");
    expect(await rejectionOf(h, sourceOf(h.receipt({ model: "gpt-review" })))).toBe("review-same-family");
    expect(await rejectionOf(h, sourceOf(h.receipt({ model: "claude-review" })))).toBe("review-same-family");
    expect(await rejectionOf(h, sourceOf(h.receipt({ revision: "f".repeat(40) })))).toBe("review-stale-revision");
    expect(await rejectionOf(h, sourceOf(h.receipt({ digest: evidenceDigest("another candidate") })))).toBe("review-stale-digest");
    expect(await rejectionOf(h, sourceOf(h.receipt({ verdict: "fail" })))).toBe("review-failed-verdict");
    expect(await rejectionOf(h, sourceOf(h.receipt({ model: "grok-review", verdict: "fail", record: false })))).toBe("review-unverified");
    expect(await rejectionOf(h, sourceOf(h.receipt({ model: "grok-review", record: { observedModel: "gemini-review" } })))).toBe("review-observation-mismatch");
  });

  test("the reviewer identity is the runtime's observation, never the receipt's claim", async () => {
    const h = harness();
    // The receipt claims google; the runtime record of the reviewing turn saw another model.
    expect(await rejectionOf(h, sourceOf(h.receipt({ record: { observedModel: "claude-review" } })))).toBe("review-observation-mismatch");
    // The runtime reports the verdict fail while the receipt says pass.
    expect(await rejectionOf(h, sourceOf(h.receipt({ record: { verdict: "fail" } })))).toBe("review-observation-mismatch");
  });

  test("a verifier that throws is an unverified review", async () => {
    const h = harness();
    const receipt = h.receipt();
    const throwing = { ...h.trusted, reviewVerifier: { verify: async () => { throw new Error("journal unreadable"); } } };
    const outcome = await consumePhase1Review({ source: sourceOf(receipt), candidate: CANDIDATE, trusted: throwing });
    expect(outcome.stage === "rejected" && outcome.rejection).toBe("review-unverified");
    expect(outcome.stage === "rejected" && outcome.reason).toMatch(/journal unreadable/);
  });

  test("there is no split or partitioned mode: a reviewer of ANY producer family is refused for the whole candidate", async () => {
    const families = ["anthropic", "openai"] as const;
    for (const family of families) {
      const h = harness();
      const model = family === "anthropic" ? "claude-review" : "gpt-review";
      expect(await rejectionOf(h, sourceOf(h.receipt({ model })))).toBe("review-same-family");
    }
    // With openai absent from the derived set, an openai reviewer becomes acceptable.
    const anthropicOnly = harness(async () => ({ range: phaseRangeOf(CANDIDATE_REV), commits: [{ commit: CANDIDATE_REV, message: "x\n\nProduced-By-Family: anthropic\n" }], backfill: [] }));
    expect((await decide(anthropicOnly, sourceOf(anthropicOnly.receipt({ model: "gpt-review" })))).stage).toBe("accepted");
  });

  test("every contract rejection code exists in the published vocabulary", () => {
    for (const code of ["review-malformed", "review-unverified", "review-observation-mismatch", "review-family-unknown", "review-family-mismatch",
      "review-same-family", "review-stale-revision", "review-stale-digest", "review-failed-verdict"]) {
      expect(REVIEW_REJECTIONS as readonly string[]).toContain(code);
    }
  });
});

describe("phase 1: the producer family set is derived, never asserted", () => {
  const PRE = "1".repeat(40);
  test("trailers and the attested backfill form the set; an unattested commit makes it unknown and refuses the review", async () => {
    const commits = [{ commit: CANDIDATE_REV, message: "feat\n\nProduced-By-Family: anthropic\n" }, { commit: PRE, message: "wave 1 (predates the trailer)" }];
    const attested = harness(async () => ({ range: phaseRangeOf(CANDIDATE_REV), commits, backfill: [{ commit: PRE.slice(0, 7), families: ["openai"] }] }));
    expect(await producerSetOf(attested.trusted, CANDIDATE_REV)).toEqual({ ok: true, range: phaseRangeOf(CANDIDATE_REV), families: ["anthropic", "openai"] });
    expect(await rejectionOf(attested, sourceOf(attested.receipt({ model: "gpt-review" })))).toBe("review-same-family");

    const unattested = harness(async () => ({ range: phaseRangeOf(CANDIDATE_REV), commits, backfill: [] }));
    const set = await producerSetOf(unattested.trusted, CANDIDATE_REV);
    expect(set.ok).toBe(false);
    const outcome = await decide(unattested, sourceOf(unattested.receipt()));
    expect(outcome.stage === "rejected" && outcome.rejection).toBe("review-family-unknown");
    expect(outcome.stage === "rejected" && outcome.reason).toMatch(/no Produced-By-Family trailer and no attested backfill/);
  });

  test("the commits must cover exactly <phase base>..<candidate revision> and include the candidate", async () => {
    const shifted = harness(async () => ({ range: `${"2".repeat(40)}..${CANDIDATE_REV}`, commits: [{ commit: CANDIDATE_REV, message: TRAILERS }], backfill: [] }));
    expect(await producerSetOf(shifted.trusted, CANDIDATE_REV)).toMatchObject({ ok: false });
    expect(await rejectionOf(shifted, sourceOf(shifted.receipt()))).toBe("review-family-unknown");
    const without = harness(async () => ({ range: phaseRangeOf(CANDIDATE_REV), commits: [{ commit: PRE, message: TRAILERS }], backfill: [] }));
    expect(await producerSetOf(without.trusted, CANDIDATE_REV)).toMatchObject({ ok: false, error: expect.stringMatching(/do not include the candidate/) });
  });

  test("an unknown family in a trailer makes the set unknown (unknown is never independent)", async () => {
    const h = harness(async () => ({ range: phaseRangeOf(CANDIDATE_REV), commits: [{ commit: CANDIDATE_REV, message: "x\n\nProduced-By-Family: someone\n" }], backfill: [] }));
    expect(await producerSetOf(h.trusted, CANDIDATE_REV)).toMatchObject({ ok: false });
  });

  test("the phase base is the committed constant", () => {
    expect(PHASE1_BASE_REVISION).toBe("cb23035ddd1bd5827bab92f6e06278dd3310147b");
    expect(phaseRangeOf(CANDIDATE_REV)).toBe(`cb23035ddd1bd5827bab92f6e06278dd3310147b..${CANDIDATE_REV}`);
  });
});

function scratchDir(label: string): string {
  const root = process.env.AFW_WORK_ROOT;
  const base = root && root.trim() ? path.join(root, "suites", "gate-unit") : path.join(os.tmpdir(), "afw-gate-unit");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(path.join(base, `${label}-`));
}

describe("phase 1: the phase-range commits come from git (a throwaway repository)", () => {
  // Plain: 606 / 586 / 554 ms on Windows, 63 ms on WSL2; spawns processes.
  test("producerCommitsOf lists every commit of base..revision with its full id and message, plus the parsed backfill", () => {
    const dir = scratchDir("producer-range");
    try {
      const git = (...args: string[]) => {
        const r = spawnSync("git", ["-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd: dir, encoding: "utf8" });
        if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
        return r.stdout.trim();
      };
      git("init", "-q");
      const commit = (name: string, message: string) => {
        writeFileSync(path.join(dir, name), name);
        git("add", name);
        git("commit", "-q", "-m", message);
        return git("rev-parse", "HEAD");
      };
      const base = commit("base.txt", "base: the plan");
      const early = commit("early.txt", "wave 1 build (predates the trailer)");
      const late = commit("late.txt", "wave 6 build\n\nProduced-By-Family: anthropic");
      const fix = commit("fix.txt", "wave 6 fix-own pass\n\nProduced-By-Family: openai");
      const backfillText = JSON.stringify({ format: PRODUCER_BACKFILL_FORMAT, attestedBy: "orchestrator", attestedOn: "2026-12-02", phaseBase: base,
        commits: [{ commit: early, families: ["anthropic"], basis: "Opus build" }] });
      const listed = producerCommitsOf({ repoRoot: dir, revision: fix, backfillText, base });
      expect(listed.range).toBe(`${base}..${fix}`);
      expect(listed.commits.map((c) => c.commit).sort()).toEqual([early, late, fix].sort());
      expect(listed.commits.find((c) => c.commit === late)!.message).toContain("Produced-By-Family: anthropic");
      expect(listed.backfill).toEqual([{ commit: early, families: ["anthropic"], basis: "Opus build" }]);
      expect(() => phaseCommitsFromGit(dir, base, fix)).toThrow(/not an ancestor/);
      expect(() => phaseCommitsFromGit(dir, fix.slice(0, 12), base)).toThrow(/full commit ids/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, BUDGET_30_S);
});

describe("phase 1: the review receipt source", () => {
  test("only an explicit --review supplies a receipt; unreadable or non-JSON is supplied-but-malformed", () => {
    expect(readPhase1ReviewSource(undefined)).toEqual({ supplied: false });
    expect(readPhase1ReviewSource("  ")).toEqual({ supplied: false });
    expect(readPhase1ReviewSource("r.json", () => JSON.stringify({ a: 1 }))).toEqual({ supplied: true, raw: { a: 1 } });
    expect(readPhase1ReviewSource("r.json", () => "{")).toMatchObject({ supplied: true, parseError: expect.stringMatching(/not JSON/) });
    expect(readPhase1ReviewSource("r.json", () => { throw Object.assign(new Error("x"), { code: "ENOENT" }); })).toMatchObject({ supplied: true, parseError: expect.stringMatching(/ENOENT/) });
  });
});
