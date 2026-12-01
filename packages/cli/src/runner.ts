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
// The receiver verifies the control credential before using a caller's
// `--grant` or recovering a persisted owner token. A child worker's run
// request instead carries a credential issued by the receiving supervisor.

import { readFileSync } from "node:fs";
import * as path from "node:path";
import { runBuild, type BuildCliResult } from "@afw/build";
import {
  ControlError,
  Supervisor,
  readOnlyGrant,
  workspaceWriteGrant,
  digestToken,
  digestsEqual,
  capabilityTemplates,
  EXECUTION_BOUNDARY_DEFERRAL,
  type AgentDriver,
  type Grant,
  type GitRunner,
  type RunResult,
} from "@afw/workflow";
import type { ErrorEnvelope, ProgressCard } from "@afw/schemas";
import { SupervisorClient, type SupervisorDialer, type RunResultView } from "./supervisor-client.ts";
import { formatProgressCard } from "./progress-view.ts";
import { runDoctor, formatDoctorReport, type DoctorInventory } from "./doctor.ts";
import { runGc, formatGcOutcome, type GcRegistry } from "./gc.ts";
import { WatchController, type WatchControl } from "./watch.ts";

/** The two control channels this CLI speaks on; any other value is refused. */
export type CallerChannel = "trusted-control" | "child-worker";

export const CONTROL_SETUP_GUIDANCE =
  "Present the existing credential via AFW_CONTROL_CREDENTIAL. For first-time setup, run " +
  (process.platform === "win32"
    ? "$env:AFW_CONTROL_CREDENTIAL = (afw control-init)"
    : 'export AFW_CONTROL_CREDENTIAL="$(afw control-init)"');

/** Build a typed control refusal (the kit envelope, constructed without @afw/mcp-kit here). */
function controlError(code: string, message: string, remediation: string): ControlError {
  const envelope: ErrorEnvelope = { code, message, remediation, retriable: false };
  return new ControlError(envelope);
}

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
   * Requested route for control verbs. The receiver validates unrecognized
   * channel values at runtime. An omitted route and `trusted-control` both
   * require the control credential. `child-worker` uses the supervisor's
   * parent-bound child credential for run creation.
   */
  readonly callerChannel?: string;
  /** Trusted receiver configuration, provisioned independently of request input. */
  readonly controlCredentialDigest?: string;
  /** False when a worker invocation cannot reach the issuing supervisor. */
  readonly childReceiverAvailable?: boolean;
  /**
   * The worker environment (defaults to `process.env`). The child receiver
   * verifies the presented `AFW_CHILD_CREDENTIAL` against its registry.
   */
  readonly workerEnv?: Record<string, string | undefined>;
  /** stdout / stderr sinks (default: the real streams). */
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
  /**
   * The IPC dialer to the DETACHED supervisor (spec 8.1/8.2). When present, the
   * control verbs route over authenticated IPC — the Phase-1 reroute. When absent,
   * `run/status/resume/stop` fall back to the in-process supervisor (the retained
   * compatibility path for callers not yet migrated to the detached daemon); the
   * detached daemon's concrete OS transport is wired by the wave-4 composition root.
   */
  readonly dialer?: SupervisorDialer;
  /**
   * Supplies a run capability transferred out of band (an inherited private pipe)
   * for a run this CLI did not start. A public client can never recover an owner
   * capability from a run id (section 8.1), so this is the only non-self-started route.
   */
  readonly capabilityProvider?: (runId: string) => string | undefined;
  /** The separate trusted interactive human identity bound to this connection (watch Answer/Approve). */
  readonly humanIdentity?: string;
  /** The registry surface for `afw gc` discovery + lock-protected collection. */
  readonly gcRegistry?: GcRegistry;
  /** The retention window for `afw gc` (ms); a terminal run older than this is a candidate. */
  readonly retentionMs?: number;
  /** The clock for `afw gc` (injected for deterministic tests). */
  readonly now?: number;
  /** The read-only harness inventory for `afw doctor` (never reads credential files). */
  readonly doctorInventory?: DoctorInventory;
  /** A sink for a large `afw result` value, returning a handle; results are summary-first. */
  readonly largeResultSink?: (runId: string, serialized: string) => string;
  /** Pre-scripted `afw watch` controls (injection for deterministic offline tests). */
  readonly watchControls?: readonly WatchControl[];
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
  /** Every value a repeatable flag received, in order (e.g. `--commit a --commit b`). */
  readonly repeated: Record<string, string[]>;
}

/** Parse argv (after the program name). */
export function parseArgs(argv: readonly string[]): ParsedArgs {
  const [command = "", ...rest] = argv;
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const repeated: Record<string, string[]> = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (token.startsWith("--")) {
      const name = token.slice(2);
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[name] = next;
        (repeated[name] ??= []).push(next);
        i += 1;
      } else {
        flags[name] = true;
      }
    } else {
      positionals.push(token);
    }
  }
  return { command, positionals, flags, repeated };
}

/** The `afw` CLI core, holding one supervisor across control verbs. */
export class Cli {
  private readonly deps: CliDeps;
  /**
   * The in-process supervisor, constructed LAZILY only when the retained in-process
   * compatibility path is actually used. When a dialer is injected (the Phase-1
   * reroute), the CLI is a pure IPC client and NEVER constructs an in-process
   * supervisor.
   */
  private lazySupervisor: Supervisor | undefined;
  private readonly callerChannel: string | undefined;
  private readonly controlCredentialDigest: string | undefined;
  private readonly childReceiverAvailable: boolean;
  private readonly capabilities = new Map<string, string>();
  /** The detached-supervisor IPC client, present only when a dialer is injected. */
  private readonly ipcClient: SupervisorClient | undefined;
  /** Serialized result values longer than this are shown summary-first with a handle. */
  private readonly resultInlineLimit = 1024;
  private out = "";
  private err = "";

  constructor(deps: CliDeps) {
    this.deps = deps;
    this.callerChannel = deps.callerChannel;
    this.controlCredentialDigest = deps.controlCredentialDigest;
    this.childReceiverAvailable = deps.childReceiverAvailable ?? true;
    this.ipcClient = deps.dialer
      ? new SupervisorClient({
          dialer: deps.dialer,
          ...(deps.capabilityProvider ? { capabilityProvider: deps.capabilityProvider } : {}),
        })
      : undefined;
  }

  /** The in-process supervisor, constructed on first use (compatibility path only). */
  private get supervisor(): Supervisor {
    return (this.lazySupervisor ??= new Supervisor({
      workRoot: this.deps.workRoot,
      drivers: this.deps.drivers,
      gitRunner: this.deps.gitRunner,
      ...(this.deps.repoDir ? { repoDir: this.deps.repoDir } : {}),
    }));
  }

  /** The worker environment this invocation observes. */
  private workerEnv(): Record<string, string | undefined> {
    return this.deps.workerEnv ?? process.env;
  }

  /** Validate the requested route and authenticate top-level control. */
  private channel(credential: string | undefined): CallerChannel {
    const channel = this.callerChannel;
    if (channel === "child-worker") {
      if (!this.childReceiverAvailable) {
        throw controlError(
          "unsupported-unimplemented",
          "standalone worker CLI control has no connection to the supervisor that issued its credential",
          "use a child receiver connected to the credential-issuing supervisor",
        );
      }
      return channel;
    }
    if (channel !== undefined && channel !== "trusted-control") {
      throw controlError(
        "unknown-channel",
        "the control caller presented an unknown channel; the operation is refused",
        "use the trusted-control or child-worker channel with its corresponding credential",
      );
    }
    const digest = this.controlCredentialDigest;
    if (
      typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest) ||
      typeof credential !== "string" || !credential ||
      !digestsEqual(digest, digestToken(credential))
    ) {
      throw controlError(
        "control-unauthorized",
        "the receiver could not verify a control credential; the operation is refused",
        CONTROL_SETUP_GUIDANCE,
      );
    }
    return "trusted-control";
  }

  /**
   * The run capability for a control verb. Held in memory for a run THIS CLI started,
   * else a capability transferred to it out of band (an inherited private pipe). It is
   * NEVER recovered from the run id — knowing the id is not authority, and a persisted
   * owner token is no longer written or read (spec 8.1). A caller that did not start a
   * run, and holds no transferred capability, is refused.
   */
  private tokenFor(runId: string, _channel: CallerChannel): string | undefined {
    return this.capabilities.get(runId) ?? this.deps.capabilityProvider?.(runId);
  }

  /** The underlying supervisor (for tests that drive child runs / MCP handlers). */
  supervisorInstance(): Supervisor {
    return this.supervisor;
  }

  /** The run capability the CLI holds for a run it started (in-process or over IPC). */
  capabilityFor(runId: string): string | undefined {
    return this.capabilities.get(runId) ?? this.ipcClient?.capabilityFor(runId);
  }

  private write(line: string): void {
    this.out += `${line}\n`;
    (this.deps.stdout ?? ((s: string) => process.stdout.write(`${s}\n`)))(line);
  }

  private writeErr(line: string, controlCredential?: string): void {
    const workerCredential = this.workerEnv()["AFW_CHILD_CREDENTIAL"];
    let safe = line;
    for (const credential of [workerCredential, controlCredential]) {
      if (typeof credential === "string" && credential) {
        safe = safe.replaceAll(credential, "***redacted***");
      }
    }
    this.err += `${safe}\n`;
    (this.deps.stderr ?? ((s: string) => process.stderr.write(`${s}\n`)))(safe);
  }

  /** Execute one invocation, verifying the separately presented control credential when required. */
  async exec(argv: readonly string[], controlCredential?: string): Promise<CliResult> {
    this.out = "";
    this.err = "";
    const parsed = parseArgs(argv);
    let code: number;
    try {
      code = await this.dispatch(parsed, controlCredential);
    } catch (err) {
      if (err instanceof ControlError) {
        this.writeErr(`error: ${err.envelope.code}: ${err.envelope.message}`, controlCredential);
        this.writeErr(`remediation: ${err.envelope.remediation}`, controlCredential);
        code = 1;
      } else {
        this.writeErr(`error: ${String(err)}`, controlCredential);
        code = 1;
      }
    }
    return { code, out: this.out, err: this.err };
  }

  private async dispatch(parsed: ParsedArgs, credential: string | undefined): Promise<number> {
    switch (parsed.command) {
      case "build":
        return this.cmdBuild(parsed);
      case "doctor":
        return this.cmdDoctor();
      case "gc":
        return this.cmdGc();
      case "probe:capabilities":
        return this.cmdProbe();
      // The control verbs reroute over authenticated IPC to the detached supervisor
      // when a dialer is injected (the Phase-1 reroute); otherwise they use the
      // retained in-process path for callers not yet migrated to the daemon.
      case "run":
        return this.ipcClient
          ? this.cmdRunIpc(parsed, this.ipcChannel(), credential)
          : this.cmdRun(parsed, this.channel(credential));
      case "status":
        return this.ipcClient
          ? this.cmdStatusIpc(parsed, this.ipcChannel())
          : this.cmdStatus(parsed, this.channel(credential));
      case "resume":
        return this.ipcClient
          ? this.cmdResumeIpc(parsed, this.ipcChannel())
          : this.cmdResume(parsed, this.channel(credential));
      case "stop":
        return this.ipcClient
          ? this.cmdStopIpc(parsed, this.ipcChannel())
          : this.cmdStop(parsed, this.channel(credential));
      case "result":
        return this.cmdResultIpc(parsed, this.ipcChannel());
      case "answer":
        return this.cmdAnswer(parsed, this.ipcChannel());
      case "approve":
        return this.cmdApprove(parsed, this.ipcChannel());
      case "watch":
        return this.cmdWatch(parsed, this.ipcChannel());
      case "merge":
        return this.cmdMerge(parsed, this.ipcChannel());
      default:
        this.writeErr(
          `unknown command "${parsed.command}". Commands: build, control-init, run, status, ` +
            `result, stop, resume, answer, approve, watch, merge, doctor, gc, probe:capabilities`,
        );
        return 2;
    }
  }

  /** The IPC-client surface (built only when a dialer is injected). */
  private requireIpc(): SupervisorClient {
    if (!this.ipcClient) {
      throw controlError(
        "no-detached-supervisor",
        "this command requires a connection to the detached supervisor, but no IPC dialer is wired",
        "wire the detached-supervisor IPC dialer (the wave-4 composition root) and retry",
      );
    }
    return this.ipcClient;
  }

  /**
   * Classify the control channel for the IPC path WITHOUT verifying the credential
   * locally: authority is derived at the receiver (section 7.6). A child-worker with
   * no reachable receiver, and any unknown channel, are refused here as input errors.
   */
  private ipcChannel(): CallerChannel {
    const channel = this.callerChannel;
    if (channel === "child-worker") {
      if (!this.childReceiverAvailable) {
        throw controlError(
          "unsupported-unimplemented",
          "standalone worker CLI control has no connection to the supervisor that issued its credential",
          "use a child receiver connected to the credential-issuing supervisor",
        );
      }
      return channel;
    }
    if (channel !== undefined && channel !== "trusted-control") {
      throw controlError(
        "unknown-channel",
        "the control caller presented an unknown channel; the operation is refused",
        "use the trusted-control or child-worker channel with its corresponding credential",
      );
    }
    return "trusted-control";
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

  private async cmdRun(parsed: ParsedArgs, channel: CallerChannel): Promise<number> {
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

    let result: RunResult;
    if (channel === "child-worker") {
      const childCredential = this.workerEnv()["AFW_CHILD_CREDENTIAL"];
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

  private cmdStatus(parsed: ParsedArgs, channel: CallerChannel): number {
    const runId = parsed.positionals[0];
    if (!runId) {
      this.writeErr("afw status requires a run id");
      return 2;
    }
    // Held in memory, or read from durable state over the same-user control
    // channel, so a separate client can read a run it did not start.
    const token = this.tokenFor(runId, channel);
    if (!token) {
      this.writeErr(`no run capability held for ${runId}; status is refused`);
      return 1;
    }
    const card = this.supervisor.status(runId, token);
    this.write(JSON.stringify(card));
    return 0;
  }

  private async cmdResume(parsed: ParsedArgs, channel: CallerChannel): Promise<number> {
    const runId = parsed.positionals[0];
    if (!runId) {
      this.writeErr("afw resume requires a run id");
      return 2;
    }
    const token = this.tokenFor(runId, channel);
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

  private async cmdStop(parsed: ParsedArgs, channel: CallerChannel): Promise<number> {
    const runId = parsed.positionals[0];
    if (!runId) {
      this.writeErr("afw stop requires a run id");
      return 2;
    }
    const token = this.tokenFor(runId, channel);
    if (!token) {
      this.writeErr(`no run capability held for ${runId}; stop is refused`);
      return 1;
    }
    const result = await this.supervisor.stop(runId, token);
    this.write(`stop ${runId}: ${result.stopped ? "stopped" : "not running"}`);
    return 0;
  }

  // --- The Phase-1 reroute: control verbs over authenticated IPC (spec 8.2) -----

  private async cmdRunIpc(parsed: ParsedArgs, channel: CallerChannel, credential: string | undefined): Promise<number> {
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
    // `--grant` may only NARROW; the receiver derives the ceiling and intersects.
    const requestedGrant = grantFromFlag(grantFlag);
    const client = this.requireIpc();
    const base = { script: source, scriptId: path.basename(scriptPath), driverId, args: null, requestedGrant };
    // Immediate run-id reply; the capability is delivered on the private descriptor.
    const created =
      channel === "child-worker"
        ? await client.createChild(
            { parentRunId: this.workerEnv()["AFW_PARENT_RUN_ID"] ?? "", ...base },
            this.workerEnv()["AFW_CHILD_CREDENTIAL"],
          )
        : await client.createRun(base, credential);
    this.write(`run ${created.runId}: created`);
    return 0;
  }

  private async cmdStatusIpc(parsed: ParsedArgs, _channel: CallerChannel): Promise<number> {
    const runId = parsed.positionals[0];
    if (!runId) {
      this.writeErr("afw status requires a run id");
      return 2;
    }
    const card = await this.requireIpc().status(runId);
    this.write(formatProgressCard(card));
    return 0;
  }

  private async cmdResultIpc(parsed: ParsedArgs, _channel: CallerChannel): Promise<number> {
    const runId = parsed.positionals[0];
    if (!runId) {
      this.writeErr("afw result requires a run id");
      return 2;
    }
    const wait = parsed.flags["wait"] === true;
    const view = await this.requireIpc().result(runId, {
      wait,
      ...(wait ? { onProgress: (card: ProgressCard) => this.write(formatProgressCard(card)) } : {}),
    });
    return this.renderResult(view);
  }

  private async cmdStopIpc(parsed: ParsedArgs, _channel: CallerChannel): Promise<number> {
    const runId = parsed.positionals[0];
    if (!runId) {
      this.writeErr("afw stop requires a run id");
      return 2;
    }
    const { stopped } = await this.requireIpc().stop(runId);
    this.write(`stop ${runId}: ${stopped ? "stopped" : "not running"}`);
    return 0;
  }

  private async cmdResumeIpc(parsed: ParsedArgs, _channel: CallerChannel): Promise<number> {
    const runId = parsed.positionals[0];
    if (!runId) {
      this.writeErr("afw resume requires a run id");
      return 2;
    }
    const scriptFlag = parsed.flags["script"];
    let revised: string | undefined;
    if (typeof scriptFlag === "string") {
      revised = readFileSync(path.resolve(scriptFlag), "utf8");
    } else if (scriptFlag === true) {
      this.writeErr("afw resume --script requires a revised script path");
      return 2;
    }
    const view = await this.requireIpc().resume(runId, revised);
    this.write(`resume ${view.runId}: ${view.status}${revised !== undefined ? " (revised script)" : ""}`);
    if (view.error !== undefined) this.writeErr(`resume error: ${view.error}`);
    return view.status === "completed" || view.status === "blocked" ? 0 : 1;
  }

  private async cmdAnswer(parsed: ParsedArgs, _channel: CallerChannel): Promise<number> {
    const runId = parsed.positionals[0];
    if (!runId) {
      this.writeErr("afw answer requires a run id");
      return 2;
    }
    const opId = parsed.flags["op"];
    const revision = parsed.flags["revision"];
    if (typeof opId !== "string" || typeof revision !== "string") {
      this.writeErr("afw answer requires --op <opId> and --revision <rev>");
      return 2;
    }
    const human = this.deps.humanIdentity?.trim();
    if (!human) {
      this.writeErr("afw answer requires a trusted interactive human identity bound to this connection");
      return 2;
    }
    const outcome = await this.requireIpc().answer(
      { runId, opId, revision, answer: this.parseJsonFlag(parsed.flags["answer"]) },
      human,
    );
    this.write(`answer ${runId} op ${opId}: ${outcome.outcome}`);
    return 0;
  }

  private async cmdApprove(parsed: ParsedArgs, _channel: CallerChannel): Promise<number> {
    const runId = parsed.positionals[0];
    if (!runId) {
      this.writeErr("afw approve requires a run id");
      return 2;
    }
    const opId = parsed.flags["op"];
    const revision = parsed.flags["revision"];
    if (typeof opId !== "string" || typeof revision !== "string") {
      this.writeErr("afw approve requires --op <opId> and --revision <rev>");
      return 2;
    }
    const human = this.deps.humanIdentity?.trim();
    if (!human) {
      this.writeErr("afw approve requires a trusted interactive human identity bound to this connection");
      return 2;
    }
    const decision = parsed.flags["deny"] === true ? "deny" : "approve";
    const outcome = await this.requireIpc().approve({ runId, opId, revision, decision }, human);
    this.write(`approve ${runId} op ${opId}: ${outcome.outcome}`);
    return 0;
  }

  private async cmdWatch(parsed: ParsedArgs, _channel: CallerChannel): Promise<number> {
    const runId = parsed.positionals[0];
    if (!runId) {
      this.writeErr("afw watch requires a run id");
      return 2;
    }
    const client = this.requireIpc();
    const controller = new WatchController({
      client,
      runId,
      write: (line: string) => this.write(line),
      ...(this.deps.humanIdentity ? { humanIdentity: this.deps.humanIdentity } : {}),
    });
    // Stream the live tree; the waiting result resolves when the run settles. The waiting
    // promise is OBSERVED immediately, so a control that throws (for example a decision
    // for the wrong run) never leaves its rejection unhandled; the control's error is
    // what the command reports.
    const waiting = client.result(runId, { wait: true, onProgress: (card) => controller.renderCard(card) });
    waiting.catch(() => undefined);
    for (const control of this.deps.watchControls ?? []) await controller.dispatch(control);
    const view = await waiting;
    this.write(`watch ${runId}: ${view.status}`);
    return view.status === "completed" || view.status === "blocked" ? 0 : 1;
  }

  /**
   * `afw merge <run> --commit <id> [--commit <id> ...] --into <ref> [--base <commit>]`
   * (spec 7.3 step 5): the explicit merge of EXACTLY the named verified commit ids into
   * the destination branch. The integration base defaults to the destination's current
   * tip (the receiver publishes only by a conditional update from that base and rechecks
   * every receipt against it); a new destination needs `--base`. Never a branch name.
   */
  private async cmdMerge(parsed: ParsedArgs, _channel: CallerChannel): Promise<number> {
    const runId = parsed.positionals[0];
    const commits = parsed.repeated["commit"] ?? [];
    const into = parsed.flags["into"];
    if (!runId || commits.length === 0 || typeof into !== "string" || parsed.positionals.length !== 1) {
      this.writeErr("Usage: afw merge <run> --commit <id> [--commit <id> ...] --into <ref> [--base <commit>]");
      return 2;
    }
    let base = typeof parsed.flags["base"] === "string" ? parsed.flags["base"] : undefined;
    if (base === undefined) {
      const ref = into.startsWith("refs/") ? into : `refs/heads/${into}`;
      const tip = await this.deps.gitRunner.run(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
        this.deps.repoDir ?? this.deps.workRoot).catch(() => undefined);
      base = tip && tip.code === 0 ? tip.stdout.trim() : undefined;
    }
    if (!base) {
      this.writeErr("afw merge requires --base <commit> when the destination branch does not exist yet");
      return 2;
    }
    const reply = await this.requireIpc().merge({ runId, commitIds: commits, destination: into, expectedIntegrationBase: base });
    if (reply.merged) {
      this.write(`merge ${runId}: merged ${commits.length} verified commit(s) into ${reply.destination} at ${reply.commit}`);
      return 0;
    }
    this.writeErr(`merge ${runId}: refused (${reply.code}): ${reply.reason}`);
    return 1;
  }

  private renderResult(view: RunResultView): number {
    this.write(`result ${view.runId}: ${view.status}`);
    // The run's relayed log lines (spec 5 F31), already redacted at the receiver.
    for (const line of view.logs ?? []) this.write(`  log: ${line.map((part) => typeof part === "string" ? part : JSON.stringify(part)).join(" ")}`);
    if (view.error !== undefined) {
      this.writeErr(`result error: ${view.error}`);
    } else {
      this.renderResultValue(view);
    }
    if (view.blockedOps && view.blockedOps.length > 0) {
      this.write(`  blocked ops: ${view.blockedOps.join(", ")}`);
    }
    return view.status === "completed" || view.status === "blocked" ? 0 : 1;
  }

  /** Summary-first result rendering: inline when small, a handle when large (house style). */
  private renderResultValue(view: RunResultView): void {
    if (!("value" in view) || view.value === undefined) {
      this.write("  value: (none)");
      return;
    }
    const serialized = JSON.stringify(view.value) ?? "undefined";
    if (serialized.length > this.resultInlineLimit) {
      // The default handle is the authenticated, capability+grant-checked retrieval
      // itself: the supervisor persists the inspected terminal value, so `afw result`
      // (presenting the run capability) retrieves the full bytes — not an invented id
      // with no backing lookup.
      const handle = this.deps.largeResultSink
        ? this.deps.largeResultSink(view.runId, serialized)
        : `afw result ${view.runId} (present the run capability)`;
      this.write(`  value: ${serialized.length} bytes (summary-first) — full value at handle ${handle}`);
    } else {
      this.write(`  value: ${serialized}`);
    }
  }

  private parseJsonFlag(flag: string | boolean | undefined): unknown {
    if (typeof flag !== "string") return undefined;
    try {
      return JSON.parse(flag);
    } catch {
      return flag;
    }
  }

  private async cmdDoctor(): Promise<number> {
    if (!this.deps.doctorInventory) {
      this.writeErr("afw doctor requires a harness inventory");
      return 2;
    }
    const report = await runDoctor(this.deps.doctorInventory);
    this.write(formatDoctorReport(report));
    return 0;
  }

  private async cmdGc(): Promise<number> {
    if (!this.deps.gcRegistry) {
      this.writeErr("afw gc requires a run registry");
      return 2;
    }
    const outcome = await runGc(this.deps.gcRegistry, {
      retentionMs: this.deps.retentionMs ?? 0,
      ...(this.deps.now !== undefined ? { now: this.deps.now } : {}),
    });
    this.write(formatGcOutcome(outcome));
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
