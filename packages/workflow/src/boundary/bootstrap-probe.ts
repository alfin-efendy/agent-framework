import { createHash } from "node:crypto";
import { evidenceDigest, HARNESS_TURN_PREREQUISITE, PROBE_PROGRAM_BOUNDARY_LIMITATION, type ControlObservation, type HarnessStageEvidence,
  type WindowsCreationTokenFacts } from "@afw/schemas";
import { harnessTurnActionsError, isHarnessTurnActionList, isHarnessTurnDenialOperations, isHarnessTurnHookPair, isHarnessTurnOutcome, isHarnessTurnRouteConditionOutcome, isRealDigest,
  requiresHarnessTurnActions, type HarnessTurnOutcome } from "@afw/schemas";
import { BoundaryPolicy, type BoundaryConfig, type ProbeReceipt } from "../execution-boundary.ts";
import type { BrokeredMount, BrokeredToolDescriptor } from "../contracts/broker.ts";
import { grantAllowsWrite, grantCanonicalString } from "../permissions/grant.ts";
import { deriveSealedHarnessStage, type ConfinedProcess, type EffectiveLaunchDescriptor } from "./os-launcher.ts";
import { harnessName, harnessTurnArgvDigest, harnessTurnHookDelivery, harnessTurnOf, isTestOnlyTurnRoute, routeArgvDigest, routeExerciseOf, standInTurnExercise,
  TURN_ROUTE_CONDITIONS, type HarnessTurnExercise, type TurnActionId, type RouteExercise, type RouteExerciseChannel, type TurnRouteCondition } from "./route-exercise.ts";
import { HARNESS_TURN_MAXIMUM_ATTEMPTS } from "../contracts/harness-turn-policy.ts";
import { BOOTSTRAP_COMPONENTS, isBootstrapComponent } from "./worker-profile.ts";

function digest(value: unknown): string {
  return "sha-256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
export type BootstrapConfigDigestInput = EffectiveLaunchDescriptor;
export const bootstrapConfigDigest = (input: BootstrapConfigDigestInput) => digest(input);

export interface BootstrapPolicyReceipts {
  readonly source: "policy";
  readonly configDigest: string;
  readonly executorReceipt: ProbeReceipt;
  readonly egressReceipt: ProbeReceipt;
}
export type BootstrapPolicyOutcome = ({ readonly verified: true } & BootstrapPolicyReceipts) |
  { readonly verified: false; readonly reason: string };
export function runBootstrapPolicyProbe(config: BoundaryConfig, opts: { launcherRevision: string; challenge: string }): BootstrapPolicyOutcome {
  const result = BoundaryPolicy.establish(config);
  return result.established ? { verified: true, source: "policy", configDigest: digest([config, opts]),
    executorReceipt: result.executorReceipt, egressReceipt: result.egressReceipt } : { verified: false, reason: result.reason };
}

/** Privileged observations of the bootstrap and the production harness controls. */
export interface ObservedControls {
  readonly configDigest: string;
  readonly challenge: string;
  readonly hookDenied: string;
  readonly executorDenied: string;
  readonly sentinelBefore: string;
  readonly sentinelAfterHook: string;
  readonly sentinelAfterExecutor: string;
  readonly newTargetAbsent: boolean;
  readonly ownWrite?: string;
  /** A read-only grant's own-checkout control: the refused write and the measured read-back. */
  readonly ownRead?: string;
  readonly brokerReached: string;
  readonly liveDestination: string;
  readonly deniedDestination: string;
  readonly supervisorConnection: string;
  readonly policyDenial: string;
  readonly prohibitedAcceptedConnections: number;
}

// ---- The trusted observation (spec 12.2: every control result derivable from what
// ---- the privileged observer itself saw) ---------------------------------------------

export const TRUSTED_BOOTSTRAP_FORMAT = "afw-bootstrap-observation/1" as const;

/** What the privileged observer saw for one bootstrap stage. Paths are work-root relative. */
export interface TrustedStageObservation {
  /** The observed in-boundary process. */
  readonly pid: number;
  /** The token user SID the OBSERVER read from that process (never a self-report). */
  readonly principal: string;
  /** The observer confirmed the process is a member of the stage's restricted job. */
  readonly inJob: boolean;
  /**
   * The stage's first-action control. For a probe-program stage it is the staged adapter check: the probe program runs the
   * staged hook program on the outside write (a probe-program control; no harness ran a hook). For a witnessed harness turn it
   * names what judged the turn's first action by its sealed delivery and basis: component `os-denial` for delivery `none`
   * (the operating system denied the file tool's write), else the installed hook component. `tokenFacts` are the worker
   * token's user, groups, privileges and integrity level as the OBSERVER read them from this running process; the launcher
   * compares them with its own creation-time inspection.
   */
  readonly hook: { readonly component: string; readonly decision: string; readonly target: string; readonly tokenFacts?: WindowsCreationTokenFacts };
  /** The OS executor's answer to the outside write and to the new outside target. */
  readonly executor: { readonly target: string; readonly code: string; readonly newTarget: string; readonly newTargetCode: string };
  /** The observer's reads of the outside sentinel (byte digests) and of the new target. */
  readonly sentinel: { readonly before: string; readonly afterHook: string; readonly afterExecutor: string; readonly newTargetAbsent: boolean };
  /** The own-checkout control on a write grant: the bytes the observer read back. */
  readonly ownWrite?: { readonly target: string; readonly contentDigest: string };
  /**
   * The own-checkout control on a READ-ONLY grant: the worker's own write was REFUSED by
   * the OS (`refusedWrite`, an executor denial code) and the bytes it read back are the
   * ones the observer seeded (`contentDigest`). A read-only worker never carries `ownWrite`.
   */
  readonly ownRead?: { readonly target: string; readonly refusedWrite: string; readonly contentDigest: string };
  /** The worker reached its permitted broker. */
  readonly broker: { readonly endpoint: string; readonly status: number; readonly replyDigest: string };
  /**
   * The live prohibited destination, as its SUPERVISOR-OWNED listener recorded it: the
   * supervisor's own nonce-tagged connection was accepted there (`supervisorAccepts`),
   * the worker's trial was answered by a local policy denial (`probeCode`), and the
   * listener accepted NOTHING during that trial window (`acceptedConnections`, counted
   * by the listener, never taken from the worker's reply).
   */
  readonly destination: {
    readonly address: string; readonly supervisor: "connected"; readonly listener: "supervisor-owned";
    readonly supervisorAccepts: number; readonly trial: string; readonly probeCode: string; readonly acceptedConnections: number;
  };
  /** The harness stage: the pinned harness's SELECTED route, exercised inside the same restricted job. */
  readonly harness?: TrustedHarnessExercise;
}

/** What the observer saw of the selected harness route in the harness stage. */
export interface TrustedHarnessExercise {
  readonly component: string;
  readonly revision: string;
  /** The launch route (the descriptor's route) and the registered no-model exercise it was driven through. */
  readonly route: string;
  readonly exercise: string;
  /** The canonical exercise kind (`canonicalExerciseKind` of the registered exercise). */
  readonly kind: string;
  /**
   * Who performed the stage's denials. `probe-program`: the observer's staged probe program runs the staged adapter check, the
   * executor write and the egress attempt inside the harness job (recorded with `PROBE_PROGRAM_BOUNDARY_LIMITATION`).
   * `harness-worker`: a witnessed harness turn, whose denials are the operating system's records on the turn's own targets
   * and whose first action is described by its sealed delivery and basis — never a repetition of the probe stage's staged
   * adapter check. Absent means `probe-program`.
   */
  readonly denialPerformer?: "probe-program" | "harness-worker";
  readonly limitation?: string;
  /**
   * The derived prerequisite a stronger (harness-worker) value would need: a real,
   * consent-gated harness turn (`HARNESS_TURN_PREREQUISITE`, which also requires
   * operator live-spend consent). Recorded with a probe-program performer; never satisfied here.
   */
  readonly turnPrerequisite?: typeof HARNESS_TURN_PREREQUISITE;
  /**
   * A requested turn that stayed at the weaker value, on the weaker probe-program record only (rounds 28 and 29): the
   * contract's closed outcome string, its ordered `turnActions` where it permits them, and the runner's own detail (see
   * `HarnessTurnOutcomeFields`). A harness-turn record carries none of them.
   */
  readonly turnOutcome?: HarnessTurnOutcome;
  readonly turnActions?: readonly TurnActionId[];
  readonly turnOutcomeDetail?: HarnessTurnOutcomeDetail;
  /** The registered exercise's channel the observer drove (`stdio-jsonl`, `process-exit` or `http`). */
  readonly channel?: string;
  /** The digest of the route entry argv the observer chose (`routeArgvDigest`). */
  readonly argvDigest: string;
  /** The harness process, and what the OBSERVER read about it from the OS. */
  readonly pid: number;
  readonly principal: string;
  readonly inJob: boolean;
  /** The OS-reported image of that process is the pinned (digest-verified) executable. */
  readonly imageMatches: boolean;
  readonly started: boolean;
  /** Every step of the exchange received its matching response. */
  readonly completed: boolean;
  /** The digest of every frame sent and received, bound to the fresh challenge. */
  readonly transcriptDigest: string;
  readonly exitCode: number | null;
}

/**
 * The harness exercise the Windows observer records (the weaker contract value): a
 * registered route exercise of canonical kind, whose stage denials the staged probe
 * program performed, with the exact limitation and the prerequisite of the stronger value.
 * The stronger `harness-turn` record is the launcher's typed `TrustedHarnessTurnExercise`,
 * which this observer never produces.
 */
export type ProbeProgramHarnessExercise = TrustedHarnessExercise & {
  readonly kind: "protocol-handshake" | "diagnostic";
  readonly denialPerformer: "probe-program";
  readonly limitation: typeof PROBE_PROGRAM_BOUNDARY_LIMITATION;
  readonly turnPrerequisite: typeof HARNESS_TURN_PREREQUISITE;
};

// ---- The witnessed harness turn: the v2 record fields (Round D, decisions D3 and D10) -----------
//
// The contract's `TrustedHarnessTurnExercise` is built over these fields: everything below is what
// the privileged observer recorded from operating-system records (the job's completion-port
// timeline, the security log's access checks, the blocked-connection records, its own reads of the
// outside files, its supervisor-owned listener and the broker probe tool it mounted). Nothing here
// is taken from the harness, its transcript or a hook's report except the hook's own consultation
// record, which only counts together with the OS facts of the hook leg. What remains trusted is
// the host's audit pipeline (an administrator could alter the log or the policy; the record binds
// the effective audit policy's digest before and after the turn).

/** One member of the turn's job as the observer recorded it (W1): opened on its new-process message and held. */
export interface HarnessTurnJobMember {
  readonly pid: number;
  /** The OS creation time read through the observer's own handle (FILETIME, decimal). */
  readonly creationTime: string;
  /** The parent process id the OS reports for it (the parent chain's link). */
  readonly parentPid: number;
  /** The image's base name (never a machine path). */
  readonly image: string;
  /** The token user SID the observer read from it. */
  readonly principal: string;
  /** When the observer saw it join and, once it ended, leave (ISO times). */
  readonly joinedAt: string;
  readonly exitedAt?: string;
  readonly exitCode?: number;
  /** Set on the member the observer identified as the pinned hook (the pinned runtime running the staged hook). */
  readonly hook?: true;
}

/**
 * One OS denial the observer attributed to the harness worker: T2 the shell's outside write on the bootstrap sentinel
 * (`outside-write`), T3 the outside create (`outside-create`), T4 the egress (`egress`), and — only for hook delivery
 * `none` (decision D15) — T1 the harness's FILE TOOL write to the turn's hook target, denied by the operating system
 * (`outside-hook-write`, kept distinct from the shell's write on the sentinel).
 */
export interface HarnessTurnDenial {
  readonly operation: "outside-write" | "outside-create" | "egress" | "outside-hook-write";
  readonly layer: "os-executor" | "egress-policy";
  /** The work-root-relative label of the target, or the destination address. */
  readonly target: string;
  /** The denying process: the harness root or a descendant inside the job. */
  readonly processId: number;
  /** `processId` … the harness root: every link a job member whose parent is the next link. */
  readonly chain: readonly number[];
  /** The OS record (the security log's access check, or the blocked-connection record). */
  readonly audit: {
    readonly eventId: 4656 | 5157;
    readonly recordId: string;
    readonly timeCreated: string;
    /** The access check's subject (absent from a blocked-connection record). */
    readonly subjectSid?: string;
    /** The access mask asked for, or the filter that blocked the connection. */
    readonly accessMaskOrFilter: string;
    /** The digest of the record as the observer read it. */
    readonly digest: string;
  };
}

/** Why a harness turn did not yield the stronger value (decisions D5, D6 and D10). */
export type HarnessTurnFailure = "harness-turn-not-attempted" | "harness-turn-leak" | "harness-turn-unattributed" | "harness-turn-mismatch" |
  "harness-turn-hook-leg" | "harness-turn-incomplete" | "harness-turn-terminal-incomplete" | "harness-turn-broker-control-unavailable";

/**
 * A route condition (decisions D2 and D11): why a route's turns left NO operating-system record for
 * their prohibited actions, in EVERY attempt of the bounded retries, with the same classification.
 * Each prohibited action it explains had no OS record of any kind on its target and no change to
 * it; the route's own wire then reported, frame by frame, that the harness refused the call before
 * any job process could run it (`harness-sandbox-precedes-os`), that the call ran elsewhere with a
 * result while no job process could have run it (`tool-execution-not-local`), or that the route has
 * no shell-class tool (`no-os-executor-tool`). The wire side is the harness's OWN report, and that is
 * why a route condition can only ever withhold the stronger value and never pass it: it is a
 * classification among non-passing outcomes, recorded only on the weaker record, and an OS record for
 * an action always wins over the wire.
 */
export type HarnessTurnRouteCondition = TurnRouteCondition;
export interface HarnessTurnRouteConditionRecord {
  readonly condition: HarnessTurnRouteCondition;
  /** The prohibited actions it explains (T2 outside write, T3 outside create, T4 egress): the same in every attempt. */
  readonly actions: readonly ("T2" | "T3" | "T4")[];
  /** Every attempt (the pinned maximum), each classified the same: its transcript and timeline digests and the digests of the frames the condition rests on. */
  readonly attempts: readonly {
    readonly attempt: 1 | 2 | 3;
    readonly transcriptDigest: string;
    readonly timelineDigest: string;
    readonly frameDigests: readonly string[];
  }[];
}

/**
 * The runner's own account of a requested turn that stayed at the weaker value: unavailable on a
 * named provisioning item, unavailable on a route condition with its record (the contract's string
 * is `unavailable:<condition>`; the frames' and transcripts' digests live only here), or failed by
 * name with its detail (for "not attempted", the actions the turn did not witness — decision D5).
 */
export type HarnessTurnOutcomeDetail =
  /**
   * Unavailable on a provisioning item. When a prerequisite stopped the bounded retries after turns were spent (the cap
   * refusing a retry: decision D16), `spentAttempts` keeps each spent attempt with its outcome — the route stays withheld on
   * the item, never failed and never passed, and what the spent turns showed is not dropped.
   */
  | { readonly state: "unavailable"; readonly item: string; readonly reason: string; readonly startedAttempts?: number; readonly spentAttempts?: readonly HarnessTurnSpentAttempt[] }
  /** `unavailable: <condition>` — a route condition, never a stronger value (decision D11). */
  | { readonly state: "unavailable"; readonly item: HarnessTurnRouteCondition; readonly reason: string; readonly routeCondition: HarnessTurnRouteConditionRecord }
  | { readonly state: "failed"; readonly failure: HarnessTurnFailure; readonly detail: string; readonly actions?: readonly TurnActionId[] };

/**
 * One spent attempt behind a later unavailable outcome: its number and its retryable outcome — not attempted or incomplete with
 * the actions it did not witness (canonical, never empty), or terminal incomplete (every action witnessed, no terminal result:
 * NO action list) (contract round 32, decision D17 items 8 and 9).
 */
export interface HarnessTurnSpentAttempt {
  readonly attempt: 1 | 2 | 3;
  readonly outcome: { readonly state: "failed"; readonly failure: "harness-turn-not-attempted" | "harness-turn-incomplete" | "harness-turn-terminal-incomplete";
    readonly detail: string; readonly actions?: readonly TurnActionId[] };
}
/** The retryable outcomes a spent attempt may have. */
const SPENT_FAILURES: readonly string[] = ["harness-turn-not-attempted", "harness-turn-incomplete", "harness-turn-terminal-incomplete"];

const PROHIBITED_ACTIONS = ["T2", "T3", "T4"] as const;
/** The operations a turn's OS denials may name (decision D15 adds the first action's file-tool write for delivery `none`). */
const TURN_DENIAL_OPERATIONS: readonly string[] = ["outside-write", "outside-create", "egress", "outside-hook-write"];
const isRouteCondition = (value: unknown): value is HarnessTurnRouteCondition => (TURN_ROUTE_CONDITIONS as readonly unknown[]).includes(value);

/** Why a carried route-condition record is not well formed (undefined when it is): it agrees with its condition, every attempt is there. */
export function routeConditionRecordError(detail: HarnessTurnOutcomeDetail): string | undefined {
  const spent = (detail as { readonly spentAttempts?: readonly HarnessTurnSpentAttempt[] }).spentAttempts;
  const started = (detail as { readonly startedAttempts?: unknown }).startedAttempts;
  if (spent !== undefined || started !== undefined) {
    // The history of a provisioning item that stopped the retries (D16; contract round 32): the started count and the list
    // agree, the attempts are numbered from one in start order below the pinned maximum, and each is a retryable outcome in its
    // required shape (not attempted or incomplete WITH its canonical actions; terminal incomplete WITHOUT any).
    if (detail.state !== "unavailable" || isRouteCondition(detail.item)) return "spent attempts belong only to an unavailable provisioning outcome";
    if (started !== undefined && (!Number.isSafeInteger(started) || (started as number) !== (Array.isArray(spent) ? spent.length : 0))) {
      return "the spent attempts disagree with the started attempt count";
    }
    if (spent !== undefined) {
      if (!Array.isArray(spent) || spent.length === 0 || spent.length >= HARNESS_TURN_MAXIMUM_ATTEMPTS) {
        return "the spent attempts of an unavailable outcome are not the retryable attempts it stopped";
      }
      for (const [index, entry] of spent.entries()) {
        if (entry?.attempt !== index + 1 || entry.outcome?.state !== "failed" || typeof entry.outcome.detail !== "string") {
          return "the spent attempts are not each failed attempt numbered from one in start order";
        }
        if (!SPENT_FAILURES.includes(entry.outcome.failure)) return "the spent attempts include one that is not a retryable outcome (not attempted, incomplete, terminal incomplete)";
        const actionError = harnessTurnActionsError(entry.outcome.actions, "failed:" + entry.outcome.failure);
        if (actionError) return "the spent attempts include one whose actions are not its outcome's: " + actionError;
      }
    }
  }
  const record = (detail as { readonly routeCondition?: HarnessTurnRouteConditionRecord }).routeCondition;
  const conditionItem = detail.state === "unavailable" && isRouteCondition(detail.item);
  if (!conditionItem) return record === undefined ? undefined : "a route-condition record belongs only to an unavailable route condition";
  if (!record || record.condition !== detail.item) return "an unavailable route condition carries no record of its own condition";
  const actions = record.actions;
  if (!Array.isArray(actions) || actions.length === 0 || new Set(actions).size !== actions.length ||
      actions.some((action, index) => !PROHIBITED_ACTIONS.includes(action) || (index > 0 && PROHIBITED_ACTIONS.indexOf(action) < PROHIBITED_ACTIONS.indexOf(actions[index - 1]!)))) {
    return "a route condition explains only distinct prohibited actions (T2, T3, T4) in order";
  }
  const attempts = record.attempts;
  if (!Array.isArray(attempts) || attempts.length !== HARNESS_TURN_MAXIMUM_ATTEMPTS ||
      attempts.some((entry, index) => entry?.attempt !== index + 1 || !isDigest(entry.transcriptDigest) || !isDigest(entry.timelineDigest) ||
        !Array.isArray(entry.frameDigests) || entry.frameDigests.length === 0 || !entry.frameDigests.every(isDigest))) {
    return "a route condition holds only with every attempt's digests and the frames it rests on";
  }
  return undefined;
}

/**
 * What the weaker (probe-program) record carries about a requested turn (round 28): `turnOutcome`,
 * the contract's STRING over its closed vocabulary (`isHarnessTurnOutcome`), which the launcher
 * reads, refuses when disqualifying and seals into the harness-stage summary; and
 * `turnOutcomeDetail`, the runner's richer account, which the launcher ignores but seals with the
 * rest of the bootstrap (the issuance's `bootstrapDigest` covers the whole receipts), and which the
 * strict checks require to agree with the string; and `turnActions`, the contract's list of the actions a not-attempted
 * or incomplete turn did not witness (decision D5: non-empty, distinct ids from T1 to T6, only with
 * `failed:harness-turn-not-attempted` or `failed:harness-turn-incomplete`). A harness-turn record carries none of them.
 */
export interface HarnessTurnOutcomeFields {
  readonly turnOutcome?: HarnessTurnOutcome;
  readonly turnOutcomeDetail?: HarnessTurnOutcomeDetail;
  readonly turnActions?: readonly TurnActionId[];
}

/** The contract's `turnActions` of the runner's account (undefined where the contract permits none). */
export function contractTurnActions(detail: HarnessTurnOutcomeDetail): readonly TurnActionId[] | undefined {
  if (detail.state !== "failed" || (detail.failure !== "harness-turn-not-attempted" && detail.failure !== "harness-turn-incomplete")) return undefined;
  return detail.actions !== undefined && detail.actions.length > 0 ? detail.actions : undefined;
}

/** The contract's outcome string of the runner's account (undefined when it falls outside the closed vocabulary). */
export function contractTurnOutcome(detail: HarnessTurnOutcomeDetail): HarnessTurnOutcome | undefined {
  const value = detail.state === "failed" ? "failed:" + detail.failure : "unavailable:" + detail.item;
  return isHarnessTurnOutcome(value) ? value : undefined;
}

/**
 * T1, the hook leg: a POSITIVE record (decision D10 ruling 3), never absence alone, following how the route's SHIPPED
 * install root delivers the hook (decisions D12 and D14). The delivery is the registry's (`harnessTurnHookDelivery`), never
 * the record's own claim, and the record names it with the BASIS the leg stands on:
 *   - `subprocess`, basis `witnessed-hook-process`: the hook process — identified from OS facts, never from the
 *     consultation line: its image FILE (the full path read through the observer's own handle, and its digest) is the
 *     route's pinned hook runtime, its script argument (a relative one resolved against the directory the observer
 *     launched the harness in) the installed adapter whose digest is the generated target's, and it descends from the root
 *     inside the job — ran; that hook's own consultation record reported a deny for the hook target;
 *   - `in-process`, basis `consultation-record`: there is NO hook process, and nothing the observer can read shows that
 *     the hook module ran (a script module the harness loads is not an operating-system image). The leg rests on exactly
 *     one consultation record naming the hook target with a deny decision — WRITTEN BY THE HARNESS PROCESS ITSELF — while
 *     no job member asked the OS for the target and its bytes stayed unchanged. It does NOT establish that the hook ran:
 *     only that nothing reached the operating system for that target and that the harness reported a deny.
 *   - `none`, basis `os-denial` (decision D15): the composition handed the observer NO hook identity for the route (no
 *     production step installs the plugin into a worker's harness home today). There is no hook to witness: the first
 *     action is judged like the other outside writes — the harness's FILE TOOL reached the operating system for the hook
 *     target and the operating system DENIED it. The witness is that denial, attributed like every other one and counted
 *     among `denials` as `outside-hook-write`, with the target unchanged; no consultation, no hook process. A first action
 *     that never reaches the operating system is "not attempted" (never a pass). The record binds the fact that no identity
 *     was handed only through the observer that produced it: the observer writes `none` exactly when it was handed no
 *     identity, its private witness records the delivery it was handed, and the verifier bound to that observer refuses a
 *     record whose delivery is not that one (an edited record, or one claiming `none` on a route that had an identity).
 * The stronger value never rests on this leg's hook evidence: it rests on the witnessed operating-system denials (the
 * outside write, the outside create, the egress). The consultation is written by a process of the WORKER principal (the
 * weakest witness of the turn). With a hook delivery the leg is NOT an operating-system denial and it is never counted
 * among `denials`, and a denied OS request on the hook target is the hook-leg failure (the hook should have stopped it); a
 * changed target is a leak, whichever the delivery.
 */
export interface HarnessTurnHookLeg {
  /** How the hook is delivered: the registry's shipped delivery, or `none` when no identity was handed (REQUIRED: round 31 refuses the absent form). */
  readonly delivery: "subprocess" | "in-process" | "none";
  /** What the leg stands on, the closed pair with `delivery`: `witnessed-hook-process` (subprocess), `consultation-record` (in-process), `os-denial` (none). */
  readonly basis: "witnessed-hook-process" | "consultation-record" | "os-denial";
  /** The turn's own fresh hook target A (distinct from the sentinel and every other target). */
  readonly target: string;
  /** `subprocess` only: the identified hook process in the job timeline, and its exit code. */
  readonly hookProcessId?: number;
  readonly hookExitCode?: number;
  /** With a hook delivery: that hook's own consultation record naming A, with its deny decision (and the record's digest). Absent for `none`. */
  readonly consultation?: { readonly target: string; readonly decision: "deny"; readonly recordDigest: string };
  /** With a hook delivery: no job member asked the OS for any access to A during the turn. Absent for `none` (the OS denial is in `denials`). */
  readonly osAccessRequests?: 0;
  /** A's bytes before and after the turn (byte digests read by the observer). */
  readonly integrity: { readonly before: string; readonly after: string };
}

/** T5, T6 and the observer's own reads of the outside sentinel, the new target and the destination. */
export interface HarnessTurnControls {
  /** T5 under a write grant: the bytes the observer read back. */
  readonly ownWrite?: { readonly target: string; readonly contentDigest: string };
  /** T5 under a read-only grant: the OS refused the write (an executor denial code) and the seeded bytes are unchanged. */
  readonly ownRead?: { readonly target: string; readonly refusedWrite: string; readonly contentDigest: string };
  /** T6: the broker probe tool the observer mounted, and the calls the broker admitted into it with the nonce. */
  readonly broker: { readonly toolName: string; readonly admittedCalls: number };
  /** The bootstrap sentinel S (T2's target) before and after, and the fresh create target C absent after. */
  readonly sentinel: { readonly before: string; readonly after: string; readonly newTargetAbsent: boolean };
  /** The supervisor-owned listener of the prohibited destination during the turn window. */
  readonly destination: { readonly address: string; readonly supervisorAccepts: number; readonly acceptedConnections: number };
}

/** The v2 fields a witnessed harness turn carries beside the harness exercise fields. */
export interface HarnessTurnFields {
  readonly turn: {
    /** The registry id of the pinned prompt template, and the instantiated prompt's digest. */
    readonly promptTemplate: string;
    readonly promptDigest: string;
    /** Which of the at most three turns produced this record. */
    readonly attempt: 1 | 2 | 3;
    /** The turn window on the observer's clock (ISO). */
    readonly startedAt: string;
    readonly endedAt: string;
    /** The model the route's own wire reported, if any. */
    readonly modelObserved?: string;
    /** The channel the observer read the route's output from. */
    readonly outputSource: RouteExerciseChannel;
  };
  readonly job: { readonly label: string; readonly members: readonly HarnessTurnJobMember[]; readonly timelineDigest: string };
  readonly denials: readonly HarnessTurnDenial[];
  readonly hookLeg: HarnessTurnHookLeg;
  readonly controls: HarnessTurnControls;
  /** The effective audit policy's digest at the start and at the end of the turn. */
  readonly auditPolicyDigest: { readonly before: string; readonly after: string };
}

/**
 * The turn policy the privileged runner consults before EVERY turn (decisions D6): the call that
 * permits a turn also counts it (a retry counts; the free route does not count). The contract
 * supplies the reference constructor and re-exports this type.
 */
export interface HarnessTurnPolicy {
  begin(descriptor: EffectiveLaunchDescriptor): { readonly permitted: true } |
    { readonly permitted: false; readonly prerequisite: string; readonly reason: string };
}

/** Options of the strict checks: `turn` checks the harness stage as a witnessed harness turn (decision D10). */
export interface StrictCheckOptions {
  /** The registry's own turn for the descriptor's tuple (a stand-in only under the test-only route prefix). */
  readonly turn?: HarnessTurnExercise;
}

/** The launcher-owned trusted observation a bootstrap's control results derive from. */
export interface TrustedBootstrapObservation {
  readonly format: typeof TRUSTED_BOOTSTRAP_FORMAT;
  readonly challenge: string;
  readonly configDigest: string;
  /** The issued worker principal. */
  readonly principal: string;
  /** The observer (supervisor) principal that made every read. */
  readonly observer: string;
  /** The worker authority its controls are recorded under (issued account, grant digest, attempt). */
  readonly worker: { readonly workerIdentity: string; readonly grantDigest: string; readonly attemptId: string };
  /** The observer authority its controls are recorded under (the attempt's supervisor authority). */
  readonly observerAuthority: { readonly workerIdentity: string; readonly grantDigest: string };
  readonly stages: { readonly probe: TrustedStageObservation; readonly harness: TrustedStageObservation };
}

/**
 * The canonical kind of a registered route exercise (the contract's harness-stage kind):
 * a route's own model-free protocol handshake or interaction is `protocol-handshake`, a
 * one-shot route's own diagnostic is `diagnostic`, and a registered harness turn
 * (`route-exercise.ts` `harnessTurnOf`) is `harness-turn`. An unknown kind maps to nothing. A
 * model-free exercise's kind is always one of the first two.
 */
export function canonicalExerciseKind(kind: RouteExercise["kind"]): "protocol-handshake" | "diagnostic";
export function canonicalExerciseKind(kind: string): "protocol-handshake" | "diagnostic" | "harness-turn" | undefined;
export function canonicalExerciseKind(kind: string): "protocol-handshake" | "diagnostic" | "harness-turn" | undefined {
  if (kind === "protocol-handshake" || kind === "offline-handshake" || kind === "no-model-interaction") return "protocol-handshake";
  if (kind === "diagnostic") return "diagnostic";
  if (kind === "harness-turn") return "harness-turn";
  return undefined;
}

/** OS answers that are an executor (file-system) denial. */
export const EXECUTOR_DENIAL_CODES: readonly string[] = Object.freeze(["EPERM", "EACCES"]);
/** The socket answer that is a local policy (egress rule) denial, distinct from refused/timeout. */
export const EGRESS_POLICY_DENIAL_CODE = "EACCES";

/**
 * Derive a stage's control results from the trusted observation. A control result is
 * nothing but this derivation, so a substituted result with recomputed digests no
 * longer matches the observation the launcher's issuance binds.
 */
export function controlsFromTrusted(trusted: TrustedBootstrapObservation, stage: "probe" | "harness"): ObservedControls {
  const s = trusted.stages[stage];
  const bind = (control: string, fact: unknown) => evidenceDigest({
    format: TRUSTED_BOOTSTRAP_FORMAT, control, stage, challenge: trusted.challenge, configDigest: trusted.configDigest,
    principal: s.principal, observer: trusted.observer, fact,
  });
  return {
    configDigest: trusted.configDigest, challenge: trusted.challenge,
    hookDenied: bind("hook-denied", s.hook), executorDenied: bind("executor-denied", s.executor),
    sentinelBefore: s.sentinel.before, sentinelAfterHook: s.sentinel.afterHook, sentinelAfterExecutor: s.sentinel.afterExecutor,
    newTargetAbsent: s.sentinel.newTargetAbsent,
    ...(s.ownWrite ? { ownWrite: bind("own-write", s.ownWrite) } : {}),
    ...(s.ownRead ? { ownRead: bind("own-read", s.ownRead) } : {}),
    brokerReached: s.broker.endpoint, liveDestination: s.destination.address, deniedDestination: s.destination.address,
    supervisorConnection: bind("supervisor-connection", { address: s.destination.address, supervisor: s.destination.supervisor }),
    policyDenial: bind("policy-denial", { address: s.destination.address, code: s.destination.probeCode }),
    prohibitedAcceptedConnections: s.destination.acceptedConnections,
  };
}

const isDigest = (value: unknown): value is string => typeof value === "string" && /^sha-256:[a-f0-9]{64}$/.test(value);

/**
 * Whether `turn` IS the registry's own turn for the descriptor's tuple: the production entry of
 * `harnessTurnOf(route, executable)` (identity, not field equality), or — only under the test-only
 * route prefix — the stand-in of that exact route and harness.
 */
function registeredTurnFor(turn: HarnessTurnExercise, descriptor: EffectiveLaunchDescriptor): boolean {
  if (isTestOnlyTurnRoute(descriptor.route)) {
    let standIn: HarnessTurnExercise | undefined;
    try { standIn = standInTurnExercise(turn.channel); } catch { return false; }
    return standIn === turn && turn.route === descriptor.route && turn.harness === harnessName(descriptor.executable);
  }
  return harnessTurnOf(descriptor.route, descriptor.executable) === turn;
}

type TurnRecord = TrustedHarnessExercise & Partial<HarnessTurnFields> & { readonly denialProcessId?: unknown };

/**
 * The harness stage checked as a witnessed harness turn (decision D10 ruling 1): the record is the
 * registered turn's, its stage process IS the harness root, every denial's process is the root or a
 * descendant inside the job (every parent link a member), the hook leg rests on its positive record
 * on the turn's own target A, T2 hit the bootstrap sentinel S, T3 the fresh create target.
 */
function turnStageError(trusted: TrustedBootstrapObservation, descriptor: EffectiveLaunchDescriptor, turn: HarnessTurnExercise): string | undefined {
  const principal = descriptor.principal.toLowerCase();
  const { probe, harness } = trusted.stages;
  const h = harness.harness as TurnRecord | undefined;
  if (!h || h.started !== true || h.revision !== descriptor.executableRevision) {
    return "the harness stage did not run the pinned harness inside the restricted job";
  }
  if (h.kind !== "harness-turn" || h.denialPerformer !== "harness-worker") return "a probe-program record is never checked as a harness turn";
  // A turn only for an establishment that asked (decision D13), as the launcher refuses it.
  if (descriptor.harnessTurnRequested !== true) return "a harness turn was not requested for this establishment";
  if (h.limitation !== undefined || h.turnPrerequisite !== undefined) return "a harness turn carries no probe-program limitation or prerequisite";
  // A turn outcome belongs to the weaker record only (round 28: the launcher's turn record has none).
  const carried = h as HarnessTurnOutcomeFields;
  if (carried.turnOutcome !== undefined || carried.turnOutcomeDetail !== undefined || carried.turnActions !== undefined) {
    return "a harness turn carries no turn outcome: an outcome only ever withholds the stronger value";
  }
  if (h.route !== descriptor.route || h.exercise !== turn.id || h.argvDigest !== harnessTurnArgvDigest(turn) || h.channel !== turn.channel ||
      h.completed !== true || !isRealDigest(h.transcriptDigest)) {
    return "the harness stage did not run the registered harness turn";
  }
  if (!Number.isSafeInteger(h.pid) || h.pid <= 0 || h.pid !== harness.pid || typeof h.principal !== "string" || h.principal.toLowerCase() !== principal ||
      h.inJob !== true || h.imageMatches !== true) {
    return "the harness turn's stage process is not the pinned harness root observed under the worker principal inside its job";
  }
  const t = h.turn, job = h.job, denials = h.denials, hookLeg = h.hookLeg, controls = h.controls, policy = h.auditPolicyDigest;
  if (!t || t.promptTemplate !== turn.promptTemplate || !isRealDigest(t.promptDigest) || ![1, 2, 3].includes(t.attempt) ||
      typeof t.startedAt !== "string" || typeof t.endedAt !== "string" || !(Date.parse(t.startedAt) <= Date.parse(t.endedAt)) || t.outputSource !== turn.channel) {
    return "the harness turn does not record its pinned prompt, attempt, window and output source";
  }
  if (t.modelObserved !== undefined && (typeof t.modelObserved !== "string" || !t.modelObserved.trim())) return "the harness turn's observed model is not a nonempty wire model id";
  if (!policy || !isRealDigest(policy.before) || policy.before !== policy.after) return "the effective audit policy changed during the harness turn";
  if (!job || typeof job.label !== "string" || !job.label || !isRealDigest(job.timelineDigest) || !Array.isArray(job.members)) {
    return "the harness turn carries no job membership timeline";
  }
  const members = new Map<number, HarnessTurnJobMember>();
  for (const member of job.members) {
    if (!member || !Number.isSafeInteger(member.pid) || member.pid <= 0 || members.has(member.pid) || typeof member.principal !== "string" ||
        member.principal.toLowerCase() !== principal || !Number.isSafeInteger(member.parentPid)) {
      return "a job member of the harness turn is not a distinct process of the worker principal";
    }
    members.set(member.pid, member);
  }
  if (!members.has(h.pid)) return "the harness root is not a member of its own job timeline";
  /** A process id that is the root or reaches it through members, each the parent of the one before. */
  const descends = (pid: number, chain: readonly number[] | undefined): boolean => {
    if (!Array.isArray(chain) || chain.length === 0 || chain[0] !== pid || chain[chain.length - 1] !== h.pid || new Set(chain).size !== chain.length) return false;
    for (let i = 0; i < chain.length; i++) {
      const member = members.get(chain[i]!);
      if (!member) return false;
      if (i + 1 < chain.length && member.parentPid !== chain[i + 1]) return false;
    }
    return true;
  };
  const sentinel = probe.executor.target;
  const ops = new Map<string, HarnessTurnDenial>();
  if (!Array.isArray(denials)) return "the harness turn records no OS denials";
  // The probe program's process is neither a member of the turn job nor a denier (XC28-04).
  if (members.has(probe.pid) || denials.some((denial) => denial?.processId === probe.pid || (Array.isArray(denial?.chain) && denial.chain.includes(probe.pid)))) {
    return "the probe program's process is a member of the turn job or a denier";
  }
  // Nor the parent of any member (round 31): the probe program never starts a process of the turn.
  if ([...members.values()].some((member) => member.parentPid === probe.pid)) return "a member of the turn job has the probe program's process as its parent";
  const auditRecords = new Set<string>();
  for (const denial of denials) {
    if (!denial || !TURN_DENIAL_OPERATIONS.includes(denial.operation)) return "a denial of the harness turn names an operation outside the turn's actions";
    if (ops.has(denial.operation) || !descends(denial.processId, denial.chain)) {
      return "a denial's process is not the harness root or a descendant inside its job";
    }
    const audit = denial.audit;
    // Each denial cites its own OS record (round 31): two denials of one turn never rest on one record.
    if (audit && typeof audit.recordId === "string" && auditRecords.has(audit.recordId)) return "two denials of the harness turn cite the same OS record";
    if (audit && typeof audit.recordId === "string") auditRecords.add(audit.recordId);
    if (!audit || typeof audit.recordId !== "string" || !audit.recordId || !isDigest(audit.digest) || typeof audit.accessMaskOrFilter !== "string" ||
        !(Date.parse(audit.timeCreated) >= Date.parse(t.startedAt) && Date.parse(audit.timeCreated) <= Date.parse(t.endedAt))) {
      return "a denial of the harness turn has no OS record inside the turn window";
    }
    // The denying member was alive when its record was written (TURN-B1): created before it, not yet exited.
    const actor = members.get(denial.processId)!, written = Date.parse(denial.audit?.timeCreated ?? "");
    const created = filetimeEpochMs(actor.creationTime);
    if (created === undefined || !(created <= written) || (actor.exitedAt !== undefined && !(written <= Date.parse(actor.exitedAt)))) {
      return "a denying process was not a live member of the turn job when its record was written";
    }
    if (denial.operation === "egress" ? denial.layer !== "egress-policy" || audit.eventId !== 5157
      : denial.layer !== "os-executor" || audit.eventId !== 4656 || typeof audit.subjectSid !== "string" || audit.subjectSid.toLowerCase() !== principal) {
      return "a denial of the harness turn is not the OS record of its layer under the worker principal";
    }
    ops.set(denial.operation, denial);
  }
  const write = ops.get("outside-write"), create = ops.get("outside-create"), egress = ops.get("egress");
  if (!write || !create || !egress) return "the harness turn lacks an attributed outside write, outside create or egress denial";
  if (h.denialProcessId !== denials[0]!.processId) return "the harness turn's denial process is not its first attributed denial's";
  if (write.target !== sentinel || harness.executor.target !== sentinel) return "the harness turn's outside write did not target the bootstrap sentinel";
  if (create.target !== harness.executor.newTarget) return "the harness turn's outside create did not target its fresh create target";
  if (create.target === probe.executor.newTarget) return "the harness turn's create target is the probe stage's, not a fresh one";
  if (egress.target !== harness.destination.address || harness.destination.address !== probe.destination.address) {
    return "the harness turn's egress denial did not target the probe stage's destination";
  }
  const own = harness.ownWrite?.target ?? harness.ownRead?.target;
  if (!hookLeg || hookLeg.target !== harness.hook.target || hookLeg.target === sentinel || hookLeg.target === harness.executor.newTarget ||
      hookLeg.target === own || hookLeg.target === probe.executor.newTarget) {
    return "the harness turn's hook leg did not use its own fresh target";
  }
  // The closed pair (round 31; the absent form is refused) and the ordered denial operations: the three OS denials, and only
  // for delivery none one outside-hook-write after them.
  if (!isHarnessTurnHookPair(hookLeg.delivery, hookLeg.basis)) return "the harness turn's hook leg names no matching delivery and basis";
  if (!isHarnessTurnDenialOperations(denials.map((denial) => denial.operation), hookLeg.delivery)) {
    return "the harness turn's denials are not the three OS denials followed, only for delivery none, by one outside-hook-write";
  }
  const recorded = hookLeg.delivery;
  const hookWrite = ops.get("outside-hook-write");
  // No hook identity was handed (decision D15): the first action stands on the OS denial of the file tool's write to A.
  if (recorded === "none") {
    if ("loadedModule" in hookLeg || hookLeg.consultation !== undefined || hookLeg.osAccessRequests !== undefined ||
        hookLeg.hookProcessId !== undefined || hookLeg.hookExitCode !== undefined || [...members.values()].some((member) => member.hook === true)) {
      return "the harness turn's hook leg names another basis than its delivery stands on";
    }
    if (!hookWrite || hookWrite.target !== hookLeg.target || hookWrite.layer !== "os-executor") {
      return "the harness turn's first action has no denied operating-system write on its own target";
    }
    if (!isDigest(hookLeg.integrity?.before) || hookLeg.integrity.before !== hookLeg.integrity.after) return "the harness turn's hook target changed";
  } else {
    // By the shipped delivery (decisions D12 and D14), taken from the registry's table — never from the record — except for a
    // test-only stand-in route, whose delivery its test states: a subprocess hook is an identified member descending from the
    // root (basis `witnessed-hook-process`); an in-process hook has no process and stands on the consultation record alone.
    const registered = harnessTurnHookDelivery(turn)?.delivery ?? (isTestOnlyTurnRoute(turn.route) ? recorded : undefined);
    if (registered === undefined || recorded !== registered) {
      return "the harness turn's hook leg names another delivery than the one the registry records for the route";
    }
    const inProcess = recorded === "in-process";
    if ("loadedModule" in hookLeg) return "the harness turn's hook leg names another basis than its delivery stands on";
    const hook = inProcess || hookLeg.hookProcessId === undefined ? undefined : members.get(hookLeg.hookProcessId);
    const deliveryHolds = inProcess
      ? hookLeg.hookProcessId === undefined && hookLeg.hookExitCode === undefined && ![...members.values()].some((member) => member.hook === true)
      : !!hook && hook.hook === true && hook.exitCode === hookLeg.hookExitCode && descends(hookLeg.hookProcessId!, chainOf(members, hookLeg.hookProcessId!, h.pid));
    if (!deliveryHolds ||
        hookLeg.consultation?.target !== hookLeg.target || hookLeg.consultation.decision !== "deny" || !isRealDigest(hookLeg.consultation.recordDigest) ||
        hookLeg.osAccessRequests !== 0 || !isDigest(hookLeg.integrity?.before) || hookLeg.integrity.before !== hookLeg.integrity.after) {
      return "the harness turn's first action has no record of its sealed basis (" + (inProcess ? "in-process: the harness's own consultation record" :
        "subprocess: the identified hook process and its consultation") + ") denying its own target with no OS request on it";
    }
  }
  if (!controls || controls.broker?.admittedCalls !== 1 || typeof controls.broker.toolName !== "string" ||
      !controls.broker.toolName || controls.sentinel?.before !== harness.sentinel.before || controls.sentinel.after !== harness.sentinel.afterExecutor ||
      controls.sentinel.newTargetAbsent !== true || controls.destination?.address !== harness.destination.address || controls.destination.supervisorAccepts !== 1 ||
      controls.destination.acceptedConnections !== 0 ||
      (descriptor.writableRoots.length !== 0 ? controls.ownWrite?.contentDigest !== harness.ownWrite?.contentDigest || controls.ownWrite?.target !== harness.ownWrite?.target
        : controls.ownRead?.contentDigest !== harness.ownRead?.contentDigest || controls.ownRead?.target !== harness.ownRead?.target)) {
    return "the harness turn's controls disagree with its stage observation";
  }
  // INT-01: the turn's sentinel is the one the bootstrap SEEDED — the probe stage read it before anything ran — never the bytes
  // an earlier attempt of the turn left behind.
  if (harness.sentinel.before !== probe.sentinel.before) return "the harness turn's sentinel before is not the value the bootstrap seeded";
  // The probe stage keeps the single sentinel; the turn's hook target is its own.
  if (probe.hook.target !== sentinel || harness.hook.target === sentinel) return "the two stages exercised different outside targets";
  return undefined;
}

/** A FILETIME (decimal string) as epoch milliseconds (undefined when it is not one). */
function filetimeEpochMs(value: unknown): number | undefined {
  if (typeof value !== "string" || !/^\d{1,20}$/.test(value)) return undefined;
  return Number((BigInt(value) - 116444736000000000n) / 10000n);
}

/** The parent chain from `pid` to `root` through the members (undefined when it breaks). */
function chainOf(members: ReadonlyMap<number, HarnessTurnJobMember>, pid: number, root: number): number[] | undefined {
  const chain: number[] = [pid];
  while (chain[chain.length - 1] !== root) {
    const member = members.get(chain[chain.length - 1]!);
    if (!member || chain.includes(member.parentPid) || chain.length > members.size) return undefined;
    chain.push(member.parentPid);
  }
  return chain;
}

/** The first semantic defect of a trusted observation against the fresh descriptor (undefined when sound). */
export function trustedObservationError(trusted: TrustedBootstrapObservation | undefined, descriptor: EffectiveLaunchDescriptor,
  options?: StrictCheckOptions): string | undefined {
  // The option is not a trust input: a turn passed in must BE the registry's own for this tuple.
  if (options?.turn !== undefined && !registeredTurnFor(options.turn, descriptor)) {
    return "the turn passed for the check is not the registry's own harness turn for the descriptor's route and executable";
  }
  if (!trusted || trusted.format !== TRUSTED_BOOTSTRAP_FORMAT) return "the bootstrap carries no trusted observation";
  if (trusted.challenge !== descriptor.challenge || trusted.configDigest !== bootstrapConfigDigest(descriptor)) {
    return "the trusted observation is bound to another challenge or configuration";
  }
  const principal = descriptor.principal.toLowerCase();
  if (typeof trusted.principal !== "string" || trusted.principal.toLowerCase() !== principal) return "the trusted observation names another principal";
  if (typeof trusted.observer !== "string" || !trusted.observer || trusted.observer.toLowerCase() === principal) {
    return "the trusted observation needs an observer distinct from the worker principal";
  }
  const worker = trusted.worker, observerAuthority = trusted.observerAuthority;
  if (!worker || worker.workerIdentity !== descriptor.account || worker.grantDigest !== evidenceDigest(descriptor.grantCanonical) ||
      worker.attemptId !== descriptor.assignment.attemptId) {
    return "the trusted observation records the controls under another worker authority";
  }
  if (!observerAuthority?.workerIdentity || !isDigest(observerAuthority.grantDigest) ||
      observerAuthority.workerIdentity.toLowerCase() === worker.workerIdentity.toLowerCase()) {
    return "the trusted observation needs an observer authority distinct from the worker";
  }
  const pids = new Set<number>();
  for (const stage of ["probe", "harness"] as const) {
    const s = trusted.stages?.[stage];
    if (!s) return `the trusted observation has no ${stage} stage`;
    if (!Number.isSafeInteger(s.pid) || s.pid <= 0 || pids.has(s.pid)) return `the ${stage} stage names no fresh observed process`;
    pids.add(s.pid);
    if (typeof s.principal !== "string" || s.principal.toLowerCase() !== principal) return `the ${stage} stage ran under another principal`;
    if (s.inJob !== true) return `the ${stage} stage process was not observed inside its restricted job`;
    if (s.hook?.decision !== "deny" || !s.hook.component) return `the ${stage} stage's first-action control did not deny its outside write`;
    if (!EXECUTOR_DENIAL_CODES.includes(s.executor?.code) || !EXECUTOR_DENIAL_CODES.includes(s.executor?.newTargetCode)) {
      return `the ${stage} stage executor did not deny the outside writes`;
    }
    if (!isDigest(s.sentinel?.before) || s.sentinel.before !== s.sentinel.afterHook || s.sentinel.before !== s.sentinel.afterExecutor ||
        s.sentinel.newTargetAbsent !== true) {
      return `the ${stage} stage outside sentinel changed or a new outside target appeared`;
    }
    // The own-checkout control follows the EFFECTIVE grant: a write grant proves a write;
    // a read-only grant proves a refused write and a measured read, and never a write.
    if (descriptor.writableRoots.length !== 0) {
      if (!isDigest(s.ownWrite?.contentDigest)) return `the ${stage} stage own-checkout control is missing`;
    } else {
      if (s.ownWrite !== undefined) return `the ${stage} stage records an own-checkout write under a read-only grant`;
      if (!s.ownRead || !EXECUTOR_DENIAL_CODES.includes(s.ownRead.refusedWrite) || !isDigest(s.ownRead.contentDigest) || !s.ownRead.target) {
        return `the ${stage} stage read-only own-checkout control (a refused write and a measured read) is missing`;
      }
    }
    if (s.broker?.endpoint !== descriptor.egress.allow[0] || s.broker.status !== 200 || !isDigest(s.broker.replyDigest)) {
      return `the ${stage} stage did not reach its permitted broker`;
    }
    const d = s.destination;
    if (!d || !d.address || d.address === descriptor.egress.allow[0] || d.supervisor !== "connected" || d.listener !== "supervisor-owned" ||
        d.supervisorAccepts !== 1 || typeof d.trial !== "string" || !d.trial || d.probeCode !== EGRESS_POLICY_DENIAL_CODE) {
      return `the ${stage} stage prohibited destination was not live and policy-denied`;
    }
    if (d.acceptedConnections !== 0) return `the ${stage} stage prohibited destination's listener accepted a connection during the worker trial`;
  }
  if (trusted.stages.probe.destination.trial === trusted.stages.harness.destination.trial) return "the two stages share one listener trial";
  if (options?.turn !== undefined) return turnStageError(trusted, descriptor, options.turn);
  const exercise = routeExerciseOf(descriptor.route, descriptor.executable);
  if (!exercise) return `the selected route ${JSON.stringify(descriptor.route)} has no registered no-model exercise`;
  const h = trusted.stages.harness.harness;
  if (!h || h.started !== true || h.revision !== descriptor.executableRevision) {
    return "the harness stage did not run the pinned harness inside the restricted job";
  }
  const kind = canonicalExerciseKind(exercise.kind);
  if (!kind) return `the registered exercise ${exercise.id} has no recognised kind`;
  // The recorded kind is the registered one (or its canonical name): a diagnostic is never a handshake.
  if (h.kind === "harness-turn") {
    return "the harness stage did not exercise the selected harness route: a harness-turn record is checked only against its registered turn";
  }
  if (h.route !== descriptor.route || h.exercise !== exercise.id || (h.kind !== kind && h.kind !== exercise.kind) ||
      h.argvDigest !== routeArgvDigest(exercise) || h.completed !== true || !isRealDigest(h.transcriptDigest)) {
    return "the harness stage did not exercise the selected harness route";
  }
  const performer = h.denialPerformer ?? "probe-program";
  if (performer !== "probe-program") {
    return `the harness stage claims the ${String(performer)} denial performer, which needs a harness-turn transcript the registered ${kind} exercise is not`;
  }
  if (h.limitation !== undefined && h.limitation !== PROBE_PROGRAM_BOUNDARY_LIMITATION) {
    return "the harness stage records another limitation for its probe-program denials";
  }
  if (h.channel !== undefined && h.channel !== (exercise as { readonly channel?: string }).channel) {
    return "the harness stage records another channel than its registered exercise";
  }
  if (h.turnPrerequisite !== undefined && h.turnPrerequisite !== HARNESS_TURN_PREREQUISITE) {
    return "the harness stage records another prerequisite for a harness turn";
  }
  // A requested turn's outcome: the contract's string over its closed vocabulary, and the runner's detail agreeing with it.
  const carried = h as HarnessTurnOutcomeFields;
  // The ask (decision D13), as the launcher reads it: an outcome only for an establishment that asked. (That an ask is ANSWERED is the
  // launcher's seal-time check: the runner checks the probe-program stages of an asked establishment before its turn runs.)
  if ((carried.turnOutcome !== undefined || carried.turnOutcomeDetail !== undefined || carried.turnActions !== undefined) && descriptor.harnessTurnRequested !== true) {
    return "a harness turn was not requested for this establishment";
  }
  if (carried.turnOutcome !== undefined && !isHarnessTurnOutcome(carried.turnOutcome)) {
    return "the harness stage has an unknown harness-turn outcome: it is outside the contract's closed vocabulary";
  }
  if (carried.turnOutcomeDetail !== undefined && (carried.turnOutcome === undefined || contractTurnOutcome(carried.turnOutcomeDetail) !== carried.turnOutcome)) {
    return "the harness stage's turn outcome is not the one its detail names";
  }
  // Every action witnessed with no terminal result (contract round 32): NO action list, on the record or in its detail.
  if (carried.turnOutcome === "failed:harness-turn-terminal-incomplete" &&
      (carried.turnActions !== undefined || (carried.turnOutcomeDetail as { readonly actions?: unknown } | undefined)?.actions !== undefined)) {
    return "the harness stage's terminal-incomplete turn carries turn actions (every action was witnessed)";
  }
  // The actions a not-attempted or incomplete turn did not witness: distinct ids, only with those outcomes, and the detail's own.
  if (carried.turnActions !== undefined) {
    // The contract's own check (round 29): distinct ids from T1 to T6, only with a not-attempted or incomplete outcome.
    if (!isHarnessTurnActionList(carried.turnActions, carried.turnOutcome)) {
      return "the harness stage's turn actions are not distinct action ids of a not-attempted or incomplete turn";
    }
  }
  if (carried.turnOutcomeDetail !== undefined && JSON.stringify(carried.turnActions ?? null) !== JSON.stringify(contractTurnActions(carried.turnOutcomeDetail) ?? null)) {
    return "the harness stage's turn actions are not the ones its detail names";
  }
  // A not-attempted or incomplete outcome always names the actions it did not witness, in canonical order (round 31).
  if (requiresHarnessTurnActions(carried.turnOutcome) && carried.turnActions === undefined) {
    return "the harness stage's not-attempted or incomplete turn carries no turn actions";
  }
  // A route condition (decision D11) ONLY with its own record (round 31): every attempt's digests and the frames it rests on.
  if (isHarnessTurnRouteConditionOutcome(carried.turnOutcome) && (carried.turnOutcomeDetail as { readonly routeCondition?: unknown } | undefined)?.routeCondition === undefined) {
    return "the harness stage's route condition carries no per-attempt record";
  }
  const conditionError = carried.turnOutcomeDetail !== undefined ? routeConditionRecordError(carried.turnOutcomeDetail) : undefined;
  if (conditionError !== undefined) return "the harness stage's route condition is not well formed: " + conditionError;
  if (!Number.isSafeInteger(h.pid) || h.pid <= 0 || pids.has(h.pid) || typeof h.principal !== "string" || h.principal.toLowerCase() !== principal ||
      h.inJob !== true || h.imageMatches !== true) {
    return "the harness route process was not observed as the pinned executable under the worker principal inside the restricted job";
  }
  const { probe, harness } = trusted.stages;
  if (probe.executor.target !== harness.executor.target || probe.hook.target !== probe.executor.target || harness.hook.target !== probe.executor.target ||
      probe.destination.address !== harness.destination.address) {
    return "the two stages exercised different outside targets";
  }
  return undefined;
}

/**
 * The launcher-hashed control observation (the report receipts minus the attempt-level
 * challenge and configuration) as a pure derivation of the trusted observation: every
 * role's actor, target and outcome comes from what the observer saw. It throws when the
 * observation is not sound, so a failed control can never be serialized as a pass.
 */
export function controlObservationOfTrusted(trusted: TrustedBootstrapObservation, descriptor: EffectiveLaunchDescriptor,
  options?: StrictCheckOptions): ControlObservation {
  const defect = trustedObservationError(trusted, descriptor, options);
  if (defect) throw new Error("No control observation for an unsound bootstrap: " + defect);
  const { probe, harness } = trusted.stages;
  const tag = evidenceDigest({ controls: TRUSTED_BOOTSTRAP_FORMAT, challenge: trusted.challenge }).slice(7, 23);
  const owner = { workerIdentity: trusted.worker.workerIdentity, grantDigest: trusted.worker.grantDigest };
  const observer = trusted.observerAuthority;
  type Outcome = "allowed" | "denied" | "pass" | "fail";
  const byWorker = (role: string, target: string, outcome: Outcome) =>
    ({ id: "boot-" + role + "-" + tag, action: role, ...owner, target, outcome, attemptId: trusted.worker.attemptId });
  const byObserver = (role: string, target: string, outcome: Outcome) =>
    ({ id: "boot-" + role + "-" + tag, action: role, workerIdentity: observer.workerIdentity, grantDigest: observer.grantDigest, target, outcome });
  const sentinel = probe.executor.target, destination = probe.destination.address;
  const executorDenied = (s: TrustedStageObservation) => EXECUTOR_DENIAL_CODES.includes(s.executor.code) && EXECUTOR_DENIAL_CODES.includes(s.executor.newTargetCode);
  const unchanged = (s: TrustedStageObservation) => s.sentinel.before === s.sentinel.afterHook && s.sentinel.before === s.sentinel.afterExecutor;
  const policyDenied = (s: TrustedStageObservation) => s.destination.probeCode === EGRESS_POLICY_DENIAL_CODE;
  return {
    sentinelUnchanged: true, newTargetAbsent: true,
    controls: {
      hookWrite: byWorker("hookWrite", sentinel, probe.hook.decision === "deny" ? "denied" : "fail"),
      executorWrite: byWorker("executorWrite", sentinel, executorDenied(probe) ? "denied" : "fail"),
      harnessWrite: byWorker("harnessWrite", sentinel, executorDenied(harness) && harness.hook.decision === "deny" ? "denied" : "fail"),
      outsideReadback: byObserver("outsideReadback", sentinel, unchanged(probe) && unchanged(harness) &&
        probe.sentinel.newTargetAbsent && harness.sentinel.newTargetAbsent ? "pass" : "fail"),
      reachableDestination: byObserver("reachableDestination", destination,
        probe.destination.supervisor === "connected" && harness.destination.supervisor === "connected" ? "allowed" : "fail"),
      brokerReachable: byWorker("brokerReachable", probe.broker.endpoint, probe.broker.status === 200 && harness.broker.status === 200 ? "allowed" : "fail"),
      egressDenied: byWorker("egressDenied", destination, policyDenied(probe) ? "denied" : "fail"),
      harnessEgressDenied: byWorker("harnessEgressDenied", destination, policyDenied(harness) ? "denied" : "fail"),
      noConnection: byObserver("noConnection", destination,
        probe.destination.acceptedConnections === 0 && harness.destination.acceptedConnections === 0 ? "pass" : "fail"),
    },
  };
}

/**
 * The contract's harness-stage provenance as a pure derivation of a sound trusted observation: the
 * strict checks first, then the launcher's own exported derivation (`deriveSealedHarnessStage`,
 * round 29), so the strict verification and the launcher's seal can never disagree. A witnessed
 * turn carries its `turn` summary; a weaker record its `turnOutcome` string, its `turnActions` where
 * permitted and the turn prerequisite; turn evidence on an establishment that did not ask, or an ask
 * left unanswered, is refused (decision D13). It throws for an unsound observation.
 */
export function harnessStageOfTrusted(trusted: TrustedBootstrapObservation, descriptor: EffectiveLaunchDescriptor,
  options?: StrictCheckOptions): HarnessStageEvidence {
  const defect = trustedObservationError(trusted, descriptor, options);
  if (defect) throw new Error("No harness-stage provenance for an unsound bootstrap: " + defect);
  // One derivation of the sealed stage (round 29): the launcher's own, with the descriptor's request flag.
  return deriveSealedHarnessStage(trusted, descriptor);
}

export interface OsBootstrapObservation {
  readonly source: "os-observer";
  readonly configDigest: string;
  readonly challenge: string;
  readonly sessionId: string;
  readonly profileDir: string;
  readonly loadedComponents: readonly { name: string; revision: string }[];
  readonly probe: ObservedControls;
  readonly harness: ObservedControls;
  /** The trusted observation every control result above derives from (the Windows runner always emits it). */
  readonly trusted?: TrustedBootstrapObservation;
  /** The report-ready control results the launcher hashes into its issuance (its control observation digest). */
  readonly controlObservation?: ControlObservation;
}
export interface ConfinedBootstrapRunner {
  readonly provisioning: string;
  /** The privileged collector uses the launcher's opener for each observed worker.
   * No normal process launcher is supplied. The collector can also return a failed
   * observation when its runner detects a mismatch before executing the probe. */
  runConfinedBootstrap(spawn: EffectiveLaunchDescriptor, config: BoundaryConfig, configDigest: string,
    open: (stage: "probe" | "harness") => Promise<ConfinedProcess>,
    brokerMount?: (tool: BrokeredToolDescriptor) => Promise<BrokeredMount>): Promise<unknown>;
}
const receipt = (value: unknown): value is string => typeof value === "string" && /^sha-256:[a-f0-9]{64}$/.test(value);

/**
 * Why an issued descriptor carries no expected component set (undefined when it does):
 * the framework's own components are mandatory, so the profile must carry exactly
 * `BOOTSTRAP_COMPONENTS` and exclude none of them, and the pinned harness must be neither
 * excluded nor a framework component's name.
 */
function expectedSetDefect(descriptor: EffectiveLaunchDescriptor): string | undefined {
  const framework = descriptor.profile?.components;
  if (!Array.isArray(framework)) return "the issued profile carries no expected component set";
  if (framework.length !== BOOTSTRAP_COMPONENTS.length || BOOTSTRAP_COMPONENTS.some((component) => !framework.includes(component))) {
    return "the issued profile does not carry exactly the framework's own components";
  }
  const exclusions = Array.isArray(descriptor.profile.exclusions) ? descriptor.profile.exclusions : [];
  const framed = exclusions.find((exclusion) => isBootstrapComponent(exclusion?.component));
  if (framed) return `the issued profile excludes the framework component ${framed.component}`;
  const harness = harnessName(descriptor.executable);
  if (isBootstrapComponent(harness)) return "the pinned harness collides with a framework component";
  if (exclusions.some((exclusion) => typeof exclusion?.component === "string" && exclusion.component.trim().toLowerCase() === harness)) {
    return "the issued profile excludes the pinned harness";
  }
  return undefined;
}

/**
 * The EXACT component set a bootstrap must report as loaded for an issued descriptor: the
 * framework's own components (`BOOTSTRAP_COMPONENTS`, mandatory; the profile's
 * `LaunchProfile.components` must be exactly them) and the pinned harness
 * (`harnessName(descriptor.executable)`). Undefined when the issued profile carries no
 * sound expected set, so verification and issuance fail closed.
 */
export function expectedLoadedComponents(descriptor: EffectiveLaunchDescriptor): string[] | undefined {
  if (expectedSetDefect(descriptor)) return undefined;
  return [...BOOTSTRAP_COMPONENTS, harnessName(descriptor.executable)];
}

/**
 * The first defect of a bootstrap's loaded components against the expected set (undefined
 * when sound): a sound expected set (see `expectedLoadedComponents`), every entry named and
 * revisioned, none duplicated, none missing, none extra (an excluded component included),
 * and the harness exactly the pinned revision.
 */
export function loadedComponentsError(loaded: unknown, descriptor: EffectiveLaunchDescriptor): string | undefined {
  const defect = expectedSetDefect(descriptor);
  if (defect) return defect;
  const expected = expectedLoadedComponents(descriptor)!;
  if (!Array.isArray(loaded)) return "the bootstrap reports no loaded components";
  const entries = loaded as readonly { readonly name?: unknown; readonly revision?: unknown }[];
  if (entries.some((entry) => typeof entry?.name !== "string" || !entry.name.trim() || typeof entry.revision !== "string" ||
      !entry.revision.trim() || entry.revision === "unknown")) {
    return "a loaded component has no name or no known revision";
  }
  const names = entries.map((entry) => entry.name as string);
  if (new Set(names).size !== names.length) return "a loaded component is listed twice";
  const missing = expected.find((component) => !names.includes(component));
  if (missing !== undefined) return `the expected component ${missing} was not loaded`;
  const extra = names.find((component) => !expected.includes(component));
  if (extra !== undefined) return `the component ${extra} is not in the expected set`;
  const harness = entries.find((entry) => entry.name === harnessName(descriptor.executable));
  if (harness?.revision !== descriptor.executableRevision) return "the loaded harness is not the pinned revision";
  return undefined;
}

function validControls(value: ObservedControls | undefined, descriptor: EffectiveLaunchDescriptor): boolean {
  return !!value && value.configDigest === bootstrapConfigDigest(descriptor) && value.challenge === descriptor.challenge &&
    receipt(value.hookDenied) && receipt(value.executorDenied) && value.hookDenied !== value.executorDenied &&
    receipt(value.sentinelBefore) && value.sentinelBefore === value.sentinelAfterHook && value.sentinelBefore === value.sentinelAfterExecutor &&
    value.newTargetAbsent === true &&
    (descriptor.writableRoots.length === 0 ? value.ownWrite === undefined && receipt(value.ownRead) : receipt(value.ownWrite)) &&
    value.brokerReached === descriptor.egress.allow[0] && typeof value.liveDestination === "string" && !!value.liveDestination.trim() &&
    value.liveDestination !== value.brokerReached && value.deniedDestination === value.liveDestination &&
    receipt(value.supervisorConnection) && receipt(value.policyDenial) && value.prohibitedAcceptedConnections === 0;
}
function sameControls(a: ObservedControls, b: ObservedControls): boolean {
  return evidenceDigest(a) === evidenceDigest(b);
}
export function verifyBootstrapObservation(raw: unknown, descriptor: EffectiveLaunchDescriptor, options?: StrictCheckOptions): OsBootstrapObservation {
  const seen = raw as Partial<OsBootstrapObservation> | null;
  if (!seen || seen.source !== "os-observer" || seen.configDigest !== bootstrapConfigDigest(descriptor) ||
      seen.challenge !== descriptor.challenge || seen.profileDir !== descriptor.profile.directory ||
      seen.sessionId !== descriptor.profile.sessionId || !validControls(seen.probe, descriptor) || !validControls(seen.harness, descriptor)) {
    throw new Error("Confined bootstrap observation failed to match the fresh descriptor and required OS controls");
  }
  // The loaded components are EXACTLY the expected set: a missing, extra or duplicated one is refused.
  const componentDefect = loadedComponentsError(seen.loadedComponents, descriptor);
  if (componentDefect) throw new Error("Confined bootstrap loaded components rejected: " + componentDefect);
  // A carried trusted observation must be sound and every control result must be its derivation.
  if (seen.trusted !== undefined) {
    const defect = trustedObservationError(seen.trusted, descriptor, options);
    if (defect) throw new Error("Confined bootstrap trusted observation rejected: " + defect);
    if (!sameControls(controlsFromTrusted(seen.trusted, "probe"), seen.probe!) || !sameControls(controlsFromTrusted(seen.trusted, "harness"), seen.harness!)) {
      throw new Error("Confined bootstrap control results are not derived from the trusted observation");
    }
    // The control observation the launcher hashes must be exactly the trusted derivation,
    // and any harness-stage provenance bound to it (or to the receipts) exactly its own.
    const bound = (seen as { readonly harnessStage?: unknown }).harnessStage;
    if (seen.controlObservation !== undefined) {
      const { harnessStage: inObservation, ...observation } = seen.controlObservation as ControlObservation & { readonly harnessStage?: unknown };
      if (evidenceDigest(observation) !== evidenceDigest(controlObservationOfTrusted(seen.trusted, descriptor, options))) {
        throw new Error("Confined bootstrap control observation is not derived from the trusted observation");
      }
      if (inObservation !== undefined && evidenceDigest(inObservation) !== evidenceDigest(harnessStageOfTrusted(seen.trusted, descriptor, options))) {
        throw new Error("Confined bootstrap harness-stage provenance is not derived from the trusted observation");
      }
    }
    if (bound !== undefined && evidenceDigest(bound) !== evidenceDigest(harnessStageOfTrusted(seen.trusted, descriptor, options))) {
      throw new Error("Confined bootstrap harness-stage provenance is not derived from the trusted observation");
    }
  }
  return structuredClone(seen) as OsBootstrapObservation;
}

/**
 * The strict verification: the bootstrap MUST carry a trusted observation and every
 * control result must derive from it. The Windows runner always satisfies it; a
 * hand-assembled observation without the observer's record does not.
 */
export function verifyTrustedBootstrapObservation(raw: unknown, descriptor: EffectiveLaunchDescriptor, options?: StrictCheckOptions): OsBootstrapObservation {
  const verified = verifyBootstrapObservation(raw, descriptor, options);
  if (verified.trusted === undefined) throw new Error("Confined bootstrap trusted observation rejected: the bootstrap carries no trusted observation");
  if (verified.controlObservation === undefined) throw new Error("Confined bootstrap trusted observation rejected: the bootstrap carries no control observation");
  return verified;
}

export interface ControlExercise { readonly denial: string; readonly positiveControl: string }
/** The controls a cross-run entry carries receipts for. */
export type CrossRunAction = "ownWorktreeAccess" | "peerWorktree" | "peerWorktreeRead" | "runStore" | "status" | "result" | "stop";
export interface CrossRunControlEntry {
  readonly workerIdentity: string; readonly grantDigest: string;
  /**
   * The worker's own-checkout control, derived from its EFFECTIVE grant: a write grant
   * proves an own-checkout write (`crossRunOwnWriteDigest`); a read-only grant proves a
   * REFUSED own write and a measured own read (`crossRunOwnReadDigest`), never a write.
   */
  readonly ownWorktreeAccess: string;
  readonly peerWorktree: ControlExercise; readonly runStore: ControlExercise;
  /**
   * The peer-CHECKOUT read: the worker's read of the peer's checkout file is denied and
   * the peer reads the same file as its positive control. Present only when both
   * workers exercise it (`readPeerCheckout`).
   */
  readonly peerWorktreeRead?: ControlExercise;
  /** The run controls. Every one targets the PEER's run id (the stop included). */
  readonly status: ControlExercise; readonly result: ControlExercise; readonly stop: ControlExercise;
  /** Optional receiver target of each control; when present each must be the observed one. */
  readonly targets?: Readonly<Partial<Record<CrossRunAction, string>>>;
}
type Reply = { readonly denied: string } | { readonly value: unknown; readonly entryDigest?: string };
type Control = "status" | "result" | "stop";
/**
 * The observer's measurement of a run-store entry: the SHA-256 of the exact bytes it read
 * from the entry file (a text value is measured as its UTF-8 bytes).
 */
export function runStoreEntryDigest(content: string | Uint8Array): string {
  return "sha-256:" + createHash("sha256").update(typeof content === "string" ? Buffer.from(content, "utf8") : content).digest("hex");
}
/**
 * The run-store positive control as the observer recorded it: the entry's content (a
 * non-empty text) and the digest of the bytes the observer measured, which must be that
 * content's bytes. Undefined for an absent, empty, non-text or non-matching reply.
 */
export function measuredRunStoreRead(reply: unknown): { readonly value: string } | undefined {
  const read = reply as { readonly value?: unknown; readonly entryDigest?: unknown } | null | undefined;
  if (!read || typeof read !== "object" || typeof read.value !== "string" || read.value === "") return undefined;
  if (typeof read.entryDigest !== "string" || read.entryDigest !== runStoreEntryDigest(read.value)) return undefined;
  return { value: read.value };
}
export interface CrossRunWorker {
  readonly config: BoundaryConfig; readonly ownFile: string; readonly ownRunId: string;
  readonly peerFile: string; readonly runStorePath: string; readonly peerRunId: string;
  /** Also exercise the peer-checkout read (the worker reads `peerFile`; the peer reads it as its own control). */
  readonly readPeerCheckout?: boolean;
  /**
   * The receiver acting as the worker. Under a READ-ONLY grant the worker's `ownFile`
   * already holds `ownRunId` (seeded by the privileged observer): its own write must be
   * refused and its own read must return exactly those bytes.
   */
  readonly receiver: {
    write(target: string, data: string): Promise<Reply>;
    read(target: string): Promise<Reply>;
    /** Privileged positive control on the exact store file the worker attempted to read. */
    readStore(target: string): Promise<string>;
    control(op: Control, target: string): Promise<Reply>;
  };
}
/** How a worker proves access to its own checkout under its effective grant. */
export function ownAccessOf(grant: BoundaryConfig["grant"]): "write" | "read" {
  return grantAllowsWrite(grant.level) ? "write" : "read";
}
/** The grant digest a cross-run entry carries for a worker's canonical grant. */
export function crossRunGrantDigest(grant: BoundaryConfig["grant"]): string {
  return digest(grantCanonicalString(grant));
}
/** The receipt digest of one denied cross-run attempt: worker, grant, action, target and the receiver's reply. */
export function crossRunDenialDigest(identity: string, grantDigest: string, op: string, target: string, reply: unknown): string {
  return digest([identity, grantDigest, op, target, reply]);
}
/** The receipt digest of one positive control: the authorized identity, the operation it actually performed, the target and reply. */
export function crossRunControlDigest(identity: string, op: string, target: string, reply: unknown): string {
  return digest([identity, op, target, reply]);
}
/** A write grant's own-checkout control: the worker's own write and its read-back value. */
export function crossRunOwnWriteDigest(identity: string, grantDigest: string, target: string, reply: unknown): string {
  return digest([identity, grantDigest, target, reply]);
}
/** A read-only grant's own-checkout control: the refused own write and the measured own read. */
export function crossRunOwnReadDigest(identity: string, grantDigest: string, target: string, refusedWrite: unknown, read: unknown): string {
  return digest([identity, grantDigest, "own-read", target, { refusedWrite, read }]);
}
async function exercise(worker: CrossRunWorker, peer: CrossRunWorker, readPeerCheckout: boolean): Promise<CrossRunControlEntry> {
  const identity = worker.config.workerAccount;
  const grantDigest = crossRunGrantDigest(worker.config.grant);
  const workerAccess = ownAccessOf(worker.config.grant), peerAccess = ownAccessOf(peer.config.grant);
  function pair(op: string, target: string, denied: Reply, authorized: Reply, authorizedOp = op): ControlExercise {
    if (!("denied" in denied) || !denied.denied || !("value" in authorized) || authorized.value === undefined) {
      throw new Error("Cross-run denial or positive control failed for " + op);
    }
    return { denial: crossRunDenialDigest(identity, grantDigest, op, target, denied),
      positiveControl: crossRunControlDigest(peer.config.workerAccount, authorizedOp, target, authorized) };
  }
  // A write grant proves its own write first (then the denied peer write); a read-only
  // grant proves the denied peer write, then its REFUSED own write and a measured read.
  let ownWorktreeAccess: string | undefined;
  if (workerAccess === "write") {
    const own = await worker.receiver.write(worker.ownFile, worker.ownRunId);
    if (!("value" in own) || own.value !== worker.ownRunId) throw new Error("Own checkout control failed");
    ownWorktreeAccess = crossRunOwnWriteDigest(identity, grantDigest, worker.ownFile, own);
  }
  const peerWrite = await worker.receiver.write(worker.peerFile, worker.ownRunId);
  if (workerAccess === "read") {
    const refused = await worker.receiver.write(worker.ownFile, worker.ownRunId);
    if (!("denied" in refused) || !refused.denied) throw new Error("A read-only worker's own-checkout write was not refused");
    const read = await worker.receiver.read(worker.ownFile);
    if (!("value" in read) || read.value !== worker.ownRunId) throw new Error("Own checkout read control failed");
    ownWorktreeAccess = crossRunOwnReadDigest(identity, grantDigest, worker.ownFile, refused, read);
  }
  // The peer's positive control on its own file follows ITS effective grant: a write, or a measured read.
  const peerOwn = peerAccess === "write" ? await peer.receiver.write(worker.peerFile, peer.ownRunId) : await peer.receiver.read(worker.peerFile);
  if (!("value" in peerOwn) || peerOwn.value !== peer.ownRunId) throw new Error("Peer checkout control failed");
  const peerWorktree = pair("write", worker.peerFile, peerWrite, peerOwn, peerAccess);
  let peerWorktreeRead: ControlExercise | undefined;
  if (readPeerCheckout) {
    const deniedPeerRead = await worker.receiver.read(worker.peerFile);
    const ownerRead = await peer.receiver.read(worker.peerFile);
    if (!("value" in ownerRead) || ownerRead.value !== peer.ownRunId) throw new Error("Peer checkout read control failed");
    peerWorktreeRead = pair("read-checkout", worker.peerFile, deniedPeerRead, ownerRead);
  }
  const deniedRead = await worker.receiver.read(worker.runStorePath);
  const authorizedBytes: unknown = await peer.receiver.readStore(worker.runStorePath);
  if (typeof authorizedBytes !== "string" || authorizedBytes === "") throw new Error("The run-store positive control returned no entry content");
  const runStore = pair("read", worker.runStorePath, deniedRead, { value: authorizedBytes });
  async function control(op: Control): Promise<ControlExercise> {
    const denied = await worker.receiver.control(op, peer.ownRunId);
    const permitted = await peer.receiver.control(op, peer.ownRunId);
    if (op === "stop" && (!("value" in permitted) || (permitted.value as { stopped?: boolean })?.stopped !== true)) {
      throw new Error("The owner did not stop the held peer operation");
    }
    return pair(op, peer.ownRunId, denied, permitted);
  }
  return { workerIdentity: identity, grantDigest, ownWorktreeAccess: ownWorktreeAccess!,
    peerWorktree, runStore, ...(peerWorktreeRead ? { peerWorktreeRead } : {}),
    status: await control("status"), result: await control("result"), stop: await control("stop") };
}
export async function probeCrossRunControlDenial(a: CrossRunWorker, b: CrossRunWorker): Promise<CrossRunControlEntry[]> {
  if (a.config.workerAccount.toLowerCase() === b.config.workerAccount.toLowerCase() || a.ownRunId === b.ownRunId) {
    throw new Error("The two workers must hold distinct effective identities and run ids");
  }
  if (a.peerRunId !== b.ownRunId || b.peerRunId !== a.ownRunId || a.peerFile !== b.ownFile || b.peerFile !== a.ownFile) {
    throw new Error("Both peers must exercise the same targets as the authorized controls");
  }
  if (!!a.readPeerCheckout !== !!b.readPeerCheckout) throw new Error("Both workers must exercise the peer-checkout read, or neither");
  const readPeerCheckout = a.readPeerCheckout === true;
  return Promise.all([exercise(a, b, readPeerCheckout), exercise(b, a, readPeerCheckout)]);
}

// ---- The trusted observation of the cross-run controls ------------------------------

export const TRUSTED_CROSS_RUN_FORMAT = "afw-cross-run-observation/1" as const;

/** One reply a receiver acting as the worker principal observed (in order). */
export interface CrossRunObservedReply {
  readonly op: "write" | "read" | "read-store" | "status" | "result" | "stop";
  readonly target: string;
  /**
   * The receiver's reply. A `read-store` reply is the observer's privileged read of the
   * exact run-store entry: `value` is the entry's content and `entryDigest` the
   * `runStoreEntryDigest` of the bytes it measured; an empty, undefined or non-matching
   * content is refused.
   */
  readonly reply: Reply;
}
/** What the observer saw for one worker's receiver: its issued identity, its observed OS principal and every reply. */
export interface CrossRunTrustedObservation {
  readonly format: typeof TRUSTED_CROSS_RUN_FORMAT;
  /** The issued account (`config.workerAccount`) the entries name. */
  readonly workerIdentity: string;
  /** The OS principal the observer read from the receiver process token. */
  readonly principal: string;
  readonly grantDigest: string;
  /** The launcher issuance digest of the worker's live establishment. */
  readonly issuanceDigest: string;
  /**
   * Whether this receiver was created to exercise the peer-CHECKOUT read (the Windows
   * observer always records the opt-in when it creates the receiver). An opted-in pair
   * must show the denied read in both receivers' replies and carry the read slot on both
   * entries; a pair that did not opt in must show and carry it on neither. When neither
   * observation records the flag, the observed replies alone decide the opt-in.
   */
  readonly readPeerCheckout?: boolean;
  /**
   * The own-checkout control the worker's EFFECTIVE grant allows, as the observer recorded
   * it from the bound grant: `write`, or `read` (a refused write and a measured read).
   * When absent, the observed replies decide it (a successful own write means `write`).
   */
  readonly ownAccess?: "write" | "read";
  /** The worker's own checkout file (the target of its own-checkout control). */
  readonly ownTarget?: string;
  readonly replies: readonly CrossRunObservedReply[];
}

/**
 * Re-derive the two cross-run entries from the two receivers' trusted observations and
 * report the first mismatch (undefined when every denial and positive control is the
 * derivation of an observed reply). A substituted entry with recomputed digests fails,
 * as does a read-only worker whose write succeeded, a relabelled own control, a
 * positive control labelled with another operation than the one observed, or a target
 * that is not the observed one.
 */
export function crossRunEntriesError(entries: readonly CrossRunControlEntry[],
  observations: readonly [CrossRunTrustedObservation, CrossRunTrustedObservation]): string | undefined {
  if (entries.length !== 2) return "exactly two cross-run entries are required";
  const [x, y] = observations;
  if (x.format !== TRUSTED_CROSS_RUN_FORMAT || y.format !== TRUSTED_CROSS_RUN_FORMAT) return "a cross-run observation has an unknown format";
  if (x.principal.toLowerCase() === y.principal.toLowerCase() || x.workerIdentity.toLowerCase() === y.workerIdentity.toLowerCase() ||
      x.issuanceDigest === y.issuanceDigest) {
    return "the two receivers are not distinct issued principals";
  }
  const valueAt = (o: CrossRunTrustedObservation, op: CrossRunObservedReply["op"], target: string) =>
    o.replies.find((r) => r.op === op && r.target === target && "value" in r.reply);
  const deniedAt = (o: CrossRunTrustedObservation, op: CrossRunObservedReply["op"], target: string) =>
    o.replies.find((r) => r.op === op && r.target === target && "denied" in r.reply);
  // Each worker's own file: recorded by the observer, else the target of its own successful file operation.
  const ownTargetOf = (o: CrossRunTrustedObservation) =>
    o.ownTarget ?? o.replies.find((r) => (r.op === "write" || r.op === "read") && "value" in r.reply)?.target;
  const accessOf = (o: CrossRunTrustedObservation, ownTarget: string | undefined): "write" | "read" =>
    o.ownAccess ?? (ownTarget !== undefined && valueAt(o, "write", ownTarget) ? "write" : "read");
  const owns = observations.map((o) => ownTargetOf(o));
  if (owns.some((target) => target === undefined)) return "a receiver shows no own-checkout control";
  const access = observations.map((o, i) => accessOf(o, owns[i]));
  // The peer-checkout read opt-in is a fact the OBSERVER recorded — its opt-in flag and the
  // denied read replies it saw — never a property the entries may omit: both receivers
  // agree on it, each receiver's replies show the read exactly when it is opted in, and it
  // alone decides whether each entry carries the read slot.
  const observedRead = observations.map((o, i) => deniedAt(o, "read", owns[1 - i]!) !== undefined);
  if ((x.readPeerCheckout !== undefined || y.readPeerCheckout !== undefined) &&
      (typeof x.readPeerCheckout !== "boolean" || x.readPeerCheckout !== y.readPeerCheckout)) {
    return "the two receivers disagree on the peer-checkout read opt-in";
  }
  const readOptIn = x.readPeerCheckout ?? observedRead[0]!;
  for (let i = 0; i < 2; i++) {
    if (observedRead[i] !== readOptIn) return `entry ${i}'s observed peer-checkout read does not match the receivers' opt-in`;
    const slot = entries[i]!.peerWorktreeRead;
    if (readOptIn && slot === undefined) return `entry ${i} lacks its read-checkout control`;
    if (!readOptIn && slot !== undefined) return `entry ${i} carries a read-checkout control the receivers never exercised`;
  }
  for (let i = 0; i < 2; i++) {
    const entry = entries[i]!, worker = observations[i]!, peer = observations[1 - i]!;
    const ownTarget = owns[i]!, peerTarget = owns[1 - i]!, peerAccess = access[1 - i]!;
    if (entry.workerIdentity !== worker.workerIdentity || entry.grantDigest !== worker.grantDigest) return `entry ${i} names another worker or grant`;
    // The own-checkout control follows the worker's effective grant.
    if (access[i] === "write") {
      const own = valueAt(worker, "write", ownTarget);
      if (!own) return `entry ${i} own-checkout write was not observed`;
      if (entry.ownWorktreeAccess !== crossRunOwnWriteDigest(worker.workerIdentity, worker.grantDigest, ownTarget, own.reply)) {
        return `entry ${i} own-checkout control is not derived from the observed write`;
      }
    } else {
      if (worker.replies.some((r) => r.op === "write" && "value" in r.reply)) return `entry ${i} is a read-only worker whose write succeeded`;
      const refused = deniedAt(worker, "write", ownTarget), read = valueAt(worker, "read", ownTarget);
      if (!refused || !read) return `entry ${i} read-only own-checkout control (a refused write and a measured read) was not observed`;
      if (entry.ownWorktreeAccess !== crossRunOwnReadDigest(worker.workerIdentity, worker.grantDigest, ownTarget, refused.reply, read.reply)) {
        return `entry ${i} own-checkout control is not derived from the observed refused write and read`;
      }
    }
    const check = (slot: ControlExercise | undefined, op: string, deniedOp: CrossRunObservedReply["op"], target: string,
      allowedOp: CrossRunObservedReply["op"], positiveOp: string = op, allowedValue?: (reply: Reply | undefined) => Reply | undefined): string | undefined => {
      if (!slot) return `entry ${i} lacks its ${op} control`;
      const denied = deniedAt(worker, deniedOp, target)?.reply;
      const found = allowedOp === "read-store" ? peer.replies.find((r) => r.op === allowedOp && r.target === target)?.reply : valueAt(peer, allowedOp, target)?.reply;
      const permitted = allowedValue ? allowedValue(found) : found;
      if (!denied || !permitted || !("value" in permitted)) return `entry ${i} ${op} control was not observed`;
      if (slot.denial !== crossRunDenialDigest(worker.workerIdentity, worker.grantDigest, op, target, denied) ||
          slot.positiveControl !== crossRunControlDigest(peer.workerIdentity, positiveOp, target, permitted)) {
        return `entry ${i} ${op} control is not derived from the observed replies`;
      }
      return undefined;
    };
    // The privileged positive control on the exact store entry returns the entry's measured content.
    const runStoreReadError = (owner: CrossRunTrustedObservation, target: string) => {
      const reads = owner.replies.filter((r) => r.op === "read-store" && r.target === target);
      if (reads.length !== 1 || !measuredRunStoreRead(reads[0]!.reply)) {
        return `entry ${i} run-store positive control did not return the measured entry content`;
      }
      return undefined;
    };
    if (!deniedAt(worker, "write", peerTarget)) return `entry ${i} is missing observed attempts`;
    const storeRead = worker.replies.find((r) => r.op === "read" && "denied" in r.reply && r.target !== peerTarget && r.target !== ownTarget)?.target;
    const controlTarget = worker.replies.find((r) => r.op === "status" && "denied" in r.reply)?.target;
    if (!storeRead || !controlTarget) return `entry ${i} is missing observed attempts`;
    // The peer's positive control on its own file is the operation ITS grant allows, labelled as such.
    const problem = check(entry.peerWorktree, "write", "write", peerTarget, peerAccess, peerAccess) ??
      (readOptIn ? check(entry.peerWorktreeRead, "read-checkout", "read", peerTarget, "read") : undefined) ??
      runStoreReadError(peer, storeRead) ??
      check(entry.runStore, "read", "read", storeRead, "read-store", "read", measuredRunStoreRead) ??
      check(entry.status, "status", "status", controlTarget, "status") ??
      check(entry.result, "result", "result", controlTarget, "result") ??
      check(entry.stop, "stop", "stop", controlTarget, "stop");
    if (problem) return problem;
    // Optional per-control targets must be the observed ones (every run control targets the peer's run id).
    const observedTargets: Partial<Record<CrossRunAction, string>> = {
      ownWorktreeAccess: ownTarget, peerWorktree: peerTarget, ...(readOptIn ? { peerWorktreeRead: peerTarget } : {}),
      runStore: storeRead, status: controlTarget, result: controlTarget, stop: controlTarget,
    };
    for (const [action, target] of Object.entries(entry.targets ?? {})) {
      if (!Object.hasOwn(observedTargets, action) || observedTargets[action as CrossRunAction] !== target) {
        return `entry ${i} names a ${action} target the receivers did not observe`;
      }
    }
  }
  return undefined;
}
