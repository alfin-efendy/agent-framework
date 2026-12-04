import { validate, formatErrors, type CapabilityRecord } from "@afw/schemas";
import { NativeDriver, type NativeReply, type NativeOptions, type NativeTransport } from "./native-driver.ts";
import { ACP_FALLBACK_PEERS } from "./acp-generic.ts";
import { withConfinedArgv } from "./confined-settings.ts";
import { routeRowOfMode, type DriverRouteRow } from "./route-table.ts";
import type { DispatchRequest } from "./types.ts";

export type CodexMode = "exec" | "app-server";
export const CODEX_WIRE_METHOD = "codex exec --json";
export const CODEX_THREAD_LOOKUP = "thread/read";

/**
 * The shipped `codex-exec` route table (spec 3.2 row 2; plan section 5): the `exec`
 * one-shot primary and the `app-server` session route. Its named fallback is the
 * `codex-acp` peer, a route of `acp-generic` (`ACP_GENERIC_PEER_ROUTES`).
 */
export const CODEX_EXEC_ROUTES: readonly DriverRouteRow[] = Object.freeze([
  Object.freeze({ name: "exec", mode: "exec", primary: true, paid: true }),
  Object.freeze({ name: "app-server", mode: "app-server", paid: true }),
]);

export type CodexReply = NativeReply;
export interface CodexTransport extends NativeTransport { readonly mode?: CodexMode }

/** The route's argv; a confined launch also carries the route's tabled setting (`confined-settings.ts`). */
export function buildCodexArgs(req: DispatchRequest, mode: CodexMode, schemaFile?: string): string[] {
  const launch = { launch: routeRowOfMode(CODEX_EXEC_ROUTES, mode).mode, executable: "codex" };
  if (mode === "app-server") return withConfinedArgv(launch, ["app-server"], req);
  const args = ["exec", "--json", "-m", req.model, "-c", "model_reasoning_effort=" + req.effort];
  if (req.schema !== undefined) {
    if (!schemaFile) throw new Error("Codex exec requires a staged schema file");
    args.push("--output-schema", schemaFile);
  }
  args.push("-");
  return withConfinedArgv(launch, args, req);
}

export class CodexExecDriver extends NativeDriver {
  constructor(transport: CodexTransport, options: NativeOptions = {}) {
    const row = routeRowOfMode(CODEX_EXEC_ROUTES, transport.mode ?? "exec");
    const mode = row.mode as CodexMode;
    super(transport, {
      id: "codex-exec", row, mode: mode, peer: ACP_FALLBACK_PEERS["codex-exec"],
      wire: mode === "exec" ? CODEX_WIRE_METHOD : "codex app-server", sessionField: mode === "exec" ? "thread_id" : "thread.id",
      sessionLookup: CODEX_THREAD_LOOKUP, template: codexExecTemplate,
      args: (req, file) => buildCodexArgs(req, mode, file),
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
 * The `codex-exec` capability record template (structured output: `native` — the
 * native `--output-schema` flag; spec 3.1 corrects the Phase-0 `tool` template to
 * `native` when the real driver lands). Every `state` is `untested`: nothing is
 * `observed` from documentation. The real states — and the observed
 * `executionBoundary` — are filled by the reproducible capability probe on the
 * Windows runner (GATE-2), never here. W3-INT aggregates this template into
 * `capability.ts`.
 *
 * `codex-exec` is a Phase-0 driver: its template keeps the Phase-0 policy label by
 * default (the shipped template set, the Phase-0 codex probe and the G-A..G-E runner).
 * A Phase-1 caller passes its policy explicitly; a live driver record always carries
 * its dispatch context's policy.
 */
export function codexExecTemplate(hostOS = "windows", model = "default", policy = "phase-0"): CapabilityRecord {
  const record: CapabilityRecord = {
    driver: "codex-exec",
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
    credentialSource: "bring-your-own Codex login, supplied in the harness home",
    billingPrincipal: "the Codex account that owns the provider login",
    states: untestedStates(),
  };
  const result = validate("capability-record", record);
  if (!result.ok) {
    throw new Error(`capability record template for codex-exec is invalid: ${formatErrors(result.errors)}`);
  }
  return record;
}
