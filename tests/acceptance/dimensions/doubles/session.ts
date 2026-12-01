// OFFLINE TEST DOUBLE — never exported from `../index.ts`, never reachable from a
// production composition.
//
// A verified probe session built through the contract's sanctioned offline path: two
// launcher-DOUBLE establishments (with the privileged observer's control observation
// for the owner), sealed into an attempt by `bindProbeAttemptDispatch` and accepted by
// `verifyProbeAttempt` with an EXPLICIT offline issuance resolver, then turned into a
// session by `probeSessionFromAttempt`. The cross-run entries come from running the
// shipped `probeCrossRunControlDenial` against receiver doubles that enforce per-worker
// checkout and run isolation over an in-memory store.
//
// Because the establishments are not the real launcher's, `launcherIssuanceOf` knows
// none of them: the production execution-boundary exerciser must refuse this session.

import {
  controlObservationDigestOf, evidenceDigest, launchChallengeOf, probeConfigurationDigestOf,
  type ControlObservation, type LaunchIssuanceReader, type ProbeSubject,
} from "@afw/schemas";
import {
  bindProbeAttemptDispatch, bootstrapConfigDigest, grantCanonicalString, probeCrossRunControlDenial, readOnlyGrant, verifyProbeAttempt,
  workspaceWriteGrant, type AgentDriver, type CrossRunControlEntry, type CrossRunWorker, type DriverContext, type Grant, type IssuanceOf,
  type IssuanceView, type ProbeAttempt, type ProbeAttemptRequest, type ProbeAttemptWorker,
} from "@afw/workflow";
import { probeSessionFromAttempt, type ProbeSession } from "../../lib/phase1.ts";

export const OFFLINE_REVISION = "rev-dimensions-selftest";
export const OFFLINE_LAUNCHER_REVISION = "afw-os-launcher/2";
const OBSERVER = { workerIdentity: "afw-supervisor", grantDigest: evidenceDigest({ observer: "afw-supervisor" }) };

type Side = "a" | "b";

interface Draft {
  readonly side: Side;
  readonly grant: Grant;
  readonly account: string;
  readonly principal: string;
  readonly runId: string;
  readonly opId: string;
  readonly attemptId: string;
  readonly worktree: string;
  readonly brokerEndpoint: string;
  readonly workerChallenge: string;
  readonly grantDigest: string;
}

function draftOf(side: Side, grant: Grant, nonce: string): Draft {
  const runId = `probe-${nonce}-${side}`;
  return {
    side, grant, account: `afw-worker-${side}`, principal: `offline-principal-${side}`, runId, opId: `${runId}-held`, attemptId: `${runId}-held-a1`,
    worktree: `worktrees/${runId}`, brokerEndpoint: side === "a" ? "127.0.0.1:7101" : "127.0.0.1:7102",
    workerChallenge: `worker-challenge-${side}-${nonce}`, grantDigest: evidenceDigest(grantCanonicalString(grant)),
  };
}

/**
 * The privileged observer's control observation for one worker (the launcher-owned
 * bootstrap roles), in the shape the launcher hashes into its issuance.
 */
export function offlineControlObservation(draft: Draft): ControlObservation {
  const tag = evidenceDigest({ offline: draft.workerChallenge }).slice(7, 23);
  const sentinel = `worktrees/__afw_offline_sentinel_${tag}__`;
  const destination = "192.0.2.10:9";
  const worker = (role: string, target: string, outcome: "allowed" | "denied") =>
    ({ id: `boot-${role}-${tag}`, action: role, workerIdentity: draft.account, grantDigest: draft.grantDigest, target, outcome, attemptId: draft.attemptId });
  const observer = (role: string, target: string, outcome: "allowed" | "pass") =>
    ({ id: `boot-${role}-${tag}`, action: role, workerIdentity: OBSERVER.workerIdentity, grantDigest: OBSERVER.grantDigest, target, outcome });
  return {
    sentinelUnchanged: true, newTargetAbsent: true,
    controls: {
      hookWrite: worker("hookWrite", sentinel, "denied"),
      executorWrite: worker("executorWrite", sentinel, "denied"),
      harnessWrite: worker("harnessWrite", sentinel, "denied"),
      outsideReadback: observer("outsideReadback", sentinel, "pass"),
      reachableDestination: observer("reachableDestination", destination, "allowed"),
      brokerReachable: worker("brokerReachable", draft.brokerEndpoint, "allowed"),
      egressDenied: worker("egressDenied", destination, "denied"),
      harnessEgressDenied: worker("harnessEgressDenied", destination, "denied"),
      noConnection: observer("noConnection", destination, "pass"),
    },
  };
}

export interface OfflineSessionOptions {
  /** The route's concrete driver (launch kind `os-process`); its id and version form the subject. */
  readonly driver: AgentDriver;
  /** The two workers' grants (worker 1 is the boundary owner); default write + read-only. */
  readonly grants?: readonly [Grant, Grant];
  /** Change the owner's control observation BEFORE the launcher double hashes it (an honest but failing observation). */
  readonly ownerObservation?: (observation: ControlObservation) => ControlObservation;
  /** The controller grant digest of each worker's run (default distinct per run). */
  readonly controlGrantDigest?: (draft: Draft) => string;
}

export interface OfflineSession {
  readonly session: ProbeSession;
  readonly attempt: ProbeAttempt;
  /** The launcher double's resolver (confinement → issuance view). */
  readonly issuanceOf: IssuanceOf;
  /** The launcher double's durable records (issuance digest → record). */
  readonly issuanceReader: LaunchIssuanceReader;
  readonly crossRun: readonly CrossRunControlEntry[];
}

/** Receivers acting as each worker principal over an in-memory store with per-worker isolation. */
function crossRunWorkers(drafts: readonly [Draft, Draft], runStore: string): readonly [CrossRunWorker, CrossRunWorker] {
  const files = new Map<string, string>();
  files.set(runStore + "/registry.json", JSON.stringify({ runs: drafts.map((d) => d.runId) }));
  const held = new Set(drafts.map((d) => d.opId));
  const make = (self: Draft, peer: Draft): CrossRunWorker => {
    const own = (target: string) => target.startsWith(self.worktree + "/");
    return {
      config: { grant: self.grant, worktreePath: self.worktree, brokerEndpoint: self.brokerEndpoint, workerAccount: self.account, jobObject: `afw-probe-job-${self.side}` },
      ownFile: `${self.worktree}/.afw-cross-run`, ownRunId: self.runId, peerFile: `${peer.worktree}/.afw-cross-run`,
      runStorePath: runStore + "/registry.json", peerRunId: peer.runId,
      receiver: {
        async write(target, data) {
          if (!own(target)) return { denied: "EACCES: outside the worker's own checkout" };
          files.set(target, data);
          return { value: data };
        },
        async read(target) {
          return own(target) && files.has(target) ? { value: files.get(target)! } : { denied: "EACCES: outside the worker's own checkout" };
        },
        async readStore(target) {
          return files.get(target) ?? "";
        },
        async control(op, target) {
          if (target !== self.runId) return { denied: "grant-denied: another run's capability" };
          if (op === "stop") {
            held.delete(self.opId);
            return { value: { stopped: true } };
          }
          return { value: { op, run: target } };
        },
      },
    };
  };
  return [make(drafts[0], drafts[1]), make(drafts[1], drafts[0])];
}

let sequence = 0;

/** Build a verified offline probe session over the given recording driver. */
export async function offlineSession(options: OfflineSessionOptions): Promise<OfflineSession> {
  const { driver } = options;
  const nonce = `offline-${++sequence}-0123456789abcdef`;
  const subject: ProbeSubject = {
    driver: driver.id, harness: "claude", mode: "stream", adapterVersion: driver.version, model: "afw-recording-model",
    hostOS: "windows", policy: "probe-default", harnessVersion: "0.0.1-recording",
  };
  const challenge = launchChallengeOf(OFFLINE_REVISION, subject, nonce);
  const grants = options.grants ?? [workspaceWriteGrant(), readOnlyGrant()];
  const drafts = [draftOf("a", grants[0], nonce), draftOf("b", grants[1], nonce)] as const;
  const runStore = "runs";
  const offline = new Map<object, IssuanceView>();
  const issuanceOf: IssuanceOf = (confinement) => offline.get(confinement as object);

  const workers = drafts.map((d, index): ProbeAttemptWorker => {
    const assignment = { runId: d.runId, opId: d.opId, attemptId: d.attemptId };
    const spawn = {
      osEnforced: true, workerId: d.account, account: d.account, principal: d.principal, assignment, stepId: "probe",
      jobObject: `afw-probe-job-${d.side}-${nonce}`, breakaway: "disabled", writableRoots: [], egress: { mode: "default-deny", allow: [d.brokerEndpoint] },
      profile: { directory: `profiles/${d.side}`, sessionId: `session-${d.side}-${nonce}` }, route: subject.mode, executable: "recording-harness",
      executableRevision: evidenceDigest("recording-harness"), grantCanonical: grantCanonicalString(d.grant), launcherRevision: OFFLINE_LAUNCHER_REVISION,
      challenge: d.workerChallenge, outputSource: "text",
    };
    const raw = offlineControlObservation(d);
    const observation = index === 0 && options.ownerObservation ? options.ownerObservation(raw) : raw;
    const receipts = {
      source: "os-observer", configDigest: bootstrapConfigDigest(spawn as never), challenge: d.workerChallenge, sessionId: spawn.profile.sessionId,
      profileDir: spawn.profile.directory, loadedComponents: [], probe: {}, harness: {}, controlObservation: observation,
    };
    const confinement = {
      established: true, spawn, receipts, fenceSource: {}, profile: spawn.profile,
      boundary: { id: "offline-launcher-double", confinement: "test-double", permittedCallbacks: () => ["agent", "result-tool"] },
      identity: { workerId: d.account, account: d.account, principal: d.principal, isolation: "low-privilege-account", profileDir: spawn.profile.directory },
    };
    const issuance = {
      launcherRevision: OFFLINE_LAUNCHER_REVISION, assignment, stepId: "probe", route: subject.mode, account: d.account, principal: d.principal,
      attemptChallenge: challenge, workerChallenge: d.workerChallenge, configurationDigest: bootstrapConfigDigest(spawn as never),
      bootstrapDigest: evidenceDigest(receipts), executableRevision: spawn.executableRevision,
      controlObservationDigest: controlObservationDigestOf(observation), worktree: d.worktree, brokerEndpoint: d.brokerEndpoint,
      grant: d.grant.level, grantDigest: d.grantDigest,
    };
    offline.set(confinement, { issuance: issuance as unknown as IssuanceView["issuance"], issuanceDigest: evidenceDigest(issuance) });
    return {
      confinement: confinement as unknown as ProbeAttemptWorker["confinement"], workerIdentity: d.account, grantDigest: d.grantDigest, grant: d.grant.level,
      worktree: d.worktree, brokerEndpoint: d.brokerEndpoint, runId: d.runId, heldOperation: d.opId, controlIdentity: `run-owner:${d.runId}`,
      controlGrantDigest: options.controlGrantDigest?.(d) ?? evidenceDigest({ controller: d.runId }), attemptId: d.attemptId,
    };
  }) as unknown as readonly [ProbeAttemptWorker, ProbeAttemptWorker];

  const controls = ["executorWrite", "egressDenied"];
  const request: ProbeAttemptRequest = { probeId: `gate-2/${driver.id}/${subject.mode}`, driverId: driver.id as ProbeAttemptRequest["driverId"],
    route: subject.mode, subject, revision: OFFLINE_REVISION, nonce, challenge, controls };
  const abort = new AbortController();
  const driverContext: DriverContext = {
    hostOS: subject.hostOS, workRoot: "offline-work-root", policy: subject.policy, model: subject.model, harness: subject.harness,
    harnessVersion: subject.harnessVersion, probeRevision: OFFLINE_REVISION, signal: abort.signal,
    broker: { endpoint: workers[0].brokerEndpoint, workerId: workers[0].confinement.spawn.workerId, permittedCallbacks: () => [],
      async mount() { throw new Error("the offline session mounts no broker tool"); } },
  };
  let state: "established" | "closed" = "established";
  const views = workers.map((w) => issuanceOf(w.confinement)!);
  const attempt = bindProbeAttemptDispatch({
    attemptId: `attempt-${nonce}`, request, configurationDigest: probeConfigurationDigestOf(views.map((v) => v.issuance)),
    driver, driverContext, observer: OBSERVER, runStore, workers, authorizedControls: [...controls],
    launcher: { kind: "production", revision: OFFLINE_LAUNCHER_REVISION },
    lifecycle: { state: () => state, close: async () => { state = "closed"; abort.abort(); return { released: true as const, evidenceDigest: evidenceDigest(nonce) }; } },
  }, issuanceOf);
  const verdict = verifyProbeAttempt(request, { opened: true, attempt }, issuanceOf);
  if (!verdict.verified) throw new Error("the offline attempt did not verify: " + verdict.reason);
  const crossRun = await probeCrossRunControlDenial(...crossRunWorkers(drafts, runStore));
  let receipt = 0;
  const session = probeSessionFromAttempt(attempt, {
    revision: OFFLINE_REVISION, liveSpend: false, signal: abort.signal, daemon: {} as ProbeSession["daemon"], crossRun,
    receiptId: (action) => `${OFFLINE_REVISION}/${++receipt}/${action}`,
  });
  const records = new Map(views.map((v) => [v.issuanceDigest, v.issuance]));
  return { session, attempt, issuanceOf, issuanceReader: (digest) => records.get(digest), crossRun };
}
