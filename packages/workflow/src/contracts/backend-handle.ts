// Durable backend handles, recovery mapping and the operation-scoped dispatch
// context (spec 3.1).
//
// Phase 0 exposed a provider handle only in the final `Settlement`. Phase 1 adds
// an operation-scoped callback the driver invokes **as soon as a durable backend
// handle exists** — after dispatch and before settlement — so the supervisor can
// persist it (journal fsync) immediately and reconnect to a pending operation
// after a crash. These are PURE seams: no schema import, no runtime state. The
// concrete emission lives in the drivers (wave 3); the persistence lives in the
// durability core (wave 2); here is only the contract both compose against.

import type { McpBrokerTransport } from "./broker.ts";

/**
 * The kind of durable reference a backend handle carries. A provider key is the
 * only value that counts as a true idempotency key (spec 3.1): it must accept the
 * same key across reconnect and resolve to exactly one accepted operation. A bare
 * session or message correlation id is `session`/`operation`, never `provider-key`.
 */
export type BackendHandleKind =
  | "session"
  | "operation"
  | "thread"
  | "turn"
  | "provider-key";

/**
 * A durable backend handle a driver emits as soon as one exists (spec 3.1). The
 * supervisor persists it immediately so a crash during a real generation does not
 * lose the only reference needed to find the pending operation.
 */
export interface BackendHandle {
  /** What kind of durable reference this is. */
  readonly kind: BackendHandleKind;
  /** The durable locator value (session id, thread id, job id, provider key, …). */
  readonly value: string;
  /** The observed wire method or event the locator was read from (route report). */
  readonly wireMethod?: string;
  /** The observed field name the locator was read from (route report). */
  readonly field?: string;
  /** The lookup operation that resolves the locator on reconnect, when observed. */
  readonly lookup?: string;
}

/**
 * The two recovery probe fields of a transport mode (spec 3.1): the outbound
 * provider idempotency-key field, and the earliest inbound operation locator with
 * its lookup operation. Either side is the literal `"unavailable"` when the route
 * has not demonstrated it. A route that proves neither may still run a
 * checkout-only writer whose only publishable effect is the supervisor's commit.
 */
export interface RecoveryMapping {
  /** The outbound provider idempotency-key field, or `"unavailable"`. */
  readonly idempotencyKeyField: string | "unavailable";
  /** The earliest inbound operation locator, or `"unavailable"`. */
  readonly operationLocator: string | "unavailable";
  /** The lookup operation resolving the locator on reconnect, or `"unavailable"`. */
  readonly lookupOperation: string | "unavailable";
}

/** The literal recovery mapping of a route that proves no provider recovery. */
export const RECOVERY_UNAVAILABLE: RecoveryMapping = {
  idempotencyKeyField: "unavailable",
  operationLocator: "unavailable",
  lookupOperation: "unavailable",
};

/** True when a route demonstrates a usable inbound operation locator + lookup. */
export function hasOperationRecovery(mapping: RecoveryMapping): boolean {
  return (
    mapping.operationLocator !== "unavailable" &&
    mapping.lookupOperation !== "unavailable"
  );
}

/** True when a route demonstrates a usable outbound provider idempotency key. */
export function hasProviderKey(mapping: RecoveryMapping): boolean {
  return mapping.idempotencyKeyField !== "unavailable";
}

/**
 * The operation-scoped context handed to `dispatch()` for ONE worker (spec 3.1,
 * 7.2). It is optional on the seam so the three Phase-0 drivers that implement
 * `dispatch(req)` still satisfy the interface; a Phase-1 driver that supports
 * durable handles reads `onBackendHandle` and routes its attempt-scoped MCP
 * through the per-worker `broker`.
 */
export interface DispatchContext {
  /**
   * Invoked by the driver as soon as a durable backend handle exists — after
   * dispatch and BEFORE settlement — so the supervisor persists it with an fsync
   * before the generation can be lost. Invoked at most once per durable handle;
   * a route with no durable handle never calls it.
   */
  onBackendHandle?(handle: BackendHandle): void;
  /**
   * The per-worker allow-listed MCP broker endpoint (spec 7.2, 7.5). The
   * attempt-scoped result tool is mounted and routed through it, never through a
   * fresh out-of-boundary loopback mount. Absent for in-process/scripted routes.
   */
  readonly broker?: McpBrokerTransport;
  /** Cooperative cancellation for the dispatch (deadline/stop, spec 6.6). */
  readonly signal?: AbortSignal;
}
