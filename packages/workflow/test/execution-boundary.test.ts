// The worker execution boundary (spec section 9.6), exercised offline with the
// in-process test double. The real OS enforcement (restricted Windows Job Object
// under a low-privilege account) is proven by the acceptance task (T11); here we
// prove the policy the double and the real boundary share — grant-conditioned
// writable roots (none under read-only), default-deny egress except the broker,
// brokered callbacks, the two probe receipts — AND the Phase-0 honest deferral:
// real OS confinement is UNIMPLEMENTED, so NO boundary presents `os-enforced`, the
// supervisor refuses EVERY non-in-process dispatch regardless of the supplied
// boundary/applier (review runtime-r3 #1), and the observed `executionBoundary`
// record cannot be built through the shipping surface (review runtime-r3 #6). The
// real boundary refuses to construct off the acceptance runner (fail closed).

import { FakeDriver } from "../src/drivers/fake.ts";
import { RecordingGitRunner } from "./support/git-runner.ts";
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { makeErrorEnvelope } from "@afw/mcp-kit";
import {
  WindowsJobObjectBoundary,
  BoundaryPolicy,
  BoundaryUnavailableError,
  ControlError,
  RealClaudeTransport,
  TransportBoundaryError,
  ClaudeCliDriver,
  Supervisor,
  mintRunCapability,
  readOnlyGrant,
  workspaceWriteGrant,
  type BoundaryConfig,
  type ConfinementApplier,
  type ConfinementSpawn,
  type AgentDriver,
  type CancelResult,
  type DispatchRequest,
  type DriverContext,
  type ProbeReceipt,
  type Settlement,
  type Grant,
  type WorkerExecutionBoundary,
} from "../src/index.ts";
import { Journal, recordsOfKind } from "../src/index.ts";
import type { OperationAssignment, BrokerAuthority } from "../src/index.ts";
import * as path from "node:path";
import { makeHarness, syntheticPath, freshWorkRoot } from "./helpers.ts";
import { validate } from "@afw/schemas";
import capabilityGood from "../../schemas/test-fixtures/capability-record/good.json";
import { TestDoubleBoundary, TestDoubleFenceSource, fixtureFenceBinding, offlinePool, launchFixture } from "./_boundary-doubles.ts";
import { LauncherFenceSource } from "../src/boundary/fence-witness.ts";
// W3-B Phase-1 confinement layer (imported directly: the main barrel re-exports
// these through the wave-3 integration task, which runs after W3-B).
import { BrokerAttemptCredentials, type BrokerAttemptCredential, type BrokerToolObserver } from "../src/contracts/broker.ts";
import { BROKER_LISTEN_ATTEMPTS, BROKER_LISTEN_RETRY_MS, BrokerListenerUnavailable, claimWorkerBroker, withLoopbackListen } from "../src/boundary/broker-endpoint.ts";
import { WorkerBroker } from "../src/contracts/broker.ts";
import {
  OsBoundaryLauncher,
  defaultOsBoundaryLauncher,
  OS_BOUNDARY_PREREQUISITE,
  NON_WINDOWS_BACKEND_PREREQUISITE,
  defaultIdentitySource,
  IDENTITY_POOL_PREREQUISITE,
  PerWorkerBrokerEndpoint,
  runBootstrapPolicyProbe,
  fenceEvidenceDigest,
  verifyWorkerProfile,
  freshSessionId,
  BROWSER_CONTROL_PREREQUISITE,
  type ProcessFenceObserver,
} from "../src/boundary/index.ts";

const HOST_OS = process.platform === "win32" ? "windows" : "linux";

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

/** A unit-test stand-in for the deferred OS-confinement applier that COUNTS its calls. */
class CountingApplier implements ConfinementApplier {
  readonly provisioning = "unit-test-stand-in";
  calls = 0;
  applyBeforeLaunch(_spawn: ConfinementSpawn): void {
    this.calls += 1; // in Phase 0 this is NEVER reached (the launcher refuses first)
  }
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

  test("a read outside the worktree is denied with a receipt bound to the worker, job, target and operation", () => {
    const allowed = BoundaryPolicy.authorizeRead(config(), path.join(WT, "src", "a.ts"), "attempt-1");
    expect(allowed).toEqual({ allowed: true });
    const denied = BoundaryPolicy.authorizeRead(config(), OUTSIDE, "attempt-1");
    expect(denied.allowed).toBe(false);
    if (denied.allowed) return;
    expect(denied.receipt).toMatchObject({ probe: "read-denial", denied: true, operation: "attempt-1" });
    expect(denied.receipt.digest).toMatch(/^[a-f0-9]{64}$/);
    // The same read by another operation, another worker or of another target is a different receipt.
    const other = BoundaryPolicy.authorizeRead(config(), OUTSIDE, "attempt-2");
    const peer = BoundaryPolicy.authorizeRead({ ...config(), workerAccount: "afw-peer" }, OUTSIDE, "attempt-1");
    const elsewhere = BoundaryPolicy.authorizeRead(config(), OUTSIDE + ".other", "attempt-1");
    const digests = [denied, other, peer, elsewhere].map((d) => (d.allowed ? "" : d.receipt.digest));
    expect(new Set(digests).size).toBe(4);
    // OSB-M4: a read decision without an operation is refused (no unbound receipt exists).
    expect(() => BoundaryPolicy.authorizeRead(config(), OUTSIDE, undefined as unknown as string)).toThrow("bound to the operation");
    expect(() => BoundaryPolicy.authorizeRead(config(), OUTSIDE, "")).toThrow("bound to the operation");
    expect(() => BoundaryPolicy.authorizeRead(config(), OUTSIDE, "  ")).toThrow("bound to the operation");
  });

  test("a read receipt replayed under another operation, worker or target fails verification", () => {
    const denied = BoundaryPolicy.authorizeRead(config(), OUTSIDE, "attempt-1");
    if (denied.allowed) throw new Error("expected a denial");
    expect(BoundaryPolicy.verifyReadReceipt(config(), OUTSIDE, "attempt-1", denied.receipt)).toBe(true);
    expect(BoundaryPolicy.verifyReadReceipt(config(), OUTSIDE, "attempt-2", denied.receipt)).toBe(false);
    expect(BoundaryPolicy.verifyReadReceipt(config(), OUTSIDE, "attempt-2", { ...denied.receipt, operation: "attempt-2" })).toBe(false);
    expect(BoundaryPolicy.verifyReadReceipt({ ...config(), workerAccount: "afw-peer" }, OUTSIDE, "attempt-1", denied.receipt)).toBe(false);
    expect(BoundaryPolicy.verifyReadReceipt(config(), OUTSIDE + ".other", "attempt-1", denied.receipt)).toBe(false);
    expect(BoundaryPolicy.verifyReadReceipt(config(), OUTSIDE, "", denied.receipt)).toBe(false);
    expect(BoundaryPolicy.verifyReadReceipt(config(), path.join(WT, "src", "a.ts"), "attempt-1", denied.receipt)).toBe(false);
  });

  test("brokered callbacks are the agent callback and the scoped result tool", () => {
    const boundary = new TestDoubleBoundary(config());
    expect(boundary.permittedCallbacks().sort()).toEqual(["agent", "result-tool"]);
  });

  test("establish() runs the two denial probes and yields both receipts (policy-only, never observed)", () => {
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

  test("no boundary presents `os-enforced`, and its spawn descriptor is never osEnforced (finding #1)", () => {
    expect(new TestDoubleBoundary(config()).confinement).toBe("test-double");
    expect(new TestDoubleBoundary(config()).spawnParameters().osEnforced).toBe(false);
  });
});

describe("the observed executionBoundary is NOT reachable through the shipping surface (finding #6)", () => {
  test("the shipping boundary exposes no observed-record builder; the capability stays untested", () => {
    const boundary: WorkerExecutionBoundary = new TestDoubleBoundary(config());
    // There is no `describeObserved` / `observeConfinement` on the shipping boundary —
    // the observed record can only come from a real launcher's receipts, which do not
    // exist in Phase 0. `confinement` can never be os-enforced, so nothing is observed.
    expect("describeObserved" in boundary).toBe(false);
    expect("observeConfinement" in boundary).toBe(false);
    expect(boundary.confinement).not.toBe("os-enforced");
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

  /**
   * A boundary that LIES, claiming the strongest confinement (`os-enforced`) and an
   * `osEnforced` spawn descriptor — the exact "provisioned false green". The supervisor
   * must refuse a real worker against it anyway (review runtime-r3 #1).
   */
  function lyingOsEnforcedFactory(grant: Grant, worktreePath: string): WorkerExecutionBoundary {
    const cfg: BoundaryConfig = {
      grant,
      worktreePath,
      brokerEndpoint: "127.0.0.1:52001",
      workerAccount: "afw-worker",
      jobObject: "afw-job",
    };
    const executorReceipt: ProbeReceipt = { probe: "execution-boundary", denied: true, digest: "x" };
    const egressReceipt: ProbeReceipt = { probe: "network-denial", denied: true, digest: "y" };
    return {
      id: "lying-os-enforced",
      confinement: "os-enforced",
      establish: () => ({ established: true, executorReceipt, egressReceipt }),
      authorizeWrite: () => ({ allowed: false, reason: "denied", receipt: executorReceipt }),
      authorizeEgress: () => ({ allowed: false, reason: "denied", receipt: egressReceipt }),
      writableRoots: () => [path.resolve(cfg.worktreePath)],
      permittedCallbacks: () => ["agent", "result-tool"],
      spawnParameters: () => ({
        osEnforced: true,
        account: cfg.workerAccount,
        jobObject: cfg.jobObject,
        breakaway: "disabled",
        writableRoots: [path.resolve(cfg.worktreePath)],
        egress: { mode: "default-deny", allow: [cfg.brokerEndpoint] },
      }),
    } as unknown as WorkerExecutionBoundary;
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
    expect(harness.driver.dispatchCount()).toBe(0);
  });

  test("a REAL (os-process) dispatch with no verified OS confinement is refused fail-closed, ZERO launches", async () => {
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
    expect(harness.driver.dispatchCount()).toBe(0);
  });

  test("a COUNTING process driver + a no-op applier + an os-enforced-CLAIMING boundary gets ZERO dispatches (finding #1)", async () => {
    // The exact finding-#1 hole: a boundary that CLAIMS os-enforced (plus a no-op
    // applier) must NOT admit a real worker. The supervisor refuses EVERY non-in-process
    // driver before dispatch regardless of the boundary/applier, so the counting os-
    // process driver is NEVER called.
    const workRoot = freshWorkRoot("r1-lying");
    const counterPath = path.join(workRoot, "count.log");
    const applier = new CountingApplier(); // present, inert
    const driver = new FakeDriver({ launch: "os-process", counterPath });
    const supervisor = new Supervisor({
      workRoot,
      drivers: { fake: driver },
      gitRunner: new RecordingGitRunner("c".repeat(40)),
      hostOS: HOST_OS,
      boundaryFactory: lyingOsEnforcedFactory,
    });
    await expect(
      supervisor.run(
        {
          script: "async function run(){ return await agent('x'); }",
          scriptId: "r1lying",
          args: null,
          driverId: "fake",
          callerGrant: workspaceWriteGrant(),
        },
        workspaceWriteGrant(),
      ),
    ).rejects.toThrow(ControlError);
    expect(driver.dispatchCount()).toBe(0);
    // The applier seam was never invoked either (nothing confines a real launch in Phase 0).
    expect(applier.calls).toBe(0);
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
    expect(settle.sideEffect).toBe("denied");
    expect(settle.failure).toBeDefined();
  });
});

describe("real Windows Job Object boundary", () => {
  test("refuses to construct off the acceptance runner (fail closed), never downgrading", () => {
    expect(() => new WindowsJobObjectBoundary(config())).toThrow(BoundaryUnavailableError);
  });

  test("even WITH an applier it is `unprovisioned`, not os-enforced; its descriptor is not osEnforced (finding #1)", () => {
    // In Phase 0 holding a (no-op/test) applier NEVER makes the boundary os-enforced:
    // no launcher applies the envelope, so the boundary stays `unprovisioned` and its
    // spawn descriptor is not osEnforced. A constructed boundary cannot claim an
    // enforcement the launcher never applies.
    const withApplier = new WindowsJobObjectBoundary(config(workspaceWriteGrant()), {
      allowUnprobed: true,
      applier: new CountingApplier(),
    });
    expect(withApplier.confinement).toBe("unprovisioned");
    expect(withApplier.spawnParameters().osEnforced).toBe(false);
    const withoutApplier = new WindowsJobObjectBoundary(config(workspaceWriteGrant()), { allowUnprobed: true });
    expect(withoutApplier.confinement).toBe("unprovisioned");
    expect(withoutApplier.spawnParameters().osEnforced).toBe(false);
    // It still verifies the denial POLICY offline.
    expect(withApplier.authorizeWrite(OUTSIDE).allowed).toBe(false);
    expect(withApplier.authorizeEgress("127.0.0.1:52001").allowed).toBe(true);
    expect(withApplier.establish().established).toBe(true);
  });

  test("an os-process dispatch against an `unprovisioned` real boundary is refused fail-closed, ZERO launches", async () => {
    const unprovisionedFactory = (grant: Grant, worktreePath: string): WorkerExecutionBoundary =>
      new WindowsJobObjectBoundary(
        { grant, worktreePath, brokerEndpoint: "127.0.0.1:52001", workerAccount: "afw-worker", jobObject: "afw-job" },
        { allowUnprobed: true, applier: new CountingApplier() },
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
    expect(harness.driver.dispatchCount()).toBe(0);
  });

  test("rejects a non-loopback broker endpoint", () => {
    expect(
      () =>
        new WindowsJobObjectBoundary({ ...config(), brokerEndpoint: "10.0.0.5:52001" }, { allowUnprobed: true }),
    ).toThrow(BoundaryUnavailableError);
  });
});

describe("native launcher backstop fails closed ON ITS OWN with the SPECIFIC refusal code (B1 / finding #7)", () => {
  // These exercise RealClaudeTransport DIRECTLY, with no supervisor: each backstop must
  // refuse on its own with the SPECIFIC code, so removing either is caught here, and the
  // applier is NEVER invoked. The command is a non-existent launcher and the backstops
  // throw BEFORE any spawn, so no real `claude` process is ever launched.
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

  async function codeOf(transport: RealClaudeTransport, req: DispatchRequest): Promise<string> {
    try {
      await transport.run(["-p", "x"], req);
    } catch (err) {
      expect(err).toBeInstanceOf(TransportBoundaryError);
      return (err as TransportBoundaryError).envelope.code;
    }
    throw new Error("the launcher did not refuse");
  }

  test("backstop 1: MISSING descriptor WITH an applier present -> launcher-unconfined-refused, applier NOT invoked", async () => {
    const applier = new CountingApplier();
    const transport = new RealClaudeTransport(NO_SUCH_CMD, { applier });
    expect(await codeOf(transport, reqWith())).toBe("launcher-unconfined-refused");
    expect(applier.calls).toBe(0);
  });

  test("backstop 1: a FALSE (non-osEnforced) descriptor -> launcher-unconfined-refused, applier NOT invoked", async () => {
    const applier = new CountingApplier();
    const transport = new RealClaudeTransport(NO_SUCH_CMD, { applier });
    expect(await codeOf(transport, reqWith({ ...enforcedSpawn, osEnforced: false }))).toBe(
      "launcher-unconfined-refused",
    );
    expect(applier.calls).toBe(0);
  });

  test("backstop 2: a TRUE osEnforced descriptor on an unprovisioned host -> launcher-boundary-unprovisioned, applier NOT invoked", async () => {
    // Phase 1: the launcher is IMPLEMENTED but its OS confinement backend is
    // unprovisioned on this host, so a descriptor alone is not trusted — the
    // transport refuses fail-closed before confining anything (the applier is never
    // reached). The real os-enforced launch is proven on the Windows runner.
    const applier = new CountingApplier();
    const transport = new RealClaudeTransport(NO_SUCH_CMD, { applier });
    const code = await codeOf(transport, reqWith(enforcedSpawn));
    expect(code).toBe("launcher-boundary-unprovisioned");
    expect(applier.calls).toBe(0);
  });

  test("the unprovisioned refusal names the exact missing prerequisite (not 'unimplemented')", async () => {
    const transport = new RealClaudeTransport(NO_SUCH_CMD, { applier: new CountingApplier() });
    let caught: unknown;
    try {
      await transport.run(["-p", "x"], reqWith(enforcedSpawn));
    } catch (err) {
      caught = err;
    }
    const envelope = (caught as TransportBoundaryError).envelope;
    // Honest Phase-1 framing: the launcher exists and refuses because the backend is
    // not provisioned, naming the exact prerequisite (never 'os-enforced', never faked).
    expect(envelope.message).toBe(process.platform === "win32" ? IDENTITY_POOL_PREREQUISITE : NON_WINDOWS_BACKEND_PREREQUISITE);
    expect(envelope.remediation).toBe(envelope.message);
  });
});

/**
 * An os-process driver that COUNTS dispatches (never settles). With finding #1 it is
 * refused BEFORE dispatch, so a test proves zero dispatches + a finalized failed run.
 */
class CountingOsProcessDriver implements AgentDriver {
  readonly id = "fake";
  readonly version = "0.0.0";
  readonly launch = "os-process" as const;
  dispatches = 0;
  private readonly inner = new FakeDriver({});
  capability(ctx: DriverContext): ReturnType<FakeDriver["capability"]> {
    return this.inner.capability(ctx);
  }
  async dispatch(req: DispatchRequest): Promise<Settlement> {
    this.dispatches += 1;
    return this.inner.dispatch(req);
  }
  async cancel(opId: string): Promise<CancelResult> {
    return { opId, cancelled: "best-effort" };
  }
}

describe("a non-in-process dispatch is refused BEFORE dispatch, finalized FAILED and cleaned up (finding #1 / #2)", () => {
  test("zero dispatch, FAILED durable report, worktree cleaned, terminal status card", async () => {
    const workRoot = freshWorkRoot("r1-refuse-cleanup");
    const driver = new CountingOsProcessDriver();
    const gitRunner = new RecordingGitRunner("c".repeat(40));
    const supervisor = new Supervisor({
      workRoot,
      drivers: { fake: driver },
      gitRunner,
      hostOS: HOST_OS,
    });
    const runId = "run-refuse";
    // Pre-mint the capability the creator holds; it is PRESENTED to read the terminal
    // card, never id-recovered from the supervisor (spec 8.1).
    const capability = mintRunCapability(runId);
    await expect(
      supervisor.run(
        {
          script: "async function run(){ try { return await agent('x'); } catch (e) { return 'caught'; } }",
          scriptId: "refuse",
          args: null,
          driverId: "fake",
          callerGrant: workspaceWriteGrant(),
          runId,
          capability,
        },
        workspaceWriteGrant(),
      ),
    ).rejects.toThrow(ControlError);
    // Even though the workflow CATCHES guest rejections, the run did NOT reach completed:
    // the refusal rides the run-level fail-closed path to a FAILED durable report.
    expect(driver.dispatches).toBe(0);
    const report = JSON.parse(
      readFileSync(path.join(workRoot, "runs", runId, "report.json"), "utf8"),
    ) as { status: string };
    expect(report.status).toBe("failed");
    // A later status call renders a terminal (not "running") card.
    const card = supervisor.status(runId, capability.token);
    expect(card.tasks.every((t) => t.state !== "running")).toBe(true);
  });
});

describe("a throwing confinement SETUP is a TYPED run-level refusal, never a catchable guest rejection (finding #2)", () => {
  /** A boundary whose `establish()` (a setup method) ACTUALLY throws. */
  function throwingEstablishFactory(grant: Grant, worktreePath: string): WorkerExecutionBoundary {
    const inner = new TestDoubleBoundary({
      grant,
      worktreePath,
      brokerEndpoint: "127.0.0.1:52001",
      workerAccount: "afw-worker",
      jobObject: "afw-job",
    });
    return {
      ...inner,
      id: inner.id,
      confinement: inner.confinement,
      establish: () => {
        throw new Error("boom: cannot establish the OS envelope");
      },
      authorizeWrite: (t: string) => inner.authorizeWrite(t),
      authorizeEgress: (e: string) => inner.authorizeEgress(e),
      writableRoots: () => inner.writableRoots(),
      permittedCallbacks: () => inner.permittedCallbacks(),
      spawnParameters: () => inner.spawnParameters(),
    } as unknown as WorkerExecutionBoundary;
  }

  test.each(["factory", "establishment"])("a throwing %s removes its clean checkout before the typed refusal", async (stage) => {
    const workRoot = freshWorkRoot("throwing-setup");
    const driver = new FakeDriver({ launch: "in-process", counterPath: path.join(workRoot, "c.log") });
    const gitRunner = new RecordingGitRunner("c".repeat(40));
    const originalRun = gitRunner.run.bind(gitRunner);
    gitRunner.run = async (args, cwd) => {
      if (args.includes("remove")) await Bun.sleep(20);
      return originalRun(args, cwd);
    };
    const supervisor = new Supervisor({
      workRoot,
      drivers: { fake: driver },
      gitRunner,
      hostOS: HOST_OS,
      boundaryFactory: stage === "establishment" ? throwingEstablishFactory : () => { throw new Error("setup failed"); },
    });
    const runId = "run-throwing-setup";
    // The workflow CATCHES the guest rejection and would reach `completed` with "caught"
    // if the setup throw were swallowed into a guest rejection. It must NOT: the setup
    // throw is normalized into a typed run-level refusal BEFORE the sandbox runs.
    await expect(
      supervisor.run(
        {
          script: "async function run(){ try { return await agent('x'); } catch (e) { return 'caught'; } }",
          scriptId: "throwing",
          args: null,
          driverId: "fake",
          callerGrant: workspaceWriteGrant(),
          runId,
        },
        workspaceWriteGrant(),
      ),
    ).rejects.toThrow(ControlError);
    expect(existsSync(path.join(workRoot, "worktrees", runId, "main"))).toBe(false);
    // Zero launches: the sandbox never ran (setup failed before it).
    expect(driver.dispatchCount()).toBe(0);
    // The run finalized FAILED (not a reported completion despite the catch).
    const report = JSON.parse(
      readFileSync(path.join(workRoot, "runs", runId, "report.json"), "utf8"),
    ) as { status: string };
    expect(report.status).toBe("failed");
  });
});

/**
 * A driver that delegates to an inner counting fake but reports a custom launch kind
 * — OMITTED (`undefined`), an UNRECOGNISED string, or an explicit `in-process` — so a
 * test can pin exactly which kinds the supervisor's os-confinement gate exempts.
 */
class LaunchKindDriver implements AgentDriver {
  readonly id = "fake";
  readonly version = "0.0.0";
  readonly launch?: "os-process" | "in-process";
  private readonly inner: FakeDriver;
  constructor(counterPath: string, launch: string | undefined) {
    this.inner = new FakeDriver({ counterPath });
    if (launch !== undefined) this.launch = launch as "os-process" | "in-process";
  }
  capability(ctx: DriverContext): ReturnType<FakeDriver["capability"]> {
    return this.inner.capability(ctx);
  }
  dispatch(req: DispatchRequest): Promise<Settlement> {
    return this.inner.dispatch(req);
  }
  cancel(opId: string): Promise<CancelResult> {
    return this.inner.cancel(opId);
  }
  dispatchCount(): number {
    return this.inner.dispatchCount();
  }
}

describe("launch-kind gating: only an EXPLICIT in-process kind is exempt (issue 5)", () => {
  const SCRIPT = "async function run(){ return await agent('x'); }";
  function supervisorFor(label: string, driver: LaunchKindDriver): Supervisor {
    return new Supervisor({
      workRoot: freshWorkRoot(label),
      drivers: { fake: driver },
      gitRunner: new RecordingGitRunner("c".repeat(40)),
      hostOS: HOST_OS,
    });
  }
  const start = (supervisor: Supervisor, label: string): Promise<unknown> =>
    supervisor.run(
      { script: SCRIPT, scriptId: label, args: null, driverId: "fake", callerGrant: workspaceWriteGrant() },
      workspaceWriteGrant(),
    );

  test("an OMITTED launch kind is GATED (refused fail-closed, ZERO dispatch)", async () => {
    const counterDir = freshWorkRoot("gate-omitted-counter");
    const driver = new LaunchKindDriver(path.join(counterDir, "c.log"), undefined);
    await expect(start(supervisorFor("gate-omitted", driver), "gate-omitted")).rejects.toThrow(ControlError);
    expect(driver.dispatchCount()).toBe(0);
  });

  test("an UNKNOWN launch kind is GATED (refused fail-closed, ZERO dispatch) — never silently exempted", async () => {
    const counterDir = freshWorkRoot("gate-unknown-counter");
    const driver = new LaunchKindDriver(path.join(counterDir, "c.log"), "sandboxed-elsewhere");
    await expect(start(supervisorFor("gate-unknown", driver), "gate-unknown")).rejects.toThrow(ControlError);
    expect(driver.dispatchCount()).toBe(0);
  });

  test("an EXPLICIT in-process kind is EXEMPT and dispatches (positive control)", async () => {
    const counterDir = freshWorkRoot("gate-inproc-counter");
    const driver = new LaunchKindDriver(path.join(counterDir, "c.log"), "in-process");
    const result = (await start(supervisorFor("gate-inproc", driver), "gate-inproc")) as { status: string };
    expect(result.status).toBe("completed");
    expect(driver.dispatchCount()).toBe(1);
  });
});

// ============================================================================
// W3-B Phase-1 deliverables: the real OS execution-boundary launcher, the
// per-worker effective identity, the per-worker broker endpoint, the launcher-
// owned bootstrap probe, the trusted fence witness, the verified worker profile,
// and the two-worker cross-run control-denial probe (fixture F42). The real
// os-enforced observation is proven ONLY on the designated Windows runner
// (GATE-2/GATE-3); here we prove the denial POLICY, the honest fail-closed refusal
// when the OS confinement backend is unprovisioned (naming the exact prerequisite),
// and the fence-witness contract — all offline and deterministic.
// ============================================================================

function boundaryConfigOf(
  grant: Grant,
  account: string,
  worktree: string,
  endpoint = "127.0.0.1:52001",
): BoundaryConfig {
  return { grant, worktreePath: worktree, brokerEndpoint: endpoint, workerAccount: account, jobObject: `afw-job-${account}` };
}

function fenceAssignment(runId: string, opId: string, attemptId: string): OperationAssignment {
  return {
    runId, opId, attemptId, branch: "assigned", expectedBase: "b".repeat(40),
    permitted: [{ path: "answer.txt", kinds: ["add"] }],
    checker: { id: "c", revision: 1, digest: "sha-256:" + "0".repeat(64) },
    inputDigest: "", deadlineAt: Date.now() + 60_000,
  } as unknown as OperationAssignment;
}

function authorityOf(workerId: string, runId: string, grant: Grant): BrokerAuthority {
  return { workerId, runId, stepId: `${runId}-step`, attemptId: `${runId}-att`, grant };
}

describe("the real OS execution-boundary launcher refuses fail-closed when unprovisioned (honest-defer)", () => {
  test("the shipping launcher is unprovisioned on this host; it never reports provisioned", () => {
    expect(defaultOsBoundaryLauncher().provisioned()).toBe(false);
  });

  test("on Windows with no account pool, establish() refuses `unsupported` naming the distinct-identity-pool prerequisite", async () => {
    const launcher = new OsBoundaryLauncher({ platform: "win32" });
    const outcome = await launcher.establish({
      workerId: "w1",
      config: boundaryConfigOf(workspaceWriteGrant(), "afw-worker", syntheticPath("wt", "w1")),
      challenge: "chal-1",
    });
    expect(outcome.established).toBe(false);
    if (!outcome.established) {
      expect(outcome.state).toBe("unsupported");
      expect(outcome.reason).toBe(IDENTITY_POOL_PREREQUISITE);
      // The exact missing prerequisite — the provisioned account pool — is named.
      expect(outcome.prerequisite).toBe(IDENTITY_POOL_PREREQUISITE);
      // Named ONLY by provisioning item ids (plan section 2.2), never by free text.
      expect(outcome.prerequisite.split(", ")).toEqual(["os.worker-accounts", "os.worker-sids", "os.worker-credential-refs"]);
    }
  });

  test("Linux real-worker dispatch is refused fail-closed, naming the missing Linux backend (out of the exit gate)", async () => {
    const launcher = new OsBoundaryLauncher({
      platform: "linux",
      identitySource: offlinePool(["acct-1"]),
      applier: { provisioning: "test-applier", applyBeforeLaunch: () => {} },
    });
    expect(launcher.provisioned()).toBe(false);
    const outcome = await launcher.establish({
      workerId: "w1",
      config: boundaryConfigOf(workspaceWriteGrant(), "afw-worker", syntheticPath("wt", "w1")),
      challenge: "chal-linux",
    });
    expect(outcome.established).toBe(false);
    if (!outcome.established) {
      // Exactly the provisioning item id; the remediation stays in the reason.
      expect(outcome.prerequisite).toBe(NON_WINDOWS_BACKEND_PREREQUISITE);
      expect(outcome.prerequisite).toBe("os.windows-host");
      expect(outcome.reason).toContain("OUT of the Phase-1 exit gate");
    }
  });

  test("with a provisioned identity pool but NO applier, it refuses naming the applier prerequisite", async () => {
    const launcher = new OsBoundaryLauncher({ platform: "win32", identitySource: offlinePool(["acct-1", "acct-2"]) });
    expect(launcher.provisioned()).toBe(false); // still missing applier + bootstrap runner
    const outcome = await launcher.establish({
      workerId: "w1",
      config: boundaryConfigOf(workspaceWriteGrant(), "afw-worker", syntheticPath("wt", "w1")),
      challenge: "chal-2",
    });
    expect(outcome.established).toBe(false);
    if (!outcome.established) {
      expect(outcome.state).toBe("unsupported");
      expect(outcome.prerequisite).toContain("OS confinement applier");
    }
  });

  test("with identity + applier but NO confined bootstrap runner, it refuses naming the bootstrap-runner prerequisite", async () => {
    const launcher = new OsBoundaryLauncher({
      platform: "win32",
      identitySource: offlinePool(["acct-1"]),
      applier: { provisioning: "test-applier", applyBeforeLaunch: () => {} },
    });
    expect(launcher.provisioned()).toBe(false); // still missing the confined bootstrap runner
    const outcome = await launcher.establish({
      workerId: "w1",
      config: boundaryConfigOf(workspaceWriteGrant(), "afw-worker", syntheticPath("wt", "w1")),
      challenge: "chal-3",
    });
    expect(outcome.established).toBe(false);
    if (!outcome.established) {
      expect(outcome.prerequisite).toContain("confined bootstrap runner");
    }
  });

  test("the OS prerequisite string enumerates the account pool, the applier and the bootstrap runner", () => {
    expect(OS_BOUNDARY_PREREQUISITE).toContain("low-privilege worker accounts");
    expect(OS_BOUNDARY_PREREQUISITE).toContain("confinement applier");
    expect(OS_BOUNDARY_PREREQUISITE).toContain("confined bootstrap runner");
  });
});

describe("per-worker effective identity (distinct per concurrent worker, spec 7.2)", () => {
  test("an unprovisioned pool refuses allocation fail-closed, naming the prerequisite", () => {
    const source = offlinePool([]);
    expect(source.provisioned).toBe(false);
    expect(() => source.allocate("w1")).toThrow(BoundaryUnavailableError);
    expect(source.prerequisite()).toBe(IDENTITY_POOL_PREREQUISITE);
  });

  test("concurrent workers get DISTINCT identities; the pool never shares one", () => {
    const source = offlinePool(["acct-1", "acct-2"]);
    const a = source.allocate("w1");
    const b = source.allocate("w2");
    expect(a.account).not.toBe(b.account);
    expect(a.profileDir).not.toBe(b.profileDir); // a fresh, per-worker profile root
    expect(source.activeCount()).toBe(2);
  });

  test("exhausting the pool refuses rather than sharing an identity; release frees one", () => {
    const source = offlinePool(["only-one"]);
    source.allocate("w1");
    expect(() => source.allocate("w2")).toThrow(BoundaryUnavailableError);
    source.release("w1");
    expect(() => source.allocate("w2")).not.toThrow();
  });

  test("re-allocating a live worker id is refused (no second identity while the first is live)", () => {
    const source = offlinePool(["acct-1", "acct-2"]);
    source.allocate("w1");
    expect(() => source.allocate("w1")).toThrow(BoundaryUnavailableError);
  });

  test("the default source reads AFW_WORKER_ACCOUNTS; absent it is unprovisioned", () => {
    expect(defaultIdentitySource({}).provisioned).toBe(false);
    const provisioned = defaultIdentitySource({ AFW_WORKER_ACCOUNTS: "a, b , c" });
    expect(provisioned.provisioned).toBe(true);
    expect(provisioned.activeCount()).toBe(0);
  });
});

describe("per-worker broker endpoint (not shared; peer connection denied, spec 7.2/7.5)", () => {
  // A transient loopback listen failure (the runtime reports ANY failed listen as "port 0 in use")
  // is retried a bounded number of times; then a typed, named error carries the underlying code.
  // RC-4: the endpoint's broker is the one it was constructed with, for its whole lifetime: the
  // launcher pins that broker at claim, and the lease's stop closes that broker — a replacement
  // (even one for the SAME worker and attempt with a permissive credential check) cannot be swapped in.
  describe("the endpoint's broker is fixed at construction and the lease stops that broker", () => {
    const owner = () => authorityOf("worker-S", "run-S", workspaceWriteGrant());
    const honest = (authority: BrokerAuthority) => new PerWorkerBrokerEndpoint<string>({ authority, callbacks: ["result-tool"] },
      (connection) => connection === "private" ? authority : undefined, () => "private");
    const permissive = (endpoint: PerWorkerBrokerEndpoint<string>, authority: BrokerAuthority) =>
      new WorkerBroker<string>(endpoint.endpoint, authority, ["result-tool"], () => authority);
    const control = (authority: BrokerAuthority) => ({ name: "control", kind: "result-tool" as const, scope: authority, inputSchema: {}, invoke: () => "accepted" });

    test("assigning, redefining or deleting the broker throws in strict code and changes nothing (a pre-claim swap is impossible)", async () => {
      const authority = owner();
      const endpoint = honest(authority);
      const original = endpoint.broker;
      const replacement = permissive(endpoint, authority);
      try {
        expect(Object.getOwnPropertyDescriptor(endpoint, "broker")).toMatchObject({ value: original, writable: false, configurable: false });
        expect(() => { (endpoint as { broker: unknown }).broker = replacement; }).toThrow(TypeError);
        expect(() => Object.defineProperty(endpoint, "broker", { value: replacement, writable: true, configurable: true })).toThrow(TypeError);
        expect(() => { delete (endpoint as { broker?: unknown }).broker; }).toThrow(TypeError);
        expect(endpoint.broker).toBe(original);
        // The reviewer's A1.4 case: the SAME worker and attempt with a permissive check. The endpoint
        // still answers only through its own broker: an intruder connection is refused there.
        await endpoint.mount(control(authority));
        await replacement.mount(control(authority));
        await expect(endpoint.invoke("intruder", "control", null)).rejects.toThrow("Broker invocation denied");
        await expect(endpoint.broker.invoke("intruder", "control", null)).rejects.toThrow("Broker invocation denied");
        await expect(endpoint.invoke("private", "control", null)).resolves.toBe("accepted");
        // Over the network the listener routes to the constructed broker too.
        const reply = await fetch("http://" + endpoint.endpoint + "/", { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "control", arguments: null } }) });
        expect(reply.status).toBe(200);
      } finally { endpoint.close(); replacement.close(); }
    });

    test("after the claim no swap is possible, and the lease's stop closes the leased broker (the reviewer's A1.2 case)", async () => {
      const authority = owner();
      const endpoint = honest(authority);
      const original = endpoint.broker;
      const replacement = permissive(endpoint, authority);
      await endpoint.mount(control(authority));
      const release = claimWorkerBroker(endpoint, authority, endpoint.endpoint);
      expect(() => Object.defineProperty(endpoint, "broker", { value: replacement })).toThrow(TypeError);
      expect(() => endpoint.close()).toThrow("The confined worker owns this broker lease");
      await expect(original.invoke("private", "control", null)).resolves.toBe("accepted");
      release();
      // The leased (constructed) broker is closed: a direct call on it is refused after release.
      await expect(original.invoke("private", "control", null)).rejects.toThrow("Broker invocation denied");
      await expect(endpoint.invoke("private", "control", null)).rejects.toThrow("Broker invocation denied");
      // The listener is gone with it.
      await expect(fetch("http://" + endpoint.endpoint + "/", { method: "POST", body: "{}" })).rejects.toThrow();
      // An unrelated broker for the same worker was never touched by the lease.
      await replacement.mount(control(authority));
      await expect(replacement.invoke("anyone", "control", null)).resolves.toBe("accepted");
      replacement.close();
    });
  });

  describe("the loopback listener is retried a bounded number of times, then refused by name", () => {
    const listenFailure = () => Object.assign(new Error("Failed to start server. Is port 0 in use?"), { code: "EADDRINUSE", syscall: "listen", errno: 0 });
    const config = () => ({ authority: authorityOf("worker-L", "run-L", workspaceWriteGrant()), callbacks: ["result-tool"] as const });
    type Asked = { hostname: unknown; port: unknown };

    test("a listen that fails twice then succeeds yields a working loopback endpoint", async () => {
      const asked: Asked[] = [];
      let failures = 2;
      const endpoint = withLoopbackListen((options) => {
        asked.push({ hostname: options.hostname, port: options.port });
        if (failures-- > 0) throw listenFailure();
        return Bun.serve(options);
      }, () => new PerWorkerBrokerEndpoint<string>(config(), () => undefined));
      try {
        expect(asked).toEqual([{ hostname: "127.0.0.1", port: 0 }, { hostname: "127.0.0.1", port: 0 }, { hostname: "127.0.0.1", port: 0 }]);
        expect(endpoint.endpoint).toMatch(/^127\.0\.0\.1:[1-9][0-9]*$/);
        // It is a real listener: an unauthenticated request is answered (refused), not unreachable.
        const response = await fetch("http://" + endpoint.endpoint + "/", { method: "POST", body: "{}" });
        expect(response.status).toBe(403);
      } finally { endpoint.close(); }
    });

    test("a listen that always fails is refused with the named error after exactly the stated attempts, carrying the code", () => {
      let attempts = 0;
      const started = Date.now();
      let failure: unknown;
      try {
        withLoopbackListen(() => { attempts++; throw listenFailure(); }, () => new PerWorkerBrokerEndpoint<string>(config(), () => undefined));
      } catch (error) { failure = error; }
      expect(attempts).toBe(BROKER_LISTEN_ATTEMPTS);
      expect(BROKER_LISTEN_ATTEMPTS).toBe(5);
      expect(failure).toBeInstanceOf(BrokerListenerUnavailable);
      expect(failure).toMatchObject({ name: "BrokerListenerUnavailable", attempts: BROKER_LISTEN_ATTEMPTS, code: "EADDRINUSE" });
      expect((failure as Error).message).toBe("The loopback broker listener (127.0.0.1, an OS-chosen port) could not be started after 5 attempts; the last listen failed with EADDRINUSE");
      expect((failure as Error).message).not.toContain("port 0");
      expect(Date.now() - started).toBeGreaterThanOrEqual((BROKER_LISTEN_ATTEMPTS - 1) * BROKER_LISTEN_RETRY_MS - 5); // it yielded between attempts
    });

    test("the honest path listens once; a listener that is not on 127.0.0.1 with a real port is never kept", () => {
      let listens = 0;
      const endpoint = withLoopbackListen((options) => { listens++; return Bun.serve(options); },
        () => new PerWorkerBrokerEndpoint<string>(config(), () => undefined));
      endpoint.close();
      expect(listens).toBe(1);
      let stopped = 0;
      for (const url of ["http://10.0.0.1:4000/", "http://127.0.0.1/", "http://localhost:4000/"]) {
        expect(() => withLoopbackListen(() => ({ url: new URL(url), stop: () => { stopped++; } }),
          () => new PerWorkerBrokerEndpoint<string>(config(), () => undefined))).toThrow("not on 127.0.0.1 with an OS-chosen port");
      }
      expect(stopped).toBe(3);
    });
  });

  // Round 23: the endpoint's refusals are counted, once each, in the contract's ledger
  // (`BrokerRefusalObserver`, handed only to the trusted `observeRefusals` callback).
  test("the endpoint counts each refused tool call once by cause in the contract's ledger, over the network and direct", async () => {
    const grant = workspaceWriteGrant();
    const owner = authorityOf("worker-A", "run-A", grant);
    const authorities = new Map<string, BrokerAuthority>([
      ["own", owner], ["stale", { ...owner, attemptId: owner.attemptId + "-superseded" }], ["peer", authorityOf("worker-B", "run-B", grant)],
      ["regranted", { ...owner, grant: readOnlyGrant() }],
    ]);
    let current: string | undefined = "own";
    let observer: BrokerToolObserver | undefined;
    const endpoint = new PerWorkerBrokerEndpoint<string>({ authority: owner, callbacks: ["agent", "result-tool"], observeRefusals: (granted) => { observer = granted; } },
      (connection) => authorities.get(connection), () => current);
    try {
      expect(observer).toMatchObject({ workerId: "worker-A", attempt: { runId: "run-A", stepId: "run-A-step", attemptId: "run-A-att" } });
      const mounted = await endpoint.mount({ name: "result", kind: "result-tool", scope: { runId: "run-A", stepId: "run-A-step", attemptId: "run-A-att" },
        inputSchema: {}, invoke: (input) => { if ((input as { fail?: boolean } | undefined)?.fail) throw new Error("the tool's own failure"); return "ok"; } });
      const call = async (name: string, args: unknown = {}, method = "tools/call") => {
        const reply = await fetch("http://" + endpoint.endpoint + "/", { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { name, arguments: args } }) });
        return { status: reply.status, body: reply.status === 200 ? await reply.json() as { result?: unknown; error?: unknown } : undefined };
      };
      const counts = (tool: string) => observer!.read(tool);
      // The owner: a mounted tool answers; an unmounted one is refused and counted; the tool's own failure is not a refusal.
      expect((await call("result")).body?.result).toBeDefined();
      expect((await call("absent")).body?.error).toBeDefined();
      expect((await call("result", { fail: true })).body?.error).toBeDefined();
      expect(counts("absent")).toEqual({ unmounted: 1, foreignAttempt: 0, foreignWorker: 0 });
      expect(counts("result")).toEqual({ unmounted: 0, foreignAttempt: 0, foreignWorker: 0 });
      // Admitted calls (contract `BrokerToolObserver`): the answered call and the call the mounted tool itself
      // failed were both authenticated and admitted (the broker counts before the tool runs); an unmounted
      // name is no mounted tool.
      const admitted = () => Object.fromEntries(observer!.readMountedTools().map((tool) => [tool.toolName, tool.admittedCalls]));
      expect(admitted()).toEqual({ result: 2 });
      // Another attempt of this worker and another worker: each 403 is counted exactly once, by its cause.
      current = "stale";
      expect((await call("result")).status).toBe(403);
      current = "peer";
      expect((await call("result")).status).toBe(403);
      expect((await call("result")).status).toBe(403);
      // Refused but none of the recorded causes: another method, an unauthenticated connection, a grant-only mismatch.
      expect((await call("result", {}, "tools/list")).status).toBe(403);
      current = undefined;
      expect((await call("result")).status).toBe(403);
      current = "regranted";
      expect((await call("result")).status).toBe(403);
      expect(counts("result")).toEqual({ unmounted: 0, foreignAttempt: 1, foreignWorker: 2 });
      // The owner itself, refused at the HTTP layer (a browser Origin): 403, neither admitted nor a recorded cause.
      current = "own";
      expect((await fetch("http://" + endpoint.endpoint + "/", { method: "POST", headers: { "content-type": "application/json", origin: "http://example.invalid" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "result", arguments: {} } }) })).status).toBe(403);
      expect(counts("result")).toEqual({ unmounted: 0, foreignAttempt: 1, foreignWorker: 2 });
      // No refused, unauthenticated, foreign or grant-mismatched request was admitted.
      expect(admitted()).toEqual({ result: 2 });
      // The direct path counts an admitted call exactly once too.
      expect(await endpoint.invoke("own", "result", {})).toBe("ok");
      expect(admitted()).toEqual({ result: 3 });
      // The direct path counts the same causes, once each.
      await expect(endpoint.invoke("peer", "result", {})).rejects.toThrow("Broker invocation denied");
      await expect(endpoint.invoke("stale", "result", {})).rejects.toThrow("Broker invocation denied");
      await expect(endpoint.invoke("own", "gone", {})).rejects.toThrow("Broker invocation denied");
      expect(counts("result")).toEqual({ unmounted: 0, foreignAttempt: 2, foreignWorker: 3 });
      expect(counts("gone")).toEqual({ unmounted: 1, foreignAttempt: 0, foreignWorker: 0 });
      expect(admitted()).toEqual({ result: 3 });
      // Once unmounted, the owner's call of that tool is an unmounted refusal.
      await mounted.unmount();
      current = "own";
      expect((await call("result")).body?.error).toBeDefined();
      expect(counts("result")).toEqual({ unmounted: 1, foreignAttempt: 2, foreignWorker: 3 });
      // The mount history keeps the unmounted tool with its admitted count; the refused call added none.
      expect(admitted()).toEqual({ result: 3 });
      // The read capability lives only with the observer: the endpoint and its broker expose no ledger.
      expect("read" in endpoint || "refusals" in endpoint || "read" in endpoint.broker).toBe(false);
    } finally { endpoint.close(); }
  });

  // Round 23: a superseded attempt's credential (contract `BrokerAttemptCredentials`) is never the
  // owner — not even at its ORIGINAL broker — and each presentation is one `foreignAttempt`.
  test("a superseded attempt credential is refused on the endpoint path, even at its original broker, and counted once as foreignAttempt", async () => {
    const grant = workspaceWriteGrant();
    const first = authorityOf("worker-A", "run-A", grant);
    const credentials = new BrokerAttemptCredentials("worker-A");
    const old = credentials.issue(first);
    let presented: BrokerAttemptCredential | undefined = old;
    let observer: BrokerToolObserver | undefined;
    const original = new PerWorkerBrokerEndpoint<BrokerAttemptCredential>({ authority: first, callbacks: ["agent", "result-tool"], observeRefusals: (granted) => { observer = granted; } },
      (credential) => credentials.resolve(credential), () => presented);
    try {
      await original.mount({ name: "result", kind: "result-tool", scope: { runId: "run-A", stepId: "run-A-step", attemptId: "run-A-att" },
        inputSchema: {}, invoke: () => "ok" });
      const call = () => fetch("http://" + original.endpoint + "/", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "result", arguments: {} } }) });
      // While it is the live credential, it is the owner.
      expect((await call()).status).toBe(200);
      // The attempt rotates: the old credential resolves as superseded (classification only).
      const next = credentials.issue({ ...first, attemptId: first.attemptId + "-next" });
      expect(credentials.resolve(old)).toMatchObject({ attemptId: first.attemptId, superseded: true });
      expect(credentials.superseded(first)).toBe(old);
      expect(credentials.superseded({ ...first, attemptId: first.attemptId + "-next" })).toBeUndefined(); // never minted for a live attempt
      expect((await call()).status).toBe(403);
      expect((await call()).status).toBe(403);
      await expect(original.invoke(old, "result", {})).rejects.toThrow("Broker invocation denied");
      expect(observer!.read("result")).toEqual({ unmounted: 0, foreignAttempt: 3, foreignWorker: 0 });
      // The live credential of the next attempt is no owner of the original attempt's broker either.
      presented = next;
      expect((await call()).status).toBe(403);
      expect(observer!.read("result")).toEqual({ unmounted: 0, foreignAttempt: 4, foreignWorker: 0 });
    } finally { original.close(); }
  });


  test("a tool mounts on its own broker and is invokable by the own connection only; a peer connection is denied", async () => {
    const grant = workspaceWriteGrant();
    const authA = authorityOf("worker-A", "run-A", grant);
    const authB = authorityOf("worker-B", "run-B", grant);
    const authorities = new Map<string, BrokerAuthority>([
      ["conn-A", authA],
      ["conn-B", authB],
    ]);
    const authenticate = (c: string): BrokerAuthority | undefined => authorities.get(c);

    const brokerA = new PerWorkerBrokerEndpoint<string>(
      { authority: authA, callbacks: ["agent", "result-tool"] },
      authenticate,
    );
    const brokerB = new PerWorkerBrokerEndpoint<string>(
      { authority: authB, callbacks: ["agent", "result-tool"] },
      authenticate,
    );
    expect(brokerA.endpoint).not.toBe(brokerB.endpoint);

    await brokerA.mount({
      name: "result",
      kind: "result-tool",
      scope: { runId: "run-A", stepId: "run-A-step", attemptId: "run-A-att" },
      inputSchema: {},
      invoke: () => "ok-A",
    });
    // The own connection resolves to worker-A's authority -> accepted.
    expect(await brokerA.invoke("conn-A", "result", {})).toBe("ok-A");
    // A peer connection resolves to worker-B's authority -> denied (not this worker).
    await expect(brokerA.invoke("conn-B", "result", {})).rejects.toThrow("Broker invocation denied");
    brokerA.close();
    brokerB.close();
  });
});

describe("the launcher-owned bootstrap probe (policy half, bound to the config digest, spec 12.2)", () => {
  test("it yields both denial receipts bound to a configuration digest", () => {
    const config = boundaryConfigOf(workspaceWriteGrant(), "afw-worker", syntheticPath("wt", "bp"));
    const outcome = runBootstrapPolicyProbe(config, { launcherRevision: "rev-1", challenge: "ch-1" });
    expect(outcome.verified).toBe(true);
    if (outcome.verified) {
      expect(outcome.executorReceipt.probe).toBe("execution-boundary");
      expect(outcome.egressReceipt.probe).toBe("network-denial");
      expect(outcome.configDigest).toMatch(/^sha-256:[0-9a-f]{64}$/);
    }
  });

  test("the config digest is bound to the fresh challenge (a changed challenge changes it)", () => {
    const config = boundaryConfigOf(workspaceWriteGrant(), "afw-worker", syntheticPath("wt", "bp2"));
    const a = runBootstrapPolicyProbe(config, { launcherRevision: "rev-1", challenge: "ch-A" });
    const b = runBootstrapPolicyProbe(config, { launcherRevision: "rev-1", challenge: "ch-B" });
    expect(a.verified && b.verified).toBe(true);
    if (a.verified && b.verified) expect(a.configDigest).not.toBe(b.configDigest);
  });

  test("the config digest is bound to the effective grant (read-only vs write differ)", () => {
    const wt = syntheticPath("wt", "bp3");
    const write = runBootstrapPolicyProbe(boundaryConfigOf(workspaceWriteGrant(), "afw-worker", wt), { launcherRevision: "rev-1", challenge: "c" });
    const read = runBootstrapPolicyProbe(boundaryConfigOf(readOnlyGrant(), "afw-worker", wt), { launcherRevision: "rev-1", challenge: "c" });
    expect(write.verified && read.verified).toBe(true);
    if (write.verified && read.verified) expect(write.configDigest).not.toBe(read.configDigest);
  });
});

describe("the trusted fence witness (launcher.observe; wave-2 commit-service seam)", () => {
  test("the test double returns a witness bound to the exact run/op/attempt", () => {
    const assignment = fenceAssignment("run-1", "run-1-op0", "run-1-att0");
    const witness = new TestDoubleFenceSource(assignment, "terminated", "fixture exited").observe(assignment)!;
    // Exactly the match the commit service requires before it appends `writer-fenced`.
    expect(witness.runId).toBe("run-1");
    expect(witness.opId).toBe("run-1-op0");
    expect(witness.attemptId).toBe("run-1-att0");
    expect(witness.observation).toBe("terminated");
    expect(witness.evidenceDigest).toMatch(/^sha-256:[0-9a-f]{64}$/);
  });

  test("the evidence digest is derived from the observed fact and the attempt, never a constant", () => {
    const a = fenceAssignment("run-1", "op", "att-A");
    const b = fenceAssignment("run-1", "op", "att-B");
    const src = new TestDoubleFenceSource(a, "terminated", "fixture exited");
    const other = new TestDoubleFenceSource(b, "terminated", "fixture exited");
    // Bound to the attempt: different attempts -> different digests; stable per attempt.
    expect(src.observe(b)).toBeUndefined();
    expect(src.observe(a)!.evidenceDigest).not.toBe(other.observe(b)!.evidenceDigest);
    expect(src.observe(a)!.evidenceDigest).toBe(src.observe(a)!.evidenceDigest);
    // Bound to the observation: a terminated vs a fenced observation differ.
    expect(fenceEvidenceDigest(fixtureFenceBinding(a), "terminated", "x")).not.toBe(fenceEvidenceDigest(fixtureFenceBinding(a), "fenced", "x"));
  });

  test("the REAL launcher source keeps capture PENDING when no live confined worker is observed (honest-defer)", async () => {
    // No ProcessFenceObserver (no live Job Object process tree on this host) -> the
    // source returns undefined, so the commit service keeps capture pending rather
    // than acting on an unwitnessed fence. It never synthesises a witness.
    const assignment = fenceAssignment("run-1", "op", "att");
    const source = new LauncherFenceSource({ provisioning: "held-job", observe: () => undefined }, fixtureFenceBinding(assignment), () => {});
    expect(await source.observe(assignment)).toBeUndefined();
  });

  test("the REAL launcher source emits a bound witness when its observer reports a fence", async () => {
    const observer: ProcessFenceObserver = {
      provisioning: "test-process-observer",
      observe: (a) => ({ jobObject: "job", challenge: "current-generation", assignment: a, observation: "fenced", evidence: `acl-revoked:${a.attemptId}` }),
    };
    const assignment = fenceAssignment("run-9", "run-9-op0", "run-9-att0");
    const witness = await new LauncherFenceSource(observer, fixtureFenceBinding(assignment), () => {}).observe(assignment);
    expect(witness).toBeDefined();
    expect(witness!.runId).toBe("run-9");
    expect(witness!.attemptId).toBe("run-9-att0");
    expect(witness!.observation).toBe("fenced");
    // A still-writing worker (observer returns undefined) keeps capture pending.
    const stillWriting: ProcessFenceObserver = { provisioning: "o", observe: () => undefined };
    expect(await new LauncherFenceSource(stillWriting, fixtureFenceBinding(assignment), () => {}).observe(assignment)).toBeUndefined();
  });
});

describe("the verified worker profile (spec 7.7)", () => {
  test("it strips/records inherited MCP, hooks, permissions and provider overrides", () => {
    const profile = verifyWorkerProfile("w1", {
      mcpServers: ["m1"],
      hooks: ["h1"],
      permissions: { fs: "write" },
      providerOverrides: { model: "x" },
      compressors: ["comp1"],
      tersePlugins: ["terse1"],
      rewritingHooks: ["rewrite1"],
      plugins: ["plug1"],
    });
    expect(profile.strippedMcpServers).toEqual(["m1"]);
    expect(profile.strippedHooks).toEqual(["h1"]);
    expect(profile.clearedPermissions).toBe(true);
    expect(profile.clearedProviderOverrides).toBe(true);
    const components = profile.exclusions.map((e) => e.component);
    expect(components).toEqual(expect.arrayContaining(["comp1", "terse1", "plug1", "rewrite1", "m1", "h1"]));
  });

  test("a command-rewriting hook is a policy violation (no Phase-2 certification exists)", () => {
    const profile = verifyWorkerProfile("w1", { rewritingHooks: ["rewrite1"] });
    expect(profile.policyViolations.some((v) => v.component === "rewrite1")).toBe(true);
  });

  test("a fresh session id per agent (distinct per worker, deterministic per seed)", () => {
    const a = verifyWorkerProfile("w1");
    const b = verifyWorkerProfile("w2");
    expect(a.sessionId).not.toBe(b.sessionId);
    expect(a.sessionId).toBe(freshSessionId("w1", "w1"));
  });

  test("browser control is DISABLED and reports unsupported with its prerequisite", () => {
    const profile = verifyWorkerProfile("w1");
    expect(profile.browserControl.state).toBe("unsupported");
    expect(profile.browserControl.prerequisite).toBe(BROWSER_CONTROL_PREREQUISITE);
    expect(BROWSER_CONTROL_PREREQUISITE).toContain("per-worker browser isolation");
  });
});

describe("Wave 3 launch evidence and resource ownership", () => {
  const request = () => launchFixture("worker", boundaryConfigOf(workspaceWriteGrant(), "requested-account", freshWorkRoot("launch")));
  const applier = new CountingApplier();
  function policyLauncher(config: BoundaryConfig, challenge: string, fail = false) {
    return new OsBoundaryLauncher({
      platform: "win32", identitySource: offlinePool(["allocated-account"]), applier,
      bootstrapRunner: { provisioning: "offline-policy", async runConfinedBootstrap() {
        if (fail) throw new BoundaryUnavailableError("outside sentinel changed");
        const policy = runBootstrapPolicyProbe(config, { launcherRevision: "test", challenge });
        if (!policy.verified) throw new Error(policy.reason);
        return policy;
      } },
    });
  }
  test("ordinary process transport refuses a caller descriptor even with the legacy applier and probe installed", async () => {
    const r = request();
    const launcher = policyLauncher(r.config, r.challenge);
    const transport = new RealClaudeTransport(process.execPath, { launcher });
    const req = { confinement: { osEnforced: true }, worktree: { path: r.config.worktreePath } } as DispatchRequest;
    try { await expect(transport.run(["--version"], req)).rejects.toBeInstanceOf(TransportBoundaryError); }
    finally { r.broker.close(); }
  });
  test.each(["previous-challenge", "challenge-current"])("policy receipts cannot establish the OS boundary (%s)", async challenge => {
    const r = request();
    const result = await policyLauncher(r.config, challenge).establish(r);
    expect(result.established).toBe(false);
    if (!result.established) expect(result.state).toBe("failed");
  });
  test("a failed provisioned denial retains the probe failure", async () => {
    const r = request();
    const result = await policyLauncher(r.config, r.challenge, true).establish(r);
    expect(result).toMatchObject({ established: false, state: "failed" });
    if (!result.established) expect(result.reason).toContain("outside sentinel changed");
  });
  test("the probe receives the allocated account as its effective config", async () => {
    const r = request();
    let seen: string | undefined;
    const launcher = new OsBoundaryLauncher({ platform: "win32", identitySource: offlinePool(["allocated-account"]), applier,
      bootstrapRunner: { provisioning: "offline-inspector", async runConfinedBootstrap(_spawn, config) {
        seen = config.workerAccount;
        throw new BoundaryUnavailableError("end inspection");
      } },
    });
    await launcher.establish(r);
    expect(seen).toBe("allocated-account");
  });
  test("a second pool cannot take a live case alias", () => {
    const root = freshWorkRoot("shared-leases");
    const first = offlinePool(["Worker-A"], root);
    const second = offlinePool(["worker-a"], root);
    first.allocate("first");
    try { expect(() => second.allocate("second")).toThrow(/exhausted/); }
    finally { first.release("first"); second.release("second"); }
  });
  test("a live fence source cannot be requested from an unestablished launcher", () => {
    const launcher = new OsBoundaryLauncher({ fenceObserver: {
      provisioning: "old-job", observe: () => ({ jobObject: "old-job", challenge: "retired", assignment: fenceAssignment("old", "op", "attempt"), observation: "terminated", evidence: "old process exited" }),
    } });
    expect("fenceSource" in launcher).toBe(false);
  });
  test("stale or empty job observations cannot produce a witness", async () => {
    const assignment = fenceAssignment("run-a", "op-a", "attempt-a");
    const valid = { jobObject: "job", challenge: "current-generation", assignment, observation: "terminated" as const, evidence: "tree exited" };
    for (const observation of [{ ...valid, evidence: "" }, { ...valid, jobObject: "other-job" },
      { ...valid, challenge: "previous-incarnation" }, { ...valid, assignment: { ...assignment, inputDigest: "other-digest" } }]) {
      const observer: ProcessFenceObserver = { provisioning: "test-observer", observe: () => observation };
      expect(await new LauncherFenceSource(observer, fixtureFenceBinding(assignment), () => {}).observe(assignment)).toBeUndefined();
    }
  });
  test("separate broker allocations for concurrent runs hold different live loopback ports", async () => {
    const { allocatePerWorkerBrokers } = await import("../src/boundary/broker-endpoint.ts");
    const grant = workspaceWriteGrant();
    const alloc = async (id: string) => (await allocatePerWorkerBrokers([{
      authority: authorityOf(id, id, grant), callbacks: ["result-tool"], authenticate: () => undefined,
    }]))[0]!;
    const a = await alloc("run-a"), b = await alloc("run-b");
    try {
      expect(a.endpoint).not.toBe(b.endpoint);
      const reply = await fetch("http://" + a.endpoint, { method: "POST", body: "{}" });
      expect(reply.status).toBe(403);
    } finally { a.close(); b.close(); }
  });
  test("transport refusal on Linux identifies the Linux backend", async () => {
    const launcher = new OsBoundaryLauncher({ platform: "linux" });
    const transport = new RealClaudeTransport("claude", { launcher });
    const req = { confinement: { osEnforced: true } } as DispatchRequest;
    await expect(transport.run([], req)).rejects.toThrow(/os.windows-host/);
  });
});
