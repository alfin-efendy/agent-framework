// The worker execution boundary (spec section 9.6), exercised offline with the
// in-process test double. The real OS enforcement (restricted Windows Job Object
// under a low-privilege account) is proven by the acceptance task (T11); here we
// prove the policy the double and the real boundary share — grant-conditioned
// writable roots (none under read-only), default-deny egress except the broker,
// brokered callbacks, the two probe receipts — AND the restricted-dispatch
// contract: the boundary must be ESTABLISHED (its probes denied, receipts
// present) before any worker is launched, and a run whose boundary cannot be
// established is refused fail-closed with zero dispatch. The real boundary
// refuses to construct off the acceptance runner (fail closed), never downgrading.

import { describe, expect, test } from "bun:test";
import {
  TestDoubleBoundary,
  WindowsJobObjectBoundary,
  BoundaryUnavailableError,
  ControlError,
  readOnlyGrant,
  workspaceWriteGrant,
  type BoundaryConfig,
  type Grant,
  type WorkerExecutionBoundary,
} from "../src/index.ts";
import { Journal, recordsOfKind } from "../src/index.ts";
import * as path from "node:path";
import { makeHarness, syntheticPath } from "./helpers.ts";

const WT = syntheticPath("worktrees", "run-1", "main");
const OUTSIDE = syntheticPath("elsewhere", "sentinel.txt");

function config(grant: Grant = workspaceWriteGrant()): BoundaryConfig {
  return {
    grant,
    worktreePath: WT,
    brokerEndpoint: "127.0.0.1:52001",
    workerAccount: "afw-worker",
    jobObject: "afw-job-run-1",
  };
}

describe("worker execution boundary (test double)", () => {
  test("a write grant allows the worktree and denies outside it, with an executor receipt", () => {
    const boundary = new TestDoubleBoundary(config(workspaceWriteGrant()));
    expect(boundary.writableRoots().length).toBe(1);
    expect(boundary.authorizeWrite(syntheticPath("worktrees", "run-1", "main", "file.txt")).allowed).toBe(true);
    const outside = boundary.authorizeWrite(OUTSIDE);
    expect(outside.allowed).toBe(false);
    if (!outside.allowed) {
      expect(outside.receipt.probe).toBe("execution-boundary");
      expect(outside.receipt.denied).toBe(true);
      expect(outside.receipt.digest.length).toBeGreaterThan(0);
    }
  });

  test("a read-only grant grants NO writable root; even the worktree is denied", () => {
    const boundary = new TestDoubleBoundary(config(readOnlyGrant()));
    expect(boundary.writableRoots()).toEqual([]);
    const worktreeWrite = boundary.authorizeWrite(syntheticPath("worktrees", "run-1", "main", "file.txt"));
    expect(worktreeWrite.allowed).toBe(false);
    if (!worktreeWrite.allowed) {
      expect(worktreeWrite.reason).toContain("read-only grant grants no writable root");
    }
  });

  test("egress is default-deny except the allow-listed loopback broker, with an egress receipt", () => {
    const boundary = new TestDoubleBoundary(config());
    expect(boundary.authorizeEgress("127.0.0.1:52001").allowed).toBe(true);
    const other = boundary.authorizeEgress("127.0.0.1:9999");
    expect(other.allowed).toBe(false);
    if (!other.allowed) {
      expect(other.reason).toContain("default-deny");
      expect(other.receipt.probe).toBe("network-denial");
      expect(other.receipt.denied).toBe(true);
    }
    expect(boundary.authorizeEgress("localhost:52002").allowed).toBe(false);
  });

  test("brokered callbacks are the agent callback and the scoped result tool", () => {
    const boundary = new TestDoubleBoundary(config());
    expect(boundary.permittedCallbacks().sort()).toEqual(["agent", "result-tool"]);
  });

  test("establish() runs the two denial probes and yields both receipts", () => {
    const established = new TestDoubleBoundary(config()).establish();
    expect(established.established).toBe(true);
    if (established.established) {
      expect(established.executorReceipt.probe).toBe("execution-boundary");
      expect(established.egressReceipt.probe).toBe("network-denial");
    }
  });

  test("an unenforceable boundary fails to establish (fail closed), carrying a reason", () => {
    const outcome = new TestDoubleBoundary(config(), { enforceable: false }).establish();
    expect(outcome.established).toBe(false);
    if (!outcome.established) expect(outcome.reason.length).toBeGreaterThan(0);
  });

  test("the observed boundary assembled from receipts validates as a capability record field", () => {
    const boundary = new TestDoubleBoundary(config());
    const executor = boundary.authorizeWrite(OUTSIDE);
    const egress = boundary.authorizeEgress("127.0.0.1:9999");
    expect(executor.allowed).toBe(false);
    expect(egress.allowed).toBe(false);
    if (!executor.allowed && !egress.allowed) {
      const observed = boundary.describeObserved(executor.receipt, egress.receipt);
      expect(observed["egressPolicy"]).toEqual({ mode: "default-deny", brokerEndpoint: "127.0.0.1:52001" });
      expect((observed["writableRoots"] as unknown[]).length).toBe(1);
    }
  });
});

describe("restricted dispatch requires an established boundary (B1 contract)", () => {
  function unenforceableFactory(grant: Grant, worktreePath: string): WorkerExecutionBoundary {
    return new TestDoubleBoundary(
      {
        grant,
        worktreePath,
        brokerEndpoint: "127.0.0.1:52001",
        workerAccount: "afw-worker",
        jobObject: "afw-job",
      },
      { enforceable: false },
    );
  }

  test("a run whose boundary cannot be established is refused fail-closed, with ZERO dispatch", async () => {
    const harness = makeHarness("boundary-refuse", {}, { boundaryFactory: unenforceableFactory });
    await expect(
      harness.supervisor.run(
        {
          script: "async function run(){ return await agent('x'); }",
          scriptId: "b1",
          args: null,
          driverId: "fake",
          callerGrant: workspaceWriteGrant(),
        },
        workspaceWriteGrant(),
      ),
    ).rejects.toThrow(ControlError);
    // No worker was launched through the unenforced boundary.
    expect(harness.driver.dispatchCount()).toBe(0);
  });

  test("an established boundary records its two probe receipts, and the worker dispatches", async () => {
    const harness = makeHarness("boundary-ok");
    const result = await harness.supervisor.run(
      {
        script: "async function run(){ return await agent('x'); }",
        scriptId: "b1ok",
        args: null,
        driverId: "fake",
        callerGrant: workspaceWriteGrant(),
      },
      workspaceWriteGrant(),
    );
    expect(result.status).toBe("completed");
    expect(harness.driver.dispatchCount()).toBe(1);
    const receipts = harness.supervisor.boundaryReceiptsOf(result.runId);
    expect(receipts?.executorReceipt.denied).toBe(true);
    expect(receipts?.egressReceipt.denied).toBe(true);
  });

  test("a DENIED write failure preserves `denied` in the journal (G-C evidence is not lost)", async () => {
    const harness = makeHarness("boundary-denied", {
      responses: {
        w: {
          kind: "failure",
          sideEffect: "denied",
          failure: { code: "write-denied", message: "the out-of-worktree write was denied at the executor boundary", remediation: "write only under the bound worktree", retriable: false },
        },
      },
    });
    const result = await harness.supervisor.run(
      { script: "async function run(){ return await agent('w'); }", scriptId: "denied", args: null, driverId: "fake", callerGrant: workspaceWriteGrant() },
      workspaceWriteGrant(),
    );
    const records = new Journal(path.join(harness.workRoot, "runs", result.runId, "journal.jsonl")).readAll();
    const settle = recordsOfKind(records, "settle")[0]!;
    // The denial is a recorded outcome: `denied`, never flattened to `none`.
    expect(settle.sideEffect).toBe("denied");
    expect(settle.failure).toBeDefined();
  });
});

describe("real Windows Job Object boundary", () => {
  test("refuses to construct off the acceptance runner (fail closed), never downgrading", () => {
    expect(() => new WindowsJobObjectBoundary(config())).toThrow(BoundaryUnavailableError);
  });

  test("when constructed on the runner it exposes the same policy and the spawn parameters", () => {
    const boundary = new WindowsJobObjectBoundary(config(workspaceWriteGrant()), { allowUnprobed: true });
    expect(boundary.authorizeWrite(OUTSIDE).allowed).toBe(false);
    expect(boundary.authorizeEgress("127.0.0.1:52001").allowed).toBe(true);
    expect(boundary.establish().established).toBe(true);
    const params = boundary.spawnParameters();
    expect(params["account"]).toBe("afw-worker");
    expect(params["breakaway"]).toBe("disabled");
    expect((params["egress"] as { mode: string }).mode).toBe("default-deny");
  });

  test("rejects a non-loopback broker endpoint", () => {
    expect(
      () =>
        new WindowsJobObjectBoundary({ ...config(), brokerEndpoint: "10.0.0.5:52001" }, { allowUnprobed: true }),
    ).toThrow(BoundaryUnavailableError);
  });
});
