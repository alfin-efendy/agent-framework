// The isolated production service process of the detached-client proof (spec 8.4).
//
// It starts the REAL `afw daemon` through the trusted `main(argv, serviceOptions)`
// seam — the same entry the `afw` executable runs — so the composition, the OS-local
// transport, the host authority (`afw control-init` + host policy) and the production
// driver set are the shipped ones. The trusted options add only the operator's
// recording drivers and a mount observer (`service.ts`). The process listens until it
// is terminated; it reads no private input and prints nothing secret.

import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";
import { main } from "../../../packages/cli/src/cli.ts";
import { exitFlushed } from "./process.ts";
import { isolatedServiceOptions, serviceArgv } from "./service.ts";

async function start(): Promise<void> {
  const { workRoot } = resolveWorkRoot();
  const options = await isolatedServiceOptions(workRoot);
  process.exitCode = await main(serviceArgv(workRoot), options);
}

if (import.meta.main) {
  start().catch((error: unknown) => {
    process.stderr.write(`detached-proof service failed: ${error instanceof Error ? error.message : String(error)}\n`);
    exitFlushed(1);
  });
}
