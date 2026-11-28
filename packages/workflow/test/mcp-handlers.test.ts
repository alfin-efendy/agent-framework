// The supervisor MCP handlers (spec section 9.4): the workflow_run / workflow_status
// pair mounted through the registration contract published by @afw/schemas. The
// MCP route reaches the same supervisor with the same authority checks as the CLI
// route — a child run via workflow_run requires the parent-bound child credential,
// and workflow_status requires the run capability.

import { describe, expect, test } from "bun:test";
import { validate } from "@afw/schemas";
import { makeHarness, workspaceWriteGrant, readOnlyGrant } from "./helpers.ts";
import { createSupervisorRegistration } from "../src/index.ts";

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
    const harness = makeHarness("mcp-child");
    const parent = await harness.supervisor.run(
      { script: "async function run(){ return 1; }", scriptId: "p", args: null, driverId: "fake", callerGrant: workspaceWriteGrant() },
      workspaceWriteGrant(),
    );
    const cred = harness.supervisor.issueChildCredential(parent.runId, parent.capabilityToken);
    const reg = createSupervisorRegistration(harness.supervisor, workspaceWriteGrant());
    const result = await reg.handlers.workflow_run.invoke({
      name: "workflow_run",
      args: { script: "async function run(){ return await agent('x'); }", scriptId: "child", driverId: "fake" },
      callerEvidence: cred.token,
    });
    expect(result.outcome.kind).toBe("evidence");
    expect(validate("outcome", result.outcome).ok).toBe(true);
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
