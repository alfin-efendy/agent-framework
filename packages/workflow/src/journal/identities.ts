// Logical call, stage and item identities (spec section 6.1, "Logical position
// and order"). These are the stable, syntactic coordinates the journal records
// for every dispatch so that strict-prefix replay can compare *positions* and
// resolved inputs — never prompt text, whitespace or completion timing — across
// a revised-script invocation and nested child workflows.
//
// This module is pure: it computes identity strings and ordering, imports no git
// or runtime, and is the single source of truth both the dispatch writer and the
// replay engine share. The input *identity* (the reusable input hash) is computed
// separately by `input-digest.ts`; here we compute logical *position* and the
// operation/effect identity that binds a run, a position and a dispatch generation.

/** The enclosing group a call sits in: a parallel thunk, or a pipeline item/stage. */
export interface GroupPosition {
  readonly kind: "parallel" | "pipeline";
  /** The parallel thunk index, or the pipeline item index (assigned in input order). */
  readonly index: number;
  /** The pipeline stage index, when the group is a pipeline. */
  readonly stage?: number;
}

/**
 * The full logical position of one `agent()` / `workflow()` call: the parent
 * workflow's logical path (`root` for the entrypoint, or a child-invocation
 * descent), the lexical call-site path within that entrypoint, the enclosing
 * parallel/pipeline group if any, and the occurrence at that position (a call
 * site reached more than once — e.g. in a loop — advances the occurrence).
 */
export interface LogicalPosition {
  /** `root`, or a parent descent produced by `childPath` for a nested workflow. */
  readonly parentPath: string;
  /** The lexical call-site path within the entrypoint (its syntactic position). */
  readonly callSite: string;
  /** The enclosing parallel thunk or pipeline item/stage, when inside a group. */
  readonly group?: GroupPosition;
  /** The occurrence index at this exact position (>= 0). */
  readonly occurrence: number;
}

import { createHash } from "node:crypto";

const SEGMENT = /^[^/@\0]+$/;

function requireSegment(value: string, label: string): void {
  if (!SEGMENT.test(value)) throw new Error(`${label} must be a non-empty segment without '/', '@' or NUL`);
}

function groupSegment(group: GroupPosition): string {
  if (!Number.isInteger(group.index) || group.index < 0) throw new Error("group index must be a non-negative integer");
  if (group.stage !== undefined && (!Number.isInteger(group.stage) || group.stage < 0)) {
    throw new Error("pipeline stage must be a non-negative integer");
  }
  const stage = group.stage === undefined ? "" : `:${group.stage}`;
  return `${group.kind}:${group.index}${stage}`;
}

/**
 * The canonical, deterministic call identity for a position. Equal positions
 * always produce the same string and different positions never collide, so the
 * replay engine can key cached results by it. The form is
 * `<parentPath>/<callSite>[/<group>]/@<occurrence>`.
 */
export function logicalCallIdentity(position: LogicalPosition): string {
  requireSegment(position.parentPath, "parentPath");
  requireSegment(position.callSite, "callSite");
  if (!Number.isInteger(position.occurrence) || position.occurrence < 0) {
    throw new Error("occurrence must be a non-negative integer");
  }
  const group = position.group ? `/${groupSegment(position.group)}` : "";
  return `${position.parentPath}/${position.callSite}${group}/@${position.occurrence}`;
}

/**
 * The parent descent for a one-level child workflow: the parent operation's
 * effect identity, the child-invocation call site, and the occurrence of that
 * invocation. Phase 1 permits exactly one nesting level, so a child position's
 * `parentPath` is always a descent from a root-level operation.
 */
export function childPath(parentEffectIdentity: string, childSite: string, childOccurrence: number): string {
  requireSegment(childSite, "childSite");
  if (!Number.isInteger(childOccurrence) || childOccurrence < 0) {
    throw new Error("child occurrence must be a non-negative integer");
  }
  // The parent effect identity itself contains the structural separators, so bind
  // it as an opaque, collision-resistant digest segment that stays deterministic
  // and injective for the descent while remaining a single path segment.
  const folded = createHash("sha256").update(parentEffectIdentity).digest("hex").slice(0, 16);
  return `child-${folded}-${childSite}-${childOccurrence}`;
}

/**
 * The operation/effect identity: binds the run, the logical position and a unique
 * dispatch generation. Resume retains this id for reconciliation; a new
 * authorization (a replacement operation bound to revised inputs) issues a
 * distinct generation, so a superseded commit can never be reused as another
 * execution's result.
 */
export function effectIdentity(runId: string, position: LogicalPosition, generation: number): string {
  requireSegment(runId, "runId");
  if (!Number.isInteger(generation) || generation < 0) throw new Error("generation must be a non-negative integer");
  return `${runId}::${logicalCallIdentity(position)}::g${generation}`;
}

/**
 * Assign group member positions in input order. A parallel fan-out or a pipeline
 * stage numbers its members 0..count-1 by their syntactic input order, never by
 * completion timing, so the order is reproduced on replay.
 */
export function assignGroupPositions(count: number): readonly number[] {
  if (!Number.isInteger(count) || count < 0) throw new Error("count must be a non-negative integer");
  return Array.from({ length: count }, (_value, index) => index);
}

/** One entry of a sequence (admission or settlement) keyed by its logical call identity. */
export interface SequenceEntry {
  readonly callIdentity: string;
  readonly order: number;
}

/**
 * Order entries by their recorded sequence index. Used for both the admission
 * sequence (logical dispatch order) and the settlement sequence (the order
 * results become visible to the script). A duplicate order index is a corrupt
 * sequence and throws.
 */
export function orderBySequence(entries: readonly SequenceEntry[]): readonly SequenceEntry[] {
  const seen = new Set<number>();
  for (const entry of entries) {
    if (!Number.isInteger(entry.order) || entry.order < 0) throw new Error("sequence order must be a non-negative integer");
    if (seen.has(entry.order)) throw new Error(`duplicate sequence order ${entry.order}`);
    seen.add(entry.order);
  }
  return [...entries].sort((left, right) => left.order - right.order);
}
