// The acceptance parent kills this process while the supervisor holds a durable fault point.
import { FakeDriver } from "../../../packages/workflow/src/drivers/fake.ts";
import { writeFileSync } from "node:fs";
import * as path from "node:path";
import { Supervisor, mintRunCapability, workspaceWriteGrant, type DispatchRequest } from "@afw/workflow";
import { HermeticGitRunner } from "../lib/git.ts";
import { commitCheckedArtifact } from "./_g-e-effect.ts";

const [workRoot, runId, stage, checkerPath] = process.argv.slice(2);
if (!workRoot || !runId || !checkerPath ||
    (stage !== "settled" && stage !== "before-receipt" && stage !== "after-receipt")) {
  throw new Error("invalid origin fixture arguments");
}
const git = new HermeticGitRunner(path.join(workRoot, "git-origin"));
const counterPath = path.join(workRoot, "origin.dispatches");
class CheckedDriver extends FakeDriver {
  override async dispatch(request: DispatchRequest) {
    const settled = await super.dispatch(request);
    if (request.callIdentity === "call-0") return settled;
    const evidence = await commitCheckedArtifact(git, request.worktree.path, checkerPath!, path.join(workRoot!, "checker"));
    return { ...settled, sideEffect: "written" as const, ...evidence };
  }
}
const driver = stage === "settled" ? new FakeDriver({ counterPath }) : new CheckedDriver({
  counterPath, responses: { count: { kind: "value", value: { lines: 3 } } },
});
const script = stage === "settled"
  ? "async function run() { return [await agent('one'), await agent('two')]; }"
  : `async function run() {
      const first = await agent('one');
      const count = await agent('count', {schema: {type: 'object', required: ['lines'],
        properties: {lines: {type: 'integer', minimum: 0}}, additionalProperties: false}});
      return [first, count];
    }`;
const grant = workspaceWriteGrant();
const supervisor = new Supervisor({
  workRoot, repoDir: path.join(workRoot, "repo"), drivers: { fake: driver }, gitRunner: git,
  hostOS: process.platform === "win32" ? "windows" : "linux",
});
// Pre-mint the run capability and hand it off out of band (a file the acceptance
// parent controls), modelling the private creation handoff: the bearer is presented
// on resume, never recovered from the run id or persisted by the supervisor (spec 8.1).
const capability = mintRunCapability(runId);
writeFileSync(path.join(workRoot, runId + ".capability"), capability.token);
const result = await supervisor.run({
  script, scriptId: runId, args: null, driverId: "fake", callerGrant: grant, requestedGrant: grant, runId, capability,
  ...(stage === "settled" ? { faultHoldAtSettleFlush: 1 } :
    { faultOnEffect: { callIdentity: "call-1", when: stage, hold: true } }),
  onFaultHold: () => writeFileSync(path.join(workRoot, "origin.held"), JSON.stringify({ stage, runId })),
}, grant);
throw new Error(`origin returned ${result.status} before termination`);
