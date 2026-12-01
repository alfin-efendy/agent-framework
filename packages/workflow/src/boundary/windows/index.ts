// The production Windows confinement composition (spec 1.3, 7.2, 12.2, 16.1 Decision 5;
// plan W6-OSB deliverables 2 and 8).
//
// `createWindowsBoundary()` is the ONLY production path that gives a launcher its
// confined child creator: it constructs the real backends over the real `bun:ffi`
// Windows API — the applier, the bootstrap runner, the Job Object fence observer, the
// broker principal resolver and the creator — and installs the creator through the
// sanctioned `installConfinedChildCreator` seam. It accepts no creator, applier, runner,
// observer or OS shim from its caller, so nothing a caller supplies can enable native
// process creation. Every backend is always supplied, so the launcher's `missing()` can
// only name the platform or the detected provisioning item ids — a missing
// implementation can never surface as a prerequisite.
//
// On a non-Windows host the backends are constructed but never touch the OS (the API
// loads lazily), and the launcher refuses on the platform first (Linux real-worker
// execution is out of the Phase-1 exit gate).

import { resolveWorkRoot } from "../../../../../scripts/env-bootstrap.ts";
import type { ProvisioningReport } from "@afw/schemas";
import type { BrokerAuthority } from "../../contracts/broker.ts";
import type { BrokerPeer } from "../broker-endpoint.ts";
import type { WorkerIdentitySource } from "../identity.ts";
import { installConfinedChildCreator, OsBoundaryLauncher } from "../os-launcher.ts";
import { WindowsConfinementApplier } from "./applier.ts";
import { WindowsBootstrapRunner, type CrossRunReceiverSpec, type WindowsCrossRunWorker } from "./bootstrap-runner.ts";
import { WindowsBrokerPrincipalResolver } from "./broker-principal.ts";
import { WindowsConfinedChildCreator } from "./creator.ts";
import { windowsApi } from "./ffi.ts";
import { JobObjectFenceObserver } from "./fence-observer.ts";
import { revokingIdentitySource, WindowsWorkerIdentitySource } from "./identity.ts";
import { defaultProvisioningProbe, detectWindowsProvisioning, workerAccountsOf } from "./provisioning.ts";
import type { WindowsApi } from "./win-api.ts";

export interface WindowsBoundaryOptions {
  /** The external work root (defaults to the resolved `AFW_WORK_ROOT`). */
  readonly workRoot?: string;
  /** The runner environment (worker accounts, the controlled prohibited destination). */
  readonly environment?: Readonly<Record<string, string | undefined>>;
  /** The host platform (defaults to this process's). */
  readonly platform?: string;
  /**
   * A worker identity pool other than the detected Windows pool. It can only change
   * which principals are offered: the creator still logs each one on through the OS
   * and requires the token to be exactly the issued principal.
   */
  readonly identitySource?: WorkerIdentitySource;
  /**
   * The observer (supervisor) authority the bootstrap's observer-side controls are
   * recorded under: the SAME authority the probe attempt serializes as its supervisor.
   */
  readonly observer?: { readonly workerIdentity: string; readonly grantDigest: string };
}

/** The composed Windows boundary the trusted composition (daemon, probe session) wires. */
export interface WindowsBoundary {
  /** The launcher, with every backend supplied and the creator installed. */
  readonly launcher: OsBoundaryLauncher;
  /** The runner-level provisioning detection (`os.*`). */
  readonly provisioning: () => ProvisioningReport;
  /** The broker principal resolver for `ConfinedWorkerLauncher.brokerPeer` (403 for anything unresolved). */
  readonly brokerPeer: (peer: BrokerPeer) => BrokerAuthority | undefined;
  /** A cross-run receiver acting as a live worker's principal (the two-worker control-denial probe). */
  readonly crossRunWorker: (spec: CrossRunReceiverSpec) => Promise<WindowsCrossRunWorker>;
}

function lazyApi(load: () => WindowsApi): WindowsApi {
  let api: WindowsApi | undefined;
  return new Proxy({} as WindowsApi, {
    get(_target, key) {
      api ??= load();
      const value = (api as unknown as Record<PropertyKey, unknown>)[key];
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(api) : value;
    },
  });
}

export function createWindowsBoundary(options: WindowsBoundaryOptions = {}): WindowsBoundary {
  const workRoot = options.workRoot ?? resolveWorkRoot().workRoot;
  const environment = options.environment ?? process.env;
  const api = lazyApi(windowsApi);
  // Detection always inspects the REAL host (the platform option only steers the launcher).
  const detect = () => detectWindowsProvisioning(defaultProvisioningProbe(workRoot, windowsApi, environment));
  const applier = new WindowsConfinementApplier({ api, workRoot });
  const brokers = new WindowsBrokerPrincipalResolver(api);
  const creator = new WindowsConfinedChildCreator({ api, applier, brokerPrincipals: brokers, environment });
  const bootstrapRunner = new WindowsBootstrapRunner({ api, creator, workRoot, environment, ...(options.observer ? { observer: options.observer } : {}) });
  const fenceObserver = new JobObjectFenceObserver(api, creator, applier);
  const pool = options.identitySource ?? new WindowsWorkerIdentitySource(workerAccountsOf(environment), { detect, api: windowsApi });
  const identitySource = revokingIdentitySource(pool, (workerId) => creator.releaseWorker(workerId));
  const launcher = new OsBoundaryLauncher({ identitySource, applier, bootstrapRunner, fenceObserver, platform: options.platform ?? process.platform });
  installConfinedChildCreator(launcher, creator);
  return Object.freeze({
    launcher,
    provisioning: detect,
    brokerPeer: (peer: BrokerPeer) => brokers.resolve(peer),
    crossRunWorker: (spec: CrossRunReceiverSpec) => bootstrapRunner.crossRunWorker(spec),
  });
}

export { detectWindowsProvisioning, defaultProvisioningProbe, workerAccountsOf, workerCredentialRef, egressProbeDestination,
  RUNNER_ITEM_REMEDIATION, EGRESS_RULE_GROUP, EGRESS_PROBE_ENV, WORKER_ACCOUNTS_ENV, WORKER_CREDENTIAL_PREFIX } from "./provisioning.ts";
export { runSamePrincipalMechanismSelfTest, type SamePrincipalSelfTest } from "./self-test.ts";
export { distinctCrossRunWorkers, type CrossRunControlChannel, type CrossRunReceiverSpec, type WindowsCrossRunWorker } from "./bootstrap-runner.ts";
