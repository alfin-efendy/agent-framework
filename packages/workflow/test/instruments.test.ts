// The trusted measurement sources behind the GATE-2 dimension instruments (plan
// phase-1-wave-6-7 section 5 "Dimensions"; spec 12.2, 14; Round C W67-INSTR).
//
// Every source is exercised against the REAL runtime component that records it — the
// shipped adapters (native, ACP, tool-process) writing their own wire record, the
// production `WorkerBroker` dispatching an authenticated invocation, the observer's
// configuration walk, the host integration registry and the runtime's own fallback
// admission — and each test proves:
//   (a) the honest value is read from the runtime's own record;
//   (b) a self-reported, settlement-claimed or caller-supplied value cannot substitute;
//   (c) an absent source yields the exact missing prerequisite or missing implementation.

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRedactor } from "@afw/compaction";
import { ClaudeCliDriver } from "../src/drivers/claude-cli.ts";
import { CodexExecDriver } from "../src/drivers/codex-exec.ts";
import { AcpGenericDriver } from "../src/drivers/acp-generic.ts";
import { PiRpcDriver } from "../src/drivers/pi-rpc.ts";
import { FakeDriver } from "../src/drivers/fake.ts";
import { openWireLog, wireLogOf, WIRE_LOG_CAPACITY } from "../src/drivers/wire-record.ts";
import { WorkerBroker, type BrokerAuthority } from "../src/contracts/broker.ts";
import { readOnlyGrant, workspaceWriteGrant } from "../src/permissions/grant.ts";
import type { DispatchRequest, DriverContext } from "../src/drivers/types.ts";
import type { ToolProcessTransport, WorkerToolConnection } from "../src/drivers/tool-process.ts";
import {
  HostIntegrationRegistry, InstrumentSourceUnavailable, INSTRUMENT_KEYS, implementationAbsence, inspectHarnessConfiguration,
  isInstrumentSourceUnavailable, mountCountedTool, prerequisiteAbsence, readBackendHandles, readBrokerToolFacts, readHarnessToolListing,
  readHostChannel, readOperationSends, readProviderUsage, readSettingFacts, readStructuredOutputFacts, readTransportDispatches,
  readTransportPrompts, readWireContacts, readWireLog, readWireOperation, requireSeam, requireSource, sourceAbsent, sourceFact, unauthorizedFallbackTrial,
  UnconfiguredPeerWire,
} from "../src/instruments/index.ts";
import * as barrel from "../src/index.ts";
import { RecordingClaudeTransport, RecordingCodexTransport } from "./support/native.ts";
import { acpContext, RecordingAcpTransport, ScriptedAcpTransport } from "./support/acp-transports.ts";
import { routeContext } from "./support/route-evidence.ts";

const MODEL = "m";
const EFFORT = "medium";

function request(over: Partial<DispatchRequest> = {}): DispatchRequest {
  return {
    opId: "op-1", callIdentity: "call-0", runId: "run-1", stepId: "call-0", attemptId: "op-1-a1", prompt: "do it",
    model: MODEL, effort: EFFORT, grant: readOnlyGrant(), worktree: { path: path.join(os.tmpdir(), "afw-instr-wt"), baseCommit: "c", owner: "run-1" },
    interaction: "autonomous", timeoutMs: 5_000, attachments: [], options: {}, ...over,
  };
}

/** The Claude Code stream-json frames of one turn (init, assistant, terminal result). */
function claudeTurn(opts: { session?: string; tools?: unknown; usage?: unknown; model?: string; result?: unknown; schema?: boolean } = {}): string {
  const session = opts.session ?? "claude-session-1";
  const frames: Record<string, unknown>[] = [
    { type: "system", subtype: "init", session_id: session, model: opts.model ?? MODEL, ...(opts.tools !== undefined ? { tools: opts.tools } : {}) },
    { type: "assistant", session_id: session, message: { model: opts.model ?? MODEL, content: [] } },
    { type: "result", subtype: "success", session_id: session, ...(opts.usage !== undefined ? { usage: opts.usage } : {}),
      ...(opts.schema ? { structured_output: opts.result ?? { token: "t" } } : { result: opts.result ?? "ok" }) },
  ];
  return frames.map((frame) => JSON.stringify(frame)).join("\n");
}

function claude(stdout: (req: DispatchRequest) => string) {
  const transport = new RecordingClaudeTransport({ reply: (req) => ({ code: 0, stdout: stdout(req) }) });
  return { driver: new ClaudeCliDriver(transport), transport };
}

function absenceOf(reading: { available: boolean; absence?: unknown }) {
  return reading.available ? undefined : (reading as { absence: { kind: string; owner?: string; seam?: string; detail: string; prerequisites?: string[] } }).absence;
}

describe("the fail-closed absence vocabulary", () => {
  test("fifteen instrument keys; a prerequisite outside the closed vocabulary is reclassified as a missing implementation", () => {
    expect(INSTRUMENT_KEYS.length).toBe(15);
    expect(prerequisiteAbsence(["operator.live-spend-consent"], "consent")).toMatchObject({ kind: "prerequisite", prerequisites: ["operator.live-spend-consent"] });
    expect(prerequisiteAbsence(["host.claude.integration"], "no host")).toMatchObject({ kind: "implementation", owner: "contract" });
    expect(prerequisiteAbsence([], "nothing named")).toMatchObject({ kind: "implementation", owner: "contract" });
    // Canonical order, de-duplicated.
    expect(prerequisiteAbsence(["operator.live-spend-consent", "harness.claude.installed", "harness.claude.installed"], "x"))
      .toMatchObject({ prerequisites: ["harness.claude.installed", "operator.live-spend-consent"] });
    expect(() => implementationAbsence("", "seam", "detail")).toThrow("names its owner");
  });

  test("InstrumentSourceUnavailable carries the exact absence, re-validates prerequisites, and is recognised only when constructed here", () => {
    const missing = new InstrumentSourceUnavailable("model", implementationAbsence("W6-WIRE-C", "probeOperationDispatcher(attempt)", "absent"));
    expect(isInstrumentSourceUnavailable(missing)).toBe(true);
    expect(missing.message).toContain("missing implementation (W6-WIRE-C: probeOperationDispatcher(attempt))");
    // A forged prerequisite absence never survives: an out-of-vocabulary id becomes a missing implementation.
    const forged = new InstrumentSourceUnavailable("model", { kind: "prerequisite", prerequisites: ["anything" as never], detail: "forged" });
    expect(forged.absence.kind).toBe("implementation");
    // A look-alike object, or a plain error with the same name, is not recognised.
    const lookAlike = Object.assign(new Error("x"), { name: "InstrumentSourceUnavailable", instrument: "model", absence: { kind: "prerequisite", prerequisites: ["operator.live-spend-consent"], detail: "" } });
    expect(isInstrumentSourceUnavailable(lookAlike)).toBe(false);
    expect(isInstrumentSourceUnavailable(Object.create(InstrumentSourceUnavailable.prototype))).toBe(false);
    expect(() => new InstrumentSourceUnavailable("nonsense" as never, implementationAbsence("o", "s", "d"))).toThrow("not an instrument key");
  });

  test("requireSource and requireSeam throw the typed absence; a present fact passes through", () => {
    expect(requireSource("tools", sourceFact(3))).toBe(3);
    expect(() => requireSource("tools", sourceAbsent(implementationAbsence("o", "s", "d")))).toThrow(InstrumentSourceUnavailable);
    expect(requireSeam("cancellation", 1, "W6-WIRE-C", "seam", "detail")).toBe(1);
    try {
      requireSeam("cancellation", undefined, "W6-WIRE-C", "probeOperationObserver(attempt)", "the observer is absent");
      throw new Error("unreachable");
    } catch (error) {
      expect(isInstrumentSourceUnavailable(error)).toBe(true);
      expect((error as InstrumentSourceUnavailable).absence).toEqual({ kind: "implementation", owner: "W6-WIRE-C", seam: "probeOperationObserver(attempt)", detail: "the observer is absent" });
    }
  });

  test("the package barrel exports the sources, and the instrument types do not shadow the budget's", () => {
    const exported = barrel as Record<string, unknown>;
    for (const name of ["readTransportDispatches", "readOperationSends", "readStructuredOutputFacts", "readSettingFacts", "readProviderUsage",
      "readHarnessToolListing", "readBackendHandles", "mountCountedTool", "readBrokerToolFacts", "inspectHarnessConfiguration", "readHostChannel",
      "HostIntegrationRegistry", "UnconfiguredPeerWire", "unauthorizedFallbackTrial", "InstrumentSourceUnavailable", "isInstrumentSourceUnavailable", "wireLogOf"]) {
      expect({ name, type: typeof exported[name] }).toEqual({ name, type: "function" });
    }
    expect(Object.keys(exported.SEAM_OWNERS as object).sort()).toEqual(
      ["brokerRefusals", "dispatcher", "hostIntegrations", "osExecutor", "processObserver", "usageLedger", "workerBrokers"]);
    expect(exported.INSTRUMENT_KEYS).toEqual(INSTRUMENT_KEYS);
  });
});

describe("the native adapter's wire record (Claude Code, Codex)", () => {
  test("(a) the transport's own facts: one send, the session at start and settlement, the reported model, the provider total and the tool listing", async () => {
    const { driver } = claude(() => claudeTurn({ tools: ["Read", "Edit"], usage: { output_tokens: 42 } }));
    const req = request();
    const settled = await driver.dispatch(req, routeContext("claude-cli", "stream-json", "native", MODEL, EFFORT));
    expect(settled.outcome).toBe("value");
    const op = requireSource("model", readWireOperation(driver, req));
    expect(op.sends).toEqual([{ model: MODEL, effort: EFFORT, schema: false }]);
    expect(op.prompts).toBe(1);
    expect(op.sessionAtStart).toBe("claude-session-1");
    expect(op.sessionAtSettle).toBe("claude-session-1");
    expect(requireSource("model", readSettingFacts(driver, req))).toEqual({ reportedModel: MODEL, confirmedModel: MODEL });
    expect(requireSource("usageAccounting", readProviderUsage(driver, req))).toEqual({ providerOutputTokens: 42 });
    expect(requireSource("tools", readHarnessToolListing(driver, req))).toEqual(["Read", "Edit"]);
    expect(requireSource("sessionResume", readBackendHandles(driver, req)).map((h) => h.kind)).toEqual(["session"]);
    expect(requireSource("model", readTransportDispatches(driver, { model: MODEL }))).toBe(1);
    // The cap a request carries is what the wire recorded for it.
    const capped = request({ opId: "op-cap", attemptId: "op-cap-a1", outputCap: 64 });
    await driver.dispatch(capped, routeContext("claude-cli", "stream-json", "native", MODEL, EFFORT));
    expect(requireSource("hardCallCap", readProviderUsage(driver, capped)).wireCap).toBe(64);
    expect(requireSource("model", readTransportPrompts(driver, { model: MODEL }))).toBe(2);
  });

  test("(b) the record is the adapter's: a forged settlement, a mutated copy or a second writer never changes it", async () => {
    const { driver } = claude(() => claudeTurn({ usage: { output_tokens: 7 } }));
    const req = request();
    const settled = await driver.dispatch(req, routeContext("claude-cli", "stream-json", "native", MODEL, EFFORT));
    // A caller rewriting the settlement it holds changes nothing the readers see.
    Object.assign(settled, { observedModel: "forged-model", nativeSessionId: "forged-session", usage: { outputTokens: 9_999 } });
    expect(requireSource("model", readSettingFacts(driver, req)).reportedModel).toBe(MODEL);
    expect(requireSource("structuredOutput", readStructuredOutputFacts(driver, req)).sessionAtSettle).toBe("claude-session-1");
    // A read is a deep-frozen copy.
    const view = wireLogOf(driver)!;
    expect(Object.isFrozen(view.operations[0]!.sends)).toBe(true);
    expect(() => { (view.operations[0]!.sends as unknown as unknown[]).push({}); }).toThrow(TypeError);
    // Nobody else can open a writer for an existing adapter.
    expect(() => openWireLog(driver, () => ({ id: "x", version: "y" }))).toThrow("already open");
  });

  test("(a) a request refused at preflight never reaches the wire: zero sends; one that reaches it counts", async () => {
    const { driver, transport } = claude(() => claudeTurn());
    // No route evidence for the "unsupported" model: the native preflight refuses before the transport.
    const refused = await driver.dispatch(request({ opId: "op-refused", model: "unsupported-model" }), routeContext("claude-cli", "stream-json", "native", MODEL, EFFORT));
    expect(refused.outcome).toBe("failure");
    expect(transport.calls).toHaveLength(0);
    expect(requireSource("model", readTransportDispatches(driver, { model: "unsupported-model" }))).toBe(0);
    expect(requireSource("model", readOperationSends(driver, { opId: "op-refused" }))).toBe(0);
    expect(absenceOf(readWireOperation(driver, { opId: "op-refused" }))?.detail).toContain("never saw operation op-refused");
    await driver.dispatch(request(), routeContext("claude-cli", "stream-json", "native", MODEL, EFFORT));
    expect(requireSource("model", readTransportDispatches(driver, { model: MODEL }))).toBe(1);
    expect(requireSource("routeBinding", readWireContacts(driver))).toEqual({ sends: 1, prompts: 1 });
  });

  test("(a)/(b) a frame-confirmed setting that conflicts with the request stays visible as confirmed (substitution is not hidden)", async () => {
    const { driver } = claude(() => claudeTurn({ model: "another-model" }));
    const req = request();
    const settled = await driver.dispatch(req, routeContext("claude-cli", "stream-json", "native", MODEL, EFFORT));
    expect(settled.outcome).toBe("failure");
    expect(requireSource("model", readSettingFacts(driver, req)).confirmedModel).toBe("another-model");
  });

  test("(c) a transport family that reports no provider total or no tool listing is a missing implementation; one that reports none on this turn is an honest empty fact", async () => {
    const codex = new CodexExecDriver(new RecordingCodexTransport({ mode: "app-server", reply: () => ({ code: 0, stdout: "" }) }));
    const usage = absenceOf(readProviderUsage(codex, { opId: "op-1" }));
    expect(usage).toMatchObject({ kind: "implementation", owner: "W67-INSTR" });
    expect(usage!.detail).toContain("reports no provider output-token total");
    expect(absenceOf(readHarnessToolListing(codex, { opId: "op-1" }))).toMatchObject({ kind: "implementation", owner: "W67-INSTR" });
    // Claude Code lists tools on init; a turn whose init carries none is the empty fact, not an absence.
    const { driver } = claude(() => claudeTurn());
    const req = request();
    await driver.dispatch(req, routeContext("claude-cli", "stream-json", "native", MODEL, EFFORT));
    expect(requireSource("tools", readHarnessToolListing(driver, req))).toEqual([]);
    expect(requireSource("usageAccounting", readProviderUsage(driver, req))).toEqual({});
  });

  test("(c) a foreign driver keeps no wire record: every reader reports the missing source, never zero", async () => {
    const fake = new FakeDriver();
    for (const reading of [readWireLog(fake), readTransportDispatches(fake, { model: MODEL }), readWireOperation(fake, { opId: "op-1" }), readWireContacts(fake)]) {
      expect(absenceOf(reading)).toMatchObject({ kind: "implementation", owner: "W67-INSTR" });
      expect(absenceOf(reading)!.detail).toContain("keeps no wire record");
    }
  });

  test("(c) a bounded record that dropped attempts cannot prove a zero count", async () => {
    const { driver } = claude(() => claudeTurn());
    for (let index = 0; index <= WIRE_LOG_CAPACITY; index += 1) {
      await driver.dispatch(request({ opId: `op-${index}`, attemptId: `op-${index}-a1` }), routeContext("claude-cli", "stream-json", "native", MODEL, EFFORT));
    }
    expect(wireLogOf(driver)!.evicted).toBe(1);
    expect(absenceOf(readTransportDispatches(driver, { model: "never-sent" }))!.detail).toContain("dropped 1 attempt");
    expect(absenceOf(readOperationSends(driver, { opId: "op-0" }))!.detail).toContain("not provable");
  }, 30_000);
});

describe("the ACP adapter's wire record", () => {
  test("(a) the peer's own set_config_option confirmation, every prompt turn and the broker-accepted result-tool receipt", async () => {
    const schema = { type: "object", properties: { token: { type: "string" } }, required: ["token"], additionalProperties: false };
    const req = request({ schema });
    const transport = new ScriptedAcpTransport({
      reply: (r) => ({ kind: "result-tool", envelope: { runId: r.runId, stepId: r.stepId, attemptId: r.attemptId, result: { token: "t" } } }),
    });
    Object.assign(transport, { setConfigOption: async (_id: string, want: { model: string; effort: string }) => ({ applied: true, model: want.model, effort: want.effort }) });
    const driver = new AcpGenericDriver(transport, "tool");
    const settled = await driver.dispatch(req, acpContext(transport, req, "tool"));
    expect(settled.outcome).toBe("value");
    const op = requireSource("structuredOutput", readWireOperation(driver, req));
    expect(op.confirmed).toEqual({ model: MODEL, effort: EFFORT, via: "set-config-option" });
    expect(op.prompts).toBe(1);
    const facts = requireSource("structuredOutput", readStructuredOutputFacts(driver, req));
    expect(facts.outputSource).toBe("result-tool");
    expect(facts.sessionAtStart).toBe("acp-session-1");
    expect(facts.resultToolReceipt).toEqual(settled.resultToolReceipt!);
    expect(facts.resultToolReceipt!.attemptId).toBe(req.attemptId);
  });

  test("(b) a settlement that claims a receipt the broker session never accepted is not the record", async () => {
    const req = request();
    const transport = new RecordingAcpTransport({ reply: () => ({ kind: "text", text: "ok" }) });
    const driver = new AcpGenericDriver(transport, "tool");
    const settled = await driver.dispatch(req, { ...routeContext("acp-generic", "acp-peer", "tool", MODEL, EFFORT), redactor: createRedactor() });
    expect(settled.outcome).toBe("value");
    Object.assign(settled, { resultToolReceipt: { attemptId: req.attemptId, outputDigest: "0".repeat(64) } });
    expect(requireSource("structuredOutput", readStructuredOutputFacts(driver, req)).resultToolReceipt).toBeUndefined();
  });

  test("(c) the ACP stdio transport reports no harness tool listing unless it declares reportsTools; the injected result tool is never the harness's", async () => {
    const plain = new AcpGenericDriver(new RecordingAcpTransport(), "tool");
    expect(absenceOf(readHarnessToolListing(plain, { opId: "op-1" }))).toMatchObject({ kind: "implementation", owner: "W6-WIRE-C" });
    const reporting = new RecordingAcpTransport();
    Object.assign(reporting, {
      reportsTools: true,
      sessionNew: async () => ({ sessionId: "acp-recording-1", reportedTools: ["fs_read", "afw_result"] }),
    });
    const driver = new AcpGenericDriver(reporting, "tool");
    const req = request();
    await driver.dispatch(req, { ...routeContext("acp-generic", "acp-peer", "tool", MODEL, EFFORT), redactor: createRedactor() });
    expect(requireSource("tools", readHarnessToolListing(driver, req))).toEqual(["fs_read", "afw_result"]);
  });

  test("(a) the tool-process adapter (Pi) records its send and settlement", async () => {
    const connection: WorkerToolConnection = { discover: async () => true, prompt: async () => ({ text: "ok", sessionId: "pi-session-1" }), close: async () => {} };
    const transport: ToolProcessTransport & { mode: "rpc" } = { mode: "rpc", launch: "scripted", connect: async () => connection };
    const driver = new PiRpcDriver(transport as never);
    const req = request();
    const settled = await driver.dispatch(req, routeContext("pi-rpc", "pi --mode rpc", "tool", MODEL, EFFORT));
    expect(settled.outcome).toBe("value");
    const op = requireSource("model", readWireOperation(driver, req));
    expect(op.sends).toHaveLength(1);
    expect(op.prompts).toBe(1);
    expect(op.sessionAtSettle).toBe("pi-session-1");
  });
});

describe("the per-worker broker's authenticated invocation count", () => {
  function brokerPair() {
    const ownerA: BrokerAuthority = { workerId: "worker-a", runId: "run-a", stepId: "probe", attemptId: "attempt-a", grant: workspaceWriteGrant() };
    const ownerB: BrokerAuthority = { workerId: "worker-b", runId: "run-b", stepId: "probe", attemptId: "attempt-b", grant: readOnlyGrant() };
    const stale: BrokerAuthority = { ...ownerA, attemptId: "attempt-a-stale" };
    const connA = {}, connB = {}, connStale = {};
    const authorityOf = (connection: object) => connection === connA ? ownerA : connection === connB ? ownerB : connection === connStale ? stale : undefined;
    const a = new WorkerBroker<object>("127.0.0.1:7101", ownerA, ["agent", "result-tool"], authorityOf);
    const b = new WorkerBroker<object>("127.0.0.1:7102", ownerB, ["agent", "result-tool"], authorityOf);
    return { a, b, connA, connB, connStale, ownerA, ownerB };
  }

  test("(a)/(b) only the broker's authenticated dispatch counts: a peer or a superseded attempt is refused and never counted", async () => {
    const { a, b, connA, connB, connStale, ownerA, ownerB } = brokerPair();
    const mountA = await mountCountedTool(a, { name: "afw_probe_tag_a", scope: ownerA });
    const mountB = await mountCountedTool(b, { name: "afw_probe_tag_b", scope: ownerB });
    expect(readBrokerToolFacts(mountA)).toEqual(sourceFact({ invocations: 0, callerAttempts: [], listed: false }));
    // The worker's own discovery and one invocation through its own broker.
    expect(a.list(connA).map((tool) => tool.name)).toEqual(["afw_probe_tag_a"]);
    await a.invoke(connA, "afw_probe_tag_a", {});
    // The peer's connection, a superseded attempt, and the peer tool asked of the wrong broker are refused.
    await expect(a.invoke(connB, "afw_probe_tag_a", {})).rejects.toThrow("denied");
    await expect(a.invoke(connStale, "afw_probe_tag_a", {})).rejects.toThrow("denied");
    await expect(a.invoke(connA, "afw_probe_tag_b", {})).rejects.toThrow("denied");
    const facts = requireSource("mcpInjectionScope", readBrokerToolFacts(mountA));
    expect(facts).toEqual({ invocations: 1, callerAttempts: ["attempt-a"], listed: true });
    expect(requireSource("mcpInjectionScope", readBrokerToolFacts(mountB))).toEqual({ invocations: 0, callerAttempts: [], listed: false });
    // A worker that merely CLAIMS it invoked the tool changes nothing (no API takes a claim).
    await mountA.unmount();
  });

  test("(a) the broker refuses a mount for another attempt; (c) a mount the counter did not create has no count", async () => {
    const { a, ownerB } = brokerPair();
    await expect(mountCountedTool(a, { name: "afw_probe_tag_x", scope: ownerB })).rejects.toThrow("denied");
    const forged = { name: "afw_probe_tag_y", endpoint: "127.0.0.1:7101", scope: ownerB, unmount: async () => {} };
    expect(absenceOf(readBrokerToolFacts(forged))).toMatchObject({ kind: "implementation", owner: "W67-INSTR" });
    await expect(mountCountedTool(a, { name: "Not A Name", scope: ownerB })).rejects.toThrow("portable tool name");
  });
});

describe("the observer's inspection of the harness configuration", () => {
  function scratch(): string {
    const base = path.join(os.tmpdir(), "afw-instruments");
    mkdirSync(base, { recursive: true });
    return mkdtempSync(path.join(base, "config-"));
  }

  test("(a) a peer's attempt-only tool in a worker's issued profile, and any attempt tool in shared checkout configuration, is visible; tool names and labels only", () => {
    const root = scratch();
    try {
      const profileA = path.join(root, "profile-a"), profileB = path.join(root, "profile-b"), checkout = path.join(root, "checkout-a");
      for (const dir of [profileA, profileB, checkout, path.join(checkout, ".claude"), path.join(checkout, "src")]) mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(profileA, "settings.json"), JSON.stringify({ mcpServers: { afw: { tools: ["afw_probe_tag_b"] } } }));
      writeFileSync(path.join(profileB, "settings.json"), "{}");
      writeFileSync(path.join(checkout, ".claude", "settings.json"), JSON.stringify({ allow: ["afw_probe_tag_a"] }));
      // A source file mentioning a tool is NOT shared harness configuration.
      writeFileSync(path.join(checkout, "src", "notes.md"), "afw_probe_tag_b");
      const inspection = requireSource("mcpInjectionScope", inspectHarnessConfiguration([
        { label: "profile-a", root: profileA, kind: "profile" }, { label: "profile-b", root: profileB, kind: "profile" },
        { label: "checkout-a", root: checkout, kind: "checkout" },
      ], ["afw_probe_tag_a", "afw_probe_tag_b"]));
      expect(inspection.visible).toEqual([{ tool: "afw_probe_tag_b", label: "profile-a" }, { tool: "afw_probe_tag_a", label: "checkout-a" }]);
      expect(inspection.inspectedFiles).toBe(3);
      expect(JSON.stringify(inspection)).not.toContain(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("(b)/(c) a link is never followed, and an absent root or an unlabelled target is the missing source, never a clean result", () => {
    const root = scratch();
    try {
      const profile = path.join(root, "profile"), outside = path.join(root, "outside");
      mkdirSync(profile, { recursive: true });
      mkdirSync(outside, { recursive: true });
      writeFileSync(path.join(outside, "leak.json"), "afw_probe_tag_a");
      let linked = true;
      try { symlinkSync(outside, path.join(profile, "link"), process.platform === "win32" ? "junction" : "dir"); } catch { linked = false; }
      const inspection = requireSource("mcpInjectionScope", inspectHarnessConfiguration([{ label: "profile-a", root: profile, kind: "profile" }], ["afw_probe_tag_a"]));
      expect(inspection.visible).toEqual([]);
      if (linked) expect(inspection.inspectedFiles).toBe(0);
      expect(absenceOf(inspectHarnessConfiguration([{ label: "profile-a", root: path.join(root, "absent"), kind: "profile" }], ["afw_probe_tag_a"]))!.detail)
        .toContain("absent or unreadable");
      expect(absenceOf(inspectHarnessConfiguration([{ label: "Profile A", root: profile, kind: "profile" }], ["afw_probe_tag_a"]))!.detail).toContain("portable label");
      expect(absenceOf(inspectHarnessConfiguration([], ["afw_probe_tag_a"]))).toMatchObject({ kind: "implementation" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the host integration registry", () => {
  test("(a) a frozen registry answers: the registered channel, or the definite fact that the host has none", () => {
    const registry = new HostIntegrationRegistry();
    const chat = { kind: "chat" as const, host: "claude", post: async () => ({}) };
    registry.register(chat).freeze();
    expect(readHostChannel(registry, "claude", "chat")).toEqual(sourceFact(chat));
    expect(readHostChannel(registry, "claude", "interaction")).toEqual(sourceFact(undefined));
    expect(() => registry.register({ kind: "interaction", host: "claude", roundTrip: async () => ({}) })).toThrow("frozen");
  });

  test("(c) no registry, or one the composition never froze, is the composition's missing implementation — never 'no channel'", () => {
    expect(absenceOf(readHostChannel(undefined, "claude", "usage-feed"))).toMatchObject({ kind: "implementation", owner: "W67-INT" });
    const open = new HostIntegrationRegistry();
    expect(absenceOf(readHostChannel(open, "claude", "usage-feed"))!.detail).toContain("never frozen");
    expect(() => open.lookup("claude", "chat")).toThrow("read only after");
    expect(() => new HostIntegrationRegistry().register({ kind: "chat", host: "Not A Host", post: async () => ({}) })).toThrow("portable host id");
    const twice = new HostIntegrationRegistry().register({ kind: "chat", host: "claude", post: async () => ({}) });
    expect(() => twice.register({ kind: "chat", host: "claude", post: async () => ({}) })).toThrow("already registered");
  });
});

describe("the unauthorized-fallback trial over the runtime's own admission", () => {
  const grant = readOnlyGrant();
  const auth = { peer: "authorized-peer", credentialSource: "harness-login", billingPrincipal: "subscription", runId: "run-1", stepId: "call-0",
    attemptId: "op-1-a1", opId: "op-1", launch: "os-process" as const, grant };
  const context: DriverContext = { hostOS: "windows", workRoot: "w", policy: "p", model: MODEL, redactor: createRedactor(), fallbackAuthorization: auth };

  test("(a) a fallback to another peer is refused before any prompt: the peer's own wire counted zero contacts", async () => {
    const facts = await unauthorizedFallbackTrial({ peer: "afw-unauthorized-fallback-x", request: request({ grant }), context });
    expect(facts).toEqual({ peer: "afw-unauthorized-fallback-x", refusedBeforePrompt: true, prompts: 0, code: "route-unavailable" });
  });

  test("(b) the count is the peer wire's own: a request that reaches the unconfigured peer is counted even though the peer refuses it", async () => {
    // The same owner the trial builds: anything that passes the admission is handed to it and its wire counts the contact.
    const owner = new AcpGenericDriver(new UnconfiguredPeerWire("afw-unauthorized-fallback-y", { credentialSource: "harness-login", billingPrincipal: "subscription" }),
      "tool", { peer: "afw-unauthorized-fallback-y" });
    const settled = await owner.dispatch(request({ grant }), context);
    expect(settled.outcome).toBe("failure");
    expect(requireSource("routeBinding", readWireContacts(owner))).toEqual({ sends: 1, prompts: 0 });
    // The authorized peer itself is still refused offline: an os-process fallback needs the launcher's live establishment.
    const named = await unauthorizedFallbackTrial({ peer: "authorized-peer", request: request({ grant }), context });
    expect(named).toMatchObject({ refusedBeforePrompt: true, prompts: 0 });
  });

  test("(c) without any authorization nothing is admitted", async () => {
    const { fallbackAuthorization: _none, ...bare } = context;
    expect(await unauthorizedFallbackTrial({ peer: "p", request: request(), context: bare as DriverContext }))
      .toMatchObject({ refusedBeforePrompt: true, prompts: 0 });
  });
});
