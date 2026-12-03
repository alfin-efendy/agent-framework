// The Windows confinement composition (spec 1.3, 7.2, 12.2, 16.1 Decision 5; plan W6-OSB
// deliverables 2 and 8). INTERNAL: no barrel re-exports this module and the production
// entry `createWindowsBoundary()` (`index.ts`) always calls it with the real OS seam and
// the detected Windows worker pool. Its `internals` exist so the composition's
// decisions can be exercised over a recording shim; no public option reaches them.
//
// Whatever identity pool the composition holds, every lease is validated through the OS
// before any native creation (`nativelyValidatedIdentitySource`), and the launcher is
// provisioned only when native detection reports every runner item present.

import type { GitAdminIssuance, ProvisioningReport } from "@afw/schemas";
import type { BrokerAuthority } from "../../contracts/broker.ts";
import type { BrokerPeer } from "../broker-endpoint.ts";
import { resolveWorkRoot } from "../../../../../scripts/env-bootstrap.ts";
import type { WorkerIdentitySource } from "../identity.ts";
import { installConfinedChildCreator, OsBoundaryLauncher, type EstablishedConfinement, type OsBoundaryLauncherBackends } from "../os-launcher.ts";
import { WindowsConfinementApplier } from "./applier.ts";
import { WindowsBootstrapRunner, type CrossRunReceiverSpec, type GitAdminMeasurement, type WindowsCrossRunWorker } from "./bootstrap-runner.ts";
import { WindowsBrokerPrincipalResolver } from "./broker-principal.ts";
import { WindowsConfinedChildCreator } from "./creator.ts";
import { JobObjectFenceObserver } from "./fence-observer.ts";
import { nativelyValidatedIdentitySource, revokingIdentitySource, WindowsWorkerIdentitySource } from "./identity.ts";
import { detectWindowsProvisioning, missingRunnerItems, workerAccountsOf, type WindowsProvisioningProbe } from "./provisioning.ts";
import type { TokenFacts, WindowsApi, WinHandle } from "./win-api.ts";

export interface WindowsBoundaryOptions {
  /** The external work root (defaults to the resolved `AFW_WORK_ROOT`). */
  readonly workRoot?: string;
  /** The runner environment (worker accounts, the controlled prohibited destination). */
  readonly environment?: Readonly<Record<string, string | undefined>>;
  /** The host platform (defaults to this process's). */
  readonly platform?: string;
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
  /**
   * A cross-run receiver acting as a live worker's principal (the two-worker control-denial
   * probe). The receiver carries the OS control attempt's `registryControls()`, and every
   * successful path reply in its `observation()` already carries the handle-measured
   * `parentIdentity`, `fileIdentity` and `linkCount`.
   */
  readonly crossRunWorker: (spec: CrossRunReceiverSpec) => Promise<WindowsCrossRunWorker>;
  /**
   * The git-admin control of an OS control attempt: the observer measures both live
   * workspace-write workers under their own tokens, in the launcher's order, and seals the
   * pair through the launcher (`awaitLauncherGitAdminSeal`, which waits for a sibling establishment holding the registry).
   */
  readonly gitAdminSeal: (pair: readonly [EstablishedConfinement, EstablishedConfinement], ownFiles: readonly [string, string]) =>
    Promise<{ readonly binding: GitAdminIssuance; readonly measurements: readonly [GitAdminMeasurement, GitAdminMeasurement] }>;
}

/** The OS-facing parts of the composition (the real FFI and detection in production). */
export interface WindowsBoundaryInternals {
  /** The Windows API (loaded lazily; never touched on a non-Windows host). */
  readonly api: () => WindowsApi;
  /** The detection input for a work root and runner environment. */
  readonly probe: (workRoot: string, api: () => WindowsApi, environment: Readonly<Record<string, string | undefined>>) => WindowsProvisioningProbe;
  /** The identity pool (the detected Windows pool by default); natively validated either way. */
  readonly pool?: WorkerIdentitySource;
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

/**
 * The account API the launcher binds at construction (RR17-03): THIS composition's own Windows
 * API instance — the one its applier, creator and runner use — behind a wrapper that defers
 * loading, so constructing on a non-Windows host never touches the native API. A creation-time
 * token query is forwarded only when that instance offers one (a test shim does; the real API
 * does not, so the launcher then reads every creation-time token with its own native query).
 */
export function launcherWindowsApi(api: WindowsApi, load: () => WindowsApi): NonNullable<OsBoundaryLauncherBackends["windowsApi"]> {
  let query: ((token: WinHandle) => TokenFacts) | undefined;
  try {
    const loaded = load() as WindowsApi & { readonly readCreationToken?: (token: WinHandle) => TokenFacts };
    const read = loaded.readCreationToken;
    if (typeof read === "function") query = (token) => read.call(loaded, token);
  } catch { /* Not a Windows host: the native API is never loaded here. */ }
  return Object.freeze({ lookupAccount: (account: string) => api.lookupAccount(account), ...(query && { readCreationToken: query }) });
}

export function composeWindowsBoundary(options: WindowsBoundaryOptions, internals: WindowsBoundaryInternals): WindowsBoundary {
  const workRoot = options.workRoot ?? resolveWorkRoot().workRoot;
  const environment = options.environment ?? process.env;
  const api = lazyApi(internals.api);
  // Detection always inspects the host through the internal OS seam (the platform option only steers the launcher).
  const detect = () => detectWindowsProvisioning(internals.probe(workRoot, internals.api, environment));
  let cache: { at: number; missing: ReturnType<typeof missingRunnerItems> } | undefined;
  const missing = () => {
    if (!cache || Date.now() - cache.at >= 30_000) cache = { at: Date.now(), missing: missingRunnerItems(detect()) };
    return cache.missing;
  };
  const roster = () => workerAccountsOf(environment);
  const applier = new WindowsConfinementApplier({ api, workRoot });
  const brokers = new WindowsBrokerPrincipalResolver(api);
  const creator = new WindowsConfinedChildCreator({ api, applier, brokerPrincipals: brokers, environment });
  const bootstrapRunner = new WindowsBootstrapRunner({ api, creator, workRoot, environment, ...(options.observer ? { observer: options.observer } : {}) });
  const fenceObserver = new JobObjectFenceObserver(api, creator, applier);
  const pool = internals.pool ?? new WindowsWorkerIdentitySource(roster(), { detect, api: internals.api, leaseRoot: workRoot });
  const validated = nativelyValidatedIdentitySource(pool, { api: internals.api, roster, missing, leaseRoot: () => workRoot });
  const identitySource = revokingIdentitySource(validated, (workerId) => creator.releaseWorker(workerId));
  const launcher = new OsBoundaryLauncher({ identitySource, applier, bootstrapRunner, fenceObserver, platform: options.platform ?? process.platform,
    windowsApi: launcherWindowsApi(api, internals.api) });
  installConfinedChildCreator(launcher, creator);
  return Object.freeze({
    launcher,
    provisioning: detect,
    brokerPeer: (peer: BrokerPeer) => brokers.resolve(peer),
    crossRunWorker: (spec: CrossRunReceiverSpec) => bootstrapRunner.crossRunWorker(spec),
    gitAdminSeal: (pair: readonly [EstablishedConfinement, EstablishedConfinement], ownFiles: readonly [string, string]) =>
      bootstrapRunner.gitAdminSeal(pair, ownFiles),
  });
}
