// @afw/compaction — the raw-first compaction contract (spec 13.2).
//
// Boundary compaction is applied only at boundaries the runtime owns: the tool
// results it relays and the transcripts it stores. The contract is raw-first:
//
//   - exact admitted-raw capture, durable storage and handle creation happen in
//     ONE operation, before any lossy projection is published;
//   - the raw is the credential-free admitted bytes (spec 13.1);
//   - a projection falls back to the raw when a transform fails or is not smaller,
//     and never emits more than the raw;
//   - failures and exit codes are kept in full (house style);
//   - the capability-bound handle retrieves the complete recoverable original, and
//     the compacted form is summary-first with that handle.
//
// W1-COMPACT publishes only the contract types and an honest stub; W2-RDC fills it.

import { unimplemented } from "./unimplemented.ts";
import type { RawBytes, RawHandle, CaptureBinding, ReadAuthority, RunCapability } from "./types.ts";

/**
 * The atomic raw-first capture (spec 13.2): the admitted raw bytes together with
 * the capability-bound handle to their durable, complete recoverable original.
 * Produced before any projection is published. The raw retains the input in full,
 * including any failure output and exit code.
 */
export interface Capture {
  readonly producer: CaptureBinding;
  /** Capability-bound handle to the complete recoverable original. */
  readonly handle: RawHandle;
  /** The admitted (credential-free) raw bytes, retained in full. */
  readonly raw: RawBytes;
}

/**
 * A summary-first projection of a captured raw (spec 13.2). It is never larger
 * than the raw, and it always carries the handle back to the complete original.
 * When no smaller form is produced the projection falls back to the raw.
 */
export interface Projection {
  /**
   * The summary-first projected bytes. Invariant (enforced by the W2-RDC
   * implementation): `bytes.byteLength <= capture.raw.byteLength`.
   */
  readonly bytes: RawBytes;
  /** The capability-bound handle to the complete recoverable original. */
  readonly handle: RawHandle;
  /** True when a smaller transform was produced; false when it fell back to raw. */
  readonly compacted: boolean;
}

/**
 * The raw-first compaction store (spec 13.2). Pure interface; the concrete store
 * is injected at composition (W4-INT). Inputs are already credential-free admitted
 * bytes (redaction happens at the boundary in `redactor.ts` before capture).
 */
export interface CompactionStore {
  /**
   * Atomically capture the admitted raw, store it durably and create its
   * capability-bound handle — all in one operation, before any projection is
   * published (spec 13.2). `raw` must already be credential-free (spec 13.1).
   */
  capture(raw: RawBytes): Capture;

  /**
   * Produce the summary-first projection of a capture. Falls back to the raw when
   * a transform fails or is not smaller; never emits more than the raw (spec 13.2).
   */
  compact(capture: Capture): Projection;

  /**
   * Retrieve the complete recoverable original for a handle, bound to the run
   * capability (spec 13.1/13.2). A lookup without the run capability is refused.
   */
  open(handle: RawHandle): RawBytes;
}

/**
 * Honest W1-COMPACT stub: every method throws `unimplemented`. Wave 2 (W2-RDC)
 * replaces it with the real raw-first capture; composition (W4-INT) injects it.
 */
export const unimplementedCompactionStore: CompactionStore = {
  capture(_raw: RawBytes): Capture {
    return unimplemented("CompactionStore.capture");
  },
  compact(_capture: Capture): Projection {
    return unimplemented("CompactionStore.compact");
  },
  open(_handle: RawHandle): RawBytes {
    return unimplemented("CompactionStore.open");
  },
};

/** Trusted storage adapter. A handle permanently identifies a single producing binding. */
export interface CaptureStorage extends Omit<CompactionStore, "capture"> {
  capture(raw: RawBytes, producer: CaptureBinding): Capture;
  producer(handle: RawHandle): CaptureBinding | undefined;
}

/** Bind at the authenticated receiver, before handing a store to a write or read site. */
export function bindCompactionStore(
  storage: CaptureStorage, producer: CaptureBinding, capability: RunCapability, authority: ReadAuthority,
): CompactionStore {
  const origin = structuredClone(producer);
  function authorize(handle: RawHandle): CaptureBinding {
    const stored = storage.producer(handle);
    if (!stored || stored.runId !== origin.runId || !authority.allowsRead(capability, stored)) {
      throw new Error("raw handle access denied");
    }
    return stored;
  }
  return {
    capture(raw) { return storage.capture(raw, structuredClone(origin)); },
    compact(capture) {
      const stored = authorize(capture.handle);
      return storage.compact({ producer: stored, handle: capture.handle, raw: storage.open(capture.handle) });
    },
    open(handle) {
      authorize(handle);
      return storage.open(handle);
    },
  };
}
