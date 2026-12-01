// The supervisor MCP handlers (spec section 9.4): the workflow_run / workflow_status
// pair mounted through the registration contract published by @afw/schemas. The
// MCP route reaches the same supervisor with the same authority checks as the CLI
// route — a child run via workflow_run requires the parent-bound child credential,
// and workflow_status requires the run capability.

import { describe, expect, test } from "bun:test";
import { validate } from "@afw/schemas";
import type { Grant } from "@afw/schemas";
import { makeHarness, workspaceWriteGrant, readOnlyGrant } from "./helpers.ts";
import { createSupervisorRegistration } from "../src/index.ts";
import { FakeDriver } from "../src/drivers/fake.ts";
import { createSupervisorMcpFamily, workflowGuideBytes, WORKFLOW_GUIDE_TOPICS } from "../src/supervisor/mcp-handlers.ts";

const WRITE = workspaceWriteGrant() as unknown as Grant;

describe("supervisor MCP handlers", () => {
  test("the registration carries exactly workflow_run and workflow_status", () => {
    const harness = makeHarness("mcp-reg");
    const reg = createSupervisorRegistration(harness.supervisor, workspaceWriteGrant());
    expect(Object.keys(reg.handlers).sort()).toEqual(["workflow_run", "workflow_status"]);
    expect(reg.handlers.workflow_run.name).toBe("workflow_run");
    expect(reg.handlers.workflow_status.name).toBe("workflow_status");
    expect(reg.handlers.workflow_run.description.length).toBeGreaterThan(0);
  });

  test("workflow_run rejects a child request with no credential (fail closed)", async () => {
    const harness = makeHarness("mcp-nocred");
    const reg = createSupervisorRegistration(harness.supervisor, workspaceWriteGrant());
    const result = await reg.handlers.workflow_run.invoke({
      name: "workflow_run",
      args: { script: "async function run(){ return 1; }", scriptId: "c", driverId: "fake" },
      // no callerEvidence
    });
    expect(result.outcome.kind).toBe("failure");
    expect(validate("outcome", result.outcome).ok).toBe(true);
  });

  test("workflow_run rejects a credential-backed request that would raise the ceiling", async () => {
    const harness = makeHarness("mcp-raise");
    const parent = await harness.supervisor.run(
      { script: "async function run(){ return 1; }", scriptId: "p", args: null, driverId: "fake", callerGrant: readOnlyGrant(), requestedGrant: readOnlyGrant() },
      workspaceWriteGrant(),
    );
    const cred = harness.supervisor.issueChildCredential(parent.runId, parent.capabilityToken);
    const reg = createSupervisorRegistration(harness.supervisor, workspaceWriteGrant());
    const result = await reg.handlers.workflow_run.invoke({
      name: "workflow_run",
      args: {
        script: "async function run(){ return 1; }",
        scriptId: "child",
        driverId: "fake",
        requestedGrant: workspaceWriteGrant(),
      },
      callerEvidence: cred.token,
    });
    expect(result.outcome.kind).toBe("failure");
  });

  test("workflow_run accepts a valid, narrowing child credential and starts the child", async () => {
    // The parent EXECUTES (its one call is held in flight) while the child is created: a
    // credential creates a child only while its parent runs (the active-parent decision).
    let releaseParent!: () => void;
    const held = new Promise<void>((resolve) => { releaseParent = resolve; });
    let parentDispatched!: () => void;
    const dispatched = new Promise<void>((resolve) => { parentDispatched = resolve; });
    const fake = new FakeDriver();
    const holding = Object.assign(Object.create(fake) as FakeDriver, {
      id: "hold", async dispatch(req: Parameters<FakeDriver["dispatch"]>[0]) { parentDispatched(); await held; return fake.dispatch(req); },
    });
    const harness = makeHarness("mcp-child", {}, { drivers: { fake, hold: holding } });
    let handoff: { runId: string; runCapability: string } | undefined;
    const created = await harness.supervisor.createDetachedRun(
      { script: "async function run(){ return await agent('p'); }", scriptId: "p", args: null, driverId: "hold" },
      workspaceWriteGrant(), { ceiling: workspaceWriteGrant(), deliver: async (pair) => { handoff = pair; } });
    await dispatched;
    const cred = harness.supervisor.issueChildCredential(handoff!.runId, handoff!.runCapability);
    const reg = createSupervisorRegistration(harness.supervisor, workspaceWriteGrant());
    const createChild = (scriptId: string) => reg.handlers.workflow_run.invoke({
      name: "workflow_run",
      args: { script: "async function run(){ return await agent('x'); }", scriptId, driverId: "fake" },
      callerEvidence: cred.token,
    });
    const result = await createChild("child");
    expect(result.outcome.kind).toBe("evidence");
    expect(validate("outcome", result.outcome).ok).toBe(true);
    // Once the parent execution has ENDED, the same credential creates nothing (typed refusal).
    releaseParent();
    expect((await created.completion).status).toBe("completed");
    const refused = await createChild("late-child");
    expect(refused.outcome.kind).toBe("failure");
    expect(JSON.stringify(refused.outcome)).toContain("parent-not-active");
  });

  test("workflow_status requires the run capability and returns the progress card", async () => {
    const harness = makeHarness("mcp-status");
    const run = await harness.supervisor.run(
      { script: "async function run(){ return 1; }", scriptId: "demo", args: null, driverId: "fake", callerGrant: workspaceWriteGrant() },
      workspaceWriteGrant(),
    );
    const reg = createSupervisorRegistration(harness.supervisor, workspaceWriteGrant());

    const refused = await reg.handlers.workflow_status.invoke({
      name: "workflow_status",
      args: { runId: run.runId },
      // no callerEvidence
    });
    expect(refused.outcome.kind).toBe("failure");

    const ok = await reg.handlers.workflow_status.invoke({
      name: "workflow_status",
      args: { runId: run.runId },
      callerEvidence: run.capabilityToken,
    });
    expect(ok.outcome.kind).toBe("evidence");
    expect(validate("outcome", ok.outcome).ok).toBe(true);
  });
});

describe("the full workflow family (spec 8.3)", () => {
  test("the family mounts exactly the five tools plus a DISTINCT child-creation handler", () => {
    const harness = makeHarness("fam-shape");
    const family = createSupervisorMcpFamily(harness.supervisor, workspaceWriteGrant());
    expect(Object.keys(family.handlers).sort()).toEqual(
      ["workflow_guide", "workflow_result", "workflow_run", "workflow_status", "workflow_stop"]);
    // workflow_run is the TOP-LEVEL path; childRunCreation is the distinct child path.
    expect(family.handlers.workflow_run.creationScope).toBe("top-level");
    expect(family.childRunCreation.creationScope).toBe("child");
    expect(family.childRunCreation.invoke).not.toBe(family.handlers.workflow_run.invoke);
    // Only workflow_result emits progress notifications.
    expect(family.handlers.workflow_result.emitsProgress).toBe(true);
    expect(family.handlers.workflow_run.emitsProgress ?? false).toBe(false);
  });

  test("workflow_guide honors its topic from the installed catalog (two distinct selections + unknown refused)", async () => {
    const harness = makeHarness("fam-guide");
    const family = createSupervisorMcpFamily(harness.supervisor, workspaceWriteGrant());
    const guideFor = async (args: Record<string, unknown>) =>
      family.handlers.workflow_guide.invoke({ name: "workflow_guide", args });

    // Two DISTINCT topic selections return the independently-resolved catalog bytes
    // (not a single fixed note), proving the handler honors its topic.
    expect(WORKFLOW_GUIDE_TOPICS).toContain("creation");
    expect(WORKFLOW_GUIDE_TOPICS).toContain("decisions");
    const creation = await guideFor({ topic: "creation" });
    const decisions = await guideFor({ topic: "decisions" });
    const guideValue = (r: typeof creation) => (r.outcome.kind === "evidence" ? (r.outcome.value as { guide: string }).guide : "");
    expect(guideValue(creation)).toBe(workflowGuideBytes("creation")!);
    expect(guideValue(decisions)).toBe(workflowGuideBytes("decisions")!);
    expect(guideValue(creation)).not.toBe(guideValue(decisions)); // the topic actually selects

    // An absent topic selects the default; the digest the handler binds matches the value.
    const dflt = await guideFor({});
    expect(guideValue(dflt)).toBe(workflowGuideBytes(undefined)!);

    // An UNKNOWN topic is refused fail-closed (never silently a fixed note).
    const unknown = await guideFor({ topic: "no-such-topic" });
    expect(unknown.outcome.kind).toBe("failure");
  });

  test("workflow_run (top-level) delivers the capability privately and returns only the run id", async () => {
    const harness = makeHarness("fam-run");
    const family = createSupervisorMcpFamily(harness.supervisor, workspaceWriteGrant());
    let handoff: { runId: string; runCapability: string } | undefined;
    const res = await family.handlers.workflow_run.invoke({
      name: "workflow_run",
      args: { script: "async function run(){ return 1; }", scriptId: "top", driverId: "fake" },
      creation: { scope: "top-level", grant: WRITE, privateReply: { deliver: async (p) => { handoff = p; } } },
    });
    expect(res.outcome.kind).toBe("evidence");
    expect(validate("outcome", res.outcome).ok).toBe(true);
    const value = res.outcome.kind === "evidence" ? res.outcome.value as { runId?: string } : {};
    expect(typeof value.runId).toBe("string");
    // Only the run id reaches model-visible content; the capability went to the private channel.
    expect(Object.keys(value)).toEqual(["runId"]);
    expect(handoff?.runId).toBe(value.runId);
    expect(typeof handoff?.runCapability).toBe("string");
    expect(JSON.stringify(res.outcome)).not.toContain(handoff!.runCapability);
  });

  test("workflow_result { wait } streams a progress notification then returns the final result", async () => {
    const harness = makeHarness("fam-result");
    const family = createSupervisorMcpFamily(harness.supervisor, workspaceWriteGrant());
    let handoff: { runId: string; runCapability: string } | undefined;
    await family.handlers.workflow_run.invoke({
      name: "workflow_run",
      args: { script: "async function run(){ return { ok: true }; }", scriptId: "r", driverId: "fake" },
      creation: { scope: "top-level", grant: WRITE, privateReply: { deliver: async (p) => { handoff = p; } } },
    });
    const notes: unknown[] = [];
    // A mount that supplies no live reader grant reads with the read-only default, which
    // does not cover the workspace-write producer: the result is REFUSED (review B2).
    const sessionless = await family.handlers.workflow_result.invoke({
      name: "workflow_result", args: { runId: handoff!.runId, wait: true }, callerEvidence: handoff!.runCapability,
      onProgress: (note) => notes.push(note),
    });
    expect(sessionless.outcome.kind).toBe("failure");
    expect(JSON.stringify(sessionless.outcome)).toContain("reader-grant-insufficient");
    expect(JSON.stringify(sessionless.outcome)).not.toContain("\"ok\":true");
    notes.length = 0;
    // The authenticated mount's live reader grant (the contract's `readerGrant`, re-read on
    // every delivery) covers the producer: the result streams progress then the value.
    const res = await family.handlers.workflow_result.invoke({
      name: "workflow_result",
      args: { runId: handoff!.runId, wait: true },
      callerEvidence: handoff!.runCapability,
      readerGrant: () => WRITE,
      onProgress: (note) => notes.push(note),
    });
    expect(res.outcome.kind).toBe("evidence");
    expect(notes.length).toBeGreaterThan(0); // progress streamed before the result
    const value = res.outcome.kind === "evidence" ? res.outcome.value as { status?: string; value?: unknown } : {};
    expect(value.status).toBe("completed");
    expect(value.value).toEqual({ ok: true });
  });

  test("workflow_status and workflow_stop require the run capability (no evidence → refused)", async () => {
    const harness = makeHarness("fam-auth");
    // The trusted composition binds the connection's live reader grant (it covers the
    // workspace-write producer); the default mount below binds none.
    const family = createSupervisorMcpFamily(harness.supervisor, workspaceWriteGrant(), { readerGrant: () => workspaceWriteGrant() });
    const defaultMount = createSupervisorMcpFamily(harness.supervisor, workspaceWriteGrant());
    let handoff: { runId: string; runCapability: string } | undefined;
    await family.handlers.workflow_run.invoke({
      name: "workflow_run",
      args: { script: "async function run(){ return 1; }", scriptId: "a", driverId: "fake" },
      creation: { scope: "top-level", grant: WRITE, privateReply: { deliver: async (p) => { handoff = p; } } },
    });
    // No caller evidence: refused (the run id alone is not authority).
    const refused = await family.handlers.workflow_status.invoke({ name: "workflow_status", args: { runId: handoff!.runId } });
    expect(refused.outcome.kind).toBe("failure");
    // The capability with NO live reader grant (a default mount): the read-only default does
    // not cover the producer, so status is REFUSED (review B2).
    const uncovered = await defaultMount.handlers.workflow_status.invoke({
      name: "workflow_status", args: { runId: handoff!.runId }, callerEvidence: handoff!.runCapability });
    expect(uncovered.outcome.kind).toBe("failure");
    expect(JSON.stringify(uncovered.outcome)).toContain("reader-grant-insufficient");
    // A narrowed connection grant on the request is intersected with the composition's: refused too.
    const narrowed = await family.handlers.workflow_status.invoke({
      name: "workflow_status", args: { runId: handoff!.runId }, callerEvidence: handoff!.runCapability,
      readerGrant: () => readOnlyGrant() });
    expect(narrowed.outcome.kind).toBe("failure");
    // With the transferred capability and a covering live reader grant: allowed.
    const ok = await family.handlers.workflow_status.invoke({
      name: "workflow_status", args: { runId: handoff!.runId }, callerEvidence: handoff!.runCapability });
    expect(ok.outcome.kind).toBe("evidence");
    const stop = await family.handlers.workflow_stop.invoke({
      name: "workflow_stop", args: { runId: handoff!.runId }, callerEvidence: handoff!.runCapability });
    expect(stop.outcome.kind).toBe("evidence");
  });

  test("the child-creation handler rejects a credential-less request (fail closed)", async () => {
    const harness = makeHarness("fam-child");
    const family = createSupervisorMcpFamily(harness.supervisor, workspaceWriteGrant());
    const res = await family.childRunCreation.invoke({
      name: "workflow_run",
      args: { script: "async function run(){ return 1; }", scriptId: "c", driverId: "fake" },
      creation: { scope: "child", grant: WRITE, privateReply: { deliver: async () => {} } },
      // no callerEvidence (child credential)
    });
    expect(res.outcome.kind).toBe("failure");
    expect(validate("outcome", res.outcome).ok).toBe(true);
  });
});
