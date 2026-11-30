// The journal-writer seam (spec 6.1).
//
// The commit service (W2-DUR) and the budget ledger (W2-BUD) must write durable
// records WITHOUT importing the concrete `Journal`, so they compose against this
// interface and the composition root injects the real append-only journal. It is
// PURE TypeScript: a journal record is modelled structurally as a tagged object
// (`kind` plus fields), agreeing with `journal.schema.json` by shape rather than
// by importing the generated `JournalRecord` type (the wave-1 gate checks that the
// shapes agree, exactly as the grant algebra agrees with `grant.schema.json`).

/**
 * One journal record, modelled structurally. Every record is a tagged object with
 * a `kind` discriminator; the concrete journal validates it against
 * `journal.schema.json` before the fsync. Kept as a structural supertype of the
 * generated `JournalRecord` so the real journal satisfies the writer seam without
 * this seam importing the schema package.
 */
export interface JournalEntry {
  readonly kind: string;
  readonly [field: string]: unknown;
}

/**
 * The durable write seam. `append` validates and durably appends one record,
 * fsync'ing before it returns (spec 6.1: fsync the operation inputs before
 * dispatch, the validated settlement before releasing a result). A write site that
 * holds a `JournalWriter` never needs the concrete journal class.
 */
export interface JournalWriter {
  /** Validate and durably append one record, fsync'ing before returning. */
  append(record: JournalEntry): void;
}

/** A read seam over the same journal, for replay and reconciliation (spec 6.1). */
export interface JournalReader {
  /** Read every record in append order. A missing journal reads as empty. */
  readAll(): readonly JournalEntry[];
}
