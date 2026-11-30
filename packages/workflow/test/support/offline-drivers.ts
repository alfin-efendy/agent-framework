import { AcpGenericDriver, type AcpTransport } from "../../src/drivers/acp-generic.ts";
import { ClaudeCliDriver, type ClaudeTransport } from "../../src/drivers/claude-cli.ts";
import type { DispatchRequest, DriverContext } from "../../src/drivers/types.ts";
import { acpContext } from "./acp-transports.ts";
import { routeContext } from "./route-evidence.ts";

/** Adapt the Phase 0 supervisor fixture to the per-attempt Phase 1 context. */
export function offlineClaude(transport: ClaudeTransport) {
  if (transport.launch !== "scripted") throw new Error("Expected an offline peer");
  return new class extends ClaudeCliDriver {
    override preflight(req: DispatchRequest) {
      return super.preflight(req, routeContext(this.id, "stream-json", "native", req.model, req.effort));
    }
    override dispatch(req: DispatchRequest, ctx?: DriverContext) {
      return super.dispatch(req, ctx ?? routeContext(this.id, "stream-json", "native", req.model, req.effort));
    }
  }(transport);
}

export function offlineAcp(transport: AcpTransport, mode: "tool" | "repair" = "tool") {
  if (transport.launch !== "scripted") throw new Error("Expected an offline peer");
  return new class extends AcpGenericDriver {
    override dispatch(req: DispatchRequest, ctx?: DriverContext) {
      return super.dispatch(req, ctx ?? acpContext(transport, req, mode));
    }
  }(transport, mode);
}
