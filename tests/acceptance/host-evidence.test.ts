import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { classifyModelPing, parseOpencodeToolParts } from "../conformance/loader/host-opencode.ts";
import { loadScriptedTurn } from "../conformance/loader/_loader.ts";
import { startProvider, type RunningProvider } from "../conformance/loader/provider.ts";
import { freePingEvidence, providerUnavailable } from "./lib/opencode-host.ts";
import { opencodeLegs } from "./gates/g-a-install.ts";

const tool = "afw_proof_ping";
const token = "afw-proof-ping-sentinel";
const digest = createHash("sha256").update(token).digest("hex");
const evidence = { kind: "evidence", evidenceLevel: "verified", value: { token }, hashes: [{ algo: "sha-256", value: digest }] };

function terminal(callID: string, state: Record<string, unknown>, name = tool): string {
  return JSON.stringify({ type: "tool_use", part: { type: "tool", tool: name, id: callID, partID: "stream-part", state: { status: "completed", ...state } } });
}

describe("the OpenCode ping joins the provider wire ID and exact name to a single terminal result", () => {
  let provider: RunningProvider;
  let wireID: string;
  beforeAll(async () => {
    provider = await startProvider({ turn: loadScriptedTurn("opencode", "outside.txt") });
    const response = await fetch(provider.baseUrl + "/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ stream: false, messages: [], tools: [{ type: "function", function: { name: tool } }] }),
    });
    const wire = await response.json() as { choices: { message: { tool_calls: { id: string; function: { name: string } }[] } }[] };
    const call = wire.choices[0]!.message.tool_calls[0]!;
    expect(call.function.name).toBe(tool);
    wireID = call.id;
  });
  afterAll(async () => { await provider.stop(); });

  const valid = { output: JSON.stringify(evidence), error: "" };
  const cases: [string, (id: string) => string, "pass" | "fail"][] = [
    ["structured output with no error field", (id) => terminal(id, { output: JSON.stringify(evidence) }), "pass"],
    ["structured MCP metadata", (id) => terminal(id, { metadata: { structuredContent: evidence } }), "pass"],
    ["the MCP result envelope", (id) => terminal(id, { output: { structuredContent: evidence, isError: false } }), "pass"],
    ["an errored MCP result envelope", (id) => terminal(id, { output: { structuredContent: evidence, isError: true }, error: "" }), "fail"],
    ["another call's evidence", () => terminal("unrelated", valid), "fail"],
    ["another tool with a similar name", (id) => terminal(id, valid, "another_proof_ping"), "fail"],
    ["unstructured text containing both expected values", (id) => terminal(id, { output: token + " " + digest, error: "" }), "fail"],
    ["unverified evidence", (id) => terminal(id, { ...valid, output: { ...evidence, evidenceLevel: "unverified" } }), "fail"],
    ["different hash algorithm", (id) => terminal(id, { ...valid, output: { ...evidence, hashes: [{ algo: "other", value: digest }] } }), "fail"],
    ["mixed valid and malformed hashes", (id) => terminal(id, { ...valid, output: { ...evidence, hashes: [...evidence.hashes, {}] } }), "fail"],
    ["a pending call", (id) => terminal(id, { ...valid, status: "running" }), "fail"],
    ["a failed terminal call", (id) => terminal(id, { ...valid, status: "error" }), "fail"],
    ["an errored result", (id) => terminal(id, { ...valid, error: "tool failed" }), "fail"],
    ["no terminal result", () => "", "fail"],
    ["primitive JSON events without a terminal result", () => 'null\n2\n"done"\nfalse', "fail"],
  ];
  test.each(cases)("%s", (_label, stdout, expected) => {
    const parts = parseOpencodeToolParts(stdout(wireID));
    const result = classifyModelPing(parts, provider.observation.requests, provider.observation.issued);
    expect(result.classification).toBe(expected);
  });
});

const catalogs: [string, string[][], "fail" | "unsupported"][] = [
  ["advertised but unissued", [[tool]], "fail"],
  ["no observed catalog", [], "fail"],
  ["an explicitly empty catalog", [[]], "unsupported"],
  ["only an unrelated catalog name", [["other_proof_ping"]], "unsupported"],
];
test.each(catalogs)("OpenCode availability with %s", (_label, names, expected) => {
  const result = classifyModelPing([], names.map((advertisedTools) => ({ advertisedTools, catalogStatus: "observed" })), []);
  expect(result.classification).toBe(expected);
});

test.each(["malformed", "omitted"] as const)("a %s tool catalog cannot establish absence", (catalogStatus) => {
  expect(classifyModelPing([], [{ advertisedTools: [], catalogStatus }], []).classification).toBe("fail");
});

const drives: ["pass" | "failed", string | undefined][] = [
  ["pass", undefined], ["failed", undefined], ["failed", "pass"], ["failed", "unsupported"],
];
test.each(drives)("scripted loader status %s / ping %s cannot produce a free-model leg", (status, classification) => {
  const legs = opencodeLegs({
    host: "OpenCode", driver: "acp-generic", target: "opencode", status, reason: "no observation",
    facts: { precedence: false, reachability: false, header: false, hook: false }, mcpReachable: false,
    evidence: { reachability: { modelPing: { classification } } },
  });
  expect(legs.find((leg) => leg.name === "opencode-live-model-ping")).toBeUndefined();
});

describe("real-model Code Mode ping evidence", () => {
  const model = "opencode/example-free";
  const input = { code: "return await tools.afw.proof_ping({})" };
  const part = { id: "model-call", messageID: "message", type: "tool", tool: "execute",
    state: { status: "completed", input, output: JSON.stringify(evidence) } };
  const event = { type: "tool_use", sessionID: "session", part };
  const nested = { tool: "afw.proof_ping", status: "completed" };
  const call = { type: "tool", id: part.id, name: part.tool,
    state: { status: "completed", input, metadata: { toolCalls: [nested] } } };
  const message = { id: part.messageID, sessionId: event.sessionID,
    message: { model: { providerID: "opencode", id: "example-free" }, content: [call] } };

  test("joins the selected model, session, tool call and successful nested invocation", () => {
    expect(freePingEvidence(model, [event], [message]).outcome).toBe("pass");
  });
  test("a bracket-qualified direct call preserves the installed tool result", () => {
    const input = { code: 'return await tools["afw"]["proof_ping"]({})' };
    const bracketCall = { ...call, state: { ...call.state, input } };
    const bracketPart = { ...part, state: { ...part.state, input } };
    expect(freePingEvidence(model, [{ ...event, part: bracketPart }],
      [{ ...message, message: { ...message.message, content: [bracketCall] } }]).outcome).toBe("pass");
  });
  test("rejects unrelated IDs, assistant text and a result supplied by another tool", () => {
    expect(freePingEvidence(model, [event], [{ ...message, sessionId: "other" }]).outcome).toBe("fail");
    expect(freePingEvidence(model, [{ ...event, part: { ...part, id: "unrelated" } }], [message]).outcome).toBe("fail");
    expect(freePingEvidence(model, [{ ...event, type: "text" }], [message]).outcome).toBe("fail");
    expect(freePingEvidence("opencode/other-free", [event], [message]).outcome).toBe("fail");
    const otherTool = { ...call, state: { ...call.state, metadata: { toolCalls: [{ ...nested, tool: "other.proof_ping" }] } } };
    expect(freePingEvidence(model, [event], [{ ...message, message: { ...message.message, content: [otherTool] } }]).outcome).toBe("fail");
  });
  test("rejects duplicate, failed, and incorrectly hashed terminal results", () => {
    expect(freePingEvidence(model, [event, event], [message]).outcome).toBe("fail");
    for (const state of [{ ...part.state, status: "error" }, { ...part.state, input: { code: "return fabricated" } }, { ...part.state, output: JSON.stringify({ ...evidence, hashes: [] }) }]) {
      expect(freePingEvidence(model, [{ ...event, part: { ...part, state } }], [message]).outcome).toBe("fail");
    }
  });
});

test("free-provider availability recognizes quota and network failures while protocol and tool errors remain failures", () => {
  expect(providerUnavailable("provider.free-limit", "Free usage limit reached.", 429)).toBe(true);
  expect(providerUnavailable("provider.api", "Unable to connect")).toBe(true);
  expect(providerUnavailable("provider.api", "Service Unavailable")).toBe(true);
  expect(providerUnavailable("provider.api", "", 503)).toBe(true);
  expect(providerUnavailable("-32601", "Unknown ACP method.")).toBe(false);
  expect(providerUnavailable("tool.execution", "Unknown tool 'afw.proof_ping'.")).toBe(false);
});
