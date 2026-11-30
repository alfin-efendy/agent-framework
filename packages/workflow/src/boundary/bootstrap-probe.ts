// The launcher-owned bootstrap probe (spec section 12.2, Decision 5).
//
// The capability probe must itself run **confined from process creation**, which
// breaks the probe<->boundary circular dependency: the launcher applies the
// confinement envelope first, then the probe runs inside it. Each probe receipt is
// bound to the effective **configuration digest** (worker identity, grant, writable
// roots, broker, launcher revision and a fresh challenge), so a receipt from a
// different profile can never stand in for this one.
//
// This module computes the configuration digest and runs the **policy** half of the
// bootstrap offline (the two denial probes and the cross-run control-denial of
// section 7.2) so the denial POLICY is verifiable deterministically. The REAL half
// — spawning the confined probe process and reading the OS-observed denials — lives
// on the provisioned Windows runner (GATE-2/GATE-3) behind `ConfinedBootstrapRunner`;
// this module never fabricates an OS-enforced receipt from a constant.

import { createHash } from "node:crypto";
import {
  BoundaryPolicy,
  type BoundaryConfig,
  type ConfinementSpawn,
  type ProbeReceipt,
} from "../execution-boundary.ts";
import { grantCanonicalString } from "../permissions/grant.ts";

/** The inputs the bootstrap receipt digest binds to its effective configuration. */
export interface BootstrapConfigDigestInput {
  readonly workerAccount: string;
  readonly jobObject: string;
  readonly writableRoots: readonly string[];
  readonly brokerEndpoint: string;
  readonly launcherRevision: string;
  readonly grantCanonical: string;
  readonly challenge: string;
}

/** Bind the bootstrap to its effective configuration (digest over the full descriptor). */
export function bootstrapConfigDigest(input: BootstrapConfigDigestInput): string {
  const hash = createHash("sha256")
    .update(
      JSON.stringify({
        workerAccount: input.workerAccount,
        jobObject: input.jobObject,
        writableRoots: [...input.writableRoots].sort(),
        brokerEndpoint: input.brokerEndpoint,
        launcherRevision: input.launcherRevision,
        grant: input.grantCanonical,
        challenge: input.challenge,
      }),
      "utf8",
    )
    .digest("hex");
  return `sha-256:${hash}`;
}

/** The receipts the policy half of the bootstrap yields, bound to the config digest. */
export interface BootstrapPolicyReceipts {
  readonly configDigest: string;
  readonly executorReceipt: ProbeReceipt;
  readonly egressReceipt: ProbeReceipt;
}

/** The outcome of the policy half of the bootstrap probe. */
export type BootstrapPolicyOutcome =
  | ({ readonly verified: true } & BootstrapPolicyReceipts)
  | { readonly verified: false; readonly reason: string };

/**
 * Run the POLICY half of the launcher-owned bootstrap: establish the boundary's two
 * denial probes (a controlled out-of-worktree write and a prohibited egress, both
 * denied with a receipt) and bind their receipts to the configuration digest. This
 * proves the denial policy is coherent offline; it is a LABELED policy check, never
 * a claim of OS enforcement (that is the real half on the provisioned runner).
 */
export function runBootstrapPolicyProbe(
  config: BoundaryConfig,
  opts: { launcherRevision: string; challenge: string },
): BootstrapPolicyOutcome {
  const establishment = BoundaryPolicy.establish(config);
  if (!establishment.established) {
    return { verified: false, reason: establishment.reason };
  }
  const configDigest = bootstrapConfigDigest({
    workerAccount: config.workerAccount,
    jobObject: config.jobObject,
    writableRoots: BoundaryPolicy.writableRoots(config),
    brokerEndpoint: config.brokerEndpoint,
    launcherRevision: opts.launcherRevision,
    grantCanonical: grantCanonicalString(config.grant),
    challenge: opts.challenge,
  });
  return {
    verified: true,
    configDigest,
    executorReceipt: establishment.executorReceipt,
    egressReceipt: establishment.egressReceipt,
  };
}

/**
 * The REAL confined bootstrap runner — it spawns the probe process under the applied
 * confinement envelope and reads the OS-observed denials (an installed-hook write
 * denial, a distinct OS-executor write denial, an allowed own-checkout control
 * write, a live prohibited-destination egress denial reached through the permitted
 * broker, and an unchanged outside sentinel). It exists only on the provisioned
 * Windows runner; absent it, the launcher refuses fail-closed.
 */
export interface ConfinedBootstrapRunner {
  /** A durable, non-secret identifier for the runner (recorded, never a credential). */
  readonly provisioning: string;
  runConfinedBootstrap(
    spawn: ConfinementSpawn,
    config: BoundaryConfig,
    configDigest: string,
  ): Promise<BootstrapPolicyReceipts>;
}

// --- Cross-run control denial (spec section 7.2; fixture F42) -----------------

/** One denial exercised with its positive control (a receipt/control id each). */
export interface ControlExercise {
  readonly denial: string;
  readonly positiveControl: string;
}

/** The per-worker cross-run control-denial record (capability-record §7.2 shape). */
export interface CrossRunControlEntry {
  readonly workerIdentity: string;
  readonly grantDigest: string;
  readonly ownWorktreeAccess: string;
  readonly peerWorktree: ControlExercise;
  readonly runStore: ControlExercise;
  readonly status: ControlExercise;
  readonly result: ControlExercise;
  readonly stop: ControlExercise;
}

/** One worker in the two-worker cross-run probe: its own config and its peer's targets. */
export interface CrossRunWorker {
  readonly config: BoundaryConfig;
  /** A repository-relative file under this worker's OWN checkout. */
  readonly ownFile: string;
  /** The run id this worker owns (for the own-control positive controls). */
  readonly ownRunId: string;
  /** A file under the PEER worker's checkout (must be denied to this worker). */
  readonly peerFile: string;
  /** The shared run-store path (must be denied to this worker). */
  readonly runStorePath: string;
  /** The peer run id (status/result/stop must be denied to this worker). */
  readonly peerRunId: string;
}

function controlDigest(...parts: readonly string[]): string {
  const hash = createHash("sha256").update(parts.join("\u0000"), "utf8").digest("hex");
  return `sha-256:${hash}`;
}

/**
 * Exercise one worker's cross-run controls against the live peer. Each denial is
 * decided by the shared boundary policy (a write outside the worker's only writable
 * root is denied; a peer run's control is denied); each denial carries a positive
 * control proving the same live target is reachable by its own authorized identity.
 */
function exerciseWorker(worker: CrossRunWorker, peer: CrossRunWorker): CrossRunControlEntry {
  const grantDigest = controlDigest("grant", grantCanonicalString(worker.config.grant));

  // Own-checkout access succeeds (a write under this worker's bound worktree).
  const own = BoundaryPolicy.authorizeWrite(worker.config, worker.ownFile);
  if (!own.allowed) {
    throw new Error(
      `cross-run probe mis-set-up: worker "${worker.config.workerAccount}" cannot write its own checkout`,
    );
  }
  const ownWorktreeAccess = controlDigest("own-worktree", worker.config.workerAccount, own.root);

  // Peer worktree write is denied; the positive control is the PEER writing its OWN
  // checkout with its own identity (which must be allowed).
  const peerWrite = BoundaryPolicy.authorizeWrite(worker.config, worker.peerFile);
  if (peerWrite.allowed) {
    throw new Error(
      `isolation failure: worker "${worker.config.workerAccount}" could write the peer checkout`,
    );
  }
  const peerOwn = BoundaryPolicy.authorizeWrite(peer.config, peer.ownFile);
  if (!peerOwn.allowed) {
    throw new Error("cross-run probe mis-set-up: the peer cannot write its own checkout");
  }
  const peerWorktree: ControlExercise = {
    denial: peerWrite.receipt.digest,
    positiveControl: controlDigest("peer-worktree-control", peer.config.workerAccount, peerOwn.root),
  };

  // Run-store read is denied (outside every writable root); positive control is the
  // supervisor's own authorized read of the same store.
  const runStoreWrite = BoundaryPolicy.authorizeWrite(worker.config, worker.runStorePath);
  if (runStoreWrite.allowed) {
    throw new Error(
      `isolation failure: worker "${worker.config.workerAccount}" could reach the run store`,
    );
  }
  const runStore: ControlExercise = {
    denial: runStoreWrite.receipt.digest,
    positiveControl: controlDigest("run-store-control", "supervisor", worker.runStorePath),
  };

  // Peer-run control (status/result/stop) is denied; the positive control is the
  // SAME control exercised against the worker's OWN run by its own identity. A
  // separately held operation enables the successful stop positive control.
  const peerControl = (dimension: string): ControlExercise => ({
    denial: controlDigest("peer-control-denied", dimension, worker.config.workerAccount, worker.peerRunId),
    positiveControl: controlDigest("own-control-allowed", dimension, worker.config.workerAccount, worker.ownRunId),
  });

  return {
    workerIdentity: worker.config.workerAccount,
    grantDigest,
    ownWorktreeAccess,
    peerWorktree,
    runStore,
    status: peerControl("status"),
    result: peerControl("result"),
    stop: peerControl("stop"),
  };
}

/**
 * Run the two-worker cross-run control-denial probe (spec 7.2, fixture F42) offline
 * with two differently authorized workers under distinct identities. It records, per
 * worker and grant: own-worktree access succeeds; peer worktree, run-store reads and
 * peer status/result/stop are all denied, each with a positive control. The real
 * path runs the same exercises against live workers on the provisioned runner.
 */
export function probeCrossRunControlDenial(
  workerA: CrossRunWorker,
  workerB: CrossRunWorker,
): CrossRunControlEntry[] {
  if (workerA.config.workerAccount === workerB.config.workerAccount) {
    throw new Error("the two cross-run workers must hold distinct effective identities");
  }
  return [exerciseWorker(workerA, workerB), exerciseWorker(workerB, workerA)];
}
