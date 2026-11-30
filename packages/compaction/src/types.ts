// @afw/compaction — shared primitive types for the redaction boundary and the
// raw-first contract (spec 13.1, 13.2).
//
// Captures persist the same resolved grant used by admission and the journal.
// The behaviour is filled in Wave 2 (W2-RDC); here we fix only the shapes that
// Wave-2 write sites compose against.

import type { Grant } from "@afw/schemas";

/**
 * Admitted raw bytes: the credential-free bytes admitted to the runtime (spec
 * 13.1 — the "recoverable original" is defined as the credential-free admitted
 * bytes, not the unredacted stream). Byte length is the unit for the raw-first
 * size invariant (spec 13.2: never emit a projection larger than the raw).
 */
export type RawBytes = Uint8Array;

/**
 * A capability-bound handle to the complete recoverable original (spec 13.2).
 * It is opaque: it carries no bytes, and every lookup against it is bound to the
 * run capability (spec 13.1). The concrete handle encoding is chosen in Wave 2.
 */
export interface RawHandle {
  /** Opaque reference to the stored recoverable original; carries no secret. */
  readonly handle: string;
}

/**
 * The run capability a handle lookup is bound to (spec 13.1: "Every handle
 * lookup is bound to the run capability"). Opaque in this skeleton; the concrete
 * authority is wired at composition (W4-INT). Run capabilities travel only on the
 * private control channel, never in redacted evidence.
 */
export interface RunCapability {
  /** Opaque capability identifier; never a stored secret. */
  readonly capabilityId: string;
}

/** Immutable provenance persisted alongside the admitted bytes. */
export interface CaptureBinding {
  readonly runId: string;
  readonly grant: Grant;
}

/** Receiver-owned access to the current grant. Re-evaluated on every read. */
export interface ReadAuthority {
  allowsRead(capability: RunCapability, producer: CaptureBinding): boolean;
}
