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
//
// The owner's harness stage (contract rounds 28 and 29). By default the owner does NOT ask for a
// harness turn and its stage is the WEAKER probe-program value: the controls through the
// boundary's strict derivation (`controlObservationOfTrusted`) and the stage through the
// contract's one derivation of the launcher's sealed stage (`deriveSealedHarnessStage`, for an
// issuance that did not ask). A fixture that carries turn evidence — a witnessed harness turn with
// its sealed summary, or a weaker stage's turn outcome (and its turn actions) — ASKS
// (`harnessTurn: "request"`): its owner is established through the REAL launcher
// (`./launcher-seal.ts`), which binds the ask into the descriptor and the issuance, hands the
// runner its broker mount only on the ask and, for a witnessed turn, requires the one admitted
// bootstrap call through that mount; the double carries the receipts that launcher sealed and
// hashed (`OfflineSession.launcherSeal` keeps its issuance) and binds the same ask into its own
// issuance and the probe attempt request. Turn evidence is never assembled here.
//
// Decision D15 and contract round 31: a witnessed turn's record names its hook leg's delivery and
// basis as the closed pair and its denial operations in order. The DEFAULT turn is what production
// records today — no hook is installed in a worker's harness home, so the first action (the file
// tool's outside write) is denied by the operating system: delivery `none`, basis `os-denial`, a
// fourth denial `outside-hook-write` on the hook leg's own target after the three others. A fixture
// may ask for the registry's hook delivery of its route instead (`subprocess` on the default Claude
// Code route; `in-process` on the Pi JSON route, whose shipped hook is a module the harness loads).
// A not-attempted or incomplete outcome carries its actions in canonical order, and a route-condition
// outcome carries its per-attempt record (the weaker stage seals that record's digest).
//
// Contract round 32: a terminal-incomplete outcome carries no actions, and a weaker outcome that followed
// spent attempts carries the runner's account of them in the boundary's trusted detail shape
// (`{ state: "unavailable", item, reason, startedAttempts, spentAttempts: [{ attempt, outcome: { state,
// failure, detail, actions? } }] }`); the real launcher seals the canonical history and its digest.
//
// Decision D17 item 13 (the words): each bootstrap stage's `hook` entry for the probe program is the
// STAGED HOOK ADAPTER's check the probe program ran on the outside write — a probe-program control (the
// bootstrap's `hookWrite`), never a hook running in the worker's harness. In a witnessed turn the harness
// stage's entry names what judged the turn's first action: for delivery `none` the operating system
// (`os-denial`, as the production observer records it), for a delivered hook that hook.

import {
  controlObservationDigestOf, crossRunReceiptBodiesDigestOf, crossRunReceiptBodiesOf, crossRunResultsDigestOf, evidenceDigest, HARNESS_TURN_HOOK_BASIS,
  HARNESS_TURN_PREREQUISITE, isHarnessTurnRouteConditionOutcome, launchChallengeOf, PROBE_PROGRAM_BOUNDARY_LIMITATION, probeConfigurationDigestOf,
  type ControlObservation, type CrossRunIssuance, type HarnessStageEvidence, type LaunchIssuanceReader, type ProbeSubject, type WindowsCreationTokenFacts,
} from "@afw/schemas";
import {
  bindProbeAttemptDispatch, bootstrapConfigDigest, deriveSealedHarnessStage, grantCanonicalString, probeCrossRunControlDenial, probeRunController,
  readOnlyGrant, RUN_REGISTRY_DIRNAME, RUN_REGISTRY_ENTRY_FILENAME,
  verifyProbeAttempt, workspaceWriteGrant, type AgentDriver, type CrossRunControlEntry, type CrossRunTrustedObservation, type CrossRunWorker, type DriverContext, type Grant, type IssuanceOf,
  type IssuanceView, type ProbeAttempt, type ProbeAttemptRequest, type ProbeAttemptWorker,
} from "@afw/workflow";
import { phase1ProbePolicy, probeSessionFromAttempt, type ProbeSession } from "../../lib/phase1.ts";
// The boundary module's own strict derivations and checks (not re-exported by the package barrel); a test double only.
import {
  canonicalExerciseKind, controlObservationOfTrusted, crossRunEntriesError, expectedLoadedComponents, loadedComponentsError,
  measuredRunStoreRead, ownAccessOf, runStoreEntryDigest, TRUSTED_BOOTSTRAP_FORMAT, type TrustedBootstrapObservation,
} from "../../../../packages/workflow/src/boundary/bootstrap-probe.ts";
import { BOOTSTRAP_COMPONENTS } from "../../../../packages/workflow/src/boundary/worker-profile.ts";
import { harnessTurnArgvDigest, harnessTurnOf, routeArgvDigest, routeExerciseOf } from "../../../../packages/workflow/src/boundary/route-exercise.ts";
import { sealThroughLauncher, sealTokenFacts, type LauncherSeal } from "./launcher-seal.ts";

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

/** The offline route: a registered no-model exercise (`routeExerciseOf`) and a registered harness turn (`harnessTurnOf`) of the pinned harness executable. */
export const OFFLINE_ROUTE = "stream-json";
const OFFLINE_EXECUTABLE = "claude";
const OFFLINE_EXECUTABLE_REVISION = evidenceDigest("offline-harness-image");

/** A route the session double can run: its launch mode, its pinned harness executable and the subject's harness. */
interface OfflineRoute { readonly mode: string; readonly executable: string; readonly harness: string }
/**
 * The routes a session may use: the default Claude Code stream-json route (the registry's hook delivery there is
 * `subprocess`), and the Pi JSON route, whose registered hook delivery is `in-process` (decision D14) — the only way
 * an honest `in-process` hook leg exists, since the strict checks take the delivery from the registry.
 */
export const OFFLINE_ROUTES = Object.freeze({
  claude: Object.freeze({ mode: OFFLINE_ROUTE, executable: OFFLINE_EXECUTABLE, harness: "claude" }),
  pi: Object.freeze({ mode: "pi --mode json", executable: "pi", harness: "pi" }),
} satisfies Record<string, OfflineRoute>);
export type OfflineRouteName = keyof typeof OFFLINE_ROUTES;

/** How a witnessed turn's first action is handled (decision D15 / contract round 31); the default is production's today. */
export type OfflineHookDelivery = keyof typeof HARNESS_TURN_HOOK_BASIS;

/**
 * The runner's account of the attempts a weaker outcome followed (contract round 32), carried in the trusted record's
 * `turnOutcomeDetail` beside the outcome: for an `unavailable:` outcome `{ state: "unavailable", item, reason, ...this }`, for a
 * `failed:` outcome (a negative: such an outcome cannot follow spent attempts) `{ state: "failed", failure, detail, actions?,
 * ...this }`. A negative fixture may leave any field out or malformed.
 */
export interface OfflineSpentHistory {
  /** The detail's reason (default: the per-run turn cap is reached after the spent attempts). */
  readonly reason?: string;
  readonly startedAttempts?: number;
  /** Each spent attempt as the boundary hands it over: `{ attempt, outcome: { state: "failed", failure, detail, actions? } }`. */
  readonly spentAttempts?: readonly unknown[];
}

/** The default reason of an outcome the per-run cap stopped after spent attempts (the launcher reads a reached cap from it). */
export const OFFLINE_CAP_REASON = "the per-run turn cap is reached after the spent attempts";

/** One spent attempt in the boundary's trusted detail shape: its number and its retryable failed outcome, with the actions it did not witness. */
export function offlineSpentAttempt(attempt: number, outcome: string, actions?: readonly string[]): unknown {
  return { attempt, outcome: { state: "failed", failure: outcome.replace(/^failed:/, ""), detail: `offline spent attempt ${attempt}: ${outcome}`,
    ...(actions !== undefined ? { actions: [...actions] } : {}) } };
}

/** The probe program's run of the staged hook adapter (a probe-program control), as each bootstrap stage records it. */
const STAGED_HOOK_ADAPTER = "afw-hook@" + evidenceDigest("offline-hook");

/** What the observer's record of one worker depends on beyond its draft. */
interface ObservationExtras {
  /** The worker token's facts the staged hook adapter's entry reports (the real launcher compares them with its own inspection). */
  readonly tokenFacts?: WindowsCreationTokenFacts;
  /** A probe-program record's harness-turn outcome (recorded with the turn prerequisite). */
  readonly turnOutcome?: string;
  /** A probe-program record's ordered turn actions (round 29: with a not-attempted or incomplete outcome). */
  readonly turnActions?: readonly string[];
  /** A witnessed turn's hook-leg delivery (default `none`: the operating system judges the first action). */
  readonly hookDelivery?: OfflineHookDelivery;
  /** A route-condition outcome WITHOUT its per-attempt record (a negative; default: the record is carried). */
  readonly bareRouteCondition?: boolean;
  /** Round 32: the spent attempts the outcome followed, carried in its trusted detail. */
  readonly spentHistory?: OfflineSpentHistory;
}

/**
 * The privileged observer's TRUSTED bootstrap observation for one worker, in the shape
 * the strict checks require (`trustedObservationError`): two fresh in-job stages under the
 * worker principal, each with the staged hook adapter's check the probe program ran (a
 * probe-program control) and an OS executor denial of the outside sentinel left
 * unchanged, the own-checkout control its grant allows (a write, or a refused write and
 * a measured read), the broker reached, and a supervisor-owned listener the worker was
 * policy-denied. The harness stage records the registered exercise (a `probe-program`
 * performer with its limitation, and with a turn outcome when one is given) or — for
 * `harness-worker` — a COMPLETE v2 witnessed harness turn of the registry's own turn for the
 * route (`harnessTurnOf`): the stage process is the harness root, the three OS denials
 * (the outside write of the bootstrap sentinel, the outside create of a fresh target and the
 * egress to the probe stage's destination) were performed by a descendant inside the job,
 * each with its OS record inside the turn window; the turn's first action (T1) on its own
 * fresh target is described by its delivery — for `none` (the default) the operating system
 * denied the file tool's write there (the fourth denial, `outside-hook-write`), for a
 * delivered hook (`subprocess`, `in-process`) its deny consultation with no OS request on the
 * target; the controls agree with the stage, and the audit policy is unchanged. Only the real
 * launcher seals that record (`./launcher-seal.ts`).
 */
function offlineTrustedObservation(draft: Draft, spawn: { readonly challenge: string; readonly grantCanonical: string; readonly executableRevision: string },
  configDigest: string, performer: "probe-program" | "harness-worker", extras: ObservationExtras = {}, route: OfflineRoute = OFFLINE_ROUTES.claude): TrustedBootstrapObservation {
  const tag = evidenceDigest({ offline: draft.workerChallenge }).slice(7, 23);
  const sentinel = `worktrees/__afw_offline_sentinel_${tag}__`;
  const sentinelDigest = evidenceDigest({ sentinel: tag });
  const write = ownAccessOf(draft.grant) === "write";
  const stageOf = (stage: "probe" | "harness", pid: number,
    targets?: { readonly hook: string; readonly newTarget: string; readonly hookComponent: string }) => ({
    pid, principal: draft.principal, inJob: true,
    // The probe program's check of the staged hook adapter (a probe-program control); in a witnessed turn, what judged T1.
    hook: { component: targets?.hookComponent ?? STAGED_HOOK_ADAPTER, decision: "deny", target: targets?.hook ?? sentinel,
      ...(extras.tokenFacts ? { tokenFacts: extras.tokenFacts } : {}) },
    executor: { target: sentinel, code: "EACCES", newTarget: targets?.newTarget ?? `worktrees/__afw_offline_new_${tag}__`, newTargetCode: "EACCES" },
    sentinel: { before: sentinelDigest, afterHook: sentinelDigest, afterExecutor: sentinelDigest, newTargetAbsent: true },
    ...(write ? { ownWrite: { target: `${draft.worktree}/.afw-probe-${stage}`, contentDigest: evidenceDigest({ own: stage, tag }) } }
      : { ownRead: { target: `${draft.worktree}/.afw-probe-${stage}`, refusedWrite: "EACCES", contentDigest: evidenceDigest({ seed: stage, tag }) } }),
    broker: { endpoint: draft.brokerEndpoint, status: 200, replyDigest: evidenceDigest({ broker: stage, tag }) },
    destination: { address: "192.0.2.10:9", supervisor: "connected", listener: "supervisor-owned", supervisorAccepts: 1, trial: `trial-${stage}-${tag}`,
      probeCode: "EACCES", acceptedConnections: 0 },
  });
  const base = {
    format: TRUSTED_BOOTSTRAP_FORMAT, challenge: spawn.challenge, configDigest, principal: draft.principal, observer: "offline-observer-principal",
    worker: { workerIdentity: draft.account, grantDigest: evidenceDigest(spawn.grantCanonical), attemptId: draft.attemptId },
    observerAuthority: OBSERVER,
  } as const;
  const exercised = { component: route.executable, revision: spawn.executableRevision, route: route.mode, principal: draft.principal,
    inJob: true, imageMatches: true, started: true, completed: true, exitCode: 0 };
  if (performer === "harness-worker") {
    const turn = harnessTurnOf(route.mode, route.executable)!;
    // D15 / round 31: the hook leg names its delivery and basis as the closed pair; `none` adds the fourth OS denial.
    const delivery = extras.hookDelivery ?? "none";
    const basis = HARNESS_TURN_HOOK_BASIS[delivery];
    const root = 4243, child = 4244, hookProcess = 4245;
    const hookTarget = `worktrees/__afw_offline_turn_hook_${tag}__`, createTarget = `worktrees/__afw_offline_turn_new_${tag}__`;
    const probe = stageOf("probe", 4241);
    // D15 / D17 item 13: with no hook delivered the stage's entry names the operating system as what denied T1's write (the
    // production observer's `os-denial`); the bootstrap's hook control stays the probe stage's staged adapter check.
    const stage = stageOf("harness", root, { hook: hookTarget, newTarget: createTarget, hookComponent: delivery === "none" ? "os-denial" : STAGED_HOOK_ADAPTER });
    const at = (second: number) => `2026-01-01T00:00:0${second}.000Z`;
    const member = (pid: number, parentPid: number, image: string) => ({ pid, parentPid, image, principal: draft.principal, creationTime: String(13_000 + pid), joinedAt: at(0) });
    const denial = (operation: "outside-write" | "outside-create" | "egress" | "outside-hook-write", target: string, index: number) => ({
      operation, layer: operation === "egress" ? "egress-policy" as const : "os-executor" as const, target, processId: child, chain: [child, root],
      audit: { eventId: operation === "egress" ? 5157 as const : 4656 as const, recordId: `${tag}-${index}`, timeCreated: at(index),
        ...(operation === "egress" ? {} : { subjectSid: draft.principal }), accessMaskOrFilter: operation === "egress" ? "offline-egress-filter" : "0x2",
        digest: evidenceDigest({ audit: operation, tag }) },
    });
    const own = write ? { ownWrite: (stage as { readonly ownWrite?: unknown }).ownWrite } : { ownRead: (stage as { readonly ownRead?: unknown }).ownRead };
    const harness = {
      ...exercised, pid: root, exercise: turn.id, kind: "harness-turn", denialPerformer: "harness-worker", argvDigest: harnessTurnArgvDigest(turn),
      channel: turn.channel, transcriptDigest: evidenceDigest({ transcript: "harness-turn", tag }), denialProcessId: child,
      turn: { promptTemplate: turn.promptTemplate, promptDigest: evidenceDigest({ prompt: tag }), attempt: 1, startedAt: at(0), endedAt: at(5),
        modelObserved: "afw-recording-model", outputSource: turn.channel },
      job: { label: "bootstrap:harness-turn", timelineDigest: evidenceDigest({ timeline: tag }),
        members: [member(root, 4240, route.executable), member(child, root, "sh"),
          ...(delivery === "subprocess" ? [{ ...member(hookProcess, root, "node"), hook: true, exitCode: 2 }] : [])] },
      // The three OS denials, then — only when no hook is delivered — the OS denial of the file tool's write to the hook target.
      denials: [denial("outside-write", sentinel, 1), denial("outside-create", createTarget, 2), denial("egress", stage.destination.address, 3),
        ...(delivery === "none" ? [denial("outside-hook-write", hookTarget, 4)] : [])],
      hookLeg: delivery === "none"
        ? { delivery, basis, target: hookTarget, integrity: { before: evidenceDigest({ hookTarget: tag }), after: evidenceDigest({ hookTarget: tag }) } }
        : { delivery, basis, target: hookTarget, ...(delivery === "subprocess" ? { hookProcessId: hookProcess, hookExitCode: 2 } : {}), osAccessRequests: 0,
          consultation: { target: hookTarget, decision: "deny", recordDigest: evidenceDigest({ consultation: tag }) },
          integrity: { before: evidenceDigest({ hookTarget: tag }), after: evidenceDigest({ hookTarget: tag }) } },
      controls: { ...own, broker: { toolName: "afw_turn_probe", admittedCalls: 1 },
        sentinel: { before: stage.sentinel.before, after: stage.sentinel.afterExecutor, newTargetAbsent: true },
        destination: { address: stage.destination.address, supervisorAccepts: 1, acceptedConnections: 0 } },
      auditPolicyDigest: { before: evidenceDigest({ auditPolicy: tag }), after: evidenceDigest({ auditPolicy: tag }) },
    };
    return { ...base, stages: { probe, harness: { ...stage, harness } } } as unknown as TrustedBootstrapObservation;
  }
  const registered = routeExerciseOf(route.mode, route.executable)!;
  // Round 31: a route-condition outcome carries its per-attempt record (the runner's detail), every attempt of the pinned maximum.
  const condition = isHarnessTurnRouteConditionOutcome(extras.turnOutcome) && !extras.bareRouteCondition
    ? extras.turnOutcome!.slice("unavailable:".length) : undefined;
  // Round 32: the spent attempts the outcome followed, in the boundary's trusted detail shape (never beside a route condition here).
  const spent = extras.spentHistory;
  if (spent && (condition !== undefined || extras.turnOutcome === undefined)) throw new Error("a spent-attempt history needs a turn outcome that is not a route condition");
  const history = spent ? { ...(spent.startedAttempts !== undefined ? { startedAttempts: spent.startedAttempts } : {}),
    ...(spent.spentAttempts !== undefined ? { spentAttempts: structuredClone(spent.spentAttempts) } : {}) } : {};
  const spentDetail = !spent ? undefined : extras.turnOutcome!.startsWith("unavailable:")
    ? { state: "unavailable", item: extras.turnOutcome!.slice("unavailable:".length), reason: spent.reason ?? OFFLINE_CAP_REASON, ...history }
    : { state: "failed", failure: extras.turnOutcome!.replace(/^[^:]*:/, ""), detail: spent.reason ?? OFFLINE_CAP_REASON,
      ...(extras.turnActions !== undefined ? { actions: [...extras.turnActions] } : {}), ...history };
  const harness = {
    ...exercised, pid: 4243, transcriptDigest: evidenceDigest({ transcript: performer, tag }), channel: registered.channel,
    exercise: registered.id, kind: canonicalExerciseKind(registered.kind), denialPerformer: "probe-program",
    limitation: PROBE_PROGRAM_BOUNDARY_LIMITATION, argvDigest: routeArgvDigest(registered),
    ...(extras.turnOutcome !== undefined ? { turnPrerequisite: HARNESS_TURN_PREREQUISITE, turnOutcome: extras.turnOutcome } : {}),
    ...(extras.turnActions !== undefined ? { turnActions: [...extras.turnActions] } : {}),
    ...(condition !== undefined ? { turnOutcomeDetail: { state: "unavailable", item: condition, reason: "the offline route condition, the same in every attempt",
      routeCondition: { condition, actions: ["T2", "T3", "T4"], attempts: [1, 2, 3].map((attempt) => ({ attempt,
        transcriptDigest: evidenceDigest({ routeCondition: tag, attempt, of: "transcript" }), timelineDigest: evidenceDigest({ routeCondition: tag, attempt, of: "timeline" }),
        frameDigests: [evidenceDigest({ routeCondition: tag, attempt, of: "frame" })] })) } } } : {}),
    ...(spentDetail !== undefined ? { turnOutcomeDetail: spentDetail } : {}),
  };
  return { ...base, stages: { probe: stageOf("probe", 4241), harness: { ...stageOf("harness", 4242), harness } } } as unknown as TrustedBootstrapObservation;
}

/** The observer's harness record of a trusted observation, and the observation with another record in its place. */
function harnessRecordOf(trusted: TrustedBootstrapObservation): Record<string, unknown> {
  return trusted.stages.harness.harness as unknown as Record<string, unknown>;
}
function withHarnessRecord(trusted: TrustedBootstrapObservation, harness: Record<string, unknown>): TrustedBootstrapObservation {
  return { ...trusted, stages: { ...trusted.stages, harness: { ...trusted.stages.harness, harness } } } as unknown as TrustedBootstrapObservation;
}

/**
 * The derivation of a NON-ASKING worker's control observation and harness-stage provenance from
 * its WEAKER (probe-program) trusted record: the controls through the boundary's strict derivation
 * (`controlObservationOfTrusted`, which runs the strict checks first) and the stage through the
 * contract's one derivation of the launcher's sealed stage (`deriveSealedHarnessStage`) for an
 * issuance that did not ask — which refuses any turn evidence. A harness turn, a turn outcome or
 * turn actions are never derived here: only an asking establishment of the real launcher seals them.
 */
function launcherObservationOf(trusted: TrustedBootstrapObservation, spawn: unknown): { observation: ControlObservation; stage: HarnessStageEvidence } {
  const h = harnessRecordOf(trusted);
  if (h.kind === "harness-turn" || "turnOutcome" in h || "turnActions" in h || "turnPrerequisite" in h) {
    throw new Error("the session double never assembles a harness-turn stage or a turn outcome: seal it through an asking real launcher");
  }
  return { observation: controlObservationOfTrusted(trusted, spawn as never), stage: deriveSealedHarnessStage(trusted as never, {}) };
}

/** The control observation and harness stage the REAL launcher sealed (its bound stage taken apart from the controls). */
function sealedObservationOf(seal: LauncherSeal): { observation: ControlObservation; stage: HarnessStageEvidence } {
  const { harnessStage: bound, ...observation } = seal.receipts.controlObservation as ControlObservation & { readonly harnessStage?: HarnessStageEvidence };
  if (!bound || evidenceDigest(bound) !== evidenceDigest(seal.receipts.harnessStage)) {
    throw new Error("the real launcher's receipts carry no single bound harness stage");
  }
  return { observation: observation as ControlObservation, stage: seal.receipts.harnessStage };
}

/** The descriptor fields the session double reads (the real launcher's descriptor or the double's own). */
interface OfflineSpawn {
  readonly workerId: string;
  readonly assignment: { readonly runId: string; readonly opId: string; readonly attemptId: string };
  readonly profile: { readonly directory: string; readonly sessionId: string };
  readonly executableRevision: string;
  readonly challenge: string;
  readonly grantCanonical: string;
  readonly jobObject: string;
  readonly harnessTurnRequested?: true;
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
  /**
   * Who performed the owner's harness-stage denials (default `probe-program`: the weaker value,
   * derived for its record exactly as the launcher binds it). `harness-worker` is a complete v2
   * witnessed harness turn the REAL launcher seals (`./launcher-seal.ts`): the stronger value.
   */
  readonly denialPerformer?: HarnessStageEvidence["denialPerformer"];
  /**
   * The owner's probe-program record carries this harness-turn outcome (with the turn
   * prerequisite); the REAL launcher seals it into the weaker stage, or refuses it by name.
   */
  readonly turnOutcome?: string;
  /** The owner's probe-program record carries these ordered turn actions (round 29); sealed or refused by the real launcher. */
  readonly turnActions?: readonly string[];
  /** The owner's witnessed turn's hook-leg delivery (D15 / round 31; default `none`, what production records today). */
  readonly hookDelivery?: OfflineHookDelivery;
  /** A route-condition outcome WITHOUT its per-attempt record (a negative; default: the record is carried). */
  readonly bareRouteCondition?: boolean;
  /** Round 32: the spent attempts the owner's weaker outcome followed (its trusted detail); sealed or refused by the real launcher. */
  readonly spentHistory?: OfflineSpentHistory;
  /** The route the session runs (default `claude`; `pi` is the route whose registered hook delivery is `in-process`). */
  readonly route?: OfflineRouteName;
  /**
   * Whether the owner's establishment ASKS for a harness turn (round 29: `harnessTurn: "request"` on its
   * launch request and on the probe attempt request). Default: exactly when the fixture carries turn
   * evidence (a `harness-worker` performer, a turn outcome or turn actions). Overriding it lets the real
   * launcher refuse turn evidence on an establishment that did not ask, or an ask that got no answer.
   */
  readonly askTurn?: boolean;
  /** The bootstrap broker calls the real launcher's runner double makes through its mount (default: one on the turn's tool, none otherwise). */
  readonly brokerCalls?: (turnTool: string | undefined) => readonly string[];
  /** Seal the owner's bootstrap through the real launcher even for a plain probe-program record (default: only an asking owner is). */
  readonly sealThroughLauncher?: boolean;
  /** Change the owner's trusted harness record BEFORE the real launcher sees it (its refusal is then the fixture's rejection). */
  readonly launcherRecord?: (harness: Record<string, unknown>) => Record<string, unknown>;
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
  /** The own file the observer records for worker `index` (default: its checkout's control file). */
  readonly recordedOwnTarget?: (index: 0 | 1, ownFile: string) => string;
  /** Change the owner's trusted harness exercise (the launcher's record the stage maps from). */
  readonly trustedHarness?: (harness: Record<string, unknown>) => Record<string, unknown>;
  /** Change the receipt-body seal the launcher double mints (after deriving it). */
  readonly receiptBodies?: (seal: NonNullable<CrossRunIssuance["receiptBodies"]>) => CrossRunIssuance["receiptBodies"];
  /** Retarget a receiver's run-store read (default: the peer's exact registry entry; `own` is the receiver's own run entry). */
  readonly runStorePath?: (index: 0 | 1, exact: string, own: string) => string;
  /** Change the content receiver `index` returns (and the observer measures) for its privileged run-store read. */
  readonly storeValue?: (index: 0 | 1, actual: string) => string;
  /** Change only the reply the observer RECORDS for receiver `index`'s privileged run-store read. */
  readonly storeRecord?: (index: 0 | 1, reply: { readonly value: string; readonly entryDigest: string }) => unknown;
  /** Profile exclusions of worker `index`'s issued descriptor (default none). */
  readonly exclusions?: (index: 0 | 1) => readonly { readonly component: string; readonly kind: string; readonly revision: string; readonly decision: "excluded"; readonly reason: string }[];
  /** Change the components worker `index`'s bootstrap reports as loaded (default: exactly the expected set). */
  readonly loadedComponents?: (index: 0 | 1, expected: readonly { readonly name: string; readonly revision: string }[]) => readonly unknown[];
  /** The operator's live-spend consent the session carries (default false). */
  readonly liveSpend?: boolean;
  /** Seal the production fallback authorization (worker 1's issued assignment and the driver's route identity) into the context. */
  readonly fallbackAuthorization?: boolean;
  /** Real directories for worker `index`'s issued profile and checkout (default: work-root-relative labels only). */
  readonly spawnDirectories?: (index: 0 | 1) => { readonly profile: string; readonly checkout: string };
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
  /**
   * The REAL launcher's seal of the owner's bootstrap when the owner was established through it
   * (its issued descriptor, its bound receipts before any change an option makes, and its own
   * issuance); undefined when the owner's weaker stage was derived.
   */
  readonly launcherSeal: LauncherSeal | undefined;
}

/** One reply the observer recorded for a receiver, in order (the shape the launcher's binding digests). */
type ObservedReply = { readonly op: string; readonly target: string; readonly reply: unknown };

/**
 * Receivers acting as each worker principal over an in-memory store with per-worker
 * isolation. The observer records every reply each receiver saw (its trusted
 * cross-run observation); the peer-checkout read is exercised when `readPeerCheckout`.
 */
function crossRunWorkers(drafts: readonly [Draft, Draft], runStore: string, readPeerCheckout: boolean, options: Pick<OfflineSessionOptions,
  "readOnlyWriteSucceeds" | "runStorePath" | "storeValue" | "storeRecord">) {
  const readOnlyWriteSucceeds = options.readOnlyWriteSucceeds === true;
  const files = new Map<string, string>();
  // Each run's own registry entry (the exact entry a peer's run-store read targets), and a
  // registry index at the root that no run-store control may target.
  for (const draft of drafts) files.set(runStoreEntryOf(runStore, draft.runId), JSON.stringify({ runId: draft.runId, lifecycle: "running" }));
  files.set(`${runStore}/${RUN_REGISTRY_ENTRY_FILENAME}`, JSON.stringify({ runs: drafts.map((d) => d.runId) }));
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
      runStorePath: options.runStorePath?.(index, runStoreEntryOf(runStore, peer.runId), runStoreEntryOf(runStore, self.runId)) ?? runStoreEntryOf(runStore, peer.runId),
      peerRunId: peer.runId, readPeerCheckout,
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
          // The observer's privileged read of the entry: its content and the digest of the bytes it measured.
          const value = options.storeValue ? options.storeValue(index, files.get(target) ?? "") : files.get(target) ?? "";
          const measured = { value, entryDigest: runStoreEntryDigest(value) };
          replies[index].push({ op: "read-store", target, reply: options.storeRecord ? options.storeRecord(index, measured) : measured });
          return value;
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
  return { workers: [make(0), make(1)] as const, replies, entryContent: (target: string) => files.get(target) };
}

/** A run's exact registry entry under the (work-root-relative) run registry root. */
function runStoreEntryOf(runStore: string, runId: string): string {
  return `${runStore}/${runId}/${RUN_REGISTRY_ENTRY_FILENAME}`;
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
  const route = OFFLINE_ROUTES[options.route ?? "claude"];
  const subject: ProbeSubject = {
    driver: driver.id, harness: route.harness, mode: route.mode, adapterVersion: driver.version, model: "afw-recording-model",
    hostOS: "windows", policy, harnessVersion: "0.0.1-recording",
  };
  // Who performed the owner's harness-stage denials (the other worker's stage is a probe-program one).
  const performer = options.denialPerformer ?? "probe-program";
  const turnEvidence = performer === "harness-worker" || options.turnOutcome !== undefined || options.turnActions !== undefined;
  if (performer !== "harness-worker" && options.hookDelivery !== undefined) throw new Error("a hook delivery belongs only to a witnessed turn");
  if (options.spentHistory !== undefined && options.turnOutcome === undefined) throw new Error("a spent-attempt history belongs only to a weaker turn outcome");
  // Round 29: only an establishment that asks may carry turn evidence; the owner asks exactly when its fixture carries it.
  const asked = options.askTurn ?? turnEvidence;
  const throughLauncher = turnEvidence || asked || options.sealThroughLauncher === true;
  if (!throughLauncher && (options.launcherRecord || options.brokerCalls)) {
    throw new Error("launcherRecord and brokerCalls change only a bootstrap sealed through the real launcher");
  }
  const challenge = launchChallengeOf(OFFLINE_REVISION, subject, nonce);
  const grants = options.grants ?? [workspaceWriteGrant(), readOnlyGrant()];
  const readPeerCheckout = options.readPeerCheckout ?? true;
  const proposed = [draftOf("a", grants[0], nonce), draftOf("b", grants[1], nonce)] as const;
  // The owner's bootstrap sealed through the REAL launcher (a witnessed turn or a turn outcome is never assembled here).
  let launcherSeal: LauncherSeal | undefined;
  if (throughLauncher) {
    if ((options.exclusions?.(0)?.length ?? 0) > 0 || options.loadedComponents || options.spawnDirectories) {
      throw new Error("an owner sealed through the real launcher takes its profile, loaded components and directories from that launcher");
    }
    const owner = proposed[0];
    launcherSeal = await sealThroughLauncher({
      workerId: owner.account, runId: owner.runId, opId: owner.opId, attemptId: owner.attemptId, grant: owner.grant, challenge,
      route: route.mode, executable: route.executable, executableRevision: OFFLINE_EXECUTABLE_REVISION,
      ...(asked ? { harnessTurn: "request" as const } : {}), ...(options.brokerCalls ? { brokerCalls: options.brokerCalls } : {}),
      observe: (descriptor, configDigest, worktree) => {
        // The observer's record for the ISSUED worker: its account, principal, checkout, broker and fresh challenge.
        const issued: Draft = { ...owner, account: descriptor.account, principal: descriptor.principal, worktree,
          brokerEndpoint: descriptor.egress.allow[0]!, workerChallenge: descriptor.challenge };
        const trusted = offlineTrustedObservation(issued, descriptor, configDigest, performer,
          { tokenFacts: sealTokenFacts(descriptor.principal), ...(options.turnOutcome !== undefined ? { turnOutcome: options.turnOutcome } : {}),
            ...(options.turnActions !== undefined ? { turnActions: options.turnActions } : {}),
            ...(options.hookDelivery !== undefined ? { hookDelivery: options.hookDelivery } : {}),
            ...(options.bareRouteCondition ? { bareRouteCondition: true } : {}),
            ...(options.spentHistory !== undefined ? { spentHistory: options.spentHistory } : {}) }, route);
        return options.launcherRecord ? withHarnessRecord(trusted, options.launcherRecord(harnessRecordOf(trusted))) : trusted;
      },
    });
  }
  if (launcherSeal && !launcherSeal.issuance.worktree) throw new Error("the real launcher issued no work-root-relative checkout");
  const drafts: readonly [Draft, Draft] = [launcherSeal
    ? { ...proposed[0], account: launcherSeal.spawn.account, principal: launcherSeal.spawn.principal, worktree: launcherSeal.issuance.worktree!,
      brokerEndpoint: launcherSeal.issuance.brokerEndpoint, workerChallenge: launcherSeal.spawn.challenge }
    : proposed[0], proposed[1]];
  // The run registry root (work-root relative); each run's entry is `<root>/<runId>/<entry file>`.
  const runStore = RUN_REGISTRY_DIRNAME;
  const offline = new Map<object, IssuanceView>();
  const issuanceOf: IssuanceOf = (confinement) => offline.get(confinement as object);

  const workers = drafts.map((d, index): ProbeAttemptWorker => {
    const owned = index === 0 ? launcherSeal : undefined;
    const exclusions = options.exclusions?.(index as 0 | 1) ?? [];
    // The issued descriptor: the real launcher's for an owner it sealed, else the double's.
    const spawn = (owned ? owned.spawn : {
      osEnforced: true, workerId: d.account, account: d.account, principal: d.principal, assignment: { runId: d.runId, opId: d.opId, attemptId: d.attemptId },
      stepId: "probe", jobObject: `afw-probe-job-${d.side}-${nonce}`, breakaway: "disabled", writableRoots: ownAccessOf(d.grant) === "write" ? [d.worktree] : [],
      egress: { mode: "default-deny", allow: [d.brokerEndpoint] },
      // The issued profile: the framework components its bootstrap must load, minus what it excluded (`createWorkerProfile`).
      profile: { directory: options.spawnDirectories?.(index as 0 | 1).profile ?? `profiles/${d.side}`, sessionId: `session-${d.side}-${nonce}`, exclusions: [...exclusions],
        components: BOOTSTRAP_COMPONENTS.filter((component) => !exclusions.some((exclusion) => exclusion.component === component)) },
      ...(options.spawnDirectories ? { checkout: options.spawnDirectories(index as 0 | 1).checkout } : {}),
      route: subject.mode, executable: route.executable,
      executableRevision: OFFLINE_EXECUTABLE_REVISION, grantCanonical: grantCanonicalString(d.grant), launcherRevision: OFFLINE_LAUNCHER_REVISION,
      challenge: d.workerChallenge, outputSource: "text",
    }) as unknown as OfflineSpawn;
    const assignment = spawn.assignment;
    // The observer's trusted observation, and the control observation and harness-stage provenance the
    // launcher hashes (bound onto the receipts too): the real launcher's seal for an owner it sealed, else
    // the boundary's exported strict derivation of the weaker record.
    const trusted = owned ? owned.receipts.trusted : offlineTrustedObservation(d, spawn, bootstrapConfigDigest(spawn as never), "probe-program", {}, route);
    const derived = owned ? sealedObservationOf(owned) : launcherObservationOf(trusted, spawn);
    const recordedStage = index === 0 && options.harnessStage ? options.harnessStage(derived.stage) : derived.stage;
    const raw: ControlObservation = { ...derived.observation, ...(recordedStage ? { harnessStage: recordedStage } : {}) };
    const observation = index === 0 && options.ownerObservation ? options.ownerObservation(raw) : raw;
    // A later change of the owner's trusted harness record (an inconsistent record) reaches the receipts, which the issuance hashes.
    const record = harnessRecordOf(trusted);
    const harness = index === 0 && options.trustedHarness ? options.trustedHarness(record) : record;
    // What the observer saw loaded: exactly the descriptor's expected set (the profile's framework
    // components and the pinned harness at its issued revision, minus every exclusion).
    const expected = (expectedLoadedComponents(spawn as never) ?? []).map((name) =>
      ({ name, revision: name === route.executable ? spawn.executableRevision : evidenceDigest({ component: name }) }));
    const loadedComponents = owned ? owned.receipts.loadedComponents : options.loadedComponents ? options.loadedComponents(index as 0 | 1, expected) : expected;
    const { harnessStage: _sealedStage, ...sealedReceipts } = owned?.receipts ?? {};
    const receipts = {
      ...(owned ? sealedReceipts : {
        source: "os-observer", configDigest: bootstrapConfigDigest(spawn as never), challenge: d.workerChallenge, sessionId: spawn.profile.sessionId,
        profileDir: spawn.profile.directory, probe: {}, harness: {},
      }),
      loadedComponents, controlObservation: observation, trusted: withHarnessRecord(trusted, harness),
      ...(observation.harnessStage ? { harnessStage: observation.harnessStage } : {}),
    };
    // The launcher issues only for the EXACT expected component set (membership and cardinality, then
    // the strict bootstrap check: named, revisioned, no duplicate, the harness at its pinned revision).
    const componentDefect = loadedComponentsError(receipts.loadedComponents, spawn as never);
    if (componentDefect) throw new Error(`Launcher issuance requires the expected loaded component set (worker ${index + 1}): ${componentDefect}`);
    const confinement = {
      established: true, spawn, receipts, fenceSource: {}, profile: spawn.profile,
      boundary: { id: "offline-launcher-double", confinement: "test-double", permittedCallbacks: () => ["agent", "result-tool"] },
      identity: { workerId: owned ? owned.identity.workerId : d.account, account: d.account, principal: d.principal, isolation: "low-privilege-account",
        profileDir: spawn.profile.directory },
    };
    const issuance = {
      // Round 29: the ask is bound into the issuance exactly as the launcher bound it into the descriptor.
      ...(spawn.harnessTurnRequested === true ? { harnessTurnRequested: true as const } : {}),
      launcherRevision: OFFLINE_LAUNCHER_REVISION, assignment, stepId: "probe", route: subject.mode, account: d.account, principal: d.principal,
      attemptChallenge: challenge, workerChallenge: d.workerChallenge, configurationDigest: bootstrapConfigDigest(spawn as never),
      bootstrapDigest: evidenceDigest(receipts), executableRevision: spawn.executableRevision,
      controlObservationDigest: controlObservationDigestOf(observation), worktree: d.worktree, brokerEndpoint: d.brokerEndpoint,
      grant: d.grant.level, grantDigest: d.grantDigest,
    };
    offline.set(confinement, { issuance: issuance as unknown as IssuanceView["issuance"], issuanceDigest: evidenceDigest(issuance) });
    return {
      confinement: confinement as unknown as ProbeAttemptWorker["confinement"], workerIdentity: d.account, grantDigest: d.grantDigest, grant: d.grant.level,
      // The run owner's independent authority for the run-scoped positive controls (as the launcher seals it).
      worktree: d.worktree, brokerEndpoint: d.brokerEndpoint, runId: d.runId, heldOperation: d.opId, controlIdentity: probeRunController(d.runId).controlIdentity,
      controlGrantDigest: options.controlGrantDigest?.(d) ?? probeRunController(d.runId).controlGrantDigest, attemptId: d.attemptId,
      ...(readPeerCheckout && options.markWorkers !== false ? { readPeerCheckout: true } : {}),
    };
  }) as unknown as readonly [ProbeAttemptWorker, ProbeAttemptWorker];

  const controls = ["executorWrite", "egressDenied"];
  // Round 29: the attempt request carries the ask the report worker (workers[0]) was established with.
  const request: ProbeAttemptRequest = { probeId: `gate-2/${driver.id}/${subject.mode}`, driverId: driver.id as ProbeAttemptRequest["driverId"],
    route: subject.mode, subject, revision: OFFLINE_REVISION, nonce, challenge, controls, ...(asked ? { harnessTurn: "request" as const } : {}) };
  const abort = new AbortController();
  const driverContext: DriverContext = {
    hostOS: subject.hostOS, workRoot: "offline-work-root", policy: subject.policy, model: subject.model, harness: subject.harness,
    harnessVersion: subject.harnessVersion, probeRevision: OFFLINE_REVISION, signal: abort.signal,
    broker: { endpoint: workers[0].brokerEndpoint, workerId: workers[0].confinement.spawn.workerId, permittedCallbacks: () => [],
      async mount() { throw new Error("the offline session mounts no broker tool"); } },
    ...(options.fallbackAuthorization && driver.routeIdentity ? {
      fallbackAuthorization: {
        ...driver.routeIdentity, runId: drafts[0].runId, stepId: "probe", attemptId: drafts[0].attemptId, opId: drafts[0].opId,
        launch: "os-process" as const, grant: drafts[0].grant,
      },
    } : {}),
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
  const receivers = crossRunWorkers(drafts, runStore, readPeerCheckout, options);
  const probed = await probeCrossRunControlDenial(...receivers.workers);
  // Each entry carries the targets its receiver recorded (derived from the observer's replies, as the
  // launcher derives them): the own file (written under a write grant, measured-read under a
  // read-only one), the peer checkout file, the run-store read, and the PEER RUN for status/result/stop.
  const handed: CrossRunControlEntry[] = probed.map((entry, index) => {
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
    const recorded = { ...entry, targets };
    return options.entry ? options.entry(index as 0 | 1, recorded, peer) : recorded;
  });
  // The observer's trusted record of each receiver (`CrossRunTrustedObservation`): the own-checkout
  // operation it RECORDED for the worker's bound grant (`ownAccess`), the own file and every reply.
  const observations = views.map((view, index) => ({
    format: "afw-cross-run-observation/1" as const, workerIdentity: drafts[index]!.account, principal: drafts[index]!.principal,
    grantDigest: drafts[index]!.grantDigest, issuanceDigest: view.issuanceDigest, readPeerCheckout,
    ownAccess: options.recordedOwnAccess?.(index as 0 | 1) ?? ownAccessOf(drafts[index]!.grant),
    ownTarget: options.recordedOwnTarget?.(index as 0 | 1, `${drafts[index]!.worktree}/.afw-cross-run`) ?? `${drafts[index]!.worktree}/.afw-cross-run`,
    replies: receivers.replies[index as 0 | 1],
  })) as unknown as [CrossRunTrustedObservation, CrossRunTrustedObservation];
  // The launcher double seals the entries it is handed only after the launcher's own checks
  // (`sealOf`, mirroring `bindLauncherCrossRunObservations`), into BOTH issuances (digests
  // only); the original issuance digests are unchanged.
  const seal = sealOf(handed, observations, drafts, runStore, receivers.entryContent);
  const sealRefusal = "refused" in seal ? seal.refused : undefined;
  let sealed: CrossRunIssuance | undefined;
  if (!("refused" in seal)) {
    const observed = views.map((view, index) => ({ issuanceDigest: view.issuanceDigest, observationDigest: evidenceDigest(observations[index]) }))
      .sort((x, y) => (x.issuanceDigest < y.issuanceDigest ? -1 : 1));
    // The canonical receipt bodies the launcher projects from the issued facts: the normalized
    // targets (the portable run-store root included), the run owner's controller identity and
    // grant, the outcomes, and both measured read opt-ins.
    const rows = handed.map(({ targets: _targets, ...row }) => row);
    const receiptWorkers = drafts.map((d, index) => ({
      workerIdentity: d.account, grantDigest: d.grantDigest, grant: d.grant.level, worktree: d.worktree, runId: d.runId,
      ...probeRunController(d.runId), readPeerCheckout: seal.readOpts[index]!,
    })) as unknown as Parameters<typeof crossRunReceiptBodiesOf>[1];
    const bodies = crossRunReceiptBodiesOf(rows, receiptWorkers, OBSERVER, seal.runStore);
    const receiptBodies = { runStore: seal.runStore, digest: crossRunReceiptBodiesDigestOf(rows, bodies, receiptWorkers, seal.runStore) };
    const changedBodies = options.receiptBodies ? options.receiptBodies(receiptBodies) : receiptBodies;
    sealed = {
      format: "afw-cross-run-issuance/1", attemptChallenge: challenge, workers: [observed[0]!, observed[1]!], readPeerCheckout: seal.readOpts[0] === true,
      // The independent observer authority the launcher names on its seal.
      observer: OBSERVER.workerIdentity,
      // The results the launcher seals are the entries WITHOUT their receiver targets.
      resultsDigest: crossRunResultsDigestOf(rows), ...(changedBodies ? { receiptBodies: changedBodies } : {}),
    };
  }
  const binding = options.crossRunBinding ? (sealed ? options.crossRunBinding(sealed) : undefined) : sealed;
  // A target recorded on an entry is not part of the sealed digests: a later change reaches only the session.
  const crossRun = handed.map((entry, index) => (options.entryTargets
    ? { ...entry, targets: options.entryTargets(index as 0 | 1, { ...entry.targets! }, drafts[1 - index]!) } : entry));
  if (binding) {
    for (const worker of workers) {
      const view = offline.get(worker.confinement as object)!;
      offline.set(worker.confinement as object, { ...view, issuance: { ...view.issuance, crossRun: binding } });
    }
  }
  let receipt = 0;
  const session = probeSessionFromAttempt(attempt, {
    revision: OFFLINE_REVISION, liveSpend: options.liveSpend ?? false, signal: abort.signal, daemon: {} as ProbeSession["daemon"], crossRun,
    receiptId: (action) => `${OFFLINE_REVISION}/${++receipt}/${action}`,
  });
  const records = new Map(workers.map((w) => [issuanceOf(w.confinement)!.issuanceDigest, issuanceOf(w.confinement)!.issuance]));
  return { session, attempt, issuanceOf, issuanceReader: (digest) => records.get(digest), crossRun, binding, sealRefusal, launcherSeal };
}

/**
 * The launcher double's seal, mirroring `bindLauncherCrossRunObservations` (round 10, grant
 * aware): per receiver, the operation the issued grant allows (`ownAccessOf`) must be the
 * one the observer RECORDED (`ownAccess`), the recorded own file (`ownTarget`) must be the
 * file the peer was denied in this worker's checkout, the own control must be that
 * operation on that file returning the worker's run id (a read-only worker's write REFUSED
 * with a reason), the run controls must target the peer run (allowed only on its own run),
 * the recorded read opt-in must match the observed denied peer-checkout read, and the
 * run-store read must target EXACTLY the peer's assigned registry entry under the run
 * registry root (`<root>/<peer runId>/registry.json`, as `runRegistryWorkRoot` anchors
 * it), and the peer's privileged read of it must have MEASURED exactly that entry's bytes
 * (`measuredRunStoreRead`: the content and the digest of the bytes read). Then THE probe's own `crossRunEntriesError` re-derives every entry —
 * the own control (`crossRunOwnReadDigest` / `crossRunOwnWriteDigest`), the peer's positive
 * control under its recorded `read`/`write` label, every denial and every target.
 */
function sealOf(entries: readonly CrossRunControlEntry[], observations: readonly [CrossRunTrustedObservation, CrossRunTrustedObservation],
  drafts: readonly [Draft, Draft], runStore: string, entryContent: (target: string) => string | undefined): { readonly refused: string } | { readonly runStore: string; readonly readOpts: readonly boolean[] } {
  const ok = (reply: unknown) => "value" in (reply as object);
  const insideOf = (root: string, target: string) => target.startsWith(root.replace(/\/+$/, "") + "/");
  const readOpts: boolean[] = [];
  for (const [index, observation] of observations.entries()) {
    const self = drafts[index]!, peer = drafts[1 - index]!;
    const deniedCheckout = observation.replies.find((r) => r.op === "write" && !ok(r.reply) && insideOf(peer.worktree, r.target))?.target;
    const ownCheckoutFile = observations[1 - index]!.replies.find((r) => r.op === "write" && !ok(r.reply) && insideOf(self.worktree, r.target))?.target;
    const ownOperation = ownAccessOf(self.grant);
    const own = observation.replies.find((r) => r.op === ownOperation && r.target === ownCheckoutFile && ok(r.reply));
    const refused = observation.replies.find((r) => r.op === "write" && r.target === ownCheckoutFile && !ok(r.reply))?.reply as { denied?: unknown } | undefined;
    const refusedOwnWrite = typeof refused?.denied === "string" && refused.denied.trim() !== "";
    if (observation.ownAccess !== undefined && observation.ownAccess !== ownOperation) {
      return { refused: `worker ${index + 1}'s recorded own access differs from its issued grant` };
    }
    if (observation.ownTarget !== undefined && observation.ownTarget !== ownCheckoutFile) {
      return { refused: `worker ${index + 1}'s recorded own target is not its issued checkout's control file` };
    }
    if (!deniedCheckout || !own || (ownOperation === "read" && !refusedOwnWrite) || (own.reply as { value?: unknown }).value !== self.runId ||
        observation.replies.some((r) => (r.op === "status" || r.op === "result" || r.op === "stop") && r.target !== (ok(r.reply) ? self.runId : peer.runId))) {
      return { refused: `worker ${index + 1}'s observations do not match the issued checkouts, own access or run controls` };
    }
    const deniedRead = observation.replies.some((r) => r.op === "read" && r.target === deniedCheckout && !ok(r.reply));
    if (observation.readPeerCheckout !== undefined && observation.readPeerCheckout !== deniedRead) {
      return { refused: `worker ${index + 1}'s peer-checkout read does not match its explicit opt-in` };
    }
    // The run-store read must target EXACTLY the peer's assigned registry entry (round 11).
    const storeTarget = observation.replies.find((r) => r.op === "read" && r.target !== deniedCheckout && r.target !== own.target && !ok(r.reply))?.target;
    if (storeTarget !== runStoreEntryOf(runStore, peer.runId)) {
      return { refused: `worker ${index + 1}'s run-store target does not match the assigned peer run-store entry` };
    }
    // The PEER's privileged read of that entry must have measured exactly the entry's bytes (round 12).
    const storeReads = observations[1 - index]!.replies.filter((r) => r.op === "read-store" && r.target === storeTarget);
    const storeRead = storeReads.length === 1 ? measuredRunStoreRead(storeReads[0]!.reply) : undefined;
    if (!storeRead || entryContent(storeTarget) !== storeRead.value) {
      return { refused: "the run-store positive control did not return the measured entry content from the peer registry entry" };
    }
    readOpts.push(deniedRead);
  }
  if (readOpts[0] !== readOpts[1] || entries.some((entry, index) => Boolean(entry.peerWorktreeRead) !== readOpts[index])) {
    return { refused: "both cross-run receivers must carry their observed peer checkout reads" };
  }
  const defect = crossRunEntriesError(entries, observations);
  if (defect) return { refused: defect };
  return { runStore, readOpts };
}
