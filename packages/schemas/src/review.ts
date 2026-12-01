// The independent cross-model review: a trusted receipt, an injected verifier and the
// producer family set (spec 1.1, 15.4; plan phase-1-wave-6-7 section 1.1 item 3).
//
// A review file can only CLAIM a reviewer identity. What makes the sign-off evidence:
//   1. The reviewing turn runs through the trusted runtime, whose transport reports the
//      model that answered (`Settlement.observedModel`) and whose own journal records
//      the settlement. The runtime mints a `ReviewReceipt` binding that observed model,
//      its resolved family and the verdict to the exact candidate revision and digest.
//   2. The gate runner never trusts the receipt's own fields: an injected
//      `ReviewVerifier` re-reads the runtime's record of the reviewing turn and returns
//      what IT observed. `reviewDecision` accepts only when the verifier's observation,
//      the receipt, the trusted family resolver and the candidate all agree, and the
//      reviewer family is outside the producer family set.
//   3. The producer family set is DERIVED from the phase-range commit trailers
//      (`Produced-By-Family: <family>`) plus the one-time attested backfill — never
//      taken from the review file — so an omitted producer cannot widen independence.

import { evidenceDigest, isEvidenceDigest } from "./digest.ts";
import { isModelFamily, MODEL_FAMILIES, PHASE1_DRIVER_IDS, type ModelFamily, type Phase1DriverId } from "./phase1-gate.ts";

export const REVIEW_RECEIPT_FORMAT = "afw-review-receipt/1" as const;

/** The receipt the trusted runtime mints for one reviewing turn. */
export interface ReviewReceipt {
  readonly format: typeof REVIEW_RECEIPT_FORMAT;
  /** The exact unsigned candidate the review is bound to. */
  readonly candidate: { readonly revision: string; readonly evidenceDigest: string };
  readonly verdict: "pass" | "fail";
  /** The model id the review transport itself reported for the reviewing turn. */
  readonly observedModel: string;
  /** The family the trusted resolver assigned to `observedModel`. */
  readonly observedFamily: ModelFamily;
  /** The route that carried the reviewing turn. */
  readonly route: { readonly driver: Phase1DriverId; readonly route: string };
  /** Where the runtime journaled the reviewing turn's settlement. */
  readonly settlement: { readonly runId: string; readonly opId: string; readonly settleDigest: string };
  /** `evidenceDigest` over every other field. */
  readonly receiptDigest: string;
}

/** Build a receipt with its digest (used by the trusted runtime that mints it). */
export function mintReviewReceipt(fields: Omit<ReviewReceipt, "format" | "receiptDigest">): ReviewReceipt {
  const payload = { format: REVIEW_RECEIPT_FORMAT, ...fields };
  return { ...payload, receiptDigest: evidenceDigest(payload) };
}

function exactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).sort().join("\n") === [...keys].sort().join("\n");
}
const text = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

/** Parse a receipt strictly and recompute its digest (throws on any defect). */
export function parseReviewReceipt(raw: unknown): ReviewReceipt {
  if (!exactKeys(raw, ["format", "candidate", "verdict", "observedModel", "observedFamily", "route", "settlement", "receiptDigest"])) {
    throw new Error("malformed review receipt");
  }
  const { candidate, route, settlement } = raw;
  if (raw.format !== REVIEW_RECEIPT_FORMAT || !exactKeys(candidate, ["revision", "evidenceDigest"]) || !text(candidate.revision) ||
      !isEvidenceDigest(candidate.evidenceDigest) || (raw.verdict !== "pass" && raw.verdict !== "fail") || !text(raw.observedModel) ||
      !isModelFamily(raw.observedFamily) || !exactKeys(route, ["driver", "route"]) ||
      !(PHASE1_DRIVER_IDS as readonly unknown[]).includes(route.driver) || !text(route.route) ||
      !exactKeys(settlement, ["runId", "opId", "settleDigest"]) || !text(settlement.runId) || !text(settlement.opId) ||
      !isEvidenceDigest(settlement.settleDigest)) {
    throw new Error("malformed review receipt");
  }
  const { receiptDigest, ...payload } = raw;
  if (evidenceDigest(payload) !== receiptDigest) throw new Error("review receipt digest mismatch");
  return raw as unknown as ReviewReceipt;
}

/** What the trusted runtime's own record of the reviewing turn shows. */
export type ReviewVerification =
  | {
    readonly verified: true;
    /** The model the transport reported, from the runtime's record (never from the receipt). */
    readonly observedModel: string;
    readonly verdict: "pass" | "fail";
    /** The candidate digest carried in the reviewing turn's bound input. */
    readonly candidateDigest: string;
    readonly settleDigest: string;
  }
  | { readonly verified: false; readonly reason: string };

/**
 * The injected verifier of review receipts. It re-reads the trusted runtime's journal
 * for `receipt.settlement` and reports what the runtime itself recorded; it never
 * echoes the receipt's fields. W7-GATE must call it; it is composed in Round C.
 */
export interface ReviewVerifier {
  verify(receipt: ReviewReceipt): Promise<ReviewVerification>;
}

/** The distinct review rejections (each with its own reason). */
export const REVIEW_REJECTIONS = [
  "review-absent",
  "review-malformed",
  "review-unverified",
  "review-observation-mismatch",
  "review-family-unknown",
  "review-family-mismatch",
  "review-same-family",
  "review-stale-revision",
  "review-stale-digest",
  "review-failed-verdict",
] as const;
export type ReviewRejection = typeof REVIEW_REJECTIONS[number];

/** The Phase-1 review record the report carries for an accepted review. */
export interface AcceptedReviewRecord {
  readonly reviewerModelFamily: ModelFamily;
  readonly observedReviewerIdentity: string;
  readonly observedReviewerFamily: ModelFamily;
  readonly producerIdentity: string;
  readonly producerFamilies: readonly ModelFamily[];
  readonly verdict: "pass";
  readonly boundRevision: string;
  readonly boundEvidenceDigest: string;
  readonly receiptDigest: string;
}

export type ReviewDecision =
  | { readonly accepted: true; readonly record: AcceptedReviewRecord }
  | { readonly accepted: false; readonly rejection: ReviewRejection; readonly reason: string };

/**
 * Decide a review, fail-closed, each refusal with its own code. Accepted only when:
 * the receipt parses and its digest holds; the injected verifier confirms the
 * runtime's record and its observed model, verdict and candidate digest equal the
 * receipt's; the trusted resolver maps the observed model to the receipt's family; the
 * family is outside the DERIVED producer set; the binding is this candidate; the
 * verdict is pass.
 */
export function reviewDecision(input: {
  readonly receipt: unknown;
  readonly verification: ReviewVerification | undefined;
  readonly candidate: { readonly revision: string; readonly evidenceDigest: string };
  /** From `producerFamiliesFromTrailers` — never from the review file. */
  readonly producerFamilies: readonly ModelFamily[];
  /** The phase range the producer set was derived over (recorded as the producer identity). */
  readonly producerIdentity: string;
  /** The trusted resolver's observed-model classification. */
  readonly familyOfObservedModel: (modelId: string) => ModelFamily | undefined;
}): ReviewDecision {
  const reject = (rejection: ReviewRejection, reason: string): ReviewDecision => ({ accepted: false, rejection, reason });
  if (input.receipt === undefined || input.receipt === null) return reject("review-absent", "no review receipt was supplied");
  let receipt: ReviewReceipt;
  try {
    receipt = parseReviewReceipt(input.receipt);
  } catch (error) {
    return reject("review-malformed", (error as Error).message);
  }
  const v = input.verification;
  if (!v || !v.verified) return reject("review-unverified", v && !v.verified ? v.reason : "the review receipt was not verified against the runtime record");
  if (v.observedModel !== receipt.observedModel || v.verdict !== receipt.verdict || v.candidateDigest !== receipt.candidate.evidenceDigest ||
      v.settleDigest !== receipt.settlement.settleDigest) {
    return reject("review-observation-mismatch", "the runtime record of the reviewing turn differs from the receipt");
  }
  const resolved = input.familyOfObservedModel(receipt.observedModel);
  if (!isModelFamily(resolved)) return reject("review-family-unknown", `the observed model ${receipt.observedModel} resolves to no known family`);
  if (resolved !== receipt.observedFamily) return reject("review-family-mismatch", `the observed model resolves to ${resolved}, not ${receipt.observedFamily}`);
  if (input.producerFamilies.length === 0 || !input.producerFamilies.every(isModelFamily)) {
    return reject("review-family-unknown", "the producer family set is empty or unknown");
  }
  if (input.producerFamilies.includes(resolved)) return reject("review-same-family", `the reviewer family ${resolved} produced part of the phase`);
  if (receipt.candidate.revision !== input.candidate.revision) return reject("review-stale-revision", "the review is bound to another revision");
  if (receipt.candidate.evidenceDigest !== input.candidate.evidenceDigest) return reject("review-stale-digest", "the review is bound to another candidate digest");
  if (receipt.verdict !== "pass") return reject("review-failed-verdict", "the independent reviewer recorded verdict fail");
  return {
    accepted: true,
    record: {
      reviewerModelFamily: resolved,
      observedReviewerIdentity: receipt.observedModel,
      observedReviewerFamily: resolved,
      producerIdentity: input.producerIdentity,
      producerFamilies: MODEL_FAMILIES.filter((family) => input.producerFamilies.includes(family)),
      verdict: "pass",
      boundRevision: receipt.candidate.revision,
      boundEvidenceDigest: receipt.candidate.evidenceDigest,
      receiptDigest: receipt.receiptDigest,
    },
  };
}

// ---- The producer family set (commit trailers + attested backfill) -----------------

/** The commit trailer key naming one contributing model family per line. */
export const PRODUCED_BY_FAMILY_TRAILER = "Produced-By-Family" as const;

/** One commit of the phase range: its full id and message. */
export interface PhaseCommit {
  readonly commit: string;
  readonly message: string;
}

/** One attested backfill row for a commit that predates the trailer. */
export interface ProducerBackfill {
  /** The commit: a full id, or an unambiguous abbreviation (at least 7 hex digits). */
  readonly commit: string;
  readonly families: readonly ModelFamily[];
  /** The attested basis of the row (free text, never a secret). */
  readonly basis?: string;
}

/** The format tag of the attested backfill file. */
export const PRODUCER_BACKFILL_FORMAT = "afw-producer-backfill/1" as const;

const COMMIT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const COMMIT_PREFIX = /^[0-9a-f]{7,64}$/;

/**
 * Parse the attested backfill strictly. The canonical file is
 * `{ format: "afw-producer-backfill/1", attestedBy, attestedOn, phaseBase?, phaseBaseNote?,
 * note?, commits: [{commit, families[], basis?}] }`; a bare `commits` array is also
 * accepted. Commit abbreviations are resolved against the range during derivation.
 */
export function parseProducerBackfill(textValue: string): ProducerBackfill[] {
  const raw: unknown = JSON.parse(textValue);
  let rows: unknown;
  if (Array.isArray(raw)) {
    rows = raw;
  } else if (raw !== null && typeof raw === "object" && (raw as Record<string, unknown>).format === PRODUCER_BACKFILL_FORMAT) {
    const file = raw as Record<string, unknown>;
    const allowed = ["format", "attestedBy", "attestedOn", "phaseBase", "phaseBaseNote", "note", "commits"];
    if (!Object.keys(file).every((key) => allowed.includes(key)) || !text(file.attestedBy) || !text(file.attestedOn) ||
        (file.phaseBase !== undefined && (typeof file.phaseBase !== "string" || !COMMIT_ID.test(file.phaseBase))) ||
        (file.phaseBaseNote !== undefined && (file.phaseBase === undefined || typeof file.phaseBaseNote !== "string")) ||
        (file.note !== undefined && typeof file.note !== "string")) {
      throw new Error("malformed producer backfill file");
    }
    rows = file.commits;
  } else {
    throw new Error("the producer backfill must be an afw-producer-backfill/1 file or an array");
  }
  if (!Array.isArray(rows)) throw new Error("the producer backfill has no commits array");
  const seen = new Set<string>();
  return rows.map((row) => {
    const keys = row && typeof row === "object" ? Object.keys(row) : [];
    if (!keys.includes("commit") || !keys.includes("families") || !keys.every((key) => ["commit", "families", "basis"].includes(key))) {
      throw new Error("malformed producer backfill row");
    }
    const r = row as Record<string, unknown>;
    if (typeof r.commit !== "string" || !COMMIT_PREFIX.test(r.commit) || !Array.isArray(r.families) || r.families.length === 0 ||
        !r.families.every(isModelFamily) || new Set(r.families).size !== r.families.length || (r.basis !== undefined && typeof r.basis !== "string")) {
      throw new Error("malformed producer backfill row");
    }
    if (seen.has(r.commit)) throw new Error(`the producer backfill repeats ${r.commit}`);
    seen.add(r.commit);
    return { commit: r.commit, families: r.families as ModelFamily[], ...(typeof r.basis === "string" ? { basis: r.basis } : {}) };
  });
}

/** The trailer families of one commit message (unknown families throw: unknown is never independent). */
export function trailerFamiliesOf(message: string): ModelFamily[] {
  const families: ModelFamily[] = [];
  for (const line of message.split(/\r?\n/)) {
    const match = /^Produced-By-Family:[ \t]*(\S+)[ \t]*$/.exec(line);
    if (!match) continue;
    const family = match[1]!;
    if (!isModelFamily(family)) throw new Error(`unknown producer family in a trailer: ${family}`);
    if (!families.includes(family)) families.push(family);
  }
  return families;
}

/**
 * The producer family set of a phase range: the union of every commit's
 * `Produced-By-Family` trailers and its attested backfill row. A commit with neither
 * makes the set UNKNOWN and throws — an unattested commit could hide a producer.
 */
export function producerFamiliesFromTrailers(commits: readonly PhaseCommit[], backfill: readonly ProducerBackfill[]): ModelFamily[] {
  if (commits.length === 0) throw new Error("the phase range has no commit");
  for (const { commit } of commits) {
    if (!COMMIT_ID.test(commit)) throw new Error(`not a full commit id: ${commit}`);
  }
  // Each backfill row (full id or abbreviation) must name exactly one commit of the range.
  const attested = new Map<string, readonly ModelFamily[]>();
  for (const row of backfill) {
    const matches = commits.filter((c) => c.commit.startsWith(row.commit));
    if (matches.length > 1) throw new Error(`the producer backfill commit ${row.commit} is ambiguous in the phase range`);
    const resolved = matches[0]?.commit;
    if (!resolved) throw new Error(`the producer backfill commit ${row.commit} is outside the phase range`);
    if (attested.has(resolved)) throw new Error(`the producer backfill repeats resolved commit ${resolved}`);
    attested.set(resolved, row.families);
  }
  const families = new Set<ModelFamily>();
  for (const { commit, message } of commits) {
    const fromTrailers = trailerFamiliesOf(message);
    const fromBackfill = attested.get(commit) ?? [];
    if (fromTrailers.length === 0 && fromBackfill.length === 0) {
      throw new Error(`commit ${commit} has no Produced-By-Family trailer and no attested backfill: the producer set is unknown`);
    }
    for (const family of [...fromTrailers, ...fromBackfill]) families.add(family);
  }
  return MODEL_FAMILIES.filter((family) => families.has(family));
}
