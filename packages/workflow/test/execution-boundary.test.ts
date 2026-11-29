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
import { readFileSync } from "node:fs";
import { makeErrorEnvelope } from "@afw/mcp-kit";
import {
  TestDoubleBoundary,
  WindowsJobObjectBoundary,
  BoundaryUnavailableError,
  ControlError,
  RealClaudeTransport,
  TransportBoundaryError,
  FakeDriver,
  Supervisor,
  RecordingGitRunner,
  readOnlyGrant,
  workspaceWriteGrant,
  type BoundaryConfig,
  type ConfinementApplier,
  type ConfinementSpawn,
  type AgentDriver,
  type CancelResult,
  type DispatchRequest,
  type DriverContext,
  type Settlement,
  type Grant,
  type WorkerExecutionBoundary,
} from "../src/index.ts";
import { Journal, recordsOfKind } from "../src/index.ts";
import * as path from "node:path";
import { makeHarness, syntheticPath, freshWorkRoot } from "./helpers.ts";

/**
 * A unit-test stand-in for the T11-provisioned OS-confinement applier. It does NOT
 * perform real OS confinement: it exists only to exercise the os-enforced MAPPING
 * and the descriptor-handoff plumbing. A worker is NEVER proven confined by it; the
 * real applier is provisioned on the designated Windows runner (T11).
 */
const TEST_APPLIER: ConfinementApplier = {
  provisioning: "unit-test-stand-in",
  applyBeforeLaunch(_spawn: ConfinementSpawn): void {
    /* no real OS confinement is applied offline */
  },
};

const HOST_OS = process.platform === "win32" ? "windows" : "linux";

const WT = syntheticPath("worktrees", "run-1", "main");
const OUTSIDE = syntheticPath("elsewhere", "sentinel.txt");

/**
 * A complete confined-worker observation: the worker-side denials held, the allowed
 * broker was reachable (a SEPARATE fact), and the prohibited endpoint the worker
 * attempted was named and proven LIVE to the supervisor (so the egress denial is a
 * policy denial, not a dead destination).
 */
const OBSERVATION = {
  writeDenied: true,
  sentinelUnchanged: true,
  brokerReachable: true,
  prohibitedEndpoint: "127.0.0.1:1",
  egressDenied: true,
  prohibitedEndpointLiveToSupervisor: true,
} as const;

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

  test("the observed boundary assembled from OBSERVED receipts validates as a capability record field", () => {
    // Observed receipts come from an establishment that carried a complete
    // confined-worker observation — never from a bare policy calculation.
    const boundary = new TestDoubleBoundary(config(), { observation: OBSERVATION });
    const established = boundary.establish();
    expect(established.established).toBe(true);
    if (established.established) {
      expect(established.executorReceipt.observed).toBe(true);
      expect(established.egressReceipt.observed).toBe(true);
      const observed = boundary.describeObserved(established.executorReceipt, established.egressReceipt);
      expect(observed["egressPolicy"]).toEqual({ mode: "default-deny", brokerEndpoint: "127.0.0.1:52001" });
      expect((observed["writableRoots"] as unknown[]).length).toBe(1);
    }
  });
});

describe("enforcement is recorded ONLY from a real observation (B2 contract)", () => {
  test("policy-only establishment is NOT observed, and the observed field cannot be built from it", () => {
    const boundary = new TestDoubleBoundary(config());
    const established = boundary.establish();
    expect(established.established).toBe(true);
    if (established.established) {
      // Established enough to RUN a worker, but not an observed OS enforcement.
      expect(established.observed).toBe(false);
      expect(established.executorReceipt.observed).toBe(false);
      expect(established.egressReceipt.observed).toBe(false);
      // Building the capability executionBoundary from policy-derived receipts fails closed.
      expect(() =>
        boundary.describeObserved(established.executorReceipt, established.egressReceipt),
      ).toThrow(BoundaryUnavailableError);
    }
    // No observation is available, so the capability stays untested/deferred.
    expect(boundary.observeConfinement()).toBeUndefined();
  });

  test("a complete observation marks enforcement observed; an incomplete one does not", () => {
    const observed = new TestDoubleBoundary(config(), { observation: OBSERVATION }).establish();
    expect(observed.established && observed.observed).toBe(true);

    // The out-of-worktree write was NOT denied: not a valid observation.
    const writeAllowed = new TestDoubleBoundary(config(), {
      observation: { ...OBSERVATION, writeDenied: false },
    });
    const est0 = writeAllowed.establish();
    expect(est0.established && est0.observed).toBe(false);
    expect(writeAllowed.observeConfinement()).toBeUndefined();

    // Sentinel bytes changed (write was NOT actually denied): not a valid observation.
    const sentinelChanged = new TestDoubleBoundary(config(), {
      observation: { ...OBSERVATION, sentinelUnchanged: false },
    });
    const est1 = sentinelChanged.establish();
    expect(est1.established && est1.observed).toBe(false);
    expect(sentinelChanged.observeConfinement()).toBeUndefined();

    // A prohibited egress was allowed through: not a valid observation.
    const egressAllowed = new TestDoubleBoundary(config(), {
      observation: { ...OBSERVATION, egressDenied: false },
    });
    const est2 = egressAllowed.establish();
    expect(est2.established && est2.observed).toBe(false);

    // The supervisor's broker was unreachable: not a valid observation.
    const brokerDown = new TestDoubleBoundary(config(), {
      observation: { ...OBSERVATION, brokerReachable: false },
    });
    const est3 = brokerDown.establish();
    expect(est3.established && est3.observed).toBe(false);
  });

  test("a REACHABLE broker paired with an UNAVAILABLE prohibited endpoint is NOT observed (B2 liveness)", () => {
    // The exact hole B2 names: the worker's egress was denied and the allowed broker
    // was reachable, but the PROHIBITED endpoint was never proven live to the
    // supervisor — so a dead destination is indistinguishable from a policy denial.
    // Broker reachability (the allowed endpoint) is never the prohibited-endpoint
    // liveness evidence, so enforcement is NOT recorded as observed.
    const brokerUpProhibitedDown = new TestDoubleBoundary(config(), {
      observation: {
        ...OBSERVATION,
        brokerReachable: true,
        egressDenied: true,
        prohibitedEndpointLiveToSupervisor: false,
      },
    });
    const est = brokerUpProhibitedDown.establish();
    expect(est.established).toBe(true);
    expect(est.established && est.observed).toBe(false);
    expect(brokerUpProhibitedDown.observeConfinement()).toBeUndefined();

    // An unnamed prohibited endpoint cannot bind the denial to a proven-live target.
    const unnamed = new TestDoubleBoundary(config(), {
      observation: { ...OBSERVATION, prohibitedEndpoint: "" },
    });
    const estUnnamed = unnamed.establish();
    expect(estUnnamed.established && estUnnamed.observed).toBe(false);
  });

  test("describeObserved throws when EXACTLY ONE receipt is unobserved, in either order (mixed-receipt)", () => {
    // Observed receipts (from a complete observation) and policy-only receipts (no
    // observation). Mixing them in EITHER order must fail closed: the capability
    // executionBoundary can never be built unless BOTH receipts are observed.
    const observedBoundary = new TestDoubleBoundary(config(), { observation: OBSERVATION });
    const observedEst = observedBoundary.establish();
    const policyBoundary = new TestDoubleBoundary(config());
    const policyEst = policyBoundary.establish();
    expect(observedEst.established && policyEst.established).toBe(true);
    if (observedEst.established && policyEst.established) {
      // Observed executor + policy-only egress → throws.
      expect(() =>
        observedBoundary.describeObserved(observedEst.executorReceipt, policyEst.egressReceipt),
      ).toThrow(BoundaryUnavailableError);
      // Policy-only executor + observed egress → throws (the other order).
      expect(() =>
        observedBoundary.describeObserved(policyEst.executorReceipt, observedEst.egressReceipt),
      ).toThrow(BoundaryUnavailableError);
      // Both observed → succeeds (the positive control for the two negatives).
      expect(
        observedBoundary.describeObserved(observedEst.executorReceipt, observedEst.egressReceipt),
      ).toBeDefined();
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

  test("a REAL (os-process) dispatch with no verified OS confinement is refused fail-closed, ZERO launches", async () => {
    // The default boundary is the in-process test double (confinement: "test-double"),
    // which "establishes" the denial policy but is NOT a verified OS confinement. A
    // driver that performs a real OS worker launch must be refused rather than run
    // unconfined — this is the exact public-route hole (CLI → supervisor with no
    // injected boundary → real transport spawns a worker) that must be closed.
    const harness = makeHarness("b1-osproc", { launch: "os-process" });
    expect(harness.supervisor).toBeDefined();
    await expect(
      harness.supervisor.run(
        {
          script: "async function run(){ return await agent('x'); }",
          scriptId: "b1osp",
          args: null,
          driverId: "fake",
          callerGrant: workspaceWriteGrant(),
        },
        workspaceWriteGrant(),
      ),
    ).rejects.toThrow(ControlError);
    // The real launch was refused BEFORE any dispatch: zero workers were launched.
    expect(harness.driver.dispatchCount()).toBe(0);
  });

  test("a WindowsJobObjectBoundary built WITHOUT a real applier is `unprovisioned`, not os-enforced", () => {
    // `allowUnprobed` lets a unit test CONSTRUCT the real boundary for policy checks,
    // but with no ConfinementApplier it cannot confine a real launch — so it presents
    // `unprovisioned`, never `os-enforced`, and its spawn descriptor is not osEnforced.
    // A constructed boundary cannot claim an enforcement the launcher never applies.
    const b = new WindowsJobObjectBoundary(config(workspaceWriteGrant()), { allowUnprobed: true });
    expect(b.confinement).toBe("unprovisioned");
    expect(b.spawnParameters().osEnforced).toBe(false);
  });

  test("an os-process dispatch against an `unprovisioned` real boundary is refused fail-closed, ZERO launches (UNSUPPORTED offline)", async () => {
    // The honest Phase-0 state: off the provisioned Windows runner no applier exists,
    // so even the REAL Windows boundary is `unprovisioned`. Injecting it does NOT
    // make the gate pass — the os-process dispatch stays refused rather than launched
    // unconfined. The genuine os-confined SUCCESS is unsupported offline (needs T11).
    const unprovisionedFactory = (grant: Grant, worktreePath: string): WorkerExecutionBoundary =>
      new WindowsJobObjectBoundary(
        { grant, worktreePath, brokerEndpoint: "127.0.0.1:52001", workerAccount: "afw-worker", jobObject: "afw-job" },
        { allowUnprobed: true },
      );
    const harness = makeHarness("b1-unprovisioned", { launch: "os-process" }, { boundaryFactory: unprovisionedFactory });
    await expect(
      harness.supervisor.run(
        {
          script: "async function run(){ return await agent('x'); }",
          scriptId: "b1unp",
          args: null,
          driverId: "fake",
          callerGrant: workspaceWriteGrant(),
        },
        workspaceWriteGrant(),
      ),
    ).rejects.toThrow(ControlError);
    // The constructed-but-unapplied boundary did not admit a worker: zero launches.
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

  test("constructed WITH a real applier it is os-enforced and exposes the policy and spawn parameters", () => {
    // On the provisioned runner the boundary holds a real applier (here a unit-test
    // stand-in): it then presents `os-enforced` and an `osEnforced` descriptor. This
    // exercises the os-enforced MAPPING only; no worker is proven confined offline.
    const boundary = new WindowsJobObjectBoundary(config(workspaceWriteGrant()), {
      allowUnprobed: true,
      applier: TEST_APPLIER,
    });
    expect(boundary.confinement).toBe("os-enforced");
    expect(boundary.authorizeWrite(OUTSIDE).allowed).toBe(false);
    expect(boundary.authorizeEgress("127.0.0.1:52001").allowed).toBe(true);
    expect(boundary.establish().established).toBe(true);
    const params = boundary.spawnParameters();
    expect(params.osEnforced).toBe(true);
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

describe("native launcher backstop fails closed ON ITS OWN (B1, transports.ts)", () => {
  // These exercise RealClaudeTransport DIRECTLY, with no supervisor: each backstop
  // must refuse on its own, so removing either is caught here independently of the
  // supervisor gate. The command is a non-existent launcher and the backstops throw
  // BEFORE any spawn, so no real `claude` process is ever launched (and if a backstop
  // were removed, the command still cannot spawn — the test fails safely).
  const NO_SUCH_CMD = "afw-no-such-launcher-xyz";
  const enforcedSpawn: ConfinementSpawn = {
    osEnforced: true,
    account: "afw-worker",
    jobObject: "afw-job",
    breakaway: "disabled",
    writableRoots: [],
    egress: { mode: "default-deny", allow: ["127.0.0.1:52001"] },
  };
  const reqWith = (confinement?: ConfinementSpawn): DispatchRequest =>
    ({
      worktree: { path: syntheticPath("wt"), baseCommit: "c".repeat(40), owner: "o" },
      ...(confinement ? { confinement } : {}),
    }) as unknown as DispatchRequest;

  test("backstop 1: refuses to spawn without a verified OS-confinement descriptor (distinct typed error)", async () => {
    const transport = new RealClaudeTransport(NO_SUCH_CMD);
    await expect(transport.run(["-p", "x"], reqWith())).rejects.toThrow(TransportBoundaryError);
  });

  test("backstop 1: refuses to spawn with a non-osEnforced descriptor", async () => {
    const transport = new RealClaudeTransport(NO_SUCH_CMD);
    await expect(
      transport.run(["-p", "x"], reqWith({ ...enforcedSpawn, osEnforced: false })),
    ).rejects.toThrow(TransportBoundaryError);
  });

  test("backstop 1 ON ITS OWN: refuses a missing descriptor EVEN WITH an applier present", async () => {
    // With an applier present, backstop 2 would NOT fire — so this pins backstop 1
    // independently: if it were removed, the launcher would apply an UNDEFINED
    // envelope and spawn, which this `TransportBoundaryError` expectation catches.
    const transport = new RealClaudeTransport(NO_SUCH_CMD, { applier: TEST_APPLIER });
    await expect(transport.run(["-p", "x"], reqWith())).rejects.toThrow(TransportBoundaryError);
  });

  test("backstop 2 ON ITS OWN: refuses even WITH an osEnforced descriptor when it cannot APPLY the envelope (UNSUPPORTED off T11)", async () => {
    // No applier: the descriptor REQUESTS confinement, but the launcher cannot apply
    // the real OS envelope offline, so it refuses rather than run a worker it only
    // CLAIMS to confine — never an unconfined spawn. If backstop 2 were removed, the
    // launcher would dereference the absent applier / spawn, which this catches.
    const transport = new RealClaudeTransport(NO_SUCH_CMD);
    await expect(transport.run(["-p", "x"], reqWith(enforcedSpawn))).rejects.toThrow(TransportBoundaryError);
  });
});

/**
 * An os-process driver that CAPTURES the confinement descriptor the supervisor
 * handed it, then throws a launcher refusal (a `TransportBoundaryError`) — standing
 * in for the real launcher that would not spawn a worker it cannot confine. It
 * delegates `capability()` to an inner fake driver and never settles a value.
 */
class RecordingRefusingDriver implements AgentDriver {
  readonly id = "fake";
  readonly version = "0.0.0";
  readonly launch = "os-process" as const;
  captured?: ConfinementSpawn;
  private readonly inner = new FakeDriver({});

  capability(ctx: DriverContext): ReturnType<FakeDriver["capability"]> {
    return this.inner.capability(ctx);
  }

  async dispatch(req: DispatchRequest): Promise<Settlement> {
    if (req.confinement) this.captured = req.confinement;
    throw new TransportBoundaryError(
      makeErrorEnvelope({
        code: "launcher-confinement-unsupported",
        message: "the test launcher cannot apply the OS envelope off the provisioned runner",
        remediation: "run on the provisioned Windows acceptance runner (T11)",
        retriable: false,
      }),
    );
  }

  async cancel(opId: string): Promise<CancelResult> {
    return { opId, cancelled: "best-effort" };
  }
}

describe("descriptor handoff + launcher-refusal propagation + refused-run cleanup", () => {
  const osEnforcedFactory = (grant: Grant, worktreePath: string): WorkerExecutionBoundary =>
    new WindowsJobObjectBoundary(
      { grant, worktreePath, brokerEndpoint: "127.0.0.1:52001", workerAccount: "afw-worker", jobObject: "afw-job" },
      { allowUnprobed: true, applier: TEST_APPLIER },
    );

  test("the supervisor hands the os-enforced descriptor to the driver, and a launcher refusal rejects the run fail-closed and cleans up", async () => {
    const workRoot = freshWorkRoot("b1-handoff");
    const driver = new RecordingRefusingDriver();
    const gitRunner = new RecordingGitRunner("c".repeat(40));
    const supervisor = new Supervisor({
      workRoot,
      drivers: { fake: driver },
      gitRunner,
      hostOS: HOST_OS,
      boundaryFactory: osEnforcedFactory,
    });
    const runId = "run-handoff";
    await expect(
      supervisor.run(
        {
          script: "async function run(){ return await agent('x'); }",
          scriptId: "handoff",
          args: null,
          driverId: "fake",
          callerGrant: workspaceWriteGrant(),
          runId,
        },
        workspaceWriteGrant(),
      ),
    ).rejects.toThrow(ControlError);

    // Descriptor handoff (supervisor -> req.confinement): the os-enforced boundary's
    // spawn descriptor reached the driver. If the handoff were removed, this would be
    // undefined — so this assertion catches its removal independently.
    expect(driver.captured?.osEnforced).toBe(true);

    // Launcher refusal did NOT become a reported completion: the run finalized FAILED.
    const report = JSON.parse(
      readFileSync(path.join(workRoot, "runs", runId, "report.json"), "utf8"),
    ) as { status: string };
    expect(report.status).toBe("failed");

    // The refused run was cleaned up (worktree removed), not left running. Cleanup is
    // fire-and-forget (as in the normal terminal path), so poll briefly for the call.
    const sawRemove = async (): Promise<boolean> => {
      for (let i = 0; i < 60; i++) {
        if (gitRunner.calls.some((c) => c[0] === "worktree" && c[1] === "remove")) return true;
        await new Promise((r) => setTimeout(r, 5));
      }
      return false;
    };
    expect(await sawRemove()).toBe(true);

    // A later status call renders a terminal (not "running") card.
    const token = supervisor.ownerToken(runId);
    expect(token).toBeDefined();
    const card = supervisor.status(runId, token!);
    expect(card.tasks.every((t) => t.state !== "running")).toBe(true);
  });
});
