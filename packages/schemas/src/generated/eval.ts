// AUTO-GENERATED from packages/schemas/schemas/eval.schema.json
// by src/generate-types.ts. Do not edit by hand.
// Run `bun run generate` to regenerate; `bun run check:types` fails on drift.

/**
 * Any JSON value (object, array, string, number, boolean or null).
 */
export type JsonValue = (string | number | boolean | null | JsonValue[] | {
[k: string]: JsonValue
})

/**
 * Validates evals/*.eval.yaml. Phase 0 ships the schema only; the compiler and graders are Phase 2.
 */
export interface EvalCase {
id: string
kind: ("outcome" | "activation" | "routing" | "action-scope" | "parallel-strategy" | "gold-from-history" | "recall" | "precision" | "anti-gaming" | "efficiency")
/**
 * @minItems 1
 */
arms: [Arm, ...(Arm)[]]
grader: {
/**
 * Reference to the grader that scores this case.
 */
ref: string
}
/**
 * The absolute pass bar for the case.
 */
pass: number
/**
 * Case inputs (dataset or input contract).
 */
inputs: {

}
/**
 * The expected result the grader scores against: any JSON value, including a scalar or null.
 */
expected: (string | number | boolean | null | JsonValue[] | {
[k: string]: JsonValue
})
}
export interface Arm {
id: string
description?: string
}
