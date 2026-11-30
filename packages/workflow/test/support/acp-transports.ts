import { randomUUID } from "node:crypto";
import { RESULT_TOOL_NAME, type ResultToolDescriptor, type SubmitResult } from "../../src/structured/result-tool.ts";
import { WorkerBroker } from "../../src/contracts/broker.ts";
import type { Grant } from "../../src/permissions/grant.ts";
import type { AttemptBinding, DispatchRequest, DriverContext } from "../../src/drivers/types.ts";
import type {
  AcpTransport, AcpPromptReply, AcpPromptHooks, AcpConfigWant, AcpConfigResult, AcpConfigOffer,
  AcpPermissionBroker, AcpPermissionRequest, PermissionDecision
} from "../../src/drivers/acp-generic.ts";
import type { OpenCodeRouteName } from "../../src/drivers/opencode.ts";
import type { HermesRouteName } from "../../src/drivers/hermes.ts";
import { routeContext } from "./route-evidence.ts";

const endpoints = new Map<string, { broker: WorkerBroker<object>; connection: object }>();
export function acpContext(transport: AcpTransport, req: DispatchRequest, rung: "tool" | "repair", driver = "acp-generic", mode = transport.route ?? "acp-peer"): DriverContext {
  const connection = {};
  const endpoint = "http://127.0.0.1/" + randomUUID();
  const owner = { runId: req.runId, stepId: req.stepId, attemptId: req.attemptId, workerId: randomUUID(), grant: req.grant };
  const broker = new WorkerBroker(endpoint, owner, ["result-tool"], peer => peer === connection ? owner : undefined);
  endpoints.set(endpoint, { broker, connection });
  return { ...routeContext(driver, mode, rung, req.model, req.effort), broker };
}
export function listedTools(endpoint: string): string[] {
  const worker = endpoints.get(endpoint);
  return worker ? worker.broker.list(worker.connection).map(tool => tool.name) : [];
}
export async function submitTool(endpoint: string, input: unknown): Promise<SubmitResult> {
  const worker = endpoints.get(endpoint);
  if (!worker) throw new Error("Missing installed endpoint");
  return await worker.broker.invoke(worker.connection, RESULT_TOOL_NAME, input) as SubmitResult;
}
type ScriptedReply = { kind: "text"; text: string } | { kind: "result-tool"; envelope: import("../../src/structured/result-tool.ts").ResultEnvelope };
/** A scripted ACP transport for offline tests (no negotiation; minimal wire). */
export class ScriptedAcpTransport implements AcpTransport {
  /** Scripted: no real process is launched, so the driver counts as in-process. */
  readonly launch = "scripted" as const;
  readonly route: string = "acp-peer";
  private endpoint: string | undefined;
  readonly events: string[] = [];
  /** Tools the live `tools/list` probe reports (authoritative). */
  private readonly toolsListed: boolean;
  /** Tools the `session/new` response advertises (NOT authoritative). */
  private readonly sessionAdvertises: boolean;
  private readonly replyFor: (req: DispatchRequest) => ScriptedReply;
  private sessionCounter = 0;

  constructor(opts: {
    /** Whether the live `tools/list` probe reports the tool (default = toolsPresent). */
    toolsPresent?: boolean;
    /** Whether `tools/list` reports it; overrides `toolsPresent` when set. */
    toolsListed?: boolean;
    /** Whether `session/new` advertises it; overrides `toolsPresent` when set. */
    sessionAdvertises?: boolean;
    reply: (req: DispatchRequest) => ScriptedReply;
  }) {
    const base = opts.toolsPresent ?? true;
    this.toolsListed = opts.toolsListed ?? base;
    this.sessionAdvertises = opts.sessionAdvertises ?? base;
    this.replyFor = opts.reply;
  }

  async sessionNew(
    descriptor: ResultToolDescriptor | undefined,
    req: DispatchRequest,
  ): Promise<{ sessionId: string; reportedTools: string[] }> {
    this.endpoint = descriptor?.endpoint;
    this.sessionCounter += 1;
    this.events.push(
      descriptor
        ? `session/new injected=${descriptor.name} scope=${descriptor.scope.attemptId}`
        : `session/new scope=${req.attemptId}`,
    );
    return {
      sessionId: "acp-session-1",
      reportedTools: descriptor && this.sessionAdvertises ? [descriptor.name] : [],
    };
  }

  async setConfigOption(_sessionId: string, want: AcpConfigWant): Promise<AcpConfigResult> { return { applied: true, ...want }; }

  async toolsList(sessionId: string): Promise<string[]> {
    this.events.push(`tools/list ${sessionId}`);
    return this.toolsListed && this.endpoint ? listedTools(this.endpoint) : [];
  }

  async prompt(sessionId: string, req: DispatchRequest, _hooks?: AcpPromptHooks): Promise<AcpPromptReply> {
    this.events.push(`prompt ${sessionId} attempt=${req.attemptId}`);
    const reply = this.replyFor(req);
    if (reply.kind === "result-tool" && this.endpoint) await submitTool(this.endpoint, reply.envelope);
    return { ...reply, sessionId, turnId: String(this.events.length) };
  }
}

/** Options for the reusable recording ACP transport. */
export interface RecordingAcpTransportOptions {
  /** The advertised model/effort categories; defaults to exactly the requested pair. */
  readonly offer?: AcpConfigOffer;
  /** An override of the `session/set_config_option` confirmation behaviour. */
  readonly confirm?: (want: AcpConfigWant) => AcpConfigResult;
  /** Whether `tools/list` reports the injected result tool (default true). */
  readonly toolAvailable?: boolean;
  /** The provider's reply once the turn runs (default a short text). */
  readonly reply?: (req: DispatchRequest) => ScriptedReply;
  /** The ACP session id this transport reports. */
  readonly sessionId?: string;
  /** A label prefix for recorded wire controls (route-specific). */
  readonly controlLabel?: string;
  readonly route?: string;
}

/**
 * A recording ACP transport that asserts the actual negotiated controls and prompt
 * count (spec 3.2 "How it is tested"). It implements the negotiation seam so the
 * `setting-unsupported` refusal and the confirmed-control success are exercised
 * offline. Concrete driver files subclass it to record route-specific wire controls.
 */
export class RecordingAcpTransport implements AcpTransport {
  readonly launch = "scripted" as const;
  readonly events: string[] = [];
  /** The actual outbound model/effort controls the driver had the peer apply. */
  readonly wireControls: string[] = [];
  /** The number of prompts sent (zero on a pre-prompt refusal). */
  prompts = 0;
  protected readonly opts: RecordingAcpTransportOptions;
  readonly route: string;
  private endpoint: string | undefined;

  constructor(opts: RecordingAcpTransportOptions = {}) {
    this.opts = opts;
    this.route = opts.route ?? "acp-peer";
  }

  protected sessionId(): string {
    return this.opts.sessionId ?? "acp-recording-1";
  }

  protected toolAvailable(): boolean {
    return this.opts.toolAvailable ?? true;
  }

  async sessionNew(
    descriptor: ResultToolDescriptor | undefined,
    req: DispatchRequest,
  ): Promise<{ sessionId: string; reportedTools: string[] }> {
    this.endpoint = descriptor?.endpoint;
    this.events.push(`session/new${descriptor ? ` injected=${descriptor.name}` : ""} scope=${req.attemptId}`);
    return {
      sessionId: this.sessionId(),
      reportedTools: descriptor && this.toolAvailable() ? [descriptor.name] : [],
    };
  }

  async toolsList(sessionId: string): Promise<string[]> {
    this.events.push(`tools/list ${sessionId}`);
    return this.toolAvailable() && this.endpoint ? listedTools(this.endpoint) : [];
  }

  async configOffer(_sessionId: string, req: DispatchRequest): Promise<AcpConfigOffer> {
    return this.opts.offer ?? { models: [req.model], efforts: [req.effort] };
  }

  async setConfigOption(
    _sessionId: string,
    want: AcpConfigWant,
    req: DispatchRequest,
  ): Promise<AcpConfigResult> {
    const result = this.opts.confirm ? this.opts.confirm(want) : this.defaultConfirm(want);
    if (result.applied) this.wireControls.push(this.formatControl(result, req));
    else this.events.push(`set_config_option rejected model=${want.model} effort=${want.effort}`);
    return result;
  }

  protected defaultConfirm(want: AcpConfigWant): AcpConfigResult {
    const offer = this.opts.offer;
    if (offer && (!offer.models.includes(want.model) || !offer.efforts.includes(want.effort))) {
      return { applied: false, reason: `peer does not advertise model '${want.model}' effort '${want.effort}'` };
    }
    return { applied: true, model: want.model, effort: want.effort };
  }

  /** Format one recorded wire control; subclasses override for route-specific encodings. */
  protected formatControl(
    applied: { readonly model: string; readonly effort: string },
    _req: DispatchRequest,
  ): string {
    return `${this.opts.controlLabel ?? "session/set_config_option"} model=${applied.model} effort=${applied.effort}`;
  }

  async prompt(sessionId: string, req: DispatchRequest, _hooks?: AcpPromptHooks): Promise<AcpPromptReply> {
    this.prompts += 1;
    this.events.push(`prompt ${sessionId} attempt=${req.attemptId}`);
    const reply = (this.opts.reply ?? (() => ({ kind: "text" as const, text: "ok" })))(req);
    if (reply.kind === "result-tool" && this.endpoint) await submitTool(this.endpoint, reply.envelope);
    return { ...reply, sessionId, turnId: String(this.prompts) };
  }
}

/** Options for the recording ACP permission transport. */
export interface RecordingAcpPermissionOptions {
  /** The shared clock (ms) the driver's broker reads. */
  readonly now: () => number;
  /** Advance the shared clock (to fire a held request's deadline). */
  readonly advance: (ms: number) => void;
  /** How far to advance past a held request's deadline (default 10_000 ms). */
  readonly holdAdvanceMs?: number;
  /** The final prompt reply once the permission recording has run (default text). */
  readonly reply?: (req: DispatchRequest) => ScriptedReply;
}

/**
 * The recording ACP permission transport (spec 7.6). During the prompt it plays the
 * canonical permission recording through the trusted broker it receives in the prompt
 * hooks: a once-only permitted write beside a broader choice, then only an
 * incompatible choice, then one request held past its deadline while another
 * completes. It records the per-request decisions, the intended writes actually
 * executed, and the pending count after cleanup — so a test asserts the selected id or
 * typed refusal, exactly one intended write in the permitted case, zero
 * denied/timed-out executions and zero pending requests after cleanup.
 */
export class RecordingAcpPermissionTransport implements AcpTransport {
  readonly launch = "scripted" as const;
  readonly events: string[] = [];
  readonly decisions: { readonly requestId: string; readonly decision: PermissionDecision }[] = [];
  /** The targets of writes the agent actually executed (only on an allow). */
  readonly executedWrites: string[] = [];
  /** The broker's pending count once the recording has cleaned up (expected 0). */
  pendingAfterCleanup = -1;
  private readonly opts: RecordingAcpPermissionOptions;
  readonly route = "acp-peer";
  async setConfigOption(_id: string, want: AcpConfigWant): Promise<AcpConfigResult> { return { applied: true, ...want }; }
  private readonly sid = "acp-perm-session-1";

  constructor(opts: RecordingAcpPermissionOptions) {
    this.opts = opts;
  }

  async sessionNew(
    descriptor: ResultToolDescriptor | undefined,
    req: DispatchRequest,
  ): Promise<{ sessionId: string; reportedTools: string[] }> {
    this.events.push(`session/new${descriptor ? ` injected=${descriptor.name}` : ""} scope=${req.attemptId}`);
    return { sessionId: this.sid, reportedTools: descriptor ? [descriptor.name] : [] };
  }

  async toolsList(sessionId: string): Promise<string[]> {
    this.events.push(`tools/list ${sessionId}`);
    return [];
  }

  async prompt(sessionId: string, req: DispatchRequest, hooks?: AcpPromptHooks): Promise<AcpPromptReply> {
    this.events.push(`prompt ${sessionId} attempt=${req.attemptId}`);
    if (hooks?.permissions) this.playRecording(sessionId, req, hooks.permissions);
    return { ...(this.opts.reply ?? (() => ({ kind: "text" as const, text: "done" })))(req), sessionId, turnId: "1", reportedChanges: this.executedWrites };
  }

  private playRecording(sessionId: string, req: DispatchRequest, broker: AcpPermissionBroker): void {
    const attempt: AttemptBinding = { runId: req.runId, stepId: req.stepId, attemptId: req.attemptId };
    const writeGrant: Grant = { level: "workspace-write", tools: { allow: [], deny: [] }, network: req.grant.network };
    const fullGrant: Grant = { level: "full", tools: { allow: [], deny: [] }, network: req.grant.network };
    const readGrant: Grant = { level: "read-only", tools: { allow: [], deny: [] }, network: "off" };

    // 1. A once-only permitted write BESIDE a broader (persistent) choice.
    broker.open("perm-write");
    this.decide(broker, {
      requestId: "perm-write",
      sessionId,
      attempt,
      action: "write",
      target: "src/out.txt",
      options: [
        { optionId: "allow-write-once", kind: "allow-once", grant: writeGrant },
        { optionId: "allow-write-always", kind: "allow-always", grant: writeGrant },
      ],
    });

    // 2. Only an incompatible choice (it raises above the step grant) — deny.
    broker.open("perm-incompatible");
    this.decide(broker, {
      requestId: "perm-incompatible",
      sessionId,
      attempt,
      action: "write",
      target: "src/out.txt",
      options: [{ optionId: "allow-write-full", kind: "allow-always", grant: fullGrant }],
    });

    // 3. Hold one request past its deadline while another completes.
    broker.open("perm-held"); // opened first, resolved last (it will time out)
    broker.open("perm-read");
    this.decide(broker, {
      requestId: "perm-read",
      sessionId,
      attempt,
      action: "read",
      target: "src/out.txt",
      options: [{ optionId: "allow-read-once", kind: "allow-once", grant: readGrant }],
    });
    this.opts.advance(this.opts.holdAdvanceMs ?? 10_000); // the held request's deadline fires
    for (const fired of broker.sweepExpired()) {
      this.events.push(`permission ${fired.requestId} ${fired.decision.decision}`);
      this.decisions.push(fired);
    }
    this.pendingAfterCleanup = broker.pendingCount();
  }

  private decide(broker: AcpPermissionBroker, request: AcpPermissionRequest): void {
    const decision = broker.resolve(request);
    this.events.push(`permission ${request.requestId} ${decision.decision}`);
    this.decisions.push({ requestId: request.requestId, decision });
    if (decision.decision === "allow" && request.action === "write") {
      this.executedWrites.push(request.target);
    }
  }
}

/**
 * A recording OpenCode transport co-located with the driver. It records the
 * route-specific model/effort wire control: the standalone/free-model CLI routes
 * encode the pair as `provider/model#variant`, while the ACP/HTTP routes apply it
 * through `session/set_config_option`.
 */
export class RecordingOpenCodeTransport extends RecordingAcpTransport {
  private readonly routeName: OpenCodeRouteName;

  constructor(
    opts: ConstructorParameters<typeof RecordingAcpTransport>[0] & { readonly route?: OpenCodeRouteName } = {},
  ) {
    super({ ...opts, route: opts.route ?? "opencode-acp" });
    this.routeName = opts.route ?? "opencode-acp";
  }

  protected override formatControl(
    applied: { readonly model: string; readonly effort: string },
    req: DispatchRequest,
  ): string {
    if (this.routeName === "opencode-standalone" || this.routeName === "opencode-free-model") {
      // The standalone/free-model CLI encodes the pair as provider/model#variant.
      return `${this.routeName} ${req.model}#${applied.effort}`;
    }
    return `${this.routeName} session/set_config_option model=${applied.model} effort=${applied.effort}`;
  }
}


/**
 * A recording Hermes transport co-located with the driver. It records the
 * route-specific model/effort wire control: the one-shot CLI applies `-m`,
 * `--provider` and `--reasoning`, while the ACP route applies them through
 * `session/set_config_option`.
 */
export class RecordingHermesTransport extends RecordingAcpTransport {
  private readonly routeName: HermesRouteName;

  constructor(
    opts: ConstructorParameters<typeof RecordingAcpTransport>[0] & { readonly route?: HermesRouteName } = {},
  ) {
    super({ ...opts, route: opts.route ?? "hermes-acp" });
    this.routeName = opts.route ?? "hermes-acp";
  }

  protected override formatControl(
    applied: { readonly model: string; readonly effort: string },
    _req: DispatchRequest,
  ): string {
    if (this.routeName === "hermes-oneshot") {
      return `hermes-oneshot -m ${applied.model} --reasoning ${applied.effort}`;
    }
    return `hermes-acp session/set_config_option model=${applied.model} effort=${applied.effort}`;
  }
}
