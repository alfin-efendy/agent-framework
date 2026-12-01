// Confined dispatch through the trusted OS boundary launcher (plan phase-1-wave-6-7
// section 4, W6-WIRE deliverable 1; spec 7.2, 7.3, Decision 5). Offline proof with a
// REAL `OsBoundaryLauncher` over test backends (`_confined-doubles.ts`) and real git:
//   - confinement is attached: the driver receives the launcher-issued descriptor, the
//     per-worker broker, the abort signal and the route-bound fallback authorization;
//   - a fenced writer is captured -> verified -> promoted through the live loop with the
//     REAL commit service, whose fence witness is the launcher's own fence source;
//   - outcome mapping: unsupported / failed / busy map to distinct typed refusals (never
//     failed/busy -> unavailable) with zero dispatch, and Linux is refused;
//   - an omitted launch kind is never confined, and a client cannot inject a launcher.

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { OsBoundaryLauncher } from "../src/boundary/index.ts";
import { Journal } from "../src/journal/journal.ts";
import { GrantCheckedBroker, launchRefusal, prerequisiteIdsOf } from "../src/supervisor/confined-dispatch.ts";
import { RecordingGitRunner } from "./support/git-runner.ts";
import { freshWorkRoot } from "./helpers.ts";
import {
  ConfinedRecordingDriver, OFFLINE_EXECUTABLE, OFFLINE_REVISION, OFFLINE_ROUTE, confinedLauncher, refusingSeam,
} from "./_confined-doubles.ts";
import { Supervisor, createWorkflowDaemon, workspaceWriteGrant, type Grant } from "../src/index.ts";
import {
  HAVE_GIT, SpawnGitRunner, StubChecker, passResult, writeScript, WRITER_GRANT, show,
} from "../../../tests/fixtures/git-double/writer-run.ts";
import { gitDoubleRoot } from "../../../tests/fixtures/git-double/candidates.ts";

const WRITE: Grant = workspaceWriteGrant();
const HOST = process.platform === "win32" ? "windows" : "linux";
const ONE_CALL = "async function run(){ return await agent('work'); }";
const PERMIT = [{ path: "answer.txt", kinds: ["add"] as const }];
/** A globally unique run id: the launcher's incarnation records are keyed by run/op/attempt under the SHARED work root. */
const uid = () => "cd-" + randomUUID().replace(/-/g, "").slice(0, 16);

function plainSupervisor(label: string, driver: ConfinedRecordingDriver, launcher?: ReturnType<ReturnType<typeof confinedLauncher>["seam"]>) {
  return new Supervisor({
    workRoot: freshWorkRoot(label), drivers: { confined: driver }, gitRunner: new RecordingGitRunner("c".repeat(40)), hostOS: HOST,
    ...(launcher ? { launcher } : {}),
  });
}

describe("confinement is attached on the os-process path", () => {
  test("the driver receives the launcher-issued descriptor and the production DriverContext", async () => {
    const fixture = confinedLauncher();
    const identity = { peer: OFFLINE_ROUTE, credentialSource: "operator-login", billingPrincipal: "operator" };
    const driver = new ConfinedRecordingDriver(fixture.launcher, { work: { value: "confined-ok" } }, { routeIdentity: identity });
    const supervisor = plainSupervisor("cd-attached", driver, fixture.seam());
    const result = await supervisor.run({ script: ONE_CALL, scriptId: "cd", args: null, driverId: "confined", callerGrant: WRITE, runId: uid() }, WRITE);
    expect(result.status).toBe("completed");
    expect(result.value).toBe("confined-ok");
    expect(driver.dispatched).toHaveLength(1);
    const { req, ctx } = driver.dispatched[0]!;
    // The request carries the launcher's OWN issued descriptor (the creator opened exactly it).
    expect(fixture.opened).toHaveLength(1);
    expect(req.confinement).toBe(fixture.opened[0]!.descriptor);
    const descriptor = fixture.opened[0]!.descriptor;
    expect(descriptor.osEnforced).toBe(true);
    expect(descriptor.route).toBe(OFFLINE_ROUTE);
    expect(descriptor.executable).toBe(OFFLINE_EXECUTABLE);
    expect(descriptor.executableRevision).toBe(OFFLINE_REVISION);
    expect(descriptor.assignment).toMatchObject({ runId: result.runId, opId: req.opId, attemptId: req.attemptId, permitted: [] });
    // The production context: the per-worker broker IS the descriptor's only egress allow-list entry.
    expect(ctx?.broker?.endpoint).toBe(descriptor.egress.allow[0]);
    expect(ctx?.signal).toBeDefined();
    expect(ctx?.fallbackAuthorization).toMatchObject({ ...identity, runId: result.runId, opId: req.opId, attemptId: req.attemptId,
      stepId: req.stepId, launch: "os-process" });
    expect(ctx?.fallbackAuthorization?.grant).toEqual(req.grant);
    expect(typeof ctx?.onBackendHandle).toBe("function");
    // After settlement the attempt's context is aborted (the worker's job is closed).
    expect(ctx?.signal?.aborted).toBe(true);
  });

  test("without a launcher the same os-process driver is refused before any dispatch", async () => {
    const fixture = confinedLauncher();
    const driver = new ConfinedRecordingDriver(fixture.launcher, {});
    const supervisor = plainSupervisor("cd-no-launcher", driver);
    await expect(supervisor.run({ script: ONE_CALL, scriptId: "cd", args: null, driverId: "confined", callerGrant: WRITE }, WRITE))
      .rejects.toMatchObject({ envelope: { code: "execution-boundary-unavailable" } });
    expect(driver.dispatched).toHaveLength(0);
  });

  test("an omitted launch kind is never confined, even with a launcher configured", async () => {
    const fixture = confinedLauncher();
    const driver = new ConfinedRecordingDriver(fixture.launcher, {});
    Object.defineProperty(driver, "launch", { value: undefined });
    const supervisor = plainSupervisor("cd-omitted", driver, fixture.seam());
    await expect(supervisor.run({ script: ONE_CALL, scriptId: "cd", args: null, driverId: "confined", callerGrant: WRITE }, WRITE))
      .rejects.toMatchObject({ envelope: { code: "execution-boundary-unavailable" } });
    expect(fixture.established).toHaveLength(0);
    expect(driver.dispatched).toHaveLength(0);
  });

  test("the broker mount is grant-checked: an ungranted tool callback is refused, the attempt's result tool is not", async () => {
    const mounted: string[] = [];
    const inner = { endpoint: "127.0.0.1:1", workerId: "w", permittedCallbacks: () => ["agent", "result-tool"] as const,
      mount: async (d: { name: string }) => { mounted.push(d.name); return { endpoint: "127.0.0.1:1", name: d.name, unmount: async () => {} }; } };
    const broker = new GrantCheckedBroker(inner as never, { ...WRITE, tools: { allow: ["inspect"], deny: [] } });
    const scope = { runId: "run-0001", stepId: "call-0", attemptId: "run-0001-call-0-a1" };
    await expect(broker.mount({ name: "exfiltrate", kind: "agent", scope, inputSchema: {}, invoke: () => 1 })).rejects.toThrow(/grant/);
    await broker.mount({ name: "inspect", kind: "agent", scope, inputSchema: {}, invoke: () => 1 });
    await broker.mount({ name: "afw_submit_result", kind: "result-tool", scope, inputSchema: {}, invoke: () => 1 });
    expect(mounted).toEqual(["inspect", "afw_submit_result"]);
  });
});

describe("outcome mapping (never failed/busy -> unavailable)", () => {
  const cases = [
    ["unsupported", "missing: os.worker-accounts, os.worker-sids", "execution-boundary-unavailable"],
    ["failed", "the bootstrap observation did not match", "execution-boundary-failed"],
    ["busy", "The provisioned worker-account pool is exhausted", "execution-boundary-busy"],
  ] as const;
  for (const [state, reason, code] of cases) {
    test(`a ${state} establishment refuses the run as ${code} with zero dispatch`, async () => {
      const fixture = confinedLauncher();
      const driver = new ConfinedRecordingDriver(fixture.launcher, {});
      const supervisor = new Supervisor({ workRoot: freshWorkRoot(`cd-${state}`), drivers: { confined: driver },
        gitRunner: new RecordingGitRunner("c".repeat(40)), hostOS: HOST, launcher: refusingSeam(state, reason) });
      const refusal = await supervisor.run({ script: ONE_CALL, scriptId: "cd", args: null, driverId: "confined", callerGrant: WRITE }, WRITE)
        .then(() => undefined, (error: { envelope?: { code?: string; details?: { state?: string; prerequisites?: string[] } } }) => error.envelope);
      expect(refusal?.code).toBe(code);
      expect(refusal?.details?.state).toBe(state);
      if (state === "unsupported") expect(refusal?.details?.prerequisites).toEqual(["os.worker-accounts", "os.worker-sids"]);
      expect(driver.dispatched).toHaveLength(0);
    });
  }

  test("the mapping itself: busy is retriable, failed is not, neither is ever unavailable", () => {
    const busy = launchRefusal({ established: false, state: "busy", reason: "x", prerequisite: "x" }, OFFLINE_ROUTE).envelope;
    const failed = launchRefusal({ established: false, state: "failed", reason: "y", prerequisite: "y" }, OFFLINE_ROUTE).envelope;
    expect([busy.code, busy.retriable]).toEqual(["execution-boundary-busy", true]);
    expect([failed.code, failed.retriable]).toEqual(["execution-boundary-failed", false]);
    // A route-level item the route table carries is always named (one present in every vocabulary revision).
    expect(prerequisiteIdsOf("unprovisioned", { routeItems: ["route.pi-acp.peer"] })).toEqual(["route.pi-acp.peer"]);
  });

  test("Linux is refused: the real launcher on a non-Windows platform reports the os.windows-host prerequisite", async () => {
    const fixture = confinedLauncher({ platform: "linux" });
    const driver = new ConfinedRecordingDriver(fixture.launcher, {});
    const supervisor = plainSupervisor("cd-linux", driver, fixture.seam());
    const refusal = await supervisor.run({ script: ONE_CALL, scriptId: "cd", args: null, driverId: "confined", callerGrant: WRITE }, WRITE)
      .then(() => undefined, (error: { envelope?: { code?: string; details?: { prerequisites?: string[] } } }) => error.envelope);
    expect(refusal?.code).toBe("execution-boundary-unavailable");
    expect(refusal?.details?.prerequisites).toContain("os.windows-host");
    expect(driver.dispatched).toHaveLength(0);
    expect(fixture.opened).toHaveLength(0);
  });
});

describe("a client cannot inject a launcher, a driver or a commit factory", () => {
  test("public run params naming a launcher/driver/commit factory change nothing: the os-process route stays refused", async () => {
    const fixture = confinedLauncher();
    const driver = new ConfinedRecordingDriver(fixture.launcher, {}, { id: "claude-cli" });
    const daemon = await createWorkflowDaemon({ workRoot: freshWorkRoot("cd-client-inject"), projectPolicy: WRITE,
      includeProductionDrivers: false, drivers: { "claude-cli": driver }, gitRunner: new RecordingGitRunner("c".repeat(40)),
      hostIntegrations: { host: WRITE } });
    try {
      const client = daemon.openControlClient({ hostEvidence: "host", privateDescriptor: async () => {} });
      await client.connect();
      const reply = await client.request({ protocol: "afw-ipc/1", id: "inject", op: "run", params: {
        script: ONE_CALL, scriptId: "inject", driverId: "claude-cli",
        launcher: { launcher: { establish: "forged" } }, commitServiceFactory: "forged", boundaryFactory: "forged",
        drivers: { "claude-cli": "forged" }, checkerRunner: "forged", writerFence: "forged",
      } }, {});
      // The params are not admitted as authority: the run either never starts or is refused
      // fail-closed; the os-process driver is NEVER dispatched and no launcher is reached.
      if (reply.ok) {
        const runId = (reply.result as { runId: string }).runId;
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(daemon.supervisor.runGrant(runId)).toBeDefined();
      }
      expect(driver.dispatched).toHaveLength(0);
      expect(fixture.established).toHaveLength(0);
      await client.close();
    } finally {
      await daemon.close();
    }
  });
});

describe("the daemon's trusted launcher option", () => {
  test("a daemon composed with the operator's launcher dispatches its os-process driver confined; without it the same driver is refused", async () => {
    const fixture = confinedLauncher();
    const driver = new ConfinedRecordingDriver(fixture.launcher, { work: { value: "via-daemon" } }, { id: "claude-cli" });
    const daemon = await createWorkflowDaemon({ workRoot: freshWorkRoot("cd-daemon"), projectPolicy: WRITE,
      includeProductionDrivers: false, drivers: { "claude-cli": driver }, gitRunner: new RecordingGitRunner("c".repeat(40)),
      launcher: fixture.launcher, routeResolver: fixture.seam().route });
    try {
      const result = await daemon.supervisor.run({ script: ONE_CALL, scriptId: "cd-daemon", args: null, driverId: "claude-cli",
        callerGrant: WRITE, runId: uid() }, WRITE);
      expect(result.value).toBe("via-daemon");
      expect(fixture.opened).toHaveLength(1);
      expect(driver.dispatched[0]!.req.confinement).toBe(fixture.opened[0]!.descriptor);
    } finally {
      await daemon.close();
    }
    const unconfined = await createWorkflowDaemon({ workRoot: freshWorkRoot("cd-daemon-off"), projectPolicy: WRITE,
      includeProductionDrivers: false, drivers: { "claude-cli": driver }, gitRunner: new RecordingGitRunner("c".repeat(40)) });
    try {
      await expect(unconfined.supervisor.run({ script: ONE_CALL, scriptId: "cd-off", args: null, driverId: "claude-cli",
        callerGrant: WRITE }, WRITE)).rejects.toMatchObject({ envelope: { code: "execution-boundary-unavailable" } });
      expect(driver.dispatched).toHaveLength(1);
    } finally {
      await unconfined.close();
    }
  });
});

function realRepo(label: string): { repo: string; base: string; workRoot: string } {
  const dir = mkdtempSync(path.join(gitDoubleRoot(), `cd-${label}-`));
  const repo = path.join(dir, "repo");
  mkdirSync(repo);
  const env = { ...process.env, GIT_AUTHOR_NAME: "afw-cd", GIT_AUTHOR_EMAIL: "cd@afw.local", GIT_COMMITTER_NAME: "afw-cd",
    GIT_COMMITTER_EMAIL: "cd@afw.local", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (args: string[]) => {
    const r = spawnSync("git", args, { cwd: repo, encoding: "utf8", env, windowsHide: true });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return (r.stdout ?? "").trim();
  };
  git(["init", "-b", "main"]);
  git(["config", "core.autocrlf", "false"]);
  writeFileSync(path.join(repo, "seed.txt"), "seed\n");
  git(["add", "-A"]);
  git(["commit", "-m", "base"]);
  const workRoot = path.join(dir, "work");
  mkdirSync(workRoot, { recursive: true });
  return { repo, base: git(["rev-parse", "HEAD"]), workRoot };
}

describe("a fenced writer through the live loop with the launcher's fence source", () => {
  test.if(HAVE_GIT)("captured -> verified -> promoted by the REAL commit service; the launcher's witness released the lease", async () => {
    const { repo, base, workRoot } = realRepo("writer");
    const fixture = confinedLauncher();
    const driver = new ConfinedRecordingDriver(fixture.launcher, {
      "write the answer": { files: { "answer.txt": "four\n" }, value: "four", sideEffect: "written" },
    }, { id: "writer", writer: true });
    const checker = new StubChecker(() => passResult({ checked: "answer.txt" }));
    // No commit-service factory and no writer fence: the REAL SupervisorCommitService
    // verifies, and its only fence witness is the launcher's issued fence source.
    const supervisor = new Supervisor({ workRoot, drivers: { writer: driver }, gitRunner: new SpawnGitRunner(), repoDir: repo,
      hostOS: HOST, checkerRunner: checker, launcher: fixture.seam() });
    const result = await supervisor.run({ script: writeScript("write the answer", PERMIT), scriptId: "cd-w", args: null,
      driverId: "writer", callerGrant: WRITER_GRANT, runId: uid() }, WRITER_GRANT);
    expect(result.status).toBe("completed");
    expect(result.value).toBe("four");
    const opId = `${result.runId}-call-0`;
    const rows = new Journal(path.join(workRoot, "runs", result.runId, "commits", opId, "journal.jsonl"), repo).readAll();
    expect(rows.map((row) => row.kind)).toEqual(["run-open", "dispatch", "writer-fenced", "candidate", "receipt", "publication"]);
    expect(checker.ran).toBe(true);
    // The launcher's descriptor bound the writer's DURABLE assignment.
    const bound = rows.find((row) => row.kind === "dispatch") as { assignment?: unknown } | undefined;
    expect(fixture.opened[0]!.descriptor.assignment as unknown).toEqual(bound?.assignment);
    // The verified commit is merge-eligible and merges exactly.
    const merge = supervisor.verifiedMergeSet(result.runId, result.capabilityToken);
    expect(merge.commits).toHaveLength(1);
    expect(merge.commits[0]).not.toBe(base);
    const merged = await supervisor.merge(result.runId, result.capabilityToken, {
      commitIds: [merge.commits[0]!], destination: "integration", expectedIntegrationBase: base }, { writerGrant: WRITER_GRANT });
    expect(merged).toMatchObject({ merged: true });
    expect(show(repo, "integration:answer.txt")).toBe("four");
  }, 60_000);
});
