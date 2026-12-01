// The creator sends capability pairs only across its inherited private pipe.
import { IPC_PROTOCOL } from "@afw/schemas";
import { inheritedPrivateControl } from "../../../scripts/private-control.ts";
import { createOsLocalTransport } from "../src/index.ts";

const address = process.argv[2];
const pipe = inheritedPrivateControl();
const input = await pipe?.input();
if (!address || !pipe || !input?.hostProof) throw new Error("offline creation needs private control");
const transport = createOsLocalTransport();
const client = await transport.connect({ address }, {
  hostProof: input.hostProof,
  privateDescriptor: (pair) => pipe.deliver(pair),
  verifyPrivateDescriptor: () => pipe.available(),
});
try {
  for (const id of ["first", "second"]) {
    const reply = await client.request({
      protocol: IPC_PROTOCOL, id, op: "run",
      params: { script: "async function run(){ return await agent('p'); }", scriptId: "os-proof" },
    }, {});
    if (!reply.ok) throw new Error("offline creation refused: " + reply.error.code);
  }
} finally {
  await transport.close();
}
