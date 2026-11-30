import { validate, formatErrors, type CapabilityRecord } from "@afw/schemas";
import { NativeDriver, portableSchema, type NativeReply, type NativeOptions, type NativeTransport } from "./native-driver.ts";
import type { DispatchRequest } from "./types.ts";

export const CLAUDE_WIRE_METHOD = "claude -p --output-format stream-json";
export const CLAUDE_SESSION_LOOKUP = "claude --resume <session>";

export type ClaudeReply = NativeReply;
export type ClaudeTransport = NativeTransport;

export function buildClaudeArgs(req: DispatchRequest): string[] {
  const args = ["-p", "--output-format", "stream-json", "--verbose", "--model", req.model, "--effort", req.effort];
  if (req.schema !== undefined) args.push("--json-schema", JSON.stringify(portableSchema(req)));
  return args;
}

export class ClaudeCliDriver extends NativeDriver {
  constructor(transport: ClaudeTransport, options: NativeOptions = {}) {
    super(transport, {
      id: "claude-cli", mode: "stream-json", peer: "claude-agent-acp",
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
 */
export function claudeCliTemplate(hostOS = "windows", model = "default"): CapabilityRecord {
  const record: CapabilityRecord = {
    driver: "claude-cli",
    adapterVersion: "0.0.0",
    model,
    hostOS,
    policy: "phase-1",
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
