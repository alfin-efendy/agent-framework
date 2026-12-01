import { FakeDriver } from "../src/drivers/fake.ts";
import { RecordingGitRunner } from "./support/git-runner.ts";
import { writeFileSync } from "node:fs";
import * as path from "node:path";
import { Supervisor, mintRunCapability } from "../src/index.ts";
import { loadCheckedBlob, workspaceWriteGrant, writtenResponse } from "./helpers.ts";

const [workRoot, runId, when, marker] = process.argv.slice(2);
if (!workRoot || !runId || !marker || (when !== "before-receipt" && when !== "after-receipt")) {
  throw new Error("missing effect crash test arguments");
}
const driver = new FakeDriver({
  counterPath: path.join(workRoot, "origin-dispatches.log"),
  responses: { one: { kind: "value", value: "A" }, two: writtenResponse },
});
const supervisor = new Supervisor({
  workRoot,
  drivers: { fake: driver },
  gitRunner: loadCheckedBlob(new RecordingGitRunner("c".repeat(40))),
  hostOS: process.platform === "win32" ? "windows" : "linux",
});
const grant = workspaceWriteGrant();
// Hand the minted capability off out of band (a file the parent reads), so the
// resumer PRESENTS it; the supervisor never persists or id-recovers the bearer (8.1).
const capability = mintRunCapability(runId);
writeFileSync(path.join(workRoot, runId + ".capability"), capability.token);
const result = await supervisor.run({
  script: "async function run() { return [await agent('one'), await agent('two')]; }",
  scriptId: "effect-crash",
  args: null,
  driverId: "fake",
  callerGrant: grant,
  runId,
  capability,
  faultOnEffect: { callIdentity: "call-1", when, hold: true },
  onFaultHold: () => writeFileSync(marker, when),
}, grant);
throw new Error(`effect crash origin unexpectedly returned ${result.status}`);
