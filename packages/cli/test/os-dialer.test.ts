// The shipped CLI client drives a DETACHED daemon over the real OS-local transport
// (spec 8.1/8.2). This proves the production path end to end: the CLI's
// `SupervisorClient`, dialing through the production `OsControlDialer`, creates a run on
// a SEPARATE daemon process over a named pipe / unix socket, receives the capability on
// the private descriptor, and then reads and stops the still-running run — never
// constructing an in-process supervisor. The run is resolved through the shared on-disk
// run registry, exactly as a second `afw` invocation would resolve it.

import { afterEach, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { RunRegistry, createOsLocalTransport } from "@afw/workflow";
import { OsControlDialer, SupervisorClient } from "../src/index.ts";

const DAEMON = fileURLToPath(new URL("../../workflow/test/_os-daemon.ts", import.meta.url));

const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});

function workRootDir(): string {
  const base = process.env.AFW_WORK_ROOT ? path.join(process.env.AFW_WORK_ROOT, "suites") : path.join(os.tmpdir(), "afw-suites");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(path.join(base, "cli-os-"));
}

async function waitForFile(file: string, child: ChildProcess): Promise<string> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      const text = readFileSync(file, "utf8");
      if (text) return text;
    }
    await Bun.sleep(15);
  }
  throw new Error(`daemon address did not appear (exit=${child.exitCode}/${child.signalCode})`);
}

test("the CLI SupervisorClient creates, reads and stops a run on a detached daemon over the OS transport", async () => {
  const workRoot = workRootDir();
  const addressFile = path.join(workRoot, "control.addr");
  const address = process.platform === "win32"
    ? `\\\\.\\pipe\\afw-cli-${randomUUID()}`
    : path.join(workRoot, "control.sock");

  const systemRoot = process.env.SystemRoot;
  const daemon = spawn(process.execPath, ["--no-env-file", DAEMON, workRoot, addressFile, address], {
    cwd: workRoot,
    env: {
      ...(process.platform === "win32" && systemRoot ? { SystemRoot: systemRoot } : {}),
      AFW_WORK_ROOT: workRoot, TMPDIR: workRoot, TEMP: workRoot, TMP: workRoot,
    },
    stdio: ["ignore", "ignore", "inherit"], windowsHide: true,
  });
  children.push(daemon);
  const published = (await waitForFile(addressFile, daemon)).trim();
  expect(published).toBe(address); // the daemon published the address it listens on

  const transport = createOsLocalTransport();
  const client = new SupervisorClient({
    dialer: new OsControlDialer({
      transport,
      creationAddress: address,
      registry: new RunRegistry(workRoot),
      hostEvidence: "proof-host",
    }),
  });

  try {
    // Create a run on the detached daemon; the capability arrives on the private descriptor.
    const { runId } = await client.createRun(
      { script: "async function run(){ return await agent('p'); }", scriptId: "cli-os", driverId: "record", args: null },
      "proof-host",
    );
    expect(runId).toBeTruthy();

    // Read the still-running run cross-process (resolved via the shared registry).
    let card: Awaited<ReturnType<SupervisorClient["status"]>> | undefined;
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      card = await client.status(runId);
      if (card.tasks.some((task) => task.state === "running")) break;
      await Bun.sleep(15);
    }
    expect(card?.runId).toBe(runId);
    expect(card?.tasks.some((task) => task.state === "running")).toBe(true);

    // Stop it cross-process with the held capability.
    const stopped = await client.stop(runId);
    expect(stopped.stopped).toBe(true);
  } finally {
    await transport.close();
  }
}, 30_000);
