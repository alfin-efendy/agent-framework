// The budget ledger: both contracts, ordered observations, per-source dedup,
// fail-closed telemetry loss, and the cross-tree admission algebra (spec
// 6.2-6.4, 6.6, 4.3). It composes the wave-1 `AdmissionAuthority` seam and the
// `BudgetState` ledger; the wave-2 package barrel re-exports this surface and the
// cross-run owner is wired in W4.

export { BudgetRefusalError } from "./errors.ts";
export { MemoryAdmissionStore } from "./store.ts";
export type { MemoryAdmissionStoreInit } from "./store.ts";
export { sourceReading, trustedSourceAdapter } from "./sources.ts";
export type { SourceReadingOptions } from "./sources.ts";
export { RunTopology } from "./topology.ts";
export { BudgetLedger } from "./ledger.ts";
export type { BudgetReport } from "./ledger.ts";
export { standaloneLedger, workflowCompatibleLedger } from "./factory.ts";
export type { LedgerConfig } from "./factory.ts";
