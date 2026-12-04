import { relativeWorktreePath } from "./worktree-path.ts";
import { hasOperationRecovery, matchesBackendHandle, type BackendHandle, type OperationLookup, type OperationLookupResult } from "../contracts/backend-handle.ts";
import { makeErrorEnvelope } from "@afw/mcp-kit";
import { defaultOsBoundaryLauncher, establishedWorkerFor, OsBoundaryLauncher, type ConfinedProcess } from "../boundary/os-launcher.ts";
import { grantCanonicalString, type Grant } from "../permissions/grant.ts";
import { runRepairRung, settleText, type RungSettlement } from "../structured/native.ts";
import { ResultToolSession, settleResultToolRung, type ResultToolDescriptor } from "../structured/result-tool.ts";
import type { BrokeredMount } from "../contracts/broker.ts";
import { admittedObservedModel, deliveryFailure, dispatchRung, verifiedSettings } from "./dispatch-policy.ts";
import { withConfinedArgv } from "./confined-settings.ts";
import type { DispatchRequest, DriverContext, OutputSource, Settlement } from "./types.ts";
import { snapshotHandle, type TransportLookupResult, type WireLogWriter } from "./wire-record.ts";

export interface AuthorizedOpenCodeSession {
  readonly sessionId: string;
  /** The exact worker assignment the server connection was authorized for. */
  readonly workerRequest?: DispatchRequest;
  readonly binding: { runId: string; opId: string; attemptId: string };
  readonly grant: Grant;
  request(path: string, options: RequestInit): Promise<Response>;
  /** Independent operation-scoped record at the authorized session receiver. */
  acceptedMessageId?(): Promise<string | undefined>;
  installResultTool?(descriptor: ResultToolDescriptor, signal: AbortSignal): Promise<void>;
}

export interface NamedRouteOptions {
  readonly launcher?: OsBoundaryLauncher;
  readonly httpSession?: AuthorizedOpenCodeSession;
}

type Driver = { id: string; version: string };
type Terminal = { text: string; sessionId: string; turnId: string; model?: string };
type Json = Record<string, any>;

/**
 * The model id a named route's own event reported: a provider-qualified id as the
 * transport spelled it, or `provider/model` assembled from the provider and model ids
 * the same event carried (the shape the route's requested model uses).
 */
function eventModel(model: unknown, provider: unknown): string | undefined {
  if (typeof model !== "string" || !model) return undefined;
  if (model.includes("/") || typeof provider !== "string" || !provider) return model;
  return provider + "/" + model;
}

function observeEdit(part: Json | undefined, changes: Set<string>, req: DispatchRequest, ctx: DriverContext) {
  if (!part || !["edit", "write"].includes(part.tool) || part.state?.status !== "completed") return;
  const target = part.state.input?.filePath;
  if (typeof target !== "string") return;
  const relative = relativeWorktreePath(req.worktree.path, target);
  if (relative && !deliveryFailure(req, ctx, relative)) changes.add(relative);
}

function settings(model: string) {
  const parts = model.match(/^([^\s/#]+)\/([^\s#]+)$/);
  return parts ? { providerID: parts[1]!, modelID: parts[2]! } : undefined;
}

async function cliResult(child: ConfinedProcess, hermes: boolean, req: DispatchRequest, ctx: DriverContext, signal: AbortSignal, changes: Set<string>): Promise<Terminal> {
  let sessionId = "";
  let text = "";
  let terminal = false;
  let observed: string | undefined;
  const pair = settings(req.model)!;
  const consume = (line: string) => {
    if (!line.trim()) return;
    const event: Json = JSON.parse(line);
    if (!event || typeof event !== "object" || Array.isArray(event) || event.type === "error" || event.is_error) throw new Error("Invalid terminal");
    const id = hermes ? event.session_id : event.sessionID;
    if (id && typeof id === "string") {
      if (sessionId && sessionId !== id) throw new Error("Session changed");
      if (deliveryFailure(req, ctx, id)) throw new Error("Unsafe session locator");
      if (!sessionId) ctx.onBackendHandle?.({
        kind: "session", value: id, wireMethod: hermes ? "hermes chat" : "opencode run",
        field: hermes ? "session_id" : "sessionID", lookup: "unavailable"
      });
      sessionId = id;
    }
    const model = typeof event.model === "string" ? event.model : event.model?.modelID;
    const provider = event.provider ?? event.model?.providerID;
    const effort = event.variant ?? event.reasoning;
    if ((model && model !== pair.modelID && model !== req.model) || (provider && provider !== pair.providerID) ||
      (effort && effort !== req.effort)) throw new Error("Conflicting runtime settings");
    observed ??= eventModel(model, provider);
    if (hermes && event.type === "result") {
      if (typeof event.result !== "string" || terminal) throw new Error("Invalid terminal");
      terminal = true; text = event.result;
    }
    if (!hermes && event.type === "tool_use") observeEdit(event.part, changes, req, ctx);
    if (!hermes && event.type === "text" && typeof event.part?.text === "string") text += event.part.text;
    if (!hermes && event.type === "step_finish") terminal = event.part?.reason === "stop";
  };
  const read = async () => {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let pending = "";
    for await (const bytes of child.stdout) {
      pending += decoder.decode(bytes, { stream: true });
      let index;
      while ((index = pending.indexOf("\n")) >= 0) { consume(pending.slice(0, index)); pending = pending.slice(index + 1); }
    }
    consume(pending + decoder.decode());
  };
  const stop = () => { void child.cancel().catch(() => { }); };
  signal.addEventListener("abort", stop, { once: true });
  try {
    signal.throwIfAborted();
    const send = async () => { if (!hermes) await child.stdin.write(new TextEncoder().encode(req.prompt)); await child.stdin.end(); };
    const [, , code] = await Promise.all([send(), read(), child.exited]);
    signal.throwIfAborted();
    if (code !== 0 || !terminal || !sessionId) throw new Error("Missing terminal");
    return { sessionId, turnId: "", text, ...(observed !== undefined ? { model: observed } : {}) };
  } catch (error) { stop(); throw error; }
  finally { signal.removeEventListener("abort", stop); }
}

/** Owns the concrete request and cancellation of a named non-ACP route. */
export class NamedRouteOperations {
  private readonly accepted = new Set<string>();

  private readonly active = new Map<string, AbortController>();
  constructor(private readonly options: { authorizeHttp?: (req: DispatchRequest, route: string) => boolean; launcher: Pick<OsBoundaryLauncher, "open">; httpSession?: AuthorizedOpenCodeSession }) { }

  async cancel(opId: string) {
    const controller = this.active.get(opId);
    controller?.abort();
    return { opId, cancelled: controller ? "best-effort" as const : "unknown" as const };
  }

  async lookup(query: OperationLookup): Promise<TransportLookupResult> {
    const session = this.options.httpSession;
    const mapping = query.recovery.mapping;
    if (!session || query.recovery.route !== "opencode-http" || query.runId !== session.binding.runId ||
      query.opId !== session.binding.opId || query.attemptId !== session.binding.attemptId ||
      !hasOperationRecovery(mapping) || (this.options.authorizeHttp && (!session.workerRequest || !this.options.authorizeHttp(session.workerRequest, query.recovery.route) ||
        session.workerRequest.runId !== query.runId || session.workerRequest.opId !== query.opId || session.workerRequest.attemptId !== query.attemptId))) return { status: "ambiguous" };
    const sessions = query.handles.filter(h => h.kind === "session");
    const turns = query.handles.filter(h => h.kind === "turn");
    if (sessions.length !== 1 || sessions[0]!.value !== session.sessionId || sessions[0]!.field !== "sessionID" ||
      sessions[0]!.wireMethod !== "POST /session/:id/message" || sessions[0]!.lookup !== "GET /session/:id" ||
      turns.length !== 1 || turns[0]!.field !== "info.id" || turns[0]!.wireMethod !== "POST /session/:id/message" ||
      turns[0]!.lookup !== "GET /session/:id/message/:messageID" || !matchesBackendHandle(mapping, turns[0]!)) return { status: "ambiguous" };
    const message = turns[0]!.value;
    try {
      const recorded = session.acceptedMessageId ? await session.acceptedMessageId() :
        this.accepted.size === 1 ? [...this.accepted][0] : undefined;
      if (!recorded || recorded !== message) return { status: "ambiguous" };
      const path = "/session/" + encodeURIComponent(session.sessionId) + "/message/" + encodeURIComponent(message);
      const response = await session.request(path, { method: "GET", signal: AbortSignal.timeout(10000) });
      if (response.status === 404) return { status: "missing" };
      if (!response.ok) return { status: "ambiguous" };
      const { info } = await response.json() as Json;
      if (info?.role !== "assistant" || info.id !== message || info.sessionID !== session.sessionId) return { status: "ambiguous" };
      // Answered over the same authorized HTTP session (no reconnect): the session it reported is recorded, no fresh connection.
      return { status: "unique", acceptanceId: message, state: info.finish || info.error ? "settled" : "pending", freshConnection: false,
        reattachedSession: info.sessionID };
    } catch { return { status: "ambiguous" }; }
  }

  preflight(driver: Driver, route: string, req: DispatchRequest, ctx?: DriverContext) {
    const session = this.options.httpSession;
    const unsupported = (code: string, message: string) => makeErrorEnvelope({ code, message, remediation: "Configure the verified named route.", retriable: false });
    if (route === "opencode-http" && (!session || !session.sessionId || session.binding.opId !== req.opId ||
      session.binding.runId !== req.runId || session.binding.attemptId !== req.attemptId ||
      grantCanonicalString(req.grant) !== grantCanonicalString(session.grant)))
      return unsupported("route-unavailable", "No authorized HTTP session owns this operation.");
    if (route === "opencode-http" && this.options.authorizeHttp && (session?.workerRequest?.confinement !== req.confinement || !this.options.authorizeHttp(req, route))) return unsupported("launcher-unconfined-refused", "This HTTP session has no established worker.");
    if (!ctx || !verifiedSettings(driver, route, req, ctx)) return unsupported("setting-unsupported", "A prior observation of this route and setting pair is required.");
  }

  /**
   * The structured rung a named route can verifiably produce for a schema-bearing call
   * (mirrors `dispatch`): the HTTP session route in tool mode (with a per-session tool
   * installation) or repair mode; a CLI one-shot route has none.
   */
  structuredRung(route: string, mode: "tool" | "repair"): "result-tool" | "repair" | undefined {
    if (route !== "opencode-http") return undefined;
    if (mode === "repair") return "repair";
    return this.options.httpSession?.installResultTool ? "result-tool" : undefined;
  }

  /**
   * Dispatch one named-route operation. `wire` is the owning adapter's wire record writer
   * (`./wire-record.ts`): the send is recorded once the request reached the child (its
   * process started with the arguments) or, on the authorized HTTP session, with the first
   * message request; each prompt turn where it is delivered; the adapter's own typed
   * refusals before any contact.
   */
  async dispatch(driver: Driver, route: string, mode: "tool" | "repair", req: DispatchRequest, ctx?: DriverContext,
    wire?: WireLogWriter): Promise<Settlement> {
    const source: OutputSource = req.schema === undefined ? "text" : mode === "tool" ? "result-tool" : "repair";
    const changes = new Set<string>();
    // The model the route's own events or HTTP acceptance reported (never the request echoed).
    let reportedModel: string | undefined;
    const observedEffects = () => {
      const model = admittedObservedModel(reportedModel, ctx);
      return {
        ...(changes.size ? { reportedChanges: [...changes], sideEffect: "pending" as const } : {}),
        ...(model !== undefined ? { observedModel: model } : {}),
      };
    };
    const base = { opId: req.opId, outputSource: source, usage: { driver: driver.id, route }, raw: {}, sideEffect: req.grant.level === "read-only" ? "none" as const : "pending" as const };
    const failure = (code: string, message: string): Settlement => ({
      ...base, outcome: "failure",
      failure: makeErrorEnvelope({ code, message, remediation: "Verify the selected worker route and settings.", retriable: false })
    });
    // The adapter's own typed refusals before any contact with the route.
    const refuse = (settled: Settlement): Settlement => {
      if (settled.failure) wire?.refused(req, settled.failure.code, "preflight");
      return settled;
    };
    try {
      if (dispatchRung(driver, route, req, ctx) !== source) throw new Error();
    } catch { return refuse(failure("structured-output-unverified", "The selected route has no matching output observation.")); }
    const refused = this.preflight(driver, route, req, ctx);
    if (refused) return refuse({ ...base, outcome: "failure", failure: refused });
    if (!ctx) return refuse(failure("setting-unsupported", "No route context is available."));
    const invalid = deliveryFailure(req, ctx);
    if (invalid) return refuse({ ...base, outcome: "failure", failure: invalid });
    const pair = settings(req.model);
    if (!pair || (route === "opencode-free-model" && !/^opencode\/[a-z0-9][a-z0-9.-]*-free$/.test(req.model)))
      return refuse(failure("setting-unsupported", "The model does not identify an eligible provider and model on this route."));
    const http = route === "opencode-http";
    const session = this.options.httpSession;
    if (source === "result-tool" && (!http || !session?.installResultTool || !ctx.broker))
      return refuse(failure("result-tool-absent", "Wave 6 GATE-2 requires a verified per-session installation of the assigned worker tool on this route."));
    if (!http && source === "repair") return refuse(failure("route-unavailable", "Wave 6 GATE-2 requires evidence of a bounded retry on the same session before selecting repair here."));
    if (this.active.has(req.opId)) return refuse(failure("operation-active", "The operation is already active."));
    const owner = new AbortController();
    this.active.set(req.opId, owner);
    const signal = AbortSignal.any([owner.signal, AbortSignal.timeout(req.timeoutMs), ...(ctx.signal ? [ctx.signal] : [])]);
    let mount: BrokeredMount | undefined;
    let accepting = false;
    let stopRequest: Promise<void> | undefined;
    const abortSession = () => {
      if (accepting && session) stopRequest ??= session.request("/session/" + encodeURIComponent(session.sessionId) + "/abort",
        { method: "POST", signal: AbortSignal.timeout(2000) }).then(() => { }, () => { });
    };
    signal.addEventListener("abort", abortSession, { once: true });
    try {
      signal.throwIfAborted();
      if (!http) {
        const hermes = route === "hermes-oneshot";
        const executable = hermes ? "hermes" : "opencode";
        // A confined launch also carries the route's tabled setting (`confined-settings.ts`).
        const args = withConfinedArgv({ launch: route, executable }, hermes
          ? ["chat", "-q", req.prompt, "--oneshot", "--format", "stream-json", "-m", pair.modelID, "--provider", pair.providerID, "--reasoning", req.effort]
          : ["run", "--standalone", "--format", "json", "--model", req.model + "#" + req.effort], req);
        const rejected = deliveryFailure(req, ctx, args);
        if (rejected) return refuse({ ...base, outcome: "failure", failure: rejected });
        const child = await this.options.launcher.open(req, executable, args, route, source);
        // The child started with the request's arguments (the prompt travels with them, or on its input).
        wire?.send(req, { ...(source !== "text" ? { schema: req.schema } : {}) });
        wire?.prompt(req);
        try {
          const reply = await cliResult(child, hermes, req, ctx, signal, changes);
          reportedModel = reply.model;
          return { ...base, ...settleText(reply.text, reply.sessionId), ...observedEffects() };
        } finally { wire?.closed(req); }
      }
      const bound = session!;
      if (deliveryFailure(req, ctx, bound.sessionId)) return refuse(failure("credential-bearing-input", "Unsafe session locator."));
      const sessionHandle: BackendHandle = { kind: "session", value: bound.sessionId, wireMethod: "POST /session/:id/message", field: "sessionID", lookup: "GET /session/:id" };
      // The authorized session's locator, snapshotted before any callback sees it; recorded with the first message.
      const recordedSession = snapshotHandle(sessionHandle);
      ctx.onBackendHandle?.(sessionHandle);
      let sentOnce = false;
      const binding = { runId: req.runId, stepId: req.stepId, attemptId: req.attemptId };
      const tool = source === "result-tool" ? new ResultToolSession(binding, req.schema!) : undefined;
      if (tool) {
        mount = await tool.mount(ctx.broker!, () => accepting && !signal.aborted);
        await bound.installResultTool!({ ...tool.descriptor(), endpoint: mount.endpoint }, signal);
        if (!mount.wasListed?.()) return failure("result-tool-absent", "The authenticated worker did not list the mounted tool.");
      }
      const seen = new Set<string>();
      const turn = async (attemptId: string): Promise<Terminal> => {
        const text = attemptId === req.attemptId ? req.prompt : req.prompt + "\nReturn a corrected JSON value matching the requested schema.";
        const body = { model: pair, variant: req.effort, parts: [{ type: "text", text }] };
        if (deliveryFailure(req, ctx, body)) throw new Error("delivery refused");
        signal.throwIfAborted();
        accepting = true;
        if (!sentOnce) {
          // The first message request carries the operation to the authorized session.
          sentOnce = true;
          wire?.send(req, { ...(source !== "text" ? { schema: req.schema } : {}) });
          wire?.handle(req, recordedSession);
        }
        wire?.prompt(req);
        if (attemptId !== req.attemptId) wire?.repairTurn(req);
        const response = await bound.request("/session/" + encodeURIComponent(bound.sessionId) + "/message",
          { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal });
        accepting = false;
        signal.throwIfAborted();
        if (!response.ok) throw new Error("HTTP request failed");
        const { info, parts } = await response.json() as Json;
        if (!info || info.role !== "assistant" || info.error || info.finish !== "stop" || !info.id || seen.has(info.id) ||
          info.modelID !== pair.modelID || info.providerID !== pair.providerID || info.variant !== req.effort || !Array.isArray(parts))
          throw new Error("Unconfirmed HTTP terminal");
        seen.add(info.id);
        if (deliveryFailure(req, ctx, [info.id, info.sessionID])) throw new Error("Unsafe message locator");
        if (info.sessionID === bound.sessionId) {
          for (const part of parts) observeEdit(part, changes, req, ctx);
          this.accepted.add(info.id);
          const handle: BackendHandle = { kind: "turn", value: info.id, wireMethod: "POST /session/:id/message", field: "info.id", lookup: "GET /session/:id/message/:messageID" };
          const recordedTurn = snapshotHandle(handle);
          const report = ctx.observed?.report;
          if (report?.outcome === "exercised" && matchesBackendHandle(report.recoveryMapping, handle)) ctx.onBackendHandle?.(handle);
          wire?.handle(req, recordedTurn);
          reportedModel = eventModel(info.modelID, info.providerID);
        }
        return { sessionId: info.sessionID, turnId: info.id, text: parts.filter(p => p.type === "text").map(p => p.text).join("") };
      };
      let rung: RungSettlement;
      if (source === "repair") {
        rung = await runRepairRung({ attemptId: req.attemptId, sessionId: bound.sessionId, schema: req.schema!, prompt: turn });
      } else {
        const reply = await turn(req.attemptId);
        if (reply.sessionId !== bound.sessionId) return failure("session-mismatch", "The HTTP response came from another session.");
        rung = tool ? settleResultToolRung({ callable: true, session: tool, expected: binding, nativeSessionId: reply.sessionId }) : settleText(reply.text, reply.sessionId);
        // The receipt the broker-invoked result-tool session itself accepted.
        if (tool) wire?.resultReceipt(req, tool.receipt());
      }
      return { ...base, ...rung, ...observedEffects() };
    } catch (error) {
      if (error instanceof Error && error.name === "TransportBoundaryError") throw error;
      return signal.aborted ? failure("operation-cancelled", "The operation was cancelled.") : failure("transport-failed", "The named route did not return a confirmed terminal.");
    } finally {
      signal.removeEventListener("abort", abortSession);
      accepting = false;
      this.active.delete(req.opId);
      await stopRequest;
      await mount?.unmount();
    }
  }
}

/** The shipping owner always uses the launcher's assignment and job checks. */
export function confinedNamedRoutes(options: NamedRouteOptions): NamedRouteOperations {
  const launcher = options.launcher ?? defaultOsBoundaryLauncher();
  return new NamedRouteOperations({
    authorizeHttp: establishedWorkerFor,
    launcher: { open: OsBoundaryLauncher.prototype.open.bind(launcher) },
    ...(options.httpSession ? { httpSession: options.httpSession } : {})
  });
}
