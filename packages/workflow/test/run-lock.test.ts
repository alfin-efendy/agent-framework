import { FakeDriver } from "../src/drivers/fake.ts";
import { expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { ControlError, Journal, Supervisor, recordsOfKind } from "../src/index.ts";
import { makeHarness, workspaceWriteGrant } from "./helpers.ts";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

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

// The default bound of a wait for a run-lock child's signal: the slowest plain signal took 0.8 s on Windows and 0.9 s on
// WSL2 (1.1 s beside a second full test run), so the former 5 s was under ten times it.
const CHILD_SIGNAL_MS = 30_000;

async function readChildEvent(expected: { child: ChildProcess; eventPath: string }, boundMs = CHILD_SIGNAL_MS): Promise<string> {
  const deadline = Date.now() + boundMs;
  while (Date.now() < deadline) {
    if (existsSync(expected.eventPath)) {
      const event = readFileSync(expected.eventPath, "utf8");
      if (event) return event;
    }
    if (expected.child.exitCode !== null || expected.child.signalCode !== null) {
      throw new Error("run lock child exited before signaling");
    }
    await Bun.sleep(10);
  }
  throw new Error(`run lock child did not signal within its own ${boundMs} ms bound`);
}

async function killHeldChild(holding: ReturnType<typeof startChild>, boundMs?: number): Promise<void> {
  try {
    expect(await readChildEvent(holding, boundMs)).toBe("held");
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

// Plain: 747 / 710 / 701 ms on Windows, 890 ms on WSL2; spawns processes.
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
}, CHILD_SIGNAL_MS + 30_000);

// Plain: 780 / 761 / 758 ms on Windows, 972 ms on WSL2; spawns processes.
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
}, 2 * CHILD_SIGNAL_MS + 30_000);

// The bound of each wait for a resume child's signal: a fresh Bun process loads the
// supervisor and replays the run up to its hold point (or its refusal). In timing runs
// alone, beside a second full `bun test packages` and beside it plus 16 CPU-bound
// processes, the slowest signal took 0.8, 1.1 and 8.3 s on Windows and 0.8, 1.0 and 2.8 s
// on WSL2, past the former 5 s bound on Windows; this bound is more than three times the
// slowest.
const RESUMER_SIGNAL_MS = 25_000;
// The owner's signal and then both contenders' signals are waited for in turn; everything
// else (the interrupted run, the kill, the winner's completion and both exits) took at most
// 0.2, 0.3 and 4.1 s on Windows and 0.1, 0.1 and 0.4 s on WSL2 in those runs, and the whole
// test 1.4 to 2.3, 1.6 to 2.1 and 2.3 to 18.1 s on Windows and 1.5 to 7.4, 1.7 to 6.7 and
// 3.8 to 8.8 s on WSL2 under the same loads.
const RESUMER_CONTENTION_TEST_MS = 2 * RESUMER_SIGNAL_MS + 15_000;

// Plain: 1503 / 1431 / 1491 ms on Windows, 1706 ms on WSL2; spawns processes.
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
  await killHeldChild(owner, RESUMER_SIGNAL_MS);
  expect(existsSync(`${owner.eventPath}.dispatches`)).toBe(false);

  const contenders = ["left", "right"].map((name) => startChild("resume", harness.workRoot, runId, name));
  try {
    const events = await Promise.all(contenders.map((contender) => readChildEvent(contender, RESUMER_SIGNAL_MS)));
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
}, RESUMER_CONTENTION_TEST_MS);
