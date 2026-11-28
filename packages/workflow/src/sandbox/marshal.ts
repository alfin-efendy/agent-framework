// Marshalling host JSON values into a QuickJS context (spec section 9.3).
//
// `agent()` is a host callback: the sandbox marshals a request out (via the
// context's own `dump`), the supervisor dispatches through a driver, and the
// settled value is marshalled back in here. Only JSON-shaped values cross the
// boundary (object, array, string, finite number, boolean, null); a function,
// symbol or undefined does not, so nothing executable is injected into the
// script and nothing executable escapes it.

import type { QuickJSContext, QuickJSHandle } from "quickjs-emscripten-core";

/** A JSON value — the only shape allowed across the sandbox boundary. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

/**
 * Build a QuickJS handle for a host JSON value. The caller owns the returned
 * handle and must dispose it; intermediate child handles are disposed here.
 * `undefined` is represented as `null` (the boundary is JSON-only).
 */
export function hostToQuickJS(ctx: QuickJSContext, value: unknown): QuickJSHandle {
  if (value === null || value === undefined) {
    return ctx.null;
  }
  switch (typeof value) {
    case "string":
      return ctx.newString(value);
    case "number":
      return ctx.newNumber(Number.isFinite(value) ? value : 0);
    case "boolean":
      return value ? ctx.true : ctx.false;
    case "object":
      break;
    default:
      // function, symbol, bigint: not representable as JSON.
      return ctx.null;
  }
  if (Array.isArray(value)) {
    const arr = ctx.newArray();
    value.forEach((item, index) => {
      const child = hostToQuickJS(ctx, item);
      ctx.setProp(arr, index, child);
      child.dispose();
    });
    return arr;
  }
  const obj = ctx.newObject();
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const child = hostToQuickJS(ctx, item);
    ctx.setProp(obj, key, child);
    child.dispose();
  }
  return obj;
}
