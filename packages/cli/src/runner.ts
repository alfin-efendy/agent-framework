// The minimal `afw` CLI core (spec section 9.4).
//
// The control verbs for the proof are **run · status · resume · stop**, plus
// `build` / `build --check` (delegating to `@afw/build`) and
// `probe:capabilities`. This module is the testable core: argument parsing and
// the command handlers over an injected supervisor, drivers, git runner, build
// delegate and IO, so the unit tests drive it offline with the `fake` driver and
// a git test double. The executable entry (`cli.ts`) wires the real
// dependencies and the work-root contract.
//
// A user-invoked CLI is the trusted control channel: its `--grant` is the
// caller's own grant evidence. The CLI holds the run capability the supervisor
// minted for each run it started, so `status`/`resume`/`stop` present it; a
// control operation without it is refused by the supervisor.

import { readFileSync } from "node:fs";
import * as path from "node:path";
import { runBuild, type BuildCliResult } from "@afw/build";
import {
  ControlError,
  Supervisor,
  readOnlyGrant,
  workspaceWriteGrant,
  capabilityTemplates,
  EXECUTION_BOUNDARY_DEFERRAL,
  type AgentDriver,
  type Grant,
  type GitRunner,
  type RunResult,
} from "@afw/workflow";

/** The grant a `--grant` flag selects. */
export type GrantFlag = "read-only" | "workspace-write";

/** Dependencies the CLI core runs against. */
export interface CliDeps {
  /** The external work root. */
  readonly workRoot: string;
  /** The trusted project policy (path to `afw.policy.yaml`, or a grant for tests). */
  readonly projectPolicy: Grant | string;
  /** The drivers available by id. */
  readonly drivers: Record<string, AgentDriver>;
  /** The git runner backing the worktree manager. */
  readonly gitRunner: GitRunner;
  /** The trusted project repository worktrees are cut from (the resolved repo root). */
  readonly repoDir?: string;
  /** The default driver id for `afw run` when `--driver` is omitted. */
  readonly defaultDriverId?: string;
  /** The build delegate (defaults to `@afw/build`'s `runBuild`). */
  readonly buildFn?: (opts: Parameters<typeof runBuild>[0]) => BuildCliResult;
  /** Paths for `afw build`. */
  readonly sourceDir?: string;
  readonly targetsDir?: string;
  readonly tempDir?: string;
  /**
   * The worker environment this invocation observes (defaults to `process.env`).
   * When it carries `AFW_CHILD_CREDENTIAL`, the CLI is running as a confined
   * worker, so `afw run` routes through the child-creation endpoint instead of
   * treating `--grant` as fresh initial-caller authority (section 9.4).
   */
  readonly workerEnv?: Record<string, string | undefined>;
  /** stdout / stderr sinks (default: the real streams). */
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
}

/** The result of one CLI invocation. */
export interface CliResult {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

function grantFromFlag(flag: GrantFlag): Grant {
  return flag === "workspace-write" ? workspaceWriteGrant() : readOnlyGrant();
}

/** Parse the control-verb argv into a command and flags. */
export interface ParsedArgs {
  readonly command: string;
  readonly positionals: string[];
  readonly flags: Record<string, string | boolean>;
}

/** Parse argv (after the program name). */
export function parseArgs(argv: readonly string[]): ParsedArgs {
  const [command = "", ...rest] = argv;
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (token.startsWith("--")) {
      const name = token.slice(2);
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[name] = next;
        i += 1;
      } else {
        flags[name] = true;
      }
    } else {
      positionals.push(token);
    }
  }
  return { command, positionals, flags };
}

/** The `afw` CLI core, holding one supervisor across control verbs. */
export class Cli {
  private readonly deps: CliDeps;
  private readonly supervisor: Supervisor;
  private readonly capabilities = new Map<string, string>();
  private out = "";
  private err = "";

  constructor(deps: CliDeps) {
    this.deps = deps;
    this.supervisor = new Supervisor({
      workRoot: deps.workRoot,
      drivers: deps.drivers,
      gitRunner: deps.gitRunner,
      ...(deps.repoDir ? { repoDir: deps.repoDir } : {}),
    });
  }

  /** The worker environment this invocation observes. */
  private workerEnv(): Record<string, string | undefined> {
    return this.deps.workerEnv ?? process.env;
  }

  /** The run capability held in memory, else the persisted same-user owner token. */
  private tokenFor(runId: string): string | undefined {
    return this.capabilities.get(runId) ?? this.supervisor.ownerToken(runId);
  }

  /** The underlying supervisor (for tests that drive child runs / MCP handlers). */
  supervisorInstance(): Supervisor {
    return this.supervisor;
  }

  /** The run capability the CLI holds for a run it started. */
  capabilityFor(runId: string): string | undefined {
    return this.capabilities.get(runId);
  }

  private write(line: string): void {
    this.out += `${line}\n`;
    (this.deps.stdout ?? ((s: string) => process.stdout.write(`${s}\n`)))(line);
  }

  private writeErr(line: string): void {
    this.err += `${line}\n`;
    (this.deps.stderr ?? ((s: string) => process.stderr.write(`${s}\n`)))(line);
  }

  /** Execute one invocation. Returns the exit code and captured output. */
  async exec(argv: readonly string[]): Promise<CliResult> {
    this.out = "";
    this.err = "";
    const parsed = parseArgs(argv);
    let code: number;
    try {
      code = await this.dispatch(parsed);
    } catch (err) {
      if (err instanceof ControlError) {
        this.writeErr(`error: ${err.envelope.code}: ${err.envelope.message}`);
        this.writeErr(`remediation: ${err.envelope.remediation}`);
        code = 1;
      } else {
        this.writeErr(`error: ${String(err)}`);
        code = 1;
      }
    }
    return { code, out: this.out, err: this.err };
  }

  private async dispatch(parsed: ParsedArgs): Promise<number> {
    switch (parsed.command) {
      case "build":
        return this.cmdBuild(parsed);
      case "run":
        return this.cmdRun(parsed);
      case "status":
        return this.cmdStatus(parsed);
      case "resume":
        return this.cmdResume(parsed);
      case "stop":
        return this.cmdStop(parsed);
      case "probe:capabilities":
        return this.cmdProbe();
      default:
        this.writeErr(
          `unknown command "${parsed.command}". Commands: build, run, status, resume, stop, probe:capabilities`,
        );
        return 2;
    }
  }

  private cmdBuild(parsed: ParsedArgs): number {
    const buildFn = this.deps.buildFn ?? runBuild;
    const check = parsed.flags["check"] === true;
    if (!this.deps.sourceDir || !this.deps.targetsDir) {
      this.writeErr("afw build requires a plugin source directory and a targets directory");
      return 2;
    }
    const result = buildFn({
      check,
      sourceDir: this.deps.sourceDir,
      targetsDir: this.deps.targetsDir,
      ...(this.deps.tempDir ? { tempDir: this.deps.tempDir } : {}),
    });
    (result.ok ? this.write : this.writeErr).call(this, result.summary);
    return result.code;
  }

  private async cmdRun(parsed: ParsedArgs): Promise<number> {
    const scriptPath = parsed.positionals[0];
    if (!scriptPath) {
      this.writeErr("afw run requires a script path");
      return 2;
    }
    const grantFlag = (parsed.flags["grant"] as GrantFlag | undefined) ?? "read-only";
    if (grantFlag !== "read-only" && grantFlag !== "workspace-write") {
      this.writeErr(`--grant must be read-only or workspace-write, got "${String(grantFlag)}"`);
      return 2;
    }
    const driverId =
      (parsed.flags["driver"] as string | undefined) ?? this.deps.defaultDriverId ?? "claude-cli";
    const source = readFileSync(path.resolve(scriptPath), "utf8");
    const callerGrant = grantFromFlag(grantFlag);

    // A confined worker (child credential present in its environment) is NOT a
    // fresh initial caller: its `afw run` routes through the child-creation
    // endpoint presenting that credential, so `--grant` cannot grant it fresh
    // authority — the child ceiling is the parent's (section 9.4).
    const childCredential = this.workerEnv()["AFW_CHILD_CREDENTIAL"];
    let result: RunResult;
    if (childCredential) {
      result = await this.supervisor.createChildRun(
        childCredential,
        {
          script: source,
          scriptId: path.basename(scriptPath),
          args: null,
          driverId,
          requestedGrant: callerGrant,
        },
        this.deps.projectPolicy,
      );
    } else {
      result = await this.supervisor.run(
        {
          script: source,
          scriptId: path.basename(scriptPath),
          args: null,
          driverId,
          callerGrant,
          requestedGrant: callerGrant,
        },
        this.deps.projectPolicy,
      );
    }
    this.capabilities.set(result.runId, result.capabilityToken);
    this.write(`run ${result.runId}: ${result.status} (grant ${result.resolvedGrant.level})`);
    return result.status === "completed" ? 0 : 1;
  }

  private cmdStatus(parsed: ParsedArgs): number {
    const runId = parsed.positionals[0];
    if (!runId) {
      this.writeErr("afw status requires a run id");
      return 2;
    }
    // Held in memory, or read from durable state over the same-user control
    // channel, so a separate client can read a run it did not start.
    const token = this.tokenFor(runId);
    if (!token) {
      this.writeErr(`no run capability held for ${runId}; status is refused`);
      return 1;
    }
    const card = this.supervisor.status(runId, token);
    this.write(JSON.stringify(card));
    return 0;
  }

  private async cmdResume(parsed: ParsedArgs): Promise<number> {
    const runId = parsed.positionals[0];
    if (!runId) {
      this.writeErr("afw resume requires a run id");
      return 2;
    }
    const token = this.tokenFor(runId);
    if (!token) {
      this.writeErr(`no run capability held for ${runId}; resume is refused`);
      return 1;
    }
    // A real, client-independent resume: the supervisor reconstructs the run
    // request from durable state, takes the run lock, and replays strict-prefix.
    const result = await this.supervisor.resume(runId, token, this.deps.projectPolicy);
    this.capabilities.set(result.runId, result.capabilityToken);
    this.write(`resume ${result.runId}: ${result.status} (grant ${result.resolvedGrant.level})`);
    return result.status === "completed" || result.status === "blocked" ? 0 : 1;
  }

  private async cmdStop(parsed: ParsedArgs): Promise<number> {
    const runId = parsed.positionals[0];
    if (!runId) {
      this.writeErr("afw stop requires a run id");
      return 2;
    }
    const token = this.tokenFor(runId);
    if (!token) {
      this.writeErr(`no run capability held for ${runId}; stop is refused`);
      return 1;
    }
    const result = await this.supervisor.stop(runId, token);
    this.write(`stop ${runId}: ${result.stopped ? "stopped" : "not running"}`);
    return 0;
  }

  private cmdProbe(): number {
    // Phase 0 standalone: the reproducible capability probe runs on the
    // designated Windows runner (T11). Offline, the CLI reports the shipped
    // templates (every state `untested`) and the execution-boundary deferral,
    // never claiming an observed capability it has not probed.
    const templates = capabilityTemplates();
    this.write(
      `probe:capabilities (offline): ${Object.keys(templates).join(", ")} — states untested until probed on the Windows runner`,
    );
    this.write(EXECUTION_BOUNDARY_DEFERRAL);
    for (const [id, record] of Object.entries(templates)) {
      this.write(`${id}: structuredOutput=${record.structuredOutput} state=${record.states.structuredOutput}`);
    }
    return 0;
  }
}
