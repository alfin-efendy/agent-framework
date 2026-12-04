// Review blocker B2 (spec 6.1, 7.6; plan 1.1 item 9b): EVERY status, progress and result
// delivery is authorized against the reader's LIVE grant, with a read-only default.
//   - the installed MCP forwarder (MCP -> IPC): a narrowed session is refused status, and
//     a waiting result is refused BEFORE the first card;
//   - the default direct mount (no resolver bound) fails closed to read-only;
//   - a waiting reader narrowed mid-wait receives no further notification and no value.

import { describe, expect, test } from "bun:test";
import { fakeTemplate } from "../src/capability.ts";
import { createSupervisorMcpFamily } from "../src/supervisor/mcp-handlers.ts";
import { createIpcWorkflowMcpFamily } from "../src/ipc/mcp-forward.ts";
import { RecordingGitRunner } from "./support/git-runner.ts";
import { freshWorkRoot } from "./helpers.ts";
import {
  Supervisor, createWorkflowDaemon, readOnlyGrant, workspaceWriteGrant,
  type AgentDriver, type CancelResult, type DispatchRequest, type DriverContext, type Grant, type Settlement,
} from "../src/index.ts";
import type { IpcPeerSession } from "../src/contracts/ipc.ts";
import type { CapabilityRecord } from "@afw/schemas";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

const WRITE: Grant = workspaceWriteGrant();
const READ: Grant = readOnlyGrant();
const TWO = "async function run(){ const a = await agent('a'); const b = await agent('b'); return [a, b]; }";

/** An in-process driver that can hold its first dispatch until released. */
class HeldDriver implements AgentDriver {
  readonly id = "fake";
  readonly version = "1.0.0";
  readonly launch = "in-process" as const;
  private release: (() => void) | undefined;
  readonly held: Promise<void>;
  private started!: () => void;
  readonly firstStarted = new Promise<void>((resolve) => { this.started = resolve; });
  constructor(hold: boolean) {
    this.held = hold ? new Promise<void>((resolve) => { this.release = resolve; }) : Promise.resolve();
  }
  releaseFirst(): void { this.release?.(); }
  async capability(ctx: DriverContext): Promise<CapabilityRecord> { return fakeTemplate(ctx.hostOS, ctx.model); }
  async dispatch(req: DispatchRequest): Promise<Settlement> {
    if (req.prompt === "a") { this.started(); await this.held; }
    return { opId: req.opId, outcome: "value", value: `v-${req.prompt}`, usage: {}, sideEffect: "none", outputSource: "text", raw: {} };
  }
  async cancel(opId: string): Promise<CancelResult> { return { opId, cancelled: "best-effort" }; }
}

const session = (current: () => Grant): IpcPeerSession => ({ currentGrant: () => ({ grant: current(), expiresAt: Date.now() + 60_000 }) });

describe("B2: the installed MCP forwarder authorizes status and progress against the live session grant", () => {
  test("a narrowed session is refused status, and a waiting result is refused before the first card", async () => {
    const driver = new HeldDriver(false);
    const daemon = await createWorkflowDaemon({ workRoot: freshWorkRoot("b2-forward"), projectPolicy: WRITE, includeProductionDrivers: false,
      drivers: { fake: driver }, gitRunner: new RecordingGitRunner("c".repeat(40)) });
    try {
      const run = await daemon.supervisor.run({ script: TWO, scriptId: "b2", args: null, driverId: "fake", callerGrant: WRITE }, WRITE);
      let grant: Grant = READ;
      const family = createIpcWorkflowMcpFamily({
        connectCreate: async () => { throw new Error("creation is not exercised"); },
        connectRun: async () => {
          const client = daemon.openControlClient({ session: session(() => grant) });
          await client.connect();
          return client;
        },
        capability: () => run.capabilityToken,
      });
      const notes: unknown[] = [];
      const status = await family.handlers.workflow_status.invoke({ name: "workflow_status", args: { runId: run.runId } });
      expect(status.outcome.kind).toBe("failure");
      expect(JSON.stringify(status.outcome)).toContain("reader-grant-insufficient");
      const waited = await family.handlers.workflow_result.invoke({ name: "workflow_result", args: { runId: run.runId, wait: true },
        onProgress: (note) => notes.push(note) });
      expect(waited.outcome.kind).toBe("failure");
      expect(notes).toHaveLength(0);
      // The authorized control: the same forwarder with a live grant covering the producer.
      grant = WRITE;
      const allowed = await family.handlers.workflow_status.invoke({ name: "workflow_status", args: { runId: run.runId } });
      expect(allowed.outcome.kind).toBe("evidence");
    } finally {
      await daemon.close();
    }
  });
});

describe("B2: the default direct mount fails closed to the read-only reader", () => {
  test("with no reader resolver bound, a write run's status and waiting result are refused before any card", async () => {
    const driver = new HeldDriver(false);
    const supervisor = new Supervisor({ workRoot: freshWorkRoot("b2-direct"), drivers: { fake: driver },
      gitRunner: new RecordingGitRunner("c".repeat(40)), hostOS: process.platform === "win32" ? "windows" : "linux" });
    const run = await supervisor.run({ script: TWO, scriptId: "b2", args: null, driverId: "fake", callerGrant: WRITE }, WRITE);
    const family = createSupervisorMcpFamily(supervisor, WRITE);
    const notes: unknown[] = [];
    const status = await family.handlers.workflow_status.invoke({ name: "workflow_status", args: { runId: run.runId },
      callerEvidence: run.capabilityToken });
    expect(status.outcome.kind).toBe("failure");
    const waited = await family.handlers.workflow_result.invoke({ name: "workflow_result", args: { runId: run.runId, wait: true },
      callerEvidence: run.capabilityToken, onProgress: (note) => notes.push(note) });
    expect(waited.outcome.kind).toBe("failure");
    expect(notes).toHaveLength(0);
    // The authorized control: a mount that binds a live grant covering the producer reads it.
    const bound = createSupervisorMcpFamily(supervisor, WRITE, { readerGrant: () => WRITE });
    const ok = await bound.handlers.workflow_status.invoke({ name: "workflow_status", args: { runId: run.runId },
      callerEvidence: run.capabilityToken });
    expect(ok.outcome.kind).toBe("evidence");
  });

  // Plain: 172 / 172 / 157 ms on Windows, 132 ms on WSL2; waits on a timer.
  // Above the first notification's own 10 s wait, and at least ten times every plain duration measured.
  test("a waiting reader narrowed mid-wait receives no further notification and no value", async () => {
    const driver = new HeldDriver(true);
    const supervisor = new Supervisor({ workRoot: freshWorkRoot("b2-narrowed"), drivers: { fake: driver },
      gitRunner: new RecordingGitRunner("c".repeat(40)), hostOS: process.platform === "win32" ? "windows" : "linux" });
    let handoff: { runId: string; runCapability: string } | undefined;
    const completion = supervisor.run({ script: TWO, scriptId: "b2", args: null, driverId: "fake", callerGrant: WRITE,
      onCreated: (h) => { handoff = h; } }, WRITE);
    await driver.firstStarted;
    let grant: Grant = WRITE;
    const family = createSupervisorMcpFamily(supervisor, WRITE, { readerGrant: () => grant });
    const notes: unknown[] = [];
    const waiting = family.handlers.workflow_result.invoke({ name: "workflow_result", args: { runId: handoff!.runId, wait: true },
      callerEvidence: handoff!.runCapability, onProgress: (note) => notes.push(note) });
    // Narrow only once the waiting reader has received its first notification (an event the
    // test waits for), never after a fixed 50 ms that a busy host can outlast; the wait gives up
    // at its own limit, and the assertion below then reports the missing notification.
    const firstNoteLimit = Date.now() + 10_000;
    while (notes.length === 0 && Date.now() < firstNoteLimit) await new Promise((resolve) => setTimeout(resolve, 5));
    const beforeNarrowing = notes.length;
    expect(beforeNarrowing).toBeGreaterThanOrEqual(1);
    grant = READ;
    driver.releaseFirst();
    await completion;
    const outcome = await waiting;
    // The second call's dispatch notified watchers after narrowing: nothing reached the reader.
    expect(notes).toHaveLength(beforeNarrowing);
    expect(outcome.outcome.kind).toBe("failure");
    expect(JSON.stringify(outcome.outcome)).toContain("reader-grant-insufficient");
  }, 30_000);
});
