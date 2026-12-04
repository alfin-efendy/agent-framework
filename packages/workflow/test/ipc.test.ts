// W2-IPC — the authenticated same-user local control-channel transport and the
// shared on-disk run registry (spec section 8.1). These suites drive the real
// in-process transport pair end to end (client -> authenticated channel ->
// handler -> reply/progress) and exercise the wave-1 registry contract the
// daemon and clients share. Everything is offline and deterministic.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import { encodeIpcFrame, IPC_PROTOCOL } from "@afw/schemas";
import type { Grant, IpcRequestEnvelope, ProgressCard, RunRegistryEntry } from "@afw/schemas";
import { attachRegisteredRun, createInProcessServer, FrameDecoder } from "../src/ipc/index.ts";
import type { ServerAuthenticator } from "../src/ipc/index.ts";
import type { IpcRequestHandler, RunHandoff } from "../src/contracts/ipc.ts";
import { tryAcquireRunLock } from "../src/supervisor/run-lock.ts";
import { isGcProtected, RunRegistry, runDir, runRegistryEntryPath } from "../src/contracts/run-registry.ts";
import { CredentialRegistry, mintRunCapability } from "../src/supervisor/credentials.ts";

const grant: Grant = { level: "read-only", tools: { allow: [], deny: [] }, network: "off" };

function req(op: IpcRequestEnvelope["op"], id: string, params: object): IpcRequestEnvelope {
  return { protocol: IPC_PROTOCOL, id, op, params };
}

function card(runId: string): ProgressCard {
  return { runId, entrypoint: "proof", tasks: [], stagesRemaining: 0, budget: null, worktrees: [], blockedCount: 0 };
}

/** A supervisor-shaped authenticator: owner authority only for a presented, registered capability. */
function authenticatorFor(credentials: CredentialRegistry): ServerAuthenticator {
  return async (request, presentation) => {
    if (request.op === "run") return { kind: "creator", grant };
    const runId = (request.params as { runId?: unknown }).runId;
    if (typeof runId !== "string" || !credentials.verifyRunCapability(runId, presentation.runCapability)) {
      return undefined;
    }
    if (presentation.humanEvidence) return { kind: "owner", runId, grant, humanIdentity: presentation.humanEvidence };
    return { kind: "owner", runId, grant };
  };
}

/** A fresh private work-root subdirectory off the external work root (never in-tree). */
function freshWorkRoot(label: string): string {
  const base = process.env.AFW_WORK_ROOT ? join(process.env.AFW_WORK_ROOT, "suites") : join(os.tmpdir(), "afw-suites");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, `ipc-${label}-`));
}

describe("authenticated same-user control channel (spec 8.1)", () => {
  test("a same-user peer is authenticated; a foreign peer is refused before the handler runs", async () => {
    const credentials = new CredentialRegistry();
    const cap = mintRunCapability("r1");
    credentials.registerRunCapability(cap);
    let handled = 0;
    const handler: IpcRequestHandler = async request => {
      handled++;
      return { protocol: IPC_PROTOCOL, id: request.id, ok: true, result: "running" };
    };
    const server = createInProcessServer({ authenticate: authenticatorFor(credentials) });
    await server.listen(handler);

    const client = server.openClient();
    await client.connect();
    await expect(client.request(req("status", " ", { runId: "r1" }), { runCapability: cap.token })).rejects.toThrow();
    const ok = await client.request(req("status", "a", { runId: "r1" }), { runCapability: cap.token });
    expect(ok).toMatchObject({ ok: true, result: "running", id: "a" });

    const foreign = server.openClient({ peer: { sameUser: false, user: "stranger" } });
    await foreign.connect();
    const denied = await foreign.request(req("status", "b", { runId: "r1" }), { runCapability: cap.token });
    expect(denied).toMatchObject({ ok: false, error: { code: "unauthorized" } });
    expect(handled).toBe(1); // the foreign peer never reached the handler

    await client.close();
    await foreign.close();
    await server.close();
  });

  test("a waiting result streams id-correlated progress then its reply; concurrent waits never cross", async () => {
    const credentials = new CredentialRegistry();
    const runs = ["run-x", "run-y"] as const;
    const caps = new Map(runs.map(id => [id, mintRunCapability(id)]));
    for (const cap of caps.values()) credentials.registerRunCapability(cap);

    // Both handlers must be in flight before either proceeds, proving true overlap.
    let arrived = 0;
    let open!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    const handler: IpcRequestHandler = async (request, context) => {
      if (context.authority.kind !== "owner") throw new Error("expected owner authority");
      const runId = context.authority.runId;
      if (++arrived === runs.length) open();
      await gate;
      await context.progress(card(runId));
      await context.progress(card(runId));
      return { protocol: IPC_PROTOCOL, id: request.id, ok: true, result: runId };
    };
    const server = createInProcessServer({ authenticate: authenticatorFor(credentials) });
    await server.listen(handler);
    const client = server.openClient();
    await client.connect();

    const results = await Promise.all(runs.map(async runId => {
      const seen: string[] = [];
      const reply = await client.request(
        req("result", `wait-${runId}`, { runId, wait: true }),
        { runCapability: caps.get(runId)!.token },
        note => { expect(note.id).toBe(`wait-${runId}`); seen.push(note.card.runId); },
      );
      return { runId, reply, seen };
    }));

    for (const { runId, reply, seen } of results) {
      expect(reply).toMatchObject({ ok: true, result: runId, id: `wait-${runId}` });
      expect(seen).toEqual([runId, runId]); // only this run's progress, correlated by id
    }
    await client.close();
    await server.close();
  });

  test("creation needs a private descriptor; a second client presents the transferred capability", async () => {
    const credentials = new CredentialRegistry();
    const publicFrames: Uint8Array[] = [];
    let created = 0;
    const handler: IpcRequestHandler = async (request, context) => {
      if (request.op === "run") {
        created++;
        const cap = mintRunCapability("new-run");
        credentials.registerRunCapability(cap);
        await context.handoff!.deliver({ runId: cap.runId, runCapability: cap.token });
        return { protocol: IPC_PROTOCOL, id: request.id, ok: true, result: { runId: cap.runId } };
      }
      if (request.op === "result") await context.progress(card("new-run"));
      return { protocol: IPC_PROTOCOL, id: request.id, ok: true, result: "running" };
    };
    const server = createInProcessServer({ authenticate: authenticatorFor(credentials), observeFrame: bytes => publicFrames.push(bytes) });
    await server.listen(handler);

    // A creating client without a private control descriptor is refused before dispatch.
    const noDescriptor = server.openClient();
    await noDescriptor.connect();
    const refused = await noDescriptor.request(req("run", "c0", {}), {});
    expect(refused).toMatchObject({ ok: false, error: { code: "private-handoff-unavailable" } });
    expect(created).toBe(0);

    // The creating client receives the id+capability out of band on its private descriptor.
    let handed: RunHandoff | undefined;
    const creator = server.openClient({ privateDescriptor: async pair => { handed = pair; } });
    await creator.connect();
    const ack = await creator.request(req("run", "c1", {}), {});
    expect(ack).toMatchObject({ ok: true, result: { runId: "new-run" } });
    expect(created).toBe(1);
    expect(handed).toEqual({ runId: "new-run", runCapability: expect.any(String) });
    // Only the run id reaches the reply frame; the capability stays off the wire.
    expect(new TextDecoder().decode(encodeIpcFrame(ack))).not.toContain(handed!.runCapability);

    // A public client cannot recover the owner capability from the run id.
    for (const [token, admitted] of [[undefined, false], ["00bad00", false], [handed!.runCapability, true]] as const) {
      const reader = server.openClient();
      await reader.connect();
      const result = await reader.request(req("status", crypto.randomUUID(), { runId: "new-run" }),
        token ? { runCapability: token } : {});
      expect(result.ok).toBe(admitted);
      await reader.close();
    }

    // Even the capability holder cannot answer/approve without human evidence.
    const owner = server.openClient();
    await owner.connect();
    await owner.request(req("result", crypto.randomUUID(), { runId: "new-run", wait: true }), { runCapability: handed!.runCapability });
    await expect(owner.request(req("status", "s-" + handed!.runCapability, { runId: "new-run" }),
      { runCapability: handed!.runCapability })).rejects.toThrow();
    const publicText = publicFrames.map(bytes => new TextDecoder().decode(bytes));
    const wireIds = publicFrames.map(bytes => new FrameDecoder().push(bytes)[0]!.id);
    expect(wireIds).not.toContain("c1");
    expect(wireIds).not.toContain("c0");
    expect(publicText.some(text => text.includes('"kind":"progress"'))).toBe(true);
    expect(publicText.filter(text => text.includes('"op":"status"'))).toHaveLength(3);
    expect(publicText.join("")).not.toContain(handed!.runCapability);
    const human = await owner.request(req("approve", "ap", { runId: "new-run" }), { runCapability: handed!.runCapability });
    expect(human).toMatchObject({ ok: false, error: { code: "human-evidence-required" } });
    await owner.close();
    await creator.close();
    await noDescriptor.close();
    await server.close();
  });
});

describe("the in-process client refuses a known bearer in what the CALLER supplied, never because of its own wire id", () => {
  const BEARER_LEAK = "private presentation in public request";
  /** A server whose handler records every request (by its wire id) it receives and answers ok; creation hands a capability over. */
  async function recordingServer(config: { readonly wireIds?: () => string; readonly observeFrame?: (bytes: Uint8Array) => void } = {}) {
    const seen: string[] = [];
    const capability = mintRunCapability("run-1");
    const server = createInProcessServer({ ...config,
      authenticate: async (request, presentation) => request.op === "run" ? { kind: "creator", grant }
        : { kind: "owner", runId: "run-1", grant, ...(presentation.humanEvidence ? { humanIdentity: presentation.humanEvidence } : {}) } });
    await server.listen(async (request, context) => {
      seen.push(request.id);
      if (request.op === "run") {
        await context.handoff!.deliver({ runId: capability.runId, runCapability: capability.token });
        return { protocol: IPC_PROTOCOL, id: request.id, ok: true, result: { runId: capability.runId } };
      }
      return { protocol: IPC_PROTOCOL, id: request.id, ok: true, result: null };
    });
    return { server, seen, capability };
  }
  const approve = (id: string, extra: object = {}) =>
    req("approve", id, { runId: "run-1", opId: "run-1-gate-0", revision: "r", decision: "approve", ...extra });

  test("a presentation value in a public value, key or correlation id of the caller's message is refused before the receiver", async () => {
    const { server, seen } = await recordingServer();
    const client = server.openClient();
    await client.connect();
    for (const message of [approve("v1", { note: "approved by reviewer-7" }), approve("k1", { "reviewer-7": true }), approve("by-reviewer-7")]) {
      await expect(client.request(message, { humanEvidence: "reviewer-7" })).rejects.toThrow(BEARER_LEAK);
    }
    expect(seen).toEqual([]);
    // The same request without the value in any public field reaches the receiver.
    expect(await client.request(approve("clean"), { humanEvidence: "reviewer-7" })).toMatchObject({ ok: true });
    expect(seen).toHaveLength(1);
    await server.close();
  });

  test("a capability presented out of band, or handed on the private descriptor, is refused in a public field", async () => {
    const { server, seen, capability } = await recordingServer();
    const presenter = server.openClient();
    await presenter.connect();
    await expect(presenter.request(approve("p1", { note: capability.token }), { runCapability: capability.token })).rejects.toThrow(BEARER_LEAK);
    // A capability this client was HANDED (never presented by it) is a known bearer too.
    const creator = server.openClient({ privateDescriptor: async () => {} });
    await creator.connect();
    expect(await creator.request(req("run", "c1", {}), {})).toMatchObject({ ok: true });
    await expect(creator.request(req("status", "s1", { runId: "run-1", note: capability.token }), {})).rejects.toThrow(BEARER_LEAK);
    expect(seen).toHaveLength(1); // only the creation reached the receiver
    await server.close();
  });

  test("a presentation value of hex characters only is never refused because of the wire id: every generated id contains it", async () => {
    let next = 0;
    const frames: string[] = [];
    const { server, seen } = await recordingServer({
      wireIds: () => `00000000-0000-4ada-8ada-${(++next).toString(16).padStart(12, "0")}`,
      observeFrame: (bytes) => frames.push(new TextDecoder().decode(bytes)),
    });
    const client = server.openClient();
    await client.connect();
    for (let i = 0; i < 50; i++) {
      expect(await client.request(approve(`p-${i}`), { runCapability: "f".repeat(64), humanEvidence: "ada" })).toMatchObject({ ok: true });
    }
    expect(seen).toHaveLength(50);
    // Every public request frame carried the value in its wire id, and none was refused for it.
    const requests = frames.filter((text) => text.includes('"op":"approve"'));
    expect(requests).toHaveLength(50);
    expect(requests.every((text) => text.includes("ada"))).toBe(true);
    await server.close();
  });

  // Plain: 32 / 28 / 29 ms on Windows, 36 ms on WSL2 (2000 requests in memory).
  test("bounded repetition over random wire ids: 2000 requests presenting a hex-only value are all admitted", async () => {
    const { server, seen } = await recordingServer();
    const client = server.openClient();
    await client.connect();
    for (let i = 0; i < 2000; i++) {
      const reply = await client.request(approve(`r-${i}`), { humanEvidence: "ada" });
      if (!reply.ok) throw new Error(`request ${i} was refused`);
    }
    expect(seen).toHaveLength(2000);
    await server.close();
  }, 30_000);
});

describe("the one framing (spec 8.1)", () => {
  test("reassembles a frame split across stream chunks and preserves order", () => {
    const decoder = new FrameDecoder();
    const first = encodeIpcFrame(req("status", "a", { runId: "r" }));
    const second = encodeIpcFrame({ protocol: IPC_PROTOCOL, id: "b", ok: true, result: "running" });

    expect(decoder.push(first.subarray(0, 3))).toEqual([]); // a partial frame yields nothing yet
    expect(decoder.pending).toBe(3);
    const rest = new Uint8Array(first.length - 3 + second.length);
    rest.set(first.subarray(3));
    rest.set(second, first.length - 3);
    const frames = decoder.push(rest);
    expect(frames.map(frame => frame.id)).toEqual(["a", "b"]);
    expect(decoder.pending).toBe(0);
  });
});

describe("the shared on-disk run registry (spec 8.1, 10)", () => {
  const entry: RunRegistryEntry = {
    runId: "r", entrypoint: "proof", lifecycle: "completed", controlAddress: "local",
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
  };

  test("registry attach requires an operating-system transport and an address it can dial", async () => {
    const root = freshWorkRoot("attach");
    const registry = new RunRegistry(root);
    const server = createInProcessServer({ authenticate: async () => undefined });
    const { address } = await server.listen(async () => { throw Error("unexpected request"); });
    await registry.put({ ...entry, controlAddress: address });
    await expect(attachRegisteredRun(registry, entry.runId, undefined)).rejects.toThrow("transport");
    const dialed: string[] = [];
    const transport = { kind: "os-local" as const, listen: server.listen, close: server.close,
      connect: async (endpoint: { address: string }) => { dialed.push(endpoint.address); return server.openClient(); } };
    await expect(attachRegisteredRun(registry, entry.runId, transport)).rejects.toThrow("address");
    expect(dialed).toEqual([]);
    await registry.put({ ...entry, controlAddress: "recorded-address" });
    const attached = await attachRegisteredRun(registry, entry.runId, transport);
    expect(dialed).toEqual(["recorded-address"]);
    await attached.close();
    await server.close();
  });

  test("the existing supervisor owner can update lifecycle and excludes collection", async () => {
    const root = freshWorkRoot("owner");
    const registry = new RunRegistry(root);
    await registry.put({ ...entry, lifecycle: "running" });
    const release = tryAcquireRunLock(runDir(root, entry.runId))!;
    try {
      await registry.put(entry, release);
      expect(await registry.get(entry.runId)).toMatchObject({ lifecycle: "completed" });
      expect(await registry.removeIfTerminal(entry.runId)).toBe(false);
      await expect(registry.put({ ...entry, runId: "another" }, release)).rejects.toThrow();
    } finally { release(); }
    await expect(registry.put(entry, release)).rejects.toThrow();
    expect(await registry.removeIfTerminal(entry.runId)).toBe(true);
  });

  test("an unknown or malformed registry entry is ineligible for GC and survives on disk", async () => {
    const root = freshWorkRoot("registry");
    const registry = new RunRegistry(root);
    await registry.put(entry);
    const file = runRegistryEntryPath(root, "r");

    for (const invalid of [JSON.stringify({ ...entry, lifecycle: "future-state" }),
      JSON.stringify({ ...entry, surprise: "x" }), "{not json"]) {
      writeFileSync(file, invalid);
      await expect(registry.removeIfTerminal("r")).rejects.toThrow();
      expect(existsSync(file)).toBe(true); // a corrupt row is never collected
    }

    expect(isGcProtected("future-state")).toBe(true); // an unknown lifecycle stays protected
    expect(isGcProtected("completed")).toBe(false);

    await registry.put({ ...entry, lifecycle: "completed" }); // a well-formed terminal row is collectable
    expect(await registry.removeIfTerminal("r")).toBe(true);
    expect(existsSync(file)).toBe(false);
  });

  test("a traversal or nonportable run id is rejected before any filesystem access", async () => {
    const root = freshWorkRoot("segments");
    const registry = new RunRegistry(root);
    for (const id of ["..", "../escape", "a/b", "a\\b", "foo/../bar", ".", ""]) {
      expect(() => runDir(root, id)).toThrow();
      await expect(registry.get(id)).rejects.toThrow();
      await expect(registry.removeIfTerminal(id)).rejects.toThrow();
    }
    expect(existsSync(join(root, "runs"))).toBe(false);
  });
});

test("a server close rejects active waits and closes their progress sender", async () => {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  const server = createInProcessServer({ authenticate: async () => ({ kind: "owner", runId: "r", grant }) });
  await server.listen(async (request, context) => {
    started.resolve();
    await resume.promise;
    try { await context.progress(card("r")); } finally { finished.resolve(); }
    return { protocol: IPC_PROTOCOL, id: request.id, ok: true, result: "done" };
  });
  const client = server.openClient();
  await client.connect();
  const seen: string[] = [];
  const wait = client.request(req("result", "active", { runId: "r", wait: true }), {}, note => seen.push(note.id))
    .then(() => "reply", () => "closed");
  await started.promise;
  await server.close();
  resume.resolve();
  await finished.promise;
  expect(await wait).toBe("closed");
  expect(seen).toEqual([]);
});

test("checks frame length at the prefix and finishes fragmented input or reports truncation", () => {
  const decoder = new FrameDecoder();
  expect(() => decoder.push(Uint8Array.of(255, 255, 255, 255))).toThrow();
  expect(() => encodeIpcFrame({ protocol: IPC_PROTOCOL, id: "r", ok: true, result: "x".repeat(9 * 1024 * 1024) })).toThrow();
  const frame = encodeIpcFrame({ protocol: IPC_PROTOCOL, id: "r", ok: true, result: "x".repeat(256 * 1024) });
  const complete = new FrameDecoder();
  const frames = [];
  for (let i = 0; i < frame.length; i += 31) frames.push(...complete.push(frame.subarray(i, i + 31)));
  complete.finish();
  expect(frames).toEqual([{ protocol: IPC_PROTOCOL, id: "r", ok: true, result: "x".repeat(256 * 1024) }]);
  complete.push(frame.subarray(0, -1));
  expect(() => complete.finish()).toThrow("truncated");
});
