// The production composition root — the detached workflow daemon (spec 8.1/8.4).
//
// This is the one place in `@afw/workflow` where concrete implementations are
// imported and wired together, exactly as Phase 0 concentrated wiring in its
// integration task. Everywhere else composes through injected interfaces; here the
// daemon constructs:
//
//   - the client-independent `Supervisor` with the EIGHT concrete production drivers
//     (plus any test driver the trusted operator injects), the concrete execution
//     boundary, the concrete git runner, and the credential-redaction boundary
//     (the supervisor builds the concrete `@afw/compaction` redactor per run from
//     the `credentialSeeds` this daemon supplies plus each run's minted secrets,
//     and injects it at every framework-owned write site — spec 13.1);
//   - the cross-run admission owner (spec 6.2/6.6), reachable via
//     `supervisor.admissionOwnership()`, wired into the SandboxHost's admit path;
//   - the full always-on `workflow` MCP family (spec 8.3), built with
//     `createSupervisorMcpFamily` (which validates and freezes it through the
//     `@afw/schemas` `createSupervisorMcpMountPoint` contract) and mounted into the
//     shipped service through an INJECTED `SupervisorMcpMountPoint` — the service
//     (`@afw/server`'s `AfwServer`) is injected rather than imported so the core
//     runtime never depends on a surface package (plan risk #3);
//   - the authenticated IPC control server (spec 8.1), started on an injected
//     transport or, offline, on the in-process control-channel pair.
//
// HONEST DEFERRALS (fail-closed, never faked):
//
//   - REAL `os-process` drivers are REFUSED offline. The eight production drivers
//     declare `launch: "os-process"`; the supervisor's dispatch gate refuses them
//     until the run's boundary is a verified OS confinement (`os-enforced`). The
//     default boundary here is the in-process policy boundary, so a real worker is
//     refused `execution-boundary-unavailable`. PREREQUISITE (WAVE 6, W6-ACC): the
//     launcher-owned confined bootstrap, the per-worker low-privilege identity and
//     the per-worker MCP broker endpoint (spec 7.2, Decision 5 §16.1). Until then
//     the OFFLINE composition is proven against the recording/`fake` drivers the
//     trusted operator injects, the git test double and the test-support fence
//     double.
//   - PRODUCTION real writers stay REFUSED offline. An ACP/writer driver declares
//     `requiresFencedCapture`; fenced capture through the real `LauncherFenceSource`
//     is WAVE 6 (W6-ACC), so a writer run is refused until it is provisioned.
//   - The PRODUCTION `DriverContext` for dispatch — the real per-worker MCP broker,
//     the `fallbackAuthorization` seam and the confined `ConfinementSpawn` params
//     (see `drivers/types.ts`) — is constructed only on the real confined path and
//     is WAVE 6 (W6-ACC); the offline composition dispatches the recording/`fake`
//     drivers through the supervisor's existing in-process path (no broker needed).
//   - The real ACP peer transport for `acp-generic` (and the ACP fallbacks of the
//     T1 drivers) is a concrete peer provisioned in WAVE 6; the default here is an
//     unprovisioned `os-process` placeholder that is refused at the dispatch gate
//     and never reached offline. The real ACP peer transport is injected at the
//     production entry.

import { ClaudeCliDriver } from "./drivers/claude-cli.ts";
import { CodexExecDriver } from "./drivers/codex-exec.ts";
import { AgyCliDriver } from "./drivers/agy-cli.ts";
import { OpenCodeDriver } from "./drivers/opencode.ts";
import { HermesDriver } from "./drivers/hermes.ts";
import { PiRpcDriver } from "./drivers/pi-rpc.ts";
import { CopilotDriver } from "./drivers/copilot.ts";
import { AcpGenericDriver, type AcpTransport } from "./drivers/acp-generic.ts";
import type { AgentDriver } from "./drivers/types.ts";
import { RealGitRunner } from "./transports.ts";
import { RealClaudeTransport, RealCodexTransport, RealAgyTransport } from "./drivers/native-wire.ts";
import { RealPiTransport, RealCopilotTransport } from "./drivers/tool-wire.ts";
import type { GitRunner } from "./worktree.ts";
import type { WorkerExecutionBoundary } from "./execution-boundary.ts";
import { intersectGrants, type Grant } from "./permissions/grant.ts";
import type { Profile } from "./supervisor/precedence.ts";
import { Supervisor } from "./supervisor/supervisor.ts";
import type { AdmissionOwner } from "./supervisor/admission-owner.ts";
import { SupervisorIpcServer } from "./supervisor/ipc-server.ts";
import { createSupervisorMcpFamily } from "./supervisor/mcp-handlers.ts";
import { createInProcessServer } from "./ipc/index.ts";
import type { BoundHumanVerifier, OsLocalTransport, VerifiedLocalPeer } from "./ipc/os-local.ts";
import type {
  IpcClientTransport, IpcEndpointInfo, IpcPeerSession, IpcServerTransport, RunHandoff,
} from "./contracts/ipc.ts";
import type { SupervisorMcpMountPoint, SupervisorMcpRegistration } from "@afw/schemas";

/** The eight production driver ids (spec 3.2, Decision 1 §16.1); `fake` is the test driver. */
export const PRODUCTION_DRIVER_IDS = [
  "claude-cli", "codex-exec", "agy-cli", "opencode", "hermes", "pi-rpc", "copilot", "acp-generic",
] as const;

/** The Wave-6 prerequisite named by the unprovisioned ACP peer placeholder. */
const ACP_PEER_PREREQUISITE =
  "the Wave 6 concrete ACP peer transport for acp-generic (injected at the production entry)";

/**
 * An unprovisioned `os-process` ACP peer placeholder. Its wire operations are never
 * reached offline — the supervisor's dispatch gate refuses an `os-process` driver
 * before dispatch — but they fail closed with the exact Wave-6 prerequisite if a
 * provisioned boundary ever calls them without a real peer injected.
 */
function unprovisionedAcpPeer(route = "acp-peer"): AcpTransport {
  const refuse = (): never => { throw new Error(ACP_PEER_PREREQUISITE); };
  return {
    launch: "os-process",
    route,
    async sessionNew() { return refuse(); },
    async toolsList() { return refuse(); },
    async prompt() { return refuse(); },
  };
}

/**
 * Construct the eight concrete production drivers (spec 3.2). Each is a real
 * `os-process` launch backed by the real transport, so each is refused offline
 * until a verified OS confinement is provisioned (WAVE 6). The ACP peer transport
 * for `acp-generic` is injectable; its default is the unprovisioned placeholder.
 */
export function buildProductionDrivers(
  opts: { readonly acpPeer?: AcpTransport } = {},
): Record<string, AgentDriver> {
  return {
    "claude-cli": new ClaudeCliDriver(new RealClaudeTransport()),
    "codex-exec": new CodexExecDriver(new RealCodexTransport()),
    "agy-cli": new AgyCliDriver(new RealAgyTransport()),
    "opencode": new OpenCodeDriver(),
    "hermes": new HermesDriver(),
    "pi-rpc": new PiRpcDriver(new RealPiTransport()),
    "copilot": new CopilotDriver(new RealCopilotTransport()),
    "acp-generic": new AcpGenericDriver(opts.acpPeer ?? unprovisionedAcpPeer()),
  };
}

/** Options for the production workflow daemon. */
export interface WorkflowDaemonOptions {
  /** The required external work root all run state resolves under (`AFW_WORK_ROOT`). */
  readonly workRoot: string;
  /** The trusted project policy (an on-disk `afw.policy.yaml` path or a resolved grant). */
  readonly projectPolicy: Grant | string;
  /**
   * Build the eight concrete production drivers (default true). The offline
   * composition sets `false` and injects a recording driver through `drivers`, so
   * the test driver is reachable ONLY through trusted service configuration, never a
   * client request on a public route (spec 8.3).
   */
  readonly includeProductionDrivers?: boolean;
  /**
   * Extra or override drivers merged over the production set — the trusted service
   * configuration seam (e.g. the operator's recording driver for the offline proof).
   */
  readonly drivers?: Record<string, AgentDriver>;
  /** The concrete ACP peer transport for `acp-generic`, injected at the production entry. */
  readonly acpPeer?: AcpTransport;
  /** The git runner backing worktrees (default the real `git` runner; a test double offline). */
  readonly gitRunner?: GitRunner;
  /** The trusted project repository worktrees are cut from (defaults to the work root). */
  readonly repoDir?: string;
  /**
   * The worker execution boundary factory. The default is the in-process policy
   * boundary — NOT `os-enforced` — so a real `os-process` worker is refused offline
   * (the real confined boundary is WAVE 6).
   */
  readonly boundaryFactory?: (grant: Grant, worktreePath: string) => WorkerExecutionBoundary;
  /** The host OS label (defaults to `windows` on win32, else the platform). */
  readonly hostOS?: string;
  /** The default driver id a run dispatches through when a call selects none. */
  readonly defaultDriverId?: string;
  /** The configured default profile (last-resort model/effort). */
  readonly defaultProfile?: Profile;
  /** The allow-listed loopback broker endpoint for the execution boundary. */
  readonly brokerEndpoint?: string;
  /** The control-channel address recorded in the run registry as discovery metadata. */
  readonly controlAddress?: string;
  /**
   * Receiver-owned credential literals known before any run is admitted. They seed
   * the credential-redaction boundary so a seeded secret can never reach a journal,
   * card, log, notification or full-result read (spec 13.1; BYOK — never the value).
   */
  readonly credentialSeeds?: readonly string[];
  /**
   * Trusted host integrations to register at startup: a non-secret host-evidence
   * reference to the receiver-derived ceiling it is authorized for (spec 7.6/8.1).
   */
  readonly hostIntegrations?: Readonly<Record<string, Grant>>;
  /** Verify private host proof against a registered principal for this OS connection. */
  readonly authenticateHost?: (peer: VerifiedLocalPeer, proof: string) =>
    { readonly reference: string; readonly expiresAt: number } | undefined;
  /** Independently verify attendance and intent for the exact decision on this connection. */
  readonly verifyHuman?: BoundHumanVerifier;
  /** Live bearer literals held by trusted adapters, for the public-frame boundary. */
  readonly adapterBearers?: () => Iterable<string>;
  /** Seed the boundary with verifier digests whose raw proofs are held by a host. */
  readonly adapterBearerDigests?: readonly string[];
  /**
   * The MCP mount point the `workflow` family is mounted into — the shipped service
   * (`@afw/server`'s `AfwServer`), INJECTED so the core never imports a surface
   * package. When absent, the family is still built and validated (and returned on
   * the handle) but mounted nowhere.
   */
  readonly mountPoint?: SupervisorMcpMountPoint;
  /**
   * The IPC server transport to listen on. The default is an in-process
   * control-channel pair (offline); a production entry injects the OS-local socket.
   */
  readonly serverTransport?: IpcServerTransport;
  /** Observe public wire frames (offline transport assertions); applies to the default server. */
  readonly observeFrame?: (frame: Uint8Array) => void;
}

/** The running production daemon handle. */
export interface WorkflowDaemon {
  /** The client-independent supervisor that owns every run end to end (spec 8.1). */
  readonly supervisor: Supervisor;
  /** The authenticated IPC control server clients reach the supervisor through. */
  readonly ipcServer: SupervisorIpcServer;
  /** The validated, frozen `workflow` MCP family registration (the five tools + child creation). */
  readonly family: SupervisorMcpRegistration;
  /** The cross-run admission owner wired into the SandboxHost's admit path (spec 6.2/6.6). */
  readonly admissionOwner: AdmissionOwner;
  /** The registered driver ids (the production set plus any injected test driver). */
  readonly driverIds: readonly string[];
  /** The control endpoint info the IPC server is listening on. */
  readonly endpoint: IpcEndpointInfo;
  /**
   * Open a control client against the default in-process server (the library/second
   * client uses this as its `OpenControlClient`). Throws when a custom server
   * transport was injected — production clients dial the OS-local address instead.
   */
  openControlClient(options?: {
    readonly privateDescriptor?: (pair: RunHandoff) => Promise<void>;
    /**
     * A connection-level host attestation (spec 7.6): the server resolves it into a
     * connection-bound session for trusted in-process code. The ceiling and the owner reader grant are derived from this
     * session — a self-presented host-evidence string on the wire is not trusted.
     */
    readonly hostEvidence?: string;
    /** A pre-built connection session (overrides `hostEvidence`), for tests/composition. */
    readonly session?: IpcPeerSession;
  }): IpcClientTransport;
  /** Register a further trusted host integration's attested ceiling (spec 7.6). */
  registerHostIntegration(hostEvidence: string, ceiling: Grant): void;
  /** Shut the control server (and all its clients) down. */
  close(): Promise<void>;
}

/**
 * Build the connection-bound session for a host attestation (spec 7.6): the attested
 * ceiling with a fixed maximum lifetime. Returns undefined when no host integration
 * is attested for the evidence, so an unattested connection carries no session and is
 * refused a top-level ceiling / producing reader grant.
 */
function sessionForHost(
  supervisor: Supervisor, hostEvidence: string | undefined, proofExpiry = Number.POSITIVE_INFINITY,
): IpcPeerSession | undefined {
  const binding = supervisor.hostCeilingBinding(hostEvidence);
  const expiresAt = Math.min(binding?.expiresAt ?? 0, proofExpiry);
  if (!binding || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) return undefined;
  return {
    currentGrant: () => {
      const live = supervisor.hostCeilingBinding(hostEvidence);
      return live && { grant: intersectGrants([binding.grant, live.grant]), expiresAt: Math.min(expiresAt, live.expiresAt) };
    },
  };
}

/**
 * Compose and start the production workflow daemon. Returns as soon as the control
 * server is listening and the MCP family is mounted; the supervisor then owns every
 * run independent of the client that started it.
 */
export async function createWorkflowDaemon(options: WorkflowDaemonOptions): Promise<WorkflowDaemon> {
  const includeProduction = options.includeProductionDrivers ?? true;
  const drivers: Record<string, AgentDriver> = {
    ...(includeProduction ? buildProductionDrivers({ ...(options.acpPeer ? { acpPeer: options.acpPeer } : {}) }) : {}),
    ...(options.drivers ?? {}),
  };

  const supervisor = new Supervisor({
    workRoot: options.workRoot,
    drivers,
    gitRunner: options.gitRunner ?? new RealGitRunner(),
    hostOS: options.hostOS ?? (process.platform === "win32" ? "windows" : process.platform),
    // Only the production driver ids are publicly selectable. An injected
    // service/recording driver registered under a non-production id is reachable only
    // through trusted service configuration, never a client-selected id (spec 8.3).
    // The IMPLEMENTATION behind a public id is still the operator's (an override), so
    // the offline proof drives a recording driver through a public id.
    ...(includeProduction ? { publicDriverIds: [...PRODUCTION_DRIVER_IDS] } : {}),
    ...(options.defaultDriverId !== undefined ? { defaultDriverId: options.defaultDriverId } : {}),
    ...(options.repoDir !== undefined ? { repoDir: options.repoDir } : {}),
    ...(options.boundaryFactory ? { boundaryFactory: options.boundaryFactory } : {}),
    ...(options.defaultProfile ? { defaultProfile: options.defaultProfile } : {}),
    ...(options.brokerEndpoint !== undefined ? { brokerEndpoint: options.brokerEndpoint } : {}),
    ...(options.controlAddress !== undefined ? { controlAddress: options.controlAddress } : {}),
    ...(options.credentialSeeds ? { credentialSeeds: options.credentialSeeds } : {}),
  });

  // Register the trusted host integrations (the receiver-derived top-level ceilings).
  for (const [hostEvidence, ceiling] of Object.entries(options.hostIntegrations ?? {})) {
    supervisor.registerHostIntegration(hostEvidence, ceiling);
  }

  // Build and validate the full `workflow` MCP family through the registration
  // contract, then mount it into the injected service (if any). Building it already
  // runs it through the `@afw/schemas` mount-point validation, so a malformed or
  // incomplete family would throw here, before the daemon is returned.
  const family = createSupervisorMcpFamily(supervisor, options.projectPolicy);
  options.mountPoint?.mount(family);

  // Start the authenticated IPC control server. Offline we create the in-process
  // control-channel pair so clients (and the second control client in the detached
  // proof) can reach the supervisor without an OS transport; production injects the
  // OS-local socket.
  const ipcServer = new SupervisorIpcServer(supervisor, options.projectPolicy);
  const inProcessServer = options.serverTransport
    ? undefined
    : createInProcessServer({
        authenticate: ipcServer.authenticator(),
        ...(options.observeFrame ? { observeFrame: options.observeFrame } : {}),
      });
  const transport = options.serverTransport ?? inProcessServer!;
  // An OS-local transport is constructed before the supervisor it serves, so bind its
  // session resolver now: a connection's host attestation resolves to the SAME
  // connection-bound session the in-process path installs (spec 7.6), never a wire string.
  const bindable = transport as Partial<OsLocalTransport>;
  if (typeof bindable.bindAuthority === "function") {
    const digests = new Set([...await supervisor.durableControlDigests(), ...(options.adapterBearerDigests ?? [])]);
    bindable.bindAuthority((peer, proof) => {
      const attestation = proof && options.authenticateHost?.(peer, proof);
      return attestation ? sessionForHost(supervisor, attestation.reference, attestation.expiresAt) : undefined;
    }, options.verifyHuman, function* () {
      yield* supervisor.credentialRegistry().liveBearers();
      yield* options.adapterBearers?.() ?? [];
    }, digests);
  }
  const endpoint = await ipcServer.listen(transport);

  return {
    supervisor,
    ipcServer,
    family,
    admissionOwner: supervisor.admissionOwnership(),
    driverIds: Object.keys(drivers),
    endpoint,
    openControlClient(clientOptions = {}) {
      if (!inProcessServer) {
        throw new Error("openControlClient is available only on the default in-process server; dial the OS-local control address instead");
      }
      // The trusted in-process composition supplies the ceiling with its expiry.
      const session = clientOptions.session ?? sessionForHost(supervisor, clientOptions.hostEvidence);
      return inProcessServer.openClient({
        ...(clientOptions.privateDescriptor ? { privateDescriptor: clientOptions.privateDescriptor } : {}),
        ...(session ? { session } : {}),
      });
    },
    registerHostIntegration: (hostEvidence, ceiling) => supervisor.registerHostIntegration(hostEvidence, ceiling),
    async close() {
      await transport.close();
    },
  };
}
