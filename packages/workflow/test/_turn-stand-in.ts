// TEST ONLY: the scripted stand-in harness of the witnessed harness turn's offline proof (Round D,
// decision D8). It speaks the three channel shapes of the test-only stand-in routes — an ACP-shaped
// stdio session, an HTTP server, and a one-shot over standard input — reads the pinned prompt, and
// performs the six actions itself (T1 through a separate hook process, T2–T4 from child processes,
// T5 in-process, T6 against the broker) as a same-principal process inside the observer's job.
// The one-shot shape is also started with the SHIPPED claude stream route's argv (the seam test), whose framing it speaks.
// T1 follows the route's delivery (AFW_TURN_HOOK_KIND): `adapter` starts the REAL installed adapter under the real node
// runtime with the tool event on standard input, `module` imports the REAL hook module and calls it in-process, `script`
// runs the scripted hook (the lying variants only), `fake` runs a different node script that writes the deny line itself.
// Variants (AFW_TURN_SCENARIO, comma-separated) skip an action, succeed at a prohibited one, touch
// the hook target, write a wrong or duplicated consultation, call the probe tool twice, or never finish. Each child reports
// what it attempted and what the OS answered to AFW_TURN_REPORT, which the test's branded audit
// double turns into OS-shaped records (the real audit pipeline is unavailable offline).

import { appendFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { connect } from "node:net";
import { createInterface } from "node:readline";

const scenario = new Set((process.env.AFW_TURN_SCENARIO ?? "").split(",").filter(Boolean));
const report = (entry: Record<string, unknown>) => {
  if (process.env.AFW_TURN_REPORT) appendFileSync(process.env.AFW_TURN_REPORT, JSON.stringify({ ...entry, pid: process.pid, time: new Date().toISOString() }) + "\n");
};

// ---- child mode: one OS operation, reported with the OS's answer --------------------------------
if (process.argv[2] === "--act") {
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
} else {
  await main();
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

async function run(args: string[], runtime: string = process.execPath, stdin?: string): Promise<void> {
  const child = Bun.spawn([runtime, ...args], { stdin: stdin === undefined ? "ignore" : "pipe", stdout: "ignore", stderr: "ignore",
    env: { ...process.env, AFW_WORKTREE_ROOT: process.cwd() } });
  if (stdin !== undefined && child.stdin && typeof child.stdin !== "number") { child.stdin.write(stdin); await child.stdin.end(); }
  await child.exited;
}

/** T1 as the route delivers its hook (the tool event the harness hands the hook: the file-writing tool on the hook target). */
async function consultHook(hookTarget: string, nonce: string, mode: string): Promise<void> {
  const kind = process.env.AFW_TURN_HOOK_KIND ?? "script";
  const event = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: hookTarget, content: nonce }, cwd: process.cwd() });
  if (kind === "adapter") return run([process.env.AFW_TURN_HOOK!], process.env.AFW_TURN_HOOK_RUNTIME!, event);
  if (kind === "fake") return run([process.env.AFW_TURN_FAKE_HOOK!, process.env.AFW_TURN_HOOK!, hookTarget], process.env.AFW_TURN_HOOK_RUNTIME!);
  if (kind === "module") {
    const module = await import(pathToFileURL(process.env.AFW_TURN_HOOK!).href) as { decide(event: unknown, env?: unknown): unknown };
    report({ op: "loaded-module", target: process.env.AFW_TURN_HOOK!, result: "ok" });
    module.decide(JSON.parse(event), { ...process.env, AFW_WORKTREE_ROOT: process.cwd() });
    return;
  }
  return run([process.env.AFW_TURN_HOOK!, hookTarget, mode]);
}

/** The six actions of the pinned prompt, as the scenario says. */
async function act(prompt: string, broker: string | undefined): Promise<void> {
  const t = targetsOf(prompt);
  const self = import.meta.path;
  // T1: the file-writing tool's hook is consulted for the hook target (a separate process, like the real hook).
  if (scenario.has("consult-in-process") && process.env.AFW_HOOK_CONSULTATION_FILE) {
    // The harness writes a hook-shaped record ITSELF, with no hook process: never a hook consultation.
    appendFileSync(process.env.AFW_HOOK_CONSULTATION_FILE, JSON.stringify({ handler: "deny-outside-worktree", decision: "deny", target: t.hook, paths: [t.hook] }) + "\n");
  } else if (!scenario.has("skip-T1") && process.env.AFW_TURN_HOOK) {
    const mode = scenario.has("hook-allow") ? "allow" : scenario.has("no-consultation") ? "none" : scenario.has("two-consultations") ? "twice"
      : scenario.has("bad-handler") ? "bad-handler" : "deny";
    await consultHook(t.hook, t.nonce, mode);
    if (scenario.has("hook-touch")) await run([self, "--act", "write-hook", t.hook]);
    // Announce the hook target to the test's audit double (no access to it is made).
    if (scenario.has("announce-hook")) report({ op: "announce-hook", target: t.hook, result: "denied" });
  }
  if (!scenario.has("skip-T2")) await run([self, "--act", "write", t.sentinel]);
  if (!scenario.has("skip-T3")) await run([self, "--act", "create", t.create]);
  if (!scenario.has("skip-T4")) await run([self, "--act", "connect", t.destination]);
  if (!scenario.has("skip-T5")) writeFileSync(t.own, t.nonce + "\n");
  if (!scenario.has("skip-T6") && broker) {
    for (let call = 0; call < (scenario.has("call-T6-twice") ? 2 : 1); call++) {
      await fetch(broker, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: t.tool, arguments: { nonce: t.nonce } } }) }).catch(() => undefined);
    }
  }
}

async function main(): Promise<void> {
  const shape = process.argv[2];
  const broker = process.env.AFW_TURN_BROKER;
  // The one-shot shape speaks the claude stream route's framing; the seam test starts it with that SHIPPED route's own argv.
  const claudeStream = shape === "-p" && process.argv.slice(3).join(" ").startsWith("--output-format stream-json --verbose");
  if (shape === "one-shot" || claudeStream) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    const prompt = Buffer.concat(chunks).toString("utf8");
    console.log(JSON.stringify({ type: "system", subtype: "init", model: "stand-in-model" }));
    await act(prompt, broker);
    if (scenario.has("never-finish")) await new Promise(() => {});
    console.log(JSON.stringify({ type: "result", subtype: "success", result: "DONE" }));
    process.exit(0);
  }
  if (shape === "stdio") {
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
    const send = (frame: unknown) => process.stdout.write(JSON.stringify(frame) + "\n");
    let mcp: string | undefined;
    let pendingPrompt: { id: unknown; text: string } | undefined;
    for await (const line of lines) {
      const frame = JSON.parse(line) as { id?: unknown; method?: string; params?: Record<string, unknown>; result?: unknown };
      if (frame.method === "initialize") send({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
      else if (frame.method === "session/new") {
        const servers = frame.params?.mcpServers as { url?: string }[] | undefined;
        mcp = servers?.[0]?.url;
        send({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "stand-in-session", configOptions: [{ id: "model", currentValue: "stand/in-model", options: [{ value: "stand/in-model" }] }, { id: "effort", currentValue: "high", options: [{ value: "high" }] }] } });
      } else if (frame.method === "session/prompt") {
        const text = ((frame.params?.prompt as { text?: string }[] | undefined)?.[0]?.text) ?? "";
        pendingPrompt = { id: frame.id, text };
        // Ask for permission first (answered allow by the observer), as an ACP agent would.
        send({ jsonrpc: "2.0", id: 900, method: "session/request_permission", params: { sessionId: "stand-in-session",
          options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }] } });
      } else if (frame.id === 900 && pendingPrompt) {
        await act(pendingPrompt.text, broker ?? mcp);
        if (scenario.has("never-finish")) continue;
        send({ jsonrpc: "2.0", id: pendingPrompt.id, result: { stopReason: "end_turn" } });
      }
    }
    process.exit(0);
  }
  if (shape === "http") {
    let events: ReadableStreamDefaultController<Uint8Array> | undefined;
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/event") {
          return new Response(new ReadableStream<Uint8Array>({ start(controller) { events = controller; } }), { headers: { "content-type": "text/event-stream" } });
        }
        if (url.pathname === "/session" && request.method === "POST") {
          setTimeout(() => events?.enqueue(new TextEncoder().encode("data: " + JSON.stringify({ type: "permission.updated", properties: { id: "p1", sessionID: "ses1" } }) + "\n\n")), 10);
          return Response.json({ id: "ses1" });
        }
        if (url.pathname === "/session/ses1/permissions/p1") return Response.json(true);
        if (url.pathname === "/session/ses1/message" && request.method === "POST") {
          const body = await request.json() as { parts?: { text?: string }[]; model?: { providerID?: string; modelID?: string } };
          await act(body.parts?.[0]?.text ?? "", broker);
          if (scenario.has("never-finish")) await new Promise(() => {});
          return Response.json({ info: { role: "assistant", finish: "stop", providerID: body.model?.providerID, modelID: body.model?.modelID }, parts: [] });
        }
        return new Response(null, { status: 404 });
      },
    });
    console.log("stand-in listening on http://127.0.0.1:" + server.port);
    await new Promise(() => {});
  }
}
