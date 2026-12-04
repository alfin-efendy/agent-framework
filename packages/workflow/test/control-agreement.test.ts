import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decodeIpcFrame, encodeIpcFrame, IPC_PROTOCOL, parseRegistryEntry, serializeRegistryEntry } from "@afw/schemas";
import type { Grant, RunRegistryEntry, IpcRequestEnvelope, ProgressCard } from "@afw/schemas";
import { CredentialRegistry, mintRunCapability, receiveIpcRequest, RunRegistry, runRegistryEntryPath,
  runDir, isGcProtected, type IpcRequestChannel, type IpcRequestHandler, type RunHandoff } from "../src/index.ts";
import { tryAcquireRunLock } from "../src/supervisor/run-lock.ts";
import { freshWorkRoot } from "./helpers.ts";

const grant: Grant = { level: "read-only", tools: { allow: [], deny: [] }, network: "off" };
function frame(op: IpcRequestEnvelope["op"], id: string, params: object) {
  return encodeIpcFrame({ protocol: IPC_PROTOCOL, id, op, params });
}
function card(runId: string): ProgressCard {
  return { runId, entrypoint: "proof", tasks: [], stagesRemaining: 0, budget: null, worktrees: [], blockedCount: 0 };
}
function channel(overrides: Partial<IpcRequestChannel>): IpcRequestChannel {
  return { peer: { sameUser: true, user: "local" }, verify: async () => undefined,
    prepareHandoff: async () => undefined, send: async () => {}, ...overrides };
}

test("IPC schema frames reach the workflow handler and isolate concurrent waits", async () => {
  const handler: IpcRequestHandler = async (req, context) => {
    if (context.authority.kind !== "owner") throw new Error("wrong scope");
    await Promise.resolve();
    await context.progress(card(context.authority.runId));
    return { protocol: IPC_PROTOCOL, id: req.id, ok: true, result: context.authority.runId };
  };
  await Promise.all(["first", "second"].map(async id => {
    const notes: unknown[] = [];
    const transport = channel({ verify: async () => ({ kind: "owner", runId: "r", grant }),
      send: async bytes => { notes.push(decodeIpcFrame(bytes)); } });
    const reply = decodeIpcFrame(await receiveIpcRequest(frame("result", id, { runId: "r", wait: true }), transport, handler));
    expect(reply).toEqual({ protocol: IPC_PROTOCOL, id, ok: true, result: "r" });
    expect(notes).toEqual([{ protocol: IPC_PROTOCOL, kind: "progress", id, card: card("r") }]);
    const other = decodeIpcFrame(await receiveIpcRequest(frame("result", id, { runId: "other" }), transport, handler));
    expect(other).toMatchObject({ ok: false, error: { code: "unauthorized" } });
  }));
  const bytes = frame("status", "s", {});
  expect(() => decodeIpcFrame(bytes.subarray(1))).toThrow("length");
});

test("creation requires a checked private descriptor and a transferred capability authorizes the second client", async () => {
  let created = 0;
  const credentials = new CredentialRegistry();
  let transferred: RunHandoff | undefined;
  const creator = channel({ verify: async () => ({ kind: "creator", grant }) });
  const create: IpcRequestHandler = async (req, ctx) => {
    created++;
    const cap = mintRunCapability("new-run");
    credentials.registerRunCapability(cap);
    await ctx.handoff!.deliver({ runId: cap.runId, runCapability: cap.token });
    return { protocol: IPC_PROTOCOL, id: req.id, ok: true, result: { runId: cap.runId } };
  };
  const req = frame("run", "create", {});
  expect(decodeIpcFrame(await receiveIpcRequest(req, creator, create))).toMatchObject({ ok: false });
  expect(created).toBe(0);
  const reply = await receiveIpcRequest(req, { ...creator,
    prepareHandoff: async () => ({ deliver: async pair => { transferred = pair; } }),
  }, create);
  expect(decodeIpcFrame(reply)).toMatchObject({ ok: true, result: { runId: "new-run" } });
  expect(transferred).toBeDefined();
  expect(new TextDecoder().decode(reply)).not.toContain(transferred!.runCapability);
  const status: IpcRequestHandler = async r => ({ protocol: IPC_PROTOCOL, id: r.id, ok: true, result: "running" });
  for (const token of [undefined, transferred!.runCapability]) {
    const reader = channel({ verify: async () => credentials.verifyRunCapability("new-run", token)
      ? { kind: "owner", runId: "new-run", grant } : undefined });
    const result = decodeIpcFrame(await receiveIpcRequest(frame("status", "read", { runId: "new-run" }), reader, status));
    expect(result).toMatchObject({ ok: token !== undefined });
    const human = decodeIpcFrame(await receiveIpcRequest(frame("approve", "approve", { runId: "new-run" }), reader, status));
    expect(human).toMatchObject({ ok: false });
  }
});

// Plain Windows runs took 68.06, 53.09, 51.35 ms.
test("registry serializer and disk reader agree, and collection rechecks the locked row", async () => {
  const root = freshWorkRoot("registry");
  const registry = new RunRegistry(root);
  const entry: RunRegistryEntry = { runId: "r", entrypoint: "proof", lifecycle: "running", controlAddress: "local",
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
  await registry.put(entry);
  expect(await registry.get("r")).toEqual(parseRegistryEntry(serializeRegistryEntry(entry), "r"));
  expect(await registry.list()).toEqual([entry]);
  expect(await registry.removeIfTerminal("r")).toBe(false);
  const file = runRegistryEntryPath(root, "r");
  for (const invalid of [{ ...entry, runId: "other" }, { ...entry, lifecycle: "future-state" }, { ...entry, authority: "unexpected" }]) {
    writeFileSync(file, JSON.stringify(invalid));
    await expect(registry.removeIfTerminal("r")).rejects.toThrow();
    expect(existsSync(file)).toBe(true);
  }
  expect(isGcProtected("future-state")).toBe(true);
  await registry.put({ ...entry, lifecycle: "completed" });
  const release = tryAcquireRunLock(runDir(root, entry.runId))!;
  try { expect(await registry.removeIfTerminal("r")).toBe(false); } finally { release(); }
  expect(await registry.removeIfTerminal("r")).toBe(true);
  expect(await registry.get("r")).toBeUndefined();
}, 30_000);

test("all registry operations reject nonportable run IDs before touching the filesystem", async () => {
  const root = freshWorkRoot("segments");
  const registry = new RunRegistry(root);
  for (const id of ["", ".", "..", "a/b", "a\\b", "a:b", "nul.log", "AUX", "x.", "x ", "x\n", "x?", "com1.txt"]) {
    expect(() => runDir(root, id)).toThrow();
    await expect(registry.get(id)).rejects.toThrow();
    await expect(registry.removeIfTerminal(id)).rejects.toThrow();
  }
  expect(existsSync(join(root, "runs"))).toBe(false);
});

test("a redirected run directory cannot be opened or collected", async () => {
  const root = freshWorkRoot("registry-link");
  const registry = new RunRegistry(root);
  const external = freshWorkRoot("different-run");
  mkdirSync(join(root, "runs"));
  const link = join(root, "runs", "redirect");
  const sentinel = join(external, "sentinel");
  writeFileSync(sentinel, "outside the registry");
  symlinkSync(external, link, process.platform === "win32" ? "junction" : "dir");
  try {
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    await expect(registry.get("redirect")).rejects.toThrow("redirected");
    await expect(registry.removeIfTerminal("redirect")).rejects.toThrow("redirected");
  } finally {
    unlinkSync(link);
  }
  expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();
  expect(readdirSync(external)).toEqual(["sentinel"]);
  expect(readFileSync(sentinel, "utf8")).toBe("outside the registry");
});
