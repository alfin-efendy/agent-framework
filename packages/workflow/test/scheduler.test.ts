// The scheduler at full scope (spec 6.6): the concurrency floor/ceiling (F10), the
// per-tree agent-count cap (F19), and a shared-pool run tree whose queued work is
// refused once the tree is stopped (F21). Each test feeds the exact triggering
// input and fails on the wrong behaviour; a negative control proves the check is
// real.

import { describe, expect, test } from "bun:test";
import { PER_TREE_AGENT_CAP } from "../src/contracts/limits.ts";
import {
  AgentCapExceeded,
  Scheduler,
  SchedulerAborted,
  computeConcurrency,
} from "../src/supervisor/scheduler.ts";

describe("scheduler concurrency cap (F10)", () => {
  test("the floor is 1 at 1/2/3 CPUs and the ceiling is 16; the saturating count is capped", () => {
    // The small-host floor of 1 (spec 16.2): CPUs-2 would be <= 1 at 1, 2, 3.
    expect(computeConcurrency(1)).toBe(1);
    expect(computeConcurrency(2)).toBe(1);
    expect(computeConcurrency(3)).toBe(1);
    // Mid-range tracks CPUs-2.
    expect(computeConcurrency(6)).toBe(4);
    // A saturating count is clamped to 16, never higher.
    expect(computeConcurrency(18)).toBe(16);
    expect(computeConcurrency(128)).toBe(16);
  });

  test("excess acquires queue (none dropped) and peak concurrency never exceeds the cap", async () => {
    const scheduler = new Scheduler({ maxConcurrency: 2 });
    const releases: (() => void)[] = [];
    // Five concurrent acquires against a two-slot pool: two run, three queue.
    const acquires = [0, 1, 2, 3, 4].map((i) =>
      scheduler.acquire("tree").then((release) => {
        releases[i] = release;
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(scheduler.inFlight()).toBe(2); // exactly the cap is in flight
    expect(scheduler.queueDepth()).toBe(3); // the excess is queued, not dropped
    // Drain: each release lets exactly one queued acquire start.
    let drained = 0;
    while (drained < 5) {
      const release = releases.find((r) => typeof r === "function");
      // Release the lowest-index holder that has a slot, advancing the queue.
      for (let i = 0; i < 5; i++) {
        if (typeof releases[i] === "function") {
          const r = releases[i]!;
          // @ts-expect-error mark consumed
          releases[i] = undefined;
          r();
          drained++;
          break;
        }
      }
      await Promise.resolve();
      await Promise.resolve();
      void release;
    }
    await Promise.all(acquires);
    // Every acquire was served and the pool never exceeded two concurrent holders.
    expect(scheduler.peakInFlight()).toBe(2);
    expect(scheduler.inFlight()).toBe(0);
    expect(scheduler.queueDepth()).toBe(0);
  });

  test("a cap wide enough to fit the fan-out shows no queueing (negative control)", async () => {
    const scheduler = new Scheduler({ maxConcurrency: 5 });
    await Promise.all([0, 1, 2, 3, 4].map(() => scheduler.acquire("tree")));
    // With five slots for five acquires, nothing ever queued and peak hit five —
    // so the two-slot test above is observing a real limit, not an artefact.
    expect(scheduler.peakInFlight()).toBe(5);
    expect(scheduler.queueDepth()).toBe(0);
  });
});

describe("per-tree agent-count cap (F19)", () => {
  test("1,000 admits succeed and the 1,001st is refused before dispatch", () => {
    const scheduler = new Scheduler({ maxConcurrency: 4 });
    for (let i = 0; i < PER_TREE_AGENT_CAP; i++) {
      expect(scheduler.admitAgent({ runId: "root", treeId: "root" })).toBe(i + 1);
    }
    let refused: unknown;
    try {
      scheduler.admitAgent({ runId: "root", treeId: "root" });
    } catch (err) {
      refused = err;
    }
    expect(refused).toBeInstanceOf(AgentCapExceeded);
    expect((refused as AgentCapExceeded).scope).toBe("tree");
    // The refusal did not consume a slot or mutate the count: it stays at the cap.
    expect(scheduler.treeCount("root")).toBe(PER_TREE_AGENT_CAP);
  });

  test("the cap is shared across a parent and its child in one tree (bad: separate trees each get 1,000)", () => {
    const shared = new Scheduler({ maxConcurrency: 4 });
    let admitted = 0;
    // Parent and child alternate in one tree; the 1,001st across the TREE is refused.
    for (; admitted < PER_TREE_AGENT_CAP; admitted++) {
      shared.admitAgent({ runId: admitted % 2 ? "parent" : "child", treeId: "tree" });
    }
    expect(() => shared.admitAgent({ runId: "child", treeId: "tree" })).toThrow(AgentCapExceeded);

    // Negative control: counting per-run (separate trees) would wrongly allow 2,000.
    const perRun = new Scheduler({ maxConcurrency: 4 });
    for (let i = 0; i < PER_TREE_AGENT_CAP; i++) perRun.admitAgent({ runId: "a", treeId: "a" });
    expect(() => perRun.admitAgent({ runId: "b", treeId: "b" })).not.toThrow();
  });

  test("an optional per-run cap refuses a single run that exceeds it", () => {
    const scheduler = new Scheduler({ maxConcurrency: 4, perRunCap: 2 });
    scheduler.admitAgent({ runId: "r", treeId: "t" });
    scheduler.admitAgent({ runId: "r", treeId: "t" });
    let refused: unknown;
    try {
      scheduler.admitAgent({ runId: "r", treeId: "t" });
    } catch (err) {
      refused = err;
    }
    expect(refused).toBeInstanceOf(AgentCapExceeded);
    expect((refused as AgentCapExceeded).scope).toBe("run");
  });
});

describe("shared-pool run tree with abort (F21)", () => {
  test("peak concurrency is two and queued work refuses to start after the parent stops", async () => {
    const scheduler = new Scheduler({ maxConcurrency: 2 });
    // Fill the shared pool of two with a parent worker and a child worker.
    const parentSlot = await scheduler.acquire("tree");
    const childSlot = await scheduler.acquire("tree");
    expect(scheduler.inFlight()).toBe(2);
    // Queue a sibling child behind the full pool.
    let siblingError: unknown;
    const sibling = scheduler.acquire("tree").catch((err) => {
      siblingError = err;
    });
    await Promise.resolve();
    expect(scheduler.queueDepth()).toBe(1); // queued, not started

    // Stop the parent (abort the whole tree): the queued sibling must NOT start.
    scheduler.abort("tree");
    await sibling;
    expect(siblingError).toBeInstanceOf(SchedulerAborted);
    expect(scheduler.queueDepth()).toBe(0);

    // A fresh acquire on the stopped tree is refused immediately, before dispatch.
    await expect(scheduler.acquire("tree")).rejects.toBeInstanceOf(SchedulerAborted);
    // And a new admission on the stopped tree is refused.
    expect(() => scheduler.admitAgent({ runId: "late", treeId: "tree" })).toThrow(SchedulerAborted);

    parentSlot();
    childSlot();
    // Peak concurrency across the whole episode never exceeded the pool of two.
    expect(scheduler.peakInFlight()).toBe(2);
  });

  test("a sibling in a DIFFERENT, unstopped tree still runs after a peer tree stops (negative control)", async () => {
    const scheduler = new Scheduler({ maxConcurrency: 2 });
    scheduler.abort("stopped");
    // The stopped tree refuses, but an independent tree is unaffected.
    await expect(scheduler.acquire("stopped")).rejects.toBeInstanceOf(SchedulerAborted);
    const live = await scheduler.acquire("other");
    expect(typeof live).toBe("function");
    live();
  });
});
