import { FakeDriver } from "../src/drivers/fake.ts";
import { RecordingGitRunner } from "./support/git-runner.ts";
import { TestDoubleBoundary } from "./_boundary-doubles.ts";
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import {
  ControlError,
  Supervisor,
  mintRunCapability,
  workspaceWriteGrant,
} from "../src/index.ts";

const [mode, workRoot, runId, eventPath, script] = process.argv.slice(2);
if (!mode || !workRoot || !runId || !eventPath) {
  throw new Error("missing run lock test arguments");
}

function hold(eventPath: string): void {
  writeFileSync(eventPath, "held");
  const signal = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 15_000;
  while (!existsSync(`${eventPath}.release`)) {
    if (Date.now() >= deadline) throw new Error("run lock test parent did not release child");
    Atomics.wait(signal, 0, 0, 10);
  }
}

const legacyPath = path.join(workRoot, "runs", runId, "run.lock");
if (mode === "legacy-owner" || mode === "legacy-reclaimer") {
  const fd = openSync(mode === "legacy-owner" ? legacyPath : `${legacyPath}.reclaim`, "wx");
  try {
    if (mode === "legacy-owner") {
      writeFileSync(fd, JSON.stringify({ runId, pid: process.pid, at: Date.now() }));
      fsyncSync(fd);
    }
    hold(eventPath);
  } finally {
    closeSync(fd);
  }
} else if (mode === "origin" || mode === "resume") {
  const driver = new FakeDriver({ counterPath: `${eventPath}.dispatches` });
  const supervisor = new Supervisor({
    workRoot,
    drivers: { fake: driver },
    gitRunner: new RecordingGitRunner("c".repeat(40)),
    hostOS: process.platform === "win32" ? "windows" : "linux",
    ...(mode === "resume" && {
      boundaryFactory(grant, worktreePath) {
        hold(eventPath);
        return new TestDoubleBoundary({
          grant,
          worktreePath,
          brokerEndpoint: "127.0.0.1:0",
          workerAccount: "test-worker",
          jobObject: "test-job",
        });
      },
    }),
  });
  const grant = workspaceWriteGrant();
  const capabilityPath = path.join(workRoot, runId + ".capability");
  if (mode === "origin") {
    if (!script) throw new Error("missing origin test script");
    // Hand the minted capability off out of band (a file the parent reads) before
    // holding, so a resumer PRESENTS it; the bearer is never id-recovered (spec 8.1).
    const staged = mintRunCapability(runId);
    writeFileSync(capabilityPath, staged.token);
    await supervisor.run({
      script,
      scriptId: "run-lock",
      args: null,
      driverId: "fake",
      callerGrant: grant,
      runId,
      capability: staged,
      faultHoldAtSettleFlush: 1,
      onFaultHold: () => hold(eventPath),
    }, grant);
    throw new Error("test origin unexpectedly finished");
  }
  const capability = readFileSync(capabilityPath, "utf8").trim();
  if (!capability) throw new Error("missing staged run capability");
  try {
    const result = await supervisor.resume(runId, capability, grant);
    writeFileSync(eventPath, result.status);
  } catch (error) {
    if (!(error instanceof ControlError)) throw error;
    writeFileSync(eventPath, error.envelope.code);
  }
} else {
  throw new Error("unknown run lock test mode");
}
