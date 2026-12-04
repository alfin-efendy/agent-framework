// W6-WIRE-C: the committed probe factory forwards the harness-turn ask (contract round 29,
// decision D13) — over the REAL launcher fixture and the real probe session factory:
//   - an attempt request carrying `harnessTurn: "request"` asks for the turn on the establishment
//     of `workers[0]`, the report worker, ONLY: never side b, never a fresh probe-operation worker;
//   - an attempt that does not ask asks nobody, and a malformed ask is refused before any lease;
//   - the supervisor's ordinary confined dispatch has no way to ask;
//   - `verifyProbeAttempt` accepts the honest attempt and refuses one where side b asked or side a
//     did not;
//   - the fixture's runner answers an ask with a closed outcome, returns no turn evidence when not
//     asked, and an ask it leaves unanswered is refused by the launcher.

import { describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { launchChallengeOf, type ProbeSubject } from "@afw/schemas";
import { launcherIssuanceOf, verifyProbeAttempt, type ProbeAttemptRequest } from "../src/contracts/index.ts";
import type { LaunchRequest } from "../src/boundary/os-launcher.ts";
import { createProbeSessionFactory } from "../src/supervisor/probe-session.ts";
import { probeOperationDispatcher } from "../src/supervisor/probe-operations.ts";
import { AdmissionOwner } from "../src/supervisor/admission-owner.ts";
import { workspaceWriteGrant } from "../src/permissions/grant.ts";
import { Supervisor, type Grant } from "../src/index.ts";
import { RecordingGitRunner } from "./support/git-runner.ts";
import { freshWorkRoot } from "./helpers.ts";
import { ConfinedRecordingDriver, OFFLINE_ROUTE, OFFLINE_TURN_ANSWER, confinedLauncher } from "./_confined-doubles.ts";

const HOST = process.platform === "win32" ? "windows" : "linux";
const WRITE: Grant = workspaceWriteGrant();
const BUDGET = 30_000;
let unique = 0;

function attemptRequest(ask?: "request"): ProbeAttemptRequest {
  const subject: ProbeSubject = { driver: "opencode", harness: "opencode", mode: OFFLINE_ROUTE, adapterVersion: "1.0.0", model: "m",
    harnessVersion: "v", hostOS: "windows", policy: "probe-default" };
  const nonce = `nonce-wc-turn-${++unique}-${randomUUID()}`;
  return { probeId: `gate-2/opencode/${OFFLINE_ROUTE}`, driverId: "opencode", route: OFFLINE_ROUTE, subject, revision: "rev",
    nonce, challenge: launchChallengeOf("rev", subject, nonce), controls: ["executorWrite"], ...(ask ? { harnessTurn: ask } : {}) };
}

/**
 * A probe factory over a fixture whose launcher records every launch request it receives, in
 * order (side a, side b, then each fresh worker). The attempt's two workers stay live beside a
 * fresh operation worker: two native accounts plus one synthesized principal.
 */
function recordingFactory(label: string, fixtureOptions: Parameters<typeof confinedLauncher>[0] = {}) {
  const fixture = confinedLauncher({ accounts: 2, syntheticAccounts: 1, ...fixtureOptions });
  const requests: LaunchRequest[] = [];
  const establish = fixture.launcher.establish.bind(fixture.launcher);
  const spy = spyOn(fixture.launcher, "establish").mockImplementation(async (request) => {
    requests.push(request);
    return establish(request);
  });
  const driver = new ConfinedRecordingDriver(fixture.launcher, { "say ok": { value: "ok" } }, { id: "opencode" });
  const factory = createProbeSessionFactory({ launcher: fixture.launcher, drivers: { opencode: driver }, route: fixture.seam().route,
    workRoot: freshWorkRoot(label), hostOS: HOST, admission: new AdmissionOwner() });
  return { fixture, factory, requests, restore: () => spy.mockRestore() };
}
const asks = (request: LaunchRequest) => Object.hasOwn(request, "harnessTurn");

describe("contract round 29: the committed probe factory forwards the harness-turn ask to the report worker only", () => {
  test("an attempt that asks: exactly side a's launch request carries the ask — never side b's, never a fresh operation worker's", async () => {
    const { factory, requests, restore } = recordingFactory("wc-turn-ask");
    try {
      const request = attemptRequest("request");
      const outcome = await factory.openProbeAttempt(request);
      if (!outcome.opened) throw new Error(`the probe attempt did not open: ${outcome.reason}`);
      const [a, b] = outcome.attempt.workers;
      expect(requests.map((launch) => [launch.assignment?.runId, launch.harnessTurn])).toEqual([[a.runId, "request"], [b.runId, undefined]]);
      expect(asks(requests[1]!)).toBe(false);
      // The launcher bound the ask to side a's descriptor and issuance only.
      expect(a.confinement.spawn.harnessTurnRequested).toBe(true);
      expect(launcherIssuanceOf(a.confinement)!.issuance.harnessTurnRequested).toBe(true);
      expect(Object.hasOwn(b.confinement.spawn, "harnessTurnRequested")).toBe(false);
      expect(Object.hasOwn(launcherIssuanceOf(b.confinement)!.issuance, "harnessTurnRequested")).toBe(false);
      // The runner answered the ask with its closed outcome; side b carries no turn evidence at all.
      expect(a.confinement.receipts.harnessStage).toMatchObject({ denialPerformer: "probe-program", turnOutcome: OFFLINE_TURN_ANSWER });
      expect(b.confinement.receipts.harnessStage?.turnOutcome).toBeUndefined();
      expect(b.confinement.receipts.harnessStage?.turn).toBeUndefined();
      expect(verifyProbeAttempt(request, outcome)).toMatchObject({ verified: true });
      // A fresh probe-operation worker never asks.
      const fresh = await probeOperationDispatcher(outcome.attempt)!.dispatch({ label: "fresh", prompt: "say ok", model: "m", effort: "default" });
      expect(fresh).toMatchObject({ dispatched: true });
      expect(requests).toHaveLength(3);
      expect(requests[2]!.assignment?.opId).toBe(fresh.request.opId);
      expect(asks(requests[2]!)).toBe(false);
    } finally { restore(); }
  }, BUDGET);

  test("an attempt that does not ask asks nobody, and verifyProbeAttempt accepts it", async () => {
    const { factory, requests, restore } = recordingFactory("wc-turn-none");
    try {
      const request = attemptRequest();
      const outcome = await factory.openProbeAttempt(request);
      if (!outcome.opened) throw new Error(`the probe attempt did not open: ${outcome.reason}`);
      expect(requests).toHaveLength(2);
      expect(requests.some(asks)).toBe(false);
      for (const worker of outcome.attempt.workers) {
        expect(Object.hasOwn(worker.confinement.spawn, "harnessTurnRequested")).toBe(false);
        expect(worker.confinement.receipts.harnessStage?.turnOutcome).toBeUndefined();
      }
      expect(verifyProbeAttempt(request, outcome)).toMatchObject({ verified: true });
    } finally { restore(); }
  }, BUDGET);

  test.each([
    ["side b asked (the ask moved from side a)", (index: number): boolean => index === 1],
    ["side a did not ask (the ask dropped)", (_index: number): boolean => false],
  ] as const)("an asking attempt in which %s is refused by verifyProbeAttempt", async (_case, asking) => {
    const { fixture, factory, restore } = recordingFactory(`wc-turn-wrong-${randomUUID().slice(0, 6)}`);
    restore();
    // A launcher stand-in that puts the attempt's ask on the wrong establishment (what the factory must never do).
    const establish = fixture.launcher.establish.bind(fixture.launcher);
    let index = 0;
    const wrong = spyOn(fixture.launcher, "establish").mockImplementation(async (launch) => {
      const { harnessTurn: _ask, ...rest } = launch;
      return establish(asking(index++) ? { ...rest, harnessTurn: "request" } : rest);
    });
    try {
      const request = attemptRequest("request");
      const outcome = await factory.openProbeAttempt(request);
      if (!outcome.opened) throw new Error(`the probe attempt did not open: ${outcome.reason}`);
      expect(outcome.attempt.workers.map((worker) => worker.confinement.spawn.harnessTurnRequested === true)).toEqual([false, asking(1)]);
      expect(verifyProbeAttempt(request, outcome)).toMatchObject({ verified: false, reason: expect.stringContaining("only the report worker may carry") });
    } finally { wrong.mockRestore(); }
  }, BUDGET);

  test("a malformed ask is refused before any worker is leased", async () => {
    const { factory, requests, restore } = recordingFactory("wc-turn-malformed");
    try {
      const outcome = await factory.openProbeAttempt({ ...attemptRequest(), harnessTurn: "yes" } as unknown as ProbeAttemptRequest);
      expect(outcome).toMatchObject({ opened: false, state: "failed", reason: expect.stringContaining('harnessTurn must be "request"') });
      expect(requests).toHaveLength(0);
    } finally { restore(); }
  }, BUDGET);

  test("an ask the runner leaves unanswered is refused by the launcher: the attempt does not open", async () => {
    const { factory, requests, restore } = recordingFactory("wc-turn-unanswered", { turnAnswer: () => undefined });
    try {
      const outcome = await factory.openProbeAttempt(attemptRequest("request"));
      expect(outcome).toMatchObject({ opened: false, state: "failed" });
      expect((outcome as { reason: string }).reason).toContain("not answered");
      expect(requests).toHaveLength(1);
      expect(requests[0]!.harnessTurn).toBe("request");
    } finally { restore(); }
  }, BUDGET);

  test("the supervisor's ordinary confined dispatch never asks", async () => {
    const fixture = confinedLauncher();
    const requests: LaunchRequest[] = [];
    const establish = fixture.launcher.establish.bind(fixture.launcher);
    const spy = spyOn(fixture.launcher, "establish").mockImplementation(async (request) => {
      requests.push(request);
      return establish(request);
    });
    try {
      const driver = new ConfinedRecordingDriver(fixture.launcher, { x: { value: "confined-ok" } });
      const supervisor = new Supervisor({ workRoot: freshWorkRoot("wc-turn-dispatch"), drivers: { confined: driver },
        gitRunner: new RecordingGitRunner("c".repeat(40)), hostOS: HOST, launcher: fixture.seam() });
      const result = await supervisor.run({ script: "async function run(){ return await agent('x'); }", scriptId: "turn-ask", args: null,
        driverId: "confined", callerGrant: WRITE, runId: `run-wc-turn-${++unique}` }, WRITE);
      expect(result.value).toBe("confined-ok");
      expect(requests).toHaveLength(1);
      expect(asks(requests[0]!)).toBe(false);
      expect(Object.hasOwn(fixture.opened[0]!.descriptor, "harnessTurnRequested")).toBe(false);
    } finally { spy.mockRestore(); }
  }, BUDGET);
});
