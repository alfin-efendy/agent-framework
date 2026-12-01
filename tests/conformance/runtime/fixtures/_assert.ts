// Throw-based assertions for the GATE-1 fixture modules.
//
// The GATE-1 runner (`run.ts`) drives the fixtures OUTSIDE the `bun:test`
// framework (`bun run gate:fixtures`), so the fixtures cannot use `expect()` from
// `bun:test` (which needs a running test). These helpers throw a plain `Error` on
// failure instead, so the SAME fixture modules run both under the standalone
// runner (which catches the throw and records a failure) and under the thin
// `bun:test` wrapper (where a throw fails the test). Every message names the
// fixture concern so a gate failure is legible.

import { isDeepStrictEqual } from "node:util";

/** A fixture assertion failure. */
export class FixtureAssertionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FixtureAssertionError";
  }
}

/** Fail unconditionally with a message. */
export function fail(message: string): never {
  throw new FixtureAssertionError(message);
}

/** Assert a condition holds. */
export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) fail(message);
}

/** Assert deep structural equality (arrays/objects/scalars). */
export function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (!isDeepStrictEqual(actual, expected)) {
    fail(`${message}: expected ${stringify(expected)}, got ${stringify(actual)}`);
  }
}

/** Assert reference/primitive strict equality. */
export function assertStrictEqual<T>(actual: T, expected: T, message: string): void {
  if (!Object.is(actual, expected)) {
    fail(`${message}: expected ${stringify(expected)}, got ${stringify(actual)}`);
  }
}

/** Assert deep structural inequality. */
export function assertNotEqual<T>(actual: T, unexpected: T, message: string): void {
  if (isDeepStrictEqual(actual, unexpected)) {
    fail(`${message}: expected a value other than ${stringify(unexpected)}`);
  }
}

/** Assert a string contains a substring, or an array includes a member. */
export function assertIncludes(haystack: string | readonly unknown[], needle: unknown, message: string): void {
  const found = typeof haystack === "string" ? haystack.includes(String(needle)) : haystack.includes(needle);
  if (!found) fail(`${message}: ${stringify(haystack)} does not include ${stringify(needle)}`);
}

/** Assert a string does NOT contain a substring (e.g. a redacted secret is absent). */
export function assertExcludes(haystack: string, needle: string, message: string): void {
  if (haystack.includes(needle)) fail(`${message}: ${stringify(haystack)} unexpectedly includes ${stringify(needle)}`);
}

/** Assert a synchronous call throws; return the thrown value for further inspection. */
export function assertThrows(call: () => unknown, message: string): unknown {
  try {
    call();
  } catch (error) {
    return error;
  }
  return fail(`${message}: expected the call to throw, but it returned`);
}

/** Assert an async call rejects; return the rejection value for further inspection. */
export async function assertRejects(call: () => Promise<unknown>, message: string): Promise<unknown> {
  try {
    await call();
  } catch (error) {
    return error;
  }
  return fail(`${message}: expected the call to reject, but it resolved`);
}

/** The error-envelope code carried by a thrown `ControlError`-shaped value. */
export function envelopeCode(error: unknown): string | undefined {
  return (error as { envelope?: { code?: string } } | undefined)?.envelope?.code;
}

function stringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
