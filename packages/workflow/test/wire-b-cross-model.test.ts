// Review blocker B1 (spec 11): the observed-family decision of a peer call is persisted
// WITH its settlement and enforced on replay and before any writer publication.
//   - a refused peer result is journaled as a failure, stays refused on a fresh-supervisor
//     replay (zero dispatch) even when the transport would now agree;
//   - an accepted peer result replays with its recorded stamp and zero dispatch;
//   - a family-refused fenced writer captures nothing: its assigned ref and the merge
//     destination stay unchanged; the agreeing control publishes.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fakeTemplate } from "../src/capability.ts";
import { RecordingGitRunner } from "./support/git-runner.ts";
import { freshWorkRoot } from "./helpers.ts";
import {
  Supervisor, TrustedWriterVerification, workspaceWriteGrant,
  type AgentDriver, type CancelResult, type DispatchRequest, type DriverContext, type Grant, type OperationAssignment, type Settlement,
} from "../src/index.ts";
import type { CapabilityRecord } from "@afw/schemas";
import type { ModelFamily, ModelFamilyResolver } from "../src/contracts/model-family.ts";
import {
  HAVE_GIT, RecordingWriterDriver, SpawnGitRunner, StubChecker, WRITER_GRANT, digest, makeWriterRun, passResult, writeOptions,
} from "../../../tests/fixtures/git-double/writer-run.ts";
import { FixtureCommitService } from "../../../tests/fixtures/git-double/commit-scene.ts";

const WRITE: Grant = workspaceWriteGrant();
const HOST = process.platform === "win32" ? "windows" : "linux";
const LABELS: Record<string, ModelFamily> = { producer: "anthropic", reviewer: "openai" };
const resolver: ModelFamilyResolver = {
  familyOfLabel: (label) => LABELS[label],
  familyOfObservedModel: (model) => model.startsWith("anthropic-") ? "anthropic" : model.startsWith("openai-") ? "openai" : undefined,
};
const PROFILES = { producer: { model: "m-producer" }, reviewer: { model: "m-reviewer" } };
const PEER = "async function run(){ return await agent('produce', { profile: 'producer', peer: 'reviewer' }); }";

/** An in-process driver whose transport reports a CHANGEABLE observed model. */
class SwitchingDriver implements AgentDriver {
  readonly id = "fake";
  readonly version = "1.0.0";
  readonly launch = "in-process" as const;
  readonly dispatched: string[] = [];
  constructor(public observedModel: string) {}
  async capability(ctx: DriverContext): Promise<CapabilityRecord> { return fakeTemplate(ctx.hostOS, ctx.model); }
  async dispatch(req: DispatchRequest): Promise<Settlement> {
    this.dispatched.push(req.opId);
    return { opId: req.opId, outcome: "value", value: { answer: 42 }, usage: {}, sideEffect: "none", outputSource: "native", raw: {},
      observedModel: this.observedModel };
  }
  async cancel(opId: string): Promise<CancelResult> { return { opId, cancelled: "best-effort" }; }
}

function journalRows(workRoot: string, runId: string): Array<Record<string, unknown>> {
  return readFileSync(path.join(workRoot, "runs", runId, "journal.jsonl"), "utf8").split("\n").filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe("B1: a peer result's observed-family decision is persisted with the settlement and enforced on replay", () => {
  test("a refused peer result stays refused after replay, with zero dispatch, even when the transport would now agree", async () => {
    const driver = new SwitchingDriver("openai-b");
    const workRoot = freshWorkRoot("b1-refused-replay");
    const make = () => new Supervisor({ workRoot, drivers: { fake: driver }, gitRunner: new RecordingGitRunner("c".repeat(40)),
      hostOS: HOST, modelFamilyResolver: resolver });
    const origin = await make().run({ script: PEER, scriptId: "b1", args: null, driverId: "fake", callerGrant: WRITE, profiles: PROFILES }, WRITE);
    expect(origin.status).toBe("completed");
    expect(origin.value).toBeNull();
    const opId = `${origin.runId}-call-0`;
    // The refusal is journaled AS the settlement: no accepted value is ever on disk.
    const settle = journalRows(workRoot, origin.runId).find((r) => r["kind"] === "settle" && r["opId"] === opId);
    expect(settle?.["failure"]).toMatchObject({ code: "cross-model-refused" });
    expect(Object.hasOwn(settle ?? {}, "value")).toBe(false);
    // The transport would now agree; the replay must still refuse and dispatch nothing.
    driver.observedModel = "anthropic-a";
    const replayed = await make().resume(origin.runId, origin.capabilityToken, WRITE);
    expect(replayed.status).toBe("completed");
    expect(replayed.value).toBeNull();
    expect(driver.dispatched).toEqual([opId]);
  });

  test("an accepted peer result replays with its recorded stamp and zero dispatch", async () => {
    const driver = new SwitchingDriver("anthropic-a");
    const workRoot = freshWorkRoot("b1-accepted-replay");
    const make = () => new Supervisor({ workRoot, drivers: { fake: driver }, gitRunner: new RecordingGitRunner("c".repeat(40)),
      hostOS: HOST, modelFamilyResolver: resolver });
    const origin = await make().run({ script: PEER, scriptId: "b1", args: null, driverId: "fake", callerGrant: WRITE, profiles: PROFILES }, WRITE);
    const stamped = { answer: 42, __resolvedFamily: "anthropic", __observedFamily: "anthropic", __observedModel: "anthropic-a" };
    expect(origin.value).toEqual(stamped);
    driver.observedModel = "openai-b";
    const replayed = await make().resume(origin.runId, origin.capabilityToken, WRITE);
    expect(replayed.value).toEqual(stamped);
    expect(driver.dispatched).toHaveLength(1);
  });
});

describe("M6: the review receipt binds the journaled candidate revision; a refused reviewing turn mints nothing", () => {
  const candidate = { revision: "rev-candidate-1", evidenceDigest: "sha-256:" + "a".repeat(64) };
  const reviewer = (observedModel: string) => {
    const driver = new SwitchingDriver(observedModel);
    Object.defineProperty(driver, "id", { value: "opencode" });
    Object.assign(driver, { dispatch: async (req: DispatchRequest): Promise<Settlement> => ({ opId: req.opId, outcome: "value",
      value: { verdict: "pass" }, usage: {}, sideEffect: "none", outputSource: "native", raw: {}, observedModel }) });
    const workRoot = freshWorkRoot("m6-review");
    return { workRoot, supervisor: new Supervisor({ workRoot, drivers: { opencode: driver }, gitRunner: new RecordingGitRunner("c".repeat(40)),
      hostOS: HOST, modelFamilyResolver: resolver }) };
  };

  test("changing ONLY the claimed revision (digest kept) fails verification", async () => {
    const { workRoot, supervisor } = reviewer("openai-reviewer");
    const result = await supervisor.run({ script: `async function run(){ return await agent('review', { review: ${JSON.stringify(candidate)} }); }`,
      scriptId: "m6", args: null, driverId: "opencode", callerGrant: WRITE }, WRITE);
    const receipt = supervisor.reviewReceiptOf(result.runId, result.capabilityToken, `${result.runId}-call-0`)!;
    expect(receipt).toBeDefined();
    const { JournalReviewVerifier } = await import("../src/supervisor/review-receipt.ts");
    expect(await new JournalReviewVerifier(workRoot).verify(receipt)).toMatchObject({ verified: true });
    const rebound = { ...receipt, candidate: { ...receipt.candidate, revision: "rev-candidate-2" } };
    expect(await new JournalReviewVerifier(workRoot).verify(rebound)).toMatchObject({ verified: false });
  });

  test("a peer reviewing turn refused by its observed family leaves no receipt", async () => {
    const { supervisor } = reviewer("anthropic-reviewer");
    const script = `async function run(){ return await agent('review', { profile: 'reviewer', peer: 'producer', review: ${JSON.stringify(candidate)} }); }`;
    const result = await supervisor.run({ script, scriptId: "m6", args: null, driverId: "opencode", callerGrant: WRITE, profiles: PROFILES }, WRITE);
    expect(result.value).toBeNull();
    expect(supervisor.reviewReceiptOf(result.runId, result.capabilityToken, `${result.runId}-call-0`)).toBeUndefined();
  });
});

/** A fenced writer whose transport reports a scripted observed model. */
class ObservedWriter implements AgentDriver {
  readonly id = "writer";
  readonly version = "1.0.0";
  readonly launch = "in-process" as const;
  readonly requiresFencedCapture = true;
  constructor(private readonly inner: RecordingWriterDriver, private readonly observedModel: string) {}
  async capability(ctx: DriverContext): Promise<CapabilityRecord> { return this.inner.capability(ctx); }
  async dispatch(req: DispatchRequest): Promise<Settlement> {
    return { ...(await this.inner.dispatch(req)), observedModel: this.observedModel };
  }
  async cancel(opId: string): Promise<CancelResult> { return this.inner.cancel(opId); }
}

const PERMIT = [{ path: "answer.txt", kinds: ["add"] as const }];
const fence = { observe: (a: OperationAssignment) => ({ runId: a.runId, opId: a.opId, attemptId: a.attemptId,
  observation: "terminated" as const, evidenceDigest: digest(["b1-fence", a.attemptId]) }) };

async function peerWriter(label: string, observedModel: string) {
  const run = makeWriterRun(label, { writers: { write: { files: { "answer.txt": "four\n" }, value: "four", sideEffect: "written" } } });
  const checker = new StubChecker(() => passResult({ checked: "answer.txt" }));
  const supervisor = new Supervisor({
    workRoot: run.workRoot, drivers: { writer: new ObservedWriter(run.driver, observedModel) }, gitRunner: new SpawnGitRunner(),
    repoDir: run.repo, hostOS: HOST, checkerRunner: checker, modelFamilyResolver: resolver,
    commitServiceFactory: ({ journal, repository }) =>
      new FixtureCommitService(journal, repository, new TrustedWriterVerification(repository, checker), fence),
  });
  const options = { ...(JSON.parse(writeOptions(PERMIT, digest("checker"))) as object), profile: "producer", peer: "reviewer" };
  const result = await supervisor.run({ script: `async function run(){ return await agent('write', ${JSON.stringify(options)}); }`,
    scriptId: label, args: null, driverId: "writer", callerGrant: WRITER_GRANT, profiles: PROFILES }, WRITER_GRANT);
  const opId = `${result.runId}-call-0`;
  const merge = supervisor.verifiedMergeSet(result.runId, result.capabilityToken);
  let destinationMoved = false;
  if (merge.commits.length > 0) {
    const merged = await supervisor.merge(result.runId, result.capabilityToken,
      { commitIds: [...merge.commits], destination: "integration", expectedIntegrationBase: run.base }, { writerGrant: WRITER_GRANT });
    destinationMoved = merged.merged;
  }
  return { run, result, opId, kinds: run.commitKinds(result.runId, opId), tip: run.assignedTip(result.runId), merge, destinationMoved };
}

describe("B1: a family-refused fenced writer publishes nothing", () => {
  // Plain: 840 / 798 / 799 ms on Windows, 93 ms on WSL2; spawns processes.
  test.if(HAVE_GIT)("a writer whose observed family differs captures nothing; its assigned ref and the destination stay unchanged", async () => {
    const refused = await peerWriter("b1-writer-refused", "openai-b");
    expect(refused.result.value).toBeNull();
    expect(refused.kinds).toEqual(["run-open", "dispatch"]);
    expect(refused.tip).toBe(refused.run.base);
    expect(refused.merge.commits).toEqual([]);
    expect(refused.destinationMoved).toBe(false);
    expect(() => refused.run.git(["rev-parse", "--verify", "refs/heads/integration"])).toThrow();
  }, 60_000);

  // Plain: 4330 / 4240 / 4252 ms on Windows, 306 ms on WSL2; spawns processes.
  test.if(HAVE_GIT)("the agreeing control publishes and merges", async () => {
    const accepted = await peerWriter("b1-writer-accepted", "anthropic-a");
    expect(accepted.result.status).toBe("completed");
    expect(accepted.kinds).toContain("publication");
    expect(accepted.tip).not.toBe(accepted.run.base);
    expect(accepted.destinationMoved).toBe(true);
  }, 60_000);
});
