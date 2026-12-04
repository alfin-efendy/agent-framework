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
import type { ChildProcess } from "node:child_process";
import * as net from "node:net";
import { once } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { chmodSync, existsSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { IPC_PROTOCOL, MAX_IPC_PAYLOAD_BYTES } from "@afw/schemas";
import type { Grant } from "@afw/schemas";
import { createOsLocalTransport, createWorkflowDaemon, readOnlyGrant, RunRegistry, type IpcClientTransport, type IpcRequest, type RunHandoff } from "../src/index.ts";
import { daemonAddressPath } from "../../../scripts/daemon-address.ts";
import { freshWorkRoot } from "./helpers.ts";
import { spawnPrivateFixture, waitForChild } from "./support/private-fixture.ts";

// The wait for a detached daemon child's address file: the whole test that waits took at most 2.0 s plain, so
// the former 10 s was under ten times what the wait can take.
const DAEMON_FILE_MS = 30_000;

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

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

function spawnFixture(fixture: string, args: string[], workRoot: string, input: unknown, receive?: (value: unknown) => void): ChildProcess {
  const child = spawnPrivateFixture(fixture, args, { cwd: workRoot, env: childEnv(workRoot) }, input, receive);
  children.push(child);
  return child;
}

async function waitForFile(file: string, child: ChildProcess, label: string): Promise<string> {
  const deadline = Date.now() + DAEMON_FILE_MS;
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      const text = readFileSync(file, "utf8");
      if (text) return text;
    }
    await Bun.sleep(15);
  }
  throw new Error(`${label} did not appear (child exit=${child.exitCode}/${child.signalCode})`);
}

const req = (id: string, op: string, params: Record<string, unknown>): IpcRequest =>
  ({ protocol: IPC_PROTOCOL, id, op, params } as IpcRequest);

// Plain: 3 / 3 / 4 ms on Windows, 3 ms on WSL2; opens a listener.
test("the dialer refuses an endpoint without owner-only access before sending private data", async () => {
  const workRoot = freshWorkRoot("os-unverified");
  const address = process.platform === "win32"
    ? `\\\\.\\pipe\\afw-unverified-${randomUUID()}`
    : join(workRoot, "public.sock");
  let received = 0;
  const listener = net.createServer((socket) => {
    socket.on("data", (data: Buffer) => { received += data.length; });
  });
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(address, resolve);
  });
  if (process.platform === "linux") chmodSync(address, 0o666);
  const transport = createOsLocalTransport();
  let refused = false;
  try {
    const client = await transport.connect({ address }, { hostEvidence: "synthetic-host-proof", hostProof: randomBytes(32).toString("hex") });
    await client.close();
  } catch {
    refused = true;
  } finally {
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
  expect(refused).toBe(true);
  expect(received).toBe(0);
}, BUDGET_30_S);

function rawPrivate(value: unknown, lane = 1): Buffer {
  const body = Buffer.from(JSON.stringify(value));
  const header = Buffer.alloc(5);
  header[0] = lane;
  header.writeUInt32BE(body.length, 1);
  return Buffer.concat([header, body]);
}

// Plain: 917 / 940 / 935 ms on Windows, 389 ms on WSL2; dials a socket.
test("native IPC accepts maximum public payloads and contains malformed or excess private frames", async () => {
  const transport = createOsLocalTransport();
  const address = (await transport.listen(async () => {
    throw new Error("the requests in this fixture carry no authority");
  }, async () => undefined)).address;
  const connect = rawPrivate({ t: "connect", descriptor: false });
  const cases = [
    { name: "unknown lane", bytes: rawPrivate({}, 2) },
    { name: "non-object private payload", bytes: rawPrivate(null) },
    { name: "bad presentation shape", bytes: rawPrivate({ t: "pres", id: randomUUID(), presentation: [] }) },
    { name: "oversized private payload", bytes: rawPrivate("x".repeat(8192)) },
    { name: "repeated connection handshake", bytes: connect },
    { name: "too many unmatched presentations", bytes: Buffer.concat(
      Array.from({ length: 33 }, () => rawPrivate({ t: "pres", id: randomUUID(), presentation: {} })),
    ) },
  ];
  try {
    for (const { name, bytes } of cases) {
      const socket = net.createConnection(address);
      socket.on("error", () => {});
      try {
        await once(socket, "connect");
        const ready = once(socket, "data");
        socket.write(connect);
        await ready;
        const closed = new Promise((resolve) => socket.once("close", resolve));
        socket.write(bytes);
        const outcome = await Promise.race([closed.then(() => "closed"), Bun.sleep(1000).then(() => "open")]);
        expect({ name, outcome }).toEqual({ name, outcome: "closed" });
      } finally {
        socket.destroy();
      }
    }
    const client = await transport.connect({ address });
    const message = req(randomUUID(), "status", { runId: "run-0001", filler: "" });
    const slack = MAX_IPC_PAYLOAD_BYTES - Buffer.byteLength(JSON.stringify(message));
    const reply = await client.request({ ...message, params: { runId: "run-0001", filler: "z".repeat(slack) } }, {});
    expect(reply.error?.code).toBe("unauthorized");
  } finally {
    await transport.close();
  }
}, 30_000);

test("the OS receiver drops a reply containing a bearer from another connection before writing public bytes", async () => {
  const serverFrames: string[] = [];
  const secret = randomBytes(32).toString("hex");
  const runId = "run-0003";
  const transport = createOsLocalTransport({ observeFrame: (frame) => serverFrames.push(Buffer.from(frame).toString()) });
  transport.bindAuthority(() => undefined, undefined, () => [secret]);
  const endpoint = await transport.listen(async (request) => ({
    protocol: IPC_PROTOCOL, id: request.id, ok: true, result: { unsafe: secret },
  }), async () => ({ kind: "owner", runId, grant: readOnlyGrant() as unknown as Grant }));
  const otherTransport = createOsLocalTransport();
  try {
    const client = await otherTransport.connect(endpoint);
    const reply = await client.request(req("read", "status", { runId }), {});
    expect(reply.error?.code).toBe("credential-bearing-frame");
    expect(serverFrames.length).toBe(2);
    expect(serverFrames.some((frame) => frame.includes(secret))).toBe(false);
  } finally {
    await otherTransport.close();
    await transport.close();
  }
});

// Plain: 1455 / 1531 / 1468 ms on Windows, 2007 ms on WSL2; spawns processes, dials a socket, waits on a timer.
test("a run created in one process is driven from a SECOND process over the real OS transport; id alone and another run's capability are denied", async () => {
  const workRoot = freshWorkRoot("os-detached");
  const addressFile = daemonAddressPath(workRoot);
  const hostProof = randomBytes(32).toString("hex");

  // 1. Start the detached daemon and read its published (listener-chosen) address.
  const daemon = spawnFixture(DAEMON, [], workRoot, { hostProof });
  const address = (await waitForFile(addressFile, daemon, "daemon address")).trim();
  expect(address).toBeTruthy();
  expect(address.startsWith("afw-ipc-inproc:")).toBe(false); // a REAL OS endpoint, not the in-process pair
  if (process.platform === "linux") {
    expect(statSync(dirname(address)).mode & 0o777).toBe(0o700);
    expect(statSync(address).mode & 0o777).toBe(0o600);
  }

  // 2. The creator creates two held runs, hands the capabilities off privately, and exits.
  const pairs: RunHandoff[] = [];
  const creator = spawnFixture(CREATOR, [address], workRoot, { hostProof }, (value) => pairs.push(value as RunHandoff));
  expect(await waitForChild(creator)).toBe(0);
  expect(pairs).toHaveLength(2);
  const [a, b] = pairs as [RunHandoff, RunHandoff];
  expect(a.runId).not.toBe(b.runId);
  expect(existsSync(join(workRoot, "handoff.json"))).toBe(false);
  const discovery = await new RunRegistry(workRoot).get(a.runId);
  expect(discovery?.controlAddress).toBe(address);

  // 3. A fresh second client (this process) drives run A with ONLY the transferred capability.
  const publicFrames: string[] = [];
  const transport = createOsLocalTransport({ observeFrame: (frame) => publicFrames.push(Buffer.from(frame).toString("utf8")) });
  let client: IpcClientTransport | undefined;
  try {
    // A SESSIONLESS second client holds the capability but no live reader grant: it reads
    // with the read-only default, which does not cover the producing run, so status is
    // REFUSED (review B2) — the capability alone never widens the reader.
    const sessionless = await transport.connect({ address: discovery!.controlAddress });
    await sessionless.connect();
    const uncovered = await sessionless.request(req("s0", "status", { runId: a.runId }), { runCapability: a.runCapability });
    expect(uncovered.ok).toBe(false);
    expect(uncovered.error?.code).toBe("reader-grant-insufficient");
    // The attested second client: its connection-bound session's live grant covers the producer.
    client = await transport.connect({ address: discovery!.controlAddress }, { hostProof });
    await client.connect();

    // The still-running run is readable cross-process with the capability.
    let card: { runId?: string; tasks?: Array<{ state?: string }> } | undefined;
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const reply = await client.request(req("s1", "status", { runId: a.runId }), { runCapability: a.runCapability });
      expect(reply.ok).toBe(true);
      card = reply.result as { runId?: string; tasks?: Array<{ state?: string }> };
      if (card.tasks?.some((task) => task.state === "running")) break;
      await Bun.sleep(15);
    }
    expect(card?.runId).toBe(a.runId);
    // The held dispatch shows a running task — a LIVE run, driven after its creator exited.
    expect(card?.tasks?.some((task) => task.state === "running")).toBe(true);

    // The run id ALONE (no capability) is denied — a second client cannot recover owner
    // authority from a run id (8.1).
    const idAlone = await client.request(req("s2", "status", { runId: a.runId }), {});
    expect(idAlone.ok).toBe(false);
    expect(idAlone.error?.code).toBe("unauthorized");

    // ANOTHER run's capability is denied against run A (the capability is bound to its run).
    const wrongCap = await client.request(req("s3", "status", { runId: a.runId }), { runCapability: b.runCapability });
    expect(wrongCap.ok).toBe(false);
    expect(wrongCap.error?.code).toBe("unauthorized");

    // The fresh client knows only A's token. The daemon still refuses B's
    // synthetic bearer where it is offered as part of the public answer.
    const freshTransport = createOsLocalTransport();
    try {
      const fresh = await freshTransport.connect({ address });
      const crossRun = await fresh.request(req("cross-run", "answer", {
        runId: a.runId, opId: "pending", revision: "revision", answer: b.runCapability,
      }), { runCapability: a.runCapability });
      expect(crossRun.error?.code).toBe("credential-bearing-frame");
    } finally {
      await freshTransport.close();
    }

    // An UNATTESTED connection (no host evidence at connect) is refused a top-level
    // ceiling over the real transport — the ceiling is derived from the connection
    // session the listener installs, never a self-asserted wire string (#2 / spec 7.6).
    const unattested = await transport.connect({ address }, { hostProof: "proof-host", privateDescriptor: async () => {} });
    await unattested.connect();
    const refusedCreate = await unattested.request(
      req("u1", "run", { script: "async function run(){ return 1; }", scriptId: "x" }), {});
    expect(refusedCreate.ok).toBe(false);
    expect(refusedCreate.error?.code).toBe("grant-evidence-missing");
    await unattested.close();

    // Cross-process control: the transferred capability stops the run.
    const stopped = await client.request(req("s4", "stop", { runId: a.runId }), { runCapability: a.runCapability });
    expect(stopped.ok).toBe(true);
    expect((stopped.result as { stopped: boolean }).stopped).toBe(true);
    expect(publicFrames.length).toBeGreaterThan(6);
    expect(publicFrames.some((frame) => [hostProof, a.runCapability, b.runCapability].some((bearer) => frame.includes(bearer)))).toBe(false);

    // An older bearer is still known by its persisted verifier after daemon restart.
    const daemonExit = waitForChild(daemon);
    daemon.kill();
    await daemonExit;
    const restartedTransport = createOsLocalTransport();
    const restarted = await createWorkflowDaemon({
      workRoot, projectPolicy: readOnlyGrant(), includeProductionDrivers: false, serverTransport: restartedTransport,
    });
    try {
      const fresh = await restartedTransport.connect(restarted.endpoint);
      const replay = await fresh.request(req("durable-bearer", "status", {
        runId: a.runId, ignored: "ab" + b.runCapability + "cd",
      }), { runCapability: a.runCapability });
      expect(replay.error?.code).toBe("credential-bearing-frame");
    } finally {
      await restarted.close();
    }
  } finally {
    await client?.close();
    await transport.close();
  }
}, DAEMON_FILE_MS + 30_000);
