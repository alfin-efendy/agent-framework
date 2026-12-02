// The operator-only, attempt-bound probe session factory (plan phase-1-wave-6-7
// section 1.1 item 8; spec 12.2, Decision 5). A REAL `OsBoundaryLauncher` over the
// confined-dispatch test backends establishes both workers; the handoff is then checked
// by the contract's `verifyProbeAttempt` through its DEFAULT verifier (the launcher's own
// live issuance) — no substituted issuance check. Unsupported runners are withheld with
// vocabulary prerequisites; the lifecycle releases leases only on the launcher's witness.

import { describe, expect, test } from "bun:test";
import { launchChallengeOf } from "@afw/schemas";
import type { ProbeSubject } from "@afw/schemas";
import { OsBoundaryLauncher } from "../src/boundary/index.ts";
import { launcherIssuanceOf, verifyProbeAttempt, probeLaunchBindingOf, type ProbeAttempt, type ProbeAttemptRequest } from "../src/contracts/index.ts";
import { createProbeSessionFactory } from "../src/supervisor/probe-session.ts";
import { freshWorkRoot } from "./helpers.ts";
import { ConfinedRecordingDriver, OFFLINE_ROUTE, confinedLauncher } from "./_confined-doubles.ts";
import type { DispatchRequest } from "../src/index.ts";

const HOST = process.platform === "win32" ? "windows" : "linux";
let unique = 0;
const subject: ProbeSubject = { driver: "opencode", harness: "opencode", mode: OFFLINE_ROUTE, adapterVersion: "1.0.0", model: "m",
  harnessVersion: "v", hostOS: "windows", policy: "probe-default" };

function requestOf(): ProbeAttemptRequest {
  const revision = "rev-probe";
  const nonce = `nonce-${++unique}-0123456789abcdef`;
  return { probeId: `gate-2/opencode/${OFFLINE_ROUTE}`, driverId: "opencode", route: OFFLINE_ROUTE, subject, revision, nonce,
    challenge: launchChallengeOf(revision, subject, nonce), controls: ["executorWrite", "egressDenied"] };
}

function factoryOver(fixture: ReturnType<typeof confinedLauncher>) {
  const driver = new ConfinedRecordingDriver(fixture.launcher, {}, { id: "opencode" });
  return createProbeSessionFactory({ launcher: fixture.launcher, drivers: { opencode: driver }, route: fixture.seam().route,
    workRoot: freshWorkRoot("probe-session"), hostOS: HOST });
}

/** Open one worker's confined child through the launcher's real `open` (the exerciser side's launch). */
async function openWorker(launcher: OsBoundaryLauncher, attempt: ProbeAttempt, index: 0 | 1): Promise<void> {
  const worker = attempt.workers[index];
  const spawn = worker.confinement.spawn;
  const req = {
    opId: spawn.assignment.opId, runId: spawn.assignment.runId, attemptId: spawn.assignment.attemptId, stepId: spawn.stepId,
    worktree: { path: spawn.checkout, owner: spawn.assignment.runId, baseCommit: spawn.assignment.expectedBase },
    // Each worker opens under its OWN issued grant (the two workers are differently authorized).
    grant: JSON.parse(spawn.grantCanonical), confinement: spawn,
  } as unknown as DispatchRequest;
  const child = await OsBoundaryLauncher.prototype.open.call(launcher, req, spawn.executable, [], spawn.route, "text");
  await child.exited;
}

describe("the probe session factory (production side of the handoff)", () => {
  test("an opened attempt verifies through the DEFAULT launcher issuance check and yields a launch binding", async () => {
    const fixture = confinedLauncher();
    const request = requestOf();
    const outcome = await factoryOver(fixture).openProbeAttempt(request);
    expect(outcome.opened).toBe(true);
    const verdict = verifyProbeAttempt(request, outcome);
    expect(verdict).toMatchObject({ verified: true });
    if (!outcome.opened) return;
    const { attempt } = outcome;
    const [a, b] = attempt.workers;
    expect(a.workerIdentity).not.toBe(b.workerIdentity);
    expect(a.confinement.spawn.challenge).not.toBe(b.confinement.spawn.challenge);
    expect(a.confinement.spawn.route).toBe(OFFLINE_ROUTE);
    expect(a.worktree.startsWith("/")).toBe(false); // printed relative to the work root, never a machine path
    const binding = probeLaunchBindingOf(attempt);
    expect(binding.attemptChallenge).toBe(request.challenge);
    expect(binding.workers.map((w) => w.account).sort()).toEqual([a.workerIdentity, b.workerIdentity].sort());
    // Closing releases both leases once the launcher witnesses each job's end.
    await openWorker(fixture.launcher, attempt, 0);
    await openWorker(fixture.launcher, attempt, 1);
    expect(await attempt.lifecycle.close()).toMatchObject({ released: true });
    expect(attempt.lifecycle.state()).toBe("closed");
    expect(verifyProbeAttempt(request, outcome)).toMatchObject({ verified: false }); // a closed attempt no longer verifies
  });

  test("the attempt seals dispatchBinding from the REAL production context; a substituted context or driver instance is rejected by the default verifier", async () => {
    const fixture = confinedLauncher();
    const request = requestOf();
    const outcome = await factoryOver(fixture).openProbeAttempt(request);
    if (!outcome.opened) throw new Error("expected an opened attempt");
    const attempt = outcome.attempt;
    // The sealed binding: the subject digest and two ORDERED per-worker dispatch digests.
    expect(attempt.dispatchBinding.subjectDigest).toMatch(/^sha-256:[0-9a-f]{64}$/);
    expect(attempt.dispatchBinding.workers).toHaveLength(2);
    expect(attempt.dispatchBinding.workers[0]).not.toBe(attempt.dispatchBinding.workers[1]);
    // The context is bound to the subject and the first worker's issued broker.
    expect(attempt.driverContext).toMatchObject({ hostOS: subject.hostOS, model: subject.model, policy: subject.policy,
      probeRevision: request.revision, harness: subject.harness });
    expect(attempt.driverContext.broker?.endpoint).toBe(attempt.workers[0].brokerEndpoint);
    expect(verifyProbeAttempt(request, outcome)).toMatchObject({ verified: true });

    // An unrelated context (same shape, different model/policy/revision) swapped IN PLACE:
    // the handoff digest still binds, so the rejection is the dispatch-binding check itself.
    const mutable = attempt as unknown as { driverContext: unknown; driver: unknown };
    const genuineContext = mutable.driverContext;
    mutable.driverContext = { ...attempt.driverContext, model: "another-model", policy: "another-policy", probeRevision: "another-revision" };
    expect(verifyProbeAttempt(request, outcome)).toMatchObject({ verified: false, reason: expect.stringContaining("dispatch context") });
    mutable.driverContext = genuineContext;
    expect(verifyProbeAttempt(request, outcome)).toMatchObject({ verified: true });

    // A different driver INSTANCE with the same id and version is not the daemon's.
    const genuineDriver = mutable.driver;
    mutable.driver = new ConfinedRecordingDriver(fixture.launcher, {}, { id: "opencode" });
    expect(verifyProbeAttempt(request, outcome)).toMatchObject({ verified: false, reason: expect.stringContaining("driver instance") });
    mutable.driver = genuineDriver;
    expect(verifyProbeAttempt(request, outcome)).toMatchObject({ verified: true });
    // A version-ONLY mismatch (review N3): the version of the ORIGINAL sealed instance is
    // changed in place, so the instance guard still passes and only the version check can
    // refuse it; restoring the version restores the verification.
    const sealed = genuineDriver as { version: string };
    const genuineVersion = sealed.version;
    Object.defineProperty(sealed, "version", { value: "9.9.9", configurable: true, writable: true });
    expect(verifyProbeAttempt(request, outcome)).toMatchObject({ verified: false });
    Object.defineProperty(sealed, "version", { value: genuineVersion, configurable: true, writable: true });
    expect(verifyProbeAttempt(request, outcome)).toMatchObject({ verified: true });
  });

  test("an attempt answering another request, or with a swapped worker, fails verification", async () => {
    const fixture = confinedLauncher();
    const request = requestOf();
    const outcome = await factoryOver(fixture).openProbeAttempt(request);
    if (!outcome.opened) throw new Error("expected an opened attempt");
    expect(verifyProbeAttempt(requestOf(), outcome)).toMatchObject({ verified: false });
    const swapped = { opened: true as const, attempt: { ...outcome.attempt, workers: [outcome.attempt.workers[1], outcome.attempt.workers[0]] as const } };
    expect(verifyProbeAttempt(request, swapped as never)).toMatchObject({ verified: false });
  });

  test("closing without the launcher's witness fails rather than reporting a release it did not observe", async () => {
    const fixture = confinedLauncher();
    const outcome = await factoryOver(fixture).openProbeAttempt(requestOf());
    if (!outcome.opened) throw new Error("expected an opened attempt");
    await expect(outcome.attempt.lifecycle.close()).rejects.toThrow(/fence witness/);
  });

  test("a non-Windows runner is honestly withheld with a vocabulary prerequisite (never a fabricated attempt)", async () => {
    const fixture = confinedLauncher({ platform: "linux" });
    const request = requestOf();
    const outcome = await factoryOver(fixture).openProbeAttempt(request);
    expect(outcome).toMatchObject({ opened: false, state: "unsupported" });
    expect(verifyProbeAttempt(request, outcome)).toMatchObject({ verified: false, state: "unsupported", prerequisites: ["os.windows-host"] });
  });

  test("two accounts that resolve to ONE principal never yield an attempt: the second worker cannot lease a distinct principal", async () => {
    // Both accounts resolve to ONE well-formed native principal (a SID on Windows, a uid on Linux).
    const shared = process.platform === "win32" ? "S-1-5-21-1999999999-2999999999-1000-4242" : "424242";
    const fixture = confinedLauncher({ accounts: 2, principal: () => shared });
    const request = requestOf();
    const outcome = await factoryOver(fixture).openProbeAttempt(request);
    expect(outcome).toMatchObject({ opened: false, state: "busy" });
    expect(verifyProbeAttempt(request, outcome)).toMatchObject({ verified: false, state: "failed" });
  });

  test("the handed-off worker facts are the launcher's issued ones (checkout, broker, grant, assignment)", async () => {
    const fixture = confinedLauncher();
    const outcome = await factoryOver(fixture).openProbeAttempt(requestOf());
    if (!outcome.opened) throw new Error("expected an opened attempt");
    for (const worker of outcome.attempt.workers) {
      const issued = launcherIssuanceOf(worker.confinement)!.issuance;
      expect([worker.worktree, worker.brokerEndpoint, worker.grant, worker.grantDigest, worker.workerIdentity] as unknown[])
        .toEqual([issued.worktree, issued.brokerEndpoint, issued.grant, issued.grantDigest, issued.account]);
      expect([worker.runId, worker.heldOperation, worker.attemptId])
        .toEqual([issued.assignment.runId, issued.assignment.opId, issued.assignment.attemptId]);
    }
    const [a, b] = outcome.attempt.workers.map((w) => launcherIssuanceOf(w.confinement)!.issuance.principal);
    expect(a).not.toBe(b);
  });

  test("a driver the probe-scoped daemon does not register is a failure, not unsupported", async () => {
    const fixture = confinedLauncher();
    const factory = createProbeSessionFactory({ launcher: fixture.launcher, drivers: {}, route: fixture.seam().route,
      workRoot: freshWorkRoot("probe-session-missing"), hostOS: HOST });
    expect(await factory.openProbeAttempt(requestOf())).toMatchObject({ opened: false, state: "failed" });
  });
});
