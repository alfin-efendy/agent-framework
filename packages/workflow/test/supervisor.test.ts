// The detached supervisor and its full control surface (spec 8.1, 8.3, 6.5/6.6, 7.6,
// 9.3, 13.1). These tests drive the W4 additions THROUGH the supervisor and its IPC
// server offline with the `fake` driver and the git test double: routing conflicts
// (F23), the scheduler's per-tree agent cap (F19), deadlines and cancellation to the
// owning driver (F39/F29), needs-input through the supervisor (F46/F45), the
// receiver-derived host ceiling (7.6), the detached-client proof over authenticated
// IPC (8.1/8.4), and the discovery registry (8.1). Each test feeds the exact
// triggering input and fails on the wrong behaviour.

import { describe, expect, test } from "bun:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { createInProcessServer, createOsLocalTransport } from "../src/ipc/index.ts";
import { FakeDriver } from "../src/drivers/fake.ts";
import { fakeTemplate } from "../src/capability.ts";
import { RecordingGitRunner } from "./support/git-runner.ts";
import { freshWorkRoot, workspaceWriteGrant, readOnlyGrant } from "./helpers.ts";
import {
  Supervisor,
  createWorkflowDaemon,
  runDir,
  type AgentDriver,
  type DispatchRequest,
  type Grant,
  type Settlement,
} from "../src/index.ts";
import type { CapabilityRecord } from "@afw/schemas";
import type { DeadlineTimer } from "../src/supervisor/supervisor.ts";
import { SupervisorIpcServer } from "../src/supervisor/ipc-server.ts";
import { Scheduler } from "../src/supervisor/scheduler.ts";
import type { IpcRequest, RunHandoff } from "../src/contracts/ipc.ts";
import type { IpcDecision, ProgressCard } from "@afw/schemas";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_60_S = 60_000;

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
  private readonly dispatched = Promise.withResolvers<DispatchRequest>();
  constructor(readonly id = "gated") {}
  async capability(ctx: { hostOS: string; model: string }): Promise<CapabilityRecord> {
    return fakeTemplate(ctx.hostOS, ctx.model);
  }
  dispatch(req: DispatchRequest): Promise<Settlement> {
    this.req = req;
    this.dispatched.resolve(req);
    return new Promise<Settlement>((resolve) => { this.resolver = resolve; });
  }
  /** Settle the held dispatch with `value` (and the route's reported `usage`, none by default). */
  releaseWith(value: unknown, usage: Record<string, unknown> = {}): void {
    this.resolver?.({ opId: this.req!.opId, outcome: "value", value, usage, sideEffect: "none", outputSource: "text", raw: {} });
  }
  /**
   * The driver's first dispatch — an EVENT (it resolves when `dispatch` is called), never a timed poll that
   * gives up and hands back nothing. With `settled` (the run's completion), a run that settles without ever
   * dispatching here rejects at once with that run's outcome.
   */
  whenDispatched(settled?: Promise<{ readonly status: string; readonly error?: string }>): Promise<DispatchRequest> {
    if (!settled) return this.dispatched.promise;
    return Promise.race([this.dispatched.promise, settled.then((result) => {
      throw new Error(`the run settled (${result.status}${result.error ? `: ${result.error}` : ""}) before ${this.id} was dispatched`);
    })]);
  }
  async cancel(opId: string) {
    this.cancelled.push(opId);
    return { opId, cancelled: this.cancelOutcome };
  }
}

function osRequest(op: IpcRequest["op"], params: unknown): IpcRequest {
  return { protocol: "afw-ipc/1", id: randomUUID(), op, params };
}

test("the daemon binds independent human evidence and admits projected answers before settling", async () => {
  const workRoot = freshWorkRoot("os-decisions");
  const transport = createOsLocalTransport();
  const hostProof = randomBytes(32).toString("hex");
  const decisionProof = randomBytes(32).toString("hex");
  const seed = "synthetic-answer-" + randomUUID();
  let approvedConnection: string | undefined;
  let approvedDecision: IpcDecision | undefined;
  const fake = new FakeDriver({ responses: { q: { kind: "failure", failure: {
    code: "needs-input", message: "which?", remediation: "answer", retriable: true,
  } } } });
  const daemon = await createWorkflowDaemon({
    workRoot, projectPolicy: WRITE, hostIntegrations: { integration: WRITE },
    includeProductionDrivers: false, drivers: { fake }, defaultDriverId: "fake",
    gitRunner: new RecordingGitRunner(), serverTransport: transport, credentialSeeds: [seed],
    authenticateHost(peer, proof) {
      if (proof !== hostProof) return undefined;
      approvedConnection ??= peer.connectionId;
      return { reference: "integration", expiresAt: Date.now() + 60_000 };
    },
    verifyHuman(peer, decision, proof) {
      if (peer.pid === process.pid && peer.connectionId === approvedConnection && proof === decisionProof &&
          JSON.stringify(decision) === JSON.stringify(approvedDecision)) {
        return { identity: "reviewer", expiresAt: Date.now() + 60_000 };
      }
      return undefined;
    },
  });
  let capability: RunHandoff | undefined;
  try {
    const client = await transport.connect(daemon.endpoint, {
      hostProof, privateDescriptor: async (pair) => { capability = pair; },
    });
    const schema = { anyOf: [{ type: "string", pattern: "^(synthetic-answer-.*|safe)$" }, { type: "object" }] };
    const created = await client.request(osRequest("run", {
      script: `async function run(){ return await agent('q', {schema:${JSON.stringify(schema)}}); }`,
      scriptId: "decisions", interaction: "may-ask",
    }), {});
    expect(created.ok).toBe(true);
    const { runId, runCapability } = capability!;
    for (let i = 0; i < 2000 && !daemon.supervisor.pendingItemOf(runId); i++) await tick();
    const { opId, revision } = daemon.supervisor.pendingItemOf(runId)!;
    approvedDecision = { runId, opId, revision, action: "answer" };
    const directory = runDir(workRoot, runId);
    const paths = ["decisions.jsonl", "journal.jsonl"].map((file) => path.join(directory, file));
    const contents = () => paths.map((file) => readFileSync(file, "utf8"));
    const before = contents();
    const answer = (value: unknown, answerRevision = revision) => osRequest("answer", {
      runId, opId, revision: answerRevision, answer: value,
    });
    const presented = { runCapability, humanEvidence: decisionProof };
    const echoed = await client.request(answer("safe"), { runCapability, humanEvidence: "reviewer" });
    expect(echoed.error?.code).toBe("human-evidence-required");
    const unattended = await client.request(answer("safe"), { runCapability });
    expect(unattended.error?.code).toBe("human-evidence-required");
    const other = await transport.connect(daemon.endpoint, { hostProof });
    expect((await other.request(answer("safe"), presented)).error?.code).toBe("human-evidence-required");
    expect((await client.request(answer("safe", "other-revision"), presented)).error?.code).toBe("human-evidence-required");
    const ambiguity = await client.request(answer({ [seed]: "left", "[redacted]": "right" }), presented);
    expect(ambiguity.result).toEqual({ status: "refused", code: "credential-bearing-answer" });
    const invalid = await client.request(answer(seed), presented);
    expect(invalid.result).toEqual({ status: "refused", code: "invalid-answer" });
    expect(contents()).toEqual(before);
    expect(daemon.supervisor.pendingItemOf(runId)?.opId).toBe(opId);
    expect((await client.request(answer("safe"), presented)).result).toEqual({ status: "answered", value: "safe" });
    expect((await client.request(osRequest("result", { runId, wait: true }), { runCapability })).result)
      .toMatchObject({ status: "completed", value: "safe" });
  } finally {
    if (capability) await daemon.supervisor.stop(capability.runId, capability.runCapability);
    await daemon.close();
  }
}, 30_000);

// Plain: 976 / 969 / 969 ms on Windows, 931 ms on WSL2; waits on a timer.
test("an OS waiter whose verified reader grant expires during dispatch cannot receive the terminal value", async () => {
  const driver = new GatedDriver();
  const workRoot = freshWorkRoot("os-reader");
  const transport = createOsLocalTransport();
  const creatorProof = randomBytes(32).toString("hex");
  const readerProof = randomBytes(32).toString("hex");
  let readerExpiry = 0;
  const daemon = await createWorkflowDaemon({
    workRoot, projectPolicy: WRITE, hostIntegrations: { integration: WRITE },
    includeProductionDrivers: false, drivers: { gated: driver }, defaultDriverId: "gated",
    gitRunner: new RecordingGitRunner(), serverTransport: transport,
    authenticateHost(_peer, proof) {
      if (proof === readerProof) readerExpiry = Date.now() + 800;
      const expiresAt = proof === creatorProof ? Date.now() + 60_000 : proof === readerProof ? readerExpiry : 0;
      return expiresAt ? { reference: "integration", expiresAt } : undefined;
    },
  });
  let capability: RunHandoff | undefined;
  try {
    const creator = await transport.connect(daemon.endpoint, {
      hostProof: creatorProof, privateDescriptor: async (pair) => { capability = pair; },
    });
    expect((await creator.request(osRequest("run", {
      script: "async function run(){ return await agent('held'); }", scriptId: "os-reader",
    }), {})).ok).toBe(true);
    expect(await driver.whenDispatched()).toBeDefined();
    const reader = await transport.connect(daemon.endpoint, { hostProof: readerProof });
    const { runId, runCapability } = capability!;
    const entered = Promise.withResolvers<void>();
    const result = reader.request(osRequest("result", { runId, wait: true }), { runCapability },
      () => entered.resolve());
    await entered.promise;
    await Bun.sleep(Math.max(0, readerExpiry - Date.now() + 20));
    driver.releaseWith("produced under workspace authority");
    expect((await result).error?.code).toBe("reader-grant-insufficient");
    expect((await creator.request(osRequest("result", { runId }), { runCapability })).result)
      .toMatchObject({ status: "completed", value: "produced under workspace authority" });
  } finally {
    driver.releaseWith(null);
    await daemon.close();
  }
}, 30_000);

// Plain: 653 / 647 / 620 ms on Windows, 541 ms on WSL2; waits on a timer.
test("the OS receiver refuses creation before dispatch without a verified capability receipt", async () => {
  const workRoot = freshWorkRoot("os-receipt");
  const hostProof = randomBytes(32).toString("hex");
  const driver = new FakeDriver({ counterPath: path.join(workRoot, "dispatch-counter.log") });
  const clientTransport = createOsLocalTransport();
  const daemon = await createWorkflowDaemon({
    workRoot, projectPolicy: WRITE, hostIntegrations: { integration: WRITE },
    includeProductionDrivers: false, drivers: { fake: driver }, defaultDriverId: "fake",
    gitRunner: new RecordingGitRunner(), serverTransport: createOsLocalTransport({ receiptTimeoutMs: 300 }),
    authenticateHost: (_peer, proof) => proof === hostProof
      ? { reference: "integration", expiresAt: Date.now() + 60_000 } : undefined,
  });
  const create = () => osRequest("run", {
    script: "async function run(){ return await agent('p'); }", scriptId: "private-receipt",
  });
  try {
    const unverified = await clientTransport.connect(daemon.endpoint, {
      hostProof, privateDescriptor: async () => { throw new Error("unverified"); }, verifyPrivateDescriptor: () => false,
    });
    expect((await unverified.request(create(), {})).error?.code).toBe("private-handoff-unavailable");
    expect(await daemon.supervisor.runRegistry().list()).toEqual([]);
    const rejected = await clientTransport.connect(daemon.endpoint, {
      hostProof, privateDescriptor: async () => { throw new Error("delivery refused"); },
    });
    expect((await rejected.request(create(), {})).error?.code).toBe("private-handoff-undelivered");
    const timedOut = await clientTransport.connect(daemon.endpoint, {
      hostProof, privateDescriptor: () => new Promise<void>(() => {}),
    });
    expect((await timedOut.request(create(), {})).error?.code).toBe("private-handoff-undelivered");
    const disconnected = await clientTransport.connect(daemon.endpoint, {
      hostProof, privateDescriptor: async () => { await disconnected.close(); },
    });
    await expect(disconnected.request(create(), {})).rejects.toThrow("connection is closed");
    expect(driver.dispatchCount()).toBe(0);
    let handoff: RunHandoff | undefined;
    const verified = await clientTransport.connect(daemon.endpoint, {
      hostProof, privateDescriptor: async (pair) => { handoff = pair; },
    });
    expect((await verified.request(create(), {})).result).toEqual({ runId: handoff?.runId });
    const { runId, runCapability } = handoff!;
    await verified.request(osRequest("result", { runId, wait: true }), { runCapability });
    expect(driver.dispatchCount()).toBe(1);
  } finally {
    await clientTransport.close();
    await daemon.close();
  }
}, 30_000);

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
  test("a schema-invalid projected answer through IPC leaves the question pending", async () => {
    const secret = `synthetic-answer-${randomUUID()}`;
    const workRoot = freshWorkRoot("question-projection");
    const fake = new FakeDriver({ responses: { q: { kind: "failure", failure: {
      code: "needs-input", message: "which?", remediation: "answer", retriable: true,
    } } } });
    const sup = new Supervisor({
      workRoot, drivers: { fake }, gitRunner: new RecordingGitRunner("c".repeat(40)),
      hostOS: process.platform === "win32" ? "windows" : "linux", credentialSeeds: [secret],
    });
    const server = new SupervisorIpcServer(sup, WRITE);
    const ipc = createInProcessServer({ authenticate: server.authenticator() });
    await server.listen(ipc);
    const session = {
      currentGrant: () => ({ grant: WRITE, expiresAt: Date.now() + 60_000 }),
      verifyHuman: () => ({ identity: "reviewer", expiresAt: Date.now() + 60_000 }),
    };
    const client = ipc.openClient({ session });
    await client.connect();
    const schema = { type: "string", pattern: "^synthetic-answer-.*|^safe$" };
    const { runId, capabilityToken, completion } = await sup.createDetachedRun({
      script: `async function run(){ return await agent('q', {schema: ${JSON.stringify(schema)}}); }`,
      scriptId: "question", driverId: "fake", args: null, interaction: "may-ask",
    }, WRITE, { ceiling: WRITE, deliver: async () => {} });
    try {
      for (let i = 0; i < 2000 && !sup.pendingItemOf(runId); i++) await tick();
      const pending = sup.pendingItemOf(runId)!;
      const file = path.join(runDir(workRoot, runId), "decisions.jsonl");
      const before = readFileSync(file, "utf8");
      const answer = (value: unknown) => client.request({
        protocol: "afw-ipc/1", id: randomUUID(), op: "answer",
        params: { runId, opId: pending.opId, revision: pending.revision, answer: value },
      }, { runCapability: capabilityToken });
      expect((await answer(secret)).result).toEqual({ status: "refused", code: "invalid-answer" });
      expect(readFileSync(file, "utf8")).toBe(before);
      expect(sup.pendingItemOf(runId)?.opId).toBe(pending.opId);
      expect((await answer("safe")).result).toEqual({ status: "answered", value: "safe" });
      expect((await completion).value).toBe("safe");
    } finally {
      await sup.stop(runId, capabilityToken);
      await ipc.close();
    }
  });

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

  test("a seeded secret in a worker's needs-input question is redacted from the question, the card and the journaled decision", async () => {
    // Drive the REAL supervisor: a worker declines pending input with a message that
    // LEAKS a seeded credential. The question is a framework-owned write (pending +
    // decision records) and a model-visible card; the redactor must scrub it at every
    // sink, while a real decision is still created and the call continues (spec 13.1).
    const secret = `SEEDED-NEEDS-INPUT-${randomUUID()}`;
    const schema = { type: "object", properties: { choice: { type: "string" } }, required: ["choice"] };
    const fake = new FakeDriver({ responses: { q: { kind: "failure", failure: {
      code: "needs-input", message: `which path? (leaked token=${secret})`, remediation: "answer", retriable: true } } } });
    const workRoot = freshWorkRoot("ask-redact");
    const sup = new Supervisor({
      workRoot, drivers: { fake }, gitRunner: new RecordingGitRunner("c".repeat(40)),
      hostOS: process.platform === "win32" ? "windows" : "linux", credentialSeeds: [secret],
    });
    const script = `async function run(){ return await agent('q', { schema: ${JSON.stringify(schema)} }); }`;
    const { runId, capabilityToken, completion } = await sup.createDetachedRun(
      { script, scriptId: "ask-redact", args: null, driverId: "fake", interaction: "may-ask" },
      WRITE, { ceiling: WRITE, deliver: async () => {} });

    for (let i = 0; i < 2000 && !sup.pendingItemOf(runId); i++) await tick();
    const pending = sup.pendingItemOf(runId)!;
    // The question reached the pending item, but the seeded secret is scrubbed from it.
    expect(JSON.stringify(pending.target)).not.toContain(secret);
    expect((pending.target as { question: string }).question).not.toContain(secret);
    // The status card (model-visible) carries the pending item, also scrubbed.
    const card = sup.status(runId, capabilityToken);
    expect(JSON.stringify(card)).not.toContain(secret);

    // Answering CREATES a decision (positive assertion) and the call continues.
    const answered = sup.answerQuestion({ runId, opId: pending.opId, revision: pending.revision,
      humanIdentity: "ada", runCapabilityToken: capabilityToken, answer: { choice: "left" } });
    expect(answered).toEqual({ status: "answered", value: { choice: "left" } });
    const result = await completion;
    expect(result.status).toBe("completed");

    // A decision WAS written (not merely an absence), and it carries no seeded secret.
    const decisions = readFileSync(path.join(runDir(workRoot, runId), "decisions.jsonl"), "utf8");
    expect(decisions.length).toBeGreaterThan(0);
    expect(decisions).toContain("human-decision"); // a real decision record was journaled
    expect(decisions).not.toContain(secret);
  });

  test("a seeded secret in a human ANSWER is scrubbed from the continuation, decisions.jsonl AND the answer reply (spec 13.1)", async () => {
    const secret = `SEEDED-ANSWER-${randomUUID()}`;
    const workRoot = freshWorkRoot("answer-redact");
    const fake = new FakeDriver({ responses: { q: { kind: "failure" as const, failure: {
      code: "needs-input", message: "which?", remediation: "x", retriable: true } } } });
    const sup = new Supervisor({
      workRoot, drivers: { fake }, gitRunner: new RecordingGitRunner("c".repeat(40)),
      hostOS: process.platform === "win32" ? "windows" : "linux", credentialSeeds: [secret],
    });
    const { runId, capabilityToken, completion } = await sup.createDetachedRun(
      { script: "async function run(){ return await agent('q'); }", scriptId: "ans", args: null, driverId: "fake", interaction: "may-ask" },
      WRITE, { ceiling: WRITE, deliver: async () => {} });
    for (let i = 0; i < 2000 && !sup.pendingItemOf(runId); i++) await tick();
    const pending = sup.pendingItemOf(runId)!;

    // The human answer embeds a seeded secret.
    const reply = sup.answerQuestion({ runId, opId: pending.opId, revision: pending.revision,
      humanIdentity: "ada", runCapabilityToken: capabilityToken, answer: { note: `token=${secret}` } });
    expect(reply.status).toBe("answered"); // a clean (scrubbable) answer continues
    expect(JSON.stringify(reply)).not.toContain(secret); // the IPC reply is scrubbed

    const result = await completion;
    expect(result.status).toBe("completed");
    expect(JSON.stringify(result.value ?? null)).not.toContain(secret); // the continuation value is scrubbed

    const decisions = readFileSync(path.join(runDir(workRoot, runId), "decisions.jsonl"), "utf8");
    expect(decisions).toContain("human-decision"); // positive: a REAL decision was written for the clean answer
    expect(decisions).not.toContain(secret); // and it carries no seeded secret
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

    // The creating client's connection is bound to the attested host ceiling via a
    // session (spec 7.6); the capability arrives on the private descriptor.
    const hostSession = { currentGrant: () => ({ grant: WRITE, expiresAt: Date.now() + 1_000_000 }) };
    let handoff: RunHandoff | undefined;
    const creator = ipc.openClient({ privateDescriptor: async (pair) => { handoff = pair; }, session: hostSession });
    await creator.connect();
    const createReply = await creator.request(
      { protocol: "afw-ipc/1", id: "c1", op: "run",
        params: { script: "async function run(){ return await agent('p'); }", scriptId: "ipc", driverId: "hold" } },
      {});
    expect(createReply.ok).toBe(true);
    const runId = (createReply.result as { runId: string }).runId;
    expect(handoff?.runId).toBe(runId);
    expect(typeof handoff?.runCapability).toBe("string");
    // The reply body carries ONLY the run id — never the capability (8.1).
    expect(JSON.stringify(createReply.result)).not.toContain(handoff!.runCapability);

    await gated.whenDispatched();
    for (let i = 0; i < 2000 && sup.activeOpIds(runId).length === 0; i++) await tick();

    // A SESSIONLESS second client holding the transferred capability reads with the
    // read-only default, which does not cover the workspace-write producer: REFUSED
    // (review B2). The capability authenticates; it never widens the reader.
    const sessionless = ipc.openClient();
    await sessionless.connect();
    const uncovered = await sessionless.request(
      { protocol: "afw-ipc/1", id: "s0", op: "status", params: { runId } },
      { runCapability: handoff!.runCapability });
    expect(uncovered.ok).toBe(false);
    expect(uncovered.error?.code).toBe("reader-grant-insufficient");

    // A second client with the TRANSFERRED capability and a host session whose live grant
    // covers the producer reads the running card.
    const second = ipc.openClient({ session: hostSession });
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
      // A WRITABLE project policy, so the read-only result is forced by the
      // receiver-derived CEILING, not independently by the project (the review's point).
      WRITE,
      { ceiling: sup.resolveHostCeiling("ro-host")!, deliver: async () => {} });
    const result = await completion;
    expect(result.resolvedGrant.level).toBe("read-only"); // the receiver-derived ceiling wins over a writable project
    const status = await sup.result(runId, capabilityToken, { wait: true });
    expect(status.status).toBe("completed");
  });
});

describe("receiver-bound authority over the REAL IPC server (blockers)", () => {
  const RO = readOnlyGrant();

  test("a top-level run needs an attested connection ceiling: absent is grant-evidence-missing, a raise is rejected, a bound session creates", async () => {
    const gated = new GatedDriver("hold");
    // A WRITABLE project policy, so the ceiling (not the project) is the binding check.
    const sup = makeSupervisor("ceiling-bind", { hold: gated });
    const server = new SupervisorIpcServer(sup, WRITE);
    const ipc = createInProcessServer({ authenticate: server.authenticator() });
    await server.listen(ipc);
    const run = (id: string, params: Record<string, unknown>): IpcRequest =>
      ({ protocol: "afw-ipc/1", id, op: "run", params });

    // No connection session and no registered host integration -> the connection is
    // not a fresh top-level caller, so the ceiling is grant-evidence-missing.
    const anon = ipc.openClient({ privateDescriptor: async () => {} });
    await anon.connect();
    const missing = await anon.request(
      run("m1", { script: "async function run(){ return 1; }", scriptId: "x", driverId: "hold" }), {});
    expect(missing.ok).toBe(false);
    expect(missing.error?.code).toBe("grant-evidence-missing");

    // A connection BOUND (session) to a read-only ceiling requesting WRITE is a raise,
    // rejected BEFORE admission (not clamped).
    const roSession = { currentGrant: () => ({ grant: RO, expiresAt: Date.now() + 1_000_000 }) };
    const raiser = ipc.openClient({ privateDescriptor: async () => {}, session: roSession });
    await raiser.connect();
    const raised = await raiser.request(
      run("r1", { script: "async function run(){ return 1; }", scriptId: "x", driverId: "hold", requestedGrant: WRITE }), {});
    expect(raised.ok).toBe(false);
    expect(raised.error?.code).toBe("ceiling-raise-rejected");

    // A connection bound to a WRITE ceiling creates the run (the capability arrives on
    // the private descriptor; the reply body carries only the run id).
    let handoff: RunHandoff | undefined;
    const wSession = { currentGrant: () => ({ grant: WRITE, expiresAt: Date.now() + 1_000_000 }) };
    const creator = ipc.openClient({ privateDescriptor: async (p) => { handoff = p; }, session: wSession });
    await creator.connect();
    const created = await creator.request(
      run("c1", { script: "async function run(){ return await agent('p'); }", scriptId: "x", driverId: "hold" }), {});
    expect(created.ok).toBe(true);
    expect(typeof handoff?.runCapability).toBe("string");
    gated.releaseWith("done");
    await ipc.close();
  });

  test("#2: an unbound peer is refused a ceiling; a sessionless reader is denied producing authority; a narrowed resumer is bounded", async () => {
    const fake = new FakeDriver();
    const sup = makeSupervisor("live-authority", { fake });
    sup.registerHostIntegration("host-x", WRITE);
    const server = new SupervisorIpcServer(sup, WRITE);
    const ipc = createInProcessServer({ authenticate: server.authenticator() });
    await server.listen(ipc);
    const run = (id: string, params: Record<string, unknown>): IpcRequest => ({ protocol: "afw-ipc/1", id, op: "run", params });

    // (a) An UNBOUND peer presenting a self-asserted hostEvidence STRING on the wire is
    // still refused: the ceiling comes ONLY from a connection session, never a string.
    const anon = ipc.openClient({ privateDescriptor: async () => {} });
    await anon.connect();
    const missing = await anon.request(
      run("a1", { script: "async function run(){ return 1; }", scriptId: "x", driverId: "fake" }),
      { hostEvidence: "host-x" });
    expect(missing.ok).toBe(false);
    expect(missing.error?.code).toBe("grant-evidence-missing");

    // Create a WRITE run via a host-bound session.
    const wSession = { currentGrant: () => ({ grant: WRITE, expiresAt: Date.now() + 1_000_000 }) };
    let handoff: RunHandoff | undefined;
    const creator = ipc.openClient({ privateDescriptor: async (p) => { handoff = p; }, session: wSession });
    await creator.connect();
    const created = await creator.request(
      run("c1", { script: "async function run(){ return await agent('p'); }", scriptId: "x", driverId: "fake" }), {});
    const runId = (created.result as { runId: string }).runId;
    const cap = handoff!.runCapability;
    await sup.result(runId, cap, { wait: true }); // settle: value produced under WRITE

    // (b) A reader with NO session is NOT granted the producing authority — the result
    // read fails closed `reader-grant-insufficient`, not served the WRITE-produced value.
    const sessionless = ipc.openClient();
    await sessionless.connect();
    const refused = await sessionless.request(
      { protocol: "afw-ipc/1", id: "r1", op: "result", params: { runId, wait: false } }, { runCapability: cap });
    expect(refused.ok).toBe(false);
    expect(refused.error?.code).toBe("reader-grant-insufficient");
    // A reader WITH a WRITE session reads it.
    const reader = ipc.openClient({ session: wSession });
    await reader.connect();
    const read = await reader.request(
      { protocol: "afw-ipc/1", id: "r2", op: "result", params: { runId, wait: false } }, { runCapability: cap });
    expect(read.ok).toBe(true);

    // (c) A narrowed resumer (read-only session) resumes the WRITE run BOUNDED to
    // read-only — it cannot act beyond its current authority.
    const roResumer = ipc.openClient({ session: { currentGrant: () => ({ grant: RO, expiresAt: Date.now() + 1_000_000 }) } });
    await roResumer.connect();
    const resumed = await roResumer.request(
      { protocol: "afw-ipc/1", id: "re1", op: "resume", params: { runId } }, { runCapability: cap });
    expect(resumed.ok).toBe(true);
    expect(sup.runGrant(runId)?.level).toBe("read-only"); // the resumed run is narrowed to the resumer's grant
    await ipc.close();
  });

  test("a human DENY over the real IPC server DENIES the gate and never silently approves (deny != approve)", async () => {
    const fake = new FakeDriver();
    const sup = makeSupervisor("deny", { fake });
    const server = new SupervisorIpcServer(sup, WRITE);
    const ipc = createInProcessServer({ authenticate: server.authenticator() });
    await server.listen(ipc);
    // The connection's trusted interactive adapter verifies the human against the
    // decision; without it, answer/approve leave zero journaled decisions.
    const session = {
      currentGrant: () => ({ grant: WRITE, expiresAt: Date.now() + 1_000_000 }),
      verifyHuman: () => ({ identity: "ada", expiresAt: Date.now() + 1_000_000 }),
    };
    let handoff: RunHandoff | undefined;
    const creator = ipc.openClient({ privateDescriptor: async (p) => { handoff = p; }, session });
    await creator.connect();
    const created = await creator.request(
      { protocol: "afw-ipc/1", id: "c1", op: "run",
        params: { script: "async function run(){ return 'done'; }", scriptId: "gate", driverId: "fake" } }, {});
    expect(created.ok).toBe(true);
    const runId = (created.result as { runId: string }).runId;
    const capability = handoff!.runCapability;
    // Let the run settle so its state is live for a policy gate.
    await sup.result(runId, capability, { wait: true });

    const opId = `${runId}-gate-0`;
    const gatePromise = sup.raiseApprovalGate(runId, opId, "write-scope", { diff: "one file" });
    const revision = sup.pendingItemOf(runId)!.revision;

    // Send a human DENY over the REAL server. The pre-fix server read `params.action`
    // (absent) and DEFAULTED to approve — so this assertion is RED on the old code.
    const decider = ipc.openClient({ session });
    await decider.connect();
    const denyReply = await decider.request(
      { protocol: "afw-ipc/1", id: "d1", op: "approve",
        params: { runId, opId, revision, decision: "deny" } }, { runCapability: capability });
    expect(denyReply.ok).toBe(true);
    expect((denyReply.result as { status: string }).status).toBe("denied"); // a deny is a deny
    await expect(gatePromise).resolves.toBe("denied"); // the gated work was DENIED, not released

    // An unrecognized decision is refused, never defaulted to approve.
    const gate2 = sup.raiseApprovalGate(runId, `${runId}-gate-1`, "write-scope", {});
    const rev2 = sup.pendingItemOf(runId)!.revision;
    const bad = await decider.request(
      { protocol: "afw-ipc/1", id: "d2", op: "approve",
        params: { runId, opId: `${runId}-gate-1`, revision: rev2, decision: "maybe" } }, { runCapability: capability });
    expect(bad.ok).toBe(false);
    expect(bad.error?.code).toBe("invalid-decision");
    // The gate stays pending (nothing was approved); settle it to end the test cleanly.
    expect(sup.decideGate("deny", { runId, opId: `${runId}-gate-1`, revision: rev2, humanIdentity: "ada", runCapabilityToken: capability }).status).toBe("denied");
    await expect(gate2).resolves.toBe("denied");
    await decider.close();
    await ipc.close();
  });

  test("a self-asserted human identity (no interactive adapter) leaves zero journaled decisions", async () => {
    const fake = new FakeDriver();
    const sup = makeSupervisor("human-bind", { fake });
    const server = new SupervisorIpcServer(sup, WRITE);
    const ipc = createInProcessServer({ authenticate: server.authenticator() });
    await server.listen(ipc);
    // A session that attests the host ceiling but DOES NOT verify a human.
    const session = { currentGrant: () => ({ grant: WRITE, expiresAt: Date.now() + 1_000_000 }) };
    let handoff: RunHandoff | undefined;
    const creator = ipc.openClient({ privateDescriptor: async (p) => { handoff = p; }, session });
    await creator.connect();
    const created = await creator.request(
      { protocol: "afw-ipc/1", id: "c1", op: "run",
        params: { script: "async function run(){ return 'done'; }", scriptId: "gate", driverId: "fake" } }, {});
    const runId = (created.result as { runId: string }).runId;
    const capability = handoff!.runCapability;
    await sup.result(runId, capability, { wait: true });
    const opId = `${runId}-gate-0`;
    const gatePromise = sup.raiseApprovalGate(runId, opId, "write-scope", {});
    const revision = sup.pendingItemOf(runId)!.revision;

    // A SELF-ASSERTED human identity (humanEvidence) with no interactive adapter is
    // refused: human-evidence-required, and the gate stays pending (zero decisions).
    // The in-process transport refuses, before the receiver sees it, any request whose
    // presentation value occurs in the public frame, and that frame carries a fresh
    // random hex correlation id: a value of hex letters only (such as "ada") occurs in it
    // about once in 170 requests. This value has characters no hex id contains, so the
    // refusal asserted below is the RECEIVER's, every run.
    const selfAsserted = "self-asserted-reviewer";
    expect(/[^0-9a-f-]/.test(selfAsserted)).toBe(true);
    const decider = ipc.openClient({ session });
    await decider.connect();
    const refused = await decider.request(
      { protocol: "afw-ipc/1", id: "d1", op: "approve",
        params: { runId, opId, revision, decision: "approve" } },
      { runCapability: capability, humanEvidence: selfAsserted });
    expect(refused.ok).toBe(false);
    expect(refused.error?.code).toBe("human-evidence-required");
    expect(sup.pendingItemOf(runId)).toBeDefined(); // still pending: zero journaled decisions

    // Settle it through the verified path so the test ends cleanly.
    expect(sup.decideGate("deny", { runId, opId, revision, humanIdentity: "ada", runCapabilityToken: capability }).status).toBe("denied");
    await expect(gatePromise).resolves.toBe("denied");
    await decider.close();
    await ipc.close();
  });
});

describe("step/child grant narrowing + per-attempt credentials + result-read provenance (B5/B6/B7)", () => {
  /** A driver that records the grant and worker env of its last dispatch. */
  class CapturingDriver implements AgentDriver {
    readonly version = "1.0.0";
    readonly launch = "in-process" as const;
    lastGrant: Grant | undefined = undefined;
    lastWorkerEnv: Record<string, string> | undefined = undefined;
    readonly calls: Array<{ model: string; effort: string; driverId: string }> = [];
    constructor(readonly id = "cap") {}
    async capability(ctx: { hostOS: string; model: string }): Promise<CapabilityRecord> {
      return fakeTemplate(ctx.hostOS, ctx.model);
    }
    async dispatch(req: DispatchRequest): Promise<Settlement> {
      this.lastGrant = req.grant;
      this.lastWorkerEnv = req.workerEnv;
      this.calls.push({ model: req.model, effort: req.effort, driverId: this.id });
      return { opId: req.opId, outcome: "value", value: "ok", usage: {}, sideEffect: "none", outputSource: "text", raw: {} };
    }
    async cancel(opId: string) { return { opId, cancelled: "best-effort" as const }; }
  }

  test("B5: a narrowed step dispatches with the NARROWED grant, never the broader run grant", async () => {
    const cap = new CapturingDriver("cap");
    const sup = makeSupervisor("b5-narrow", { cap });
    // A WRITABLE run; the step narrows to read-only via `permissions`.
    const result = await sup.run(
      { script: "async function run(){ return await agent('p', { permissions: { level: 'read-only', network: 'off' } }); }",
        scriptId: "b5", args: null, driverId: "cap", callerGrant: WRITE },
      WRITE);
    expect(result.status).toBe("completed");
    // The dispatch saw the NARROWED grant (read-only), not the run's workspace-write.
    expect(cap.lastGrant?.level).toBe("read-only");
    expect(result.resolvedGrant.level).toBe("workspace-write"); // the run itself stays writable
  });

  test("B5: a step requiring stronger enforcement than the route attests is refused before dispatch", async () => {
    const cap = new CapturingDriver("cap");
    // The default in-process boundary attests `tool-policy` (a policy/adapter check),
    // never `os-sandbox`.
    const osSup = makeSupervisor("b5-os", { cap });
    let code: string | undefined;
    try {
      await osSup.run(
        { script: "async function run(){ return await agent('p', { permissions: { enforcement: { write: 'os-sandbox' } } }); }",
          scriptId: "b5-os", args: null, driverId: "cap", callerGrant: WRITE },
        WRITE);
    } catch (err) { code = (err as { envelope?: { code?: string } }).envelope?.code; }
    expect(code).toBe("enforcement-unmet"); // os-sandbox is not attested by the tool-policy route
    expect(cap.lastGrant).toBeUndefined(); // zero dispatch

    // A step requiring exactly `tool-policy` IS met by the same route and dispatches.
    const okCap = new CapturingDriver("cap");
    const okSup = makeSupervisor("b5-tool", { cap: okCap });
    const ok = await okSup.run(
      { script: "async function run(){ return await agent('p', { permissions: { enforcement: { write: 'tool-policy' } } }); }",
        scriptId: "b5-tool", args: null, driverId: "cap", callerGrant: WRITE },
      WRITE);
    expect(ok.status).toBe("completed");
    expect(okCap.lastGrant?.enforcement?.write).toBe("tool-policy");
  });

  test("a required-approval gate delays the real dispatch: zero while pending/denied, exactly one after approval (spec 9.3)", async () => {
    // Approve path.
    const cap = new CapturingDriver("cap");
    const sup = makeSupervisor("gate-dispatch", { cap });
    const run = await sup.createDetachedRun(
      { script: "async function run(){ return await agent('p', { requireApproval: true }); }", scriptId: "gate", args: null, driverId: "cap" },
      WRITE, { ceiling: WRITE, deliver: async () => {} });
    for (let i = 0; i < 2000 && !sup.pendingItemOf(run.runId); i++) await tick();
    expect(sup.pendingItemOf(run.runId)).toBeDefined(); // suspended on the gate BEFORE dispatch
    expect(cap.calls.length).toBe(0); // ZERO dispatch while the gate is pending
    const pending = sup.pendingItemOf(run.runId)!;
    expect(sup.decideGate("approve", { runId: run.runId, opId: pending.opId, revision: pending.revision,
      humanIdentity: "ada", runCapabilityToken: run.capabilityToken })).toEqual({ status: "approved" });
    expect((await run.completion).status).toBe("completed");
    expect(cap.calls.length).toBe(1); // exactly ONE dispatch after approval

    // Deny path: zero dispatch.
    const capD = new CapturingDriver("cap");
    const supD = makeSupervisor("gate-deny", { cap: capD });
    const runD = await supD.createDetachedRun(
      { script: "async function run(){ const r = await agent('p', { requireApproval: true }); return r === null ? 'denied' : r; }",
        scriptId: "gate-deny", args: null, driverId: "cap" },
      WRITE, { ceiling: WRITE, deliver: async () => {} });
    for (let i = 0; i < 2000 && !supD.pendingItemOf(runD.runId); i++) await tick();
    const pendingD = supD.pendingItemOf(runD.runId)!;
    expect(supD.decideGate("deny", { runId: runD.runId, opId: pendingD.opId, revision: pendingD.revision,
      humanIdentity: "ada", runCapabilityToken: runD.capabilityToken }).status).toBe("denied");
    const resultD = await runD.completion;
    expect(resultD.status).toBe("completed");
    expect(resultD.value).toBe("denied");
    expect(capD.calls.length).toBe(0); // ZERO dispatch after denial
  }, 10_000);

  /** A held route that meters its usage and enforces the per-call cap (spec 4.3): a capped call on it is admitted WITH its reservation. */
  class MeteredGatedDriver extends GatedDriver {
    readonly metered = true;
    readonly enforcesOutputCap = true;
  }

  // Plain: 537 / 537 / 532 ms on Windows, 562 / 528 / 492 ms on WSL2.
  test("#3: a sibling is refused against an EXHAUSTED shared-turn budget even with a FREE concurrency slot", async () => {
    const gated = new MeteredGatedDriver("hold");
    const cap = new CapturingDriver("cap");
    const sup = makeSupervisor("budget-turn", { hold: gated, cap });
    // Run A opens the shared turn (total 10) on a route that meters usage and enforces the per-call cap, so its
    // call is ADMITTED with a reservation of the whole turn and dispatched; it then holds.
    const runA = await sup.createDetachedRun(
      { script: "async function run(){ return await agent('a', { budget: 10 }); }", scriptId: "A", args: null,
        driverId: "hold", turnIdentity: "shared-turn", budgetTotal: 10 },
      WRITE, { ceiling: WRITE, deliver: async () => {} });
    const dispatchA = await gated.whenDispatched(runA.completion);
    expect(dispatchA.outputCap).toBe(10); // admitted against the turn with its 10-token reservation, now live

    // A sibling run on a SEPARATE run tree (a free concurrency slot) joining the SAME turn. It reports what
    // its uncapped call met: the result and the turn's spend, or the refusal.
    const sibling = (scriptId: string, treeId: string) => sup.run(
      { script: "async function run(){ try { const value = await agent('b'); return { value, spent: budget.spent() }; } " +
          "catch (e) { return { refused: String((e && e.message) || e) }; } }",
        scriptId, args: null, driverId: "cap", callerGrant: WRITE, turnIdentity: "shared-turn", treeId },
      WRITE);
    // While A's reservation holds the whole turn, the sibling is refused because the turn is EXHAUSTED — the
    // ledger's own reason, never the per-tree cap — and nothing is dispatched.
    const refused = await sibling("B", "tree-b");
    expect(refused.value).toEqual({ refused: expect.stringContaining("budget-exhausted") });
    expect(cap.calls).toHaveLength(0);

    // A settles having really spent 4 tokens: the turn charges them and returns A's unused reservation.
    gated.releaseWith("done", { outputTokens: 4 });
    expect((await runA.completion).status).toBe("completed");
    // The same sibling is now ADMITTED — the turn holds what A did not spend — and it reads A's spend.
    const admitted = await sibling("B2", "tree-c");
    expect(admitted.value).toEqual({ value: "ok", spent: 4 });
    expect(cap.calls).toHaveLength(1);
  }, BUDGET_60_S);

  test("stop settles a SUSPENDED wait across the tree so the run unblocks (fan-out, spec 6.6)", async () => {
    const fake = new FakeDriver({ responses: { q: { kind: "failure" as const, failure: { code: "needs-input", message: "which?", remediation: "x", retriable: true } } } });
    const sup = makeSupervisor("stop-suspended", { fake });
    const { runId, capabilityToken, completion } = await sup.createDetachedRun(
      { script: "async function run(){ const a = await agent('q'); return a === null ? 'stopped' : a; }",
        scriptId: "stop-suspended", args: null, driverId: "fake", interaction: "may-ask" },
      WRITE, { ceiling: WRITE, deliver: async () => {} });
    for (let i = 0; i < 2000 && !sup.pendingItemOf(runId); i++) await tick();
    expect(sup.pendingItemOf(runId)).toBeDefined(); // the call is suspended on a question

    const stopped = await sup.stop(runId, capabilityToken);
    expect(stopped.stopped).toBe(true); // the suspended wait was settled by the stop
    expect(sup.pendingItemOf(runId)).toBeUndefined(); // the wait is cleared (not left pending)

    // The suspended call unblocks (resolved to null) rather than hanging forever.
    const result = await completion;
    expect(result.status).toBe("completed");
    expect(result.value).toBe("stopped");
  }, 10_000);

  test("the inspected log() sink writes ordered, redacted lines to the run's owned log (major, spec 13.1)", async () => {
    const secret = `SEEDED-LOG-${randomUUID()}`;
    const workRoot = freshWorkRoot("log-sink");
    const sup = new Supervisor({
      workRoot, drivers: { fake: new FakeDriver() }, gitRunner: new RecordingGitRunner("c".repeat(40)),
      hostOS: process.platform === "win32" ? "windows" : "linux", credentialSeeds: [secret],
    });
    const result = await sup.run(
      { script: `async function run(){ log("step one", ${JSON.stringify(secret)}); log("step two"); return 1; }`,
        scriptId: "log", args: null, driverId: "fake", callerGrant: WRITE },
      WRITE);
    expect(result.status).toBe("completed");
    const logText = readFileSync(path.join(runDir(workRoot, result.runId), "log.jsonl"), "utf8");
    const lines = logText.trim().split("\n").map((l) => JSON.parse(l) as { line: unknown[] });
    expect(lines.length).toBe(2); // a positive "a line was emitted" (exactly two, in order)
    expect(JSON.stringify(lines[0]!.line)).toContain("step one");
    expect(JSON.stringify(lines[1]!.line)).toContain("step two"); // call order preserved
    expect(logText).not.toContain(secret); // the seeded secret is redacted from the owned log
  });

  test("profile routing is recorded across the child boundary (parent AND child resolve the same model/effort)", async () => {
    const cap = new CapturingDriver("cap");
    const sup = makeSupervisor("profiles-child", { cap });
    const childSrc = "async function run(){ return await agent('c', { profile: 'fast' }); }";
    const parentSrc =
      `async function run(){ await agent('p', { profile: 'fast' }); return await workflow(${JSON.stringify(childSrc)}, null, {}); }`;
    const result = await sup.run(
      { script: parentSrc, scriptId: "parent", args: null, driverId: "cap", callerGrant: WRITE,
        profiles: { fast: { driverId: "cap", model: "m-fast", effort: "high" } } },
      WRITE);
    expect(result.status).toBe("completed");
    // Both the parent agent AND the child agent resolved + recorded the profile's
    // model/effort (the child did not fall back to the run default or lose the profile).
    expect(cap.calls.length).toBe(2);
    expect(cap.calls.every((c) => c.model === "m-fast" && c.effort === "high")).toBe(true);
  });

  test("a call requiring a playbook descriptor / pinned checker is refused fail-closed (W5 not provisioned)", async () => {
    const cap = new CapturingDriver("cap");
    const sup = makeSupervisor("playbook", { cap });
    let code: string | undefined; let remediation: string | undefined;
    try {
      await sup.run(
        { script: "async function run(){ return await agent('p', { playbook: 'refactor', requiredChecker: 'lint' }); }",
          scriptId: "playbook", args: null, driverId: "cap", callerGrant: WRITE },
        WRITE);
    } catch (err) {
      code = (err as { envelope?: { code?: string } }).envelope?.code;
      remediation = (err as { envelope?: { remediation?: string } }).envelope?.remediation;
    }
    expect(code).toBe("playbook-descriptor-unavailable"); // not passed straight through
    expect(remediation).toContain("W5-PAT"); // the exact wave-5 prerequisite
    expect(cap.lastGrant).toBeUndefined(); // zero dispatch
  });

  test("a call selecting an UNDECLARED profile is refused, never silently run on the default route", async () => {
    const cap = new CapturingDriver("cap");
    const sup = makeSupervisor("profile", { cap, fake: new FakeDriver() });
    let code: string | undefined;
    try {
      await sup.run(
        { script: "async function run(){ return await agent('p', { profile: 'typo' }); }",
          scriptId: "profile", args: null, driverId: "cap", callerGrant: WRITE,
          profiles: { fast: { driverId: "cap" } } },
        WRITE);
    } catch (err) { code = (err as { envelope?: { code?: string } }).envelope?.code; }
    expect(code).toBe("unknown-profile");
    expect(cap.lastGrant).toBeUndefined(); // zero dispatch — never resolved to the default

    // A DECLARED profile resolves and dispatches on its selected route.
    const ok = await sup.run(
      { script: "async function run(){ return await agent('p', { profile: 'fast' }); }",
        scriptId: "profile-ok", args: null, driverId: "fake", callerGrant: WRITE,
        profiles: { fast: { driverId: "cap" } } },
      WRITE);
    expect(ok.status).toBe("completed");
    expect(cap.lastGrant).toBeDefined(); // the declared profile routed to the cap driver
  });

  test("#8: a waiting result is notified of a LATER pending question via the live subscription", async () => {
    // A driver that HOLDS its first call (so a card streams with no pending item), then
    // declines the second with needs-input (the LATER transition the waiter must see).
    class HoldThenAsk implements AgentDriver {
      readonly version = "1.0.0"; readonly launch = "in-process" as const; readonly id = "hta";
      private resolver?: (s: Settlement) => void; private firstReq?: DispatchRequest; private n = 0;
      async capability(ctx: { hostOS: string; model: string }): Promise<CapabilityRecord> { return fakeTemplate(ctx.hostOS, ctx.model); }
      dispatch(req: DispatchRequest): Promise<Settlement> {
        this.n += 1;
        if (this.n === 1) { this.firstReq = req; return new Promise<Settlement>((r) => { this.resolver = r; }); }
        return Promise.resolve({ opId: req.opId, outcome: "failure",
          failure: { code: "needs-input", message: "which?", remediation: "x", retriable: true },
          usage: {}, sideEffect: "none", outputSource: "text", raw: {} });
      }
      releaseFirst(): void { this.resolver?.({ opId: this.firstReq!.opId, outcome: "value", value: "one", usage: {}, sideEffect: "none", outputSource: "text", raw: {} }); }
      async whenFirst(): Promise<void> { for (let i = 0; i < 2000 && !this.firstReq; i++) await tick(); }
      async cancel(opId: string) { return { opId, cancelled: "best-effort" as const }; }
    }
    const hta = new HoldThenAsk();
    const sup = makeSupervisor("subscribe", { hta });
    const run = await sup.createDetachedRun(
      { script: "async function run(){ await agent('a'); return await agent('q'); }",
        scriptId: "sub", args: null, driverId: "hta", interaction: "may-ask" },
      WRITE, { ceiling: WRITE, deliver: async () => {} });
    await hta.whenFirst(); // the first call is held; the run has progressed but not suspended

    // A waiting result subscribes to LIVE run changes.
    const cards: ProgressCard[] = [];
    const waiting = sup.result(run.runId, run.capabilityToken, { wait: true, onProgress: (c) => cards.push(c) });
    await tick();
    expect(cards.some((c) => c.pendingItem)).toBe(false); // no pending transition yet

    // Release the first call → the run proceeds to the second call and SUSPENDS on the
    // needs-input question. The LATER pending transition reaches the live waiter.
    hta.releaseFirst();
    for (let i = 0; i < 2000 && !sup.pendingItemOf(run.runId); i++) await tick();
    expect(sup.pendingItemOf(run.runId)).toBeDefined(); // the run suspended on the later question
    for (let i = 0; i < 2000 && !cards.some((c) => c.pendingItem && c.runId === run.runId); i++) await tick();
    expect(cards.some((c) => c.pendingItem && c.runId === run.runId)).toBe(true); // notified of the later question
    // Identity: every delivered card is for THIS run (no cross-run leakage).
    expect(cards.every((c) => c.runId === run.runId)).toBe(true);

    const pending = sup.pendingItemOf(run.runId)!;
    sup.answerQuestion({ runId: run.runId, opId: pending.opId, revision: pending.revision, humanIdentity: "ada", runCapabilityToken: run.capabilityToken, answer: "two" });
    expect((await waiting).status).toBe("completed");
  }, 15_000);

  test("the interaction policy is resolved at PUBLIC creation (a may-ask public run suspends; default autonomous returns null)", async () => {
    const needsInput = { q: { kind: "failure" as const, failure: { code: "needs-input", message: "which?", remediation: "answer", retriable: true } } };
    const sup = makeSupervisor("interaction", { fake: new FakeDriver({ responses: needsInput }) });
    const server = new SupervisorIpcServer(sup, WRITE);
    const ipc = createInProcessServer({ authenticate: server.authenticator() });
    await server.listen(ipc);
    const session = { currentGrant: () => ({ grant: WRITE, expiresAt: Date.now() + 1_000_000 }) };
    const create = async (interaction?: string): Promise<{ runId: string; capability: string }> => {
      let handoff: RunHandoff | undefined;
      const client = ipc.openClient({ privateDescriptor: async (p) => { handoff = p; }, session });
      await client.connect();
      await client.request(
        { protocol: "afw-ipc/1", id: `c-${interaction ?? "none"}`, op: "run",
          params: { script: "async function run(){ const a = await agent('q'); return a === null ? 'null' : a; }",
            scriptId: "interaction", driverId: "fake", ...(interaction ? { interaction } : {}) } }, {});
      return { runId: handoff!.runId, capability: handoff!.runCapability };
    };

    // A PUBLIC run created with may-ask SUSPENDS on the worker's needs-input question.
    const ask = await create("may-ask");
    for (let i = 0; i < 2000 && !sup.pendingItemOf(ask.runId); i++) await tick();
    expect(sup.pendingItemOf(ask.runId)).toBeDefined(); // the public run honored may-ask

    // A PUBLIC run created WITHOUT an interaction policy stays autonomous → returns null.
    const auto = await create(undefined);
    const autoResult = await sup.result(auto.runId, auto.capability, { wait: true });
    expect(autoResult.value).toBe("null");
    await ipc.close();
  });

  test("B6: a worker's per-attempt child credential is REVOKED on settlement (a finished worker loses child-creation authority)", async () => {
    const gated = new GatedDriver("hold");
    const sup = makeSupervisor("b6", { hold: gated, fake: new FakeDriver() });
    const { runId, capabilityToken, completion } = await sup.createDetachedRun(
      { script: "async function run(){ return await agent('p'); }", scriptId: "b6", args: null, driverId: "hold" },
      WRITE, { ceiling: WRITE, deliver: async () => {} });
    const op = await gated.whenDispatched();
    const attemptToken = op.workerEnv!["AFW_CHILD_CREDENTIAL"]!;
    expect(typeof attemptToken).toBe("string");

    // WHILE the attempt is live, the credential verifies and can create a child.
    expect(sup.credentialRegistry().verifyChildCredential(attemptToken)).toBeDefined();
    const child = await sup.createChildRun(attemptToken,
      { script: "async function run(){ return 1; }", scriptId: "c", args: null, driverId: "fake" }, WRITE);
    expect(child.status).toBe("completed");

    // The attempt settles; its credential is REVOKED.
    gated.releaseWith("done");
    expect((await sup.result(runId, capabilityToken, { wait: true })).status).toBe("completed");
    await completion;
    expect(sup.credentialRegistry().verifyChildCredential(attemptToken)).toBeUndefined(); // revoked
    await expect(sup.createChildRun(attemptToken,
      { script: "async function run(){ return 2; }", scriptId: "c2", args: null, driverId: "fake" }, WRITE))
      .rejects.toThrow(/no valid child credential/);
  });

  test("B7/F43: a reader whose live grant narrowed below the producing grant cannot re-read the value", async () => {
    const complete = new CapturingDriver("cap");
    const sup = makeSupervisor("b7", { cap: complete });
    const server = new SupervisorIpcServer(sup, WRITE); // WRITABLE project (producer grant is writable)
    const ipc = createInProcessServer({ authenticate: server.authenticator() });
    await server.listen(ipc);
    const writeSession = { currentGrant: () => ({ grant: WRITE, expiresAt: Date.now() + 1_000_000 }) };
    let handoff: RunHandoff | undefined;
    const creator = ipc.openClient({ privateDescriptor: async (p) => { handoff = p; }, session: writeSession });
    await creator.connect();
    const created = await creator.request(
      { protocol: "afw-ipc/1", id: "c1", op: "run",
        params: { script: "async function run(){ return await agent('p'); }", scriptId: "b7", driverId: "cap" } }, {});
    const runId = (created.result as { runId: string }).runId;
    const capability = handoff!.runCapability;
    await sup.result(runId, capability, { wait: true }); // let it produce the value under WRITE

    // A reader connection whose LIVE grant has narrowed to read-only cannot re-read the
    // value produced under workspace-write — even with the valid capability (F43).
    const roSession = { currentGrant: () => ({ grant: readOnlyGrant(), expiresAt: Date.now() + 1_000_000 }) };
    const narrowed = ipc.openClient({ session: roSession });
    await narrowed.connect();
    const refused = await narrowed.request(
      { protocol: "afw-ipc/1", id: "r1", op: "result", params: { runId, wait: false } }, { runCapability: capability });
    expect(refused.ok).toBe(false);
    expect(refused.error?.code).toBe("reader-grant-insufficient");

    // A reader whose live grant still covers the producing grant reads it.
    const ok = ipc.openClient({ session: writeSession });
    await ok.connect();
    const read = await ok.request(
      { protocol: "afw-ipc/1", id: "r2", op: "result", params: { runId, wait: false } }, { runCapability: capability });
    expect(read.ok).toBe(true);
    await narrowed.close();
    await ok.close();
    await ipc.close();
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
    const parentHold = new GatedDriver("hold-parent");
    const childHold = new GatedDriver("hold-child");
    const sup = makeSupervisor("depth", { fake, "hold-parent": parentHold, "hold-child": childHold });
    // The parent EXECUTES (its call is held) while the child is created, and the child
    // executes while its own depth-2 credential is refused: the refusal is the depth rule.
    const parentRunId = "run-depth-parent";
    const parentRun = sup.run({ script: "async function run(){ return await agent('p'); }", scriptId: "p", args: null, driverId: "hold-parent",
      callerGrant: WRITE, runId: parentRunId }, WRITE);
    await parentHold.whenDispatched();
    const depth1 = sup.childCredentialOf(parentRunId)!;
    expect(depth1.depth).toBe(1);
    // A depth-1 credential is accepted; the resulting child runs AT depth 1.
    const child = await sup.createDetachedChild(depth1.token,
      { script: "async function run(){ return await agent('c'); }", scriptId: "c", driverId: "hold-child" } as never, WRITE, async () => {});
    await childHold.whenDispatched();
    expect(sup.activeOpIds(child.runId).length).toBeGreaterThan(0);
    const depth2 = sup.childCredentialOf(child.runId)!;
    expect(depth2.depth).toBe(2);
    // The LIVE child's own depth-2 credential is refused by the authenticated route, so a
    // worker inside the child cannot create a grandchild by re-entering the route.
    const before = (await sup.runRegistry().list()).length;
    await expect(sup.createChildRun(depth2.token,
      { script: "async function run(){ return 3; }", scriptId: "gc", args: null, driverId: "fake" }, WRITE))
      .rejects.toThrow(/maximum nesting level/);
    expect((await sup.runRegistry().list()).length).toBe(before);
    childHold.releaseWith("child-done");
    expect((await child.completion).status).toBe("completed");
    parentHold.releaseWith("parent-done");
    expect((await parentRun).status).toBe("completed");
  });
});

describe("non-waiting result snapshot + durable terminal value (major, spec 8.2)", () => {
  test("a non-waiting read on a live run returns a pending snapshot immediately (never hangs)", async () => {
    const gated = new GatedDriver("hold");
    const sup = makeSupervisor("snapshot", { hold: gated });
    const { runId, capabilityToken, completion } = await sup.createDetachedRun(
      { script: "async function run(){ return await agent('p'); }", scriptId: "snap", args: null, driverId: "hold" },
      WRITE, { ceiling: WRITE, deliver: async () => {} });
    await gated.whenDispatched();
    for (let i = 0; i < 2000 && sup.activeOpIds(runId).length === 0; i++) await tick();
    // A non-waiting read resolves immediately with a pending snapshot, not a hang.
    const snapshot = await sup.result(runId, capabilityToken, { wait: false });
    expect(snapshot.status).toBe("running");
    gated.releaseWith("done");
    await completion;
  });

  test("the terminal value is persisted and retrievable by a FRESH supervisor after restart", async () => {
    const workRoot = freshWorkRoot("durable-terminal");
    const first = new Supervisor({
      workRoot, drivers: { fake: new FakeDriver({ responses: { p: { kind: "value", value: { answer: 42 } } } }) },
      gitRunner: new RecordingGitRunner("c".repeat(40)), hostOS: process.platform === "win32" ? "windows" : "linux",
    });
    const result = await first.run(
      { script: "async function run(){ return await agent('p'); }", scriptId: "dt", args: null, driverId: "fake", callerGrant: WRITE },
      WRITE);
    expect(result.status).toBe("completed");
    expect(result.value).toEqual({ answer: 42 });

    // A FRESH supervisor instance (same work root, no in-memory completion) reads the
    // terminal VALUE (not just status) from the durable report, non-waiting.
    const fresh = new Supervisor({
      workRoot, drivers: { fake: new FakeDriver() },
      gitRunner: new RecordingGitRunner("c".repeat(40)), hostOS: process.platform === "win32" ? "windows" : "linux",
    });
    const read = await fresh.result(result.runId, result.capabilityToken, { wait: false });
    expect(read.status).toBe("completed");
    expect(read.value).toEqual({ answer: 42 }); // the handle retrieves the promised bytes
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

  test("creation is refused fail-closed when the discovery row cannot be published before acknowledgement", async () => {
    const fake = new FakeDriver();
    // A registry whose initial publication fails; the run must NOT be acknowledged as
    // an undiscoverable run (spec 8.1).
    const failing = {
      async list() { return [] as never[]; },
      async get() { return undefined; },
      async put() { throw new Error("registry offline"); },
      async removeIfTerminal() { return false; },
    };
    const sup = makeSupervisor("reg-fail", { fake }, { registry: failing });
    let code: string | undefined;
    try {
      await sup.run(
        { script: "async function run(){ return 1; }", scriptId: "reg-fail", args: null, driverId: "fake", callerGrant: WRITE },
        WRITE);
    } catch (err) { code = (err as { envelope?: { code?: string } }).envelope?.code; }
    expect(code).toBe("registry-publication-failed");
  });
});

// A hash helper kept to document that nothing in this suite derives authority from an id.
void createHash;
