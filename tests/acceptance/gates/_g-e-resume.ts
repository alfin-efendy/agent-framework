// Each contender authenticates and calls the public resume method in its own process.
import { FakeDriver } from "../../../packages/workflow/src/drivers/fake.ts";
import { TestDoubleBoundary } from "../../../packages/workflow/test/_boundary-doubles.ts";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, fsyncSync, openSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { ControlError, Supervisor, workspaceWriteGrant } from "@afw/workflow";
import { HermeticGitRunner } from "../lib/git.ts";

const [root, runId, role] = process.argv.slice(2);
if (!root || !runId || !role) throw new Error("invalid resumer arguments");
const workRoot = root;
const event = (name: string) => path.join(workRoot, role + "." + name);
const lock = path.join(workRoot, "runs", runId, "run.lock");
const counterPath = event("dispatches");

function waitFor(file: string) {
  const until = Date.now() + 45_000;
  const word = new Int32Array(new SharedArrayBuffer(4));
  while (!existsSync(file)) {
    if (Date.now() >= until) throw new Error("fixture barrier timed out");
    Atomics.wait(word, 0, 0, 10);
  }
}

function hold() {
  writeFileSync(event("held"), JSON.stringify({ stage: role, runId }));
  waitFor(event("release"));
}

if (role === "legacy-owner" || role === "legacy-reclaimer") {
  // Exercise the file format produced by earlier versions. The live owner writes
  // its own PID. The old reclaimer can take the sentinel only once that owner dies.
  if (role === "legacy-reclaimer") {
    const owner = JSON.parse(readFileSync(lock, "utf8"));
    if (owner.runId !== runId || !Number.isInteger(owner.pid) || owner.pid <= 0) throw new Error("invalid legacy owner");
    try {
      process.kill(owner.pid, 0);
      throw new Error("legacy owner remains live");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  const fd = openSync(role === "legacy-owner" ? lock : lock + ".reclaim", "wx");
  try {
    if (role === "legacy-owner") writeFileSync(fd, JSON.stringify({ runId, pid: process.pid, at: Date.now() }));
    fsyncSync(fd);
    hold();
  } finally {
    closeSync(fd);
  }
} else {
  if (role === "recovering") {
    // Suspend the current resumer inside its writer transaction, immediately after
    // the OS has reported that the legacy owner is dead, before recovery completes.
    const owner = JSON.parse(readFileSync(lock, "utf8"));
    const kill = process.kill.bind(process);
    process.kill = (pid, signal) => {
      try {
        return kill(pid, signal);
      } catch (error) {
        if (pid === owner.pid && signal === 0 && (error as NodeJS.ErrnoException).code === "ESRCH") hold();
        throw error;
      }
    };
  }
  const driver = new FakeDriver({ counterPath });
  const racing = role === "a" || role === "b";
  class ObservedGitRunner extends HermeticGitRunner {
    override async run(args: readonly string[], cwd: string) {
      const result = await super.run(args, cwd);
      if (role === "second" && args[0] === "cat-file" && args[1] === "blob" && result.code === 0 && result.stdoutBytes) {
        const digest = "sha-256:" + createHash("sha256").update(result.stdoutBytes).digest("hex");
        appendFileSync(event("blobs"), JSON.stringify({ object: args[2], digest }) + "\n");
      }
      return result;
    }
  }
  const supervisor = new Supervisor({
    workRoot, repoDir: path.join(workRoot, "repo"), drivers: { fake: driver },
    gitRunner: new ObservedGitRunner(path.join(workRoot, "git-" + role)),
    hostOS: process.platform === "win32" ? "windows" : "linux",
    ...(racing || role === "owner" ? {
      boundaryFactory(grant, worktreePath) {
        hold();
        return new TestDoubleBoundary({
          grant, worktreePath, brokerEndpoint: "127.0.0.1:0", workerAccount: "test-worker", jobObject: "test-job",
        });
      },
    } : {}),
  });
  // The bearer is PRESENTED (transferred out of band at creation), never recovered
  // from the run id or persisted by the supervisor (spec 8.1).
  let token: string;
  try {
    token = readFileSync(path.join(workRoot, runId + ".capability"), "utf8").trim();
  } catch {
    throw new Error("missing transferred run capability");
  }
  if (!token) throw new Error("missing transferred run capability");
  if (racing) {
    writeFileSync(event("ready"), "ready");
    waitFor(path.join(workRoot, "go"));
  }
  try {
    const result = await supervisor.resume(runId, token, workspaceWriteGrant());
    writeFileSync(event("result"), JSON.stringify({ status: result.status, value: result.value, blockedOps: result.blockedOps }));
  } catch (error) {
    if (!(error instanceof ControlError)) throw error;
    writeFileSync(event("result"), JSON.stringify({ status: "rejected", code: error.envelope.code }));
  }
}
