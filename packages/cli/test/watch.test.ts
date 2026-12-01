// `afw watch` — the live tree and authority-bound controls (spec 9.1/9.3, F45).
//
// The Answer and Approve controls invoke the supervisor's authenticated decision
// operations, bound to a trusted interactive human; stop-run reaches cancellation;
// skip-agent and open-transcript are surfaced honestly as unavailable with their
// exact prerequisite (no Phase-1 IPC operation). Each test feeds the exact control
// and fails on the wrong behaviour.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { FakeDriver } from "../../workflow/src/drivers/fake.ts";
import { RecordingGitRunner } from "../../workflow/test/support/git-runner.ts";
import { workspaceWriteGrant } from "@afw/workflow";
import { Cli } from "../src/runner.ts";
import { SupervisorClient } from "../src/supervisor-client.ts";
import { WatchController } from "../src/watch.ts";
import { startDetachedSupervisor } from "./support/detached-supervisor.ts";

function suiteDir(label: string): string {
  const base = process.env.AFW_WORK_ROOT ? path.join(process.env.AFW_WORK_ROOT, "suites") : path.join(os.tmpdir(), "afw-suites");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(path.join(base, `watch-${label}-`));
}

async function startedRun(fx: ReturnType<typeof startDetachedSupervisor>, client: SupervisorClient): Promise<string> {
  const created = await client.createRun(
    { script: "async function run(){ return 1; }", scriptId: "wf", driverId: "fake", args: null },
    undefined,
  );
  return created.runId;
}

describe("afw watch controls (spec 9.1/9.3, F45)", () => {
  test("Answer resolves a needs-input call bound to the human, run, op and exact revision", async () => {
    const fx = startDetachedSupervisor();
    const client = new SupervisorClient({ dialer: fx.dialer() });
    const runId = await startedRun(fx, client);
    fx.setPending(runId, { kind: "needs-input", opId: "op-answer", revision: "rev-7" });

    const lines: string[] = [];
    const controller = new WatchController({ client, runId, humanIdentity: "human:alice", write: (l) => lines.push(l) });
    const acted = await controller.dispatch({ kind: "answer", opId: "op-answer", revision: "rev-7", answer: "approved-value" });

    expect(acted).toBe(true);
    expect(lines.some((l) => l.includes("answered op op-answer"))).toBe(true);
    expect(fx.decisions).toContainEqual(
      expect.objectContaining({ op: "answer", runId, opId: "op-answer", revision: "rev-7", humanIdentity: "human:alice", answer: "approved-value" }),
    );
  });

  test("Approve releases a paused approval gate bound to the human and exact revision", async () => {
    const fx = startDetachedSupervisor();
    const client = new SupervisorClient({ dialer: fx.dialer() });
    const runId = await startedRun(fx, client);
    fx.setPending(runId, { kind: "approval-gate", opId: "op-gate", revision: "rev-9" });

    const lines: string[] = [];
    const controller = new WatchController({ client, runId, humanIdentity: "human:bob", write: (l) => lines.push(l) });
    const acted = await controller.dispatch({ kind: "approve", opId: "op-gate", revision: "rev-9", decision: "approve" });

    expect(acted).toBe(true);
    expect(lines.some((l) => l.includes("approve op op-gate: approved"))).toBe(true);
    expect(fx.decisions).toContainEqual(
      expect.objectContaining({ op: "approve", runId, opId: "op-gate", revision: "rev-9", humanIdentity: "human:bob", decision: "approve" }),
    );
  });

  test("Answer/Approve without a trusted human identity are refused before dialing", async () => {
    const fx = startDetachedSupervisor();
    const client = new SupervisorClient({ dialer: fx.dialer() });
    const runId = await startedRun(fx, client);
    fx.setPending(runId, { kind: "needs-input", opId: "op-x", revision: "rev-1" });
    const controller = new WatchController({ client, runId, write: () => undefined }); // NO humanIdentity

    await expect(controller.dispatch({ kind: "answer", opId: "op-x", revision: "rev-1", answer: "v" })).rejects.toThrow(
      /trusted interactive human/,
    );
    // The gate is untouched: no decision was recorded.
    expect(fx.decisions).toHaveLength(0);
  });

  test("a stale revision leaves the gate pending (the decision is refused)", async () => {
    const fx = startDetachedSupervisor();
    const client = new SupervisorClient({ dialer: fx.dialer() });
    const runId = await startedRun(fx, client);
    fx.setPending(runId, { kind: "approval-gate", opId: "op-gate", revision: "rev-current" });
    const controller = new WatchController({ client, runId, humanIdentity: "human:carol", write: () => undefined });

    await expect(controller.dispatch({ kind: "approve", opId: "op-gate", revision: "rev-STALE", decision: "approve" })).rejects.toThrow();
    expect(fx.decisions).toHaveLength(0); // the gate remains pending
  });

  test("skip-agent and open-transcript are surfaced unavailable with the exact prerequisite (never faked)", async () => {
    const fx = startDetachedSupervisor();
    const client = new SupervisorClient({ dialer: fx.dialer() });
    const runId = await startedRun(fx, client);
    const lines: string[] = [];
    const controller = new WatchController({ client, runId, humanIdentity: "human:dana", write: (l) => lines.push(l) });

    expect(await controller.dispatch({ kind: "skip-agent", opId: "op-1" })).toBe(false);
    expect(await controller.dispatch({ kind: "open-transcript" })).toBe(false);
    expect(lines.some((l) => l.includes("skip-agent unavailable"))).toBe(true);
    expect(lines.some((l) => l.includes("open-transcript unavailable"))).toBe(true);
    expect(lines.every((l) => l.includes("W4-SUP"))).toBe(true);
  });

  test("stop-run reaches cancellation and reports the outcome", async () => {
    const fx = startDetachedSupervisor();
    const client = new SupervisorClient({ dialer: fx.dialer() });
    const runId = await startedRun(fx, client);
    const lines: string[] = [];
    const controller = new WatchController({ client, runId, write: (l) => lines.push(l) });
    expect(await controller.dispatch({ kind: "stop-run" })).toBe(true);
    expect(lines.some((l) => l.includes(`stop-run ${runId}: stopped`))).toBe(true);
    expect(fx.stops).toEqual([runId]);
  });

  test("afw watch streams the live tree and applies controls, settling with the run", async () => {
    const fx = startDetachedSupervisor({ controlCredential: "c".repeat(64) });
    const dir = suiteDir("watch-cmd");
    const cli = new Cli({
      workRoot: dir,
      projectPolicy: workspaceWriteGrant(),
      drivers: { fake: new FakeDriver() },
      gitRunner: new RecordingGitRunner("c".repeat(40)),
      defaultDriverId: "fake",
      dialer: fx.dialer(),
      humanIdentity: "human:erin",
      watchControls: [{ kind: "stop-run" }],
      stdout: () => undefined,
      stderr: () => undefined,
    });
    const scriptPath = path.join(dir, "wf.js");
    writeFileSync(scriptPath, "async function run(){ return 1; }", "utf8");
    const started = await cli.exec(["run", scriptPath, "--driver", "fake"], "c".repeat(64));
    const runId = started.out.match(/run (\S+): created/)![1]!;

    const waiting = cli.exec(["watch", runId]);
    await fx.waitForWaiter(runId);
    await fx.emitProgress(runId);
    fx.release(runId, { runId, status: "cancelled" });
    const res = await waiting;
    expect(res.out).toContain(`run ${runId} — proof`); // the streamed live tree
    expect(res.out).toContain(`stop-run ${runId}: stopped`); // the applied control
    expect(res.out).toContain(`watch ${runId}: cancelled`);
    expect(fx.stops).toContain(runId);
  });
});
