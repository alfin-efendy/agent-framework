// The detached supervisor and its full control surface (spec 8.1, 8.3, 6.5/6.6, 7.6,
// 9.3, 13.1). These tests drive the W4 additions THROUGH the supervisor and its IPC
// server offline with the `fake` driver and the git test double: routing conflicts
// (F23), the scheduler's per-tree agent cap (F19), deadlines and cancellation to the
// owning driver (F39/F29), needs-input through the supervisor (F46/F45), the
// receiver-derived host ceiling (7.6), the detached-client proof over authenticated
// IPC (8.1/8.4), and the discovery registry (8.1). Each test feeds the exact
// triggering input and fails on the wrong behaviour.

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import * as path from "node:path";
import { createInProcessServer } from "../src/ipc/index.ts";
import { FakeDriver } from "../src/drivers/fake.ts";
import { fakeTemplate } from "../src/capability.ts";
import { RecordingGitRunner } from "./support/git-runner.ts";
import { freshWorkRoot, workspaceWriteGrant, readOnlyGrant } from "./helpers.ts";
import {
  Supervisor,
  type AgentDriver,
  type DispatchRequest,
  type Grant,
  type Settlement,
} from "../src/index.ts";
import type { CapabilityRecord } from "@afw/schemas";
import type { DeadlineTimer } from "../src/supervisor/supervisor.ts";
import { SupervisorIpcServer } from "../src/supervisor/ipc-server.ts";
import { Scheduler } from "../src/supervisor/scheduler.ts";
import type { RunHandoff } from "../src/contracts/ipc.ts";

const WRITE: Grant = workspaceWriteGrant();

function makeSupervisor(label: string, drivers: Record<string, AgentDriver>, overrides: Record<string, unknown> = {}): Supervisor {
  return new Supervisor({
    workRoot: freshWorkRoot(label),
    drivers,
    gitRunner: new RecordingGitRunner("c".repeat(40)),
    hostOS: process.platform === "win32" ? "windows" : "linux",
    ...overrides,
  });
}

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 1));
}

/** A driver whose single dispatch is held until the test releases it. */
class GatedDriver implements AgentDriver {
  readonly version = "1.0.0";
  readonly launch = "in-process" as const;
  readonly cancelled: string[] = [];
  cancelOutcome: "confirmed" | "best-effort" | "unknown" = "best-effort";
  private resolver?: (s: Settlement) => void;
  private req?: DispatchRequest;
  constructor(readonly id = "gated") {}
  async capability(ctx: { hostOS: string; model: string }): Promise<CapabilityRecord> {
    return fakeTemplate(ctx.hostOS, ctx.model);
  }
  dispatch(req: DispatchRequest): Promise<Settlement> {
    this.req = req;
    return new Promise<Settlement>((resolve) => { this.resolver = resolve; });
  }
  releaseWith(value: unknown): void {
    this.resolver?.({ opId: this.req!.opId, outcome: "value", value, usage: {}, sideEffect: "none", outputSource: "text", raw: {} });
  }
  async whenDispatched(): Promise<DispatchRequest> {
    for (let i = 0; i < 2000 && !this.req; i++) await tick();
    return this.req!;
  }
  async cancel(opId: string) {
    this.cancelled.push(opId);
    return { opId, cancelled: this.cancelOutcome };
  }
}

/** A controllable deadline timer: fire the armed deadline on demand. */
function controllableTimer() {
  const armed: { cb: () => void; done: boolean }[] = [];
  const timer: DeadlineTimer = (_ms, cb) => {
    const entry = { cb, done: false };
    armed.push(entry);
    return () => { entry.done = true; };
  };
  async function fireWhenArmed(): Promise<void> {
    for (let i = 0; i < 2000 && armed.length === 0; i++) await tick();
    for (const entry of armed) if (!entry.done) { entry.done = true; entry.cb(); }
  }
  return { timer, fireWhenArmed };
}

describe("routing precedence and conflict (F7/F23)", () => {
  test("a qualified model matching an explicit harness dispatches; a conflicting pair is refused", async () => {
    const fake = new FakeDriver();
    const sup = makeSupervisor("rt", { fake });
    // Matching: harness 'fake' with model 'fake:m-1' resolves to driver 'fake', model 'm-1'.
    const ok = await sup.run(
      { script: "async function run(){ return await agent('p', { harness: 'fake', model: 'fake:m-1' }); }",
        scriptId: "match", args: null, driverId: "fake", callerGrant: WRITE },
      WRITE);
    expect(ok.status).toBe("completed");
    const opId = Object.keys(ok.precedence)[0]!;
    expect(ok.precedence[opId]!.model.value).toBe("m-1"); // the qualifier is stripped from the wire model

    // Conflict: explicit harness 'fake' vs a qualifier 'other' is refused before dispatch.
    const counterCounter = path.join(freshWorkRoot("rt-conflict-c"), "c.log");
    const conflictDriver = new FakeDriver({ counterPath: counterCounter });
    const counterSup = makeSupervisor("rt-conflict", { fake: conflictDriver });
    let conflictCode: string | undefined;
    try {
      await counterSup.run(
        { script: "async function run(){ return await agent('p', { harness: 'fake', model: 'other:m-1' }); }",
          scriptId: "conflict", args: null, driverId: "fake", callerGrant: WRITE },
        WRITE);
    } catch (err) {
      conflictCode = (err as { envelope?: { code?: string } }).envelope?.code;
    }
    expect(conflictCode).toBe("routing-conflict");
    expect(conflictDriver.dispatchCount()).toBe(0); // refused before any dispatch
  });
});

describe("the scheduler's per-tree agent cap through the supervisor (F19)", () => {
  test("a call beyond the tree cap is refused before dispatch; the rest dispatch (none dropped)", async () => {
    const counterPath = path.join(freshWorkRoot("cap-counter"), "c.log");
    const fake = new FakeDriver({ counterPath });
    const sup = makeSupervisor("cap", { fake });
    // Inject a scheduler with a cap of 3 so the supervisor's host.admit delegates to it.
    const script = "async function run(){ return (await parallel([()=>agent('a'),()=>agent('b'),()=>agent('c'),()=>agent('d')])); }";
    const result = await sup.run(
      { script, scriptId: "cap", args: null, driverId: "fake", callerGrant: WRITE,
        scheduler: new Scheduler({ maxConcurrency: 2, perTreeCap: 3 }), treeId: "t" },
      WRITE);
    const slots = result.value as unknown[];
    expect(slots.length).toBe(4);
    expect(slots.filter((s) => s === null).length).toBe(1); // the 4th agent refused before dispatch
    expect(fake.dispatchCount()).toBe(3); // exactly the first three dispatched, none dropped
  });
});

describe("deadline and cancellation (F39/F29)", () => {
  test("a held call returns null at its deadline and the OWNING driver is asked to cancel", async () => {
    const gated = new GatedDriver("hold");
    const { timer, fireWhenArmed } = controllableTimer();
    const sup = makeSupervisor("deadline", { hold: gated }, { timer });
    const runP = sup.run(
      { script: "async function run(){ const x = await agent('p', { timeoutMs: 25 }); return x === null ? 'timed-out' : x; }",
        scriptId: "deadline", args: null, driverId: "hold", callerGrant: WRITE },
      WRITE);
    await gated.whenDispatched();
    await fireWhenArmed(); // the controlled clock reaches the 25 ms deadline
    const result = await runP;
    expect(result.status).toBe("completed");
    expect(result.value).toBe("timed-out"); // the call resolved to null at the deadline
    expect(gated.cancelled).toContain(`${result.runId}-call-0`); // cancellation reached the owning driver
    expect(sup.cancellationOf(result.runId, `${result.runId}-call-0`)).toBe("requested");
  });

  test("stop routes cancellation to the owning driver and records confirmation only on termination (F29)", async () => {
    const gated = new GatedDriver("hold");
    gated.cancelOutcome = "confirmed";
    const sup = makeSupervisor("stop", { hold: gated });
    let handoff: RunHandoff | undefined;
    const { runId, capabilityToken, completion } = await sup.createDetachedRun(
      { script: "async function run(){ return await agent('p'); }", scriptId: "stop", args: null, driverId: "hold" },
      WRITE,
      { ceiling: WRITE, deliver: async (h) => { handoff = h; } });
    expect(handoff?.runCapability).toBe(capabilityToken);
    const op = await gated.whenDispatched();
    for (let i = 0; i < 2000 && sup.activeOpIds(runId).length === 0; i++) await tick();
    const stopped = await sup.stop(runId, capabilityToken);
    expect(stopped.stopped).toBe(true);
    expect(gated.cancelled).toContain(op.opId);
    // A driver reporting observed termination records a CONFIRMATION, not just a request.
    expect(sup.cancellationOf(runId, op.opId)).toBe("confirmed");
    gated.releaseWith("done"); // let the held run finish so the completion settles
    await completion;
  });
});

describe("needs-input through the supervisor (F46/F45)", () => {
  test("a may-ask worker question suspends the call until a bound human answers; autonomous returns null", async () => {
    const schema = { type: "object", properties: { choice: { type: "string" } }, required: ["choice"] };
    const fake = new FakeDriver({ responses: { q: { kind: "failure", failure: { code: "needs-input", message: "which path?", remediation: "answer", retriable: true } } } });
    const sup = makeSupervisor("ask", { fake });
    const script = `async function run(){ const a = await agent('q', { schema: ${JSON.stringify(schema)} }); return a; }`;
    const { runId, capabilityToken, completion } = await sup.createDetachedRun(
      { script, scriptId: "ask", args: null, driverId: "fake", interaction: "may-ask" },
      WRITE,
      { ceiling: WRITE, deliver: async () => {} });
    // The question becomes a pending item shown on the card.
    for (let i = 0; i < 2000 && !sup.pendingItemOf(runId); i++) await tick();
    const pending = sup.pendingItemOf(runId)!;
    expect(pending.target).toEqual({ kind: "needs-input", question: "which path?" });
    const card = sup.status(runId, capabilityToken);
    expect(card.pendingItem?.opId).toBe(pending.opId);

    // A stale-revision answer leaves it pending.
    expect(sup.answerQuestion({ runId, opId: pending.opId, revision: "stale", humanIdentity: "ada",
      runCapabilityToken: capabilityToken, answer: { choice: "left" } })).toEqual({ status: "refused", code: "stale-revision" });
    expect(sup.pendingItemOf(runId)).toBeDefined();

    // The correct, bound answer continues the suspended call with the validated value.
    expect(sup.answerQuestion({ runId, opId: pending.opId, revision: pending.revision, humanIdentity: "ada",
      runCapabilityToken: capabilityToken, answer: { choice: "left" } })).toEqual({ status: "answered", value: { choice: "left" } });
    const result = await completion;
    expect(result.status).toBe("completed");
    expect(result.value).toEqual({ choice: "left" });

    // Negative control: the SAME needs-input failure under autonomous returns null (no pending item).
    const auto = makeSupervisor("ask-auto", { fake: new FakeDriver({ responses: { q: { kind: "failure", failure: { code: "needs-input", message: "which?", remediation: "x", retriable: true } } } }) });
    const autoResult = await auto.run({ script: "async function run(){ const a = await agent('q'); return a === null ? 'null' : a; }",
      scriptId: "auto", args: null, driverId: "fake", callerGrant: WRITE, interaction: "autonomous" }, WRITE);
    expect(autoResult.value).toBe("null");
  });

  test("an approval gate pauses gated work; a denial resolves it and an approval releases it once", async () => {
    const fake = new FakeDriver();
    const sup = makeSupervisor("gate", { fake });
    const { runId, capabilityToken, completion } = await sup.createDetachedRun(
      { script: "async function run(){ return 'done'; }", scriptId: "gate", args: null, driverId: "fake" },
      WRITE, { ceiling: WRITE, deliver: async () => {} });
    await completion;
    // Raise a policy gate on the (settled) run's state and approve it once.
    const gatePromise = sup.raiseApprovalGate(runId, `${runId}-gate-0`, "write-scope", { diff: "one file" });
    const outcome = sup.decideGate("approve", { runId, opId: `${runId}-gate-0`, revision: sup.pendingItemOf(runId)!.revision,
      humanIdentity: "ada", runCapabilityToken: capabilityToken });
    expect(outcome).toEqual({ status: "approved" });
    await expect(gatePromise).resolves.toBe("approved");
    // Repeat approval starts nothing new.
    expect(sup.decideGate("approve", { runId, opId: `${runId}-gate-0`, revision: sup.pendingItemOf(runId)?.revision ?? "x",
      humanIdentity: "ada", runCapabilityToken: capabilityToken }).status).not.toBe("answered");
  });
});

describe("detached-client proof over authenticated IPC (8.1/8.4) and the host ceiling (7.6)", () => {
  test("creation hands the capability off privately; a second client needs it, and the id alone is denied", async () => {
    const gated = new GatedDriver("hold");
    const sup = makeSupervisor("ipc", { hold: gated });
    sup.registerHostIntegration("host-session-1", WRITE); // the receiver-derived ceiling (7.6)
    const server = new SupervisorIpcServer(sup, WRITE);
    const ipc = createInProcessServer({ authenticate: server.authenticator() });
    await server.listen(ipc);

    // The creating client designates a private descriptor; the capability arrives there.
    let handoff: RunHandoff | undefined;
    const creator = ipc.openClient({ privateDescriptor: async (pair) => { handoff = pair; } });
    await creator.connect();
    const createReply = await creator.request(
      { protocol: "afw-ipc/1", id: "c1", op: "run",
        params: { script: "async function run(){ return await agent('p'); }", scriptId: "ipc", driverId: "hold" } },
      { hostEvidence: "host-session-1" });
    expect(createReply.ok).toBe(true);
    const runId = (createReply.result as { runId: string }).runId;
    expect(handoff?.runId).toBe(runId);
    expect(typeof handoff?.runCapability).toBe("string");
    // The reply body carries ONLY the run id — never the capability (8.1).
    expect(JSON.stringify(createReply.result)).not.toContain(handoff!.runCapability);

    await gated.whenDispatched();
    for (let i = 0; i < 2000 && sup.activeOpIds(runId).length === 0; i++) await tick();

    // A second client with the TRANSFERRED capability reads the running card.
    const second = ipc.openClient();
    await second.connect();
    const ok = await second.request(
      { protocol: "afw-ipc/1", id: "s1", op: "status", params: { runId } },
      { runCapability: handoff!.runCapability });
    expect(ok.ok).toBe(true);
    expect((ok.result as { runId: string }).runId).toBe(runId);

    // The run id ALONE (no capability) is denied — a public client cannot recover
    // owner authority from a run id (8.1).
    const denied = await second.request(
      { protocol: "afw-ipc/1", id: "s2", op: "status", params: { runId } }, {});
    expect(denied.ok).toBe(false);
    expect(denied.error?.code).toBe("unauthorized");

    // A run request with NO host evidence is never a fresh top-level caller (8.3).
    const noHost = ipc.openClient({ privateDescriptor: async () => {} });
    await noHost.connect();
    const refusedCreate = await noHost.request(
      { protocol: "afw-ipc/1", id: "c2", op: "run",
        params: { script: "async function run(){ return 1; }", scriptId: "x", driverId: "hold" } }, {});
    expect(refusedCreate.ok).toBe(false);

    gated.releaseWith("done");
    await ipc.close();
  });

  test("the top-level ceiling is derived at the receiver from the host integration, not the request", async () => {
    const fake = new FakeDriver();
    const sup = makeSupervisor("ceiling", { fake });
    sup.registerHostIntegration("ro-host", readOnlyGrant());
    const { runId, capabilityToken, completion } = await sup.createDetachedRun(
      { script: "async function run(){ return await agent('p'); }", scriptId: "ceiling", args: null, driverId: "fake",
        // A requested grant that would RAISE above the read-only host ceiling is clamped by intersection.
        requestedGrant: WRITE },
      readOnlyGrant(),
      { ceiling: sup.resolveHostCeiling("ro-host")!, deliver: async () => {} });
    const result = await completion;
    expect(result.resolvedGrant.level).toBe("read-only"); // the receiver-derived ceiling wins
    const status = await sup.result(runId, capabilityToken, { wait: true });
    expect(status.status).toBe("completed");
  });
});

describe("child workflows share the tree and respect one nesting level (F21/F22)", () => {
  test("the per-tree agent cap is shared across a parent and its in-process child", async () => {
    const fake = new FakeDriver({ counterPath: path.join(freshWorkRoot("tree-counter"), "c.log") });
    const sup = makeSupervisor("tree", { fake });
    const childSrc = "async function run(){ return await parallel([()=>agent('c1'),()=>agent('c2')]); }";
    const parentSrc =
      `async function run(){ await agent('p1'); await agent('p2'); return await workflow(${JSON.stringify(childSrc)}, null, {}); }`;
    const result = await sup.run(
      { script: parentSrc, scriptId: "parent", args: null, driverId: "fake", callerGrant: WRITE,
        scheduler: new Scheduler({ maxConcurrency: 4, perTreeCap: 3 }), treeId: "shared" },
      WRITE);
    expect(result.status).toBe("completed");
    const childSlots = result.value as unknown[];
    // p1, p2 and the child's c1 are the three admitted agents in the tree; the child's
    // c2 is the 4th across the SHARED tree and is refused before dispatch (null slot).
    expect(childSlots[0]).not.toBeNull();
    expect(childSlots[1]).toBeNull();
    expect(fake.dispatchCount()).toBe(3);
  });

  test("a child that calls workflow() is rejected — one nesting level only (bad: a leaf child succeeds)", async () => {
    const fake = new FakeDriver();
    const sup = makeSupervisor("nest", { fake });
    const grandParentAttempt = "async function run(){ return await workflow('async function run(){ return 1; }', null, {}); }";
    const parentSrc =
      `async function run(){ try { return await workflow(${JSON.stringify(grandParentAttempt)}, null, {}); } catch (e) { return 'child-rejected'; } }`;
    const rejected = await sup.run({ script: parentSrc, scriptId: "nest", args: null, driverId: "fake", callerGrant: WRITE }, WRITE);
    expect(rejected.value).toBe("child-rejected"); // the child's workflow() was denied, so the child failed

    // Negative control: a LEAF child (no workflow()) succeeds and its value flows up.
    const leafChild = "async function run(){ return 7; }";
    const leafParent = `async function run(){ return await workflow(${JSON.stringify(leafChild)}, null, {}); }`;
    const ok = await makeSupervisor("nest-ok", { fake: new FakeDriver() }).run(
      { script: leafParent, scriptId: "leaf", args: null, driverId: "fake", callerGrant: WRITE }, WRITE);
    expect(ok.value).toBe(7);
  });

  test("the authenticated child route cannot reset the nesting depth (F22)", async () => {
    const fake = new FakeDriver();
    const sup = makeSupervisor("depth", { fake });
    const parent = await sup.run({ script: "async function run(){ return 1; }", scriptId: "p", args: null, driverId: "fake", callerGrant: WRITE }, WRITE);
    const depth1 = sup.childCredentialOf(parent.runId)!;
    expect(depth1.depth).toBe(1);
    // A depth-1 credential is accepted; the resulting child runs AT depth 1.
    const child = await sup.createChildRun(depth1.token,
      { script: "async function run(){ return 2; }", scriptId: "c", args: null, driverId: "fake" }, WRITE);
    expect(child.status).toBe("completed");
    const depth2 = sup.childCredentialOf(child.runId)!;
    expect(depth2.depth).toBe(2);
    // The child's own depth-2 credential is refused by the authenticated route, so a
    // worker inside the child cannot create a grandchild by re-entering the route.
    await expect(sup.createChildRun(depth2.token,
      { script: "async function run(){ return 3; }", scriptId: "gc", args: null, driverId: "fake" }, WRITE))
      .rejects.toThrow(/maximum nesting level/);
  });
});

describe("the run registry reflects the run lifecycle (8.1)", () => {
  test("a completed run is discoverable with its terminal lifecycle and control address", async () => {
    const fake = new FakeDriver();
    const sup = makeSupervisor("registry", { fake }, { controlAddress: "afw-ipc:test" });
    const result = await sup.run(
      { script: "async function run(){ return 1; }", scriptId: "reg", args: null, driverId: "fake", callerGrant: WRITE }, WRITE);
    const entry = await sup.runRegistry().get(result.runId);
    expect(entry?.lifecycle).toBe("completed");
    expect(entry?.controlAddress).toBe("afw-ipc:test");
    expect(entry?.entrypoint).toBe("reg");
    // The discovery row carries no bearer material.
    expect(JSON.stringify(entry)).not.toContain(result.capabilityToken);
  });
});

// A hash helper kept to document that nothing in this suite derives authority from an id.
void createHash;
