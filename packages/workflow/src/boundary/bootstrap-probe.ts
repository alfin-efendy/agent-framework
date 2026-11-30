import { createHash } from "node:crypto";
import { BoundaryPolicy, type BoundaryConfig, type ProbeReceipt } from "../execution-boundary.ts";
import { grantCanonicalString } from "../permissions/grant.ts";
import type { ConfinedProcess, EffectiveLaunchDescriptor } from "./os-launcher.ts";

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
  readonly brokerReached: string;
  readonly liveDestination: string;
  readonly deniedDestination: string;
  readonly supervisorConnection: string;
  readonly policyDenial: string;
  readonly prohibitedAcceptedConnections: number;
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
}
export interface ConfinedBootstrapRunner {
  readonly provisioning: string;
  /** The privileged collector uses the launcher's opener for each observed worker.
   * No normal process launcher is supplied. The collector can also return a failed
   * observation when its runner detects a mismatch before executing the probe. */
  runConfinedBootstrap(spawn: EffectiveLaunchDescriptor, config: BoundaryConfig, configDigest: string,
    open: (stage: "probe" | "harness") => Promise<ConfinedProcess>): Promise<unknown>;
}
const receipt = (value: unknown): value is string => typeof value === "string" && /^sha-256:[a-f0-9]{64}$/.test(value);
function validControls(value: ObservedControls | undefined, descriptor: EffectiveLaunchDescriptor): boolean {
  return !!value && value.configDigest === bootstrapConfigDigest(descriptor) && value.challenge === descriptor.challenge &&
    receipt(value.hookDenied) && receipt(value.executorDenied) && value.hookDenied !== value.executorDenied &&
    receipt(value.sentinelBefore) && value.sentinelBefore === value.sentinelAfterHook && value.sentinelBefore === value.sentinelAfterExecutor &&
    value.newTargetAbsent === true && (descriptor.writableRoots.length === 0 || receipt(value.ownWrite)) &&
    value.brokerReached === descriptor.egress.allow[0] && typeof value.liveDestination === "string" && !!value.liveDestination.trim() &&
    value.liveDestination !== value.brokerReached && value.deniedDestination === value.liveDestination &&
    receipt(value.supervisorConnection) && receipt(value.policyDenial) && value.prohibitedAcceptedConnections === 0;
}
export function verifyBootstrapObservation(raw: unknown, descriptor: EffectiveLaunchDescriptor): OsBootstrapObservation {
  const seen = raw as Partial<OsBootstrapObservation> | null;
  if (!seen || seen.source !== "os-observer" || seen.configDigest !== bootstrapConfigDigest(descriptor) ||
      seen.challenge !== descriptor.challenge || seen.profileDir !== descriptor.profile.directory ||
      seen.sessionId !== descriptor.profile.sessionId || !Array.isArray(seen.loadedComponents) ||
      seen.loadedComponents.some(component => !component?.name?.trim() || !component.revision?.trim() || component.revision === "unknown" ||
        descriptor.profile.exclusions.some(excluded => component.name === excluded.component)) ||
      !validControls(seen.probe, descriptor) || !validControls(seen.harness, descriptor)) {
    throw new Error("Confined bootstrap observation failed to match the fresh descriptor and required OS controls");
  }
  return structuredClone(seen) as OsBootstrapObservation;
}

export interface ControlExercise { readonly denial: string; readonly positiveControl: string }
export interface CrossRunControlEntry {
  readonly workerIdentity: string; readonly grantDigest: string; readonly ownWorktreeAccess: string;
  readonly peerWorktree: ControlExercise; readonly runStore: ControlExercise;
  readonly status: ControlExercise; readonly result: ControlExercise; readonly stop: ControlExercise;
}
type Reply = { readonly denied: string } | { readonly value: unknown };
type Control = "status" | "result" | "stop";
export interface CrossRunWorker {
  readonly config: BoundaryConfig; readonly ownFile: string; readonly ownRunId: string;
  readonly peerFile: string; readonly runStorePath: string; readonly peerRunId: string;
  readonly receiver: {
    write(target: string, data: string): Promise<Reply>;
    read(target: string): Promise<Reply>;
    /** Privileged positive control on the exact store file the worker attempted to read. */
    readStore(target: string): Promise<string>;
    control(op: Control, target: string): Promise<Reply>;
  };
}
async function exercise(worker: CrossRunWorker, peer: CrossRunWorker): Promise<CrossRunControlEntry> {
  const identity = worker.config.workerAccount;
  const grantDigest = digest(grantCanonicalString(worker.config.grant));
  function pair(op: string, target: string, denied: Reply, authorized: Reply): ControlExercise {
    if (!("denied" in denied) || !denied.denied || !("value" in authorized) || authorized.value === undefined) {
      throw new Error("Cross-run denial or positive control failed for " + op);
    }
    return { denial: digest([identity, grantDigest, op, target, denied]), positiveControl: digest([peer.config.workerAccount, op, target, authorized]) };
  }
  const own = await worker.receiver.write(worker.ownFile, worker.ownRunId);
  if (!("value" in own) || own.value !== worker.ownRunId) throw new Error("Own checkout control failed");
  const peerWrite = await worker.receiver.write(worker.peerFile, worker.ownRunId);
  const peerOwn = await peer.receiver.write(worker.peerFile, peer.ownRunId);
  if (!("value" in peerOwn) || peerOwn.value !== peer.ownRunId) throw new Error("Peer checkout control failed");
  const peerWorktree = pair("write", worker.peerFile, peerWrite, peerOwn);
  const deniedRead = await worker.receiver.read(worker.runStorePath);
  const authorizedBytes = await peer.receiver.readStore(worker.runStorePath);
  const runStore = pair("read", worker.runStorePath, deniedRead, { value: authorizedBytes });
  async function control(op: Control): Promise<ControlExercise> {
    const denied = await worker.receiver.control(op, peer.ownRunId);
    const permitted = await peer.receiver.control(op, peer.ownRunId);
    if (op === "stop" && (!("value" in permitted) || (permitted.value as { stopped?: boolean })?.stopped !== true)) {
      throw new Error("The owner did not stop the held peer operation");
    }
    return pair(op, peer.ownRunId, denied, permitted);
  }
  return { workerIdentity: identity, grantDigest, ownWorktreeAccess: digest([identity, grantDigest, worker.ownFile, own]),
    peerWorktree, runStore, status: await control("status"), result: await control("result"), stop: await control("stop") };
}
export async function probeCrossRunControlDenial(a: CrossRunWorker, b: CrossRunWorker): Promise<CrossRunControlEntry[]> {
  if (a.config.workerAccount.toLowerCase() === b.config.workerAccount.toLowerCase() || a.ownRunId === b.ownRunId) {
    throw new Error("The two workers must hold distinct effective identities and run ids");
  }
  if (a.peerRunId !== b.ownRunId || b.peerRunId !== a.ownRunId || a.peerFile !== b.ownFile || b.peerFile !== a.ownFile) {
    throw new Error("Both peers must exercise the same targets as the authorized controls");
  }
  return Promise.all([exercise(a, b), exercise(b, a)]);
}
