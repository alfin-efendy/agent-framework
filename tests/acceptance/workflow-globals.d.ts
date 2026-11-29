// Ambient declarations for the workflow-script sandbox globals (spec section 9.3).
//
// A workflow script (for example `read-only-cross-driver.workflow.ts`) runs inside
// the QuickJS-NG sandbox, where `agent()`, `parallel()` and `args` are provided by
// the host and the prelude — not imported. These ambient declarations let the
// workflow source type-check as the readable spec artifact it is, without adding
// any runtime code (declarations are erased): the sandbox still receives only the
// plain JavaScript body.

declare global {
  /** Dispatch one agent call; resolves to the (host-validated) value, or null. */
  function agent(prompt: string, opts?: Record<string, unknown>): Promise<unknown>;
  /** A barrier that fills result slots in input order and never rejects. */
  function parallel(fns: Array<() => unknown>): Promise<unknown[]>;
  /** The verbatim args value passed to the workflow. */
  const args: unknown;
}

export {};
