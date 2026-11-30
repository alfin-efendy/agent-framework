// AUTO-GENERATED from packages/schemas/schemas/progress.schema.json
// by src/generate-types.ts. Do not edit by hand.
// Run `bun run generate` to regenerate; `bun run check:types` fails on drift.

/**
 * The awaited approval gate or needs-input question with the evidence so far; present only while a call is suspended (section 9.2/9.3).
 */
export type PendingItem = {
kind: ("approval-gate" | "needs-input")
opId: string
revision: string
/**
 * The needs-input question shown to the user.
 */
question?: string
/**
 * The approval gate identity.
 */
gateId?: string
/**
 * The evidence gathered so far, a credential-free projection (section 13.1).
 */
evidenceSoFar: string
}

/**
 * Validates the status card (section 9.8), rendered by the supervisor and retrieved through authenticated afw status.
 */
export interface ProgressCard {
runId: string
entrypoint: string
tasks: Task[]
stagesRemaining: number
/**
 * Budget; null in standalone runs.
 */
budget: ({

} | null)
/**
 * Active worktree paths.
 */
worktrees: string[]
blockedCount: number
plan?: Plan
pendingItem?: PendingItem
standaloneLedger?: StandaloneLedger
}
export interface Task {
harness: string
model: string
effort: string
/**
 * Elapsed time for the task in milliseconds.
 */
elapsedMs: number
state: string
/**
 * The task's current action, in the closed action vocabulary of docs/house-style.md (no tool or product names).
 */
currentAction: ("read file" | "edit file" | "search content" | "run command" | "delegate" | "ask the user")
}
/**
 * The run plan: the phases and their remaining stages as a structured plan, not only a count (section 9.2).
 */
export interface Plan {
phases: {
name: string
stagesRemaining: number
state?: ("pending" | "active" | "done")
}[]
}
/**
 * The configured standalone ledger, so a configured standalone budget is shown rather than hidden as null (section 9.2).
 */
export interface StandaloneLedger {
mode: "standalone"
/**
 * The configured output-token target, or null for no target.
 */
total: (number | null)
spent: number
/**
 * The remaining balance, or null when unbounded (no target).
 */
remaining: (number | null)
}
