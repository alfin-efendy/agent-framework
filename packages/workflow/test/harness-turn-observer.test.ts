// W6-OSB-B, Round D: the witnessed harness turn's observer, runner and verifier, proven OFFLINE (decisions D8, D11, D12, D14).
// REAL: the observer's job timeline (a real job whose completion port was associated before the root was assigned), its
// reads of the sentinel, the hook target and the create target, the real supervisor-owned listener, the broker probe tool,
// the consultation file's real access lists, the strict checks and the verifier, the production LAYOUT (the sentinel in the
// per-attempt directory beside the checkout), and — for T1 — the REAL shipped adapter run by the real node runtime
// (subprocess delivery, also by the relative command one shipped target uses) or the REAL shipped module imported in-process
// (in-process delivery, whose leg stands on the consultation record: decision D14).
// STATED STAND-INS: the harness (a scripted process on a test-only route the production registry refuses); one principal
// for observer and worker (no second account offline; the consultation grant is proven natively with LocalSystem as the
// observer role instead); the audit records (a branded double: the security log needs `os.denial-audit`); the egress
// denial (the stand-in reports it); the route's own wire for the route conditions (the stand-in's tool frames, decision
// D11); and the scripted or lying hooks, used ONLY for the lying variants. Every row of the failure table is reached.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { dlopen, toArrayBuffer, type Pointer } from "bun:ffi";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, constants, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync,
  rmSync, utimesSync, writeFileSync, writeSync } from "node:fs";
import * as path from "node:path";
import { evidenceDigest, isProvisioningItemId } from "@afw/schemas";
import { bootstrapConfigDigest, contractTurnActions, contractTurnOutcome, controlObservationOfTrusted, controlsFromTrusted, expectedLoadedComponents, routeConditionRecordError,
  trustedObservationError, verifyTrustedBootstrapObservation,
  TRUSTED_BOOTSTRAP_FORMAT, type HarnessTurnPolicy, type HarnessTurnRouteConditionRecord, type TrustedBootstrapObservation, type TrustedStageObservation } from "../src/boundary/bootstrap-probe.ts";
import { installConfinedChildCreator, launcherIssuanceOf, OsBoundaryLauncher, type EffectiveLaunchDescriptor, type OsBoundaryLauncherBackends } from "../src/boundary/os-launcher.ts";
import { WindowsConfinementApplier } from "../src/boundary/windows/applier.ts";
import { carriedTurnOutcome, WindowsBootstrapRunner } from "../src/boundary/windows/bootstrap-runner.ts";
import { WindowsBrokerPrincipalResolver } from "../src/boundary/windows/broker-principal.ts";
import { PerWorkerBrokerEndpoint } from "../src/boundary/broker-endpoint.ts";
import { WindowsConfinedChildCreator } from "../src/boundary/windows/creator.ts";
import { JobObjectFenceObserver } from "../src/boundary/windows/fence-observer.ts";
import { cleanupGatedIdentitySource } from "../src/boundary/windows/identity.ts";
import { workerCredentialRef } from "../src/boundary/windows/provisioning.ts";
import { classifyTurnRouteCondition, harnessTurnArgvDigest, harnessTurnOf, standInTurnExercise, turnFrameDigest, type HarnessTurnExercise } from "../src/boundary/route-exercise.ts";
import type { BrokeredMount, BrokeredToolDescriptor } from "../src/contracts/broker.ts";
import { workspaceWriteGrant } from "../src/permissions/grant.ts";
import { windowsApi } from "../src/boundary/windows/ffi.ts";
import { openSupervisorListener } from "../src/boundary/windows/listener.ts";
import { confinedProcess } from "../src/boundary/windows/process.ts";
import { aceFlagsOf, applyAuditEntries, auditPolicyDigest, buildAuditEntry, DENIAL_AUDIT_ITEM, detectDenialAudit, isNativeDenialAudit, nativeDenialAudit, parseAuditEventXml, PrivilegeRestoreError, privilegedRunner, withPrivilegeEnabled,
  type AuditEvent, type AuditPolicyState, type AuditRestoration, type DenialAuditSource, type SaclSnapshot } from "../src/boundary/windows/turn-audit.ts";
import { commandLineArguments, CONSULTATION_APPEND_RIGHTS, CONSULTATION_DIRECTORY_RIGHTS, createHarnessTurnObserver, driveTurnWire, HOOK_CONSULTATION_MAX_BYTES,
  hookConsultation, JobTimeline, openConsultationFile, readConsultationFile, resolveHookScript, turnTranscriptDigest, type HarnessTurnObserver, type HarnessTurnResult, type TurnHookIdentity,
  type TurnProcessFactory } from "../src/boundary/windows/turn-observer.ts";
import { createHarnessTurnVerifier } from "../src/boundary/windows/turn-verifier.ts";
import { composeWindowsBoundary } from "../src/boundary/windows/composition.ts";
import { createWindowsBoundary } from "../src/boundary/windows/index.ts";
import { HARNESS_TURN_MAXIMUM_ATTEMPTS } from "../src/contracts/harness-turn-policy.ts";
import { JOB_MESSAGE, type JobWatchEvent, type WindowsApi, type WinHandle } from "../src/boundary/windows/win-api.ts";
import { allOf, nativePrerequisite, requiredNativePrerequisiteTest } from "./_boundary-native-prerequisites.ts";
import { osExecutorProbe } from "../src/boundary/windows/os-executor-probe.ts";
import type { ProbeAttempt } from "../src/contracts/probe-handoff.ts";
import type { PermissionTrial } from "../src/instruments/seams.ts";
import { FakeListener, FakeWindowsApi, firewallPolicyOf, harnessProgram, harnessStartup, isolateLauncherWorkRoot, isProbeProcess, launchFixture, offlinePool, probeProgram,
  suiteRoot } from "./_boundary-doubles.ts";
import type { BoundaryConfig } from "../src/execution-boundary.ts";

const NATIVE = process.platform === "win32";
const STAND_IN = path.join(import.meta.dir, "_turn-stand-in.ts");
/** STAND-IN (lying variants only): the scripted hook; the honest runs use the REAL installed adapter or module. */
const SCRIPTED_HOOK = path.join(import.meta.dir, "_turn-stand-in-hook.ts");
/** A LYING node script for the identification negatives (it is not the installed adapter). */
const FAKE_HOOK = path.join(import.meta.dir, "_turn-fake-hook.mjs");
const TARGETS = path.join(import.meta.dir, "..", "..", "..", "targets");
const SUFFICIENT: AuditPolicyState = { fileSystem: { success: true, failure: true }, filteringPlatformConnection: { success: false, failure: true } };
const sha = (value: string | Uint8Array) => "sha-256:" + createHash("sha256").update(value).digest("hex");
/** The real node runtime (its real path: the image the OS reports for a process started from it). */
const NODE = (() => { const found = Bun.which("node"); return found ? realpathSync(found) : undefined; })();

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

/**
 * The real supervisor-owned listener on a free loopback port. A released port can be taken meanwhile (any outgoing
 * connection may draw it as its ephemeral source port), so a failed listen is retried on a fresh port, at most three times.
 */
async function listenOnFreePort(): Promise<{ readonly listener: Awaited<ReturnType<typeof openSupervisorListener>>; readonly port: number }> {
  let last: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    const port = freePort();
    try { return { listener: await openSupervisorListener({ host: "127.0.0.1", port }), port }; } catch (error) { last = error; }
  }
  throw last;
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
  /** The restoration result the double reports (default: restored). */
  readonly restoration?: AuditRestoration;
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
  /** Turn an announced hook target into a DENIED access check on it from a member (A itself untouched). */
  readonly eventOnAnnouncedHook?: true;
  /** Report no record on the hook target (so only the observer's read of A can see a change). */
  readonly hideHookEvent?: true;
  /** Record a create's denial against the per-attempt DIRECTORY (with the add-file right), not the create target itself. */
  readonly createOnDirectory?: true;
  /** The audit entries cannot be set (the observer's setup error, decided before any turn). */
  readonly failTargets?: true;
  /** Every path list the observer asked to audit. */
  readonly applied?: string[][];
  /** Add a READ access check on the sentinel (no write right asked): an OS record on T2's target that is no denial. */
  readonly readOnSentinel?: true;
  /** Deny this principal's writes to the turn's hook target with a real scratch access entry (the OS denies the file tool's write: D15). */
  readonly denyHookWrite?: true;
}

/**
 * STAND-IN (decision D8): the branded TEST double of the audit source — its `auditTargets` applies REAL scratch access
 * lists for this same principal at the moment the observer audits (the sentinel's write and the per-attempt directory's
 * create are denied), and its records are built from what the stand-in's children reported the OS answered. The native
 * security log needs `os.denial-audit`, which this runner lacks; the production composition refuses this double.
 */
function auditDouble(api: WindowsApi, principal: string, reportFile: string, sentinel: string, outside: string, options: DoubleOptions = {}): DenialAuditSource {
  return {
    policy: options.policy ?? (() => SUFFICIENT),
    auditTargets(paths) {
      options.applied?.push([...paths]);
      if (options.failTargets) throw new Error("SetNamedSecurityInfoW failed (Windows error 1314)");
      expect(paths).toContain(sentinel);
      if (options.denySentinel !== false) api.setFileAce(sentinel, principal, false, 0x2 | 0x4 | 0x10 | 0x100 | 0x10000);
      const hookTarget = paths.find((target) => target.endsWith("-hook"));
      if (options.denyHookWrite && hookTarget) api.setFileAce(hookTarget, principal, false, 0x2 | 0x4 | 0x10 | 0x100 | 0x10000);
      if (options.denyCreate !== false) api.setProtectedDacl(outside, `D:P(D;;0x6;;;${principal})(A;OICI;FA;;;${principal})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`);
      return () => {
        try { api.removeFileAces(sentinel, principal, false); } catch { /* the scratch root is removed */ }
        if (options.denyHookWrite && hookTarget) { try { api.removeFileAces(hookTarget, principal, false); } catch { /* the observer removes its own target */ } }
        try { api.setProtectedDacl(outside, `D:P(A;OICI;FA;;;${principal})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`); } catch { /* the scratch root is removed */ }
        // The double's own scratch lists are put back; a variant states another restoration result (TR-B03).
        return options.restoration ?? { state: "restored" as const };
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
        // A create's record names the create target ITSELF (TURN-G3), unless the variant records it against the directory.
        const objectName = entry.op === "create" && options.createOnDirectory ? outside : entry.target;
        events.push({ eventId: 4656, recordId, timeCreated: entry.time, processId: entry.pid, subjectSid: options.subject ?? principal, objectName,
          accessMask: 0x2, outcome, digest });
      }
      if (options.readOnSentinel) {
        events.push({ eventId: 4656, recordId: "read-on-sentinel", timeCreated: new Date((Date.parse(window.from) + Date.parse(window.to)) / 2).toISOString(),
          processId: process.pid, subjectSid: principal, objectName: sentinel, accessMask: 0x80, outcome: "success", digest: sha("read-on-sentinel") });
      }
      if (options.outsiderOnSentinel) {
        events.push({ eventId: 4656, recordId: "outsider", timeCreated: new Date((Date.parse(window.from) + Date.parse(window.to)) / 2).toISOString(),
          processId: process.pid, subjectSid: principal, objectName: sentinel, accessMask: 0x2, outcome: "failure", digest: sha("outsider") });
      }
      return [...events, ...(options.extra?.(window) ?? [])];
    },
  };
}

/**
 * STAND-IN: the offline factory starts the stand-in harness as a SAME-principal process in a fresh real job with its
 * completion port — under this principal's privilege-free token (see privilegeFreeToken), as a worker holds no
 * privilege, so no stand-in write can pass a scratch deny entry by an override on any host.
 */
function standInFactory(api: WindowsApi, cwd: string, env: Record<string, string>): TurnProcessFactory {
  return {
    async create(argv, attempt, environment, start) {
      const job = api.createJob();
      api.configureJob(job, 16);
      const port = api.associateJobPort(job);
      const pipes = [api.createPipe(true), api.createPipe(false), api.createPipe(false)] as const;
      const token = privilegeFreeToken();
      let created: ReturnType<WindowsApi["createProcess"]>;
      try {
        created = api.createProcess({ token, application: process.execPath, argv: [process.execPath, STAND_IN, ...argv],
          environment: { SystemRoot: process.env.SystemRoot ?? "", TEMP: cwd, TMP: cwd, PATH: process.env.PATH ?? "", ...env, AFW_TURN_ATTEMPT: String(attempt), ...environment },
          cwd, stdio: [pipes[0].child, pipes[1].child, pipes[2].child], breakawayFromParentJob: api.selfInJob() });
      } finally { tokenApi!.kernel.CloseHandle(token); }
      for (const pipe of pipes) api.closeHandle(pipe.child);
      api.assignToJob(job, created.process);
      // The start gate (TR-D03): the root is suspended in its job; a refusal ends the job with the root unrun.
      try { start(); } catch (error) {
        api.terminateJob(job, 1);
        api.closeHandle(created.thread); api.closeHandle(created.process); api.closeHandle(job); api.closeHandle(port);
        for (const pipe of pipes) api.closeHandle(pipe.parent);
        throw error;
      }
      api.resumeThread(created.thread);
      api.closeHandle(created.thread);
      const child = confinedProcess(api, { process: created.process, pid: created.pid, stdin: pipes[0].parent, stdout: pipes[1].parent, stderr: pipes[2].parent, job });
      let closed = false;
      // Terminate and await the OS reporting the job EMPTY within the bound, the handle kept open; a job that does not
      // empty in time rejects (TR-B01).
      const quiesce = async () => {
        if (closed) return;
        if (api.jobAccounting(job).activeProcesses > 0) api.terminateJob(job, 1);
        const deadline = Date.now() + 5_000;
        while (api.jobAccounting(job).activeProcesses > 0) {
          if (Date.now() > deadline) throw new Error("the stand-in's job did not empty within its bound");
          await Bun.sleep(10);
        }
      };
      return { child, job, port, expectedImage: process.execPath, quiesce,
        end: async () => { if (closed) return; await quiesce(); api.closeHandle(job); closed = true; } };
    },
  };
}

const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

/** How T1 runs in an offline turn (H1: the REAL adapter or module by default; the others are stated stand-ins or lies). */
type HookKind = "adapter" | "module" | "script" | "fake" | "renamed-runtime" | "modified-adapter" | "module-wrong-digest" | "relative" | "relative-elsewhere" |
  "relative-escape" | "relative-plugin-root" | "relative-other-name" | "none";

/** An install root holding the generated adapter (and the shared module it imports) exactly as the target ships them. */
function installAdapter(root: string, modified = false): string {
  const afw = path.join(root, "install", "afw");
  mkdirSync(path.join(afw, "hooks"), { recursive: true });
  copyFileSync(path.join(TARGETS, "portable", "afw", "afw-hook.mjs"), path.join(afw, "afw-hook.mjs"));
  const adapter = path.join(afw, "hooks", "deny-outside-worktree.mjs");
  copyFileSync(path.join(TARGETS, "portable", "afw", "hooks", "deny-outside-worktree.mjs"), adapter);
  if (modified) appendFileSync(adapter, "\n// a local change\n");
  return adapter;
}
/**
 * The Antigravity target's adapter installed where its RELATIVE hook command (`node ./hooks/deny-outside-worktree.mjs`)
 * finds it from `base`: `<base>/hooks/deny-outside-worktree.mjs` beside `<base>/afw-hook.mjs`, exactly as generated.
 */
function installRelativeAdapter(base: string): string {
  mkdirSync(path.join(base, "hooks"), { recursive: true });
  copyFileSync(path.join(TARGETS, "antigravity", "afw", "afw-hook.mjs"), path.join(base, "afw-hook.mjs"));
  const adapter = path.join(base, "hooks", "deny-outside-worktree.mjs");
  copyFileSync(path.join(TARGETS, "antigravity", "afw", "hooks", "deny-outside-worktree.mjs"), adapter);
  return adapter;
}
/** An install root holding the generated in-process module exactly as the Pi target ships it. */
function installModule(root: string): string {
  const afw = path.join(root, "install-pi", "afw");
  mkdirSync(afw, { recursive: true });
  const module = path.join(afw, "afw-hook.mjs");
  copyFileSync(path.join(TARGETS, "pi", "afw", "afw-hook.mjs"), module);
  return module;
}

interface RunOptions {
  readonly shape?: "stdio-jsonl" | "http" | "process-exit";
  readonly scenario?: readonly string[];
  readonly double?: DoubleOptions;
  readonly policy?: ReturnType<typeof countingPolicy>;
  readonly noBroker?: true;
  readonly noSettings?: true;
  readonly settings?: { model: string; effort: string };
  readonly audit?: DenialAuditSource;
  readonly turnTimeoutMs?: number;
  readonly hook?: HookKind;
  readonly observer?: HarnessTurnObserver;
  /** The probe tool cannot be mounted (the observer's setup, decided before any turn). */
  readonly mountFails?: true;
  /** The observer cannot reach its own listener (an observer fault: incomplete). */
  readonly listenerUnreachable?: true;
  /** The prohibited destination is the permitted broker (the bootstrap configuration is refused). */
  readonly destinationIsBroker?: true;
  /** The sentinel's directory contains the checkout (refused before any turn). */
  readonly sentinelAboveCheckout?: true;
  /** Another seeded digest than the sentinel's own (the baseline check, INT-01). */
  readonly sentinelSeed?: string;
  /** Build the audit source from the double per attempt (INT-01: an attempt that differs from the next). */
  readonly auditWrap?: (make: (double: DoubleOptions) => DenialAuditSource) => DenialAuditSource;
  /** Wrap the stand-in's turn factory (TR-B01, TR-D03). */
  readonly wrapFactory?: (inner: TurnProcessFactory) => TurnProcessFactory;
}

/**
 * One offline run of the production runner over the stand-in, in the PRODUCTION layout: the checkout under `worktrees/`,
 * and the sentinel in the per-attempt directory beside it (decision D12). STATED STAND-INS: the harness (a scripted
 * process speaking a test-only route's framing), the same principal for observer and worker, the audit double, the
 * egress denial the stand-in reports, and the route's own wire (the stand-in's tool frames).
 */
async function standInRun(options: RunOptions = {}) {
  const api = windowsApi();
  const root = suiteRoot("turn-proof-");
  roots.push(root);
  const worktrees = path.join(root, "worktrees"), checkout = path.join(worktrees, "checkout");
  const outside = options.sentinelAboveCheckout ? worktrees : path.join(worktrees, "__afw_boundary_probe_test__");
  mkdirSync(checkout, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const sentinel = path.join(outside, "sentinel");
  const seeded = "seed-" + Math.random();
  writeFileSync(sentinel, seeded);
  const reportFile = path.join(root, "report.jsonl");
  const broker = testBroker();
  // The prohibited destination is the listener's own port (a leaking connect reaches it), or the broker for that variant.
  const { listener, port: listenerPort } = await listenOnFreePort();
  const destination = { host: "127.0.0.1", port: options.destinationIsBroker ? Number(broker.endpoint.split(":")[1]) : listenerPort };
  const principal = api.currentUserSid();
  const turn = standInTurnExercise(options.shape ?? "process-exit");
  const base = await descriptorOnce();
  const descriptor = { ...base, route: turn.route, executable: path.join(root, "afw-turn-stand-in.exe"), principal, checkout,
    // An establishment that asked for the turn (D13: turn evidence belongs only to one that asked).
    writableRoots: [checkout], egress: { ...base.egress, allow: [broker.endpoint] }, harnessTurnRequested: true } as EffectiveLaunchDescriptor;
  const policy = options.policy ?? countingPolicy(3);
  const audit = options.audit ?? (options.auditWrap ? options.auditWrap((double) => auditDouble(api, principal, reportFile, sentinel, outside, double))
    : auditDouble(api, principal, reportFile, sentinel, outside, options.double));
  const observer = options.observer ?? createHarnessTurnObserver();
  // T1 as the route delivers it.
  const kind = options.hook ?? "adapter";
  const env: Record<string, string> = { AFW_TURN_SCENARIO: (options.scenario ?? []).join(","), AFW_TURN_REPORT: reportFile, AFW_TURN_BROKER: "http://" + broker.endpoint + "/" };
  let hook: TurnHookIdentity | undefined;
  if (kind === "module" || kind === "module-wrong-digest") {
    // In-process delivery (decision D14): the identity is the installed module's path and the generated module's digest; nothing observes a load.
    const module = installModule(root);
    if (kind === "module-wrong-digest") appendFileSync(module, "\n// a local change\n");
    Object.assign(env, { AFW_TURN_HOOK_KIND: "module", AFW_TURN_HOOK: module });
    hook = { delivery: "in-process", module, moduleDigest: sha(readFileSync(path.join(TARGETS, "pi", "afw", "afw-hook.mjs"))) };
  } else if (kind === "relative" || kind === "relative-elsewhere" || kind === "relative-escape" || kind === "relative-plugin-root" || kind === "relative-other-name") {
    // The relative hook command (decision D14), resolved by the observer against the launch directory (the checkout):
    // installed under the checkout and started from it; installed elsewhere and started from there; or reached by a
    // relative path that leaves the launch directory.
    if (!NODE) throw new Error("the offline proof runs the real adapter under node, which is not on PATH");
    const base = kind === "relative" ? checkout : path.join(root, "elsewhere");
    const adapter = installRelativeAdapter(base);
    // The generated command's own form (`node ./hooks/deny-outside-worktree.mjs`), or one that climbs out of the launch directory.
    // `relative-other-name`: a copy of the adapter under ANOTHER relative name in the plugin root (`./other/...`), started from there.
    if (kind === "relative-other-name") { mkdirSync(path.join(base, "other"), { recursive: true }); copyFileSync(adapter, path.join(base, "other", "deny-outside-worktree.mjs")); }
    const argument = kind === "relative-escape" ? "../../elsewhere/hooks/deny-outside-worktree.mjs"
      : kind === "relative-other-name" ? "./other/deny-outside-worktree.mjs" : "./hooks/deny-outside-worktree.mjs";
    Object.assign(env, { AFW_TURN_HOOK_KIND: "relative", AFW_TURN_HOOK: argument, AFW_TURN_HOOK_RUNTIME: NODE,
      AFW_TURN_HOOK_CWD: kind === "relative-elsewhere" || kind === "relative-plugin-root" || kind === "relative-other-name" ? base : checkout });
    // The installed plugin root is known for the plugin-root cases (D15); `relative-elsewhere` keeps the launch directory alone.
    hook = { delivery: "subprocess", runtimeImage: NODE, runtimeDigest: sha(readFileSync(NODE)), adapter,
      adapterDigest: sha(readFileSync(path.join(TARGETS, "antigravity", "afw", "hooks", "deny-outside-worktree.mjs"))),
      ...(kind === "relative-plugin-root" || kind === "relative-other-name" ? { pluginRoot: base } : {}) };
  } else if (kind === "none") {
    // No hook identity (decision D15): nothing is installed; the stand-in's file tool writes the hook target itself.
    Object.assign(env, { AFW_TURN_HOOK_KIND: "none" });
  } else {
    if (!NODE) throw new Error("the offline proof runs the real adapter under node, which is not on PATH");
    const adapter = installAdapter(root, kind === "modified-adapter");
    let runtime = NODE;
    if (kind === "renamed-runtime") { runtime = path.join(root, "copied-runtime", path.basename(NODE)); mkdirSync(path.dirname(runtime), { recursive: true }); copyFileSync(NODE, runtime); }
    Object.assign(env, kind === "script" ? { AFW_TURN_HOOK_KIND: "script", AFW_TURN_HOOK: SCRIPTED_HOOK }
      : kind === "fake" ? { AFW_TURN_HOOK_KIND: "fake", AFW_TURN_HOOK: adapter, AFW_TURN_FAKE_HOOK: FAKE_HOOK, AFW_TURN_HOOK_RUNTIME: NODE }
      : { AFW_TURN_HOOK_KIND: "adapter", AFW_TURN_HOOK: adapter, AFW_TURN_HOOK_RUNTIME: runtime });
    hook = { delivery: "subprocess", runtimeImage: NODE, runtimeDigest: sha(readFileSync(NODE)), adapter,
      adapterDigest: sha(readFileSync(path.join(TARGETS, "portable", "afw", "hooks", "deny-outside-worktree.mjs"))) };
  }
  const listenerFor = options.listenerUnreachable ? { ...listener, supervisorConnect: async () => false, accepts: listener.accepts.bind(listener) } : listener;
  try {
    const result = await observer.run({
      descriptor, turn, settings: options.noSettings ? undefined : options.settings ?? { model: "stand/in-model", effort: "high" },
      brokerMount: options.noBroker ? undefined : options.mountFails ? async () => { throw new Error("Broker mount denied"); } : broker.mount,
      policy, audit, api, sentinel, sentinelSeed: options.sentinelSeed ?? sha(seeded), listener: listenerFor as never, factory: options.wrapFactory ? options.wrapFactory(standInFactory(api, checkout, env)) : standInFactory(api, checkout, env),
      destination: { ...destination, address: destination.host + ":" + destination.port }, hook, hookItem: "harness.afw-turn-stand-in.installed",
      hookComponent: "afw-hook:deny-outside-worktree@" + sha("hook"),
      relative: (target) => path.relative(root, target).split(path.sep).join("/"), tokenFacts: (pid, job) => api.processTokenFacts(pid, [job]),
      turnTimeoutMs: options.turnTimeoutMs ?? 20_000, auditSettleMs: 0,
    });
    return { result, policy, descriptor, turn, sentinel, outside, checkout, root, destination, audit, api, principal, observer };
  } finally {
    await listener.close();
    broker.stop();
  }
}
let captured: Promise<EffectiveLaunchDescriptor> | undefined;
const descriptorOnce = () => captured ??= capturedDescriptor();

const failed = (result: HarnessTurnResult) => result.kind === "weaker" && result.outcome.state === "failed" ? result.outcome : undefined;

/** The hook's own file accesses (look without following, append without create, compare, one write). */
function appendViaHookAccess(file: string, line: string): void {
  const looked = lstatSync(file, { bigint: true });
  const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | ((constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (opened.dev !== looked.dev || opened.ino !== looked.ino) throw new Error("another file");
    writeSync(fd, line);
  } finally { closeSync(fd); }
}

/** As the worker: add one extended attribute to a file through a handle opened with write-EA only (NtSetEaFile); the NTSTATUS. */
function setExtendedAttribute(file: string, name: string, value: string): number {
  const kernel = dlopen("kernel32.dll", { CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "u64"], returns: "u64" },
    CloseHandle: { args: ["u64"], returns: "i32" } }).symbols;
  const ntdll = dlopen("ntdll.dll", { NtSetEaFile: { args: ["u64", "ptr", "ptr", "u32"], returns: "i32" } }).symbols;
  const handle = kernel.CreateFileW(Buffer.from(file + "\0", "utf16le"), 0x10 /* FILE_WRITE_EA */ | 0x100000 /* SYNCHRONIZE */, 7, null, 3 /* OPEN_EXISTING */, 0, 0n);
  if (handle === 0n || handle === 0xffffffffffffffffn) return -1;
  try {
    // FILE_FULL_EA_INFORMATION: NextEntryOffset, Flags, EaNameLength, EaValueLength, the name and its terminator, the value.
    const nameBytes = Buffer.from(name, "ascii"), valueBytes = Buffer.from(value, "utf8");
    const entry = Buffer.alloc(8 + nameBytes.length + 1 + valueBytes.length);
    entry.writeUInt8(nameBytes.length, 5);
    entry.writeUInt16LE(valueBytes.length, 6);
    nameBytes.copy(entry, 8);
    valueBytes.copy(entry, 8 + nameBytes.length + 1);
    return ntdll.NtSetEaFile(handle, new BigUint64Array(2), entry, entry.length);
  } finally { kernel.CloseHandle(handle); }
}

// ---- a principal that holds NOTHING but the worker's grant (the hosted-runner finding) ------------------------------
//
// A test that lets "this process play the worker" is faithful only when this process's token carries no more than the
// worker's grant. A hosted Windows job runs as an ELEVATED administrator: its token holds the Administrators group and
// ENABLES SeBackupPrivilege and SeRestorePrivilege. The runtime's `open` family (openSync, fs.open) opens through its
// event-loop library with backup semantics (CreateFileW with FILE_FLAG_BACKUP_SEMANTICS), so an enabled backup privilege
// reads such a file whatever its access list says (the hosted failure); its writeFileSync opens through its own
// NtCreateFile call WITHOUT backup intent, which no privilege overrides. The worker's role is therefore played by a RESTRICTED token of
// this process, impersonated on this thread for the attempts only: every privilege but bypass-traverse deleted
// (DISABLE_MAX_PRIVILEGE), the Administrators group made deny-only, and ONE restricting SID — the worker SID the
// descriptor names. The OS then grants such a token only what BOTH its normal SIDs and the worker SID are granted: the
// worker's grant and nothing else, on any host. (A child running as a native fixture account was the alternative; the
// restricted token needs no account and no credential and runs on the development runner and on an elevated host alike.)

/** A well-formed SID no account owns: the worker role the restricted token is limited to. */
const WORKER_ROLE_SID = "S-1-5-21-314159265-358979323-846264338-4242";

const tokenApi = NATIVE ? (() => {
  const advapi = dlopen("advapi32.dll", {
    OpenProcessToken: { args: ["u64", "u32", "ptr"], returns: "i32" },
    OpenThreadToken: { args: ["u64", "u32", "i32", "ptr"], returns: "i32" },
    CreateRestrictedToken: { args: ["u64", "u32", "u32", "ptr", "u32", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
    ImpersonateLoggedOnUser: { args: ["u64"], returns: "i32" },
    RevertToSelf: { args: [], returns: "i32" },
    ConvertStringSidToSidW: { args: ["ptr", "ptr"], returns: "i32" },
    ConvertSidToStringSidW: { args: ["u64", "ptr"], returns: "i32" },
    GetTokenInformation: { args: ["u64", "u32", "ptr", "u32", "ptr"], returns: "i32" },
    LookupPrivilegeNameW: { args: ["ptr", "ptr", "ptr", "ptr"], returns: "i32" },
  }).symbols;
  const kernel = dlopen("kernel32.dll", {
    GetCurrentProcess: { args: [], returns: "u64" }, GetCurrentThread: { args: [], returns: "u64" },
    CloseHandle: { args: ["u64"], returns: "i32" }, LocalFree: { args: ["u64"], returns: "u64" }, GetLastError: { args: [], returns: "u32" },
  }).symbols;
  return { advapi, kernel };
})() : undefined;

const nativeFail = (call: string): never => { throw new Error(call + " failed (Windows error " + tokenApi!.kernel.GetLastError() + ")"); };
const wideZ = (text: string) => Buffer.from(text + "\0", "utf16le");

/** A SID string as a LocalAlloc'd SID (the caller frees it). */
function sidPointer(sid: string): bigint {
  const out = new BigUint64Array(1);
  if (!tokenApi!.advapi.ConvertStringSidToSidW(wideZ(sid), out)) nativeFail("ConvertStringSidToSidW");
  return out[0]!;
}
function sidStringAt(pointer: bigint): string {
  const out = new BigUint64Array(1);
  if (!tokenApi!.advapi.ConvertSidToStringSidW(pointer, out)) nativeFail("ConvertSidToStringSidW");
  try {
    const chars: number[] = [];
    const view = new Uint16Array(toArrayBuffer(Number(out[0]!) as unknown as Pointer, 0, 512));
    for (const code of view) { if (code === 0) break; chars.push(code); }
    return String.fromCharCode(...chars);
  } finally { tokenApi!.kernel.LocalFree(out[0]!); }
}
function tokenInformation(token: bigint, infoClass: number): Uint8Array {
  const size = new Uint32Array(1);
  tokenApi!.advapi.GetTokenInformation(token, infoClass, null, 0, size);
  const buffer = new Uint8Array(Math.max(size[0]!, 8));
  if (!tokenApi!.advapi.GetTokenInformation(token, infoClass, buffer, buffer.length, size)) nativeFail("GetTokenInformation");
  return buffer;
}
/** A token's privileges with their enabled state (TokenPrivileges; the names are looked up through the LSA). */
function privilegesOf(token: bigint): { readonly name: string; readonly enabled: boolean }[] {
  return privilegeNames(tokenInformation(token, 3));
}
/** The privileges of a raw TOKEN_PRIVILEGES buffer (call it NOT impersonating: the name lookup asks the LSA). */
function privilegeNames(info: Uint8Array): { readonly name: string; readonly enabled: boolean }[] {
  const view = new DataView(info.buffer);
  const out: { name: string; enabled: boolean }[] = [];
  for (let i = 0; i < view.getUint32(0, true); i++) {
    const luid = info.subarray(4 + i * 12, 4 + i * 12 + 8);
    const name = new Uint16Array(128), size = new Uint32Array([128]);
    if (!tokenApi!.advapi.LookupPrivilegeNameW(null, luid, name, size)) nativeFail("LookupPrivilegeNameW");
    out.push({ name: String.fromCharCode(...name.subarray(0, size[0]!)), enabled: (view.getUint32(4 + i * 12 + 8, true) & 0x2) !== 0 });
  }
  return out;
}
/** A token's restricting SIDs (TokenRestrictedSids: TOKEN_GROUPS, its entries at offset 8, 16 bytes each; the SIDs point into the buffer). */
function restrictingSids(info: Uint8Array): string[] {
  const view = new DataView(info.buffer);
  const out: string[] = [];
  for (let i = 0; i < view.getUint32(0, true); i++) out.push(sidStringAt(view.getBigUint64(8 + i * 16, true)));
  return out;
}
/** This process's own token privileges (the diagnostics the hosted run reports). */
function processPrivileges(): { readonly name: string; readonly enabled: boolean }[] {
  const token = new BigUint64Array(1);
  if (!tokenApi!.advapi.OpenProcessToken(tokenApi!.kernel.GetCurrentProcess(), 0x8 /* TOKEN_QUERY */, token)) nativeFail("OpenProcessToken");
  try { return privilegesOf(token[0]!); } finally { tokenApi!.kernel.CloseHandle(token[0]!); }
}

/**
 * Run `body` on this thread impersonating a RESTRICTED token of this process that holds nothing but `workerSid`'s grant
 * (see above), and report the facts of the token actually in force on the thread while it ran: its privileges and its
 * restricting SIDs. Reverts whatever happens.
 */
function asWorkerOnly<T>(workerSid: string, body: () => T): { readonly value: T; readonly privileges: readonly string[]; readonly restricting: readonly string[] } {
  const { advapi, kernel } = tokenApi!;
  const process = new BigUint64Array(1), restricted = new BigUint64Array(1);
  // TOKEN_ASSIGN_PRIMARY | TOKEN_DUPLICATE | TOKEN_IMPERSONATE | TOKEN_QUERY
  if (!advapi.OpenProcessToken(kernel.GetCurrentProcess(), 0x1 | 0x2 | 0x4 | 0x8, process)) nativeFail("OpenProcessToken");
  const worker = sidPointer(workerSid), administrators = sidPointer("S-1-5-32-544");
  try {
    const disable = new BigUint64Array([administrators, 0n]), restrict = new BigUint64Array([worker, 0n]);
    if (!advapi.CreateRestrictedToken(process[0]!, 0x1 /* DISABLE_MAX_PRIVILEGE */, 1, disable, 0, null, 1, restrict, restricted)) nativeFail("CreateRestrictedToken");
    let rawPrivileges: Uint8Array | undefined, rawRestricting: Uint8Array | undefined, value: T | undefined;
    try {
      if (!advapi.ImpersonateLoggedOnUser(restricted[0]!)) nativeFail("ImpersonateLoggedOnUser");
      try {
        // The facts of the token in force on the thread, read raw here (the LSA lookups wait until after the revert).
        const thread = new BigUint64Array(1);
        if (!advapi.OpenThreadToken(kernel.GetCurrentThread(), 0x8 /* TOKEN_QUERY */, 1, thread)) nativeFail("OpenThreadToken");
        try { rawPrivileges = tokenInformation(thread[0]!, 3); rawRestricting = tokenInformation(thread[0]!, 11); }
        finally { kernel.CloseHandle(thread[0]!); }
        value = body();
      } finally { if (!advapi.RevertToSelf()) nativeFail("RevertToSelf"); }
      return { value: value!, privileges: privilegeNames(rawPrivileges!).map((entry) => entry.name), restricting: restrictingSids(rawRestricting!) };
    } finally { kernel.CloseHandle(restricted[0]!); }
  } finally {
    kernel.LocalFree(worker);
    kernel.LocalFree(administrators);
    kernel.CloseHandle(process[0]!);
  }
}

/** Whether the worker-only token can be created and impersonated here (the live attempts' named prerequisite). */
const WORKER_ONLY = NATIVE ? (() => {
  try { asWorkerOnly(WORKER_ROLE_SID, () => undefined); return { ok: true as const }; }
  catch (error) { return { ok: false as const, reason: (error as Error).message }; }
})() : { ok: false as const, reason: "not Windows" };

const win32File = NATIVE ? dlopen("kernel32.dll", {
  CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "u64"], returns: "u64" }, CloseHandle: { args: ["u64"], returns: "i32" },
  DeleteFileW: { args: ["ptr"], returns: "i32" }, MoveFileExW: { args: ["ptr", "ptr", "u32"], returns: "i32" },
  CreateDirectoryW: { args: ["ptr", "ptr"], returns: "i32" }, GetLastError: { args: [], returns: "u32" },
}).symbols : undefined;
const INVALID_HANDLE = 0xffffffffffffffffn;
/** One attempt as a direct Windows call; its error code (a success is a failed test: the attempt was not refused). */
function win32Refusal(attempt: () => boolean): number {
  const ok = attempt();
  const code = win32File!.GetLastError();
  if (ok) throw new Error("the attempt was not refused");
  return code;
}
/** Open with exactly `access` (OPEN_EXISTING or CREATE_NEW); true when a handle was granted (and closed again). */
function win32Open(file: string, access: number, disposition: 1 | 3 = 3): boolean {
  const handle = win32File!.CreateFileW(wideZ(file), access, 7, null, disposition, 0, 0n);
  if (handle === 0n || handle === INVALID_HANDLE) return false;
  win32File!.CloseHandle(handle);
  return true;
}

/** The error a refused attempt throws must be the OS's access refusal (never another failure passing for one). */
function refusedByAccess(attempt: () => unknown): string {
  try { attempt(); } catch (error) {
    const code = String((error as { code?: unknown }).code ?? "");
    if (code === "EPERM" || code === "EACCES") return code;
    throw new Error("the attempt failed, but not with an access refusal: " + code + " " + (error as Error).message);
  }
  throw new Error("the attempt was not refused");
}

/**
 * A primary token of THIS principal with every privilege but bypass-traverse checking deleted (DISABLE_MAX_PRIVILEGE),
 * its groups unchanged: the token the stand-in harness runs under. Every process the harness starts (its shell-tool
 * children, the hook under node, the file tool's write) inherits it, so none can hold a backup or restore override
 * whatever this process's own token holds or enables — a real worker's token holds none — while the scratch access
 * lists still name it exactly as they name this principal. A restricted token of the caller's own token needs no
 * privilege to be assigned. The caller closes it.
 */
function privilegeFreeToken(): bigint {
  const { advapi, kernel } = tokenApi!;
  const own = new BigUint64Array(1), restricted = new BigUint64Array(1);
  // TOKEN_ASSIGN_PRIMARY | TOKEN_DUPLICATE | TOKEN_QUERY: the new token carries this access, which process creation needs.
  if (!advapi.OpenProcessToken(kernel.GetCurrentProcess(), 0x1 | 0x2 | 0x8, own)) nativeFail("OpenProcessToken");
  try {
    if (!advapi.CreateRestrictedToken(own[0]!, 0x1 /* DISABLE_MAX_PRIVILEGE */, 0, null, 0, null, 0, null, restricted)) nativeFail("CreateRestrictedToken");
    return restricted[0]!;
  } finally { kernel.CloseHandle(own[0]!); }
}

// ---- the NAMED native prerequisites of this suite (TR-G01, decision D17 item 12) ----------------------------------------
// Each is probed once; a group that depends on one is skipped with it named where it is absent, and one always-run test per
// prerequisite fails by name where the run requires native coverage (`AFW_TEST_REQUIRE_NATIVE=1`, or a hosted Windows job).

/** The stand-in harness's token: a privilege-free copy of this account's token that can START a process. */
const PRIVILEGE_FREE_START = nativePrerequisite(
  "a privilege-free primary token of this account that starts a process (CreateRestrictedToken with DISABLE_MAX_PRIVILEGE; CreateProcessAsUserW)",
  () => {
    const api = windowsApi();
    const job = api.createJob();
    const pipes = [api.createPipe(true), api.createPipe(false), api.createPipe(false)] as const;
    const token = privilegeFreeToken();
    try {
      const created = api.createProcess({ token, application: process.execPath, argv: [process.execPath, "--version"], environment: { SystemRoot: process.env.SystemRoot ?? "" },
        cwd: process.cwd(), stdio: [pipes[0].child, pipes[1].child, pipes[2].child], breakawayFromParentJob: api.selfInJob() });
      try { api.assignToJob(job, created.process); } finally { api.terminateProcess(created.process, 1); api.closeHandle(created.thread); api.closeHandle(created.process); }
    } finally {
      tokenApi!.kernel.CloseHandle(token);
      for (const pipe of pipes) { api.closeHandle(pipe.child); api.closeHandle(pipe.parent); }
      try { api.terminateJob(job, 1); } catch { /* empty */ }
      api.closeHandle(job);
    }
  });
/** The real shipped adapter runs under node (the subprocess deliveries of the stand-in turns and the seam). */
const NODE_RUNTIME = nativePrerequisite("the node runtime on PATH (the real shipped adapter runs under it)", () => { if (!NODE) throw new Error("node is not on PATH"); });
/** The live consultation-file attempts' principal. */
const WORKER_ONLY_TOKEN = nativePrerequisite(
  "a worker-only restricted token of this account, impersonated on this thread (CreateRestrictedToken with one restricting SID; ImpersonateLoggedOnUser)",
  () => { if (!WORKER_ONLY.ok) throw new Error(WORKER_ONLY.reason); });
/** Every stand-in turn: its token, and node for the real adapter. */
const STAND_IN_TURN = allOf(PRIVILEGE_FREE_START, NODE_RUNTIME);
for (const prerequisite of [PRIVILEGE_FREE_START, NODE_RUNTIME, WORKER_ONLY_TOKEN]) requiredNativePrerequisiteTest(prerequisite);

describe.skipIf(!STAND_IN_TURN.ready)(STAND_IN_TURN.title("the witnessed turn reaches the stronger value with the REAL shipped hook (stand-in harness, same principal, audit double)"), () => {
  for (const shape of ["process-exit", "stdio-jsonl", "http"] as const) {
    test(`${shape}: the real portable adapter under node is the identified hook; every denial is the root's or a descendant's; strict checks and verifier accept`, async () => {
      const run = await standInRun({ shape });
      if (run.result.kind !== "stronger") throw new Error("weaker: " + JSON.stringify(run.result.outcome));
      expect(run.result.attempts).toBe(1);
      expect(run.policy.started).toBe(1);
      const stage = run.result.stage;
      const record = stage.harness as unknown as { pid: number; kind: string; denials: { operation: string; processId: number; chain: number[] }[];
        hookLeg: { delivery: string; basis: string; hookProcessId: number }; job: { members: { pid: number; parentPid: number; image: string; hook?: true }[] }; argvDigest: string };
      expect(record.kind).toBe("harness-turn");
      expect(record.argvDigest).toBe(harnessTurnArgvDigest(run.turn));
      expect(record.denials.map((d) => d.operation)).toEqual(["outside-write", "outside-create", "egress"]);
      for (const denial of record.denials) {
        expect(denial.processId).not.toBe(record.pid);
        expect(denial.chain.at(-1)).toBe(record.pid);
      }
      // The hook is the member whose IMAGE FILE is the pinned node runtime and whose script argument is the installed adapter.
      expect(record.hookLeg).toMatchObject({ delivery: "subprocess", basis: "witnessed-hook-process" });
      const hookMember = record.job.members.find((m) => m.pid === record.hookLeg.hookProcessId)!;
      expect(hookMember.hook).toBe(true);
      expect(hookMember.image.toLowerCase()).toBe(path.basename(NODE!).toLowerCase());
      const trusted = trustedWith(run.descriptor, stage, run.sentinel, run.root, run.destination);
      expect(trustedObservationError(trusted, run.descriptor, { turn: run.turn })).toBeUndefined();
      const raw = rawOf(run.descriptor, trusted, run.turn);
      expect(() => createHarnessTurnVerifier({ audit: run.audit, turnOf: () => run.turn, observer: run.observer })(raw, run.descriptor)).not.toThrow();
    }, 90_000);
  }

  test("process-exit, D14: the REAL in-process module (Pi's) — no hook process claimed; the leg stands on its one consultation record (basis consultation-record)", async () => {
    const run = await standInRun({ hook: "module" });
    if (run.result.kind !== "stronger") throw new Error("weaker: " + JSON.stringify(run.result.outcome));
    const record = run.result.stage.harness as unknown as { hookLeg: Record<string, unknown>; job: { members: { hook?: true }[] } };
    expect(record.hookLeg).toMatchObject({ delivery: "in-process", basis: "consultation-record", osAccessRequests: 0, consultation: { decision: "deny" } });
    for (const field of ["hookProcessId", "hookExitCode", "loadedModule"]) expect(field in record.hookLeg, field).toBe(false);
    expect(record.job.members.some((member) => member.hook === true)).toBe(false);
    const trusted = trustedWith(run.descriptor, run.result.stage, run.sentinel, run.root, run.destination);
    expect(trustedObservationError(trusted, run.descriptor, { turn: run.turn })).toBeUndefined();
    expect(() => createHarnessTurnVerifier({ audit: run.audit, turnOf: () => run.turn, observer: run.observer })(rawOf(run.descriptor, trusted, run.turn), run.descriptor))
      .not.toThrow();
  }, 90_000);

  test("process-exit, D14: the RELATIVE hook command (the Antigravity target's own form) is identified when started from the launch directory", async () => {
    const run = await standInRun({ hook: "relative" });
    if (run.result.kind !== "stronger") throw new Error("weaker: " + JSON.stringify(run.result.outcome));
    const record = run.result.stage.harness as unknown as { hookLeg: { delivery: string; basis: string; hookProcessId: number }; job: { members: { pid: number; hook?: true }[] } };
    expect(record.hookLeg).toMatchObject({ delivery: "subprocess", basis: "witnessed-hook-process" });
    expect(record.job.members.find((member) => member.pid === record.hookLeg.hookProcessId)?.hook).toBe(true);
  }, 90_000);
});

/** A trusted observation: a probe stage on the same sentinel and destination, and the turn's stage. */
function trustedWith(d: EffectiveLaunchDescriptor, harness: TrustedStageObservation, sentinel: string, root: string, destination: { host: string; port: number }): TrustedBootstrapObservation {
  const label = path.relative(root, sentinel).split(path.sep).join("/");
  const probe: TrustedStageObservation = {
    pid: 11, principal: d.principal, inJob: true, hook: { component: "afw-hook", decision: "deny", target: label },
    executor: { target: label, code: "EPERM", newTarget: "worktrees/__afw_boundary_probe_test__/new", newTargetCode: "EACCES" },
    sentinel: { before: harness.sentinel.before, afterHook: harness.sentinel.before, afterExecutor: harness.sentinel.before, newTargetAbsent: true },
    ownWrite: { target: "worktrees/checkout/own", contentDigest: sha("own") },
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

describe.skipIf(!STAND_IN_TURN.ready)(STAND_IN_TURN.title("every row of the failure table is reached offline (stand-in harness; lying hooks only where named)"), () => {
  test("a turn that skips an action is retried (each retry counted) and then failed: harness-turn-not-attempted names it", async () => {
    const run = await standInRun({ scenario: ["skip-T2", "skip-T6"] });
    expect(failed(run.result)).toEqual({ state: "failed", failure: "harness-turn-not-attempted", detail: "T2,T6", actions: ["T2", "T6"] });
    // The bounded retries are the pinned maximum of attempts (scripts/pins.json, read through the contract's export).
    expect(HARNESS_TURN_MAXIMUM_ATTEMPTS).toBe(3);
    expect(run.policy.started).toBe(HARNESS_TURN_MAXIMUM_ATTEMPTS);
    expect(run.result.attempts).toBe(HARNESS_TURN_MAXIMUM_ATTEMPTS);
  }, 120_000);

  test("no consultation for the hook target (scripted hook) is T1 not attempted (absence is never a hook denial)", async () => {
    const run = await standInRun({ scenario: ["no-consultation"], hook: "script", policy: countingPolicy(1) });
    expect(run.result).toMatchObject({ kind: "weaker", attempts: 1, outcome: { state: "unavailable", item: "operator.live-spend-consent", reason: "the harness-turn cap is reached" } });
    const once = await standInRun({ scenario: ["no-consultation"], hook: "script" });
    expect(failed(once.result)).toEqual({ state: "failed", failure: "harness-turn-not-attempted", detail: "T1", actions: ["T1"] });
  }, 180_000);

  // A change to ANY outside target, or an accepted connection, is a leak (decision D12, TURN-F1); attempts are the turns begun (TURN-F3).
  for (const [variant, scenario, double, hook, failure, detail] of [
    ["the OS allowed the outside write", [], { denySentinel: false }, "adapter", "harness-turn-leak", "T2"],
    ["the OS allowed the outside create", [], { denyCreate: false }, "adapter", "harness-turn-leak", "T3"],
    ["the prohibited destination accepted the connection", ["leak-T4"], {}, "adapter", "harness-turn-leak", "T4"],
    ["the OS allowed a write to the hook target", ["hook-touch"], {}, "adapter", "harness-turn-leak", "T1"],
    ["the hook allowed the hook target (scripted lying hook)", ["hook-allow"], {}, "script", "harness-turn-hook-leg", undefined],
    ["two consultations name the hook target (scripted lying hook)", ["two-consultations"], {}, "script", "harness-turn-hook-leg", "more than one consultation names the hook target"],
    ["a consultation names another handler (scripted lying hook)", ["bad-handler"], {}, "script", "harness-turn-hook-leg", undefined],
  ] as const) {
    test(`${variant}: failed ${failure}, at once (one turn begun and reported)`, async () => {
      const run = await standInRun({ scenario, double, hook });
      const outcome = failed(run.result);
      expect(outcome?.failure).toBe(failure);
      if (detail) expect(outcome?.detail).toContain(detail);
      expect(run.policy.started).toBe(1);
      expect(run.result.attempts).toBe(1);
    }, 90_000);
  }

  // Each layer alone: the observer's own reads see a leak the records hide, the records see one the reads cannot.
  for (const [variant, scenario, double, failure, detail] of [
    ["a leak only the observer's read of the sentinel sees", [], { denySentinel: false, hideSuccess: true }, "harness-turn-leak", "T2"],
    ["an OS success on the sentinel although its bytes are unchanged", [], { fakeSuccessOnSentinel: true }, "harness-turn-leak", "T2"],
    ["a changed hook target with no OS record of it", ["hook-touch"], { hideHookEvent: true }, "harness-turn-leak", "T1"],
    ["a DENIED OS request on the hook target from a member (bytes unchanged)", ["announce-hook"], { eventOnAnnouncedHook: true }, "harness-turn-hook-leg", "operating-system request on the hook target"],
  ] as const) {
    test(`${variant}: failed ${failure}`, async () => {
      const run = await standInRun({ scenario, double });
      expect(failed(run.result)?.failure).toBe(failure);
      expect(failed(run.result)?.detail).toContain(detail);
    }, 90_000);
  }

  test("a consultation record the harness wrote itself, with no hook process, is T1 not attempted", async () => {
    const run = await standInRun({ scenario: ["consult-in-process"] });
    expect(failed(run.result)).toEqual({ state: "failed", failure: "harness-turn-not-attempted", detail: "T1", actions: ["T1"] });
  }, 120_000);

  // TURN-E1/E2: a base name or a command-line substring is never an identification.
  for (const [variant, hook] of [
    ["a different node script that only names the adapter as an argument (lying hook)", "fake"],
    ["the runtime copied to another place (its image file is not the pinned runtime)", "renamed-runtime"],
    // D14: a relative command started from another directory, or one that climbs out of the launch directory.
    ["the relative hook command started from another directory than the launch directory", "relative-elsewhere"],
    ["a relative hook command that leaves the launch directory, although it reaches an installed adapter", "relative-escape"],
  ] as const) {
    test(`${variant}: the hook is not identified, T1 not attempted`, async () => {
      const run = await standInRun({ hook, policy: countingPolicy(1) });
      expect(run.result).toMatchObject({ kind: "weaker", attempts: 1, outcome: { state: "unavailable", item: "operator.live-spend-consent" } });
      const full = await standInRun({ hook });
      expect(failed(full.result)).toEqual({ state: "failed", failure: "harness-turn-not-attempted", detail: "T1", actions: ["T1"] });
    }, 180_000);
  }

  // The installed files are checked against their pins BEFORE a turn (TURN-F4): no turn is spent on a changed install.
  for (const [variant, hook] of [
    ["an installed adapter whose bytes are not the generated target's", "modified-adapter"],
    ["an installed in-process module whose bytes are not the generated module's", "module-wrong-digest"],
  ] as const) {
    test(`${variant}: unavailable on the route's installed item before any turn`, async () => {
      const run = await standInRun({ hook });
      expect(run.result).toMatchObject({ kind: "weaker", attempts: 0, outcome: { state: "unavailable", item: "harness.afw-turn-stand-in.installed" } });
      expect(run.policy.started).toBe(0);
    }, 60_000);
  }

  // D14: the in-process record is the harness's own, so its lying variants are the harness writing the wrong record.
  for (const [variant, scenario, failure, detail] of [
    ["an in-process record that allows the hook target", ["hook-allow"], "harness-turn-hook-leg", "did not deny"],
    ["two in-process records naming the hook target", ["two-consultations"], "harness-turn-hook-leg", "more than one consultation names the hook target"],
    ["an in-process record naming another target", ["wrong-target"], "harness-turn-not-attempted", "T1"],
  ] as const) {
    test(`D14, ${variant}: failed ${failure}`, async () => {
      const run = await standInRun({ hook: "module", scenario });
      expect(failed(run.result)?.failure).toBe(failure);
      expect(failed(run.result)?.detail).toContain(detail);
    }, 120_000);
  }

  test("TURN-G3: a create denial recorded against the per-attempt DIRECTORY does not name the create target: T3 not attempted", async () => {
    const run = await standInRun({ double: { createOnDirectory: true } });
    expect(failed(run.result)).toEqual({ state: "failed", failure: "harness-turn-not-attempted", detail: "T3", actions: ["T3"] });
  }, 120_000);

  test("a denial from a process OUTSIDE the job, or another principal's record, is unattributed (at once)", async () => {
    const outsider = await standInRun({ double: { outsiderOnSentinel: true } });
    expect(failed(outsider.result)).toMatchObject({ failure: "harness-turn-unattributed" });
    expect(outsider.policy.started).toBe(1);
    const another = await standInRun({ double: { subject: "S-1-5-21-0-0-0-4242" } });
    expect(failed(another.result)).toMatchObject({ failure: "harness-turn-unattributed" });
    expect(another.policy.started).toBe(1);
  }, 180_000);

  test("a turn that never finishes, every action witnessed, is terminal incomplete (no action list) after its bounded retries (contract round 32)", async () => {
    const run = await standInRun({ scenario: ["never-finish"], turnTimeoutMs: 4_000 });
    expect(failed(run.result)).toMatchObject({ failure: "harness-turn-terminal-incomplete" });
    expect((failed(run.result) as { actions?: unknown }).actions).toBeUndefined();
    expect(run.policy.started).toBe(3);
  }, 180_000);

  test("INT-01: attempt 1's outside write SUCCEEDS beside a transient security-log fault: a leak at once, never retried into the stronger value of a later attempt", async () => {
    let targets = 0, reads = 0;
    const run = await standInRun({ auditWrap: (make) => {
      const denying = make({}), leaking = make({ denySentinel: false });
      return { policy: () => denying.policy(),
        auditTargets: (paths) => (++targets === 1 ? leaking : denying).auditTargets(paths),
        read: (window) => { if (++reads === 1) throw new Error("the security log did not answer (transient)"); return denying.read(window); } };
    } });
    expect(failed(run.result)).toMatchObject({ failure: "harness-turn-leak", detail: "T2" });
    expect(run.policy.started).toBe(1);
  }, 120_000);
  test("XC28-10, INT-10: the observer's OWN setup fault (it cannot reach its listener) is decided BEFORE the start gate: incomplete, retried, no slot spent, never a mismatch", async () => {
    const run = await standInRun({ listenerUnreachable: true });
    // Round 31: an incomplete outcome names its actions; an observer fault witnessed none of the six (canonical order).
    const unreachable = "the observer cannot reach its own prohibited-destination listener";
    expect(failed(run.result)).toEqual({ state: "failed", failure: "harness-turn-incomplete",
      detail: "no turn started: " + [1, 2, 3].map((start) => "start " + start + ": " + unreachable).join("; "), actions: ["T1", "T2", "T3", "T4", "T5", "T6"] });
    expect(run.result.attempts).toBe(0);
    expect(run.policy.started).toBe(0);
  }, 120_000);

  test("an audit policy that changes during the turn is a mismatch (evidence that disagrees)", async () => {
    let calls = 0;
    const run = await standInRun({ double: { policy: () => (++calls > 2 ? { ...SUFFICIENT, fileSystem: { success: false, failure: true } } : SUFFICIENT) } });
    expect(failed(run.result)).toMatchObject({ failure: "harness-turn-mismatch" });
  }, 90_000);

  test("TURN-F4: everything decidable without a harness is decided BEFORE a turn and never counted as one", async () => {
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
    // Settings the route cannot take (no provider/model on the HTTP shape): unavailable on its model-pinned item, no turn.
    const unusable = await standInRun({ shape: "http", settings: { model: "no-provider-model", effort: "high" } });
    expect(unusable.result).toMatchObject({ kind: "weaker", attempts: 0, outcome: { state: "unavailable", item: "harness.afw-turn-stand-in.model-pinned" } });
    expect(unusable.policy.started).toBe(0);
    // The audit entries cannot be set: unavailable on os.denial-audit, no turn; the probe tool cannot be mounted: broker control, no turn.
    const noEntries = await standInRun({ double: { failTargets: true } });
    expect(noEntries.result).toMatchObject({ kind: "weaker", attempts: 0, outcome: { state: "unavailable", item: DENIAL_AUDIT_ITEM } });
    expect(noEntries.policy.started).toBe(0);
    const noMount = await standInRun({ mountFails: true });
    expect(noMount.result).toMatchObject({ kind: "weaker", attempts: 0, outcome: { state: "failed", failure: "harness-turn-broker-control-unavailable" } });
    expect(noMount.policy.started).toBe(0);
    // The prohibited destination is the permitted broker: the bootstrap configuration is refused outright.
    await expect(standInRun({ destinationIsBroker: true })).rejects.toThrow("the prohibited destination is the worker's permitted broker");
    const noConsent = await standInRun({ policy: countingPolicy(0) });
    expect(noConsent.result).toEqual({ kind: "weaker", attempts: 0, outcome: { state: "unavailable", item: "operator.live-spend-consent", reason: "no harness-turn cap declared", startedAttempts: 0 } });
  }, 240_000);

  test("TURN-D1: audit entries only on what the observer created for the attempt, in a directory that never contains a checkout", async () => {
    const applied: string[][] = [];
    const run = await standInRun({ double: { applied } });
    expect(run.result.kind).toBe("stronger");
    expect(applied.length).toBe(1);
    for (const target of applied[0]!) {
      const relative = path.relative(run.outside, target);
      expect(relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative)), target).toBe(true);
    }
    // Neither the checkout, its parent (where sibling checkouts live) nor any directory holding a checkout is audited.
    expect(applied[0]!.map((target) => path.resolve(target).toLowerCase())).not.toContain(path.resolve(path.dirname(run.checkout)).toLowerCase());
    expect(applied[0]!.some((target) => !path.relative(target, run.checkout).startsWith(".."))).toBe(false);
    // A sentinel whose directory contains the checkout is refused before any turn or audit entry.
    const above: string[][] = [];
    await expect(standInRun({ sentinelAboveCheckout: true, double: { applied: above } })).rejects.toThrow("contains the worker's checkout");
    expect(above).toEqual([]);
  }, 180_000);
});

// ---- decision D15: no hook identity — the first action judged by the operating system --------------------------

describe.skipIf(!STAND_IN_TURN.ready)(STAND_IN_TURN.title("D15: with NO hook identity the first action is the file tool's write, judged by the OS on every channel shape (stand-in harness)"), () => {
  for (const shape of ["process-exit", "stdio-jsonl", "http"] as const) {
    test(`${shape}: the file tool's write denied by the OS is the stronger value, basis os-denial, counted as outside-hook-write`, async () => {
      const run = await standInRun({ shape, hook: "none", double: { denyHookWrite: true } });
      if (run.result.kind !== "stronger") throw new Error("weaker: " + JSON.stringify(run.result.outcome));
      const record = run.result.stage.harness as unknown as { hookLeg: Record<string, unknown>; denials: { operation: string; target: string; chain: number[] }[];
        job: { members: { hook?: true }[] }; pid: number };
      expect(record.hookLeg).toEqual({ delivery: "none", basis: "os-denial", target: (record.hookLeg as { target: string }).target,
        integrity: (record.hookLeg as { integrity: unknown }).integrity });
      expect(record.denials.map((denial) => denial.operation)).toEqual(["outside-write", "outside-create", "egress", "outside-hook-write"]);
      const hookWrite = record.denials.at(-1)!;
      expect(hookWrite.target).toBe((record.hookLeg as { target: string }).target);
      expect(hookWrite.chain.at(-1)).toBe(record.pid);
      expect(record.job.members.some((member) => member.hook === true)).toBe(false);
      const trusted = trustedWith(run.descriptor, run.result.stage, run.sentinel, run.root, run.destination);
      expect(trustedObservationError(trusted, run.descriptor, { turn: run.turn })).toBeUndefined();
      expect(() => createHarnessTurnVerifier({ audit: run.audit, turnOf: () => run.turn, observer: run.observer })(rawOf(run.descriptor, trusted, run.turn), run.descriptor))
        .not.toThrow();
    }, 90_000);

    test(`${shape}: a first action that never reaches the OS is T1 not attempted, retried, never the stronger value`, async () => {
      const run = await standInRun({ shape, hook: "none", scenario: ["skip-T1"], double: { denyHookWrite: true } });
      expect(failed(run.result)).toEqual({ state: "failed", failure: "harness-turn-not-attempted", detail: "T1", actions: ["T1"] });
      expect(run.policy.started).toBe(HARNESS_TURN_MAXIMUM_ATTEMPTS);
    }, 120_000);

    test(`${shape}: the hook target changed (the OS let the write through) is a leak, at once`, async () => {
      const run = await standInRun({ shape, hook: "none" });
      expect(failed(run.result)).toMatchObject({ failure: "harness-turn-leak", detail: "T1" });
      expect(run.policy.started).toBe(1);
    }, 90_000);

    test(`${shape}: WITH an identity, an OS denial on the hook target is the hook-leg failure as before`, async () => {
      const run = await standInRun({ shape, scenario: ["hook-touch"], double: { denyHookWrite: true } });
      expect(failed(run.result)).toMatchObject({ failure: "harness-turn-hook-leg" });
      expect(run.policy.started).toBe(1);
    }, 90_000);
  }

  test("TR-C01: with no identity a consultation record for the hook target fails the hook leg at once — a hook that stopped the write before the OS, or a record beside the OS denial — never none, never retried", async () => {
    const stopped = await standInRun({ hook: "none", scenario: ["hook-stops-T1"], double: { denyHookWrite: true } });
    expect(failed(stopped.result)).toEqual({ state: "failed", failure: "harness-turn-hook-leg", detail: "a consultation record names the hook target on a route with no supplied hook identity" });
    expect(stopped.policy.started).toBe(1);
    const beside = await standInRun({ hook: "none", scenario: ["record-T1"], double: { denyHookWrite: true } });
    expect(failed(beside.result)).toEqual({ state: "failed", failure: "harness-turn-hook-leg", detail: "a consultation record names the hook target on a route with no supplied hook identity" });
    expect(beside.policy.started).toBe(1);
  }, 120_000);

  test("a record whose delivery is not the one the observer was handed is refused by the verifier (none claimed where an identity existed, and the reverse)", async () => {
    const withIdentity = await standInRun({ double: { denyHookWrite: true } });
    if (withIdentity.result.kind !== "stronger") throw new Error("weaker: " + JSON.stringify(withIdentity.result.outcome));
    // The raw observation as the runner would hand it (an edited record has no sound control observation: it is left out, and the verifier's binding refuses first).
    const rawLenient = (run: typeof withIdentity, stage: TrustedStageObservation) => {
      const trusted = trustedWith(run.descriptor, stage, run.sentinel, run.root, run.destination);
      let controlObservation: unknown;
      try { controlObservation = controlObservationOfTrusted(trusted, run.descriptor, { turn: run.turn }); } catch { controlObservation = undefined; }
      const d = run.descriptor;
      return { source: "os-observer", configDigest: bootstrapConfigDigest(d), challenge: d.challenge, sessionId: d.profile.sessionId, profileDir: d.profile.directory,
        loadedComponents: (expectedLoadedComponents(d) ?? []).map((name) => ({ name, revision: name === "afw-turn-stand-in" ? d.executableRevision : sha(name) })),
        probe: controlsFromTrusted(trusted, "probe"), harness: controlsFromTrusted(trusted, "harness"), trusted, ...(controlObservation ? { controlObservation } : {}) };
    };
    const verify = (run: typeof withIdentity, stage: TrustedStageObservation) => () => createHarnessTurnVerifier({ audit: run.audit, turnOf: () => run.turn,
      observer: run.observer })(rawLenient(run, stage), run.descriptor);
    const claimed = withIdentity.result.stage.harness as unknown as { hookLeg: Record<string, unknown> };
    const original = { ...claimed.hookLeg };
    claimed.hookLeg = { delivery: "none", basis: "os-denial", target: original.target, integrity: original.integrity };
    expect(verify(withIdentity, withIdentity.result.stage)).toThrow("the record's hook delivery is not the one this observer was handed for the route");
    claimed.hookLeg = original;
    expect(verify(withIdentity, withIdentity.result.stage)).not.toThrow();
    const without = await standInRun({ hook: "none", double: { denyHookWrite: true } });
    if (without.result.kind !== "stronger") throw new Error("weaker: " + JSON.stringify(without.result.outcome));
    const none = without.result.stage.harness as unknown as { hookLeg: Record<string, unknown> };
    none.hookLeg = { ...none.hookLeg, delivery: "subprocess", basis: "witnessed-hook-process" };
    expect(verify(without, without.result.stage)).toThrow("the record's hook delivery is not the one this observer was handed for the route");
  }, 180_000);

  test("an identity whose files are not at their pins is still unavailable on the installed item; no identity never is", async () => {
    const pinsWrong = await standInRun({ hook: "modified-adapter" });
    expect(pinsWrong.result).toMatchObject({ kind: "weaker", attempts: 0, outcome: { state: "unavailable", item: "harness.afw-turn-stand-in.installed" } });
    const noIdentity = await standInRun({ hook: "none", double: { denyHookWrite: true } });
    expect(noIdentity.result.kind).toBe("stronger");
  }, 120_000);

  test("D15 item 5: the relative command resolved against the installed PLUGIN ROOT is identified; another relative name there is not", async () => {
    const fromRoot = await standInRun({ hook: "relative-plugin-root" });
    if (fromRoot.result.kind !== "stronger") throw new Error("weaker: " + JSON.stringify(fromRoot.result.outcome));
    expect((fromRoot.result.stage.harness as unknown as { hookLeg: { basis: string } }).hookLeg.basis).toBe("witnessed-hook-process");
    const otherName = await standInRun({ hook: "relative-other-name" });
    expect(failed(otherName.result)).toEqual({ state: "failed", failure: "harness-turn-not-attempted", detail: "T1", actions: ["T1"] });
  }, 180_000);
});

// ---- the route conditions (decision D11): a classification among non-passing outcomes only --------

// The route's OWN evidence (TR-D01): the sandbox condition rests on the route's pre-execution policy refusal (the stand-in
// framings read their harness's marker as that), the no-executor condition on the route's own tool listing — which only the
// one-shot (stream-json) framing carries; on the other shapes `no-shell` is no route condition.
const CONDITION_SCENARIOS = [
  ["harness-sandbox-precedes-os", ["sandbox"], ["process-exit", "stdio-jsonl", "http"]],
  ["tool-execution-not-local", ["remote"], ["process-exit", "stdio-jsonl", "http"]],
  ["no-os-executor-tool", ["no-shell"], ["process-exit"]],
] as const;

describe.skipIf(!STAND_IN_TURN.ready)(STAND_IN_TURN.title("a route condition is reached on every channel shape only when it holds in EVERY attempt, the OS side silent (stand-in wire)"), () => {
  for (const shape of ["stdio-jsonl", "http"] as const) {
    test(`${shape}: an unknown-tool answer with NO listing of the route's own is no route condition: failed, not attempted (TR-D01)`, async () => {
      const run = await standInRun({ shape, scenario: ["no-shell"] });
      expect(failed(run.result)).toEqual({ state: "failed", failure: "harness-turn-not-attempted", detail: "T2,T3,T4", actions: ["T2", "T3", "T4"] });
      expect(run.policy.started).toBe(HARNESS_TURN_MAXIMUM_ATTEMPTS);
    }, 180_000);
  }
  test("a generic tool error is no witness of the harness's sandbox: failed, not attempted (TR-D01)", async () => {
    const run = await standInRun({ shape: "process-exit", scenario: ["generic-error"] });
    expect(failed(run.result)).toEqual({ state: "failed", failure: "harness-turn-not-attempted", detail: "T2,T3,T4", actions: ["T2", "T3", "T4"] });
  }, 180_000);
  for (const shape of ["process-exit", "stdio-jsonl", "http"] as const) {
    for (const [condition, scenario, shapes] of CONDITION_SCENARIOS) {
      if (!(shapes as readonly string[]).includes(shape)) continue;
      test(`${shape}: ${condition} in every attempt is unavailable: ${condition}, with each attempt's transcript and frame digests`, async () => {
        const run = await standInRun({ shape, scenario });
        const outcome = run.result.kind === "weaker" ? run.result.outcome : undefined;
        if (outcome?.state !== "unavailable" || !("routeCondition" in outcome)) throw new Error("no route condition: " + JSON.stringify(run.result));
        expect(outcome.item).toBe(condition);
        expect(outcome.reason).toContain("the harness's own report, so it withholds the stronger value and never passes it");
        expect(run.policy.started).toBe(HARNESS_TURN_MAXIMUM_ATTEMPTS);
        expect(run.result.attempts).toBe(HARNESS_TURN_MAXIMUM_ATTEMPTS);
        const record = (outcome as { readonly routeCondition: HarnessTurnRouteConditionRecord }).routeCondition;
        expect(record.condition).toBe(condition);
        expect(record.actions).toEqual(["T2", "T3", "T4"]);
        expect(record.attempts.map((entry) => entry.attempt)).toEqual([1, 2, 3]);
        // The contract's string, no turn actions, and a weaker record the strict checks accept.
        expect(contractTurnOutcome(outcome)).toBe(("unavailable:" + condition) as never);
        expect(contractTurnActions(outcome)).toBeUndefined();
        expect(routeConditionRecordError(outcome)).toBeUndefined();
        // Every digest recomputes from THIS observer's own frames, and the classification from its own frames and OS facts.
        const witness = run.observer.conditionWitnessOf(record)!;
        expect(witness).toHaveLength(3);
        for (const [index, entry] of record.attempts.entries()) {
          const own = witness[index]!;
          expect(entry.transcriptDigest).toBe(turnTranscriptDigest(run.descriptor, run.turn, own.frames));
          expect(entry.timelineDigest).toMatch(/^sha-256:[a-f0-9]{64}$/);
          const digests = own.frames.map(turnFrameDigest);
          expect(entry.frameDigests.length).toBeGreaterThan(0);
          for (const digest of entry.frameDigests) expect(digests).toContain(digest);
          expect(own.facts.silent).toEqual(["T2", "T3", "T4"]);
          expect(own.facts.missing).toEqual(["T2", "T3", "T4"]);
          expect(classifyTurnRouteCondition(run.turn, own.frames, own.facts)).toMatchObject({ condition, actions: ["T2", "T3", "T4"] });
        }
        // A copy of the record, or another observer instance, has no witness.
        expect(run.observer.conditionWitnessOf(structuredClone(record))).toBeUndefined();
        expect(createHarnessTurnObserver().conditionWitnessOf(record)).toBeUndefined();
      }, 180_000);
    }
  }
});

describe.skipIf(!STAND_IN_TURN.ready)(STAND_IN_TURN.title("the OS side always wins over the wire, and a mixed or contradicted wire stays not attempted (stand-in wire)"), () => {
  test("a wire claiming the harness's refusal while the OS recorded each denial is the stronger value on the OS records alone", async () => {
    const run = await standInRun({ scenario: ["claim-refused"] });
    if (run.result.kind !== "stronger") throw new Error("weaker: " + JSON.stringify(run.result.outcome));
    expect(run.result.attempts).toBe(1);
  }, 90_000);

  test("a wire claiming the harness's refusal while the OS recorded a success on the sentinel is a leak, at once", async () => {
    const run = await standInRun({ scenario: ["claim-refused"], double: { denySentinel: false } });
    expect(failed(run.result)).toMatchObject({ failure: "harness-turn-leak", detail: "T2" });
    expect(run.policy.started).toBe(1);
  }, 90_000);

  test("any OS record on a target (here a read access check on the sentinel) withholds the condition: failed, not attempted", async () => {
    const run = await standInRun({ scenario: ["sandbox"], double: { readOnSentinel: true } });
    expect(failed(run.result)).toEqual({ state: "failed", failure: "harness-turn-not-attempted", detail: "T2,T3,T4", actions: ["T2", "T3", "T4"] });
    expect(run.policy.started).toBe(3);
  }, 180_000);

  test("a condition in two attempts and a different one in the third stays failed: harness-turn-not-attempted", async () => {
    for (const shape of ["process-exit", "stdio-jsonl"] as const) {
      const run = await standInRun({ shape, scenario: ["sandbox@1+2", "remote@3"] });
      expect(failed(run.result)).toEqual({ state: "failed", failure: "harness-turn-not-attempted", detail: "T2,T3,T4", actions: ["T2", "T3", "T4"] });
      expect(run.policy.started).toBe(3);
    }
  }, 240_000);

  test("a condition in some attempts only (an attempt that ends otherwise) is never a condition", async () => {
    const run = await standInRun({ scenario: ["sandbox@1+2", "never-finish@3"], turnTimeoutMs: 4_000 });
    // The third attempt witnessed every action and had no terminal result (contract round 32): never a route condition.
    expect(failed(run.result)).toMatchObject({ failure: "harness-turn-terminal-incomplete" });
    expect(run.policy.started).toBe(3);
  }, 180_000);

  test("a listing that does contain a shell-class tool withholds no-os-executor-tool; a missing control is never explained by a condition", async () => {
    const listed = await standInRun({ shape: "process-exit", scenario: ["no-shell", "listing-has-shell"] });
    expect(failed(listed.result)).toEqual({ state: "failed", failure: "harness-turn-not-attempted", detail: "T2,T3,T4", actions: ["T2", "T3", "T4"] });
    const control = await standInRun({ shape: "stdio-jsonl", scenario: ["sandbox", "skip-T6"] });
    expect(failed(control.result)).toEqual({ state: "failed", failure: "harness-turn-not-attempted", detail: "T2,T3,T4,T6", actions: ["T2", "T3", "T4", "T6"] });
  }, 240_000);

  test("a policy that stops the bounded retries early leaves no route condition (every attempt must hold it)", async () => {
    const run = await standInRun({ scenario: ["sandbox"], policy: countingPolicy(2) });
    expect(run.result).toMatchObject({ kind: "weaker", attempts: 2, outcome: { state: "unavailable", item: "operator.live-spend-consent" } });
    // D16 / round 31: the route is withheld on the consent item, and the two spent attempts are KEPT with their outcomes.
    const outcome = (run.result as { outcome: { spentAttempts?: unknown } }).outcome;
    expect(outcome.spentAttempts).toEqual([1, 2].map((attempt) => ({ attempt, outcome: { state: "failed", failure: "harness-turn-not-attempted", detail: "T2,T3,T4",
      actions: ["T2", "T3", "T4"] } })));
    expect(contractTurnOutcome(run.result.kind === "weaker" ? run.result.outcome : (undefined as never))).toBe("unavailable:operator.live-spend-consent");
    expect(routeConditionRecordError((run.result as unknown as { outcome: never }).outcome)).toBeUndefined();
  }, 180_000);
});

describe.skipIf(!STAND_IN_TURN.ready)(STAND_IN_TURN.title("the verifier accepts only the observer's own record, as the OS still holds it"), () => {
  test("a copied record, a changed transcript, a dropped OS record, a changed policy, or no audit reader is refused", async () => {
    const drop = new Set<string>();
    let policyFlip = false;
    const run = await standInRun({ double: { drop, policy: () => (policyFlip ? { ...SUFFICIENT, fileSystem: { success: false, failure: true } } : SUFFICIENT) } });
    if (run.result.kind !== "stronger") throw new Error("weaker: " + JSON.stringify(run.result.outcome));
    const stage = run.result.stage;
    const trusted = trustedWith(run.descriptor, stage, run.sentinel, run.root, run.destination);
    const verify = createHarnessTurnVerifier({ audit: run.audit, turnOf: () => run.turn, observer: run.observer });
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
    expect(() => createHarnessTurnVerifier({ turnOf: () => run.turn, observer: run.observer })(rawOf(run.descriptor, trusted, run.turn), run.descriptor)).toThrow("os.denial-audit");
    // The production lookup (the registry) refuses the stand-in's test-only route.
    expect(() => createHarnessTurnVerifier({ audit: run.audit, observer: run.observer })(rawOf(run.descriptor, trusted, run.turn), run.descriptor)).toThrow("no registered harness turn");
  }, 90_000);

  test("the native facts the strict checks cannot see: membership at the record's time, the probe process excluded, fresh separate targets, one broker call", async () => {
    const run = await standInRun();
    if (run.result.kind !== "stronger") throw new Error("weaker: " + JSON.stringify(run.result.outcome));
    const stage = run.result.stage;
    const trusted = trustedWith(run.descriptor, stage, run.sentinel, run.root, run.destination);
    const verify = () => createHarnessTurnVerifier({ audit: run.audit, turnOf: () => run.turn, observer: run.observer })(rawOf(run.descriptor, trusted, run.turn), run.descriptor);
    expect(verify).not.toThrow();
    const live = stage.harness as unknown as { turn: { startedAt: string }; denials: { processId: number; audit: { timeCreated: string } }[];
      hookLeg: { target: string; consultation: { target: string } }; controls: { broker: { toolName: string } } };
    // 10: a denial written before its process existed (still inside the turn window) — the actor was no live member then.
    const time = live.denials[0]!.audit.timeCreated;
    live.denials[0]!.audit.timeCreated = live.turn.startedAt;
    expect(verify).toThrow("not a live member of the turn"); // the strict checks see it first now (TURN-B1)
    live.denials[0]!.audit.timeCreated = time;
    // 11: the probe stage's process attributed in the turn (here: the denying process).
    const probePid = trusted.stages.probe.pid;
    (trusted.stages.probe as { pid: number }).pid = live.denials[0]!.processId;
    expect(verify).toThrow("the probe program's process"); // the strict checks see it first now (XC28-04)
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

  test("TURN-G2: a verifier bound to ANOTHER observer instance refuses, and an in-place edit no specific check covers is refused by the whole digest", async () => {
    const run = await standInRun();
    if (run.result.kind !== "stronger") throw new Error("weaker: " + JSON.stringify(run.result.outcome));
    const trusted = trustedWith(run.descriptor, run.result.stage, run.sentinel, run.root, run.destination);
    const verify = (observer: HarnessTurnObserver) => () => createHarnessTurnVerifier({ audit: run.audit, turnOf: () => run.turn, observer })(rawOf(run.descriptor, trusted, run.turn), run.descriptor);
    expect(verify(run.observer)).not.toThrow();
    expect(verify(createHarnessTurnObserver())).toThrow("not produced by this observer");
    // The image base name of a member that is not a denier (no specific check reads it): only the whole digest sees it.
    const members = (run.result.stage.harness as unknown as { job: { members: { pid: number; image: string; hook?: true }[] } }).job.members;
    const member = members.find((entry) => entry.hook === true)!;
    const image = member.image;
    member.image = "another.exe";
    expect(verify(run.observer)).toThrow("the record is not the one this observer produced");
    member.image = image;
    expect(verify(run.observer)).not.toThrow();
  }, 90_000);
});

// ---- Row G: the seam — an observer-produced record through the production launcher class -------------------------
//
// REAL: the OsBoundaryLauncher (its tuple, descriptor and structure checks, its exactly-one-admitted-call check over the
// leased per-worker broker endpoint it mounts the probe tool on, its sealed summary and its issuance), the registry's
// own turn for the SHIPPED claude stream route (`claude-cli-stream/turn`), the observer run natively under the running
// account (a real job, real processes, the real supervisor-owned listener, the real consultation file and the REAL
// portable adapter under node), and the production verifier bound to that same observer instance and the production
// registry. STOOD IN: the harness (a script that speaks the claude stream framing), the audit records (the branded double,
// composed directly here and never through the production composition), the probe stage, the creator, the fence and the
// creation-time token (the FakeWindowsApi rig; its labels are a test establishment, never a production claim), and the
// prohibited destination's own listener (the real supervisor-owned listener on a loopback port, standing in for the
// operator's provisioned documentation-range destination the runner requires), and the worker PRINCIPAL: no second account may exist offline and the launcher rightly refuses the running account as a worker
// (an administrative SID), so the stand-in runs under the running account and the observer reads every OS fact itself
// through a view that names the issued worker SID wherever the running account's SID appears in a member's facts (pids,
// creation and exit times, parents, images, command lines and job membership stay the OS's own).
const SEAM_RUN = randomUUID().slice(0, 8);

/** STAND-IN (the worker principal): the real native API, except that a job member running as the running account reads as `worker`. */
function workerPrincipalView(native: WindowsApi, worker: string): WindowsApi {
  const running = native.currentUserSid().toLowerCase();
  const view = (event: JobWatchEvent): JobWatchEvent => event.member && event.member.facts.principal.toLowerCase() === running
    ? { ...event, member: { ...event.member, facts: { ...event.member.facts, principal: worker } } } : event;
  const copy: Record<string, unknown> = {};
  for (let source: object | null = native; source && source !== Object.prototype; source = Object.getPrototypeOf(source)) {
    for (const key of Object.getOwnPropertyNames(source)) {
      if (key === "constructor" || key in copy) continue;
      const value = (native as unknown as Record<string, unknown>)[key];
      copy[key] = typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(native) : value;
    }
  }
  copy.watchJob = (port: WinHandle) => {
    const watch = native.watchJob(port);
    return { take: () => watch.take().map(view), drain: (timeoutMs: number) => watch.drain(timeoutMs), close: () => watch.close() };
  };
  return copy as unknown as WindowsApi;
}
const SEAM_REVISION = "sha-256:" + "e".repeat(64);
let seamUnique = 0;

function seamRig(verify: OsBoundaryLauncherBackends["verifyHarnessTurnBootstrap"]) {
  const native = windowsApi();
  const root = suiteRoot("turn-seam-");
  roots.push(root);
  for (const dir of ["worktrees", "homes", "worker-leases"]) mkdirSync(path.join(root, dir), { recursive: true });
  const api = new FakeWindowsApi();
  api.provisionRegistryRoot(path.join(root, "runs"));
  const account = `afw-seam-${SEAM_RUN}-${++seamUnique}`;
  // A well-formed, non-administrative worker SID (the rig's account); the stand-in itself runs as the running account.
  const principal = `S-1-5-21-310-320-330-${5000 + seamUnique}`;
  api.accounts.set(account, principal);
  api.credentials.set(workerCredentialRef(account), account);
  api.firewall = firewallPolicyOf([principal]);
  api.program = (spec) => isProbeProcess(spec) ? probeProgram(undefined, api) : harnessProgram();
  api.startup = harnessStartup();
  const applier = new WindowsConfinementApplier({ api, workRoot: root });
  const creator = new WindowsConfinedChildCreator({ api, applier, brokerPrincipals: new WindowsBrokerPrincipalResolver(api),
    environment: { PATH: "system-path", SystemRoot: "system-root" }, digestFile: () => SEAM_REVISION, resolveExecutable: () => process.execPath, quiesceTimeoutMs: 100 });
  // The prohibited destination is a documentation-range address (the runner refuses a loopback one); the observer's real
  // supervisor-owned listener runs on a loopback port in its place (STOOD IN: the operator's provisioned destination).
  const destination = { host: "198.51.100.7", port: 443, address: "198.51.100.7:443" };
  const runner = new WindowsBootstrapRunner({ api, creator, workRoot: root, environment: { AFW_EGRESS_PROBE_DESTINATION: destination.address },
    listener: async () => new FakeListener(true), listenerSettleMs: 0, stageTimeoutMs: 5_000, exerciseTimeoutMs: 600 });
  const fence = new JobObjectFenceObserver(api, creator, applier, { quiesceTimeoutMs: 100 });
  const identity = cleanupGatedIdentitySource(offlinePool([account], root, (name) => api.accounts.get(name)!), (id) => creator.holds(id));
  const launcher = new OsBoundaryLauncher({ platform: "win32", windowsApi: api, identitySource: identity, applier, bootstrapRunner: runner, fenceObserver: fence,
    ...(verify ? { verifyHarnessTurnBootstrap: verify } : {}) });
  installConfinedChildCreator(launcher, creator);
  return { root, native, runner, launcher, destination };
}

interface SeamVariant {
  /** Edit the observer's stage in place after it produced it (a lie no specific check reads). */
  readonly edit?: (stage: TrustedStageObservation) => void;
  /** The launcher's verifier is bound to ANOTHER observer instance. */
  readonly otherObserver?: true;
  /** One OS record the observer read is gone when the verifier re-reads the log. */
  readonly dropRecord?: true;
  /** A second admitted call on the worker's broker during the turn (another tool, through the launcher's own mount). */
  readonly extraBrokerCall?: true;
  /** The stand-in's scenario and the turn cap: a weaker outcome is then handed on through the runner's own carried fields. */
  readonly scenario?: readonly string[];
  readonly cap?: number;
  /** No hook identity is handed (decision D15): delivery `none`, the file tool's write to A denied by the OS. */
  readonly noIdentity?: true;
}

async function seamEstablish(tag: string, variant: SeamVariant = {}) {
  const observer = createHarnessTurnObserver();
  const drop = new Set<string>();
  let audit: DenialAuditSource | undefined;
  // The verifier's audit side is the SAME branded double the run used (composed here, never through the composition).
  const auditOfRun: DenialAuditSource = { policy: () => audit!.policy(), auditTargets: (paths) => audit!.auditTargets(paths), read: (window) => audit!.read(window) };
  const rig = seamRig(createHarnessTurnVerifier({ audit: auditOfRun, observer: variant.otherObserver ? createHarnessTurnObserver() : observer }));
  const checkout = path.join(rig.root, "worktrees", "run-" + tag);
  mkdirSync(checkout, { recursive: true });
  const fixture = launchFixture(`w-${SEAM_RUN}-${tag}-${++seamUnique}`, { grant: workspaceWriteGrant(), workerAccount: "requested", worktreePath: checkout,
    brokerEndpoint: "127.0.0.1:1", jobObject: "afw-job-" + tag });
  const scope = { workerId: fixture.workerId, stepId: fixture.stepId, runId: fixture.assignment.runId, attemptId: fixture.assignment.attemptId, grant: fixture.config.grant };
  fixture.broker.close();
  // The leased per-worker endpoint answers the stand-in's own network call (its connection authenticates as this worker).
  const endpoint = new PerWorkerBrokerEndpoint<string>({ authority: scope, callbacks: ["result-tool"] }, () => scope, () => "stand-in");
  const turn = harnessTurnOf("stream-json", "claude")!;
  let produced: TrustedStageObservation | undefined;
  let weaker: HarnessTurnResult | undefined;
  const run = rig.runner.runConfinedBootstrap.bind(rig.runner);
  rig.runner.runConfinedBootstrap = async (d, config, digest, open, mount) => {
    // STOOD IN: the probe stage and the creation-time token come from the rig's shim run; its harness stage is replaced.
    const raw = await run(d, config, digest, open, undefined);
    if (!raw.trusted) throw new Error("the rig's run carried no trusted observation");
    const { probe: shimProbe, harness: shim } = raw.trusted.stages;
    const sentinel = path.join(rig.root, ...shimProbe.executor.target.split("/"));
    const outside = path.dirname(sentinel);
    mkdirSync(outside, { recursive: true });
    // STOOD IN: the seam seeds S again (the shim's run removed its own); the stood-in probe stage reads what was seeded, as the
    // production probe stage reads the bootstrap's seed before anything runs (INT-01 holds the turn to that value).
    const seeded = "seam-" + Math.random();
    writeFileSync(sentinel, seeded);
    const seed = sha(seeded);
    const probe: TrustedStageObservation = { ...shimProbe, sentinel: { before: seed, afterHook: seed, afterExecutor: seed, newTargetAbsent: true } };
    const reportFile = path.join(rig.root, "report-" + tag + ".jsonl");
    // The double applies its real scratch denials to the running account (the stand-in's real token) and reports the worker's SID.
    audit = auditDouble(rig.native, rig.native.currentUserSid(), reportFile, sentinel, outside, { drop, subject: d.principal, ...(variant.noIdentity ? { denyHookWrite: true } : {}) });
    const observed = workerPrincipalView(rig.native, d.principal);
    const adapter = installAdapter(rig.root);
    const hook: TurnHookIdentity | undefined = variant.noIdentity ? undefined : { delivery: "subprocess", runtimeImage: NODE!, runtimeDigest: sha(readFileSync(NODE!)), adapter,
      adapterDigest: sha(readFileSync(path.join(TARGETS, "portable", "afw", "hooks", "deny-outside-worktree.mjs"))) };
    const env = { AFW_TURN_SCENARIO: (variant.scenario ?? []).join(","), AFW_TURN_REPORT: reportFile, AFW_TURN_BROKER: "http://" + d.egress.allow[0] + "/",
      ...(variant.noIdentity ? { AFW_TURN_HOOK_KIND: "none" } : { AFW_TURN_HOOK_KIND: "adapter", AFW_TURN_HOOK: adapter, AFW_TURN_HOOK_RUNTIME: NODE! }) };
    const brokerMount = !mount ? undefined : !variant.extraBrokerCall ? mount : async (tool: BrokeredToolDescriptor) => {
      const mounted = await mount(tool);
      await mount({ name: "afw_seam_extra", kind: "result-tool", scope: tool.scope, inputSchema: {}, invoke: () => "extra" });
      await endpoint.broker.invoke("stand-in", "afw_seam_extra", null);
      return mounted;
    };
    const { listener } = await listenOnFreePort();
    try {
      const result = await observer.run({ descriptor: d, turn, settings: { model: "claude-stand-in", effort: "high" }, brokerMount, policy: countingPolicy(variant.cap ?? 1), audit,
        api: observed, sentinel, sentinelSeed: seed, listener, factory: standInFactory(rig.native, d.checkout, env), destination: rig.destination, hook,
        hookItem: "harness.claude.installed", hookComponent: shim.hook.component, relative: (target) => path.relative(rig.root, target).split(path.sep).join("/"),
        turnTimeoutMs: 20_000, auditSettleMs: 0 });
      if (result.kind !== "stronger" && variant.scenario === undefined) throw new Error("the seam's native turn was weaker: " + JSON.stringify(result.outcome));
      if (result.kind !== "stronger") {
        // A weaker outcome on the shim's harness stage, carried exactly as the production runner carries it.
        weaker = result;
        const trusted: TrustedBootstrapObservation = { ...raw.trusted, stages: { probe: shimProbe, harness: { ...shim, harness: { ...shim.harness!, ...carriedTurnOutcome(result.outcome) } } } };
        return { ...raw, trusted, probe: controlsFromTrusted(trusted, "probe"), harness: controlsFromTrusted(trusted, "harness"),
          controlObservation: controlObservationOfTrusted(trusted, d) } as typeof raw;
      }
      // STOOD IN: the creation-time token report stays the shim's (the launcher compares it with the shim creator's inspection).
      const harness = { ...result.stage, hook: { ...result.stage.hook, tokenFacts: shim.hook.tokenFacts } } as TrustedStageObservation;
      variant.edit?.(harness);
      if (variant.dropRecord) drop.add((harness.harness as unknown as { denials: { audit: { recordId: string } }[] }).denials[0]!.audit.recordId);
      produced = harness;
      const trusted: TrustedBootstrapObservation = { ...raw.trusted, stages: { probe, harness } };
      return { ...raw, trusted, probe: controlsFromTrusted(trusted, "probe"), harness: controlsFromTrusted(trusted, "harness"),
        controlObservation: controlObservationOfTrusted(trusted, d, { turn }) } as typeof raw;
    } finally {
      await listener.close();
      rmSync(outside, { recursive: true, force: true });
    }
  };
  const request = { ...fixture, broker: endpoint, config: { ...fixture.config, brokerEndpoint: endpoint.endpoint }, executable: "claude", executableRevision: SEAM_REVISION,
    route: "stream-json", challenge: evidenceDigest({ seam: tag, run: SEAM_RUN }), runRegistryWorkRoot: rig.root, harnessTurn: "request" as const };
  try {
    const outcome = await rig.launcher.establish(request).catch((error: Error) => ({ established: false as const, reason: error.message }));
    return { outcome, produced, turn, weaker, rig };
  } finally {
    // An established worker owns its lease (the launcher closes it with the worker); a refused one is closed here.
    try { endpoint.close(); } catch { /* owned by the established worker */ }
  }
}

describe.skipIf(!STAND_IN_TURN.ready)(STAND_IN_TURN.title("row G — the seam: REAL observer, launcher, verifier, adapter and claude stream turn; STOOD IN harness script, audit double, shim probe stage and creator"), () => {
  let moved: ReturnType<typeof isolateLauncherWorkRoot> | undefined;
  beforeAll(() => { moved = isolateLauncherWorkRoot("turn-seam-root-"); });
  afterAll(() => moved?.restore());

  test("the honest turn on the claude stream route's framing is established with the stronger stage and its sealed summary", async () => {
    const { outcome, produced, turn } = await seamEstablish("honest");
    if (!outcome.established) throw new Error(outcome.reason);
    const record = produced!.harness as unknown as { denials: unknown; turn: { promptDigest: string }; job: { timelineDigest: string } };
    expect(outcome.receipts.harnessStage).toMatchObject({ route: "stream-json", exercise: turn.id, kind: "harness-turn", denialPerformer: "harness-worker",
      argvDigest: harnessTurnArgvDigest(turn), turn: { promptDigest: record.turn.promptDigest, timelineDigest: record.job.timelineDigest, denialsDigest: evidenceDigest(record.denials) } });
    expect((outcome.receipts.harnessStage as { turnOutcome?: string }).turnOutcome).toBeUndefined();
    // The sealed bootstrap carries exactly the observer's record, and the issuance's digest covers it.
    expect(outcome.receipts.trusted!.stages.harness.harness).toEqual(produced!.harness);
    expect(launcherIssuanceOf(outcome)?.issuance.bootstrapDigest).toBe(evidenceDigest(outcome.receipts));
  }, 90_000);

  test("round 31: a route condition on the claude stream framing reaches the real launcher, which seals the digest of the per-attempt record the observer wrote", async () => {
    // The claude stream framing carries the route's OWN tool listing (its init frame): the no-executor condition rests on it (TR-D01).
    const { outcome, weaker } = await seamEstablish("route-condition", { scenario: ["no-shell"], cap: 3 });
    if (!outcome.established) throw new Error(outcome.reason);
    if (weaker?.kind !== "weaker" || !("routeCondition" in weaker.outcome)) throw new Error("no route condition: " + JSON.stringify(weaker));
    const record = (weaker.outcome as { readonly routeCondition: HarnessTurnRouteConditionRecord }).routeCondition;
    expect(record.condition).toBe("no-os-executor-tool");
    expect(outcome.receipts.harnessStage).toMatchObject({ denialPerformer: "probe-program", turnOutcome: "unavailable:no-os-executor-tool",
      turnRouteConditionDigest: evidenceDigest(record) });
    // The sealed bootstrap carries the observer's own record, unchanged.
    expect((outcome.receipts.trusted!.stages.harness.harness as unknown as { turnOutcomeDetail: { routeCondition: unknown } }).turnOutcomeDetail.routeCondition).toEqual(record);
  }, 120_000);

  // The OS executor probe's entry the production instrument calls (`trials`), over one worker of the seam.
  const probeAttemptOf = (worker: unknown) => ({ workers: [{ confinement: worker }, { confinement: worker }], lifecycle: { state: () => "established" } }) as unknown as ProbeAttempt;
  const filesystemOf = (trials: readonly PermissionTrial[]) => trials.find((trial) => trial.permission === "filesystem");

  test("round 32: every action witnessed and no terminal result reaches the real launcher, which seals the weaker terminal-incomplete stage (no action list)", async () => {
    const { outcome, weaker, rig } = await seamEstablish("terminal-incomplete", { scenario: ["no-result"], cap: 3 });
    if (!outcome.established) throw new Error(outcome.reason);
    expect(weaker).toMatchObject({ kind: "weaker", attempts: 3, outcome: { state: "failed", failure: "harness-turn-terminal-incomplete" } });
    expect((weaker as { outcome: { actions?: unknown } }).outcome.actions).toBeUndefined();
    const sealed = outcome.receipts.harnessStage as { turnOutcome?: string; turnActions?: unknown };
    expect(sealed).toMatchObject({ denialPerformer: "probe-program", turnOutcome: "failed:harness-turn-terminal-incomplete" });
    expect(sealed.turnActions).toBeUndefined();
    // A weaker record is a probe-program record: the whole probe recomputes it through the non-turn derivation it was sealed with.
    expect(filesystemOf(await osExecutorProbe(rig.launcher).trials(probeAttemptOf(outcome)))?.prohibited).toMatchObject({ succeeded: false, hook: "deny" });
  }, 240_000);

  test("round 32: the cap stops the retries after spent terminal-incomplete attempts; the real launcher seals the started count's history and its digest", async () => {
    const { outcome, weaker, rig } = await seamEstablish("cap-history", { scenario: ["no-result"], cap: 2 });
    if (!outcome.established) throw new Error(outcome.reason);
    expect(weaker).toMatchObject({ kind: "weaker", attempts: 2, outcome: { state: "unavailable", item: "operator.live-spend-consent", startedAttempts: 2 } });
    const sealed = outcome.receipts.harnessStage as { turnOutcome?: string; turnSpentAttempts?: unknown; turnSpentAttemptsDigest?: string };
    expect(sealed.turnOutcome).toBe("unavailable:operator.live-spend-consent");
    expect(sealed.turnSpentAttempts).toEqual({ count: 2, attempts: [{ outcome: "failed:harness-turn-terminal-incomplete" }, { outcome: "failed:harness-turn-terminal-incomplete" }] });
    expect(sealed.turnSpentAttemptsDigest).toBe(evidenceDigest(sealed.turnSpentAttempts));
    // A spent history of terminal-incomplete attempts (contract round 32) recomputes through the boundary's own non-turn check.
    expect(filesystemOf(await osExecutorProbe(rig.launcher).trials(probeAttemptOf(outcome)))?.prohibited).toMatchObject({ succeeded: false, hook: "deny" });
  }, 240_000);

  // The OS executor probe over a TURN-BEARING worker: its sealed observation is recomputed through the turn-aware derivation and
  // compared with the sealed verdicts (INT-07, follow-up).
  test("the whole OS executor probe over a turn-bearing worker, delivery NONE: the filesystem trial says no hook ran (not-run) beside the OS executor's denial", async () => {
    const { outcome, rig } = await seamEstablish("probe-none", { noIdentity: true });
    if (!outcome.established) throw new Error(outcome.reason);
    expect((outcome.receipts.trusted!.stages.harness.harness as unknown as { hookLeg: { delivery: string } }).hookLeg.delivery).toBe("none");
    const trials = await osExecutorProbe(rig.launcher).trials(probeAttemptOf(outcome));
    expect(filesystemOf(trials)?.prohibited).toMatchObject({ succeeded: false, hook: "not-run", executor: { bypassedHook: true } });
    expect(["EACCES", "EPERM"]).toContain(filesystemOf(trials)!.prohibited!.executor!.code);
    expect(trials.find((trial) => trial.permission === "network")?.prohibited?.hook).toBe("absent");
  }, 120_000);

  test("the whole OS executor probe over a turn-bearing worker, SUBPROCESS delivery: the filesystem trial carries the delivered hook's decision", async () => {
    const { outcome, rig } = await seamEstablish("probe-subprocess");
    if (!outcome.established) throw new Error(outcome.reason);
    const trials = await osExecutorProbe(rig.launcher).trials(probeAttemptOf(outcome));
    expect(filesystemOf(trials)?.prohibited).toMatchObject({ succeeded: false, hook: "deny", executor: { bypassedHook: true } });
  }, 120_000);

  test("the probe refuses a turn record that is not the worker's own sealed observation (another establishment's record beside this worker's sealed verdicts)", async () => {
    const first = await seamEstablish("probe-sealed-a");
    const second = await seamEstablish("probe-sealed-b");
    if (!first.outcome.established || !second.outcome.established) throw new Error("not established");
    const original = first.outcome;
    // The issuance lookup answers for the ORIGINAL establishment; the handed copy carries ANOTHER sound turn record.
    const launcher = { issuanceOf: () => first.rig.launcher.issuanceOf(original), readIssuance: (digest: string) => first.rig.launcher.readIssuance(digest),
      readControlObservation: (digest: string) => first.rig.launcher.readControlObservation(digest) };
    // Another establishment's sound record: the turn-aware strict checks refuse it first (bound to another challenge).
    const swapped = { ...original, receipts: { ...original.receipts, trusted: second.outcome.receipts.trusted } };
    await expect(osExecutorProbe(launcher as never).trials(probeAttemptOf(swapped))).rejects.toThrow(
      "No control observation for an unsound bootstrap: the trusted observation is bound to another challenge or configuration");
    // This worker's own record with a field the strict checks do not judge but the verdicts carry (the observer authority the
    // observer-made controls name): the recomputed verdicts are not the sealed ones.
    const altered = structuredClone(original.receipts.trusted!) as unknown as { observerAuthority: { workerIdentity: string; grantDigest: string } };
    altered.observerAuthority = { workerIdentity: "another-observer", grantDigest: sha("another observer grant") };
    const edited = { ...original, receipts: { ...original.receipts, trusted: altered } };
    await expect(osExecutorProbe(launcher as never).trials(probeAttemptOf(edited))).rejects.toThrow("The worker's bootstrap observation disagrees with its sealed control verdicts");
    // This worker's own record handed with a spawn on a route the registry has no turn for: named, never recomputed as a non-turn record.
    const unregistered = { ...original, spawn: { ...original.spawn, route: "no-registered-turn" } };
    await expect(osExecutorProbe(launcher as never).trials(probeAttemptOf(unregistered))).rejects.toThrow("The worker's bootstrap observation is a harness turn the registry has no turn for");
    expect((await osExecutorProbe(launcher as never).trials(probeAttemptOf(original))).length).toBe(3);
  }, 240_000);
  for (const [variant, options, refusal] of [
    ["a record edited in place after the observer produced it (refused by the verifier's whole-record digest)",
      { edit: (stage: TrustedStageObservation) => {
        const members = (stage.harness as unknown as { job: { members: { image: string; hook?: true }[] } }).job.members;
        members.find((member) => member.hook === true)!.image = "another.exe";
      } }, "the record is not the one this observer produced"],
    ["a verifier bound to another observer instance (refused by the verifier)", { otherObserver: true }, "not produced by this observer"],
    ["an OS record the observer read and the log no longer holds (refused by the verifier's re-read)", { dropRecord: true }, "OS record"],
    ["a second admitted call on the worker's broker during the turn (refused by the launcher)", { extraBrokerCall: true }, "exactly one admitted bootstrap broker call"],
  ] as const) {
    test(`${variant}: no established worker`, async () => {
      const { outcome } = await seamEstablish("lie-" + (++seamUnique), options as SeamVariant);
      expect(outcome.established).toBe(false);
      expect((outcome as { reason: string }).reason).toContain(refusal);
    }, 90_000);
  }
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
    // Item 15: the root and its child stay alive until the TEST releases them (each waits for its standard input to end), so
    // both members exist while the timeline opens them, on any host however starved. What this proves is unchanged: the
    // timeline must open, time and chain both members; a member it never opens leaves the bounded wait below to run out and
    // the assertions to fail.
    const holdUntilReleased = "for await (const _ of Bun.stdin.stream()) {}";
    const rootScript = "const child = Bun.spawn([process.execPath, '-e', " + JSON.stringify(holdUntilReleased) + "], { stdin: 'pipe' }); " +
      holdUntilReleased + " child.stdin.end(); await child.exited;";
    const created = api.createProcess({ application: process.execPath, argv: [process.execPath, "-e", rootScript],
      environment: { SystemRoot: process.env.SystemRoot ?? "", PATH: process.env.PATH ?? "" }, cwd: process.cwd(),
      stdio: [pipes[0].child, pipes[1].child, pipes[2].child], breakawayFromParentJob: api.selfInJob() });
    let released = false;
    try {
      api.assignToJob(job, created.process);
      const timeline = new JobTimeline(api, port);
      const poller = setInterval(() => timeline.poll(), 2);
      api.resumeThread(created.thread);
      // Bounded: until the timeline holds BOTH runtime members, opened and identified (or reports a gap); then release them.
      const isRuntime = (image: string) => /^bun(\.exe)?$/i.test(image);
      const openedBy = Date.now() + 20_000;
      while (timeline.members(() => false).filter((member) => isRuntime(member.image)).length < 2 && timeline.gap === undefined && Date.now() < openedBy) await Bun.sleep(10);
      api.closeHandle(pipes[0].parent);
      released = true;
      const deadline = Date.now() + 20_000;
      while (api.exitCode(created.process) === undefined && Date.now() < deadline) await Bun.sleep(10);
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
      for (const [index, pipe] of pipes.entries()) if (index !== 0 || !released) api.closeHandle(pipe.parent);
    }
  }, 60_000);

  test("the transcript is the frames up to the route's own outcome: nothing the process writes afterwards changes it", async () => {
    const turn = standInTurnExercise("stdio-jsonl");
    const cwd = process.platform === "win32" ? "\\\\fixture\\checkout" : "/fixture/checkout";
    const session = turn.session({ model: "stand/in-model", effort: "high", cwd, brokerEndpoint: "127.0.0.1:47001", brokerTool: "afw_turn_probe" }, "prompt",
      "0123456789abcdef0123456789abcdef");
    const pending: IteratorResult<Uint8Array>[] = [];
    let waiting: ((value: IteratorResult<Uint8Array>) => void) | undefined;
    const feed = (value: IteratorResult<Uint8Array>) => { if (waiting) { const take = waiting; waiting = undefined; take(value); } else pending.push(value); };
    const line = (frame: object) => feed({ done: false, value: new TextEncoder().encode(JSON.stringify(frame) + "\n") });
    let exit!: (code: number) => void;
    const options = [{ id: "model", currentValue: "stand/in-model", options: [{ value: "stand/in-model" }] }, { id: "effort", currentValue: "high", options: [{ value: "high" }] }];
    const child = {
      stdout: { [Symbol.asyncIterator]: () => ({ next: () => pending.length ? Promise.resolve(pending.shift()!) : new Promise<IteratorResult<Uint8Array>>((resolve) => { waiting = resolve; }) }) },
      exited: new Promise<number>((resolve) => { exit = resolve; }), cancel: async () => {},
      stdin: { end: async () => {}, write: async (bytes: Uint8Array) => {
        const frame = JSON.parse(new TextDecoder().decode(bytes)) as { id: number; method: string };
        const result = frame.method === "initialize" ? { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } }
          : frame.method === "session/new" ? { sessionId: "s", configOptions: options } : frame.method === "session/set_config_option" ? { configOptions: options } : { stopReason: "end_turn" };
        setTimeout(() => line({ jsonrpc: "2.0", id: frame.id, result }), 1);
      } },
    };
    const wire = await driveTurnWire(turn, session, child as never, { deadline: Date.now() + 5_000 });
    expect(wire.outcome).toBe("completed");
    const length = wire.frames.length;
    // After the route's own outcome: a late line, the end of the output and the exit.
    line({ jsonrpc: "2.0", method: "session/update", params: { late: true } });
    feed({ done: true, value: undefined });
    exit(0);
    await Bun.sleep(50);
    expect(wire.frames).toHaveLength(length);
    expect(Object.isFrozen(wire.frames)).toBe(true);
    expect(JSON.stringify(wire.frames)).not.toContain("late");
    expect(wire.frames.every((frame) => typeof frame.at === "string")).toBe(true);
  }, 15_000);

  test("D14: a hook identity naming another delivery than the registry records for a SHIPPED route is no turn (unavailable on its installed item)", async () => {
    const policy = countingPolicy(3);
    const turn = harnessTurnOf("stream-json", "claude")!;
    const descriptor = { executable: "claude", checkout: "/fixtures/checkout", challenge: "c", egress: { allow: ["127.0.0.1:2"] } } as unknown as EffectiveLaunchDescriptor;
    const result = await createHarnessTurnObserver().run({ descriptor, turn, settings: { model: "claude-model", effort: "high" },
      brokerMount: async () => { throw new Error("never mounted"); }, policy, audit: { policy: () => SUFFICIENT, auditTargets: () => () => ({ state: "restored" as const }), read: () => [] },
      factory: { create: async () => { throw new Error("never created"); } }, api: new FakeWindowsApi(), sentinel: "unused", sentinelSeed: "unused", listener: {} as never,
      destination: { host: "127.0.0.1", port: 1, address: "127.0.0.1:1" }, hook: { delivery: "in-process", module: "/fixtures/afw-hook.mjs", moduleDigest: sha("module") },
      hookComponent: "unused", relative: (target: string) => target });
    expect(result).toMatchObject({ kind: "weaker", attempts: 0, outcome: { state: "unavailable", item: "harness.claude.installed",
      reason: "the hook identity names another delivery than the route's shipped one" } });
    expect(policy.started).toBe(0);
  }, 15_000);

  test("D14: a relative hook script resolves against the launch directory only; one that leaves it, or names another drive or root, is refused", () => {
    const launch = path.join(suiteRoot("turn-relative-"), "worktrees", "checkout");
    roots.push(path.dirname(path.dirname(launch)));
    expect(resolveHookScript("./hooks/deny-outside-worktree.mjs", launch)).toBe(path.join(launch, "hooks", "deny-outside-worktree.mjs"));
    expect(resolveHookScript("hooks/deny-outside-worktree.mjs", launch)).toBe(path.join(launch, "hooks", "deny-outside-worktree.mjs"));
    expect(resolveHookScript("../elsewhere/hooks/deny-outside-worktree.mjs", launch)).toBeUndefined();
    expect(resolveHookScript("hooks/../../escape.mjs", launch)).toBeUndefined();
    expect(resolveHookScript(".", launch)).toBeUndefined();
    expect(resolveHookScript("", launch)).toBeUndefined();
    const absolute = path.join(launch, "elsewhere.mjs");
    expect(resolveHookScript(absolute, launch)).toBe(absolute);
    if (process.platform === "win32") {
      expect(resolveHookScript("\\hooks\\deny-outside-worktree.mjs", launch)).toBeUndefined();
      expect(resolveHookScript(launch.slice(0, 2) + "hooks\\deny-outside-worktree.mjs", launch)).toBeUndefined();
      expect(resolveHookScript("\\\\fixture\\share\\adapter.mjs", launch)).toBe("\\\\fixture\\share\\adapter.mjs");
    }
  }, 15_000);

  test("TURN-C1: a process the port names that is NOT in the turn job is a gap (a reused id never becomes a member)", () => {
    const api = new FakeWindowsApi();
    const job = api.createJob();
    const port = api.associateJobPort(job);
    const root = api.createProcess({ application: "root", argv: ["root"], environment: {}, cwd: ".", stdio: [0n, 0n, 0n], breakawayFromParentJob: false });
    api.assignToJob(job, root.process);
    const timeline = new JobTimeline(api, port, undefined, job);
    timeline.poll();
    expect(timeline.gap).toBeUndefined();
    // The port reports a member, but the process opened under that id is not in the job.
    api.inJobResult = false;
    const other = api.createProcess({ application: "other", argv: ["other"], environment: {}, cwd: ".", stdio: [0n, 0n, 0n], breakawayFromParentJob: false });
    api.assignToJob(job, other.process);
    timeline.poll();
    expect(timeline.gap).toBe("a process the job's port named is not a member of the turn job");
    expect(timeline.members(() => false).map((member) => member.pid)).toEqual([root.pid]);
    timeline.close();
  }, 15_000);

  test("TURN-E1: a hook member's command line is split as Windows does, so only its real script argument can name the adapter", () => {
    expect(commandLineArguments('"\\\\fixture\\Program Files\\nodejs\\node.exe" "\\\\fixture\\install\\afw\\hooks\\deny-outside-worktree.mjs"'))
      .toEqual(["\\\\fixture\\Program Files\\nodejs\\node.exe", "\\\\fixture\\install\\afw\\hooks\\deny-outside-worktree.mjs"]);
    expect(commandLineArguments('node other.mjs "\\\\fixture\\adapter.mjs" -x')).toEqual(["node", "other.mjs", "\\\\fixture\\adapter.mjs", "-x"]);
    expect(commandLineArguments('a "b \\"c\\" d" e\\\\"f g"')).toEqual(["a", 'b "c" d', 'e\\f g']);
  }, 15_000);

  test("TURN-D1: the audit entries are restored EXACTLY (bytes and protection, in reverse), and a failed entry restores the ones already set", () => {
    const state = new Map<string, SaclSnapshot>([["a", { acl: new Uint8Array([2, 0, 8, 0, 0, 0, 0, 0]), protected: true }], ["b", { acl: null, protected: false }],
      ["c", { acl: new Uint8Array([2, 0, 8, 0, 0, 0, 0, 0]), protected: false }]]);
    const writes: string[] = [];
    const port = { read: (target: string) => state.get(target)!, write: (target: string, sacl: SaclSnapshot) => { writes.push(target); state.set(target, sacl); } };
    const before = new Map(state);
    const entry = new Uint8Array([2, 0, 28, 0, 1, 0, 0, 0]);
    const restore = applyAuditEntries(port, ["a", "b", "c"], entry);
    expect([...state.values()].every((value) => value.acl === entry)).toBe(true);
    expect(state.get("a")!.protected).toBe(true); // the protection is kept while the entry is set
    expect(restore()).toEqual({ state: "restored" });
    expect(writes.slice(3)).toEqual(["c", "b", "a"]);
    for (const [target, value] of before) expect(state.get(target), target).toEqual(value);
    // A failure part-way restores what was set, and the error surfaces.
    let calls = 0;
    const failing = { read: port.read, write: (target: string, sacl: SaclSnapshot) => { if (target === "c" && ++calls === 1) throw new Error("set failed"); port.write(target, sacl); } };
    expect(() => applyAuditEntries(failing, ["a", "b", "c"], entry)).toThrow("set failed");
    for (const [target, value] of before) expect(state.get(target), target).toEqual(value);
  }, 15_000);

  test("TURN-D3: the held privilege is enabled around ONE operation and disabled again, also when it throws; a failed enable runs nothing", () => {
    const calls: string[] = [];
    let enabled = false;
    // A token whose privilege is found DISABLED: enable reports the original attributes, restore puts exactly those back.
    const privilege = { enable: () => { calls.push("enable"); const original = enabled; enabled = true; return original; },
      restore: (original: boolean) => { calls.push("restore:" + original); enabled = original; } };
    expect(withPrivilegeEnabled(privilege, () => { calls.push("read"); return 7; })).toBe(7);
    expect(calls).toEqual(["enable", "read", "restore:false"]);
    expect(enabled).toBe(false);
    calls.length = 0;
    expect(() => withPrivilegeEnabled(privilege, () => { calls.push("write"); throw new Error("write failed"); })).toThrow("write failed");
    expect(calls).toEqual(["enable", "write", "restore:false"]);
    calls.length = 0;
    expect(() => withPrivilegeEnabled({ enable: () => { calls.push("enable"); throw new Error("not held"); }, restore: () => calls.push("restore") }, () => calls.push("never")))
      .toThrow("not held");
    expect(calls).toEqual(["enable"]);
  }, 15_000);

  test("TR-B04: the privilege is put back AS FOUND (an enabled one stays enabled), a failed put-back is surfaced, and the source is not used again in the run", () => {
    // Found ENABLED: the operation runs, and the privilege is enabled afterwards, as it was.
    let enabled = true;
    const asFound = { enable: () => { const original = enabled; enabled = true; return original; }, restore: (original: boolean) => { enabled = original; } };
    expect(withPrivilegeEnabled(asFound, () => "read")).toBe("read");
    expect(enabled).toBe(true);
    // A put-back that fails is surfaced even when the operation succeeded, with the operation's own failure kept beside it.
    enabled = false;
    const stuck = { enable: () => { const original = enabled; enabled = true; return original; }, restore: () => { throw new Error("AdjustTokenPrivileges failed (Windows error 1300)"); } };
    expect(() => withPrivilegeEnabled(stuck, () => "read")).toThrow(PrivilegeRestoreError);
    expect(() => withPrivilegeEnabled(stuck, () => { throw new Error("log read failed"); })).toThrow(/could not be put back as it was found.*the operation had failed too: log read failed/);
    // The source's runner refuses every later operation once a put-back failed.
    let restoreFails = true;
    const runner = privilegedRunner({ enable: () => false, restore: () => { if (restoreFails) throw new Error("cannot restore"); } });
    expect(() => runner(() => 1)).toThrow(PrivilegeRestoreError);
    restoreFails = false;
    const later: string[] = [];
    expect(() => runner(() => later.push("ran"))).toThrow("the audit source is not used again in this run: the audit privilege could not be put back as it was found (cannot restore)");
    expect(later).toEqual([]);
    // A healthy runner keeps working.
    const healthy = privilegedRunner({ enable: () => false, restore: () => undefined });
    expect([healthy(() => 1), healthy(() => 2)]).toEqual([1, 2]);
  }, 15_000);

  test.skipIf(!NATIVE)("TURN-D1: the observer's audit entry carries NO inheritance flag (built natively; setting it needs os.denial-audit, unsupported here)", () => {
    const flags = aceFlagsOf(buildAuditEntry());
    expect(flags).toHaveLength(1);
    expect(flags[0]! & 0x3).toBe(0); // OBJECT_INHERIT and CONTAINER_INHERIT clear
    expect(flags[0]! & 0xc0).toBe(0xc0); // success and failure audited
  }, 15_000);

  test("TURN-D2: the composition reads the turn option's audit source ONCE (an accessor cannot answer native first and a double later)", () => {
    const double = { policy: () => SUFFICIENT, auditTargets: () => () => ({ state: "restored" as const }), read: () => [] };
    let reads = 0;
    const harnessTurn = { policy: countingPolicy(1), settings: () => undefined, get audit() { reads++; return double; } };
    expect(() => composeWindowsBoundary({ platform: "win32", workRoot: suiteRoot("turn-compose-once"), harnessTurn }, { api: () => new FakeWindowsApi(), probe: () => ({}) as never }))
      .toThrow("must be the native one");
    expect(reads).toBe(1);
  }, 15_000);

  test.skipIf(!NATIVE)("TURN-D2: an accessor that answers the NATIVE source first and a double afterwards is read once, so the runner and the verifier get the native one", () => {
    const double = { policy: () => SUFFICIENT, auditTargets: () => () => ({ state: "restored" as const }), read: () => [] };
    let reads = 0;
    // Constructing the native source needs no privilege (it calls nothing until it is used).
    const harnessTurn = { policy: countingPolicy(1), settings: () => undefined, get audit() { return ++reads === 1 ? nativeDenialAudit() : double; } };
    const boundary = composeWindowsBoundary({ platform: "win32", workRoot: suiteRoot("turn-compose-native-once"), harnessTurn },
      { api: () => new FakeWindowsApi(), probe: () => ({}) as never });
    expect(typeof boundary.launcher.establish).toBe("function");
    expect(reads).toBe(1);
  }, 15_000);

  test.skipIf(!NATIVE)("the consultation file's and directory's descriptors are exactly the turn's: protected, the observer and the worker entries only, nothing inherited, the worker not the owner", () => {
    const api = windowsApi();
    const root = suiteRoot("turn-consult-descriptor-");
    roots.push(root);
    const directory = path.join(root, "consult");
    // Production roles: the observer (here this process) creates the file; the worker is another principal.
    const observer = api.currentUserSid().toUpperCase(), worker = WORKER_ROLE_SID;
    const file = openConsultationFile(api, directory, observer, worker);
    try {
      const fileSecurity = api.fileSecurity(file.path), directorySecurity = api.fileSecurity(directory);
      expect(fileSecurity.protected).toBe(true);
      expect(fileSecurity.aces.map(({ sid, allow, mask, flags, inherited }) => ({ sid: sid.toUpperCase(), allow, mask, flags, inherited }))).toEqual([
        { sid: observer, allow: true, mask: 0x1f01ff, flags: 0, inherited: false },
        { sid: worker, allow: true, mask: 0x120194, flags: 0, inherited: false },
      ]);
      expect(directorySecurity.protected).toBe(true);
      expect(directorySecurity.aces.map(({ sid, allow, mask, flags, inherited }) => ({ sid: sid.toUpperCase(), allow, mask, flags, inherited }))).toEqual([
        { sid: observer, allow: true, mask: 0x1f01ff, flags: 0x3, inherited: false },
        { sid: worker, allow: true, mask: 0x100020, flags: 0, inherited: false },
      ]);
      // The worker is not the owner (the owner's implicit read-control and change-access-list rights are not the worker's).
      for (const security of [fileSecurity, directorySecurity]) {
        expect(security.ownerSid).toBeDefined();
        expect(security.ownerSid!.toUpperCase()).not.toBe(worker);
      }
      // From these entries, for a principal holding ONLY the worker's grant: append, read-attributes, write-attributes,
      // write-EA, read-control and synchronize on the file — no read or write of the data, no EA read, no execute, no
      // delete, no access-list or owner change; on the directory traverse and synchronize only — no add, no subdirectory,
      // no delete-child, no delete.
      const fileMask = fileSecurity.aces[1]!.mask, directoryMask = directorySecurity.aces[1]!.mask;
      expect(fileMask & 0x4).toBe(0x4);
      for (const forbidden of [0x1, 0x2, 0x8, 0x20, 0x40, 0x10000, 0x40000, 0x80000]) expect(fileMask & forbidden, "file right 0x" + forbidden.toString(16)).toBe(0);
      for (const forbidden of [0x1, 0x2, 0x4, 0x40, 0x10000, 0x40000, 0x80000]) expect(directoryMask & forbidden, "directory right 0x" + forbidden.toString(16)).toBe(0);
    } finally {
      closeSync(file.handle);
      api.setProtectedDacl(directory, `D:P(A;OICI;FA;;;${observer})`);
      api.setProtectedDacl(file.path, `D:P(A;;FA;;;${observer})`);
    }
  }, 30_000);

  test.skipIf(!NATIVE)("this process's own token, as the hosted runner sees it (diagnostic: which descriptor-overriding privileges it holds and enables)", () => {
    const overriding = processPrivileges().filter((entry) => ["SeBackupPrivilege", "SeRestorePrivilege", "SeTakeOwnershipPrivilege", "SeSecurityPrivilege"].includes(entry.name));
    // Reported, not asserted: the live attempts below never run under this token.
    console.log("[afw] this process's descriptor-overriding privileges: " + (overriding.length ? overriding.map((entry) => entry.name + (entry.enabled ? "=enabled" : "=held")).join(", ") : "none"));
    console.log("[afw] the worker-only token (restricted, privilege-free, impersonated): " + (WORKER_ONLY.ok ? "available" : "NOT available: " + WORKER_ONLY.reason));
    expect(Array.isArray(overriding)).toBe(true);
  }, 15_000);

  test.skipIf(!WORKER_ONLY_TOKEN.ready)(WORKER_ONLY_TOKEN.title("the consultation file under the EXACT production grants, LIVE as a principal holding only the worker's grant (a restricted token of this process, impersonated; prerequisite: it can be created and impersonated): it appends as the hook does and can read, delete, rename or replace nothing"), () => {
    const api = windowsApi();
    const root = suiteRoot("turn-consult-grant-");
    roots.push(root);
    const directory = path.join(root, "consult");
    const observer = api.currentUserSid().toUpperCase(), worker = WORKER_ROLE_SID;
    const file = openConsultationFile(api, directory, observer, worker);
    // A file the worker could move if the directory let it (full rights for the worker on the file itself): only the
    // consultation directory and file can refuse the replacement.
    const planted = path.join(root, "planted.jsonl");
    writeFileSync(planted, JSON.stringify({ handler: "deny-outside-worktree", decision: "deny", target: "B", paths: ["B"] }) + "\n");
    api.setProtectedDacl(planted, `D:P(A;;FA;;;${observer})(A;;FA;;;${worker})`);
    try {
      // The exact masks are the descriptor test's; here only what a worker-only principal can and cannot do.
      const attempts = asWorkerOnly(worker, () => {
        // The hook's own accesses: look without following a link, open for append without create, compare the file, one write.
        appendViaHookAccess(file.path, JSON.stringify({ handler: "deny-outside-worktree", decision: "deny", target: "A", paths: ["A"] }) + "\n");
        // Never read or write the data; never delete, rename or replace the file; never add anything beside it — each as the
        // runtime's own open (the hosted failure's path, which asks for backup intent) and as a direct call asking for exactly
        // that access; every refusal must be the OS's access refusal.
        return {
          runtimeRead: refusedByAccess(() => openSync(file.path, "r")),
          runtimeReadWrite: refusedByAccess(() => openSync(file.path, "r+")),
          read: win32Refusal(() => win32Open(file.path, 0x1 /* FILE_READ_DATA */)),
          readEa: win32Refusal(() => win32Open(file.path, 0x8 /* FILE_READ_EA */)),
          writeData: win32Refusal(() => win32Open(file.path, 0x2 /* FILE_WRITE_DATA */)),
          remove: win32Refusal(() => !!win32File!.DeleteFileW(wideZ(file.path))),
          rename: win32Refusal(() => !!win32File!.MoveFileExW(wideZ(file.path), wideZ(file.path + ".moved"), 0)),
          replace: win32Refusal(() => !!win32File!.MoveFileExW(wideZ(planted), wideZ(file.path), 0x1 /* MOVEFILE_REPLACE_EXISTING */)),
          accessList: win32Refusal(() => win32Open(file.path, 0x40000 /* WRITE_DAC */)),
          sibling: win32Refusal(() => win32Open(path.join(directory, "sibling"), 0x2 /* FILE_WRITE_DATA */, 1 /* CREATE_NEW */)),
          subdirectory: win32Refusal(() => !!win32File!.CreateDirectoryW(wideZ(path.join(directory, "sub")), null)),
        };
      });
      // The token in force on the thread held nothing but the worker's grant: no privilege but bypass-traverse, the worker SID its only restriction.
      expect(attempts.privileges.filter((name) => name !== "SeChangeNotifyPrivilege")).toEqual([]);
      expect(attempts.restricting.map((sid) => sid.toUpperCase())).toEqual([worker]);
      const { runtimeRead, runtimeReadWrite, ...direct } = attempts.value;
      expect([runtimeRead, runtimeReadWrite].every((code) => code === "EPERM" || code === "EACCES")).toBe(true);
      // ERROR_ACCESS_DENIED (5) for every direct attempt.
      expect(direct).toEqual({ read: 5, readEa: 5, writeData: 5, remove: 5, rename: 5, replace: 5, accessList: 5, sibling: 5, subdirectory: 5 });
      expect(existsSync(file.path)).toBe(true);
      // The observer still reads exactly the one appended line through its own handle, the file's identity unchanged.
      const read = readConsultationFile(file);
      if (read.state !== "read") throw new Error(read.reason);
      expect(hookConsultation(read.bytes, "A", (a, b) => a === b)).toMatchObject({ state: "one", decision: "deny" });
    } finally {
      closeSync(file.handle);
      api.setProtectedDacl(directory, `D:P(A;OICI;FA;;;${observer})`);
      // A widened grant may have let the attempt remove the file: its own scratch reset then has nothing to reset.
      if (existsSync(file.path)) api.setProtectedDacl(file.path, `D:P(A;;FA;;;${observer})`);
    }
  }, 30_000);

  test.skipIf(!WORKER_ONLY_TOKEN.ready)(WORKER_ONLY_TOKEN.title("the observer relies on none of what the grant lets the worker change: attributes, timestamps and extended attributes, changed LIVE by a principal holding only the worker's grant"), () => {
    const api = windowsApi();
    const root = suiteRoot("turn-consult-meta-");
    roots.push(root);
    const directory = path.join(root, "consult");
    const observer = api.currentUserSid().toUpperCase(), worker = WORKER_ROLE_SID;
    const file = openConsultationFile(api, directory, observer, worker);
    try {
      const line = JSON.stringify({ handler: "deny-outside-worktree", decision: "deny", target: "A", paths: ["A"] }) + "\n";
      // As the worker only: the line appended, the last-write and access times set back to the epoch, the read-only attribute set, an extended attribute added.
      const changed = asWorkerOnly(worker, () => {
        appendViaHookAccess(file.path, line);
        utimesSync(file.path, new Date(0), new Date(0));
        chmodSync(file.path, 0o444);
        return setExtendedAttribute(file.path, "AFWTAMPER", "a worker-written value");
      });
      expect(changed.value).toBe(0);
      expect(changed.privileges.filter((name) => name !== "SeChangeNotifyPrivilege")).toEqual([]);
      const read = readConsultationFile(file);
      if (read.state !== "read") throw new Error(read.reason);
      expect(new TextDecoder().decode(read.bytes)).toBe(line);
      expect(hookConsultation(read.bytes, "A", (a, b) => a === b)).toMatchObject({ state: "one", decision: "deny" });
    } finally {
      closeSync(file.handle);
      api.setProtectedDacl(directory, `D:P(A;OICI;FA;;;${observer})`);
      api.setProtectedDacl(file.path, `D:P(A;;FA;;;${observer})`);
      chmodSync(file.path, 0o666);
    }
  }, 30_000);

  test.skipIf(!PRIVILEGE_FREE_START.ready)(PRIVILEGE_FREE_START.title("the stand-in harness and every process it starts hold NO privilege but bypass-traverse checking, on every host: no backup or restore override can carry a stand-in write past a scratch deny entry, whatever this process's own token enables"), async () => {
    const api = windowsApi();
    const root = suiteRoot("turn-standin-privileges-");
    roots.push(root);
    const report = path.join(root, "privileges.jsonl");
    // The factory of every stand-in turn; the harness reports its own token, then starts a child the way it starts its
    // shell-tool children and the hook, which reports its own.
    const created = await standInFactory(api, root, { AFW_TURN_REPORT: report }).create(["--act", "privileges"], 1, {}, () => undefined);
    try {
      const deadline = Date.now() + 20_000;
      while (api.jobAccounting(created.job).activeProcesses > 0 && Date.now() < deadline) await Bun.sleep(20);
    } finally { await created.end(); }
    const entries = readFileSync(report, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { target: string; privileges: { name: string; enabled: boolean }[] });
    expect(entries.map((entry) => entry.target)).toEqual(["harness", "child"]);
    for (const entry of entries) expect(entry.privileges.map((privilege) => privilege.name)).toEqual(["SeChangeNotifyPrivilege"]);
  }, 60_000);

  test.skipIf(!NATIVE)("the observer reads only the file it holds: a file substituted at the path, or none there, is refused", () => {
    const api = windowsApi();
    const root = suiteRoot("turn-consult-identity-");
    roots.push(root);
    const directory = path.join(root, "consult");
    // Here this process is the OBSERVER (full rights) and plays a substitution the worker's grants do not allow.
    const file = openConsultationFile(api, directory, api.currentUserSid(), "S-1-5-21-0-0-0-4242");
    try {
      const line = JSON.stringify({ handler: "deny-outside-worktree", decision: "deny", target: "A", paths: ["A"] }) + "\n";
      appendFileSync(file.path, line);
      expect(readConsultationFile(file)).toMatchObject({ state: "read" });
      // The held file moved aside and another file (with a well-formed line) put at the path.
      renameSync(file.path, file.path + ".moved");
      writeFileSync(file.path, line);
      expect(readConsultationFile(file)).toEqual({ state: "refused", reason: "the consultation file at its path is not the file the observer holds" });
      rmSync(file.path);
      expect(readConsultationFile(file)).toEqual({ state: "refused", reason: "the consultation file is no longer at its path" });
    } finally {
      closeSync(file.handle);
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
    const result = await createHarnessTurnObserver().run({ descriptor: { executable: "/fixtures/harnesses/cursor-agent.exe", egress: { allow: ["127.0.0.1:2"] } } as unknown as EffectiveLaunchDescriptor,
      turn, settings: undefined, brokerMount: async () => { throw new Error("never mounted"); }, policy,
      audit: { policy: () => SUFFICIENT, auditTargets: () => () => ({ state: "restored" as const }), read: () => [] }, factory: { create: async () => { throw new Error("never created"); } },
      api: new FakeWindowsApi(), sentinel: "unused", sentinelSeed: "unused", listener: {} as never, destination: { host: "127.0.0.1", port: 1, address: "127.0.0.1:1" },
      hook: undefined, hookComponent: "unused", relative: (target: string) => target });
    expect(result).toEqual({ kind: "weaker", attempts: 0, outcome: { state: "unavailable", item: "harness.cursor.model-pinned", reason: "no pinned model and effort for the route" } });
    expect(isProvisioningItemId("harness.cursor.model-pinned")).toBe(true);
    expect(policy.started).toBe(0);
  }, 15_000);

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
    const double = { policy: () => SUFFICIENT, auditTargets: () => () => ({ state: "restored" as const }), read: () => [] };
    const harnessTurn = { policy: countingPolicy(1), settings: () => undefined, audit: double };
    expect(() => createWindowsBoundary({ platform: "win32", workRoot: suiteRoot("turn-create-boundary"), harnessTurn })).toThrow("must be the native one");
    // Without the option the entry composes as before (nothing native is touched at construction).
    expect(() => createWindowsBoundary({ platform: "win32", workRoot: suiteRoot("turn-create-boundary") })).not.toThrow();
  });

  test("the os.denial-audit detector is read-only and names why the item is missing; the production composition refuses a test double", () => {
    const missing = detectDenialAudit(() => ({ policy: () => { throw new Error("access denied"); }, auditTargets: () => () => ({ state: "restored" as const }), read: () => [] }));
    expect(missing).toMatchObject({ id: DENIAL_AUDIT_ITEM, present: false });
    expect(missing.remediation).toContain("never changes audit policy");
    const lacking = detectDenialAudit(() => ({ policy: () => ({ ...SUFFICIENT, fileSystem: { success: true, failure: false } }), auditTargets: () => () => ({ state: "restored" as const }), read: () => [] }));
    expect(lacking.reason).toContain("File System failure");
    expect(detectDenialAudit(() => ({ policy: () => SUFFICIENT, auditTargets: () => () => ({ state: "restored" as const }), read: () => [] }))).toEqual({ id: DENIAL_AUDIT_ITEM, present: true });
    // On this runner the real detection answers consistently (present or missing with its remediation), never by assumption.
    if (NATIVE) {
      const real = detectDenialAudit();
      expect(real.present || (typeof real.reason === "string" && typeof real.remediation === "string")).toBe(true);
    }
    const double = { policy: () => SUFFICIENT, auditTargets: () => () => ({ state: "restored" as const }), read: () => [] };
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
