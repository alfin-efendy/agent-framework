import { validate, formatErrors, type CapabilityRecord } from "@afw/schemas";
import { makeErrorEnvelope, type ErrorEnvelope } from "@afw/mcp-kit";
import { NativeDriver, portableSchema, type NativeReply, type NativeOptions, type NativeTransport } from "./native-driver.ts";
import { ACP_FALLBACK_PEERS } from "./acp-generic.ts";
import { withConfinedArgv } from "./confined-settings.ts";
import type { DriverRouteRow } from "./route-table.ts";
import type { DispatchRequest } from "./types.ts";

export type AgyAuth = "api-key" | "enterprise" | "consumer";
export const AGY_WIRE_METHOD = "agy --input-format stream-json --output-format stream-json";
export const AGY_SESSION_LOOKUP = "agy --conversation <session>";

/**
 * The shipped `agy-cli` route table (spec 3.2 row 3; plan section 5): the stream
 * route, run under the `stream-json` mode. Its named fallback is the `agy-acp` peer
 * (`agy acp`), a route of `acp-generic` (`ACP_GENERIC_PEER_ROUTES`).
 */
export const AGY_CLI_ROUTES: readonly DriverRouteRow[] = Object.freeze([
  Object.freeze({ name: "stream", mode: "stream-json", primary: true, paid: true }),
]);

export const AGY_CONSUMER_AUTH_REASON =
  "the agy-cli route requires an Antigravity API key or an eligible Enterprise login; " +
  "a consumer login is not eligible, so the route is auth-required rather than attempted";

/** The honest `auth-required` envelope for a consumer Antigravity login (spec 14). */
export function agyAuthRequired(): ErrorEnvelope {
  return makeErrorEnvelope({
    code: "auth-required",
    message: AGY_CONSUMER_AUTH_REASON,
    remediation: "supply an Antigravity API key or an eligible Enterprise login in the harness home",
    retriable: false,
  });
}

export type AgyReply = NativeReply;
export interface AgyTransport extends NativeTransport { readonly auth?: AgyAuth }

/** The launch route the stream route opens: the launcher's route (its mode) and executable. */
const AGY_STREAM_LAUNCH = Object.freeze({ launch: AGY_CLI_ROUTES[0]!.mode, executable: "agy" });

/** The stream route's argv; a confined launch also carries the route's tabled setting (`confined-settings.ts`). */
export function buildAgyArgs(req: DispatchRequest): string[] {
  const args = ["--input-format", "stream-json", "--output-format", "stream-json", "--model", req.model, "--effort", req.effort];
  if (req.schema !== undefined) args.push("--json-schema", JSON.stringify(portableSchema(req)));
  return withConfinedArgv(AGY_STREAM_LAUNCH, args, req);
}

export class AgyCliDriver extends NativeDriver {
  constructor(transport: AgyTransport, options: NativeOptions = {}) {
    super(transport, {
      id: "agy-cli", row: AGY_CLI_ROUTES[0]!, mode: AGY_CLI_ROUTES[0]!.mode, peer: ACP_FALLBACK_PEERS["agy-cli"],
      wire: AGY_WIRE_METHOD, sessionField: "conversation_id",
      sessionLookup: AGY_SESSION_LOOKUP, template: agyCliTemplate,
      args: buildAgyArgs,
      authFailure: () => {
        const category = transport.auth;
        if (category !== "enterprise" && category !== "api-key") return agyAuthRequired();
        if (transport.available === false && options.fallback && options.fallback.routeIdentity?.credentialSource !== category) return agyAuthRequired();
        return undefined;
      },
    }, options);
  }
}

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
 * The `agy-cli` capability record template (structured output: `native`). Every
 * `state` is `untested`: nothing is `observed` from documentation. The real states
 * — and the observed `executionBoundary` — are filled by the reproducible capability
 * probe on the Windows runner (GATE-2), never here. The credential source records the
 * API-key / Enterprise requirement (a consumer login is auth-required; spec 3.2 row
 * 3). W3-INT aggregates this template into `capability.ts`. `agy-cli` is a Phase-1
 * driver: its template carries the Phase-1 policy label by default.
 */
export function agyCliTemplate(hostOS = "windows", model = "default", policy = "phase-1"): CapabilityRecord {
  const record: CapabilityRecord = {
    driver: "agy-cli",
    adapterVersion: "0.0.0",
    model,
    hostOS,
    policy,
    structuredOutput: "native",
    effortLevels: ["low", "medium", "high"],
    usageAccounting: "admission-only",
    cancellation: "best-effort",
    sessionResume: false,
    mcpInjectionScope: "per-run",
    enforcement: { write: "os-sandbox", network: "os-sandbox" },
    executionBoundary: { state: "untested" } as CapabilityRecord["executionBoundary"],
    credentialSource: "bring-your-own Antigravity API key or eligible Enterprise login (a consumer login is auth-required)",
    billingPrincipal: "the Antigravity API key or Enterprise account billed for the login",
    states: untestedStates(),
  };
  const result = validate("capability-record", record);
  if (!result.ok) {
    throw new Error(`capability record template for agy-cli is invalid: ${formatErrors(result.errors)}`);
  }
  return record;
}
