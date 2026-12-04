// Offline strict-prefix replay. The committed references describe the journal
// prefix at each fault. Same-run replay reads the origin's authoritative files
// and retained Git objects in its own external work root.

import { FakeDriver } from "../../packages/workflow/src/drivers/fake.ts";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import {
  ControlError,
  Journal,
  Supervisor,
  recordsOfKind,
  workspaceWriteGrant,
} from "@afw/workflow";
import { HermeticGitRunner } from "../acceptance/lib/git.ts";
import {
  FIXED_RUNID,
  WRITER_READER_CHANGED,
  WRITER_READER_RECORDED,
  journalsRoot,
  recordCase,
  tamperDriverVersion,
  toJsonl,
  writerReaderDriver,
} from "./record-journals.ts";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

type Recording = Awaited<ReturnType<typeof recordCase>>;
const call0 = `${FIXED_RUNID}-call-0`;
const call1 = `${FIXED_RUNID}-call-1`;

function expectReference(origin: Recording, relativeDir: string): void {
  const dir = path.join(journalsRoot(), relativeDir);
  expect(toJsonl(origin.records)).toBe(readFileSync(path.join(dir, "journal.jsonl"), "utf8"));
  expect(origin.request).toEqual(JSON.parse(readFileSync(path.join(dir, "request.json"), "utf8")));
}

function resumer(origin: Recording, label: string) {
  const driver = new FakeDriver({ counterPath: path.join(origin.workRoot, `dispatches-${label}.log`) });
  const supervisor = new Supervisor({
    workRoot: origin.workRoot,
    repoDir: origin.repoDir,
    gitRunner: new HermeticGitRunner(path.join(origin.workRoot, `git-${label}`)),
    drivers: { fake: driver },
  });
  return { supervisor, driver };
}

describe("strict-prefix replay against recorded journals (fake driver, offline)", () => {
  // Plain: 1117 / 1146 / 1203 ms on Windows, 508 ms on WSL2; spawns processes.
  test("the zero-repeat recordings stop after settling call-0", async () => {
    const current = await recordCase("interrupted");
    const previous = await recordCase("interrupted-old");
    expectReference(current, "zero-repeat-dispatch/good");
    expectReference(previous, "zero-repeat-dispatch/bad");
    // The two recordings differ only in call-0's driver version. Spec 6.1 (Input identity)
    // hashes the driver version into the recorded input identity, so that derived digest
    // differs too: compare without it, then require that it changed with the version.
    const withoutInputDigest = (records: Recording["records"]) => records.map(record => {
      if (record.kind !== "dispatch") return record;
      const { inputDigest: _inputDigest, ...rest } = record as typeof record & { inputDigest?: string };
      return rest;
    });
    expect(withoutInputDigest(previous.records)).toEqual(withoutInputDigest(tamperDriverVersion(current.records)));
    const call0Digest = (origin: Recording) => (recordsOfKind(origin.records, "dispatch")
      .find(r => r.callIdentity === "call-0") as { inputDigest?: string } | undefined)?.inputDigest;
    expect(call0Digest(current)).toMatch(/^[0-9a-f]{64}$/);
    expect(call0Digest(previous)).toMatch(/^[0-9a-f]{64}$/);
    expect(call0Digest(previous)).not.toBe(call0Digest(current));
    for (const origin of [current, previous]) {
      expect(origin.status).toBe("interrupted");
      expect(origin.dispatchedOpIds).toEqual([call0]);
      expect(recordsOfKind(origin.records, "settle").map(r => r.opId)).toEqual([call0]);
    }
  }, 30_000);

  // Plain: 1622 / 1607 / 1578 ms on Windows, 223 ms on WSL2; spawns processes.
  test("two independent resumes admit one owner; only a changed driver repeats call-0", async () => {
    // A changed driver re-runs call-0 under a NEW authorization, which spec 6.1 (Input
    // identity: "A new authorization issues a distinct id") gives a distinct dispatch
    // generation of the same logical position: `<run>-call-0-g-<uuid>`, never the
    // recorded positional id. The never-dispatched call-1 keeps its positional id.
    const regeneratedCall0 = new RegExp(`^${call0}-g-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`);
    for (const [scenario, fixture, expectedDispatches] of [
      ["interrupted", "good", [call1]],
      ["interrupted-old", "bad", [regeneratedCall0, call1]],
    ] as const) {
      const origin = await recordCase(scenario);
      expectReference(origin, `zero-repeat-dispatch/${fixture}`);
      const racers = [resumer(origin, "a"), resumer(origin, "b")];
      const results = await Promise.allSettled(racers.map(({ supervisor }) =>
        supervisor.resume(FIXED_RUNID, origin.capabilityToken, workspaceWriteGrant())));
      const winningIndex = results.findIndex(result => result.status === "fulfilled");
      expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
      const winner = results[winningIndex]!;
      const losingIndex = 1 - winningIndex;
      const loser = results[losingIndex]!;
      if (winner.status !== "fulfilled" || loser.status !== "rejected") {
        throw new Error("expected one completed resume and one rejected contender");
      }
      expect(loser.reason).toBeInstanceOf(ControlError);
      expect((loser.reason as ControlError).envelope.code).toBe("run-locked");
      expect(racers[losingIndex]!.driver.dispatchedOpIds()).toEqual([]);
      expect(winner.value.status).toBe("completed");
      expect(winner.value.value).toEqual(["fake:one", "fake:two"]);
      expect(origin.dispatchedOpIds).toEqual([call0]);
      const dispatched = racers[winningIndex]!.driver.dispatchedOpIds();
      expect(dispatched).toHaveLength(expectedDispatches.length);
      expectedDispatches.forEach((expected, index) => {
        if (typeof expected === "string") expect(dispatched[index]).toBe(expected);
        else expect(dispatched[index]).toMatch(expected);
      });
    }
  }, 30_000);

  // Plain: 515 / 498 / 498 ms on Windows, 71 ms on WSL2; spawns processes.
  test("the changed-writer references match a fresh recording and the documented driver change", async () => {
    const origin = await recordCase("full");
    expectReference(origin, "changed-writer/good");
    expectReference({ ...origin, records: tamperDriverVersion(origin.records) }, "changed-writer/bad");
  }, BUDGET_30_S);

  async function runReplay(origin: Recording, variant: "good" | "bad", script: string, runId: string) {
    const { workRoot, repoDir, git } = origin;
    const driver = writerReaderDriver(path.join(workRoot, `dispatches-${runId}.log`));
    const supervisor = new Supervisor({ workRoot, repoDir, drivers: { fake: driver }, gitRunner: git });
    const records = new Journal(path.join(journalsRoot(), "changed-writer", variant, "journal.jsonl")).readAll();
    const result = await supervisor.run(
      { script, scriptId: "writer-reader", args: null, driverId: "fake", callerGrant: workspaceWriteGrant(), runId },
      workspaceWriteGrant(),
      { records },
    );
    expect(result.status).toBe("completed");
    return { value: result.value, dispatched: driver.dispatchedOpIds() };
  }

  // Plain: 1560 / 1510 / 1580 ms on Windows, 220 ms on WSL2; spawns processes.
  test("changing only the writer re-dispatches the writer and reader; the reader observes its new value", async () => {
    const origin = await recordCase("full");
    expect(await runReplay(origin, "good", WRITER_READER_CHANGED, "cw-good")).toEqual({
      value: ["written-v2", "read-of-v2"], dispatched: ["cw-good-call-0", "cw-good-call-1"],
    });
    expect(await runReplay(origin, "good", WRITER_READER_RECORDED, "cw-unchanged")).toEqual({
      value: ["written-v1", "read-of-v1"], dispatched: [],
    });
    expect(await runReplay(origin, "bad", WRITER_READER_RECORDED, "cw-bad")).toEqual({
      value: ["written-v1", "read-of-v1"], dispatched: ["cw-bad-call-0", "cw-bad-call-1"],
    });
  }, 30_000);

  // Plain: 1569 / 1569 / 1679 ms on Windows, 216 ms on WSL2; spawns processes.
  test("both faults retain the checked artifact on the assigned branch; only the later fault leaves a receipt", async () => {
    const bytes = Buffer.from("alpha\nbeta\ngamma\n");
    for (const fault of ["effect-after", "effect-before"] as const) {
      const origin = await recordCase(fault);
      const after = fault === "effect-after";
      expectReference(origin, after ? "crash-after-effect" : "crash-after-effect/before");
      expect(origin.status).toBe("interrupted");
      expect(origin.dispatchedOpIds).toEqual([call0, call1]);
      expect(recordsOfKind(origin.records, "settle").map(r => r.opId)).toEqual([call0]);

      const branch = `afw/${FIXED_RUNID}/main`;
      const git = origin.git;
      const tip = await git.run(["show-ref", "--hash", "--verify", `refs/heads/${branch}`], origin.repoDir);
      expect(tip.code).toBe(0);
      const commit = tip.stdout.trim();
      const blob = await git.run(["cat-file", "blob", `${commit}:effect-artifact.txt`], origin.repoDir);
      expect(blob.code).toBe(0);
      expect(blob.stdoutBytes).toBeDefined();
      expect(Buffer.from(blob.stdoutBytes!)).toEqual(bytes);

      if (after) {
        const receipt = origin.receipt;
        expect(receipt).toBeDefined();
        expect(receipt).toMatchObject({
          opId: call1, callIdentity: "call-1", value: "B", artifactPath: "effect-artifact.txt",
          branch, commit, checkerReceipt: {
            outcome: "pass", evidenceLevel: "verified", revision: 1,
            digest: "sha-256:" + createHash("sha256").update(bytes).digest("hex"),
          },
        });
        const reference = JSON.parse(readFileSync(path.join(journalsRoot(), "crash-after-effect", "receipt.json"), "utf8"));
        expect(receipt).toEqual(reference);
      } else {
        expect(origin.receipt).toBeUndefined();
      }
    }
  }, 30_000);

  // Plain: 2146 / 2218 / 2204 ms on Windows, 279 ms on WSL2; spawns processes.
  test("a fresh supervisor reconciles the after-receipt fault as done and the before-receipt fault as blocked with zero dispatches", async () => {
    for (const fault of ["effect-after", "effect-before"] as const) {
      const origin = await recordCase(fault);
      const after = fault === "effect-after";
      expectReference(origin, after ? "crash-after-effect" : "crash-after-effect/before");
      const { supervisor, driver } = resumer(origin, "effect");
      const result = await supervisor.resume(FIXED_RUNID, origin.capabilityToken, workspaceWriteGrant());
      expect(driver.dispatchedOpIds()).toEqual([]);
      expect(result.status).toBe(after ? "completed" : "blocked");
      expect(result.blockedOps).toEqual(after ? [] : [call1]);
      if (after) expect(result.value).toEqual(["A", "B"]);

      const records = new Journal(path.join(origin.workRoot, "runs", FIXED_RUNID, "journal.jsonl")).readAll();
      const reconciles = recordsOfKind(records, "reconcile");
      expect(reconciles.map(r => [r.opId, r.resolution])).toEqual([[call1, after ? "done" : "blocked"]]);
      if (after) {
        const receipt = origin.receipt!;
        expect(reconciles[0]).toMatchObject({
          receipt: { branch: receipt.branch, commit: receipt.commit, checkerReceipt: receipt.checkerReceipt },
          backendHandle: receipt.backendHandle,
        });
      }
    }
  }, 30_000);
});
