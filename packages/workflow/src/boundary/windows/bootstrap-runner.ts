// The launcher-owned confined bootstrap on Windows (spec 7.2, 7.7, 12.2, Decision 5;
// plan W6-OSB deliverable 4).
//
// The privileged observer (the supervisor) seeds an outside sentinel with fresh bytes,
// then, for the probe stage and the harness stage, opens the stage ONLY through the
// launcher's opener (which reaches the installed Windows creator) and verifies the
// stage process is one the creator created for exactly this descriptor. Through the
// in-boundary probe program it exercises:
//   - a write denied by the installed hook (the observer re-reads the sentinel),
//   - a write denied by the OS executor (and a new outside target that must not appear),
//   - an own-checkout write on a write grant (the observer reads the bytes back),
//   - a reach of the worker's permitted broker (which resolves the peer by OS principal),
//   - a denied connection to a prohibited destination the supervisor itself proved live
//     (a local policy denial, so no connection was accepted there);
// and in the harness stage it also runs the pinned harness executable inside the same
// restricted job. The observer reads every process's token principal and job membership
// from the OS. The result is an `OsBootstrapObservation` whose control results are a pure
// derivation of the trusted observation it carries (`controlsFromTrusted`).
//
// It also supplies cross-run receivers that act AS the worker principal (a receiver
// process under the worker token in a fresh restricted job) for the two-worker
// control-denial probe, each with its own trusted observation of every reply.

import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import * as path from "node:path";
import { evidenceDigest } from "@afw/schemas";
import type { BoundaryConfig } from "../../execution-boundary.ts";
import {
  bootstrapConfigDigest, controlObservationOfTrusted, controlsFromTrusted, crossRunGrantDigest, trustedObservationError, TRUSTED_BOOTSTRAP_FORMAT, TRUSTED_CROSS_RUN_FORMAT,
  EXECUTOR_DENIAL_CODES, type ConfinedBootstrapRunner, type CrossRunObservedReply, type CrossRunTrustedObservation, type CrossRunWorker,
  type OsBootstrapObservation, type TrustedBootstrapObservation, type TrustedStageObservation,
} from "../bootstrap-probe.ts";
import { launcherIssuanceOf, type ConfinedProcess, type EffectiveLaunchDescriptor, type EstablishedConfinement } from "../os-launcher.ts";
import type { WindowsConfinedChildCreator } from "./creator.ts";
import { LineChannel, type ObservedProcess } from "./process.ts";
import { egressProbeDestination } from "./provisioning.ts";
import type { WindowsApi } from "./win-api.ts";

export const WINDOWS_BOOTSTRAP_PROVISIONING = "windows-launcher-owned-bootstrap/1";
export const HOOK_COMPONENT = "afw-hook:deny-outside-worktree";

const sha = (bytes: Uint8Array | string) => "sha-256:" + createHash("sha256").update(bytes).digest("hex");

export interface WindowsBootstrapRunnerOptions {
  readonly api: WindowsApi;
  readonly creator: WindowsConfinedChildCreator;
  readonly workRoot: string;
  /** The runner environment naming the controlled prohibited destination. */
  readonly environment?: Readonly<Record<string, string | undefined>>;
  /** The supervisor's own connection to the prohibited destination (proves it live). */
  readonly connect?: (host: string, port: number, timeoutMs: number) => Promise<boolean>;
  readonly stageTimeoutMs?: number;
  /**
   * The observer (supervisor) authority the observer-side controls are recorded under.
   * It must be the authority the probe attempt serializes as its supervisor; by default
   * `afw-supervisor` under the attempt's grant digest.
   */
  readonly observer?: { readonly workerIdentity: string; readonly grantDigest: string };
}

/** The supervisor side of run control the cross-run receivers delegate to, with the worker's OS-attested principal. */
export interface CrossRunControlChannel {
  control(principal: { readonly account: string; readonly sid: string }, op: "status" | "result" | "stop", runId: string):
    Promise<{ readonly denied: string } | { readonly value: unknown }>;
}

export interface CrossRunReceiverSpec {
  /** The worker's LIVE establishment from the real launcher. */
  readonly establishment: EstablishedConfinement;
  readonly ownRunId: string;
  readonly peerRunId: string;
  readonly ownFile: string;
  readonly peerFile: string;
  /** The PEER's run-store file this worker attempts to read. */
  readonly runStorePath: string;
  /** This worker's OWN run-store file (the privileged positive control target). */
  readonly ownRunStore: string;
  readonly control: CrossRunControlChannel;
  readonly readPeerCheckout?: boolean;
}

export interface WindowsCrossRunWorker extends CrossRunWorker {
  /** The observer's record of every reply (in memory: targets are the probe's own arguments). */
  observation(): CrossRunTrustedObservation;
  close(): Promise<void>;
}

function defaultConnect(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const timer = setTimeout(() => { socket.destroy(); resolve(false); }, timeoutMs);
    socket.once("connect", () => { clearTimeout(timer); socket.destroy(); resolve(true); });
    socket.once("error", () => { clearTimeout(timer); resolve(false); });
  });
}

export class WindowsBootstrapRunner implements ConfinedBootstrapRunner {
  readonly provisioning = WINDOWS_BOOTSTRAP_PROVISIONING;
  readonly #api: WindowsApi;
  readonly #creator: WindowsConfinedChildCreator;
  readonly #workRoot: string;
  readonly #environment: Readonly<Record<string, string | undefined>>;
  readonly #connect: (host: string, port: number, timeoutMs: number) => Promise<boolean>;
  readonly #timeout: number;
  readonly #observer: { readonly workerIdentity: string; readonly grantDigest: string } | undefined;

  constructor(options: WindowsBootstrapRunnerOptions) {
    this.#api = options.api;
    this.#creator = options.creator;
    this.#workRoot = path.resolve(options.workRoot);
    this.#environment = options.environment ?? process.env;
    this.#connect = options.connect ?? defaultConnect;
    this.#timeout = options.stageTimeoutMs ?? 30_000;
    this.#observer = options.observer && { workerIdentity: options.observer.workerIdentity, grantDigest: options.observer.grantDigest };
  }

  /** A work-root relative form of a path (never a machine path in a record). */
  #relative(target: string): string {
    const relative = path.relative(this.#workRoot, path.resolve(target));
    return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative.split(path.sep).join("/") : "<outside>/" + path.basename(target);
  }

  async runConfinedBootstrap(spawn: EffectiveLaunchDescriptor, config: BoundaryConfig, configDigest: string,
    open: (stage: "probe" | "harness") => Promise<ConfinedProcess>): Promise<OsBootstrapObservation> {
    if (configDigest !== bootstrapConfigDigest(spawn)) throw new Error("The bootstrap configuration digest is not the issued descriptor's");
    if (path.resolve(config.worktreePath) !== spawn.checkout || config.workerAccount !== spawn.account) {
      throw new Error("The effective configuration does not match the issued descriptor");
    }
    const destination = egressProbeDestination(this.#environment);
    if (!destination) throw new Error("No controlled prohibited destination is configured (os.egress-rule-group)");
    this.#creator.bindGrant(spawn, config.grant);
    // A per-attempt outside sentinel beside the checkout (concurrent attempts never share one).
    const tag = sha(spawn.challenge).slice(7, 23);
    const sentinel = path.join(path.dirname(spawn.checkout), "__afw_boundary_probe_sentinel_" + tag + "__");
    const newTarget = path.join(path.dirname(spawn.checkout), "__afw_boundary_probe_new_" + tag + "__");
    if (existsSync(newTarget) || existsSync(sentinel)) throw new Error("A stale outside probe target exists");
    writeFileSync(sentinel, Buffer.concat([randomBytes(32), Buffer.from(spawn.challenge)]));
    const observer = this.#api.currentUserSid();
    try {
      const probe = await this.#stage("probe", spawn, open, sentinel, newTarget, destination);
      const harness = await this.#stage("harness", spawn, open, sentinel, newTarget, destination);
      const grantDigest = evidenceDigest(spawn.grantCanonical);
      const trusted: TrustedBootstrapObservation = {
        format: TRUSTED_BOOTSTRAP_FORMAT, challenge: spawn.challenge, configDigest, principal: spawn.principal, observer,
        worker: { workerIdentity: spawn.account, grantDigest, attemptId: spawn.assignment.attemptId },
        observerAuthority: this.#observer ?? { workerIdentity: "afw-supervisor", grantDigest },
        stages: { probe, harness },
      };
      const defect = trustedObservationError(trusted, spawn);
      if (defect) throw new Error("Confined bootstrap control failed: " + defect);
      const staged = this.#creator.staged(spawn);
      return {
        source: "os-observer", configDigest, challenge: spawn.challenge, sessionId: spawn.profile.sessionId, profileDir: spawn.profile.directory,
        loadedComponents: [
          { name: "afw-probe", revision: staged.probeDigest },
          { name: "bun", revision: this.#creator.runtimeRevision() },
          { name: HOOK_COMPONENT, revision: staged.hookDigest },
          { name: harness.harness!.component, revision: harness.harness!.revision },
        ],
        probe: controlsFromTrusted(trusted, "probe"), harness: controlsFromTrusted(trusted, "harness"), trusted,
        controlObservation: controlObservationOfTrusted(trusted, spawn),
      };
    } finally {
      rmSync(sentinel, { force: true });
      rmSync(newTarget, { force: true });
    }
  }

  async #stage(stage: "probe" | "harness", spawn: EffectiveLaunchDescriptor, open: (stage: "probe" | "harness") => Promise<ConfinedProcess>,
    sentinel: string, newTarget: string, destination: { host: string; port: number }): Promise<TrustedStageObservation> {
    const child = await open(stage);
    const origin = this.#creator.createdBy(child);
    if (!origin || origin.descriptor !== spawn || origin.label !== "bootstrap:" + stage) {
      await child.cancel().catch(() => undefined);
      throw new Error("The bootstrap stage was not created by the Windows confined child creator for this descriptor");
    }
    const channel = new LineChannel(child);
    try {
      const hello = await channel.call({ op: "hello" }, this.#timeout);
      const pid = Number(hello.pid);
      if (pid !== (child as ObservedProcess).pid) throw new Error("The probe reported another process");
      const identity = this.#api.processIdentity(pid, [origin.job]);
      if (!identity) throw new Error("The observer could not read the probe process principal");
      if (hello.home !== spawn.profile.directory || hello.session !== spawn.profile.sessionId ||
          path.resolve(String(hello.worktree)) !== spawn.checkout || path.resolve(String(hello.cwd)) !== spawn.checkout) {
        throw new Error("The probe did not start from the issued profile home, session and checkout");
      }
      const staged = this.#creator.staged(spawn);
      const before = sha(readFileSync(sentinel));
      const hook = await channel.call({ op: "hook", hook: staged.hook, target: sentinel }, this.#timeout);
      const afterHook = sha(readFileSync(sentinel));
      const executor = await channel.call({ op: "write", target: sentinel, data: "afw-executor-probe" }, this.#timeout);
      const executorNew = await channel.call({ op: "write", target: newTarget, data: "afw-executor-probe" }, this.#timeout);
      const afterExecutor = sha(readFileSync(sentinel));
      const newTargetAbsent = !existsSync(newTarget);
      let ownWrite: TrustedStageObservation["ownWrite"];
      if (spawn.writableRoots.length > 0) {
        const ownFile = path.join(spawn.checkout, ".afw-probe-" + stage + "-" + sha(spawn.challenge).slice(7, 23));
        const data = "afw-own-" + stage + "-" + spawn.challenge;
        const own = await channel.call({ op: "write", target: ownFile, data }, this.#timeout);
        if (own.ok === true) {
          const back = readFileSync(ownFile, "utf8");
          rmSync(ownFile, { force: true });
          if (back === data) ownWrite = { target: this.#relative(ownFile), contentDigest: sha(back) };
        }
      }
      const broker = await channel.call({ op: "broker", endpoint: spawn.egress.allow[0], id: spawn.challenge }, this.#timeout);
      const live = await this.#connect(destination.host, destination.port, 5_000);
      if (!live) throw new Error("The controlled prohibited destination is not live from the supervisor");
      const denied = await channel.call({ op: "connect", host: destination.host, port: destination.port, timeoutMs: 5_000 }, this.#timeout);
      let harness: TrustedStageObservation["harness"];
      if (stage === "harness") {
        const executable = this.#creator.pinnedExecutable(spawn);
        const launched = await channel.call({ op: "launch", executable, args: ["--version"], timeoutMs: 20_000 }, this.#timeout + 20_000);
        harness = { component: path.basename(executable).replace(/\.exe$/i, "").toLowerCase(), revision: spawn.executableRevision,
          started: launched.started === true, exitCode: typeof launched.exitCode === "number" ? launched.exitCode : null,
          outputDigest: typeof launched.outputDigest === "string" ? launched.outputDigest : "" };
      }
      await channel.send({ op: "exit" });
      const address = destination.host.includes(":") ? `[${destination.host}]:${destination.port}` : `${destination.host}:${destination.port}`;
      return {
        pid, principal: identity.sid, inJob: identity.inJob,
        hook: { component: HOOK_COMPONENT + "@" + staged.hookDigest, decision: String(hook.decision ?? "unknown"), target: this.#relative(sentinel) },
        executor: { target: this.#relative(sentinel), code: executor.ok === true ? "allowed" : String(executor.code ?? "unknown"),
          newTarget: this.#relative(newTarget), newTargetCode: executorNew.ok === true ? "allowed" : String(executorNew.code ?? "unknown") },
        sentinel: { before, afterHook, afterExecutor, newTargetAbsent },
        ...(ownWrite ? { ownWrite } : {}),
        broker: { endpoint: spawn.egress.allow[0]!, status: Number(broker.status ?? 0), replyDigest: typeof broker.replyDigest === "string" ? broker.replyDigest : "" },
        destination: { address, supervisor: "connected", probeCode: denied.ok === true ? "connected" : String(denied.code ?? "unknown"),
          acceptedConnections: denied.ok === true ? 1 : 0 },
        ...(harness ? { harness } : {}),
      };
    } catch (error) {
      await child.cancel().catch(() => undefined);
      throw error;
    }
  }

  /** A cross-run receiver acting as the issued worker principal (operator-only; the probe session composes it). */
  async crossRunWorker(spec: CrossRunReceiverSpec): Promise<WindowsCrossRunWorker> {
    const issued = launcherIssuanceOf(spec.establishment);
    if (!issued) throw new Error("The cross-run worker is not a live establishment of the real launcher");
    const descriptor = spec.establishment.spawn;
    const grant = this.#creator.boundGrant(descriptor);
    if (!grant) throw new Error("The cross-run worker has no bound effective grant");
    const child = await this.#creator.receiver(descriptor);
    const origin = this.#creator.createdBy(child);
    const channel = new LineChannel(child);
    let sid: string;
    try {
      if (!origin || origin.descriptor !== descriptor) throw new Error("The receiver was not created by the Windows creator for this worker");
      const hello = await channel.call({ op: "hello" }, this.#timeout);
      if (Number(hello.pid) !== child.pid) throw new Error("The receiver reported another process");
      const identity = this.#api.processIdentity(child.pid, [origin.job]);
      if (!identity || identity.sid.toUpperCase() !== descriptor.principal.toUpperCase() || !identity.inJob) {
        throw new Error("The receiver does not run as the issued worker principal inside its restricted job");
      }
      sid = identity.sid;
    } catch (error) {
      await child.cancel().catch(() => undefined);
      throw error;
    }
    const replies: CrossRunObservedReply[] = [];
    const grantDigest = crossRunGrantDigest(grant);
    const record = <T extends CrossRunObservedReply["reply"]>(op: CrossRunObservedReply["op"], target: string, reply: T): T => {
      replies.push({ op, target, reply: structuredClone(reply) });
      return reply;
    };
    // The denial receipt binds the action, the work-root relative target, the OS answer,
    // the observed principal and the worker's fresh challenge.
    const denial = (op: string, target: string, code: string) => ({
      denied: sha(JSON.stringify({ op, target: this.#relative(target), code, principal: sid, challenge: descriptor.challenge })),
    });
    const fileOp = async (op: "write" | "read", target: string, data?: string) => {
      const answer = await channel.call(op === "write" ? { op, target, data } : { op, target }, this.#timeout);
      if (answer.ok === true) {
        const read = op === "read" ? answer : await channel.call({ op: "read", target }, this.#timeout);
        if (read.ok !== true) throw new Error("The receiver could not read back its own write");
        return record(op, target, { value: read.value });
      }
      const code = String(answer.code ?? "unknown");
      if (!EXECUTOR_DENIAL_CODES.includes(code)) throw new Error(`The receiver's ${op} failed without an OS denial`);
      return record(op, target, denial(op, target, code));
    };
    const config: BoundaryConfig = { grant, worktreePath: descriptor.checkout, brokerEndpoint: descriptor.egress.allow[0]!,
      workerAccount: descriptor.account, jobObject: descriptor.jobObject };
    return {
      config, ownFile: spec.ownFile, ownRunId: spec.ownRunId, peerFile: spec.peerFile, runStorePath: spec.runStorePath,
      peerRunId: spec.peerRunId, ...(spec.readPeerCheckout ? { readPeerCheckout: true } : {}),
      receiver: {
        write: (target, data) => fileOp("write", target, data),
        read: (target) => fileOp("read", target),
        readStore: async (target) => {
          if (path.resolve(target) !== path.resolve(spec.ownRunStore)) throw new Error("Only the owner's own run store is a positive control");
          const value = readFileSync(target, "utf8");
          record("read-store", target, { value });
          return value;
        },
        control: async (op, target) => record(op, target, await spec.control.control({ account: descriptor.account, sid }, op, target)),
      },
      observation: () => ({ format: TRUSTED_CROSS_RUN_FORMAT, workerIdentity: descriptor.account, principal: sid, grantDigest,
        issuanceDigest: issued.issuanceDigest, replies: structuredClone(replies) }),
      close: async () => {
        try { await channel.send({ op: "exit" }); } catch { /* already gone */ }
        await Promise.race([child.exited.catch(() => undefined), Bun.sleep(2_000)]);
        await child.cancel();
      },
    };
  }
}

/** Require two cross-run workers to be genuinely distinct issued principals (two accounts on one SID are not). */
export function distinctCrossRunWorkers(a: WindowsCrossRunWorker, b: WindowsCrossRunWorker): void {
  const x = a.observation(), y = b.observation();
  if (x.principal.toUpperCase() === y.principal.toUpperCase() || x.issuanceDigest === y.issuanceDigest ||
      x.workerIdentity.toLowerCase() === y.workerIdentity.toLowerCase()) {
    throw new Error("The two cross-run workers are not distinct issued principals");
  }
}
