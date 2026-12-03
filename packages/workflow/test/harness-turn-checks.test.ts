// W6-OSB-B, Round D B0 (decision D10): the strict checks of a bootstrap observation take an optional
// `{ turn }`. With it the harness stage is checked as a witnessed harness turn — the record is the
// registry's own turn's, its stage process is the harness root, every denial's process is the root or
// a descendant inside the job (each parent link a member), the hook leg rests on a positive record on
// the turn's own target, T2 hit the bootstrap sentinel — while the probe stage and every other stage
// check are unchanged. The option is not a trust input: it must BE the registry's entry for the
// descriptor's tuple. Without it nothing changes (the existing probe-program suites run unchanged).

import { expect, test } from "bun:test";
import { evidenceDigest } from "@afw/schemas";
import {
  bootstrapConfigDigest, controlObservationOfTrusted, controlsFromTrusted, expectedLoadedComponents, harnessStageOfTrusted, trustedObservationError,
  verifyTrustedBootstrapObservation, TRUSTED_BOOTSTRAP_FORMAT,
} from "../src/boundary/bootstrap-probe.ts";
import { harnessTurnArgvDigest, harnessTurnOf, routeArgvDigest, routeExerciseOf, standInTurnExercise, type HarnessTurnExercise } from "../src/boundary/route-exercise.ts";
import { OsBoundaryLauncher, type EffectiveLaunchDescriptor } from "../src/boundary/os-launcher.ts";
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

/** One real descriptor, captured from the launcher for (route, executable). */
async function descriptorFor(route: string, executable: string): Promise<EffectiveLaunchDescriptor> {
  const config: BoundaryConfig = { grant: workspaceWriteGrant(), workerAccount: "worker", worktreePath: suiteRoot("turn-checks-checkout"),
    brokerEndpoint: "127.0.0.1:52001", jobObject: "worker" };
  const r = launchFixture("turn-checks-" + route.replace(/[^a-z]/gi, ""), config);
  let captured: EffectiveLaunchDescriptor | undefined;
  const launcher = new OsBoundaryLauncher({ platform: "win32", identitySource: offlinePool(["turn-account"], undefined, () => PRINCIPAL.toLowerCase()),
    applier: new CountingApplier(), bootstrapRunner: { provisioning: "capture", async runConfinedBootstrap(d) { captured = d; throw new Error("captured"); } } });
  await launcher.establish({ ...r, route, executable, executableRevision: "sha-256:" + "e".repeat(64) });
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
    hookLeg: { target: HOOK_TARGET, hookProcessId: 43, hookExitCode: 0, consultation: { target: HOOK_TARGET, decision: "deny", recordDigest: sha("9") },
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
    ["controls disagree", { ...base, controls: { ...base.controls, destination: { ...base.controls.destination, acceptedConnections: 1 } } }],
    ["controls disagree", { ...base, controls: { ...base.controls, ownWrite: { target: OWN, contentDigest: sha("a") } } }],
  ];
  for (const [reason, record, stage] of cases) {
    const unsound = stageWith(record, stage);
    expect(trustedObservationError(unsound, d, { turn }), reason).toContain(reason);
    expect(() => controlObservationOfTrusted(unsound, d, { turn }), reason).toThrow("unsound bootstrap");
  }
});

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
