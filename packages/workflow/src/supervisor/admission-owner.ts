// The cross-run admission owner keyed by the shared turn identity (spec 6.2, 6.6).
//
// A per-run supervisor and its run lock do NOT provide the atomicity the budget
// contract requires: in Workflow-compatible mode one admission authority must span
// the host loop, every sibling run and all their children through the stable shared
// turn identity, so a fan-out across siblings cannot admit a 1,001st agent or over-
// spend a shared turn. This owner is that single authority. Keyed by turn identity,
// it hands EVERY participating run the SAME `BudgetLedger` instance over ONE shared
// `RunTopology`, so their admissions, reservations and the per-tree agent cap are
// atomic across runs. A standalone run tree is its own owner, keyed by the tree.
//
// The owner holds no secret and never derives authority from a run id; it only
// tracks run-tree membership and stop state for the authority it already owns.

import type { SourceReading } from "../contracts/admission.ts";
import {
  BudgetLedger,
  MemoryAdmissionStore,
  RunTopology,
  standaloneLedger,
  workflowCompatibleLedger,
  type ObservedTurnFeed,
} from "../budget/index.ts";
import type { AdmissionStore } from "../contracts/admission.ts";

/** The standalone contract: the runtime owns the ledger for one run tree only (spec 6.2). */
export interface StandaloneTurn {
  readonly mode: "standalone";
  /** The run-tree identity (the root run id); its own isolated admission authority. */
  readonly identity: string;
  readonly total: number | null;
  /**
   * The trusted usage adapter that authenticates a cumulative reading. Absent, the
   * ledger admits against agent slots and reservations only and refuses to charge
   * usage it cannot authenticate (fail-closed).
   */
  readonly authenticate?: (evidence: unknown, identity: string) => SourceReading;
  /**
   * The ordered observation store the standalone tree is accounted in. In production
   * the supervisor injects a durable `JournalAdmissionStore` over the run tree's budget
   * journal, so the ordered reads, reservations and debits survive a crash and replay
   * (fixtures F30/F44). Absent, a fresh in-memory store is used (the offline default).
   */
  readonly store?: AdmissionStore;
}

/** The Workflow-compatible contract: one authority spans the shared turn (spec 6.2). */
export interface WorkflowCompatibleTurn {
  readonly mode: "workflow-compatible";
  /** The stable shared turn identity every participating run is keyed by. */
  readonly identity: string;
  readonly total: number | null;
  /** The observed host-usage feed (only a probed host integration supplies one). */
  readonly feed: ObservedTurnFeed;
  /**
   * The ordered observation store the shared turn is accounted in. In production
   * the durable `JournalAdmissionStore` of the turn owner is injected; offline a
   * fresh in-memory store is used. Every participating run shares this ONE store.
   */
  readonly store?: AdmissionStore;
}

export type TurnConfig = StandaloneTurn | WorkflowCompatibleTurn;

interface OpenTurn {
  readonly authority: BudgetLedger;
  readonly topology: RunTopology;
  readonly mode: TurnConfig["mode"];
}

/**
 * The process-level registry of open admission authorities. One instance lives in
 * the detached supervisor; every run resolves its authority through it, so sibling
 * runs sharing a turn identity share one atomic admission authority (spec 6.6).
 */
export class AdmissionOwner {
  private readonly turns = new Map<string, OpenTurn>();

  /**
   * Open the single shared authority for a turn identity, or return the one already
   * open. Opening the same identity twice with a DIFFERENT mode or total is refused:
   * a turn's contract is fixed when it opens (spec 6.2, 6.3).
   */
  open(config: TurnConfig): BudgetLedger {
    const existing = this.turns.get(config.identity);
    if (existing) {
      if (existing.mode !== config.mode || existing.authority.total !== config.total) {
        throw new Error("the shared turn is already open under a different contract");
      }
      return existing.authority;
    }
    const topology = new RunTopology(config.identity);
    topology.register(config.identity);
    const authority =
      config.mode === "workflow-compatible"
        ? workflowCompatibleLedger({
            total: config.total,
            topology,
            feed: config.feed,
            store:
              config.store ??
              new MemoryAdmissionStore({
                identity: config.identity,
                mode: "workflow-compatible",
                total: config.total,
              }),
          })
        : standaloneLedger({
            total: config.total,
            topology,
            ...(config.authenticate ? { authenticate: config.authenticate } : {}),
            ...(config.store ? { store: config.store } : {}),
          });
    this.turns.set(config.identity, { authority, topology, mode: config.mode });
    return authority;
  }

  /** The shared authority for an already-open turn; throws when the turn is unknown. */
  authorityFor(identity: string): BudgetLedger {
    return this.require(identity).authority;
  }

  /** Whether a turn is open. */
  has(identity: string): boolean {
    return this.turns.has(identity);
  }

  /** Whether a run belongs to the given open turn's run tree (for ordered budget replay). */
  ownsRun(identity: string, runId: string): boolean {
    const turn = this.turns.get(identity);
    if (!turn) return false;
    try {
      return turn.topology.resolveRun(runId).identity === identity;
    } catch {
      return false;
    }
  }

  /**
   * Register a root run in an open turn. In Workflow-compatible mode each sibling
   * top-level run is a distinct run tree sharing the turn's one authority; in
   * standalone mode the only root is the turn identity itself.
   */
  registerRoot(identity: string, runId: string, treeId = runId): void {
    this.require(identity).topology.register(runId, { treeId });
  }

  /**
   * Register a child run under its parent, so it joins the parent's run tree (one
   * nesting level) and shares the tree's per-tree agent cap and token balance.
   */
  registerChild(identity: string, childRunId: string, parentRunId: string): void {
    this.require(identity).topology.child(childRunId, parentRunId);
  }

  /** Stop the run tree a run belongs to: its queued and new admissions are refused `aborted`. */
  abort(identity: string, runId: string): void {
    this.require(identity).topology.abort(runId);
  }

  /** Close a turn (after the whole tree settles), releasing its authority. */
  close(identity: string): void {
    this.turns.delete(identity);
  }

  private require(identity: string): OpenTurn {
    const turn = this.turns.get(identity);
    if (!turn) throw new Error(`no admission authority is open for turn "${identity}"`);
    return turn;
  }
}
