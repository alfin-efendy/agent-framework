import { createHash, randomUUID } from "node:crypto";
import { evidenceOutcome, failureOutcome, type JsonValue } from "@afw/mcp-kit";
import { IPC_PROTOCOL, type SupervisorMcpRegistration } from "@afw/schemas";
import type { IpcClientTransport, RunHandoff } from "../contracts/ipc.ts";
import { createForwardedWorkflowMcpFamily } from "../supervisor/mcp-handlers.ts";

interface ForwardOptions {
  readonly connectCreate: (deliver: (pair: RunHandoff) => Promise<void>) => Promise<IpcClientTransport>;
  readonly connectRun: (runId: string) => Promise<IpcClientTransport>;
  readonly capability: (runId: string) => string | undefined;
  readonly childCredential?: string;
}

/** Forward the installed MCP surface through the daemon's ordinary IPC receiver. */
export function createIpcWorkflowMcpFamily(options: ForwardOptions): SupervisorMcpRegistration {
  return createForwardedWorkflowMcpFamily(async (op, request) => {
    const params = request.args as Record<string, unknown>;
    const creating = op === "run" || op === "create-child";
    const runId = typeof params.runId === "string" ? params.runId : "";
    const creation = request.creation;
    const childCredential = op === "create-child" ? options.childCredential : undefined;
    const runCapability = creating ? undefined : options.capability(runId);
    const fail = (code: string) => ({ outcome: failureOutcome({
      code, message: code, remediation: "use the verified private control channel and an available afw daemon",
      retriable: false,
    }) });
    if ((creating && !creation?.delegated) || (op === "create-child" && !childCredential) ||
        (!creating && !runCapability)) return fail("unauthorized");

    let client: IpcClientTransport | undefined;
    try {
      client = creating
        ? await options.connectCreate((pair) => creation!.privateReply.deliver(pair))
        : await options.connectRun(runId);
      const reply = await client.request({ protocol: IPC_PROTOCOL, id: randomUUID(), op, params }, {
        ...(runCapability ? { runCapability } : {}),
        ...(childCredential ? { childCredential } : {}),
      }, (note) => request.onProgress?.({ runId, card: note.card }));
      if (!reply.ok) return { outcome: failureOutcome(reply.error) };
      return { outcome: evidenceOutcome({
        evidenceLevel: creating ? "unverified" : "verified",
        value: reply.result as JsonValue,
        hashes: [{ algo: "sha-256", value: createHash("sha256").update(JSON.stringify(reply.result)).digest("hex") }],
      }) };
    } catch {
      return fail("daemon-unavailable");
    } finally {
      await client?.close();
    }
  });
}
