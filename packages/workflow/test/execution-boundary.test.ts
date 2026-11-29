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

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { makeErrorEnvelope } from "@afw/mcp-kit";
import {
  TestDoubleBoundary,
  WindowsJobObjectBoundary,
  BoundaryUnavailableError,
  ControlError,
  RealClaudeTransport,
  TransportBoundaryError,
  FakeDriver,
  ClaudeCliDriver,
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
  type ProbeReceipt,
  type Settlement,
  type Grant,
  type WorkerExecutionBoundary,
} from "../src/index.ts";
import { Journal, recordsOfKind } from "../src/index.ts";
import * as path from "node:path";
import { makeHarness, syntheticPath, freshWorkRoot } from "./helpers.ts";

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

  test("backstop 2: a TRUE osEnforced descriptor -> launcher-confinement-unimplemented, applier NOT invoked", async () => {
    const applier = new CountingApplier();
    const transport = new RealClaudeTransport(NO_SUCH_CMD, { applier });
    const code = await codeOf(transport, reqWith(enforcedSpawn));
    expect(code).toBe("launcher-confinement-unimplemented");
    expect(applier.calls).toBe(0);
  });

  test("the unimplemented refusal carries the honest Phase-0 reason", async () => {
    const transport = new RealClaudeTransport(NO_SUCH_CMD, { applier: new CountingApplier() });
    let caught: unknown;
    try {
      await transport.run(["-p", "x"], reqWith(enforcedSpawn));
    } catch (err) {
      caught = err;
    }
    expect((caught as TransportBoundaryError).envelope.message).toContain(
      "real OS confinement is not implemented in Phase 0",
    );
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
    await expect(
      supervisor.run(
        {
          script: "async function run(){ try { return await agent('x'); } catch (e) { return 'caught'; } }",
          scriptId: "refuse",
          args: null,
          driverId: "fake",
          callerGrant: workspaceWriteGrant(),
          runId,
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
    const token = supervisor.ownerToken(runId);
    expect(token).toBeDefined();
    const card = supervisor.status(runId, token!);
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
