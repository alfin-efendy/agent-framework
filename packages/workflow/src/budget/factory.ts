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
// The supervisor injects its meter and the ordered store for the turn or standalone tree.

import type { AdmissionStore, BudgetMode, SourceReading } from "../contracts/admission.ts";
import { BudgetLedger } from "./ledger.ts";
import { MemoryAdmissionStore } from "./store.ts";
import type { ObservedTurnFeed } from "./sources.ts";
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
  return build("standalone", config, config.authenticate ?? (() => {
    throw new Error("A trusted usage adapter is required to charge usage");
  }));
}

export interface WorkflowLedgerConfig extends Omit<LedgerConfig, "authenticate" | "store"> {
  readonly feed: ObservedTurnFeed;
  /** The shared turn owner supplies the same accounting store to every participating tree. */
  readonly store: AdmissionStore;
}

export function workflowCompatibleLedger(config: WorkflowLedgerConfig): BudgetLedger {
  if (!config.store) throw new Error("The shared turn owner must supply its ledger store");
  const feed = config.feed;
  const turn = feed?.observeTurn();
  if (!turn?.observationRef?.trim() || turn.identity !== config.topology.identity || typeof feed.authenticate !== "function") {
    throw new Error("An observed active turn and its authenticated usage adapter are required");
  }
  return build("workflow-compatible", config, (evidence, identity) => {
    const reading = feed.authenticate(evidence, identity);
    if (reading.turnIdentity !== identity) throw new Error("Usage evidence belongs to a different turn");
    return reading;
  });
}

function build(mode: BudgetMode, config: LedgerConfig, authenticate: NonNullable<LedgerConfig["authenticate"]>): BudgetLedger {
  const identity = config.topology.identity;
  const store = config.store ?? new MemoryAdmissionStore({ identity, mode, total: config.total });
  return new BudgetLedger({
    identity,
    mode,
    total: config.total,
    store,
    resolveRun: config.topology.resolveRun,
    authenticate,
  });
}
