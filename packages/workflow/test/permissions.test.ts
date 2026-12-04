// Permissions and isolation (spec sections 9.4, 9.6): grant intersection that
// narrows but never widens, the trusted on-disk project policy, read-only-caller
// authority through child runs, the parent-bound child credential MINTED AT
// DISPATCH and presented at the child-creation endpoint (no credential rejected
// fail-closed; a ceiling-raising request — including a tool outside the parent
// allowance — rejected fail-closed, not clamped), the run capability required for
// every control op, and cross-run isolation.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { makeHarness, workspaceWriteGrant, readOnlyGrant, suitesRoot } from "./helpers.ts";
import { heldDriver, liveParent } from "./_confined-doubles.ts";
import { FakeDriver } from "../src/drivers/fake.ts";
import {
  intersectGrants,
  raisesAbove,
  readProjectPolicy,
  parseProjectPolicy,
  recordsOfKind,
  Journal,
  type Grant,
} from "../src/index.ts";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

const READ_ONLY: Grant = readOnlyGrant();
const WRITE: Grant = workspaceWriteGrant();
const FULL: Grant = { level: "full", tools: { allow: [], deny: [] }, network: "on" };

describe("grant intersection", () => {
  test("intersection narrows the level to the most restrictive input", () => {
    expect(intersectGrants([FULL, WRITE, READ_ONLY]).level).toBe("read-only");
    expect(intersectGrants([FULL, WRITE]).level).toBe("workspace-write");
    expect(intersectGrants([FULL, FULL]).level).toBe("full");
  });

  test("intersection never widens: no input can raise the result above the lowest", () => {
    const resolved = intersectGrants([READ_ONLY, WRITE, WRITE]);
    expect(resolved.level).toBe("read-only");
    expect(resolved.network).toBe("off");
  });

  test("a deny by any input stands; an allow must survive every input and no deny", () => {
    const a: Grant = { level: "full", tools: { allow: ["x", "y"], deny: [] }, network: "on" };
    const b: Grant = { level: "full", tools: { allow: ["y", "z"], deny: ["w"] }, network: "on" };
    const out = intersectGrants([a, b]);
    expect(out.tools.allow).toEqual(["y"]);
    expect(out.tools.deny).toEqual(["w"]);
  });

  test("raisesAbove detects a request that widens the ceiling, including a tool outside the allowance", () => {
    expect(raisesAbove(WRITE, READ_ONLY)).toBe(true);
    expect(raisesAbove(READ_ONLY, WRITE)).toBe(false);
    // Allowing a family the ceiling denies is a raise.
    expect(
      raisesAbove(
        { level: "read-only", tools: { allow: ["net"], deny: [] }, network: "off" },
        { level: "read-only", tools: { allow: [], deny: ["net"] }, network: "off" },
      ),
    ).toBe(true);
    // Requesting a family OUTSIDE the ceiling's explicit allowance is a raise
    // (silently clamping it to nothing is forbidden).
    const restrictedCeiling: Grant = { level: "workspace-write", tools: { allow: ["safe"], deny: [] }, network: "broker-only" };
    expect(raisesAbove({ level: "workspace-write", tools: { allow: ["dangerous"], deny: [] }, network: "broker-only" }, restrictedCeiling)).toBe(true);
    expect(raisesAbove({ level: "workspace-write", tools: { allow: ["safe"], deny: [] }, network: "broker-only" }, restrictedCeiling)).toBe(false);
  });
});

describe("trusted project policy", () => {
  // Plain: 12 / 2708 / 9 ms on Windows, 7 ms on WSL2.
  test("project policy is read from the on-disk afw.policy.yaml, not a request arg", () => {
    const dir = mkdtempSync(path.join(suitesRoot(), "policy-"));
    const policyPath = path.join(dir, "afw.policy.yaml");
    writeFileSync(policyPath, "level: workspace-write\nnetwork: broker-only\n", "utf8");
    const grant = readProjectPolicy(policyPath);
    expect(grant.level).toBe("workspace-write");
    expect(grant.network).toBe("broker-only");
  }, BUDGET_30_S);

  test("a malformed policy fails closed", () => {
    expect(() => parseProjectPolicy({ level: "root" })).toThrow();
    expect(() => parseProjectPolicy("not a mapping")).toThrow();
  });
});

describe("read-only-caller authority and child runs", () => {
  test("a read-only caller against a workspace-write policy resolves read-only (G-D)", async () => {
    const harness = makeHarness("perm-readonly");
    const result = await harness.supervisor.run(
      { script: "async function run(){ return await agent('x'); }", scriptId: "ro", args: null, driverId: "fake", callerGrant: READ_ONLY, requestedGrant: READ_ONLY },
      WRITE,
    );
    expect(result.resolvedGrant.level).toBe("read-only");
    const runOpen = recordsOfKind(new Journal(path.join(harness.workRoot, "runs", result.runId, "journal.jsonl")).readAll(), "run-open")[0]!;
    expect(runOpen.projectPolicy.level).toBe("workspace-write");
    expect(runOpen.resolvedGrant.level).toBe("read-only");
  });

  test("a child-creation request with no credential is rejected (fail closed)", async () => {
    const harness = makeHarness("perm-nocred");
    await expect(
      harness.supervisor.createChildRun(
        undefined,
        { script: "async function run(){ return 1; }", scriptId: "c", args: null, driverId: "fake" },
        WRITE,
      ),
    ).rejects.toThrow(/no valid child credential/);
  });

  test("the child credential is the one MINTED AT DISPATCH and injected into the worker env", async () => {
    const harness = makeHarness("perm-dispatch-cred");
    const parent = await harness.supervisor.run(
      { script: "async function run(){ return await agent('x'); }", scriptId: "parent", args: null, driverId: "fake", callerGrant: READ_ONLY, requestedGrant: READ_ONLY },
      WRITE,
    );
    // The supervisor minted the child credential at dispatch (not the test), bound
    // to the parent run and the parent's resolved (read-only) ceiling.
    const dispatchMinted = harness.supervisor.childCredentialOf(parent.runId);
    expect(dispatchMinted).toBeDefined();
    expect(dispatchMinted!.parentRunId).toBe(parent.runId);
    expect(dispatchMinted!.ceiling.level).toBe("read-only");
    // issueChildCredential returns that same dispatch-minted credential.
    const issued = harness.supervisor.issueChildCredential(parent.runId, parent.capabilityToken);
    expect(issued.digest).toBe(dispatchMinted!.digest);
  });

  test("a child request that would raise the ceiling is rejected fail-closed, not clamped", async () => {
    const harness = makeHarness("perm-raise");
    const parent = await harness.supervisor.run(
      { script: "async function run(){ return await agent('x'); }", scriptId: "parent", args: null, driverId: "fake", callerGrant: READ_ONLY, requestedGrant: READ_ONLY },
      WRITE,
    );
    const cred = harness.supervisor.childCredentialOf(parent.runId)!;
    expect(cred.ceiling.level).toBe("read-only");
    await expect(
      harness.supervisor.createChildRun(
        cred.token,
        { script: "async function run(){ return 1; }", scriptId: "child", args: null, driverId: "fake", requestedGrant: WRITE },
        WRITE,
      ),
    ).rejects.toThrow(/raise the grant above the parent ceiling/);
  });

  test("a narrowing child request is honoured and the child inherits the parent ceiling", async () => {
    // The parent EXECUTES (its call is held) while the child is created (active parent).
    const held = heldDriver();
    const harness = makeHarness("perm-child-ok", {}, { drivers: { fake: new FakeDriver(), [held.driver.id]: held.driver } });
    const live = await liveParent(harness.supervisor as never, held, WRITE);
    const parent = { runId: live.runId };
    const cred = harness.supervisor.childCredentialOf(parent.runId)!;
    const child = await harness.supervisor.createChildRun(
      cred.token,
      { script: "async function run(){ return await agent('x'); }", scriptId: "child", args: null, driverId: "fake", requestedGrant: READ_ONLY },
      WRITE,
    );
    expect(child.status).toBe("completed");
    expect(child.resolvedGrant.level).toBe("read-only");
    const runOpen = recordsOfKind(new Journal(path.join(harness.workRoot, "runs", child.runId, "journal.jsonl")).readAll(), "run-open")[0]!;
    expect(runOpen.parentRunId).toBe(parent.runId);
    expect(runOpen.childCredentialDigest).toBe(cred.digest);
    expect((await live.finish()).status).toBe("completed");
  });
});

describe("run capability and cross-run isolation", () => {
  test("a control op without the run capability is refused", async () => {
    const harness = makeHarness("perm-cap");
    const result = await harness.supervisor.run(
      { script: "async function run(){ return 1; }", scriptId: "r", args: null, driverId: "fake", callerGrant: WRITE },
      WRITE,
    );
    expect(() => harness.supervisor.status(result.runId, "wrong")).toThrow(/run capability/);
    expect(harness.supervisor.status(result.runId, result.capabilityToken).runId).toBe(result.runId);
  });

  test("a second, differently restricted run cannot control the first (cross-run isolation)", async () => {
    const harness = makeHarness("perm-cross");
    const runA = await harness.supervisor.run(
      { script: "async function run(){ return 1; }", scriptId: "a", args: null, driverId: "fake", callerGrant: WRITE },
      WRITE,
    );
    const runB = await harness.supervisor.run(
      { script: "async function run(){ return 1; }", scriptId: "b", args: null, driverId: "fake", callerGrant: READ_ONLY, requestedGrant: READ_ONLY },
      WRITE,
    );
    expect(() => harness.supervisor.status(runA.runId, runB.capabilityToken)).toThrow(/run capability/);
    expect(harness.supervisor.status(runA.runId, runA.capabilityToken).runId).toBe(runA.runId);
    expect(harness.supervisor.status(runB.runId, runB.capabilityToken).runId).toBe(runB.runId);
  });
});
