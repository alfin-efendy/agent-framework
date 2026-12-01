// The composition seams W6-WIRE consumes from the committed driver/routing work (plan
// phase-1-wave-6-7 section 1.1 items 6 and 8): the production route resolver reads the
// SHIPPED route tables and carries each route's `requires`; a confined structured
// writer is asked for its rung WITH the production context (the route's probe
// evidence); the daemon builds the concrete family resolver from trusted routing only.

import { describe, expect, test } from "bun:test";
import { HARNESS_IDS } from "@afw/schemas";
import { committedPinnedModels, createWorkflowDaemon, productionRouteResolver } from "../src/daemon.ts";
import { ClaudeCliDriver } from "../src/drivers/claude-cli.ts";
import { CodexExecDriver } from "../src/drivers/codex-exec.ts";
import { OpenCodeDriver } from "../src/drivers/opencode.ts";
import { listDriverRoutes } from "../src/drivers/route-enumerator.ts";
import { RecordingGitRunner } from "./support/git-runner.ts";
import { freshWorkRoot } from "./helpers.ts";
import { ConfinedRecordingDriver, confinedLauncher } from "./_confined-doubles.ts";
import { FakeDriver } from "../src/drivers/fake.ts";
import { workspaceWriteGrant, type AgentDriver, type DispatchRequest, type DriverContext, type Grant } from "../src/index.ts";

const WRITE: Grant = workspaceWriteGrant();
const req = {} as DispatchRequest;
const installed = (name: string) => (["claude", "opencode", "agy"].includes(name) ? process.execPath : null);
const driverOf = (id: string, extra: Record<string, unknown> = {}) => ({ id, version: "0.0.0", launch: "os-process", ...extra }) as unknown as AgentDriver;
/** A scripted native transport: a shipping adapter over it publishes its typed selected route. */
const scripted = { run: async () => ({ code: 0, stdout: "" }) };
/** The acp-generic route items of one named peer, exactly as the contract derives them from the shipped table. */
const peerItems = (peer: string) => [...listDriverRoutes("acp-generic").find((entry) => entry.route === peer)!.requires.routeItems];

describe("the production route resolver reads the shipped route tables", () => {
  const resolve = productionRouteResolver(installed);
  test("a native primary route carries its table mode, a binary content digest and its requires", () => {
    expect(resolve(new ClaudeCliDriver(scripted), req)).toMatchObject({ route: "stream-json", executable: "claude",
      requires: { paid: true, routeItems: [] } });
    const resolved = resolve(new ClaudeCliDriver(scripted), req) as { executableRevision: string };
    expect(resolved.executableRevision).toMatch(/^sha-256:[0-9a-f]{64}$/);
  });
  test("an uninstalled harness is the honest harness.<h>.installed prerequisite", () => {
    expect(resolve(new CodexExecDriver(scripted), req)).toMatchObject({ unavailable: ["harness.codex.installed"] });
  });
  test("a native id without the typed selected-route accessor has NO trusted resolution (never the table's primary)", () => {
    expect(resolve(driverOf("claude-cli"), req)).toBeUndefined();
    expect(resolve(driverOf("codex-exec", { mode: "exec" }), req)).toBeUndefined();
  });
  test("a named ACP route keeps its table requirements (the OpenCode free-model route needs its reachability item)", () => {
    expect(resolve(new OpenCodeDriver(undefined, { route: "opencode-free-model" }), req)).toMatchObject({ route: "opencode-free-model",
      requires: { paid: false, routeItems: ["route.opencode-free-model.reachable"] } });
    // A published route the shipped table does not carry has no trusted resolution.
    expect(resolve(driverOf("opencode", { route: "opencode-unshipped" }), req)).toBeUndefined();
  });
  test("the generic ACP client resolves only its configured named peer (agy-acp), else the peer prerequisite", () => {
    expect(resolve(driverOf("acp-generic", { routeIdentity: { peer: "agy-acp", credentialSource: "k", billingPrincipal: "b" } }), req))
      .toMatchObject({ route: "agy-acp", executable: "agy", requires: { routeItems: peerItems("agy-acp") } });
    const anyPeer = [...new Set(listDriverRoutes("acp-generic").flatMap((entry) => [...entry.requires.routeItems]))];
    expect(anyPeer.length).toBeGreaterThan(0);
    expect(resolve(driverOf("acp-generic"), req)).toMatchObject({ unavailable: anyPeer });
  });
  test("the committed pins are read by harness id only (unpinned stays null)", () => {
    const pins = committedPinnedModels(process.cwd());
    expect(Object.keys(pins).length).toBeGreaterThan(0);
    expect(Object.keys(pins).every((key) => (HARNESS_IDS as readonly string[]).includes(key))).toBe(true);
    expect(Object.values(pins).every((id) => id === null || (typeof id === "string" && id.length > 0))).toBe(true);
  });
});

describe("a confined structured writer is asked for its rung with the production context", () => {
  test("writerOutputSource(req, ctx) receives the route's operator-supplied probe evidence", async () => {
    const fixture = confinedLauncher();
    const seen: Array<DriverContext | undefined> = [];
    const driver = new ConfinedRecordingDriver(fixture.launcher, {}, { id: "writer", writer: true });
    Object.assign(driver, { writerOutputSource: (_r: DispatchRequest, ctx?: DriverContext) => { seen.push(ctx); return undefined; } });
    const evidence = { harness: "claude", harnessVersion: "1.2.3", probeRevision: "rev-probe" };
    const seam = { ...fixture.seam(), evidence: () => evidence };
    const { Supervisor } = await import("../src/index.ts");
    const supervisor = new Supervisor({ workRoot: freshWorkRoot("wire-writer-ctx"), drivers: { writer: driver },
      gitRunner: new RecordingGitRunner("c".repeat(40)), launcher: seam,
      checkerRunner: { admitsPin: () => true, run: async () => { throw new Error("never runs"); } } as never });
    const script = "async function run(){ return await agent('w', { schema: { type: 'object' }, write: { permitted: [{ path: 'a.txt', kinds: ['add'] }]," +
      " checker: { id: 'c', revision: 1, digest: 'sha-256:" + "0".repeat(64) + "' } } }); }";
    // No verified rung (the route attests nothing) -> refused before any dispatch.
    await expect(supervisor.run({ script, scriptId: "w", args: null, driverId: "writer", callerGrant: WRITE }, WRITE))
      .rejects.toMatchObject({ envelope: { code: "writer-output-unverified" } });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ ...evidence, policy: "dispatch" });
    expect(driver.dispatched).toHaveLength(0);
  });
});

describe("the daemon builds the concrete family resolver from trusted routing only", () => {
  test("modelRouting resolves the peer pair before dispatch (same family refused with zero dispatch)", async () => {
    const driver = new FakeDriver({ defaultResponse: () => ({ kind: "value", value: "ok" }) });
    const daemon = await createWorkflowDaemon({ workRoot: freshWorkRoot("wire-routing"), projectPolicy: WRITE,
      includeProductionDrivers: false, drivers: { fake: driver }, gitRunner: new RecordingGitRunner("c".repeat(40)),
      modelRouting: { models: { "model-a": "anthropic", "model-b": "anthropic" },
        profiles: { producer: { model: "model-a" }, sibling: { model: "model-b" } }, pinnedModels: {} } });
    try {
      const result = await daemon.supervisor.run({
        script: "async function run(){ try { return await agent('p', { profile: 'producer', peer: 'sibling' }); } catch (e) { return String(e && e.message || e); } }",
        scriptId: "routing", args: null, driverId: "fake", callerGrant: WRITE,
        profiles: { producer: { model: "model-a" }, sibling: { model: "model-b" } } }, WRITE);
      expect(String(result.value)).toContain("cross-model:same-model-family");
      expect(driver.dispatchCount()).toBe(0);
    } finally {
      await daemon.close();
    }
  });
});
