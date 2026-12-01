// TEST-ONLY doubles for the confined dispatch proof (plan phase-1-wave-6-7 section 4,
// W6-WIRE "Offline-proven"). Never exported from a production barrel.
//
// `confinedLauncher()` builds a REAL `OsBoundaryLauncher` — its own descriptor,
// issuance, handle checks, generation file and fence binding run unchanged — over test
// backends: an offline identity pool, a no-op applier, a bootstrap runner double that
// returns an observation `verifyBootstrapObservation` accepts, a child creator double
// installed through the sanctioned `installConfinedChildCreator` seam, and a fence
// observer double that reports a created job `terminated`. The same-principal
// mechanism is NEVER an `os-enforced` witness on a real runner; these doubles exist only
// so the supervisor's wiring is proven end to end offline.

import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { OsBoundaryLauncher, PooledIdentitySource, type ConfinedProcess, type EffectiveLaunchDescriptor } from "../src/boundary/index.ts";
import { installConfinedChildCreator } from "../src/boundary/os-launcher.ts";
import { bootstrapConfigDigest } from "../src/boundary/bootstrap-probe.ts";
import type { BoundaryConfig } from "../src/execution-boundary.ts";
import { fakeTemplate } from "../src/capability.ts";
import type { ConfinedRoute, ConfinedWorkerLauncher } from "../src/supervisor/confined-dispatch.ts";
import type {
  AgentDriver, CancelResult, DispatchRequest, DriverContext, OperationAssignment, OutputSource, Settlement, SideEffect,
} from "../src/index.ts";
import type { RouteIdentity } from "../src/drivers/types.ts";
import type { CapabilityRecord } from "@afw/schemas";
import { resolveWorkRoot } from "../../../scripts/env-bootstrap.ts";

const sha = (text: string) => "sha-256:" + createHash("sha256").update(text).digest("hex");

export const OFFLINE_ROUTE = "offline-confined";
export const OFFLINE_EXECUTABLE = "afw-offline-harness";
export const OFFLINE_REVISION = sha("afw-offline-harness binary bytes");

/** The bootstrap runner double: opens both stages through the launcher's opener and returns a valid observation. */
const bootstrapRunner = {
  provisioning: "confined-dispatch-test-runner",
  async runConfinedBootstrap(d: EffectiveLaunchDescriptor, _config: BoundaryConfig, configDigest: string,
    open: (stage: "probe" | "harness") => Promise<ConfinedProcess>) {
    await open("probe");
    await open("harness");
    const controls = (stage: string) => ({
      configDigest, challenge: d.challenge, hookDenied: sha(stage + "hook"), executorDenied: sha(stage + "executor"),
      sentinelBefore: sha("sentinel"), sentinelAfterHook: sha("sentinel"), sentinelAfterExecutor: sha("sentinel"), newTargetAbsent: true,
      ownWrite: sha(stage + "own"), brokerReached: d.egress.allow[0]!, liveDestination: "203.0.113.7:443", deniedDestination: "203.0.113.7:443",
      supervisorConnection: sha(stage + "supervisor"), policyDenial: sha(stage + "policy"), prohibitedAcceptedConnections: 0,
    });
    return { source: "os-observer", configDigest: bootstrapConfigDigest(d), challenge: d.challenge, sessionId: d.profile.sessionId,
      profileDir: d.profile.directory, loadedComponents: [{ name: "harness", revision: "1.0.0" }], probe: controls("probe"), harness: controls("harness") };
  },
};

const idle = (text = ""): ConfinedProcess => ({
  stdout: (async function* () { if (text) yield new TextEncoder().encode(text); })(),
  stdin: { async write() {}, async end() {} }, exited: Promise.resolve(0), async cancel() {},
});

const key = (a: { runId: string; opId: string; attemptId: string }) => `${a.runId}\n${a.opId}\n${a.attemptId}`;

/** A launcher fixture: the real launcher plus the records the doubles observed. */
export interface ConfinedLauncherFixture {
  readonly launcher: OsBoundaryLauncher;
  /** Every `open` of a confined child: the issued descriptor and its argv. */
  readonly opened: Array<{ readonly descriptor: EffectiveLaunchDescriptor; readonly args: readonly string[] }>;
  /** Every `establish` request the launcher received (recorded by the wrapping seam). */
  readonly established: string[];
  /** The supervisor seam over this launcher with the offline route resolver. */
  seam(routeIdentityRoute?: string): ConfinedWorkerLauncher;
}

let unique = 0;

/** Build the real launcher over the test backends (unique accounts per fixture). */
export function confinedLauncher(options: {
  readonly accounts?: number;
  readonly platform?: string;
  /**
   * How the OS resolves an account to its principal (default: each account is its own
   * principal). A mapping that sends two accounts to ONE principal models a runner whose
   * "distinct" accounts are not distinct principals; the pool then refuses to lease that
   * principal twice.
   */
  readonly principal?: (account: string) => string;
  /** The bytes a confined child writes to stdout (a scripted harness wire; default none). */
  readonly childStdout?: (descriptor: EffectiveLaunchDescriptor, args: readonly string[]) => string;
} = {}): ConfinedLauncherFixture {
  const tag = `${randomUUID().slice(0, 8)}-${++unique}`;
  const leaseRoot = mkdtempSync(path.join(resolveWorkRoot().workRoot, "suites", "confined-lease-"));
  class FixturePool extends PooledIdentitySource {
    protected override leaseRoot() { return leaseRoot; }
    protected override resolvePrincipal(account: string) { return (options.principal ?? ((a: string) => a.toLowerCase()))(account); }
  }
  const accounts = Array.from({ length: options.accounts ?? 4 }, (_, i) => `afw-cd-${tag}-${i}`);
  const created = new Map<string, EffectiveLaunchDescriptor>();
  const opened: ConfinedLauncherFixture["opened"] = [];
  const launcher = new OsBoundaryLauncher({
    platform: options.platform ?? "win32",
    identitySource: new FixturePool(accounts),
    applier: { provisioning: "confined-dispatch-test-applier", applyBeforeLaunch() {} },
    bootstrapRunner,
    fenceObserver: {
      provisioning: "confined-dispatch-test-observer",
      // The job of a created child is reported terminated (the test harness's process has exited).
      observe(assignment: OperationAssignment) {
        const d = created.get(key(assignment));
        return d ? { jobObject: d.jobObject, challenge: d.challenge, assignment: structuredClone(assignment),
          observation: "terminated" as const, evidence: sha("exited:" + d.challenge) } : undefined;
      },
    },
  });
  installConfinedChildCreator(launcher, {
    async open(descriptor, args) {
      opened.push({ descriptor, args: [...args] });
      created.set(key(descriptor.assignment), descriptor);
      return idle(options.childStdout?.(descriptor, args) ?? "");
    },
    async bootstrap() { return idle(); },
    async finishBootstrap() { return true; },
  });
  const established: string[] = [];
  return {
    launcher, opened, established,
    seam(route = OFFLINE_ROUTE): ConfinedWorkerLauncher {
      return {
        launcher: { establish: async (request) => { established.push(request.assignment?.opId ?? ""); return launcher.establish(request); } },
        route: (): ConfinedRoute => ({ route, executable: OFFLINE_EXECUTABLE, executableRevision: OFFLINE_REVISION }),
      };
    },
  };
}

/** One scripted confined behaviour, keyed by the agent() prompt. */
export interface ConfinedResponse {
  readonly value?: unknown;
  readonly files?: Record<string, string>;
  readonly sideEffect?: SideEffect;
  readonly outputSource?: OutputSource;
  readonly observedModel?: string;
}

/**
 * An `os-process` driver that launches ONLY through the launcher's real `open` (which
 * admits exactly the issued descriptor, executable, route and output source), then does
 * the scripted work in its assigned checkout and returns a settlement.
 */
export class ConfinedRecordingDriver implements AgentDriver {
  readonly id: string;
  readonly version = "1.0.0";
  readonly launch = "os-process" as const;
  readonly requiresFencedCapture: boolean;
  readonly routeIdentity?: RouteIdentity;
  readonly dispatched: Array<{ readonly req: DispatchRequest; readonly ctx: DriverContext | undefined }> = [];
  readonly cancelled: string[] = [];

  constructor(private readonly launcher: OsBoundaryLauncher, private readonly responses: Record<string, ConfinedResponse>,
    options: { readonly id?: string; readonly writer?: boolean; readonly routeIdentity?: RouteIdentity; readonly route?: string } = {}) {
    this.id = options.id ?? "confined";
    this.requiresFencedCapture = options.writer ?? false;
    if (options.routeIdentity) this.routeIdentity = options.routeIdentity;
    this.route = options.route ?? OFFLINE_ROUTE;
  }
  private readonly route: string;

  async capability(ctx: DriverContext): Promise<CapabilityRecord> { return fakeTemplate(ctx.hostOS, ctx.model); }

  async dispatch(req: DispatchRequest, ctx?: DriverContext): Promise<Settlement> {
    this.dispatched.push({ req, ctx });
    const response = this.responses[req.prompt] ?? {};
    const outputSource = response.outputSource ?? (req.schema === undefined ? "text" : "native");
    // The ONLY launch path: the real launcher's handle/route/executable/output checks.
    const child = await OsBoundaryLauncher.prototype.open.call(this.launcher, req, OFFLINE_EXECUTABLE, ["--offline"], this.route,
      outputSource === "text" || outputSource === "native" || outputSource === "result-tool" || outputSource === "repair" ? outputSource : "text");
    await child.exited;
    for (const [name, content] of Object.entries(response.files ?? {})) {
      const target = path.join(req.worktree.path, name);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    return {
      opId: req.opId, outcome: "value", value: response.value ?? "done", usage: {}, sideEffect: response.sideEffect ?? "none",
      outputSource, raw: { confined: true }, ...(response.observedModel ? { observedModel: response.observedModel } : {}),
    };
  }

  async cancel(opId: string): Promise<CancelResult> {
    this.cancelled.push(opId);
    return { opId, cancelled: "confirmed" };
  }
}

/** A launcher seam whose establishment is refused with the given state (no backend is touched). */
export function refusingSeam(state: "unsupported" | "failed" | "busy", reason: string): ConfinedWorkerLauncher {
  return {
    launcher: { establish: async () => ({ established: false as const, state, reason, prerequisite: reason }) },
    route: (): ConfinedRoute => ({ route: OFFLINE_ROUTE, executable: OFFLINE_EXECUTABLE, executableRevision: OFFLINE_REVISION }),
  };
}

/** Remove a fixture directory (best effort). */
export function removeQuietly(dir: string): void {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}
