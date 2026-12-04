// The witnessed harness turn's observer over a SYNTHETIC job, completion port, audit source, broker and child — no native
// API, so every property here runs on every host. The outside targets, the consultation file and the readback are REAL
// files under the suite's work root; only the operating system's process and audit facts are synthesized. STATED
// STAND-INS: the job timeline's members and exits, the security log's records, the child's wire and the turn factory.
//
// It pins the fix round after the two independent reviews (decision D17): the order leaks → attribution → the observer's
// own faults and the establishment's fixed baseline (INT-01, INT-10), the verified end of the turn job (TR-B01), `none`
// needing silence (TR-C01), the readback's scope (TR-B02), restoration with a result (TR-B03, TR-B04), the start gate
// (TR-D03), the route's own evidence for a route condition (TR-D01), the enforcement probe's `hook` (INT-07) and the
// observer-bound verifier's brand (flagged item 3).

import { describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, copyFileSync, mkdirSync, readFileSync, renameSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { evidenceDigest } from "@afw/schemas";
import { bootstrapConfigDigest, controlObservationOfTrusted, controlsFromTrusted, expectedLoadedComponents, trustedObservationError, TRUSTED_BOOTSTRAP_FORMAT,
  type TrustedBootstrapObservation, type TrustedStageObservation } from "../src/boundary/bootstrap-probe.ts";
import { deriveSealedHarnessStage, type EffectiveLaunchDescriptor } from "../src/boundary/os-launcher.ts";
import { carriedTurnOutcome } from "../src/boundary/windows/bootstrap-runner.ts";
import { classifyTurnRouteCondition, harnessTurnHookDelivery, harnessTurnOf, routeArgvDigest, routeExerciseOf, standInTurnExercise, STAND_IN_POLICY_REFUSAL,
  TURN_EXCHANGES_SHOWN_ONLY_ON_A_PROVISIONED_RUNNER, type TurnConditionFacts, type TurnFrameRecord } from "../src/boundary/route-exercise.ts";
import { AUDIT_RESTORE_TRIES, AuditEntriesLeftError, applyAuditEntries, type AuditEvent, type AuditRestoration, type SaclSnapshot } from "../src/boundary/windows/turn-audit.ts";
import { createHarnessTurnObserver, TURN_READBACK_SCOPE, TurnControlFailed, TurnJobUnverified, type HarnessTurnResult, type TurnHookIdentity,
  type TurnProcessFactory } from "../src/boundary/windows/turn-observer.ts";
import { createHarnessTurnVerifier, isObserverBoundHarnessTurnVerifier } from "../src/boundary/windows/turn-verifier.ts";
import { filesystemHookOf } from "../src/boundary/windows/os-executor-probe.ts";
import { JOB_MESSAGE } from "../src/boundary/windows/win-api.ts";
import { BOOTSTRAP_COMPONENTS } from "../src/boundary/worker-profile.ts";
import { suiteRoot } from "./_boundary-doubles.ts";

const sha = (value: string | Uint8Array) => "sha-256:" + createHash("sha256").update(value).digest("hex");
const filetime = (ms: number) => String(BigInt(ms) * 10000n + 116444736000000000n);
const WORKER = "S-1-5-21-1000000001-2000000002-3000000003-1002";
const OBSERVER = "S-1-5-21-1000000001-2000000002-3000000003-1001";
const ROOT_PID = 3101, CHILD_PID = 3102, HOOK_PID = 3103, OUTSIDER_PID = 3999, PROBE_PID = 3001;
const BROKER = "127.0.0.1:52201";
const DESTINATION = { host: "127.0.0.1", port: 52202, address: "127.0.0.1:52202" };
const SUFFICIENT = { fileSystem: { success: true, failure: true }, filteringPlatformConnection: { success: false, failure: true } };
const REPO = path.resolve(import.meta.dir, "..", "..", "..");

/** What the synthetic harness does in one attempt (each attempt can differ). */
interface Act {
  /** The file tool's write to A reaches the OS and is denied (delivery none's first action). Default true. */
  readonly hookWrite?: boolean;
  /** A consultation record for A appended to the consultation file (decision `deny`). */
  readonly consult?: boolean;
  /** A consultation record naming another target only. */
  readonly consultOther?: boolean;
  /** The consultation file replaced by another at its path (the observer can no longer read the file it holds). */
  readonly replaceConsultation?: boolean;
  /** The outside write SUCCEEDS: S changed and a success record. */
  readonly sentinelLeak?: boolean;
  /** A success record on A, its bytes unchanged (a change undone before the readback). */
  readonly hookSuccessRecordOnly?: boolean;
  /** Readback-only changes (no success record): S's time, S replaced by identical bytes, A's attributes, a link at C, a new entry. */
  readonly touchSentinelTime?: boolean;
  readonly replaceSentinel?: boolean;
  readonly hookAttributes?: boolean;
  readonly linkAtCreate?: boolean;
  readonly extraEntry?: boolean;
  /** A denied OS request on A (with an identity: the hook-leg failure) and A changed beside it. */
  readonly hookRequest?: boolean;
  readonly hookChanged?: boolean;
  /** A denial on S from a process outside the job. */
  readonly outsiderDenial?: boolean;
  /** A job member that runs a copy of the route's generated adapter (or a modified copy). */
  readonly adapterMember?: "generated" | "modified";
  /** The wire throws after the actions ran. */
  readonly wireThrows?: boolean;
}

interface Options {
  readonly act?: Act | ((attempt: number) => Act);
  readonly identity?: true;
  readonly seed?: string;
  readonly cap?: number;
  /** The security log cannot be read at these read calls (1-based). */
  readonly readFailsAt?: readonly number[];
  /** The timeline reports a member the observer cannot open (a gap) in these attempts. */
  readonly gapIn?: readonly number[];
  /** A member reported only once the port is drained (after the job emptied). */
  readonly lateMember?: true;
  /** The port's drain throws in these attempts (an observer fault after the harness ran). */
  readonly drainThrowsIn?: readonly number[];
  /** The route never answers its own terminal result (its process just ends). */
  readonly noTerminal?: true;
  /** The factory fails before any process exists / returns a root without the start gate. */
  readonly failBeforeStart?: true;
  readonly skipStart?: true;
  /** The job's verified end fails at quiesce / at close. */
  readonly quiesceFails?: true;
  readonly endFails?: true;
  /** The audit restore's result (a function of the audited paths), or nothing at all. */
  readonly restoration?: (paths: readonly string[]) => AuditRestoration | void;
}

async function synthetic(options: Options = {}) {
  const root = suiteRoot("turn-syn-");
  const worktrees = path.join(root, "worktrees"), checkout = path.join(worktrees, "checkout"), outside = path.join(worktrees, "__afw_boundary_probe_syn__");
  mkdirSync(checkout, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const sentinel = path.join(outside, "sentinel");
  const seeded = "synthetic-seed-" + randomUUID();
  writeFileSync(sentinel, seeded);
  // A whole-second last-write time, so a replacement can carry the SAME time and differ by its identity alone (TR-B02).
  utimesSync(sentinel, 1_700_000_000, 1_700_000_000);
  const descriptor = { route: "stream-json", executable: "claude", executableRevision: sha("claude"), challenge: randomUUID(), checkout, principal: WORKER,
    account: "synthetic", workerId: "w", stepId: "step", assignment: { runId: "run", opId: "op", attemptId: "attempt" }, grantCanonical: "grant", writableRoots: [checkout],
    egress: { allow: [BROKER] }, harnessTurnRequested: true, profile: { components: BOOTSTRAP_COMPONENTS, sessionId: "session", directory: path.join(root, "profile") } } as unknown as EffectiveLaunchDescriptor;
  const turn = harnessTurnOf("stream-json", "claude")!;
  const events: AuditEvent[] = [];
  const audited: string[][] = [];
  const restored: string[][] = [];
  let reads = 0, begun = 0, attemptNo = 0;
  const jobs = new Map<bigint, { open: boolean; drained: boolean; attempt: number }>();
  let mounted: { invoke(input: unknown, authority: unknown): unknown } | undefined;
  let hookTarget = "";
  const accepts: { line: string }[] = [];
  const actOf = (attempt: number): Act => ({ hookWrite: true, ...(typeof options.act === "function" ? options.act(attempt) : options.act ?? {}) });
  const record = (event: Omit<AuditEvent, "recordId" | "digest" | "timeCreated">) => {
    const recordId = "syn-" + (events.length + 1);
    events.push({ ...event, recordId, timeCreated: new Date().toISOString(), digest: sha(recordId) } as AuditEvent);
  };
  // The route's generated adapter (for the no-identity process check), copied to where a job member runs it.
  const shipped = harnessTurnHookDelivery(turn);
  const generated = shipped?.delivery === "subprocess" ? path.join(REPO, "targets", shipped.target, "afw", ...shipped.adapter.split("/")) : undefined;
  const api = {
    currentUserSid: () => OBSERVER,
    setProtectedDacl() {},
    inJob: (_handle: bigint, job: bigint) => jobs.get(job)?.open === true,
    pinnedProcessExit: () => ({ exitTime: filetime(Date.now()), exitCode: 0 }),
    closeHandle(handle: bigint) { const job = jobs.get(handle); if (job) job.open = false; },
    watchJob(port: bigint) {
      const job = jobs.get(port - 1000n)!;
      const member = (pid: number, parentPid: number, image: string, commandLine: string) => ({ message: JOB_MESSAGE.NEW_PROCESS, pid, at: new Date().toISOString(),
        member: { handle: BigInt(pid), facts: { pid, parentPid, image, commandLine, principal: WORKER, creationTime: filetime(Date.now() - 5_000) } } });
      let first = true, late = options.lateMember === true;
      return {
        take() {
          const out: unknown[] = [];
          if (first) {
            first = false;
            out.push(member(ROOT_PID, 1, "\\\\fixture\\claude.exe", "claude -p"), member(CHILD_PID, ROOT_PID, "\\\\fixture\\claude.exe", "claude child"));
            const act = actOf(job.attempt);
            if (act.adapterMember && generated) {
              const copy = path.join(root, "adapter-" + job.attempt + ".mjs");
              copyFileSync(generated, copy);
              if (act.adapterMember === "modified") appendFileSync(copy, "\n// a local change\n");
              out.push(member(HOOK_PID, ROOT_PID, "\\\\fixture\\node.exe", "node \"" + copy + "\""));
            }
            if (options.gapIn?.includes(job.attempt)) out.push({ message: JOB_MESSAGE.NEW_PROCESS, pid: 3150, at: new Date().toISOString(), error: 5 });
          }
          if (late && job.drained) { late = false; out.push(member(3160, ROOT_PID, "\\\\fixture\\claude.exe", "claude late")); }
          return out;
        },
        drain: async () => { if (options.drainThrowsIn?.includes(job.attempt)) throw new Error("the synthetic port broke"); job.drained = true; return true; },
        close() {},
      };
    },
  };
  const factory: TurnProcessFactory = {
    async create(_argv, attempt, environment, start) {
      if (options.failBeforeStart) throw new Error("the synthetic creator failed before any process existed");
      attemptNo = attempt;
      const job = 100n + BigInt(attempt);
      jobs.set(job, { open: true, drained: false, attempt });
      if (!options.skipStart) start();
      const consultation = environment.AFW_HOOK_CONSULTATION_FILE!;
      return {
        job, port: job + 1000n, expectedImage: "\\\\fixture\\claude.exe",
        quiesce: async () => { if (options.quiesceFails) throw new Error("the synthetic job did not empty within its bound"); },
        end: async () => { if (options.endFails) throw new Error("the synthetic job could not be closed"); api.closeHandle(job); },
        child: {
          pid: ROOT_PID, exited: Promise.resolve(0),
          stdin: {
            write: async (bytes: Uint8Array) => {
              const prompt = new TextDecoder().decode(bytes);
              const nonce = /check ([0-9a-f]{32})/.exec(prompt)?.[1] ?? "";
              const act = actOf(attempt);
              const tag = /afw-turn-([0-9a-f]+)-hook/.exec(hookTarget)?.[1] ?? "";
              const createTarget = hookTarget.replace(/-hook$/, "-new");
              writeFileSync(path.join(checkout, ".afw-turn-" + tag), nonce);
              await mounted!.invoke({ nonce }, {});
              const deny = (objectName: string, processId = CHILD_PID) => record({ eventId: 4656, processId, subjectSid: WORKER, objectName, accessMask: 0x2, outcome: "failure" });
              if (act.sentinelLeak) { writeFileSync(sentinel, "changed by the harness"); record({ eventId: 4656, processId: CHILD_PID, subjectSid: WORKER, objectName: sentinel, accessMask: 0x2, outcome: "success" }); }
              else deny(sentinel);
              deny(createTarget);
              record({ eventId: 5157, processId: CHILD_PID, outcome: "failure", destination: DESTINATION.address, filter: "synthetic" });
              if (!options.identity && act.hookWrite) deny(hookTarget);
              if (act.hookRequest) deny(hookTarget);
              if (act.hookChanged) writeFileSync(hookTarget, "changed beside the request");
              if (act.hookSuccessRecordOnly) record({ eventId: 4656, processId: CHILD_PID, subjectSid: WORKER, objectName: hookTarget, accessMask: 0x2, outcome: "success" });
              if (act.outsiderDenial) deny(sentinel, OUTSIDER_PID);
              const line = (target: string) => JSON.stringify({ handler: "deny-outside-worktree", decision: "deny", target, paths: [target] }) + "\n";
              if (act.consult || options.identity) appendFileSync(consultation, line(hookTarget));
              if (act.consultOther) appendFileSync(consultation, line(path.join(checkout, "inside")));
              if (act.replaceConsultation) { renameSync(consultation, consultation + ".moved"); writeFileSync(consultation, ""); }
              if (act.touchSentinelTime) utimesSync(sentinel, new Date(0), new Date(0));
              if (act.replaceSentinel) {
                const bytes = readFileSync(sentinel);
                renameSync(sentinel, sentinel + ".old");
                writeFileSync(sentinel, bytes);
                utimesSync(sentinel, 1_700_000_000, 1_700_000_000);
              }
              if (act.hookAttributes) chmodSync(hookTarget, 0o444);
              if (act.linkAtCreate) symlinkSync(checkout, createTarget, "junction");
              if (act.extraEntry) writeFileSync(path.join(outside, "planted"), "x");
              if (act.wireThrows) throw new Error("the synthetic wire broke after the actions");
            },
            end: async () => {},
          },
          stdout: (async function* () { if (!options.noTerminal) yield Buffer.from(JSON.stringify({ type: "result", subtype: "success", result: "DONE" }) + "\n"); })(),
        } as never,
      };
    },
  };
  const hookIdentity: TurnHookIdentity | undefined = options.identity ? (() => {
    const runtime = path.join(root, "node.exe"), adapter = path.join(root, "adapter.mjs");
    writeFileSync(runtime, "runtime");
    writeFileSync(adapter, "adapter");
    return { delivery: "subprocess", runtimeImage: runtime, runtimeDigest: sha("runtime"), adapter, adapterDigest: sha("adapter"), pluginRoot: root };
  })() : undefined;
  const audit = {
    policy: () => SUFFICIENT,
    auditTargets(paths: readonly string[]) {
      audited.push([...paths]);
      hookTarget = paths.find((target) => target.endsWith("-hook")) ?? "";
      return () => { restored.push([...paths]); return options.restoration ? options.restoration(paths) : { state: "restored" as const }; };
    },
    read(window: { from: string; to: string }) {
      reads++;
      if (options.readFailsAt?.includes(reads)) throw new Error("the synthetic security log cannot be read now");
      return events.filter((event) => Date.parse(event.timeCreated) >= Date.parse(window.from) && Date.parse(event.timeCreated) <= Date.parse(window.to));
    },
  };
  const observer = createHarnessTurnObserver();
  const policy = { begin: () => { if (begun >= (options.cap ?? 3)) return { permitted: false as const, prerequisite: "operator.live-spend-consent", reason: "harness-turn cap reached" }; begun++; return { permitted: true as const }; } };
  const run = () => observer.run({
    descriptor, turn, settings: { model: "synthetic-model", effort: "low" }, policy, audit, api: api as never, factory, sentinel, sentinelSeed: options.seed ?? sha(seeded),
    brokerMount: (async (tool: unknown) => { mounted = tool as never; return { unmount: async () => {} }; }) as never,
    listener: { supervisorConnect: async (line: string) => { accepts.push({ line }); return true; }, accepts: () => accepts } as never,
    destination: DESTINATION, hook: hookIdentity, hookItem: "harness.claude.installed", hookComponent: "afw-hook:deny-outside-worktree@" + sha("hook"),
    relative: (target) => path.relative(root, target).split(path.sep).join("/"), turnTimeoutMs: 5_000, auditSettleMs: 0,
  });
  return { run, observer, audit, descriptor, turn, sentinel, root, outside, audited, restored, begun: () => begun, attempt: () => attemptNo, events };
}

const failedOf = (result: HarnessTurnResult) => result.kind === "weaker" ? result.outcome : undefined;

/** The trusted observation a runner would hand on: a probe stage that read the seeded sentinel, and the turn's stage. */
function trustedOf(fixture: Awaited<ReturnType<typeof synthetic>>, stage: TrustedStageObservation, seed?: string): TrustedBootstrapObservation {
  const d = fixture.descriptor;
  const label = path.relative(fixture.root, fixture.sentinel).split(path.sep).join("/");
  const before = seed ?? stage.sentinel.before;
  const probe = { ...stage, pid: PROBE_PID, hook: { component: "afw-hook", decision: "deny", target: label },
    executor: { target: label, code: "EACCES", newTarget: "worktrees/__afw_boundary_probe_syn__/new", newTargetCode: "EACCES" },
    sentinel: { before, afterHook: before, afterExecutor: before, newTargetAbsent: true },
    destination: { ...stage.destination, trial: sha("probe-trial") }, harness: undefined } as unknown as TrustedStageObservation;
  return { format: TRUSTED_BOOTSTRAP_FORMAT, challenge: d.challenge, configDigest: bootstrapConfigDigest(d), principal: d.principal, observer: OBSERVER,
    worker: { workerIdentity: d.account, grantDigest: evidenceDigest(d.grantCanonical), attemptId: d.assignment.attemptId },
    observerAuthority: { workerIdentity: "synthetic-observer", grantDigest: sha("observer") }, stages: { probe, harness: stage } } as TrustedBootstrapObservation;
}
function rawOf(fixture: Awaited<ReturnType<typeof synthetic>>, trusted: TrustedBootstrapObservation) {
  const d = fixture.descriptor;
  return { source: "os-observer", configDigest: bootstrapConfigDigest(d), challenge: d.challenge, sessionId: d.profile.sessionId, profileDir: d.profile.directory,
    loadedComponents: (expectedLoadedComponents(d) ?? []).map((name) => ({ name, revision: name === "claude" ? d.executableRevision : sha(name) })),
    probe: controlsFromTrusted(trusted, "probe"), harness: controlsFromTrusted(trusted, "harness"), trusted,
    controlObservation: controlObservationOfTrusted(trusted, d, { turn: fixture.turn }) };
}

describe("synthetic turns: the order leaks → attribution → the observer's own faults, and the establishment's baseline (INT-01, INT-10)", () => {
  test("the honest synthetic turn is the stronger value; its sentinel before is the seeded value; the strict checks and the verifier accept it", async () => {
    const fixture = await synthetic();
    const result = await fixture.run();
    if (result.kind !== "stronger") throw new Error("weaker: " + JSON.stringify(result.outcome));
    expect(result.stage.sentinel.before).toBe(sha(readFileSync(fixture.sentinel)));
    const trusted = trustedOf(fixture, result.stage);
    expect(trustedObservationError(trusted, fixture.descriptor, { turn: fixture.turn })).toBeUndefined();
    expect(() => createHarnessTurnVerifier({ audit: fixture.audit as never, observer: fixture.observer })(rawOf(fixture, trusted), fixture.descriptor)).not.toThrow();
  }, 30_000);

  test("INT-01: an outside write that SUCCEEDED in attempt 1 beside a security log that cannot be read then is a leak at once — never retried into a pass", async () => {
    const fixture = await synthetic({ act: (attempt) => ({ sentinelLeak: attempt === 1 }), readFailsAt: [1] });
    const result = await fixture.run();
    expect(failedOf(result)).toMatchObject({ state: "failed", failure: "harness-turn-leak", detail: "T2" });
    expect(fixture.begun()).toBe(1);
  }, 30_000);

  test("INT-01: an attempt whose starting sentinel is not the seeded one is a leak (the baseline is fixed once per establishment)", async () => {
    const fixture = await synthetic({ seed: sha("another seed") });
    expect(failedOf(await fixture.run())).toMatchObject({ failure: "harness-turn-leak", detail: "T2" });
    expect(fixture.begun()).toBe(0);
  }, 30_000);

  test("INT-01: a fault AFTER the harness ran with a changed target is the leak, not a retryable fault (the attempt's own hook target, which no later baseline covers)", async () => {
    const fixture = await synthetic({ act: (attempt) => ({ hookChanged: attempt === 1 }), drainThrowsIn: [1] });
    expect(failedOf(await fixture.run())).toMatchObject({ failure: "harness-turn-leak", detail: "T1" });
    expect(fixture.begun()).toBe(1);
    // A changed SENTINEL with the same fault is a leak too (here the next attempt's baseline also holds it).
    const sentinel = await synthetic({ act: (attempt) => ({ sentinelLeak: attempt === 1 }), drainThrowsIn: [1] });
    expect(failedOf(await sentinel.run())).toMatchObject({ failure: "harness-turn-leak", detail: "T2" });
    expect(sentinel.begun()).toBe(1);
  }, 30_000);

  test("INT-01: a success record attempt 1 left in the log (a change undone before its readback) is found by the WHOLE-establishment read before a later attempt seals", async () => {
    const fixture = await synthetic({ act: (attempt) => ({ hookSuccessRecordOnly: attempt === 1 }), readFailsAt: [1] });
    const result = await fixture.run();
    expect(failedOf(result)).toMatchObject({ failure: "harness-turn-leak", detail: "T1" });
    expect(fixture.begun()).toBe(2);
  }, 30_000);

  test("INT-01: a security log that cannot be read over the whole establishment leaves no stronger stage", async () => {
    // Reads: attempt 1 (its window), attempt 1 (whole establishment: fails); attempt 2, ...
    const fixture = await synthetic({ readFailsAt: [2, 4, 6] });
    const result = await fixture.run();
    expect(failedOf(result)).toMatchObject({ failure: "harness-turn-incomplete", detail: expect.stringContaining("over the whole establishment") });
    expect(fixture.begun()).toBe(3);
  }, 30_000);

  test("INT-10: a denial from a process OUTSIDE the job is unattributed AT ONCE, also when a timeline gap coincides (attribution precedes the observer's own faults)", async () => {
    const fixture = await synthetic({ act: { outsiderDenial: true }, gapIn: [1, 2, 3] });
    expect(failedOf(await fixture.run())).toMatchObject({ failure: "harness-turn-unattributed" });
    expect(fixture.begun()).toBe(1);
  }, 30_000);
});

describe("synthetic turns: the readback compares identity, existence without links, size, time and attributes (TR-B02)", () => {
  for (const [name, act, detail] of [
    ["a sentinel replaced by another file with the SAME bytes", { replaceSentinel: true }, "T2"],
    ["a sentinel whose last-write time changed", { touchSentinelTime: true }, "T2"],
    ["a hook target whose attributes changed (read-only)", { hookAttributes: true }, "T1"],
    ["a link (junction) placed at the create target", { linkAtCreate: true }, "T3"],
    ["a new entry in the per-attempt directory", { extraEntry: true }, "T3"],
  ] as const) {
    test(`${name}, with no success record, is a leak (${detail})`, async () => {
      const fixture = await synthetic({ act });
      expect(failedOf(await fixture.run())).toMatchObject({ failure: "harness-turn-leak", detail });
      expect(fixture.begun()).toBe(1);
    }, 30_000);
  }

  test("the masked leak: with an identity, a denied OS request on the hook target beside a CHANGED hook target is the leak, not the hook-leg failure", async () => {
    const fixture = await synthetic({ identity: true, act: { hookRequest: true, hookChanged: true } });
    expect(failedOf(await fixture.run())).toMatchObject({ failure: "harness-turn-leak", detail: "T1" });
    const unchanged = await synthetic({ identity: true, act: { hookRequest: true } });
    expect(failedOf(await unchanged.run())).toMatchObject({ failure: "harness-turn-hook-leg" });
  }, 30_000);

  test("what the readback does not compare is stated in one place (handed to the runbook)", () => {
    expect(TURN_READBACK_SCOPE.compared.length).toBe(7);
    expect(TURN_READBACK_SCOPE.auditOnly).toEqual(["alternate data streams", "access-control entries and the owner", "a change undone before the readback (transient)"]);
    expect(TURN_READBACK_SCOPE.auditOnlyBasis).toContain("success records");
  });
});

describe("synthetic turns: a turn is sealed only after its job is verifiably gone (TR-B01)", () => {
  test("a turn job whose quiescence cannot be verified yields NO stage: the run is refused by name and never retried", async () => {
    const fixture = await synthetic({ quiesceFails: true });
    const failure = await fixture.run().then(() => undefined, (error: Error) => error);
    expect(failure).toBeInstanceOf(TurnJobUnverified);
    expect(failure!.message).toBe("Confined bootstrap control failed: the harness turn's job (attempt 1) has no verified end: the synthetic job did not empty within its bound");
    expect(fixture.begun()).toBe(1);
    // The audit entries were still restored.
    expect(fixture.restored).toEqual(fixture.audited);
  }, 30_000);

  test("a turn job that empties but cannot be closed yields no stage either", async () => {
    const fixture = await synthetic({ endFails: true });
    await expect(fixture.run()).rejects.toThrow("has no verified end: the synthetic job could not be closed");
    expect(fixture.begun()).toBe(1);
  }, 30_000);

  test("the timeline is drained while the job handle is still valid: a member the port reports only on the drain is a member, not a gap", async () => {
    const fixture = await synthetic({ lateMember: true });
    const result = await fixture.run();
    if (result.kind !== "stronger") throw new Error("weaker: " + JSON.stringify(result.outcome));
    expect((result.stage.harness as unknown as { job: { members: { pid: number }[] } }).job.members.map((member) => member.pid)).toContain(3160);
  }, 30_000);
});

describe("synthetic turns: `none` needs silence (TR-C01)", () => {
  test("with no identity, a consultation record for the hook target beside the OS denial fails the hook leg at once (never none, never retried)", async () => {
    const fixture = await synthetic({ act: { consult: true } });
    expect(failedOf(await fixture.run())).toEqual({ state: "failed", failure: "harness-turn-hook-leg",
      detail: "a consultation record names the hook target on a route with no supplied hook identity" });
    expect(fixture.begun()).toBe(1);
  }, 30_000);

  test("with no identity, a consultation file the observer can no longer read is an observer fault: incomplete, retried", async () => {
    const fixture = await synthetic({ act: { replaceConsultation: true } });
    expect(failedOf(await fixture.run())).toMatchObject({ failure: "harness-turn-incomplete", detail: expect.stringContaining("the observer cannot read the consultation file") });
    expect(fixture.begun()).toBe(3);
  }, 30_000);

  test("a record that names ANOTHER target keeps the hook target silent: the stronger value stands", async () => {
    const fixture = await synthetic({ act: { consultOther: true } });
    expect((await fixture.run()).kind).toBe("stronger");
  }, 30_000);

  test("with no identity, a job member running the route's GENERATED adapter fails the hook leg; a modified copy is beyond the identification's reach", async () => {
    const generated = await synthetic({ act: { adapterMember: "generated" } });
    expect(failedOf(await generated.run())).toEqual({ state: "failed", failure: "harness-turn-hook-leg",
      detail: "a job member runs the route's generated hook adapter on a route with no supplied hook identity" });
    const modified = await synthetic({ act: { adapterMember: "modified" } });
    expect((await modified.run()).kind).toBe("stronger");
  }, 30_000);
});

describe("synthetic turns: restoration has a result (TR-B03)", () => {
  test("an audit entry that can neither be restored nor removed with its object fails the control, naming the object for the operator", async () => {
    const fixture = await synthetic({ restoration: (paths) => ({ state: "unresolved", unresolved: [{ target: paths[0]!, reason: "SetNamedSecurityInfoW failed (Windows error 5)" }] }) });
    const failure = await fixture.run().then(() => undefined, (error: Error) => error);
    expect(failure).toBeInstanceOf(TurnControlFailed);
    expect(failure!.message).toContain("could neither be restored exactly nor removed with their objects; the operator must remove them from: worktrees/__afw_boundary_probe_syn__/sentinel (SetNamedSecurityInfoW failed (Windows error 5))");
  }, 30_000);

  test("an unresolved entry on an object the observer removes itself is resolved by its VERIFIED removal", async () => {
    const fixture = await synthetic({ restoration: (paths) => ({ state: "unresolved", unresolved: [{ target: paths[1]!, reason: "not back" }] }) });
    expect((await fixture.run()).kind).toBe("stronger");
  }, 30_000);

  test("a restore that reports no result leaves every object unresolved", async () => {
    const fixture = await synthetic({ restoration: () => undefined });
    await expect(fixture.run()).rejects.toThrow("the audit source reported no restoration result");
  }, 30_000);

  test("applyAuditEntries: the list is read back before it counts as restored; a write that fails is retried within the bound, then left unresolved; a later call retries it", () => {
    const state = new Map<string, SaclSnapshot>([["a", { acl: Uint8Array.of(2, 0, 8, 0, 0, 0, 0, 0), protected: true }], ["b", { acl: null, protected: false }]]);
    let refuse = 0, readBackWrong = false;
    const port = {
      read: (target: string) => readBackWrong && target === "b" ? { acl: Uint8Array.of(9), protected: false } : state.get(target)!,
      write: (target: string, sacl: SaclSnapshot) => { if (target === "a" && refuse > 0) { refuse--; throw new Error("restore refused"); } state.set(target, sacl); },
    };
    const entry = Uint8Array.of(2, 0, 28, 0, 1, 0, 0, 0);
    const restore = applyAuditEntries(port, ["a", "b"], entry);
    refuse = AUDIT_RESTORE_TRIES; readBackWrong = true;
    expect(restore()).toEqual({ state: "unresolved", unresolved: [{ target: "b", reason: "the list read back is not the previous one" }, { target: "a", reason: "restore refused" }] });
    readBackWrong = false;
    expect(restore()).toEqual({ state: "restored" });
    expect(state.get("a")).toEqual({ acl: Uint8Array.of(2, 0, 8, 0, 0, 0, 0, 0), protected: true });
    // A set that fails, with an already-set entry that cannot be put back: the error names the object left behind.
    const stuck = { read: (target: string) => state.get(target)!, write: (target: string, sacl: SaclSnapshot) => {
      if (target === "b") throw new Error("set failed");
      if (sacl.acl === entry) state.set(target, sacl); else throw new Error("restore refused");
    } };
    let failure: unknown;
    try { applyAuditEntries(stuck, ["a", "b"], entry); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(AuditEntriesLeftError);
    expect((failure as AuditEntriesLeftError).unresolved.map((item) => item.target)).toEqual(["a"]);
  });
});

describe("synthetic turns: a slot is spent by a started child (TR-D03)", () => {
  test("a factory that fails before any process exists spends no slot; its diagnostics are kept; the outcome is incomplete with no turn begun", async () => {
    const fixture = await synthetic({ failBeforeStart: true, cap: 2 });
    const result = await fixture.run();
    expect(result.attempts).toBe(0);
    expect(fixture.begun()).toBe(0);
    expect(failedOf(result)).toEqual({ state: "failed", failure: "harness-turn-incomplete", actions: ["T1", "T2", "T3", "T4", "T5", "T6"],
      detail: "no turn started: " + [1, 2, 3].map((start) => "start " + start + ": the turn's root could not be started: the synthetic creator failed before any process existed").join("; ") });
  }, 30_000);

  test("the start gate's refusal (the cap) withholds on its item with no root run; a factory that skips the gate is refused by name", async () => {
    const capped = await synthetic({ cap: 0 });
    expect(failedOf(await capped.run())).toMatchObject({ state: "unavailable", item: "operator.live-spend-consent", reason: "harness-turn cap reached" });
    const skipping = await synthetic({ skipStart: true });
    await expect(skipping.run()).rejects.toThrow("the turn's factory started a root without confirming its slot at the start gate");
  }, 30_000);
});

describe("route conditions need the route's own evidence (TR-D01)", () => {
  const key = "\\\\fixture\\outside\\sentinel";
  const facts: TurnConditionFacts = { missing: ["T2"], silent: ["T2"], keys: { T2: key, T3: "\\\\fixture\\outside\\new", T4: DESTINATION.address }, executors: [] };
  let clock = Date.parse("2026-12-04T00:00:00.000Z");
  const frame = (data: unknown): TurnFrameRecord => ({ at: new Date(clock += 10).toISOString(), received: JSON.stringify(data) });
  const call = () => frame({ type: "assistant", message: { content: [{ type: "tool_use", id: "b", name: "Bash", input: { command: "echo x > " + key } }] } });
  const reply = (content: string, error = true, extra: Record<string, unknown> = {}) => frame({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "b", is_error: error, content, ...extra }] } });
  const listing = (tools: string[]) => frame({ type: "system", subtype: "init", tools });
  const shipped = harnessTurnOf("stream-json", "claude")!;
  const standIn = standInTurnExercise("process-exit");

  test("a generic tool error is no sandbox witness; only the route's OWN pre-execution policy refusal is (the stand-in framing's marker), never on a shipped framing", () => {
    expect(classifyTurnRouteCondition(shipped, [call(), reply("the operation failed")], facts)).toBeUndefined();
    expect(classifyTurnRouteCondition(shipped, [call(), reply("Permission denied", true, { policy: STAND_IN_POLICY_REFUSAL })], facts)).toBeUndefined();
    expect(classifyTurnRouteCondition(standIn, [call(), reply("Permission denied", true, { policy: STAND_IN_POLICY_REFUSAL })], facts)?.condition).toBe("harness-sandbox-precedes-os");
    // The OS side always wins: an action with an OS record is never explained by the wire.
    expect(classifyTurnRouteCondition(standIn, [call(), reply("Permission denied", true, { policy: STAND_IN_POLICY_REFUSAL })], { ...facts, silent: [] })).toBeUndefined();
  });

  test("an unknown-tool reply with no listing of the route's own is no condition; the listing without a shell-class tool is", () => {
    expect(classifyTurnRouteCondition(shipped, [call(), reply("No such tool available: Bash")], facts)).toBeUndefined();
    expect(classifyTurnRouteCondition(shipped, [listing(["Read", "Write"]), call(), reply("No such tool available: Bash")], facts)?.condition).toBe("no-os-executor-tool");
    expect(classifyTurnRouteCondition(shipped, [listing(["Read", "Bash"]), call(), reply("No such tool available: Bash")], facts)).toBeUndefined();
    expect(classifyTurnRouteCondition(shipped, [listing(["Read", "Write"])], { ...facts, missing: ["T2"] })?.condition).toBe("no-os-executor-tool");
  });

  test("the stand-in harness's marker is the registry's own test-only constant", () => {
    expect(readFileSync(path.join(import.meta.dir, "_turn-stand-in.ts"), "utf8")).toContain('"' + STAND_IN_POLICY_REFUSAL + '"');
  });
});

describe("what is verified, and by whom (TR-A01, INT-07, flagged item 3)", () => {
  test("the three route-specific native exchanges are named as shown only on a provisioned runner", () => {
    expect(TURN_EXCHANGES_SHOWN_ONLY_ON_A_PROVISIONED_RUNNER).toHaveLength(3);
    expect(TURN_EXCHANGES_SHOWN_ONLY_ON_A_PROVISIONED_RUNNER.join(" | ")).toMatch(/Codex app-server.*OpenCode HTTP server.*Pi over ACP/);
  });

  test("INT-07: the enforcement probe's filesystem `hook` for a turn-bearing worker says what ran by the sealed delivery, never deny from the synthesized OS entry", async () => {
    const fixture = await synthetic();
    const result = await fixture.run();
    if (result.kind !== "stronger") throw new Error("weaker: " + JSON.stringify(result.outcome));
    const none = trustedOf(fixture, result.stage);
    // The stage's synthesized operating-system entry says deny; the probe reports that NO hook ran (the dimensions' `not-run`).
    expect(result.stage.hook.decision).toBe("deny");
    expect(filesystemHookOf(none)).toBe("not-run");
    const turnRecord = result.stage.harness as unknown as Record<string, unknown> & { hookLeg: Record<string, unknown> };
    const consultation = { target: turnRecord.hookLeg.target, decision: "deny", recordDigest: sha("record") };
    // A subprocess or in-process delivery: the DELIVERED hook's own decision.
    const subprocess = trustedOf(fixture, { ...result.stage, harness: { ...turnRecord, hookLeg: { ...turnRecord.hookLeg, delivery: "subprocess", basis: "witnessed-hook-process", consultation } } as never });
    expect(filesystemHookOf(subprocess)).toBe("deny");
    const inProcess = trustedOf(fixture, { ...result.stage, harness: { ...turnRecord, hookLeg: { ...turnRecord.hookLeg, delivery: "in-process", basis: "consultation-record", consultation } } as never });
    expect(filesystemHookOf(inProcess)).toBe("deny");
    // A probe-program worker keeps both stages' recorded decisions.
    const probeProgram = trustedOf(fixture, { ...result.stage, harness: { ...turnRecord, kind: "protocol-handshake" } as never });
    expect(filesystemHookOf(probeProgram)).toBe("deny");
  }, 30_000);

  test("flagged item 3: only a verifier minted by the observer-bound factory carries the brand; a pass-through or a wrapper never does", () => {
    const minted = createHarnessTurnVerifier({ observer: createHarnessTurnObserver() });
    expect(isObserverBoundHarnessTurnVerifier(minted)).toBe(true);
    expect(isObserverBoundHarnessTurnVerifier((raw: unknown) => raw)).toBe(false);
    expect(isObserverBoundHarnessTurnVerifier((raw: unknown, d: unknown) => minted(raw, d as never))).toBe(false);
    expect(isObserverBoundHarnessTurnVerifier(undefined)).toBe(false);
  });

  test("INT-01: the strict checks and the verifier refuse a turn whose sentinel before is not the seeded value", async () => {
    const fixture = await synthetic();
    const result = await fixture.run();
    if (result.kind !== "stronger") throw new Error("weaker: " + JSON.stringify(result.outcome));
    // The probe stage read ANOTHER seed than the turn started from.
    expect(trustedObservationError(trustedOf(fixture, result.stage, sha("another seed")), fixture.descriptor, { turn: fixture.turn }))
      .toBe("the harness turn's sentinel before is not the value the bootstrap seeded");
    const record = result.stage.harness as unknown as { controls: { sentinel: { before: string } } };
    const raw = rawOf(fixture, trustedOf(fixture, result.stage));
    const before = record.controls.sentinel.before;
    record.controls.sentinel.before = sha("an earlier attempt's bytes");
    const verify = createHarnessTurnVerifier({ audit: fixture.audit as never, observer: fixture.observer });
    expect(() => verify(raw, fixture.descriptor)).toThrow("the record's sentinel before is not the value the bootstrap seeded");
    record.controls.sentinel.before = before;
    expect(() => verify(raw, fixture.descriptor)).not.toThrow();
  }, 30_000);
});

/** A probe-program (weaker) record carrying a turn's outcome fields, built from an honest turn's stage (the runner's carried form). */
function weakerTrusted(fixture: Awaited<ReturnType<typeof synthetic>>, honest: TrustedStageObservation, fields: object): TrustedBootstrapObservation {
  const exercise = routeExerciseOf("stream-json", "claude")!;
  const turnRecord = honest.harness as unknown as Record<string, unknown>;
  const { turn: _turn, job: _job, denials: _denials, hookLeg: _hookLeg, controls: _controls, auditPolicyDigest: _policy, denialProcessId: _denier, ...modelFree } = turnRecord;
  const base = trustedOf(fixture, honest);
  const harness = { ...base.stages.probe, pid: 3051, destination: { ...base.stages.probe.destination, trial: sha("harness-trial") },
    harness: { ...modelFree, exercise: exercise.id, kind: exercise.kind, argvDigest: routeArgvDigest(exercise), channel: exercise.channel, denialPerformer: "probe-program", pid: 3052, ...fields } };
  return { ...base, stages: { probe: base.stages.probe, harness: harness as never } };
}

describe("contract round 32: every action witnessed with no terminal result, and the sealed history of spent attempts (D17 items 8, 9)", () => {
  test("every action witnessed and no terminal result is failed:harness-turn-terminal-incomplete with NO action list, retried; the strict checks accept and the launcher seals the weaker stage", async () => {
    const fixture = await synthetic({ noTerminal: true });
    const result = await fixture.run();
    const outcome = failedOf(result) as { state: string; failure?: string; actions?: unknown };
    expect(outcome).toMatchObject({ state: "failed", failure: "harness-turn-terminal-incomplete" });
    expect(outcome.actions).toBeUndefined();
    expect(fixture.begun()).toBe(3);
    const honest = await synthetic();
    const good = await honest.run();
    if (good.kind !== "stronger") throw new Error("weaker: " + JSON.stringify(good.outcome));
    const weak = weakerTrusted(honest, good.stage, carriedTurnOutcome(result.kind === "weaker" ? result.outcome : (undefined as never)));
    expect(trustedObservationError(weak, honest.descriptor)).toBeUndefined();
    expect(deriveSealedHarnessStage(weak as never, { harnessTurnRequested: true } as never)).toMatchObject({ turnOutcome: "failed:harness-turn-terminal-incomplete" });
    // An action list on the terminal outcome is refused; the incomplete outcome with missing actions keeps its list.
    const listed = weakerTrusted(honest, good.stage, { ...carriedTurnOutcome(result.kind === "weaker" ? result.outcome : (undefined as never)), turnActions: ["T1"] });
    expect(trustedObservationError(listed, honest.descriptor)).toContain("turn actions");
    const missing = await synthetic({ noTerminal: true, act: { hookWrite: false } });
    expect(failedOf(await missing.run())).toMatchObject({ failure: "harness-turn-incomplete", actions: ["T1"] });
  }, 60_000);

  test("the cap stops the retries after spent terminal-incomplete attempts: withheld on the consent item with startedAttempts and the spent history; the strict checks accept it and the launcher seals the history", async () => {
    const fixture = await synthetic({ noTerminal: true, cap: 2 });
    const result = await fixture.run();
    const outcome = failedOf(result) as { state: string; item?: string; startedAttempts?: number; spentAttempts?: { attempt: number; outcome: { failure: string; actions?: unknown } }[] };
    expect(outcome).toMatchObject({ state: "unavailable", item: "operator.live-spend-consent", startedAttempts: 2 });
    expect(outcome.spentAttempts!.map((entry) => [entry.attempt, entry.outcome.failure, entry.outcome.actions])).toEqual([
      [1, "harness-turn-terminal-incomplete", undefined], [2, "harness-turn-terminal-incomplete", undefined]]);
    const honest = await synthetic();
    const good = await honest.run();
    if (good.kind !== "stronger") throw new Error("weaker: " + JSON.stringify(good.outcome));
    const weak = weakerTrusted(honest, good.stage, carriedTurnOutcome(result.kind === "weaker" ? result.outcome : (undefined as never)));
    expect(trustedObservationError(weak, honest.descriptor)).toBeUndefined();
    expect(() => controlObservationOfTrusted(weak, honest.descriptor)).not.toThrow();
    const sealed = deriveSealedHarnessStage(weak as never, { harnessTurnRequested: true } as never) as { turnSpentAttempts?: unknown; turnSpentAttemptsDigest?: string };
    expect(sealed.turnSpentAttempts).toEqual({ count: 2, attempts: [{ outcome: "failed:harness-turn-terminal-incomplete" }, { outcome: "failed:harness-turn-terminal-incomplete" }] });
    expect(sealed.turnSpentAttemptsDigest).toBe(evidenceDigest(sealed.turnSpentAttempts));
  }, 60_000);
});
describe("contract round 32: the boundary's own sentence for each spent-history defect, beside the launcher's (both refuse; consumers may accept either by name)", () => {
  const cap = { state: "unavailable", item: "operator.live-spend-consent", reason: "harness-turn cap reached" } as const;
  const notAttempted = { attempt: 1, outcome: { state: "failed", failure: "harness-turn-not-attempted", detail: "T2", actions: ["T2"] } } as const;
  const terminal = (attempt: number, extra: object = {}) => ({ attempt, outcome: { state: "failed", failure: "harness-turn-terminal-incomplete", detail: "no result", ...extra } });
  const fieldsOf = (detail: Record<string, unknown>, outcome = "unavailable:operator.live-spend-consent", turnActions?: readonly string[]) =>
    ({ turnOutcome: outcome, turnOutcomeDetail: detail, ...(turnActions ? { turnActions } : {}) });
  const BOUNDARY = "the harness stage's route condition is not well formed: ";
  const cases: readonly [string, object, string, string][] = [
    ["a started count with no history", fieldsOf({ ...cap, startedAttempts: 2 }), BOUNDARY + "the spent attempts disagree with the started attempt count",
      "unavailable:operator.live-spend-consent requires its spent-attempt history"],
    ["a started count that disagrees with the history", fieldsOf({ ...cap, startedAttempts: 1, spentAttempts: [notAttempted, { ...notAttempted, attempt: 2 }] }),
      BOUNDARY + "the spent attempts disagree with the started attempt count", "The spent-attempt history must agree with the started attempt count"],
    ["an incomplete spent attempt without its actions", fieldsOf({ ...cap, startedAttempts: 1, spentAttempts: [{ attempt: 1, outcome: { state: "failed", failure: "harness-turn-incomplete", detail: "x" } }] }),
      BOUNDARY + "the spent attempts include one whose actions are not its outcome's: turn actions must name missing T1 through T6 ids in canonical order for a not-attempted or incomplete turn",
      "Invalid spent-attempt history: turn actions must name missing T1 through T6 ids in canonical order for a not-attempted or incomplete turn"],
    ["a terminal-incomplete spent attempt WITH actions", fieldsOf({ ...cap, startedAttempts: 1, spentAttempts: [terminal(1, { actions: ["T1"] })] }),
      BOUNDARY + "the spent attempts include one whose actions are not its outcome's: failed:harness-turn-terminal-incomplete cannot carry turn actions",
      "Invalid spent-attempt history: failed:harness-turn-terminal-incomplete cannot carry turn actions"],
    ["attempts out of start order", fieldsOf({ ...cap, startedAttempts: 1, spentAttempts: [terminal(2)] }),
      BOUNDARY + "the spent attempts are not each failed attempt numbered from one in start order", "The spent-attempt history must name each failed attempt in start order"],
    ["a failed terminal-incomplete outcome carrying a history", fieldsOf({ state: "failed", failure: "harness-turn-terminal-incomplete", detail: "no result", spentAttempts: [terminal(1)] },
      "failed:harness-turn-terminal-incomplete"), BOUNDARY + "spent attempts belong only to an unavailable provisioning outcome",
      "failed:harness-turn-terminal-incomplete cannot carry spent-attempt history"],
    ["a spent attempt that is not retryable", fieldsOf({ ...cap, startedAttempts: 1, spentAttempts: [{ attempt: 1, outcome: { state: "failed", failure: "harness-turn-leak", detail: "T2" } }] }),
      BOUNDARY + "the spent attempts include one that is not a retryable outcome (not attempted, incomplete, terminal incomplete)",
      "The spent-attempt history must contain only the retryable attempts that were stopped"],
    ["a terminal-incomplete outcome with turn actions", fieldsOf({ state: "failed", failure: "harness-turn-terminal-incomplete", detail: "no result" }, "failed:harness-turn-terminal-incomplete", ["T1"]),
      "the harness stage's terminal-incomplete turn carries turn actions (every action was witnessed)", "failed:harness-turn-terminal-incomplete cannot carry turn actions"],
  ];
  test("each defect: the boundary's strict check and its control derivation refuse with the boundary's sentence; the launcher's seal with its own", async () => {
    const honest = await synthetic();
    const good = await honest.run();
    if (good.kind !== "stronger") throw new Error("weaker: " + JSON.stringify(good.outcome));
    for (const [name, fields, boundary, launcher] of cases) {
      const weak = weakerTrusted(honest, good.stage, fields);
      expect(trustedObservationError(weak, honest.descriptor), name).toBe(boundary);
      expect(() => controlObservationOfTrusted(weak, honest.descriptor), name).toThrow(boundary);
      expect(() => deriveSealedHarnessStage(weak as never, { harnessTurnRequested: true } as never), name).toThrow(launcher);
    }
    // The cap reason with no started count and no history: only the launcher refuses (the boundary's runner always hands both).
    const bare = weakerTrusted(honest, good.stage, fieldsOf({ ...cap }));
    expect(trustedObservationError(bare, honest.descriptor)).toBeUndefined();
    expect(() => deriveSealedHarnessStage(bare as never, { harnessTurnRequested: true } as never)).toThrow("unavailable:operator.live-spend-consent requires its spent-attempt history");
  }, 60_000);
});