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
import { installConfinedChildCreator, OsBoundaryLauncher, type EffectiveLaunchDescriptor, type EstablishedConfinement, type OsBoundaryLauncherBackends } from "../os-launcher.ts";
import { WindowsConfinementApplier } from "./applier.ts";
import { WindowsBootstrapRunner, type CrossRunReceiverSpec, type GitAdminMeasurement, type WindowsCrossRunWorker, type WindowsHarnessTurnOptions } from "./bootstrap-runner.ts";
import { WindowsBrokerPrincipalResolver } from "./broker-principal.ts";
import { WindowsConfinedChildCreator } from "./creator.ts";
import { JobObjectFenceObserver } from "./fence-observer.ts";
import { cleanupGatedIdentitySource, nativelyValidatedIdentitySource, WindowsWorkerIdentitySource } from "./identity.ts";
import { detectWindowsProvisioning, missingRunnerItems, workerAccountsOf, type WindowsProvisioningProbe } from "./provisioning.ts";
import type { TokenFacts, WindowsApi, WinHandle } from "./win-api.ts";
import { isNativeDenialAudit, type DenialAuditSource } from "./turn-audit.ts";
import { createHarnessTurnVerifier } from "./turn-verifier.ts";
import { createHarnessTurnObserver } from "./turn-observer.ts";
import type { HarnessTurnPolicy } from "../bootstrap-probe.ts";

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
  /**
   * The witnessed harness turn (Round D), wired by the integration: the turn policy over the
   * operator's provisioning declaration, the pinned settings from the committed pins, and the
   * NATIVE audit reader (composed only when `os.denial-audit` is detected; any other source is
   * refused). Absent, no turn runs and every route keeps the probe-program value; the launcher's
   * harness-turn verifier is composed either way and refuses every turn without an audit reader.
   */
  readonly harnessTurn?: {
    readonly policy: HarnessTurnPolicy;
    readonly settings: (descriptor: EffectiveLaunchDescriptor) => { readonly model: string; readonly effort: string } | undefined;
    readonly audit: DenialAuditSource;
    readonly turnTimeoutMs?: number;
    /** How the route's shipped hook is identified for a worker (its installed adapter or module and their pins; decisions D12, D14). Absent or undefined for a route: delivery `none` (decision D15). */
    readonly hookIdentity?: WindowsHarnessTurnOptions["hookIdentity"];
  };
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
 * The account and creation-token API the launcher binds at construction (RR17-03; contract
 * round 23): THIS composition's own Windows API instance — the one its applier, creator and
 * runner use — behind a wrapper that defers every call, so constructing on a non-Windows host
 * never touches the native API. The creation-time query is that instance's own token reader
 * (`tokenFacts`), which carries the native logon type the round-23 worker-token policy
 * requires; the launcher's built-in reader carries none, so it is never the one used here.
 */
export function launcherWindowsApi(api: WindowsApi): NonNullable<OsBoundaryLauncherBackends["windowsApi"]> {
  return Object.freeze({
    lookupAccount: (account: string) => api.lookupAccount(account),
    readCreationToken: (token: WinHandle): TokenFacts => api.tokenFacts(token),
  });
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
  // Each field of the turn option is read ONCE: the source that passed the native check is the one the runner and the
  // verifier get (an accessor cannot answer differently later; TURN-D2).
  const option = options.harnessTurn;
  const turn = option ? Object.freeze({ policy: option.policy, settings: option.settings, audit: option.audit, turnTimeoutMs: option.turnTimeoutMs,
    hookIdentity: option.hookIdentity }) : undefined;
  if (turn && !isNativeDenialAudit(turn.audit)) throw new Error("The harness turn's audit reader must be the native one (os.denial-audit)");
  // ONE observer instance: the runner's turns and the verifier's witnesses are the same instance's (TURN-G2).
  const turnObserver = createHarnessTurnObserver();
  const bootstrapRunner = new WindowsBootstrapRunner({ api, creator, workRoot, environment, ...(options.observer ? { observer: options.observer } : {}),
    ...(turn ? { harnessTurn: { policy: turn.policy, settings: turn.settings, audit: turn.audit, observer: turnObserver,
      ...(turn.turnTimeoutMs !== undefined ? { turnTimeoutMs: turn.turnTimeoutMs } : {}), ...(turn.hookIdentity ? { hookIdentity: turn.hookIdentity } : {}) } } : {}) });
  const fenceObserver = new JobObjectFenceObserver(api, creator, applier);
  const pool = internals.pool ?? new WindowsWorkerIdentitySource(roster(), { detect, api: internals.api, leaseRoot: workRoot });
  const validated = nativelyValidatedIdentitySource(pool, { api: internals.api, roster, missing, leaseRoot: () => workRoot });
  // The launcher awaits the creator's asynchronous `releaseWorker` (the cleanup, bounded by the
  // creator's quiesce budget) before it releases an identity; the identity release itself only
  // refuses while the creator still holds the worker's state — it never starts or drops a cleanup.
  const identitySource = cleanupGatedIdentitySource(validated, (workerId) => creator.holds(workerId));
  const launcher = new OsBoundaryLauncher({ identitySource, applier, bootstrapRunner, fenceObserver, platform: options.platform ?? process.platform,
    windowsApi: launcherWindowsApi(api),
    // The harness-turn verifier (Round D): composed always; without the native audit reader it refuses every turn.
    verifyHarnessTurnBootstrap: createHarnessTurnVerifier(turn ? { audit: turn.audit, observer: turnObserver } : {}) });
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
