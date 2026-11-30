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
// and the plain-text settlement for a schema-less call. This file co-locates the
// driver's capability template and a route-aware recording transport.

import type { CapabilityRecord } from "@afw/schemas";
import {
  AcpDriverBase,
  RecordingAcpTransport,
  acpCapabilityTemplate,
  type AcpConfigResult,
  type AcpConfigWant,
  type AcpDriverOptions,
  type AcpRoute,
  type AcpStructuredMode,
  type AcpTransport,
} from "./acp-generic.ts";
import type { DispatchRequest, DriverContext } from "./types.ts";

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

/** The `opencode` capability record template (structured output: result-tool). */
export function opencodeTemplate(hostOS = "windows", model = "default"): CapabilityRecord {
  return acpCapabilityTemplate({ driver: "opencode", model, hostOS, structuredOutput: "tool" });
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

  constructor(transport: AcpTransport, opts: OpenCodeDriverOptions = {}) {
    super(transport, opts.mode ?? "tool", opts);
    this.route = opts.route ?? "opencode-acp";
  }

  async capability(ctx: DriverContext): Promise<CapabilityRecord> {
    return opencodeTemplate(ctx.hostOS, ctx.model);
  }

  routes(): readonly AcpRoute[] {
    return OPENCODE_ROUTES;
  }

  /** The route descriptor this instance drives. */
  selectedRoute(): AcpRoute {
    return OPENCODE_ROUTES.find((route) => route.name === this.route)!;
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
    super(opts);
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

export type { AcpConfigResult, AcpConfigWant };
