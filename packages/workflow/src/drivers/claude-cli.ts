import { validate, formatErrors, type CapabilityRecord } from "@afw/schemas";
import { NativeDriver, portableSchema, type NativeReply, type NativeOptions, type NativeTransport } from "./native-driver.ts";
import { ACP_FALLBACK_PEERS } from "./acp-generic.ts";
import { withConfinedArgv } from "./confined-settings.ts";
import type { DriverRouteRow } from "./route-table.ts";
import type { DispatchRequest } from "./types.ts";

export const CLAUDE_WIRE_METHOD = "claude -p --output-format stream-json";
export const CLAUDE_SESSION_LOOKUP = "claude --resume <session>";

/**
 * The shipped `claude-cli` route table (spec 3.2 row 1; plan section 5): the stream
 * route, run under the `stream-json` mode. Its named fallback is the
 * `claude-agent-acp` peer, a route of `acp-generic` (`ACP_GENERIC_PEER_ROUTES`).
 */
export const CLAUDE_CLI_ROUTES: readonly DriverRouteRow[] = Object.freeze([
  Object.freeze({ name: "stream", mode: "stream-json", primary: true, paid: true }),
]);

export type ClaudeReply = NativeReply;
export type ClaudeTransport = NativeTransport;

/** The launch route the stream route opens: the launcher's route (its mode) and executable. */
const CLAUDE_STREAM_LAUNCH = Object.freeze({ launch: CLAUDE_CLI_ROUTES[0]!.mode, executable: "claude" });

/** The stream route's argv; a confined launch also carries the route's tabled setting (`confined-settings.ts`). */
export function buildClaudeArgs(req: DispatchRequest): string[] {
  const args = ["-p", "--output-format", "stream-json", "--verbose", "--model", req.model, "--effort", req.effort];
  if (req.schema !== undefined) args.push("--json-schema", JSON.stringify(portableSchema(req)));
  return withConfinedArgv(CLAUDE_STREAM_LAUNCH, args, req);
}

export class ClaudeCliDriver extends NativeDriver {
  constructor(transport: ClaudeTransport, options: NativeOptions = {}) {
    super(transport, {
      id: "claude-cli", row: CLAUDE_CLI_ROUTES[0]!, mode: CLAUDE_CLI_ROUTES[0]!.mode, peer: ACP_FALLBACK_PEERS["claude-cli"],
      wire: CLAUDE_WIRE_METHOD, sessionField: "session_id",
      sessionLookup: CLAUDE_SESSION_LOOKUP, template: claudeCliTemplate,
      args: buildClaudeArgs,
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
 * The `claude-cli` capability record template (structured output: `native`). Every
 * `state` is `untested`: nothing is `observed` from documentation. The real states
 * — and the observed `executionBoundary` — are filled by the reproducible
 * capability probe on the Windows runner (GATE-2), never here. W3-INT aggregates
 * this template into `capability.ts`.
 *
 * `claude-cli` is a Phase-0 driver: its template keeps the Phase-0 policy label by
 * default (the shipped template set, the Phase-0 probes and the G-A..G-E runner). A
 * Phase-1 caller passes its policy explicitly; a live driver record always carries its
 * dispatch context's policy.
 */
export function claudeCliTemplate(hostOS = "windows", model = "default", policy = "phase-0"): CapabilityRecord {
  const record: CapabilityRecord = {
    driver: "claude-cli",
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
    credentialSource: "bring-your-own Claude Code login, supplied in the harness home",
    billingPrincipal: "the Claude Code account that owns the provider login",
    states: untestedStates(),
  };
  const result = validate("capability-record", record);
  if (!result.ok) {
    throw new Error(`capability record template for claude-cli is invalid: ${formatErrors(result.errors)}`);
  }
  return record;
}
