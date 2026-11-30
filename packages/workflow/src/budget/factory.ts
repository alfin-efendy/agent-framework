// Factories for the two budget contracts (spec 6.2).
//
//   - `standaloneLedger` — the runtime owns the ledger for one run tree; the run
//     report and the card say `standalone`. Telemetry loss is fail-closed: once a
//     source's accounting is unknown the next admitting call is refused.
//   - `workflowCompatibleLedger` — one atomic admission authority spans the host
//     loop, all sibling runs and their children through the stable shared turn
//     identity. Offered only for a host integration whose turn identity and
//     output-token accounting a probe has observed; telemetry loss marks the whole
//     turn incomplete until every source is reconciled.
//
// Both assemble the wave-1 `AdmissionOptions`: the shared turn/tree identity from
// the `RunTopology`, an ordered single-owner store (the in-memory store by
// default; a durable journal store is injected in W4), and the telemetry adapter
// (the trusted runtime adapter by default; the host-usage adapter is injected in
// W4). A seeded store replays a run's recorded budget prefix (fixtures F30, F44).

import type { AdmissionStore, BudgetMode, SourceReading } from "../contracts/admission.ts";
import { BudgetLedger } from "./ledger.ts";
import { MemoryAdmissionStore } from "./store.ts";
import { trustedSourceAdapter } from "./sources.ts";
import type { RunTopology } from "./topology.ts";

export interface LedgerConfig {
  /** The output-token target, or null for no target (then `remaining()` is unbounded). */
  readonly total: number | null;
  /** The run-tree membership; its `identity` is the ledger's admission (shared-turn) identity. */
  readonly topology: RunTopology;
  /** Override the ordered observation store (seed a replay prefix, or inject a durable journal store). */
  readonly store?: AdmissionStore;
  /** Override the telemetry adapter (W4 injects the host-usage adapter). */
  readonly authenticate?: (evidence: unknown, identity: string) => SourceReading;
}

export function standaloneLedger(config: LedgerConfig): BudgetLedger {
  return build("standalone", config);
}

export function workflowCompatibleLedger(config: LedgerConfig): BudgetLedger {
  return build("workflow-compatible", config);
}

function build(mode: BudgetMode, config: LedgerConfig): BudgetLedger {
  const identity = config.topology.identity;
  const store = config.store ?? new MemoryAdmissionStore({ identity, mode, total: config.total });
  return new BudgetLedger({
    identity,
    mode,
    total: config.total,
    store,
    resolveRun: config.topology.resolveRun,
    authenticate: config.authenticate ?? trustedSourceAdapter(),
  });
}
