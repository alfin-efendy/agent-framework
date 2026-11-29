// The independent cross-model verification record: its handoff shape, its source,
// and the fail-closed consumption rules (spec section 16; plan task T12).
//
// Phase-0 closure requires an INDEPENDENT reviewer of a DIFFERENT model family to
// record a verdict bound to the passing revision + evidence digest. The producer is
// the Opus/Claude (anthropic) family; a real verdict for a passing revision is
// produced by a Codex (openai) review supplied as the handoff record. This module
// defines the handoff format and the consumption/validation logic; the gate runner
// REJECTS a review that is absent, of the SAME model family as the producer, stale
// (bound to a different revision/digest) or whose verdict is `fail` — each a
// distinct fail-closed refusal.

import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import type { GateReport } from "@afw/schemas";

/** The independent-review handoff record a reviewer produces. */
export interface ReviewHandoff {
  /** The reviewer's model family (must DIFFER from the producer's). */
  readonly reviewerModelFamily: string;
  /** The reviewer's observed identity (a concrete model/run identity). */
  readonly observedReviewerIdentity: string;
  /** The producer identity the reviewer observed (the Opus/Claude producer). */
  readonly producerIdentity: string;
  /** The reviewer's verdict. */
  readonly verdict: "pass" | "fail";
  /** The revision the review is bound to; a mismatch is stale. */
  readonly boundRevision: string;
  /** The evidence digest the review is bound to; a mismatch is stale. */
  readonly boundEvidenceDigest: string;
}

/** Where the review came from (a `--review <file>` arg, or a work-root default). */
export interface ReviewSource {
  /** Whether a review was actively supplied (explicit `--review`, or a default file found). */
  readonly supplied: boolean;
  /** The resolved review file path, when one was supplied. */
  readonly path?: string;
  /** The parsed JSON, when it was readable. */
  readonly raw?: unknown;
  /** A read / parse error, when the supplied file could not be loaded. */
  readonly parseError?: string;
}

/** The default review path under the work root, used when no `--review` is given. */
export function defaultReviewPath(workRoot: string): string {
  return path.join(workRoot, "suites", "gate", "independent-review.json");
}

/**
 * Resolve the review source: a `--review <file>` arg takes precedence; otherwise a
 * default record under the work root is consulted when present. A supplied path that
 * cannot be read / parsed is reported as `supplied: true` with a `parseError`, so the
 * gate ACTIVELY refuses it (distinct from a plain absence).
 */
export function resolveReviewSource(opts: { reviewArg?: string; workRoot?: string }): ReviewSource {
  let file: string | undefined;
  if (opts.reviewArg && opts.reviewArg.trim()) {
    file = opts.reviewArg.trim();
    if (!existsSync(file)) {
      return { supplied: true, path: file, parseError: `review file not found: ${file}` };
    }
  } else if (opts.workRoot) {
    const candidate = defaultReviewPath(opts.workRoot);
    if (existsSync(candidate)) file = candidate;
  }
  if (!file) return { supplied: false };
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return { supplied: true, path: file, raw };
  } catch (err) {
    return { supplied: true, path: file, parseError: `cannot parse review JSON: ${(err as Error).message}` };
  }
}

/** Parse / validate a raw object into a `ReviewHandoff`. */
export function parseReviewHandoff(
  raw: unknown,
): { ok: true; handoff: ReviewHandoff } | { ok: false; error: string } {
  if (typeof raw !== "object" || raw === null) {
    return { ok: false, error: "review record is not a JSON object" };
  }
  const o = raw as Record<string, unknown>;
  const strings = [
    "reviewerModelFamily",
    "observedReviewerIdentity",
    "producerIdentity",
    "boundRevision",
    "boundEvidenceDigest",
  ] as const;
  for (const key of strings) {
    if (typeof o[key] !== "string" || (o[key] as string).trim() === "") {
      return { ok: false, error: `review field "${key}" must be a non-empty string` };
    }
  }
  if (o["verdict"] !== "pass" && o["verdict"] !== "fail") {
    return { ok: false, error: `review field "verdict" must be "pass" or "fail"` };
  }
  return {
    ok: true,
    handoff: {
      reviewerModelFamily: o["reviewerModelFamily"] as string,
      observedReviewerIdentity: o["observedReviewerIdentity"] as string,
      producerIdentity: o["producerIdentity"] as string,
      verdict: o["verdict"] as "pass" | "fail",
      boundRevision: o["boundRevision"] as string,
      boundEvidenceDigest: o["boundEvidenceDigest"] as string,
    },
  };
}

/** Alias table collapsing model names to a canonical family for the independence check. */
const FAMILY_ALIASES: Record<string, string> = {
  anthropic: "anthropic",
  claude: "anthropic",
  opus: "anthropic",
  sonnet: "anthropic",
  haiku: "anthropic",
  fable: "anthropic",
  openai: "openai",
  gpt: "openai",
  chatgpt: "openai",
  codex: "openai",
  astra: "openai",
  o1: "openai",
  o3: "openai",
  o4: "openai",
  google: "google",
  gemini: "google",
  bard: "google",
  palm: "google",
  meta: "meta",
  llama: "meta",
  mistral: "mistral",
  mixtral: "mistral",
  kimi: "kimi",
  moonshot: "kimi",
  deepseek: "deepseek",
  xai: "xai",
  grok: "xai",
};

/**
 * Canonicalize a model-family / identity string to its family. "claude-opus-4-8"
 * and "anthropic" both map to `anthropic`; "gpt-6.2-astra" and "codex" both map to
 * `openai`. An unknown token maps to its own first alphanumeric segment, so two
 * unknown-but-equal families still compare equal.
 */
export function canonicalFamily(raw: string): string {
  const token = raw.trim().toLowerCase();
  if (!token) return "";
  const direct = FAMILY_ALIASES[token];
  if (direct) return direct;
  for (const [alias, fam] of Object.entries(FAMILY_ALIASES)) {
    if (new RegExp(`(^|[^a-z0-9])${alias}([^a-z0-9]|$)`).test(token)) return fam;
  }
  return token.split(/[^a-z0-9]+/).filter(Boolean)[0] ?? token;
}

/** The decision after consuming a review against the gate's revision + digest. */
export interface ReviewDecision {
  /** Accepted ONLY for an independent (different-family), fresh, pass review. */
  readonly accepted: boolean;
  /** A one-line, distinct reason for the (non-)acceptance. */
  readonly reason: string;
  /** The structurally valid verification record, when the handoff parsed. */
  readonly record?: GateReport["independentVerification"];
}

/** The gate-side facts a review is validated against. */
export interface ReviewContext {
  readonly revision: string;
  readonly evidenceDigest: string;
  /** The producer's model family (the Opus/Claude producer => `anthropic`). */
  readonly producerFamily: string;
}

/**
 * Consume a review, fail-closed. Each refusal carries its own distinct reason:
 * absent; unreadable / malformed; SAME model family as the producer; stale (revision
 * or digest mismatch); or verdict `fail`. Only an independent + fresh + pass review
 * is accepted.
 */
export function consumeReview(source: ReviewSource, ctx: ReviewContext): ReviewDecision {
  if (!source.supplied) {
    return {
      accepted: false,
      reason:
        "absent — no independent cross-model verification record supplied (pass `--review <file>` or " +
        "place one under the work root); a passing gate without a bound, independent sign-off is refused fail-closed",
    };
  }
  if (source.parseError) {
    return { accepted: false, reason: `unreadable review — ${source.parseError}` };
  }
  const parsed = parseReviewHandoff(source.raw);
  if (!parsed.ok) {
    return { accepted: false, reason: `malformed review — ${parsed.error}` };
  }
  const h = parsed.handoff;
  const record: GateReport["independentVerification"] = {
    reviewerModelFamily: h.reviewerModelFamily,
    observedReviewerIdentity: h.observedReviewerIdentity,
    producerIdentity: h.producerIdentity,
    verdict: h.verdict,
    boundRevision: h.boundRevision,
    boundEvidenceDigest: h.boundEvidenceDigest,
  };

  const reviewerFamily = canonicalFamily(h.reviewerModelFamily);
  const producerFamily = canonicalFamily(ctx.producerFamily);
  if (reviewerFamily === producerFamily) {
    return {
      accepted: false,
      record,
      reason:
        `same model family — reviewer family "${h.reviewerModelFamily}" (${reviewerFamily}) is the SAME family as ` +
        `the producer "${ctx.producerFamily}" (${producerFamily}); an independent reviewer of a DIFFERENT family is required`,
    };
  }
  if (h.boundRevision !== ctx.revision) {
    return {
      accepted: false,
      record,
      reason: `stale review — boundRevision "${h.boundRevision}" != gate revision "${ctx.revision}"`,
    };
  }
  if (h.boundEvidenceDigest !== ctx.evidenceDigest) {
    return {
      accepted: false,
      record,
      reason: `stale review — boundEvidenceDigest "${h.boundEvidenceDigest}" != gate evidenceDigest "${ctx.evidenceDigest}"`,
    };
  }
  if (h.verdict === "fail") {
    return {
      accepted: false,
      record,
      reason: `failed verdict — the independent reviewer recorded verdict "fail"`,
    };
  }
  return {
    accepted: true,
    record,
    reason:
      `accepted — independent (${reviewerFamily}) reviewer "${h.observedReviewerIdentity}" recorded verdict "pass", ` +
      "bound to this revision + evidence digest",
  };
}
