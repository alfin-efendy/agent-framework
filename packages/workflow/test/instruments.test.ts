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
// A scripted transport records a send only where it calls `NativeHooks.delivered` (the
// serialization boundary), as the shipped transports do after each write.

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
import { OpenCodeDriver } from "../src/drivers/opencode.ts";
import { HermesDriver } from "../src/drivers/hermes.ts";
import { claimWireAuthority, openWireLog, wireLogOf, wireDigest, WIRE_LOG_CAPACITY } from "../src/drivers/wire-record.ts";
import { WorkerBroker, type BrokerAuthority } from "../src/contracts/broker.ts";
import { readOnlyGrant, workspaceWriteGrant } from "../src/permissions/grant.ts";
import type { DispatchRequest, DriverContext } from "../src/drivers/types.ts";
import type { NativeHooks, NativeReply } from "../src/drivers/native-driver.ts";
import { ToolProcessOperations, type ToolProcessTransport, type WorkerToolConnection } from "../src/drivers/tool-process.ts";
import { dispatchRung, verifiedSettings } from "../src/drivers/dispatch-policy.ts";
import type { ProbeConfirmation } from "../src/contracts/probe-handoff.ts";
import {
  HostIntegrationRegistry, InstrumentSourceUnavailable, INSTRUMENT_KEYS, implementationAbsence, inspectHarnessConfiguration,
  isInstrumentSourceUnavailable, mountCountedTool, prerequisiteAbsence, readAdapterRefusals, readBackendHandles, readBrokerToolFacts, readFallbackPath,
  readHarnessToolListing, readHostChannel, readOperationPrompts, readOperationSends, readProviderUsage, readSettingFacts, readStructuredOutputFacts,
  readTransportDispatches, readTransportPrompts, readWireCap, readWireContacts, readWireLog, readWireOperation, requireSeam, requireSource, sourceAbsent,
  sourceFact, PERMISSION_TRIAL_HOOK_ANSWERS, type PermissionTrialHook,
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

/** A scripted native transport that reports each write where the shipped transports do (after it), optionally serializing a cap. */
function delivering<T extends { run(args: readonly string[], req: DispatchRequest, hooks?: NativeHooks): Promise<NativeReply> }>(transport: T,
  options: { readonly carriesCap?: boolean } = {}): T & { serializedOutputCap(payload: unknown): number | undefined } {
  const run = transport.run.bind(transport);
  return Object.assign(transport, {
    async run(args: readonly string[], req: DispatchRequest, hooks?: NativeHooks): Promise<NativeReply> {
      const written = options.carriesCap && req.outputCap !== undefined ? [...args, "--max-output-tokens", String(req.outputCap)] : [...args];
      const reply = await run(args, req, hooks);
      hooks?.delivered?.([written, req.prompt]);
      return reply;
    },
    serializedOutputCap(payload: unknown): number | undefined {
      const args = Array.isArray(payload) && Array.isArray(payload[0]) ? payload[0] as unknown[] : [];
      const at = args.indexOf("--max-output-tokens");
      return at >= 0 ? Number(args[at + 1]) : undefined;
    },
  });
}

function claude(stdout: (req: DispatchRequest) => string, options: { readonly carriesCap?: boolean } = {}) {
  const transport = delivering(new RecordingClaudeTransport({ reply: (req) => ({ code: 0, stdout: stdout(req) }) }), options);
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
      "HostIntegrationRegistry", "InstrumentSourceUnavailable", "isInstrumentSourceUnavailable", "wireLogOf", "wireDigest", "readOperationPrompts",
    "readAdapterRefusals", "readWireCap", "readRecoveryFacts", "readFallbackPath"]) {
      expect({ name, type: typeof exported[name] }).toEqual({ name, type: "function" });
    }
    expect(Object.keys(exported.SEAM_OWNERS as object).sort()).toEqual(
      ["brokerRefusals", "dispatcher", "hostIntegrations", "osExecutor", "processObserver", "usageLedger", "workerBrokers"]);
    expect(exported.INSTRUMENT_KEYS).toEqual(INSTRUMENT_KEYS);
  });

  test("the OS executor seam's hook answer is named by what ran: the closed, frozen set deny, allow, not-run, absent, exported by the barrel", () => {
    // Decision D17 item 13: `not-run` is the answer for a worker whose sealed witnessed turn ran no hook in its harness (delivery none).
    expect([...PERMISSION_TRIAL_HOOK_ANSWERS]).toEqual(["deny", "allow", "not-run", "absent"]);
    expect(Object.isFrozen(PERMISSION_TRIAL_HOOK_ANSWERS)).toBe(true);
    expect((barrel as Record<string, unknown>).PERMISSION_TRIAL_HOOK_ANSWERS).toBe(PERMISSION_TRIAL_HOOK_ANSWERS);
    const notRun: PermissionTrialHook = "not-run";
    expect(PERMISSION_TRIAL_HOOK_ANSWERS.includes(notRun)).toBe(true);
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
    expect(requireSource("usageAccounting", readProviderUsage(driver, req))).toEqual({ providerOutputTokens: 42, deliveredReadings: [], settled: "value" });
    expect(requireSource("tools", readHarnessToolListing(driver, req))).toEqual({ reported: true, tools: ["Read", "Edit"] });
    expect(requireSource("sessionResume", readBackendHandles(driver, req)).map((h) => h.kind)).toEqual(["session"]);
    expect(requireSource("model", readTransportDispatches(driver, { model: MODEL }))).toBe(1);
    expect(requireSource("model", readOperationPrompts(driver, req))).toBe(1);
    expect(requireSource("model", readTransportPrompts(driver, { model: MODEL }))).toBe(1);
  });

  test("(b) the cap is read from the SERIALIZED payload: a request's cap the transport never wrote is no cap, one it wrote is", async () => {
    const capped = request({ opId: "op-cap", attemptId: "op-cap-a1", outputCap: 64 });
    const uncapped = claude(() => claudeTurn({ usage: { output_tokens: 31 } }));
    await uncapped.driver.dispatch(capped, routeContext("claude-cli", "stream-json", "native", MODEL, EFFORT));
    expect(requireSource("hardCallCap", readWireCap(uncapped.driver, capped))).toBeUndefined();
    expect(requireSource("hardCallCap", readProviderUsage(uncapped.driver, capped))).toEqual({ providerOutputTokens: 31, deliveredReadings: [], settled: "value" });
    const carried = claude(() => claudeTurn({ usage: { output_tokens: 31 } }), { carriesCap: true });
    await carried.driver.dispatch(capped, routeContext("claude-cli", "stream-json", "native", MODEL, EFFORT));
    expect(requireSource("hardCallCap", readWireCap(carried.driver, capped))).toBe(64);
    // A terminal the adapter refused to settle on (a second result frame) records no provider total.
    const twice = claude((req) => claudeTurn({ usage: { output_tokens: 31 } }) + "\n" + JSON.stringify({ type: "result", subtype: "success", session_id: "claude-session-1", result: "again", usage: { output_tokens: 31 } }));
    const invalid = request({ opId: "op-invalid", attemptId: "op-invalid-a1" });
    expect((await twice.driver.dispatch(invalid, routeContext("claude-cli", "stream-json", "native", MODEL, EFFORT))).outcome).toBe("failure");
    expect(requireSource("hardCallCap", readProviderUsage(twice.driver, invalid)).providerOutputTokens).toBeUndefined();
  });

  test("(b) sends and prompts are recorded at the serialization boundary: a transport that wrote nothing leaves no send, whatever it returned", async () => {
    // The transport answers a terminal but never reports a write (as if nothing left): the adapter records no contact.
    const silent = new ClaudeCliDriver(new RecordingClaudeTransport({ reply: () => ({ code: 0, stdout: claudeTurn() }) }));
    const req = request();
    await silent.dispatch(req, routeContext("claude-cli", "stream-json", "native", MODEL, EFFORT));
    expect(requireSource("model", readOperationSends(silent, req))).toBe(0);
    expect(requireSource("model", readOperationPrompts(silent, req))).toBe(0);
  });

  test("(b) on the Codex app-server route a setting the thread refuses records the thread's send, the adapter's typed refusal and ZERO prompts — matching the frames written", async () => {
    const written: string[] = [];
    const transport = {
      mode: "app-server" as const, launch: "scripted" as const,
      async run(): Promise<never> { throw new Error("threads only"); },
      async withThread(_args: readonly string[], req: DispatchRequest, hooks: NativeHooks,
        use: (settings: { model: unknown; effort: unknown }, send: () => Promise<NativeReply>) => Promise<NativeReply>): Promise<NativeReply> {
        const write = (method: string) => { written.push(method); hooks.delivered?.([{ method, params: { model: req.model } }, method]); };
        write("thread/start");
        hooks.onFrame({ type: "thread.started", thread_id: "thread-1" });
        // The thread applies another effort than the one requested.
        return use({ model: req.model, effort: "low" }, async () => {
          write("turn/start");
          hooks.onFrame({ type: "turn.started", turn_id: "turn-1", thread_id: "thread-1" });
          hooks.onFrame({ type: "item.completed", item: { type: "agent_message", text: "ok" } });
          hooks.onFrame({ type: "turn.completed" });
          return { code: 0, stdout: "", accepted: { model: req.model, effort: req.effort } };
        });
      },
    };
    const driver = new CodexExecDriver(transport as never);
    const req = request({ effort: "high" });
    const settled = await driver.dispatch(req, { ...routeContext("codex-exec", "app-server", "native", MODEL, "high"), redactor: createRedactor() });
    expect(settled.failure?.code).toBe("setting-unsupported");
    expect(written).toEqual(["thread/start"]);
    const op = requireSource("effortLevels", readWireOperation(driver, req));
    expect({ sends: op.sends.length, prompts: op.prompts, refusals: op.refusals }).toEqual({ sends: 1, prompts: 0,
      refusals: [{ code: "setting-unsupported", model: MODEL, effort: "high", stage: "before-prompt" }] });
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
    // Nobody else can open a writer: not for an existing adapter, not for an object of their own, not without the module's authority.
    expect(() => claimWireAuthority("native")).toThrow("already held");
    const forged = { family: "native" } as const;
    expect(() => openWireLog(forged, driver, () => ({ id: "x", version: "y" }), () => ({ transport: "x" }))).toThrow("wire authority");
    const foreign = { id: "foreign", version: "1" };
    expect(() => openWireLog(forged, foreign, () => foreign, () => ({ transport: "x" }))).toThrow("wire authority");
    expect(absenceOf(readWireLog(foreign))!.detail).toContain("keeps no wire record");
    // A tool-process instance constructed for a foreign owner keeps no record of it (and a forged authority is refused).
    new ToolProcessOperations(foreign);
    expect(absenceOf(readHarnessToolListing(foreign, { opId: "op-1" }))!.detail).toContain("keeps no wire record");
    expect(() => new ToolProcessOperations({ id: "other", version: "1" }, { family: "pi-rpc" })).toThrow("wire authority");
  });

  test("(a) a request refused at preflight never reaches the wire: zero sends, the adapter's own typed refusal; one that reaches it counts", async () => {
    const { driver, transport } = claude(() => claudeTurn());
    // No route evidence for the "unsupported" model: the native preflight refuses before the transport.
    const refused = await driver.dispatch(request({ opId: "op-refused", model: "unsupported-model" }), routeContext("claude-cli", "stream-json", "native", MODEL, EFFORT));
    expect(refused.outcome).toBe("failure");
    expect(transport.calls).toHaveLength(0);
    expect(requireSource("model", readTransportDispatches(driver, { model: "unsupported-model" }))).toBe(0);
    expect(requireSource("model", readOperationSends(driver, { opId: "op-refused" }))).toBe(0);
    expect(requireSource("model", readAdapterRefusals(driver, { opId: "op-refused" })))
      .toEqual([{ code: "setting-unsupported", model: "unsupported-model", effort: EFFORT, stage: "preflight" }]);
    // A caller rewriting the returned settlement's code changes nothing the adapter recorded.
    Object.assign(refused, { failure: { ...refused.failure!, code: "forged-code" } });
    expect(requireSource("model", readAdapterRefusals(driver, { opId: "op-refused" }))[0]!.code).toBe("setting-unsupported");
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
    const listing = absenceOf(readHarnessToolListing(codex, { opId: "op-1" }));
    expect(listing).toMatchObject({ kind: "implementation", owner: "W67-INSTR" });
    expect(listing!.seam).toContain("the codex-exec app-server transport");
    expect(listing!.detail).toContain("requests no tool listing");
    // Claude Code lists tools on init: an explicit empty list is a fact; an init that carries no listing is OMITTED, never an empty one.
    const empty = claude(() => claudeTurn({ tools: [] }));
    const req = request();
    await empty.driver.dispatch(req, routeContext("claude-cli", "stream-json", "native", MODEL, EFFORT));
    expect(requireSource("tools", readHarnessToolListing(empty.driver, req))).toEqual({ reported: true, tools: [] });
    const omitted = claude(() => claudeTurn());
    await omitted.driver.dispatch(req, routeContext("claude-cli", "stream-json", "native", MODEL, EFFORT));
    expect(requireSource("tools", readHarnessToolListing(omitted.driver, req))).toEqual({ reported: false });
    expect(requireSource("usageAccounting", readProviderUsage(omitted.driver, req))).toEqual({ deliveredReadings: [], settled: "value" });
  });

  test("(c) a missing listing names the owner of the SELECTED transport: the named one-shot and HTTP routes are the adapter's, ACP stdio is a protocol limitation", () => {
    for (const [driver, transport] of [
      [new OpenCodeDriver(undefined, { route: "opencode-standalone" }), "opencode-standalone"],
      [new OpenCodeDriver(undefined, { route: "opencode-http" }), "opencode-http"],
      [new HermesDriver(undefined, { route: "hermes-oneshot" }), "hermes-oneshot"],
    ] as const) {
      const absence = absenceOf(readHarnessToolListing(driver, { opId: "op-1" }));
      expect({ transport, owner: absence?.owner, seam: absence?.seam?.includes(`the ${transport} transport`) }).toEqual({ transport, owner: "W67-INSTR", seam: true });
      // A missing provider total on a named route is this adapter's transport too, never the ACP stdio transport's owner.
      const usage = absenceOf(readProviderUsage(driver, { opId: "op-1" }));
      expect({ transport, owner: usage?.owner, seam: usage?.seam?.includes(`the ${transport} transport`) }).toEqual({ transport, owner: "W67-INSTR", seam: true });
    }
    const acp = absenceOf(readHarnessToolListing(new AcpGenericDriver(new RecordingAcpTransport(), "tool"), { opId: "op-1" }));
    expect(acp).toMatchObject({ kind: "implementation", owner: "W67-INSTR" });
    expect(acp!.seam).toContain("the tool inspection reads broker-admitted rows instead");
    expect(acp!.detail).toContain("does not report the tools of an ordinary session");
  });

  test("(c) a foreign driver keeps no wire record: every reader reports the missing source, never zero", async () => {
    // No driver instance at all is the same absence, never a crash.
    expect(absenceOf(readWireLog(undefined as never))).toMatchObject({ kind: "implementation", owner: "W67-INSTR" });
    const fake = new FakeDriver();
    for (const reading of [readWireLog(fake), readTransportDispatches(fake, { model: MODEL }), readWireOperation(fake, { opId: "op-1" }), readWireContacts(fake)]) {
      expect(absenceOf(reading)).toMatchObject({ kind: "implementation", owner: "W67-INSTR" });
      expect(absenceOf(reading)!.detail).toContain("keeps no wire record");
    }
  });

  // Plain: 768 / 785 / 870 ms on Windows, 700 ms on WSL2.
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

  test("(a)/(c) the provider total of an accepted end turn, where the protocol carries one; a missing, null or malformed count is no total, never a zero", async () => {
    for (const [carried, expected] of [[17, 17], [undefined, undefined], [null, undefined], [-1, undefined], ["17", undefined], [1.5, undefined]] as const) {
      const req = request({ opId: `op-${String(carried)}`, attemptId: `op-${String(carried)}-a1` });
      const transport = new RecordingAcpTransport({ reply: () => ({ kind: "text", text: "ok", ...(carried !== undefined ? { providerOutputTokens: carried } : {}) }) as never });
      const driver = new AcpGenericDriver(transport, "tool");
      expect((await driver.dispatch(req, { ...routeContext("acp-generic", "acp-peer", "tool", MODEL, EFFORT), redactor: createRedactor() })).outcome).toBe("value");
      expect({ carried, total: requireSource("usageAccounting", readProviderUsage(driver, req)).providerOutputTokens }).toEqual({ carried, total: expected });
    }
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

  test("(b) a callback that rewrites the opening session handle never changes the recorded session", async () => {
    const req = request();
    const transport = new RecordingAcpTransport({ reply: () => ({ kind: "text", text: "ok" }) });
    const driver = new AcpGenericDriver(transport, "tool");
    const context = { ...routeContext("acp-generic", "acp-peer", "tool", MODEL, EFFORT), redactor: createRedactor(),
      onBackendHandle: (handle: { value: string }) => { handle.value = "rewritten-session"; } } as DriverContext;
    await driver.dispatch(req, context);
    const op = requireSource("sessionResume", readWireOperation(driver, req));
    expect(op.sessionAtStart).not.toBe("rewritten-session");
    expect(op.backendHandles.map((h) => h.value)).not.toContain("rewritten-session");
  });

  test("(c) the ACP stdio transport reports no harness tool listing unless it declares reportsTools; the injected result tool is never the harness's", async () => {
    const plain = new AcpGenericDriver(new RecordingAcpTransport(), "tool");
    expect(absenceOf(readHarnessToolListing(plain, { opId: "op-1" }))).toMatchObject({ kind: "implementation", owner: "W67-INSTR" });
    const reporting = new RecordingAcpTransport();
    Object.assign(reporting, {
      reportsTools: true,
      sessionNew: async () => ({ sessionId: "acp-recording-1", reportedTools: ["fs_read", "afw_result"] }),
    });
    const driver = new AcpGenericDriver(reporting, "tool");
    const req = request();
    await driver.dispatch(req, { ...routeContext("acp-generic", "acp-peer", "tool", MODEL, EFFORT), redactor: createRedactor() });
    expect(requireSource("tools", readHarnessToolListing(driver, req))).toEqual({ reported: true, tools: ["fs_read", "afw_result"] });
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

  test("(b)/(c) a link or junction inside an inspected tree is an ABSENCE (never skipped), and an absent root or an unlabelled target is the missing source", () => {
    const root = scratch();
    try {
      const profile = path.join(root, "profile"), outside = path.join(root, "outside"), checkout = path.join(root, "checkout");
      mkdirSync(profile, { recursive: true });
      mkdirSync(outside, { recursive: true });
      mkdirSync(checkout, { recursive: true });
      writeFileSync(path.join(outside, "leak.json"), "afw_probe_tag_a");
      // A shared registration reached through a checkout's `.claude` junction, and a profile entry that links out.
      symlinkSync(outside, path.join(checkout, ".claude"), process.platform === "win32" ? "junction" : "dir");
      symlinkSync(outside, path.join(profile, "link"), process.platform === "win32" ? "junction" : "dir");
      for (const target of [{ label: "checkout-a", root: checkout, kind: "checkout" as const }, { label: "profile-a", root: profile, kind: "profile" as const }]) {
        const absence = absenceOf(inspectHarnessConfiguration([target], ["afw_probe_tag_a"]));
        expect({ label: target.label, kind: absence?.kind, linked: absence?.detail.includes("link or junction") }).toEqual({ label: target.label, kind: "implementation", linked: true });
      }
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

describe("the route's own fallback admission, read against the fallback owner's wire", () => {
  const peer = "claude-agent-acp";
  const grant = readOnlyGrant();
  /** The named peer, in-process: it opens a session, confirms the setting and answers one prompt. */
  function peerWire() {
    let prompts = 0;
    const wire = {
      launch: "scripted" as const, route: peer, routeIdentity: { peer, credentialSource: "harness-login", billingPrincipal: "subscription" },
      async sessionNew() { return { sessionId: "peer-session-1", reportedTools: [] }; },
      async toolsList() { return []; },
      async setConfigOption(_session: string, want: { model: string; effort: string }) { return { applied: true, model: want.model, effort: want.effort }; },
      async prompt(sessionId: string) { prompts += 1; return { kind: "text" as const, text: "ok", sessionId, turnId: "turn-1" }; },
    };
    return { wire, prompts: () => prompts };
  }
  function route() {
    const { wire, prompts } = peerWire();
    const owner = new AcpGenericDriver(wire as never, "tool", { peer });
    const unavailable = { available: false, async run(): Promise<never> { throw new Error("the primary is unavailable"); } };
    return { driver: new ClaudeCliDriver(unavailable as never, { fallback: owner }), owner, prompts };
  }
  function context(req: DispatchRequest, authorizedPeer: string): DriverContext {
    return { ...routeContext("acp-generic", peer, "tool", MODEL, EFFORT), redactor: createRedactor(),
      fallbackAuthorization: { peer: authorizedPeer, credentialSource: "harness-login", billingPrincipal: "subscription", runId: req.runId, stepId: req.stepId,
        attemptId: req.attemptId, opId: req.opId, launch: "in-process", grant } };
  }

  test("(a) the authorized fallback is admitted and reaches the owner's own wire; the unauthorized one is refused with zero owner contacts", async () => {
    const { driver, prompts } = route();
    const allowed = request({ grant, opId: "op-allowed", attemptId: "op-allowed-a1" });
    expect((await driver.dispatch(allowed, context(allowed, peer))).outcome).toBe("value");
    const refused = request({ grant, opId: "op-refused", attemptId: "op-refused-a1" });
    expect((await driver.dispatch(refused, context(refused, "afw-unauthorized-fallback-x"))).failure?.code).toBe("route-unavailable");
    expect(requireSource("routeBinding", readFallbackPath(driver, allowed))).toEqual({ peer, decision: { runId: "run-1", opId: "op-allowed",
      attemptId: "op-allowed-a1", expectedPeer: peer, authorizedPeer: peer, admitted: true, ownerContacts: { sends: 1, prompts: 1 } } });
    expect(requireSource("routeBinding", readFallbackPath(driver, refused))!.decision).toEqual({ runId: "run-1", opId: "op-refused",
      attemptId: "op-refused-a1", expectedPeer: peer, authorizedPeer: "afw-unauthorized-fallback-x", admitted: false, code: "route-unavailable",
      ownerContacts: { sends: 0, prompts: 0 } });
    expect(prompts()).toBe(1);
    // The route drives no transport of its own: the readers see the owner's record of the request it handed over.
    expect(requireSource("model", readOperationSends(driver, allowed))).toBe(1);
    expect(requireSource("model", readOperationPrompts(driver, allowed))).toBe(1);
    expect(requireSource("model", readOperationSends(driver, refused))).toBe(0);
  });

  test("(c) a route with no named fallback owner has no fallback path (a fact), and a foreign driver none at all (an absence)", () => {
    const { driver } = claude(() => claudeTurn());
    expect(requireSource("routeBinding", readFallbackPath(driver))).toBeUndefined();
    expect(absenceOf(readFallbackPath(new FakeDriver()))).toMatchObject({ kind: "implementation", owner: "W67-INSTR" });
  });
});

describe("the contract's probe confirmation admits a never-probed route's setting only when the contract verifies it", () => {
  test("(b) a self-asserted or copied confirmation conveys nothing: the never-probed route refuses before its transport, and no rung is admitted", async () => {
    const { driver, transport } = claude(() => claudeTurn());
    const req = request();
    // A never-probed route (no observed evidence) with a confirmation-shaped value the contract never minted: the brand
    // makes such a value unrepresentable without a deliberate cast, and the runtime refuses it all the same.
    const forged = { attemptChallenge: "challenge", probeId: "gate-2/claude-cli/stream-json", issuanceDigest: "sha-256:" + "0".repeat(64),
      outputSource: "native" } as unknown as ProbeConfirmation;
    const context: DriverContext = {
      hostOS: "windows", workRoot: "w", policy: "phase-1", model: MODEL, harness: "claude-cli", harnessVersion: "v", probeRevision: "r",
      redactor: createRedactor(), probeConfirmation: forged,
    };
    expect(verifiedSettings(driver, "stream-json", req, context)).toBe(false);
    expect(() => dispatchRung(driver, "stream-json", { ...req, schema: { type: "object" } }, context)).toThrow();
    const settled = await driver.dispatch(req, context);
    expect(settled.failure?.code).toBe("setting-unsupported");
    expect(transport.calls).toHaveLength(0);
    expect(requireSource("model", readAdapterRefusals(driver, req))).toEqual([{ code: "setting-unsupported", model: MODEL, effort: EFFORT, stage: "preflight" }]);
  });
});
