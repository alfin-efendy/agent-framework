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

import { describe, expect, test } from "bun:test";
import {
  readOnlyGrant,
  workspaceWriteGrant,
  type DispatchRequest,
  type DriverContext,
  type Grant,
} from "../src/index.ts";
import {
  AcpDriverBase,
  AcpGenericDriver,
  AcpPermissionBroker,
  RecordingAcpPermissionTransport,
  RecordingAcpTransport,
  ScriptedAcpTransport,
  acpGenericTemplate,
  type AcpPermissionOption,
  type AcpPermissionRequest,
} from "../src/drivers/acp-generic.ts";
import {
  OPENCODE_ROUTES,
  OpenCodeDriver,
  RecordingOpenCodeTransport,
  opencodeTemplate,
} from "../src/drivers/opencode.ts";
import {
  HERMES_ROUTES,
  HermesDriver,
  RecordingHermesTransport,
  hermesTemplate,
} from "../src/drivers/hermes.ts";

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
  return { hostOS: "windows", workRoot: "/afw/work", policy: "phase-0", model: "default", ...over };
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
    const settlement = await new AcpGenericDriver(transport, "tool").dispatch(dispatchRequest());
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
    const settlement = await new AcpGenericDriver(transport, "tool").dispatch(dispatchRequest({ schema: SCHEMA }));
    expect(settlement.outcome).toBe("value");
    expect(settlement.outputSource).toBe("result-tool");
    expect(settlement.value).toEqual({ lines: 3 });
    expect(settlement.resultToolReceipt?.attemptId).toBe("op-1-a1");
    expect(transport.events.some((e) => e.includes("injected=afw_submit_result"))).toBe(true);
    expect(settlement.nativeSessionId).toBe("acp-recording-1");
  });
});

describe("result-tool rung through the driver (spec 3.2, 7.5; F2)", () => {
  test("an absent tool fails on the result-tool source before any prompt, with a journalable receipt", async () => {
    const transport = new RecordingAcpTransport({ toolAvailable: false, reply: () => ({ kind: "text", text: "{}" }) });
    const settlement = await new AcpGenericDriver(transport, "tool").dispatch(dispatchRequest({ schema: SCHEMA }));
    expect(settlement.outcome).toBe("failure");
    expect(settlement.outputSource).toBe("result-tool");
    expect(settlement.failure?.code).toBe("result-tool-absent");
    // A non-brokered result-tool failure stays journalable (the source requires a receipt).
    expect(settlement.resultToolReceipt).toBeDefined();
    expect(transport.prompts).toBe(0); // no prompt before an absent tool
  });

  test("assistant text with no submission fails result-tool, never text", async () => {
    const transport = new RecordingAcpTransport({ reply: () => ({ kind: "text", text: '{"lines": 9}' }) });
    const settlement = await new AcpGenericDriver(transport, "tool").dispatch(dispatchRequest({ schema: SCHEMA }));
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
    const settlement = await new AcpGenericDriver(transport, "repair").dispatch(dispatchRequest({ schema: SCHEMA }));
    expect(settlement.outcome).toBe("value");
    expect(settlement.outputSource).toBe("repair");
    expect(settlement.value).toEqual({ lines: 2 });
    expect(transport.prompts).toBe(2);
    expect("resultToolReceipt" in settlement).toBe(false);
  });
});

describe("model and effort on the wire (spec 3.2, F24)", () => {
  test("OpenCode standalone confirms the requested pair and records the provider/model#variant control", async () => {
    const transport = new RecordingOpenCodeTransport({
      route: "opencode-standalone",
      offer: { models: ["gpt"], efforts: ["high"] },
      reply: () => ({ kind: "text", text: "ok" }),
    });
    const driver = new OpenCodeDriver(transport, { route: "opencode-standalone" });
    const settlement = await driver.dispatch(dispatchRequest({ model: "gpt", effort: "high" }));
    expect(settlement.outcome).toBe("value");
    expect(transport.prompts).toBe(1); // one prompt on success
    expect(transport.wireControls).toEqual(["opencode-standalone gpt#high"]);
  });

  test("an unavailable effort throws setting-unsupported before prompting (zero prompts)", async () => {
    const transport = new RecordingOpenCodeTransport({
      route: "opencode-acp",
      offer: { models: ["gpt"], efforts: ["low"] }, // "high" is not advertised
    });
    const settlement = await new OpenCodeDriver(transport).dispatch(dispatchRequest({ model: "gpt", effort: "high" }));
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
    const settlement = await new OpenCodeDriver(transport).dispatch(dispatchRequest({ model: "gpt", effort: "high" }));
    expect(settlement.failure?.code).toBe("setting-unsupported");
    expect(transport.prompts).toBe(0);
  });

  test("Hermes one-shot applies -m/--reasoning and confirms before prompting", async () => {
    const transport = new RecordingHermesTransport({
      route: "hermes-oneshot",
      offer: { models: ["sonnet"], efforts: ["high"] },
      reply: () => ({ kind: "text", text: "ok" }),
    });
    const settlement = await new HermesDriver(transport, { route: "hermes-oneshot" }).dispatch(
      dispatchRequest({ model: "sonnet", effort: "high" }),
    );
    expect(settlement.outcome).toBe("value");
    expect(transport.prompts).toBe(1);
    expect(transport.wireControls).toEqual(["hermes-oneshot -m sonnet --reasoning high"]);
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
    const settlement = await driver.dispatch(dispatchRequest({ grant: workspaceWriteGrant(), timeoutMs: 60_000 }));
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
    expect(transport.executedWrites).toEqual(["src/out.txt"]);
    // Zero pending requests after cleanup.
    expect(transport.pendingAfterCleanup).toBe(0);
  });

  test("binds to the step grant: under a read-only grant the write is denied and nothing executes (F40)", async () => {
    const clock = fakeClock();
    const transport = new RecordingAcpPermissionTransport({ now: clock.now, advance: clock.advance });
    const driver = new AcpGenericDriver(transport, "tool", { now: clock.now, permissionDeadlineMs: 1_000 });
    await driver.dispatch(dispatchRequest({ grant: readOnlyGrant(), timeoutMs: 60_000 }));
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
      { async sessionNew() { return { sessionId: "s", reportedTools: [] }; }, async toolsList() { return []; }, async prompt() { return { kind: "text", text: "x" }; } },
      "tool",
    );
    expect(realLike.launch).toBe("os-process"); // an omitted launch kind is treated as a real launch
  });
});
