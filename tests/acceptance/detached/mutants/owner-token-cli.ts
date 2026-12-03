// A DELIBERATELY REGRESSED `afw` entry — used ONLY by the detached self-test to prove the
// CLI's negative controls fail when their guard is removed. It composes the same IPC
// client the shipped entry does, but restores the removed Phase-0 owner-token recovery:
// a run it holds no transferred capability for is served with the bearer read, by run
// id, from `runs/<id>/control/owner.token`. Never wired into a leg or a gate.

import { readFileSync } from "node:fs";
import * as path from "node:path";
import { Cli, OsControlDialer } from "@afw/cli";
import { createOsLocalTransport, readOnlyGrant, RealGitRunner, RunRegistry } from "@afw/workflow";
import { bootstrapEnv } from "../../../../scripts/env-bootstrap.ts";
import { readDaemonAddress } from "../../../../scripts/daemon-address.ts";
import { inheritedPrivateControl, type PrivateControlInput } from "../../../../scripts/private-control.ts";
import { exitFlushed } from "../process.ts";

async function start(): Promise<number> {
  const env = bootstrapEnv();
  const pipe = inheritedPrivateControl();
  const input: PrivateControlInput = pipe ? await pipe.input() : {};
  const recovered = (runId: string): string | undefined => {
    try { return readFileSync(path.join(env.workRoot, "runs", runId, "control", "owner.token"), "utf8").trim() || undefined; }
    catch { return undefined; }
  };
  const transport = createOsLocalTransport();
  const registry = new RunRegistry(env.workRoot);
  const cli = new Cli({
    workRoot: env.workRoot,
    projectPolicy: readOnlyGrant(),
    drivers: {},
    gitRunner: new RealGitRunner(),
    dialer: new OsControlDialer({
      transport, registry, creationAddress: () => readDaemonAddress(env.workRoot), requirePrivateDescriptor: true,
      ...(input.hostProof ? { hostProof: input.hostProof } : {}),
      ...(pipe ? { privateDescriptor: (pair) => pipe.deliver(pair), verifyPrivateDescriptor: () => pipe.available() } : {}),
    }),
    // THE REGRESSION: fall back to the legacy owner token found by run id.
    capabilityProvider: (runId) => (input.runId === runId ? input.runCapability : undefined) ?? recovered(runId),
  });
  try { return (await cli.exec(process.argv.slice(2))).code; }
  finally { await transport.close(); }
}

// The negative controls read its refusal code from stderr once it ended: flush, then exit.
if (import.meta.main) exitFlushed(await start());
