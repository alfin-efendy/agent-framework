import { makeErrorEnvelope, type ErrorEnvelope } from "@afw/mcp-kit";
import type { CapabilityRecord } from "@afw/schemas";
import { hasOperationRecovery, matchesBackendHandle, type BackendHandle, type OperationLookup, type OperationLookupResult } from "../contracts/backend-handle.ts";
import { adaptToPortableDialect, InvalidAuthorSchemaError } from "../structured/author-schema.ts";
import { settleNativeTerminal, type RungSelection, type StreamEvent } from "../structured/native.ts";
import {
  admittedObservedModel, attestWriterRung, authorizedFallback, deliveryFailure, dispatchRung, verifiedSettings,
  type WriterOutputSource,
} from "./dispatch-policy.ts";
import type { AgentDriver, CancelResult, DispatchRequest, DriverContext, RouteIdentity, Settlement } from "./types.ts";
import type { DriverRouteRow, SelectedRouteRowAdapter } from "./route-table.ts";
import { AcpGenericDriver } from "./acp-generic.ts";
import { claimWireAuthority, openWireLog, snapshotHandle, type TransportLookupResult, type WireLogWriter } from "./wire-record.ts";
import { isAbsolute, relative, resolve, sep } from "node:path";

/** The native family's wire authority (module-private) and each native adapter's own writer (`./wire-record.ts`). */
const WIRE_AUTHORITY = claimWireAuthority("native");
const wires = new WeakMap<object, WireLogWriter>();

/** The provider's output-token total a terminal frame carries (`usage.output_tokens`), or undefined. */
function terminalOutputTokens(frame: Frame): unknown {
  return object(frame.usage)?.output_tokens;
}

export type Frame = Record<string, unknown>;
export function object(value: unknown): Frame | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Frame : undefined;
}

export class NativeWireError extends Error {
  constructor(readonly code = "native-decode-failed") { super(code); }
}

export interface NativeReply {
  readonly code: number;
  readonly stdout: string;
  readonly accepted?: { readonly model?: string; readonly effort?: string };
}

export interface NativeHooks {
  readonly signal: AbortSignal;
  onFrame(frame: unknown): void;
  /** Called with every outgoing payload BEFORE it is written (the credential inspection; it throws to refuse). */
  inspect(payload: unknown): void;
  /**
   * Called with every outgoing payload right AFTER the transport wrote it (`[args, input]`
   * for a one-shot child, `[frame, line]` for a JSON-RPC frame): the serialization boundary
   * where the adapter records its sends and prompt turns. A transport that never calls it
   * leaves no send in the adapter's wire record.
   */
  delivered?(payload: unknown): void;
}

export type ConfirmedTurn = (settings: { model: unknown; effort: unknown }, send: () => Promise<NativeReply>) => Promise<NativeReply>;

export interface NativeTransport {
  readonly available?: boolean;
  readonly launch?: "os-process" | "scripted";
  readonly acceptedModels?: readonly string[];
  readonly acceptedEfforts?: readonly string[];
  stageSchema?(req: DispatchRequest, content: string): Promise<string>;
  run(args: readonly string[], req: DispatchRequest, hooks?: NativeHooks): Promise<NativeReply>;
  withThread?(args: readonly string[], req: DispatchRequest, hooks: NativeHooks, use: ConfirmedTurn): Promise<NativeReply>;
  /** The route's own lookup, with what the transport measured about the connection it answered on. */
  lookup?(operation: OperationLookup): Promise<TransportLookupResult>;
  /**
   * The per-call output cap a delivered payload carries, read from the SERIALIZED payload
   * (`NativeHooks.delivered`). No shipped native transport serializes a cap, so none
   * implements it: the adapter's wire then records no cap, whatever the request asked.
   */
  serializedOutputCap?(payload: unknown): number | undefined;
}

export interface NativeOptions { readonly observed?: RungSelection; readonly fallback?: AgentDriver }

export function portableSchema(req: DispatchRequest) {
  const result = adaptToPortableDialect(req.schema);
  if (!result.ok) throw new InvalidAuthorSchemaError("The native route cannot encode the author schema.");
  return result.schema;
}

interface NativeRoute {
  readonly id: string;
  /** The shipped route-table row this instance runs (its mode is `mode`). */
  readonly row: DriverRouteRow;
  readonly mode: string;
  readonly peer: string;
  readonly wire: string;
  readonly sessionField: string;
  readonly sessionLookup: string;
  readonly authFailure?: () => ErrorEnvelope | undefined;
  template(os: string, model: string): CapabilityRecord;
  args(req: DispatchRequest, schemaFile?: string): string[];
}

function error(code: string) {
  return makeErrorEnvelope({
    code, message: {
      "native-decode-failed": "The selected route did not return a valid terminal frame.",
      "setting-unsupported": "The selected route has no confirmation for the requested model and effort.",
      "setting-receipt-conflict": "The harness returned a conflicting effective setting.",
      "operation-cancelled": "Cancellation was requested before the operation settled.",
      "structured-output-unobserved": "The selected route lacks verified structured output evidence.",
      "route-rung-unexpected": "The selection requires a different driver rung.",
      "backend-handle-checkpoint-failed": "The supervisor could not persist the observed recovery locator.",
    }[code] ?? "The selected native invocation could not proceed.",
    remediation: "Check the selected route, its settings and its probe before retrying.",
    retriable: false,
  });
}

/** Reduce exactly one Codex turn. Only the final completed assistant item is output. */
function codexTerminal(frames: Frame[], schema: DispatchRequest["schema"], session?: string): StreamEvent[] {
  let started = false;
  let completed = false;
  let text: string | undefined;
  for (const frame of frames) {
    if (completed || frame.type === "turn.failed" || frame.type === "error") throw new NativeWireError();
    if (frame.type === "turn.started") {
      if (started) throw new NativeWireError();
      started = true;
    }
    if (frame.type === "item.completed") {
      const item = object(frame.item);
      if (!started || !item) throw new NativeWireError();
      if (item.type === "agent_message" && item.phase !== "commentary") {
        if (typeof item.text !== "string") throw new NativeWireError();
        text = item.text;
      }
    }
    if (frame.type === "turn.completed") completed = started;
  }
  if (!completed || text === undefined) throw new NativeWireError();
  return [{ type: "result", subtype: "success", session_id: session,
    ...(schema === undefined ? { result: text } : { structured_output: JSON.parse(text) }) }];
}

function agyEvent(frame: Frame): StreamEvent {
  if (frame.event === "result") {
    const result = object(frame.result);
    if (!result) throw new NativeWireError();
    return { ...result, type: "result", subtype: result.status === "SUCCESS" ? "success" : "error",
      session_id: result.conversation_id, result: result.response };
  }
  const nested = object(frame.step_update);
  const config = object(frame.init);
  return { type: String(frame.event), session_id: frame.conversation_id ?? nested?.conversation_id,
    model: config?.model, effort: config?.effort };
}

/**
 * The model id a native transport itself reported in one frame: the Antigravity `init`
 * event's configuration, the Claude Code `system`/`init` event, or the model an
 * `assistant` turn message carries. Codex exec reports no model in its events (the
 * app-server route reports it through the confirmed thread settings instead).
 */
function frameModel(driverId: string, frame: Frame): unknown {
  if (driverId === "agy-cli") return frame.event === "init" ? object(frame.init)?.model : undefined;
  if (frame.type === "system" && frame.subtype === "init") return frame.model;
  if (frame.type === "assistant") return object(frame.message)?.model;
  return undefined;
}

/** File observations are advisory. Only a successful tool completion contributes a path. */
function collectChanges(frame: Frame, pending: Map<string, unknown>, add: (path: unknown) => void) {
  const item = object(frame.item);
  if (frame.type === "item.completed" && item?.type === "file_change" && item.status === "completed" && Array.isArray(item.changes)) {
    for (const change of item.changes) add(object(change)?.path);
  }
  const step = object(frame.step_update);
  const tool = object(step?.tool_info);
  if (step?.state === "DONE" && step.step_type === "tool" && tool && !tool.error &&
      ["write_to_file", "replace_file_content", "multi_replace_file_content"].includes(String(tool.name))) {
    add(object(tool.parameters)?.TargetFile);
  }
  const blocks = object(frame.message)?.content;
  if (!Array.isArray(blocks)) return;
  for (const block of blocks) {
    const b = object(block);
    if (frame.type === "assistant" && b?.type === "tool_use" && typeof b.id === "string" && (b.name === "Write" || b.name === "Edit")) {
      pending.set(b.id, object(b.input)?.file_path);
    }
    if (frame.type === "user" && b?.type === "tool_result" && typeof b.tool_use_id === "string") {
      if (!b.is_error) add(pending.get(b.tool_use_id));
      pending.delete(b.tool_use_id);
    }
  }
}

export class NativeDriver implements AgentDriver, SelectedRouteRowAdapter {
  readonly requiresFencedCapture = true;
  readonly id: string;
  readonly version: string;
  readonly routeIdentity?: RouteIdentity;
  readonly launch: "os-process" | "in-process";
  private readonly available: boolean;
  private readonly fallback: AgentDriver | undefined;
  private readonly active = new Map<string, AbortController>();
  private readonly activeFallbacks = new Set<string>();

  constructor(private readonly transport: NativeTransport, private readonly route: NativeRoute, private readonly options: NativeOptions) {
    this.available = transport.available !== false;
    this.fallback = this.available ? undefined : options.fallback;
    const owner = this.fallback instanceof AcpGenericDriver && this.fallback.routeIdentity?.peer === route.peer ? this.fallback : undefined;
    this.id = owner?.id ?? route.id;
    this.version = owner?.version ?? "0.0.0";
    if (owner?.routeIdentity) this.routeIdentity = { ...owner.routeIdentity };
    this.launch = this.fallback ? (this.fallback.launch === "in-process" ? "in-process" : "os-process")
      : transport.launch === "scripted" ? "in-process" : "os-process";
    // The wire record of this adapter's OWN transport (a named fallback owner keeps its own,
    // linked here so the route's fallback admissions read the owner's contacts).
    // Claude Code's `system/init` frame lists the harness's tools; Claude Code's terminal
    // `result` frame and Codex exec's `turn.completed` frame carry the provider's
    // output-token total. No other native transport is claimed to report either.
    const capabilities = Object.freeze({
      transport: `${route.id} ${route.mode}`,
      ...(route.id === "claude-cli" ? { toolListing: "init-frame" as const } : {}),
      ...(route.id === "claude-cli" || (route.id === "codex-exec" && route.mode === "exec") ? { providerUsage: true } : {}),
    });
    const wire = openWireLog(WIRE_AUTHORITY, this, () => ({ id: this.id, version: this.version }), () => capabilities);
    if (owner) wire.linkFallbackOwner(owner, route.peer);
    wires.set(this, wire);
  }

  /**
   * The shipped row this instance runs (review M7): its own primary or alternate mode
   * while that route is available; `undefined` when it cannot run its own route (an
   * unavailable primary, whether or not a named ACP fallback peer owns the dispatch).
   */
  selectedRouteRow(): DriverRouteRow | undefined {
    return this.available ? this.route.row : undefined;
  }

  async capability(ctx: DriverContext): Promise<CapabilityRecord> {
    if (this.fallback instanceof AcpGenericDriver && this.fallback.routeIdentity?.peer === this.route.peer) return this.fallback.capability(ctx);
    return { ...this.route.template(ctx.hostOS, ctx.model), policy: ctx.policy, mode: this.route.mode };
  }

  async lookupOperation(req: OperationLookup): Promise<OperationLookupResult> {
    if (this.fallback) {
      if (!(this.fallback instanceof AcpGenericDriver) || this.fallback.routeIdentity?.peer !== this.route.peer ||
          req.driver !== this.fallback.id || req.driverVersion !== this.fallback.version || req.recovery.route !== this.route.peer) {
        return { status: "ambiguous" };
      }
      const owner: AgentDriver = this.fallback;
      return await owner.lookupOperation?.(req) ?? { status: "ambiguous" };
    }
    if (!this.transport.lookup || req.driver !== this.id || req.driverVersion !== this.version ||
        req.recovery.route !== this.route.mode || !hasOperationRecovery(req.recovery.mapping) ||
        !req.handles.some(h => matchesBackendHandle(req.recovery.mapping, h))) return { status: "ambiguous" };
    const presented = req.handles.map(snapshotHandle);
    const answer = await this.transport.lookup(req);
    // The adapter's own record of the lookup it answered (the handles presented, the answer,
    // and what the transport measured about the connection it answered on).
    wires.get(this)?.lookup(req, presented, answer);
    return answer.status === "unique"
      ? { status: "unique", acceptanceId: answer.acceptanceId, state: answer.state, ...(answer.result !== undefined ? { result: answer.result } : {}) }
      : { status: answer.status };
  }

  preflight(req: DispatchRequest, ctx?: DriverContext): ErrorEnvelope | undefined {
    const rejected = this.route.authFailure?.() ?? deliveryFailure(req, ctx);
    if (rejected) return rejected;
    if (!this.available) {
      const owner = this.fallback;
      const identity = owner?.routeIdentity;
      if (!(owner instanceof AcpGenericDriver) || !identity ||
          !authorizedFallback({ launch: owner.launch, routeIdentity: identity }, this.route.peer, req, ctx)) {
        return error("route-unavailable");
      }
      return undefined;
    }
    try {
      const rung = dispatchRung(this, this.route.mode, req, ctx, this.options.observed);
      if (rung !== "native" && rung !== "text") return error("route-rung-unexpected");
    } catch { return error("structured-output-unobserved"); }
    if ((this.route.mode === "app-server" ? !this.transport.withThread : !verifiedSettings(this, this.route.mode, req, ctx, this.options.observed)) ||
        (this.transport.acceptedEfforts && !this.transport.acceptedEfforts.includes(req.effort)) ||
        (this.transport.acceptedModels && !this.transport.acceptedModels.includes(req.model))) return error("setting-unsupported");
    return undefined;
  }

  /**
   * The structured-output rung this trusted adapter attests for a schema-bearing writer
   * request before dispatch (spec 7.3, 7.4): `native` on the primary route, or the named
   * ACP fallback owner's rung. With a dispatch context the rung is checked against the
   * route's probe evidence; the dispatch re-verifies it before prompting.
   */
  writerOutputSource(req: DispatchRequest, ctx?: DriverContext): WriterOutputSource | undefined {
    if (this.fallback) {
      return this.fallback instanceof AcpGenericDriver && this.fallback.routeIdentity?.peer === this.route.peer
        ? this.fallback.writerOutputSource(req, ctx) : undefined;
    }
    return attestWriterRung(this, this.route.mode, "native", req, ctx, this.options.observed);
  }

  async dispatch(req: DispatchRequest, ctx?: DriverContext): Promise<Settlement> {
    const settlement = await this.dispatchOnWire(req, ctx);
    wires.get(this)?.settled(req, settlement);
    return settlement;
  }

  private async dispatchOnWire(req: DispatchRequest, ctx?: DriverContext): Promise<Settlement> {
    const route = this.route;
    const wire = wires.get(this);
    const changes = new Set<string>();
    let sent = false;
    // The model the TRANSPORT itself reported (an init or turn frame, or its confirmed
    // thread settings); never the request echoed and never the worker's text.
    let reportedModel: string | undefined;
    const base = () => {
      const observedModel = admittedObservedModel(reportedModel, ctx);
      return {
        opId: req.opId, usage: { driver: this.id, route: route.mode }, raw: { driver: this.id, route: route.mode },
        sideEffect: sent && req.grant.level !== "read-only" ? "pending" as const : "none" as const,
        ...(changes.size ? { reportedChanges: [...changes] } : {}),
        ...(observedModel !== undefined ? { observedModel } : {}),
      };
    };
    const fail = (failure: ErrorEnvelope): Settlement => ({ ...base(), failure, outcome: "failure",
      outputSource: req.schema === undefined ? "text" : "native" });
    const authorizedPeer = ctx?.fallbackAuthorization?.peer;
    const rejected = this.preflight(req, ctx);
    if (rejected) {
      // The adapter's own typed refusal before any transport contact (on a fallback route,
      // its fallback admission's refusal, read against the owner's own wire).
      if (!this.available) wire?.fallback(req, { authorizedPeer, admitted: false, code: rejected.code });
      else wire?.refused(req, rejected.code, "preflight");
      return fail(rejected);
    }
    if (this.fallback) {
      if (this.activeFallbacks.has(req.opId)) return fail(error("operation-in-progress"));
      wire?.fallback(req, { authorizedPeer, admitted: true });
      this.activeFallbacks.add(req.opId);
      try { return await this.fallback.dispatch(req, ctx); }
      finally { this.activeFallbacks.delete(req.opId); }
    }

    if (this.active.has(req.opId)) return fail(error("operation-in-progress"));
    const abort = new AbortController();
    this.active.set(req.opId, abort);
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(req.timeoutMs), ...(ctx?.signal ? [ctx.signal] : [])]);
    let session: string | undefined;
    let turn: string | undefined;
    const events: Frame[] = [];
    const edits = new Map<string, unknown>();
    const addChange = (path: unknown) => {
      if (typeof path !== "string" || !path.trim() || ctx?.redactor?.admitArgs(path).kind !== "admitted") return;
      const child = relative(req.worktree.path, resolve(req.worktree.path, path));
      if (child && !isAbsolute(child) && child !== ".." && !child.startsWith(".." + sep)) changes.add(child.split(sep).join("/"));
    };
    const checkpoint = (handle: BackendHandle) => {
      if (ctx?.redactor?.admitArgs(handle).kind !== "admitted") throw new NativeWireError();
      // The locator as the transport reported it, snapshotted before any callback sees it.
      const recorded = snapshotHandle(handle);
      try { ctx.onBackendHandle?.(handle); }
      catch { throw new NativeWireError("backend-handle-checkpoint-failed"); }
      wire?.handle(req, recorded);
    };
    // The provider's total from the terminal frame, recorded only once that frame settled the attempt.
    let terminalUsage: unknown;
    const onFrame = (value: unknown) => {
      const frame = object(value);
      if (!frame || typeof (this.id === "agy-cli" ? frame.event : frame.type) !== "string") throw new NativeWireError();
      const event = this.id === "agy-cli" ? agyEvent(frame) : frame;
      // The first setting a transport frame itself confirmed (an init frame's model and effort),
      // recorded before any conflict check so a substituted setting stays visible.
      if (event.model !== undefined || event.effort !== undefined) wire?.confirmed(req, { model: event.model, effort: event.effort }, "init-frame");
      const observedId = this.id === "codex-exec" ? frame.thread_id : event.session_id;
      if (observedId !== undefined) {
        if (typeof observedId !== "string" || !observedId.trim() || (session && session !== observedId)) throw new NativeWireError();
        if (!session) {
          session = observedId;
          const handle: BackendHandle = { kind: this.id === "codex-exec" ? "thread" : "session", value: session,
            field: route.sessionField, wireMethod: route.wire, lookup: route.sessionLookup };
          checkpoint(handle);
        }
      }
      if (route.mode === "app-server" && frame.type === "turn.started") {
        if (turn || typeof frame.turn_id !== "string" || !frame.turn_id.trim()) throw new NativeWireError();
        turn = frame.turn_id;
        checkpoint({ kind:"turn", value:turn, field:"turn.id", wireMethod:"turn/start", lookup:"thread/read" });
      }
      collectChanges(frame, edits, addChange);
      // The harness's own tool listing (Claude Code `system/init`), admitted by the credential inspector.
      if (this.id === "claude-cli" && frame.type === "system" && frame.subtype === "init" && Array.isArray(frame.tools) &&
          ctx?.redactor?.admitArgs(frame.tools).kind === "admitted") {
        wire?.toolListing(req, frame.tools, "init-frame");
      }
      // The provider's terminal output-token total, from the transport's own terminal frame
      // (kept until the frame is accepted as the attempt's single valid terminal).
      if ((this.id === "claude-cli" && frame.type === "result") || (this.id === "codex-exec" && route.mode === "exec" && frame.type === "turn.completed")) {
        terminalUsage = terminalOutputTokens(frame);
      }
      const reported = frameModel(this.id, frame);
      if (reportedModel === undefined && typeof reported === "string" && reported) reportedModel = reported;
      if (frame.type === "assistant") {
        const model = object(frame.message)?.model;
        if (model !== undefined && model !== req.model) throw new NativeWireError("setting-receipt-conflict");
      }
      events.push(event);
    };
    try {
      if (signal.aborted) return fail(error("operation-cancelled"));
      let file: string | undefined;
      if (req.schema !== undefined && route.mode === "exec") {
        if (!this.transport.stageSchema) return fail(error("unsupported-native-schema"));
        file = await this.transport.stageSchema(req, JSON.stringify(portableSchema(req)));
      }
      const args = route.args(req, file);
      const outgoing = deliveryFailure(req, ctx, args);
      if (outgoing) return fail(outgoing);
      if (signal.aborted) return fail(error("operation-cancelled"));
      sent = true;
      // Sends and prompt turns are recorded where the transport wrote them: a one-shot
      // child's arguments and input (one send, one prompt), an app-server thread opening
      // (a send) and its `turn/start` (the prompt-bearing send).
      const delivered = (payload: unknown) => {
        const cap = this.transport.serializedOutputCap?.(payload);
        const carried = { ...(cap !== undefined ? { outputCap: cap } : {}) };
        if (route.mode === "app-server") {
          const frame = object(Array.isArray(payload) ? payload[0] : undefined);
          if (frame?.method === "thread/start" || frame?.method === "thread/resume") wire?.send(req, carried);
          if (frame?.method === "turn/start") {
            wire?.send(req, { ...carried, ...(object(frame.params)?.outputSchema !== undefined && req.schema !== undefined ? { schema: req.schema } : {}) });
            wire?.prompt(req);
          }
          return;
        }
        wire?.send(req, { ...carried, ...(req.schema !== undefined ? { schema: req.schema } : {}) });
        wire?.prompt(req);
      };
      const hooks: NativeHooks = { onFrame, signal, delivered, inspect: payload => {
        if (deliveryFailure(req, ctx, payload)) throw new NativeWireError("credential-bearing-input");
      }};
      let reply: NativeReply;
      try {
        reply = route.mode === "app-server"
          ? await this.transport.withThread!(args, req, hooks, async (settings, send) => {
              // The transport's own confirmed thread settings, recorded as confirmed even when they conflict.
              wire?.confirmed(req, settings, "thread-settings");
              if (settings.model !== req.model || settings.effort !== req.effort) {
                // The route's typed refusal of the setting: the thread opened, no turn was started.
                wire?.refused(req, "setting-unsupported", "before-prompt");
                throw new NativeWireError("setting-unsupported");
              }
              if (signal.aborted) throw new NativeWireError("operation-cancelled");
              return send();
            })
          : await this.transport.run(args, req, hooks);
      } finally {
        // The attempt's transport exchange ended (the child exited or the run failed).
        wire?.closed(req);
      }
      if (signal.aborted) return fail(error("operation-cancelled"));
      if (reply.code !== 0) return fail(error(this.id + "-nonzero-exit"));
      try {
        for (const line of reply.stdout.split("\n")) if (line.trim()) onFrame(JSON.parse(line));
        // The transport's own confirmed effective setting (for example the app-server
        // thread settings) counts only when no frame reported the model first.
        if (reportedModel === undefined && typeof reply.accepted?.model === "string" && reply.accepted.model) reportedModel = reply.accepted.model;
        const receipts = [...events, ...(reply.accepted ? [reply.accepted] : [])];
        if (receipts.some(({ model, effort }) => model !== undefined && model !== req.model || effort !== undefined && effort !== req.effort)) {
          return fail(error("setting-receipt-conflict"));
        }
        const terminal = this.id === "codex-exec" ? codexTerminal(events, req.schema, session) : events as StreamEvent[];
        if (this.id !== "codex-exec" && (terminal.at(-1)?.type !== "result" || terminal.filter(e => e.type === "result").length !== 1)) throw new NativeWireError();
        const settled = settleNativeTerminal(terminal, req.schema);
        // The terminal frame settled the attempt: its provider total is the attempt's.
        wire?.providerUsage(req, terminalUsage);
        return { ...base(), ...settled };
      } catch (err) {
        if (!(err instanceof SyntaxError || err instanceof NativeWireError)) throw err;
        return fail(error(err instanceof NativeWireError ? err.code : "native-decode-failed"));
      }
    } catch (err) {
      if (err instanceof NativeWireError) return fail(error(signal.aborted ? "operation-cancelled" : err.code));
      if (err instanceof InvalidAuthorSchemaError) return fail(error("unsupported-native-schema"));
      throw err;
    } finally {
      this.active.delete(req.opId);
    }
  }

  async cancel(opId: string): Promise<CancelResult> {
    if (this.fallback && this.activeFallbacks.has(opId)) return this.fallback.cancel(opId);
    const owner = this.active.get(opId);
    if (!owner) return { opId, cancelled: "unknown" };
    owner.abort();
    return { opId, cancelled: "best-effort" };
  }
}
