// The twelve normative runtime fixtures of spec section 10, run as the CROSS-PACKAGE
// conformance verdict (spec section 12; plan task T10) — distinct from the
// package-level fixtures `@afw/workflow` ships. They are driven through the
// committed `@afw/workflow` runtime with the `fake` driver, deterministically and
// offline on Windows and Linux.
//
// Per spec section 10 each fixture ships a KNOWN-GOOD and a KNOWN-BAD reference:
// the bad reference violates THAT fixture's specific guarantee, and the self-test
// proves the guarantee predicate accepts the good and rejects the bad. So no
// assertion is vacuous or already contains the answer it claims to establish.

import { FakeDriver, type FakeResponse } from "../../../packages/workflow/src/drivers/fake.ts";
import { RecordingGitRunner } from "../../../packages/workflow/test/support/git-runner.ts";
import { describe, expect, test } from "bun:test";
import * as os from "node:os";
import {
  dispatches,
  freshWorkRoot,
  journalOf,
  makeFakeHarness,
  recordsOfKind,
  runFake,
  settles,
  workspaceWriteGrant,
  type Ref,
} from "./_harness.ts";
import {
  Supervisor,
  defaultConcurrencyCap,
  type AgentDriver,
  type CancelResult,
  type DispatchRequest,
  type DriverContext,
  type RunResult,
  type Settlement,
} from "@afw/workflow";
import type { JournalRecord } from "@afw/schemas";

const HOST_OS = process.platform === "win32" ? "windows" : "linux";

/**
 * A driver that holds every admitted dispatch at one controllable barrier, so a
 * test can COUNT how many dispatches are simultaneously in flight (the live
 * verdict for the concurrency cap, F10) and then release them deliberately. It
 * delegates the settlement itself to an inner fake driver, so the held calls still
 * settle to ordinary fake values once released.
 */
class BarrierDriver implements AgentDriver {
  readonly id = "fake";
  readonly version = "0.0.0";
  // Explicitly in-process: this driver never spawns a process, so it opts in to the
  // supervisor's OS-confinement exemption by declaring the kind (review T11 issue 5).
  readonly launch = "in-process" as const;
  private readonly inner = new FakeDriver({});
  /** Dispatches currently held at the barrier. */
  active = 0;
  /** The peak number simultaneously held — the observed concurrency. */
  maxActive = 0;
  /** Total dispatches admitted (proves none were dropped). */
  total = 0;
  private openGate!: () => void;
  private readonly gate = new Promise<void>((resolve) => {
    this.openGate = resolve;
  });
  private readonly entryWaiters: { n: number; resolve: () => void }[] = [];

  capability(ctx: DriverContext): ReturnType<FakeDriver["capability"]> {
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

  /** Resolve once at least `n` dispatches are simultaneously held at the barrier. */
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
 * A driver that holds every dispatch at one barrier and then completes the members
 * in an EXPLICITLY controlled order (not by timers), so a test can prove that
 * `parallel` fills slots in INPUT order while settlement happens in a deliberately
 * different COMPLETION order — including a terminally failing member. It delegates
 * the settlement to an inner fake driver scripted per prompt.
 */
class GatedDriver implements AgentDriver {
  readonly id = "fake";
  readonly version = "0.0.0";
  // Explicitly in-process: declares the kind to opt in to the exemption (issue 5).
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

  capability(ctx: DriverContext): ReturnType<FakeDriver["capability"]> {
    return this.inner.capability(ctx);
  }

  async dispatch(req: DispatchRequest): Promise<Settlement> {
    this.entered.add(req.prompt);
    this.entryWaiters.get(req.prompt)?.();
    await this.barrier;
    // Enforce the explicit completion order: wait until every earlier member has
    // completed, so the settlement order is deterministic regardless of scheduling.
    const idx = this.completionOrder.indexOf(req.prompt);
    for (const earlier of this.completionOrder.slice(0, idx < 0 ? 0 : idx)) {
      await this.awaitCompleted(earlier);
    }
    const settlement = await this.inner.dispatch(req);
    this.markCompleted(req.prompt);
    return settlement;
  }

  /** Resolve once the given member has entered dispatch (is in flight). */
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

describe("twelve normative runtime fixtures — cross-package verdict (fake driver)", () => {
  test("F1: meta pure literals parsed, phase Scan matches, no dispatch (bad: effectful meta rejected)", async () => {
    const guarantee = (r: Ref): boolean =>
      r.result.status === "completed" &&
      Boolean((r.result.meta as { phases?: string[] } | undefined)?.phases?.includes("Scan")) &&
      r.harness.driver.dispatchCount() === 0;
    const good = await runFake("f1-good", "const meta = { phases: ['Scan'] }; async function run(){ return 1; }");
    // Bad: a meta that reads the ambient clock is not a pure literal; it is
    // rejected before the body runs, so "parsed + no dispatch" fails for it.
    const bad = await runFake("f1-bad", "const meta = { phases: ['Scan'], t: Date.now() }; async function run(){ return 1; }");
    expect(guarantee(good)).toBe(true);
    expect(guarantee(bad)).toBe(false);
    expect(good.result.meta).toEqual({ phases: ["Scan"] });
    expect(bad.result.status).toBe("failed");
    expect(bad.harness.driver.dispatchCount()).toBe(0);
  });

  test("F2: agent(p) no schema returns text; one dispatch + one settle (bad: terminal driver failure)", async () => {
    const guarantee = (r: Ref): boolean =>
      dispatches(r).length === 1 &&
      settles(r).length === 1 &&
      settles(r)[0]!.value !== undefined &&
      typeof r.result.value === "string";
    const good = await runFake("f2-good", "async function run(){ return await agent('hello'); }");
    const bad = await runFake("f2-bad", "async function run(){ return await agent('hello'); }", { responses: { hello: { kind: "failure" } } });
    expect(guarantee(good)).toBe(true);
    expect(guarantee(bad)).toBe(false);
    expect(good.result.value).toBe("fake:hello");
  });

  test("F3: agent(p,{schema}) valid returns validated object; value only after validation (bad: non-conforming)", async () => {
    const schema = { type: "object", properties: { text: { type: "string" } }, required: ["text"] };
    const guarantee = (r: Ref): boolean => settles(r)[0]!.failure === undefined && settles(r)[0]!.value !== undefined;
    const good = await runFake("f3-good", `async function run(){ return await agent('hi', { schema: ${JSON.stringify(schema)} }); }`);
    // Bad: the driver returns a value that does NOT satisfy the schema, so it is
    // recorded as a failure and no value is cached.
    const bad = await runFake("f3-bad", `async function run(){ return await agent('hi', { schema: ${JSON.stringify(schema)} }); }`, { responses: { hi: { kind: "value", value: "not-an-object" } } });
    expect(guarantee(good)).toBe(true);
    expect(guarantee(bad)).toBe(false);
    expect(good.result.value).toEqual({ text: "fake:hi" });
    // The value is present only AFTER host validation: the settle carries it.
    expect(settles(good)[0]!.value).toEqual({ text: "fake:hi" });
  });

  test("F4: terminal failure/skip returns null; settle.failure recorded, no value cached (bad: a success)", async () => {
    const guarantee = (r: Ref): boolean => settles(r)[0]!.failure !== undefined && settles(r)[0]!.value === undefined;
    const good = await runFake("f4-good", "async function run(){ const x = await agent('boom'); return x === null ? 'null' : x; }", { responses: { boom: { kind: "failure" } } });
    const bad = await runFake("f4-bad", "async function run(){ const x = await agent('boom'); return x === null ? 'null' : x; }", { responses: { boom: { kind: "value", value: "ok" } } });
    expect(guarantee(good)).toBe(true);
    expect(guarantee(bad)).toBe(false);
    expect(good.result.value).toBe("null");
    // A skip is also a recorded failure outcome with no cached value.
    const skipped = await runFake("f4-skip", "async function run(){ const x = await agent('boom'); return x === null ? 'null' : x; }", { responses: { boom: { kind: "skip" } } });
    expect(guarantee(skipped)).toBe(true);
  });

  test("F5: parallel fills slots in INPUT order under an explicitly controlled COMPLETION order; a failing member settles null", async () => {
    // Three slots: two successes and a terminally failing member. Completion order
    // is controlled explicitly (c, then a, then the failing member) — a deliberate
    // order that differs from input order, so the test cannot pass merely because a
    // serial, in-order execution happened to fill the slots in order.
    const responses: Record<string, FakeResponse> = {
      a: { kind: "value", value: "A" },
      c: { kind: "value", value: "C" },
      fail: { kind: "failure" },
    };
    const completionOrder = ["c", "a", "fail"] as const;

    /**
     * Run a three-member `parallel`, holding all three in flight together, then
     * release them to complete in the controlled order. `maxConcurrency` is 3 so
     * genuine concurrency is available on ANY core count (this fixture proves the
     * input-order slot contract, not the default cap, which F10 covers).
     */
    const runGated = async (
      label: string,
      script: string,
    ): Promise<{ result: RunResult; records: JournalRecord[] }> => {
      const workRoot = freshWorkRoot(label);
      const driver = new GatedDriver(responses, completionOrder);
      const supervisor = new Supervisor({
        workRoot,
        drivers: { fake: driver },
        gitRunner: new RecordingGitRunner("c".repeat(40)),
        hostOS: HOST_OS,
        maxConcurrency: 3,
      });
      const runP = supervisor.run(
        { script, scriptId: label, args: null, driverId: "fake", callerGrant: workspaceWriteGrant() },
        workspaceWriteGrant(),
      );
      // Wait until all three members are simultaneously in flight before releasing,
      // so completion order is fully under the test's control.
      await Promise.all(["a", "fail", "c"].map((p) => driver.waitEntered(p)));
      driver.release();
      const result = await runP;
      return { result, records: journalOf(workRoot, result.runId) };
    };

    const GOOD = "async function run(){ return await parallel([()=>agent('a'),()=>agent('fail'),()=>agent('c')]); }";
    const BAD = "async function run(){ return await parallel([()=>agent('c'),()=>agent('a'),()=>agent('fail')]); }";
    const good = await runGated("f5-good", GOOD);
    const bad = await runGated("f5-bad", BAD);

    // Input-order slots: slot 0 = a (A), slot 1 = the failing member (null), slot 2
    // = c (C) — regardless of the controlled completion order.
    const guarantee = (r: { result: RunResult }): boolean =>
      JSON.stringify(r.result.value) === JSON.stringify(["A", null, "C"]);
    expect(guarantee(good)).toBe(true);
    // Bad: the SAME members in a different INPUT order fill different slots
    // (["C","A",null]), so the input-order guarantee fails.
    expect(guarantee(bad)).toBe(false);

    const rid = good.result.runId;
    const s = recordsOfKind(good.records, "settle");
    // Three settlements: two values and one failure (the failing member's slot).
    expect(s.length).toBe(3);
    const byOp = new Map(s.map((x) => [x.opId, x]));
    expect(byOp.get(`${rid}-call-0`)!.value).toBe("A");
    expect(byOp.get(`${rid}-call-1`)!.failure).toBeDefined();
    expect(byOp.get(`${rid}-call-1`)!.value).toBeUndefined();
    expect(byOp.get(`${rid}-call-2`)!.value).toBe("C");

    // Settlement (completion) order is the controlled one — c, a, fail — and differs
    // from the input/slot order, proving slots are input-ordered, not completion-ordered.
    const settleOrder = s
      .slice()
      .sort((x, y) => x.settlementOrder - y.settlementOrder)
      .map((x) => x.opId);
    expect(settleOrder).toEqual([`${rid}-call-2`, `${rid}-call-0`, `${rid}-call-1`]);
  });

  test("F6: invalid schema throws before dispatch, no dispatch written (bad: a valid schema dispatches)", async () => {
    const guarantee = (r: Ref): boolean => r.result.status === "failed" && r.harness.driver.dispatchCount() === 0;
    const good = await runFake("f6-good", "async function run(){ return await agent('x', { schema: { type: 'not-a-type' } }); }");
    const bad = await runFake("f6-bad", "async function run(){ return await agent('x', { schema: { type: 'object' } }); }");
    expect(guarantee(good)).toBe(true);
    expect(guarantee(bad)).toBe(false);
    expect(dispatches(good).length).toBe(0);
    expect(bad.harness.driver.dispatchCount()).toBe(1);
  });

  test("F7: precedence resolves BOTH model and effort at all four levels (bad: explicit read as a profile fall-through)", async () => {
    // A configured default profile supplies the last-resort model AND effort, so
    // the `default` level has distinct values to assert (not the built-in fallback).
    const harness = makeFakeHarness("f7", {}, { defaultProfile: { model: "def-m", effort: "def-e" } });
    const PLAIN = "async function run(){ return await agent('p'); }";
    const EXPLICIT = "async function run(){ return await agent('p', { model: 'exp-m', effort: 'exp-e' }); }";

    /** Run one precedence scenario and read back BOTH the report and the dispatch record. */
    const runAt = async (
      scriptId: string,
      o: { script: string; profile?: { model: string; effort: string }; hostInherited?: { model: string; effort: string } },
    ): Promise<{ resolved: RunResult["precedence"][string]; dispatchModel: string; dispatchEffort: string }> => {
      const result = await harness.supervisor.run(
        {
          script: o.script,
          scriptId,
          args: null,
          driverId: "fake",
          callerGrant: workspaceWriteGrant(),
          ...(o.profile ? { profile: o.profile } : {}),
          ...(o.hostInherited ? { hostInherited: o.hostInherited } : {}),
        },
        workspaceWriteGrant(),
      );
      const dispatch = recordsOfKind(journalOf(harness.workRoot, result.runId), "dispatch")[0]!;
      const opId = Object.keys(result.precedence)[0]!;
      return { resolved: result.precedence[opId]!, dispatchModel: dispatch.model, dispatchEffort: dispatch.effort };
    };

    const explicit = await runAt("f7-explicit", { script: EXPLICIT, profile: { model: "prof-m", effort: "prof-e" }, hostInherited: { model: "host-m", effort: "host-e" } });
    const profiled = await runAt("f7-profile", { script: PLAIN, profile: { model: "prof-m", effort: "prof-e" }, hostInherited: { model: "host-m", effort: "host-e" } });
    const inherited = await runAt("f7-host", { script: PLAIN, hostInherited: { model: "host-m", effort: "host-e" } });
    const defaulted = await runAt("f7-default", { script: PLAIN });

    // The guarantee holds only when BOTH dimensions resolve by the named rule to
    // the named value AND the dispatch record carries exactly that pair — so a
    // runtime that always dispatches a default effort (or ignores effort precedence
    // entirely) fails every level.
    const resolvesBy = (
      o: { resolved: RunResult["precedence"][string]; dispatchModel: string; dispatchEffort: string },
      rule: string,
      model: string,
      effort: string,
    ): boolean =>
      o.resolved.model.rule === rule &&
      o.resolved.model.value === model &&
      o.resolved.effort.rule === rule &&
      o.resolved.effort.value === effort &&
      o.dispatchModel === model &&
      o.dispatchEffort === effort;

    expect(resolvesBy(explicit, "explicit", "exp-m", "exp-e")).toBe(true);
    // Bad: the explicit run read as if it had fallen to the profile — the explicit
    // option must win over the profile for BOTH model and effort, so this is false.
    expect(resolvesBy(explicit, "profile", "prof-m", "prof-e")).toBe(false);
    expect(resolvesBy(profiled, "profile", "prof-m", "prof-e")).toBe(true);
    expect(resolvesBy(inherited, "host-inherited", "host-m", "host-e")).toBe(true);
    expect(resolvesBy(defaulted, "default", "def-m", "def-e")).toBe(true);
    // Effort is resolved independently of model and is asserted on the real dispatch
    // record at every level, not merely in the report.
    expect([explicit.dispatchEffort, profiled.dispatchEffort, inherited.dispatchEffort, defaulted.dispatchEffort]).toEqual(["exp-e", "prof-e", "host-e", "def-e"]);
  });

  test("F8: nondeterminism rejected before dispatch, incl. indirect clock access (bad: no clock)", async () => {
    const guarantee = (r: Ref): boolean => r.result.status === "failed" && r.harness.driver.dispatchCount() === 0;
    const directDate = await runFake("f8-date", "async function run(){ const t = Date.now(); return await agent('x'); }");
    const indirectDate = await runFake("f8-indirect", "async function run(){ const t = (new Date(0)).constructor.now(); return await agent('x'); }");
    const argless = await runFake("f8-argless", "async function run(){ const d = new Date(); return await agent('x'); }");
    const rand = await runFake("f8-rand", "async function run(){ const r = Math.random(); return await agent('x'); }");
    const timer = await runFake("f8-timer", "async function run(){ setTimeout(function(){}, 0); return await agent('x'); }");
    // Bad: a script that uses NO ambient nondeterminism completes and dispatches,
    // so the "rejected before dispatch" guarantee fails for it.
    const bad = await runFake("f8-bad", "async function run(){ const d = new Date(1700000000000); return await agent('x'); }");
    for (const good of [directDate, indirectDate, argless, rand, timer]) {
      expect(guarantee(good)).toBe(true);
    }
    expect(guarantee(bad)).toBe(false);
    expect(bad.harness.driver.dispatchCount()).toBe(1);
  });

  test("F9: args passed verbatim and recorded in run-open (bad: returns something else)", async () => {
    const args = { n: 7, tags: ["a", "b"] };
    const guarantee = (r: Ref): boolean =>
      JSON.stringify(r.result.value) === JSON.stringify(args) &&
      JSON.stringify(recordsOfKind(r.records, "run-open")[0]!.args) === JSON.stringify(args);
    const good = await runFake("f9-good", "async function run(a){ return a; }", {}, args);
    const bad = await runFake("f9-bad", "async function run(a){ return { different: true }; }", {}, args);
    expect(guarantee(good)).toBe(true);
    expect(guarantee(bad)).toBe(false);
  });

  test("F10: the default CPU-derived concurrency cap bounds SIMULTANEOUS dispatch; excess queues and all run (bad: a wide cap removes queueing)", async () => {
    // Exercise the NORMATIVE default cap (no override), matching the supervisor's
    // own `min(16, CPUs - 2)` from the same CPU count. The fan-out is strictly
    // larger than the cap on any core count, so there is always excess to queue.
    const cpus = os.cpus().length || 4;
    const cap = defaultConcurrencyCap(cpus);
    const fanout = cap + 4;
    const thunks = Array.from({ length: fanout }, (_, i) => `()=>agent('j${i}')`).join(",");
    const script = `async function run(){ return await parallel([${thunks}]); }`;

    /** Start a run whose dispatches are held at a barrier; return the live driver. */
    const start = (label: string, maxConcurrency?: number): { driver: BarrierDriver; runP: Promise<RunResult> } => {
      const workRoot = freshWorkRoot(label);
      const driver = new BarrierDriver();
      const supervisor = new Supervisor({
        workRoot,
        drivers: { fake: driver },
        gitRunner: new RecordingGitRunner("c".repeat(40)),
        hostOS: HOST_OS,
        ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
      });
      const runP = supervisor.run(
        { script, scriptId: label, args: null, driverId: "fake", callerGrant: workspaceWriteGrant() },
        workspaceWriteGrant(),
      );
      return { driver, runP };
    };

    // Good: the DEFAULT cap. Exactly `cap` dispatches are admitted at once; the
    // remaining `fanout - cap` are held at the semaphore, undispatched, until release.
    const good = start("f10-good");
    await good.driver.waitForActive(cap);
    const simultaneousAtBarrier = good.driver.active;
    const dispatchedAtBarrier = good.driver.total;
    good.driver.releaseAll();
    const goodResult = await good.runP;

    // Bad: a cap at least as wide as the fan-out admits EVERY call at once, so there
    // is no queueing to observe.
    const bad = start("f10-bad", fanout);
    await bad.driver.waitForActive(fanout);
    const badSimultaneous = bad.driver.active;
    bad.driver.releaseAll();
    await bad.runP;

    // The verdict is the SIMULTANEOUS dispatch count, never elapsed time.
    const capped = (maxActive: number): boolean => maxActive === cap;
    expect(capped(good.driver.maxActive)).toBe(true);
    expect(capped(bad.driver.maxActive)).toBe(false); // the wide cap peaks at `fanout` > cap
    // At the barrier exactly `cap` were held simultaneously and only `cap` had been
    // dispatched; the remaining `fanout - cap` were queued, not dropped.
    expect(simultaneousAtBarrier).toBe(cap);
    expect(dispatchedAtBarrier).toBe(cap);
    expect(badSimultaneous).toBe(fanout);
    // Every queued call eventually ran — none dropped — under both caps.
    expect(good.driver.total).toBe(fanout);
    expect(bad.driver.total).toBe(fanout);
    // Slots stay in input order regardless of the cap.
    expect(goodResult.value).toEqual(Array.from({ length: fanout }, (_, i) => `fake:j${i}`));
  });

  test("F11: validation — absent / explicit null / coercible string / RAW refusal → refuse-to-guess (bad: refusal guesses)", async () => {
    const script = `
      async function run(){
        const a = await agent('absent', { schema: { type:'object', properties:{ a:{ type:'number' } } } });
        const b = await agent('nul', { schema: { type:['number','null'] } });
        const c = await agent('coerce', { schema: { type:'number' } });
        const d = await agent('refuse', { schema: { type:'object' } });
        return { a, b, c, d };
      }`;
    const baseResponses = {
      absent: { kind: "value" as const, value: {} },
      nul: { kind: "value" as const, value: null },
      coerce: { kind: "value" as const, value: "42" },
    };
    // The refusal is a RAW refusal: the harness returns plain refusal prose, NOT a
    // value that conforms to the author's object schema and NOT a pre-classified
    // error code. Host validation rejects it, so the RUNTIME (not the test) produces
    // the refuse-to-guess failure, caches no value, and `d` surfaces as null.
    const good = await runFake("f11-good", script, {
      responses: {
        ...baseResponses,
        refuse: { kind: "value", value: "I must decline to answer; the required input is missing." },
      },
    });
    // Bad: the "refusal" instead GUESSES a schema-valid object; now `d` is a cached
    // value, violating the no-guess guarantee.
    const bad = await runFake("f11-bad", script, { responses: { ...baseResponses, refuse: { kind: "value", value: { guessed: true } } } });

    const settleOf = (r: Ref, call: number) =>
      new Map(settles(r).map((s) => [s.opId, s])).get(`${r.result.runId}-call-${call}`)!;
    // The guarantee: a raw refusal settles as a RUNTIME-produced failure that caches
    // no value, and the slot surfaces as null — no guessed value is admitted.
    const guarantee = (r: Ref): boolean =>
      settleOf(r, 3).failure !== undefined &&
      settleOf(r, 3).value === undefined &&
      (r.result.value as { d: unknown }).d === null;
    expect(guarantee(good)).toBe(true);
    expect(guarantee(bad)).toBe(false);
    expect(good.result.value).toEqual({ a: {}, b: null, c: 42, d: null });

    // Per-case journal settlement, checked on the durable settle records:
    //  - absent optional property is a successful cached value ({}),
    //  - explicit null is a SUCCESSFUL cached value (value null, no failure),
    //  - a coercible string is coerced to the scalar and cached (42),
    //  - the raw refusal has NO cached value and carries the runtime's own
    //    refuse-to-guess classification (`result-invalid`) — not a code we supplied.
    expect(settleOf(good, 0).failure).toBeUndefined();
    expect(settleOf(good, 0).value).toEqual({});
    expect(settleOf(good, 1).failure).toBeUndefined();
    expect(settleOf(good, 1).value).toBeNull();
    expect(settleOf(good, 2).failure).toBeUndefined();
    expect(settleOf(good, 2).value).toBe(42);
    expect(settleOf(good, 3).value).toBeUndefined();
    expect(settleOf(good, 3).failure!.code).toBe("result-invalid");
  });

  test("F12: replay returns cached results with zero new DRIVER dispatch; a changed call re-dispatches EXACTLY itself", async () => {
    const script = "async function run(){ const a = await agent('one'); const b = await agent('two'); return [a,b]; }";
    const harness = makeFakeHarness("f12");
    const first = await harness.supervisor.run(
      { script, scriptId: "f12", args: null, driverId: "fake", callerGrant: workspaceWriteGrant() },
      workspaceWriteGrant(),
    );
    const records = journalOf(harness.workRoot, first.runId);

    // Snapshot the DRIVER's own operation log around each replay. The fake driver
    // appends an opId on ENTRY to dispatch(), so this log is exactly what reached
    // the driver. Counting journal `dispatch` records instead would be unsound: the
    // supervisor writes that record BEFORE it invokes the driver, so a prefix that
    // was served from cache (never dispatched) leaves no journal dispatch record,
    // while a journal dispatch record does not by itself prove the driver ran.
    const driverLog = (): string[] => harness.driver.dispatchedOpIds();

    const before1 = driverLog().length;
    const replayUnchanged = await harness.supervisor.run(
      { script, scriptId: "f12", args: null, driverId: "fake", callerGrant: workspaceWriteGrant(), runId: `${first.runId}-replay` },
      workspaceWriteGrant(),
      { records },
    );
    const unchangedDelta = driverLog().slice(before1);

    const changed = "async function run(){ const a = await agent('one'); const b = await agent('two-changed'); return [a,b]; }";
    const before2 = driverLog().length;
    const replayChanged = await harness.supervisor.run(
      { script: changed, scriptId: "f12", args: null, driverId: "fake", callerGrant: workspaceWriteGrant(), runId: `${first.runId}-changed` },
      workspaceWriteGrant(),
      { records },
    );
    const changedDelta = driverLog().slice(before2);

    // Unchanged replay: the driver sees NOTHING new (every call returns from cache).
    expect(unchangedDelta).toEqual([]);
    // Changed replay: the driver sees EXACTLY the changed call (`two` → call-1) and
    // never the unchanged prefix (`one` → call-0); the delta is the precise redispatch.
    expect(changedDelta).toEqual([`${replayChanged.runId}-call-1`]);
    expect(replayUnchanged.value).toEqual(["fake:one", "fake:two"]);
    expect(replayChanged.value).toEqual(["fake:one", "fake:two-changed"]);
  });

  test("B9: a boolean false author schema admits no value (never silently disabled)", async () => {
    const guarantee = (r: Ref): boolean =>
      settles(r)[0]!.failure !== undefined && settles(r)[0]!.value === undefined && r.result.value === null;
    const good = await runFake("b9-good", "async function run(){ return await agent('x', { schema: false }); }");
    // Bad: schema=true accepts the value, so a value is cached — proving false is
    // NOT treated as an absent schema.
    const bad = await runFake("b9-bad", "async function run(){ return await agent('x', { schema: true }); }");
    expect(guarantee(good)).toBe(true);
    expect(guarantee(bad)).toBe(false);
    expect(bad.result.value).not.toBeNull();
  });
});
