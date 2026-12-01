// The isolated production service of the detached-client proof (spec 8.4).
//
// The proof runs the REAL production service entry — the `afw daemon` branch of the
// CLI's `main(argv, serviceOptions)` — on the real OS-local transport, with its real
// host authority (`afw control-init` proof + a host policy file). The ONLY test double
// is the model: the test operator pre-registers a recording driver through the trusted
// `serviceOptions` seam, behind the public `claude-cli` id the service selects by
// configuration (its default driver), and a second one under a non-public id that no
// client may select. Nothing is injected through a client route.
//
// The recording driver holds every dispatch open (a real pending dispatch the run
// cannot finish without), records each lifecycle event to an operator-side file the
// proof reads, and settles a held dispatch only when its owning driver is asked to
// cancel it. The service also reports — through the trusted mount seam — exactly which
// workflow family it mounted. Neither file ever carries bearer material.
//
// Run state lives entirely under the isolated work root, including a disposable git
// repository the service cuts worktrees from with the REAL git binary in a hermetic
// environment; the project repository is never touched.

import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import {
  fakeTemplate,
  type AgentDriver,
  type CancelResult,
  type DispatchRequest,
  type DriverContext,
  type Settlement,
  type WorkflowDaemonOptions,
} from "@afw/workflow";
import type { SupervisorMcpMountPoint } from "@afw/schemas";
import { HermeticGitRunner, initDisposableRepo } from "../lib/git.ts";
import { OPERATOR_ONLY_DRIVER, SERVICE_DRIVER } from "./artifact.ts";

/** Operator-side files under the isolated work root (non-secret observations only). */
export const OPERATOR_DIR = "operator";
export const DISPATCH_EVENTS_FILE = "dispatch-events.jsonl";
export const MOUNTED_FAMILY_FILE = "mounted-family.json";
/** The policy file used as both the project policy and the host policy (read-only). */
export const POLICY_FILE = "policy.yaml";

/** One recorded driver lifecycle event. */
export interface DispatchEvent {
  readonly event: "dispatch" | "cancel";
  readonly driver: string;
  readonly runId?: string;
  readonly opId: string;
  /** For a cancel: whether the operation was still held when the owning driver was asked. */
  readonly held?: boolean;
}

/** What the service reports it mounted (through the trusted mount seam). */
export interface MountedFamilyReport {
  readonly family: readonly string[];
  readonly childRouteScope: string;
}

/**
 * The recording driver: an in-process stand-in for the model (the only double in the
 * proof). Every dispatch stays pending until its owning driver is asked to cancel it.
 */
export class HoldingRecordingDriver implements AgentDriver {
  readonly version = "1.0.0";
  readonly launch = "in-process" as const;
  private readonly held = new Map<string, (settlement: Settlement) => void>();

  constructor(readonly id: string, private readonly eventsFile: string) {}

  private record(event: DispatchEvent): void {
    appendFileSync(this.eventsFile, JSON.stringify(event) + "\n");
  }

  async capability(ctx: DriverContext): Promise<ReturnType<typeof fakeTemplate>> {
    return fakeTemplate(ctx.hostOS, ctx.model);
  }

  dispatch(req: DispatchRequest): Promise<Settlement> {
    this.record({ event: "dispatch", driver: this.id, runId: req.runId, opId: req.opId });
    return new Promise<Settlement>((resolve) => { this.held.set(req.opId, resolve); });
  }

  async cancel(opId: string): Promise<CancelResult> {
    const settle = this.held.get(opId);
    this.held.delete(opId);
    this.record({ event: "cancel", driver: this.id, opId, held: settle !== undefined });
    settle?.({ opId, outcome: "skipped", usage: {}, sideEffect: "none", outputSource: "text", raw: {} });
    return { opId, cancelled: settle ? "confirmed" : "unknown" };
  }
}

/** The CLI arguments of the production service entry for an isolated work root. */
export function serviceArgv(workRoot: string): string[] {
  const policy = path.join(workRoot, POLICY_FILE);
  return ["daemon", "--project-policy", policy, "--host-policy", policy];
}

/**
 * Prepare the isolated service: the read-only policy, the disposable hermetic git
 * repository, the operator directory, and the TRUSTED service options that
 * pre-register the recording drivers and observe the mounted family.
 */
export async function isolatedServiceOptions(workRoot: string): Promise<Partial<WorkflowDaemonOptions>> {
  const operator = path.join(workRoot, OPERATOR_DIR);
  mkdirSync(operator, { recursive: true });
  // Read-only with no network: runs are produced under exactly the authority a reader
  // with NO host session falls back to, so a second client holding ONLY the transferred
  // pair (no host proof) is authorized to read them (spec 7.6, 8.4).
  writeFileSync(path.join(workRoot, POLICY_FILE), "level: read-only\nnetwork: \"off\"\n", { flag: "w" });
  const gitRunner = new HermeticGitRunner(path.join(workRoot, "git-private"));
  const { repoDir } = await initDisposableRepo(path.join(workRoot, "repo"), gitRunner);
  const events = path.join(operator, DISPATCH_EVENTS_FILE);
  writeFileSync(events, "", { flag: "w" });
  const mountPoint: SupervisorMcpMountPoint = {
    mount(registration) {
      const report: MountedFamilyReport = {
        family: Object.keys(registration.handlers).sort(),
        childRouteScope: String(registration.childRunCreation.creationScope),
      };
      writeFileSync(path.join(operator, MOUNTED_FAMILY_FILE), JSON.stringify(report) + "\n");
    },
  };
  return {
    drivers: {
      [SERVICE_DRIVER]: new HoldingRecordingDriver(SERVICE_DRIVER, events),
      [OPERATOR_ONLY_DRIVER]: new HoldingRecordingDriver(OPERATOR_ONLY_DRIVER, events),
    },
    gitRunner,
    repoDir,
    mountPoint,
  };
}
