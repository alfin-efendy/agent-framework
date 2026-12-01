import { FakeDriver } from "../src/drivers/fake.ts";
import { expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { ControlError, Journal, Supervisor, recordsOfKind } from "../src/index.ts";
import { makeHarness, workspaceWriteGrant } from "./helpers.ts";

const SCRIPT = "async function run() { return [await agent('one'), await agent('two')]; }";
const CHILD_SCRIPT = fileURLToPath(new URL("./_run-lock-child.ts", import.meta.url));

function runRequest(runId: string) {
  return {
    script: SCRIPT,
    scriptId: "run-lock",
    args: null,
    driverId: "fake",
    callerGrant: workspaceWriteGrant(),
    runId,
  };
}

function startChild(mode: string, workRoot: string, runId: string, name: string) {
  const eventPath = path.join(workRoot, name);
  const systemRoot = process.env.SystemRoot;
  const child = spawn(process.execPath, ["--no-env-file", CHILD_SCRIPT, mode, workRoot, runId, eventPath, SCRIPT], {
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
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  return { child, eventPath, exited };
}

async function readChildEvent(expected: { child: ChildProcess; eventPath: string }): Promise<string> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (existsSync(expected.eventPath)) {
      const event = readFileSync(expected.eventPath, "utf8");
      if (event) return event;
    }
    if (expected.child.exitCode !== null || expected.child.signalCode !== null) break;
    await Bun.sleep(10);
  }
  throw new Error("run lock child exited or timed out before signaling");
}

async function killHeldChild(holding: ReturnType<typeof startChild>): Promise<void> {
  try {
    expect(await readChildEvent(holding)).toBe("held");
    expect(holding.child.kill("SIGKILL")).toBe(true);
    // The pinned Bun maps the forced exit to SIGKILL on Windows and Linux.
    expect(await holding.exited).toEqual({ code: null, signal: "SIGKILL" });
  } finally {
    await stopChild(holding);
  }
}

async function stopChild({ child, exited }: ReturnType<typeof startChild>): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await exited;
}

test("a live origin excludes an authenticated resume with zero resumer dispatches", async () => {
  const harness = makeHarness("run-lock-origin");
  const runId = "live-origin";
  const origin = startChild("origin", harness.workRoot, runId, "origin");
  try {
    expect(await readChildEvent(origin)).toBe("held");
    // The origin handed its capability off out of band (a file) before holding; the
    // resumer PRESENTS it, never id-recovers it from the supervisor (spec 8.1).
    const capability = readFileSync(path.join(harness.workRoot, `${runId}.capability`), "utf8").trim();
    expect(capability).toBeTruthy();
    const resumerDriver = new FakeDriver({ counterPath: harness.counterPath });
    const resumer = new Supervisor({
      workRoot: harness.workRoot,
      drivers: { fake: resumerDriver },
      gitRunner: harness.gitRunner,
    });
    let refusal: unknown;
    try {
      await resumer.resume(runId, capability!, workspaceWriteGrant());
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(ControlError);
    expect((refusal as ControlError).envelope.code).toBe("run-locked");
    expect(resumerDriver.dispatchCount()).toBe(0);
    const journal = new Journal(path.join(harness.workRoot, "runs", runId, "journal.jsonl")).readAll();
    expect(recordsOfKind(journal, "dispatch").map((dispatch) => dispatch.callIdentity)).toEqual(["call-0"]);
  } finally {
    await killHeldChild(origin);
  }
}, 15_000);

test("a killed legacy reclaimer leaves a recoverable run", async () => {
  const harness = makeHarness("run-lock-legacy");
  const runId = "legacy-reclaimer-death";
  const interrupted = await harness.supervisor.run(
    { ...runRequest(runId), faultAfterSettleFlush: 1 },
    workspaceWriteGrant(),
  );
  expect(interrupted.status).toBe("interrupted");
  await killHeldChild(startChild("legacy-owner", harness.workRoot, runId, "owner"));
  await killHeldChild(startChild("legacy-reclaimer", harness.workRoot, runId, "reclaimer"));
  const resumed = await harness.supervisor.resume(runId, interrupted.capabilityToken, workspaceWriteGrant());
  expect(resumed.status).toBe("completed");
  expect(resumed.value).toEqual(["fake:one", "fake:two"]);
  expect(harness.driver.dispatchCount()).toBe(2);
}, 15_000);

test("two fresh resumers contend after a real owner dies before dispatch", async () => {
  const harness = makeHarness("run-lock-process");
  const runId = "resumer-death";
  const interrupted = await harness.supervisor.run(
    { ...runRequest(runId), faultAfterSettleFlush: 1 },
    workspaceWriteGrant(),
  );
  expect(interrupted.status).toBe("interrupted");
  // Transfer the capability out of band so the resume children PRESENT it (the
  // supervisor no longer persists/id-recovers the bearer; spec 8.1).
  writeFileSync(path.join(harness.workRoot, `${runId}.capability`), interrupted.capabilityToken);
  const owner = startChild("resume", harness.workRoot, runId, "owner");
  await killHeldChild(owner);
  expect(existsSync(`${owner.eventPath}.dispatches`)).toBe(false);

  const contenders = ["left", "right"].map((name) => startChild("resume", harness.workRoot, runId, name));
  try {
    const events = await Promise.all(contenders.map(readChildEvent));
    expect(events.toSorted()).toEqual(["held", "run-locked"]);
    const winner = contenders[events.indexOf("held")]!;
    const loser = contenders[events.indexOf("run-locked")]!;
    writeFileSync(`${winner.eventPath}.release`, "");
    expect((await winner.exited).code).toBe(0);
    expect((await loser.exited).code).toBe(0);
    expect(readFileSync(winner.eventPath, "utf8")).toBe("completed");
    expect(existsSync(`${loser.eventPath}.dispatches`)).toBe(false);
    const journal = new Journal(path.join(harness.workRoot, "runs", runId, "journal.jsonl")).readAll();
    const dispatches = recordsOfKind(journal, "dispatch");
    expect(dispatches.map((dispatch) => dispatch.callIdentity)).toEqual(["call-0", "call-1"]);
  } finally {
    await Promise.all(contenders.map(stopChild));
  }
}, 15_000);
