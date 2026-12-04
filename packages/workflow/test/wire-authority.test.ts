// The three supervisor authority gaps the GATE-1 fidelity pass routed to the supervisor
// owner (plan phase-1-wave-6-7 section 1.1 item 9, P0):
//   (a) a narrowed same-run resume REVOKES the previous execution's child credentials;
//   (b) the MCP `workflow_result` / `workflow_status` handlers pass the connection's LIVE
//       reader grant, so a narrowed MCP reader is never served the broad value;
//   (c) credential-created children JOIN the parent's run tree (tree id, scheduler, tree
//       cap and abort) instead of getting their own pool, cap and abort.
// Each test feeds the exact triggering input and fails on the pre-fix behaviour.

import { describe, expect, test } from "bun:test";
import { fakeTemplate } from "../src/capability.ts";
import { createSupervisorMcpFamily } from "../src/supervisor/mcp-handlers.ts";
import { RecordingGitRunner } from "./support/git-runner.ts";
import { freshWorkRoot } from "./helpers.ts";
import {
  Supervisor,
  type AgentDriver,
  type CancelResult,
  type DispatchRequest,
  type DriverContext,
  type Grant,
  type Settlement,
} from "../src/index.ts";
import type { CapabilityRecord } from "@afw/schemas";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

const BROAD: Grant = { level: "workspace-write", tools: { allow: ["inspect"], deny: [] }, network: "broker-only" };
const NARROW: Grant = { level: "workspace-write", tools: { allow: [], deny: [] }, network: "broker-only" };
const ONE_CALL = "async function run(){ return await agent('work'); }";

/** An in-process driver that HOLDS every prompt starting with `hold` until released or cancelled. */
class HoldDriver implements AgentDriver {
  readonly id = "fake";
  readonly version = "0.0.0";
  readonly launch = "in-process" as const;
  readonly seen: string[] = [];
  readonly cancelled: string[] = [];
  private readonly waiters = new Map<string, () => void>();
  async capability(ctx: DriverContext): Promise<CapabilityRecord> { return fakeTemplate(ctx.hostOS, ctx.model); }
  async dispatch(req: DispatchRequest): Promise<Settlement> {
    this.seen.push(req.prompt);
    if (req.prompt.startsWith("hold")) await new Promise<void>((resolve) => this.waiters.set(req.opId, resolve));
    return { opId: req.opId, outcome: "value", value: req.prompt, usage: {}, sideEffect: "none", outputSource: "text", raw: {} };
  }
  holding(): number { return this.waiters.size; }
  release(): void {
    for (const resolve of this.waiters.values()) resolve();
    this.waiters.clear();
  }
  async cancel(opId: string): Promise<CancelResult> {
    this.cancelled.push(opId);
    this.waiters.get(opId)?.();
    this.waiters.delete(opId);
    return { opId, cancelled: "confirmed" };
  }
}

function supervisorWith(label: string, driver: AgentDriver, maxConcurrency?: number): Supervisor {
  return new Supervisor({
    workRoot: freshWorkRoot(label), drivers: { fake: driver }, gitRunner: new RecordingGitRunner("c".repeat(40)),
    hostOS: process.platform === "win32" ? "windows" : "linux",
    ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
  });
}

async function until(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out waiting for " + label);
}

describe("P0 (a): a narrowed same-run resume revokes the previous execution's child credentials", () => {
  test("the broad credential minted before the resume can no longer create a child requesting the removed tool", async () => {
    const driver = new HoldDriver();
    const supervisor = supervisorWith("p0a-revoke", driver, 4);
    // The run's one call is HELD in each execution, so the narrowed execution is LIVE while
    // its credential is presented (a credential creates a child only while its parent runs).
    const held = "async function run(){ return await agent('hold-work'); }";
    const origin = supervisor.run({ script: held, scriptId: "p0a", args: null, driverId: "fake", callerGrant: BROAD }, BROAD);
    await until(() => driver.holding() === 1, "the original held dispatch");
    driver.release();
    const run = await origin;
    expect(run.status).toBe("completed");
    const broad = supervisor.childCredentialOf(run.runId)!;
    expect(broad.ceiling.tools.allow).toEqual(["inspect"]);

    const resuming = supervisor.resume(run.runId, run.capabilityToken, BROAD, { readerGrant: NARROW });
    await until(() => driver.holding() === 1, "the narrowed resume's held re-dispatch");
    const narrowed = supervisor.childCredentialOf(run.runId)!;
    expect(narrowed.token).not.toBe(broad.token);
    expect(narrowed.ceiling.tools.allow).toEqual([]);

    const child = { script: ONE_CALL, scriptId: "p0a-child", args: null, driverId: "fake", requestedGrant: BROAD };
    const before = driver.seen.length;
    // The superseded broad credential is refused outright (it is no longer registered).
    await expect(supervisor.createChildRun(broad.token, child, BROAD)).rejects.toMatchObject({ envelope: { code: "no-child-credential" } });
    expect(supervisor.credentialRegistry().verifyChildCredential(broad.token)).toBeUndefined();
    // The narrowed execution's credential refuses the removed tool (never a broader child).
    await expect(supervisor.createChildRun(narrowed.token, child, BROAD)).rejects.toMatchObject({ envelope: { code: "ceiling-raise-rejected" } });
    expect(driver.seen.length).toBe(before); // zero child dispatches
    // The narrowed credential still admits a child within its ceiling.
    const admitted = await supervisor.createChildRun(narrowed.token, { ...child, requestedGrant: NARROW }, BROAD);
    expect(admitted.status).toBe("completed");
    driver.release();
    expect((await resuming).status).toBe("completed");
  });

  test("a refused (locked) resume revokes nothing: the live execution keeps its credential", async () => {
    const driver = new HoldDriver();
    const supervisor = supervisorWith("p0a-locked", driver);
    let capability = "";
    const created = await supervisor.createDetachedRun({ script: "async function run(){ return await agent('hold-a'); }",
      scriptId: "p0a-l", args: null, driverId: "fake" }, BROAD,
      { ceiling: BROAD, deliver: async (p) => { capability = p.runCapability; } });
    await until(() => driver.holding() === 1, "the held dispatch");
    const live = supervisor.childCredentialOf(created.runId)!;
    // A resume racing the LIVE owner is refused under the run lock, before any revocation.
    await expect(supervisor.resume(created.runId, capability, BROAD, { readerGrant: NARROW }))
      .rejects.toMatchObject({ envelope: { code: "run-locked" } });
    expect(supervisor.credentialRegistry().verifyChildCredential(live.token)).toBeDefined();
    driver.release();
    expect((await created.completion).status).toBe("completed");
  });
});

describe("P0 (b): the MCP family passes the connection's LIVE reader grant", () => {
  async function createdRun(family: ReturnType<typeof createSupervisorMcpFamily>, script = ONE_CALL) {
    let handoff: { runId: string; runCapability: string } | undefined;
    const res = await family.handlers.workflow_run.invoke({
      name: "workflow_run", args: { script, scriptId: "p0b", driverId: "fake" },
      creation: { scope: "top-level", grant: BROAD as never, privateReply: { deliver: async (p) => { handoff = p; } } },
    });
    expect(res.outcome.kind).toBe("evidence");
    return handoff!;
  }
  const code = (r: { outcome: { kind: string; error?: { code?: string } } }) => r.outcome.kind === "failure" ? r.outcome.error?.code : undefined;

  test("a narrowed MCP reader is refused the broad value at workflow_result and workflow_status; a missing grant fails closed", async () => {
    const driver = new HoldDriver();
    const supervisor = supervisorWith("p0b-mcp", driver);
    let current: Grant | undefined = BROAD;
    const family = createSupervisorMcpFamily(supervisor, BROAD, { readerGrant: () => current });
    const { runId, runCapability } = await createdRun(family);
    const read = (wait: boolean) => family.handlers.workflow_result.invoke({
      name: "workflow_result", args: { runId, wait }, callerEvidence: runCapability, ...(wait ? { onProgress: () => {} } : {}) });
    const status = () => family.handlers.workflow_status.invoke({ name: "workflow_status", args: { runId }, callerEvidence: runCapability });

    const served = await read(true);
    expect(served.outcome.kind).toBe("evidence");
    expect((served.outcome as { value: { value?: unknown } }).value.value).toBe("work");
    expect((await status()).outcome.kind).toBe("evidence");

    current = NARROW;
    const refused = await read(false);
    expect(code(refused)).toBe("reader-grant-insufficient");
    expect(JSON.stringify(refused.outcome)).not.toContain("\"work\"");
    expect(code(await status())).toBe("reader-grant-insufficient");

    current = undefined; // a connection with no live grant fails CLOSED to read-only
    expect(code(await read(false))).toBe("reader-grant-insufficient");
    expect(code(await status())).toBe("reader-grant-insufficient");

    current = BROAD;
    expect((await read(false)).outcome.kind).toBe("evidence");
  });

  test("the grant is re-read LIVE: a reader narrowed while waiting is refused at completion", async () => {
    const driver = new HoldDriver();
    const supervisor = supervisorWith("p0b-live", driver);
    let current: Grant = BROAD;
    const family = createSupervisorMcpFamily(supervisor, BROAD, { readerGrant: () => current });
    const { runId, runCapability } = await createdRun(family, "async function run(){ return await agent('hold-b'); }");
    await until(() => driver.holding() === 1, "the held dispatch");
    const waiting = family.handlers.workflow_result.invoke({
      name: "workflow_result", args: { runId, wait: true }, callerEvidence: runCapability, onProgress: () => {} });
    await new Promise((resolve) => setTimeout(resolve, 20));
    current = NARROW;
    driver.release();
    expect(code(await waiting)).toBe("reader-grant-insufficient");
  });
});

describe("P0 (c): credential-created children join the parent's run tree", () => {
  // Plain: 165 / 160 / 128 ms on Windows, 94 ms on WSL2; waits on a timer.
  test("a credential child queues in the parent's pool and is aborted by stopping the parent", async () => {
    const driver = new HoldDriver();
    const supervisor = supervisorWith("p0c-tree", driver, 1);
    let parentCapability = "";
    const parent = await supervisor.createDetachedRun({ script: "async function run(){ return await agent('hold-parent'); }",
      scriptId: "p0c", args: null, driverId: "fake" }, BROAD,
      { ceiling: BROAD, deliver: async (p) => { parentCapability = p.runCapability; } });
    await until(() => driver.holding() === 1, "the parent's held dispatch");
    const credential = supervisor.childCredentialOf(parent.runId)!;

    const child = await supervisor.createDetachedChild(credential.token,
      { script: "async function run(){ return await agent('child-work'); }", scriptId: "p0c-child", args: null, driverId: "fake" },
      BROAD, async () => {});
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The parent holds the tree's ONLY slot: the child is queued in the SAME pool, not dispatched.
    expect(driver.seen).not.toContain("child-work");

    // Stopping the parent aborts the whole tree, the child included: it never dispatches.
    const stopped = await supervisor.stop(parent.runId, parentCapability);
    expect(stopped.stopped).toBe(true);
    const childResult = await child.completion.catch((error: unknown) => ({ status: "refused", error }));
    expect(childResult.status).not.toBe("completed");
    expect(driver.seen).not.toContain("child-work");
    await parent.completion.catch(() => undefined);
  }, BUDGET_30_S);

  test("a credential child's tree is the parent's even when the request names another tree", async () => {
    const driver = new HoldDriver();
    const supervisor = supervisorWith("p0c-override", driver, 2);
    // The parent EXECUTES (its call is held) while the child is created.
    const parentRunId = "run-p0c-override-parent";
    const parentRun = supervisor.run({ script: "async function run(){ return await agent('hold-parent'); }", scriptId: "p0c-o", args: null,
      driverId: "fake", callerGrant: BROAD, runId: parentRunId }, BROAD);
    await until(() => driver.holding() === 1, "the parent's held dispatch");
    const parent = { runId: parentRunId };
    const credential = supervisor.childCredentialOf(parent.runId)!;
    const child = await supervisor.createChildRun(credential.token,
      { script: ONE_CALL, scriptId: "p0c-o-child", args: null, driverId: "fake", treeId: "attacker-tree" }, BROAD);
    expect(child.status).toBe("completed");
    driver.release();
    expect((await parentRun).status).toBe("completed");
    // The child joined the PARENT's tree: stopping the child's tree id is the parent's tree.
    const childState = (supervisor as unknown as { runs: Map<string, { treeId: string }> }).runs.get(child.runId)!;
    const parentState = (supervisor as unknown as { runs: Map<string, { treeId: string }> }).runs.get(parent.runId)!;
    expect(childState.treeId).toBe(parentState.treeId);
    expect(childState.treeId).not.toBe("attacker-tree");
  });
});
