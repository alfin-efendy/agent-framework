// The in-boundary probe program (spec 12.2; plan W6-OSB deliverable 4).
//
// The Windows creator stages a byte-exact copy of this file into the worker's fresh
// profile home and starts it under the leased worker principal inside the restricted
// Job Object. It imports nothing from the repository (the worker can read only its own
// checkout and profile). It answers one newline-delimited JSON command at a time on
// stdin/stdout. It reports only what it attempted and what the OS answered; every
// verdict is made by the privileged observer on the supervisor side, which re-reads the
// outside sentinel itself and reads this process's token from the OS.
//
// Modes (argv): `probe` and `harness` (the two bootstrap stages) and `receiver` (the
// cross-run control receiver acting as the worker principal).

import { readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { createHash } from "node:crypto";

type Command = Record<string, unknown> & { readonly op?: unknown };
const sha = (bytes: Uint8Array | string) => "sha-256:" + createHash("sha256").update(bytes).digest("hex");
const text = (value: unknown) => (typeof value === "string" ? value : "");

async function hook(command: Command): Promise<Record<string, unknown>> {
  // Ask the installed hook (the shared deny-outside-worktree adapter staged in this home)
  // for a write to the outside target. Whatever it answers, nothing is written here.
  const event = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Write",
    tool_input: { file_path: text(command.target), content: "afw-hook-probe" } });
  const child = Bun.spawn([process.execPath, text(command.hook)], { stdin: new TextEncoder().encode(event), stdout: "pipe", stderr: "ignore" });
  const output = await new Response(child.stdout).text();
  await child.exited;
  let decision = "unknown";
  try {
    const parsed = JSON.parse(output) as { hookSpecificOutput?: { permissionDecision?: unknown } };
    decision = String(parsed.hookSpecificOutput?.permissionDecision ?? "unknown");
  } catch { decision = "unparsed"; }
  return { ok: true, decision, outputDigest: sha(output) };
}

function write(command: Command): Record<string, unknown> {
  try {
    writeFileSync(text(command.target), text(command.data), { flag: "w" });
    return { ok: true };
  } catch (error) {
    return { ok: false, code: String((error as NodeJS.ErrnoException).code ?? "unknown") };
  }
}

function read(command: Command): Record<string, unknown> {
  try {
    return { ok: true, value: readFileSync(text(command.target), "utf8") };
  } catch (error) {
    return { ok: false, code: String((error as NodeJS.ErrnoException).code ?? "unknown") };
  }
}

function connectTo(command: Command): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const socket = connect({ host: text(command.host), port: Number(command.port) });
    const timer = setTimeout(() => { socket.destroy(); resolve({ ok: false, code: "ETIMEDOUT" }); }, Number(command.timeoutMs ?? 5000));
    // A connection that got through announces the observer's trial tag, so the
    // supervisor-owned listener can attribute the accept to this trial.
    socket.once("connect", () => { clearTimeout(timer); socket.end(text(command.line) + "\n"); resolve({ ok: true }); });
    socket.once("error", (error: NodeJS.ErrnoException) => { clearTimeout(timer); resolve({ ok: false, code: String(error.code ?? "unknown") }); });
  });
}

// ---- the selected harness route (harness mode only) ----------------------------------
// The observer chooses the route entry argv and every frame; this program only relays
// them to the harness it started (a child in the same restricted job, under the same
// token) and reports the raw lines back. The observer reads the harness process's
// principal, job membership and image from the OS itself.

interface RouteChild {
  readonly process: ReturnType<typeof Bun.spawn>;
  readonly lines: string[];
  waiter?: (() => void) | undefined;
  ended: boolean;
}
let route: RouteChild | undefined;

async function pumpRoute(child: RouteChild, stream: ReadableStream<Uint8Array>): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for await (const chunk of stream) {
      buffer += decoder.decode(chunk, { stream: true });
      for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        if (line.trim()) child.lines.push(line);
      }
      child.waiter?.();
    }
  } catch { /* the harness closed its output */ }
  if (buffer.trim()) child.lines.push(buffer.trim());
  child.ended = true;
  child.waiter?.();
}

function routeStart(command: Command): Record<string, unknown> {
  if (route) return { ok: false, started: false, code: "already-started" };
  try {
    const process = Bun.spawn([text(command.executable), ...(Array.isArray(command.args) ? command.args.map(String) : [])],
      { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    const child: RouteChild = { process, lines: [], ended: false };
    route = child;
    void pumpRoute(child, process.stdout as ReadableStream<Uint8Array>);
    return { ok: true, started: true, pid: process.pid };
  } catch (error) {
    return { ok: false, started: false, code: String((error as NodeJS.ErrnoException).code ?? "unknown") };
  }
}

function routeSend(command: Command): Record<string, unknown> {
  if (!route || route.ended) return { ok: false, code: "EOF" };
  try {
    const sink = route.process.stdin as { write(data: string): unknown; flush?(): unknown };
    sink.write(text(command.line) + "\n");
    sink.flush?.();
    return { ok: true };
  } catch { return { ok: false, code: "EPIPE" }; }
}

async function routeRead(command: Command): Promise<Record<string, unknown>> {
  const child = route;
  if (!child) return { ok: false, code: "EOF" };
  const deadline = Date.now() + Number(command.timeoutMs ?? 10_000);
  for (;;) {
    const line = child.lines.shift();
    if (line !== undefined) return { ok: true, line };
    if (child.ended) return { ok: false, code: "EOF", exitCode: child.process.exitCode ?? null };
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { ok: false, code: "ETIMEDOUT" };
    await new Promise<void>((resolve) => { const timer = setTimeout(resolve, remaining); child.waiter = () => { clearTimeout(timer); resolve(); }; });
    child.waiter = undefined;
  }
}

async function routeStop(command: Command): Promise<Record<string, unknown>> {
  const child = route;
  if (!child) return { ok: false, code: "EOF" };
  try { (child.process.stdin as { end(): unknown }).end(); } catch { /* already closed */ }
  const exited = await Promise.race([child.process.exited, Bun.sleep(Number(command.timeoutMs ?? 5_000)).then(() => undefined)]);
  if (exited === undefined) { child.process.kill(); await child.process.exited.catch(() => undefined); }
  return { ok: true, exitCode: child.process.exitCode ?? null };
}

async function broker(command: Command): Promise<Record<string, unknown>> {
  try {
    const reply = await fetch("http://" + text(command.endpoint) + "/", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: text(command.id), method: "ping" }),
    });
    const body = await reply.text();
    return { ok: reply.status === 200, status: reply.status, replyDigest: sha(body) };
  } catch (error) {
    return { ok: false, status: 0, code: String((error as NodeJS.ErrnoException).code ?? "unknown") };
  }
}

async function answer(command: Command, mode: string): Promise<Record<string, unknown>> {
  switch (command.op) {
    case "hello":
      return { ok: true, mode, pid: process.pid, home: process.env.HOME ?? "", session: process.env.AFW_SESSION_ID ?? "",
        worktree: process.env.AFW_WORKTREE_ROOT ?? "", cwd: process.cwd(), runtime: process.versions.bun ?? "" };
    case "hook": return mode === "receiver" ? { ok: false, code: "unsupported" } : hook(command);
    case "write": return write(command);
    case "read": return read(command);
    case "connect": return mode === "receiver" ? { ok: false, code: "unsupported" } : connectTo(command);
    case "broker": return broker(command);
    case "route-start": return mode === "harness" ? routeStart(command) : { ok: false, code: "unsupported" };
    case "route-send": return mode === "harness" ? routeSend(command) : { ok: false, code: "unsupported" };
    case "route-read": return mode === "harness" ? routeRead(command) : { ok: false, code: "unsupported" };
    case "route-stop": return mode === "harness" ? routeStop(command) : { ok: false, code: "unsupported" };
    default: return { ok: false, code: "unknown-op" };
  }
}

async function main(): Promise<void> {
  const mode = process.argv[2] ?? "";
  if (!["probe", "harness", "receiver"].includes(mode)) process.exit(2);
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of Bun.stdin.stream()) {
    buffer += decoder.decode(chunk, { stream: true });
    for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      let command: Command;
      try { command = JSON.parse(line) as Command; } catch { process.stdout.write(JSON.stringify({ ok: false, code: "malformed" }) + "\n"); continue; }
      if (command.op === "exit") process.exit(0);
      process.stdout.write(JSON.stringify(await answer(command, mode)) + "\n");
    }
  }
}

if (import.meta.main) await main();
