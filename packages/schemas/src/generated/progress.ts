// AUTO-GENERATED from packages/schemas/schemas/progress.schema.json
// by src/generate-types.ts. Do not edit by hand.
// Run `bun run generate` to regenerate; `bun run check:types` fails on drift.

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
