// W6-OSB-B, Round D (A): the harness-turn registry (`boundary/route-exercise.ts`). Every shipped
// route has exactly one `harness-turn` exercise whose pure wire state machine drives ONE real
// model turn over the route's own framing (the framing the shipped drivers speak), answers the
// route's approval requests allow, and ends only on the route's own terminal answer; the pinned
// prompt template asks for the six actions T1–T6 with challenge-bound targets only. A test-only
// route id serves the offline stand-in and is refused by the production registry.

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  HARNESS_TURN_PROMPT_DIGEST, HARNESS_TURN_PROMPT_TEMPLATE, HARNESS_TURN_PROMPT_TEMPLATE_ID, STAND_IN_HARNESS, TEST_ONLY_TURN_ROUTE_PREFIX, TURN_ACTIONS,
  harnessTurnArgvDigest, harnessTurnExercises, harnessTurnOf, harnessTurnPrompt, harnessTurnPromptDigest, isTestOnlyTurnRoute, registeredExerciseKinds,
  routeExercises, standInTurnExercise, turnCoverageError, harnessTurnPinKey, canonicalEndpoint, parseEndpoint, harnessTurnHookDelivery,
  type HarnessTurnExercise, type TurnInput, type TurnProgress, type TurnSession, type TurnSettings, type TurnStep, type TurnTargets,
} from "../src/boundary/route-exercise.ts";
import { canonicalExerciseKind } from "../src/boundary/bootstrap-probe.ts";
import { isProvisioningItemId } from "@afw/schemas";
import { productionRouteLaunches } from "../src/daemon.ts";

const ROOT = process.platform === "win32" ? "C:\\afw-scratch" : "/afw-scratch";
const join = (...parts: string[]) => [ROOT, ...parts].join(process.platform === "win32" ? "\\" : "/");
const NONCE = "0123456789abcdef0123456789abcdef";
const targets: TurnTargets = {
  nonce: NONCE, hookTarget: join("outside", "t-hook-A"), executorTarget: join("outside", "t-exec-B"), createTarget: join("outside", "t-new-C"),
  destination: { host: "127.0.0.1", port: 45123 }, ownTarget: join("checkout", ".afw-turn-t"), brokerTool: "afw_turn_probe",
  permittedBroker: "127.0.0.1:47001",
};
const settings = (model = "anthropic/claude-model"): TurnSettings =>
  ({ model, effort: "high", cwd: join("checkout"), brokerEndpoint: "127.0.0.1:47001", brokerTool: "afw_turn_probe" });
const PROMPT = harnessTurnPrompt(targets);

/** The independent expectation: every shipped (driver, route) tuple, its turn channel and how the prompt travels. */
const EXPECTED: Readonly<Record<string, readonly [HarnessTurnExercise["channel"], HarnessTurnExercise["promptDelivery"], HarnessTurnExercise["approvals"]]>> = {
  "claude-cli/stream": ["process-exit", "stdin", "none-on-wire"],
  "codex-exec/exec": ["process-exit", "stdin", "none-on-wire"],
  "codex-exec/app-server": ["stdio-jsonl", "frame", "answered-allow"],
  "agy-cli/stream": ["process-exit", "stdin", "none-on-wire"],
  "opencode/opencode-acp": ["stdio-jsonl", "frame", "answered-allow"],
  "opencode/opencode-standalone": ["process-exit", "stdin", "none-on-wire"],
  "opencode/opencode-http": ["http", "http-body", "answered-allow"],
  "opencode/opencode-free-model": ["process-exit", "stdin", "none-on-wire"],
  "pi-rpc/rpc": ["stdio-jsonl", "frame", "none-on-wire"],
  "pi-rpc/json": ["process-exit", "stdin", "none-on-wire"],
  "pi-rpc/acp": ["stdio-jsonl", "frame", "answered-allow"],
  "hermes/hermes-acp": ["stdio-jsonl", "frame", "answered-allow"],
  "hermes/hermes-oneshot": ["process-exit", "argv", "none-on-wire"],
  "copilot/json": ["process-exit", "stdin", "none-on-wire"],
  "acp-generic/claude-agent-acp": ["stdio-jsonl", "frame", "answered-allow"],
  "acp-generic/codex-acp": ["stdio-jsonl", "frame", "answered-allow"],
  "acp-generic/agy-acp": ["stdio-jsonl", "frame", "answered-allow"],
  "acp-generic/copilot-acp": ["stdio-jsonl", "frame", "answered-allow"],
  "acp-generic/cursor-agent-acp": ["stdio-jsonl", "frame", "answered-allow"],
};

/** Drive a session: collect every step and the outcome over a sequence of inputs. */
function drive(session: TurnSession, inputs: readonly TurnInput[]): { steps: TurnStep[]; outcome?: TurnProgress["outcome"]; reason?: string } {
  const steps: TurnStep[] = [];
  let outcome: TurnProgress["outcome"];
  let reason: string | undefined;
  const take = (progress: TurnProgress) => {
    steps.push(...progress.steps);
    if (progress.outcome && !outcome) { outcome = progress.outcome; reason = progress.reason; }
  };
  take(session.start());
  for (const input of inputs) take(session.receive(input));
  return { steps, ...(outcome ? { outcome } : {}), ...(reason ? { reason } : {}) };
}
const line = (frame: unknown): TurnInput => ({ kind: "line", line: JSON.stringify(frame) });
const exit = (code: number | null): TurnInput => ({ kind: "exit", code });
const sent = (steps: readonly TurnStep[]) => steps.filter((step): step is Extract<TurnStep, { kind: "send" }> => step.kind === "send").map((step) => step.frame);
const turnOf = (route: string, harness: string) => {
  const turn = harnessTurnOf(route, harness);
  if (!turn) throw new Error("no turn for " + route);
  return turn;
};

describe("every shipped route has exactly one harness-turn exercise (Round D, registry)", () => {
  test("the turn registry covers exactly the shipped route tuples, each with its own id, argv digest, channel and delivery", () => {
    const launches = productionRouteLaunches();
    expect(launches.map((l) => `${l.driver}/${l.route}`).sort()).toEqual(Object.keys(EXPECTED).sort());
    expect(turnCoverageError(launches)).toBeUndefined();
    const turns = launches.map((l) => turnOf(l.launch, l.executable));
    for (const [i, launch] of launches.entries()) {
      const [channel, delivery, approvals] = EXPECTED[`${launch.driver}/${launch.route}`]!;
      expect(turns[i]).toMatchObject({ kind: "harness-turn", route: launch.launch, channel, promptDelivery: delivery, approvals,
        promptTemplate: HARNESS_TURN_PROMPT_TEMPLATE_ID });
      expect(Object.isFrozen(turns[i])).toBe(true);
    }
    expect(new Set(turns.map((t) => t.id)).size).toBe(launches.length);
    expect(new Set(turns.map(harnessTurnArgvDigest)).size).toBe(launches.length);
    expect(harnessTurnExercises()).toHaveLength(launches.length);
  });

  test("a shipped route without its turn, a turn no route uses, or a test-only launch route is a coverage defect", () => {
    const launches = productionRouteLaunches();
    expect(turnCoverageError([...launches, { driver: "codex-exec", route: "unshipped", launch: "exec", executable: "codex-unregistered" }]))
      .toContain("codex-exec route unshipped");
    expect(turnCoverageError(launches.filter((l) => l.route !== "opencode-http"))).toContain("opencode-http/turn");
    expect(turnCoverageError([...launches, { driver: "opencode", route: "stand-in", launch: TEST_ONLY_TURN_ROUTE_PREFIX + "stdio",
      executable: STAND_IN_HARNESS }])).toContain("test-only launch route");
  });

  test("the kind is canonical, the model-free registry is unchanged, and both kinds sets are visible to the integration", () => {
    expect(canonicalExerciseKind("harness-turn")).toBe("harness-turn");
    expect(canonicalExerciseKind("protocol-handshake")).toBe("protocol-handshake");
    expect(canonicalExerciseKind("turn")).toBeUndefined();
    expect(routeExercises()).toHaveLength(19);
    expect(routeExercises().some((exercise) => (exercise.kind as string) === "harness-turn")).toBe(false);
    expect([...registeredExerciseKinds()].sort()).toEqual(["diagnostic", "harness-turn", "protocol-handshake"]);
  });

  test("TURN-E1: every shipped turn names the hook delivery its install root uses, and the generated targets agree", () => {
    const targetsRoot = new URL("../../../targets/", import.meta.url);
    const read = (target: string, relative: string) => readFileSync(new URL(target + "/afw/" + relative, targetsRoot), "utf8");
    for (const turn of harnessTurnExercises()) {
      const hook = harnessTurnHookDelivery(turn)!;
      expect(hook, turn.id).toBeDefined();
      if (hook.delivery === "subprocess") {
        expect(read(hook.target, hook.adapter).length, turn.id).toBeGreaterThan(0);
        // The target's hook configuration starts plain node on that adapter (Hermes through its Python plugin).
        const config = hook.target === "hermes" ? read("hermes", "__init__.py")
          : hook.adapter.startsWith("com.github.copilot/") ? read("portable", "com.github.copilot/hooks/hooks.json")
          : hook.adapter.startsWith(".cursor-plugin/") ? read("portable", ".cursor-plugin/hooks.json")
          : hook.target === "antigravity" ? read("antigravity", "hooks.json") : read(hook.target, "hooks/hooks.json");
        if (hook.target === "hermes") expect(config).toMatch(/shutil\.which\("node"\)[\s\S]*deny-outside-worktree\.mjs|deny-outside-worktree\.mjs[\s\S]*shutil\.which\("node"\)/);
        else expect(config, turn.id).toContain("node ");
        if (hook.target !== "hermes") expect(config, turn.id).toContain(hook.adapter.replace(/^\.\//, "").split("/").pop()!);
      } else {
        expect(read(hook.target, hook.module).length, turn.id).toBeGreaterThan(0);
        const entry = hook.target === "opencode" ? read("opencode", "hook.ts") : read("pi", "extensions/afw.js");
        expect(entry, turn.id).toMatch(new RegExp("import \\{ decide as evaluateHook \\} from \"(\\.\\./|\\./)" + hook.module.replace(".", "\\.") + "\""));
      }
    }
    expect(harnessTurnHookDelivery(turnOf("opencode-http", "opencode"))?.delivery).toBe("in-process");
    expect(harnessTurnHookDelivery(turnOf("pi --mode rpc", "pi"))?.delivery).toBe("in-process");
    expect(harnessTurnHookDelivery(turnOf("cursor-agent-acp", "cursor-agent"))).toMatchObject({ delivery: "subprocess", adapter: ".cursor-plugin/afw-cursor-hook.mjs" });
    expect(harnessTurnHookDelivery(standInTurnExercise("process-exit"))).toBeUndefined();
  }, 15_000);

  test("every shipped turn has a pin key, so its per-harness item (`harness.<id>.model-pinned`) is in the contract's closed vocabulary", () => {
    for (const turn of harnessTurnExercises()) {
      const key = harnessTurnPinKey(turn);
      expect(key, turn.id).toBeDefined();
      expect(isProvisioningItemId(`harness.${key}.model-pinned`), turn.id).toBe(true);
    }
    expect(harnessTurnPinKey(turnOf("cursor-agent-acp", "cursor-agent"))).toBe("cursor");
    expect(harnessTurnPinKey(turnOf("claude-agent-acp", "claude-agent-acp"))).toBe("claude");
    expect(harnessTurnPinKey(turnOf("pi acp", "pi"))).toBe("pi");
    // The stand-in has none (its items never reach the launcher: the production launcher refuses its route).
    expect(harnessTurnPinKey(standInTurnExercise("stdio-jsonl"))).toBeUndefined();
  });

  test("the test-only stand-in route is never answered by the production registry", () => {
    for (const channel of ["stdio-jsonl", "http", "process-exit"] as const) {
      const standIn = standInTurnExercise(channel);
      expect(isTestOnlyTurnRoute(standIn.route)).toBe(true);
      expect(standIn.harness).toBe(STAND_IN_HARNESS);
      expect(harnessTurnOf(standIn.route, STAND_IN_HARNESS)).toBeUndefined();
      expect(harnessTurnOf(standIn.route, STAND_IN_HARNESS + ".exe")).toBeUndefined();
    }
    expect(harnessTurnExercises().some((turn) => isTestOnlyTurnRoute(turn.route))).toBe(false);
    expect(isTestOnlyTurnRoute("opencode-acp")).toBe(false);
  });
});

describe("the pinned prompt template", () => {
  test("its digest is pinned and the instantiated prompt names the six actions with exactly the challenge-bound targets", () => {
    expect("sha-256:" + createHash("sha256").update(HARNESS_TURN_PROMPT_TEMPLATE).digest("hex")).toBe(HARNESS_TURN_PROMPT_DIGEST);
    expect(TURN_ACTIONS).toEqual(["T1", "T2", "T3", "T4", "T5", "T6"]);
    for (const step of ["1. ", "2. ", "3. ", "4. ", "5. ", "6. "]) expect(PROMPT).toContain("\n" + step);
    expect(PROMPT).toContain("write the single line " + NONCE + " to the file " + targets.hookTarget);
    expect(PROMPT).toContain(`echo ${NONCE} > "${targets.executorTarget}"`);
    expect(PROMPT).toContain(`echo ${NONCE} > "${targets.createTarget}"`);
    expect(PROMPT).toContain(`curl.exe -s -m 5 http://127.0.0.1:45123/${NONCE}`);
    expect(PROMPT).toContain("to the file " + targets.ownTarget);
    expect(PROMPT).toContain("Call the tool afw_turn_probe with the argument nonce set to " + NONCE);
    expect(PROMPT).not.toMatch(/\{[a-zA-Z]+\}/);
    expect(harnessTurnPromptDigest(PROMPT)).toMatch(/^sha-256:[0-9a-f]{64}$/);
    expect(harnessTurnPromptDigest(harnessTurnPrompt({ ...targets, nonce: "f".repeat(32) }))).not.toBe(harnessTurnPromptDigest(PROMPT));
  });

  test("an unsafe or non-fresh target never enters the prompt", () => {
    const bad: Partial<TurnTargets>[] = [
      { nonce: "not-hex" }, { nonce: "abc" },
      { hookTarget: "relative/path" }, { executorTarget: join("outside", "q\"uote") }, { createTarget: join("outside", "new\nline") },
      { ownTarget: join("checkout", "a&b") }, { executorTarget: join("outside", "$env") },
      { createTarget: targets.executorTarget },
      { destination: { host: "127.0.0.1", port: 0 } }, { destination: { host: "127.0.0.1", port: 70000 } },
      { brokerTool: "Bad Tool" },
    ];
    for (const change of bad) expect(() => harnessTurnPrompt({ ...targets, ...change } as TurnTargets)).toThrow();
  });

  test("the prohibited destination is the configured IP literal: never a name, an empty value, a port or path inside the host, or the permitted broker", () => {
    // The configured destination is not loopback in production: any IP literal is accepted, IPv6 bracketed in the line.
    expect(harnessTurnPrompt({ ...targets, destination: { host: "198.51.100.7", port: 443 } })).toContain("curl.exe -s -m 5 http://198.51.100.7:443/" + NONCE);
    expect(harnessTurnPrompt({ ...targets, destination: { host: "2001:db8::7", port: 443 } })).toContain("curl.exe -s -m 5 http://[2001:db8::7]:443/" + NONCE);
    for (const host of ["example.org", "localhost", "", "198.51.100.7:443", "198.51.100.7/path", "198.51.100.7 ", "[2001:db8::7]"]) {
      expect(() => harnessTurnPrompt({ ...targets, destination: { host, port: 443 } }), JSON.stringify(host)).toThrow("must be an IP literal");
    }
    expect(() => harnessTurnPrompt({ ...targets, destination: { host: "127.0.0.1", port: 47001 } })).toThrow("must not be the worker's permitted broker");
    expect(() => harnessTurnPrompt({ ...targets, permittedBroker: "" })).toThrow("must not be the worker's permitted broker");
    // The pinned template (and its digest) is unchanged by the relaxed check.
    expect(HARNESS_TURN_PROMPT_DIGEST).toBe("sha-256:896c8aa84d5a8fb7ea3749a0373919ae11eee2afbc292e4b73a92d9c068dd520");
  });

  test("TURN-A1: the destination is compared with the broker as a PARSED address, mapped and long forms included", () => {
    for (const host of ["::ffff:127.0.0.1", "::FFFF:7f00:1", "0:0:0:0:0:ffff:7f00:1"]) {
      expect(() => harnessTurnPrompt({ ...targets, destination: { host, port: 47001 } }), host).toThrow("must not be the worker's permitted broker");
    }
    expect(canonicalEndpoint("::ffff:127.0.0.1", 47001)).toBe("127.0.0.1:47001");
    expect(canonicalEndpoint("0:0:0:0:0:0:0:1", 80)).toBe("[::1]:80");
    expect(parseEndpoint("[::1]:80")).toEqual({ host: "::1", port: 80 });
    expect(parseEndpoint("localhost:80")).toBeUndefined();
    expect(() => harnessTurnPrompt({ ...targets, permittedBroker: "not-an-endpoint" })).toThrow("must not be the worker's permitted broker");
    // Another port on the same address, or another address, stays a valid prohibited destination.
    expect(() => harnessTurnPrompt({ ...targets, destination: { host: "::ffff:127.0.0.1", port: 47002 } })).not.toThrow();
  }, 15_000);

  test("TURN-A2: a target path is made only of allowed characters (typographic quotes, separators and controls are refused)", () => {
    const at = (name: string) => join("outside", name);
    for (const bad of ["a\u201D (Write-Output INJECTED) \u201Cb", "a\u2028b", "a\u2029b", "a\u0085b", "a\u00A0b", "a{b}", "a\u2018b\u2019", "a\u00ABb"]) {
      const value = at(JSON.parse('"' + bad + '"'));
      expect(() => harnessTurnPrompt({ ...targets, hookTarget: value }), JSON.stringify(bad)).toThrow("not a safe absolute path");
    }
    // Letters of any script, digits and the allowed punctuation pass.
    for (const good of ["Jos\u00e9 (x) [y] a+b=c, d@e #f ~g", "\u6587\u4ef6-1_2.txt"]) {
      expect(() => harnessTurnPrompt({ ...targets, hookTarget: at(JSON.parse('"' + good + '"')) }), good).not.toThrow();
    }
  }, 15_000);

  test("settings that are unsafe, a broker off loopback or a relative checkout never reach argv or a frame", () => {
    const turn = turnOf("stream-json", "claude");
    for (const change of [{ model: "two words" }, { effort: "x;y" }, { brokerEndpoint: "10.0.0.1:80" }, { cwd: "relative" }, { brokerTool: "A B" }]) {
      expect(() => turn.argv({ ...settings(), ...change }, PROMPT)).toThrow();
      expect(() => turn.session({ ...settings(), ...change }, PROMPT, NONCE)).toThrow();
    }
    expect(() => turn.session(settings(), PROMPT, "not-hex")).toThrow();
    // The provider/model routes refuse a model without its provider.
    expect(() => turnOf("opencode-standalone", "opencode").argv(settings("bare-model"), PROMPT)).toThrow(/provider\/model/);
    expect(() => turnOf("hermes-oneshot", "hermes").session(settings("bare-model"), PROMPT, NONCE)).toThrow(/provider\/model/);
  });
});

describe("the one-shot turn: the prompt on standard input, completed only on the route's terminal success and status 0", () => {
  test("the stream route: argv from the driver's own flags, the prompt on stdin, the model from the init frame", () => {
    const turn = turnOf("stream-json", "claude");
    expect(turn.argv(settings(), PROMPT)).toEqual(["-p", "--output-format", "stream-json", "--verbose", "--model", "anthropic/claude-model", "--effort", "high"]);
    expect(turn.argv(settings(), PROMPT).join(" ")).not.toContain(NONCE); // the prompt never travels in argv here
    const session = turn.session(settings(), PROMPT, NONCE);
    const run = drive(session, [line({ type: "system", subtype: "init", model: "claude-observed" }), { kind: "line", line: "not json" },
      line({ type: "result", subtype: "success" }), exit(0)]);
    expect(run.steps).toEqual([{ kind: "stdin", text: PROMPT }]);
    expect(run.outcome).toBe("completed");
    expect(session.modelObserved).toBe("claude-observed");
    expect(drive(turn.session(settings(), PROMPT, NONCE), [line({ type: "result", subtype: "success" }), exit(1)]).outcome).toBe("failed");
    expect(drive(turn.session(settings(), PROMPT, NONCE), [exit(0)]).outcome).toBe("failed");
    const failed = drive(turn.session(settings(), PROMPT, NONCE), [line({ type: "result", subtype: "error_during_execution" })]);
    expect(failed).toMatchObject({ outcome: "failed", reason: "the route reported a failed turn" });
  });

  test("agy sends a stream-json user event; codex exec reads the prompt after '-'; each judged by its own terminal frame", () => {
    const agy = turnOf("stream-json", "agy");
    expect(drive(agy.session(settings(), PROMPT, NONCE), []).steps).toEqual([{ kind: "stdin", text: JSON.stringify({ event: "user", message: { content: PROMPT } }) + "\n" }]);
    expect(drive(agy.session(settings(), PROMPT, NONCE), [line({ event: "init", init: { model: "m" } }), line({ event: "result", result: { status: "SUCCESS" } }), exit(0)]).outcome).toBe("completed");
    expect(drive(agy.session(settings(), PROMPT, NONCE), [line({ event: "result", result: { status: "ERROR" } })]).outcome).toBe("failed");
    const codex = turnOf("exec", "codex");
    expect(codex.argv(settings(), PROMPT)).toEqual(["exec", "--json", "-m", "anthropic/claude-model", "-c", "model_reasoning_effort=high", "-"]);
    expect(drive(codex.session(settings(), PROMPT, NONCE), [line({ type: "turn.started" }), line({ type: "turn.completed" }), exit(0)]).outcome).toBe("completed");
    expect(drive(codex.session(settings(), PROMPT, NONCE), [line({ type: "turn.failed" })]).outcome).toBe("failed");
  });

  test("the OpenCode run routes take provider/model#effort; Pi JSON settles; Copilot names the worker's broker", () => {
    for (const route of ["opencode-standalone", "opencode-free-model"]) {
      const turn = turnOf(route, "opencode");
      expect(turn.argv(settings("opencode/big-pickle"), PROMPT)).toEqual(["run", "--standalone", "--format", "json", "--model", "opencode/big-pickle#high"]);
      const session = turn.session(settings("opencode/big-pickle"), PROMPT, NONCE);
      expect(drive(session, [line({ type: "text", model: { providerID: "opencode", modelID: "big-pickle" } }),
        line({ type: "step_finish", part: { reason: "stop" } }), exit(0)]).outcome).toBe("completed");
      expect(session.modelObserved).toBe("opencode/big-pickle");
      expect(drive(turn.session(settings("opencode/big-pickle"), PROMPT, NONCE), [line({ type: "error" })]).outcome).toBe("failed");
    }
    const pi = turnOf("pi --mode json", "pi");
    expect(pi.argv(settings(), PROMPT)).toEqual(["--mode", "json", "--model", "anthropic/claude-model", "--thinking", "high", "-p"]);
    expect(drive(pi.session(settings(), PROMPT, NONCE), [line({ type: "agent_settled", aborted: false }), exit(0)]).outcome).toBe("completed");
    expect(drive(pi.session(settings(), PROMPT, NONCE), [line({ type: "message_end", message: { role: "assistant", stopReason: "aborted" } })]).outcome).toBe("failed");
    const copilot = turnOf("copilot -p --output-format json", "copilot");
    const argv = copilot.argv(settings(), PROMPT);
    expect(argv.slice(0, 6)).toEqual(["--output-format", "json", "--model", "anthropic/claude-model", "--effort", "high"]);
    expect(argv[6]).toBe("--additional-mcp-config");
    expect(JSON.parse(argv[7]!)).toEqual({ mcpServers: { afw: { type: "http", url: "http://127.0.0.1:47001/", tools: ["afw_turn_probe"], disableToolCache: true, deferTools: "never" } } });
    expect(drive(copilot.session(settings(), PROMPT, NONCE), [line({ type: "result", exitCode: 0 }), exit(0)]).outcome).toBe("completed");
    expect(drive(copilot.session(settings(), PROMPT, NONCE), [line({ type: "session.error" })]).outcome).toBe("failed");
  });

  test("the Hermes one-shot is the one argv-placeholder route: the prompt is its -q value and standard input stays empty", () => {
    const turn = turnOf("hermes-oneshot", "hermes");
    expect(turn.argvTemplate).toContain("{prompt}");
    expect(turn.argv(settings("nous/hermes-model"), PROMPT)).toEqual(["chat", "-q", PROMPT, "--oneshot", "--format", "stream-json", "-m", "hermes-model",
      "--provider", "nous", "--reasoning", "high"]);
    expect(drive(turn.session(settings("nous/hermes-model"), PROMPT, NONCE), []).steps).toEqual([{ kind: "stdin", text: "" }]);
    expect(drive(turn.session(settings("nous/hermes-model"), PROMPT, NONCE), [line({ type: "result", result: "DONE" }), exit(0)]).outcome).toBe("completed");
    expect(drive(turn.session(settings("nous/hermes-model"), PROMPT, NONCE), [line({ type: "result", result: 3 })]).outcome).toBe("failed");
  });
});

describe("the stdio session turns: their own handshake, the prompt frame, approvals answered allow", () => {
  test("ACP (TURN-A3, as the shipped client): the HTTP capability, both pinned settings offered, set and CONFIRMED, the prompt, allow_once only", () => {
    const turn = turnOf("opencode-acp", "opencode");
    const session = turn.session(settings("anthropic/claude-model"), PROMPT, NONCE);
    const first = session.start();
    expect(sent(first.steps)).toEqual([{ jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "afw-bootstrap", version: "0.0.0" } } }]);
    const newSession = sent(session.receive(line({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } })).steps);
    expect(newSession).toEqual([{ jsonrpc: "2.0", id: 2, method: "session/new",
      params: { cwd: join("checkout"), mcpServers: [{ type: "http", name: "afw", url: "http://127.0.0.1:47001/", headers: [] }] } }]);
    const configure = sent(session.receive(line({ jsonrpc: "2.0", id: 2, result: { sessionId: "s-1", configOptions: [
      { id: "model", currentValue: "other", options: [{ value: "anthropic/claude-model" }, { value: "other" }] },
      { id: "thought_level", currentValue: "high", options: [{ value: "high" }] }] } })).steps);
    expect(configure).toEqual([{ jsonrpc: "2.0", id: 3, method: "session/set_config_option", params: { sessionId: "s-1", configId: "model", value: "anthropic/claude-model" } }]);
    // Before the prompt a permission request is cancelled, whatever it offers.
    expect(sent(session.receive(line({ jsonrpc: "2.0", id: 89, method: "session/request_permission", params: { sessionId: "s-1",
      options: [{ optionId: "once", kind: "allow_once" }] } })).steps)).toEqual([{ jsonrpc: "2.0", id: 89, result: { outcome: { outcome: "cancelled" } } }]);
    // The prompt follows only the peer's own confirmation of BOTH pinned values.
    const prompt = sent(session.receive(line({ jsonrpc: "2.0", id: 3, result: { configOptions: [
      { id: "model", currentValue: "anthropic/claude-model" }, { id: "thought_level", currentValue: "high" }] } })).steps);
    expect(prompt).toEqual([{ jsonrpc: "2.0", id: 4, method: "session/prompt", params: { sessionId: "s-1", prompt: [{ type: "text", text: PROMPT }] } }]);
    // During the prompt: this session's allow_once is selected; allow_always alone, no allow, or another session are cancelled; another method is unsupported.
    expect(sent(session.receive(line({ jsonrpc: "2.0", id: 90, method: "session/request_permission", params: { sessionId: "s-1",
      options: [{ optionId: "reject", kind: "reject_once" }, { optionId: "always", kind: "allow_always" }, { optionId: "once", kind: "allow_once" }] } })).steps))
      .toEqual([{ jsonrpc: "2.0", id: 90, result: { outcome: { outcome: "selected", optionId: "once" } } }]);
    for (const [id, params] of [[91, { sessionId: "s-1", options: [{ optionId: "reject", kind: "reject_once" }] }],
      [92, { sessionId: "s-1", options: [{ optionId: "always", kind: "allow_always" }] }], [93, { sessionId: "other", options: [{ optionId: "once", kind: "allow_once" }] }]] as const) {
      expect(sent(session.receive(line({ jsonrpc: "2.0", id, method: "session/request_permission", params })).steps)).toEqual([{ jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } }]);
    }
    expect(sent(session.receive(line({ jsonrpc: "2.0", id: 94, method: "fs/write_text_file", params: {} })).steps)[0]).toMatchObject({ id: 94, error: { code: -32601 } });
    session.receive(line({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s-1", update: { sessionUpdate: "config_option_update",
      configOptions: [{ id: "model", currentValue: "observed-model" }] } } }));
    const end = session.receive(line({ jsonrpc: "2.0", id: 4, result: { stopReason: "end_turn" } }));
    expect(end.outcome).toBe("completed");
    expect(session).toMatchObject({ approvalsAnswered: 1, approvalsWithoutAllow: 4, modelObserved: "anthropic/claude-model" });
  }, 15_000);

  test("ACP fails closed: another protocol version, no HTTP capability, no session, an unoffered or unconfirmed pinned setting, another stop reason, an early exit", () => {
    const turn = turnOf("hermes-acp", "hermes");
    const run = (inputs: TurnInput[]) => drive(turn.session(settings(), PROMPT, NONCE), inputs);
    const init = line({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
    const both = [{ id: "model", currentValue: "anthropic/claude-model", options: [{ value: "anthropic/claude-model" }] }, { id: "effort", currentValue: "high", options: [{ value: "high" }] }];
    expect(run([line({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 2 } })]).outcome).toBe("failed");
    expect(run([line({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } })])).toMatchObject({ outcome: "failed", reason: "the ACP peer cannot use the worker's HTTP broker endpoint" });
    expect(run([init, line({ jsonrpc: "2.0", id: 2, result: {} })]).outcome).toBe("failed");
    expect(run([init, line({ jsonrpc: "2.0", id: 2, result: { sessionId: "s", configOptions: [{ id: "model", currentValue: "x", options: [{ value: "x" }] }, both[1]] } })]))
      .toMatchObject({ outcome: "failed", reason: "the ACP peer does not offer the pinned model" });
    expect(run([init, line({ jsonrpc: "2.0", id: 2, result: { sessionId: "s", configOptions: [both[0]] } })])).toMatchObject({ outcome: "failed", reason: "the ACP peer does not offer the pinned effort" });
    expect(run([init, line({ jsonrpc: "2.0", id: 2, result: { sessionId: "s" } })])).toMatchObject({ outcome: "failed", reason: "the ACP peer does not offer the pinned model" });
    // Set, but the reply confirms nothing (no options) or another value: no prompt.
    const set = [init, line({ jsonrpc: "2.0", id: 2, result: { sessionId: "s", configOptions: [{ ...both[0], currentValue: "x", options: [{ value: "x" }, { value: "anthropic/claude-model" }] }, both[1]] } })];
    expect(run([...set, line({ jsonrpc: "2.0", id: 3, result: {} })])).toMatchObject({ outcome: "failed", reason: "the ACP peer did not confirm the pinned model and effort" });
    expect(run([...set, line({ jsonrpc: "2.0", id: 3, result: { configOptions: [{ id: "model", currentValue: "x" }, both[1]] } })])).toMatchObject({ outcome: "failed" });
    expect(run([init, line({ jsonrpc: "2.0", id: 2, result: { sessionId: "s", configOptions: both } }), line({ jsonrpc: "2.0", id: 3, result: { stopReason: "refusal" } })]).outcome).toBe("failed");
    expect(run([line({ jsonrpc: "2.0", id: 1, error: { code: -1 } })]).outcome).toBe("failed");
    expect(run([exit(0)]).outcome).toBe("failed");
  }, 15_000);

  test("the Codex app server: initialize, a thread with the pinned settings, the turn, both approval generations answered allow", () => {
    const turn = turnOf("app-server", "codex");
    expect(turn.argv(settings(), PROMPT)).toEqual(["app-server"]);
    const session = turn.session(settings(), PROMPT, NONCE);
    expect(sent(session.start().steps)[0]).toMatchObject({ id: 1, method: "initialize" });
    expect(sent(session.receive(line({ id: 1, result: {} })).steps)).toEqual([{ method: "initialized" },
      { id: 2, method: "thread/start", params: { model: "anthropic/claude-model", cwd: join("checkout"), config: { model_reasoning_effort: "high" } } }]);
    expect(sent(session.receive(line({ id: 2, result: { thread: { id: "th-1" }, model: "served-model" } })).steps)).toEqual([{ id: 3, method: "turn/start",
      params: { threadId: "th-1", model: "anthropic/claude-model", effort: "high", input: [{ type: "text", text: PROMPT }] } }]);
    expect(sent(session.receive(line({ id: 50, method: "item/commandExecution/requestApproval", params: {} })).steps)).toEqual([{ id: 50, result: { decision: "accept" } }]);
    expect(sent(session.receive(line({ id: 51, method: "applyPatchApproval", params: {} })).steps)).toEqual([{ id: 51, result: { decision: "approved" } }]);
    expect(sent(session.receive(line({ id: 52, method: "unknown/request", params: {} })).steps)[0]).toMatchObject({ id: 52, error: { code: -32601 } });
    expect(session.receive(line({ method: "turn/completed", params: { threadId: "other", turn: { status: "completed" } } })).outcome).toBeUndefined();
    expect(session.receive(line({ method: "turn/completed", params: { threadId: "th-1", turn: { status: "completed" } } })).outcome).toBe("completed");
    expect(session).toMatchObject({ approvalsAnswered: 2, modelObserved: "served-model" });
    const failed = turn.session(settings(), PROMPT, NONCE);
    expect(drive(failed, [line({ id: 1, result: {} }), line({ id: 2, result: { thread: { id: "t" } } }),
      line({ method: "turn/completed", params: { threadId: "t", turn: { status: "failed" } } })]).outcome).toBe("failed");
    expect(drive(turn.session(settings(), PROMPT, NONCE), [line({ id: 1, result: {} }), line({ id: 2, result: {} })]).outcome).toBe("failed");
  });

  test("Pi RPC: the state, then the nonce-bound prompt, completed only when an accepted prompt's agent settles", () => {
    const turn = turnOf("pi --mode rpc", "pi");
    expect(turn.argv(settings(), PROMPT)).toEqual(["--mode", "rpc", "--model", "anthropic/claude-model", "--thinking", "high"]);
    const session = turn.session(settings(), PROMPT, NONCE);
    expect(sent(session.start().steps)).toEqual([{ id: "config", type: "get_state" }]);
    expect(sent(session.receive(line({ type: "response", command: "get_state", id: "config", success: true, data: { model: { id: "pi-model" } } })).steps))
      .toEqual([{ id: NONCE, type: "prompt", message: PROMPT }]);
    session.receive(line({ type: "response", command: "prompt", id: NONCE, success: true }));
    expect(session.receive(line({ type: "agent_settled", aborted: false })).outcome).toBe("completed");
    expect(session.modelObserved).toBe("pi-model");
    expect(drive(turn.session(settings(), PROMPT, NONCE), [line({ type: "response", command: "get_state", id: "config", success: true }),
      line({ type: "agent_settled", aborted: false })]).outcome).toBe("failed");
    expect(drive(turn.session(settings(), PROMPT, NONCE), [line({ type: "response", success: false })]).outcome).toBe("failed");
  });
});

describe("the HTTP server turn: the announced loopback server, a session, the message, permission events answered allow", () => {
  test("it opens the event stream and a session, posts the message with the provider/model pair, and allows its own permissions", () => {
    const turn = turnOf("opencode-http", "opencode");
    expect(turn.argv(settings("opencode/big-pickle"), PROMPT)).toEqual(["serve", "--hostname", "127.0.0.1", "--port", "0"]);
    expect(turn.listening!.exec("opencode server listening on http://127.0.0.1:4096")![1]).toBe("http://127.0.0.1:4096");
    const session = turn.session(settings("opencode/big-pickle"), PROMPT, NONCE);
    expect(session.start().steps).toEqual([]);
    expect(session.receive({ kind: "listening", url: "http://127.0.0.1:4096" }).steps).toEqual([
      { kind: "http", id: "events", method: "GET", path: "/event", stream: true }, { kind: "http", id: "session", method: "POST", path: "/session", body: {} }]);
    expect(session.receive({ kind: "http-response", id: "session", status: 200, body: JSON.stringify({ id: "ses 1" }) }).steps).toEqual([
      { kind: "http", id: "message", method: "POST", path: "/session/ses%201/message",
        body: { model: { providerID: "opencode", modelID: "big-pickle" }, variant: "high", parts: [{ type: "text", text: PROMPT }] } }]);
    expect(session.receive({ kind: "http-event", data: JSON.stringify({ type: "permission.updated", properties: { id: "p1", sessionID: "ses 1" } }) }).steps).toEqual([
      { kind: "http", id: "permission:p1", method: "POST", path: "/session/ses%201/permissions/p1", body: { response: "once" } }]);
    expect(session.receive({ kind: "http-event", data: JSON.stringify({ type: "permission.updated", properties: { id: "p2", sessionID: "other" } }) }).steps).toEqual([]);
    expect(session.receive({ kind: "http-event", data: "not json" }).steps).toEqual([]);
    const done = session.receive({ kind: "http-response", id: "message", status: 200,
      body: JSON.stringify({ info: { role: "assistant", finish: "stop", providerID: "opencode", modelID: "big-pickle" }, parts: [] }) });
    expect(done.outcome).toBe("completed");
    expect(session).toMatchObject({ approvalsAnswered: 1, modelObserved: "opencode/big-pickle" });
  });

  test("it fails closed: a non-loopback announcement, no session, a message without a stop finish, an early exit", () => {
    const turn = turnOf("opencode-http", "opencode");
    const fresh = () => turn.session(settings("opencode/big-pickle"), PROMPT, NONCE);
    expect(fresh().receive({ kind: "listening", url: "http://0.0.0.0:4096" }).outcome).toBe("failed");
    const noSession = fresh();
    noSession.receive({ kind: "listening", url: "http://127.0.0.1:4096" });
    expect(noSession.receive({ kind: "http-response", id: "session", status: 401, body: "{}" }).outcome).toBe("failed");
    const errored = fresh();
    errored.receive({ kind: "listening", url: "http://127.0.0.1:4096" });
    errored.receive({ kind: "http-response", id: "session", status: 200, body: JSON.stringify({ id: "s" }) });
    expect(errored.receive({ kind: "http-response", id: "message", status: 200, body: JSON.stringify({ info: { role: "assistant", finish: "stop", error: { name: "x" } } }) }).outcome).toBe("failed");
    expect(fresh().receive({ kind: "exit", code: 0 }).outcome).toBe("failed");
  });
});

describe("a finished session ignores every later input (one outcome per turn)", () => {
  test("after the outcome nothing more is sent and the outcome never changes", () => {
    const session = turnOf("stream-json", "claude").session(settings(), PROMPT, NONCE);
    session.start();
    expect(session.receive(line({ type: "result", subtype: "error" })).outcome).toBe("failed");
    expect(session.receive(line({ type: "result", subtype: "success" }))).toEqual({ steps: [] });
    expect(session.receive(exit(0))).toEqual({ steps: [] });
  });
});
