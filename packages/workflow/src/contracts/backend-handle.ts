import type { McpBrokerTransport } from "./broker.ts";

import type { JournalRecord, ProbeReport } from "@afw/schemas";

export type BackendHandle = Extract<JournalRecord, { kind: "handle-checkpoint" }>["backendHandle"];
export type BackendHandleKind = BackendHandle["kind"];
export type RecoveryMapping = Extract<ProbeReport, { outcome: "exercised" }>["recoveryMapping"];
type ProbeMapping = Exclude<RecoveryMapping["providerKey"] | RecoveryMapping["operationLocator"], "unavailable">;

export const RECOVERY_UNAVAILABLE: RecoveryMapping = Object.freeze({
  providerKey: "unavailable", operationLocator: "unavailable",
});

function mapped(value: ProbeMapping) {
  return value && [value.field, value.lookup, value.wireMethod, value.evidenceRef]
    .every(part => typeof part === "string" && part.trim().length > 0 && part !== "unavailable");
}

/** Consume a mapping from the verified report for this exact route. */
export function hasOperationRecovery(mapping: RecoveryMapping): boolean {
  const locator = mapping.operationLocator;
  return locator !== "unavailable" && !!mapped(locator) && locator.scope === "operation"
    && (locator.kind === "operation" || locator.kind === "turn") && locator.uniqueAcceptance === true;
}

export function hasProviderKey(mapping: RecoveryMapping): boolean {
  const key = mapping.providerKey;
  return key !== "unavailable" && !!mapped(key) && key.deduplicated === true && key.uniqueAcceptance === true;
}

export function matchesBackendHandle(mapping: RecoveryMapping, handle: BackendHandle): boolean {
  const locator = mapping.operationLocator;
  return locator !== "unavailable" && locator.kind === handle.kind && locator.wireMethod === handle.wireMethod
    && locator.field === handle.field && locator.lookup === handle.lookup && typeof handle.value === "string"
    && handle.value.trim().length > 0;
}

export interface OperationBinding {
  readonly runId: string;
  readonly opId: string;
  readonly attemptId: string;
}

/** Stored with the dispatch before the provider can accept any operation. */
export type DispatchRecovery = NonNullable<
  Extract<JournalRecord, { kind: "dispatch"; format: "afw-journal/phase-1" }>["recovery"]
>;

export interface OperationLookup extends OperationBinding {
  readonly driver: string;
  readonly driverVersion: string;
  readonly recovery: DispatchRecovery;
  readonly handles: readonly BackendHandle[];
}

export type OperationLookupResult =
  | { status: "unique"; acceptanceId: string; state: "pending" | "settled"; result?: unknown }
  | { status: "missing" | "ambiguous" };

export interface DispatchContext {
  /** Synchronous durable write on this operation/attempt before acknowledging the handle. */
  onBackendHandle?(handle: BackendHandle): void;
  readonly broker?: McpBrokerTransport;
  readonly signal?: AbortSignal;
}
