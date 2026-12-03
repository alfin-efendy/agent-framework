// The ACP-primary drivers and the ACP permission-request contract (spec 3.2 rows
// 4/6/8, 7.5, 7.6). All offline and deterministic: scripted/recording transports and
// an injected clock, no model call.
//
// Coverage:
//   - F2 (plain-text settlement): a schema-less call settles as `text` with no result
//     tool injected and no receipt; a schema-bearing call takes the result-tool rung.
//     This is the schema-less fix — no `schema: true` substitution.
//   - F3 (repair rung): one bounded same-session retry on bad output.
//   - F24 (model/effort on the wire): `session/set_config_option` negotiation confirms
//     the requested model/effort (one prompt) or refuses `setting-unsupported` before
//     prompting (zero prompts); the recording transport asserts the actual controls.
//   - F40 (grant binding) + 7.6 permission cases: the recording ACP permission
//     transport proves a grant-compatible authorized write succeeds by selecting the
//     least-privileged offered option, an incompatible request fails closed, an
//     independently timed-out request executes nothing, and zero requests remain
//     pending after cleanup; the same write is denied under a narrower step grant.
//   - F41 (ACP locators): a settlement carries the ACP session id as its locator.
//   - Named routes: OpenCode's distinct login-free free-model route beside its named
//     standalone/HTTP fallbacks, Hermes's named one-shot fallback, and `acp-generic`
//     to a named peer.

import type { AuthorizedOpenCodeSession } from "../src/drivers/named-route.ts";
import type { OperationLookup } from "../src/contracts/backend-handle.ts";
import { NamedRouteOperations } from "../src/drivers/named-route.ts";
import { routeContext } from "./support/route-evidence.ts";
import { readAdapterRefusals, readOperationSends, readWireOperation } from "../src/instruments/wire.ts";
import { createRedactor } from "@afw/compaction";
import { describe, expect, test } from "bun:test";
import { readOnlyGrant, workspaceWriteGrant, type Grant } from "../src/permissions/grant.ts";
import type { DispatchRequest, DriverContext } from "../src/drivers/types.ts";
import {
  AcpDriverBase,
  AcpGenericDriver,
  AcpPermissionBroker,
  acpGenericTemplate,
  type AcpPermissionOption,
  type AcpPermissionRequest,
} from "../src/drivers/acp-generic.ts";
import {
  OPENCODE_ROUTES,
  OpenCodeDriver,
  opencodeTemplate,
} from "../src/drivers/opencode.ts";
import {
  HERMES_ROUTES,
  HermesDriver,
  hermesTemplate,
} from "../src/drivers/hermes.ts";

import { acpContext, RecordingAcpPermissionTransport, RecordingAcpTransport, ScriptedAcpTransport, RecordingHermesTransport, RecordingOpenCodeTransport } from "./support/acp-transports.ts";

class HttpPeerDriver extends OpenCodeDriver {
  protected override readonly named: NamedRouteOperations;
  constructor(httpSession: AuthorizedOpenCodeSession) {
    super(undefined, { route: "opencode-http" });
    this.named = new NamedRouteOperations({ httpSession, launcher: { async open() { throw new Error("HTTP must not launch a CLI"); } } });
  }
}

const SCHEMA = {
  type: "object",
  properties: { lines: { type: "number" } },
  required: ["lines"],
  additionalProperties: false,
} as const;

function dispatchRequest(over: Partial<DispatchRequest> = {}): DispatchRequest {
  return {
    opId: "op-1",
    callIdentity: "call-0",
    runId: "run-1",
    stepId: "call-0",
    attemptId: "op-1-a1",
    prompt: "do it",
    model: "m",
    effort: "medium",
    grant: readOnlyGrant(),
    worktree: { path: "/afw/wt", baseCommit: "c", owner: "run-1" },
    interaction: "autonomous",
    timeoutMs: 1000,
    attachments: [],
    options: {},
    ...over,
  };
}

function driverContext(over: Partial<DriverContext> = {}): DriverContext {
  return { redactor: createRedactor(), hostOS: "windows", workRoot: "/afw/work", policy: "phase-0", model: "default", ...over };
}

function resultToolReply(req: DispatchRequest, result: unknown) {
  return {
    kind: "result-tool" as const,
    envelope: { runId: req.runId, stepId: req.stepId, attemptId: req.attemptId, result },
  };
}

/** A fake, mutable clock shared by a driver's broker and a recording transport. */
function fakeClock() {
  let ms = 0;
  return { now: () => ms, advance: (delta: number) => { ms += delta; } };
}

describe("plain-text settlement — the schema-less fix (spec 3.2, F2)", () => {
  test("a schema-less call settles as text with NO result tool injected and no receipt", async () => {
    const transport = new RecordingAcpTransport({ reply: () => ({ kind: "text", text: "hello world" }) });
    const settlement = await new AcpGenericDriver(transport, "tool").dispatch(dispatchRequest(), driverContext());
    expect(settlement.outcome).toBe("value");
    expect(settlement.outputSource).toBe("text");
    expect(settlement.value).toBe("hello world");
    expect("resultToolReceipt" in settlement).toBe(false);
    // The fix: no result tool is injected and no `schema: true` is substituted.
    expect(transport.events.some((e) => e.includes("injected="))).toBe(false);
    // F41: the ACP session id is the settlement's locator.
    expect(settlement.nativeSessionId).toBe("acp-recording-1");
  });

  test("a schema-bearing call takes the result-tool rung and carries a receipt", async () => {
    const transport = new RecordingAcpTransport({ reply: (req) => resultToolReply(req, { lines: 3 }) });
    const settlement = await new AcpGenericDriver(transport, "tool").dispatch(dispatchRequest({ schema: SCHEMA }), acpContext(transport, dispatchRequest({ schema: SCHEMA }), "tool"));
    expect(settlement.outcome).toBe("value");
    expect(settlement.outputSource).toBe("result-tool");
    expect(settlement.value).toEqual({ lines: 3 });
    expect(settlement.resultToolReceipt?.attemptId).toBe("op-1-a1");
    expect(transport.events.some((e) => e.includes("injected=afw_submit_result"))).toBe(true);
    expect(settlement.nativeSessionId).toBe("acp-recording-1");
  });
});

describe("result-tool rung through the driver (spec 3.2, 7.5; F2)", () => {
  test("an absent tool fails on the result-tool source before any prompt, without an acceptance receipt", async () => {
    const transport = new RecordingAcpTransport({ toolAvailable: false, reply: () => ({ kind: "text", text: "{}" }) });
    const settlement = await new AcpGenericDriver(transport, "tool").dispatch(dispatchRequest({ schema: SCHEMA }), acpContext(transport, dispatchRequest({ schema: SCHEMA }), "tool"));
    expect(settlement.outcome).toBe("failure");
    expect(settlement.outputSource).toBe("result-tool");
    expect(settlement.failure?.code).toBe("result-tool-absent");
    // A non-brokered result-tool failure stays journalable (the source requires a receipt).
    expect(settlement.resultToolReceipt).toBeUndefined();
    expect(transport.prompts).toBe(0); // no prompt before an absent tool
  });

  test("assistant text with no submission fails result-tool, never text", async () => {
    const transport = new RecordingAcpTransport({ reply: () => ({ kind: "text", text: '{"lines": 9}' }) });
    const settlement = await new AcpGenericDriver(transport, "tool").dispatch(dispatchRequest({ schema: SCHEMA }), acpContext(transport, dispatchRequest({ schema: SCHEMA }), "tool"));
    expect(settlement.outcome).toBe("failure");
    expect(settlement.outputSource).toBe("result-tool");
    expect(settlement.failure?.code).toBe("result-tool-missing-submission");
  });
});

describe("extract/validate/repair rung through the driver (spec 3.2, F3)", () => {
  test("re-prompts once in the same session on bad output and validates the retry", async () => {
    const transport = new RecordingAcpTransport({
      reply: (req) =>
        req.attemptId.endsWith("-repair")
          ? { kind: "text", text: '{"lines": 2}' }
          : { kind: "text", text: "sorry, not JSON yet" },
    });
    const settlement = await new AcpGenericDriver(transport, "repair").dispatch(dispatchRequest({ schema: SCHEMA }), acpContext(transport, dispatchRequest({ schema: SCHEMA }), "repair"));
    expect(settlement.outcome).toBe("value");
    expect(settlement.outputSource).toBe("repair");
    expect(settlement.value).toEqual({ lines: 2 });
    expect(transport.prompts).toBe(2);
    expect("resultToolReceipt" in settlement).toBe(false);
  });
});

describe("model and effort on the wire (spec 3.2, F24)", () => {
  test("an unavailable effort throws setting-unsupported before prompting (zero prompts)", async () => {
    const transport = new RecordingOpenCodeTransport({
      route: "opencode-acp",
      offer: { models: ["gpt"], efforts: ["low"] }, // "high" is not advertised
    });
    const settlement = await new OpenCodeDriver(transport).dispatch(dispatchRequest({ model: "gpt", effort: "high" }), driverContext());
    expect(settlement.outcome).toBe("failure");
    expect(settlement.failure?.code).toBe("setting-unsupported");
    expect(transport.prompts).toBe(0); // refused before any prompt
    expect(transport.wireControls).toEqual([]);
  });

  test("a contradictory confirmation receipt fails the attempt before prompting", async () => {
    const transport = new RecordingOpenCodeTransport({
      route: "opencode-acp",
      confirm: () => ({ applied: true, model: "other", effort: "high" }), // not the requested pair
    });
    const settlement = await new OpenCodeDriver(transport).dispatch(dispatchRequest({ model: "gpt", effort: "high" }), driverContext());
    expect(settlement.failure?.code).toBe("setting-unsupported");
    expect(transport.prompts).toBe(0);
  });


});

describe("the ACP permission-request broker (spec 7.6)", () => {
  const attempt = { runId: "run-1", stepId: "call-0", attemptId: "op-1-a1" };
  const writeOnce: AcpPermissionOption = {
    optionId: "write-once",
    kind: "allow-once",
    grant: { level: "workspace-write", tools: { allow: [], deny: [] }, network: "broker-only" },
  };
  const writeAlways: AcpPermissionOption = {
    optionId: "write-always",
    kind: "allow-always",
    grant: { level: "workspace-write", tools: { allow: [], deny: [] }, network: "broker-only" },
  };
  const writeFull: AcpPermissionOption = {
    optionId: "write-full",
    kind: "allow-always",
    grant: { level: "full", tools: { allow: [], deny: [] }, network: "broker-only" },
  };

  function broker(grant: Grant, clock = fakeClock(), perRequestMs?: number) {
    const b = new AcpPermissionBroker({
      grant,
      worktree: dispatchRequest().worktree.path,
      attempt,
      stepDeadlineAtMs: 60_000,
      now: clock.now,
      ...(perRequestMs !== undefined ? { perRequestMs } : {}),
    });
    b.bindSession("s1");
    return { b, clock };
  }

  function request(over: Partial<AcpPermissionRequest> = {}): AcpPermissionRequest {
    return { requestId: "r1", sessionId: "s1", attempt, action: "write", target: "src/out.txt", options: [writeOnce, writeAlways], ...over };
  }

  test("selects the least-privileged offered option authorizing just the action", () => {
    const { b } = broker(workspaceWriteGrant());
    b.open("r1");
    const decision = b.resolve(request());
    expect(decision).toMatchObject({ decision: "allow", optionId: "write-once" }); // once, not always
    expect(b.pendingCount()).toBe(0);
  });

  test("fails closed when no offered option stays within the step grant", () => {
    const { b } = broker(workspaceWriteGrant());
    b.open("r1");
    const decision = b.resolve(request({ options: [writeFull] })); // full raises above workspace-write
    expect(decision).toMatchObject({ decision: "deny", code: "permission-denied" });
  });

  test("binds to the step grant: a write option is denied under a read-only grant", () => {
    const { b } = broker(readOnlyGrant());
    b.open("r1");
    expect(b.resolve(request())).toMatchObject({ decision: "deny", code: "permission-denied" });
  });

  test("rejects a request bound to another session or attempt", () => {
    const { b } = broker(workspaceWriteGrant());
    b.open("r1");
    expect(b.resolve(request({ sessionId: "other" }))).toMatchObject({ decision: "deny", code: "permission-denied" });
    b.open("r2");
    const other = { ...attempt, attemptId: "other-attempt" };
    expect(b.resolve(request({ requestId: "r2", attempt: other }))).toMatchObject({ decision: "deny", code: "permission-denied" });
  });

  test("rejects a late reply to an unknown or already-settled request", () => {
    const { b } = broker(workspaceWriteGrant());
    expect(b.resolve(request())).toMatchObject({ decision: "deny", code: "permission-denied" });
  });

  test("a request past its own deadline resolves and sweeps as permission-timeout", () => {
    const { b, clock } = broker(workspaceWriteGrant(), fakeClock(), 1_000);
    b.open("slow");
    clock.advance(2_000); // past the per-request deadline, still within the step deadline
    expect(b.resolve(request({ requestId: "slow" }))).toMatchObject({ decision: "timeout", code: "permission-timeout" });
    b.open("held");
    clock.advance(2_000);
    const fired = b.sweepExpired();
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ requestId: "held", decision: { code: "permission-timeout" } });
    expect(b.pendingCount()).toBe(0);
  });

  test("each pending request's deadline is finite and bounded by the step deadline", () => {
    const { b } = broker(workspaceWriteGrant(), fakeClock(), 100_000); // budget exceeds the step
    const deadline = b.open("r1");
    expect(deadline).toBe(60_000); // clamped to the step deadline
  });
});

describe("the recording ACP permission transport (spec 7.6)", () => {
  test("an authorized write succeeds, an incompatible request fails closed, a timed-out request executes nothing", async () => {
    const clock = fakeClock();
    const transport = new RecordingAcpPermissionTransport({ now: clock.now, advance: clock.advance });
    const driver = new AcpGenericDriver(transport, "tool", { now: clock.now, permissionDeadlineMs: 1_000 });
    const settlement = await driver.dispatch(dispatchRequest({ grant: workspaceWriteGrant(), timeoutMs: 60_000 }), driverContext());
    expect(settlement.outcome).toBe("value"); // the turn settles as text

    const decisionFor = (id: string) => transport.decisions.find((d) => d.requestId === id)!.decision;
    // Permitted: the least-privileged grant-compatible option is selected.
    expect(decisionFor("perm-write")).toMatchObject({ decision: "allow", optionId: "allow-write-once" });
    // Incompatible: a typed fail-closed refusal.
    expect(decisionFor("perm-incompatible")).toMatchObject({ decision: "deny", code: "permission-denied" });
    // The other request completes in time.
    expect(decisionFor("perm-read")).toMatchObject({ decision: "allow", optionId: "allow-read-once" });
    // The held request times out independently.
    expect(decisionFor("perm-held")).toMatchObject({ decision: "timeout", code: "permission-timeout" });
    // Exactly one intended write executed; the denied/timed-out requests executed nothing.
    expect(settlement.reportedChanges).toEqual(["src/out.txt"]);
    expect(settlement.sideEffect).toBe("pending");
    expect(transport.executedWrites).toEqual(["src/out.txt"]);
    // Zero pending requests after cleanup.
    expect(transport.pendingAfterCleanup).toBe(0);
  });

  test("binds to the step grant: under a read-only grant the write is denied and nothing executes (F40)", async () => {
    const clock = fakeClock();
    const transport = new RecordingAcpPermissionTransport({ now: clock.now, advance: clock.advance });
    const driver = new AcpGenericDriver(transport, "tool", { now: clock.now, permissionDeadlineMs: 1_000 });
    await driver.dispatch(dispatchRequest({ grant: readOnlyGrant(), timeoutMs: 60_000 }), driverContext());
    const decisionFor = (id: string) => transport.decisions.find((d) => d.requestId === id)!.decision;
    expect(decisionFor("perm-write")).toMatchObject({ decision: "deny", code: "permission-denied" });
    expect(transport.executedWrites).toEqual([]);
    expect(transport.pendingAfterCleanup).toBe(0);
  });
});

describe("named routes and capability templates (spec 3.2 rows 4/6/8)", () => {
  test("OpenCode exposes its ACP primary, named standalone/HTTP fallbacks and a distinct login-free free-model route", () => {
    expect(OPENCODE_ROUTES.map((r) => r.name)).toEqual([
      "opencode-acp",
      "opencode-standalone",
      "opencode-http",
      "opencode-free-model",
    ]);
    expect(OPENCODE_ROUTES.filter((r) => r.primary)).toHaveLength(1);
    expect(OPENCODE_ROUTES.find((r) => r.name === "opencode-acp")).toMatchObject({ primary: true, kind: "acp" });
    const free = OPENCODE_ROUTES.find((r) => r.name === "opencode-free-model")!;
    expect(free.loginFree).toBe(true); // a DISTINCT route requiring no login
    expect(free.name).not.toBe("opencode-acp");
    expect(OPENCODE_ROUTES.find((r) => r.name === "opencode-acp")!.loginFree).toBeUndefined();
    expect(new OpenCodeDriver(new RecordingOpenCodeTransport(), { route: "opencode-free-model" }).selectedRoute().loginFree).toBe(true);
  });

  test("Hermes exposes its ACP primary and named one-shot fallback", () => {
    expect(HERMES_ROUTES.map((r) => r.name)).toEqual(["hermes-acp", "hermes-oneshot"]);
    expect(HERMES_ROUTES.find((r) => r.name === "hermes-acp")).toMatchObject({ primary: true, kind: "acp" });
    expect(HERMES_ROUTES.find((r) => r.name === "hermes-oneshot")).toMatchObject({ kind: "cli" });
  });

  test("acp-generic drives a named peer/mode", () => {
    const driver = new AcpGenericDriver(new RecordingAcpTransport(), "tool", { peer: "my-acp-agent" });
    expect(driver.routes()).toHaveLength(1);
    expect(driver.routes()[0]).toMatchObject({ name: "my-acp-agent", kind: "acp", primary: true });
  });

  test("every driver is an AcpDriverBase and reports its own untested template", async () => {
    const ctx = driverContext();
    for (const [driver, id, template] of [
      [new AcpGenericDriver(new RecordingAcpTransport(), "tool"), "acp-generic", acpGenericTemplate],
      [new OpenCodeDriver(new RecordingOpenCodeTransport()), "opencode", opencodeTemplate],
      [new HermesDriver(new RecordingHermesTransport()), "hermes", hermesTemplate],
    ] as const) {
      expect(driver).toBeInstanceOf(AcpDriverBase);
      expect(driver.id).toBe(id);
      const record = await driver.capability(ctx);
      expect(record.driver).toBe(id);
      expect(record.structuredOutput).toBe("tool");
      expect(Object.values(record.states).every((s) => s === "untested")).toBe(true);
      expect(template("windows", "default").driver).toBe(id);
    }
  });

  test("a real (non-scripted) transport makes the driver an os-process launch; a scripted one is in-process", () => {
    expect(new AcpGenericDriver(new RecordingAcpTransport(), "tool").launch).toBe("in-process");
    expect(new ScriptedAcpTransport({ reply: () => ({ kind: "text", text: "x" }) }).launch).toBe("scripted");
    const realLike = new AcpGenericDriver(
      { async sessionNew() { return { sessionId: "s", reportedTools: [] }; }, async toolsList() { return []; }, async prompt() { return { kind: "text", text: "x", sessionId: "s", turnId: "1" }; } },
      "tool",
    );
    expect(realLike.launch).toBe("os-process"); // an omitted launch kind is treated as a real launch
  });
});

describe("dispatch authorization and session ownership", () => {
  test("missing route evidence refuses a structured prompt", async () => {
    const transport = new RecordingAcpTransport({ reply: r => resultToolReply(r, true) });
    const result = await new AcpGenericDriver(transport).dispatch(dispatchRequest({ schema: true }));
    expect(result.outcome).toBe("failure");
    expect(transport.prompts).toBe(0);
  });

  test("omitted negotiation refuses before prompting", async () => {
    const transport = new RecordingAcpTransport();
    Object.defineProperty(transport, "setConfigOption", { value: undefined });
    const result = await new AcpGenericDriver(transport).dispatch(dispatchRequest(), driverContext());
    expect(result.failure?.code).toBe("setting-unsupported");
    expect(transport.prompts).toBe(0);
  });

  test.each([1, 2])("repair rejects substitution on reply %i", async turn => {
    const transport = new RecordingAcpTransport();
    let calls = 0;
    transport.prompt = async sessionId => ({
      kind: "text", text: ++calls === turn ? '{"lines":2}' : "bad",
      sessionId: calls === turn ? "replacement" : sessionId, turnId: String(calls),
    });
    const result = await new AcpGenericDriver(transport, "repair").dispatch(dispatchRequest({ schema: SCHEMA }), acpContext(transport, dispatchRequest(), "repair"));
    expect(result.failure?.code).toBe("repair-session-changed");
    expect(calls).toBe(turn);
  });

  test("selected HTTP route rejects an ACP transport before dispatch", async () => {
    const transport = new RecordingOpenCodeTransport({ route: "opencode-acp" });
    const result = await new OpenCodeDriver(transport, { route: "opencode-http" }).dispatch(dispatchRequest(), driverContext());
    expect(result.outcome).toBe("failure");
    expect(transport.events).toEqual([]);
  });

  test("the free route reports its context policy and credential and billing categories", async () => {
    const driver = new OpenCodeDriver(new RecordingOpenCodeTransport(), { route: "opencode-free-model" });
    const record = await driver.capability(driverContext({ policy: "phase-1" }));
    expect(record.policy).toBe("phase-1");
    expect(record.mode).toBe("opencode-free-model");
    expect(record.credentialSource).toContain("no login");
    expect(record.billingPrincipal).toContain("free");
  });

  test("workspace and broker grants constrain the target", () => {
    const b = new AcpPermissionBroker({
      grant: workspaceWriteGrant(), worktree: dispatchRequest().worktree.path,
      endpoint: "http://127.0.0.1:1234/", attempt: dispatchRequest(), stepDeadlineAtMs: Date.now() + 1000
    });
    b.bindSession("s");
    for (const [action, target] of [["write", "../other"], ["network", "https://example.invalid"]] as const) {
      b.open(action);
      const decision = b.resolve({
        requestId: action, sessionId: "s", attempt: dispatchRequest(), action, target,
        options: [{ optionId: "yes", kind: "allow-once", grant: workspaceWriteGrant() }]
      });
      expect(decision.decision).toBe("deny");
    }
  });

  test("session/new checkpoints before an interrupted prompt and cancellation reaches the owner", async () => {
    let entered!: () => void;
    let release!: () => void;
    const waiting = new Promise<void>(r => { entered = r });
    const held = new Promise<void>(r => { release = r });
    const transport = new RecordingAcpTransport();
    const cancelled: string[] = [];
    Object.assign(transport, { cancel: async (sessionId: string) => { cancelled.push(sessionId); release(); } });
    transport.prompt = async sessionId => { entered(); await held; return { kind: "text", text: "late", sessionId, turnId: "one" } };
    const handles: unknown[] = [];
    const driver = new AcpGenericDriver(transport);
    const result = driver.dispatch(dispatchRequest(), driverContext({ onBackendHandle: h => handles.push(h) }));
    await waiting;
    try {
      expect(handles).toMatchObject([{ kind: "session", value: "acp-recording-1" }]);
      await driver.cancel("op-1");
      expect(cancelled).toEqual(["acp-recording-1"]);
    } finally { release(); }
    expect((await result).outcome).toBe("failure");
  });
});

test("authenticated broker refuses result submission during session setup", async () => {
  const req = dispatchRequest({ schema: true });
  const transport = new RecordingAcpTransport();
  const open = transport.sessionNew.bind(transport);
  let early: unknown;
  transport.sessionNew = async (descriptor, r) => {
    const { submitTool } = await import("./support/acp-transports.ts");
    if (descriptor?.endpoint) early = await submitTool(descriptor.endpoint, resultToolReply(r, true).envelope);
    return open(descriptor, r);
  };
  const result = await new AcpGenericDriver(transport).dispatch(req, acpContext(transport, req, "tool"));
  expect(early).toMatchObject({ accepted: false });
  expect(result.failure?.code).toBe("result-tool-missing-submission");
});

describe("named route delivery", () => {
  test.each([
    ["opencode-standalone", "provider/demo", "opencode", ["run", "--standalone", "--format", "json", "--model", "provider/demo#high"]],
    ["opencode-free-model", "opencode/demo-free", "opencode", ["run", "--standalone", "--format", "json", "--model", "opencode/demo-free#high"]],
    ["hermes-oneshot", "provider/demo", "hermes", ["chat", "-q", "do it", "--oneshot", "--format", "stream-json", "-m", "demo", "--provider", "provider", "--reasoning", "high"]],
  ] as const)("%s sends its concrete argv to the confined creator", async (route, model, command, expected) => {
    const calls: unknown[] = [];
    const inputs: string[] = [];
    const launcher = {
      async open(_req: DispatchRequest, cmd: string, argv: readonly string[]) {
        calls.push([cmd, ...argv]);
        const frames = command === "hermes" ? [{ type: "result", session_id: "named", result: "done", is_error: false, model: "demo", provider: "provider", reasoning: "high" }] :
          [{ type: "text", sessionID: "named", part: { text: "done" } }, { type: "step_finish", sessionID: "named", part: { reason: "stop" } }];
        return {
          stdout: (async function*() { yield new TextEncoder().encode(frames.map(f => JSON.stringify(f)).join("\n") + "\n") })(),
          stdin: { async write(bytes: Uint8Array) { inputs.push(new TextDecoder().decode(bytes)); }, async end() { } },
          exited: Promise.resolve(0), async cancel() { }
        };
      }
    };
    class ProbeHermes extends HermesDriver { protected override readonly named = new NamedRouteOperations({ launcher }); }
    class ProbeOpenCode extends OpenCodeDriver { protected override readonly named = new NamedRouteOperations({ launcher }); }
    const driver = route === "hermes-oneshot" ? new ProbeHermes(undefined, { route }) : new ProbeOpenCode(undefined, { route });
    const req = dispatchRequest({ model, effort: "high" });
    const result = await driver.dispatch(req, routeContext(driver.id, route, "tool", model, "high"));
    expect(calls).toEqual([[command, ...expected]]);
    expect(inputs.join("")).toBe(command === "hermes" ? "" : "do it");
    expect(result.value).toBe("done");
  });

  test("HTTP binds the authenticated session, provider/model and variant on the actual request", async () => {
    const req = dispatchRequest({ model: "provider/demo", effort: "high" });
    const bodies: unknown[] = [];
    // The authorized session's peer: it answers the exact Request the route's `request` seam
    // delivered. The route never owns the HTTP connection (`AuthorizedOpenCodeSession.request`
    // is the seam), so the peer is called in process with a real `Request` built from the
    // seam's path and init — a loopback listener added only a host dependency: a port-0 bind
    // that fails for ANY reason (a busy or exhausted dynamic range under a heavy parallel
    // run) is reported by Bun as "EADDRINUSE: Is port 0 in use?".
    const peer = async (request: Request): Promise<Response> => {
      const path = new URL(request.url).pathname;
      const body = await request.json() as { model?: { providerID?: string; modelID?: string }; variant?: string; parts?: { text?: string }[] };
      bodies.push([path, request.method, body]);
      if (path !== "/session/original/message" || request.method !== "POST" || request.headers.get("content-type") !== "application/json" ||
          body.model?.providerID !== "provider" || body.model?.modelID !== "demo" || body.variant !== "high" ||
          body.parts?.[0]?.text !== "do it") return new Response(null, { status: 422 });
      return Response.json({ info: { id: "message", sessionID: "original", role: "assistant",
        modelID: body.model.modelID, providerID: body.model.providerID, variant: body.variant, finish: "stop" },
        parts: [{ type: "tool", tool: "edit", state: { status: "completed", input: { filePath: "notes.txt" } } }, { type: "text", text: "done" }] });
    };
    const driver = new HttpPeerDriver({ sessionId: "original",
      binding: { runId: req.runId, opId: req.opId, attemptId: req.attemptId }, grant: req.grant,
      request: (path, options) => peer(new Request(new URL(path, "http://opencode-session.invalid/").href, options)),
    });
    const ctx = routeContext(driver.id, "opencode-http", "tool", req.model, req.effort);
    const settled = await driver.dispatch(req, ctx);
    expect(settled.value).toBe("done");
    expect(settled.reportedChanges).toEqual(["notes.txt"]);
    expect(settled.sideEffect).toBe("pending");
    expect((await driver.dispatch({ ...req, attemptId: "different" }, ctx)).outcome).toBe("failure");
    expect(bodies).toHaveLength(1);
  });
});

test("the production driver rejects a tool-only observation for a repair request", async () => {
  const req = dispatchRequest({ schema: true });
  const transport = new RecordingAcpTransport({ reply: () => ({ kind: "text", text: "1" }) });
  const ctx = acpContext(transport, req, "tool");
  const result = await new AcpGenericDriver(transport, "repair").dispatch(req, ctx);
  expect(result.failure?.code).toBe("structured-output-unverified");
  expect(transport.events).toEqual([]);
});

test("structured evidence from another peer cannot open a session", async () => {
  const req = dispatchRequest({ schema: true });
  const transport = new RecordingAcpTransport();
  const ctx = acpContext(transport, req, "tool", "acp-generic", "other-peer");
  const result = await new AcpGenericDriver(transport).dispatch(req, ctx);
  expect(result.failure?.code).toBe("structured-output-unverified");
  expect(transport.events).toEqual([]);
});

test("a scripted direct envelope has no authority without the assigned worker broker", async () => {
  const req = dispatchRequest({ schema: true });
  const transport = new RecordingAcpTransport({ reply: r => resultToolReply(r, true) });
  const ctx = routeContext("acp-generic", "acp-peer", "tool", req.model, req.effort);
  const result = await new AcpGenericDriver(transport).dispatch(req, ctx);
  expect(result.failure?.code).toBe("result-tool-absent");
  expect(result.resultToolReceipt).toBeUndefined();
  expect(transport.events).toEqual([]);
});

test("the final repair message is inspected before delivery", async () => {
  const req = dispatchRequest({ schema: true });
  const transport = new RecordingAcpTransport({ reply: () => ({ kind: "text", text: "bad" }) });
  const ctx = acpContext(transport, req, "repair");
  const redactor = createRedactor({ secrets: ["corrected JSON value"] });
  const result = await new AcpGenericDriver(transport, "repair").dispatch(req, { ...ctx, redactor });
  expect(result.outcome).toBe("failure");
  expect(transport.prompts).toBe(1);
});

test("an HTTP tool mount missing authenticated discovery cannot send the provider a message", async () => {
  const req = dispatchRequest({ model: "provider/demo", schema: true });
  let requests = 0;
  const httpSession = {
    sessionId: "original", binding: { runId: req.runId, opId: req.opId, attemptId: req.attemptId }, grant: req.grant,
    async installResultTool() { }, async request() { requests++; return Response.json({}); }
  };
  const transport = new RecordingAcpTransport();
  const ctx = acpContext(transport, req, "tool", "opencode", "opencode-http");
  const driver = new HttpPeerDriver(httpSession);
  const result = await driver.dispatch(req, ctx);
  expect(result.failure?.code).toBe("result-tool-absent");
  expect(requests).toBe(0);
  // The adapter's wire matches the HTTP contacts: no message request, no send (the send is the first message itself).
  const sends = readOperationSends(driver, req);
  expect(sends.available && sends.fact).toBe(0);
  expect(readWireOperation(driver, req).available).toBe(false);
  const refusals = readAdapterRefusals(driver, req);
  expect(refusals.available ? refusals.fact.map((r) => r.code) : undefined).toEqual([]);
});

test("shipping HTTP refuses a scoped requester without an established worker", async () => {
  const req = dispatchRequest({ model: "provider/demo" });
  let requests = 0;
  const httpSession = { sessionId: "s", binding: req, grant: req.grant, async request() { requests++; return Response.json({}); } };
  const driver = new OpenCodeDriver(undefined, { route: "opencode-http", httpSession });
  const result = await driver.dispatch(req, routeContext("opencode", "opencode-http", "tool", req.model));
  expect(result.failure?.code).toBe("launcher-unconfined-refused");
  expect(requests).toBe(0);
});

test("a sensitive ACP session id cannot reach the checkpoint callback", async () => {
  const req = dispatchRequest();
  const transport = new RecordingAcpTransport({ sessionId: "private-session-marker" });
  const handles: unknown[] = [];
  const redactor = createRedactor({ secrets: ["private-session-marker"] });
  const settlement = await new AcpGenericDriver(transport).dispatch(req, driverContext({ redactor, onBackendHandle: h => handles.push(h) }));
  expect(settlement.outcome).toBe("failure");
  expect(handles).toEqual([]);
  expect(transport.prompts).toBe(0);
  expect(JSON.stringify(settlement)).not.toContain("private-session-marker");
});

test("HTTP lookup reads only the accepted message on its authorized session", async () => {
  const req = dispatchRequest({ model: "provider/demo" });
  const reads: string[] = [];
  const replies = new Map([["/session/live/message/m", { info: { role: "assistant", id: "m", sessionID: "live", finish: "stop" } }]]);
  const peer = {
    sessionId: "live", binding: req, grant: req.grant, async acceptedMessageId() { return "m"; },
    async request(path: string, init: RequestInit) {
      expect(init.method).toBe("GET"); reads.push(path);
      const message = replies.get(path); return message ? Response.json(message) : new Response(null, { status: 404 });
    }
  };
  const driver = new HttpPeerDriver(peer);
  const mapping = {
    kind: "turn", scope: "operation", uniqueAcceptance: true, field: "info.id", wireMethod: "POST /session/:id/message",
    lookup: "GET /session/:id/message/:messageID", evidenceRef: "lookup"
  } as const;
  const query: OperationLookup = {
    ...req, driver: driver.id, driverVersion: driver.version, recovery: {
      route: "opencode-http", probeId: "probe",
      reportDigest: "sha-256:1", mapping: { providerKey: "unavailable", operationLocator: mapping }
    },
    handles: [{ kind: "session", value: "live", wireMethod: mapping.wireMethod, field: "sessionID", lookup: "GET /session/:id" },
    { ...mapping, value: "m" }]
  };
  expect(await driver.lookupOperation?.(query)).toEqual({ status: "unique", state: "settled", acceptanceId: "m" });
  expect(await driver.lookupOperation?.({ ...query, handles: [query.handles[0]!, { ...query.handles[1]!, value: "unrelated" }] })).toEqual({ status: "ambiguous" });
  expect(await driver.lookupOperation?.({ ...query, attemptId: "another" })).toEqual({ status: "ambiguous" });
  expect(reads).toEqual(["/session/live/message/m"]);
  replies.clear();
  expect(await driver.lookupOperation?.(query)).toEqual({ status: "missing" });
});

test("HTTP cancellation reaches the owning session's abort endpoint while its message is held", async () => {
  const req = dispatchRequest({ model: "provider/demo" });
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(r => enter = r), held = new Promise<void>(r => release = r);
  const requests: string[] = [];
  const session = {
    sessionId: "live", binding: req, grant: req.grant, async request(path: string, options: RequestInit) {
      requests.push(String(options.method) + " " + path);
      if (path.endsWith("/abort")) { release(); return Response.json(true); }
      enter(); await held; return Response.json({});
    }
  };
  const driver = new HttpPeerDriver(session);
  const work = driver.dispatch(req, routeContext(driver.id, "opencode-http", "tool", req.model));
  await entered;
  try {
    expect((await driver.cancel(req.opId)).cancelled).toBe("best-effort");
    expect(requests).toEqual(["POST /session/live/message", "POST /session/live/abort"]);
  } finally { release(); }
  expect((await work).failure?.code).toBe("operation-cancelled");
});

test("an unsupported setting does not echo the peer's private advertised values", async () => {
  const secret = "ineligible-private-setting";
  const req = dispatchRequest();
  const transport = new RecordingAcpTransport({ offer: { models: [secret], efforts: [] } });
  const result = await new AcpGenericDriver(transport).dispatch(req, driverContext({ redactor: createRedactor({ secrets: [secret] }) }));
  expect(result.failure?.code).toBe("setting-unsupported");
  expect(JSON.stringify(result)).not.toContain(secret);
  expect(transport.prompts).toBe(0);
});
