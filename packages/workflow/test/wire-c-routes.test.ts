// W6-WIRE-C: every shipped route has its own model-free exercise (W6-PROBE "the registry
// covers 2 of 18 routes", review RB-M10), recorded with its canonical KIND through the
// launcher's trusted harness-stage evidence (never a handshake for a diagnostic); the
// production route resolver binds an adapter's ACTUAL selected route through its typed
// accessor (review M7), carries the route-table key separately from the launch mode
// (RB-B02), and names the per-peer ACP prerequisites of contract round 8.

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import {
  diagnosticAccepted, exerciseCoverageError, httpHandshakeAccepted, httpListeningUrl, routeArgvDigest, routeExerciseOf, routeExercises,
} from "../src/boundary/route-exercise.ts";
import { OsBoundaryLauncher, PerWorkerBrokerEndpoint } from "../src/boundary/index.ts";
import { productionRouteLaunches, productionRouteResolver } from "../src/daemon.ts";
import { ClaudeCliDriver } from "../src/drivers/claude-cli.ts";
import { CodexExecDriver } from "../src/drivers/codex-exec.ts";
import { PiRpcDriver } from "../src/drivers/pi-rpc.ts";
import { CopilotDriver } from "../src/drivers/copilot.ts";
import { readOnlyAssignment, launchRefusal } from "../src/supervisor/confined-dispatch.ts";
import { runDir } from "../src/contracts/run-registry.ts";
import { workspaceWriteGrant } from "../src/permissions/grant.ts";
import { RecordingGitRunner } from "./support/git-runner.ts";
import { freshWorkRoot } from "./helpers.ts";
import { ConfinedRecordingDriver, OFFLINE_REVISION, confinedLauncher } from "./_confined-doubles.ts";
import { Supervisor, type AgentDriver, type DispatchRequest, type Grant } from "../src/index.ts";

const sha = (text: string) => "sha-256:" + createHash("sha256").update(text).digest("hex");
const WRITE: Grant = workspaceWriteGrant();

/** The independent expectation: every shipped (driver, route) tuple and its exercise kind. */
const EXPECTED_KINDS: Readonly<Record<string, "protocol-handshake" | "diagnostic">> = {
  "claude-cli/stream": "diagnostic",
  "codex-exec/exec": "diagnostic", "codex-exec/app-server": "protocol-handshake",
  "agy-cli/stream": "diagnostic",
  "opencode/opencode-acp": "protocol-handshake", "opencode/opencode-standalone": "diagnostic",
  "opencode/opencode-http": "protocol-handshake", "opencode/opencode-free-model": "diagnostic",
  "pi-rpc/rpc": "protocol-handshake", "pi-rpc/json": "diagnostic", "pi-rpc/acp": "protocol-handshake",
  "hermes/hermes-acp": "protocol-handshake", "hermes/hermes-oneshot": "diagnostic",
  "copilot/json": "diagnostic",
  "acp-generic/claude-agent-acp": "protocol-handshake", "acp-generic/codex-acp": "protocol-handshake",
  "acp-generic/agy-acp": "protocol-handshake", "acp-generic/copilot-acp": "protocol-handshake",
  "acp-generic/cursor-agent-acp": "protocol-handshake",
};

describe("every shipped route has its own model-free exercise (D, RB-M10)", () => {
  test("the registry covers exactly the shipped route tuples, each with its own exercise, argv and kind", () => {
    const launches = productionRouteLaunches();
    expect(launches.map((l) => `${l.driver}/${l.route}`).sort()).toEqual(Object.keys(EXPECTED_KINDS).sort());
    expect(exerciseCoverageError(launches)).toBeUndefined();
    const exercises = launches.map((l) => routeExerciseOf(l.launch, l.executable)!);
    for (const [i, launch] of launches.entries()) {
      expect(exercises[i]?.kind).toBe(EXPECTED_KINDS[`${launch.driver}/${launch.route}`]!);
      expect(exercises[i]?.route).toBe(launch.launch);
    }
    // One exercise per tuple: distinct ids and distinct argv digests.
    expect(new Set(exercises.map((e) => e.id)).size).toBe(launches.length);
    expect(new Set(exercises.map(routeArgvDigest)).size).toBe(launches.length);
    expect(routeExercises()).toHaveLength(launches.length);
  });

  test("a shipped route with its exercise removed — or an exercise no route uses — is a coverage defect (fail closed)", () => {
    const launches = productionRouteLaunches();
    const withExtra = [...launches, { driver: "codex-exec", route: "unshipped", launch: "exec", executable: "codex-unregistered" }];
    expect(exerciseCoverageError(withExtra)).toContain("codex-exec route unshipped");
    const withoutHttp = launches.filter((l) => l.route !== "opencode-http");
    expect(exerciseCoverageError(withoutHttp)).toContain("opencode-http/info");
    // A registered route under ANOTHER executable has no exercise (the key is the tuple).
    expect(routeExerciseOf("stream-json", "claude")?.id).toBe("claude-cli-stream/version");
    expect(routeExerciseOf("stream-json", "agy")?.id).toBe("agy-cli-stream/version");
    expect(routeExerciseOf("stream-json", "codex")).toBeUndefined();
    expect(routeExerciseOf("app-server", "C:/tools/CODEX.EXE")?.id).toBe("codex-app-server/initialize");
  });

  test("a framed handshake carries accepting steps; a diagnostic or HTTP exercise has NO framed exchange (a frames-only observer fails it closed)", () => {
    for (const exercise of routeExercises()) {
      if (exercise.channel === "stdio-jsonl") {
        const steps = exercise.steps("nonce-0123456789abcdef");
        expect(steps.length).toBeGreaterThan(0);
        expect(steps.some((step) => typeof step.accept === "function")).toBe(true);
        expect(exercise.kind).toBe("protocol-handshake");
      } else {
        expect(() => exercise.steps("nonce-0123456789abcdef")).toThrow(/no framed exchange/);
      }
      if (exercise.kind === "diagnostic") expect(exercise.channel).toBe("process-exit");
    }
  });

  test("the ACP initialize accepts only its own version-1 result; the Pi RPC state only its nonce-bound session", () => {
    const acp = routeExerciseOf("hermes-acp", "hermes")!;
    const [step] = acp.steps("n");
    expect(step!.send).toMatchObject({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });
    expect(step!.accept!({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1, agentCapabilities: {} } })).toBe(true);
    for (const frame of [
      { jsonrpc: "2.0", id: 1, result: { protocolVersion: 2 } }, { jsonrpc: "2.0", id: 2, result: { protocolVersion: 1 } },
      { jsonrpc: "2.0", id: 1, error: { code: -32600 } }, { jsonrpc: "2.0", method: "session/update", params: {} },
      { id: 1, result: { protocolVersion: 1 } },
    ]) expect(step!.accept!(frame)).toBe(false);
    const pi = routeExerciseOf("pi --mode rpc", "pi")!;
    const [state] = pi.steps("nonce-a");
    expect(state!.accept!({ type: "response", command: "get_state", success: true, id: "nonce-a", data: { sessionId: "s" } })).toBe(true);
    expect(state!.accept!({ type: "response", command: "get_state", success: true, id: "nonce-b", data: { sessionId: "s" } })).toBe(false);
  });

  test("the judges: a diagnostic needs exit 0 and a version in its complete output; an HTTP handshake needs 200 and a JSON object", () => {
    const diagnostic = routeExerciseOf("exec", "codex")!;
    expect(diagnosticAccepted(diagnostic, { output: "codex-cli 0.172.0\n", exitCode: 0 })).toBe(true);
    expect(diagnosticAccepted(diagnostic, { output: "codex-cli 0.172.0\n", exitCode: 1 })).toBe(false);
    expect(diagnosticAccepted(diagnostic, { output: "", exitCode: 0 })).toBe(false);
    expect(diagnosticAccepted(diagnostic, { output: "usage: codex [options]", exitCode: 0 })).toBe(false);
    // A handshake exercise can never be judged complete as a diagnostic.
    expect(diagnosticAccepted(routeExerciseOf("app-server", "codex")!, { output: "1.2.3", exitCode: 0 })).toBe(false);
    const http = routeExerciseOf("opencode-http", "opencode")!;
    expect(httpListeningUrl(http, "opencode server listening on http://127.0.0.1:4096")).toBe("http://127.0.0.1:4096");
    expect(httpListeningUrl(http, "listening on http://0.0.0.0:4096")).toBeUndefined();
    expect(httpHandshakeAccepted(http, { status: 200, body: "{\"version\":\"1\"}" })).toBe(true);
    expect(httpHandshakeAccepted(http, { status: 401, body: "{}" })).toBe(false);
    expect(httpHandshakeAccepted(http, { status: 200, body: "[]" })).toBe(false);
    expect(httpHandshakeAccepted(diagnostic, { status: 200, body: "{}" })).toBe(false);
  });
});

/**
 * Establish one worker through the REAL launcher for an exact (route, executable) tuple, under
 * its own scoped run registry (its run directory created first, as the supervisor does) and a
 * checkout separate from that registry.
 */
async function establishTuple(fixture: ReturnType<typeof confinedLauncher>, route: string, executable: string, label: string) {
  const workRoot = freshWorkRoot(label);
  const runId = `run-${label}`;
  const checkout = path.join(workRoot, "checkout");
  mkdirSync(checkout, { recursive: true });
  mkdirSync(runDir(workRoot, runId), { recursive: true });
  const opId = `${runId}-op`;
  const attemptId = `${opId}-a1`;
  const workerId = `afw-w-${label}-${Math.random().toString(16).slice(2, 10)}`;
  const broker = new PerWorkerBrokerEndpoint({ authority: { workerId, stepId: "s", runId, attemptId, grant: WRITE }, callbacks: ["result-tool"] },
    () => undefined);
  const assignment = readOnlyAssignment({ runId, opId, attemptId, branch: `afw/${runId}`, base: "c".repeat(40),
    inputDigest: sha(label), deadlineAt: Date.now() + 60_000, runIncarnation: sha(workRoot) });
  const outcome = await fixture.launcher.establish({
    workerId, assignment, stepId: "s", broker, route, executable, executableRevision: OFFLINE_REVISION, outputSource: "text",
    runRegistryWorkRoot: workRoot,
    config: { grant: WRITE, worktreePath: checkout, brokerEndpoint: broker.endpoint, workerAccount: "afw-worker", jobObject: "afw-job-" + label },
  });
  return { outcome, req: { opId, runId, attemptId, stepId: "s", grant: WRITE, worktree: { path: checkout, baseCommit: "c".repeat(40), owner: runId } } };
}

describe("the exercise KIND is recorded through the launcher's trusted harness-stage evidence", () => {
  test("a diagnostic route records `diagnostic`, a handshake route `protocol-handshake`; an unregistered tuple fails closed", async () => {
    const fixture = confinedLauncher();
    const diagnostic = await establishTuple(fixture, "exec", "codex", "kind-diag");
    expect(diagnostic.outcome.established).toBe(true);
    if (!diagnostic.outcome.established) return;
    expect(diagnostic.outcome.receipts.trusted?.stages.harness.harness).toMatchObject({ exercise: "codex-exec/version", kind: "diagnostic" });
    expect(diagnostic.outcome.receipts.harnessStage).toMatchObject({ kind: "diagnostic", exercise: "codex-exec/version" });
    const handshake = await establishTuple(fixture, "app-server", "codex", "kind-hand");
    expect(handshake.outcome.established && handshake.outcome.receipts.harnessStage?.kind).toBe("protocol-handshake");
    // Both leases return (unopened) before the next tuple is established: two native accounts suffice.
    expect(await fixture.launcher.releaseUnopened(diagnostic.outcome)).toEqual({ state: "released" });
    if (handshake.outcome.established) expect(await fixture.launcher.releaseUnopened(handshake.outcome)).toEqual({ state: "released" });
    // A forged harness record for a tuple the registry does not cover is refused by the
    // launcher's own verifier before any issuance.
    const unregistered = await establishTuple(fixture, "exec", "not-a-harness", "kind-none");
    expect(unregistered.outcome).toMatchObject({ established: false, state: "failed" });
    expect((unregistered.outcome as { reason: string }).reason).toMatch(/no registered no-model exercise/);
  });
});

describe("M7: the production resolver binds an adapter's ACTUAL selected route (typed accessor)", () => {
  const binary = path.join(freshWorkRoot("m7-binary"), "harness-bytes");
  writeFileSync(binary, "harness bytes");
  const which = (name: string) => (["claude", "codex", "pi", "copilot", "cursor-agent", "agy"].includes(name) ? binary : null);
  const resolve = productionRouteResolver(which);
  const req = { runId: "r", opId: "o", attemptId: "a", stepId: "s" };
  const scriptedPi = (mode: "rpc" | "json", available = true) =>
    ({ mode, available, launch: "scripted" as const, async connect() { throw new Error("not dispatched"); } });

  test("alternate adapters resolve to their own launch mode and route-table key, never the primary's", () => {
    const appServer = new CodexExecDriver({ mode: "app-server", run: async () => ({ code: 0, stdout: "" }) });
    expect(resolve(appServer, req)).toMatchObject({ route: "app-server", tableRoute: "app-server", executable: "codex" });
    expect(resolve(new CodexExecDriver({ run: async () => ({ code: 0, stdout: "" }) }), req)).toMatchObject({ route: "exec", tableRoute: "exec" });
    const piJson = new PiRpcDriver(scriptedPi("rpc", false), scriptedPi("json"));
    expect(resolve(piJson, req)).toMatchObject({ route: "pi --mode json", tableRoute: "json", executable: "pi" });
    expect(resolve(new PiRpcDriver(scriptedPi("rpc")), req)).toMatchObject({ route: "pi --mode rpc", tableRoute: "rpc" });
    expect(resolve(new ClaudeCliDriver({ run: async () => ({ code: 0, stdout: "" }) }), req)).toMatchObject({ route: "stream-json", tableRoute: "stream" });
    expect(resolve(new CopilotDriver({ launch: "scripted", async connect() { throw new Error("x"); } }), req))
      .toMatchObject({ route: "copilot -p --output-format json", tableRoute: "json" });
    // An adapter that can run none of its own rows (its Pi mode is unavailable) has NO resolution.
    expect(resolve(new PiRpcDriver(scriptedPi("rpc", false)), req)).toBeUndefined();
  });

  test("the launcher admits the alternate adapter's open only under the mode the resolver bound (the primary binding is refused)", async () => {
    const fixture = confinedLauncher();
    const appServer = new CodexExecDriver({ mode: "app-server", run: async () => ({ code: 0, stdout: "" }) });
    const bound = resolve(appServer, req) as { route: string };
    const right = await establishTuple(fixture, bound.route, "codex", "m7-right");
    if (!right.outcome.established) throw new Error("expected an establishment");
    const ok = await OsBoundaryLauncher.prototype.open.call(fixture.launcher,
      { ...right.req, confinement: right.outcome.spawn } as unknown as DispatchRequest, "codex", ["app-server"], "app-server", "text");
    await ok.exited;
    // The old resolver bound the table's primary (exec) for this adapter: its app-server open is refused.
    const wrong = await establishTuple(fixture, "exec", "codex", "m7-wrong");
    if (!wrong.outcome.established) throw new Error("expected an establishment");
    await expect(OsBoundaryLauncher.prototype.open.call(fixture.launcher,
      { ...wrong.req, confinement: wrong.outcome.spawn } as unknown as DispatchRequest, "codex", ["app-server"], "app-server", "text"))
      .rejects.toMatchObject({ envelope: { code: "launcher-unconfined-refused" } });
  });

  test("an os-process driver under a native id WITHOUT the typed accessor is a failed establishment, never unavailable", async () => {
    const fixture = confinedLauncher();
    const driver = new ConfinedRecordingDriver(fixture.launcher, {}, { id: "codex-exec" });
    const supervisor = new Supervisor({ workRoot: freshWorkRoot("m7-invalid"), drivers: { "codex-exec": driver },
      gitRunner: new RecordingGitRunner("c".repeat(40)), launcher: { launcher: fixture.seam().launcher, route: resolve } });
    await expect(supervisor.run({ script: "async function run(){ return await agent('x'); }", scriptId: "m7", args: null,
      driverId: "codex-exec", callerGrant: WRITE }, WRITE)).rejects.toMatchObject({ envelope: { code: "execution-boundary-failed" } });
    expect(driver.dispatched).toHaveLength(0);
    expect(fixture.established).toHaveLength(0);
  });
});

describe("round 8: per-peer ACP prerequisites replace the aggregate item", () => {
  const resolve = productionRouteResolver(() => null);
  const generic = (peer?: string) => ({ id: "acp-generic", version: "0.0.0", launch: "os-process",
    ...(peer ? { routeIdentity: { peer, credentialSource: "k", billingPrincipal: "b" } } : {}) }) as unknown as AgentDriver;
  const req = { runId: "r", opId: "o", attemptId: "a", stepId: "s" };

  test("a configured peer names its own item (Cursor included); an unconfigured client names every peer's, never the aggregate", () => {
    expect(resolve(generic("cursor-agent-acp"), req)).toMatchObject({
      unavailable: ["harness.cursor.installed", "route.acp-generic.cursor-agent-acp.peer"] });
    const unconfigured = resolve(generic(), req) as unknown as { unavailable: string[] };
    expect([...unconfigured.unavailable].sort()).toEqual(["agy-acp", "claude-agent-acp", "codex-acp", "copilot-acp", "cursor-agent-acp"]
      .map((peer) => `route.acp-generic.${peer}.peer`).sort());
    expect(unconfigured.unavailable).not.toContain("route.acp-generic.peer");
    const refusal = launchRefusal({ established: false, state: "unsupported", reason: "x", prerequisite: "os.worker-accounts" }, "codex-acp",
      { routeItems: ["route.acp-generic.codex-acp.peer"] });
    expect(refusal.envelope.details).toMatchObject({ prerequisites: ["os.worker-accounts", "route.acp-generic.codex-acp.peer"] });
  });
});
