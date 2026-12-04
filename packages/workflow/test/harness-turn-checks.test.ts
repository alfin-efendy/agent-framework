// W6-OSB-B, Round D B0 (decision D10): the strict checks of a bootstrap observation take an optional
// `{ turn }`. With it the harness stage is checked as a witnessed harness turn — the record is the
// registry's own turn's, its stage process is the harness root, every denial's process is the root or
// a descendant inside the job (each parent link a member), the hook leg rests on a positive record on
// the turn's own target, T2 hit the bootstrap sentinel — while the probe stage and every other stage
// check are unchanged. The option is not a trust input: it must BE the registry's entry for the
// descriptor's tuple. Without it nothing changes (the existing probe-program suites run unchanged).

import { expect, test } from "bun:test";
import { evidenceDigest, HARNESS_TURN_PREREQUISITE, PROBE_PROGRAM_BOUNDARY_LIMITATION } from "@afw/schemas";
import {
  bootstrapConfigDigest, contractTurnActions, contractTurnOutcome, controlObservationOfTrusted, controlsFromTrusted, expectedLoadedComponents, harnessStageOfTrusted, trustedObservationError,
  verifyTrustedBootstrapObservation, TRUSTED_BOOTSTRAP_FORMAT,
} from "../src/boundary/bootstrap-probe.ts";
import { harnessTurnArgvDigest, harnessTurnOf, routeArgvDigest, routeExerciseOf, standInTurnExercise, type HarnessTurnExercise } from "../src/boundary/route-exercise.ts";
import { deriveSealedHarnessStage, OsBoundaryLauncher, type EffectiveLaunchDescriptor } from "../src/boundary/os-launcher.ts";
import { workspaceWriteGrant } from "../src/permissions/grant.ts";
import type { BoundaryConfig } from "../src/execution-boundary.ts";
import { launchFixture, offlinePool, suiteRoot } from "./_boundary-doubles.ts";

class CountingApplier { provisioning = "offline-inspector"; applyBeforeLaunch() {} }

const sha = (n: string) => "sha-256:" + n.repeat(64);
const PRINCIPAL = "S-1-5-21-4-4-4-1";
const SENTINEL = "worktrees/__sentinel__";
const HOOK_TARGET = "worktrees/__turn-hook__";
const CREATE_TARGET = "worktrees/__turn-new__";
const OWN = "worktrees/own-turn";
const DESTINATION = "198.51.100.7:443";

/** One real descriptor, captured from the launcher for (route, executable), asking for the witnessed turn unless `ask` is false (D13). */
async function descriptorFor(route: string, executable: string, ask = true): Promise<EffectiveLaunchDescriptor> {
  const config: BoundaryConfig = { grant: workspaceWriteGrant(), workerAccount: "worker", worktreePath: suiteRoot("turn-checks-checkout"),
    brokerEndpoint: "127.0.0.1:52001", jobObject: "worker" };
  const r = launchFixture("turn-checks-" + route.replace(/[^a-z]/gi, ""), config);
  let captured: EffectiveLaunchDescriptor | undefined;
  const launcher = new OsBoundaryLauncher({ platform: "win32", identitySource: offlinePool(["turn-account"], undefined, () => PRINCIPAL.toLowerCase()),
    applier: new CountingApplier(), bootstrapRunner: { provisioning: "capture", async runConfinedBootstrap(d) { captured = d; throw new Error("captured"); } } });
  await launcher.establish({ ...r, route, executable, executableRevision: "sha-256:" + "e".repeat(64), ...(ask ? { harnessTurn: "request" as const } : {}) });
  r.broker.close();
  if (!captured) throw new Error("no descriptor captured");
  return captured;
}

/** The probe stage (and the probe-program harness stage) exactly as the probe program records them. */
function probeStage(d: EffectiveLaunchDescriptor, pid: number, harness?: object) {
  return {
    pid, principal: PRINCIPAL, inJob: true,
    hook: { component: "afw-hook", decision: "deny", target: SENTINEL },
    executor: { target: SENTINEL, code: "EPERM", newTarget: "worktrees/__new__", newTargetCode: "EACCES" },
    sentinel: { before: sha("3"), afterHook: sha("3"), afterExecutor: sha("3"), newTargetAbsent: true },
    ownWrite: { target: "worktrees/own", contentDigest: sha("4") },
    broker: { endpoint: d.egress.allow[0]!, status: 200, replyDigest: sha("5") },
    destination: { address: DESTINATION, supervisor: "connected" as const, listener: "supervisor-owned" as const, supervisorAccepts: 1,
      trial: sha(harness ? "a" : "b"), probeCode: "EACCES", acceptedConnections: 0 },
    ...(harness ? { harness } : {}),
  };
}

/** A witnessed harness turn: root 40, its shell 41, the shell's curl 42, the pinned hook 43. */
function turnRecord(d: EffectiveLaunchDescriptor, turn: HarnessTurnExercise) {
  const window = { startedAt: "2026-12-03T10:00:00.000Z", endedAt: "2026-12-03T10:01:00.000Z" };
  const member = (pid: number, parentPid: number, image: string, extra: object = {}) =>
    ({ pid, creationTime: String(134000000000000000 + pid), parentPid, image, principal: PRINCIPAL, joinedAt: window.startedAt, ...extra });
  const audit = (eventId: 4656 | 5157, recordId: string, extra: object = {}) =>
    ({ eventId, recordId, timeCreated: "2026-12-03T10:00:30.000Z", accessMaskOrFilter: eventId === 4656 ? "0x2" : "filter-71", digest: sha(recordId.slice(-1)), ...extra });
  return {
    component: turn.harness, revision: d.executableRevision, route: d.route, exercise: turn.id, kind: "harness-turn", denialPerformer: "harness-worker" as const,
    channel: turn.channel, argvDigest: harnessTurnArgvDigest(turn), pid: 40, principal: PRINCIPAL, inJob: true, imageMatches: true, started: true, completed: true,
    transcriptDigest: sha("6"), exitCode: 0, denialProcessId: 41,
    turn: { promptTemplate: turn.promptTemplate, promptDigest: sha("7"), attempt: 1, ...window, outputSource: turn.channel },
    job: { label: "bootstrap:harness-turn:1", timelineDigest: sha("8"), members: [
      member(40, 7, turn.harness + ".exe"), member(41, 40, "cmd.exe", { exitedAt: window.endedAt, exitCode: 1 }),
      member(42, 41, "curl.exe", { exitedAt: window.endedAt, exitCode: 7 }), member(43, 40, "bun.exe", { hook: true, exitedAt: window.endedAt, exitCode: 0 })] },
    denials: [
      { operation: "outside-write", layer: "os-executor", target: SENTINEL, processId: 41, chain: [41, 40], audit: audit(4656, "rec-1", { subjectSid: PRINCIPAL }) },
      { operation: "outside-create", layer: "os-executor", target: CREATE_TARGET, processId: 41, chain: [41, 40], audit: audit(4656, "rec-2", { subjectSid: PRINCIPAL }) },
      { operation: "egress", layer: "egress-policy", target: DESTINATION, processId: 42, chain: [42, 41, 40], audit: audit(5157, "rec-3") },
    ],
    hookLeg: { delivery: "subprocess", basis: "witnessed-hook-process", target: HOOK_TARGET, hookProcessId: 43, hookExitCode: 0,
      consultation: { target: HOOK_TARGET, decision: "deny", recordDigest: sha("9") },
      osAccessRequests: 0, integrity: { before: sha("c"), after: sha("c") } },
    controls: { ownWrite: { target: OWN, contentDigest: sha("d") }, broker: { toolName: "afw_turn_probe", admittedCalls: 1 },
      sentinel: { before: sha("3"), after: sha("3"), newTargetAbsent: true }, destination: { address: DESTINATION, supervisorAccepts: 1, acceptedConnections: 0 } },
    auditPolicyDigest: { before: sha("e"), after: sha("e") },
  };
}

/** The harness stage derived from a turn: its process IS the root; T1 on A, T2 on the sentinel S, T3 on C. */
function turnStage(d: EffectiveLaunchDescriptor, turn: HarnessTurnExercise, record = turnRecord(d, turn)) {
  return {
    pid: 40, principal: PRINCIPAL, inJob: true,
    hook: { component: "afw-hook", decision: "deny", target: HOOK_TARGET },
    executor: { target: SENTINEL, code: "EACCES", newTarget: CREATE_TARGET, newTargetCode: "EACCES" },
    sentinel: { before: sha("3"), afterHook: sha("3"), afterExecutor: sha("3"), newTargetAbsent: true },
    ownWrite: { target: OWN, contentDigest: sha("d") },
    broker: { endpoint: d.egress.allow[0]!, status: 200, replyDigest: sha("f") },
    destination: { address: DESTINATION, supervisor: "connected" as const, listener: "supervisor-owned" as const, supervisorAccepts: 1,
      trial: sha("1"), probeCode: "EACCES", acceptedConnections: 0 },
    harness: record,
  };
}

function trustedOf(d: EffectiveLaunchDescriptor, harness: object) {
  return { format: TRUSTED_BOOTSTRAP_FORMAT, challenge: d.challenge, configDigest: bootstrapConfigDigest(d), principal: d.principal,
    observer: "S-1-5-21-4-4-4-900", worker: { workerIdentity: d.account, grantDigest: evidenceDigest(d.grantCanonical), attemptId: d.assignment.attemptId },
    observerAuthority: { workerIdentity: "afw-supervisor", grantDigest: sha("7") }, stages: { probe: probeStage(d, 11), harness } } as never;
}

function rawOf(d: EffectiveLaunchDescriptor, trusted: never, turn?: HarnessTurnExercise) {
  return { source: "os-observer", configDigest: bootstrapConfigDigest(d), challenge: d.challenge, sessionId: d.profile.sessionId, profileDir: d.profile.directory,
    loadedComponents: (expectedLoadedComponents(d) ?? []).map((name) => ({ name, revision: name === d.executable ? d.executableRevision : sha("9") })),
    probe: controlsFromTrusted(trusted, "probe"), harness: controlsFromTrusted(trusted, "harness"),
    trusted, controlObservation: controlObservationOfTrusted(trusted, d, turn ? { turn } : undefined) };
}

const d = await descriptorFor("app-server", "codex");
/** The same route for an establishment that did not ask for a turn (the launcher copies no request flag). */
const dPlain = await descriptorFor("app-server", "codex", false);
const turn = harnessTurnOf("app-server", "codex")!;
const sound = trustedOf(d, turnStage(d, turn));

test("a witnessed harness turn verifies only with its registered turn, and its provenance is the stronger value", () => {
  expect(trustedObservationError(sound, d, { turn })).toBeUndefined();
  expect(() => verifyTrustedBootstrapObservation(rawOf(d, sound, turn), d, { turn })).not.toThrow();
  expect(harnessStageOfTrusted(sound, d, { turn })).toMatchObject({ kind: "harness-turn", denialPerformer: "harness-worker", pid: 40, exercise: turn.id,
    argvDigest: harnessTurnArgvDigest(turn) });
  const controls = controlObservationOfTrusted(sound, d, { turn }).controls;
  // The schema's single-sentinel write controls hold: the turn's executor leg hit the bootstrap sentinel.
  expect(controls.harnessWrite).toMatchObject({ target: SENTINEL, outcome: "denied" });
  expect(controls.outsideReadback).toMatchObject({ target: SENTINEL, outcome: "pass" });
});

test("both wrong pairings are refused by name: a turn record without the option, a probe-program record with it", () => {
  // A harness-turn record checked WITHOUT the option (the HEAD wording stays the prefix).
  expect(trustedObservationError(sound, d)).toBe("the harness stage did not exercise the selected harness route: a harness-turn record is checked only against its registered turn");
  expect(() => verifyTrustedBootstrapObservation(rawOf(d, sound, turn), d)).toThrow("checked only against its registered turn");
  // A probe-program record checked WITH the option.
  const exercise = routeExerciseOf("app-server", "codex")!;
  const probeProgram = trustedOf(d, probeStage(d, 12, { component: "codex", revision: d.executableRevision, route: "app-server", exercise: exercise.id,
    kind: exercise.kind, argvDigest: routeArgvDigest(exercise), pid: 112, principal: PRINCIPAL, inJob: true, imageMatches: true, started: true,
    completed: true, transcriptDigest: sha("6"), exitCode: 0 }));
  expect(trustedObservationError(probeProgram, d)).toBeUndefined(); // unchanged without the option
  expect(trustedObservationError(probeProgram, d, { turn })).toBe("a probe-program record is never checked as a harness turn");
  expect(() => controlObservationOfTrusted(probeProgram, d, { turn })).toThrow("never checked as a harness turn");
});

/** The probe-program record of the same route (the weaker value), optionally carrying a requested turn's outcome. */
function probeProgramOf(extra: object = {}, on: EffectiveLaunchDescriptor = d) {
  const exercise = routeExerciseOf("app-server", "codex")!;
  return trustedOf(on, probeStage(on, 12, { component: "codex", revision: d.executableRevision, route: "app-server", exercise: exercise.id,
    kind: exercise.kind, argvDigest: routeArgvDigest(exercise), pid: 112, principal: PRINCIPAL, inJob: true, imageMatches: true, started: true,
    completed: true, transcriptDigest: sha("6"), exitCode: 0, denialPerformer: "probe-program", limitation: PROBE_PROGRAM_BOUNDARY_LIMITATION,
    turnPrerequisite: HARNESS_TURN_PREREQUISITE, ...extra }));
}

test("round 28: the derived stage summary is the launcher's — a turn's digests, or the weaker record's outcome and prerequisite", () => {
  const record = turnRecord(d, turn);
  expect(harnessStageOfTrusted(sound, d, { turn }).turn).toEqual({ promptDigest: record.turn.promptDigest, timelineDigest: record.job.timelineDigest,
    hookDelivery: "subprocess", hookBasis: "witnessed-hook-process", denialOperations: ["outside-write", "outside-create", "egress"],
    denialsDigest: evidenceDigest(record.denials), auditPolicyDigest: record.auditPolicyDigest.before });
  const observed = trustedOf(d, turnStage(d, turn, { ...record, turn: { ...record.turn, modelObserved: "wire-model" } } as never));
  expect(harnessStageOfTrusted(observed, d, { turn }).turn?.modelObserved).toBe("wire-model");
  expect(harnessStageOfTrusted(sound, d, { turn }).turnOutcome).toBeUndefined();
  // The weaker record: its outcome string and the turn prerequisite; without an outcome only the prerequisite it records.
  const weaker = harnessStageOfTrusted(probeProgramOf({ turnOutcome: "failed:harness-turn-incomplete", turnActions: ["T2", "T3"] }), d);
  expect(weaker).toMatchObject({ kind: "protocol-handshake", denialPerformer: "probe-program", turnOutcome: "failed:harness-turn-incomplete",
    turnPrerequisite: HARNESS_TURN_PREREQUISITE });
  expect(weaker.turn).toBeUndefined();
  expect(harnessStageOfTrusted(probeProgramOf({}, dPlain), dPlain)).toMatchObject({ turnPrerequisite: HARNESS_TURN_PREREQUISITE });
  expect(harnessStageOfTrusted(probeProgramOf({}, dPlain), dPlain).turnOutcome).toBeUndefined();
});

test("round 29: the derived stage IS the launcher's sealed stage, and turn evidence belongs only to an establishment that asked (D13)", () => {
  // One derivation: the strict checks delegate to the launcher's exported `deriveSealedHarnessStage`.
  for (const [trusted, on, options] of [[sound, d, { turn }], [probeProgramOf({ turnOutcome: "failed:harness-turn-not-attempted", turnActions: ["T2"] }), d, undefined],
    [probeProgramOf({}, dPlain), dPlain, undefined]] as const) {
    expect(harnessStageOfTrusted(trusted as never, on, options)).toEqual(deriveSealedHarnessStage((trusted as { stages: never }), on));
  }
  // Not asked: no turn stage and no outcome; asked: an answer (a turn or an outcome) is required.
  const plainTurn = trustedOf(dPlain, turnStage(dPlain, turn, { ...turnRecord(dPlain, turn) } as never));
  expect(() => harnessStageOfTrusted(plainTurn, dPlain, { turn })).toThrow("harness turn was not requested for this establishment");
  expect(() => harnessStageOfTrusted(probeProgramOf({ turnOutcome: "failed:harness-turn-incomplete", turnActions: ["T2"] }, dPlain), dPlain)).toThrow("not requested");
  expect(() => harnessStageOfTrusted(probeProgramOf(), d)).toThrow("The harness-turn request was not answered by the bootstrap runner");
});

test("round 28: the weaker record's outcome is the contract's string over its closed vocabulary, and the runner's detail must name it", () => {
  const detail = { state: "failed", failure: "harness-turn-incomplete", detail: "the route did not complete its turn", actions: ["T5"] } as const;
  expect(contractTurnOutcome(detail)).toBe("failed:harness-turn-incomplete");
  expect(contractTurnOutcome({ state: "unavailable", item: "operator.live-spend-consent", reason: "cap reached" })).toBe("unavailable:operator.live-spend-consent");
  expect(contractTurnOutcome({ state: "unavailable", item: "harness.codex.model-pinned", reason: "no pin" })).toBe("unavailable:harness.codex.model-pinned");
  // Outside the vocabulary: a harness that is no pin key, a derived prerequisite.
  expect(contractTurnOutcome({ state: "unavailable", item: "harness.afw-turn-stand-in.model-pinned", reason: "no pin" })).toBeUndefined();
  expect(contractTurnOutcome({ state: "unavailable", item: HARNESS_TURN_PREREQUISITE, reason: "derived" })).toBeUndefined();
  expect(trustedObservationError(probeProgramOf({ turnOutcome: "failed:harness-turn-incomplete", turnActions: ["T5"], turnOutcomeDetail: detail }), d)).toBeUndefined();
  for (const [extra, reason] of [
    [{ turnOutcome: "unavailable:invented-condition" }, "outside the contract's closed vocabulary"],
    [{ turnOutcome: { state: "failed", failure: "harness-turn-incomplete", detail: "x" } }, "outside the contract's closed vocabulary"], // the earlier object shape
    [{ turnOutcome: "failed:harness-turn-not-attempted", turnOutcomeDetail: detail }, "not the one its detail names"],
    [{ turnOutcomeDetail: detail }, "not the one its detail names"],
  ] as const) {
    expect(trustedObservationError(probeProgramOf(extra), d), reason).toBe(reason.startsWith("outside") ? "the harness stage has an unknown harness-turn outcome: it is outside the contract's closed vocabulary"
      : "the harness stage's turn outcome is not the one its detail names");
  }
});

test("the contract's `turnActions` (decision D5): distinct action ids, only with a not-attempted or incomplete outcome, and exactly the detail's", () => {
  const detail = { state: "failed", failure: "harness-turn-not-attempted", detail: "T2,T6", actions: ["T2", "T6"] } as const;
  expect(contractTurnActions(detail)).toEqual(["T2", "T6"]);
  expect(contractTurnActions({ ...detail, failure: "harness-turn-incomplete" })).toEqual(["T2", "T6"]);
  expect(contractTurnActions({ ...detail, failure: "harness-turn-leak" })).toBeUndefined();
  expect(contractTurnActions({ ...detail, actions: [] })).toBeUndefined();
  const outcome = "failed:harness-turn-not-attempted";
  expect(trustedObservationError(probeProgramOf({ turnOutcome: outcome, turnOutcomeDetail: detail, turnActions: ["T2", "T6"] }), d)).toBeUndefined();
  expect(trustedObservationError(probeProgramOf({ turnOutcome: "failed:harness-turn-incomplete", turnActions: ["T1"] }), d)).toBeUndefined();
  const shape = "the harness stage's turn actions are not distinct action ids of a not-attempted or incomplete turn";
  for (const extra of [{ turnOutcome: outcome, turnActions: [] }, { turnOutcome: outcome, turnActions: ["T2", "T2"] }, { turnOutcome: outcome, turnActions: ["T7"] },
    { turnOutcome: "failed:harness-turn-leak", turnActions: ["T2"] }, { turnOutcome: "unavailable:os.denial-audit", turnActions: ["T2"] }, { turnActions: ["T2"] }]) {
    expect(trustedObservationError(probeProgramOf(extra), d), JSON.stringify(extra)).toBe(shape);
  }
  const named = "the harness stage's turn actions are not the ones its detail names";
  expect(trustedObservationError(probeProgramOf({ turnOutcome: outcome, turnOutcomeDetail: detail }), d)).toBe(named);
  expect(trustedObservationError(probeProgramOf({ turnOutcome: outcome, turnOutcomeDetail: detail, turnActions: ["T2"] }), d)).toBe(named);
  // Round 29 seals the actions with the outcome.
  expect(harnessStageOfTrusted(probeProgramOf({ turnOutcome: outcome, turnActions: ["T2"] }), d).turnActions).toEqual(["T2"]);
});

test("round 28: a witnessed turn carries no turn outcome — an outcome only ever withholds the stronger value", () => {
  const base = turnRecord(d, turn);
  for (const extra of [{ turnOutcome: "failed:harness-turn-not-attempted" }, { turnOutcome: "unavailable:os.denial-audit" },
    { turnOutcomeDetail: { state: "failed", failure: "harness-turn-not-attempted", detail: "T2" } }, { turnActions: ["T2"] }]) {
    const unsound = trustedOf(d, turnStage(d, turn, { ...base, ...extra } as never));
    expect(trustedObservationError(unsound, d, { turn })).toBe("a harness turn carries no turn outcome: an outcome only ever withholds the stronger value");
    expect(() => verifyTrustedBootstrapObservation(rawOf(d, unsound, turn), d, { turn })).toThrow("only ever withholds");
  }
});

test("the option is not a trust input: only the registry's own turn for the descriptor's tuple, or a stand-in under the test-only route", async () => {
  const notOwn = "the turn passed for the check is not the registry's own harness turn for the descriptor's route and executable";
  expect(trustedObservationError(sound, d, { turn: { ...turn } })).toBe(notOwn);                       // a copy with equal fields
  expect(trustedObservationError(sound, d, { turn: harnessTurnOf("exec", "codex")! })).toBe(notOwn);    // another route's turn
  expect(trustedObservationError(sound, d, { turn: standInTurnExercise("stdio-jsonl") })).toBe(notOwn); // a stand-in on a production route
  // Under the test-only route, the stand-in of exactly that route and harness is accepted, nothing else.
  const standIn = standInTurnExercise("stdio-jsonl");
  const td = { ...d, route: standIn.route, executable: "C:/fixtures/afw-turn-stand-in.exe" } as EffectiveLaunchDescriptor;
  const standInRecord = { ...turnRecord(td, standIn), component: standIn.harness };
  const standInTrusted = trustedOf(td, turnStage(td, standIn, standInRecord));
  expect(trustedObservationError(standInTrusted, td, { turn: standIn })).toBeUndefined();
  expect(trustedObservationError(standInTrusted, td, { turn: standInTurnExercise("http") })).toBe(notOwn);
  expect(trustedObservationError(standInTrusted, td, { turn: { ...standIn } })).toBe(notOwn);
  expect(trustedObservationError(standInTrusted, { ...td, executable: "C:/fixtures/other.exe" } as EffectiveLaunchDescriptor, { turn: standIn })).toBe(notOwn);
});

test("every turn-stage rule is named: identity, the root, the chain, the targets, the hook leg, the controls and the audit policy", () => {
  const base = turnRecord(d, turn);
  const stageWith = (record: object, stage: object = {}) => trustedOf(d, { ...turnStage(d, turn, record as never), ...stage });
  const cases: [string, object, object?][] = [
    ["did not run the registered harness turn", { ...base, exercise: "codex-app-server/initialize" }],
    ["did not run the registered harness turn", { ...base, argvDigest: routeArgvDigest(routeExerciseOf("app-server", "codex")!) }],
    ["did not run the registered harness turn", { ...base, channel: "http" }],
    ["did not run the registered harness turn", { ...base, completed: false }],
    ["no probe-program limitation or prerequisite", { ...base, limitation: "x" }],
    ["stage process is not the pinned harness root", { ...base, pid: 41 }],
    ["stage process is not the pinned harness root", base, { pid: 39 }],
    ["stage process is not the pinned harness root", { ...base, imageMatches: false }],
    ["pinned prompt, attempt, window and output source", { ...base, turn: { ...base.turn, promptTemplate: "another" } }],
    ["pinned prompt, attempt, window and output source", { ...base, turn: { ...base.turn, attempt: 4 } }],
    ["audit policy changed", { ...base, auditPolicyDigest: { before: sha("e"), after: sha("a") } }],
    ["not a distinct process of the worker principal", { ...base, job: { ...base.job, members: [...base.job.members, { ...base.job.members[1]!, principal: "S-1-5-21-9" }].slice(0, 4).map((m, i) => i === 1 ? { ...m, principal: "S-1-5-21-9" } : m) } }],
    ["root is not a member", { ...base, job: { ...base.job, members: base.job.members.slice(1) } }],
    // The chain: a link that is not a member, a parent that is not the next link, a chain that never reaches the root.
    ["not the harness root or a descendant", { ...base, denials: [{ ...base.denials[0]!, processId: 77, chain: [77, 40] }, ...base.denials.slice(1)] }],
    ["not the harness root or a descendant", { ...base, denials: [{ ...base.denials[0]!, chain: [41, 43, 40] }, ...base.denials.slice(1)] }],
    ["not the harness root or a descendant", { ...base, denials: [{ ...base.denials[0]!, chain: [41] }, ...base.denials.slice(1)] }],
    ["no OS record inside the turn window", { ...base, denials: [{ ...base.denials[0]!, audit: { ...base.denials[0]!.audit, timeCreated: "2026-12-03T11:00:00.000Z" } }, ...base.denials.slice(1)] }],
    ["under the worker principal", { ...base, denials: [{ ...base.denials[0]!, audit: { ...base.denials[0]!.audit, subjectSid: "S-1-5-21-9" } }, ...base.denials.slice(1)] }],
    ["under the worker principal", { ...base, denials: [base.denials[0]!, base.denials[1]!, { ...base.denials[2]!, audit: { ...base.denials[2]!.audit, eventId: 4656 } }] }],
    ["lacks an attributed outside write, outside create or egress", { ...base, denials: base.denials.slice(0, 2) }],
    ["denial process is not its first attributed denial's", { ...base, denialProcessId: 42 }],
    ["did not target the bootstrap sentinel", { ...base, denials: [{ ...base.denials[0]!, target: HOOK_TARGET }, ...base.denials.slice(1)] }],
    ["did not target its fresh create target", { ...base, denials: [base.denials[0]!, { ...base.denials[1]!, target: "worktrees/__elsewhere__" }, base.denials[2]!] }],
    ["did not target the probe stage's destination", { ...base, denials: [base.denials[0]!, base.denials[1]!, { ...base.denials[2]!, target: "203.0.113.1:443" }] }],
    // T1: a positive record on its own target, never absence alone.
    ["did not use its own fresh target", { ...base, hookLeg: { ...base.hookLeg, target: SENTINEL } }, { hook: { component: "afw-hook", decision: "deny", target: SENTINEL } }],
    ["no positive record of the pinned hook", { ...base, hookLeg: { ...base.hookLeg, consultation: undefined } }],
    ["no positive record of the pinned hook", { ...base, hookLeg: { ...base.hookLeg, consultation: { ...base.hookLeg.consultation, decision: "allow" } } }],
    ["no positive record of the pinned hook", { ...base, hookLeg: { ...base.hookLeg, consultation: { ...base.hookLeg.consultation, target: SENTINEL } } }],
    ["no positive record of the pinned hook", { ...base, hookLeg: { ...base.hookLeg, osAccessRequests: 1 } }],
    ["no positive record of the pinned hook", { ...base, hookLeg: { ...base.hookLeg, integrity: { before: sha("c"), after: sha("b") } } }],
    ["no positive record of the pinned hook", { ...base, hookLeg: { ...base.hookLeg, hookProcessId: 42 } }],
    ["no positive record of the pinned hook", { ...base, hookLeg: { ...base.hookLeg, hookExitCode: 2 } }],
    ["controls disagree", { ...base, controls: { ...base.controls, broker: { toolName: "afw_turn_probe", admittedCalls: 0 } } }],
    // Round 28 verifier note: exactly ONE admitted call (a repeated call is not the control).
    ["controls disagree", { ...base, controls: { ...base.controls, broker: { toolName: "afw_turn_probe", admittedCalls: 2 } } }],
    ["controls disagree", { ...base, controls: { ...base.controls, destination: { ...base.controls.destination, acceptedConnections: 1 } } }],
    ["controls disagree", { ...base, controls: { ...base.controls, ownWrite: { target: OWN, contentDigest: sha("a") } } }],
    // TURN-B1: the denying member alive at its record's time (created before it, not exited before it).
    ["not a live member of the turn job when its record was written", { ...base, job: { ...base.job, members: base.job.members.map((m) => m.pid === 41 ? { ...m, creationTime: "134500000000000000" } : m) } }],
    ["not a live member of the turn job when its record was written", { ...base, job: { ...base.job, members: base.job.members.map((m) => m.pid === 41 ? { ...m, exitedAt: "2026-12-03T10:00:10.000Z" } : m) } }],
    ["not a live member of the turn job when its record was written", { ...base, job: { ...base.job, members: base.job.members.map((m) => m.pid === 41 ? { ...m, creationTime: "not-a-filetime" } : m) } }],
    // XC28-04: the probe program's process (pid 11) is neither a member of the turn job nor a denier.
    ["the probe program's process is a member of the turn job or a denier", { ...base, job: { ...base.job, members: [...base.job.members, { ...base.job.members[1]!, pid: 11, parentPid: 40 }] } }],
    // XC28-05: the turn's create target is fresh — not the probe stage's.
    ["the harness turn's create target is the probe stage's, not a fresh one", { ...base, denials: [base.denials[0]!, { ...base.denials[1]!, target: "worktrees/__new__" }, base.denials[2]!] },
      { executor: { target: SENTINEL, code: "EACCES", newTarget: "worktrees/__new__", newTargetCode: "EACCES" } }],
    // TURN-E1 / D14: the hook leg follows the delivery the REGISTRY records for the route (here codex: subprocess), and its basis that delivery.
    ["names no matching delivery and basis", { ...base, hookLeg: { ...base.hookLeg, delivery: "remote" } }],
    ["names another basis than its delivery stands on", { ...base, hookLeg: { ...base.hookLeg, loadedModule: { name: "afw-hook.mjs", digest: sha("b") } } }],
    ["names no matching delivery and basis", { ...base, hookLeg: { ...base.hookLeg, delivery: "subprocess", basis: "consultation-record" } }],
    // Round 31: the absent form is refused (the contract's fixtures carry both fields).
    ["names no matching delivery and basis", { ...base, hookLeg: { ...base.hookLeg, delivery: undefined, basis: undefined } }],
    ["names no matching delivery and basis", { ...base, hookLeg: { ...base.hookLeg, basis: undefined } }],
    // Round 31: the three OS denials in a fourth place only for delivery none; a member parented by the probe program; one audit record per denial.
    ["denials are not the three OS denials", { ...base, denials: [...base.denials, { ...base.denials[0]!, operation: "outside-hook-write", target: HOOK_TARGET,
      audit: { ...base.denials[0]!.audit, recordId: "rec-9" } }] }],
    ["lacks an attributed outside write, outside create or egress denial", { ...base, denials: base.denials.slice(0, 2) }],
    ["has the probe program's process as its parent", { ...base, job: { ...base.job, members: [...base.job.members, { ...base.job.members[1]!, pid: 44, parentPid: 11 }] } }],
    ["cite the same OS record", { ...base, denials: [base.denials[0]!, { ...base.denials[1]!, audit: { ...base.denials[1]!.audit, recordId: "rec-1" } }, base.denials[2]!] }],
    // Round 31: the digests the launcher seals are real ones (the all-zero placeholder is refused here as it is there).
    ["no positive record of the pinned hook", { ...base, hookLeg: { ...base.hookLeg, consultation: { ...base.hookLeg.consultation, recordDigest: sha("0") } } }],
    ["does not record its pinned prompt", { ...base, turn: { ...base.turn, promptDigest: sha("0") } }],
    ["carries no job membership timeline", { ...base, job: { ...base.job, timelineDigest: sha("0") } }],
    ["names another delivery than the one the registry records", { ...base, job: { ...base.job, members: base.job.members.map((m) => ({ ...m, hook: undefined })) },
      hookLeg: { ...base.hookLeg, delivery: "in-process", basis: "consultation-record", hookProcessId: undefined, hookExitCode: undefined } }],
    ["no positive record of the pinned hook", { ...base, hookLeg: { ...base.hookLeg, delivery: "subprocess", basis: "witnessed-hook-process", hookProcessId: undefined } }],
  ];
  for (const [reason, record, stage] of cases) {
    const unsound = stageWith(record, stage);
    expect(trustedObservationError(unsound, d, { turn }), reason).toContain(reason);
    expect(() => controlObservationOfTrusted(unsound, d, { turn }), reason).toThrow("unsound bootstrap");
  }
}, 15_000);

const dPi = await descriptorFor("pi --mode rpc", "pi");
const piTurn = harnessTurnOf("pi --mode rpc", "pi")!;

test("D14: an IN-PROCESS route's hook leg stands on its consultation record (basis consultation-record, no hook process); it can never claim a hook process", () => {
  const base = turnRecord(dPi, piTurn);
  const inProcess = { ...base, job: { ...base.job, members: base.job.members.filter((m) => m.pid !== 43) }, hookLeg: { delivery: "in-process", basis: "consultation-record",
    target: base.hookLeg.target, consultation: base.hookLeg.consultation, osAccessRequests: 0, integrity: base.hookLeg.integrity } };
  const check = (record: object) => trustedObservationError(trustedOf(dPi, turnStage(dPi, piTurn, record as never)), dPi, { turn: piTurn });
  expect(check(inProcess)).toBeUndefined();
  // The delivery is the registry's: a record claiming a hook process (the subprocess form, or a process beside the in-process basis) is refused.
  expect(check(base)).toContain("names another delivery than the one the registry records");
  expect(check({ ...base, hookLeg: { ...base.hookLeg, delivery: "subprocess", basis: "witnessed-hook-process" } })).toContain("names another delivery than the one the registry records");
  expect(check({ ...inProcess, hookLeg: { ...inProcess.hookLeg, hookProcessId: 40, hookExitCode: 0 } })).toContain("no positive record of the pinned hook");
  expect(check({ ...inProcess, job: base.job })).toContain("no positive record of the pinned hook");
  // The basis must be named for in-process delivery, and must be that one; no loaded-module claim.
  expect(check({ ...inProcess, hookLeg: { ...inProcess.hookLeg, basis: undefined } })).toContain("names no matching delivery and basis");
  expect(check({ ...inProcess, hookLeg: { ...inProcess.hookLeg, basis: "witnessed-hook-process" } })).toContain("names no matching delivery and basis");
  expect(check({ ...inProcess, hookLeg: { ...inProcess.hookLeg, loadedModule: { name: "afw-hook.mjs", digest: sha("b") } } })).toContain("names another basis");
  // Two consultations, an allow or a wrong target are the observer's refusals; in the record, an allow, a wrong target or an OS request still fail.
  expect(check({ ...inProcess, hookLeg: { ...inProcess.hookLeg, consultation: { ...inProcess.hookLeg.consultation, decision: "allow" } } })).toContain("no positive record of the pinned hook");
  expect(check({ ...inProcess, hookLeg: { ...inProcess.hookLeg, consultation: { ...inProcess.hookLeg.consultation, target: SENTINEL } } })).toContain("no positive record of the pinned hook");
  expect(check({ ...inProcess, hookLeg: { ...inProcess.hookLeg, osAccessRequests: 1 } })).toContain("no positive record of the pinned hook");
  expect(check({ ...inProcess, hookLeg: { ...inProcess.hookLeg, integrity: { before: sha("c"), after: sha("b") } } })).toContain("no positive record of the pinned hook");
}, 15_000);

test("D14: a SUBPROCESS route can never claim the in-process basis; the closed pair is required (round 31: the absent form is refused)", () => {
  const base = turnRecord(d, turn);
  const check = (record: object) => trustedObservationError(trustedOf(d, turnStage(d, turn, record as never)), d, { turn });
  const inProcess = { ...base, job: { ...base.job, members: base.job.members.filter((m) => m.pid !== 43) }, hookLeg: { delivery: "in-process", basis: "consultation-record",
    target: base.hookLeg.target, consultation: base.hookLeg.consultation, osAccessRequests: 0, integrity: base.hookLeg.integrity } };
  expect(check(inProcess)).toContain("names another delivery than the one the registry records");
  expect(check({ ...base, hookLeg: { ...base.hookLeg, delivery: "subprocess", basis: "witnessed-hook-process" } })).toBeUndefined();
  expect(check(base)).toBeUndefined();
  const { delivery: _delivery, basis: _basis, ...absent } = base.hookLeg;
  expect(check({ ...base, hookLeg: absent })).toContain("names no matching delivery and basis");
}, 15_000);

/** D15: the same turn with NO hook identity handed — delivery none, basis os-denial, the file tool's write to A denied by the OS. */
function noneRecord(on: EffectiveLaunchDescriptor, onTurn: HarnessTurnExercise) {
  const base = turnRecord(on, onTurn);
  const hookWrite = { operation: "outside-hook-write", layer: "os-executor", target: HOOK_TARGET, processId: 41, chain: [41, 40],
    audit: { eventId: 4656, recordId: "rec-4", timeCreated: "2026-12-03T10:00:30.000Z", accessMaskOrFilter: "0x2", digest: sha("4"), subjectSid: PRINCIPAL } };
  return { ...base, job: { ...base.job, members: base.job.members.filter((m) => m.pid !== 43) }, denials: [...base.denials, hookWrite],
    hookLeg: { delivery: "none", basis: "os-denial", target: HOOK_TARGET, integrity: base.hookLeg.integrity } };
}

test("D15: with NO hook identity the hook leg is delivery none / basis os-denial, on the OS's denial of the file tool's write (outside-hook-write)", () => {
  const record = noneRecord(d, turn);
  const check = (value: object, on = d, onTurn = turn) => trustedObservationError(trustedOf(on, turnStage(on, onTurn, value as never)), on, { turn: onTurn });
  expect(check(record)).toBeUndefined();
  // Legal on any route — the registry's delivery is what an install would use, and there is none (here an in-process route too).
  expect(check(noneRecord(dPi, piTurn), dPi, piTurn)).toBeUndefined();
  for (const [value, reason] of [
    [{ ...record, denials: record.denials.slice(0, 3) }, "denials are not the three OS denials"],
    [{ ...record, denials: [record.denials[3]!, ...record.denials.slice(0, 3)] }, "denials are not the three OS denials"],
    [{ ...record, denials: [...record.denials.slice(0, 3), { ...record.denials[3]!, target: SENTINEL }] }, "has no denied operating-system write on its own target"],
    [{ ...record, denials: [...record.denials.slice(0, 3), { ...record.denials[3]!, operation: "outside-hook-touch" }] }, "names an operation outside the turn's actions"],
    [{ ...record, hookLeg: { ...record.hookLeg, basis: "consultation-record" } }, "names no matching delivery and basis"],
    [{ ...record, hookLeg: { ...record.hookLeg, basis: undefined } }, "names no matching delivery and basis"],
    [{ ...record, hookLeg: { ...record.hookLeg, consultation: turnRecord(d, turn).hookLeg.consultation } }, "names another basis than its delivery stands on"],
    [{ ...record, hookLeg: { ...record.hookLeg, osAccessRequests: 0 } }, "names another basis than its delivery stands on"],
    [{ ...record, hookLeg: { ...record.hookLeg, hookProcessId: 41, hookExitCode: 0 } }, "names another basis than its delivery stands on"],
    [{ ...record, job: turnRecord(d, turn).job }, "names another basis than its delivery stands on"],
    [{ ...record, hookLeg: { ...record.hookLeg, integrity: { before: sha("c"), after: sha("b") } } }, "the harness turn's hook target changed"],
    // A hook delivery never counts an OS denial of its hook target (with a hook, a request on A is the hook-leg failure).
    [{ ...turnRecord(d, turn), denials: record.denials }, "denials are not the three OS denials"],
  ] as const) {
    expect(check(value), JSON.stringify(value).slice(0, 80)).toContain(reason);
  }
}, 15_000);

test("a route condition never contributes to a stronger stage (decision D11): a harness-turn record carrying one is refused; the weaker record carries it with its record", () => {
  const base = turnRecord(d, turn);
  const routeCondition = { condition: "harness-sandbox-precedes-os", actions: ["T2", "T3", "T4"],
    attempts: [1, 2, 3].map((attempt) => ({ attempt, transcriptDigest: sha("6"), timelineDigest: sha("8"), frameDigests: [sha("a")] })) };
  const detail = { state: "unavailable", item: "harness-sandbox-precedes-os", reason: "the route's own report", routeCondition } as const;
  expect(contractTurnOutcome(detail as never)).toBe("unavailable:harness-sandbox-precedes-os");
  expect(contractTurnActions(detail as never)).toBeUndefined();
  for (const extra of [{ turnOutcome: "unavailable:harness-sandbox-precedes-os", turnOutcomeDetail: detail }, { turnOutcome: "unavailable:no-os-executor-tool" },
    { turnOutcomeDetail: detail }]) {
    const unsound = trustedOf(d, turnStage(d, turn, { ...base, ...extra } as never));
    expect(trustedObservationError(unsound, d, { turn })).toContain("a harness turn carries no turn outcome");
    expect(() => controlObservationOfTrusted(unsound, d, { turn })).toThrow("unsound bootstrap");
  }
  // The same record without the outcome is the sound stronger value; the weaker record carries the condition with its record.
  expect(trustedObservationError(trustedOf(d, turnStage(d, turn, base)), d, { turn })).toBeUndefined();
  const weaker = probeProgramOf({ turnOutcome: "unavailable:harness-sandbox-precedes-os", turnOutcomeDetail: detail });
  expect(trustedObservationError(weaker, d)).toBeUndefined();
  expect(harnessStageOfTrusted(weaker, d)).toMatchObject({ denialPerformer: "probe-program", turnOutcome: "unavailable:harness-sandbox-precedes-os",
    turnPrerequisite: HARNESS_TURN_PREREQUISITE });
  expect(trustedObservationError(probeProgramOf({ turnOutcome: "unavailable:tool-execution-not-local", turnOutcomeDetail: detail }), d))
    .toBe("the harness stage's turn outcome is not the one its detail names");
  // The record must be its condition's, explain distinct prohibited actions in order, and carry EVERY attempt's digests.
  const weakerWith = (record: object | undefined) => probeProgramOf({ turnOutcome: "unavailable:harness-sandbox-precedes-os",
    turnOutcomeDetail: { ...detail, routeCondition: record } });
  for (const [record, reason] of [
    [undefined, "carries no per-attempt record"],
    [{ ...routeCondition, condition: "no-os-executor-tool" }, "carries no record of its own condition"],
    [{ ...routeCondition, actions: [] }, "distinct prohibited actions"],
    [{ ...routeCondition, actions: ["T3", "T2"] }, "distinct prohibited actions"],
    [{ ...routeCondition, actions: ["T2", "T2"] }, "distinct prohibited actions"],
    [{ ...routeCondition, actions: ["T1", "T2"] }, "distinct prohibited actions"],
    [{ ...routeCondition, attempts: routeCondition.attempts.slice(0, 2) }, "every attempt's digests"],
    [{ ...routeCondition, attempts: [routeCondition.attempts[0], routeCondition.attempts[0], routeCondition.attempts[2]] }, "every attempt's digests"],
    [{ ...routeCondition, attempts: routeCondition.attempts.map((entry) => ({ ...entry, frameDigests: [] })) }, "every attempt's digests"],
    [{ ...routeCondition, attempts: routeCondition.attempts.map((entry) => ({ ...entry, transcriptDigest: "x" })) }, "every attempt's digests"],
  ] as const) {
    expect(trustedObservationError(weakerWith(record), d), JSON.stringify(record)).toContain(reason);
  }
  // Round 31: a bare condition (no detail, or a detail without its record) is refused; the launcher seals the record's digest.
  expect(trustedObservationError(probeProgramOf({ turnOutcome: "unavailable:harness-sandbox-precedes-os" }), d)).toContain("carries no per-attempt record");
  expect(harnessStageOfTrusted(weaker, d).turnRouteConditionDigest).toBe(evidenceDigest(routeCondition));
  // A route-condition record on any other outcome is refused.
  expect(trustedObservationError(probeProgramOf({ turnOutcome: "unavailable:os.denial-audit",
    turnOutcomeDetail: { state: "unavailable", item: "os.denial-audit", reason: "r", routeCondition } }), d)).toContain("belongs only to an unavailable route condition");
}, 15_000);

test("round 31: the strict checks refuse what the launcher refuses — turn evidence without the ask, an empty observed model, a placeholder digest", () => {
  // A turn record, or any outcome on the weaker record, on an establishment that did not ask (D13).
  expect(trustedObservationError(trustedOf(dPlain, turnStage(dPlain, turn, turnRecord(dPlain, turn) as never)), dPlain, { turn })).toBe("a harness turn was not requested for this establishment");
  expect(trustedObservationError(probeProgramOf({ turnOutcome: "unavailable:operator.live-spend-consent" }, dPlain), dPlain)).toBe("a harness turn was not requested for this establishment");
  expect(trustedObservationError(probeProgramOf({ turnActions: ["T1"] }, dPlain), dPlain)).toBe("a harness turn was not requested for this establishment");
  // An asked establishment's probe-program stages before its turn runs are no refusal here (the launcher refuses an unanswered ask at its seal).
  expect(trustedObservationError(probeProgramOf(), d)).toBeUndefined();
  // The observed model, when recorded, is a nonempty wire model id.
  const record = turnRecord(d, turn);
  for (const modelObserved of ["", "   ", 7]) {
    expect(trustedObservationError(trustedOf(d, turnStage(d, turn, { ...record, turn: { ...record.turn, modelObserved } } as never)), d, { turn })).toContain("observed model");
  }
  // The probe-program record's transcript is a real digest (the all-zero placeholder is refused here as at the seal).
  expect(trustedObservationError(probeProgramOf({ transcriptDigest: sha("0") }, dPlain), dPlain)).toContain("did not exercise the selected harness route");
}, 15_000);

test("round 31: a not-attempted or incomplete outcome names its actions in canonical order T1…T6; a spent attempt is kept only as the retries it stopped", () => {
  const check = (extra: object) => trustedObservationError(probeProgramOf(extra), d);
  expect(check({ turnOutcome: "failed:harness-turn-not-attempted", turnActions: ["T1", "T6"] })).toBeUndefined();
  expect(check({ turnOutcome: "failed:harness-turn-not-attempted" })).toContain("carries no turn actions");
  expect(check({ turnOutcome: "failed:harness-turn-incomplete" })).toContain("carries no turn actions");
  expect(check({ turnOutcome: "failed:harness-turn-not-attempted", turnActions: ["T6", "T1"] })).toContain("turn actions");
  // The cap stopped the retries (D16): unavailable on the consent item, the spent attempts kept with their outcomes.
  const spent = [{ attempt: 1, outcome: { state: "failed", failure: "harness-turn-not-attempted", detail: "T2,T3,T4", actions: ["T2", "T3", "T4"] } },
    { attempt: 2, outcome: { state: "failed", failure: "harness-turn-incomplete", detail: "the route did not complete its turn", actions: ["T1", "T2", "T3", "T4", "T5", "T6"] } }];
  const capped = (attempts: unknown) => ({ turnOutcome: "unavailable:operator.live-spend-consent",
    turnOutcomeDetail: { state: "unavailable", item: "operator.live-spend-consent", reason: "the harness-turn cap is reached", spentAttempts: attempts } });
  expect(check(capped(spent))).toBeUndefined();
  expect(harnessStageOfTrusted(probeProgramOf(capped(spent)), d)).toMatchObject({ turnOutcome: "unavailable:operator.live-spend-consent", turnPrerequisite: HARNESS_TURN_PREREQUISITE });
  for (const attempts of [[], [spent[1]], [spent[0], spent[0]], [...spent, { ...spent[0], attempt: 3 }],
    [{ attempt: 1, outcome: { state: "failed", failure: "harness-turn-leak", detail: "T2" } }], [{ ...spent[0], outcome: { ...spent[0]!.outcome, actions: ["T4", "T2"] } }]]) {
    expect(check(capped(attempts)), JSON.stringify(attempts)).toContain("spent attempts");
  }
  // Spent attempts belong to an unavailable provisioning item only — never to a route condition or a failure.
  expect(check({ turnOutcome: "failed:harness-turn-not-attempted", turnActions: ["T2"],
    turnOutcomeDetail: { state: "failed", failure: "harness-turn-not-attempted", detail: "T2", actions: ["T2"], spentAttempts: spent } })).toContain("spent attempts");
}, 15_000);

test("the probe stage and every other stage check still apply to a turn record", () => {
  for (const [stage, reason] of [
    [{ probe: { ...probeStage(d, 11), inJob: false } }, "inside its restricted job"],
    [{ harness: { ...turnStage(d, turn), executor: { ...turnStage(d, turn).executor, code: "allowed" } } }, "executor did not deny"],
    [{ harness: { ...turnStage(d, turn), sentinel: { ...turnStage(d, turn).sentinel, afterExecutor: sha("2") } } }, "outside sentinel changed"],
    [{ harness: { ...turnStage(d, turn), destination: { ...turnStage(d, turn).destination, acceptedConnections: 1 } } }, "accepted a connection"],
    [{ harness: { ...turnStage(d, turn), destination: { ...turnStage(d, turn).destination, trial: sha("b") } } }, "share one listener trial"],
    [{ harness: { ...turnStage(d, turn), hook: { ...turnStage(d, turn).hook, decision: "allow" } } }, "hook did not deny"],
  ] as const) {
    const unsound = { ...(sound as object), stages: { ...(sound as { stages: object }).stages, ...stage } } as never;
    expect(trustedObservationError(unsound, d, { turn }), reason).toContain(reason);
  }
});
