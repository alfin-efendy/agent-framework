import { FakeDriver } from "../src/drivers/fake.ts";
import { RecordingGitRunner } from "./support/git-runner.ts";
import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { JournalRecord } from "@afw/schemas";
import { Supervisor, recordsOfKind } from "../src/index.ts";
import { freshWorkRoot, loadCheckedBlob, workspaceWriteGrant } from "./helpers.ts";

const CHILD_SCRIPT = fileURLToPath(new URL("./_effect-crash-child.ts", import.meta.url));

function readJournal(runDir: string): JournalRecord[] {
  const raw = readFileSync(path.join(runDir, "journal.jsonl"), "utf8");
  return raw.trimEnd().split("\n").map((line) => JSON.parse(line) as JournalRecord);
}

for (const scenario of [
  { when: "before-receipt", resolution: "blocked", status: "blocked" },
  { when: "after-receipt", resolution: "done", status: "completed" },
] as const) {
  test(`kill a live origin ${scenario.when} and recover without re-dispatch`, async () => {
    const workRoot = freshWorkRoot(`effect-${scenario.when}`);
    const runId = "run-0001";
    const runDir = path.join(workRoot, "runs", runId);
    const marker = path.join(workRoot, "effect-held");
    const systemRoot = process.env.SystemRoot;
    const origin = spawn(process.execPath, ["--no-env-file", CHILD_SCRIPT, workRoot, runId, scenario.when, marker], {
      cwd: workRoot,
      env: {
        ...(process.platform === "win32" && systemRoot ? { SystemRoot: systemRoot } : {}),
        AFW_WORK_ROOT: workRoot,
        TMPDIR: workRoot,
        TEMP: workRoot,
        TMP: workRoot,
      },
      stdio: ["ignore", "ignore", "inherit"],
      windowsHide: true,
    });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      origin.once("error", reject);
      origin.once("exit", (code, signal) => resolve({ code, signal }));
    });
    try {
      const deadline = Date.now() + 5_000;
      let stage: string | undefined;
      while (Date.now() < deadline && origin.exitCode === null && origin.signalCode === null) {
        if (existsSync(marker)) stage = readFileSync(marker, "utf8");
        if (stage) break;
        await Bun.sleep(10);
      }
      expect(stage).toBe(scenario.when);
      expect(origin.kill("SIGKILL")).toBe(true);
      expect(await exited).toEqual({ code: null, signal: "SIGKILL" });
    } finally {
      if (origin.exitCode === null && origin.signalCode === null) origin.kill("SIGKILL");
      await exited;
    }

    const prefixOp = `${runId}-call-0`;
    const effectOp = `${runId}-call-1`;
    const crashed = readJournal(runDir);
    expect(readFileSync(path.join(workRoot, "origin-dispatches.log"), "utf8")).toBe(`${prefixOp}\n${effectOp}\n`);
    expect(recordsOfKind(crashed, "dispatch").map(({ opId }) => opId)).toEqual([prefixOp, effectOp]);
    expect(recordsOfKind(crashed, "settle").map(({ opId }) => opId)).toEqual([prefixOp]);
    expect(recordsOfKind(crashed, "reconcile")).toBeEmpty();
    expect(existsSync(path.join(runDir, "report.json"))).toBe(false);
    expect(existsSync(path.join(runDir, "receipts", `${effectOp}.json`))).toBe(scenario.when === "after-receipt");

    const driver = new FakeDriver({ counterPath: path.join(workRoot, "resume-dispatches.log") });
    const supervisor = new Supervisor({
      workRoot,
      drivers: { fake: driver },
      gitRunner: loadCheckedBlob(new RecordingGitRunner("c".repeat(40))),
      hostOS: process.platform === "win32" ? "windows" : "linux",
    });
    // The resumer PRESENTS the capability the origin handed off out of band; the
    // supervisor no longer persists or id-recovers the bearer (spec 8.1).
    const capability = readFileSync(path.join(workRoot, `${runId}.capability`), "utf8").trim();
    expect(capability).toBeTruthy();
    const resumed = await supervisor.resume(runId, capability, workspaceWriteGrant());
    expect(resumed.status).toBe(scenario.status);
    if (scenario.resolution === "blocked") {
      expect(resumed.blockedOps).toEqual([effectOp]);
    } else {
      expect(resumed.value).toEqual(["A", "B"]);
    }
    expect(driver.dispatchCount()).toBe(0);
    const recovered = readJournal(runDir);
    expect(recordsOfKind(recovered, "dispatch")).toEqual(recordsOfKind(crashed, "dispatch"));
    expect(recordsOfKind(recovered, "reconcile").map(({ opId, resolution }) => ({ opId, resolution })))
      .toEqual([{ opId: effectOp, resolution: scenario.resolution }]);
  }, 15_000);
}
