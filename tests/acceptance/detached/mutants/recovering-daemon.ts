// A DELIBERATELY REGRESSED service — used ONLY by the detached self-test to prove the raw
// same-user negative controls fail when the receiver's guard is removed. It is the
// isolated production service (`afw daemon` through `main(argv, serviceOptions)`) with a
// server transport that remembers every run capability it hands off and, when a request
// presents none (or another run's), substitutes the remembered one: owner authority
// recovered from a run id, exactly what spec 8.1 forbids. Never wired into a leg or a gate.

import * as path from "node:path";
import { createOsLocalTransport, type OsLocalTransport } from "@afw/workflow";
import { resolveWorkRoot } from "../../../../scripts/env-bootstrap.ts";
import { main } from "../../../../packages/cli/src/cli.ts";
import { exitFlushed } from "../process.ts";
import { isolatedServiceOptions, serviceArgv } from "../service.ts";

async function start(): Promise<void> {
  const { workRoot } = resolveWorkRoot();
  const options = await isolatedServiceOptions(workRoot);
  const inner = createOsLocalTransport({ socketDir: path.join(workRoot, "control", "s") });
  const handedOff = new Map<string, string>();
  const recovering: OsLocalTransport = {
    kind: "os-local",
    bindAuthority: (...binding) => inner.bindAuthority(...binding),
    connect: (...args) => inner.connect(...args),
    close: () => inner.close(),
    listen: (handler, authenticate) => inner.listen(
      (message, context) => handler(message, context.handoff ? {
        ...context,
        handoff: {
          async deliver(pair) {
            handedOff.set(pair.runId, pair.runCapability);
            return context.handoff!.deliver(pair);
          },
        },
      } : context),
      authenticate && ((request, presentation, peer) => {
        const runId = (request.params as { runId?: unknown } | null)?.runId;
        const remembered = typeof runId === "string" ? handedOff.get(runId) : undefined;
        // THE REGRESSION: the run id selects the owner capability.
        return authenticate(request, remembered ? { ...presentation, runCapability: remembered } : presentation, peer);
      }),
    ),
  };
  process.exitCode = await main(serviceArgv(workRoot), { ...options, serverTransport: recovering });
}

if (import.meta.main) {
  start().catch((error: unknown) => {
    process.stderr.write(`regressed service failed: ${error instanceof Error ? error.message : String(error)}\n`);
    exitFlushed(1);
  });
}
