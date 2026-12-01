// A SEPARATE-process workflow daemon for the offline cross-process detachment proof
// (spec 8.1/8.4). It composes the REAL daemon (supervisor + IPC server + MCP family)
// on the REAL OS-local transport (a named pipe / unix socket), registers a host
// integration, and holds each dispatch open so a run stays live after the creating
// process has exited. The LISTENER chooses the endpoint address and publishes it to a
// file, so the discovery address is the real endpoint. The process then stays alive on
// the listening server until the driving test kills it.

import { writeFileSync } from "node:fs";
import { RecordingGitRunner } from "./support/git-runner.ts";
import { fakeTemplate } from "../src/capability.ts";
import {
  createOsLocalTransport,
  createWorkflowDaemon,
  workspaceWriteGrant,
  type AgentDriver,
  type CancelResult,
  type DispatchRequest,
  type DriverContext,
  type Settlement,
} from "../src/index.ts";

/** A recording driver that holds every dispatch open (the run stays live, never settles). */
class HoldingDriver implements AgentDriver {
  readonly version = "1.0.0";
  readonly launch = "in-process" as const;
  constructor(readonly id = "record") {}
  async capability(ctx: DriverContext): Promise<ReturnType<typeof fakeTemplate>> {
    return fakeTemplate(ctx.hostOS, ctx.model);
  }
  dispatch(_req: DispatchRequest): Promise<Settlement> {
    return new Promise<Settlement>(() => { /* held forever; the run outlives its creator */ });
  }
  async cancel(opId: string): Promise<CancelResult> {
    return { opId, cancelled: "best-effort" };
  }
}

async function main(): Promise<void> {
  const [workRoot, addressFile, explicitAddress] = process.argv.slice(2);
  if (!workRoot || !addressFile) throw new Error("usage: _os-daemon.ts <workRoot> <addressFile> [explicitAddress]");

  // When an explicit address is supplied, the registry records it as the discovery
  // endpoint, so a client can resolve a run's control endpoint and dial it.
  const transport = createOsLocalTransport(explicitAddress ? { address: explicitAddress } : {});
  const daemon = await createWorkflowDaemon({
    workRoot,
    projectPolicy: workspaceWriteGrant(),
    includeProductionDrivers: false,
    drivers: { record: new HoldingDriver() },
    defaultDriverId: "record",
    gitRunner: new RecordingGitRunner("c".repeat(40)),
    hostOS: process.platform === "win32" ? "windows" : "linux",
    hostIntegrations: { "proof-host": workspaceWriteGrant() },
    ...(explicitAddress ? { controlAddress: explicitAddress } : {}),
    serverTransport: transport,
  });

  // Publish the LISTENER's real address (written last, so a reader that sees the file
  // knows the server is listening).
  writeFileSync(addressFile, daemon.endpoint.address, "utf8");
  // The listening server keeps the event loop alive; the driving test kills us.
}

void main();
