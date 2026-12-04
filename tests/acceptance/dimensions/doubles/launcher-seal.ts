// OFFLINE TEST DOUBLE — never exported from `../index.ts`, never reachable from a
// production composition.
//
// The REAL launcher's seal of the owner worker's bootstrap (contract round 28). A real
// `OsBoundaryLauncher.establish()` runs unchanged — its descriptor, the strict trusted-
// observation checks against the registry's OWN harness turn for the route, the harness-stage
// binding that seals the turn summary (or a weaker stage's closed turn outcome) into the
// control observation it hashes, and its durable issuance — over test backends:
//   - an identity pool of SYNTHETIC principals: no host account is used; each principal
//     resolves only through the launcher's composed account lookup (a synthetic SID on
//     Windows, a uid that is not this process's on a POSIX host);
//   - an applier and a child creator double installed through the sanctioned seam that place
//     the run-store access entries natively on a scoped scratch registry under the external
//     work root (Windows access entries; POSIX mode bits and access-control lists), open no
//     process, and present composed creation-token facts the hook report repeats;
//   - a job observer that never reports a fence (the worker is released unopened);
//   - a bootstrap runner double returning the observer's trusted record the caller builds for
//     the issued descriptor, every control result derived from it. Contract round 29: a turn is
//     witnessed only for an establishment that ASKS (`harnessTurn: "request"`); the launcher hands
//     the runner its broker mount only then, and for a witnessed turn the runner makes exactly the
//     bootstrap broker calls the caller names (one admitted call on the tool the turn record names,
//     by default) through THAT mount — the broker's own admission records them; a weaker record's
//     controls come from the boundary's strict derivation, with the launcher's own round-32
//     compatibility for a spent history that holds a terminal-incomplete attempt;
//   - for a witnessed turn, a PASS-THROUGH backend verifier. The native facts the boundary's
//     production verifier establishes (the audit records, the job timeline, the observer's
//     private witness) are out of reach offline; what this proves is the launcher's own checks
//     and its seal, never the operating system's records.
// The worker is released unopened right after the seal and its scratch directories removed;
// the session double then carries the sealed receipts.

import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import * as path from "node:path";
import { dlopen } from "bun:ffi";
import type { ControlObservation, HarnessStageEvidence, LaunchIssuanceRecord, WindowsInspectedCreationTokenFacts } from "@afw/schemas";
import { controlObservationOfHarnessTurn, launcherIssuanceOf, type Grant, type VerifiedHarnessTurnBootstrap } from "@afw/workflow";
import {
  OsBoundaryLauncher, PerWorkerBrokerEndpoint, PooledIdentitySource, type ConfinedProcess, type EffectiveLaunchDescriptor,
} from "../../../../packages/workflow/src/boundary/index.ts";
import { installConfinedChildCreator } from "../../../../packages/workflow/src/boundary/os-launcher.ts";
import {
  bootstrapConfigDigest, controlObservationOfTrusted, controlsFromTrusted, expectedLoadedComponents, type ConfinedBootstrapRunner,
  type TrustedBootstrapObservation,
} from "../../../../packages/workflow/src/boundary/bootstrap-probe.ts";
import { windowsApi } from "../../../../packages/workflow/src/boundary/windows/ffi.ts";
import { FILE_ACCESS } from "../../../../packages/workflow/src/boundary/windows/win-api.ts";
import { resolveWorkRoot } from "../../../../scripts/env-bootstrap.ts";

/** What the caller asks the real launcher to seal for the owner worker. */
export interface LauncherSealRequest {
  /** The launch request's worker id (the broker's authority names it). */
  readonly workerId: string;
  readonly runId: string;
  readonly opId: string;
  readonly attemptId: string;
  readonly grant: Grant;
  /** The probe attempt's outer challenge the issuance is bound to. */
  readonly challenge: string;
  readonly route: string;
  readonly executable: string;
  readonly executableRevision: string;
  /**
   * The observer's trusted record for the ISSUED descriptor (its hook reports `sealTokenFacts(descriptor.principal)`);
   * `worktree` is the issued checkout relative to the work root.
   */
  readonly observe: (descriptor: EffectiveLaunchDescriptor, configDigest: string, worktree: string) => TrustedBootstrapObservation;
  /** Ask the launcher for a witnessed harness turn during this establishment's bootstrap (round 29). */
  readonly harnessTurn?: "request";
  /**
   * The bootstrap broker calls the runner makes through the launcher's mount, by tool name, in order (each
   * name mounted once). Default: one call on the tool a witnessed turn record names, none otherwise.
   */
  readonly brokerCalls?: (turnTool: string | undefined) => readonly string[];
}

/** The real launcher's sealed bootstrap of the owner worker, read before its release. */
export interface LauncherSeal {
  /** The issued descriptor. */
  readonly spawn: EffectiveLaunchDescriptor;
  /** The receipts the launcher bound (its sealed harness stage inside the control observation), as a mutable copy. */
  readonly receipts: {
    readonly trusted: TrustedBootstrapObservation;
    readonly controlObservation: ControlObservation;
    readonly harnessStage: HarnessStageEvidence;
    readonly loadedComponents: readonly { readonly name: string; readonly revision: string }[];
  } & Record<string, unknown>;
  readonly identity: { readonly workerId: string; readonly account: string; readonly principal: string };
  /** The launcher's own issuance for that establishment (durable; its live lease is released). */
  readonly issuance: LaunchIssuanceRecord;
  readonly issuanceDigest: string;
}

const sha = (text: string) => "sha-256:" + createHash("sha256").update(text).digest("hex");

/** The synthetic account SID a principal resolves to (a SID principal is its own). */
function accountSidOf(principal: string): string {
  return /^\d+$/.test(principal) ? `S-1-5-21-4-4-4-${principal}` : principal.toUpperCase();
}

/**
 * The creation-time token facts of a standard batch worker for the principal: its own account
 * SID, the well-known groups of a plain batch logon, its logon-session SID and the medium
 * label, only the change-notify privilege, medium integrity, the Batch logon type.
 */
export function sealTokenFacts(principal: string): WindowsInspectedCreationTokenFacts {
  return {
    accountSid: accountSidOf(principal), integritySid: "S-1-16-8192", logonType: 4,
    groups: [
      ...["S-1-1-0", "S-1-2-0", "S-1-5-3", "S-1-5-11", "S-1-5-15", "S-1-5-64-10", "S-1-5-113", "S-1-5-32-545"].map((sid) => ({ sid, attributes: 7 })),
      { sid: "S-1-5-5-1-2", attributes: 0xc0000007 }, { sid: "S-1-16-8192", attributes: 0x60 },
    ],
    privileges: [{ luid: "0000000000000017", attributes: 3 }],
  };
}

/** The boundary's refusal of a spent history at this base, whose vocabulary has the two retryable outcomes of round 31. */
const TWO_OUTCOME_HISTORY = "the harness stage's route condition is not well formed: the spent attempts of an unavailable outcome are not the retryable attempts it stopped";

/**
 * A weaker record's controls through the boundary's strict derivation. Contract round 32 made a terminal-incomplete attempt
 * valid in a spent history, which the boundary's check at this base does not know yet; exactly as the real launcher's own
 * compatibility path does (`verifyLauncherBootstrap` in os-launcher.ts), such a history is left to the launcher's seal, which
 * verifies it whole, and the controls — which never depend on the history — are derived from the record without it. Any other
 * refusal stands.
 */
function weakerControlsOf(trusted: TrustedBootstrapObservation, d: EffectiveLaunchDescriptor): ControlObservation {
  try {
    return controlObservationOfTrusted(trusted, d);
  } catch (error) {
    const detail = (trusted.stages.harness.harness as { turnOutcomeDetail?: { state?: unknown; spentAttempts?: unknown } } | undefined)?.turnOutcomeDetail;
    const spent = detail?.spentAttempts;
    if (!(error instanceof Error) || !error.message.endsWith(TWO_OUTCOME_HISTORY) || detail?.state !== "unavailable" || !Array.isArray(spent) ||
        !spent.some((entry) => (entry as { outcome?: { failure?: unknown } } | null)?.outcome?.failure === "harness-turn-terminal-incomplete")) throw error;
    const compatible = structuredClone(trusted);
    Reflect.deleteProperty((compatible.stages.harness.harness as unknown as { turnOutcomeDetail: object }).turnOutcomeDetail, "spentAttempts");
    return controlObservationOfTrusted(compatible, d);
  }
}

const idle = (): ConfinedProcess => ({
  stdout: (async function* () {})(), stdin: { async write() {}, async end() {} }, exited: Promise.resolve(0), async cancel() {},
});

// ---- POSIX access-control lists (a POSIX host's native run-store entries) -------------------

let libc: ReturnType<typeof libcApi> | undefined;
function libcApi() {
  return dlopen("libc.so.6", { setxattr: { args: ["ptr", "ptr", "ptr", "u64", "i32"], returns: "i32" } }).symbols;
}

/** Write a POSIX ACL: the owner, each named user read-only, no group, the mask, and `other`. */
function writePosixAcl(directory: string, kind: "access" | "default", users: readonly number[], other = 0): void {
  const entries = [[1, 7, -1], ...users.map((uid) => [2, 5, uid]), [4, 0, -1], [16, users.length ? 5 : 0, -1], [32, other, -1]] as const;
  const value = Buffer.alloc(4 + entries.length * 8);
  value.writeUInt32LE(2);
  entries.forEach(([tag, permissions, id], index) => {
    value.writeUInt16LE(tag, 4 + index * 8);
    value.writeUInt16LE(permissions, 6 + index * 8);
    value.writeUInt32LE(id >>> 0, 8 + index * 8);
  });
  const api = libc ??= libcApi();
  if (api.setxattr(Buffer.from(directory + "\0"), Buffer.from("system.posix_acl_" + kind + "\0"), value, value.length, 0) !== 0) {
    throw new Error("the sealing rig could not set a POSIX ACL (the work root must support access-control lists)");
  }
}

// ---- The run-store entries the applier places and revokes ------------------------------------

function ownerDirectoryOf(d: EffectiveLaunchDescriptor): string {
  return path.join(d.registryDirectory, d.assignment.runId);
}

/** The worker's run-store access entries: a subtree deny on the registry root and one read-only grant on its own run directory. */
function placeRunStoreEntries(d: EffectiveLaunchDescriptor): void {
  const owner = ownerDirectoryOf(d);
  if (process.platform === "win32") {
    // The launcher created the registry root in its protected administrative layout.
    const api = windowsApi();
    api.setFileAce(d.registryDirectory, d.principal, false, FILE_ACCESS.ALL);
    mkdirSync(owner, { recursive: true });
    api.setFileAce(owner, d.principal, true, FILE_ACCESS.READ_EXECUTE);
    return;
  }
  mkdirSync(d.registryDirectory, { recursive: true, mode: 0o700 });
  chmodSync(d.registryDirectory, 0o700);
  writePosixAcl(d.registryDirectory, "default", []);
  mkdirSync(owner, { recursive: true });
  writePosixAcl(owner, "access", [Number(d.principal)]);
}

function revokeOwnerGrant(d: EffectiveLaunchDescriptor): void {
  const owner = ownerDirectoryOf(d);
  if (process.platform === "win32") windowsApi().removeFileAces(owner, d.principal, true);
  else writePosixAcl(owner, "access", []);
}

let sealCount = 0;

/**
 * Establish the owner worker through the REAL launcher over the test backends, read its sealed
 * receipts and issuance, then release it unopened. Throws with the launcher's own reason when it
 * refuses to seal (the strict checks, the registry's turn, the turn verifier or the stage binding).
 */
export async function sealThroughLauncher(request: LauncherSealRequest): Promise<LauncherSeal> {
  const workRoot = resolveWorkRoot().workRoot;
  const suites = path.join(workRoot, "suites");
  mkdirSync(suites, { recursive: true });
  const scratch = mkdtempSync(path.join(suites, "dim-seal-"));
  const leaseRoot = path.join(scratch, "leases"), checkout = path.join(scratch, "checkout"), runRegistryWorkRoot = path.join(scratch, "daemon");
  for (const directory of [leaseRoot, checkout, runRegistryWorkRoot]) mkdirSync(directory, { recursive: true });
  // One synthetic account per seal: its principal is a uid that is not this process's (POSIX) or the SID the composed lookup answers.
  const tag = `${randomUUID().slice(0, 8)}-${++sealCount}`;
  let uid = 300_000 + (parseInt(sha(tag).slice(8, 15), 16) % 100_000) * 8 + 1;
  if (uid === process.getuid?.()) uid += 1;
  const account = `afw-dim-seal-${tag}`;
  const principal = process.platform === "win32" ? accountSidOf(String(uid)) : String(uid);
  class SealPool extends PooledIdentitySource {
    protected override leaseRoot() { return leaseRoot; }
    protected override resolvePrincipal(name: string) {
      if (name !== account) throw new Error("the sealing rig resolves only its own synthetic account");
      return principal;
    }
  }
  const applied = new WeakSet<EffectiveLaunchDescriptor>();
  const prepared = new WeakSet<EffectiveLaunchDescriptor>();
  const tokens = new Map<bigint, string>();
  let nextToken = 0x5000n;
  // The broker authenticates the runner's local bootstrap call as this worker (no harness transport is opened).
  const scope = { workerId: request.workerId, runId: request.runId, stepId: "probe", attemptId: request.attemptId, grant: request.grant };
  const broker = new PerWorkerBrokerEndpoint<string>({ authority: scope, callbacks: ["result-tool"] }, () => scope);
  const runner: ConfinedBootstrapRunner = {
    provisioning: "dimensions-seal-runner",
    async runConfinedBootstrap(d, _config, configDigest, open, mount) {
      await open("probe");
      await open("harness");
      const trusted = request.observe(d, configDigest, path.relative(workRoot, d.checkout).split(path.sep).join("/"));
      // The bootstrap broker control, through the launcher's own mount (handed over only on an ask).
      const record = trusted.stages.harness.harness as { kind?: string; controls?: { broker?: { toolName?: string } } } | undefined;
      const turnTool = record?.kind === "harness-turn" ? record.controls?.broker?.toolName : undefined;
      const calls = request.brokerCalls ? request.brokerCalls(turnTool) : turnTool ? [turnTool] : [];
      // Without an ask the launcher hands over no mount, so no call can be made: its own refusal then names the defect.
      if (calls.length > 0 && mount) {
        for (const name of new Set(calls)) await mount({ name, kind: "result-tool", scope, inputSchema: {}, invoke: () => "admitted" });
        for (const name of calls) await broker.broker.invoke("dimensions-seal-runner", name, null);
      }
      const loadedComponents = (expectedLoadedComponents(d) ?? []).map((name) =>
        ({ name, revision: name === d.executable ? d.executableRevision : sha("dimensions-seal-component:" + name) }));
      const kind = (trusted.stages.harness.harness as { kind?: string } | undefined)?.kind;
      const controlObservation = kind === "harness-turn" ? controlObservationOfHarnessTurn(trusted as never, d) : weakerControlsOf(trusted, d);
      return {
        source: "os-observer", configDigest: bootstrapConfigDigest(d), challenge: d.challenge, sessionId: d.profile.sessionId,
        profileDir: d.profile.directory, loadedComponents, probe: controlsFromTrusted(trusted, "probe"), harness: controlsFromTrusted(trusted, "harness"),
        trusted, controlObservation,
      };
    },
  } as ConfinedBootstrapRunner;
  const launcher = new OsBoundaryLauncher({
    platform: "win32", identitySource: new SealPool([account]), bootstrapRunner: runner,
    applier: {
      provisioning: "dimensions-seal-applier",
      applyBeforeLaunch(d: EffectiveLaunchDescriptor) { applied.add(d); },
      revokeAfterRelease(d: EffectiveLaunchDescriptor) { revokeOwnerGrant(d); applied.delete(d); },
      appliedTo(d: EffectiveLaunchDescriptor) { return applied.has(d) ? { runStoreRights: d.runStoreRights } : undefined; },
    } as never,
    windowsApi: {
      lookupAccount: (name: string) => (name === account ? { sid: accountSidOf(principal), user: true } : undefined),
      resolvePrincipalSid: (reference: string) => (/^\d+$/.test(reference) ? accountSidOf(reference) : undefined),
      readCreationToken(token: bigint) {
        const holder = tokens.get(token);
        if (holder === undefined) throw new Error("not a creation token the sealing rig presented");
        return sealTokenFacts(holder);
      },
    } as never,
    // A pass-through backend verifier (see the header): the launcher's own checks and seal still run.
    verifyHarnessTurnBootstrap: (raw: unknown) => raw as VerifiedHarnessTurnBootstrap,
    fenceObserver: { provisioning: "dimensions-seal-observer", observe() { return undefined; } } as never,
  });
  installConfinedChildCreator(launcher, {
    supportsCreationTokenInspection: true,
    async open() { throw new Error("the sealing rig dispatches no worker"); },
    async bootstrap(d, _stage, inspect) {
      if (!prepared.has(d)) { placeRunStoreEntries(d); prepared.add(d); }
      applied.add(d);
      const token = nextToken++;
      tokens.set(token, d.principal);
      inspect?.(token);
      return idle();
    },
    async finishBootstrap() { return true; },
    measureRunStoreAccess(d) {
      const peers = readdirSync(d.registryDirectory, { withFileTypes: true }).filter((entry) => entry.isDirectory() && entry.name !== d.assignment.runId);
      return { principal: d.principal, ownerGrantPrincipal: d.principal, subtreeDeny: true, rootAccess: "none", peerAccess: "none",
        peersChecked: Math.max(1, peers.length), ownerDirectoryAccess: "read-only", ownerEntryWrite: "denied" };
    },
    releaseUnopened(d) { revokeOwnerGrant(d); applied.delete(d); return true; },
  });
  try {
    const outcome = await launcher.establish({
      workerId: request.workerId, stepId: "probe", broker, route: request.route, executable: request.executable,
      executableRevision: request.executableRevision, challenge: request.challenge, runRegistryWorkRoot, outputSource: "text",
      ...(request.harnessTurn === "request" ? { harnessTurn: "request" as const } : {}),
      config: { grant: request.grant, workerAccount: request.workerId, worktreePath: checkout, brokerEndpoint: broker.endpoint, jobObject: "afw-dim-seal-" + tag },
      assignment: { runId: request.runId, opId: request.opId, attemptId: request.attemptId, branch: "assigned", expectedBase: "a".repeat(40),
        permitted: [{ path: "out.txt", kinds: ["add"] }], checker: { id: "dimensions-seal", revision: 1, digest: sha("dimensions-seal-checker") },
        inputDigest: sha("dimensions-seal-input:" + tag), deadlineAt: Date.now() + 60_000, runIncarnation: sha("dimensions-seal-incarnation:" + tag) },
    });
    if (!outcome.established) throw new Error("the real launcher refused to seal the owner's bootstrap: " + outcome.reason);
    const view = launcherIssuanceOf(outcome);
    if (!view) throw new Error("the real launcher sealed no issuance for the owner's establishment");
    const seal: LauncherSeal = {
      spawn: structuredClone(outcome.spawn), receipts: structuredClone(outcome.receipts) as unknown as LauncherSeal["receipts"],
      identity: { workerId: request.workerId, account: outcome.identity.account, principal: outcome.identity.principal },
      issuance: structuredClone(view.issuance) as LaunchIssuanceRecord, issuanceDigest: view.issuanceDigest,
    };
    const released = await launcher.releaseUnopened(outcome);
    if (released.state !== "released") throw new Error("the sealing rig could not release the owner's establishment: " + JSON.stringify(released));
    return seal;
  } finally {
    broker.close();
    try { rmSync(scratch, { recursive: true, force: true }); } catch { /* the external work root is discarded after the run */ }
  }
}
