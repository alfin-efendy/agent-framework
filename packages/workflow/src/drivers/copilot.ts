import { ACP_FALLBACK_PEERS, AcpGenericDriver } from "./acp-generic.ts";
import { validate, formatErrors, type CapabilityRecord } from "@afw/schemas";
import { attestWriterRung, authorizedFallback, deliveryFailure, type WriterOutputSource } from "./dispatch-policy.ts";
import { ToolProcessOperations, toolFailure, type ToolProcessTransport, type ToolReply } from "./tool-process.ts";
import { claimWireAuthority, openWireLog, type WireLogWriter } from "./wire-record.ts";

/** The Copilot adapter module's wire authority (module-private; `./wire-record.ts`). */
const WIRE_AUTHORITY = claimWireAuthority("copilot");
/** The fallback admissions of a Copilot instance that hands requests to the named ACP peer. */
const fallbackWires = new WeakMap<object, WireLogWriter>();
import { DRIVER_ADAPTER_VERSION, type DriverRouteRow, type SelectedRouteRowAdapter } from "./route-table.ts";
import type { AgentDriver, DispatchRequest, DriverContext, Settlement } from "./types.ts";
import type { OperationLookup, OperationLookupResult } from "../contracts/backend-handle.ts";

export type CopilotReply = ToolReply;
export type CopilotTransport = ToolProcessTransport;

/**
 * The shipped `copilot` route table (spec 3.2 row 7; plan section 5): the JSON route.
 * Its named fallback is the `copilot-acp` peer (`copilot --acp`), a route of
 * `acp-generic` (`ACP_GENERIC_PEER_ROUTES`).
 */
export const COPILOT_ROUTES: readonly DriverRouteRow[] = Object.freeze([
  Object.freeze({ name: "json", mode: "copilot -p --output-format json", primary: true, paid: true }),
]);
const jsonMode = COPILOT_ROUTES[0]!.mode;
const acpPeer = ACP_FALLBACK_PEERS.copilot;

export function buildCopilotArgs(req: DispatchRequest): string[] {
  return ["-p", req.prompt, "--output-format", "json", "--model", req.model, "--effort", req.effort];
}

export class CopilotDriver implements AgentDriver, SelectedRouteRowAdapter {
  readonly id: string;
  readonly requiresFencedCapture = true;
  readonly version = DRIVER_ADAPTER_VERSION;
  readonly launch: "os-process" | "in-process";
  private readonly primary: CopilotTransport;
  private readonly useFallback: boolean;
  private readonly fallback: AgentDriver | undefined;
  private readonly operations: ToolProcessOperations;
  private readonly activeFallbacks = new Set<string>();

  constructor(primary: CopilotTransport, fallback?: AgentDriver) {
    this.primary = primary;
    this.useFallback = primary.available === false;
    this.fallback = this.useFallback ? fallback : undefined;
    this.id = this.fallback instanceof AcpGenericDriver && this.fallback.routeIdentity?.peer === acpPeer ? this.fallback.id : "copilot";
    this.launch = this.useFallback ? this.fallback?.launch ?? "os-process" :
      primary.launch === "scripted" ? "in-process" : "os-process";
    if (this.useFallback) {
      // The fallback route keeps its own record of the admissions it decided, linked to the
      // named peer owner's wire (whose record counts the contacts).
      this.operations = new ToolProcessOperations();
      const wire = openWireLog(WIRE_AUTHORITY, this, () => ({ id: this.id, version: this.version }), () => ({ transport: `copilot fallback ${acpPeer}` }));
      if (this.fallback instanceof AcpGenericDriver && this.fallback.routeIdentity?.peer === acpPeer) wire.linkFallbackOwner(this.fallback, acpPeer);
      fallbackWires.set(this, wire);
    } else {
      this.operations = new ToolProcessOperations(this, WIRE_AUTHORITY);
    }
  }

  /**
   * The shipped row this instance runs (review M7): the JSON route while it is available;
   * `undefined` when the dispatch belongs to the named `copilot-acp` fallback peer (a route
   * of `acp-generic`) or to nothing.
   */
  selectedRouteRow(): DriverRouteRow | undefined {
    return this.useFallback ? undefined : COPILOT_ROUTES[0];
  }

  async capability(ctx: DriverContext) {
    if (this.id === "acp-generic" && this.fallback) return this.fallback.capability(ctx);
    const route = this.primary.routeIdentity;
    return {
      ...copilotTemplate(ctx.hostOS, ctx.model, ctx.policy), mode: jsonMode,
      ...(route && { credentialSource: route.credentialSource, billingPrincipal: route.billingPrincipal })
    };
  }

  /**
   * The structured-output rung this trusted adapter attests for a schema-bearing writer
   * request before dispatch (spec 7.3, 7.4): the terminating `result-tool` on the JSON
   * route, or the named ACP fallback owner's rung. With a dispatch context the rung is
   * checked against the route's probe evidence.
   */
  writerOutputSource(req: DispatchRequest, ctx?: DriverContext): WriterOutputSource | undefined {
    if (this.useFallback) {
      return this.fallback instanceof AcpGenericDriver && this.fallback.routeIdentity?.peer === acpPeer
        ? this.fallback.writerOutputSource(req, ctx) : undefined;
    }
    return attestWriterRung(this, jsonMode, "result-tool", req, ctx);
  }

  preflight(req: DispatchRequest, ctx?: DriverContext) {
    if (this.useFallback && (!(this.fallback instanceof AcpGenericDriver) || !authorizedFallback(this.fallback, acpPeer, req, ctx))) {
      return toolFailure(this.id, acpPeer, req, "route-unavailable", "The named Copilot ACP peer lacks a matching attempt authorization.").failure;
    }
    return undefined;
  }

  async dispatch(req: DispatchRequest, ctx?: DriverContext): Promise<Settlement> {
    if (!this.useFallback) return this.operations.run(this, jsonMode, this.primary, buildCopilotArgs(req), req, ctx);
    const owner = this.fallback;
    const wire = fallbackWires.get(this);
    const authorizedPeer = ctx?.fallbackAuthorization?.peer;
    if (!owner || this.preflight(req, ctx)) {
      wire?.fallback(req, { authorizedPeer, admitted: false, code: "route-unavailable" });
      return toolFailure(this.id, acpPeer, req, "route-unavailable", "The named Copilot ACP peer lacks a matching attempt authorization.");
    }
    const unsafe = deliveryFailure(req, ctx);
    if (unsafe) {
      wire?.fallback(req, { authorizedPeer, admitted: false, code: unsafe.code });
      return toolFailure(this.id, acpPeer, req, unsafe.code, unsafe.message);
    }
    if (this.activeFallbacks.has(req.opId)) return toolFailure(this.id, acpPeer, req, "operation-active", "The operation is already active.");
    wire?.fallback(req, { authorizedPeer, admitted: true });
    this.activeFallbacks.add(req.opId);
    try { return await owner.dispatch(req, ctx); }
    finally { this.activeFallbacks.delete(req.opId); }
  }

  async lookupOperation(op: OperationLookup): Promise<OperationLookupResult> {
    if (!(this.fallback instanceof AcpGenericDriver) || this.fallback.routeIdentity?.peer !== acpPeer || op.recovery.route !== acpPeer ||
      op.driver !== this.id || op.driverVersion !== this.version) return { status: "ambiguous" };
    const owner: AgentDriver = this.fallback;
    return owner.lookupOperation?.(op) ??
      { status: "ambiguous" };
  }

  cancel(opId: string) {
    return this.activeFallbacks.has(opId) && this.fallback ? this.fallback.cancel(opId) : this.operations.cancel(opId);
  }
}

/** Every capability `state` is `untested` until a probe observes it (section 12.2). */
function untestedStates(): CapabilityRecord["states"] {
  return {
    structuredOutput: "untested",
    effortLevels: "untested",
    usageAccounting: "untested",
    cancellation: "untested",
    sessionResume: "untested",
    mcpInjectionScope: "untested",
    enforcement: "untested",
    executionBoundary: "untested",
    credentialSource: "untested",
    billingPrincipal: "untested",
  };
}

/**
 * The `copilot` capability record template (structured output: `tool` — the
 * terminating result tool). Every `state` is `untested`: nothing is `observed`
 * from documentation. The real states — and the observed `executionBoundary` —
 * are filled by the reproducible capability probe on the Windows runner (GATE-2),
 * never here. W3-INT aggregates this template into `capability.ts`.
 */
export function copilotTemplate(hostOS = "windows", model = "default", policy = "phase-1"): CapabilityRecord {
  const record: CapabilityRecord = {
    driver: "copilot",
    adapterVersion: "0.0.0",
    model,
    hostOS,
    policy,
    structuredOutput: "tool",
    effortLevels: ["low", "medium", "high"],
    usageAccounting: "admission-only",
    cancellation: "best-effort",
    sessionResume: false,
    mcpInjectionScope: "per-run",
    enforcement: { write: "os-sandbox", network: "os-sandbox" },
    executionBoundary: { state: "untested" } as CapabilityRecord["executionBoundary"],
    credentialSource: "bring-your-own Copilot subscription login, supplied in the harness home",
    billingPrincipal: "the Copilot subscription that owns the login",
    states: untestedStates(),
  };
  const result = validate("capability-record", record);
  if (!result.ok) {
    throw new Error(`capability record template for copilot is invalid: ${formatErrors(result.errors)}`);
  }
  return record;
}
