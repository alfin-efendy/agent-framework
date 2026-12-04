// Review blocker B4 (spec 12.2, Decision 5): the probe session factory binds the
// requested subject to the EXACT configured adapter, its selected route and that route's
// executable BEFORE leasing either worker.
//   - a subject naming a route the configured adapter did not resolve is refused before
//     any establishment (zero leases), even when the request is internally consistent;
//   - the matching route opens and verifies through the default launcher-issuance check.

import { describe, expect, spyOn, test } from "bun:test";
import { launchChallengeOf, type ProbeSubject } from "@afw/schemas";
import { verifyProbeAttempt, type ProbeAttemptRequest } from "../src/contracts/index.ts";
import { createProbeSessionFactory } from "../src/supervisor/probe-session.ts";
import { freshWorkRoot } from "./helpers.ts";
import { ConfinedRecordingDriver, OFFLINE_ROUTE, confinedLauncher } from "./_confined-doubles.ts";

// The default-budget sweep: a test whose slowest plain duration (three runs on Windows, one on WSL2) was
// 300 ms or more, or that spawns a process, opens or dials a listener or waits on a timer, has an explicit budget of
// at least ten times that duration and never below 30 s; its plain durations are in the comment beside it.
const BUDGET_30_S = 30_000;

const HOST = process.platform === "win32" ? "windows" : "linux";
let unique = 0;

function requestFor(route: string, adapterVersion = "1.0.0"): ProbeAttemptRequest {
  const subject: ProbeSubject = { driver: "opencode", harness: "opencode", mode: route, adapterVersion, model: "m",
    harnessVersion: "v", hostOS: "windows", policy: "probe-default" };
  const revision = "rev-probe";
  const nonce = `nonce-b4-${++unique}-0123456789abcdef`;
  return { probeId: `gate-2/opencode/${route}`, driverId: "opencode", route, subject, revision, nonce,
    challenge: launchChallengeOf(revision, subject, nonce), controls: ["executorWrite", "egressDenied"] };
}

function factory(label: string) {
  const fixture = confinedLauncher();
  const establish = spyOn(fixture.launcher, "establish");
  const driver = new ConfinedRecordingDriver(fixture.launcher, {}, { id: "opencode" });
  const probes = createProbeSessionFactory({ launcher: fixture.launcher, drivers: { opencode: driver }, route: fixture.seam().route,
    workRoot: freshWorkRoot(label), hostOS: HOST });
  return { probes, establish };
}

describe("B4: the requested probe subject is bound to the configured adapter's selected route", () => {
  test("a subject naming a route the adapter did not resolve is refused before leasing either worker", async () => {
    const { probes, establish } = factory("b4-mismatch");
    const request = requestFor("another-route");
    const outcome = await probes.openProbeAttempt(request);
    expect(outcome).toMatchObject({ opened: false, state: "failed" });
    expect(establish).toHaveBeenCalledTimes(0);
    expect(verifyProbeAttempt(request, outcome)).toMatchObject({ verified: false });
  });

  test("a subject naming another adapter version is refused before leasing", async () => {
    const { probes, establish } = factory("b4-version");
    const outcome = await probes.openProbeAttempt(requestFor(OFFLINE_ROUTE, "9.9.9"));
    expect(outcome).toMatchObject({ opened: false, state: "failed" });
    expect(establish).toHaveBeenCalledTimes(0);
  });

  // Plain: 190 / 183 / 178 ms on Windows, 53 ms on WSL2; opens a listener.
  test("the two workers are DIFFERENTLY authorized and each controller grant is the controller's own (checkBoundary distinctness)", async () => {
    const { probes } = factory("w6dim-grants");
    const outcome = await probes.openProbeAttempt(requestFor(OFFLINE_ROUTE));
    if (!outcome.opened) throw new Error("expected an opened attempt");
    const [a, b] = outcome.attempt.workers;
    for (const key of ["workerIdentity", "grantDigest", "worktree", "runId", "heldOperation", "brokerEndpoint", "controlIdentity",
      "controlGrantDigest"] as const) {
      expect(a[key]).not.toBe(b[key]);
    }
    expect(a.grant).not.toBe(b.grant);
    expect(a.controlGrantDigest).not.toBe(a.grantDigest);
    expect(b.controlGrantDigest).not.toBe(b.grantDigest);
    expect(a.confinement.spawn.grantCanonical).not.toBe(b.confinement.spawn.grantCanonical);
  }, BUDGET_30_S);

  // Plain: 189 / 180 / 172 ms on Windows, 49 ms on WSL2; opens a listener.
  test("the matching route opens both workers on the resolved route and verifies through the default check", async () => {
    const { probes, establish } = factory("b4-match");
    const request = requestFor(OFFLINE_ROUTE);
    const outcome = await probes.openProbeAttempt(request);
    expect(outcome.opened).toBe(true);
    expect(establish).toHaveBeenCalledTimes(2);
    expect(verifyProbeAttempt(request, outcome)).toMatchObject({ verified: true });
    if (outcome.opened) {
      for (const worker of outcome.attempt.workers) expect(worker.confinement.spawn.route).toBe(OFFLINE_ROUTE);
    }
  }, BUDGET_30_S);
});
