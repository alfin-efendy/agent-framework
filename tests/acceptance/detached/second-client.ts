// The fresh SECOND control client of the detached-client proof (spec 8.1, 8.4).
//
// The proof starts this process while the creator is still alive and hands it the
// (run id, run capability) pair on its OWN inherited private pipe (descriptor 3) — the
// only bearer it ever receives. It acknowledges the pair there with its own receipt
// frame (naming the run, never the capability), so the handoff is proven creator →
// second client before the creator is killed. It then waits for one `go` line on stdin,
// which the proof sends only after observing the creator dead, and drives the creator's
// own surface using only the pair it holds:
//
//   cli <runId>      — it is the trusted launcher of fresh `afw` processes, each given
//                      the pair on its own private pipe: `status`, `result --wait`,
//                      `stop`, then `result`;
//   mcp <installDir> — it launches the materialized installed server by that install
//                      root's own launch entry with the pair on the server's private
//                      pipe: `workflow_status`, `workflow_result {wait}` with progress,
//                      `workflow_stop`, `workflow_result`;
//   library          — it attaches by run discovery (`attachRegisteredRun`) and issues
//                      status, a waiting result with progress, stop and a read itself.
//
// Every observation is one JSON line on stdout; no bearer value is ever printed. The
// streams of the processes it launches are scanned here for the bearer and reported.

import { readFileSync } from "node:fs";
import * as path from "node:path";
import { attachRegisteredRun, createOsLocalTransport, RunRegistry, type OsLocalTransport } from "@afw/workflow";
import type { ProgressCard } from "@afw/schemas";
import { repoRoot, resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";
import { inheritedPrivateControl } from "../../../scripts/private-control.ts";
import { INSTALLED_MCP, parseMcpLaunch } from "./artifact.ts";
import { once, refusalCode, taskStates, type Dial } from "./ipc-probe.ts";
import { McpStdioClient } from "./mcp-client.ts";
import { ChildPool, exitFlushed, isolatedEnv, spawnPrivate, type TrackedChild } from "./process.ts";

const STEP_MS = 30_000;
const PROGRESS_TOKEN = "afw-detached-second-client";

function say(observation: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(observation) + "\n");
}

/** Wait for the proof's `go` line (sent only after the creator was observed dead). */
async function released(): Promise<void> {
  let buffered = "";
  for await (const chunk of process.stdin) {
    buffered += String(chunk);
    if (buffered.includes("\n")) {
      if (buffered.split("\n")[0]!.trim() !== "go") throw new Error("the second client was released with an unknown command");
      return;
    }
  }
  throw new Error("the second client's stdin closed before the go-ahead");
}

/** The `run <id> — ` card renders in an `afw` output before its `result` line, and whether one shows a running task. */
export function cardsIn(stdout: string, runId: string): { readonly cards: number; readonly running: boolean } {
  const head = stdout.split(/^result /m)[0] ?? "";
  return { cards: head.split(`run ${runId} — `).length - 1, running: /^\s+- \[running\] /m.test(head) };
}

function scan(children: readonly TrackedChild[], bearer: string): { processes: number; streams: number; findings: number } {
  const streams = children.flatMap((child) => [child.stdout, child.stderr]);
  return { processes: children.length, streams: streams.length, findings: streams.filter((s) => s.includes(bearer)).length };
}

async function cliSurface(runId: string, runCapability: string): Promise<void> {
  const workRoot = resolveWorkRoot().workRoot;
  const env = isolatedEnv(workRoot);
  const cli = path.join(repoRoot(), "packages", "cli", "src", "cli.ts");
  const pool = new ChildPool();
  const children: TrackedChild[] = [];
  const verb = (label: string, args: readonly string[]) => {
    const child = spawnPrivate(pool, label, [process.execPath, "--no-env-file", cli, ...args], { cwd: workRoot, env }, { runId, runCapability });
    children.push(child);
    return child;
  };
  try {
    const status = verb("afw-status", ["status", runId]);
    const statusExit = await status.waitExit(STEP_MS);
    say({ kind: "status", ok: statusExit.code === 0, runId: cardsIn(status.stdout, runId).cards > 0 ? runId : "",
      states: [...status.stdout.matchAll(/^\s+- \[([a-z-]+)\] /gm)].map((m) => m[1]) });

    const waiting = verb("afw-result-wait", ["result", runId, "--wait"]);
    await waiting.waitFor(() => cardsIn(waiting.stdout, runId).cards > 0, STEP_MS, "progress on the waiting result");
    const progress = cardsIn(waiting.stdout, runId);
    for (let i = 0; i < progress.cards; i++) say({ kind: "progress", runId, states: progress.running ? ["running"] : [] });

    const stop = verb("afw-stop", ["stop", runId]);
    const stopExit = await stop.waitExit(STEP_MS);
    say({ kind: "stop", ok: stopExit.code === 0, stopped: stopExit.code === 0 && stop.stdout.includes(`stop ${runId}: stopped`) });

    await waiting.waitExit(STEP_MS);
    const terminal = new RegExp(`^result ${runId}: (\\S+)$`, "m");
    say({ kind: "result-wait", status: terminal.exec(waiting.stdout)?.[1] ?? "" });

    const read = verb("afw-result", ["result", runId]);
    await read.waitExit(STEP_MS);
    say({ kind: "result-read", status: terminal.exec(read.stdout)?.[1] ?? "" });
  } finally {
    await pool.killAll();
    say({ kind: "streams", ...scan(children, runCapability) });
  }
}

async function mcpSurface(runId: string, runCapability: string, installDir: string): Promise<void> {
  const workRoot = resolveWorkRoot().workRoot;
  // The install root's OWN launch entry (the materialized committed manifest).
  const launch = parseMcpLaunch(readFileSync(path.join(installDir, INSTALLED_MCP.launchConfig), "utf8"));
  if (launch.command !== "bun") throw new Error("the installed launch entry does not run bun");
  const pool = new ChildPool();
  const server = spawnPrivate(pool, "installed-server", [process.execPath, ...launch.args],
    { cwd: path.resolve(installDir, launch.cwd), env: isolatedEnv(workRoot) }, { runId, runCapability });
  const client = new McpStdioClient(server);
  try {
    await client.initialize();
    say({ kind: "tools", tools: await client.listTools(), launch });
    const status = await client.callTool("workflow_status", { runId });
    say({ kind: "status", ok: status.code === undefined, code: status.code ?? "",
      runId: (status.value as { runId?: unknown } | undefined)?.runId, states: taskStates(status.value) });

    const waiting = client.callTool("workflow_result", { runId, wait: true }, PROGRESS_TOKEN, 60_000);
    waiting.catch(() => undefined);
    await server.waitFor(() => client.progressFor(PROGRESS_TOKEN).length > 0, STEP_MS, "progress on the waiting result");
    for (const note of client.progressFor(PROGRESS_TOKEN)) {
      const meta = (note._meta ?? {}) as Record<string, unknown>;
      say({ kind: "progress", runId: meta["afw/runId"], states: taskStates(meta["afw/card"]) });
    }

    const stop = await client.callTool("workflow_stop", { runId });
    say({ kind: "stop", ok: stop.code === undefined, stopped: (stop.value as { stopped?: unknown } | undefined)?.stopped === true });
    const final = await waiting;
    say({ kind: "result-wait", status: (final.value as { status?: unknown } | undefined)?.status ?? "" });
    const read = await client.callTool("workflow_result", { runId });
    say({ kind: "result-read", status: (read.value as { status?: unknown } | undefined)?.status ?? "" });
  } finally {
    await pool.killAll();
    say({ kind: "streams", ...scan([server], runCapability) });
  }
}

async function librarySurface(runId: string, runCapability: string): Promise<void> {
  const transport: OsLocalTransport = createOsLocalTransport();
  const registry = new RunRegistry(resolveWorkRoot().workRoot);
  const dial: Dial = () => attachRegisteredRun(registry, runId, transport);
  try {
    const status = await once(dial, "status", { runId }, runCapability);
    say({ kind: "status", ok: status.ok, code: refusalCode(status),
      runId: status.ok ? (status.result as { runId?: unknown }).runId : undefined, states: status.ok ? taskStates(status.result) : [] });

    let noted: (() => void) | undefined;
    const firstProgress = new Promise<void>((resolve) => { noted = resolve; });
    const waiting = once(dial, "result", { runId, wait: true }, runCapability, (card: ProgressCard) => {
      say({ kind: "progress", runId: card.runId, states: taskStates(card) });
      noted?.();
    });
    waiting.catch(() => undefined);
    await Promise.race([firstProgress, waiting.then(() => undefined), new Promise((r) => setTimeout(r, STEP_MS))]);

    const stop = await once(dial, "stop", { runId }, runCapability);
    say({ kind: "stop", ok: stop.ok, stopped: stop.ok && (stop.result as { stopped?: unknown }).stopped === true });
    const final = await waiting;
    say({ kind: "result-wait", status: final.ok ? (final.result as { status?: unknown }).status : "" });
    const read = await once(dial, "result", { runId, wait: false }, runCapability);
    say({ kind: "result-read", status: read.ok ? (read.result as { status?: unknown }).status : "" });
  } finally {
    await transport.close();
    say({ kind: "streams", processes: 0, streams: 0, findings: 0 });
  }
}

async function start(): Promise<void> {
  const [surface, argument] = process.argv.slice(2);
  const pipe = inheritedPrivateControl();
  if (!pipe) throw new Error("the second client needs its inherited private pipe");
  const { runId, runCapability } = await pipe.input();
  if (!runId || !runCapability) throw new Error("the second client received no pair on its private pipe");
  // The second client's OWN receipt of the handoff, on its private pipe (no bearer in it).
  await pipe.deliver({ acknowledged: runId });
  say({ kind: "staged", runId });
  await released();
  if (surface === "cli") return cliSurface(runId, runCapability);
  if (surface === "mcp" && argument) return mcpSurface(runId, runCapability, argument);
  if (surface === "library") return librarySurface(runId, runCapability);
  throw new Error(`unknown second-client surface ${JSON.stringify(surface)}`);
}

/**
 * Run the second client as a process. Its LAST observation (`streams`) is printed right
 * before it ends, so it exits only once its output is flushed (`exitFlushed`).
 */
export function main(): void {
  start().then(
    () => exitFlushed(0),
    (error: unknown) => {
      process.stderr.write(`second client failed: ${error instanceof Error ? error.message : String(error)}\n`);
      exitFlushed(1);
    },
  );
}

if (import.meta.main) main();
