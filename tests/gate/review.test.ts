// Offline unit tests for the independent cross-model verification record: its
// consumption rules, each fail-closed rejection proven by a red path (spec section
// 16; plan task T12). No work root, no harness, no model.

import { describe, expect, test } from "bun:test";
import {
  canonicalFamily,
  consumeReview,
  parseReviewHandoff,
  type ReviewHandoff,
  type ReviewSource,
} from "./lib/review.ts";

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

describe("canonicalFamily collapses model names to a family", () => {
  test("anthropic aliases and openai aliases are distinct families", () => {
    expect(canonicalFamily("claude-opus-4-8")).toBe("anthropic");
    expect(canonicalFamily("Anthropic")).toBe("anthropic");
    expect(canonicalFamily("opus")).toBe("anthropic");
    expect(canonicalFamily("gpt-6.2-astra")).toBe("openai");
    expect(canonicalFamily("codex")).toBe("openai");
    expect(canonicalFamily("anthropic")).not.toBe(canonicalFamily("gpt-6.2-astra"));
  });
});

describe("parseReviewHandoff validates the handoff shape", () => {
  test("a complete handoff parses; a missing field / bad verdict is rejected", () => {
    expect(parseReviewHandoff(freshPass()).ok).toBe(true);
    expect(parseReviewHandoff({ ...freshPass(), reviewerModelFamily: "" }).ok).toBe(false);
    expect(parseReviewHandoff({ ...freshPass(), verdict: "maybe" }).ok).toBe(false);
    expect(parseReviewHandoff(null).ok).toBe(false);
  });
});

describe("consumeReview accepts only an independent, fresh, pass review", () => {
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
    const d = consumeReview(supplied(freshPass({ reviewerModelFamily: "claude-opus-4-8" })), CTX);
    expect(d.accepted).toBe(false);
    expect(d.reason).toContain("same model family");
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
