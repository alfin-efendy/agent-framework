// The minimal `afw` CLI (spec section 9.4): build (delegating to @afw/build), the
// control verbs run · status · resume · stop, and probe:capabilities. Driven
// offline with the `fake` driver and a git test double, each over its own private
// work-root subdirectory (never inside the repository). The control channel is
// client-independent: a SEPARATE client resumes and reads status of a run it did
// not start, authenticated by the same-user persisted run capability; a confined
// worker routes `afw run` through the child-creation endpoint.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  FakeDriver,
  RecordingGitRunner,
  workspaceWriteGrant,
  readOnlyGrant,
  type Grant,
} from "@afw/workflow";
import { Cli, parseArgs, type CliDeps } from "../src/runner.ts";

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
    const result = await cli.exec(["run", scriptPath, "--grant", "read-only", "--driver", "fake"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("grant read-only");
  });

  test("status and resume are client-independent: a SEPARATE client drives a run it did not start", async () => {
    const dir = suiteDir("shared");
    const starter = makeCli("shared-a", { workRoot: dir }).cli;
    const scriptPath = writeScript(dir, "wf.js", "async function run(){ return await agent('one'); }");
    const runOut = await starter.exec(["run", scriptPath, "--grant", "workspace-write", "--driver", "fake"]);
    const runId = runOut.out.match(/run (run-\d+):/)![1]!;

    // A separate client (fresh supervisor, same work root) reads status from
    // durable state, authenticated by the persisted same-user run capability.
    const reader = makeCli("shared-b", { workRoot: dir }).cli;
    const status = await reader.exec(["status", runId]);
    expect(status.code).toBe(0);
    expect(status.out).toContain(runId);
    expect(status.out).toContain("completed"); // real terminal state, not "running"

    // A separate client resumes it (reconstructed from durable state): a real
    // resume, not a no-op.
    const resumer = makeCli("shared-c", { workRoot: dir }).cli;
    const resumed = await resumer.exec(["resume", runId]);
    expect(resumed.code).toBe(0);
    expect(resumed.out).toContain(`resume ${runId}: completed`);
  });

  test("status with no capability held and no durable state is refused", async () => {
    const { cli } = makeCli("status-refuse");
    const refused = await cli.exec(["status", "run-9999"]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("refused");
  });

  test("stop reports the real cancellation outcome (a completed run is not running)", async () => {
    const { cli, dir } = makeCli("stop");
    const scriptPath = writeScript(dir, "wf.js", "async function run(){ return 1; }");
    await cli.exec(["run", scriptPath, "--grant", "workspace-write", "--driver", "fake"]);
    const stopped = await cli.exec(["stop", "run-0001"]);
    expect(stopped.code).toBe(0);
    // Truthful: a finished run has nothing running to cancel.
    expect(stopped.out).toContain("stop run-0001: not running");
  });

  test("resume is refused without a held or persisted capability", async () => {
    const { cli } = makeCli("resume-refuse");
    const result = await cli.exec(["resume", "run-unknown"]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("refused");
  });

  test("a confined worker routes `afw run` through the child-creation endpoint (worker CLI route)", async () => {
    const env: Record<string, string | undefined> = {};
    const { cli, dir } = makeCli("worker", { workerEnv: env });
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

  test("a top-level caller (no worker credential) uses --grant as its own authority", async () => {
    const { cli, dir } = makeCli("toplevel");
    const scriptPath = writeScript(dir, "wf.js", "async function run(){ return await agent('x'); }");
    const result = await cli.exec(["run", scriptPath, "--grant", "workspace-write", "--driver", "fake"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("grant workspace-write");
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
