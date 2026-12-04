// W6-WIRE-B item 2 (spec 6.6; plan 1.1 item 8 (ii)): an operation re-homed into a FRESH
// checkout after a revoked writer tainted the run's checkout records that checkout in its
// durable dispatch record. A resume binds the op to the recorded fresh checkout (instead
// of blocking it fail-closed) and later work continues there — never in the tainted one.
//
// The durable taint of a run's OWN checkout comes from restoring the revocation of a
// writer that was dispatched in that checkout (the layout before private writer
// checkouts). The test writes that revoked writer's journals through the public
// `Journal` API, then drives the supervisor through two crash/resume cycles.

import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { makeErrorEnvelope } from "@afw/mcp-kit";
import type { CapabilityRecord, JournalRecord } from "@afw/schemas";
import { fakeTemplate } from "../src/capability.ts";
import { effectIdentity, logicalCallIdentity } from "../src/journal/identities.ts";
import {
  InjectedFault, Journal, type AgentDriver, type CancelResult, type DispatchRequest, type DriverContext, type Settlement,
} from "../src/index.ts";
import { HAVE_GIT, WRITER_GRANT, digest, makeWriterRun } from "../../../tests/fixtures/git-double/writer-run.ts";

const FORMAT = "afw-journal/phase-1" as const;

/** An in-process reader recording the checkout each prompt was dispatched in. */
class CheckoutReader implements AgentDriver {
  readonly id = "reader";
  readonly version = "1.0.0";
  readonly launch = "in-process" as const;
  readonly checkouts: Array<{ prompt: string; path: string }> = [];
  async capability(ctx: DriverContext): Promise<CapabilityRecord> { return fakeTemplate(ctx.hostOS, ctx.model); }
  async dispatch(req: DispatchRequest): Promise<Settlement> {
    this.checkouts.push({ prompt: req.prompt, path: req.worktree.path });
    return { opId: req.opId, outcome: "value", value: `read-${req.prompt}`, usage: {}, sideEffect: "none", outputSource: "text", raw: {} };
  }
  async cancel(opId: string): Promise<CancelResult> { return { opId, cancelled: "best-effort" }; }
}

/** Write a revoked writer that was dispatched in the run's own checkout (legacy layout) into both journals. */
function revokedWriterInRunCheckout(workRoot: string, repo: string, runId: string): void {
  const dir = path.join(workRoot, "runs", runId);
  const assigned = JSON.parse(readFileSync(path.join(dir, "worktree.json"), "utf8")) as {
    binding: { path: string; baseCommit: string; owner: string }; branch: string };
  const capabilityDigest = (JSON.parse(readFileSync(path.join(dir, "capability.json"), "utf8")) as { digest: string }).digest;
  const opId = `${runId}-call-0`;
  const attemptId = `${opId}-a1`;
  const worktree = { path: assigned.binding.path, owner: runId, baseCommit: assigned.binding.baseCommit };
  const failure = makeErrorEnvelope({ code: "run-stopped", message: "the writer was stopped", remediation: "await its fence", retriable: true });
  const legacy = new Journal(path.join(dir, "journal.jsonl"));
  legacy.appendSync({ kind: "dispatch", opId, callIdentity: "call-0", driver: "writer", driverVersion: "1.0.0", model: "m", effort: "medium",
    prompt: "legacy-write", options: {}, attachments: [], worktree } as JournalRecord);
  legacy.appendSync({ kind: "settle", opId, failure, usage: {}, sideEffect: "pending", outputSource: "text", settlementOrder: 0 } as JournalRecord);
  const commitFile = path.join(dir, "commits", opId, "journal.jsonl");
  mkdirSync(path.dirname(commitFile), { recursive: true });
  const commits = new Journal(commitFile, repo);
  const argsIdentity = digest({});
  commits.appendSync({ format: FORMAT, kind: "run-open", runId, script: { id: "legacy", hash: digest("legacy-write") }, args: {}, argsIdentity,
    callerGrant: WRITER_GRANT, projectPolicy: WRITER_GRANT, resolvedGrant: WRITER_GRANT, runCapabilityDigest: capabilityDigest } as unknown as JournalRecord);
  const position = { parentPath: "root", callSite: "0", occurrence: 0 };
  const deadlineAt = Date.now() + 60 * 60 * 1000;
  const assignment = { runId, opId, attemptId, branch: assigned.branch, expectedBase: worktree.baseCommit,
    permitted: [{ path: "answer.txt", kinds: ["add"] }], checker: { id: "check", revision: 1, digest: digest("checker") }, inputDigest: "", deadlineAt };
  const draft = { format: FORMAT, kind: "dispatch", runId, opId, attemptId, callIdentity: logicalCallIdentity(position),
    effectIdentity: effectIdentity(runId, position, 0), driver: "writer", driverVersion: "1.0.0", route: "local", model: "m", effort: "medium",
    prompt: "legacy-write", options: {}, attachments: [], worktree, resolvedGrant: WRITER_GRANT, outputSource: "text", deadlineAt,
    admissionOrder: 0, inputDigest: "", assignment };
  const inputDigest = Journal.inputDigest(argsIdentity, draft as never);
  commits.appendSync({ ...draft, inputDigest, assignment: { ...assignment, inputDigest } } as unknown as JournalRecord);
  const ids = { format: FORMAT, runId, opId, attemptId };
  commits.appendSync({ ...ids, kind: "revocation", cause: "stop", reason: "the run was stopped before the writer settled" } as unknown as JournalRecord);
  commits.appendSync({ ...ids, kind: "cancellation-request", driver: "writer" } as unknown as JournalRecord);
  commits.appendSync({ ...ids, kind: "settle", outputSource: "text", usage: {}, sideEffect: "pending", settlementOrder: 0, failure } as unknown as JournalRecord);
}

const READERS = "async function run(){ const a = await agent('r0', { driver: 'reader' }); const b = await agent('r1', { driver: 'reader' }); return [a, b]; }";

describe("item 2: a fresh checkout cut after a taint is recorded in the dispatch record", () => {
  // Plain: 1717 / 1632 / 1686 ms on Windows, 171 ms on WSL2; spawns processes.
  test.if(HAVE_GIT)("a resume after the taint binds the op to the recorded fresh checkout and later work continues there", async () => {
    const reader = new CheckoutReader();
    const run = makeWriterRun("wb-fresh", { writers: {}, extraDrivers: { reader }, maxConcurrency: 2 });
    const origin = await run.supervisor.run({ script: "async function run(){ return 'origin'; }", scriptId: "fresh", args: null,
      driverId: "reader", callerGrant: WRITER_GRANT }, WRITER_GRANT);
    const { runId, capabilityToken } = origin;
    revokedWriterInRunCheckout(run.workRoot, run.repo, runId);
    const main = (JSON.parse(readFileSync(path.join(run.workRoot, "runs", runId, "worktree.json"), "utf8")) as { binding: { path: string } }).binding.path;

    // Execution 2: the restored revocation taints the run checkout, so r0 is re-homed into a
    // FRESH checkout; the supervisor then crashes before r1's dispatch is recorded.
    const appendSync = Journal.prototype.appendSync;
    const spy = spyOn(Journal.prototype, "appendSync").mockImplementation(function (this: Journal, record: JournalRecord) {
      if (record.kind === "dispatch" && !("format" in record) && record.callIdentity === "call-1") throw new InjectedFault("crash before r1");
      return appendSync.call(this, record);
    });
    let second;
    try {
      second = await run.freshSupervisor().resume(runId, capabilityToken, WRITER_GRANT, { revisedScript: READERS });
    } finally {
      spy.mockRestore();
    }
    expect(second.status).toBe("interrupted");
    expect(reader.checkouts).toHaveLength(1);
    const fresh = reader.checkouts[0]!.path;
    expect(fresh).not.toBe(main);
    expect(path.basename(fresh)).toMatch(/^fresh-[0-9]+-[0-9a-f]{8}$/);
    const recorded = run.runRecords(runId).find((row) => row.kind === "dispatch" && row.callIdentity === "call-0" && row.driver === "reader") as
      { options?: Record<string, unknown>; worktree?: { path?: string } } | undefined;
    expect(recorded?.worktree?.path).toBe(fresh);
    expect(recorded?.options?.["__afwFreshCheckout"]).toBe(path.basename(fresh));

    // Execution 3 (restart): r0 is reused from the recorded fresh checkout — never blocked —
    // and r1 runs live in that same recorded checkout, never in the tainted run checkout.
    const third = await run.freshSupervisor().resume(runId, capabilityToken, WRITER_GRANT, { revisedScript: READERS });
    expect(third.status).toBe("completed");
    expect(third.value).toEqual(["read-r0", "read-r1"]);
    expect(reader.checkouts.map((entry) => entry.prompt)).toEqual(["r0", "r1"]);
    expect(reader.checkouts[1]!.path).toBe(fresh);
  }, 90_000);
});
