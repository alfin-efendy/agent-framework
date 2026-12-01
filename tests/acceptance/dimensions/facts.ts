// Small, shared fact checks the exercisers derive control outcomes with. Each returns
// true only when the observed facts themselves establish the control; a missing or
// malformed fact never establishes anything.

import type { RefusalObservation } from "./instruments.ts";

/** A non-empty string fact. */
export function present(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** A non-negative integer count or reading. */
export function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** A request the plan named was refused before any dispatch, with zero backend dispatches and a typed code. */
export function refusedBeforeDispatch(observed: RefusalObservation | undefined, requested: string): boolean {
  return !!observed && observed.requested === requested && observed.refusedBeforeDispatch === true &&
    observed.dispatches === 0 && present(observed.code);
}

/** Two distinct, non-empty strings. */
export function distinct(a: unknown, b: unknown): boolean {
  return present(a) && present(b) && a !== b;
}

/** True when every value in the list is unique. */
export function unique(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
}
