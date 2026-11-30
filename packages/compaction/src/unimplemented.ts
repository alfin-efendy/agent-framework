// @afw/compaction — the honest `unimplemented` marker.
//
// W1-COMPACT stands up only the public surface. Every behavioural method on the
// skeleton stubs throws this error rather than returning a fabricated value, so a
// caller that reaches unfinished behaviour fails loudly instead of trusting a
// fake pass (AGENTS.md: never fake a guarantee). Wave 2 (W2-RDC) replaces the
// stubs with the real redaction boundary and raw-first capture.

/** The error every W1-COMPACT stub throws until Wave 2 fills the behaviour. */
export class UnimplementedError extends Error {
  /** Stable discriminator so callers and tests can recognise the marker. */
  readonly code = "unimplemented" as const;

  constructor(feature: string) {
    super(`unimplemented: ${feature} — filled in Wave 2 (W2-RDC)`);
    this.name = "UnimplementedError";
  }
}

/**
 * Throw {@link UnimplementedError} for an unfinished feature. Returns `never`, so
 * it satisfies any stub's declared return type without inventing a value.
 */
export function unimplemented(feature: string): never {
  throw new UnimplementedError(feature);
}
