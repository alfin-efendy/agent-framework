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
// THE CONFINED PATH (spec 7.2, Decision 5) and its fail-closed default:
//
//   - With the trusted `launcher` option (the operator's `OsBoundaryLauncher` with its
//     injected Windows backends), every production transport opens through that SAME
//     launcher and the supervisor dispatches each `os-process` driver through a
//     per-attempt confined worker: per-worker broker first, then `establish` with the
//     durable assignment, then the launcher-issued descriptor on the request, the
//     launcher's fence source as the writer's witness and the production
//     `DriverContext` (broker, backend-handle callback, abort signal, route-bound
//     fallback authorization). An unprovisioned runner refuses with the provisioning
//     prerequisites (`unsupported`); `failed`/`busy` are their own typed failures.
//   - WITHOUT a launcher (the offline default) the boundary is the in-process policy
//     boundary, so a real `os-process` worker is refused
//     `execution-boundary-unavailable`; the offline composition is proven against the
//     recording drivers the trusted operator injects.
//   - The real ACP peers for every named ACP route (`acpPeers`) and the operator
//     commit-service / checker / fence seams are trusted daemon options only — never
//     reachable from a client route. The generic ACP client's default peer is an
//     unprovisioned placeholder refused at the dispatch gate.

import { ClaudeCliDriver } from "./drivers/claude-cli.ts";
import { CodexExecDriver } from "./drivers/codex-exec.ts";
import { AgyCliDriver } from "./drivers/agy-cli.ts";
import { OpenCodeDriver } from "./drivers/opencode.ts";
import { HermesDriver } from "./drivers/hermes.ts";
import { PiRpcDriver } from "./drivers/pi-rpc.ts";
import { CopilotDriver } from "./drivers/copilot.ts";
import { AcpGenericDriver, type AcpTransport } from "./drivers/acp-generic.ts";
import type { AgentDriver, DispatchRequest } from "./drivers/types.ts";
import { RealGitRunner } from "./transports.ts";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { OsBoundaryLauncher } from "./boundary/os-launcher.ts";
import type { ConfinedRoute, ConfinedRouteUnavailable, ConfinedWorkerLauncher } from "./supervisor/confined-dispatch.ts";
import type { CommitServiceFactory, SupervisorOptions } from "./supervisor/supervisor.ts";
import type { CheckerRunner } from "./checker-runner.ts";
import type { ModelFamilyResolver } from "./contracts/model-family.ts";
import type { SupervisorMcpFamilyOptions } from "./supervisor/mcp-handlers.ts";
import { HARNESS_IDS, type ProvisioningItemId } from "@afw/schemas";
import { CLAUDE_CLI_ROUTES } from "./drivers/claude-cli.ts";
import { CODEX_EXEC_ROUTES } from "./drivers/codex-exec.ts";
import { AGY_CLI_ROUTES } from "./drivers/agy-cli.ts";
import { PI_RPC_ROUTES } from "./drivers/pi-rpc.ts";
import { COPILOT_ROUTES } from "./drivers/copilot.ts";
import { OPENCODE_ROUTES } from "./drivers/opencode.ts";
import { HERMES_ROUTES } from "./drivers/hermes.ts";
import { ACP_GENERIC_PEER_ROUTES, type AcpRoute } from "./drivers/acp-generic.ts";
import type { DriverRouteRow } from "./drivers/route-table.ts";
import { createModelFamilyResolver, type TrustedModelRouting } from "./routing/model-family.ts";
import type { ProbeSessionFactory } from "./contracts/probe-handoff.ts";
import { createProbeSessionFactory } from "./supervisor/probe-session.ts";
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
  opts: {
    readonly acpPeer?: AcpTransport;
    /** The real ACP peers per named ACP route owner (spec 3.2): OpenCode, Hermes and the generic peer. */
    readonly acpPeers?: ProductionAcpPeers;
    /**
     * The trusted launcher every production transport opens its confined child through.
     * It must be the SAME instance the supervisor establishes workers with, so the
     * transport's `open` admits exactly the descriptor the launcher issued.
     */
    readonly launcher?: OsBoundaryLauncher;
  } = {},
): Record<string, AgentDriver> {
  const launcher = opts.launcher;
  const launch = launcher ? { launcher } : {};
  return {
    "claude-cli": new ClaudeCliDriver(new RealClaudeTransport("claude", launch)),
    "codex-exec": new CodexExecDriver(new RealCodexTransport(launch)),
    "agy-cli": new AgyCliDriver(new RealAgyTransport(launch)),
    "opencode": new OpenCodeDriver(opts.acpPeers?.opencode, launch),
    "hermes": new HermesDriver(opts.acpPeers?.hermes, launch),
    "pi-rpc": new PiRpcDriver(launcher ? new RealPiTransport("rpc", launcher) : new RealPiTransport()),
    "copilot": new CopilotDriver(launcher ? new RealCopilotTransport(launcher) : new RealCopilotTransport()),
    "acp-generic": new AcpGenericDriver(opts.acpPeers?.["acp-generic"] ?? opts.acpPeer ?? unprovisionedAcpPeer()),
  };
}

/** The real ACP peer transports per named ACP route owner (spec 3.2, section 7.6). */
export interface ProductionAcpPeers {
  /** `opencode acp`: the OpenCode primary route. */
  readonly opencode?: AcpTransport;
  /** `hermes acp`: the Hermes primary route. */
  readonly hermes?: AcpTransport;
  /** The generic ACP client's named peer (a T1 harness's ACP fallback or any other ACP agent). */
  readonly "acp-generic"?: AcpTransport;
}

/** The shipped route table of each native/tool-process production driver (`drivers/route-table.ts` rows). */
const NATIVE_ROUTE_TABLES: Readonly<Record<string, { readonly rows: readonly DriverRouteRow[]; readonly executable: string; readonly harness: string }>> = {
  "claude-cli": { rows: CLAUDE_CLI_ROUTES, executable: "claude", harness: "claude" },
  "codex-exec": { rows: CODEX_EXEC_ROUTES, executable: "codex", harness: "codex" },
  "agy-cli": { rows: AGY_CLI_ROUTES, executable: "agy", harness: "agy" },
  "pi-rpc": { rows: PI_RPC_ROUTES, executable: "pi", harness: "pi" },
  "copilot": { rows: COPILOT_ROUTES, executable: "copilot", harness: "copilot" },
};

/** The shipped ACP route table of each ACP-based production driver. */
const ACP_ROUTE_TABLES: Readonly<Record<string, { readonly routes: readonly AcpRoute[]; readonly executable: string; readonly harness: string }>> = {
  "opencode": { routes: OPENCODE_ROUTES, executable: "opencode", harness: "opencode" },
  "hermes": { routes: HERMES_ROUTES, executable: "hermes", harness: "hermes" },
};

/**
 * The executable each named ACP peer of the generic client runs (spec 3.2: the T1 ACP
 * fallbacks `claude-agent-acp`, `codex-acp`, `agy-acp`, `copilot-acp`).
 */
export const ACP_PEER_EXECUTABLES: Readonly<Record<string, { readonly executable: string; readonly harness: string }>> = Object.freeze({
  "claude-agent-acp": { executable: "claude-agent-acp", harness: "claude" },
  "codex-acp": { executable: "codex-acp", harness: "codex" },
  "agy-acp": { executable: "agy", harness: "agy" },
  "copilot-acp": { executable: "copilot", harness: "copilot" },
});

/** The route requirements an ACP route row carries (as `routeEntriesFromAcpRoutes` derives them). */
function acpRequires(driverId: string, route: AcpRoute): { readonly paid: boolean; readonly routeItems: readonly ProvisioningItemId[] } {
  return {
    paid: route.loginFree !== true,
    routeItems: driverId === "acp-generic" ? ["route.acp-generic.peer" as ProvisioningItemId]
      : driverId === "opencode" && route.loginFree === true ? ["route.opencode-free-model.reachable" as ProvisioningItemId] : [],
  };
}

/**
 * The content digest of a resolved binary (`sha-256:<hex>` over its bytes), never its
 * path; `undefined` when the executable is not installed on this runner.
 */
export function executableRevisionOf(executable: string, which: (name: string) => string | null = (name) => Bun.which(name)): string | undefined {
  const resolved = which(executable);
  if (!resolved) return undefined;
  try {
    return "sha-256:" + createHash("sha256").update(readFileSync(resolved)).digest("hex");
  } catch {
    return undefined;
  }
}

/**
 * The trusted route resolver for the production drivers: each driver's selected route
 * (a named OpenCode/Hermes route when the instance drives one), its executable and the
 * content digest of the resolved binary. A missing executable is the honest runner
 * prerequisite `harness.<h>.installed`; the generic ACP client needs its configured peer.
 */
export function productionRouteResolver(
  which: (name: string) => string | null = (name) => Bun.which(name),
): ConfinedWorkerLauncher["route"] {
  const resolve = (route: string, executable: string, harness: string,
    requires: { readonly paid: boolean; readonly routeItems: readonly ProvisioningItemId[] }): ConfinedRoute | ConfinedRouteUnavailable => {
    // The ACTUAL binary is digested at every resolution (each launch), never cached by
    // name (review M1): a replaced or newly installed executable is seen at its next launch.
    const revision = executableRevisionOf(executable, which);
    if (!revision) {
      return { unavailable: [("harness." + harness + ".installed") as ProvisioningItemId, ...requires.routeItems],
        reason: "the " + harness + " executable is not installed on this runner" };
    }
    return { route, executable, executableRevision: revision, requires };
  };
  return (driver: AgentDriver, _request: DispatchRequest): ConfinedRoute | ConfinedRouteUnavailable | undefined => {
    const native = NATIVE_ROUTE_TABLES[driver.id];
    if (native) {
      // The instance's dispatch mode when it exposes one, else the table's primary row.
      const mode = (driver as { readonly mode?: unknown }).mode;
      const row = native.rows.find((candidate) => candidate.mode === mode) ?? native.rows.find((candidate) => candidate.primary === true);
      if (!row) return undefined;
      if ((row.routeItems ?? []).length > 0) {
        return { unavailable: [...(row.routeItems ?? [])], reason: "the " + row.name + " route needs its configured peer" };
      }
      return resolve(row.mode, native.executable, native.harness, { paid: row.paid, routeItems: [...(row.routeItems ?? [])] });
    }
    const acp = ACP_ROUTE_TABLES[driver.id];
    if (acp) {
      const named = (driver as { readonly route?: unknown }).route;
      const route = acp.routes.find((candidate) => candidate.name === named) ?? acp.routes.find((candidate) => candidate.primary === true);
      return route ? resolve(route.name, acp.executable, acp.harness, acpRequires(driver.id, route)) : undefined;
    }
    if (driver.id === "acp-generic") {
      // The generic client drives exactly ONE configured named peer: its transport's route.
      const peer = driver.routeIdentity?.peer;
      const row = ACP_GENERIC_PEER_ROUTES.find((candidate) => candidate.name === peer);
      const launch = peer ? ACP_PEER_EXECUTABLES[peer] : undefined;
      if (!row || !launch) {
        return { unavailable: ["route.acp-generic.peer" as ProvisioningItemId], reason: "the generic ACP client has no configured named peer route" };
      }
      return resolve(row.name, launch.executable, launch.harness, acpRequires(driver.id, row));
    }
    return undefined;
  };
}

/**
 * The committed pinned model per harness (`scripts/pins.json` `models.<harness>.id`),
 * read from the trusted repository; a `null` id stays unpinned. Never from caller args.
 */
export function committedPinnedModels(repoDir: string): Readonly<Record<string, string | null>> {
  try {
    const pins = JSON.parse(readFileSync(repoDir + "/scripts/pins.json", "utf8")) as { models?: Record<string, { id?: unknown }> };
    const out: Record<string, string | null> = {};
    for (const [harness, entry] of Object.entries(pins.models ?? {})) {
      if (!(HARNESS_IDS as readonly string[]).includes(harness) || !entry || typeof entry !== "object") continue;
      out[harness] = typeof entry.id === "string" && entry.id ? entry.id : null;
    }
    return out;
  } catch {
    return {};
  }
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
  /**
   * The real ACP peer transports for every named ACP route (spec 3.2): OpenCode's and
   * Hermes's primary ACP routes and the generic client's named peer. Trusted operator
   * configuration only; never reachable from a client route.
   */
  readonly acpPeers?: ProductionAcpPeers;
  /**
   * The trusted OS boundary launcher (spec 7.2, Decision 5) with its injected Windows
   * backends. When set, every production transport opens through it and the supervisor
   * dispatches each `os-process` driver through a per-attempt confined worker it
   * establishes. Absent: the default in-process policy boundary, so a real worker is
   * refused (offline). Trusted operator configuration only.
   */
  readonly launcher?: OsBoundaryLauncher;
  /** The trusted route resolver for confined dispatch (default: the production route table). */
  readonly routeResolver?: ConfinedWorkerLauncher["route"];
  /** The runner's broker principal resolver (a loopback peer to the leased worker authority). */
  readonly brokerPeer?: ConfinedWorkerLauncher["brokerPeer"];
  /** The trusted cross-model family resolver (spec 11); overrides `modelRouting`. */
  readonly modelFamilies?: ModelFamilyResolver;
  /**
   * The TRUSTED routing configuration the concrete family resolver is built from
   * (`createModelFamilyResolver`): the model table, the project profiles and the route
   * labels; the pinned models default to the committed `scripts/pins.json` of `repoDir`.
   * Composition-time configuration only — never from a request.
   */
  readonly modelRouting?: TrustedModelRouting;
  /** The routes' verified probe evidence for confined dispatch (see `ConfinedWorkerLauncher.evidence`). */
  readonly routeEvidence?: ConfinedWorkerLauncher["evidence"];
  /** The trusted operator commit-service factory (spec 7.3/7.4; GATE-3 cuts the process at its boundaries). */
  readonly commitServiceFactory?: CommitServiceFactory;
  /** The pinned-checker runner the default commit service verifies through. */
  readonly checkerRunner?: CheckerRunner;
  /** The launcher-issued writer fence source for a writer attempt (fallback when no launcher establishes one). */
  readonly writerFence?: SupervisorOptions["writerFence"];
  /** The connection's live reader grant for the in-process MCP family (plan 1.1 item 9b). */
  readonly mcpReaderGrant?: SupervisorMcpFamilyOptions["readerGrant"];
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
    ...(includeProduction ? buildProductionDrivers({
      ...(options.acpPeer ? { acpPeer: options.acpPeer } : {}),
      ...(options.acpPeers ? { acpPeers: options.acpPeers } : {}),
      ...(options.launcher ? { launcher: options.launcher } : {}),
    }) : {}),
    ...(options.drivers ?? {}),
  };
  // The operator-only confined launch seam: the launcher, the trusted route resolver and
  // the runner's broker principal resolver. Built only from trusted daemon options.
  const launcher: ConfinedWorkerLauncher | undefined = options.launcher ? {
    launcher: options.launcher,
    route: options.routeResolver ?? productionRouteResolver(),
    ...(options.brokerPeer ? { brokerPeer: options.brokerPeer } : {}),
    ...(options.routeEvidence ? { evidence: options.routeEvidence } : {}),
  } : undefined;
  // The concrete family resolver from TRUSTED configuration only (spec 11).
  const familyResolver: ModelFamilyResolver | undefined = options.modelFamilies ?? (options.modelRouting
    ? createModelFamilyResolver({
        ...options.modelRouting,
        pinnedModels: options.modelRouting.pinnedModels ??
          (committedPinnedModels(options.repoDir ?? options.workRoot) as NonNullable<TrustedModelRouting["pinnedModels"]>),
      })
    : undefined);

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
    ...(launcher ? { launcher } : {}),
    ...(familyResolver ? { modelFamilyResolver: familyResolver } : {}),
    ...(options.commitServiceFactory ? { commitServiceFactory: options.commitServiceFactory } : {}),
    ...(options.checkerRunner ? { checkerRunner: options.checkerRunner } : {}),
    ...(options.writerFence ? { writerFence: options.writerFence } : {}),
  });

  // Register the trusted host integrations (the receiver-derived top-level ceilings).
  for (const [hostEvidence, ceiling] of Object.entries(options.hostIntegrations ?? {})) {
    supervisor.registerHostIntegration(hostEvidence, ceiling);
  }
  // Re-gate every pending committed-writer replacement durable in the work root (plan 1.1
  // item 8 (iv)): a restarted daemon accepts the human's decision on the SAME item and
  // never raises a duplicate pending row.
  supervisor.reloadPendingReplacements();

  // Build and validate the full `workflow` MCP family through the registration
  // contract, then mount it into the injected service (if any). Building it already
  // runs it through the `@afw/schemas` mount-point validation, so a malformed or
  // incomplete family would throw here, before the daemon is returned.
  const family = createSupervisorMcpFamily(supervisor, options.projectPolicy,
    options.mcpReaderGrant ? { readerGrant: options.mcpReaderGrant } : {});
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

  const handle: WorkflowDaemon = {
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
  daemonDrivers.set(handle, drivers);
  return handle;
}

/** The concrete drivers of each composed daemon (trusted composition only; never on the handle). */
const daemonDrivers = new WeakMap<WorkflowDaemon, Readonly<Record<string, AgentDriver>>>();

/**
 * Compose a probe- or gate-scoped production daemon AND its operator-only,
 * attempt-bound probe session factory (plan phase-1-wave-6-7 section 1.1 item 8): the
 * shape a `Phase1DaemonFactory` returns. The launcher is required — a probe attempt is
 * established only through the real launcher (with its injected backends), and the
 * factory hands out only attempts `verifyProbeAttempt` can check against that launcher's
 * own issuance. Trusted composition only (the gate's wiring), never a client route.
 */
export async function createProbeScopedDaemon(
  options: WorkflowDaemonOptions & { readonly launcher: OsBoundaryLauncher },
): Promise<{ readonly daemon: WorkflowDaemon; readonly probes: ProbeSessionFactory }> {
  const daemon = await createWorkflowDaemon(options);
  const probes = createProbeSessionFactory({
    launcher: options.launcher,
    drivers: daemonDrivers.get(daemon) ?? {},
    route: options.routeResolver ?? productionRouteResolver(),
    ...(options.brokerPeer ? { brokerPeer: options.brokerPeer } : {}),
    workRoot: options.workRoot,
    ...(options.repoDir !== undefined ? { repoDir: options.repoDir } : {}),
    hostOS: options.hostOS ?? (process.platform === "win32" ? "windows" : process.platform),
  });
  return { daemon, probes };
}
