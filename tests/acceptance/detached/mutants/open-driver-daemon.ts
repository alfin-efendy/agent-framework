// A DELIBERATELY REGRESSED service — used ONLY by the detached self-test to prove the
// test-driver negative control fails when the public driver allow-list is removed. It is
// the isolated service with the production driver set (and with it the public allow-list)
// switched off and a `fake` recording driver registered, so a client-selected test driver
// is served. Never wired into a leg or a gate.

import * as path from "node:path";
import { resolveWorkRoot } from "../../../../scripts/env-bootstrap.ts";
import { main } from "../../../../packages/cli/src/cli.ts";
import { CLIENT_TEST_DRIVER } from "../artifact.ts";
import { exitFlushed } from "../process.ts";
import { DISPATCH_EVENTS_FILE, HoldingRecordingDriver, isolatedServiceOptions, OPERATOR_DIR, serviceArgv } from "../service.ts";

async function start(): Promise<void> {
  const { workRoot } = resolveWorkRoot();
  const options = await isolatedServiceOptions(workRoot);
  const events = path.join(workRoot, OPERATOR_DIR, DISPATCH_EVENTS_FILE);
  process.exitCode = await main(serviceArgv(workRoot), {
    ...options,
    // THE REGRESSION: no production set, so no public allow-list; the test driver is selectable.
    includeProductionDrivers: false,
    drivers: { ...options.drivers, [CLIENT_TEST_DRIVER]: new HoldingRecordingDriver(CLIENT_TEST_DRIVER, events) },
  });
}

if (import.meta.main) {
  start().catch((error: unknown) => {
    process.stderr.write(`regressed service failed: ${error instanceof Error ? error.message : String(error)}\n`);
    exitFlushed(1);
  });
}
