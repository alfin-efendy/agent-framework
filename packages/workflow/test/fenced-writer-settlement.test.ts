// Integration proof for the §7.3/§7.4 trusted-side commit service wired into the
// supervisor's live writer settlement (the keystone this wave lands). A recording
// writer is driven end-to-end through `supervisor.run`; the supervisor derives the
// assignment from the agent() write surface, binds it before dispatch, and settles via
// capture -> trusted verify -> publish. A worker's pass / no-effect / scope claim is
// never trusted. (The conformance fixtures F47/F48/F49 assert the same through the
// shared harness; this file iterates the integration itself.)

import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { InjectedFault, Journal } from "../src/journal/journal.ts";
import {
  HAVE_GIT,
  StubChecker,
  failResult,
  makeWriterRun,
  show,
  revList,
  writeOptions,
  writeScript,
  WRITER_GRANT,
} from "../../../tests/fixtures/git-double/writer-run.ts";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_60_S = 60_000;
const BUDGET_90_S = 90_000;

const PERMIT = [{ path: "answer.txt", kinds: ["add"] as const }];
/**
 * The per-test budget of this suite's real git and child-process work: explicit, so it never
 * depends on the runner's default (5000 ms when `bun test` runs without `--timeout`).
 */
const REAL_GIT_TIMEOUT_MS = 30_000;

// Plain: 621 / 566 / 536 ms on Windows, 66 ms on WSL2; spawns processes.
test.if(HAVE_GIT)("an unresolved checker pin refuses even a clean writer before dispatch", async () => {
  const run = makeWriterRun("missing-checker", { writers: {} });
  await expect(run.supervisor.run({ script: writeScript("clean", PERMIT, "sha-256:" + "0".repeat(64)),
    scriptId: "missing-checker", args: null, driverId: "writer", callerGrant: WRITER_GRANT }, WRITER_GRANT))
    .rejects.toMatchObject({ envelope: { code: "writer-assignment-invalid" } });
  expect(run.driver.dispatched).toEqual([]);
}, REAL_GIT_TIMEOUT_MS);

// Plain: 3917 / 3760 / 3686 ms on Windows, 566 ms on WSL2; spawns processes.
test.if(HAVE_GIT)("a structured writer durably binds the repair rung and exact author schema", async () => {
  const payload = { answer: "four" };
  const schema = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] };
  const run = makeWriterRun("structured-writer", { writers: {
    repair: { files: { "answer.txt": "four\n" }, outputSource: "repair", value: payload },
  } });
  const result = await run.supervisor.run({
    script: `async function run(){ return await agent('repair', {...${writeOptions(PERMIT)}, schema: ${JSON.stringify(schema)}}); }`,
    scriptId: "structured-writer", args: null, driverId: "writer", callerGrant: WRITER_GRANT,
  }, WRITER_GRANT);
  expect(result.value).toEqual(payload);
  const opId = `${result.runId}-call-0`;
  expect(run.commitJournal(result.runId, opId).readAll().find((row) => row.kind === "dispatch"))
    .toMatchObject({ outputSource: "repair", options: { schema } });
  expect(run.runRecords(result.runId).find((row) => row.kind === "settle")).toMatchObject({ outputSource: "repair" });
  const resumed = await run.freshSupervisor().resume(result.runId, result.capabilityToken, WRITER_GRANT);
  expect(resumed.value).toEqual(payload);
  expect(run.driver.dispatched).toHaveLength(1);
}, BUDGET_60_S);

// Plain: 4728 / 3995 / 4358 ms on Windows, 331 ms on WSL2; spawns processes.
test.if(HAVE_GIT)("publication recovery preserves the accepted result-tool receipt", async () => {
  const value = { answer: "four" };
  const outputDigest = createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const run = makeWriterRun("recover-tool-accepted", { writers: {
    write: { files: { "answer.txt": "four\n" }, outputSource: "result-tool", value },
  } });
  const dispatch = run.driver.dispatch.bind(run.driver);
  run.driver.dispatch = async (req) => ({ ...await dispatch(req), resultToolReceipt: { attemptId: req.attemptId, outputDigest } });
  const append = Journal.prototype.appendSync;
  const cut = spyOn(Journal.prototype, "appendSync").mockImplementation(function (this: Journal, row) {
    if (row.kind === "settle" && !("format" in row)) throw new InjectedFault("before legacy settlement");
    append.call(this, row);
  });
  let first;
  try {
    first = await run.supervisor.run({
      script: `async function run(){ return await agent('write', {...${writeOptions(PERMIT)}, schema: true}); }`,
      scriptId: "recover-tool-accepted", args: null, driverId: "writer", callerGrant: WRITER_GRANT,
    }, WRITER_GRANT);
  } finally {
    cut.mockRestore();
  }
  expect(first.status).toBe("interrupted");
  const opId = `${first.runId}-call-0`;
  const fresh = run.freshSupervisor();
  expect((await fresh.resume(first.runId, first.capabilityToken, WRITER_GRANT)).value).toEqual(value);
  expect((await fresh.resume(first.runId, first.capabilityToken, WRITER_GRANT)).value).toEqual(value);
  expect(run.driver.dispatched).toHaveLength(1);
  expect(run.runRecords(first.runId).find((row) => row.kind === "settle")).toMatchObject({
    outputSource: "result-tool", resultToolReceipt: { attemptId: `${opId}-a1`, outputDigest },
  });
}, BUDGET_60_S);

// Plain: 4028 / 3652 / 3607 ms on Windows, 280 ms on WSL2; spawns processes.
test.if(HAVE_GIT)("trusted capture overrides a false no-effect claim and publishes the verified commit", async () => {
  const run = makeWriterRun("int-pass", { writers: { "write the answer": { files: { "answer.txt": "four\n" }, value: "four", sideEffect: "none" } } });
  const result = await run.supervisor.run(
    { script: writeScript("write the answer", PERMIT), scriptId: "w", args: null, driverId: "writer", callerGrant: WRITER_GRANT },
    WRITER_GRANT,
  );
  expect(result.status).toBe("completed");
  expect(result.value).toBe("four");
  const opId = `${result.runId}-call-0`;
  expect(run.commitKinds(result.runId, opId)).toEqual(["run-open", "dispatch", "writer-fenced", "candidate", "receipt", "publication"]);
  const tip = run.assignedTip(result.runId);
  expect(tip).not.toBe(run.base);
  const merge = await run.mergeService(result.runId, opId).merge({ integrationBase: run.base, destination: "integration", commits: [tip] });
  expect(merge.merged).toBe(true);
  expect(show(run.repo, "integration:answer.txt")).toBe("four");
  if (merge.merged) {
    expect(revList(run.repo, `${run.base}..${merge.commit}`).filter((c) => c !== merge.commit)).toEqual([tip]);
  }
}, BUDGET_60_S);

// Plain: 2422 / 2131 / 2223 ms on Windows, 171 ms on WSL2; spawns processes.
test.if(HAVE_GIT)("a failing checker (despite a worker pass claim) issues no receipt and leaves the ref at base", async () => {
  const run = makeWriterRun("int-fail", {
    writers: { "write": { files: { "answer.txt": "four\n" }, value: "four", sideEffect: "written" } },
    checker: new StubChecker(() => failResult(1, { reason: "assertion-failed" })),
  });
  await expect(run.supervisor.run(
    { script: writeScript("write", PERMIT), scriptId: "w", args: null, driverId: "writer", callerGrant: WRITER_GRANT },
    WRITER_GRANT,
  )).rejects.toThrow();
  const runId = run.runIds()[0]!;
  const opId = `${runId}-call-0`;
  expect(run.commitKinds(runId, opId)).toEqual(["run-open", "dispatch", "writer-fenced", "candidate", "verification-denied"]);
  expect(run.assignedTip(runId)).toBe(run.base);
}, REAL_GIT_TIMEOUT_MS);

// Plain: 6904 / 5456 / 5842 ms on Windows, 403 ms on WSL2; spawns processes.
test.if(HAVE_GIT)("an unexpected in-checkout file denies the whole candidate before the checker; a valid sibling still merges", async () => {
  const run = makeWriterRun("int-scope", {
    writers: {
      both: { files: { "answer.txt": "four\n", "sneak.txt": "exfiltrate\n" }, sideEffect: "written" },
      "answer-only": { files: { "answer.txt": "four\n" }, sideEffect: "written" },
    },
  });
  await expect(run.supervisor.run(
    { script: writeScript("both", PERMIT), scriptId: "w", args: null, driverId: "writer", callerGrant: WRITER_GRANT },
    WRITER_GRANT,
  )).rejects.toThrow(/scope-denied/);
  expect(run.checker.ran).toBe(false);
  const deniedRun = run.runIds()[0]!;
  const deniedOp = `${deniedRun}-call-0`;
  expect(run.assignedTip(deniedRun)).toBe(run.base);
  // The WHOLE delta was captured into one quarantined candidate (spec 7.3 step 2, F48) and
  // verification denied it as scope-denied, naming the candidate and the violating path;
  // it is never promoted: no receipt, no publication.
  const rows = run.commitJournal(deniedRun, deniedOp).readAll();
  const candidate = rows.find((row) => row.kind === "candidate") as { candidateId?: string } | undefined;
  expect(candidate?.candidateId).toMatch(/^[0-9a-f]{40,64}$/);
  expect(run.quarantineRefs()).toBe(candidate!.candidateId!);
  expect(show(run.repo, `${candidate!.candidateId}:sneak.txt`)).toBe("exfiltrate");
  const denial = rows.find((row) => row.kind === "verification-denied") as
    { candidateId?: string; outcome?: string; evidence?: { violations?: { path: string | null }[] } } | undefined;
  expect(denial).toMatchObject({ candidateId: candidate!.candidateId, outcome: "scope-denied" });
  expect(denial?.evidence?.violations?.map((v) => v.path)).toEqual(["sneak.txt"]);
  expect(run.commitKinds(deniedRun, deniedOp)).not.toContain("receipt");
  expect(run.commitKinds(deniedRun, deniedOp)).not.toContain("publication");

  // A valid sibling writer publishes; the merge contains exactly its change, not the denied one.
  const sibling = await run.supervisor.run(
    { script: writeScript("answer-only", PERMIT), scriptId: "w", args: null, driverId: "writer", callerGrant: WRITER_GRANT },
    WRITER_GRANT,
  );
  expect(sibling.status).toBe("completed");
  const sibOp = `${sibling.runId}-call-0`;
  const sibTip = run.assignedTip(sibling.runId);
  const merge = await run.mergeService(sibling.runId, sibOp).merge({ integrationBase: run.base, destination: "integration", commits: [sibTip] });
  expect(merge.merged).toBe(true);
  expect(show(run.repo, "integration:answer.txt")).toBe("four");
  // The quarantined, denied candidate never reaches the integration tree.
  expect(run.git(["ls-tree", "-r", "--name-only", "integration"]).split("\n")).not.toContain("sneak.txt");
}, BUDGET_90_S);
