// @afw/compaction public surface.
//
// Boundary compaction and the credential-redaction boundary (spec section 13).
// W2-RDC fills the Wave-1 skeleton: the credential-redaction boundary (spec 13.1)
// applied before every framework-owned write and before delivery to any model,
// cross-model reviewer or host chat, and the raw-first capture + summary-first
// compaction (spec 13.2). Write sites call redaction through the `Redactor`
// interface and the concrete redactor is injected at composition (W4-INT).
//
// Packaging follows @afw/schemas: the deliverable is the Bun TypeScript source
// exported from this file; there is no transpiled artifact to go stale.

// Shared primitive seams (spec 13.1/13.2).
export type { RawBytes, RawHandle, RunCapability, CaptureBinding, ReadAuthority } from "./types.ts";

// The credential-redaction boundary (spec 13.1).
export type {
  Redactor,
  RedactorConfig,
  ArgumentAdmission,
  AuthorizedRawReader,
  RedactionOutcome,
  RedactionError,
  RedactionErrorCode,
  RedactionSink,
} from "./redactor.ts";
export { createRedactor } from "./redactor.ts";

// The raw-first compaction contract (spec 13.2).
export type {
  Capture,
  Projection,
  Projector,
  CompactOptions,
  CompactionStore,
  CaptureStorage,
  CaptureStorageOptions,
  StorageEvent,
} from "./raw-first.ts";
export { bindCompactionStore, createInMemoryCaptureStorage, createDurableCaptureStorage, captureAdmitted } from "./raw-first.ts";
