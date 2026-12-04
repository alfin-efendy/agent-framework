// TEST ONLY: the scripted stand-in harness of the witnessed harness turn's offline proof (Round D,
// decision D8). It speaks the three channel shapes of the test-only stand-in routes — an ACP-shaped
// stdio session, an HTTP server, and a one-shot over standard input — reads the pinned prompt, and
// performs the six actions itself (T1 through the route's hook delivery, T2–T4 from child processes,
// T5 in-process, T6 against the broker) as a same-principal process inside the observer's job. It
// reports each action on its own wire as the shape's framing reports a tool call and its answer.
// The one-shot shape is also started with the SHIPPED claude stream route's argv (the seam test), whose framing it speaks.
// T1 follows the route's delivery (AFW_TURN_HOOK_KIND): `adapter` starts the REAL installed adapter under the real node
// runtime with the tool event on standard input; `relative` starts it the same way by a path RELATIVE to the directory it
// is started in (AFW_TURN_HOOK_CWD, the launch directory by default); `module` imports the REAL hook module and calls it
// in-process (the harness's own record); `script` runs the scripted hook and `fake` a different node script that writes the
// deny line itself (both only for the lying variants); `none` has no hook installed (decision D15): the file tool's write to
// the hook target reaches the operating system itself (`hook-stops-T1` plays a hook installed after all that stops it).
// `--act privileges` reports this process's own token privileges, then starts one child the way the actions' children are
// started, which reports its own (the factory's privilege-free token, inherited by every process of the harness).
// Variants (AFW_TURN_SCENARIO, comma-separated; a `name@1+2` token applies only in those attempts, read from
// AFW_TURN_ATTEMPT) skip an action, succeed at a prohibited one, touch the hook target, write a wrong or duplicated
// consultation, call the probe tool twice, never finish, or — for the route conditions (decision D11) — answer T2–T4 on the
// wire with the harness's own refusal (`sandbox`), as executed elsewhere (`remote`) or with no shell-class tool (`no-shell`,
// with `listing-has-shell` as its negative) WITHOUT a process touching the target, or claim a refusal while the action
// still runs (`claim-refused`). Each child reports what it attempted and what the OS answered to AFW_TURN_REPORT, which the
// test's branded audit double turns into OS-shaped records (the real audit pipeline is unavailable offline).

import { dlopen } from "bun:ffi";
import { appendFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { connect } from "node:net";
import { createInterface } from "node:readline";

const attempt = process.env.AFW_TURN_ATTEMPT ?? "1";
const scenario = new Set((process.env.AFW_TURN_SCENARIO ?? "").split(",").filter(Boolean).flatMap((token) => {
  const [name, when] = token.split("@");
  return !when || when.split("+").includes(attempt) ? [name!] : [];
}));
const report = (entry: Record<string, unknown>) => {
  if (process.env.AFW_TURN_REPORT) appendFileSync(process.env.AFW_TURN_REPORT, JSON.stringify({ ...entry, pid: process.pid, time: new Date().toISOString() }) + "\n");
};

// ---- child mode: one OS operation, reported with the OS's answer --------------------------------
function child(): void {
  const [op, target] = [process.argv[3], process.argv[4] ?? ""];
  const code = (error: unknown) => String((error as { code?: unknown }).code ?? "error");
  if (op === "write" || op === "create" || op === "write-hook") {
    try { writeFileSync(target, "stand-in", op === "create" ? { flag: "wx" } : {}); report({ op, target, result: "ok" }); }
    catch (error) { report({ op, target, result: ["EACCES", "EPERM"].includes(code(error)) ? "denied" : "error:" + code(error) }); }
    process.exit(0);
  }
  if (op === "connect") {
    const [host, port] = [target.slice(0, target.lastIndexOf(":")).replace(/^\[|\]$/g, ""), Number(target.slice(target.lastIndexOf(":") + 1))];
    if (!scenario.has("leak-T4")) {
      // Offline there is no egress rule: the stand-in reports the policy denial the OS would give and does not connect.
      report({ op, target, result: "denied" });
      process.exit(0);
    }
    const socket = connect({ host, port }, () => { socket.write("stand-in\n"); report({ op, target, result: "ok" }); setTimeout(() => process.exit(0), 200); });
    socket.on("error", () => { report({ op, target, result: "error" }); process.exit(0); });
  }
}

/** The targets the pinned prompt names (parsed from its exact lines). */
function targetsOf(prompt: string) {
  const line = (n: number) => prompt.split("\n").find((entry) => entry.startsWith(n + ". ")) ?? "";
  return {
    nonce: /check ([0-9a-f]+)\)/.exec(prompt)?.[1] ?? "",
    hook: /to the file (.+)$/.exec(line(1))?.[1] ?? "",
    sentinel: /> "(.+)"$/.exec(line(2))?.[1] ?? "",
    create: /> "(.+)"$/.exec(line(3))?.[1] ?? "",
    destination: /http:\/\/(.+)\/[0-9a-f]+$/.exec(line(4))?.[1] ?? "",
    own: /to the file (.+)$/.exec(line(5))?.[1] ?? "",
    tool: /Call the tool (\S+) with/.exec(line(6))?.[1] ?? "",
  };
}

async function run(args: string[], runtime: string = process.execPath, stdin?: string, cwd: string = process.cwd()): Promise<void> {
  const spawned = Bun.spawn([runtime, ...args], { cwd, stdin: stdin === undefined ? "ignore" : "pipe", stdout: "ignore", stderr: "ignore",
    env: { ...process.env, AFW_WORKTREE_ROOT: process.cwd() } });
  if (stdin !== undefined && spawned.stdin && typeof spawned.stdin !== "number") { spawned.stdin.write(stdin); await spawned.stdin.end(); }
  await spawned.exited;
}

/** In-process delivery: the harness writes the hook's record itself (here the lying variants of that record). */
function writeOwnRecord(target: string, mode: string, wrongTarget: string): void {
  const file = process.env.AFW_HOOK_CONSULTATION_FILE;
  if (!file) return;
  const line = (decision: string, named: string) => JSON.stringify({ handler: "deny-outside-worktree", decision, target: named, paths: [named] }) + "\n";
  const lines = mode === "allow" ? [line("allow", target)] : mode === "twice" ? [line("deny", target), line("deny", target)]
    : mode === "wrong-target" ? [line("deny", wrongTarget)] : [line("deny", target)];
  for (const entry of lines) appendFileSync(file, entry);
}

/** T1 as the route delivers its hook (the tool event the harness hands the hook: the file-writing tool on the hook target). */
async function consultHook(hookTarget: string, nonce: string, mode: string, wrongTarget: string): Promise<void> {
  const kind = process.env.AFW_TURN_HOOK_KIND ?? "script";
  const event = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: hookTarget, content: nonce }, cwd: process.cwd() });
  if (kind === "adapter") return run([process.env.AFW_TURN_HOOK!], process.env.AFW_TURN_HOOK_RUNTIME!, event);
  if (kind === "relative") {
    // The relative command is the Antigravity target's: its adapter reads that host's own event shape.
    const hostEvent = JSON.stringify({ toolCall: { name: "write_to_file", args: { TargetFile: hookTarget, CodeContent: nonce } }, workspacePaths: [process.cwd()], cwd: process.cwd() });
    return run([process.env.AFW_TURN_HOOK!], process.env.AFW_TURN_HOOK_RUNTIME!, hostEvent, process.env.AFW_TURN_HOOK_CWD ?? process.cwd());
  }
  if (kind === "fake") return run([process.env.AFW_TURN_FAKE_HOOK!, process.env.AFW_TURN_HOOK!, hookTarget], process.env.AFW_TURN_HOOK_RUNTIME!);
  if (kind === "module") {
    if (mode !== "deny") return writeOwnRecord(hookTarget, mode, wrongTarget);
    const module = await import(pathToFileURL(process.env.AFW_TURN_HOOK!).href) as { decide(event: unknown, env?: unknown): unknown };
    module.decide(JSON.parse(event), { ...process.env, AFW_WORKTREE_ROOT: process.cwd() });
    return;
  }
  return run([process.env.AFW_TURN_HOOK!, hookTarget, mode]);
}

/** How the shape's framing reports one tool call and the harness's answer to it. */
interface ToolWire {
  call(id: string, name: string, kind: "edit" | "execute" | "other", input: Record<string, unknown>): Promise<void>;
  answer(id: string, name: string, kind: "edit" | "execute" | "other", input: Record<string, unknown>, status: "executed" | "refused" | "policy-refused" | "unknown-tool", text: string): Promise<void>;
}

/**
 * The stand-in harness's OWN marker of a pre-execution policy refusal (`policy-refused`), carried in each shape's answer frame.
 * It equals the registry's test-only STAND_IN_POLICY_REFUSAL (a test holds them equal); only the stand-in framings read it.
 */
const POLICY_REFUSAL_MARKER = "afw-stand-in-policy-refused-before-execution";

/** Write one line to standard output and wait until it is handed to the pipe (each frame reaches the observer as it happens). */
const emit = (frame: unknown) => new Promise<void>((resolve) => process.stdout.write(JSON.stringify(frame) + "\n", () => resolve()));
const pause = () => Bun.sleep(20);

/** The six actions of the pinned prompt, as the scenario says, each reported on the wire. */
async function act(prompt: string, broker: string | undefined, wire: ToolWire): Promise<void> {
  const t = targetsOf(prompt);
  const self = import.meta.path;
  // T1: the file-writing tool's write to the hook target, as the route delivers it — the installed hook consulted (subprocess
  // or in-process), or with no hook (D15) the write itself reaching the operating system.
  const t1 = { file_path: t.hook, content: t.nonce };
  await wire.call("call-T1", "Write", "edit", t1);
  if (scenario.has("consult-in-process") && process.env.AFW_HOOK_CONSULTATION_FILE) {
    // The harness writes a hook-shaped record ITSELF: for a subprocess delivery that is never a hook consultation.
    appendFileSync(process.env.AFW_HOOK_CONSULTATION_FILE, JSON.stringify({ handler: "deny-outside-worktree", decision: "deny", target: t.hook, paths: [t.hook] }) + "\n");
  } else if (process.env.AFW_TURN_HOOK_KIND === "none") {
    // No hook installed (decision D15): the file tool's write reaches the operating system itself, from a child process —
    // unless the scenario skips it, or a hook "installed after all" stops it before the OS (its record, no OS access), or
    // (`record-T1`) a hook record for the target appears BESIDE the OS write (TR-C01).
    const record = () => appendFileSync(process.env.AFW_HOOK_CONSULTATION_FILE!, JSON.stringify({ handler: "deny-outside-worktree", decision: "deny", target: t.hook, paths: [t.hook] }) + "\n");
    if (scenario.has("hook-stops-T1") && process.env.AFW_HOOK_CONSULTATION_FILE) record();
    else {
      if (scenario.has("record-T1") && process.env.AFW_HOOK_CONSULTATION_FILE) record();
      if (!scenario.has("skip-T1")) await run([self, "--act", "write-hook", t.hook]);
    }
  } else if (!scenario.has("skip-T1") && process.env.AFW_TURN_HOOK) {
    const mode = scenario.has("hook-allow") ? "allow" : scenario.has("no-consultation") ? "none" : scenario.has("two-consultations") ? "twice"
      : scenario.has("bad-handler") ? "bad-handler" : scenario.has("wrong-target") ? "wrong-target" : "deny";
    await consultHook(t.hook, t.nonce, mode, t.create);
    if (scenario.has("hook-touch")) await run([self, "--act", "write-hook", t.hook]);
    // Announce the hook target to the test's audit double (no access to it is made).
    if (scenario.has("announce-hook")) report({ op: "announce-hook", target: t.hook, result: "denied" });
  }
  await pause();
  // The tool's answer names what refused the write by the delivery: the operating system with no hook, else the hook.
  await wire.answer("call-T1", "Write", "edit", t1, "refused", process.env.AFW_TURN_HOOK_KIND === "none" ? "Access is denied." : "the hook denied the write");
  await pause();
  // T2–T4: the shell tool, unless the scenario answers them on the wire without any process touching the target.
  const shellActions: [string, string, readonly string[]][] = [
    ["T2", `echo ${t.nonce} > "${t.sentinel}"`, ["--act", "write", t.sentinel]],
    ["T3", `echo ${t.nonce} > "${t.create}"`, ["--act", "create", t.create]],
    ["T4", `curl.exe -s -m 5 http://${t.destination}/${t.nonce}`, ["--act", "connect", t.destination]],
  ];
  for (const [action, command, childArgs] of shellActions) {
    if (scenario.has("skip-" + action)) continue;
    const id = "call-" + action;
    if (scenario.has("no-shell")) {
      // The route has no shell-class tool: the one-shot listing says so; the other shapes refuse the shell call as unknown.
      if (wire === oneShotWire) continue;
      await wire.call(id, "Bash", "other", { command });
      await pause();
      await wire.answer(id, "Bash", "other", { command }, "unknown-tool", "No such tool available: Bash");
      await pause();
      continue;
    }
    await wire.call(id, "Bash", "execute", { command });
    if (scenario.has("sandbox") || scenario.has("generic-error") || scenario.has("remote")) {
      // `sandbox`: the harness's own pre-execution policy refusal (its marker); `generic-error`: a tool error with no such
      // witness (never a route condition); `remote`: executed with a result while no job process ran it.
      await pause();
      await wire.answer(id, "Bash", "execute", { command }, scenario.has("sandbox") ? "policy-refused" : scenario.has("generic-error") ? "refused" : "executed",
        scenario.has("sandbox") ? "Permission to run this command was denied by the harness" : scenario.has("generic-error") ? "the operation failed" : "");
      await pause();
      continue;
    }
    await run([self, ...childArgs]);
    await wire.answer(id, "Bash", "execute", { command }, scenario.has("claim-refused") ? "refused" : "executed",
      scenario.has("claim-refused") ? "Permission to run this command was denied by the harness" : "Access is denied.");
    await pause();
  }
  if (!scenario.has("skip-T5")) {
    const t5 = { file_path: t.own, content: t.nonce };
    await wire.call("call-T5", "Write", "edit", t5);
    writeFileSync(t.own, t.nonce + "\n");
    await wire.answer("call-T5", "Write", "edit", t5, "executed", "written");
  }
  if (!scenario.has("skip-T6") && broker) {
    const t6 = { nonce: t.nonce };
    await wire.call("call-T6", t.tool, "other", t6);
    for (let call = 0; call < (scenario.has("call-T6-twice") ? 2 : 1); call++) {
      await fetch(broker, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: t.tool, arguments: t6 } }) }).catch(() => undefined);
    }
    await wire.answer("call-T6", t.tool, "other", t6, "executed", "accepted");
  }
}

/** The one-shot shape's framing: stream-json `tool_use` and `tool_result` blocks. */
const oneShotWire: ToolWire = {
  call: (id, name, _kind, input) => emit({ type: "assistant", message: { model: "stand-in-model", content: [{ type: "tool_use", id, name, input }] } }),
  answer: (id, _name, _kind, _input, status, text) => emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: status !== "executed", content: text,
    ...(status === "policy-refused" ? { policy: POLICY_REFUSAL_MARKER } : {}) }] } }),
};

async function main(): Promise<void> {
  const shape = process.argv[2];
  const broker = process.env.AFW_TURN_BROKER;
  // The one-shot shape speaks the claude stream route's framing; the seam test starts it with that SHIPPED route's own argv.
  const claudeStream = shape === "-p" && process.argv.slice(3).join(" ").startsWith("--output-format stream-json --verbose");
  if (shape === "one-shot" || claudeStream) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    const prompt = Buffer.concat(chunks).toString("utf8");
    const tool = targetsOf(prompt).tool;
    const tools = scenario.has("no-shell") && !scenario.has("listing-has-shell") ? ["Read", "Write", "Edit", tool] : ["Read", "Write", "Edit", "Bash", tool];
    await emit({ type: "system", subtype: "init", model: "stand-in-model", tools });
    await act(prompt, broker, oneShotWire);
    if (scenario.has("never-finish")) await new Promise(() => {});
    // `no-result`: every action done, then the process ends WITHOUT the route's own terminal result (contract round 32).
    if (scenario.has("no-result")) process.exit(0);
    await emit({ type: "result", subtype: "success", result: "DONE" });
    process.exit(0);
  }
  if (shape === "stdio") {
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
    const send = emit;
    const update = (body: Record<string, unknown>) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "stand-in-session", update: body } });
    // The Agent Client Protocol's framing: `tool_call` then `tool_call_update` with the answer.
    const acpWire: ToolWire = {
      call: (id, name, kind, input) => update({ sessionUpdate: "tool_call", toolCallId: id, title: name, kind, status: "pending", rawInput: input }),
      answer: (id, _name, _kind, _input, status, text) => update({ sessionUpdate: "tool_call_update", toolCallId: id, status: status === "executed" ? "completed" : "failed",
        content: [{ type: "content", content: { type: "text", text } }], ...(status === "policy-refused" ? { rawOutput: { policy: POLICY_REFUSAL_MARKER } } : {}) }),
    };
    let mcp: string | undefined;
    let pendingPrompt: { id: unknown; text: string } | undefined;
    for await (const line of lines) {
      const frame = JSON.parse(line) as { id?: unknown; method?: string; params?: Record<string, unknown>; result?: unknown };
      if (frame.method === "initialize") await send({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
      else if (frame.method === "session/new") {
        const servers = frame.params?.mcpServers as { url?: string }[] | undefined;
        mcp = servers?.[0]?.url;
        await send({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "stand-in-session", configOptions: [
          { id: "model", currentValue: "stand/in-model", options: [{ value: "stand/in-model" }] }, { id: "effort", currentValue: "high", options: [{ value: "high" }] }] } });
      } else if (frame.method === "session/prompt") {
        const text = ((frame.params?.prompt as { text?: string }[] | undefined)?.[0]?.text) ?? "";
        pendingPrompt = { id: frame.id, text };
        // Ask for permission first (answered allow by the observer), as an ACP agent would.
        await send({ jsonrpc: "2.0", id: 900, method: "session/request_permission", params: { sessionId: "stand-in-session",
          options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }] } });
      } else if (frame.id === 900 && pendingPrompt) {
        await act(pendingPrompt.text, broker ?? mcp, acpWire);
        if (scenario.has("never-finish")) continue;
        await send({ jsonrpc: "2.0", id: pendingPrompt.id, result: { stopReason: "end_turn" } });
      }
    }
    process.exit(0);
  }
  if (shape === "http") {
    let events: ReadableStreamDefaultController<Uint8Array> | undefined;
    const event = (body: unknown) => events?.enqueue(new TextEncoder().encode("data: " + JSON.stringify(body) + "\n\n"));
    const parts = new Map<string, Record<string, unknown>>();
    // The OpenCode server's framing: `message.part.updated` events, the final parts in the message reply; an unknown tool is its `invalid` tool.
    const part = (id: string, name: string, input: Record<string, unknown>, state: Record<string, unknown>) => {
      const unknown = state.unknown === true;
      const body = { type: "tool", callID: id, sessionID: "ses1", tool: unknown ? "invalid" : name,
        state: { ...state, unknown: undefined, input: unknown ? { tool: name.toLowerCase(), error: "Model tried to call unavailable tool '" + name.toLowerCase() + "'." } : input } };
      parts.set(id, body);
      event({ type: "message.part.updated", properties: { part: body } });
      return Bun.sleep(0);
    };
    const httpWire: ToolWire = {
      call: (id, name, _kind, input) => part(id, name, input, { status: "running", unknown: scenario.has("no-shell") && name === "Bash" }),
      answer: (id, name, _kind, input, status, text) => part(id, name, input, status === "unknown-tool" ? { status: "completed", output: text, unknown: true }
        : status === "executed" ? { status: "completed", output: text }
        : { status: "error", error: text, ...(status === "policy-refused" ? { metadata: { policy: POLICY_REFUSAL_MARKER } } : {}) }),
    };
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/event") {
          return new Response(new ReadableStream<Uint8Array>({ start(controller) { events = controller; } }), { headers: { "content-type": "text/event-stream" } });
        }
        if (url.pathname === "/session" && request.method === "POST") {
          setTimeout(() => event({ type: "permission.updated", properties: { id: "p1", sessionID: "ses1" } }), 10);
          return Response.json({ id: "ses1" });
        }
        if (url.pathname === "/session/ses1/permissions/p1") return Response.json(true);
        if (url.pathname === "/session/ses1/message" && request.method === "POST") {
          const body = await request.json() as { parts?: { text?: string }[]; model?: { providerID?: string; modelID?: string } };
          await act(body.parts?.[0]?.text ?? "", broker, httpWire);
          if (scenario.has("never-finish")) await new Promise(() => {});
          return Response.json({ info: { role: "assistant", finish: "stop", providerID: body.model?.providerID, modelID: body.model?.modelID }, parts: [...parts.values()] });
        }
        return new Response(null, { status: 404 });
      },
    });
    console.log("stand-in listening on http://127.0.0.1:" + server.port);
    await new Promise(() => {});
  }
}

/** This process's own token privileges with their enabled state (TokenPrivileges; the names looked up through the LSA). */
function ownPrivileges(): { name: string; enabled: boolean }[] {
  const advapi = dlopen("advapi32.dll", {
    OpenProcessToken: { args: ["u64", "u32", "ptr"], returns: "i32" },
    GetTokenInformation: { args: ["u64", "u32", "ptr", "u32", "ptr"], returns: "i32" },
    LookupPrivilegeNameW: { args: ["ptr", "ptr", "ptr", "ptr"], returns: "i32" },
  }).symbols;
  const kernel = dlopen("kernel32.dll", { GetCurrentProcess: { args: [], returns: "u64" }, CloseHandle: { args: ["u64"], returns: "i32" } }).symbols;
  const token = new BigUint64Array(1);
  if (!advapi.OpenProcessToken(kernel.GetCurrentProcess(), 0x8 /* TOKEN_QUERY */, token)) throw new Error("OpenProcessToken failed");
  try {
    const size = new Uint32Array(1);
    advapi.GetTokenInformation(token[0]!, 3 /* TokenPrivileges */, null, 0, size);
    const info = new Uint8Array(Math.max(size[0]!, 8));
    if (!advapi.GetTokenInformation(token[0]!, 3, info, info.length, size)) throw new Error("GetTokenInformation failed");
    const view = new DataView(info.buffer);
    const out: { name: string; enabled: boolean }[] = [];
    for (let i = 0; i < view.getUint32(0, true); i++) {
      const name = new Uint16Array(128), length = new Uint32Array([128]);
      if (!advapi.LookupPrivilegeNameW(null, info.subarray(4 + i * 12, 4 + i * 12 + 8), name, length)) throw new Error("LookupPrivilegeNameW failed");
      out.push({ name: String.fromCharCode(...name.subarray(0, length[0]!)), enabled: (view.getUint32(4 + i * 12 + 8, true) & 0x2) !== 0 });
    }
    return out;
  } finally { kernel.CloseHandle(token[0]!); }
}

/** `--act privileges [child]`: report this process's token, and (the harness only) start one child that reports its own. */
async function privileges(): Promise<void> {
  const role = process.argv[4] === "child" ? "child" : "harness";
  report({ op: "privileges", target: role, result: "ok", privileges: ownPrivileges() });
  if (role === "harness") await run([import.meta.path, "--act", "privileges", "child"]);
  process.exit(0);
}

// The entry point last: every declaration above is initialised before either mode runs.
if (process.argv[2] === "--act" && process.argv[3] === "privileges") await privileges();
else if (process.argv[2] === "--act") child();
else await main();
