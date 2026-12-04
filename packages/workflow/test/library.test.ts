// W4-LIB — the library handle over authenticated IPC (spec section 8.4).
//
// The library is a detachable-supervisor IPC client, not an in-process
// supervisor. These suites drive it against a detached-supervisor stand-in (an
// isolated in-process authenticated channel fronting a recording driver whose
// dispatch is held) and against small fake transports that isolate the creation
// guards. Everything is offline and deterministic.
//
// Each test feeds the exact triggering input and fails on the wrong behaviour,
// including the two Phase-0 regressions the spec calls out: an empty run id
// until settlement, and a `stop()` that blocked until completion.

import { afterEach, describe, expect, test } from "bun:test";
import { IPC_PROTOCOL, isRunId } from "@afw/schemas";
import type { ProgressCard } from "@afw/schemas";
import { run, WorkflowRuntime } from "../src/library.ts";
import type { OpenControlClient } from "../src/library.ts";
import type {
  IpcNotification, IpcPresentation, IpcReply, IpcRequest, PrivateControlChannel, RunHandoff,
} from "../src/contracts/ipc.ts";
import { progressCard, startDetachedSupervisor } from "./support/detached-supervisor.ts";
import type { DetachedSupervisorFixture } from "./support/detached-supervisor.ts";

// The default-budget sweep: a test or hook whose slowest plain duration (three runs on Windows, one on WSL2)
// was 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit
// budget of at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

const cleanups: Array<() => Promise<void> | void> = [];
// Hook budget: it closes every detached supervisor the test opened; the file's setup and hooks together took at most 39 ms plain on Windows and 4 ms on WSL2.
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}, BUDGET_30_S);
function track(fixture: DetachedSupervisorFixture): DetachedSupervisorFixture {
  cleanups.push(() => fixture.close());
  return fixture;
}

function statusRequest(id: string, runId: string): IpcRequest {
  return { protocol: IPC_PROTOCOL, id, op: "status", params: { runId } };
}

describe("the library handle over authenticated IPC (spec 8.4)", () => {
  test("returns a nonempty run id as soon as creation is acknowledged, before the run settles", async () => {
    const fixture = track(startDetachedSupervisor());
    const handle = await run("workflow()", { open: fixture.open });

    // The id is present immediately — the Phase-0 library returned "" here until
    // the run settled, so an empty id (isRunId false) fails this test.
    expect(isRunId(handle.runId)).toBe(true);
    expect(handle.runId.length).toBeGreaterThan(0);

    // And creation returned without waiting for completion: the run is still held.
    const race = await Promise.race([
      handle.promise.then(() => "settled" as const),
      Promise.resolve("pending" as const),
    ]);
    expect(race).toBe("pending");

    fixture.release(handle.runId, { lifecycle: "completed" });
    expect(await handle.promise).toEqual({ lifecycle: "completed" });
  });

  test("relays runtime progress on events and resolves the promise to the terminal result", async () => {
    const fixture = track(startDetachedSupervisor());
    const handle = await run("workflow()", { open: fixture.open });

    const seen: ProgressCard[] = [];
    handle.events.on("progress", (card: ProgressCard) => { seen.push(card); });
    let settledWith: unknown;
    handle.events.on("settled", (result: unknown) => { settledWith = result; });

    await fixture.waitForWaiter(handle.runId);
    await fixture.emitProgress(handle.runId, progressCard(handle.runId, 2));
    await fixture.emitProgress(handle.runId, progressCard(handle.runId, 1));

    // The exact cards the runtime rendered, in order; no relay would leave this empty.
    expect(seen).toEqual([progressCard(handle.runId, 2), progressCard(handle.runId, 1)]);

    const terminal = { lifecycle: "completed", summary: "done" };
    fixture.release(handle.runId, terminal);
    expect(await handle.promise).toEqual(terminal);
    expect(settledWith).toEqual(terminal);
  });

  test("stop requests cancellation while the promise is pending and does not wait for completion", async () => {
    const fixture = track(startDetachedSupervisor());
    const handle = await run("workflow()", { open: fixture.open });

    let settled = false;
    // Accessing promise starts the waiting result; the dispatch is still held.
    void handle.promise.then(() => { settled = true; }, () => { settled = true; });

    // In the Phase-0 library stop() awaited completion, so this await would hang
    // against a held dispatch (the run never completes on its own here).
    const stopReply = await handle.stop();
    expect(stopReply).toEqual({ stopped: true });
    expect(fixture.stops).toContain(handle.runId);
    expect(settled).toBe(false); // cancellation was requested, not awaited

    fixture.release(handle.runId, { lifecycle: "cancelled" });
    expect(await handle.promise).toEqual({ lifecycle: "cancelled" });
    expect(settled).toBe(true);
  });

  test("the run capability never appears on the public wire", async () => {
    const fixture = track(startDetachedSupervisor());
    const handle = await run("workflow()", { open: fixture.open });
    const capability = fixture.capabilityOf(handle.runId);

    // A real captured secret, so the absence assertion below is meaningful.
    expect(capability).toMatch(/^[0-9a-f]{64}$/);

    handle.events.on("progress", () => {});
    await fixture.waitForWaiter(handle.runId);
    await fixture.emitProgress(handle.runId);
    await handle.stop();
    fixture.release(handle.runId, { lifecycle: "completed" });
    await handle.promise;

    // Across every request, reply and progress frame observed on the channel.
    expect(fixture.publicWireText()).not.toContain(capability!);
  });

  test("handoff transfers the pair on a private pipe; a fresh second client drives the run with it alone", async () => {
    const fixture = track(startDetachedSupervisor());
    const handle = await run("workflow()", { open: fixture.open });
    const runId = handle.runId;

    // Transfer the (id, capability) pair onto the caller's designated private pipe.
    let transferred: RunHandoff | undefined;
    const pipe: PrivateControlChannel = { deliver: async (pair) => { transferred = pair; } };
    await handle.handoff(pipe);
    expect(transferred).toEqual({ runId, runCapability: fixture.capabilityOf(runId)! });

    // The creator disconnects; the run outlives it.
    await handle.close();

    const second = fixture.server.openClient();
    await second.connect();
    cleanups.push(() => second.close());
    const authority: IpcPresentation = { runCapability: transferred!.runCapability };

    // With the transferred authority alone, the second client reads the still-running card.
    const card = await second.request(statusRequest("o1", runId), authority);
    expect(card).toMatchObject({ ok: true, result: { runId, lifecycle: "running" } });

    // The run id alone is never authority.
    const idOnly = await second.request(statusRequest("o2", runId), {});
    expect(idOnly).toMatchObject({ ok: false, error: { code: "unauthorized" } });

    // Another run's capability does not authorize this run.
    const other = await run("workflow()", { open: fixture.open });
    cleanups.push(() => other.close());
    const foreign = await second.request(statusRequest("o3", runId), { runCapability: fixture.capabilityOf(other.runId)! });
    expect(foreign).toMatchObject({ ok: false, error: { code: "unauthorized" } });

    // It receives progress on a waiting result, stops the run and reads the terminal outcome.
    const seen: ProgressCard[] = [];
    const nextWaiter = fixture.waitForNextWaiter(runId);
    const waiting = second.request(
      { protocol: IPC_PROTOCOL, id: "o4", op: "result", params: { runId, wait: true } },
      authority,
      (note: IpcNotification) => { seen.push(note.card); },
    );
    await nextWaiter;
    await fixture.emitProgress(runId, progressCard(runId, 3));
    const stopReply = await second.request(
      { protocol: IPC_PROTOCOL, id: "o5", op: "stop", params: { runId } }, authority);
    expect(stopReply).toMatchObject({ ok: true, result: { stopped: true } });
    expect(fixture.stops).toContain(runId);

    fixture.release(runId, { lifecycle: "cancelled" });
    const terminal = await waiting;
    expect(terminal).toMatchObject({ ok: true, result: { lifecycle: "cancelled" } });
    expect(seen).toEqual([progressCard(runId, 3)]);
  });

  test("WorkflowRuntime starts runs through its injected opener", async () => {
    const fixture = track(startDetachedSupervisor());
    const runtime = new WorkflowRuntime({ open: fixture.open });
    const handle = await runtime.run("workflow()");
    expect(isRunId(handle.runId)).toBe(true);
    fixture.release(handle.runId, { lifecycle: "completed" });
    expect(await handle.promise).toEqual({ lifecycle: "completed" });
  });
});

describe("the library fails closed on creation (spec 8.4/8.1)", () => {
  /** A fake control client with full control over the creation reply and the private handoff. */
  function fakeOpen(behaviour: {
    runReply: (id: string, deliver: (pair: RunHandoff) => Promise<void>) => Promise<IpcReply>;
    onClose?: () => void;
  }): OpenControlClient {
    return ({ privateDescriptor }) => ({
      async connect() {},
      async request(message: IpcRequest, _presentation: IpcPresentation): Promise<IpcReply> {
        if (message.op === "run") return behaviour.runReply(message.id, privateDescriptor);
        return { protocol: IPC_PROTOCOL, id: message.id, ok: true, result: { ok: true } };
      },
      async close() { behaviour.onClose?.(); },
    });
  }

  test("a refused creation rejects and closes the client; no handle escapes", async () => {
    let closed = false;
    const open = fakeOpen({
      onClose: () => { closed = true; },
      runReply: async (id) => ({
        protocol: IPC_PROTOCOL, id, ok: false,
        error: { code: "grant-evidence-missing", message: "no host evidence", remediation: "attest a host integration", retriable: false },
      }),
    });
    await expect(run("workflow()", { open })).rejects.toThrow("grant-evidence-missing");
    expect(closed).toBe(true);
  });

  test("an acknowledgement without the private handoff rejects fail-closed (id alone is not authority)", async () => {
    let closed = false;
    const open = fakeOpen({
      onClose: () => { closed = true; },
      // Acknowledges a real run id but never delivers the capability on the private descriptor.
      runReply: async (id) => ({ protocol: IPC_PROTOCOL, id, ok: true, result: { runId: "run-abc" } }),
    });
    await expect(run("workflow()", { open })).rejects.toThrow("private creation handoff");
    expect(closed).toBe(true);
  });

  test("an acknowledgement without a valid run id rejects", async () => {
    let closed = false;
    const open = fakeOpen({
      onClose: () => { closed = true; },
      runReply: async (id, deliver) => {
        await deliver({ runId: "run-xyz", runCapability: "deadbeef" });
        return { protocol: IPC_PROTOCOL, id, ok: true, result: {} };
      },
    });
    await expect(run("workflow()", { open })).rejects.toThrow("run id");
    expect(closed).toBe(true);
  });

  test("the host cannot deliver private authority: creation is refused before dispatch", async () => {
    const fixture = track(startDetachedSupervisor());
    // An opener that drops the private descriptor models a host unable to deliver
    // private authority; the receiver refuses the creating request before dispatch.
    const openWithoutDescriptor: OpenControlClient = () => fixture.server.openClient();
    await expect(run("workflow()", { open: openWithoutDescriptor }))
      .rejects.toThrow("private-handoff-unavailable");
    expect(fixture.created).toBe(0); // nothing was created
  });
});
