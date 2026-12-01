// The `opencode` driver (spec section 3.2 row 4).
//
// OpenCode's PRIMARY path is native ACP (`opencode acp`, HTTP MCP injection); its
// named fallbacks are the standalone CLI (`opencode run --standalone --format json`,
// which encodes the model as `provider/model#variant`) and an HTTP server. The
// documented free-model route is a DISTINCT route requiring no login, subject to
// provider reachability and quota. Every route uses the result-tool rung, falling to
// extract/validate/repair only on a route whose observed capability declares `repair`.
//
// The driver composes the shared `AcpDriverBase`: the run-scoped result tool, the
// pre-prompt model/effort negotiation, the ACP permission-request broker (spec 7.6)
// and the plain-text settlement for a schema-less call. Named alternatives use the
// concrete wire owner in named-route.ts.

import type { CapabilityRecord } from "@afw/schemas";
import {
  AcpDriverBase,
  acpCapabilityTemplate,
  type AcpDriverOptions,
  type AcpRoute,
  type AcpStructuredMode,
  type AcpTransport,
} from "./acp-generic.ts";
import type { DriverContext } from "./types.ts";

/** The named OpenCode routes (primary first), per the authoritative section 3.2 table. */
export type OpenCodeRouteName =
  | "opencode-acp"
  | "opencode-standalone"
  | "opencode-http"
  | "opencode-free-model";

/** OpenCode's primary ACP route plus its named fallbacks and the distinct free-model route. */
export const OPENCODE_ROUTES: readonly AcpRoute[] = Object.freeze([
  {
    name: "opencode-acp",
    kind: "acp",
    transport: "opencode acp (native ACP, HTTP MCP injection)",
    credentialRoute: "provider keys or supported subscription",
    primary: true,
  },
  {
    name: "opencode-standalone",
    kind: "cli",
    transport: "opencode run --standalone --format json (provider/model#variant)",
    credentialRoute: "provider keys or supported subscription",
  },
  {
    name: "opencode-http",
    kind: "http",
    transport: "opencode HTTP server (authorized session request)",
    credentialRoute: "provider keys or supported subscription",
  },
  {
    name: "opencode-free-model",
    kind: "cli",
    transport: "opencode run --standalone --format json (documented free model)",
    credentialRoute: "no login (documented free-model route, subject to reachability and quota)",
    loginFree: true,
  },
]);

/**
 * The `opencode` capability record template (structured output: result-tool).
 * `opencode` is a Phase-1 driver: its template carries the Phase-1 policy label by
 * default (the shared ACP template defaults to the Phase-0 label of `acp-generic`); a
 * live driver record always carries its dispatch context's policy.
 */
export function opencodeTemplate(hostOS = "windows", model = "default", policy = "phase-1"): CapabilityRecord {
  return acpCapabilityTemplate({ driver: "opencode", model, hostOS, policy, structuredOutput: "tool" });
}

/** Construction options for the OpenCode driver. */
export interface OpenCodeDriverOptions extends AcpDriverOptions {
  /** Which named route this driver instance drives (default the primary ACP route). */
  readonly route?: OpenCodeRouteName;
  /** The structured-output rung (default `tool`; `repair` only for a repair-declared route). */
  readonly mode?: AcpStructuredMode;
}

/** The `opencode` driver: ACP-primary with named standalone/HTTP/free-model routes. */
export class OpenCodeDriver extends AcpDriverBase {
  readonly id = "opencode";
  /** The named route this instance drives. */
  readonly route: OpenCodeRouteName;

  constructor(transport?: AcpTransport, opts: OpenCodeDriverOptions = {}) {
    super(transport, opts.mode ?? "tool", opts);
    this.route = opts.route ?? "opencode-acp";
  }

  async capability(ctx: DriverContext): Promise<CapabilityRecord> {
    return this.template(ctx, this.selectedRoute());
  }

  routes(): readonly AcpRoute[] {
    return OPENCODE_ROUTES;
  }

  /** The route descriptor this instance drives. */
  override selectedRoute(): AcpRoute {
    return OPENCODE_ROUTES.find((route) => route.name === this.route)!;
  }
}
