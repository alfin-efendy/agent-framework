// The runtime's own record of a settled turn, the review receipt minted for a reviewing
// turn, and the journal-backed `ReviewVerifier` (spec 11, 15.4; plan phase-1-wave-6-7
// section 1.1 items 3, 6 and 8).
//
// A review file can only CLAIM a reviewer identity. What makes a review evidence is the
// trusted runtime's record of the reviewing turn:
//   - at settlement the supervisor writes a durable OBSERVATION next to the run journal:
//     the model the TRANSPORT reported (`Settlement.observedModel`, never the request),
//     the driver and route that carried the turn, and the digest of the exact settle
//     record the journal holds;
//   - for a reviewing turn (a call bound to a candidate through `review: { revision,
//     evidenceDigest }` whose settled value carries a `verdict`), it mints a
//     `ReviewReceipt` binding that observed model, its resolved family and the verdict
//     to the candidate;
//   - `JournalReviewVerifier.verify` RE-READS the run journal and the observation and
//     returns what the runtime recorded — never the receipt's own fields.

import { closeSync, fsyncSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createRunScopedDirectory } from "./registry-root.ts";
import * as path from "node:path";
import {
  PHASE1_DRIVER_IDS, evidenceDigest, isEvidenceDigest, isModelFamily, mintReviewReceipt,
  type JournalRecord, type Phase1DriverId, type ReviewReceipt, type ReviewVerification, type ReviewVerifier,
} from "@afw/schemas";
import { runDir } from "../contracts/run-registry.ts";
import { Journal } from "../journal/journal.ts";
import type { ModelFamilyResolver } from "../contracts/model-family.ts";

/** The durable observation of one settled turn (the runtime's own record). */
export interface TurnObservation {
  readonly format: "afw-turn-observation/1";
  readonly runId: string;
  readonly opId: string;
  readonly callIdentity: string;
  readonly driver: string;
  readonly driverVersion: string;
  /** The launch route (the confined worker's route), or `in-process` for an unconfined in-process driver. */
  readonly route: string;
  /** The model the transport itself reported for this turn. */
  readonly observedModel: string;
  /** `evidenceDigest` of the exact settle record the run journal holds for this op. */
  readonly settleDigest: string;
}

function writeDurable(file: string, value: unknown): void {
  createRunScopedDirectory(path.dirname(file));
  const fd = openSync(file, "w");
  try {
    writeFileSync(fd, JSON.stringify(value));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function readJson<T>(file: string): T | undefined {
  try { return JSON.parse(readFileSync(file, "utf8")) as T; } catch { return undefined; }
}

const SAFE_OP = /^[A-Za-z0-9._-]+$/;

export function observationPath(dir: string, opId: string): string {
  return path.join(dir, "observations", `${opId}.json`);
}
export function reviewReceiptPath(dir: string, opId: string): string {
  return path.join(dir, "reviews", `${opId}.json`);
}

/** The last journaled legacy settle record of an op (the exact record the journal holds). */
export function journaledSettle(records: readonly JournalRecord[], opId: string): Extract<JournalRecord, { kind: "settle" }> | undefined {
  return records.findLast((row): row is Extract<JournalRecord, { kind: "settle" }> =>
    row.kind === "settle" && !("format" in row) && row.opId === opId);
}

function journaledDispatch(records: readonly JournalRecord[], opId: string): Extract<JournalRecord, { kind: "dispatch" }> | undefined {
  return records.findLast((row): row is Extract<JournalRecord, { kind: "dispatch" }> =>
    row.kind === "dispatch" && !("format" in row) && row.opId === opId);
}

/** The candidate a reviewing turn is bound to, from its own (journaled) call options. */
export function reviewBindingOf(options: unknown): { readonly revision: string; readonly evidenceDigest: string } | undefined {
  const review = options && typeof options === "object" ? (options as Record<string, unknown>)["review"] : undefined;
  if (!review || typeof review !== "object" || Array.isArray(review)) return undefined;
  const r = review as Record<string, unknown>;
  return typeof r["revision"] === "string" && r["revision"].trim() !== "" && isEvidenceDigest(r["evidenceDigest"])
    ? { revision: r["revision"], evidenceDigest: r["evidenceDigest"] as string } : undefined;
}

function verdictOf(value: unknown): "pass" | "fail" | undefined {
  const verdict = value && typeof value === "object" ? (value as Record<string, unknown>)["verdict"] : undefined;
  return verdict === "pass" || verdict === "fail" ? verdict : undefined;
}

/**
 * Record the observation of a settled turn and, for a reviewing turn on a Phase-1
 * route, mint its review receipt. Returns the receipt when one was minted. Writes
 * nothing when the transport reported no model.
 */
export function recordTurnObservation(input: {
  readonly dir: string;
  readonly runId: string;
  readonly opId: string;
  readonly callIdentity: string;
  readonly driver: { readonly id: string; readonly version: string };
  readonly route: string;
  readonly observedModel: string | undefined;
  readonly records: readonly JournalRecord[];
  readonly resolver?: ModelFamilyResolver;
}): ReviewReceipt | undefined {
  const { dir, runId, opId, observedModel } = input;
  if (typeof observedModel !== "string" || observedModel.trim() === "" || !SAFE_OP.test(opId)) return undefined;
  const settle = journaledSettle(input.records, opId);
  if (!settle) return undefined;
  const settleDigest = evidenceDigest(settle);
  const observation: TurnObservation = {
    format: "afw-turn-observation/1", runId, opId, callIdentity: input.callIdentity, driver: input.driver.id,
    driverVersion: input.driver.version, route: input.route, observedModel, settleDigest,
  };
  writeDurable(observationPath(dir, opId), observation);
  const dispatch = journaledDispatch(input.records, opId);
  const candidate = reviewBindingOf(dispatch?.options);
  const verdict = verdictOf((settle as { value?: unknown }).value);
  const family = input.resolver?.familyOfObservedModel(observedModel);
  if (!candidate || !verdict || !isModelFamily(family) || !(PHASE1_DRIVER_IDS as readonly string[]).includes(input.driver.id)) {
    return undefined;
  }
  const receipt = mintReviewReceipt({
    candidate, verdict, observedModel, observedFamily: family,
    route: { driver: input.driver.id as Phase1DriverId, route: input.route },
    settlement: { runId, opId, settleDigest },
  });
  writeDurable(reviewReceiptPath(dir, opId), receipt);
  return receipt;
}

/**
 * The injected `ReviewVerifier` over the runtime's journal (plan 1.1 item 8). For a
 * receipt it re-reads the run journal (which validates its own sequence) and the
 * supervisor's observation of the named settlement, and reports what THEY record: the
 * transport-observed model, the verdict in the journaled settle value, the candidate
 * digest in the reviewing turn's journaled input and the digest of the settle record.
 * A missing or inconsistent record is `verified: false`; the receipt's own fields are
 * never echoed.
 */
export class JournalReviewVerifier implements ReviewVerifier {
  constructor(private readonly workRoot: string) {}

  async verify(receipt: ReviewReceipt): Promise<ReviewVerification> {
    const fail = (reason: string): ReviewVerification => ({ verified: false, reason });
    const { runId, opId } = receipt.settlement ?? {};
    if (typeof runId !== "string" || typeof opId !== "string" || !SAFE_OP.test(runId) || !SAFE_OP.test(opId)) {
      return fail("the receipt names no runtime settlement");
    }
    const dir = runDir(this.workRoot, runId);
    let records: JournalRecord[];
    try {
      records = new Journal(path.join(dir, "journal.jsonl")).readAll();
    } catch {
      return fail("the reviewing run's journal is absent or does not verify");
    }
    const settle = journaledSettle(records, opId);
    const dispatch = journaledDispatch(records, opId);
    if (!settle || !dispatch) return fail("the runtime journal records no settled reviewing turn for this operation");
    const settleDigest = evidenceDigest(settle);
    const observation = readJson<TurnObservation>(observationPath(dir, opId));
    if (!observation || observation.format !== "afw-turn-observation/1" || observation.runId !== runId || observation.opId !== opId ||
        observation.settleDigest !== settleDigest || observation.driver !== dispatch.driver ||
        observation.driverVersion !== dispatch.driverVersion || typeof observation.observedModel !== "string") {
      return fail("the runtime's observation of the reviewing turn is absent or does not bind its settle record");
    }
    if (receipt.route?.driver !== observation.driver || receipt.route.route !== observation.route) {
      return fail("the reviewing turn ran on another route");
    }
    const candidate = reviewBindingOf(dispatch.options);
    const verdict = verdictOf((settle as { value?: unknown }).value);
    if (!candidate || !verdict) return fail("the reviewing turn carries no candidate binding or verdict");
    // The candidate the receipt claims is checked against the INDEPENDENTLY journaled
    // reviewing input — its revision as well as its digest (review M6): a retained digest
    // can never be attributed to another revision.
    if (receipt.candidate?.revision !== candidate.revision || receipt.candidate.evidenceDigest !== candidate.evidenceDigest) {
      return fail("the receipt's candidate revision or digest differs from the journaled reviewing input");
    }
    return { verified: true, observedModel: observation.observedModel, verdict, candidateDigest: candidate.evidenceDigest, settleDigest };
  }
}
