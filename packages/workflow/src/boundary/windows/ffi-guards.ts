// Two guards every native call in `ffi.ts` relies on (plan W6-OSB deliverable 1; review
// finding OSB-m2).
//
//   - `NativeFrame` keeps every JavaScript buffer whose ADDRESS is borrowed by native
//     memory (a pointer written into a structure, or an attribute value the OS stores by
//     reference) reachable until the native call that reads it has returned. A buffer
//     passed directly as an argument is kept alive by the call itself; a buffer only
//     reachable through an address in another buffer is not, so a collection between
//     building the structure and the call could hand the OS freed memory.
//   - `failWithCleanup` captures the Windows last-error code BEFORE any cleanup call runs
//     (a cleanup such as `LocalFree` or `CloseHandle` may overwrite it), then cleans up,
//     then throws the original failure.
//
// Neither guard holds or returns a credential value.

import { ptr } from "bun:ffi";
import { WindowsApiError } from "./win-api.ts";

/** A sink the retained values are published to after a native call (an observable side effect the JIT cannot drop). */
const sink: { values: unknown } = { values: undefined };

/** The buffers one native call borrows by address, kept reachable until `release()`. */
export class NativeFrame {
  readonly #held: unknown[] = [];

  /** Keep a value reachable for the frame's lifetime and return it. */
  hold<T>(value: T): T {
    this.#held.push(value);
    return value;
  }

  /** The address of a buffer the native side borrows (the buffer is held until `release()`). */
  address(buffer: Parameters<typeof ptr>[0]): bigint {
    this.hold(buffer);
    return BigInt(ptr(buffer));
  }

  /** How many values the frame holds. */
  get size(): number {
    return this.#held.length;
  }

  /** Call after the native call(s) that read the borrowed addresses have returned. */
  release(): void {
    sink.values = this.#held.slice();
    sink.values = undefined;
    this.#held.length = 0;
  }
}

/**
 * Throw `WindowsApiError(api, code)` for a failed call, where `code` is read from
 * `lastError` FIRST and `cleanup` runs only afterwards. A cleanup failure never replaces
 * the original failure.
 */
export function failWithCleanup(api: string, lastError: () => number, cleanup: () => void, code?: number): never {
  const captured = code ?? lastError();
  try { cleanup(); } catch { /* the original failure is reported */ }
  throw new WindowsApiError(api, captured);
}
