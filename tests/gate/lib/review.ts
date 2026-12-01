// The independent cross-model verification record: its sources and the fail-closed
// consumption rules (spec section 16 for Phase 0; spec 1.1 and 15.4 for Phase 1; plan
// phase-1-wave-6-7 sections 1.1 item 3 and 7, W7-GATE deliverable 3).
//
// Phase 0 (`consumeReview`, used by the unchanged Phase-0 runner): an INDEPENDENT
// reviewer of a DIFFERENT model family records a verdict bound to the passing revision
// and evidence digest. The handoff is refused, each with its own reason, when it is
// absent, unreadable or malformed, names an unknown family, declares a family its
// observed identity does not belong to, is of the producer's family, is stale
// (another revision or digest) or records verdict `fail`.
//
// Phase 1 (`consumePhase1Review`): a review file can only CLAIM an identity, so the
// sign-off consumes a TRUSTED REVIEW RECEIPT minted by the runtime that carried the
// reviewing turn, and decides it ONLY through the contract (`@afw/schemas`):
//   - `parseReviewReceipt` (strict shape, recomputed receipt digest);
//   - the injected `ReviewVerifier`, which re-reads the runtime's own record of the
//     reviewing turn (never the receipt's fields);
//   - the trusted resolver's `familyOfObservedModel` for the transport-observed model;
//   - `producerFamiliesFromTrailers` over the phase-range commits (their
//     `Produced-By-Family` trailers) plus the attested backfill parsed by
//     `parseProducerBackfill` — the producer set is DERIVED, never asserted;
//   - `reviewDecision`, which accepts only ONE reviewer whose observed family is known,
//     equals the receipt's family, lies OUTSIDE the producer set, is bound to this exact
//     candidate revision and digest, and recorded verdict `pass`.
// There is no partitioned or split review mode. A missing receipt means no reviewer
// outside the producer set was reachable (`review.third-family-unavailable`).

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import {
  parseProducerBackfill,
  parseReviewReceipt,
  producerFamiliesFromTrailers,
  reviewDecision,
  type AcceptedReviewRecord,
  type GateReport,
  type ModelFamily,
  type PhaseCommit,
  type ProducerBackfill,
  type ReviewReceipt,
  type ReviewRejection,
  type ReviewVerification,
} from "@afw/schemas";
import type { TrustedGateInputs } from "../../acceptance/lib/phase1.ts";

// =====================================================================================
// Phase 0: the handoff record (the Phase-0 runner's review path)
// =====================================================================================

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

/** The default review path under the work root, used when no `--review` is given (Phase 0 only). */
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

/** Alias table collapsing model names to a canonical family for the Phase-0 independence check. */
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

/** The families the Phase-0 alias table knows; any other canonical token is UNKNOWN. */
const KNOWN_PHASE0_FAMILIES: ReadonlySet<string> = new Set(Object.values(FAMILY_ALIASES));

/**
 * Canonicalize a model-family / identity string to its family. "claude-opus-4-8"
 * and "anthropic" both map to `anthropic`; "gpt-6.2-astra" and "codex" both map to
 * `openai`. An unknown token maps to its own first alphanumeric segment (which
 * `isKnownPhase0Family` then reports as unknown, so it is refused, never compared).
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

/** Whether a canonical family is one the Phase-0 alias table knows. */
export function isKnownPhase0Family(family: string): boolean {
  return KNOWN_PHASE0_FAMILIES.has(family);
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
 * Consume a Phase-0 review, fail-closed. Each refusal carries its own distinct reason:
 * absent; unreadable / malformed; an UNKNOWN reviewer family (declared or observed);
 * an observed identity outside the declared family; SAME model family as the
 * producer; stale (revision or digest mismatch); or verdict `fail`. Only an
 * independent + consistent + fresh + pass review is accepted.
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
  const observedFamily = canonicalFamily(h.observedReviewerIdentity);
  const producerFamily = canonicalFamily(ctx.producerFamily);
  if (!isKnownPhase0Family(reviewerFamily) || !isKnownPhase0Family(observedFamily)) {
    const which = !isKnownPhase0Family(reviewerFamily)
      ? `reviewer family "${h.reviewerModelFamily}"`
      : `observed reviewer identity "${h.observedReviewerIdentity}"`;
    return {
      accepted: false,
      record,
      reason: `unknown model family — the ${which} resolves to no known family; an unknown family is never independent`,
    };
  }
  if (observedFamily !== reviewerFamily) {
    return {
      accepted: false,
      record,
      reason:
        `identity/family mismatch — the observed reviewer identity "${h.observedReviewerIdentity}" (${observedFamily}) ` +
        `is not of the declared reviewer family "${h.reviewerModelFamily}" (${reviewerFamily})`,
    };
  }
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

// =====================================================================================
// Phase 1: the trusted review receipt, decided only through the contract
// =====================================================================================

/** The last commit before Phase-1 implementation: the base of the phase range. */
export const PHASE1_BASE_REVISION = "cb23035ddd1bd5827bab92f6e06278dd3310147b";

/** The phase range a candidate's producer set is derived over: `<base>..<candidate revision>`. */
export function phaseRangeOf(revision: string, base: string = PHASE1_BASE_REVISION): string {
  return `${base}..${revision}`;
}

const FULL_ID = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

function git(repoRoot: string, args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024, windowsHide: true,
  });
}

/**
 * Every commit of `<base>..<revision>` with its full id and message. The base must be
 * an ancestor of the revision, and the listing must name exactly as many full ids as
 * `git rev-list --count` reports (a truncated or shallow history throws, never yields
 * a smaller producer set).
 */
export function phaseCommitsFromGit(repoRoot: string, revision: string, base: string = PHASE1_BASE_REVISION): PhaseCommit[] {
  if (!FULL_ID.test(revision) || !FULL_ID.test(base)) throw new Error("the phase range needs full commit ids at both ends");
  const ancestor = spawnSync("git", ["merge-base", "--is-ancestor", base, revision], { cwd: repoRoot, stdio: "ignore", windowsHide: true });
  if (ancestor.status !== 0) throw new Error(`the phase base ${base} is not an ancestor of ${revision}`);
  const range = phaseRangeOf(revision, base);
  const expected = Number.parseInt(git(repoRoot, ["rev-list", "--count", range]).trim(), 10);
  const listing = git(repoRoot, ["log", "--format=%H%x1f%B%x1e", range]);
  const commits: PhaseCommit[] = [];
  for (const record of listing.split("\x1e")) {
    const trimmed = record.replace(/^\s+/, "");
    if (trimmed === "") continue;
    const at = trimmed.indexOf("\x1f");
    const commit = at > 0 ? trimmed.slice(0, at) : "";
    if (!FULL_ID.test(commit)) throw new Error("the phase-range listing carries a malformed commit id");
    commits.push({ commit, message: trimmed.slice(at + 1) });
  }
  if (!Number.isSafeInteger(expected) || commits.length !== expected || new Set(commits.map((c) => c.commit)).size !== commits.length) {
    throw new Error(`the phase-range listing names ${commits.length} commit(s), git counts ${expected}`);
  }
  return commits;
}

/**
 * The trusted producer input for a candidate (`TrustedGateInputs.producerCommits`):
 * the phase-range commits from git and the attested backfill parsed by the contract's
 * `parseProducerBackfill` (the committed `afw-producer-backfill/1` file).
 */
export function producerCommitsOf(opts: {
  readonly repoRoot: string;
  readonly revision: string;
  readonly backfillText: string;
  readonly base?: string;
}): { readonly range: string; readonly commits: readonly PhaseCommit[]; readonly backfill: readonly ProducerBackfill[] } {
  const base = opts.base ?? PHASE1_BASE_REVISION;
  return {
    range: phaseRangeOf(opts.revision, base),
    commits: phaseCommitsFromGit(opts.repoRoot, opts.revision, base),
    backfill: parseProducerBackfill(opts.backfillText),
  };
}

/** The derived producer family set of a candidate (or why it cannot be derived). */
export type ProducerSet =
  | { readonly ok: true; readonly range: string; readonly families: readonly ModelFamily[] }
  | { readonly ok: false; readonly error: string };

/**
 * Derive the producer family set for a candidate revision through the contract's
 * `producerFamiliesFromTrailers`. The trusted commits must cover EXACTLY
 * `<PHASE1_BASE_REVISION>..<candidate revision>` and include the candidate commit; a
 * commit with neither a trailer nor an attested row makes the set unknown.
 */
export async function producerSetOf(trusted: Pick<TrustedGateInputs, "producerCommits">, revision: string): Promise<ProducerSet> {
  try {
    const { range, commits, backfill } = await trusted.producerCommits();
    const expected = phaseRangeOf(revision);
    if (range !== expected) throw new Error(`the producer commits cover ${range}, not ${expected}`);
    if (!commits.some((c) => c.commit === revision)) throw new Error("the producer commits do not include the candidate revision");
    return { ok: true, range, families: producerFamiliesFromTrailers(commits, backfill) };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

/** Where a Phase-1 review receipt came from: only an explicit `--review` supplies one. */
export interface Phase1ReviewSource {
  readonly supplied: boolean;
  readonly raw?: unknown;
  readonly parseError?: string;
}

/** Read the `--review` receipt file (no default location: absence means no reviewer was reachable). */
export function readPhase1ReviewSource(reviewArg: string | undefined, readFile: (file: string) => string = (f) => readFileSync(f, "utf8")): Phase1ReviewSource {
  if (reviewArg === undefined || reviewArg.trim() === "") return { supplied: false };
  let text: string;
  try {
    text = readFile(reviewArg.trim());
  } catch (error) {
    return { supplied: true, parseError: `the review receipt cannot be read: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}` };
  }
  try {
    return { supplied: true, raw: JSON.parse(text) as unknown };
  } catch (error) {
    return { supplied: true, parseError: `the review receipt is not JSON: ${(error as Error).message}` };
  }
}

/** The outcome of consuming a Phase-1 review (`stage` maps onto `Phase1ReviewStage.review`). */
export type Phase1ReviewOutcome =
  | { readonly stage: "accepted"; readonly record: AcceptedReviewRecord; readonly producer: ProducerSet }
  | { readonly stage: "rejected"; readonly rejection: ReviewRejection; readonly reason: string; readonly producer: ProducerSet }
  | { readonly stage: "third-family-unavailable"; readonly reason: string; readonly producer: ProducerSet };

async function verificationOf(verifier: TrustedGateInputs["reviewVerifier"], raw: unknown): Promise<ReviewVerification | undefined> {
  let receipt: ReviewReceipt;
  try {
    receipt = parseReviewReceipt(raw);
  } catch {
    return undefined; // `reviewDecision` refuses the malformed receipt itself
  }
  try {
    return await verifier.verify(receipt);
  } catch (error) {
    return { verified: false, reason: `the review verifier failed: ${(error as Error).message}` };
  }
}

/**
 * Consume the Phase-1 review for a candidate, fail-closed, ONLY through the contract:
 * the receipt is parsed by `parseReviewReceipt`, verified by the injected
 * `ReviewVerifier` against the runtime's own record, its observed model classified by
 * the trusted resolver, the producer set derived by `producerFamiliesFromTrailers`,
 * and the decision taken by `reviewDecision` — each rejection with its own code:
 * `review-malformed`, `review-unverified`, `review-observation-mismatch`,
 * `review-family-unknown`, `review-family-mismatch`, `review-same-family`,
 * `review-stale-revision`, `review-stale-digest`, `review-failed-verdict`.
 * No receipt at all means no reviewer outside the producer set was reachable.
 */
export async function consumePhase1Review(input: {
  readonly source: Phase1ReviewSource;
  readonly candidate: { readonly revision: string; readonly evidenceDigest: string };
  readonly trusted: Pick<TrustedGateInputs, "reviewVerifier" | "modelFamilies" | "producerCommits">;
}): Promise<Phase1ReviewOutcome> {
  const producer = await producerSetOf(input.trusted, input.candidate.revision);
  const set = producer.ok ? `{${producer.families.join(", ")}}` : "unknown";
  if (!input.source.supplied) {
    return {
      stage: "third-family-unavailable",
      reason: `no review receipt was supplied: no independent reviewer outside the producer family set ${set} was reachable`,
      producer,
    };
  }
  // A SUPPLIED review that is unreadable, or that is JSON null/absent content, is handed to
  // the contract as a non-receipt, so the refusal is the contract's own
  // `review-malformed` — absence (`review-absent`) belongs only to an omitted receipt,
  // which is the reviewer-unavailable path above.
  const raw = input.source.parseError !== undefined ? { unreadable: input.source.parseError }
    : input.source.raw === null || input.source.raw === undefined ? { supplied: "an empty review receipt (JSON null)" }
      : input.source.raw;
  const verification = await verificationOf(input.trusted.reviewVerifier, raw);
  const decision = reviewDecision({
    receipt: raw,
    verification,
    candidate: { revision: input.candidate.revision, evidenceDigest: input.candidate.evidenceDigest },
    producerFamilies: producer.ok ? producer.families : [],
    producerIdentity: producer.ok ? producer.range : "unknown phase range",
    familyOfObservedModel: (modelId: string) => input.trusted.modelFamilies.familyOfObservedModel(modelId),
  });
  if (decision.accepted) return { stage: "accepted", record: decision.record, producer };
  const detail = input.source.parseError !== undefined && decision.rejection === "review-malformed"
    ? `: ${input.source.parseError}`
    : (input.source.raw === null || input.source.raw === undefined) && decision.rejection === "review-malformed" ? ": the supplied review receipt is JSON null"
    : !producer.ok && decision.rejection === "review-family-unknown" ? ` (${producer.error})` : "";
  return { stage: "rejected", rejection: decision.rejection, reason: decision.reason + detail, producer };
}
