// Review blocker B3 (spec 3.2, 7.2): a SHIPPING native adapter (`ClaudeCliDriver` over
// the shipping `RealClaudeTransport`) runs through the Supervisor on the confined path
// with an offline launcher backend (`_confined-doubles.ts`). Its preflight receives the
// trusted context (route probe evidence + the run's credential inspector):
//   - with valid operator-supplied evidence the worker is opened exactly once;
//   - an unsupported setting is refused before establishment: zero establishments, zero opens.

import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { evidenceDigest, loadFixture, type CapabilityRecord, type ProbeReport } from "@afw/schemas";
import { ClaudeCliDriver } from "../src/drivers/claude-cli.ts";
import { RealClaudeTransport } from "../src/drivers/native-wire.ts";
import { RecordingGitRunner } from "./support/git-runner.ts";
import { freshWorkRoot } from "./helpers.ts";
import { OFFLINE_REVISION, confinedLauncher } from "./_confined-doubles.ts";
import { Supervisor, readOnlyGrant, type Grant } from "../src/index.ts";
import type { ConfinedWorkerLauncher } from "../src/supervisor/confined-dispatch.ts";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

// A read-only step: the native adapter is a fenced-capture writer only under a write grant.
const READ: Grant = readOnlyGrant();
const HOST = process.platform === "win32" ? "windows" : "linux";
const MODEL = "claude-test-model";

/** The operator's GATE-2 evidence for the claude-cli stream route (subject bound to this dispatch). */
function streamEvidence() {
  const report = loadFixture("probe-report", "good") as Extract<ProbeReport, { outcome: "exercised" }>;
  const record = loadFixture("capability-record", "good") as CapabilityRecord;
  const subject = { ...report.subject, driver: "claude-cli", adapterVersion: "0.0.0", harness: "claude", mode: "stream-json",
    model: MODEL, hostOS: HOST, policy: "dispatch" };
  report.subject = subject;
  Object.assign(record, subject, { structuredOutput: "native", effortLevels: ["medium"] });
  const witness = { witness: "The offline peer accepted the configured turn.", failureOutcome: "The request must be refused." };
  const controls = ["accepted-native", "wire-effort-medium", "unsupported-effort-refused", `wire-model-${MODEL}`, "unsupported-model-refused"];
  for (const action of controls) report.receipts.push({ ...report.receipts[0]!, id: action, action, outcome: "pass" });
  report.dimensions.structuredOutput = { state: "observed", value: "native", controls: [controls[0]!], ...witness };
  report.dimensions.effortLevels = { state: "observed", value: ["medium"], controls: [controls[1]!, controls[2]!], ...witness };
  report.dimensions.model = { state: "observed", value: MODEL, controls: [controls[3]!, controls[4]!], ...witness };
  Object.assign(record.states, { structuredOutput: "observed", effortLevels: "observed", model: "observed" });
  record.witnesses = { ...record.witnesses, structuredOutput: witness, effortLevels: witness, model: witness };
  const { evidenceDigest: _previous, ...payload } = report;
  report.evidenceDigest = evidenceDigest(payload);
  record.probeReportRef!.digest = report.evidenceDigest;
  return { harness: "claude", harnessVersion: subject.harnessVersion, probeRevision: report.revision, observed: { record, report } };
}

function scenario(label: string) {
  const fixture = confinedLauncher({
    childStdout: () => JSON.stringify({ type: "result", subtype: "success", result: "native-ok", session_id: "s-1" }) + "\n",
  });
  const driver = new ClaudeCliDriver(new RealClaudeTransport("claude", { launcher: fixture.launcher }));
  const established: string[] = [];
  const evidence = streamEvidence();
  const seam: ConfinedWorkerLauncher = {
    launcher: { establish: async (request) => { established.push(request.route ?? ""); return fixture.launcher.establish(request); } },
    route: () => ({ route: "stream-json", executable: "claude", executableRevision: OFFLINE_REVISION }),
    evidence: () => evidence,
  };
  const supervisor = new Supervisor({ workRoot: freshWorkRoot(label), drivers: { "claude-cli": driver },
    gitRunner: new RecordingGitRunner("c".repeat(40)), hostOS: HOST, launcher: seam });
  return { fixture, supervisor, established };
}

const call = (effort: string) =>
  `async function run(){ return await agent('count the files', { model: '${MODEL}', effort: '${effort}' }); }`;

describe("B3: a shipping native adapter through the Supervisor on the confined path", () => {
  // Plain: 207 / 196 / 193 ms on Windows, 71 ms on WSL2; opens a listener.
  test("with valid operator-supplied route evidence the worker is opened exactly once and the call settles", async () => {
    const { fixture, supervisor, established } = scenario("b3-valid");
    const result = await supervisor.run({ script: call("medium"), scriptId: "b3", args: null, driverId: "claude-cli",
      callerGrant: READ, runId: "b3-" + randomUUID().slice(0, 12) }, READ);
    expect(established).toEqual(["stream-json"]);
    expect(fixture.opened).toHaveLength(1);
    expect(fixture.opened[0]!.descriptor.executable).toBe("claude");
    expect(result.status).toBe("completed");
    expect(result.value).toBe("native-ok");
  }, BUDGET_30_S);

  test("an unsupported setting is refused before establishment: zero establishments, zero opens", async () => {
    const { fixture, supervisor, established } = scenario("b3-unsupported");
    await expect(supervisor.run({ script: call("high"), scriptId: "b3", args: null, driverId: "claude-cli",
      callerGrant: READ, runId: "b3-" + randomUUID().slice(0, 12) }, READ)).rejects.toMatchObject({ envelope: { code: "setting-unsupported" } });
    expect(established).toEqual([]);
    expect(fixture.opened).toHaveLength(0);
  });
});
