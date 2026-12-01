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

/**
 * The `hermes` capability record template (structured output: result-tool). `hermes`
 * is a Phase-1 driver: its template carries the Phase-1 policy label by default (the
 * shared ACP template defaults to the Phase-0 label of `acp-generic`); a live driver
 * record always carries its dispatch context's policy.
 */
export function hermesTemplate(hostOS = "windows", model = "default", policy = "phase-1"): CapabilityRecord {
  return acpCapabilityTemplate({ driver: "hermes", model, hostOS, policy, structuredOutput: "tool" });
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

  constructor(transport?: AcpTransport, opts: HermesDriverOptions = {}) {
    super(transport, opts.mode ?? "tool", opts);
    this.route = opts.route ?? "hermes-acp";
  }

  async capability(ctx: DriverContext): Promise<CapabilityRecord> {
    return this.template(ctx, this.selectedRoute());
  }

  routes(): readonly AcpRoute[] {
    return HERMES_ROUTES;
  }

  /** The route descriptor this instance drives. */
  override selectedRoute(): AcpRoute {
    return HERMES_ROUTES.find((route) => route.name === this.route)!;
  }
}
