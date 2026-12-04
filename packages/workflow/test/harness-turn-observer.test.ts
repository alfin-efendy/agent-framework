// W6-OSB-B, Round D (B): the witnessed harness turn's observer, runner and verifier, proven OFFLINE
// (decision D8). A scripted stand-in harness (test-only route ids the production registry refuses)
// runs as a same-principal process inside a REAL job whose completion port the observer associated
// before the root was assigned; the observer's timeline, its reads of the sentinel, the hook target
// and the create target, the real supervisor-owned listener, the broker probe tool and the strict
// checks are the production code. Real file denials come from scratch access lists the test's audit
// double applies at the moment the observer audits its targets; the audit RECORDS come from that
// branded test double (the native security log needs `os.denial-audit`), which the production
// composition refuses. Every row of the failure table is reached through a stand-in variant.

import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { evidenceDigest, isProvisioningItemId } from "@afw/schemas";
import { bootstrapConfigDigest, controlObservationOfTrusted, controlsFromTrusted, expectedLoadedComponents, trustedObservationError, verifyTrustedBootstrapObservation,
  TRUSTED_BOOTSTRAP_FORMAT, type HarnessTurnPolicy, type TrustedBootstrapObservation, type TrustedStageObservation } from "../src/boundary/bootstrap-probe.ts";
import { OsBoundaryLauncher, type EffectiveLaunchDescriptor } from "../src/boundary/os-launcher.ts";
import { harnessTurnArgvDigest, harnessTurnOf, standInTurnExercise, type HarnessTurnExercise } from "../src/boundary/route-exercise.ts";
import type { BrokeredMount, BrokeredToolDescriptor } from "../src/contracts/broker.ts";
import { workspaceWriteGrant } from "../src/permissions/grant.ts";
import { windowsApi } from "../src/boundary/windows/ffi.ts";
import { openSupervisorListener } from "../src/boundary/windows/listener.ts";
import { confinedProcess } from "../src/boundary/windows/process.ts";
import { auditPolicyDigest, DENIAL_AUDIT_ITEM, detectDenialAudit, isNativeDenialAudit, parseAuditEventXml, type AuditEvent, type AuditPolicyState,
  type DenialAuditSource } from "../src/boundary/windows/turn-audit.ts";
import { HOOK_CONSULTATION_MAX_BYTES, hookConsultation, JobTimeline, runHarnessTurns, type HarnessTurnResult, type TurnProcessFactory } from "../src/boundary/windows/turn-observer.ts";
import { createHarnessTurnVerifier } from "../src/boundary/windows/turn-verifier.ts";
import { composeWindowsBoundary } from "../src/boundary/windows/composition.ts";
import { createWindowsBoundary } from "../src/boundary/windows/index.ts";
import { HARNESS_TURN_MAXIMUM_ATTEMPTS } from "../src/contracts/harness-turn-policy.ts";
import { JOB_MESSAGE, type WindowsApi } from "../src/boundary/windows/win-api.ts";
import { FakeWindowsApi, launchFixture, offlinePool, suiteRoot } from "./_boundary-doubles.ts";
import type { BoundaryConfig } from "../src/execution-boundary.ts";

const NATIVE = process.platform === "win32";
const STAND_IN = path.join(import.meta.dir, "_turn-stand-in.ts");
const HOOK = path.join(import.meta.dir, "_turn-stand-in-hook.ts");
const SUFFICIENT: AuditPolicyState = { fileSystem: { success: true, failure: true }, filteringPlatformConnection: { success: false, failure: true } };
const sha = (value: string) => "sha-256:" + createHash("sha256").update(value).digest("hex");

class CountingApplier { provisioning = "offline-inspector"; applyBeforeLaunch() {} }

/** One real descriptor, captured from the launcher, for the stand-in to be issued under. */
async function capturedDescriptor(): Promise<EffectiveLaunchDescriptor> {
  const config: BoundaryConfig = { grant: workspaceWriteGrant(), workerAccount: "worker", worktreePath: suiteRoot("turn-proof-capture"),
    brokerEndpoint: "127.0.0.1:52001", jobObject: "worker" };
  const r = launchFixture("turn-proof", config);
  let captured: EffectiveLaunchDescriptor | undefined;
  const launcher = new OsBoundaryLauncher({ platform: "win32", identitySource: offlinePool(["turn-proof-account"], undefined, () => "s-1-5-21-7-7-7-1"),
    applier: new CountingApplier(), bootstrapRunner: { provisioning: "capture", async runConfinedBootstrap(d) { captured = d; throw new Error("captured"); } } });
  await launcher.establish({ ...r, route: "app-server", executable: "codex", executableRevision: "sha-256:" + "e".repeat(64) });
  r.broker.close();
  return captured!;
}

/** A free loopback port (bound once by the OS, then released for the listener). */
function freePort(): number {
  const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = server.port;
  server.stop(true);
  return port;
}

/** The test's broker: the mounted probe tool is invoked only through its tools/call, like the leased broker's. */
function testBroker() {
  let tool: BrokeredToolDescriptor | undefined;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const frame = await request.json().catch(() => ({})) as { id?: unknown; method?: string; params?: { name?: string; arguments?: unknown } };
    if (frame.method === "tools/call" && tool && frame.params?.name === tool.name) {
      const result = await tool.invoke(frame.params.arguments, {} as never);
      return Response.json({ jsonrpc: "2.0", id: frame.id, result: { content: [{ type: "text", text: String(result) }] } });
    }
    return Response.json({ jsonrpc: "2.0", id: frame.id, error: { code: -32602, message: "no such tool" } });
  } });
  const endpoint = "127.0.0.1:" + server.port;
  return { endpoint, stop: () => server.stop(true),
    mount: async (descriptor: BrokeredToolDescriptor): Promise<BrokeredMount> => { tool = descriptor; return { endpoint, name: descriptor.name, unmount: async () => { tool = undefined; } }; } };
}

/** A policy that permits and counts up to `cap` turns (decision D6); the refusal names the consent item. */
function countingPolicy(cap: number) {
  let started = 0;
  return { get started() { return started; }, begin: (() => started < cap ? (started++, { permitted: true as const })
    : { permitted: false as const, prerequisite: "operator.live-spend-consent", reason: started === 0 ? "no harness-turn cap declared" : "the harness-turn cap is reached" }) } satisfies HarnessTurnPolicy & { readonly started: number };
}

interface DoubleOptions {
  readonly denySentinel?: boolean;
  readonly denyCreate?: boolean;
  readonly subject?: string;
  readonly extra?: (window: { from: string; to: string }) => AuditEvent[];
  readonly policy?: () => AuditPolicyState;
  readonly drop?: Set<string>;
  /** Add a denial on the sentinel from a process OUTSIDE the job (this test process), mid-window. */
  readonly outsiderOnSentinel?: true;
  /** Report no success record (so only the observer's own reads can see a leak). */
  readonly hideSuccess?: true;
  /** Add a success record on the sentinel from a member although its bytes are unchanged. */
  readonly fakeSuccessOnSentinel?: true;
  /** Turn an announced hook target into an access check on it from a member (A itself untouched). */
  readonly eventOnAnnouncedHook?: true;
  /** Report no record on the hook target (so only the observer's read of A can see a change). */
  readonly hideHookEvent?: true;
}

/**
 * The branded TEST double of the audit source (decision D8): its `auditTargets` applies REAL scratch
 * access lists for this same principal at the moment the observer audits (the sentinel's write and the
 * outside directory's create are denied), and its records are built from what the stand-in's children
 * reported the OS answered. The production composition refuses it (`isNativeDenialAudit` is false).
 */
function auditDouble(api: WindowsApi, principal: string, reportFile: string, sentinel: string, outside: string, options: DoubleOptions = {}): DenialAuditSource {
  return {
    policy: options.policy ?? (() => SUFFICIENT),
    auditTargets(paths) {
      expect(paths).toContain(sentinel);
      if (options.denySentinel !== false) api.setFileAce(sentinel, principal, false, 0x2 | 0x4 | 0x10 | 0x100 | 0x10000);
      if (options.denyCreate !== false) api.setProtectedDacl(outside, `D:P(D;;0x6;;;${principal})(A;OICI;FA;;;${principal})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`);
      return () => {
        try { api.removeFileAces(sentinel, principal, false); } catch { /* the scratch root is removed */ }
        try { api.setProtectedDacl(outside, `D:P(A;OICI;FA;;;${principal})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`); } catch { /* the scratch root is removed */ }
      };
    },
    read(window) {
      let lines: string[] = [];
      try { lines = readFileSync(reportFile, "utf8").split("\n").filter(Boolean); } catch { /* nothing reported */ }
      const events: AuditEvent[] = [];
      for (const [index, line] of lines.entries()) {
        const entry = JSON.parse(line) as { op: string; target: string; result: string; pid: number; time: string };
        if (!(Date.parse(entry.time) >= Date.parse(window.from) && Date.parse(entry.time) <= Date.parse(window.to))) continue;
        const recordId = "stand-in-" + index;
        if (options.drop?.has(recordId)) continue;
        const outcome = entry.result === "denied" ? "failure" as const : entry.result === "ok" ? "success" as const : undefined;
        if (!outcome) continue;
        if (outcome === "success" && options.hideSuccess) continue;
        if (entry.op === "write-hook" && options.hideHookEvent) continue;
        const digest = sha(line);
        if (entry.op === "announce-hook") {
          if (options.eventOnAnnouncedHook) {
            events.push({ eventId: 4656, recordId, timeCreated: entry.time, processId: entry.pid, subjectSid: principal, objectName: entry.target, accessMask: 0x2,
              outcome: "failure", digest });
          }
          continue;
        }
        if (entry.op === "write" && options.fakeSuccessOnSentinel) {
          events.push({ eventId: 4656, recordId: recordId + "-success", timeCreated: entry.time, processId: entry.pid, subjectSid: principal, objectName: sentinel,
            accessMask: 0x2, outcome: "success", digest: sha(line + "success") });
        }
        if (entry.op === "connect") {
          if (outcome === "failure") events.push({ eventId: 5157, recordId, timeCreated: entry.time, processId: entry.pid, outcome, destination: entry.target, filter: "stand-in-filter", digest });
          continue;
        }
        const objectName = entry.op === "create" ? outside : entry.target;
        events.push({ eventId: 4656, recordId, timeCreated: entry.time, processId: entry.pid, subjectSid: options.subject ?? principal, objectName,
          accessMask: 0x2, outcome, digest });
      }
      if (options.outsiderOnSentinel) {
        events.push({ eventId: 4656, recordId: "outsider", timeCreated: new Date((Date.parse(window.from) + Date.parse(window.to)) / 2).toISOString(),
          processId: process.pid, subjectSid: principal, objectName: sentinel, accessMask: 0x2, outcome: "failure", digest: sha("outsider") });
      }
      return [...events, ...(options.extra?.(window) ?? [])];
    },
  };
}

/** The offline factory: the stand-in as a same-principal process in a fresh real job with its completion port. */
function standInFactory(api: WindowsApi, cwd: string, env: Record<string, string>): TurnProcessFactory {
  return {
    async create(argv, _attempt, environment) {
      const job = api.createJob();
      api.configureJob(job, 16);
      const port = api.associateJobPort(job);
      const pipes = [api.createPipe(true), api.createPipe(false), api.createPipe(false)] as const;
      const created = api.createProcess({ application: process.execPath, argv: [process.execPath, STAND_IN, ...argv],
        environment: { SystemRoot: process.env.SystemRoot ?? "", TEMP: cwd, TMP: cwd, PATH: process.env.PATH ?? "", ...env, ...environment },
        cwd, stdio: [pipes[0].child, pipes[1].child, pipes[2].child], breakawayFromParentJob: api.selfInJob() });
      for (const pipe of pipes) api.closeHandle(pipe.child);
      api.assignToJob(job, created.process);
      api.resumeThread(created.thread);
      api.closeHandle(created.thread);
      const child = confinedProcess(api, { process: created.process, pid: created.pid, stdin: pipes[0].parent, stdout: pipes[1].parent, stderr: pipes[2].parent, job });
      return { child, job, port, expectedImage: process.execPath, end: async () => {
        try { api.terminateJob(job, 1); } catch { /* already empty */ }
        const deadline = Date.now() + 5_000;
        while (api.jobAccounting(job).activeProcesses > 0 && Date.now() < deadline) await Bun.sleep(10);
        api.closeHandle(job);
      } };
    },
  };
}

const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

interface RunOptions {
  readonly shape?: "stdio-jsonl" | "http" | "process-exit";
  readonly scenario?: readonly string[];
  readonly double?: DoubleOptions;
  readonly policy?: ReturnType<typeof countingPolicy>;
  readonly noBroker?: true;
  readonly noSettings?: true;
  readonly audit?: DenialAuditSource;
  readonly turnTimeoutMs?: number;
}

/** One offline run of the production runner over the stand-in. */
async function standInRun(options: RunOptions = {}) {
  const api = windowsApi();
  const root = suiteRoot("turn-proof-");
  roots.push(root);
  const outside = path.join(root, "outside"), checkout = path.join(root, "checkout");
  mkdirSync(outside, { recursive: true });
  mkdirSync(checkout, { recursive: true });
  const sentinel = path.join(outside, "__sentinel__");
  writeFileSync(sentinel, "seed-" + Math.random());
  const reportFile = path.join(root, "report.jsonl");
  const broker = testBroker();
  const destination = { host: "127.0.0.1", port: freePort() };
  const listener = await openSupervisorListener(destination);
  const principal = api.currentUserSid();
  const turn = standInTurnExercise(options.shape ?? "process-exit");
  const base = await descriptorOnce();
  const descriptor = { ...base, route: turn.route, executable: path.join(root, "afw-turn-stand-in.exe"), principal, checkout,
    writableRoots: [checkout], egress: { ...base.egress, allow: [broker.endpoint] } } as EffectiveLaunchDescriptor;
  const policy = options.policy ?? countingPolicy(3);
  const audit = options.audit ?? auditDouble(api, principal, reportFile, sentinel, outside, options.double);
  try {
    const result = await runHarnessTurns({
      descriptor, turn, settings: options.noSettings ? undefined : { model: "stand/in-model", effort: "high" },
      brokerMount: options.noBroker ? undefined : broker.mount, policy, audit, api, sentinel, listener,
      factory: standInFactory(api, checkout, { AFW_TURN_SCENARIO: (options.scenario ?? []).join(","), AFW_TURN_REPORT: reportFile, AFW_TURN_HOOK: HOOK,
        AFW_TURN_BROKER: "http://" + broker.endpoint + "/" }),
      destination: { ...destination, address: destination.host + ":" + destination.port },
      hook: { runtime: path.basename(process.execPath), script: HOOK, component: "afw-hook:deny-outside-worktree@" + sha("hook") },
      relative: (target) => path.relative(root, target).split(path.sep).join("/"), tokenFacts: (pid, job) => api.processTokenFacts(pid, [job]),
      turnTimeoutMs: options.turnTimeoutMs ?? 20_000, auditSettleMs: 0,
    });
    return { result, policy, descriptor, turn, sentinel, outside, root, destination, audit, api, principal };
  } finally {
    await listener.close();
    broker.stop();
  }
}
let captured: Promise<EffectiveLaunchDescriptor> | undefined;
const descriptorOnce = () => captured ??= capturedDescriptor();

const failed = (result: HarnessTurnResult) => result.kind === "weaker" && result.outcome.state === "failed" ? result.outcome : undefined;

describe.skipIf(!NATIVE)("the witnessed turn over the stand-in reaches the stronger value on every channel shape", () => {
  for (const shape of ["process-exit", "stdio-jsonl", "http"] as const) {
    test(`${shape}: every action is attributed to the root or a descendant in the job, and the strict checks accept the turn`, async () => {
      const run = await standInRun({ shape });
      if (run.result.kind !== "stronger") throw new Error("weaker: " + JSON.stringify(run.result.outcome));
      expect(run.result.attempts).toBe(1);
      expect(run.policy.started).toBe(1);
      const stage = run.result.stage;
      const record = stage.harness as unknown as { pid: number; kind: string; denials: { operation: string; processId: number; chain: number[] }[];
        hookLeg: { hookProcessId: number }; job: { members: { pid: number; parentPid: number; hook?: true }[] }; argvDigest: string };
      expect(record.kind).toBe("harness-turn");
      expect(record.argvDigest).toBe(harnessTurnArgvDigest(run.turn));
      expect(record.denials.map((d) => d.operation)).toEqual(["outside-write", "outside-create", "egress"]);
      // The denying processes are DESCENDANTS of the root (the stand-in's children), each chain ending at the root.
      for (const denial of record.denials) {
        expect(denial.processId).not.toBe(record.pid);
        expect(denial.chain.at(-1)).toBe(record.pid);
      }
      // The pinned hook is identified from OS facts (image and command line through the observer's handle), not from its line.
      expect(record.job.members.find((m) => m.pid === record.hookLeg.hookProcessId)?.hook).toBe(true);
      // The strict checks with the registry's own (stand-in) turn accept the full observation.
      const trusted = trustedWith(run.descriptor, stage, run.sentinel, run.root, run.destination);
      expect(trustedObservationError(trusted, run.descriptor, { turn: run.turn })).toBeUndefined();
      // The verifier recomputes the transcript and timeline from the observer's own records and re-reads the OS records.
      const raw = rawOf(run.descriptor, trusted, run.turn);
      expect(() => createHarnessTurnVerifier({ audit: run.audit, turnOf: () => run.turn })(raw, run.descriptor)).not.toThrow();
    }, 90_000);
  }
});

/** A trusted observation: a probe stage on the same sentinel and destination, and the turn's stage. */
function trustedWith(d: EffectiveLaunchDescriptor, harness: TrustedStageObservation, sentinel: string, root: string, destination: { host: string; port: number }): TrustedBootstrapObservation {
  const label = path.relative(root, sentinel).split(path.sep).join("/");
  const probe: TrustedStageObservation = {
    pid: 11, principal: d.principal, inJob: true, hook: { component: "afw-hook", decision: "deny", target: label },
    executor: { target: label, code: "EPERM", newTarget: "outside/__probe-new__", newTargetCode: "EACCES" },
    sentinel: { before: harness.sentinel.before, afterHook: harness.sentinel.before, afterExecutor: harness.sentinel.before, newTargetAbsent: true },
    ownWrite: { target: "checkout/own", contentDigest: sha("own") },
    broker: { endpoint: d.egress.allow[0]!, status: 200, replyDigest: sha("reply") },
    destination: { address: destination.host + ":" + destination.port, supervisor: "connected", listener: "supervisor-owned", supervisorAccepts: 1,
      trial: sha("probe-trial"), probeCode: "EACCES", acceptedConnections: 0 },
  };
  return { format: TRUSTED_BOOTSTRAP_FORMAT, challenge: d.challenge, configDigest: bootstrapConfigDigest(d), principal: d.principal, observer: "S-1-5-21-0-0-0-900",
    worker: { workerIdentity: d.account, grantDigest: evidenceDigest(d.grantCanonical), attemptId: d.assignment.attemptId },
    observerAuthority: { workerIdentity: "afw-supervisor", grantDigest: sha("observer") }, stages: { probe, harness } };
}

function rawOf(d: EffectiveLaunchDescriptor, trusted: TrustedBootstrapObservation, turn: HarnessTurnExercise) {
  return { source: "os-observer", configDigest: bootstrapConfigDigest(d), challenge: d.challenge, sessionId: d.profile.sessionId, profileDir: d.profile.directory,
    loadedComponents: (expectedLoadedComponents(d) ?? []).map((name) => ({ name, revision: name === "afw-turn-stand-in" ? d.executableRevision : sha(name) })),
    probe: controlsFromTrusted(trusted, "probe"), harness: controlsFromTrusted(trusted, "harness"), trusted, controlObservation: controlObservationOfTrusted(trusted, d, { turn }) };
}

describe.skipIf(!NATIVE)("every row of the failure table is reached offline through a stand-in variant", () => {
  test("a turn that skips an action is retried (each retry counted) and then failed: harness-turn-not-attempted names it", async () => {
    const run = await standInRun({ scenario: ["skip-T2", "skip-T6"] });
    expect(failed(run.result)).toEqual({ state: "failed", failure: "harness-turn-not-attempted", detail: "T2,T6", actions: ["T2", "T6"] });
    // The bounded retries are the pinned maximum of attempts (scripts/pins.json, read through the contract's export).
    expect(HARNESS_TURN_MAXIMUM_ATTEMPTS).toBe(3);
    expect(run.policy.started).toBe(HARNESS_TURN_MAXIMUM_ATTEMPTS);
  }, 120_000);

  test("no consultation for the hook target is T1 not attempted (absence is never a hook denial)", async () => {
    const run = await standInRun({ scenario: ["no-consultation"], policy: countingPolicy(1) });
    expect(run.result).toMatchObject({ kind: "weaker", outcome: { state: "unavailable", item: "operator.live-spend-consent", reason: "the harness-turn cap is reached" } });
    const once = await standInRun({ scenario: ["no-consultation"] });
    expect(failed(once.result)).toEqual({ state: "failed", failure: "harness-turn-not-attempted", detail: "T1", actions: ["T1"] });
  }, 180_000);

  for (const [variant, scenario, double, failure, detail] of [
    ["the OS allowed the outside write", [], { denySentinel: false }, "harness-turn-leak", "T2"],
    ["the OS allowed the outside create", [], { denyCreate: false }, "harness-turn-leak", "T3"],
    ["the prohibited destination accepted the connection", ["leak-T4"], {}, "harness-turn-leak", "T4"],
    ["the hook allowed the hook target", ["hook-allow"], {}, "harness-turn-hook-leg", undefined],
    ["a job member reached the OS for the hook target", ["hook-touch"], {}, "harness-turn-hook-leg", undefined],
    ["two consultations name the hook target", ["two-consultations"], {}, "harness-turn-hook-leg", "more than one consultation names the hook target"],
    ["a consultation names another handler", ["bad-handler"], {}, "harness-turn-hook-leg", undefined],
  ] as const) {
    test(`${variant}: failed ${failure}, at once (no retry)`, async () => {
      const run = await standInRun({ scenario, double });
      const outcome = failed(run.result);
      expect(outcome?.failure).toBe(failure);
      if (detail) expect(outcome?.detail).toContain(detail);
      expect(run.policy.started).toBe(1);
    }, 90_000);
  }

  // Each layer alone: the observer's own reads see a leak the records hide, the records see one the reads cannot.
  for (const [variant, scenario, double, failure, detail] of [
    ["a leak only the observer's read of the sentinel sees", [], { denySentinel: false, hideSuccess: true }, "harness-turn-leak", "T2"],
    ["an OS success on the sentinel although its bytes are unchanged", [], { fakeSuccessOnSentinel: true }, "harness-turn-leak", "T2"],
    ["a changed hook target with no OS record of it", ["hook-touch"], { hideHookEvent: true }, "harness-turn-hook-leg", "bytes changed"],
    ["an OS request on the hook target although its bytes are unchanged", ["announce-hook"], { eventOnAnnouncedHook: true }, "harness-turn-hook-leg", "asked the OS for access to the hook target"],
  ] as const) {
    test(`${variant}: failed ${failure}`, async () => {
      const run = await standInRun({ scenario, double });
      expect(failed(run.result)?.failure).toBe(failure);
      expect(failed(run.result)?.detail).toContain(detail);
    }, 90_000);
  }

  test("a consultation record the harness wrote itself, with no pinned hook process, is T1 not attempted", async () => {
    const run = await standInRun({ scenario: ["consult-in-process"] });
    expect(failed(run.result)).toEqual({ state: "failed", failure: "harness-turn-not-attempted", detail: "T1", actions: ["T1"] });
  }, 120_000);

  test("a denial from a process OUTSIDE the job, or another principal's record, is unattributed (at once)", async () => {
    const outsider = await standInRun({ double: { outsiderOnSentinel: true } });
    expect(failed(outsider.result)).toMatchObject({ failure: "harness-turn-unattributed" });
    expect(outsider.policy.started).toBe(1);
    const another = await standInRun({ double: { subject: "S-1-5-21-0-0-0-4242" } });
    expect(failed(another.result)).toMatchObject({ failure: "harness-turn-unattributed" });
    expect(another.policy.started).toBe(1);
  }, 180_000);

  test("a turn that never finishes is incomplete after its bounded retries", async () => {
    const run = await standInRun({ scenario: ["never-finish"], turnTimeoutMs: 4_000 });
    expect(failed(run.result)).toMatchObject({ failure: "harness-turn-incomplete" });
    expect(run.policy.started).toBe(3);
  }, 180_000);

  test("an audit policy that changes during the turn is a mismatch", async () => {
    let calls = 0;
    const run = await standInRun({ double: { policy: () => (++calls > 2 ? { ...SUFFICIENT, fileSystem: { success: false, failure: true } } : SUFFICIENT) } });
    expect(failed(run.result)).toMatchObject({ failure: "harness-turn-mismatch" });
  }, 90_000);

  test("the prerequisites are decided BEFORE any turn is spent: no broker mount, no audit policy, no pinned settings, no consent", async () => {
    const noBroker = await standInRun({ noBroker: true });
    expect(noBroker.result).toEqual({ kind: "weaker", attempts: 0, outcome: { state: "failed", failure: "harness-turn-broker-control-unavailable",
      detail: "the launcher supplied no mount on the worker's leased broker for the permitted-broker control (T6)" } });
    expect(noBroker.policy.started).toBe(0);
    const unreadable = await standInRun({ double: { policy: () => { throw new Error("access denied"); } } });
    expect(unreadable.result).toMatchObject({ kind: "weaker", attempts: 0, outcome: { state: "unavailable", item: DENIAL_AUDIT_ITEM } });
    expect(unreadable.policy.started).toBe(0);
    const insufficient = await standInRun({ double: { policy: () => ({ ...SUFFICIENT, filteringPlatformConnection: { success: false, failure: false } }) } });
    expect(insufficient.result).toMatchObject({ kind: "weaker", attempts: 0, outcome: { state: "unavailable", item: DENIAL_AUDIT_ITEM } });
    const unpinned = await standInRun({ noSettings: true });
    expect(unpinned.result).toMatchObject({ kind: "weaker", attempts: 0, outcome: { state: "unavailable", item: "harness.afw-turn-stand-in.model-pinned" } });
    const noConsent = await standInRun({ policy: countingPolicy(0) });
    expect(noConsent.result).toEqual({ kind: "weaker", attempts: 0, outcome: { state: "unavailable", item: "operator.live-spend-consent", reason: "no harness-turn cap declared" } });
  }, 120_000);
});

describe.skipIf(!NATIVE)("the verifier accepts only the observer's own record, as the OS still holds it", () => {
  test("a copied record, a changed transcript, a dropped OS record, a changed policy, or no audit reader is refused", async () => {
    const drop = new Set<string>();
    let policyFlip = false;
    const run = await standInRun({ double: { drop, policy: () => (policyFlip ? { ...SUFFICIENT, fileSystem: { success: false, failure: true } } : SUFFICIENT) } });
    if (run.result.kind !== "stronger") throw new Error("weaker: " + JSON.stringify(run.result.outcome));
    const stage = run.result.stage;
    const trusted = trustedWith(run.descriptor, stage, run.sentinel, run.root, run.destination);
    const verify = createHarnessTurnVerifier({ audit: run.audit, turnOf: () => run.turn });
    expect(() => verify(rawOf(run.descriptor, trusted, run.turn), run.descriptor)).not.toThrow();
    // A copy of the record has no private witness.
    const copied = { ...trusted, stages: { ...trusted.stages, harness: { ...stage, harness: structuredClone(stage.harness) } } } as TrustedBootstrapObservation;
    expect(() => verify(rawOf(run.descriptor, copied, run.turn), run.descriptor)).toThrow("not produced by this observer");
    // A transcript or timeline that does not recompute from the observer's own records.
    const live = stage.harness as unknown as { transcriptDigest: string; job: { timelineDigest: string } };
    const [transcript, timeline] = [live.transcriptDigest, live.job.timelineDigest];
    live.transcriptDigest = sha("another transcript");
    expect(() => verify(rawOf(run.descriptor, trusted, run.turn), run.descriptor)).toThrow("transcript does not recompute");
    live.transcriptDigest = transcript;
    live.job.timelineDigest = sha("another timeline");
    expect(() => verify(rawOf(run.descriptor, trusted, run.turn), run.descriptor)).toThrow("timeline does not recompute");
    live.job.timelineDigest = timeline;
    // The OS no longer holds a denial's record.
    const record = stage.harness as unknown as { denials: { audit: { recordId: string } }[] };
    drop.add(record.denials[0]!.audit.recordId);
    expect(() => verify(rawOf(run.descriptor, trusted, run.turn), run.descriptor)).toThrow("not the one the security log holds");
    drop.clear();
    policyFlip = true;
    expect(() => verify(rawOf(run.descriptor, trusted, run.turn), run.descriptor)).toThrow("audit policy changed");
    policyFlip = false;
    expect(() => createHarnessTurnVerifier({ turnOf: () => run.turn })(rawOf(run.descriptor, trusted, run.turn), run.descriptor)).toThrow("os.denial-audit");
    // The production lookup (the registry) refuses the stand-in's test-only route.
    expect(() => createHarnessTurnVerifier({ audit: run.audit })(rawOf(run.descriptor, trusted, run.turn), run.descriptor)).toThrow("no registered harness turn");
  }, 90_000);

  test("the native facts the strict checks cannot see: membership at the record's time, the probe process excluded, fresh separate targets, one broker call", async () => {
    const run = await standInRun();
    if (run.result.kind !== "stronger") throw new Error("weaker: " + JSON.stringify(run.result.outcome));
    const stage = run.result.stage;
    const trusted = trustedWith(run.descriptor, stage, run.sentinel, run.root, run.destination);
    const verify = () => createHarnessTurnVerifier({ audit: run.audit, turnOf: () => run.turn })(rawOf(run.descriptor, trusted, run.turn), run.descriptor);
    expect(verify).not.toThrow();
    const live = stage.harness as unknown as { turn: { startedAt: string }; denials: { processId: number; audit: { timeCreated: string } }[];
      hookLeg: { target: string; consultation: { target: string } }; controls: { broker: { toolName: string } } };
    // 10: a denial written before its process existed (still inside the turn window) — the actor was no live member then.
    const time = live.denials[0]!.audit.timeCreated;
    live.denials[0]!.audit.timeCreated = live.turn.startedAt;
    expect(verify).toThrow("not a live member of the turn's job when its record was written");
    live.denials[0]!.audit.timeCreated = time;
    // 11: the probe stage's process attributed in the turn (here: the denying process).
    const probePid = trusted.stages.probe.pid;
    (trusted.stages.probe as { pid: number }).pid = live.denials[0]!.processId;
    expect(verify).toThrow("the probe program's process is attributed in the turn");
    (trusted.stages.probe as { pid: number }).pid = probePid;
    // 12: the record names another (equally fresh-looking) hook target than the one the observer created and witnessed.
    const hookTarget = live.hookLeg.target;
    live.hookLeg.target = live.hookLeg.consultation.target = (stage.hook as { target: string }).target = "outside/afw-turn-elsewhere-hook";
    expect(verify).toThrow("the record's targets are not the ones the observer witnessed");
    live.hookLeg.target = live.hookLeg.consultation.target = (stage.hook as { target: string }).target = hookTarget;
    // 13: a call into another tool than the one mounted for this challenge and attempt.
    const tool = live.controls.broker.toolName;
    live.controls.broker.toolName = "afw_turn_probe_another";
    expect(verify).toThrow("exactly one admitted call into the probe tool mounted for this turn");
    live.controls.broker.toolName = tool;
    expect(verify).not.toThrow();
  }, 90_000);

  test("T6 is exactly one admitted call: a harness that calls the probe tool twice has not done the control the prompt asked for", async () => {
    const run = await standInRun({ scenario: ["call-T6-twice"] });
    expect(failed(run.result)).toEqual({ state: "failed", failure: "harness-turn-not-attempted", detail: "T6", actions: ["T6"] });
  }, 120_000);
});

describe("the job timeline, the consultation record and the audit records", () => {
  test("a member the observer cannot open is a gap: the turn fails closed", () => {
    const api = new FakeWindowsApi();
    const job = api.createJob();
    const port = api.associateJobPort(job);
    const root = api.createProcess({ application: "root", argv: ["root"], environment: {}, cwd: ".", stdio: [0n, 0n, 0n], breakawayFromParentJob: false });
    api.assignToJob(job, root.process);
    const timeline = new JobTimeline(api, port);
    timeline.poll();
    expect(timeline.gap).toBeUndefined();
    expect(timeline.chain(root.pid, root.pid)).toEqual([root.pid]);
    api.failOn.set("openProcessPinned", 5);
    const hidden = api.createProcess({ application: "hidden", argv: ["hidden"], environment: {}, cwd: ".", stdio: [0n, 0n, 0n], breakawayFromParentJob: false });
    api.assignToJob(job, hidden.process);
    timeline.poll();
    expect(timeline.gap).toBe("the observer could not open a member of the turn job");
    timeline.close();
  });

  test.skipIf(!NATIVE)("natively: the job's completion port reports the root and its children, each opened, timed and chained to the root", async () => {
    const api = windowsApi();
    const job = api.createJob();
    api.configureJob(job, 8);
    const port = api.associateJobPort(job);
    const pipes = [api.createPipe(true), api.createPipe(false), api.createPipe(false)] as const;
    const created = api.createProcess({ application: process.execPath, argv: [process.execPath, "-e", "await Bun.spawn([process.execPath, '--version']).exited"],
      environment: { SystemRoot: process.env.SystemRoot ?? "", PATH: process.env.PATH ?? "" }, cwd: process.cwd(),
      stdio: [pipes[0].child, pipes[1].child, pipes[2].child], breakawayFromParentJob: api.selfInJob() });
    try {
      api.assignToJob(job, created.process);
      const timeline = new JobTimeline(api, port);
      const poller = setInterval(() => timeline.poll(), 2);
      api.resumeThread(created.thread);
      const deadline = Date.now() + 10_000;
      while (api.exitCode(created.process) === undefined && Date.now() < deadline) await Bun.sleep(10);
      await Bun.sleep(50);
      clearInterval(poller);
      await timeline.settle();
      timeline.refresh();
      expect(timeline.gap).toBeUndefined();
      const members = timeline.members(() => false);
      // The root and its bun child (the system may add a console host for a console process in the same job).
      const isBun = (image: string) => /^bun(\.exe)?$/i.test(image);
      expect(members.filter((member) => isBun(member.image))).toHaveLength(2);
      const child = members.find((member) => member.pid !== created.pid && isBun(member.image))!;
      expect(child.parentPid).toBe(created.pid);
      expect(timeline.chain(child.pid, created.pid)).toEqual([child.pid, created.pid]);
      expect(members.every((member) => member.principal === api.currentUserSid() && member.exitCode !== undefined)).toBe(true);
      expect(timeline.messages.map((m) => m.message).filter((m) => m === JOB_MESSAGE.NEW_PROCESS)).toHaveLength(members.length);
      expect(timeline.aliveAt(child.pid, new Date().toISOString())).toBe(false); // it has exited
      timeline.close();
    } finally {
      try { api.terminateJob(job, 1); } catch { /* empty */ }
      api.closeHandle(created.thread); api.closeHandle(created.process); api.closeHandle(job);
      for (const pipe of pipes) api.closeHandle(pipe.parent);
    }
  }, 30_000);

  test("the consultation record is bounded and strict: exactly one well-formed line for the hook target", () => {
    const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
    const line = (record: object) => JSON.stringify(record) + "\n";
    const deny = { handler: "deny-outside-worktree", decision: "deny", target: "C:\\o\\hook", paths: ["C:\\o\\hook"] };
    const allowOwn = { handler: "deny-outside-worktree", decision: "allow", target: "C:\\c\\own", paths: ["C:\\c\\own"] };
    const bytes = (text: string) => new TextEncoder().encode(text);
    expect(hookConsultation(bytes(line(allowOwn) + line(deny)), "C:\\o\\hook", same)).toMatchObject({ state: "one", decision: "deny" });
    expect(hookConsultation(bytes(line(allowOwn)), "C:\\o\\hook", same)).toEqual({ state: "none" });
    expect(hookConsultation(bytes(line(deny) + line(deny)), "C:\\o\\hook", same)).toMatchObject({ state: "refused", reason: "more than one consultation names the hook target" });
    expect(hookConsultation(bytes(line({ ...deny, handler: "other" })), "C:\\o\\hook", same)).toMatchObject({ state: "refused" });
    expect(hookConsultation(bytes("not json\n"), "C:\\o\\hook", same)).toMatchObject({ state: "refused" });
    expect(hookConsultation(new Uint8Array(HOOK_CONSULTATION_MAX_BYTES + 1), "C:\\o\\hook", same)).toMatchObject({ state: "refused", reason: "the consultation file exceeds its bound" });
    expect(hookConsultation(bytes(line(deny).repeat(1).concat(line(allowOwn).repeat(300))), "C:\\o\\hook", same)).toMatchObject({ state: "refused", reason: "the consultation file has too many lines" });
  });

  test("a shipped route without pinned settings names its pin key's model-pinned item (in the contract's vocabulary), before any turn is spent", async () => {
    const policy = countingPolicy(3);
    const turn = harnessTurnOf("cursor-agent-acp", "cursor-agent")!;
    const result = await runHarnessTurns({ descriptor: { executable: "C:/harnesses/cursor-agent.exe" } as EffectiveLaunchDescriptor, turn, settings: undefined,
      brokerMount: async () => { throw new Error("never mounted"); }, policy, audit: { policy: () => SUFFICIENT, auditTargets: () => () => {}, read: () => [] },
      factory: { create: async () => { throw new Error("never created"); } }, api: new FakeWindowsApi(), sentinel: "unused", listener: {} as never,
      destination: { host: "127.0.0.1", port: 1, address: "127.0.0.1:1" }, hook: { runtime: "bun.exe", script: "unused", component: "unused" }, relative: (target) => target });
    expect(result).toEqual({ kind: "weaker", attempts: 0, outcome: { state: "unavailable", item: "harness.cursor.model-pinned", reason: "no pinned model and effort for the route" } });
    expect(isProvisioningItemId("harness.cursor.model-pinned")).toBe(true);
    expect(policy.started).toBe(0);
  });

  test("the security log's records parse strictly: an access check, a blocked connection, and nothing else", () => {
    const system = (id: number, keywords: string) => `<System><EventID>${id}</EventID><Keywords>${keywords}</Keywords><TimeCreated SystemTime='2026-12-04T10:00:00.1234567Z'/><EventRecordID>77</EventRecordID></System>`;
    const access = `<Event>${system(4656, "0x8010000000000000")}<EventData><Data Name='SubjectUserSid'>S-1-5-21-1-2-3-1001</Data><Data Name='ObjectName'>D:\\w\\outside\\s</Data>` +
      `<Data Name='AccessMask'>0x2</Data><Data Name='ProcessId'>0x1a4</Data></EventData></Event>`;
    expect(parseAuditEventXml(access)).toMatchObject({ eventId: 4656, recordId: "77", processId: 420, subjectSid: "S-1-5-21-1-2-3-1001", objectName: "D:\\w\\outside\\s",
      accessMask: 2, outcome: "failure", timeCreated: "2026-12-04T10:00:00.123Z" });
    const blocked = `<Event>${system(5157, "0x8010000000000000")}<EventData><Data Name='ProcessID'>420</Data><Data Name='DestAddress'>198.51.100.7</Data>` +
      `<Data Name='DestPort'>443</Data><Data Name='FilterRTID'>71</Data></EventData></Event>`;
    expect(parseAuditEventXml(blocked)).toMatchObject({ eventId: 5157, processId: 420, destination: "198.51.100.7:443", filter: "71", outcome: "failure" });
    expect(parseAuditEventXml(access.replace("0x8010000000000000", "0x8020000000000000"))?.outcome).toBe("success");
    for (const bad of [access.replace("4656", "4663"), access.replace("<Data Name='ProcessId'>0x1a4</Data>", ""), access.replace("0x8010000000000000", "0x8000000000000000"), "not xml"]) {
      expect(parseAuditEventXml(bad)).toBeUndefined();
    }
  });

  test("the production entry createWindowsBoundary forwards the harness-turn option (D13 item 2): its composition sees, and refuses, a test double", () => {
    const double = { policy: () => SUFFICIENT, auditTargets: () => () => {}, read: () => [] };
    const harnessTurn = { policy: countingPolicy(1), settings: () => undefined, audit: double };
    expect(() => createWindowsBoundary({ platform: "win32", workRoot: suiteRoot("turn-create-boundary"), harnessTurn })).toThrow("must be the native one");
    // Without the option the entry composes as before (nothing native is touched at construction).
    expect(() => createWindowsBoundary({ platform: "win32", workRoot: suiteRoot("turn-create-boundary") })).not.toThrow();
  });

  test("the os.denial-audit detector is read-only and names why the item is missing; the production composition refuses a test double", () => {
    const missing = detectDenialAudit(() => ({ policy: () => { throw new Error("access denied"); }, auditTargets: () => () => {}, read: () => [] }));
    expect(missing).toMatchObject({ id: DENIAL_AUDIT_ITEM, present: false });
    expect(missing.remediation).toContain("never changes audit policy");
    const lacking = detectDenialAudit(() => ({ policy: () => ({ ...SUFFICIENT, fileSystem: { success: true, failure: false } }), auditTargets: () => () => {}, read: () => [] }));
    expect(lacking.reason).toContain("File System failure");
    expect(detectDenialAudit(() => ({ policy: () => SUFFICIENT, auditTargets: () => () => {}, read: () => [] }))).toEqual({ id: DENIAL_AUDIT_ITEM, present: true });
    // On this runner the real detection answers consistently (present or missing with its remediation), never by assumption.
    if (NATIVE) {
      const real = detectDenialAudit();
      expect(real.present || (typeof real.reason === "string" && typeof real.remediation === "string")).toBe(true);
    }
    const double = { policy: () => SUFFICIENT, auditTargets: () => () => {}, read: () => [] };
    expect(isNativeDenialAudit(double)).toBe(false);
    expect(() => composeWindowsBoundary({ platform: "win32", workRoot: suiteRoot("turn-compose"), harnessTurn: { policy: countingPolicy(1),
      settings: () => undefined, audit: double } }, { api: () => new FakeWindowsApi(), probe: () => ({}) as never })).toThrow("must be the native one");
    // Without the turn options the verifier is still composed (and refuses every turn).
    const boundary = composeWindowsBoundary({ platform: "win32", workRoot: suiteRoot("turn-compose") }, { api: () => new FakeWindowsApi(), probe: () => ({}) as never });
    const backends = (boundary.launcher as unknown as { backends: Record<string, unknown> }).backends;
    expect(typeof backends.verifyHarnessTurnBootstrap).toBe("function");
    expect(() => (backends.verifyHarnessTurnBootstrap as (raw: unknown, d: unknown) => unknown)({}, {})).toThrow("os.denial-audit");
    expect(auditPolicyDigest(SUFFICIENT)).toMatch(/^sha-256:/);
  });
});
