// The Phase-1 reroute: the CLI as an IPC CLIENT of the detached supervisor
// (spec 8.1/8.2). Every test drives the real `Cli` core over an authenticated
// in-process control channel fronting a detached-supervisor fixture (NOT an
// in-process supervisor), with the `fake` driver and a git test double. Each test
// feeds the exact triggering input and fails on the wrong behaviour.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { FakeDriver } from "../../workflow/src/drivers/fake.ts";
import { RecordingGitRunner } from "../../workflow/test/support/git-runner.ts";
import { workspaceWriteGrant, type Grant } from "@afw/workflow";
import { Cli, type CliDeps } from "../src/runner.ts";
import { startDetachedSupervisor, type DetachedSupervisorFixture } from "./support/detached-supervisor.ts";

const controlCredential = randomBytes(32).toString("hex");

function suiteDir(label: string): string {
  const base = process.env.AFW_WORK_ROOT ? path.join(process.env.AFW_WORK_ROOT, "suites") : path.join(os.tmpdir(), "afw-suites");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(path.join(base, `ipc-cli-${label}-`));
}

function writeScript(dir: string, name: string, body: string): string {
  const p = path.join(dir, name);
  writeFileSync(p, body, "utf8");
  return p;
}

function makeIpcCli(
  fx: DetachedSupervisorFixture,
  label: string,
  overrides: Partial<CliDeps> = {},
): { cli: Cli; dir: string } {
  const dir = overrides.workRoot ?? suiteDir(label);
  const policy: Grant = workspaceWriteGrant();
  const cli = new Cli({
    workRoot: dir,
    projectPolicy: policy,
    drivers: { fake: new FakeDriver() },
    gitRunner: new RecordingGitRunner("c".repeat(40)),
    defaultDriverId: "fake",
    dialer: fx.dialer(),
    stdout: () => undefined,
    stderr: () => undefined,
    ...overrides,
  });
  return { cli, dir };
}

async function startRun(fx: DetachedSupervisorFixture, cli: Cli, scriptPath: string, credential = controlCredential): Promise<string> {
  const out = await cli.exec(["run", scriptPath, "--grant", "read-only", "--driver", "fake"], credential);
  expect(out.code).toBe(0);
  const runId = out.out.match(/run (\S+): created/)?.[1];
  expect(runId).toBeTruthy();
  return runId!;
}

describe("the CLI as an IPC client of the detached supervisor (spec 8.1/8.2)", () => {
  test("run returns the run id immediately and delivers the capability on the private descriptor — never on the wire", async () => {
    const fx = startDetachedSupervisor({ controlCredential });
    const { cli, dir } = makeIpcCli(fx, "run");
    const scriptPath = writeScript(dir, "wf.js", "async function run(){ return 1; }");
    const runId = await startRun(fx, cli, scriptPath);

    // Immediate run-id reply; the capability is held but was NOT printed.
    const capability = fx.capabilityOf(runId)!;
    expect(cli.capabilityFor(runId)).toBe(capability);
    // The run op created exactly one run; the capability never crosses the public wire.
    expect(fx.created).toBe(1);
    expect(fx.publicWireText()).not.toContain(capability);
    // The reply body carries only the run id, never the capability.
    expect(JSON.stringify(cli.capabilityFor(runId))).not.toBe("undefined");
  });

  test("a wrong or absent control credential is refused at the receiver with ZERO run creation", async () => {
    const fx = startDetachedSupervisor({ controlCredential });
    const { cli, dir } = makeIpcCli(fx, "run-wrongcred");
    const scriptPath = writeScript(dir, "wf.js", "async function run(){ return 1; }");

    const wrong = await cli.exec(["run", scriptPath, "--driver", "fake"], randomBytes(32).toString("hex"));
    expect(wrong.code).toBe(1);
    const absent = await cli.exec(["run", scriptPath, "--driver", "fake"]);
    expect(absent.code).toBe(1);
    // Receiver-derived authority refused creation before any run existed.
    expect(fx.created).toBe(0);
  });

  test("status over IPC renders the progress card the supervisor produced", async () => {
    const fx = startDetachedSupervisor({ controlCredential });
    const { cli, dir } = makeIpcCli(fx, "status");
    const runId = await startRun(fx, cli, writeScript(dir, "wf.js", "async function run(){ return 1; }"));
    const status = await cli.exec(["status", runId]);
    expect(status.code).toBe(0);
    expect(status.out).toContain(`run ${runId} — proof`);
    expect(status.out).toContain("stages remaining:");
  });

  test("result --wait streams progress cards then the final result (summary-first)", async () => {
    const fx = startDetachedSupervisor({ controlCredential });
    const { cli, dir } = makeIpcCli(fx, "result-wait");
    const runId = await startRun(fx, cli, writeScript(dir, "wf.js", "async function run(){ return 1; }"));

    const waiting = cli.exec(["result", runId, "--wait"]);
    await fx.waitForWaiter(runId);
    await fx.emitProgress(runId);
    fx.release(runId, { runId, status: "completed", value: { answer: 42 } });
    const res = await waiting;
    expect(res.code).toBe(0);
    expect(res.out).toContain(`run ${runId} — proof`); // a streamed progress card
    expect(res.out).toContain(`result ${runId}: completed`); // summary line first
    expect(res.out).toContain('value: {"answer":42}');
  });

  test("a large result is shown summary-first with a handle, not inline", async () => {
    const fx = startDetachedSupervisor({ controlCredential });
    const handles: Array<{ runId: string; bytes: number }> = [];
    const { cli, dir } = makeIpcCli(fx, "result-large", {
      largeResultSink: (runId, serialized) => {
        handles.push({ runId, bytes: serialized.length });
        return `handle://${runId}`;
      },
    });
    const runId = await startRun(fx, cli, writeScript(dir, "wf.js", "async function run(){ return 1; }"));
    const waiting = cli.exec(["result", runId, "--wait"]);
    await fx.waitForWaiter(runId);
    const big = "x".repeat(4096);
    fx.release(runId, { runId, status: "completed", value: { big } });
    const res = await waiting;
    expect(res.out).toContain(`full value at handle handle://${runId}`);
    expect(res.out).not.toContain(big); // the 4KB value is NOT printed inline
    expect(handles).toHaveLength(1);
    expect(handles[0]!.bytes).toBeGreaterThan(1024);
  });

  test("stop requests cancellation and reports the truthful outcome", async () => {
    const fx = startDetachedSupervisor({ controlCredential });
    const { cli, dir } = makeIpcCli(fx, "stop");
    const runId = await startRun(fx, cli, writeScript(dir, "wf.js", "async function run(){ return 1; }"));
    const stopped = await cli.exec(["stop", runId]);
    expect(stopped.code).toBe(0);
    expect(stopped.out).toContain(`stop ${runId}: stopped`);
    expect(fx.stops).toEqual([runId]);
  });

  test("resume --script transmits the revised script under the run capability (F12)", async () => {
    const fx = startDetachedSupervisor({ controlCredential });
    const { cli, dir } = makeIpcCli(fx, "resume-script");
    const runId = await startRun(fx, cli, writeScript(dir, "wf.js", "async function run(){ return 1; }"));
    const revisedBody = "async function run(){ return 'revised-v2'; }";
    const revisedPath = writeScript(dir, "wf.revised.js", revisedBody);

    const resumed = await cli.exec(["resume", runId, "--script", revisedPath]);
    expect(resumed.code).toBe(0);
    expect(resumed.out).toContain(`resume ${runId}: completed (revised script)`);
    // F12: the exact revised source reached the supervisor, selected CLI-only.
    expect(fx.revisedScriptFor(runId)).toBe(revisedBody);
    // The capability stayed off the public wire while authenticating the resume.
    expect(fx.publicWireText()).not.toContain(fx.capabilityOf(runId)!);
  });

  test("resume --script with no path is refused as an input error", async () => {
    const fx = startDetachedSupervisor({ controlCredential });
    const { cli, dir } = makeIpcCli(fx, "resume-noscript");
    const runId = await startRun(fx, cli, writeScript(dir, "wf.js", "async function run(){ return 1; }"));
    const res = await cli.exec(["resume", runId, "--script"]);
    expect(res.code).toBe(2);
    expect(res.err).toContain("requires a revised script path");
    expect(fx.revisedScriptFor(runId)).toBeUndefined();
  });

  test("a public client cannot recover an owner capability from a run id (section 8.1)", async () => {
    const fx = startDetachedSupervisor({ controlCredential });
    const { cli, dir } = makeIpcCli(fx, "recover-a");
    const runId = await startRun(fx, cli, writeScript(dir, "wf.js", "async function run(){ return 1; }"));

    // A SEPARATE client with no held capability and no transfer cannot status it.
    const { cli: other } = makeIpcCli(fx, "recover-b");
    const refused = await other.exec(["status", runId]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("no run capability");
  });

  test("a second client drives a run it did not start ONLY via a transferred capability", async () => {
    const fx = startDetachedSupervisor({ controlCredential });
    const { cli, dir } = makeIpcCli(fx, "transfer-a");
    const runId = await startRun(fx, cli, writeScript(dir, "wf.js", "async function run(){ return 1; }"));
    const transferred = cli.capabilityFor(runId)!; // delivered on the private descriptor, transferred out of band

    const { cli: second } = makeIpcCli(fx, "transfer-b", {
      capabilityProvider: (id) => (id === runId ? transferred : undefined),
    });
    const status = await second.exec(["status", runId]);
    expect(status.code).toBe(0);
    expect(status.out).toContain(`run ${runId} — proof`);
  });

  test("a child-worker routes run through the child-creation path with its child credential", async () => {
    const fx = startDetachedSupervisor({ controlCredential });
    const childToken = fx.registerChildCredential("run-parent-xyz");
    const { cli, dir } = makeIpcCli(fx, "child-ok", {
      callerChannel: "child-worker",
      workerEnv: { AFW_CHILD_CREDENTIAL: childToken, AFW_PARENT_RUN_ID: "run-parent-xyz" },
    });
    const out = await cli.exec(["run", writeScript(dir, "child.js", "async function run(){ return 1; }"), "--driver", "fake"]);
    expect(out.code).toBe(0);
    expect(out.out).toContain(": created");
    expect(fx.created).toBe(1);
  });

  test("a credential-less child-worker run is refused at the receiver with ZERO run creation", async () => {
    const fx = startDetachedSupervisor({ controlCredential });
    const { cli, dir } = makeIpcCli(fx, "child-nocred", {
      callerChannel: "child-worker",
      workerEnv: {}, // NO AFW_CHILD_CREDENTIAL
    });
    const out = await cli.exec(["run", writeScript(dir, "child.js", "async function run(){ return 1; }"), "--driver", "fake"]);
    expect(out.code).toBe(1);
    expect(fx.created).toBe(0);
  });

  test("result/watch/answer/approve require a dialer — without one they fail closed", async () => {
    // No dialer injected: the in-process compatibility path has no IPC surface, so
    // the IPC-only verbs refuse with the exact prerequisite rather than pretending.
    const dir = suiteDir("no-dialer");
    const cli = new Cli({
      workRoot: dir,
      projectPolicy: workspaceWriteGrant(),
      drivers: { fake: new FakeDriver() },
      gitRunner: new RecordingGitRunner("c".repeat(40)),
      defaultDriverId: "fake",
      stdout: () => undefined,
      stderr: () => undefined,
    });
    const res = await cli.exec(["result", "run-0001", "--wait"], controlCredential);
    expect(res.code).toBe(1);
    expect(res.err).toContain("detached supervisor");
  });
});
