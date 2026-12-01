// The OFFLINE cross-PROCESS detachment proof over the REAL OS-local transport
// (spec 8.1/8.4). Unlike the in-process detached-client proof (which simulates the
// detachment in one process), this drives THREE real processes over a real named pipe
// / unix socket:
//
//   1. a DAEMON process composes the real supervisor + IPC server + MCP family on the
//      OS-local transport, holds each dispatch open, and publishes its listening
//      address (chosen by the listener) to a file;
//   2. a CREATOR process dials it, attests the host at the connection, creates two held
//      runs, captures each capability on its PRIVATE descriptor, writes the transferred
//      authority out of band, and EXITS; then
//   3. THIS test process — a fresh second client with no prior connection — drives a
//      still-running run using ONLY the transferred capability: it reads the running
//      card, is denied by the run id alone and by another run's capability, and stops it.
//
// The real-HARNESS cross-process proof (a live agent worker under OS confinement) stays
// GATE-3 / wave 6 (the recording driver stands in for the worker here); this proves the
// transport, the detachment and the authority model cross-process, offline.

import { afterEach, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { IPC_PROTOCOL } from "@afw/schemas";
import { createOsLocalTransport, type IpcClientTransport, type IpcRequest } from "../src/index.ts";
import { freshWorkRoot } from "./helpers.ts";

const DAEMON = fileURLToPath(new URL("./_os-daemon.ts", import.meta.url));
const CREATOR = fileURLToPath(new URL("./_os-creator.ts", import.meta.url));

const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});

function childEnv(workRoot: string): NodeJS.ProcessEnv {
  const systemRoot = process.env.SystemRoot;
  return {
    ...(process.platform === "win32" && systemRoot ? { SystemRoot: systemRoot } : {}),
    AFW_WORK_ROOT: workRoot, TMPDIR: workRoot, TEMP: workRoot, TMP: workRoot,
  };
}

function spawnFixture(fixture: string, args: string[], workRoot: string): ChildProcess {
  const child = spawn(process.execPath, ["--no-env-file", fixture, ...args], {
    cwd: workRoot, env: childEnv(workRoot), stdio: ["ignore", "ignore", "inherit"], windowsHide: true,
  });
  children.push(child);
  return child;
}

async function waitForFile(file: string, child: ChildProcess, label: string): Promise<string> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      const text = readFileSync(file, "utf8");
      if (text) return text;
    }
    await Bun.sleep(15);
  }
  throw new Error(`${label} did not appear (child exit=${child.exitCode}/${child.signalCode})`);
}

function waitForExit(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
}

const req = (id: string, op: string, params: Record<string, unknown>): IpcRequest =>
  ({ protocol: IPC_PROTOCOL, id, op, params } as IpcRequest);

test("a run created in one process is driven from a SECOND process over the real OS transport; id alone and another run's capability are denied", async () => {
  const workRoot = freshWorkRoot("os-detached");
  const addressFile = `${workRoot}/control.addr`;
  const handoffFile = `${workRoot}/handoff.json`;

  // 1. Start the detached daemon and read its published (listener-chosen) address.
  const daemon = spawnFixture(DAEMON, [workRoot, addressFile], workRoot);
  const address = (await waitForFile(addressFile, daemon, "daemon address")).trim();
  expect(address).toBeTruthy();
  expect(address.startsWith("afw-ipc-inproc:")).toBe(false); // a REAL OS endpoint, not the in-process pair

  // 2. The creator creates two held runs, hands the capabilities off privately, and exits.
  const creator = spawnFixture(CREATOR, [address, handoffFile], workRoot);
  const creatorExit = await waitForExit(creator);
  expect(creatorExit.code).toBe(0); // the creator process is GONE before we drive the run
  const handoff = JSON.parse(readFileSync(handoffFile, "utf8")) as {
    a: { runId: string; capability: string }; b: { runId: string; capability: string };
  };
  expect(handoff.a.runId).not.toBe(handoff.b.runId);

  // 3. A fresh second client (this process) drives run A with ONLY the transferred capability.
  const transport = createOsLocalTransport();
  let client: IpcClientTransport | undefined;
  try {
    client = await transport.connect({ address });
    await client.connect();

    // The still-running run is readable cross-process with the capability.
    let card: { runId?: string; tasks?: Array<{ state?: string }> } | undefined;
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const reply = await client.request(req("s1", "status", { runId: handoff.a.runId }), { runCapability: handoff.a.capability });
      expect(reply.ok).toBe(true);
      card = reply.result as { runId?: string; tasks?: Array<{ state?: string }> };
      if (card.tasks?.some((task) => task.state === "running")) break;
      await Bun.sleep(15);
    }
    expect(card?.runId).toBe(handoff.a.runId);
    // The held dispatch shows a running task — a LIVE run, driven after its creator exited.
    expect(card?.tasks?.some((task) => task.state === "running")).toBe(true);

    // The run id ALONE (no capability) is denied — a second client cannot recover owner
    // authority from a run id (8.1).
    const idAlone = await client.request(req("s2", "status", { runId: handoff.a.runId }), {});
    expect(idAlone.ok).toBe(false);
    expect(idAlone.error?.code).toBe("unauthorized");

    // ANOTHER run's capability is denied against run A (the capability is bound to its run).
    const wrongCap = await client.request(req("s3", "status", { runId: handoff.a.runId }), { runCapability: handoff.b.capability });
    expect(wrongCap.ok).toBe(false);
    expect(wrongCap.error?.code).toBe("unauthorized");

    // An UNATTESTED connection (no host evidence at connect) is refused a top-level
    // ceiling over the real transport — the ceiling is derived from the connection
    // session the listener installs, never a self-asserted wire string (#2 / spec 7.6).
    const unattested = await transport.connect({ address }, { privateDescriptor: async () => {} });
    await unattested.connect();
    const refusedCreate = await unattested.request(
      req("u1", "run", { script: "async function run(){ return 1; }", scriptId: "x", driverId: "record" }), {});
    expect(refusedCreate.ok).toBe(false);
    expect(refusedCreate.error?.code).toBe("grant-evidence-missing");
    await unattested.close();

    // Cross-process control: the transferred capability stops the run.
    const stopped = await client.request(req("s4", "stop", { runId: handoff.a.runId }), { runCapability: handoff.a.capability });
    expect(stopped.ok).toBe(true);
    expect((stopped.result as { stopped: boolean }).stopped).toBe(true);
  } finally {
    await client?.close();
    await transport.close();
  }
}, 30_000);
