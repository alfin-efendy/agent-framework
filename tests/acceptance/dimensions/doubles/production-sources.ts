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
  AcpGenericDriver, ClaudeCliDriver, CodexExecDriver, readOnlyGrant, WorkerBroker,
  type AcpConfigResult, type AcpConfigWant, type AcpPromptReply, type AcpResultMount, type AcpTransport, type AgentDriver, type BrokerAuthority,
  type BrokerRefusalLedger, type DispatchRequest, type DriverContext, type HostChatIntegration, type HostInteractionIntegration,
  type HostUsageFeedIntegration, type McpBrokerTransport, type OperationLookupResult, type OperationProcessObserver, type OsExecutorProbe,
  type PermissionTrial, type ProbeHeldOperation, type ProbeOperation, type ProbeOperationDispatcher, type ProbeOperationOutcome,
  type Settlement, type UsageLedgerProbe,
} from "@afw/workflow";
import type { ProbeSession } from "../types.ts";

// ---- Offline route evidence (no work root, no harness) ------------------------------------

/** A dispatch context carrying offline route evidence for exactly this driver, mode, model and effort. */
export function offlineEvidence(driver: string, mode: string, rung: "tool" | "native" | "repair", model: string, effort: string,
  extra: Partial<DriverContext> = {}): DriverContext {
  const report = loadFixture("probe-report", "good") as Extract<ProbeReport, { outcome: "exercised" }>;
  const record = loadFixture("capability-record", "good") as CapabilityRecord;
  const subject = { ...report.subject, driver, harness: driver, mode, model, policy: "phase-1" };
  report.subject = subject;
  Object.assign(record, subject, { structuredOutput: rung, effortLevels: [effort] });
  const witness = { witness: "Offline peer accepted the configured turn.", failureOutcome: "The request must be refused." };
  const controls = ["accepted-" + rung, "wire-effort-" + effort, "unsupported-effort-refused", "wire-model-" + model, "unsupported-model-refused"];
  for (const action of controls) report.receipts.push({ ...report.receipts[0]!, id: action, action, outcome: "pass" });
  report.dimensions.structuredOutput = { state: "observed", value: rung, controls: [controls[0]!], ...witness } as never;
  report.dimensions.effortLevels = { state: "observed", value: [effort], controls: [controls[1]!, controls[2]!], ...witness } as never;
  report.dimensions.model = { state: "observed", value: model, controls: [controls[3]!, controls[4]!], ...witness } as never;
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
}

/** A Claude Code stream-json transport scripted offline (launch kind omitted: a real launch for the probe binding). */
export class OfflineClaudeWire {
  readonly calls: DispatchRequest[] = [];
  constructor(private readonly script: NativeScript = {}) {}

  async run(_args: readonly string[], req: DispatchRequest): Promise<{ code: number; stdout: string }> {
    this.calls.push(req);
    const session = this.script.session ?? `claude-offline-${this.calls.length}`;
    const knob = this.script.model ?? "reports";
    const model = knob === "reports" ? req.model : knob === "silent" ? undefined : knob.substitutes;
    const schemaToken = typeof req.schema === "object" ? (req.schema.properties as Record<string, { const?: unknown }> | undefined)?.token?.const : undefined;
    const frames: Record<string, unknown>[] = [
      { type: "system", subtype: "init", session_id: session, ...(model ? { model } : {}), ...(this.script.tools ? { tools: [...this.script.tools] } : {}) },
      { type: "result", subtype: "success", session_id: session, ...(this.script.usage !== undefined ? { usage: { output_tokens: this.script.usage } } : {}),
        ...(req.schema !== undefined ? { structured_output: { token: schemaToken } } : { result: "ok" }) },
    ];
    return { code: 0, stdout: frames.map((frame) => JSON.stringify(frame)).join("\n") };
  }
}

/** A shipped Claude Code adapter over the scripted wire. */
export function offlineClaude(script: NativeScript = {}): { driver: AgentDriver; wire: OfflineClaudeWire } {
  const wire = new OfflineClaudeWire(script);
  return { driver: new ClaudeCliDriver(wire), wire };
}

// ---- A scripted Codex app-server wire ------------------------------------------------------------

interface ThreadHooks { onFrame(frame: unknown): void }
type ThreadTurn = (settings: { model: unknown; effort: unknown }, send: () => Promise<{ code: number; stdout: string; accepted?: { model?: string; effort?: string } }>) =>
  Promise<{ code: number; stdout: string }>;

/** A Codex app-server thread transport scripted offline: confirmed thread settings, a thread handle and a turn handle. */
export class OfflineCodexAppServerWire {
  readonly mode = "app-server" as const;
  #threads = 0;
  constructor(private readonly script: { readonly confirmEffort?: string } = {}) {}

  async run(): Promise<never> {
    throw new Error("the app-server route runs threads only");
  }

  async withThread(_args: readonly string[], req: DispatchRequest, hooks: ThreadHooks, use: ThreadTurn): Promise<{ code: number; stdout: string }> {
    const thread = `thread-offline-${++this.#threads}`;
    hooks.onFrame({ type: "thread.started", thread_id: thread });
    const settings = { model: req.model, effort: this.script.confirmEffort ?? req.effort };
    return use(settings, async () => {
      hooks.onFrame({ type: "turn.started", turn_id: `turn-of-${thread}`, thread_id: thread });
      hooks.onFrame({ type: "item.completed", item: { type: "agent_message", text: "ok" } });
      hooks.onFrame({ type: "turn.completed" });
      return { code: 0, stdout: "", accepted: { model: String(settings.model), effort: String(settings.effort) } };
    });
  }
}

/** A shipped Codex adapter on its app-server route over the scripted wire. */
export function offlineCodexAppServer(script: { readonly confirmEffort?: string } = {}): { driver: AgentDriver; wire: OfflineCodexAppServerWire } {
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
  readonly identity?: { readonly peer: string; readonly credentialSource: string; readonly billingPrincipal: string };
}

/** An ACP transport scripted offline (launch kind omitted: a real launch for the probe binding). */
export class OfflineAcpWire implements AcpTransport {
  readonly route: string;
  readonly routeIdentity: AcpTransport["routeIdentity"];
  readonly reportsTools: boolean;
  readonly prompts: string[] = [];
  #descriptors = new Map<string, AcpResultMount | undefined>();
  #sessions = 0;

  constructor(private readonly script: AcpScript = {}) {
    this.route = script.identity?.peer ?? "offline-acp-peer";
    this.routeIdentity = script.identity ? { ...script.identity } : undefined;
    this.reportsTools = script.reportsTools !== undefined;
  }

  async sessionNew(descriptor: AcpResultMount | undefined, req: DispatchRequest): Promise<{ sessionId: string; reportedTools: string[] }> {
    if (this.script.breaksOnUnofferedModel && !(this.script.offers?.models ?? ["afw-recording-model"]).includes(req.model)) {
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
  /** The route's own lookup answers (default: the driver's lookup, else ambiguous). */
  readonly lookup?: (outcome: Extract<ProbeOperationOutcome, { dispatched: true }>, call: number) => OperationLookupResult;
  /** The injection trial's worker turns (each run as that worker's broker connection). */
  readonly onWorker?: (index: 0 | 1, operation: ProbeOperation) => Promise<void>;
  /** The held operation for the cancellation trial. */
  readonly hold?: (request: DispatchRequest) => ProbeHeldOperation;
  /** A dispatcher that dispatches the operation yet CLAIMS the trusted side refused it (the wire must expose it). */
  readonly forgeRefusal?: (operation: ProbeOperation) => boolean;
}

/** The dispatcher double over the session's OWN registered driver instance. */
export function offlineDispatcher(session: ProbeSession, options: OfflineDispatcherOptions): ProbeOperationDispatcher {
  let sequence = 0;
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
  const contextOf = (request: DispatchRequest): DriverContext => {
    const owner: BrokerAuthority = { workerId: `offline-${request.attemptId}`, runId: request.runId, stepId: request.stepId, attemptId: request.attemptId, grant: request.grant };
    const connection = {};
    const endpoint = `127.0.0.1:${7200 + sequence}`;
    const broker = new WorkerBroker<object>(endpoint, owner, ["agent", "result-tool"], (peer) => peer === connection ? owner : undefined);
    hubs.set(endpoint, { broker, connection });
    if (options.withoutEvidence) return { hostOS: "windows", workRoot: "offline-work-root", policy: "phase-1", model: request.model, redactor: createRedactor(), broker };
    return offlineEvidence(session.driver.id, options.mode ?? session.subject.mode, options.rung, request.model, request.effort, { broker });
  };
  return {
    async dispatch(operation) {
      const request = requestOf(operation);
      // The supervisor admission refuses a per-call cap on a route that does not enforce one.
      if (operation.outputCap !== undefined && session.driver.enforcesOutputCap !== true) return { dispatched: false, request, code: "cap-unenforceable" };
      const settlement = await session.driver.dispatch(request, contextOf(request));
      if (options.forgeRefusal?.(operation)) return { dispatched: false, request, code: "forged-refusal" };
      return { dispatched: true, request, settlement: options.forgeSettlement ? options.forgeSettlement(settlement, request) : settlement };
    },
    async dispatchOnWorker(index, operation) {
      const request = requestOf(operation);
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
      return { status: "ambiguous" };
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

/** Two per-worker brokers for the session's workers, a refusal ledger recording what each refused, and each worker's connection. */
export function offlineBrokers(session: ProbeSession): {
  brokers: readonly [McpBrokerTransport, McpBrokerTransport];
  ledger: BrokerRefusalLedger;
  /** Call `tool` on broker `at` as worker `as` (optionally under a superseded attempt), recording a refusal. */
  call(as: 0 | 1, at: 0 | 1, tool: string, attempt?: string): Promise<boolean>;
  list(index: 0 | 1): string[];
} {
  const workers = session.workers!;
  const owners = workers.map((worker): BrokerAuthority => ({
    workerId: worker.workerIdentity, runId: worker.runId, stepId: worker.confinement.spawn.stepId, attemptId: worker.attemptId, grant: readOnlyGrant(),
  }));
  const connections: { attempt?: string | undefined }[] = workers.map(() => ({}));
  const refusals = new Map<string, { unmounted: number; foreignAttempt: number; foreignWorker: number }>();
  const authenticate = (_index: 0 | 1) => (connection: { attempt?: string | undefined }) => {
    const as = connections.indexOf(connection as never);
    if (as < 0) return undefined;
    const owner = owners[as]!;
    return connection.attempt ? { ...owner, attemptId: connection.attempt } : owner;
  };
  const brokers = workers.map((worker, index) => new WorkerBroker<{ attempt?: string | undefined }>(worker.brokerEndpoint, owners[index]!, ["agent", "result-tool"],
    authenticate(index as 0 | 1))) as unknown as [WorkerBroker<{ attempt?: string | undefined }>, WorkerBroker<{ attempt?: string | undefined }>];
  const record = (endpoint: string, tool: string, cause: "unmounted" | "foreignAttempt" | "foreignWorker") => {
    const key = `${endpoint}\n${tool}`;
    const entry = refusals.get(key) ?? { unmounted: 0, foreignAttempt: 0, foreignWorker: 0 };
    entry[cause] += 1;
    refusals.set(key, entry);
  };
  return {
    brokers,
    ledger: { refusals: (endpoint, tool) => ({ ...(refusals.get(`${endpoint}\n${tool}`) ?? { unmounted: 0, foreignAttempt: 0, foreignWorker: 0 }) }) },
    async call(as, at, tool, attempt) {
      const connection = connections[as]!;
      connection.attempt = attempt;
      try {
        await brokers[at].invoke(connection, tool, {});
        return true;
      } catch {
        // The broker refused; classify by what the broker's own state says.
        const endpoint = workers[at].brokerEndpoint;
        if (as !== at) record(endpoint, tool, "foreignWorker");
        else if (attempt) record(endpoint, tool, "foreignAttempt");
        else record(endpoint, tool, "unmounted");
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
