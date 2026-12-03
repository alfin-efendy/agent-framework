// W6-WIRE-C: every pending reason the launcher's typed release results name since contract
// round 26 is HELD with that reason by the probe session, listed by `probeHeldReleases`,
// retried in the background and settled once the condition clears — over the REAL launcher
// fixture and the real probe session factory:
//   - `creator-release-rejected`: the creator's release of a fenced worker rejects early (a
//     retry invokes it again);
//   - `native-cleanup-pending`: the envelope is still applied after its revocation;
//   - `owner-grant-revocation-unverified`: the owner run directory still grants the principal,
//     on the fence path (a started operation worker) and on the unopened path (an attempt worker
//     that never ran).
// These need the round-26 launcher: the round-25 launcher names none of these reasons.

import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { launchChallengeOf, type ProbeSubject } from "@afw/schemas";
import { createProbeSessionFactory, probeHeldReleases } from "../src/supervisor/probe-session.ts";
import { probeOperationDispatcher } from "../src/supervisor/probe-operations.ts";
import { AdmissionOwner } from "../src/supervisor/admission-owner.ts";
import type { ProbeOperation } from "../src/instruments/seams.ts";
import type { ProbeAttempt } from "../src/contracts/index.ts";
import type { EffectiveLaunchDescriptor } from "../src/boundary/os-launcher.ts";
import { freshWorkRoot } from "./helpers.ts";
import { ConfinedRecordingDriver, OFFLINE_ROUTE, confinedLauncher } from "./_confined-doubles.ts";

const HOST = process.platform === "win32" ? "windows" : "linux";
const BUDGET = 30_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** A probe-operation worker's run (`<attempt>-op-<n>`), not one of the attempt's own two. */
const isOperationWorker = (d: EffectiveLaunchDescriptor) => d.assignment.runId.includes("-op-");
const op = (label: string): ProbeOperation => ({ label, prompt: "say ok", model: "m", effort: "default" });

async function openAttempt(label: string, fixtureOptions: Parameters<typeof confinedLauncher>[0]) {
  // The attempt's two workers stay live beside each operation's fresh worker: two native accounts plus two synthesized principals.
  const fixture = confinedLauncher({ accounts: 2, syntheticAccounts: 2, ...fixtureOptions });
  const driver = new ConfinedRecordingDriver(fixture.launcher, { "say ok": { value: "ok" } }, { id: "opencode" });
  const subject: ProbeSubject = { driver: "opencode", harness: "opencode", mode: OFFLINE_ROUTE, adapterVersion: "1.0.0", model: "m",
    harnessVersion: "v", hostOS: "windows", policy: "probe-default" };
  const nonce = `nonce-wc-held-${randomUUID()}`;
  const request = { probeId: `gate-2/opencode/${OFFLINE_ROUTE}`, driverId: "opencode" as const, route: OFFLINE_ROUTE, subject, revision: "rev",
    nonce, challenge: launchChallengeOf("rev", subject, nonce), controls: ["executorWrite"] };
  // A short release budget and background period, so the budget passes within the test.
  const factory = createProbeSessionFactory({ launcher: fixture.launcher, drivers: { opencode: driver }, route: fixture.seam().route,
    workRoot: freshWorkRoot(label), hostOS: HOST, admission: new AdmissionOwner(),
    heldRetry: { budgetMs: 10_000, periodMs: 50 }, release: { budgetMs: 200, retryMs: 25 } });
  const outcome = await factory.openProbeAttempt(request);
  if (!outcome.opened) throw new Error(`the probe attempt did not open: ${outcome.reason}`);
  return { fixture, attempt: outcome.attempt };
}

/** Wait (bounded) until nothing of the attempt is held. */
async function settled(attempt: ProbeAttempt): Promise<void> {
  for (let i = 0; i < 100 && probeHeldReleases(attempt)!.length > 0; i++) await sleep(50);
  expect(probeHeldReleases(attempt)).toEqual([]);
}

/** Both attempt workers run, so their close fences them (and reports every lease released). */
async function closeCleanly(attempt: ProbeAttempt): Promise<void> {
  for (const index of [0, 1] as const) expect(await probeOperationDispatcher(attempt)!.dispatchOnWorker(index, op(`inject-${index}`))).toMatchObject({ dispatched: true });
  expect(await attempt.lifecycle.close()).toMatchObject({ released: true });
}

describe("contract round 26: each pending reason of a release is held with that reason, listed, retried and settled", () => {
  test("creator-release-rejected: the creator is asked again on every retry; the worker settles once it accepts", async () => {
    let rejecting = false;
    let asks = 0;
    const { attempt, fixture } = await openAttempt("wc-held-creator", { creatorRelease: () => {
      asks++;
      if (rejecting) throw new Error("the creator's scripted early rejection");
    } });
    rejecting = true;
    const outcome = await probeOperationDispatcher(attempt)!.dispatch(op("structured"));
    expect(outcome).toMatchObject({ dispatched: true, workerHeld: { reason: "creator-release-rejected" } });
    expect(probeHeldReleases(attempt)).toEqual([{ runId: outcome.request.runId, attemptId: outcome.request.attemptId, reason: "creator-release-rejected" }]);
    const fresh = fixture.opened.find((entry) => entry.descriptor.assignment.opId === outcome.request.opId)!.descriptor;
    expect(fixture.applied(fresh)).toBe(true);
    // Retried within the release budget, then in the background: the creator is invoked again each time.
    expect(asks).toBeGreaterThan(1);
    const asked = asks;
    await sleep(300);
    expect(asks).toBeGreaterThan(asked);
    rejecting = false;
    await settled(attempt);
    expect(fixture.applied(fresh)).toBe(false);
    await closeCleanly(attempt);
  }, BUDGET);

  test("native-cleanup-pending: the revocation is asked again on every retry; the worker settles once it removes the envelope", async () => {
    let failing = true;
    let asks = 0;
    const { attempt, fixture } = await openAttempt("wc-held-cleanup", { revocationFails: (d) => {
      if (!isOperationWorker(d)) return false;
      asks++;
      return failing;
    } });
    const outcome = await probeOperationDispatcher(attempt)!.dispatch(op("structured"));
    expect(outcome).toMatchObject({ dispatched: true, workerHeld: { reason: "native-cleanup-pending" } });
    expect(probeHeldReleases(attempt)).toEqual([{ runId: outcome.request.runId, attemptId: outcome.request.attemptId, reason: "native-cleanup-pending" }]);
    const fresh = fixture.opened.find((entry) => entry.descriptor.assignment.opId === outcome.request.opId)!.descriptor;
    expect(fixture.applied(fresh)).toBe(true);
    expect(asks).toBeGreaterThan(1);
    const asked = asks;
    await sleep(300);
    expect(asks).toBeGreaterThan(asked);
    failing = false;
    await settled(attempt);
    expect(fixture.applied(fresh)).toBe(false);
    await closeCleanly(attempt);
  }, BUDGET);

  test("owner-grant-revocation-unverified (fence path): held past the release budget, settled by the background retry once the grant is gone", async () => {
    const { attempt, fixture } = await openAttempt("wc-held-owner-fence", { ownerGrantStays: isOperationWorker });
    const outcome = await probeOperationDispatcher(attempt)!.dispatch(op("structured"));
    expect(outcome).toMatchObject({ dispatched: true, workerHeld: { reason: "owner-grant-revocation-unverified" } });
    await sleep(300);
    expect(probeHeldReleases(attempt)).toEqual([{ runId: outcome.request.runId, attemptId: outcome.request.attemptId, reason: "owner-grant-revocation-unverified" }]);
    // The grant goes; no supervisor call follows — the background retry re-reads it and settles.
    expect(fixture.revokeKeptOwnerGrants()).toBe(1);
    await settled(attempt);
    await closeCleanly(attempt);
  }, BUDGET);

  test("owner-grant-revocation-unverified (unopened path): both never-run attempt workers held with it at close, then settled", async () => {
    const { attempt, fixture } = await openAttempt("wc-held-owner-unopened", { ownerGrantStays: (d) => !isOperationWorker(d) });
    // Neither attempt worker ran: the close requests each verified unopened release.
    await expect(attempt.lifecycle.close()).rejects.toThrow("a: held (owner-grant-revocation-unverified), b: held (owner-grant-revocation-unverified)");
    expect(probeHeldReleases(attempt)!.map((held) => held.reason)).toEqual(["owner-grant-revocation-unverified", "owner-grant-revocation-unverified"]);
    expect(fixture.revokeKeptOwnerGrants()).toBe(2);
    await settled(attempt);
    expect(attempt.workers.every((worker) => fixture.releasedUnopened.includes(worker.confinement.spawn.assignment.opId))).toBe(true);
  }, BUDGET);
});
