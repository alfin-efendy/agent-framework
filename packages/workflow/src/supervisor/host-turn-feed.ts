// The Workflow-compatible admission path for a PROBED host-usage feed (spec 6.2, 6.3,
// 12.2; fixture F27; plan phase-1-wave-6-7 section 1.1 item 5, W6-WIRE).
//
// A Workflow-compatible turn is offered ONLY for a host integration whose stable turn
// identity and output-token accounting a probe has observed. The contract's attestation
// shape is the host integration's capability record and its linked probe report with the
// `hostTurnFeed` dimension OBSERVED as `true` — its controls exercise the turn id, a host
// debit, worker debits, a reconciled duplicate and a recovered missing source — verified
// by `verifyCapabilityEvidence` against the expected subject and revision. The live feed
// must then attest the SAME turn identity it is admitted for.
//
// An unattested, unobserved, mismatched or tampered feed is refused with ZERO effect: no
// turn is opened, no observation is recorded and the ledger is untouched. The live proof
// of a host feed is GATE-2 (W6-PROBE / W6-DIM); this module only admits a probed one.

import { verifyCapabilityEvidence, type ProbeReport } from "@afw/schemas";
import type { AdmissionStore } from "../contracts/admission.ts";
import type { ObservedTurnFeed } from "../budget/index.ts";

/** The probe attestation of a host integration's turn feed (operator-supplied GATE-2 evidence). */
export interface HostTurnFeedAttestation {
  readonly record: unknown;
  readonly report: unknown;
  readonly expected: { readonly subject: Extract<ProbeReport, { outcome: "exercised" }>["subject"]; readonly revision: string };
}

/** A request to admit a host-usage feed for one shared turn (trusted composition only). */
export interface HostTurnFeedAdmission {
  /** The stable shared turn identity the feed is admitted for. */
  readonly identity: string;
  /** The turn's output-token target (null = no target). */
  readonly total: number | null;
  /** The host integration's turn feed (its turn observation and authenticated meter). */
  readonly feed: ObservedTurnFeed;
  /** The probe attestation; absent, the feed is unattested and refused. */
  readonly attestation?: HostTurnFeedAttestation;
  /** The durable observation store of the shared turn (offline: in memory). */
  readonly store?: AdmissionStore;
}

/** The verdict of the attestation check. */
export type HostTurnFeedVerdict =
  | { readonly admitted: true; readonly probeId: string; readonly reportDigest: string }
  | { readonly admitted: false; readonly reason: string };

/**
 * Verify that a host-usage feed carries the probe attestation the contract defines and
 * attests the turn it is admitted for. Pure: it opens nothing and records nothing.
 */
export function admitHostTurnFeed(admission: HostTurnFeedAdmission): HostTurnFeedVerdict {
  const refuse = (reason: string): HostTurnFeedVerdict => ({ admitted: false, reason });
  if (typeof admission.identity !== "string" || admission.identity.trim() === "") return refuse("the shared turn identity is missing");
  if (admission.total !== null && (!Number.isSafeInteger(admission.total) || admission.total < 0)) return refuse("the turn total is invalid");
  const feed = admission.feed;
  if (!feed || typeof feed.observeTurn !== "function" || typeof feed.authenticate !== "function") {
    return refuse("the host feed has no turn observation and authenticated meter");
  }
  const attestation = admission.attestation;
  if (!attestation) return refuse("the host feed carries no probe attestation");
  let report: ProbeReport;
  try {
    report = verifyCapabilityEvidence(attestation.record, attestation.report, attestation.expected);
  } catch (error) {
    return refuse(`the host feed's probe attestation does not verify: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (report.outcome !== "exercised") return refuse("the host feed's probe did not exercise the route");
  const dimension = report.dimensions.hostTurnFeed;
  if (dimension.state !== "observed" || dimension.value !== true) {
    return refuse("the probe did not observe the host turn feed (stable turn identity and complete accounting)");
  }
  let turn: { readonly identity: string; readonly observationRef: string } | undefined;
  try {
    turn = feed.observeTurn();
  } catch {
    turn = undefined;
  }
  if (!turn || turn.identity !== admission.identity || typeof turn.observationRef !== "string" || turn.observationRef.trim() === "") {
    return refuse("the live host feed does not attest the turn it is admitted for");
  }
  return { admitted: true, probeId: report.probeId, reportDigest: report.evidenceDigest };
}
