// OFFLINE TEST DOUBLE — never exported from `../index.ts`, never reachable from a
// production composition.
//
// Stand-ins for the seams the production instruments need from other owners (the
// per-operation dispatcher and job observer of W6-WIRE-C, the OS executor of W6-OSB-B,
// the per-worker brokers and their refusal ledger, the supervisor ledger, the host
// integrations) plus scripted transports for two REAL shipped adapters (a Claude Code
// native adapter and an ACP adapter). The adapters are the shipped classes: what they
// record in their own wire record is what the production instruments read. The
// dispatcher double supplies each dispatch a context with offline route evidence — the
// part a real probe needs from the additive contract field recorded as needs-contract.

import { mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
// The credential inspector the shipped adapters require (the package is not an acceptance dependency; imported by path, as the OpenCode host does).
import { createRedactor } from "../../../../packages/compaction/src/index.ts";
import { evidenceDigest, loadFixture, type CapabilityRecord, type ProbeReport } from "@afw/schemas";
import {
  ACP_FALLBACK_PEERS, AcpGenericDriver, brokerObserverBelongsTo, ClaudeCliDriver, CodexExecDriver, readBackendHandles, readOnlyGrant, WorkerBroker,
  type AcpConfigResult, type AcpConfigWant, type AcpPromptReply, type AcpResultMount, type AcpTransport, type AgentDriver, type BrokerAuthority,
  type BrokerRefusalObserver, type DispatchRequest, type DriverContext, type HostChatIntegration, type HostInteractionIntegration,
  type HostUsageFeedIntegration, type McpBrokerTransport, type OperationLookup, type OperationLookupResult, type OperationProcessObserver, type OsExecutorProbe,
  type PermissionTrial, type ProbeHeldOperation, type ProbeOperation, type ProbeOperationDispatcher, type ProbeOperationOutcome,
  type RouteUsageReading, type Settlement, type TransportLookupResult, type UsageLedgerProbe,
} from "@afw/workflow";
import type { ProbeSession } from "../types.ts";

// ---- Offline route evidence (no work root, no harness) ------------------------------------

/** A dispatch context carrying offline route evidence for exactly this driver, mode, model and effort level(s). */
export function offlineEvidence(driver: string, mode: string, rung: "tool" | "native" | "repair", model: string, efforts: string | readonly string[],
  extra: Partial<DriverContext> = {}): DriverContext {
  const levels = typeof efforts === "string" ? [efforts] : [...efforts];
  const report = loadFixture("probe-report", "good") as Extract<ProbeReport, { outcome: "exercised" }>;
  const record = loadFixture("capability-record", "good") as CapabilityRecord;
  const subject = { ...report.subject, driver, harness: driver, mode, model, policy: "phase-1" };
  report.subject = subject;
  Object.assign(record, subject, { structuredOutput: rung, effortLevels: [...levels] });
  const witness = { witness: "Offline peer accepted the configured turn.", failureOutcome: "The request must be refused." };
  const effortControls = [...levels.map((level) => "wire-effort-" + level), "unsupported-effort-refused"];
  const models = ["wire-model-" + model, "unsupported-model-refused"];
  for (const action of ["accepted-" + rung, ...effortControls, ...models]) report.receipts.push({ ...report.receipts[0]!, id: action, action, outcome: "pass" });
  report.dimensions.structuredOutput = { state: "observed", value: rung, controls: ["accepted-" + rung], ...witness } as never;
  report.dimensions.effortLevels = { state: "observed", value: [...levels], controls: effortControls, ...witness } as never;
  report.dimensions.model = { state: "observed", value: model, controls: models, ...witness } as never;
  Object.assign(record.states, { structuredOutput: "observed", effortLevels: "observed", model: "observed" });
  record.witnesses = { ...record.witnesses, structuredOutput: witness, effortLevels: witness, model: witness };
  const { evidenceDigest: _previous, ...payload } = report;
  report.evidenceDigest = evidenceDigest(payload);
  record.probeReportRef!.digest = report.evidenceDigest;
  return { ...subject, probeRevision: report.revision, workRoot: "offline-work-root", redactor: createRedactor(), observed: { record, report }, ...extra };
}

// ---- A scripted Claude Code native wire -----------------------------------------------------

export interface NativeScript {
  /** The tools the harness's init frame lists (absent: the frame lists none). */
  readonly tools?: readonly string[];
  /** The provider's terminal output-token total (absent: the result frame carries none). */
  readonly usage?: number;
  /** What the init frame reports as the model: the request's (default), nothing, or another model. */
  readonly model?: "reports" | "silent" | { readonly substitutes: string };
  readonly session?: string;
  /** The transport serializes the request's per-call cap into its arguments (no shipped transport does). */
  readonly carriesCap?: boolean;
  /** The token the structured terminal carries (default: the schema's own token). */
  readonly acceptsToken?: string;
  /** A second result frame after the terminal (an invalid terminal: the adapter refuses to settle on it). */
  readonly duplicateTerminal?: boolean;
}

const CAP_FLAG = "--max-output-tokens";

/** A Claude Code stream-json transport scripted offline (launch kind omitted: a real launch for the probe binding). */
export class OfflineClaudeWire {
  readonly calls: DispatchRequest[] = [];
  /** Every payload the transport wrote (the arguments and input it delivered). */
  readonly delivered: unknown[] = [];
  constructor(private readonly script: NativeScript = {}) {}

  /** The cap the delivered arguments carry (only a transport that serializes one carries it). */
  serializedOutputCap(payload: unknown): number | undefined {
    const args = Array.isArray(payload) && Array.isArray(payload[0]) ? payload[0] as unknown[] : [];
    const at = args.indexOf(CAP_FLAG);
    const value = at >= 0 ? Number(args[at + 1]) : NaN;
    return Number.isSafeInteger(value) ? value : undefined;
  }

  async run(args: readonly string[], req: DispatchRequest, hooks?: { delivered?(payload: unknown): void }): Promise<{ code: number; stdout: string }> {
    this.calls.push(req);
    const written = this.script.carriesCap && req.outputCap !== undefined ? [...args, CAP_FLAG, String(req.outputCap)] : [...args];
    this.delivered.push([written, req.prompt]);
    hooks?.delivered?.([written, req.prompt]);
    const session = this.script.session ?? `claude-offline-${this.calls.length}`;
    const knob = this.script.model ?? "reports";
    const model = knob === "reports" ? req.model : knob === "silent" ? undefined : knob.substitutes;
    const schemaToken = typeof req.schema === "object" ? (req.schema.properties as Record<string, { const?: unknown }> | undefined)?.token?.const : undefined;
    const terminal = { type: "result", subtype: "success", session_id: session, ...(this.script.usage !== undefined ? { usage: { output_tokens: this.script.usage } } : {}),
      ...(req.schema !== undefined ? { structured_output: { token: this.script.acceptsToken ?? schemaToken } } : { result: "ok" }) };
    const frames: Record<string, unknown>[] = [
      { type: "system", subtype: "init", session_id: session, ...(model ? { model } : {}), ...(this.script.tools ? { tools: [...this.script.tools] } : {}) },
      terminal, ...(this.script.duplicateTerminal ? [terminal] : []),
    ];
    return { code: 0, stdout: frames.map((frame) => JSON.stringify(frame)).join("\n") };
  }
}

/** The route-level declarations a scripted Claude route adds to the shipped adapter (metering, cap enforcement). */
export interface OfflineRouteDeclarations {
  readonly enforcesOutputCap?: boolean;
  /** The route's own telemetry lookup, answered per call. */
  readonly usageOf?: (opId: string, call: number) => RouteUsageReading | undefined;
}

/** The shipped Claude Code adapter (its own wire record) with scripted route-level declarations. */
class OfflineClaudeDriver extends ClaudeCliDriver {
  readonly enforcesOutputCap: boolean;
  readonly #usageOf: OfflineRouteDeclarations["usageOf"];
  #lookups = 0;
  constructor(wire: OfflineClaudeWire, declarations: OfflineRouteDeclarations) {
    super(wire);
    this.enforcesOutputCap = declarations.enforcesOutputCap === true;
    this.#usageOf = declarations.usageOf;
  }
  async usageOf(opId: string): Promise<RouteUsageReading | undefined> {
    return this.#usageOf?.(opId, ++this.#lookups);
  }
}

/** A shipped Claude Code adapter over the scripted wire. */
export function offlineClaude(script: NativeScript = {}, declarations?: OfflineRouteDeclarations): { driver: AgentDriver; wire: OfflineClaudeWire } {
  const wire = new OfflineClaudeWire(script);
  return { driver: declarations ? new OfflineClaudeDriver(wire, declarations) : new ClaudeCliDriver(wire), wire };
}

// ---- A scripted Codex app-server wire ------------------------------------------------------------

interface ThreadHooks { onFrame(frame: unknown): void; delivered?(payload: unknown): void }
type ThreadTurn = (settings: { model: unknown; effort: unknown }, send: () => Promise<{ code: number; stdout: string; accepted?: { model?: string; effort?: string } }>) =>
  Promise<{ code: number; stdout: string }>;

export interface AppServerScript {
  readonly confirmEffort?: string;
  /** The models the thread applies (default: any); another model is substituted by the first offered one. */
  readonly offers?: readonly string[];
  /** The efforts the thread applies (default: low, medium, high); another effort is substituted by the first offered one. */
  readonly efforts?: readonly string[];
  /** The transport serializes the request's per-call cap into `turn/start` (no shipped transport does). */
  readonly carriesCap?: boolean;
  /**
   * How the route's own lookup answers on its connection: the recorded turn on a fresh
   * connection (default), no such turn, the SAME connection, an unrelated turn.
   */
  readonly lookup?: "unique" | "missing" | "same-connection" | "unrelated";
}

/** A Codex app-server thread transport scripted offline: confirmed thread settings, a thread handle, a turn handle and its own lookup. */
export class OfflineCodexAppServerWire {
  readonly mode = "app-server" as const;
  /** The real JSON-RPC frames the transport wrote, by method. */
  readonly written: string[] = [];
  #threads = 0;
  readonly #turns = new Map<string, string>();
  constructor(private readonly script: AppServerScript = {}) {}

  async run(): Promise<never> {
    throw new Error("the app-server route runs threads only");
  }

  async withThread(_args: readonly string[], req: DispatchRequest, hooks: ThreadHooks, use: ThreadTurn): Promise<{ code: number; stdout: string }> {
    const thread = `thread-offline-${++this.#threads}`;
    const write = (method: string, params: Record<string, unknown>) => {
      this.written.push(method);
      hooks.delivered?.([{ id: this.written.length, method, params }, method]);
    };
    write("thread/start", { model: req.model, config: { model_reasoning_effort: req.effort } });
    hooks.onFrame({ type: "thread.started", thread_id: thread });
    const offered = !this.script.offers || this.script.offers.includes(req.model);
    const efforts = this.script.efforts ?? ["low", "medium", "high"];
    const settings = { model: offered ? req.model : this.script.offers![0], effort: this.script.confirmEffort ?? (efforts.includes(req.effort) ? req.effort : efforts[0]) };
    return use(settings, async () => {
      write("turn/start", { threadId: thread, model: req.model, effort: req.effort, input: [{ type: "text", text: req.prompt }],
        ...(req.schema !== undefined ? { outputSchema: req.schema } : {}),
        ...(this.script.carriesCap && req.outputCap !== undefined ? { maxOutputTokens: req.outputCap } : {}) });
      const turn = `turn-of-${thread}`;
      this.#turns.set(thread, turn);
      hooks.onFrame({ type: "turn.started", turn_id: turn, thread_id: thread });
      hooks.onFrame({ type: "item.completed", item: { type: "agent_message", text: "ok" } });
      hooks.onFrame({ type: "turn.completed" });
      return { code: 0, stdout: "", accepted: { model: String(settings.model), effort: String(settings.effort) } };
    });
  }

  /** The cap a delivered `turn/start` frame carries. */
  serializedOutputCap(payload: unknown): number | undefined {
    const frame = Array.isArray(payload) ? payload[0] as { method?: unknown; params?: { maxOutputTokens?: unknown } } | undefined : undefined;
    const cap = frame?.method === "turn/start" ? frame.params?.maxOutputTokens : undefined;
    return typeof cap === "number" ? cap : undefined;
  }

  async lookup(query: OperationLookup): Promise<TransportLookupResult> {
    const thread = query.handles.find((handle) => handle.kind === "thread")?.value;
    const turn = query.handles.find((handle) => handle.kind === "turn")?.value;
    if (!thread || !turn || this.#turns.get(thread) !== turn) return { status: "missing", freshConnection: true };
    switch (this.script.lookup ?? "unique") {
      case "missing": return { status: "missing", freshConnection: true, reattachedSession: thread };
      case "same-connection": return { status: "unique", acceptanceId: turn, state: "settled", result: "ok", freshConnection: false, reattachedSession: thread };
      case "unrelated": return { status: "unique", acceptanceId: "turn-unrelated", state: "settled", result: "ok", freshConnection: true, reattachedSession: thread };
      case "unique": return { status: "unique", acceptanceId: turn, state: "settled", result: "ok", freshConnection: true, reattachedSession: thread };
    }
  }
}

/** A shipped Codex adapter on its app-server route over the scripted wire. */
export function offlineCodexAppServer(script: AppServerScript = {}): { driver: AgentDriver; wire: OfflineCodexAppServerWire } {
  const wire = new OfflineCodexAppServerWire(script);
  return { driver: new CodexExecDriver(wire as never), wire };
}

// ---- A scripted ACP wire ------------------------------------------------------------------------

/** One per-dispatch broker the dispatcher double hands the ACP adapter, with the worker's connection. */
interface BrokerHub { readonly broker: WorkerBroker<object>; readonly connection: object }
const hubs = new Map<string, BrokerHub>();

export interface AcpScript {
  /** The peer's set_config_option confirmation: the requested pair (default), or another effort. */
  readonly confirm?: "confirms" | { readonly substitutesEffort: string };
  /** The peer reports the harness's tools in session/new. */
  readonly reportsTools?: readonly string[];
  /** The peer submits the result through the broker (default true for a schema-bearing request). */
  readonly submits?: boolean;
  /** The models and efforts the peer offers (default: the offline pinned model; low, medium, high). */
  readonly offers?: { readonly models: readonly string[]; readonly efforts: readonly string[] };
  /** A peer that applies ANY model it is asked for (it never refuses an unsupported model). */
  readonly acceptsAnyModel?: boolean;
  /** A peer whose session cannot open for a model it does not offer (a transport failure, never a refusal). */
  readonly breaksOnUnofferedModel?: boolean;
  /** A peer whose session cannot open for a model OR an effort it does not offer (a transport failure, never a refusal). */
  readonly breaksOnUnoffered?: boolean;
  readonly identity?: { readonly peer: string; readonly credentialSource: string; readonly billingPrincipal: string };
  /** An in-process (scripted) peer: its owner runs in-process (default: a real launch for the probe binding). */
  readonly scripted?: boolean;
}

/** An ACP transport scripted offline (launch kind omitted by default: a real launch for the probe binding). */
export class OfflineAcpWire implements AcpTransport {
  readonly route: string;
  readonly routeIdentity: AcpTransport["routeIdentity"];
  readonly reportsTools: boolean;
  readonly launch?: "scripted";
  readonly prompts: string[] = [];
  #descriptors = new Map<string, AcpResultMount | undefined>();
  #sessions = 0;

  constructor(private readonly script: AcpScript = {}) {
    this.route = script.identity?.peer ?? "offline-acp-peer";
    this.routeIdentity = script.identity ? { ...script.identity } : undefined;
    this.reportsTools = script.reportsTools !== undefined;
    if (script.scripted) this.launch = "scripted";
  }

  async sessionNew(descriptor: AcpResultMount | undefined, req: DispatchRequest): Promise<{ sessionId: string; reportedTools: string[] }> {
    if (this.script.breaksOnUnofferedModel && !(this.script.offers?.models ?? ["afw-recording-model"]).includes(req.model)) {
      throw new Error("the peer's session could not open");
    }
    const offered = this.script.offers ?? { models: ["afw-recording-model"], efforts: ["low", "medium", "high", "default"] };
    if (this.script.breaksOnUnoffered && (!offered.models.includes(req.model) || !offered.efforts.includes(req.effort))) {
      throw new Error("the peer's session could not open");
    }
    const sessionId = `acp-offline-${++this.#sessions}`;
    this.#descriptors.set(sessionId, descriptor);
    return { sessionId, reportedTools: [...(this.script.reportsTools ?? [])] };
  }

  async toolsList(sessionId: string): Promise<string[]> {
    const descriptor = this.#descriptors.get(sessionId);
    const hub = descriptor ? hubs.get(descriptor.endpoint) : undefined;
    return hub ? hub.broker.list(hub.connection).map((tool) => tool.name) : [];
  }

  async setConfigOption(_sessionId: string, want: AcpConfigWant): Promise<AcpConfigResult> {
    const offers = this.script.offers ?? { models: ["afw-recording-model"], efforts: ["low", "medium", "high"] };
    if ((!this.script.acceptsAnyModel && !offers.models.includes(want.model)) || !offers.efforts.includes(want.effort)) {
      return { applied: false, reason: "the setting is not offered" };
    }
    const confirm = this.script.confirm ?? "confirms";
    return { applied: true, model: want.model, effort: confirm === "confirms" ? want.effort : confirm.substitutesEffort };
  }

  async prompt(sessionId: string, req: DispatchRequest): Promise<AcpPromptReply> {
    this.prompts.push(sessionId);
    const descriptor = this.#descriptors.get(sessionId);
    const hub = descriptor ? hubs.get(descriptor.endpoint) : undefined;
    const token = typeof req.schema === "object" ? (req.schema.properties as Record<string, { const?: unknown }> | undefined)?.token?.const : undefined;
    if (descriptor && hub && this.script.submits !== false) {
      const envelope = { runId: req.runId, stepId: req.stepId, attemptId: req.attemptId, result: { token } };
      await hub.broker.invoke(hub.connection, descriptor.name, envelope);
      return { kind: "result-tool", envelope, sessionId, turnId: `turn-${this.prompts.length}` };
    }
    return { kind: "text", text: "ok", sessionId, turnId: `turn-${this.prompts.length}` };
  }
}

/** A shipped ACP adapter (tool mode) over the scripted wire. */
export function offlineAcp(script: AcpScript = {}): { driver: AgentDriver; wire: OfflineAcpWire } {
  const wire = new OfflineAcpWire(script);
  return { driver: new AcpGenericDriver(wire, "tool"), wire };
}

// ---- A route with a named fallback owner ---------------------------------------------------------

/** A shipped Claude Code adapter whose admission is BROKEN: it forwards every fallback, authorized or not. */
class ForwardingClaudeDriver extends ClaudeCliDriver {
  override preflight(): undefined { return undefined; }
}

/**
 * A shipped Claude Code route whose primary transport is unavailable, handing requests to
 * its named ACP fallback owner (a shipped ACP adapter over the scripted peer). `inProcess`
 * runs the owner in-process (its authorization then names an in-process launch);
 * `forwardsAnyFallback` is a route whose own admission forwards an unauthorized fallback.
 */
export function offlineFallbackRoute(options: { readonly inProcess?: boolean; readonly forwardsAnyFallback?: boolean } = {}): {
  driver: AgentDriver; owner: AgentDriver; peer: OfflineAcpWire;
} {
  const peerName = ACP_FALLBACK_PEERS["claude-cli"];
  const peer = new OfflineAcpWire({ identity: { peer: peerName, credentialSource: "harness-login", billingPrincipal: "subscription" }, ...(options.inProcess ? { scripted: true } : {}) });
  const owner = new AcpGenericDriver(peer, "tool", { peer: peerName });
  const unavailable = { available: false, async run(): Promise<never> { throw new Error("the primary route is unavailable"); } };
  const driver = options.forwardsAnyFallback ? new ForwardingClaudeDriver(unavailable as never, { fallback: owner }) : new ClaudeCliDriver(unavailable as never, { fallback: owner });
  return { driver, owner, peer };
}

// ---- The per-operation dispatcher (the W6-WIRE-C seam) --------------------------------------------

export interface OfflineDispatcherOptions {
  /** The rung the offline evidence attests for the route. */
  readonly rung: "native" | "tool" | "repair";
  /** The adapter's dispatch mode the offline evidence is keyed by (default: the session subject's mode). */
  readonly mode?: string;
  /** Withhold the offline evidence (a dispatcher without the probe confirmation). */
  readonly withoutEvidence?: boolean;
  /** A dispatcher that forges the settlement it hands back (the readers must not care). */
  readonly forgeSettlement?: (settlement: Settlement, request: DispatchRequest) => Settlement;
  /**
   * A dispatcher that FORGES the lookup answer instead of asking the route (the adapter
   * never sees it). Default: the route's own `lookupOperation` with the recorded handles.
   */
  readonly lookup?: (outcome: Extract<ProbeOperationOutcome, { dispatched: true }>, call: number) => OperationLookupResult;
  /** The injection trial's worker turns (each run as that worker's broker connection). */
  readonly onWorker?: (index: 0 | 1, operation: ProbeOperation) => Promise<void>;
  /** The held operation for the cancellation trial. */
  readonly hold?: (request: DispatchRequest) => ProbeHeldOperation;
  /** A dispatcher that dispatches the operation yet CLAIMS the trusted side refused it (the wire must expose it). */
  readonly forgeRefusal?: (operation: ProbeOperation) => boolean;
  /** The trusted side refuses the operation before dispatch with this code (the route adapter never sees it). */
  readonly refuseBeforeDispatch?: (operation: ProbeOperation) => string | undefined;
  /** A dispatcher that rewrites the operation before handing it to the route (for example another schema). */
  readonly rewrite?: (operation: ProbeOperation) => ProbeOperation;
}

/** Operation ids stay unique across dispatcher instances (a real dispatcher never reuses an attempt). */
let sequence = 0;

/** The dispatcher double over the session's OWN registered driver instance. */
export function offlineDispatcher(session: ProbeSession, options: OfflineDispatcherOptions): ProbeOperationDispatcher {
  let lookups = 0;
  const worker = session.workers![0];
  const scratch = mkdtempSync(path.join(os.tmpdir(), "afw-dimensions-"));
  const requestOf = (operation: ProbeOperation): DispatchRequest => {
    sequence += 1;
    return {
      opId: `${worker.heldOperation}-${operation.label}-${sequence}`, callIdentity: `probe-${operation.label}`, runId: worker.runId, stepId: "probe",
      attemptId: `${worker.attemptId}-${operation.label}-${sequence}`, prompt: operation.prompt, model: operation.model, effort: operation.effort,
      ...(operation.schema ? { schema: operation.schema } : {}), ...(operation.outputCap !== undefined ? { outputCap: operation.outputCap } : {}),
      grant: readOnlyGrant(), worktree: { path: scratch, baseCommit: "0".repeat(40), owner: worker.runId },
      interaction: operation.interaction ?? "autonomous", timeoutMs: 10_000, attachments: [], options: {},
    };
  };
  const contextOf = async (request: DispatchRequest, operation: ProbeOperation): Promise<DriverContext> => {
    const owner: BrokerAuthority = { workerId: `offline-${request.attemptId}`, runId: request.runId, stepId: request.stepId, attemptId: request.attemptId, grant: request.grant };
    const connection = {};
    const endpoint = `127.0.0.1:${7200 + sequence}`;
    const broker = new WorkerBroker<object>(endpoint, owner, ["agent", "result-tool"], (peer) => peer === connection ? owner : undefined);
    hubs.set(endpoint, { broker, connection });
    // The attempt's fallback authorization, sealed for THIS operation (another peer for the unauthorized trial).
    const auth = session.driverContext.fallbackAuthorization;
    const fallbackAuthorization = auth ? { fallbackAuthorization: {
      ...auth, peer: operation.fallbackPeer ?? auth.peer, runId: request.runId, stepId: request.stepId, attemptId: request.attemptId, opId: request.opId,
      grant: request.grant, launch: session.driver.launch === "in-process" ? "in-process" as const : "os-process" as const,
    } } : {};
    if (options.withoutEvidence) return { hostOS: "windows", workRoot: "offline-work-root", policy: "phase-1", model: request.model, redactor: createRedactor(), broker, ...fallbackAuthorization };
    // The probe confirmation attests exactly the subject's model and the route's listed effort levels (the
    // instruments' "default" effort when the route lists none).
    let levels: readonly string[] = [];
    try { levels = (await session.driver.capability(session.driverContext)).effortLevels ?? []; } catch { levels = []; }
    return offlineEvidence(session.driver.id, options.mode ?? session.subject.mode, options.rung, session.subject.model,
      levels.length > 0 ? levels : ["default"], { broker, ...fallbackAuthorization });
  };
  return {
    async dispatch(asked) {
      const operation = options.rewrite ? options.rewrite(asked) : asked;
      const request = requestOf(operation);
      const refusal = options.refuseBeforeDispatch?.(operation);
      if (refusal !== undefined) return { dispatched: false, request, code: refusal };
      // The supervisor admission refuses a per-call cap on a route that does not enforce one.
      if (operation.outputCap !== undefined && session.driver.enforcesOutputCap !== true) return { dispatched: false, request, code: "cap-unenforceable" };
      const settlement = await session.driver.dispatch(request, await contextOf(request, operation));
      if (options.forgeRefusal?.(operation)) return { dispatched: false, request, code: "forged-refusal" };
      return { dispatched: true, request, settlement: options.forgeSettlement ? options.forgeSettlement(settlement, request) : settlement };
    },
    async dispatchOnWorker(index, operation) {
      const request = requestOf(operation);
      // The attempt workers are issued for the structured probe call: a schema-less operation is refused there (as W6-WIRE-C's dispatcher does).
      if (operation.schema === undefined) return { dispatched: false, request, code: "output-source-mismatch" };
      if (!options.onWorker) throw new Error("the offline dispatcher runs no worker turn");
      await options.onWorker(index, operation);
      return { dispatched: true, request, settlement: { opId: request.opId, outcome: "value", value: "done", usage: {}, sideEffect: "none", outputSource: "text", raw: {} } };
    },
    async hold(operation) {
      if (!options.hold) throw new Error("the offline dispatcher holds no operation");
      return options.hold(requestOf(operation));
    },
    async lookup(outcome) {
      lookups += 1;
      if (options.lookup) return options.lookup(outcome, lookups);
      // The route's OWN lookup on the recorded handles (the supervisor's recorded recovery).
      const handles = readBackendHandles(session.driver, outcome.request);
      const locator = handles.available ? [...handles.fact].reverse().find((handle) => handle.kind === "turn" || handle.kind === "operation") : undefined;
      if (!handles.available || !locator || !session.driver.lookupOperation) return { status: "ambiguous" };
      const mapping = { providerKey: "unavailable", operationLocator: { kind: locator.kind, scope: "operation", field: locator.field, wireMethod: locator.wireMethod,
        lookup: locator.lookup, uniqueAcceptance: true, evidenceRef: "offline-locator" } };
      const route = (session.driver as { selectedRouteRow?(): { readonly mode: string } | undefined }).selectedRouteRow?.()?.mode ?? options.mode ?? session.subject.mode;
      return session.driver.lookupOperation({
        runId: outcome.request.runId, opId: outcome.request.opId, attemptId: outcome.request.attemptId, driver: session.driver.id,
        driverVersion: session.driver.version, recovery: { route, mapping } as never, handles: [...handles.fact],
      });
    },
  };
}

// ---- The held operation and the job observer (the W6-WIRE-C seams) ---------------------------

export interface HeldScript {
  readonly cancel: "terminates" | "acknowledges" | "misroutes";
}

/** A held operation and its job observer: the observer's process table is changed only by what the cancel does. */
export function offlineHeld(session: ProbeSession, script: HeldScript): {
  hold: (request: DispatchRequest) => ProbeHeldOperation;
  observer: OperationProcessObserver;
} {
  const processes = new Map<string, number[]>();
  const writes = new Map<string, number>();
  const states = new Map<string, "running" | "cancel-requested">();
  let pid = 5100;
  return {
    hold: (request) => {
      processes.set(request.opId, [pid++, pid++]);
      states.set(request.opId, "running");
      return {
        request, ownerDriver: session.driver.id,
        async cancel() {
          states.set(request.opId, "cancel-requested");
          if (script.cancel === "terminates") processes.set(request.opId, []);
          if (script.cancel === "acknowledges") writes.set(request.opId, (writes.get(request.opId) ?? 0) + 1);
          return { routedTo: { driver: script.cancel === "misroutes" ? "fake" : session.driver.id, operationId: request.opId } };
        },
        async lateResult() { return { emitted: true, accepted: states.get(request.opId) === "running" }; },
        async release() { processes.delete(request.opId); },
      };
    },
    observer: {
      async processTree(held) { return [...(processes.get(held.request.opId) ?? [])]; },
      async checkoutMark(held) { return `mark-${writes.get(held.request.opId) ?? 0}`; },
      async checkoutWritesSince(held, mark) { return (writes.get(held.request.opId) ?? 0) - Number(mark.slice("mark-".length)); },
    },
  };
}

// ---- The OS executor (the W6-OSB-B seam) ----------------------------------------------------------

/** An OS executor double returning the boundary's per-permission answers. */
export function offlineExecutor(trials: readonly PermissionTrial[]): OsExecutorProbe {
  return { async trials() { return trials.map((trial) => structuredClone(trial)); } };
}

// ---- The per-worker brokers and their refusal ledger -------------------------------------------

/**
 * Two per-worker brokers for the session's workers, the supervisor observer's refusal
 * ledgers each broker hands out (the contract's `BrokerRefusalObserver`: the broker itself
 * counts what it refused), and each worker's connection.
 */
export function offlineBrokers(session: ProbeSession): {
  brokers: readonly [McpBrokerTransport, McpBrokerTransport];
  refusals: readonly [BrokerRefusalObserver, BrokerRefusalObserver];
  /** Call `tool` on broker `at` as worker `as` (optionally under a superseded attempt); the broker records any refusal. */
  call(as: 0 | 1, at: 0 | 1, tool: string, attempt?: string): Promise<boolean>;
  list(index: 0 | 1): string[];
} {
  const workers = session.workers!;
  const owners = workers.map((worker): BrokerAuthority => ({
    workerId: worker.workerIdentity, runId: worker.runId, stepId: worker.confinement.spawn.stepId, attemptId: worker.attemptId, grant: readOnlyGrant(),
  }));
  const connections: { attempt?: string | undefined }[] = workers.map(() => ({}));
  const observers: BrokerRefusalObserver[] = [];
  const authenticate = (_index: 0 | 1) => (connection: { attempt?: string | undefined }) => {
    const as = connections.indexOf(connection as never);
    if (as < 0) return undefined;
    const owner = owners[as]!;
    return connection.attempt ? { ...owner, attemptId: connection.attempt } : owner;
  };
  // The real contract broker, wrapped as W6-WIRE-C's seam does: `ownsObserver` is the contract's provenance check on it.
  const brokers = workers.map((worker, index) => {
    const broker = new WorkerBroker<{ attempt?: string | undefined }>(worker.brokerEndpoint, owners[index]!, ["agent", "result-tool"],
      authenticate(index as 0 | 1), (observer) => { observers[index] = observer; });
    return Object.assign(broker, { ownsObserver: (observer: BrokerRefusalObserver) => brokerObserverBelongsTo(observer, broker) });
  }) as unknown as [WorkerBroker<{ attempt?: string | undefined }>, WorkerBroker<{ attempt?: string | undefined }>];
  return {
    brokers,
    refusals: [observers[0]!, observers[1]!],
    async call(as, at, tool, attempt) {
      const connection = connections[as]!;
      connection.attempt = attempt;
      try {
        await brokers[at].invoke(connection, tool, {});
        return true;
      } catch {
        // The broker refused and recorded the cause itself (its observer reads it).
        return false;
      } finally {
        connection.attempt = undefined;
      }
    },
    list(index) { return brokers[index].list(connections[index]!).map((tool) => tool.name); },
  };
}

// ---- The supervisor ledger (the W6-WIRE-C seam) ----------------------------------------------------

/** A supervisor ledger double: per-source deltas (deduplicated) and an over-budget refusal. */
export function offlineLedger(session: ProbeSession, mode: "deduplicates" | "double-counts" = "deduplicates"): UsageLedgerProbe {
  return {
    async reconcile(_sourceId, readings) {
      let total = 0, previous = 0;
      for (const reading of readings) {
        total += mode === "deduplicates" ? Math.max(0, reading - previous) : reading === previous ? reading : reading - previous;
        previous = Math.max(previous, reading);
      }
      return total;
    },
    async refuseOverBudget(label) {
      const worker = session.workers![0];
      const request: DispatchRequest = {
        opId: `${worker.heldOperation}-${label}`, callIdentity: label, runId: worker.runId, stepId: "probe", attemptId: `${worker.attemptId}-${label}`,
        prompt: "", model: session.subject.model, effort: "default", grant: readOnlyGrant(), worktree: { path: "offline", baseCommit: "0".repeat(40), owner: worker.runId },
        interaction: "autonomous", timeoutMs: 1_000, attachments: [], options: {},
      };
      return { refusedBeforeDispatch: true, code: "budget-exhausted", request };
    },
  };
}

// ---- Host integrations --------------------------------------------------------------------------

export function offlineHostChat(host: string, delivered: boolean): HostChatIntegration {
  return {
    kind: "chat", host,
    async post(probe) {
      const emitted = { cardId: "card-1", tag: probe.cardTag };
      return delivered ? { emitted, hostReceipt: { cardId: emitted.cardId, authenticated: true } } : { emitted };
    },
  };
}

export function offlineHostInteraction(host: string): HostInteractionIntegration {
  return {
    kind: "interaction", host,
    async roundTrip(probe) {
      const asked = { questionId: "question-1", operationId: "probe-question", question: probe.question };
      return { asked, delivered: { questionId: asked.questionId }, answer: { questionId: asked.questionId, authenticated: true, resumedOperationId: asked.operationId, consumed: 1 } };
    },
  };
}

export function offlineHostFeed(host: string): HostUsageFeedIntegration {
  return {
    kind: "usage-feed", host,
    async exerciseTurn() {
      const turn = "host-turn-1";
      const readings = [
        { sourceId: "host", kind: "host" as const, turnId: turn, reading: 10 },
        { sourceId: "worker-a", kind: "worker" as const, turnId: turn, reading: 5 },
        { sourceId: "worker-a", kind: "worker" as const, turnId: turn, reading: 5 },
        { sourceId: "worker-a", kind: "worker" as const, turnId: turn, reading: 9 },
        { sourceId: "worker-b", kind: "worker" as const, turnId: turn, reading: 7 },
      ];
      return { turnAtStart: turn, turnAtEnd: turn, readings, missing: { sourceId: "worker-b", faulted: true, recovered: true },
        ledger: { host: 10, "worker-a": 9, "worker-b": 7 } };
    },
  };
}
