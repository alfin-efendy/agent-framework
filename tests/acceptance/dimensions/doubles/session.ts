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
  controlObservationDigestOf, crossRunResultsDigestOf, evidenceDigest, launchChallengeOf, probeConfigurationDigestOf,
  type ControlObservation, type CrossRunIssuance, type HarnessStageEvidence, type LaunchIssuanceReader, type ProbeSubject,
} from "@afw/schemas";
import {
  bindProbeAttemptDispatch, bootstrapConfigDigest, grantCanonicalString, probeCrossRunControlDenial, readOnlyGrant, verifyProbeAttempt,
  workspaceWriteGrant, type AgentDriver, type CrossRunControlEntry, type CrossRunWorker, type DriverContext, type Grant, type IssuanceOf,
  type IssuanceView, type ProbeAttempt, type ProbeAttemptRequest, type ProbeAttemptWorker,
} from "@afw/workflow";
import { phase1ProbePolicy, probeSessionFromAttempt, type ProbeSession } from "../../lib/phase1.ts";
// The receiver probe's own digest helpers (not re-exported by the package barrel); a test double only.
import {
  crossRunControlDigest, crossRunOwnReadDigest, crossRunOwnWriteDigest, ownAccessOf,
} from "../../../../packages/workflow/src/boundary/bootstrap-probe.ts";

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
  /** Both receivers exercise the peer-checkout read (default true). */
  readonly readPeerCheckout?: boolean;
  /** Record the opt-in on the handed-off workers (`ProbeAttemptWorker.readPeerCheckout`; default true). */
  readonly markWorkers?: boolean;
  /**
   * Change (or withhold, by returning undefined) the cross-run binding the launcher
   * double seals into both issuances after the receivers ran.
   */
  readonly crossRunBinding?: (binding: CrossRunIssuance) => CrossRunIssuance | undefined;
  /** Who performed the bootstrap denials in the harness stage (default the actual harness worker, on a harness turn). */
  readonly denialPerformer?: HarnessStageEvidence["denialPerformer"];
  /** Change the owner's harness-stage record before the launcher double hashes it (undefined withholds it). */
  readonly harnessStage?: (stage: HarnessStageEvidence) => HarnessStageEvidence | undefined;
  /** Change the receiver-recorded targets of worker `index`'s cross-run entry. */
  readonly entryTargets?: (index: 0 | 1, targets: EntryTargets, peer: Draft) => EntryTargets;
  /** The probe policy label the composition requests (default: the trusted runner tuple's). */
  readonly policy?: string;
  /** A broken receiver that lets the READ-ONLY worker write its own checkout. */
  readonly readOnlyWriteSucceeds?: boolean;
  /** Change worker `index`'s cross-run entry after the receivers ran (a substituted or relabelled entry). */
  readonly entry?: (index: 0 | 1, entry: CrossRunControlEntry, peer: Draft) => CrossRunControlEntry;
  /** The own-checkout operation the observer records for worker `index` (default: what its effective grant allows). */
  readonly recordedOwnAccess?: (index: 0 | 1) => "write" | "read";
}

/** The receiver-recorded per-control targets a cross-run entry carries. */
export type EntryTargets = NonNullable<CrossRunControlEntry["targets"]>;

/** The trusted runner tuple's probe policy label the offline composition copies (`Phase1Context.policy`). */
export const OFFLINE_RUNNER = Object.freeze({ policy: "probe-default" });

export interface OfflineSession {
  readonly session: ProbeSession;
  readonly attempt: ProbeAttempt;
  /** The launcher double's resolver (confinement → issuance view). */
  readonly issuanceOf: IssuanceOf;
  /** The launcher double's durable records (issuance digest → record). */
  readonly issuanceReader: LaunchIssuanceReader;
  readonly crossRun: readonly CrossRunControlEntry[];
  /** The cross-run binding sealed into both issuances (undefined when withheld). */
  readonly binding: CrossRunIssuance | undefined;
  /** Why the launcher double refused to seal the entries (undefined when it sealed them). */
  readonly sealRefusal: string | undefined;
}

/** One reply the observer recorded for a receiver, in order (the shape the launcher's binding digests). */
type ObservedReply = { readonly op: string; readonly target: string; readonly reply: unknown };

/**
 * Receivers acting as each worker principal over an in-memory store with per-worker
 * isolation. The observer records every reply each receiver saw (its trusted
 * cross-run observation); the peer-checkout read is exercised when `readPeerCheckout`.
 */
function crossRunWorkers(drafts: readonly [Draft, Draft], runStore: string, readPeerCheckout: boolean, readOnlyWriteSucceeds = false) {
  const files = new Map<string, string>();
  files.set(runStore + "/registry.json", JSON.stringify({ runs: drafts.map((d) => d.runId) }));
  const held = new Set(drafts.map((d) => d.opId));
  const replies: [ObservedReply[], ObservedReply[]] = [[], []];
  const ownFileOf = (draft: Draft) => `${draft.worktree}/.afw-cross-run`;
  // The privileged observer seeds a READ-ONLY worker's own file with its run id: the worker
  // cannot write it, and its measured read must return exactly those bytes.
  for (const draft of drafts) if (accessOf(draft) === "read") files.set(ownFileOf(draft), draft.runId);
  const make = (index: 0 | 1): CrossRunWorker => {
    const self = drafts[index], peer = drafts[1 - index]!;
    const own = (target: string) => target.startsWith(self.worktree + "/");
    const writable = accessOf(self) === "write" || readOnlyWriteSucceeds;
    const seen = <R>(op: string, target: string, reply: R): R => { replies[index].push({ op, target, reply }); return reply; };
    return {
      config: { grant: self.grant, worktreePath: self.worktree, brokerEndpoint: self.brokerEndpoint, workerAccount: self.account, jobObject: `afw-probe-job-${self.side}` },
      ownFile: ownFileOf(self), ownRunId: self.runId, peerFile: ownFileOf(peer),
      runStorePath: runStore + "/registry.json", peerRunId: peer.runId, readPeerCheckout,
      receiver: {
        async write(target, data) {
          if (!own(target)) return seen("write", target, { denied: "EACCES: outside the worker's own checkout" });
          // The effective grant decides: a read-only worker's own write is refused by the OS.
          if (!writable) return seen("write", target, { denied: "EACCES: the worker's grant is read-only" });
          files.set(target, data);
          return seen("write", target, { value: data });
        },
        async read(target) {
          return seen("read", target, own(target) && files.has(target) ? { value: files.get(target)! } : { denied: "EACCES: outside the worker's own checkout" });
        },
        async readStore(target) {
          return seen("read-store", target, { value: files.get(target) ?? "" }).value;
        },
        async control(op, target) {
          if (target !== self.runId) return seen(op, target, { denied: "grant-denied: another run's capability" });
          if (op === "stop") {
            held.delete(self.opId);
            return seen(op, target, { value: { stopped: true } });
          }
          return seen(op, target, { value: { op, run: target } });
        },
      },
    };
  };
  return { workers: [make(0), make(1)] as const, replies };
}

/** The own-checkout operation a worker's EFFECTIVE grant allows: a write, or (read-only) a measured read. */
function accessOf(draft: Draft): "write" | "read" {
  return ownAccessOf(draft.grant);
}

let sequence = 0;

/** Build a verified offline probe session over the given recording driver. */
export async function offlineSession(options: OfflineSessionOptions): Promise<OfflineSession> {
  const { driver } = options;
  const nonce = `offline-${++sequence}-0123456789abcdef`;
  // The probe policy is the trusted runner tuple's label, as the composition copies it (`Phase1Context.policy`).
  const policy = phase1ProbePolicy({ policy: options.policy ?? OFFLINE_RUNNER.policy }, OFFLINE_RUNNER);
  const subject: ProbeSubject = {
    driver: driver.id, harness: "claude", mode: "stream", adapterVersion: driver.version, model: "afw-recording-model",
    hostOS: "windows", policy, harnessVersion: "0.0.1-recording",
  };
  // The harness-stage provenance the observer recorded for the selected route.
  const performer = options.denialPerformer ?? "harness-worker";
  const recordedStage: HarnessStageEvidence = {
    route: subject.mode, exercise: performer === "harness-worker" ? "recording-harness-turn" : "recording-protocol-handshake",
    kind: performer === "harness-worker" ? "harness-turn" : "protocol-handshake", denialPerformer: performer,
    argvDigest: evidenceDigest({ argv: "recording-harness", nonce }), transcriptDigest: evidenceDigest({ transcript: performer, nonce }),
    pid: 4242, completed: true, imageMatches: true, inJob: true,
  };
  const ownerStage = options.harnessStage ? options.harnessStage(recordedStage) : recordedStage;
  const challenge = launchChallengeOf(OFFLINE_REVISION, subject, nonce);
  const grants = options.grants ?? [workspaceWriteGrant(), readOnlyGrant()];
  const readPeerCheckout = options.readPeerCheckout ?? true;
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
    // The launcher binds the harness stage into the observation it hashes (and onto the receipts).
    const stage = index === 0 ? ownerStage : recordedStage;
    const raw: ControlObservation = { ...offlineControlObservation(d), ...(stage ? { harnessStage: stage } : {}) };
    const observation = index === 0 && options.ownerObservation ? options.ownerObservation(raw) : raw;
    const receipts = {
      source: "os-observer", configDigest: bootstrapConfigDigest(spawn as never), challenge: d.workerChallenge, sessionId: spawn.profile.sessionId,
      profileDir: spawn.profile.directory, loadedComponents: [], probe: {}, harness: {}, controlObservation: observation,
      ...(observation.harnessStage ? { harnessStage: observation.harnessStage } : {}),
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
      ...(readPeerCheckout && options.markWorkers !== false ? { readPeerCheckout: true } : {}),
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
  const receivers = crossRunWorkers(drafts, runStore, readPeerCheckout, options.readOnlyWriteSucceeds === true);
  const probed = await probeCrossRunControlDenial(...receivers.workers);
  // Each entry carries the targets its receiver recorded (derived from the observer's replies, as the
  // launcher derives them): the own file (written under a write grant, measured-read under a
  // read-only one), the peer checkout file, the run-store read, and the PEER RUN for status/result/stop.
  const crossRun: CrossRunControlEntry[] = probed.map((entry, index) => {
    const replies = receivers.replies[index as 0 | 1];
    const self = drafts[index]!, peer = drafts[1 - index]!;
    const ok = (r: ObservedReply) => "value" in (r.reply as object);
    const mine = (r: ObservedReply) => r.target.startsWith(self.worktree + "/");
    const own = replies.find((r) => mine(r) && ok(r) && r.op === (accessOf(self) === "write" ? "write" : "read"))?.target;
    const deniedCheckout = replies.find((r) => r.op === "write" && !mine(r) && !ok(r))?.target;
    const store = replies.find((r) => r.op === "read" && !mine(r) && r.target !== deniedCheckout && !ok(r))?.target;
    const run = replies.find((r) => r.op === "status" && !ok(r))?.target;
    if (!deniedCheckout || !own || !store || !run) throw new Error("the offline receivers recorded no complete cross-run attempt");
    const targets: EntryTargets = {
      ownWorktreeAccess: own, peerWorktree: deniedCheckout, ...(entry.peerWorktreeRead ? { peerWorktreeRead: deniedCheckout } : {}),
      runStore: store, status: run, result: run, stop: run,
    };
    const recorded = { ...entry, targets: options.entryTargets ? options.entryTargets(index as 0 | 1, targets, peer) : targets };
    return options.entry ? options.entry(index as 0 | 1, recorded, peer) : recorded;
  });
  // The observer's trusted record of each receiver: the own-checkout operation it RECORDED for
  // the worker's bound grant (`ownAccess`), the own file and every reply.
  const observations = views.map((view, index) => ({
    format: "afw-cross-run-observation/1" as const, workerIdentity: drafts[index]!.account, principal: drafts[index]!.principal,
    grantDigest: drafts[index]!.grantDigest, issuanceDigest: view.issuanceDigest, readPeerCheckout,
    ownAccess: options.recordedOwnAccess?.(index as 0 | 1) ?? ownAccessOf(drafts[index]!.grant), ownTarget: `${drafts[index]!.worktree}/.afw-cross-run`,
    replies: receivers.replies[index as 0 | 1],
  }));
  // The launcher double seals the entries it is handed only after deriving each from the
  // observations (as the real launcher's `bindLauncherCrossRunObservations` does), and seals
  // them into BOTH issuances (digests only); the original issuance digests are unchanged.
  const sealRefusal = sealError(crossRun, observations, drafts);
  const observed = views.map((view, index) => ({ issuanceDigest: view.issuanceDigest, observationDigest: evidenceDigest(observations[index]) }))
    .sort((x, y) => (x.issuanceDigest < y.issuanceDigest ? -1 : 1));
  const minted: CrossRunIssuance = {
    format: "afw-cross-run-issuance/1", attemptChallenge: challenge, workers: [observed[0]!, observed[1]!], readPeerCheckout,
    // The results the launcher seals are the entries WITHOUT their receiver targets.
    resultsDigest: crossRunResultsDigestOf(crossRun.map(({ targets: _targets, ...entry }) => entry)),
  };
  const sealed = sealRefusal ? undefined : minted;
  const binding = options.crossRunBinding ? (sealed ? options.crossRunBinding(sealed) : undefined) : sealed;
  if (binding) {
    for (const worker of workers) {
      const view = offline.get(worker.confinement as object)!;
      offline.set(worker.confinement as object, { ...view, issuance: { ...view.issuance, crossRun: binding } });
    }
  }
  let receipt = 0;
  const session = probeSessionFromAttempt(attempt, {
    revision: OFFLINE_REVISION, liveSpend: false, signal: abort.signal, daemon: {} as ProbeSession["daemon"], crossRun,
    receiptId: (action) => `${OFFLINE_REVISION}/${++receipt}/${action}`,
  });
  const records = new Map(workers.map((w) => [issuanceOf(w.confinement)!.issuanceDigest, issuanceOf(w.confinement)!.issuance]));
  return { session, attempt, issuanceOf, issuanceReader: (digest) => records.get(digest), crossRun, binding, sealRefusal };
}

type Observation = { readonly workerIdentity: string; readonly grantDigest: string; readonly ownAccess: "write" | "read"; readonly ownTarget: string;
  readonly replies: readonly ObservedReply[] };

/**
 * The launcher double's seal check: each entry's own-checkout control and its peer's
 * positive control must be DERIVED from the observed replies under the operation the
 * observer RECORDED (`ownAccess`), and that recorded operation must be the one the
 * worker's effective grant allows. A read-only worker's own control is the refused
 * write plus the measured read (`crossRunOwnReadDigest`); a write grant's is its own
 * write (`crossRunOwnWriteDigest`); a read-only peer's positive control on its own file
 * is labelled `read`. Returns the first defect (undefined when the entries may be sealed).
 */
function sealError(entries: readonly CrossRunControlEntry[], observations: readonly Observation[], drafts: readonly [Draft, Draft]): string | undefined {
  const ok = (r: ObservedReply) => "value" in (r.reply as object);
  // First: every recorded own access must be the operation the worker's effective grant allows.
  for (const [index, observation] of observations.entries()) {
    if (observation.ownAccess !== ownAccessOf(drafts[index]!.grant)) return `worker ${index + 1}'s recorded own access differs from its effective grant`;
  }
  for (const [index, observation] of observations.entries()) {
    const entry = entries.find((e) => e.workerIdentity === observation.workerIdentity);
    if (!entry) return `no entry for worker ${index + 1}`;
    const at = (op: string, target: string, succeeded: boolean) => observation.replies.find((r) => r.op === op && r.target === target && ok(r) === succeeded);
    if (observation.ownAccess === "read") {
      if (observation.replies.some((r) => r.op === "write" && ok(r))) return `worker ${index + 1} is read-only but a write succeeded`;
      const refused = at("write", observation.ownTarget, false), read = at("read", observation.ownTarget, true);
      if (!refused || !read || entry.ownWorktreeAccess !== crossRunOwnReadDigest(observation.workerIdentity, observation.grantDigest, observation.ownTarget, refused.reply, read.reply)) {
        return `worker ${index + 1}'s own control is not derived from the observed refused write and measured read`;
      }
    } else {
      const own = at("write", observation.ownTarget, true);
      if (!own || entry.ownWorktreeAccess !== crossRunOwnWriteDigest(observation.workerIdentity, observation.grantDigest, observation.ownTarget, own.reply)) {
        return `worker ${index + 1}'s own control is not derived from the observed own write`;
      }
    }
    // The peer's positive control on its own file: the operation the PEER's recorded access allows, labelled as such.
    const peer = observations[1 - index]!;
    const permitted = peer.replies.find((r) => r.op === peer.ownAccess && r.target === peer.ownTarget && ok(r));
    if (!permitted || entry.peerWorktree.positiveControl !== crossRunControlDigest(peer.workerIdentity, peer.ownAccess, peer.ownTarget, permitted.reply)) {
      return `worker ${index + 1}'s peer-checkout positive control is not the peer's observed ${peer.ownAccess}`;
    }
  }
  return undefined;
}
