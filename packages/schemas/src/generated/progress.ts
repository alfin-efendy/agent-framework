// AUTO-GENERATED from packages/schemas/schemas/progress.schema.json
// by src/generate-types.ts. Do not edit by hand.
// Run `bun run generate` to regenerate; `bun run check:types` fails on drift.

/**
 * Any JSON value.
 */
export type JsonValue = (string | number | boolean | null | JsonValue[] | {
[k: string]: JsonValue
})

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
/**
 * The awaited approval gate or needs-input question with the evidence so far; present only while a call is suspended (section 9.2/9.3).
 */
pendingItem?: ({
kind: "needs-input"
opId: string
revision: string
evidenceSoFar: JsonValue
question: string
} | {
kind: "approval-gate"
opId: string
revision: string
evidenceSoFar: JsonValue
gateId: string
})
/**
 * The configured standalone ledger, so a configured standalone budget is shown rather than hidden as null (section 9.2).
 */
standaloneLedger?: ({
mode: "standalone"
total: number
spent: number
remaining: number
} | {
mode: "standalone"
total: null
spent: number
remaining: null
})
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
 * The named phase of the active call, when supplied.
 */
phase?: string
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
