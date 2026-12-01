// A SEPARATE-process workflow daemon for the offline cross-process detachment proof
// (spec 8.1/8.4). It composes the REAL daemon (supervisor + IPC server + MCP family)
// on the REAL OS-local transport (a named pipe / unix socket), registers a host
// integration, and holds each dispatch open so a run stays live after the creating
// process has exited. The LISTENER chooses the endpoint address and publishes it to a
// file, so the discovery address is the real endpoint. The process then stays alive on
// the listening server until the driving test kills it.

import { timingSafeEqual } from "node:crypto";
import { main as afw } from "../../cli/src/cli.ts";
import { inheritedPrivateControl } from "../../../scripts/private-control.ts";
import { RecordingGitRunner } from "./support/git-runner.ts";
import { fakeTemplate } from "../src/capability.ts";
import {
  digestToken,
  workspaceWriteGrant,
  type AgentDriver,
  type CancelResult,
  type DispatchRequest,
  type DriverContext,
  type Settlement,
} from "../src/index.ts";

/** A recording driver that holds every dispatch open (the run stays live, never settles). */
export class HoldingDriver implements AgentDriver {
  readonly version = "1.0.0";
  readonly launch = "in-process" as const;
  private readonly pending = new Map<string, (settlement: Settlement) => void>();
  constructor(readonly id = "record") {}
  async capability(ctx: DriverContext): Promise<ReturnType<typeof fakeTemplate>> {
    return fakeTemplate(ctx.hostOS, ctx.model);
  }
  dispatch(req: DispatchRequest): Promise<Settlement> {
    return new Promise<Settlement>((resolve) => { this.pending.set(req.opId, resolve); });
  }
  async cancel(opId: string): Promise<CancelResult> {
    this.pending.get(opId)?.({ opId, outcome: "skipped", usage: {}, sideEffect: "none", outputSource: "text", raw: {} });
    this.pending.delete(opId);
    return { opId, cancelled: "confirmed" };
  }
}

async function main(): Promise<void> {
  const input = await inheritedPrivateControl()?.input();
  if (!input?.hostProof) throw new Error("offline daemon requires private host setup");
  const verifier = Buffer.from(digestToken(input.hostProof), "hex");
  process.exitCode = await afw(["daemon"], {
    projectPolicy: workspaceWriteGrant(),
    includeProductionDrivers: false,
    drivers: { "claude-cli": new HoldingDriver("claude-cli") },
    gitRunner: new RecordingGitRunner("c".repeat(40)),
    hostOS: process.platform === "win32" ? "windows" : "linux",
    hostIntegrations: { "proof-host": workspaceWriteGrant() },
    authenticateHost: (_peer, proof) => timingSafeEqual(verifier, Buffer.from(digestToken(proof), "hex"))
      ? { reference: "proof-host", expiresAt: Date.now() + 60_000 }
      : undefined,
  });
}

if (import.meta.main) await main();
