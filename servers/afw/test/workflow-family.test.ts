// The always-on `workflow` tool family mounted in the shipped server (spec 8.3).
//
// Drives the server through a real MCP client over a linked in-memory transport
// and proves the Phase-1 mount:
//   - the five workflow tools list alongside the three proof tools, and the single
//     `workflow_run` tool advertises the creation route the connection is
//     authorized for (top-level vs child schema);
//   - run creation is a TWO-NAME mount: a credential-less `workflow_run` is refused
//     fail-closed (never a fresh top-level caller); a top-level creation authority
//     routes to the top-level handler; a child creation authority routes to the
//     DISTINCT child handler; the minted capability is delivered only on the
//     private reply, and only the run id reaches model-visible content;
//   - status/result/stop require the connection's scoped caller evidence;
//   - `workflow_result { wait }` streams progress notifications (each rendered card
//     relayed verbatim in `_meta`) then returns the final result, and a card that
//     fails progress validation is dropped;
//   - `workflow_guide` content is relayed byte-for-byte (byte-parity);
//   - a public route rejects a client-supplied test-driver selection;
//   - the family mounts whole and validated, and a rejected mount is atomic.

import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Implementation } from "@modelcontextprotocol/sdk/types.js";
import { assertOutcome, sha256, evidenceOutcome, type Outcome } from "@afw/mcp-kit";
import type { SupervisorHandlerRequest, SupervisorMcpHandler } from "@afw/schemas";
import { createAfwServer, AfwServer, type ControlChannelContext } from "../src/index.ts";
import {
  fakeRegistration,
  recordingCreation,
  validProgressCard,
  WORKFLOW_GUIDE_TEXT,
  FAKE_RUN_ID,
  FAKE_CHILD_RUN_ID,
  FAKE_RUN_CAPABILITY,
  suiteDir,
} from "./fixtures.ts";

// The default-budget sweep: a test or hook whose slowest plain duration (three runs on Windows, one on WSL2)
// was 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit
// budget of at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

const toClose: Array<{ close(): Promise<void> }> = [];

// Hook budget: it closes every client and server the test opened; the file's setup and hooks together took at most 4 ms plain on Windows and 2 ms on WSL2.
afterEach(async () => {
  while (toClose.length > 0) {
    try {
      await toClose.pop()?.close();
    } catch {
      // ignore teardown errors
    }
  }
}, BUDGET_30_S);

/** Connect a client to an app over a linked in-memory transport pair. */
async function connect(
  app: AfwServer,
  context: ControlChannelContext = {},
  clientInfo: Implementation = { name: "afw-test-host", version: "1.0.0" },
): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = await app.connect(serverTransport, context);
  toClose.push({ close: () => server.close() });
  const client = new Client(clientInfo);
  toClose.push({ close: () => client.close() });
  await client.connect(clientTransport);
  return client;
}

/** Received progress params carry an `_meta` with the run id and verbatim card. */
interface ReceivedProgress {
  progress?: number;
  _meta?: { "afw/runId"?: string; "afw/card"?: unknown };
}

async function callOutcome(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
  onprogress?: (p: ReceivedProgress) => void,
): Promise<{ outcome: unknown; isError: boolean }> {
  const result = await client.callTool(
    { name, arguments: args },
    undefined,
    onprogress ? { onprogress: (p) => onprogress(p as unknown as ReceivedProgress) } : undefined,
  );
  return { outcome: result.structuredContent, isError: result.isError === true };
}

function errorCode(outcome: unknown): string {
  return (outcome as { error?: { code?: string } }).error?.code ?? "";
}

function mountedApp(): {
  app: AfwServer;
  reg: ReturnType<typeof fakeRegistration>;
} {
  const reg = fakeRegistration();
  const app = createAfwServer({ headerRecordPath: join(suiteDir(), "header.json") });
  app.mountPoint().mount(reg.registration);
  return { app, reg };
}

describe("the five-tool workflow family mounts and lists", () => {
  test("tools/list shows the five workflow tools plus the three proof tools", async () => {
    const { app } = mountedApp();
    const client = await connect(app);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "proof_catalog",
      "proof_fail",
      "proof_ping",
      "workflow_guide",
      "workflow_result",
      "workflow_run",
      "workflow_status",
      "workflow_stop",
    ]);
    // The child-creation handler shares the `workflow_run` name, so it adds no
    // sixth workflow tool.
    expect(tools.filter((t) => t.name === "workflow_run")).toHaveLength(1);
  });

  test("the instructions describe all five workflow handlers", async () => {
    const { app } = mountedApp();
    const client = await connect(app);
    const instructions = client.getInstructions() ?? "";
    for (const name of ["workflow_run", "workflow_status", "workflow_result", "workflow_stop", "workflow_guide"]) {
      expect(instructions).toContain(name);
    }
  });

  test("workflow_run advertises the top-level schema by default and the child schema on a child connection", async () => {
    const { app } = mountedApp();
    // Default (no creation authority): the top-level schema (no parentRunId).
    const anonymous = await connect(app);
    const anonTools = await anonymous.listTools();
    const topRun = anonTools.tools.find((t) => t.name === "workflow_run");
    expect(topRun?.inputSchema.required).toEqual(["playbook"]);

    // A child-creation connection sees the distinct child schema (parentRunId).
    const { creation } = recordingCreation("child");
    const childClient = await connect(app, { creation });
    const childTools = await childClient.listTools();
    const childRun = childTools.tools.find((t) => t.name === "workflow_run");
    expect(childRun?.inputSchema.required).toEqual(["playbook", "parentRunId"]);
  });
});

describe("two-name run creation routes by authenticated creation authority", () => {
  test("a credential-less workflow_run is refused fail-closed (never a fresh top-level caller)", async () => {
    const { app, reg } = mountedApp();
    const client = await connect(app); // no creation authority
    const { outcome, isError } = await callOutcome(client, "workflow_run", { playbook: "proof/x" });
    expect(isError).toBe(true);
    assertOutcome(outcome);
    expect(errorCode(outcome)).toBe("afw_unauthorized");
    // Neither creation handler was invoked.
    expect(reg.calls).toHaveLength(0);
    expect(reg.receivedCreations).toHaveLength(0);
  });

  test("a top-level creation authority routes to the top-level handler and delivers the capability privately", async () => {
    const { app, reg } = mountedApp();
    const { creation, handoffs } = recordingCreation("top-level");
    const client = await connect(app, { creation });
    const { outcome, isError } = await callOutcome(client, "workflow_run", { playbook: "proof/x" });
    expect(isError).toBe(false);
    assertOutcome(outcome);
    expect((outcome as unknown as { value: { runId: string } }).value.runId).toBe(FAKE_RUN_ID);
    // Only the run id reaches model-visible content; the capability does not.
    expect(JSON.stringify(outcome)).not.toContain(FAKE_RUN_CAPABILITY);
    // The capability was delivered on the private reply.
    expect(handoffs).toEqual([{ runId: FAKE_RUN_ID, runCapability: FAKE_RUN_CAPABILITY }]);
    expect(reg.calls).toContain("workflow_run:top-level");
    expect(reg.receivedCreations).toEqual(["top-level"]);
  });

  test("a child creation authority routes to the distinct child handler", async () => {
    const { app, reg } = mountedApp();
    const { creation, handoffs } = recordingCreation("child");
    const client = await connect(app, { creation });
    const { outcome, isError } = await callOutcome(client, "workflow_run", {
      playbook: "proof/x",
      parentRunId: "run-parent-1",
    });
    expect(isError).toBe(false);
    assertOutcome(outcome);
    expect((outcome as unknown as { value: { runId: string } }).value.runId).toBe(FAKE_CHILD_RUN_ID);
    expect(handoffs).toEqual([{ runId: FAKE_CHILD_RUN_ID, runCapability: FAKE_RUN_CAPABILITY }]);
    // The DISTINCT child handler ran; the top-level handler did not.
    expect(reg.calls).toContain("child_run:child");
    expect(reg.calls).not.toContain("workflow_run:top-level");
  });
});

describe("run-scoped tools require the connection's scoped caller evidence", () => {
  for (const [tool, args] of [
    ["workflow_status", { runId: "run-x" }],
    ["workflow_result", { runId: "run-x" }],
    ["workflow_stop", { runId: "run-x" }],
  ] as const) {
    test(`${tool} refuses a credential-less call and succeeds with caller evidence`, async () => {
      const { app } = mountedApp();
      // Anonymous: the real handler refuses fail-closed.
      const anon = await connect(app);
      const refused = await callOutcome(anon, tool, args);
      expect(refused.isError).toBe(true);
      assertOutcome(refused.outcome);
      expect(errorCode(refused.outcome)).toBe("afw_unauthorized");

      // With scoped caller evidence: the call succeeds.
      const authed = await connect(app, { callerEvidence: "run-cap-abc" });
      const ok = await callOutcome(authed, tool, args);
      expect(ok.isError).toBe(false);
      assertOutcome(ok.outcome);
      expect((ok.outcome as unknown as { value: { runId: string } }).value.runId).toBe("run-x");
    });
  }
});

describe("workflow_result { wait } streams progress then returns the final result", () => {
  test("a waiting client receives each emitted card verbatim, then the result", async () => {
    const { app } = mountedApp();
    const client = await connect(app, { callerEvidence: "run-cap-abc" });
    const received: ReceivedProgress[] = [];
    const { outcome, isError } = await callOutcome(
      client,
      "workflow_result",
      { runId: "run-x", wait: true },
      (p) => received.push(p),
    );
    expect(isError).toBe(false);
    assertOutcome(outcome);
    expect((outcome as unknown as { value: { result: string } }).value.result).toBe("done");
    // Two progress notifications, in order, each carrying the run id and the exact
    // rendered card.
    expect(received).toHaveLength(2);
    expect(received.map((r) => r.progress)).toEqual([1, 2]);
    for (const note of received) {
      expect(note._meta?.["afw/runId"]).toBe("run-x");
      expect(note._meta?.["afw/card"]).toEqual(validProgressCard("run-x"));
    }
  });

  test("without wait, no progress is emitted but the result still returns", async () => {
    const { app } = mountedApp();
    const client = await connect(app, { callerEvidence: "run-cap-abc" });
    const received: ReceivedProgress[] = [];
    const { outcome, isError } = await callOutcome(
      client,
      "workflow_result",
      { runId: "run-x", wait: false },
      (p) => received.push(p),
    );
    expect(isError).toBe(false);
    assertOutcome(outcome);
    expect(received).toHaveLength(0);
  });

  test("a card that fails progress validation is dropped; the valid card and result still arrive", async () => {
    const reg = fakeRegistration();
    // Override the result handler to emit one valid card, then two invalid ones.
    (reg.registration.handlers.workflow_result as unknown as { invoke: SupervisorMcpHandler["invoke"] }).invoke =
      async (request: SupervisorHandlerRequest) => {
        if (!request.callerEvidence) {
          throw new Error("unexpected missing evidence in test");
        }
        request.onProgress?.({ runId: "run-x", card: validProgressCard("run-x") });
        // Missing required fields: not a valid ProgressCard.
        request.onProgress?.({ runId: "run-x", card: { runId: "run-x" } as unknown as never });
        // Empty run id: rejected by the sink guard.
        request.onProgress?.({ runId: "", card: validProgressCard("run-x") });
        return {
          outcome: evidenceOutcome({
            evidenceLevel: "verified",
            value: { runId: "run-x", result: "done" },
            hashes: [sha256("result:run-x")],
          }),
        };
      };
    const app = createAfwServer({ headerRecordPath: join(suiteDir(), "header.json") });
    app.mount(reg.registration);
    const client = await connect(app, { callerEvidence: "run-cap-abc" });
    const received: ReceivedProgress[] = [];
    const { outcome, isError } = await callOutcome(
      client,
      "workflow_result",
      { runId: "run-x", wait: true },
      (p) => received.push(p),
    );
    expect(isError).toBe(false);
    assertOutcome(outcome);
    // Only the single valid card was relayed.
    expect(received).toHaveLength(1);
    expect(received[0]?._meta?.["afw/card"]).toEqual(validProgressCard("run-x"));
  });
});

describe("workflow_guide relays the guidance byte-for-byte", () => {
  test("the client receives the exact guide bytes and a matching digest (byte-parity)", async () => {
    const { app } = mountedApp();
    const client = await connect(app);
    const { outcome, isError } = await callOutcome(client, "workflow_guide", {});
    expect(isError).toBe(false);
    assertOutcome(outcome);
    const ev = outcome as unknown as { value: { guide: string }; hashes: { value: string }[] };
    expect(ev.value.guide).toBe(WORKFLOW_GUIDE_TEXT);
    // The digest the handler bound travels unchanged, so a consumer can confirm the
    // guidance byte-for-byte against the other resolution paths.
    expect(ev.hashes[0]?.value).toBe(sha256(WORKFLOW_GUIDE_TEXT).value);
  });
});

describe("a public workflow route rejects a client-supplied test driver", () => {
  test("workflow_run naming a reserved test driver/harness/model is rejected with valid creation authority", async () => {
    const { app, reg } = mountedApp();
    const { creation } = recordingCreation("top-level");
    const client = await connect(app, { creation });
    for (const args of [
      { playbook: "proof/x", harness: "fake" },
      { playbook: "proof/x", model: "fake:echo" },
      { playbook: "proof/x", harness: "FAKE" }, // case-insensitive
      { playbook: "proof/x", model: "test:double" }, // reserved prefix
    ]) {
      const { outcome, isError } = await callOutcome(client, "workflow_run", args);
      expect(isError).toBe(true);
      assertOutcome(outcome);
      expect(errorCode(outcome)).toBe("afw_test_driver_forbidden");
    }
    // The handler was never invoked for any forbidden request.
    expect(reg.calls).toHaveLength(0);
  });

  test("a legitimate production harness/model is not a false positive", async () => {
    const { app } = mountedApp();
    const { creation } = recordingCreation("top-level");
    const client = await connect(app, { creation });
    const { outcome, isError } = await callOutcome(client, "workflow_run", {
      playbook: "proof/x",
      harness: "claude-code",
      model: "claude-code:opus",
    });
    expect(isError).toBe(false);
    assertOutcome(outcome);
    expect((outcome as unknown as { value: { runId: string } }).value.runId).toBe(FAKE_RUN_ID);
  });

  test("the test-driver guard also applies on the child-creation route", async () => {
    const { app } = mountedApp();
    const { creation } = recordingCreation("child");
    const client = await connect(app, { creation });
    const { outcome, isError } = await callOutcome(client, "workflow_run", {
      playbook: "proof/x",
      parentRunId: "run-parent-1",
      harness: "fake",
    });
    expect(isError).toBe(true);
    assertOutcome(outcome);
    expect(errorCode(outcome)).toBe("afw_test_driver_forbidden");
  });
});

describe("arguments are validated against the routed handler's advertised schema", () => {
  test("a run-scoped tool with invalid arguments is rejected before dispatch", async () => {
    const { app } = mountedApp();
    const client = await connect(app, { callerEvidence: "run-cap-abc" });
    const { outcome, isError } = await callOutcome(client, "workflow_status", {}); // missing runId
    expect(isError).toBe(true);
    assertOutcome(outcome);
    expect(errorCode(outcome)).toBe("afw_invalid_arguments");
  });

  test("workflow_run with authority but invalid arguments is rejected against the routed schema", async () => {
    const { app } = mountedApp();
    const { creation } = recordingCreation("top-level");
    const client = await connect(app, { creation });
    const { outcome, isError } = await callOutcome(client, "workflow_run", {}); // missing playbook
    expect(isError).toBe(true);
    assertOutcome(outcome);
    expect(errorCode(outcome)).toBe("afw_invalid_arguments");
  });
});

describe("the family mounts whole and a rejected mount is atomic", () => {
  test("an incomplete family is rejected and leaves only the proof tools", async () => {
    const reg = fakeRegistration();
    const broken = {
      handlers: { ...reg.registration.handlers },
      childRunCreation: reg.registration.childRunCreation,
    };
    delete (broken.handlers as Record<string, unknown>).workflow_status;
    const app = createAfwServer({ headerRecordPath: join(suiteDir(), "header.json") });
    expect(() => app.mount(broken as unknown as typeof reg.registration)).toThrow();
    expect(app.hasHandler("workflow_run")).toBe(false);
    const client = await connect(app);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["proof_catalog", "proof_fail", "proof_ping"]);
  });

  test("the child-creation handler must be distinct from the top-level handler", () => {
    const reg = fakeRegistration();
    (reg.registration.childRunCreation as unknown as { invoke: SupervisorMcpHandler["invoke"] }).invoke =
      reg.registration.handlers.workflow_run.invoke;
    const app = createAfwServer({ headerRecordPath: join(suiteDir(), "header.json") });
    expect(() => app.mount(reg.registration)).toThrow(/distinct/);
    expect(app.hasHandler("workflow_run")).toBe(false);
  });

  test("a non-portable input schema is rejected by the server's portability lint, atomically", () => {
    const reg = fakeRegistration();
    // `oneOf` compiles for the author validator but is not in the portable dialect,
    // so the server's own lint rejects it.
    (reg.registration.handlers.workflow_stop as unknown as { inputSchema: unknown }).inputSchema = {
      type: "object",
      properties: { runId: { type: "string", minLength: 1 } },
      required: ["runId"],
      additionalProperties: false,
      oneOf: [{ required: ["runId"] }],
    };
    const app = createAfwServer({ headerRecordPath: join(suiteDir(), "header.json") });
    expect(() => app.mount(reg.registration)).toThrow(/portable/);
    expect(app.hasHandler("workflow_stop")).toBe(false);
  });

  test("mounting after connect is rejected", async () => {
    const reg = fakeRegistration();
    const app = createAfwServer({ headerRecordPath: join(suiteDir(), "header.json") });
    await connect(app); // connects without a mount
    expect(() => app.mount(reg.registration)).toThrow(/before the server is connected/);
  });
});

describe("a mounted handler's invalid outcome or exception becomes a value-free internal failure", () => {
  test("a blank-remediation failure is converted to an internal failure envelope", async () => {
    const reg = fakeRegistration();
    (reg.registration.handlers.workflow_status as unknown as { invoke: SupervisorMcpHandler["invoke"] }).invoke =
      async () => ({
        outcome: {
          kind: "failure",
          error: { code: "x", message: "y", remediation: "   ", retriable: false },
        } as unknown as Outcome,
      });
    const app = createAfwServer({ headerRecordPath: join(suiteDir(), "header.json") });
    app.mount(reg.registration);
    const client = await connect(app, { callerEvidence: "run-cap-abc" });
    const { outcome, isError } = await callOutcome(client, "workflow_status", { runId: "run-x" });
    expect(isError).toBe(true);
    assertOutcome(outcome);
    expect(errorCode(outcome)).toBe("afw_handler_internal_error");
  });

  test("a throwing handler is caught and converted, not leaked as a protocol error", async () => {
    const reg = fakeRegistration();
    (reg.registration.handlers.workflow_status as unknown as { invoke: SupervisorMcpHandler["invoke"] }).invoke =
      async () => {
        throw new Error("boom with a secret-looking detail");
      };
    const app = createAfwServer({ headerRecordPath: join(suiteDir(), "header.json") });
    app.mount(reg.registration);
    const client = await connect(app, { callerEvidence: "run-cap-abc" });
    const { outcome, isError } = await callOutcome(client, "workflow_status", { runId: "run-x" });
    expect(isError).toBe(true);
    assertOutcome(outcome);
    expect(errorCode(outcome)).toBe("afw_handler_internal_error");
    expect(JSON.stringify(outcome)).not.toContain("boom with a secret-looking detail");
  });
});
