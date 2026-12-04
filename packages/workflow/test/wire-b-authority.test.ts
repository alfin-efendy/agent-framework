// Review M2 (turn half; spec 6.6, plan 1.1 item 9c): a credential-created child's turn is
// EXACTLY its parent's. A parent with no turn leaves the child with none: a turn named
// in the child request is cleared on both child APIs (createChildRun, createDetachedChild).

import { describe, expect, spyOn, test } from "bun:test";
import { FakeDriver } from "../src/drivers/fake.ts";
import { MergeJournalView } from "../src/commit-service.ts";
import { HAVE_GIT, WRITER_GRANT, makeWriterRun, writeScript } from "../../../tests/fixtures/git-double/writer-run.ts";
import { RecordingGitRunner } from "./support/git-runner.ts";
import { freshWorkRoot } from "./helpers.ts";
import { heldDriver, liveParent } from "./_confined-doubles.ts";
import { Supervisor, workspaceWriteGrant, type Grant } from "../src/index.ts";

const WRITE: Grant = workspaceWriteGrant();
const ONE = "async function run(){ return await agent('x'); }";

function supervisorFor(label: string, held = heldDriver()) {
  return new Supervisor({ workRoot: freshWorkRoot(label), drivers: { fake: new FakeDriver(), [held.driver.id]: held.driver },
    gitRunner: new RecordingGitRunner("c".repeat(40)), hostOS: process.platform === "win32" ? "windows" : "linux" });
}

describe("N2: verified-set membership is rechecked under the merge lock", () => {
  // Plain: 3881 / 3523 / 3660 ms on Windows, 265 ms on WSL2; spawns processes.
  test.if(HAVE_GIT)("an assigned ref moved between the selection and the locked publication refuses the merge", async () => {
    const run = makeWriterRun("wb-n2", { writers: { write: { files: { "answer.txt": "four\n" }, value: "four", sideEffect: "written" } } });
    const result = await run.supervisor.run({ script: writeScript("write", [{ path: "answer.txt", kinds: ["add"] }]), scriptId: "n2",
      args: null, driverId: "writer", callerGrant: WRITER_GRANT }, WRITER_GRANT);
    const selected = run.supervisor.verifiedMergeSet(result.runId, result.capabilityToken).commits;
    expect(selected).toHaveLength(1);
    const branch = (run.commitJournal(result.runId, `${result.runId}-call-0`).readAll()
      .find((row) => row.kind === "dispatch" && "format" in row) as { assignment: { branch: string } }).assignment.branch;
    // The ref moves AFTER the unlocked selection, right before the locked check-and-publish.
    const withOwner = MergeJournalView.prototype.withOwner;
    const spy = spyOn(MergeJournalView.prototype, "withOwner").mockImplementation(function (this: MergeJournalView, work: Parameters<typeof withOwner>[0]) {
      const rogue = run.git(["commit-tree", run.treeOf(run.base), "-p", run.base, "-m", "rogue"]);
      run.git(["update-ref", `refs/heads/${branch}`, rogue]);
      return withOwner.call(this, work);
    } as typeof withOwner);
    let merged;
    try {
      merged = await run.supervisor.merge(result.runId, result.capabilityToken,
        { commitIds: [...selected], destination: "integration", expectedIntegrationBase: run.base }, { writerGrant: WRITER_GRANT });
    } finally {
      spy.mockRestore();
    }
    expect(merged).toMatchObject({ merged: false, code: "merge-unverified" });
    expect(() => run.git(["rev-parse", "--verify", "refs/heads/integration"])).toThrow();
  }, 60_000);
});

describe("M2: a credential child never carries a request-supplied turn", () => {
  test("createChildRun clears a supplied turn when the parent has none", async () => {
    const held = heldDriver();
    const supervisor = supervisorFor("wb-m2-child", held);
    // The parent EXECUTES while the child is created (the active-parent rule).
    const parent = await liveParent(supervisor as never, held, WRITE);
    const child = await supervisor.createChildRun(parent.credential.token,
      { script: ONE, scriptId: "c", args: null, driverId: "fake", turnIdentity: "foreign-turn", budgetTotal: 5 }, WRITE);
    expect(child.status).toBe("completed");
    expect(supervisor.admissionOwnership().has("foreign-turn")).toBe(false);
    expect((await parent.finish()).status).toBe("completed");
  });

  test("createDetachedChild clears a supplied turn when the parent has none", async () => {
    const held = heldDriver();
    const supervisor = supervisorFor("wb-m2-detached", held);
    const parent = await liveParent(supervisor as never, held, WRITE);
    const created = await supervisor.createDetachedChild(parent.credential.token,
      { script: ONE, scriptId: "c", driverId: "fake", turnIdentity: "foreign-detached-turn", budgetTotal: 5 } as never, WRITE, async () => {});
    await created.completion;
    expect(supervisor.admissionOwnership().has("foreign-detached-turn")).toBe(false);
    expect((await parent.finish()).status).toBe("completed");
  });

  test("both child APIs refuse a parent whose execution has ENDED (typed parent-not-active, zero child runs)", async () => {
    const held = heldDriver();
    const supervisor = supervisorFor("wb-m2-ended", held);
    const parent = await liveParent(supervisor as never, held, WRITE);
    expect((await parent.finish()).status).toBe("completed");
    const before = (await supervisor.runRegistry().list()).length;
    await expect(supervisor.createChildRun(parent.credential.token, { script: ONE, scriptId: "c", args: null, driverId: "fake" }, WRITE))
      .rejects.toMatchObject({ envelope: { code: "parent-not-active" } });
    await expect(supervisor.createDetachedChild(parent.credential.token, { script: ONE, scriptId: "c", driverId: "fake" } as never, WRITE,
      async () => {})).rejects.toMatchObject({ envelope: { code: "parent-not-active" } });
    expect((await supervisor.runRegistry().list()).length).toBe(before);
  });
});
