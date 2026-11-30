// Cumulative usage readings and the trusted telemetry adapter (spec 6.2, 6.4).
//
// Usage is accounted per source by cumulative counter: a source's charge is the
// delta from its last authenticated counter, so a duplicate reading charges zero
// and a lost-then-recovered reading charges exactly once (fixtures F27, F28). A
// worker stream binds `runId`/`opId` (its charge converts that operation's
// reservation to a debit); the host stream omits both.
//
// `trustedSourceAdapter` is the `authenticate` hook for runtime-owned
// accounting: in standalone mode, and in the offline Workflow-compatible feed,
// the runtime derives usage from its own settlement evidence, so the reading is
// authentic by construction and the adapter only normalises and range-checks it.
// The cross-run owner (W4) injects a host-usage adapter that verifies the source,
// shared turn and counter against the host integration in its place.

import type { SourceReading } from "../contracts/admission.ts";

export interface SourceReadingOptions {
  readonly runId?: string;
  readonly opId?: string;
  readonly faultId?: string;
  readonly evidenceRef?: string;
}

export function sourceReading(source: string, counter: number, options: SourceReadingOptions = {}): SourceReading {
  return {
    source,
    counter,
    evidenceRef: options.evidenceRef ?? `${source}@${counter}`,
    ...(options.runId !== undefined ? { runId: options.runId } : {}),
    ...(options.opId !== undefined ? { opId: options.opId } : {}),
    ...(options.faultId !== undefined ? { faultId: options.faultId } : {}),
  };
}

export function trustedSourceAdapter(): (evidence: unknown, identity: string) => SourceReading {
  return (evidence: unknown): SourceReading => {
    const reading = evidence as Partial<SourceReading> | null | undefined;
    if (!reading || typeof reading.source !== "string" || !reading.source.trim()) {
      throw new Error("Unverified telemetry source");
    }
    if (!Number.isSafeInteger(reading.counter) || (reading.counter as number) < 0) {
      throw new Error("Invalid telemetry counter");
    }
    return sourceReading(reading.source, reading.counter as number, {
      ...(reading.evidenceRef !== undefined ? { evidenceRef: reading.evidenceRef } : {}),
      ...(reading.runId !== undefined ? { runId: reading.runId } : {}),
      ...(reading.opId !== undefined ? { opId: reading.opId } : {}),
      ...(reading.faultId !== undefined ? { faultId: reading.faultId } : {}),
    });
  };
}
