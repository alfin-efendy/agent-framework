import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { digestToken, RunRegistry, type RunHandoff } from "@afw/workflow";
import { freshWorkRoot } from "../../workflow/test/helpers.ts";
import { spawnPrivateFixture, waitForChild } from "../../workflow/test/support/private-fixture.ts";
import { readDaemonAddress } from "../../../scripts/daemon-address.ts";

// The wait for the detached daemon child to publish its address: the tests that wait took up to 8.2 s plain, so
// the former 5 s was under ten times what the wait can take.
const DAEMON_ADDRESS_MS = 30_000;

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;
const BUDGET_90_S = 90_000;

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const BUNDLED_MCP = fileURLToPath(new URL("../../../targets/portable/afw/mcp/server.mjs", import.meta.url));
const DAEMON = fileURLToPath(new URL("../../workflow/test/_os-daemon.ts", import.meta.url));

async function waitForDaemon(workRoot: string): Promise<string> {
  const deadline = Date.now() + DAEMON_ADDRESS_MS;
  while (Date.now() < deadline) {
    try { return readDaemonAddress(workRoot); } catch { await Bun.sleep(15); }
  }
  throw new Error("detached daemon did not publish its bound address");
}

// Plain: 2554 / 2617 / 2781 ms on Windows, 2843 ms on WSL2; spawns processes, dials a socket.
test("control-init delivers privately and the production daemon requires verified host evidence", async () => {
  const workRoot = freshWorkRoot("service-entry");
  const options = { cwd: workRoot, env: { ...process.env, AFW_WORK_ROOT: workRoot } };
  const hostPolicyFile = join(workRoot, "host.yaml");
  const script = join(workRoot, "run.js");
  const verifier = join(workRoot, "control", "host.sha256");
  writeFileSync(hostPolicyFile, "level: read-only\n");
  writeFileSync(script, "async function run(){ return 1; }");
  const issued: string[] = [];
  const childInit = spawnPrivateFixture(CLI, ["control-init"], {
    ...options, env: { ...options.env, AFW_PARENT_RUN_ID: "run-0001" },
  });
  expect(await waitForChild(childInit)).toBe(1);
  expect(existsSync(verifier)).toBe(false);
  const attempts = Array.from({ length: 2 }, () => spawnPrivateFixture(CLI, ["control-init"], options,
    undefined, (value) => { issued.push((value as { hostProof: string }).hostProof); }));
  // Each child's output is read WHILE it runs: on Linux an unread pipe's bytes are gone once
  // the child has exited, so reading afterwards would make the empty-output check vacuous.
  const settled = await Promise.all(attempts.map((child) => Promise.all([waitForChild(child), text(child.stdout!)])));
  expect(settled.map(([code]) => code).sort()).toEqual([0, 1]);
  expect(settled.every(([, out]) => out === "")).toBe(true);
  expect(issued).toHaveLength(1);
  expect(readFileSync(verifier, "utf8").trim() === digestToken(issued[0]!)).toBe(true);

  const daemon = spawnPrivateFixture(CLI, ["daemon", "--host-policy", hostPolicyFile, "--project-policy", hostPolicyFile], options);
  try {
    const address = await waitForDaemon(workRoot);
    const duplicate = spawnPrivateFixture(CLI, ["daemon"], options);
    const [duplicateCode, duplicateErr] = await Promise.all([waitForChild(duplicate), text(duplicate.stderr!)]);
    expect(duplicateCode).toBe(1);
    expect(duplicateErr).toContain("daemon-unavailable");
    expect(readDaemonAddress(workRoot)).toBe(address);
    const refused = spawnPrivateFixture(CLI, ["run", script], options, { hostProof: "local-host-integration" });
    const [code, err] = await Promise.all([waitForChild(refused), text(refused.stderr!)]);
    expect(code).toBe(1);
    expect(err).toContain("grant-evidence-missing");
    const allowed = spawnPrivateFixture(CLI, ["run", script, "--grant", "workspace-write"], options, { hostProof: issued[0] });
    const [boundedCode, bounded] = await Promise.all([waitForChild(allowed), text(allowed.stderr!)]);
    expect(boundedCode).toBe(1);
    expect(bounded).toContain("ceiling-raise-rejected");
  } finally {
    daemon.kill();
    await waitForChild(daemon);
  }
}, DAEMON_ADDRESS_MS + 30_000);

// Plain: 366 / 365 / 349 ms on Windows, 351 ms on WSL2; spawns processes.
test("the executable returns a typed refusal when the detached daemon is unavailable", async () => {
  const workRoot = freshWorkRoot("executable-control");
  const script = join(workRoot, "run.js");
  writeFileSync(script, "async function run(){ return 1; }");
  const cli = Bun.spawn([process.execPath, "--no-env-file", CLI, "run", script], {
    env: { ...process.env, AFW_WORK_ROOT: workRoot },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [code, output, error] = await Promise.all([cli.exited, cli.stdout.text(), cli.stderr.text()]);
  expect(code).toBe(1);
  expect(output).toBe("");
  expect(error).toContain("error: daemon-unavailable:");
}, BUDGET_30_S);

// Plain: 7029 / 7380 / 6946 ms on Windows, 8197 ms on WSL2; spawns processes, dials a socket.
test("the executable and installed MCP process create and control held runs on the same daemon", async () => {
  const workRoot = freshWorkRoot("installed");
  const options = { cwd: workRoot, env: { ...process.env, AFW_WORK_ROOT: workRoot } };
  const hostProof = randomBytes(32).toString("hex");
  const script = "async function run(){ return await agent('held'); }";
  const scriptFile = join(workRoot, "held.js");
  const revised = join(workRoot, "revised.js");
  writeFileSync(scriptFile, script);
  writeFileSync(revised, "async function run(){ return 'resumed'; }");
  const daemon = spawnPrivateFixture(DAEMON, [], options, { hostProof });
  const pairs: RunHandoff[] = [];
  const receive = (value: unknown) => { pairs.push(value as RunHandoff); };
  async function cli(args: string[], input: unknown = {}, take: (value: unknown) => void = receive) {
    const child = spawnPrivateFixture(CLI, args, options, input, take);
    const [code, out, err] = await Promise.all([
      waitForChild(child), text(child.stdout!), text(child.stderr!),
    ]);
    expect([hostProof, ...pairs.map((pair) => pair.runCapability)].some((bearer) => (out + err).includes(bearer))).toBe(false);
    return { code, out, err };
  }
  try {
    const address = await waitForDaemon(workRoot);
    expect(address).toBeDefined();
    const denied = await cli(["run", scriptFile, "--grant", "workspace-write"], { hostProof: "proof-host" });
    expect(denied.code).toBe(1);
    expect(denied.err).toContain("grant-evidence-missing");
    const created = await cli(["run", scriptFile], { hostProof });
    expect(created.code).toBe(0);
    const a = pairs[0]!;
    expect(created.out).toContain(a.runId);
    expect((await new RunRegistry(workRoot).get(a.runId))?.controlAddress).toBe(address);

    const mcp = spawnPrivateFixture(BUNDLED_MCP, [], options, { hostProof }, receive);
    const lines = createInterface({ input: mcp.stdout! });
    const responses = lines[Symbol.asyncIterator]();
    const invoke = async (id: number, method: string, params: unknown) => {
      mcp.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      for (;;) {
        const line = await responses.next();
        if (line.done) throw new Error("installed MCP process closed");
        const reply = JSON.parse(line.value);
        expect([hostProof, ...pairs.map((pair) => pair.runCapability)].some((bearer) => line.value.includes(bearer))).toBe(false);
        if (reply.id === id) return reply;
      }
    };
    let mcpRun: RunHandoff;
    try {
      await invoke(1, "initialize", {
        protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "offline-fixture", version: "1" },
      });
      mcp.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      const createdMcp = await invoke(2, "tools/call", {
        name: "workflow_run", arguments: { script, scriptId: "mcp-held", driverId: "claude-cli" },
      });
      mcpRun = pairs[1]!;
      expect(createdMcp.result?.structuredContent?.value).toEqual({ runId: mcpRun.runId });
      const childOnly = await invoke(3, "tools/call", {
        name: "workflow_create_child", arguments: { script, scriptId: "mcp-child", driverId: "claude-cli" },
      });
      expect(childOnly.result?.structuredContent?.error?.code).toBe("afw_unauthorized");
    } finally {
      mcp.kill();
      lines.close();
      await waitForChild(mcp);
    }
    const registry = new RunRegistry(workRoot);
    for (const pair of [a, mcpRun!]) {
      const input = { ...pair, hostProof };
      expect((await registry.get(pair.runId))?.controlAddress).toBe(address);
      expect((await cli(["status", pair.runId])).err).toContain("no-run-capability");
      const status = await cli(["status", pair.runId], input);
      expect(status.code).toBe(0);
      expect(status.out).toContain("running");
      expect((await cli(["result", pair.runId], input)).out).toContain("running");
      expect((await cli(["stop", pair.runId], input)).out).toContain("stopped");
      const result = await cli(["result", pair.runId, "--wait"], input);
      expect(result.out).toContain("completed");
      expect(result.out).toContain("value: null");
    }
    expect((await cli(["resume", a.runId, "--script", revised], { ...a, hostProof })).code).toBe(0);
    expect((await cli(["result", a.runId], { ...a, hostProof })).out).toContain("resumed");
  } finally {
    daemon.kill();
    await waitForChild(daemon);
  }
}, BUDGET_90_S);

// Plain: 271 / 275 / 294 ms on Windows, 314 ms on WSL2; spawns processes.
test("the installed MCP process lists the workflows and the distinct child-creation route", async () => {
  const workRoot = freshWorkRoot("installed-workflow");
  const child = Bun.spawn([process.execPath, "--no-env-file", BUNDLED_MCP], {
    env: { ...process.env, AFW_WORK_ROOT: workRoot }, stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  const input = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "offline-fixture", version: "1" },
    } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
  ];
  const reader = child.stdout.getReader();
  try {
    child.stdin.write(input.map((message) => JSON.stringify(message) + "\n").join(""));
    child.stdin.flush();
    let buffer = "";
    let listed: string[] | undefined;
    while (!listed) {
      const { done, value } = await reader.read();
      if (done) throw new Error("installed MCP process closed before listing tools");
      buffer += Buffer.from(value).toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const response = JSON.parse(line);
        if (response.id === 2) listed = response.result.tools.map((tool: { name: string }) => tool.name);
      }
    }
    expect(listed.sort()).toEqual([
      "proof_catalog", "proof_fail", "proof_ping",
      "workflow_create_child", "workflow_guide", "workflow_result", "workflow_run", "workflow_status", "workflow_stop",
    ]);
  } finally {
    child.kill();
    reader.releaseLock();
    await child.exited;
  }
}, BUDGET_30_S);
