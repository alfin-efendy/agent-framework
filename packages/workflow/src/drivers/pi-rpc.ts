import { validate, formatErrors, type CapabilityRecord } from "@afw/schemas";
import { authorizedFallback } from "./dispatch-policy.ts";
import { ToolProcessOperations, toolFailure, type ToolProcessTransport, type ToolReply } from "./tool-process.ts";
import type { AgentDriver, DispatchRequest, DriverContext, Settlement } from "./types.ts";
import { makeErrorEnvelope, type ErrorEnvelope } from "@afw/mcp-kit";

export type PiMode = "rpc" | "json";
export type PiReply = ToolReply;
export interface PiTransport extends ToolProcessTransport { readonly mode: PiMode }

export const PI_ACP_UNSUPPORTED_REASON =
  "the Pi ACP transport is unavailable until a concrete ACP peer and mode are " +
  "configured and probed on the designated Windows runner; Pi exposes no default " +
  "ACP peer, so there is nothing to attempt and the route is reported unsupported " +
  "rather than faked";

/** The honest `unsupported` envelope for the Pi ACP route (spec section 14). */
export function piAcpUnsupported(): ErrorEnvelope {
  return makeErrorEnvelope({
    code: "unsupported",
    message: PI_ACP_UNSUPPORTED_REASON,
    remediation:
      "configure a concrete Pi ACP peer and mode and probe it before selecting the ACP route",
    retriable: false,
  });
}

/** Build the argv for one Pi dispatch on the given mode (`--model` and `--thinking`). */
export function buildPiArgs(req: DispatchRequest, mode: PiMode): string[] {
  return ["--mode", mode, "--model", req.model, "--thinking", req.effort];
}


export class PiRpcDriver implements AgentDriver {
  readonly requiresFencedCapture = true;
  readonly id = "pi-rpc";
  readonly version = "0.0.0";
  readonly launch: "os-process" | "in-process";
  private readonly owner: PiTransport;
  private readonly useFallback: boolean;
  private readonly operations = new ToolProcessOperations();

  constructor(primary: PiTransport, fallback?: PiTransport) {
    this.useFallback = primary.available === false;
    this.owner = this.useFallback && fallback ? fallback : primary;
    this.launch = this.owner.launch === "scripted" ? "in-process" : "os-process";
  }

  async capability(ctx: DriverContext) {
    const route = this.owner.routeIdentity;
    return {
      ...piRpcTemplate(ctx.hostOS, ctx.model, ctx.policy), mode: "pi --mode " + this.owner.mode,
      ...(route && { credentialSource: route.credentialSource, billingPrincipal: route.billingPrincipal })
    };
  }

  preflight(req: DispatchRequest, ctx?: DriverContext) {
    const mode = this.useFallback ? "json" : "rpc";
    const route = "pi --mode " + mode;
    if (this.owner.mode !== mode || this.owner.available === false) {
      return toolFailure(this.id, route, req, "route-unavailable", "The selected Pi mode is unavailable.").failure;
    }
    if (this.useFallback && !authorizedFallback({
      launch: this.launch,
      ...(this.owner.routeIdentity ? { routeIdentity: this.owner.routeIdentity } : {})
    }, route, req, ctx)) {
      return toolFailure(this.id, route, req, "route-unavailable", "The Pi JSON fallback lacks a matching attempt authorization.").failure;
    }
    return undefined;
  }

  async dispatch(req: DispatchRequest, ctx?: DriverContext): Promise<Settlement> {
    const mode = this.useFallback ? "json" : "rpc";
    const route = "pi --mode " + mode;
    const refusal = this.preflight(req, ctx);
    if (refusal) return toolFailure(this.id, route, req, refusal.code, refusal.message);
    return this.operations.run(this, route, this.owner, buildPiArgs(req, mode), req, ctx);
  }

  dispatchAcp(req: DispatchRequest): Settlement {
    return toolFailure(this.id, "pi acp", req, "unsupported", PI_ACP_UNSUPPORTED_REASON);
  }

  cancel(opId: string) { return this.operations.cancel(opId); }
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
 * The `pi-rpc` capability record template (structured output: `tool` — the
 * terminating result tool). Every `state` is `untested`: nothing is `observed`
 * from documentation. The real states — and the observed `executionBoundary` —
 * are filled by the reproducible capability probe on the Windows runner (GATE-2),
 * never here. W3-INT aggregates this template into `capability.ts`.
 */
export function piRpcTemplate(hostOS = "windows", model = "default", policy = "phase-1"): CapabilityRecord {
  const record: CapabilityRecord = {
    driver: "pi-rpc",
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
    credentialSource: "bring-your-own provider API key, supplied in the harness home",
    billingPrincipal: "the provider account billed for the API key",
    states: untestedStates(),
  };
  const result = validate("capability-record", record);
  if (!result.ok) {
    throw new Error(`capability record template for pi-rpc is invalid: ${formatErrors(result.errors)}`);
  }
  return record;
}
