// The detached-client proof through the production composition root (spec 8.1/8.4).
//
// W4-SUP proves the detached-client contract directly against the supervisor + its
// IPC server; this suite proves the DAEMON composes those pieces end to end: the
// library `run()` client creates a run on the composed daemon, the capability is
// handed off privately at creation, the creator disconnects, and a FRESH second
// client drives the still-running op using ONLY the transferred authority — status,
// progress on a waiting result, stop, and the terminal outcome. The run id alone and
// another run's capability are both denied over an authenticated same-user
// connection. Finally, the composed service mounts exactly the five `workflow` tools
// through the registration contract, and the test driver is reachable only through
// trusted service configuration (never a client request on the production set).
//
// It exercises the REAL daemon (the real supervisor, IPC server and MCP family), not
// the W4-LIB isolated-channel stand-in (which mints its own tokens and bypasses the
// real authority checks); so the token-minting `detached-supervisor.ts` fixture does
// not fit this proof. Each step feeds the exact input and fails on the wrong
// behaviour.

import { afterEach, describe, expect, test } from "bun:test";
import { IPC_PROTOCOL } from "@afw/schemas";
import type { PrivateControlChannel, SupervisorMcpRegistration } from "@afw/schemas";
import { createSupervisorMcpMountPoint } from "@afw/schemas";
import { fakeTemplate } from "../src/capability.ts";
import { RecordingGitRunner } from "./support/git-runner.ts";
import { freshWorkRoot, workspaceWriteGrant } from "./helpers.ts";
import { run as libraryRun } from "../src/library.ts";
import {
  createWorkflowDaemon,
  type AgentDriver,
  type CancelResult,
  type DispatchRequest,
  type DriverContext,
  type Grant,
  type IpcClientTransport,
  type IpcRequest,
  type RunHandoff,
  type Settlement,
  type WorkflowDaemon,
} from "../src/index.ts";

// The default-budget sweep: a test or hook whose slowest plain duration (three runs on Windows, one on WSL2)
// was 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit
// budget of at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

const WRITE: Grant = workspaceWriteGrant();
const HOST_EVIDENCE = "host-session-detached";

const daemons: WorkflowDaemon[] = [];
// Hook budget: it closes every daemon the test opened; the file's setup and hooks together took at most 10 ms plain on Windows and 2 ms on WSL2.
afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.close();
}, BUDGET_30_S);

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 1));
}

/** A recording driver whose single dispatch is held until the test releases it. */
class HoldingDriver implements AgentDriver {
  readonly version = "1.0.0";
  readonly launch = "in-process" as const;
  readonly dispatched: string[] = [];
  private resolver?: (s: Settlement) => void;
  private lastReq?: DispatchRequest;
  constructor(readonly id = "rec-hold") {}
  async capability(ctx: DriverContext): Promise<ReturnType<typeof fakeTemplate>> {
    return fakeTemplate(ctx.hostOS, ctx.model);
  }
  dispatch(req: DispatchRequest): Promise<Settlement> {
    this.dispatched.push(req.opId);
    this.lastReq = req;
    return new Promise<Settlement>((resolve) => { this.resolver = resolve; });
  }
  async whenDispatched(): Promise<void> {
    for (let i = 0; i < 2000 && this.dispatched.length === 0; i++) await tick();
  }
  release(value: unknown): void {
    const req = this.lastReq!;
    this.resolver?.({
      opId: req.opId, outcome: "value", value, usage: {},
      sideEffect: "none", outputSource: "text", raw: {},
    });
  }
  async cancel(opId: string): Promise<CancelResult> {
    return { opId, cancelled: "best-effort" };
  }
}

/** A recording driver that settles immediately (for a second, distinct run). */
class CompletingDriver implements AgentDriver {
  readonly version = "1.0.0";
  readonly launch = "in-process" as const;
  constructor(readonly id = "rec") {}
  async capability(ctx: DriverContext): Promise<ReturnType<typeof fakeTemplate>> {
    return fakeTemplate(ctx.hostOS, ctx.model);
  }
  async dispatch(req: DispatchRequest): Promise<Settlement> {
    return {
      opId: req.opId, outcome: "value", value: `rec:${req.prompt}`, usage: {},
      sideEffect: "none", outputSource: "text", raw: {},
    };
  }
  async cancel(opId: string): Promise<CancelResult> {
    return { opId, cancelled: "best-effort" };
  }
}

function request(id: string, op: string, params: Record<string, unknown>): IpcRequest {
  return { protocol: IPC_PROTOCOL, id, op, params } as IpcRequest;
}

describe("the detached-client proof through the daemon (spec 8.1/8.4)", () => {
  test("creation hands the capability off privately; a fresh second client drives the run; id-alone and another run's capability are denied", async () => {
    const hold = new HoldingDriver("claude-cli");
    const complete = new CompletingDriver("codex-exec");
    const daemon = await createWorkflowDaemon({
      workRoot: freshWorkRoot("detached"),
      projectPolicy: WRITE,
      gitRunner: new RecordingGitRunner("c".repeat(40)),
      // The trusted operator OVERRIDES two publicly-selectable production driver ids
      // with recording implementations (service configuration): a client selects the
      // public id, and the resolved IMPLEMENTATION is the operator's recording driver.
      // A client cannot select a non-public (service/test) id — proven below.
      drivers: { "claude-cli": hold, "codex-exec": complete },
      hostIntegrations: { [HOST_EVIDENCE]: WRITE },
    });
    daemons.push(daemon);

    // --- Run A: created through the library, its dispatch held --------------------
    const handleA = await libraryRun("async function run(){ return await agent('p'); }", {
      open: (opts) => daemon.openControlClient({ ...opts, hostEvidence: HOST_EVIDENCE }),
      params: { scriptId: "detached-a", driverId: "claude-cli" },
      presentation: { hostEvidence: HOST_EVIDENCE },
    });
    expect(handleA.runId.length).toBeGreaterThan(0);

    // Capture the id + private capability AT CREATION, off the private pipe.
    let capturedA: RunHandoff | undefined;
    const pipeA: PrivateControlChannel = { deliver: async (pair) => { capturedA = pair; } };
    await handleA.handoff(pipeA);
    expect(capturedA?.runId).toBe(handleA.runId);
    expect(typeof capturedA?.runCapability).toBe("string");
    const runA = handleA.runId;
    const capA = capturedA!.runCapability;

    // Hold the real pending dispatch, then disconnect the creator process.
    await hold.whenDispatched();
    for (let i = 0; i < 2000 && daemon.supervisor.activeOpIds(runA).length === 0; i++) await tick();
    await handleA.close();

    // --- Run B: a distinct run, for the wrong-capability denial -------------------
    const handleB = await libraryRun("async function run(){ return await agent('q'); }", {
      open: (opts) => daemon.openControlClient({ ...opts, hostEvidence: HOST_EVIDENCE }),
      params: { scriptId: "detached-b", driverId: "codex-exec" },
      presentation: { hostEvidence: HOST_EVIDENCE },
    });
    let capturedB: RunHandoff | undefined;
    await handleB.handoff({ deliver: async (pair) => { capturedB = pair; } });
    const capB = capturedB!.runCapability;
    await handleB.close();

    // --- A FRESH second client drives run A with ONLY the transferred authority ---
    const second: IpcClientTransport = daemon.openControlClient({ hostEvidence: HOST_EVIDENCE });
    await second.connect();

    // It observes the still-running op and reads its card.
    const statusReply = await second.request(
      request("s1", "status", { runId: runA }), { runCapability: capA });
    expect(statusReply.ok).toBe(true);
    expect((statusReply.result as { runId: string }).runId).toBe(runA);

    // It receives progress on a waiting result (the current card streamed first).
    const progressCards: unknown[] = [];
    let firstProgress!: () => void;
    const gotProgress = new Promise<void>((resolve) => { firstProgress = resolve; });
    const waitingResult = second.request(
      request("r1", "result", { runId: runA, wait: true }),
      { runCapability: capA },
      (note) => { progressCards.push(note.card); firstProgress(); },
    );
    await gotProgress;
    expect(progressCards.length).toBeGreaterThan(0);

    // It stops the run, then the held worker terminates, and it reads the terminal
    // outcome — all using only the transferred capability.
    const stopReply = await second.request(
      request("st1", "stop", { runId: runA }), { runCapability: capA });
    expect(stopReply.ok).toBe(true);
    hold.release("done"); // the worker terminates after cancellation
    const terminal = await waitingResult;
    expect(terminal.ok).toBe(true);
    expect((terminal.result as { status: string }).status).toBe("completed");

    // The run id ALONE (no capability) is denied — a public client cannot recover
    // owner authority from a run id (spec 8.1).
    const idAlone = await second.request(request("s2", "status", { runId: runA }), {});
    expect(idAlone.ok).toBe(false);
    expect(idAlone.error?.code).toBe("unauthorized");

    // ANOTHER run's capability is denied for run A over the same authenticated
    // same-user connection (a valid capability for a different run is not authority).
    const wrongCap = await second.request(
      request("s3", "status", { runId: runA }), { runCapability: capB });
    expect(wrongCap.ok).toBe(false);
    expect(wrongCap.error?.code).toBe("unauthorized");

    await second.close();
  });

  test("the composed service mounts exactly the five workflow tools through the registration contract", async () => {
    // A capturing mount point built from the SAME @afw/schemas contract the shipped
    // service (AfwServer) uses; the daemon mounts the real family into it.
    let mounted: SupervisorMcpRegistration | undefined;
    const mountPoint = createSupervisorMcpMountPoint((reg) => { mounted = reg; });

    const daemon = await createWorkflowDaemon({
      workRoot: freshWorkRoot("detached-family"),
      projectPolicy: WRITE,
      gitRunner: new RecordingGitRunner("c".repeat(40)),
      mountPoint,
    });
    daemons.push(daemon);

    // The family mounted whole and validated: exactly the five always-on tools plus
    // the DISTINCT child-creation endpoint.
    expect(mounted).toBeDefined();
    expect(Object.keys(mounted!.handlers).sort()).toEqual(
      ["workflow_guide", "workflow_result", "workflow_run", "workflow_status", "workflow_stop"],
    );
    expect(mounted!.childRunCreation).toBeDefined();
    expect(mounted!.childRunCreation.creationScope).toBe("child");
    expect(mounted!.handlers.workflow_run.creationScope).toBe("top-level");
    // The daemon's returned family is the same validated registration.
    expect(Object.keys(daemon.family.handlers).sort()).toEqual(
      ["workflow_guide", "workflow_result", "workflow_run", "workflow_status", "workflow_stop"],
    );
  });

  test("the test driver is reachable only through trusted service configuration, never a client request on the production set", async () => {
    // A production daemon registers ONLY the eight production drivers — the `fake`
    // test driver is absent, so a client cannot steer a public run onto it.
    const daemon = await createWorkflowDaemon({
      workRoot: freshWorkRoot("detached-prod"),
      projectPolicy: WRITE,
      gitRunner: new RecordingGitRunner("c".repeat(40)),
      hostIntegrations: { [HOST_EVIDENCE]: WRITE },
    });
    daemons.push(daemon);

    expect(daemon.driverIds).not.toContain("fake"); // the test driver is not in the production set
    expect(daemon.driverIds.length).toBe(8);

    // A client request that selects the `fake` test driver on the production set is
    // refused fail-closed at creation — the test driver is reachable only through
    // trusted service configuration, never a client request on the production set.
    let code: string | undefined;
    try {
      await libraryRun("async function run(){ return await agent('p'); }", {
        open: (opts) => daemon.openControlClient({ ...opts, hostEvidence: HOST_EVIDENCE }),
        params: { scriptId: "forbidden", driverId: "fake" },
        presentation: { hostEvidence: HOST_EVIDENCE },
      });
    } catch (err) {
      code = (err as { envelope?: { code?: string } }).envelope?.code;
    }
    expect(code).toBe("unknown-driver");
  });
});
