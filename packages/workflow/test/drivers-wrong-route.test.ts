// The F24 wrong-route control on the claude-cli route (spec 3.2 "Model and effort on
// the wire", fixture F24; plan phase-1-wave-6-7 section 1.1 item 9).
//
// The ACP routes refuse an effort the peer does not advertise with
// `setting-unsupported` before any prompt. The claude-cli route is a one-shot mode: it
// may invoke only a model/effort pair that the route's prior probe evidence (or the
// transport's own declared confirmable settings) confirms, and it refuses any other
// pair with `setting-unsupported` BEFORE launching the worker — zero prompts. A
// recording claude-cli route scoped to a fixed confirmed pair therefore refuses an
// unsupported effort exactly like the ACP routes, at the driver and through the real
// supervisor (selected away from the run default), with zero prompts at every peer.

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { ClaudeCliDriver, type ClaudeTransport } from "../src/drivers/claude-cli.ts";
import { AcpGenericDriver } from "../src/drivers/acp-generic.ts";
import { FakeDriver } from "../src/drivers/fake.ts";
import { Journal } from "../src/journal/journal.ts";
import { readOnlyGrant } from "../src/permissions/grant.ts";
import type { DispatchRequest, DriverContext } from "../src/drivers/types.ts";
import { makeHarness } from "./helpers.ts";
import { RecordingClaudeTransport } from "./support/native.ts";
import { acpContext, RecordingAcpTransport } from "./support/acp-transports.ts";
import { routeContext } from "./support/route-evidence.ts";

/** The pair the recording routes confirm (the analog of the ACP recording offer). */
const CONFIRMED = { model: "m-1", effort: "low" } as const;
const terminal = JSON.stringify({ type: "result", subtype: "success", session_id: "claude-1", result: "ok" });

/**
 * A recording claude-cli route whose probe evidence is scoped to the FIXED confirmed
 * pair (never rebuilt from the request), so an unconfirmed effort is refused.
 */
function recordingClaudeRoute(transport: ClaudeTransport): ClaudeCliDriver {
  const evidence = (): DriverContext => routeContext("claude-cli", "stream-json", "native", CONFIRMED.model, CONFIRMED.effort);
  return new class extends ClaudeCliDriver {
    override preflight(req: DispatchRequest, ctx?: DriverContext) { return super.preflight(req, ctx ?? evidence()); }
    override dispatch(req: DispatchRequest, ctx?: DriverContext) { return super.dispatch(req, ctx ?? evidence()); }
  }(transport);
}

function request(over: Partial<DispatchRequest> = {}): DispatchRequest {
  return {
    opId: "op-1", callIdentity: "call-0", runId: "run-1", stepId: "call-0", attemptId: "op-1-a1", prompt: "p",
    model: CONFIRMED.model, effort: CONFIRMED.effort, grant: readOnlyGrant(),
    worktree: { path: "checkout", baseCommit: "c".repeat(40), owner: "run-1" },
    interaction: "autonomous", timeoutMs: 1000, attachments: [], options: {}, ...over,
  };
}

describe("the claude-cli route refuses an unconfirmed effort before prompting", () => {
  test("probe evidence scoped to the confirmed pair: the confirmed effort runs once, another is setting-unsupported with zero prompts", async () => {
    const transport = new RecordingClaudeTransport({ reply: () => ({ code: 0, stdout: terminal }) });
    const driver = recordingClaudeRoute(transport);
    const refused = await driver.dispatch(request({ effort: "high" }));
    expect([refused.outcome, refused.failure?.code, transport.calls.length]).toEqual(["failure", "setting-unsupported", 0]);
    expect(driver.preflight(request({ effort: "high" }))?.code).toBe("setting-unsupported");
    const refusedModel = await driver.dispatch(request({ model: "m-2" }));
    expect([refusedModel.failure?.code, transport.calls.length]).toEqual(["setting-unsupported", 0]);
    const ran = await driver.dispatch(request());
    expect([ran.outcome, transport.calls.length]).toEqual(["value", 1]);
    const args = transport.calls[0]!.args;
    expect([args[args.indexOf("--model") + 1], args[args.indexOf("--effort") + 1]]).toEqual(["m-1", "low"]);
  });

  test("a transport that declares its confirmable settings refuses any other pair even when the evidence names it", async () => {
    const transport = Object.assign(new RecordingClaudeTransport({ reply: () => ({ code: 0, stdout: terminal }) }), {
      acceptedModels: [CONFIRMED.model], acceptedEfforts: [CONFIRMED.effort],
    });
    const driver = new ClaudeCliDriver(transport);
    const evidenceForHigh = routeContext("claude-cli", "stream-json", "native", CONFIRMED.model, "high");
    const refused = await driver.dispatch(request({ effort: "high" }), evidenceForHigh);
    expect([refused.failure?.code, transport.calls.length]).toEqual(["setting-unsupported", 0]);
    expect((await driver.dispatch(request(), routeContext("claude-cli", "stream-json", "native", CONFIRMED.model, CONFIRMED.effort))).outcome).toBe("value");
    expect(transport.calls.length).toBe(1);
  });

  test("the same control on an ACP route (the reference behaviour): setting-unsupported with zero prompts", async () => {
    const transport = new RecordingAcpTransport({ offer: { models: [CONFIRMED.model], efforts: [CONFIRMED.effort] } });
    const req = request({ effort: "high" });
    const refused = await new AcpGenericDriver(transport).dispatch(req, acpContext(transport, req, "tool"));
    expect([refused.failure?.code, transport.prompts]).toEqual(["setting-unsupported", 0]);
  });
});

describe("the F24 wrong-route control through the supervisor (selected away from the run default)", () => {
  async function runWire(label: string, effort: string) {
    const fake = new FakeDriver({});
    let fakePrompts = 0;
    const fakeDispatch = fake.dispatch.bind(fake);
    fake.dispatch = (req) => { fakePrompts += 1; return fakeDispatch(req); };
    const acp = new RecordingAcpTransport({ offer: { models: [CONFIRMED.model], efforts: [CONFIRMED.effort] }, reply: () => ({ kind: "text", text: "ok" }) });
    const acpDriver = new class extends AcpGenericDriver {
      override dispatch(req: DispatchRequest, ctx?: DriverContext) { return super.dispatch(req, ctx ?? acpContext(acp, req, "tool")); }
    }(acp);
    const claude = new RecordingClaudeTransport({ reply: () => ({ code: 0, stdout: terminal }) });
    const { supervisor, workRoot } = makeHarness(label, {}, {
      drivers: { fake, "acp-generic": acpDriver, "claude-cli": recordingClaudeRoute(claude) },
    });
    const prompts = () => ({ fake: fakePrompts, acp: acp.prompts, claude: claude.calls.length });
    const dispatches = (runId: string) => new Journal(join(workRoot, "runs", runId, "journal.jsonl")).readAll().filter((r) => r.kind === "dispatch");
    const script = `async function run(){ return await agent('p', { harness: 'claude-cli', model: 'claude-cli:${CONFIRMED.model}', effort: '${effort}' }); }`;
    try {
      const result = await supervisor.run({ script, scriptId: label, args: null, driverId: "fake", callerGrant: readOnlyGrant() }, readOnlyGrant());
      return { status: result.status, code: undefined as string | undefined, prompts: prompts(), dispatches: dispatches(result.runId), args: claude.calls.map((c) => c.args) };
    } catch (error) {
      const code = (error as { envelope?: { code?: string } }).envelope?.code;
      return { status: "refused", code, prompts: prompts(), dispatches: dispatches("run-0001"), args: claude.calls.map((c) => c.args) };
    }
  }

  test("the confirmed effort dispatches on claude-cli alone; an unconfirmed effort is setting-unsupported with zero prompts anywhere", async () => {
    const good = await runWire("f24-claude-low", CONFIRMED.effort);
    expect(good.status).toBe("completed");
    expect(good.prompts).toEqual({ fake: 0, acp: 0, claude: 1 });
    expect(good.dispatches.map((d) => (d as { driver?: string }).driver)).toEqual(["claude-cli"]);
    expect([good.args[0]![good.args[0]!.indexOf("--model") + 1], good.args[0]![good.args[0]!.indexOf("--effort") + 1]]).toEqual(["m-1", "low"]);

    const bad = await runWire("f24-claude-high", "high");
    expect(bad.code).toBe("setting-unsupported");
    expect(bad.prompts).toEqual({ fake: 0, acp: 0, claude: 0 });
    expect(bad.dispatches).toEqual([]);
  });
});
