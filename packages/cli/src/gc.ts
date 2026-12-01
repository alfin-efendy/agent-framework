// `afw gc` — collect expired run state under the run-ownership protocol (spec 10).
//
// GC runs under the run-ownership protocol: it takes the run lock, RE-CHECKS
// eligibility at the moment of deletion, and NEVER collects a run that is running,
// paused or awaiting reconciliation. The authoritative, lock-protected,
// re-checked decision is the registry's `removeIfTerminal`: it acquires the run
// lock, re-reads the lifecycle and collects only a still-terminal row. A `gc`
// racing a `resume`/takeover therefore cannot remove a run that has become active
// — either the resuming owner holds the lock (acquisition fails) or the row is no
// longer terminal (the re-check refuses). The retention policy is configurable;
// a terminal row is a candidate only once it is older than the retention window,
// and the per-row re-check still gates the actual deletion.

import { isGcProtected } from "@afw/workflow";
import type { RunRegistryEntry } from "@afw/workflow";

/** The narrow registry surface `gc` drives (discovery + lock-protected collection). */
export interface GcRegistry {
  list(): Promise<readonly RunRegistryEntry[]>;
  /**
   * Acquire the run lock, RE-CHECK lifecycle AND expiry, and collect (removing
   * payloads + transcripts, preserving the lock protocol) only if still eligible.
   */
  removeIfTerminal(runId: string, retention?: { readonly retentionMs: number; readonly now: number }): Promise<boolean>;
}

/** GC configuration. */
export interface GcOptions {
  /** Retention window: a terminal run older than this is a candidate. */
  readonly retentionMs: number;
  /** The clock (injected for deterministic tests). */
  readonly now?: number;
}

/** Why a run was retained rather than collected. */
export type RetentionReason = "protected" | "unexpired" | "active-at-deletion";

/** The outcome of one `gc` pass. */
export interface GcOutcome {
  readonly collected: readonly string[];
  readonly retained: readonly { readonly runId: string; readonly reason: RetentionReason }[];
}

/**
 * Run one GC pass. Only terminal rows past the retention window are offered to the
 * lock-protected, re-checking `removeIfTerminal`; a row it refuses (lock held by a
 * resume, or the row turned active) is retained as `active-at-deletion`.
 */
export async function runGc(registry: GcRegistry, opts: GcOptions): Promise<GcOutcome> {
  const now = opts.now ?? Date.now();
  const collected: string[] = [];
  const retained: { runId: string; reason: RetentionReason }[] = [];

  for (const entry of await registry.list()) {
    if (isGcProtected(entry.lifecycle)) {
      retained.push({ runId: entry.runId, reason: "protected" });
      continue;
    }
    const age = now - Date.parse(entry.updatedAt);
    if (!(age > opts.retentionMs)) {
      retained.push({ runId: entry.runId, reason: "unexpired" });
      continue;
    }
    // Policy-eligible; the deletion itself is gated by the lock + a re-check of
    // lifecycle AND expiry together, so a run refreshed to active (or to a new
    // terminal timestamp) between discovery and collection is never removed.
    const removed = await registry.removeIfTerminal(entry.runId, { retentionMs: opts.retentionMs, now });
    if (removed) collected.push(entry.runId);
    else retained.push({ runId: entry.runId, reason: "active-at-deletion" });
  }

  return { collected, retained };
}

/** Format the GC outcome as deterministic terminal lines. */
export function formatGcOutcome(outcome: GcOutcome): string {
  const lines = [`afw gc: collected ${outcome.collected.length}, retained ${outcome.retained.length}`];
  for (const runId of outcome.collected) lines.push(`  collected ${runId}`);
  for (const { runId, reason } of outcome.retained) lines.push(`  retained ${runId} (${reason})`);
  return lines.join("\n");
}
