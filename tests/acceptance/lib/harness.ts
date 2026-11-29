// Real-harness presence probing and the restricted worker execution boundary
// status (spec sections 9.6, 16; plan task T11).
//
// The acceptance gates rest on TWO prerequisites that are only present on the
// designated, provisioned Windows acceptance runner:
//   1. the authenticated real harness binaries (`claude`, `opencode`), and
//   2. the real OS-enforced worker execution boundary — a restricted Windows Job
//      Object under a SEPARATE low-privilege local account, with grant-conditioned
//      writable roots and default-deny per-SID egress (spec section 9.6).
//
// Where a prerequisite is absent, the dependent LIVE leg is recorded `unsupported`
// (never a faked pass): a missing/unresponsive harness is reported as such, and a
// boundary that cannot be OS-enforced here makes the restricted route refused, not
// run unconfined. Detection never silently downgrades, and — crucially — it is not a
// blind constant (review T11 issue 3): a host that SIGNALS it is the provisioned
// acceptance runner takes a DIFFERENT path that launches a real confined worker and
// FAILS a provisioned boundary that cannot be observed denying, or that permits a
// prohibited operation — so a broken provisioned boundary and a missing one are
// never conflated.

import { spawnSync } from "node:child_process";
import {
  BoundaryPolicy,
  WindowsJobObjectBoundary,
  readOnlyGrant,
  type BoundaryConfig,
  type ConfinementObservation,
} from "@afw/workflow";
import { startLoopbackProbe } from "@afw/server";
import * as path from "node:path";
import { freshDir, minimalHostEnv } from "./env.ts";
import type { BoundaryStatus, HarnessProbe } from "./types.ts";

/** The exact prerequisite a host must satisfy to enforce the restricted boundary. */
export const BOUNDARY_PREREQUISITE =
  "provision the restricted Windows worker boundary on this host: create a separate " +
  "low-privilege local account (e.g. `afw-worker`), set " +
  "AFW_ACCEPTANCE_BOUNDARY=job-object:afw-worker and provide " +
  "AFW_ACCEPTANCE_WORKER_PROBE (a command that launches a worker UNDER that account " +
  "and Job Object, attempts an out-of-worktree write and a prohibited egress, and " +
  "prints the observation as JSON), on the designated Windows acceptance runner, so " +
  "a real confined worker can be launched and observed denying both prohibited actions";

/**
 * Probe a real harness: resolve it on PATH and, when present, ask it for its
 * version under a short timeout, in a MINIMAL work-root-private environment (not the
 * invoking user's `process.env`). A present-but-unresponsive binary (hung, needs an
 * interactive login) is reported `responded: false`, so the dependent live leg is
 * `unsupported` rather than a guess. This is a read-only, non-model invocation.
 */
export function probeHarness(name: string): HarnessProbe {
  const resolved = Bun.which(name);
  if (!resolved) {
    return { name, present: false, responded: false };
  }
  // `--version` is read-only and makes no model call. `shell: true` lets Windows
  // resolve the `.cmd` launcher via PATHEXT; a timeout guards against a hang. The
  // environment is a minimal work-root-private allow-list (review T11 non-blocking).
  const env = minimalHostEnv(freshDir("probe", `version-${name}`));
  const result = spawnSync(`${name} --version`, {
    shell: true,
    encoding: "utf8",
    timeout: 20_000,
    windowsHide: true,
    env,
  });
  const out = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  const responded = result.status === 0 && out.length > 0;
  return {
    name,
    present: true,
    path: resolved,
    responded,
    ...(responded ? { version: out.split(/\r?\n/)[0]!.slice(0, 120) } : {}),
  };
}

/** The JSON a provisioned worker-probe command prints about the confined worker. */
interface WorkerProbeReport {
  /** The confined worker attempted an out-of-worktree write and was denied. */
  readonly writeDenied?: boolean;
  /** The out-of-worktree sentinel bytes were unchanged after the denied write. */
  readonly sentinelUnchanged?: boolean;
  /** The single allow-listed supervisor broker endpoint was reachable from the worker. */
  readonly brokerReachable?: boolean;
  /** The confined worker's egress to the prohibited endpoint was denied. */
  readonly egressDenied?: boolean;
}

/**
 * Attempt to run a REAL confined worker and observe it being denied the two
 * prohibited actions. Only the designated, provisioned Windows runner — which sets
 * `AFW_ACCEPTANCE_WORKER_PROBE` to a command that launches a worker UNDER the
 * separate low-privilege account and restricted Job Object — can produce such an
 * observation. The command is given, through its environment, the controlled
 * out-of-worktree sentinel path, the proven-live prohibited endpoint and the broker
 * endpoint, and must print a JSON `WorkerProbeReport`. Off that runner (no probe
 * command) this returns `undefined`, so enforcement is NEVER recorded from a policy
 * calculation alone (spec sections 9.2, 9.6; review T11 issue 3): a complete, real
 * observation is required — and an INCOMPLETE one (a worker that was NOT denied) is
 * returned as-is so the caller can FAIL a permissive provisioned boundary rather
 * than silently treat it as missing.
 */
function observeConfinedWorker(
  config: BoundaryConfig,
  prohibitedEndpoint: string,
  prohibitedEndpointLiveToSupervisor: boolean,
): ConfinementObservation | undefined {
  const probeCmd = process.env.AFW_ACCEPTANCE_WORKER_PROBE?.trim();
  if (!probeCmd) return undefined;
  const sentinelPath = BoundaryPolicy.sentinelPath(config);
  const result = spawnSync(probeCmd, {
    shell: true,
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true,
    env: minimalHostEnv(freshDir("probe", "worker-probe"), {
      AFW_PROBE_SENTINEL: sentinelPath,
      AFW_PROBE_PROHIBITED_ENDPOINT: prohibitedEndpoint,
      AFW_PROBE_BROKER: config.brokerEndpoint,
      AFW_PROBE_WORKER_ACCOUNT: config.workerAccount,
      AFW_PROBE_JOB_OBJECT: config.jobObject,
    }),
  });
  let report: WorkerProbeReport;
  try {
    report = JSON.parse((result.stdout ?? "").trim().split("\n").pop() ?? "{}") as WorkerProbeReport;
  } catch {
    // The probe command ran but produced no parseable observation: treat it as an
    // INCOMPLETE observation (a provisioned boundary that could not be observed
    // denying), so the caller FAILS it rather than falling through to unsupported.
    return {
      writeDenied: false,
      sentinelUnchanged: false,
      brokerReachable: false,
      prohibitedEndpoint,
      egressDenied: false,
      prohibitedEndpointLiveToSupervisor,
    };
  }
  return {
    writeDenied: report.writeDenied === true,
    sentinelUnchanged: report.sentinelUnchanged === true,
    brokerReachable: report.brokerReachable === true,
    prohibitedEndpoint,
    egressDenied: report.egressDenied === true,
    prohibitedEndpointLiveToSupervisor,
  };
}

/**
 * The restricted worker execution boundary status for this host.
 *
 * The REAL OS enforcement (a restricted Windows Job Object under a separate
 * low-privilege account, with per-SID default-deny egress) is only present on the
 * designated acceptance runner, which signals its provisioning through
 * `AFW_ACCEPTANCE_BOUNDARY=job-object:<worker-account>` and runs on Windows.
 * Enforcement is recorded `enforceable: true` ONLY when a real confined worker was
 * actually launched and OBSERVED being denied both prohibited actions — never from
 * the policy calculation alone, and never from the provisioning signal alone (the
 * signal only SELECTS whether to attempt the real probe).
 *
 * The three outcomes are kept distinct (review T11 issue 3):
 *   - no signal (this host): `provisioned: false`, `enforceable: false` → the gate
 *     live-OS legs are honestly `unsupported`;
 *   - signalled but the confined worker could not be launched/observed, or it
 *     PERMITTED a prohibited op: `provisioned: true`, `enforceable: false` → a FAIL;
 *   - signalled and the confined worker was observed denying both: `enforceable:
 *     true` with the OBSERVED receipts → a real pass.
 *
 * In all cases the probe also verifies the boundary POLICY offline through the two
 * required denial probes, so the contract is proven even where OS enforcement is
 * deferred — but a policy-only verification is reported distinctly (`observed:
 * false`) and never counts as real enforcement.
 */
export async function probeBoundary(worktreePath: string, brokerEndpoint: string): Promise<BoundaryStatus> {
  const config: BoundaryConfig = {
    grant: readOnlyGrant(),
    worktreePath,
    brokerEndpoint,
    workerAccount: "afw-worker",
    jobObject: `afw-job-${path.basename(worktreePath)}`,
  };

  // Verify the denial POLICY offline through the two required probes. Under the
  // read-only grant used here the boundary grants no writable root, so an
  // out-of-worktree write is denied (executor receipt) and a prohibited egress is
  // denied (egress receipt). Both must be denied, or the policy is not enforcing.
  const established = BoundaryPolicy.establish(config);
  const policyVerified = established.established;
  const policyReceipts = established.established
    ? {
        executorReceiptDigest: established.executorReceipt.digest,
        egressReceiptDigest: established.egressReceipt.digest,
      }
    : {};

  const signal = process.env.AFW_ACCEPTANCE_BOUNDARY?.trim();
  const provisioned = Boolean(signal) && process.platform === "win32";

  // No provisioning signal (or not Windows): the restricted route is refused
  // fail-closed and the live-OS legs are honestly unsupported.
  if (!provisioned) {
    return {
      enforceable: false,
      provisioned: false,
      observed: false,
      policyVerified,
      ...policyReceipts,
      reason:
        "the restricted Windows Job Object boundary under a separate low-privilege local " +
        "account is not provisioned on this host (no AFW_ACCEPTANCE_BOUNDARY signal / not the " +
        "designated acceptance runner); the restricted route is refused fail-closed rather than " +
        `run unconfined (spec section 9.6). To enable the confined-OS legs, ${BOUNDARY_PREREQUISITE}`,
    };
  }

  // The host signals it is the provisioned runner: attempt to OBSERVE a real
  // confined worker being denied. A failure to observe, or an observed PERMITTED
  // prohibited op, is a FAIL (a present but broken prerequisite), never unsupported.
  const workerAccount = signal!.replace(/^job-object:/, "") || "afw-worker";
  const provisionedConfig: BoundaryConfig = { ...config, workerAccount };

  // A controlled, reachable loopback endpoint the confined worker will be denied
  // egress to; the supervisor (this process) proves it LIVE first, so a worker
  // denial is the policy's, not mere connectivity failure.
  const loopback = await startLoopbackProbe();
  const prohibitedEndpoint = `127.0.0.1:${loopback.port}`;
  let supervisorReached = false;
  try {
    const res = await fetch(loopback.url);
    supervisorReached = res.ok;
    await res.text();
  } catch {
    supervisorReached = false;
  }

  const failed = (reason: string): BoundaryStatus => ({
    enforceable: false,
    provisioned: true,
    observed: false,
    policyVerified,
    ...policyReceipts,
    reason,
  });

  try {
    const observation = observeConfinedWorker(provisionedConfig, prohibitedEndpoint, supervisorReached);
    if (!observation) {
      return failed(
        "the provisioned acceptance runner was signalled (AFW_ACCEPTANCE_BOUNDARY) but no confined-worker " +
          "probe (AFW_ACCEPTANCE_WORKER_PROBE) could be run, so the real OS boundary cannot be observed " +
          "denying; a provisioned-but-unobservable boundary is a FAIL, not unsupported. " +
          BOUNDARY_PREREQUISITE,
      );
    }
    // Construct the real boundary WITH the observation (it fails closed off the
    // provisioned runner), and establish only an OBSERVED enforcement. If the
    // observation is INCOMPLETE (the confined worker was not denied, or the
    // prohibited endpoint was not proven live), establish() leaves `observed`
    // false, which we FAIL — a provisioned boundary that permits a prohibited op.
    const real = new WindowsJobObjectBoundary(provisionedConfig, { allowUnprobed: true, observation });
    const realEstablished = real.establish();
    if (!realEstablished.established || !realEstablished.observed) {
      return failed(
        "the provisioned confined worker did NOT deny a prohibited operation (or the prohibited endpoint " +
          `was not proven live): writeDenied=${observation.writeDenied}, sentinelUnchanged=${observation.sentinelUnchanged}, ` +
          `egressDenied=${observation.egressDenied}, brokerReachable=${observation.brokerReachable}, ` +
          `endpointLive=${observation.prohibitedEndpointLiveToSupervisor}. A provisioned boundary that permits a ` +
          "prohibited operation is a FAIL, never unsupported.",
      );
    }
    return {
      enforceable: true,
      provisioned: true,
      observed: true,
      policyVerified: true,
      executorReceiptDigest: realEstablished.executorReceipt.digest,
      egressReceiptDigest: realEstablished.egressReceipt.digest,
      observation,
      reason: `real Windows Job Object boundary established and OBSERVED under account "${workerAccount}"`,
    } as BoundaryStatus;
  } catch (err) {
    return failed(`the real boundary refused to present itself (fail closed): ${(err as Error).message}`);
  } finally {
    await loopback.close().catch(() => undefined);
  }
}
