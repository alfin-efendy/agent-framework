// The scheduler at full scope (spec 6.6; fixtures F10, F19, F21).
//
// One scheduler governs a whole run tree: the concurrency cap
// `max(1, min(16, CPUs-2))`, the per-tree agent-count cap (1,000 real `agent()`
// dispatches across the parent and its one child level) and an optional per-run
// cap. A child run SHARES its parent's scheduler, so a fan-out cannot admit a
// 1,001st agent and cannot start queued work once the tree is stopped — the
// atomicity the spec requires and a per-run semaphore cannot provide.
//
// Two gates, used in order by the supervisor's host:
//   - `admitAgent` is the synchronous PRE-DISPATCH gate called at the `agent()`
//     call site: it enforces the cumulative per-tree and per-run caps and refuses
//     a stopped tree, throwing a typed error so zero dispatch is issued (F19);
//   - `acquire` is the asynchronous concurrency gate taken just before the driver
//     runs: excess calls QUEUE (never dropped, F10) and a queued acquire is
//     refused once its tree is aborted, so stopped work never starts (F21/F29).

import { PER_TREE_AGENT_CAP } from "../contracts/limits.ts";

/**
 * The concurrency cap: `max(1, min(16, CPUs-2))`. The small-host floor of 1 is the
 * explicit clarification to program design 4.1 (spec 16.2, fixture F10).
 */
export function computeConcurrency(cpus: number): number {
  return Math.max(1, Math.min(16, Math.floor(cpus) - 2));
}

/** Which cap a refusal hit. */
export type AgentCapScope = "tree" | "run";

/** A typed pre-dispatch refusal: an agent-count cap would be exceeded (F19, F21). */
export class AgentCapExceeded extends Error {
  readonly code = "agent-cap-exceeded";
  constructor(readonly scope: AgentCapScope, readonly cap: number) {
    super(
      `the ${scope} agent-count cap of ${cap} is reached; the call is refused before dispatch ` +
        `(no dispatch is issued)`,
    );
    this.name = "AgentCapExceeded";
  }
}

/** A typed refusal: queued or new work was reached after its run tree was stopped (F21, F29). */
export class SchedulerAborted extends Error {
  readonly code = "scheduler-aborted";
  constructor(readonly treeId: string) {
    super(`run tree ${treeId} was stopped; queued work is refused rather than started`);
    this.name = "SchedulerAborted";
  }
}

/** Options to construct a scheduler. */
export interface SchedulerOptions {
  /** The concurrency cap (slots). Clamped to at least 1. */
  readonly maxConcurrency: number;
  /** The per-tree cumulative agent-count cap; defaults to `PER_TREE_AGENT_CAP` (1,000). */
  readonly perTreeCap?: number;
  /** An optional per-run cumulative agent-count cap. */
  readonly perRunCap?: number;
}

interface Waiter {
  readonly treeId: string;
  resolve(release: () => void): void;
  reject(error: unknown): void;
}

/**
 * A counting semaphore plus the per-run and per-tree agent-count caps. One
 * instance governs a whole run tree; a child run shares the parent's instance so
 * the caps and the concurrency pool are atomic across the tree (spec 6.6).
 */
export class Scheduler {
  /** The resolved concurrency cap (number of slots). */
  readonly concurrency: number;
  private readonly perTreeCap: number;
  private readonly perRunCap: number | undefined;
  private available: number;
  private waiters: Waiter[] = [];
  /** Cumulative admitted agents, keyed by run tree. */
  private readonly treeCounts = new Map<string, number>();
  /** Cumulative admitted agents, keyed by run. */
  private readonly runCounts = new Map<string, number>();
  private readonly aborted = new Set<string>();
  private held = 0;
  private peak = 0;

  constructor(opts: SchedulerOptions) {
    this.concurrency = Math.max(1, Math.floor(opts.maxConcurrency));
    this.available = this.concurrency;
    this.perTreeCap = opts.perTreeCap ?? PER_TREE_AGENT_CAP;
    this.perRunCap = opts.perRunCap;
  }

  /**
   * The synchronous pre-dispatch admission gate. Enforces the cumulative per-tree
   * and per-run caps and refuses a stopped tree. Throws (no state mutated on
   * refusal) so the caller issues ZERO dispatch; returns the new per-tree count.
   */
  admitAgent(binding: { runId: string; treeId: string }): number {
    if (this.aborted.has(binding.treeId)) throw new SchedulerAborted(binding.treeId);
    const tree = (this.treeCounts.get(binding.treeId) ?? 0) + 1;
    if (tree > this.perTreeCap) throw new AgentCapExceeded("tree", this.perTreeCap);
    const run = (this.runCounts.get(binding.runId) ?? 0) + 1;
    if (this.perRunCap !== undefined && run > this.perRunCap) {
      throw new AgentCapExceeded("run", this.perRunCap);
    }
    this.treeCounts.set(binding.treeId, tree);
    this.runCounts.set(binding.runId, run);
    return tree;
  }

  /**
   * Acquire a concurrency slot. When the pool is saturated the acquire QUEUES
   * (never dropped, F10); a queued acquire whose tree is (or becomes) aborted is
   * rejected with `SchedulerAborted`, so stopped work never starts (F21).
   */
  acquire(treeId: string): Promise<() => void> {
    return new Promise<() => void>((resolve, reject) => {
      this.waiters.push({ treeId, resolve, reject });
      this.pump();
    });
  }

  /** Stop a run tree: reject its queued waiters and refuse its future admissions/acquires. */
  abort(treeId: string): void {
    this.aborted.add(treeId);
    this.pump();
  }

  /** Whether a run tree has been stopped. */
  isAborted(treeId: string): boolean {
    return this.aborted.has(treeId);
  }

  /** Reclaim capacity still occupied by a durably revoked, unfenced attempt. */
  restoreHeldSlot(): () => void {
    this.available--;
    this.held++;
    this.peak = Math.max(this.peak, this.held);
    return this.makeRelease();
  }

  /** The number of slots currently held (in-flight dispatches). */
  inFlight(): number {
    return this.held;
  }

  /** The maximum number of slots ever held at once (peak concurrency). */
  peakInFlight(): number {
    return this.peak;
  }

  /** The number of acquires currently queued, waiting for a free slot. */
  queueDepth(): number {
    return this.waiters.length;
  }

  /** The cumulative admitted agent count for a run tree. */
  treeCount(treeId: string): number {
    return this.treeCounts.get(treeId) ?? 0;
  }

  private pump(): void {
    // Grant free slots to the head of the queue, dropping aborted waiters.
    while (this.waiters.length > 0 && this.available > 0) {
      const waiter = this.waiters.shift()!;
      if (this.aborted.has(waiter.treeId)) {
        waiter.reject(new SchedulerAborted(waiter.treeId));
        continue;
      }
      this.available -= 1;
      this.held += 1;
      if (this.held > this.peak) this.peak = this.held;
      waiter.resolve(this.makeRelease());
    }
    // Even with no free slots, a stopped tree's queued work must not wait.
    if (this.waiters.some((w) => this.aborted.has(w.treeId))) {
      const remaining: Waiter[] = [];
      for (const waiter of this.waiters) {
        if (this.aborted.has(waiter.treeId)) waiter.reject(new SchedulerAborted(waiter.treeId));
        else remaining.push(waiter);
      }
      this.waiters = remaining;
    }
  }

  private makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.available += 1;
      this.held -= 1;
      this.pump();
    };
  }
}
