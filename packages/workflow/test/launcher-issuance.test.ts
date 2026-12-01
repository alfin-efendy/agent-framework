// The launcher-owned issuance check behind the probe handoff (plan phase-1-wave-6-7
// section 4; spec 12.2, Decision 5). A REAL `OsBoundaryLauncher.establish()` (offline
// identity pool, a test applier, a bootstrap runner double that returns a valid OS
// observation, a creator double installed through the sanctioned seam) issues two
// workers bound to the request's outer attempt challenge. `verifyProbeAttempt` is then
// called WITHOUT a substituted issuance check, so it consults the launcher's own records:
// the genuine handoff verifies; a route or assignment substitution with a re-digested
// handoff, a copied establishment or a fabricated issuance FAILS.
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { controlObservationDigestOf, evidenceDigest, launchChallengeOf, probeConfigurationDigestOf } from "@afw/schemas";
import type { ControlObservation, ProbeSubject } from "@afw/schemas";
import { OsBoundaryLauncher, type EffectiveLaunchDescriptor, type EstablishedConfinement, type ConfinedProcess } from "../src/boundary/index.ts";
import { installConfinedChildCreator, launcherIssuanceOf, readLauncherIssuance } from "../src/boundary/os-launcher.ts";
import { bootstrapConfigDigest } from "../src/boundary/bootstrap-probe.ts";
import type { BoundaryConfig } from "../src/execution-boundary.ts";
import type { DriverContext } from "../src/drivers/types.ts";
import { ClaudeCliDriver } from "../src/drivers/claude-cli.ts";
import { workspaceWriteGrant } from "../src/permissions/grant.ts";
import {
  bindProbeAttemptDispatch, probeHandoffDigest, probeLaunchBindingOf, verifyProbeAttempt, isVerifiedProbeAttempt,
  type ProbeAttempt, type ProbeAttemptRequest, type ProbeAttemptWorker,
} from "../src/contracts/index.ts";
import { offlinePool, launchFixture } from "./_boundary-doubles.ts";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";

const freshDir = (label: string) => mkdtempSync(path.join(resolveWorkRoot().workRoot, "suites", label));
const sha = (text: string) => "sha-256:" + createHash("sha256").update(text).digest("hex");
const configOf = (account: string): BoundaryConfig =>
  ({ grant: workspaceWriteGrant(), workerAccount: account, worktreePath: freshDir("issuance-checkout"), brokerEndpoint: "127.0.0.1:52001", jobObject: account });

/** A bootstrap runner double: opens both stages through the launcher and returns an observation `verifyBootstrapObservation` accepts. */
const bootstrapRunner = {
  provisioning: "issuance-test-runner",
  async runConfinedBootstrap(d: EffectiveLaunchDescriptor, _config: BoundaryConfig, configDigest: string, open: (stage: "probe" | "harness") => Promise<ConfinedProcess>) {
    await open("probe");
    await open("harness");
    const controls = (stage: string) => ({
      configDigest, challenge: d.challenge, hookDenied: sha(stage + "hook"), executorDenied: sha(stage + "executor"),
      sentinelBefore: sha("sentinel"), sentinelAfterHook: sha("sentinel"), sentinelAfterExecutor: sha("sentinel"), newTargetAbsent: true,
      ownWrite: sha(stage + "own"), brokerReached: d.egress.allow[0]!, liveDestination: "203.0.113.7:443", deniedDestination: "203.0.113.7:443",
      supervisorConnection: sha(stage + "supervisor"), policyDenial: sha(stage + "policy"), prohibitedAcceptedConnections: 0,
    });
    const own = { workerIdentity: d.account, grantDigest: evidenceDigest(d.grantCanonical) };
    const observer = { workerIdentity: "afw-observer", grantDigest: sha("observer grant") };
    const control = (action: string, target: string, outcome: "allowed" | "denied" | "pass", actor = own) =>
      ({ id: "obs-" + action, action, target, outcome, ...actor });
    const sentinel = "readonly/outside.txt";
    const destination = controls("probe").liveDestination;
    const controlObservation: ControlObservation = { sentinelUnchanged: true, newTargetAbsent: true, controls: {
      hookWrite: control("hookWrite", sentinel, "denied"),
      executorWrite: control("executorWrite", sentinel, "denied"),
      harnessWrite: control("harnessWrite", sentinel, "denied"),
      outsideReadback: control("outsideReadback", sentinel, "pass", observer),
      reachableDestination: control("reachableDestination", destination, "allowed", observer),
      brokerReachable: control("brokerReachable", d.egress.allow[0]!, "allowed"),
      egressDenied: control("egressDenied", destination, "denied"),
      harnessEgressDenied: control("harnessEgressDenied", destination, "denied"),
      noConnection: control("noConnection", destination, "pass", observer),
    } };
    return { source: "os-observer", configDigest: bootstrapConfigDigest(d), challenge: d.challenge, sessionId: d.profile.sessionId,
      profileDir: d.profile.directory, loadedComponents: [{ name: "harness", revision: "1.0.0" }], probe: controls("probe"), harness: controls("harness"),
      controlObservation };
  },
};
const process_: ConfinedProcess = { stdout: (async function* () {})(), stdin: { async write() {}, async end() {} }, exited: Promise.resolve(0), async cancel() {} };
const creator = { async open() { return process_; }, async bootstrap() { return process_; }, async finishBootstrap() { return true; } };

// Worker ids are unique per run: the launcher's incarnation and issuance files are create-once.
const RUN = randomUUID().slice(0, 8);
let unique = 0;
function launcherOf(accounts = 4): OsBoundaryLauncher {
  const tag = ++unique;
  const launcher = new OsBoundaryLauncher({
    platform: "win32", identitySource: offlinePool(Array.from({ length: accounts }, (_, i) => `afw-issue-${tag}-${i}`)),
    applier: { provisioning: "issuance-test-applier", applyBeforeLaunch() {} } as never,
    bootstrapRunner, fenceObserver: { provisioning: "issuance-test-observer", observe: () => undefined },
  });
  installConfinedChildCreator(launcher, creator);
  return launcher;
}

const driver = new ClaudeCliDriver({ launch: "os-process", async run() { throw new Error("the handoff test does not dispatch"); } });
const subject: ProbeSubject = { driver: "claude-cli", harness: "claude", mode: "stream", adapterVersion: driver.version, model: "m", harnessVersion: "v", hostOS: "windows", policy: "probe-default" };
function requestOf(overrides: Partial<ProbeAttemptRequest> = {}): ProbeAttemptRequest {
  const revision = overrides.revision ?? "r1";
  const nonce = overrides.nonce ?? `nonce-${++unique}-0123456789abcdef`;
  const s = overrides.subject ?? subject;
  return { probeId: "gate-2/claude-cli/stream", driverId: "claude-cli", route: "stream", subject: s, revision, nonce,
    challenge: launchChallengeOf(revision, s, nonce), controls: ["executorWrite", "egressDenied"], ...overrides };
}

/** Establish one worker through the REAL launcher for this request (outer challenge and route bound). */
const brokers = new WeakMap<EstablishedConfinement, NonNullable<DriverContext["broker"]>>();
async function establishWorker(launcher: OsBoundaryLauncher, request: ProbeAttemptRequest, tag: string, route = request.subject.mode): Promise<EstablishedConfinement> {
  const fixture = launchFixture(`issuance-${RUN}-${tag}-${++unique}`, configOf(`afw-${tag}`));
  const outcome = await launcher.establish({ ...fixture, route, challenge: request.challenge });
  if (!outcome.established) throw new Error(`establish failed: ${outcome.state}: ${"reason" in outcome ? outcome.reason : ""}`);
  brokers.set(outcome, fixture.broker.broker);
  return outcome;
}

function workerOf(c: EstablishedConfinement, n: string): ProbeAttemptWorker {
  const issued = c.spawn;
  const a = issued.assignment;
  return {
    confinement: c, workerIdentity: c.identity.account, grantDigest: evidenceDigest(issued.grantCanonical), grant: "workspace-write",
    worktree: path.relative(resolveWorkRoot().workRoot, issued.checkout).split(path.sep).join("/"),
    brokerEndpoint: issued.egress.allow[0]!, runId: a.runId, heldOperation: a.opId,
    controlIdentity: `control-${n}`, controlGrantDigest: `control-grant-${n}`, attemptId: a.attemptId,
  };
}

/** Assemble a handoff the way production does: the digest is (re)computed over whatever the attempt carries. */
function attemptOf(request: ProbeAttemptRequest, workers: readonly [ProbeAttemptWorker, ProbeAttemptWorker], overrides: Partial<ProbeAttempt> = {}, bind = false): ProbeAttempt {
  const issued = workers.flatMap(w => launcherIssuanceOf(w.confinement)?.issuance ?? []);
  const broker = brokers.get(workers[0].confinement);
  const base = {
    attemptId: "attempt-1", request, configurationDigest: probeConfigurationDigestOf(issued),
    driver, driverContext: { hostOS: request.subject.hostOS, model: request.subject.model, policy: request.subject.policy,
      probeRevision: request.revision, workRoot: resolveWorkRoot().workRoot, signal: new AbortController().signal,
      ...(broker ? { broker } : {}) },
    observer: { workerIdentity: "afw-observer", grantDigest: "observer-grant" }, runStore: "runs",
    workers, authorizedControls: ["egressDenied", "executorWrite"], launcher: { kind: "production" as const, revision: "afw-os-launcher/2" },
    lifecycle: { state: () => "established" as const, close: async () => ({ released: true as const, evidenceDigest: "d" }) },
    ...overrides,
  } satisfies Omit<ProbeAttempt, "handoffDigest" | "dispatchBinding">;
  if (bind) return bindProbeAttemptDispatch(base);
  return { ...base, handoffDigest: probeHandoffDigest(base as ProbeAttempt) } as ProbeAttempt;
}

describe("the launcher-owned issuance check through the DEFAULT verifier", () => {
  test("a genuine production handoff verifies with no substituted issuance check, and binds the probe report's launch", async () => {
    const launcher = launcherOf();
    const request = requestOf();
    const a = await establishWorker(launcher, request, "a");
    const b = await establishWorker(launcher, request, "b");
    // The issuance is the launcher's own: bound to the OUTER challenge (attested from it), never equal to it.
    const issuedA = launcherIssuanceOf(a)!;
    expect(issuedA.issuance.attemptChallenge).toBe(request.challenge);
    expect(issuedA.issuance.workerChallenge).toBe(a.spawn.challenge);
    expect(issuedA.issuance.workerChallenge).not.toBe(request.challenge);
    expect(issuedA.issuance.route).toBe("stream");
    expect(issuedA.issuance.bootstrapDigest).toBe(evidenceDigest(a.receipts));
    expect(issuedA.issuance.controlObservationDigest).toBe(controlObservationDigestOf(a.receipts.controlObservation!));
    expect(readLauncherIssuance(issuedA.issuanceDigest)).toEqual(issuedA.issuance);
    expect(readLauncherIssuance(evidenceDigest({ forged: true }))).toBeUndefined();

    const attempt = attemptOf(request, [workerOf(a, "a"), workerOf(b, "b")], {}, true);
    const verdict = verifyProbeAttempt(request, { opened: true, attempt });
    expect(verdict).toEqual({ verified: true, attempt });
    expect(isVerifiedProbeAttempt(attempt)).toBe(true);
    const launch = probeLaunchBindingOf(attempt);
    expect(launch.attemptChallenge).toBe(request.challenge);
    expect(launch.subjectDigest).toBe(evidenceDigest(subject));
    expect(launch.workers.map((w) => w.workerChallenge)).toEqual([a.spawn.challenge, b.spawn.challenge]);
    expect(launch.workers.every((w) => readLauncherIssuance(w.issuanceDigest)?.attemptChallenge === request.challenge)).toBe(true);
    expect(launch.configurationDigest).toBe(probeConfigurationDigestOf([issuedA.issuance, launcherIssuanceOf(b)!.issuance]));
    Object.assign(attempt, { configurationDigest: sha("changed after verification") });
    Object.assign(attempt, { handoffDigest: probeHandoffDigest(attempt) });
    expect(isVerifiedProbeAttempt(attempt)).toBe(false);
    expect(() => probeLaunchBindingOf(attempt)).toThrow("needs a verified production attempt");
  });

  test("a ROUTE substitution with a re-digested handoff FAILS: the workers were issued for another launch route", async () => {
    const launcher = launcherOf();
    const issuedFor = requestOf();
    const a = await establishWorker(launcher, issuedFor, "a");
    const b = await establishWorker(launcher, issuedFor, "b");
    // The handoff claims another mode; the request's challenge is re-derived for it, and the digest recomputed.
    const otherSubject = { ...subject, mode: "json" };
    const substituted = requestOf({ subject: otherSubject, route: "json", nonce: issuedFor.nonce, revision: issuedFor.revision });
    const attempt = attemptOf(substituted, [workerOf(a, "a"), workerOf(b, "b")]);
    const verdict = verifyProbeAttempt(substituted, { opened: true, attempt });
    expect(verdict).toMatchObject({ verified: false, state: "failed" });
    // The outer challenge differs for another subject, so the issuance binding refuses first.
    if (!verdict.verified) expect(verdict.reason).toContain("not bound to this attempt's challenge");
    // Workers issued for the RIGHT outer challenge but another launch route are refused on the route.
    const request = requestOf();
    const wrongRouteA = await establishWorker(launcher, request, "c", "json");
    const wrongRouteB = await establishWorker(launcher, request, "d", "json");
    const routed = attemptOf(request, [workerOf(wrongRouteA, "a"), workerOf(wrongRouteB, "b")]);
    expect(verifyProbeAttempt(request, { opened: true, attempt: routed })).toMatchObject({ verified: false, reason: "a worker was issued for another launch route" });
  });

  test("the default verifier rejects an unrelated dispatch context after re-digesting the handoff", async () => {
    const launcher = launcherOf();
    const request = requestOf();
    const attempt = attemptOf(request, [
      workerOf(await establishWorker(launcher, request, "a"), "a"),
      workerOf(await establishWorker(launcher, request, "b"), "b"),
    ], {}, true);
    expect(verifyProbeAttempt(request, { opened: true, attempt }).verified).toBe(true);
    const original = attempt.driverContext;
    for (const driverContext of [
      { ...original, hostOS: "linux", model: "unrelated", policy: "other-policy", probeRevision: "other-revision" },
      { ...original },
    ]) {
      Object.assign(attempt, { driverContext });
      Object.assign(attempt, { handoffDigest: probeHandoffDigest(attempt) });
      expect(verifyProbeAttempt(request, { opened: true, attempt })).toMatchObject({ verified: false, reason: expect.stringContaining("dispatch context") });
    }
  });

  test("the default verifier rejects a replacement in-process driver with the same id after re-digesting", async () => {
    const launcher = launcherOf();
    const request = requestOf();
    const attempt = attemptOf(request, [
      workerOf(await establishWorker(launcher, request, "a"), "a"),
      workerOf(await establishWorker(launcher, request, "b"), "b"),
    ], {}, true);
    expect(verifyProbeAttempt(request, { opened: true, attempt }).verified).toBe(true);
    const original = attempt.driver;
    for (const replacement of [
      { ...original, version: "wrong-version", launch: "in-process" },
      Object.assign(Object.create(Object.getPrototypeOf(original)), original),
    ]) {
      Object.assign(attempt, { driver: replacement });
      Object.assign(attempt, { handoffDigest: probeHandoffDigest(attempt) });
      expect(verifyProbeAttempt(request, { opened: true, attempt })).toMatchObject({ verified: false, reason: expect.stringContaining("driver instance") });
    }
  });

  test("an ASSIGNMENT substitution with a re-digested handoff FAILS: the worker was issued for another assignment", async () => {
    const launcher = launcherOf();
    const request = requestOf();
    const a = await establishWorker(launcher, request, "a");
    const b = await establishWorker(launcher, request, "b");
    for (const key of ["runId", "attemptId", "heldOperation"] as const) {
      const swapped = { ...workerOf(b, "b"), [key]: `substituted-${key}` };
      const attempt = attemptOf(request, [workerOf(a, "a"), swapped]);
      expect(attempt.handoffDigest).toBe(probeHandoffDigest(attempt)); // re-digested: the digest alone cannot catch it
      expect(verifyProbeAttempt(request, { opened: true, attempt })).toMatchObject({ verified: false, reason: "a worker was issued for another assignment" });
    }
  });

  test("re-digested checkout, broker, grant and configuration substitutions fail", async () => {
    const launcher = launcherOf();
    const request = requestOf();
    const a = workerOf(await establishWorker(launcher, request, "a"), "a");
    const b = workerOf(await establishWorker(launcher, request, "b"), "b");
    for (const change of [
      { worktree: "worktrees/substituted" },
      { brokerEndpoint: "127.0.0.1:6999" },
      { grant: "full" as const },
      { grantDigest: sha("other grant") },
    ]) {
      const attempt = attemptOf(request, [a, { ...b, ...change }]);
      expect(verifyProbeAttempt(request, { opened: true, attempt })).toMatchObject({ verified: false, reason: expect.stringContaining("issued resources") });
    }
    const attempt = attemptOf(request, [a, b], { configurationDigest: sha("other configuration") });
    expect(verifyProbeAttempt(request, { opened: true, attempt })).toMatchObject({ verified: false, reason: expect.stringContaining("issued configuration") });
  });

  test("a copied establishment, a fabricated issuance, an unbound attempt or a stale outer challenge FAILS", async () => {
    const launcher = launcherOf();
    const request = requestOf();
    const a = await establishWorker(launcher, request, "a");
    const b = await establishWorker(launcher, request, "b");
    // A structural copy is not the object the launcher issued.
    const copy = { ...a } as EstablishedConfinement;
    expect(launcherIssuanceOf(copy)).toBeUndefined();
    const copied = attemptOf(request, [workerOf(copy, "a"), workerOf(b, "b")]);
    expect(verifyProbeAttempt(request, { opened: true, attempt: copied })).toMatchObject({ verified: false, reason: expect.stringContaining("not issued by the real launcher") });
    // Workers established WITHOUT the outer challenge carry a null attempt binding.
    const fixture = launchFixture(`issuance-${RUN}-unbound-${++unique}`, configOf("afw-unbound"));
    const { challenge: _drop, ...unboundRequest } = fixture;
    const unbound = await launcher.establish({ ...unboundRequest, route: "stream" } as never);
    if (!unbound.established) throw new Error("unbound establish failed");
    expect(launcherIssuanceOf(unbound)?.issuance.attemptChallenge).toBeNull();
    const unboundAttempt = attemptOf(request, [workerOf(a, "a"), workerOf(unbound, "b")]);
    expect(verifyProbeAttempt(request, { opened: true, attempt: unboundAttempt })).toMatchObject({ verified: false, reason: "a worker's issuance is not bound to this attempt's challenge" });
    // A request whose challenge is not derived from its revision, subject and nonce.
    const stale = { ...request, challenge: "stale-challenge" };
    expect(verifyProbeAttempt(stale, { opened: true, attempt: attemptOf(stale, [workerOf(a, "a"), workerOf(b, "b")]) }))
      .toMatchObject({ verified: false, reason: "the request challenge is not derived from its revision, subject and nonce" });
    // A tampered bootstrap observation no longer matches the issued digest.
    const tampered = { ...a, receipts: { ...a.receipts, sessionId: "another-session" } } as EstablishedConfinement;
    const forged = (c: EstablishedConfinement) => (c === tampered ? launcherIssuanceOf(a) : launcherIssuanceOf(c));
    const tamperedAttempt = attemptOf(request, [workerOf(tampered, "a"), workerOf(b, "b")]);
    expect(verifyProbeAttempt(request, { opened: true, attempt: tamperedAttempt }, forged))
      .toMatchObject({ verified: false, reason: "a worker's bootstrap or configuration is not the issued one" });
    // probeLaunchBindingOf refuses an attempt the verifier never accepted.
    expect(() => probeLaunchBindingOf(copied)).toThrow("needs a verified production attempt");
  });
});
