import { NativeWireError } from "./native-driver.ts";
import { makeErrorEnvelope } from "@afw/mcp-kit";
import type { BrokeredMount } from "../contracts/broker.ts";
import { ResultToolSession, settleResultToolRung, type ResultToolDescriptor } from "../structured/result-tool.ts";
import { admittedObservedModel, dispatchRung, deliveryFailure, verifiedSettings } from "./dispatch-policy.ts";
import type { CancelResult, DispatchRequest, DriverContext, RouteIdentity, Settlement } from "./types.ts";
import { openWireLog, type WireAuthority, type WireLogWriter } from "./wire-record.ts";

export interface ToolReply {
  readonly text: string;
  readonly sessionId?: string;
  readonly reportedChanges?: readonly string[];
  /**
   * The model id the worker TRANSPORT itself reported for the turn (its session start,
   * configuration state or turn message metadata), never the worker's text. It becomes
   * the settlement's `observedModel`.
   */
  readonly model?: string;
}

/** A single connection owns discovery and the eventual turn. Opening it cannot send a prompt. */
export interface WorkerToolConnection {
  discover(mount: BrokeredMount): Promise<boolean>;
  prompt(): Promise<ToolReply>;
  close(): Promise<void>;
}

export interface ToolProcessTransport {
  readonly launch?: "os-process" | "scripted";
  readonly available?: boolean;
  readonly routeIdentity?: RouteIdentity | undefined;
  connect(args: readonly string[], descriptor: ResultToolDescriptor | undefined, req: DispatchRequest,
    ctx: DriverContext, signal: AbortSignal): Promise<WorkerToolConnection>;
}

export function toolFailure(driver: string, route: string, req: DispatchRequest, code: string, message: string): Settlement {
  return {
    opId: req.opId, usage: { driver, route }, raw: {}, outcome: "failure", sideEffect: "none",
    outputSource: req.schema === undefined ? "text" : "result-tool",
    failure: makeErrorEnvelope({ code, message, remediation: "Verify the selected worker route and its prerequisites.", retriable: false })
  };
}

export class ToolProcessOperations {
  private readonly active = new Map<string, AbortController>();
  /** The owning adapter's wire record writer (`./wire-record.ts`); absent for an ownerless instance. */
  private readonly wire: WireLogWriter | undefined;

  /**
   * `owner` is the adapter whose wire record this instance writes, opened once, here, with
   * the owner module's wire `authority` (without one no record is kept).
   */
  constructor(owner?: { readonly id: string; readonly version: string }, authority?: WireAuthority) {
    this.wire = owner && authority
      ? openWireLog(authority, owner, () => ({ id: owner.id, version: owner.version }), () => ({ transport: `${owner.id} tool-process` }))
      : undefined;
  }

  async run(driver: { id: string; version: string }, mode: string, transport: ToolProcessTransport,
    args: readonly string[], req: DispatchRequest, ctx?: DriverContext): Promise<Settlement> {
    const settlement = await this.runOnWire(driver, mode, transport, args, req, ctx);
    this.wire?.settled(req, settlement);
    return settlement;
  }

  private async runOnWire(driver: { id: string; version: string }, mode: string, transport: ToolProcessTransport,
    args: readonly string[], req: DispatchRequest, ctx?: DriverContext): Promise<Settlement> {
    const wire = this.wire;
    const fail = (code: string, message: string) => toolFailure(driver.id, mode, req, code, message);
    // The adapter's own typed refusals before any contact with the worker transport.
    const refuse = (code: string, message: string) => { wire?.refused(req, code, "preflight"); return fail(code, message); };
    let source;
    try { source = dispatchRung(driver, mode, req, ctx); }
    catch { return refuse("structured-output-unobserved", "GATE-2 evidence for this worker route is required."); }
    if (source !== "text" && source !== "result-tool") return refuse("structured-output-unobserved", "This transport requires the tool rung.");
    if (!ctx || !verifiedSettings(driver, mode, req, ctx)) return refuse("setting-unsupported", "The selected model and effort have no matching wire observation.");
    const unsafe = deliveryFailure(req, ctx, args);
    if (unsafe) return refuse(unsafe.code, unsafe.message);
    if (source === "result-tool" && !ctx.broker) return refuse("result-tool-absent", "An authenticated worker broker is required before tool discovery.");
    if (this.active.has(req.opId)) return refuse("operation-active", "A turn with this operation identity is already active.");
    const controller = new AbortController();
    const deadline = AbortSignal.timeout(req.timeoutMs);
    const signal = AbortSignal.any([controller.signal, deadline, ...(ctx.signal ? [ctx.signal] : [])]);
    this.active.set(req.opId, controller);
    let mount: BrokeredMount | undefined;
    let connection: WorkerToolConnection | undefined;
    let prompted = false;
    try {
      const binding = { runId: req.runId, stepId: req.stepId, attemptId: req.attemptId };
      const session = source === "result-tool" ? new ResultToolSession(binding, req.schema) : undefined;
      if (session && ctx.broker) mount = await session.mount(ctx.broker, () => prompted && !signal.aborted);
      const descriptor = session && mount ? { ...session.descriptor(), endpoint: mount.endpoint } : undefined;
      if (descriptor && deliveryFailure(req, ctx, descriptor)) return fail("credential-bearing-input", "The mounted tool descriptor failed delivery inspection.");
      signal.throwIfAborted();
      // The request reaches the transport here: the worker connection is opened for it.
      wire?.send(req, { ...(source !== "text" ? { schema: req.schema } : {}) });
      connection = await transport.connect(args, descriptor, req, ctx, signal);
      if (mount && (!await connection.discover(mount) || !mount.wasListed?.())) {
        return fail("result-tool-absent", "The worker did not discover the result tool on its own authenticated connection.");
      }
      signal.throwIfAborted();
      prompted = true;
      wire?.prompt(req);
      const reply = await connection.prompt();
      signal.throwIfAborted();
      const observedModel = admittedObservedModel(reply.model, ctx);
      const base = {
        opId: req.opId, raw: {}, usage: { driver: driver.id, route: mode },
        sideEffect: req.grant.level === "read-only" && !reply.reportedChanges?.length ? "none" as const : "pending" as const,
        ...(reply.reportedChanges?.length ? { reportedChanges: reply.reportedChanges } : {}),
        ...(reply.sessionId ? { nativeSessionId: reply.sessionId } : {}),
        ...(observedModel !== undefined ? { observedModel } : {}),
      };
      if (session) {
        const settled = settleResultToolRung({ callable: true, session, expected: binding });
        // The receipt the broker-invoked result-tool session itself accepted.
        wire?.resultReceipt(req, session.receipt());
        return { ...base, ...settled };
      }
      if (typeof reply.text !== "string") throw new Error("Invalid text terminal");
      return { ...base, outcome: "value", value: reply.text, outputSource: "text" };
    } catch (error) {
      if (error instanceof Error && error.name === "TransportBoundaryError") throw error;
      const result = signal.aborted ? fail("operation-cancelled", "The worker turn was cancelled.") :
        error instanceof NativeWireError && error.code === "setting-receipt-conflict" ?
          fail(error.code, "The worker reported settings that differ from the admitted model or effort.") :
          error instanceof NativeWireError && error.code === "credential-bearing-input" ?
            fail(error.code, "The assembled worker request failed credential inspection.") :
            fail("native-decode-failed", "The worker connection failed before a valid terminal settlement.");
      return { ...result, sideEffect: prompted && req.grant.level !== "read-only" ? "pending" : "none" };
    } finally {
      try {
        await connection?.close();
        // The attempt's worker connection is closed.
        if (connection) wire?.closed(req);
      }
      finally { try { await mount?.unmount(); } finally { this.active.delete(req.opId); } }
    }
  }

  async cancel(opId: string): Promise<CancelResult> {
    const operation = this.active.get(opId);
    operation?.abort();
    return { opId, cancelled: operation ? "best-effort" : "unknown" };
  }
}
