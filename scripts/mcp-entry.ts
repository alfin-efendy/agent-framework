#!/usr/bin/env bun
// Composition for the shipped MCP install roots. The server package depends
// only on the registration contract and the daemon owns workflow execution.
import { createAfwServer, type ControlChannelContext } from "../servers/afw/src/app.ts";
import { connectStdio, optionsFromEnv } from "../servers/afw/src/server.ts";
import { RunRegistry } from "../packages/workflow/src/contracts/run-registry.ts";
import { createIpcWorkflowMcpFamily } from "../packages/workflow/src/ipc/mcp-forward.ts";
import { createOsLocalTransport } from "../packages/workflow/src/ipc/os-local.ts";
import { readDaemonAddress } from "./daemon-address.ts";
import { resolveWorkRoot } from "./env-bootstrap.ts";
import { inheritedPrivateControl, type PrivateControlInput } from "./private-control.ts";

async function start(): Promise<void> {
  const app = createAfwServer({ ...optionsFromEnv(), exposeChildCreation: true });
  const pipe = inheritedPrivateControl();
  const input: PrivateControlInput = pipe ? await pipe.input() : {};
  const transport = createOsLocalTransport();
  const hostProof = input.childCredential ? undefined : input.hostProof;
  const connections = hostProof ? { hostProof } : {};
  const capabilities = new Map<string, string>();
  const context: ControlChannelContext = pipe?.available() && (hostProof || input.childCredential) ? {
    creation: {
      scope: input.childCredential ? "child" : "top-level",
      delegated: true,
      privateReply: {
        async deliver(pair) {
          await pipe.deliver(pair);
          capabilities.set(pair.runId, pair.runCapability);
        },
      },
    },
  } : {};
  app.mountPoint().mount(createIpcWorkflowMcpFamily({
    ...(input.childCredential ? { childCredential: input.childCredential } : {}),
    capability: (runId) => capabilities.get(runId) ?? (runId === input.runId ? input.runCapability : undefined),
    connectCreate: (deliver) => transport.connect({ address: readDaemonAddress(resolveWorkRoot().workRoot) }, {
      ...connections, privateDescriptor: deliver, verifyPrivateDescriptor: () => pipe?.available() === true,
    }),
    async connectRun(runId) {
      const entry = await new RunRegistry(resolveWorkRoot().workRoot).get(runId);
      if (!entry) throw new Error("run discovery unavailable");
      return transport.connect({ address: entry.controlAddress }, connections);
    },
  }));
  await connectStdio(app, context);
}

if (import.meta.main) {
  start().catch(() => {
    process.stderr.write("afw-server: the installed MCP process could not start\n");
    process.exit(1);
  });
}
