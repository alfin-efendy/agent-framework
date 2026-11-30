import { AcpGenericDriver } from "../src/drivers/acp-generic.ts";
import { RecordingAcpTransport } from "./support/acp-transports.ts";
import { authorizedFallback } from "../src/drivers/dispatch-policy.ts";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createRedactor } from "@afw/compaction";
import { validate } from "@afw/schemas";
import { WorkerBroker, type BrokerAuthority } from "../src/contracts/broker.ts";
import { readOnlyGrant, workspaceWriteGrant } from "../src/permissions/grant.ts";
import { ResultToolSession, RESULT_TOOL_NAME } from "../src/structured/result-tool.ts";
import { CopilotDriver } from "../src/drivers/copilot.ts";
import { PiRpcDriver, piAcpUnsupported } from "../src/drivers/pi-rpc.ts";
import type { DispatchRequest, Settlement } from "../src/drivers/types.ts";
import type { ToolProcessTransport, ToolReply } from "../src/drivers/tool-process.ts";
import { routeContext } from "./support/route-evidence.ts";

const binding = { runId: "run-1", stepId: "call-0", attemptId: "op-1-a1" };

function dispatchRequest(over: Partial<DispatchRequest> = {}): DispatchRequest {
  return {
    opId: "op-1",
    callIdentity: "call-0",
    runId: binding.runId,
    stepId: binding.stepId,
    attemptId: binding.attemptId,
    prompt: "count the files",
    model: "default",
    effort: "medium",
    grant: readOnlyGrant(),
    worktree: { path: "/afw/wt", baseCommit: "c".repeat(40), owner: "run-1" },
    interaction: "autonomous",
    timeoutMs: 1000,
    attachments: [],
    options: {},
    ...over,
  };
}


const piMode = "pi --mode rpc";
const copilotMode = "copilot -p --output-format json";

function peerFor(driver: "copilot" | "pi-rpc", request: DispatchRequest, mode: "rpc" | "json" = "rpc") {
  const owner: BrokerAuthority = {
    runId: request.runId, stepId: request.stepId, attemptId: request.attemptId,
    workerId: "peer", grant: request.grant
  };
  const connection = {};
  const broker = new WorkerBroker("127.0.0.1:52050", owner, ["result-tool"], peer => peer === connection ? owner : undefined);
  const route = driver === "copilot" ? copilotMode : "pi --mode " + mode;
  const context = { ...routeContext(driver, route, "tool", request.model, request.effort), broker };
  const prompts: string[] = [];
  const argv: string[][] = [];
  const peer = {
    toolVisible: true,
    reply: async (): Promise<ToolReply> => ({ text: "answer" }),
    submit: (input: unknown) => broker.invoke(connection, RESULT_TOOL_NAME, input),
  };
  const transport: ToolProcessTransport & { mode: typeof mode } = {
    launch: "scripted", mode, routeIdentity: { peer: route, credentialSource: "worker-home", billingPrincipal: "provider" },
    async connect(args, descriptor, req) {
      argv.push([...args]);
      return {
        discover: async () => !!descriptor && descriptor.endpoint === broker.endpoint && peer.toolVisible &&
          broker.list(connection).some(tool => tool.name === descriptor.name),
        prompt: async () => { prompts.push(req.prompt); return peer.reply(); },
        close: async () => { },
      };
    },
  };
  return { context, peer, transport, prompts, argv, driver: driver === "copilot" ? new CopilotDriver(transport) : new PiRpcDriver(transport) };
}

for (const id of ["pi-rpc", "copilot"] as const) {
  test(id + " discovers the scoped tool, rejects a duplicate, and retains the first digest", async () => {
    const req = dispatchRequest({ schema: true });
    const { driver, peer, context, prompts, argv } = peerFor(id, req);
    let second;
    peer.reply = async () => {
      expect(await peer.submit({ ...binding, result: 7 })).toMatchObject({ accepted: true });
      second = await peer.submit({ ...binding, result: 9 });
      return { text: "other assistant text" };
    };
    const result = await driver.dispatch(req, context);
    expect(second).toMatchObject({ accepted: false });
    expect(result.value).toBe(7);
    expect(result.resultToolReceipt?.outputDigest).toBe(createHash("sha256").update("7").digest("hex"));
    expect(prompts).toEqual([req.prompt]);
    expect(argv[0]).toContain(req.model);
    expect(argv[0]).toContain(req.effort);
    expect(result.outputSource).toBe("result-tool");
    expect(validate("capability-record", await driver.capability(context)).ok).toBe(true);
  });

  test(id + " distinguishes false schema and schema-less settlement", async () => {
    for (const req of [dispatchRequest({ schema: false }), dispatchRequest()]) {
      const { driver, peer, context } = peerFor(id, req);
      peer.reply = async () => {
        if (req.schema === false) expect(await peer.submit({ ...binding, result: "answer" })).toMatchObject({ accepted: false });
        return { text: "answer" };
      };
      const result = await driver.dispatch(req, context);
      expect(result.outputSource).toBe(req.schema === false ? "result-tool" : "text");
      if (req.schema === false) expect(result.failure?.code).toBe("result-invalid");
      else expect(result.value).toBe("answer");
      expect(result.resultToolReceipt).toBeUndefined();
    }
  });

  test(id + " refuses missing discovery, stale binding and a direct envelope", async () => {
    const req = dispatchRequest({ schema: true });
    for (const failure of ["result-tool-absent", "result-tool-rejected-submission", "result-tool-missing-submission"]) {
      const { driver, peer, context, prompts } = peerFor(id, req);
      peer.toolVisible = failure !== "result-tool-absent";
      peer.reply = async () => {
        if (failure === "result-tool-rejected-submission") await peer.submit({ ...binding, attemptId: "stale", result: 1 });
        return { text: "assistant", envelope: { ...binding, result: 1 } };
      };
      const result = await driver.dispatch(req, context);
      expect(result.failure?.code).toBe(failure);
      expect(result.resultToolReceipt).toBeUndefined();
      expect(prompts.length).toBe(failure === "result-tool-absent" ? 0 : 1);
    }
  });
}

test("an unavailable scripted Copilot primary cannot admit a different OS fallback", async () => {
  const req = dispatchRequest();
  const { transport, context } = peerFor("copilot", req);
  let dispatched = 0;
  const fallback = {
    id: "acp-generic", version: "0.0.0", launch: "os-process" as const,
    async capability() { throw new Error("Unreachable"); }, async dispatch(): Promise<Settlement> { dispatched++; throw new Error("Unreachable"); },
    async cancel(opId: string) { return { opId, cancelled: "unknown" as const }; }
  };
  const driver = new CopilotDriver({ ...transport, available: false }, fallback);
  const result = await driver.dispatch(req, context);
  expect(dispatched).toBe(0);
  expect(driver.launch).toBe("os-process");
  expect(result.outcome).toBe("failure");
});

test("the selected Pi JSON fallback enforces owner, attempt, grant and final delivery", async () => {
  const req = dispatchRequest();
  const { transport, context, prompts } = peerFor("pi-rpc", req, "json");
  const driver = new PiRpcDriver({ ...transport, mode: "rpc", available: false }, transport);
  const auth = { ...binding, opId: req.opId, launch: "in-process" as const, grant: req.grant, ...transport.routeIdentity! };
  for (const changed of [{ attemptId: "other" }, { peer: piMode }, { grant: workspaceWriteGrant() }, { billingPrincipal: "other" }, { credentialSource: "other" }]) {
    expect((await driver.dispatch(req, { ...context, fallbackAuthorization: { ...auth, ...changed } })).outcome).toBe("failure");
  }
  for (const unresolved of [{ credentialSource: "unverified" }, { billingPrincipal: "unknown" }]) {
    const missing = { ...transport.routeIdentity!, ...unresolved };
    const route = new PiRpcDriver({ ...transport, mode: "rpc", available: false }, { ...transport, routeIdentity: missing });
    expect((await route.dispatch(req, { ...context, fallbackAuthorization: { ...auth, ...missing } })).outcome).toBe("failure");
  }
  const seed = crypto.randomUUID();
  expect((await driver.dispatch({ ...req, prompt: seed }, {
    ...context, fallbackAuthorization: auth,
    redactor: createRedactor({ secrets: [seed] })
  })).failure?.code).toBe("credential-bearing-input");
  expect(prompts).toHaveLength(0);
  expect((await driver.dispatch(req, { ...context, fallbackAuthorization: auth })).value).toBe("answer");
  expect(prompts).toEqual([req.prompt]);
});

test("tool admission requires a broker, exact mode and confirmed settings", async () => {
  const req = dispatchRequest({ schema: true });
  const { driver, prompts, context } = peerFor("pi-rpc", req);
  const { broker, ...withoutBroker } = context;
  expect((await driver.dispatch(req, withoutBroker)).failure?.code).toBe("result-tool-absent");
  expect((await driver.dispatch(req)).failure?.code).toBe("structured-output-unobserved");
  expect((await driver.dispatch(req, { ...routeContext("pi-rpc", "pi --mode json", "tool"), broker })).failure?.code).toBe("structured-output-unobserved");
  expect((await driver.dispatch({ ...req, effort: "high" }, context)).failure?.code).toBe("setting-unsupported");
  expect(prompts).toHaveLength(0);
  expect(piAcpUnsupported().code).toBe("unsupported");
});

test("seeded credentials in prompt, schema or settings are refused before connecting", async () => {
  const seed = crypto.randomUUID();
  for (const req of [dispatchRequest({ prompt: seed }), dispatchRequest({ schema: { description: seed } }), dispatchRequest({ options: { name: seed } })]) {
    const { driver, context, argv } = peerFor("copilot", req);
    const result = await driver.dispatch(req, { ...context, redactor: createRedactor({ secrets: [seed] }) });
    expect(result.failure?.code).toBe("credential-bearing-input");
    expect(JSON.stringify(result)).not.toContain(seed);
    expect(argv).toHaveLength(0);
  }
});

test("a closed envelope is required even if the binding and result match", () => {
  const session = new ResultToolSession(binding, true);
  expect(session.submit({ ...binding, result: 1, extra: "unexpected" }).accepted).toBe(false);
  expect(session.receipt()).toBeUndefined();
});

test("a descriptor claiming confinement cannot authorize the selected OS fallback", () => {
  const req = dispatchRequest({
    confinement: {
      osEnforced: true, account: "worker", jobObject: "job", breakaway: "disabled",
      writableRoots: [], egress: { mode: "default-deny", allow: ["127.0.0.1:3411"] }
    }
  });
  const routeIdentity = { peer: "copilot --acp", credentialSource: "worker-home", billingPrincipal: "provider" };
  const owner = { launch: "os-process" as const, routeIdentity };
  expect(authorizedFallback(owner, routeIdentity.peer, req, {
    ...routeContext("acp-generic", routeIdentity.peer, "tool"), fallbackAuthorization: {
      ...binding, opId: req.opId, grant: req.grant, launch: owner.launch, ...routeIdentity
    }
  })).toBe(false);
});

test("Copilot routes a held prompt and its cancellation to the authorized ACP session", async () => {
  const req = dispatchRequest();
  const peer = "copilot --acp";
  const accepted = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const stops: string[] = [];
  const prompts: string[] = [];
  const transport = new class extends RecordingAcpTransport {
    readonly routeIdentity = { peer, credentialSource: "worker-home", billingPrincipal: "provider" };
    override async prompt(sessionId: string, request: DispatchRequest) {
      prompts.push(request.prompt);
      accepted.resolve();
      await stopped.promise;
      return { kind: "text" as const, sessionId, turnId: "late", text: "late reply" };
    }
    async cancel(session: string) { stops.push(session); stopped.resolve(); }
  }({ route: peer, sessionId: "authorized-session" });
  const original = peerFor("copilot", req);
  const owner = new AcpGenericDriver(transport, "tool", { peer });
  const route = new CopilotDriver({ ...original.transport, available: false }, owner);
  const context = {
    ...routeContext(owner.id, peer, "tool"), fallbackAuthorization: {
      ...binding, opId: req.opId, grant: req.grant, launch: "in-process" as const, ...transport.routeIdentity
    }
  };
  expect((await route.dispatch(req, { ...context, fallbackAuthorization: { ...context.fallbackAuthorization, peer: "another-peer" } })).outcome).toBe("failure");
  expect(prompts).toHaveLength(0);
  const settlement = route.dispatch(req, context);
  await accepted.promise;
  expect((await route.cancel(req.opId)).cancelled).toBe("best-effort");
  expect((await settlement).outcome).toBe("failure");
  expect(stops).toEqual(["authorized-session"]);
  expect(prompts).toEqual([req.prompt]);
  expect(original.prompts).toHaveLength(0);
});
