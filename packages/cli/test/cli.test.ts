// The minimal `afw` CLI (spec section 9.4): build (delegating to @afw/build), the
// control verbs run · status · resume · stop, and probe:capabilities. Driven
// offline with the `fake` driver and a git test double, each over its own private
// work-root subdirectory (never inside the repository). The control channel is
// client-independent: a SEPARATE client resumes and reads status of a run it did
// not start, authenticated by the same-user persisted run capability; a confined
// worker routes `afw run` through the child-creation endpoint.

import { FakeDriver } from "../../workflow/src/drivers/fake.ts";
import { RecordingGitRunner } from "../../workflow/test/support/git-runner.ts";
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, writeFileSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  ControlError,
  digestToken,
  workspaceWriteGrant,
  readOnlyGrant,
  type Grant,
} from "@afw/workflow";
import { Cli, parseArgs, type CliDeps } from "../src/runner.ts";

const controlCredential = randomBytes(32).toString("hex");

function suitesRoot(): string {
  const base = process.env.AFW_WORK_ROOT
    ? path.join(process.env.AFW_WORK_ROOT, "suites")
    : path.join(os.tmpdir(), "afw-suites");
  mkdirSync(base, { recursive: true });
  return base;
}

function suiteDir(label: string): string {
  return mkdtempSync(path.join(suitesRoot(), `cli-${label}-`));
}

function makeCli(label: string, overrides: Partial<CliDeps> = {}): { cli: Cli; dir: string } {
  const dir = overrides.workRoot ?? suiteDir(label);
  const policy: Grant = workspaceWriteGrant();
  const cli = new Cli({
    workRoot: dir,
    projectPolicy: policy,
    drivers: { fake: new FakeDriver() },
    gitRunner: new RecordingGitRunner("c".repeat(40)),
    defaultDriverId: "fake",
    controlCredentialDigest: digestToken(controlCredential),
    stdout: () => undefined,
    stderr: () => undefined,
    ...overrides,
  });
  return { cli, dir };
}

function writeScript(dir: string, name: string, body: string): string {
  const p = path.join(dir, name);
  writeFileSync(p, body, "utf8");
  return p;
}

async function seedRun(dir: string) {
  const { cli } = makeCli("seed", { workRoot: dir });
  const result = await cli.supervisorInstance().run(
    { script: "async function run(){ return 1; }", scriptId: "seed", args: null, driverId: "fake", callerGrant: readOnlyGrant() },
    readOnlyGrant(),
  );
  expect(result.status).toBe("completed");
  return { runId: result.runId, workerCredential: cli.supervisorInstance().childCredentialOf(result.runId)!.token };
}

async function spawnCli(entry: string, workRoot: string, argv: readonly string[], env: Record<string, string> = {}) {
  const subprocess = Bun.spawn([process.execPath, "--no-env-file", entry, ...argv], {
    cwd: workRoot,
    env: {
      AFW_WORK_ROOT: workRoot,
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      ...(process.env.SystemDrive ? { SystemDrive: process.env.SystemDrive } : {}),
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([
    subprocess.exited,
    new Response(subprocess.stdout).text(),
    new Response(subprocess.stderr).text(),
  ]);
  return { code, out, err };
}

describe("afw CLI", () => {
  test("parseArgs splits the command, positionals and flags", () => {
    const parsed = parseArgs(["run", "script.js", "--grant", "read-only", "--check"]);
    expect(parsed.command).toBe("run");
    expect(parsed.positionals).toEqual(["script.js"]);
    expect(parsed.flags).toEqual({ grant: "read-only", check: true });
  });

  test("build delegates to @afw/build and returns its exit code", async () => {
    let called: unknown;
    const { cli } = makeCli("build", {
      buildFn: (opts) => {
        called = opts;
        return { ok: true, code: 0, summary: "afw build: wrote 2 target(s)" };
      },
      sourceDir: "/src",
      targetsDir: "/targets",
      tempDir: "/tmp",
    });
    const result = await cli.exec(["build", "--check"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("wrote 2 target(s)");
    expect((called as { check?: boolean }).check).toBe(true);
    expect((called as { sourceDir?: string }).sourceDir).toBe("/src");
  });

  test("build reports a non-zero exit code on drift", async () => {
    const { cli } = makeCli("build-drift", {
      buildFn: () => ({ ok: false, code: 1, summary: "drift detected" }),
      sourceDir: "/src",
      targetsDir: "/targets",
      tempDir: "/tmp",
    });
    expect((await cli.exec(["build", "--check"])).code).toBe(1);
  });

  test("run starts a run with the fake driver and narrows the grant via --grant", async () => {
    const { cli, dir } = makeCli("run");
    const scriptPath = writeScript(dir, "wf.js", "async function run(){ return await agent('x'); }");
    const result = await cli.exec(["run", scriptPath, "--grant", "read-only", "--driver", "fake"], controlCredential);
    expect(result.code).toBe(0);
    expect(result.out).toContain("grant read-only");
  });

  test("a separate client CANNOT drive a run by id alone, but CAN with a transferred capability", async () => {
    // The authority core (blocker): knowing a run id is NEVER authority. The owner
    // token is no longer persisted or recovered by id, so a fresh same-user
    // trusted-control client given another run's id is refused; a client that holds
    // the capability transferred to it out of band drives it.
    const dir = suiteDir("shared");
    const starter = makeCli("shared-a", { workRoot: dir }).cli;
    const scriptPath = writeScript(dir, "wf.js", "async function run(){ return await agent('one'); }");
    const runOut = await starter.exec(["run", scriptPath, "--grant", "workspace-write", "--driver", "fake"], controlCredential);
    const runId = runOut.out.match(/run (run-\d+):/)![1]!;
    // The starting client holds the capability (delivered at creation).
    const capability = starter.capabilityFor(runId)!;
    expect(typeof capability).toBe("string");

    // A separate trusted-control client WITHOUT the capability, given only the run id,
    // is refused — no id-based owner recovery survives (the removed owner.token hole).
    const byId = makeCli("shared-b", { workRoot: dir }).cli;
    const refusedStatus = await byId.exec(["status", runId], controlCredential);
    expect(refusedStatus.code).toBe(1);
    expect(refusedStatus.err).toContain("refused");
    const refusedResume = await byId.exec(["resume", runId], controlCredential);
    expect(refusedResume.code).toBe(1);
    expect(refusedResume.err).toContain("refused");

    // The owner token is NOT written to disk (no recoverable bearer material).
    expect(existsSync(path.join(dir, "runs", runId, "control", "owner.token"))).toBe(false);

    // A separate client that PRESENTS the transferred capability drives it: status
    // reads the real terminal state and resume reconstructs from durable state.
    const holder = makeCli("shared-c", { workRoot: dir, capabilityProvider: (id) => (id === runId ? capability : undefined) }).cli;
    const status = await holder.exec(["status", runId], controlCredential);
    expect(status.code).toBe(0);
    expect(status.out).toContain(runId);
    expect(status.out).toContain("completed"); // real terminal state, not "running"
    const resumed = await holder.exec(["resume", runId], controlCredential);
    expect(resumed.code).toBe(0);
    expect(resumed.out).toContain(`resume ${runId}: completed`);

    // A valid capability for ANOTHER run is not authority for this one.
    const other = await starter.exec(["run", scriptPath, "--grant", "workspace-write", "--driver", "fake"], controlCredential);
    const otherId = other.out.match(/run (run-\d+):/)![1]!;
    const wrong = makeCli("shared-d", { workRoot: dir, capabilityProvider: () => starter.capabilityFor(otherId) }).cli;
    const wrongStatus = await wrong.exec(["status", runId], controlCredential);
    expect(wrongStatus.code).toBe(1);
    expect(wrongStatus.err).toContain("refused");
  });

  test("status with no capability held and no durable state is refused", async () => {
    const { cli } = makeCli("status-refuse");
    const refused = await cli.exec(["status", "run-9999"], controlCredential);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("refused");
  });

  test("stop reports the real cancellation outcome (a completed run is not running)", async () => {
    const { cli, dir } = makeCli("stop");
    const scriptPath = writeScript(dir, "wf.js", "async function run(){ return 1; }");
    await cli.exec(["run", scriptPath, "--grant", "workspace-write", "--driver", "fake"], controlCredential);
    const stopped = await cli.exec(["stop", "run-0001"], controlCredential);
    expect(stopped.code).toBe(0);
    // Truthful: a finished run has nothing running to cancel.
    expect(stopped.out).toContain("stop run-0001: not running");
  });

  test("resume is refused without a held or persisted capability", async () => {
    const { cli } = makeCli("resume-refuse");
    const result = await cli.exec(["resume", "run-unknown"], controlCredential);
    expect(result.code).toBe(1);
    expect(result.err).toContain("refused");
  });

  test("a confined worker routes `afw run` through the child-creation endpoint (worker CLI route, explicit channel)", async () => {
    const env: Record<string, string | undefined> = {};
    // The CLI's channel is established EXPLICITLY (child-worker), not inferred from
    // the presence of an env var (review acceptance #7).
    const { cli, dir } = makeCli("worker", { workerEnv: env, callerChannel: "child-worker" });
    // A parent run on the SAME supervisor mints the child credential at dispatch.
    const parent = await cli.supervisorInstance().run(
      { script: "async function run(){ return await agent('x'); }", scriptId: "parent", args: null, driverId: "fake", callerGrant: readOnlyGrant(), requestedGrant: readOnlyGrant() },
      workspaceWriteGrant(),
    );
    const cred = cli.supervisorInstance().childCredentialOf(parent.runId)!;
    env.AFW_CHILD_CREDENTIAL = cred.token; // injected into the worker environment

    const scriptPath = writeScript(dir, "child.js", "async function run(){ return await agent('x'); }");
    // Over-ceiling: --grant workspace-write would RAISE the read-only parent
    // ceiling, so the worker's child run is rejected fail-closed, not clamped.
    const over = await cli.exec(["run", scriptPath, "--grant", "workspace-write", "--driver", "fake"]);
    expect(over.code).toBe(1);
    expect(over.err).toContain("raise the grant above the parent ceiling");

    // Narrowing: --grant read-only is honoured; the child inherits read-only.
    const narrow = await cli.exec(["run", scriptPath, "--grant", "read-only", "--driver", "fake"]);
    expect(narrow.code).toBe(0);
    expect(narrow.out).toContain("grant read-only");
  });

  test("a credential-less child-worker `afw run` is refused fail-closed with ZERO dispatch (does NOT become a fresh top-level caller)", async () => {
    // The exact round-1 hole: a confined worker whose environment lacks (or stripped)
    // the child credential must NOT be promoted to a fresh top-level caller with
    // --grant authority. On the child-worker channel the supervisor refuses at the
    // receiver (no valid child credential) BEFORE any dispatch.
    const dir = suiteDir("worker-nocred");
    const counterPath = path.join(dir, "dispatch-counter.log");
    const driver = new FakeDriver({ counterPath });
    const env: Record<string, string | undefined> = {}; // NO AFW_CHILD_CREDENTIAL
    const { cli } = makeCli("worker-nocred", {
      workRoot: dir,
      drivers: { fake: driver },
      workerEnv: env,
      callerChannel: "child-worker",
    });
    const scriptPath = writeScript(dir, "child.js", "async function run(){ return await agent('x'); }");
    const refused = await cli.exec(["run", scriptPath, "--grant", "workspace-write", "--driver", "fake"]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("no valid child credential");
    // Zero dispatch: the refusal fires before any worker is launched.
    expect(driver.dispatchCount()).toBe(0);
  });

  test("ALL control verbs from a credential-less child context are refused fail-closed, ZERO dispatch (review runtime-r3 #5)", async () => {
    // A parent run is started on a trusted-control client; its owner token is persisted
    // under the work root. A credential-less CHILD-WORKER client over the SAME work root
    // must NOT be able to run, nor read/resume/stop that run by id: the receiver denies
    // owner-token lookup to a worker channel, so no unauthenticated worker gets control
    // authority. (Without the fix, status/resume would read the persisted owner token and
    // succeed — so these refusals are RED without it.)
    const dir = suiteDir("child-authority");
    const counterPath = path.join(dir, "dispatch-counter.log");
    const trusted = makeCli("child-authority-trusted", {
      workRoot: dir,
      drivers: { fake: new FakeDriver({ counterPath }) },
    }).cli;
    const scriptPath = writeScript(dir, "wf.js", "async function run(){ return await agent('one'); }");
    const parentOut = await trusted.exec(["run", scriptPath, "--grant", "workspace-write", "--driver", "fake"], controlCredential);
    const parentId = parentOut.out.match(/run (run-\d+):/)![1]!;

    // A credential-less child-worker client over the same work root.
    const env: Record<string, string | undefined> = {}; // NO AFW_CHILD_CREDENTIAL
    const workerDriver = new FakeDriver({ counterPath: path.join(dir, "worker-counter.log") });
    const worker = makeCli("child-authority-worker", {
      workRoot: dir,
      drivers: { fake: workerDriver },
      workerEnv: env,
      callerChannel: "child-worker",
    }).cli;

    const workerScript = writeScript(dir, "child.js", "async function run(){ return await agent('x'); }");
    const runRes = await worker.exec(["run", workerScript, "--grant", "workspace-write", "--driver", "fake"]);
    expect(runRes.code).toBe(1);
    expect(runRes.err).toContain("no valid child credential");

    const statusRes = await worker.exec(["status", parentId]);
    expect(statusRes.code).toBe(1);
    expect(statusRes.err).toContain("refused");

    const resumeRes = await worker.exec(["resume", parentId]);
    expect(resumeRes.code).toBe(1);
    expect(resumeRes.err).toContain("refused");

    const stopRes = await worker.exec(["stop", parentId]);
    expect(stopRes.code).toBe(1);
    expect(stopRes.err).toContain("refused");

    // The worker launched nothing.
    expect(workerDriver.dispatchCount()).toBe(0);
  });

  test("an UNKNOWN channel is refused fail-closed at the receiver", async () => {
    const { cli, dir } = makeCli("unknown-channel", { callerChannel: "elevated-worker" });
    const scriptPath = writeScript(dir, "wf.js", "async function run(){ return await agent('x'); }");
    const runRes = await cli.exec(["run", scriptPath, "--grant", "workspace-write", "--driver", "fake"], controlCredential);
    expect(runRes.code).toBe(1);
    expect(runRes.err).toContain("unknown channel");
    const statusRes = await cli.exec(["status", "run-0001"], controlCredential);
    expect(statusRes.code).toBe(1);
    expect(statusRes.err).toContain("unknown channel");
  });

  test("a top-level caller on the trusted-control channel uses --grant as its own authority", async () => {
    const { cli, dir } = makeCli("toplevel", { callerChannel: "trusted-control" });
    const scriptPath = writeScript(dir, "wf.js", "async function run(){ return await agent('x'); }");
    const result = await cli.exec(["run", scriptPath, "--grant", "workspace-write", "--driver", "fake"], controlCredential);
    expect(result.code).toBe(0);
    expect(result.out).toContain("grant workspace-write");
  });

  test.each([
    { label: "omitted control channel", channel: undefined, credential: undefined },
    { label: "selected control channel", channel: "trusted-control", credential: undefined },
    { label: "wrong credential", channel: "trusted-control", credential: randomBytes(32).toString("hex") },
  ])("$label cannot authorize any control verb", async ({ channel, credential }) => {
    const dir = suiteDir("unverified-control");
    const { runId } = await seedRun(dir);
    const driver = new FakeDriver({ counterPath: path.join(dir, "dispatch-counter.log") });
    const { cli } = makeCli("unverified-control", {
      workRoot: dir,
      drivers: { fake: driver },
      ...(channel === undefined ? {} : { callerChannel: channel }),
    });
    const script = writeScript(dir, "wf.js", "async function run(){ return await agent('one'); }");

    const outcomes = [
      await cli.exec(["run", script], credential),
      await cli.exec(["status", runId], credential),
      await cli.exec(["resume", runId], credential),
      await cli.exec(["stop", runId], credential),
    ];
    expect(outcomes.map(({ code, out }) => ({ code, out }))).toEqual(
      Array.from({ length: 4 }, () => ({ code: 1, out: "" })),
    );
    expect(outcomes.every(({ err }) => err.startsWith("error: control-unauthorized:"))).toBe(true);
    expect(driver.dispatchCount()).toBe(0);
    expect(readdirSync(path.join(dir, "runs"))).toEqual([runId]);
  });

  test.each([
    { label: "without either credential or worker marker", marker: false, child: false, error: "control-unauthorized" },
    { label: "with a worker marker but no receiver", marker: true, child: false, error: "unsupported-unimplemented" },
    { label: "with a valid worker credential but no receiver", marker: false, child: true, error: "unsupported-unimplemented" },
  ])("the executable refuses all control verbs $label", async ({ marker, child, error }) => {
    const dir = suiteDir("executable-refusal");
    const { runId, workerCredential } = await seedRun(dir);
    const entry = path.resolve(import.meta.dir, "../src/cli.ts");
    const env = {
      ...(marker ? { AFW_PARENT_RUN_ID: runId } : {}),
      ...(child ? { AFW_CHILD_CREDENTIAL: workerCredential } : {}),
    };
    // An active owner and an absent script keep any mistaken fall-through offline.
    writeFileSync(path.join(dir, "runs", runId, "run.lock"), JSON.stringify({ runId, pid: process.pid }));
    const outcomes = await Promise.all([
      spawnCli(entry, dir, ["run", "absent.js", "--driver", "fake"], env),
      spawnCli(entry, dir, ["status", runId], env),
      spawnCli(entry, dir, ["resume", runId], env),
      spawnCli(entry, dir, ["stop", runId], env),
    ]);

    expect(outcomes.map(({ code, out, err }) => ({ code, out, kind: err.split(":")[1]?.trim() }))).toEqual(
      Array.from({ length: 4 }, () => ({ code: 1, out: "", kind: error })),
    );
    expect(readdirSync(path.join(dir, "runs"))).toEqual([runId]);
  });

  test("control-init admits the operator once and a child cannot acquire trusted-control", async () => {
    const dir = suiteDir("executable-authority");
    const { runId, workerCredential } = await seedRun(dir);
    const entry = path.resolve(import.meta.dir, "../src/cli.ts");
    const root = path.join(dir, "project");
    const scripts = path.join(root, "scripts");
    const verifier = path.join(root, ".git");
    mkdirSync(verifier, { recursive: true });
    const build = await Bun.build({ entrypoints: [entry], outdir: scripts, target: "bun" });
    expect(build.success).toBe(true);
    cpSync(path.resolve(import.meta.dir, "../../schemas/schemas"), path.join(root, "schemas"), { recursive: true });
    const executable = path.join(scripts, "cli.js");
    const verifierFile = path.join(verifier, "afw-control.sha256");
    const status = ["status", runId];
    const init = ["control-init"];
    const worker = { AFW_CHILD_CREDENTIAL: workerCredential };
    const unprovisioned = await spawnCli(executable, dir, status, { AFW_CONTROL_CREDENTIAL: controlCredential });
    expect(unprovisioned.err).toContain("afw control-init");
    const childInit = await spawnCli(executable, dir, init, worker);
    expect(childInit.code).toBe(1);
    expect(childInit.out.length).toBe(0);
    expect(existsSync(verifierFile)).toBe(false);

    const attempts = await Promise.all([spawnCli(executable, dir, init), spawnCli(executable, dir, init)]);
    expect(attempts.map(({ code }) => code).sort()).toEqual([0, 1]);
    const secret = attempts.find(({ code }) => code === 0)?.out.trim() ?? "";
    expect(/^[a-f0-9]{64}$/.test(secret)).toBe(true);
    expect(attempts.every(({ err }) => !err.includes(secret))).toBe(true);
    expect(attempts.find(({ code }) => code === 1)?.out.length).toBe(0);
    const digest = digestToken(secret);
    expect(readFileSync(verifierFile, "utf8") === `${digest}\n`).toBe(true);
    expect(readdirSync(verifier)).toEqual(["afw-control.sha256"]);
    const presented = { AFW_CONTROL_CREDENTIAL: secret };
    // A worker can remove both worker markers and ask for setup again.
    const reset = await spawnCli(executable, dir, init);
    expect(reset.code).toBe(1);
    expect(reset.out.length).toBe(0);
    // The provisioned operator credential is ACCEPTED (it passes the control-channel
    // check — no control-unauthorized), but status still requires the run capability,
    // which this fresh executable does not hold: it is refused for the CAPABILITY,
    // never recovered by run id (the removed owner.token hole; spec 8.1).
    const accepted = await spawnCli(executable, dir, ["status", runId], presented);
    expect(accepted.code).toBe(1);
    expect(accepted.err).toContain("no run capability held");
    expect(accepted.err).not.toContain("control-unauthorized");
    expect(existsSync(path.join(dir, "runs", runId, "control", "owner.token"))).toBe(false);

    const operator = makeCli("initialized", { workRoot: dir, controlCredentialDigest: digest }).cli;
    const script = writeScript(dir, "operator.js", "async function run(){ return 1; }");
    const started = await operator.exec(["run", script, "--driver", "fake"], secret);
    expect(started.code).toBe(0);

    // The worker route can only narrow authority, even with the matching presentation.
    const marked = await spawnCli(executable, dir, status, { ...worker, ...presented });
    expect(marked.code).toBe(1);
    expect(marked.err).toContain("unsupported-unimplemented");
    // Stripping the route hints leaves only material a worker could actually see.
    const refused = await Promise.all([undefined, digest, workerCredential].map((credential) =>
      spawnCli(executable, dir, status, credential ? { AFW_CONTROL_CREDENTIAL: credential } : {}),
    ));
    writeFileSync(verifierFile, "invalid digest\n");
    const malformed = await spawnCli(executable, dir, status, presented);
    expect([unprovisioned, ...refused, malformed].map(({ code, err }) => ({
      code,
      unauthorized: err.startsWith("error: control-unauthorized:"),
    }))).toEqual(Array.from({ length: 5 }, () => ({ code: 1, unauthorized: true })));
  });

  test("the CLI redacts a scoped worker credential from structured errors and captured stderr", async () => {
    const dir = suiteDir("redacted-stderr");
    const { workerCredential } = await seedRun(dir);
    const stderr: string[] = [];
    const { cli } = makeCli("redacted-stderr", {
      workRoot: dir,
      callerChannel: "child-worker",
      workerEnv: { AFW_CHILD_CREDENTIAL: workerCredential },
      sourceDir: dir,
      targetsDir: dir,
      stderr: (line) => stderr.push(line),
      buildFn: () => {
        throw new ControlError({
          code: `driver-error-${workerCredential}`,
          message: `driver failure containing ${workerCredential}`,
          remediation: `retry without ${workerCredential}`,
          details: { context: [workerCredential] },
          retriable: false,
        });
      },
    });
    const result = await cli.exec(["build", "--check"]);
    expect(result.code).toBe(1);
    // Assert on presence without printing the test credential even when the test fails.
    expect(result.err.includes(workerCredential)).toBe(false);
    expect(stderr.some((line) => line.includes(workerCredential))).toBe(false);
    expect(result.err).toContain("driver-error-***redacted***");
    expect(result.err).toContain("retry without ***redacted***");
  });

  test("probe:capabilities reports the templates and the execution-boundary deferral (offline)", async () => {
    const { cli } = makeCli("probe");
    const result = await cli.exec(["probe:capabilities"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("claude-cli");
    expect(result.out).toContain("acp-generic");
    expect(result.out).toContain("untested");
    expect(result.out).toContain("Windows");
  });

  test("an unknown command exits non-zero with guidance", async () => {
    const { cli } = makeCli("unknown");
    const result = await cli.exec(["frobnicate"]);
    expect(result.code).toBe(2);
    expect(result.err).toContain("unknown command");
  });
});
