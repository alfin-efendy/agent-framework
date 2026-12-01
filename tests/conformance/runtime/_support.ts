// Shared drivers, a controllable clock and supervisor helpers for the GATE-1
// fixture modules (spec section 5). Every helper composes the SHIPPED
// `@afw/workflow` runtime through its public barrel (not the package's internal
// test helpers), with the `fake` driver and recording in-process transports, under
// this suite's private work-root subtree — no model call, no network.

import {
  Supervisor,
  runSandbox,
  type SandboxHost,
  type AgentDriver,
  type CancelResult,
  type DispatchRequest,
  type DriverContext,
  type RunResult,
  type Settlement,
  type SupervisorOptions,
  readOnlyGrant,
  workspaceWriteGrant,
} from "@afw/workflow";
// The `fake` driver is the SHIPPED test driver, imported through its source path
// (it is intentionally not on the public barrel, exactly as `_harness.ts` does).
import { FakeDriver, type FakeResponse } from "../../../packages/workflow/src/drivers/fake.ts";

/** A deadline-timer cancel handle (the shape the supervisor's `timer` option returns). */
type TimerCancel = () => void;
import type { CapabilityRecord } from "@afw/schemas";
// The redactor is the shipped compaction package source (the conformance workspace does
// not depend on @afw/compaction by name; the workflow runtime does).
import { createRedactor } from "../../../packages/compaction/src/index.ts";
import { RecordingGitRunner } from "../../../packages/workflow/test/support/git-runner.ts";
import { freshWorkRoot, journalOf } from "./_harness.ts";

export const HOST_OS = process.platform === "win32" ? "windows" : "linux";
export const WRITE = workspaceWriteGrant();
export const READ = readOnlyGrant();

export { freshWorkRoot, journalOf, RecordingGitRunner };

/** A fresh in-memory git test double bound to a fixed head commit. */
export function gitDouble(): RecordingGitRunner {
  return new RecordingGitRunner("c".repeat(40));
}

/** Build a supervisor over a fresh work root, returning it with the work root. */
export function makeSupervisor(
  label: string,
  drivers: Record<string, AgentDriver>,
  overrides: Partial<SupervisorOptions> = {},
): { supervisor: Supervisor; workRoot: string } {
  const workRoot = freshWorkRoot(label);
  const supervisor = new Supervisor({
    workRoot,
    drivers,
    gitRunner: gitDouble(),
    hostOS: HOST_OS,
    ...overrides,
  });
  return { supervisor, workRoot };
}

/** Yield to the microtask/macrotask queue, so background supervisor work advances. */
export function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * A driver that holds every admitted dispatch at one barrier, counting how many are
 * simultaneously in flight (the live concurrency verdict, F10) and proving none are
 * dropped. Delegates settlement to an inner fake driver once released.
 */
export class BarrierDriver implements AgentDriver {
  readonly id = "fake";
  readonly version = "0.0.0";
  readonly launch = "in-process" as const;
  private readonly inner = new FakeDriver({});
  active = 0;
  maxActive = 0;
  total = 0;
  private openGate!: () => void;
  private readonly gate = new Promise<void>((resolve) => {
    this.openGate = resolve;
  });
  private readonly entryWaiters: { n: number; resolve: () => void }[] = [];

  capability(ctx: DriverContext): Promise<CapabilityRecord> {
    return this.inner.capability(ctx);
  }

  async dispatch(req: DispatchRequest): Promise<Settlement> {
    this.total += 1;
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    this.notifyEntry();
    await this.gate;
    this.active -= 1;
    return this.inner.dispatch(req);
  }

  waitForActive(n: number): Promise<void> {
    return new Promise<void>((resolve) => {
      this.entryWaiters.push({ n, resolve });
      this.notifyEntry();
    });
  }

  private notifyEntry(): void {
    for (const w of [...this.entryWaiters]) {
      if (this.active >= w.n) {
        this.entryWaiters.splice(this.entryWaiters.indexOf(w), 1);
        w.resolve();
      }
    }
  }

  releaseAll(): void {
    this.openGate();
  }

  async cancel(opId: string): Promise<CancelResult> {
    return { opId, cancelled: "best-effort" };
  }
}

/**
 * A driver that holds every dispatch at one barrier, then completes the members in
 * an EXPLICITLY controlled order (not by timers), so a test can prove `parallel`
 * fills slots in INPUT order while settlement happens in a deliberately different
 * COMPLETION order. Delegates to an inner fake driver scripted per prompt.
 */
export class GatedDriver implements AgentDriver {
  readonly id = "fake";
  readonly version = "0.0.0";
  readonly launch = "in-process" as const;
  private readonly inner: FakeDriver;
  private readonly completionOrder: readonly string[];
  private readonly entered = new Set<string>();
  private readonly entryWaiters = new Map<string, () => void>();
  private readonly completed = new Set<string>();
  private readonly completionWaiters = new Map<string, (() => void)[]>();
  private openBarrier!: () => void;
  private readonly barrier = new Promise<void>((resolve) => {
    this.openBarrier = resolve;
  });

  constructor(responses: Record<string, FakeResponse>, completionOrder: readonly string[]) {
    this.inner = new FakeDriver({ responses });
    this.completionOrder = completionOrder;
  }

  capability(ctx: DriverContext): Promise<CapabilityRecord> {
    return this.inner.capability(ctx);
  }

  async dispatch(req: DispatchRequest): Promise<Settlement> {
    this.entered.add(req.prompt);
    this.entryWaiters.get(req.prompt)?.();
    await this.barrier;
    const idx = this.completionOrder.indexOf(req.prompt);
    for (const earlier of this.completionOrder.slice(0, idx < 0 ? 0 : idx)) {
      await this.awaitCompleted(earlier);
    }
    const settlement = await this.inner.dispatch(req);
    this.markCompleted(req.prompt);
    return settlement;
  }

  waitEntered(prompt: string): Promise<void> {
    if (this.entered.has(prompt)) return Promise.resolve();
    return new Promise<void>((resolve) => this.entryWaiters.set(prompt, resolve));
  }

  release(): void {
    this.openBarrier();
  }

  private awaitCompleted(prompt: string): Promise<void> {
    if (this.completed.has(prompt)) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const list = this.completionWaiters.get(prompt) ?? [];
      list.push(resolve);
      this.completionWaiters.set(prompt, list);
    });
  }

  private markCompleted(prompt: string): void {
    this.completed.add(prompt);
    for (const w of this.completionWaiters.get(prompt) ?? []) w();
    this.completionWaiters.delete(prompt);
  }

  async cancel(opId: string): Promise<CancelResult> {
    return { opId, cancelled: "best-effort" };
  }
}

/**
 * A driver that holds a single dispatch open until explicitly released, recording
 * which op ids were asked to cancel and reporting a chosen cancellation outcome.
 * Used for the deadline (F39) and stop-cancellation (F29) rows: the owning driver
 * must be the one asked to cancel, and a confirmation is distinguished from a
 * request only on observed termination.
 */
export class HoldDriver implements AgentDriver {
  readonly id: string;
  readonly version = "0.0.0";
  readonly launch = "in-process" as const;
  /** The outcome `cancel()` reports (best-effort by default; "confirmed" models observed termination). */
  cancelOutcome: "best-effort" | "confirmed" = "best-effort";
  readonly cancelled: string[] = [];
  private dispatched?: (req: DispatchRequest) => void;
  private readonly dispatchedPromise: Promise<DispatchRequest>;
  private releaseValue?: unknown;
  private openGate!: () => void;
  private readonly gate = new Promise<void>((resolve) => {
    this.openGate = resolve;
  });

  constructor(id = "fake") {
    this.id = id;
    this.dispatchedPromise = new Promise<DispatchRequest>((resolve) => {
      this.dispatched = resolve;
    });
  }

  async capability(ctx: DriverContext): Promise<CapabilityRecord> {
    return new FakeDriver({}).capability(ctx);
  }

  async dispatch(req: DispatchRequest): Promise<Settlement> {
    this.dispatched?.(req);
    await this.gate;
    return {
      opId: req.opId,
      outcome: "value",
      value: this.releaseValue ?? `held:${req.prompt}`,
      usage: { driver: this.id },
      sideEffect: "none",
      outputSource: "repair",
      raw: { held: true, prompt: req.prompt },
    };
  }

  /** Resolve once the held call has entered dispatch (is in flight). */
  whenDispatched(): Promise<DispatchRequest> {
    return this.dispatchedPromise;
  }

  /** Release the held call with a settlement value (so a stopped run can finish). */
  releaseWith(value: unknown): void {
    this.releaseValue = value;
    this.openGate();
  }

  async cancel(opId: string): Promise<CancelResult> {
    this.cancelled.push(opId);
    return { opId, cancelled: this.cancelOutcome };
  }
}

/**
 * A controllable deadline clock. `timer(ms, cb)` arms a deadline at `now + ms`;
 * `advance(delta)` moves the clock forward and fires ONLY the callbacks whose deadline
 * has been reached (so a 25 ms deadline is not observed at 24 ms); `fireWhenArmed()`
 * waits for an armed deadline then fires every live one (for rows that only need the
 * deadline to elapse). It never fires a callback whose delay has not elapsed.
 */
export function controllableTimer(): {
  timer: (ms: number, callback: () => void) => TimerCancel;
  advance: (delta: number) => void;
  fireWhenArmed: () => Promise<void>;
  armedCount: () => number;
  now: () => number;
} {
  let now = 0;
  const armed: { deadline: number; callback: () => void; cancelled: boolean }[] = [];
  const timer = (ms: number, callback: () => void): TimerCancel => {
    const entry = { deadline: now + ms, callback, cancelled: false };
    armed.push(entry);
    return () => {
      entry.cancelled = true;
    };
  };
  const fireDue = (): void => {
    for (const entry of armed) {
      if (!entry.cancelled && entry.deadline <= now) {
        entry.cancelled = true;
        entry.callback();
      }
    }
  };
  const advance = (delta: number): void => {
    now += delta;
    fireDue();
  };
  const fireWhenArmed = async (): Promise<void> => {
    for (let i = 0; i < 5000 && armed.every((a) => a.cancelled); i++) await tick();
    now = armed.reduce((max, a) => (a.cancelled ? max : Math.max(max, a.deadline)), now);
    fireDue();
  };
  return { timer, advance, fireWhenArmed, armedCount: () => armed.filter((a) => !a.cancelled).length, now: () => now };
}

/** One ordered group-member outcome the shipped sandbox engine reports (parallel slot or pipeline stage). */
export interface GroupOutcome {
  readonly kind: "parallel" | "pipeline" | undefined;
  readonly index: number | undefined;
  readonly stage: number | undefined;
  readonly outcome: "value" | "null" | "failed";
  readonly order: number;
}

/**
 * Run a script through the SHIPPED sandbox engine (the same prelude and engine the
 * supervisor evaluates scripts with) and collect its ordered group-member outcome
 * events — the per-slot and per-stage records, INCLUDING pure members that make no agent
 * call. Each `agent(p)` settles `fake:<p>`. (The supervisor does not yet persist these
 * events in the run journal; this observes the runtime's own outcome stream directly.)
 */
export async function engineGroupOutcomes(script: string): Promise<{ value: unknown; failed: boolean; outcomes: GroupOutcome[] }> {
  const outcomes: GroupOutcome[] = [];
  const host: SandboxHost = {
    redactor: createRedactor(),
    admit: () => {},
    dispatch: async (call) => ({ ok: true, value: `fake:${call.prompt}` }),
    groupOutcome: (event) => {
      const group = event.position.group as { kind?: "parallel" | "pipeline"; index?: number; stage?: number } | undefined;
      outcomes.push({ kind: group?.kind, index: group?.index, stage: group?.stage, outcome: event.outcome, order: event.order });
    },
  };
  const result = await runSandbox(script, null, host);
  return { value: result.value, failed: result.failed, outcomes };
}

export type { RunResult };
