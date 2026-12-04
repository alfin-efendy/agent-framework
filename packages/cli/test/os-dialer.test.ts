import { afterEach, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { RunRegistry, createOsLocalTransport } from "@afw/workflow";
import { readDaemonAddress } from "../../../scripts/daemon-address.ts";
import { freshWorkRoot } from "../../workflow/test/helpers.ts";
import { spawnPrivateFixture } from "../../workflow/test/support/private-fixture.ts";
import { OsControlDialer, SupervisorClient } from "../src/index.ts";

// The wait for the detached daemon child to publish its address: the slowest plain wait took 540 ms on Windows,
// so the former 5 s was under ten times it.
const DAEMON_ADDRESS_MS = 30_000;

const DAEMON = fileURLToPath(new URL("../../workflow/test/_os-daemon.ts", import.meta.url));
const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});

// Plain: 977 / 991 / 973 ms on Windows, 1060 ms on WSL2; spawns processes, dials a socket.
test("the CLI dialler discovers a held run from the listener-selected address", async () => {
  const workRoot = freshWorkRoot("cli-os");
  const hostProof = randomBytes(32).toString("hex");
  const daemon = spawnPrivateFixture(DAEMON, [], {
    cwd: workRoot, env: { ...process.env, AFW_WORK_ROOT: workRoot },
  }, { hostProof });
  children.push(daemon);
  const deadline = Date.now() + DAEMON_ADDRESS_MS;
  let address: string | undefined;
  while (!address && Date.now() < deadline) {
    try { address = readDaemonAddress(workRoot); } catch { await Bun.sleep(10); }
  }
  expect(address).toBeDefined();

  const transport = createOsLocalTransport();
  const registry = new RunRegistry(workRoot);
  const client = new SupervisorClient({
    dialer: new OsControlDialer({ transport, creationAddress: address!, registry, hostProof }),
  });
  const params = {
    script: "async function run(){ return await agent('p'); }",
    scriptId: "cli-os", driverId: "claude-cli", args: null,
  };

  try {
    const unverified = new SupervisorClient({
      dialer: new OsControlDialer({ transport, creationAddress: address!, registry, hostProof: "proof-host" }),
    });
    await expect(unverified.createRun(params, undefined)).rejects.toMatchObject({ envelope: { code: "grant-evidence-missing" } });

    const refusedHandoff = await new OsControlDialer({
      transport, creationAddress: address!, registry, hostProof,
      privateDescriptor: async () => { throw new Error("fixture refused delivery"); },
    }).dialCreate();
    try {
      const reply = await refusedHandoff.client.request({
        protocol: "afw-ipc/1", id: randomUUID(), op: "run", params,
      }, {});
      expect(reply.error?.code).toBe("private-handoff-undelivered");
      await expect(refusedHandoff.handoff).rejects.toMatchObject({ envelope: { code: "private-handoff-undelivered" } });
    } finally {
      await refusedHandoff.client.close();
    }

    const { runId } = await client.createRun(params, undefined);
    expect((await registry.get(runId))?.controlAddress).toBe(address);
    let card = await client.status(runId);
    for (let i = 0; i < 100 && !card.tasks.some((task) => task.state === "running"); i++) {
      await Bun.sleep(10);
      card = await client.status(runId);
    }
    expect(card.runId).toBe(runId);
    expect(card.tasks.some((task) => task.state === "running")).toBe(true);
    expect((await client.stop(runId)).stopped).toBe(true);
  } finally {
    await transport.close();
  }
}, DAEMON_ADDRESS_MS + 30_000);
