// The workflow runtime library (spec section 9.4).
//
// `run(script, opts) -> { runId, promise, events, stop }`. A thin convenience
// over the supervisor: it builds (or reuses) a supervisor, starts a run, and
// returns a handle whose `promise` resolves to the run result, whose `events`
// relays the runtime-rendered progress (never model-composed), and whose `stop`
// requests cancellation. The control operations carry the run capability the
// supervisor minted, so the handle holds the only authority to drive the run.

import { EventEmitter } from "node:events";
import { Supervisor, type RunRequest, type RunResult, type SupervisorOptions } from "./supervisor/supervisor.ts";
import type { Grant } from "./permissions/grant.ts";
import { readOnlyGrant } from "./permissions/grant.ts";

/** A running workflow handle. */
export interface RunHandle {
  readonly runId: string;
  /** Resolves to the final run result. */
  readonly promise: Promise<RunResult>;
  /** Runtime-rendered progress/events (no model composes these). */
  readonly events: EventEmitter;
  /** Request best-effort cancellation. */
  stop(): Promise<{ stopped: boolean }>;
}

/** Options for a library run. */
export interface LibraryRunOptions {
  /** The driver id to dispatch through. */
  readonly driverId: string;
  /** Trusted evidence of the caller's own grant (defaults to read-only). */
  readonly callerGrant?: Grant;
  /** The requested grant; may only narrow. */
  readonly requestedGrant?: Grant;
  /** The verbatim args value. */
  readonly args?: unknown;
  /** A stable script id. */
  readonly scriptId?: string;
  /** The trusted project policy (path to afw.policy.yaml, or a grant for tests). */
  readonly projectPolicy: Grant | string;
  /** Extra run-request fields (profile, host-inherited, interaction, ...). */
  readonly extra?: Partial<RunRequest>;
}

/** A runtime that owns one supervisor and starts runs through it. */
export class WorkflowRuntime {
  readonly supervisor: Supervisor;
  private readonly runCapabilities = new Map<string, string>();

  constructor(options: SupervisorOptions) {
    this.supervisor = new Supervisor(options);
  }

  /** Start a run and return a handle. */
  run(script: string, opts: LibraryRunOptions): RunHandle {
    const events = new EventEmitter();
    const request: RunRequest = {
      script,
      scriptId: opts.scriptId ?? "inline",
      args: opts.args ?? null,
      driverId: opts.driverId,
      callerGrant: opts.callerGrant ?? readOnlyGrant(),
      ...(opts.requestedGrant ? { requestedGrant: opts.requestedGrant } : {}),
      ...opts.extra,
    };
    let resolvedRunId = "";
    const promise = this.supervisor.run(request, opts.projectPolicy).then((result) => {
      resolvedRunId = result.runId;
      this.runCapabilities.set(result.runId, result.capabilityToken);
      events.emit("settled", result);
      return result;
    });
    return {
      get runId() {
        return resolvedRunId;
      },
      promise,
      events,
      stop: async () => {
        const result = await promise;
        return this.supervisor.stop(result.runId, result.capabilityToken);
      },
    };
  }
}

/** Convenience: create a runtime and start one run. */
export function run(
  script: string,
  options: SupervisorOptions,
  runOptions: LibraryRunOptions,
): RunHandle {
  return new WorkflowRuntime(options).run(script, runOptions);
}
