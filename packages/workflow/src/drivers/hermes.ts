// The `hermes` driver (spec section 3.2 row 6).
//
// Hermes's PRIMARY path is native ACP (`hermes acp`); its named fallback is the
// one-shot CLI (`hermes chat -q --oneshot --format stream-json`), which applies the
// model, provider and reasoning with `-m`, `--provider` and `--reasoning`. Both use
// the result-tool rung, falling to extract/validate/repair only on a route whose
// observed capability declares `repair`.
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
  type AcpDriverOptions,
  type AcpRoute,
  type AcpStructuredMode,
  type AcpTransport,
} from "./acp-generic.ts";
import type { DispatchRequest, DriverContext } from "./types.ts";

/** The named Hermes routes (primary first), per the authoritative section 3.2 table. */
export type HermesRouteName = "hermes-acp" | "hermes-oneshot";

/** Hermes's primary ACP route plus its named one-shot fallback. */
export const HERMES_ROUTES: readonly AcpRoute[] = Object.freeze([
  {
    name: "hermes-acp",
    kind: "acp",
    transport: "hermes acp",
    credentialRoute: "provider keys",
    primary: true,
  },
  {
    name: "hermes-oneshot",
    kind: "cli",
    transport: "hermes chat -q --oneshot --format stream-json (-m/--provider/--reasoning)",
    credentialRoute: "provider keys",
  },
]);

/** The `hermes` capability record template (structured output: result-tool). */
export function hermesTemplate(hostOS = "windows", model = "default"): CapabilityRecord {
  return acpCapabilityTemplate({ driver: "hermes", model, hostOS, structuredOutput: "tool" });
}

/** Construction options for the Hermes driver. */
export interface HermesDriverOptions extends AcpDriverOptions {
  /** Which named route this driver instance drives (default the primary ACP route). */
  readonly route?: HermesRouteName;
  /** The structured-output rung (default `tool`; `repair` only for a repair-declared route). */
  readonly mode?: AcpStructuredMode;
}

/** The `hermes` driver: ACP-primary with a named one-shot fallback. */
export class HermesDriver extends AcpDriverBase {
  readonly id = "hermes";
  /** The named route this instance drives. */
  readonly route: HermesRouteName;

  constructor(transport: AcpTransport, opts: HermesDriverOptions = {}) {
    super(transport, opts.mode ?? "tool", opts);
    this.route = opts.route ?? "hermes-acp";
  }

  async capability(ctx: DriverContext): Promise<CapabilityRecord> {
    return hermesTemplate(ctx.hostOS, ctx.model);
  }

  routes(): readonly AcpRoute[] {
    return HERMES_ROUTES;
  }

  /** The route descriptor this instance drives. */
  selectedRoute(): AcpRoute {
    return HERMES_ROUTES.find((route) => route.name === this.route)!;
  }
}

/**
 * A recording Hermes transport co-located with the driver. It records the
 * route-specific model/effort wire control: the one-shot CLI applies `-m`,
 * `--provider` and `--reasoning`, while the ACP route applies them through
 * `session/set_config_option`.
 */
export class RecordingHermesTransport extends RecordingAcpTransport {
  private readonly routeName: HermesRouteName;

  constructor(
    opts: ConstructorParameters<typeof RecordingAcpTransport>[0] & { readonly route?: HermesRouteName } = {},
  ) {
    super(opts);
    this.routeName = opts.route ?? "hermes-acp";
  }

  protected override formatControl(
    applied: { readonly model: string; readonly effort: string },
    _req: DispatchRequest,
  ): string {
    if (this.routeName === "hermes-oneshot") {
      return `hermes-oneshot -m ${applied.model} --reasoning ${applied.effort}`;
    }
    return `hermes-acp session/set_config_option model=${applied.model} effort=${applied.effort}`;
  }
}
