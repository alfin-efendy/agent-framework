// Fixed runtime limits the whole workflow runtime agrees on (spec 4.1, 6.6).
//
// These constants are published here, in a wave-1 pure seam, so the sandbox
// (W2-SBX), the budget ledger (W2-BUD) and the scheduler (W4-SUP) share one
// source of truth and never drift. They are plain data — no import, no schema,
// no runtime state — and are safe to import from any later wave.
//
// The concurrency cap formula (`max(1, min(16, CPUs-2))`, fixture F10) already
// ships as `defaultConcurrencyCap` in the supervisor and is re-exported from the
// package barrel; it is intentionally NOT duplicated here so there is a single
// definition of it.

/**
 * The maximum `workflow()` nesting depth: exactly one child level (spec 4.1,
 * 6.6). A child that calls `workflow()` is rejected, and the authenticated
 * child-creation routes cannot reset the depth (fixtures F21, F22).
 */
export const MAX_NESTING_DEPTH = 1;

/**
 * The per-tree agent-count cap: at most 1,000 real `agent()` dispatches across a
 * whole run tree (parent plus its one child level). The admission authority
 * enforces it atomically across the tree so a fan-out cannot admit a 1,001st
 * agent (spec 6.6, fixtures F19, F21).
 */
export { PER_TREE_AGENT_CAP } from "@afw/schemas";

/**
 * The maximum number of **pure** (no-`agent()`) items/thunks a single
 * `parallel()` / `pipeline()` group accepts (spec 4.1, fixture F20). Proven
 * independent of the agent cap: a batch of this many pure items dispatches no
 * agent, so the item limit and the agent cap are distinct.
 */
export const MAX_GROUP_ITEMS = 4096;
