// The CREATOR process for the offline cross-process detachment proof (spec 8.1/8.4).
//
// It dials the detached daemon over the REAL OS-local transport, attests the host at
// the connection (so the receiver derives the ceiling from the connection-bound
// session, never a wire string), creates TWO held runs, captures each minted capability
// on its PRIVATE descriptor (never from a reply body), writes the transferred authority
// out of band to a file, and EXITS. The runs keep running in the daemon with no client
// attached — a second process then drives them using only the transferred capability.

import { writeFileSync } from "node:fs";
import { IPC_PROTOCOL } from "@afw/schemas";
import {
  createOsLocalTransport,
  type IpcRequest,
  type RunHandoff,
} from "../src/index.ts";

const SCRIPT = "async function run(){ return await agent('p'); }";

function runRequest(id: string): IpcRequest {
  return {
    protocol: IPC_PROTOCOL, id, op: "run",
    params: { script: SCRIPT, scriptId: "os-proof", driverId: "record", args: null },
  } as IpcRequest;
}

async function main(): Promise<void> {
  const [address, outFile] = process.argv.slice(2);
  if (!address || !outFile) throw new Error("usage: _os-creator.ts <address> <outFile>");

  const handoffs = new Map<string, string>();
  const transport = createOsLocalTransport();
  const client = await transport.connect(
    { address },
    { hostEvidence: "proof-host", privateDescriptor: async (pair: RunHandoff) => { handoffs.set(pair.runId, pair.runCapability); } },
  );
  await client.connect();

  const created: Array<{ runId: string; capability: string }> = [];
  for (const id of ["c-a", "c-b"]) {
    const reply = await client.request(runRequest(id), {});
    if (!reply.ok) throw new Error(`creation ${id} refused: ${reply.error?.code}`);
    const runId = (reply.result as { runId: string }).runId;
    // The capability arrived on the PRIVATE descriptor before the reply resolved.
    const capability = handoffs.get(runId);
    if (!capability) throw new Error(`creation ${id} delivered no capability`);
    created.push({ runId, capability });
  }

  writeFileSync(outFile, JSON.stringify({ a: created[0], b: created[1] }), "utf8");
  await client.close();
  await transport.close();
  process.exit(0);
}

void main();
