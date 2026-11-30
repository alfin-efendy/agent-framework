// @afw/compaction public surface.
//
// Boundary compaction and the credential-redaction boundary (spec section 13).
// This is the W1-COMPACT skeleton: it fixes the public surface Wave-2 write sites
// compose against — the `Redactor` interface (spec 13.1) and the raw-first
// contract types (spec 13.2) — plus honest stubs that throw `unimplemented` where
// behaviour is not yet filled. The implementation lands in Wave 2 (W2-RDC).
//
// Packaging follows @afw/schemas: the deliverable is the Bun TypeScript source
// exported from this file; there is no transpiled artifact to go stale.

// Shared primitive seams (spec 13.1/13.2).
export type { RawBytes, RawHandle, RunCapability, CaptureBinding, ReadAuthority } from "./types.ts";

// The honest `unimplemented` marker every stub throws.
export { UnimplementedError, unimplemented } from "./unimplemented.ts";

// The credential-redaction boundary (spec 13.1).
export type {
  Redactor,
  ArgumentAdmission,
  AuthorizedRawReader,
  RedactionOutcome,
  RedactionError,
  RedactionErrorCode,
  RedactionSink,
} from "./redactor.ts";
export { unimplementedRedactor } from "./redactor.ts";

// The raw-first compaction contract (spec 13.2).
export type { Capture, Projection, CompactionStore, CaptureStorage } from "./raw-first.ts";
export { bindCompactionStore, unimplementedCompactionStore } from "./raw-first.ts";
